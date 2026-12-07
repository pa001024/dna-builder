import { describe, expect, it } from "vitest"
import { CharBuild } from "../CharBuild"
import { LeveledBuff, LeveledChar, LeveledMod, LeveledWeapon } from "../leveled"
import { createFloraBuild } from "./fixtures/floraBuild"

/**
 * attr 表达式不动点收敛回归：自反馈表达式（如 芙罗拉Q「近战暴伤 = 0.8*技能威力」与
 * 扶疏Q「技能威力 = min(扶疏::技能威力*k, 上限)」的正反馈链）单遍刷新读到的是欠收敛快照，
 * 首轮计算与收敛值分叉（芙罗拉升华构筑曾冷算 5.73 兆 / 热算 10.54 兆）。
 * 引擎必须在同一次求值内迭代到写回稳定，结果不得随调用次序漂移。
 */
function createFeedbackBuild() {
    return new CharBuild({
        char: new LeveledChar("妮弗尔夫人", 80),
        hpPercent: 1,
        resonanceGain: 0,
        skillLevel: 10,
        baseName: "月猎",
        melee: new LeveledWeapon(10299, 0, 80),
        ranged: new LeveledWeapon(20603, 5, 80),
        charMods: [new LeveledMod(51326, 10)],
        buffs: [
            new LeveledBuff({ 名称: "反馈A", 描述: "", attr: { 技能伤害: "0.1*技能威力" } }),
            new LeveledBuff({ 名称: "反馈B", 描述: "", attr: { 技能威力: "0.1*技能伤害" } }),
        ],
    })
}

describe("attr 表达式不动点收敛", () => {
    it("互反馈表达式首轮即收敛：冷算与续算精确一致", () => {
        const build = createFeedbackBuild()
        const first = build.calculateAttributes()
        const second = build.calculateAttributes()
        expect(first.技能威力).toBe(second.技能威力)
        expect(first.技能伤害).toBe(second.技能伤害)
    })

    it("跨实例不受求值次序影响：纯冷实例与续算值精确一致", () => {
        const warm = createFeedbackBuild()
        const converged = warm.calculateAttributes()
        const fresh = createFeedbackBuild()
        const cold = fresh.calculateAttributes()
        expect(cold.技能威力).toBe(converged.技能威力)
        expect(cold.技能伤害).toBe(converged.技能伤害)
    })

    it("calculate() 幂等：互反馈构筑冷算与续算伤害一致", () => {
        const build = createFeedbackBuild()
        const cold = build.calculate()
        const warm = build.calculate()
        expect(cold).toBe(warm)
    })
})

describe("芙罗拉升华构筑收敛回归（真实构筑）", () => {
    it("冷实例首算即收敛值 10540178173779.791", () => {
        const build = createFloraBuild()
        expect(build.calculate()).toBe(10540178173779.791)
    })

    it("calculate() 幂等且跨实例稳定", () => {
        const build = createFloraBuild()
        const cold = build.calculate()
        expect(build.calculate()).toBe(cold)
        expect(build.calculate()).toBe(cold)
        expect(createFloraBuild().calculate()).toBe(cold)
    })
})
