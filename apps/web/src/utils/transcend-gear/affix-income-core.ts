import {
    type Buff,
    type CharSettings,
    charElementOfCharId,
    createAffixIncomeBuff,
    normalizeCharSettings,
    ownerCharIdOf,
    type TranscendSlotGroup,
} from "@/data"
import { applyInventoryEffectLevels, runWasmIncome } from "@/data/CalcWasm"
import type { CharBuildInvSnapshot } from "@/data/leveled/LeveledHelpers"
import { resolveIncomeSides } from "./income-core"

/**
 * 词缀收益的计算内核（worker 侧）：
 * 词缀先折算为合成 BUFF 载荷（`createAffixIncomeBuff`），基准 = 当前构筑参与侧合计，
 * 候选 = 同一构筑在持有侧追加该 BUFF——与 buff 收益完全同口径，不构造任何候选装备 / 槽位。
 * wasm 复用现有 buff 收益批量接口（`dobcc_income` 的 `buff_add` + 团队合计口径）；
 * TS 参考实现（oracle）在 `affix-income-oracle.ts`，只服务 parity 测试。
 */

/** 词缀形态：roll 档位 + 精锻 / 太古 / 终锻 */
export interface AffixIncomeFormInput {
    affixId: number
    rollLevel: number
    masterworkLevel: number
    ancient: boolean
    finalMasterwork: boolean
}

/** 收益计算请求的单个词缀形态 */
export interface AffixIncomeItemInput {
    key: string
    form: AffixIncomeFormInput
}

/** 词缀收益计算请求（纯数据，可结构化克隆） */
export interface AffixIncomeComputeRequest {
    charId: number
    /** 宿主完整角色配置（未归一化；归一化在这里做一次） */
    settings: CharSettings
    inv?: CharBuildInvSnapshot
    side: TranscendSlotGroup
    items: AffixIncomeItemInput[]
}

/** 参与侧与持有侧角色上下文 */
export interface AffixIncomePlan {
    settings: CharSettings
    sides: TranscendSlotGroup[]
    target: "team" | "owner"
    /** 成功折算为 BUFF 的候选 */
    buffs: { key: string; buff: Buff }[]
    /** 折算失败的候选（词缀不存在 / 无属性 / 角色门控） */
    failures: { key: string; error: string }[]
}

/** 计算结果：基准合计 + key → 相对收益 + 逐项失败 + 口径标记 */
export interface AffixIncomeComputeResult {
    baseline?: number
    incomes?: Record<string, number>
    failures?: { key: string; error: string }[]
    error?: string
    target?: "team" | "owner"
}

/**
 * 构造词缀收益计划（纯函数，可单测）：归一化一次 → 背包特效物质化 → 参与侧判定 → 词缀折算 BUFF。
 * 不做任何装配或求值；折算失败在计划里逐条透出。
 * @param request 词缀收益请求
 * @returns 求值计划
 */
export function prepareAffixIncomePlan(request: AffixIncomeComputeRequest): AffixIncomePlan {
    const normalized = applyInventoryEffectLevels(normalizeCharSettings(request.settings), request.charId, request.inv)
    const sides = resolveIncomeSides(normalized, request.side, request.charId)
    const ownerCharId = ownerCharIdOf(normalized, request.side, request.charId)
    const charElement = charElementOfCharId(ownerCharId)
    const buffs: { key: string; buff: Buff }[] = []
    const failures: { key: string; error: string }[] = []
    for (const item of request.items) {
        const buff = createAffixIncomeBuff(item.form, { charElement, charId: ownerCharId })
        if (!buff) {
            failures.push({ key: item.key, error: "affix-buff-unavailable" })
            continue
        }
        buffs.push({ key: item.key, buff })
    }
    return { settings: normalized, sides: sides.sides, target: sides.target, buffs, failures }
}

/** 逐 key 错误表转失败列表 */
function errorsToFailures(errors: Record<string, string> | undefined): { key: string; error: string }[] {
    return Object.entries(errors ?? {}).map(([key, error]) => ({ key, error }))
}

/**
 * wasm 路径：复用现有 buff 收益批量接口（`dobcc_income`）的 `buff_add` 条目，
 * 与 `targetSides` 团队合计口径；BUFF 以原始载荷进入引擎，不重建构筑 / 装备组。
 * @param plan 求值计划
 * @param request 原始请求（主控 id / 持有侧）
 * @returns 基准合计 + key → 相对收益 + 逐项失败
 */
export async function evaluateAffixPlanWasm(plan: AffixIncomePlan, request: AffixIncomeComputeRequest): Promise<AffixIncomeComputeResult> {
    const call = await runWasmIncome({
        charId: request.charId,
        settings: plan.settings,
        targetSides: plan.sides,
        items: plan.buffs.map(item => ({
            key: item.key,
            kind: "buff_add" as const,
            name: item.buff.名称,
            data: item.buff,
            level: 1,
            side: request.side,
        })),
    })
    return {
        baseline: call.value.base,
        incomes: call.value.values,
        failures: [...plan.failures, ...errorsToFailures(call.value.errors)],
        target: plan.target,
    }
}

/**
 * 计算词缀收益（wasm）：执行错误原样上抛（不回退——Rust / TS 数值等价由 parity 测试保证）。
 * @param request 收益计算请求
 * @returns 基准合计 + key → 相对收益 + 逐项失败
 */
export async function computeAffixIncomes(request: AffixIncomeComputeRequest): Promise<AffixIncomeComputeResult> {
    const plan = prepareAffixIncomePlan(request)
    return evaluateAffixPlanWasm(plan, request)
}
