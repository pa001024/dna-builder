<script lang="ts" setup>
import { useTranslation } from "i18next-vue"
import { computed } from "vue"
import { forgeLevelQuestData } from "@/data"
import type { ForgeLevel } from "@/data/d/forge.data"
import { getRewardDetails, type RewardItem as RewardItemType } from "@/utils/reward-utils"

const { t } = useTranslation()

interface ForgeQuestRow {
    id: number
    detail: {
        id: number
        desc: string
        target: number
        reward: RewardItemType | null
    } | null
}

const props = defineProps<{
    forge: ForgeLevel
    embedded?: boolean
}>()

/**
 * 解析单个任务 ID 的展示数据。
 * @param questId 任务 ID
 * @returns 任务展示信息
 */
function resolveForgeQuest(questId: number) {
    const quest = forgeLevelQuestData.find(item => item.id === questId)
    if (!quest) {
        return null
    }

    return {
        id: quest.id,
        desc: quest.desc,
        target: quest.target,
        reward: getRewardDetails(quest.reward[0] || 0),
    }
}

const forgeQuestRows = computed<ForgeQuestRow[]>(() => {
    return props.forge.ForgeLevelQuestId.map(id => ({
        id,
        detail: resolveForgeQuest(id),
    }))
})

const forgeReward = computed(() => getRewardDetails(props.forge.ForgeLevelReward))
</script>

<template>
    <!-- 外层区块卡：单个熔炼等级条目（embedded 时扁平化，避免双层毛玻璃叠加导致内层 blur 失效） -->
    <section
        :class="
            props.embedded
                ? 'rounded-xs border border-base-content/10 bg-base-content/3 p-2.5'
                : 'rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm'
        "
    >
        <!-- 档案头：主色序号块 + 标题 -->
        <header class="flex items-center gap-3 border-b-2 border-primary pb-3">
            <span
                class="inline-flex h-9 min-w-9 shrink-0 items-center justify-center rounded-xs bg-primary px-2 font-orbitron text-sm font-semibold tracking-wide text-primary-content tabular-nums"
            >
                {{ forge.ForgeLevel }}
            </span>
            <h2 class="min-w-0 truncate text-lg font-bold tracking-tight text-base-content">熔炼等级 {{ forge.ForgeLevel }}</h2>
        </header>

        <!-- 等级奖励详情 -->
        <div class="mt-3">
            <SectionHeader no-animate compact kicker="REWARD" :title="t('db-forge-detail.level_reward_detail')" />
            <RewardItem v-if="forgeReward" :reward="forgeReward" />
            <div v-else class="text-sm text-base-content/60">{{ t("db-forge-detail.no_reward_detail") }}</div>
        </div>

        <!-- 关联任务 -->
        <div class="mt-4">
            <SectionHeader no-animate compact kicker="QUESTS" :title="t('db-forge-detail.related_quests')" />
            <div class="space-y-2">
                <div
                    v-for="row in forgeQuestRows"
                    :key="row.id"
                    class="space-y-1 rounded-xs border border-base-content/10 bg-base-content/3 p-2.5"
                >
                    <div v-if="row.detail" class="space-y-1">
                        <div class="flex items-center justify-between gap-2">
                            <div class="min-w-0 font-medium">{{ row.detail.desc.replace(/<[H/]>/g, "") }}</div>
                            <CopyID :id="row.detail.id" />
                        </div>
                        <div class="mt-2">
                            <div class="mb-1 text-[0.6875rem] tracking-wide text-base-content/45">{{ t("db-forge-detail.quest_rewards") }}</div>
                            <RewardItem v-if="row.detail.reward" :reward="row.detail.reward" />
                            <div v-else class="text-sm text-base-content/60">{{ t("db-forge-detail.no_quest_rewards") }}</div>
                        </div>
                    </div>
                    <div v-else class="text-sm text-base-content/60">未找到任务 {{ row.id }}</div>
                </div>
            </div>
        </div>
    </section>
</template>
