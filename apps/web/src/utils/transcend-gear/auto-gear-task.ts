import type { AutoGearContext, AutoGearLog, AutoGearResult } from "./auto-gear-materialize"
import { generateAutoGearNative } from "./auto-gear-native"

/**
 * 升华装备生成任务：原生 `dobcc_autogear` 执行（执行错误原样上抛，不回退）。
 * 由统一计算 worker（`calc-worker-entry.ts`）调用，与构筑求值共用同一线程与 wasm 实例；
 * TS 参考实现（oracle）在 `auto-gear.ts`，只服务 parity 测试。
 */

/**
 * 执行整套生成（wasm）：搜索期间逐行推送日志；旧版 wasm 无回调时回放结果日志。
 * @param contexts 各侧上下文
 * @param log 日志回调
 * @returns 各侧装备组与日志
 */
export async function runAutoGear(
    contexts: readonly AutoGearContext[],
    log: AutoGearLog = () => {}
): Promise<AutoGearResult & { engine: "wasm" }> {
    let streamed = false
    const stream: AutoGearLog = line => {
        streamed = true
        log(line)
    }
    log("生成引擎：Rust（wasm）")
    const native = await generateAutoGearNative(contexts, stream)
    if (!streamed) for (const line of native.log) log(line)
    return { ...native, engine: "wasm" }
}
