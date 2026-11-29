import { computeGearIncomes, type GearIncomeComputeRequest } from "./income-core"

/**
 * 升华装备收益 worker：请求只携带纯数据（宿主设置 + 基准 / 候选装备组），
 * 装配与求值在 worker 内完成（wasm 引擎优先，模块不可用时 TS 回退）。
 * 单个候选失败逐项返回，不静默丢弃；基准失败明确 error。
 */

export interface GearIncomeFailure {
    key: string
    error: string
}

export interface GearIncomeRequest extends GearIncomeComputeRequest {
    id: number
}

export interface GearIncomeResponse {
    id: number
    /** 基准团队目标合计 */
    baseline?: number
    /** key → 团队合计伤害差 */
    incomes?: Record<string, number>
    /** 无法计算的候选（key + 原因） */
    failures?: GearIncomeFailure[]
    /** 基准合计无法计算时的明确原因 */
    error?: string
    /** 口径标记：team = 目标函数卡启用侧合计；owner = 无启用侧时回退装备者自身侧 */
    target?: "team" | "owner"
}

// 纯函数可直接单测；仅 worker 环境注册消息处理
if (typeof self !== "undefined") {
    self.onmessage = (event: MessageEvent<GearIncomeRequest>) => {
        const { id, ...request } = event.data
        void computeGearIncomes(request)
            .then(result => {
                self.postMessage({ id, ...result } satisfies GearIncomeResponse)
            })
            .catch((cause: unknown) => {
                self.postMessage({ id, error: cause instanceof Error ? cause.message : String(cause) } satisfies GearIncomeResponse)
            })
    }
}
