import {
    type CharSettings,
    normalizeCharSettings,
    resolveTargetSides,
    type TeamTargetSides,
    type TranscendGearGroup,
    type TranscendGearItemConfig,
    type TranscendGearSuppress,
    type TranscendSlotGroup,
    transcendGearKeyOf,
    withGearItem,
} from "@/data"
import { applyInventoryEffectLevels, runWasmIncome } from "@/data/CalcWasm"
import type { CharBuildInvSnapshot } from "@/data/leveled/LeveledHelpers"

/**
 * 升华装备收益的计算内核（worker 侧）：
 * 请求只携带纯数据（宿主设置 + 基准 / 候选装备组），装配准备（归一化 / suppress 载荷 /
 * 背包特效等级物化）全部在这里完成；wasm 引擎单次 `dobcc_income` 批量求出基准各侧 +
 * 全部候选各侧。执行错误上报（不回退——与 buff 收益同口径）；
 * TS 参考实现（oracle）在 `income-oracle.ts`，只服务 parity 测试。
 */

/** 收益请求的单个候选 */
export interface GearIncomeCandidateInput {
    key: string
    /** 候选的完整装备组（owner 侧槽位已替换；组外其余槽位原样） */
    gear: TranscendGearGroup
    /** 专属词条组件的解析抑制（固定属性 / 建模行隔离） */
    suppress?: TranscendGearSuppress
}

/** 收益计算请求（纯数据，可结构化克隆） */
export interface GearIncomeComputeRequest {
    charId: number
    /** 宿主完整角色配置（未归一化；归一化在这里做一次） */
    settings: CharSettings
    inv?: CharBuildInvSnapshot
    side: TranscendSlotGroup
    /** 基准装备组（owner 侧；key 恒为 `__base__`） */
    baselineGear: TranscendGearGroup
    candidates: GearIncomeCandidateInput[]
}

/** 参与合计的侧集合与口径标记（数据层共享口径） */
export type GearIncomePlanSides = TeamTargetSides

/** 求值计划：基准配置在前（`__base__`）、候选按顺序跟随，逐侧展开后在 wasm 侧一次批量求值 */
export interface GearIncomePlan {
    configs: {
        key: string
        settings: CharSettings
        suppress?: TranscendGearSuppress
    }[]
    sides: GearIncomePlanSides
}

/** 单个候选的计算失败（key + 原因） */
export interface GearIncomeFailure {
    key: string
    error: string
}

/** 计算结果：基准合计 + key → 合计差分 + 逐项失败 + 口径标记 */
export interface GearIncomeComputeResult {
    baseline?: number
    incomes?: Record<string, number>
    failures?: GearIncomeFailure[]
    error?: string
    /** 口径标记：team = 目标函数卡启用侧合计；owner = 无启用侧时回退装备者自身侧 */
    target?: "team" | "owner"
}

/** 把装备组写入配置副本（归一化之后：收益候选可能带表外 synthetic 词条，归一化会降级 / 丢弃） */
function withGearGroup(settings: CharSettings, side: TranscendSlotGroup, gear: TranscendGearGroup): CharSettings {
    return { ...settings, transcend: { ...settings.transcend, [transcendGearKeyOf(side)]: gear } }
}

/**
 * 求参与合计的侧集合（与目标函数卡 `computeCharTeamSnapshot` 同口径）：
 * 主控要 `mainTargetEnabled`，协战要 `assistN.enabled` 且 `teamN` 为正数角色 id。
 * 无任何启用侧时回退装备者自身侧并标记 `owner`。
 * @param normalized 归一化后的宿主配置
 * @param ownerSide 装备所属构筑位
 * @param charId 主控角色 id
 * @returns 参与侧与口径标记
 */
export function resolveIncomeSides(normalized: CharSettings, ownerSide: TranscendSlotGroup, charId: number): GearIncomePlanSides {
    return resolveTargetSides(normalized, charId, ownerSide)
}

/**
 * 构造收益求值计划（纯函数，可单测）：归一化一次 → 背包特效等级物化 → 基准 / 候选配置。
 * 基准固定为 `configs[0]`（`__base__`），候选按请求顺序跟随。
 * 不做任何装配或求值；装配错误在求值期逐条目透出。
 * @param request 收益计算请求
 * @returns 求值计划与参与侧
 */
export function prepareIncomePlan(request: GearIncomeComputeRequest): GearIncomePlan {
    const normalized = applyInventoryEffectLevels(normalizeCharSettings(request.settings), request.charId, request.inv)
    const sides = resolveIncomeSides(normalized, request.side, request.charId)
    const configs: GearIncomePlan["configs"] = [
        { key: "__base__", settings: withGearGroup(normalized, request.side, request.baselineGear) },
    ]
    for (const candidate of request.candidates) {
        configs.push({
            key: candidate.key,
            settings: withGearGroup(normalized, request.side, candidate.gear),
            suppress: candidate.suppress,
        })
    }
    return { configs, sides }
}

/** wasm 批量求值的条目索引：`<configIndex>:<side>` → 条目 key */
function wasmItemKey(configIndex: number, side: TranscendSlotGroup): string {
    return `${configIndex}:${side}`
}

/**
 * 计划的公共归约：`configs[0]` 是基准，其余候选逐项差分（候选合计 - 基准合计）。
 * 基准失败 → 整单 error；候选失败 → 仅该候选逐项 failure，兄弟候选不受影响。
 * @param plan 求值计划
 * @param evaluateConfig 单配置各侧求值（wasm 读批量结果 / TS 工厂装配）
 * @returns 基准合计 + key → 合计差分 + 逐项失败
 */
function reducePlanTotals(
    plan: GearIncomePlan,
    evaluateConfig: (config: GearIncomePlan["configs"][number], configIndex: number) => { total?: number; error?: string }
): GearIncomeComputeResult {
    const baselineResult = evaluateConfig(plan.configs[0], 0)
    if (baselineResult.total === undefined) return { error: baselineResult.error ?? "build-unavailable" }
    const baseline = baselineResult.total
    const incomes: Record<string, number> = {}
    const failures: { key: string; error: string }[] = []
    for (let configIndex = 1; configIndex < plan.configs.length; configIndex += 1) {
        const config = plan.configs[configIndex]
        const candidate = evaluateConfig(config, configIndex)
        if (candidate.total === undefined) {
            failures.push({ key: config.key, error: candidate.error ?? "build-unavailable" })
            continue
        }
        incomes[config.key] = candidate.total - baseline
    }
    return { baseline, incomes, failures }
}

/**
 * 用 wasm 引擎批量求值：全部配置 × 参与侧展开为 `target` 条目，单次 `dobcc_income` 调用。
 * 基准任一侧错误 → 整单失败（error）；候选任一侧错误 → 该候选逐项 failure。
 * @param plan 求值计划
 * @param charId 主控角色 id
 * @returns 基准合计 + key → 合计差分 + 逐项失败
 */
export async function evaluatePlanWasm(plan: GearIncomePlan, charId: number): Promise<GearIncomeComputeResult> {
    const items: import("@/data/CalcWasm").WasmIncomeItem[] = []
    plan.configs.forEach((config, configIndex) => {
        for (const side of plan.sides.sides) {
            items.push({
                key: wasmItemKey(configIndex, side),
                kind: "target",
                charId,
                settings: config.settings,
                side,
                suppress: config.suppress,
            })
        }
    })
    const call = await runWasmIncome({
        charId,
        // base 的值不使用（基准是 target 条目），但必须是可装配的合法请求
        settings: plan.configs[0].settings,
        items,
    })
    const { values, errors } = call.value
    return reducePlanTotals(plan, (_config, configIndex) => {
        let total = 0
        for (const side of plan.sides.sides) {
            const key = wasmItemKey(configIndex, side)
            const error = errors[key]
            if (error) return { error }
            total += values[key] ?? 0
        }
        return { total }
    })
}

/**
 * 计算收益请求（wasm）：执行错误原样上抛（不回退——Rust / TS 数值等价由 parity 测试保证，
 * 执行错误说明输入本身有问题，用 TS 结果顶替会掩盖错误）。
 * @param request 收益计算请求
 * @returns 基准合计 + key → 合计差分 + 逐项失败；基准不可求值时 error
 */
export async function computeGearIncomes(request: GearIncomeComputeRequest): Promise<GearIncomeComputeResult> {
    const plan = prepareIncomePlan(request)
    return { ...(await evaluatePlanWasm(plan, request.charId)), target: plan.sides.target }
}

/** 多批次装备候选求值的共享输入（宿主设置只归一化一次，基准装备组可逐批推进） */
export interface GearIncomeBatchContext {
    charId: number
    settings: CharSettings
    inv?: CharBuildInvSnapshot
    side: TranscendSlotGroup
}

/**
 * 批量评估「同一槽位的一组候选物品」：与 `computeGearIncomes` 同口径（目标函数卡团队合计），
 * 但一次调用内完成归一化 / 背包物化 / wasm 批量，避免自动配装逐候选重建 worker 计划。
 * @param context 宿主上下文
 * @param baselineGear 基准装备组（候选按 `slotId` 替换该槽）
 * @param slotId 被替换的装备位
 * @param candidates 候选物品（key 由调用方定义，用于回读收益）
 * @returns 基准合计 + key → 合计差分 + 逐项失败
 */
export async function evaluateGearCandidates(
    context: GearIncomeBatchContext,
    baselineGear: TranscendGearGroup,
    slotId: number,
    candidates: readonly { key: string; item: TranscendGearItemConfig | null; suppress?: TranscendGearSuppress }[]
): Promise<GearIncomeComputeResult> {
    return computeGearIncomes({
        charId: context.charId,
        settings: context.settings,
        inv: context.inv,
        side: context.side,
        baselineGear,
        candidates: candidates.map(candidate => ({
            key: candidate.key,
            gear: withGearItem(baselineGear, slotId, candidate.item),
            ...(candidate.suppress ? { suppress: candidate.suppress } : {}),
        })),
    })
}
