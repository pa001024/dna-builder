<script setup lang="ts">
import { useLocalStorage } from "@vueuse/core"
import { useTranslation } from "i18next-vue"
import { computed } from "vue"
import { useGameText } from "@/composables/useGameText"
import { charMap, LeveledChar, type TranscendBuildSettings, type TranscendGearItemConfig, type TranscendSlotGroup } from "@/data"
import { useUIStore } from "@/store/ui"
import { copyText } from "@/util"
import { getRarityGradientClass } from "@/utils/rarity-utils"
import { getSideGearSlots } from "@/utils/transcend-build"
import { getGearDisplayName, getGearIconSrc, getGearShowRarityId } from "@/utils/transcend-gear/catalog"
import {
    type GearAffixLine,
    type GearSocketLine,
    getGearAffixTitle,
    getGearCraftSummary,
    getItemAffixCounts,
    getItemAffixLines,
    getItemSocketLines,
    getUniqueAffixDetailRows,
    isBaseGearLine,
    isUniqueGearLine,
} from "@/utils/transcend-gear/display"
import { type GearDynamicValues, gearDynamicValuesKey } from "@/utils/transcend-gear/dynamic-values"
import { getEquippedItem, getSideGearGroup } from "@/utils/transcend-gear/settings"
import { cleanGameMarkup } from "@/utils/transcendence-display"
import { TRANSCEND_GROOVE_MARKS, TRANSCEND_MARK_SLOT_EM } from "@/utils/transcendence-icon"
import RichText from "../RichText.vue"
import TranscendGearLineMark from "./TranscendGearLineMark.vue"
import TranscendGearSlotIcon from "./TranscendGearSlotIcon.vue"

/**
 * 升华装备词缀一览：三组已装备物品逐件一行、全部词缀（含宝石词缀）紧凑平铺。
 * 装备图标用品质渐变作底色；词条行首按装备卡规则渲染标记（太古 / 最终精锻 / 淬炼 / 附魔 / 专属），
 * 宝石行复用卡片的孔位框 + 宝石图标。
 * 「隐藏数值」默认开启：不展示数值、强度计数、基础固定词缀与暗金专属词条，只保留随机词缀构成与标记；
 * 复制纯文本时标记转为 `[太古]` 这类文字标签，方便直接粘贴分享。
 */

const props = defineProps<{
    open: boolean
    settings: TranscendBuildSettings
    /** 动态词缀求值表（专属明细行与装备卡同口径） */
    dynamicValues?: GearDynamicValues | null
}>()

const emit = defineEmits<{
    (event: "update:open", value: boolean): void
}>()

const { t, i18next } = useTranslation()
const { gt } = useGameText()
const ui = useUIStore()

/** 隐藏数值：默认开启；开启时不显示数值、基础固定词缀与暗金专属词条，只保留随机词缀构成与行首标记 */
const hideValues = useLocalStorage("transcend-gear-affix-overview-hide-values", true)

/** 构筑位 → 角色位文案键（与收益分区 tab 同口径，纯角色位不带「装备」） */
const SIDE_LABEL_KEYS: Record<TranscendSlotGroup, string> = {
    main: "transcend-build.mode_main",
    assist1: "transcend-build.mode_assist1",
    assist2: "transcend-build.mode_assist2",
}

/** 标记槽尺寸（与装备卡同源：1.6em，随词缀字号缩放） */
const markSlotStyle = { width: `${TRANSCEND_MARK_SLOT_EM}em`, height: `${TRANSCEND_MARK_SLOT_EM}em` }
/** 宝石孔位框 / 宝石图标的装备卡尺寸（槽位框 1.2em，宝石同比例） */
const grooveFrameStyle = { width: `${TRANSCEND_GROOVE_MARKS.emptyGroove.em}em`, height: `${TRANSCEND_GROOVE_MARKS.emptyGroove.em}em` }
const gemIconStyle = { width: `${TRANSCEND_GROOVE_MARKS.occupiedGroove.iconEm}em`, height: `${TRANSCEND_GROOVE_MARKS.occupiedGroove.iconEm}em` }
const GROOVE_MARKS = TRANSCEND_GROOVE_MARKS
/** 头像缺失占位（与 CharSelect 同一张图；动态绑定防止被模板静态资源改写） */
const EMPTY_HEAD_ICON = LeveledChar.url()

/** 一览中的单条词缀 */
interface OverviewAffix {
    key: string
    /** 原始词缀行（行首标记与状态判定用；宝石为 undefined） */
    line?: GearAffixLine
    /** 富文本标题（保留游戏标签） */
    markup: string
    /** 纯文本标题（复制 / 悬浮提示） */
    title: string
    /** 最终数值 */
    value: string
    /** 专属词条属性明细 / 宝石效果 */
    detail: string
    /** 数值高亮（当前值 ≠ 基准值） */
    highlight: boolean
    /** 宝石词缀行（行首渲染装备卡的孔位框 + 宝石图标） */
    socket?: GearSocketLine
    /** 基础词条（装备卡规则：不占标记槽） */
    base: boolean
    /** 淬炼 / 附魔：行首点色之外再给标题同色，密集列表里可一眼区分 */
    tempering: boolean
    enchant: boolean
    unique: boolean
    /** 复制文本的前缀标记：`[太古]` / `[终锻]` / `[淬炼]` / `[附魔]` / `[专属]` */
    tags: string[]
}

/** 一览中的单件装备 */
interface OverviewRow {
    key: string
    /** 装备位名（游戏原文译文） */
    slotLabel: string
    name: string
    /** 装备图标（暗金用专用图标，普通按基础名） */
    iconSrc: string
    /** 物品固有槽型（图标缺失时的槽位兜底） */
    slotType: number
    /** 品质底色（图标背衬，参考 ResourceCostItem） */
    rarityGradientClass: string
    strength: number
    affixCount: number
    masterworkLevel: number
    affixes: OverviewAffix[]
}

/** 分组：主控 / 协战一 / 协战二 */
interface OverviewSection {
    key: TranscendSlotGroup
    /** 分组标题：配了角色为 `名称·主控` 这类格式，未配角色只剩角色位 */
    label: string
    /** 构筑位角色名（未配置为空） */
    charName: string
    /** 角色位文案（主控 / 协战一 / 协战二） */
    role: string
    /** 构筑位角色头像（未配置为空） */
    charIconSrc: string
    enabled: boolean
    rows: OverviewRow[]
}

/** 词缀标题的界面标签（与装备卡同口径） */
const affixLabels = computed(() => ({ effect: t("common.effect_label"), unknown: t("transcend-build.gear_unknown") }))

/** 单条词缀的纯文本（复制 / 悬浮提示）：行首标记转文字标签 */
function affixText(affix: OverviewAffix): string {
    const tags = affix.tags.map(tag => `[${tag}]`).join("")
    return [tags, affix.title, affix.value, affix.detail].filter(Boolean).join(" ")
}

/** 词缀标题配色：淬炼 / 附魔用标记同色，专属与普通沿用装备卡层级 */
function affixTitleClass(affix: OverviewAffix): string {
    if (affix.tempering) return "text-[#EB774E]"
    if (affix.enchant) return "text-[#A34EEB]"
    return affix.unique ? "text-base-content/60" : "text-base-content/75"
}

/**
 * 普通词缀行 → 一览词缀。
 * @param line 词缀行
 * @param slotId 装备位（专属明细结算用）
 */
function affixOf(line: GearAffixLine, slotId: number): OverviewAffix {
    const markup = getGearAffixTitle(line.affix, line.summaryParts, gt, affixLabels.value)
    const unique = isUniqueGearLine(line)
    const detail =
        unique && line.affix && !hideValues.value
            ? getUniqueAffixDetailRows(line.affix, line.roll, slotId, t, gt, props.dynamicValues?.[gearDynamicValuesKey(slotId, line.roll.affixId)])
                  .map(row => [row.name, row.value].filter(Boolean).join(" "))
                  .join(" · ")
            : ""
    const tags: string[] = []
    if (line.ancient) tags.push(t("transcend-build.gear_tag_ancient"))
    if (line.finalMasterwork) tags.push(t("transcend-build.gear_tag_final_masterwork"))
    if (line.tempering) tags.push(t("transcend-build.gear_source_tempering"))
    if (line.enchant) tags.push(t("transcend-build.gear_source_enchant"))
    if (unique) tags.push(t("transcend-build.gear_mark_unique"))
    return {
        key: `affix:${line.affixIndex}:${line.roll.affixId}`,
        line,
        markup,
        title: cleanGameMarkup(markup),
        value: unique || hideValues.value ? "" : line.valueText,
        detail,
        highlight: line.valueHighlight === true,
        base: isBaseGearLine(line),
        tempering: line.tempering === true,
        enchant: line.enchant === true,
        unique,
        tags,
    }
}

/**
 * 宝石行 → 一览词缀（宝石词缀同属装备词缀）。
 * @param socket 宝石行
 * @param index 行下标（key 去重用）
 */
function gemAffixOf(socket: ReturnType<typeof getItemSocketLines>[number], index: number): OverviewAffix {
    const name = socket.unknownGem ? t("transcend-build.gear_unknown_gem") : gt(socket.name)
    const effect = socket.summaryParts.map(part => gt(part)).filter(Boolean).join(" · ")
    const text = [name, effect].filter(Boolean).join(" · ")
    return {
        key: `gem:${socket.socketIndex}:${index}`,
        socket,
        markup: text,
        title: text,
        value: hideValues.value ? "" : socket.valueText,
        detail: "",
        highlight: false,
        base: false,
        tempering: false,
        enchant: false,
        unique: false,
        tags: [],
    }
}

/**
 * 单件装备 → 一览行。
 * @param slotId 装备位
 * @param slotLabel 装备位名
 * @param item 物品
 */
function rowOf(slotId: number, slotLabel: string, item: TranscendGearItemConfig): OverviewRow {
    const counts = getItemAffixCounts(item)
    const craft = getGearCraftSummary(item)
    // 隐藏数值时基础（固定）词缀与暗金专属词条整条不展示：固定词缀同底材恒定、专属行效果文本与明细都带数值，保留只会造成误读
    const affixLines = getItemAffixLines(item, slotId).filter(line => !hideValues.value || (!isBaseGearLine(line) && !isUniqueGearLine(line)))
    return {
        key: `${slotId}`,
        slotLabel,
        name: getGearDisplayName(item, gt, i18next.language) || t("transcend-build.gear_unknown"),
        iconSrc: getGearIconSrc(item),
        slotType: item.slotType,
        rarityGradientClass: getRarityGradientClass(getGearShowRarityId(item.rarityId)),
        strength: Math.round(Number(item.equipBaseScore) || 0),
        affixCount: counts.base + counts.random + counts.unique,
        masterworkLevel: craft.masterworkLevel,
        affixes: [
            ...affixLines.map(line => affixOf(line, slotId)),
            ...getItemSocketLines(item).map((line, index) => gemAffixOf(line, index)),
        ],
    }
}

/** 三组已装备物品（当前变体；空槽跳过） */
const sections = computed<OverviewSection[]>(() =>
    (["main", "assist1", "assist2"] as TranscendSlotGroup[]).map(side => {
        const group = getSideGearGroup(props.settings.transcend, side)
        const rows: OverviewRow[] = []
        for (const slot of getSideGearSlots(side)) {
            const item = getEquippedItem(group, slot.slotId)?.item
            if (item) rows.push(rowOf(slot.slotId, gt(slot.name), item))
        }
        const role = t(SIDE_LABEL_KEYS[side])
        const char = charMap.get(props.settings[side].charId)
        const charName = char ? gt(char.名称) : ""
        return {
            key: side,
            label: charName ? `${charName}·${role}` : role,
            charName,
            role,
            charIconSrc: char ? LeveledChar.url(char.icon) : "",
            enabled: props.settings[side].enabled,
            rows,
        }
    })
)

/** 已装备物品总数（空态判定 / 复制按钮禁用） */
const totalRows = computed(() => sections.value.reduce((sum, section) => sum + section.rows.length, 0))

/** 整表纯文本：一件装备一行，词缀以 `|` 分隔，行首标记转 `[太古]` 这类文字标签 */
const overviewText = computed(() => {
    const lines: string[] = [t("transcend-build.gear_affix_overview")]
    for (const section of sections.value) {
        if (!section.rows.length) continue
        lines.push(`${section.label}${section.enabled ? "" : ` (${t("transcend-build.assist_not_enabled")})`}`)
        for (const row of section.rows) {
            const meta = hideValues.value
                ? ""
                : [`T${row.strength}`, `A${row.affixCount}`, row.masterworkLevel > 0 ? `+${row.masterworkLevel}F` : ""].filter(Boolean).join(" ")
            const affixTexts = row.affixes.map(affixText).join(" | ")
            lines.push(`${row.slotLabel} ${row.name}${meta ? ` ${meta}` : ""}${affixTexts ? `: ${affixTexts}` : ""}`)
        }
    }
    return lines.join("\n")
})

/** 复制整表文本 */
async function copyOverview(): Promise<void> {
    try {
        await copyText(overviewText.value)
        ui.showSuccessMessage(t("transcend-build.gear_affix_overview_copied"))
    } catch (cause) {
        ui.showErrorMessage(t("transcend-build.gear_affix_overview_copy_failed"), cause instanceof Error ? cause.message : String(cause))
    }
}
</script>

<template>
    <Teleport v-if="open" to="body">
        <dialog class="modal" :class="{ 'modal-open': open }" data-gear-affix-overview>
            <div class="modal-box relative w-[min(96vw,64rem)] max-w-none">
                <SectionHeader number="06" kicker="AFFIX LIST" :title="t('transcend-build.gear_affix_overview')" no-animate compact>
                    <template #trailing>
                        <div class="flex items-center gap-1">
                            <label
                                class="mr-1 flex shrink-0 cursor-pointer items-center gap-1 whitespace-nowrap text-[0.6875rem] text-base-content/60"
                                :title="t('transcend-build.gear_affix_overview_hide_values')"
                            >
                                <input v-model="hideValues" type="checkbox" class="checkbox checkbox-xs" data-gear-affix-overview-hide-values />
                                <span class="hidden @sm:inline">{{ t("transcend-build.gear_affix_overview_hide_values") }}</span>
                            </label>
                            <button
                                type="button"
                                class="btn btn-sm btn-primary"
                                :disabled="!totalRows"
                                data-gear-affix-overview-copy
                                @click="copyOverview"
                            >
                                <Icon icon="ri:file-copy-line" class="size-4" />
                                {{ t("transcend-build.gear_affix_overview_copy") }}
                            </button>
                            <button class="btn btn-ghost btn-sm btn-square" @click="emit('update:open', false)">
                                <Icon bold icon="codicon:chrome-close" />
                            </button>
                        </div>
                    </template>
                </SectionHeader>

                <ScrollArea class="max-h-[calc(92vh-9rem)] pt-2 pr-1">
                    <div v-if="totalRows" class="space-y-3">
                        <section v-for="section in sections" :key="section.key" :data-gear-affix-overview-side="section.key">
                            <template v-if="section.rows.length">
                                <div class="mb-1 flex items-center gap-2 border-b border-base-content/15 pb-1">
                                    <ImageFallback
                                        v-if="section.charIconSrc"
                                        :src="section.charIconSrc"
                                        :alt="section.charName"
                                        class="size-5 shrink-0 rounded-full"
                                        data-gear-affix-overview-avatar
                                    >
                                        <img :src="EMPTY_HEAD_ICON" :alt="section.charName" class="size-5 shrink-0 rounded-full" />
                                    </ImageFallback>
                                    <span v-if="section.charName" class="text-xs font-semibold text-base-content/80">
                                        {{ section.charName }}<span class="text-base-content/50">·{{ section.role }}</span>
                                    </span>
                                    <span v-else class="text-xs font-semibold text-base-content/80">{{ section.role }}</span>
                                    <span
                                        v-if="!section.enabled"
                                        class="border border-warning/40 px-1 py-px text-[0.5625rem] leading-none text-warning/80"
                                    >
                                        {{ t("transcend-build.assist_not_enabled") }}
                                    </span>
                                </div>
                                <div
                                    v-for="row in section.rows"
                                    :key="row.key"
                                    class="grid grid-cols-[3rem_minmax(6rem,12rem)_minmax(0,1fr)] items-start gap-2 border-b border-base-content/8 py-1.5 last:border-b-0 hover:bg-base-content/4"
                                    :data-gear-affix-overview-row="`${section.key}:${row.key}`"
                                >
                                    <span class="min-w-0 truncate pt-0.5 text-[0.625rem] leading-snug text-base-content/40" :title="row.slotLabel">
                                        {{ row.slotLabel }}
                                    </span>
                                    <div class="flex min-w-0 items-start gap-2">
                                        <span
                                            class="grid size-8 shrink-0 place-items-center overflow-hidden rounded-xs"
                                            :class="row.rarityGradientClass"
                                            data-gear-overview-icon
                                        >
                                            <ImageFallback :src="row.iconSrc" :alt="row.name" class="h-full w-full object-contain">
                                                <TranscendGearSlotIcon :slot-type="row.slotType" class="size-4 text-base-content/55" />
                                            </ImageFallback>
                                        </span>
                                        <div class="min-w-0 flex-1 pt-1">
                                            <div class="truncate text-xs font-semibold text-base-content/85" :title="row.name">{{ row.name }}</div>
                                            <div v-if="!hideValues" class="font-orbitron text-[0.625rem] leading-snug text-base-content/45">
                                                T{{ row.strength }} A{{ row.affixCount }}<template v-if="row.masterworkLevel > 0"> +{{ row.masterworkLevel }}F</template>
                                            </div>
                                        </div>
                                    </div>
                                    <div class="flex min-w-0 flex-wrap items-start gap-x-3 gap-y-1 border-l border-base-content/10 pl-2 text-[0.6875rem] leading-snug">
                                        <span
                                            v-for="affix in row.affixes"
                                            :key="affix.key"
                                            class="inline-flex max-w-full items-start gap-1"
                                            :data-affix-source="affix.line?.source"
                                            :title="affixText(affix)"
                                        >
                                            <span v-if="affix.line && !affix.base" class="relative shrink-0" :style="markSlotStyle">
                                                <TranscendGearLineMark :line="affix.line" />
                                            </span>
                                            <span
                                                v-else-if="affix.socket"
                                                class="relative grid shrink-0 place-items-center"
                                                :style="markSlotStyle"
                                                data-gear-groove
                                                data-gear-groove-point-style="4"
                                            >
                                                <img
                                                    :src="GROOVE_MARKS.emptyGroove.url"
                                                    alt=""
                                                    aria-hidden="true"
                                                    class="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2"
                                                    :style="grooveFrameStyle"
                                                    data-gear-groove-frame
                                                />
                                                <ImageFallback
                                                    :src="affix.socket.iconSrc"
                                                    :alt="affix.socket.name"
                                                    class="relative object-contain"
                                                    :style="gemIconStyle"
                                                    data-gear-groove-icon
                                                >
                                                    <span
                                                        class="flex items-center justify-center rounded-xs border border-base-content/15 text-[0.5625rem] leading-none text-base-content/40"
                                                        :style="gemIconStyle"
                                                    >
                                                        {{ t("transcend-build.gear_type_gem").slice(0, 1) }}
                                                    </span>
                                                </ImageFallback>
                                            </span>
                                            <span class="min-w-0">
                                                <span :class="affixTitleClass(affix)"><RichText :text="affix.markup" /></span>
                                                <span
                                                    v-if="affix.value"
                                                    class="ml-1 font-orbitron font-semibold whitespace-nowrap"
                                                    :class="affix.highlight ? 'text-affix-highlight' : 'text-base-content'"
                                                >
                                                    {{ affix.value }}
                                                </span>
                                                <span v-if="affix.detail" class="ml-1 text-[0.625rem] text-base-content/45">{{ affix.detail }}</span>
                                            </span>
                                        </span>
                                    </div>
                                </div>
                            </template>
                        </section>
                    </div>
                    <p v-else class="py-12 text-center text-[0.6875rem] text-base-content/35">
                        {{ t("transcend-build.gear_affix_overview_empty") }}
                    </p>
                </ScrollArea>
            </div>
            <div class="modal-backdrop" @click="emit('update:open', false)" />
        </dialog>
    </Teleport>
</template>
