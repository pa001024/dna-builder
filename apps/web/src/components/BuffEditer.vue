<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { computed, ref, watch } from "vue"
import { requestBuildIncomes } from "@/composables/useBuildIncomeWorker"
import { CharBuild } from "@/data/CharBuild"
import { createWorkerSnapshot } from "@/data/CharBuildSnapshot"
import { LeveledBuff } from "@/data/leveled"
import { useUIStore } from "@/store/ui"
import { copyText, pasteText } from "@/util"
import {
    applyEvaluatedBuffValues,
    buffSelectionKey,
    formatBuffClipboardText,
    matchBuffOptionQuery,
    parseBuffClipboardText,
    parseCustomBuffSummary,
    resolveSelectedDisplayBuff,
    splitBuffClipboardTokens,
} from "@/utils/buff-editor"
import { displayBuffKey } from "@/utils/page-eval"

const { t } = useTranslation()

interface BuffOption {
    label: string
    value: LeveledBuff
    lv: number
    /** `等级来源` 解析出的技能等级（展示用） */
    sourceLv?: number
    limit?: string | number
    description?: string
    /** 覆盖率（0-1，默认1表示100%） */
    coverage?: number
    /** 不可控条件勾选（特效选择） */
    condition?: { label: string; checked: boolean }
}

interface BuffDisplayOption extends BuffOption {
    income: number
    /** 预解析的展示实例（worker 值覆盖或 prepareBuff 求值后的克隆） */
    display: LeveledBuff
}
const props = defineProps<{
    buffOptions: BuffOption[]
    selectedBuffs: LeveledBuff[]
    charBuild?: CharBuild
    hiddenSupportBuffNames?: string[]
    /** worker 求值的动态 BUFF 最终数值表（key = `${名称}|${pt}|${pid}`）；传入后展示链不再走 prepareBuff 主线程重算 */
    buffValues?: Record<string, Record<string, number>>
}>()
const ui = useUIStore()
const searchKeyword = ref("")
const incomeMap = ref<Record<string, number>>({})
let workerRequestId = 0

const emit = defineEmits<{
    toggleBuff: [buff: LeveledBuff]
    setBuffLv: [buff: LeveledBuff, level: number]
    setBuffCoverage: [buff: LeveledBuff, coverage: number]
    setBuffCondition: [buff: LeveledBuff, checked: boolean]
    replaceBuffs: [buffs: [string, number][]]
    replaceCustomBuff: [buffs: [string, number][]]
}>()

const toggleBuff = (buff: LeveledBuff) => {
    emit("toggleBuff", buff)
}

const setBuffLv = (buff: LeveledBuff, lv: number) => {
    emit("setBuffLv", buff, lv)
}

const setBuffCoverage = (buff: LeveledBuff, coverage: number) => {
    emit("setBuffCoverage", buff, coverage)
}

/**
 * 复制当前已选 BUFF 为逗号分隔字符串。
 */
async function copySelectedBuffs() {
    try {
        await copyText(formatBuffClipboardText(props.selectedBuffs, props.buffOptions))
        ui.showSuccessMessage("已复制BUFF")
    } catch (error) {
        ui.showErrorMessage("复制BUFF失败", error instanceof Error ? error.message : String(error))
    }
}

/**
 * 从剪贴板粘贴 BUFF 列表并替换当前选择。
 */
async function pasteBuffs() {
    try {
        const clipboardText = await pasteText()
        const parsedBuffs = parseBuffClipboardText(clipboardText)
        const clipboardTokens = splitBuffClipboardTokens(clipboardText)
        const customBuffToken = clipboardTokens.find(token => token.replace(/\s+/g, "").startsWith("自定义BUFF"))
        const nextBuffs = parsedBuffs
            .map(buff => {
                const option = props.buffOptions.find(item => item.label === buff.name)
                if (!option) return null
                const level = buff.level ?? option.lv ?? option.value.等级
                if (level <= 0) return null
                return [option.label, level] as [string, number]
            })
            .filter((buff): buff is [string, number] => buff !== null)
        const nextCustomBuff = customBuffToken ? parseCustomBuffSummary(customBuffToken) : null

        if (!nextBuffs.length) {
            ui.showErrorMessage("未识别到可粘贴的BUFF")
            return
        }

        emit("replaceBuffs", nextBuffs)
        if (nextCustomBuff) {
            emit("replaceCustomBuff", nextCustomBuff)
        }
        ui.showSuccessMessage("已粘贴BUFF")
    } catch (error) {
        ui.showErrorMessage("粘贴BUFF失败", error instanceof Error ? error.message : String(error))
    }
}

const selectedBuffKeys = computed(() => new Set(props.selectedBuffs.map(buffSelectionKey)))

const sortedBuffs = computed(() => {
    const query = searchKeyword.value.trim()
    const hiddenSupportNames = props.hiddenSupportBuffNames || []
    const filteredBuffs = props.buffOptions.filter(
        buff =>
            !selectedBuffKeys.value.has(buffSelectionKey(buff.value)) &&
            !hiddenSupportNames.some(name => buff.label.includes(name)) &&
            matchBuffOptionQuery(buff, query)
    )
    if (!props.charBuild) return [...filteredBuffs]
    // 获取角色名称
    const charName = props.charBuild.char.名称 || ""

    return [...filteredBuffs].sort((a, b) => {
        // 最先是包含角色名称的BUFF; 然后按默认顺序排序
        const aHasCharName = a.label.includes(charName) || a.value.名称.includes(charName)
        const bHasCharName = b.label.includes(charName) || b.value.名称.includes(charName)

        // 如果一个包含角色名称，另一个不包含，则包含角色名称的排在前面
        if (aHasCharName && !bHasCharName) return -1
        if (!aHasCharName && bHasCharName) return 1

        // 否则保持默认顺序
        return 0
    })
})

const selectedBuffs = computed(() => {
    const query = searchKeyword.value.trim()
    return props.buffOptions.filter(buff => selectedBuffKeys.value.has(buffSelectionKey(buff.value)) && matchBuffOptionQuery(buff, query))
})

/**
 * 收益键：特效 BUFF 按挂载点区分（金/紫品质的特效可能同名，仅 id 不同）。
 * @param buff 候选 BUFF
 * @param minus 是否为移除口径
 * @returns 收益表键
 */
function getIncomeKey(buff: BuffOption, minus: boolean) {
    const owner = buff.value.pid === undefined ? "" : `${buff.value.pt}:${buff.value.pid}`
    return `${minus ? "minus" : "add"}:${owner}:${buff.label}:${buff.lv}:${buff.coverage ?? 1}`
}

function getIncome(buff: BuffOption, minus: boolean) {
    return incomeMap.value[getIncomeKey(buff, minus)] ?? 0
}

/**
 * 已选 BUFF 的展示实例：取已选列表里同名同挂载点（pt/pid）的实例（可能带溯源字段覆盖）。
 * 有 worker 求值值表时按表覆盖（主线程零求值）；否则回退 `prepareBuff` 现算。
 * @param buff 候选 BUFF（buffOptions）
 * @returns 展示用BUFF实例
 */
function getSelectedDisplayBuff(buff: BuffOption) {
    return resolveSelectedDisplayBuff(buff.label, buff.value, props.selectedBuffs, props.charBuild, props.buffValues)
}

/**
 * 候选 BUFF 的展示实例：有 worker 求值值表时按表覆盖（动态表达式键为构筑求值结果）；
 * 无表时回退 `prepareBuff`（静态 BUFF 在其内部短路，不再重算上下文）。
 * @param buff BUFF实例
 * @returns 展示用BUFF实例
 */
function getDisplayBuff(buff: LeveledBuff) {
    const evaluated = props.buffValues?.[displayBuffKey(buff.名称, buff.pt, buff.pid)]
    if (evaluated) return applyEvaluatedBuffValues(buff.clone(), evaluated)
    return props.charBuild?.prepareBuff(buff) || buff
}

/** 展示实例在列表生成时解析一次：避免模板每次渲染逐格调用 prepareBuff / 克隆 */
const selectedBuffItems = computed<BuffDisplayOption[]>(() =>
    selectedBuffs.value.map(buff => ({
        ...buff,
        display: getSelectedDisplayBuff(buff),
        income: getIncome(buff, true),
    }))
)

const sortedBuffItems = computed<BuffDisplayOption[]>(() =>
    sortedBuffs.value.map(buff => ({
        ...buff,
        display: getDisplayBuff(buff.value),
        income: getIncome(buff, false),
    }))
)

/**
 * 将 Vue proxy 与类实例快照转为 worker 可克隆的普通 JSON 数据。
 * @param value 原始数据
 * @returns 普通数据
 */
function cloneForWorker<T>(value: T): T {
    return JSON.parse(JSON.stringify(value)) as T
}

/**
 * 刷新当前可见 BUFF 的收益。
 */
function refreshIncomes() {
    if (!props.charBuild) {
        incomeMap.value = {}
        return
    }
    const visibleBuffs = [
        ...selectedBuffs.value.map(buff => ({ ...buff, minus: true })),
        ...sortedBuffs.value.map(buff => ({ ...buff, minus: false })),
    ]
    const id = ++workerRequestId
    requestBuildIncomes(
        cloneForWorker({
            build: createWorkerSnapshot(props.charBuild),
            buffs: visibleBuffs.map(buff => ({
                key: getIncomeKey(buff, buff.minus),
                data: buff.value._originalBuffData,
                level: buff.value.等级,
                minus: buff.minus,
                coverage: buff.coverage,
                // 特效 BUFF 的挂载点（MOD / 武器）不在原始数据里，需单独带给 worker
                pid: buff.value.pid,
                pt: buff.value.pt,
            })),
        })
    )
        .then(result => {
            if (id !== workerRequestId) return
            incomeMap.value = result
        })
        .catch(error => console.error("BUFF收益worker计算失败", error))
}

watch(
    () => [props.charBuild, selectedBuffs.value, sortedBuffs.value],
    () => refreshIncomes(),
    { immediate: true, deep: true }
)

/**
 * 取导致该 BUFF 失效的已装备 MOD 名称（数据 `禁用` 命中）。
 * @param buff 目标 BUFF
 * @returns MOD 名称；未被禁用时为 undefined
 */
function getDisabledBy(buff: LeveledBuff) {
    return props.charBuild?.findBuffDisablingMod(buff)?.名称
}

</script>
<template>
    <div class="space-y-3">
        <div class="flex flex-wrap items-center gap-2">
            <input
                v-model="searchKeyword"
                type="search"
                class="min-w-48 flex-1 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                :placeholder="t('buff-editor.search_placeholder')"
            />
            <button type="button" class="btn btn-sm btn-square" :title="t('buff-editor.copy_buff')" @click="copySelectedBuffs">
                <Icon icon="ri:file-copy-line" class="size-4" />
            </button>
            <button type="button" class="btn btn-sm btn-square" :title="t('buff-editor.paste_buff')" @click="pasteBuffs">
                <Icon icon="ri:clipboard-line" class="size-4" />
            </button>
        </div>
        <ScrollArea class="h-80" @wheel.stop>
            <transition-group name="list" tag="div" class="grid auto-rows-fr grid-cols-[repeat(auto-fill,minmax(220px,1fr))] gap-2.5">
                <BuffCell
                    v-for="buff in selectedBuffItems"
                    :key="buffSelectionKey(buff.value)"
                    :title="buff.label"
                    :buff="buff.display"
                    :lv="buff.lv"
                    :source-lv="buff.sourceLv"
                    :description="buff.description"
                    selected
                    :income="buff.income"
                    :coverage="buff.coverage"
                    :disabled="!!getDisabledBy(buff.value)"
                    :disabled-by="getDisabledBy(buff.value)"
                    :condition-label="buff.condition?.label"
                    :condition-checked="buff.condition?.checked"
                    @set-buff-lv="setBuffLv"
                    @set-buff-coverage="setBuffCoverage"
                    @set-buff-condition="(target, checked) => emit('setBuffCondition', target, checked)"
                    @click="toggleBuff(buff.value)"
                />
                <BuffCell
                    v-for="buff in sortedBuffItems"
                    :key="buffSelectionKey(buff.value)"
                    :title="buff.label"
                    :buff="buff.display"
                    :lv="buff.lv"
                    :source-lv="buff.sourceLv"
                    :description="buff.description"
                    :income="buff.income"
                    @set-buff-lv="setBuffLv"
                    @click="toggleBuff(buff.value)"
                />
            </transition-group>
        </ScrollArea>
    </div>
</template>
