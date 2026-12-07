<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { computed, ref, watch } from "vue"
import { useGameText } from "@/composables/useGameText"
import { gainValueClass } from "@/composables/useGearGainReference"
import { resourceMap, type TranscendGearItemConfig } from "@/data"
import {
    type AutoCraftResult,
    type AutoCraftStep,
    autoCraftGearItem,
    createAutoCraftIncomeProvider,
} from "@/utils/transcend-gear/auto-craft"
import {
    type GearAffixLine,
    type GearSocketLine,
    getGearAffixTitle,
    getItemAffixLines,
    getItemSocketLines,
} from "@/utils/transcend-gear/display"
import { formatRelativeGain, gearItemKey } from "@/utils/transcend-gear/gain"
import type { GearAffixIncomeSource } from "@/utils/transcend-gear/income"
import { cleanGameMarkup } from "@/utils/transcendence-display"
import { getAffixById, getAffixSummaryParts } from "@/utils/transcendence-gear"
import TranscendGearAffixRow from "./TranscendGearAffixRow.vue"

const { t } = useTranslation()
const { gt } = useGameText()

const props = withDefaults(
    defineProps<{
        item: TranscendGearItemConfig
        slotId: number
        charId: number
        preserveUnknown: boolean
        affixIncomeSource?: GearAffixIncomeSource | null
    }>(),
    { affixIncomeSource: null }
)

const emit = defineEmits<{
    (event: "apply", item: TranscendGearItemConfig): void
}>()

/** 一键做装是否可用：需要宿主完整构筑收益上下文 */
const autoCraftAvailable = computed(() => Boolean(props.affixIncomeSource))
const autoCrafting = ref(false)
const autoCraftPlanning = ref(false)
const autoCraftError = ref(false)
const autoCraftResult = ref<AutoCraftResult | null>(null)
const autoCraftStatus = ref("")
/** 方案缓存键与在飞请求：物品 / 上下文变化即失效，悬停与点击共用同一份结果 */
let autoCraftPlanKey: string | null = null
let autoCraftPromise: Promise<AutoCraftResult | null> | null = null
let autoCraftRequestId = 0

/** 方案缓存键：构筑上下文 + 装备位 + 角色 + 当前物品 */
const autoCraftKey = computed(() => {
    const source = props.affixIncomeSource
    if (!source) return null
    return [source.key, source.side, props.slotId, props.charId, props.preserveUnknown ? 1 : 0, gearItemKey(props.item)].join("\u0000")
})

watch(autoCraftKey, () => {
    autoCraftRequestId += 1
    autoCraftPlanKey = null
    autoCraftPromise = null
    autoCraftResult.value = null
    autoCraftError.value = false
    autoCraftPlanning.value = false
})

/**
 * 计算一键做装方案：按上下文 + 物品缓存，悬停与点击共用同一在飞请求。
 * @returns 方案结果；无收益上下文 / 计算失败时为 null
 */
async function ensureAutoCraftPlan(): Promise<AutoCraftResult | null> {
    const source = props.affixIncomeSource
    const key = autoCraftKey.value
    if (!source || !key) return null
    if (autoCraftResult.value && autoCraftPlanKey === key) return autoCraftResult.value
    if (autoCraftPromise && autoCraftPlanKey === key) return autoCraftPromise
    const id = ++autoCraftRequestId
    autoCraftPlanKey = key
    autoCraftPlanning.value = true
    autoCraftError.value = false
    const promise = autoCraftGearItem({
        item: props.item,
        slotId: props.slotId,
        charId: props.charId,
        preserveUnknown: props.preserveUnknown,
        ...createAutoCraftIncomeProvider(source, props.slotId),
    })
        .then(result => {
            if (id === autoCraftRequestId) autoCraftResult.value = result
            return result
        })
        .catch(() => {
            if (id === autoCraftRequestId) {
                autoCraftResult.value = null
                autoCraftError.value = true
            }
            return null
        })
        .finally(() => {
            if (id === autoCraftRequestId) {
                autoCraftPlanning.value = false
                autoCraftPromise = null
            }
        })
    autoCraftPromise = promise
    return promise
}

/**
 * 词缀展示名（与预览卡同口径：摘要分段 / 效果前缀 / 未知词条）。
 * @param affixId 词缀 id
 * @returns 展示文本
 */
function autoCraftAffixName(affixId: number | undefined): string {
    if (affixId === undefined) return ""
    const affix = getAffixById(affixId)
    return cleanGameMarkup(
        getGearAffixTitle(affix, affix ? getAffixSummaryParts(affix) : [], gt, {
            effect: t("common.effect_label"),
            unknown: t("transcend-build.gear_unknown"),
        })
    )
}

/**
 * 宝石展示名。
 * @param gemId 宝石 id
 * @returns 展示文本
 */
function autoCraftGemName(gemId: number | undefined): string {
    if (gemId === undefined) return ""
    const name = resourceMap.get(gemId)?.name
    return name ? gt(name) : `#${gemId}`
}

/**
 * 孔位宝石展示名（优先使用孔位行已解析的名称 / 快照）。
 * @param line 孔位行
 * @returns 展示文本
 */
function autoCraftSocketName(line: GearSocketLine): string {
    return line.name ? gt(line.name) : autoCraftGemName(line.gemId)
}

/**
 * 单步操作文案。
 * @param step 一键做装步骤
 * @returns 展示文本
 */
function autoCraftOperationText(step: AutoCraftStep): string {
    if (step.kind === "masterwork") {
        return t("transcend-build.craft_auto_op_masterwork", { from: step.levelFrom ?? 0, to: step.level ?? 0 })
    }
    if (step.kind === "enchant") {
        return t("transcend-build.craft_auto_op_enchant", {
            from: autoCraftAffixName(step.targetAffixId),
            to: autoCraftAffixName(step.affixId),
        })
    }
    if (step.kind === "temper") {
        // 太古 / 终锻图标由词缀行标记槽展示（与预览卡同规则），操作文案不再重复文字标记
        return t("transcend-build.craft_auto_op_temper", { name: autoCraftAffixName(step.affixId) })
    }
    if (step.kind === "final") return t("transcend-build.craft_auto_op_final", { name: autoCraftAffixName(step.affixId) })
    if (step.kind === "socket") return t("transcend-build.craft_auto_op_socket", { count: step.socketCount ?? 0 })
    return step.previousGemId === undefined
        ? t("transcend-build.craft_auto_op_gem_add", {
              name: autoCraftGemName(step.gemId),
              index: (step.socketIndex ?? 0) + 1,
          })
        : t("transcend-build.craft_auto_op_gem_replace", {
              from: autoCraftGemName(step.previousGemId),
              to: autoCraftGemName(step.gemId),
              index: (step.socketIndex ?? 0) + 1,
          })
}

/** 结果词缀行（下标 → 行）：附魔 / 淬炼 / 终锻按预览卡标记规则展示 */
const autoCraftResultLines = computed(() =>
    indexAffixLines(getItemAffixLines(autoCraftResult.value?.item ?? props.item, props.slotId))
)

/**
 * 步骤对应的结果词缀行（仅附魔 / 淬炼 / 终锻）。
 * @param step 一键做装步骤
 * @returns 预览卡词缀行；无对应行时 undefined
 */
function autoCraftStepLine(step: AutoCraftStep): GearAffixLine | undefined {
    if (step.kind !== "enchant" && step.kind !== "temper" && step.kind !== "final") return undefined
    if (step.affixIndex === undefined) return undefined
    return autoCraftResultLines.value.get(step.affixIndex)
}

/** 已变更操作（文案 + 结果词缀行） */
const autoCraftOperations = computed(() =>
    (autoCraftResult.value?.steps ?? [])
        .filter(step => step.changed)
        .map((step, index) => ({
            key: `${step.kind}:${index}`,
            text: autoCraftOperationText(step),
            line: autoCraftStepLine(step),
        }))
)

/** 一行 diff */
interface AutoCraftDiffRow {
    key: string
    kind: "added" | "removed" | "changed"
    label?: string
    /** 预览卡渲染行（数值由 diff 列展示，行内数值 / 区间清空） */
    line?: GearAffixLine
    before?: string
    after?: string
}

/**
 * 复制预览卡渲染行并隐藏数值：diff 的数值变化由右侧红绿列统一展示。
 * @param line 词缀行
 * @returns 仅保留标题 / 标记的行
 */
function autoCraftDiffLine(line: GearAffixLine): GearAffixLine {
    return { ...line, valueText: "", rangeText: "" }
}

/**
 * 词缀行按下标建索引（专属行 affixIndex = -1，不参与 diff）。
 * @param lines 词缀行
 * @returns 下标 → 行
 */
function indexAffixLines(lines: readonly GearAffixLine[]): Map<number, GearAffixLine> {
    const map = new Map<number, GearAffixLine>()
    for (const line of lines) {
        if (line.affixIndex === undefined || line.affixIndex < 0) continue
        map.set(line.affixIndex, line)
    }
    return map
}

/** 词缀数值 diff：同下标同词缀比较数值 / 太古 / 终锻，同下标不同词缀拆成移除 + 新增 */
const autoCraftAffixDiff = computed<AutoCraftDiffRow[]>(() => {
    const result = autoCraftResult.value
    if (!result) return []
    const beforeLines = indexAffixLines(getItemAffixLines(props.item, props.slotId))
    const afterLines = autoCraftResultLines.value
    const rows: AutoCraftDiffRow[] = []
    const indices = [...new Set([...beforeLines.keys(), ...afterLines.keys()])].sort((left, right) => left - right)
    for (const index of indices) {
        const before = beforeLines.get(index)
        const after = afterLines.get(index)
        if (before && after && before.roll.affixId === after.roll.affixId) {
            if (before.valueText === after.valueText && before.ancient === after.ancient && before.finalMasterwork === after.finalMasterwork) continue
            rows.push({
                key: `affix:${index}`,
                kind: "changed",
                line: autoCraftDiffLine(after),
                before: before.valueText,
                after: after.valueText,
            })
            continue
        }
        if (before) {
            rows.push({
                key: `affix:${index}:before`,
                kind: "removed",
                line: autoCraftDiffLine(before),
                before: before.valueText,
            })
        }
        if (after) {
            rows.push({
                key: `affix:${index}:after`,
                kind: "added",
                line: autoCraftDiffLine(after),
                after: after.valueText,
            })
        }
    }
    return rows
})

/** 宝石 diff（按孔位比较） */
const autoCraftGemDiff = computed<AutoCraftDiffRow[]>(() => {
    const result = autoCraftResult.value
    if (!result) return []
    const before = new Map(getItemSocketLines(props.item).map(line => [line.socketIndex, line]))
    const after = new Map(getItemSocketLines(result.item).map(line => [line.socketIndex, line]))
    const rows: AutoCraftDiffRow[] = []
    const indices = [...new Set([...before.keys(), ...after.keys()])].sort((left, right) => left - right)
    for (const index of indices) {
        const beforeLine = before.get(index)
        const afterLine = after.get(index)
        if (beforeLine && afterLine && beforeLine.gemId === afterLine.gemId) continue
        const label = t("transcend-build.craft_auto_socket_index", { index: index + 1 })
        if (beforeLine && afterLine) {
            rows.push({
                key: `gem:${index}`,
                kind: "changed",
                label,
                before: autoCraftSocketName(beforeLine),
                after: autoCraftSocketName(afterLine),
            })
        } else if (beforeLine) {
            rows.push({ key: `gem:${index}:before`, kind: "removed", label, before: autoCraftSocketName(beforeLine) })
        } else if (afterLine) {
            rows.push({ key: `gem:${index}:after`, kind: "added", label, after: autoCraftSocketName(afterLine) })
        }
    }
    return rows
})

/**
 * 一键做装结果摘要（已变更操作拼接）。
 * @param result 一键做装结果
 * @returns 展示文本
 */
function describeAutoCraft(result: AutoCraftResult): string {
    const operations = result.steps.filter(step => step.changed).map(autoCraftOperationText)
    return operations.length
        ? t("transcend-build.craft_auto_done", { steps: operations.join(" · ") })
        : t("transcend-build.craft_auto_no_change")
}

/** 一键做装：复用在飞 / 缓存的方案，装备未变时一次回写 */
async function runAutoCraft(): Promise<void> {
    if (!props.affixIncomeSource || autoCrafting.value) return
    const startItem = props.item
    autoCrafting.value = true
    autoCraftStatus.value = ""
    try {
        const result = await ensureAutoCraftPlan()
        if (!result) {
            autoCraftStatus.value = t("transcend-build.craft_auto_failed")
            return
        }
        if (props.item !== startItem) {
            autoCraftStatus.value = t("transcend-build.craft_auto_stale")
            return
        }
        if (result.item !== startItem) emit("apply", result.item)
        autoCraftStatus.value = describeAutoCraft(result)
    } finally {
        autoCrafting.value = false
    }
}
</script>

<template>
    <div class="ml-auto flex max-w-full flex-col items-end gap-1">
        <span class="inline-flex" data-auto-craft-trigger @pointerenter="ensureAutoCraftPlan" @focusin="ensureAutoCraftPlan">
            <FullTooltip side="top" size="wide">
                <button
                    type="button"
                    class="btn btn-xs btn-primary"
                    :disabled="!autoCraftAvailable || autoCrafting"
                    data-auto-craft
                    @click="runAutoCraft"
                >
                    <span v-if="autoCrafting" class="loading loading-spinner loading-xs" />
                    <Icon v-else icon="ri:magic-line" class="size-3.5" />
                    {{ autoCrafting ? t("transcend-build.craft_auto_running") : t("transcend-build.craft_auto") }}
                </button>
                <template #tooltip>
                    <div class="max-h-[70vh] space-y-2 overflow-auto text-[0.75em]" data-auto-craft-plan>
                        <div class="flex flex-wrap items-baseline gap-2">
                            <span class="font-medium">{{ t("transcend-build.craft_auto") }}</span>
                            <span
                                v-if="autoCraftResult?.changed && autoCraftResult.gain !== null"
                                class="font-orbitron tabular-nums"
                                :class="gainValueClass(autoCraftResult.gain)"
                                data-auto-craft-gain
                            >
                                {{ formatRelativeGain(autoCraftResult.gain) }}
                            </span>
                        </div>
                        <p v-if="!autoCraftAvailable" class="text-warning/80">{{ t("transcend-build.craft_auto_need_context") }}</p>
                        <p v-else-if="autoCraftError" class="text-warning/80">{{ t("transcend-build.craft_auto_failed") }}</p>
                        <p v-else-if="autoCraftPlanning && !autoCraftResult" class="text-base-content/50">
                            {{ t("transcend-build.craft_auto_running") }}
                        </p>
                        <p v-else-if="autoCraftResult && !autoCraftResult.changed" class="text-base-content/60">
                            {{ t("transcend-build.craft_auto_no_change") }}
                        </p>
                        <template v-else-if="autoCraftResult">
                            <div class="space-y-0.5" data-auto-craft-operations>
                                <span class="text-base-content/45">{{ t("transcend-build.craft_auto_operations") }}</span>
                                <ul class="space-y-1">
                                    <li v-for="row in autoCraftOperations" :key="row.key" class="text-base-content/75">
                                        <span>{{ row.text }}</span>
                                        <TranscendGearAffixRow
                                            v-if="row.line"
                                            :line="row.line"
                                            :slot-id="props.slotId"
                                            :char-id="props.charId"
                                            preview
                                            dense
                                            :show-roll="false"
                                            class="mt-0.5"
                                        />
                                    </li>
                                </ul>
                            </div>
                            <div v-if="autoCraftAffixDiff.length" class="space-y-0.5" data-auto-craft-affix-diff>
                                <span class="text-base-content/45">{{ t("transcend-build.craft_auto_changes") }}</span>
                                <div
                                    v-for="row in autoCraftAffixDiff"
                                    :key="row.key"
                                    class="flex items-baseline justify-between gap-2"
                                    :data-diff-kind="row.kind"
                                >
                                    <div class="min-w-0 flex-1" :class="row.kind === 'removed' ? 'opacity-60 line-through' : ''">
                                        <TranscendGearAffixRow
                                            v-if="row.line"
                                            :line="row.line"
                                            :slot-id="props.slotId"
                                            :char-id="props.charId"
                                            preview
                                            dense
                                            :show-roll="false"
                                        />
                                        <span
                                            v-else
                                            class="block truncate"
                                            :class="row.kind === 'removed' ? 'text-error/80' : row.kind === 'added' ? 'text-success' : 'text-base-content/70'"
                                        >
                                            {{ row.label }}
                                        </span>
                                    </div>
                                    <span class="shrink-0 font-orbitron tabular-nums">
                                        <span v-if="row.before" class="text-error/80 line-through">{{ row.before }}</span>
                                        <span v-if="row.before && row.after" class="mx-1 text-base-content/30">→</span>
                                        <span v-if="row.after" class="text-success">{{ row.after }}</span>
                                    </span>
                                </div>
                            </div>
                            <div v-if="autoCraftGemDiff.length" class="space-y-0.5" data-auto-craft-gem-diff>
                                <span class="text-base-content/45">{{ t("transcend-build.craft_auto_gems") }}</span>
                                <div
                                    v-for="row in autoCraftGemDiff"
                                    :key="row.key"
                                    class="flex items-baseline justify-between gap-2"
                                    :data-diff-kind="row.kind"
                                >
                                    <span
                                        class="min-w-0 flex-1 truncate"
                                        :class="row.kind === 'removed' ? 'text-error/80' : row.kind === 'added' ? 'text-success' : 'text-base-content/70'"
                                    >
                                        {{ row.label }}
                                    </span>
                                    <span class="shrink-0 font-orbitron tabular-nums">
                                        <span v-if="row.before" class="text-error/80 line-through">{{ row.before }}</span>
                                        <span v-if="row.before && row.after" class="mx-1 text-base-content/30">→</span>
                                        <span v-if="row.after" class="text-success">{{ row.after }}</span>
                                    </span>
                                </div>
                            </div>
                            <div class="space-y-0.5" data-auto-craft-costs>
                                <span class="text-base-content/45">{{ t("transcend-build.craft_auto_costs") }}</span>
                                <div class="flex flex-wrap items-center gap-1.5">
                                    <ResourceCostItem
                                        v-for="row in autoCraftResult.costs"
                                        :key="row.id"
                                        :value="[row.count, row.id, 'Resource']"
                                        mini
                                    />
                                    <span v-if="!autoCraftResult.costs.length" class="text-base-content/45">
                                        {{ t("transcend-build.craft_cost_none") }}
                                    </span>
                                </div>
                            </div>
                        </template>
                    </div>
                </template>
            </FullTooltip>
        </span>
        <p
            v-if="autoCraftStatus"
            class="max-w-full wrap-break-word text-right text-[0.625rem] leading-relaxed text-base-content/45"
            data-auto-craft-status
        >{{ autoCraftStatus }}</p>
    </div>
</template>
