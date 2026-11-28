import { describe, expect, it } from "vitest"
import { deriveTranscendDisplayValues, TRANSCEND_BUFFS, UNIQUE_AFFIX_MAP } from "../transcendBuffs"

/**
 * 批次 E（U129）范围的存量缺口：note 已自认未建模 / 上界但尚未登记 excluded。
 * 只允许这里列出的条目，新增缺口必须同时补 `excluded` 或在评审时显式加入本集合。
 */
const PENDING_BATCH_E = new Set<number>()

describe("U127 UNIQUE_AFFIX_MAP 机械不变量", () => {
    it("values 覆写行必须携带推导不出来的信息：labelKey / unit / display（否则属冗余）", () => {
        for (const [rawId, mapping] of Object.entries(UNIQUE_AFFIX_MAP)) {
            const affixId = Number(rawId)
            for (const value of mapping.values ?? []) {
                const overrideOnly = !!value.labelKey || !!value.unit || !!value.display
                expect(overrideOnly, `${affixId}:${value.name} 无 labelKey / unit / display，与 BUFF attr 推导冗余，应删除`).toBe(true)
            }
        }
    })

    it("手写 BUFF 不用等级数组，推导行必须是 number 或表达式", () => {
        for (const buff of TRANSCEND_BUFFS) {
            for (const [key, raw] of Object.entries(buff.attr ?? {})) {
                expect(Array.isArray(raw), `${buff.名称}:${key} 用了等级数组，推导无法取值`).toBe(false)
            }
        }
    })

    it("推导行数不超过被引用 BUFF 的去重 attr 键数（无悬空/重复）", () => {
        for (const [rawId, mapping] of Object.entries(UNIQUE_AFFIX_MAP)) {
            const rows = deriveTranscendDisplayValues(mapping.buffs)
            const names = new Set(rows.map(row => row.name))
            expect(rows.length, `${rawId}`).toBe(names.size)
        }
    })

    it("320301 三模式倍率是展示-only：每行必须带 labelKey", () => {
        const values = UNIQUE_AFFIX_MAP[320301].values ?? []
        expect(values).toHaveLength(3)
        for (const value of values) expect(value.labelKey, value.name).toBeTruthy()
    })

    /**
     * 有意比「partial 且未登记 excluded」更严格：只要 note 自认未建模 / 上界 / 放大 / 高估，
     * 不论 partial 是否已标，都必须登记 excluded（150401 正是 note 自认未建模但曾无 partial / excluded 的漏检样本）。
     * 不要按字面改回「未判 partial 就跳过」，否则同类缺口会重新漏出。
     */
    it("note 自认未建模 / 上界 / 放大 / 高估的词条必须登记 excluded（批次 E 存量除外）", () => {
        const keyword = /未建模|上界|放大|高估/
        const pending: number[] = []
        for (const [rawId, mapping] of Object.entries(UNIQUE_AFFIX_MAP)) {
            const affixId = Number(rawId)
            if (!keyword.test(mapping.note ?? "")) continue
            if ((mapping.excluded ?? []).length > 0) continue
            pending.push(affixId)
        }
        // 允许集合按现状精确登记：任何新增缺口都会让本断言失败
        expect(pending.sort((left, right) => left - right)).toEqual([...PENDING_BATCH_E])
    })
})
