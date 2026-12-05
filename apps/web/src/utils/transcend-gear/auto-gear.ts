import {
    affixes,
    type DnaSeasonAffix,
    type DnaSeasonInlay,
    getGearTemperingAffixPool,
    getMasterworkMax,
    getSlotMaxInlayCount,
    getTranscendSlotType,
    inlays,
    mapTranscendAttr,
    resourceMap,
    TRANSCEND_EQUIP_BASE_SCORE_MAX,
    TRANSCEND_UNIQUE_RARITY_ID,
    type TranscendGearAffixRoll,
    type TranscendGearGroup,
    type TranscendGearItemConfig,
    type TranscendGearSocket,
    type TranscendSlotGroup,
    withGearItem,
} from "@/data"
import { getAffixById, getAffixSummaryParts, getSlotName } from "@/utils/transcendence-gear"
import { getBaseNameOptions, getCurrentSeasonId, getUniqueEquipOptions } from "./catalog"
import {
    buildGearItem,
    canAffixBeAncient,
    createAffixRoll,
    getAffixRollRange,
    getRandomAffixPool,
    isAffixAllowedForChar,
    isAffixConflicting,
    type TranscendGearDraft,
} from "./generation"
import { evaluateGearCandidates, evaluateGearSurvival, type GearIncomeBatchContext } from "./income-core"

/**
 * 升华装备自动生成：按「目标函数卡团队合计」逐槽分阶段贪心，产出收益最高的整套装备。
 * 与做装 UI 共用 `buildGearItem` / 归一化口径；收益评估全部走 `income-core` 的批量 wasm 求值，
 * 因此天赋、既有装备、协战队友 BUFF（如激昂号令护符 +430 昂扬）天然计入稀释。
 */

/** 生成进度日志回调 */
export type AutoGearLog = (message: string) => void

/** 生成上下文：宿主设置 + 参与侧 + 背包快照 */
export interface AutoGearContext extends GearIncomeBatchContext {
    /** 该侧角色 id（角色专属词缀门控；协战侧取 teamN） */
    ownerCharId: number
    /** 该侧的装备位区间（含端点） */
    slotIds: number[]
    /** 该侧原始装备组（生成时整体替换） */
    gear: TranscendGearGroup
}

/** 整套生成结果 */
export interface AutoGearResult {
    /** side → 新装备组（已排序） */
    groups: Partial<Record<TranscendSlotGroup, TranscendGearGroup>>
    /** 逐槽日志摘要 */
    log: string[]
}

/** 写回宿主设置的三组装备（应用自动构筑结果时一并落盘） */
export interface TranscendGearGroupsPatch {
    mainGear?: TranscendGearGroup
    assist1Gear?: TranscendGearGroup
    assist2Gear?: TranscendGearGroup
}

/** 普通品质 id：4 条随机词条 */
const NORMAL_RARITY_ID = 5
/** 单件随机词条上限（与品质 5 / 10 的 minAffixCount 一致） */
const RANDOM_AFFIX_LIMIT = 4
/** 收益评估批次上限（wasm 单次批量配置数；超出时分片，避免单次调用过长） */
const EVAL_BATCH_SIZE = 120

/** 候选评估条目（key 回读收益用） */
interface EvalCandidate {
    key: string
    item: TranscendGearItemConfig | null
}

/** 构筑位展示名 */
const SIDE_LABELS: Record<TranscendSlotGroup, string> = { main: "主控", assist1: "协战一", assist2: "协战二" }
/** 日志用装备位标签：`编号（部位）` */
function slotLabel(slotId: number): string {
    const name = getSlotName(getTranscendSlotType(slotId))
    return name ? `${slotId}（${name}）` : `${slotId}`
}

/** 日志用词条标签：属性摘要，缺失时回落 id */
function affixLabel(affixId: number): string {
    const affix = getAffixById(affixId)
    const summary = affix ? getAffixSummaryParts(affix).join("·") : ""
    return summary || `#${affixId}`
}

/** 日志用宝石标签：资源名，缺失时回落 id */
function gemLabel(gemId: number): string {
    return resourceMap.get(gemId)?.name ?? `#${gemId}`
}

/** 由收益表取某 key 的差分（失败 / 缺失按 -Infinity 处理） */
function gainOf(result: { incomes?: Record<string, number>; failures?: { key: string }[] }, key: string): number {
    if (result.failures?.some(failure => failure.key === key)) return Number.NEGATIVE_INFINITY
    const value = result.incomes?.[key]
    return typeof value === "number" && Number.isFinite(value) ? value : Number.NEGATIVE_INFINITY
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
 * @returns 完整物品
 */
function assemble(slotType: number, draft: TranscendGearDraft): TranscendGearItemConfig {
    return buildGearItem(slotType, {
        ...draft,
        equipBaseScore: TRANSCEND_EQUIP_BASE_SCORE_MAX,
        seasonId: getCurrentSeasonId(),
    })
}

/** 基础草稿：品质 5、第一个基础名、无词条（强度 / 赛季由 `assemble` 统一写入） */
function normalDraft(slotType: number): TranscendGearDraft {
    return {
        rarityId: NORMAL_RARITY_ID,
        iconId: getBaseNameOptions(slotType)[0]?.id,
        randomAffixes: [],
    }
}

/** 暗金草稿：品质 10、指定唯一装、无随机词条 */
function uniqueDraft(uniqueId: number): TranscendGearDraft {
    return {
        rarityId: TRANSCEND_UNIQUE_RARITY_ID,
        uniqueId,
        randomAffixes: [],
    }
}

/**
 * 按槽型取可用宝石（该宝石在此槽型有词缀映射）。
 * @param slotType 槽型
 * @returns 宝石列表
 */
function gemOptions(slotType: number): DnaSeasonInlay[] {
    return inlays.filter(inlay => Object.values(inlay.affixIdsBySlot).some(slotTypes => slotTypes.includes(Math.round(slotType))))
}

/**
 * 在草稿上镶嵌指定宝石（全开孔 + 逐孔写入），返回新物品。
 * @param slotType 槽型
 * @param draft 草稿
 * @param gemIds 每孔宝石 id
 * @returns 新物品
 */
function withGems(slotType: number, draft: TranscendGearDraft, gemIds: readonly number[]): TranscendGearItemConfig {
    const sockets: TranscendGearSocket[] = gemIds.map((gemId, index) => ({ socketIndex: index, gemId }))
    return assemble(slotType, { ...draft, socketCount: gemIds.length, sockets })
}

/**
 * 分批评估候选并回读收益（保持单次 wasm 调用有界）。
 * 基准恒为「该槽为空」的装备组，因此候选差分 = 候选整件贡献，排名与绝对值一致。
 * @param context 宿主上下文
 * @param others 其它槽已定稿的装备组（不含当前槽）
 * @param slotId 装备位
 * @param candidates 候选
 * @returns key → 合计差分
 */
async function evaluate(
    context: AutoGearContext,
    others: TranscendGearGroup,
    slotId: number,
    candidates: readonly EvalCandidate[]
): Promise<Record<string, number>> {
    const gains: Record<string, number> = {}
    for (let start = 0; start < candidates.length; start += EVAL_BATCH_SIZE) {
        const batch = candidates.slice(start, start + EVAL_BATCH_SIZE)
        const result = await evaluateGearCandidates(context, others, slotId, batch)
        for (const candidate of batch) gains[candidate.key] = gainOf(result, candidate.key)
    }
    return gains
}

/**
 * 阶段候选相对当前草稿的边际收益：候选共享已选词条，必须扣除草稿自身贡献，
 * 否则「整件已有伤害」会让每个候选都显示为正收益，生存回退永远不会触发。
 * @param context 宿主上下文
 * @param others 其它槽已定稿的装备组
 * @param slotId 装备位
 * @param current 当前草稿物品
 * @param candidates 候选
 * @returns key → 边际收益
 */
async function evaluateMarginal(
    context: AutoGearContext,
    others: TranscendGearGroup,
    slotId: number,
    current: TranscendGearItemConfig,
    candidates: readonly EvalCandidate[]
): Promise<Record<string, number>> {
    const result = await evaluateGearCandidates(context, others, slotId, [{ key: "__base__", item: current }, ...candidates])
    const base = gainOf(result, "__base__")
    const gains: Record<string, number> = {}
    for (const candidate of candidates) {
        const gain = gainOf(result, candidate.key)
        gains[candidate.key] = !Number.isFinite(base) || !Number.isFinite(gain) ? Number.NEGATIVE_INFINITY : gain - base
    }
    return gains
}

/**
 * 取收益最高的候选 key（全部非正时返回 null）。
 * @param gains key → 收益
 * @returns 最优 key
 */
function bestGain(gains: Readonly<Record<string, number>>): string | null {
    let best: string | null = null
    let value = Number.NEGATIVE_INFINITY
    for (const [key, gain] of Object.entries(gains)) {
        if (gain > value + 1e-9) {
            best = key
            value = gain
        }
    }
    return value > 0 ? best : null
}

/** 从 `kind:id` key 解析词条 id */
function affixIdOf(key: string): number {
    return Number(key.split(":")[1])
}

/** 生存评分计入的属性键（`有效生命` 的组成 + `生命回复`） */
const SURVIVAL_KEYS = new Set(["生命", "护盾", "防御", "减伤", "生命回复"])

/**
 * 词条是否含生存属性（补位词条的类别优先：同为零收益时防御向词条优于移动速度等纯展示词条）。
 * @param affix 词缀
 * @returns 含生存属性为 true
 */
function affixHasSurvivalKey(affix: DnaSeasonAffix): boolean {
    return (affix.addAttrs ?? []).some(entry => entry?.attr && SURVIVAL_KEYS.has(mapTranscendAttr(entry.attr, entry).key))
}

/**
 * 补位词条：生存类优先，同类内按传入顺序（池顺序 = id 升序）。
 * @param options 剩余合法词条
 * @returns 补位词条；无候选时 undefined
 */
function pickFillerAffix(options: readonly DnaSeasonAffix[]): DnaSeasonAffix | undefined {
    return options.find(affixHasSurvivalKey) ?? options[0]
}

/**
 * 逐候选计算装备者生存评分（无伤害收益时的替代目标）：与收益评估同一装配口径。
 * @param context 宿主上下文
 * @param others 其它槽已定稿的装备组（不含当前槽）
 * @param slotId 装备位
 * @param candidates 候选
 * @returns key → 生存评分（不可装配为 -Infinity）
 */
async function evaluateSurvival(
    context: AutoGearContext,
    others: TranscendGearGroup,
    slotId: number,
    candidates: readonly EvalCandidate[],
    current: TranscendGearItemConfig | null = null
): Promise<Record<string, number>> {
    const baseline = evaluateGearSurvival(context, withGearItem(others, slotId, current))
    const gains: Record<string, number> = {}
    for (const candidate of candidates) {
        const score = evaluateGearSurvival(context, withGearItem(others, slotId, candidate.item))
        gains[candidate.key] =
            score === null || baseline === null || !Number.isFinite(score) || !Number.isFinite(baseline)
                ? Number.NEGATIVE_INFINITY
                : score - baseline
    }
    return gains
}

/** 取生存评分最高的 key（全部不可用时 null；平手取先出现者）。 */
function bestFiniteKey(gains: Readonly<Record<string, number>>): string | null {
    let best: string | null = null
    let value = Number.NEGATIVE_INFINITY
    for (const [key, gain] of Object.entries(gains)) {
        if (Number.isFinite(gain) && gain > value) {
            best = key
            value = gain
        }
    }
    return best
}

/**
 * 生成单槽装备：底子 → 随机词条 → 淬炼 → 终锻 → 宝石，逐阶段按边际收益贪心。
 * @param context 宿主上下文
 * @param slotId 装备位
 * @param slotType 槽型
 * @param others 其它槽已定稿的装备组（不含当前槽；收益基准）
 * @param log 日志回调
 * @returns 新物品
 */
async function generateSlot(
    context: AutoGearContext,
    slotId: number,
    slotType: number,
    others: TranscendGearGroup,
    log: AutoGearLog
): Promise<TranscendGearItemConfig> {
    const charId = context.ownerCharId
    const base = normalDraft(slotType)
    const uniqueOptions = getUniqueEquipOptions(slotType)

    // 阶段 A：底子（普通 vs 全部暗金），整件基础 + 专属词条一起计入收益
    const baseCandidates: EvalCandidate[] = [
        { key: "base:normal", item: assemble(slotType, base) },
        ...uniqueOptions.map(equip => ({
            key: `base:${equip.id}`,
            item: assemble(slotType, uniqueDraft(equip.id)),
        })),
    ]
    const baseGains = await evaluate(context, others, slotId, baseCandidates)
    let bestBaseKey = bestGain(baseGains)
    let survivalUsed = false
    if (!bestBaseKey) {
        const survivalGains = await evaluateSurvival(context, others, slotId, baseCandidates)
        bestBaseKey = bestGain(survivalGains) ?? bestFiniteKey(survivalGains) ?? bestFiniteKey(baseGains) ?? "base:normal"
    }
    let isUnique = bestBaseKey !== "base:normal"
    let uniqueId = isUnique ? Number(bestBaseKey.split(":")[1]) : undefined
    const draft: TranscendGearDraft = isUnique ? uniqueDraft(uniqueId!) : { ...base }
    log(
        `槽 ${slotLabel(slotId)}：底子 ${isUnique ? `暗金 ${uniqueOptions.find(equip => equip.id === uniqueId)?.name ?? uniqueId}` : "普通"}`
    )

    // 阶段 B：随机词条（每轮挑边际收益最高的一条；品质 5 / 暗金装备固定 4 条随机词条，
    // 收益耗尽后用池内合法词条补位）
    const randomPool = getRandomAffixPool(slotType)
    const selected: TranscendGearAffixRoll[] = []
    const selectedIds = new Set<number>()
    for (let round = 0; round < RANDOM_AFFIX_LIMIT; round++) {
        const options = randomPool.filter(
            affix =>
                !selectedIds.has(affix.id) &&
                (affix.plan === 2 || affix.plan === 3) &&
                isAffixAllowedForChar(affix, charId) &&
                !isAffixConflicting(affix, selectedIds)
        )
        if (!options.length) break
        const candidates = options.map(affix => ({
            key: `random:${affix.id}`,
            item: assemble(slotType, { ...draft, randomAffixes: [...selected, maxRoll(affix, "random")] }),
        }))
        const currentItem = assemble(slotType, { ...draft, randomAffixes: [...selected] })
        const gains = await evaluateMarginal(context, others, slotId, currentItem, candidates)
        let best = bestGain(gains)
        if (!best) {
            const survivalGains = await evaluateSurvival(context, others, slotId, candidates, currentItem)
            best = bestGain(survivalGains)
            if (best) survivalUsed = true
        }
        // 收益耗尽（无正收益）时用池内剩余合法词条补位，保证生成结果可以在游戏里做出来。
        // 补位优先生存类词条（有效生命组成 + 生命回复，同为零收益时防御向词条更有用），
        // 同类内按池顺序（id 升序），与 Rust 引擎的 fill 口径一致；补位不改变最优解。
        const affix = best ? randomPool.find(item => item.id === affixIdOf(best)) : pickFillerAffix(options)
        if (!affix) break
        selected.push(maxRoll(affix, "random"))
        selectedIds.add(affix.id)
    }
    draft.randomAffixes = selected
    log(`槽 ${slotLabel(slotId)}：随机词条 ${selected.map(roll => affixLabel(roll.affixId)).join("、") || "无"}`)

    // 阶段 C：淬炼词条（池内选边际收益最高者；与随机同 id 可共存）
    const temperAffixes = getGearTemperingAffixPool(slotType)
        .map(info => affixes.find(item => item.id === info.id))
        .filter((affix): affix is DnaSeasonAffix => !!affix && isAffixAllowedForChar(affix, charId))
    const temperCandidates = temperAffixes.map(affix => ({
        key: `temper:${affix.id}`,
        item: assemble(slotType, {
            ...draft,
            temperingAffix: { ...maxRoll(affix, "tempering"), source: "tempering" },
        }),
    }))
    const temperCurrent = assemble(slotType, draft)
    const temperGains = await evaluateMarginal(context, others, slotId, temperCurrent, temperCandidates)
    let bestTemper = bestGain(temperGains)
    if (!bestTemper) {
        bestTemper = bestGain(await evaluateSurvival(context, others, slotId, temperCandidates, temperCurrent))
    }
    if (bestTemper) {
        const affix = temperAffixes.find(item => item.id === affixIdOf(bestTemper))
        if (affix) draft.temperingAffix = { ...maxRoll(affix, "tempering"), source: "tempering" }
    }
    log(`槽 ${slotLabel(slotId)}：淬炼 ${draft.temperingAffix ? affixLabel(draft.temperingAffix.affixId) : "无"}`)

    // 阶段 D：终锻目标（满级精锻 + 全件可承载词条里选边际收益最高者）
    draft.masterworkLevel = getMasterworkMax()
    const finalPool = [
        ...selected.map(roll => affixes.find(item => item.id === roll.affixId)),
        ...(draft.temperingAffix ? [affixes.find(item => item.id === draft.temperingAffix!.affixId)] : []),
    ].filter((affix): affix is DnaSeasonAffix => !!affix && !!affix.maxAffixUpdateFunc)
    const seenFinal = new Set<number>()
    const finalCandidates: EvalCandidate[] = []
    for (const affix of finalPool) {
        if (seenFinal.has(affix.id)) continue
        seenFinal.add(affix.id)
        finalCandidates.push({
            key: `final:${affix.id}`,
            item: assemble(slotType, { ...draft, finalMasterworkAffixId: affix.id }),
        })
    }
    const finalCurrent = assemble(slotType, draft)
    const finalGains = await evaluateMarginal(context, others, slotId, finalCurrent, finalCandidates)
    let bestFinal = bestGain(finalGains)
    if (!bestFinal) {
        bestFinal = bestGain(await evaluateSurvival(context, others, slotId, finalCandidates, finalCurrent))
    }
    if (bestFinal) draft.finalMasterworkAffixId = affixIdOf(bestFinal)
    log(`槽 ${slotLabel(slotId)}：终锻 ${draft.finalMasterworkAffixId !== undefined ? affixLabel(draft.finalMasterworkAffixId) : "无"}`)

    // 阶段 E：宝石（逐孔选边际收益最高者；槽型 8-11 无孔）
    const gemCount = getSlotMaxInlayCount(slotType)
    const gems = gemOptions(slotType)
    const chosenGems: number[] = []
    if (gemCount > 0 && gems.length) {
        for (let index = 0; index < gemCount; index++) {
            const candidates = gems.map(gem => ({
                key: `gem:${gem.id}`,
                item: withGems(slotType, draft, [...chosenGems, gem.id]),
            }))
            const currentItem = chosenGems.length ? withGems(slotType, draft, chosenGems) : assemble(slotType, draft)
            const gains = await evaluateMarginal(context, others, slotId, currentItem, candidates)
            // 镶嵌是用户显式要求：边际伤害正收益优先，否则取生存评分最高的宝石，最后退回任意有限值
            let best = bestGain(gains)
            if (!best) {
                const survivalGains = await evaluateSurvival(context, others, slotId, candidates, currentItem)
                best = bestFiniteKey(survivalGains) ?? bestFiniteKey(gains)
            }
            if (!best) break
            chosenGems.push(Number(best.split(":")[1]))
        }
        draft.sockets = chosenGems.map((gemId, index) => ({ socketIndex: index, gemId }))
        draft.socketCount = chosenGems.length
    }
    log(`槽 ${slotLabel(slotId)}：宝石 ${chosenGems.map(gemLabel).join("、") || "无"}`)

    // 阶段 F：按最终词条组强制重估暗金底子。底子专属效果的价值随本件词条缩放
    // （威力喂养团队光环的泽被万物护符、耐久/范围/效益转化系列），裸底子阶段的比较
    // 结构性低估这类暗金——彼时本件词条尚未生成，必须把成型词条组带回来重比一次。
    if (uniqueOptions.length) {
        const rebaseCandidates: EvalCandidate[] = [
            { key: "base:normal", item: assemble(slotType, { ...draft, rarityId: NORMAL_RARITY_ID, uniqueId: undefined }) },
            ...uniqueOptions.map(equip => ({
                key: `base:${equip.id}`,
                item: assemble(slotType, { ...draft, rarityId: TRANSCEND_UNIQUE_RARITY_ID, uniqueId: equip.id }),
            })),
        ]
        const rebaseGains = await evaluate(context, others, slotId, rebaseCandidates)
        // 择优口径与底子阶段一致：伤害正收益优先，全非正时按生存评分
        let bestRebaseKey = bestGain(rebaseGains)
        if (!bestRebaseKey) {
            const survivalGains = await evaluateSurvival(context, others, slotId, rebaseCandidates)
            bestRebaseKey = bestGain(survivalGains) ?? bestFiniteKey(survivalGains) ?? bestFiniteKey(rebaseGains) ?? "base:normal"
        }
        const currentKey = isUnique ? `base:${uniqueId}` : "base:normal"
        if (bestRebaseKey !== currentKey) {
            const nextIsUnique = bestRebaseKey !== "base:normal"
            const nextUniqueId = nextIsUnique ? Number(bestRebaseKey.split(":")[1]) : undefined
            const nextBase = nextIsUnique ? uniqueDraft(nextUniqueId!) : { ...base }
            draft.rarityId = nextBase.rarityId
            draft.uniqueId = nextBase.uniqueId
            draft.iconId = nextBase.iconId
            log(
                `槽 ${slotLabel(slotId)}：重估底子 ${
                    isUnique ? `暗金 ${uniqueOptions.find(equip => equip.id === uniqueId)?.name ?? uniqueId}` : "普通"
                } → ${nextIsUnique ? `暗金 ${uniqueOptions.find(equip => equip.id === nextUniqueId)?.name ?? nextUniqueId}` : "普通"}`
            )
            isUnique = nextIsUnique
            uniqueId = nextUniqueId
        }
    }

    if (survivalUsed) log(`槽 ${slotLabel(slotId)}：无伤害收益，按有效生命 / 生命回复优先`)
    return assemble(slotType, draft)
}

/**
 * 整套生成 + 一次全槽回溯：所有槽定稿后，用最终其它装备为基准复核每槽选择
 * （先装装备会稀释后续词条收益），只接受真实提升。
 * @param context 单侧上下文
 * @param log 日志回调
 * @returns 新装备组
 */
export async function generateAutoGearSide(context: AutoGearContext, log: AutoGearLog = () => {}): Promise<TranscendGearGroup> {
    let gear: TranscendGearGroup = [...(Array.isArray(context.gear) ? context.gear : [])].sort(
        (left, right) => Math.round(Number(left.slotId)) - Math.round(Number(right.slotId))
    ) as TranscendGearGroup
    for (const slotId of context.slotIds) {
        const slotType = getTranscendSlotType(slotId)
        if (!slotType) continue
        const others = gear.filter(entry => Math.round(Number(entry.slotId)) !== slotId) as TranscendGearGroup
        gear = withGearItem(others, slotId, await generateSlot(context, slotId, slotType, others, log))
    }
    // 回溯：以最终整套为基准，重新生成一次每槽（稀释后的边际收益可能改变最优选）
    log("回溯复核：按最终装备组重新评估各槽选择")
    for (const slotId of context.slotIds) {
        const slotType = getTranscendSlotType(slotId)
        if (!slotType) continue
        const others = gear.filter(entry => Math.round(Number(entry.slotId)) !== slotId) as TranscendGearGroup
        const current = gear.find(entry => Math.round(Number(entry.slotId)) === slotId) as { item?: TranscendGearItemConfig } | undefined
        const item = await generateSlot(context, slotId, slotType, others, log)
        if (!current?.item) continue
        const result = await evaluateGearCandidates(context, others, slotId, [
            { key: "current", item: current.item },
            { key: "candidate", item },
        ])
        const candidateDamage = gainOf(result, "candidate")
        const currentDamage = gainOf(result, "current")
        // 伤害有差异按伤害；命中 epsilon 时按生存评分（无收益装备的替代目标）
        let better = candidateDamage > currentDamage + 1e-9
        if (!better && Math.abs(candidateDamage - currentDamage) <= 1e-9) {
            const currentScore = evaluateGearSurvival(context, withGearItem(others, slotId, current.item))
            const candidateScore = evaluateGearSurvival(context, withGearItem(others, slotId, item))
            better = currentScore !== null && candidateScore !== null && candidateScore > currentScore + 1e-9
        }
        if (better) gear = withGearItem(others, slotId, item)
    }
    return gear
}

/**
 * 生成全部参与侧装备。
 * @param contexts 各侧上下文
 * @param log 日志回调
 * @returns side → 新装备组
 */
export async function generateAutoGear(contexts: readonly AutoGearContext[], log: AutoGearLog = () => {}): Promise<AutoGearResult> {
    const groups: Partial<Record<TranscendSlotGroup, TranscendGearGroup>> = {}
    const logLines: string[] = []
    const append: AutoGearLog = message => {
        logLines.push(message)
        log(message)
    }
    for (const context of contexts) {
        append(`开始生成 ${SIDE_LABELS[context.side]} 装备（${context.slotIds.length} 槽）`)
        groups[context.side] = await generateAutoGearSide(context, append)
        append(`完成 ${SIDE_LABELS[context.side]} 装备生成`)
    }
    return { groups, log: logLines }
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
