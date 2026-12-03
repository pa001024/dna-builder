<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { computed, reactive, ref } from "vue"
import type { SearchSelectOption } from "@/components/SearchSelect.vue"
import { formatProp, roundBuffValue } from "@/util"
import { CUSTOM_BUFF_PROPERTIES } from "@/utils/customBuffProperties"

const { t } = useTranslation()

// 可写属性列表见 `@/utils/customBuffProperties`：追伤只暴露七分量，聚合「追加伤害」是只读 Σ。
const props = defineProps<{
    buffs: [string, number][]
}>()

const customBuff = computed(() => props.buffs)

// 属性选项：label 套翻译（缺翻译回落键名），value 恒为原始键——
// SearchSelect 搜索时 label 与 value 双匹配，如「被动技能等级」既可搜「被动」也可搜「P技能等级 / p」
const propertyOptions = computed<SearchSelectOption[]>(() => CUSTOM_BUFF_PROPERTIES.map(prop => ({ value: prop, label: t(prop) })))

// 定义组件事件
const emit = defineEmits<{
    // 提交自定义buff列表，格式为[string, number][]
    submit: [buffs: [string, number][]]
    // 添加单个自定义buff
    add: [buff: [string, number]]
    // 移除单个自定义buff
    remove: [index: number]
}>()

// 本地状态
const newBuff = reactive({
    property: "",
    value: "",
})
const errors = ref({
    property: "",
    value: "",
})

/**
 * 验证新增自定义 BUFF 表单。
 * @returns 表单是否通过校验
 */
const validateForm = (): boolean => {
    let isValid = true

    // 验证属性选择
    if (!newBuff.property) {
        errors.value.property = "请选择一个属性"
        isValid = false
    } else {
        errors.value.property = ""
    }

    // 验证数值输入
    if (isNaN(+newBuff.value) || +newBuff.value === 0) {
        errors.value.value = "请输入一个非零数值"
        isValid = false
    } else {
        errors.value.value = ""
    }

    return isValid
}

/**
 * 复制一份可安全编辑的自定义 BUFF 列表。
 * @returns 新的自定义 BUFF 列表副本
 */
const cloneCustomBuffs = () => customBuff.value.map(([property, value]) => [property, value] as [string, number])

/**
 * 添加新的自定义 BUFF。
 * 如果属性已存在，则累加数值后回传给父级持久化。
 */
const addBuff = () => {
    if (validateForm()) {
        // 输入与累加可能产生浮点尾差（如0.23499999），统一舍入到6位小数后再持久化
        const nextBuff: [string, number] = [newBuff.property, roundBuffValue(+newBuff.value)]
        const nextCustomBuff = cloneCustomBuffs()
        const existingIndex = nextCustomBuff.findIndex(buff => buff[0] === nextBuff[0])
        if (existingIndex !== -1) {
            nextCustomBuff[existingIndex][1] = roundBuffValue(nextCustomBuff[existingIndex][1] + nextBuff[1])
        } else {
            nextCustomBuff.push(nextBuff)
        }

        emit("add", nextBuff)
        emit("submit", nextCustomBuff)
        newBuff.property = ""
        newBuff.value = ""
    }
}

/**
 * 移除指定下标的自定义 BUFF。
 * @param index 需要移除的条目下标
 */
const removeBuff = (index: number) => {
    const nextCustomBuff = cloneCustomBuffs()
    nextCustomBuff.splice(index, 1)
    emit("remove", index)
    emit("submit", nextCustomBuff)
}
</script>

<template>
    <div>
        <!-- 添加新buff的表单：SearchSelect 自适应宽度，数值框带边框紧跟其后 -->
        <div class="flex items-center gap-2 mb-3">
            <SearchSelect
                v-model="newBuff.property"
                :options="propertyOptions"
                :label="t('custom-buff-editor.attribute')"
                :clear-title="t('custom-buff-editor.remove')"
            />
            <input
                v-model="newBuff.value"
                type="number"
                step="0.01"
                class="input input-xs input-bordered min-w-0 flex-1 font-mono tabular-nums"
                :placeholder="t('custom-buff-editor.value_placeholder')"
                @keydown.enter="addBuff"
            />
            <button class="btn btn-primary btn-xs" @click="addBuff">{{ t("custom-buff-editor.add") }}</button>
        </div>
        <div v-if="errors.property || errors.value" class="text-xs text-error -mt-2 mb-3">
            {{ errors.property || errors.value }}
        </div>

        <!-- 已添加的自定义buff列表：与派生增益 chips 同款 db-style -->
        <ul v-if="customBuff.length > 0" class="grid grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-1">
            <li
                v-for="(buff, index) in customBuff"
                :key="index"
                class="flex min-w-0 items-center gap-1.5 rounded-xs border border-base-content/10 bg-base-content/3 px-2 py-1 text-xs transition-colors hover:border-primary/40"
            >
                <span class="min-w-0 truncate text-base-content/80">{{ t(buff[0]) }}</span>
                <span class="ml-auto font-orbitron text-[0.6875rem] font-semibold shrink-0 text-primary tabular-nums">
                    {{ formatProp(buff[0], buff[1]) }}
                </span>
                <button
                    type="button"
                    class="flex size-4 shrink-0 cursor-pointer items-center justify-center text-base-content/40 transition-colors hover:text-error"
                    :title="t('custom-buff-editor.remove')"
                    @click="removeBuff(index)"
                >
                    <Icon icon="ri:close-line" class="size-3.5" />
                </button>
            </li>
        </ul>

        <!-- 空状态提示 -->
        <div v-else class="py-2 text-xs text-base-content/45">{{ t("custom-buff-editor.empty_hint") }}</div>
    </div>
</template>
