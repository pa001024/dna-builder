<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { computed, defineAsyncComponent, ref, watch } from "vue"
import type { AttrRowModel } from "@/components/char-build/attr-row-types"
import BuildAttrPanel from "@/components/char-build/BuildAttrPanel.vue"
import { useAttrI18n } from "@/composables/useAttrI18n"
import { useCharSettings } from "@/composables/useCharSettings"
import { useGameText } from "@/composables/useGameText"
import { type CharAttr, type CharBuild, LeveledWeapon, type TranscendSideLoadout } from "@/data"
import type { BuffSourceSideNames } from "@/utils/buff-source-badge"
import { resolveSingleWeaponSelection } from "@/utils/transcend-build"
import { buildWeaponAttrRowModels } from "@/utils/weapon-attr-rows"

/**
 * 武器面板（主控近战 / 远程 / 同律 与 协战单槽共用）：
 * - 主控（无 `loadout`）：读写 `useCharSettings` 存档，换装走宿主的共享武器选择弹窗；
 * - 协战（传 `loadout`）：读写走 `update` patch（不碰老存档），自带武器选择弹窗与卸下按钮。
 * 属性词条行统一交给 `buildWeaponAttrRowModels` 产出结构化模型、由 `AttrRows` 渲染；
 * 技能页签（攻击类型）统一交给 `SkillChooser`。
 */

const props = defineProps<{
    charBuild?: CharBuild | null
    wkey: "melee" | "ranged" | "skill"
    attributes?: CharAttr
    /** 协战存档：传入即协战模式（读写走 update patch），不传为主控模式（读写 useCharSettings） */
    loadout?: TranscendSideLoadout
    /** 协战单槽：近战 / 远程二选一，槽位按已装备武器类型落位，切换时清空另一槽 */
    single?: boolean
    /** 和鸣增益（0-3）：协战面板显式传入；主控默认读存档 */
    resonanceGain?: number
    /** 各构筑位角色名：属性面板标注非本构筑位来源（仅协战用） */
    sourceNames?: BuffSourceSideNames
}>()

const emit = defineEmits<{
    /** 主控换装：交给宿主共享武器选择弹窗 */
    (event: "openWeaponSelect"): void
    /** 协战写入：loadout 补丁 */
    (event: "update", patch: Partial<TranscendSideLoadout>): void
}>()

const { t } = useTranslation()
const { gt } = useGameText()
const { getAttrName, getAttrDesc } = useAttrI18n()

/** 协战模式：读写走 loadout patch；主控读写 useCharSettings（仅主控路径求值，避免读错协战存档） */
const isAssist = computed(() => props.loadout !== undefined)
const charIdRef = computed(() => (isAssist.value ? 0 : props.charBuild?.char?.id || 0))
const mainSettings = useCharSettings(charIdRef)

/** 主控模式的存档读写适配：协战模式恒 null（模板 / 计算只读对应分支） */
const mainStore = computed(() => (isAssist.value ? null : mainSettings.value))

// 主控的精炼 / 等级写入键（协战走 patch；同律面板等级即角色等级、无精炼，不会取到这两键）
const mainRefineKey = computed<"meleeWeaponRefine" | "rangedWeaponRefine">(() => (props.wkey === "ranged" ? "rangedWeaponRefine" : "meleeWeaponRefine"))
const mainLevelKey = computed<"meleeWeaponLevel" | "rangedWeaponLevel">(() => (props.wkey === "ranged" ? "rangedWeaponLevel" : "meleeWeaponLevel"))

/** 当前展示的槽位：协战单槽按已装备武器类型落位，其余由 wkey 决定 */
const effectiveWkey = computed<"melee" | "ranged" | "skill">(() => {
    if (!props.single || !props.loadout) return props.wkey
    return props.loadout.rangedWeapon > 0 && props.loadout.meleeWeapon <= 0 ? "ranged" : "melee"
})

/** 面板武器实例：继承型同律按被继承武器结算（与 calculateWeaponAttributes 同口径） */
const weapon = computed(() => {
    if (!props.charBuild) return null
    if (props.wkey === "skill") {
        const skillWeapon = props.charBuild.skillWeapon
        return skillWeapon?.inherit ? props.charBuild[`${skillWeapon.inherit}Weapon`] : skillWeapon
    }
    return props.charBuild[`${effectiveWkey.value}Weapon`] ?? null
})

/** 槽位状态（id / 等级 / 精炼）：主控读存档，协战读 loadout */
const slot = computed(() => {
    if (props.loadout) {
        const isMelee = effectiveWkey.value === "melee"
        return {
            id: isMelee ? props.loadout.meleeWeapon : props.loadout.rangedWeapon,
            level: isMelee ? props.loadout.meleeWeaponLevel : props.loadout.rangedWeaponLevel,
            refine: isMelee ? props.loadout.meleeWeaponRefine : props.loadout.rangedWeaponRefine,
            levelKey: (isMelee ? "meleeWeaponLevel" : "rangedWeaponLevel") as "meleeWeaponLevel" | "rangedWeaponLevel",
            refineKey: (isMelee ? "meleeWeaponRefine" : "rangedWeaponRefine") as "meleeWeaponRefine" | "rangedWeaponRefine",
        }
    }
    return {
        id: weapon.value?.id ?? 0,
        level: props.wkey === "skill" ? (mainStore.value?.charLevel ?? 1) : (mainStore.value?.[mainLevelKey.value] ?? 1),
        refine: props.wkey === "skill" ? 0 : (mainStore.value?.[mainRefineKey.value] ?? 0),
        levelKey: null,
        refineKey: null,
    }
})

/** 当前面板是否为 inherit 型同律武器的攻击面板（攻击行带元素前缀与转换说明） */
const isInheritedAttack = computed(() => props.wkey === "skill" && !!props.charBuild?.skillWeapon?.inherit && props.charBuild.skillWeapon?.atk === "all")

/** 熔炉武器不显示精炼选择 */
const isForgeWeapon = computed(() => Boolean((weapon.value?._originalWeaponData as Record<string, unknown> | undefined)?.熔炉))

/** 头部问号提示的武器卡片数据源：同律武器类型与 WeaponTooltip 不兼容，仅普通武器展示 */
const tooltipWeapon = computed(() => (weapon.value instanceof LeveledWeapon ? weapon.value : null))

/** 结算武器实例：面板属性按槽位武器计算（同律继承的换算在 calculateWeaponAttributes 内部处理） */
const panelWeapon = computed(() => {
    if (!props.charBuild) return null
    return props.wkey === "skill" ? props.charBuild.skillWeapon : (props.charBuild[`${effectiveWkey.value}Weapon`] ?? null)
})

/** 武器面板属性（真实计算值） */
const weaponAttrs = computed(() => (props.charBuild && panelWeapon.value && slot.value.id > 0 ? (props.charBuild.calculateWeaponAttributes(panelWeapon.value).weapon ?? null) : null))

/** 当前武器槽的技能页签（攻击类型） */
const weaponSkills = computed(() => {
    if (!props.charBuild) return []
    return effectiveWkey.value === "ranged" ? props.charBuild.rangedWeaponSkills : effectiveWkey.value === "melee" ? props.charBuild.meleeWeaponSkills : props.charBuild.skillWeaponSkills
})

/** 武器词条行：结构化模型，行渲染与 tooltip 由 AttrRows 承担 */
const weaponAttrRows = computed<AttrRowModel[]>(() => {
    if (!props.charBuild || !weapon.value || !weaponAttrs.value) return []
    return buildWeaponAttrRowModels({
        charBuild: props.charBuild,
        baseWeapon: weapon.value,
        weaponAttrs: weaponAttrs.value,
        scope: weapon.value.类型,
        wkey: props.wkey,
        attackPrefix: isInheritedAttack.value ? `${props.charBuild.char.属性}属性` : (props.charBuild[`${props.wkey}Weapon`]?.伤害类型 ?? ""),
        attackNote: isInheritedAttack.value ? t("char-build.weapon_attack_converted_from", { dmg: gt(weapon.value.伤害类型) }) : undefined,
        isSkillWeaponPanel: props.wkey === "skill" && !props.charBuild.skillWeapon?.inherit,
        gt,
        t,
        getAttrName,
        getAttrDesc,
    })
})

/** 当前已选中技能名：主控读存档，协战读 loadout */
const selectedSkillName = computed(() => (props.loadout ? props.loadout.baseName : (mainStore.value?.baseName ?? "")))

/** BuildAttrPanel 的回响增益：协战显式传入，主控读存档 */
const effectiveResonanceGain = computed(() => props.resonanceGain ?? mainStore.value?.resonanceGain ?? 0)

/** 头部名称：未装备（协战空槽）时显示槽位占位文案 */
const weaponName = computed(() => {
    if (weapon.value && slot.value.id > 0) return gt(weapon.value.名称)
    const tab = effectiveWkey.value === "ranged" ? "远程" : "近战"
    return `${gt(tab)} · ${t("char-build.weapon_slot_not_equipped")}`
})

// —— 换装 ——

const WeaponListView = defineAsyncComponent(() => import("@/components/WeaponListView.vue"))
const weaponPickerOpen = ref(false)
const pendingMelee = ref(0)
const pendingRanged = ref(0)
/** 协战单槽：弹窗内最后一次改动的槽位（决定「应用」写入哪一个） */
const lastChangedSlot = ref<"" | "melee" | "ranged">("")

function openWeaponPicker(): void {
    if (!props.loadout) {
        emit("openWeaponSelect")
        if (model.value !== undefined) model.value = true
        return
    }
    pendingMelee.value = props.loadout.meleeWeapon
    pendingRanged.value = props.loadout.rangedWeapon
    lastChangedSlot.value = ""
    weaponPickerOpen.value = true
}

/**
 * 协战武器弹窗回传：只记录本次草稿，点击「应用」时才写回设置。
 * @param melee 近战武器 id
 * @param ranged 远程武器 id
 */
function onWeaponChange(melee: number, ranged: number): void {
    if (props.single) {
        if (melee !== pendingMelee.value) lastChangedSlot.value = "melee"
        else if (ranged !== pendingRanged.value) lastChangedSlot.value = "ranged"
    }
    pendingMelee.value = melee
    pendingRanged.value = ranged
}

/** 应用协战武器选择并关闭弹窗 */
function applyWeaponSelection(): void {
    if (props.single) {
        emit("update", resolveSingleWeaponSelection(lastChangedSlot.value, pendingMelee.value, pendingRanged.value))
    } else {
        emit("update", { meleeWeapon: pendingMelee.value, rangedWeapon: pendingRanged.value })
    }
    weaponPickerOpen.value = false
}

/** 卸下当前槽位武器（仅协战展示该按钮） */
function unequipWeapon(): void {
    if (props.single) {
        emit("update", { meleeWeapon: 0, rangedWeapon: 0 })
        return
    }
    emit("update", effectiveWkey.value === "melee" ? { meleeWeapon: 0 } : { rangedWeapon: 0 })
}

// —— 等级滑条：协战单槽先草稿后提交（避免按帧重建协战构筑），主控即时写存档 ——

/** 协战等级草稿：拖动只更新草稿与显示，松手（change）才写回 */
const levelDraft = ref<number | null>(null)
watch(
    () => [slot.value.id, slot.value.level],
    () => {
        levelDraft.value = null
    }
)

/**
 * 武器等级滑条输入：协战模式只记草稿，主控即时写回存档。
 * @param value 滑条原始值
 */
function onLevelInput(value: string): void {
    const level = Math.max(1, Math.min(80, Math.round(Number(value) || 1)))
    if (props.loadout) {
        levelDraft.value = level
        return
    }
    if (!mainStore.value) return
    if (props.wkey === "skill") mainStore.value.charLevel = level
    else mainStore.value[mainLevelKey.value] = level
}

/** 滑条松手：把协战草稿提交为一次设置写入 */
function commitLevel(): void {
    if (!props.loadout || levelDraft.value === null || !slot.value.levelKey) return
    emit("update", { [slot.value.levelKey]: levelDraft.value } as Partial<TranscendSideLoadout>)
    levelDraft.value = null
}

/**
 * 精炼写回：主控写存档，协战走 patch。
 * @param refine 精炼等级
 */
function updateRefine(refine: number): void {
    if (props.loadout && slot.value.refineKey) {
        emit("update", { [slot.value.refineKey]: refine } as Partial<TranscendSideLoadout>)
        return
    }
    if (mainStore.value && props.wkey !== "skill") mainStore.value[mainRefineKey.value] = refine
}

/**
 * 点击页签提交选中：主控写存档，协战走 patch（hover 预览由 SkillChooser 内部处理）。
 * @param skillName 技能名
 */
function selectSkill(skillName: string): void {
    if (props.loadout) {
        emit("update", { baseName: skillName })
        return
    }
    if (mainStore.value) mainStore.value.baseName = skillName
}

const model = defineModel<boolean>("modelShow")
</script>
<template>
    <!-- 武器（主控空槽由宿主渲染占位卡，协战面板保持挂载走空槽头部） -->
    <div
        v-if="isAssist || (charBuild && weapon && weaponAttrs)"
        class="rounded-xs border border-base-content/10 bg-base-100/70 backdrop-blur-sm shadow-sm p-3 space-y-3"
        data-transcend-panel="weapon"
        :data-weapon-key="effectiveWkey"
    >
        <SectionHeader no-animate compact>
            <template #title>
                <div class="flex min-w-0 flex-col gap-1" data-tour="weapon-select">
                    <div
                        class="flex cursor-pointer items-center gap-1.5 text-lg font-semibold text-base-content"
                        :title="isAssist ? t('char-build.equip_weapon', { slot: t(effectiveWkey === 'ranged' ? '远程' : '近战') }) : undefined"
                        @click="openWeaponPicker"
                    >
                        <span class="truncate">{{ weaponName }}</span>
                        <FullTooltip v-if="tooltipWeapon" side="bottom">
                            <template #tooltip>
                                <div class="-mx-3.75 -my-2.5">
                                    <WeaponTooltip :weapon="tooltipWeapon" bare />
                                </div>
                            </template>
                            <button type="button" class="inline-flex shrink-0 text-base-content/50 hover:text-primary" @click.stop>
                                <Icon icon="ri:question-line" class="h-4 w-4" />
                            </button>
                        </FullTooltip>
                        <Icon icon="ri:exchange-line" class="h-4 w-4 shrink-0 text-primary" />
                    </div>
                    <Select
                        v-if="slot.id > 0 && wkey !== 'skill' && !isForgeWeapon"
                        :model-value="slot.refine"
                        hidebtn
                        class="text-sm text-primary"
                        @update:model-value="updateRefine"
                    >
                        <SelectItem v-for="i in [0, 1, 2, 3, 4, 5]" :key="i" :value="i">{{ t(isAssist ? "char-build.refine" : "精炼") + i }}</SelectItem>
                    </Select>
                </div>
            </template>
            <template #trailing>
                <div v-if="slot.id > 0" class="flex items-center gap-2">
                    <span class="shrink-0 font-orbitron text-sm font-semibold text-primary tabular-nums">Lv. {{ levelDraft ?? slot.level }}</span>
                    <button v-if="isAssist" type="button" class="btn btn-ghost btn-xs btn-square" :title="t('transcend-build.unequip')" @click="unequipWeapon">
                        <Icon icon="ri:delete-bin-line" class="size-4" />
                    </button>
                </div>
            </template>
        </SectionHeader>
        <div v-if="slot.id > 0" class="flex items-center gap-2 p-1 text-sm">
            <div class="flex-1">
                <input
                    :value="levelDraft ?? slot.level"
                    type="range"
                    class="range range-primary range-xs w-full"
                    min="1"
                    max="80"
                    step="1"
                    @input="onLevelInput(($event.target as HTMLInputElement).value)"
                    @change="commitLevel"
                />
            </div>
        </div>
        <!-- 词条（BuildAttrPanel 攻击行 + 武器词条行，行间距由 AttrRows 内部统一） -->
        <div v-if="slot.id > 0 && weaponAttrs && charBuild" class="space-y-px">
            <BuildAttrPanel
                :attributes="attributes!"
                :char-build="charBuild"
                :resonance-gain="effectiveResonanceGain"
                :source-names="sourceNames"
                :include-keys="wkey === 'skill' ? ['攻击', '技能威力'] : ['攻击']"
            />
            <AttrRows :rows="weaponAttrRows" />
        </div>
        <!-- 技能选择 -->
        <template v-if="slot.id > 0">
            <SkillChooser
                :skills="weaponSkills"
                :selected-skill-name="selectedSkillName"
                :char-build="charBuild"
                :attributes="attributes"
                @select="selectSkill"
            />
        </template>

        <!-- 协战武器选择弹窗（主控走宿主共享弹窗） -->
        <Teleport v-if="isAssist" to="body">
            <dialog class="modal" :class="{ 'modal-open': weaponPickerOpen }" data-transcend-weapon-picker>
                <div class="modal-box flex h-11/12 w-11/12 max-w-6xl flex-col bg-base-300 p-0">
                    <div class="min-w-0 flex-1">
                        <WeaponListView
                            v-if="weaponPickerOpen"
                            :char-build="charBuild ?? undefined"
                            :default-tab="effectiveWkey === 'ranged' ? '远程' : '近战'"
                            :melee="loadout?.meleeWeapon ?? 0"
                            :ranged="loadout?.rangedWeapon ?? 0"
                            @change="onWeaponChange"
                        />
                    </div>
                    <div class="modal-action shrink-0 px-4 pb-3">
                        <button type="button" class="btn btn-primary" @click="applyWeaponSelection">{{ t("transcend-build.craft_apply") }}</button>
                        <button type="button" class="btn" @click="weaponPickerOpen = false">{{ t("transcend-build.craft_cancel") }}</button>
                    </div>
                </div>
                <div class="modal-backdrop" @click="weaponPickerOpen = false" />
            </dialog>
        </Teleport>
    </div>
</template>
