<script setup lang="ts">
// 可折叠章节容器：采用首页(Home.vue)的视觉语言 —— 主色序号块 + 英文小标 + 标题 + 分隔线
import { computed } from "vue"

// 组件属性
const props = withDefaults(
    defineProps<{
        title: string
        badge?: string | number
        isOpen?: boolean
        lazy?: boolean
        /** 主色序号块，如 "01"；缺省时不渲染序号块 */
        number?: string
        /** 英文小标（大写字距），如 "MODS"；缺省时不渲染 */
        kicker?: string
        /** 禁用上浮入场动画 */
        noAnimate?: boolean
    }>(),
    {
        isOpen: false,
        lazy: false,
    }
)

// 组件事件
const emit = defineEmits<{
    toggle: []
}>()

// 计算折叠状态类名
const collapseClass = computed(() => ({
    "collapse-open": props.isOpen,
}))

// 切换折叠状态
function toggle() {
    emit("toggle")
}
</script>

<template>
    <div
        class="collapse overflow-hidden rounded-xs border bg-base-100/55 shadow-sm backdrop-blur-sm transition-colors duration-200"
        :class="[collapseClass, isOpen ? 'border-base-content/15' : 'border-base-content/10']"
    >
        <!-- 头部行自身即容器（@container）：kicker 的显隐按「本行的实际宽度」判断，
             与视口断点无关 —— 本组件经常被放进只占屏幕一部分的面板里 -->
        <div
            class="group/cs @container relative flex cursor-pointer items-center gap-3 px-4 py-2.5 transition-colors duration-200 hover:bg-primary/5"
            :aria-expanded="isOpen"
            @click="toggle"
        >
            <span
                class="pointer-events-none absolute inset-y-0 left-0 w-0.75 bg-primary transition-opacity duration-200"
                :class="isOpen ? 'opacity-100' : 'opacity-0 group-hover/cs:opacity-40'"
                aria-hidden="true"
            />
            <span
                v-if="number"
                class="font-orbitron text-lg leading-tight font-bold tracking-wide transition-colors duration-200"
                :class="isOpen ? 'text-primary' : 'text-base-content/30 group-hover/cs:text-primary/70'"
            >
                {{ number }}
            </span>
            <span v-if="number" class="h-4 w-px bg-base-content/15" aria-hidden="true" />
            <div class="flex min-w-0 items-baseline gap-2.5">
                <h2 class="truncate text-base leading-tight font-semibold text-base-content">{{ title }}</h2>
                <!-- kicker 是装饰性英文小标：本行放不下时优先让位给标题（容器宽度 < @md 448px 时隐藏） -->
                <span v-if="kicker" class="hidden font-mono text-[0.625rem] tracking-[0.25em] text-base-content/35 uppercase @md:inline">
                    {{ kicker }}
                </span>
            </div>
            <span
                v-if="badge !== undefined && badge !== ''"
                class="inline-flex h-5 shrink-0 items-center rounded-xs border border-primary/25 bg-primary/10 px-1.5 text-[0.6875rem] font-semibold text-primary"
                :class="{ 'font-orbitron': typeof badge === 'number' }"
            >
                {{ badge }}
            </span>
            <slot name="title-append" />
            <span class="h-px min-w-6 flex-1 bg-base-content/10" aria-hidden="true" />
            <span
                class="flex size-6 flex-none items-center justify-center rounded-xs border border-base-content/10 text-base-content/50 transition-all duration-200 group-hover/cs:border-primary/40 group-hover/cs:text-primary"
                :class="{ 'rotate-180': isOpen }"
            >
                <Icon icon="ri:arrow-down-s-line" class="size-4" />
            </span>
        </div>
        <div v-if="!lazy || isOpen" class="collapse-content border-t border-base-content/8 pt-3">
            <slot />
        </div>
    </div>
</template>
