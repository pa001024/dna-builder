import { describe, expect, it } from "vitest"
import {
    calculateCritExpectedMult,
    calculateCritRateMult,
    calculateDamageReductionMultiplier,
    calculateDefenceCoef,
    calculateFinalDamage,
    calculateHyperTriggerRate,
    calculateLevelReduceRate,
    heavyAttackComboRate,
    quantizeDamage,
    splitShieldDamage,
} from "../damage-truth"

describe("反编译实证伤害公式（算例 A/B/C）", () => {
    it("防御 K 只罚越级：同等级 DEF200=0.6，lv20 打 lv40=1/3，高等级无奖励", () => {
        expect(calculateDefenceCoef(1, 1, 200, 0)).toBeCloseTo(0.6, 12)
        expect(calculateDefenceCoef(20, 40, 200, 0)).toBeCloseTo(1 / 3, 12)
        expect(calculateDefenceCoef(80, 1, 200, 0)).toBeCloseTo(0.6, 12)
        expect(calculateDefenceCoef(1, 1, 200, 0.5)).toBeCloseTo(300 / 400, 12)
        expect(calculateDefenceCoef(1, 1, 200, 2)).toBe(1)
    })

    it("LevelReduce 是与防御系数分离的 stage#9，保留 >=200 社区数值", () => {
        expect(calculateLevelReduceRate(199)).toBe(1)
        expect(calculateLevelReduceRate(200)).toBeCloseTo(1 / 1.5, 12)
        expect(calculateLevelReduceRate(240)).toBeCloseTo(1 / 3.5, 12)
        expect(calculateDamageReductionMultiplier(0.6, calculateLevelReduceRate(240))).toBeCloseTo(0.6 / 3.5, 12)
    })

    it("暴击等级倍率有下限 0，期望 = 1 + CRI*(CRD-1)", () => {
        expect(calculateCritRateMult(0, 2.1)).toBe(1)
        expect(calculateCritRateMult(1, 2.1)).toBeCloseTo(2.1, 12)
        expect(calculateCritRateMult(2, 2.1)).toBeCloseTo(3.2, 12)
        expect(calculateCritRateMult(1, 0.2)).toBeGreaterThanOrEqual(0)
        expect(calculateCritRateMult(3, -1)).toBe(0)
        expect(calculateCritExpectedMult(2.3, 2.1)).toBeCloseTo(3.53, 12)
    })

    it("充盈/超触发按近远程各自溢出与转化率求和，阈值 X=1", () => {
        expect(calculateHyperTriggerRate(1, 1.5, 0, 1, 0.5, 0.25)).toBe(1.25)
        expect(calculateHyperTriggerRate(1, 1.5, 1.2, 1, 0.5, 0.25)).toBeCloseTo(1.3, 12)
        expect(calculateHyperTriggerRate(1, 0.5, 0.5, 1, 0.5, 0.25)).toBe(1)
    })

    it("算例 A：DEF200 不暴 30，暴击 64", () => {
        const defence = calculateDefenceCoef(1, 1, 200, 0)
        expect(calculateFinalDamage({ baseValues: [50.4], multipliers: [defence] })).toBe(30)
        expect(calculateFinalDamage({ baseValues: [50.4], multipliers: [defence * 2.1] })).toBe(64)
    })

    it("算例 B：K=100 封底，Normal×1.1 终值 48；同 zone 双写为 1.3 而非 1.32", () => {
        const defence = calculateDefenceCoef(20, 40, 200, 0)
        expect(calculateFinalDamage({ baseValues: [(22 + 20) * 2.5897 * 1.2], multipliers: [1.1 * defence] })).toBe(48)
        expect(1.1 + (1.2 - 1)).toBeCloseTo(1.3, 12)
        expect(1.1 * 1.2).not.toBeCloseTo(1.3, 12)
    })

    it("算例 C：超触发 1.25 得 125；无 HyperTrigger tag 时不该把 1.25 送入倍率", () => {
        const rate = calculateHyperTriggerRate(1, 1.5, 0, 1, 0.5, 0)
        expect(rate).toBe(1.25)
        expect(calculateFinalDamage({ baseValues: [100], multipliers: [rate] })).toBe(125)
        expect(calculateFinalDamage({ baseValues: [100], multipliers: [1] })).toBe(100)
    })

    it("终值保持期望浮点，不把 ±5% 浮动或 int64 定稿污染到期望", () => {
        expect(calculateFinalDamage({ baseValues: [100.4, 0.4], multipliers: [1, 1] })).toBe(101)
        expect(quantizeDamage(0.4)).toBe(1)
        expect(quantizeDamage(30.9)).toBe(30)
        expect(calculateFinalDamage({ baseValues: [100], multipliers: [1], cap: 0.1, capBase: 800 })).toBe(80)
        expect(calculateFinalDamage({ baseValues: [100], multipliers: [1], bonusFixed: 3, bonusRate: 0.25 })).toBe(128)
    })

    it("HeavyAttack 连击表和破盾拆分", () => {
        expect([0, 1, 2.9, 4, 99].map(heavyAttackComboRate)).toEqual([1, 2, 3, 9, 9])
        expect(splitShieldDamage(200, 100)).toEqual({ shieldDamage: 100, overflow: 100 })
    })
})
