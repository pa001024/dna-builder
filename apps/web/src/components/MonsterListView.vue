<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { computed, ref } from "vue"
import { useGameText } from "@/composables/useGameText"
import { LeveledMonster, monsterData, monsterStubData } from "@/data"
import type { Monster } from "@/data/d/monster.data"
import { formatBigNumber } from "@/util"
import { getMonsterType } from "@/utils/monster-utils"
import { matchPinyin } from "@/utils/pinyin-utils"

const { t } = useTranslation()

/**
 * 怪物卡片高度的估算下界（px）：卡高随列宽浮动（图标 aspect-square），
 * 首帧后由 VirtualList 按实测值校正，估值只需低于最窄列宽下的实测卡高。
 */
const MONSTER_CARD_HEIGHT = 240

const props = defineProps<{
    selectedId?: number
    level?: number
}>()

const emits = defineEmits<{
    select: [id: number]
}>()

const STUB_IDS = new Set(monsterStubData.map(stub => stub.id))

type MonsterTab = "all" | "normal" | "elite" | "boss" | "stub"

const activeTab = ref<MonsterTab>("all")
const searchQuery = ref("")

const tabs: { key: MonsterTab; label: string }[] = [
    { key: "all", label: "common.all" },
    { key: "normal", label: "db-monster-list.normal" },
    { key: "elite", label: "精英" },
    { key: "boss", label: "首领" },
    { key: "stub", label: "char-build.monster_type_stub" },
]

function getMonsterTab(monster: Monster): MonsterTab {
    if (STUB_IDS.has(monster.id)) {
        return "stub"
    }
    if (monster.t === "Boss") {
        return "boss"
    }
    if (monster.t === "Elite_Monster" || monster.t === "Rescue_Elite_Monster") {
        return "elite"
    }
    return "normal"
}

function getTypeStyle(tab: MonsterTab): { key: string; color: string } {
    switch (tab) {
        case "stub":
            return { key: "char-build.monster_type_stub", color: "bg-base-content/40" }
        case "normal":
            return { key: "db-monster-list.normal", color: getMonsterType(undefined).color }
        case "elite":
            return { key: "精英", color: getMonsterType("Elite_Monster").color }
        case "boss":
            return { key: "首领", color: getMonsterType("Boss").color }
        default:
            return { key: "common.all", color: "bg-base-content/40" }
    }
}

function matchMonster(monster: Monster, query: string): boolean {
    if (String(monster.id).includes(query)) {
        return true
    }
    if (monster.n.includes(query)) {
        return true
    }
    return matchPinyin(monster.n, query).match
}

function keywordRank(monster: Monster, query: string): number {
    const id = String(monster.id)
    if (id === query) {
        return 0
    }
    return id.startsWith(query) ? 1 : 2
}

const filteredMonsters = computed(() => {
    const query = searchQuery.value.trim()
    const matched = monsterData
        .filter(monster => activeTab.value === "all" || getMonsterTab(monster) === activeTab.value)
        .filter(monster => !query || matchMonster(monster, query))
    return query === "" ? matched : matched.slice().sort((a, b) => keywordRank(a, query) - keywordRank(b, query))
})

/** 选中怪物在过滤结果中的下标：虚拟滚动下选中项不一定在 DOM 中，靠下标滚入视口。 */
const selectedMonsterIndex = computed(() => {
    if (!props.selectedId) {
        return null
    }
    const index = filteredMonsters.value.findIndex(monster => monster.id === props.selectedId)
    return index === -1 ? null : index
})

const leveledStatsCache = new Map<string, { hp: number; es: number; def: number }>()

function getDisplayStats(monster: Monster): { hp: number; es: number; def: number } {
    if (props.level === undefined) {
        return { hp: monster.hp, es: monster.es || 0, def: monster.def }
    }

    const cacheKey = `${monster.id}:${props.level}`
    let stats = leveledStatsCache.get(cacheKey)
    if (!stats) {
        const leveled = new LeveledMonster(monster, props.level)
        stats = { hp: leveled.hp, es: leveled.es || 0, def: leveled.def }
        leveledStatsCache.set(cacheKey, stats)
    }
    return stats
}

const { gt } = useGameText()

function selectMonster(monster: Monster) {
    emits("select", monster.id)
}
</script>

<template>
    <div class="flex h-full flex-col overflow-hidden">
        <!-- 检索带：下划线搜索 + 计数 + 类型方章 -->
        <div class="flex-none border-b border-base-content/15 px-4 pt-4 pb-3">
            <div class="relative min-w-0">
                <Icon icon="ri:search-line" class="absolute left-0 top-1/2 h-4 w-4 -translate-y-1/2 text-base-content/35" />
                <input
                    v-model="searchQuery"
                    type="text"
                    :placeholder="t('db-monster-list.search_placeholder')"
                    class="w-full rounded-none border-b border-base-content/25 bg-transparent py-1.5 pl-7 pr-12 text-sm outline-none transition-colors duration-200 placeholder:text-base-content/35 focus:border-primary"
                />
                <span class="pointer-events-none absolute right-0 top-1/2 -translate-y-1/2 font-mono text-[0.6875rem] text-base-content/40">
                    {{ filteredMonsters.length }}
                </span>
            </div>

            <div class="mt-3 flex flex-wrap gap-1.5">
                <button
                    v-for="tab in tabs"
                    :key="tab.key"
                    type="button"
                    class="btn btn-xs whitespace-nowrap"
                    :class="activeTab === tab.key ? 'btn-primary' : ''"
                    @click="activeTab = tab.key"
                >
                    {{ t(tab.label) }}
                </button>
            </div>
        </div>

        <!-- 怪物网格：虚拟滚动，DOM 只保留可视区内的卡片 -->
        <div v-if="filteredMonsters.length === 0" class="flex flex-1 flex-col items-center justify-center py-24 text-base-content/50">
            <Icon icon="ri:emotion-sad-line" class="mb-5 h-14 w-14 opacity-40" />
            <p class="text-base">{{ t("common.no_data") }}</p>
        </div>
        <VirtualList
            v-else
            class="flex-1 min-h-0"
            :items="filteredMonsters"
            :item-height="MONSTER_CARD_HEIGHT"
            :item-key="monster => monster.id"
            :min-column-width="150"
            :active-index="selectedMonsterIndex"
            columns="auto"
            v-slot="{ item: monster, rowHeight }"
        >
            <button
                type="button"
                class="group relative flex cursor-pointer flex-col overflow-hidden rounded-xs border text-left transition-all duration-200 hover:-translate-y-0.5 active:scale-[0.985]"
                :class="
                    monster.id === selectedId
                        ? 'border-primary/70 bg-primary/10'
                        : 'border-base-content/15 bg-base-100/50 hover:border-primary/50'
                "
                :style="{ minHeight: `${rowHeight}px` }"
                @click="selectMonster(monster)"
            >
                <div class="relative aspect-square overflow-hidden bg-base-200">
                    <ImageFallback
                        :src="LeveledMonster.url(monster.icon)"
                        :alt="monster.n"
                        class="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
                        loading="lazy"
                    >
                        <Icon icon="ri:skull-line" class="h-full w-full opacity-40" />
                    </ImageFallback>
                    <span
                        class="absolute left-1.5 top-1.5 rounded-xs px-1.5 py-0.5 text-[0.625rem] font-medium text-primary-content"
                        :class="getTypeStyle(getMonsterTab(monster)).color"
                    >
                        {{ t(getTypeStyle(getMonsterTab(monster)).key) }}
                    </span>
                    <span
                        v-if="level"
                        class="absolute right-1.5 top-1.5 rounded-xs bg-base-100/70 px-1.5 py-0.5 font-mono text-[0.625rem] text-base-content/70 backdrop-blur-xs"
                    >
                        Lv.{{ level }}
                    </span>
                </div>

                <div class="flex flex-1 flex-col gap-1.5 p-2">
                    <h3 class="truncate text-xs font-semibold text-base-content transition-colors duration-200 group-hover:text-primary">
                        {{ gt(monster.n) }}
                    </h3>
                    <div class="mt-auto grid grid-cols-3 gap-1 border-t border-base-content/10 pt-1.5">
                        <div class="flex min-w-0 flex-col gap-0.5" :title="t('生命')">
                            <span class="truncate text-[0.625rem] text-base-content/50">{{ t("生命") }}</span>
                            <span class="truncate font-orbitron text-[0.6875rem] font-semibold text-error">
                                {{ formatBigNumber(getDisplayStats(monster).hp, 0) }}
                            </span>
                        </div>
                        <div class="flex min-w-0 flex-col gap-0.5" :title="t('护盾')">
                            <span class="truncate text-[0.625rem] text-base-content/50">{{ t("护盾") }}</span>
                            <span class="truncate font-orbitron text-[0.6875rem] font-semibold text-info">
                                {{ formatBigNumber(getDisplayStats(monster).es, 0) }}
                            </span>
                        </div>
                        <div class="flex min-w-0 flex-col gap-0.5" :title="t('防御')">
                            <span class="truncate text-[0.625rem] text-base-content/50">{{ t("防御") }}</span>
                            <span class="truncate font-orbitron text-[0.6875rem] font-semibold text-success">
                                {{ formatBigNumber(getDisplayStats(monster).def) }}
                            </span>
                        </div>
                    </div>
                </div>

                <div
                    class="absolute inset-y-0 left-0 z-10 w-0.75 bg-primary transition-opacity duration-200"
                    :class="monster.id === selectedId ? 'opacity-100' : 'opacity-0'"
                />
            </button>
        </VirtualList>

        <!-- 底部统计条 -->
        <div class="flex-none border-t border-base-content/15 px-4 py-2.5">
            <p class="text-[0.6875rem] tracking-wide text-base-content/50">
                共
                <b class="font-orbitron text-sm font-semibold text-primary">{{ filteredMonsters.length }}</b>
                个怪物
            </p>
        </div>
    </div>
</template>
