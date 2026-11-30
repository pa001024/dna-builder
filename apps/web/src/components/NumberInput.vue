<script setup lang="ts">
// 定义组件的props
const props = defineProps<{
    modelValue: number
    min?: number
    max?: number
    step?: number
}>()

// 定义组件的事件
const emit = defineEmits<{
    (e: "update:modelValue", value: number): void
}>()

// 增加数值的方法
const increment = () => {
    const step = props.step || 1
    let newValue = props.modelValue + step

    // 检查最大值限制
    if (props.max !== undefined) {
        newValue = Math.min(newValue, props.max)
    }

    emit("update:modelValue", newValue)
}

// 减少数值的方法
const decrement = () => {
    const step = props.step || 1
    let newValue = props.modelValue - step

    // 检查最小值限制
    if (props.min !== undefined) {
        newValue = Math.max(newValue, props.min)
    }

    emit("update:modelValue", newValue)
}
</script>

<template>
    <div class="inline-flex w-fit items-center justify-center gap-1" v-bind="$attrs">
        <button
            type="button"
            class="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-xs border border-base-content/20 text-sm leading-none text-base-content/60 transition-colors duration-150 hover:border-primary/50 hover:text-primary active:scale-[0.97]"
            @click.stop="decrement"
        >
            −
        </button>
        <span class="min-w-6 text-center font-orbitron text-[0.8125rem] font-semibold leading-6 text-primary">{{ props.modelValue }}</span>
        <button
            type="button"
            class="flex size-6 shrink-0 cursor-pointer items-center justify-center rounded-xs border border-base-content/20 text-sm leading-none text-base-content/60 transition-colors duration-150 hover:border-primary/50 hover:text-primary active:scale-[0.97]"
            @click.stop="increment"
        >
            +
        </button>
    </div>
</template>
