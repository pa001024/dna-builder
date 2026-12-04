import { isWasmAutogearReady, WasmUnavailableError } from "@/data/CalcWasm"
import { type AutoGearContext, type AutoGearLog, type AutoGearResult, generateAutoGear } from "./auto-gear"
import { generateAutoGearNative } from "./auto-gear-native"

/**
 * 升华装备生成任务：原生 `dobcc_autogear` 优先，wasm 模块不可用时回退 TS 同算法实现。
 * 由统一计算 worker（`calc-worker-entry.ts`）调用，与构筑求值共用同一线程与 wasm 实例，
 * 不再单独打包一份构筑依赖。
 */

/**
 * 执行整套生成：原生引擎优先，wasm 模块不可用时整体回退 TS（执行错误原样上抛）。
 * @param contexts 各侧上下文
 * @param log 日志回调
 * @returns 各侧装备组与日志
 */
export async function runAutoGear(
    contexts: readonly AutoGearContext[],
    log: AutoGearLog = () => {}
): Promise<AutoGearResult & { engine: "wasm" | "ts" }> {
    let native: AutoGearResult | null = null
    // 原生引擎在 wasm 调用期间逐行推送日志；旧版 wasm 无回调时回放结果日志
    let streamed = false
    const stream: AutoGearLog = line => {
        streamed = true
        log(line)
    }
    log("正在准备生成引擎…")
    if (await isWasmAutogearReady()) {
        log("生成引擎：Rust（wasm）")
        try {
            native = await generateAutoGearNative(contexts, stream)
        } catch (cause) {
            if (!(cause instanceof WasmUnavailableError)) throw cause
        }
    }
    if (native) {
        if (!streamed) for (const line of native.log) log(line)
        return { ...native, engine: "wasm" }
    }
    log("生成引擎：TS（wasm 不可用，已回退）")
    return { ...(await generateAutoGear(contexts, log)), engine: "ts" }
}
