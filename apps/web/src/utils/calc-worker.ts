import type {
    CalcAutobuildRequest,
    CalcBuildEvaluation,
    CalcBuildPanels,
    CalcEvaluateRequest,
    CalcIncomeRequest,
    CalcPanelsRequest,
    CalcResponse,
    CalcTargetValuesRequest,
    CalcTraceIncomeRequest,
    CalcWorkerMessage,
} from "@/data/Calc.worker"
import { registerDataPackHydrationCallback } from "@/utils/data-pack/data-pack-bridge"
import { recordWorkerRequest } from "@/utils/nodeEditorPerf"
import type { PageEvalInput, PageEvalResult } from "@/utils/page-eval"
import type { AffixIncomeComputeRequest } from "@/utils/transcend-gear/affix-income-core"
import type { AutoGearContext } from "@/utils/transcend-gear/auto-gear-materialize"
import type { GearIncomeComputeRequest } from "@/utils/transcend-gear/income-core"

/** 升华装备生成请求：与构筑求值共用同一个 worker，`handleCalcRequest` 不处理此类型 */
export interface CalcAutoGearRequest {
    id: number
    kind: "autoGear"
    contexts: AutoGearContext[]
}

/** 升华装备收益请求：与构筑求值共用同一个 worker，`handleCalcRequest` 不处理此类型 */
export interface CalcGearIncomeRequest extends GearIncomeComputeRequest {
    id: number
    kind: "gearIncome"
}

/** 词缀 BUFF 载荷收益请求：与构筑求值共用同一个 worker，`handleCalcRequest` 不处理此类型 */
export interface CalcAffixIncomeRequest extends AffixIncomeComputeRequest {
    id: number
    kind: "affixIncome"
}

/** 构筑页求值包请求：页面全部重型求值（收敛属性 / 目标值 / DOT / 展示值）一次性完成 */
export interface CalcPageEvalRequest extends PageEvalInput {
    id: number
    kind: "pageEval"
}

type PendingRequest = {
    resolve: (data: CalcResponse) => void
    reject: (error: Error) => void
    onLog?: (message: string) => void
}

let worker: Worker | null = null
const pendingRequests = new Map<number, PendingRequest>()
let requestId = 0
let warmedUp = false

function getWorker(): Worker {
    if (!worker) {
        worker = new Worker(new URL("./calc-worker-entry.ts", import.meta.url), { type: "module" })
        worker.onmessage = (event: MessageEvent<CalcWorkerMessage>) => {
            const data = event.data
            const entry = pendingRequests.get(data.id)
            if (!entry) return
            if (data.type === "log") {
                entry.onLog?.(data.message)
                return
            }
            pendingRequests.delete(data.id)
            if (data.error) entry.reject(new Error(data.error))
            else entry.resolve(data)
        }
        worker.onerror = () => resetCalcWorker()
    }
    return worker
}

/**
 * 重置共享 worker 并拒绝全部未完成请求（worker 崩溃恢复 / 测试隔离）。
 * 装备生成超时只拒绝自身请求，不调用本函数——终止 worker 会连带中止其它在途计算。
 * @param error 拒绝原因
 */
export function resetCalcWorker(error = new Error("计算 worker 出错，已重置（下次调用重建）")): void {
    worker?.terminate()
    worker = null
    for (const entry of pendingRequests.values()) entry.reject(error)
    pendingRequests.clear()
}

export type CalcRequest =
    | CalcAutobuildRequest
    | CalcIncomeRequest
    | CalcTraceIncomeRequest
    | CalcTargetValuesRequest
    | CalcEvaluateRequest
    | CalcPanelsRequest
    | CalcAutoGearRequest
    | CalcGearIncomeRequest
    | CalcAffixIncomeRequest
    | CalcPageEvalRequest

type CalcRequestInput =
    | Omit<CalcAutobuildRequest, "id">
    | Omit<CalcIncomeRequest, "id">
    | Omit<CalcTraceIncomeRequest, "id">
    | Omit<CalcTargetValuesRequest, "id">
    | Omit<CalcEvaluateRequest, "id">
    | Omit<CalcPanelsRequest, "id">
    | Omit<CalcAutoGearRequest, "id">
    | Omit<CalcGearIncomeRequest, "id">
    | Omit<CalcAffixIncomeRequest, "id">
    | Omit<CalcPageEvalRequest, "id">

/** 请求关联信息：性能面板按节点归集 worker 调用 */
export interface CalcRequestMeta {
    nodeId?: string
    nodeType?: string
}

/**
 * 提交一次构筑求值（节点编辑器使用）：走 wasm worker；仅 wasm 模块不可用时 worker 内部走 TS，
 * 执行失败按错误上报（不回退 TS）。
 * @param payload 角色 id、完整配置与可选目标函数覆盖
 * @param meta 关联节点（性能面板归集用）
 * @returns 属性 / 武器面板 / 目标值 / 伤害明细
 */
export function requestBuildEvaluation(
    payload: Omit<CalcEvaluateRequest, "id" | "kind">,
    meta?: CalcRequestMeta
): Promise<CalcBuildEvaluation> {
    return postCalcRequest({ ...payload, kind: "evaluate" }, undefined, meta).then(data => {
        if (!data.evaluation) throw new Error(data.error || "构筑求值无结果")
        return data.evaluation
    })
}

/**
 * 提交一次面板请求（节点编辑器使用）：只算属性 / 武器面板，不触发目标函数与伤害求值。
 * @param payload 角色 id、完整配置与需要的面板类型（同一构筑一次批量计算）
 * @param meta 关联节点（性能面板归集用）
 * @returns 面板键 → 属性表
 */
export function requestBuildPanels(payload: Omit<CalcPanelsRequest, "id" | "kind">, meta?: CalcRequestMeta): Promise<CalcBuildPanels> {
    return postCalcRequest({ ...payload, kind: "panels" }, undefined, meta).then(data => {
        if (!data.panels) throw new Error(data.error || "面板求值无结果")
        return data.panels
    })
}

/**
 * 提交一次构筑页求值包计算：页面全部重型求值在 worker 内一次性完成。
 * @param payload 角色 id、完整配置与可选背包特效快照 / 时间线（纯数据）
 * @returns 求值包（纯数据）
 */
export function requestPageEval(payload: Omit<CalcPageEvalRequest, "id" | "kind">): Promise<PageEvalResult> {
    return postCalcRequest({ ...payload, kind: "pageEval" }).then(data => {
        if (!data.pageEval) throw new Error(data.error || "构筑页求值包无结果")
        return data.pageEval as PageEvalResult
    })
}

/**
 * 向 worker 提交一次请求：记录请求耗时与引擎（性能面板）。
 * @param message 请求体（不含 id）
 * @param onLog 日志回调（自动配装等长任务）
 * @param meta 关联节点
 * @returns worker 响应
 */
export function postCalcRequest(message: CalcRequestInput, onLog?: (text: string) => void, meta?: CalcRequestMeta): Promise<CalcResponse> {
    const target = getWorker()
    const id = ++requestId
    const startedAt = performance.now()
    const kind = message.kind ?? "income"
    // 优先用 worker 回传的处理耗时：排除消息排队与 worker 冷启动加载时间
    const finish = (engine?: string, status: "ok" | "error" = "ok", elapsedMs?: number) =>
        recordWorkerRequest(kind, elapsedMs ?? performance.now() - startedAt, { ...meta, engine, status })
    return new Promise<CalcResponse>((resolve, reject) => {
        pendingRequests.set(id, {
            resolve: data => {
                // wasm 建表是会话级一次性开销：单独记一笔，不摊到触发它的请求上
                if (data.wasmSetupMs !== undefined) recordWorkerRequest("wasm-init", data.wasmSetupMs, { ...meta, engine: "wasm" })
                finish(data.engine, "ok", data.elapsedMs)
                resolve(data)
            },
            reject: error => {
                finish(undefined, "error")
                reject(error)
            },
            onLog,
        })
        try {
            target.postMessage({ ...message, id })
        } catch (error) {
            pendingRequests.delete(id)
            finish(undefined, "error")
            reject(error instanceof Error ? error : new Error(String(error)))
        }
    })
}

/**
 * 提交一次带超时的请求：超时只拒绝本次请求，不终止共享 worker（终止会连带中止其它在途计算）。
 * @param message 请求体（不含 id）
 * @param timeoutMs 超时毫秒
 * @param timeoutMessage 超时错误文本
 * @param onLog 日志回调（自动配装等长任务）
 * @param meta 关联节点
 * @returns worker 响应
 */
export function postCalcRequestWithTimeout(
    message: CalcRequestInput,
    timeoutMs: number,
    timeoutMessage: string,
    onLog?: (text: string) => void,
    meta?: CalcRequestMeta
): Promise<CalcResponse> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs)
    })
    return Promise.race([postCalcRequest(message, onLog, meta), timeout]).finally(() => clearTimeout(timer))
}

export function warmCalcWorker(): void {
    if (warmedUp) return
    warmedUp = true
    const idle = (globalThis as { requestIdleCallback?: (cb: () => void) => void }).requestIdleCallback
    const run = () => {
        try {
            getWorker()
        } catch {
            warmedUp = false
        }
    }
    if (idle) idle(run)
    else setTimeout(run, 1000)
}

// 数据包换版本 / 新装包后主线程水合，但 worker 的数据是按 realm 各自水合的：
// 不重建的话旧 worker 会一直用加载时的数据。worker 未创建时重置是空操作，代价为零。
registerDataPackHydrationCallback(() => resetCalcWorker())
