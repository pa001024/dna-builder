<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { useExprDrag } from "@/composables/useExprDrag"
import { copyExprField } from "@/utils/expr-field-copy"
import type { AttrRowModel } from "./attr-row-types"

/**
 * 属性面板行通用渲染：行（名称 + 数值）+ 来源 tooltip + 拖拽 / 双击复制表达式。
 * 行数据由适配器以结构化数组（`AttrRowModel[]`）传入，组件不关心属性口径。
 */

defineProps<{
    rows: AttrRowModel[]
}>()

const { t } = useTranslation()
const { startExprDrag } = useExprDrag()

/**
 * 指针按下时抓起字段：鼠标可拖到表达式 / 自定义变量输入框放置，触控为「点击抓起 → 点击放置」。
 * @param row 属性行
 * @param event 指针按下事件
 */
function startRowDrag(row: AttrRowModel, event: PointerEvent): void {
    if (!row.expr) return
    startExprDrag({ expr: row.expr, label: row.label }, event)
}

/**
 * 双击属性行：复制该行的表达式字段到剪贴板。
 * @param row 属性行
 */
function copyRow(row: AttrRowModel): void {
    if (!row.expr) return
    void copyExprField(row.expr)
}
</script>

<template>
    <!-- 行间距统一由本组件承担（space-y-px），宿主容器不再叠加 space-y -->
    <div class="space-y-px">
        <FullTooltip v-for="row in rows" :key="row.key" side="bottom">
        <template #tooltip>
            <div class="flex flex-col gap-2">
                <div class="text-xs text-base-content/50">{{ row.label }}</div>
                <div v-if="row.desc" class="max-w-75 whitespace-pre-line text-xs text-base-content/60">{{ row.desc }}</div>
                <ul v-if="row.sources.length" class="space-y-1">
                    <li v-for="(source, index) in row.sources" :key="index" class="flex justify-between gap-8 text-sm text-primary">
                        <div class="flex min-w-0 items-center gap-1">
                            <span class="truncate text-base-content/80">{{ source.label }}</span>
                            <span
                                v-if="source.badge"
                                class="badge badge-xs shrink-0 whitespace-nowrap border-base-content/15 bg-base-content/5 font-normal text-[0.625rem] text-base-content/45"
                                >{{ source.badge }}</span
                            >
                        </div>
                        {{ source.value }}
                    </li>
                </ul>
                <div v-if="row.expr" class="text-xs text-base-content/50">{{ t("char-build.drag_field_hint") }}</div>
            </div>
        </template>
        <div
            class="flex cursor-grab items-center justify-between gap-3 rounded-xs px-2 py-1.5 transition-colors duration-150 select-none hover:bg-base-content/5 active:cursor-grabbing"
            :class="{ 'border-transparent bg-primary/10 outline outline-primary/60': row.used }"
            @pointerdown="startRowDrag(row, $event)"
            @dblclick="copyRow(row)"
        >
            <div class="flex min-w-0 items-center gap-1 truncate text-sm text-base-content/70">
                <span class="truncate">{{ row.label }}</span>
                <FullTooltip v-if="row.labelHint" side="top">
                    <template #tooltip>
                        <div class="text-sm text-base-content">{{ row.labelHint }}</div>
                    </template>
                    <button type="button" class="inline-flex shrink-0 text-base-content/60 hover:text-primary" @click.stop>
                        <Icon icon="ri:question-line" class="h-3.5 w-3.5" />
                    </button>
                </FullTooltip>
            </div>
            <div class="shrink-0 font-orbitron text-sm font-semibold whitespace-nowrap text-primary">{{ row.value }}</div>
        </div>
        </FullTooltip>
    </div>
</template>
