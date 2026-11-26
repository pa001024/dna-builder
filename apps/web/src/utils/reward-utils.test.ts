import { describe, expect, it } from "vitest"
import { findInRewardTree, getRewardDetails, type RewardItem } from "./reward-utils"

describe("getRewardDetails", () => {
    it("应该处理不存在的奖励ID", () => {
        const result = getRewardDetails(999999)
        expect(result).toBeNull()
    })

    it("应该正确处理Independent模式的奖励", () => {
        const result = getRewardDetails(1)
        expect(result).not.toBeNull()
        expect(result!.m).toBe("Independent")
        expect(result!.child).toBeDefined()
        expect(result!.child!.length).toBeGreaterThan(0)
    })

    it("应该正确处理Weight模式的奖励", () => {
        const result = getRewardDetails(2)
        expect(result).not.toBeNull()
        expect(result!.m).toBe("Weight")
        expect(result!.child).toBeDefined()
        expect(result!.child!.length).toBeGreaterThan(0)
    })

    it("应该正确处理Sequence模式的奖励", () => {
        const result = getRewardDetails(50)
        expect(result).not.toBeNull()
        expect(result!.m).toBe("Sequence")
        expect(result!.child).toBeDefined()
        expect(result!.child!.length).toBeGreaterThan(0)
        expect(result!.p).toBeGreaterThan(0)
    })

    it("应该正确计算Sequence模式的pp值（reward id 300167）", () => {
        const result = getRewardDetails(300167)
        expect(result).not.toBeNull()
        expect(result!.m).toBe("Sequence")
        expect(result!.totalP).toBe(12)

        if (result?.child) {
            expect(result.child[0].pp).toBeCloseTo(1 / 12, 6)
            expect(result.child[1].pp).toBeCloseTo(1 / 12, 6)
            expect(result.child[2].pp).toBeCloseTo(1 / 12, 6)
            expect(result.child[3].pp).toBeCloseTo(1 / 12, 6)
            expect(result.child[4].pp).toBeCloseTo(1 / 12, 6)
            expect(result.child[5].pp).toBeCloseTo(1 / 12, 6)
            expect(result.child[6].pp).toBeCloseTo(2 / 12, 6)
            expect(result.child[7].pp).toBeCloseTo(2 / 12, 6)
            expect(result.child[8].pp).toBeCloseTo(2 / 12, 6)

            if (result.child[0].child) {
                // 子奖励0的pp值应该是 (1/12) * (5/10)
                expect(result.child[0].child[0].pp).toBeCloseTo((1 / 12) * (5 / 10), 6)
                expect(result.child[0].child[1].pp).toBeCloseTo((1 / 12) * (5 / 10), 6)
            }
        }
    })

    it("应该正确计算复合模式的pp值（reward id 51537）", () => {
        const result = getRewardDetails(51537)
        expect(result).not.toBeNull()
        expect(result?.m).toBe("Independent")

        if (result?.child) {
            // Independent 模式: p=10000 -> 独立概率 100%
            expect(result.child[0].pp).toBeCloseTo(1, 6)
            // 51536 是 Weight 模式，child[0] 无权重 -> pp=0
            expect(result.child[0].child?.[0].pp).toBeCloseTo(0, 6)
            // 51536 是 Weight 模式，child[1] p=5000/10000 -> pp = 1 * 0.5 = 0.5
            expect(result.child[0].child?.[1].pp).toBeCloseTo(0.5, 6)
            // 51536 是 Weight 模式，child[2] p=5000/10000 -> pp = 1 * 0.5 = 0.5
            expect(result.child[0].child?.[2].pp).toBeCloseTo(0.5, 6)
        }
    })

    it("应该正确计算多层嵌套结构的pp值", () => {
        const result = getRewardDetails(51)
        expect(result).not.toBeNull()
        expect(result?.m).toBe("Sequence")

        if (result?.child) {
            const validatePP = (item: RewardItem): void => {
                if (item.pp !== undefined) {
                    expect(item.pp).toBeGreaterThanOrEqual(0)
                    expect(item.pp).toBeLessThanOrEqual(1)
                }

                if (item.child) {
                    const childPPSum = item.child.reduce((sum: number, child: RewardItem) => sum + (child.pp || 0), 0)
                    if (item.pp !== undefined) {
                        expect(childPPSum).toBeCloseTo(item.pp, 6)
                    }
                    item.child.forEach(child => validatePP(child))
                }
            }

            validatePP(result)
        }
    })

    it("应该正确处理包含子奖励的嵌套结构", () => {
        const result = getRewardDetails(3)
        expect(result).not.toBeNull()

        const validateStructure = (item: RewardItem | null): void => {
            if (!item) return

            expect(item.id).toBeDefined()
            expect(item.t).toBeDefined()
            expect(item.p).toBeGreaterThanOrEqual(0)

            if (item.child) {
                item.child.forEach(child => validateStructure(child))
            }
        }

        validateStructure(result)
    })

    it("应该正确找到设计稿掉落信息", () => {
        const dungeon = getRewardDetails(138012)
        expect(dungeon).not.toBeNull()

        const draftInfo = findInRewardTree(dungeon, 56162, "Draft")
        expect(draftInfo).not.toBeNull()
        expect(draftInfo?.pp).toBeCloseTo(0.1, 6)
        expect(draftInfo?.times).toBeCloseTo(10, 6)
    })

    it("应该正确计算归一化的pp值", () => {
        const result = getRewardDetails(50)
        expect(result).not.toBeNull()
        expect(result?.m).toBe("Sequence")

        if (result?.child) {
            const totalPP = result.child.reduce((sum: number, child: RewardItem) => sum + (child.pp || 0), 0)
            expect(totalPP).toBeCloseTo(1, 6)

            result.child.forEach(child => {
                expect(child.pp).toBeGreaterThan(0)
                expect(child.pp).toBeLessThanOrEqual(1)
            })
        }
    })

    it("应该正确处理parentProbability参数", () => {
        const result = getRewardDetails(1, new Set(), 0.5)
        expect(result).not.toBeNull()
        expect(result?.p).toBe(0.5)
    })

    it("应该保留Fixed奖励组的数量并展开子奖励", () => {
        const result = getRewardDetails(303116)
        expect(result).not.toBeNull()
        expect(result?.m).toBe("Fixed")
        expect(result?.child?.[0].t).toBe("Reward")
        expect(result?.child?.[0].c).toBe(2)
        expect(result?.child?.[0].m).toBe("Independent")
        expect(result?.child?.[0].child?.[0].t).toBe("IronTicket")
        expect(result?.child?.[0].child?.[0].p).toBe(100)
    })

    it("应该记录奖励组节点自身在父组内的权重与父组掉落模式", () => {
        const result = getRewardDetails(300171)
        expect(result).not.toBeNull()
        expect(result!.totalP).toBe(12)

        const firstGroup = result!.child![0]
        expect(firstGroup.t).toBe("Reward")
        expect(firstGroup.m).toBe("Sequence")
        expect(firstGroup.parentM).toBe("Sequence")
        expect(firstGroup.parentP).toBe(6)
        expect(firstGroup.pp).toBeCloseTo(6 / 12, 6)
        expect(firstGroup.times).toBeCloseTo(2, 6)
        expect(firstGroup.totalP).toBe(30)
    })

    it("父组非Sequence时仍应计算Sequence子组的总容量", () => {
        const result = getRewardDetails(50301)
        expect(result).not.toBeNull()
        expect(result!.m).toBe("Fixed")

        const sequenceGroup = result!.child!.find(child => child.t === "Reward" && child.m === "Sequence")
        expect(sequenceGroup).toBeDefined()
        expect(sequenceGroup!.parentM).toBe("Fixed")
        expect(sequenceGroup!.parentP).toBeUndefined()
        expect(sequenceGroup!.totalP).toBe(60)
        // Fixed 模式下子组 100% 发放，times = 1
        expect(sequenceGroup!.times).toBeCloseTo(1, 6)
    })

    it("应该正确处理Sequence模式的递归计算", () => {
        const result = getRewardDetails(50)
        expect(result).not.toBeNull()
        expect(result?.m).toBe("Sequence")

        if (result?.child && result.child.length > 0) {
            const expectedTotal = result.child.reduce((sum: number, child: RewardItem) => sum + child.p, 0)
            expect(result.totalP).toBeCloseTo(expectedTotal, 6)
        }
    })
})
