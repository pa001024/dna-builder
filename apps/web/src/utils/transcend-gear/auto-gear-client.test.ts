import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import { createDefaultCharSettings, normalizeCharSettings, type TranscendGearGroup, type TranscendGearItemConfig } from "@/data"
import type { CalcLogMessage, CalcResponse } from "@/data/Calc.worker"
import { resetCalcWorker } from "@/utils/calc-worker"
import type { AutoGearContext } from "./auto-gear"
import { requestAutoGear } from "./auto-gear-client"

/**
 * 主线程 → 共享计算 worker 协议：纯数据载荷、进度日志回传、side→装备组映射、错误与重置。
 * Worker 用内存桩替换，不加载真实 wasm / 数据表。
 */

const MAIN_ID = 1101
const item: TranscendGearItemConfig = { kind: "normal", slotType: 1, affixes: [] }
const group: TranscendGearGroup = [{ slotId: 1, item }]

function contextOf(): AutoGearContext {
    const settings = normalizeCharSettings(createDefaultCharSettings())
    settings.transcend.enabled = true
    return { charId: MAIN_ID, settings, side: "main", ownerCharId: MAIN_ID, slotIds: [1], gear: [] }
}

interface StubWorker {
    onmessage: ((event: { data: CalcLogMessage | CalcResponse }) => void) | null
    onerror: (() => void) | null
    readonly sent: unknown[]
    postMessage(payload: unknown): void
    terminate(): void
}

let instances: WorkerStub[] = []

class WorkerStub implements StubWorker {
    onmessage: StubWorker["onmessage"] = null
    onerror: StubWorker["onerror"] = null
    readonly sent: unknown[] = []

    constructor() {
        instances.push(this)
    }

    postMessage(payload: unknown) {
        this.sent.push(payload)
    }

    terminate() {}
}

beforeEach(() => {
    resetCalcWorker()
    instances = []
    vi.stubGlobal("Worker", WorkerStub)
    vi.stubGlobal("window", { setTimeout, clearTimeout })
})

afterEach(() => {
    vi.unstubAllGlobals()
})

/** 取当前 worker 桩并模拟它回传一条消息 */
function reply(data: CalcLogMessage | CalcResponse): void {
    const instance = instances[0]
    expect(instance).toBeDefined()
    instance.onmessage?.({ data } as MessageEvent<CalcLogMessage | CalcResponse>)
}

describe("requestAutoGear：共享 worker 协议", () => {
    it("投递纯数据载荷（id / kind / contexts），Vue 代理已转普通对象", async () => {
        const promise = requestAutoGear([contextOf()])
        const instance = instances[0]
        expect(instance).toBeDefined()
        const payload = instance.sent[0] as { id: number; kind: string; contexts: AutoGearContext[] }
        expect(payload.kind).toBe("autoGear")
        expect(payload.id).toBeGreaterThan(0)
        expect(payload.contexts).toHaveLength(1)
        expect(payload.contexts[0].side).toBe("main")
        // JSON 克隆后不再带响应式标记：每个字段都是可结构化克隆的普通数据
        expect(JSON.parse(JSON.stringify(payload.contexts[0]))).toEqual(payload.contexts[0])
        reply({ id: payload.id, type: "result", gearGroups: {} })
        await expect(promise).resolves.toEqual({ patch: {}, engine: undefined })
    })

    it("进度日志按 id 回传给回调，结果按 side 映射三组装备组", async () => {
        const logs: string[] = []
        const promise = requestAutoGear([contextOf()], message => logs.push(message))
        const id = (instances[0].sent[0] as { id: number }).id
        reply({ id, type: "log", message: "槽 1：底子 暗金 2015" })
        reply({ id: id + 99, type: "log", message: "别的请求" })
        reply({ id, type: "log", message: "回溯复核" })
        reply({ id, type: "result", gearGroups: { main: group, assist1: group, assist2: group }, engine: "wasm" })
        const { patch, engine } = await promise
        expect(logs).toEqual(["槽 1：底子 暗金 2015", "回溯复核"])
        expect(patch.mainGear).toEqual(group)
        expect(patch.assist1Gear).toEqual(group)
        expect(patch.assist2Gear).toEqual(group)
        expect(engine).toBe("wasm")
    })

    it("worker 返回 error 时 reject，共享 worker 保留可继续请求", async () => {
        const failed = requestAutoGear([contextOf()])
        const id = (instances[0].sent[0] as { id: number }).id
        reply({ id, type: "result", error: "data-unavailable" })
        await expect(failed).rejects.toThrow("data-unavailable")
        const retried = requestAutoGear([contextOf()])
        expect(instances).toHaveLength(1)
        const id2 = (instances[0].sent[1] as { id: number }).id
        reply({ id: id2, type: "result", gearGroups: { main: group } })
        await expect(retried).resolves.toEqual({ patch: { mainGear: group }, engine: undefined })
    })

    it("worker 出错时重置并拒绝在途请求，后续请求新建 worker", async () => {
        const pending = requestAutoGear([contextOf()])
        instances[0].onerror?.()
        await expect(pending).rejects.toThrow("计算 worker 出错，已重置（下次调用重建）")
        const next = requestAutoGear([contextOf()])
        expect(instances).toHaveLength(2)
        const id = (instances[1].sent[0] as { id: number }).id
        reply({ id, type: "result", gearGroups: {} })
        await expect(next).resolves.toEqual({ patch: {}, engine: undefined })
    })
})
