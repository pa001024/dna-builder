import { createPinia, setActivePinia } from "pinia"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"
import type {
    LogAnalysisLifecycleEvent,
    LogAnalysisStartInfo,
    LogAnalysisStatus,
    LogBatch,
    LogIndexSnapshot,
    LogSessionDetail,
} from "@/api/logAnalysis"

const api = vi.hoisted(() => ({
    start: vi.fn(),
    stop: vi.fn(),
    status: vi.fn(),
    index: vi.fn(),
    detail: vi.fn(),
    recordMany: vi.fn(),
    listeners: {
        batch: null as ((value: LogBatch) => void) | null,
        status: null as ((value: LogAnalysisStatus) => void) | null,
        lifecycle: null as ((value: LogAnalysisLifecycleEvent) => void) | null,
        index: null as ((value: LogIndexSnapshot) => void) | null,
        detail: null as ((value: LogSessionDetail) => void) | null,
    },
}))

vi.mock("@/api/logAnalysis", () => ({
    startLogAnalysis: api.start,
    stopLogAnalysis: api.stop,
    getLogAnalysisStatus: api.status,
    getLogAnalysisIndex: api.index,
    readLogAnalysisSession: api.detail,
    onLogAnalysisBatch: (callback: (value: LogBatch) => void) => {
        api.listeners.batch = callback
        return Promise.resolve(vi.fn())
    },
    onLogAnalysisStatus: (callback: (value: LogAnalysisStatus) => void) => {
        api.listeners.status = callback
        return Promise.resolve(vi.fn())
    },
    onLogAnalysisLifecycle: (callback: (value: LogAnalysisLifecycleEvent) => void) => {
        api.listeners.lifecycle = callback
        return Promise.resolve(vi.fn())
    },
    onLogAnalysisIndex: (callback: (value: LogIndexSnapshot) => void) => {
        api.listeners.index = callback
        return Promise.resolve(vi.fn())
    },
    onLogAnalysisDetail: (callback: (value: LogSessionDetail) => void) => {
        api.listeners.detail = callback
        return Promise.resolve(vi.fn())
    },
}))
vi.mock("@/env", () => ({ env: { isApp: true } }))
vi.mock("@/store/game", () => ({ useGameStore: () => ({ gameDir: "E:/game/" }) }))
vi.mock("@/store/afkLedger", () => ({ useAfkLedgerStore: () => ({ recordMany: api.recordMany }) }))
vi.mock("@/utils/log-analysis/analysis", async () => {
    const actual = await vi.importActual<typeof import("@/utils/log-analysis/analysis")>("@/utils/log-analysis/analysis")
    return {
        ...actual,
        analyzeLog: vi.fn(actual.analyzeLog),
        analyzeIndexedSession: vi.fn(actual.analyzeIndexedSession),
    }
})

const analysis = await import("@/utils/log-analysis/analysis")
const { useLogAnalysisStore } = await import("./logAnalysis")
setActivePinia(createPinia())
const store = useLogAnalysisStore()

function deferred<T>() {
    let resolve!: (value: T) => void
    let reject!: (error: Error) => void
    const promise = new Promise<T>((ok, fail) => {
        resolve = ok
        reject = fail
    })
    return { promise, resolve, reject }
}

function status(sourceId = "source", generation = 1): LogAnalysisStatus {
    return {
        running: true,
        path: "E:/game/EM.log",
        sourceId,
        generation,
        bytesRead: 1024,
        linesRead: 100,
        fileSize: 100_000_000,
        startedAt: 1,
        error: null,
        mode: "indexed",
        phase: "loadingRecent",
    }
}

function snapshot(count = 8, sourceId = "source", generation = 1, contextVersion = 1): LogIndexSnapshot {
    return {
        sourceId,
        generation,
        contextVersion,
        context: { events: [], skills: [] },
        sessions: Array.from({ length: count }, (_, index) => ({
            sessionId: `session-${index}`,
            index,
            version: 1,
            start: 1000 + index * 100,
            enterT: 990 + index * 100,
            end: 1010 + index * 100,
            settleT: 1020 + index * 100,
            win: true,
            playerTime: 30,
            elapsed: 30,
            dungeonId: 40604,
            rawDungeonId: 40604,
            anchor: null,
        })),
    }
}

function detail(data: LogIndexSnapshot, index: number): LogSessionDetail {
    const segment = data.sessions[index]
    return {
        sourceId: data.sourceId,
        generation: data.generation,
        contextVersion: data.contextVersion,
        sessionId: segment.sessionId,
        version: segment.version,
        segment,
        context: data.context,
        events: [{ k: "realDead", t: segment.start, bp: "BP_Monster", objId: index }],
        kills: [
            {
                t: segment.start,
                bp: "BP_Monster",
                objId: index,
                eid: null,
                createType: null,
                creatorId: null,
                x: null,
                y: null,
                z: null,
                reason: null,
                source: "realDead",
            },
        ],
        bytesRead: 1024,
    }
}

function initialize(data = snapshot()) {
    store.applyStatus(status(data.sourceId, data.generation))
    store.applyIndex(data)
    return data
}

beforeEach(() => {
    vi.useFakeTimers()
    vi.stubGlobal("window", { setTimeout, clearTimeout })
    store.reset()
    store.sourceId = null
    store.generation = 0
    store.lastResetGeneration = null
    store.status = null
    store.running = false
    store.lastError = null
    store.ledgerFrom = 0
    store.feedLedger = true
    vi.clearAllMocks()
    api.start.mockReset()
    api.stop.mockReset().mockResolvedValue(undefined)
    api.status.mockReset().mockResolvedValue({ ...status(), running: false, sourceId: undefined, generation: undefined, mode: "full" })
    api.index.mockReset().mockResolvedValue(null)
    api.detail.mockReset()
})

afterEach(() => {
    store.reset()
    vi.unstubAllGlobals()
    vi.useRealTimers()
})

describe("log analysis 索引与详情", () => {
    it("注册监听后补拉索引，可恢复已停止文件的历史读取", async () => {
        const data = snapshot()
        api.status.mockResolvedValue({ ...status(), running: false })
        api.index.mockResolvedValue(data)
        await store.initListeners()
        expect(api.index).toHaveBeenCalledExactlyOnceWith("source", 1)
        expect(store.sessionOptions).toHaveLength(8)
        expect(store.running).toBe(false)
        api.detail.mockResolvedValue(detail(data, 1))
        expect(await store.loadSessionDetail("session-1")).toBe(true)
    })
    it("索引完整显示历史列表，不为摘要创建详情或运行全量分析", () => {
        initialize()
        expect(store.sessionOptions).toHaveLength(8)
        expect(store.sessionDetails.size).toBe(0)
        expect(store.selectedSession).toBeNull()
        expect(store.effectiveSessionIndex).toBe(7)
        expect(store.detailState).toBe("loading")
        expect(store.hasData).toBe(true)
        expect(analysis.analyzeLog).not.toHaveBeenCalled()
        expect(analysis.analyzeIndexedSession).not.toHaveBeenCalled()
    })

    it("详情省略上下文时复用匹配索引，并且重复广播只分析一次", () => {
        const data = initialize()
        const payload = detail(data, 7)
        delete payload.context
        store.applyDetail(payload)
        store.applyDetail(payload)
        expect(store.selectedSession?.index).toBe(7)
        expect(analysis.analyzeIndexedSession).toHaveBeenCalledExactlyOnceWith(payload, data.context)
    })

    it("先到的详情等待对应索引，不使用错误上下文分析", () => {
        const data = snapshot()
        store.applyStatus(status())
        const payload = detail(data, 7)
        delete payload.context
        store.applyDetail(payload)
        expect(analysis.analyzeIndexedSession).not.toHaveBeenCalled()
        store.applyIndex(data)
        expect(store.selectedSession?.index).toBe(7)
    })

    it("live 索引增量生成新的完整上下文，不改变旧快照", () => {
        const previous = initialize()
        const next = snapshot(8, "source", 1, 2)
        next.appendContext = true
        next.previousContextVersion = 1
        next.context.events.push({ k: "taskbar", t: 1000, id: 40604, status: "enter", name: "新名称" })
        next.context.skills.push({ eid: 1, pre: "4103", count: 1 })
        store.applyIndex(next)
        expect(store.indexSnapshot?.context.events).toEqual(next.context.events)
        expect(store.indexSnapshot?.context.skills).toEqual(next.context.skills)
        expect(previous.context.events).toHaveLength(0)
        expect(store.indexSnapshot?.context).not.toBe(previous.context)
        store.applyIndex(next)
        expect(store.indexSnapshot?.context.events).toHaveLength(1)
    })

    it("错过上下文增量时合并补拉请求，取得完整索引后恢复", async () => {
        initialize()
        const next = snapshot(8, "source", 1, 3)
        const request = deferred<LogIndexSnapshot>()
        api.index.mockReturnValue(request.promise)
        store.applyIndex({ ...next, appendContext: true, previousContextVersion: 2 })
        store.applyIndex({ ...next, appendContext: true, previousContextVersion: 2 })
        expect(api.index).toHaveBeenCalledTimes(1)
        expect(store.indexSnapshot?.contextVersion).toBe(1)
        request.resolve(next)
        await store.refreshIndex()
        expect(store.indexSnapshot?.contextVersion).toBe(3)
    })

    it("清空期间迟到的索引补拉不会恢复旧列表", async () => {
        initialize()
        const request = deferred<LogIndexSnapshot>()
        api.index.mockReturnValue(request.promise)
        const pending = store.refreshIndex()
        store.reset()
        request.resolve(snapshot())
        await pending
        expect(store.sessionOptions).toHaveLength(0)
    })

    it("第667场单次命中更新只影响当前场，正在查看的第0场无历史读取", () => {
        const data = snapshot(668)
        data.revision = 10
        initialize(data)
        for (const index of [0, 665, 666, 667]) store.applyDetail(detail(data, index))
        store.selectSession(0)
        const first = store.sessionDetails.get("session-0")
        const original = JSON.stringify(first?.value)
        store.applyStatus({ ...status(), phase: "live" })
        const next: LogIndexSnapshot = {
            ...data,
            revision: 11,
            previousRevision: 10,
            previousContextVersion: 1,
            appendContext: true,
            context: { events: [], skills: [] },
            sessions: data.sessions.map(item => (item.index === 667 ? { ...item, version: 2 } : item)),
        }
        store.applyIndex(next)
        expect(store.indexSnapshot?.revision).toBe(11)
        expect(store.indexSnapshot?.context).toBe(data.context)
        expect(store.sessionDetails.get("session-0")).toBe(first)
        expect(JSON.stringify(store.selectedSession)).toBe(original)
        expect(store.sessionDetails.has("session-667")).toBe(false)
        const payload = detail(next, 667)
        payload.events.push({ k: "hit", t: payload.segment.end, x: 1, y: 2, z: 3 })
        store.applyDetail(payload)
        vi.advanceTimersByTime(500)
        expect(api.detail).not.toHaveBeenCalled()
        expect(store.sessionDetails.get("session-667")?.version).toBe(2)
        expect(store.sessionDetails.get("session-0")).toBe(first)
    })

    it("真正全局技能频数变化用已读详情更新旧场角色推断，不重读磁盘", () => {
        const data = snapshot()
        data.revision = 10
        data.context.events = [
            { k: "eidInit", t: 980, bp: "BP_PlayerCharacter_C_0", eid: 2 },
            { k: "slotSet", t: 980, slot: "main", bp: "BP_PlayerCharacter_C_0" },
        ]
        data.context.skills = [{ eid: 2, pre: "4103", count: 3 }]
        initialize(data)
        for (const index of [0, 5, 6, 7]) store.applyDetail(detail(data, index))
        store.selectSession(0)
        expect(store.selectedSession?.party[0]?.casts).toBe(3)
        const rawEvents = store.sessionDetails.get("session-0")?.payload.events
        store.applyStatus({ ...status(), phase: "live" })
        store.applyIndex({
            ...data,
            revision: 11,
            previousRevision: 10,
            previousContextVersion: 1,
            contextVersion: 2,
            appendContext: true,
            context: { events: [], skills: [{ eid: 2, pre: "4103", count: 4 }] },
        })
        expect(store.selectedSession?.party[0]?.casts).toBe(4)
        expect(store.sessionDetails.get("session-0")?.payload.events).toBe(rawEvents)
        expect(store.sessionDetails.get("session-0")?.contextVersion).toBe(2)
        vi.advanceTimersByTime(500)
        expect(api.detail).not.toHaveBeenCalled()
    })

    it("旧 revision 和重复 delta 被拒绝，不因上下文版本较大而倒退", () => {
        const data = snapshot()
        data.revision = 10
        initialize(data)
        store.applyDetail(detail(data, 7))
        store.applyIndex({ ...data, revision: 12 })
        const current = store.indexSnapshot
        store.applyIndex({ ...data, revision: 11, contextVersion: 2 })
        store.applyIndex({ ...data, revision: 12, appendContext: true, previousRevision: 10, previousContextVersion: 1 })
        expect(store.indexSnapshot).toBe(current)
        expect(store.indexSnapshot?.revision).toBe(12)
        expect(store.indexSnapshot?.context).toBe(data.context)
        expect(store.selectedSession?.index).toBe(7)
        expect(api.index).not.toHaveBeenCalled()
    })

    it("同上下文版本的 revision 缺口补拉合并，恢复后保留历史缓存", async () => {
        const data = snapshot()
        data.revision = 10
        initialize(data)
        store.applyDetail(detail(data, 0))
        const cached = store.sessionDetails.get("session-0")
        const request = deferred<LogIndexSnapshot>()
        api.index.mockReturnValue(request.promise)
        const delta = { ...data, revision: 12, previousRevision: 11, previousContextVersion: 1, appendContext: true }
        store.applyIndex(delta)
        store.applyIndex(delta)
        expect(api.index).toHaveBeenCalledTimes(1)
        request.resolve({ ...data, revision: 12 })
        await store.refreshIndex()
        expect(store.indexSnapshot?.revision).toBe(12)
        expect(store.sessionDetails.get("session-0")).toBe(cached)
        expect(store.indexSnapshot?.context).toBe(data.context)
    })

    it("新低值指纹详情先到时等待匹配索引，接入后不额外读取", () => {
        const initial = snapshot(1)
        initial.revision = 10
        initial.sessions[0].version = 200
        initialize(initial)
        store.applyDetail(detail(initial, 0))
        store.applyStatus({ ...status(), phase: "live" })
        const next: LogIndexSnapshot = { ...initial, revision: 11, sessions: [{ ...initial.sessions[0], version: 100 }] }
        const payload = detail(next, 0)
        payload.events.push({ k: "hit", t: payload.segment.end, x: 1, y: 2, z: 3 })
        store.applyDetail(payload)
        expect(store.sessionDetails.get("session-0")?.version).toBe(200)
        store.applyIndex(next)
        expect(store.sessionDetails.get("session-0")?.version).toBe(100)
        expect(store.selectedSession).not.toBeNull()
        vi.advanceTimersByTime(500)
        expect(api.detail).not.toHaveBeenCalled()
    })

    it("不匹配指纹候选不会覆盖先到低值详情，迟到旧高值不能覆盖已匹配结果", () => {
        const initial = snapshot(1)
        initial.revision = 10
        initial.sessions[0].version = 200
        initialize(initial)
        store.applyDetail(detail(initial, 0))
        store.applyStatus({ ...status(), phase: "live" })
        const next: LogIndexSnapshot = { ...initial, revision: 11, sessions: [{ ...initial.sessions[0], version: 100 }] }
        store.applyDetail(detail(next, 0))
        store.applyDetail(detail({ ...initial, sessions: [{ ...initial.sessions[0], version: 300 }] }, 0))
        store.applyIndex(next)
        const current = store.sessionDetails.get("session-0")
        expect(current?.version).toBe(100)
        store.applyDetail(detail(initial, 0))
        store.applyIndex({ ...next, revision: 12 })
        expect(store.sessionDetails.get("session-0")).toBe(current)
        expect(store.selectedSession?.index).toBe(0)
        vi.advanceTimersByTime(500)
        expect(api.detail).not.toHaveBeenCalled()
    })

    it("预载仅保存最近三场，选择历史先显示加载状态再按需读取", async () => {
        const data = initialize()
        for (const index of [5, 6, 7]) store.applyDetail(detail(data, index))
        expect(store.sessionDetails.size).toBe(3)
        expect(store.selectedSession?.index).toBe(7)
        const request = deferred<LogSessionDetail>()
        api.detail.mockReturnValue(request.promise)
        store.selectSession(1)
        expect(store.selectedSession).toBeNull()
        expect(store.detailState).toBe("loading")
        expect(api.detail).toHaveBeenCalledExactlyOnceWith("source", 1, "session-1")
        request.resolve(detail(data, 1))
        await request.promise
        await Promise.resolve()
        expect(store.selectedSession?.index).toBe(1)
        expect(store.detailState).toBe("ready")
    })

    it("同场并发合并，缓存命中不再读取", async () => {
        const data = initialize()
        const request = deferred<LogSessionDetail>()
        api.detail.mockReturnValue(request.promise)
        const first = store.loadSessionDetail("session-1")
        const second = store.loadSessionDetail("session-1")
        expect(api.detail).toHaveBeenCalledTimes(1)
        request.resolve(detail(data, 1))
        expect(await first).toBe(true)
        expect(await second).toBe(true)
        expect(await store.loadSessionDetail("session-1")).toBe(true)
        expect(api.detail).toHaveBeenCalledTimes(1)
    })

    it("快速切换时迟到详情仅缓存，不覆盖当前选择", async () => {
        const data = initialize()
        const first = deferred<LogSessionDetail>()
        const second = deferred<LogSessionDetail>()
        api.detail.mockImplementation((_source: string, _generation: number, id: string) =>
            id === "session-1" ? first.promise : second.promise
        )
        store.selectSession(1)
        store.selectSession(2)
        first.resolve(detail(data, 1))
        await first.promise
        await Promise.resolve()
        expect(store.selectedSessionId).toBe("session-2")
        expect(store.selectedSession).toBeNull()
        expect(store.sessionDetails.has("session-1")).toBe(true)
        second.resolve(detail(data, 2))
        await second.promise
        await Promise.resolve()
        expect(store.selectedSession?.index).toBe(2)
    })

    it("清空使未完成请求和广播详情失效", async () => {
        const data = initialize()
        const request = deferred<LogSessionDetail>()
        api.detail.mockReturnValue(request.promise)
        const pending = store.loadSessionDetail("session-1")
        store.reset()
        request.resolve(detail(data, 1))
        expect(await pending).toBe(false)
        store.applyDetail(detail(data, 7))
        expect(store.sessionDetails.size).toBe(0)
        expect(store.sessionOptions).toHaveLength(0)
    })

    it("旧来源的状态、事件、索引与生命周期不能污染当前文件", () => {
        initialize()
        store.applyStatus(status("old-source"))
        store.applyIndex(snapshot(20, "old-source"))
        store.applyBatch({
            sourceId: "old-source",
            generation: 1,
            seq: 1,
            events: [
                { k: "realDead", t: 1000, bp: "BP_Monster", objId: 1 },
                { k: "finish", t: 1020, dungeonId: 40604, ok: true, playerTime: 20, gameTime: 20 },
            ],
            bytesRead: 9,
            linesRead: 9,
            fileSize: 9,
            eof: true,
        })
        store.applyLifecycle({ sourceId: "old-source", generation: 1, state: "error", message: "stale" })
        expect(store.sourceId).toBe("source")
        expect(store.sessionOptions).toHaveLength(8)
        expect(store.status?.bytesRead).toBe(1024)
        expect(store.lastError).toBeNull()
        expect(store.running).toBe(true)
        expect(store.eventCount).toBe(0)
    })

    it("轮转提升 generation，旧详情及旧停止事件被拒绝", () => {
        const previous = initialize()
        store.applyDetail(detail(previous, 7))
        store.applyLifecycle({ state: "reset", sourceId: "source", generation: 2 })
        const next = snapshot(4, "source", 2)
        store.applyIndex(next)
        store.applyDetail(detail(previous, 7))
        store.applyLifecycle({ state: "stopped", sourceId: "source", generation: 1 })
        expect(store.generation).toBe(2)
        expect(store.running).toBe(true)
        expect(store.sessionDetails.size).toBe(0)
        expect(store.sessionOptions).toHaveLength(4)
    })

    it("新 generation 状态与重复 reset 不会二次清空已更新索引", () => {
        initialize()
        store.applyStatus(status("source", 2))
        const next = snapshot(4, "source", 2)
        store.applyIndex(next)
        store.applyDetail(detail(next, 3))
        store.applyLifecycle({ state: "reset", sourceId: "source", generation: 2 })
        expect(store.sessionOptions).toHaveLength(4)
        expect(store.selectedSession?.index).toBe(3)
        expect(store.status?.bytesRead).toBe(1024)
    })

    it("上下文版本变化重用已有详情，但拒绝旧上下文的在途请求", async () => {
        const previous = initialize()
        store.applyDetail(detail(previous, 7))
        const oldRequest = deferred<LogSessionDetail>()
        api.detail.mockReturnValue(oldRequest.promise)
        const pending = store.loadSessionDetail("session-1")
        const next = snapshot(8, "source", 1, 2)
        store.applyIndex(next)
        expect(store.selectedSession?.index).toBe(7)
        expect(store.sessionDetails.get("session-7")?.contextVersion).toBe(2)
        oldRequest.resolve(detail(previous, 1))
        expect(await pending).toBe(false)
        api.detail.mockResolvedValue(detail(next, 1))
        expect(await store.loadSessionDetail("session-1")).toBe(true)
        expect(store.sessionDetails.get("session-1")?.contextVersion).toBe(2)
    })

    it("同版本重复索引不会使有效在途读取失效", async () => {
        const data = initialize()
        const request = deferred<LogSessionDetail>()
        api.detail.mockReturnValue(request.promise)
        const pending = store.loadSessionDetail("session-1")
        store.applyIndex(snapshot())
        request.resolve(detail(data, 1))
        expect(await pending).toBe(true)
    })

    it("加载错误提供显式重试，不在心跳中反复请求失败历史", async () => {
        const data = initialize()
        for (const index of [5, 6, 7]) store.applyDetail(detail(data, index))
        api.detail.mockRejectedValueOnce(new Error("read failed"))
        store.selectSession(1)
        await Promise.resolve()
        await Promise.resolve()
        expect(store.detailState).toBe("error")
        expect(store.selectedDetailError).toBe("read failed")
        store.applyStatus({ ...status(), phase: "live" })
        expect(api.detail).toHaveBeenCalledTimes(1)
        api.detail.mockResolvedValueOnce(detail(data, 1))
        expect(await store.loadSessionDetail()).toBe(true)
        expect(store.detailState).toBe("ready")
    })

    it("历史缓存只保留五场，最近三场与当前选择不会被淘汰", () => {
        const data = initialize(snapshot(12))
        for (const index of [9, 10, 11]) store.applyDetail(detail(data, index))
        store.applyDetail(detail(data, 0))
        store.selectSession(0)
        for (const index of [1, 2, 3, 4, 5, 6, 7, 8]) store.applyDetail(detail(data, index))
        expect(store.sessionDetails.size).toBe(8)
        for (const index of [0, 9, 10, 11]) expect(store.sessionDetails.has(`session-${index}`)).toBe(true)
        expect(store.sessionDetails.has("session-1")).toBe(false)
        expect(store.selectedSession?.index).toBe(0)
    })

    it("停止保留完整索引，停止后仍可以按需读取历史", async () => {
        const data = initialize()
        expect(await store.stop()).toBe(true)
        expect(store.running).toBe(false)
        expect(store.sessionOptions).toHaveLength(8)
        api.detail.mockResolvedValue(detail(data, 1))
        expect(await store.loadSessionDetail("session-1")).toBe(true)
        expect(store.sessionDetails.has("session-1")).toBe(true)
    })

    it("索引模式只将 live 分包送入账本，不积累或全量重算", () => {
        initialize()
        const batch: LogBatch = {
            sourceId: "source",
            generation: 1,
            seq: 1,
            historical: true,
            events: [{ k: "reward", t: 1000, json: JSON.stringify({ type: "reward", id: 1, name: "测试物品", count: 1 }) }],
            bytesRead: 2048,
            linesRead: 200,
            fileSize: 100_000_000,
            eof: false,
        }
        store.applyBatch(batch)
        expect(api.recordMany).not.toHaveBeenCalled()
        store.applyBatch({ ...batch, seq: 2, historical: false })
        expect(api.recordMany).toHaveBeenCalledTimes(1)
        expect(analysis.analyzeLog).not.toHaveBeenCalled()
        expect(store.sessions).toHaveLength(0)
        expect(store.eventCount).toBe(0)
        expect(store.status?.mode).toBe("indexed")
        expect(store.status?.phase).toBe("loadingRecent")
        expect(store.status?.bytesRead).toBe(2048)
    })

    it("历史详情中的奖励不会补写账本", () => {
        const data = initialize()
        const payload = detail(data, 7)
        payload.events.push({ k: "reward", t: 1710, json: JSON.stringify({ type: "reward", id: 1, name: "测试物品", count: 1 }) })
        store.applyDetail(payload)
        expect(api.recordMany).not.toHaveBeenCalled()
        expect(store.selectedSession).not.toBeNull()
    })

    it("小文件历史分包仍收集副本名称供后续 live 账本兜底", () => {
        store.applyStatus({ ...status(), mode: "full", phase: "live" })
        const batch: LogBatch = {
            sourceId: "source",
            generation: 1,
            seq: 1,
            historical: true,
            events: [{ k: "taskbar", t: 1000, id: 40604, status: "enter", name: "历史副本名" }],
            bytesRead: 2048,
            linesRead: 200,
            fileSize: 4096,
            eof: false,
        }
        store.applyBatch(batch)
        expect(api.recordMany).not.toHaveBeenCalled()
        store.applyBatch({
            ...batch,
            seq: 2,
            historical: false,
            events: [{ k: "finish", t: 1020, dungeonId: 40604, ok: true, playerTime: 20, gameTime: 20 }],
        })
        expect(api.recordMany.mock.calls[0][0][0]).toMatchObject({ name: "历史副本名" })
    })

    it("小文件全量分包沿用派生分析，并保留 mode 与进度字段", () => {
        store.applyStatus({ ...status(), mode: "full", phase: "live" })
        store.applyBatch({
            sourceId: "source",
            generation: 1,
            seq: 1,
            historical: false,
            events: [
                { k: "realDead", t: 1000, bp: "BP_Monster", objId: 1 },
                { k: "finish", t: 1020, dungeonId: 40604, ok: true, playerTime: 20, gameTime: 20 },
            ],
            bytesRead: 2048,
            linesRead: 200,
            fileSize: 4096,
            eof: false,
        })
        vi.advanceTimersByTime(500)
        expect(analysis.analyzeLog).toHaveBeenCalledTimes(1)
        expect(store.sessions).toHaveLength(1)
        expect(store.eventCount).toBe(2)
        expect(store.status?.mode).toBe("full")
        expect(store.status?.phase).toBe("live")
    })

    it("启动返回之前的事件按确认来源回放，旧来源被丢弃且进度不倒退", async () => {
        await store.initListeners()
        const request = deferred<LogAnalysisStartInfo>()
        const next = snapshot(5, "new-source", 3)
        api.start.mockImplementation(() => {
            api.listeners.status?.(status("old-source"))
            api.listeners.status?.({ ...status("new-source", 3), bytesRead: 8000, phase: "loadingRecent" })
            api.listeners.index?.(next)
            api.listeners.detail?.(detail(next, 4))
            return request.promise
        })
        const pending = store.start("E:/game/backup.log", true)
        request.resolve({
            path: "E:/game/backup.log",
            fileSize: 100_000_000,
            fromStart: true,
            startedAt: 1,
            sourceId: "new-source",
            generation: 3,
            mode: "indexed",
        })
        expect(await pending).toBe(true)
        expect(store.sourceId).toBe("new-source")
        expect(store.status?.bytesRead).toBe(8000)
        expect(store.status?.phase).toBe("loadingRecent")
        expect(store.sessionOptions).toHaveLength(5)
        expect(store.selectedSession?.index).toBe(4)
    })

    it("旧 start 迟到失败不会覆盖新文件的成功状态", async () => {
        const previous = deferred<LogAnalysisStartInfo>()
        const next = deferred<LogAnalysisStartInfo>()
        api.start.mockReturnValueOnce(previous.promise).mockReturnValueOnce(next.promise)
        const oldStart = store.start("E:/game/old.log", true)
        await Promise.resolve()
        await Promise.resolve()
        const newStart = store.start("E:/game/new.log", true)
        await Promise.resolve()
        await Promise.resolve()
        next.resolve({
            path: "E:/game/new.log",
            fileSize: 100_000_000,
            fromStart: true,
            startedAt: 1,
            sourceId: "new-source",
            generation: 1,
            mode: "indexed",
        })
        expect(await newStart).toBe(true)
        previous.reject(new Error("old failure"))
        expect(await oldStart).toBe(false)
        expect(store.sourceId).toBe("new-source")
        expect(store.running).toBe(true)
        expect(store.lastError).toBeNull()
    })
})
