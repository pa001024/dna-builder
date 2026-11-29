<script setup lang="ts">
import BuildTabTooltip, { type BuildTabCard } from "@/components/BuildTabTooltip.vue"
import type { IconTypes } from "@/components/Icon.vue"

/** 两行方形页签的单项：图标、空槽与 tooltip 数据全部由调用方提供，组件不含业务状态 */
export interface BuildTabRowItem {
    key: string
    card: BuildTabCard
    /** 可访问名称（图片 alt / 容器 aria-label），缺省回退到 `key` */
    label?: string
    icon?: string | null
    /** 技能 / 类型图标（mask 上色），优先于 `icon` */
    maskUrl?: string | null
    /** 无图 / 空槽时的占位图标 */
    fallbackIcon?: IconTypes
    empty?: boolean
}

defineProps<{
    rows: BuildTabRowItem[][]
    activeKey: string
}>()

const emit = defineEmits<{
    (event: "select", key: string): void
}>()
</script>

<template>
    <div class="flex w-full flex-col gap-2">
        <div v-for="(row, rowIndex) in rows" :key="rowIndex" class="flex justify-center gap-1.5" data-tab-row>
            <template v-for="(item, itemIndex) in row" :key="item.key">
                <span v-if="itemIndex > 0 && item.key.split(':')[0] !== row[itemIndex - 1].key.split(':')[0]" class="mx-1 w-px self-stretch bg-base-content/15" aria-hidden="true" />
                <BuildTabTooltip :card="item.card">
                    <div
                        class="group relative size-10 shrink-0 cursor-pointer overflow-hidden rounded-xs border bg-base-100/40 aspect-square transition-all duration-150 sm:size-12"
                        :class="activeKey === item.key ? 'border-primary shadow-md shadow-primary/30' : item.empty ? 'border-dashed border-base-content/20 hover:border-primary/50' : 'border-base-content/15 hover:border-primary/50'"
                        :data-tab="item.key"
                        :aria-label="item.label ?? item.key"
                        :aria-selected="activeKey === item.key"
                        @click="emit('select', item.key)"
                    >
                        <div
                            v-if="item.maskUrl"
                            class="flex h-full w-full items-center justify-center transition-colors duration-150"
                            :class="activeKey === item.key ? 'bg-primary' : 'bg-base-content/80 group-hover:bg-base-content'"
                            :style="{ mask: `url(${item.maskUrl}) no-repeat center/62%` }"
                        />
                        <ImageFallback
                            v-else-if="!item.empty && item.icon"
                            :src="item.icon"
                            :alt="item.label ?? item.key"
                            class="h-full w-full object-cover object-top transition-transform duration-200 group-hover:scale-105"
                        >
                            <Icon :icon="item.fallbackIcon ?? 'ri:user-line'" class="size-4 sm:size-5" />
                        </ImageFallback>
                        <div v-else class="flex h-full w-full items-center justify-center text-base-content/35 transition-colors duration-150 group-hover:text-primary">
                            <Icon :icon="item.fallbackIcon ?? 'ri:user-line'" class="size-4 sm:size-5" />
                        </div>
                        <span
                            class="pointer-events-none absolute inset-x-0 bottom-0 h-0.75 bg-primary transition-opacity duration-150"
                            :class="activeKey === item.key ? 'opacity-100' : 'opacity-0'"
                            aria-hidden="true"
                        />
                    </div>
                </BuildTabTooltip>
            </template>
        </div>
    </div>
</template>
