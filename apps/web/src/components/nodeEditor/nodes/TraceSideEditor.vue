<script setup lang="ts">
import { computed } from "vue"
import { useGameText } from "@/composables/useGameText"
import { charMap, type TranscendSlotGroup } from "@/data"
import { isSkillLevelAttrKey } from "@/data/skillLevels"
import {
    buildTraceRootCards,
    type TraceSettingsSource,
    type TraceStack,
} from "@/data/traceEffects"
import { formatProp } from "@/util"
import CoverageDialog from "../../CoverageDialog.vue"
import NumberInput from "../../NumberInput.vue"

/**
 * 节点图溯源编辑器：单构筑位的根源开关 + 等级 / 覆盖率 + 效果展示。
 * 与原版页 BuffSectionBody 的溯源区同口径（`buildTraceRootCards` 展示，`setTrace*` 写回由父级完成），
 * 不计算收益（worker 按签名求值，结果行不显示收益）。
 */
const props = defineProps<{
    /** 构筑位 */
    side: TranscendSlotGroup
    /** 该侧角色 id；0 表示未配置（空态） */
    charId: number
    /** 完整构筑配置（用于跨侧效果与 requiresBuff 判定；缺失时仅按本侧渲染） */
    settings: TraceSettingsSource | null
    /** 本侧溯源状态（节点数据，优先于 settings 中的同侧字段） */
    sideTrace: { traceOffRoots?: number[]; traceStacks?: TraceStack[] }
    /** 本侧手动 BUFF 名称（requiresBuff 判定用；缺省取 settings 同侧） */
    buffNames?: string[]
    /** 只读：连入构筑覆盖时锁定编辑（显示静态配置） */
    readonly?: boolean
}>()

const emit = defineEmits<{
    /** 切换某根源激活状态 */
    toggleTrace: [side: TranscendSlotGroup, root: number]
    /** 设置某根源生效等级 */
    setTraceLevel: [side: TranscendSlotGroup, root: number, level: number]
    /** 设置某根源覆盖率 */
    setTraceCoverage: [side: TranscendSlotGroup, root: number, coverage: number]
}>()

const { gt } = useGameText()

const charName = computed(() => charMap.get(props.charId)?.名称 ?? "")
const charIcon = computed(() => {
    const icon = charMap.get(props.charId)?.icon
    return typeof icon === "string" && icon ? icon : ""
})

/** 展示用设置投影：节点数据优先（编辑后重算完成前不闪回旧值），完整配置仅补全跨侧上下文 */
const viewSettings = computed((): TraceSettingsSource => {
    const base = (props.settings ?? {}) as Record<string, any>
    const override: Record<string, any> = {}
    if (props.sideTrace.traceOffRoots !== undefined) override.traceOffRoots = props.sideTrace.traceOffRoots
    if (props.sideTrace.traceStacks !== undefined) override.traceStacks = props.sideTrace.traceStacks
    if (props.side === "main") return { ...base, ...override }
    const teamKey = props.side === "assist1" ? "team1" : "team2"
    return { ...base, [teamKey]: props.charId, [props.side]: { ...(base[props.side] ?? {}), ...override } }
})

const cards = computed(() => {
    if (!(props.charId > 0)) return []
    const options: { charId?: number; buffNames?: Record<string, string[]> } = props.side === "main" ? { charId: props.charId } : {}
    if (props.buffNames) options.buffNames = { [props.side]: [...props.buffNames] }
    try {
        return buildTraceRootCards(viewSettings.value, props.side, options)
    } catch (error) {
        console.warn("节点溯源卡片构建失败", error)
        return []
    }
})

/** 根源标题：角色名 + N溯（与派生 BUFF 命名一致） */
const cardTitle = (root: number) => `${charName.value}${root}溯`
/** 根源游戏原文 */
const cardDescription = (root: number) => gt(charMap.get(props.charId)?.溯源?.[root - 1] ?? "")
/** 数值属性条目（技能等级三键已在 attrs 内） */
const cardAttrs = (attrs: Record<string, number | string>) =>
    Object.entries(attrs).filter(([, value]) => typeof value === "number" && Number.isFinite(value)) as [string, number][]
/** 动态表达式条目（字符串原文，与 BUFF tooltip 的表达式行同口径；节点图无构筑上下文不求值） */
const cardExprs = (attrs: Record<string, number | string>) => Object.entries(attrs).filter(([, value]) => typeof value === "string") as [string, string][]
/** 是否有属性可展示（数值或表达式） */
const cardHasAttrs = (attrs: Record<string, number | string>) => Object.keys(attrs).length > 0
/** 是否有可缩放的数值属性（技能等级三键与表达式不随覆盖率缩放，纯这类根源不显示覆盖率控件） */
const cardHasScalableAttrs = (attrs: Record<string, number | string>) =>
    Object.entries(attrs).some(([key, value]) => typeof value === "number" && !isSkillLevelAttrKey(key))
</script>

<template>
    <div v-if="charId > 0 && cards.length > 0" class="space-y-1" :class="{ 'pointer-events-none opacity-60': readonly }">
        <div class="flex items-center gap-1.5 border-b border-base-content/10 pb-1">
            <img v-if="charIcon" :src="charIcon" :alt="charName" class="size-4 shrink-0 rounded-full border border-base-content/15 object-cover object-top" />
            <span class="min-w-0 flex-1 truncate text-[0.6875rem] font-semibold text-base-content/85">{{ charName }}溯源</span>
            <span class="shrink-0 text-[0.625rem] text-base-content/40">开关 / 等级 / 覆盖率</span>
        </div>
        <ul class="flex flex-col divide-y divide-base-content/10">
            <li
                v-for="card in cards"
                :key="`${side}:${card.root}`"
                data-trace-card
                data-trace-row
                :data-trace-side="side"
                :data-trace-root="card.root"
                :data-trace-active="card.active"
                class="flex min-w-0 cursor-pointer items-start gap-2 py-1.5 transition-opacity hover:bg-base-200/50"
                :class="{ 'opacity-45': !card.active }"
                @click="emit('toggleTrace', side, card.root)"
            >
                <span class="w-5 shrink-0 pt-px text-right font-mono text-[0.6875rem] leading-5 tabular-nums text-base-content/35">
                    {{ card.root }}
                </span>
                <div class="min-w-0 flex-1">
                    <div class="text-xs font-semibold leading-5">{{ cardTitle(card.root) }}</div>
                    <p v-if="cardDescription(card.root)" class="mt-0.5 text-[0.6875rem] leading-4 whitespace-pre-line text-base-content/55">
                        {{ cardDescription(card.root) }}
                    </p>
                    <p v-if="!card.conditionMet && card.note" class="mt-0.5 text-[0.6875rem] leading-4 text-warning/90">
                        {{ card.note }}
                    </p>
                    <div v-if="cardHasAttrs(card.attrs)" class="mt-0.5 flex flex-wrap gap-1">
                        <span
                            v-for="[key, value] in cardAttrs(card.attrs)"
                            :key="key"
                            class="border border-base-content/10 bg-base-content/4 px-1 py-px text-[0.625rem] leading-4 text-base-content/70"
                        >
                            {{ key }} {{ formatProp(key, value) }}
                        </span>
                        <span
                            v-for="[key, expr] in cardExprs(card.attrs)"
                            :key="key"
                            class="border border-primary/20 bg-primary/6 px-1 py-px text-[0.625rem] leading-4 text-primary/80"
                            :title="expr"
                        >
                            {{ key }} {{ expr }}
                        </span>
                    </div>
                </div>
                <div class="flex shrink-0 items-center gap-1.5" @click.stop>
                    <div v-if="card.mx > 1" class="flex items-center gap-1">
                        <span class="text-[0.625rem] tracking-wide text-base-content/40">Lv.</span>
                        <NumberInput
                            v-if="card.active"
                            :model-value="card.level"
                            :min="1"
                            :max="card.mx"
                            @update:model-value="emit('setTraceLevel', side, card.root, $event)"
                        />
                        <span v-else class="text-[0.6875rem] text-base-content/70 tabular-nums">{{ card.level }}</span>
                    </div>
                    <CoverageDialog
                        v-if="card.active && cardHasScalableAttrs(card.attrs)"
                        :coverage="card.coverage"
                        @update-coverage="emit('setTraceCoverage', side, card.root, $event)"
                    />
                    <input
                        type="checkbox"
                        class="toggle toggle-xs toggle-primary shrink-0"
                        :checked="card.active"
                        :aria-label="cardTitle(card.root)"
                        data-trace-switch
                        @click.stop
                        @change="emit('toggleTrace', side, card.root)"
                    />
                </div>
            </li>
        </ul>
    </div>
</template>
