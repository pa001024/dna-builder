import { readFileSync } from "node:fs"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { charMap, type TranscendGearItemConfig } from "@/data"
import { computeGearIncomes, evaluatePlanWasm, type GearIncomeComputeRequest, prepareIncomePlan } from "./income-core"
import { evaluatePlanTs } from "./income-oracle"
import { createIncomeTeamSettings, normalItem, setGear, uniqueItemOf } from "./income-test-harness"

/**
 * wasm 引擎 parity：fetch-stub 直接喂仓库内的 `dob_calc_core.wasm` 字节，
 * `runWasmIncome` 在 vitest 进程内实例化真实 wasm 会话；
 * 收益基准 / 候选差分必须与 TS 回退路径（`evaluatePlanTs`）逐值一致。
 * 会话是模块级缓存：本文件全程保持 fetch 桩，不与其他文件混用。
 */

const WASM_URL = new URL("../../../public/wasm/dob_calc_core.wasm", import.meta.url)

const MAIN_ID = charMap.get("妮弗尔夫人")!.id
const ASSIST1_ID = charMap.get("莉兹贝尔")!.id
const ASSIST2_ID = charMap.get("刻舟")!.id

/** 相对误差断言（与 wasm-artifact 测试同口径） */
function expectClose(wasmValue: number, tsValue: number, label: string) {
    const tolerance = Math.max(Math.abs(tsValue) * 1e-9, 1e-9)
    expect(Math.abs(wasmValue - tsValue), `${label}: wasm ${wasmValue} vs TS ${tsValue}`).toBeLessThanOrEqual(tolerance)
}

/**
 * 同一请求分别走 wasm 引擎与 TS 回退求值。
 * @param request 收益计算请求
 * @returns 两条路径的结果
 */
async function wasmAndTs(request: GearIncomeComputeRequest) {
    const plan = prepareIncomePlan(request)
    const ts = evaluatePlanTs(plan, request.charId, request.inv)
    const wasm = await evaluatePlanWasm(plan, request.charId)
    return { wasm, ts }
}

beforeAll(() => {
    const bytes = readFileSync(WASM_URL)
    // 所有 /wasm 请求都由桩喂字节；getSession 只取一次
    const originalFetch = globalThis.fetch?.bind(globalThis)
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes("/wasm/dob_calc_core.wasm")) return new Response(bytes, { status: 200 })
        if (originalFetch) return originalFetch(input, init)
        throw new Error(`unexpected fetch: ${url}`)
    })
})

describe("wasm 收益引擎 parity", () => {
    it("三侧启用空装备组：基准合计与 TS 一致", async () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        const { wasm, ts } = await wasmAndTs({ charId: MAIN_ID, settings, side: "main", baselineGear: [], candidates: [] })

        expect(ts.error).toBeUndefined()
        expect(wasm.error).toBeUndefined()
        expectClose(wasm.baseline!, ts.baseline!, "baseline")
    }, 120_000)

    it("主控增益词条候选：差分与 TS 一致", async () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        const item = normalItem(3, 1001)
        const { wasm, ts } = await wasmAndTs({
            charId: MAIN_ID,
            settings,
            side: "main",
            baselineGear: [],
            candidates: [{ key: "c1", gear: [{ slotId: 3, item }] }],
        })

        expect(wasm.failures).toEqual([])
        expectClose(wasm.incomes!.c1, ts.incomes!.c1, "c1 delta")
    }, 120_000)

    it("协战位装备候选：差分与 TS 一致", async () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        const item = normalItem(8, 1506)
        const { wasm, ts } = await wasmAndTs({
            charId: MAIN_ID,
            settings,
            side: "assist1",
            baselineGear: [],
            candidates: [{ key: "c1", gear: [{ slotId: 9, item }] }],
        })

        expectClose(wasm.incomes!.c1, ts.incomes!.c1, "assist c1 delta")
    }, 120_000)

    it("2015 队友词条（跨侧注入）：基准与候选差分与 TS 一致", async () => {
        const item = uniqueItemOf(2015)
        const gear = [{ slotId: 9, item }]
        const settings = setGear(createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID), { assist1Gear: gear })
        const { wasm, ts } = await wasmAndTs({
            charId: MAIN_ID,
            settings,
            side: "assist1",
            baselineGear: gear,
            candidates: [{ key: "removed", gear: [{ slotId: 9, item: { ...item, uniqueAffix: undefined } as TranscendGearItemConfig }] }],
        })

        expectClose(wasm.baseline!, ts.baseline!, "2015 baseline")
        expectClose(wasm.incomes!.removed, ts.incomes!.removed, "2015 removed delta")
        // 去掉词条后团队合计下降（跨侧收益真实存在，不是两边都算错）
        expect(wasm.incomes!.removed).toBeLessThan(0)
    }, 120_000)

    it("owner-scoped suppress 候选：组件抑制差分与 TS 一致", async () => {
        const item = uniqueItemOf(2015)
        const gear = [{ slotId: 9, item }]
        const settings = setGear(createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID), { assist1Gear: gear })
        const { wasm, ts } = await wasmAndTs({
            charId: MAIN_ID,
            settings,
            side: "assist1",
            baselineGear: gear,
            candidates: [{ key: "suppressed", gear, suppress: { affixId: 2015, attrs: ["昂扬"], ownerSide: "assist1", slotId: 9 } }],
        })

        expectClose(wasm.incomes!.suppressed, ts.incomes!.suppressed, "suppress delta")
        expect(wasm.incomes!.suppressed).toBeLessThan(0)
    }, 120_000)

    it("协战目标表达式 x2：本侧表达式进合计，与 TS 一致", async () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        settings.assist1 = { ...settings.assist1, targetFunction: "伤害 * 2" }
        const { wasm, ts } = await wasmAndTs({ charId: MAIN_ID, settings, side: "main", baselineGear: [], candidates: [] })

        expectClose(wasm.baseline!, ts.baseline!, "x2 baseline")
    }, 120_000)

    it("无启用侧回退 owner：基准与 TS 一致", async () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        settings.mainTargetEnabled = false
        settings.team1 = "-"
        settings.team2 = "-"
        settings.assist1.enabled = false
        settings.assist2.enabled = false
        const { wasm, ts } = await wasmAndTs({ charId: MAIN_ID, settings, side: "main", baselineGear: [], candidates: [] })

        expectClose(wasm.baseline!, ts.baseline!, "owner baseline")
    }, 120_000)

    it("失败语义 parity：协战无武器 / 表达式非法，两引擎都明确报错", async () => {
        const noWeapon = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        noWeapon.team1Weapon = "-"
        const brokenExpr = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        brokenExpr.assist1 = { ...brokenExpr.assist1, targetFunction: "1 +" }

        for (const [label, settings] of [
            ["协战无武器", noWeapon],
            ["表达式非法", brokenExpr],
        ] as const) {
            const { wasm, ts } = await wasmAndTs({ charId: MAIN_ID, settings, side: "main", baselineGear: [], candidates: [] })
            expect(ts.error, `${label} TS error`).toBeTruthy()
            expect(wasm.error, `${label} wasm error`).toBeTruthy()
            expect(wasm.baseline, `${label} wasm baseline`).toBeUndefined()
        }
    }, 120_000)

    it("computeGearIncomes 在 wasm 可用时走 wasm 引擎（数值与 evaluatePlanWasm 一致）", async () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        const result = await computeGearIncomes({
            charId: MAIN_ID,
            settings,
            side: "main",
            baselineGear: [],
            candidates: [{ key: "c1", gear: [{ slotId: 3, item: normalItem(3, 1001) }] }],
        })
        const plan = prepareIncomePlan({
            charId: MAIN_ID,
            settings,
            side: "main",
            baselineGear: [],
            candidates: [{ key: "c1", gear: [{ slotId: 3, item: normalItem(3, 1001) }] }],
        })
        const wasmOnly = await evaluatePlanWasm(plan, MAIN_ID)

        expect(result.target).toBe("team")
        expectClose(result.baseline!, wasmOnly.baseline!, "compute baseline")
        expectClose(result.incomes!.c1, wasmOnly.incomes!.c1, "compute c1")
    }, 120_000)
})
