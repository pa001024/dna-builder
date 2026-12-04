import {
    affixes,
    type CharSettings,
    getGearTemperingAffixPool,
    getTranscendSlotType,
    inlays,
    normalizeCharSettings,
    participatingTargetSides,
    resourceMap,
    slots,
} from "@/data"
import {
    applyInventoryEffectLevels,
    runWasmAutogear,
    type WasmAutogearInput,
    type WasmAutogearLabels,
    type WasmLogSink,
} from "@/data/CalcWasm"
import { getAffixSummaryParts } from "@/utils/transcendence-gear"
import { type AutoGearContext, type AutoGearResult, materializeAutoGearGroups } from "./auto-gear"
import { getUniqueEquipOptions } from "./catalog"
import { getBaseAffix, getRandomAffixPool } from "./generation"

/**
 * 升华装备自动生成的原生引擎入口：请求准备（归一化 / 背包特效等级物化 / 参与侧）在 worker 内完成，
 * 搜索全程走 `dobcc_autogear`（与 TS `generateAutoGear` 同算法），结果按做装口径物化成装备组。
 * wasm 不可用时由调用方回退 TS 路径；wasm 执行错误原样上抛。
 */

/** 收集本批生成可能出现在日志里的展示名（部位 / 词条 / 暗金 / 宝石）。 */
function buildLabels(contexts: readonly AutoGearContext[]): WasmAutogearLabels {
    const slotLabels: Record<string, string> = {}
    const affixLabels: Record<string, string> = {}
    const uniqueLabels: Record<string, string> = {}
    const gemLabels: Record<string, string> = {}
    const affixById = new Map(affixes.map(affix => [affix.id, affix]))
    const addAffix = (affixId: number): void => {
        if (!affixId || affixLabels[String(affixId)]) return
        const affix = affixById.get(affixId)
        if (affix) affixLabels[String(affixId)] = getAffixSummaryParts(affix).join("·") || `#${affixId}`
    }
    for (const context of contexts) {
        for (const slotId of context.slotIds) {
            const slotType = getTranscendSlotType(slotId)
            if (!slotType) continue
            const slotName = slots.find(slot => slot.id === slotType)?.name
            if (slotName) slotLabels[String(slotType)] = slotName
            for (const affix of getRandomAffixPool(slotType)) addAffix(affix.id)
            for (const info of getGearTemperingAffixPool(slotType)) addAffix(info.id)
            const base = getBaseAffix(slotType)
            if (base) addAffix(base.id)
            for (const equip of getUniqueEquipOptions(slotType)) {
                uniqueLabels[String(equip.id)] = equip.name
                addAffix(equip.affixId)
            }
            for (const gem of inlays) {
                const available = Object.values(gem.affixIdsBySlot).some(slotTypes => slotTypes.includes(Math.round(slotType)))
                const name = available ? resourceMap.get(gem.id)?.name : undefined
                if (name) gemLabels[String(gem.id)] = name
            }
        }
    }
    return { slots: slotLabels, affixes: affixLabels, uniques: uniqueLabels, gems: gemLabels }
}

/**
 * 构造原生自动配装请求：宿主设置只归一化一次，各侧只带自身角色 / 装备位 / 基准装备组。
 * @param contexts 各侧上下文
 * @returns wasm 请求
 */
export function buildAutoGearNativeRequest(contexts: readonly AutoGearContext[]): WasmAutogearInput {
    const first = contexts[0]
    if (!first) throw new Error("缺少生成上下文")
    const charId = first.charId
    // 与收益内核同口径：先归一化，再把 useGlobal 侧的背包特效等级写进 effectConfig
    const settings: CharSettings = applyInventoryEffectLevels(normalizeCharSettings(first.settings), charId, first.inv)
    return {
        charId,
        settings,
        targetSides: participatingTargetSides(settings, charId),
        sides: contexts.map(context => ({
            side: context.side,
            ownerCharId: context.ownerCharId,
            slotIds: context.slotIds,
            baseline: Array.isArray(context.gear) ? context.gear : [],
        })),
        labels: buildLabels(contexts),
    }
}

/**
 * 原生引擎生成整套装备（不可用时抛 `WasmUnavailableError`，由调用方回退 TS）。
 * @param contexts 各侧上下文
 * @param onLog 进度日志（Rust 搜索期间逐行推送）
 * @returns side → 新装备组 + 逐槽日志
 */
export async function generateAutoGearNative(contexts: readonly AutoGearContext[], onLog?: WasmLogSink): Promise<AutoGearResult> {
    const call = await runWasmAutogear(buildAutoGearNativeRequest(contexts), onLog)
    return { groups: materializeAutoGearGroups(call.value.groups), log: call.value.log }
}
