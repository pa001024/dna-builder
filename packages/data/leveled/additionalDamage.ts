/**
 * 追伤七分量（武器面板口径）：`追加伤害` 是面板上的只读聚合（Σ 七分量），
 * 不得作为属性输入——裸键已不存在于任何数据，写到该键的静态输入与动态写入一律惰性忽略
 *（聚合值只由分量求和重算）。
 * 伤害分池：武器池 `max(0, 1 + Σ 面板七分量)`，技能池只吃 `技能追伤`，两者不交叉。
 * `自属性追伤` 只是**输入侧别名**：构筑求值时按角色自身元素折叠进 `<元素>属性追伤`，
 * 面板输出不携带 `自属性追伤`（角色面板/武器面板只显示具体元素的追伤）。
 */

/** 追伤分量键的公共后缀：`<元素>属性追伤` */
const ADDITIONAL_DAMAGE_SUFFIX = "属性追伤"

/** 六元素追伤分量键（顺序与属性增伤字段一致） */
export const ADDITIONAL_DAMAGE_ELEMENT_KEYS = ["火属性追伤", "水属性追伤", "雷属性追伤", "风属性追伤", "光属性追伤", "暗属性追伤"] as const

/** 自属性追伤：按角色自身元素结算，对任意元素角色生效 */
export const SELF_ADDITIONAL_DAMAGE_KEY = "自属性追伤"

/**
 * `<元素>属性追伤` 键 → 元素名。
 * @param key 追伤分量键
 * @returns 元素名（如 `火属性追伤` → `火`）；非分量键原样返回
 */
export function additionalDamageElementOf(key: string): string {
    return key.endsWith(ADDITIONAL_DAMAGE_SUFFIX) ? key.slice(0, -ADDITIONAL_DAMAGE_SUFFIX.length) : key
}

/**
 * 面板输出前的统一收尾：`自属性追伤` 折进角色元素分量后按分量重算只读聚合。
 * @param record 属性记录（武器面板）
 * @param charElement 角色自身元素
 */
export function finalizeAdditionalDamagePanel(record: object, charElement: string): void {
    foldSelfAdditionalDamage(record, charElement)
    recomputeAdditionalDamage(record)
}

/**
 * 推导 DOT 其余属性元素种数 = `{角色元素} ∪ {六元素追伤非零项}` 去重后 - 1。
 *
 * 自属性追伤并入角色元素桶、不新增元素；`技能追伤` 不计入（技能来源不产生其余属性）。
 * 非零按有限且 `!== 0` 判定（负值也视为存在该元素）。
 * @param record 属性记录（该来源的武器面板）
 * @param charElement 角色自身元素
 * @returns 其余属性元素种数（≥ 0）
 */
export function additionalDamageDotElementCount(record: object | undefined | null, charElement: string): number {
    const elements = new Set<string>([charElement])
    if (record) {
        const values = record as Record<string, unknown>
        for (const key of ADDITIONAL_DAMAGE_ELEMENT_KEYS) {
            const value = values[key]
            if (typeof value === "number" && Number.isFinite(value) && value !== 0) elements.add(additionalDamageElementOf(key))
        }
    }
    return Math.max(0, elements.size - 1)
}

/** 七分量键（六元素 + 自属性） */
export const ADDITIONAL_DAMAGE_KEYS = [...ADDITIONAL_DAMAGE_ELEMENT_KEYS, SELF_ADDITIONAL_DAMAGE_KEY] as const

/** 聚合键：面板上的只读 Σ（Σ 七分量），仅由分量求和重算，不得作为属性输入 */
export const LEGACY_ADDITIONAL_DAMAGE_KEY = "追加伤害"

/** 追伤种数键：面板上的只读内部计数（非零六元素分量种数），随聚合一起重算，不得作为属性输入 */
export const CHASE_TYPE_COUNT_KEY = "追伤种类"

/**
 * 统计记录里非零的六元素追伤分量种数（有限且 `!== 0` 即计 1 种，负值同样视为存在——
 * 与 DOT 元素种数同口径）。`自属性追伤` 是输入侧别名：输出面板按角色元素折叠后不携带该键，
 * 计数只认六元素分量，折叠前残留的别名按未折叠处理（计数读点均为折叠后的面板）。
 * @param record 属性记录（武器面板）
 * @returns 非零追伤种数（0..6）
 */
export function countAdditionalDamageTypes(record: object | undefined | null): number {
    if (!record) return 0
    const values = record as Record<string, unknown>
    let count = 0
    for (const key of ADDITIONAL_DAMAGE_ELEMENT_KEYS) {
        const value = values[key]
        if (typeof value === "number" && Number.isFinite(value) && value !== 0) count++
    }
    return count
}

/**
 * 面板属性键 → 求值时实际贡献的原始词条键列表（来源展示 / MOD属性加权展示共用）。
 *
 * 折叠的逆映射：`自属性追伤` 词条在来源表按角色元素折叠进对应分量，因此角色元素的分量行
 * 必须把该别名词条也计入来源明细，否则来源显示不全；聚合行按六元素分量展开
 *（`自属性追伤` 别名只随角色元素行计一次，不重复计入）。非追伤键原样返回单键列表。
 * @param key 面板属性键名
 * @param charElement 角色自身元素
 * @returns 参与该行汇总的原始词条键列表
 */
export function additionalDamageSourceKeys(key: string, charElement: string): string[] {
    if (key === LEGACY_ADDITIONAL_DAMAGE_KEY) return [...ADDITIONAL_DAMAGE_ELEMENT_KEYS]
    if (key === `${charElement}${ADDITIONAL_DAMAGE_SUFFIX}`) return [key, SELF_ADDITIONAL_DAMAGE_KEY]
    return [key]
}

/** 已告警来源：同一来源只告警一次，避免属性热路径刷屏 */
const warnedSources = new Set<string>()

/**
 * 记录一次旧 `追加伤害` 键的迁移告警。
 * @param source 来源描述（数据文件 / MOD / BUFF / 动态表达式等）
 */
export function warnLegacyAdditionalDamage(source: string): void {
    if (warnedSources.has(source)) return
    warnedSources.add(source)
    console.warn(`[追伤] ${source} 使用旧属性键「${LEGACY_ADDITIONAL_DAMAGE_KEY}」，已按「${SELF_ADDITIONAL_DAMAGE_KEY}」计入`)
}

/** 清空告警去重缓存（测试用） */
export function resetAdditionalDamageWarnings(): void {
    warnedSources.clear()
}

/** 追伤分量键的元素名集合（用于校验 `<元素>属性追伤` 折叠目标是否合法） */
const CHASE_ELEMENT_NAMES = new Set(ADDITIONAL_DAMAGE_ELEMENT_KEYS.map(additionalDamageElementOf))

/**
 * 构筑求值时的追伤键折叠：`自属性追伤` 按角色自身元素并入 `<元素>属性追伤`。
 *
 * `自属性追伤` 只是输入侧别名——BUFF / 武器 / MOD 词条可跨角色共享，
 * 折叠发生在按构筑汇总时；面板输出与后续读取只见具体元素的分量键。
 * @param key 原始属性键
 * @param charElement 角色自身元素（火/水/雷/风/光/暗）
 * @returns 折叠后的属性键；非追伤键原样返回
 */
export function foldChaseKeyForChar(key: string, charElement: string): string {
    if (key !== SELF_ADDITIONAL_DAMAGE_KEY) return key
    if (!CHASE_ELEMENT_NAMES.has(charElement)) return key
    return `${charElement}${ADDITIONAL_DAMAGE_SUFFIX}`
}

/**
 * 把记录里的 `自属性追伤` 折叠进角色元素分量并移除该键（面板输出用）。
 * 非有限值（NaN / ±Infinity）直接丢弃，不污染元素桶。
 * @param record 属性记录（武器面板）
 * @param charElement 角色自身元素
 */
export function foldSelfAdditionalDamage(record: object, charElement: string): void {
    const values = record as Record<string, unknown>
    const self = values[SELF_ADDITIONAL_DAMAGE_KEY]
    if (!CHASE_ELEMENT_NAMES.has(charElement)) return
    if (typeof self === "number" && Number.isFinite(self) && self !== 0) {
        const key = `${charElement}${ADDITIONAL_DAMAGE_SUFFIX}`
        const current = values[key]
        values[key] = (typeof current === "number" && Number.isFinite(current) ? current : 0) + self
    }
    delete values[SELF_ADDITIONAL_DAMAGE_KEY]
}

/**
 * 求七分量之和（忽略缺失与非有限数值）。
 * @param record 属性记录（CharAttr / WeaponAttr / MOD 属性 / BUFF 数值表）
 * @returns 追伤聚合值
 */
export function sumAdditionalDamage(record: object | undefined | null): number {
    if (!record) return 0
    const values = record as Record<string, unknown>
    let sum = 0
    for (const key of ADDITIONAL_DAMAGE_KEYS) {
        const value = values[key]
        if (typeof value === "number" && Number.isFinite(value)) sum += value
    }
    return sum
}

/**
 * 把聚合值写成七分量之和、追伤种数写成非零分量计数（只读派生语义）。
 * @param record 属性记录
 * @returns 原记录（便于链式调用）
 */
export function recomputeAdditionalDamage<T extends object>(record: T): T {
    const values = record as Record<string, unknown>
    values[LEGACY_ADDITIONAL_DAMAGE_KEY] = sumAdditionalDamage(record)
    values[CHASE_TYPE_COUNT_KEY] = countAdditionalDamageTypes(record)
    return record
}

/** 读取有限数值，其余按 0 处理 */
function finiteNumber(value: unknown): number {
    return typeof value === "number" && Number.isFinite(value) ? value : 0
}

/** 动态 code 执行前在角色沙盒写入 0 值追伤键，让旧 code 的裸写落回沙盒（不作为角色属性输出） */
export function seedCharAdditionalDamage(attrs: object): void {
    const values = attrs as Record<string, unknown>
    for (const key of ADDITIONAL_DAMAGE_KEYS) if (typeof values[key] !== "number") values[key] = 0
    if (typeof values[LEGACY_ADDITIONAL_DAMAGE_KEY] !== "number") values[LEGACY_ADDITIONAL_DAMAGE_KEY] = 0
}

/** 动态 code 执行后把角色沙盒里的裸追伤分量写入重定向到武器面板，并移除角色侧键；
 * 聚合 `追加伤害` 是只读 Σ，对它的裸写入惰性忽略（不重定向、不迁移） */
export function redirectCharAdditionalDamage(attrs: object, panel: object | undefined, source: string): void {
    const values = attrs as Record<string, unknown>
    const panelValues = panel as Record<string, unknown> | undefined
    const componentKeys = ADDITIONAL_DAMAGE_KEYS.filter(key => {
        const value = values[key]
        return typeof value === "number" && Number.isFinite(value) && value !== 0
    })
    if (componentKeys.length > 0) {
        warnCharAdditionalDamageRedirect(source, !panelValues)
        if (panelValues) {
            for (const key of componentKeys) panelValues[key] = finiteNumber(panelValues[key]) + (values[key] as number)
            recomputeAdditionalDamage(panelValues)
        }
    }
    for (const key of ADDITIONAL_DAMAGE_KEYS) delete values[key]
    delete values[LEGACY_ADDITIONAL_DAMAGE_KEY]
    delete values[CHASE_TYPE_COUNT_KEY]
}

/** 记录一次「角色属性追伤写入已重定向」的告警（同一来源只告警一次） */
function warnCharAdditionalDamageRedirect(source: string, noPanel: boolean): void {
    const warnKey = `redirect:${source}`
    if (warnedSources.has(warnKey)) return
    warnedSources.add(warnKey)
    console.warn(
        noPanel
            ? `[追伤] ${source} 写入了角色属性追伤，但角色不持有追伤且当前无武器面板，已忽略`
            : `[追伤] ${source} 写入角色属性追伤，已重定向到当前武器面板`
    )
}

/**
 * 记录一次「追伤元素后缀无法识别」的告警。
 * @param attr 原始属性名（如 `BonusDamage_Normal`）
 */
export function warnUnknownChaseSuffix(attr: string): void {
    const source = `追伤属性「${attr}」的元素无法识别`
    if (warnedSources.has(source)) return
    warnedSources.add(source)
    console.warn(`[追伤] ${source}，已按「${SELF_ADDITIONAL_DAMAGE_KEY}」计入`)
}
