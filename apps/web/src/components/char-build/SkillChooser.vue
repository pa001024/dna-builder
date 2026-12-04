<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { computed, ref, watch } from "vue"
import { CHAR_SKILL_LEVEL_MIN, type CharAttr, type CharBuild, type CharSkillLevels, type LeveledSkill } from "@/data"
import { SKILL_LEVEL_UI_MAX } from "@/utils/skill-level-ui"

const { t } = useTranslation()

/**
 * 技能选择区公共实现：SkillTabs 页签行 + （可选）等级滑条 + SkillFields 字段渲染。
 *
 * hover 未选中页签只切换下方展示对象（含滑条只读跟随预览档位），不写存档、不触发重算；
 * 点击页签经 `select` 事件交给宿主提交（宿主决定写 charSettings 还是 loadout patch）。
 * 传入 `levels` 三元组时展示等级滑条（角色技能）；武器攻击类型不传则无滑条。
 */

const props = defineProps<{
    /** 页签技能列表（角色技能 / 武器攻击类型） */
    skills: LeveledSkill[]
    /** 已选中技能名（宿主存档值） */
    selectedSkillName: string
    /** 等级三元组 `[E, Q, 被动]`：传入即显示等级滑条 */
    levels?: readonly number[]
    /** 构筑实例：字段渲染与表达式高亮用 */
    charBuild?: CharBuild | null
    /** 面板属性（SkillFields 用） */
    attributes?: CharAttr
}>()

const emit = defineEmits<{
    /** 点击页签提交选中 */
    (event: "select", skillName: string): void
    /** 等级滑条提交新三元组 */
    (event: "update:levels", levels: CharSkillLevels): void
}>()

/** hover 预览的技能名：仅切换展示对象，不落存档、不触发重算 */
const previewSkillName = ref<string | null>(null)

/** 展示技能名：hover 预览优先 */
const displaySkillName = computed(() => previewSkillName.value ?? props.selectedSkillName)

/** 展示技能（SkillFields 渲染对象：预览态只读借用实例，未选中时为空） */
const displaySkill = computed(() => props.skills.find(skill => skill.名称 === displaySkillName.value) ?? null)

/** 展示技能在等级三元组中的下标：0→E，1→Q，2 及之后→被动；未命中为 -1（滑条隐藏） */
const displayLevelIndex = computed(() => {
    const index = props.skills.findIndex(skill => skill.名称 === displaySkillName.value)
    if (index === -1) return -1
    if (index === 1) return 1
    if (index >= 2) return 2
    return 0
})

/** 预览态：hover 期间滑条只读（写入仍只会落到已选中技能的档位） */
const previewing = computed(() => previewSkillName.value !== null && previewSkillName.value !== props.selectedSkillName)

/** 展示技能的等级：读取跟随展示对象（预览时滑条只读），写入固定落在已选中技能的档位 */
const currentSkillLevel = computed({
    get: () => {
        if (!props.levels || displayLevelIndex.value === -1) return 10
        return props.levels[displayLevelIndex.value as 0 | 1 | 2] ?? 10
    },
    set: value => {
        if (!props.levels || previewing.value) return
        const baseIndex = props.skills.findIndex(skill => skill.名称 === props.selectedSkillName)
        if (baseIndex === -1) return
        const writeIndex = baseIndex === 1 ? 1 : baseIndex >= 2 ? 2 : 0
        const next = [props.levels[0] ?? 10, props.levels[1] ?? 10, props.levels[2] ?? 10] as CharSkillLevels
        next[writeIndex] = Math.max(CHAR_SKILL_LEVEL_MIN, Math.min(SKILL_LEVEL_UI_MAX, Math.round(value)))
        emit("update:levels", next)
    },
})

/** 滑条草稿：拖动时只更新本地值，松手（change）才写回，避免每帧重算与写存档 */
const draftLevel = ref(currentSkillLevel.value)
watch(currentSkillLevel, value => {
    if (value !== draftLevel.value) draftLevel.value = value
})

/** 松手写回当前技能等级 */
function commitLevel(): void {
    currentSkillLevel.value = draftLevel.value
}

/**
 * 点击页签提交选中：转发宿主并收掉预览态。
 * @param skillName 技能名
 */
function selectSkill(skillName: string): void {
    previewSkillName.value = null
    emit("select", skillName)
}
</script>

<template>
    <div class="space-y-3">
        <SkillTabs :skills="skills" :selected-skill-name="selectedSkillName" @select="selectSkill" @preview="previewSkillName = $event" />
        <div v-if="levels && displayLevelIndex !== -1" class="flex items-center gap-3 px-1 text-sm">
            <span class="w-10 shrink-0 font-mono text-[0.625rem] uppercase tracking-[0.2em] text-base-content/40">SKILL</span>
            <input
                v-model.number="draftLevel"
                type="range"
                class="range range-primary range-xs flex-1"
                :class="{ 'opacity-50': previewing }"
                :min="CHAR_SKILL_LEVEL_MIN"
                :max="SKILL_LEVEL_UI_MAX"
                step="1"
                :disabled="previewing"
                @change="commitLevel"
            />
            <span class="min-w-12 shrink-0 text-right font-orbitron text-[0.8125rem] font-semibold whitespace-nowrap text-primary">Lv. {{ draftLevel }}</span>
        </div>
        <SkillFields
            v-if="displaySkill"
            :skill="displaySkill"
            :selected-identifiers="charBuild?.getIdentifierNames(charBuild.targetFunction) ?? []"
            :char-build="charBuild ?? undefined"
            :attributes="attributes"
        />
        <div v-else class="flex items-center justify-center text-sm opacity-60"><slot name="empty">{{ t("char-build.select_skill_weapon") }}</slot></div>
    </div>
</template>
