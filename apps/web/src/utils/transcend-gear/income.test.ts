import { readFileSync } from "node:fs"
import { afterEach, describe, expect, it, vi } from "vitest"
import { affixes, slots, type TranscendGearGroup, type TranscendGearItemConfig } from "@/data"
import { createDefaultCharSettings, normalizeCharSettings } from "@/data/charSettings"
import { type GearIncomeResult, isGearIncomeDataReady, requestGearIncomes, withGearItem } from "./income"
import { IncomeTestWorker, installIncomeTestHarness, resetIncomeTestHarness, stubGainContext } from "./income-test-harness"

/** 收益数据就绪 */
describe("收益数据就绪", () => {
    it("版本门限清空升华表时判定不可计算（hydration 仍为 true 也不能当 0 收益）", () => {
        expect(isGearIncomeDataReady([], [])).toBe(false)
        expect(isGearIncomeDataReady(affixes, [])).toBe(false)
        expect(isGearIncomeDataReady([], slots)).toBe(false)
        expect(isGearIncomeDataReady(affixes, slots)).toBe(true)
    })

    it("worker 把装配与求值全部下沉 income-core（主线程只做纯数据改写）", () => {
        const source = readFileSync(new URL("../calc-worker-entry.ts", import.meta.url), "utf8")
        expect(source).toContain("computeGearIncomes")
        expect(source).toContain("./transcend-gear/income-core")
    })
})

describe("withGearItem", () => {
    const item = (slotType: number): TranscendGearItemConfig => ({ kind: "normal", slotType, affixes: [] })
    const gear = (slotId: number, slotType: number) => ({ slotId, item: item(slotType) })

    it("替换指定槽位、按装备位排序、不修改原组、null 清空", () => {
        const original = [gear(3, 3), gear(1, 1)]
        const candidate = item(2)
        const next = withGearItem(original, 2, candidate)

        expect(next.map(entry => entry.slotId)).toEqual([1, 2, 3])
        expect((next.find(entry => entry.slotId === 2) as { item?: unknown } | undefined)?.item).toBe(candidate)
        expect(original.map(entry => entry.slotId)).toEqual([3, 1])

        const cleared = withGearItem(next, 2, null)
        expect(cleared.map(entry => entry.slotId)).toEqual([1, 3])
    })
})

/** 收益请求桩与真实求值共用的测试 harness（worker 单例跨测试靠静态开关分发） */
const StubWorker = IncomeTestWorker

describe("requestGearIncomes：worker 协议（纯数据载荷）", () => {
    const item = (slotType: number): TranscendGearItemConfig => ({ kind: "normal", slotType, affixes: [] })
    const gear = (slotId: number, slotType: number) => ({ slotId, item: item(slotType) })
    const candidate = { key: "c1", item: item(2) }

    afterEach(() => {
        vi.unstubAllGlobals()
        resetIncomeTestHarness()
    })

    it("载荷携带宿主设置 / charId / side 与基准装备组；候选 = 基准组替换槽位后排序", async () => {
        installIncomeTestHarness("stub")
        const baselineGear = [gear(3, 3), gear(1, 1)] as TranscendGearGroup
        const context = stubGainContext(1801)
        const result = await requestGearIncomes({
            baselineGear,
            side: "main",
            slotId: 2,
            candidates: [candidate],
            gainContext: context,
        })

        expect(result.baseline).toBe(100)
        expect(result.incomes).toEqual({ c1: 0 })
        expect(StubWorker.posts).toHaveLength(1)
        const posted = StubWorker.posts[0]
        expect(posted.charId).toBe(1801)
        expect(posted.settings).toEqual(JSON.parse(JSON.stringify(context.settings)))
        expect(posted.side).toBe("main")
        expect(posted.baselineGear).toEqual(JSON.parse(JSON.stringify(baselineGear)))
        const candidateGear = posted.candidates[0].gear
        expect(candidateGear.map(entry => entry.slotId)).toEqual([1, 2, 3])
        expect((candidateGear.find(entry => entry.slotId === 2) as { item?: unknown } | undefined)?.item).toEqual(
            JSON.parse(JSON.stringify(candidate.item))
        )
    })

    it("worker 差分原样透传；逐项失败合并进结果", async () => {
        installIncomeTestHarness("stub")
        StubWorker.deltas = { c1: 10 }
        StubWorker.failures = [{ key: "c2", error: "build-unavailable" }]
        const result = await requestGearIncomes({
            baselineGear: [],
            side: "main",
            slotId: 2,
            candidates: [candidate, { key: "c2", item: item(2) }],
            gainContext: stubGainContext(),
        })

        expect(result.incomes.c1).toBe(10)
        expect(result.failures).toEqual([{ key: "c2", error: "build-unavailable" }])
    })

    it("基准失败（error）明确 reject，不静默返回 0", async () => {
        installIncomeTestHarness("stub")
        StubWorker.error = "build-unavailable"
        await expect(
            requestGearIncomes({ baselineGear: [], side: "main", slotId: 2, candidates: [candidate], gainContext: stubGainContext() })
        ).rejects.toThrow("build-unavailable")
    })

    it("协战位请求：基准 / 候选只改写 owner side，worker 自行装配", async () => {
        installIncomeTestHarness("stub")
        await requestGearIncomes({
            baselineGear: [gear(9, 8)],
            side: "assist1",
            slotId: 10,
            candidates: [{ key: "c1", item: item(8) }],
            gainContext: stubGainContext(),
        })

        const posted = StubWorker.posts[0]
        expect(posted.side).toBe("assist1")
        expect(posted.candidates[0].gear.map(entry => entry.slotId)).toEqual([9, 10])
    })
})

describe("requestGearIncomes：真实求值端到端（wasm 不可用 → TS 回退）", () => {
    afterEach(() => {
        vi.unstubAllGlobals()
    })

    it("主控增益词条收益为正，基准与工厂主控伤害一致", async () => {
        installIncomeTestHarness("real")

        const settings = normalizeCharSettings({
            ...createDefaultCharSettings(),
            baseName: "月猎",
            charSkillLevel: [10, 10, 10],
            meleeWeapon: 10302,
            traceOffRoots: [1, 2, 3, 4, 5, 6, 7],
            targetFunction: "伤害",
            transcend: { ...createDefaultCharSettings().transcend, enabled: true },
        })
        const item: TranscendGearItemConfig = {
            kind: "normal",
            slotType: 3,
            equipBaseScore: 50,
            affixes: [{ affixId: 1001, rollLevel: 50, masterworkLevel: 0, ancient: false, finalMasterwork: false, source: "random" }],
        }
        const result: GearIncomeResult = await requestGearIncomes({
            baselineGear: [],
            side: "main",
            slotId: 3,
            candidates: [{ key: "c1", item }],
            gainContext: { key: "ctx", charId: 1502, settings },
        })

        expect(result.target).toBe("team")
        expect(result.failures).toEqual([])
        expect(result.incomes.c1).toBeGreaterThan(0)
        expect(result.baseline).toBeGreaterThan(0)
    })
})
