<script lang="ts" setup>
import { useTranslation } from "i18next-vue"
import { computed, ref } from "vue"
import type { Dungeon } from "@/data"
import { dungeonMap, LeveledChar } from "@/data"
import { getDungeonName, getDungeonType } from "@/utils/dungeon-utils"
import { getElementSoftBgClass } from "@/utils/element-utils"
import { type ResourceDungeonSourceInfo } from "@/utils/resource-source"

const { t } = useTranslation()

type DungeonSourceItem = ResourceDungeonSourceInfo & {
    dungeon?: Dungeon
}

/** 补全副本数据后的来源条目。 */
type DisplayDungeonSource = ResourceDungeonSourceInfo & {
    dungeon: Dungeon
}

const props = defineProps<{
    dungeonSources: DungeonSourceItem[]
}>()

/** 当前在弹窗中查看的副本来源。 */
const selectedSource = ref<DisplayDungeonSource | null>(null)

/**
 * 详情弹窗显示状态：选中来源即打开，关闭时清空选中。
 */
const showDetailDialog = computed({
    get: () => selectedSource.value !== null,
    set: (value: boolean) => {
        if (!value) {
            selectedSource.value = null
        }
    },
})

const displayDungeonSources = computed(() => {
    return props.dungeonSources
        .map(source => ({
            ...source,
            dungeon: source.dungeon ?? dungeonMap.get(source.dungeonId),
        }))
        .filter((source): source is DisplayDungeonSource => Boolean(source.dungeon))
})
</script>

<template>
    <div v-if="displayDungeonSources.length > 0" class="space-y-2">
        <div class="text-[0.6875rem] tracking-wide text-base-content/55">{{ t("database.dungeon") }}</div>
        <div class="grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-2 text-sm">
            <div
                v-for="source in displayDungeonSources"
                :key="source.key"
                class="group flex w-full cursor-pointer items-center gap-2.5 rounded-xs border border-base-content/15 bg-base-content/4 p-2 text-left transition-colors duration-200 hover:border-primary/50 hover:bg-base-content/6 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                @click="selectedSource = source"
            >
                <div
                    class="relative size-11 shrink-0 overflow-hidden rounded-xs"
                    :class="source.dungeon.e ? getElementSoftBgClass(source.dungeon.e) || 'bg-base-content/6' : 'bg-base-content/6'"
                >
                    <img
                        v-if="source.dungeon.e"
                        :src="LeveledChar.elementUrl(source.dungeon.e)"
                        :alt="source.dungeon.e"
                        class="absolute inset-0 m-auto h-7 w-3.5 object-cover transition-transform duration-300 ease-out group-hover:scale-110"
                    />
                </div>
                <div class="min-w-0 flex-1">
                    <div class="flex items-center gap-1.5">
                        <h4
                            class="truncate text-sm font-semibold text-base-content transition-colors duration-200 group-hover:text-primary"
                        >
                            <SRouterLink :to="`/db/dungeon/${source.dungeonId}`" stop class="hover:underline">
                                {{ getDungeonName(source.dungeon) }}
                            </SRouterLink>
                        </h4>
                        <span
                            v-if="source.dungeonLv"
                            class="ml-auto shrink-0 border border-base-content/25 px-1 py-px font-mono text-[0.5625rem] tracking-[0.12em] text-base-content/70"
                        >
                            Lv.{{ source.dungeonLv }}
                        </span>
                    </div>
                    <div class="mt-0.5 flex items-center gap-1.5 text-[0.625rem] text-base-content/45">
                        <span
                            class="shrink-0 rounded-xs px-1 py-px text-[0.5rem] font-semibold text-white"
                            :class="getDungeonType(source.dungeon.t).color"
                        >
                            {{ getDungeonType(source.dungeon.t).label }}
                        </span>
                        <span v-if="source.pp" class="truncate">概率 {{ +(source.pp * 100).toFixed(2) }}%</span>
                        <span v-if="typeof source.times === 'number' && Number.isFinite(source.times)" class="truncate"
                            >期望 {{ +source.times.toFixed(2) }}次</span
                        >
                        <Icon
                            icon="ri:arrow-right-up-line"
                            class="ml-auto h-3 w-3 shrink-0 text-base-content/35 transition-all duration-200 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-primary"
                        />
                    </div>
                </div>
            </div>
        </div>

        <!-- 副本详情弹窗（标题由 DBDungeonDetailItem 档案头承担） -->
        <SourceDetailDialog v-model="showDetailDialog">
            <DBDungeonDetailItem v-if="selectedSource" :dungeon="selectedSource.dungeon" />
        </SourceDetailDialog>
    </div>
</template>
