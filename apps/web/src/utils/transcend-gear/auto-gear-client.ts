import { postCalcRequest } from "@/utils/calc-worker"
import type { AutoGearContext, TranscendGearGroupsPatch } from "./auto-gear"

/**
 * 升华装备生成客户端：与自动配装 / 收益计算共用全局计算 worker
 * （同一线程、同一份数据模块与 wasm 实例），主线程只收发纯数据与进度日志。
 */

/** 单次生成超时：整套多侧 × 逐槽分阶段搜索，正常远低于此值 */
const REQUEST_TIMEOUT_MS = 120_000

/** 生成结果：三组装备补丁 + 实际执行引擎 */
export interface AutoGearClientResult {
    patch: TranscendGearGroupsPatch
    engine?: "wasm" | "ts"
}

/**
 * 请求生成整套升华装备。
 * 超时只拒绝本次请求、不终止共享 worker（终止会连带中止页面其它在途计算）。
 * @param contexts 各参与侧上下文（宿主设置 / 装备组 / 角色 id）
 * @param onLog 逐阶段进度日志
 * @returns 三组装备组补丁与执行引擎
 */
export function requestAutoGear(contexts: readonly AutoGearContext[], onLog?: (message: string) => void): Promise<AutoGearClientResult> {
    let timer: number | undefined
    // Vue 响应式代理无法结构化克隆：统一转普通数据后再投递
    const request = postCalcRequest({ kind: "autoGear", contexts: JSON.parse(JSON.stringify(contexts)) as AutoGearContext[] }, onLog)
    const timeout = new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error("升华装备生成超时")), REQUEST_TIMEOUT_MS)
    })
    return Promise.race([request, timeout])
        .then(data => {
            const groups = data.gearGroups
            if (!groups) throw new Error(data.error || "升华装备生成失败")
            const patch: TranscendGearGroupsPatch = {}
            if (groups.main) patch.mainGear = groups.main
            if (groups.assist1) patch.assist1Gear = groups.assist1
            if (groups.assist2) patch.assist2Gear = groups.assist2
            return { patch, engine: data.engine }
        })
        .finally(() => clearTimeout(timer))
}
