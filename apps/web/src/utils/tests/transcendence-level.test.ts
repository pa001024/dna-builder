import { describe, expect, it } from "vitest"
import { levels } from "@/data/d/dnaseasonprogress.data"
import { buildLevelCurve, rangeRequiredExp, rangeRewardTotals } from "../transcendence-level"

const sorted = [...levels].sort((left, right) => left.level - right.level)
const curve = buildLevelCurve(sorted)
const rewardRows = sorted.map(row => ({ level: row.level, rewardId: row.reward.id, rewardCount: row.reward.count }))

describe("升华等级曲线", () => {
    it("totalExp 按行序累计：1 级为 0，逐级加上前一档 requiredExp", () => {
        expect(curve[0]).toMatchObject({ level: 1, totalExp: 0 })
        expect(curve[1]).toMatchObject({ level: 2, totalExp: sorted[0].requiredExp })
        expect(curve[2].totalExp).toBe(sorted[0].requiredExp + sorted[1].requiredExp)
    })

    it("满级行的 totalExp 等于全部升级档之和（含满级档 requiredExp=0）", () => {
        const total = sorted.reduce((sum, row) => sum + row.requiredExp, 0)
        expect(curve[curve.length - 1].totalExp).toBe(total)
    })

    it("rangeRequiredExp：1→100 等于全部升级档经验之和", () => {
        const total = sorted.reduce((sum, row) => sum + row.requiredExp, 0)
        expect(rangeRequiredExp(curve, 1, 100)).toBe(total)
        expect(total).toBe(12525960)
    })

    it("rangeRequiredExp：单级区间等于该级升级档", () => {
        expect(rangeRequiredExp(curve, 1, 2)).toBe(sorted[0].requiredExp)
        expect(rangeRequiredExp(curve, 98, 99)).toBe(sorted[97].requiredExp)
    })

    it("rangeRequiredExp：非法/倒置区间返回 0", () => {
        expect(rangeRequiredExp(curve, 50, 50)).toBe(0)
        expect(rangeRequiredExp(curve, 99, 1)).toBe(0)
        expect(rangeRequiredExp(curve, 0, 50)).toBe(0)
    })

    it("rangeRewardTotals：1→100 恰好覆盖全部 100 档天赋点", () => {
        const totals = rangeRewardTotals(rewardRows, 1, 100)
        expect(totals.get(7000001)).toBe(100)
    })

    it("rangeRewardTotals：单级区间只含两端各一档", () => {
        const totals = rangeRewardTotals(rewardRows, 1, 2)
        expect(totals.get(7000001)).toBe(2)
    })

    it("rangeRewardTotals：倒置区间为空", () => {
        expect(rangeRewardTotals(rewardRows, 99, 1).size).toBe(0)
    })

    it("真实数据：曲线覆盖 1–100 连续等级且每级都有天赋点奖励", () => {
        expect(sorted).toHaveLength(100)
        for (const [index, row] of sorted.entries()) {
            expect(row.level).toBe(index + 1)
            expect(row.reward.id).toBe(7000001)
            expect(row.reward.count).toBe(1)
        }
    })
})
