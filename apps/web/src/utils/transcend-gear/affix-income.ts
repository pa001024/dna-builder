import { postCalcRequest } from "@/utils/calc-worker"
import type { AffixIncomeComputeRequest, AffixIncomeComputeResult, AffixIncomeFormInput } from "./affix-income-core"
import { type GearGainContext, type GearIncomeTarget, isGearIncomeDataReady } from "./income"

/**
 * 词缀收益客户端：主线程只提交「词缀形态」（或直接提交合成 BUFF），
 * 折算与求值全部在共享计算 worker（wasm 批量，模块不可用时 TS 回退）。
 * 无基准装备组、无槽位重写——词缀以 BUFF 载荷进入当前构筑。
 */

/** 排行收益请求的单个词缀形态 */
export interface AffixRankIncomeItem {
    key: string
    form: AffixIncomeFormInput
}

/** 单次请求超时（与装备收益同口径） */
const REQUEST_TIMEOUT_MS = 20_000

export interface AffixRankIncomeResult {
    baseline: number
    /** key → `候选合计 / 基准合计 - 1` */
    incomes: Record<string, number>
    /** 折算 / 求值失败的条目 */
    failures: { key: string; error: string }[]
    /** 口径标记：team = 目标函数卡启用侧合计；owner = 无启用侧时回退持有侧 */
    target?: GearIncomeTarget
}

/**
 * 请求词缀形态批量收益：同一请求内全部条目由 worker 一次 wasm 批量求值。
 * @param payload 持有侧、词缀形态与宿主构筑上下文
 * @returns 基准合计、key → 相对收益与逐项失败
 */
export function requestAffixRankIncomes(payload: {
    side: AffixIncomeComputeRequest["side"]
    items: AffixRankIncomeItem[]
    gainContext: GearGainContext
}): Promise<AffixRankIncomeResult> {
    if (!payload.items.length) return Promise.resolve({ baseline: 0, incomes: {}, failures: [], target: "team" })
    if (!isGearIncomeDataReady()) return Promise.reject(new Error("data-unavailable"))
    let timer: number | undefined
    const request: AffixIncomeComputeRequest = {
        charId: payload.gainContext.charId,
        settings: payload.gainContext.settings,
        inv: payload.gainContext.inv,
        side: payload.side,
        items: payload.items,
    }
    // Vue 响应式代理无法结构化克隆：统一转普通数据后再投递
    const posted = postCalcRequest({
        kind: "affixIncome",
        ...(JSON.parse(JSON.stringify(request)) as AffixIncomeComputeRequest),
    }).then(data => {
        const result = data.affixIncome
        if (!result || result.error || result.incomes === undefined || result.baseline === undefined) {
            throw new Error(result?.error || data.error || "affix income failed")
        }
        return {
            baseline: result.baseline,
            incomes: result.incomes,
            failures: result.failures ?? [],
            target: result.target,
        } satisfies AffixRankIncomeResult
    })
    const timeout = new Promise<never>((_, reject) => {
        timer = window.setTimeout(() => reject(new Error("词缀收益计算超时")), REQUEST_TIMEOUT_MS)
    })
    return Promise.race([posted, timeout]).finally(() => clearTimeout(timer))
}

export type { AffixIncomeComputeRequest, AffixIncomeComputeResult, AffixIncomeFormInput }
