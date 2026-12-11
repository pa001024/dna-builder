import {
    affixes,
    type DnaSeasonAffix,
    getMasterworkMax,
    getTranscendSlotType,
    TRANSCEND_EQUIP_BASE_SCORE_MAX,
    TRANSCEND_UNIQUE_RARITY_ID,
    type TranscendGearAffixRoll,
    type TranscendGearGroup,
    type TranscendGearItemConfig,
    type TranscendGearSocket,
    type TranscendSlotGroup,
} from "@/data"
import { getBaseNameOptions, getCurrentSeasonId } from "./catalog"
import { buildGearItem, canAffixBeAncient, createAffixRoll, getAffixRollRange, type TranscendGearDraft } from "./generation"
import type { GearIncomeBatchContext } from "./income-core"

/** 普通品质 id：4 条随机词条 */
const NORMAL_RARITY_ID = 5

/**
 * 原生升华装备搜索结果的物化（`dobcc_autogear` → 装备组）。
 * 与 TS 生成器（`auto-gear.ts`，仅 parity oracle）共享同一份构造口径；
 * 本模块只做纯构造，不引入任何构筑求值依赖，worker 生产链可安全打包。
 */

/** 生成上下文：宿主设置 + 参与侧 + 背包快照 */
export interface AutoGearContext extends GearIncomeBatchContext {
    /** 该侧角色 id（角色专属词缀门控；协战侧取 teamN） */
    ownerCharId: number
    /** 该侧的装备位区间（含端点） */
    slotIds: number[]
    /** 该侧原始装备组（生成时整体替换） */
    gear: TranscendGearGroup
}

/** 写回宿主设置的三组装备（应用自动构筑结果时一并落盘） */
export interface TranscendGearGroupsPatch {
    mainGear?: TranscendGearGroup
    assist1Gear?: TranscendGearGroup
    assist2Gear?: TranscendGearGroup
}

/** 生成进度日志回调 */
export type AutoGearLog = (message: string) => void

/** 整套生成结果 */
export interface AutoGearResult {
    /** side → 新装备组（已排序） */
    groups: Partial<Record<TranscendSlotGroup, TranscendGearGroup>>
    /** 逐槽日志摘要 */
    log: string[]
}

/** 原生搜索返回的单槽选择（`dobcc_autogear` 结果条目） */
export interface AutoGearChoice {
    slotId: number
    uniqueId: number | null
    randomAffixIds: number[]
    temperingAffixId: number | null
    finalAffixId: number | null
    gemIds: number[]
}

/**
 * 构造一条「满 roll + 太古」的词缀（基础 / 专属 / 宝石词条不支持太古时保持 false）。
 * @param affix 词缀数据
 * @param source 来源
 * @returns 词缀 roll
 */
function maxRoll(affix: DnaSeasonAffix, source: NonNullable<TranscendGearAffixRoll["source"]>): TranscendGearAffixRoll {
    const roll = createAffixRoll(affix, source, TRANSCEND_EQUIP_BASE_SCORE_MAX)
    // 淬炼档位不受 createAffixRoll 的随机规则覆盖：按满档位（plan 范围上限）取值
    const rollLevel = source === "tempering" ? getAffixRollRange(affix, TRANSCEND_EQUIP_BASE_SCORE_MAX).max : roll.rollLevel
    return { ...roll, rollLevel, ancient: canAffixBeAncient(affix) }
}

/**
 * 由草稿核心字段组装装备（统一出口，保证 craft 状态 / 快照 / 归一化口径与做装一致）。
 * @param slotType 槽型
 * @param draft 草稿
 * @returns 装备格
 */
function assemble(slotType: number, draft: TranscendGearDraft): TranscendGearItemConfig {
    return buildGearItem(slotType, {
        ...draft,
        equipBaseScore: TRANSCEND_EQUIP_BASE_SCORE_MAX,
        seasonId: getCurrentSeasonId(),
    })
}

function normalDraft(slotType: number): TranscendGearDraft {
    return {
        rarityId: NORMAL_RARITY_ID,
        iconId: getBaseNameOptions(slotType)[0]?.id,
        randomAffixes: [],
    }
}

function uniqueDraft(uniqueId: number): TranscendGearDraft {
    return {
        rarityId: TRANSCEND_UNIQUE_RARITY_ID,
        uniqueId,
        randomAffixes: [],
    }
}

function withGems(slotType: number, draft: TranscendGearDraft, gemIds: readonly number[]): TranscendGearItemConfig {
    const sockets: TranscendGearSocket[] = gemIds.map((gemId, index) => ({ socketIndex: index, gemId }))
    return assemble(slotType, { ...draft, socketCount: gemIds.length, sockets })
}

/**
 * 把原生搜索的选择物化成装备格（与做装 UI 同口径：满强度、满 roll、太古、精锻满级、逐孔宝石）。
 * @param choice 单槽选择
 * @returns 装备格；槽位非法时 null
 */
export function materializeAutoGearChoice(choice: AutoGearChoice): { slotId: number; item: TranscendGearItemConfig } | null {
    const slotId = Math.round(Number(choice.slotId))
    const slotType = getTranscendSlotType(slotId)
    if (!slotType) return null
    const draft: TranscendGearDraft = choice.uniqueId ? uniqueDraft(choice.uniqueId) : normalDraft(slotType)
    draft.randomAffixes = choice.randomAffixIds
        .map(id => affixes.find(item => item.id === id))
        .filter((affix): affix is DnaSeasonAffix => !!affix)
        .map(affix => maxRoll(affix, "random"))
    if (choice.temperingAffixId) {
        const affix = affixes.find(item => item.id === choice.temperingAffixId)
        if (affix) draft.temperingAffix = { ...maxRoll(affix, "tempering"), source: "tempering" }
    }
    draft.masterworkLevel = getMasterworkMax()
    draft.finalMasterworkAffixId = choice.finalAffixId ?? undefined
    const item = choice.gemIds.length ? withGems(slotType, draft, choice.gemIds) : assemble(slotType, draft)
    return { slotId, item }
}

/**
 * 物化整套原生搜索结果：side → 排序后的装备组。
 * @param groups 原生侧 → 选择数组
 * @returns side → 新装备组
 */
export function materializeAutoGearGroups(
    groups: Partial<Record<TranscendSlotGroup, readonly AutoGearChoice[]>>
): Partial<Record<TranscendSlotGroup, TranscendGearGroup>> {
    const output: Partial<Record<TranscendSlotGroup, TranscendGearGroup>> = {}
    for (const [side, choices] of Object.entries(groups)) {
        output[side as TranscendSlotGroup] = (choices ?? [])
            .map(choice => materializeAutoGearChoice(choice))
            .filter((entry): entry is { slotId: number; item: TranscendGearItemConfig } => !!entry)
            .sort((left, right) => left.slotId - right.slotId) as TranscendGearGroup
    }
    return output
}
