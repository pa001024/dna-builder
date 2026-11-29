import type { UnlistenFn } from "@tauri-apps/api/event"
import { useLocalStorage } from "@vueuse/core"
import { t } from "i18next"
import { defineStore } from "pinia"
import { markRaw } from "vue"
import type { AfkEvent } from "@/api/afkSupport"
import {
    getLogAnalysisIndex,
    getLogAnalysisStatus,
    type LogAnalysisLifecycleEvent,
    type LogAnalysisStatus,
    type LogBatch,
    type LogEvent,
    type LogIndexSnapshot,
    type LogSessionDetail,
    onLogAnalysisBatch,
    onLogAnalysisDetail,
    onLogAnalysisIndex,
    onLogAnalysisLifecycle,
    onLogAnalysisStatus,
    readLogAnalysisSession,
    startLogAnalysis,
    stopLogAnalysis,
} from "@/api/logAnalysis"
import { env } from "@/env"
import { analyzeIndexedSession, analyzeLog, buildIndexedSessionSummary, type IndexedSessionSummary } from "@/utils/log-analysis/analysis"
import type { AnalysisSession } from "@/utils/log-analysis/types"
import { collectLogDungeonName, logEventToAfkEvent } from "@/utils/log-ledger"
import { useAfkLedgerStore } from "./afkLedger"
import { useGameStore } from "./game"

/** 原始事件滚动上限：超出后丢弃最旧事件，避免长时间监听吃满内存 */
const MAX_EVENTS = 200000
/** 超出上限的缓冲量：每批都裁剪会把数组搬来搬去，攒够一批再裁 */
const EVENT_TRIM_SLACK = 8192
/** 派生分析节流：高频分包下最多每 500ms 重算一次会话 */
const ANALYSIS_THROTTLE_MS = 500
const HISTORY_CACHE_COUNT = 5
const HISTORY_CACHE_BYTES = 64 * 1024 * 1024
const RECENT_FALLBACK_MS = 500

/** 非响应式事件缓冲：原始事件可达十万级，放进 state 会被逐层代理 */
const logEvents: LogEvent[] = []
/** 监听只挂一次：unlisten 与初始化 Promise 放模块级，避免进入 Pinia 响应式包装 */
let listenersReady = false
let listenersPromise: Promise<void> | null = null
const unlistenFns: UnlistenFn[] = []
/** 派生分析节流的计时状态 */
let analysisTimer: number | null = null
let lastAnalysisAt = 0
let recentTimer: number | null = null
/** 任务栏播报的副本名（当前版本 name 常为空，保留最后一次非空值） */
const dungeonNames = new Map<number, string>()

interface CachedSession {
    value: AnalysisSession
    payload: LogSessionDetail
    version: number
    contextVersion: number
    bytes: number
    events: number
    usedAt: number
}

type IncomingMessage =
    | { kind: "batch"; value: LogBatch }
    | { kind: "status"; value: LogAnalysisStatus }
    | { kind: "lifecycle"; value: LogAnalysisLifecycleEvent }
    | { kind: "index"; value: LogIndexSnapshot }
    | { kind: "detail"; value: LogSessionDetail }

const pendingMessages: IncomingMessage[] = []
const detailRequests = new Map<string, Promise<boolean>>()
const waitingDetails = new Map<string, { value: LogSessionDetail; observedRevision: number }>()
const indexRequests = new Map<string, Promise<void>>()
let cacheClock = 0

/**
 * 按事件行数估算会话详情的驻留字节：缓存预算是近似上限，不值得为此把整份会话再序列化两遍
 * （kills / casts / 时间轴展开后可达数 MB，UI 线程会明显掉帧）。单事件按行定长估值，分析产物与之同阶。
 */
function estimateDetailBytes(events: readonly unknown[]): number {
    const DETAIL_EVENT_BYTES = 1024
    return events.length * DETAIL_EVENT_BYTES * 2
}

/** 会话切换项：index 为 sessions 数组下标，time 为 Unix epoch 秒。 */
export interface LogAnalysisSessionOption {
    index: number
    sessionId: string
    label: string
    time: number
    place: string
}

export const useLogAnalysisStore = defineStore("logAnalysis", {
    state: () => ({
        running: false,
        starting: false,
        stopRequested: false,
        sourceId: null as string | null,
        generation: 0,
        lastResetGeneration: null as number | null,
        dataEpoch: 0,
        fromStart: useLocalStorage("game.log_analysis_from_start", true),
        status: null as LogAnalysisStatus | null,
        /** 已收到的原始事件总数（事件本身放在模块级缓冲） */
        eventCount: 0,
        /** 节流后的会话分析结果 */
        sessions: [] as AnalysisSession[],
        indexSnapshot: null as LogIndexSnapshot | null,
        sessionIndex: [] as IndexedSessionSummary[],
        sessionDetails: new Map<string, CachedSession>(),
        detailLoading: new Set<string>(),
        detailErrors: new Map<string, string>(),
        selectedSessionId: null as string | null,
        /** 只同步开始监听之后的新事件（真实 epoch 毫秒，null 表示未监听） */
        ledgerFrom: null as number | null,
        /** -1 表示「最新」（跟随最后一个会话） */
        selectedSessionIndex: -1,
        /** 是否把开始监听之后的新事件同步到狩月账本 */
        feedLedger: useLocalStorage("game.log_analysis_feed_ledger", true),
        lastError: null as string | null,
        /** 前端派生分析异常（与后端监听错误分开显示） */
        analysisError: null as string | null,
    }),
    getters: {
        indexed(state): boolean {
            return state.indexSnapshot !== null || state.status?.mode === "indexed"
        },
        /** 日志固定位于游戏目录下；未配置游戏路径时为空串。 */
        logPath(): string {
            const gameDir = useGameStore().gameDir
            return gameDir ? `${gameDir}EM\\Saved\\Logs\\EM.log` : ""
        },
        /** 实际选中的会话下标；未选中或越界时跟随最新。 */
        effectiveSessionIndex(state): number {
            if (this.indexed) {
                const selected = state.sessionIndex.find(item => item.sessionId === state.selectedSessionId)
                return (selected ?? state.sessionIndex[state.sessionIndex.length - 1])?.index ?? -1
            }
            const index = state.selectedSessionIndex
            return index >= 0 && index < state.sessions.length ? index : state.sessions.length - 1
        },
        selectedSession(): AnalysisSession | null {
            if (this.indexed) {
                const item = this.sessionIndex.find(row => row.index === this.effectiveSessionIndex)
                if (!item) return null
                const cached = this.sessionDetails.get(item.sessionId)
                return cached?.version === item.version && cached.contextVersion === this.indexSnapshot?.contextVersion
                    ? cached.value
                    : null
            }
            return this.sessions[this.effectiveSessionIndex] ?? null
        },
        detailState(): "idle" | "loading" | "ready" | "error" {
            if (!this.indexed) return this.selectedSession ? "ready" : "idle"
            const item = this.sessionIndex.find(row => row.index === this.effectiveSessionIndex)
            if (!item) return "idle"
            if (this.selectedSession) return "ready"
            return this.detailErrors.has(item.sessionId) ? "error" : "loading"
        },
        selectedDetailError(): string | null {
            const item = this.sessionIndex.find(row => row.index === this.effectiveSessionIndex)
            return item ? (this.detailErrors.get(item.sessionId) ?? null) : null
        },
        hasData(state): boolean {
            return state.eventCount > 0 || state.sessionIndex.length > 0
        },
        sessionOptions(): LogAnalysisSessionOption[] {
            if (this.indexed) {
                return this.sessionIndex.map(item => ({
                    index: item.index,
                    sessionId: item.sessionId,
                    label: item.label,
                    time: item.time,
                    place: item.info.dungeonName ?? item.info.gameName ?? item.info.hardBoss?.name ?? item.info.mapName ?? item.label,
                }))
            }
            return this.sessions.map((session, index) => ({
                index,
                sessionId: String(index),
                label: session.label || `#${index + 1}`,
                time: session.settleT ?? session.end,
                place:
                    session.info.dungeonName ??
                    session.info.gameName ??
                    session.info.hardBoss?.name ??
                    session.info.mapName ??
                    session.label,
            }))
        },
    },
    actions: {
        /**
         * 开始监听日志文件；成功后清空旧数据并等待后端分包。
         * @param path 日志文件路径，缺省使用游戏目录下的 EM.log
         * @param fromStart 是否从头解析，缺省沿用设置
         * @returns 是否成功发起监听
         */
        async start(path?: string, fromStart?: boolean): Promise<boolean> {
            this.lastError = null
            let epoch = this.dataEpoch
            try {
                const target = (path ?? this.logPath).trim()
                if (!target) {
                    this.lastError = "未配置游戏路径，无法定位日志文件"
                    return false
                }
                await this.initListeners()
                this.reset()
                this.ledgerFrom = null
                this.starting = true
                this.running = true
                this.stopRequested = false
                this.sourceId = null
                this.generation = 0
                this.lastResetGeneration = null
                epoch = this.dataEpoch
                const info = await startLogAnalysis(target, fromStart ?? this.fromStart)
                if (epoch !== this.dataEpoch) return false
                this.sourceId = info.sourceId ?? null
                this.generation = info.generation ?? 0
                this.starting = false
                this.running = !this.stopRequested
                // 只同步开始监听之后的新事件；历史回放与已由官方管道落库的数据不重复写
                this.ledgerFrom = info.startedAt * 1000 - 2000
                this.status = {
                    running: this.running,
                    path: info.path,
                    bytesRead: 0,
                    linesRead: 0,
                    fileSize: info.fileSize,
                    startedAt: info.startedAt,
                    error: null,
                    sourceId: info.sourceId,
                    generation: info.generation,
                    mode: info.mode ?? "full",
                    phase: info.mode === "indexed" ? "indexing" : "live",
                }
                for (const message of pendingMessages.splice(0)) this.dispatchMessage(message)
                return true
            } catch (error) {
                if (epoch !== this.dataEpoch) return false
                this.running = false
                this.starting = false
                pendingMessages.length = 0
                this.status = null
                this.lastError = error instanceof Error ? error.message : String(error)
                return false
            }
        },
        /**
         * 载入指定日志文件（强制从头解析），用于查看历史日志或备份文件。
         * @param path 用户选择的日志文件路径
         * @returns 是否成功发起监听
         */
        async openFile(path: string): Promise<boolean> {
            return this.start(path, true)
        },
        /** 记录一次前端错误（如文件选择失败），供错误提示条展示。 */
        reportError(message: string) {
            this.lastError = message
        },
        /** 停止监听；保留已收到的事件与状态，便于停止后继续查看。 */
        async stop(): Promise<boolean> {
            try {
                this.stopRequested = true
                await stopLogAnalysis()
                this.running = false
                if (this.status) this.status = { ...this.status, running: false }
                return true
            } catch (error) {
                this.lastError = error instanceof Error ? error.message : String(error)
                return false
            }
        },
        /** 清空原始事件与会话选择（文件截断时由后端 lifecycle reset 触发）。 */
        reset() {
            this.dataEpoch++
            this.starting = false
            pendingMessages.length = 0
            detailRequests.clear()
            waitingDetails.clear()
            indexRequests.clear()
            logEvents.length = 0
            dungeonNames.clear()
            this.eventCount = 0
            this.sessions = []
            this.indexSnapshot = null
            this.sessionIndex = []
            this.sessionDetails.clear()
            this.detailLoading.clear()
            this.detailErrors.clear()
            this.selectedSessionId = null
            this.analysisError = null
            this.selectedSessionIndex = -1
            if (analysisTimer !== null) {
                window.clearTimeout(analysisTimer)
                analysisTimer = null
            }
            if (recentTimer !== null) {
                window.clearTimeout(recentTimer)
                recentTimer = null
            }
            lastAnalysisAt = 0
        },
        dispatchMessage(message: IncomingMessage) {
            switch (message.kind) {
                case "batch":
                    this.applyBatch(message.value)
                    break
                case "status":
                    this.applyStatus(message.value)
                    break
                case "lifecycle":
                    this.applyLifecycle(message.value)
                    break
                case "index":
                    this.applyIndex(message.value)
                    break
                case "detail":
                    this.applyDetail(message.value)
                    break
            }
        },
        acceptMessage(message: IncomingMessage, authoritative = false): boolean {
            if (this.starting) {
                pendingMessages.push(message)
                return false
            }
            const { sourceId, generation } = message.value
            if (!sourceId) return this.sourceId === null
            if (this.sourceId === null) {
                if (!authoritative) return false
                this.sourceId = sourceId
                this.generation = generation ?? 0
            }
            return sourceId === this.sourceId && (generation ?? 0) === this.generation
        },
        /** 追加分包事件并同步状态计数；超过滚动上限时丢弃最旧事件。 */
        applyBatch(batch: LogBatch) {
            if (!this.acceptMessage({ kind: "batch", value: batch })) return
            if (batch.events.length) {
                if (!this.indexed) {
                    logEvents.push(...batch.events)
                    if (logEvents.length > MAX_EVENTS + EVENT_TRIM_SLACK) logEvents.splice(0, logEvents.length - MAX_EVENTS)
                    this.eventCount = logEvents.length
                }
                try {
                    if (!batch.historical) this.publishToLedger(batch.events)
                    else for (const event of batch.events) collectLogDungeonName(dungeonNames, event)
                } catch (error) {
                    // 账本写入失败不能影响日志分析本身
                    console.error("日志事件同步到狩月账本失败", error)
                }
                if (!this.indexed) this.touchAnalysis()
            }
            let path = this.status?.path ?? null
            if (!path) {
                // 游戏 store 异常时不能阻断事件接收，状态栏路径允许留空
                try {
                    path = this.logPath || null
                } catch {
                    path = null
                }
            }
            this.status = {
                ...this.status,
                running: this.running,
                path,
                bytesRead: batch.bytesRead,
                linesRead: batch.linesRead,
                fileSize: batch.fileSize,
                startedAt: this.status?.startedAt ?? null,
                error: this.status?.error ?? null,
                sourceId: batch.sourceId ?? this.status?.sourceId,
                generation: batch.generation ?? this.status?.generation,
            }
        },
        applyIndex(snapshot: LogIndexSnapshot) {
            if (!this.acceptMessage({ kind: "index", value: snapshot })) return
            const previous = this.indexSnapshot
            const revision = snapshot.revision ?? snapshot.contextVersion
            const previousRevision = previous?.revision ?? previous?.contextVersion
            if (previous && (revision <= (previousRevision ?? 0) || snapshot.contextVersion < previous.contextVersion)) return
            if (snapshot.appendContext) {
                const predecessor = snapshot.previousRevision ?? snapshot.previousContextVersion
                if (!previous || predecessor !== previousRevision || snapshot.previousContextVersion !== previous.contextVersion) {
                    void this.refreshIndex()
                    return
                }
                snapshot = {
                    ...snapshot,
                    appendContext: false,
                    context:
                        snapshot.contextVersion === previous.contextVersion
                            ? previous.context
                            : {
                                  events: previous.context.events.concat(snapshot.context.events),
                                  skills: snapshot.context.skills,
                              },
                }
            } else if (previous && snapshot.contextVersion === previous.contextVersion) {
                snapshot = { ...snapshot, context: previous.context }
            }
            this.indexSnapshot = markRaw(snapshot)
            this.sessionIndex = markRaw(snapshot.sessions.map(segment => buildIndexedSessionSummary(segment, snapshot.context)))
            for (const [id, cached] of this.sessionDetails) {
                const item = this.sessionIndex.find(row => row.sessionId === id)
                if (!item || cached.version !== item.version) {
                    this.sessionDetails.delete(id)
                    this.detailErrors.delete(id)
                } else if (cached.contextVersion !== snapshot.contextVersion) {
                    const segment = snapshot.sessions.find(value => value.sessionId === id)
                    if (segment) this.applyDetail({ ...cached.payload, contextVersion: snapshot.contextVersion, segment })
                }
            }
            for (const id of this.detailErrors.keys()) {
                const before = previous?.sessions.find(item => item.sessionId === id)
                const after = snapshot.sessions.find(item => item.sessionId === id)
                if (!after || before?.version !== after.version || previous?.contextVersion !== snapshot.contextVersion)
                    this.detailErrors.delete(id)
            }
            if (this.selectedSessionId && !this.sessionIndex.some(item => item.sessionId === this.selectedSessionId))
                this.selectedSessionId = null
            for (const event of snapshot.context.events) collectLogDungeonName(dungeonNames, event)
            for (const [key, pending] of waitingDetails) {
                const detail = pending.value
                const item = this.sessionIndex.find(row => row.sessionId === detail.sessionId)
                if (detail.contextVersion < snapshot.contextVersion) waitingDetails.delete(key)
                if (
                    pending.observedRevision <= revision &&
                    detail.contextVersion === snapshot.contextVersion &&
                    item?.version === detail.version
                ) {
                    waitingDetails.delete(key)
                    this.applyDetail(detail)
                }
            }
            this.trimDetailCache()
            if (this.status?.phase === "live") this.touchRecentDetails()
        },
        applyDetail(detail: LogSessionDetail) {
            if (!this.acceptMessage({ kind: "detail", value: detail })) return
            const snapshot = this.indexSnapshot
            const item = this.sessionIndex.find(row => row.sessionId === detail.sessionId)
            if (
                !snapshot ||
                detail.contextVersion > snapshot.contextVersion ||
                (detail.contextVersion === snapshot.contextVersion && (!item || detail.version !== item.version))
            ) {
                const key = JSON.stringify([detail.sourceId, detail.generation, detail.sessionId, detail.contextVersion, detail.version])
                waitingDetails.set(key, { value: detail, observedRevision: snapshot?.revision ?? snapshot?.contextVersion ?? 0 })
                if (waitingDetails.size > 8) {
                    const first = waitingDetails.keys().next().value
                    if (first) waitingDetails.delete(first)
                }
                return
            }
            if (!snapshot || !item || item.version !== detail.version || snapshot.contextVersion !== detail.contextVersion) return
            const cached = this.sessionDetails.get(detail.sessionId)
            if (cached?.version === detail.version && cached.contextVersion === detail.contextVersion) return
            try {
                const value = markRaw(analyzeIndexedSession(detail, snapshot.context))
                const payload = markRaw({ ...detail, context: undefined })
                this.sessionDetails.set(
                    detail.sessionId,
                    markRaw({
                        value,
                        payload,
                        version: detail.version,
                        contextVersion: detail.contextVersion,
                        bytes: estimateDetailBytes(detail.events),
                        events: detail.events.length,
                        usedAt: cached?.version === detail.version ? cached.usedAt : ++cacheClock,
                    })
                )
                this.detailErrors.delete(detail.sessionId)
                this.trimDetailCache()
            } catch (error) {
                this.detailErrors.set(detail.sessionId, error instanceof Error ? error.message : String(error))
            }
        },
        async refreshIndex(): Promise<void> {
            const sourceId = this.sourceId
            const generation = this.generation
            const epoch = this.dataEpoch
            if (!sourceId) return
            const key = JSON.stringify([epoch, sourceId, generation])
            const existing = indexRequests.get(key)
            if (existing) return existing
            const request = (async () => {
                try {
                    const snapshot = await getLogAnalysisIndex(sourceId, generation)
                    if (epoch === this.dataEpoch && sourceId === this.sourceId && generation === this.generation && snapshot)
                        this.applyIndex(snapshot)
                } catch (error) {
                    if (epoch === this.dataEpoch && sourceId === this.sourceId && generation === this.generation)
                        this.lastError = error instanceof Error ? error.message : String(error)
                }
            })()
            indexRequests.set(key, request)
            void request.then(() => {
                if (indexRequests.get(key) === request) indexRequests.delete(key)
            })
            return request
        },
        trimDetailCache() {
            const pinned = new Set(this.sessionIndex.slice(-3).map(item => item.sessionId))
            const history = [...this.sessionDetails].filter(([id]) => !pinned.has(id)).sort((a, b) => a[1].usedAt - b[1].usedAt)
            let bytes = history.reduce((total, [, cached]) => total + cached.bytes, 0)
            while (history.length > HISTORY_CACHE_COUNT || bytes > HISTORY_CACHE_BYTES) {
                const index = history.findIndex(([id]) => id !== this.selectedSessionId)
                if (index < 0) break
                const [oldest] = history.splice(index, 1)
                if (!oldest) break
                bytes -= oldest[1].bytes
                this.sessionDetails.delete(oldest[0])
            }
            if (this.indexed) this.eventCount = [...this.sessionDetails.values()].reduce((total, cached) => total + cached.events, 0)
        },
        ensureRecentDetails() {
            for (const item of this.sessionIndex.slice(-3)) {
                if (!this.detailErrors.has(item.sessionId)) void this.loadSessionDetail(item.sessionId)
            }
            if (this.selectedSessionId && !this.detailErrors.has(this.selectedSessionId))
                void this.loadSessionDetail(this.selectedSessionId)
        },
        touchRecentDetails() {
            if (recentTimer !== null) return
            recentTimer = window.setTimeout(() => {
                recentTimer = null
                if (this.indexSnapshot) this.ensureRecentDetails()
            }, RECENT_FALLBACK_MS)
        },
        async loadSessionDetail(sessionId?: string): Promise<boolean> {
            const item = sessionId
                ? this.sessionIndex.find(row => row.sessionId === sessionId)
                : this.sessionIndex.find(row => row.index === this.effectiveSessionIndex)
            const snapshot = this.indexSnapshot
            if (!item || !snapshot || !this.sourceId) return false
            const cached = this.sessionDetails.get(item.sessionId)
            if (cached?.version === item.version && cached.contextVersion === snapshot.contextVersion) {
                cached.usedAt = ++cacheClock
                return true
            }
            const epoch = this.dataEpoch
            const key = JSON.stringify([epoch, this.sourceId, this.generation, item.sessionId, item.version, snapshot.contextVersion])
            const existing = detailRequests.get(key)
            if (existing) return existing
            this.detailLoading.add(item.sessionId)
            this.detailErrors.delete(item.sessionId)
            const current = () =>
                epoch === this.dataEpoch &&
                this.indexSnapshot?.contextVersion === snapshot.contextVersion &&
                this.sourceId === snapshot.sourceId &&
                this.generation === snapshot.generation &&
                this.sessionIndex.some(row => row.sessionId === item.sessionId && row.version === item.version)
            const request = (async () => {
                try {
                    const detail = await readLogAnalysisSession(snapshot.sourceId, snapshot.generation, item.sessionId)
                    if (!current()) return false
                    this.applyDetail(detail)
                    return this.sessionDetails.has(item.sessionId)
                } catch (error) {
                    if (current()) this.detailErrors.set(item.sessionId, error instanceof Error ? error.message : String(error))
                    return false
                } finally {
                    if (current()) this.detailLoading.delete(item.sessionId)
                }
            })()
            detailRequests.set(key, request)
            void request.then(() => {
                if (detailRequests.get(key) === request) detailRequests.delete(key)
            })
            return request
        },
        /** 跑一次派生分析；异常只记录，不打断后续分包。 */
        runAnalysis() {
            if (this.indexed) return
            try {
                this.sessions = markRaw(analyzeLog(logEvents))
                this.analysisError = null
            } catch (error) {
                this.analysisError = t("log-analysis.analysis_failed", {
                    message: error instanceof Error ? error.message : String(error),
                })
                console.error("日志分析失败", error)
            }
        },
        /** 节流重算会话：分包很快时不重复跑整份日志的派生分析。 */
        touchAnalysis() {
            const now = Date.now()
            const wait = ANALYSIS_THROTTLE_MS - (now - lastAnalysisAt)
            if (wait <= 0) {
                if (analysisTimer !== null) {
                    window.clearTimeout(analysisTimer)
                    analysisTimer = null
                }
                lastAnalysisAt = now
                this.runAnalysis()
                return
            }
            if (analysisTimer !== null) return
            analysisTimer = window.setTimeout(() => {
                analysisTimer = null
                lastAnalysisAt = Date.now()
                this.runAnalysis()
            }, wait)
        },
        /**
         * 把开始监听后的新事件映射为账本事件；掉落与副本完成由账本按指纹 + 时间去重。
         * @param events 本批事件
         */
        publishToLedger(events: LogEvent[]) {
            // 副本名要连历史回放一起收集，后续实时事件才能带上名字
            const target = this.feedLedger ? this.ledgerFrom : null
            if (target === null) {
                for (const event of events) collectLogDungeonName(dungeonNames, event)
                return
            }
            const mapped: AfkEvent[] = []
            for (const event of events) {
                collectLogDungeonName(dungeonNames, event)
                // 日志行时间戳本身就是 UTC epoch 秒，直接换成毫秒即可与管道同基
                const receivedAt = Math.round(event.t * 1000)
                if (receivedAt < target) continue
                const afkEvent = logEventToAfkEvent(event, dungeonNames, receivedAt)
                if (afkEvent) mapped.push(afkEvent)
            }
            if (mapped.length) useAfkLedgerStore().recordMany(mapped, false)
        },
        /** 应用状态事件（每秒心跳），同时恢复页面刷新后的运行态。 */
        applyStatus(status: LogAnalysisStatus) {
            if (!this.starting && status.sourceId === this.sourceId && (status.generation ?? 0) > this.generation) {
                this.reset()
                this.generation = status.generation ?? 0
                this.lastResetGeneration = this.generation
            }
            if (!this.acceptMessage({ kind: "status", value: status }, true)) return
            this.status = status
            this.running = status.running
            if (status.running && this.ledgerFrom === null && status.startedAt !== null) this.ledgerFrom = status.startedAt * 1000 - 2000
            if (status.error) this.lastError = status.error
            if (status.mode === "indexed" && status.phase === "live" && this.indexSnapshot) this.touchRecentDetails()
        },
        /** 应用生命周期事件：reset 清空数据，error 记录并停止，started/stopped 同步运行态。 */
        applyLifecycle(lifecycle: LogAnalysisLifecycleEvent) {
            if (
                !this.starting &&
                lifecycle.state === "reset" &&
                lifecycle.sourceId === this.sourceId &&
                (lifecycle.generation ?? 0) > this.generation
            ) {
                this.reset()
                this.generation = lifecycle.generation ?? 0
                this.lastResetGeneration = this.generation
                if (this.status) this.status = { ...this.status, bytesRead: 0, linesRead: 0, generation: this.generation }
            }
            if (!this.acceptMessage({ kind: "lifecycle", value: lifecycle }, lifecycle.state === "started")) return
            switch (lifecycle.state) {
                case "started":
                    this.running = true
                    this.lastError = null
                    break
                case "stopped":
                    this.running = false
                    if (this.status) this.status = { ...this.status, running: false }
                    if (this.indexSnapshot) this.ensureRecentDetails()
                    break
                case "reset":
                    if (lifecycle.generation !== undefined && lifecycle.generation === this.lastResetGeneration) break
                    this.reset()
                    this.lastResetGeneration = lifecycle.generation ?? null
                    if (this.status) this.status = { ...this.status, bytesRead: 0, linesRead: 0, generation: this.generation }
                    break
                case "error":
                    this.running = false
                    this.lastError = lifecycle.message ?? lifecycle.reason ?? "日志分析出错"
                    if (this.status) this.status = { ...this.status, running: false, error: this.lastError }
                    break
            }
        },
        /** 幂等注册三路事件监听（组件卸载不取消），注册后补拉一次当前状态。 */
        async initListeners(): Promise<void> {
            if (!env.isApp || listenersReady) return
            if (!listenersPromise) {
                listenersPromise = (async () => {
                    try {
                        unlistenFns.push(
                            await onLogAnalysisIndex(snapshot => {
                                this.applyIndex(snapshot)
                            })
                        )
                        unlistenFns.push(
                            await onLogAnalysisDetail(detail => {
                                this.applyDetail(detail)
                            })
                        )
                        unlistenFns.push(
                            await onLogAnalysisBatch(batch => {
                                this.applyBatch(batch)
                            })
                        )
                        unlistenFns.push(
                            await onLogAnalysisStatus(status => {
                                this.applyStatus(status)
                            })
                        )
                        unlistenFns.push(
                            await onLogAnalysisLifecycle(lifecycle => {
                                this.applyLifecycle(lifecycle)
                            })
                        )
                        listenersReady = true
                    } catch (error) {
                        for (const unlisten of unlistenFns.splice(0)) unlisten()
                        throw error
                    } finally {
                        listenersPromise = null
                    }
                    try {
                        const epoch = this.dataEpoch
                        const status = await getLogAnalysisStatus()
                        if (epoch !== this.dataEpoch) return
                        this.applyStatus(status)
                        if (status.mode === "indexed" && status.sourceId && status.generation !== undefined) {
                            const indexEpoch = this.dataEpoch
                            const snapshot = await getLogAnalysisIndex(status.sourceId, status.generation)
                            if (snapshot && indexEpoch === this.dataEpoch) this.applyIndex(snapshot)
                        }
                    } catch (error) {
                        console.error("读取日志分析状态失败", error)
                    }
                })()
            }
            const pending = listenersPromise
            await pending
        },
        /** 切换会话；非整数或越界由 effectiveSessionIndex 回落到「最新」。 */
        selectSession(index: number) {
            if (this.indexed) {
                const item = this.sessionIndex.find(row => row.index === index)
                this.selectedSessionId = item?.sessionId ?? null
                this.trimDetailCache()
                void this.loadSessionDetail(item?.sessionId)
                return
            }
            this.selectedSessionIndex = Number.isInteger(index) && index >= 0 ? index : -1
        },
    },
})
