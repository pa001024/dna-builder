import { readFileSync } from "node:fs"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { affixes, charMap } from "@/data"
import { type AffixIncomeComputeRequest, evaluateAffixPlanWasm, prepareAffixIncomePlan } from "./affix-income-core"
import { evaluateAffixPlanTs } from "./affix-income-oracle"
import { type AffixRankFormSelection, getAffixRankForm } from "./affix-income-rank"
import { createIncomeTeamSettings, skillName } from "./income-test-harness"

/**
 * 词缀 BUFF 载荷收益的 wasm / TS parity：
 * fetch-stub 直喂仓库内 wasm 字节，同一请求分别走 `dobcc_income`（团队合计 buff_add）
 * 与 TS 回退，基准合计与逐词缀收益必须逐值一致。
 */

/** 勾选形态夹具（太古 / 终锻隐含满级精锻） */
const FORMS = {
    base: { masterwork: false, ancient: false, finalMasterwork: false },
    masterwork: { masterwork: true, ancient: false, finalMasterwork: false },
    ancient: { masterwork: true, ancient: true, finalMasterwork: false },
    final: { masterwork: true, ancient: false, finalMasterwork: true },
    all: { masterwork: true, ancient: true, finalMasterwork: true },
} satisfies Record<string, AffixRankFormSelection>

type FormKey = keyof typeof FORMS

const WASM_URL = new URL("../../../public/wasm/dob_calc_core.wasm", import.meta.url)

const MAIN_ID = charMap.get("妮弗尔夫人")!.id
const ASSIST1_ID = charMap.get("莉兹贝尔")!.id
const ASSIST2_ID = charMap.get("刻舟")!.id

/** 相对误差断言（与 income parity 同口径） */
function expectClose(wasmValue: number, tsValue: number, label: string) {
    const tolerance = Math.max(Math.abs(tsValue) * 1e-9, 1e-9)
    expect(Math.abs(wasmValue - tsValue), `${label}: wasm ${wasmValue} vs TS ${tsValue}`).toBeLessThanOrEqual(tolerance)
}

/**
 * 同一请求分别走 wasm 与 TS 回退。
 * @param request 词缀收益请求
 * @returns 两条路径的计划与结果
 */
async function wasmAndTs(request: AffixIncomeComputeRequest) {
    const plan = prepareAffixIncomePlan(request)
    const ts = evaluateAffixPlanTs(plan, request)
    const wasm = await evaluateAffixPlanWasm(plan, request)
    return { plan, wasm, ts }
}

/** 取词缀某勾选形态的请求条目 */
function itemOf(affixId: number, formKey: FormKey, key = `${formKey}:${affixId}`) {
    const affix = affixes.find(entry => entry.id === affixId)
    if (!affix) throw new Error(`affix ${affixId} missing`)
    return { key, form: getAffixRankForm(affix, FORMS[formKey]) }
}

beforeAll(() => {
    const bytes = readFileSync(WASM_URL)
    const originalFetch = globalThis.fetch?.bind(globalThis)
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes("/wasm/dob_calc_core.wasm")) return new Response(bytes, { status: 200 })
        if (originalFetch) return originalFetch(input, init)
        throw new Error(`unexpected fetch: ${url}`)
    })
})

describe("词缀 BUFF 载荷收益 wasm parity", () => {
    it("主控五种勾选形态：基准与收益逐值一致", async () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        const forms: FormKey[] = ["base", "masterwork", "ancient", "final", "all"]
        const { wasm, ts } = await wasmAndTs({
            charId: MAIN_ID,
            settings,
            side: "main",
            items: forms.map(form => itemOf(1001, form)),
        })
        expect(ts.error).toBeUndefined()
        expect(wasm.error).toBeUndefined()
        expect(wasm.failures).toEqual([])
        expectClose(wasm.baseline!, ts.baseline!, "baseline")
        for (const form of forms) {
            expectClose(wasm.incomes![`${form}:1001`], ts.incomes![`${form}:1001`], form)
        }
        expect(ts.incomes!["all:1001"]).toBeGreaterThan(ts.incomes!["ancient:1001"])
    }, 120_000)

    it("协战持有侧：BUFF 只叠加到协战一，基准与收益逐值一致", async () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        const { wasm, ts } = await wasmAndTs({
            charId: MAIN_ID,
            settings,
            side: "assist1",
            // 协战专属池（211）词缀：技能威力 / 护盾
            items: [itemOf(1506, "masterwork"), itemOf(1503, "base")],
        })
        expect(wasm.error).toBeUndefined()
        expect(wasm.failures).toEqual([])
        expectClose(wasm.baseline!, ts.baseline!, "assist baseline")
        expectClose(wasm.incomes!["masterwork:1506"], ts.incomes!["masterwork:1506"], "assist skill power")
        expectClose(wasm.incomes!["base:1503"], ts.incomes!["base:1503"], "assist shield")
    }, 120_000)

    it("增伤 / 穿透 / 追伤 / 减伤 / 武器作用域词缀：逐值一致", async () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        // 覆盖常规增伤池、独立乘区、元素追伤、减伤取反、武器作用域与展示属性
        const ids = [1023, 1031, 1030, 1025, 1061, 1042, 1013, 1059]
        const { wasm, ts } = await wasmAndTs({
            charId: MAIN_ID,
            settings,
            side: "main",
            items: ids.map(id => itemOf(id, "masterwork")),
        })
        expect(wasm.error).toBeUndefined()
        expect(wasm.failures).toEqual([])
        for (const id of ids) {
            expectClose(wasm.incomes![`masterwork:${id}`], ts.incomes![`masterwork:${id}`], `affix ${id}`)
        }
    }, 120_000)

    it("技能等级三键词缀：重建技能等级后 wasm / TS 逐值一致且 E 技能收益为正", async () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        // 1038 / 1039 / 1040 = 战技 / 终结技 / 被动技能等级（Plan 3，base = 满档 5）
        const ids = [1038, 1039, 1040]
        const { wasm, ts } = await wasmAndTs({
            charId: MAIN_ID,
            settings,
            side: "main",
            items: [...ids.map(id => itemOf(id, "base")), itemOf(1038, "all")],
        })
        expect(wasm.error).toBeUndefined()
        expect(ts.error).toBeUndefined()
        expect(wasm.failures).toEqual([])
        expect(ts.failures).toEqual([])
        for (const id of ids) {
            expectClose(wasm.incomes![`base:${id}`], ts.incomes![`base:${id}`], `skill level ${id}`)
        }
        expectClose(wasm.incomes!["all:1038"], ts.incomes!["all:1038"], "skill level ancient+final")
        expect(ts.incomes!["base:1038"]).toBeGreaterThan(0)
        expect(ts.incomes!["all:1038"]).toBeGreaterThan(ts.incomes!["base:1038"])
    }, 120_000)

    it("Q 技能等级词缀在 Q 技能构筑下收益为正（wasm / TS 一致）", async () => {
        const qMainId = charMap.get("法露茜")!.id
        const settings = createIncomeTeamSettings(qMainId, ASSIST1_ID, ASSIST2_ID)
        settings.baseName = skillName(qMainId, 1)
        const { wasm, ts } = await wasmAndTs({
            charId: qMainId,
            settings,
            side: "main",
            items: [itemOf(1039, "base")],
        })
        expect(wasm.error).toBeUndefined()
        expect(ts.error).toBeUndefined()
        expect(wasm.failures).toEqual([])
        expect(ts.failures).toEqual([])
        expectClose(wasm.incomes!["base:1039"], ts.incomes!["base:1039"], "Q skill level")
        expect(ts.incomes!["base:1039"]).toBeGreaterThan(0)
    }, 120_000)

    it("元素专属词缀按持有侧元素过滤：两条路径失败集一致", async () => {
        const fireAffix = affixes.find(
            affix => (affix.plan === 2 || affix.plan === 3) && affix.addAttrs?.some(attr => attr.attr === "火属性攻击")
        )
        if (!fireAffix) throw new Error("缺少火属性攻击词缀")
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        const request: AffixIncomeComputeRequest = {
            charId: MAIN_ID,
            settings,
            side: "main",
            items: [
                { key: "element", form: getAffixRankForm(fireAffix, FORMS.base) },
                ...(fireAffix.id === 1001 ? [] : [itemOf(1001, "base")]),
            ],
        }
        const { wasm, ts } = await wasmAndTs(request)
        expect(wasm.error).toBeUndefined()
        const tsFailed = new Set(ts.failures?.map(failure => failure.key))
        const wasmFailed = new Set(wasm.failures?.map(failure => failure.key))
        expect(wasmFailed).toEqual(tsFailed)
        for (const key of Object.keys(ts.incomes ?? {})) {
            expectClose(wasm.incomes![key], ts.incomes![key], key)
        }
    }, 120_000)
})
