<script lang="ts" setup>
import { useTranslation } from "i18next-vue"
import { computed } from "vue"
import type { RouteLocationRaw } from "vue-router"
import { useRouter } from "vue-router"
import { useGameText } from "@/composables/useGameText"
import { LeveledMonsterHelper } from "@/data"
import type { Monster } from "@/data/d/monster.data"
import { type ExtractionTreasureContainer, extractionTreasureContainerData, type SoloTreasureDropEntry } from "@/data/d/solotreasure.data"
import { Faction } from "@/data/game-const"
import { LeveledMonster } from "@/data/leveled/LeveledMonster"
import { formatBigNumber } from "@/util"
import { getMonsterType } from "@/utils/monster-utils"

const { t } = useTranslation()

type MonsterCardSource = Monster | LeveledMonster

const props = withDefaults(
    defineProps<{
        monster: MonsterCardSource
        level?: number
        clickable?: boolean
        quantity?: number
        reward?: SoloTreasureDropEntry | SoloTreasureDropEntry[] | null
    }>(),
    {
        level: undefined,
        clickable: true,
        quantity: undefined,
        reward: undefined,
    }
)

const router = useRouter()
const { gt } = useGameText()

/**
 * 获取怪物类型展示文本。
 *
 * `getMonsterType` 返回的是简体中文原文（普通/精英/首领），需要再走一次译文查找；
 * 未收录的类型名原样返回。
 * @param type 怪物类型
 * @returns 当前语言下的类型文本
 */
function getMonsterTypeLabel(type: Monster["t"]): string {
    return gt(getMonsterType(type).label)
}

/**
 * 判断传入数据是否为已计算等级的怪物对象。
 * @param monster 怪物数据
 * @returns 是否为 LeveledMonster
 */
function isLeveledMonster(monster: MonsterCardSource): monster is LeveledMonster {
    return monster instanceof LeveledMonster
}

/**
 * 获取用于展示的怪物数据；若指定等级则按等级重新计算属性。
 */
const displayMonster = computed(() => {
    if (props.level === undefined) {
        return props.monster
    }

    if (isLeveledMonster(props.monster)) {
        if (props.monster.等级 === props.level) {
            return props.monster
        }

        return LeveledMonsterHelper.fromId(props.monster.id, props.level, props.monster.isRouge, props.monster.hpMultiplier, props.monster.useSeasonVariant)
    }

    return new LeveledMonster(props.monster, props.level)
})

/**
 * 获取怪物等级显示值。
 */
const monsterLevel = computed(() => {
    if (isLeveledMonster(displayMonster.value)) {
        return displayMonster.value.等级
    }

    return props.level
})

/**
 * 计算当前卡片展示的等级减伤乘区。
 * 怪物等级大于等于 200 时生效。
 */
const levelReduceRate = computed(() => {
    const level = monsterLevel.value || 1

    if (level < 200) {
        return 1
    }

    return 1 / (1 + (level - 190) * 0.05)
})

/**
 * 计算卡片上的有效生命。
 */
const effectiveHealth = computed(() => {
    const monster = displayMonster.value
    if (!monster) {
        return 0
    }

    const defenseMultiplier = Math.max(1 - monster.def / (300 + monster.def), 0.000001)
    return (monster.hp / defenseMultiplier + (monster.es || 0)) / Math.max(levelReduceRate.value, 0.000001)
})

/**
 * 获取怪物头像地址。
 */
const monsterAvatarUrl = computed(() => {
    if (isLeveledMonster(displayMonster.value)) {
        return displayMonster.value.url
    }

    return LeveledMonster.url(displayMonster.value.icon)
})

/**
 * 根据阵营ID获取阵营名称。
 * @param faction 阵营ID
 * @returns 阵营名称
 */
function getFactionName(faction: number | undefined): string {
    if (faction === undefined) {
        return t("other", { keySeparator: false, nsSeparator: false })
    }

    return Faction[faction] || t("monster.faction", { faction })
}

/**
 * 归一化奖励列表。
 * @returns 奖励列表
 */
const soloTreasureRewards = computed(() => {
    if (!props.reward) {
        return []
    }

    return Array.isArray(props.reward) ? props.reward : [props.reward]
})

const dropMechanisms = computed(() => {
    const mechanisms = new Map<number, ExtractionTreasureContainer>()

    soloTreasureRewards.value.forEach(reward => {
        if (reward.DropMechanismId === undefined) {
            return
        }

        const mechanism = extractionTreasureContainerData.find(item => item.id === reward.DropMechanismId)
        if (mechanism) {
            mechanisms.set(mechanism.id, mechanism)
        }
    })

    return Array.from(mechanisms.values())
})

/**
 * 获取怪物详情跳转地址。
 * @returns 怪物详情路由
 */
const monsterDetailRoute = computed<RouteLocationRaw>(() => {
    const monster = displayMonster.value
    const query: Record<string, string> = {}

    if (isLeveledMonster(monster)) {
        if (monster.等级 !== 180) {
            query.level = String(monster.等级)
        }
        if (monster.isRouge) {
            query.rouge = "true"
        }
        if (monster.useSeasonVariant) {
            query.slumber = "true"
        }
        if (monster.hpMultiplier === 8) {
            query.hp8 = "true"
        }
    } else if (props.level !== undefined && props.level !== 180) {
        query.level = String(props.level)
    }

    return {
        path: `/db/monster/${monster.id}`,
        query,
    }
})

/**
 * 格式化提取宝藏奖励文本。
 * @returns 奖励文本
 */
function getSoloTreasureRewardText(): string {
    if (!soloTreasureRewards.value.length) {
        return "-"
    }

    return soloTreasureRewards.value
        .map(reward => {
            if (reward.KillScore !== undefined) {
                return t("monster.killScore", { score: reward.KillScore })
            }

            if (reward.BoxDropRate !== undefined) {
                return t("monster.dropRate", { rate: Math.round(reward.BoxDropRate * 100) })
            }

            return "-"
        })
        .join(" / ")
}

/**
 * 点击卡片跳转怪物详情。
 */
function handleClickMonsterCard(): void {
    if (!props.clickable) {
        return
    }

    router.push(monsterDetailRoute.value)
}
</script>

<template>
    <div
        class="group rounded-xs border border-base-content/10 bg-base-content/3 p-2.5 transition-all duration-200 hover:border-primary/40"
        :class="{ 'cursor-pointer': clickable }"
        @click="handleClickMonsterCard"
    >
        <div class="flex items-start gap-2.5">
            <img :src="monsterAvatarUrl" :alt="displayMonster.n" class="size-11 shrink-0 rounded-xs object-cover" />

            <div class="min-w-0 flex-1">
                <div class="flex items-center gap-1.5 min-w-0">
                    <SRouterLink
                        :to="monsterDetailRoute"
                        class="min-w-0 truncate text-sm font-semibold text-base-content transition-colors duration-150 hover:text-primary"
                        @click.stop
                        :title="`${displayMonster.n} ${displayMonster.id}`"
                    >
                        {{ t(displayMonster.n) }}
                    </SRouterLink>
                    <CopyID :id="displayMonster.id" compact />
                </div>

                <div class="mt-1 flex flex-wrap items-center gap-1">
                    <span
                        v-if="displayMonster.t"
                        class="rounded-xs px-1.5 py-0.5 text-[0.625rem] font-medium text-primary-content"
                        :class="getMonsterType(displayMonster.t).color"
                    >
                        {{ getMonsterTypeLabel(displayMonster.t) }}
                    </span>
                    <span
                        class="rounded-xs border border-primary/30 bg-primary/10 px-1.5 py-0.5 font-mono text-[0.625rem] font-medium tabular-nums text-primary"
                        >Lv.{{ monsterLevel ?? "--" }}</span
                    >
                    <span class="rounded-xs border border-base-content/15 px-1.5 py-0.5 text-[0.625rem] text-base-content/60">{{
                        t(getFactionName(displayMonster.f))
                    }}</span>
                    <span
                        v-if="quantity !== undefined"
                        class="rounded-xs border border-warning/30 bg-warning/10 px-1.5 py-0.5 font-mono text-[0.625rem] font-medium tabular-nums text-warning"
                    >
                        ×{{ quantity }}
                    </span>
                    <span
                        v-if="soloTreasureRewards.length"
                        class="rounded-xs border border-secondary/30 bg-secondary/10 px-1.5 py-0.5 text-[0.625rem] text-secondary"
                    >
                        {{ getSoloTreasureRewardText() }}
                    </span>
                </div>
            </div>
        </div>

        <div class="mt-2 grid grid-cols-2 gap-1.5">
            <div
                class="flex min-w-0 flex-col justify-between gap-0.5 rounded-xs border border-base-content/10 bg-base-content/3 px-2 py-1.5"
                :title="`${gt('生命')}: ${formatBigNumber(displayMonster.hp, 0)}`"
            >
                <div class="text-[0.625rem] text-base-content/55">{{ gt("生命") }}</div>
                <div class="truncate font-orbitron text-[0.8125rem] font-semibold tabular-nums text-error">
                    {{ formatBigNumber(displayMonster.hp, 0) }}
                </div>
            </div>
            <div
                class="flex min-w-0 flex-col justify-between gap-0.5 rounded-xs border border-base-content/10 bg-base-content/3 px-2 py-1.5"
                :title="`${gt('护盾')}: ${formatBigNumber(displayMonster.es || 0, 0)}`"
            >
                <div class="text-[0.625rem] text-base-content/55">{{ gt("护盾") }}</div>
                <div class="truncate font-orbitron text-[0.8125rem] font-semibold tabular-nums text-info">
                    {{ formatBigNumber(displayMonster.es || 0, 0) }}
                </div>
            </div>
            <div
                class="flex min-w-0 flex-col justify-between gap-0.5 rounded-xs border border-base-content/10 bg-base-content/3 px-2 py-1.5"
                :title="`${gt('防御')}: ${formatBigNumber(displayMonster.def)}`"
            >
                <div class="text-[0.625rem] text-base-content/55">{{ gt("防御") }}</div>
                <div class="truncate font-orbitron text-[0.8125rem] font-semibold tabular-nums text-success">
                    {{ formatBigNumber(displayMonster.def) }}
                </div>
            </div>
            <div
                class="flex min-w-0 flex-col justify-between gap-0.5 rounded-xs border border-base-content/10 bg-base-content/3 px-2 py-1.5"
                :title="`${gt('有效生命')}: ${formatBigNumber(effectiveHealth, 0)}`"
            >
                <div class="text-[0.625rem] text-base-content/55">{{ gt("有效生命") }}</div>
                <div class="truncate font-orbitron text-[0.8125rem] font-semibold tabular-nums text-accent">
                    {{ formatBigNumber(effectiveHealth, 0) }}
                </div>
            </div>
        </div>

        <div v-if="dropMechanisms.length" class="mt-2 space-y-1.5">
            <span class="text-[0.625rem] text-base-content/40">{{ t("db-monster-compact-card.drops") }}</span>
            <div class="rounded-xs border border-base-content/10 bg-base-content/3 px-1.5 py-1">
                <DBSoloTreasureMechanismItem v-for="mechanism in dropMechanisms" :key="mechanism.id" :mechanism="mechanism" />
            </div>
        </div>
    </div>
</template>
