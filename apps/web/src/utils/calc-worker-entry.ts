import { type CalcLogMessage, type CalcResponse, type CalcWorkerRequest, handleCalcRequest } from "@/data/Calc.worker"
import { takeWasmSessionSetupMs } from "@/data/CalcWasm"
import { installWorkerMessageHandler } from "@/data/worker-message-buffer"
import type { CalcAffixIncomeRequest, CalcAutoGearRequest, CalcGearIncomeRequest, CalcPageEvalRequest } from "./calc-worker"
import { computePageEval } from "./page-eval"
import { computeAffixIncomes } from "./transcend-gear/affix-income-core"
import { runAutoGear } from "./transcend-gear/auto-gear-task"
import { computeGearIncomes } from "./transcend-gear/income-core"

/**
 * 统一计算 worker 入口：构筑求值 / 收益 / 自动配装 / 升华装备生成与装备收益共用同一线程、
 * 同一份数据模块与同一个 wasm 实例，避免每个 worker 各打包一份构筑依赖。
 * `@/data/Calc.worker` 导入时会先注册自己的消息入口，本文件随后覆盖为组合分派。
 */

/** 扩展请求的统一响应：计时、错误归一化与结果字段回传（`excludedMs` 为一次性建表开销） */
async function respondExtension(id: number, compute: () => Promise<{ fields: Partial<CalcResponse>; excludedMs?: number }>) {
    const startedAt = performance.now()
    try {
        const { fields, excludedMs } = await compute()
        self.postMessage({
            id,
            type: "result",
            ...fields,
            elapsedMs: performance.now() - startedAt - (excludedMs ?? 0),
        } satisfies CalcResponse)
    } catch (cause) {
        self.postMessage({ id, type: "result", error: cause instanceof Error ? cause.message : String(cause) } satisfies CalcResponse)
    }
}

/** 升华装备收益：装配与求值全部在 worker 内（wasm 批量优先，模块不可用时 TS 回退） */
function handleGearIncome(request: CalcGearIncomeRequest) {
    const { id, ...input } = request
    return respondExtension(id, async () => ({ fields: { gearIncome: await computeGearIncomes(input) } }))
}

/** 词缀 BUFF 载荷收益：词缀折算、基准与全部候选探针全部在 worker 内完成 */
function handleAffixIncome(request: CalcAffixIncomeRequest) {
    const { id, ...input } = request
    return respondExtension(id, async () => ({ fields: { affixIncome: await computeAffixIncomes(input) } }))
}

/** 升华装备生成：进度日志逐行回传，结果与引擎一并返回 */
function handleAutoGear(request: CalcAutoGearRequest) {
    const { id } = request
    return respondExtension(id, async () => {
        const result = await runAutoGear(request.contexts, message => {
            self.postMessage({ id, type: "log", message } satisfies CalcLogMessage)
        })
        // 生成会话建表是一次性开销：随本次响应单独上报，不计入请求耗时（避免重复记账）
        const wasmSetupMs = takeWasmSessionSetupMs()
        return {
            fields: { gearGroups: result.groups, engine: result.engine, ...(wasmSetupMs === undefined ? {} : { wasmSetupMs }) },
            excludedMs: wasmSetupMs,
        }
    })
}

/** 构筑页求值包：全部收敛 / 展示求值在 worker 内一次性完成，回包为纯数据 */
function handlePageEval(request: CalcPageEvalRequest) {
    const { id, ...input } = request
    return respondExtension(id, async () => ({ fields: { pageEval: computePageEval(input) } }))
}

installWorkerMessageHandler(
    (
        event: MessageEvent<CalcWorkerRequest | CalcAutoGearRequest | CalcGearIncomeRequest | CalcAffixIncomeRequest | CalcPageEvalRequest>
    ) => {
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
        if (request.kind === "pageEval") {
            void handlePageEval(request)
            return
        }
        handleCalcRequest(request)
    }
)
