import type { BuffSource } from "./data-types"

/** 结构化来源身份比较字段：`stackKey` / 溯源展示字段不影响「哪一份增益」的实例身份 */
const SOURCE_IDENTITY_KEYS = ["kind", "id", "effectIndex", "slotId", "socketIndex", "affixSourceClass", "ownerSide"] as const

/**
 * 归一化 BUFF 来源身份的单个字段：非有限数 / 空串 / null 一律视为缺省，
 * 数值取整（JSON 整数与浮点 0.0 同值），字符串原样。
 * @param value 原始字段值
 * @returns 归一化值；缺省为 undefined
 */
function normalizeSourceField(value: unknown): string | number | undefined {
    if (value === undefined || value === null || value === "") return undefined
    if (typeof value === "number") {
        if (!Number.isFinite(value)) return undefined
        return Math.round(value)
    }
    if (typeof value === "string") return value
    return undefined
}

/**
 * 判断两份结构化来源是否指向同一份增益实例。
 * 只比较实例身份字段（kind / id / effectIndex / slotId / socketIndex / affixSourceClass / ownerSide），
 * 忽略 `stackKey` 与溯源展示字段：同一身份的来源在 TS 与 wasm 两侧即使序列化细节不同也必须同判。
 * @param left 来源 A（可缺省）
 * @param right 来源 B（可缺省）
 * @returns 是否同一来源；任一侧缺失时为 false
 */
export function isSameBuffSource(left: BuffSource | undefined, right: BuffSource | undefined): boolean {
    if (!left || !right) return false
    const a = left as unknown as Record<string, unknown>
    const b = right as unknown as Record<string, unknown>
    return SOURCE_IDENTITY_KEYS.every(key => normalizeSourceField(a[key]) === normalizeSourceField(b[key]))
}
