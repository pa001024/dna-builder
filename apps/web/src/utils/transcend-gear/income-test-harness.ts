import { readFileSync } from "node:fs"
import { vi } from "vitest"
import {
    type CharSettings,
    charMap,
    createDefaultCharSettings,
    normalizeCharSettings,
    type TranscendGearAffixRoll,
    type TranscendGearItemConfig,
    uniqueEquips,
} from "@/data"
import type { CalcGearIncomeRequest } from "@/utils/calc-worker"
import { computeGearIncomes } from "./income-core"

/**
 * 收益请求测试桩：同一个 Worker 类按静态开关分发两种模式——
 * `stub`：按配置的基准 / 差分 / 失败回传（协议层测试，不求值）；
 * `real`：进程内调用 `computeGearIncomes` 真实求值（真实 wasm 引擎，fetch 桩喂仓库字节）。
 * worker 实例是共享计算 worker 的模块级单例，跨测试切换必须走静态开关而不是换 Worker 类。
 */
export class IncomeTestWorker {
    static mode: "stub" | "real" = "stub"
    static posts: Omit<CalcGearIncomeRequest, "id">[] = []
    static baseline = 100
    static deltas: Record<string, number> = {}
    static failures: { key: string; error: string }[] = []
    static error: string | undefined
    static target: "team" | "owner" | undefined = "team"
    onmessage: ((event: MessageEvent) => void) | null = null
    onerror: (() => void) | null = null
    postMessage(request: CalcGearIncomeRequest) {
        if (IncomeTestWorker.mode === "real") {
            const { id, ...rest } = request
            void computeGearIncomes(rest)
                .then(result => this.onmessage?.({ data: { id, type: "result", gearIncome: result } } as unknown as MessageEvent))
                .catch((cause: unknown) =>
                    this.onmessage?.({
                        data: { id, type: "result", error: cause instanceof Error ? cause.message : String(cause) },
                    } as unknown as MessageEvent)
                )
            return
        }
        IncomeTestWorker.posts.push(JSON.parse(JSON.stringify({ ...request, id: undefined })))
        queueMicrotask(() => {
            if (IncomeTestWorker.error) {
                this.onmessage?.({ data: { id: request.id, type: "result", error: IncomeTestWorker.error } } as unknown as MessageEvent)
                return
            }
            const failedKeys = new Set(IncomeTestWorker.failures.map(failure => failure.key))
            this.onmessage?.({
                data: {
                    id: request.id,
                    type: "result",
                    gearIncome: {
                        baseline: IncomeTestWorker.baseline,
                        // 失败候选不进 incomes（与生产 worker 一致：失败项只出现在 failures）
                        incomes: Object.fromEntries(
                            request.candidates
                                .filter(candidate => !failedKeys.has(candidate.key))
                                .map(candidate => [candidate.key, IncomeTestWorker.deltas[candidate.key] ?? 0])
                        ),
                        failures: IncomeTestWorker.failures,
                        target: IncomeTestWorker.target,
                    },
                },
            } as unknown as MessageEvent)
        })
    }
    terminate() {}
}

const WASM_PATH = new URL("../../../public/wasm/dob_calc_core.wasm", import.meta.url)

/** 真实求值需要真实 wasm：fetch 桩直接喂仓库内的产物字节（会话模块级缓存，全文件共用） */
export function installWasmFetchStub() {
    const bytes = readFileSync(WASM_PATH)
    const originalFetch = globalThis.fetch?.bind(globalThis)
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes("dob_calc_core.wasm")) return new Response(bytes.slice(), { status: 200 })
        if (originalFetch) return originalFetch(input, init)
        throw new Error(`unexpected fetch: ${url}`)
    })
}

/** 安装 worker / window 桩并重置静态状态（real 模式同时喂 wasm 字节） */
export function installIncomeTestHarness(mode: "stub" | "real" = "stub") {
    resetIncomeTestHarness()
    IncomeTestWorker.mode = mode
    vi.stubGlobal("Worker", IncomeTestWorker)
    vi.stubGlobal("window", { setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout })
    if (mode === "real") installWasmFetchStub()
}

/** 重置静态状态（afterEach 与安装时都调用） */
export function resetIncomeTestHarness() {
    IncomeTestWorker.mode = "stub"
    IncomeTestWorker.posts = []
    IncomeTestWorker.baseline = 100
    IncomeTestWorker.deltas = {}
    IncomeTestWorker.failures = []
    IncomeTestWorker.error = undefined
    IncomeTestWorker.target = "team"
}

/** 卸载 window 桩（afterEach 用；worker 静态状态一并重置） */
export function uninstallIncomeTestHarness() {
    vi.unstubAllGlobals()
    resetIncomeTestHarness()
}

/** 最小宿主收益上下文（纯数据；协议层测试不求值） */
export function stubGainContext(charId = 1101) {
    return { key: "ctx", charId, settings: normalizeCharSettings(createDefaultCharSettings()) }
}

/** 读取角色技能名 */
export function skillName(charId: number, index = 0): string {
    const name = charMap.get(charId)?.技能?.[index]?.名称
    if (!name) throw new Error(`角色 ${charId} 缺少第 ${index} 个技能`)
    return name
}

/** 构造一条词条 roll（默认 50 级档位） */
export function roll(affixId: number, patch: Partial<TranscendGearAffixRoll> = {}): TranscendGearAffixRoll {
    return { affixId, rollLevel: 50, masterworkLevel: 0, ancient: false, finalMasterwork: false, ...patch }
}

/** 普通物品 */
export function normalItem(slotType: number, affixId: number): TranscendGearItemConfig {
    return { kind: "normal", slotType, equipBaseScore: 50, affixes: [roll(affixId, { source: "random" })] }
}

/** 唯一装物品（真实 `uniqueEquips` 身份，归一化不降级） */
export function uniqueItemOf(affixId: number): TranscendGearItemConfig {
    const equip = uniqueEquips.find(entry => entry.affixId === affixId)!
    return {
        kind: "unique",
        slotType: equip.slot,
        uniqueId: equip.id,
        affixes: [],
        uniqueAffix: roll(affixId, { source: "unique", rollLevel: 1 }),
    }
}

/**
 * 三人完整配置：主控 + 协战启用，各自使用本侧的伤害技能。
 * @param mainId 主控角色 id
 * @param assist1Id 协战一角色 id
 * @param assist2Id 协战二角色 id（null = 不配置协战二）
 * @returns 归一化后的配置（transcend 总开关已启用）
 */
export function createIncomeTeamSettings(mainId: number, assist1Id: number, assist2Id: number | null): CharSettings {
    const settings = createDefaultCharSettings()
    settings.baseName = skillName(mainId)
    settings.charSkillLevel = [10, 10, 10]
    settings.traceOffRoots = [1, 2, 3, 4, 5, 6, 7]
    settings.meleeWeapon = 10302
    settings.rangedWeapon = 20601
    settings.auraMod = 0
    settings.targetFunction = "伤害"
    settings.team1 = assist1Id
    settings.team1Weapon = 10302
    settings.assist1 = {
        ...settings.assist1,
        charLevel: 80,
        charSkillLevel: [10, 10, 10],
        traceOffRoots: [1, 2, 3, 4, 5, 6, 7],
        baseName: skillName(assist1Id),
        targetFunction: "伤害",
        enabled: true,
    }
    if (assist2Id !== null) {
        settings.team2 = assist2Id
        settings.team2Weapon = 10302
        settings.assist2 = {
            ...settings.assist2,
            charLevel: 80,
            charSkillLevel: [10, 10, 10],
            traceOffRoots: [1, 2, 3, 4, 5, 6, 7],
            baseName: skillName(assist2Id),
            targetFunction: "伤害",
            enabled: true,
        }
    } else {
        settings.team2 = "-"
        settings.assist2.enabled = false
    }
    settings.transcend = { ...settings.transcend, enabled: true }
    return normalizeCharSettings(settings)
}

/**
 * 写入升华装备组并启用总开关（原地修改：`item.slotType` 必须与槽位槽型一致）。
 * @param settings 角色配置
 * @param groups 三组装备条目
 * @returns 同一份配置
 */
export function setGear(
    settings: CharSettings,
    groups: {
        mainGear?: { slotId: number; item: TranscendGearItemConfig }[]
        assist1Gear?: { slotId: number; item: TranscendGearItemConfig }[]
        assist2Gear?: { slotId: number; item: TranscendGearItemConfig }[]
    }
): CharSettings {
    settings.transcend = {
        ...settings.transcend,
        enabled: true,
        mainGear: groups.mainGear ?? [],
        assist1Gear: groups.assist1Gear ?? [],
        assist2Gear: groups.assist2Gear ?? [],
    }
    return settings
}
