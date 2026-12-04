// worker realm 里必须显式加载 helper：它负责注册 CharBuild.createTeamResolver，
// 否则 TS 回退路径重建出的构筑解析不了「角色名::属性」，跨角色表达式会静默算成 0。
import "@/data/CharBuildHelper"
import {
    type CharSettings,
    normalizeCharSettings,
    participatingTargetSides,
    type TranscendGearGroup,
    type TranscendGearItemConfig,
    type TranscendGearSuppress,
    type TranscendSlotGroup,
    transcendGearKeyOf,
} from "@/data"
import { applyInventoryEffectLevels, runWasmIncome, WasmUnavailableError } from "@/data/CalcWasm"
import { createAssistBuildFromSettings, createCharBuildFromSettings } from "@/data/CharBuildHelper"
import type { CharBuildInvSnapshot } from "@/data/leveled/LeveledHelpers"

/**
 * 升华装备收益的计算内核（worker 侧）：
 * 请求只携带纯数据（宿主设置 + 基准 / 候选装备组），装配准备（归一化 / suppress 载荷 /
 * 背包特效等级物化）全部在这里完成；wasm 引擎单次 `dobcc_income` 批量求出基准各侧 +
 * 全部候选各侧，模块不可用时整体回退 TS（执行错误上报，不回退——与 buff 收益同口径）。
 *
 * wasm 会话建表使用 worker 自己的数据表（生产构建经数据包自水合与页面同包）；
 * TS 回退同样读 worker 数据表。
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

/** 参与合计的侧集合与口径标记 */
export interface GearIncomePlanSides {
    sides: TranscendSlotGroup[]
    /** team = 目标函数卡启用侧合计；owner = 无启用侧时回退装备者自身侧 */
    target: "team" | "owner"
}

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
    const sides = participatingTargetSides(normalized, charId)
    if (!sides.length) return { sides: [ownerSide], target: "owner" }
    return { sides, target: "team" }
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

/** TS 回退的逐侧装配：工厂装配（主控 / 协战 peer），收益与生存评分共用 */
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

/** TS 回退的逐侧求值：工厂装配 + 目标表达式校验 + calculate */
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
 * TS 回退的装备者生存评分（无伤害收益时的替代目标）：装配失败返回 null。
 * `生命回复` 不在引擎属性表（展示字段），评分只用有效生命——与 Rust 取不到该属性时同口径。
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

/**
 * 评估一份装备组的装备者生存评分（TS 回退；归一化 / 背包物化与收益内核同口径）。
 * @param context 宿主上下文
 * @param gear 该侧完整装备组
 * @returns 生存评分；不可装配时 null
 */
export function evaluateGearSurvival(context: GearIncomeBatchContext, gear: TranscendGearGroup): number | null {
    const normalized = applyInventoryEffectLevels(normalizeCharSettings(context.settings), context.charId, context.inv)
    return evaluateSideSurvivalTs(withGearGroup(normalized, context.side, gear), context.side, context.charId, context.inv)
}

/**
 * TS 回退求值（wasm 模块不可用时）：与 wasm 路径同一计划，逐配置逐侧工厂装配求和。
 * @param plan 求值计划
 * @param charId 主控角色 id
 * @param inv 背包快照（useGlobal 为假的侧由 effectConfig 取等级，为真的侧已被计划物化；工厂按 inv 原样处理）
 * @returns 基准合计 + key → 合计差分 + 逐项失败
 */
export function evaluatePlanTs(plan: GearIncomePlan, charId: number, inv?: CharBuildInvSnapshot): GearIncomeComputeResult {
    return reducePlanTotals(plan, config => {
        let total = 0
        for (const side of plan.sides.sides) {
            const result = evaluateIncomeSideTs(config.settings, side, charId, inv, config.suppress)
            if (result.value === undefined) return { error: result.error ?? "build-unavailable" }
            total += result.value
        }
        return { total }
    })
}

/**
 * 计算收益请求：wasm 引擎优先，模块不可用（且仅此时）整体回退 TS。
 * wasm 执行错误原样上抛（不回退——Rust / TS 数值等价由 parity 测试保证，
 * 执行错误说明输入本身有问题，用 TS 结果顶替会掩盖错误）。
 * @param request 收益计算请求
 * @returns 基准合计 + key → 合计差分 + 逐项失败；基准不可求值时 error
 */
export async function computeGearIncomes(request: GearIncomeComputeRequest): Promise<GearIncomeComputeResult> {
    const plan = prepareIncomePlan(request)
    try {
        return { ...(await evaluatePlanWasm(plan, request.charId)), target: plan.sides.target }
    } catch (cause) {
        if (!(cause instanceof WasmUnavailableError)) throw cause
        return { ...evaluatePlanTs(plan, request.charId, request.inv), target: plan.sides.target }
    }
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
    const withItem = (item: TranscendGearItemConfig | null): TranscendGearGroup => {
        const next: TranscendGearGroup = (Array.isArray(baselineGear) ? baselineGear : []).filter(
            entry => Math.round(Number((entry as { slotId?: number } | null)?.slotId)) !== Math.round(slotId)
        ) as TranscendGearGroup
        if (item) next.push({ slotId: Math.round(slotId), item })
        return next.sort((left, right) => Math.round(Number(left.slotId)) - Math.round(Number(right.slotId)))
    }
    return computeGearIncomes({
        charId: context.charId,
        settings: context.settings,
        inv: context.inv,
        side: context.side,
        baselineGear,
        candidates: candidates.map(candidate => ({
            key: candidate.key,
            gear: withItem(candidate.item),
            ...(candidate.suppress ? { suppress: candidate.suppress } : {}),
        })),
    })
}
