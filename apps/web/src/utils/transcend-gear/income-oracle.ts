// worker realm 里必须显式加载 helper：它负责注册 CharBuild.createTeamResolver，
// 否则 TS oracle 重建出的构筑解析不了「角色名::属性」，跨角色表达式会静默算成 0。
import "@/data/CharBuildHelper"
import {
    type CharSettings,
    normalizeCharSettings,
    type TranscendGearGroup,
    type TranscendGearSuppress,
    type TranscendSlotGroup,
    transcendGearKeyOf,
} from "@/data"
import { applyInventoryEffectLevels } from "@/data/CalcWasm"
import { createAssistBuildFromSettings, createCharBuildFromSettings } from "@/data/CharBuildHelper"
import type { CharBuildInvSnapshot } from "@/data/leveled/LeveledHelpers"
import type { GearIncomeBatchContext, GearIncomeComputeResult, GearIncomePlan } from "./income-core"

/**
 * 装备收益的 TS oracle（参考实现）：只服务 parity 测试，不进生产路径。
 * 生产由 Rust（wasm）执行，等价性由 `income-wasm-parity.test.ts` 逐用例断言。
 */

/** TS oracle 的逐侧装配：工厂装配（主控 / 协战 peer），收益与生存评分共用 */
export function createIncomeSideBuild(
    settings: CharSettings,
    side: TranscendSlotGroup,
    charId: number,
    inv: CharBuildInvSnapshot | undefined,
    suppress?: TranscendGearSuppress
) {
    return side === "main"
        ? createCharBuildFromSettings(charId, settings, inv, undefined, "main", undefined, { transcendSuppress: suppress })
        : createAssistBuildFromSettings(settings, side, inv, { mainCharId: charId, transcendSuppress: suppress })
}

/** TS oracle 的逐侧求值：工厂装配 + 目标表达式校验 + calculate */
export function evaluateIncomeSideTs(
    settings: CharSettings,
    side: TranscendSlotGroup,
    charId: number,
    inv: CharBuildInvSnapshot | undefined,
    suppress?: TranscendGearSuppress
): { build?: ReturnType<typeof createIncomeSideBuild>; value?: number; error?: string } {
    try {
        const build = createIncomeSideBuild(settings, side, charId, inv, suppress)
        if (!build) return { error: "build-unavailable" }
        const invalid = build.validateAST(build.targetFunction ?? "")
        if (invalid) return { error: invalid }
        const value = build.calculate()
        if (!Number.isFinite(value)) return { error: "damage-not-finite" }
        return { build, value }
    } catch (cause) {
        return { error: cause instanceof Error ? cause.message : String(cause) }
    }
}

/**
 * TS oracle 的装备者生存评分（无伤害收益时的替代目标）：装配失败返回 null。
 * `生命回复` 不在引擎属性表（展示字段），评分只用有效生命。
 * @param settings 已归一化 / 物化的完整配置（含候选装备组）
 * @param side 装备所属构筑位
 * @param charId 主控角色 id
 * @param inv 背包快照
 * @returns 有效生命 + 10 × 生命回复；不可装配时 null
 */
export function evaluateSideSurvivalTs(
    settings: CharSettings,
    side: TranscendSlotGroup,
    charId: number,
    inv?: CharBuildInvSnapshot
): number | null {
    try {
        const build = createIncomeSideBuild(settings, side, charId, inv)
        if (!build) return null
        const attrs = build.calculateAttributes()
        return attrs.有效生命 ?? 0
    } catch {
        return null
    }
}

/** 把装备组写入配置副本（归一化之后：收益候选可能带表外 synthetic 词条，归一化会降级 / 丢弃） */
function withGearGroup(settings: CharSettings, side: TranscendSlotGroup, gear: TranscendGearGroup): CharSettings {
    return { ...settings, transcend: { ...settings.transcend, [transcendGearKeyOf(side)]: gear } }
}

/**
 * 评估一份装备组的装备者生存评分（TS oracle；归一化 / 背包物化与收益内核同口径）。
 * @param context 宿主上下文
 * @param gear 该侧完整装备组
 * @returns 生存评分；不可装配时 null
 */
export function evaluateGearSurvival(context: GearIncomeBatchContext, gear: TranscendGearGroup): number | null {
    const normalized = applyInventoryEffectLevels(normalizeCharSettings(context.settings), context.charId, context.inv)
    return evaluateSideSurvivalTs(withGearGroup(normalized, context.side, gear), context.side, context.charId, context.inv)
}

/**
 * TS oracle 求值：与 wasm 路径同一计划，逐配置逐侧工厂装配求和。
 * @param plan 求值计划
 * @param charId 主控角色 id
 * @param inv 背包快照
 * @returns 基准合计 + key → 合计差分 + 逐项失败
 */
export function evaluatePlanTs(plan: GearIncomePlan, charId: number, inv?: CharBuildInvSnapshot): GearIncomeComputeResult {
    const evaluate = (config: GearIncomePlan["configs"][number]) => {
        let total = 0
        for (const side of plan.sides.sides) {
            const result = evaluateIncomeSideTs(config.settings, side, charId, inv, config.suppress)
            if (result.value === undefined) return { error: result.error ?? "build-unavailable" }
            total += result.value
        }
        return { total }
    }
    const baselineResult = evaluate(plan.configs[0])
    if (baselineResult.total === undefined) return { error: baselineResult.error ?? "build-unavailable" }
    const baseline = baselineResult.total
    const incomes: Record<string, number> = {}
    const failures: { key: string; error: string }[] = []
    for (let configIndex = 1; configIndex < plan.configs.length; configIndex += 1) {
        const config = plan.configs[configIndex]
        const candidate = evaluate(config)
        if (candidate.total === undefined) {
            failures.push({ key: config.key, error: candidate.error ?? "build-unavailable" })
            continue
        }
        incomes[config.key] = candidate.total - baseline
    }
    return { baseline, incomes, failures }
}
