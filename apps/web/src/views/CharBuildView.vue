<script setup lang="ts">
import { type ITourStep, VTour } from "@globalhive/vuejs-tour"
import { useLocalStorage, useMediaQuery } from "@vueuse/core"
import { DNARoleCharsBean, DNARoleShowBean, DNAWeaponBean } from "dna-api"
import { useTranslation } from "i18next-vue"
import { cloneDeep, groupBy } from "lodash-es"
import { computed, defineAsyncComponent, nextTick, onBeforeUnmount, onMounted, reactive, ref, watch } from "vue"
import { useRoute } from "vue-router"
import { buildQuery, createBuildMutation } from "@/api/graphql"
import BuildTabRows, { type BuildTabRowItem } from "@/components/BuildTabRows.vue"
import type { BuildTabCard } from "@/components/BuildTabTooltip.vue"
import CharCalamityWeaponShow from "@/components/CharCalamityWeaponShow.vue"
import BuildAttrPanel from "@/components/char-build/BuildAttrPanel.vue"
import type { TargetSideState } from "@/components/char-build/BuildTargetPanel.vue"
import CharAssistPanel from "@/components/char-build/CharAssistPanel.vue"
import CharAssistWeaponPanel from "@/components/char-build/CharAssistWeaponPanel.vue"
import CharExtraMasteryPanel from "@/components/char-build/CharExtraMasteryPanel.vue"
import FloatingTargetCard, { type TargetDock } from "@/components/char-build/FloatingTargetCard.vue"
import { requestBuildIncomes, requestBuildTraceIncomes, warmIncomeWorker } from "@/composables/useBuildIncomeWorker"
import { useCharRemote } from "@/composables/useCharRemote"
import {
    addModVariant,
    CharSettings,
    createDefaultCharSettings,
    getModVariantAura,
    getModVariantCount,
    getModVariantSlots,
    MOD_SLOT_COUNTS,
    MOD_SLOT_TYPES,
    type ModSlot,
    type ModSlotType,
    normalizeCharSettings,
    removeLastModVariant,
    type SignatureWeapon,
    serializeCharSettings,
    setModVariantAura,
    useCharSettings,
} from "@/composables/useCharSettings"
import { useExprDrag } from "@/composables/useExprDrag"
import { useGameText } from "@/composables/useGameText"
import {
    addTranscendGearVariant,
    buffData,
    buffMap,
    buildCarriedBuffSides,
    buildTranscendTeamSides,
    CHAR_SKILL_LEVEL_MIN,
    CharBuild,
    CharBuildTimeline,
    charData,
    charMap,
    dedupeBuffs,
    formatModName,
    getTeamTargetLabel,
    getTranscendSideGearGroup,
    isEmptyAssistSettings,
    LeveledBuff,
    LeveledBuffHelper,
    LeveledChar,
    LeveledCharHelper,
    LeveledModHelper,
    LeveledSkillWeapon,
    LeveledWeapon,
    LeveledWeaponHelper,
    type ModTypeKey,
    modData,
    monsterMap,
    normalizeTeamCharId,
    removeTranscendGearVariant,
    serializeCharSettingsForShare,
    switchTranscendGearVariant,
    syncActiveGearVariant,
    type TranscendGearGroup,
    type TranscendSideLoadout,
    type TranscendSlotGroup,
    weaponData,
    weaponMap,
} from "@/data"
import { createBuffSelectContext, isAutoProvidedBuff, isBuffSelectable } from "@/data/buffFilter"
import {
    createBuffLevelResolver,
    createBuffOrSkip,
    resolveSideEffectiveSkillLevels,
    resolveTranscendEffectsForSettings,
} from "@/data/CharBuildHelper"
import { createWorkerSnapshot } from "@/data/CharBuildSnapshot"
import { charExtraExcelWeapon } from "@/data/d/charext.data"
import { MaxMonsterLevelLimit } from "@/data/d/const.data"
import { getModBuffLvFromSetting, getWBuffLvFromSetting } from "@/data/effectLv"
import {
    collectPetBuffs,
    collectTraitBuffs,
    getEffectivePetLevel,
    getPetBaseCd,
    getPetTraitByLevel,
    getTraitPetLevelBonus,
    isPetRelatedBuffName,
    normalizeTraitSlots,
    resolvePetCoverage,
    TRAIT_SLOT_COUNT,
    type TraitSlot,
} from "@/data/petTrait"
import { isSkillLevelAttrKey } from "@/data/skillLevels"
import type { AssistSide } from "@/data/teamResolver"
import {
    applyTraceBuffOverrides,
    buildTraceRootCards,
    isHiddenLegacyTraceBuff,
    isTeamLegacyTraceBuff,
    resolveTraceOffRoots,
    setTraceRootActive,
    setTraceStackCoverage,
    setTraceStackLevel,
} from "@/data/traceEffects"
import { readWeaponIdsRaw } from "@/data/transcend"
import { env } from "@/env"
import { waitForInitialLoad } from "@/i18n"
import { useInvStore } from "@/store/inv"
import { useSettingStore } from "@/store/setting"
import { useTimeline } from "@/store/timeline"
import { useTourStore } from "@/store/tour"
import { useUIStore } from "@/store/ui"
import { copyText, formatBigNumber, formatDamage, pasteText, roundBuffValue } from "@/util"
import { fetchOnlineBuildSettings, materializeAssistFromRaw, pendingAssistLink } from "@/utils/assist-materialize"
import type { BuffSourceSideNames } from "@/utils/buff-source-badge"
import {
    convertTopSettingsToAssist,
    createAssistPanelBuild,
    getAssistCharSkills,
    getAssistFacade,
    mapAssistPatch,
    resetAssistForChar,
} from "@/utils/char-assist"
import { applyCharTargetPatch, type CharTeamSnapshot, computeCharTeamSnapshot } from "@/utils/char-team"
import { dataPackBootstrapLoading, dataPackHydrationKey, isDataAvailable } from "@/utils/data-pack/data-pack-bridge"
import { inlineActionsToTimeline } from "@/utils/inlineActionsToTimeline"
import { isModAllowedInSlot, type ModLimitContext } from "@/utils/mod-equip"
import { SKILL_LEVEL_UI_MAX } from "@/utils/skill-level-ui"
import { getTranscendSideLabelKey, getUnlockAllTalentLevels, toggleAllTalentLevels } from "@/utils/transcend-build"
import type { TranscendGearGroupsPatch } from "@/utils/transcend-gear/auto-gear"
import { collectGearDynamicValues, gearGroupHasDynamicAffixes, mergeGearDynamicValues } from "@/utils/transcend-gear/dynamic-values"
import {
    collectDerivedBuffEntries,
    createDerivedBuffSourceResolver,
    createTranscendEditorSettings,
    createTranscendGainContext,
    getDerivedBuffRenderKey,
    mergeSharedCharSettings,
    resolveMainTranscendInjection,
} from "@/utils/transcend-gear/gain-context"
import { setSideGearGroup } from "@/utils/transcend-gear/settings"
import { getBuffDisplayName } from "@/utils/transcendence-display"
import { collectGearEffectConditions } from "@/utils/transcendence-gear"

// 首屏外组件异步化：弹窗类与次级章节（07-11）内容不进首屏 chunk。
// DOBBuildShow（模板 ref 调方法）、简洁视图与 01-04 章节组件保持同步引入。
const loadAutoBuild = () => import("@/components/AutoBuild.vue")
const loadWeaponListView = () => import("@/components/WeaponListView.vue")
const loadMonsterListView = () => import("@/components/MonsterListView.vue")
const loadAIChatDialog = () => import("@/components/AIChatDialog.vue")
const loadCharActionEditor = () => import("@/components/CharActionEditor.vue")
const loadCharAssistImportDialog = () => import("@/components/char-build/CharAssistImportDialog.vue")
const loadEquipmentPreview = () => import("@/components/EquipmentPreview.vue")
const loadCommentSection = () => import("@/components/CommentSection.vue")
const loadTranscendGearSection = () => import("@/components/transcend-build/TranscendGearSection.vue")
const loadTranscendTalentEditor = () => import("@/components/transcend-build/TranscendTalentEditor.vue")
const loadTranscendAffixIncomeSection = () => import("@/components/transcend-build/TranscendAffixIncomeSection.vue")
const AutoBuild = defineAsyncComponent(loadAutoBuild)
// 显式绑定（模板 ref 需要组件实例类型）：运行时仍走同一异步分包
const DOBBuildShow = defineAsyncComponent(() => import("@/components/DOBBuildShow.vue"))
const WeaponListView = defineAsyncComponent(loadWeaponListView)
const MonsterListView = defineAsyncComponent(loadMonsterListView)
const AIChatDialog = defineAsyncComponent(loadAIChatDialog)
const CharActionEditor = defineAsyncComponent(loadCharActionEditor)
const CharAssistImportDialog = defineAsyncComponent(loadCharAssistImportDialog)
const EquipmentPreview = defineAsyncComponent(loadEquipmentPreview)
const CommentSection = defineAsyncComponent(loadCommentSection)
// 升华两个 section 默认关闭且是重组件（库存 / 做装链）：只在 toggle 打开后才加载 chunk
const TranscendGearSection = defineAsyncComponent(loadTranscendGearSection)
const TranscendTalentEditor = defineAsyncComponent(loadTranscendTalentEditor)
// 词缀收益排行同样只在升华开启后加载（批量 worker 求值链）
const TranscendAffixIncomeSection = defineAsyncComponent(loadTranscendAffixIncomeSection)

//#region 角色
const inv = useInvStore()
const setting = useSettingStore()
const ui = useUIStore()
const route = useRoute()
const tourStore = useTourStore()
const { t, i18next } = useTranslation()
const { gt } = useGameText()
const dataPackTick = computed(() => dataPackHydrationKey.value)
const isCharBuildReady = computed(() => {
    dataPackTick.value
    // 用「数据可用」而非「水合过」做判断：DD2 形态（DISABLE_REWRITE=1）跳过水合直读源码数据，
    // 此时同样有数据，绝不能落到占位对象上。
    return isDataAvailable() && !!charMap.get(+route.params.charId)
})

/**
 * 创建数据包未就绪时使用的空构筑占位对象。
 * @returns 空构筑对象
 */
function createEmptyCharBuild() {
    return {
        char: {
            id: 0,
            名称: selectedChar.value || "",
            属性: "",
            技能: [],
            加成: {},
            精通: [],
            url: "",
        },
        meleeWeapon: { url: "", _originalWeaponData: { icon: "" }, isEmpty: true },
        rangedWeapon: { url: "", _originalWeaponData: { icon: "" }, isEmpty: true },
        skillWeapon: undefined,
        skillWeaponSkills: [],
        selectedSkillType: "角色",
        selectedSkill: undefined,
        skills: [],
        charSkills: [],
        targetFunction: "",
        isWeaponForgeEffective: () => true,
        validateAST: () => "",
        validateCustomVariable: () => "",
        calculateAttributes: () => ({}),
        calculate: () => 0,
        getIdentifierNames: () => [],
    } as unknown as CharBuild
}

// 路由
const selectedChar = computed(() => {
    dataPackTick.value
    return charMap.get(+route.params.charId)?.名称 || ""
})
const selectedCharId = computed(() => +route.params.charId)

/**
 * 解析角色专武（签名武器）信息。
 * @param charId 角色 id
 * @returns 专武 id 与所在槽位类型（近战/远程）；角色无专武或数据缺失时返回 null
 */
function getSignatureWeapon(charId: number): SignatureWeapon | null {
    const char = charMap.get(charId)
    if (!char?.专武) return null
    const weapon = weaponData.find(item => item.id === char.专武)
    if (!weapon) return null
    const type = weapon.类型[0]
    if (type !== "近战" && type !== "远程") return null
    return { id: char.专武, type }
}

const charSettings = useCharSettings(selectedCharId, getSignatureWeapon)
const charRemoteId = useCharRemote(selectedCharId)
const charProjectKey = computed(() => `project.${selectedCharId.value}`)
const charProject = useLocalStorage(charProjectKey, {
    selected: "",
    projects: [] as { name: string; charSettings: typeof charSettings.value }[],
})

// 获取实际数据
const charOptions = computed(() => {
    dataPackTick.value
    return charData.map(char => ({
        value: char.名称,
        label: char.名称,
        elm: char.属性,
        icon: LeveledChar.url(char.icon),
    }))
})
const modOptions = computed(() => {
    dataPackTick.value
    return modData
        .map(mod => ({
            value: mod.id,
            label: mod.名称,
            quality: mod.品质,
            type: mod.类型,
            limit: mod.属性 || mod.限定,
            ser: mod.系列,
            count: Math.min(inv.getModCount(mod.id, mod.品质), mod.系列 !== "契约者" ? 8 : 1),
            // 特效等级按 MODS 区当前上下文口径（主控 / 协战各自的全局背包或本地配置）
            bufflv: contextModBuffLv(mod.id),
            lv: inv.getModLv(mod.id, mod.品质),
        }))
        .filter(mod => mod.count)
})

/**
 * 游戏内魔之楔面板的线性返回顺序。
 * 参考 GameStyleModView 的布局，按构筑页槽位记录对应的接口索引。
 */
const GAME_STYLE_MOD_SLOT_ORDER = [0, 2, 3, 1, 6, 4, 7, 5, 8] as const

/**
 * 将游戏接口返回的魔之楔列表重排为构筑页槽位顺序。
 * @param modes 游戏接口返回的模块数组
 * @returns 按构筑页槽位重排后的数组
 */
function reorderGameStyleModes<T>(modes: T[]): (T | null)[] {
    return GAME_STYLE_MOD_SLOT_ORDER.map(index => modes[index] ?? null)
}
/** 主控有效技能等级（基础 + 升华词条）：等级来源 BUFF 的只读等级 */
const mainSkillLevels = computed(() => resolveSideEffectiveSkillLevels(charSettings.value, "main", selectedCharId.value))
/** 等级来源 BUFF 的等级解析（表达式引用队友技能时取来源侧等级） */
const resolveBuffLevel = computed(() => createBuffLevelResolver(charSettings.value, "main", selectedCharId.value, mainSkillLevels.value))

const _buffOptions = reactive(
    buffData.map(buff => ({
        buff,
        value: LeveledBuffHelper.fromData(buff, buff.mx || 1),
        label: buff.名称,
        limit: buff.条件?.角色,
        description: buff.描述,
    }))
)
const buffOptions = computed(() => {
    dataPackTick.value
    const ctx = createBuffSelectContext({
        charElm: charBuild.value.char.属性,
        mainIds: [selectedCharId.value, charBuild.value.meleeWeapon?.id, charBuild.value.rangedWeapon?.id].filter(
            (id): id is number => typeof id === "number" && id > 0
        ),
        phantomIds: [
            charMap.get(charSettings.value.team1)?.id,
            charMap.get(charSettings.value.team2)?.id,
            charSettings.value.team1Weapon,
            charSettings.value.team2Weapon,
        ].filter((id): id is number => typeof id === "number"),
    })
    return (
        _buffOptions
            // 魔灵相关 BUFF（魔灵潜质 / 魔灵被动物 / 魔灵主动技）由魔灵面板与潜质槽位接管：
            // 从 BUFF 列表中移除，避免同一潜质或同一魔灵技能被重复叠加
            .filter(v => !isPetRelatedBuffName(v.label))
            // 已由溯源区接管 / 旧存档兼容的 `*溯` 条目从通用选择器隐藏
            .filter(v => !isHiddenLegacyTraceBuff(v.label))
            .filter(v => isBuffSelectable(v.buff, ctx))
            .map(v => {
                const b = charSettings.value.buffs.find(b => b[0] === v.label)
                const storedLv = b?.[1] ?? v.value.等级
                const coverage = b?.[2] ?? 1
                const value = createBuffOrSkip(v.label, storedLv, charSettings.value.customBuff, coverage, resolveBuffLevel.value)
                if (!value) return undefined
                return {
                    value,
                    label: v.label,
                    limit: v.limit,
                    description: v.description,
                    lv: value.等级,
                    coverage,
                    buff: v.buff,
                }
            })
            .filter((v): v is NonNullable<typeof v> => v !== undefined)
    )
})
// 近战和远程武器选项（team1/team2 助战武器，值统一为武器 id）
const meleeWeaponOptions = computed(() => {
    dataPackTick.value
    return weaponData
        .filter(weapon => weapon.类型[0] === "近战")
        .map(weapon => ({
            value: weapon.id,
            label: weapon.名称,
            type: weapon.类型[1],
            icon: LeveledWeapon.url(weapon.icon),
        }))
})
const rangedWeaponOptions = computed(() => {
    dataPackTick.value
    return weaponData
        .filter(weapon => weapon.类型[0] === "远程")
        .map(weapon => ({
            value: weapon.id,
            label: weapon.名称,
            type: weapon.类型[1],
            icon: LeveledWeapon.url(weapon.icon),
        }))
})

// 状态变量
const useGlobalEffects = () => charSettings.value.useGlobal
const effectConfig = () => charSettings.value.effectConfig || {}
const getBuffLv = (modId: number) => (useGlobalEffects() ? inv.getBuffLv(modId) : getModBuffLvFromSetting(effectConfig(), modId))
const getWBuffLv = (weaponId: number, elm: string) =>
    useGlobalEffects() ? inv.getWBuffLv(weaponId, elm) : getWBuffLvFromSetting(effectConfig(), weaponId, elm)
/**
 * 主控顶层配置当前激活变体的槽位（可直接写入）。
 * 变体 A 即 charMods 等既有字段，变体 B/C 存放在 modVariants 中；
 * 主控构筑只认这份口径，不随左栏上下文切换。
 * @param type 槽位类型
 * @returns 该类型的槽位数组
 */
function mainModSlots(type: ModSlotType) {
    return getModVariantSlots(charSettings.value, type)
}

/**
 * MODS 区当前上下文（主控 / 协战）激活变体的槽位（可直接写入）。
 * @param type 槽位类型
 * @returns 该类型的槽位数组
 */
function activeModSlots(type: ModSlotType) {
    return getModVariantSlots(modSettings.value, type)
}

/**
 * 把槽位实例化为可展示的魔之楔列表。
 * @param slots 槽位数组
 * @param buffLv 特效等级读取口径（与对应构筑构造同源）
 * @returns 与槽位等长的魔之楔列表（空槽为 null）
 */
function readMods(slots: ModSlot[], buffLv: (modId: number) => number) {
    dataPackTick.value
    return slots.map(v => (v ? LeveledModHelper.optionalFromId(v[0], v[1], buffLv(v[0])) : null))
}

/** MODS 区上下文口径的特效等级：协战位走自己的全局背包 / 本地配置 */
const contextModBuffLv = (modId: number) =>
    modSettings.value.useGlobal ? inv.getBuffLv(modId) : getModBuffLvFromSetting(modSettings.value.effectConfig, modId)

const selectedCharMods = computed(() => readMods(mainModSlots("角色"), getBuffLv))
const selectedMeleeMods = computed(() => readMods(mainModSlots("近战"), getBuffLv))
const selectedRangedMods = computed(() => readMods(mainModSlots("远程"), getBuffLv))
const selectedSkillWeaponMods = computed(() => readMods(mainModSlots("同律"), getBuffLv))
/** 当前 MODS 上下文激活的 MOD 变体索引（0/1/2 ↔ 配置 A/B/C），主控 / 协战各自一份 */
const activeModVariant = computed(() => modSettings.value.modVariantIndex)
/** 当前 MODS 上下文的 MOD 变体数量（1-3） */
const modVariantCount = computed(() => getModVariantCount(modSettings.value))
/** 当前 MODS 上下文激活变体的中枢魔之楔（光环）id：中枢随 MOD 配置一起切换 */
const activeAuraMod = computed(() => getModVariantAura(modSettings.value))
const selectedBuffs = computed(() => {
    dataPackTick.value
    const buffs = charSettings.value.buffs
        // 固定键 `*溯` 条目的持有角色在队时不再单列（该侧溯源区自动注入，与构筑计算同口径）；持有者不在队时保留借用展示
        .filter(([name]) =>
            !isTeamLegacyTraceBuff(name, [selectedCharId.value, normalizeTeamCharId(charSettings.value.team1), normalizeTeamCharId(charSettings.value.team2)])
        )
        // 武器 / 魔之楔来源的条目由装备自动派生，旧存档里的同名手动条目不再展示
        .filter(([name]) => {
            const data = buffMap.get(name)
            return !data || !isAutoProvidedBuff(data)
        })
        .map(v => createBuffOrSkip(v[0], v[1], charSettings.value.customBuff, v[2], resolveBuffLevel.value))
        .filter(b => b !== undefined)
    // 溯源规则覆盖同名手动 BUFF 的字段：列表展示值与构筑实际计算值保持一致（如 菲娜被动(团队) 45%）。
    // 与工厂同源走 `resolveTranscendEffectsForSettings`，规则判定 `skillLevel` 条件时同样带上升华增量；
    // 解析结果复用页面级共享效果集（与 charBuild 同一份，避免同一响应式周期内二次全量解析）
    return applyTraceBuffOverrides(buffs, mainTranscendEffects.value.buffOverrides)
})

const team1Options = computed(() => [
    { value: "-" as number | "-", label: "无", elm: "", icon: `/imgs/1.png` },
    ...charOptions.value
        .map(char => ({
            value: (charMap.get(char.value)?.id ?? "-") as number | "-",
            label: char.label,
            elm: char.elm,
            icon: char.icon,
        }))
        .filter(char => char.value !== selectedCharId.value && char.value !== charSettings.value.team2),
])
const team2Options = computed(() => [
    { value: "-" as number | "-", label: "无", elm: "", icon: `/imgs/1.png` },
    ...charOptions.value
        .map(char => ({
            value: (charMap.get(char.value)?.id ?? "-") as number | "-",
            label: char.label,
            elm: char.elm,
            icon: char.icon,
        }))
        .filter(char => char.value !== selectedCharId.value && char.value !== charSettings.value.team1),
])

const teamWeaponOptions = computed(() => [
    { value: "-" as number | "-", label: "无", type: "", icon: `/imgs/1.png` },
    ...meleeWeaponOptions.value,
    ...rangedWeaponOptions.value,
])
const hpPercentOptions = [1, ...Array.from({ length: 20 }, (_, i) => (i + 1) * 5)]
const resonanceGainOptions = [0, 0.5, 1, 1.5, 2, 2.5, 3]
const enemyResistanceOptions = [0, 0.5, -4]
const enemyLevelOptions = Array.from({ length: MaxMonsterLevelLimit }, (_, i) => i + 1)
const groupedTeam1Options = computed(() => groupBy(team1Options.value, "elm"))
const groupedTeam2Options = computed(() => groupBy(team2Options.value, "elm"))
const groupedTeamWeaponOptions = computed(() => groupBy(teamWeaponOptions.value, "type"))

const getInlineActions = () => {
    const raw = inlineActionsToTimeline(charSettings.value.actions, selectedChar.value)
    return CharBuildTimeline.fromRaw(raw)
}

//#region 魔灵与潜质
/** 潜质槽位对应的魔灵潜质 BUFF：与 BUFF 列表共用同一套加成汇总、收益与来源展示逻辑 */
const traitBuffs = computed(() => collectTraitBuffs(charSettings.value.traits))
/** 所选魔灵生效的被动物 / 主动技 BUFF（等级含潜质加成，主动按覆盖率缩放） */
const petBuffs = computed(() => collectPetBuffs(charSettings.value.petId, effectivePetLevel.value, effectivePetCoverage.value))
/** 魔灵生效技能等级（技能数值索引）= 突破等级 + 潜质加成（如「老道」+1） */
const effectivePetLevel = computed(() => getEffectivePetLevel(charSettings.value.petLevel, charSettings.value.traits))
/** 魔灵主动技生效覆盖率：自动按「持续时间 / 实际冷却」折算，手动用设置值 */
const effectivePetCoverage = computed(() =>
    resolvePetCoverage(
        charSettings.value.petId,
        effectivePetLevel.value,
        charSettings.value.traits,
        charSettings.value.petCoverage,
        charSettings.value.petAutoCoverage
    )
)
/** 潜质带来的魔灵技能等级加成（用于魔灵面板标注等级来源） */
const petLevelBonus = computed(() => getTraitPetLevelBonus(charSettings.value.traits))

// 创建CharBuild实例
/** 队友限定升华 BUFF 的三侧上下文：主控 id 取页面角色，协战 id / 启用位取 team1/team2 与 assistN */
const transcendTeamSides = computed(() => buildTranscendTeamSides(charSettings.value, selectedCharId.value))

/** 主控装备 / 溯源 / 升华的共享解析结果：selectedBuffs 的覆盖回写与 charBuild 的注入复用同一份（同源同参） */
const mainTranscendEffects = computed(() => {
    dataPackTick.value
    return resolveTranscendEffectsForSettings(charSettings.value, "main", {
        charId: selectedCharId.value,
        charElement: charMap.get(selectedCharId.value)?.属性,
        teamSides: transcendTeamSides.value,
        carriedSides: buildCarriedBuffSides(charSettings.value, selectedCharId.value),
    })
})

const charBuild = computed(() => {
    dataPackTick.value
    if (!isCharBuildReady.value) {
        return createEmptyCharBuild()
    }
    try {
        const char = LeveledCharHelper.fromId(selectedChar.value, charSettings.value.charLevel)
        const melee = LeveledWeaponHelper.fromId(
            charSettings.value.meleeWeapon,
            charSettings.value.meleeWeaponRefine,
            charSettings.value.meleeWeaponLevel,
            getWBuffLv(charSettings.value.meleeWeapon, char.属性)
        )
        const ranged = LeveledWeaponHelper.fromId(
            charSettings.value.rangedWeapon,
            charSettings.value.rangedWeaponRefine,
            charSettings.value.rangedWeaponLevel,
            getWBuffLv(charSettings.value.rangedWeapon, char.属性)
        )
        // 主控升华注入：总开关关闭时为空（天赋 + 主控装备）；顺序与工厂同口径。
        // 效果集复用页面级共享解析（含装备来源 / 溯源 / 升华），不再二次全量解析
        const transcendInjection = resolveMainTranscendInjection({
            transcend: charSettings.value.transcend,
            charId: selectedCharId.value,
            charElement: char.属性,
            charSkillLevel: charSettings.value.charSkillLevel,
            buffs: [...selectedBuffs.value, ...traitBuffs.value, ...petBuffs.value],
            effects: mainTranscendEffects.value,
        })
        const b = new CharBuild({
            char,
            auraMod: LeveledModHelper.fromId(getModVariantAura(charSettings.value)),
            charMods: selectedCharMods.value,
            meleeMods: selectedMeleeMods.value,
            rangedMods: selectedRangedMods.value,
            skillMods: selectedSkillWeaponMods.value,
            skillLevel: transcendInjection.skillLevel,
            // 魔灵（被动物 / 主动技）与魔灵潜质以 BUFF 形式附加在 BUFF 列表之后，共用加成汇总与来源展示
            buffs: transcendInjection.buffs,
            // 角色属性「魔灵CD」按所选魔灵主动技的原始冷却折算成秒
            petBaseCd: getPetBaseCd(charSettings.value.petId),
            melee,
            ranged,
            baseName: charSettings.value.baseName,
            imbalance: charSettings.value.imbalance,
            hpPercent: charSettings.value.hpPercent,
            resonanceGain: charSettings.value.resonanceGain,
            enemyId: charSettings.value.enemyId,
            enemyLevel: charSettings.value.enemyLevel,
            enemyResistance: charSettings.value.enemyResistance,
            targetFunction: charSettings.value.targetFunction,
            customVariables: charSettings.value.customVariables,
            timeline: charSettings.value.actions?.enable ? getInlineActions() : getTimelineByName(charSettings.value.baseName),
            teamWeapons: [charSettings.value.team1Weapon, charSettings.value.team2Weapon],
            extraMastery: char.额外精通?.includes(charSettings.value.extraMastery) ? charSettings.value.extraMastery : "",
            dotSettings: charSettings.value.dotSettings,
            // 升华词条派生的技能替换：角色技能与同律武器共用
            skillReplacements: transcendInjection.skillReplacements,
            // 收益计算把它带到 worker：wasm 直接用同一份配置复现构筑
            settings: charSettings.value,
        })
        return b
    } catch (e) {
        console.error(e)
        localStorage.removeItem(`build.${selectedCharId.value}`)
        return createEmptyCharBuild()
    }
})

/** 各构筑位角色名：属性面板把非本构筑位来源标注为角色 badge */
const sourceSideNames = computed<BuffSourceSideNames>(() => {
    const nameOf = (value: unknown) => {
        if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) return undefined
        return charMap.get(Math.round(value))?.名称
    }
    return {
        main: charBuild.value.char.名称,
        assist1: nameOf(charSettings.value.team1),
        assist2: nameOf(charSettings.value.team2),
    }
})

/** buff 栏只读派生条目（升华装备 / 天赋 / 队友来源）：不写入 settings.buffs，随构筑重建自动增删 */
const derivedBuffItems = computed(() =>
    collectDerivedBuffEntries(
        charBuild.value.buffs,
        charSettings.value.buffs.map(buff => buff[0]),
        {
            resolveSourceName: createDerivedBuffSourceResolver(charSettings.value, gt, i18next.language),
            resolveDisplayName: buff => getBuffDisplayName(buff.名称, gt, key => t(key)),
        }
    )
)

/** 传给 BuffSectionBody 的派生条目（收益为空时按 0 处理，chip 不显示收益角标） */
const derivedBuffs = computed(() =>
    derivedBuffItems.value.map(entry => ({
        ...entry,
        income: derivedBuffIncomes.value[getDerivedBuffRenderKey(entry)] ?? 0,
    }))
)

/** 派生条目收益（key = 渲染 key，名称 + 来源身份）：由 worker 在设置变化后 debounce 计算 */
const derivedBuffIncomes = ref<Record<string, number>>({})

/** 待求收益的派生条目投影（不含收益，避免收益回写再次触发 watcher） */
const derivedBuffIncomeItems = computed(() =>
    derivedBuffItems.value.map(entry => ({
        key: getDerivedBuffRenderKey(entry),
        dataName: entry.dataName,
        source: entry.source,
    }))
)

let derivedBuffIncomeTimer: ReturnType<typeof setTimeout> | undefined
let derivedBuffIncomeRequestId = 0

/**
 * 设置变化后 debounce 请求派生收益：移除口径（按名称 + 结构化来源精确剔除该来源实例后重算），
 * 与溯源收益同批模式，全部在 worker 内完成；同名不同来源的合成 BUFF 互不牵连。
 */
function scheduleDerivedBuffIncomes(): void {
    // 条目已变：先清空旧收益，避免 debounce 窗口内显示陈旧数值（worker 回包后覆盖）
    derivedBuffIncomes.value = {}
    if (derivedBuffIncomeTimer) clearTimeout(derivedBuffIncomeTimer)
    derivedBuffIncomeTimer = setTimeout(() => {
        derivedBuffIncomeTimer = undefined
        const items = derivedBuffIncomeItems.value
        if (!items.length || !isCharBuildReady.value) return
        const id = ++derivedBuffIncomeRequestId
        requestBuildIncomes(
            JSON.parse(
                JSON.stringify({
                    build: createWorkerSnapshot(charBuild.value),
                    charId: selectedCharId.value,
                    settings: charSettings.value,
                    equippedBuffs: items.map(item => ({
                        key: item.key,
                        // wasm 只读名称；TS 回退按名 + 来源匹配移除，最小数据即可（真实数值不参与）
                        data: { 名称: item.dataName },
                        level: 1,
                        ...(item.source ? { source: item.source } : {}),
                    })),
                })
            )
        )
            .then(result => {
                if (id !== derivedBuffIncomeRequestId) return
                derivedBuffIncomes.value = result
            })
            .catch(error => console.error("派生BUFF收益worker计算失败", error))
    }, 300)
}

onBeforeUnmount(() => {
    if (derivedBuffIncomeTimer) clearTimeout(derivedBuffIncomeTimer)
})

/** 溯源条目视图：每侧每根源一行（含关闭的根源，点击切换；等级 / 覆盖率与 BUFF 行一致） */
interface TraceCardView {
    side: "main" | "assist1" | "assist2"
    root: number
    active: boolean
    charId: number
    charName: string
    charIcon: string
    titleKey: string
    description: string
    buff: LeveledBuff
    income: number
    mx: number
    level: number
    coverage: number
    hasAttrs: boolean
}

/** 各构筑位角色 id（协战取 teamN，主控取当前页面角色） */
const traceSideCharIds = computed(() => ({
    main: selectedCharId.value,
    assist1: charMap.get(charSettings.value.team1)?.id ?? 0,
    assist2: charMap.get(charSettings.value.team2)?.id ?? 0,
}))

/**
 * 溯源条目：每侧每个根源一行，数值由 `buildTraceRootCards` 按当前激活集合求值，
 * 描述取 `char.溯源[n-1]` 游戏原文；收益在下面 worker 请求完成后并入。
 */
const traceCardItems = computed<Omit<TraceCardView, "income">[]>(() => {
    dataPackTick.value
    const charIds = traceSideCharIds.value
    const cards: Omit<TraceCardView, "income">[] = []
    for (const side of ["main", "assist1", "assist2"] as const) {
        const charId = charIds[side]
        if (charId <= 0) continue
        const char = charMap.get(charId)
        for (const card of buildTraceRootCards(charSettings.value, side, { charId })) {
            // 技能等级三键已并入 card.attrs（与构筑属性面板同源）；字符串为动态表达式，
            // 与普通 BUFF 同口径经 prepareBuff 按主控构筑求值（tooltip 同时展示表达式原文）
            const attr: Record<string, number | string> = { ...card.attrs }
            const raw = new LeveledBuff(
                {
                    名称: `char-build.root_${card.root}`,
                    描述: "",
                    attr,
                    ...(card.mx > 1 ? { mx: card.mx, lx: 1 } : {}),
                },
                1
            )
            cards.push({
                side,
                root: card.root,
                active: card.active,
                charId,
                charName: gt(char?.名称 ?? ""),
                charIcon: char ? LeveledChar.url(char.icon) : "",
                titleKey: `char-build.root_${card.root}`,
                description: gt(char?.溯源?.[card.root - 1] ?? ""),
                buff: charBuild.value.prepareBuff(raw),
                mx: card.mx,
                level: card.level,
                coverage: card.coverage,
                hasAttrs: Object.entries(card.attrs).some(([key, value]) => typeof value === "number" && !isSkillLevelAttrKey(key)),
            })
        }
    }
    return cards
})

/** 溯源卡片收益（key = `${side}:${root}`），由 worker 在设置变化后 debounce 计算 */
const traceIncomes = ref<Record<string, number>>({})

/** 传给 BuffSectionBody 的溯源条目（收益为空时按 0 处理，行内不显示收益） */
const traceCards = computed<TraceCardView[]>(() =>
    traceCardItems.value.map(card => ({
        ...card,
        income: traceIncomes.value[`${card.side}:${card.root}`] ?? 0,
    }))
)

/** 待求收益的卡片条目（不含收益，避免收益回写再次触发 watcher） */
const traceIncomeItems = computed(() =>
    traceCardItems.value.map(card => ({ key: `${card.side}:${card.root}`, side: card.side, root: card.root, active: card.active }))
)

let traceIncomeTimer: ReturnType<typeof setTimeout> | undefined
let traceIncomeRequestId = 0

/** 设置变化后 debounce 请求溯源收益：每次最多 根源数 × 3 次重建，全部在 worker 内完成 */
function scheduleTraceIncomes(): void {
    // 卡片状态 / 设置已变：先清空旧收益，避免显示与当前开关相反的数值（worker 回包后覆盖）
    traceIncomes.value = {}
    if (traceIncomeTimer) clearTimeout(traceIncomeTimer)
    traceIncomeTimer = setTimeout(() => {
        traceIncomeTimer = undefined
        const items = traceIncomeItems.value
        if (!items.length || !isCharBuildReady.value) return
        const id = ++traceIncomeRequestId
        requestBuildTraceIncomes({
            // worker 需要可结构化克隆的纯数据：settings 用 JSON 洗消后下发（不再携带构筑快照）
            settings: JSON.parse(JSON.stringify(charSettings.value)),
            charId: selectedCharId.value,
            items,
        })
            .then(result => {
                if (id !== traceIncomeRequestId) return
                traceIncomes.value = result
            })
            .catch(error => console.error("溯源收益worker计算失败", error))
    }, 300)
}

onBeforeUnmount(() => {
    if (traceIncomeTimer) clearTimeout(traceIncomeTimer)
})

/**
 * 切换某构筑位某根源的激活状态：只写 `traceOffRoots`，构筑 computed 随设置变化重算。
 * @param side 构筑位
 * @param root 根源序号
 */
function toggleTrace(side: "main" | "assist1" | "assist2", root: number): void {
    const charId = traceSideCharIds.value[side]
    const target = side === "main" ? charSettings.value : charSettings.value[side]
    if (!target) return
    const active = !resolveTraceOffRoots(target.traceOffRoots, charId).includes(root)
    target.traceOffRoots = setTraceRootActive(target, root, !active, charId)
    // 卡片立即翻转：先清空旧收益，避免 debounce 窗口内显示与开关状态相反的数值
    traceIncomes.value = {}
}

/**
 * 设置某构筑位某根源的生效等级：只写 `traceStacks`，构筑 computed 随设置变化重算。
 * @param side 构筑位
 * @param root 根源序号
 * @param level 生效等级 1..mx
 */
function setTraceLevel(side: "main" | "assist1" | "assist2", root: number, level: number): void {
    const charId = traceSideCharIds.value[side]
    const target = side === "main" ? charSettings.value : charSettings.value[side]
    if (!target) return
    target.traceStacks = setTraceStackLevel(target, root, level, charId)
    traceIncomes.value = {}
}

/**
 * 设置某构筑位某根源的覆盖率：只写 `traceStacks`，构筑 computed 随设置变化重算。
 * @param side 构筑位
 * @param root 根源序号
 * @param coverage 覆盖率 0-1
 */
function setTraceCoverage(side: "main" | "assist1" | "assist2", root: number, coverage: number): void {
    const charId = traceSideCharIds.value[side]
    const target = side === "main" ? charSettings.value : charSettings.value[side]
    if (!target) return
    target.traceStacks = setTraceStackCoverage(target, root, coverage, charId)
    traceIncomes.value = {}
}

/**
 * 按槽位过滤 MOD 选项：类型 / 属性 / 限定走 CharBuild.isModSlotCompatible 同一口径。
 * @param key MOD 槽位类型
 * @param build 过滤上下文的构筑（缺角色 / 构造异常时为空，此时只按系列放行）
 * @returns 该槽位可选的 MOD 选项
 */
function filterModOptionsBySlot(key: ModTypeKey, build: CharBuild | null = modBuild.value) {
    const rawById = new Map(modData.map(mod => [mod.id, mod]))
    return modOptions.value.filter(option => {
        const raw = rawById.get(option.value)
        if (!raw) return false
        // 中枢光环（羽蛇）随角色槽选项下发、由光环下拉使用，不占用普通槽位；仍需按属性 / 限定过滤
        if (key === "charMods" && raw.系列 === "羽蛇") return !build || build.isAuraCompatible(raw)
        if (!build) return true
        return build.isModSlotCompatible(raw, key)
    })
}

/**
 * 当前选中技能在技能等级三元组中的下标：0→E，1→Q，2 及之后→被动。
 * 与计算侧 resolveCharSkillLevel 同口径；未选中角色技能时为 -1（滑杆与技能字段区一并隐藏）。
 */
const selectedSkillLevelIndex = computed(() => {
    const index = charBuild.value.skills.findIndex(skill => skill.名称 === charSettings.value.baseName)
    if (index === -1) return -1
    if (index === 1) return 1
    if (index >= 2) return 2
    return 0
})

/**
 * 当前选中技能的等级：随 SkillTabs 切换跟随显示与编辑，UI 保持单个滑杆不变。
 * 写入时只替换三元组中的对应项并钳制到 1-30，其余两项不受影响。
 */
const currentSkillLevel = computed({
    get: () => {
        // 未选中角色技能时滑杆不渲染，此处仅为类型守卫（元组不允许负索引）
        if (selectedSkillLevelIndex.value === -1) return 10
        return charSettings.value.charSkillLevel?.[selectedSkillLevelIndex.value as 0 | 1 | 2] ?? 10
    },
    set: value => {
        if (selectedSkillLevelIndex.value === -1) return
        const current = Array.isArray(charSettings.value.charSkillLevel) ? [...charSettings.value.charSkillLevel] : [10, 10, 10]
        current[selectedSkillLevelIndex.value] = Math.max(CHAR_SKILL_LEVEL_MIN, Math.min(SKILL_LEVEL_UI_MAX, Math.round(value)))
        charSettings.value.charSkillLevel = current as [number, number, number]
    },
})

/**
 * 侧边栏页签展示数据。
 * 同律页签优先使用同律伤害技能图标，并通过 mask 适配不同主题。
 * 近战/远程武器槽位为空武器（未装备）时保留页签并标记 isEmpty，用于展示未装备空态。
 */
const charTabs = computed(() => {
    const meleeWeapon = charBuild.value.meleeWeapon
    const rangedWeapon = charBuild.value.rangedWeapon
    const tabs = [
        {
            name: "角色",
            url: charBuild.value.char.url,
            skillMaskUrl: "",
            isEmpty: false,
        },
        {
            name: "近战",
            url: meleeWeapon.isEmpty ? "" : meleeWeapon.url,
            skillMaskUrl: "",
            isEmpty: meleeWeapon.isEmpty,
        },
        {
            name: "远程",
            url: rangedWeapon.isEmpty ? "" : rangedWeapon.url,
            skillMaskUrl: "",
            isEmpty: rangedWeapon.isEmpty,
        },
    ]

    if (charBuild.value.skillWeapon) {
        const skillWeaponUrl = charBuild.value.skillWeapon.url
        const hasRealSkillWeaponIcon = !!charBuild.value.skillWeapon._originalWeaponData.icon && !skillWeaponUrl.endsWith("/_.webp")
        tabs.push({
            name: "同律",
            url: hasRealSkillWeaponIcon ? skillWeaponUrl : "",
            skillMaskUrl: hasRealSkillWeaponIcon
                ? ""
                : charBuild.value.skillWeaponSkills[0]?.url || charBuild.value.skillWeapon.技能?.[0]?.url || "",
            isEmpty: false,
        })
    }

    return tabs
})

/**
 * 获取未生效的武器加成属性集合。
 * @param weapon 目标武器
 * @returns 未生效的属性名集合
 */
function getIneffectiveWeaponBonusProps(weapon: LeveledWeapon) {
    if (charBuild.value.isWeaponForgeEffective(weapon)) return new Set<string>()
    return new Set([...weapon.baseProperties, ...Object.keys(weapon._effectiveBuffProps)])
}

/**
 * 解析侧边栏页签的 tooltip 卡片：角色走角色卡，近战/远程走武器卡；
 * 同律武器继承近战/远程时按被继承槽位的实际武器展示，未装备时返回空卡。
 * @param tab 页签信息
 * @returns tooltip 卡片数据
 */
function getBuildTabCard(tab: (typeof charTabs.value)[number]): BuildTabCard {
    // 流程门控：解析链条会调用熔炼/武器方法，未就绪直接返回空卡
    if (!isCharBuildReady.value) return { kind: "empty", title: tab.name }
    if (tab.name === "角色") {
        // 精通列表包含额外精通武器（如灾厄武器所需类型）
        const mastery = [...(charBuild.value.char.精通 || []), ...(charBuild.value.extraMastery ? [charBuild.value.extraMastery] : [])]
        return { kind: "char", char: charBuild.value.char, mastery }
    }

    const weapon =
        tab.name === "近战"
            ? charBuild.value.meleeWeapon
            : tab.name === "远程"
              ? charBuild.value.rangedWeapon
              : tab.name === "同律"
                ? charBuild.value.skillWeapon
                : undefined
    const resolved =
        weapon instanceof LeveledSkillWeapon && weapon.inherit
            ? weapon.inherit === "melee"
                ? charBuild.value.meleeWeapon
                : charBuild.value.rangedWeapon
            : weapon
    if (!resolved || (resolved instanceof LeveledWeapon && resolved.isEmpty)) {
        return { kind: "empty", title: tab.name, isEmpty: tab.isEmpty }
    }
    if (resolved instanceof LeveledWeapon) {
        return { kind: "weapon", weapon: resolved, ineffective: getIneffectiveWeaponBonusProps(resolved) }
    }
    return { kind: "skill", weapon: resolved }
}

/**
 * 把 MOD 槽位类型归一化为变体支持的槽位类型。
 * @param type 槽位类型文本
 * @returns 槽位类型；非 MOD 槽位类型返回 null
 */
function toModSlotType(type: string): ModSlotType | null {
    return MOD_SLOT_TYPES.includes(type as ModSlotType) ? (type as ModSlotType) : null
}

function selectMod(type: string, slotIndex: number, modId: number, lv: number) {
    const slotType = toModSlotType(type)
    if (slotType) {
        activeModSlots(slotType)[slotIndex] = [modId, lv]
    }
    updateCharBuild()
}

function removeMod(slotIndex: number, type: string) {
    const slotType = toModSlotType(type)
    if (slotType) {
        activeModSlots(slotType)[slotIndex] = null
    }
    updateCharBuild()
}

// 交换MOD位置
function swapMods(fromIndex: number, toIndex: number, type: string) {
    const slotType = toModSlotType(type)
    if (slotType) {
        const slots = activeModSlots(slotType)
        const temp = slots[fromIndex]
        slots[fromIndex] = slots[toIndex]
        slots[toIndex] = temp
    }
    updateCharBuild()
}

/**
 * 构造 MOD 限定校验上下文：角色 id/名称/属性，以及三把武器的类别与伤害类型。
 * @returns 校验上下文
 */
function createModLimitContext(): ModLimitContext {
    const pick = (weapon: LeveledWeapon | undefined) =>
        weapon && !weapon.isEmpty ? { 类别: weapon.类别, 伤害类型: weapon.伤害类型 as string } : null
    return {
        charId: charBuild.value.char.id,
        charName: charBuild.value.char.名称,
        charElement: charBuild.value.char.属性,
        melee: pick(charBuild.value.meleeWeapon),
        ranged: pick(charBuild.value.rangedWeapon),
        skill: pick(charBuild.value.skillWeapon as LeveledWeapon | undefined),
    }
}

/**
 * 剔除槽位中不再满足「限定」的魔之楔（换武器后原 MOD 可能已不适用）。
 * 只改动传入的槽位数组本身，由调用方决定何时刷新构筑。
 * @param slots 槽位数组（原地修改）
 * @param type 槽位类型
 * @param ctx 校验上下文
 * @returns 被剔除的魔之楔名称列表
 */
function stripIncompatibleSlots(slots: ModSlot[], type: ModSlotType, ctx: ModLimitContext) {
    const removed: string[] = []
    slots.forEach((slot, index) => {
        if (!slot) return
        const mod = LeveledModHelper.optionalFromId(slot[0], slot[1], getBuffLv(slot[0]))
        if (!mod || isModAllowedInSlot(mod, type, ctx)) return
        removed.push(formatModName(mod.系列, mod.名称, t))
        slots[index] = null
    })
    return removed
}

/**
 * 剔除主控激活变体中所有不再满足「限定」的魔之楔，并提示被移除的 MOD。
 * 武器更换后原 MOD 的限定（武器类别/伤害类型）可能已不匹配，继续保留会让构筑带上错误的加成。
 * 只清理主控顶层配置：协战位有自己的武器与槽位，换主控武器不应动协战 MOD。
 * @param reasonKey 提示文案中说明触发原因（如「更换近战武器」）的 i18n 键
 * @returns 是否有 MOD 被剔除
 */
function stripIncompatibleMods(reasonKey: string) {
    const ctx = createModLimitContext()
    const removed: string[] = []
    MOD_SLOT_TYPES.forEach(type => {
        removed.push(...stripIncompatibleSlots(mainModSlots(type), type, ctx))
    })
    // 非激活变体同样承载构筑数据（切回去即生效），一并清理
    charSettings.value.modVariants?.forEach(variant => {
        MOD_SLOT_TYPES.forEach(type => {
            removed.push(...stripIncompatibleSlots(variant[type] ?? [], type, ctx))
        })
    })
    if (removed.length) {
        ui.showErrorMessage(t("char-build.mods_removed_on_weapon_change", { reason: t(reasonKey), mods: removed.join("、") }))
    }
    return removed.length > 0
}

/**
 * 修改当前激活变体中某个槽位的魔之楔等级。
 * @param type 槽位类型
 * @param slotIndex 槽位索引
 * @param lv 新等级
 */
function setModLevel(type: ModSlotType, slotIndex: number, lv: number) {
    const slot = activeModSlots(type)[slotIndex]
    if (!slot) return
    slot[1] = lv
}

/**
 * 切换 MODS 区当前上下文（主控 / 协战）激活的 MOD 变体。
 * @param variantIndex 变体索引（0/1/2 ↔ A/B/C）
 */
function selectModVariant(variantIndex: number) {
    if (variantIndex === modSettings.value.modVariantIndex) return
    modSettings.value.modVariantIndex = variantIndex
    updateCharBuild()
}

/**
 * 写入 MODS 区当前上下文激活变体的中枢魔之楔（光环）。
 * @param auraMod 中枢魔之楔 id
 */
function setActiveAuraMod(auraMod: number) {
    setModVariantAura(modSettings.value, auraMod)
    updateCharBuild()
}

/**
 * 追加一份 MOD 变体配置：以当前激活的变体为模板，并自动切换过去（A → A B → A B C）。
 */
function appendModVariant() {
    if (addModVariant(modSettings.value) === -1) return
    updateCharBuild()
}

/**
 * 移除末尾的 MOD 变体配置（仅当它是当前激活的变体时允许）。
 */
function dropModVariant() {
    if (!removeLastModVariant(modSettings.value)) return
    updateCharBuild()
}

// 切换BUFF选择
const toggleBuff = (buff: LeveledBuff) => {
    const index = charSettings.value.buffs.findIndex(v => v[0] === buff.名称)
    if (index > -1) {
        charSettings.value.buffs.splice(index, 1)
        teamBuffLvs.value[buff.名称] = 0
    } else {
        charSettings.value.buffs.push([buff.名称, buff.等级])
        teamBuffLvs.value[buff.名称] = buff.等级
    }
    updateCharBuild()
}
function setBuffLv(buff: LeveledBuff, lv: number) {
    const index = charSettings.value.buffs.findIndex(v => v[0] === buff.名称)
    if (index > -1) {
        charSettings.value.buffs[index][1] = lv
        teamBuffLvs.value[buff.名称] = lv
    }
    updateCharBuild()
}

/**
 * 设置BUFF覆盖率：覆盖率 >= 1 时回退为默认的两元素条目，否则追加第三元素（保留六位小数）。
 * @param buff 目标BUFF
 * @param coverage 覆盖率（0-1，如0.5表示50%）
 */
function setBuffCoverage(buff: LeveledBuff, coverage: number) {
    const index = charSettings.value.buffs.findIndex(v => v[0] === buff.名称)
    if (index === -1) return
    const [name, level] = charSettings.value.buffs[index]
    charSettings.value.buffs[index] = coverage >= 1 ? [name, level] : [name, level, roundBuffValue(coverage)]
    updateCharBuild()
}

const editingProjectIndex = ref(-1)
const editProjectName = ref("")
const saveProjectOpen = ref(false)

/**
 * 根据索引加载本地构筑方案
 * @param index 方案在列表中的索引
 * @returns void
 */
const loadConfigByIndex = (index: number) => {
    const project = charProject.value.projects[index]
    if (!project) {
        return
    }
    charProject.value.selected = project.name
    charSettings.value = normalizeCharSettings(cloneDeep(project.charSettings))
    charRemoteId.value = ""
    updateCharBuild()
}

/**
 * 保存当前构筑到指定方案
 * @param index 方案在列表中的索引
 * @returns void
 */
const saveConfig = (index: number) => {
    const project = charProject.value.projects[index]
    if (!project) {
        return
    }
    project.charSettings = cloneDeep(charSettings.value)
    charProject.value.selected = project.name
    ui.showSuccessMessage(t("char-build.project_saved"))
}

/**
 * 新建方案并保存当前构筑
 * @returns void
 */
const addProject = () => {
    const defaultName = `${selectedChar.value}${(~~(Math.random() * 1e6)).toString(36)}`
    const inputName = prompt(t("char-build.please_enter_config_name"), defaultName)?.trim()
    if (!inputName) {
        return
    }
    const existingIndex = charProject.value.projects.findIndex(project => project.name === inputName)
    if (existingIndex !== -1) {
        charProject.value.projects[existingIndex].charSettings = cloneDeep(charSettings.value)
        charProject.value.selected = inputName
        ui.showSuccessMessage(t("char-build.project_overwritten"))
        return
    }
    charProject.value.projects.push({
        name: inputName,
        charSettings: cloneDeep(charSettings.value),
    })
    charProject.value.selected = inputName
}

/**
 * 将当前构筑以纯 JSON 文本形式复制到剪贴板。
 * @returns Promise<void>
 */
const copyBuildToClipboard = async () => {
    try {
        // 本地剪贴板是复制 / 导入（无服务端上限）：保留全部升华变体；对外分享 / 上传才用分享安全序列化
        await copyText(serializeCharSettings(charSettings.value))
        ui.showSuccessMessage(t("char-build.copied_to_clipboard"))
    } catch (error) {
        ui.showErrorMessage(t("char-build.copy_failed"), error instanceof Error ? error.message : t("char-build.unknown_error"))
    }
}

/**
 * 从剪贴板读取纯 JSON 构筑文本并导入为当前构筑。
 * @returns Promise<void>
 */
const importBuildFromClipboard = async () => {
    try {
        const text = (await pasteText()).trim()
        if (!text) {
            ui.showErrorMessage(t("char-build.clipboard_empty"))
            return
        }
        let parsed: unknown
        try {
            parsed = JSON.parse(text)
        } catch {
            ui.showErrorMessage(t("char-build.import_format_invalid"))
            return
        }
        if (!parsed || typeof parsed !== "object") {
            ui.showErrorMessage(t("char-build.import_format_invalid"))
            return
        }
        charSettings.value = normalizeCharSettings(parsed as CharSettings)
        ui.showSuccessMessage(t("char-build.imported_from_clipboard"))
    } catch (error) {
        ui.showErrorMessage(t("char-build.import_failed"), error instanceof Error ? error.message : t("char-build.unknown_error"))
    }
}

/**
 * 开始编辑方案名称
 * @param index 方案在列表中的索引
 * @returns void
 */
const renameProject = (index: number) => {
    const project = charProject.value.projects[index]
    if (!project) {
        return
    }
    editProjectName.value = project.name
    editingProjectIndex.value = index
    nextTick(() => {
        const element = document.getElementById(`char-project-name-input-${index}`) as HTMLInputElement | null
        element?.focus()
    })
}

/**
 * 完成方案重命名并校验重名
 * @returns void
 */
const finishEditProjectName = () => {
    if (editingProjectIndex.value === -1) {
        return
    }
    const newName = editProjectName.value.trim()
    if (!newName) {
        ui.showErrorMessage(t("char-build.project_name_required"))
        return
    }
    const duplicate = charProject.value.projects.some((project, index) => index !== editingProjectIndex.value && project.name === newName)
    if (duplicate) {
        ui.showErrorMessage(t("char-build.project_name_exists"))
        return
    }
    const previousName = charProject.value.projects[editingProjectIndex.value].name
    charProject.value.projects[editingProjectIndex.value].name = newName
    if (charProject.value.selected === previousName) {
        charProject.value.selected = newName
    }
    editingProjectIndex.value = -1
}

/**
 * 删除指定方案
 * @param index 方案在列表中的索引
 * @returns Promise<void>
 */
const deleteProject = async (index: number) => {
    const project = charProject.value.projects[index]
    if (!project) {
        return
    }
    if (!(await ui.showDialog(t("todo.deleteConfirmTitle"), t("char-build.project_delete_confirm", { name: project.name })))) {
        return
    }
    charProject.value.projects.splice(index, 1)
    if (charProject.value.selected === project.name) {
        charProject.value.selected = ""
    }
}

// 从数据库加载分享的构筑
const loadSharedBuild = async (buildId: string) => {
    try {
        const build = await buildQuery({ id: buildId })
        if (build && build.charSettings) {
            const loadedSettings = JSON.parse(build.charSettings)
            // 将加载的设置应用到当前构筑
            applyLoadedSettings(loadedSettings, buildId)
        }
    } catch (error) {
        ui.showErrorMessage(t("char-build.load_build_failed"), error instanceof Error ? error.message : t("char-build.unknown_error"))
    }
}

/**
 * 应用外部载入的角色配置，并补齐当前版本缺失字段。
 * 旧分享不含升华字段时保留本地升华配置（不能因载入他人构筑而清空本地装备 / 天赋）。
 * @param loadedSettings 外部载入的角色配置
 * @param remoteId 来源分享构筑 id（空串表示非分享来源，会清空本地记录）
 * @returns void
 */
const applyLoadedSettings = (loadedSettings: CharSettings, remoteId = "") => {
    charSettings.value = mergeSharedCharSettings(loadedSettings, charSettings.value.transcend)
    charRemoteId.value = remoteId
    ui.showSuccessMessage(t("char-build.shared_build_loaded"))
}

/**
 * 重置当前角色配置为默认值（默认值会直接装备角色专武）。
 * @returns void
 */
const resetConfig = () => {
    Object.assign(charSettings.value, createDefaultCharSettings(getSignatureWeapon(selectedCharId.value)))
    charRemoteId.value = ""
}
//#endregion

//#region 模拟
const simulator_model_show = ref(false)
//#endregion
//#region 自动构建
const autobuild_model_show = ref(false)
let newBuild: CharBuild | undefined
/** 自动构筑生成的升华装备（勾选「生成升华装备」时随结果一并应用） */
let newGear: TranscendGearGroupsPatch = {}

/** 接收装备生成结果；空补丁表示本次未启用生成，不能直接覆盖上一次结果 */
function onAutoBuildGear(patch: TranscendGearGroupsPatch) {
    if (Object.keys(patch).length) newGear = patch
}

/**
 * 应用自动构筑结果：MOD / 武器照旧写入当前激活变体；生成的升华装备写回三组并同步激活变体。
 * 装备必须先于构筑刷新写入，否则页面数值仍按旧装备计算。
 */
function applyAutobuild() {
    autobuild_model_show.value = false
    if (!newBuild) return
    if (Object.keys(newGear).length) {
        const transcend = charSettings.value.transcend
        if (newGear.mainGear) setSideGearGroup(transcend, "main", newGear.mainGear)
        if (newGear.assist1Gear) setSideGearGroup(transcend, "assist1", newGear.assist1Gear)
        if (newGear.assist2Gear) setSideGearGroup(transcend, "assist2", newGear.assist2Gear)
        newGear = {}
    }
    charSettings.value.meleeWeapon = newBuild.meleeWeapon.id
    charSettings.value.meleeWeaponLevel = newBuild.meleeWeapon.等级
    charSettings.value.meleeWeaponRefine = newBuild.meleeWeapon.精炼
    charSettings.value.rangedWeapon = newBuild.rangedWeapon.id
    charSettings.value.rangedWeaponLevel = newBuild.rangedWeapon.等级
    charSettings.value.rangedWeaponRefine = newBuild.rangedWeapon.精炼
    // 自动构建结果写入当前激活的变体，避免覆盖用户正在查看的另一份配置
    replaceActiveModSlots(
        "角色",
        newBuild.charMods.filter(v => v !== null).map(v => [v.id, v.等级])
    )
    replaceActiveModSlots(
        "近战",
        newBuild.meleeMods.filter(v => v !== null).map(v => [v.id, v.等级])
    )
    replaceActiveModSlots(
        "远程",
        newBuild.rangedMods.filter(v => v !== null).map(v => [v.id, v.等级])
    )
    replaceActiveModSlots(
        "同律",
        newBuild.skillMods.filter(v => v !== null).map(v => [v.id, v.等级])
    )
    updateCharBuild()
}
//#endregion
//#region 配装分享弹窗
const share_model_show = ref(false)
const share_title = ref(``)
const share_desc = ref(``)
/**
 * 配装分享列表组件实例。
 * 该组件挂在 CollapsibleSection 的 lazy 插槽里，折叠时不会渲染，
 * 此时模板 ref 为 null，调用其方法前必须先判空。
 */
const buildShow = ref<InstanceType<typeof DOBBuildShow> | null>(null)

function openShareModal() {
    share_title.value = `${selectedChar.value}构筑`
    share_desc.value = ``
    share_model_show.value = true
}

async function confirmShare() {
    share_model_show.value = false
    await shareCharBuild(share_title.value, share_desc.value)
    // 分享区折叠时组件未挂载（ref 为 null），此时不刷新列表；
    // 重新展开会重新挂载组件并由其 onMounted 自行拉取最新列表。
    buildShow.value?.fetchBuilds()
}
//#endregion
//#region 时间线
const timelines = useTimeline(selectedChar)
function getTimelineByName(name: string) {
    const raw = timelines.value.find(v => v.name === name)
    if (!raw) return undefined
    return CharBuildTimeline.fromRaw(raw)
}

// 溯源收益 watcher 会读取 charBuild（经 getTimelineByName 依赖 timelines），必须注册在时间线初始化之后，避免 setup 期 TDZ
watch(() => [charBuild.value, traceIncomeItems.value], scheduleTraceIncomes, { immediate: true })
// 派生收益 watcher 同理（读取 charBuild）；条目本身不含收益字段，回写 incomes 不会循环触发
watch(() => [charBuild.value, derivedBuffIncomeItems.value], scheduleDerivedBuffIncomes, { immediate: true })

const pselectedChar = useLocalStorage("selectedChar", "赛琪")

onMounted(async () => {
    pselectedChar.value = selectedChar.value
    // 首屏先画 01-04，次级章节空闲后补挂（requestIdleCallback 800ms 兜底，低端机也不会拖太久）
    const mountDeferred = () => (deferredSectionsMounted.value = true)
    const idle = (globalThis as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void })
        .requestIdleCallback
    if (idle) {
        idle(mountDeferred, { timeout: 800 })
        // 弹窗类 chunk 空闲预取：首次打开弹窗不再现场加载
        idle(
            () => {
                for (const load of [loadAutoBuild, loadWeaponListView, loadMonsterListView, loadAIChatDialog]) void load().catch(() => {})
            },
            { timeout: 3000 }
        )
    } else {
        setTimeout(mountDeferred, 350)
    }
    if (route.params.buildId && typeof route.params.buildId === "string") await loadSharedBuild(route.params.buildId)
})
//#endregion

// 更新CharBuild实例
function updateCharBuild() {
    if (!isCharBuildReady.value) {
        return
    }
    if (!monsterMap.has(charSettings.value.enemyId)) {
        charSettings.value.enemyId = 130
    }
    if (!charSettings.value.baseName && charBuild.value.char.技能[0]) {
        charSettings.value.baseName = charBuild.value.char.技能[0].名称
    }
    pad(charSettings.value.charMods, 8, null)
    pad(charSettings.value.meleeMods, 8, null)
    pad(charSettings.value.rangedMods, 8, null)
    pad(charSettings.value.skillWeaponMods, 4, null)
    // MOD 变体（B/C）与配置 A 保持同一套槽位结构，槽位索引才不会漂移
    charSettings.value.modVariants.forEach(variant => {
        MOD_SLOT_TYPES.forEach(type => {
            const slots = variant[type] ?? []
            pad(slots, MOD_SLOT_COUNTS[type], null)
            variant[type] = slots
        })
    })
    pad(charSettings.value.traits, TRAIT_SLOT_COUNT, null)
    charSettings.value.customVariables = charSettings.value.customVariables.filter(
        variable => Array.isArray(variable) && typeof variable[0] === "string" && typeof variable[1] === "string"
    )
    function pad<T>(arr: T[], length: number, value: T) {
        if (arr.length > length) {
            arr.length = length
            return
        }
        while (arr.length < length) {
            arr.push(value)
        }
        return arr
    }
}
/** 收益曲线点击：同步设置里的生命值比例（档位已由曲线组件对齐到下拉选项） */
function setHpPercentFromChart(value: number): void {
    if (charSettings.value.hpPercent === value) {
        return
    }
    charSettings.value.hpPercent = value
    updateCharBuild()
}

watch(
    () => isCharBuildReady.value,
    ready => {
        if (ready) {
            updateCharBuild()
            // 预热共享收益 worker：首个面板打开前触发其内模块求值，避开冷启动卡顿（仅整页一次）
            warmIncomeWorker(charBuild.value)
        }
    },
    { immediate: true }
)

// 计算属性（含武器作用域）：充盈威力、召唤物攻击速度/范围/独立增伤等依赖武器转化词条，
// 需与伤害结算一致使用 calculateWeaponAttributes，否则召唤物独立增伤等会漏算转化部分
// 流程门控：构筑 API 只能在数据就绪后调用；未就绪（真无数据形态）直接返回空属性，
// 整页模板同样挂在 isCharBuildReady 门后，因此这里不会走到占位对象上调真方法。
const attributes = computed(() => {
    if (!isCharBuildReady.value) return {} as ReturnType<CharBuild["calculateWeaponAttributes"]>
    return charBuild.value.calculateWeaponAttributes()
})

//#region 魔灵与潜质（槽位操作）
/**
 * 复制并补齐/裁剪潜质槽位为 TRAIT_SLOT_COUNT 个（空槽为 null），保证槽位索引稳定。
 * @param traits 待处理的槽位
 * @returns 长度固定的槽位副本
 */
function copyTraitSlots(traits: readonly TraitSlot[]): TraitSlot[] {
    // 逐槽走一次归一化：顺手丢弃历史版本写入的非法槽位（如早期把潜质条目 id 直接存成数字）
    return Array.from({ length: TRAIT_SLOT_COUNT }, (_, index) => normalizeTraitSlots([traits[index]])[0])
}

/**
 * 选择潜质写入槽位：同一基础潜质已占其它槽位时先把那个槽位清空，
 * 保证四个槽位互不相同（同一潜质的两个等级档位共用同一条 BUFF，重复装备会让收益计算互相干扰）。
 * 槽位索引保持稳定（不压缩空槽），与魔之楔槽位一致，便于继续拖拽互换。
 * @param index 槽位索引
 * @param bid 基础潜质 id
 * @param level 潜质等级（1/2/3）
 */
function selectTrait(index: number, bid: number, level: number) {
    if (!getPetTraitByLevel(bid, level)) return
    charSettings.value.traits = copyTraitSlots(charSettings.value.traits).map((slot, slotIndex) => {
        if (slotIndex === index) return [bid, level] as TraitSlot
        return slot && slot[0] === bid ? null : slot
    })
    updateCharBuild()
}

/**
 * 移除槽位潜质（保留空槽，不压缩其它槽位）。
 * @param index 槽位索引
 */
function removeTrait(index: number) {
    const traits = copyTraitSlots(charSettings.value.traits)
    traits[index] = null
    charSettings.value.traits = traits
    updateCharBuild()
}

/**
 * 交换两个潜质槽位。
 * @param fromIndex 来源槽位索引
 * @param toIndex 目标槽位索引
 */
function swapTraits(fromIndex: number, toIndex: number) {
    const traits = copyTraitSlots(charSettings.value.traits)
    const temp = traits[fromIndex]
    traits[fromIndex] = traits[toIndex]
    traits[toIndex] = temp
    charSettings.value.traits = traits
    updateCharBuild()
}

/**
 * 魔灵或主动技覆盖率变更：刷新构筑（魔灵被动物 / 主动技 BUFF 随之进入加成汇总）。
 */
function handlePetChange() {
    updateCharBuild()
}
//#endregion

//#region Tour
const tour = ref<typeof VTour>()

// 定义按钮标签（使用 computed 支持 i18n 动态翻译）
const buttonLabels = computed(() => ({
    next: t("tour.next"),
    back: t("tour.back"),
    done: t("tour.done"),
    skip: t("tour.skip"),
}))

// 定义 tour 步骤（使用 computed 支持 i18n 动态翻译）
const steps = computed<ITourStep[]>(() => [
    {
        target: "[data-tour='char-tabs']",
        content: t("tour.char_tabs"),
        placement: "right",
    },
    {
        target: "[data-tour='weapon-select']",
        content: t("tour.weapon_select"),
        placement: "right",
    },
    {
        target: "[data-tour='skill-select']",
        content: t("tour.skill_select"),
        placement: "right",
    },
    {
        target: "[data-tour='target-function']",
        content: t("tour.target_function"),
        placement: "right",
    },
    {
        target: "[data-tour='damage-result']",
        content: t("tour.damage_result"),
        placement: "right",
    },
    {
        target: "[data-tour='char-mods']", // 4
        content: t("tour.char_mods"),
        placement: "right",
    },
    {
        target: "[data-tour='top-actions']",
        content: t("tour.top_actions"),
        placement: "bottom",
    },
    {
        target: "[data-tour='tour-button']",
        content: t("tour.finish"),
        placement: "bottom",
    },
])

// 处理 tour 步骤变化
function handleTourStep(index: number) {
    const step = steps.value[index]
    const target = document.querySelector(step.target)
    if (!target) return
    const elementRect = target.getBoundingClientRect()
    if (index === 0) {
        charTab.value = "近战"
    }
    const scrollArea = document.querySelector(
        index >= 5 ? "#char-build-scroll2 [data-reka-scroll-area-viewport]" : "#char-build-scroll1 [data-reka-scroll-area-viewport]"
    )
    if (!scrollArea) return
    const viewportHeight = scrollArea.clientHeight
    const viewportWidth = scrollArea.clientWidth

    // 计算滚动目标位置（垂直居中 + 可选偏移，水平同理）
    const scrollTop = scrollArea.scrollTop + elementRect.top - viewportHeight / 2 + elementRect.height / 2
    const scrollLeft = scrollArea.scrollLeft + elementRect.left - viewportWidth / 2 + elementRect.width / 2

    scrollArea.scrollTo({
        top: scrollTop,
        left: scrollLeft,
        behavior: "smooth",
    })
}

//#endregion

const teamBuffLvs = useLocalStorage("teamBuffLvs", {} as Record<string, number>)

/** 助战 BUFF 来源：数字=来源 id（角色 / 武器），字符串=旧格式角色名子串 */
type TeamBuffSource = string | number

/**
 * 一次性写回多个助战来源变更：先移除全部旧来源，再加入全部新来源，最后只序列化写回一次。
 * 同一次补丁同时换角色与武器时也只会重算一次 BUFF（避免两次整份写 localStorage）。
 */
function applyTeamBuffChanges(changes: readonly [newValue: TeamBuffSource, oldValue: TeamBuffSource][]) {
    const removals = changes.map(([, oldValue]) => oldValue).filter(value => value !== "-")
    const additions = changes.map(([newValue]) => newValue).filter(value => value !== "-")
    const newBuffs = charSettings.value.buffs.filter(([name]) => {
        const sourceId = buffMap.get(name)?.id
        return !removals.some(oldValue =>
            typeof oldValue === "number" ? sourceId === oldValue : name.includes(String(oldValue))
        )
    })
    for (const newValue of additions) {
        const teamBuffs = buffOptions.value.filter(v =>
            typeof newValue === "number" ? v.buff?.id === newValue : v.label.includes(String(newValue))
        )
        if (teamBuffs.length === 0) continue
        const buffs = teamBuffs
            .map(v => [v.label, teamBuffLvs.value[v.label] || v.value.等级] as [string, number])
            .filter(v => v[1] > 0)
        newBuffs.push(...buffs)
    }
    charSettings.value.buffs = dedupeBuffs(newBuffs)
    localStorage.setItem(`build.${selectedCharId.value}`, serializeCharSettings(charSettings.value))
}

function updateTeamBuff(newValue: string | number, oldValue: string | number) {
    applyTeamBuffChanges([[newValue, oldValue]])
}

// 外部调用接口
declare global {
    interface Window {
        setCharName: (name: string) => void
        setMod: (key: "charMods" | "meleeMods" | "rangedMods" | "skillWeaponMods", index: number, modId: number, level: number) => void
        setBuff: (buffId: string, level?: number) => void
    }
}

onMounted(async () => {
    window.setMod = (key: "charMods" | "meleeMods" | "rangedMods" | "skillWeaponMods", index: number, modId: number, level: number) => {
        if (index < 0 || index >= charSettings.value[key].length) return
        if (modId < 0) charSettings.value[key][index] = null
        else charSettings.value[key][index] = [modId, level]
    }
    window.setBuff = (buffId: string, level?: number) => {
        const buff = buffOptions.value.find(v => v.label === buffId)
        if (!buff) return
        if (level === undefined) level = buff.value.等级
        const index = charSettings.value.buffs.findIndex(v => v[0] === buffId)
        if (index === -1) {
            if (level > 0) charSettings.value.buffs.push([buffId, level])
        } else {
            if (level > 0) charSettings.value.buffs[index] = [buffId, level]
            else charSettings.value.buffs.splice(index, 1)
        }
    }
    await waitForInitialLoad()
    ui.title = t("char-build.title1", { charName: t(selectedChar.value) })

    // Tour 启动逻辑：检查是否已完成
    // 新手引导的锚点全部在专业模式的界面上，简洁模式下不启动，避免引导找不到目标元素
    const tourKey = `char-build`
    if (buildViewMode.value === "pro" && !tourStore.isTourCompleted(tourKey)) {
        // 延迟 1 秒后启动，等待组件完全渲染
        setTimeout(() => {
            tour.value?.startTour()
        }, 1000)
    }
})

onBeforeUnmount(() => {
    clearExprDrag()
    ui.title = ""
})

// 折叠状态
const collapsedSections = useLocalStorage("build-collapsed-sections", {
    detail: false,
    basic: false,
    mods: false,
    transcendGear: false,
    transcendTalent: false,
    transcendAffixIncome: true,
    effects: false,
    buffs: false,
    preview: false,
    actions: true,
    share: false,
    comments: false,
})

// 次级章节（07 特效 / 08 BUFF 大列表 / 09 动作 / 10 预览 / 11 评论）是否已补挂：
// 首渲染只挂 01-04（升华 section 关闭时也不挂），进页少一次大体量同步挂载；空闲后（或用户开合章节时）再挂载次级内容。
const deferredSectionsMounted = ref(false)

function toggleSection(section: keyof typeof collapsedSections.value) {
    // 用户一旦手动开合章节，说明已开始交互：次级章节立即补挂，避免点开展示空内容
    deferredSectionsMounted.value = true
    collapsedSections.value[section] = !collapsedSections.value[section]
}

/** 当前角色构筑页的评论目标 ID（按角色聚合讨论）。 */
const buildCommentTargetId = computed(() => `charbuild_${selectedCharId.value}`)
/** 评论数（用于章节 badge 展示）。 */
const buildCommentCount = ref(0)

type SectionKey = keyof typeof collapsedSections.value
type SectionGroupKey = "build" | "analysis" | "reference"

/** 正文章节按功能意图分组：配装（改构筑）→ 演算（看结果）→ 资料与社区（查阅 / 分享 / 讨论） */
const sectionGroups = computed<{ key: SectionGroupKey; kicker: string; items: { key: SectionKey; label: string; badge?: number }[] }[]>(() => {
    const effectCount = charBuild.value.modsWithWeapons.filter(v => v.buff).length + gearEffectConditions.value.length
    const build: { key: SectionKey; label: string; badge?: number }[] = [
        { key: "basic", label: t("char-build.basic_settings") },
        { key: "mods", label: t("魔之楔"), badge: modPolset.value.length || undefined },
    ]
    if (transcendEnabled.value) {
        build.push({ key: "transcendGear", label: t("transcend-build.section_gear") })
        build.push({ key: "transcendTalent", label: t("transcend-build.section_talent") })
        build.push({ key: "transcendAffixIncome", label: t("transcend-build.section_affix_income") })
    }
    if (effectCount) build.push({ key: "effects", label: t("char-build.special_effect_config"), badge: effectCount })
    build.push({ key: "buffs", label: t("char-build.buff_list"), badge: selectedBuffs.value.length || undefined })
    return [
        { key: "build", kicker: "BUILD", items: build },
        {
            key: "analysis",
            kicker: "ANALYSIS",
            items: [
                { key: "actions", label: t("char-build.actions") },
                { key: "preview", label: t("char-build.equipment_preview") },
            ],
        },
        {
            key: "reference",
            kicker: "REFERENCE",
            items: [
                { key: "share", label: t("char-build.share_build") },
                { key: "detail", label: t("dna-role-detail.title") },
                { key: "comments", label: t("comment-section.comment"), badge: buildCommentCount.value || undefined },
            ],
        },
    ]
})

/** 章节序号：按当前可见章节的扁平顺序编号（升华关闭 / 无特效时序号连续） */
const sectionNumbers = computed(() => {
    const map: Partial<Record<SectionKey, string>> = {}
    let index = 0
    for (const group of sectionGroups.value) {
        for (const item of group.items) map[item.key] = String(++index).padStart(2, "0")
    }
    return map
})

const sectionNavRef = ref<HTMLElement | null>(null)
const activeSection = ref<SectionKey | null>(null)
let sectionSpyFrame = 0

/** 滚动监听：第一个下沿越过导航条的章节即当前章节（rAF 节流） */
function onMainScroll(): void {
    if (sectionSpyFrame) return
    sectionSpyFrame = requestAnimationFrame(() => {
        sectionSpyFrame = 0
        const nav = sectionNavRef.value
        if (!nav) return
        const edge = nav.getBoundingClientRect().bottom + 24
        let current: SectionKey | null = null
        for (const el of document.querySelectorAll<HTMLElement>("[data-char-column='main'] [data-section]")) {
            if (el.getBoundingClientRect().bottom > edge) {
                current = el.dataset.section as SectionKey
                break
            }
        }
        activeSection.value = current
    })
}

/**
 * 跳转到章节：折叠中则先展开，再滚动到导航条下方。
 * @param key 章节键
 */
async function jumpToSection(key: SectionKey): Promise<void> {
    if (collapsedSections.value[key]) toggleSection(key)
    await nextTick()
    document.querySelector<HTMLElement>(`[data-char-column='main'] [data-section='${key}']`)?.scrollIntoView({ behavior: "smooth", block: "start" })
    activeSection.value = key
}

onBeforeUnmount(() => cancelAnimationFrame(sectionSpyFrame))

/** 是否存在背水 / 昂扬加成：没有时收益曲线默认收起，避免两张平线图占满版面 */
const hasHpCurveBonus = computed(() => Boolean(attributes.value.背水 || attributes.value.昂扬))
const hpCurveManualOpen = ref(false)
const hpCurveOpen = computed(() => hasHpCurveBonus.value || hpCurveManualOpen.value)

const charTab = ref(charBuild.value.selectedSkillType)

//#region 左栏两行页签（主控标准页签 + 额外精通 + 协战角色 / 武器 / 额外精通）
/** 主控标准页签 key ↔ 旧 charTab 文本（charTab 继续只服务主控面板与 MOD 编辑器） */
const MAIN_TAB_NAME_BY_KEY: Record<string, string> = {
    "main:char": "角色",
    "main:melee": "近战",
    "main:ranged": "远程",
    "main:skillweapon": "同律",
}
const MAIN_TAB_KEY_BY_NAME: Record<string, string> = {
    角色: "main:char",
    近战: "main:melee",
    远程: "main:ranged",
    同律: "main:skillweapon",
}
/** 主控页签标签：额外精通用武器类型图标，其余沿用 charTabs 的图标与 tooltip */
const MAIN_TAB_LABEL_KEYS: Record<string, string> = {
    角色: "char-build.char",
    近战: "char-build.melee",
    远程: "char-build.ranged",
    同律: "char-build.skill",
}

/** 左栏当前上下文（ASCII key）：第二行与额外精通只切它，不回写 charTab */
const leftTabKey = ref(MAIN_TAB_KEY_BY_NAME[charTab.value] ?? "main:char")

//#region MODS 区上下文（主控四类槽位 + 协战角色 / 单武器共用一套编辑器）
/** MODS 区编辑上下文所属构筑位：主控读顶层配置，协战读 assistN */
const modSide = ref<"main" | AssistSide>("main")
/** MODS 区上下文槽位类型（协战只有角色 / 近战 / 远程，四类口径与主控一致） */
const modType = ref<ModSlotType>(toModSlotType(charTab.value) ?? "角色")

/** 两个协战位的 facade（由 teamN / teamNWeapon / assistN 投影，纯函数） */
const assistFacades = computed(() => ({
    assist1: getAssistFacade(charSettings.value, "assist1"),
    assist2: getAssistFacade(charSettings.value, "assist2"),
}))

/** 左栏当前协战位（不在协战面板时为 null） */
const activeAssistSide = computed<AssistSide | null>(() => {
    if (leftTabKey.value.startsWith("assist1:")) return "assist1"
    if (leftTabKey.value.startsWith("assist2:")) return "assist2"
    return null
})

/** 左栏当前协战面板类型（char / weapon / extra） */
const activeAssistPanel = computed(() => leftTabKey.value.split(":")[1] ?? "")

/** 当前协战面板的构筑实例（额外精通面板不需要，避免无谓构造） */
const activeAssistBuild = computed(() => {
    const side = activeAssistSide.value
    if (!side || activeAssistPanel.value === "extra") return null
    return createAssistPanelBuild(charSettings.value, side, selectedCharId.value)
})

/**
 * 协战位单武器槽对应的 MOD 槽位类型：按已装备武器落到近战 / 远程。
 * @param side 协战位
 * @returns 槽位类型；未装备武器时为 null
 */
function assistWeaponModType(side: AssistSide): ModSlotType | null {
    const facade = assistFacades.value[side]
    if (facade.meleeWeapon > 0) return "近战"
    if (facade.rangedWeapon > 0) return "远程"
    return null
}

/**
 * 左栏页签 → MODS 区上下文。只有带魔之楔的页签返回结果：
 * 额外精通、协战未选角色、协战未装备武器都保持当前上下文（与主控额外精通页签同口径）。
 * @param key 左栏页签 key
 * @returns MOD 上下文；null 表示该页签不改上下文
 */
function resolveModContext(key: string): { side: "main" | AssistSide; type: ModSlotType } | null {
    const [prefix, panel] = key.split(":")
    if (prefix === "main") {
        const type = toModSlotType(
            panel === "char" ? "角色" : panel === "melee" ? "近战" : panel === "ranged" ? "远程" : panel === "skillweapon" ? "同律" : ""
        )
        return type ? { side: "main", type } : null
    }
    if (prefix !== "assist1" && prefix !== "assist2") return null
    if (panel === "char") return assistFacades.value[prefix].charId > 0 ? { side: prefix, type: "角色" } : null
    if (panel === "weapon") {
        const type = assistWeaponModType(prefix)
        return type ? { side: prefix, type } : null
    }
    return null
}

/**
 * 把页签对应的 MOD 上下文写入 MODS 区；该页签没有魔之楔时保持不变。
 * @param key 左栏页签 key
 */
function applyModContext(key: string): void {
    const context = resolveModContext(key)
    if (!context) return
    modSide.value = context.side
    modType.value = context.type
}

/** MODS 区配置源：主控为顶层配置，协战为 assistN（各自持有角色 / 武器槽位与 A/B/C 变体） */
const modSettings = computed(() => {
    const side = modSide.value
    if (side === "main") return charSettings.value
    return charSettings.value[side]
})

/** MODS 区上下文对应的协战构筑（主控上下文为 null；未装备武器也构造，供槽位过滤 / 耐受口径使用） */
const modAssistBuild = computed(() => {
    const side = modSide.value
    if (side === "main") return null
    // 左栏正停在同一位协战面板时复用其构筑，避免重复构造
    const panelBuild = activeAssistSide.value === side ? activeAssistBuild.value : null
    return panelBuild ?? createAssistPanelBuild(charSettings.value, side, selectedCharId.value, { allowMissingWeapon: true })
})

/** MODS 区构筑：主控用页面构筑，协战用本位构筑（缺角色 / 构造异常时为空） */
const modBuild = computed(() => (modSide.value === "main" ? charBuild.value : modAssistBuild.value))

/** MODS 区实际编辑的槽位类型：同律继承近战 / 远程时落到被继承槽位（与既有编辑器口径一致） */
const modEditorType = computed<ModSlotType>(() => {
    if (modType.value !== "同律") return modType.value
    const inherit = charBuild.value.skillWeapon?.inherit
    if (inherit === "melee") return "近战"
    if (inherit === "ranged") return "远程"
    return "同律"
})

/** MODS 区耐受 / 极化标记按上下文构筑取，标题与极化标记随页签一起切换 */
const modPolset = computed(() => modBuild.value?.getModCostTransfer(modType.value) ?? [])
const modCostMax = computed(() => modBuild.value?.getModCostMax(modType.value) ?? 0)
const modCap = computed(() => modBuild.value?.getModCap(modType.value) ?? 0)

/** MODS 区标题：协战上下文前置构筑位标签，避免与主控共用标题时认错编辑对象 */
const modSectionTitle = computed(() => {
    const label = `${t("魔之楔")} (${modCostMax.value}/${modCap.value})`
    return modSide.value === "main" ? label : `${t(getTranscendSideLabelKey(modSide.value))} · ${label}`
})

/** MODS 区槽位类型 → 候选过滤键 */
const MOD_TYPE_KEY_BY_SLOT: Record<ModSlotType, ModTypeKey> = {
    角色: "charMods",
    近战: "meleeMods",
    远程: "rangedMods",
    同律: "skillMods",
}

/** MODS 区当前上下文的魔之楔列表（主控 / 协战各自的激活变体与特效等级口径） */
const modEditorMods = computed(() => readMods(activeModSlots(modEditorType.value), contextModBuffLv))

/** MODS 区当前上下文的候选魔之楔（按上下文构筑过滤可装备口径） */
const modEditorOptions = computed(() => filterModOptionsBySlot(MOD_TYPE_KEY_BY_SLOT[modEditorType.value], modBuild.value))

/**
 * MODS 区空态提示：主控武器槽 / 同律继承槽未装备时没有可编辑的魔之楔；
 * 协战位在角色被清空或单武器被卸下后同样只提示，避免写进无效上下文。
 * @returns 提示文案；可编辑时为 null
 */
const modEditorHint = computed(() => {
    const side = modSide.value
    if (side !== "main") {
        const facade = assistFacades.value[side]
        if (facade.charId <= 0) return t("char-build.assist_mods_need_char")
        if (modType.value !== "角色" && facade.meleeWeapon <= 0 && facade.rangedWeapon <= 0) {
            return t("char-build.mods_need_weapon", { slot: t(modType.value) })
        }
        return null
    }
    if (modType.value === "近战" && meleeWeaponEmpty.value) return t("char-build.mods_need_weapon", { slot: t("近战") })
    if (modType.value === "远程" && rangedWeaponEmpty.value) return t("char-build.mods_need_weapon", { slot: t("远程") })
    if (modType.value === "同律" && skillWeaponInheritBaseEmpty.value) return t("char-build.skill_weapon_mods_hint")
    return null
})

/** MODS 区导入码持有者：协战上下文按本位角色 / 单武器编解码，主控沿用构筑自身 */
const modCodeOwner = computed<{ flag: "C" | "W"; id: number } | undefined>(() => {
    const side = modSide.value
    if (side === "main") return undefined
    const facade = assistFacades.value[side]
    if (modType.value === "角色") return facade.charId > 0 ? { flag: "C", id: facade.charId } : undefined
    const weaponId = facade.meleeWeapon || facade.rangedWeapon
    return weaponId > 0 ? { flag: "W", id: weaponId } : undefined
})

/** 当前协战面板的角色技能（有构筑时取构筑技能，保留技能替换） */
const activeAssistSkills = computed(() => {
    const side = activeAssistSide.value
    if (!side) return []
    return activeAssistBuild.value?.charSkills ?? getAssistCharSkills(charSettings.value, side)
})

/** 当前协战面板的面板属性 */
const activeAssistAttributes = computed(() => {
    const build = activeAssistBuild.value
    return build ? build.calculateWeaponAttributes() : undefined
})

/**
 * 主控标准页签 → 两行页签项。
 * @param tab charTabs 项
 * @returns 页签项
 */
function getMainCharTabItem(tab: (typeof charTabs.value)[number]): BuildTabRowItem {
    const key = MAIN_TAB_KEY_BY_NAME[tab.name] ?? "main:char"
    return {
        key,
        card: getBuildTabCard(tab),
        label: tab.name === "角色" ? gt(charBuild.value.char.名称) : t(MAIN_TAB_LABEL_KEYS[tab.name] ?? "char-build.char"),
        icon: tab.url || null,
        maskUrl: tab.skillMaskUrl || null,
        fallbackIcon:
            tab.name === "角色"
                ? "kezhou"
                : tab.name === "同律"
                  ? "ri:exchange-line"
                  : tab.name === "近战"
                    ? "ri:sword-line"
                    : "ri:crosshair-line",
        empty: tab.isEmpty,
    }
}

/**
 * 额外精通页签项：有值时用武器类型图标（mask 上色），否则虚线加号。
 * @param key 页签 key
 * @param value 当前额外精通武器类型
 * @param label 可访问名称
 * @returns 页签项
 */
function getExtraMasteryTabItem(key: string, value: string, label: string): BuildTabRowItem {
    return {
        key,
        card: { kind: "empty", title: label },
        label,
        maskUrl: value ? LeveledWeapon.typeUrl(value) : null,
        fallbackIcon: "ri:add-line",
        empty: !value,
    }
}

/**
 * 协战武器页签的未生效加成：按协战角色精通判定，不构造完整协战构筑。
 * @param weapon 目标武器
 * @param char 协战角色（页面内按协战等级构造）
 * @param extraMastery 协战额外精通武器类型
 * @returns 未生效的属性名集合
 */
function getAssistWeaponIneffective(weapon: LeveledWeapon, char: LeveledChar | undefined, extraMastery: string): ReadonlySet<string> {
    if (!char || !weapon.hasForge) return new Set<string>()
    const mastered = char.精通.includes(weapon.类别) || char.精通.includes("全部类型") || weapon.类别 === extraMastery
    if (mastered) return new Set<string>()
    return new Set([...weapon.baseProperties, ...Object.keys(weapon._effectiveBuffProps)])
}

/**
 * 单个协战位的三个页签项（角色 / 武器 / 额外精通，武器为单槽）。
 * 角色与武器 tooltip 与主控一致，仅标题注入协战位标签以区分同名页签。
 * @param side 协战位
 * @returns 页签项列表
 */
function getAssistTabItems(side: AssistSide): BuildTabRowItem[] {
    const facade = assistFacades.value[side]
    const sideLabel = t(getTranscendSideLabelKey(side))
    const charData = facade.charId > 0 ? charMap.get(facade.charId) : undefined
    const char = charData ? new LeveledChar(charData, facade.charLevel) : undefined
    const charLabel = `${sideLabel} · ${char ? gt(char.名称) : t("char-build.char")}`
    const weaponId = facade.meleeWeapon || facade.rangedWeapon
    const weaponData = weaponId > 0 ? weaponMap.get(weaponId) : undefined
    const weaponLabel = `${sideLabel} · ${t("char-build.weapon")}`
    const isMelee = facade.meleeWeapon > 0
    const weapon = weaponData
        ? LeveledWeaponHelper.fromId(
              weaponData.id,
              isMelee ? facade.meleeWeaponRefine : facade.rangedWeaponRefine,
              isMelee ? facade.meleeWeaponLevel : facade.rangedWeaponLevel
          )
        : undefined
    return [
        {
            key: `${side}:char`,
            card: char
                ? {
                      kind: "char",
                      char,
                      mastery: [...(char.精通 ?? []), ...(facade.extraMastery ? [facade.extraMastery] : [])],
                      title: `${gt(char.名称)} (${sideLabel})`,
                  }
                : { kind: "empty", title: charLabel },
            label: charLabel,
            icon: charData ? LeveledChar.url(charData.icon) : null,
            fallbackIcon: "ri:user-line",
            empty: facade.charId <= 0,
        },
        {
            key: `${side}:weapon`,
            card: weapon
                ? {
                      kind: "weapon",
                      weapon,
                      ineffective: getAssistWeaponIneffective(weapon, char, facade.extraMastery),
                      title: `${gt(weapon.名称)} (${sideLabel})`,
                  }
                : { kind: "empty", title: weaponLabel, isEmpty: true },
            label: weapon ? `${sideLabel} · ${gt(weapon.名称)}` : weaponLabel,
            icon: weaponData ? LeveledWeapon.url(weaponData.icon) : null,
            fallbackIcon: "ri:sword-line",
            empty: weaponId <= 0,
        },
        getExtraMasteryTabItem(`${side}:extra`, facade.extraMastery, `${sideLabel} · ${t("UI_Armory_ExtraExcelWeponTitle")}`),
    ]
}

/** 两行页签：第一行主控（角色 / 近战 / 远程 / 同律 / 额外精通），第二行两个协战位各 3 个 */
const charTabRows = computed<BuildTabRowItem[][]>(() => [
    [
        ...charTabs.value.map(getMainCharTabItem),
        getExtraMasteryTabItem(
            "main:extra",
            charSettings.value.extraMastery,
            selectedExtraMastery.value
                ? `${t("UI_Armory_ExtraExcelWeponTitle")} · ${t(selectedExtraMastery.value.名称)}`
                : t("UI_Armory_ExtraExcelWeponTitle")
        ),
    ],
    [...getAssistTabItems("assist1"), ...getAssistTabItems("assist2")],
])

/**
 * 切换左栏上下文：主控标准页签同步 charTab（主控面板口径），并让 MODS 区跟随该页签的魔之楔上下文。
 * @param key 页签 key
 */
function selectLeftTab(key: string): void {
    leftTabKey.value = key
    const mainTabName = MAIN_TAB_NAME_BY_KEY[key]
    if (mainTabName) charTab.value = mainTabName
    applyModContext(key)
}

// charTab 被外部改写（tour / 旧入口）时，仅当左栏仍停在主控标准页签才同步 key，
// 协战与额外精通面板不被强制切走。
watch(charTab, value => {
    if (!MAIN_TAB_NAME_BY_KEY[leftTabKey.value]) return
    leftTabKey.value = MAIN_TAB_KEY_BY_NAME[value] ?? "main:char"
    applyModContext(leftTabKey.value)
})

// 角色没有同律武器时第一行不渲染同律页签：仍停在该页签就回落到角色，避免左栏空白
watch(
    () => Boolean(charBuild.value.skillWeapon),
    hasSkillWeapon => {
        if (hasSkillWeapon || leftTabKey.value !== "main:skillweapon") return
        leftTabKey.value = "main:char"
        charTab.value = "角色"
    }
)

// 协战单武器在近战 / 远程之间更换时，MODS 区跟随当前协战武器页签（页签本身不重选）
watch(
    () => `${assistWeaponModType("assist1")}|${assistWeaponModType("assist2")}`,
    () => {
        if (activeAssistPanel.value === "weapon") applyModContext(leftTabKey.value)
    }
)

/**
 * 协战角色选择器要排除的角色：主控 + 另一协战。
 * @param side 当前协战位
 * @returns 排除的角色 id
 */
function getAssistExcludeIds(side: AssistSide): number[] {
    const other = side === "assist1" ? "assist2" : "assist1"
    return [charBuild.value.char.id, assistFacades.value[other].charId].filter(id => id > 0)
}

/**
 * 把协战面板补丁写回 teamN / teamNWeapon / assistN；换角色时复位技能与启用位。
 * 角色 / 武器变化与 TeamEditor 同口径：清关联构筑并重算助战 BUFF。
 * @param side 协战位
 * @param patch facade 补丁
 */
function updateAssistLoadout(side: AssistSide, patch: Partial<TranscendSideLoadout>): void {
    const teamKey = side === "assist1" ? "team1" : "team2"
    const weaponKey = side === "assist1" ? "team1Weapon" : "team2Weapon"
    const buildKey = side === "assist1" ? "team1Build" : "team2Build"
    const buildVariantKey = side === "assist1" ? "team1BuildVariant" : "team2BuildVariant"
    const previousCharId = assistFacades.value[side].charId
    const previousWeaponId = assistFacades.value[side].meleeWeapon || assistFacades.value[side].rangedWeapon
    const mapping = mapAssistPatch(charSettings.value, side, patch)
    // 收集本次补丁的角色 / 武器变化，最后只重算一次 BUFF（同补丁改两者也只写一次存档）
    const buffChanges: [TeamBuffSource, TeamBuffSource][] = []

    if (mapping.teamId !== undefined) {
        const nextTeamId = mapping.teamId > 0 ? mapping.teamId : "-"
        const previousValue = previousCharId > 0 ? previousCharId : "-"
        if (nextTeamId !== previousValue) {
            charSettings.value[teamKey] = nextTeamId
            charSettings.value[buildKey] = "-"
            charSettings.value[buildVariantKey] = "A"
            buffChanges.push([nextTeamId, previousValue])
        }
        Object.assign(charSettings.value[side], mapping.assist)
        if (nextTeamId !== previousValue) {
            Object.assign(charSettings.value[side], resetAssistForChar(charSettings.value, side))
        }
    } else {
        Object.assign(charSettings.value[side], mapping.assist)
    }

    if (mapping.weaponId !== undefined) {
        const nextWeaponId = mapping.weaponId > 0 ? mapping.weaponId : "-"
        const previousValue = previousWeaponId > 0 ? previousWeaponId : "-"
        if (nextWeaponId !== previousValue) {
            charSettings.value[weaponKey] = nextWeaponId
            buffChanges.push([nextWeaponId, previousValue])
        }
    }

    if (buffChanges.length > 0) applyTeamBuffChanges(buffChanges)
}

/**
 * 角色选择器回传：写入 teamN 并复位本位 loadout；选回当前角色时不做任何改动。
 * @param side 协战位
 * @param charId 角色 id（0 表示清空）
 */
function selectAssistChar(side: AssistSide, charId: number): void {
    const previousCharId = assistFacades.value[side].charId
    const nextCharId = charId > 0 ? charId : 0
    if (nextCharId === previousCharId) return
    charSettings.value[side === "assist1" ? "team1" : "team2"] = nextCharId > 0 ? nextCharId : "-"
    charSettings.value[side === "assist1" ? "team1Build" : "team2Build"] = "-"
    charSettings.value[side === "assist1" ? "team1BuildVariant" : "team2BuildVariant"] = "A"
    Object.assign(charSettings.value[side], resetAssistForChar(charSettings.value, side))
    updateTeamBuff(nextCharId > 0 ? nextCharId : "-", previousCharId > 0 ? previousCharId : "-")
}

//#region 协战构筑导入（顶层 setting → 内嵌 setting）
/** 正在导入的协战位（null 表示弹窗关闭） */
const assistImportSide = ref<AssistSide | null>(null)

/** 导入弹窗目标：协战角色 / 单武器 / 关联构筑（分享页签置顶用） */
const assistImportTarget = computed(() => {
    const side = assistImportSide.value
    if (!side) return null
    const facade = assistFacades.value[side]
    return {
        charId: facade.charId,
        weaponId: facade.meleeWeapon || facade.rangedWeapon,
        linkedBuildId: charSettings.value[side === "assist1" ? "team1Build" : "team2Build"] ?? "-",
    }
})

/**
 * 打开协战导入弹窗：未选角色时提示先选人。
 * @param side 协战位
 */
function openAssistImport(side: AssistSide): void {
    if (assistFacades.value[side].charId <= 0) {
        ui.showErrorMessage(t("char-build.assist_import_require_char"))
        return
    }
    assistImportSide.value = side
}

/**
 * 应用协战导入：源构筑转换为内嵌 setting 写回 assistN；空武器时按来源推荐填入 teamNWeapon 并重算助战 BUFF。
 * @param payload 源构筑与展示名
 */
function applyAssistImport(payload: { source: CharSettings; label: string }): void {
    const side = assistImportSide.value
    if (!side) return
    const weaponKey = side === "assist1" ? "team1Weapon" : "team2Weapon"
    const teamWeaponId = charSettings.value[weaponKey]
    const { assist, weaponId, baseNameFallback } = convertTopSettingsToAssist(
        payload.source,
        charSettings.value[side === "assist1" ? "team1" : "team2"],
        teamWeaponId,
        charSettings.value[side].enabled
    )
    Object.assign(charSettings.value[side], assist)
    const weaponFilled = weaponId > 0 && !(typeof teamWeaponId === "number" && teamWeaponId > 0)
    if (weaponFilled) {
        charSettings.value[weaponKey] = weaponId
        applyTeamBuffChanges([[weaponId, "-"]])
    }
    assistImportSide.value = null
    ui.showSuccessMessage(t("char-build.assist_import_success", { label: payload.label || t("char-build.assist_import") }))
    if (weaponFilled) {
        const weapon = weaponMap.get(weaponId)
        ui.showSuccessMessage(t("char-build.assist_import_weapon_filled", { name: weapon ? gt(weapon.名称) : `#${weaponId}` }))
    }
    if (baseNameFallback) ui.showErrorMessage(t("char-build.assist_import_basename_fallback"))
}
//#endregion

//#region 关联在线协战构筑的懒物化写回（一次性导入）
/**
 * 本地 assistN 为空 loadout 且配置了 `teamNBuild` 关联时，把在线构筑物化写回本地存档。
 * 物化是一次性导入：写回后 assistN 成为本地副本，不再跟随在线构筑更新（要刷新只能
 * 清空后重新关联 / 再导入）；这与分享列表的按需物化共用 `assist-materialize` 同一套转换，
 * 保证编辑页目标卡与分享卡对同一份构筑算出相同的目标值。
 * 竞速护栏：拉取期间用户手动改过 loadout（不再为空）或换了关联时不写回。
 */
watch(
    () =>
        [
            charSettings.value.team1,
            charSettings.value.team1Weapon,
            charSettings.value.team1Build,
            charSettings.value.team1BuildVariant,
            charSettings.value.team2,
            charSettings.value.team2Weapon,
            charSettings.value.team2Build,
            charSettings.value.team2BuildVariant,
            isEmptyAssistSettings(charSettings.value.assist1),
            isEmptyAssistSettings(charSettings.value.assist2),
        ] as const,
    () => {
        const settings = charSettings.value
        for (const side of ["assist1", "assist2"] as const) {
            const link = pendingAssistLink(settings, side)
            if (!link) continue
            void fetchOnlineBuildSettings(link.buildId).then(raw => {
                if (!raw) return
                const current = charSettings.value
                // 拉取期间本地 loadout 已被编辑 / 关联已变更时不写回（一次性导入不覆盖手工配置）
                const currentLink = pendingAssistLink(current, side)
                if (!currentLink || currentLink.buildId !== link.buildId || currentLink.variant !== link.variant) return
                const result = materializeAssistFromRaw(raw, currentLink, current)
                if (!result) return
                Object.assign(current[side], result.assist)
                const weaponKey = side === "assist1" ? "team1Weapon" : "team2Weapon"
                if (result.weaponId > 0 && !(typeof current[weaponKey] === "number" && current[weaponKey] > 0)) {
                    current[weaponKey] = result.weaponId
                    applyTeamBuffChanges([[result.weaponId, "-"]])
                }
            })
        }
    },
    { immediate: true }
)
//#endregion
//#endregion

//#region 升华装备 / 升华天赋（唯一开关 = charSettings.transcend.enabled）
/** 「包含未开放阶段（理论值）」：只影响首次开启 / 全部解锁的天赋默认值 */
const includeUnreleasedStages = useLocalStorage("transcendBuild.includeUnreleasedStages", false)

/** 升华模块开关：开启 = 显示两个 section 并参与计算；关闭 = 隐藏且停用 */
const transcendEnabled = computed(() => charSettings.value.transcend.enabled)

/**
 * 头部 toggle：打开时若尚无天赋投入，按独立页旧默认（可达阶段满级）填充；写操作由 useLocalStorage 自动持久化。
 */
function toggleTranscend(): void {
    const transcend = charSettings.value.transcend
    const next = !transcend.enabled
    if (next && transcend.talentLevels.length === 0) {
        transcend.talentLevels = getUnlockAllTalentLevels([], includeUnreleasedStages.value)
    }
    transcend.enabled = next
}

/** 装备 / 天赋编辑器的宿主 facade：角色与队伍取当前页面，emit 只写 `charSettings.transcend` */
const transcendEditorSettings = computed(() => createTranscendEditorSettings(charSettings.value, selectedCharId.value))

/** 装备词条特效条件勾选（EFFECTS 区）：主控装备中带 `条件勾选` 的暗金 BUFF（武器专属词条按已装配武器准入） */
const gearEffectConditions = computed(() =>
    collectGearEffectConditions({
        transcend: charSettings.value.transcend,
        effectConfig: charSettings.value.effectConfig,
        side: "main",
        charId: selectedCharId.value,
        charElement: charBuild.value.char.属性,
        weaponIds: readWeaponIdsRaw([charSettings.value.meleeWeapon, charSettings.value.rangedWeapon]),
    })
)

/**
 * 写回某侧装备组（只替换 `transcend`，不写 facade 的 loadout 字段）。
 * @param side 构筑位
 * @param group 新装备组
 */
function onTranscendUpdateGear(side: TranscendSlotGroup, group: TranscendGearGroup): void {
    setSideGearGroup(charSettings.value.transcend, side, group)
}

/** 装备短码导入：三组一起替换并同步激活变体 */
function onTranscendReplaceGear(mainGear: TranscendGearGroup, assist1Gear: TranscendGearGroup, assist2Gear: TranscendGearGroup): void {
    const transcend = charSettings.value.transcend
    transcend.mainGear = mainGear
    transcend.assist1Gear = assist1Gear
    transcend.assist2Gear = assist2Gear
    syncActiveGearVariant(transcend)
}

/**
 * 切换装备变体（A/B/C）。
 * @param id 变体 id
 */
function onTranscendSelectGearVariant(id: string): void {
    switchTranscendGearVariant(charSettings.value.transcend, id)
}

/** 以当前装备为模板追加一份变体 */
function onTranscendAddGearVariant(): void {
    addTranscendGearVariant(charSettings.value.transcend)
}

/**
 * 删除装备变体。
 * @param id 变体 id
 */
function onTranscendRemoveGearVariant(id: string): void {
    removeTranscendGearVariant(charSettings.value.transcend, id)
}

/**
 * 写入天赋等级表。
 * @param levels 节点等级 `[talentId, level]`
 */
function onTranscendTalentLevels(levels: [number, number][]): void {
    charSettings.value.transcend.talentLevels = levels
}

/** 天赋全部开关：未满级补满目标口径，已满级清空所有等级（含目标外阶段）；是否启用只由头部 toggle 决定 */
function onTranscendUnlockAll(): void {
    charSettings.value.transcend.talentLevels = toggleAllTalentLevels(
        charSettings.value.transcend.talentLevels,
        includeUnreleasedStages.value
    )
}

/** 宿主完整构筑快照：装备相对收益按 MOD / BUFF / 时间轴合并后的口径计算 */
const transcendGainContext = computed(() =>
    createTranscendGainContext({
        settings: charSettings.value,
        charId: selectedCharId.value,
        inv,
        timeline: charSettings.value.actions?.enable ? getInlineActions() : getTimelineByName(charSettings.value.baseName),
        dataPackKey: dataPackHydrationKey.value,
    })
)

/**
 * 装备动态词缀的构筑求值表：主控构筑常驻收集（内含主控装备与队友作用域词条的受益侧副本）；
 * 协战侧仅在该侧装备含动态词条时构造面板构筑收集。
 * 合并按「协战在前、主控在后」：同 key（队友作用域词条）取主控受益侧口径，与 BUFF 区展示一致。
 */
const gearDynamicValues = computed(() => {
    const tables = []
    const transcend = charSettings.value.transcend
    for (const side of ["assist1", "assist2"] as const) {
        if (!gearGroupHasDynamicAffixes(getTranscendSideGearGroup(transcend, side))) continue
        // 协战位未配角色 / 构造失败返回 null，收集层按空表处理（该侧词条保持表达式原文）
        tables.push(collectGearDynamicValues(createAssistPanelBuild(charSettings.value, side, selectedCharId.value)))
    }
    tables.push(collectGearDynamicValues(charBuild.value))
    return mergeGearDynamicValues(...tables)
})
//#endregion

/**
 * 构筑页展示模式：
 * - simple：简洁模式（全屏 HUD 装配总览，只读，见 CharBuildSimpleView）
 * - pro：专业模式（原有的三栏编辑器）
 * 默认简洁模式，选择结果持久化，刷新后保持用户偏好。
 */
const buildViewMode = useLocalStorage<"simple" | "pro">("char-build-view-mode", "simple")

//#region 表达式字段拖拽 / 放置
/** 拖拽状态：放置目标（目标函数卡 / 自定义变量）由 `BuildTargetPanel` 自行注册，本页只渲染浮动标签与提示条 */
const {
    payload: exprDragPayload,
    floatingPayload: exprFloatingPayload,
    dragging: exprDragging,
    ghostPosition: exprGhostPosition,
    clearExprDrag,
} = useExprDrag()
//#endregion

//#region 额外精通武器
/** 可选的额外精通武器类型：仅匹配角色「额外精通」字段。 */
const extraMasteryOptions = computed(() => {
    dataPackTick.value
    return charExtraExcelWeapon.filter(item => charBuild.value.char.额外精通?.includes(item.名称))
})

/**
 * 当前已选择的额外精通武器条目。
 */
const selectedExtraMastery = computed(() => extraMasteryOptions.value.find(item => item.名称 === charSettings.value.extraMastery) || null)
//#endregion

//#region 目标函数卡（左栏 / 浮动 / 吸附右侧三态）
/** 目标函数卡停靠状态：默认停左栏底部，可浮动或吸附为右侧第三栏 */
const targetDock = ref<TargetDock>("left")

/** 主控表达式草稿非法（不写回）：结果行对应旧提交值，需抑制显示 */
const targetDraftInvalid = ref(false)

/** 三人目标快照 memo：序列化设置与主控构筑实例都相同才复用，避免无关刷新重建协战构筑 */
let targetSnapshotCache: { key: string; mainBuild: CharBuild | null; snapshot: CharTeamSnapshot } | null = null

/** 三人目标快照：主控用页面构筑，协战由 `assistN` 重建；结果与表达式校验共用同一份 */
const charTeamSnapshot = computed(() => {
    if (!isCharBuildReady.value) return null
    const key = `${selectedCharId.value}|${serializeCharSettings(charSettings.value)}`
    const mainBuild = charBuild.value
    if (targetSnapshotCache?.key === key && targetSnapshotCache.mainBuild === mainBuild) return targetSnapshotCache.snapshot
    const snapshot = computeCharTeamSnapshot({
        settings: charSettings.value,
        charId: selectedCharId.value,
        mainBuild,
    })
    targetSnapshotCache = { key, mainBuild, snapshot }
    return snapshot
})

/** 目标面板三侧状态（未就绪时给空状态，模板门后不会渲染） */
const targetSides = computed(() => charTeamSnapshot.value?.settings ?? null)
/** 三侧构筑实例（表达式校验 / 预览） */
const targetSideBuilds = computed(() => charTeamSnapshot.value?.builds ?? null)

/** 目标面板初始构筑位：只跟随左栏当前上下文初始化，不建立双向联动 */
const targetInitialSide = computed<TranscendSlotGroup>(() => {
    const prefix = leftTabKey.value.split(":")[0]
    if (prefix === "assist1" || prefix === "assist2") return prefix
    return "main"
})

/**
 * 目标面板写回：主控表达式先经主控构筑校验，非法时不写回（保持原版口径）并标记草稿非法；
 * 其余字段直接落到 `CharSettings`（localStorage 深监听自动持久化）。
 * @param side 构筑位
 * @param patch 面板补丁
 */
function onTargetPatch(side: TranscendSlotGroup, patch: Partial<TargetSideState>): void {
    if (side === "main" && patch.targetFunction !== undefined) {
        if (isCharBuildReady.value && charBuild.value.validateAST(patch.targetFunction)) {
            targetDraftInvalid.value = true
            return
        }
        targetDraftInvalid.value = false
    }
    applyCharTargetPatch(charSettings.value, side, patch)
    updateCharBuild()
}

/** 召回目标卡：浮动 / 吸附态回到左栏底部 */
function recallTargetCard(): void {
    targetDock.value = "left"
}

/** 结果行标签：数据层统一规则（目标函数卡 / 构筑列表卡 / 顶栏共用），无可用名称时显示「合计」 */
const targetResultLabel = computed(() => getTeamTargetLabel(charSettings.value, selectedCharId.value))

/** 顶栏结果读数：与目标卡结果行同口径（草稿非法且主控参与时不显示旧值） */
const headerResult = computed(() => {
    const snapshot = charTeamSnapshot.value
    if (!snapshot) return null
    const stale = targetDraftInvalid.value && snapshot.settings.main.enabled
    return {
        label: targetResultLabel.value ?? t("transcend-build.mode_total"),
        value: snapshot.total === null || stale ? null : formatDamage(snapshot.total),
    }
})

/** 吸附三栏只在 lg 以上成立（与卡片内的 canDockRight 一致）；缩窄后自动召回，避免三栏挤压缩放主栏 */
const canDockRight = useMediaQuery("(min-width: 1024px)")
watch(canDockRight, value => {
    if (!value && targetDock.value === "right") recallTargetCard()
})

/** 切换角色后草稿标记失效（新角色从自己的提交值重建） */
watch(selectedCharId, () => {
    targetDraftInvalid.value = false
})

/** 切停靠态会重挂载目标面板并丢弃未提交草稿，非法标记随之失效 */
watch(targetDock, () => {
    targetDraftInvalid.value = false
})

/** 吸附态三栏轨道：左右最小宽度按可用宽度 clamp（25%），1024–1359px 下中栏仍恒为可用宽度的一半 */
const TARGET_GRID_COLUMNS = "minmax(min(340px, 25%), 1fr) minmax(0, 2fr) minmax(min(340px, 25%), 1fr)"
const targetGridStyle = computed(() => (targetDock.value === "right" ? { gridTemplateColumns: TARGET_GRID_COLUMNS } : undefined))
//#endregion

const charDetailExpend = ref(true)
const weapon_select_model_show = ref(false)
const weaponDefaultTab = ref("近战")
const monster_select_model_show = ref(false)
const enemyName = computed(() => monsterMap.get(charSettings.value.enemyId)?.n || "")
const newWeaponSelection = ref({ melee: 0, ranged: 0 })

/**
 * 近战/远程武器槽位是否为“未装备”空态（空武器 id 为 0）。
 */
const meleeWeaponEmpty = computed(() => charBuild.value.meleeWeapon?.isEmpty ?? true)
const rangedWeaponEmpty = computed(() => charBuild.value.rangedWeapon?.isEmpty ?? true)

/**
 * 角色详情「灾厄武器」子区的数据源：当前构筑的近战 / 远程武器。
 * 同律武器（LeveledSkillWeapon）没有熔炉字段，inherit 型复用同一把物理武器，故不入列。
 */
const calamityWeaponCandidates = computed(() => [charBuild.value.meleeWeapon, charBuild.value.rangedWeapon])

/**
 * 同律武器是否为 inherit 型且其继承槽位未装备（此时同律面板无属性可展示）。
 */
const skillWeaponInheritBaseEmpty = computed(() => {
    const skillWeapon = charBuild.value.skillWeapon
    if (!skillWeapon?.inherit) return false
    return skillWeapon.inherit === "melee" ? meleeWeaponEmpty.value : rangedWeaponEmpty.value
})

/**
 * 提交武器槽位选择（含卸下装备：id 为 0）。
 * 更换武器后同步处理：
 * 1. 清空被卸下槽位已装备的武器魔之楔（未装备的武器不承载魔之楔）；
 * 2. 剔除两把武器上限定已不匹配的魔之楔（如「锋锐·缠缚」限切割，换成贯穿武器后失效）并提示；
 * 3. 若当前技能属于被卸下的武器，回退到角色主技能，避免残留失效技能。
 * @param melee 近战武器 id（0 表示卸下）
 * @param ranged 远程武器 id（0 表示卸下）
 * @param closeModal 是否同时关闭武器选择弹窗
 */
function commitWeaponSelection(melee: number, ranged: number, closeModal = true) {
    const prevMelee = charSettings.value.meleeWeapon
    const prevRanged = charSettings.value.rangedWeapon
    const prevBaseName = charSettings.value.baseName
    const currentBuild = charBuild.value
    const droppingMelee = melee === 0 && prevMelee !== 0
    const droppingRanged = ranged === 0 && prevRanged !== 0
    const switchingMelee = melee !== prevMelee && !droppingMelee
    const switchingRanged = ranged !== prevRanged && !droppingRanged

    newWeaponSelection.value = { melee, ranged }
    charSettings.value.meleeWeapon = melee
    charSettings.value.rangedWeapon = ranged

    if (droppingMelee || droppingRanged) {
        if (droppingMelee) {
            charSettings.value.meleeMods = Array(8).fill(null)
        }
        if (droppingRanged) {
            charSettings.value.rangedMods = Array(8).fill(null)
        }
        // 在 charBuild 缓存失效前判断当前技能归属（成员判断基于变更前的武器技能列表）
        const wasMeleeSkill = droppingMelee && currentBuild.meleeWeaponSkills.some(skill => skill.名称 === prevBaseName)
        const wasRangedSkill = droppingRanged && currentBuild.rangedWeaponSkills.some(skill => skill.名称 === prevBaseName)
        if (wasMeleeSkill || wasRangedSkill) {
            charSettings.value.baseName = currentBuild.char.技能[0]?.名称 || ""
        }
    }
    // 换武器后按新武器重算限定：不匹配的魔之楔不能留在槽位里继续提供加成
    if (switchingMelee || switchingRanged) {
        const reasonKey =
            switchingMelee && switchingRanged
                ? "char-build.weapon_change_reason_both"
                : switchingMelee
                  ? "char-build.weapon_change_reason_melee"
                  : "char-build.weapon_change_reason_ranged"
        stripIncompatibleMods(reasonKey)
    }
    updateCharBuild()
    if (closeModal) {
        weapon_select_model_show.value = false
    }
}

function handleWeaponSelection(melee: number, ranged: number) {
    commitWeaponSelection(melee, ranged)
}
function applyWeaponSelection() {
    commitWeaponSelection(newWeaponSelection.value.melee, newWeaponSelection.value.ranged)
}

/**
 * 打开武器选择弹窗并定位到指定槽位类型。
 * @param tab 槽位类型（近战/远程）
 */
function openWeaponSelectForSlot(tab: "近战" | "远程") {
    weaponDefaultTab.value = tab
    weapon_select_model_show.value = true
}

function selectEnemy(id: number) {
    charSettings.value.enemyId = id
    updateCharBuild()
    monster_select_model_show.value = false
}

async function shareCharBuild(title: string, desc: string = "") {
    try {
        // 分享 / 上传用分享安全序列化（只带当前激活装备变体），满足服务端 20,000 上限
        const settingsString = serializeCharSettingsForShare(charSettings.value)
        const result = await createBuildMutation({
            input: {
                title,
                desc,
                charId: parseInt(route.params.charId as string),
                charSettings: settingsString,
            },
        })

        if (result) {
            const shareUrl = `${env.endpoint}/char/${route.params.charId}/${result.id}`
            await copyText(shareUrl)
            ui.showSuccessMessage(t("char-build.share_link_copied"))
        }
    } catch (error) {
        ui.showErrorMessage(t("char-build.share_failed"), error instanceof Error ? error.message : t("char-build.unknown_error"))
    }
}
;(globalThis as any).__chapterCounter = 1

let roleCache: DNARoleShowBean | null = null
/**
 * 从游戏同步指定角色/武器的魔之楔数据（含中枢光环）。
 * @param id 角色或武器ID
 * @param isWeapon 是否武器
 * @param isConWeapon 是否同律武器
 * @returns 解析后的魔之楔 [id, 等级] 列表、武器类型与光环ID；失败返回 null
 */
async function fetchGameMods(id: number, isWeapon: boolean, isConWeapon: boolean = false) {
    const dna = await setting.getDNAAPI()
    if (!dna) {
        ui.showErrorMessage(t("chat.needLogin"))
        return null
    }
    if (!roleCache) {
        await setting.startHeartbeat()
        try {
            const res = await dna.defaultRoleForTool()
            if (!res.success || !res.data?.roleInfo.roleShow.roleChars) {
                ui.showErrorMessage(t("char-build.fetch_char_info_failed"))
                return null
            }
            roleCache = res.data.roleInfo.roleShow
        } finally {
            await setting.stopHeartbeat()
        }
    }
    const chars = (roleCache.roleChars || []).reduce(
        (prev, cur) => {
            prev[+cur.charId] = cur
            return prev
        },
        {} as Record<number, DNARoleCharsBean>
    )
    const weapons = [...(roleCache.closeWeapons || []), ...(roleCache.langRangeWeapons || [])].reduce(
        (prev, cur) => {
            prev[+cur.weaponId] = cur
            return prev
        },
        {} as Record<number, DNAWeaponBean>
    )

    if (isWeapon || isConWeapon) {
        if (!weapons[id]) {
            ui.showErrorMessage(t("char-build.unavailable_weapon"))
            return null
        }
        const weapon = await dna.getWeaponDetail(id, weapons[id].weaponEid)
        if (!weapon.success || !weapon.data) {
            ui.showErrorMessage(t("char-build.fetch_weapon_info_failed"))
            return null
        }
        return {
            mods: reorderGameStyleModes(weapon.data.weaponDetail.modes)
                .slice(0, 8)
                .map(m => {
                    try {
                        if (!m?.id) return null
                        const mod = LeveledModHelper.fromId(+m.id, inv.getModLv(+m.id))
                        return [+m.id, mod.等级] as [number, number]
                    } catch {
                        return null
                    }
                }),
            weaponType: LeveledWeaponHelper.fromId(id).类型,
            auraMod: undefined,
        }
    }

    if (!chars[id]) {
        ui.showErrorMessage(t("char-build.unavailable_char"))
        return null
    }
    const char = await dna.getRoleDetail(id, chars[id].charEid)
    if (!char.success || !char.data) {
        ui.showErrorMessage(t("char-build.fetch_char_info_failed"))
        return null
    }
    const reorderedModes = reorderGameStyleModes(char.data.charDetail.modes)
    return {
        mods: reorderedModes
            .map(m => {
                try {
                    if (!m?.id) return null
                    const mod = LeveledModHelper.fromId(+m.id, m.level)
                    return [+m.id, mod.等级] as [number, number]
                } catch {
                    return null
                }
            })
            .slice(0, 8),
        weaponType: undefined,
        auraMod: reorderedModes[8]?.id ? +reorderedModes[8].id : undefined,
    }
}

/**
 * 用整份槽位替换当前激活变体在指定类型下的槽位（长度补齐到该类型的固定槽位数）。
 * @param type 槽位类型
 * @param slots 新的槽位列表
 */
function replaceActiveModSlots(type: ModSlotType, slots: ([number, number] | null)[]) {
    const target = activeModSlots(type)
    const padded = Array.from({ length: MOD_SLOT_COUNTS[type] }, (_, index) => slots[index] ?? null)
    target.splice(0, target.length, ...padded)
}

/**
 * 从游戏同步魔之楔到 MODS 区当前上下文（写入该上下文激活的变体）。
 * @param id 角色或武器 id
 * @param isWeapon 是否武器
 * @param isConWeapon 是否同律武器
 */
async function syncModFromGame(id: number, isWeapon: boolean, isConWeapon: boolean = false) {
    const data = await fetchGameMods(id, isWeapon, isConWeapon)
    if (!data) return
    if (isWeapon || isConWeapon) {
        if (data.weaponType === "近战") replaceActiveModSlots("近战", data.mods)
        else if (data.weaponType === "远程") replaceActiveModSlots("远程", data.mods)
    } else {
        replaceActiveModSlots("角色", data.mods)
        if (data.auraMod) setActiveAuraMod(data.auraMod)
    }
    updateCharBuild()
    localStorage.setItem(`build.${selectedCharId.value}`, serializeCharSettings(charSettings.value))
    ui.showSuccessMessage(t("char-build.sync_success"))
}

/** 从游戏同步 MODS 区当前上下文（主控 / 协战）的魔之楔与中枢 */
function syncContextMods(): void {
    if (modSide.value === "main") {
        if (modType.value === "角色") void syncModFromGame(charBuild.value.char.id, false)
        else if (modType.value === "同律") void syncModFromGame(charBuild.value.char.id, false, true)
        else {
            const weapon = modType.value === "近战" ? charBuild.value.meleeWeapon : charBuild.value.rangedWeapon
            if (!weapon.isEmpty) void syncModFromGame(weapon.id, true)
        }
        return
    }
    const facade = assistFacades.value[modSide.value]
    if (modType.value === "角色") {
        if (facade.charId > 0) void syncModFromGame(facade.charId, false)
        return
    }
    const weaponId = facade.meleeWeapon || facade.rangedWeapon
    if (weaponId > 0) void syncModFromGame(weaponId, true)
}

/**
 * 导入码持有者与当前协战选择不一致且用户选择「替换」时，把协战角色 / 单武器换成代码持有者。
 * @param owner 代码持有者
 */
function replaceAssistModOwner(owner: { flag: "C" | "W"; id: number }): void {
    const side = modSide.value
    if (side === "main") return
    if (owner.flag === "C") {
        selectAssistChar(side, owner.id)
        return
    }
    const melee = weaponMap.get(owner.id)?.类型[0] === "近战"
    updateAssistLoadout(side, melee ? { meleeWeapon: owner.id, rangedWeapon: 0 } : { meleeWeapon: 0, rangedWeapon: owner.id })
}
</script>

<template>
    <!-- 数据就绪前整页不求值：简洁/专业视图、全部弹窗（含常挂载的 AutoBuild）都挂在
         isCharBuildReady 门后，所有构筑 API 消费只在门后发生。真无数据形态（未安装数据包）
         落到 fallback；DD2 直读形态与已水合形态都有数据，不会进这里。 -->
    <div v-if="!isCharBuildReady" class="flex h-full flex-col items-center justify-center gap-2">
        <span class="loading loading-spinner loading-md" />
        <span class="text-sm text-base-content/60">{{
            dataPackBootstrapLoading ? t("ai.loading") : t("startup-modal.pack_install_hint")
        }}</span>
    </div>
    <template v-else>
        <!-- Tour 组件 -->
        <VTour
            ref="tour"
            :steps="steps"
            :button-labels="buttonLabels"
            backdrop
            highlight
            no-scroll
            @on-tour-step="handleTourStep"
            @on-tour-end="tourStore.markTourCompleted('char-build')"
        />

        <!-- 表达式字段拖拽 / 放置：浮动标签（内容 = 将要插入的字符串，跟随指针）+ 触控抓起的提示条（挂到 body，避免被滚动容器裁剪） -->
        <Teleport to="body">
            <div
                v-if="exprFloatingPayload"
                data-expr-float
                class="pointer-events-none fixed z-10000 rounded-xs border border-primary/50 bg-base-100/95 px-2 py-1 text-xs font-semibold whitespace-nowrap text-primary shadow-lg"
                :style="{ left: `${exprGhostPosition.x + 14}px`, top: `${exprGhostPosition.y + 16}px` }"
            >
                {{ exprFloatingPayload.expr }}
            </div>
            <div
                v-if="exprDragPayload && !exprDragging"
                data-expr-armed-hint
                class="fixed bottom-4 left-1/2 z-10000 flex -translate-x-1/2 items-center gap-2 rounded-xs border border-primary/40 bg-base-100/95 px-3 py-1.5 text-xs text-base-content shadow-lg"
            >
                <Icon icon="ri:drag-move-line" class="size-3.5 shrink-0 text-primary" />
                <span>{{ t("char-build.drag_field_armed", { name: exprDragPayload.label }) }}</span>
                <button type="button" class="cursor-pointer font-semibold text-primary hover:underline" @click="clearExprDrag">
                    {{ t("取消") }}
                </button>
            </div>
        </Teleport>

        <dialog class="modal" :class="{ 'modal-open': simulator_model_show }">
            <div class="modal-box w-11/12 max-w-6xl border border-base-content/15 bg-base-100/90 backdrop-blur-md p-0">
                <GameSimulator v-if="simulator_model_show" :char-build="charBuild" />
            </div>
            <div class="modal-backdrop" @click="simulator_model_show = false" />
        </dialog>
        <dialog class="modal" :class="{ 'modal-open': autobuild_model_show }" @close="newBuild = undefined; newGear = {}">
            <div class="modal-box w-11/12 max-w-6xl border border-base-content/15 bg-base-100/90 backdrop-blur-md">
                <AutoBuild v-if="autobuild_model_show" :update="autobuild_model_show" :char-build="charBuild" :char-id="selectedCharId" :settings="charSettings" @change="newBuild = $event" @gear="onAutoBuildGear" />
                <div class="modal-action">
                    <form class="flex justify-end gap-2" method="dialog">
                        <button class="btn btn-primary" @click="applyAutobuild">
                            {{ t("应用") }}
                        </button>
                        <button class="btn" @click="autobuild_model_show = false">
                            {{ t("取消") }}
                        </button>
                    </form>
                </div>
            </div>
            <div class="modal-backdrop" @click="autobuild_model_show = false" />
        </dialog>
        <dialog class="modal" :class="{ 'modal-open': weapon_select_model_show }">
            <div class="modal-box w-11/12 max-w-6xl border border-base-content/15 bg-base-100/90 backdrop-blur-md p-0">
                <WeaponListView
                    v-if="weapon_select_model_show"
                    :char-build="charBuild"
                    :default-tab="weaponDefaultTab"
                    :melee="charSettings.meleeWeapon"
                    :ranged="charSettings.rangedWeapon"
                    :use-global="charSettings.useGlobal"
                    :char-settings="charSettings"
                    @change="handleWeaponSelection"
                />
                <div class="modal-action">
                    <form class="flex justify-end gap-2" method="dialog">
                        <button class="btn btn-primary" @click="applyWeaponSelection">
                            {{ t("应用") }}
                        </button>
                        <button class="btn" @click="weapon_select_model_show = false">
                            {{ t("取消") }}
                        </button>
                    </form>
                </div>
            </div>
            <div class="modal-backdrop" @click="weapon_select_model_show = false" />
        </dialog>
        <dialog class="modal" :class="{ 'modal-open': monster_select_model_show }">
            <div class="modal-box w-11/12 max-w-6xl border border-base-content/15 bg-base-100/90 backdrop-blur-md p-0">
                <MonsterListView
                    v-if="monster_select_model_show"
                    :selected-id="charSettings.enemyId"
                    :level="charSettings.enemyLevel"
                    @select="selectEnemy"
                />
                <div class="modal-action">
                    <button class="btn" @click="monster_select_model_show = false">{{ t("common.close") }}</button>
                </div>
            </div>
            <div class="modal-backdrop" @click="monster_select_model_show = false" />
        </dialog>
        <!-- 配装分享弹窗 -->
        <DialogModel v-model="share_model_show" @submit="confirmShare">
            <div class="space-y-4">
                <SectionHeader no-animate compact kicker="SHARE" :title="t('char-build.share_build')" />
                <div>
                    <label class="label" for="share-title">
                        <span class="label-text">{{ t("char-build.title") }}</span>
                    </label>
                    <input
                        id="share-title"
                        v-model="share_title"
                        type="text"
                        class="w-full rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                        :placeholder="t('char-build.enter_title')"
                        maxlength="50"
                    />
                </div>
                <div>
                    <label class="label" for="share-desc">
                        <span class="label-text">{{ t("char-build.description") }}</span>
                    </label>
                    <textarea
                        id="share-desc"
                        v-model="share_desc"
                        class="w-full rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary resize-none py-1"
                        :placeholder="t('char-build.enter_description')"
                        rows="3"
                        maxlength="2000"
                    ></textarea>
                </div>
            </div>
        </DialogModel>
        <!-- 简洁模式：独立的全屏 HUD 装配总览（默认），与专业模式互斥渲染 -->
        <CharBuildSimpleView
            v-if="buildViewMode === 'simple'"
            :char-build="charBuild"
            :attributes="attributes"
            :char-settings="charSettings"
            :char-name="selectedChar"
            @switch-mode="buildViewMode = 'pro'"
            @use-build="applyLoadedSettings"
        />
        <div v-else data-agent-scope="page" data-agent-page="char-build" class="h-full flex flex-col relative">
            <!-- 背景图 -->
            <div
                class="pointer-events-none absolute inset-0 opacity-40"
                :style="{ backgroundImage: `url(${charBuild.char.bustUrl})`, backgroundSize: 'cover', backgroundPosition: 'center' }"
            />
            <div class="pointer-events-none absolute inset-0 bg-linear-to-b from-base-100/10 via-transparent to-base-100/50" aria-hidden="true" />
            <!-- 顶栏（layout 级，无外边距）：身份 · 实时结果 · 分组工具栏 -->
            <header
                data-tour="top-actions"
                data-agent-exclude="chrome"
                class="relative z-30 flex-none border-b border-base-content/15 bg-base-100/55 backdrop-blur-md"
            >
                <span class="pointer-events-none absolute inset-x-0 bottom-0 h-px bg-linear-to-r from-primary/60 via-primary/10 to-transparent" aria-hidden="true" />
                <div class="flex min-w-0 items-center gap-3 px-2 py-1.5 sm:px-3">
                    <div class="flex min-w-0 flex-1 items-center gap-2.5">
                        <div class="relative shrink-0">
                            <ImageFallback
                                :src="charBuild.char.url"
                                :alt="gt(selectedChar)"
                                class="size-9 rounded-xs border border-base-content/15 object-cover object-top"
                            >
                                <Icon icon="ri:user-line" class="size-9 opacity-40" />
                            </ImageFallback>
                            <img
                                v-if="charBuild.char.属性"
                                :src="LeveledChar.elementUrl(charBuild.char.属性)"
                                :alt="t(charBuild.char.属性 + '属性')"
                                class="absolute -right-1.5 -bottom-1 h-5 w-2.5 object-cover drop-shadow"
                            />
                        </div>
                        <div class="min-w-0">
                            <h1 class="truncate text-sm leading-tight font-bold">
                                {{ t(selectedChar) || t("char-build.title") }}
                            </h1>
                            <div class="mt-0.5 flex items-center gap-1.5">
                                <span class="border border-base-content/20 px-1 font-mono text-[0.5625rem] leading-3.5 tracking-wider text-base-content/55">
                                    LV.<span class="font-orbitron">{{ charSettings.charLevel }}</span>
                                </span>
                                <span
                                    v-if="transcendEnabled"
                                    class="border border-primary/40 bg-primary/10 px-1 font-mono text-[0.5625rem] leading-3.5 tracking-wider text-primary"
                                    >TRANSCEND</span
                                >
                            </div>
                        </div>
                        <div
                            v-if="headerResult"
                            data-build-result
                            class="ml-2 hidden min-w-0 items-center gap-2.5 border-l border-base-content/15 pl-3 md:flex"
                            :title="t('char-build.target_function')"
                        >
                            <Icon icon="ri:crosshair-2-line" class="size-4 shrink-0 text-primary/70" />
                            <div class="min-w-0">
                                <div class="truncate text-[0.625rem] leading-tight text-base-content/50">{{ headerResult.label }}</div>
                                <div class="font-orbitron text-base leading-tight font-bold text-primary">
                                    {{ headerResult.value ?? "—" }}
                                </div>
                            </div>
                        </div>
                    </div>
                    <!-- xs：工具栏限宽 + 横向滚动；sm+：按内容换行。按钮按用途分组，名称走 title -->
                    <div
                        class="flex min-w-0 max-w-[60%] shrink-0 flex-nowrap items-center gap-1 overflow-x-auto sm:max-w-none sm:flex-wrap sm:overflow-visible"
                    >
                        <button
                            data-agent="toggle-transcend"
                            data-agent-allow
                            class="btn btn-xs not-xl:btn-square shrink-0"
                            :class="transcendEnabled ? 'border-primary/50 bg-primary/15 text-primary' : 'btn-ghost'"
                            :title="t('transcend-build.enabled')"
                            :aria-pressed="transcendEnabled"
                            @click="toggleTranscend"
                        >
                            <Icon icon="ri:sparkling-line" class="size-3.5" />
                            <span class="hidden xl:inline">{{ t("transcend-build.enabled") }}</span>
                        </button>
                        <button
                            class="btn btn-xs btn-square btn-ghost shrink-0"
                            :title="t('char-build.switch_to_simple')"
                            @click="buildViewMode = 'simple'"
                        >
                            <Icon icon="ri:focus-3-line" class="size-3.5" />
                        </button>
                        <button
                            class="btn btn-xs btn-square btn-ghost shrink-0"
                            data-tour="tour-button"
                            :title="t('char-build.tour')"
                            @click="tour?.startTour()"
                        >
                            <Icon icon="ri:question-line" class="size-3.5" />
                        </button>
                        <span class="mx-1 h-4 w-px shrink-0 bg-base-content/15" aria-hidden="true" />
                        <button
                            v-if="['黎瑟', '赛琪'].includes(selectedChar)"
                            class="btn btn-xs btn-square btn-ghost shrink-0"
                            :title="t('char-build.simulator')"
                            @click="simulator_model_show = true"
                        >
                            <Icon icon="ri:game-line" class="size-3.5" />
                        </button>
                        <button
                            class="btn btn-xs btn-square btn-ghost shrink-0"
                            :title="t('build-compare.title')"
                            @click="$router.push('/char-build-compare')"
                        >
                            <Icon icon="ri:bar-chart-line" class="size-3.5" />
                        </button>
                        <button
                            data-agent="open-auto-build"
                            data-agent-allow
                            class="btn btn-xs shrink-0 gap-1 border-primary/40 text-primary hover:bg-primary/10"
                            :title="t('char-build.auto_build')"
                            @click="autobuild_model_show = true"
                        >
                            <Icon icon="ri:robot-2-line" class="size-3.5" />
                            <span class="hidden xl:inline">{{ t("char-build.auto_build") }}</span>
                        </button>
                        <span class="mx-1 h-4 w-px shrink-0 bg-base-content/15" aria-hidden="true" />
                        <button class="btn btn-xs btn-square btn-ghost shrink-0" :title="t('char-build.share')" @click="openShareModal">
                            <Icon icon="ri:share-line" class="size-3.5" />
                        </button>
                        <OpenInAppButton
                            kind="build"
                            :id="route.params.buildId"
                            class="btn btn-xs btn-square btn-ghost shrink-0"
                            icon-class="size-3.5"
                        >
                            <span class="sr-only">{{ t("deep-link.open_in_app") }}</span>
                        </OpenInAppButton>
                        <button class="btn btn-xs btn-square btn-ghost shrink-0" :title="t('char-build.reset_config')" @click="resetConfig">
                            <Icon icon="ri:refresh-line" class="size-3.5" />
                        </button>
                        <Popover v-model="saveProjectOpen" as-child align="end" content-class="sm:w-96">
                            <button type="button" class="btn btn-xs btn-primary shrink-0 gap-1" :title="t('char-build.save_project')">
                                <Icon icon="ri:save-fill" class="size-3.5" />
                                <span class="hidden lg:inline">{{ t("char-build.save_project") }}</span>
                            </button>
                            <template #content>
                                <div class="space-y-3">
                                    <SectionHeader no-animate compact kicker="PROJECTS" :title="t('char-build.save_project')" />
                                    <ul v-if="charProject.projects.length > 0" class="max-h-[60vh] space-y-1 overflow-y-auto">
                                        <li
                                            v-for="(project, index) in charProject.projects"
                                            :key="project.name"
                                            class="group relative flex items-center gap-2 rounded-xs border px-2.5 py-1.5 transition-colors duration-150"
                                            :class="project.name === charProject.selected ? 'border-primary/40 bg-primary/10' : 'border-base-content/10 bg-base-content/3 hover:border-primary/30'"
                                        >
                                            <span
                                                class="font-orbitron w-5 shrink-0 text-[0.6875rem]"
                                                :class="project.name === charProject.selected ? 'text-primary' : 'text-base-content/35'"
                                                >{{ String(index + 1).padStart(2, "0") }}</span
                                            >
                                            <input
                                                v-if="editingProjectIndex === index"
                                                :id="`char-project-name-input-${index}`"
                                                v-model="editProjectName"
                                                class="w-24 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-0.5 text-sm outline-none transition-colors duration-150 focus:border-primary sm:w-36"
                                                @blur="finishEditProjectName"
                                                @keyup.enter="finishEditProjectName"
                                                @keyup.escape="editingProjectIndex = -1"
                                            />
                                            <span
                                                v-else
                                                class="min-w-0 cursor-pointer truncate text-sm font-medium transition-colors duration-150 hover:text-primary"
                                                :class="{ 'text-primary': project.name === charProject.selected }"
                                                :title="t('char-build.click_to_load')"
                                                @click="loadConfigByIndex(index); saveProjectOpen = false"
                                            >
                                                {{ project.name }}
                                            </span>
                                            <div
                                                class="ml-auto btn btn-xs btn-ghost btn-square border-0"
                                                :title="t('char-build.rename')"
                                                @click="renameProject(index)"
                                            >
                                                <Icon icon="ri:pencil-fill" class="size-3.5" />
                                            </div>
                                            <div
                                                class="btn btn-xs btn-ghost btn-square border-0"
                                                :title="t('char-build.save')"
                                                @click="saveConfig(index)"
                                            >
                                                <Icon icon="ri:save-fill" class="size-3.5" />
                                            </div>
                                            <div
                                                class="btn btn-xs btn-ghost btn-square border-0 hover:text-error"
                                                :title="t('common.delete')"
                                                @click="deleteProject(index)"
                                            >
                                                <Icon icon="ri:delete-bin-2-fill" class="size-3.5" />
                                            </div>
                                        </li>
                                    </ul>
                                    <div
                                        v-else
                                        class="flex items-center gap-2 rounded-xs border border-dashed border-base-content/15 px-3 py-2.5 text-xs text-base-content/50"
                                    >
                                        <Icon icon="ri:save-fill" class="size-4 shrink-0 opacity-50" />
                                        {{ t("char-build.no_saved_projects") }}
                                    </div>
                                    <div class="flex flex-wrap gap-2 border-t border-base-content/10 pt-3">
                                        <button class="btn btn-primary btn-sm flex-1 min-w-20" @click="addProject(); saveProjectOpen = false">
                                            {{ t("char-build.new_project") }}
                                        </button>
                                        <button class="btn btn-sm flex-1 min-w-20" @click="copyBuildToClipboard(); saveProjectOpen = false">
                                            {{ t("char-build.copy_to_clipboard") }}
                                        </button>
                                        <button class="btn btn-sm flex-1 min-w-20" @click="importBuildFromClipboard(); saveProjectOpen = false">
                                            {{ t("char-build.import_from_clipboard") }}
                                        </button>
                                    </div>
                                </div>
                            </template>
                        </Popover>
                    </div>
                </div>
            </header>
            <div
                class="flex-1 flex flex-col overflow-y-auto sm:overflow-hidden"
                :class="targetDock === 'right' ? 'lg:grid lg:grid-rows-[minmax(0,1fr)]' : 'sm:flex-row'"
                :style="targetGridStyle"
                :data-char-layout="targetDock === 'right' ? 'three-column' : 'two-column'"
                @scroll.capture.passive="onMainScroll"
            >
                <!-- 侧边栏 -->
                <ScrollArea
                    id="char-build-scroll1"
                    data-agent-scope="sidebar"
                    data-char-column="left"
                    class="flex-none"
                    :class="targetDock === 'right' ? 'lg:w-auto min-w-0' : 'sm:w-92'"
                >
                    <div class="m-2 flex flex-col gap-4">
                        <!-- 两行页签：主控 5 个（角色 / 近战 / 远程 / 同律 / 额外精通），协战各 3 个 -->
                        <BuildTabRows data-tour="char-tabs" :rows="charTabRows" :active-key="leftTabKey" @select="selectLeftTab" />
                        <!-- 角色 -->
                        <div
                            v-if="leftTabKey === 'main:char'"
                            data-char-tab-panel="main-char"
                            class="rounded-xs border border-base-content/10 bg-base-100/60 backdrop-blur-sm shadow-sm p-3 space-y-3"
                        >
                            <SectionHeader kicker="CHARACTER" :title="t(selectedChar) || t('char-build.title')" no-animate compact>
                                <template #trailing>
                                    <span class="font-orbitron text-sm font-semibold text-primary">Lv. {{ charSettings.charLevel }}</span>
                                </template>
                            </SectionHeader>
                            <div class="flex items-center gap-3 px-1">
                                <span class="w-10 shrink-0 font-mono text-[0.625rem] tracking-[0.2em] text-base-content/40 uppercase">LV</span>
                                <input v-model.number="charSettings.charLevel" type="range" class="range range-primary range-xs flex-1" min="1" max="80" step="1" />
                            </div>
                            <!-- 词条：collapse-content 自带 overflow: clip，会裁掉高亮行的 outline/阴影；用 overflow-clip-margin 外扩裁剪边界（负 margin 会让透明盒压住上方滑条与下方箭头的点击区） -->
                            <div class="collapse" :class="{ 'collapse-open': charDetailExpend }">
                                <div class="space-y-px collapse-content p-0 [overflow-clip-margin:12px]">
                                    <BuildAttrPanel :attributes="attributes" :char-build="charBuild" :resonance-gain="charSettings.resonanceGain" :source-names="sourceSideNames" />
                                </div>
                            </div>
                            <button
                                type="button"
                                class="flex w-full cursor-pointer items-center justify-center gap-1 rounded-xs border border-dashed border-base-content/15 py-1 text-[0.6875rem] text-base-content/50 transition-colors duration-150 hover:border-primary/40 hover:text-primary"
                                :aria-expanded="charDetailExpend"
                                @click="charDetailExpend = !charDetailExpend"
                            >
                                {{ charDetailExpend ? t("view.collapse") : t("view.expand") }}
                                <Icon icon="ri:arrow-down-s-line" class="size-4 transition-transform duration-200" :class="{ 'rotate-180': charDetailExpend }" />
                            </button>
                            <!-- 技能选择 -->
                            <div data-tour="skill-select">
                                <SkillTabs
                                    :skills="charBuild.charSkills"
                                    :selected-skill-name="charSettings.baseName"
                                    @select="charSettings.baseName = $event"
                                />
                            </div>
                            <div v-if="selectedSkillLevelIndex !== -1" class="flex items-center gap-3 px-1">
                                <span class="w-10 shrink-0 font-mono text-[0.625rem] tracking-[0.2em] text-base-content/40 uppercase">SKILL</span>
                                <input
                                    v-model.number="currentSkillLevel"
                                    type="range"
                                    class="range range-primary range-xs flex-1"
                                    :min="CHAR_SKILL_LEVEL_MIN"
                                    :max="SKILL_LEVEL_UI_MAX"
                                    step="1"
                                />
                                <span class="min-w-12 shrink-0 text-right font-orbitron text-[0.8125rem] font-semibold whitespace-nowrap text-primary">Lv. {{ currentSkillLevel }}</span>
                            </div>
                            <SkillFields
                                :skill="charBuild.selectedSkill"
                                :selected-identifiers="charBuild.getIdentifierNames(charBuild.targetFunction)"
                                :char-build="charBuild"
                                :attributes="attributes"
                            />
                        </div>

                        <!-- 武器 -->
                        <WeaponTab
                            v-if="leftTabKey === 'main:melee' && !meleeWeaponEmpty"
                            data-char-tab-panel="main-melee"
                            v-model:model-show="weapon_select_model_show"
                            @open-weapon-select="weaponDefaultTab = '近战'"
                            wkey="melee"
                            :char-build="charBuild"
                            :attributes="attributes"
                        />
                        <!-- 近战武器空槽：与已装备卡片一致的“点击名称+切换图标”换装入口 -->
                        <div
                            v-else-if="leftTabKey === 'main:melee'"
                            data-char-tab-panel="main-melee"
                            class="rounded-xs border border-dashed border-base-content/25 bg-base-100/50 backdrop-blur-sm p-3 space-y-3"
                        >
                            <SectionHeader no-animate compact>
                                <template #title>
                                    <div
                                        class="flex min-w-0 cursor-pointer items-center gap-1.5 text-lg font-semibold text-base-content/70 transition-colors duration-150 hover:text-primary"
                                        :title="t('char-build.equip_weapon', { slot: t('近战') })"
                                        @click="openWeaponSelectForSlot('近战')"
                                    >
                                        <span class="truncate">{{ t("近战") }} · {{ t("char-build.weapon_slot_not_equipped") }}</span>
                                        <Icon icon="ri:exchange-line" class="h-4 w-4 shrink-0 text-primary" />
                                    </div>
                                </template>
                            </SectionHeader>
                            <p class="flex items-start gap-2 text-xs text-base-content/50"><Icon icon="ri:sword-line" class="mt-0.5 size-3.5 shrink-0 opacity-60" />{{ t("char-build.weapon_slot_empty_desc") }}</p>
                        </div>
                        <WeaponTab
                            v-if="leftTabKey === 'main:ranged' && !rangedWeaponEmpty"
                            data-char-tab-panel="main-ranged"
                            v-model:model-show="weapon_select_model_show"
                            @open-weapon-select="weaponDefaultTab = '远程'"
                            wkey="ranged"
                            :char-build="charBuild"
                            :attributes="attributes"
                        />
                        <!-- 远程武器空槽：与已装备卡片一致的“点击名称+切换图标”换装入口 -->
                        <div
                            v-else-if="leftTabKey === 'main:ranged'"
                            data-char-tab-panel="main-ranged"
                            class="rounded-xs border border-dashed border-base-content/25 bg-base-100/50 backdrop-blur-sm p-3 space-y-3"
                        >
                            <SectionHeader no-animate compact>
                                <template #title>
                                    <div
                                        class="flex min-w-0 cursor-pointer items-center gap-1.5 text-lg font-semibold text-base-content/70 transition-colors duration-150 hover:text-primary"
                                        :title="t('char-build.equip_weapon', { slot: t('远程') })"
                                        @click="openWeaponSelectForSlot('远程')"
                                    >
                                        <span class="truncate">{{ t("远程") }} · {{ t("char-build.weapon_slot_not_equipped") }}</span>
                                        <Icon icon="ri:exchange-line" class="h-4 w-4 shrink-0 text-primary" />
                                    </div>
                                </template>
                            </SectionHeader>
                            <p class="flex items-start gap-2 text-xs text-base-content/50"><Icon icon="ri:sword-line" class="mt-0.5 size-3.5 shrink-0 opacity-60" />{{ t("char-build.weapon_slot_empty_desc") }}</p>
                        </div>
                        <WeaponTab
                            v-if="leftTabKey === 'main:skillweapon' && !skillWeaponInheritBaseEmpty"
                            data-char-tab-panel="main-skillweapon"
                            wkey="skill"
                            :char-build="charBuild"
                            :attributes="attributes"
                        />
                        <!-- 同律武器继承槽位为空：保持同卡片头部点击切换继承武器 -->
                        <div
                            v-else-if="leftTabKey === 'main:skillweapon'"
                            data-char-tab-panel="main-skillweapon"
                            class="rounded-xs border border-dashed border-base-content/25 bg-base-100/50 backdrop-blur-sm p-3 space-y-3"
                        >
                            <SectionHeader no-animate compact>
                                <template #title>
                                    <div
                                        class="flex min-w-0 cursor-pointer items-center gap-1.5 text-lg font-semibold text-base-content/70 transition-colors duration-150 hover:text-primary"
                                        :title="
                                        charBuild.skillWeapon?.inherit
                                            ? t('char-build.equip_weapon', {
                                                  slot: t(charBuild.skillWeapon.inherit === 'melee' ? '近战' : '远程'),
                                              })
                                            : undefined
                                    "
                                        @click="
                                        charBuild.skillWeapon?.inherit
                                            ? openWeaponSelectForSlot(charBuild.skillWeapon.inherit === 'melee' ? '近战' : '远程')
                                            : undefined
                                    "
                                    >
                                        <span class="truncate">{{ t("同律") }} · {{ t("char-build.weapon_slot_not_equipped") }}</span>
                                        <Icon
                                            v-if="charBuild.skillWeapon?.inherit"
                                            icon="ri:exchange-line"
                                            class="h-4 w-4 shrink-0 text-primary"
                                        />
                                    </div>
                                </template>
                            </SectionHeader>
                            <p class="flex items-start gap-2 text-xs text-base-content/50"><Icon icon="ri:sword-line" class="mt-0.5 size-3.5 shrink-0 opacity-60" />{{ t("char-build.skill_weapon_empty_desc") }}</p>
                        </div>

                        <!-- 主控额外精通（替代页签行尾的加号圆钮） -->
                        <CharExtraMasteryPanel
                            v-if="leftTabKey === 'main:extra'"
                            :char-id="charBuild.char.id"
                            :value="charSettings.extraMastery"
                            @update:value="charSettings.extraMastery = $event"
                        />

                        <!-- 协战一：角色 / 武器 / 额外精通 -->
                        <CharAssistPanel
                            v-if="leftTabKey === 'assist1:char'"
                            side="assist1"
                            :loadout="assistFacades.assist1"
                            :char-skills="activeAssistSkills"
                            :char-build="activeAssistBuild"
                            :attributes="activeAssistAttributes"
                            :resonance-gain="charSettings.resonanceGain"
                            :source-names="sourceSideNames"
                            :exclude-ids="getAssistExcludeIds('assist1')"
                            @update="updateAssistLoadout('assist1', $event)"
                            @select-char="selectAssistChar('assist1', $event)"
                            @import="openAssistImport('assist1')"
                        />
                        <CharAssistWeaponPanel
                            v-else-if="leftTabKey === 'assist1:weapon'"
                            :loadout="assistFacades.assist1"
                            :char-build="activeAssistBuild"
                            :attributes="activeAssistAttributes"
                            :resonance-gain="charSettings.resonanceGain"
                            :source-names="sourceSideNames"
                            @update="updateAssistLoadout('assist1', $event)"
                        />
                        <CharExtraMasteryPanel
                            v-else-if="leftTabKey === 'assist1:extra'"
                            :char-id="assistFacades.assist1.charId"
                            :value="assistFacades.assist1.extraMastery"
                            @update:value="updateAssistLoadout('assist1', { extraMastery: $event })"
                        />

                        <!-- 协战二：角色 / 武器 / 额外精通 -->
                        <CharAssistPanel
                            v-if="leftTabKey === 'assist2:char'"
                            side="assist2"
                            :loadout="assistFacades.assist2"
                            :char-skills="activeAssistSkills"
                            :char-build="activeAssistBuild"
                            :attributes="activeAssistAttributes"
                            :resonance-gain="charSettings.resonanceGain"
                            :source-names="sourceSideNames"
                            :exclude-ids="getAssistExcludeIds('assist2')"
                            @update="updateAssistLoadout('assist2', $event)"
                            @select-char="selectAssistChar('assist2', $event)"
                            @import="openAssistImport('assist2')"
                        />
                        <CharAssistWeaponPanel
                            v-else-if="leftTabKey === 'assist2:weapon'"
                            :loadout="assistFacades.assist2"
                            :char-build="activeAssistBuild"
                            :attributes="activeAssistAttributes"
                            :resonance-gain="charSettings.resonanceGain"
                            :source-names="sourceSideNames"
                            @update="updateAssistLoadout('assist2', $event)"
                        />
                        <CharExtraMasteryPanel
                            v-else-if="leftTabKey === 'assist2:extra'"
                            :char-id="assistFacades.assist2.charId"
                            :value="assistFacades.assist2.extraMastery"
                            @update:value="updateAssistLoadout('assist2', { extraMastery: $event })"
                        />

                        <!-- 目标函数卡：停靠左栏 / 浮动 / 吸附右侧第三栏三态，内容由 FloatingTargetCard 提供 -->
                        <FloatingTargetCard
                            v-if="targetDock === 'left' && targetSides && targetSideBuilds && charTeamSnapshot"
                            :sides="targetSides"
                            :side-builds="targetSideBuilds"
                            :snapshot="charTeamSnapshot"
                            :result-label="targetResultLabel"
                            :dock="targetDock"
                            :initial-side="targetInitialSide"
                            :draft-invalid="targetDraftInvalid"
                            @update:dock="targetDock = $event"
                            @update-loadout="onTargetPatch"
                            @recall="recallTargetCard"
                        />
                        <!-- 目标卡已浮动 / 已吸附：左栏留一行占位，点击召回 -->
                        <button
                            v-else-if="targetDock !== 'left'"
                            type="button"
                            data-target-recall-placeholder
                            data-tour="target-function"
                            data-agent="target-function"
                            :data-target-dock="targetDock"
                            class="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xs border border-dashed border-base-content/25 bg-base-100/50 px-3 py-2 text-left text-sm text-base-content/60 backdrop-blur-sm transition-colors duration-150 hover:border-primary/40 hover:text-primary"
                            @click="recallTargetCard"
                        >
                            <span class="truncate">
                                {{ targetDock === "right" ? t("char-build.target_docked_hint") : t("char-build.target_floating_hint") }}
                            </span>
                            <span class="flex shrink-0 items-center gap-1 text-xs">
                                <Icon icon="ri:arrow-left-line" class="size-3.5" />
                                {{ t("char-build.target_recall") }}
                            </span>
                        </button>
                    </div>
                </ScrollArea>
                <!-- 正文 -->
                <ScrollArea
                    id="char-build-scroll2"
                    data-agent-scope="main"
                    data-char-column="main"
                    class="flex-none min-w-0"
                    :class="targetDock === 'right' ? '' : 'sm:flex-1'"
                >
                    <div class="space-y-3 p-2 pb-6">
                        <!-- 章节导航：按功能分组的跳转条（吸顶），点击展开并定位章节 -->
                        <nav
                            ref="sectionNavRef"
                            data-section-nav
                            :aria-label="t('char-build.section_nav')"
                            class="sticky top-0 z-20 -mx-2 -mt-2 flex items-center gap-1 overflow-x-auto border-b border-base-content/10 bg-base-100/70 px-2 py-1.5 backdrop-blur-md scrollbar-none"
                        >
                            <template v-for="(group, groupIndex) in sectionGroups" :key="group.key">
                                <span v-if="groupIndex > 0" class="mx-1 h-4 w-px shrink-0 bg-base-content/15" aria-hidden="true" />
                                <span class="mr-0.5 shrink-0 font-mono text-[0.5625rem] tracking-[0.2em] text-base-content/35 uppercase">{{ group.kicker }}</span>
                                <button
                                    v-for="item in group.items"
                                    :key="item.key"
                                    type="button"
                                    class="btn btn-xs shrink-0 gap-1 whitespace-nowrap"
                                    :class="activeSection === item.key ? 'border-primary/60 bg-primary/10 text-primary' : collapsedSections[item.key] ? 'border-transparent text-base-content/40' : 'border-transparent'"
                                    :aria-current="activeSection === item.key ? 'true' : undefined"
                                    @click="jumpToSection(item.key)"
                                >
                                    <span class="font-orbitron text-[0.625rem] opacity-60">{{ sectionNumbers[item.key] }}</span>
                                    {{ item.label }}
                                    <span v-if="item.badge" class="font-orbitron text-[0.625rem] text-primary">{{ item.badge }}</span>
                                </button>
                            </template>
                        </nav>
                        <div class="flex items-center gap-2.5 px-1 pt-1" data-section-group="build">
                            <span class="font-mono text-[0.625rem] tracking-[0.3em] text-primary uppercase">BUILD</span>
                            <span class="text-xs font-semibold text-base-content/70">{{ t("char-build.group_build") }}</span>
                            <span class="h-px flex-1 bg-linear-to-r from-base-content/15 to-transparent" aria-hidden="true" />
                        </div>
                        <!-- 基本设置卡片：我方 / 敌方两栏 + 背水昂扬曲线 -->
                        <CollapsibleSection
                            data-section="basic"
                            class="scroll-mt-14"
                            :number="sectionNumbers.basic"
                            kicker="SETTINGS"
                            :title="t('char-build.basic_settings')"
                            :is-open="!collapsedSections.basic"
                            lazy
                            @toggle="toggleSection('basic')"
                        >
                            <div class="grid gap-3 xl:grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
                                <div class="flex flex-col gap-3 rounded-xs border border-base-content/10 bg-base-content/3 p-3">
                                    <div class="flex items-center gap-2">
                                        <span class="h-3 w-0.75 bg-primary" aria-hidden="true" />
                                        <span class="text-sm font-semibold text-base-content/85">{{ t("char-build.side_ally") }}</span>
                                        <span class="font-mono text-[0.625rem] tracking-[0.2em] text-base-content/35 uppercase">ALLY</span>
                                    </div>
                                    <div class="flex flex-wrap items-end gap-x-4 gap-y-3">
                                        <label class="flex flex-col gap-1">
                                            <span class="text-[0.6875rem] tracking-wide text-base-content/55">{{ t("char-build.hp_percent") }}</span>
                                            <Select v-model="charSettings.hpPercent" variant="chip" class="w-32 min-w-0" @change="updateCharBuild">
                                                <SelectItem v-for="hp in hpPercentOptions" :key="hp" :value="hp / 100">{{ hp }}%</SelectItem>
                                            </Select>
                                        </label>
                                        <label class="flex flex-col gap-1">
                                            <span class="text-[0.6875rem] tracking-wide text-base-content/55">{{ t("char-build.resonance_gain") }}</span>
                                            <Select v-model="charSettings.resonanceGain" variant="chip" class="w-32 min-w-0" @change="updateCharBuild">
                                                <SelectItem v-for="rg in resonanceGainOptions" :key="rg" :value="rg">{{ rg * 100 }}%</SelectItem>
                                            </Select>
                                        </label>
                                    </div>
                                </div>

                                <div class="flex flex-col gap-3 rounded-xs border border-base-content/10 bg-base-content/3 p-3">
                                    <div class="flex items-center gap-2">
                                        <span class="h-3 w-0.75 bg-error/80" aria-hidden="true" />
                                        <span class="text-sm font-semibold text-base-content/85">{{ t("char-build.side_enemy") }}</span>
                                        <span class="font-mono text-[0.625rem] tracking-[0.2em] text-base-content/35 uppercase">ENEMY</span>
                                    </div>
                                    <div class="flex flex-wrap items-end gap-x-4 gap-y-3">
                                        <div class="flex flex-col gap-1">
                                            <span class="text-[0.6875rem] tracking-wide text-base-content/55">{{ t("char-build.enemy") }}</span>
                                            <button
                                                type="button"
                                                class="inline-flex w-36 min-w-0 cursor-pointer items-center justify-between gap-1.5 appearance-none rounded-xs border border-base-content/5 bg-base-content/5 px-2 py-1.5 text-xs backdrop-blur-xs transition-colors duration-150 hover:border-primary/40 hover:bg-base-content/10"
                                                @click="monster_select_model_show = true"
                                            >
                                                <span class="min-w-0 truncate text-left">{{ gt(enemyName) }}</span>
                                                <Icon icon="ri:exchange-line" class="size-3.5 shrink-0 text-primary/70" />
                                            </button>
                                        </div>
                                        <label class="flex flex-col gap-1">
                                            <span class="text-[0.6875rem] tracking-wide text-base-content/55">{{ t("char-build.enemy_resistance") }}</span>
                                            <Select v-model="charSettings.enemyResistance" variant="chip" class="w-28 min-w-0" @change="updateCharBuild">
                                                <SelectItem v-for="res in enemyResistanceOptions" :key="res" :value="res">{{ res * 100 }}%</SelectItem>
                                            </Select>
                                        </label>
                                        <label class="flex flex-col gap-1">
                                            <span class="text-[0.6875rem] tracking-wide text-base-content/55">{{ t("char-build.enemy_level") }}</span>
                                            <Select v-model="charSettings.enemyLevel" variant="chip" class="w-24 min-w-0" @change="updateCharBuild">
                                                <SelectItem v-for="lv in enemyLevelOptions" :key="lv" :value="lv">{{ lv }}</SelectItem>
                                            </Select>
                                        </label>
                                        <label class="flex cursor-pointer flex-col gap-1">
                                            <span class="text-[0.6875rem] tracking-wide text-base-content/55">{{ t("失衡") }}</span>
                                            <span class="flex h-7.5 items-center">
                                                <input v-model="charSettings.imbalance" type="checkbox" class="toggle toggle-primary toggle-sm" />
                                            </span>
                                        </label>
                                    </div>
                                    <div class="grid grid-cols-3 gap-2 border-t border-base-content/10 pt-3">
                                        <div class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5">
                                            <span class="text-[0.6875rem] text-base-content/55">{{ t("生命") }}</span>
                                            <span class="font-orbitron text-[0.8125rem] font-semibold text-primary" :title="`${charBuild.enemy.hp}`">{{ formatBigNumber(charBuild.enemy.hp) }}</span>
                                        </div>
                                        <div class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5">
                                            <span class="text-[0.6875rem] text-base-content/55">{{ t("防御") }}</span>
                                            <span class="font-orbitron text-[0.8125rem] font-semibold text-primary">{{ charBuild.enemy.def }}</span>
                                        </div>
                                        <div class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5">
                                            <span class="text-[0.6875rem] text-base-content/55">{{ t("护盾") }}</span>
                                            <span class="font-orbitron text-[0.8125rem] font-semibold text-primary" :title="`${charBuild.enemy.es || 0}`">{{ formatBigNumber(charBuild.enemy.es || 0) }}</span>
                                        </div>
                                    </div>
                                </div>
                            </div>
                            <div class="mt-3 rounded-xs border border-base-content/10 bg-base-content/3">
                                <button
                                    type="button"
                                    class="flex w-full cursor-pointer items-center gap-3 px-3 py-2 text-left transition-colors duration-150 hover:bg-primary/5"
                                    :disabled="hasHpCurveBonus"
                                    @click="hpCurveManualOpen = !hpCurveManualOpen"
                                >
                                    <Icon icon="ri:line-chart-line" class="size-4 shrink-0 text-primary/80" />
                                    <span class="text-sm font-semibold text-base-content/85">{{ t("char-build.hp_curve") }}</span>
                                    <span class="flex items-baseline gap-1 text-[0.6875rem] text-base-content/50">
                                        {{ t("背水") }}<span class="font-orbitron text-primary">{{ +(attributes.背水 * 100).toFixed(1) }}%</span>
                                    </span>
                                    <span class="flex items-baseline gap-1 text-[0.6875rem] text-base-content/50">
                                        {{ t("昂扬") }}<span class="font-orbitron text-primary">{{ +(attributes.昂扬 * 100).toFixed(1) }}%</span>
                                    </span>
                                    <span v-if="!hasHpCurveBonus" class="ml-auto flex items-center gap-1 text-[0.6875rem] text-base-content/45">
                                        <span class="hidden lg:inline">{{ t("char-build.hp_curve_inactive") }}</span>
                                        <span class="text-primary">{{ hpCurveOpen ? t("view.collapse") : t("view.expand") }}</span>
                                        <Icon icon="ri:arrow-down-s-line" class="size-4 transition-transform duration-200" :class="{ 'rotate-180': hpCurveOpen }" />
                                    </span>
                                </button>
                                <div v-if="hpCurveOpen" class="grid gap-2 border-t border-base-content/10 p-2 2xl:grid-cols-2">
                                    <CharHPCurve
                                        :desperate="attributes.背水"
                                        :boost="attributes.昂扬"
                                        :hp-percent="charSettings.hpPercent"
                                        :height="300"
                                        @update:hp-percent="setHpPercentFromChart"
                                    />
                                    <CharHPCurveConv :desperate="attributes.背水" :boost="attributes.昂扬" :height="300" />
                                </div>
                            </div>
                        </CollapsibleSection>

                        <!-- MOD配置区域：一个编辑器服务全部上下文，槽位 / 构筑 / 变体 / 导入导出都随左栏页签切换（主控四类槽位 + 协战角色与单武器） -->
                        <CollapsibleSection
                            data-section="mods"
                            class="scroll-mt-14"
                            data-tour="char-mods"
                            :number="sectionNumbers.mods"
                            kicker="MODS"
                            :title="modSectionTitle"
                            :badge="t('char-build.mod_count', { count: modPolset.length })"
                            :is-open="!collapsedSections.mods"
                            lazy
                            @toggle="toggleSection('mods')"
                        >
                            <div class="mt-2" :data-mod-context="`${modSide}:${modType}`">
                                <!-- 可编辑时渲染编辑器；主控武器槽 / 同律继承槽为空时改为提示 -->
                                <ModEditer
                                    v-if="!modEditorHint"
                                    :mods="modEditorMods"
                                    :mod-options="modEditorOptions"
                                    :char-build="modBuild ?? undefined"
                                    :aura-mod="activeAuraMod"
                                    :type="modEditorType"
                                    :polset="modPolset"
                                    :variant-index="activeModVariant"
                                    :variant-count="modVariantCount"
                                    :code-owner="modCodeOwner"
                                    @remove-mod="removeMod($event, modEditorType)"
                                    @select-mod="selectMod(modEditorType, $event[0], $event[1], $event[2])"
                                    @level-change="setModLevel(modEditorType, $event[0], $event[1])"
                                    @select-aura-mod="setActiveAuraMod($event)"
                                    @swap-mods="(index1: number, index2: number) => swapMods(index1, index2, modEditorType)"
                                    @variant-select="selectModVariant"
                                    @variant-add="appendModVariant"
                                    @variant-remove="dropModVariant"
                                    @import-owner="replaceAssistModOwner"
                                    @sync="syncContextMods()"
                                />
                                <p
                                    v-else
                                    class="flex items-center gap-2 rounded-xs border border-dashed border-base-content/15 px-3 py-2.5 text-xs text-base-content/50"
                                >
                                    <Icon icon="ri:information-line" class="size-4 shrink-0 opacity-60" />
                                    {{ modEditorHint }}
                                </p>
                            </div>
                        </CollapsibleSection>

                        <!-- 升华装备（头部 toggle 开启时才渲染；关闭即隐藏且不参与计算） -->
                        <CollapsibleSection
                            data-section="transcendGear"
                            class="scroll-mt-14"
                            v-if="transcendEnabled"
                            data-transcend-section="gear"
                            :number="sectionNumbers.transcendGear"
                            kicker="GEAR"
                            :title="t('transcend-build.section_gear')"
                            :is-open="!collapsedSections.transcendGear"
                            lazy
                            @toggle="toggleSection('transcendGear')"
                        >
                            <div class="mt-2">
                                <TranscendGearSection
                                    :settings="transcendEditorSettings"
                                    :gain-context="transcendGainContext"
                                    :dynamic-values="gearDynamicValues"
                                    @update-gear="onTranscendUpdateGear"
                                    @replace-gear="onTranscendReplaceGear"
                                    @select-gear-variant="onTranscendSelectGearVariant"
                                    @add-gear-variant="onTranscendAddGearVariant"
                                    @remove-gear-variant="onTranscendRemoveGearVariant"
                                />
                            </div>
                        </CollapsibleSection>

                        <!-- 升华天赋（仅主控生效） -->
                        <CollapsibleSection
                            data-section="transcendTalent"
                            class="scroll-mt-14"
                            v-if="transcendEnabled"
                            data-transcend-section="talent"
                            :number="sectionNumbers.transcendTalent"
                            kicker="TALENT"
                            :title="t('transcend-build.section_talent')"
                            :is-open="!collapsedSections.transcendTalent"
                            lazy
                            @toggle="toggleSection('transcendTalent')"
                        >
                            <div class="mt-2">
                                <TranscendTalentEditor
                                    :settings="transcendEditorSettings"
                                    :include-unreleased-stages="includeUnreleasedStages"
                                    @update-talent-levels="onTranscendTalentLevels"
                                    @update-include-unreleased-stages="includeUnreleasedStages = $event"
                                    @toggle-all="onTranscendUnlockAll"
                                />
                            </div>
                        </CollapsibleSection>

                        <!-- 升华词缀收益排行（随机 ∪ 淬炼词缀叠加到当前构筑的边际收益，基础/精锻/太古/终锻分列） -->
                        <CollapsibleSection
                            data-section="transcendAffixIncome"
                            class="scroll-mt-14"
                            v-if="transcendEnabled"
                            data-transcend-section="affix-income"
                            :number="sectionNumbers.transcendAffixIncome"
                            kicker="AFFIX"
                            :title="t('transcend-build.section_affix_income')"
                            :is-open="!collapsedSections.transcendAffixIncome"
                            lazy
                            @toggle="toggleSection('transcendAffixIncome')"
                        >
                            <div class="mt-2">
                                <TranscendAffixIncomeSection :settings="transcendEditorSettings" :gain-context="transcendGainContext" />
                            </div>
                        </CollapsibleSection>

                        <!-- MODBUFF列表 -->
                        <CollapsibleSection
                            data-section="effects"
                            class="scroll-mt-14"
                            v-if="charBuild.modsWithWeapons.some(v => v.buff) || gearEffectConditions.length"
                            :number="sectionNumbers.effects"
                            kicker="EFFECTS"
                            :title="t('char-build.special_effect_config')"
                            :badge="charBuild.modsWithWeapons.filter(v => v.buff).length + gearEffectConditions.length"
                            :is-open="!collapsedSections.effects"
                            lazy
                            @toggle="toggleSection('effects')"
                        >
                            <template v-if="deferredSectionsMounted">
                            <div class="mt-2">
                                <EffectSettings
                                    :mods="charBuild.modsWithWeapons"
                                    :char-build="charBuild"
                                    :use-global="charSettings.useGlobal"
                                    :char-settings="charSettings"
                                    :gear-effects="gearEffectConditions"
                                    @update:use-global="charSettings.useGlobal = $event"
                                />
                            </div>
                            </template>
                        </CollapsibleSection>

                        <!-- BUFF列表 -->
                        <CollapsibleSection
                            data-section="buffs"
                            class="scroll-mt-14"
                            :number="sectionNumbers.buffs"
                            kicker="BUFFS"
                            :title="t('char-build.buff_list')"
                            :badge="selectedBuffs.length"
                            :is-open="!collapsedSections.buffs"
                            lazy
                            @toggle="toggleSection('buffs')"
                        >
                            <template v-if="deferredSectionsMounted">
                            <!-- 与原构筑页共用同一份 buff 区（队伍 → 魔灵 → 潜质 → BUFF → 自定义 BUFF） -->
                            <BuffSectionBody
                                :char-settings="charSettings"
                                :char-build="charBuild"
                                :team1-options="groupedTeam1Options"
                                :team2-options="groupedTeam2Options"
                                :weapon-options="groupedTeamWeaponOptions"
                                :buff-options="buffOptions"
                                :selected-buffs="selectedBuffs"
                                :derived-buffs="derivedBuffs"
                                :trace-cards="traceCards"
                                :pet-cd="attributes.魔灵CD"
                                :pet-cd-reduce="attributes.魔灵CD缩减"
                                :pet-level="effectivePetLevel"
                                :pet-level-bonus="petLevelBonus"
                                @toggle-buff="toggleBuff"
                                @set-buff-lv="setBuffLv"
                                @set-buff-coverage="setBuffCoverage"
                                @toggle-trace="toggleTrace"
                                @set-trace-level="setTraceLevel"
                                @set-trace-coverage="setTraceCoverage"
                                @team-change="updateTeamBuff"
                                @pet-change="handlePetChange"
                                @select-trait="selectTrait"
                                @remove-trait="removeTrait"
                                @swap-traits="swapTraits"
                            />
                            </template>
                        </CollapsibleSection>

                        <div class="flex items-center gap-2.5 px-1 pt-1" data-section-group="analysis">
                            <span class="font-mono text-[0.625rem] tracking-[0.3em] text-primary uppercase">ANALYSIS</span>
                            <span class="text-xs font-semibold text-base-content/70">{{ t("char-build.group_analysis") }}</span>
                            <span class="h-px flex-1 bg-linear-to-r from-base-content/15 to-transparent" aria-hidden="true" />
                        </div>
                        <!-- 动作序列 -->
                        <CollapsibleSection
                            data-section="actions"
                            class="scroll-mt-14"
                            :number="sectionNumbers.actions"
                            kicker="ACTIONS"
                            :title="t('char-build.actions')"
                            :is-open="!collapsedSections.actions"
                            lazy
                            @toggle="toggleSection('actions')"
                        >
                            <template v-if="deferredSectionsMounted">
                            <CharActionEditor :char-name="selectedChar" :char-build="charBuild" />
                            </template>
                        </CollapsibleSection>

                        <!-- 装配预览 -->
                        <CollapsibleSection
                            data-section="preview"
                            class="scroll-mt-14"
                            :number="sectionNumbers.preview"
                            kicker="LOADOUT"
                            :title="t('char-build.equipment_preview')"
                            :is-open="!collapsedSections.preview"
                            lazy
                            @toggle="toggleSection('preview')"
                        >
                            <template v-if="deferredSectionsMounted">
                            <EquipmentPreview
                                :char-build="charBuild"
                                :attributes="attributes"
                                :char-name="selectedChar"
                                :char-settings="charSettings"
                            />
                            </template>
                        </CollapsibleSection>

                        <div class="flex items-center gap-2.5 px-1 pt-1" data-section-group="reference">
                            <span class="font-mono text-[0.625rem] tracking-[0.3em] text-primary uppercase">REFERENCE</span>
                            <span class="text-xs font-semibold text-base-content/70">{{ t("char-build.group_reference") }}</span>
                            <span class="h-px flex-1 bg-linear-to-r from-base-content/15 to-transparent" aria-hidden="true" />
                        </div>
                        <!-- 配装分享 -->
                        <CollapsibleSection
                            data-section="share"
                            class="scroll-mt-14"
                            :number="sectionNumbers.share"
                            kicker="SHARE"
                            :title="t('char-build.share_build')"
                            :is-open="!collapsedSections.share"
                            lazy
                            @toggle="toggleSection('share')"
                        >
                            <DOBBuildShow
                                :charId="charBuild.char.id"
                                ref="buildShow"
                                @use-build="applyLoadedSettings"
                            />
                        </CollapsibleSection>
                        <!-- 角色详情 -->
                        <CollapsibleSection
                            data-section="detail"
                            class="scroll-mt-14"
                            :number="sectionNumbers.detail"
                            kicker="PROFILE"
                            :title="t('dna-role-detail.title')"
                            :is-open="!collapsedSections.detail"
                            lazy
                            @toggle="toggleSection('detail')"
                        >
                            <div class="space-y-2">
                                <CharTraceShow :char="charBuild.char" />
                                <CharSkillShow :char="charBuild.char" />
                                <CharCalamityWeaponShow :weapons="calamityWeaponCandidates" />
                            </div>
                        </CollapsibleSection>

                        <!-- 评论 -->
                        <CollapsibleSection
                            data-section="comments"
                            class="scroll-mt-14"
                            :number="sectionNumbers.comments"
                            kicker="COMMENTS"
                            :title="t('comment-section.comment')"
                            :badge="buildCommentCount"
                            :is-open="!collapsedSections.comments"
                            lazy
                            @toggle="toggleSection('comments')"
                        >
                            <template v-if="deferredSectionsMounted">
                            <div class="mt-2">
                                <CommentSection :target-id="buildCommentTargetId" @count="buildCommentCount = $event" />
                            </div>
                            </template>
                        </CollapsibleSection>
                    </div>
                </ScrollArea>
                <!-- 第三栏：吸附右侧的目标函数卡（1:2:1 的右侧 1 份） -->
                <ScrollArea
                    v-if="targetDock === 'right'"
                    data-agent-scope="target"
                    data-char-column="target"
                    class="flex-none min-w-0 border-base-content/10 lg:border-l"
                >
                    <div class="p-2">
                        <FloatingTargetCard
                            v-if="targetSides && targetSideBuilds && charTeamSnapshot"
                            :sides="targetSides"
                            :side-builds="targetSideBuilds"
                            :snapshot="charTeamSnapshot"
                            :result-label="targetResultLabel"
                            :dock="targetDock"
                            :initial-side="targetInitialSide"
                            :draft-invalid="targetDraftInvalid"
                            @update:dock="targetDock = $event"
                            @update-loadout="onTargetPatch"
                            @recall="recallTargetCard"
                        />
                    </div>
                </ScrollArea>
            </div>
        </div>

        <!-- 浮动态：窗口自身 Teleport 到 body，卡片位置 / 拖动由 FloatingWindow 负责 -->
        <FloatingTargetCard
            v-if="targetDock === 'floating' && targetSides && targetSideBuilds && charTeamSnapshot"
            :sides="targetSides"
            :side-builds="targetSideBuilds"
            :snapshot="charTeamSnapshot"
            :result-label="targetResultLabel"
            :dock="targetDock"
            :initial-side="targetInitialSide"
            :draft-invalid="targetDraftInvalid"
            @update:dock="targetDock = $event"
            @update-loadout="onTargetPatch"
            @recall="recallTargetCard"
        />

        <!-- AI对话助手 -->
        <AIChatDialog v-if="setting.showAIChat" :char-build="charBuild" />

        <!-- 协战构筑导入（顶层 setting → 内嵌 setting） -->
        <CharAssistImportDialog
            v-if="assistImportSide && assistImportTarget"
            :open="!!assistImportSide"
            :side="assistImportSide"
            :char-id="assistImportTarget.charId"
            :weapon-id="assistImportTarget.weaponId"
            :linked-build-id="assistImportTarget.linkedBuildId"
            @update:open="assistImportSide = $event ? assistImportSide : null"
            @import="applyAssistImport"
        />
    </template>
</template>

<style>
.list-move,
.list-enter-active,
.list-leave-active {
    transition: all 0.5s ease;
}

.list-enter-from,
.list-leave-to {
    opacity: 0;
    transform: translateX(30px);
}

.list-leave-active {
    position: absolute;
}
</style>
