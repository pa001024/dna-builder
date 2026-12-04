<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { computed, ref, watch } from "vue"
import BuildAttrPanel from "@/components/char-build/BuildAttrPanel.vue"
import BuildCharPicker from "@/components/char-build/BuildCharPicker.vue"
import { useCharSettings } from "@/composables/useCharSettings"
import { useGameText } from "@/composables/useGameText"
import { type CharAttr, type CharBuild, type CharSkillLevels, charMap, type LeveledSkill, type TranscendSideLoadout } from "@/data"
import type { AssistSide } from "@/data/teamResolver"
import type { BuffSourceSideNames } from "@/utils/buff-source-badge"

/**
 * 角色面板（主控角色卡 与 协战角色卡共用）：
 * - 主控（无 `loadout`）：读写 `useCharSettings` 存档，等级滑条即时写回；
 * - 协战（传 `loadout`）：读写走 `update` patch（不碰老存档），等级滑条先草稿后提交（避免按帧重建协战构筑），
 *   头部带导入 / 换角色按钮，未选角色时为空槽占位。
 * 属性行由 `BuildAttrPanel` 适配 `AttrRows` 渲染，技能页签由 `SkillChooser` 承担。
 */

const props = defineProps<{
    charBuild?: CharBuild | null
    attributes?: CharAttr
    /** 协战存档：传入即协战模式（读写走 update patch），不传为主控模式（读写 useCharSettings） */
    loadout?: TranscendSideLoadout
    /** 协战位：传入即协战模式（根元素 data-assist-side） */
    side?: AssistSide
    /** 角色技能：缺省按 charBuild.charSkills，协战在构筑未就绪时由宿主补 fallback */
    charSkills?: LeveledSkill[]
    /** 和鸣增益：协战面板显式传入；主控默认读存档 */
    resonanceGain?: number
    /** 各构筑位角色名：属性面板标注非本构筑位来源 */
    sourceNames?: BuffSourceSideNames
    /** 角色选择器排除的主控 / 另一协战 id（仅协战用） */
    excludeIds?: number[]
}>()

const emit = defineEmits<{
    /** 协战写入：loadout 补丁 */
    (event: "update", patch: Partial<TranscendSideLoadout>): void
    /** 协战换角色 */
    (event: "select-char", charId: number): void
    /** 协战导入 */
    (event: "import"): void
}>()

const { t } = useTranslation()
const { gt } = useGameText()

/** 协战模式：读写走 loadout patch；主控读写 useCharSettings（仅主控路径求值，避免读错协战存档） */
const isAssist = computed(() => props.loadout !== undefined)
const charIdRef = computed(() => (isAssist.value ? 0 : props.charBuild?.char?.id || 0))
const mainSettings = useCharSettings(charIdRef)

/** 主控模式的存档读写适配：协战模式恒 null（模板 / 计算只读对应分支） */
const mainStore = computed(() => (isAssist.value ? null : mainSettings.value))

/** 面板是否持有角色：主控恒有（charBuild），协战按 loadout.charId */
const hasChar = computed(() => (isAssist.value ? (props.loadout?.charId ?? 0) > 0 : !!props.charBuild))

/** 头部角色名：游戏文本（gt）翻译，未选中时回落面板标题 */
const charName = computed(() => {
    if (props.charBuild) return gt(props.charBuild.char.名称)
    const char = isAssist.value ? charMap.get(props.loadout?.charId ?? 0) : undefined
    return char ? gt(char.名称) : t("char-build.title")
})

/** 技能页签数据：显式传入优先，缺省按构筑自身技能 */
const skills = computed(() => props.charSkills ?? props.charBuild?.charSkills ?? [])

/** 技能等级三元组：协战读 loadout，主控读存档 */
const levels = computed(() => (isAssist.value ? props.loadout?.charSkillLevel : mainStore.value?.charSkillLevel) as CharSkillLevels | undefined)

/** 当前已选中技能名：协战读 loadout，主控读存档 */
const selectedSkillName = computed(() => (isAssist.value ? props.loadout?.baseName : mainStore.value?.baseName) ?? "")

/** BuildAttrPanel 的回响增益：协战显式传入，主控读存档 */
const effectiveResonanceGain = computed(() => props.resonanceGain ?? mainStore.value?.resonanceGain ?? 0)

/** 等级读取：协战读 loadout，主控读存档 */
const currentLevel = computed(() => (isAssist.value ? props.loadout?.charLevel : mainStore.value?.charLevel) ?? 1)

/** 等级草稿：协战拖动只更新草稿与显示，松手（change）才写回（避免按帧重建协战构筑）；主控即时写存档无需草稿 */
const draftLevel = ref<number | null>(null)
watch(currentLevel, () => {
    draftLevel.value = null
})

/** 等级滑条输入：协战只记草稿，主控即时写回存档 */
function onLevelInput(value: string): void {
    const level = Math.max(1, Math.min(80, Math.round(Number(value) || 1)))
    if (isAssist.value) {
        draftLevel.value = level
        return
    }
    if (mainStore.value) mainStore.value.charLevel = level
}

/** 滑条松手：把协战草稿提交为一次设置写入 */
function commitLevel(): void {
    if (!isAssist.value || draftLevel.value === null) return
    emit("update", { charLevel: draftLevel.value })
    draftLevel.value = null
}

/** 词条折叠状态（默认展开） */
const attrExpend = ref(true)
const pickerOpen = ref(false)

/**
 * 点击技能页签提交选中：协战走 patch，主控写存档。
 * @param skillName 技能名
 */
function selectSkill(skillName: string): void {
    if (isAssist.value) {
        emit("update", { baseName: skillName })
        return
    }
    if (mainStore.value) mainStore.value.baseName = skillName
}

/**
 * 等级滑条提交：替换三元组。
 * @param newLevels 新等级三元组
 */
function updateLevels(newLevels: CharSkillLevels): void {
    if (isAssist.value) {
        emit("update", { charSkillLevel: newLevels })
        return
    }
    if (mainStore.value) mainStore.value.charSkillLevel = newLevels
}
</script>

<template>
    <div :data-assist-side="side" class="rounded-xs border border-base-content/10 bg-base-100/70 p-3 shadow-sm backdrop-blur-sm space-y-3">
        <template v-if="hasChar">
            <SectionHeader :title="charName" no-animate compact>
                <template #trailing>
                    <div class="flex items-center gap-2">
                        <span class="shrink-0 font-orbitron text-sm font-semibold text-primary tabular-nums">Lv. {{ draftLevel ?? currentLevel }}</span>
                        <template v-if="isAssist">
                            <button type="button" class="btn btn-ghost btn-xs btn-square" :title="t('char-build.assist_import')" data-assist-import @click="emit('import')">
                                <Icon icon="ri:download-2-line" class="size-4" />
                            </button>
                            <button type="button" class="btn btn-ghost btn-xs btn-square" :title="t('char-build.select_character')" data-assist-change-char @click="pickerOpen = true">
                                <Icon icon="ri:exchange-line" class="size-4" />
                            </button>
                        </template>
                    </div>
                </template>
            </SectionHeader>
            <div class="flex items-center gap-3 px-1">
                <span class="w-10 shrink-0 font-mono text-[0.625rem] tracking-[0.2em] text-base-content/40 uppercase">LV</span>
                <input
                    :value="draftLevel ?? currentLevel"
                    type="range"
                    class="range range-primary range-xs flex-1"
                    min="1"
                    max="80"
                    step="1"
                    @input="onLevelInput(($event.target as HTMLInputElement).value)"
                    @change="commitLevel"
                />
            </div>
            <!-- 词条：collapse-content 自带 overflow: clip，会裁掉高亮行的 outline/阴影；用 overflow-clip-margin 外扩裁剪边界（负 margin 会让透明盒压住上方滑条与下方箭头的点击区） -->
            <div class="collapse" :class="{ 'collapse-open': attrExpend }">
                <div class="collapse-content p-0 [overflow-clip-margin:12px]">
                    <BuildAttrPanel
                        v-if="charBuild && attributes"
                        :attributes="attributes"
                        :char-build="charBuild"
                        :resonance-gain="effectiveResonanceGain"
                        :source-names="sourceNames"
                    />
                    <p v-else class="py-4 text-center text-[0.6875rem] text-base-content/40">
                        {{ t("char-build.weapon_slot_empty_desc") }}
                    </p>
                </div>
            </div>
            <button
                type="button"
                class="flex w-full cursor-pointer items-center justify-center gap-1 rounded-xs border border-dashed border-base-content/15 py-1 text-[0.6875rem] text-base-content/50 transition-colors duration-150 hover:border-primary/40 hover:text-primary"
                :aria-expanded="attrExpend"
                @click="attrExpend = !attrExpend"
            >
                {{ attrExpend ? t("view.collapse") : t("view.expand") }}
                <Icon icon="ri:arrow-down-s-line" class="size-4 transition-transform duration-200" :class="{ 'rotate-180': attrExpend }" />
            </button>
            <!-- 技能选择 -->
            <SkillChooser
                :skills="skills"
                :selected-skill-name="selectedSkillName"
                :levels="levels"
                :char-build="charBuild"
                :attributes="attributes"
                @select="selectSkill"
                @update:levels="updateLevels"
            />
        </template>
        <div v-else class="flex flex-col items-center gap-2 rounded-xs border border-dashed border-base-content/25 p-4" data-assist-empty>
            <p class="text-xs text-base-content/50">{{ t("char-build.select_character") }}</p>
            <button type="button" class="btn btn-sm" data-assist-select-char @click="pickerOpen = true">
                {{ t("char-build.select_character") }}
            </button>
        </div>

        <BuildCharPicker
            v-if="isAssist"
            v-model:open="pickerOpen"
            :selected-id="loadout?.charId ?? 0"
            :exclude-ids="excludeIds"
            allow-empty
            title-key="char-build.select_character"
            @select="emit('select-char', $event)"
        />
    </div>
</template>
