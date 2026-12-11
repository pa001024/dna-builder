import { readFile } from "node:fs/promises"
import { fileURLToPath } from "node:url"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { type CharSettings, createDefaultCharSettings, normalizeCharSettings } from "../charSettings"
import { charMap } from "../d"

/**
 * 溯源卡片收益的端到端回归（真实 wasm 引擎，不经 mock）：
 * 线上问题——目标函数只启用协战位时，主控的自身型根源不得产生收益；
 * 只有手写条目带 `队友: "all"` 的全队型根源（如卡米拉 7 溯）才能跨侧生效。
 *
 * 在 node 环境跑真实 wasm：`fetch` 打桩从磁盘读二进制，`self` 伪装 worker 全局。
 */

const WASM_PATH = fileURLToPath(new URL("../../../apps/web/public/wasm/dob_calc_core.wasm", import.meta.url))

const selfStub = {
    postMessage: vi.fn(),
    onmessage: undefined as ((event: { data: unknown }) => void) | undefined,
    location: { origin: "http://localhost" },
}

const KAMILA_ID = 3202
const LIBEKA_ID = charMap.get("丽蓓卡")!.id

/** 卡米拉主控 + 启用协战二丽蓓卡（默认目标函数 = 伤害，基线非零） */
function kamilaTeamSettings(patch: Partial<CharSettings> = {}): CharSettings {
    const settings = createDefaultCharSettings()
    settings.baseName = "猩红欢宴"
    settings.meleeWeapon = 10302
    settings.rangedWeapon = 20601
    settings.auraMod = 0
    settings.team2 = LIBEKA_ID
    settings.team2Weapon = 10302
    const normalized = normalizeCharSettings(settings)
    normalized.assist2 = { ...normalized.assist2, enabled: true }
    return { ...normalized, ...patch }
}

/** 发一次溯源收益请求并等 worker 回传结果 */
async function requestTraceIncome(settings: CharSettings, items: unknown[]) {
    selfStub.postMessage.mockClear()
    selfStub.onmessage?.({
        data: { id: 1, kind: "traceIncome", charId: KAMILA_ID, settings, items },
    })
    await vi.waitFor(() => expect(selfStub.postMessage).toHaveBeenCalled(), { timeout: 20000 })
    return selfStub.postMessage.mock.calls[0][0] as {
        incomes?: Record<string, number>
        failed?: string[]
        error?: string
        engine?: string
    }
}

beforeAll(async () => {
    // 会话加载 wasm 二进制走 fetch：node 环境没有静态服务器，打桩从磁盘读
    const originalFetch = globalThis.fetch
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url
        if (url.includes("dob_calc_core.wasm")) {
            const bytes = await readFile(WASM_PATH)
            return new Response(bytes, { status: 200, headers: { "Content-Type": "application/wasm" } })
        }
        return originalFetch(input, init)
    })
    ;(globalThis as { self?: unknown }).self = selfStub
    await import("../Calc.worker")
}, 30000)

describe("溯源卡片收益（真实 wasm）：自身型根源不跨侧泄漏", () => {
    it("只启用协战二时：主控自身型根源（2/4/6 溯）收益为 0，全队型（7 溯）为正", async () => {
        const settings = kamilaTeamSettings({ mainTargetEnabled: false })
        const response = await requestTraceIncome(settings, [
            { key: "main:2", side: "main", root: 2, active: true },
            { key: "main:4", side: "main", root: 4, active: true },
            { key: "main:6", side: "main", root: 6, active: true },
            { key: "main:7", side: "main", root: 7, active: true },
        ])
        expect(response.error).toBeUndefined()
        expect(response.engine).toBe("wasm")
        // 自身型：主控不参与合计且效果不跨侧，收益恒为 0（修复口径）
        expect(response.incomes?.["main:2"]).toBe(0)
        expect(response.incomes?.["main:4"]).toBe(0)
        expect(response.incomes?.["main:6"]).toBe(0)
        // 全队型（队友: all）：技能无视防御跨侧生效，收益为正
        expect(response.incomes?.["main:7"]).toBeGreaterThan(0)
    }, 30000)

    it("对照：主控参与合计时自身型根源收益为正（证明零收益不是求值失败）", async () => {
        const settings = kamilaTeamSettings()
        const response = await requestTraceIncome(settings, [{ key: "main:2", side: "main", root: 2, active: true }])
        expect(response.error).toBeUndefined()
        expect(response.incomes?.["main:2"]).toBeGreaterThan(0)
    }, 30000)

    it("协战自身根源照常生效：丽蓓卡 6 溯收益为正", async () => {
        const settings = kamilaTeamSettings({ mainTargetEnabled: false })
        const response = await requestTraceIncome(settings, [{ key: "assist2:6", side: "assist2", root: 6, active: true }])
        expect(response.error).toBeUndefined()
        expect(response.incomes?.["assist2:6"]).toBeGreaterThan(0)
    }, 30000)
})
