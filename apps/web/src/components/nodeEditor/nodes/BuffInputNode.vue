<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { computed, reactive, ref, watch } from "vue"
import type { CharSettings } from "@/composables/useCharSettings"
import { buffData, buildTranscendTeamSides, charData, charMap, LeveledBuff, LeveledChar, LeveledWeapon, type TranscendSlotGroup, weaponData } from "@/data"
import { createBuffSelectContext, isBuffSelectable } from "@/data/buffFilter"
import { createBuffFromSettings, resolveTranscendEffectsForSettings } from "@/data/CharBuildHelper"
import { isPetRelatedBuffName } from "@/data/petTrait"
import type { TraceSettingsSource, TraceStack } from "@/data/traceEffects"
import {
    applyTraceBuffOverrides,
    isHiddenLegacyTraceBuff,
    resolveTraceOffRoots,
    setTraceRootActive,
    setTraceStackCoverage,
    setTraceStackLevel,
} from "@/data/traceEffects"
import { useNodeEditorStore } from "@/store/nodeEditor"
import { clonePlain, deriveTeamBuffs, readNodeBuffEntries, reconcileTeamBuffs } from "@/utils/nodeEditorBuild"
import BaseNode from "./BaseNode.vue"
import TraceSideEditor from "./TraceSideEditor.vue"

const { t } = useTranslation()

const props = defineProps<{
    id: string
    data: any
    type: string
    selected: boolean
}>()

const store = useNodeEditorStore()

/** 读取节点 BUFF 条目并按值拷贝，避免与节点数据共享数组引用 */
function readBuffs(): [string, number, number?][] {
    return readNodeBuffEntries(props.data).map(buff => [...buff] as [string, number, number?])
}

const buffs = ref<[string, number, number?][]>(readBuffs())
const customBuff = ref<[string, number][]>(clonePlain(props.data.customBuff ?? []))

watch(
    () => props.data.buffs,
    () => {
        buffs.value = readBuffs()
    },
    { deep: true }
)
watch(
    () => props.data.customBuff,
    () => {
        customBuff.value = clonePlain(props.data.customBuff ?? [])
    },
    { deep: true }
)

// 队友配置与 BUFF 合并在一起：BUFF 候选依赖队友角色/武器过滤
const team = reactive({
    team1: props.data.team1 ?? "-",
    team1Weapon: props.data.team1Weapon ?? "-",
    team1Build: props.data.team1Build ?? "-",
    team1BuildVariant: props.data.team1BuildVariant ?? "A",
    team2: props.data.team2 ?? "-",
    team2Weapon: props.data.team2Weapon ?? "-",
    team2Build: props.data.team2Build ?? "-",
    team2BuildVariant: props.data.team2BuildVariant ?? "A",
})

const teamBuffs = computed(() => deriveTeamBuffs([team.team1, team.team2, team.team1Weapon, team.team2Weapon]))

watch(
    () => [
        props.data.team1,
        props.data.team1Weapon,
        props.data.team1Build,
        props.data.team1BuildVariant,
        props.data.team2,
        props.data.team2Weapon,
        props.data.team2Build,
        props.data.team2BuildVariant,
    ],
    () => {
        team.team1 = props.data.team1 ?? "-"
        team.team1Weapon = props.data.team1Weapon ?? "-"
        team.team1Build = props.data.team1Build ?? "-"
        team.team1BuildVariant = props.data.team1BuildVariant ?? "A"
        team.team2 = props.data.team2 ?? "-"
        team.team2Weapon = props.data.team2Weapon ?? "-"
        team.team2Build = props.data.team2Build ?? "-"
        team.team2BuildVariant = props.data.team2BuildVariant ?? "A"
    }
)

/** 写回队友配置，并把助战 BUFF 作为普通 BUFF 增删（与构筑页的队友选择一致） */
function commitTeam() {
    const same =
        props.data.team1 === team.team1 &&
        props.data.team1Weapon === team.team1Weapon &&
        props.data.team1Build === team.team1Build &&
        props.data.team1BuildVariant === team.team1BuildVariant &&
        props.data.team2 === team.team2 &&
        props.data.team2Weapon === team.team2Weapon &&
        props.data.team2Build === team.team2Build &&
        props.data.team2BuildVariant === team.team2BuildVariant
    if (same) return
    const nextBuffs = reconcileTeamBuffs(
        buffs.value,
        [props.data.team1, props.data.team1Weapon, props.data.team2, props.data.team2Weapon],
        [team.team1, team.team1Weapon, team.team2, team.team2Weapon]
    )
    const patch: Record<string, any> = {
        team1: team.team1,
        team1Weapon: team.team1Weapon,
        team1Build: team.team1Build,
        team1BuildVariant: team.team1BuildVariant,
        team2: team.team2,
        team2Weapon: team.team2Weapon,
        team2Build: team.team2Build,
        team2BuildVariant: team.team2BuildVariant,
    }
    if (JSON.stringify(nextBuffs) !== JSON.stringify(buffs.value)) {
        buffs.value = nextBuffs
        patch.buffs = nextBuffs.map(buff => [...buff])
    }
    store.updateNodeData(props.id, patch)
}

watch(team, commitTeam, { deep: true })

const context = computed(() => store.getBuildContext(props.id))
const charBuild = computed(() => context.value?.charBuild)
const mainCharId = computed(() => charBuild.value?.char.id)

/** 组装出的完整配置（跨侧溯源效果与 requiresBuff 判定用；未接入核心时为 null） */
const buildSettings = computed(() => (context.value?.settings ?? null) as TraceSettingsSource | null)

/** 协战位角色 id（未配置时为 0，溯源区空态） */
function assistCharId(side: "assist1" | "assist2"): number {
    const id = Number(side === "assist1" ? team.team1 : team.team2)
    return Number.isFinite(id) && id > 0 ? id : 0
}
const assist1CharId = computed(() => assistCharId("assist1"))
const assist2CharId = computed(() => assistCharId("assist2"))

/** 协战位溯源状态（节点静态数据；连入构筑覆盖时编辑器锁定） */
function assistTrace(side: "assist1" | "assist2"): { traceLevel?: number; traceOffRoots?: number[]; traceStacks?: TraceStack[] } {
    const assist = props.data[side] as Record<string, any> | undefined
    if (!assist || typeof assist !== "object") return {}
    return {
        ...(typeof assist.traceLevel === "number" ? { traceLevel: assist.traceLevel } : null),
        ...(Array.isArray(assist.traceOffRoots) ? { traceOffRoots: [...assist.traceOffRoots] } : null),
        ...(Array.isArray(assist.traceStacks) ? { traceStacks: assist.traceStacks.map(entry => (Array.isArray(entry) ? [...entry] : entry)) } : null),
    }
}
const assist1Trace = computed(() => assistTrace("assist1"))
const assist2Trace = computed(() => assistTrace("assist2"))

/** 协战位手动 BUFF 名称（requiresBuff 判定用，取组装后配置） */
function assistBuffNames(side: "assist1" | "assist2"): string[] | undefined {
    const assist = (buildSettings.value as unknown as Record<string, any> | null)?.[side]
    return Array.isArray(assist?.buffs) ? assist.buffs.map((entry: [string, ...unknown[]]) => entry[0]) : undefined
}
const assist1BuffNames = computed(() => assistBuffNames("assist1"))
const assist2BuffNames = computed(() => assistBuffNames("assist2"))

/** 切换协战位某根源激活状态（写入本节点静态配置） */
function onAssistToggleTrace(side: TranscendSlotGroup, root: number) {
    if (side !== "assist1" && side !== "assist2") return
    const charId = assistCharId(side)
    if (!charId) return
    const assist = (props.data[side] ?? {}) as Record<string, any>
    const off = resolveTraceOffRoots(assist.traceOffRoots, assist.traceLevel, charId)
    store.updateNodeData(props.id, {
        [side]: {
            ...clonePlain(assist),
            traceOffRoots: setTraceRootActive({ traceOffRoots: assist.traceOffRoots, traceLevel: assist.traceLevel }, root, !off.includes(root), charId),
        },
    })
}

/** 设置协战位某根源生效等级 */
function onAssistSetTraceLevel(side: TranscendSlotGroup, root: number, level: number) {
    if (side !== "assist1" && side !== "assist2") return
    const charId = assistCharId(side)
    if (!charId) return
    const assist = (props.data[side] ?? {}) as Record<string, any>
    store.updateNodeData(props.id, {
        [side]: {
            ...clonePlain(assist),
            traceStacks: setTraceStackLevel({ traceStacks: assist.traceStacks }, root, level, charId),
        },
    })
}

/** 设置协战位某根源覆盖率 */
function onAssistSetTraceCoverage(side: TranscendSlotGroup, root: number, coverage: number) {
    if (side !== "assist1" && side !== "assist2") return
    const charId = assistCharId(side)
    if (!charId) return
    const assist = (props.data[side] ?? {}) as Record<string, any>
    store.updateNodeData(props.id, {
        [side]: {
            ...clonePlain(assist),
            traceStacks: setTraceStackCoverage({ traceStacks: assist.traceStacks }, root, coverage, charId),
        },
    })
}

/** 协战构筑连线状态：连入时经转换覆盖本位静态配置，未连线时沿用导入的静态配置 */
const wiredAssist = computed(() => {
    const result: Record<"assist1" | "assist2", string | null> = { assist1: null, assist2: null }
    for (const side of ["assist1", "assist2"] as const) {
        const edge = store.edges.find(item => item.target === props.id && item.targetHandle === side)
        if (!edge) continue
        const source = store.nodes.find(item => item.id === edge.source)
        if (!source) continue
        const label = typeof source.data.label === "string" && source.data.label.trim() ? source.data.label.trim() : source.id
        result[side] = label
    }
    return result
})
const hasCustomBuff = computed(() => buffs.value.some(buff => buff[0] === "自定义BUFF"))

const charOptions = computed(() =>
    charData.map(char => ({
        value: char.id,
        label: char.名称,
        elm: char.属性,
        icon: LeveledChar.url(char.icon),
    }))
)

const team1Options = computed(() => [
    { value: "-" as number | "-", label: "无", elm: "", icon: "/imgs/1.png" },
    ...charOptions.value.filter(char => char.value !== mainCharId.value && char.value !== team.team2),
])

const team2Options = computed(() => [
    { value: "-" as number | "-", label: "无", elm: "", icon: "/imgs/1.png" },
    ...charOptions.value.filter(char => char.value !== mainCharId.value && char.value !== team.team1),
])

const teamWeaponOptions = computed(() => [
    { value: "-" as number | "-", label: "无", type: "", icon: "/imgs/1.png" },
    ...weaponData
        .filter(weapon => weapon.类型[0] === "近战" || weapon.类型[0] === "远程")
        .map(weapon => ({
            value: weapon.id,
            label: weapon.名称,
            type: weapon.类型[1],
            icon: LeveledWeapon.url(weapon.icon),
        })),
])

function groupByKey<T extends Record<string, unknown>>(list: T[], key: keyof T): Record<string, T[]> {
    const map = new Map<string, T[]>()
    for (const item of list) {
        const k = String(item[key] ?? "")
        const group = map.get(k)
        if (group) group.push(item)
        else map.set(k, [item])
    }
    return Object.fromEntries(map)
}

const groupedTeam1Options = computed(() => groupByKey(team1Options.value, "elm"))
const groupedTeam2Options = computed(() => groupByKey(team2Options.value, "elm"))
const groupedTeamWeaponOptions = computed(() => groupByKey(teamWeaponOptions.value, "type"))
const teamSettings = computed(() => team as unknown as CharSettings)

const selectedBuffs = computed<LeveledBuff[]>(() => {
    const list = buffs.value.map(buff => {
        try {
            return createBuffFromSettings(buff[0], buff[1], customBuff.value, buff[2])
        } catch (error) {
            console.warn("节点 BUFF 实例化失败", buff[0], error)
            return new LeveledBuff({ 名称: buff[0], 等级: buff[1], mx: buff[1], lx: 1, 描述: "" } as any, buff[1])
        }
    })
    // 溯源规则覆盖同名手动 BUFF 的字段：列表展示值与构筑实际计算值保持一致（与原版页同口径）
    const settings = context.value?.settings
    const charId = charBuild.value?.char.id
    if (!settings || !charId) return list
    const overrides = resolveTranscendEffectsForSettings(settings, "main", {
        charId,
        charElement: charBuild.value?.char.属性,
        teamSides: buildTranscendTeamSides(settings, charId),
    }).buffOverrides
    return applyTraceBuffOverrides(list, overrides)
})

const buffOptions = computed(() => {
    const build = charBuild.value
    // 队友配置直接取自当前节点，保证切换队友后候选 BUFF 立即按队友来源过滤
    const ctx = createBuffSelectContext({
        charElm: build?.char.属性 ?? "",
        mainIds: [build?.char.id, build?.meleeWeapon?.id, build?.rangedWeapon?.id].filter(
            (id): id is number => typeof id === "number" && id > 0
        ),
        phantomIds: [
            charMap.get(team.team1)?.id,
            charMap.get(team.team2)?.id,
            team.team1Weapon,
            team.team2Weapon,
        ].filter((id): id is number => typeof id === "number"),
    })
    return buffData
        .filter(buff => !isPetRelatedBuffName(buff.名称))
        // 已由溯源区接管的旧 `*溯` 条目从通用选择器隐藏（与原版页同口径）
        .filter(buff => !isHiddenLegacyTraceBuff(buff.名称))
        .filter(buff => isBuffSelectable(buff, ctx))
        .map(buff => {
            const selected = buffs.value.find(item => item[0] === buff.名称)
            const lv = selected?.[1] ?? buff.mx ?? 1
            const coverage = selected?.[2] ?? 1
            const value = createBuffFromSettings(buff.名称, lv, customBuff.value, coverage)
            return {
                value,
                label: buff.名称,
                limit: buff.条件?.角色,
                description: buff.描述,
                lv,
                coverage,
                buff,
            }
        })
})

/** 写回节点数据并触发下游重算 */
function commit(nextBuffs: [string, number, number?][] = buffs.value, nextCustomBuff: [string, number][] = customBuff.value) {
    store.updateNodeData(props.id, {
        buffs: nextBuffs.map(buff => [...buff]),
        customBuff: clonePlain(nextCustomBuff),
    })
}

function toggleBuff(buff: LeveledBuff) {
    const index = buffs.value.findIndex(item => item[0] === buff.名称)
    if (index >= 0) buffs.value.splice(index, 1)
    else buffs.value.push([buff.名称, buff.等级])
    commit()
}

function setBuffLv(buff: LeveledBuff, lv: number) {
    const item = buffs.value.find(entry => entry[0] === buff.名称)
    if (!item) return
    item[1] = lv
    commit()
}

/**
 * 设置 BUFF 覆盖率：100% 时回退为两元素条目，其余追加第三元素。
 * @param buff 目标 BUFF
 * @param coverage 覆盖率（0-1）
 */
function setBuffCoverage(buff: LeveledBuff, coverage: number) {
    const item = buffs.value.find(entry => entry[0] === buff.名称)
    if (!item) return
    if (coverage >= 1) item.splice(2, 1)
    else item[2] = coverage
    commit()
}

function replaceBuffs(nextBuffs: [string, number][]) {
    buffs.value = nextBuffs.map(buff => [...buff] as [string, number])
    commit()
}

function replaceCustomBuff(nextCustomBuff: [string, number][]) {
    customBuff.value = clonePlain(nextCustomBuff)
    commit()
}
</script>

<template>
    <BaseNode v-bind="{ id, data, type, selected }">
        <div class="w-140 max-w-full space-y-2">
            <div class="flex items-center gap-3">
                <span class="text-[0.625em] font-semibold tracking-[0.3em] text-base-content/45 uppercase">队友</span>
                <span class="h-px flex-1 bg-base-content/10" aria-hidden="true" />
            </div>
            <TeamEditor
                :char-settings="teamSettings"
                :team1-options="groupedTeam1Options"
                :team2-options="groupedTeam2Options"
                :weapon-options="groupedTeamWeaponOptions"
            />
            <div class="space-y-0.5 border border-base-content/10 bg-base-content/3 px-1.5 py-1 text-[0.625em] leading-relaxed">
                <div class="flex items-center gap-2">
                    <span class="shrink-0 text-base-content/45">协战一构筑</span>
                    <span v-if="wiredAssist.assist1" class="min-w-0 flex-1 truncate text-right text-primary" :title="wiredAssist.assist1">
                        已连入 {{ wiredAssist.assist1 }}（覆盖导入配置）
                    </span>
                    <span v-else class="ml-auto shrink-0 text-base-content/40">未连入（使用导入配置）</span>
                </div>
                <div class="flex items-center gap-2">
                    <span class="shrink-0 text-base-content/45">协战二构筑</span>
                    <span v-if="wiredAssist.assist2" class="min-w-0 flex-1 truncate text-right text-primary" :title="wiredAssist.assist2">
                        已连入 {{ wiredAssist.assist2 }}（覆盖导入配置）
                    </span>
                    <span v-else class="ml-auto shrink-0 text-base-content/40">未连入（使用导入配置）</span>
                </div>
            </div>
            <div class="flex items-center gap-3">
                <span class="text-[0.625em] font-semibold tracking-[0.3em] text-base-content/45 uppercase">溯源</span>
                <span class="h-px flex-1 bg-base-content/10" aria-hidden="true" />
            </div>
            <TraceSideEditor
                v-if="assist1CharId > 0"
                side="assist1"
                :char-id="assist1CharId"
                :settings="buildSettings"
                :side-trace="assist1Trace"
                :buff-names="assist1BuffNames"
                :readonly="Boolean(wiredAssist.assist1)"
                @toggle-trace="onAssistToggleTrace"
                @set-trace-level="onAssistSetTraceLevel"
                @set-trace-coverage="onAssistSetTraceCoverage"
            />
            <TraceSideEditor
                v-if="assist2CharId > 0"
                side="assist2"
                :char-id="assist2CharId"
                :settings="buildSettings"
                :side-trace="assist2Trace"
                :buff-names="assist2BuffNames"
                :readonly="Boolean(wiredAssist.assist2)"
                @toggle-trace="onAssistToggleTrace"
                @set-trace-level="onAssistSetTraceLevel"
                @set-trace-coverage="onAssistSetTraceCoverage"
            />
            <div v-if="assist1CharId <= 0 && assist2CharId <= 0" class="text-[0.625em] text-base-content/40">未配置协战队友</div>
            <div v-if="teamBuffs.length > 0" class="text-[0.625em] text-base-content/45">
                计入助战 BUFF：{{ teamBuffs.map(([name]) => name).join("、") }}
            </div>
            <div class="flex items-center gap-3">
                <span class="text-[0.625em] font-semibold tracking-[0.3em] text-base-content/45 uppercase">BUFF</span>
                <span class="h-px flex-1 bg-base-content/10" aria-hidden="true" />
            </div>
            <BuffEditer
                :buff-options="buffOptions"
                :selected-buffs="selectedBuffs"
                :char-build="charBuild"
                @toggle-buff="toggleBuff"
                @set-buff-lv="setBuffLv"
                @set-buff-coverage="setBuffCoverage"
                @replace-buffs="replaceBuffs"
                @replace-custom-buff="replaceCustomBuff"
            />
            <template v-if="hasCustomBuff">
                <div class="flex items-center gap-3">
                    <span class="text-[0.625em] font-semibold tracking-[0.3em] text-base-content/45 uppercase">
                        {{ t("char-build.custom_buff") }}
                    </span>
                    <span class="h-px flex-1 bg-base-content/10" aria-hidden="true" />
                </div>
                <CustomBuffEditor :buffs="customBuff" @submit="replaceCustomBuff" />
            </template>
        </div>
    </BaseNode>
</template>
