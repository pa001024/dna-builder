import { beforeAll, describe, expect, it, vi } from "vitest"

/** 收益请求里传给 wasm 的条目形状（只断言与映射相关的字段） */
interface WasmIncomeCall {
    items: {
        key: string
        kind: string
        owner?: string
        id?: number
        level?: number
        name?: string
        coverage?: number
        charId?: number
        settings?: unknown
    }[]
}

const state = vi.hoisted(() => ({
    calls: [] as WasmIncomeCall[],
    throwWasm: false,
    /** 逐 key 的 mock 求值结果；未命中按缺省值，false 表示该 key 入 errors（装配失败） */
    incomeValues: null as Record<string, number | false> | null,
}))

// wasm 不可用时的用例在别处覆盖；这里只验证 worker 把候选项翻译成哪类 wasm 条目
vi.mock("../CalcWasm", async importOriginal => {
    const actual = await importOriginal<typeof import("../CalcWasm")>()
    return {
        runWasmIncome: vi.fn(async (input: WasmIncomeCall) => {
            if (state.throwWasm) throw new actual.WasmUnavailableError()
            state.calls.push(input)
            const values: Record<string, number> = {}
            const errors: Record<string, string> = {}
            for (const item of input.items) {
                const value = state.incomeValues?.[item.key]
                if (value === false) {
                    errors[item.key] = "mock 装配失败"
                    values[item.key] = 0
                } else {
                    values[item.key] = typeof value === "number" ? value : 0.5
                }
            }
            return {
                value: { base: 100, values, errors },
                elapsedMs: 1,
            }
        }),
        runWasmEvaluate: vi.fn(),
        runWasmPanels: vi.fn(),
        runWasmAutobuild: vi.fn(),
        takeWasmSessionSetupMs: () => undefined,
        // 夹具均为本地特效（非 useGlobal）：真实函数本就不改写配置，直通即可
        applyInventoryEffectLevels: (settings: unknown) => settings,
        WasmUnavailableError: actual.WasmUnavailableError,
    }
})

import { createCharBuildFromSettings } from "../CharBuildHelper"
import { createWorkerSnapshot } from "../CharBuildSnapshot"
import { type CharSettings, createDefaultCharSettings, normalizeCharSettings } from "../charSettings"
import { charMap, modEffectMap } from "../d"
import { buffData } from "../index"

import { liseFireBuildCharId, liseFireBuildSettings } from "./fixtures/liseFireBuild"

const selfStub = {
    postMessage: vi.fn(),
    onmessage: undefined as ((event: { data: unknown }) => void) | undefined,
}

beforeAll(async () => {
    ;(globalThis as { self?: unknown }).self = selfStub
    await import("../Calc.worker")
})

/**
 * 发一次收益请求并等 worker 回传结果。
 * @param buffs 候选 BUFF 条目
 * @returns worker 回传的结果消息
 */
async function requestIncome(buffs: unknown[]) {
    selfStub.postMessage.mockClear()
    state.calls.length = 0
    const build = createCharBuildFromSettings(liseFireBuildCharId, liseFireBuildSettings)
    selfStub.onmessage?.({
        data: {
            id: 7,
            kind: "income",
            charId: liseFireBuildCharId,
            settings: liseFireBuildSettings,
            build: createWorkerSnapshot(build),
            buffs,
        },
    })
    await vi.waitFor(() => expect(selfStub.postMessage).toHaveBeenCalled())
    return selfStub.postMessage.mock.calls[0][0] as { incomes: Record<string, number>; engine: string }
}

/**
 * 发一次目标值请求并等 worker 回传结果。
 * @param builds 目标值条目
 * @returns worker 回传的结果消息
 */
async function requestTargetValues(builds: unknown[]) {
    selfStub.postMessage.mockClear()
    state.calls.length = 0
    selfStub.onmessage?.({ data: { id: 8, kind: "targetValues", builds } })
    await vi.waitFor(() => expect(selfStub.postMessage).toHaveBeenCalled())
    return selfStub.postMessage.mock.calls[0][0] as { values: Record<string, number>; engine: string }
}

const LISE_ID = charMap.get("黎瑟")!.id

/**
 * 发一次溯源收益请求并等 worker 回传结果。
 * @param settings 主控配置
 * @param items 根源卡片条目
 * @param charId 主控角色 id（缺省黎瑟）
 * @returns worker 回传的结果消息
 */
async function requestTraceIncome(settings: CharSettings, items: unknown[], charId = LISE_ID) {
    selfStub.postMessage.mockClear()
    state.calls.length = 0
    selfStub.onmessage?.({
        data: { id: 9, kind: "traceIncome", charId, settings, items },
    })
    await vi.waitFor(() => expect(selfStub.postMessage).toHaveBeenCalled())
    return selfStub.postMessage.mock.calls[0][0] as { incomes: Record<string, number>; engine: string; failed?: string[] }
}

/**
 * 发送原始溯源收益载荷（绕过类型校验，验证错误路径）。
 * @param payload 请求体
 * @returns worker 回传的结果消息
 */
async function sendRawTraceIncome(payload: Record<string, unknown>) {
    selfStub.postMessage.mockClear()
    state.calls.length = 0
    selfStub.onmessage?.({ data: { id: 10, kind: "traceIncome", ...payload } })
    await vi.waitFor(() => expect(selfStub.postMessage).toHaveBeenCalled())
    return selfStub.postMessage.mock.calls[0][0] as {
        incomes?: Record<string, number>
        error?: string
        engine?: string
        failed?: string[]
    }
}

describe("Calc.worker 溯源收益请求", () => {
    /** 主控黎瑟 + 启用协战二丽蓓卡：丽蓓卡带武器，可装配 */
    function teamSettings(patch: Partial<CharSettings> = {}) {
        const libeka = charMap.get("丽蓓卡")!
        const settings = {
            ...createDefaultCharSettings(),
            meleeWeapon: 10302,
            rangedWeapon: 20601,
            auraMod: 0,
            baseName: charMap.get("黎瑟")!.技能[1].名称,
            team2: libeka.id,
            team2Weapon: 10302,
        } as CharSettings
        const normalized = normalizeCharSettings(settings)
        normalized.assist2 = { ...normalized.assist2, enabled: true }
        return { ...normalized, ...patch } as CharSettings
    }

    it("参与侧展开：仅主控参与时基线只展开 main；卡片翻转按全部参与侧展开求值", async () => {
        // 黎瑟主控、未启用协战：参与侧只有 main
        const solo = normalizeCharSettings({
            ...createDefaultCharSettings(),
            meleeWeapon: 10302,
            rangedWeapon: 20601,
            auraMod: 0,
            baseName: charMap.get("黎瑟")!.技能[1].名称,
        })
        const response = await requestTraceIncome(solo, [
            { key: "main:3", side: "main", root: 3, active: true },
            { key: "main:5", side: "main", root: 5, active: true },
        ])
        expect(response.engine).toBe("wasm")
        const keys = state.calls[0].items.map(item => item.key)
        // 基线一条（#base:main），两卡片各一条翻转（同一翻转 settings 按侧展开）
        expect(keys).toEqual(["#base:main", "main:3#main", "main:5#main"])
        // 翻转条目的 settings 与基线不同（traceOffRoots 已翻转）
        const baseItem = state.calls[0].items[0]
        const flipped = state.calls[0].items[1]
        expect(flipped.settings).not.toBe(baseItem.settings)
    })

    it("只启用协战二时主控自身根源收益为 0：主控不参与合计，基线只展开 assist2", async () => {
        // 复现线上问题：目标函数只勾协战二，主控的自身型根源不得有收益
        const settings = teamSettings({ mainTargetEnabled: false })
        const response = await requestTraceIncome(settings, [
            { key: "main:3", side: "main", root: 3, active: true },
            { key: "assist2:6", side: "assist2", root: 6, active: true },
        ])
        expect(response.engine).toBe("wasm")
        const keys = state.calls[0].items.map(item => item.key)
        expect(keys).toContain("#base:assist2")
        expect(keys).not.toContain("#base:main")
        // 主控卡片翻转同样只按 assist2 展开（跨侧效果正确建模的唯一途径）
        expect(keys).toContain("main:3#assist2")
        // mock 值恒定 → 主控卡片翻转不改变合计，收益为 0
        expect(response.incomes["main:3"]).toBe(0)
    })

    it("收益换算：激活卡求关闭损失 base/flipped-1，关闭卡求打开收益 flipped/base-1", async () => {
        state.incomeValues = {
            "#base:main": 200,
            "main:1#main": 100, // 激活卡：关闭后 200 → 100，收益 200/100-1 = 1
            "main:2#main": 400, // 关闭卡：打开后 200 → 400，收益 400/200-1 = 1
        }
        try {
            const solo = normalizeCharSettings({
                ...createDefaultCharSettings(),
                meleeWeapon: 10302,
                rangedWeapon: 20601,
                auraMod: 0,
                baseName: charMap.get("黎瑟")!.技能[1].名称,
            })
            const response = await requestTraceIncome(solo, [
                { key: "main:1", side: "main", root: 1, active: true },
                { key: "main:2", side: "main", root: 2, active: false },
            ])
            expect(response.incomes["main:1"]).toBeCloseTo(1, 9)
            expect(response.incomes["main:2"]).toBeCloseTo(1, 9)
        } finally {
            state.incomeValues = null
        }
    })

    it("翻转无变化时收益为 0（激活卡已被关闭 / 关闭卡本就激活）", async () => {
        state.incomeValues = { "#base:main": 100, "main:1#main": 100 }
        try {
            const solo = normalizeCharSettings({
                ...createDefaultCharSettings(),
                meleeWeapon: 10302,
                rangedWeapon: 20601,
                auraMod: 0,
                baseName: charMap.get("黎瑟")!.技能[1].名称,
            })
            const response = await requestTraceIncome(solo, [{ key: "main:1", side: "main", root: 1, active: true }])
            expect(response.incomes["main:1"]).toBe(0)
        } finally {
            state.incomeValues = null
        }
    })

    it("任一参与侧装配失败时该卡片记 0 并入 failed，不影响其余卡片", async () => {
        state.incomeValues = {
            "#base:main": 100,
            "main:1#main": false, // 翻转装配失败
            "main:2#main": 150,
        }
        try {
            const solo = normalizeCharSettings({
                ...createDefaultCharSettings(),
                meleeWeapon: 10302,
                rangedWeapon: 20601,
                auraMod: 0,
                baseName: charMap.get("黎瑟")!.技能[1].名称,
            })
            const response = await requestTraceIncome(solo, [
                { key: "main:1", side: "main", root: 1, active: true },
                { key: "main:2", side: "main", root: 2, active: true },
            ])
            expect(response.incomes["main:1"]).toBe(0)
            expect(response.failed).toEqual(["main:1"])
            expect(response.incomes["main:2"]).toBeCloseTo(100 / 150 - 1, 9)
        } finally {
            state.incomeValues = null
        }
    })

    it("未配置的协战侧卡片记 0 且不影响主控条目", async () => {
        const solo = normalizeCharSettings({
            ...createDefaultCharSettings(),
            meleeWeapon: 10302,
            rangedWeapon: 20601,
            auraMod: 0,
            baseName: charMap.get("黎瑟")!.技能[1].名称,
        })
        state.incomeValues = { "#base:main": 100, "main:1#main": 50, "assist1:1#main": 100 }
        try {
            const response = await requestTraceIncome(solo, [
                { key: "assist1:1", side: "assist1", root: 1, active: true },
                { key: "main:1", side: "main", root: 1, active: true },
            ])
            // 未配置协战不参与合计：翻转不影响 main 段合计，收益自然为 0
            expect(response.incomes["assist1:1"]).toBe(0)
            expect(response.incomes["main:1"]).toBeCloseTo(1, 9)
            expect(response.failed).toBeUndefined()
        } finally {
            state.incomeValues = null
        }
    })

    it("wasm 执行错误原样上报；settings / charId 缺失整体报错", async () => {
        state.throwWasm = true
        try {
            const solo = normalizeCharSettings({
                ...createDefaultCharSettings(),
                meleeWeapon: 10302,
                rangedWeapon: 20601,
                auraMod: 0,
                baseName: charMap.get("黎瑟")!.技能[1].名称,
            })
            const response = await requestTraceIncome(solo, [{ key: "main:1", side: "main", root: 1, active: true }])
            expect(response.engine).toBe("wasm")
            expect((response as { error?: string }).error).toBeTruthy()
            expect((response as { wasmError?: string }).wasmError).toBeTruthy()
        } finally {
            state.throwWasm = false
        }

        const missingSettings = await sendRawTraceIncome({ charId: 1801, items: [] })
        expect(missingSettings.error).toContain("溯源收益缺少")
        const missingChar = await sendRawTraceIncome({ settings: {}, items: [] })
        expect(missingChar.error).toContain("溯源收益缺少")
    })
})

describe("Calc.worker 收益请求", () => {
    it("特效 BUFF 按特效等级求收益（移除置 0），不落入按名 buff_remove", async () => {
        const effect = modEffectMap.get(51942)
        expect(effect).toBeDefined()
        const response = await requestIncome([
            { key: "minus", data: effect, level: 10, minus: true, pid: 51942, pt: "Mod" },
            { key: "add", data: effect, level: 10, minus: false, pid: 51942, pt: "Mod" },
        ])
        expect(response.engine).toBe("wasm")
        expect(response.incomes).toEqual({ minus: 0.5, add: 0.5 })
        expect(state.calls[0].items).toEqual([
            { key: "minus", kind: "effect_set", owner: "Mod", id: 51942, level: 0 },
            { key: "add", kind: "effect_set", owner: "Mod", id: 51942, level: 10 },
        ])
    })

    it("普通 BUFF 仍按追加 / 真实移除求收益", async () => {
        const buff = buffData[0]
        await requestIncome([
            { key: "rm", data: buff, level: 1, minus: true },
            { key: "add", data: buff, level: 1, minus: false, coverage: 0.5 },
        ])
        expect(state.calls[0].items).toEqual([
            { key: "rm", kind: "buff_remove", name: buff.名称 },
            { key: "add", kind: "buff_add", name: buff.名称, level: 1, coverage: 0.5 },
        ])
    })
})

describe("Calc.worker 目标值请求", () => {
    const snapshot = () => createWorkerSnapshot(createCharBuildFromSettings(liseFireBuildCharId, liseFireBuildSettings))

    it("条目按参与侧展开（主控 + 启用协战），合计为各侧之和", async () => {
        const response = await requestTargetValues([{ key: "b1", build: snapshot() }])
        expect(response.engine).toBe("wasm")
        // 夹具带两条启用协战：三侧各一条 target，每条 mock 0.5 → 合计 1.5
        expect(response.values).toEqual({ b1: 1.5 })
        expect(state.calls[0].items).toEqual([
            { key: "b1:main", kind: "target", charId: liseFireBuildCharId, settings: expect.any(Object), side: "main" },
            { key: "b1:assist1", kind: "target", charId: liseFireBuildCharId, settings: expect.any(Object), side: "assist1" },
            { key: "b1:assist2", kind: "target", charId: liseFireBuildCharId, settings: expect.any(Object), side: "assist2" },
        ])
    })

    it("禁用的侧不参与合计：禁用协战只展开主控与另一协战", async () => {
        const settings = { ...liseFireBuildSettings, assist1: { ...liseFireBuildSettings.assist1, enabled: false } }
        const response = await requestTargetValues([{ key: "b1", build: { ...snapshot(), settings } }])
        expect(state.calls[0].items.map(item => item.key)).toEqual(["b1:main", "b1:assist2"])
        expect(response.values).toEqual({ b1: 1 })
    })

    it("全部侧禁用时合计不可用：条目标记失败且不进 values", async () => {
        const settings = {
            ...liseFireBuildSettings,
            mainTargetEnabled: false,
            assist1: { ...liseFireBuildSettings.assist1, enabled: false },
            assist2: { ...liseFireBuildSettings.assist2, enabled: false },
        }
        const response = await requestTargetValues([{ key: "b1", build: { ...snapshot(), settings } }])
        expect(state.calls[0]?.items ?? []).toEqual([])
        expect(response.values.b1).toBeUndefined()
        expect((response as { failed?: string[] }).failed).toContain("b1")
    })

    it("快照缺少原始配置时条目直接失败：快照口径没有队伍 / 升华 / 溯源上下文", async () => {
        const build = snapshot()
        delete build.settings
        const response = await requestTargetValues([{ key: "b1", build }])
        expect(response.engine).toBe("wasm")
        expect(state.calls).toHaveLength(0)
        expect(response.values.b1).toBeUndefined()
        expect((response as { failed?: string[] }).failed).toContain("b1")
    })

    it("wasm 不可用时错误原样上报，不用 TS 结果顶替", async () => {
        state.throwWasm = true
        try {
            const response = await requestTargetValues([{ key: "b1", build: snapshot() }])
            expect(response.engine).toBe("wasm")
            expect(response.values?.b1).toBeUndefined()
            expect((response as { error?: string }).error).toBeTruthy()
            expect((response as { wasmError?: string }).wasmError).toBeTruthy()
        } finally {
            state.throwWasm = false
        }
    })
})
