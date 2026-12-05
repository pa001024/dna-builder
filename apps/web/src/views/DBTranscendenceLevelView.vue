<script lang="ts" setup>
import { useTranslation } from "i18next-vue"
import { computed, watch } from "vue"
import { useGameText } from "@/composables/useGameText"
import { useSearchParam } from "@/composables/useSearchParam"
import { resourceMap } from "@/data/d"
import { levels, stages } from "@/data/d/dnaseasonprogress.data"
import { getRarityGradientClass } from "@/utils/rarity-utils"
import { buildLevelCurve, rangeRequiredExp, rangeRewardTotals } from "@/utils/transcendence-level"

const { t } = useTranslation()
const { gt } = useGameText()

const stageId = useSearchParam<number>("stage", 0)
const fromLevel = useSearchParam<number>("from", 1)
const toLevel = useSearchParam<number>("to", 100)

/** 有等级数据的阶段；一阶段之外的游戏数据尚未开放，只按数据行驱动 */
const stageRows = computed(() => {
    const ids = [...new Set(levels.map(row => row.stageId))].sort((left, right) => left - right)
    return ids.map(id => {
        const stage = stages.find(item => item.id === id)
        return {
            id,
            name: stage ? gt(stage.name) : t("db-transcendence.level.stage_fallback", { id }),
            openTime: stage?.openTime ?? 0,
        }
    })
})

/** 无效 stage 参数（手改 URL）回落到第一个有数据的阶段 */
const activeStageId = computed(() => (stageRows.value.some(row => row.id === stageId.value) ? stageId.value : (stageRows.value[0]?.id ?? 0)))

watch(
    activeStageId,
    id => {
        if (id && stageId.value !== id) {
            stageId.value = id
        }
    },
    { immediate: true }
)

interface LevelRow {
    level: number
    requiredExp: number
    totalExp: number
    cap: boolean
    rewardId: number
    rewardCount: number
    rewardName: string
    rewardIcon: string
    rewardRarity: number
}

/** 当前阶段的等级曲线：totalExp 由共享纯函数累计（1 级升到本级所需的全部经验） */
const levelRows = computed<LevelRow[]>(() =>
    buildLevelCurve(
        levels.filter(row => row.stageId === activeStageId.value).sort((left, right) => left.level - right.level)
    ).map(row => {
        const resource = resourceMap.get(row.reward.id)

        return {
            level: row.level,
            requiredExp: row.requiredExp,
            totalExp: row.totalExp,
            cap: Boolean(row.stageCap),
            rewardId: row.reward.id,
            rewardCount: row.reward.count,
            rewardName: resource ? gt(resource.name) : `#${row.reward.id}`,
            rewardIcon: resource ? `/imgs/res/${resource.icon}.webp` : "/imgs/webp/T_Head_Empty.webp",
            rewardRarity: resource?.rarity ?? 1,
        }
    })
)

const maxLevel = computed(() => levelRows.value[levelRows.value.length - 1]?.level ?? 100)

/** 等级输入统一钳到当前阶段的 1..max；非数字/空值回落默认 */
function clampLevel(value: number, fallback: number): number {
    if (!Number.isFinite(value)) {
        return fallback
    }

    return Math.min(Math.max(Math.trunc(value), 1), maxLevel.value)
}

const startLevel = computed(() => clampLevel(fromLevel.value, 1))
const endLevel = computed(() => clampLevel(toLevel.value, maxLevel.value))

/** 计算区间非法（起始 ≥ 目标）时清空结果，行内提示而不是静默给 0 */
const rangeValid = computed(() => startLevel.value < endLevel.value)

/** 区间经验：sum(requiredExp[from..to-1])，即从 from 级升到 to 级要刷的经验总量 */
const rangeExp = computed(() => (rangeValid.value ? rangeRequiredExp(levelRows.value, startLevel.value, endLevel.value) : 0))

/** 区间天赋点：from..to（含两端）各级达到时领取的等级奖励累计（计数口径见共享纯函数） */
const rangeRewards = computed(() => {
    if (!rangeValid.value) {
        return []
    }

    const totals = rangeRewardTotals(levelRows.value, startLevel.value, endLevel.value)
    return [...totals.entries()].map(([id, count]) => {
        const row = levelRows.value.find(item => item.rewardId === id)
        return { id, count, name: row?.rewardName ?? `#${id}`, icon: row?.rewardIcon ?? "/imgs/webp/T_Head_Empty.webp", rarity: row?.rewardRarity ?? 1 }
    })
})

/** 表内高亮：本行升级档落在计算区间内的行（from..to-1 的升级档） */
function inRange(level: number): boolean {
    return rangeValid.value && level >= startLevel.value && level < endLevel.value
}

function scrollToLevel(level: number): void {
    document.getElementById(`transcend-level-row-${level}`)?.scrollIntoView({ block: "center", behavior: "smooth" })
}
</script>

<template>
    <div class="h-full flex flex-col gap-3 p-3 sm:p-4 stagger-rise">
        <!-- 计算器：起始/目标等级 → 所需经验与天赋点；阶段切换留给未来多阶段数据 -->
        <section class="flex-none rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
            <SectionHeader
                no-animate
                compact
                kicker="LEVEL CURVE"
                :title="t('db-transcendence.level.curve')"
                :count="levelRows.length"
            />
            <div class="flex flex-wrap items-end gap-x-4 gap-y-2.5">
                <div v-if="stageRows.length > 1" class="flex flex-col gap-1">
                    <span class="text-[0.625rem] tracking-wide text-base-content/45">{{ t("db-transcendence.level.stage") }}</span>
                    <div class="flex flex-wrap gap-1">
                        <button
                            v-for="row in stageRows"
                            :key="row.id"
                            type="button"
                            class="btn btn-xs"
                            :class="activeStageId === row.id ? 'btn-primary' : ''"
                            @click="stageId = row.id"
                        >
                            {{ row.name }}
                        </button>
                    </div>
                </div>
                <label class="flex flex-col gap-1">
                    <span class="text-[0.625rem] tracking-wide text-base-content/45">{{ t("db-transcendence.level.from") }}</span>
                    <DragNumberInput
                        v-model="fromLevel"
                        :min="1"
                        :max="maxLevel"
                        :step="1"
                        :precision="0"
                        width-class="w-16"
                        :aria-label="t('db-transcendence.level.from')"
                        data-level-from
                    />
                </label>
                <label class="flex flex-col gap-1">
                    <span class="text-[0.625rem] tracking-wide text-base-content/45">{{ t("db-transcendence.level.to") }}</span>
                    <DragNumberInput
                        v-model="toLevel"
                        :min="1"
                        :max="maxLevel"
                        :step="1"
                        :precision="0"
                        width-class="w-16"
                        :aria-label="t('db-transcendence.level.to')"
                        data-level-to
                    />
                </label>
                <template v-if="rangeValid">
                    <div class="flex flex-col gap-0.5 pb-1" data-range-exp>
                        <span class="text-[0.625rem] tracking-wide text-base-content/45">{{ t("db-transcendence.level.need_exp") }}</span>
                        <span class="text-base leading-6 font-semibold text-primary tabular-nums">{{ rangeExp.toLocaleString() }}</span>
                    </div>
                    <div v-for="reward in rangeRewards" :key="reward.id" class="flex flex-col gap-0.5 pb-1" data-range-reward>
                        <span class="text-[0.625rem] tracking-wide text-base-content/45">{{ reward.name }}</span>
                        <span class="flex items-center gap-1.5">
                            <ImageFallback :src="reward.icon" :alt="reward.name" class="size-5 shrink-0 overflow-hidden rounded-xs">
                                <span class="size-5 shrink-0 rounded-xs" :class="getRarityGradientClass(reward.rarity)" />
                            </ImageFallback>
                            <span class="text-base leading-6 font-semibold text-base-content/85 tabular-nums">×{{ reward.count }}</span>
                        </span>
                    </div>
                    <button type="button" class="btn btn-xs mb-0.5" data-range-locate @click="scrollToLevel(startLevel)">
                        <Icon icon="ri:crosshair-2-line" class="size-3.5" />
                        {{ t("db-transcendence.level.locate") }}
                    </button>
                </template>
                <p v-else class="mb-1 flex items-center gap-1 text-[0.6875rem] text-warning" data-range-invalid>
                    <Icon icon="ri:error-warning-line" class="size-3.5" />
                    {{ t("db-transcendence.level.invalid_range") }}
                </p>
            </div>
        </section>

        <!-- 全量等级表：等级 / 升级所需经验 / 累计经验 / 等级奖励 -->
        <section class="flex min-h-0 flex-1 flex-col rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
            <SectionHeader
                no-animate
                compact
                kicker="LEVEL TABLE"
                :title="t('db-transcendence.level.table')"
                :count="levelRows.length"
            />
            <div v-if="!levelRows.length" class="flex flex-1 items-center justify-center p-6 text-xs text-base-content/45">
                {{ t("common.no_data") }}
            </div>
            <ScrollArea v-else class="min-h-0 flex-1">
                <div class="overflow-hidden rounded-xs border border-base-content/10 bg-base-content/3" data-level-table>
                    <div
                        class="hidden border-b border-base-content/10 px-2.5 py-1.5 text-[0.625rem] tracking-wide text-base-content/40 lg:grid lg:grid-cols-[4rem_9rem_9rem_minmax(0,1fr)] lg:gap-x-4"
                    >
                        <span>{{ t("common.level") }}</span>
                        <span>{{ t("db-transcendence.level.col_required") }}</span>
                        <span>{{ t("db-transcendence.level.col_total") }}</span>
                        <span>{{ t("db-transcendence.level.col_reward") }}</span>
                    </div>
                    <div class="divide-y divide-base-content/8">
                        <div
                            v-for="row in levelRows"
                            :key="row.level"
                            :id="`transcend-level-row-${row.level}`"
                            class="flex flex-wrap items-center gap-x-3 gap-y-1 px-2.5 py-2 transition-colors duration-150 hover:bg-base-content/3 lg:grid lg:grid-cols-[4rem_9rem_9rem_minmax(0,1fr)] lg:gap-x-4"
                            :class="inRange(row.level) ? 'bg-primary/6' : ''"
                            :data-level="row.level"
                            :data-in-range="inRange(row.level) || undefined"
                        >
                            <span class="inline-flex items-center gap-1.5">
                                <b class="font-orbitron text-[0.8125rem] font-semibold text-primary">{{ row.level }}</b>
                                <span
                                    v-if="row.cap"
                                    class="rounded-xs border border-primary/40 bg-primary/10 px-1 py-px text-[0.625rem] text-primary"
                                >
                                    {{ t("db-transcendence.level.cap") }}
                                </span>
                            </span>
                            <span class="inline-flex items-baseline gap-1">
                                <span class="text-[0.625rem] text-base-content/40 lg:hidden">{{ t("db-transcendence.level.col_required") }}</span>
                                <span
                                    class="text-[0.8125rem] tabular-nums"
                                    :class="row.cap ? 'text-base-content/35' : 'text-base-content/70'"
                                    data-level-required
                                >
                                    {{ row.cap ? "—" : row.requiredExp.toLocaleString() }}
                                </span>
                            </span>
                            <span class="inline-flex items-baseline gap-1">
                                <span class="text-[0.625rem] text-base-content/40 lg:hidden">{{ t("db-transcendence.level.col_total") }}</span>
                                <span class="text-[0.8125rem] text-base-content/50 tabular-nums">{{ row.totalExp.toLocaleString() }}</span>
                            </span>
                            <span class="inline-flex items-center gap-1.5">
                                <ImageFallback :src="row.rewardIcon" :alt="row.rewardName" class="size-5 shrink-0 overflow-hidden rounded-xs">
                                    <span class="size-5 shrink-0 rounded-xs" :class="getRarityGradientClass(row.rewardRarity)" />
                                </ImageFallback>
                                <span class="text-[0.8125rem] text-base-content/65">{{ row.rewardName }}</span>
                                <span class="text-[0.8125rem] text-base-content/50 tabular-nums">×{{ row.rewardCount }}</span>
                            </span>
                        </div>
                    </div>
                </div>
            </ScrollArea>
        </section>
    </div>
</template>
