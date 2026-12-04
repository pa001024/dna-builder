<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { computed, ref, watch } from "vue"
import { combinedQuery, typedQuery } from "@/api/query"
import { type CharSettings, getModVariantIndex, MOD_VARIANT_LETTERS, type ModVariantLetter } from "@/composables/useCharSettings"
import { charMap, LeveledChar, LeveledWeapon, weaponMap } from "@/data"

/**
 * 协战编辑区——专业模式 BUFF 面板顶部的队友/队友武器配置。
 *
 * 交互参考 WeaponTab / GameUpdate：不摆放普通下拉框，而是把当前选择直接渲染成
 * 「简洁模式协战区」那样的预览（头像 + 名字/元素 + 武器图标 + 名字/类型），
 * 点击任意一侧才弹出选择器（卡片网格，与额外精通/武器选择的弹窗同一套交互）。
 * 未选择时预览保持简洁模式的空位样式（虚线框 + 「—」），所以不选也像在看预览。
 *
 * 「协战构筑」是可选的服务器构筑关联：写入 charSettings.teamNBuild（"-" 表示未关联）。
 * 本地 assistN 为空 loadout 时该关联会被**一次性物化**进本地存档（编辑页懒写回，见
 * `assist-materialize.ts`）：物化后即本地副本，不再跟随在线构筑更新；展示弹窗与
 * 节点编辑器导入按同一双路径口径（本地优先、空 loadout 回退在线）。
 * 关联时还可以指定使用 / 查看该构筑的哪一份 MOD 配置（A/B/C）：目标构筑没有所选配置时降级为 A。
 * 构筑挑选器是「选中 → 读描述 → 点确定」两步：同名构筑较多时，先看描述再决定关联哪一份。
 */

/** 队友构筑挑选器用的轻量构筑信息：只取列表展示必需的字段，不取 charSettings 等大字段 */
interface TeamBuildChoiceSource {
    id: string
    title: string
    desc?: string
    user?: { id: string; name?: string }
}

/**
 * 单槽位构筑列表（合并查询的一半）：只取 id/标题/描述/作者名，不取 charSettings（单个可达 20KB，limit 200 时浪费流量）。
 * 未选人（"-"）的槽位由 @include 跳过，避免空 charId 退化成无过滤的全量查询。
 */
const slot1BuildsQuery = typedQuery(
    /* GraphQL */ `
        query ($charId1: Int, $hasSlot1: Boolean!, $limit: Int, $offset: Int) {
            slot1: builds(charId: $charId1, limit: $limit, offset: $offset) @include(if: $hasSlot1) {
                id
                title
                desc
                user {
                    id
                    name
                }
            }
        }
    ` as const
)<TeamBuildChoiceSource[], { charId1?: number; hasSlot1: boolean; limit?: number; offset?: number }>()

const slot2BuildsQuery = typedQuery(
    /* GraphQL */ `
        query ($charId2: Int, $hasSlot2: Boolean!, $limit: Int, $offset: Int) {
            slot2: builds(charId: $charId2, limit: $limit, offset: $offset) @include(if: $hasSlot2) {
                id
                title
                desc
                user {
                    id
                    name
                }
            }
        }
    ` as const
)<TeamBuildChoiceSource[], { charId2?: number | null; hasSlot2: boolean; limit?: number; offset?: number }>()

/** 双槽位构筑列表合并查询：一次往返同时取回两个队友的列表 */
const teamBuildChoicesQuery = combinedQuery(slot1BuildsQuery, slot2BuildsQuery)

/** 协战下拉选项（角色按元素分组 / 武器按类型分组后由父级传入） */
interface TeamSelectOption {
    value: number | "-"
    label: string
    /** 角色元素（按元素分组时用于分组标题） */
    elm?: string
    /** 武器类型（按类型分组时用于分组标题） */
    type?: string
    icon: string
}

/** 可选的协战构筑（服务器分享构筑的精简信息） */
interface BuildChoice {
    id: string
    title: string
    /** 构筑作者名（列出全部公开构筑时用于区分同名标题） */
    author: string
    /** 构筑描述（作者填写的纯文本，可能为空） */
    desc: string
}

/** 协战槽位序号（1/2，与 charSettings 的 teamN 字段一一对应） */
type TeamSlot = 1 | 2

/** 挑选器类型：队友角色 / 队友武器 / 协战构筑 */
type PickerKind = "char" | "weapon" | "build"

/** 空值占位：与 teamN / teamNWeapon 一致，用 "-" 表示未选择（SelectItem 等控件也不接受空串） */
const EMPTY_VALUE = "-"

const props = defineProps<{
    /** 当前角色的本地配置：本组件直接读写其中的 teamN / teamNWeapon / teamNBuild 字段 */
    charSettings: CharSettings
    /** 1 号槽位的队友候选（已按元素分组，父级已排除主角与另一槽位） */
    team1Options: Record<string, TeamSelectOption[]>
    /** 2 号槽位的队友候选（已按元素分组） */
    team2Options: Record<string, TeamSelectOption[]>
    /** 队友武器候选（已按类型分组） */
    weaponOptions: Record<string, TeamSelectOption[]>
}>()

const emit = defineEmits<{
    /** 队友或队友武器变更（新值, 旧值），父级据此增删助战 BUFF */
    teamChange: [newValue: number | "-", oldValue: number | "-"]
}>()

const { t } = useTranslation()

/** 两个协战槽位（模板按槽位复用同一套结构） */
const SLOTS: readonly TeamSlot[] = [1, 2]

/** 当前打开的挑选器（null 表示未打开） */
const picker = ref<{ kind: PickerKind; slot: TeamSlot } | null>(null)

/** 构筑挑选器里待提交的 MOD 配置变体（A/B/C）：打开挑选器时同步为当前已关联的变体 */
const pickerVariant = ref<ModVariantLetter>("A")

/** 构筑挑选器里待提交的构筑 id（"-" 表示不关联）：只是选中态，点「确定」才写入配置 */
const pickerBuild = ref<string>(EMPTY_VALUE)

/** 每个协战角色可选的构筑列表（按角色 id 缓存，仅缓存成功结果） */
const buildOptions = ref<Record<number, BuildChoice[]>>({})
/** 正在拉取构筑列表的角色 id，避免重复请求 */
const loadingChars = ref<Record<number, true>>({})

/**
 * 读取槽位的队友角色 id。
 * @param slot 槽位序号
 * @returns 队友角色 id（"-" 表示未选择）
 */
function teamChar(slot: TeamSlot) {
    return slot === 1 ? props.charSettings.team1 : props.charSettings.team2
}

/**
 * 读取槽位的队友武器 id。
 * @param slot 槽位序号
 * @returns 队友武器 id（"-" 表示未选择）
 */
function teamWeapon(slot: TeamSlot) {
    return slot === 1 ? props.charSettings.team1Weapon : props.charSettings.team2Weapon
}

/**
 * 读取槽位关联的协战构筑 id。
 * @param slot 槽位序号
 * @returns 构筑 id（"-" 表示未关联）
 */
function teamBuild(slot: TeamSlot) {
    return (slot === 1 ? props.charSettings.team1Build : props.charSettings.team2Build) ?? EMPTY_VALUE
}

/**
 * 读取槽位关联构筑使用的 MOD 配置变体（A/B/C）。
 * @param slot 槽位序号
 * @returns 变体字母
 */
function teamBuildVariant(slot: TeamSlot): ModVariantLetter {
    const value = slot === 1 ? props.charSettings.team1BuildVariant : props.charSettings.team2BuildVariant
    return MOD_VARIANT_LETTERS[getModVariantIndex(value)]
}

/**
 * 写入槽位关联构筑使用的 MOD 配置变体。
 * @param slot 槽位序号
 * @param letter 变体字母
 */
function setTeamBuildVariant(slot: TeamSlot, letter: ModVariantLetter) {
    if (slot === 1) props.charSettings.team1BuildVariant = letter
    else props.charSettings.team2BuildVariant = letter
}

/**
 * 写入协战角色：切换队友时清空原先关联的构筑 id，避免留下不属于该队友的脏引用。
 * @param slot 槽位序号
 * @param value 队友角色 id
 * @returns 是否真的发生了变更
 */
function setTeamChar(slot: TeamSlot, value: number | "-") {
    if (slot === 1) {
        if (props.charSettings.team1 === value) return false
        props.charSettings.team1 = value
        props.charSettings.team1Build = EMPTY_VALUE
        props.charSettings.team1BuildVariant = "A"
    } else {
        if (props.charSettings.team2 === value) return false
        props.charSettings.team2 = value
        props.charSettings.team2Build = EMPTY_VALUE
        props.charSettings.team2BuildVariant = "A"
    }
    return true
}

/**
 * 写入队友武器 id。
 * @param slot 槽位序号
 * @param value 队友武器 id
 * @returns 是否真的发生了变更
 */
function setTeamWeapon(slot: TeamSlot, value: number | "-") {
    if (slot === 1) {
        if (props.charSettings.team1Weapon === value) return false
        props.charSettings.team1Weapon = value
    } else {
        if (props.charSettings.team2Weapon === value) return false
        props.charSettings.team2Weapon = value
    }
    return true
}

/**
 * 写入协战构筑 id。
 * @param slot 槽位序号
 * @param value 服务器构筑 id（"-" 表示取消关联）
 */
function setTeamBuild(slot: TeamSlot, value: string) {
    if (slot === 1) props.charSettings.team1Build = value
    else props.charSettings.team2Build = value
}

/**
 * 读取槽位的队友候选项（按元素分组）。
 * @param slot 槽位序号
 * @returns 分组后的队友候选项
 */
function teamCharOptions(slot: TeamSlot) {
    return slot === 1 ? props.team1Options : props.team2Options
}

/**
 * 读取协战队友的展示信息（头像 / 名称 / 元素）。
 * 未选择（"-"）或静态表中查不到时返回空信息，预览走空位样式。
 * @param value 队友角色 id
 * @returns 展示信息
 */
function charInfo(value: number | "-") {
    const char = typeof value === "number" ? charMap.get(value) : undefined
    return { name: char?.名称 ?? "", element: char?.属性 ?? "", icon: char ? LeveledChar.url(char.icon) : "" }
}

/**
 * 读取协战武器的展示信息（图标 / 名称 / 类型）。
 * @param value 队友武器 id
 * @returns 展示信息
 */
function weaponInfo(value: number | "-") {
    const weapon = typeof value === "number" ? weaponMap.get(value) : undefined
    return { name: weapon?.名称 ?? "", type: weapon?.类型[0] ?? "", icon: weapon ? LeveledWeapon.url(weapon.icon) : "" }
}

/**
 * 拉取协战构筑列表（懒加载 + 缓存）：两个槽位缺的列表一次请求取回。
 * 队友未选择（"-"）的槽位直接跳过；请求失败不写缓存，下次打开挑选器会自然重试。
 */
async function loadBuildOptions() {
    const missing = [...new Set([teamChar(1), teamChar(2)].filter((id): id is number => typeof id === "number"))].filter(
        id => !buildOptions.value[id] && !loadingChars.value[id]
    )
    if (missing.length === 0) return
    const [id1, id2] = missing
    loadingChars.value = { ...loadingChars.value, ...Object.fromEntries(missing.map(id => [id, true])) }
    try {
        // @include 跳过的槽位在响应里没有对应键，缺席即跳过；整体失败走 catch 不写缓存
        const data = await teamBuildChoicesQuery(
            { charId1: id1, hasSlot1: true, charId2: id2 ?? null, hasSlot2: id2 !== undefined, limit: 200, offset: 0 },
            { requestPolicy: "network-only" }
        )
        const lists: [number, TeamBuildChoiceSource[] | undefined][] =
            id2 === undefined ? [[id1, data?.slot1]] : [[id1, data?.slot1], [id2, data?.slot2]]
        const next = { ...buildOptions.value }
        for (const [id, list] of lists) {
            if (list) {
                next[id] = list.map(build => ({
                    id: build.id,
                    title: build.title,
                    author: build.user?.name ?? "",
                    desc: build.desc ?? "",
                }))
            }
        }
        buildOptions.value = next
    } catch (error) {
        // 服务器不可用时保持空列表：构筑关联是可选增强，不应打断构筑编辑
        console.error("加载协战角色构筑列表失败", error)
    } finally {
        const next = { ...loadingChars.value }
        for (const id of missing) delete next[id]
        loadingChars.value = next
    }
}

/**
 * 计算某个槽位已关联构筑的展示标题。
 * 未关联时返回空串；列表里查不到（被删除/转为私有）时退回显示 id，避免显示成「未关联」。
 * @param slot 槽位序号
 * @returns 构筑标题
 */
function buildTitle(slot: TeamSlot) {
    const buildId = teamBuild(slot)
    if (buildId === EMPTY_VALUE) return ""
    const charId = teamChar(slot)
    const options = typeof charId === "number" ? (buildOptions.value[charId] ?? []) : []
    return options.find(option => option.id === buildId)?.title ?? buildId
}

/**
 * 打开挑选器；构筑挑选器需要先有队友角色，并会顺带拉取该角色的构筑列表。
 * @param kind 挑选器类型
 * @param slot 槽位序号
 */
function openPicker(kind: PickerKind, slot: TeamSlot) {
    picker.value = { kind, slot }
    if (kind === "build") {
        // 以当前已关联的构筑/变体作为起点，用户只改想改的部分
        pickerBuild.value = teamBuild(slot)
        pickerVariant.value = teamBuildVariant(slot)
        void loadBuildOptions()
    }
}

/** 关闭挑选器 */
function closePicker() {
    picker.value = null
}

/** 挑选器标题（按当前打开的类型切换） */
const pickerTitle = computed(() => {
    switch (picker.value?.kind) {
        case "char":
            return t("char-build.team_char_pick")
        case "weapon":
            return t("char-build.team_weapon_pick")
        case "build":
            return t("char-build.team_build_pick")
        default:
            return ""
    }
})

/** 挑选器说明文案 */
const pickerHint = computed(() => (picker.value?.kind === "build" ? t("char-build.team_build_hint") : t("char-build.team_pick_hint")))

/** 角色/武器挑选器的分组候选项（构筑挑选器走独立列表，不使用该分组） */
const pickerGroups = computed<{ key: string; label: string; options: TeamSelectOption[] }[]>(() => {
    const current = picker.value
    if (!current || current.kind === "build") return []
    const grouped = current.kind === "char" ? teamCharOptions(current.slot) : props.weaponOptions
    return Object.entries(grouped).map(([key, options]) => ({
        key,
        // 队友/武器的「无」选项分组名为空，此时不展示分组标题（与旧下拉的分组标题规则一致）
        label: key ? t(current.kind === "char" ? `${key}属性` : key) : "",
        options,
    }))
})

/** 构筑挑选器的候选项（含当前已关联但不在公开列表里的兜底项） */
const pickerBuilds = computed<BuildChoice[]>(() => {
    const current = picker.value
    if (!current || current.kind !== "build") return []
    const charId = teamChar(current.slot)
    if (typeof charId !== "number") return []
    const options = buildOptions.value[charId] ?? []
    const buildId = teamBuild(current.slot)
    if (buildId === EMPTY_VALUE || options.some(option => option.id === buildId)) return options
    return [{ id: buildId, title: buildId, author: "", desc: "" }, ...options]
})

/** 构筑挑选器里选中项的详情（选「不关联」或兜底项查不到描述时为 null） */
const pickerBuildDetail = computed(() =>
    pickerBuild.value === EMPTY_VALUE ? null : (pickerBuilds.value.find(option => option.id === pickerBuild.value) ?? null),
)

/** 构筑挑选器是否正在加载 */
const pickerBuildsLoading = computed(() => {
    const charId = picker.value && picker.value.kind === "build" ? teamChar(picker.value.slot) : EMPTY_VALUE
    return typeof charId === "number" && !!loadingChars.value[charId]
})

/**
 * 判断角色/武器候选项是否为该槽位当前选中项（用于卡片高亮）。
 * @param option 候选项
 * @returns 是否为当前选中项
 */
function isPicked(option: TeamSelectOption) {
    const current = picker.value
    if (!current) return false
    return current.kind === "char" ? teamChar(current.slot) === option.value : teamWeapon(current.slot) === option.value
}

/**
 * 判断构筑候选项是否为挑选器里的选中项（用于列表高亮）。
 * @param buildId 服务器构筑 id（"-" 表示不关联）
 * @returns 是否为当前选中项
 */
function isBuildPicked(buildId: string) {
    return !!picker.value && pickerBuild.value === buildId
}

/**
 * 构筑候选项的互斥状态样式（理由同 pickCardClass）。
 * @param on 是否为当前已关联的构筑
 * @returns class 绑定
 */
function pickRowClass(on: boolean): string {
    return on ? "border-primary bg-primary/10 text-primary" : "border-base-content/16 hover:border-primary/60"
}

/**
 * 角色/武器候选项的互斥状态样式：选中与未选中各自成串。
 * 两组的 border-color / text-color 若同时挂在元素上，最终生效的是样式表顺序而不是 class 顺序，
 * 所以状态色必须互斥，不能靠覆盖。
 * @param on 是否为当前选中项
 * @returns class 绑定
 */
function pickCardClass(on: boolean): string {
    return on
        ? "border-primary bg-primary/10 text-primary"
        : "border-base-content/20 text-base-content/70 hover:border-primary/60 hover:text-primary"
}

/**
 * 提交角色/武器选择：先取旧值（用于父级增删助战 BUFF），写入后若确有变更再通知父级。
 * @param value 选中的角色或武器 id
 */
function commitTeamOption(value: number | "-") {
    const current = picker.value
    if (!current) return
    const oldValue = current.kind === "char" ? teamChar(current.slot) : teamWeapon(current.slot)
    const changed = current.kind === "char" ? setTeamChar(current.slot, value) : setTeamWeapon(current.slot, value)
    closePicker()
    if (changed) emit("teamChange", value, oldValue)
}

/**
 * 提交协战构筑关联：把挑选器里选中的构筑（"-" 表示取消关联）连同 MOD 配置变体一起写入。
 */
function commitBuild() {
    const current = picker.value
    if (!current) return
    const buildId = pickerBuild.value
    setTeamBuild(current.slot, buildId)
    // 取消关联时变体回到配置 A，避免留下指向不存在构筑的配置字母
    setTeamBuildVariant(current.slot, buildId === EMPTY_VALUE ? "A" : pickerVariant.value)
    closePicker()
}

// 队友一经选定就预取其构筑列表，两个槽位缺的列表一次请求取回，让预览里的构筑标题可以立即显示
watch(
    () => [props.charSettings.team1, props.charSettings.team2] as const,
    () => {
        void loadBuildOptions()
    },
    { immediate: true }
)
</script>

<template>
    <div class="flex flex-col gap-2.5 rounded-xs border border-base-content/10 bg-base-200/40 p-3">
        <div class="flex flex-wrap items-baseline gap-x-2 gap-y-1">
            <span class="text-sm font-semibold text-base-content/80">{{ t("char-build.team") }}</span>
            <span class="text-xs text-base-content/50">{{ t("char-build.team_pick_hint") }}</span>
        </div>

        <!-- 两个协战槽位：面板够宽时并排，放不下（单槽不足 280px）时才换行，不再固定各占一行 -->
        <div class="grid grid-cols-[repeat(auto-fit,minmax(280px,1fr))] gap-2.5">
            <div v-for="slot in SLOTS" :key="slot" class="flex min-w-0 flex-col gap-1.5">
                <!-- 预览行：与简洁模式协战区同构；未选择时保持空位虚线框 + 「—」 -->
                <!-- 列宽用 minmax(0,1fr)：槽位并排后单格变窄，靠 ellipsis 截断而不是撑破网格 -->
                <div class="grid grid-cols-2 gap-1.5">
                    <!-- 预览格：28px 图标框 + 名/元素 + 14px 交换图标；hover / 键盘聚焦时才描边并提亮交换图标 -->
                    <button
                        type="button"
                        class="group grid grid-cols-[28px_minmax(0,1fr)_14px] items-center gap-1.5 rounded-xs border border-transparent px-1.25 py-0.75 text-left transition-[border-color,background-color] duration-150 ease-[ease] hover:border-primary/55 hover:bg-primary/8 focus-visible:border-primary/55 focus-visible:bg-primary/8"
                        :title="t('char-build.team_char_pick')"
                        @click="openPicker('char', slot)"
                    >
                        <span
                            class="grid size-7 place-items-center overflow-hidden border border-base-content/28 bg-base-content/6 data-[empty=1]:border-dashed data-[empty=1]:opacity-60"
                            :data-empty="charInfo(teamChar(slot)).name ? '' : '1'"
                        >
                            <img
                                v-if="charInfo(teamChar(slot)).icon"
                                class="size-full object-cover object-top"
                                :src="charInfo(teamChar(slot)).icon"
                                :alt="t(charInfo(teamChar(slot)).name)"
                            />
                            <Icon v-else icon="ri:user-line" class="size-3.5 opacity-45" />
                        </span>
                        <span class="flex min-w-0 flex-col">
                            <span class="truncate text-xs font-semibold">{{
                                charInfo(teamChar(slot)).name ? t(charInfo(teamChar(slot)).name) : "—"
                            }}</span>
                            <span v-if="charInfo(teamChar(slot)).element" class="truncate text-[0.625rem] text-base-content/55">
                                {{ t(`${charInfo(teamChar(slot)).element}属性`) }}
                            </span>
                        </span>
                        <Icon
                            icon="ri:exchange-line"
                            class="size-3.5 opacity-25 transition-opacity duration-150 ease-[ease] group-hover:text-primary group-hover:opacity-85 group-focus-visible:text-primary group-focus-visible:opacity-85"
                        />
                    </button>

                    <button
                        type="button"
                        class="group grid grid-cols-[28px_minmax(0,1fr)_14px] items-center gap-1.5 rounded-xs border border-transparent px-1.25 py-0.75 text-left transition-[border-color,background-color] duration-150 ease-[ease] hover:border-primary/55 hover:bg-primary/8 focus-visible:border-primary/55 focus-visible:bg-primary/8"
                        :title="t('char-build.team_weapon_pick')"
                        @click="openPicker('weapon', slot)"
                    >
                        <!-- 队友武器框沿用简洁模式的虚线样式，与角色框区分 -->
                        <span
                            class="grid size-7 place-items-center overflow-hidden border border-dashed border-base-content/28 bg-base-content/6 data-[empty=1]:opacity-60"
                            :data-empty="weaponInfo(teamWeapon(slot)).name ? '' : '1'"
                        >
                            <img
                                v-if="weaponInfo(teamWeapon(slot)).icon"
                                class="size-full object-cover object-top"
                                :src="weaponInfo(teamWeapon(slot)).icon"
                                :alt="t(weaponInfo(teamWeapon(slot)).name)"
                            />
                            <Icon v-else icon="ri:sword-line" class="size-3.5 opacity-45" />
                        </span>
                        <span class="flex min-w-0 flex-col">
                            <span class="truncate text-xs font-semibold">{{
                                weaponInfo(teamWeapon(slot)).name ? t(weaponInfo(teamWeapon(slot)).name) : "—"
                            }}</span>
                            <span v-if="weaponInfo(teamWeapon(slot)).type" class="truncate text-[0.625rem] text-base-content/55">
                                {{ t(weaponInfo(teamWeapon(slot)).type) }}
                            </span>
                        </span>
                        <Icon
                            icon="ri:exchange-line"
                            class="size-3.5 opacity-25 transition-opacity duration-150 ease-[ease] group-hover:text-primary group-hover:opacity-85 group-focus-visible:text-primary group-focus-visible:opacity-85"
                        />
                    </button>
                </div>

                <!-- 协战构筑：可选的服务器构筑关联，简洁模式据此弹窗展示该队友的魔之楔；未选队友时禁用 -->
                <button
                    type="button"
                    class="flex items-center gap-1.5 rounded-xs border border-dashed border-base-content/20 px-1.5 py-1 text-left text-[0.6875rem] text-base-content/60 transition-[border-color,color] duration-150 ease-[ease] enabled:hover:border-primary/55 enabled:hover:text-primary focus-visible:border-primary/55 focus-visible:text-primary disabled:cursor-not-allowed disabled:opacity-45"
                    :disabled="typeof teamChar(slot) !== 'number'"
                    :title="t('char-build.team_build_hint')"
                    @click="openPicker('build', slot)"
                >
                    <Icon icon="ri:external-link-line" class="size-3.5 shrink-0" />
                    <!-- min-w-0：槽位并排变窄后长构筑名要能被 truncate 收缩，而不是把整行撑出按钮 -->
                    <span class="min-w-0 truncate">{{ buildTitle(slot) || t("char-build.team_build_none") }}</span>
                    <span class="ml-auto flex shrink-0 items-center gap-1.5">
                        <!-- 已关联时标出查看的是哪一份 MOD 配置（A/B/C） -->
                        <span
                            v-if="teamBuild(slot) !== EMPTY_VALUE"
                            class="rounded-xs border border-primary/40 px-1 text-[0.625rem] leading-4 text-primary/85"
                            :title="t('char-build.team_build_variant')"
                        >
                            {{ teamBuildVariant(slot) }}
                        </span>
                        <Icon icon="ri:arrow-right-line" class="size-4 opacity-60" />
                    </span>
                </button>
            </div>
        </div>

        <!-- 选择器：卡片网格选中即写入并关闭（与额外精通/武器选择弹窗同一套交互）；协战构筑例外，选中后先看描述再点确定 -->
        <!-- teleport 到 body：面板外壳带 backdrop-blur，会给 fixed 弹窗造出一个错误的包含块 -->
        <Teleport to="body">
            <dialog class="modal" :class="{ 'modal-open': !!picker }">
                <div class="modal-box bg-base-300 w-11/12 max-w-3xl">
                    <button type="button" class="btn btn-circle btn-ghost btn-sm absolute top-3 right-3" @click="closePicker">
                        <Icon icon="ri:close-line" class="size-4" />
                    </button>
                    <h3 class="mb-1 text-lg font-bold">{{ pickerTitle }}</h3>
                    <p class="mb-4 text-xs text-base-content/60">{{ pickerHint }}</p>

                    <!-- 协战构筑：列表选择 -->
                    <template v-if="picker?.kind === 'build'">
                        <!-- MOD 配置变体：查看该构筑的哪一份 MOD 配置（A/B/C）；目标构筑没有所选配置时降级为 A -->
                        <div
                            class="mb-3 flex flex-wrap items-center gap-x-2 gap-y-1.5 rounded-xs border border-base-content/12 bg-base-content/5 px-2.5 py-2"
                        >
                            <span class="flex items-center gap-1">
                                <button
                                    v-for="letter in MOD_VARIANT_LETTERS"
                                    :key="letter"
                                    type="button"
                                    class="btn btn-xs h-6 min-h-0 w-6 p-0"
                                    :class="
                                        pickerVariant === letter ? 'btn-secondary' : 'btn-ghost border border-base-content/20 text-base-content/70'
                                    "
                                    :title="t('char-build.mod_variant_switch', { letter })"
                                    @click="pickerVariant = letter"
                                >
                                    {{ letter }}
                                </button>
                            </span>
                            <span class="text-[0.6875rem] text-base-content/45">{{ t("char-build.team_build_variant_hint") }}</span>
                        </div>
                        <p v-if="pickerBuildsLoading" class="py-4 text-sm text-base-content/60">
                            {{ t("char-build.team_build_loading") }}
                        </p>
                        <template v-else>
                            <!-- 列表限高滚动：描述区与底部「确定」按钮始终可见 -->
                            <div class="flex max-h-[45vh] flex-col gap-1.5 overflow-y-auto pr-1">
                                <button
                                    type="button"
                                    class="flex items-center gap-2 rounded-xs border px-2.5 py-2 text-left text-sm transition-[border-color,background-color] duration-150 ease-[ease]"
                                    :class="pickRowClass(isBuildPicked(EMPTY_VALUE))"
                                    @click="pickerBuild = EMPTY_VALUE"
                                >
                                    <span class="min-w-0 truncate">{{ t("char-build.team_build_none") }}</span>
                                </button>
                                <button
                                    v-for="build in pickerBuilds"
                                    :key="build.id"
                                    type="button"
                                    class="flex items-center gap-2 rounded-xs border px-2.5 py-2 text-left text-sm transition-[border-color,background-color] duration-150 ease-[ease]"
                                    :class="pickRowClass(isBuildPicked(build.id))"
                                    @click="pickerBuild = build.id"
                                >
                                    <span class="min-w-0 truncate">{{ build.title }}</span>
                                    <span v-if="build.author" class="ml-auto shrink-0 text-xs text-base-content/50">{{ build.author }}</span>
                                </button>
                                <p v-if="!pickerBuilds.length" class="py-4 text-center text-sm text-base-content/45">
                                    {{ t("char-build.team_build_empty_list") }}
                                </p>
                            </div>

                            <!-- 选中构筑的描述：先读描述再决定关联哪一份，未选中/选「不关联」时回落到关联说明 -->
                            <div class="mt-3 flex flex-col gap-1.5 rounded-xs border border-base-content/12 bg-base-content/5 px-2.5 py-2">
                                <div class="flex items-baseline gap-2">
                                    <span class="shrink-0 text-xs font-semibold text-base-content/70">{{ t("common.description") }}</span>
                                    <span v-if="pickerBuildDetail?.title" class="min-w-0 truncate text-[0.6875rem] text-base-content/50">
                                        {{ pickerBuildDetail.title }}
                                    </span>
                                </div>
                                <p
                                    v-if="pickerBuildDetail"
                                    class="max-h-32 overflow-y-auto text-xs leading-relaxed whitespace-pre-wrap wrap-break-word text-base-content/75"
                                >
                                    {{ pickerBuildDetail.desc || t("char-build.team_build_desc_empty") }}
                                </p>
                                <p v-else class="text-xs leading-relaxed text-base-content/45">{{ t("char-build.team_build_hint") }}</p>
                            </div>

                            <!-- 选中不写入，点确定才关联（与角色/武器的点击即选区分开，因为要先看描述） -->
                            <div class="mt-3 flex items-center justify-end gap-2 border-t border-base-content/10 pt-3">
                                <button type="button" class="btn btn-sm btn-ghost" @click="closePicker">
                                    {{ t("common.close") }}
                                </button>
                                <button type="button" class="btn btn-sm btn-primary" @click="commitBuild">
                                    {{ t("common.confirm") }}
                                </button>
                            </div>
                        </template>
                    </template>

                    <!-- 队友角色 / 队友武器：按元素或类型分组的卡片网格 -->
                    <template v-else>
                        <div v-for="group in pickerGroups" :key="group.key" class="mb-3 last:mb-0">
                            <div v-if="group.label" class="mb-2 text-xs font-semibold text-primary">{{ group.label }}</div>
                            <div class="grid gap-2 grid-cols-[repeat(auto-fill,minmax(96px,1fr))]">
                                <button
                                    v-for="option in group.options"
                                    :key="String(option.value)"
                                    type="button"
                                    class="flex flex-col items-center gap-1.5 rounded-xs border px-1.5 py-2 transition-[border-color,color,transform,scale] duration-150 ease-[ease] active:scale-[0.97]"
                                    :class="pickCardClass(isPicked(option))"
                                    @click="commitTeamOption(option.value)"
                                >
                                    <span
                                        class="grid size-9 place-items-center overflow-hidden border border-base-content/22 bg-base-content/6 data-[empty=1]:border-dashed data-[empty=1]:opacity-60"
                                        :data-empty="option.value === EMPTY_VALUE ? '1' : ''"
                                    >
                                        <img
                                            v-if="option.value !== EMPTY_VALUE && option.icon"
                                            class="size-full object-cover object-top"
                                            :src="option.icon"
                                            alt=""
                                        />
                                        <Icon
                                            v-else
                                            :icon="picker?.kind === 'char' ? 'ri:user-line' : 'ri:sword-line'"
                                            class="size-5 opacity-45"
                                        />
                                    </span>
                                    <span class="max-w-full truncate text-[0.6875rem]">{{ t(option.label) }}</span>
                                </button>
                            </div>
                        </div>
                    </template>
                </div>
                <div class="modal-backdrop" @click="closePicker" />
            </dialog>
        </Teleport>
    </div>
</template>
