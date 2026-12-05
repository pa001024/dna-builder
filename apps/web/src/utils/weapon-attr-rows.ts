import type { AttrRowModel, AttrRowSource } from "@/components/char-build/attr-row-types"
import type { CharBuild, LeveledSkillWeapon, LeveledWeapon, WeaponAttr } from "@/data"
import { additionalDamageSourceKeys, CHASE_TYPE_COUNT_KEY } from "@/data/leveled/additionalDamage"
import { format100, format100r, formatWeaponProp } from "@/util"
import { getDynamicWeaponDisplayValue } from "@/utils/transcend-build"
import { getBuffDisplayName } from "@/utils/transcendence-display"
import { collectWeaponAttrSources } from "@/utils/weapon-attr-sources"

/**
 * 武器面板属性行的共享构建器：主控 / 协战武器面板（`WeaponTab`）的词条收集 / 动态差值 / 精通 /
 * MOD属性加权按同一口径一次算齐，输出 `AttrRows` 的结构化模型。
 * 面板差异（近战 / 远程 / 同律、继承型同律的前缀与说明）由适配器以入参注入。
 */

export interface WeaponAttrRowsInput {
    /** 构筑实例 */
    charBuild: CharBuild
    /** 面板武器（继承型同律传被继承武器，与面板结算同口径） */
    baseWeapon: LeveledWeapon | LeveledSkillWeapon
    /** 面板属性（calculateWeaponAttributes 的 weapon 分支） */
    weaponAttrs: WeaponAttr
    /** 结算作用域前缀（近战 / 远程 / 同律近战 / 同律远程，继承型按被继承武器） */
    scope: string
    /** 表达式命名空间（melee / ranged / skill，即 近战:: / 远程:: / 同律::） */
    wkey: "melee" | "ranged" | "skill"
    /** 攻击行的伤害类型前缀（贯穿 / 切割…；继承型同律为角色元素，如 火属性） */
    attackPrefix: string
    /** 攻击行的问号提示（继承型同律攻击的来源说明）；无则不显示 */
    attackNote?: string
    /** 当前面板是否非继承型同律武器面板（不读取 普通* 前缀来源） */
    isSkillWeaponPanel?: boolean
    /** 词条翻译（游戏原文键 → 本地化文本）；与 useGameText 的 gt 同签名（容忍空值） */
    gt: (key: string | null | undefined) => string
    /** 界面文案翻译 */
    t: (key: string, params?: Record<string, string>) => string
    /** 属性展示名（key + 攻击前缀 → 本地化键），见 useAttrI18n */
    getAttrName: (key: string, attackPrefix?: string) => string
    /** 属性说明（上游 AttrDesc）；无说明返回空串 */
    getAttrDesc: (name: string) => string
}

/** 攻速 / 多重 / 弹匣 / 装填 / 弹药按基础攻击（平值）格式展示 */
const FLAT_FORMAT_KEYS = ["攻速", "多重", "弹匣", "装填", "弹药"]

/** 表达式命名空间 → 中文前缀 */
const WEAPON_NAMESPACES: Record<"melee" | "ranged" | "skill", string> = {
    melee: "近战",
    ranged: "远程",
    skill: "同律",
}

/**
 * 构建武器面板属性行模型。
 * @param input 面板输入（见 WeaponAttrRowsInput）
 * @returns 属性行模型列表（顺序即面板属性键序）
 */
export function buildWeaponAttrRowModels(input: WeaponAttrRowsInput): AttrRowModel[] {
    const { charBuild, baseWeapon, weaponAttrs, scope, wkey, attackPrefix, gt, t, getAttrName, getAttrDesc } = input
    const isMelee = baseWeapon.类型.includes("近战")
    const masteryApplies = charBuild.char.精通.includes(baseWeapon.类别) || charBuild.char.精通.includes("全部类型")
    const masteryRatio = 1.2
    const elementModBonusKey = `${charBuild.char.属性}MOD属性`
    const hasElementModBonus = charBuild.getTotalBonus(elementModBonusKey) > 0
    const elementMods = hasElementModBonus ? charBuild.getElmSeriesCharMods() : []
    const namespace = WEAPON_NAMESPACES[wkey]

    // 动态 BUFF（code 型）对面板的贡献：移除该 BUFF 后重算的差值
    const dynamicSourceMap: Record<string, { sourceName: string; value: number }[]> = {}
    const epsilon = 1e-10
    charBuild.dynamicBuffs.forEach((buff, buffIndex) => {
        const without = charBuild.clone()
        without.dynamicBuffs = charBuild.dynamicBuffs.filter((_, index) => index !== buffIndex).map(item => item.clone())
        const current = without[`${wkey}Weapon`]
        if (!current) return
        const attrsWithout = without.calculateWeaponAttributes(current).weapon
        if (!attrsWithout) return
        for (const [key, value] of Object.entries(weaponAttrs)) {
            const withoutValue = attrsWithout[key as keyof typeof attrsWithout]
            if (typeof value !== "number" || typeof withoutValue !== "number") continue
            const delta = value - withoutValue
            if (Math.abs(delta) < epsilon) continue
            dynamicSourceMap[key] ||= []
            dynamicSourceMap[key].push({
                sourceName: buff.名称,
                value: getDynamicWeaponDisplayValue(baseWeapon as unknown as Record<string, unknown>, key, delta),
            })
        }
    })

    const rows: AttrRowModel[] = []
    for (const [key, value] of Object.entries(weaponAttrs)) {
        if (!value) continue
        if (isMelee && key === "多重") continue
        // 追伤种类是只读内部计数（追伤穿透等表达式的输入），不展示为面板行
        if (key === CHASE_TYPE_COUNT_KEY) continue

        const labelKey = getAttrName(key, key === "攻击" ? attackPrefix : "")
        const sources: AttrRowSource[] = []

        // 基础值行：攻击按伤害类型前缀组装标签，攻速无基础键（读射速）
        const baseValue = (baseWeapon as unknown as Record<string, unknown>)[`基础${key}`]
        if (typeof baseValue === "number") {
            sources.push({
                label:
                    key === "攻击"
                        ? t("char-build.base_weapon_attack_label", { dmg: gt(attackPrefix) })
                        : t("char-build.base_attr_label", { attr: gt(key) }),
                value: formatWeaponProp(key === "攻击" ? "基础攻击" : key, baseValue),
            })
        }
        if (key === "攻速") {
            sources.push({
                label: t("char-build.base_attr_label", { attr: gt(key) }),
                value: formatWeaponProp("基础攻击", baseWeapon.射速 ?? 1),
            })
        }
        // 静态来源：角色加成 / 武器词条 / 武器效果 / MOD / MOD 效果层 / BUFF
        // （合成升华名 `升华装备·槽型·属性` 逐段本地化，整段过 gt 永远查不到译文）
        for (const source of collectWeaponAttrSources(charBuild, scope, key, { isSkillWeaponPanel: input.isSkillWeaponPanel })) {
            sources.push({
                label: getBuffDisplayName(source.name, gt, key => t(key)),
                value: `${source.mul ? "(*)" : ""}${format100r(source.value)}`,
            })
        }
        // 动态 BUFF（code 型）差值来源
        for (const source of dynamicSourceMap[key] ?? []) {
            sources.push({ label: getBuffDisplayName(source.sourceName, gt, key => t(key)), value: format100r(source.value) })
        }
        // 武器精通
        if (key === "攻击" && masteryApplies) {
            sources.push({ label: gt("武器精通"), value: `*${format100(masteryRatio)}` })
        }
        // 元素 MOD属性加权：加权基数 × buff 系数
        if (hasElementModBonus) {
            const weightedBase = additionalDamageSourceKeys(key, charBuild.char.属性).reduce(
                (sum, attrKey) => sum + charBuild.getModsBonus(elementMods, attrKey),
                0
            )
            if (weightedBase !== 0) {
                for (const buff of charBuild.buffs.filter(b => b.getAttrValue(elementModBonusKey))) {
                    sources.push({
                        label: gt(buff.名称),
                        value: format100r(weightedBase * buff.getAttrValue(elementModBonusKey)!),
                    })
                }
            }
        }

        rows.push({
            key,
            label: t(labelKey),
            value: formatWeaponProp(FLAT_FORMAT_KEYS.includes(key) ? "基础攻击" : key, value),
            expr: `${namespace}::${key}!`,
            desc: getAttrDesc(labelKey) || undefined,
            labelHint: key === "攻击" ? input.attackNote : undefined,
            sources,
        })
    }
    return rows
}
