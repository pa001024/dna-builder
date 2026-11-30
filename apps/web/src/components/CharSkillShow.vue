<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { computed, ref, watchEffect } from "vue"
import type { LeveledChar } from "@/data"
import { CHAR_SKILL_LEVEL_MAX, CHAR_SKILL_LEVEL_MIN } from "@/data/charSettings"
import { LeveledSkill } from "@/data/leveled/LeveledSkill"
import { clampCharSkillLevelView } from "@/utils/skill-level-ui"

const { t } = useTranslation()

const detailTab = ref("溯源")
const selectedSkill = ref<LeveledSkill | null>(null)
/** 技能行为（skill.行为）的展开状态，按技能名记录，切换技能时独立保留 */
const expandedBehavior = ref<Record<string, boolean>>({})
const selectedSkillLevel = defineModel<number>({
    default: CHAR_SKILL_LEVEL_MAX,
})
const props = withDefaults(
    defineProps<{
        char: LeveledChar
        /** 界面可调上限：详情页默认数据层 30，构筑页宿主传 SKILL_LEVEL_UI_MAX */
        max?: number
    }>(),
    { max: CHAR_SKILL_LEVEL_MAX }
)
const skillLevelMax = computed(() => clampCharSkillLevelView(props.max))
const skillLevel = computed({
    get: () => clampCharSkillLevelView(selectedSkillLevel.value, skillLevelMax.value),
    set: value => {
        selectedSkillLevel.value = clampCharSkillLevelView(value, skillLevelMax.value)
    },
})

watchEffect(() => {
    let skill = props.char.技能.find(s => s.名称 === detailTab.value)
    if (!skill) {
        detailTab.value = props.char.技能[0].名称
        skill = props.char.技能[0]
    }
    selectedSkill.value = skill.clone(skillLevel.value)
})
</script>
<template>
    <section class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
        <!-- 章节头：标题 + 技能等级滑杆 -->
        <SectionHeader no-animate compact kicker="SKILLS" :title="t('技能')">
            <template #trailing>
                <div class="flex items-center gap-2">
                    <span class="font-mono text-[0.6875rem] tabular-nums text-base-content/50">Lv.{{ skillLevel }}</span>
                    <input
                        v-model.number="skillLevel"
                        type="range"
                        class="range range-primary range-xs w-40 max-w-40"
                        :min="CHAR_SKILL_LEVEL_MIN"
                        :max="skillLevelMax"
                        step="1"
                    />
                </div>
            </template>
        </SectionHeader>

        <!-- 技能切换方章 -->
        <div class="mt-2 flex flex-wrap gap-1.5">
            <button
                v-for="skill in char.技能"
                :key="skill.名称"
                type="button"
                class="cursor-pointer whitespace-nowrap rounded-xs border px-2.5 py-1 text-xs transition-colors duration-150 active:scale-[0.97]"
                :class="
                    detailTab === skill.名称
                        ? 'border-primary bg-primary font-semibold text-primary-content'
                        : 'border-base-content/20 text-base-content/60 hover:border-primary/60 hover:text-primary'
                "
                @click="detailTab = skill.名称"
            >
                {{ t(skill.名称) }}
            </button>
        </div>

        <div v-if="selectedSkill" class="mt-3 text-sm">
            <!-- 技能图标 + 类型 + CD -->
            <div class="flex items-center gap-2.5">
                <div
                    alt="技能图标"
                    class="size-8 shrink-0 rounded-xs bg-base-content"
                    :style="{ mask: `url(${selectedSkill.url}) no-repeat center/contain` }"
                />
                <span class="font-medium">{{ t(selectedSkill.类型) }}</span>
                <span
                    v-if="selectedSkill.skillData.cd"
                    class="rounded-xs bg-primary/10 px-1.5 py-0.5 font-mono text-[0.625rem] tabular-nums text-primary"
                >
                    CD: {{ selectedSkill.skillData.cd }}s
                </span>
                <button
                    class="ml-auto mr-2 cursor-pointer whitespace-nowrap rounded-xs border px-2.5 py-1 text-xs transition-colors duration-150 active:scale-[0.97] border-base-content/20 text-base-content/60 hover:border-primary/60 hover:text-primary"
                    @click="expandedBehavior[selectedSkill.safeName] = !expandedBehavior[selectedSkill.safeName]"
                >
                    EX
                </button>
            </div>

            <!-- 技能描述 -->
            <p class="mt-2.5 leading-relaxed text-base-content/85">{{ t(selectedSkill.描述 || "") }}</p>

            <!-- 技能行为（可展开显示 skill.行为 字段） -->
            <div v-if="selectedSkill?.skillData.行为 && expandedBehavior[selectedSkill.safeName]" class="mt-2.5">
                <button
                    type="button"
                    class="flex flex-col w-full cursor-pointer gap-1.5 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5 text-xs font-medium text-base-content/70 transition-colors duration-150 hover:border-primary/40 hover:text-primary active:scale-[0.99]"
                    :aria-expanded="Boolean(expandedBehavior[selectedSkill.safeName])"
                    @click="expandedBehavior[selectedSkill.safeName] = !expandedBehavior[selectedSkill.safeName]"
                >
                    <div class="flex gap-1.5 items-center">
                        <span
                            class="flex-none text-base-content/50 transition-transform duration-200"
                            :class="{ 'rotate-180': expandedBehavior[selectedSkill.safeName] }"
                        >
                            <Icon icon="ri:arrow-down-s-line" class="size-3.5" />
                        </span>
                        <span>{{ t("行为") }}</span>
                    </div>
                    <div v-if="expandedBehavior[selectedSkill.safeName]" class="mt-1.5 text-left space-y-1">
                        <div
                            class="whitespace-pre-wrap text-base-content/70"
                            v-for="(line, i) in selectedSkill.skillData.行为.split(';')"
                            :key="i"
                        >
                            {{ t(line) }}
                        </div>
                    </div>
                </button>
            </div>

            <!-- 术语解释 -->
            <div v-if="selectedSkill.术语解释" class="mt-3 space-y-2">
                <div
                    v-for="(value, key) in selectedSkill.术语解释"
                    :key="key"
                    class="rounded-xs border border-base-content/10 bg-base-content/3 p-2.5"
                >
                    <div class="text-xs font-medium text-primary">{{ t(key) }}</div>
                    <div class="mt-1 text-xs leading-relaxed text-base-content/70">{{ t(value) }}</div>
                </div>
            </div>

            <SkillFields :skill="selectedSkill" />

            <!-- 子技能区域 -->
            <div v-if="selectedSkill.skillData.子技能 && selectedSkill.skillData.子技能.length > 0" class="mt-4">
                <div class="mb-2 text-[0.6875rem] font-semibold uppercase tracking-[0.2em] text-base-content/45">{{ t("子技能") }}</div>
                <div class="grid grid-cols-1 gap-2 md:grid-cols-2">
                    <div
                        v-for="(subSkill, subIndex) in selectedSkill.skillData.子技能"
                        :key="subIndex"
                        class="rounded-xs border border-base-content/10 bg-base-content/3 p-2.5"
                    >
                        <div class="flex items-center gap-2">
                            <div
                                alt="子技能图标"
                                class="size-6 shrink-0 rounded-xs bg-base-content"
                                :style="{ mask: `url(${LeveledSkill.url(subSkill.icon)}) no-repeat center/contain` }"
                            />
                            <div class="truncate text-sm font-medium">
                                {{ subSkill.名称 ? t(subSkill.名称) : "" }} ({{ t(subSkill.类型) }})
                            </div>
                            <span
                                v-if="subSkill.cd"
                                class="ml-auto shrink-0 rounded-xs bg-primary/10 px-1.5 py-0.5 font-mono text-[0.625rem] tabular-nums text-primary"
                            >
                                CD: {{ subSkill.cd }}s
                            </span>
                        </div>
                        <div
                            v-if="subSkill.实体 && subSkill.实体.length > 0"
                            class="mt-2 grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-2"
                        >
                            <SkillCreatureCards :creatures="subSkill.实体" :titlePrefix="`${subSkill.名称 ? t(subSkill.名称) : ''}->`" />
                        </div>
                    </div>
                </div>
            </div>

            <div v-if="selectedSkill.skillData.实体 && selectedSkill.skillData.实体.length > 0" class="mt-3">
                <div class="mb-2 text-[0.6875rem] font-semibold uppercase tracking-[0.2em] text-base-content/45">{{ t("skill-creature.entity") }}</div>
                <div class="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-2">
                    <SkillCreatureCards :creatures="selectedSkill.skillData.实体" />
                </div>
            </div>
        </div>
    </section>
</template>
