import { groupBy } from "lodash-es"
import { type ASTNode, parseAST } from "./ast"
import { ATTR_LIMITS, CAPPED_SKILL_ATTRS } from "./attr-limits"
import { OWNER_NAMESPACE } from "./buffNamespaces"
import { isSameBuffSource } from "./buffSource"
import type { CharBuildSettingsInput } from "./CharBuildHelper"
import { type CharSkillLevels, normalizeCharSkillLevels, resolveCharSkillLevel } from "./charSettings"
import {
    calculateCritExpectedMult,
    calculateCritRateMult,
    calculateDamageReductionMultiplier,
    calculateDefenceCoef,
    calculateLevelReduceRate,
    splitShieldDamage,
} from "./damage-truth"
import type { AbstractMod, Buff, BuffSource, DmgType, HpType, Skill, SkillReplacement, WeaponSkill } from "./data-types"
import {
    ADDITIONAL_DAMAGE_ELEMENT_KEYS,
    ADDITIONAL_DAMAGE_KEYS,
    additionalDamageDotElementCount,
    CHASE_TYPE_COUNT_KEY,
    countAdditionalDamageTypes,
    finalizeAdditionalDamagePanel,
    foldChaseKeyForChar,
    LEGACY_ADDITIONAL_DAMAGE_KEY,
} from "./leveled/additionalDamage"
import { LeveledBuff } from "./leveled/LeveledBuff"
import type { LeveledChar } from "./leveled/LeveledChar"
import type { CharBuildInvSnapshot } from "./leveled/LeveledHelpers"
import { LeveledMod, type LeveledModWithCount } from "./leveled/LeveledMod"
import { type DynamicMonster, LeveledMonster } from "./leveled/LeveledMonster"
import { applySkillReplacement, type BuffFieldConditional, LeveledSkill } from "./leveled/LeveledSkill"
import { LeveledSkillWeapon } from "./leveled/LeveledSkillWeapon"
import { LeveledWeapon } from "./leveled/LeveledWeapon"
import { isMultiplicativeAttr } from "./leveled/minusAttr"
import { resolveEffectiveSkillLevels, SKILL_LEVEL_ATTR_KEYS } from "./skillLevels"
import type { TeamResolver, TeamRole } from "./teamResolver"
import type { RawTimelineData } from "./timeline-data"
import type { TranscendTeamSideContext } from "./transcend"
import { isTranscendBuildEnabled } from "./transcendSettings"

// 本地实现base36Pad函数，避免依赖浏览器API
function base36Pad(num: number): string {
    const base36 = num.toString(36).toUpperCase()
    return base36.padStart(4, "0")
}

/** 已告警的 MOD / 词条同源冲突：同一技能只告警一次，避免 getter 热路径刷屏 */
const warnedSkillReplacementConflicts = new Set<number>()

/**
 * 记录一次 MOD 与升华词条替换同一技能时的冲突告警（MOD 优先）。
 * @param sourceSkillId 冲突的源技能 id
 */
export function warnSkillReplacementConflict(sourceSkillId: number): void {
    if (warnedSkillReplacementConflicts.has(sourceSkillId)) return
    warnedSkillReplacementConflicts.add(sourceSkillId)
    console.warn(`[升华] 技能 ${sourceSkillId} 同时被 MOD 与升华词条替换，按 MOD 优先`)
}

/** 清空冲突告警去重缓存（测试用） */
export function resetSkillReplacementWarnings(): void {
    warnedSkillReplacementConflicts.clear()
}

/** 六元素弱点键：与敌人抗性同区加算，正值 = 受到该元素伤害提高，负值 = 受到该元素伤害降低 */
export const ELEMENT_WEAKNESS_KEYS = ["火", "水", "雷", "风", "光", "暗"].map(element => `${element}属性弱点`) as [
    "火属性弱点",
    "水属性弱点",
    "雷属性弱点",
    "风属性弱点",
    "光属性弱点",
    "暗属性弱点",
]

/** 全属性弱点键：只作用于六元素分量，不含物理 */
export const ALL_ELEMENT_WEAKNESS_KEY = "全属性弱点"

export interface CharAttr {
    // 基础属性
    攻击: number
    生命: number
    护盾: number
    防御: number
    神智: number
    // 其他属性
    技能威力: number
    技能耐久: number
    技能效益: number
    技能范围: number
    昂扬: number
    背水: number
    增伤: number
    /** 元素专属伤害率（`<Element>DamageRate`）：只取角色元素对应的那一项，区内自身累加、独立乘区作用于元素结算分量 */
    火属性增伤?: number
    水属性增伤?: number
    雷属性增伤?: number
    风属性增伤?: number
    光属性增伤?: number
    暗属性增伤?: number
    /** 元素弱点：正值 = 受到该元素伤害提高（弱点），负值 = 降低（抗性）；与敌人抗性同区加算 */
    火属性弱点?: number
    水属性弱点?: number
    雷属性弱点?: number
    风属性弱点?: number
    光属性弱点?: number
    暗属性弱点?: number
    /** 全属性弱点：对六元素分量生效，不含物理 */
    全属性弱点?: number
    /** 物理子类专属伤害率：区内自身累加、独立乘区，只作用于对应类型的物理结算分量 */
    切割增伤?: number
    贯穿增伤?: number
    震荡增伤?: number
    灾厄增伤?: number
    属性攻击: number
    武器伤害: number
    技能伤害: number
    /** 技能追伤 0开始：作用于技能伤害的独立乘区，效果与武器的追加伤害类似 */
    技能追伤: number
    独立增伤: number
    /** 技能独立增伤 0开始：只作用于技能伤害池的独立乘区（武器伤害池不吃） */
    技能独立增伤: number
    属性穿透: number
    /** 赛季增伤（0 起始，赛季专属伤害率分区 S0DamageRate）：自身累加，伤害结算时作为独立乘区 */
    赛季增伤?: number
    无视防御: number
    技能无视防御: number
    技能速度: number
    失衡易伤: number
    /** 阵营增伤（0 开始）：泛化 `歧视`（旧口径兜底）+ 具体阵营口径；伤害结算时按敌方阵营取对应项 */
    歧视?: number
    秽兽增伤?: number
    军团增伤?: number
    神弃者增伤?: number
    神使增伤?: number
    华胥增伤?: number
    技能倍率加数: number
    技能倍率乘数: number
    技能倍率赋值: number
    召唤物属性继承比例: number
    /** 召唤物攻击速度/召唤物范围（角色属性，0起始增量）：= 角色直接加成（BUFF/角色MOD等）*/
    召唤物攻击速度: number
    召唤物范围: number
    召唤物伤害: number
    召唤物独立增伤: number
    减伤: number
    有效生命: number
    /** 转xx 系列属性：转物理类型（切割/贯穿/震荡/灾厄）按对应类型触发规则结算；
     * 转属克/转属逆 把物理+元素按比例转为属克/属逆元素，并按翻转抗性结算敌人抗性（总比例钳制到 100% 内） */
    转切割?: number
    转贯穿?: number
    转震荡?: number
    转灾厄?: number
    转充盈?: number
    转属克?: number
    转属逆?: number
    /** 充盈威力（角色属性，1 起始总倍率）：基础 1 + 角色 MOD 加成 + Σ 各武器触发率溢出 100% 的部分 × 该武器充盈转化（由 calculateWeaponAttributes 汇总） */
    充盈威力: number
    /** 技能触发（角色属性，0 起始）：技能伤害 DOT 的触发值，由 MOD 词条提供（如 充盈·巧力） */
    技能触发: number
    /**
     * 魔灵CD（角色属性，单位秒）：所选魔灵支援技能（魔灵主动技）的实际冷却。
     * = 魔灵主动技原始冷却 × (1 - 魔灵CD缩减)；未选择魔灵时为 0。
     */
    魔灵CD: number
    /**
     * 魔灵CD缩减（角色属性，0 起始的比例）：魔灵支援技能的冷却缩减，来源为魔灵潜质（如 敏锐 r5 → 24%）。
     */
    魔灵CD缩减: number
    /**
     * 神智回复（角色属性，每 3 秒回复总量）：神智自然回复（2 + floor(最大神智 / 200)）
     * + BUFF / MOD 的持续性额外回复（如 全盛·安神、扶疏E）。
     * 一次性回复（魔灵主动等）改记单次神智回复，不计入本属性。
     */
    神智回复: number
    /**
     * 技能等级加成（标准属性）：`E/Q/P技能等级` 与其它属性一样从 BUFF / MOD / 装备派生 BUFF 汇总（`+N`，可为负）。
     * 最终有效等级由 `ensureSkillLevels()` 从基础等级 + 三键聚合值二次解析，二者不重复相加。
     */
    E技能等级?: number
    Q技能等级?: number
    P技能等级?: number
}

export interface WeaponAttr {
    /** 攻击 基于武器基础值 */
    攻击: number
    /** 暴击率 基于武器基础值 */
    暴击: number
    /** 暴击伤害 基于武器基础值 */
    暴伤: number
    /** 触发率 基于武器基础值 */
    触发: number
    /** 攻击速度 1开始 */
    攻速: number
    /** 多重射击倍率 1开始 */
    多重: number
    /** 增伤 0开始 */
    增伤: number
    /** 装填时间 基于武器基础值 */
    装填: number
    /** 弹匣容量 基于武器基础值 */
    弹匣: number
    /** 最大弹药 基于武器基础值 */
    弹药: number
    /** 独立增伤 0开始 */
    独立增伤: number
    /** 元素追伤分量（0 起始）：武器面板口径，武器伤害池的追伤因子由 Σ 追伤分量产生 */
    火属性追伤?: number
    水属性追伤?: number
    雷属性追伤?: number
    风属性追伤?: number
    光属性追伤?: number
    暗属性追伤?: number
    /** 自属性追伤：输入侧别名，构筑求值时按角色自身元素折叠进对应元素分量；
     * 面板输出不携带该键（仅动态 code 执行期间作为写入种子存在） */
    自属性追伤?: number
    /** 追加伤害（只读聚合 = Σ 七分量）：供展示 / 表达式读取，不得作为属性输入 */
    追加伤害: number
    /** 追伤种类（只读内部计数 = 非零六元素分量种数）：供表达式读取，不得作为属性输入 */
    追伤种类: number
    /** 武器倍率 0开始 */
    武器倍率: number
    /** 充盈转化（武器属性）：触发率溢出 100% 的部分按该比例转化为角色充盈威力，1 开始 */
    充盈转化: number
    /** 召唤物攻击速度转化（武器属性）：近战武器攻速按该比例转化为角色召唤物攻击速度，0 开始 */
    召唤物攻击速度转化: number
    /** 召唤物范围转化（武器属性）：角色技能范围按该比例转化为召唤物范围，0 开始 */
    召唤物范围转化: number
    /** 阵营增伤（武器面板，0 开始）：该武器槽 MOD 的阵营增伤，伤害结算时与角色侧叠加 */
    歧视: number
    秽兽增伤: number
    军团增伤: number
    神弃者增伤: number
    神使增伤: number
    华胥增伤: number
}

/** DOT 来源类型 */
export type DotSourceType = "skill" | "melee" | "ranged" | "skillweapon"

/** DOT 频率设置：每种来源每秒造成伤害的次数（0 表示不触发） */
export interface DotFrequencySettings {
    /** 技能DOT每秒次数 */
    skill: number
    /** 近战武器DOT每秒次数 */
    melee: number
    /** 远程武器DOT每秒次数 */
    ranged: number
    /** 同律武器DOT每秒次数 */
    skillweapon: number
    /** 手动设置存在自属性追加伤害（仅允许设置为有；未设置时按属性与来源自动判定） */
    forceOwnAdditionalDamage?: boolean
}

/** DOT 频率设置的默认值（全部关闭） */
export const defaultDotFrequencySettings: DotFrequencySettings = {
    skill: 0,
    melee: 0,
    ranged: 0,
    skillweapon: 0,
    forceOwnAdditionalDamage: false,
}

/** 单个 DOT 来源的配置与频率分解 */
export interface DotSourceConfig {
    /** 来源类型 */
    type: DotSourceType
    /** 展示名称（武器来源为武器名称） */
    label: string
    /** 触发值：技能读取 技能触发 字段；武器读取 min(武器触发, 1) */
    trigger: number
    /** 触发为 0 时隐藏滑块（防止除零） */
    hidden: boolean
    /** 上限 = 1/(0.4×触发) */
    cap: number
    /** 用户输入频率（每秒次数，可高于计算上限） */
    freq: number
    /** 其余属性元素种数（仅武器来源；技能来源固定 0 且不参与其余属性） */
    otherElementCount: number
    /** 本属性追加伤害是否大于 0（满足翻倍条件时频率翻倍） */
    hasAdditionalDamage: boolean
    /** 频率是否翻倍 */
    doubled: boolean
    /** 翻倍并钳制到上限后的有效频率 */
    effectiveFreq: number
    /** 角色自身属性 DOT 频率贡献（共享上限内，技能→近战→远程 依次填充） */
    ownFreq: number
    /** 其余属性 DOT 频率贡献（武器有效频率 × 元素种数） */
    otherFreq: number
    /** 该来源结算用的武器攻击（技能来源为 0；武器来源为对应武器的最终攻击） */
    weaponAttack: number
}

/** DOT 频率计算结果 */
export interface DotFrequencyResult {
    /** 角色自身属性 DOT 共享上限（各来源上限最大值；全部隐藏时为 0） */
    cap: number
    /** 角色自身属性 DOT 频率 */
    ownFreq: number
    /** 其余属性 DOT 频率总和 */
    otherFreq: number
    /** 总频率 = 角色自身属性 + 其余属性 */
    totalFreq: number
    /** 各来源分解 */
    sources: DotSourceConfig[]
}

// 武器攻击细分类型 → 字段 tag 映射：伤害字段 tag 由数据侧标注（如 ["近战","武器","蓄力攻击"]），
// 按 tag 判断攻击类型比按字段名解析更精确；「普通攻击」为「普攻」的别名。
const weaponAttackTypeTagMap = [
    { prefix: "普攻", tagNames: ["普攻", "普通攻击"] },
    { prefix: "蓄力", tagNames: ["蓄力攻击"] },
    { prefix: "下落", tagNames: ["下落攻击"] },
    { prefix: "滑行", tagNames: ["滑行攻击"] },
] as const

const weaponDamageFieldBaseMap = {
    "[近战]": "近战",
    "[远程]": "远程",
    "[同律]": "同律",
} as const

/**
 * 条件BUFF判定：带 `技能`（字段名限定）或 `tag`（字段标签限定，如 ["充盈"]）的 BUFF
 * 只对命中条件的字段生效，不参与全局属性汇总。
 */
function isFieldConditionalBuff(buff: Buff): boolean {
    return typeof buff.技能 === "string" || (Array.isArray(buff.tag) && buff.tag.length > 0)
}

/**
 * 取 BUFF 的字段标签限定（字符串数组），无限定或限定为空时返回 undefined。
 */
function getBuffFieldTags(buff: Buff): string[] | undefined {
    const tag = Array.isArray(buff.tag) ? buff.tag.filter((t): t is string => typeof t === "string") : []
    return tag.length ? tag : undefined
}

/**
 * 属性上限：按 `ATTR_LIMITS` 表在属性刷新（attr 表达式）与动态 code 生效前统一钳制。
 *
 * 现有表达式语义按面板口径（上限内）求值；转化类词条需要未截断合计时读取 `原技能范围` 等标识符。
 * @param attrs 待钳制的角色属性（原地修改）
 */
function applyAttributeCaps(attrs: CharAttr) {
    for (const key of CAPPED_SKILL_ATTRS) {
        const value = attrs[key]
        if (typeof value === "number") attrs[key] = Math.min(value, ATTR_LIMITS[key])
    }
}

const weaponAttributeBaseMap = {
    攻击: "基础攻击",
    暴击: "基础暴击",
    暴伤: "基础暴伤",
    触发: "基础触发",
    攻速: "射速",
    装填: "基础装填",
    弹匣: "基础弹匣",
    弹药: "基础弹药",
} as const

const characterBonusAttributes = [
    "攻击",
    "固定攻击",
    "固定生命",
    "生命",
    "护盾",
    "防御",
    "神智",
    "属性攻击",
    "技能威力",
    "技能耐久",
    "技能效益",
    "技能范围",
    "昂扬",
    "背水",
    "增伤",
    "火属性增伤",
    "水属性增伤",
    "雷属性增伤",
    "风属性增伤",
    "光属性增伤",
    "暗属性增伤",
    "火属性弱点",
    "水属性弱点",
    "雷属性弱点",
    "风属性弱点",
    "光属性弱点",
    "暗属性弱点",
    "全属性弱点",
    "切割增伤",
    "贯穿增伤",
    "震荡增伤",
    "灾厄增伤",
    "武器伤害",
    "技能伤害",
    "技能追伤",
    "技能速度",
    "属性穿透",
    "赛季增伤",
    "失衡易伤",
    "歧视",
    "秽兽增伤",
    "军团增伤",
    "神弃者增伤",
    "神使增伤",
    "华胥增伤",
    "技能倍率加数",
    "召唤物属性继承比例",
    "召唤物攻击速度",
    "召唤物范围",
    "召唤物伤害",
    "召唤物独立增伤",
    "技能倍率赋值",
    "转切割",
    "转贯穿",
    "转震荡",
    "转灾厄",
    "转充盈",
    "转属克",
    "转属逆",
    "充盈威力",
    "技能触发",
    "魔灵CD缩减",
    "神智回复",
    "E技能等级",
    "Q技能等级",
    "P技能等级",
] as const

const characterBonusIndex = Object.fromEntries(characterBonusAttributes.map((attribute, index) => [attribute, index])) as Record<
    (typeof characterBonusAttributes)[number],
    number
>

/** 转物理类型关键词：把物理+元素按比例转为对应物理子类（切割/贯穿/震荡/灾厄），按对应物理类型的触发/抗性规则结算 */
const physicalConvertKeywords = ["转切割", "转贯穿", "转震荡", "转灾厄"] as const

/** 阵营增伤口径：泛化 `歧视`（旧口径兜底）+ 具体阵营（mod.data 已从 `歧视` 迁移至此） */
const factionBonusKeys = ["歧视", "秽兽增伤", "军团增伤", "神弃者增伤", "神使增伤", "华胥增伤"] as const

/** 敌方生命类型 → 触发系数（社区口径，待 Layer 真值确认）；战姿只影响削韧，不影响伤害 */
export const HP_TYPE_COEFFICIENTS: Record<keyof typeof HpType, number> = {
    生命: 0.5,
    护盾: 1,
    战姿: 0,
}

/** 敌方生命类型 → 匹配的伤害类型（供伤害页等展示口径复用） */
export const HP_TYPE_DAMAGE: Record<keyof typeof HpType, keyof typeof DmgType> = {
    生命: "贯穿",
    护盾: "切割",
    战姿: "震荡",
}

/** 敌方阵营（monster.f，见 game-const Faction）→ 阵营增伤属性键 */
export function factionBonusKeyForEnemy(faction?: number): string | undefined {
    switch (faction) {
        case 1:
            return "秽兽增伤"
        case 2:
            return "军团增伤"
        case 3:
            return "神弃者增伤"
        case 4:
            return "神使增伤"
        case 5:
            return "华胥增伤"
        default:
            return undefined
    }
}

/** 是否阵营增伤属性（含泛化兜底）：武器作用域下不吃共享池（与 攻击/增伤 同口径，避免 BUFF 重复计入） */
function isFactionBonusAttribute(attribute: string): boolean {
    return (factionBonusKeys as readonly string[]).includes(attribute)
}

/**
 * 角色加成属性中按平值折叠进基础属性的映射（临时属性专用）：
 * 固定攻击/固定生命 不直接存在于 CharAttr，而是在 calculateAttributes 中平值加算进 攻击/生命；
 * 作为字段临时属性时按映射后的基础属性平值加算，语义与角色全局加成一致（如 伤害{固定攻击:1} 表示该字段多算 1 点固定攻击）。
 */
const temporaryFlatAttributeMap: Record<string, keyof CharAttr> = {
    固定攻击: "攻击",
    固定生命: "生命",
}

/** 武器 / 角色命名空间的固定别名：`bindAstSkillContexts` 白名单与求值回落共用 */
const WEAPON_NAMESPACE_ALIASES = new Set(["角色", "char", "character", "近战", "远程", "同律", "melee", "ranged", "skillweapon"])

/** 依赖当前角色面板的括号伪字段：协战命名空间下不可读（一律 0） */
const MAIN_PANEL_PSEUDO_FIELDS = new Set(["[攻击]", "[防御]", "[生命]", "[近战]", "[远程]", "[同律]"])

/** 魔之楔极性类型（趋向） */
type PolarityType = "A" | "D" | "V" | "O"
/** 极性遍历顺序（用于极化方案的确定性） */
const POLARITY_TYPES: PolarityType[] = ["V", "D", "A", "O"]

/**
 * 属性前缀 → 装备槽位作用域的缓存。
 * `getAttributePrefixScope` 是纯字符串函数，输入集合有限（属性名与槽位前缀），
 * 且属性汇总会以同一批属性名反复调用，故跨构筑共享缓存。
 */
const attributePrefixScopeCache = new Map<string, string>()

/**
 * 武器面板来源。
 * `ordinary` 为普通近战/远程武器面板（读取 `普通近战/普通远程*` 前缀的面板）；
 * `skill` 为非继承型同律武器面板（不读取 `普通*`）。
 * 继承型同律武器（剑非剑/圆舞/疑星落）的面板直接取被继承武器的普通面板，
 * 与普通面板数值逐项一致，归属 `ordinary`。
 */
type WeaponPanelSource = "ordinary" | "skill"

/**
 * 一次 AST 求值所需的派生数据。
 *
 * `evaluateAST` 每次调用都要汇总全部武器面板、技能字段与自定义变量表；
 * 自定义变量会递归回 `evaluateAST`，若每次都重建会带来成倍的重复汇总
 * （真实构筑下单次 `calculate()` 有 7 次求值，其中 6 次是嵌套求值）。
 * 因此把这份派生数据抽成上下文，由根调用构造一次、嵌套调用共享。
 */
interface AstEvalContext {
    /** 本次求值使用的角色 + 武器属性 */
    attrs: ReturnType<CharBuild["calculateWeaponAttributes"]>
    /** 武器面板键（含中英文别名与武器技能名）到武器实例 */
    weaponsMap: ReturnType<CharBuild["getAllWeaponsByBase"]>
    /** 武器面板键到武器属性 */
    weaponAttrs: ReturnType<CharBuild["getAllWeaponSkillsAttrs"]>
    /** 当前选中的武器（用于判断面板是否已被动态属性覆盖） */
    selectedWeapon: CharBuild["selectedWeapon"]
    /** 远程武器多重射击（1 开始）：供技能字段 影响:"多重" 读取，无远程武器时为 1 */
    rangedMulti: number
    /** 技能名（含 E/Q/P 与大小写别名）到结算后字段列表 */
    skillAttrs: Map<string, ReturnType<LeveledSkill["getFieldsWithAttr"]>>
    /** 合法的自定义变量：变量名 → 表达式 */
    customVariableExpressions: Map<string, string>
    /** 合法的自定义函数定义：函数名 → 形参与函数体 */
    customFunctionDefinitions: Map<string, { params: string[]; expression: string }>
    /** 自定义函数体的 AST 缓存 */
    functionBodyAstCache: Map<string, ASTNode>
}

/**
 * 作用域属性汇总表：把构筑里全部「来源 → 属性值」一次性展开。
 *
 * 建表按来源遍历（来源数固定为 MOD + BUFF + 武器的数量），此后任意属性查询都只是按作用域取 Map，
 * 与查询次数无关。各字段只承载来源自身提供的数值，不含作用域条件——条件仍在查询时判定。
 */
interface BonusSourceTable {
    /** 角色自身加成（char.加成） */
    char: Map<string, number>
    /** 近战 / 远程武器面板自身加成 */
    melee: Map<string, number>
    ranged: Map<string, number>
    /** 角色槽 MOD 的词条加成（attrType === "角色"，含 aura/temp） */
    modsChar: Map<string, number>
    /** 各槽位 MOD 的词条加成，键为 MOD 类型（角色/近战/远程/同律近战/同律远程） */
    modsByScope: Map<string, Map<string, number>>
    /** 全部 MOD 的词条加成（不分槽位，供作用域为空的查询使用） */
    modsAll: Map<string, number>
    /** 全部 MOD 的效果层属性（buffProps，按 BUFF 口径，不受槽位限制） */
    modsBuffProps: Map<string, number>
    /** 全部 BUFF 的属性 */
    buffs: Map<string, number>
    /** 武器效果层属性（近战 + 远程武器的 buffProps） */
    weaponBuffProps: Map<string, number>
    /** MOD 侧乘法聚合缓存：作用域 → 属性 → Π(1+v)（惰性，仅「独立增伤」系列使用） */
    modsMul: Map<string, Map<string, number>>
    /** BUFF 侧乘法聚合缓存：属性 → Π(1+v)（惰性） */
    buffsMul: Map<string, number>
}

export class CharBuildTimeline {
    totalTime: number = 0
    hp: [number, number][] = []
    constructor(
        public name: string,
        public items: CharBuildTimelineItem[],
        hp?: [number, number][]
    ) {
        this.items.forEach(item => {
            const endTime = item.time + item.duration
            this.totalTime = Math.max(this.totalTime, endTime)
        })
        this.hp = hp || []
    }
    static fromRaw(raw: RawTimelineData) {
        return new CharBuildTimeline(
            raw.name,
            raw.items.map(item => ({
                track: item.i,
                name: item.n,
                time: item.t,
                duration: item.d,
                lv: item.l,
            })),
            raw.hp
        )
    }
}

export interface CharBuildTimelineItem {
    track: number
    name: string
    time: number // 单位秒
    duration: number // 单位秒
    lv?: number // 如果是BUFF则有此项
    buff?: LeveledBuff
}

export interface CharBuildOptions {
    char: LeveledChar
    imbalance?: boolean
    hpPercent: number
    resonanceGain: number
    auraMod?: LeveledMod
    // mods?: LeveledMod[]
    charMods?: (LeveledMod | null)[]
    meleeMods?: (LeveledMod | null)[]
    rangedMods?: (LeveledMod | null)[]
    skillMods?: (LeveledMod | null)[]
    buffs?: LeveledBuff[]
    melee: LeveledWeapon
    ranged: LeveledWeapon
    baseName: string
    enemy?: LeveledMonster
    enemyId?: number
    enemyLevel?: number
    enemyResistance?: number
    targetFunction?: string
    customVariables?: [string, string][]
    customBuff?: [string, number][]
    /**
     * 基础技能等级 `[E, Q, 被动]`：兼容老格式单个数字（视为三项相同）。
     * 最终等级 = `clamp(round(base + Σ 三键属性), 1..30)`，由 `ensureSkillLevels()` 二次解析。
     */
    skillLevel?: number | CharSkillLevels | readonly number[]
    timeline?: CharBuildTimeline
    timelineDPS?: boolean
    teamWeapons?: (number | string)[]
    teamWeaponCategories?: string[]
    /** 额外精通武器类型（如 "长柄"），未解锁时为空字符串 */
    extraMastery?: string
    /** DOT 频率设置（每种来源每秒造成伤害的次数） */
    dotSettings?: Partial<DotFrequencySettings>
    /** 所选魔灵主动技的原始冷却（秒，未选魔灵为 0）：用于折算角色属性「魔灵CD」 */
    petBaseCd?: number
    /** 生成该构筑的原始配置：worker 的 wasm 收益路径据此复现构筑，缺失时回退 TS 快照 */
    settings?: CharBuildSettingsInput
    /** 升华词条技能替换（原技能 id → 载荷）：角色技能与武器技能共用；MOD 同源时 MOD 优先 */
    skillReplacements?: Record<number, SkillReplacement>
    /** 角色位（默认主控）：主控由 settings 派生完整解析器，协战位派生 restricted 解析器 */
    teamRole?: TeamRole
}

export class CharBuild {
    static fromCharSetting: (
        selectedChar: number,
        charSettings: CharBuildSettingsInput,
        inv?: CharBuildInvSnapshot,
        timeline?: CharBuildTimeline,
        teamRole?: TeamRole,
        teamSides?: readonly TranscendTeamSideContext[]
    ) => CharBuild
    /** 由 CharBuildHelper 注册：从完整 settings 派生跨角色属性解析器（避免 CharBuild 依赖静态数据表） */
    static createTeamResolver?: (settings: CharBuildSettingsInput, role: TeamRole, mainCharId?: number) => TeamResolver | undefined

    // 静态宏定义: 用于AST表达式的宏替换
    static macros: Record<string, string> = {
        ATK: "攻击",
        DEF: "防御",
        HP: "生命",
        SP: "神智",
        DPH: "or(多重,1)*伤害",
        总伤: "max(1,召唤物攻击次数)*伤害",
        暴击伤害: "伤害.暴击",
        DPS: "or(攻速,技能速度)*or(多重,1)*伤害",
        范围收益: "技能范围*伤害",
        耐久收益: "技能耐久*伤害",
        效益收益: "技能效益*伤害",
        每神智DPH: "1/神智消耗*伤害",
        每持续神智DPH: "1/每秒神智消耗*伤害",
        每神智DPS: "or(攻速,技能速度)/神智消耗*伤害",
        每持续神智DPS: "or(攻速,技能速度)/每秒神智消耗*伤害",
    }

    public _char!: LeveledChar
    get char() {
        return this._char
    }
    set char(char: LeveledChar) {
        this._char = char
        // 从skills表中获取角色技能数组，用三元组技能等级[E, Q, 被动]按索引初始化LeveledSkill后储存为属性skills数组
        this.skills = this.char.技能.map((skill, index) => new LeveledSkill(skill.skillData, resolveCharSkillLevel(this.skillLevel, index)))
        // 升华词条替换先于同律武器派生：同律吃替换后的字段
        this.skills = this.applyAffixSkillReplacements(this.skills)

        // 从char中获取同率武器值，如果非空则从武器表中获取同率武器属性，储存为字段skillWeapon
        if (this.char.同律武器) {
            try {
                const uweaponData = this.char.同律武器[0]
                const skillIds = uweaponData.skill ?? [1]
                const sourceSkills = this.skills.filter((_, i) => skillIds.includes(i))
                const uweaponSkillData = {
                    名称: uweaponData.名称,
                    类型: "同律武器伤害",
                    icon: sourceSkills[0]?.skillData.icon,
                    字段: [],
                } as Skill
                // 获取所有技能的伤害字段
                sourceSkills.forEach(sourceSkill =>
                    sourceSkill.字段.forEach(field => {
                        if (field.名称.match(uweaponData.filter || "伤害") && field.名称.endsWith("伤害"))
                            uweaponSkillData.字段!.push(field)
                    })
                )
                uweaponData.技能 = [uweaponSkillData]
                const syncSourceIndex = skillIds.find(index => Number.isInteger(index) && (index as number) >= 0) ?? 2
                this.skillWeapon = new LeveledSkillWeapon(
                    uweaponData,
                    resolveCharSkillLevel(this.skillLevel, syncSourceIndex),
                    this.char.等级
                )
            } catch (error) {
                console.error(`同律武器 ${this.char.同律武器} 初始化失败:`, error)
            }
        } else {
            this.skillWeapon = undefined
        }
        this.syncWeaponForgeEffective()
    }
    get charSkills() {
        return this.skills.slice(0, 3)
    }

    /**
     * 收集指定魔之楔列表中的技能替换映射
     * @param mods 魔之楔列表
     * @returns 技能替换映射（key 为原技能 ID）
     */
    private getSkillReplaceMap(mods: (LeveledMod | null)[]) {
        const replaceMap: Record<number, WeaponSkill> = {}
        mods.forEach(mod => {
            if (!mod?.技能替换) return
            Object.entries(mod.技能替换).forEach(([skillId, skillData]) => {
                replaceMap[+skillId] = skillData as WeaponSkill
            })
        })
        return replaceMap
    }

    /**
     * 将武器技能结构转换为通用技能结构
     * @param skillData 武器技能数据
     * @param fallbackSkill 原始技能（用于补齐武器类型与等级）
     * @returns 可用于 LeveledSkill 的技能数据
     */
    private normalizeWeaponSkillToSkill(skillData: WeaponSkill, fallbackSkill: LeveledSkill): Skill {
        return {
            id: skillData.id || fallbackSkill.id,
            名称: skillData.名称 || fallbackSkill.名称,
            类型: skillData.类型 || fallbackSkill.类型,
            武器: fallbackSkill.武器,
            描述: skillData.描述 || fallbackSkill.描述,
            字段: skillData.字段 || [],
        }
    }

    /**
     * 按升华词条替换载荷替换角色技能（E/Q/被动），保留原技能等级与武器名。
     * @param skills 原始角色技能
     * @returns 替换后的技能列表
     */
    private applyAffixSkillReplacements(skills: LeveledSkill[]) {
        if (!Object.keys(this.skillReplacements).length) return skills
        return skills.map(skill => {
            const replacement = this.skillReplacements[skill.id]
            if (!replacement) return skill
            return new LeveledSkill(applySkillReplacement(skill.skillData, replacement), skill.等级, skill.武器名)
        })
    }

    /**
     * 按装备的魔之楔与升华词条将武器技能替换为对应版本：MOD 优先，同源时词条不再覆盖。
     * @param weaponSkills 原始武器技能列表
     * @param mods 生效魔之楔列表
     * @returns 替换后的武器技能列表
     */
    private replaceWeaponSkills(weaponSkills: LeveledSkill[], mods: (LeveledMod | null)[]) {
        const replaceMap = this.getSkillReplaceMap(mods)
        const affixMap = this.skillReplacements
        if (Object.keys(replaceMap).length === 0 && Object.keys(affixMap).length === 0) return weaponSkills

        return weaponSkills.map(skill => {
            const modReplacement = replaceMap[skill.id]
            if (modReplacement) {
                if (affixMap[skill.id]) warnSkillReplacementConflict(skill.id)
                const normalizedSkill = this.normalizeWeaponSkillToSkill(modReplacement, skill)
                return new LeveledSkill(normalizedSkill, skill.等级, skill.武器名)
            }
            const affixReplacement = affixMap[skill.id]
            if (!affixReplacement) return skill
            return new LeveledSkill(applySkillReplacement(skill.skillData, affixReplacement), skill.等级, skill.武器名)
        })
    }

    /**
     * 根据技能名称确定其所属武器
     * @param baseName 技能名称
     * @returns 对应武器；若不是武器技能则返回 undefined
     */
    private getWeaponBySkillName(baseName: string) {
        if (this.meleeWeaponSkills.some(skill => skill.名称 === baseName)) {
            return this.meleeWeapon
        }
        if (this.rangedWeaponSkills.some(skill => skill.名称 === baseName)) {
            return this.rangedWeapon
        }
        if (this.skillWeaponSkills.some(skill => skill.名称 === baseName) || (this.skillWeapon && this.skillWeapon.名称 === baseName)) {
            return this.skillWeapon
        }
        return undefined
    }

    /**
     * 取远程武器多重射击（1 开始）：供技能字段 影响:"多重" 读取。
     * 直接读已算好的武器面板时传该面板，避免重复汇总；缺省时按当前构筑现算（nochar 口径，只取面板）。
     * @param rangedPanel 已算好的远程武器面板（可选）
     * @returns 远程武器多重，无远程武器时为 1
     */
    public getRangedMulti(rangedPanel?: WeaponAttr): number {
        return rangedPanel?.多重 ?? this.calculateWeaponAttributes(this.rangedWeapon, true, true).weapon?.多重 ?? 1
    }

    get meleeWeaponSkills() {
        return this.replaceWeaponSkills(this.meleeWeapon.技能 || [], this.meleeMods)
    }
    get rangedWeaponSkills() {
        return this.replaceWeaponSkills(this.rangedWeapon.技能 || [], this.rangedMods)
    }
    get skillWeaponSkills() {
        return this.replaceWeaponSkills(this.skillWeapon?.技能 || [], this.skillMods)
    }
    get weaponSkills() {
        return [...this.meleeWeaponSkills, ...this.rangedWeaponSkills, ...this.skillWeaponSkills]
    }
    get allSkills() {
        return [...this.skills, ...this.weaponSkills]
    }
    /** 基础技能等级 `[E, Q, 被动]`：构造参数原值（已归一化），等级二次解析的起点 */
    public baseSkillLevel: CharSkillLevels = [10, 10, 10]
    /** 有效技能等级 `[E, Q, 被动]`：外部读数；由 `ensureSkillLevels()` 从基础值 + 三键属性聚合解析 */
    public skillLevel: CharSkillLevels = [10, 10, 10]
    /** 技能等级二次解析防重入：char setter 重建技能期间不再聚合 */
    private resolvingSkillLevels = false

    /**
     * 二次解析技能等级：用 `E/Q/P技能等级` 标准属性聚合值（静态数值）计算有效等级，
     * 与当前值不同时经 char setter 重建角色技能与同律武器。构造末尾 / 计算入口 / 读等级处调用。
     */
    private ensureSkillLevels() {
        if (this.resolvingSkillLevels) return
        this.resolvingSkillLevels = true
        try {
            const bonus = SKILL_LEVEL_ATTR_KEYS.map(key => this.getStaticSkillLevelBonus(key)) as unknown as CharSkillLevels
            const next = resolveEffectiveSkillLevels(this.baseSkillLevel, bonus)
            if (next[0] === this.skillLevel[0] && next[1] === this.skillLevel[1] && next[2] === this.skillLevel[2]) return
            this.skillLevel = next
            // char setter 按新三元组重建技能、应用替换并重建同律武器
            this.char = this._char
            this.syncInheritedSkillWeapon()
            this.syncWeaponForgeEffective()
        } finally {
            this.resolvingSkillLevels = false
        }
    }

    /**
     * 三键属性的静态数值聚合：字符串表达式（动态 attr）不驱动技能等级，
     * 需从 `values` 聚合值中扣掉表达式求值结果（`applyAttr` 会把求值结果回写 values）。
     * @param attribute 三键属性名
     * @returns 静态数值加成
     */
    private getStaticSkillLevelBonus(attribute: string): number {
        let bonus = this.getTotalBonus(attribute)
        for (const buff of this.buffs) {
            // 与属性表同口径：被 MOD 禁用 / 条件 BUFF 本就不参与汇总，扣减也跳过
            if (this.isBuffDisabled(buff) || isFieldConditionalBuff(buff)) continue
            if (typeof buff._originalBuffData.attr?.[attribute] !== "string") continue
            bonus -= buff.values[attribute] ?? 0
        }
        return bonus
    }

    /**
     * 按角色技能索引取对应的技能等级（0→E，1→Q，2 及之后→被动）。
     * @param index 角色技能索引
     * @returns 该技能的等级
     */
    public getSkillLevel(index: number): number {
        this.ensureSkillLevels()
        return resolveCharSkillLevel(this.skillLevel, index)
    }

    /**
     * 当前选中技能的等级：按选中技能在角色技能中的索引解析，武器技能回退被动等级。
     * @returns 选中技能的等级
     */
    public get selectedSkillLevel(): number {
        this.ensureSkillLevels()
        const index = this.skills.findIndex(skill => skill.名称 === this.baseName)
        return resolveCharSkillLevel(this.skillLevel, index === -1 ? 2 : index)
    }
    public hpPercent: number
    public resonanceGain: number
    public auraMod?: LeveledMod
    public charMods: (LeveledMod | null)[]
    public meleeMods: (LeveledMod | null)[]
    public rangedMods: (LeveledMod | null)[]
    public skillMods: (LeveledMod | null)[]
    public buffs: LeveledBuff[]
    public dynamicBuffs: LeveledBuff[]

    /** 装配顺序（实例 → 注入下标）：分槽后原始顺序丢失，全量视图按它还原 */
    private buffOrderIndex = new WeakMap<LeveledBuff, number>()
    private buffOrderCounter = 0

    /**
     * 构筑装配的全部 BUFF（`buffs` 按引用去重合并 `dynamicBuffs`），按注入顺序排列。
     * 纯 code BUFF（如「限界无明5熔」）只落在 `dynamicBuffs`，派生展示 / 克隆等「全量」口径必须走本视图；
     * 展示顺序不得依赖实现形态（attr / code），否则纯 code 条目会被挤到末尾。
     */
    public get allBuffs(): LeveledBuff[] {
        const orderOf = (buff: LeveledBuff) => this.buffOrderIndex.get(buff) ?? Number.MAX_SAFE_INTEGER
        return [...new Set([...this.buffs, ...this.dynamicBuffs])].sort((a, b) => orderOf(a) - orderOf(b))
    }

    private _meleeWeapon!: LeveledWeapon
    private _rangedWeapon!: LeveledWeapon
    get meleeWeapon() {
        return this._meleeWeapon
    }
    set meleeWeapon(weapon: LeveledWeapon) {
        this._meleeWeapon = weapon
        weapon.setForgeEffective(!this._char || this.isWeaponForgeEffective(weapon))
    }
    get rangedWeapon() {
        return this._rangedWeapon
    }
    set rangedWeapon(weapon: LeveledWeapon) {
        this._rangedWeapon = weapon
        weapon.setForgeEffective(!this._char || this.isWeaponForgeEffective(weapon))
    }
    public teamWeaponCategories: string[] = []
    /** 角色位（主控 / 协战）：随 settings 一起序列化，clone() 透传 */
    public teamRole: TeamRole = "main"
    /** 跨角色属性解析器：构造时由 settings 派生，协战 build 在首次查询属性时才懒构造 */
    public teamResolver?: TeamResolver
    public baseName = ""
    public imbalance = false
    _enemyId: number = 130
    get enemyId() {
        return this._enemyId
    }
    set enemyId(value: number) {
        this._enemyId = value
    }
    public enemy!: LeveledMonster
    _enemyLevel: number = 180
    _enemyResistance: number = 0
    get enemyLevel() {
        return this._enemyLevel
    }
    set enemyLevel(value: number) {
        this._enemyLevel = value
        if (this.enemy) this.enemy.等级 = value
    }
    get enemyResistance() {
        return this._enemyResistance
    }
    set enemyResistance(value: number) {
        this._enemyResistance = value
    }
    public targetFunction: string
    public customVariables: [string, string][] = []
    public customBuff: LeveledBuff[] = []
    public skills!: LeveledSkill[]
    public skillWeapon?: LeveledSkillWeapon
    public timeline?: CharBuildTimeline
    public timelineDPS = false
    /** 额外精通武器类型（如 "长柄"），未解锁时为空字符串 */
    public extraMastery = ""
    /** DOT 频率设置（每种来源每秒造成伤害的次数） */
    public dotSettings: DotFrequencySettings = { ...defaultDotFrequencySettings }
    /**
     * 自定义变量派生表缓存（合法变量列表 + 函数定义表）。
     * `snapshot` 保存的是构建时的**逐项浅拷贝**而不是 `customVariables` 本身——
     * 该数组可能被原地 `push` / `splice` / 替换元素，持有同一引用就比对不出变化。
     */
    private customVariableTables?: {
        snapshot: [string, string][]
        variables: [string, string][]
        functions: Map<string, { params: string[]; expression: string }>
    }
    /** 所选魔灵主动技的原始冷却（秒）：角色属性「魔灵CD」= 该值 × (1 - 魔灵CD缩减) */
    public petBaseCd = 0
    /** 生成该构筑的原始配置：随快照带到 worker，供 wasm 收益路径复现构筑 */
    public settings?: CharBuildSettingsInput
    /** 升华词条技能替换（原技能 id → 载荷）：角色技能与武器技能共用 */
    public skillReplacements: Record<number, SkillReplacement>

    get baseWithTarget() {
        return `${this.baseName}::${this.targetFunction}`
    }
    set baseWithTarget(value: string) {
        const [base, target] = value.split("::")
        this.baseName = base
        this.targetFunction = target || ""
    }

    get charModsWithAura() {
        const mods = [...this.charMods]
        if (this.auraMod) mods.push(this.auraMod)
        if (this.tempMod) mods.push(this.tempMod)
        return mods.filter(v => v !== null)
    }

    // 血量类型系数表（实例副本，避免外部改写污染共享常量）
    hpTypeCoefficients: Record<string, number> = { ...HP_TYPE_COEFFICIENTS }
    hpTypeDMG: Record<keyof typeof HpType, keyof typeof DmgType> = { ...HP_TYPE_DAMAGE }

    /**
     * 从 `teamWeapons` 的数值项派生队友武器类别（页面与工厂共用同一构造口径）。
     * 字符串 / `"-"` / 0 忽略；解析器未注册或武器不存在时忽略该项，不阻断构筑构造。
     * @param teamWeapons 协战武器 id 列表
     * @returns 武器类别列表
     */
    private static deriveTeamWeaponCategories(teamWeapons: readonly (number | string)[] | undefined): string[] {
        const categories: string[] = []
        for (const weapon of teamWeapons ?? []) {
            if (typeof weapon !== "number" || !Number.isFinite(weapon) || weapon <= 0) continue
            try {
                const category = new LeveledWeapon(weapon).类别
                if (category) categories.push(category)
            } catch {
                // 数据表未注册 / 武器不存在：保持空类别，不影响其它构建字段
            }
        }
        return categories
    }

    constructor(options: CharBuildOptions) {
        this.extraMastery = options.extraMastery || ""
        // 技能替换与技能等级都要先于 char setter：各自在 setter 内应用
        this.skillReplacements = options.skillReplacements ?? {}
        // 基础技能等级先归一化再挂载角色：char setter 据此按三元组初始化各技能等级
        this.baseSkillLevel = normalizeCharSkillLevels(options.skillLevel ?? 10)
        this.skillLevel = [...this.baseSkillLevel] as CharSkillLevels
        this.char = options.char
        this.hpPercent = Math.max(0, Math.min(1, options.hpPercent))
        this.resonanceGain = options.resonanceGain
        this.auraMod = options.auraMod
        this.charMods = options.charMods || []
        this.meleeMods = options.meleeMods || []
        this.rangedMods = options.rangedMods || []
        this.skillMods = options.skillMods || []
        // 复合BUFF（同时含普通属性与code，如「伊薇4溯」）需同时进入普通槽位与code槽位：
        // 普通属性部分先进属性链汇总，code部分在其后基于完整属性计算（普通buff优先于code）
        this.buffs = options.buffs?.filter(v => !v.code || v.properties.length > 0) || []
        this.dynamicBuffs = options.buffs?.filter(v => v.code) || []
        // 注入顺序只存在于入参数组：分槽后丢失，这里按实例记录，供 allBuffs 还原装配顺序
        options.buffs?.forEach((buff, index) => {
            if (!this.buffOrderIndex.has(buff)) this.buffOrderIndex.set(buff, index)
        })
        this.buffOrderCounter = options.buffs?.length ?? 0
        this.imbalance = options.imbalance || false
        this.meleeWeapon = options.melee
        this.rangedWeapon = options.ranged
        this.syncWeaponForgeEffective()
        this.syncInheritedSkillWeapon()
        this.baseName = options.baseName
        this.enemyLevel = options.enemyLevel || 80
        this.enemyId = options.enemyId ?? 130
        // 启用升华的构筑按梦乡（赛季）变体结算敌人属性（怪物 `s` 覆盖表）；未启用或无变体表时与基础数据一致
        this.enemy =
            options.enemy ||
            new LeveledMonster(this.enemyId, this.enemyLevel, false, 1, isTranscendBuildEnabled(options.settings?.transcend))
        this.enemyResistance = options.enemyResistance || 0
        this.targetFunction = options.targetFunction || "伤害"
        this.customVariables = options.customVariables || []
        this.customBuff = this.createCustomBuffs(options.customBuff || [])
        this.timeline = options.timeline
        this.timelineDPS = options.timelineDPS || false
        // 未显式给类别时从 `teamWeapons` 派生（页面 `new CharBuild` 与工厂因此同源）
        this.teamWeaponCategories = options.teamWeaponCategories ?? CharBuild.deriveTeamWeaponCategories(options.teamWeapons)
        this.teamRole = options.teamRole ?? "main"
        this.settings = options.settings
        this.teamResolver =
            options.settings && CharBuild.createTeamResolver
                ? CharBuild.createTeamResolver(options.settings, this.teamRole, this.char.id)
                : undefined
        this.dotSettings = { ...defaultDotFrequencySettings, ...(options.dotSettings || {}) }
        this.petBaseCd = options.petBaseCd || 0
        // buffs / MOD / 武器装配完成后再聚合三键属性，重建技能等级
        this.ensureSkillLevels()
    }

    /**
     * 将配置内的自定义 BUFF 转换为当前构筑实例独有的 BUFF 列表。
     * @param customBuff 自定义 BUFF 条目
     * @returns 当前构筑可直接使用的 BUFF 实例
     */
    private createCustomBuffs(customBuff: [string, number][]) {
        if (!customBuff.length) return []
        const buff: Buff = {
            名称: "自定义BUFF",
            描述: "自行填写",
            attr: Object.fromEntries(customBuff),
        }
        return [new LeveledBuff(buff)]
    }

    /**
     * 将 inherit 型同律武器的伤害类型同步为当前继承武器的伤害类型。
     * 继承槽位为空武器（未装备）时不进行同步，避免将空占位属性写入同律武器。
     */
    private syncInheritedSkillWeapon() {
        if (!this.skillWeapon?.inherit) return

        const inheritedWeapon = this.skillWeapon.inherit === "melee" ? this.meleeWeapon : this.rangedWeapon
        if (!inheritedWeapon || inheritedWeapon.isEmpty) return

        this.skillWeapon.伤害类型 = inheritedWeapon.伤害类型
    }

    /**
     * 按当前角色精通刷新灾厄熔炼潜能的生效状态。
     */
    private syncWeaponForgeEffective() {
        if (!this._meleeWeapon || !this._rangedWeapon || !this._char) return
        this.meleeWeapon.setForgeEffective(this.isWeaponCategoryMastered(this.meleeWeapon))
        this.rangedWeapon.setForgeEffective(this.isWeaponCategoryMastered(this.rangedWeapon))
    }

    /**
     * 判断角色精通是否匹配武器类型。
     * 除角色自带精通外，额外精通武器（如灾厄武器所需类型）也视为已精通。
     * @param weapon 目标武器
     * @returns 是否匹配精通类型
     */
    public isWeaponCategoryMastered(weapon: Pick<LeveledWeapon | LeveledSkillWeapon, "类别">) {
        return this.char.精通.includes(weapon.类别) || this.char.精通.includes("全部类型") || weapon.类别 === this.extraMastery
    }

    /**
     * 判断武器潜能是否在当前角色精通下生效。
     * @param weapon 目标武器
     * @returns 是否生效
     */
    public isWeaponForgeEffective(weapon: LeveledWeapon) {
        return !weapon.hasForge || this.isWeaponCategoryMastered(weapon)
    }

    /**
     * `mods` 派生列表缓存：由四个 MOD 槽位与 aura/temp 槽位决定。
     * `slots` 保存的是**构建时的浅拷贝快照**而不是槽位数组本身——槽位数组会被
     * `push` / `splice` 原地修改（如 autoBuild 的增删 MOD），持有同一引用就比对不出变化。
     */
    private modsCache?: {
        slots: (LeveledMod | null)[][]
        auraMod?: LeveledMod
        tempMod?: LeveledMod | null
        mods: LeveledMod[]
        /**
         * 按作用域（MOD 类型）切分出的参与列表缓存，键为 `prefixScope`。
         * MOD 类型来自静态数据、实例生命周期内不变，因此该子集只由 `mods` 决定，
         * 可与 `mods` 同生命周期缓存，避免属性汇总时反复全量遍历再逐条判类型。
         */
        scopedMods: Map<string, LeveledMod[]>
    }
    get mods() {
        const cached = this.modsCache
        if (cached && this.isModsCacheValid(cached)) return cached.mods
        const mods: LeveledMod[] = []
        const charMods = this.charMods
        const meleeMods = this.meleeMods
        const rangedMods = this.rangedMods
        const skillMods = this.skillMods
        this.modsCache = {
            slots: [[...charMods], [...meleeMods], [...rangedMods], [...skillMods]],
            auraMod: this.auraMod,
            tempMod: this.tempMod,
            mods,
            scopedMods: new Map(),
        }
        for (const slot of [charMods, meleeMods, rangedMods, skillMods]) {
            for (const mod of slot) {
                if (mod) mods.push(mod)
            }
        }
        if (this.auraMod) mods.push(this.auraMod)
        if (this.tempMod) mods.push(this.tempMod)
        return mods
    }

    /** 已装备 MOD id 集合（含中枢 / 临时槽）；与 `modsCache` 同生命周期缓存，供 BUFF「禁用」判定 */
    private modIdCache?: { source: NonNullable<CharBuild["modsCache"]>; ids: Set<number> }
    private get equippedModIds(): Set<number> {
        const mods = this.mods
        const source = this.modsCache!
        if (this.modIdCache?.source !== source) {
            this.modIdCache = { source, ids: new Set(mods.map(mod => mod.id)) }
        }
        return this.modIdCache.ids
    }

    /**
     * 判断 BUFF 是否被当前已装备 MOD 禁用：数据 `禁用` 或 `条件.魔之楔` 命中任一已装备 MOD 时失效。
     * 用于 MOD 与 BUFF 提供同一增益的场景（如 海妖 / 换生灵 / 全盛系列），避免重复计算。
     * @param buff 目标 BUFF（原始数据或实例均可）
     * @returns 是否失效
     */
    public isBuffDisabled(buff: Pick<Buff, "禁用" | "条件" | "source">): boolean {
        // 装备来源跨侧派生条目：由其他构筑位的装备提供，不受受益侧自身同名 MOD 互斥
        if (buff.source?.stackKey?.startsWith("carry:")) return false
        const ids = CharBuild.buffDisablingModIds(buff)
        if (!ids.length) return false
        const equipped = this.equippedModIds
        return ids.some(id => equipped.has(id))
    }

    /**
     * 取导致该 BUFF 失效的已装备 MOD，供 UI 提示。
     * @param buff 目标 BUFF（原始数据或实例均可）
     * @returns 命中的 MOD；未失效时为 undefined
     */
    public findBuffDisablingMod(buff: Pick<Buff, "禁用" | "条件" | "source">): LeveledMod | undefined {
        if (buff.source?.stackKey?.startsWith("carry:")) return undefined
        const ids = CharBuild.buffDisablingModIds(buff)
        if (!ids.length) return undefined
        const mods = this.mods
        return mods.find(mod => ids.includes(mod.id))
    }

    /** BUFF 的互斥 MOD id：显式 `禁用` + 条件里的 `魔之楔` 来源 */
    private static buffDisablingModIds(buff: Pick<Buff, "禁用" | "条件">): readonly number[] {
        const conditional = buff.条件?.魔之楔 ?? []
        return buff.禁用?.length ? [...buff.禁用, ...conditional] : conditional
    }

    /**
     * 取指定作用域槽位的 MOD 列表（乘法聚合用）。
     * 判据与原「遍历全部 MOD 再逐条 `continue`」一致，把结果按作用域缓存下来：
     * 求和路径已由作用域属性表承担，这里只服务无法用求和表表达的乘法聚合。
     * @param prefixScope 属性作用域（角色/近战/远程/同律近战/同律远程）；为空时全部 MOD 参与
     * @returns 参与汇总的 MOD 列表（只读，调用方不得原地修改）
     */
    private getScopedMods(prefixScope: string): LeveledMod[] {
        const mods = this.mods // 先触发缓存校验/重建，再落到缓存自身的分桶表
        const cache = this.modsCache!
        let scoped = cache.scopedMods.get(prefixScope)
        if (!scoped) {
            scoped = mods.filter(mod => !(prefixScope && mod.attrType !== prefixScope))
            cache.scopedMods.set(prefixScope, scoped)
        }
        return scoped
    }

    /**
     * 作用域属性汇总表的外层缓存：把「来源 → 属性值」一次性展开，供属性查询直接取值。
     *
     * 每次 `getTotalBonus` 调用都完整遍历一遍 MOD 与 BUFF 代价过高：一次计算里同一属性会被
     * 反复查询（真实构筑下单次 `calculate()` 约 250 次），遍历次数与查询次数相乘。
     * 「按来源遍历」一次即可得到任意属性的值：来源只有 26 个 MOD + 25 条 BUFF，远少于
     * 「查询次数 × 来源数」，因此把来源按键展开成表，查询退化为按作用域取 Map。
     *
     * 表只承载「来源自身提供的数值」，不含任何作用域条件（攻击/增伤在武器作用域不吃共享池、
     * 前缀降级、MOD 穿透等）。这些条件只依赖属性名与作用域，是纯字符串判断；把它们提前烘进表
     * 会让表与构筑状态（武器精通、forge 生效）耦合，反而扩大失效面。
     */
    private bonusSourceTable?: {
        /** MOD 派生列表缓存的引用：槽位或 aura/temp 变化会替换该对象，引用不等即需重建 */
        modsCache: NonNullable<CharBuild["modsCache"]>
        /** 参与汇总的两把武器实例：收益试算等场景会临时换武器 */
        weapons: [LeveledWeapon, LeveledWeapon]
        /** 三类来源的属性版本号，任一推进即需重建 */
        modRevision: number
        weaponRevision: number
        buffRevision: number
        /** BUFF 数组的浅拷贝快照：BUFF 会被原地 push/splice/pop，必须逐项比对而非持有引用 */
        buffs: LeveledBuff[]
        table: BonusSourceTable
    }

    /**
     * 取当前构筑的作用域属性汇总表，必要时重建。
     * @returns 属性汇总表
     */
    private getBonusSourceTable(): BonusSourceTable {
        const mods = this.mods // 先触发槽位快照校验：槽位变化会替换 modsCache 对象
        const cached = this.bonusSourceTable
        if (cached && this.isBonusSourceTableValid(cached)) return cached.table

        const table = this.buildBonusSourceTable(mods)
        this.bonusSourceTable = {
            modsCache: this.modsCache!,
            weapons: [this.meleeWeapon, this.rangedWeapon],
            modRevision: LeveledMod.propertiesRevision,
            weaponRevision: LeveledWeapon.propertiesRevision,
            buffRevision: LeveledBuff.propertiesRevision,
            buffs: [...this.buffs],
            table,
        }
        return table
    }

    /**
     * 判断作用域属性表是否仍然有效。
     *
     * 失效来源只有四条，全部可廉价判定：MOD 槽位变化（modsCache 换对象）、
     * 三类来源改写自身数值（各自的版本号）、武器实例被替换、BUFF 数组增删换（逐项浅拷贝比对）。
     * 技能等级三键已并入 BUFF 属性池，不再单独快照。
     * @param cache 已缓存的作用域属性表
     * @returns 缓存是否有效
     */
    private isBonusSourceTableValid(cache: NonNullable<CharBuild["bonusSourceTable"]>): boolean {
        if (cache.modsCache !== this.modsCache) return false
        if (cache.modRevision !== LeveledMod.propertiesRevision) return false
        if (cache.weaponRevision !== LeveledWeapon.propertiesRevision) return false
        if (cache.buffRevision !== LeveledBuff.propertiesRevision) return false
        if (cache.weapons[0] !== this.meleeWeapon || cache.weapons[1] !== this.rangedWeapon) return false

        const buffs = this.buffs
        if (cache.buffs.length !== buffs.length) return false
        for (let index = 0; index < buffs.length; index++) {
            if (cache.buffs[index] !== buffs[index]) return false
        }
        return true
    }

    /**
     * 按来源展开属性表：遍历次数与来源数成正比，与后续查询次数无关。
     * @param mods 当前 MOD 列表（已含四个槽位与 aura/temp）
     * @returns 作用域属性汇总表
     */
    private buildBonusSourceTable(mods: LeveledMod[]): BonusSourceTable {
        const table: BonusSourceTable = {
            char: new Map(),
            melee: new Map(),
            ranged: new Map(),
            modsChar: new Map(),
            modsByScope: new Map(),
            modsAll: new Map(),
            modsBuffProps: new Map(),
            buffs: new Map(),
            weaponBuffProps: new Map(),
            modsMul: new Map(),
            buffsMul: new Map(),
        }

        /**
         * 把一条记录的全部数值属性累加进目标表。
         * @param target 目标表
         * @param source 来源记录
         * @param keys 限定遍历的键；缺省遍历来源自身的全部可枚举键
         */
        const accumulate = (target: Map<string, number>, source: Record<string, unknown> | undefined | null, keys?: string[]) => {
            if (!source) return
            for (const key of keys ?? Object.keys(source)) {
                const value = source[key]
                if (typeof value !== "number") continue
                // `自属性追伤` 只是输入侧别名，按角色自身元素折叠进 `<元素>属性追伤`（面板不携带该键）；
                // 聚合 `追加伤害` 与计数 `追伤种类` 是只读派生，不作为输入加算
                const folded = foldChaseKeyForChar(key, this.char.属性)
                if (folded === LEGACY_ADDITIONAL_DAMAGE_KEY || folded === CHASE_TYPE_COUNT_KEY) continue
                target.set(folded, (target.get(folded) ?? 0) + value)
            }
        }

        accumulate(table.char, this.char.加成)
        accumulate(table.melee, this.meleeWeapon as unknown as Record<string, unknown>)
        accumulate(table.ranged, this.rangedWeapon as unknown as Record<string, unknown>)
        accumulate(table.weaponBuffProps, this.meleeWeapon.buffProps)
        accumulate(table.weaponBuffProps, this.rangedWeapon.buffProps)

        for (const mod of mods) {
            // 词条属性：`properties` 与 `getAddAttrValue` 同源（显式属性键表，均只含 MOD 层数值属性）
            const properties = mod.properties
            accumulate(table.modsAll, mod as unknown as Record<string, unknown>, properties)
            let scopeBucket = table.modsByScope.get(mod.attrType)
            if (!scopeBucket) {
                scopeBucket = new Map()
                table.modsByScope.set(mod.attrType, scopeBucket)
            }
            accumulate(scopeBucket, mod as unknown as Record<string, unknown>, properties)
            // 角色槽 MOD 额外单列：暴击/暴伤等可穿透属性在武器作用域下也要吃到角色槽词条
            if (mod.attrType === "角色") {
                accumulate(table.modsChar, mod as unknown as Record<string, unknown>, properties)
            }
            accumulate(table.modsBuffProps, mod.buffProps)
        }

        for (const buff of this.buffs) {
            // 被已装备 MOD 禁用的 BUFF（数据 `禁用` 命中）不参与汇总
            if (this.isBuffDisabled(buff)) continue
            // 条件BUFF（技能/tag限定）只对命中条件的字段生效，不进全局汇总表
            if (isFieldConditionalBuff(buff)) continue
            accumulate(table.buffs, buff.values)
        }

        return table
    }

    /**
     * 取 MOD 词条在某次属性查询下的合计，判定条件与原「遍历全部 MOD 再逐条 continue」一致。
     * @param table 属性汇总表
     * @param attribute 属性名
     * @param prefixScope 属性作用域
     * @param includeMods 是否纳入 MOD 加成
     * @returns MOD 词条加成合计
     */
    private sumModsFromTable(table: BonusSourceTable, attribute: string, prefixScope: string, includeMods: boolean): number {
        if (!includeMods) return 0
        if (CharBuild.attrAllowCharToWeapon.has(attribute)) {
            let bonus = table.modsChar.get(attribute) ?? 0
            if (prefixScope !== "角色") bonus += table.modsByScope.get(prefixScope)?.get(attribute) ?? 0
            return bonus
        }
        return prefixScope ? (table.modsByScope.get(prefixScope)?.get(attribute) ?? 0) : (table.modsAll.get(attribute) ?? 0)
    }

    /**
     * 取 MOD 词条的乘法聚合（Π(1+v)），按 (作用域, 属性) 惰性计算并随表缓存。
     * 乘法无法由求和表推出（Π(1+v) ≠ 1+Σv），且只有「独立增伤」系列属性会走到这里，命中面很小。
     * @param table 属性汇总表
     * @param attribute 属性名
     * @param prefixScope 属性作用域
     * @returns Π(1+v)
     */
    private getScopedModsMulBonus(table: BonusSourceTable, attribute: string, prefixScope: string): number {
        let scopeTable = table.modsMul.get(prefixScope)
        if (!scopeTable) {
            scopeTable = new Map()
            table.modsMul.set(prefixScope, scopeTable)
        }
        const cached = scopeTable.get(attribute)
        if (cached !== undefined) return cached

        let product = 1
        for (const mod of this.getScopedMods(prefixScope)) {
            const value = mod.getAddAttrValue(attribute)
            if (value !== undefined) product *= 1 + value
        }
        scopeTable.set(attribute, product)
        return product
    }

    /**
     * 取全部 BUFF 对某属性的乘法聚合（Π(1+v)），惰性缓存。
     * @param table 属性汇总表
     * @param attribute 属性名
     * @returns Π(1+v)
     */
    private getBuffsMulBonus(table: BonusSourceTable, attribute: string): number {
        const cached = table.buffsMul.get(attribute)
        if (cached !== undefined) return cached

        let product = 1
        for (const buff of this.buffs) {
            // 被已装备 MOD 禁用的 BUFF 不参与乘法聚合
            if (this.isBuffDisabled(buff)) continue
            // 条件BUFF（技能/tag限定）只对命中条件的字段生效，不参与全局乘法聚合
            if (isFieldConditionalBuff(buff)) continue
            const value = buff.getAttrValue(attribute)
            if (typeof value === "number") product *= 1 + value
        }
        table.buffsMul.set(attribute, product)
        return product
    }

    /**
     * 编译条件 BUFF 的技能名匹配模式（支持 "|" 交替多技能，如 "月猎|日食"）。
     * @param 技能 技能名模式
     * @returns 预编译正则；非法正则时按字面量匹配
     */
    private compileBuffSkillPattern(技能: string): RegExp {
        try {
            return new RegExp(技能)
        } catch {
            return new RegExp(技能.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
        }
    }

    /**
     * 已装备 MOD / 武器的特效 code 列表（effect.data 条目可带 `code` 做条件结算，如「无解谜题」）。
     *
     * 用户勾选 BUFF 的 code 走 `dynamicBuffs`；特效 code 挂在装备实例上，随装备更换与特效等级
     * （含武器熔炼生效状态）动态变化，因此每次计算时现取，不另设缓存：遍历量仅与槽位数成正比。
     * 只收已生效（特效等级 > 0，武器还需熔炼生效）的条目；`技能`/`tag` 限定的改由字段级条件合并应用。
     * @returns 本次计算需执行的特效 code buff
     */
    private getEffectCodeBuffs(): LeveledBuff[] {
        const out: LeveledBuff[] = []
        for (const mod of this.mods) {
            const buff = mod.buff
            if (buff?.code && buff.等级 > 0) out.push(buff)
        }
        for (const weapon of [this.meleeWeapon, this.rangedWeapon]) {
            const buff = weapon?.buff
            if (buff?.code && buff.等级 > 0 && weapon.forgeEffective) out.push(buff)
        }
        return out
    }

    /**
     * 差分条件codeBUFF（带 `技能`/`tag` 的动态属性 BUFF）在全局属性上产生的顶层属性增量。
     * 以当前全局属性（不含条件codeBUFF）为基线跑一遍 code，把数值差转成可合并的增量：
     * 乘法池属性（独立增伤系列等）存乘法因子对应的净增量，其余属性存平值差。
     * code 对武器面板等嵌套对象的修改不参与差分（沿用全局 code 的现有口径）。
     * @returns 条件属性列表；无条件codeBUFF时为空数组
     */
    private getScopedCodeBuffConditionals(): BuffFieldConditional[] {
        const scopedBuffs = [...this.dynamicBuffs, ...this.getEffectCodeBuffs()].filter(
            b => !this.isBuffDisabled(b) && isFieldConditionalBuff(b)
        )
        if (!scopedBuffs.length) return []
        // 命中缓存：基线有效性随作用域属性表（MOD/武器/BUFF 增删与数值版本号）失效
        const table = this.getBonusSourceTable()
        if (this.scopedCodeConditionalsCache?.table === table) return this.scopedCodeConditionalsCache.entries
        // 可重入保护：基线计算（calculateWeaponAttributes）内部经 attr 型 BUFF 的表达式求值会再次进入本函数
        // （applyBuffAttr → evaluateAST → 本函数），此时外层基线尚未算出、缓存仍是冷的，直接返回空。
        // 基线本就不含条件 code，空列表正是正确的基线口径，还能掐断无限递归。
        if (this.scopedCodeComputing) return []
        this.scopedCodeComputing = true
        try {
            // 基线全局属性已不含条件codeBUFF（应用点已跳过），以其为参照差分出各 code 的增量
            const baseAttrs = this.calculateWeaponAttributes()
            const entries = scopedBuffs.map(buff => {
                const 技能 = typeof buff.技能 === "string" ? buff.技能 : undefined
                const tag = getBuffFieldTags(buff)
                const snapshot = { ...baseAttrs }
                const result = buff.applyDynamicAttr(
                    this.char,
                    snapshot,
                    this.getAllWeapons(),
                    this.getAllWeaponsAttrs(),
                    this.enemy,
                    this.getModAttrs()
                )
                const props: Record<string, number> = {}
                for (const [key, value] of Object.entries(result)) {
                    if (typeof value !== "number") continue
                    // 聚合 / 计数由分量派生，字段级增量只回放分量，避免派生值被重复计入
                    if (key === LEGACY_ADDITIONAL_DAMAGE_KEY || key === CHASE_TYPE_COUNT_KEY) continue
                    const before = (snapshot as unknown as Record<string, number | undefined>)[key]
                    if (typeof before !== "number" || value === before) continue
                    if (isMultiplicativeAttr(key)) {
                        if (Math.abs(1 + before) < Number.EPSILON) continue
                        props[key] = (1 + value) / (1 + before) - 1
                    } else {
                        props[key] = value - before
                    }
                }
                const entry: BuffFieldConditional = { props }
                if (技能 !== undefined) {
                    entry.技能 = 技能
                    entry.pattern = this.compileBuffSkillPattern(技能)
                }
                if (tag) entry.tag = tag
                return entry
            })
            this.scopedCodeConditionalsCache = { table, entries }
            return entries
        } finally {
            this.scopedCodeComputing = false
        }
    }

    /** 条件 code 差分基线是否正在计算中（重入保护标志，见 getScopedCodeBuffConditionals） */
    private scopedCodeComputing = false

    private scopedCodeConditionalsCache?: {
        table: BonusSourceTable
        entries: BuffFieldConditional[]
    }

    /**
     * 取当前构筑全部条件 BUFF 的字段级属性增量列表（按 技能 + tag 聚合同条件的数值）。
     * 供 LeveledSkill.getFieldsWithAttr 在字段值计算处（如 技能倍率乘数）应用条件 BUFF。
     * @returns 条件属性列表；无条件 BUFF 时为空数组
     */
    public getConditionalBuffPropsList(): BuffFieldConditional[] {
        const list: BuffFieldConditional[] = []
        for (const buff of this.buffs) {
            // 被已装备 MOD 禁用的 BUFF 不参与字段条件聚合
            if (this.isBuffDisabled(buff)) continue
            const 技能 = typeof buff.技能 === "string" ? buff.技能 : undefined
            const tag = getBuffFieldTags(buff)
            if (技能 === undefined && !tag) continue
            let entry = list.find(
                item =>
                    item.技能 === 技能 &&
                    (item.tag === tag || (!!item.tag && !!tag && item.tag.length === tag.length && item.tag.every(t => tag.includes(t))))
            )
            if (!entry) {
                entry = { props: {} }
                if (技能 !== undefined) {
                    entry.技能 = 技能
                    entry.pattern = this.compileBuffSkillPattern(技能)
                }
                if (tag) entry.tag = tag
                list.push(entry)
            }
            for (const rawProp of buff.properties) {
                const value = buff.getAttrValue(rawProp)
                if (typeof value !== "number" || value === 0) continue
                // `自属性追伤` 是输入侧别名，按角色自身元素折叠进具体元素分量；
                // 聚合 `追加伤害` 与计数 `追伤种类` 是只读派生，不作为输入加算
                const prop = foldChaseKeyForChar(rawProp, this.char.属性)
                if (prop === LEGACY_ADDITIONAL_DAMAGE_KEY || prop === CHASE_TYPE_COUNT_KEY) continue
                if (isMultiplicativeAttr(prop)) {
                    entry.props[prop] = (1 + (entry.props[prop] || 0)) * (1 + value) - 1
                } else {
                    entry.props[prop] = (entry.props[prop] || 0) + value
                }
            }
        }
        return [...list, ...this.getScopedCodeBuffConditionals()]
    }

    /**
     * 汇总命中字段的条件 BUFF 属性增量。
     * 条件 BUFF（数据带 `技能`/`tag` 字段，如 法露茜2溯 / 莉莉蔻4溯）不参与全局属性汇总，
     * 只在求值字段命中条件（字段名匹配 `技能`，支持 "|" 交替多技能；或字段标签命中 `tag`）时，
     * 把其数值属性叠加进该字段的属性上下文。
     * 乘法池属性（独立增伤系列等）按 Π(1+v) 聚合后以净增量形式返回，与 minusAttr 的乘法逆元口径一致。
     * @param fieldName 求值的字段名（如 "[暗影奔袭]伤害"）
     * @param fieldTag 求值字段的标签（如 ["充盈"]）
     * @returns 匹配条件 BUFF 的属性增量表；无匹配时返回 undefined
     */
    private getConditionalBuffProps(fieldName?: string, fieldTag?: string[]): Record<string, number> | undefined {
        if (!fieldName) return undefined
        let result: Record<string, number> | undefined
        for (const entry of this.getConditionalBuffPropsList()) {
            if (!LeveledSkill.matchesFieldConditional(entry, fieldName, fieldTag)) continue
            for (const [prop, value] of Object.entries(entry.props)) {
                if (isMultiplicativeAttr(prop)) {
                    result = result ?? {}
                    result[prop] = (1 + (result[prop] || 0)) * (1 + value) - 1
                } else {
                    result = result ?? {}
                    result[prop] = (result[prop] || 0) + value
                }
            }
        }
        return result
    }

    /**
     * 判断 `mods` 派生列表缓存是否仍然有效。
     * `mods` 只由四个 MOD 槽位数组与 aura/temp 两个可选槽位决定，与 MOD 自身字段无关，
     * 因此逐槽位比较「快照长度 + 逐项引用」即可完全覆盖整体替换、原地增删与替换单项的变更。
     * @param cache 已缓存的派生列表与槽位快照
     * @returns 缓存是否有效
     */
    private isModsCacheValid(cache: NonNullable<CharBuild["modsCache"]>) {
        if (cache.auraMod !== this.auraMod || cache.tempMod !== this.tempMod) return false
        const slots = cache.slots
        for (let slotIndex = 0; slotIndex < slots.length; slotIndex++) {
            const slot =
                slotIndex === 0 ? this.charMods : slotIndex === 1 ? this.meleeMods : slotIndex === 2 ? this.rangedMods : this.skillMods
            const snapshot = slots[slotIndex]
            if (snapshot.length !== slot.length) return false
            for (let index = 0; index < slot.length; index++) {
                if (snapshot[index] !== slot[index]) return false
            }
        }
        return true
    }

    set mods(mods: LeveledMod[]) {
        this.charMods = []
        this.meleeMods = []
        this.rangedMods = []
        this.skillMods = []
        this.tempMod = null
        this.charModsExclusiveSeries.clear()
        this.meleeModsExclusiveSeries.clear()
        this.rangedModsExclusiveSeries.clear()
        this.skillModsExclusiveSeries.clear()
        this.charModsExclusiveNames.clear()
        this.meleeModsExclusiveNames.clear()
        this.rangedModsExclusiveNames.clear()
        this.skillModsExclusiveNames.clear()
        this.applyMods(mods)
    }

    get modsWithWeapons() {
        return [...this.mods, this.meleeWeapon, this.rangedWeapon]
    }

    get attrs() {
        return this.calculateAttributes()
    }

    get meleeAttrs() {
        return this.calculateWeaponAttributes(this.meleeWeapon).weapon
    }

    get rangedAttrs() {
        return this.calculateWeaponAttributes(this.rangedWeapon).weapon
    }

    get skillWeaponAttrs() {
        if (!this.skillWeapon) return undefined
        // 继承型同律不持有独立面板：直接取被继承武器的普通面板
        if (this.skillWeapon.inherit) {
            return this.skillWeapon.inherit === "melee" ? this.meleeAttrs : this.rangedAttrs
        }
        return this.calculateWeaponAttributes(this.skillWeapon, false, false, { panelSource: "skill" }).weapon
    }

    // 计算角色所有属性（基础属性和其他属性）
    /**
     * 计算角色所有属性。
     * 条件 MOD / BUFF attr 表达式按「整份重算 + 再刷新」迭代到不动点（与 wasm `base_attributes_cached` 同口径）：
     * 自反馈表达式（如 `近战暴伤 = 0.8*技能威力`）单遍刷新读到的是欠收敛快照，必须在同一次求值内收敛，
     * 否则首轮计算用陈旧值、后续计算靠跨次写回被动收敛，求值结果随调用次数分叉。
     * @param nocode 跳过 code 型动态 BUFF
     * @param attrApplied 跳过 BUFF attr 表达式刷新（调用方已按收敛值求值的收益差分路径用）
     */
    public calculateAttributes(nocode = false, attrApplied = false): CharAttr {
        // 不动点收敛上限：与 wasm MAX_ATTR_PASSES 一致，病态振荡兜底取最后一轮
        const MAX_ATTR_PASSES = 16
        let attrs: CharAttr | undefined
        for (let pass = 0; pass < MAX_ATTR_PASSES; pass++) {
            const result = this.calculateBaseAttributes()
            applyAttributeCaps(result)
            const condMods = this.charModsWithAura.filter(mod => mod.生效?.条件)
            if (this.applyCondition(result, condMods)) continue
            if (!attrApplied) {
                const revisionBeforeBuff = LeveledBuff.propertiesRevision
                const uncappedAttrs = this.getUncappedAttrValues()
                const applied = this.applyBuffAttr(result, uncappedAttrs)
                // 重入写回检测（与 wasm memo.version 检查同口径）：applyBuffAttr 求值经嵌套武器面板
                // 重入属性计算时，内层可能已应用同一批 attr 并推进版本；此时本帧是刷新前快照，
                // 必须按版本变化重算，不能返回旧值
                if (applied || LeveledBuff.propertiesRevision !== revisionBeforeBuff) continue
            }
            attrs = result
            break
        }
        attrs ??= this.calculateBaseAttributes()
        if (nocode) return attrs
        const char = this.char
        const effectCodeBuffs = this.getEffectCodeBuffs()
        if (this.dynamicBuffs.length > 0 || effectCodeBuffs.length > 0) {
            const all = this.getAllWeaponsAttrs()
            // 惰性 MOD 原始属性：仅当 BUFF code 实际访问对应槽位时才汇总
            const modAttrs = this.getModAttrs()
            for (const b of [...this.dynamicBuffs, ...effectCodeBuffs]) {
                // 被已装备 MOD 禁用的 BUFF 不施加 code
                if (this.isBuffDisabled(b)) continue
                if (isFieldConditionalBuff(b)) continue
                const { weapon, ...rest } = b.applyDynamicAttr(char, attrs, this.getAllWeapons(), all, this.enemy, modAttrs)
                attrs = rest
            }
        }
        // 角色属性不持有追伤：动态 code 的裸追伤写入已重定向到武器面板
        return attrs
    }

    /** 聚合角色基础属性（不含上限钳制 / 条件 MOD / attr 表达式刷新 / code 动态 BUFF）。 */
    private calculateBaseAttributes(): CharAttr {
        // 属性求值前先让技能等级跟上三键属性池（BUFF / MOD 变化后无需手动刷新）
        this.ensureSkillLevels()
        const char = this.char
        const bonuses = this.getCharacterBonusVector()

        let attackBonus = bonuses[characterBonusIndex.攻击]
        const attackAdd = bonuses[characterBonusIndex.固定攻击]
        const healthAdd = bonuses[characterBonusIndex.固定生命]
        let healthBonus = bonuses[characterBonusIndex.生命]
        let shieldBonus = bonuses[characterBonusIndex.护盾]
        let defenseBonus = bonuses[characterBonusIndex.防御]
        let sanityBonus = bonuses[characterBonusIndex.神智]
        // 属性攻击（角色攻击乘区）：泛化 `属性攻击` + 本角色元素对应的具体口径 `<元素>属性攻击` 双兼容；
        // mod.data/buff.data 已迁移到具体口径（如 雷属性攻击），泛化兜底兼容旧档/旧包与动态 code（如 法露茜Q 的 `(1+属性攻击)`）
        let elemDamageBonus = bonuses[characterBonusIndex.属性攻击] + this.getTotalBonus(`${this.char.属性}属性攻击`)
        // 计算基础值为1的属性（四个封顶属性与 `原*` 标识符共用同一聚合口径，见 getUncappedCappedAttrTotals）
        let power = 1 + bonuses[characterBonusIndex.技能威力]
        const durability = this.getCappedAttrTotal("技能耐久")
        const efficiency = this.getCappedAttrTotal("技能效益")
        const range = this.getCappedAttrTotal("技能范围")

        let boost = bonuses[characterBonusIndex.昂扬]
        let desperate = bonuses[characterBonusIndex.背水]
        let damageIncrease = bonuses[characterBonusIndex.增伤]
        // 元素专属伤害率：六元素各自独立成桶，MOD属性加权只落在同名键上
        let fireDamageIncrease = bonuses[characterBonusIndex.火属性增伤]
        let waterDamageIncrease = bonuses[characterBonusIndex.水属性增伤]
        let thunderDamageIncrease = bonuses[characterBonusIndex.雷属性增伤]
        let windDamageIncrease = bonuses[characterBonusIndex.风属性增伤]
        let lightDamageIncrease = bonuses[characterBonusIndex.光属性增伤]
        let darkDamageIncrease = bonuses[characterBonusIndex.暗属性增伤]
        // 元素弱点：与敌人抗性同区加算，六元素 + 全属性各自独立成键
        const weaknessKeys = [...ELEMENT_WEAKNESS_KEYS, ALL_ELEMENT_WEAKNESS_KEY] as const
        const weaknessValues = Object.fromEntries(weaknessKeys.map(key => [key, bonuses[characterBonusIndex[key]]])) as Record<
            (typeof weaknessKeys)[number],
            number
        >
        // 物理子类专属伤害率：四类型各自独立成桶（区内累加、独立乘区，结算时按分量物理类型取用）
        let cutDamageIncrease = bonuses[characterBonusIndex.切割增伤]
        let pierceDamageIncrease = bonuses[characterBonusIndex.贯穿增伤]
        let shockDamageIncrease = bonuses[characterBonusIndex.震荡增伤]
        let calamityDamageIncrease = bonuses[characterBonusIndex.灾厄增伤]
        // 追伤不属于角色属性：武器追伤只在武器面板，技能追伤是角色侧独立乘区
        let weaponDamage = bonuses[characterBonusIndex.武器伤害]
        let skillDamage = bonuses[characterBonusIndex.技能伤害]
        // 技能追伤（0 起始）：技能伤害的独立乘区，效果与武器的追加伤害类似
        let skillAdditionalDamage = bonuses[characterBonusIndex.技能追伤]
        const skillSpeed = this.getCappedAttrTotal("技能速度")
        let penetration = bonuses[characterBonusIndex.属性穿透]
        // 赛季增伤（0 起始）：赛季专属伤害率分区，自身累加后作为独立乘区
        let seasonDamageIncrease = bonuses[characterBonusIndex.赛季增伤]
        let imbalanceDamageBonus = bonuses[characterBonusIndex.失衡易伤]
        // 阵营增伤（角色侧：角色槽 MOD + 全局 BUFF；武器槽部分由武器面板叠加，见 calculateWeaponAttributes/calculateDamage）
        const discriminationBonus = bonuses[characterBonusIndex.歧视]
        const beastBonus = bonuses[characterBonusIndex.秽兽增伤]
        const legionBonus = bonuses[characterBonusIndex.军团增伤]
        const forsakenBonus = bonuses[characterBonusIndex.神弃者增伤]
        const heraldBonus = bonuses[characterBonusIndex.神使增伤]
        const huaxuBonus = bonuses[characterBonusIndex.华胥增伤]
        let skillAdd = bonuses[characterBonusIndex.技能倍率加数]
        let summonAttrInheritRatio = 1 + bonuses[characterBonusIndex.召唤物属性继承比例]
        let summonAttackSpeed = bonuses[characterBonusIndex.召唤物攻击速度]
        let summonRange = bonuses[characterBonusIndex.召唤物范围]
        let summonDamage = bonuses[characterBonusIndex.召唤物伤害]
        // 召唤物独立增伤：0起始的增量（1 + 该值 = 召唤物伤害乘区），供「伊薇4溯」等BUFF的code做乘法转化
        let summonIndependentDamage = bonuses[characterBonusIndex.召唤物独立增伤]
        const ignoreDefense = this.getTotalBonus("无视防御")
        const skillIgnoreDefense = this.getTotalBonus("技能无视防御")
        const independentDamageIncrease = this.getTotalBonusMul("独立增伤")
        const skillIndependentDamageIncrease = this.getTotalBonusMul("技能独立增伤")
        const damageReduce = this.getTotalBonusReduce("减伤")
        const skillMultiplierSet = bonuses[characterBonusIndex.技能倍率赋值]
        const skillMultiplier = this.getTotalBonusMul("技能倍率乘数")

        // 转xx 系列属性（0 开始，累加）
        const convertCut = bonuses[characterBonusIndex.转切割]
        const convertPierce = bonuses[characterBonusIndex.转贯穿]
        const convertImpact = bonuses[characterBonusIndex.转震荡]
        const convertCalamity = bonuses[characterBonusIndex.转灾厄]
        const convertFullness = bonuses[characterBonusIndex.转充盈]
        const convertRestraint = bonuses[characterBonusIndex.转属克]
        const convertReverse = bonuses[characterBonusIndex.转属逆]
        // 充盈威力为 1 起始总倍率（与上游 BattleCharAttr.HyperTriggerRate.DefaultValue = 1 对齐）：
        // 基础 1 + 角色 MOD 词条加成（如 56201 充盈·巧击），经公共加成向量汇总
        const fullnessBonus = 1 + bonuses[characterBonusIndex.充盈威力]
        // 技能触发（0 起始）：技能伤害 DOT 触发值（如 充盈·巧力 的 54%/100% 概率）
        const skillTrigger = bonuses[characterBonusIndex.技能触发]
        // 魔灵CD缩减（0 起始）：魔灵支援技能冷却缩减比例，由魔灵潜质（如 敏锐）等提供
        const petCdReduce = bonuses[characterBonusIndex.魔灵CD缩减]
        // 神智回复（0 起始，每 3 秒额外回复量）：BUFF / MOD 的持续性额外回复
        let sanityRegenBonus = bonuses[characterBonusIndex.神智回复]

        // 应用MOD属性加成
        const modAttributeBonus = this.getTotalBonus(`${this.char.属性}MOD属性`)
        if (modAttributeBonus > 0) {
            // 计算狮鹫百首契约者MOD属性加成
            const modsBySeries = this.getElmSeriesCharMods()
            attackBonus += modAttributeBonus * this.getModsBonus(modsBySeries, "攻击")
            healthBonus += modAttributeBonus * this.getModsBonus(modsBySeries, "生命")
            shieldBonus += modAttributeBonus * this.getModsBonus(modsBySeries, "护盾")
            defenseBonus += modAttributeBonus * this.getModsBonus(modsBySeries, "防御")
            sanityBonus += modAttributeBonus * this.getModsBonus(modsBySeries, "神智")
            // 狮鹫/百首/契约者 MOD属性加权：具体口径 `<元素>属性攻击`（新数据）+ 泛化 `属性攻击`（旧包兜底）
            elemDamageBonus +=
                modAttributeBonus *
                (this.getModsBonus(modsBySeries, "属性攻击") + this.getModsBonus(modsBySeries, `${this.char.属性}属性攻击`))
            power += modAttributeBonus * this.getModsBonus(modsBySeries, "技能威力")
            boost += modAttributeBonus * this.getModsBonus(modsBySeries, "昂扬")
            desperate += modAttributeBonus * this.getModsBonus(modsBySeries, "背水")
            damageIncrease += modAttributeBonus * this.getModsBonus(modsBySeries, "增伤")
            fireDamageIncrease += modAttributeBonus * this.getModsBonus(modsBySeries, "火属性增伤")
            waterDamageIncrease += modAttributeBonus * this.getModsBonus(modsBySeries, "水属性增伤")
            thunderDamageIncrease += modAttributeBonus * this.getModsBonus(modsBySeries, "雷属性增伤")
            windDamageIncrease += modAttributeBonus * this.getModsBonus(modsBySeries, "风属性增伤")
            lightDamageIncrease += modAttributeBonus * this.getModsBonus(modsBySeries, "光属性增伤")
            darkDamageIncrease += modAttributeBonus * this.getModsBonus(modsBySeries, "暗属性增伤")
            cutDamageIncrease += modAttributeBonus * this.getModsBonus(modsBySeries, "切割增伤")
            pierceDamageIncrease += modAttributeBonus * this.getModsBonus(modsBySeries, "贯穿增伤")
            shockDamageIncrease += modAttributeBonus * this.getModsBonus(modsBySeries, "震荡增伤")
            calamityDamageIncrease += modAttributeBonus * this.getModsBonus(modsBySeries, "灾厄增伤")
            weaponDamage += modAttributeBonus * this.getModsBonus(modsBySeries, "武器伤害")
            skillDamage += modAttributeBonus * this.getModsBonus(modsBySeries, "技能伤害")
            skillAdditionalDamage += modAttributeBonus * this.getModsBonus(modsBySeries, "技能追伤")
            penetration += modAttributeBonus * this.getModsBonus(modsBySeries, "属性穿透")
            seasonDamageIncrease += modAttributeBonus * this.getModsBonus(modsBySeries, "赛季增伤")
            imbalanceDamageBonus += modAttributeBonus * this.getModsBonus(modsBySeries, "失衡易伤")
            skillAdd += modAttributeBonus * this.getModsBonus(modsBySeries, "技能倍率加数")
            summonAttrInheritRatio += modAttributeBonus * this.getModsBonus(modsBySeries, "召唤物属性继承比例")
            summonAttackSpeed += modAttributeBonus * this.getModsBonus(modsBySeries, "召唤物攻击速度")
            summonRange += modAttributeBonus * this.getModsBonus(modsBySeries, "召唤物范围")
            summonDamage += modAttributeBonus * this.getModsBonus(modsBySeries, "召唤物伤害")
            summonIndependentDamage += modAttributeBonus * this.getModsBonus(modsBySeries, "召唤物独立增伤")
            sanityRegenBonus += modAttributeBonus * this.getModsBonus(modsBySeries, "神智回复")
        }

        // 计算基础属性
        let attack = char.基础攻击 * (1 + attackBonus + this.resonanceGain)
        let health = char.基础生命 * (1 + healthBonus + this.resonanceGain)
        let shield = char.基础护盾 * (1 + shieldBonus + this.resonanceGain)
        let defense = char.基础防御 * (1 + defenseBonus + this.resonanceGain)
        let sanity = char.基础神智 * (1 + sanityBonus)

        attack = attack * (1 + elemDamageBonus) + attackAdd

        // 结果处理
        health = Math.round(health + healthAdd)
        shield = Math.round(shield)
        defense = Math.round(defense)
        sanity = Math.round(sanity)
        attack = Math.round(attack * 100) / 100

        const attrs: CharAttr = {
            // 基础属性
            攻击: attack,
            生命: health,
            护盾: shield,
            防御: defense,
            神智: sanity,
            // 其他属性
            技能威力: power,
            技能耐久: durability,
            技能效益: efficiency,
            技能范围: range,
            昂扬: boost,
            背水: desperate,
            增伤: damageIncrease,
            火属性增伤: fireDamageIncrease,
            水属性增伤: waterDamageIncrease,
            雷属性增伤: thunderDamageIncrease,
            风属性增伤: windDamageIncrease,
            光属性增伤: lightDamageIncrease,
            暗属性增伤: darkDamageIncrease,
            ...weaknessValues,
            切割增伤: cutDamageIncrease,
            贯穿增伤: pierceDamageIncrease,
            震荡增伤: shockDamageIncrease,
            灾厄增伤: calamityDamageIncrease,
            属性攻击: elemDamageBonus,
            武器伤害: weaponDamage,
            技能伤害: skillDamage,
            技能追伤: skillAdditionalDamage,
            独立增伤: independentDamageIncrease,
            技能独立增伤: skillIndependentDamageIncrease,
            属性穿透: penetration,
            赛季增伤: seasonDamageIncrease,
            无视防御: ignoreDefense,
            技能无视防御: skillIgnoreDefense,
            技能速度: skillSpeed,
            失衡易伤: imbalanceDamageBonus,
            歧视: discriminationBonus,
            秽兽增伤: beastBonus,
            军团增伤: legionBonus,
            神弃者增伤: forsakenBonus,
            神使增伤: heraldBonus,
            华胥增伤: huaxuBonus,
            技能倍率加数: skillAdd,
            技能倍率乘数: skillMultiplier,
            召唤物属性继承比例: summonAttrInheritRatio,
            召唤物攻击速度: summonAttackSpeed,
            召唤物范围: summonRange,
            召唤物伤害: summonDamage,
            召唤物独立增伤: summonIndependentDamage,
            减伤: damageReduce,
            技能倍率赋值: skillMultiplierSet,
            有效生命: (health / (1 - defense / (300 + defense)) + shield) / (1 - damageReduce),
            // 转xx 系列属性
            转切割: convertCut,
            转贯穿: convertPierce,
            转震荡: convertImpact,
            转灾厄: convertCalamity,
            转充盈: convertFullness,
            转属克: convertRestraint,
            转属逆: convertReverse,
            // 充盈威力为 1 起始总倍率：基础 1 + 角色 MOD 加成（向量汇总），武器转化部分由 calculateWeaponAttributes 累加
            充盈威力: fullnessBonus,
            技能触发: skillTrigger,
            // 魔灵CD：按所选魔灵主动技原始冷却折算成秒（未选魔灵时为 0），缩减上限 100% 避免负冷却
            魔灵CD: Math.max(0, this.petBaseCd * (1 - Math.max(0, Math.min(1, petCdReduce)))),
            // 魔灵CD缩减：缩减比例本身（钳制在 [0,1]）
            魔灵CD缩减: Math.max(0, Math.min(1, petCdReduce)),
            // 神智回复总量（每 3 秒）：自然回复 + BUFF / MOD 持续性额外回复
            神智回复: sanityRegenBonus + 2 + Math.floor(sanity / 200),
            // 技能等级加成：属性值 = 加成池（实例加成 + BUFF / MOD 同名键），不是最终等级
            E技能等级: bonuses[characterBonusIndex.E技能等级],
            Q技能等级: bonuses[characterBonusIndex.Q技能等级],
            P技能等级: bonuses[characterBonusIndex.P技能等级],
        }
        return attrs
    }

    /**
     * 根据当前最终角色属性刷新 BUFF 的动态属性字段。
     * @param attrs 当前角色属性（已套上限）
     * @param uncappedAttrs 上限前合计（`原技能范围` 等标识符的取值来源）
     * @returns 是否发生字段变更
     */
    private applyBuffAttr(attrs: CharAttr, uncappedAttrs: Record<string, number>) {
        let changed = false
        const weaponFullness = this.getWeaponFullnessTotal()
        this.buffs.forEach(buff => {
            changed = this.applyBuffAttrValue(buff, attrs, uncappedAttrs, weaponFullness) || changed
        })
        return changed
    }

    /**
     * 按当前构筑上下文刷新单个 BUFF 的动态属性字段。
     * @param buff 目标BUFF
     * @param attrs 当前角色属性（已套上限，角色侧口径）
     * @param uncappedAttrs 上限前合计；缺省时按当前构筑重算
     * @param weaponFullness 武器转化带来的充盈威力增量；缺省时按当前构筑重算
     * @returns 是否发生字段变更
     */
    public applyBuffAttrValue(
        buff: LeveledBuff,
        attrs = this.calculateAttributes(true),
        uncappedAttrs = this.getUncappedAttrValues(),
        weaponFullness = this.getWeaponFullnessTotal()
    ) {
        // attr 表达式按「不含该 BUFF 自身贡献」的属性求值：转化类词条（范围→威力）需要在同一轮
        // 读到自身生效前的面板值；封顶属性回放后重新取上限，`原*` 则直接回放到未截断合计。
        // 充盈威力是角色属性，武器触发溢出转化在 calculateWeaponAttributes 才累加；
        // 这里补上该增量，使 `7*充盈威力` 这类表达式与伤害结算读到同一最终值。
        const context: Record<string, number> = {
            ...attrs,
            ...uncappedAttrs,
            充盈威力: (attrs.充盈威力 ?? 1) + weaponFullness,
        }
        for (const key of CAPPED_SKILL_ATTRS) {
            const ownValue = buff.getAttrValue(key)
            if (typeof ownValue === "number" && typeof context[key] === "number") {
                context[key] = Math.min(ATTR_LIMITS[key], context[key] - ownValue)
            }
        }
        for (const [rawKey, rawValue] of Object.entries(uncappedAttrs)) {
            const ownValue = buff.getAttrValue(rawKey.slice(1))
            if (typeof ownValue === "number") context[rawKey] = rawValue - ownValue
        }
        return buff.applyAttr(attrs, expression => this.evaluateAST(expression, context as unknown as CharAttr))
    }

    /**
     * 单个封顶属性的上限前合计（基准 1）：公共加成 + MOD属性加权。
     * `calculateAttributes` 的初值与 `原*` 标识符共用这一唯一定义，避免两处口径漂移。
     * @param key 封顶属性名（技能效益 / 技能耐久 / 技能范围 / 技能速度）
     * @returns 未截断合计
     */
    private getCappedAttrTotal(key: (typeof CAPPED_SKILL_ATTRS)[number]): number {
        const modAttributeBonus = this.getTotalBonus(`${this.char.属性}MOD属性`)
        if (modAttributeBonus <= 0) return 1 + this.getTotalBonus(key)
        const modsBySeries = this.charMods.filter((mod): mod is LeveledMod => mod !== null && CharBuild.elmSeries.includes(mod.系列))
        return 1 + this.getTotalBonus(key) + modAttributeBonus * this.getModsBonus(modsBySeries, key)
    }

    /**
     * 上限前合计（基准 1）：供 `原技能效益` / `原技能耐久` / `原技能范围` / `原技能速度` 标识符求值。
     * @returns 四个封顶属性的未截断合计
     */
    public getUncappedAttrValues(): Record<string, number> {
        const values: Record<string, number> = {}
        for (const key of CAPPED_SKILL_ATTRS) values[`原${key}`] = this.getCappedAttrTotal(key)
        return values
    }

    /**
     * 返回已刷新动态属性字段的 BUFF 副本，用于展示和收益预览。
     * @param buff 目标BUFF
     * @returns 刷新后的BUFF副本
     */
    public prepareBuff(buff: LeveledBuff) {
        const prepared = buff.clone()
        // 无动态表达式的 BUFF：applyAttr 无字段可刷，跳过默认上下文的整轮属性重算
        if (prepared.hasDynamicAttr) this.applyBuffAttrValue(prepared)
        return prepared
    }

    public applyCondition(attrs: CharAttr, mods: LeveledMod[]) {
        const conditionValues = this.getConditionValues()
        let changed = false
        mods.forEach(mod => {
            changed = mod.applyCondition(attrs, this.charModsWithAura, conditionValues) || changed
        })
        return changed
    }

    /**
     * 统计“melee + ranged + skill + 队友”武器类别数量，供条件MOD计算动态倍率。
     * 空武器槽位（未装备）不参与类别计数。
     */
    private getConditionValues() {
        const conditionValues: Record<string, number> = {}
        const weapons: (LeveledWeapon | LeveledSkillWeapon)[] = []
        if (!this.meleeWeapon.isEmpty) {
            weapons.push(this.meleeWeapon)
        }
        if (!this.rangedWeapon.isEmpty) {
            weapons.push(this.rangedWeapon)
        }
        /**
         * 同律武器存在继承关系时，不应在武器类别计数中额外算作一个独立武器。
         */
        if (this.skillWeapon && !this.skillWeapon.inherit) {
            weapons.push(this.skillWeapon)
        }
        for (const weapon of weapons) {
            const category = weapon?.类别
            if (!category) continue
            conditionValues[category] = (conditionValues[category] || 0) + 1
        }
        for (const category of this.teamWeaponCategories) {
            conditionValues[category] = (conditionValues[category] || 0) + 1
        }
        return conditionValues
    }

    /**
     * 获取参与充盈威力汇总的武器集合（近战/远程/同律非继承）。
     * 真值 FillHyperTriggerRateInfo 只有近战/远程两槽；非继承同律作为社区扩展保留（待 Layer 确认）。
     * 同律武器继承近战/远程时复用被继承武器面板，不重复计入；空武器槽位（未装备）不参与汇总。
     * @returns 武器集合
     */
    private getAllFullnessWeapons(): (LeveledWeapon | LeveledSkillWeapon)[] {
        const weapons: (LeveledWeapon | LeveledSkillWeapon)[] = []
        if (!this.meleeWeapon.isEmpty) {
            weapons.push(this.meleeWeapon)
        }
        if (!this.rangedWeapon.isEmpty) {
            weapons.push(this.rangedWeapon)
        }
        if (this.skillWeapon && !this.skillWeapon.inherit) {
            weapons.push(this.skillWeapon)
        }
        return weapons
    }

    /**
     * 解析继承型同律武器：继承型同律不持有独立面板，一律返回被继承的普通武器实例。
     * 解析之后的加成/面板计算完全走普通武器口径（基础值、MOD 槽位、`普通*`/近战·远程前缀），
     * `同律*` 前缀加成对继承型同律不生效。
     * @param weapon 武器（可能为继承型同律）
     * @returns 实际参与计算的武器
     */
    private resolveInheritWeapon(weapon: LeveledWeapon | LeveledSkillWeapon) {
        const inherit = (weapon as LeveledSkillWeapon).inherit
        return inherit ? (inherit === "melee" ? this.meleeWeapon : this.rangedWeapon) : weapon
    }

    /**
     * 计算单个武器的触发率与充盈转化。
     * 触发率数值允许溢出（不钳制 100% 上限），加成逻辑与 calculateWeaponAttributes 保持一致。
     * @param weapon 武器
     * @param panelSource 调用点显式声明的面板来源
     * @returns 触发率与充盈转化
     */
    private getWeaponFullness(weapon: LeveledWeapon | LeveledSkillWeapon, panelSource?: WeaponPanelSource) {
        weapon = this.resolveInheritWeapon(weapon)
        const ordinaryPrefix = this.getOrdinaryPanelPrefix(weapon, panelSource)
        const prefix = weapon.类型
        let triggerRateBonus = this.getWeaponPanelBonus("触发", prefix, ordinaryPrefix)
        if (prefix.startsWith("同律")) {
            const lowerPrefix = prefix.substring(2)
            // 前缀降级仅对 BUFF/武器效果生效；近战/远程 MOD 不随降级穿透到同律武器
            triggerRateBonus += this.getTotalBonus(`${lowerPrefix}触发`, lowerPrefix, { includeMods: false })
        }
        const triggerRate = Math.round(weapon.基础触发 * (1 + triggerRateBonus) * 100) / 100
        // 充盈转化包含每把武器固定的基础转化 1，再叠加对应作用域的 MOD 转化。
        const conversionRate = 1 + this.getTotalBonus("充盈转化", prefix)
        return { triggerRate, conversionRate }
    }

    /**
     * 各武器触发率溢出 100% 的部分 × 充盈转化的合计（角色充盈威力的武器转化项）。
     * 作为唯一汇总口径，供 calculateWeaponAttributes 与 attr 表达式求值共用。
     * 公开供批量展示求值（构筑页求值包）共享上下文，避免逐条 BUFF 重算。
     * @returns 武器转化合计
     */
    public getWeaponFullnessTotal(): number {
        let total = 0
        for (const weapon of this.getAllFullnessWeapons()) {
            const { triggerRate, conversionRate } = this.getWeaponFullness(weapon, this.panelSourceOf(weapon))
            total += Math.max(0, triggerRate - 1) * conversionRate
        }
        return total
    }

    /**
     * 获取各武器对角色充盈威力的武器转化来源，用于充盈威力来源明细展示。
     * 与 calculateWeaponAttributes 的汇总逻辑保持一致：贡献值 = 触发率溢出 100% 的部分 × 该武器充盈转化。
     * @returns 武器转化来源列表（武器、溢出触发率、充盈转化率、贡献值）
     */
    public getFullnessWeaponSources(): {
        weapon: LeveledWeapon | LeveledSkillWeapon
        triggerRate: number
        conversionRate: number
        value: number
    }[] {
        return this.getAllFullnessWeapons().map(w => {
            const { triggerRate, conversionRate } = this.getWeaponFullness(w, this.panelSourceOf(w))
            return { weapon: w, triggerRate, conversionRate, value: Math.max(0, triggerRate - 1) * conversionRate }
        })
    }

    /**
     * 计算单个武器的攻速与召唤物攻击速度转化。
     * 攻速加成逻辑与 calculateWeaponAttributes 保持一致（含 200% 上限），供召唤物攻速转化汇总使用。
     * @param weapon 武器
     * @param panelSource 调用点显式声明的面板来源
     * @returns 攻速与召唤物攻击速度转化
     */
    private getWeaponSummonSpeed(weapon: LeveledWeapon | LeveledSkillWeapon, panelSource?: WeaponPanelSource) {
        weapon = this.resolveInheritWeapon(weapon)
        const ordinaryPrefix = this.getOrdinaryPanelPrefix(weapon, panelSource)
        const prefix = weapon.类型
        let attackSpeedBonus = this.getWeaponPanelBonus("攻速", prefix, ordinaryPrefix)
        if (prefix.startsWith("同律")) {
            const lowerPrefix = prefix.substring(2)
            // 前缀降级仅对 BUFF/武器效果生效；近战/远程 MOD 不随降级穿透到同律武器
            attackSpeedBonus += this.getTotalBonus(`${lowerPrefix}攻速`, lowerPrefix, { includeMods: false })
        }
        const attackSpeed = (weapon.射速 || 1) * (1 + Math.min(attackSpeedBonus, ATTR_LIMITS.攻速 - 1))
        const conversionRate = this.getTotalBonus("召唤物攻击速度转化", prefix)
        return { attackSpeed, conversionRate }
    }

    // 计算武器属性
    /**
     * 计算武器面板。
     * @param weapon 目标武器（继承型同律会解析到被继承的普通武器）
     * @param nocode 跳过 code 型动态 BUFF
     * @param nochar 跳过角色侧汇总（只取 .weapon 面板）
     * @param opts.panelSource 调用点显式声明的面板来源（同律槽传 "skill"），未传时按实例/类型兜底
     */
    public calculateWeaponAttributes(
        weapon = this.selectedWeapon || (this.selectedSkill?.召唤物 && this.meleeWeapon),
        nocode = false,
        nochar = false,
        opts?: { panelSource?: WeaponPanelSource }
    ): CharAttr & { weapon?: WeaponAttr } {
        const char = this.char
        let attrs: CharAttr & { weapon?: WeaponAttr } = nochar ? ({} as any) : this.calculateAttributes(true) // code因为底下会算 所以角色属性不需要计算了

        if (weapon) {
            // 继承型同律不持有独立面板：直接解析为被继承的普通武器，
            // 后续全部走普通武器口径（基础值、MOD 槽位、近战/远程与 `普通*` 前缀加成），
            // `同律*` 前缀加成不进入继承型同律面板。
            const inheritWeapon = weapon
            weapon = this.resolveInheritWeapon(weapon)
            // 面板来源按解析后的普通武器确定；解析前调用点传入的 "skill" 不适用于继承型同律
            const panelSource = inheritWeapon === weapon ? opts?.panelSource : undefined
            const ordinaryPrefix = this.getOrdinaryPanelPrefix(weapon, panelSource)
            const prefix = weapon.类型
            // 武器攻击加成按容器桶分两层（上游裁决矩阵：桶1 Default / 桶2 GlobalATK 异桶连乘，同桶加算）：
            // 桶1（独立乘区，展示为 (*)）= 升华「基础攻击力」词缀 + 武器分型 MOD（`物理` / `<伤害类型>攻击`）；
            // 桶2 = 精确 ATK（裸 `攻击` 与作用域合成键，如 MOD「攻势」），与桶1 连乘、不稀释。
            let attackBonus = this.getWeaponPanelBonus("攻击", prefix, ordinaryPrefix)
            // 武器物理加成：泛化 `物理`（旧口径兜底）+ 按武器伤害类型匹配的具体口径 `<切割|贯穿|震荡>攻击`；
            // mod.data 已迁移到具体口径（如 切割攻击），限定与伤害类型一致时命中（见 isModSlotCompatible）
            const damageTypeAttack = (weapon as LeveledWeapon).伤害类型 ? `${(weapon as LeveledWeapon).伤害类型}攻击` : undefined
            let baseAttackBonus =
                this.getWeaponBaseAttackBonus(prefix, ordinaryPrefix) +
                this.getTotalBonus("物理", prefix) +
                (damageTypeAttack ? this.getTotalBonus(damageTypeAttack, prefix) : 0)
            let critRateBonus = this.getWeaponPanelBonus("暴击", prefix, ordinaryPrefix)
            let critDamageBonus = this.getWeaponPanelBonus("暴伤", prefix, ordinaryPrefix)
            let triggerRateBonus = this.getWeaponPanelBonus("触发", prefix, ordinaryPrefix)
            let attackSpeedBonus = this.getWeaponPanelBonus("攻速", prefix, ordinaryPrefix)
            let multiShotBonus = this.getWeaponPanelBonus("多重", prefix, ordinaryPrefix)
            let damageIncrease = this.getWeaponPanelBonus("增伤", prefix, ordinaryPrefix)
            let reloadTimeBonus = this.getWeaponPanelBonus("装填", prefix, ordinaryPrefix)
            let magazineBonus = this.getWeaponPanelBonus("弹匣", prefix, ordinaryPrefix)
            let ammoBonus = this.getWeaponPanelBonus("弹药", prefix, ordinaryPrefix)
            // 追伤六分量：面板分别汇总（含 MOD属性类加成），聚合仅由分量求和产生；
            // `自属性追伤` 已在来源表按角色自身元素折叠进对应分量，不再单独成键
            const chaseDamages = Object.fromEntries(ADDITIONAL_DAMAGE_ELEMENT_KEYS.map(key => [key, this.getTotalBonus(key)])) as Record<
                (typeof ADDITIONAL_DAMAGE_ELEMENT_KEYS)[number],
                number
            >
            const charChaseKey = `${this.char.属性}属性追伤`
            let weaponDamageMul = this.getWeaponPanelBonus("武器倍率", prefix, ordinaryPrefix)
            // 独立增伤各自成乘区：`<prefix>独立增伤`、`普通<prefix>独立增伤` 与裸 `独立增伤` 分别一个因子。
            // 普通前缀不得加性并进前缀因子（(1+a+b) 会把两个独立乘区折叠成一个）。
            const prefixIndependent = this.getWeaponPanelMulBonuses("独立增伤", prefix, ordinaryPrefix)
            let independentDamageIncrease =
                (1 + prefixIndependent.prefixValue) *
                    (1 + prefixIndependent.ordinaryValue) *
                    (1 + this.getTotalBonusMul("独立增伤", prefix)) -
                1

            const modAttributeBonus = this.getTotalBonus(`${this.char.属性}MOD属性`)
            if (modAttributeBonus > 0) {
                const modsBySeries = this.getElmSeriesCharMods()
                ADDITIONAL_DAMAGE_ELEMENT_KEYS.forEach(key => {
                    // MOD 原始词条不走来源表：`自属性追伤` 词条按角色元素并入对应分量的加权
                    const selfWeighted = key === charChaseKey ? this.getModsBonus(modsBySeries, "自属性追伤") : 0
                    chaseDamages[key] += modAttributeBonus * (this.getModsBonus(modsBySeries, key) + selfWeighted)
                })
            }

            if (prefix.startsWith("同律")) {
                const lowerPrefix = prefix.substring(2)
                // 前缀降级仅对 BUFF/武器效果生效；近战/远程 MOD 不随降级穿透到同律武器（MOD 只作用于自身槽位）
                const excludeMods = { includeMods: false }
                attackBonus += this.getTotalBonus(`${lowerPrefix}攻击`, lowerPrefix, excludeMods)
                baseAttackBonus += this.getTotalBonus(`${lowerPrefix}基础攻击`, lowerPrefix, excludeMods)
                critRateBonus += this.getTotalBonus(`${lowerPrefix}暴击`, lowerPrefix, excludeMods)
                critDamageBonus += this.getTotalBonus(`${lowerPrefix}暴伤`, lowerPrefix, excludeMods)
                triggerRateBonus += this.getTotalBonus(`${lowerPrefix}触发`, lowerPrefix, excludeMods)
                attackSpeedBonus += this.getTotalBonus(`${lowerPrefix}攻速`, lowerPrefix, excludeMods)
                damageIncrease += this.getTotalBonus(`${lowerPrefix}增伤`, lowerPrefix, excludeMods)
                multiShotBonus += this.getTotalBonus(`${lowerPrefix}多重`, lowerPrefix, excludeMods)
                reloadTimeBonus += this.getTotalBonus(`${lowerPrefix}装填`, lowerPrefix, excludeMods)
                magazineBonus += this.getTotalBonus(`${lowerPrefix}弹匣`, lowerPrefix, excludeMods)
                ammoBonus += this.getTotalBonus(`${lowerPrefix}弹药`, lowerPrefix, excludeMods)
                weaponDamageMul += this.getTotalBonus(`${lowerPrefix}武器倍率`, lowerPrefix, excludeMods)
                independentDamageIncrease =
                    (1 + independentDamageIncrease) * (1 + this.getTotalBonusMul(`${lowerPrefix}独立增伤`, lowerPrefix, excludeMods)) - 1
            }

            // 攻速上限（面板 1 起始，加成部分上限 = 上限值 - 1）
            attackSpeedBonus = Math.min(attackSpeedBonus, ATTR_LIMITS.攻速 - 1)

            let atkRatio = 1
            // 角色精通：ExcelWeaponRate=0.2 入桶 3（RefreshExcelWeaponRate），普通/同律/继承型统一 1.2。
            // 1.4 无 client 机制出口，属测量混淆（同律恒命中精通，容易把 1.2 基线算成额外增幅）。
            if (this.isWeaponCategoryMastered(weapon)) {
                atkRatio = 1.2
            }
            // 计算武器属性（桶1 与桶2 异桶连乘，精通独立一层）
            let attack = weapon.基础攻击 * (1 + baseAttackBonus) * (1 + attackBonus) * atkRatio
            const critRate = weapon.基础暴击 * (1 + critRateBonus)
            let critDamage = weapon.基础暴伤 * (1 + critDamageBonus)
            let triggerRate = weapon.基础触发 * (1 + triggerRateBonus)
            let attackSpeed = (weapon.射速 || 1) * (1 + attackSpeedBonus)
            const reloadTime = (weapon.基础装填 || 0) / (1 + reloadTimeBonus)
            const magazine = (weapon.基础弹匣 || 0) * (1 + magazineBonus)
            const ammo = ((weapon as LeveledWeapon).基础弹药 || 0) * (1 + ammoBonus)

            let multiShot = Math.min(1 + multiShotBonus, ATTR_LIMITS.多重)

            // 触发率数值允许溢出（可超过 100%）：溢出部分由 calculateWeaponDamage 封顶触发效果，
            // 并在下方按该武器作用域的充盈转化转为角色的充盈威力，因此此处不设上限。
            // 暴击率是「等级期望」输入：两位小数只用于展示，计算面板保留 Rate 段精度。
            attack = Math.round(attack * 100) / 100
            critDamage = Math.round(critDamage * 100) / 100
            triggerRate = Math.round(triggerRate * 100) / 100
            attackSpeed = Math.round(attackSpeed * 100) / 100
            multiShot = Math.round(multiShot * 100) / 100
            independentDamageIncrease = Math.round(independentDamageIncrease * 1000) / 1000

            const totalAdditionalDamage = ADDITIONAL_DAMAGE_ELEMENT_KEYS.reduce((sum, key) => sum + chaseDamages[key], 0)
            const weaponAttrs: WeaponAttr = {
                攻击: attack,
                暴击: critRate,
                暴伤: critDamage,
                触发: triggerRate,
                攻速: attackSpeed,
                多重: multiShot,
                增伤: damageIncrease,
                独立增伤: independentDamageIncrease,
                // 键序即 ADDITIONAL_DAMAGE_ELEMENT_KEYS 插入序（火水雷风光暗）
                ...chaseDamages,
                // 动态 code 的 `weaponAttr.自属性追伤` 读写靠这个 0 值种子承接（避免 undefined 算术产生 NaN）；
                // 面板输出前由 foldSelfAdditionalDamage 折进角色元素分量并移除该键
                自属性追伤: 0,
                追加伤害: totalAdditionalDamage,
                // 追伤种类（只读内部计数）：非零六元素分量种数，随聚合同口径维护
                [CHASE_TYPE_COUNT_KEY]: countAdditionalDamageTypes(chaseDamages),
                装填: reloadTime,
                弹匣: magazine,
                弹药: ammo,
                武器倍率: weaponDamageMul,
                // 充盈转化（武器属性）：该武器作用域（角色槽 + 该武器槽）MOD 充盈转化词条之和
                充盈转化: 1 + this.getTotalBonus("充盈转化", prefix),
                // 召唤物转化（武器属性）：与充盈转化同理，该武器作用域（角色槽 + 该武器槽）转化词条之和
                召唤物攻击速度转化: this.getTotalBonus("召唤物攻击速度转化", prefix),
                召唤物范围转化: this.getTotalBonus("召唤物范围转化", prefix),
                // 阵营增伤（武器面板：该武器槽 MOD，角色侧已计入 attrs；武器作用域下不吃共享池，见 getTotalBonus）
                歧视: this.getTotalBonus("歧视", prefix),
                秽兽增伤: this.getTotalBonus("秽兽增伤", prefix),
                军团增伤: this.getTotalBonus("军团增伤", prefix),
                神弃者增伤: this.getTotalBonus("神弃者增伤", prefix),
                神使增伤: this.getTotalBonus("神使增伤", prefix),
                华胥增伤: this.getTotalBonus("华胥增伤", prefix),
            }
            attrs.weapon = weaponAttrs
        }
        // nochar 调用方（getAllWeaponsAttrs / getAllWeaponSkillsAttrs）只取 .weapon 面板，
        // 下面的角色侧汇总（充盈威力 / 召唤物转化）会写进一个随即被丢弃的 attrs，故直接跳过。
        if (nochar) return attrs
        // 充盈威力（角色属性，1 起始总倍率）= 基础 1 + 角色 MOD 加成 + Σ 所有武器（近战/远程/同律非继承）溢出触发 × 该武器充盈转化。
        // 各武器的转化率只作用于该武器自身溢出的触发率，不跨武器累加转化率。
        attrs.充盈威力 = (attrs.充盈威力 ?? 1) + this.getWeaponFullnessTotal()
        // 召唤物转化（角色属性）汇总，仿充盈转化范式：转化词条在武器作用域，转化结果计入角色属性。
        // 召唤物绑定近战武器，攻速转化以近战武器攻速全额为来源（如攻速 1.75 × 转化 0.495）；范围转化以角色技能范围为来源（由 LeveledSkill 公式应用技能范围）。
        // 近战槽位为空武器（未装备）时不存在攻速来源，跳过转化避免空占位（射速兜底 1）产生虚假加成。
        if (this.meleeWeapon && !this.meleeWeapon.isEmpty) {
            const { attackSpeed, conversionRate } = this.getWeaponSummonSpeed(this.meleeWeapon, "ordinary")
            attrs.召唤物攻击速度 = (attrs.召唤物攻击速度 || 0) + Math.max(0, attackSpeed) * conversionRate
            attrs.召唤物范围 = (attrs.召唤物范围 || 0) + this.getTotalBonus("召唤物范围转化", "近战")
        }
        if (nocode) {
            // 裸面板（不走动态 code）同样在输出前折叠：面板不携带 `自属性追伤`
            if (attrs.weapon) finalizeAdditionalDamagePanel(attrs.weapon, char.属性)
            return attrs
        }

        const effectCodeBuffs = this.getEffectCodeBuffs()
        if (this.dynamicBuffs.length > 0 || effectCodeBuffs.length > 0) {
            // TODO: 没做其他武器属性的code计算, 可能有问题 不过递归太多次也很麻烦
            const all = this.getAllWeaponsAttrs(weapon, attrs.weapon)
            // 惰性 MOD 原始属性：仅当 BUFF code 实际访问对应槽位时才汇总
            const modAttrs = this.getModAttrs()
            for (const b of [...this.dynamicBuffs, ...effectCodeBuffs]) {
                // 被已装备 MOD 禁用的 BUFF 不施加 code
                if (this.isBuffDisabled(b)) continue
                // 条件codeBUFF（技能/tag限定）不并入全局属性，改由字段级条件合并应用
                if (isFieldConditionalBuff(b)) continue
                attrs = b.applyDynamicAttr(char, attrs, this.getAllWeapons(weapon), all, this.enemy, modAttrs)
            }
        }
        // 与 calculateAttributes 同口径：code 全部生效后再套属性上限
        applyAttributeCaps(attrs)
        // `自属性追伤` 是输入侧别名：动态 code 对面板的写入在输出前折进角色元素分量，
        // 面板不携带该键（角色/武器面板只显示具体元素的追伤）
        if (attrs.weapon) finalizeAdditionalDamagePanel(attrs.weapon, char.属性)
        return attrs
    }

    getAllWeapons(weapon = this.selectedWeapon) {
        return [weapon, this.meleeWeapon, this.rangedWeapon, this.skillWeapon]
    }

    /**
     * 获取所有武器属性
     * @param props 武器属性
     * @param minus 是否减去属性
     * @param weapon 当前武器
     * @param weaponAttrs 当前武器属性
     * @returns 所有武器属性
     */
    getAllWeaponsAttrs(weapon?: LeveledWeapon | LeveledSkillWeapon, weaponAttrs?: WeaponAttr) {
        // 继承型同律的槽位 3 面板与被继承槽位逐项一致，由后段的槽位别名直接复用，
        // 跳过一次完整面板计算（该计算结果必定被别名覆盖，纯浪费）
        const inheritIdx = this.skillWeapon?.inherit ? (this.skillWeapon.inherit === "melee" ? 1 : 2) : -1
        const slots = this.getAllWeapons(weapon).map((w, index) =>
            w && !(index === 3 && inheritIdx > 0 && w !== weapon)
                ? w.名称 === weapon?.名称
                    ? { weapon: weaponAttrs }
                    : this.calculateWeaponAttributes(w, true, true, { panelSource: this.panelSourceOf(w) })
                : undefined
        )
        const panels = slots.map(a => a?.weapon)
        // 继承型同律不持有独立面板：同律槽位（3）与被继承的普通武器槽位指向同一个面板对象，
        // 动态 code 对 skillWeaponAttr 的读写与 meleeWeaponAttr/rangedWeaponAttr 是同一个对象。
        // 选中武器落在任一关联槽位时，两个关联槽位统一引用选中面板（即动态 code 实际改写的 attrs.weapon）。
        if (this.skillWeapon?.inherit) {
            const ordinaryIdx = this.skillWeapon.inherit === "melee" ? 1 : 2
            if (weaponAttrs && (panels[ordinaryIdx] === weaponAttrs || panels[3] === weaponAttrs)) {
                panels[ordinaryIdx] = weaponAttrs
                panels[3] = weaponAttrs
            } else if (panels[3]) {
                panels[3] = panels[ordinaryIdx]
            }
        }
        return panels
    }

    getAllWeaponsByBase() {
        const map = new Map<string, LeveledWeapon | LeveledSkillWeapon>([
            ["远程", this.rangedWeapon],
            ["近战", this.meleeWeapon],
        ])
        if (this.skillWeapon) {
            map.set("同律", this.skillWeapon)
        }
        map.set("melee", map.get("近战")!)
        map.set("ranged", map.get("远程")!)
        if (map.has("同律")) map.set("skill", map.get("同律")!)
        this.weaponSkills.forEach(ws => {
            if (ws.武器 && map.has(ws.武器.slice(0, 2))) {
                map.set(ws.名称, map.get(ws.武器.slice(0, 2))!)
            }
        })
        return map
    }

    getAllWeaponSkillsAttrs() {
        const map = new Map([
            ["远程", this.calculateWeaponAttributes(this.rangedWeapon, true, true, { panelSource: "ordinary" }).weapon],
            ["近战", this.calculateWeaponAttributes(this.meleeWeapon, true, true, { panelSource: "ordinary" }).weapon],
        ])
        if (this.skillWeapon) {
            // 继承型同律不持有独立面板：直接引用被继承武器的普通面板对象，
            // 动态 code 对 `skillWeaponAttr` 的读写与近战/远程面板是同一个对象。
            if (this.skillWeapon.inherit) {
                map.set("同律", map.get(this.skillWeapon.inherit === "melee" ? "近战" : "远程")!)
            } else {
                map.set("同律", this.calculateWeaponAttributes(this.skillWeapon, true, true, { panelSource: "skill" }).weapon)
            }
        }
        map.set("melee", map.get("近战")!)
        map.set("ranged", map.get("远程")!)
        if (map.has("同律")) map.set("skill", map.get("同律")!)
        this.weaponSkills.forEach(ws => {
            if (ws.武器 && map.has(ws.武器.slice(0, 2))) {
                map.set(ws.名称, map.get(ws.武器.slice(0, 2)))
            }
        })
        return map
    }

    /**
     * 将细分武器前缀收敛到装备槽位，用于 MOD/武器归属过滤。
     * `普通近战/普通远程` 是普通面板专属前缀（继承型同律面板同为普通面板），
     * 归入近战/远程作用域后不进入非继承的同律面板；非继承同律面板也不主动查询 `普通*`。
     * @param prefix 属性前缀
     * @returns 装备槽位前缀
     */
    private getAttributePrefixScope(prefix = "角色") {
        // 纯字符串映射，且输入集合有限（属性名 + 槽位前缀）：缓存后每次汇总省下数次 startsWith。
        // 采样显示该函数占据了属性汇总相当一部分时间，而它本身没有任何构筑依赖。
        const cached = attributePrefixScopeCache.get(prefix)
        if (cached !== undefined) return cached
        let scope = prefix
        if (prefix.startsWith("普通近战")) scope = "近战"
        else if (prefix.startsWith("普通远程")) scope = "远程"
        else if (prefix.startsWith("同律近战")) scope = "同律近战"
        else if (prefix.startsWith("同律远程")) scope = "同律远程"
        else if (prefix.startsWith("近战")) scope = "近战"
        else if (prefix.startsWith("远程")) scope = "远程"
        attributePrefixScopeCache.set(prefix, scope)
        return scope
    }

    /**
     * 判断BUFF属性是否匹配当前属性作用域。
     * @param attribute 属性名
     * @param prefixScope 当前属性作用域
     * @returns 是否应参与汇总
     */
    private isBuffAttributeInScope(attribute: string, prefixScope: string) {
        const attributeScope = this.getAttributePrefixScope(attribute)
        if (attributeScope === "近战" || attributeScope === "远程" || attributeScope.startsWith("同律")) {
            return prefixScope === attributeScope
        }
        return true
    }

    /**
     * 解析面板来源：继承型同律武器恒为普通面板（继承只换基础武器，
     * 面板与加成口径完全取被继承的普通武器）；否则优先采用调用点显式传入的值，
     * 缺省时按武器实例判定，最后按武器自身类型前缀兜底（兼容裸对象反序列化）。
     * @param weapon 解析继承前的武器
     * @param panelSource 调用点显式声明的面板来源
     * @returns 面板来源
     */
    private resolvePanelSource(weapon: LeveledWeapon | LeveledSkillWeapon, panelSource?: WeaponPanelSource): WeaponPanelSource {
        if ((weapon as LeveledSkillWeapon).inherit) return "ordinary"
        if (panelSource) return panelSource
        if (weapon instanceof LeveledSkillWeapon) return "skill"
        return weapon.类型.startsWith("同律") ? "skill" : "ordinary"
    }

    /**
     * 按武器所在槽位确定面板来源：同律槽（非继承型）为 "skill"，近战/远程槽与继承型同律为 "ordinary"。
     * 遍历多把武器的调用点用它显式传入来源，避免依赖 `weapon.类型` 推断。
     * @param weapon 武器
     * @returns 面板来源
     */
    private panelSourceOf(weapon?: LeveledWeapon | LeveledSkillWeapon): WeaponPanelSource {
        return weapon && weapon === this.skillWeapon && !(weapon as LeveledSkillWeapon).inherit ? "skill" : "ordinary"
    }

    /**
     * 解析普通武器面板的专属前缀（`普通近战` / `普通远程`）。
     * `普通<prefix><attr>` 只加成普通武器面板；继承型同律在入口已解析为被继承武器（见 resolveInheritWeapon），
     * 自然以普通面板口径读取，非继承的同律面板不读取 `普通*`。
     * @param weapon 武器（调用点已按 resolveInheritWeapon 解析继承）
     * @param panelSource 调用点显式声明的面板来源
     * @returns 普通面板专属前缀；非继承的同律面板返回 undefined
     */
    private getOrdinaryPanelPrefix(weapon: LeveledWeapon | LeveledSkillWeapon, panelSource?: WeaponPanelSource) {
        if (this.resolvePanelSource(weapon, panelSource) === "skill") return undefined
        const prefix = weapon.类型
        return prefix === "近战" || prefix === "远程" ? `普通${prefix}` : undefined
    }

    /**
     * 汇总武器面板单个属性基名的加成：`<prefix><base>` + 裸 `<base>`，
     * 普通面板（含继承型同律）额外追加 `普通<prefix><base>`；非继承的同律面板传 undefined 不读取 `普通*`。
     * @param attribute 属性基名（攻击/暴击/触发等）
     * @param prefix 武器作用域前缀
     * @param ordinaryPrefix 普通面板专属前缀
     * @returns 加成值
     */
    private getWeaponPanelBonus(attribute: string, prefix: string, ordinaryPrefix?: string): number {
        let bonus = this.getTotalBonus(`${prefix}${attribute}`, prefix) + this.getTotalBonus(attribute, prefix)
        if (ordinaryPrefix) bonus += this.getTotalBonus(`${ordinaryPrefix}${attribute}`, prefix)
        return bonus
    }

    /**
     * 汇总武器攻击桶1（升华「基础攻击力」词缀）的作用域键加成：`<prefix>基础攻击` +
     * `普通<prefix>基础攻击`（普通面板）。裸 `基础攻击` 不读取：武器基础攻击平值词条同名，
     * 误入乘区会把武器基础值当成百分比加成。
     * @param prefix 武器作用域前缀
     * @param ordinaryPrefix 普通面板专属前缀
     * @returns 桶1 词缀加成合计
     */
    private getWeaponBaseAttackBonus(prefix: string, ordinaryPrefix?: string): number {
        let bonus = this.getTotalBonus(`${prefix}基础攻击`, prefix)
        if (ordinaryPrefix) bonus += this.getTotalBonus(`${ordinaryPrefix}基础攻击`, prefix)
        return bonus
    }

    /**
     * 与 getWeaponPanelBonus 同口径，用于乘法属性（独立增伤）的净增量汇总。
     * `普通<prefix>独立增伤` 与 `<prefix>独立增伤` 是两个独立乘区：本方法返回两者各自的净增量，
     * 由调用方按 `(1+a)(1+b)` 相乘，不得加性合并。
     * @param attribute 属性基名
     * @param prefix 武器作用域前缀
     * @param ordinaryPrefix 普通面板专属前缀
     * @returns 净增量对（前缀键、普通前缀键）
     */
    private getWeaponPanelMulBonuses(
        attribute: string,
        prefix: string,
        ordinaryPrefix?: string
    ): { prefixValue: number; ordinaryValue: number } {
        return {
            prefixValue: this.getTotalBonusMul(`${prefix}${attribute}`, prefix),
            ordinaryValue: ordinaryPrefix ? this.getTotalBonusMul(`${ordinaryPrefix}${attribute}`, prefix) : 0,
        }
    }

    /**
     * 从伤害字段的 tag 中解析武器攻击细分乘区（普攻/蓄力/下落/滑行）。
     * 字段 tag 由数据侧标注（如 ["近战","武器","普攻"]），比按字段名关键字解析更精确。
     * @param tags 字段 tag 列表
     * @returns 细分乘区前缀；无匹配 tag 返回 undefined
     */
    private getWeaponAttackTypePrefixFromTags(tags?: string[]) {
        if (!tags?.length) return undefined
        return weaponAttackTypeTagMap.find(({ tagNames }) => tagNames.some(tag => tags.includes(tag)))?.prefix
    }

    /**
     * 按技能名与字段名查找伤害字段的 tag 列表。
     * 优先按 baseName 定位所属技能（角色技能/武器技能/同律武器技能）；未命中时
     * （如武器槽位命名空间 "近战"/"远程"/"同律"）回退到武器自身技能字段查找。
     * @param baseName 技能名称或武器槽位命名空间
     * @param fieldName 字段名称
     * @param weapon 当前武器（用于武器槽位命名空间的回退查找）
     * @returns 字段 tag 列表；未命中返回 undefined
     */
    private getFieldTags(
        baseName: string,
        fieldName: string | undefined,
        weapon?: LeveledWeapon | LeveledSkillWeapon,
        skillContext?: LeveledSkill
    ) {
        if (!fieldName) return undefined
        const skill = skillContext || this.allSkills.find(s => s.名称 === baseName)
        const field = skill?.字段.find(f => f.safeName.includes(fieldName) || f.exprName.includes(fieldName) || f.名称.includes(fieldName))
        if (field?.tag) return field.tag
        const weaponField = weapon?.技能
            ?.flatMap(s => s.字段)
            .find(f => f.safeName.includes(fieldName) || f.exprName.includes(fieldName) || f.名称.includes(fieldName))
        return weaponField?.tag
    }

    /**
     * 将表达式命名空间解析为技能上下文。
     * @param namespace 表达式命名空间
     * @returns 对应技能；非技能命名空间返回 undefined
     */
    private resolveSkillContext(namespace?: string) {
        if (!namespace) return undefined
        const aliasIndex: Record<string, number> = { E: 0, e: 0, Q: 1, q: 1, P: 2, p: 2 }
        const alias = aliasIndex[namespace]
        if (alias !== undefined) return this.skills[alias]
        return this.allSkills.find(skill => skill.名称 === namespace || skill.safeName === namespace || skill.exprName === namespace)
    }

    /**
     * 判断命名空间是否属于团队语义：协战角色名 / 槽位别名，或当前角色自身名。
     * 自身名不进入 resolver（直接读当前面板），但命名空间白名单与函数报错按团队口径处理。
     * @param ns 表达式命名空间
     * @returns 是否为团队命名空间
     */
    private isTeamNamespace(ns: string) {
        return ns === this.char.名称 || !!this.teamResolver?.isTeamNamespace(ns)
    }

    /**
     * 是否为团队技能命名空间：协战角色的技能名 / safeName / 表达式标识符。
     * @param ns 表达式命名空间
     * @returns 是否为协战技能命名空间
     */
    private isTeamSkillNamespace(ns: string) {
        return !!this.teamResolver?.hasSkillNamespace?.(ns)
    }

    /**
     * 绑定 AST 中的技能命名空间，尽早暴露无效命名空间。
     * 团队命名空间（队友角色名 / 槽位别名 / 自身角色名）只放行属性读取，函数调用显式报错。
     * @param ast 已解析的表达式 AST
     * @param throwOnInvalid 是否对未知命名空间抛出错误
     */
    private bindAstSkillContexts(ast: ASTNode, throwOnInvalid = true) {
        const weaponNamespaces = new Set(WEAPON_NAMESPACE_ALIASES)
        for (const key of this.getAllWeaponsByBase().keys()) weaponNamespaces.add(key)
        const visit = (node: ASTNode) => {
            if (node.type === "property") {
                if (node.namespace) {
                    const namespace = node.namespace
                    const skill = this.resolveSkillContext(namespace)
                    if (skill) node.skillContext = skill
                    else if (
                        // `持有者` 是装备来源占位命名空间：派生期才会绑定持有者，未绑定求值为 0
                        namespace !== OWNER_NAMESPACE &&
                        !weaponNamespaces.has(namespace) &&
                        !this.isTeamNamespace(namespace) &&
                        !this.isTeamSkillNamespace(namespace) &&
                        throwOnInvalid
                    )
                        throw new Error(`无效命名空间: "${namespace}"`)
                }
                return
            }
            if (node.type === "function") {
                if (node.namespace) {
                    const namespace = node.namespace
                    const known = weaponNamespaces.has(namespace) || !!this.resolveSkillContext(namespace)
                    // 团队命名空间没有函数语义：必须显式报错，不得静默按主控执行
                    if (!known && this.isTeamNamespace(namespace)) throw new Error(`团队命名空间不支持函数: "${namespace}::${node.name}"`)
                    if (!known && this.isTeamSkillNamespace(namespace))
                        throw new Error(`技能命名空间不支持函数: "${namespace}::${node.name}"`)
                    if (!known && throwOnInvalid) throw new Error(`无效命名空间: "${namespace}"`)
                }
                node.args.forEach(visit)
                return
            }
            if (node.type === "binary") {
                visit(node.left)
                visit(node.right)
            } else if (node.type === "unary") visit(node.argument)
            else if (node.type === "member_access") visit(node.object)
            else if (node.type === "temporary_attributes") {
                visit(node.target)
                node.attributes.forEach(attribute => visit(attribute.value))
            }
        }
        visit(ast)
    }

    /**
     * 获取当前武器伤害字段适用的细分加成。
     * 攻击细分类型由字段 tag 判断（如 tag 含「蓄力攻击」→ 蓄力），不再依赖字段名关键字解析。
     * 普通近战/远程面板额外读取 `普通<prefix><attackType>增伤/独立增伤`；非继承的同律面板（含降级路径）绝不读取。
     * 继承型同律在入口解析为被继承武器（见 resolveInheritWeapon），以下全链与普通面板同口径：
     * `普通*` 细分键生效，`同律*` 前缀加成对继承型同律无影响。
     * @param weaponPrefix 武器前缀（字段所属武器自身前缀，继承型同律传入 `同律*` 时随武器解析一并归位）
     * @param baseName 技能名称
     * @param fieldName 字段名称
     * @param attribute 加成属性
     * @param weapon 字段所属武器
     * @param skillContext 技能上下文
     * @param panelSource 调用点显式声明的面板来源
     * @returns 细分增伤加成
     */
    private getWeaponAttackTypeBonus(
        weaponPrefix: string,
        baseName: string,
        fieldName: string | undefined,
        attribute: "增伤" | "独立增伤",
        weapon?: LeveledWeapon | LeveledSkillWeapon,
        skillContext?: LeveledSkill,
        panelSource?: WeaponPanelSource
    ) {
        // 从字段 tag 判断攻击细分类型（如 tag ["近战","武器","蓄力攻击"] → 蓄力）
        const weaponAttackTypePrefix = this.getWeaponAttackTypePrefixFromTags(this.getFieldTags(baseName, fieldName, weapon, skillContext))
        if (!weaponAttackTypePrefix) return 0
        // 继承型同律不持有独立面板：解析为被继承的普通武器后，加成口径与普通武器一致
        if (weapon) {
            const resolved = this.resolveInheritWeapon(weapon)
            if (resolved !== weapon) {
                weapon = resolved
                weaponPrefix = resolved.类型
                panelSource = "ordinary"
            }
        }
        const prefixScope = this.getAttributePrefixScope(weaponPrefix)
        const multiplicative = attribute.endsWith("独立增伤")
        const getBonus = (attr: string, prefix: string, includeMods?: boolean, includeBuffs?: boolean) =>
            multiplicative
                ? this.getTotalBonusMul(attr, prefix, { includeMods, includeBuffs })
                : this.getTotalBonus(attr, prefix, { includeMods, includeBuffs })
        // 面板来源：调用点显式传入；缺省时按武器实例判定，最后按前缀兜底（继承型同律自身前缀仍为 同律*）。
        const resolvedPanelSource =
            panelSource ??
            (weapon ? this.resolvePanelSource(weapon) : undefined) ??
            (weaponPrefix.startsWith("同律") ? "skill" : "ordinary")
        const keys = this.getWeaponAttackTypeBonusKeys(weaponPrefix, weaponAttackTypePrefix, attribute)
        // 非 BUFF 来源按候选键逐层累计（MOD 只在其自身作用域生效，不随降级穿透）
        let bonus = getBonus(keys[0], prefixScope, true, false)
        if (weaponPrefix.startsWith("同律")) {
            const lowerPrefix = weaponPrefix.substring(2)
            const lowerScope = this.getAttributePrefixScope(lowerPrefix)
            // 前缀降级仅对 BUFF/武器效果生效；近战/远程 MOD 不随降级穿透到同律武器（MOD 只作用于自身槽位）
            bonus += getBonus(`${lowerPrefix}${weaponAttackTypePrefix}${attribute}`, lowerScope, false, false)
            // 同律槽位 MOD 直接作用于同律武器自身：其下位作用域（近战/远程）的细分属性同样生效。
            // 仅统计同律作用域 MOD，不随前缀降级穿透的规则只约束近战/远程槽位 MOD。
            bonus += this.getModsScopeBonus(`${lowerPrefix}${weaponAttackTypePrefix}${attribute}`, prefixScope, multiplicative)
        }
        // 近战系裸键（如 `下落增伤`）：普通/同律近战都只在这里计一次，降级分支不得重复累加
        if (weaponPrefix.includes("近战")) {
            bonus += getBonus(`${weaponAttackTypePrefix}${attribute}`, prefixScope, true, false)
        }
        // MOD/武器效果层（buffProps）与 BUFF 同口径：每层按精确度短路只取最精确一档；
        // 独立增伤不走效果层（与 getTotalBonusMul 既有口径一致）。
        if (!multiplicative) bonus += this.getWeaponAttackTypeEffectBonus(keys)
        // BUFF 共享池：按精确度短路，每个来源只在最精确的一档计一次（CSS specificity 式）。
        const buffBonus = this.getWeaponAttackTypeBuffBonus(keys, multiplicative)
        if (multiplicative) {
            // 非 BUFF 与 BUFF 各自成因子：Π(1+v) 无法由净增量相加还原
            bonus = (1 + bonus) * (1 + buffBonus) - 1
        } else {
            bonus += buffBonus
        }
        // 普通近战/远程专属细分键：只进普通面板；独立增伤与既有前缀键各自成因子，不做加性合并。
        if (resolvedPanelSource === "ordinary" && (weaponPrefix === "近战" || weaponPrefix === "远程")) {
            const ordinaryBonus = getBonus(`普通${weaponPrefix}${weaponAttackTypePrefix}${attribute}`, prefixScope)
            if (multiplicative) return (1 + bonus) * (1 + ordinaryBonus) - 1
            bonus += ordinaryBonus
        }
        return bonus
    }

    /**
     * 攻击细分乘区的候选键，按精确度从高到低排列（CSS specificity 式）。
     *
     * 分词为 `同律近战 / 普通近战 / 近战`（远程同构）：面板专属键最精确，`近战`/`远程` 是普通与同律
     * 共享的次精确档，裸键 `<攻击类型><增伤>` 只对近战系生效、作为兜底档。
     * @param weaponPrefix 武器作用域前缀（近战 / 远程 / 同律近战 / 同律远程）
     * @param attackTypePrefix 攻击类型前缀（普攻 / 蓄力 / 下落 / 滑行）
     * @param attribute 属性名（增伤 / 独立增伤）
     * @returns 候选键（从最精确到最宽泛）
     */
    private getWeaponAttackTypeBonusKeys(weaponPrefix: string, attackTypePrefix: string, attribute: string): string[] {
        const keys = [`${weaponPrefix}${attackTypePrefix}${attribute}`]
        if (weaponPrefix.startsWith("同律")) {
            keys.push(`${weaponPrefix.substring(2)}${attackTypePrefix}${attribute}`)
        }
        if (weaponPrefix.includes("近战")) {
            keys.push(`${attackTypePrefix}${attribute}`)
        }
        return keys
    }

    /**
     * BUFF 共享池在攻击细分乘区上的合计：同一来源命中多个候选键时只取最精确的一档（短路），
     * 不逐层累加；不同来源之间互不影响。
     * @param keys 候选键（从最精确到最宽泛）
     * @param multiplicative 是否按独立乘区（Π(1+v)）聚合
     * @returns 净加成（乘法时为 Π(1+v)-1）
     */
    private getWeaponAttackTypeBuffBonus(keys: string[], multiplicative: boolean): number {
        let total = multiplicative ? 1 : 0
        for (const buff of this.buffs) {
            if (this.isBuffDisabled(buff)) continue
            if (isFieldConditionalBuff(buff)) continue
            for (const key of keys) {
                const value = buff.getAttrValue(key)
                if (value === undefined) continue
                if (multiplicative) total *= 1 + value
                else total += value
                break
            }
        }
        return multiplicative ? total - 1 : total
    }

    /**
     * MOD 效果层（`modsBuffProps`）与武器效果层（`weaponBuffProps`）在攻击细分乘区上的合计。
     * 与 BUFF 共享池同口径：每层按候选键精确度短路，只取最精确的一档，避免同一效果被多层重复计入。
     * @param keys 候选键（从最精确到最宽泛）
     * @returns 加性净加成
     */
    private getWeaponAttackTypeEffectBonus(keys: string[]): number {
        const table = this.getBonusSourceTable()
        let total = 0
        for (const pool of [table.modsBuffProps, table.weaponBuffProps]) {
            for (const key of keys) {
                const value = pool.get(key)
                if (value === undefined) continue
                total += value
                break
            }
        }
        return total
    }

    /**
     * 统计指定作用域 MOD 对某属性的加成（仅 MOD，不含 BUFF/武器/角色基础加成）。
     * 供同律武器的下位作用域查询使用：近战/远程槽位 MOD 不随前缀降级穿透到同律武器，
     * 但同律槽位 MOD 直接作用于同律武器自身，其下位作用域（近战/远程）细分属性也应生效。
     * @param attribute 属性名
     * @param prefixScope 属性作用域（角色/近战/远程/同律近战/同律远程）
     * @param multiplicative 独立增伤类属性按乘法汇总，返回净增量
     * @returns 加成值
     */
    private getModsScopeBonus(attribute: string, prefixScope: string, multiplicative = false): number {
        const table = this.getBonusSourceTable()
        if (!multiplicative) {
            // 原判定 `prefixScope && mod.attrType !== prefixScope`：作用域为空时全部 MOD 参与
            return prefixScope ? (table.modsByScope.get(prefixScope)?.get(attribute) ?? 0) : (table.modsAll.get(attribute) ?? 0)
        }
        // 乘法不能由求和表推出（Π(1+v) ≠ 1+Σv），走按键惰性缓存的乘积表
        return this.getScopedModsMulBonus(table, attribute, prefixScope) - 1
    }
    // 下列属性可以从角色穿透到武器
    static attrAllowCharToWeapon = new Set(["暴击", "暴伤", "触发", "攻速", "充盈转化", "召唤物攻击速度转化", "召唤物范围转化"])

    /**
     * 获取指定属性的总加成。
     * @param attribute 属性名
     * @param prefix 属性作用域前缀（角色/近战/远程/同律近战/同律远程）
     * @param opts.includeMods 是否纳入 MOD 加成。前缀降级查询（同律武器继承下位作用域的加成）
     *                         时传 false：MOD 只作用于自身槽位（仅 attrAllowCharToWeapon 属性可跨作用域），
     *                         不可随降级穿透到同律武器；BUFF/武器效果则可正常降级。
     * @param opts.includeBuffs 是否纳入 BUFF 共享池。攻击细分乘区按来源做精确度短路时由调用方
     *                          单独聚合并传 false，避免同一 BUFF 被多个候选键重复计入。
     * @returns 总加成
     */
    public getTotalBonus(attribute: string, prefix = "角色", opts?: { includeMods?: boolean; includeBuffs?: boolean }): number {
        // 聚合只读：`追加伤害` 只由七分量求和产生，不接受任何独立输入
        if (attribute === LEGACY_ADDITIONAL_DAMAGE_KEY) {
            let total = 0
            for (const key of ADDITIONAL_DAMAGE_KEYS) total += this.getTotalBonus(key, prefix, opts)
            return total
        }
        const table = this.getBonusSourceTable()
        const prefixScope = this.getAttributePrefixScope(prefix)
        let bonus = 0

        if (prefix === "角色" || attribute !== "攻击") {
            bonus += table.char.get(attribute) ?? 0
        }

        if (prefixScope === "角色" || (prefixScope === "近战" && attribute !== "攻击")) {
            if (this.isWeaponForgeEffective(this.meleeWeapon)) bonus += table.melee.get(attribute) ?? 0
        }
        if (prefixScope === "角色" || (prefixScope === "远程" && attribute !== "攻击")) {
            if (this.isWeaponForgeEffective(this.rangedWeapon)) bonus += table.ranged.get(attribute) ?? 0
        }

        bonus += this.sumModsFromTable(table, attribute, prefixScope, opts?.includeMods !== false)

        // 作用域判定只与 (attribute, prefixScope) 有关，逐条加成重复判定会退化成每次遍历
        const buffInScope = this.isBuffAttributeInScope(attribute, prefixScope)
        // 近战/远程作用域下 攻击/增伤/阵营增伤 只取该作用域自身的加成，不叠加通用 BUFF / 效果层
        // （阵营增伤与 增伤 同口径：角色侧已含 BUFF，武器面板只取本槽 MOD，避免 BUFF 重复计入）
        const scopeAllowsSharedPool =
            prefixScope === "角色" || (attribute !== "攻击" && attribute !== "增伤" && !isFactionBonusAttribute(attribute))

        if (buffInScope && scopeAllowsSharedPool && opts?.includeBuffs !== false) {
            bonus += table.buffs.get(attribute) ?? 0
        }

        // 添加MOD效果层加成（特效中以 @ 前缀声明的属性，见 LeveledMod.buffProps）：
        // 与武器效果（buffProps）同理按 BUFF 口径汇总，不受 MOD 槽位作用域限制
        // （如远程槽 MOD 的近战增伤），只按属性自身作用域判定。
        if (buffInScope && scopeAllowsSharedPool && opts?.includeBuffs !== false) {
            bonus += table.modsBuffProps.get(attribute) ?? 0
        }

        // 武器效果层（buffProps）：按属性名直接取表，避免逐键遍历
        if (scopeAllowsSharedPool && opts?.includeBuffs !== false) {
            bonus += table.weaponBuffProps.get(attribute) ?? 0
        }

        return bonus
    }

    /**
     * 归约角色公共加成。
     *
     * 不用「来源 × 属性」连续 f64 矩阵 + Wasm SIMD 列求和：矩阵构造（每来源逐属性取值并写入
     * f64）与跨 Wasm 内存搬运的成本远高于加法本身，而加法只占其中极小一部分，向量化无从抵扣。
     * 按来源展开的属性表下，40 个公共属性只是 40 次按作用域取表。
     * @returns 顺序与 characterBonusAttributes 对齐的公共属性加成向量
     */
    private getCharacterBonusVector(): Float64Array {
        return Float64Array.from(characterBonusAttributes, attribute => this.getTotalBonus(attribute))
    }

    public getModsBonus(mods: LeveledMod[], attribute: string, prefix = "角色"): number {
        let bonus = 0
        const prefixScope = this.getAttributePrefixScope(prefix)

        if (prefix === "角色" || !attribute.startsWith(prefix))
            mods.forEach(mod => {
                if (prefixScope && mod.类型 !== prefixScope) return
                if (typeof mod[attribute] === "number") {
                    bonus += mod[attribute]
                }
            })

        return bonus
    }

    /**
     * 统计各装备槽位 MOD 的原始属性加成总和（惰性求值）。
     * 返回带惰性 getter 的对象：仅当动态 BUFF 的 code 实际访问对应槽位（如 meleeMods.暴击）时才汇总，
     * 未被访问的槽位不产生任何计算，避免算力浪费。
     * 仅汇总 MOD 区（魔之楔词条）自身的加成，不含 BUFF、角色基础值或武器基础值，
     * 因此结果不会被其他 BUFF（如[色散成霓]的暴击加成）影响。
     * 属性为不可枚举 accessor，防止返回值展开/解构时被误触发。
     * @returns 各槽位（角色/近战/远程/同律）的 MOD 属性总和（惰性求值）
     */
    public getModAttrs() {
        const slots: Record<string, (LeveledMod | null)[]> = {
            charMods: this.charMods,
            meleeMods: this.meleeMods,
            rangedMods: this.rangedMods,
            skillMods: this.skillMods,
        }
        const lazy: Record<string, Record<string, number>> = {}
        for (const [slot, mods] of Object.entries(slots)) {
            let cached: Record<string, number> | undefined
            Object.defineProperty(lazy, slot, {
                enumerable: false,
                configurable: false,
                get() {
                    if (!cached) {
                        cached = {}
                        for (const mod of mods) {
                            if (!mod) continue
                            for (const [key, value] of Object.entries(mod.addAttr)) {
                                if (typeof value === "number") cached[key] = (cached[key] || 0) + value
                            }
                        }
                    }
                    return cached
                },
            })
        }
        return lazy
    }

    /**
     * 获取指定属性的乘法总加成（返回 1+总加成-1 的净增量）。
     * @param attribute 属性名
     * @param prefix 属性作用域前缀
     * @param opts.includeMods 是否纳入 MOD 加成，同 getTotalBonus（前缀降级查询时传 false）。
     * @param opts.includeBuffs 是否纳入 BUFF 共享池，同 getTotalBonus（攻击细分精确度短路时传 false）。
     * @returns 净增量（0 表示无加成）
     */
    private getTotalBonusMul(attribute: string, prefix = "角色", opts?: { includeMods?: boolean; includeBuffs?: boolean }): number {
        const table = this.getBonusSourceTable()
        const prefixScope = this.getAttributePrefixScope(prefix)
        let bonus = 1

        const charValue = this.char.加成?.[attribute]
        if (typeof charValue === "number") {
            bonus *= 1 + charValue || 0
        }

        // 添加MOD加成（乘法聚合，无法由求和表推出，走按键惰性乘积表）
        if (opts?.includeMods !== false) {
            bonus *= this.getScopedModsMulBonus(table, attribute, prefixScope)
        }

        const buffInScope = this.isBuffAttributeInScope(attribute, prefixScope)
        const scopeAllowsSharedPool = prefixScope === "角色" || attribute !== "独立增伤"
        if (buffInScope && scopeAllowsSharedPool && opts?.includeBuffs !== false) {
            bonus *= this.getBuffsMulBonus(table, attribute)
        }

        return bonus - 1
    }
    private getTotalBonusReduce(attribute: string, prefix?: string): number {
        let bonus = 0

        this.mods.forEach(mod => {
            if (prefix && mod.类型 !== prefix) return
            if (typeof mod[attribute] === "number") {
                bonus = 1 - (1 - bonus) * (1 - mod[attribute])
            }
        })

        this.buffs.forEach(buff => {
            // 被已装备 MOD 禁用的 BUFF 不参与减伤聚合
            if (this.isBuffDisabled(buff)) return
            // 条件BUFF（技能/tag限定）只对命中条件的字段生效，不参与全局减伤聚合
            if (isFieldConditionalBuff(buff)) return
            const reduceValue = buff.getAttrValue(attribute)
            if (typeof reduceValue === "number") {
                bonus = 1 - (1 - bonus) * (1 - reduceValue)
            }
        })

        return bonus
    }

    // 计算昂扬乘区
    public calculateBoostMultiplier(attrs: ReturnType<typeof this.calculateAttributes>, hpPercent = this.hpPercent): number {
        const boost = attrs.昂扬
        hpPercent = Math.max(0, Math.min(1, hpPercent))
        return 1 + boost * hpPercent
    }

    // 计算背水乘区
    public calculateDesperateMultiplier(attrs: ReturnType<typeof this.calculateAttributes>, hpPercent = this.hpPercent): number {
        const desperate = attrs.背水
        hpPercent = Math.max(0.25, Math.min(1, hpPercent))
        // 4(x-1.25)^2-0.25
        return 1 + 4 * desperate * (1 - hpPercent) * (1.5 - hpPercent)
    }

    /**
     * 计算高等级减伤乘区（社区公式，对应独立 stage#9 LevelReduce）。
     * 怪物等级大于等于 200 时生效；公式本身尚无反编译证据，保留现有数值。
     * @param enemyLevel 怪物等级
     */
    public calculateLevelReduceRate(enemyLevel: number): number {
        return calculateLevelReduceRate(enemyLevel)
    }

    /**
     * 计算防御乘区：stage#13 Defence 按 K/(K+DefEff) 结算，
     * stage#9 LevelReduce 作为独立乘区；两者组合值用于字段层旧口径。
     * @param attrs 属性
     * @param finalDef 可选, 最终防御值
     * @returns 防御乘区
     */
    public calculateDefenseMultiplier(attrs: ReturnType<typeof this.calculateAttributes>, finalDef?: number, isSkill = false): number {
        const enemyLevel = this.enemy.等级 || 80
        const levelReduceRate = this.calculateLevelReduceRate(enemyLevel)
        if (this.enemy.currentShield > 0) return levelReduceRate
        const charLevel = this.char.等级 || 80
        const ignoreRatio = Math.max(0, Math.min(1, isSkill ? attrs.技能无视防御 + attrs.无视防御 : attrs.无视防御))
        const rawDef = Math.max(0, this.enemy.def)
        const defenceCoef = calculateDefenceCoef(charLevel, enemyLevel, finalDef ?? rawDef, finalDef === undefined ? ignoreRatio : 0)
        return calculateDamageReductionMultiplier(defenceCoef, levelReduceRate)
    }

    /**
     * 计算转属克/转属逆后的有效敌人抗性因子（即原计算中的 max(0, 1 - 敌人抗性 + 弱点)）。
     * 两种属性方向相反、各自独立生效（总比例各自钳制到 [0,1]）：
     * - 转属逆：只把负抗（弱抗，如 -4）翻转为正抗 0.5；敌人抗性为 0 或正抗时不做处理。
     * - 转属克：只把正抗（强抗，如 0.5）翻转为负抗 -4；敌人抗性为 0 或负抗时不做处理。
     * - 敌人 0 抗始终不做处理（视为 0 抗）。
     * 生效的转换按比例混合：转换比例 c 的部分按翻转后的抗性结算，其余部分按原抗性结算。
     * @param attrs 属性（含可选的 转属克/转属逆）
     * @param weakness 该元素的弱点值（与抗性同区加算，正值提高受到伤害）
     * @returns 混合后的抗性因子（恒 >= 0）
     */
    private getResistanceFactor(attrs: CharAttr, weakness = 0): number {
        const factor = (r: number) => Math.max(0, 1 - r + weakness)
        const r = this.enemyResistance
        if (r === 0) return factor(0)
        if (r < 0) {
            // 负抗：只有转属逆生效（负抗 → 等效正抗 0.5）
            const convert = Math.max(0, Math.min(1, attrs.转属逆 || 0))
            return (1 - convert) * factor(r) + convert * factor(0.5)
        }
        // 正抗：只有转属克生效（正抗 → 等效负抗 -4）
        const convert = Math.max(0, Math.min(1, attrs.转属克 || 0))
        return (1 - convert) * factor(r) + convert * factor(-4)
    }

    /**
     * 统一伤害结算
     * - 双爆（暴击/触发期望）按伤害来源（字段归属）结算：有武器面板走武器双爆，无武器（角色技能）不结算双爆；
     * - 乘区与分量按字段 tag 结算：tag 含「技能」用技能伤害池 + 技能追伤 + 纯元素分量，
     * - tag 含「武器」用武器伤害池（角色增伤 + 武器增伤 + 武器伤害）+ 武器攻分量；
     * - 追伤分池：武器池取武器面板 `1 + Σ 七分量`，技能池只取角色侧 `1 + 技能追伤`，两者完全不交叉；
     *   不吃抗性 / 弱点 / 属性增伤、不参与转属拆分；对 DOT 的唯一特殊作用是频率（见 `calculateDotFrequencies`）；
     * - 无 tag 时按归属回退（有武器→武器池，无武器→技能池）。
     */
    public calculateDamage(
        attrs: ReturnType<typeof this.calculateWeaponAttributes>,
        weapon?: LeveledWeapon | LeveledSkillWeapon | null,
        weaponAttr?: WeaponAttr,
        options?: DamageCalcOptions
    ): DamageResult {
        const panel = weaponAttr ?? attrs.weapon
        // 归属：有武器实例 + 武器面板才结算双爆（暴击/触发期望）
        const hasWeapon = !!weapon && !!panel
        const tag = options?.fieldTag
        // 乘区、分量口径：显式参数优先，其次按 tag（技能/武器互斥），无 tag 按归属回退
        let isSkillPool = options?.isSkillPool
        if (isSkillPool === undefined) {
            if (tag?.includes("技能")) isSkillPool = true
            else if (tag?.includes("武器")) isSkillPool = false
            else isSkillPool = !hasWeapon
        }
        const isSummon = options?.isSummon ?? !!tag?.includes("召唤物")
        const damageType = options?.damageType ?? weapon?.伤害类型
        const attackTypeDamageBonus = options?.attackTypeDamageBonus ?? 0
        const attackTypeIndependentBonus = options?.attackTypeIndependentBonus ?? 0
        const weaponIndependentPenalty = options?.weaponIndependentPenalty ?? 0
        // 技能池 + 有武器：覆盖率直接作为触发率参与期望（bonus 模型，调用方按 min(1, 技能触发 + 武器触发) 传入）
        const skillTriggerCoverage = options?.skillTriggerCoverage ?? 1

        const boostMultiplier = this.calculateBoostMultiplier(attrs)
        const desperateMultiplier = this.calculateDesperateMultiplier(attrs)
        const imbalanceDamageMultiplier = this.imbalance ? attrs.失衡易伤 + 1.5 : 1
        const hpMore = boostMultiplier * desperateMultiplier
        // 属性穿透对所有结算类型整体生效（与原两条路径一致）
        const resistancePenetration = Math.max(0, 1 + attrs.属性穿透)
        // 赛季增伤：赛季专属伤害率分区，自身累加后作为独立乘区（与属性穿透同口径，非负钳制）
        const seasonDamageMultiplier = Math.max(0, 1 + (attrs.赛季增伤 || 0))

        // 阵营增伤与普通增伤同池加算：角色侧（attrs，含 BUFF）+ 武器侧（panel，本槽 MOD；技能池无面板只取角色侧）；
        // 泛化 `歧视`（旧口径兜底，对全阵营生效）+ 按敌方阵营取具体口径（秽兽/军团/神弃者/神使/华胥增伤）
        const factionKey = factionBonusKeyForEnemy(this.enemy?.f)
        const factionBonus =
            (attrs.歧视 || 0) +
            (isSkillPool ? 0 : panel?.歧视 || 0) +
            (factionKey
                ? ((attrs[factionKey as keyof CharAttr] as number) || 0) +
                  (isSkillPool ? 0 : (panel?.[factionKey as keyof WeaponAttr] as number) || 0)
                : 0)
        // 增伤池（tag）：技能池吃技能伤害，武器池吃武器增伤 + 武器伤害；召唤物伤害按 tag 含召唤物叠进基座；阵营增伤并入基座同池加算
        const damageIncreaseBase =
            (isSkillPool
                ? 1 + attrs.增伤 + attrs.技能伤害 + (isSummon ? attrs.召唤物伤害 : 0) + factionBonus
                : 1 + attrs.增伤 + (panel?.增伤 ?? 0) + attrs.武器伤害 + factionBonus) + attackTypeDamageBonus
        // 元素专属伤害率（`<元素>属性增伤`，上游 `<Element>DamageRate`）：只取角色元素那一项。
        // 上游把它与 `<Element>DamagedRate`（抗性/弱点）写入同一个元素池，区内加算后再整体钳制；
        // 只作用于元素结算分量，物理/物理子类分量不吃。基础分量只按角色元素结算
        const charElement = this.char.属性
        const elementDamageIncrease = (attrs[`${charElement}属性增伤` as keyof CharAttr] as number | undefined) || 0
        const elementWeakness = ((attrs[`${charElement}属性弱点` as keyof CharAttr] as number | undefined) || 0) + (attrs.全属性弱点 || 0)
        // 物理子类专属伤害率（`<物理子类>增伤`）：区内自身累加、独立乘区，只作用于对应类型的物理结算分量
        const physicalDamageIncreaseMultiplier = (type?: string) =>
            1 + ((attrs[`${type}增伤` as keyof CharAttr] as number | undefined) || 0)
        // 独立增伤：技能池吃角色侧 × 技能独立增伤；武器池为角色侧 × 武器侧（除惩罚因子，如箭雨降伤只作用于武器自身攻击）
        const independentDamageIncrease =
            (isSkillPool
                ? (1 + attrs.独立增伤) * (1 + attrs.技能独立增伤)
                : ((1 + attrs.独立增伤) * (1 + (panel?.独立增伤 ?? 0))) / (1 + weaponIndependentPenalty)) *
            (1 + attackTypeIndependentBonus)
        // 追伤分池（§135）：武器池吃面板 Σ 七分量，技能池只吃 `技能追伤`；
        // 只随 Σ 本身增减，不吃抗性 / 弱点 / 属性增伤、不参与转属拆分
        const additionalDamage = isSkillPool ? Math.max(0, 1 + (attrs.技能追伤 || 0)) : Math.max(0, 1 + (panel?.追加伤害 ?? 0))
        // 召唤物独立增伤：字段 tag 含召唤物时生效
        const summonIndependentDamageMultiplier = isSummon ? 1 + attrs.召唤物独立增伤 : 1
        const otherMore =
            independentDamageIncrease *
            additionalDamage *
            summonIndependentDamageMultiplier *
            imbalanceDamageMultiplier *
            resistancePenetration *
            seasonDamageMultiplier
        const commonMore = hpMore * otherMore
        // per-part 有效增伤：元素分量的属性增伤已并入元素池（抗性因子），这里只区分物理子类增伤乘区
        const partDamageIncrease = (p: { settlesElement: boolean; physicalType?: string }) =>
            p.settlesElement ? damageIncreaseBase : damageIncreaseBase * physicalDamageIncreaseMultiplier(p.physicalType)

        // 转物理（转切割/转贯穿/转震荡/转灾厄）与转属克/转属逆共享同一转换比例池（原两条路径一致）：
        // 合计超过 100% 等比重压缩，不足时剩余按原始分量结算
        const enemyResistance = this.enemyResistance
        // 元素弱点：`<元素>属性弱点` + `全属性弱点`，与敌人抗性、元素属性增伤同区加算，只按角色元素结算；
        // 物理分量（resistanceFactor: 1）不吃弱点。正负 / 转换判定仍只看基础 enemyResistance
        const resistanceFactorOf = (r: number) => Math.max(0, 1 - r + elementWeakness + elementDamageIncrease)
        const flippedResistance = enemyResistance > 0 ? -4 : 0.5
        const flippedFactor = resistanceFactorOf(flippedResistance)
        const activeElementKey: "转属克" | "转属逆" | undefined =
            enemyResistance > 0 ? "转属克" : enemyResistance < 0 ? "转属逆" : undefined
        const rawElementConvert = activeElementKey ? Math.max(0, attrs[activeElementKey] || 0) : 0
        const rawPhysicalConvert = physicalConvertKeywords.reduce((sum, key) => sum + Math.max(0, attrs[key] || 0), 0)
        const poolTotal = rawElementConvert + rawPhysicalConvert
        const convertScale = poolTotal > 1 ? 1 / poolTotal : 1
        const unconverted = Math.max(0, 1 - Math.min(1, poolTotal))

        // 双爆（归属）：仅有武器面板时结算暴击档位与触发率；
        // 技能池的触发按社区 bonus 模型结算（社区口径，待 Layer 真值确认），
        // 期望 = base × (1 + bonus × 覆盖率)，覆盖率 = min(1, 技能触发 + 武器触发)，不再重写面板触发区
        let critRate = 0
        let critDamage = 1
        let lowerCritDamage = 1
        let higherCritDamage = 1
        let critExpectedDamage = 1
        let triggerRate = 0
        if (hasWeapon) {
            const critPanel = panel!
            critRate = critPanel.暴击
            critDamage = critPanel.暴伤
            lowerCritDamage = calculateCritRateMult(Math.floor(critPanel.暴击), critPanel.暴伤)
            higherCritDamage = calculateCritRateMult(Math.ceil(critPanel.暴击), critPanel.暴伤)
            critExpectedDamage = calculateCritExpectedMult(critRate, critDamage)
            // 触发率数值允许溢出但触发效果按 100% 封顶；负值钳制为 0，避免触发期望溢出为负导致伤害归零；
            // 技能池的触发率即调用方传入的覆盖率（武器面板触发 + 技能触发后封顶），按 bonus 模型进入期望
            triggerRate = isSkillPool ? skillTriggerCoverage : Math.min(1, Math.max(0, critPanel.触发))
        } else {
            // 无武器归属：仅转灾厄转换分量结算触发（灾厄触发只要求目标有属性——敌方存在抗性或被附加属性弱点，不依赖武器面板），按技能触发率；
            // 其余分量的 triggerAdd 均为 0，该值不影响它们
            triggerRate = Math.min(1, Math.max(0, attrs.技能触发 || 0))
        }

        // 触发倍率：社区口径，待 Layer 真值确认。上游 TriggerHpRate（贯穿/生命）与
        // TriggerEsRate（切割/护盾）尚未拆分，这里仍合并为「触发倍率」；灾厄是否吃该加成也待实证。
        // 物理伤害类型按敌方当前血量类型结算；战姿只影响削韧不影响伤害。
        // 灾厄类型要求目标有属性——敌方基础抗性不为 0（正抗/负弱均可），或目标被附加了任一属性弱点
        const anyElementWeakness = (attrs.全属性弱点 || 0) !== 0 || ELEMENT_WEAKNESS_KEYS.some(key => (attrs[key] || 0) !== 0)
        const calamityTriggerActive = enemyResistance !== 0 || anyElementWeakness
        const getTriggerMultiplier = (type: string): number => {
            if (type === "灾厄") {
                return calamityTriggerActive ? 1 + this.getTotalBonus("触发倍率") : 0
            }
            return type === this.hpTypeDMG[this.enemy.currentHPType]
                ? this.hpTypeCoefficients[this.enemy.currentHPType] + this.getTotalBonus("触发倍率")
                : 0
        }

        // 分量（tag）：武器池 + 有面板走武器攻分量（角色攻击/武器攻击占比）；其余（技能池、无面板回退）走纯元素基座；
        // 灾厄转化：直接灾厄伤害一律转为纯物理分量，不吃抗性（不吃属性克制），按物理类型触发规则结算；
        // inherit + atk=all 的同律武器保持纯元素结算。
        const inheritAllSkillWeapon = weapon instanceof LeveledSkillWeapon && !!weapon.inherit && weapon.atk === "all"
        const calamityPhysical = damageType === "灾厄" && !inheritAllSkillWeapon
        type DamagePart = {
            ratio: number
            resistanceFactor: number
            triggerAdd: number
            settlesElement: boolean
            /** 物理子类（仅物理分量）：未转换为原始伤害类型，转换后为对应转物理子类；乘对应类型增伤乘区 */
            physicalType?: string
        }
        const parts: DamagePart[] = []
        const useWeaponSplit = !isSkillPool && hasWeapon
        if (useWeaponSplit) {
            const splitPanel = panel!
            const totalAttack = attrs.攻击 + splitPanel.攻击
            // inherit + atk=all 的同律武器保持纯元素结算，不能被继承的灾厄类型转为物理分量
            const convertElementalToPhysical = damageType === "灾厄" && !inheritAllSkillWeapon
            const weaponDamagePhysical = convertElementalToPhysical ? 1 : inheritAllSkillWeapon ? 0 : splitPanel.攻击 / totalAttack
            const weaponDamageElemental = convertElementalToPhysical ? 0 : inheritAllSkillWeapon ? 1 : attrs.攻击 / totalAttack
            // 元素转换的有效比例（经统一池压缩后）决定属克/属逆元素的抗性翻转程度，保证压缩前后抗性一致
            const elementConvertRatio = Math.min(1, rawElementConvert) * convertScale
            const resistance = (() => {
                const r = enemyResistance
                if (r === 0) return resistanceFactorOf(0)
                if (r < 0) return (1 - elementConvertRatio) * resistanceFactorOf(r) + elementConvertRatio * resistanceFactorOf(0.5)
                return (1 - elementConvertRatio) * resistanceFactorOf(r) + elementConvertRatio * resistanceFactorOf(-4)
            })()
            const elementalPart = weaponDamageElemental * resistance
            const physicalBase = weaponDamagePhysical
            if (inheritAllSkillWeapon) {
                // 同律 inherit+atk=all：纯元素伤害，无物理分量、不吃触发加成（触发倍率仅按物理伤害类型结算）
                if (unconverted > 0)
                    parts.push({ ratio: elementalPart * unconverted, resistanceFactor: 1, triggerAdd: 0, settlesElement: true })
            } else {
                // 未转换的物理部分（原物理类型，按原始伤害类型触发）；未转换的元素部分（原元素类型，无触发）
                if (physicalBase > 0 && unconverted > 0)
                    parts.push({
                        ratio: physicalBase * unconverted,
                        resistanceFactor: 1,
                        triggerAdd: getTriggerMultiplier(damageType!),
                        settlesElement: false,
                        physicalType: damageType,
                    })
                if (unconverted > 0)
                    parts.push({ ratio: elementalPart * unconverted, resistanceFactor: 1, triggerAdd: 0, settlesElement: true })
            }
            if (activeElementKey) {
                const ratio = rawElementConvert * convertScale
                if (ratio > 0) {
                    // 转属克/转属逆：物理→属克/属逆元素（翻转抗性结算、无触发）；元素分量已实现翻转，直接计入元素
                    if (!inheritAllSkillWeapon && physicalBase > 0)
                        parts.push({ ratio: physicalBase * ratio, resistanceFactor: flippedFactor, triggerAdd: 0, settlesElement: true })
                    parts.push({ ratio: elementalPart * ratio, resistanceFactor: 1, triggerAdd: 0, settlesElement: true })
                }
            }
            for (const key of physicalConvertKeywords) {
                const ratio = Math.max(0, attrs[key] || 0) * convertScale
                if (ratio <= 0) continue
                // 转切割/转贯穿/转震荡/转灾厄：物理 + 元素一并转为对应物理子类，按物理类型触发规则结算
                const triggerAdd = getTriggerMultiplier(key.slice(1))
                const convertType = key.slice(1)
                if (inheritAllSkillWeapon) {
                    parts.push({
                        ratio: elementalPart * ratio,
                        resistanceFactor: 1,
                        triggerAdd,
                        settlesElement: false,
                        physicalType: convertType,
                    })
                } else {
                    if (physicalBase > 0)
                        parts.push({
                            ratio: physicalBase * ratio,
                            resistanceFactor: 1,
                            triggerAdd,
                            settlesElement: false,
                            physicalType: convertType,
                        })
                    parts.push({
                        ratio: elementalPart * ratio,
                        resistanceFactor: 1,
                        triggerAdd,
                        settlesElement: false,
                        physicalType: convertType,
                    })
                }
            }
        } else {
            // 技能分量：纯元素基座（技能伤害默认按纯元素结算，元素分量乘元素池）；
            // 经转物理转换出的分量按对应物理子类结算（乘对应类型增伤乘区，不受敌人元素抗性影响）。
            // 触发（归属）：有武器面板时按武器规则结算触发 bonus（如灾厄伤害抗性存在时触发），
            // 覆盖率直接作为触发率进入期望（bonus 模型）；无武器归属（角色技能）不结算触发。
            const skillTriggerAdd = hasWeapon ? getTriggerMultiplier(damageType ?? "") : 0
            if (calamityPhysical) {
                // 灾厄转化：纯物理基座，不吃抗性（原武器路径口径）；转属克/转属逆部分按翻转抗性计入元素
                if (unconverted > 0)
                    parts.push({
                        ratio: unconverted,
                        resistanceFactor: 1,
                        triggerAdd: skillTriggerAdd,
                        settlesElement: false,
                        physicalType: damageType,
                    })
                if (activeElementKey) {
                    const ratio = rawElementConvert * convertScale
                    if (ratio > 0) parts.push({ ratio, resistanceFactor: flippedFactor, triggerAdd: 0, settlesElement: true })
                }
            } else {
                if (unconverted > 0)
                    parts.push({
                        ratio: unconverted,
                        resistanceFactor: resistanceFactorOf(enemyResistance),
                        triggerAdd: skillTriggerAdd,
                        settlesElement: true,
                    })
                if (activeElementKey) {
                    const ratio = Math.max(0, attrs[activeElementKey] || 0) * convertScale
                    if (ratio > 0) parts.push({ ratio, resistanceFactor: flippedFactor, triggerAdd: skillTriggerAdd, settlesElement: true })
                }
            }
            for (const key of physicalConvertKeywords) {
                const ratio = Math.max(0, attrs[key] || 0) * convertScale
                if (ratio <= 0) continue
                // 转灾厄无武器归属时也结算灾厄触发（目标有属性即可）；其余物理子类仍需武器归属
                const triggerAdd = hasWeapon ? getTriggerMultiplier(key.slice(1)) : key === "转灾厄" ? getTriggerMultiplier("灾厄") : 0
                parts.push({
                    ratio,
                    resistanceFactor: 1,
                    triggerAdd,
                    settlesElement: false,
                    physicalType: key.slice(1),
                })
            }
        }

        const noTriggerPart = parts.reduce((sum, p) => sum + p.ratio * p.resistanceFactor * partDamageIncrease(p), 0)
        const expectedTriggerPart = parts.reduce(
            (sum, p) => sum + p.ratio * p.resistanceFactor * (1 + p.triggerAdd * triggerRate) * partDamageIncrease(p),
            0
        )
        const fullTriggerPart = parts.reduce((sum, p) => sum + p.ratio * p.resistanceFactor * (1 + p.triggerAdd) * partDamageIncrease(p), 0)
        // 按结算类型拆分期望伤害（物理/元素），用于物理/元素属性访问器
        const physicalExpectedPart = parts
            .filter(p => !p.settlesElement)
            .reduce((sum, p) => sum + p.ratio * p.resistanceFactor * (1 + p.triggerAdd * triggerRate) * partDamageIncrease(p), 0)
        const elementExpectedPart = parts
            .filter(p => p.settlesElement)
            .reduce((sum, p) => sum + p.ratio * p.resistanceFactor * (1 + p.triggerAdd * triggerRate) * partDamageIncrease(p), 0)

        const expectedCritNoTriggerBase = critExpectedDamage * commonMore
        const withCrit = (part: number, critMult: number) => part * critMult * commonMore
        const withExpectedCrit = (part: number) => part * expectedCritNoTriggerBase
        const damage: DamageResult = {
            lowerCritNoTrigger: withCrit(noTriggerPart, lowerCritDamage),
            higherCritNoTrigger: withCrit(noTriggerPart, higherCritDamage),
            lowerCritTrigger: withCrit(fullTriggerPart, lowerCritDamage),
            higherCritTrigger: withCrit(fullTriggerPart, higherCritDamage),
            lowerCritExpectedTrigger: withCrit(expectedTriggerPart, lowerCritDamage),
            higherCritExpectedTrigger: withCrit(expectedTriggerPart, higherCritDamage),
            expectedCritTrigger: withExpectedCrit(expectedTriggerPart),
            expectedCritNoTrigger: withExpectedCrit(noTriggerPart),
            expectedDamage: withExpectedCrit(expectedTriggerPart),
            noHpDamage: expectedTriggerPart * critExpectedDamage * otherMore,
            // 物理/元素分量期望伤害（按结算类型拆分；转属克/转属逆转换到元素的部分计入元素）
            physicalDamage: withExpectedCrit(physicalExpectedPart),
            elementDamage: withExpectedCrit(elementExpectedPart),
        }
        // 技能池的覆盖率已作为触发率进入期望（bonus 模型），此处不再整体折乘
        return damage
    }

    // 计算技能伤害（统一结算的角色技能口径：无武器归属，乘区/分量按字段 tag 回退为技能池）
    public calculateSkillDamage(
        attrs: ReturnType<typeof this.calculateAttributes>,
        baseName = this.baseName,
        fieldName?: string,
        skillContext?: LeveledSkill
    ): DamageResult {
        // 召唤物伤害按字段 tag 判断：字段 tag 含「召唤物」即视为召唤物伤害，不再依赖字段名或技能声明
        const skill = skillContext || this.allSkills.find(s => s.名称 === baseName)
        const field = fieldName
            ? skill?.字段.find(f => f.safeName.includes(fieldName) || f.exprName.includes(fieldName) || f.名称.includes(fieldName))
            : undefined
        return this.calculateDamage(attrs, undefined, undefined, {
            fieldTag: field?.tag,
            isSummon: !!field?.tag?.includes("召唤物"),
        })
    }

    // 计算武器伤害（统一结算的武器口径：武器归属双爆，武器池乘区分量）
    public calculateWeaponDamage(
        attrs: ReturnType<typeof this.calculateWeaponAttributes>,
        weapon: LeveledWeapon | LeveledSkillWeapon,
        damageType = weapon.伤害类型
    ): DamageResult {
        return this.calculateDamage(attrs, weapon, attrs.weapon, { damageType, isSkillPool: false, isSummon: false })
    }

    /**
     * 计算基础属性和伤害 (immutable)
     */
    public calculateByBasename(baseName: string): [attrs: ReturnType<typeof this.calculateWeaponAttributes>, damage: DamageResult] {
        const weapon = this.getWeaponBySkillName(baseName)
        const attrs = this.calculateWeaponAttributes(weapon)
        const damage: DamageResult = weapon ? this.calculateWeaponDamage(attrs, weapon) : this.calculateSkillDamage(attrs, baseName)
        return [attrs, damage]
    }

    /**
     * 计算 DOT 各来源的触发、上限与频率分解。
     * 规则：
     * - 技能来源触发读取 技能触发 字段（0 起始，默认 0）；武器来源触发读取 min(武器触发, 1)。
     * - 各来源上限 = 1 / (0.4 × 触发)，触发为 0 时隐藏滑块（防止除零）。
     * - 角色自身属性 DOT 频率由 技能→近战→远程 依次填充，共享上限（各来源上限最大值）：
     *   技能造成角色自身属性 DOT 频率达到上限时，武器伤害的角色自身属性 DOT 部分视为 0。
     * - 其余属性 DOT 频率 = Σ 武器有效频率 × 该来源其余属性元素种数（`{角色元素} ∪ {六元素追伤非零项}` 去重后 - 1；
     *   自属性追伤并入角色元素桶、不新增元素；技能来源固定 0）。
     * - 光暗角色：来源于 MOD 的追加伤害 > 0 时该来源频率翻倍；其他角色：总追加伤害 > 0 时该来源频率翻倍（不超过该来源上限）。
     * - 武器来源携带对应武器的最终攻击（weaponAttack）供 DOT 结算使用；技能来源为 0。
     * @param inputattrs 预计算的武器属性（可选，复用角色属性部分）
     * @returns 各来源配置与频率分解
     */
    public calculateDotFrequencies(inputattrs?: ReturnType<typeof this.calculateWeaponAttributes>): DotFrequencyResult {
        const attrs =
            inputattrs || this.calculateWeaponAttributes(undefined, false, false, { panelSource: this.panelSourceOf(this.selectedWeapon) })
        const meleeAttrs = this.calculateWeaponAttributes(this.meleeWeapon, false, false, { panelSource: "ordinary" })
        const rangedAttrs = this.calculateWeaponAttributes(this.rangedWeapon, false, false, { panelSource: "ordinary" })
        // 继承型同律不持有独立面板：DOT 结算同样直接取被继承武器的普通面板
        const skillWeaponAttrs = this.skillWeapon
            ? this.skillWeapon.inherit
                ? this.skillWeapon.inherit === "melee"
                    ? meleeAttrs
                    : rangedAttrs
                : this.calculateWeaponAttributes(this.skillWeapon, false, false, { panelSource: "skill" })
            : undefined
        // 其余属性元素种数：按该来源的武器面板推导，集合天然去重（多个 BUFF 同元素只算 1 种）
        const charElement = this.char.属性
        const meleeElementCount = additionalDamageDotElementCount(meleeAttrs.weapon, charElement)
        const rangedElementCount = additionalDamageDotElementCount(rangedAttrs.weapon, charElement)
        const skillWeaponElementCount = additionalDamageDotElementCount(skillWeaponAttrs?.weapon, charElement)
        /**
         * 构建单个 DOT 来源配置（含上限、有效频率与翻倍标记）。
         * @param type 来源类型
         * @param label 展示名称
         * @param trigger 触发值
         * @param freqSetting 用户输入频率
         * @param elemCount 其余属性元素种数
         * @param hasAdditionalDamage 是否具备满足翻倍条件的追加伤害
         * @param weaponAttack 该来源结算用的武器攻击（技能来源为 0）
         * @returns 来源配置
         */
        const buildSource = (
            type: DotSourceType,
            label: string,
            trigger: number,
            freqSetting: number,
            elemCount: number,
            hasAdditionalDamage: boolean,
            weaponAttack: number
        ): DotSourceConfig => {
            const hidden = trigger <= 0
            const cap = hidden ? 0 : 1 / (0.4 * trigger)
            const freq = Math.max(0, freqSetting || 0)
            // 满足角色属性对应的追加伤害条件时频率翻倍（不能超过该来源上限）
            const doubled = !hidden && hasAdditionalDamage
            const effectiveFreq = Math.min(cap, freq * (doubled ? 2 : 1))
            return {
                type,
                label,
                trigger,
                hidden,
                cap,
                freq,
                otherElementCount: elemCount,
                hasAdditionalDamage,
                doubled,
                effectiveFreq,
                ownFreq: 0,
                otherFreq: 0,
                weaponAttack,
            }
        }
        const skillTrigger = Math.max(0, attrs.技能触发 || 0)
        const meleeTrigger = Math.min(1, Math.max(0, meleeAttrs.weapon?.触发 || 0))
        const rangedTrigger = Math.min(1, Math.max(0, rangedAttrs.weapon?.触发 || 0))
        // 同律武器触发：读取同律武器自身触发（未装备同律武器时为 0，滑块隐藏）
        const skillWeaponTrigger = Math.min(1, Math.max(0, skillWeaponAttrs?.weapon?.触发 || 0))
        const isLightOrDark = this.char.属性 === "光" || this.char.属性 === "暗"
        // 追伤七分量：MOD 侧逐键读取，角色侧走来源表聚合查询
        const modAdditionalDamage = this.mods.reduce((sum, mod) => {
            let value = 0
            for (const key of ADDITIONAL_DAMAGE_KEYS) value += mod.getAddAttrValue(key) ?? 0
            return sum + value
        }, 0)
        const totalAdditionalDamage = this.getTotalBonus(LEGACY_ADDITIONAL_DAMAGE_KEY)
        const hasAdditionalDamage =
            this.dotSettings.forceOwnAdditionalDamage || (isLightOrDark ? modAdditionalDamage > 0 : totalAdditionalDamage > 0)
        const sources: DotSourceConfig[] = [
            buildSource("skill", "技能", skillTrigger, this.dotSettings.skill, 0, hasAdditionalDamage, 0),
            buildSource(
                "melee",
                this.meleeWeapon.名称,
                meleeTrigger,
                this.dotSettings.melee,
                meleeElementCount,
                hasAdditionalDamage,
                meleeAttrs.weapon?.攻击 || 0
            ),
            buildSource(
                "ranged",
                this.rangedWeapon.名称,
                rangedTrigger,
                this.dotSettings.ranged,
                rangedElementCount,
                hasAdditionalDamage,
                rangedAttrs.weapon?.攻击 || 0
            ),
            buildSource(
                "skillweapon",
                this.skillWeapon?.名称 || "同律",
                skillWeaponTrigger,
                this.dotSettings.skillweapon,
                skillWeaponElementCount,
                hasAdditionalDamage,
                skillWeaponAttrs?.weapon?.攻击 || 0
            ),
        ]
        // 角色自身属性 DOT 共享上限 = 各来源上限最大值；技能→近战→远程 依次填充
        const cap = sources.reduce((max, source) => Math.max(max, source.hidden ? 0 : source.cap), 0)
        let remaining = cap
        for (const source of sources) {
            source.ownFreq = Math.min(source.effectiveFreq, remaining)
            remaining -= source.ownFreq
        }
        // 其余属性 DOT：仅武器来源，技能来源不产生其余属性
        for (const source of sources) {
            source.otherFreq = source.type === "skill" ? 0 : source.effectiveFreq * source.otherElementCount
        }
        const ownFreq = sources.reduce((sum, source) => sum + source.ownFreq, 0)
        const otherFreq = sources.reduce((sum, source) => sum + source.otherFreq, 0)
        return { cap, ownFreq, otherFreq, totalFreq: ownFreq + otherFreq, sources }
    }

    /**
     * 按命名空间筛选 DOT 来源。
     * @param namespace 命名空间：空/undefined 全部；"角色" 技能分量；"melee"/"近战" 近战分量；"ranged"/"远程" 远程分量；"skillweapon"/"同律" 同律武器分量
     * @param freqs 频率分解结果
     * @returns 参与结算的来源列表（命名空间未命中时为空）
     */
    private getDotNamespaceSources(namespace: string | undefined, freqs: DotFrequencyResult): DotSourceConfig[] {
        if (!namespace) return freqs.sources
        if (namespace === "角色" || namespace === "char" || namespace === "character") {
            return freqs.sources.filter(source => source.type === "skill")
        }
        const source = freqs.sources.find(
            source =>
                (source.type === "melee" && (namespace === "melee" || namespace === "近战")) ||
                (source.type === "ranged" && (namespace === "ranged" || namespace === "远程")) ||
                (source.type === "skillweapon" && (namespace === "skillweapon" || namespace === "同律"))
        )
        return source ? [source] : []
    }

    /**
     * 计算其余属性 DOT 的抗性反转因子（怪物抗性不为 0 时生效，等同转属克/转属逆的翻转结算）：
     * - 负抗（如 -4）：全部其余属性按翻转抗性 0.5（因子 0.5，等同转属逆整体效果）。
     * - 正抗（如 0.5）：其中一种其余属性做 -4（因子 5），其余 n-1 种保持原抗性。
     * - 0 抗：不反转，按正常抗性区。
     * 返回值为「每单位其余属性频率」的等效因子：Σ各属性因子 / 其余属性种数。
     * @param attrs 属性
     * @param freqs 频率分解结果
     * @returns 其余属性抗性反转等效因子
     */
    private getOtherDotResistanceFactor(attrs: CharAttr, freqs: DotFrequencyResult): number {
        // 其余属性种数取武器来源最大值（技能来源固定 0，天然排除）
        const otherCount = Math.max(...freqs.sources.filter(source => source.type !== "skill").map(source => source.otherElementCount), 0)
        // 其余属性只吃全属性弱点；角色元素弱点不得带给其它元素
        const allWeakness = attrs.全属性弱点 || 0
        const normal = Math.max(0, this.getResistanceFactor(attrs, allWeakness))
        const r = this.enemyResistance
        if (r === 0 || otherCount <= 0) return normal
        if (r < 0) return Math.max(0, 1 - 0.5 + allWeakness)
        // 正抗：其中一种属性做 -4（因子 5），其余 otherCount-1 种保持原抗性
        return (Math.max(0, 1 - -4 + allWeakness) + normal * (otherCount - 1)) / otherCount
    }

    /**
     * 计算每秒 DOT 伤害。
     * 公式：Σ各来源 (角色攻击 + 来源武器攻击) × 0.2 × 6 × 4 × 充盈威力 × (1 + 增伤) × 昂扬乘区 × 背水乘区 × (来源自身属性频率 × 正常抗性区 + 来源其余属性频率 × 反转抗性区)
     * 技能来源无武器攻击（仅角色攻击）；武器来源（近战/远程/同律）额外吃对应武器的最终攻击。
     * 角色自身属性部分按正常抗性区（含转属克/转属逆 与 角色元素弱点 + 全属性弱点）；其余属性部分按抗性反转区（怪物抗性不为 0 时：负抗 → 0.5，正抗 → 其中一种 -4），只吃全属性弱点。
     * 抗性区含属性穿透。
     * @param namespace 命名空间：空/undefined 全部来源；"角色" 技能分量；"melee"/"近战" 近战分量；"ranged"/"远程" 远程分量；"skillweapon"/"同律" 同律武器分量
     * @param inputattrs 预计算的武器属性（可选，复用角色属性部分）
     * @returns 每秒 DOT 伤害
     */
    public calculateDotDamage(namespace?: string, inputattrs?: ReturnType<typeof this.calculateWeaponAttributes>): number {
        const freqs = this.calculateDotFrequencies(inputattrs)
        const attrs = inputattrs || this.calculateWeaponAttributes()
        const sources = this.getDotNamespaceSources(namespace, freqs)
        // 抗性区含属性穿透：与技能伤害结算一致（转属克/转属逆 经 getResistanceFactor 改变敌人抗性因子，属性穿透整体相乘）
        const penetration = 1 + (attrs.属性穿透 || 0)
        // 自身属性分量吃角色元素弱点 + 全属性弱点（与抗性同区加算）；其余属性分量只吃全属性弱点
        const ownWeakness = ((attrs[`${this.char.属性}属性弱点` as keyof CharAttr] as number | undefined) || 0) + (attrs.全属性弱点 || 0)
        const ownZone = Math.max(0, this.getResistanceFactor(attrs, ownWeakness) * penetration)
        const otherZone = this.getOtherDotResistanceFactor(attrs, freqs) * penetration
        // 赛季增伤：赛季专属伤害率分区，自身累加后作为独立乘区（与属性穿透同口径，非负钳制）
        const seasonDamageMultiplier = Math.max(0, 1 + (attrs.赛季增伤 || 0))
        // 昂扬/背水乘区与技能伤害共用同一结算（hpPercent 钳制规则一致）
        const hpMore = this.calculateBoostMultiplier(attrs) * this.calculateDesperateMultiplier(attrs)
        // 充盈威力为 1 起始总倍率，直接作为乘区，不再额外 +1
        const fullnessMultiplier = attrs.充盈威力 ?? 1
        // 阵营增伤与普通增伤同池加算：角色侧全局 + 各来源武器槽 MOD（技能来源仅角色侧）
        const factionKey = factionBonusKeyForEnemy(this.enemy?.f)
        const charFactionBonus = (attrs.歧视 || 0) + (factionKey ? (attrs[factionKey as keyof CharAttr] as number) || 0 : 0)
        const modBonusForSource = (type: DotSourceType): number => {
            if (type === "skill") return 0
            const prefix = type === "melee" ? "近战" : type === "ranged" ? "远程" : (this.skillWeapon?.类型 ?? "同律")
            const scope = this.getAttributePrefixScope(prefix)
            return (this.getModsScopeBonus("歧视", scope) || 0) + (factionKey ? this.getModsScopeBonus(factionKey, scope) || 0 : 0)
        }
        let total = 0
        for (const source of sources) {
            const damageIncreaseMultiplier = 1 + (attrs.增伤 || 0) + charFactionBonus + modBonusForSource(source.type)
            const base = (attrs.攻击 + source.weaponAttack) * 0.2 * 6 * 4 * fullnessMultiplier * damageIncreaseMultiplier * hpMore
            total += base * (source.ownFreq * ownZone + source.otherFreq * otherZone) * seasonDamageMultiplier
        }
        return total
    }

    /**
     * 计算随机伤害：目标函数已由字段层施加防御，本函数只负责暴击 / ±5% 浮动与盾血状态。
     * 破盾溢出到生命的部分沿用 calculateOneTime 的「清零后重算比率」口径，不再二次乘防御。
     */
    public calculateRandomDamage(baseWithTarget: string, enemy?: DynamicMonster) {
        const [baseName, target] = baseWithTarget.split("::")
        const targetFunction = target || "伤害"
        const [attrs, damage] = this.calculateByBasename(baseName)
        let critRoll = 1
        const cc = (attrs.weapon?.暴击 || 0) % 1
        if (cc > 0 && damage.higherCritExpectedTrigger && damage.lowerCritExpectedTrigger) {
            const r = Math.random()
            critRoll = r < cc ? damage.higherCritExpectedTrigger : damage.lowerCritExpectedTrigger
            critRoll /= damage.expectedDamage
        }
        const final = this.calculateTargetFunction(attrs, targetFunction)
        // 展示/模拟层 ±5% 均匀浮动；期望伤害不乘浮动
        const floating = 1 + 0.1 * Math.random() - 0.05
        const dmg = Math.max(0, final * critRoll * floating)
        if (!enemy) enemy = this.enemy
        if (enemy.currentShield > 0) {
            if (dmg >= enemy.currentShield) {
                const shieldDamage = enemy.currentShield
                const overflow = dmg - shieldDamage
                enemy.currentShield = 0
                const after = this.calculateTargetFunction(attrs, targetFunction)
                const hpRatio = final > 0 ? after / final : 0
                const hpDMG = overflow * hpRatio
                enemy.currentHP -= hpDMG
                return shieldDamage + hpDMG
            }
            enemy.currentShield -= dmg
            return dmg
        }
        enemy.currentHP -= dmg
        return dmg
    }

    public hasSummon() {
        return this.selectedSkill?.召唤物 !== undefined
    }

    public calculateTargetFunction(attrs?: ReturnType<typeof this.calculateWeaponAttributes>, targetFunction?: string): number {
        const astInput = targetFunction || this.targetFunction || "伤害"

        try {
            const result = this.evaluateAST(astInput, attrs)
            return result
        } catch (e) {
            console.error("计算目标函数时出错:", e)
            return 0
        }
    }
    astCache = new Map<string, ASTNode>()
    getIdentifierNames(astInput: string) {
        try {
            const ast = parseAST(astInput, CharBuild.macros)
            const identifiers = new Set<string>()
            const collectIdentifiers = (node: ASTNode) => {
                if (node.type === "property") {
                    identifiers.add(node.name)
                } else if (node.type === "member_access") {
                    collectIdentifiers(node.object)
                } else if (node.type === "function") {
                    for (const arg of node.args) {
                        collectIdentifiers(arg)
                    }
                } else if (node.type === "binary") {
                    collectIdentifiers(node.left)
                    collectIdentifiers(node.right)
                } else if (node.type === "unary") {
                    collectIdentifiers(node.argument)
                } else if (node.type === "temporary_attributes") {
                    collectIdentifiers(node.target)
                    for (const attribute of node.attributes) {
                        collectIdentifiers(attribute.value)
                    }
                }
            }
            collectIdentifiers(ast)
            return [...identifiers]
        } catch {}
        return []
    }
    /**
     * 验证AST表达式是否合法
     * @param astInput AST表达式字符串
     * @param knownIdentifiers 额外已知的标识符（如自定义函数的参数名）
     */
    validateAST(astInput: string, knownIdentifiers?: Set<string>): string | undefined {
        if (!astInput) return ""
        try {
            const ast = parseAST(astInput, CharBuild.macros)

            const attrs = this.calculateWeaponAttributes()

            const weaponAttrs = this.getAllWeaponSkillsAttrs()
            const rangedMulti = this.getRangedMulti(weaponAttrs.get("远程"))
            const skillAttrs = new Map(this.allSkills.map(v => [v.safeName, v.getFieldsWithAttr(attrs, undefined, rangedMulti)]))
            skillAttrs.set("E", skillAttrs.get(this.skills[0].safeName)!)
            skillAttrs.set("Q", skillAttrs.get(this.skills[1].safeName)!)
            skillAttrs.set("P", skillAttrs.get(this.skills[2].safeName)!)
            // 大小写别名：玩家常输入小写 e::/q::/p::
            skillAttrs.set("e", skillAttrs.get(this.skills[0].safeName)!)
            skillAttrs.set("q", skillAttrs.get(this.skills[1].safeName)!)
            skillAttrs.set("p", skillAttrs.get(this.skills[2].safeName)!)
            const customVariableNames = new Set(this.getValidCustomVariables().map(([key]) => key))
            const customFunctions = this.getValidCustomFunctions()
            // 已校验过函数体的自定义函数，避免递归定义导致死循环
            const validatedCustomFunctionBodies = new Set<string>()
            const getWeaponAttr = (fieldName: string, base?: string) =>
                weaponAttrs?.get(base || this.baseName)?.[fieldName as keyof WeaponAttr] || 0
            const getSkillAttr = (fieldName: string, base?: string, skillContext?: LeveledSkill) =>
                (skillContext
                    ? skillContext.getFieldsWithAttr(attrs, undefined, rangedMulti)
                    : skillAttrs?.get(base || this.baseName)
                )?.find(v => v.safeName.includes(fieldName) || v.exprName.includes(fieldName))

            this.bindAstSkillContexts(ast)

            /**
             * 获取伤害字段实际使用的武器面板键。
             * @param fieldName 字段名
             * @param base 字段命名空间
             * @returns 武器面板键；非武器伤害字段返回 undefined
             */
            const getWeaponDamageBase = (fieldName: string, base?: string, skillContext?: LeveledSkill) => {
                const keywordBase = weaponDamageFieldBaseMap[fieldName as keyof typeof weaponDamageFieldBaseMap]
                if (keywordBase) return keywordBase
                const key = base || this.baseName
                if (!weaponAttrs.has(key)) return undefined
                if (["[攻击]", "[防御]", "[生命]"].includes(fieldName)) return key
                const field = getSkillAttr(fieldName, base, skillContext)
                if (!field?.名称 || !/伤害(?:倍率(?:增加)?)?/.test(fieldName)) return undefined
                return key
            }

            /**
             * 从临时属性目标中提取被修饰的字段。
             * @param node 临时属性目标节点
             * @returns 被修饰的字段节点；无法提取时返回 undefined
             */
            const getTargetProperty = (node: ASTNode): Extract<ASTNode, { type: "property" }> | undefined => {
                if (node.type === "property") return node
                if (node.type === "member_access") return getTargetProperty(node.object)
                if (node.type === "temporary_attributes") return getTargetProperty(node.target)
                return undefined
            }

            const validateNode = (node: ASTNode): string | undefined => {
                switch (node.type) {
                    case "property": {
                        const fieldName = node.name
                        if (knownIdentifiers?.has(fieldName)) break
                        // 协战命名空间优先隔离（自身名除外）：只接受 CharAttr 键（键集合与主控一致），
                        // 不构造协战 build；括号伪字段 / DOT伤害 / 技能字段一律按不存在处理
                        if (node.namespace && node.namespace !== this.char.名称 && this.teamResolver?.isTeamNamespace(node.namespace)) {
                            if (typeof attrs[fieldName as keyof typeof attrs] === "number") break
                            return `找不到标识符: "${node.namespace}::${fieldName}"`
                        }
                        // 协战技能命名空间：字段存在性由协战构筑判定（不构造主控面板伪字段）
                        if (node.namespace && !node.forceAttr && this.isTeamSkillNamespace(node.namespace)) {
                            if (this.teamResolver?.hasSkillField?.(node.namespace, fieldName)) break
                            return `找不到标识符: "${node.namespace}::${fieldName}"`
                        }
                        if (MAIN_PANEL_PSEUDO_FIELDS.has(fieldName)) break
                        // DOT伤害 特殊标识符：支持 角色::DOT伤害 / melee::DOT伤害 / 近战::DOT伤害 / 远程::DOT伤害 等命名空间
                        if (fieldName === "DOT伤害") break
                        if (!node.namespace && !node.forceAttr && customVariableNames.has(fieldName)) break
                        // 自身角色名只认同当前面板（与求值分支一致，技能/武器字段不参与）
                        if (node.namespace === this.char.名称) {
                            if (typeof attrs[fieldName as keyof typeof attrs] === "number") break
                            return `找不到标识符: "${node.namespace}::${fieldName}"`
                        }
                        // ! 后缀强制按属性解析：技能字段不参与匹配
                        const isSkillField = node.forceAttr ? undefined : getSkillAttr(fieldName, node.namespace, node.skillContext)
                        const isAttr = fieldName in attrs
                        const isWeaponAttr = getWeaponAttr(fieldName, node.namespace || "ranged")

                        if (!isSkillField && !isAttr && !isWeaponAttr) {
                            const ns = node.namespace ? `${node.namespace}::` : ""
                            return `找不到标识符: "${ns}${fieldName}"`
                        }
                        break
                    }
                    case "binary": {
                        const leftError = validateNode(node.left)
                        if (leftError) return leftError
                        const rightError = validateNode(node.right)
                        if (rightError) return rightError
                        break
                    }
                    case "unary": {
                        const unaryError = validateNode(node.argument)
                        if (unaryError) return unaryError
                        break
                    }
                    case "function": {
                        const isBuiltin = ["min", "max", "floor", "ceil", "or", "log", "power", "hp"].includes(node.name)
                        const customFunction = customFunctions.get(node.name)
                        if (!isBuiltin && !customFunction) return `未知函数: "${node.name}"`
                        if (customFunction && customFunction.params.length !== node.args.length)
                            return `函数 "${node.name}" 参数数量不符: 需要 ${customFunction.params.length} 个,实际传入 ${node.args.length} 个`
                        // 校验自定义函数体（参数视为已知标识符），递归定义只校验一次
                        if (customFunction && !validatedCustomFunctionBodies.has(node.name)) {
                            validatedCustomFunctionBodies.add(node.name)
                            const bodyError = this.validateAST(customFunction.expression, new Set(customFunction.params))
                            validatedCustomFunctionBodies.delete(node.name)
                            if (bodyError) return `函数 "${node.name}" 定义错误: ${bodyError}`
                        }
                        for (const arg of node.args) {
                            const argError = validateNode(arg)
                            if (argError) return argError
                        }
                        break
                    }
                    case "member_access": {
                        const memberError = validateNode(node.object)
                        if (memberError) return memberError
                        break
                    }
                    case "temporary_attributes": {
                        const targetError = validateNode(node.target)
                        if (targetError) return targetError
                        const targetProperty = getTargetProperty(node.target)
                        const weaponBase = targetProperty
                            ? getWeaponDamageBase(targetProperty.name, targetProperty.namespace, targetProperty.skillContext)
                            : undefined
                        const temporaryWeaponAttrs = weaponBase ? weaponAttrs.get(weaponBase) : undefined
                        for (const attribute of node.attributes) {
                            const isWeaponAttribute = typeof temporaryWeaponAttrs?.[attribute.name as keyof WeaponAttr] === "number"
                            const isCharAttribute = typeof attrs[attribute.name as keyof typeof attrs] === "number"
                            // 固定攻击/固定生命 等按平值折叠进基础属性的角色加成（临时Flat属性映射）同样合法
                            const isFlatAttribute = attribute.name in temporaryFlatAttributeMap
                            if (!isWeaponAttribute && !isCharAttribute && !isFlatAttribute) {
                                return `找不到临时属性: "${attribute.name}"`
                            }
                            const valueError = validateNode(attribute.value)
                            if (valueError) return valueError
                        }
                        break
                    }
                }
                return undefined
            }

            const error = validateNode(ast)
            if (error) {
                return error
            }
            return undefined
        } catch (e: any) {
            return e.message || (e as string)
        }
    }

    /**
     * 解析自定义函数定义键，如 "fn(x)" 或 "fn(x, y)"。
     * @param key 定义键
     * @returns 函数名与参数列表；非函数定义返回 undefined
     */
    parseCustomFunctionDefinition(key: string): { name: string; params: string[] } | undefined {
        const trimmedKey = key.trim()
        const match = /^([a-zA-Z_\u4e00-\u9fa5·[][a-zA-Z0-9_\u4e00-\u9fa5·\]]*)\s*\(([^()]*)\)\s*$/.exec(trimmedKey)
        if (!match) return undefined
        const params = match[2]
            .split(",")
            .map(param => param.trim())
            .filter(Boolean)
        return { name: match[1], params }
    }

    /**
     * 验证自定义变量名称是否符合表达式标识符规则，支持函数定义（如 "fn(x, y)"）。
     * @param key 自定义变量名称
     * @returns 错误信息；合法时返回 undefined
     */
    validateCustomVariableKey(key: string): string | undefined {
        const trimmedKey = key.trim()
        if (!trimmedKey) return "变量名不能为空"
        if (trimmedKey.includes("::") || trimmedKey.includes(".")) return `变量名不支持命名空间或成员访问: "${trimmedKey}"`

        // 函数定义: fn(x, y)，函数名与参数名需合法且参数不重复
        const functionMatch = this.parseCustomFunctionDefinition(trimmedKey)
        if (functionMatch) {
            if (!/^[a-zA-Z_\u4e00-\u9fa5·[][a-zA-Z0-9_\u4e00-\u9fa5·\]]*$/.test(functionMatch.name)) return `变量名不合法: "${trimmedKey}"`
            const paramSet = new Set<string>()
            for (const param of functionMatch.params) {
                if (!/^[a-zA-Z_\u4e00-\u9fa5·][a-zA-Z0-9_\u4e00-\u9fa5·[\]]*$/.test(param)) return `函数参数不合法: "${param}"`
                if (paramSet.has(param)) return `函数参数重复: "${param}"`
                paramSet.add(param)
            }
            return undefined
        }

        if (!/^[a-zA-Z_\u4e00-\u9fa5·[][\]a-zA-Z0-9_\u4e00-\u9fa5·]*$/.test(trimmedKey)) return `变量名不合法: "${trimmedKey}"`

        try {
            const ast = parseAST(trimmedKey, CharBuild.macros)
            if (ast.type !== "property" || ast.name !== trimmedKey || ast.namespace) return `变量名不合法: "${trimmedKey}"`
        } catch (e: any) {
            return e.message || (e as string)
        }
        return undefined
    }

    /**
     * 验证单个自定义变量配置（函数定义额外校验函数体，参数视为已知标识符）。
     * @param key 自定义变量名称
     * @param value 自定义变量表达式
     * @returns 错误信息；合法时返回 undefined
     */
    validateCustomVariable(key: string, value: string): string | undefined {
        const keyError = this.validateCustomVariableKey(key)
        if (keyError) return keyError
        if (!value.trim()) return `变量 "${key.trim()}" 的表达式不能为空`
        const functionDefinition = this.parseCustomFunctionDefinition(key)
        if (functionDefinition) {
            return this.validateAST(value, new Set(functionDefinition.params))
        }
        return this.validateAST(value)
    }

    /**
     * 获取合法且非空的自定义变量配置（仅普通变量，函数定义排除在外）。
     * @returns 自定义变量键值对
     */
    private getValidCustomVariables() {
        return this.getValidCustomVariableTables().variables
    }

    /**
     * 获取合法且非空的自定义函数定义（如 "fn(x) = x*2"）。
     * @returns 函数名到定义的映射
     */
    private getValidCustomFunctions(): Map<string, { params: string[]; expression: string }> {
        return this.getValidCustomVariableTables().functions
    }

    /**
     * 汇总自定义变量与自定义函数定义（带缓存）。
     *
     * 合法性校验要对每个变量做正则判定与 `parseAST`（真实构筑 17 个变量约 0.2ms），
     * 而结果只取决于 `customVariables` 的内容。缓存以「数组长度 + 逐项键值引用」为失效判据：
     * 数组整体替换、增删条目、替换某条键或值都会命中失效；逐项比较字符串引用的代价远低于重新解析。
     * @returns 合法变量列表与函数定义表
     */
    private getValidCustomVariableTables() {
        const cached = this.customVariableTables
        if (cached && this.isCustomVariableTableCacheValid(cached)) return cached

        const variables: [string, string][] = []
        const functions = new Map<string, { params: string[]; expression: string }>()
        for (const [key, value] of this.customVariables) {
            const trimmedKey = key.trim()
            const trimmedValue = value.trim()
            if (!trimmedKey || !trimmedValue) continue
            if (this.validateCustomVariableKey(trimmedKey)) continue
            const definition = this.parseCustomFunctionDefinition(trimmedKey)
            if (definition) {
                functions.set(definition.name, { params: definition.params, expression: trimmedValue })
            } else {
                variables.push([trimmedKey, trimmedValue])
            }
        }

        const tables = {
            snapshot: this.customVariables.map(entry => [entry[0], entry[1]] as [string, string]),
            variables,
            functions,
        }
        this.customVariableTables = tables
        return tables
    }

    /**
     * 判断自定义变量派生表缓存是否仍对应当前 `customVariables`。
     * 字符串不可变，逐项比较键值引用即可判定内容未变；快照长度比较覆盖原地增删。
     * @param cache 已缓存的派生表
     * @returns 缓存是否有效
     */
    private isCustomVariableTableCacheValid(cache: NonNullable<CharBuild["customVariableTables"]>) {
        const source = this.customVariables
        const snapshot = cache.snapshot
        if (snapshot.length !== source.length) return false
        for (let index = 0; index < source.length; index++) {
            const entry = source[index]
            const cachedEntry = snapshot[index]
            if (cachedEntry[0] !== entry[0] || cachedEntry[1] !== entry[1]) return false
        }
        return true
    }

    /**
     * 计算自定义变量或自定义函数定义的示例结果。
     * 函数定义以参数示例值 (1, 2, 3...) 代入求值，用于界面预览。
     * @param key 定义键（函数定义形如 "fn(x, y)"）
     * @param value 定义表达式
     * @returns 计算结果；无法计算时返回 0
     */
    evaluateCustomVariableDefinition(key: string, value: string): number {
        const definition = this.parseCustomFunctionDefinition(key)
        if (!definition) return this.evaluateAST(value)
        const attrs = this.calculateWeaponAttributes()
        const scope = new Map<string, number>()
        definition.params.forEach((param, index) => scope.set(param, index + 1))
        return this.evaluateAST(value, attrs, undefined, undefined, scope)
    }

    /**
     * 解释AST表达式并计算结果
     * @param astInput AST表达式字符串
     * @param inputattrs 已算好的武器属性对象；缺省时按当前构筑现算
     * @param resolvingVariables 正在解析的自定义变量名（用于检测循环引用）
     * @param customVariableValueCache 自定义变量取值缓存
     * @param scope 函数调用时的参数作用域（参数名到值的映射）
     * @param context 复用的求值上下文；自定义变量递归求值时由内部透传
     * @returns 计算结果
     */
    evaluateAST(
        astInput: string,
        inputattrs?: ReturnType<typeof this.calculateWeaponAttributes>,
        resolvingVariables = new Set<string>(),
        customVariableValueCache = new Map<string, number>(),
        scope = new Map<string, number>(),
        context?: AstEvalContext
    ) {
        if (!astInput) return 0
        let ast = this.astCache.get(astInput)
        if (!ast) {
            try {
                ast = parseAST(astInput, CharBuild.macros)
                this.astCache.set(astInput, ast)
            } catch (e) {
                console.error("表达式错误:", e)
                this.targetFunction = "伤害"
            }
        }
        if (!ast) return 0
        try {
            this.bindAstSkillContexts(ast)
        } catch (e) {
            console.error("表达式命名空间错误:", e)
            return 0
        }
        const ctx = context ?? this.createAstEvalContext(inputattrs)
        return this.evaluateAstWithContext(ast, ctx, resolvingVariables, customVariableValueCache, scope)
    }

    /**
     * 构造一次 AST 求值所需的派生数据（武器面板、技能字段、自定义变量表与各类缓存）。
     * @param inputattrs 调用方已算好的武器属性；缺省时按当前构筑现算
     * @returns 求值上下文
     */
    private createAstEvalContext(inputattrs?: ReturnType<typeof this.calculateWeaponAttributes>): AstEvalContext {
        const attrs = inputattrs || this.calculateWeaponAttributes()
        // 条件BUFF字段级增量：技能倍率乘数等属性在字段值计算处应用，需在构建字段列表时传入
        const conditionalProps = this.getConditionalBuffPropsList()
        const weaponsMap = this.getAllWeaponsByBase()
        const weaponAttrs = this.getAllWeaponSkillsAttrs()
        // 远程武器多重：技能字段 影响:"多重" 读取该值（先读已算好的面板，避免重复汇总）
        const rangedMulti = this.getRangedMulti(weaponAttrs.get("远程"))
        const skillAttrs = new Map<string, ReturnType<LeveledSkill["getFieldsWithAttr"]>>(
            this.allSkills.map(v => [v.safeName, v.getFieldsWithAttr(attrs, conditionalProps, rangedMulti)])
        )
        skillAttrs.set("E", skillAttrs.get(this.skills[0].safeName)!)
        skillAttrs.set("Q", skillAttrs.get(this.skills[1].safeName)!)
        skillAttrs.set("P", skillAttrs.get(this.skills[2].safeName)!)
        // 大小写别名：玩家常输入小写 e::/q::/p::
        skillAttrs.set("e", skillAttrs.get(this.skills[0].safeName)!)
        skillAttrs.set("q", skillAttrs.get(this.skills[1].safeName)!)
        skillAttrs.set("p", skillAttrs.get(this.skills[2].safeName)!)
        return {
            attrs,
            weaponsMap,
            weaponAttrs,
            selectedWeapon: this.selectedWeapon,
            rangedMulti,
            skillAttrs,
            customVariableExpressions: new Map(this.getValidCustomVariables()),
            customFunctionDefinitions: this.getValidCustomFunctions(),
            functionBodyAstCache: new Map<string, ASTNode>(),
        }
    }

    /**
     * 在给定上下文中求值已解析的 AST。
     * @param ast 已解析并绑定技能上下文的 AST 根节点
     * @param ctx 求值上下文（同一次计算内可跨嵌套求值复用）
     * @param resolvingVariables 正在解析的自定义变量名
     * @param customVariableValueCache 自定义变量取值缓存
     * @param scope 函数调用时的参数作用域
     * @returns 计算结果
     */
    private evaluateAstWithContext(
        ast: ASTNode,
        ctx: AstEvalContext,
        resolvingVariables: Set<string>,
        customVariableValueCache: Map<string, number>,
        scope: Map<string, number>
    ): number {
        const { attrs, weaponsMap, weaponAttrs, skillAttrs, selectedWeapon, rangedMulti } = ctx
        // 条件BUFF属性增量缓存：同一字段名在一次求值内只汇总一次
        const conditionalBuffCache = new Map<string, Record<string, number> | undefined>()
        /**
         * 优先使用当前已计算出的武器属性，避免动态属性在AST求值时被基础映射覆盖。
         * 继承型同律不持有独立面板：选中武器落在继承关联的任一槽位（同律或被继承的近战/远程）时，
         * 两个关联槽位的面板键都读取选中面板（动态 code 实际改写的就是这一份普通面板）。
         */
        const getCalculatedWeaponAttr = (base?: string) => {
            const key = base || this.baseName
            if (attrs.weapon && selectedWeapon) {
                const mapped = weaponsMap.get(key)
                if (mapped === selectedWeapon) return attrs.weapon
                if (this.skillWeapon?.inherit) {
                    const ordinary = this.skillWeapon.inherit === "melee" ? this.meleeWeapon : this.rangedWeapon
                    const linked = mapped === ordinary || mapped === this.skillWeapon
                    const selectedLinked = selectedWeapon === ordinary || selectedWeapon === this.skillWeapon
                    if (linked && selectedLinked) return attrs.weapon
                }
            }
            return weaponAttrs.get(key)
        }
        const getWeaponAttr = (fieldName: string, base?: string) => getCalculatedWeaponAttr(base)?.[fieldName as keyof WeaponAttr] || 0
        const conditionalProps = this.getConditionalBuffPropsList()
        const getSkillAttr = (fieldName: string, base?: string, skillContext?: LeveledSkill) =>
            (skillContext
                ? skillContext.getFieldsWithAttr(attrs, conditionalProps, rangedMulti)
                : skillAttrs?.get(base || this.baseName)
            )?.find(v => v.safeName.includes(fieldName) || v.exprName.includes(fieldName))
        type TemporaryAttributes = Record<string, number>
        /**
         * 字段攻击来源覆写（BaseAttr 键：ATK_Char/ATK_Melee…）。
         * @param fieldName AST字段名
         * @param base 字段命名空间
         * @returns "角色"/"近战"/"远程"；未显式指定时返回 undefined（按当前归属行为）
         */
        const getFieldAttackBase = (fieldName?: string, base?: string, skillContext?: LeveledSkill) => {
            if (!fieldName) return undefined
            const attackBase = getSkillAttr(fieldName, base, skillContext)?.基础
            return attackBase === "角色" || attackBase === "近战" || attackBase === "远程" ? attackBase : undefined
        }
        /**
         * 获取武器伤害关键词对应的装备类型。
         * @param fieldName AST字段名
         * @returns 对应装备类型；普通字段返回 undefined
         */
        const getWeaponFieldBase = (fieldName?: string) =>
            fieldName ? weaponDamageFieldBaseMap[fieldName as keyof typeof weaponDamageFieldBaseMap] : undefined
        /**
         * 获取伤害字段实际使用的武器面板键。
         * @param base 字段命名空间
         * @param fieldName 字段名
         * @returns 武器面板键；非武器伤害字段返回 undefined
         */
        const getWeaponDamageBase = (base?: string, fieldName?: string, skillContext?: LeveledSkill) => {
            const keywordBase = getWeaponFieldBase(fieldName)
            if (keywordBase) return keywordBase
            // 基础覆写："角色" 不用武器面板；"近战"/"远程" 强制用对应槽位面板
            const attackBase = getFieldAttackBase(fieldName, base, skillContext)
            if (attackBase === "角色") return undefined
            if (attackBase === "近战" || attackBase === "远程") return attackBase
            const key = base || this.baseName
            if (!weaponsMap.has(key) || !fieldName) return undefined
            if (["[攻击]", "[防御]", "[生命]"].includes(fieldName)) return key
            const field = getSkillAttr(fieldName, base, skillContext)
            return field && (field.名称.endsWith("伤害") || field.名称.endsWith("伤害倍率")) ? key : undefined
        }
        /**
         * 获取武器面板对应的实际基础武器，同律继承时返回被继承武器。
         * @param base 武器面板键
         * @returns 用于读取基础值的实际武器
         */
        const getEffectiveWeapon = (base: string) => {
            const weapon = weaponsMap.get(base)
            if (weapon instanceof LeveledSkillWeapon && weapon.inherit) {
                return weapon.inherit === "melee" ? this.meleeWeapon : this.rangedWeapon
            }
            return weapon
        }
        /**
         * 获取武器临时加成使用的基础值。
         * @param weapon 实际基础武器
         * @param attribute 武器面板属性名
         * @returns 对应基础值；无独立基础字段的属性以1为基准
         */
        const getWeaponAttributeBase = (weapon: LeveledWeapon | LeveledSkillWeapon, attribute: keyof WeaponAttr) => {
            const baseAttribute = weaponAttributeBaseMap[attribute as keyof typeof weaponAttributeBaseMap]
            if (!baseAttribute) return 1
            const baseValue = weapon[baseAttribute as keyof typeof weapon]
            return typeof baseValue === "number" ? baseValue : 0
        }
        /**
         * 生成当前武器伤害字段使用的临时武器面板。
         * @param base 字段命名空间
         * @param fieldName 字段名
         * @param temporaryAttributes 临时加成值
         * @returns 应用 y += base * x 后的武器面板
         */
        const getTemporaryWeaponAttr = (
            base?: string,
            fieldName?: string,
            temporaryAttributes?: TemporaryAttributes,
            skillContext?: LeveledSkill
        ) => {
            const weaponBase = getWeaponDamageBase(base, fieldName, skillContext)
            const weaponAttr = getCalculatedWeaponAttr(weaponBase || base)
            if (!weaponBase || !weaponAttr || !temporaryAttributes) return weaponAttr
            const weapon = getEffectiveWeapon(weaponBase)
            if (!weapon) return weaponAttr
            const fieldWeaponAttr = { ...weaponAttr }
            const writableWeaponAttr = fieldWeaponAttr as unknown as Record<string, number>
            for (const [attribute, value] of Object.entries(temporaryAttributes)) {
                const currentValue = weaponAttr[attribute as keyof WeaponAttr]
                if (typeof currentValue !== "number") continue
                writableWeaponAttr[attribute] = currentValue + getWeaponAttributeBase(weapon, attribute as keyof WeaponAttr) * value
            }
            return fieldWeaponAttr
        }
        /**
         * 获取当前字段使用的角色属性，并依次应用召唤物继承与字段临时属性。
         * @param base 字段所属技能或武器
         * @param temporaryAttributes 仅对当前字段生效的属性增量
         * @param fieldName 字段名
         * @returns 当前字段的独立属性上下文
         */
        const getSummonAttrs = (
            base?: string,
            temporaryAttributes?: TemporaryAttributes,
            fieldName?: string,
            skillContext?: LeveledSkill
        ) => {
            const key = base || this.baseName
            const summonSkill = skillContext || this.allSkills.find(skill => skill.名称 === key)
            // 召唤物属性继承判断：字段 tag 含「召唤物」（如「[召唤物·战车]技能伤害」字段带 tag:["召唤物"]）即继承召唤物属性，不再依赖字段名或技能声明
            const summonField = fieldName
                ? summonSkill?.字段.find(
                      f => f.safeName.includes(fieldName) || f.exprName.includes(fieldName) || f.名称.includes(fieldName)
                  )
                : undefined
            const isSummonField = !!summonField?.tag?.includes("召唤物")
            const summonRatio = isSummonField ? attrs.召唤物属性继承比例 : 1
            const currentAttrs =
                summonRatio === 1
                    ? attrs
                    : {
                          ...attrs,
                          攻击: attrs.攻击 * summonRatio,
                          昂扬: attrs.昂扬 * summonRatio,
                          背水: attrs.背水 * summonRatio,
                      }
            // 条件BUFF（filter）：字段名/tag命中时把属性增量合并进该字段的独立属性上下文
            const cacheKey = fieldName ? `${key}::${fieldName}` : ""
            if (fieldName && !conditionalBuffCache.has(cacheKey)) {
                conditionalBuffCache.set(cacheKey, this.getConditionalBuffProps(fieldName, summonField?.tag))
            }
            const conditionalProps = fieldName ? conditionalBuffCache.get(cacheKey) : undefined
            let scopedAttrs = currentAttrs
            if (conditionalProps) {
                scopedAttrs = { ...currentAttrs }
                const writableAttrs = scopedAttrs as unknown as Record<string, number>
                for (const [attribute, value] of Object.entries(conditionalProps)) {
                    // 乘法池属性（独立增伤系列等）在全局以 Π(1+v) 聚合，字段级合并同样按乘法叠加
                    if (isMultiplicativeAttr(attribute)) {
                        if (typeof writableAttrs[attribute] !== "number") continue
                        writableAttrs[attribute] = (1 + writableAttrs[attribute]) * (1 + value) - 1
                        continue
                    }
                    // 平值属性（固定攻击/固定生命等）与临时属性同口径：映射到基础属性平值加算
                    const targetAttribute = temporaryFlatAttributeMap[attribute] || attribute
                    if (typeof writableAttrs[targetAttribute] !== "number") continue
                    writableAttrs[targetAttribute] += value
                }
            }
            if (!temporaryAttributes) return scopedAttrs
            const fieldAttrs = { ...scopedAttrs }
            const writableAttrs = fieldAttrs as unknown as Record<string, number>
            const temporaryWeaponAttr = getTemporaryWeaponAttr(base, fieldName, temporaryAttributes, skillContext)
            for (const [attribute, value] of Object.entries(temporaryAttributes)) {
                if (
                    getWeaponDamageBase(base, fieldName, skillContext) &&
                    typeof temporaryWeaponAttr?.[attribute as keyof WeaponAttr] === "number"
                )
                    continue
                // 固定攻击/固定生命 等按平值折叠的属性：映射到对应基础属性（攻击/生命）平值加算
                const flatTarget = temporaryFlatAttributeMap[attribute]
                const targetAttribute = flatTarget || attribute
                if (typeof attrs[targetAttribute as keyof typeof attrs] !== "number") throw new Error(`找不到临时属性: "${attribute}"`)
                writableAttrs[targetAttribute] = (writableAttrs[targetAttribute] || 0) + value
            }
            return fieldAttrs
        }
        const isDamageSkillField = (fieldName: string, base?: string, skillContext?: LeveledSkill) => {
            if (["[攻击]", "[防御]", "[生命]"].includes(fieldName) || getWeaponFieldBase(fieldName)) return true
            const field = getSkillAttr(fieldName, base, skillContext)
            // 仅名称以「伤害」结尾的字段是伤害量；「…伤害倍率」是逐级倍率，表达式按原值读取
            return !!field && field.名称.endsWith("伤害")
        }
        const damageCache = new Map<string, DamageResult>()
        const getWeaponAttackTypeBonus = (
            base: string | undefined,
            fieldName: string | undefined,
            attribute: "增伤" | "独立增伤",
            skillContext?: LeveledSkill
        ) => {
            // 与 getDamage 的 key 解析保持一致（含武器伤害关键字 "[近战]"/"[远程]"/"[同律]"），
            // 确保武器伤害与技能伤害两条路由都用同一套 tag 判断逻辑定位字段
            const weaponFieldBase = getWeaponFieldBase(fieldName)
            const key = weaponFieldBase || base || this.baseName
            // 武器实例按 tag 归属键定位（近战 tag → 近战武器），字段 tag 查找仍用未绑定键：
            // 绑定后的槽位键（如「近战」）不是技能命名空间，会让 getFieldTags 丢失蓄力攻击等 tag
            const weapon =
                weaponsMap.get(getWeaponBoundKey(key, fieldName, key === weaponFieldBase ? undefined : base, skillContext)) ||
                this.selectedWeapon ||
                this.meleeWeapon
            // 面板来源按字段所属武器槽位显式传入；继承型同律在 getWeaponAttackTypeBonus 入口解析为被继承武器，按普通面板口径
            return this.getWeaponAttackTypeBonus(weapon.类型, key, fieldName, attribute, weapon, skillContext, this.panelSourceOf(weapon))
        }
        /**
         * 武器归属键解析：tag 含「武器」的角色技能字段（如同律武器聚合的来源字段）
         * 归属同律武器面板。命名空间本身已是武器槽/武器技能名时不重定向。
         * @param key 命名空间键
         * @param fieldName 字段名
         * @param base 字段命名空间
         * @param skillContext 技能上下文
         * @returns 用于武器面板/实例查表的键
         */
        const getWeaponBoundKey = (key: string, fieldName?: string, base?: string, skillContext?: LeveledSkill) => {
            if (weaponsMap.has(key)) return key
            if (!fieldName) return key
            const field = getSkillAttr(fieldName, base, skillContext)
            const tags = field?.tag
            if (!tags?.includes("武器")) return key
            // 武器伤害按 tag 的武器类型归属面板：tag 含「近战」取近战面板、含「远程」取远程面板；
            // 无类型细分时（纯「武器」）回退同律槽位
            if (tags.includes("近战")) return "近战"
            if (tags.includes("远程")) return "远程"
            if (this.skillWeapon) return "同律"
            return key
        }
        const getDamage = (base?: string, fieldName?: string, temporaryAttributes?: TemporaryAttributes, skillContext?: LeveledSkill) => {
            const weaponFieldBase = getWeaponFieldBase(fieldName)
            const key = weaponFieldBase || base || this.baseName
            const cacheKey = fieldName ? `${key}::${fieldName}` : key
            if (!temporaryAttributes && damageCache.has(cacheKey)) return damageCache.get(cacheKey)!
            const field = fieldName ? getSkillAttr(fieldName, base, skillContext) : undefined
            // 基础覆写："角色" 按角色面板（无武器归属的技能链路）结算；"近战"/"远程" 强制用对应槽位面板
            const attackBaseOverride = field?.基础 === "角色" || field?.基础 === "近战" || field?.基础 === "远程" ? field.基础 : undefined
            const effectiveKey =
                attackBaseOverride === "角色" ? undefined : (attackBaseOverride ?? getWeaponBoundKey(key, fieldName, base, skillContext))
            const weapon = effectiveKey ? weaponsMap.get(effectiveKey) : undefined
            const weaponAttr =
                attackBaseOverride === "角色"
                    ? undefined
                    : getTemporaryWeaponAttr(
                          attackBaseOverride ?? getWeaponBoundKey(key, fieldName, base, skillContext),
                          fieldName,
                          temporaryAttributes,
                          skillContext
                      )
            const skillAttrsContext = getSummonAttrs(key, temporaryAttributes, fieldName, skillContext)
            const fieldDamageType = field?.伤害类型
            const fieldTag = field?.tag
            // 乘区与分量按字段 tag 结算：tag 含「技能」走技能池（技能伤害 + 技能追伤 + 纯元素分量），
            // 含「武器」走武器池；无 tag 按归属回退（有武器面板→武器池，否则→技能池）。
            // 双爆（暴击/触发）按归属结算，见 calculateDamage。
            // 基础覆写为"角色"时强制走技能池（无武器归属的技能链路），否则按 tag/归属判定
            const isSkillPool = attackBaseOverride === "角色" ? true : fieldTag ? fieldTag.includes("技能") : !weapon
            // 箭雨的独立降伤只作用于武器自身攻击：100% 灾厄伤害字段豁免，且只剔除箭雨自身词条
            const arrowRainPenalty =
                weapon && fieldDamageType === "灾厄" && weapon.类型 === "远程" && this.rangedMods.some(v => v?.id === 43604) ? -0.6 : 0
            const attackTypeDamageBonus = getWeaponAttackTypeBonus(key, fieldName, "增伤", skillContext)
            const attackTypeIndependentDamageBonus = getWeaponAttackTypeBonus(key, fieldName, "独立增伤", skillContext)
            // 技能池 + 有武器面板：触发期望按「武器面板触发 + 技能触发」封顶后的覆盖率结算（未触发 1 倍）。
            // 面板触发区与属性增伤区不能按旧路径重写：把武器增伤/武器独立增伤乘进技能池会把
            // 武器追加伤害清零（丢了技能追伤）、把武器攻分量套在技能分量上，全部显式参数传入。
            const skillTriggerCoverage =
                isSkillPool && weapon && weaponAttr
                    ? Math.min(1, Math.max(0, (skillAttrsContext.技能触发 || 0) + (weaponAttr.触发 ?? 0)))
                    : 1
            const damage = this.calculateDamage(skillAttrsContext, weapon, weaponAttr, {
                damageType: fieldDamageType,
                fieldTag,
                isSkillPool,
                isSummon: !!fieldTag?.includes("召唤物"),
                skillTriggerCoverage,
                attackTypeDamageBonus,
                attackTypeIndependentBonus: attackTypeIndependentDamageBonus,
                weaponIndependentPenalty: arrowRainPenalty,
            })
            // 充盈乘区（独立额外乘区，统一在字段层结算，覆盖武器伤害与技能伤害）：
            // 1) 字段带 tag ["充盈"]（社区别名）或上游 DamageTag ["HyperTrigger"] 时，伤害整体 × 充盈威力。
            // 2) 否则按 转充盈 属性：转充盈: X 把 X 比例伤害视为充盈伤害并享受充盈威力加成，等价于整体 × (1 + X × (充盈威力 - 1))。
            // 3) 两者互斥：字段已是充盈类型时 转充盈 不再重复计乘。
            // 用字段上下文属性（skillAttrsContext 已汇总字段临时属性，如 {转充盈:1,充盈威力:1}）。
            const fullnessField = field
            let fullnessMultiplier = 1
            if (fullnessField?.tag?.includes("充盈") || fullnessField?.tag?.includes("HyperTrigger")) {
                fullnessMultiplier = skillAttrsContext.充盈威力 ?? 1
            } else {
                const convertFullness = Math.max(0, skillAttrsContext.转充盈 || 0)
                if (convertFullness > 0) fullnessMultiplier = 1 + convertFullness * ((skillAttrsContext.充盈威力 ?? 1) - 1)
            }
            if (fullnessMultiplier !== 1) {
                for (const key of Object.keys(damage) as (keyof DamageResult)[]) {
                    const value = damage[key]
                    if (typeof value === "number") {
                        ;(damage as unknown as Record<string, number>)[key] = value * fullnessMultiplier
                    }
                }
            }
            if (!temporaryAttributes) damageCache.set(cacheKey, damage)
            return damage
        }
        const defCache = new Map<string, number>()
        const getDef = (base?: string, fieldName?: string, temporaryAttributes?: TemporaryAttributes, skillContext?: LeveledSkill) => {
            const key = base || this.baseName
            // 技能伤害字段视为技能伤害：防御按技能口径结算，吃技能无视防御；基础覆写为"角色"同样走技能口径
            const fieldForDef = fieldName ? getSkillAttr(fieldName, base, skillContext) : undefined
            const isSkillField = (fieldForDef?.tag?.includes("技能") ?? false) || fieldForDef?.基础 === "角色"
            const boundKey =
                fieldForDef?.tag?.includes("武器") && this.skillWeapon ? getWeaponBoundKey(key, fieldName, base, skillContext) : key
            const isWeapon = !isSkillField && !!(weaponsMap.get(boundKey) && getCalculatedWeaponAttr(boundKey))
            // 条件BUFF按字段命中：防御乘区始终取字段级属性上下文，缓存键带上字段条件签名（命名空间 + 字段名）
            const cacheKey = `${isWeapon ? "weapon" : "skill"}::${key}::${fieldName ?? ""}`
            if (!temporaryAttributes && defCache.has(cacheKey)) return defCache.get(cacheKey)!
            const def = this.calculateDefenseMultiplier(
                getSummonAttrs(key, temporaryAttributes, fieldName, skillContext),
                undefined,
                !isWeapon
            )
            if (!temporaryAttributes) defCache.set(cacheKey, def)
            return def
        }
        /**
         * 解析并计算技能表达式，如 "{%}×3+{%}"
         * @param format 表达式格式字符串
         * @param value1 第一个值（按出现顺序）
         * @param value2 第二个值（按出现顺序）
         * @param baseValue 基础属性值（用于 {%} 占位符的乘法）
         * @returns 计算结果
         */
        const evaluateExpression = (format: string, value1: number, value2: number = 0, baseValue: number = 0): number => {
            // 使用统一计数器和单个正则表达式处理所有占位符
            let count = 0

            let expr = format.replace(/\{%\}|\{\}/g, match => {
                count++
                const value = count % 2 === 1 ? value1 : value2

                // 根据占位符类型决定是否乘以 baseValue
                if (match === "{%}") {
                    return `(${value} * ${baseValue})`
                } else {
                    return value.toString()
                }
            })

            expr = expr.replace(/×/g, "*")

            try {
                const formatAst = parseAST(expr, CharBuild.macros)
                const result = evaluate(formatAst)
                return Number.isNaN(result) ? value1 * baseValue : result
            } catch {
                try {
                    // 只允许基本算术运算
                    const safeExpr = expr.replace(/[^0-9+\-*/.()\s]/g, "")
                    const result = new Function(`return ${safeExpr}`)()
                    return Number.isNaN(result) ? value1 * baseValue : result
                } catch {
                    return value1 * baseValue
                }
            }
        }

        const customVariableExpressions = ctx.customVariableExpressions
        const evaluateCustomVariable = (fieldName: string) => {
            const expression = customVariableExpressions.get(fieldName)
            if (!expression) return undefined
            if (customVariableValueCache.has(fieldName)) return customVariableValueCache.get(fieldName)!
            if (resolvingVariables.has(fieldName)) return 0

            resolvingVariables.add(fieldName)
            // 复用同一上下文：嵌套求值的 attrs 与构筑状态均未变，无需重建武器面板/技能字段
            const value = this.evaluateAST(expression, attrs, resolvingVariables, customVariableValueCache, undefined, ctx)
            resolvingVariables.delete(fieldName)
            const safeValue = Number.isFinite(value) ? value : 0
            customVariableValueCache.set(fieldName, safeValue)
            return safeValue
        }

        const customFunctionDefinitions = ctx.customFunctionDefinitions
        const functionBodyAstCache = ctx.functionBodyAstCache
        const resolvingFunctions = new Set<string>()
        /**
         * 求值自定义函数调用：将实参绑定到形参后求值函数体。
         * @param name 函数名
         * @param args 已求值的实参
         * @param currentScope 调用处的参数作用域
         * @returns 计算结果；未找到定义时返回 undefined
         */
        const evaluateCustomFunction = (name: string, args: number[], currentScope: Map<string, number>): number | undefined => {
            const definition = customFunctionDefinitions.get(name)
            if (!definition) return undefined
            if (definition.params.length !== args.length) {
                throw new Error(`函数 "${name}" 需要 ${definition.params.length} 个参数,实际传入 ${args.length} 个`)
            }
            if (resolvingFunctions.has(name)) return 0 // 检测到递归调用，返回 0 避免死循环
            let bodyAst = functionBodyAstCache.get(definition.expression)
            if (!bodyAst) {
                bodyAst = parseAST(definition.expression, CharBuild.macros)
                functionBodyAstCache.set(definition.expression, bodyAst)
            }
            const nextScope = new Map(currentScope)
            definition.params.forEach((param, index) => nextScope.set(param, args[index]))
            resolvingFunctions.add(name)
            try {
                return evaluate(bodyAst, undefined, nextScope)
            } finally {
                resolvingFunctions.delete(name)
            }
        }

        /**
         * 解析标识符值。! 后缀（forceAttr）强制按属性解析：跳过技能字段与自定义变量的匹配，
         * 只从武器属性/角色属性中取值，解决含特定字符的技能字段挤占属性查询的问题。
         * @param fieldName 字段名
         * @param ns 命名空间
         * @param temporaryAttributes 临时属性
         * @param forceAttr 是否强制按属性值解析
         * @param currentScope 函数参数作用域
         * @returns 解析结果
         */
        const evaluateIdentity = (
            fieldName: string,
            ns?: string,
            temporaryAttributes?: TemporaryAttributes,
            forceAttr = false,
            currentScope?: Map<string, number>,
            skillContext?: LeveledSkill
        ) => {
            // 协战命名空间优先隔离（自身名除外）：只读协战最终属性，不参与技能 / 武器 / 主控面板查询；
            // 括号伪字段与 DOT伤害 依赖当前面板，不属于协战最终属性
            if (ns && ns !== this.char.名称 && this.teamResolver?.isTeamNamespace(ns)) {
                if (fieldName === "DOT伤害" || MAIN_PANEL_PSEUDO_FIELDS.has(fieldName)) return 0
                return this.teamResolver.attrOf(ns, fieldName) ?? 0
            }
            // 协战技能命名空间：在协战构筑上下文中求值该字段（本地同名技能优先，已绑定 skillContext）
            if (ns && !forceAttr && !skillContext && this.isTeamSkillNamespace(ns)) {
                return this.teamResolver?.skillFieldOf?.(ns, fieldName) ?? 0
            }
            // DOT伤害 特殊标识符：无命名空间为全部来源，加命名空间只计算该命名空间内的 DOT 伤害
            // （如 角色::DOT伤害 技能分量 / melee::DOT伤害 近战分量 / ranged::DOT伤害 远程分量）
            if (fieldName === "DOT伤害") {
                return this.calculateDotDamage(ns, attrs)
            }
            if (!ns && !forceAttr && currentScope?.has(fieldName)) return currentScope.get(fieldName)!
            if (!forceAttr && !ns) {
                const customValue = evaluateCustomVariable(fieldName)
                if (customValue !== undefined) return customValue
            }
            if (ns) {
                // 自身角色名：直接读当前面板（主控即来源 / 协战自身引用），不新建 build
                if (ns === this.char.名称) return evaluateAttr(fieldName, ns, temporaryAttributes, skillContext) || 0
                const skillValue = forceAttr ? 0 : evaluateSkill(fieldName, ns, temporaryAttributes, skillContext)
                if (skillValue) return skillValue
                const weaponValue = evaluateWeaponAttr(fieldName, ns)
                if (weaponValue) return weaponValue
                // 未知命名空间（如未 bind 的函数体里拼错的角色名）直接 0，不得回落主控属性
                if (!WEAPON_NAMESPACE_ALIASES.has(ns) && !weaponsMap.has(ns) && !this.resolveSkillContext(ns)) return 0
                return evaluateAttr(fieldName, ns, temporaryAttributes, skillContext) || 0
            }
            return (
                (forceAttr ? 0 : evaluateSkill(fieldName, ns, temporaryAttributes, skillContext)) ||
                evaluateAttr(fieldName, ns, temporaryAttributes, skillContext) ||
                evaluateWeaponAttr(fieldName, ns) ||
                0
            )
        }

        function evaluateMember(
            memberName?: string,
            ns?: string,
            fieldName?: string,
            temporaryAttributes?: TemporaryAttributes,
            skillContext?: LeveledSkill
        ) {
            const damage = getDamage(ns, fieldName, temporaryAttributes, skillContext)
            // 无成员访问（裸伤害字段）：返回完整期望伤害乘区（默认伤害系数）
            if (!memberName) return damage.expectedDamage
            memberName = memberName?.replace(/非|低/g, "未")
            if (memberName === "N") return damage.noHpDamage
            if (memberName === "物理") return damage.physicalDamage ?? 0
            if (memberName === "元素") return damage.elementDamage ?? damage.expectedDamage
            if (memberName === "暴击") return damage.higherCritExpectedTrigger || damage.expectedDamage
            if (memberName === "未暴击") return damage.lowerCritExpectedTrigger || damage.expectedDamage
            if (memberName === "触发") return damage.expectedCritTrigger || damage.expectedDamage
            if (memberName === "未触发") return damage.expectedCritNoTrigger || damage.expectedDamage
            if (memberName === "暴击触发" || memberName === "触发暴击") return damage.higherCritTrigger || damage.expectedDamage
            if (memberName === "未触发暴击" || memberName === "暴击未触发") return damage.higherCritNoTrigger || damage.expectedDamage
            if (memberName === "触发未暴击" || memberName === "未暴击触发") return damage.lowerCritTrigger || damage.expectedDamage
            if (memberName === "未暴击未触发" || memberName === "未触发未暴击") return damage.lowerCritNoTrigger || damage.expectedDamage
            return 0
        }

        /**
         * 计算技能值
         * @param fieldName 技能字段名
         * @param ns 命名空间
         * @returns 计算结果
         */
        function evaluateSkill(fieldName: string, ns?: string, temporaryAttributes?: TemporaryAttributes, skillContext?: LeveledSkill) {
            const weaponFieldBase = getWeaponFieldBase(fieldName)
            const fieldBase = weaponFieldBase || ns
            const currentAttrs = getSummonAttrs(fieldBase, temporaryAttributes, fieldName, skillContext)
            if (weaponFieldBase) {
                if (!weaponsMap.has(weaponFieldBase)) return 0
                const fieldWeaponAttr = getTemporaryWeaponAttr(weaponFieldBase, fieldName, temporaryAttributes, skillContext)
                return (
                    (currentAttrs.攻击 + (fieldWeaponAttr?.攻击 || 0)) *
                    getDef(weaponFieldBase, fieldName, temporaryAttributes, skillContext)
                )
            }
            if (fieldName === "[攻击]") {
                const fieldWeaponAttr = getTemporaryWeaponAttr(ns, fieldName, temporaryAttributes, skillContext)
                return (currentAttrs.攻击 + (fieldWeaponAttr?.攻击 || 0)) * getDef(ns, fieldName, temporaryAttributes, skillContext)
            } else if (fieldName === "[防御]") return currentAttrs.防御 * getDef(ns, fieldName, temporaryAttributes, skillContext)
            else if (fieldName === "[生命]") return currentAttrs.生命 * getDef(ns, fieldName, temporaryAttributes, skillContext)
            const field = getSkillAttr(fieldName, ns, skillContext)

            if (!field) return 0
            if (field.名称.endsWith("伤害") || field.名称.endsWith("治疗")) {
                let baseDamage = 0
                const value1 = field.值
                const value2 = field.值2 || 0

                // 计算基础属性值（含上游 BaseAttr 语义：基础覆写强制指定攻击来源面板）
                let baseValue = 0
                if (field.基础 === "角色") {
                    baseValue = currentAttrs.攻击
                } else if (field.基础 === "近战" || field.基础 === "远程") {
                    const patk = getTemporaryWeaponAttr(field.基础, fieldName, temporaryAttributes, skillContext)?.攻击 || 0
                    baseValue = currentAttrs.攻击 + patk
                } else if (field.属性 === "生命") {
                    baseValue = currentAttrs.生命
                } else if (field.属性 === "防御") {
                    baseValue = currentAttrs.防御
                } else {
                    const patkBase = getWeaponBoundKey(ns ?? fieldName, fieldName, ns, skillContext)
                    const patk = getTemporaryWeaponAttr(patkBase, fieldName, temporaryAttributes, skillContext)?.攻击 || 0
                    baseValue = currentAttrs.攻击 + patk
                }

                if (typeof field.格式 === "string") {
                    baseDamage = evaluateExpression(field.格式, value1, value2, baseValue)
                } else {
                    baseDamage = value1 * baseValue + value2
                }

                if (field.名称.endsWith("治疗")) return baseDamage // 治疗不考虑防御
                return baseDamage * getDef(ns, fieldName, temporaryAttributes, skillContext)
            }
            return typeof field.值 === "number" ? field.值 : 0
        }
        function evaluateAttr(fieldName: string, ns?: string, temporaryAttributes?: TemporaryAttributes, skillContext?: LeveledSkill) {
            const currentAttrs = temporaryAttributes ? getSummonAttrs(ns, temporaryAttributes, fieldName, skillContext) : attrs
            return fieldName in currentAttrs ? (currentAttrs[fieldName as keyof CharAttr] ?? 0) : 0
        }
        function evaluateWeaponAttr(fieldName: string, ns?: string) {
            if (fieldName === "武器攻击") fieldName = "攻击"
            return getWeaponAttr(fieldName, ns)
        }
        /**
         * 合并字段后缀声明的临时属性，同名属性按增量累加。
         * @param attributes AST中的临时属性声明
         * @param inheritedAttributes 外层已经生效的临时属性
         * @returns 合并后的临时属性
         */
        const mergeTemporaryAttributes = (
            attributes: Extract<ASTNode, { type: "temporary_attributes" }>["attributes"],
            inheritedAttributes?: TemporaryAttributes,
            currentScope?: Map<string, number>
        ) => {
            const mergedAttributes = { ...inheritedAttributes }
            for (const attribute of attributes) {
                // `自属性追伤` 是输入侧别名，按角色自身元素折叠进 `<元素>属性追伤`
                //（面板不携带 `自属性追伤`，不折叠会写不进面板）；聚合 `追加伤害` 只读，写入惰性忽略
                const name = foldChaseKeyForChar(attribute.name, this.char.属性)
                if (name === LEGACY_ADDITIONAL_DAMAGE_KEY || name === CHASE_TYPE_COUNT_KEY) continue
                mergedAttributes[name] = (mergedAttributes[name] || 0) + evaluate(attribute.value, inheritedAttributes, currentScope)
            }
            return mergedAttributes
        }
        /**
         * 从成员访问对象中提取原始字段及其临时属性。
         * @param node 成员访问的对象节点
         * @param temporaryAttributes 外层已经生效的临时属性
         * @param currentScope 函数参数作用域
         * @returns 字段节点与合并后的临时属性；非字段对象返回 undefined
         */
        const getPropertyContext = (
            node: ASTNode,
            temporaryAttributes?: TemporaryAttributes,
            currentScope?: Map<string, number>
        ): { property: Extract<ASTNode, { type: "property" }>; temporaryAttributes?: TemporaryAttributes } | undefined => {
            if (node.type === "property") return { property: node, temporaryAttributes }
            if (node.type !== "temporary_attributes") return undefined
            return getPropertyContext(
                node.target,
                mergeTemporaryAttributes(node.attributes, temporaryAttributes, currentScope),
                currentScope
            )
        }
        // AST求值函数
        const evaluate = (node: ASTNode, temporaryAttributes?: TemporaryAttributes, currentScope?: Map<string, number>): number => {
            switch (node.type) {
                case "number":
                    return node.value

                case "binary": {
                    const left = evaluate(node.left, temporaryAttributes, currentScope)
                    const right = evaluate(node.right, temporaryAttributes, currentScope)
                    switch (node.operator) {
                        case "+":
                            return left + right
                        case "-":
                            return left - right
                        case "*":
                            return left * right
                        case "/":
                            return right !== 0 ? left / right : 0
                        case "%":
                            return right !== 0 ? left % right : 0
                        case "//":
                            return right !== 0 ? Math.floor(left / right) : 0
                        default:
                            throw new Error(`未知的二元运算符: ${node.operator}`)
                    }
                }

                case "unary": {
                    const argument = evaluate(node.argument, temporaryAttributes, currentScope)
                    switch (node.operator) {
                        case "+":
                            return +argument
                        case "-":
                            return -argument
                        default:
                            throw new Error(`未知的一元运算符: ${node.operator}`)
                    }
                }

                case "property": {
                    // 函数参数：直接返回绑定值，不参与伤害乘区
                    if (!node.namespace && !node.forceAttr && currentScope?.has(node.name)) return currentScope.get(node.name)!
                    const value = evaluateIdentity(
                        node.name,
                        node.namespace,
                        temporaryAttributes,
                        node.forceAttr,
                        currentScope,
                        node.skillContext
                    )
                    if (!node.forceAttr) {
                        if (!node.namespace && customVariableExpressions.has(node.name)) return value
                        // 只有真正的伤害字段才需要乘以默认的伤害系数
                        const skillValue = evaluateSkill(node.name, node.namespace, temporaryAttributes, node.skillContext)
                        if (skillValue && isDamageSkillField(node.name, node.namespace, node.skillContext)) {
                            return value * evaluateMember(undefined, node.namespace, node.name, temporaryAttributes, node.skillContext)
                        }
                    }
                    return value
                }

                case "function": {
                    const args = node.args.map(arg => evaluate(arg, temporaryAttributes, currentScope))
                    switch (node.name) {
                        case "min":
                            return Math.min(...args)
                        case "max":
                            return Math.max(...args)
                        case "floor":
                            return Math.floor(args[0])
                        case "ceil":
                            return Math.ceil(args[0])
                        case "or":
                            return args.find(v => v !== 0) ?? args[args.length - 1]
                        case "log":
                            return Math.log(args[0])
                        case "power":
                            return args[0] ** args[1]
                        case "hp":
                            return this.calculateDesperateMultiplier(attrs, args[0]) * this.calculateBoostMultiplier(attrs, args[0])
                        default:
                            break
                    }
                    const customFunctionValue = evaluateCustomFunction(node.name, args, currentScope || new Map())
                    if (customFunctionValue !== undefined) return customFunctionValue
                    throw new Error(`未知的函数: ${node.name}`)
                }

                case "member_access": {
                    // 对于成员访问，object部分不应该乘以默认伤害系数
                    // 所以我们需要重新计算object，但跳过默认伤害系数的乘法
                    const objectNode = node.object
                    const propertyContext = getPropertyContext(objectNode, temporaryAttributes, currentScope)

                    // 如果object是property节点，直接调用evaluateIdentity而不乘以evaluateMember()
                    let objectValue: number
                    if (propertyContext) {
                        objectValue = evaluateIdentity(
                            propertyContext.property.name,
                            propertyContext.property.namespace,
                            propertyContext.temporaryAttributes,
                            propertyContext.property.forceAttr,
                            currentScope,
                            propertyContext.property.skillContext
                        )
                    } else {
                        objectValue = evaluate(objectNode, temporaryAttributes, currentScope)
                    }

                    const memberName = node.property
                    // `.原值`：取技能字段逐级原值，不乘伤害成员系数
                    if (memberName === "原值") return objectValue
                    // `.初始值`：技能字段影响管线（技能威力等）与条件 BUFF 结算前的逐级原值；
                    // 非技能字段对象回退对象值本身
                    if (memberName === "初始值") {
                        if (propertyContext) {
                            const field = getSkillAttr(
                                propertyContext.property.name,
                                propertyContext.property.namespace,
                                propertyContext.property.skillContext
                            )
                            if (field && typeof field.初始值 === "number") return field.初始值
                        }
                        return objectValue
                    }
                    if (
                        propertyContext &&
                        (propertyContext.property.forceAttr ||
                            !isDamageSkillField(
                                propertyContext.property.name,
                                propertyContext.property.namespace,
                                propertyContext.property.skillContext
                            ))
                    ) {
                        return objectValue
                    }
                    return (
                        objectValue *
                        evaluateMember(
                            memberName,
                            propertyContext?.property.namespace,
                            propertyContext?.property.name,
                            propertyContext?.temporaryAttributes,
                            propertyContext?.property.skillContext
                        )
                    )
                }

                case "temporary_attributes":
                    return evaluate(node.target, mergeTemporaryAttributes(node.attributes, temporaryAttributes, currentScope), currentScope)

                default:
                    throw new Error(`未知的AST节点类型: ${(node as ASTNode).type}`)
            }
        }

        return evaluate(ast, undefined, scope)
    }

    get selectedWeapon() {
        let weapon: LeveledWeapon | LeveledSkillWeapon | undefined

        if (this.isMeleeWeapon) weapon = this.meleeWeapon
        else if (this.isRangedWeapon) weapon = this.rangedWeapon
        else if (this.isSkillWeapon) weapon = this.skillWeapon
        return weapon
    }

    get selectedSkillType() {
        if (this.isMeleeWeapon) return "近战"
        else if (this.isRangedWeapon) return "远程"
        else if (this.isSkillWeapon) return "同律"
        return "角色"
    }

    get selectedSkill() {
        const bt = this.baseName
        const skill = this.allSkills.find(s => s.名称 === bt)
        return skill
    }

    get selectedSkillKey() {
        const bt = this.baseName
        const index = this.skills.findIndex(s => s.名称 === bt)
        return index >= 0 ? ["E", "Q", ""][index] : ""
    }

    public checkModEffective(mod: LeveledMod, includeSelf = true): { isEffective: boolean; props: Record<string, any> } | undefined {
        if (!mod.生效?.条件) return undefined
        if (includeSelf && !this.mods.includes(mod) && mod.id !== this.auraMod?.id) {
            const clone = this.clone()
            clone.applyMods([mod])
            return clone.checkModEffective(mod, false)
        }
        const attrs = this.calculateAttributes()
        return mod.checkCondition(attrs, this.charModsWithAura, this.getConditionValues())
    }

    get isSkill() {
        return this.selectedSkillType === "角色"
    }
    get isMeleeWeapon() {
        return this.meleeWeaponSkills.some(skill => skill.名称 === this.baseName)
    }
    get isRangedWeapon() {
        return this.rangedWeaponSkills.some(skill => skill.名称 === this.baseName)
    }
    get isSkillWeapon() {
        return (
            this.skillWeaponSkills.some(skill => skill.名称 === this.baseName) ||
            !!(this.skillWeapon && this.skillWeapon.名称 === this.baseName)
        )
    }
    get is_melee() {
        return this.isMeleeWeapon
    }
    get is_ranged() {
        return this.isRangedWeapon
    }
    get is_skill() {
        return this.isSkillWeapon
    }

    get isTimeline() {
        return this.timeline !== undefined
    }
    /**
     * 主计算函数
     * @param props 武器、魔之楔或 buff
     * @returns 目标函数结果
     */
    public calculateOneTime(attrs?: ReturnType<typeof this.calculateWeaponAttributes>): number {
        const final = this.calculateTargetFunction(attrs)
        let finalDamage = 0
        if (final > 0) {
            if (this.enemy.currentShield > 0) {
                if (final >= this.enemy.currentShield) {
                    const { shieldDamage, overflow } = splitShieldDamage(final, this.enemy.currentShield)
                    this.enemy.currentShield = 0
                    const after = this.calculateTargetFunction(attrs)
                    const radio = final > 0 ? after / final : 0
                    const hpDmg = overflow * radio
                    this.enemy.currentHP -= hpDmg
                    finalDamage = shieldDamage + hpDmg
                } else {
                    finalDamage = final
                    this.enemy.currentShield -= final
                }
            } else {
                finalDamage = final
                this.enemy.currentHP -= finalDamage
            }
        }
        return finalDamage
    }
    /**
     * 主计算函数(包含时间线)
     * @param props 武器、魔之楔或 buff
     * @returns 目标函数结果
     */
    public calculate(): number {
        this.ensureSkillLevels()
        this.enemy.resetHP()
        const timeline = this.timeline
        if (!timeline) {
            return this.calculateOneTime()
        }

        let totalDamage = 0
        const buffItems = timeline.items
            .filter(i => i.lv)
            .map(i => {
                if (!i.buff) {
                    throw new Error(`时间线 BUFF "${i.name}" 缺少预构建实例`)
                }
                return { ...i, buff: i.buff }
            })
        const skillItems = timeline.items.filter(i => !i.lv)
        const skillLayers = groupBy(skillItems, i => i.track)
        const skillLayerKeys = Object.keys(skillLayers).map(Number).sort()

        function getBuffsAtTime(time: number, track: number) {
            // 查找当前轨道及后续轨道的 buff, 但不能超过下一层技能的轨道
            const maxTrack = skillLayerKeys.find(t => t > track) || Infinity
            return buffItems
                .filter(i => i.time <= time && i.time + i.duration >= time && i.track >= track && i.track < maxTrack)
                .map(i => i.buff)
        }

        function getHpPercentAtTime(time: number, hpData: [number, number][]): number {
            if (!hpData || hpData.length === 0) {
                return 0
            }

            if (time <= hpData[0][0]) {
                return hpData[0][1]
            }
            if (time >= hpData[hpData.length - 1][0]) {
                return hpData[hpData.length - 1][1]
            }

            for (let i = 0; i < hpData.length - 1; i++) {
                const [time1, hp1] = hpData[i]
                const [time2, hp2] = hpData[i + 1]

                if (time >= time1 && time <= time2) {
                    const ratio = (time - time1) / (time2 - time1)
                    return hp1 + (hp2 - hp1) * ratio
                }
            }

            return 0
        }

        const initHpPercent = this.hpPercent
        const initBaseName = this.baseName
        skillItems.forEach(i => {
            if (timeline.hp?.length > 0) {
                this.hpPercent = getHpPercentAtTime(i.time, timeline.hp)
            }

            const buffs = getBuffsAtTime(i.time, i.track)
            const build = buffs.length ? this.clone().applyBuffs(buffs) : this
            build.baseWithTarget = i.name
            const attrs = build.calculateWeaponAttributes()
            let eventDamage = build.calculateOneTime(attrs)
            // 召唤物
            const summon = build.selectedSkill?.召唤物
            if (summon) {
                const newAttr = build.calculateWeaponAttributes(build.meleeWeapon)
                const summonAttrs = build.selectedSkill.getFieldsWithAttr(newAttr, undefined, build.getRangedMulti())
                const duration = Math.min(summonAttrs.find(a => a.名称 === "召唤物持续时间")?.值 || 0, i.duration)
                const delay = summonAttrs.find(a => a.名称 === "召唤物攻击延迟")?.值 || 0
                const interval = summonAttrs.find(a => a.名称 === "召唤物攻击间隔")?.值 || 0
                const attackTimes = Math.floor((duration - delay) / interval)
                eventDamage *= attackTimes
            }

            if (attrs.weapon && this.selectedWeapon?.射速) {
                const reloadTime = attrs.weapon.装填 || 0
                const magazine = attrs.weapon.弹匣 || 1e11
                const attackSpeed = attrs.weapon.攻速 || 1
                const attackTime = magazine / attackSpeed
                // 攻击时间占比 = 攻击时间 / (攻击时间 + 装填时间)
                const atPercent = attackTime / (attackTime + reloadTime)
                const attackTimes = Math.floor(i.duration * atPercent * attackSpeed)
                eventDamage *= attackTimes
            }
            totalDamage += eventDamage
        })
        this.hpPercent = initHpPercent
        this.baseName = initBaseName
        if (this.timelineDPS) {
            totalDamage = timeline.totalTime > 0 ? totalDamage / timeline.totalTime : 0
        }
        return totalDamage
    }
    charModsExclusiveSeries = new Set<string>()
    meleeModsExclusiveSeries = new Set<string>()
    rangedModsExclusiveSeries = new Set<string>()
    skillModsExclusiveSeries = new Set<string>()
    charModsExclusiveNames = new Set<string>()
    meleeModsExclusiveNames = new Set<string>()
    rangedModsExclusiveNames = new Set<string>()
    skillModsExclusiveNames = new Set<string>()
    public applyMods(mods: LeveledMod[]) {
        const keys = ["charMods", "meleeMods", "rangedMods", "skillMods"] as const
        const toAddMods = {
            charMods: mods.filter(v => v.attrType === "角色"),
            meleeMods: mods.filter(v => v.attrType === "近战"),
            rangedMods: mods.filter(v => v.attrType === "远程"),
            skillMods: mods.filter(v => v.attrType.startsWith("同律")),
        }
        keys.forEach(key => {
            for (const mod of toAddMods[key]) {
                if (CharBuild.exclusiveSeries.includes(mod.系列)) {
                    if (!this[`${key}ExclusiveSeries`].has(mod.系列)) {
                        mod.excludeSeries.forEach(series => this[`${key}ExclusiveSeries`].add(series))
                    }
                }
                if (mod.系列 !== "契约者") {
                    // 记录非契约者MOD名称（用于名称互斥）
                    if (!this[`${key}ExclusiveNames`].has(mod.名称)) {
                        this[`${key}ExclusiveNames`].add(mod.名称)
                        this[key].push(mod)
                    }
                } else {
                    this[key].push(mod)
                }
            }
        })
        return this
    }

    public removeMods(mods: LeveledMod[]) {
        const keys = ["charMods", "meleeMods", "rangedMods", "skillMods"] as const
        const toAddMods = {
            charMods: mods.filter(v => v.attrType === "角色"),
            meleeMods: mods.filter(v => v.attrType === "近战"),
            rangedMods: mods.filter(v => v.attrType === "远程"),
            skillMods: mods.filter(v => v.attrType.startsWith("同律")),
        }
        keys.forEach(key => {
            for (const mod of toAddMods[key]) {
                const index = this[key].findIndex(m => m?.equals(mod))
                if (index !== -1) {
                    this[key] = this[key].splice(index, 1)
                    mod.excludeSeries.forEach(series => this[`${key}ExclusiveSeries`].delete(series))
                    this[`${key}ExclusiveNames`].delete(mod.名称)
                }
            }
        })
        return this
    }

    public applyBuffs(buffs: LeveledBuff[]) {
        const incomingNames = new Set(buffs.map(b => b.名称))
        // 已在场的同名BUFF叠加层数：时间线BUFF与技能自带BUFF同名时按等级相加，而不是各算一份
        this.buffs.forEach(b => {
            if (incomingNames.has(b.名称)) {
                b.等级++
            }
        })
        // 新BUFF按生效槽位入列（复合BUFF同时进普通槽位与code槽位）
        buffs.forEach(buff => {
            const existing = this.buffs.find(b => b.名称 === buff.名称)
            if (existing) {
                return
            }
            this.pushBuffToSlots(buff)
        })
        return this
    }

    public removeBuffs(buffs: LeveledBuff[] | string[]) {
        if (!buffs.length) return this
        const names = new Set(typeof buffs[0] === "string" ? (buffs as string[]) : (buffs as LeveledBuff[]).map(b => b.名称))
        this.buffs = this.buffs.filter(b => !names.has(b.名称))
        // 复合BUFF（如「伊薇4溯」）同一实例同时位于code槽位，需一并移除
        this.dynamicBuffs = this.dynamicBuffs.filter(b => !names.has(b.名称))
        return this
    }

    /**
     * 将BUFF加入对应生效槽位：复合BUFF（同时含code与普通属性）同时进入普通槽位与code槽位。
     * @param buff 目标BUFF
     */
    public pushBuffToSlots(buff: LeveledBuff) {
        if (!this.buffOrderIndex.has(buff)) this.buffOrderIndex.set(buff, this.buffOrderCounter++)
        if (buff.code) this.dynamicBuffs.push(buff)
        if (!buff.code || buff.properties.length > 0) this.buffs.push(buff)
    }

    /**
     * 按实例引用从对应生效槽位移除BUFF（复合BUFF同一实例可能同时位于两个槽位）。
     * @param buff 目标BUFF
     */
    public removeBuffFromSlots(buff: LeveledBuff) {
        const dynamicIndex = this.dynamicBuffs.indexOf(buff)
        if (dynamicIndex !== -1) this.dynamicBuffs.splice(dynamicIndex, 1)
        const normalIndex = this.buffs.indexOf(buff)
        if (normalIndex !== -1) this.buffs.splice(normalIndex, 1)
    }
    /** 收益计算用的临时槽位 平时不应该有任何值 */
    tempMod: LeveledMod | null = null
    /**
     * 计算单属性收益（加上属性值）。
     * @param props 武器、魔之楔或 buff
     * @param minus 是否按移除求收益
     * @param baseValue 当前构筑的基准伤害（缺省现算；worker 批量求收益时由调用方一次性传入，避免每个候选重复计算）
     * @returns 单属性值
     */
    public calcIncome(props: AbstractMod | LeveledBuff, minus = false, baseValue?: number): number {
        if (props instanceof LeveledBuff && props.hasDynamicAttr) {
            props = this.prepareBuff(props)
        }
        if (minus) {
            let mval = 0
            if (props instanceof LeveledBuff) {
                if (props.code) {
                    // 复合BUFF需同时从普通槽位与code槽位移除（如「伊薇4溯」的召唤物攻击速度+code部分）
                    this.buffs = this.buffs.filter(b => b.名称 !== props.名称)
                    this.dynamicBuffs = this.dynamicBuffs.filter(b => b.名称 !== props.名称)
                    mval = this.calculate()
                    this.pushBuffToSlots(props)
                } else if (props.hasDynamicAttr) {
                    return this.calcEquippedBuffIncome(props, baseValue)
                } else {
                    this.buffs.push(props.minusAttr)
                    mval = this.calculate()
                    this.buffs.pop()
                }
            } else {
                this.tempMod = props.minusAttr as LeveledMod
                mval = this.calculate()
                this.tempMod = null
            }
            // 移除后总伤害为 0（如移除技能触发唯一的来源使触发条件伤害归零）：相对收益无定义，按 0 处理
            if (Math.abs(mval) < Number.EPSILON) return 0
            return (baseValue ?? this.calculate()) / mval - 1
        } else {
            let mval = 0
            if (
                props instanceof LeveledWeapon &&
                props.类型 === "近战" &&
                (this.isMeleeWeapon || (this.isSkillWeapon && this.skillWeapon!.inherit === "melee"))
            ) {
                const temp = this.meleeWeapon
                this.meleeWeapon = props
                this.syncWeaponForgeEffective()
                mval = this.calculate()
                this.meleeWeapon = temp
                this.syncWeaponForgeEffective()
            } else if (
                props instanceof LeveledWeapon &&
                props.类型 === "远程" &&
                (this.isRangedWeapon || (this.isSkillWeapon && this.skillWeapon!.inherit === "ranged"))
            ) {
                const temp = this.rangedWeapon
                this.rangedWeapon = props
                this.syncWeaponForgeEffective()
                mval = this.calculate()
                this.rangedWeapon = temp
                this.syncWeaponForgeEffective()
            } else if (props instanceof LeveledBuff) {
                if (props.code) {
                    // 复合BUFF需同时进入普通槽位与code槽位
                    this.pushBuffToSlots(props)
                    mval = this.calculate()
                    this.removeBuffFromSlots(props)
                } else {
                    this.buffs.push(props)
                    mval = this.calculate()
                    this.buffs.pop()
                }
            } else {
                this.tempMod = props as LeveledMod
                mval = this.calculate()
                this.tempMod = null
            }
            // 当前总伤害为 0（如尚无任何触发来源）：相对收益无定义，按 0 处理
            const base = baseValue ?? this.calculate()
            if (Math.abs(base) < Number.EPSILON) return 0
            return mval / base - 1
        }
    }

    /**
     * 精确计算已装备BUFF的边际收益。
     * `source` 提供时按「名称 + 结构化来源身份」精确移除：同名不同来源的派生 BUFF
     * （多个天赋节点 / 装备位同名合成条目）互不牵连；缺省维持旧的按名整体移除口径。
     * @param buff 目标BUFF
     * @param baseValue 基准伤害（缺省现算）
     * @param source 结构化来源身份；缺省按名移除全部副本
     * @returns 移除该BUFF后的边际收益
     */
    public calcEquippedBuffIncome(buff: LeveledBuff, baseValue?: number, source?: BuffSource) {
        const base = baseValue ?? this.calculate()
        const matches = (item: LeveledBuff) => item.名称 === buff.名称 && (!source || isSameBuffSource(item.source, source))
        const copyBuild = this.clone()
        copyBuild.buffs = copyBuild.buffs.filter(item => !matches(item))
        copyBuild.dynamicBuffs = copyBuild.dynamicBuffs.filter(item => !matches(item))
        const withoutValue = copyBuild.calculate()
        if (Math.abs(withoutValue) < Number.EPSILON) return 0
        return base / withoutValue - 1
    }

    /**
     * 精确计算已装备魔之楔的边际收益。
     * 通过克隆当前构筑并真实移除指定槽位后重算，避免 `minusAttr`
     * 在条件联动、乘区耦合或属性上限场景下出现负值误判。
     * @param type 魔之楔槽位类型
     * @param index 槽位索引
     * @returns 移除该槽位后的边际收益
     */
    public calcEquippedModIncome(type: string, index: number, baseValue?: number): number {
        let resolvedType = type
        if (resolvedType === "同律" && this.skillWeapon?.inherit) {
            resolvedType = this.skillWeapon.inherit === "melee" ? "近战" : "远程"
        }

        const base = baseValue ?? this.calculate()
        const copyBuild = this.clone()

        /**
         * 按槽位类型移除克隆构筑中的对应魔之楔。
         */
        switch (resolvedType) {
            case "角色":
                copyBuild.charMods[index] = null
                break
            case "近战":
                copyBuild.meleeMods[index] = null
                break
            case "远程":
                copyBuild.rangedMods[index] = null
                break
            case "同律":
                copyBuild.skillMods[index] = null
                break
            default:
                return 0
        }

        const removedValue = copyBuild.calculate()
        if (!removedValue) {
            return 0
        }
        return base / removedValue - 1
    }

    /**
     * 计算候选魔之楔替换指定槽位后的收益（替换后总伤害 / 当前总伤害 - 1）。
     * 与 `calcIncome`（附加口径）不同：同系列 / 同名互斥下附加的新楔会被直接排除而恒得 0，
     * 只有真实落槽才能反映换上后的变化；选楔弹窗编辑的是固定槽位，一律走替换口径。
     * @param type 魔之楔槽位类型
     * @param index 被编辑的槽位索引
     * @param mod 候选魔之楔
     * @param baseValue 当前构筑的基准伤害（缺省现算；worker 批量求收益时由调用方一次性传入）
     * @returns 替换该槽位后的收益
     */
    public calcReplacementModIncome(type: string, index: number, mod: LeveledMod, baseValue?: number): number {
        let resolvedType = type
        if (resolvedType === "同律" && this.skillWeapon?.inherit) {
            resolvedType = this.skillWeapon.inherit === "melee" ? "近战" : "远程"
        }

        const base = baseValue ?? this.calculate()
        if (Math.abs(base) < Number.EPSILON) return 0
        let slot: (LeveledMod | null)[]
        switch (resolvedType) {
            case "角色":
                slot = this.charMods
                break
            case "近战":
                slot = this.meleeMods
                break
            case "远程":
                slot = this.rangedMods
                break
            case "同律":
                slot = this.skillMods
                break
            default:
                return 0
        }
        // 槽位越界（槽位数组与弹窗索引失配时）退化为附加口径，避免抛错导致整批收益丢失
        if (index < 0 || index >= slot.length) return this.calcIncome(mod, false, base)
        const prev = slot[index]
        slot[index] = mod
        const mval = this.calculate()
        slot[index] = prev
        return mval / base - 1
    }

    clone() {
        const cloned = new CharBuild({
            char: this.char.clone(),
            hpPercent: this.hpPercent,
            resonanceGain: this.resonanceGain,
            imbalance: this.imbalance,
            auraMod: this.auraMod ? this.auraMod.clone() : undefined,
            charMods: this.charMods.map(m => (m ? m.clone() : null)),
            meleeMods: this.meleeMods.map(m => (m ? m.clone() : null)),
            rangedMods: this.rangedMods.map(m => (m ? m.clone() : null)),
            skillMods: this.skillMods.map(m => (m ? m.clone() : null)),
            buffs: this.allBuffs.map(b => b.clone()),
            melee: this.meleeWeapon.clone(),
            ranged: this.rangedWeapon.clone(),
            baseName: this.baseName,
            enemyId: this.enemyId,
            enemy: this.enemy.clone(),
            enemyLevel: this.enemyLevel,
            enemyResistance: this.enemyResistance,
            targetFunction: this.targetFunction,
            customVariables: this.customVariables.map(variable => [...variable] as [string, string]),
            // 克隆只传基础等级：三键加成本身已在 buffs 里，重建时由引擎二次解析（避免双计）
            skillLevel: [...this.baseSkillLevel] as CharSkillLevels,
            timeline: this.timeline,
            timelineDPS: this.timelineDPS,
            teamWeaponCategories: [...this.teamWeaponCategories],
            extraMastery: this.extraMastery,
            dotSettings: { ...this.dotSettings },
            petBaseCd: this.petBaseCd,
            settings: this.settings,
            // 替换载荷来自静态数据，按引用共享即可
            skillReplacements: this.skillReplacements,
            // 解析器不复制：新实例按同一份 settings / 角色位重建（协战属性缓存各实例独立）
            teamRole: this.teamRole,
        })
        return cloned
    }
    getMods(charTab: string) {
        if (charTab === "同律" && this.skillWeapon?.inherit) {
            charTab = this.skillWeapon.inherit === "melee" ? "近战" : "远程"
        }
        if (charTab === "角色") {
            return [...this.charMods, this.auraMod]
        } else if (charTab === "近战") {
            return this.meleeMods
        } else if (charTab === "远程") {
            return this.rangedMods
        } else if (charTab === "同律") {
            return this.skillMods
        }
        return []
    }
    /**
     * 计算给定MOD集合在指定上限下需要极化的槽位索引（半价削减耐受）。
     * 按耐受从高到低半价直至不超过上限；0耐受/空槽位不参与。
     * @param mods MOD集合（角色类型末尾可为光环MOD（undefined/null），可被极化）
     * @param cap 耐受上限
     * @returns 需要极化的槽位索引（0 起）
     */
    private calcPolarizationPlan(mods: (LeveledMod | null | undefined)[], cap: number) {
        const need = new Set<number>()
        let now = mods.reduce((acc, cur) => acc + (cur?.耐受 || 0), 0)
        mods.map((m, i) => ({ m, i }))
            .filter(cost => (cost.m?.耐受 || 0) > 0)
            .sort((a, b) => (b.m?.耐受 || 0) - (a.m?.耐受 || 0))
            .forEach(cost => {
                if (now <= cap) return
                now -= (cost.m?.耐受 || 0) - Math.ceil((cost.m?.耐受 || 0) / 2)
                need.add(cost.i)
            })
        return [...need]
    }

    /**
     * 计算指定MOD集合按极化方案削减后的总耐受。
     * @param mods MOD集合
     * @param plan 极化方案索引
     * @returns 极化后的总耐受
     */
    private calcPolarizedCost(mods: (LeveledMod | null | undefined)[], plan: number[]) {
        const need = new Set(plan)
        return mods.reduce(
            (acc, cur, index) => acc + (cur?.耐受 || 0) - (need.has(index) ? (cur?.耐受 || 0) - Math.ceil((cur?.耐受 || 0) / 2) : 0),
            0
        )
    }

    /**
     * 获取指定类型的MOD总耐受。
     * @param charTab MOD类型（角色/近战/远程/同律）
     * @param extraMods 可选的第二套MOD表（方案兼容注入，仅参与耐受/极性计算，不参与数据计算）。
     *                 角色类型需传 9 元素（8 角色MOD + 1 光环MOD，光环可为 null，光环可被极化即光环极化）；
     *                 其余类型传对应槽位数（近战/远程 8，同律 4），空元素用 null 占位。
     * @returns 总耐受值（第一套 + 第二套）
     */
    getModCost(charTab: string, extraMods?: (LeveledMod | null)[]) {
        if (charTab === "同律" && this.skillWeapon?.inherit) {
            charTab = this.skillWeapon.inherit === "melee" ? "近战" : "远程"
        }
        const extraCost = (extraMods || []).reduce((acc, cur) => acc + (cur?.耐受 || 0), 0)
        return this.getMods(charTab).reduce((acc, cur) => acc + (cur?.耐受 || 0), 0) + extraCost
    }

    /**
     * 获取指定类型按极化方案削减后的最大可行耐受。
     * @param charTab MOD类型
     * @param extraMods 可选的第二套MOD表（注入时返回两套在共享极化方案下的峰值负荷，含异极性惩罚）
     * @returns 极化后的总耐受
     */
    getModCostMax(charTab: string, extraMods?: (LeveledMod | null)[]) {
        if (charTab === "同律" && this.skillWeapon?.inherit) {
            charTab = this.skillWeapon.inherit === "melee" ? "近战" : "远程"
        }
        const cap = this.getModCap(charTab)
        const base = this.getMods(charTab)
        const extra = extraMods || []
        if (extra.length === 0) return this.calcPolarizedCost(base, this.calcPolarizationPlan(base, cap))
        const plan = this.getSharedPolarizationPlan(charTab, extra)
        return Math.max(plan.cost1, plan.cost2)
    }
    getModCap(charTab: string) {
        if (charTab === "同律" && this.skillWeapon?.inherit) {
            charTab = this.skillWeapon.inherit === "melee" ? "近战" : "远程"
        }
        let charOrWeapon: { 等级: number } = this.char
        if (charTab === "近战") {
            charOrWeapon = this.meleeWeapon
        } else if (charTab === "远程") {
            charOrWeapon = this.rangedWeapon
        }
        return 20 + ((charTab === "角色" && this.auraMod?.最大耐受) || 0) + charOrWeapon.等级
    }
    /**
     * 计算一套普通MOD（不含中枢）在给定极化方案下的总耐受与各槽位状态。
     * 规则：MOD极性 = 槽位极性 → 半价(ceil)；MOD有极性但与槽位极性不同 → ×1.5(ceil)（惩罚）；
     *      无极性MOD不受影响；未极化槽位原价；空槽位中性。
     * 分配：同极性槽优先半价最贵的MOD；其余极化槽优先落在空槽/无极性MOD上（无惩罚），
     *      仍多余的极化槽由最便宜的未匹配MOD承受 ×1.5 惩罚。
     * @param normals 普通槽MOD列表
     * @param counts 各极性极化槽数量
     * @param aura 中枢MOD（光环，可为空）
     * @param auraType 中枢极性（未极化 null）
     * @param normalSlotCount 普通槽位数（角色/近战/远程 8，同律 4）
     * @param auraIndex 中枢在完整MOD列表中的索引（用于标记槽位）
     * @returns 总耐受与半价/惩罚槽位索引
     */
    private calcSetCost(
        normals: (LeveledMod | null | undefined)[],
        counts: Record<PolarityType, number>,
        aura: LeveledMod | null,
        auraType: PolarityType | null,
        normalSlotCount: number,
        auraIndex: number
    ) {
        const N = normalSlotCount
        const K = POLARITY_TYPES.reduce((sum, T) => sum + counts[T], 0)
        const groups: Record<PolarityType, { i: number; cost: number }[]> = { A: [], D: [], V: [], O: [] }
        const noPol: { i: number; cost: number }[] = []
        let occupied = 0
        normals.forEach((m, i) => {
            if (!m?.耐受) return
            occupied++
            ;(m.极性 ? groups[m.极性 as PolarityType] : noPol).push({ i, cost: m.耐受 })
        })
        POLARITY_TYPES.forEach(T => groups[T].sort((a, b) => b.cost - a.cost))

        let cost = 0
        const halved: number[] = []
        const penalized: number[] = []
        let matchedCount = 0

        // 1. 同极性槽位半价（每极性最贵的 counts[T] 个）
        POLARITY_TYPES.forEach(T => {
            groups[T].slice(0, counts[T]).forEach(m => {
                cost += Math.ceil(m.cost / 2)
                halved.push(m.i)
            })
            matchedCount += Math.min(counts[T], groups[T].length)
        })

        // 2. 剩余极化槽优先落在空槽/无极性MOD上（无惩罚），多余的由未匹配MOD承受 ×1.5 惩罚
        const unmatched = POLARITY_TYPES.flatMap(T => groups[T].slice(counts[T]))
        const emptySlots = N - occupied
        const dangerSlots = K - matchedCount
        const safeHold = emptySlots + noPol.length
        const penaltyCount = Math.min(unmatched.length, Math.max(0, dangerSlots - safeHold))
        const sortedUnmatched = [...unmatched].sort((a, b) => a.cost - b.cost)
        const penalizeSet = new Set(sortedUnmatched.slice(0, penaltyCount).map(m => m.i))
        sortedUnmatched.forEach(m => {
            if (penalizeSet.has(m.i)) {
                cost += Math.ceil(m.cost * 1.5)
                penalized.push(m.i)
            } else {
                cost += m.cost
            }
        })
        noPol.forEach(m => (cost += m.cost))

        // 3. 中枢（光环）：同极性半价、异极性惩罚、无极性或未极化原价
        if (aura?.耐受) {
            if (auraType === aura.极性) {
                cost += Math.ceil(aura.耐受 / 2)
                halved.push(auraIndex)
            } else if (auraType && aura.极性) {
                cost += Math.ceil(aura.耐受 * 1.5)
                penalized.push(auraIndex)
            } else {
                cost += aura.耐受
            }
        }

        return { cost, halved, penalized }
    }

    /**
     * 生成同时满足两套MOD的共享极化方案（本质：用同一套极化方案分别应用到两套MOD）。
     * 极化方案 = 各极性极化槽数量（普通槽，不超过槽位数）+ 中枢极性（角色类型，可极化一次）。
     * 应用规则：每套中对应极性的MOD按耐受从高到低优先半价；异极性槽位 ×1.5 惩罚。
     * 贪心：每步完整重算两套耐受，选择"对仍超出上限的套合计节省最大"的候选；
     * 平局时优先帮助两套、其次缺口更大、再次优先满足第一套；不可破坏已满足的套；
     * 若无法同时满足，优先满足第一套。
     * @param charTab MOD类型
     * @param extraMods 第二套MOD表（角色类型需含光环元素，光环可参与极化）
     * @returns 共享极化方案（含各套半价/惩罚槽位索引与最终耐受）
     */
    getSharedPolarizationPlan(charTab: string, extraMods?: (LeveledMod | null)[]) {
        if (charTab === "同律" && this.skillWeapon?.inherit) {
            charTab = this.skillWeapon.inherit === "melee" ? "近战" : "远程"
        }
        const cap = this.getModCap(charTab)
        const base = this.getMods(charTab)
        const extra = extraMods || []
        const isChar = charTab === "角色"
        const normalSlotCount = ModTypeMaxSlot[RModTypeMap[charTab as keyof typeof RModTypeMap]] || 8

        // 拆分中枢（光环，仅角色类型为末尾元素）与普通MOD
        const splitAura = (mods: (LeveledMod | null | undefined)[]) => {
            if (!isChar || mods.length === 0) return { aura: null as LeveledMod | null, normals: mods }
            return { aura: mods[mods.length - 1] || null, normals: mods.slice(0, -1) }
        }
        const s1 = splitAura(base)
        const s2 = splitAura(extra)
        const auraIndex1 = base.length - 1
        const auraIndex2 = extra.length - 1

        const counts: Record<PolarityType, number> = { A: 0, D: 0, V: 0, O: 0 }
        let auraType: PolarityType | null = null

        while (true) {
            const r1 = this.calcSetCost(s1.normals, counts, s1.aura, auraType, normalSlotCount, auraIndex1)
            const r2 = this.calcSetCost(s2.normals, counts, s2.aura, auraType, normalSlotCount, auraIndex2)
            const cost1 = r1.cost
            const cost2 = r2.cost
            if (cost1 <= cap && cost2 <= cap) break

            const over1 = cost1 > cap
            const over2 = cost2 > cap
            const deficit1 = Math.max(0, cost1 - cap)
            const deficit2 = Math.max(0, cost2 - cap)
            const totalPolarized = POLARITY_TYPES.reduce((sum, T) => sum + counts[T], 0)

            type PolarCandidate = {
                benefit: number
                helped: number
                maxDeficit: number
                helpFirst: boolean
                T: PolarityType
                kind: "normal" | "aura"
            }
            const candidates: PolarCandidate[] = []
            /**
             * 收集候选极化（新增一个 T 型槽或把中枢极化为 T）。
             * @param benefit 对仍超上限的套合计节省
             * @param T 极性
             * @param kind 槽位种类
             * @param help1 是否帮助第一套
             * @param help2 是否帮助第二套
             */
            const consider = (benefit: number, T: PolarityType, kind: "normal" | "aura", help1: boolean, help2: boolean) => {
                if (benefit <= 0) return
                const helped = (help1 ? 1 : 0) + (help2 ? 1 : 0)
                const maxDeficit = help1 && help2 ? Math.max(deficit1, deficit2) : help1 ? deficit1 : deficit2
                candidates.push({ benefit, helped, maxDeficit, helpFirst: help1, T, kind })
            }
            /**
             * 贪心优先级：合计节省 > 帮助套数 > 优先满足第一套 > 缺口更大 > 固定极性顺序。
             * @param a 候选A
             * @param b 候选B
             * @returns b 是否优于 a
             */
            const isBetter = (a: PolarCandidate, b: PolarCandidate) =>
                b.benefit > a.benefit ||
                (b.benefit === a.benefit &&
                    (b.helped > a.helped ||
                        (b.helped === a.helped &&
                            ((b.helpFirst && !a.helpFirst) || (b.helpFirst === a.helpFirst && b.maxDeficit > a.maxDeficit)))))

            for (const T of POLARITY_TYPES) {
                // 普通槽 +1（不超过槽位上限）
                if (totalPolarized < normalSlotCount) {
                    const newCounts = { ...counts, [T]: counts[T] + 1 }
                    const c1 = this.calcSetCost(s1.normals, newCounts, s1.aura, auraType, normalSlotCount, auraIndex1).cost
                    const c2 = this.calcSetCost(s2.normals, newCounts, s2.aura, auraType, normalSlotCount, auraIndex2).cost
                    // 优先满足第一套：绝不使已满足的第一套超出上限或耐受增加；第二套可让步
                    const valid = over1 || (c1 <= cap && c1 <= cost1)
                    const benefit = (over1 ? Math.max(0, cost1 - c1) : 0) + (over2 ? Math.max(0, cost2 - c2) : 0)
                    if (valid && benefit > 0) consider(benefit, T, "normal", over1 && c1 < cost1, over2 && c2 < cost2)
                }
                // 中枢极化为 T（仅未极化时可极化一次）
                if (auraType === null) {
                    const c1 = this.calcSetCost(s1.normals, counts, s1.aura, T, normalSlotCount, auraIndex1).cost
                    const c2 = this.calcSetCost(s2.normals, counts, s2.aura, T, normalSlotCount, auraIndex2).cost
                    const valid = over1 || (c1 <= cap && c1 <= cost1)
                    const benefit = (over1 ? Math.max(0, cost1 - c1) : 0) + (over2 ? Math.max(0, cost2 - c2) : 0)
                    if (valid && benefit > 0) consider(benefit, T, "aura", over1 && c1 < cost1, over2 && c2 < cost2)
                }
            }

            const best = candidates.reduce<PolarCandidate | null>((prev, cur) => (!prev || isBetter(prev, cur) ? cur : prev), null)
            if (!best) break
            if (best.kind === "aura") auraType = best.T
            else counts[best.T]++
        }

        const final1 = this.calcSetCost(s1.normals, counts, s1.aura, auraType, normalSlotCount, auraIndex1)
        const final2 = this.calcSetCost(s2.normals, counts, s2.aura, auraType, normalSlotCount, auraIndex2)
        const over1 = final1.cost > cap
        const over2 = final2.cost > cap

        // 无法共存原因；优先满足第一套（第一套满足后第二套仍超上限才判定无法共存）
        let reason: "" | "overcap" | "aura" = ""
        if (over1) {
            reason = "overcap"
        } else if (over2) {
            reason = s1.aura && s2.aura && s1.aura.极性 !== s2.aura.极性 ? "aura" : "overcap"
        }

        return {
            plan: counts,
            aura: auraType,
            first: final1.halved,
            second: final2.halved,
            firstPenalty: final1.penalized,
            secondPenalty: final2.penalized,
            cost1: final1.cost,
            cost2: final2.cost,
            ok: !over1 && !over2,
            reason,
        }
    }

    /**
     * 计算需要极化的MOD槽位索引（半价削减耐受）。
     * - 无第二套时：对第一套按耐受从高到低贪心半价（含光环，可光环极化）；
     * - 有第二套时：返回共享极化方案（getSharedPolarizationPlan）在各套的槽位索引并集，
     *   第一套为 0..getMods(charTab).length-1，第二套从 getMods(charTab).length 起偏移。
     * @param charTab MOD类型
     * @param extraMods 可选的第二套MOD表（角色类型需含光环元素）
     * @returns 需要极化的槽位索引
     */
    getModCostTransfer(charTab: string, extraMods?: (LeveledMod | null)[]) {
        if (charTab === "同律" && this.skillWeapon?.inherit) {
            charTab = this.skillWeapon.inherit === "melee" ? "近战" : "远程"
        }
        const cap = this.getModCap(charTab)
        const base = this.getMods(charTab)
        const extra = extraMods || []
        if (extra.length === 0) return this.calcPolarizationPlan(base, cap)
        const plan = this.getSharedPolarizationPlan(charTab, extra)
        const offset = base.length
        return [...plan.first, ...plan.second.map(index => offset + index)]
    }

    /**
     * 方案兼容检查：判断两套MOD能否共用同一套极化方案（见 getSharedPolarizationPlan）。
     * @param charTab MOD类型
     * @param extraMods 第二套MOD表（角色类型需含光环元素）
     * @returns 兼容结果（ok 与 reason：overcap | aura）
     */
    checkSchemeCompat(charTab: string, extraMods?: (LeveledMod | null)[]) {
        const plan = this.getSharedPolarizationPlan(charTab, extraMods)
        return { ok: plan.ok, reason: plan.reason }
    }

    /**
     * 取指定MOD类型的槽位数组（下标即槽位顺序，空槽为 null）。
     * @param type MOD类型（角色/近战/远程/同律）
     * @returns 槽位数组，未知类型返回空数组
     */
    private getModSlotList(type: string): (LeveledMod | null | undefined)[] {
        switch (type) {
            case "角色":
                return this.charMods
            case "近战":
                return this.meleeMods
            case "远程":
                return this.rangedMods
            case "同律":
                return this.skillMods
            default:
                return []
        }
    }

    /**
     * 按槽位顺序取指定MOD类型各槽位上的 id（空槽为 0），槽位数不足时补 0。
     * 中枢（光环）不属于普通槽位，由 getCode 单独编码，不在此处返回。
     * @param type MOD类型（角色/近战/远程/同律）
     * @param slots 槽位数量
     * @returns 长度等于槽位数量的 id 数组
     */
    private getModSlotIds(type: string, slots: number) {
        const list = this.getModSlotList(type)
        return Array.from({ length: slots }, (_, index) => list[index]?.id || 0)
    }

    /**
     * 生成构筑代码。
     * MOD 严格按槽位顺序编码（空槽为 0），中枢只占末尾分组，因此导入时按同样顺序回填即可原地还原。
     * 这里不能取 this.mods：它已过滤空槽，会把中枢连同后续MOD一起顶到前面的空槽里。
     * @param type MOD类型（继承型同律会重定向到被继承的近战/远程槽位）
     * @returns 构筑代码字符串
     */
    getCode(type = "角色") {
        if (type === "同律" && this.skillWeapon?.inherit) {
            type = this.skillWeapon.inherit === "melee" ? "近战" : "远程"
        }
        const slots = type === "同律" ? 4 : 8
        const ids = this.getModSlotIds(type, slots)
        const mods = this.codeSwapR(ids, slots)
            .map(base36Pad)
            .join("")
            .padEnd(slots * 4, "0")
        const auraMod = base36Pad(this.auraMod?.id || 0).padEnd(4, "0")
        const isChar = type === "角色"
        const id = isChar ? this.char.id : type === "近战" ? this.meleeWeapon.id : this.rangedWeapon.id
        const flag = isChar ? "C" : "W"
        return `${flag}${base36Pad(id)}${mods}${isChar ? auraMod : ""}`
    }
    codeSwapR(ids: number[], len = 8) {
        const rst = Array(len).fill(0)
        ids.map((v, i) => (rst[[1, 3, 4, 2, 5, 7, 8, 6][i] - 1] = v))
        return rst
    }
    codeSwap(ids: number[]) {
        return ids.map((_, i) => ids[[1, 3, 4, 2, 5, 7, 8, 6][i] - 1])
    }
    /**
     * 解析构筑代码为各槽位MOD id与中枢（光环）id，按槽位顺序一一对应。
     * 旧版本导出时空槽会被跳过，中枢被顶进普通槽位编码；中枢不占普通槽位，
     * 因此普通槽位里与中枢相同的 id 一律视为旧代码残留并清除，避免粘贴后多出一个中枢。
     * @param charCode 构筑代码
     * @param type MOD类型（继承型同律会重定向到被继承的近战/远程槽位）
     * @returns 各槽位MOD id（空槽为 0）与中枢 id，格式错误时返回空方案
     */
    importCode(charCode: string, type = "角色") {
        if (type === "同律" && this.skillWeapon?.inherit) {
            type = this.skillWeapon.inherit === "melee" ? "近战" : "远程"
        }
        try {
            const modIds =
                charCode
                    .slice(5)
                    .match(/.{4}/g)
                    ?.map(v => parseInt(v.toLowerCase(), 36)) || []
            if (type === "角色") {
                if (modIds.length !== 9) {
                    console.warn("导入代码格式错误")
                    return { mods: Array(8).fill(0), auraMod: 0 }
                }
                const mods = this.codeSwap(modIds.slice(0, 8))
                const auraMod = modIds[8]
                const leakedAuraIndex = auraMod ? mods.indexOf(auraMod) : -1
                if (leakedAuraIndex !== -1) mods[leakedAuraIndex] = 0
                return { mods, auraMod }
            } else {
                if (modIds.length < 4) {
                    console.warn("导入代码格式错误")
                    return { mods: Array(8).fill(0) }
                }
                return { mods: this.codeSwap(modIds.slice(0, 8)) }
            }
        } catch (error) {
            console.warn("导入代码格式错误", error)
            return
        }
    }

    static indepSeries = ["百首", "狮鹫", "中庭蛇"]
    // 「前缀为[狮鹫][百首][契约者]的魔之楔」：换生灵 / 海妖（羽翼）系不在上游加权范围，勿回填
    static elmSeries = ["狮鹫", "百首", "契约者"]

    /**
     * 「属性攻击」结算合并的来源键：泛化 `属性攻击`（旧包/旧档与动态 code 兜底）+
     * 角色元素的具体口径 `<元素>属性攻击`（新数据）。calculateAttributes 的 elemDamageBonus
     * 与面板来源展示共用该口径，元素名即角色属性时去重为单键。
     * @param charElement 角色自身元素
     * @returns 参与属性攻击汇总的精确键列表
     */
    static elementAttackMergedKeys(charElement: string): string[] {
        return [...new Set(["属性攻击", `${charElement}属性攻击`])]
    }

    /**
     * 参与元素 MOD属性加权的角色槽 MOD（狮鹫/百首/契约者系列）；
     * 求值与面板加权来源展示共用。
     * @returns 元素系列的角色槽 MOD 列表
     */
    public getElmSeriesCharMods(): LeveledMod[] {
        return this.charMods.filter((mod): mod is LeveledMod => mod !== null && CharBuild.elmSeries.includes(mod.系列))
    }
    static exclusiveSeries = [...CharBuild.indepSeries, "囚狼1", "换生灵", "海妖", "审判者", "巨鲸", "金乌", "焰灵", "黄衣", "夜使"]

    static modExclusionGroup(mod: ModEquipCandidate): string[] {
        return LeveledMod.exclusionGroupOf(mod.系列, mod.id)
    }

    /**
     * 收集已装备 MOD 的互斥占用：互斥系列 / 非契约者名称 / 各 id 已装数量。
     * @param lists 同时生效的已装 MOD 列表（同一激活配置内的槽位组，如对比页的“基础已装 + 追加”）。
     * 变体 A/B/C 是同一时刻只生效一份的替代关系：绝不能把其他变体传进来，
     * 变体之间只共享库存数量（调用方用 getAvailableCount 体现），不适用系列 / 名称互斥。
     * 空槽会被跳过
     * @returns 互斥占用快照
     */
    static collectModOccupancy(...lists: readonly (readonly (LeveledMod | null | undefined)[] | undefined)[]): ModEquipOccupancy {
        const occupancy: ModEquipOccupancy = { series: new Set<string>(), names: new Set<string>(), counts: new Map<number, number>() }
        for (const list of lists) {
            for (const mod of list ?? []) {
                if (!mod) continue
                // 是否记录互斥系列：名录内系列，或归一后键发生变化的系列（新版囚狼），规则见 LeveledMod.normalizeExclusiveSeries
                if (CharBuild.exclusiveSeries.includes(mod.系列) || LeveledMod.normalizeExclusiveSeries(mod.系列, mod.id) !== mod.系列) {
                    mod.excludeSeries.forEach(series => occupancy.series.add(series))
                }
                if (mod.系列 !== "契约者") occupancy.names.add(mod.名称)
                occupancy.counts.set(mod.id, (occupancy.counts.get(mod.id) ?? 0) + 1)
            }
        }
        return occupancy
    }

    /**
     * 判断 MOD 与槽位的静态兼容性：类型 / 光环排除 / 属性 / 限定。不含已装备互斥与库存数量。
     * @param mod 待判定的 MOD（原始数据或实例均可）
     * @param key MOD 槽位类型
     * @returns 是否可装入该槽位
     */
    isModSlotCompatible(mod: ModEquipCandidate, key: ModTypeKey): boolean {
        // 光环（羽蛇）系列走中枢槽，不占用普通槽位
        if (mod.系列 === "羽蛇") return false
        // 同律槽兼容「同律近战 / 同律远程」两种子类型；其余槽位精确匹配
        if (key === "skillMods") {
            if (!mod.类型.startsWith("同律")) return false
        } else if (mod.类型 !== ModTypeMap[key]) return false
        // 元素属性 MOD 仅限同属性角色
        if (mod.属性 && mod.属性 !== this.char.属性) return false
        const limit = mod.限定
        if (limit === undefined || limit === null) return true
        switch (key) {
            case "charMods":
                return typeof limit === "number" ? limit === this.char.id : limit === this.char.名称 || limit === this.char.属性
            case "meleeMods":
                return typeof limit === "string" && [this.meleeWeapon.类别, this.meleeWeapon.伤害类型].includes(limit)
            case "rangedMods":
                return typeof limit === "string" && [this.rangedWeapon.类别, this.rangedWeapon.伤害类型].includes(limit)
            case "skillMods":
                return !!this.skillWeapon && typeof limit === "string" && [this.skillWeapon.类别, this.skillWeapon.伤害类型].includes(limit)
        }
    }

    /**
     * 判断 MOD 与中枢槽的静态兼容性：仅光环系列，类型 / 属性 / 限定与角色槽同口径。
     * @param mod 待判定的 MOD（原始数据或实例均可）
     * @returns 是否可装入中枢槽
     */
    isAuraCompatible(mod: ModEquipCandidate): boolean {
        if (mod.系列 !== "羽蛇") return false
        if (mod.类型 !== ModTypeMap.charMods) return false
        if (mod.属性 && mod.属性 !== this.char.属性) return false
        const limit = mod.限定
        if (limit === undefined || limit === null) return true
        return typeof limit === "number" ? limit === this.char.id : limit === this.char.名称 || limit === this.char.属性
    }

    /**
     * 判断单个 MOD 在当前占用下是否可装备：槽位兼容 + 系列互斥 + 名称互斥（契约者豁免）+ 数量上限。
     * @param mod 待判定的 MOD
     * @param key MOD 槽位类型
     * @param occupancy 已装备互斥占用；缺省取当前构筑该槽位的已装备
     * @param availableCount 该 MOD 可用总数（含已装备）；缺省不限量
     * @returns 是否可装备
     */
    isModEquipable(
        mod: ModEquipCandidate,
        key: ModTypeKey,
        occupancy: ModEquipOccupancy = CharBuild.collectModOccupancy(this[key]),
        availableCount = Number.POSITIVE_INFINITY
    ): boolean {
        if (!this.isModSlotCompatible(mod, key)) return false
        if (CharBuild.modExclusionGroup(mod).some(key => occupancy.series.has(key))) return false
        // 名称互斥仅约束非契约者：契约者允许同名共存
        if (mod.系列 !== "契约者" && occupancy.names.has(mod.名称)) return false
        return (occupancy.counts.get(mod.id) ?? 0) < availableCount
    }

    /**
     * 批量过滤可装备 MOD：槽位兼容 + 互斥 + 数量 + 可选极性，同一口径供自动构筑与选装弹窗共用。
     * @param candidates 候选 MOD
     * @param key MOD 槽位类型
     * @param options 极性过滤 / 已装备列表（仅同时生效的槽位组，变体 A/B/C 不得混入，见 collectModOccupancy）/ 预计算占用 / 可用数量回调
     * @returns 可装备的候选子集（保持原顺序）
     */
    filterEquipableMods<T extends ModEquipCandidate>(
        candidates: readonly T[],
        key: ModTypeKey,
        options: {
            polarity?: "D" | "O" | "V" | "A"
            occupancy?: ModEquipOccupancy
            equipped?: readonly (readonly (LeveledMod | null | undefined)[] | undefined)[]
            getAvailableCount?: (mod: T) => number
        } = {}
    ): T[] {
        const occupancy = options.occupancy ?? CharBuild.collectModOccupancy(...(options.equipped ?? [this[key]]))
        return candidates.filter(mod => {
            if (options.polarity && mod.极性 !== options.polarity) return false
            const availableCount = options.getAvailableCount?.(mod) ?? Number.POSITIVE_INFINITY
            return this.isModEquipable(mod, key, occupancy, availableCount)
        })
    }

    /**
     * 自动构筑
     * @param buildOptions 构筑参数
     * @returns 构筑结果
     */
    autoBuild({
        includeTypes,
        preserveTypes = [],
        fixedMelee,
        fixedRanged,
        modOptions,
        meleeOptions = [],
        rangedOptions = [],
        enableLog = true,
        onLog,
    }: BuildOption) {
        const initBuild = this.clone()
        includeTypes.forEach(key =>
            preserveTypes.includes(key) ? (initBuild[key] = initBuild[key].filter(v => v !== null)) : (initBuild[key] = [])
        )
        const localBuild = initBuild.clone()
        includeTypes.forEach(key => {
            localBuild[key] = []
            initBuild[key].forEach(mod => addMod(key, mod!))
        })
        let logString = ""
        function log(msg: string) {
            if (enableLog) logString += `${msg}\n`
            // 实时日志回调：每行日志即时转发，用于进度展示（与 enableLog 相互独立）
            onLog?.(msg)
        }
        log(`开始自动构筑`)
        /**
         * 判断指定槽位类型是否已经达到上限。
         * @param key MOD槽位类型
         * @returns 是否已满
         */
        function isTypeFull(key: ModTypeKey) {
            return localBuild[key].length >= ModTypeMaxSlot[key]
        }
        function addMod(key: ModTypeKey, mod: LeveledMod) {
            if (isTypeFull(key)) return false
            localBuild[key].push(mod)
            return true
        }
        function removeMod(key: ModTypeKey, index: number) {
            localBuild[key].splice(index, 1)
        }

        /**
         * 精确计算已装备MOD的边际收益（通过真实移除后重算）
         * @param key MOD槽位类型
         * @param index MOD索引
         * @returns 边际收益
         */
        function calcEquippedModIncome(key: ModTypeKey, index: number) {
            const mod = localBuild[key][index]
            if (!mod) return 0
            const baseValue = localBuild.calculate()
            const copyBuild = localBuild.clone()
            copyBuild[key].splice(index, 1)
            const removedValue = copyBuild.calculate()
            if (!removedValue) return 0
            return baseValue / removedValue - 1
        }

        function sortByIcome(key: ModTypeKey) {
            const initMods = initBuild[key]
            const scored = localBuild[key]
                .slice(initMods.length)
                .map((mod, offset) => ({
                    mod: mod!,
                    income: calcEquippedModIncome(key, initMods.length + offset),
                }))
                .sort((a, b) => b.income - a.income)
            localBuild[key] = [...initMods, ...scored.map(v => v.mod)]
            return scored[0]?.mod
        }

        /**
         * 获取指定类型与极性的可选MOD候选（含收益）
         * @param key MOD槽位类型
         * @param polarity 可选的极性过滤
         * @returns 候选MOD与收益列表
         */
        function getModCandidates(key: ModTypeKey, polarity?: "D" | "O" | "V" | "A") {
            return localBuild
                .filterEquipableMods(modOptions, key, {
                    polarity,
                    equipped: [localBuild[key]],
                    getAvailableCount: mod => mod.count || Number.POSITIVE_INFINITY,
                })
                .map(v => ({ mod: v, income: localBuild.calcIncome(v) }))
        }

        /**
         * 统计候选 MOD 的有效属性数量，用于同收益时优先选择属性更完整的项。
         * @param mod 候选 MOD
         * @returns 有效属性数量
         */
        function countModProperties(mod: LeveledMod) {
            return mod.baseProperties.filter(prop => {
                const value = mod[prop]
                return typeof value === "number" && value !== 0
            }).length
        }

        /**
         * 选取当前收益最高的可用MOD
         * @param key MOD槽位类型
         * @param polarity 可选的极性过滤
         * @returns 最高收益MOD与收益值
         */
        function findMaxMod(key: ModTypeKey, polarity?: "D" | "O" | "V" | "A") {
            const mapped = getModCandidates(key, polarity)
            if (mapped.length === 0) return { mod: null, income: 0 }
            const maxIncome = Math.max(...mapped.map(v => v.income))
            const topIncome = mapped.filter(v => v.income === maxIncome)
            const maxPropertyCount = Math.max(...topIncome.map(v => countModProperties(v.mod)))
            const topPropertyCount = topIncome.filter(v => countModProperties(v.mod) === maxPropertyCount)
            return topPropertyCount[Math.floor(Math.random() * topPropertyCount.length)] || topIncome[0]
        }

        /**
         * 解析趋向条件并换算为所需极性数量
         * @param condition 单条生效条件
         * @returns 极性与所需数量；若非趋向条件则返回undefined
         */
        function parsePolarityCondition(condition: [string, string, number]) {
            const [attr, op, value] = condition
            if (!/^[DOVA]趋向$/.test(attr)) return undefined
            if (op !== ">=" && op !== ">" && op !== "=") return undefined
            const required = op === ">" ? Math.floor(value) + 1 : Math.ceil(value)
            return {
                polarity: attr.slice(0, 1) as "D" | "O" | "V" | "A",
                required,
            }
        }

        /**
         * 计算单个MOD在条件判断视角下的极性计数
         * @param polarity 目标极性
         * @param conditionMods 当前参与条件计算的MOD集合
         * @param mod 当前正在判断条件的MOD
         * @returns 极性数量（与LeveledMod.checkCondition保持一致）
         */
        function getConditionPolarityCount(polarity: "D" | "O" | "V" | "A", conditionMods: LeveledMod[], mod: LeveledMod) {
            const baseCount = conditionMods.filter(v => v.极性 === polarity).length
            const hasSameModId = conditionMods.some(v => v.id === mod.id)
            if (mod.极性 === polarity && !hasSameModId) {
                return baseCount + 1
            }
            return baseCount
        }

        /**
         * 收集当前所有可用候选中的条件MOD。
         * @returns 按槽位类型分组的条件候选
         */
        function getConditionalCandidates() {
            return includeTypes.flatMap(key =>
                getModCandidates(key).map(v => ({
                    key,
                    mod: v.mod,
                }))
            )
        }

        /**
         * 判断当前条件MOD在现有构筑下还差多少才能生效。
         * @param mod 条件MOD
         * @returns 缺口列表
         */
        function getConditionDeficits(mod: LeveledMod) {
            const attrs = localBuild.calculateAttributes()
            const conditionMods = localBuild.charModsWithAura
            const deficits: { kind: "attr" | "polarity"; attr: string; missing: number }[] = []

            ;(mod.生效?.条件 || []).forEach(([attr, op, value]: [string, string, number]) => {
                const parsedPolarity = parsePolarityCondition([attr, op, value])
                if (parsedPolarity) {
                    const current = getConditionPolarityCount(parsedPolarity.polarity, conditionMods, mod)
                    const missing = parsedPolarity.required - current
                    if (missing > 0) {
                        deficits.push({
                            kind: "polarity",
                            attr: parsedPolarity.polarity,
                            missing,
                        })
                    }
                    return
                }

                const currentValue = attrs[attr as keyof CharAttr]
                if (typeof currentValue !== "number") return

                const selfValue = typeof mod[attr] === "number" ? mod[attr] : 0
                const effectiveValue = currentValue + selfValue
                const required = op === ">" ? value + Number.EPSILON : value
                const missing = required - effectiveValue
                if (missing > 0) {
                    deficits.push({
                        kind: "attr",
                        attr,
                        missing,
                    })
                }
            })

            return deficits
        }

        /**
         * 条件预热：先用可用的普通MOD补齐条件，再让常规收益迭代继续跑。
         * @param iter 当前迭代轮次
         * @returns 是否发生变化
         */
        function prioritizeConditionMods(iter: number) {
            let changed = false
            while (true) {
                const conditionalCandidates = getConditionalCandidates()
                    .filter(({ mod }) => mod.生效?.条件?.length)
                    .filter(({ mod }) => !localBuild.checkModEffective(mod)?.isEffective)

                if (!conditionalCandidates.length) break

                const targetNeeds = conditionalCandidates
                    .map(({ mod }) => ({
                        mod,
                        deficits: getConditionDeficits(mod),
                    }))
                    .filter(item => item.deficits.length > 0)

                if (!targetNeeds.length) break

                const needMap = new Map<string, number>()
                targetNeeds.forEach(({ deficits }) => {
                    deficits.forEach(deficit => {
                        needMap.set(deficit.attr, (needMap.get(deficit.attr) || 0) + deficit.missing)
                    })
                })

                let best: { key: ModTypeKey; mod: LeveledMod; score: number } | null = null
                for (const key of includeTypes) {
                    for (const candidate of getModCandidates(key).map(v => v.mod)) {
                        if (candidate.生效?.条件?.length && !localBuild.checkModEffective(candidate)?.isEffective) continue
                        let score = 0
                        needMap.forEach((missing, attr) => {
                            if (attr === candidate.极性 && candidate.极性) {
                                score += missing
                                return
                            }
                            if (attr in candidate && typeof candidate[attr] === "number") {
                                score += Math.min(candidate[attr], missing)
                            }
                        })
                        if (!score && candidate.生效?.条件?.length) {
                            const candidateDeficits = getConditionDeficits(candidate)
                            score = candidateDeficits.reduce((sum, deficit) => sum + deficit.missing, 0)
                        }
                        if (score <= 0) continue
                        if (!best || score > best.score) {
                            best = { key, mod: candidate, score }
                        }
                    }
                }

                if (!best) break
                if (addMod(best.key, best.mod)) {
                    changed = true
                    log(`第${iter}次迭代: 条件优先添加${ModTypeMap[best.key]}>>> ${best.mod.名称}`)
                } else {
                    break
                }
            }

            return changed
        }

        function findMaxMelee() {
            let options = meleeOptions
            // 当计算近战武器伤害时，只考虑相同类别武器
            if (localBuild.isMeleeWeapon) {
                options = options.filter(v => v.类别 === localBuild.meleeWeapon.类别)
            }
            return options.reduce((a, b) => {
                return localBuild.calcIncome(b) > localBuild.calcIncome(a) ? b : a
            })
        }
        function findMaxRanged() {
            let options = rangedOptions
            // 当计算远程武器伤害时，只考虑相同类别武器
            if (localBuild.isRangedWeapon) {
                options = options.filter(v => v.类别 === localBuild.rangedWeapon.类别)
            }
            return options.reduce((a, b) => (localBuild.calcIncome(b) > localBuild.calcIncome(a) ? b : a))
        }
        function next(iter: number) {
            let changed = false
            // 最大化武器
            if (!fixedMelee && !initBuild.isMeleeWeapon && meleeOptions.length) {
                const maxed = findMaxMelee()
                if (maxed.名称 !== localBuild.meleeWeapon.名称) {
                    const old = localBuild.meleeWeapon
                    const oldIncome = localBuild.calcIncome(localBuild.meleeWeapon)
                    localBuild.meleeWeapon = maxed
                    const newIncome = localBuild.calcIncome(maxed)
                    if (newIncome > oldIncome) {
                        log(
                            `第${iter}次迭代: 用近战 ${maxed.名称} 替换 ${old.名称} 收益: ${+(oldIncome * 100).toFixed(2)}% -> ${+(newIncome * 100).toFixed(2)}%`
                        )
                        changed = true
                    } else {
                        localBuild.meleeWeapon = old
                    }
                }
            }
            if (!fixedRanged && !initBuild.isRangedWeapon && rangedOptions.length) {
                const maxed = findMaxRanged()
                if (maxed.名称 !== localBuild.rangedWeapon.名称) {
                    const old = localBuild.rangedWeapon
                    const oldIncome = localBuild.calcIncome(localBuild.rangedWeapon)
                    localBuild.rangedWeapon = maxed
                    const newIncome = localBuild.calcIncome(maxed)
                    if (newIncome > oldIncome) {
                        log(
                            `第${iter}次迭代: 用远程 ${maxed.名称} 替换 ${old.名称} 收益: ${+(oldIncome * 100).toFixed(2)}% -> ${+(newIncome * 100).toFixed(2)}%`
                        )
                        changed = true
                    } else {
                        localBuild.rangedWeapon = old
                    }
                }
            }
            // 先处理带趋向条件的角色MOD，优先补齐触发条件
            changed = prioritizeConditionMods(iter) || changed
            // 最大化MOD
            includeTypes.forEach(key => {
                let { mod: maxed, income: maxedIncome } = findMaxMod(key)
                if (maxed === null || initBuild[key].length >= ModTypeMaxSlot[key]) return
                if (!maxedIncome) {
                    log(`第${iter}次迭代: 当前选项MOD无收益, 直接退出`)
                    return
                }
                while (localBuild[key].length < ModTypeMaxSlot[key]) {
                    if (maxedIncome <= 0) break
                    if (!addMod(key, maxed)) break
                    changed = true
                    log(
                        `第${iter}次迭代: 添加${ModTypeMap[key]}(${localBuild[key].length}/${ModTypeMaxSlot[key]})>>> ${maxed.名称}(+${+(maxedIncome * 100).toFixed(2)}%)`
                    )
                    ;({ mod: maxed, income: maxedIncome } = findMaxMod(key))
                    if (maxed === null) return
                }
                sortByIcome(key)
                const removableIndex = localBuild[key].length - 1
                const removableMod = localBuild[key][removableIndex]
                if (!removableMod || !maxed) return

                const lastIncome = calcEquippedModIncome(key, removableIndex)
                const copyBuild = localBuild.clone()
                copyBuild[key].splice(removableIndex, 1)
                const newIncome = copyBuild.calcIncome(maxed)
                const oldTotal = localBuild.calculate()
                const replacedBuild = localBuild.clone()
                replacedBuild[key][removableIndex] = maxed
                const newTotal = replacedBuild.calculate()

                log(
                    `第${iter}次迭代: ${ModTypeMap[key]}>>> ${removableMod.名称}(+${+(lastIncome * 100).toFixed(2)}%) vs ${maxed.名称}(+${+(newIncome * 100).toFixed(2)}%)`
                )

                // 替换判定以总收益为准，避免条件联动导致的边际收益误判
                if (newTotal > oldTotal) {
                    log(
                        `第${iter}次迭代: ${ModTypeMap[key]}>>> ${maxed.名称} 替换 ${removableMod.名称} (${+(lastIncome * 100).toFixed(2)}% -> ${+(newIncome * 100).toFixed(2)}%)`
                    )
                    removeMod(key, removableIndex)
                    if (addMod(key, maxed)) {
                        changed = true
                    } else {
                        addMod(key, removableMod)
                    }
                }
            })
            if (!changed) log(`无可替换MOD 结束自动构筑`)
            return changed
        }

        /**
         * 构筑状态签名（用于检测循环迭代）
         * @returns 当前构筑的稳定字符串签名
         */
        function getBuildSignature() {
            const toIds = (mods: (LeveledMod | null)[]) =>
                mods
                    .filter((mod): mod is LeveledMod => mod !== null)
                    .map(mod => mod.id)
                    .sort((a, b) => a - b)
                    .join(",")
            return [
                localBuild.meleeWeapon.id,
                localBuild.rangedWeapon.id,
                localBuild.auraMod?.id || 0,
                toIds(localBuild.charMods),
                toIds(localBuild.meleeMods),
                toIds(localBuild.rangedMods),
                toIds(localBuild.skillMods),
            ].join("|")
        }
        const MAX_ITER = 20
        const visitedStates = new Set<string>()
        for (let index = 0; index < MAX_ITER; index++) {
            const signature = getBuildSignature()
            if (visitedStates.has(signature)) {
                log(`检测到构筑状态循环，结束自动构筑`)
                return { newBuild: localBuild, log: logString, iter: index + 1 }
            }
            visitedStates.add(signature)
            if (!next(index + 1)) {
                return { newBuild: localBuild, log: logString, iter: index + 1 }
            }
        }
        return { newBuild: localBuild, log: logString, iter: MAX_ITER }
    }
}

export type ModTypeKey = "charMods" | "meleeMods" | "rangedMods" | "skillMods"

/**
 * 可装备判定所需的 MOD 最小字段：原始 Mod 数据与 LeveledMod 实例均满足。
 */
export interface ModEquipCandidate {
    id: number
    名称: string
    系列: string
    类型: string
    极性?: "D" | "O" | "V" | "A"
    属性?: string
    限定?: string | number
}

/**
 * 已装备 MOD 的互斥占用快照：互斥系列 / 非契约者名称 / 各 id 已装数量。
 * 由 `CharBuild.collectModOccupancy` 统一收集，各调用方不再各自维护。
 */
export interface ModEquipOccupancy {
    series: Set<string>
    names: Set<string>
    counts: Map<number, number>
}
export enum ModTypeMap {
    charMods = "角色",
    meleeMods = "近战",
    rangedMods = "远程",
    skillMods = "同律",
}
export enum RModTypeMap {
    角色 = "charMods",
    近战 = "meleeMods",
    远程 = "rangedMods",
    同律 = "skillMods",
}

export const ModTypeMaxSlot: Record<ModTypeKey, number> = {
    charMods: 8,
    meleeMods: 8,
    rangedMods: 8,
    skillMods: 4,
}

/** 统一伤害结算选项：归属（有无武器面板）决定双爆，tag 决定乘区与分量 */
export interface DamageCalcOptions {
    /** 伤害类型；缺省取 weapon.伤害类型，无武器时忽略（纯元素结算） */
    damageType?: string
    /** 字段 tag（用于判定技能/武器乘区与分量）；缺省时按归属回退 */
    fieldTag?: string[]
    /** 是否按技能乘区结算（增伤池用技能伤害、追加用技能追伤、分量用纯元素）；缺省按 tag/归属判定 */
    isSkillPool?: boolean
    /** 是否召唤物伤害；缺省按 tag 含召唤物判定 */
    isSummon?: boolean
    /** 技能触发覆盖率（仅技能池 + 有武器时）：直接作为触发率参与期望（bonus 模型：期望 = base × (1 + bonus × 覆盖率)）；缺省 1 */
    skillTriggerCoverage?: number
    /** 攻击细分增伤加成（普攻/蓄力/下落/滑行），调用方经 getWeaponAttackTypeBonus 算好传入 */
    attackTypeDamageBonus?: number
    /** 攻击细分独立增伤加成，调用方经 getWeaponAttackTypeBonus 算好传入 */
    attackTypeIndependentBonus?: number
    /** 武器独立增伤惩罚因子（仅武器池，如箭雨 -0.6）；缺省 0 */
    weaponIndependentPenalty?: number
}

export interface DamageResult {
    /** 未触发低暴击伤害 */
    lowerCritNoTrigger?: number
    /** 未触发高暴击伤害 */
    higherCritNoTrigger?: number
    /** 触发低暴击伤害 */
    lowerCritTrigger?: number
    /** 触发高暴击伤害 */
    higherCritTrigger?: number
    /** 期望触发低暴击伤害 */
    lowerCritExpectedTrigger?: number
    /** 期望触发高暴击伤害 */
    higherCritExpectedTrigger?: number
    /** 触发期望暴击伤害 */
    expectedCritTrigger?: number
    /** 未触发期望暴击伤害 */
    expectedCritNoTrigger?: number
    /** 期望伤害 */
    expectedDamage: number
    /** 无血量因数伤害 */
    noHpDamage: number
    /** 物理分量伤害（期望，按结算类型拆分，转属克/转属逆 转换到元素的部分不计入物理） */
    physicalDamage?: number
    /** 元素分量伤害（期望，按结算类型拆分，含转属克/转属逆 转换到属克/属逆元素的部分） */
    elementDamage?: number
}

export interface BuildOption {
    /** 包含的MOD类型 */
    includeTypes: ModTypeKey[]
    /** 保留的MOD类型 */
    preserveTypes?: ModTypeKey[]
    /** 是否固定近战武器 */
    fixedMelee?: boolean
    /** 是否固定远程武器 */
    fixedRanged?: boolean
    /** MOD选项 */
    modOptions: LeveledModWithCount[]
    /** 近战武器选项 */
    meleeOptions?: LeveledWeapon[]
    /** 远程武器选项 */
    rangedOptions?: LeveledWeapon[]
    /** 是否启用日志 */
    enableLog?: boolean
    /** 日志实时回调：每生成一行构筑日志时调用（与 enableLog 相互独立） */
    onLog?: (msg: string) => void
}
