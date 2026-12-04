<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import type { LeveledSkill } from "@/data"

/**
 * 技能页签行：点击提交选中（宿主写入 baseName 触发重算）；
 * hover 未选中页签时经 `preview` 事件给出临时预览名——只换下方字段展示，不落存档、不触发重算。
 */

const { t } = useTranslation()

// 组件属性
const props = defineProps<{
    skills: LeveledSkill[]
    selectedSkillName: string
}>()

// 组件事件
const emit = defineEmits<{
    select: [skillName: string]
    /** hover 预览：进入未选中页签发出技能名，离开 / 悬停在已选中页签时归 null */
    preview: [skillName: string | null]
}>()

// 判断技能是否选中
const isSelected = (skillName: string) => skillName === props.selectedSkillName

/**
 * hover 预览：悬停已选中页签时无预览（内容本来就是它）。
 * @param skillName 页签技能名
 */
function onEnter(skillName: string): void {
    emit("preview", isSelected(skillName) ? null : skillName)
}

/**
 * 点击提交：确认选中并收掉预览。
 * @param skillName 页签技能名
 */
function onSelect(skillName: string): void {
    emit("select", skillName)
    emit("preview", null)
}
</script>

<template>
    <div class="flex min-w-0 flex-1 items-center gap-1" data-tour="skill-select" @pointerleave="emit('preview', null)">
        <button
            v-for="(skill, index) in skills"
            :key="index"
            type="button"
            class="flex-1 btn btn-xs"
            :class="{ 'btn-primary': isSelected(skill.名称) }"
            @pointerenter="onEnter(skill.名称)"
            @click="onSelect(skill.名称)"
        >
            {{ t(skill.名称) }}
        </button>
    </div>
</template>
