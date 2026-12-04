import { type CalcLogMessage, type CalcResponse, type CalcWorkerRequest, handleCalcRequest } from "@/data/Calc.worker"
import { takeWasmSessionSetupMs } from "@/data/CalcWasm"
import { installWorkerMessageHandler } from "@/data/worker-message-buffer"
import type { CalcAffixIncomeRequest, CalcAutoGearRequest, CalcGearIncomeRequest } from "./calc-worker"
import { computeAffixIncomes } from "./transcend-gear/affix-income-core"
import { runAutoGear } from "./transcend-gear/auto-gear-task"
import { computeGearIncomes } from "./transcend-gear/income-core"

/**
 * 统一计算 worker 入口：构筑求值 / 收益 / 自动配装 / 升华装备生成与装备收益共用同一线程、
 * 同一份数据模块与同一个 wasm 实例，避免每个 worker 各打包一份构筑依赖。
 * `@/data/Calc.worker` 导入时会先注册自己的消息入口，本文件随后覆盖为组合分派。
 */

/**
 * 处理升华装备收益请求：装配与求值全部在 worker 内（wasm 批量优先，模块不可用时 TS 回退）。
 * @param request 收益请求（宿主设置 + 基准 / 候选装备组）
 */
async function handleGearIncome(request: CalcGearIncomeRequest) {
    const { id, ...input } = request
    const startedAt = performance.now()
    try {
        const result = await computeGearIncomes(input)
        self.postMessage({
            id,
            type: "result",
            gearIncome: result,
            elapsedMs: performance.now() - startedAt,
        } satisfies CalcResponse)
    } catch (cause) {
        self.postMessage({
            id,
            type: "result",
            error: cause instanceof Error ? cause.message : String(cause),
        } satisfies CalcResponse)
    }
}

/**
 * 处理词缀 BUFF 载荷收益请求：词缀折算、基准与全部候选探针全部在 worker 内完成。
 * @param request 收益请求（宿主设置 + 词缀形态列表）
 */
async function handleAffixIncome(request: CalcAffixIncomeRequest) {
    const { id, ...input } = request
    const startedAt = performance.now()
    try {
        const result = await computeAffixIncomes(input)
        self.postMessage({
            id,
            type: "result",
            affixIncome: result,
            elapsedMs: performance.now() - startedAt,
        } satisfies CalcResponse)
    } catch (cause) {
        self.postMessage({
            id,
            type: "result",
            error: cause instanceof Error ? cause.message : String(cause),
        } satisfies CalcResponse)
    }
}

/**
 * 处理升华装备生成请求：进度日志逐行回传，结果与引擎一并返回。
 * @param request 生成请求（纯数据上下文）
 */
async function handleAutoGear(request: CalcAutoGearRequest) {
    const { id } = request
    const startedAt = performance.now()
    try {
        const result = await runAutoGear(request.contexts, message => {
            self.postMessage({ id, type: "log", message } satisfies CalcLogMessage)
        })
        // 生成会话建表是一次性开销：随本次响应单独上报，不计入请求耗时（避免重复记账）
        const wasmSetupMs = takeWasmSessionSetupMs()
        self.postMessage({
            id,
            type: "result",
            gearGroups: result.groups,
            engine: result.engine,
            elapsedMs: performance.now() - startedAt - (wasmSetupMs ?? 0),
            ...(wasmSetupMs === undefined ? {} : { wasmSetupMs }),
        } satisfies CalcResponse)
    } catch (cause) {
        self.postMessage({
            id,
            type: "result",
            error: cause instanceof Error ? cause.message : String(cause),
        } satisfies CalcResponse)
    }
}

installWorkerMessageHandler(
    (event: MessageEvent<CalcWorkerRequest | CalcAutoGearRequest | CalcGearIncomeRequest | CalcAffixIncomeRequest>) => {
        const request = event.data
        if (request.kind === "autoGear") {
            void handleAutoGear(request)
            return
        }
        if (request.kind === "gearIncome") {
            void handleGearIncome(request)
            return
        }
        if (request.kind === "affixIncome") {
            void handleAffixIncome(request)
            return
        }
        handleCalcRequest(request)
    }
)
