<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { useGameText } from "@/composables/useGameText"
import { MIHAN_TYPES } from "@/store/mihan"
import { MIHAN_TYPE_META } from "@/utils/mihan-meta"
import type { ResolvedScreenBarItem, ScreenBarMihanEmptyReason } from "@/utils/screen-bar"

const { t } = useTranslation()

/**
 * 屏幕信息条的纯展示组件。
 *
 * 只负责把父级算好的条目渲染成一行胶囊;浮窗页与设置页预览共用同一个组件,
 * 保证"预览所见即浮窗所得"。新增条目类型时在这里加一个渲染分支。
 *
 * 外层容器不带背景与边框:浮窗窗口本身透明,只有条目胶囊有底,胶囊之间要能透出后面的画面。
 */
defineProps<{
    /** 渲染就绪的条目列表 */
    items: ResolvedScreenBarItem[]
    /** 整条不透明度 */
    opacity: number
    /** 内容缩放系数 */
    scale: number
}>()

/** 委托条目空状态的原因到文案 key:筛选条件造成的空与真的没数据必须说清楚;filtered 是"过滤后为空",整颗隐藏不出文案。 */
const MIHAN_EMPTY_KEYS: Record<Exclude<ScreenBarMihanEmptyReason, "filtered">, string> = {
    noTypeSelection: "screenBar.mihanNoType",
    noSelection: "screenBar.mihanNoSelection",
    noData: "screenBar.mihanEmpty",
}

// 铸造队列里的产物名是游戏原文,必须过 gt 才能按当前语言显示
const { gt } = useGameText()

/** 狩月账本的统计范围 → 文案 key。 */
const AFK_PERIOD_KEYS: Record<"today" | "session", string> = {
    today: "screenBar.afkPeriodToday",
    session: "screenBar.afkPeriodSession",
}

/** 狩月账本的指标 → 单位文案 key(物品指标直接展示物品名与数量,不用单位)。 */
const AFK_UNIT_KEYS: Record<"runs" | "drops", string> = {
    runs: "screenBar.afkUnitRuns",
    drops: "screenBar.afkUnitDrops",
}
</script>

<template>
    <!-- 外层容器不画背景也不画边框:整条只有每个条目的胶囊自己有底,胶囊之间直接透出窗口后面的画面 -->
    <div class="flex w-fit items-center gap-1.5 text-[0.6875rem] leading-none text-base-content" :style="{ opacity, zoom: scale }">
        <template v-for="item in items" :key="item.id">
            <!-- 时钟 -->
            <span
                v-if="item.type === 'clock'"
                class="inline-flex shrink-0 items-center gap-1 rounded-xs border border-base-content/10 bg-base-200/70 px-1.5 py-1 h-5"
            >
                <Icon icon="ri:time-line" class="size-3 shrink-0 opacity-70" />
                <span class="font-mono font-semibold">{{ item.text }}</span>
            </span>

            <!-- 自定义倒计时 -->
            <span
                v-else-if="item.type === 'countdown'"
                class="inline-flex shrink-0 items-center gap-1 rounded-xs border border-base-content/10 bg-base-200/70 px-1.5 py-1 h-5"
            >
                <Icon icon="ri:timer-flash-line" class="size-3 shrink-0 opacity-70" />
                <span v-if="item.title" class="text-base-content/60">{{ item.title }}</span>
                <span v-if="item.status === 'unset'" class="text-base-content/45">{{ t("screenBar.countdownUnset") }}</span>
                <span v-else-if="item.status === 'expired'" class="text-base-content/45">{{ t("screenBar.countdownExpired") }}</span>
                <span v-else class="font-mono font-semibold text-primary">{{ item.text }}</span>
            </span>

            <!-- 铸造完成提醒(指定一条):没设提醒时整颗隐藏,不显示占位;已结束短暂提示一下,下一秒提醒就被清了 -->
            <span
                v-else-if="item.type === 'forge' && item.mode === 'alarm' && item.status !== 'unset'"
                class="inline-flex shrink-0 items-center gap-1 rounded-xs border border-base-content/10 bg-base-200/70 px-1.5 py-1 h-5"
            >
                <Icon icon="ri:hammer-line" class="size-3 shrink-0 opacity-70" />
                <span class="text-base-content/60">{{ t("screenBar.forge") }}</span>
                <span v-if="item.title" class="font-medium text-base-content/85">{{ item.title }}</span>
                <span v-if="item.status === 'expired'" class="text-base-content/45">{{ t("screenBar.countdownExpired") }}</span>
                <span v-else class="font-mono font-semibold text-primary">{{ item.text }}</span>
            </span>

            <!-- 铸造队列摘要:已完成条目 / 总条目数,有完成时换成完成态;队列为空时整颗隐藏 -->
            <span
                v-else-if="item.type === 'forge' && item.mode === 'summary' && item.total > 0"
                class="inline-flex shrink-0 items-center gap-1 rounded-xs border border-base-content/10 bg-base-200/70 px-1.5 py-1 h-5"
            >
                <Icon
                    :icon="item.completed > 0 ? 'ri:checkbox-circle-line' : 'ri:hammer-line'"
                    class="size-3 shrink-0"
                    :class="item.completed > 0 ? 'text-success' : 'opacity-70'"
                />
                <span class="text-base-content/60">{{ item.completed > 0 ? t("screenBar.forge") : t("screenBar.forgeDoing") }}</span>
                <span class="font-mono font-semibold" :class="item.completed > 0 ? 'text-success' : 'text-primary'">
                    {{ item.completed }}/{{ item.total }}
                </span>
            </span>

            <!-- 最近完成:有已完工时显示刚做完的那条(标为铸造完成),否则显示最先完工那条的倒计时;无可展示条目时整颗隐藏 -->
            <span
                v-else-if="item.type === 'forge' && item.mode === 'nearest' && item.status !== 'unset'"
                class="inline-flex shrink-0 items-center gap-1 rounded-xs border border-base-content/10 bg-base-200/70 px-1.5 py-1 h-5"
            >
                <img v-if="item.icon" :src="item.icon" alt="" class="size-3.5 shrink-0 rounded-xs object-cover" />
                <Icon
                    v-else
                    :icon="item.status === 'expired' ? 'ri:checkbox-circle-line' : 'ri:hammer-line'"
                    class="size-3 shrink-0"
                    :class="item.status === 'expired' ? 'text-success' : 'opacity-70'"
                />
                <span v-if="item.title" class="font-medium text-base-content/85">{{ gt(item.title) }}</span>
                <span v-if="item.status === 'expired'" class="text-success">{{ t("screenBar.forge") }}</span>
                <span v-else class="font-mono font-semibold text-primary">{{ item.text }}</span>
            </span>

            <!-- 委托信息:按类型分组,关注中的任务高亮;过滤后为空时整颗隐藏,留个空胶囊反而突兀 -->
            <span
                v-else-if="item.type === 'mihan' && item.emptyReason !== 'filtered'"
                class="inline-flex shrink-0 items-center gap-1 rounded-xs border border-base-content/10 bg-base-200/70 px-1.5 py-1 h-5"
            >
                <template v-for="(entry, entryIndex) in item.entries" :key="entry.typeIndex">
                    <img class="size-3.5 shrink-0" :src="MIHAN_TYPE_META[entry.typeIndex].icon" :alt="t(MIHAN_TYPES[entry.typeIndex])" />
                    <span class="shrink-0 font-medium" :style="{ color: MIHAN_TYPE_META[entry.typeIndex].color }">
                        {{ t(MIHAN_TYPES[entry.typeIndex]) }}
                    </span>
                    <template v-for="(mission, missionIndex) in entry.missions" :key="mission.name">
                        <span :class="mission.matched ? 'font-medium text-secondary' : 'text-base-content/55'">{{ t(mission.name) }}</span>
                        <span v-if="missionIndex < entry.missions.length - 1" class="text-base-content/25">·</span>
                    </template>
                    <span v-if="entryIndex < item.entries.length - 1" class="mx-0.5 text-base-content/20">|</span>
                </template>
                <span v-if="item.entries.length === 0" class="text-base-content/45">
                    {{ t(MIHAN_EMPTY_KEYS[item.emptyReason]) }}
                </span>
            </span>

            <!-- 定时刷新倒计时:委托按整点、魔灵按 3 天、周本按 7 天,只有展示名不同 -->
            <span
                v-else-if="item.type === 'mihanRefresh' || item.type === 'moling' || item.type === 'zhouben'"
                class="inline-flex shrink-0 items-center gap-1 rounded-xs border border-base-content/10 bg-base-200/70 px-1.5 py-1 h-5"
            >
                <Icon icon="ri:refresh-line" class="size-3 shrink-0 text-primary" />
                <span class="text-base-content/60">{{ t(`screenBar.${item.type}`) }}</span>
                <span class="font-mono font-semibold">{{ item.text }}</span>
            </span>

            <!-- 狩月账本:今日/本次的场次、掉落件数或最后掉落的物品,可按副本筛选 -->
            <span
                v-else-if="item.type === 'afk' && item.metric !== 'item'"
                class="inline-flex shrink-0 items-center gap-1 rounded-xs border border-base-content/10 bg-base-200/70 px-1.5 py-1 h-5"
            >
                <Icon icon="ri:bar-chart-line" class="size-3 shrink-0 text-primary" />
                <span v-if="item.sourceName" class="font-medium text-base-content/85">{{ item.sourceName }}</span>
                <span class="text-base-content/55">{{ t(AFK_PERIOD_KEYS[item.period]) }}</span>
                <span class="font-mono font-semibold text-primary">{{ item.value }}</span>
                <span class="text-base-content/55">{{ t(AFK_UNIT_KEYS[item.metric]) }}</span>
            </span>

            <!-- 狩月账本物品:范围内最后掉落的物品(图标+名称+数量),无掉落时给占位不画空图 -->
            <span
                v-else-if="item.type === 'afk'"
                class="inline-flex shrink-0 items-center gap-1 rounded-xs border border-base-content/10 bg-base-200/70 px-1.5 py-1 h-5"
            >
                <img v-if="item.last?.icon" :src="item.last.icon" alt="" class="size-3.5 shrink-0 rounded-xs object-cover" />
                <Icon v-else icon="ri:bar-chart-line" class="size-3 shrink-0 text-primary" />
                <span v-if="item.sourceName" class="font-medium text-base-content/85">{{ item.sourceName }}</span>
                <span v-if="item.last" class="max-w-32 truncate font-medium text-base-content/85">{{ gt(item.last.itemName) }}</span>
                <span v-if="item.last" class="font-mono font-semibold text-primary">×{{ item.last.count }}</span>
                <span v-else class="text-base-content/45">{{ t("screenBar.afkNoDrop") }}</span>
            </span>
        </template>
    </div>
</template>
