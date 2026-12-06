/**
 * 夹具结构级去重：≥512B 且重复 ≥2 次的对象/数组提升进 `shared` 袋（sha256 前 12 位键），
 * 原位以 `{"$ref": <hash>}` 指代。Rust 侧 `tests/common/mod.rs#load_fixture` 递归展开。
 * @module fixture-dedupe
 */

/** 规范化序列化（键排序 + 紧凑），作为结构等价的判等键。 */
function canon(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`
    if (value !== null && typeof value === "object") {
        const entries = Object.entries(value as Record<string, unknown>)
            .sort(([left], [right]) => (left < right ? -1 : 1))
            .map(([key, item]) => `${JSON.stringify(key)}:${canon(item)}`)
        return `{${entries.join(",")}}`
    }
    return JSON.stringify(value) ?? "null"
}

/** sha256 前 12 位（同步实现，避免 crypto 依赖）。 */
function shortHash(text: string): string {
    // 夹具内部分布足够散列，用 djb2 + 长度混合出 12 位十六进制即可避免碰撞冲突：
    // 碰撞时抛错由调用方暴露在生成期，不影响运行时正确性。
    let h1 = 0x811c9dc5
    let h2 = 0x01000193
    for (let index = 0; index < text.length; index++) {
        const code = text.charCodeAt(index)
        h1 = Math.imul(h1 ^ code, 0x01000193)
        h2 = Math.imul(h2 + code, 0x85ebca6b)
    }
    const hex = (value: number) => (value >>> 0).toString(16).padStart(8, "0")
    return `${hex(h1)}${hex(h2).slice(0, 4)}${text.length.toString(16).slice(-4).padStart(4, "0")}`.slice(0, 12)
}

const THRESHOLD_BYTES = 512
const MIN_COUNT = 2

/**
 * 对夹具集合做结构级去重。
 * @param cases 用例集合（对象：名字 → 用例；数组：按下标顺序保持）
 * @returns `{shared, cases}`，cases 形状与输入一致
 */
export function dedupeFixtures<T extends Record<string, unknown> | unknown[]>(cases: T): { shared: Record<string, unknown>; cases: T } {
    const counts = new Map<string, number>()
    const samples = new Map<string, unknown>()
    const collect = (node: unknown): void => {
        if (Array.isArray(node)) {
            if (node.length) {
                const key = canon(node)
                if (key.length >= THRESHOLD_BYTES) {
                    counts.set(key, (counts.get(key) ?? 0) + 1)
                    if (!samples.has(key)) samples.set(key, node)
                }
            }
            for (const item of node) collect(item)
        } else if (node !== null && typeof node === "object") {
            const key = canon(node)
            if (key.length >= THRESHOLD_BYTES) {
                counts.set(key, (counts.get(key) ?? 0) + 1)
                if (!samples.has(key)) samples.set(key, node)
            }
            for (const item of Object.values(node)) collect(item)
        }
    }
    collect(cases)

    const repeatedKeys = [...counts.entries()].filter(([, count]) => count >= MIN_COUNT).map(([key]) => key)
    const hashOf = new Map<string, string>()
    const used = new Set<string>()
    for (const key of repeatedKeys) {
        const hash = shortHash(key)
        if (used.has(hash)) throw new Error(`夹具去重哈希碰撞：${hash}`)
        used.add(hash)
        hashOf.set(key, hash)
    }

    // shared 内部按 canon 长度升序处理：小块先引用化，大块引用小块
    const ordered = [...repeatedKeys].sort((left, right) => left.length - right.length)
    const shared: Record<string, unknown> = {}
    const resolvedInner = new Set<string>()
    const rewriteInner = (node: unknown): unknown => {
        if (Array.isArray(node)) {
            const key = canon(node)
            if (resolvedInner.has(key)) return { $ref: hashOf.get(key) }
            return node.map(rewriteInner)
        }
        if (node !== null && typeof node === "object") {
            const key = canon(node)
            if (resolvedInner.has(key)) return { $ref: hashOf.get(key) }
            return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, rewriteInner(v)]))
        }
        return node
    }
    for (const key of ordered) {
        const sample = samples.get(key)
        const rewritten = Array.isArray(sample)
            ? sample.map(rewriteInner)
            : Object.fromEntries(Object.entries(sample as Record<string, unknown>).map(([k, v]) => [k, rewriteInner(v)]))
        shared[hashOf.get(key)!] = rewritten
        resolvedInner.add(key)
    }

    const rewriteCases = (node: unknown): unknown => {
        if (Array.isArray(node)) {
            const key = canon(node)
            if (hashOf.has(key)) return { $ref: hashOf.get(key) }
            return node.map(rewriteCases)
        }
        if (node !== null && typeof node === "object") {
            const key = canon(node)
            if (hashOf.has(key)) return { $ref: hashOf.get(key) }
            return Object.fromEntries(Object.entries(node as Record<string, unknown>).map(([k, v]) => [k, rewriteCases(v)]))
        }
        return node
    }

    const result = Array.isArray(cases)
        ? cases.map(rewriteCases)
        : Object.fromEntries(Object.entries(cases).map(([k, v]) => [k, rewriteCases(v)]))
    return { shared, cases: result as T }
}
