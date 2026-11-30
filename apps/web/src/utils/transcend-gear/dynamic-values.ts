import { type CharBuild, isEquippedGear } from "@/data"
import { TRANSCEND_BUFF_MAP, UNIQUE_AFFIX_MAP } from "@/data/transcendBuffs"

/**
 * 装备动态词缀的求值收集：手写专属词条（如 升华·范围转化）的 attr 表达式随构筑属性求值。
 * 展示层（装备预览明细行）按「词条 → 属性名 → 求值结果」消费，
 * 无构筑上下文 / 求值失败时回退为表达式原文（与 BUFF 未求值时的展示一致）。
 */

/** 动态词缀求值表：key = `${slotId}:${affixId}`，值 = 属性名（剥 `@` 前缀）→ 求值结果 */
export type GearDynamicValues = Record<string, Record<string, number>>

/** 求值表查询 key：装备位 + 词条 id（专属词条唯一行不写 socketIndex） */
export function gearDynamicValuesKey(slotId: number, affixId: number): string {
    return `${Math.round(slotId)}:${Math.round(affixId)}`
}

/**
 * 专属词条是否含动态表达式（手写 BUFF 的 string 属性值）。
 * @param affixId 词条 id
 * @returns 需要构筑上下文求值时为 true
 */
export function affixHasDynamicBuffs(affixId: number): boolean {
    const mapping = UNIQUE_AFFIX_MAP[affixId]
    if (!mapping) return false
    return (mapping.buffs ?? []).some(name => {
        const buff = TRANSCEND_BUFF_MAP.get(name)
        return Object.values(buff?.attr ?? {}).some(value => typeof value === "string")
    })
}

/** 剥 `@` 前缀的属性名（`@近战增伤` 归属 BUFF 层，展示与面板都按剥离后键对齐） */
function plainAttrKey(key: string): string {
    return key.startsWith("@") ? key.slice(1) : key
}

/**
 * 装备组是否含动态专属词条：决定宿主是否需要为该构筑位构造求值构筑
 * （空组 / 纯静态词条直接跳过，避免无谓的 assist 构筑构造）。
 * @param group 装备组（当前激活变体口径，与收益上下文同源）
 * @returns 需要构筑求值时为 true
 */
export function gearGroupHasDynamicAffixes(group: readonly unknown[] | null | undefined): boolean {
    for (const raw of Array.isArray(group) ? group : []) {
        if (!isEquippedGear(raw)) continue
        if (affixHasDynamicBuffs(raw.item?.uniqueAffix?.affixId ?? 0)) return true
    }
    return false
}

/**
 * 从构筑实例收集装备动态词缀的求值结果：扫描 `build.buffs` 中 `source.kind === "gear"` 的 BUFF，
 * 克隆后按 `applyBuffAttrValue`（与引擎 `applyBuffAttr` 同参：上限后面板 + 上限前 `原*` 合计，剔除自身贡献）刷新读取，
 * 不回写构筑内的 BUFF 实例（展示收集不污染计算态，且避免重复计算的浮点漂移）。
 * 同一 key 的多个来源（同 id 双行 / 双宝石）取先出现的一份——同词条同上下文表达式相同，求值结果一致。
 * 未刷新的属性键（求值失败 / 元素门控）不写进结果，展示层回退表达式原文。
 * @param build 构筑实例（未初始化 / 为空时返回空表）
 * @returns 求值表
 */
export function collectGearDynamicValues(build: CharBuild | null | undefined): GearDynamicValues {
    const out: GearDynamicValues = {}
    if (!build?.buffs?.length) return out
    const gearBuffs = build.buffs.filter(
        buff =>
            buff.source?.kind === "gear" &&
            typeof buff.source.id === "number" &&
            typeof buff.source.slotId === "number" &&
            Object.values(buff.dynamicAttr).length > 0
    )
    if (!gearBuffs.length) return out
    // 与 prepareBuff 同口径：上限后面板 + 上限前合计只算一次，逐 BUFF 刷新共享该上下文
    const attrs = build.calculateAttributes(true)
    const uncappedAttrs = build.getUncappedAttrValues()
    for (const buff of gearBuffs) {
        const source = buff.source
        if (!source) continue
        const key = gearDynamicValuesKey(source.slotId ?? 0, source.id ?? 0)
        const target = (out[key] ??= {})
        const prepared = buff.clone()
        build.applyBuffAttrValue(prepared, attrs, uncappedAttrs)
        for (const [rawKey] of Object.entries(prepared.dynamicAttr)) {
            const name = plainAttrKey(rawKey)
            if (name in target) continue
            const value = prepared.getAttrValue(name)
            if (typeof value === "number" && Number.isFinite(value)) target[name] = value
        }
    }
    return out
}

/**
 * 合并多个构筑的求值表：后者（owner 侧）覆盖前者。
 * 队友作用域词条优先取受益侧（先传入的）求值结果；自身词条在受益侧不存在时由 owner 侧补上。
 * @param tables 求值表（按受益优先顺序传入）
 * @returns 合并表
 */
export function mergeGearDynamicValues(...tables: readonly GearDynamicValues[]): GearDynamicValues {
    const out: GearDynamicValues = {}
    for (const table of tables) {
        for (const [key, values] of Object.entries(table)) {
            out[key] = { ...(out[key] ?? {}), ...values }
        }
    }
    return out
}

/**
 * 建模数值的求值结果格式化：与 `formatModeledAffixValue` 的 numeric 分支同口径
 * （percent ×100 三位小数、flat 两位小数、非负带正号）。
 * @param value 求值结果
 * @param unit 数值单位（缺省 percent）
 * @returns 展示文本
 */
export function formatModeledEvaluatedValue(value: number, unit: "percent" | "flat" = "percent"): string {
    const flat = unit === "flat"
    const rounded = flat ? +value.toFixed(2) : +(value * 100).toFixed(3)
    return `${rounded >= 0 ? "+" : ""}${rounded}${flat ? "" : "%"}`
}
