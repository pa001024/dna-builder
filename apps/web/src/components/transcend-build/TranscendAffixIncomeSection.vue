<script setup lang="ts">
import { useLocalStorage } from "@vueuse/core"
import { useTranslation } from "i18next-vue"
import { computed, ref, watch } from "vue"
import { useAffixIncomeRank } from "@/composables/useAffixIncomeRank"
import { useGameText } from "@/composables/useGameText"
import { gainValueClass } from "@/composables/useGearGainReference"
import type { TranscendBuildSettings, TranscendSlotGroup } from "@/data"
import {
    AFFIX_RANK_SIDE_SLOT_TYPES,
    type AffixRankFormSelection,
    type AffixRankRow,
    DEFAULT_AFFIX_RANK_SELECTION,
    isAffixRankMasterworkLocked,
    isAffixRankSelectionAvailable,
    isAffixRankSideUsable,
    normalizeAffixRankSelection,
} from "@/utils/transcend-gear/affix-income-rank"
import { getGearAffixTitle } from "@/utils/transcend-gear/display"
import { formatRelativeGain } from "@/utils/transcend-gear/gain"
import type { GearGainContext } from "@/utils/transcend-gear/income"
import { getAffixSummaryParts, getSlotName } from "@/utils/transcendence-gear"
import RichText from "../RichText.vue"

/**
 * 升华词缀收益排行：随机 ∪ 淬炼词缀按 id 去重，一行一词缀，展示当前勾选形态叠加到当前构筑的边际收益。
 * 词缀按勾选形态（精锻 / 太古 / 终锻可叠加）折算为 BUFF 载荷参与计算（与 buff 收益同口径），
 * 不模拟装备 / 槽位 / 词缀条数；「适用部位」只作做装参考。
 * 太古 / 终锻隐含满级精锻；勾选时精锻锁定开启。
 */

const props = defineProps<{
    settings: TranscendBuildSettings
    /** 宿主完整构筑收益上下文（原构筑页必传；缺失时只列词缀不求收益） */
    gainContext?: GearGainContext | null
}>()

const { t } = useTranslation()
const { gt } = useGameText()

/** 构筑位 tab（主控常驻；协战需启用且配了角色才可测，收益参考值按侧独立计算） */
const SIDE_TABS: { side: TranscendSlotGroup; labelKey: string }[] = [
    { side: "main", labelKey: "transcend-build.mode_main" },
    { side: "assist1", labelKey: "transcend-build.mode_assist1" },
    { side: "assist2", labelKey: "transcend-build.mode_assist2" },
]

/** 侧可测判定：主控常驻；协战需启用且已配角色 */
function sideUsable(side: TranscendSlotGroup): boolean {
    return isAffixRankSideUsable(props.settings, side)
}

/** 当前构筑位（持久化；所选协战不可用时回退主控） */
const sidePref = useLocalStorage<TranscendSlotGroup>("transcend-affix-income-side", "main")
const activeSide = computed<TranscendSlotGroup>(() => (sideUsable(sidePref.value) ? sidePref.value : "main"))

/** 槽位筛选：0 = 全部；纯展示过滤（同侧各槽位同一词缀数值一致，不重算） */
const slotFilter = ref(0)
watch(activeSide, () => {
    slotFilter.value = 0
})

/** 当前侧实际出现的槽型（由行集合推导：空池槽位不出筛选片） */
const sideSlotTypes = computed<number[]>(() => {
    const seen = new Set<number>()
    for (const row of rows.value) {
        for (const slotType of row.slotTypes) seen.add(slotType)
    }
    return AFFIX_RANK_SIDE_SLOT_TYPES[activeSide.value].filter(slotType => seen.has(slotType))
})

/** 形态勾选（持久化；太古 / 终锻强制精锻，不落盘） */
const formSelection = useLocalStorage<AffixRankFormSelection>("transcend-affix-income-form", { ...DEFAULT_AFFIX_RANK_SELECTION })

/** 精锻锁定：太古或终锻勾选时必然含满级精锻 */
const masterworkLocked = computed(() => isAffixRankMasterworkLocked(formSelection.value))

/** 有效勾选（锁定覆盖用户偏好；缺省字段按默认值补齐） */
const effectiveSelection = computed<AffixRankFormSelection>(() => normalizeAffixRankSelection(formSelection.value))

/** 单列排序状态（持久化）：默认降序 */
const sortDesc = useLocalStorage<boolean>("transcend-affix-income-sort-desc", true)

const { rows, incomes, valueTexts, loading } = useAffixIncomeRank({
    settings: () => props.settings,
    gainContext: () => props.gainContext,
    selection: () => effectiveSelection.value,
    side: () => activeSide.value,
})

/** 词缀标题的界面标签（与装备卡同口径） */
const affixLabels = computed(() => ({ effect: t("common.effect_label"), unknown: t("transcend-build.gear_unknown") }))

/** 词缀标题（保留富文本标签；摘要分段与装备卡同口径） */
function affixTitle(row: AffixRankRow): string {
    return getGearAffixTitle(row.affix, getAffixSummaryParts(row.affix), gt, affixLabels.value)
}

/** 当前勾选形态对词缀不可用（缺太古 / 终锻公式） */
function selectionUnavailable(row: AffixRankRow): boolean {
    return !isAffixRankSelectionAvailable(row.affix, effectiveSelection.value)
}

/** 部位名（游戏原文译文） */
function slotName(slotType: number): string {
    return gt(getSlotName(slotType))
}

/** 行排序：按槽位筛选（纯展示过滤）后按单列收益排，未算出 / 不可测量沉底，词缀 id 稳定次序 */
const sortedRows = computed<AffixRankRow[]>(() => {
    const direction = sortDesc.value ? 1 : -1
    const filtered = slotFilter.value > 0 ? rows.value.filter(row => row.slotTypes.includes(slotFilter.value)) : rows.value
    return [...filtered].sort((left, right) => {
        const a = incomes.value[left.affix.id]
        const b = incomes.value[right.affix.id]
        const av = typeof a === "number" ? a : -Infinity
        const bv = typeof b === "number" ? b : -Infinity
        if (av !== bv) return (bv - av) * direction
        return left.affix.id - right.affix.id
    })
})

/** 点击列头：切换升降序 */
function toggleSort(): void {
    sortDesc.value = !sortDesc.value
}

/** 单元格是否处于求值中（未算出且勾选形态可用） */
function cellPending(row: AffixRankRow): boolean {
    return incomes.value[row.affix.id] === undefined && !selectionUnavailable(row)
}

/** 行标记：可叠加方式（随机 / 淬炼） */
function poolTagKeys(row: AffixRankRow): string[] {
    const keys: string[] = []
    if (row.pools.random) keys.push("transcend-build.gear_source_random")
    if (row.pools.temper) keys.push("transcend-build.gear_source_tempering")
    return keys
}
</script>

<template>
    <div class="space-y-2" data-affix-income-rank>
        <!-- 构筑位 tab + 槽位筛选：协战收益参考值按侧独立计算（默认主控）；槽位筛选纯展示过滤不重算 -->
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <div class="inline-flex items-center border border-base-content/15" data-affix-income-sides>
                <button
                    v-for="tab in SIDE_TABS"
                    :key="tab.side"
                    type="button"
                    class="h-6 px-2 text-[0.6875rem] transition-colors"
                    :class="[
                        activeSide === tab.side ? 'bg-primary/15 font-semibold text-primary' : 'text-base-content/55 hover:text-base-content/80',
                        !sideUsable(tab.side) ? 'cursor-not-allowed opacity-40' : 'cursor-pointer',
                    ]"
                    :disabled="!sideUsable(tab.side)"
                    :title="!sideUsable(tab.side) ? t('transcend-build.assist_needs_char') : undefined"
                    :data-affix-income-side="tab.side"
                    :data-affix-income-side-active="activeSide === tab.side ? '1' : undefined"
                    @click="sidePref = tab.side"
                >
                    {{ t(tab.labelKey) }}
                </button>
            </div>
            <div class="inline-flex flex-wrap items-center border border-base-content/15" data-affix-income-slots>
                <button
                    type="button"
                    class="h-6 cursor-pointer px-2 text-[0.6875rem] transition-colors"
                    :class="slotFilter === 0 ? 'bg-primary/15 font-semibold text-primary' : 'text-base-content/55 hover:text-base-content/80'"
                    data-affix-income-slot-filter="0"
                    @click="slotFilter = 0"
                >
                    {{ t("common.all") }}
                </button>
                <button
                    v-for="slotType in sideSlotTypes"
                    :key="slotType"
                    type="button"
                    class="h-6 cursor-pointer px-2 text-[0.6875rem] transition-colors"
                    :class="slotFilter === slotType ? 'bg-primary/15 font-semibold text-primary' : 'text-base-content/55 hover:text-base-content/80'"
                    :data-affix-income-slot-filter="slotType"
                    @click="slotFilter = slotType"
                >
                    {{ slotName(slotType) }}
                </button>
            </div>
        </div>
        <!-- 形态勾选 + 口径说明：太古 / 终锻隐含满级精锻 -->
        <div class="flex flex-wrap items-center gap-x-3 gap-y-1.5">
            <label
                class="inline-flex items-center gap-1 text-[0.6875rem] text-base-content/65"
                :class="masterworkLocked ? 'cursor-not-allowed opacity-60' : 'cursor-pointer'"
                :title="masterworkLocked ? t('transcend-build.affix_income_masterwork_locked') : undefined"
            >
                <input
                    v-model="formSelection.masterwork"
                    type="checkbox"
                    class="checkbox checkbox-primary checkbox-xs"
                    :disabled="masterworkLocked"
                    data-affix-income-form-toggle="masterwork"
                    :data-affix-income-form-locked="masterworkLocked ? '1' : undefined"
                />
                {{ t("transcend-build.gear_masterwork") }}
            </label>
            <label class="inline-flex cursor-pointer items-center gap-1 text-[0.6875rem] text-base-content/65">
                <input v-model="formSelection.ancient" type="checkbox" class="checkbox checkbox-primary checkbox-xs" data-affix-income-form-toggle="ancient" />
                {{ t("transcend-build.gear_ancient") }}
            </label>
            <label class="inline-flex cursor-pointer items-center gap-1 text-[0.6875rem] text-base-content/65">
                <input
                    v-model="formSelection.finalMasterwork"
                    type="checkbox"
                    class="checkbox checkbox-primary checkbox-xs"
                    data-affix-income-form-toggle="finalMasterwork"
                />
                {{ t("transcend-build.gear_final") }}
            </label>
            <span v-if="loading" class="text-[0.625rem] text-base-content/40" data-affix-income-loading>{{ t("transcend-build.gear_income_loading") }}</span>
            <span v-else class="ml-auto text-[0.625rem] text-base-content/35" data-affix-income-count>{{ sortedRows.length }}/{{ rows.length }}</span>
        </div>
        <p class="text-[0.625rem] leading-relaxed text-base-content/40" data-affix-income-note>{{ t("transcend-build.affix_income_note") }}</p>

        <div v-if="sortedRows.length" class="overflow-x-auto" data-affix-income-table>
            <table class="w-full border-collapse text-[0.6875rem]">
                <thead>
                    <tr class="border-b border-base-content/15 text-left text-[0.625rem] text-base-content/45">
                        <th class="py-1 pr-2 font-medium">{{ t("transcend-build.gear_affixes") }}</th>
                        <th class="min-w-28 py-1 pr-2 font-medium">{{ t("transcend-build.affix_income_host") }}</th>
                        <th
                            class="w-16 cursor-pointer py-1 pr-1 text-right font-medium text-primary select-none hover:text-primary/80"
                            data-affix-income-sort="current"
                            @click="toggleSort"
                        >
                            <span class="inline-flex items-center justify-end gap-0.5">
                                {{ t("char-build.income") }}
                                <Icon :icon="sortDesc ? 'ri:arrow-down-line' : 'ri:arrow-up-line'" class="size-3" />
                            </span>
                        </th>
                    </tr>
                </thead>
                <tbody>
                    <tr
                        v-for="row in sortedRows"
                        :key="row.affix.id"
                        class="border-b border-base-content/8 last:border-b-0 hover:bg-base-content/4"
                        :data-affix-income-row="row.affix.id"
                    >
                        <td class="max-w-0 min-w-40 py-1 pr-2">
                            <div class="flex min-w-0 items-center gap-1.5">
                                <span class="min-w-0 truncate text-base-content/80" :title="row.affix.desc">
                                    <RichText :text="affixTitle(row)" />
                                </span>
                                <span
                                    v-for="key in poolTagKeys(row)"
                                    :key="key"
                                    class="shrink-0 border border-base-content/20 px-0.5 text-[0.5625rem] leading-tight text-base-content/45"
                                >
                                    {{ t(key) }}
                                </span>
                            </div>
                        </td>
                        <td class="min-w-28 py-1 pr-2 text-[0.625rem] leading-tight text-base-content/45" data-affix-income-host>
                            <template v-for="(slotType, index) in row.slotTypes" :key="slotType">
                                <span v-if="index > 0" class="text-base-content/25">/</span>
                                <span>{{ slotName(slotType) }}</span>
                            </template>
                        </td>
                        <td
                            class="w-16 py-1 pr-1 text-right tabular-nums"
                            :title="selectionUnavailable(row) ? t('transcend-build.affix_income_blocked_rule') : undefined"
                            data-affix-income-cell="current"
                        >
                            <span v-if="selectionUnavailable(row)" class="text-base-content/30">—</span>
                            <template v-else>
                                <div class="leading-tight text-base-content/75" data-affix-income-value>{{ valueTexts[row.affix.id] || "—" }}</div>
                                <div class="leading-tight text-[0.625rem]" :class="gainValueClass(incomes[row.affix.id])">
                                    <span v-if="cellPending(row)" class="inline-block size-1.5 animate-pulse rounded-full bg-base-content/25" />
                                    <template v-else>{{ formatRelativeGain(incomes[row.affix.id] ?? null) }}</template>
                                </div>
                            </template>
                        </td>
                    </tr>
                </tbody>
            </table>
        </div>
        <p v-else class="py-6 text-center text-[0.6875rem] text-base-content/35" data-affix-income-empty>
            {{ t("transcend-build.affix_income_empty") }}
        </p>
    </div>
</template>
