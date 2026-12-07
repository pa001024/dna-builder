import {
    applyCreateSocket,
    applyEnchant,
    applyFinalMasterwork,
    applyInlay,
    applyTemper,
    type DnaSeasonAffix,
    getCraftAvailability,
    getCraftCosts,
    getGearCraftState,
    getGearEnchantTargets,
    getGearFinalMasterworkTargets,
    getGearItemSocketCount,
    getGearTemperingAffixPool,
    getMasterworkMax,
    getSlotMaxInlayCount,
    inlays,
    replaceSocketGem,
    resolveInlayAffixId,
    setGearMasterworkLevel,
    TRANSCEND_CRAFT_CREATE_SOCKET,
    TRANSCEND_CRAFT_ENCHANT,
    TRANSCEND_CRAFT_EQUIP_INLAY,
    TRANSCEND_CRAFT_FINAL_MASTERWORK,
    TRANSCEND_CRAFT_MASTERWORK,
    TRANSCEND_CRAFT_TEMPERING,
    type TranscendCraftCostRow,
    type TranscendGearAffixRoll,
    type TranscendGearCraftState,
    type TranscendGearItemConfig,
} from "@/data"
import { getAffixById } from "@/utils/transcendence-gear"
import { type AffixRankIncomeItem, requestAffixRankIncomes } from "./affix-income"
import { loadGearAffixIncomes } from "./affix-income-cache"
import type { AffixIncomeFormInput } from "./affix-income-core"
import { getEnchantAffixPool, getTemperCandidates } from "./craft"
import { canAffixBeAncient, getAffixRollRange } from "./generation"
import { type GearAffixIncomeSource, getAffixIncomeKey, requestAdditiveIncomes, withGearItem } from "./income"

/**
 * 一键做装：按当前构筑收益把一件装备做到收益最高的合法形态。
 * 收益全部走共享计算 worker 的批量口径：逐条移除收益复用 Shift 详情态的缓存/请求，
 * 候选词缀 / 太古 / 终锻 / 宝石用词缀 BUFF 载荷一次批量排行（`affixIncome`），
 * 只有宝石组合与总收益需要少量装备候选（`gearIncome`）；单遍贪心不回滚。
 * 附魔只替换、不新增，候选固定满档且不带太古（游戏内附魔不产出太古）；附魔行本身可被最终精锻选中。
 */

/** 收益评估：给定基准物品与候选物品，返回每个候选相对基准的收益比例（null = 算不出） */
export type AutoCraftEvaluator = (
    baseline: TranscendGearItemConfig,
    candidates: readonly TranscendGearItemConfig[]
) => Promise<(number | null)[]>

/** 一键做装步骤 */
export type AutoCraftStepKind = "masterwork" | "enchant" | "temper" | "final" | "socket" | "gem"

/** 步骤未变更原因 */
export type AutoCraftSkipReason = "craft-gate" | "no-target" | "no-candidate" | "income-unavailable" | "no-improvement"

/** 单步结果 */
export interface AutoCraftStep {
    kind: AutoCraftStepKind
    changed: boolean
    /** masterwork：精锻等级（变更前后） */
    level?: number
    levelFrom?: number
    /** 结果词缀 id */
    affixId?: number
    /** 结果词缀在 `affixes` 中的下标（附魔 / 淬炼 / 终锻；用于按预览卡规则展示行标记） */
    affixIndex?: number
    /** 附魔被替换的词缀 id */
    targetAffixId?: number
    /** 淬炼是否太古 */
    ancient?: boolean
    /** socket：新增孔数 */
    socketCount?: number
    /** gem：孔位 / 新宝石 / 原宝石 */
    socketIndex?: number
    gemId?: number
    previousGemId?: number
    /** 本次操作消耗（材料 / 货币行） */
    costs?: TranscendCraftCostRow[]
    /** 未变更原因 */
    reason?: AutoCraftSkipReason
}

/** 一键做装结果 */
export interface AutoCraftResult {
    item: TranscendGearItemConfig
    changed: boolean
    steps: AutoCraftStep[]
    /** 本次全部操作合并后的资源消耗 */
    costs: TranscendCraftCostRow[]
    /** 结果相对原物品的收益比例（null = 算不出；无变化为 0） */
    gain: number | null
}

/** 一键做装收益来源（真实实现见 `createAutoCraftIncomeProvider`） */
export interface AutoCraftIncomeSource {
    /** 逐条移除收益（Shift 详情态同源，命中缓存时零请求；不可用时 null） */
    removalIncomes?: (item: TranscendGearItemConfig) => Promise<Record<string, number | null> | null>
    /** 词缀形态收益排行（BUFF 载荷，一次批量） */
    rankIncomes: (forms: readonly AffixRankIncomeItem[]) => Promise<Record<string, number | null>>
    /** 装备候选收益（宝石组合 / 总收益，少量候选） */
    evaluate: AutoCraftEvaluator
}

/** 一键做装选项 */
export interface AutoCraftOptions extends AutoCraftIncomeSource {
    item: TranscendGearItemConfig
    slotId: number
    /** 角色 id（词缀门控；0 = 无角色上下文） */
    charId?: number
    /** 读取 craft 状态选项（库存编辑 preserveUnknown） */
    preserveUnknown?: boolean
}

/** 收益比较阈值：浮点噪声不当作提升 */
const GAIN_EPSILON = 1e-9

/** 单次收益请求的候选数上限（超出分片，避免单次 worker 批量过大） */
const INCOME_BATCH_SIZE = 40

/** 宝石候选保留数（每孔除当前宝石外参与装备求值的候选数） */
const GEM_SHORTLIST = 2

/** 词缀排行榜 key：不同用途分命名空间，一次请求全部回填 */
const RANK_KEY = {
    row: (index: number) => `row:${index}`,
    rowFinal: (index: number) => `row-final:${index}`,
    enchant: (affixId: number) => `enchant:${affixId}`,
    enchantFinal: (affixId: number) => `enchant-final:${affixId}`,
    temper: (affixId: number, ancient: boolean) => `temper:${affixId}:${ancient ? 1 : 0}`,
    temperFinal: (affixId: number, ancient: boolean) => `temper-final:${affixId}:${ancient ? 1 : 0}`,
    gem: (affixId: number) => `gem:${affixId}`,
}

/** 词缀排行榜上下文：同一件装备一次请求覆盖附魔 / 淬炼 / 终锻 / 宝石全部分支 */
interface AutoCraftRankContext {
    forms: AffixRankIncomeItem[]
    enchantPool: DnaSeasonAffix[]
    temperPool: DnaSeasonAffix[]
    gemOptions: { gemId: number; affixId: number }[]
}

/**
 * 取收益最高的候选下标（忽略算不出的 null）。
 * @param gains 逐候选收益
 * @returns 下标；没有可比较的收益时 undefined
 */
function bestGainIndex(gains: readonly (number | null)[]): number | undefined {
    let best: number | undefined
    let value = Number.NEGATIVE_INFINITY
    gains.forEach((gain, index) => {
        if (typeof gain !== "number" || !Number.isFinite(gain)) return
        if (gain > value + GAIN_EPSILON) {
            best = index
            value = gain
        }
    })
    return best
}

/**
 * 读取一次 craft 的消耗并按次数放大。
 * @param craftId craft id
 * @param state craft 状态（附魔次数决定成长）
 * @param times 次数（缺省 1）
 * @returns 消耗行
 */
function operationCosts(craftId: number, state: Pick<TranscendGearCraftState, "enchantCount">, times = 1): TranscendCraftCostRow[] {
    if (times <= 0) return []
    return getCraftCosts(craftId, state).rows.map(row => ({ ...row, count: row.count * times }))
}

/**
 * 合并资源消耗：同 id 累加，保持首次出现顺序。
 * @param rows 消耗行
 * @returns 合并后的消耗行
 */
function mergeCosts(rows: readonly TranscendCraftCostRow[]): TranscendCraftCostRow[] {
    const byId = new Map<number, TranscendCraftCostRow>()
    for (const row of rows) {
        const existing = byId.get(row.id)
        if (existing) existing.count += row.count
        else byId.set(row.id, { ...row })
    }
    return [...byId.values()]
}

/**
 * 构造词缀形态（roll 档位 + 精锻 / 太古 / 终锻）。
 * @param affixId 词缀 id
 * @param rollLevel 档位
 * @param masterworkLevel 精锻次数
 * @param ancient 太古
 * @param finalMasterwork 终锻
 * @returns 排行请求形态
 */
function rankForm(
    affixId: number,
    rollLevel: number,
    masterworkLevel: number,
    ancient: boolean,
    finalMasterwork: boolean
): AffixIncomeFormInput {
    return {
        affixId,
        rollLevel: Math.max(1, Math.round(rollLevel || 1)),
        masterworkLevel: Math.max(0, Math.round(masterworkLevel || 0)),
        ancient,
        finalMasterwork,
    }
}

/**
 * 规划本次做装需要的全部词缀排行形态：现有行（含终锻变体）、附魔池、淬炼池（含太古 / 终锻变体）、
 * 宝石池。同一 key 只保留一条；与物品 / 槽位无关的候选全部在这里一次性确定。
 * @param item 精锻后的物品
 * @param state craft 状态
 * @param charId 角色 id
 * @param opts craft 状态选项
 * @returns 排行请求与各池候选
 */
function buildRankContext(
    item: TranscendGearItemConfig,
    state: TranscendGearCraftState,
    charId: number,
    opts: { preserveUnknown: boolean }
): AutoCraftRankContext {
    const forms: AffixRankIncomeItem[] = []
    const seen = new Set<string>()
    const push = (key: string, form: AffixIncomeFormInput) => {
        if (seen.has(key)) return
        seen.add(key)
        forms.push({ key, form })
    }
    const enchantAvailable = getCraftAvailability(item, TRANSCEND_CRAFT_ENCHANT, undefined, opts).available
    const temperAvailable = getCraftAvailability(item, TRANSCEND_CRAFT_TEMPERING, undefined, opts).available
    const finalAvailable = getCraftAvailability(item, TRANSCEND_CRAFT_FINAL_MASTERWORK, undefined, opts).available
    const rolls = Array.isArray(item.affixes) ? item.affixes : []
    for (const [index, roll] of rolls.entries()) {
        push(RANK_KEY.row(index), rankForm(roll.affixId, roll.rollLevel, state.masterworkLevel, roll.ancient === true, false))
        if (finalAvailable && getAffixById(roll.affixId)?.maxAffixUpdateFunc) {
            push(RANK_KEY.rowFinal(index), rankForm(roll.affixId, roll.rollLevel, state.masterworkLevel, roll.ancient === true, true))
        }
    }
    const strength = Math.max(1, Math.round(Number(item.equipBaseScore) || 1))
    // 附魔新词条的落池校验与 `applyEnchant` 同口径：槽位淬炼池 id（随机池的显式部位词条不一定可附魔）
    const slotPoolIds = new Set(getGearTemperingAffixPool(item.slotType).map(entry => entry.id))
    const enchantPool = enchantAvailable
        ? getEnchantAffixPool({
              slotType: item.slotType,
              charId,
              presentAffixIds: rolls.map(roll => roll.affixId),
              reservedAffixId: state.enchantSnapshot?.roll.affixId,
          }).filter(affix => affix.plan === 2 && slotPoolIds.has(affix.id))
        : []
    for (const affix of enchantPool) {
        const rollLevel = getAffixRollRange(affix, strength).max
        push(RANK_KEY.enchant(affix.id), rankForm(affix.id, rollLevel, state.masterworkLevel, false, false))
        if (finalAvailable && affix.maxAffixUpdateFunc) {
            push(RANK_KEY.enchantFinal(affix.id), rankForm(affix.id, rollLevel, state.masterworkLevel, false, true))
        }
    }
    // 原词缀也是合法候选：不把「保留原词缀」排除在比较之外，否则只能从更差的候选里挑（降级）
    if (enchantAvailable) {
        const targetPool =
            state.enchantAffixIndex !== undefined
                ? [state.enchantAffixIndex]
                : getGearEnchantTargets(item, undefined, opts).filter(index => index !== state.finalMasterworkAffixIndex)
        for (const index of targetPool) {
            const roll = rolls[index]
            if (!roll) continue
            const affix = getAffixById(roll.affixId)
            if (!affix || (affix.plan !== 2 && affix.plan !== 3)) continue
            const rollLevel = getAffixRollRange(affix, strength).max
            push(RANK_KEY.enchant(affix.id), rankForm(affix.id, rollLevel, state.masterworkLevel, false, false))
            if (finalAvailable && affix.maxAffixUpdateFunc) {
                push(RANK_KEY.enchantFinal(affix.id), rankForm(affix.id, rollLevel, state.masterworkLevel, false, true))
            }
        }
    }
    const temperPool = temperAvailable ? getTemperCandidates(item, charId, opts) : []
    for (const affix of temperPool) {
        const rollLevel = Math.max(1, Math.round(affix.totalValueLevel || 1))
        const ancients = canAffixBeAncient(affix) ? [false, true] : [false]
        for (const ancient of ancients) {
            push(RANK_KEY.temper(affix.id, ancient), rankForm(affix.id, rollLevel, state.masterworkLevel, ancient, false))
            if (finalAvailable && affix.maxAffixUpdateFunc) {
                push(RANK_KEY.temperFinal(affix.id, ancient), rankForm(affix.id, rollLevel, state.masterworkLevel, ancient, true))
            }
        }
    }
    const gemOptions: { gemId: number; affixId: number }[] = []
    if (getSlotMaxInlayCount(item.slotType) > 0) {
        for (const gem of inlays) {
            const affixId = resolveInlayAffixId(gem.id, item.slotType)
            if (affixId === null) continue
            gemOptions.push({ gemId: gem.id, affixId })
            push(RANK_KEY.gem(affixId), rankForm(affixId, 1, 0, false, false))
        }
    }
    return { forms, enchantPool, temperPool, gemOptions }
}

/**
 * 精锻一步：未满级时拉到满级。
 * @param item 当前物品
 * @param opts craft 状态选项
 * @returns 新物品与步骤
 */
function autoMasterwork(
    item: TranscendGearItemConfig,
    opts: { preserveUnknown: boolean }
): { item: TranscendGearItemConfig; step: AutoCraftStep } {
    const max = getMasterworkMax()
    const state = getGearCraftState(item, undefined, opts)
    if (state.masterworkLevel >= max) return { item, step: { kind: "masterwork", changed: false, level: max, reason: "no-improvement" } }
    if (!getCraftAvailability(item, TRANSCEND_CRAFT_MASTERWORK, undefined, opts).available) {
        return { item, step: { kind: "masterwork", changed: false, reason: "craft-gate" } }
    }
    const next = setGearMasterworkLevel(item, max, undefined, opts)
    if (next === item) return { item, step: { kind: "masterwork", changed: false, level: max, reason: "no-improvement" } }
    return {
        item: next,
        step: {
            kind: "masterwork",
            changed: true,
            levelFrom: state.masterworkLevel,
            level: max,
            costs: operationCosts(TRANSCEND_CRAFT_MASTERWORK, state, max - state.masterworkLevel),
        },
    }
}

/**
 * 附魔一步：未附魔时在合法目标里按逐条移除收益取最低的一条，已有附魔时目标固定为该行；
 * 候选 = 槽位随机池（排除基础 / 淬炼 / 专属 / 快照原词缀）+ 目标行原词缀（保留选项），
 * 固定满档、不带太古；替换收益按候选叠加收益与目标行移除损失换算。
 * @param item 当前物品
 * @param context 排行上下文
 * @param ranks 排行收益表
 * @param removalIncomes 逐条移除收益表
 * @param opts craft 状态选项
 * @returns 新物品与步骤
 */
function autoEnchant(
    item: TranscendGearItemConfig,
    context: AutoCraftRankContext,
    ranks: Readonly<Record<string, number | null>>,
    removalIncomes: Readonly<Record<string, number | null>> | null,
    opts: { preserveUnknown: boolean }
): { item: TranscendGearItemConfig; step: AutoCraftStep } {
    if (!getCraftAvailability(item, TRANSCEND_CRAFT_ENCHANT, undefined, opts).available) {
        return { item, step: { kind: "enchant", changed: false, reason: "craft-gate" } }
    }
    const state = getGearCraftState(item, undefined, opts)
    const targets = getGearEnchantTargets(item, undefined, opts)
    const fixedTarget = state.enchantAffixIndex
    // 终锻行不参与换目标：附魔会覆盖太古词条，但不会覆盖当前最终精锻目标
    const targetPool = fixedTarget !== undefined ? [fixedTarget] : targets.filter(index => index !== state.finalMasterworkAffixIndex)
    if (!targetPool.length) return { item, step: { kind: "enchant", changed: false, reason: "no-target" } }

    let targetIndex = fixedTarget
    if (targetIndex === undefined) {
        const removalOf = (index: number): number | null | undefined => {
            const roll = item.affixes[index]
            if (!roll || !removalIncomes) return undefined
            const value = removalIncomes[getAffixIncomeKey(index, roll.affixId)]
            return typeof value === "number" && Number.isFinite(value) ? value : null
        }
        const scored = targetPool.flatMap(index => {
            const value = removalOf(index)
            return typeof value === "number" ? [{ index, value }] : []
        })
        if (scored.length) {
            targetIndex = scored.reduce((best, entry) => (entry.value < best.value ? entry : best)).index
        } else {
            // 移除收益不可用时用同一次排行里的现有行收益兜底（最低者最弱）
            const fallback = targetPool.flatMap(index => {
                const value = ranks[RANK_KEY.row(index)]
                return typeof value === "number" && Number.isFinite(value) ? [{ index, value }] : []
            })
            if (!fallback.length) {
                return {
                    item,
                    step: { kind: "enchant", changed: false, reason: "income-unavailable" },
                }
            }
            targetIndex = fallback.reduce((best, entry) => (entry.value < best.value ? entry : best)).index
        }
    }
    const targetRoll = item.affixes[targetIndex]
    if (!targetRoll) return { item, step: { kind: "enchant", changed: false, reason: "no-target" } }

    const candidates = context.enchantPool.flatMap(affix => {
        const income = ranks[RANK_KEY.enchant(affix.id)]
        return typeof income === "number" && Number.isFinite(income) ? [{ affix, income }] : []
    })
    // 原词缀也是候选：附魔可以保留原词缀；不加入比较就只能从更差的候选里挑，造成降级
    const targetAffix = getAffixById(targetRoll.affixId)
    const targetCandidateIncome = targetAffix ? ranks[RANK_KEY.enchant(targetAffix.id)] : undefined
    if (
        targetAffix &&
        typeof targetCandidateIncome === "number" &&
        Number.isFinite(targetCandidateIncome) &&
        !candidates.some(entry => entry.affix.id === targetAffix.id)
    ) {
        candidates.push({ affix: targetAffix, income: targetCandidateIncome })
    }
    if (!candidates.length) {
        return { item, step: { kind: "enchant", changed: false, reason: "no-candidate" } }
    }
    const best = candidates.reduce((current, entry) => (entry.income > current.income + GAIN_EPSILON ? entry : current))
    const strength = Math.max(1, Math.round(Number(item.equipBaseScore) || 1))
    const bestRollLevel = getAffixRollRange(best.affix, strength).max
    // 保留原词缀且当前行已是满档非太古：附魔结果与现状一致，不需要操作
    if (
        best.affix.id === targetRoll.affixId &&
        Math.round(Number(targetRoll.rollLevel) || 1) >= bestRollLevel &&
        targetRoll.ancient !== true
    ) {
        return {
            item,
            step: { kind: "enchant", changed: false, affixId: best.affix.id, reason: "no-improvement" },
        }
    }
    // 实际替换收益 = (1 + 候选叠加收益) / (1 + 目标行移除损失) - 1：
    // 候选收益以「含目标行」为基准，目标移除损失以「不含目标行」为基准，必须相除而不是相乘。
    // 移除损失不可用时退回该行的排行收益（同基准近似），再不可用才直接用候选收益。
    const removalValue = removalIncomes?.[getAffixIncomeKey(targetIndex, targetRoll.affixId)]
    const rowValue = ranks[RANK_KEY.row(targetIndex)]
    const targetLoss =
        typeof removalValue === "number" && Number.isFinite(removalValue)
            ? removalValue
            : typeof rowValue === "number" && Number.isFinite(rowValue)
              ? rowValue
              : null
    const gain = targetLoss !== null && 1 + targetLoss > GAIN_EPSILON ? (1 + best.income) / (1 + targetLoss) - 1 : best.income
    if (!(gain > GAIN_EPSILON)) {
        return {
            item,
            step: { kind: "enchant", changed: false, affixId: best.affix.id, reason: "no-improvement" },
        }
    }
    const next = applyEnchant(item, targetIndex, { affixId: best.affix.id, rollLevel: bestRollLevel }, undefined, opts)
    if (next === item) {
        return {
            item,
            step: { kind: "enchant", changed: false, affixId: best.affix.id, reason: "no-improvement" },
        }
    }
    return {
        item: next,
        step: {
            kind: "enchant",
            changed: true,
            affixId: best.affix.id,
            affixIndex: targetIndex,
            targetAffixId: targetRoll.affixId,
            costs: operationCosts(TRANSCEND_CRAFT_ENCHANT, state),
        },
    }
}

/**
 * 淬炼一步：槽位池内按收益取最高；可太古的词条同时评估普通 / 太古两档，平手优先太古。
 * 当前淬炼行已经更优时保留（含角色门控等导致池内缺失的情况）；
 * 替换决策按「候选叠加收益 / 当前行移除损失」换算，避免只看候选绝对收益造成降级。
 * @param item 当前物品
 * @param context 排行上下文
 * @param ranks 排行收益表
 * @param removalIncomes 逐条移除收益表
 * @param opts craft 状态选项
 * @returns 新物品与步骤
 */
function autoTemper(
    item: TranscendGearItemConfig,
    context: AutoCraftRankContext,
    ranks: Readonly<Record<string, number | null>>,
    removalIncomes: Readonly<Record<string, number | null>> | null,
    opts: { preserveUnknown: boolean }
): { item: TranscendGearItemConfig; step: AutoCraftStep } {
    if (!getCraftAvailability(item, TRANSCEND_CRAFT_TEMPERING, undefined, opts).available) {
        return { item, step: { kind: "temper", changed: false, reason: "craft-gate" } }
    }
    const state = getGearCraftState(item, undefined, opts)
    const currentIndex = state.temperingAffixIndex
    const currentRoll = currentIndex === undefined ? undefined : item.affixes[currentIndex]
    const currentIncome = currentIndex === undefined ? undefined : ranks[RANK_KEY.row(currentIndex)]
    const candidates = context.temperPool.flatMap(affix => {
        const ancients = canAffixBeAncient(affix) ? [false, true] : [false]
        return ancients.flatMap(ancient => {
            const income = ranks[RANK_KEY.temper(affix.id, ancient)]
            return typeof income === "number" && Number.isFinite(income) ? [{ affix, ancient, income }] : []
        })
    })
    if (!candidates.length) {
        return { item, step: { kind: "temper", changed: false, reason: "no-candidate" } }
    }
    let best = candidates.reduce((current, entry) => (entry.income > current.income + GAIN_EPSILON ? entry : current))
    // 收益相同的词条 / 档位优先太古：数值更高且不影响伤害口径
    if (!best.ancient) {
        const ancient = candidates.find(
            entry => entry.ancient && entry.affix.id === best.affix.id && Math.abs(entry.income - best.income) <= GAIN_EPSILON
        )
        if (ancient) best = ancient
    }
    // 当前淬炼行的实际价值：优先逐条移除损失；缺失时退回该行排行收益（同基准近似）
    const removalValue =
        currentIndex !== undefined && currentRoll ? removalIncomes?.[getAffixIncomeKey(currentIndex, currentRoll.affixId)] : undefined
    const currentValue =
        typeof removalValue === "number" && Number.isFinite(removalValue)
            ? removalValue
            : typeof currentIncome === "number" && Number.isFinite(currentIncome)
              ? currentIncome
              : null
    // 当前淬炼行（不管是否在池内）已经不比候选差：保留，避免把更好的既有词条换掉
    if (currentValue !== null && currentValue >= best.income - GAIN_EPSILON) {
        return {
            item,
            step: { kind: "temper", changed: false, affixId: currentRoll?.affixId, reason: "no-improvement" },
        }
    }
    // 实际替换收益 = (1 + 候选叠加收益) / (1 + 当前行移除损失) - 1；没有当前淬炼行时就是候选收益。
    // 只看候选绝对收益会把「略强于当前行叠加收益、但弱于当前行本身」的候选选进来，造成降级。
    const replacementGain =
        currentValue !== null && 1 + currentValue > GAIN_EPSILON ? (1 + best.income) / (1 + currentValue) - 1 : best.income
    if (!(replacementGain > GAIN_EPSILON)) {
        return {
            item,
            step: { kind: "temper", changed: false, affixId: best.affix.id, reason: "no-improvement" },
        }
    }
    const rollLevel = Math.max(1, Math.round(best.affix.totalValueLevel || 1))
    // 同一词条同档位同太古标记：无需重铸
    if (
        currentRoll &&
        currentRoll.affixId === best.affix.id &&
        (currentRoll.ancient === true) === best.ancient &&
        Math.round(Number(currentRoll.rollLevel) || 1) >= rollLevel
    ) {
        return {
            item,
            step: { kind: "temper", changed: false, affixId: best.affix.id, reason: "no-improvement" },
        }
    }
    const next = applyTemper(item, { affixId: best.affix.id, rollLevel, ancient: best.ancient }, undefined, opts)
    if (next === item) {
        return {
            item,
            step: { kind: "temper", changed: false, affixId: best.affix.id, reason: "no-improvement" },
        }
    }
    return {
        item: next,
        step: {
            kind: "temper",
            changed: true,
            affixId: best.affix.id,
            affixIndex: getGearCraftState(next, undefined, opts).temperingAffixIndex,
            ancient: best.ancient,
            costs: operationCosts(TRANSCEND_CRAFT_TEMPERING, state),
        },
    }
}

/**
 * 读取终锻收益增量：终锻形态相对基础形态的载荷收益差。
 * @param ranks 排行收益表
 * @param baseKey 基础形态 key
 * @param finalKey 终锻形态 key
 * @returns 增量；任一形态不可测时 null
 */
function finalDelta(ranks: Readonly<Record<string, number | null>>, baseKey: string, finalKey: string): number | null {
    const base = ranks[baseKey]
    const final = ranks[finalKey]
    return typeof base === "number" && typeof final === "number" && Number.isFinite(base) && Number.isFinite(final) ? final - base : null
}

/**
 * 最终精锻一步：满级后在有 `MaxAffixUpdateFunc` 的词缀里按终锻增量取最高（含附魔 / 淬炼新行）；
 * 收益相同保留当前目标，没有可测增量时退回基础收益，仍不可测则保留原状。
 * @param item 当前物品
 * @param baseItem 附魔 / 淬炼前的物品（现有行排行 key 的下标基准）
 * @param enchant 附魔选择
 * @param temper 淬炼选择
 * @param ranks 排行收益表
 * @param opts craft 状态选项
 * @returns 新物品与步骤
 */
function autoFinalMasterwork(
    item: TranscendGearItemConfig,
    baseItem: TranscendGearItemConfig,
    enchant: AutoCraftStep,
    temper: AutoCraftStep,
    ranks: Readonly<Record<string, number | null>>,
    opts: { preserveUnknown: boolean }
): { item: TranscendGearItemConfig; step: AutoCraftStep } {
    if (!getCraftAvailability(item, TRANSCEND_CRAFT_FINAL_MASTERWORK, undefined, opts).available) {
        return { item, step: { kind: "final", changed: false, reason: "craft-gate" } }
    }
    const state = getGearCraftState(item, undefined, opts)
    const targets = getGearFinalMasterworkTargets(item, undefined, opts)
    const baseRolls = Array.isArray(baseItem.affixes) ? baseItem.affixes : []
    const rows = Array.isArray(item.affixes) ? item.affixes : []

    /** 终锻目标行的排行 key：新附魔 / 新淬炼行按本次选择，其余按基线行下标 */
    const keysOf = (index: number, roll: TranscendGearAffixRoll): { base: string; final: string } | undefined => {
        if (enchant.changed && enchant.affixIndex === index && enchant.affixId === roll.affixId) {
            return { base: RANK_KEY.enchant(roll.affixId), final: RANK_KEY.enchantFinal(roll.affixId) }
        }
        if (temper.changed && temper.affixIndex === index && temper.affixId === roll.affixId) {
            const ancient = temper.ancient === true
            return { base: RANK_KEY.temper(roll.affixId, ancient), final: RANK_KEY.temperFinal(roll.affixId, ancient) }
        }
        if (baseRolls[index]?.affixId === roll.affixId) {
            return { base: RANK_KEY.row(index), final: RANK_KEY.rowFinal(index) }
        }
        return undefined
    }

    const candidates = targets.flatMap(index => {
        const roll = rows[index]
        if (!roll) return []
        const keys = keysOf(index, roll)
        if (!keys) return []
        return [{ index, affixId: roll.affixId, delta: finalDelta(ranks, keys.base, keys.final), base: ranks[keys.base] }]
    })
    if (!candidates.length) return { item, step: { kind: "final", changed: false, reason: "no-target" } }

    let best: (typeof candidates)[number] | undefined
    let value = Number.NEGATIVE_INFINITY
    for (const candidate of candidates) {
        if (typeof candidate.delta !== "number" || !Number.isFinite(candidate.delta)) continue
        if (candidate.delta > value + GAIN_EPSILON) {
            best = candidate
            value = candidate.delta
        }
    }
    let usedDelta = true
    if (!best) {
        // 终锻增量不可测：退回基础收益（新行 / 未知词缀可能没有终锻公式）
        usedDelta = false
        for (const candidate of candidates) {
            if (typeof candidate.base !== "number" || !Number.isFinite(candidate.base)) continue
            if (candidate.base > value + GAIN_EPSILON) {
                best = candidate
                value = candidate.base
            }
        }
    }
    if (!best) return { item, step: { kind: "final", changed: false, reason: "income-unavailable" } }

    if (state.finalMasterworkAffixIndex !== undefined) {
        const current = candidates.find(
            candidate =>
                candidate.index === state.finalMasterworkAffixIndex &&
                Math.abs(
                    (usedDelta ? (candidate.delta ?? Number.NEGATIVE_INFINITY) : (candidate.base ?? Number.NEGATIVE_INFINITY)) - value
                ) <= GAIN_EPSILON
        )
        if (current) best = current
    }
    if (best.index === state.finalMasterworkAffixIndex) {
        return { item, step: { kind: "final", changed: false, affixId: best.affixId, reason: "no-improvement" } }
    }
    const next = applyFinalMasterwork(item, best.index, undefined, opts)
    if (next === item) {
        return { item, step: { kind: "final", changed: false, affixId: best.affixId, reason: "no-improvement" } }
    }
    return {
        item: next,
        step: {
            kind: "final",
            changed: true,
            affixId: best.affixId,
            affixIndex: best.index,
            level: getMasterworkMax(),
            costs: operationCosts(TRANSCEND_CRAFT_FINAL_MASTERWORK, state),
        },
    }
}

/**
 * 读取孔位上的宝石 id。
 * @param item 装备物品
 * @param socketIndex 孔位
 * @returns 宝石 id；空孔 / 未开孔为 undefined
 */
function gemAt(item: TranscendGearItemConfig, socketIndex: number): number | undefined {
    const sockets = Array.isArray(item.sockets) ? item.sockets : []
    const socket = sockets.find(entry => Math.round(Number(entry.socketIndex)) === socketIndex)
    return socket === undefined ? undefined : Math.round(Number(socket.gemId)) || undefined
}

/** 宝石组合：逐孔选择（undefined = 保持空孔） */
interface GemCombo {
    item: TranscendGearItemConfig
    emptyCount: number
}

/**
 * 补满镶孔并选择收益最高的宝石组合：
 * 宝石词缀先随排行批量求边际收益，取每孔前若干名参与一次装备求值（组合数很小，保留替换语义）。
 * 空孔在同收益时优先镶嵌（保证做装完整），已镶孔同收益保持原宝石。
 * @param item 当前物品
 * @param context 排行上下文
 * @param ranks 排行收益表
 * @param options 一键做装选项
 * @param opts craft 状态选项
 * @returns 新物品、步骤与总收益
 */
async function autoSocketsAndGems(
    item: TranscendGearItemConfig,
    context: AutoCraftRankContext,
    ranks: Readonly<Record<string, number | null>>,
    options: AutoCraftOptions,
    opts: { preserveUnknown: boolean }
): Promise<{ item: TranscendGearItemConfig; steps: AutoCraftStep[]; gain: number | null }> {
    const steps: AutoCraftStep[] = []
    const maxInlay = getSlotMaxInlayCount(item.slotType)
    let next = item
    if (maxInlay > 0) {
        const socketState = getGearCraftState(next, undefined, opts)
        let opened = 0
        while (getGearItemSocketCount(next) < maxInlay) {
            const created = applyCreateSocket(next)
            if (created === next) break
            next = created
            opened += 1
        }
        if (opened > 0) {
            steps.push({
                kind: "socket",
                changed: true,
                socketCount: opened,
                costs: operationCosts(TRANSCEND_CRAFT_CREATE_SOCKET, socketState, opened),
            })
        }
    }

    const socketCount = getGearItemSocketCount(next)
    const rankedGems = context.gemOptions
        .flatMap(gem => {
            const income = ranks[RANK_KEY.gem(gem.affixId)]
            return typeof income === "number" && Number.isFinite(income) ? [{ ...gem, income }] : []
        })
        .sort((left, right) => right.income - left.income || left.gemId - right.gemId)
    const topGems: { gemId: number; affixId: number }[] = []
    const seenAffix = new Set<number>()
    for (const gem of rankedGems) {
        if (seenAffix.has(gem.affixId)) continue
        seenAffix.add(gem.affixId)
        topGems.push(gem)
        if (topGems.length >= GEM_SHORTLIST) break
    }

    const socketOptions: (number | undefined)[][] = []
    for (let socketIndex = 0; socketIndex < socketCount; socketIndex += 1) {
        const currentGemId = gemAt(next, socketIndex)
        const currentAffixId = currentGemId === undefined ? null : resolveInlayAffixId(currentGemId, next.slotType)
        const choices: (number | undefined)[] = currentGemId === undefined ? [] : [currentGemId]
        for (const gem of topGems) {
            if (gem.gemId === currentGemId) continue
            // 同一宝石词缀（不同等级 id）替换不改变效果
            if (currentAffixId !== null && gem.affixId === currentAffixId) continue
            choices.push(gem.gemId)
        }
        // 空孔且没有可测宝石：保持空孔也是合法组合
        if (!choices.length) choices.push(undefined)
        socketOptions.push(choices)
    }

    /** 应用逐孔选择；保持原样时返回当前物品 */
    const applyChoices = (gemIds: (number | undefined)[]): TranscendGearItemConfig => {
        let candidate = next
        for (let socketIndex = 0; socketIndex < socketCount; socketIndex += 1) {
            const gemId = gemIds[socketIndex]
            const currentGemId = gemAt(next, socketIndex)
            if (gemId === undefined || gemId === currentGemId) continue
            candidate =
                currentGemId === undefined ? applyInlay(candidate, gemId, socketIndex) : replaceSocketGem(candidate, socketIndex, gemId)
            if (candidate === next) return next
        }
        return candidate
    }

    const combos: GemCombo[] = []
    const visit = (socketIndex: number, gemIds: (number | undefined)[]) => {
        if (socketIndex >= socketCount) {
            combos.push({
                item: applyChoices(gemIds),
                emptyCount: gemIds.filter(gemId => gemId === undefined).length,
            })
            return
        }
        for (const gemId of socketOptions[socketIndex]) {
            gemIds[socketIndex] = gemId
            visit(socketIndex + 1, gemIds)
        }
        gemIds[socketIndex] = undefined
    }
    if (socketCount > 0) {
        visit(0, new Array<number | undefined>(socketCount).fill(undefined))
    }
    if (!combos.length) combos.push({ item: next, emptyCount: 0 })

    // 无变化时不必求值；有变化时用一次小批量装备求值同时决定宝石组合与总收益
    if (next === options.item) return { item: next, steps, gain: 0 }
    let gains: (number | null)[]
    try {
        gains = await options.evaluate(
            options.item,
            combos.map(combo => combo.item)
        )
    } catch {
        return { item: next, steps, gain: null }
    }
    const best = bestGainIndex(gains)
    if (best === undefined) return { item: next, steps, gain: null }
    const bestGain = gains[best] as number
    let chosenIndex = best
    // 同收益时优先填满孔位（空孔镶嵌不影响收益也做完整）
    combos.forEach((combo, index) => {
        const gain = gains[index]
        if (typeof gain !== "number" || Math.abs(gain - bestGain) > GAIN_EPSILON) return
        if (combo.emptyCount < combos[chosenIndex].emptyCount) chosenIndex = index
    })
    const chosen = combos[chosenIndex]
    if (chosen.item !== next) {
        const costsState = getGearCraftState(chosen.item, undefined, opts)
        for (let socketIndex = 0; socketIndex < socketCount; socketIndex += 1) {
            const before = gemAt(next, socketIndex)
            const after = gemAt(chosen.item, socketIndex)
            if (after === undefined || after === before) continue
            steps.push({
                kind: "gem",
                changed: true,
                socketIndex,
                gemId: after,
                previousGemId: before,
                costs: operationCosts(TRANSCEND_CRAFT_EQUIP_INLAY, costsState),
            })
        }
    }
    return { item: chosen.item, steps, gain: bestGain }
}

/**
 * 一键做装主流程（单遍贪心，不回滚）。
 * @param options 当前物品、装备位、角色与收益来源
 * @returns 结果物品、逐步结果、合并消耗与总收益
 */
export async function autoCraftGearItem(options: AutoCraftOptions): Promise<AutoCraftResult> {
    const opts = { preserveUnknown: options.preserveUnknown === true }
    const charId = Math.round(Number(options.charId) || 0)
    const steps: AutoCraftStep[] = []
    const original = options.item

    const masterwork = autoMasterwork(original, opts)
    let item = masterwork.item
    steps.push(masterwork.step)
    const baseItem = item

    const state = getGearCraftState(item, undefined, opts)
    const context = buildRankContext(item, state, charId, opts)
    const enchantTargets = getGearEnchantTargets(item, undefined, opts)
    const temperAvailable = getCraftAvailability(item, TRANSCEND_CRAFT_TEMPERING, undefined, opts).available
    // 移除收益不只服务附魔目标：淬炼替换也要用当前行的移除损失做阈值，否则会按候选绝对收益降级
    const needRemoval =
        (state.enchantAffixIndex === undefined && enchantTargets.length > 0) || (state.temperingAffixIndex !== undefined && temperAvailable)
    const loadRemoval = options.removalIncomes
    const removalPromise: Promise<Record<string, number | null> | null> =
        needRemoval && loadRemoval
            ? Promise.resolve()
                  .then(() => loadRemoval(original))
                  .catch(() => null)
            : Promise.resolve(null)
    const rankPromise = context.forms.length ? options.rankIncomes(context.forms) : Promise.resolve({})
    const [removalIncomes, ranks] = await Promise.all([removalPromise, rankPromise])

    const enchant = autoEnchant(item, context, ranks, removalIncomes, opts)
    item = enchant.item
    steps.push(enchant.step)

    const temper = autoTemper(item, context, ranks, removalIncomes, opts)
    item = temper.item
    steps.push(temper.step)

    const final = autoFinalMasterwork(item, baseItem, enchant.step, temper.step, ranks, opts)
    item = final.item
    steps.push(final.step)

    const sockets = await autoSocketsAndGems(item, context, ranks, options, opts)
    item = sockets.item
    steps.push(...sockets.steps)

    return {
        item,
        changed: steps.some(step => step.changed),
        steps,
        costs: mergeCosts(steps.flatMap(step => step.costs ?? [])),
        gain: item === original ? 0 : sockets.gain,
    }
}

/**
 * 真实收益来源：逐条移除收益与 Shift 详情态共享缓存；词缀排行与宝石组合走同一个共享计算 worker。
 * @param source 宿主收益上下文（构筑位 / 装备组 / 完整设置）
 * @param slotId 装备位
 * @returns 一键做装收益来源
 */
export function createAutoCraftIncomeProvider(source: GearAffixIncomeSource, slotId: number): AutoCraftIncomeSource {
    return {
        removalIncomes: item => loadGearAffixIncomes(source, item, slotId),
        rankIncomes: async forms => {
            const result = await requestAffixRankIncomes({
                side: source.side,
                items: [...forms],
                gainContext: source.gainContext,
            })
            const failed = new Set(result.failures.map(failure => failure.key))
            const incomes: Record<string, number | null> = {}
            for (const form of forms) {
                incomes[form.key] = failed.has(form.key) ? null : (result.incomes[form.key] ?? null)
            }
            return incomes
        },
        evaluate: createAutoCraftIncomeEvaluator(source, slotId),
    }
}

/**
 * 真实收益评估：基准 = 当前物品放入构筑位，候选 = 同槽位替换；分片请求共享同一基准。
 * @param source 宿主收益上下文（构筑位 / 装备组 / 完整设置）
 * @param slotId 装备位
 * @returns 一键做装使用的评估函数
 */
export function createAutoCraftIncomeEvaluator(source: GearAffixIncomeSource, slotId: number): AutoCraftEvaluator {
    return async (baselineItem, candidates) => {
        if (!candidates.length) return []
        const baselineGear = withGearItem(source.gear, slotId, baselineItem)
        const gains: (number | null)[] = []
        for (let start = 0; start < candidates.length; start += INCOME_BATCH_SIZE) {
            const batch = candidates.slice(start, start + INCOME_BATCH_SIZE)
            const result = await requestAdditiveIncomes({
                side: source.side,
                baselineGear,
                slotId,
                candidates: batch.map((item, index) => ({ key: `auto-craft:${start + index}`, item })),
                gainContext: source.gainContext,
            })
            const failed = new Set(result.failures.map(failure => failure.key))
            batch.forEach((_, index) => {
                const key = `auto-craft:${start + index}`
                gains.push(failed.has(key) ? null : (result.incomes[key] ?? null))
            })
        }
        return gains
    }
}
