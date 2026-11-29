#!/usr/bin/env bun
/**
 * 用法：
 *   bun importdata                    # 按默认上游路径导入最新数据
 *   bun importdata -f Weapon Char     # 只导入指定模块
 *   bun importdata -v 1.1             # 先在上游跑 `bun out -v 1.1`，再从同版本快照导入（final/i18n 与 Lua 同版本）
 *   bun importdata --upstream <dir>   # 指定上游仓库根目录
 *   bun importdata --client <客户端根>  # 皮肤 bust 按新客户端 pak 判定存在性
 *   bun importdata --source <dir>     # 皮肤 bust 按本地 .uasset 树判定（BUST_IMPORT_SOURCE 同效，优先于 --client）
 *                                     # 客户端根也可写进 .env 的 BUST_IMPORT_CLIENT，不带参数行为与 --client 一致；
 *                                     # 两者都没有时回退 public/imgs/bust 落盘判断（会丢未落盘的新立绘）
 */

import { existsSync, readdirSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import * as ts from "typescript"
import { srgbChannelToLinear } from "../apps/web/src/utils/color"
import { buildDnaSeasonReplacements, DNASEASON_TARGET_STEMS } from "./dnaseason"
import {
    buildPakConfig,
    buildUassetIndex,
    getArgValue,
    pickUasset,
    resolveClientRoot,
    resolveFmodelConfig,
    searchGamePaths,
    stripExtension,
} from "./fmodel"
import { resolveUpstreamI18nRoot, resolveUpstreamRoot } from "./upstream"

/**
 * Bun 全局的最小声明：本工具只在 bun 下跑 CLI，但增量 lint 的 program 不带 bun-types。
 * 运行时仍是 bun 的真实全局；vitest 下没有 Bun，相关分支走 process.argv 回退。
 */
declare const Bun: {
    argv: string[]
    spawn: (
        command: string[],
        options: { cwd?: string; stdout: "inherit"; stderr: "inherit"; stdin: "inherit" }
    ) => { exited: Promise<number> }
}

/** 仓库根：本文件位于 `<root>/tools/` 下，与调用方 cwd 无关 */
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

/** 命令行参数：vitest（node）下无 Bun 全局时退回 process.argv，保证纯函数可被测试 import */
const CLI_ARGV = typeof Bun === "undefined" ? process.argv : Bun.argv

/**
 * 命令行 -v/--version（历史版本，与上游 `bun out -v` 同口径）；缺省走最新数据。
 * 携带后 main 先在上游跑 `bun out -v <版本>` 重出 final/i18n，Lua 侧再切到同版本 git 快照，
 * 两侧版本一致；不携带时行为不变。
 */
const CLI_VERSION = parseVersion(CLI_ARGV)

/** 上游仓库根目录（Lua 数据层所在，解析口径见 tools/upstream.ts） */
const UPSTREAM_ROOT = resolveUpstreamRoot(CLI_ARGV)
/** 多语言数据集根目录（final/i18n），解析口径见 tools/upstream.ts */
const SOURCE_ROOT = resolveUpstreamI18nRoot(UPSTREAM_ROOT)
/** 立绘资产源（本地 .uasset 树）：`--source` > `BUST_IMPORT_SOURCE`；缺省走 pak 或落盘回退 */
const CLI_ASSET_SOURCE = getArgValue(CLI_ARGV, "--source") ?? process.env.BUST_IMPORT_SOURCE
/** 客户端根（pak 直读）：`--client` > 环境变量（BUST_IMPORT_CLIENT 可写进 .env，解析口径见 fmodel.ts） */
const CLI_CLIENT_ROOT = resolveClientRoot(CLI_ARGV)
const WEB_DIR = path.resolve(REPO_ROOT, "apps", "web")
const TARGET_DIR = path.resolve(REPO_ROOT, "packages", "data", "d")
/** 前端界面语言包目录（属性名 / attrDesc 的落地位置） */
const PUBLIC_I18N_DIR = path.resolve(WEB_DIR, "public", "i18n")
const LOCALES = ["cn", "en", "fr", "jp", "kr", "tc"] as const
type Locale = (typeof LOCALES)[number]

/** 打包进数据包的语言（简体中文是 fallbackLng，留在 public/i18n 不进包） */
const TRANSLATION_LOCALES = ["tc", "en", "jp", "kr", "fr"] as const
type TranslationLocale = (typeof TRANSLATION_LOCALES)[number]

/** 打包语言 → 目标文件里的变量名 */
const TRANSLATION_VARS: Record<TranslationLocale, string> = {
    tc: "translationsTc",
    en: "translationsEn",
    jp: "translationsJa",
    kr: "translationsKo",
    fr: "translationsFr",
}

/**
 * 直读上游 Lua 数据层的取数器。
 *
 * 上游 `out/*.json` 是 `bun out export-raw` 对 `Script/Datas/*.lua` 的原样导出，属本地生成物
 * （上游 .gitignore 忽略 `out/`），故本工具不再依赖它，改为复用上游 `src/lua` 的 LuaDataManager
 * 直接执行 Lua 表，取回后按 deepSortJson 排序，产物与旧的 out JSON 逐键一致。
 *
 * 模块用绝对路径动态 import（打不开就报错），不写进本仓库依赖，也不硬编码任何上游路径。
 */
type LuaDataManagerLike = {
    loadScriptValue(relativePath: string): { value?: unknown; error?: string }
    /** 把 Lua 数据层切到历史快照目录（-v 模式，对齐上游 setDataRoot） */
    setDataRoot(dir: string | null): void
}

type LuaLoader = {
    manager: LuaDataManagerLike
    deepSortJson: (value: unknown) => any
}

let luaLoaderPromise: Promise<LuaLoader> | null = null
const luaTableCache = new Map<string, unknown>()
/** 未排序直读缓存（readLuaTableRaw），与 luaTableCache 分开存 */
const luaRawCache = new Map<string, unknown>()

async function getLuaLoader(): Promise<LuaLoader> {
    if (!luaLoaderPromise) {
        const managerPath = path.join(UPSTREAM_ROOT, "src", "lua", "LuaDataManager.ts")
        const sortPath = path.join(UPSTREAM_ROOT, "src", "lua", "deepSort.ts")
        if (!existsSync(managerPath)) {
            throw new Error(`上游 Lua 取数模块不存在：${managerPath}（请检查 .env 的 DNA_UPSTREAM 是否指向 DuetNightAbyssData2 仓库根）`)
        }
        luaLoaderPromise = (async () => {
            const [managerMod, sortMod] = await Promise.all([import(pathToFileURL(managerPath).href), import(pathToFileURL(sortPath).href)])
            const manager = new managerMod.LuaDataManager(UPSTREAM_ROOT) as LuaDataManagerLike
            if (CLI_VERSION !== undefined) {
                // 历史版本：Lua 数据层切到与上游 `bun out -v` 同一版本的 git 快照，
                // 否则旧版 final/i18n 会配上最新 Script/Datas，对不上。
                const snapshotPath = path.join(UPSTREAM_ROOT, "src", "lua", "scriptSnapshot.ts")
                if (!existsSync(snapshotPath)) {
                    throw new Error(`上游版本快照模块不存在：${snapshotPath}（-v 需要新版上游流水线）`)
                }
                const snapshotMod = await import(pathToFileURL(snapshotPath).href)
                const resolved = snapshotMod.resolveScriptVersion(UPSTREAM_ROOT, CLI_VERSION)
                const snapshotDir = snapshotMod.snapshotScriptData(UPSTREAM_ROOT, resolved)
                manager.setDataRoot(snapshotDir)
                console.log(`[i18n] Lua 数据层使用历史版本 ${resolved.version}（来源 ${resolved.label}），快照：${snapshotDir}`)
            }
            return { manager, deepSortJson: sortMod.deepSortJson }
        })()
    }
    return luaLoaderPromise
}

/**
 * 读取一张 Script/Datas 下的 Lua 表，返回**未排序**的原始 JS 值（按表名缓存）。
 *
 * 与 readLuaTable 走同一取数路径，但跳过 deepSortJson：TextMap_I18n 这类 3 万多条的
 * 大表只为查几行原文时没必要深排序。供 `bun i18n ref` 等只读查询工具复用 luaLoader。
 */
export async function readLuaTableRaw(name: string): Promise<any> {
    if (luaRawCache.has(name)) {
        return luaRawCache.get(name)
    }
    const { manager } = await getLuaLoader()
    const { value, error } = manager.loadScriptValue(path.join("Script", "Datas", `${name}.lua`))
    if (value === undefined) {
        throw new Error(`读取上游 Lua 表 ${name} 失败：${error ?? "未知错误"}`)
    }
    luaRawCache.set(name, value)
    return value
}

/**
 * 读取一张 Script/Datas 下的 Lua 表，返回键深度排序后的 JS 值（与旧的 out/<name>.json 等价）。
 * 结果按表名缓存，避免同一张表（如 TextMap_I18n、Resource）被重复执行。
 */
async function readLuaTable(name: string): Promise<any> {
    if (luaTableCache.has(name)) {
        return luaTableCache.get(name)
    }
    const sorted = (await getLuaLoader()).deepSortJson(await readLuaTableRaw(name))
    luaTableCache.set(name, sorted)
    return sorted
}

/**
 * 前端自造展示名 → 官方文本表 ID 的映射。
 *
 * 少数展示名由前端从数值生成，上游各模块数据集里没有对应文本，按位置比对拿不到译文。
 * 这类词在**官方文本表**（`Script/Datas/TextMap_I18n.lua`）里有权威译名，只是 ID 与模块字段不相干，
 * 因此单独按 ID 取。键是前端实际输出的中文，值是官方 TextMapId。
 */
export const SUPPLEMENTAL_TEXT_MAP_IDS: Record<string, string> = {
    // 迷津房间类型：名称来自游戏脚本 Script/Datas/RougeLikeRoomType.lua，
    // 不在任何一个 i18n 模块数据集里，只能按官方文本表 ID 取权威译名
    战斗: "RougeLike_RoomType_Name_1",
    休整: "RougeLike_RoomType_Name_4",
    奇遇: "RougeLike_RoomType_Name_3",
    高危战斗: "RougeLike_RoomType_Name_5",
    // 钓鱼出现时段
    上午: "UI_Fishing_DayAndNight_Cont_1",
    下午: "UI_Fishing_DayAndNight_Cont_2",
    夜晚: "UI_Fishing_DayAndNight_Cont_3",
    // 钓鱼界面从枚举值生成的展示名（出现时段之外的几项）。
    // 这几个词在 `Fish.json` / `FishingSpot.json` 里没有对应字段，官方文本表却给了权威 ID，
    // 因此按 ID 取；UI_Fishing_AutoSmallToBig 与 UI_Fishing_SmallToBig 同义，取其一即可。
    异种: "UI_Fishing_FishType_2",
    珍鳞: "UI_Fishing_FishType_3",
    珍鳞异种: "UI_Fishing_FishType_4",
    授渔以鱼: "UI_Fishing_SmallToBig",
    鱼饵: "UI_Fishing_FishingLure",
    鱼竿: "UI_Fishing_FishingRod",
    // 模拟器「钓100次」按钮：上游按钓获/图鉴语境给的是同一个词，逐字取官方译名
    钓一次: "UI_Fishing_StartFishing",
    // 密函「获取途径」标签：这三个词由前端 `walnut.data.ts` 自己写死，
    // 不在任何 i18n 模块数据集里（`Walnut.json` 只含名称与奖励），
    // 但官方文本表里有同义的权威 ID —— 按 ID 取，避免另造界面键。
    副本: "UI_Dungeon_Tab_WalnutDungeon",
    委托密函商店: "MAIN_UI_WALNUTBAG",
    // 资源「获取途径」分区标题：详情页与搜索/ Agent 字段用的都是这个中文词，
    // 上游各模块数据集里没有它，按官方文本表 ID 取权威译名。
    获取途径: "UI_Tips_Obtining",
    // 迷津合作模式 Mod 装备部位：界面显示的是「近战武器 / 远程武器」单数形式，
    // 官方文本表只有整句里出现的这些词，故按装备部位条目的 ID 取权威译名
    近战武器: "UI_BAG_Meleeweapon",
    远程武器: "UI_BAG_Longrange",
    "弓（长弓）": "WeaponType_Bow02",
    "弓（短弓）": "WeaponType_Bow01",
    // 招式字段 `tag` 里的「战技 / 终结技」：上游模块数据集里没有这两个词条，
    // 官方文本表里有独立的同形条目（引导与键位提示用的技能名），按 ID 取权威译名。
    战技: "Guide_HighlightButton_Skill1",
    终结技: "Guide_HighlightButton_Skill2",
    // 剧情占位符 {nickname} / {nickname2} 的主角默认名，官方分别给了独立 ID
    维塔: "PlayerDefaultName",
    墨斯: "ExPlayerDefaultName",
    秽兽: "UI_Archive_Tab_InfectionEnemy",
    最大耐受: "UI_Mod_CostIncrease",
    放生获得: "UI_Pet_DecomposeResultResource",
    魔灵: "MAIN_UI_PET",
    魔灵潜质: "MAINUIGUIDE_TITLE_PETTRAIN",
    失活魔灵: "Pet_ResourcePet",
    活力魔灵: "Pet_BattlePet",
    // ---- 以下为对照表必须保留的展示名（与上同等效力）：位置配对拿不到或配不对的中文正典，
    // 按 ID 取权威译名。每条都经 5 语逐条审计：配对一致的已删，剩下的至少在一门语言或引用上扛事。
    称号: "UI_PersonalPage_Title_Name",
    神智: "MAINUIGUIDE_TITLE_SP",
    不朽剧目: "Abyss_Infinite",
    经典剧目: "Abyss_Normal",
    热映剧目: "Abyss_Rotate",

    技能范围: "Attr_SkillRange_Name",
    技能耐久: "Attr_SkillSustain_Name",
    技能威力: "Attr_SkillIntensity_Name",
    技能效益: "Attr_SkillEfficiency_Name",
    充盈威力: "Attr_HyperTriggerRate_Name",
    充盈转化: "Attr_HyperTriggerConvertRate_Name",
    攻击范围: "Attr_AttackRange_Name",
    弹药转化率: "Attr_BulletConver_Name",
    攻击: "Attr_ATK_Name",
    护盾: "Attr_ES_Name",
    生命: "Attr_Hp_Name",
    防御: "Attr_DEF_Name",
    移动速度: "Attr_WalkSpeedModifier_Name",
    子弹爆炸范围: "Attr_AttackRange_Bullet_Name",
    最大弹药: "Attr_BulletMax_Name",
    武器精通: "Attr_ExcelWeaponTag_Name",
    // 升华赛季专属伤害率分区（词条 1030）：规范名与官方文案不同形，按 AttrConfig 的 Name 取权威译名
    赛季增伤: "Attr_DamageRate_NoTag_S0DamageRate_Name",
    // 元素专属伤害率（U14b）：按元素分量导出独立键，官方名为「<元素>属性伤害提升」
    火属性增伤: "Attr_FireDamageRate_Name",
    水属性增伤: "Attr_WaterDamageRate_Name",
    雷属性增伤: "Attr_ThunderDamageRate_Name",
    风属性增伤: "Attr_WindDamageRate_Name",
    光属性增伤: "Attr_LightDamageRate_Name",
    暗属性增伤: "Attr_DarkDamageRate_Name",

    档案: "UI_Chardata_Data",
    出生地: "UI_Chardata_Char_BrithPlace",
    生日: "UI_Chardata_Char_Brithday",
    语音: "UI_CharVoice_Tab",

    暗属性: "UI_Attr_Dark_Name",
    火属性: "UI_Attr_Fire_Name",
    光属性: "UI_Attr_Light_Name",
    雷属性: "UI_Attr_Thunder_Name",
    水属性: "UI_Attr_Water_Name",
    风属性: "UI_Attr_Wind_Name",
    追加伤害: "TERM_Common_AdditionalDmg",
    技能追加伤害: "TERM_Common_AdditionalDmg_Skill",
    技能速度: "TERM_Common_SkillSpeed",
    属性攻击: "Tag_ATK_Attr",
    背水: "Tag_EnmityValue",

    基础: "UI_CameraSystem_Basic",
    技能: "MAIN_UI_SKILL",
    减伤: "Tag_DmgReducion",
    取消: "AFDayEvent_Photo_Cancel",
    全部: "UI_ALL",
    任意: "UI_ImpressionShop_UnlockCon_Any",
    溯源: "MAIN_UI_CARDLEVEL",
    头像: "UI_HeadFrame_Head",
    头像框: "UI_HeadFrame_Frame",
    遗物: "UI_RLArchiveTitle_Treasure",
    灾厄熔炼: "UI_Armory_HyperStrengthen",
    烛芯: "UI_RLArchiveTitle_Blessing",
}

/**
 * 前端展示名 -> 官方中文正典（B类：能用游戏官方名翻译的；A类自创公式键只留 public/i18n）。
 *
 * 学上游 create_translation.py 的 EX_T / root-keys：对照表里只认展示名，上游模块与文本表里
 * 只有正典（如「暴击」->「暴击率」）。导入时按正典查 TextMapContent 取各语言译文，查不到
 * 则按展示名本身回退再查一次；都查不到或译文与展示名相同则跳过（上游改名后旧键自然消失）。
 * 本表每条正典都至少一门语言可解析；新增请先确认正典在 TextMap 存在。
 */
export const TRANSLATION_ALIASES: Record<string, string> = {
    百首: "百首之",
    暴击: "暴击率",
    暴伤: "暴击伤害",
    不死鸟: "不死鸟之",
    触发: "触发概率",
    弹匣: "弹匣容量",
    弹药: "最大弹药",
    多重: "多重射击",
    攻速: "攻击速度",
    海妖: "海妖之",
    换生灵: "换生灵之",
    黄衣: "黄衣之",
    技能伤害: "造成技能伤害",
    金乌: "金乌之",
    近战: "近战武器",
    巨鲸: "巨鲸之",
    冥犬: "冥犬之",
    牧神: "牧神之",
    普攻增伤: "普通攻击伤害",
    歧视: "阵营增伤",
    契约者: "契约者之",
    囚狼: "囚狼之",
    人面狮: "人面狮之",
    审判者: "审判者之",
    狮鹫: "狮鹫之",
    属性穿透: "全属性穿透",
    属性伤: "属性攻击",
    同律近战: "近战同律武器",
    同律远程: "远程同律武器",
    下落增伤: "下落攻击伤害",
    邪龙: "邪龙之",
    蓄力增伤: "蓄力攻击伤害",
    焰灵: "焰灵之",
    夜魔: "夜魔之",
    夜使: "夜使之",
    异化冥犬: "异化冥犬之",
    异化夜魔: "异化夜魔之",
    羽蛇: "羽蛇之",
    远程: "远程武器",
    增伤: "造成的伤害",
    中庭蛇: "中庭蛇之",
    装填: "子弹装填速度",
}

/**
 * 官方文本表 ID → 应用语言字段。
 */
const TEXT_MAP_LOCALE_FIELDS: Record<TranslationLocale, string> = {
    tc: "ContentTC",
    en: "ContentEN",
    jp: "ContentJP",
    kr: "ContentKR",
    fr: "ContentFR",
}

/**
 * 上游非 CN 数据写成裸 TextMap key 时的显式覆盖（逐键冻结，待上游补译后删除）。
 *
 * `Event.json` / `CharAccessory.json` 在部分语言下把这些字段的值直接写成了 TextMap key
 * （如 `Event_Title_10302404`），位置配对会把对照表里原本正常的译文覆盖成 key 本身。
 * 这里按 U18 之前的对照表逐键恢复，**不做**通用的「目标值像 key 就跳过」规则——
 * AGENTS 禁止未批准的静默 fallback，上游补上真译名后应逐条删除本表。
 *
 * 最后两条不是 key 泄漏，而是本轮上游数据自身的小改动，为保持「重生成 diff 仅新增」一并冻结：
 * - tc「身后…余烬」由「余燼」改为「餘燼」（正字修正）；
 * - fr「行迹获取量提高<Highlight>50%</>。」由 `50%` 改为 `50 %`（U+00A0 不换行空格）。
 * 若接受上游修正，逐条删除即可。
 */
const EXPLICIT_TRANSLATION_OVERRIDES: Record<string, Partial<Record<TranslationLocale, string>>> = {}

/**
 * 无官方依据、纯前端自造的展示名译名表。
 *
 * 两类词在官方文本表里都搜不到同义 ID，只能人工指定，键必须与前端实际输出的中文完全一致：
 * - 成就品质：前端把 `quality` 显示成「铜/银/金」；
 * - 魔灵类型之一的「活动魔灵」（`pet.data.ts` 的 `类型: 3`，即无由生这类活动支援魔灵）：
 *   官方只提供了「活力魔灵」（`Pet_BattlePet`）与「失活魔灵」（`Pet_ResourcePet`）两个分类名，
 *   译名按这两个词的构词风格补。
 *
 * 另有「伤害类型」与「招式名」的裸词：官方文本表只有带后缀的整词，没有单独的词条，
 * 只能照官方构词法截取（`灾厄攻击` = Calamity Attack ⇒ 灾厄 = Calamity；
 * `普通攻击伤害` = Normal Attack DMG ⇒ 普通攻击 = Normal Attack）；
 * 招式字段的 `tag` 里还用了缩写「普攻」（= 普通攻击），官方同样没有单独词条，一并按此补。
 *
 * 武器专属机制名同理：`weapon.data.ts` 里写死的技能名「羽化」与招式字段名「[羽化]伤害」「[羽化]额外伤害」
 * 在上游模块数据集里没有独立词条，官方文本表也只有整句里的 `[羽化]`。
 * 译名照官方整句取（en `[Eclosion]`、fr `[Éclosion]`、kr `[우화]`、jp/tc `[羽化]`）；
 * tag 里的「充盈」按官方构词法从「充盈伤害」(Overflow Damage)、「充盈威力」(Overflow Intensity) 截取。
 *
 * 钓鱼界面里由前端**文案模板 + 数值**拼出来的句子没有官方原文，不进这张表——
 * 它们走 `translations.data.ts` 里对应的**整句模板键**（如「额外奖励(概率:{{prob}})」），
 * 由界面直接 `$t` 取用，避免在此处按词硬拼出语法不通的译文。
 *
 * 升华（DNASeason）的武器面板规范名同样按官方名冻结：`普通近战攻击` 这类规范名不在 TextMap
 * （无法走 TRANSLATION_ALIASES），官方名只出现在上游 DNASeason 的 `name` 字段。近战 / 同律近战
 * 与全部 tc 直接照抄该字段；远程 / 同律远程的非 CN 名在上游漏成 TextMap key
 * （`Attr_WeaponATKModifierRate_CRanged_Name`），故按上游已用的官方措辞
 * （`RLBlessing_Desc_201` / `207` / `208` / `202`、`MOD_DESC_3311` 等整句里的
 * Standard / Ranged / Consonance / 通常遠隔 / 일반 원거리 / armes à distance）补全。
 * zh-CN 一侧由同名根键（`bun i18n add`）给出同一官方名。
 */
export const SUPPLEMENTAL_TRANSLATIONS: Record<TranslationLocale, Record<string, string>> = {
    tc: {
        铜: "銅",
        银: "銀",
        活动魔灵: "活動魔靈",
        守护机关1: "守護機關1",
        灾厄: "災厄",
        普通攻击: "普通攻擊",
        普攻: "普攻",
        羽化: "羽化",
        "[羽化]伤害": "[羽化]傷害",
        "[羽化]额外伤害": "[羽化]額外傷害",
        充盈: "充盈",
        // 上游 translation.json 曾含、现按位置配对拿不到的对照（旧 translations.data.ts 存量回填）
        独立增伤: "獨立增傷",
        段数: "段數",
        额外字段: "額外欄位",
        贯穿: "貫穿",
        削韧: "削韌",
        延迟: "延遲",
        连段: "連段",
        震荡: "震盪",
        // 角色/武器属性名（CharAttr/WeaponAttr）：独立词条，上游模块位置配对拿不到
        // 官方译名照抄上游 final/i18n/<locale>/translation.json；缺失的按官方构词法补
        // （增伤 Damage Dealt、技能追加伤害 Additional Skill DMG、独立增伤 Independent damage increase 等家族）
        无视防御: "無視防禦",
        有效生命: "有效生命",
        失衡易伤: "失衡易傷",
        元素增伤: "元素增傷",
        物理增伤: "物理增傷",
        技能独立增伤: "技能獨立增傷",
        技能无视防御: "技能無視防禦",
        技能触发: "技能觸發",
        技能倍率加数: "技能倍率加數",
        技能倍率乘数: "技能倍率乘數",
        技能倍率赋值: "技能倍率賦值",
        召唤物属性继承比例: "召喚物屬性繼承比例",
        召唤物攻击速度: "召喚物攻擊速度",
        召唤物范围: "召喚物範圍",
        召唤物独立增伤: "召喚物獨立增傷",
        转切割: "轉切割",
        转贯穿: "轉貫穿",
        转震荡: "轉震盪",
        转灾厄: "轉災厄",
        转充盈: "轉充盈",
        转属克: "轉屬剋",
        转属逆: "轉屬逆",
        武器倍率: "武器倍率",
        召唤物攻击速度转化: "召喚物攻擊速度轉化",
        召唤物范围转化: "召喚物範圍轉化",
        固定攻击: "固定攻擊",
        固定生命: "固定生命",
        // 升华词条规范名 → 官方武器面板名（U14 起上游直接输出规范名，名字本身不在 TextMap）
        普通近战攻击: "普通近戰武器攻擊力",
        普通近战暴击: "普通近戰武器暴擊率",
        普通近战暴伤: "普通近戰武器暴擊傷害",
        普通近战触发: "普通近戰武器觸發概率",
        普通远程攻击: "普通遠端武器攻擊力",
        普通远程暴击: "普通遠端武器暴擊率",
        普通远程暴伤: "普通遠端武器暴擊傷害",
        普通远程触发: "普通遠端武器觸發概率",
        同律近战攻击: "同律近戰武器攻擊力",
        同律近战暴击: "同律近戰武器暴擊率",
        同律近战暴伤: "同律近戰武器暴擊傷害",
        同律近战触发: "同律近戰武器觸發概率",
        同律远程攻击: "同律遠端武器攻擊力",
        同律远程暴击: "同律遠端武器暴擊率",
        同律远程暴伤: "同律遠端武器暴擊傷害",
        同律远程触发: "同律遠端武器觸發概率",
        近战增伤: "近戰武器傷害",
        远程增伤: "遠端武器傷害",
        // 2002 手写词缀仍在用的复合名：官方无对应词条，按「近战武器 + 普通攻击独立增伤」构词
        近战普攻独立增伤: "近戰武器普通攻擊獨立增傷",
    },
    en: {
        铜: "Bronze",
        银: "Silver",
        活动魔灵: "Event Geniemon",
        守护机关1: "Guard Device 1",
        灾厄: "Calamity",
        普通攻击: "Normal Attack",
        普攻: "Normal Attack",
        羽化: "Eclosion",
        "[羽化]伤害": "[Eclosion] Damage",
        "[羽化]额外伤害": "[Eclosion] Bonus Damage",
        充盈: "Overflow",
        // Restored from legacy translations.data.ts (present in upstream translation.json, unreachable by positional pairing)
        独立增伤: "Independent damage increase",
        段数: "Hits",
        额外字段: "Extra Fields",
        贯穿: "Spike",
        宝物组: "Treasure group",
        弹片伤害: "Bullet DMG",
        祝福组: "Blessing group",
        削韧: "Toughness Damage",
        延迟: "Delay",
        卡肉: "Hit Stop",
        连段: "Combo",
        切割: "Slash",
        震荡: "Smash",
        // Char/Weapon attr names: standalone terms unreachable by positional pairing.
        // Official translations copied from upstream final/i18n/en/translation.json;
        // missing ones follow official wording (Damage Dealt / Additional Skill DMG /
        // Independent damage increase families).
        无视防御: "Ignore defense",
        有效生命: "Effective HP",
        失衡易伤: "Unbalanced and prone to injury",
        元素增伤: "Elemental Damage Dealt",
        物理增伤: "Physical Damage Dealt",
        技能独立增伤: "Independent Skill damage increase",
        技能无视防御: "Skill Ignore Defense",
        技能触发: "Skill Trigger",
        技能倍率加数: "Additive Skill Multiplier",
        技能倍率乘数: "Multiplicative Skill Multiplier",
        技能倍率赋值: "Skill Multiplier (Set)",
        召唤物属性继承比例: "Summon Attribute Inheritance",
        召唤物攻击速度: "Summon Attack Speed",
        召唤物范围: "Summon Range",
        召唤物独立增伤: "Independent Summon damage increase",
        转切割: "Convert to Slash",
        转贯穿: "Convert to Spike",
        转震荡: "Convert to Smash",
        转灾厄: "Convert to Calamity",
        转充盈: "Convert to Overflow",
        转属克: "Convert to Counter Element",
        转属逆: "Convert to Weak Element",
        武器倍率: "Weapon Multiplier",
        召唤物攻击速度转化: "Summon ATK Speed Conversion",
        召唤物范围转化: "Summon Range Conversion",
        固定攻击: "Flat ATK",
        固定生命: "Flat HP",
        // Ascension affix canonical names → official weapon-panel names (upstream emits canonical names since U14)
        普通近战攻击: "Standard Melee Weapon ATK",
        普通近战暴击: "Standard Melee Weapon CRIT Chance",
        普通近战暴伤: "Standard Melee Weapon CRIT DMG",
        普通近战触发: "Standard Melee Weapon Trigger Probability",
        普通远程攻击: "Standard Ranged Weapon ATK",
        普通远程暴击: "Standard Ranged Weapon CRIT Chance",
        普通远程暴伤: "Standard Ranged Weapon CRIT DMG",
        普通远程触发: "Standard Ranged Weapon Trigger Probability",
        同律近战攻击: "Melee Consonance Weapon ATK",
        同律近战暴击: "Melee Consonance Weapon CRIT Chance",
        同律近战暴伤: "Melee Consonance Weapon CRIT DMG",
        同律近战触发: "Melee Consonance Weapon Trigger Probability",
        同律远程攻击: "Ranged Consonance Weapon ATK",
        同律远程暴击: "Ranged Consonance Weapon CRIT Chance",
        同律远程暴伤: "Ranged Consonance Weapon CRIT DMG",
        同律远程触发: "Ranged Consonance Weapon Trigger Probability",
        近战增伤: "Melee Weapon DMG",
        远程增伤: "Ranged Weapon DMG",
        // 2002's surviving composed name (no official compound entry)
        近战普攻独立增伤: "Independent Melee Weapon Normal Attack damage increase",
    },
    jp: {
        铜: "銅",
        银: "銀",
        活动魔灵: "イベントジェネモン",
        守护机关1: "守護装置1",
        灾厄: "災厄",
        普通攻击: "通常攻撃",
        普攻: "通常攻撃",
        羽化: "羽化",
        "[羽化]伤害": "[羽化]ダメージ",
        "[羽化]额外伤害": "[羽化]追加ダメージ",
        充盈: "チャージ",
        独立增伤: "独立ダメージ増加",
        额外字段: "追加フィールド",
        贯穿: "貫通",
        宝物组: "宝物グループ",
        弹片伤害: "破片によるダメージ",
        祝福组: "祝福グループ",
        削韧: "靭性削り",
        延迟: "遅延",
        卡肉: "ヒットストップ",
        连段: "コンボ",
        切割: "切断",
        震荡: "衝撃",
        // Char/Weapon 属性名：独立词条，位置配对拿不到。官方译名照抄上游 translation.json，缺失按官方构词补。
        无视防御: "防御無視",
        有效生命: "有効生命",
        失衡易伤: "バランスが崩れて怪我をしやすい",
        元素增伤: "元素ダメージ増加",
        物理增伤: "物理ダメージ増加",
        技能独立增伤: "スキル独立ダメージ増加",
        技能无视防御: "スキル防御無視",
        技能触发: "スキル発動",
        技能倍率加数: "スキル倍率加算",
        技能倍率乘数: "スキル倍率乗算",
        技能倍率赋值: "スキル倍率設定",
        召唤物属性继承比例: "召喚ユニット属性継承率",
        召唤物攻击速度: "召喚ユニット攻撃速度",
        召唤物范围: "召喚ユニット範囲",
        召唤物独立增伤: "召喚ユニット独立ダメージ増加",
        转切割: "切断変換",
        转贯穿: "貫通変換",
        转震荡: "衝撃変換",
        转灾厄: "災厄変換",
        转充盈: "チャージ変換",
        转属克: "カウンター属性変換",
        转属逆: "逆属性変換",
        武器倍率: "武器倍率",
        召唤物攻击速度转化: "召喚ユニット攻撃速度変換",
        召唤物范围转化: "召喚ユニット範囲変換",
        固定攻击: "固定攻撃力",
        固定生命: "固定HP",
        // 升华词条规范名 → 官方武器面板名（U14 起上游直接输出规范名）
        普通近战攻击: "通常近接武器攻撃力",
        普通近战暴击: "通常近接武器クリティカル率",
        普通近战暴伤: "通常近接武器クリティカルダメージ",
        普通近战触发: "通常近接武器の発動確率",
        普通远程攻击: "通常遠隔武器攻撃力",
        普通远程暴击: "通常遠隔武器クリティカル率",
        普通远程暴伤: "通常遠隔武器クリティカルダメージ",
        普通远程触发: "通常遠隔武器の発動確率",
        同律近战攻击: "同調近接武器攻撃力",
        同律近战暴击: "同調近接武器クリティカル率",
        同律近战暴伤: "同調近接武器クリティカルダメージ",
        同律近战触发: "同調近接武器の発動確率",
        同律远程攻击: "同調遠隔武器攻撃力",
        同律远程暴击: "同調遠隔武器クリティカル率",
        同律远程暴伤: "同調遠隔武器クリティカルダメージ",
        同律远程触发: "同調遠隔武器の発動確率",
        近战增伤: "近接武器ダメージ",
        远程增伤: "遠隔武器ダメージ",
        // 2002 の複合名（公式の複合語なし）
        近战普攻独立增伤: "近接武器通常攻撃独立ダメージ増加",
    },
    kr: {
        铜: "동",
        银: "은",
        活动魔灵: "이벤트 마령",
        守护机关1: "수호 기관 1",
        灾厄: "재앙",
        普通攻击: "기본 공격",
        普攻: "기본 공격",
        羽化: "우화",
        "[羽化]伤害": "[우화] 대미지",
        "[羽化]额外伤害": "[우화] 추가 대미지",
        充盈: "오버차지",
        独立增伤: "독립 피해 증가",
        段数: "타수",
        额外字段: "추가 필드",
        贯穿: "관통",
        宝物组: "보물 그룹",
        弹片伤害: "파편 손상",
        祝福组: "축복 그룹",
        削韧: "강인도削减",
        延迟: "지연",
        卡肉: "히트 스톱",
        连段: "콤보",
        切割: "베기",
        震荡: "진동",
        // Char/Weapon 속성명: 위치 매칭으로 수집 불가. 공식 번역은 upstream translation.json 그대로, 나머지는 공식 조어법 준용.
        无视防御: "방어 무시",
        有效生命: "유효 수명",
        失衡易伤: "불균형하고 부상당하기 쉬운",
        元素增伤: "속성 피해 증가",
        物理增伤: "물리 피해 증가",
        技能独立增伤: "스킬 독립 피해 증가",
        技能无视防御: "스킬 방어 무시",
        技能触发: "스킬 발동",
        技能倍率加数: "스킬 배율 가산",
        技能倍率乘数: "스킬 배율 승산",
        技能倍率赋值: "스킬 배율 설정",
        召唤物属性继承比例: "소환물 속성 계승 비율",
        召唤物攻击速度: "소환물 공격 속도",
        召唤物范围: "소환물 범위",
        召唤物独立增伤: "소환물 독립 피해 증가",
        转切割: "베기 전환",
        转贯穿: "관통 전환",
        转震荡: "진동 전환",
        转灾厄: "재앙 전환",
        转充盈: "오버차지 전환",
        转属克: "카운터 속성 전환",
        转属逆: "역속성 전환",
        武器倍率: "무기 배율",
        召唤物攻击速度转化: "소환물 공격 속도 전환",
        召唤物范围转化: "소환물 범위 전환",
        固定攻击: "고정 공격",
        固定生命: "고정 HP",
        // 升华词条规范名 → 官方武器面板名（U14 起上游直接输出规范名）
        普通近战攻击: "일반 근접 무기 공격력",
        普通近战暴击: "일반 근접 무기 크리티컬 확률",
        普通近战暴伤: "일반 근접 무기 크리티컬 대미지",
        普通近战触发: "일반 근접 무기 발동 확률",
        普通远程攻击: "일반 원거리 무기 공격력",
        普通远程暴击: "일반 원거리 무기 크리티컬 확률",
        普通远程暴伤: "일반 원거리 무기 크리티컬 대미지",
        普通远程触发: "일반 원거리 무기 발동 확률",
        同律近战攻击: "근접 동조 무기 공격력",
        同律近战暴击: "근접 동조 무기 크리티컬 확률",
        同律近战暴伤: "근접 동조 무기 크리티컬 대미지",
        同律近战触发: "근접 동조 무기 발동 확률",
        同律远程攻击: "원거리 동조 무기 공격력",
        同律远程暴击: "원거리 동조 무기 크리티컬 확률",
        同律远程暴伤: "원거리 동조 무기 크리티컬 대미지",
        同律远程触发: "원거리 동조 무기 발동 확률",
        近战增伤: "근접 무기 대미지",
        远程增伤: "원거리 무기 대미지",
        // 2002의 복합명(공식 복합 표제어 없음)
        近战普攻独立增伤: "근접 무기 기본 공격 독립 피해 증가",
    },
    fr: {
        铜: "Bronze",
        银: "Argent",
        活动魔灵: "Géniemon d'événement",
        守护机关1: "Dispositif de garde 1",
        灾厄: "Calamité",
        普通攻击: "Attaque normale",
        普攻: "Attaque normale",
        羽化: "Éclosion",
        "[羽化]伤害": "[Éclosion] Dégâts",
        "[羽化]额外伤害": "[Éclosion] Dégâts supplémentaires",
        充盈: "Surabondance",
        独立增伤: "Augmentation de dégâts indépendante",
        段数: "Nombre de coups",
        额外字段: "Champs supplémentaires",
        贯穿: "perforants",
        宝物组: "Groupe de trésors",
        弹片伤害: "Dégâts de projectiles",
        祝福组: "Groupe de bénédictions",
        削韧: "Dégâts de ténacité",
        延迟: "Délai",
        卡肉: "Hit Stop",
        连段: "Combo",
        切割: "tranchants",
        震荡: "contondants",
        // Noms d'attributs Char/Weapon : termes isolés hors appariement positionnel.
        // Traductions officielles reprises de upstream translation.json, le reste suit la phraséologie officielle.
        无视防御: "Ignore la défense",
        有效生命: "PV effectifs",
        失衡易伤: "Déséquilibré et vulnérable aux blessures",
        元素增伤: "Augmentation de dégâts élémentaires",
        物理增伤: "Augmentation de dégâts physiques",
        技能独立增伤: "Augmentation de dégâts indépendants de compétence",
        技能无视防御: "Ignore la défense (compétence)",
        技能触发: "Déclenchement de compétence",
        技能倍率加数: "Multiplicateur de compétence (additif)",
        技能倍率乘数: "Multiplicateur de compétence (multiplicatif)",
        技能倍率赋值: "Multiplicateur de compétence (fixe)",
        召唤物属性继承比例: "Héritage des attributs des invocations",
        召唤物攻击速度: "Vitesse d'attaque des invocations",
        召唤物范围: "Portée des invocations",
        召唤物独立增伤: "Augmentation de dégâts indépendants des invocations",
        转切割: "Conversion tranchante",
        转贯穿: "Conversion perforante",
        转震荡: "Conversion contondante",
        转灾厄: "Conversion calamité",
        转充盈: "Conversion de Surabondance",
        转属克: "Conversion en contre-élément",
        转属逆: "Conversion en élément désavantageux",
        武器倍率: "Multiplicateur d'arme",
        召唤物攻击速度转化: "Conversion de vitesse d'attaque des invocations",
        召唤物范围转化: "Conversion de portée des invocations",
        固定攻击: "ATQ fixe",
        固定生命: "PV fixes",
        // 升华词条规范名 → 官方武器面板名（U14 起上游直接输出规范名）
        普通近战攻击: "ATQ des armes de mêlée standards",
        普通近战暴击: "Taux CRIT des armes de mêlée standards",
        普通近战暴伤: "Dégâts CRIT des armes de mêlée standards",
        普通近战触发: "Chance de déclenchement des armes de mêlée standards",
        普通远程攻击: "ATQ des armes à distance standards",
        普通远程暴击: "Taux CRIT des armes à distance standards",
        普通远程暴伤: "Dégâts CRIT des armes à distance standards",
        普通远程触发: "Chance de déclenchement des armes à distance standards",
        同律近战攻击: "ATQ des armes de mêlée de Consonance",
        同律近战暴击: "Taux CRIT des armes de mêlée de Consonance",
        同律近战暴伤: "Dégâts CRIT des armes de mêlée de Consonance",
        同律近战触发: "Chance de déclenchement des armes de mêlée de Consonance",
        同律远程攻击: "ATQ des armes à distance de Consonance",
        同律远程暴击: "Taux CRIT des armes à distance de Consonance",
        同律远程暴伤: "Dégâts CRIT des armes à distance de Consonance",
        同律远程触发: "Chance de déclenchement des armes à distance de Consonance",
        近战增伤: "DGT d’arme de mêlée",
        远程增伤: "DGT d’arme à distance",
        // Nom composé conservé pour 2002 (aucun composé officiel)
        近战普攻独立增伤: "Augmentation de dégâts indépendants des attaques normales des armes de mêlée",
    },
}

/**
 * 上游 i18n 源里承载「零散游戏文案」的各模块数据集。
 *
 * 与 translation.json（已是一张扁平的「中文原文 → 译文」表）不同，这里每个文件都是
 * **按语言独立的数据集**：结构与字段名在简繁/各语言下一致，只有文本值不同。
 * 因此按位置同步遍历两侧，即可把同一字段的简体中文原文与目标语言译文配成对照。
 */
export const TRANSLATION_SOURCE_FILES = [
    "Archive.json",
    "AbyssBuff.json",
    "AbyssDungeon.json",
    "Achievement.json",
    "BackpackPuzzleItem.json",
    "BackpackPuzzleLevel.json",
    "BookSeriesArchive.json",
    "Char.json",
    "CharAccessory.json",
    "Clue.json",
    "Cutoff.json",
    "Dispatch.json",
    "DNASeason.json",
    "DNASeasonEquip.json",
    "DNASeasonProgress.json",
    "DNASeasonRift.json",
    "Draft.json",
    "Dungeon.json",
    "DynQuest.json",
    "Event.json",
    "ExtraExcelWeapon.json",
    "ExtractionTreasure.json",
    "ExtractionTreasureBag.json",
    "ExtractionTreasureContainer.json",
    "ExtractionTreasureMechanism.json",
    "Fish.json",
    "FishingSpot.json",
    "ForgeLevelQuest.json",
    "Hair.json",
    "HardBoss.json",
    "HeadFrame.json",
    "HeadSculpture.json",
    "ImpressionShop.json",
    "IronSurvivalMonsterSpawn.json",
    "IronTicket.json",
    "Mod.json",
    "Monster.json",
    "MonsterStrongAffixes.json",
    "Mount.json",
    "Music.json",
    "MusicScore.json",
    "Npc.json",
    "OptReward.json",
    "Pet.json",
    "PetEntry.json",
    "QuestChain.json",
    "RaidBuff.json",
    "Region.json",
    "RegionPoint.json",
    "RegionReputation.json",
    "Resource.json",
    "Review.json",
    "Reward.json",
    "RobotEquip.json",
    "RougeLikeBlessing.json",
    "RougeLikeBlessingGroup.json",
    "RougeLikeContract.json",
    "RougeLikeRoom.json",
    "RougeLikeStoryEvent.json",
    "RougeLikeTalent.json",
    "RougeLikeTalentBranch.json",
    "RougeLikeTreasure.json",
    "RougeLikeTreasureGroup.json",
    "RougeProClass.json",
    "RougeProContract.json",
    "RougeProConvert.json",
    "RougeProDifficulty.json",
    "RougeProEffect.json",
    "RougeProSeason.json",
    "RougeProShopRandom.json",
    "RougeProTalent.json",
    "RougeProTreasure.json",
    "RougeProTreasureGroup.json",
    "RougeProTreasureRandom.json",
    "RougePro_Defence.json",
    "RougePro_Event.json",
    "RougePro_EventArea.json",
    "RougePro_Exterminate.json",
    "RougePro_KillEliteMob.json",
    "RougePro_MSRound.json",
    "RougePro_MonsterSP.json",
    "RougePro_Occupation.json",
    "RougePro_RewardDropBox.json",
    "RougePro_Room.json",
    "RougePro_SabotagePro.json",
    "RougePro_SurvivalPro.json",
    "ShopItem.json",
    "Skin.json",
    "SkinGacha.json",
    "SkinGachaCumulative.json",
    "SkinGachaItem.json",
    "SkinGachaTab.json",
    "SkinGachaType.json",
    "SoloTreasure.json",
    "SoloTreasureDrop.json",
    "SoloTreasureGamePlay.json",
    "SubRegion.json",
    "Title.json",
    "TitleFrame.json",
    "TreasureHuntProgress.json",
    "TreasureHuntRepeatDungeon.json",
    "TreasureHuntStoryDungeon.json",
    "Walnut.json",
    "Weapon.json",
    "WeaponAccessory.json",
    "WeaponSkin.json",
    "Wiki.json",
] as const

/**
 * 不参与对照表生成的模块。
 *
 * 这四个模块在前端已有按语言切分的独立 data 文件（`quest.*.data.ts` / `partytopic.*.data.ts` /
 * `charvoice.*.data.ts` / `charext.*.data.ts`），组件按数据语言直接加载对应数据集，
 * 不经 i18next，因此收进对照表只会白占包体（合计约 3.8MB）。
 * storySummary 只有简体中文，无法构成对照。
 */
export const TRANSLATION_EXCLUDED_SOURCES = new Set([
    "QuestStory.json",
    "PartyTopic.json",
    "CharVoice.json",
    "CharDataTarget.json",
    "storySummary.json",
])

type MappingContext = {
    /** 目标文件绝对路径 */
    targetFile: string
    /** 目标文件原始文本 */
    originalText: string
    /** 目标文件 AST */
    sourceFile: ts.SourceFile
}

type Mapping = {
    source: string | ((context: MappingContext) => Promise<GeneratedReplacement[]> | GeneratedReplacement[])
    targetStem: string
    targetVar: string
    locales?: readonly string[]
    targetVars?: Partial<Record<Locale, string>>
    postProcess?: (value: unknown) => unknown
}

type GeneratedReplacement = {
    targetVar: string
    /** 原始 JS 值，写入前才序列化，便于与文件现有值做语义 diff */
    value: unknown
    /**
     * 可选：对目标文件做额外文本改写（返回替换区间，null 表示无改动）。
     * 用于 PreRaidRank 导入时按当前赛季从奖励表补齐 PreRaidRankRewardVersions。
     */
    augment?: () => { start: number; end: number; text: string } | null
}

/** 限时奖池活动行裁剪后保留的前端有用字段。
 *
 * 上游 `LimitedPrizePool` 原始行还带一堆前端用不到的资源路径
 * （`BigPrizeBPPath` / `ProcessBPPath` / `ResultBPPath` / `HistoryBPPath` / `RoundBPPath` 及其 Mobile 版、
 * `BigPrizeVideoPath` / `BigPrizeSoundEffects` / `ProcessSoundEffects`），全部丢掉，
 * 只保留模拟器与集齐奖励 UI 真正消费的三个字段。
 */
type TrimmedLimitedPrizePool = {
    EventId: number
    LimitedPrizePoolId: number[]
    ExtraItem?: Record<string, [number, number, number]>
}

/**
 * 归一化限时奖池的 ExtraItem（集齐奖励）。
 *
 * 上游 Lua 形状：以奖品档位索引（1-based，对应当轮 `LimitedPrizeItem.Type/Id/Count` 的下标，
 * 允许稀疏，如玩偶池只有 2/3/4）为键、`[物品类型索引, 物品ID, 数量]` 三元组为值的表。
 * 经 LuaDataManager 导出后，稠密表（1~N 连续）变成 JS 数组、稀疏表变成对象，两种形状都要收敛。
 *
 * 对齐游戏内 UI（`WBP_LimitedPrizePool_Dialog_CollectReward_C:BuildCategoryContents` /
 * `WBP_LimitedPrizePool_CollectReward_Doll_C:HasValidCollectRewardData`）：
 * 以 PrizeIndex 取 `ExtraInfo = ExtraItem[PrizeIndex]`，`ExtraInfo[1]` 经 `ItemUtils.GetItemType`
 * （0=Char … 6=Resource 7=HeadFrame 8=HeadSculpture 9=Background）解析为奖励类型，
 * `ExtraInfo[2]` 为奖励物品 ID、`ExtraInfo[3]` 为数量；同时用同一下标取当轮奖品的
 * `Type/Id/Count` 作为集齐判定条件。
 *
 * @param extra 上游原始 ExtraItem（数组或对象）。
 * @param eventId 所属活动 ID（仅用于报错定位）。
 * @returns 归一化后的 `档位索引字符串 -> [类型索引, 物品ID, 数量]`，缺失/空表时返回 undefined。
 */
function normalizeLimitedPrizeExtraItem(extra: unknown, eventId: string | number): Record<string, [number, number, number]> | undefined {
    if (extra === undefined || extra === null) {
        return undefined
    }
    const entries: Array<[string, unknown]> = Array.isArray(extra)
        ? extra.map((item, index) => [String(index + 1), item] as [string, unknown])
        : isRecord(extra)
          ? Object.entries(extra)
          : []
    if (!Array.isArray(extra) && !isRecord(extra)) {
        throw new Error(`LimitedPrizePool[${eventId}].ExtraItem 形状异常：既不是数组也不是对象`)
    }
    const record: Record<string, [number, number, number]> = {}
    for (const [key, item] of entries) {
        const index = Number(key)
        if (!Number.isInteger(index) || index <= 0) {
            throw new Error(`LimitedPrizePool[${eventId}].ExtraItem 键异常：${key}`)
        }
        if (!Array.isArray(item) || item.length !== 3 || !item.every(part => typeof part === "number")) {
            throw new Error(`LimitedPrizePool[${eventId}].ExtraItem[${key}] 形状异常：应为 [物品类型索引, 物品ID, 数量] 三元组`)
        }
        record[String(index)] = [item[0], item[1], item[2]]
    }
    // 按档位索引数值排序，保证同样输入产出同样的文件内容
    const sorted: Record<string, [number, number, number]> = {}
    for (const key of Object.keys(record).sort((left, right) => Number(left) - Number(right))) {
        sorted[key] = record[key]
    }
    return Object.keys(sorted).length > 0 ? sorted : undefined
}

/**
 * 裁剪限时奖池活动表，只保留前端有用的字段。
 * @param pools 上游 `LimitedPrizePool` 原始表（以 EventId 为键）。
 * @returns 以 EventId 为键的裁剪表。
 */
function trimLimitedPrizePools(pools: unknown): Record<string, TrimmedLimitedPrizePool> {
    if (!isRecord(pools)) {
        throw new Error("LimitedPrizePool 后处理只支持对象源")
    }
    const trimmed: Record<string, TrimmedLimitedPrizePool> = {}
    for (const [key, row] of Object.entries(pools)) {
        if (!isRecord(row)) {
            throw new Error(`LimitedPrizePool[${key}] 不是对象`)
        }
        const { EventId, LimitedPrizePoolId, ExtraItem } = row as Record<string, unknown>
        if (typeof EventId !== "number" || !Array.isArray(LimitedPrizePoolId)) {
            throw new Error(`LimitedPrizePool[${key}] 缺少 EventId / LimitedPrizePoolId`)
        }
        const trimmedRow: TrimmedLimitedPrizePool = {
            EventId,
            LimitedPrizePoolId: LimitedPrizePoolId as number[],
        }
        const extra = normalizeLimitedPrizeExtraItem(ExtraItem, key)
        if (extra) {
            trimmedRow.ExtraItem = extra
        }
        trimmed[key] = trimmedRow
    }
    return trimmed
}

/** sRGB（0–255）转线性 RGB，供缺 Actual 字段的色板兜底（保留 4 位小数）。 */
function srgbToLinear(rgb: number[]): [number, number, number] {
    const convert = (value: number) => Math.round(srgbChannelToLinear(value) * 10000) / 10000
    return [convert(rgb[0]), convert(rgb[1]), convert(rgb[2])]
}

/** 怪物等级曲线行（`d/levelup.data.ts` 的 `mobLevelUp`，`leveled/LeveledMonster.ts` 按等级取档）。 */
export type MobLevelUpRow = {
    atk: number
    hp: number
    es: number
    rhp: number
    res: number
}

/**
 * 从上游 `Script/Datas/LevelUp.lua` 全量等级行提取怪物等级曲线。
 * @param table 上游 LevelUp 表（`readLuaTable` 返回的深排序值）。
 * @returns 按等级升序的五列倍率（`ATKMon / MaxHpMon / MaxESMon / RougeMaxHpMon / RougeMaxESMon`）。
 */
export function buildMobLevelUp(table: unknown): MobLevelUpRow[] {
    const rows: Array<Record<string, unknown>> = Array.isArray(table)
        ? (table as Array<Record<string, unknown>>)
        : isRecord(table)
          ? Object.keys(table)
                .map(Number)
                .sort((left, right) => left - right)
                .map(key => (table as Record<string, Record<string, unknown>>)[String(key)])
          : []
    if (rows.length === 0) {
        throw new Error("LevelUp 怪物曲线提取失败：上游 LevelUp 表为空或形状异常")
    }
    return rows.map((row, index) => {
        const level = index + 1
        if (row.Level !== undefined && row.Level !== level) {
            throw new Error(`LevelUp 等级不连续：下标 ${index} 对应 Level ${String(row.Level)}（期望 ${level}）`)
        }
        const pick = (field: string): number => {
            const value = row[field]
            if (typeof value !== "number" || !Number.isFinite(value)) {
                throw new Error(`LevelUp[${level}] 缺少数值字段 ${field}`)
            }
            return value
        }
        return { atk: pick("ATKMon"), hp: pick("MaxHpMon"), es: pick("MaxESMon"), rhp: pick("RougeMaxHpMon"), res: pick("RougeMaxESMon") }
    })
}

/**
 * 上游资源名勘误表：`icon` 字段里上游写错的名字 → pak 里的真实资产名。
 * 与 bust 的大小写纠正（resolveUpstreamBusts）同一类问题，但 icon 不是整表字段、
 * 藏在各行嵌套结构里，无法按基名批量定位，只能逐条登记：
 * - `Songlu01_02` → `Songlu01_2`：松露 510111 子技能图标，pak 里只有 `T_Skill_Songlu01_2`（无零填充）
 * - `T_Jingjie` / `T_Tiequan` → `T_Head_JT_*`：机傀头像，上游写的是场景贴图名，UI 图标在 Head/Monster 下
 * 上游修复后把对应行删掉即可（改名幂等，留着也无害）。
 */
const UPSTREAM_ICON_CORRECTIONS: Record<string, string> = {
    Songlu01_02: "Songlu01_2",
    T_Jingjie: "T_Head_JT_Jingjie",
    T_Tiequan: "T_Head_JT_Tiequan",
}

/**
 * 递归修正数据行里 `icon` 字段的上游错误资源名（原地改写并返回原值，配合 postProcess 用）。
 * 只处理键名为 `icon` 的字符串值，不动其他字段（如场景贴图路径里合法的 T_Jingjie 引用）。
 * @param value 映射源解析出的 JSON 值
 * @returns 原值（已原地修正）
 */
export function correctUpstreamIconNames<T>(value: T): T {
    const visit = (node: unknown): void => {
        if (Array.isArray(node)) {
            for (const item of node) visit(item)
            return
        }
        if (!isRecord(node)) return
        for (const [key, entry] of Object.entries(node)) {
            if (key === "icon" && typeof entry === "string" && entry in UPSTREAM_ICON_CORRECTIONS) {
                node[key] = UPSTREAM_ICON_CORRECTIONS[entry]
                continue
            }
            visit(entry)
        }
    }
    visit(value)
    return value
}

const MAPPINGS: Mapping[] = [
    { source: "Archive", targetStem: "archive", targetVar: "archiveData", locales: ["cn"] },
    { source: "AbyssBuff", targetStem: "abyss", targetVar: "abyssBuffs", locales: ["cn"] },
    { source: "AbyssDungeon", targetStem: "abyss", targetVar: "abyssDungeons", locales: ["cn"] },
    { source: "Achievement", targetStem: "achievement", targetVar: "t", locales: ["cn"] },
    { source: "BackpackPuzzleItem", targetStem: "backpackpuzzle", targetVar: "backpackPuzzleItems", locales: ["cn"] },
    { source: "BackpackPuzzleLevel", targetStem: "backpackpuzzle", targetVar: "backpackPuzzleLevels", locales: ["cn"] },
    { source: "BookSeriesArchive", targetStem: "book", targetVar: "booksData", locales: ["cn"] },
    { source: "Char", targetStem: "char", targetVar: "t", locales: ["cn"], postProcess: correctUpstreamIconNames },
    { source: "CharAccessory", targetStem: "accessory", targetVar: "charAccessoryData", locales: ["cn"] },
    { source: "Clue", targetStem: "clue", targetVar: "clueData", locales: ["cn"] },
    {
        // 角色档案：正文走 Quest 模式（按 id 取文本），不分语言文件——
        // 各语言共用一份中文结构（charExtData），名称 / 解锁条件 / 正文的译文按语言各压成一张
        // id→文本大表（charExtTextTc/En/Fr/Jp/Kr），随同一文件下发，不进 translations 对照表。
        // 转换在导入阶段完成（见 buildCharExtDataWithTextTables）。
        source: async () => {
            const { charExtData, textTables } = await buildCharExtDataWithTextTables()
            return [
                { targetVar: "charExtData", value: charExtData },
                ...TRANSLATION_LOCALES.map(locale => ({
                    targetVar: CHAR_EXT_TEXT_VARS[locale],
                    value: textTables[locale],
                })),
            ]
        },
        targetStem: "charext",
        targetVar: "charExtData",
    },
    {
        // 角色语音：台词走 Quest 模式（按 id 取文本），不分语言文件——
        // 各语言共用一份中文结构（charVoiceData），名称 / 台词的译文按语言各压成一张
        // id→文本大表（charVoiceTextTc/En/Fr/Jp/Kr），随同一文件下发，不进 translations 对照表。
        // 上游已有 tc / fr 语音文本，一并纳入（此前只导出了 en / jp / kr）。
        // 转换在导入阶段完成（见 buildCharVoiceDataWithTextTables）。
        source: async () => {
            const { charVoiceData, textTables } = await buildCharVoiceDataWithTextTables()
            return [
                { targetVar: "charVoiceData", value: charVoiceData },
                ...TRANSLATION_LOCALES.map(locale => ({
                    targetVar: CHAR_VOICE_TEXT_VARS[locale],
                    value: textTables[locale],
                })),
            ]
        },
        targetStem: "charvoice",
        targetVar: "charVoiceData",
    },
    { source: "Draft", targetStem: "draft", targetVar: "t", locales: ["cn"] },
    { source: "Dungeon", targetStem: "dungeon", targetVar: "dungeonsData", locales: ["cn"] },
    { source: "Dispatch", targetStem: "dynquest", targetVar: "t", locales: ["cn"] },
    // 升华（DNASeason）：上游 JSON 只保留实体裸 id，导入期派生 parentIds / spawnUnits /
    // 词条方案名与映射状态；刷怪组（normalMonsterIds / eliteMonsterIds）在 source 侧补读 MonsterSpawn。
    ...DNASEASON_TARGET_STEMS.map(stem => ({
        source: async () => buildDnaSeasonReplacements(stem),
        targetStem: stem,
        targetVar: "rawSeasons",
    })),
    { source: "Cutoff", targetStem: "cutoff", targetVar: "cutoffData", locales: ["cn"] },
    { source: "ExtraExcelWeapon", targetStem: "charext", targetVar: "charExtraExcelWeapon", locales: ["cn"] },
    {
        source: "Event",
        targetStem: "event",
        targetVar: "eventData",
        locales: ["cn"],
        postProcess: value => {
            if (!Array.isArray(value)) {
                throw new Error("Event 后处理只支持数组源")
            }
            const event = value.find(row => isRecord(row) && row.id === 1030031)
            if (!isRecord(event)) {
                console.warn("[warn] Event 后处理跳过：快照无 Event[1030031]（老版本尚无该活动）")
                return value
            }
            event.startTime = 1785142800
            return value
        },
    },
    {
        source: async () => {
            return [
                {
                    targetVar: "modConvertData",
                    value: await readLuaTable("ModConvertId2ModId"),
                },
            ]
        },
        targetStem: "convert",
        targetVar: "modConvertData",
    },
    {
        source: async () => {
            return [
                {
                    targetVar: "dynamicRewardMap",
                    value: await readLuaTable("DynamicReward"),
                },
            ]
        },
        targetStem: "hardboss",
        targetVar: "dynamicRewardMap",
    },
    { source: "Fish", targetStem: "fish", targetVar: "fishs", locales: ["cn"] },
    { source: "FishingSpot", targetStem: "fish", targetVar: "fishingSpots", locales: ["cn"] },
    { source: "HardBoss", targetStem: "hardboss", targetVar: "hardBossData", locales: ["cn"] },
    { source: "Hair", targetStem: "accessory", targetVar: "hairData", locales: ["cn"] },
    { source: "IronTicket", targetStem: "iconticket", targetVar: "iconticketData", locales: ["cn"] },
    { source: "HeadSculpture", targetStem: "headsculpture", targetVar: "headSculptureData", locales: ["cn"] },
    { source: "TitleFrame", targetStem: "titleframe", targetVar: "titleFrameData", locales: ["cn"] },
    { source: "HeadFrame", targetStem: "accessory", targetVar: "headFrameData", locales: ["cn"] },
    { source: "ImpressionShop", targetStem: "shop", targetVar: "imprShopData", locales: ["cn"] },
    { source: "Mod", targetStem: "mod", targetVar: "t", locales: ["cn"] },
    { source: "Monster", targetStem: "monster", targetVar: "monsterData", locales: ["cn"] },
    { source: "MonsterStrongAffixes", targetStem: "monstertag", targetVar: "monsterTagData", locales: ["cn"] },
    {
        // 怪物等级曲线：上游 Script/Datas/LevelUp.lua 全量等级行的
        // ATKMon / MaxHpMon / MaxESMon / RougeMaxHpMon / RougeMaxESMon 五列。
        // v1.8.2.1 起上游扩展到 1000 级；`leveled/LeveledMonster.ts` 的 MOB_LEVEL_UP
        // 只是这里的 re-export，数值改动只改上游 + 跑本脚本，不要手写。
        source: async () => [{ targetVar: "mobLevelUp", value: buildMobLevelUp(await readLuaTable("LevelUp")) }],
        targetStem: "levelup",
        targetVar: "mobLevelUp",
    },
    { source: "Mount", targetStem: "mount", targetVar: "mountData", locales: ["cn"] },
    { source: "Music", targetStem: "music", targetVar: "musicData", locales: ["cn"] },
    { source: "MusicScore", targetStem: "music", targetVar: "musicScoreData", locales: ["cn"] },
    { source: "Npc", targetStem: "npc", targetVar: "npcData", locales: ["cn"] },
    { source: "OptReward", targetStem: "optreward", targetVar: "optRewardData", locales: ["cn"] },
    // 容器实体表：ExtractionTreasureMechanism 的超集（额外带 UnitBPPath 外形与 SoloTreasureDrop 爆率），故取代前者
    { source: "ExtractionTreasureContainer", targetStem: "solotreasure", targetVar: "extractionTreasureContainerData", locales: ["cn"] },
    { source: "ExtractionTreasure", targetStem: "solotreasure", targetVar: "extractionTreasureData", locales: ["cn"] },
    { source: "ExtractionTreasureBag", targetStem: "solotreasure", targetVar: "extractionTreasureBagData", locales: ["cn"] },
    { source: "SoloTreasure", targetStem: "solotreasure", targetVar: "soloTreasureData", locales: ["cn"] },
    { source: "SoloTreasureGamePlay", targetStem: "solotreasure", targetVar: "soloTreasureGamePlayData", locales: ["cn"] },
    { source: "TreasureHuntProgress", targetStem: "solotreasure", targetVar: "treasureHuntProgressData", locales: ["cn"] },
    { source: "TreasureHuntRepeatDungeon", targetStem: "solotreasure", targetVar: "treasureHuntRepeatDungeonData", locales: ["cn"] },
    { source: "TreasureHuntStoryDungeon", targetStem: "solotreasure", targetVar: "treasureHuntStoryDungeonData", locales: ["cn"] },
    {
        // 光阴集：对话走 Quest 模式（按 id 取文本），不分语言文件——
        // 各语言共用一份中文结构（partyTopicData），名称 / 描述 / 回忆名 / 回忆描述 / 对话的译文
        // 按语言各压成一张 id→文本大表（partyTopicTextTc/En/Fr/Jp/Kr），随同一文件下发，
        // 不进 translations 对照表。转换在导入阶段完成（见 buildPartyTopicDataWithTextTables）。
        source: async () => {
            const { partyTopicData, textTables } = await buildPartyTopicDataWithTextTables()
            return [
                { targetVar: "partyTopicData", value: partyTopicData },
                ...TRANSLATION_LOCALES.map(locale => ({
                    targetVar: PARTY_TOPIC_TEXT_VARS[locale],
                    value: textTables[locale],
                })),
            ]
        },
        targetStem: "partytopic",
        targetVar: "partyTopicData",
    },
    { source: "Pet", targetStem: "pet", targetVar: "t", locales: ["cn"] },
    { source: "PetEntry", targetStem: "pet", targetVar: "petEntrys", locales: ["cn"] },
    {
        // 魔灵潘神：对话走 Quest 模式（按 id 取文本），但不分语言文件——
        // 各语言共用一份中文结构（panData），对话与名称的译文按语言各压成一张 id→文本大表
        // （panDialoguesTc/En/Jp/Kr/Fr），随同一文件下发，不进 translations 对照表。
        // 转换在导入阶段完成（见 buildPanDataWithDialogueTables）。
        source: async () => {
            const { panData, dialogueTables } = await buildPanDataWithDialogueTables()
            return [
                { targetVar: "panData", value: panData },
                ...TRANSLATION_LOCALES.map(locale => ({
                    targetVar: PAN_DIALOGUE_VARS[locale],
                    value: dialogueTables[locale],
                })),
            ]
        },
        targetStem: "pan",
        targetVar: "panData",
    },
    {
        source: async () => {
            // 魔灵潜质抽取权重表（PetToEntry），直读上游 Lua 表
            return [
                {
                    targetVar: "petToEntey",
                    value: await readLuaTable("PetToEntry"),
                },
            ]
        },
        targetStem: "pet",
        targetVar: "petToEntey",
    },
    { source: "QuestChain", targetStem: "questchain", targetVar: "questChainDataRaw", locales: ["cn"] },
    {
        // 任务剧情：对话走 Quest 模式（按 id 取文本），不分语言文件——
        // 各语言共用一份中文结构（questData），任务名 / 任务描述 / 节点名 / 对话 / 说话人 / 选项的译文
        // 按语言各压成一张 id→文本大表（questTextTc/En/Fr/Jp/Kr），随同一文件下发，
        // 不进 translations 对照表。转换在导入阶段完成（见 buildQuestDataWithTextTables）。
        source: async () => {
            const { questData, textTables } = await buildQuestDataWithTextTables()
            return [
                { targetVar: "questData", value: questData },
                ...TRANSLATION_LOCALES.map(locale => ({
                    targetVar: QUEST_TEXT_VARS[locale],
                    value: textTables[locale],
                })),
            ]
        },
        targetStem: "quest",
        targetVar: "questData",
    },
    {
        // 任务剧情 AI 总结：按任务链 ID 记录 AI 生成的整链剧情摘要（目前仅简体中文导出）
        source: "storySummary",
        targetStem: "storysummary",
        targetVar: "storySummaryData",
        locales: ["cn"],
    },
    {
        source: async context => {
            const [raidCalculation, raidDungeon, raidSeason, preRaidRank, reward, raidFloor, raidSeasonFloorMax, eventId2RaidSeason] =
                await Promise.all([
                    readLuaTable("RaidCalculation"),
                    readLuaTable("RaidDungeon"),
                    readLuaTable("RaidSeason"),
                    readLuaTable("PreRaidRank"),
                    readLuaTable("Reward"),
                    readLuaTable("RaidFloor"),
                    readLuaTable("RaidSeasonFloorMax"),
                    readLuaTable("EventId2RaidSeason"),
                ])

            const preRaidRanks = preRaidRank as PreRaidRankRow[]
            const seasons = raidSeason as Record<string, { PreRaidRank?: number }>
            const rewards = reward as Record<string, RewardRow>

            // 当前赛季：导出配置只代表当前赛季状态，取 RaidSeason 中最大赛季
            const currentSeason = Object.keys(seasons)
                .map(Number)
                .sort((a, b) => b - a)[0]
            const currentConfig =
                currentSeason === undefined
                    ? undefined
                    : preRaidRanks.find(row => row.PreRaidRank === seasons[String(currentSeason)]?.PreRaidRank)

            // PreRaidRank：只影响当前赛季，旧赛季保持文件中的原值
            const preRaidRankRecord = literalToValue(findVariableInitializerNode(context.sourceFile, "PreRaidRank")) as Record<
                string,
                PreRaidRankRow
            >
            if (currentSeason !== undefined && currentConfig) {
                preRaidRankRecord[String(currentSeason)] = {
                    IsOnline: currentConfig.IsOnline,
                    PreRaidRank: currentConfig.PreRaidRank,
                    RankName: currentConfig.RankName,
                    RankPercent: currentConfig.RankPercent,
                    RankReward: currentConfig.RankReward,
                }
            }

            return [
                {
                    targetVar: "RaidCalculation",
                    value: raidCalculation,
                },
                {
                    targetVar: "RaidDungeon",
                    value: raidDungeon,
                },
                {
                    targetVar: "RaidSeason",
                    value: raidSeason,
                },
                {
                    targetVar: "RaidFloor",
                    value: raidFloor,
                },
                {
                    targetVar: "RaidSeasonFloorMax",
                    value: raidSeasonFloorMax,
                },
                {
                    targetVar: "EventId2RaidSeason",
                    value: eventId2RaidSeason,
                },
                {
                    targetVar: "PreRaidRank",
                    value: preRaidRankRecord,
                    // 导入 PreRaidRank 时，按当前赛季从奖励表补齐 PreRaidRankRewardVersions 缺失条目
                    augment: () => {
                        if (currentSeason === undefined || !currentConfig) {
                            return null
                        }
                        return augmentPreRaidRankRewardVersions(context.sourceFile, currentSeason, currentConfig, rewards)
                    },
                },
            ]
        },
        targetStem: "raid",
        targetVar: "RaidCalculation",
    },
    {
        source: "RaidBuff",
        targetStem: "raid",
        targetVar: "RaidBuff",
        locales: ["cn"],
        postProcess: value => {
            if (!Array.isArray(value)) {
                throw new Error("RaidBuff 后处理只支持数组源")
            }
            const raidBuff = value.map(v => {
                const { RaidBuffParameter, ...rest } = v
                return rest
            })
            return raidBuff
        },
    },
    {
        source: "Region",
        targetStem: "region",
        targetVar: "t",
        locales: ["cn"],
        postProcess: value => {
            if (!Array.isArray(value)) {
                throw new Error("Region 后处理只支持数组源")
            }
            const nextValue = value.filter(row => !isRecord(row) || row.id !== 3001)
            if (nextValue.length === value.length) {
                // throw new Error("后处理找不到 Region[3001]")
            }
            return nextValue
        },
    },
    { source: "RegionReputation", targetStem: "reputation", targetVar: "reputationData", locales: ["cn"] },
    { source: "Resource", targetStem: "resource", targetVar: "resourceData", locales: ["cn"], postProcess: correctUpstreamIconNames },
    { source: "Reward", targetStem: "reward", targetVar: "t", locales: ["cn"] },
    { source: "Review", targetStem: "review", targetVar: "reviewData", locales: ["cn"] },
    { source: "RobotEquip", targetStem: "autochess", targetVar: "robotEquips", locales: ["cn"] },
    {
        source: "RougeLikeBlessing",
        targetStem: "rouge",
        targetVar: "rougeLikeBlessings",
        locales: ["cn"],
    },
    {
        source: "RougeLikeBlessingGroup",
        targetStem: "rouge",
        targetVar: "rougeLikeBlessingGroups",
        locales: ["cn"],
    },
    {
        source: "RougeLikeTalentBranch",
        targetStem: "rouge",
        targetVar: "rougeLikeTalentBranches",
        locales: ["cn"],
    },
    {
        source: "RougeLikeTreasureGroup",
        targetStem: "rouge",
        targetVar: "rougeLikeTreasureGroups",
        locales: ["cn"],
    },
    {
        source: "RougeLikeContract",
        targetStem: "rouge",
        targetVar: "rougeLikeContracts",
        locales: ["cn"],
    },
    {
        source: "RougeLikeRoom",
        targetStem: "rouge",
        targetVar: "rougeLikeRooms",
        locales: ["cn"],
    },
    {
        source: "RougeLikeStoryEvent",
        targetStem: "rouge",
        targetVar: "rougeLikeStoryEvents",
        locales: ["cn"],
    },
    {
        source: "RougeLikeTalent",
        targetStem: "rouge",
        targetVar: "rougeLikeTalents",
        locales: ["cn"],
    },
    {
        source: "RougeLikeTreasure",
        targetStem: "rouge",
        targetVar: "rougeLikeTreasures",
        locales: ["cn"],
    },
    {
        source: "RougePro_Event",
        targetStem: "rouge",
        targetVar: "rougeProEvents",
        locales: ["cn"],
    },
    {
        source: "RougePro_Room",
        targetStem: "rouge",
        targetVar: "rougeProRooms",
        locales: ["cn"],
    },
    {
        source: "RougeProClass",
        targetStem: "rouge",
        targetVar: "rougeProClasses",
        locales: ["cn"],
    },
    {
        source: "RougeProContract",
        targetStem: "rouge",
        targetVar: "rougeProContracts",
        locales: ["cn"],
    },
    {
        source: "RougeProDifficulty",
        targetStem: "rouge",
        targetVar: "rougeProDifficulties",
        locales: ["cn"],
    },
    {
        source: "RougeProEffect",
        targetStem: "rouge",
        targetVar: "rougeProEffects",
        locales: ["cn"],
    },
    {
        source: "RougeProSeason",
        targetStem: "rouge",
        targetVar: "rougeProSeasons",
        locales: ["cn"],
    },
    {
        source: "RougeProTalent",
        targetStem: "rouge",
        targetVar: "rougeProTalents",
        locales: ["cn"],
    },
    {
        source: "RougeProTreasure",
        targetStem: "rouge",
        targetVar: "rougeProTreasures",
        locales: ["cn"],
    },
    {
        source: "RougeProTreasureGroup",
        targetStem: "rouge",
        targetVar: "rougeProTreasureGroups",
        locales: ["cn"],
    },
    { source: "ShopItem", targetStem: "shop", targetVar: "shopData_i", locales: ["cn"] },
    {
        // Skin 改走函数源：上游 Skin.json 自带 bust（见上游 skinModule），此处仅做可 serving
        // 过滤（resolveSkinBust），不做游戏逻辑推导。注意 -f 过滤名由 "Skin" 变为目标 stem
        // "accessory"（函数源按目标文件匹配）。
        source: async () => {
            const skinText = await readFile(path.join(SOURCE_ROOT, "cn", "Skin.json"), "utf-8")
            const skinRows = JSON.parse(skinText) as SkinImportRow[]
            const bustNames = [...new Set(skinRows.map(row => row.bust).filter((bust): bust is string => Boolean(bust)))]
            const upstreamBusts = await resolveUpstreamBusts(bustNames)
            return [
                {
                    targetVar: "skinData",
                    value: skinRows.map(row => resolveSkinBust(row, upstreamBusts)),
                },
            ]
        },
        targetStem: "accessory",
        targetVar: "skinData",
    },
    { source: "SkinGacha", targetStem: "skingacha", targetVar: "skinGachaData", locales: ["cn"] },
    { source: "SkinGachaItem", targetStem: "skingacha", targetVar: "skinGachaItems", locales: ["cn"] },
    { source: "SkinGachaTab", targetStem: "skingacha", targetVar: "skinGachaTabs", locales: ["cn"] },
    { source: "SkinGachaType", targetStem: "skingacha", targetVar: "skinGachaTypes", locales: ["cn"] },
    { source: "SkinGachaCumulative", targetStem: "skingacha", targetVar: "skinGachaCumulative", locales: ["cn"] },
    {
        source: async () => {
            return [
                {
                    targetVar: "gachaProbabilities",
                    value: await readLuaTable("GachaProbability"),
                },
            ]
        },
        targetStem: "skingacha",
        targetVar: "gachaProbabilities",
    },
    { source: "SubRegion", targetStem: "subregion", targetVar: "subRegionData", locales: ["cn", "en", "fr", "jp", "kr", "tc"] },
    { source: "Title", targetStem: "title", targetVar: "titleData", locales: ["cn"] },
    { source: "Walnut", targetStem: "walnut", targetVar: "t", locales: ["cn"] },
    { source: "Weapon", targetStem: "weapon", targetVar: "t", locales: ["cn"] },
    { source: "WeaponAccessory", targetStem: "accessory", targetVar: "weaponAccessoryData", locales: ["cn"] },
    { source: "WeaponSkin", targetStem: "accessory", targetVar: "weaponSkinData", locales: ["cn"] },
    { source: "Wiki", targetStem: "wiki", targetVar: "wikiData", locales: ["cn"] },
    {
        source: async () => {
            const seasons = await readLuaTable("AbyssSeason")
            const levels = await readLuaTable("AbyssLevel")

            const seasonRows = Object.values(seasons as Record<string, AbyssSeasonRow>)
                .filter(row => row.AbyssType === 3)
                .sort((a, b) => a.AbyssStartTime - b.AbyssStartTime)

            if (!seasonRows.length) {
                throw new Error("没有找到不朽剧目赛季数据")
            }

            const rules: Record<number, { abyssId: number; levelIds: number[]; initLevels: number[]; levelAddOn: number }> = {}
            for (const season of seasonRows) {
                const levelIds = season.AbyssLevelId
                const levelRows = levelIds.map(levelId => {
                    const levelRow = levels[String(levelId)]
                    if (!levelRow) {
                        throw new Error(`赛季 ${season.AbyssSeasonId} 找不到 AbyssLevel[${levelId}]`)
                    }
                    return levelRow
                })
                const levelAddOns = [...new Set(levelRows.map(row => row.LevelAddOn ?? 0))]
                if (levelAddOns.length !== 1) {
                    throw new Error(`赛季 ${season.AbyssSeasonId} 的 LevelAddOn 不一致: ${levelAddOns.join(",")}`)
                }

                rules[season.AbyssSeasonId] = {
                    abyssId: season.AbyssId,
                    levelIds: [...levelIds],
                    initLevels: levelRows.map(row => row.InitLevel),
                    levelAddOn: levelAddOns[0],
                }
            }

            const defaultSeasonId = seasonRows[seasonRows.length - 1].AbyssSeasonId
            return [
                {
                    targetVar: "immortalMonsterLevelRules",
                    value: rules,
                },
                {
                    targetVar: "defaultImmortalSeasonId",
                    value: defaultSeasonId,
                },
            ]
        },
        targetStem: "abyss",
        targetVar: "immortalMonsterLevelRules",
    },
    {
        source: async () => {
            const [costRules, items, pools] = await Promise.all([
                readLuaTable("LimitedPrizeCostRule"),
                readLuaTable("LimitedPrizeItem"),
                readLuaTable("LimitedPrizePool"),
            ])

            return [
                {
                    targetVar: "limitedPrizeCostRules",
                    value: costRules,
                },
                {
                    targetVar: "limitedPrizeItems",
                    value: items,
                },
                {
                    targetVar: "limitedPrizePools",
                    value: trimLimitedPrizePools(pools),
                },
            ]
        },
        targetStem: "limitedprize",
        targetVar: "limitedPrizeCostRules",
    },
    {
        source: async () => {
            const rows = (await readLuaTable("Condition")) as Record<string, RougeConditionRow>
            const conditions = Object.values(rows).map((row): RougeRoomCondition => {
                const { ConditionId, ConditionLogic, ConditionMap, IsNot, Remark } = row
                return {
                    id: ConditionId,
                    logic: ConditionLogic,
                    map: ConditionMap,
                    isNot: IsNot,
                    remark: Remark,
                }
            })
            conditions.sort((a, b) => a.id - b.id)
            const record: Record<number, RougeRoomCondition> = {}
            for (const condition of conditions) {
                const row: RougeRoomCondition = {
                    id: condition.id,
                    logic: condition.logic,
                    map: condition.map,
                }
                if (condition.isNot !== undefined) {
                    row.isNot = condition.isNot
                }
                if (condition.remark !== undefined) {
                    row.remark = condition.remark
                }
                record[condition.id] = row
            }
            return [
                {
                    targetVar: "conditionsMap",
                    value: record,
                },
            ]
        },
        targetStem: "condition",
        targetVar: "conditionsMap",
    },
    {
        source: async () => {
            const [ironSurvival, ironSurvivalDungeon] = await Promise.all([
                readLuaTable("IronSurvival"),
                readLuaTable("IronSurvivalDungeon"),
            ])

            return [
                {
                    targetVar: "ironSurvivalData",
                    value: ironSurvival,
                },
                {
                    targetVar: "ironSurvivalDungeonData",
                    value: ironSurvivalDungeon,
                },
            ]
        },
        targetStem: "ironsurvival",
        targetVar: "ironSurvivalData",
    },
    {
        source: async () => {
            const drops = (await readLuaTable("MonsterLevelDrop")) as Record<string, MonsterLevelDropRow>
            const record: Record<number, MonsterLevelDropRow> = {}
            for (const [key, row] of Object.entries(drops)) {
                record[Number(key)] = row
            }

            return [
                {
                    targetVar: "monsterLevelDropData",
                    value: record,
                },
            ]
        },
        targetStem: "ironsurvival",
        targetVar: "monsterLevelDropData",
    },
    {
        source: async () => {
            const [swatch, specialSwatch, textMap, resource, globalConstant] = await Promise.all([
                readLuaTable("Swatch"),
                readLuaTable("SpecialSwatch"),
                readLuaTable("TextMap_I18n") as Promise<Record<string, { TextMapContent?: string }>>,
                readLuaTable("Resource"),
                readLuaTable("GlobalConstant") as Promise<Record<string, { ConstantValue?: unknown }>>,
            ])
            const resources = recordValues(resource)
            const resourceNames = new Map(
                resources.map(resource => [String(resource.ResourceId ?? resource.id), String(resource.ResourceName ?? "")])
            )
            const swatches = recordValues(swatch)
                .filter(swatch => Array.isArray(swatch.ColorNumber))
                .map(swatch => {
                    // 历史版本（如 1.1）表里没有 HairResourceID 字段，Number(undefined) 会得到 NaN；
                    // NaN 落进 .data.ts 会写成标识符字面量，工具自身无法回读。统一按 0（无发色染剂）处理。
                    const resourceId = Number(swatch.ResourceID) || 0
                    const hairResourceId = Number(swatch.HairResourceID) || 0
                    // 着色器要的是线性值 ActualRGB，不是 ColorNumber 的 sRGB；
                    // 两者不是简单换算关系（部分色板 Actual 与 sRGB 明显不同），必须原样带上。
                    // 个别色板（1022 纯白）没有 Actual 字段，按 sRGB 换算兜底。
                    const actual = [Number(swatch.ActualR), Number(swatch.ActualG), Number(swatch.ActualB)]
                    const linear = actual.every(Number.isFinite) ? actual : srgbToLinear(swatch.ColorNumber as number[])
                    const fresnel = Number(swatch.Fresnel)
                    return {
                        id: Number(swatch.ColorID),
                        name: translateTextMap(textMap, resourceNames.get(String(resourceId)) || ""),
                        rgb: swatch.ColorNumber,
                        linear,
                        ...(Number.isFinite(fresnel) ? { fresnel } : {}),
                        resourceId,
                        hairResourceId,
                        hairResourceName: translateTextMap(textMap, resourceNames.get(String(hairResourceId)) || ""),
                        sort: Number(swatch.Sort) || 0,
                    }
                })
                .sort((left, right) => left.sort - right.sort)
            const specialSwatches = recordValues(specialSwatch)
                .map(swatch => {
                    const resourceId = Number(swatch.ResourceID) || 0
                    return {
                        id: Number(swatch.SepcialColorID),
                        name: translateTextMap(textMap, resourceNames.get(String(resourceId)) || ""),
                        resourceId,
                        materialName: String(swatch.LinkedMaterial ?? ""),
                        materialPath: String(swatch.MaterialPath ?? ""),
                    }
                })
                .sort((left, right) => left.id - right.id)
            const maxColorParts = Number(globalConstant.CharColorPart?.ConstantValue) || 0
            const defaultColorId = Number(globalConstant.CharDefaultColor?.ConstantValue) || 0
            return [
                {
                    targetVar: "skinColorizeSwatches",
                    value: swatches,
                },
                {
                    targetVar: "skinColorizeSpecialSwatches",
                    value: specialSwatches,
                },
                {
                    targetVar: "skinColorizeMaxColorParts",
                    value: maxColorParts,
                },
                {
                    targetVar: "skinColorizeDefaultColorId",
                    value: defaultColorId,
                },
            ]
        },
        targetStem: "skin-colorize",
        targetVar: "skinColorizeSwatches",
    },
    {
        source: async () => {
            const [defence, ironSurvivalDungeon] = await Promise.all([
                readLuaTable("Defence") as Promise<Record<string, Record<string, unknown>>>,
                readLuaTable("IronSurvivalDungeon") as Promise<Record<string, unknown>>,
            ])
            const dungeonIds = new Set(Object.keys(ironSurvivalDungeon))
            const calamity: Record<number, Record<string, unknown>> = {}
            for (const [key, row] of Object.entries(defence)) {
                if (dungeonIds.has(key)) {
                    calamity[Number(key)] = row
                }
            }

            return [
                {
                    targetVar: "defenceData",
                    value: calamity,
                },
            ]
        },
        targetStem: "ironsurvival",
        targetVar: "defenceData",
    },
    {
        // 游戏内文案的多语言对照表：把上游 final/i18n/<locale> 里除简体中文外的各语言数据集
        // 压成「zh-CN 原文 → 目标语言译文」的扁平映射，随数据包一起下发。
        //
        // 上游各语言是**独立数据集**（不是文本表映射），所以中文原文必须从对应语言的同名字段取
        // ——即两个语言包按同一位置遍历得到的字符串才构成一对。简体中文不进表：它是 fallbackLng，
        // 且键与值同形，各语言缺失时由 i18next 回落得到原文。
        //
        // 输出是**全新生成**：当期模块位置配对（数组行按 id，术语字典按索引）+ 别名表
        // （TRANSLATION_ALIASES，展示名按中文正典查 TextMap 现场解析）+ 前端自造展示名
        // （SUPPLEMENTAL_*），完整重写，不读任何存量条目。上游各语言的
        // translation.json（本地生成物，不进版本库，会残留改名旧键）不再参与合并。
        source: async () => {
            const tables = await buildTranslationTables()

            return TRANSLATION_LOCALES.map(locale => ({
                targetVar: TRANSLATION_VARS[locale],
                value: tables[locale],
            }))
        },
        targetStem: "translations",
        targetVar: TRANSLATION_VARS.tc,
        targetVars: TRANSLATION_VARS,
    },
]

/**
 * 解析命令行 -v/--version（历史版本号，与上游 `bun out -v` 同口径：v1.2 / 1.6 / 1.6.4.1 / commit 哈希）。
 * @param argv 命令行参数（含 bun 与脚本名前缀也无妨，按 token 扫描）。
 * @returns 版本号原文；未携带返回 undefined。
 */
export function parseVersion(argv: string[]): string | undefined {
    for (let index = 0; index < argv.length; index++) {
        const arg = argv[index]
        if (arg === "-v" || arg === "--version") {
            const value = argv[index + 1]
            if (!value || value.startsWith("-")) {
                throw new Error("-v 需要一个版本号，例如：-v 1.1（与上游 bun out -v 同口径）")
            }
            return value
        }
        if (arg.startsWith("--version=")) {
            const value = arg.slice("--version=".length)
            if (!value) {
                throw new Error("-v 需要一个版本号，例如：-v 1.1（与上游 bun out -v 同口径）")
            }
            return value
        }
        if (arg.startsWith("-v") && arg.length > 2 && !arg.startsWith("--")) {
            return arg.slice(2)
        }
    }
    return undefined
}

/**
 * 在上游仓库执行 `bun out -v <版本>`，把 final/i18n 物化到该历史版本。
 * 本工具的 SOURCE_ROOT 默认即上游 final/i18n，随后读到的就是同版本数据；
 * Lua 侧由 getLuaLoader 按同一版本号切到 git 历史快照，两侧版本一致。
 * @param version -v 版本号原文。
 */
async function runUpstreamOut(version: string): Promise<void> {
    console.log(`[i18n] -v ${version}：正在上游生成历史版本数据（bun out -v ${version}），耗时较长请稍候…`)
    const proc = Bun.spawn([process.execPath, "out", "-v", version], {
        cwd: UPSTREAM_ROOT,
        stdout: "inherit",
        stderr: "inherit",
        stdin: "inherit",
    })
    const exitCode = await proc.exited
    if (exitCode !== 0) {
        throw new Error(`上游 bun out -v ${version} 失败，退出码 ${exitCode}（请到 ${UPSTREAM_ROOT} 手工执行排查）`)
    }
}

/**
 * 解析指定导出的 i18n 源模块。
 *
 * @returns 未指定时返回 null，指定时返回模块名集合
 */
function parseFileTypes(): Set<string> | null {
    const fileTypeIndex = Bun.argv.findIndex(arg => arg === "-f" || arg === "--file-types")
    if (fileTypeIndex < 0) {
        return null
    }

    const fileTypes: string[] = []
    for (const arg of Bun.argv.slice(fileTypeIndex + 1)) {
        if (arg.startsWith("-")) {
            break
        }
        fileTypes.push(arg)
    }
    if (fileTypes.length === 0) {
        throw new Error("-f 需要至少指定一个模块名，例如：-f Weapon")
    }

    const availableFileTypes = new Set(
        MAPPINGS.flatMap(mapping => (typeof mapping.source === "string" ? [mapping.source] : [mapping.targetStem]))
    )
    // 属性 i18n（public/i18n 的属性名 + attrDesc）不属于任何数据模块，用保留名 "attr" 单独指定
    availableFileTypes.add("attr")
    const unknownFileTypes = fileTypes.filter(fileType => !availableFileTypes.has(fileType))
    if (unknownFileTypes.length > 0) {
        throw new Error(`未知模块：${unknownFileTypes.join(", ")}`)
    }
    return new Set(fileTypes)
}

/**
 * 判断映射是否命中指定的源模块。
 *
 * @param mapping 数据映射
 * @param fileTypes 指定的模块名集合
 * @returns 是否应执行该映射
 */
function shouldProcessMapping(mapping: Mapping, fileTypes: Set<string> | null): boolean {
    if (fileTypes === null) {
        return true
    }
    // 字符串源按源模块名匹配，函数源按目标文件 stem 匹配
    if (typeof mapping.source === "string") {
        return fileTypes.has(mapping.source)
    }
    return fileTypes.has(mapping.targetStem)
}

type MonsterLevelDropRow = {
    BaseProbability: number[]
    EndTime: number
    MonsterLevel: number[]
    MonsterLevelDropId: number
    MonsterLevelDropView: number
    ProbabilityUp: number[]
    RewardId: number[]
    StartTime: number
}

type RougeConditionRow = {
    ConditionId: number
    ConditionLogic: "AND" | "OR"
    ConditionMap: Record<string, unknown>
    IsNot?: boolean
    Remark?: string
}

type RougeRoomCondition = {
    id: number
    logic: "AND" | "OR"
    map: Record<string, unknown>
    isNot?: boolean
    remark?: string
}

/** PreRaidRank 导出行（前端 PreRaidRankItem 的源数据，按 PreRaidRank 配置ID 展开到各赛季） */
type PreRaidRankRow = {
    IsOnline: boolean[]
    PreRaidRank: number
    RankName: string[]
    RankPercent: number[]
    RankReward: number[]
}

/** Reward 奖励表行 */
type RewardRow = {
    Count: number[][]
    Id: number[]
    Mode: string
    RewardId: number
    Type: string[]
}

/** 未映射到任何 data 文件的上游源表（ExtractionTreasureMechanism 已被容器实体表取代） */
const SKIPPED_SOURCES = ["ExtractionTreasureMechanism", "RegionPoint", "RewardView", "translation"]

/**
 * 判断属性名是否可以直接作为标识符输出。
 *
 * 注意：`・`（U+30FB 片假名中点）带 Unicode 属性 ID_Continue，正则会放行，
 * 但 V8 等 JS 解析器不接受它做标识符（曾产出 `黎瑟・浴火的衣饰:` 这种整模块解析失败的坏键）。
 * 因此显式排除，命中时走 JSON.stringify 加引号。
 */
function isIdentifierKey(key: string): boolean {
    return /^[$_\p{ID_Start}][$\u200C\p{ID_Continue}]*$/u.test(key) && !key.includes("・")
}

/**
 * 将任意 JSON 值序列化为 TypeScript 语法。
 */
function formatTsValue(value: unknown, indent = 0): string {
    const pad = "    ".repeat(indent)
    const nextPad = "    ".repeat(indent + 1)

    if (value === null) {
        return "null"
    }
    if (Array.isArray(value)) {
        if (value.length === 0) {
            return "[]"
        }
        const items = value.map(item => `${nextPad}${formatTsValue(item, indent + 1)}`).join(",\n")
        return `[\n${items}\n${pad}]`
    }
    switch (typeof value) {
        case "string":
            return JSON.stringify(value)
        case "number":
        case "boolean":
            return String(value)
        case "object": {
            const entries = Object.entries(value as Record<string, unknown>)
            if (entries.length === 0) {
                return "{}"
            }
            const items = entries
                .map(([key, entryValue]) => {
                    const formattedKey = isIdentifierKey(key) ? key : JSON.stringify(key)
                    return `${nextPad}${formattedKey}: ${formatTsValue(entryValue, indent + 1)}`
                })
                .join(",\n")
            return `{\n${items}\n${pad}}`
        }
        default:
            throw new Error(`不支持的 JSON 值类型: ${String(value)}`)
    }
}

/**
 * 判断任意值是否为普通对象。
 * @param value 待判断的值。
 * @returns 是否为普通对象。
 */
function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

/**
 * 术语字典字段名：值是「展示名 -> 文本」的字典，且键本身会被翻译（如技能术语名 交响→交響、
 * 奖励名 铜币→銅幣）。这类字典不能按 `target[key]` 取值（键已改名必然 miss，整棵子树全丢），
 * 必须按索引配对键与值。口径对齐上游 create_translation.py 的 FIELD_CONFIG
 * （奖励 / 技能.术语解释 / 技能.字段 这三类字典字段）。
 */
const TERM_DICT_FIELDS = new Set(["奖励", "术语解释", "字段"])

/**
 * 按「同一位置」比较源语言与目标语言的值，收集对照条目。
 *
 * 上游各语言是独立数据集，同一字段在不同语言下只是文本不同、结构一致，
 * 因此按下标/键名同步遍历两侧即可配成条目。
 *
 * ⚠️ 过滤条件只能是「译文与原文完全相同」——上游未翻译的字段就是原样照抄中文
 * （`Char.json` 的 `行为` 脚本串、专有名词等都是这种情况）。
 * **不能**用「译文里含汉字」来判定未翻译：繁体与日文本身就用汉字，
 * 那样会把 zh-TW / ja 的九成以上有效译文误删。
 * @param source 源语言（简体中文）节点。
 * @param target 目标语言节点。
 * @param table 输出对照表。
 * @param parentKey 父字段名（术语字典按索引配对键与值，见 TERM_DICT_FIELDS）。
 */
export function collectTranslationPairs(source: unknown, target: unknown, table: Map<string, string>, parentKey?: string): void {
    if (typeof source === "string") {
        if (typeof target !== "string") {
            return
        }
        if (!source.trim() || !target.trim() || source === target) {
            return
        }
        if (!/[\u4e00-\u9fff]/.test(source)) {
            return
        }
        table.set(source, target)
        return
    }

    if (Array.isArray(source)) {
        if (!Array.isArray(target)) {
            return
        }
        // 上游各语言由同一份 Lua 按同一顺序渲染，数组一律按下标配对：按 id 配对会在同 id 多行
        // （如 Reward 子奖励里 HeadFrame 与 TitleFrame 共用 10041）时以后行覆盖前行，把
        // 「华彩殿堂·闪烁」错配成「華彩殿堂·9」。
        source.forEach((item, index) => collectTranslationPairs(item, target[index], table))
        return
    }

    if (isRecord(source) && isRecord(target)) {
        // 术语字典：键本身是展示名且已被翻译，按索引配对键与值（上游同逻辑，zip 到较短一边）
        if (parentKey !== undefined && TERM_DICT_FIELDS.has(parentKey)) {
            const sourceEntries = Object.entries(source)
            const targetEntries = Object.entries(target)
            const count = Math.min(sourceEntries.length, targetEntries.length)
            for (let index = 0; index < count; index++) {
                const [sourceKey, sourceValue] = sourceEntries[index]
                const [targetKey, targetValue] = targetEntries[index]
                collectTranslationPairs(sourceKey, targetKey, table)
                collectTranslationPairs(sourceValue, targetValue, table, sourceKey)
            }
            return
        }
        for (const [key, item] of Object.entries(source)) {
            collectTranslationPairs(item, target[key], table, key)
        }
    }
}

/**
 * 把别名表的展示名按中文正典查 TextMap 取译文写入对照表（强制覆盖位置配对的结果）。
 * @param table 输出对照表。
 * @param locale 打包语言。
 * @param textMap 官方文本表（TextMap_I18n）。
 */
export function applyTranslationAliases(
    table: Map<string, string>,
    locale: TranslationLocale,
    textMap: Record<string, Record<string, string>>
): void {
    const field = TEXT_MAP_LOCALE_FIELDS[locale]
    const contentIndex = new Map<string, Record<string, string>>()
    for (const row of Object.values(textMap)) {
        const content = row?.TextMapContent
        if (typeof content === "string" && content && !contentIndex.has(content)) {
            contentIndex.set(content, row)
        }
    }
    for (const [key, canonical] of Object.entries(TRANSLATION_ALIASES)) {
        const text =
            contentIndex.get(canonical)?.[field]?.replace("{空格}", " ") ??
            (canonical === key ? undefined : contentIndex.get(key)?.[field]?.replace("{空格}", " "))
        if (!text || text === key) {
            continue
        }
        table.set(key, text)
    }
}

/**
 * 收集称号对照：后缀（`suf: true`）只补缺不覆盖。
 *
 * 英文后缀自带前导空格（" Rebecca"，供游戏内前缀+后缀直接拼接），按文件顺序后写入会把
 * 角色名（Char.json 的 "Rebecca"）等正常翻译覆盖掉；后缀优先级最低，已有键一律保留。
 * 仅后缀行走补缺，前缀与来源文案仍正常写入。
 * @param source 简体中文 Title 行数组。
 * @param target 目标语言 Title 行数组。
 * @param table 输出对照表。
 */
export function collectTitlePairs(source: unknown, target: unknown, table: Map<string, string>): void {
    const rowsOf = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isRecord) : [])
    const sourceRows = rowsOf(source)
    const targetRows = rowsOf(target)
    const normalSource: unknown[] = []
    const normalTarget: unknown[] = []
    const suffixSource: unknown[] = []
    const suffixTarget: unknown[] = []
    // 各语言同顺序渲染，按下标拆组后相对顺序不变，配对仍正确
    const count = Math.min(sourceRows.length, targetRows.length)
    for (let index = 0; index < count; index++) {
        if (sourceRows[index].suf === true || targetRows[index].suf === true) {
            suffixSource.push(sourceRows[index])
            suffixTarget.push(targetRows[index])
        } else {
            normalSource.push(sourceRows[index])
            normalTarget.push(targetRows[index])
        }
    }
    collectTranslationPairs(normalSource, normalTarget, table)
    const suffixTable = new Map<string, string>()
    collectTranslationPairs(suffixSource, suffixTarget, suffixTable)
    for (const [key, value] of suffixTable) {
        if (!table.has(key)) table.set(key, value.trimStart())
    }
}

/**
 * 生成各语言的「简体中文原文 → 译文」对照表。
 *
 * 输出 = 当期模块位置配对（数组按下标，术语字典按索引，全新生成，不读任何存量条目）
 * + 别名表（TRANSLATION_ALIASES，前端展示名按中文正典查 TextMap 现场解析，强制覆盖）
 * + 前端自造展示名（SUPPLEMENTAL_*，强制覆盖）。translations.data.ts 每次都是完整重写，
 * 上游改名/删文案后旧键自然消失，不再保留（必须保留的请收进上述两处静态声明，显式、可 review）。
 * @returns 打包语言 → 对照表
 */
async function buildTranslationTables(): Promise<Record<TranslationLocale, Record<string, string>>> {
    const tables = {} as Record<TranslationLocale, Record<string, string>>

    for (const locale of TRANSLATION_LOCALES) {
        const table = new Map<string, string>()

        for (const fileName of TRANSLATION_SOURCE_FILES) {
            if (TRANSLATION_EXCLUDED_SOURCES.has(fileName)) {
                continue
            }

            // 上游偶有模块在某种语言下缺失，跳过即可
            const [sourceText, targetText] = await Promise.all([
                readFile(path.join(SOURCE_ROOT, "cn", fileName), "utf8").catch(() => null),
                readFile(path.join(SOURCE_ROOT, locale, fileName), "utf8").catch(() => null),
            ])
            if (!sourceText || !targetText) {
                continue
            }

            if (fileName === "Title.json") {
                collectTitlePairs(JSON.parse(sourceText), JSON.parse(targetText), table)
                continue
            }

            collectTranslationPairs(JSON.parse(sourceText), JSON.parse(targetText), table)
        }

        const textMap = (await readLuaTable("TextMap_I18n")) as Record<string, Record<string, string>>
        const field = TEXT_MAP_LOCALE_FIELDS[locale]

        // 静态存量强制覆盖：引用式（按中文正典查 TextMap 现场解析）+ 逐语言冻结旧值
        applyTranslationAliases(table, locale, textMap)

        // 前端自造展示名：先按官方 TextMapId 取权威译名，再用人工表兜底。
        // 两者都**强制覆盖**——上游按位置比对可能在别的语境下撞出同名键，
        // 这种同名不同义必须以前端明确指定的展示名为准。
        //
        // 但这里的键就是全局翻译键，**与游戏原文同形的词一律不能进表**：
        // 稀有度「白/绿/蓝/紫/金/红」曾按 BackpackResource_RarityN 覆盖，结果把剧情人物「白」
        // 翻成了 White——界面已改为只用色块表示稀有度（见 `src/utils/rarity-utils.ts`），不再需要译文。
        for (const [key, textMapId] of Object.entries(SUPPLEMENTAL_TEXT_MAP_IDS)) {
            const text = textMap[textMapId]?.[field]?.trim()
            if (text) {
                table.set(key, text)
            }
        }

        for (const [key, value] of Object.entries(SUPPLEMENTAL_TRANSLATIONS[locale])) {
            table.set(key, value)
        }

        // 上游把这些字段写成了裸 TextMap key：逐键恢复 U18 之前的译文（见表注释）
        for (const [key, values] of Object.entries(EXPLICIT_TRANSLATION_OVERRIDES)) {
            const text = values[locale]
            if (text) table.set(key, text)
        }

        // 按键排序，保证同样输入产出同样的文件内容（避免无意义的 diff）
        const sorted: Record<string, string> = {}
        for (const key of [...table.keys()].sort((left, right) => left.localeCompare(right, "zh-Hans-CN"))) {
            sorted[key] = table.get(key)!
        }

        tables[locale] = sorted
        console.log(`[i18n][translations] ${locale}: ${Object.keys(sorted).length} 条`)
    }

    return tables
}

/**
 * 将游戏导出的对象索引或对象数组统一为行数组。
 * @param value 游戏导出的 JSON 值。
 * @returns 对象行数组。
 */
function recordValues(value: unknown): Record<string, unknown>[] {
    if (Array.isArray(value)) return value.filter(isRecord)
    return isRecord(value) ? Object.values(value).filter(isRecord) : []
}

// ============================================================================
// 属性 i18n（原 tools/import-attr-i18n.ts）：AttrConfig 的属性名 / 属性说明
// 导入 public/i18n。直读 Lua + TextMap 分片（上游 TextMap.get 分片优先——
// cn 分片里「暗属性追伤」已改名「暗属性追加伤害」，主索引是旧文案，不叠分片
// 就会继续导出旧名）。
// ============================================================================

/** 应用语言目录 → 官方文本表语言 */
const ATTR_LOCALE_TEXT_MAP_LANG = {
    "zh-CN": "cn",
    "zh-TW": "tc",
    en: "en",
    ja: "jp",
    ko: "kr",
    fr: "fr",
} as const
type PublicLocale = keyof typeof ATTR_LOCALE_TEXT_MAP_LANG
const PUBLIC_LOCALES = Object.keys(ATTR_LOCALE_TEXT_MAP_LANG) as PublicLocale[]
/** 文本表语言 → 条目内字段名 */
const ATTR_TEXT_MAP_FIELDS = {
    cn: "TextMapContent",
    tc: "ContentTC",
    en: "ContentEN",
    jp: "ContentJP",
    kr: "ContentKR",
    fr: "ContentFR",
} as const
/** 各语言的文本分片表名（cn 的分片是历史遗留命名） */
const ATTR_TEXT_MAP_SHARDS: Record<string, string> = {
    cn: "TextMap_TextMapContent",
    tc: "TextMap_ContentTC",
    en: "TextMap_ContentEN",
    jp: "TextMap_ContentJP",
    kr: "TextMap_ContentKR",
    fr: "TextMap_ContentFR",
}
/** 属性说明写入的命名空间 */
const ATTR_DESC_NAMESPACE = "attrDesc"

/**
 * AttrConfig.Id → 内部数据键覆盖表。
 * 仅在「前端内部键」与「上游中文名」不一致时需要覆盖；
 * 未列出的属性一律用上游中文名作键。
 */
const ATTR_INTERNAL_KEY_OVERRIDES: Record<string, string> = {
    // 上游 Attr_CRI_Name = 暴击率，前端 CharAttr/WeaponAttr 键为 暴击
    CRI: "暴击",
    // 上游 Attr_MultiShoot_Name = 多重射击，前端 WeaponAttr 键为 多重
    MultiShoot: "多重",
    // 上游 Attr_TriggerProbability_Name = 触发概率，前端 WeaponAttr 键为 触发
    TriggerProbability: "触发",
}

/**
 * 内部数据键 → zh-CN 展示名覆盖表。
 *
 * 展示名即根命名空间的键：常规属性键与展示名同形（zh-CN 下不写文件，靠 fallback），
 * 只有「内部缩写键 → 官方完整名」的少数属性需要显式映射。
 * 内部键本身是跨语言共享的数据键，不改；展示名按上游官方口径取
 * （含 TextMap 分片修正——「暗属性追伤」的 cn 官方展示名是「暗属性追加伤害」）。
 */
const ATTR_DISPLAY_NAME_OVERRIDES: Record<string, string> = {
    火属性追伤: "火属性追加伤害",
    水属性追伤: "水属性追加伤害",
    雷属性追伤: "雷属性追加伤害",
    风属性追伤: "风属性追加伤害",
    光属性追伤: "光属性追加伤害",
    暗属性追伤: "暗属性追加伤害",
    自属性追伤: "自属性追加伤害",
}

/**
 * 前端自造属性（上游 AttrConfig 里没有，但构筑面板要展示名称与说明）。
 *
 * 必须写进这张表：属性说明在下发时是「整体替换 attrDesc 命名空间」，
 * 上游没有来源的条目若只靠 `bun i18n add` 手工塞进去，会被下一次导入悄悄删掉
 * （历史事故：「魔灵CD」「魔灵CD缩减」两条说明被误删）。
 * 追伤七分量的说明也在此：上游 BonusDamage_* 只有属性名没有 AttrDesc。
 * 若上游后来补上了同名属性的说明，上游文案优先（冲突即报错，别静默覆盖）。
 */
const FRONTEND_COINED_ATTRS: AttrEntry[] = [
    {
        id: "Frontend_GeniemonCD",
        key: "魔灵CD",
        nameTexts: { en: "Geniemon CD" },
        descTexts: {
            "zh-CN": "魔灵主动技的实际冷却（秒）= 原始冷却 × (1 - 魔灵CD缩减)。未选择魔灵时为 0。",
            en: "Actual cooldown (seconds) of the selected Geniemon's active skill = base CD × (1 − CDR). 0 when no Geniemon is selected.",
        },
    },
    {
        id: "Frontend_GeniemonCDReduce",
        key: "魔灵CD缩减",
        nameTexts: { en: "Geniemon CD Reduction" },
        descTexts: {
            "zh-CN": "魔灵支援技能的冷却缩减比例，来源为魔灵潜质（如「敏锐」满档 24%）。",
            en: "Cooldown reduction for the Geniemon support skill, granted by Geniemon Traits (e.g. 敏锐 gives 24% at max tier).",
        },
    },
    {
        // 上游 AttrConfig.SpRecoverValue（神智自然回复速度）只有属性名没有说明；
        // 每 3 秒口径来自上游 MOD_DESC_1430（全盛·安神）与 TERMEXP_2401_Summon（云螭）。
        id: "Frontend_SanityRegen",
        key: "神智回复",
        // 属性名已有数据包对照表覆盖（translations.data.ts），运行时注入，不写入文件
        nameTexts: {},
        descTexts: {
            "zh-CN": "每 3 秒回复的神智总量 = 自然回复 + 额外回复。自然回复 = 2 + ⌊最大神智/200⌋。",
            "zh-TW": "每 3 秒回復的神智總量 = 自然回復 + 額外回復。自然回復 = 2 + ⌊最大神智/200⌋。",
            en: "Total Sanity restored every 3s = natural regen + bonus regen. Natural regen = 2 + ⌊Max Sanity/200⌋.",
            ja: "3秒ごとに回復するSPの合計 = 自然回復 + 追加回復。自然回復 = 2 + ⌊最大SP/200⌋。",
            ko: "3초마다 회복되는 정신력 총량 = 자연 회복 + 추가 회복. 자연 회복 = 2 + ⌊최대 정신력/200⌋.",
            fr: "Lucidité totale restaurée toutes les 3 s = régén. naturelle + régén. bonus. Régén. naturelle = 2 + ⌊Lucidité max/200⌋.",
        },
    },
    {
        // 上游没有减伤属性（最接近的 DamagedRate 只是受伤倍率且无说明）；
        // 前端减伤为多来源乘法叠加，与有效生命公式同口径。
        id: "Frontend_DamageReduction",
        key: "减伤",
        // 属性名已有数据包对照表覆盖（translations.data.ts），运行时注入，不写入文件
        nameTexts: {},
        descTexts: {
            "zh-CN": "受到的伤害降低比例，多来源按 1 - ∏(1 - 减伤)叠乘。",
            "zh-TW": "受到的傷害降低比例，多來源按 1 - ∏(1 - 減傷)疊乘。",
            en: "Incoming damage reduction, stacking multiplicatively across sources as 1 − ∏(1 − reduction).",
            ja: "受けるダメージの軽減割合。複数ソースは 1 - ∏(1 - 軽減)で乗算される。",
            ko: "받는 대미지 감소 비율. 여러 출처는 1 - ∏(1 - 감소)로 곱연산 적용.",
            fr: "Réduction des dégâts subis, cumulée de façon multiplicative : 1 − ∏(1 − réduction).",
        },
    },
    {
        // 自属性追伤：上游没有独立属性行（只有六元素 BonusDamage_*）。
        id: "Frontend_OwnElementAdditionalDamage",
        key: "自属性追伤",
        // 上游没有对应的官方属性名（只有六元素 BonusDamage_*），非 cn 译名按官方
        // 「同属性追加伤害」系列描述句的措辞手工补齐（官方英文：additional damage of the same element type）。
        nameTexts: {
            "zh-TW": "自屬性追加傷害",
            en: "Own-Element Additional DMG",
            ja: "自属性追加ダメージ",
            ko: "자신 속성 추가 대미지",
            fr: "Dégâts supplémentaires de son propre élément",
        },
        descTextMapId: "TERMEXP_Common_AdditionalDmg",
        descTexts: {},
    },
    {
        // 追加伤害（武器面板聚合行，Σ 七分量）与技能追伤（技能侧独立乘区）：
        // 上游没有对应的 AttrConfig 属性行，但官方文本表有六语齐全的权威说明，
        // 直接按 ID 引用，不要手工维护译文（上游改文案时自动跟进）。
        id: "Frontend_AdditionalDamage",
        key: "追加伤害",
        nameTexts: {},
        descTextMapId: "TERMEXP_Common_AdditionalDmg",
        descTexts: {},
    },
    {
        id: "Frontend_SkillAdditionalDamage",
        key: "技能追伤",
        // 展示名按官方术语「技能追加伤害」（TERM_Common_AdditionalDmg_Skill）六语取词，替代手工译名
        nameTexts: {},
        nameTextMapId: "TERM_Common_AdditionalDmg_Skill",
        descTextMapId: "TERMEXP_Common_AdditionalDmg_Skill",
        descTexts: {},
    },
]

/**
 * 前端可能拿来做属性名/属性说明查询的属性键集合。
 * 与 packages/data/CharBuild.ts 的 CharAttr / WeaponAttr 键保持一致，
 * 外加两个组件攻击行拼出的展示名（角色元素 + 属性攻击、武器伤害类型 + 攻击）。
 * 不在此集合内的上游属性不会写入翻译文件，仅打印提示，避免留下永不展示的死文案。
 */
const FRONTEND_ATTR_KEYS = new Set<string>([
    // CharAttr
    "攻击",
    "生命",
    "护盾",
    "防御",
    "神智",
    "技能威力",
    "技能耐久",
    "技能效益",
    "技能范围",
    "昂扬",
    "背水",
    "增伤",
    "元素增伤",
    "物理增伤",
    "武器伤害",
    "技能伤害",
    "独立增伤",
    "属性穿透",
    "无视防御",
    "技能无视防御",
    "技能速度",
    "失衡易伤",
    "技能倍率加数",
    "技能倍率乘数",
    "技能倍率赋值",
    "召唤物属性继承比例",
    "召唤物攻击速度",
    "召唤物范围",
    "召唤物伤害",
    "召唤物独立增伤",
    "减伤",
    "有效生命",
    "转切割",
    "转贯穿",
    "转震荡",
    "转灾厄",
    "转充盈",
    "转属克",
    "转属逆",
    "充盈威力",
    "技能触发",
    // WeaponAttr
    "暴击",
    "暴伤",
    "触发",
    "攻速",
    "多重",
    "装填",
    "弹匣",
    "弹药",
    "追加伤害",
    "武器倍率",
    "充盈转化",
    "召唤物攻击速度转化",
    "召唤物范围转化",
    // 攻击行展示名：角色元素（构筑属性面板 / 同律继承攻击）+ 武器伤害类型（WeaponTab）
    "火属性攻击",
    "水属性攻击",
    "雷属性攻击",
    "风属性攻击",
    "光属性攻击",
    "暗属性攻击",
    "切割攻击",
    "贯穿攻击",
    "震荡攻击",
    "灾厄攻击",
    // 追伤七分量（六元素 + 自属性）
    "火属性追伤",
    "水属性追伤",
    "雷属性追伤",
    "风属性追伤",
    "光属性追伤",
    "暗属性追伤",
    "自属性追伤",
])

/**
 * 数据包对照表已覆盖的属性展示名：不再写入 public/i18n（`$t` 经注入的数据包表解析到同一译文）。
 *
 * 这些键在对照表侧由模块位置配对 / TRANSLATION_ALIASES / SUPPLEMENTAL_* 与 public 旧值逐字比对一致
 * （5 语言全覆盖），留在这里只会造成双源并在上游改译文时守旧。若数据包未安装，
 * 界面按既有惯例降级显示中文原文。
 */
const DATA_PACK_COVERED_ATTR_NAMES = new Set([
    "昂扬",
    "暴击",
    "充盈转化",
    "触发",
    "多重",
    "技能范围",
    "背水",
    "充盈威力",
    "技能耐久",
    "技能威力",
    "技能效益",
    "神智回复",
    "减伤",
])

/** 上游属性表行 */
type AttrConfigRow = {
    /** 属性 ID，如 ATK_Fire */
    Id?: string
    /** 属性名文本 key，如 Attr_ATK_Fire_Name */
    Name?: string
    /** 属性说明文本 key，如 ATTR_DESC_ATK_Fire；缺失表示该属性没有说明 */
    AttrDesc?: string
}

/** 合并主索引 + 分片后的文本表条目：语言 → 文案；`cnMain` 是主索引口径的中文（分片修正前的名字，内部数据键用它对齐） */
type AttrTextMapValues = Partial<Record<string, string>> & { cnMain?: string }

/** 解析后的单条属性 */
type AttrEntry = {
    /** 上游属性 ID（前端自造条目为 Frontend_*） */
    id: string
    /** 内部数据键（CharAttr / WeaponAttr 的键；attrDesc 命名空间的键） */
    key: string
    /** 各语言的展示名（缺失语言不下发，运行时回落 zh-CN；zh-CN 缺失回落键本身） */
    nameTexts: Partial<Record<string, string>>
    /** 各语言的属性说明（同上） */
    descTexts: Partial<Record<string, string>>
    /** 展示名的官方文本表 ID：设置后按 ID 取六语权威译名，覆盖 nameTexts 手工值 */
    nameTextMapId?: string
    /** 属性说明的官方文本表 ID：设置后按 ID 取六语权威说明，覆盖 descTexts 手工值 */
    descTextMapId?: string
}

/**
 * 上游属性 ID → 说明文本的官方文本表 ID。
 *
 * 上游 `BonusDamage_*` 属性行没有配 `AttrDesc`（游戏内这些行共用术语解释而不是逐属性说明），
 * 但官方文本表有六语齐全的权威说明 `TERMEXP_Common_AdditionalDmg`，按 ID 引用，
 * 上游改文案时自动跟进——不要手工维护译文。
 */
const ATTR_DESC_TEXT_MAP_FALLBACK: Record<string, string> = {
    BonusDamage_Fire: "TERMEXP_Common_AdditionalDmg",
    BonusDamage_Water: "TERMEXP_Common_AdditionalDmg",
    BonusDamage_Thunder: "TERMEXP_Common_AdditionalDmg",
    BonusDamage_Wind: "TERMEXP_Common_AdditionalDmg",
    BonusDamage_Light: "TERMEXP_Common_AdditionalDmg",
    BonusDamage_Dark: "TERMEXP_Common_AdditionalDmg",
}

/**
 * 剥离上游富文本样式标签（`<H>…</>` / `<Highlight>…</>` 等成对标签），保留内层文本。
 * 与前端 `cleanGameMarkup` 同口径的导入期版本：attrDesc 在纯文本 tooltip 里渲染，不能带标签。
 * @param text 上游原文
 * @returns 纯文本
 */
function stripGameMarkup(text: string): string {
    let result = text
    // 成对标签 <X>…</> 逐层剥内（嵌套时从最内层开始，循环直到没有可剥的）
    for (let round = 0; round < 8; round++) {
        const next = result.replace(/<[A-Za-z][A-Za-z0-9]*>((?:(?!<[A-Za-z])[\s\S])*?)<\/>/g, "$1")
        if (next === result) {
            break
        }
        result = next
    }
    // 残余的单侧标签直接去掉
    return result.replace(/<\/?[A-Za-z][^>]*>/g, "").replace(/<\/>/g, "")
}

/**
 * 读取上游官方文本表并合并分片（上游 TextMap.get 分片优先）。
 *
 * TextMap_I18n 主索引是汇总产物，个别条目只在分片里修过文案
 * （如 cn 分片里「暗属性追伤」已改为「暗属性追加伤害」，主索引仍是旧名），
 * 与 tools/i18n.ts 的 buildTextMapIndex 同口径：分片值覆盖主索引，分片独有 ID 并入。
 * @returns TextMapId → 语言 → 文案
 */
export async function buildAttrTextMapIndex(): Promise<Map<string, AttrTextMapValues>> {
    const index = new Map<string, AttrTextMapValues>()
    const ensure = (id: string): AttrTextMapValues => {
        let values = index.get(id)
        if (!values) {
            values = {}
            index.set(id, values)
        }
        return values
    }
    const main = (await readLuaTableRaw("TextMap_I18n")) as Record<string, Record<string, string | undefined>>
    for (const [id, row] of Object.entries(main)) {
        const values = ensure(id)
        for (const [lang, field] of Object.entries(ATTR_TEXT_MAP_FIELDS)) {
            const text = row[field]?.trim()
            if (text) {
                values[lang] = text
            }
        }
        const cnMain = row.TextMapContent?.trim()
        if (cnMain) {
            values.cnMain = cnMain
        }
    }
    for (const [lang, shardName] of Object.entries(ATTR_TEXT_MAP_SHARDS)) {
        // 历史版本快照（-v 模式）里分片表可能尚不存在，缺失时退回主索引口径
        let shard: Record<string, Record<string, string | undefined>> | null = null
        try {
            shard = (await readLuaTableRaw(shardName)) as Record<string, Record<string, string | undefined>>
        } catch {
            console.warn(`[warn] 文本分片 ${shardName} 不存在，该语言退回 TextMap_I18n 主索引`)
            continue
        }
        const field = ATTR_TEXT_MAP_FIELDS[lang as keyof typeof ATTR_TEXT_MAP_FIELDS]
        for (const [id, row] of Object.entries(shard)) {
            const text = row[field]?.trim()
            if (text) {
                ensure(id)[lang] = text
            }
        }
    }
    return index
}

/**
 * 收集上游属性名与属性说明，换算成可直接写入翻译文件的条目。
 *
 * 与旧版（tools/import-attr-i18n.ts）的关键差异：
 * - 没有 AttrDesc 的属性也导入名字（上游 BonusDamage_* 追伤属性只有名没有说明）；
 * - 展示名按「分片优先」的官方口径取，cn 可能是与内部键不同的完整名
 *   （暗属性追伤 → 暗属性追加伤害），此时 zh-CN 也要写根键，不能靠 fallback；
 * - 内部数据键是 CharAttr/WeaponAttr 的键（attrDesc 命名空间的键），与展示名解耦。
 * @param attrConfigs 上游属性表
 * @param textMap 合并分片后的官方文本表
 * @returns 属性条目列表
 */
export function collectAttrEntries(attrConfigs: Record<string, AttrConfigRow>, textMap: Map<string, AttrTextMapValues>): AttrEntry[] {
    const entries: AttrEntry[] = []
    const skipped: string[] = []
    const missingTextMap: string[] = []

    for (const [id, row] of Object.entries(attrConfigs)) {
        const nameId = row.Name ?? ""
        const nameRow = textMap.get(nameId)
        // 内部数据键：优先覆盖表，其次主索引口径的中文名（攻击类属性即「火属性攻击」这类前端键）。
        // 注意键不能用分片修正后的展示名：cn 分片里追伤已改名「追加伤害」，但数据键沿用旧缩写。
        const key = (ATTR_INTERNAL_KEY_OVERRIDES[id] ?? nameRow?.cnMain ?? nameRow?.cn ?? "").trim()
        if (!key) {
            missingTextMap.push(`${id}(${nameId || "?"} 无中文名)`)
            continue
        }
        if (/[.:]/.test(key)) {
            throw new Error(`属性键 ${JSON.stringify(key)}（${id}）包含 i18next 键分隔符 . 或 :，需要改用显式的翻译键`)
        }
        if (!FRONTEND_ATTR_KEYS.has(key)) {
            skipped.push(`${id} → ${key}`)
            continue
        }

        // 展示名：覆盖表优先（内部缩写键 → 官方完整名），其次上游 cn 文本
        const displayCn = ATTR_DISPLAY_NAME_OVERRIDES[key] ?? key
        const nameTexts: Partial<Record<string, string>> = {}
        for (const [locale, lang] of Object.entries(ATTR_LOCALE_TEXT_MAP_LANG)) {
            // 非 cn 语言的展示名跟着内部键查上游（分片已并入 textMap），
            // zh-CN 用覆盖表修正后的完整名（若与键不同则必须写文件）
            const text = locale === "zh-CN" ? displayCn : (nameRow?.[lang] ?? "").trim()
            if (text) {
                nameTexts[locale] = text
            }
        }

        const descTexts: Partial<Record<string, string>> = {}
        // 说明文本 ID：优先属性行自配的 AttrDesc，其次官方文本表兜底（BonusDamage_* 共用术语解释）
        const descTextMapId = row.AttrDesc || ATTR_DESC_TEXT_MAP_FALLBACK[id]
        if (descTextMapId) {
            const descRow = textMap.get(descTextMapId)
            if (!descRow || Object.keys(descRow).length === 0) {
                missingTextMap.push(`${id}(${descTextMapId} 无任何语言文本)`)
            } else {
                for (const [locale, lang] of Object.entries(ATTR_LOCALE_TEXT_MAP_LANG)) {
                    const text = descRow[lang]?.trim()
                    if (text) {
                        descTexts[locale] = stripGameMarkup(text)
                    }
                }
            }
        }

        entries.push({ id, key, nameTexts, descTexts })
    }

    // 上游没有的属性（前端自造）合并进来：名字补缺（上游同名属性优先），说明冲突直接报错；
    // 官方文本表 ID（nameTextMapId / descTextMapId）在此解析成六语文案，覆盖手工值
    const upstreamKeys = new Map(entries.map(entry => [entry.key, entry]))
    const merged = [...entries]
    for (const coined of FRONTEND_COINED_ATTRS) {
        if (coined.nameTextMapId) {
            const row = textMap.get(coined.nameTextMapId)
            if (!row) {
                throw new Error(`属性 ${coined.key} 的展示名文本 ID ${coined.nameTextMapId} 在上游文本表中不存在`)
            }
            for (const [locale, lang] of Object.entries(ATTR_LOCALE_TEXT_MAP_LANG)) {
                const text = row[lang]?.trim()
                if (text) {
                    coined.nameTexts[locale] = text
                }
            }
        }
        if (coined.descTextMapId) {
            const row = textMap.get(coined.descTextMapId)
            if (!row) {
                throw new Error(`属性 ${coined.key} 的说明文本 ID ${coined.descTextMapId} 在上游文本表中不存在`)
            }
            for (const [locale, lang] of Object.entries(ATTR_LOCALE_TEXT_MAP_LANG)) {
                const text = row[lang]?.trim()
                if (text) {
                    coined.descTexts[locale] = stripGameMarkup(text)
                }
            }
        }
        // 展示名覆盖同样适用于自造条目（如 自属性追伤 → 自属性追加伤害）：
        // 展示名与键不同且没有 zh-CN 译名时补入，保证 zh-CN 也会写根键
        const displayCn = ATTR_DISPLAY_NAME_OVERRIDES[coined.key]
        if (displayCn && !coined.nameTexts["zh-CN"]) {
            coined.nameTexts = { "zh-CN": displayCn, ...coined.nameTexts }
        }
        const upstream = upstreamKeys.get(coined.key)
        if (!upstream) {
            merged.push(coined)
            continue
        }
        if (Object.keys(coined.descTexts).length > 0 && Object.keys(upstream.descTexts).length > 0) {
            throw new Error(
                `属性 ${coined.key} 上游（${upstream.id}）已有说明，FRONTEND_COINED_ATTRS 的手工说明（${coined.id}）应删除，避免双源`
            )
        }
        upstream.descTexts = { ...coined.descTexts, ...upstream.descTexts }
    }

    // 同键冲突会让后写入的属性覆盖前一个，属于上游/映射表问题，直接报错
    const byKey = new Map<string, string>()
    for (const entry of merged) {
        const exist = byKey.get(entry.key)
        if (exist) {
            throw new Error(`属性键 ${entry.key} 被 ${exist} 与 ${entry.id} 同时占用，请在 ATTR_INTERNAL_KEY_OVERRIDES 中区分`)
        }
        byKey.set(entry.key, entry.id)
    }

    merged.sort((left, right) => left.key.localeCompare(right.key, "zh-Hans-CN"))

    if (missingTextMap.length > 0) {
        console.warn(`[warn] ${missingTextMap.length} 条属性在上游文本表中缺失，已跳过：${missingTextMap.join(", ")}`)
    }
    if (skipped.length > 0) {
        console.log(`[i18n][attr] ${skipped.length} 条上游属性未被前端属性面板引用，未写入翻译文件：${skipped.join(", ")}`)
    }

    return merged
}

/**
 * 校验说明文案不会与 i18next 插值/嵌套语法冲突（{{ }} 与 $t()）。
 * @param entries 属性条目
 */
function validateAttrDescTexts(entries: AttrEntry[]): void {
    const conflicts: string[] = []
    for (const entry of entries) {
        for (const [locale, text] of Object.entries(entry.descTexts)) {
            if (!text) {
                continue
            }
            if (text.includes("{{") || text.includes("$t(")) {
                conflicts.push(`${entry.key}(${locale})`)
            }
        }
    }
    if (conflicts.length > 0) {
        throw new Error(`以下说明文案含 i18next 插值语法，需要转义后再导入：${conflicts.join(", ")}`)
    }
}

/** 属性 i18n 导入结果（供 CLI 输出） */
export type AttrImportResult = {
    changedFiles: string[]
    writtenNameCount: number
    entryCount: number
}

/**
 * 把上游属性名与属性说明写入 public/i18n 的六语言翻译文件。
 *
 * - 属性名落在根命名空间，键是**内部数据键**（属性面板 `$t(attrName(key))` 与 `gt` 共用同一资源）。
 *   值是本地化展示名：zh-CN 下与键同形的按惯例省略不写；展示名与内部键不同的
 *   （暗属性追伤 → 暗属性追加伤害）连 zh-CN 也必须写，否则 fallback 会显示内部缩写键。
 * - 上游条目**覆盖写入**（上游是唯一权威，旧版「已存在不覆盖」曾把手工编造的 jp/tc
 *   错译锁死在文件里）；前端自造条目（魔灵CD 等）只补缺。
 * - 属性说明整体替换 `attrDesc` 命名空间（键是内部数据键），上游删掉的属性同步清理。
 * @param options.check 只检查差异，不写文件
 * @returns 变更文件与统计
 */
export async function importAttrI18n(options: { check?: boolean } = {}): Promise<AttrImportResult> {
    const [attrConfigs, textMap] = await Promise.all([
        readLuaTable("AttrConfig") as Promise<Record<string, AttrConfigRow>>,
        buildAttrTextMapIndex(),
    ])

    const entries = collectAttrEntries(attrConfigs, textMap)
    validateAttrDescTexts(entries)
    console.log(`[i18n][attr] 属性条目 ${entries.length} 条（含属性名与属性说明）`)

    const changedFiles: string[] = []
    let writtenNameCount = 0

    for (const locale of PUBLIC_LOCALES) {
        const filePath = path.join(PUBLIC_I18N_DIR, locale, "translation.json")
        const originalText = await readFile(filePath, "utf-8")
        const translations = JSON.parse(originalText) as Record<string, unknown>

        // 1) 属性名：键为内部数据键。数据包对照表已覆盖的（键与展示名同形的属性）不再写入；
        // 上游条目覆盖写入（权威），前端自造条目只补缺；zh-CN 下与键同名的按惯例省略
        const upstreamKeys = new Set(entries.filter(entry => !entry.id.startsWith("Frontend_")).map(entry => entry.key))
        let mutated = false
        for (const entry of entries) {
            if (DATA_PACK_COVERED_ATTR_NAMES.has(entry.key)) {
                continue
            }
            const nameText = entry.nameTexts[locale]
            if (!nameText) {
                continue
            }
            if (locale === "zh-CN" && nameText === entry.key) {
                continue
            }
            const existing = translations[entry.key]
            if (existing === nameText) {
                continue
            }
            const isUpstream = upstreamKeys.has(entry.key)
            if (!isUpstream && typeof existing === "string") {
                // 前端自造条目只补缺，不覆盖人工译名
                continue
            }
            translations[entry.key] = nameText
            writtenNameCount++
            mutated = true
        }

        // 2) 属性说明：整体替换 attrDesc 命名空间（键是内部数据键），上游删掉的属性同步清理
        const nextDesc: Record<string, string> = {}
        for (const entry of entries) {
            const text = entry.descTexts[locale]
            if (text) {
                nextDesc[entry.key] = text
            }
        }
        if (JSON.stringify(translations[ATTR_DESC_NAMESPACE]) !== JSON.stringify(nextDesc)) {
            translations[ATTR_DESC_NAMESPACE] = nextDesc
            mutated = true
        }

        if (!mutated) {
            continue
        }

        changedFiles.push(path.relative(process.cwd(), filePath))
        if (!options.check) {
            await writeFile(filePath, `${JSON.stringify(translations, null, 4)}\n`, "utf-8")
        }
    }

    return { changedFiles, writtenNameCount, entryCount: entries.length }
}

/** 对话语言 → pan.data.ts 里的 id→文本大表变量名（与 TRANSLATION_VARS 同构） */
const PAN_DIALOGUE_VARS: Record<TranslationLocale, string> = {
    tc: "panDialoguesTc",
    en: "panDialoguesEn",
    jp: "panDialoguesJp",
    kr: "panDialoguesKr",
    fr: "panDialoguesFr",
}

/** 潘神某语言的 id→文本大表：键为对话 id（72xxxxxx）或潘神 id（1xxx，两区间不重叠），值为对应语言文本 */
type PanDialogueTable = Record<number, string>

/**
 * 读取 6 个语言的 Pan.json，产出中文全量结构 + 各语言 id→文本大表。
 *
 * 配对一律按 id（Region 按 Region id，组按 ExploreGroup id，组内对话按对话 id），不依赖数组顺序；
 * 与原文相同的条目（如 `{空格}` 占位行）不进表，调用方查不到时回退中文原文。
 * 潘神名称一并按潘神 id 进表（地图点位标签的多语言显示用），不再另建表。
 * @returns 中文结构与各语言大表（键按数值升序，保证同样输入产出同样的文件内容）
 */
async function buildPanDataWithDialogueTables(): Promise<{
    panData: unknown
    dialogueTables: Record<TranslationLocale, PanDialogueTable>
}> {
    const rowsByLocale = new Map<string, any[]>()
    for (const locale of ["cn", ...TRANSLATION_LOCALES]) {
        const text = await readFile(path.join(SOURCE_ROOT, locale, "Pan.json"), "utf-8")
        rowsByLocale.set(locale, JSON.parse(text))
    }
    const cnRows = rowsByLocale.get("cn") ?? []
    const dialogueTables = {} as Record<TranslationLocale, PanDialogueTable>
    for (const locale of TRANSLATION_LOCALES) {
        const table: PanDialogueTable = {}
        const rowsById = new Map<number, any>((rowsByLocale.get(locale) ?? []).map((row: any) => [row?.id, row]))
        for (const cnRow of cnRows) {
            const row = rowsById.get(cnRow?.id)
            if (!row) {
                continue
            }
            if (typeof row.name === "string" && row.name !== cnRow.name) {
                table[cnRow.id] = row.name
            }
            const groupsById = new Map<number, any>((row.groups ?? []).map((group: any) => [group?.id, group]))
            for (const group of cnRow.groups ?? []) {
                const translatedGroup = groupsById.get(group?.id)
                if (!translatedGroup) {
                    continue
                }
                const dialoguesById = new Map<number, any>(
                    (translatedGroup.dialogues ?? []).map((dialogue: any) => [dialogue?.id, dialogue])
                )
                for (const dialogue of group.dialogues ?? []) {
                    const translated = dialoguesById.get(dialogue?.id)
                    if (translated && typeof translated.content === "string" && translated.content !== dialogue.content) {
                        table[dialogue.id] = translated.content
                    }
                }
            }
        }
        const sorted: PanDialogueTable = {}
        for (const key of Object.keys(table)
            .map(Number)
            .sort((left, right) => left - right)) {
            sorted[key] = table[key]
        }
        dialogueTables[locale] = sorted
    }
    return { panData: cnRows, dialogueTables }
}

/** id→文本大表：键为裸 id（全局唯一的对话 id）或 `${id}#${字段}` 复合键，见各模块构建函数 */
type IdTextTable = Record<string, string>

/**
 * 大表写入：译文非空且与中文不同才收录（与 translations 对照表、Pan 大表同口径）。
 * 中文侧缺字段时只要译文非空就收（上游偶有某语言多出字段，丢了就对不上 locale 文件）。
 * @param table 输出大表
 * @param key 裸 id 或复合键
 * @param cn 中文原文
 * @param translated 目标语言文本
 */
function putIdText(table: IdTextTable, key: string | number, cn: unknown, translated: unknown): void {
    if (typeof translated !== "string" || !translated.trim() || translated === cn) {
        return
    }
    table[String(key)] = translated
}

/**
 * 按字符串序排大表的键，保证同样输入产出同样的文件内容。
 * @param table 未排序的大表
 * @returns 键有序的新表
 */
function sortIdTextTable(table: IdTextTable): IdTextTable {
    const sorted: IdTextTable = {}
    for (const key of Object.keys(table).sort()) {
        sorted[key] = table[key]
    }
    return sorted
}

/**
 * 读某模块 6 个语言的上游数据集（数组或对象索引都行，统一收成行数组）。
 * @param name 上游模块名（如 QuestStory）
 * @returns 语言 → 行数组
 */
async function readI18nRows(name: string): Promise<Map<string, any[]>> {
    const rowsByLocale = new Map<string, any[]>()
    for (const locale of ["cn", ...TRANSLATION_LOCALES]) {
        const text = await readFile(path.join(SOURCE_ROOT, locale, `${name}.json`), "utf-8")
        const parsed = JSON.parse(text)
        rowsByLocale.set(locale, Array.isArray(parsed) ? parsed : Object.values(parsed))
    }
    return rowsByLocale
}

/** 对话语言 → quest.data.ts 里的 id→文本大表变量名（与 TRANSLATION_VARS 同构） */
const QUEST_TEXT_VARS: Record<TranslationLocale, string> = {
    tc: "questTextTc",
    en: "questTextEn",
    jp: "questTextJp",
    kr: "questTextKr",
    fr: "questTextFr",
}

/** 对话语言 → partytopic.data.ts 里的 id→文本大表变量名 */
const PARTY_TOPIC_TEXT_VARS: Record<TranslationLocale, string> = {
    tc: "partyTopicTextTc",
    en: "partyTopicTextEn",
    jp: "partyTopicTextJp",
    kr: "partyTopicTextKr",
    fr: "partyTopicTextFr",
}

/** 对话语言 → charvoice.data.ts 里的 id→文本大表变量名 */
const CHAR_VOICE_TEXT_VARS: Record<TranslationLocale, string> = {
    tc: "charVoiceTextTc",
    en: "charVoiceTextEn",
    jp: "charVoiceTextJp",
    kr: "charVoiceTextKr",
    fr: "charVoiceTextFr",
}

/** 对话语言 → charext.data.ts 里的 id→文本大表变量名 */
const CHAR_EXT_TEXT_VARS: Record<TranslationLocale, string> = {
    tc: "charExtTextTc",
    en: "charExtTextEn",
    jp: "charExtTextJp",
    kr: "charExtTextKr",
    fr: "charExtTextFr",
}

/**
 * 递归收集选项文本（选项可嵌套，统一用 `${选项id}#option` 复合键，不占用对话裸 id 空间）。
 * @param table 输出大表
 * @param cnOptions 中文选项数组
 * @param options 目标语言选项数组
 */
function collectOptionTexts(table: IdTextTable, cnOptions: any, options: any): void {
    const byId = new Map<any, any>((options ?? []).map((option: any) => [option?.id, option]))
    for (const cnOption of cnOptions ?? []) {
        const option = byId.get(cnOption?.id)
        if (!option) {
            continue
        }
        putIdText(table, `${cnOption.id}#option`, cnOption.content, option.content)
        collectOptionTexts(table, cnOption.options, option.options)
    }
}

/**
 * 读 6 个语言的 QuestStory，产出中文全量结构 + 各语言 id→文本大表。
 *
 * 键口径：对话正文用裸对话 id（重复 id 在各语言下内容一致，已逐一验证）；
 * 任务 id 与对话 id 有 274 处数值重叠，任务名 / 任务描述必须用复合键；
 * 选项与说话人同样用复合键；节点名各语言与中文完全相同（2656 个全量比对零差异），
 * 按规则自动跳过，计入以防上游将来翻译它们。
 * @returns 中文结构与各语言大表
 */
async function buildQuestDataWithTextTables(): Promise<{
    questData: unknown
    textTables: Record<TranslationLocale, IdTextTable>
}> {
    const rowsByLocale = await readI18nRows("QuestStory")
    const cnRows = rowsByLocale.get("cn") ?? []
    const textTables = {} as Record<TranslationLocale, IdTextTable>
    for (const locale of TRANSLATION_LOCALES) {
        const table: IdTextTable = {}
        const storiesById = new Map((rowsByLocale.get(locale) ?? []).map(row => [row?.id, row]))
        for (const cnStory of cnRows) {
            const story = storiesById.get(cnStory?.id)
            if (!story) {
                continue
            }
            const questsById = new Map<any, any>((story.quests ?? []).map((quest: any) => [quest?.id, quest]))
            for (const cnQuest of cnStory.quests ?? []) {
                const quest = questsById.get(cnQuest?.id)
                if (!quest) {
                    continue
                }
                putIdText(table, `${cnQuest.id}#name`, cnQuest.name, quest.name)
                putIdText(table, `${cnQuest.id}#desc`, cnQuest.desc, quest.desc)
                const nodesById = new Map<any, any>((quest.nodes ?? []).map((node: any) => [node?.id, node]))
                for (const cnNode of cnQuest.nodes ?? []) {
                    const node = nodesById.get(cnNode?.id)
                    if (!node) {
                        continue
                    }
                    putIdText(table, `${cnNode.id}#name`, cnNode.name, node.name)
                    const questionsById = new Map<any, any>((node.questions ?? []).map((question: any) => [question?.id, question]))
                    for (const cnQuestion of cnNode.questions ?? []) {
                        const question = questionsById.get(cnQuestion?.id)
                        if (!question) {
                            continue
                        }
                        putIdText(table, `${cnQuestion.id}#name`, cnQuestion.name, question.name)
                        putIdText(table, `${cnQuestion.id}#tips`, cnQuestion.tips, question.tips)
                    }
                    const answersById = new Map<any, any>((node.answers ?? []).map((answer: any) => [answer?.id, answer]))
                    for (const cnAnswer of cnNode.answers ?? []) {
                        const answer = answersById.get(cnAnswer?.id)
                        if (!answer) {
                            continue
                        }
                        putIdText(table, `${cnAnswer.id}#name`, cnAnswer.name, answer.name)
                        putIdText(table, `${cnAnswer.id}#desc`, cnAnswer.desc, answer.desc)
                    }
                    const dialoguesById = new Map<any, any>((node.dialogues ?? []).map((dialogue: any) => [dialogue?.id, dialogue]))
                    for (const cnDialogue of cnNode.dialogues ?? []) {
                        const dialogue = dialoguesById.get(cnDialogue?.id)
                        if (!dialogue) {
                            continue
                        }
                        putIdText(table, cnDialogue.id, cnDialogue.content, dialogue.content)
                        putIdText(table, `${cnDialogue.id}#speaker`, cnDialogue.speakerName, dialogue.speakerName)
                        collectOptionTexts(table, cnDialogue.options, dialogue.options)
                    }
                }
            }
        }
        textTables[locale] = sortIdTextTable(table)
    }
    return { questData: cnRows, textTables }
}

/**
 * 读 6 个语言的 PartyTopic，产出中文全量结构 + 各语言 id→文本大表。
 *
 * 键口径：对话正文用裸对话 id（59 组重复 id 内容一致，已验证；另有 3 行对话序列不一致，
 * 故不能按位置配对）；行级名称 / 描述 / 回忆名 / 回忆描述用 `${行id}#${字段}` 复合键。
 * @returns 中文结构与各语言大表
 */
async function buildPartyTopicDataWithTextTables(): Promise<{
    partyTopicData: unknown
    textTables: Record<TranslationLocale, IdTextTable>
}> {
    const rowsByLocale = await readI18nRows("PartyTopic")
    const cnRows = rowsByLocale.get("cn") ?? []
    const textTables = {} as Record<TranslationLocale, IdTextTable>
    for (const locale of TRANSLATION_LOCALES) {
        const table: IdTextTable = {}
        const rowsById = new Map((rowsByLocale.get(locale) ?? []).map(row => [row?.id, row]))
        for (const cnRow of cnRows) {
            const row = rowsById.get(cnRow?.id)
            if (!row) {
                continue
            }
            putIdText(table, `${cnRow.id}#name`, cnRow.name, row.name)
            putIdText(table, `${cnRow.id}#desc`, cnRow.desc, row.desc)
            putIdText(table, `${cnRow.id}#memoryName`, cnRow.memoryName, row.memoryName)
            putIdText(table, `${cnRow.id}#memoryDesc`, cnRow.memoryDesc, row.memoryDesc)
            const dialoguesById = new Map<any, any>((row.dialogues ?? []).map((dialogue: any) => [dialogue?.id, dialogue]))
            for (const cnDialogue of cnRow.dialogues ?? []) {
                const dialogue = dialoguesById.get(cnDialogue?.id)
                if (!dialogue) {
                    continue
                }
                putIdText(table, cnDialogue.id, cnDialogue.content, dialogue.content)
                // 媒体标记（StoryMediaMarker）没有 content，只有 name，用复合键收录
                if (typeof cnDialogue.content !== "string" && typeof cnDialogue.name === "string") {
                    putIdText(table, `${cnDialogue.id}#name`, cnDialogue.name, dialogue.name)
                }
                collectOptionTexts(table, cnDialogue.options, dialogue.options)
            }
        }
        textTables[locale] = sortIdTextTable(table)
    }
    return { partyTopicData: cnRows, textTables }
}

/**
 * 读 6 个语言的 CharVoice，产出中文全量结构 + 各语言 id→文本大表。
 *
 * 键口径：名称与台词共享行 id，一律用 `${行id}#name` / `${行id}#text` 复合键；
 * `res` 是音频资源路径、`hide` / `companioCharId` 是结构字段，不进表。
 * @returns 中文结构与各语言大表
 */
async function buildCharVoiceDataWithTextTables(): Promise<{
    charVoiceData: unknown
    textTables: Record<TranslationLocale, IdTextTable>
}> {
    const rowsByLocale = await readI18nRows("CharVoice")
    const cnRows = rowsByLocale.get("cn") ?? []
    const textTables = {} as Record<TranslationLocale, IdTextTable>
    for (const locale of TRANSLATION_LOCALES) {
        const table: IdTextTable = {}
        const rowsById = new Map((rowsByLocale.get(locale) ?? []).map(row => [row?.id, row]))
        for (const cnRow of cnRows) {
            const row = rowsById.get(cnRow?.id)
            if (!row) {
                continue
            }
            putIdText(table, `${cnRow.id}#name`, cnRow.name, row.name)
            putIdText(table, `${cnRow.id}#text`, cnRow.text, row.text)
        }
        textTables[locale] = sortIdTextTable(table)
    }
    return { charVoiceData: cnRows, textTables }
}

/**
 * 读 6 个语言的 CharDataTarget，产出中文全量结构 + 各语言 id→文本大表。
 *
 * 键口径：名称 / 解锁条件 / 正文共享行 id，一律用 `${行id}#name` / `#unlock` / `#text` 复合键。
 * @returns 中文结构与各语言大表
 */
async function buildCharExtDataWithTextTables(): Promise<{
    charExtData: unknown
    textTables: Record<TranslationLocale, IdTextTable>
}> {
    const rowsByLocale = await readI18nRows("CharDataTarget")
    const cnRows = rowsByLocale.get("cn") ?? []
    const textTables = {} as Record<TranslationLocale, IdTextTable>
    for (const locale of TRANSLATION_LOCALES) {
        const table: IdTextTable = {}
        const rowsById = new Map((rowsByLocale.get(locale) ?? []).map(row => [row?.id, row]))
        for (const cnRow of cnRows) {
            const row = rowsById.get(cnRow?.id)
            if (!row) {
                continue
            }
            putIdText(table, `${cnRow.id}#name`, cnRow.name, row.name)
            putIdText(table, `${cnRow.id}#unlock`, cnRow.unlock, row.unlock)
            putIdText(table, `${cnRow.id}#text`, cnRow.text, row.text)
        }
        textTables[locale] = sortIdTextTable(table)
    }
    return { charExtData: cnRows, textTables }
}

/**
 * 读取本地化文本，缺失时保留原始 key。
 * @param textMap 本地化文本表。
 * @param key 文本 key。
 * @returns 本地化文本。
 */
function translateTextMap(textMap: Record<string, { TextMapContent?: string }>, key: string): string {
    return textMap[key]?.TextMapContent || key
}

/** 上游 Skin.lua 单行（立绘字段 bust 已由上游 skinModule 直接输出，此处不再解析 Lua）。 */
type SkinImportRow = {
    id: number
    icon: string
    bust?: string
    [key: string]: unknown
}

/** 小写 bust 基名 → 上游实际基名（大小写按上游实际纠正，对象存储区分大小写） */
export type BustNameMap = Map<string, string>

/**
 * 上游立绘存在性：按 bust 基名在资产源里定位（大小写不敏感），命中多个同名包时
 * 与 bust-import 同口径（`/ui/` 目录优先、层级最浅），保证两边纠正出的大小写一致。
 * `--source` 本地 .uasset 树优先（basename 索引）；否则 `--client` 新客户端 pak 直读
 * （一次全量搜索只付一次 pak 索引开销）；两者都不给时回退 public/imgs/bust 落盘判断
 * （旧行为，会丢未落盘的新立绘，仅作无客户端环境的兜底，运行时会打 warn）。
 * @param names bust 基名列表
 * @returns 小写 bust → 上游实际基名
 */
export async function resolveUpstreamBusts(names: string[]): Promise<BustNameMap> {
    const known = new Map<string, string>()
    const wanted = new Set(names.map(name => name.toLowerCase()))
    if (!wanted.size) return known
    if (CLI_ASSET_SOURCE) {
        const index = buildUassetIndex(path.resolve(CLI_ASSET_SOURCE))
        for (const [lower, pkgs] of index) {
            if (!wanted.has(lower)) continue
            const picked = pickUasset(pkgs, { prefer: ["/ui/"] })
            if (picked) known.set(lower, path.posix.basename(picked))
        }
        return known
    }
    if (CLI_CLIENT_ROOT) {
        const configPath = buildPakConfig(
            path.resolve(CLI_CLIENT_ROOT),
            resolveFmodelConfig(),
            path.join(REPO_ROOT, ".tmp", "importdata-bust-config.json")
        )
        const matches = await searchGamePaths("**T_Bust_**", configPath, 5000)
        const grouped = new Map<string, string[]>()
        for (const match of matches) {
            const pkg = stripExtension(match)
            const base = path.posix.basename(pkg)
            if (!wanted.has(base.toLowerCase())) continue
            grouped.set(base.toLowerCase(), [...(grouped.get(base.toLowerCase()) ?? []), pkg])
        }
        for (const [lower, pkgs] of grouped) {
            const picked = pickUasset(pkgs, { prefer: ["/ui/"] })
            if (picked) known.set(lower, path.posix.basename(picked))
        }
        return known
    }
    console.warn("[warn] 未指定 --source/--client，bust 按 public/imgs/bust 落盘判断")
    const bustDir = path.resolve(WEB_DIR, "public", "imgs", "bust")
    if (!existsSync(bustDir)) return known
    for (const file of readdirSync(bustDir)) {
        if (!file.toLowerCase().endsWith(".webp")) continue
        const base = file.slice(0, -".webp".length)
        if (wanted.has(base.toLowerCase())) known.set(base.toLowerCase(), base)
    }
    return known
}

/**
 * 皮肤立绘的可 serving 判定：仅当上游给出的 bust 基名在资产源里真实存在时保留，
 * 存在即视为可 serving（bust-import 与 importdata 同口径解码，步序内一定跟上，
 * 不再有「缩略图未落盘就丢字段」的回填环节）。
 *
 * 上游 Skin.json 的 bust 表达游戏侧引用关系（BigIcon / 基础皮肤派生），不保证资源已打包：
 * 月石皮等无 bust 的行天然没有立绘；个别 BigIcon 指向资源缺失（如妮弗尔夫人、主角基础皮肤
 * 的 T_Bust_Nanzhu/Nvzhu/WeitaF/WeitaM 在 pak 里根本不存在）的行在此过滤，避免前端拼出 404。
 * 基名按大小写不敏感匹配上游资产，命中后以资产真实基名纠正写法
 * （上游行 `T_Bust_SpLise` → 资产 `T_Bust_SPLise`；对象存储区分大小写，纠正值必须与
 * bust-import 落盘文件名一致）。
 * @param row Skin.json 行
 * @param knownBusts resolveUpstreamBusts 结果（小写基名 → 上游实际基名）
 * @returns 保留并纠正 bust 的行（无 bust 时原样返回；资产不存在时丢 bust 字段）
 */
export function resolveSkinBust(row: SkinImportRow, knownBusts: BustNameMap): SkinImportRow {
    if (!row.bust) {
        return row
    }
    const actual = knownBusts.get(row.bust.toLowerCase())
    if (!actual) {
        const { bust: _dropped, ...rest } = row
        return rest as SkinImportRow
    }
    if (actual === row.bust) {
        return row
    }
    return { ...row, bust: actual }
}

/**
 * 在变量初始化表达式中寻找第一个数组或对象字面量。
 */
function findFirstCollectionLiteral(node: ts.Node): ts.ArrayLiteralExpression | ts.ObjectLiteralExpression | null {
    if (ts.isArrayLiteralExpression(node) || ts.isObjectLiteralExpression(node)) {
        return node
    }
    let found: ts.ArrayLiteralExpression | ts.ObjectLiteralExpression | null = null
    ts.forEachChild(node, child => {
        if (found) {
            return
        }
        const candidate = findFirstCollectionLiteral(child)
        if (candidate) {
            found = candidate
        }
    })
    return found
}

/**
 * 深度比较两个 JSON 兼容值是否完全一致（区分键顺序，保证文件向导出数据收敛）。
 * @param left 现有值。
 * @param right 导出值。
 * @returns 是否一致。
 */
function deepEqual(left: unknown, right: unknown): boolean {
    if (left === right) {
        return true
    }
    // NaN !== NaN，但语义上等价，否则带 NaN 的数据每轮都会被判为「已变更」
    if (typeof left === "number" && typeof right === "number" && Number.isNaN(left) && Number.isNaN(right)) {
        return true
    }
    if (Array.isArray(left) && Array.isArray(right)) {
        return left.length === right.length && left.every((item, index) => deepEqual(item, right[index]))
    }
    if (isRecord(left) && isRecord(right)) {
        const leftKeys = Object.keys(left)
        const rightKeys = Object.keys(right)
        // 键顺序也参与比较：顺序变化同样视为变更，避免文件长期与导出数据不同序
        return (
            leftKeys.length === rightKeys.length &&
            leftKeys.join("\u0000") === rightKeys.join("\u0000") &&
            leftKeys.every(key => deepEqual(left[key], right[key]))
        )
    }
    return false
}

/**
 * 从 AST 字面量节点还原 JS 值，用于与导出数据做语义比较。
 *
 * 目标文件由本工具生成并经 Biome 格式化，仅包含纯 JSON 数据字面量，
 * 遇到其他语法即视为无法比较并抛错。
 *
 * @param node 字面量表达式节点。
 * @returns 还原后的 JS 值。
 */
function literalToValue(node: ts.Node): unknown {
    if (ts.isArrayLiteralExpression(node)) {
        return node.elements.map(element => {
            if (ts.isOmittedExpression(element)) {
                throw new Error("数组字面量包含省略元素，无法还原值")
            }
            return literalToValue(element)
        })
    }
    if (ts.isObjectLiteralExpression(node)) {
        const result: Record<string, unknown> = {}
        for (const property of node.properties) {
            if (!ts.isPropertyAssignment(property)) {
                throw new Error(`对象字面量包含不支持的属性形式: ${ts.SyntaxKind[property.kind]}`)
            }
            const { name } = property
            if (!ts.isIdentifier(name) && !ts.isStringLiteral(name) && !ts.isNumericLiteral(name)) {
                throw new Error(`对象字面量包含不支持的属性名: ${ts.SyntaxKind[name.kind]}`)
            }
            result[name.text] = literalToValue(property.initializer)
        }
        return result
    }
    if (ts.isStringLiteral(node) || ts.isNumericLiteral(node)) {
        return ts.isNumericLiteral(node) ? Number(node.text) : node.text
    }
    // 负数字面量（如 -1）
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.MinusToken) {
        const operand = node.operand
        if (ts.isNumericLiteral(operand)) {
            return -Number(operand.text)
        }
    }
    if (node.kind === ts.SyntaxKind.TrueKeyword) {
        return true
    }
    if (node.kind === ts.SyntaxKind.FalseKeyword) {
        return false
    }
    if (node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.UndefinedKeyword) {
        return null
    }
    // NaN / Infinity 在 TS 里是标识符而非字面量，历史生成结果可能带（如缺失数值字段），需单独还原
    if (ts.isIdentifier(node)) {
        if (node.text === "NaN") {
            return Number.NaN
        }
        if (node.text === "Infinity") {
            return Number.POSITIVE_INFINITY
        }
    }
    throw new Error(`不支持的字面量语法: ${ts.SyntaxKind[node.kind]}`)
}

/**
 * 还原字面量节点，失败时补充目标文件与变量名，便于定位无法比较的数据。
 *
 * @param node 字面量节点。
 * @param filePath 该节点所在文件路径。
 * @param targetVar 该节点所属变量名。
 * @returns 还原后的 JS 值。
 */
function readLiteralOrThrow(node: ts.Node, filePath: string, targetVar: string): unknown {
    try {
        return literalToValue(node)
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        throw new Error(`无法还原 ${path.relative(process.cwd(), filePath)} 中 ${targetVar} 的现有值：${reason}`)
    }
}

/**
 * 根据变量名定位目标数组的替换区间对应的字面量节点。
 */
function findReplacementNode(sourceFile: ts.SourceFile, targetVar: string): ts.ArrayLiteralExpression | ts.ObjectLiteralExpression {
    for (const statement of sourceFile.statements) {
        if (!ts.isVariableStatement(statement)) {
            continue
        }
        for (const declaration of statement.declarationList.declarations) {
            if (!ts.isIdentifier(declaration.name) || declaration.name.text !== targetVar || !declaration.initializer) {
                continue
            }
            const collectionNode =
                ts.isArrayLiteralExpression(declaration.initializer) || ts.isObjectLiteralExpression(declaration.initializer)
                    ? declaration.initializer
                    : findFirstCollectionLiteral(declaration.initializer)
            if (!collectionNode) {
                throw new Error(`在 ${sourceFile.fileName} 中找不到 ${targetVar} 的数组或对象字面量`)
            }
            return collectionNode
        }
    }
    throw new Error(`在 ${sourceFile.fileName} 中找不到变量 ${targetVar}`)
}

/**
 * 根据变量名定位变量初始化表达式节点。
 */
function findVariableInitializerNode(sourceFile: ts.SourceFile, targetVar: string): ts.Expression {
    for (const statement of sourceFile.statements) {
        if (!ts.isVariableStatement(statement)) {
            continue
        }
        for (const declaration of statement.declarationList.declarations) {
            if (!ts.isIdentifier(declaration.name) || declaration.name.text !== targetVar || !declaration.initializer) {
                continue
            }
            return declaration.initializer
        }
    }
    throw new Error(`在 ${sourceFile.fileName} 中找不到变量 ${targetVar}`)
}

/**
 * 为 PreRaidRankRewardVersions 补齐缺失赛季的排位奖励条目。
 * 当当前赛季（如 1006）在版本表中缺失时，从 Reward 奖励表查询最新的物品ID
 * （称号框ID 与资源数量）生成 createPreRaidRankReward 条目并插入版本表末尾。
 * @param sourceFile 目标文件 AST。
 * @param season 当前赛季。
 * @param config 当前赛季的 PreRaidRank 配置（含排名名与奖励组ID）。
 * @param rewards Reward 奖励表。
 * @returns 替换区间；无需改动时返回 null。
 */
function augmentPreRaidRankRewardVersions(
    sourceFile: ts.SourceFile,
    season: number,
    config: PreRaidRankRow,
    rewards: Record<string, RewardRow>
): { start: number; end: number; text: string } | null {
    const initializer = findVariableInitializerNode(sourceFile, "PreRaidRankRewardVersions")
    if (!ts.isObjectLiteralExpression(initializer)) {
        throw new Error("PreRaidRankRewardVersions 的初始化表达式必须是对象字面量")
    }

    // 版本表中已存在该赛季则跳过
    for (const property of initializer.properties) {
        if (!ts.isPropertyAssignment(property)) {
            continue
        }
        const existing = Number(property.name.getText(sourceFile).replace(/"/g, ""))
        if (existing === season) {
            return null
        }
    }

    // 从奖励表查询各排名的奖励组内容（称号框ID + 资源数量），构建 createPreRaidRankReward 调用
    const seasonTail = season % 100
    const titleSuffix = seasonTail === 1 ? "" : `·${seasonTail}`
    const calls = config.RankReward.map((rewardId, index) => {
        const reward = rewards[String(rewardId)]
        if (!reward) {
            throw new Error(`PreRaidRank 奖励组 ${rewardId} 不在 Reward 表中`)
        }
        const titleId = extractFirstTitleFrameId(reward)
        const rankName = config.RankName[index] ?? "?"
        const titleName = `${rankName}级狩月人${titleSuffix}`
        const coinCount = extractResourceCount(reward, 220)
        const moduleCount = extractResourceCount(reward, 201)
        const weaponModuleCount = extractResourceCount(reward, 202)
        return `        createPreRaidRankReward(${rewardId}, ${titleId}, ${JSON.stringify(titleName)}, ${coinCount}, ${moduleCount}, ${weaponModuleCount})`
    })

    // 生成当前赛季条目，插入到对象字面量闭合括号之前
    const block = `    ${season}: [\n${calls.join(",\n")}\n    ],`
    const end = initializer.getEnd()
    return { start: end - 1, end: end - 1, text: `\n${block}` }
}

/**
 * 从奖励组中取第一个称号框ID。
 * @param reward 奖励组行。
 * @returns 称号框ID。
 */
function extractFirstTitleFrameId(reward: RewardRow): number {
    const index = reward.Type.indexOf("TitleFrame")
    if (index < 0) {
        throw new Error(`奖励组 ${reward.RewardId} 中找不到 TitleFrame`)
    }
    return reward.Id[index]
}

/**
 * 从奖励组中取指定资源的数量。
 * @param reward 奖励组行。
 * @param resourceId 资源ID。
 * @returns 资源数量。
 */
function extractResourceCount(reward: RewardRow, resourceId: number): number {
    const index = reward.Id.indexOf(resourceId)
    if (index < 0) {
        throw new Error(`奖励组 ${reward.RewardId} 中找不到资源 ${resourceId}`)
    }
    return reward.Count[index]?.[0] ?? 0
}

/**
 * 将单个目标文件中的多个数组替换应用到文本上。
 */
function applyReplacements(fileText: string, replacements: Array<{ start: number; end: number; text: string }>): string {
    let result = fileText
    for (const replacement of replacements.sort((a, b) => b.start - a.start)) {
        result = `${result.slice(0, replacement.start)}${replacement.text}${result.slice(replacement.end)}`
    }
    return result
}

type AbyssSeasonRow = {
    AbyssEndTime: number
    AbyssId: number
    AbyssLevelId: number[]
    AbyssSeasonId: number
    AbyssStartTime: number
    AbyssType: number
}

/**
 * 收集映射会写入的变量名。
 *
 * 每个映射至少写一个变量；带 language-series targetVars 的映射会写多个语言变量。
 * @param mapping 数据映射。
 * @returns 变量名列表（去重）。
 */
function collectMappingVars(mapping: Mapping): string[] {
    const names = [mapping.targetVar, ...Object.values(mapping.targetVars ?? {})]
    return [...new Set(names)]
}

/**
 * 读取函数源的目标文件；文件尚不存在时按映射声明的变量生成空骨架。
 *
 * 函数源第一次运行时目标 data 文件还不存在（如 translations.data.ts），
 * 先落一份空对象字面量让后续的 AST 定位与语义 diff 逻辑可以直接复用。
 * @param filePath 目标文件绝对路径。
 * @param skeletonVars 骨架需要声明的变量名。
 * @returns 目标文件内容。
 */
async function readOrCreateSkeleton(filePath: string, skeletonVars: string[]): Promise<string> {
    try {
        return await readFile(filePath, "utf-8")
    } catch {
        const header = "// 该文件由 tools/import-i18n-data.ts 生成，请勿手工编辑。\n\n"
        const body = skeletonVars.map(name => `export const ${name}: Record<string, string> = {}`).join("\n\n")
        const skeleton = `${header}${body}\n`
        await writeFile(filePath, skeleton, "utf-8")
        return skeleton
    }
}

/**
 * 不交给 Biome 处理的生成文件（相对仓库根目录）。
 *
 * 它们是纯机器生成的字面量，格式已由 formatTsValue 固定；体量也远超 Biome 的
 * maxSize，传进去只会让 biome 报「paths were provided but ignored」而非零退出。
 */
const BIOME_SKIPPED_FILES = new Set(["packages/data/d/translations.data.ts", "packages/data/d/quest.data.ts"])

/**
 * 仅对本次实际写入的文件执行 Biome 格式化，避免全仓库扫描。
 * @param files 本次变更文件的相对路径列表。
 * @returns Biome 非零退出时抛出错误。
 */
async function formatWithBiome(files: string[]): Promise<void> {
    const targets = files.filter(file => !BIOME_SKIPPED_FILES.has(file.replaceAll("\\", "/")))
    if (targets.length === 0) {
        return
    }
    // 通过 process.execPath（即当前 bun 可执行文件）调用 `bun x biome`，规避 Windows 下 .cmd 垫片问题
    const proc = Bun.spawn([process.execPath, "x", "biome", "check", "--write", "--linter-enabled=false", ...targets], {
        stdout: "inherit",
        stderr: "inherit",
        stdin: "inherit",
    })
    const exitCode = await proc.exited
    if (exitCode !== 0) {
        throw new Error(`Biome 格式化失败，退出码 ${exitCode}`)
    }
}

/**
 * 执行导入。
 */
async function main() {
    const fileTypes = parseFileTypes()
    // 属性名 / attrDesc 落进 public/i18n，跟随数据导入一起更新；-f 时用 "attr" 单独指定，
    // 不带 -f 的全量导入自动包含。
    const shouldImportAttrs = fileTypes === null || fileTypes.has("attr")
    if (CLI_VERSION !== undefined) {
        await runUpstreamOut(CLI_VERSION)
        if (process.env.DNA_UPSTREAM_I18N) {
            console.warn(
                `[warn] -v 已重出上游 final/i18n，但 DNA_UPSTREAM_I18N 覆盖了读取目录（${SOURCE_ROOT}），请确认该目录也是 ${CLI_VERSION} 版本的产物`
            )
        } else {
            console.log(`[i18n] 多语言数据集：${SOURCE_ROOT}`)
        }
    }
    const grouped = new Map<string, Mapping[]>()
    for (const mapping of MAPPINGS) {
        if (typeof mapping.source === "function" || !shouldProcessMapping(mapping, fileTypes)) {
            continue
        }
        const list = grouped.get(mapping.targetStem) ?? []
        list.push(mapping)
        grouped.set(mapping.targetStem, list)
    }

    const updatedFiles: string[] = []
    // 因数据无变化而跳过的变量数量
    let skippedCount = 0

    for (const [targetStem, mappings] of grouped) {
        for (const locale of LOCALES) {
            const targetFile = locale === "cn" ? `${targetStem}.data.ts` : `${targetStem}.${locale}.data.ts`
            const filePath = path.join(TARGET_DIR, targetFile)
            let originalText: string
            try {
                originalText = await readFile(filePath, "utf-8")
            } catch {
                continue
            }

            const sourceFile = ts.createSourceFile(filePath, originalText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
            const replacements: Array<{ start: number; end: number; text: string }> = []

            for (const mapping of mappings) {
                const supportedLocales = mapping.locales ?? ["cn"]
                if (!supportedLocales.includes(locale)) {
                    continue
                }

                const sourcePath = path.join(SOURCE_ROOT, locale, `${mapping.source}.json`)
                const jsonText = await readFile(sourcePath, "utf-8")
                const sourceValue = JSON.parse(jsonText)
                const parsed = mapping.postProcess?.(sourceValue) ?? sourceValue
                const targetVar = mapping.targetVars?.[locale] ?? mapping.targetVar
                const node = findReplacementNode(sourceFile, targetVar)
                // 语义 diff：文件现有值与导出数据一致时跳过
                if (deepEqual(readLiteralOrThrow(node, filePath, targetVar), parsed)) {
                    skippedCount++
                    continue
                }
                replacements.push({
                    start: node.getStart(sourceFile),
                    end: node.getEnd(),
                    text: formatTsValue(parsed, 0),
                })
            }

            if (replacements.length === 0) {
                continue
            }

            const nextText = applyReplacements(originalText, replacements)
            if (nextText !== originalText) {
                await writeFile(filePath, nextText, "utf-8")
                updatedFiles.push(path.relative(process.cwd(), filePath))
            }
        }
    }

    for (const mapping of MAPPINGS) {
        if (typeof mapping.source !== "function" || !shouldProcessMapping(mapping, fileTypes)) {
            continue
        }

        const targetFile = path.join(TARGET_DIR, `${mapping.targetStem}.data.ts`)
        // 函数源的目标文件可能是新引入的（如 translations.data.ts），缺失时先落一份空骨架，
        // 让后续的 AST 定位与语义 diff 逻辑可以原样复用。
        const originalText = await readOrCreateSkeleton(targetFile, collectMappingVars(mapping))
        const sourceFile = ts.createSourceFile(targetFile, originalText, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)
        const context: MappingContext = { targetFile, originalText, sourceFile }
        const generatedReplacements = await mapping.source(context)
        const replacements: Array<{ start: number; end: number; text: string }> = []
        for (const replacement of generatedReplacements) {
            // 额外文本改写（如按当前赛季从奖励表补齐 PreRaidRankRewardVersions）
            if (replacement.augment) {
                const span = replacement.augment()
                if (span) {
                    replacements.push(span)
                }
            }
            const node = findVariableInitializerNode(sourceFile, replacement.targetVar)
            // 语义 diff：文件现有值与导出数据一致时跳过
            if (deepEqual(readLiteralOrThrow(node, targetFile, replacement.targetVar), replacement.value)) {
                skippedCount++
                continue
            }
            replacements.push({
                start: node.getStart(sourceFile),
                end: node.getEnd(),
                text: formatTsValue(replacement.value, 0),
            })
        }

        if (replacements.length === 0) {
            continue
        }

        const nextText = applyReplacements(originalText, replacements)
        if (nextText !== originalText) {
            await writeFile(targetFile, nextText, "utf-8")
            updatedFiles.push(path.relative(process.cwd(), targetFile))
        }
    }

    console.log(`已更新 ${updatedFiles.length} 个文件`)
    if (skippedCount > 0) {
        console.log(`已跳过 ${skippedCount} 个无变化的变量（未落盘）`)
    }
    for (const file of updatedFiles) {
        console.log(`- ${file}`)
    }

    if (shouldImportAttrs) {
        const attrResult = await importAttrI18n()
        updatedFiles.push(...attrResult.changedFiles)
        console.log(`[i18n][attr] 已更新 ${attrResult.changedFiles.length} 个翻译文件（写入属性名 ${attrResult.writtenNameCount} 条）`)
        for (const file of attrResult.changedFiles) {
            console.log(`- ${file}`)
        }
    }

    await formatWithBiome(updatedFiles)

    if (SKIPPED_SOURCES.length > 0) {
        console.log(`已跳过未对应到现有 data 文件的源表：${SKIPPED_SOURCES.join(", ")}`)
    }
}

// 直接执行时才跑导入；被测试 import 时只取纯函数，不触发导入。
if (import.meta.main) {
    main().catch(error => {
        console.error(error)
        process.exit(1)
    })
}
