<script setup lang="ts">
import type { NodeProps } from "@vue-flow/core"
import { useVueFlow } from "@vue-flow/core"
import { useTranslation } from "i18next-vue"
import { computed, ref, watch } from "vue"
import { useNodeEditorStore } from "@/store/nodeEditor"
import { formatDamage } from "@/util"
import BaseNode from "./BaseNode.vue"
import NumberRowInput from "./NumberRowInput.vue"

const { t } = useTranslation()

const props = defineProps<NodeProps>()
const store = useNodeEditorStore()

// 表达式输入
const expression = ref<string>(props.data.expression || "a + b")

// 更新表达式
const updateExpression = () => {
    store.updateNodeData(props.id, { expression: expression.value })
}

// 计算结果
const result = computed(() => {
    return props.data.result?.value || 0
})

// 输入数量
const inputCount = ref<number>(Number(props.data.inputCount) || 2)
const { updateNodeInternals } = useVueFlow()
// 更新输入数量：端口行随 inputCount 增减，通知 VueFlow 重新测量连接点
const updateInputCount = () => {
    store.updateNodeData(props.id, { inputCount: inputCount.value })
    requestAnimationFrame(() => updateNodeInternals([props.id]))
}

/** 输入数量：数值组件增减端口，钳制在 1-5 */
function setInputCount(next: number) {
    if (!Number.isFinite(next)) return
    inputCount.value = Math.min(5, Math.max(1, Math.round(next)))
    updateInputCount()
}

watch(
    () => props.data.inputCount,
    value => {
        inputCount.value = Number(value) || 2
        requestAnimationFrame(() => updateNodeInternals([props.id]))
    }
)
</script>

<template>
    <BaseNode
        :id="id"
        :data="data"
        :type="type"
        :selected="selected"
        :title="t('node-editor.expressionCalc.title')"
        :description="t('node-editor.expressionCalc.description')"
    >
        <!-- 节点内容 -->
        <div class="w-55 max-w-full space-y-1.5">
            <!-- 表达式输入 -->
            <div>
                <label class="mb-0.5 block text-[0.625rem] text-base-content/45">{{ t("node-editor.expressionCalc.expression") }}</label>
                <input
                    v-model="expression"
                    type="text"
                    :placeholder="t('node-editor.expressionCalc.expressionPlaceholder')"
                    class="nodrag w-full rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-0.5 font-mono text-[0.6875rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                    @input="updateExpression"
                    @pointerdown.stop
                    @mousedown.stop
                />
            </div>

            <!-- 输入数量设置 -->
            <div class="flex items-center gap-2">
                <span class="text-[0.625rem] text-base-content/45">{{ t("node-editor.expressionCalc.inputCount") }}</span>
                <NumberRowInput
                    class="min-w-0 flex-1"
                    :model-value="inputCount"
                    :min="1"
                    :max="5"
                    :step="1"
                    :precision="0"
                    @update:model-value="setInputCount($event)"
                />
            </div>

            <!-- 计算结果预览 -->
            <div>
                <div class="text-[0.625rem] text-base-content/45">{{ t("node-editor.expressionCalc.result") }}</div>
                <div class="font-orbitron text-[0.8125rem] font-bold tabular-nums text-primary">{{ formatDamage(result) }}</div>
            </div>

            <!-- 错误信息 -->
            <div v-if="data.error" class="text-[0.625rem] text-red-500">{{ data.error }}</div>
        </div>
    </BaseNode>
</template>
