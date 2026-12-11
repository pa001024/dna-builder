import { LeveledBuff } from "@/data"
import type { AffixIncomeComputeRequest, AffixIncomeComputeResult, AffixIncomePlan } from "./affix-income-core"
import { evaluateIncomeSideTs } from "./income-oracle"

/**
 * 词缀收益的 TS oracle（参考实现）：只服务 parity 测试，不进生产路径。
 * 生产由 Rust（wasm）执行。
 */

/**
 * TS oracle：持有侧构筑只装配一次，逐条目 `calcIncome` 探针并换算为参与侧合计。
 * 持有侧不在参与侧内时收益恒为 0（该侧不进入目标函数卡合计）。
 * @param plan 求值计划
 * @param request 原始请求（主控 id / 背包快照）
 * @returns 基准合计 + key → 相对收益 + 逐项失败
 */
export function evaluateAffixPlanTs(plan: AffixIncomePlan, request: AffixIncomeComputeRequest): AffixIncomeComputeResult {
    let baseTotal = 0
    let ownerBuild: ReturnType<typeof evaluateIncomeSideTs>["build"]
    let ownerBase: number | undefined
    for (const side of plan.sides) {
        const result = evaluateIncomeSideTs(plan.settings, side, request.charId, request.inv)
        if (result.value === undefined || !result.build) {
            return {
                ...(plan.failures.length ? { failures: plan.failures } : {}),
                error: result.error ?? "build-unavailable",
                target: plan.target,
            }
        }
        baseTotal += result.value
        if (side === request.side) {
            ownerBuild = result.build
            ownerBase = result.value
        }
    }
    const incomes: Record<string, number> = {}
    const failures = [...plan.failures]
    for (const item of plan.buffs) {
        if (!ownerBuild || ownerBase === undefined) {
            incomes[item.key] = 0
            continue
        }
        try {
            const gain = ownerBuild.calcIncome(new LeveledBuff(item.buff, 1), false, ownerBase)
            const total = baseTotal - ownerBase + ownerBase * (1 + gain)
            incomes[item.key] = Math.abs(baseTotal) < Number.EPSILON ? 0 : total / baseTotal - 1
        } catch (cause) {
            failures.push({ key: item.key, error: cause instanceof Error ? cause.message : String(cause) })
        }
    }
    return { baseline: baseTotal, incomes, failures, target: plan.target }
}
