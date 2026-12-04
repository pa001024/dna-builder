import {
    affixes,
    type DnaSeasonAffix,
    getGearTemperingAffixPool,
    getMasterworkMax,
    getTranscendSlotType,
    slots,
    type TranscendBuildSettings,
    type TranscendGearAffixRoll,
    type TranscendSlotGroup,
} from "@/data"
import { getSideSlotIds } from "@/utils/transcend-build"
import type { AffixIncomeFormInput } from "./affix-income-core"
import { getAffixValuePresentation } from "./display"
import { getRandomAffixPool, isAffixAllowedForChar } from "./generation"

/**
 * 升华词缀收益排行的纯逻辑：
 * 词缀池（随机 ∪ 淬炼，按 id 去重）→ 行集合 → 当前勾选形态的 BUFF 载荷。
 *
 * 口径：
 * - 收益不依赖装备 / 槽位 / 词缀条数：每个词缀按「满档 roll + 勾选形态」折算成合成 BUFF，
 *   直接叠加到当前构筑求边际收益（与 buff 收益同口径）；
 * - 勾选精锻 = 满级 10；勾选太古 / 终锻时隐含满级精锻，可同时勾选叠加；
 * - 全不勾 = 基础形态（精锻 0）；「适用部位」只描述词缀可出现的槽型，不参与收益测量。
 */

/** 单列形态的勾选状态（太古 / 终锻隐含满级精锻） */
export interface AffixRankFormSelection {
    masterwork: boolean
    ancient: boolean
    finalMasterwork: boolean
}

/** 默认勾选：太古 + 终锻 + 满级精锻 */
export const DEFAULT_AFFIX_RANK_SELECTION: AffixRankFormSelection = {
    masterwork: true,
    ancient: true,
    finalMasterwork: true,
}

/** 规范化勾选：太古 / 终锻强制开启精锻；缺省字段按默认值补齐 */
export function normalizeAffixRankSelection(selection?: Partial<AffixRankFormSelection> | null): AffixRankFormSelection {
    const next: AffixRankFormSelection = {
        masterwork: selection?.masterwork !== false,
        ancient: selection?.ancient === true,
        finalMasterwork: selection?.finalMasterwork === true,
    }
    if (next.ancient || next.finalMasterwork) next.masterwork = true
    return next
}

/** 勾选状态的稳定缓存键 */
export function affixRankSelectionKey(selection: AffixRankFormSelection): string {
    return `${selection.masterwork ? 1 : 0}${selection.ancient ? 1 : 0}${selection.finalMasterwork ? 1 : 0}`
}

/** 构筑位可测判定：主控常驻；协战需启用且已配角色（与收益口径同源） */
export function isAffixRankSideUsable(settings: TranscendBuildSettings, side: TranscendSlotGroup): boolean {
    const loadout = settings[side]
    return Boolean(loadout?.enabled && loadout.charId)
}

/** 精锻锁定：太古 / 终锻勾选时必然含满级精锻 */
export function isAffixRankMasterworkLocked(selection: AffixRankFormSelection): boolean {
    return selection.ancient || selection.finalMasterwork
}

/** 词缀入池方式：随机池（含显式部位）/ 淬炼池；两者可兼有（同 id 随机与淬炼可共存） */
export interface AffixRankPools {
    random: boolean
    temper: boolean
}

/** 槽型的入池类型：随机 / 淬炼 / 两者（部位列按此着色） */
export type AffixRankSlotPool = "random" | "temper" | "both"

/** 词缀逐槽型的入池类型表（只含可入池的槽型，升序） */
export type AffixRankSlotTypePools = { slotType: number; pool: AffixRankSlotPool }[]

/** 排行中的一行（一个词缀） */
export interface AffixRankRow {
    affix: DnaSeasonAffix
    /** 入池方式（随机 / 淬炼可同为 true） */
    pools: AffixRankPools
    /** 逐槽型的入池类型表（纯静态数据；部位列着色与筛选用） */
    slotTypePools: AffixRankSlotTypePools
    /** 当前构筑位下的适用部位（规划时结转，避免逐次重算） */
    slotTypes: number[]
}

/** 槽型随机池判定：与 `getRandomAffixPool` 同口径的成员查询 */
function isAffixInRandomPool(affix: DnaSeasonAffix, slotType: number): boolean {
    return getRandomAffixPool(slotType).some(entry => entry.id === affix.id)
}

/** 槽型淬炼池判定（直接按池归属，不走随机池回退） */
function isAffixInTemperPool(affix: DnaSeasonAffix, slotType: number): boolean {
    return getGearTemperingAffixPool(slotType).some(entry => entry.id === affix.id)
}

/** 槽型入池表的静态缓存（键为词缀对象身份；数据包水合替换词缀对象后自然失效） */
const slotTypePoolsCache = new WeakMap<DnaSeasonAffix, AffixRankSlotTypePools>()

/**
 * 词缀逐槽型的入池类型：随机池 / 淬炼池成员资格逐槽判定（纯静态数据，与构筑无关）。
 * @param affix 词缀
 * @returns 升序槽型的入池类型表（空 = 该词缀不入任何池）
 */
export function getAffixRankSlotTypePools(affix: DnaSeasonAffix): AffixRankSlotTypePools {
    const cached = slotTypePoolsCache.get(affix)
    if (cached) return cached
    const result: AffixRankSlotTypePools = []
    for (const slot of slots) {
        const random = isAffixInRandomPool(affix, slot.id)
        const temper = isAffixInTemperPool(affix, slot.id)
        if (!random && !temper) continue
        result.push({ slotType: slot.id, pool: random && temper ? "both" : random ? "random" : "temper" })
    }
    slotTypePoolsCache.set(affix, result)
    return result
}

/** 全词缀池缓存：数据包换入会替换数组，按引用与长度校验后重建（结果只读） */
let affixRankPoolCache: {
    affixSource: readonly unknown[]
    slotSource: readonly unknown[]
    affixCount: number
    value: { affix: DnaSeasonAffix; pools: AffixRankPools }[]
} | null = null

/**
 * 全词缀池：随机词缀 ∪ 淬炼词缀按 id 去重（同一 id 只占一行），并标注入池方式。
 * 基础 / 专属 / 宝石词缀不入池。结果按数据包引用缓存，设置变更热路径不重复全表扫描。
 * @returns 按 id 升序的词缀与入池方式
 */
export function collectAffixRankPool(): { affix: DnaSeasonAffix; pools: AffixRankPools }[] {
    if (
        affixRankPoolCache &&
        affixRankPoolCache.affixSource === affixes &&
        affixRankPoolCache.slotSource === slots &&
        affixRankPoolCache.affixCount === affixes.length
    ) {
        return affixRankPoolCache.value
    }
    const byId = new Map<number, { affix: DnaSeasonAffix; pools: AffixRankPools }>()
    for (const slot of slots) {
        for (const affix of getRandomAffixPool(slot.id)) {
            const entry = byId.get(affix.id) ?? { affix, pools: { random: false, temper: false } }
            entry.pools.random = true
            byId.set(affix.id, entry)
        }
        for (const info of getGearTemperingAffixPool(slot.id)) {
            const affix = affixes.find(item => item.id === info.id)
            if (!affix) continue
            const entry = byId.get(affix.id) ?? { affix, pools: { random: false, temper: false } }
            entry.pools.temper = true
            byId.set(affix.id, entry)
        }
    }
    const value = [...byId.values()].sort((left, right) => left.affix.id - right.affix.id)
    affixRankPoolCache = { affixSource: affixes, slotSource: slots, affixCount: affixes.length, value }
    return value
}

/** 各构筑位的槽型集合（槽型 id 升序去重；由数据层的槽位映射推导，主控含戒指双槽同型 7） */
export const AFFIX_RANK_SIDE_SLOT_TYPES: Record<TranscendSlotGroup, readonly number[]> = {
    main: [...new Set(getSideSlotIds("main").map(slotId => Math.round(getTranscendSlotType(slotId))))].sort((left, right) => left - right),
    assist1: [...new Set(getSideSlotIds("assist1").map(slotId => Math.round(getTranscendSlotType(slotId))))].sort(
        (left, right) => left - right
    ),
    assist2: [...new Set(getSideSlotIds("assist2").map(slotId => Math.round(getTranscendSlotType(slotId))))].sort(
        (left, right) => left - right
    ),
}

/** 当前勾选形态对词缀是否可用（太古 / 终锻要求词缀带对应公式；与任何装备无关的固有口径） */
export function isAffixRankSelectionAvailable(affix: DnaSeasonAffix, selection: AffixRankFormSelection): boolean {
    if (selection.ancient && !affix.ancientFunc) return false
    if (selection.finalMasterwork && !affix.maxAffixUpdateFunc) return false
    return true
}

/**
 * 词缀在构筑位下的可用部位：优先随机池槽型（随机 / 兼备）；
 * 本侧只有淬炼池槽型时（如协战专属的纯淬炼词缀）回退到淬炼槽型。
 */
function resolveAffixRankSlotTypes(slotTypePools: AffixRankSlotTypePools, side: TranscendSlotGroup): number[] {
    const own = new Set(AFFIX_RANK_SIDE_SLOT_TYPES[side])
    const inSide = slotTypePools.filter(entry => own.has(entry.slotType))
    const random = inSide.filter(entry => entry.pool !== "temper").map(entry => entry.slotType)
    return random.length ? random : inSide.map(entry => entry.slotType)
}

/**
 * 词缀在当前勾选形态下的 BUFF 载荷输入：满档 roll + 精锻 / 太古 / 终锻勾选。
 * 只描述词缀自身，不涉及装备或槽位。
 * @param affix 词缀
 * @param selection 勾选状态（应由 `normalizeAffixRankSelection` 规范化）
 * @returns 收益请求的形态参数
 */
export function getAffixRankForm(
    affix: DnaSeasonAffix,
    selection: AffixRankFormSelection,
    masterworkLevel = getMasterworkMax()
): AffixIncomeFormInput {
    return {
        affixId: affix.id,
        rollLevel: Math.max(1, Math.round(affix.totalValueLevel || 1)),
        masterworkLevel: selection.masterwork ? masterworkLevel : 0,
        ancient: selection.ancient,
        finalMasterwork: selection.finalMasterwork,
    }
}

/**
 * 被测词缀在当前勾选形态下的最终数值文本（固有口径）。
 * @param affix 被测词缀
 * @param selection 勾选状态
 * @returns 展示文本；形态不存在 / 无属性词缀时为空串
 */
export function getAffixRankValueText(
    affix: DnaSeasonAffix,
    selection: AffixRankFormSelection,
    masterworkLevel = getMasterworkMax()
): string {
    if (!isAffixRankSelectionAvailable(affix, selection)) return ""
    const form = getAffixRankForm(affix, selection, masterworkLevel)
    const roll: TranscendGearAffixRoll = {
        affixId: form.affixId,
        rollLevel: form.rollLevel,
        masterworkLevel: form.masterworkLevel,
        ancient: form.ancient,
        finalMasterwork: form.finalMasterwork,
        source: "random",
    }
    return getAffixValuePresentation(affix, roll).valueText
}

/**
 * 构建指定构筑位的词缀收益排行行集合：词缀池逐词缀过滤角色门控与该侧槽型可用性，
 * 该侧未启用 / 未配角色时返回空集。主控只用槽型 1-7 的词缀，协战只用 8-11
 * （协战专属池 211 不会混入主控，反之亦然）。
 * @param settings 升华构筑设置（宿主 facade）
 * @param side 构筑位
 * @returns 行集合（按词缀 id 升序）
 */
export function planAffixRankRows(settings: TranscendBuildSettings, side: TranscendSlotGroup): AffixRankRow[] {
    if (!isAffixRankSideUsable(settings, side)) return []
    const charId = settings[side].charId
    const ownSlotTypes = new Set(AFFIX_RANK_SIDE_SLOT_TYPES[side])
    const rows: AffixRankRow[] = []
    for (const { affix, pools } of collectAffixRankPool()) {
        if (!isAffixAllowedForChar(affix, charId)) continue
        const slotTypePools = getAffixRankSlotTypePools(affix)
        if (!slotTypePools.some(entry => ownSlotTypes.has(entry.slotType))) continue
        rows.push({ affix, pools, slotTypePools, slotTypes: resolveAffixRankSlotTypes(slotTypePools, side) })
    }
    return rows
}
