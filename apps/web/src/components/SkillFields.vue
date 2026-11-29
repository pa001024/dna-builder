<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { computed, onBeforeUnmount, onMounted, ref } from "vue"
import { useExprDrag } from "@/composables/useExprDrag"
import type { CharAttr, CharBuild, LeveledSkill, LeveledSkillField, SkillField } from "@/data"
import { formatSkillProp } from "@/util"
import { resolveSkillFieldNamespace } from "@/utils/expr-field"
import { copyExprField } from "@/utils/expr-field-copy"

const { t } = useTranslation()

// 组件属性
const props = defineProps<{
    skill: LeveledSkill | null | undefined
    selectedIdentifiers?: string[]
    charBuild?: CharBuild
    attributes?: CharAttr
}>()

// 表达式字段拖拽 / 放置：技能字段行抓起后可放入表达式或自定义变量
const { startExprDrag } = useExprDrag()

// 计算技能字段列表
const skillFields = computed(() => {
    if (!props.skill) return []
    if (!props.charBuild) return props.skill.getFieldsWithAttr()
    return props.skill.getFieldsWithAttr(
        props.skill?.召唤物 ? props.charBuild.calculateWeaponAttributes(props.charBuild.meleeWeapon) : props.attributes,
        props.charBuild.getConditionalBuffPropsList()
    )
})

// 判断字段是否在目标函数中被使用
const isIdentifierUsed = (fieldName: string) => {
    if (!props.selectedIdentifiers) return false
    return props.selectedIdentifiers.includes(fieldName)
}

const skillFieldExtraKeys = ["标签", "削韧", "Boss削韧", "延迟", "卡肉", "取消", "连段"] as const

/**
 * 额外字段名的界面键覆盖表。
 *
 * 额外字段名多数是游戏数据原词，能直接命中译文表（削韧、延迟、卡肉、取消、连段…）；
 * 但「标签」「Boss削韧」是前端自造的展示名，没有对应数据词条，属于界面文案，
 * 落在 skill-fields.* 子集里，这里做一次映射。
 */
const SKILL_FIELD_LABEL_KEYS: Record<string, string> = {
    标签: "skill-fields.tags",
    Boss削韧: "skill-fields.bossStagger",
}

/**
 * 标签词的界面键覆盖表。
 *
 * 标签值是游戏数据里的裸词（如「远程/武器/普攻」），逐个词过翻译后拼回；
 * 绝大多数词能直接命中译文表（普攻、战技、终结技、召唤物…），
 * 只有「近战/远程/武器」必须改写：它们在译文表里是武器类别名
 * （Melee Weapons / Ranged Weapons / Weapons），与标签语境的单数含义同形不同义，
 * 统一映射到 skill-tag.* 界面键。
 */
const SKILL_TAG_KEYS: Record<string, string> = {
    近战: "skill-tag.melee",
    远程: "skill-tag.ranged",
    武器: "skill-tag.weapon",
}

interface SkillFieldExtraItem {
    key: (typeof skillFieldExtraKeys)[number]
    value: number | string
}

const expandedFieldKeys = ref<Record<string, boolean>>({})
const shouldUseTouchToExpand = ref(false)
let touchMediaQuery: MediaQueryList | null = null

/**
 * 兼容 number / number[] 的字段取值
 * @param value 原始字段值
 * @returns 当前展示值
 */
function pickFieldValue(value?: number | number[]) {
    if (value === undefined) return undefined
    return Array.isArray(value) ? value[0] : value
}

/**
 * 生成技能字段的稳定展开键。
 * @param field 技能字段。
 * @param index 字段索引。
 * @returns 当前字段对应的展开状态键。
 */
function getFieldExpandKey(field: SkillField, index: number) {
    return `${field.名称}-${index}`
}

/**
 * 获取技能字段的额外信息（标签/削韧/Boss削韧/延迟/卡肉/取消/连段）
 * @param field 技能字段
 * @returns 可展示的额外字段列表
 */
function getSkillFieldExtraItems(field: SkillField): SkillFieldExtraItem[] {
    return skillFieldExtraKeys
        .map((key): SkillFieldExtraItem | undefined => {
            // 标签为字符串数组，需单独处理
            if (key === "标签") {
                const tags = field.tag
                if (!tags || tags.length === 0) return undefined
                return { key, value: tags.join("/") }
            }
            const value = pickFieldValue(field[key])
            return value === undefined ? undefined : { key, value }
        })
        .filter((item): item is SkillFieldExtraItem => item !== undefined)
}
/**
 * 格式化技能字段额外信息
 * @param item 额外字段项
 * @returns 格式化字符串
 */
function formatSkillFieldExtra(item: SkillFieldExtraItem) {
    // 「标签」的值是游戏数据里的裸词串（如「远程/武器/普攻」），逐个词过翻译后再拼回；
    // 其余额外字段的值都是数值（秒数或普通数值），直接格式化。
    if (item.key === "标签" && typeof item.value === "string") {
        return item.value
            .split("/")
            .map(tag => {
                const word = tag.trim()
                return t(SKILL_TAG_KEYS[word] ?? word)
            })
            .join("/")
    }
    if (typeof item.value === "string") return `${item.value}`
    if (["延迟", "卡肉", "取消", "连段"].includes(item.key)) return `${+item.value.toFixed(4)}${t("skill-fields.seconds")}`
    return `${+item.value.toFixed(2)}`
}

/**
 * 判断当前字段是否存在可展开的附加信息。
 * @param field 技能字段。
 * @returns 是否展示额外展开区域。
 */
function hasExpandableContent(field: SkillField) {
    return Boolean(field.影响 || getSkillFieldExtraItems(field).length)
}

/**
 * 判断技能字段是否处于展开状态。
 * @param field 技能字段。
 * @param index 字段索引。
 * @returns 当前字段是否展开。
 */
function isFieldExpanded(field: SkillField, index: number) {
    return Boolean(expandedFieldKeys.value[getFieldExpandKey(field, index)])
}

/**
 * 根据当前终端能力同步移动端触摸展开模式。
 * 无 hover 能力或存在触控点时，使用 touchstart 展开。
 */
function syncTouchExpandMode() {
    if (typeof window === "undefined") return
    const hasTouchPoints = navigator.maxTouchPoints > 0
    shouldUseTouchToExpand.value = Boolean(touchMediaQuery?.matches || hasTouchPoints)
}

/**
 * 指针按下时抓起技能字段：鼠标可拖到表达式 / 自定义变量输入框放置，触控为「点击抓起 → 点击放置」。
 * @param field 技能字段。
 * @param event 指针按下事件。
 */
function startFieldDrag(field: LeveledSkillField, event: PointerEvent) {
    if (!props.skill) return
    startExprDrag({ expr: skillFieldExpression(field), label: t(field.名称) }, event)
}

/**
 * 技能字段对应的表达式字段文本（如 残光::伤害）。
 * 双击复制与拖拽放置共用，保证两种写法拿到同一片段。
 * 协战面板必须用技能名命名空间（主控通过 teamResolver 解析到协战构筑）；
 * 主控面板沿用 e/q/p 别名，其余技能使用表达式标识符。
 * @param field 技能字段。
 * @returns 表达式字段文本。
 */
function skillFieldExpression(field: LeveledSkillField): string {
    if (!props.skill) return ""
    const isAssist = !!props.charBuild && props.charBuild.teamRole !== "main"
    const namespace = isAssist
        ? props.skill.exprName
        : resolveSkillFieldNamespace(props.charBuild, field.名称) || props.skill.exprName
    return `${namespace}::${field.exprName}`
}

/**
 * 双击技能字段行：把该字段的表达式复制到剪贴板。
 * @param field 技能字段。
 */
function handleFieldDblClick(field: LeveledSkillField) {
    void copyExprField(skillFieldExpression(field))
}

/**
 * 处理字段触摸开始事件。
 * 移动端触摸时展开/收起附加信息。
 * @param field 技能字段。
 * @param index 字段索引。
 */
function handleFieldTouchStart(field: SkillField, index: number) {
    if (!shouldUseTouchToExpand.value || !hasExpandableContent(field)) return

    const fieldKey = getFieldExpandKey(field, index)
    expandedFieldKeys.value[fieldKey] = !expandedFieldKeys.value[fieldKey]
}

onMounted(() => {
    if (typeof window === "undefined") return

    touchMediaQuery = window.matchMedia("(hover: none), (pointer: coarse)")
    syncTouchExpandMode()
    touchMediaQuery.addEventListener("change", syncTouchExpandMode)
})

onBeforeUnmount(() => {
    touchMediaQuery?.removeEventListener("change", syncTouchExpandMode)
})
</script>

<template>
    <div v-if="skill && skillFields.length > 0" class="text-sm mt-2">
        <FullTooltip v-for="(field, index) in skillFields" :key="index" side="top">
            <template #tooltip>
                <div class="text-xs text-base-content/70">{{ t("char-build.drag_field_hint") }}</div>
            </template>
            <div
                class="flex flex-col group cursor-grab active:cursor-grabbing select-none rounded-xs border-b border-base-content/6 px-2 py-1.5 transition-colors duration-150 hover:bg-base-content/5"
                :class="{
                    'border-transparent bg-primary/10 outline outline-primary/60': isIdentifierUsed(field.名称),
                }"
                @pointerdown="startFieldDrag(field, $event)"
                @dblclick="handleFieldDblClick(field)"
                @touchstart="handleFieldTouchStart(field, index)"
            >
                <div class="flex justify-between items-center gap-4">
                    <div>{{ t(field.名称) }}</div>
                    <div class="shrink-0 font-orbitron text-[0.8125em] font-semibold text-primary">
                        {{ formatSkillProp(field.名称, field) }}
                    </div>
                </div>
                <div
                    v-if="field.影响"
                    class="justify-between items-center gap-4 flex overflow-hidden transition-all duration-300"
                    :class="
                        isFieldExpanded(field, index) ? 'opacity-80 max-h-32' : 'opacity-0 max-h-0 group-hover:opacity-80 group-hover:max-h-32'
                    "
                >
                    <div>{{ t("属性影响") }}</div>
                    <div class="ml-auto font-medium">
                        {{
                            field.影响
                                .split(",")
                                .map(item => t(item))
                                .join(",")
                        }}
                    </div>
                </div>
                <div
                    v-if="getSkillFieldExtraItems(field).length"
                    class="justify-between items-center gap-4 flex overflow-hidden transition-all duration-300 text-xs"
                    :class="
                        isFieldExpanded(field, index) ? 'opacity-80 max-h-32' : 'opacity-0 max-h-0 group-hover:opacity-80 group-hover:max-h-32'
                    "
                >
                    <span>{{ t("额外字段") }}</span>
                    <span class="ml-auto font-medium">
                        {{
                            getSkillFieldExtraItems(field)
                                .map(item => `${t(SKILL_FIELD_LABEL_KEYS[item.key] ?? item.key)}: ${formatSkillFieldExtra(item)}`)
                                .join(" | ")
                        }}
                    </span>
                </div>
            </div>
        </FullTooltip>
    </div>
</template>
