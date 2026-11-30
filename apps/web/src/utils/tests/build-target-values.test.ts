import { readFileSync } from "node:fs"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { type CharSettings, charMap, createDefaultCharSettings, normalizeCharSettings } from "@/data"
import { createCharBuildFromSettings } from "@/data/CharBuildHelper"
import { createWorkerSnapshot } from "@/data/CharBuildSnapshot"
import { computeCharTeamSnapshot } from "@/utils/char-team"

/**
 * 构筑列表目标值（worker `targetValues`）与目标函数卡合计的一致性测试：
 * fetch-stub 喂仓库内的真实 wasm 字节，worker 内实例化真实 wasm 会话；
 * 同一份配置下 worker 求出的目标值必须等于主线程目标函数卡的「合计」
 * （主控 + 启用协战逐侧求和），覆盖修复前「列表只算主控」的偏差。
 */

const WASM_URL = new URL("../../../public/wasm/dob_calc_core.wasm", import.meta.url)

const MAIN_ID = 1101
const ASSIST1_ID = 1102
const ASSIST2_ID = 1103
const ASSIST1_WEAPON = 10206
const ASSIST2_WEAPON = 20102

const selfStub = {
    postMessage: vi.fn(),
    onmessage: undefined as ((event: { data: unknown }) => void) | undefined,
}

beforeAll(async () => {
    const bytes = readFileSync(WASM_URL)
    const originalFetch = globalThis.fetch?.bind(globalThis)
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes("/wasm/dob_calc_core.wasm")) return new Response(bytes, { status: 200 })
        if (originalFetch) return originalFetch(input, init)
        throw new Error(`unexpected fetch: ${url}`)
    })
    ;(globalThis as { self?: unknown }).self = selfStub
    await import("@/data/Calc.worker")
})

/**
 * 发一次目标值请求并等 worker 回传结果。
 * @param builds 目标值条目
 * @returns worker 回传的结果消息
 */
async function requestTargetValues(builds: unknown[]) {
    selfStub.postMessage.mockClear()
    selfStub.onmessage?.({ data: { id: 8, kind: "targetValues", builds } })
    await vi.waitFor(() => expect(selfStub.postMessage).toHaveBeenCalled())
    return selfStub.postMessage.mock.calls[0][0] as { values: Record<string, number>; failed?: string[]; engine: string; error?: string }
}

/** 基础配置：主控 1101 + 两条启用协战（关闭溯源，锁定既有数值锚点） */
function createTeamSettings(): CharSettings {
    const settings = createDefaultCharSettings()
    settings.baseName = charMap.get(MAIN_ID)!.技能[0].名称!
    settings.charSkillLevel = [10, 10, 10]
    settings.traceOffRoots = [1, 2, 3, 4, 5, 6, 7]
    settings.meleeWeapon = 10206
    settings.rangedWeapon = 20102
    settings.targetFunction = "伤害"
    for (const [side, charId, weapon] of [
        ["assist1", ASSIST1_ID, ASSIST1_WEAPON],
        ["assist2", ASSIST2_ID, ASSIST2_WEAPON],
    ] as const) {
        const teamKey = side === "assist1" ? "team1" : "team2"
        const weaponKey = side === "assist1" ? "team1Weapon" : "team2Weapon"
        settings[teamKey] = charId
        settings[weaponKey] = weapon
        settings[side] = {
            ...settings[side],
            charLevel: 80,
            charSkillLevel: [10, 10, 10],
            traceOffRoots: [1, 2, 3, 4, 5, 6, 7],
            baseName: charMap.get(charId)!.技能[0].名称!,
            targetFunction: "伤害",
            enabled: true,
        }
    }
    return normalizeCharSettings(settings)
}

/** 目标函数卡的合计（编辑页口径）：主控用工厂构筑，协战按 assistN 重建 */
function cardTotalOf(settings: CharSettings): number {
    const snapshot = computeCharTeamSnapshot({
        settings,
        charId: MAIN_ID,
        mainBuild: createCharBuildFromSettings(MAIN_ID, settings),
    })
    expect(snapshot.total).not.toBeNull()
    return snapshot.total!
}

/** 列表概要的 worker 条目（与 useBuildSummaries 组装同形：快照 + 快照内嵌配置） */
function targetValueItem(settings: CharSettings, charId = MAIN_ID) {
    return {
        key: "b1",
        build: createWorkerSnapshot(createCharBuildFromSettings(charId, settings)),
    }
}

describe("构筑列表目标值与目标函数卡同口径", () => {
    it("三侧启用：worker 目标值等于目标卡合计（主控 + 两条协战之和）", async () => {
        const settings = createTeamSettings()
        const cardTotal = cardTotalOf(settings)
        const response = await requestTargetValues([targetValueItem(settings)])
        expect(response.error).toBeUndefined()
        expect(response.engine).toBe("wasm")
        expect(response.failed).toBeUndefined()
        expect(response.values.b1).toBeCloseTo(cardTotal, 6)
        // 三侧确实都在贡献：合计必须大于主控单独伤害
        const mainOnly = createCharBuildFromSettings(MAIN_ID, settings).calculate()
        expect(cardTotal).toBeGreaterThan(mainOnly)
    }, 120_000)

    it("禁用一条协战：合计不含该侧", async () => {
        const settings = createTeamSettings()
        settings.assist1 = { ...settings.assist1, enabled: false }
        const cardTotal = cardTotalOf(settings)
        const response = await requestTargetValues([targetValueItem(settings)])
        expect(response.values.b1).toBeCloseTo(cardTotal, 6)
    }, 120_000)

    it("主控禁用：合计只剩协战段", async () => {
        const settings = createTeamSettings()
        settings.mainTargetEnabled = false
        const cardTotal = cardTotalOf(settings)
        const response = await requestTargetValues([targetValueItem(settings)])
        expect(response.values.b1).toBeCloseTo(cardTotal, 6)
    }, 120_000)

    it("全部侧禁用：目标卡合计不可用，worker 条目标记失败", async () => {
        const settings = createTeamSettings()
        settings.mainTargetEnabled = false
        settings.assist1 = { ...settings.assist1, enabled: false }
        settings.assist2 = { ...settings.assist2, enabled: false }
        const snapshot = computeCharTeamSnapshot({ settings, charId: MAIN_ID, mainBuild: createCharBuildFromSettings(MAIN_ID, settings) })
        expect(snapshot.total).toBeNull()
        const response = await requestTargetValues([targetValueItem(settings)])
        expect(response.values.b1).toBeUndefined()
        expect(response.failed).toContain("b1")
    }, 120_000)

    it("线上真实构筑（卡嘉主控构筑1.8，双协战 + 自定义表达式）：worker 与目标卡合计逐值一致", async () => {
        // 卡嘉主控构筑1.8（id mwUJn2DzC1，charId 3203）：主控「综合DPS」+ 菲娜 / 卡嘉两条启用协战，
        // 修复前列表卡只显示主控 36.952E、编辑页合计 46.239E 的不一致样本
        const raw = JSON.parse(readFileSync(new URL("./fixtures/kajia-build-settings.json", import.meta.url), "utf8"))
        const charId = 3203
        const settings = normalizeCharSettings(raw)
        const snapshot = computeCharTeamSnapshot({
            settings,
            charId,
            mainBuild: createCharBuildFromSettings(charId, settings),
        })
        // 两条协战确实参与合计（样本有效性锚点：任一缺失时这个回归失去意义）
        expect(snapshot.sideStates.assist1.state).toBe("ok")
        expect(snapshot.sideStates.assist2.state).toBe("ok")
        expect(snapshot.assist2?.damage).toBeGreaterThan(0)
        expect(snapshot.total).toBeGreaterThan(snapshot.main?.damage ?? 0)

        const response = await requestTargetValues([targetValueItem(settings, charId)])
        expect(response.error).toBeUndefined()
        expect(response.failed).toBeUndefined()
        expect(response.values.b1).toBeCloseTo(snapshot.total!, 6)
    }, 120_000)
})
