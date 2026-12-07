<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { computed, onMounted, ref, watch } from "vue"
import { useRoute, useRouter } from "vue-router"
import { type RankingList, type RankingListItem, rankingListQuery, rankingListsQuery } from "@/api/graphql"
import { requestBuildTargetValues, type SharedTargetValueItem } from "@/composables/useBuildIncomeWorker"
import { normalizeCharSettings } from "@/composables/useCharSettings"
import { buffData, buffMap, type CharSettings, charMap, getTeamTargetLabel, LeveledChar, monsterStubData } from "@/data"
import { createCharBuildFromSettings } from "@/data/CharBuildHelper"
import { createWorkerSnapshot } from "@/data/CharBuildSnapshot"
import { useInvStore } from "@/store/inv"
import { format100, formatBigNumber } from "@/util"
import { materializeLinkedAssists } from "@/utils/assist-materialize"
import { formatDateTime } from "@/utils/time"

const { t } = useTranslation()

type RankedItem = {
    id: string
    charId: number
    buildId: string
    title: string
    charName: string
    charIcon: string
    authorName: string
    authorQq: string | number | undefined | null
    baseName: string
    targetFunction: string
    /** 结果行标签：与目标函数卡同一条规则，无可用名称时为 null（显示「合计」） */
    targetLabel: string | null
    dps: number
    updateAt: number
}

const route = useRoute()
const router = useRouter()
const inv = useInvStore()
const rankingOptions = ref<RankingList[]>([])
const ranking = ref<RankingList | null>(null)
const loading = ref(false)
const switching = ref(false)
const rankedItems = ref<RankedItem[]>([])
/** 敌人抗性可选值（与构筑页保持一致）：0 = 无抗，0.5 = 正抗（强抗），-4 = 负抗（弱抗） */
const enemyResistanceOptions = [0, 0.5, -4]
/** 敌人抗性覆盖：null = 沿用构筑自身的敌人抗性，其余值 = 覆盖到榜单全部构筑的敌人抗性 */
const resistanceOverride = ref<number | null>(null)
/** 防御覆盖可用木桩：木桩怪物 id 即其防御值（见 monster.data.ts 中的生命木桩） */
const enemyDefenseOptions = monsterStubData.filter(stub => !stub.es).map(stub => stub.id)
/** 敌人防御覆盖：null = 沿用构筑自身的敌人，其余值 = 把敌人怪物 id 替换为对应防御木桩 */
const defenseOverride = ref<number | null>(null)
/** 月阶场地 BUFF 名称前缀：静态表中的名称为「狩月人之阶」「狩月人之阶2」…… */
const MOON_BUFF_PREFIX = "狩月人之阶"
/**
 * 月阶 BUFF 显示名：第 1–8 期呈现为 1.1–1.8，
 * 第 9 期起进入 2.x（预期第 9 期就是 2.0 月阶，故显示为 2.0）。
 * @param name BUFF 名称
 * @returns 显示名
 */
function moonBuffLabel(name: string) {
    const period = Number(name.slice(MOON_BUFF_PREFIX.length)) || 1
    return period >= 9 ? `2.${period - 9}` : `1.${period}`
}
/**
 * 月阶场地 BUFF 可选值：显示名按期数编码，原始名称用于写入构筑配置。
 */
const moonBuffOptions = buffData
    .filter(buff => buff.名称.startsWith(MOON_BUFF_PREFIX))
    .map(buff => ({
        name: buff.名称,
        label: moonBuffLabel(buff.名称),
        description: buff.描述,
    }))
/** 月阶 BUFF 覆盖：null = 不追加，其余值 = 给榜单全部构筑追加该月阶场地 BUFF */
const moonBuffOverride = ref<string | null>(null)
/** 当前所选月阶 BUFF 的显示名 */
const moonBuffOverrideLabel = computed(
    () => moonBuffOptions.find(option => option.name === moonBuffOverride.value)?.label ?? ""
)
/** 是否正在按覆盖后的抗性/防御重算榜单 DPS */
const computing = ref(false)
/** 榜单条目的服务端原始数据：覆盖抗性/防御后基于它重新计算，无需重复请求 */
const rawItems = ref<RankingListItem[]>([])
/** 重算任务令牌：覆盖值被再次修改时用于丢弃过期的重算任务 */
let recomputeToken = 0

const rankingId = computed(() => String(route.params.id || ""))

/**
 * 解析榜单构筑并套用覆盖值；返回 null 表示配置损坏，整条按 0 计。
 * @param build 榜单条目关联的构筑
 * @param resistanceValue 抗性覆盖值（null 表示沿用构筑自身敌人抗性）
 * @param defenseValue 防御覆盖值，即木桩怪物 id（null 表示沿用构筑自身敌人）
 * @param moonBuffValue 月阶 BUFF 名称（null 表示不追加）
 * @returns 归一化并覆盖后的配置
 */
function prepareBuildSettings(build: RankingListItem["build"], resistanceValue: number | null, defenseValue: number | null, moonBuffValue: string | null) {
    if (!build) return null
    try {
        const settings = normalizeCharSettings(JSON.parse(build.charSettings))
        // 抗性覆盖：覆盖构筑中的敌人抗性字段后重新计算 DPS
        if (resistanceValue !== null) {
            settings.enemyResistance = resistanceValue
        }
        // 防御覆盖：替换底层敌人怪物 id，复用木桩自带的防御值重算 DPS
        if (defenseValue !== null) {
            settings.enemyId = defenseValue
        }
        // 月阶 BUFF 覆盖：构筑未自带时追加所选场地 BUFF，等级取其默认最大层数
        if (moonBuffValue !== null && !settings.buffs.some(([name]) => name === moonBuffValue)) {
            settings.buffs.push([moonBuffValue, buffMap.get(moonBuffValue)?.mx || 1])
        }
        return settings
    } catch (error) {
        console.error("解析榜单构筑配置失败", error)
        return null
    }
}

/**
 * 切换防御覆盖值；null 表示恢复为各构筑默认的敌人，切换后立即按新防御重算榜单。
 * @param value 防御覆盖值（木桩怪物 id）
 */
function setDefenseOverride(value: number | null) {
    if (defenseOverride.value === value) return
    defenseOverride.value = value
    if (rawItems.value.length > 0) {
        void rebuildRankedItems()
    }
}

/**
 * 切换月阶 BUFF 覆盖值；null 表示不追加，切换后立即按新 BUFF 重算榜单。
 * @param value 月阶 BUFF 名称
 */
function setMoonBuffOverride(value: string | null) {
    if (moonBuffOverride.value === value) return
    moonBuffOverride.value = value
    if (rawItems.value.length > 0) {
        void rebuildRankedItems()
    }
}

/**
 * 按当前抗性/防御/月阶 BUFF 覆盖值重算全部条目目标值并重新排序。
 * 与构筑页目标函数卡同一口径：物化链接协战后按「队伍合计」批量交 worker 求值，
 * 单条配置损坏 / 装配失败按 0 计，不影响其余条目。
 */
async function rebuildRankedItems() {
    const token = ++recomputeToken
    computing.value = true
    try {
        const source = rawItems.value
        const parsed = source.map(item => ({
            item,
            settings: prepareBuildSettings(item.build, resistanceOverride.value, defenseOverride.value, moonBuffOverride.value),
        }))
        // 物化链接的在线协战构筑（本地空 loadout 的备用路径），再组装 worker 快照批量求值
        const entries: { item: RankingListItem; settings: CharSettings; snapshot: SharedTargetValueItem }[] = []
        await Promise.all(
            parsed.map(async ({ item, settings }) => {
                if (!settings || !item.build) return
                const materialized = await materializeLinkedAssists(settings)
                // 覆盖值在物化等待期间被再次修改时，丢弃本次过期结果
                if (token !== recomputeToken) return
                try {
                    const build = createCharBuildFromSettings(item.build.charId, materialized, inv)
                    entries.push({
                        item,
                        settings: materialized,
                        snapshot: { key: item.id, build: createWorkerSnapshot(build) },
                    })
                } catch (error) {
                    console.error("组装榜单构筑快照失败", item.buildId, error)
                }
            })
        )
        if (token !== recomputeToken) return
        let values: Record<string, number> = {}
        if (entries.length > 0) {
            try {
                values = await requestBuildTargetValues(entries.map(entry => entry.snapshot))
            } catch (error) {
                console.error("榜单目标值计算失败", error)
            }
        }
        if (token !== recomputeToken) return
        const settingsById = new Map(entries.map(entry => [entry.item.id, entry.settings]))
        const next: RankedItem[] = source.map(item => {
            const char = charMap.get(item.charId)
            const settings = settingsById.get(item.id) ?? null
            return {
                id: item.id,
                charId: item.charId,
                buildId: item.buildId,
                title: item.build?.title || item.buildId,
                charName: char?.名称 || "-",
                charIcon: LeveledChar.url(char?.icon),
                authorName: item.build?.user?.name || "匿名",
                authorQq: item.build?.user?.qq || 0,
                baseName: settings?.baseName || "-",
                targetFunction: settings?.targetFunction || "-",
                targetLabel: settings ? getTeamTargetLabel(settings, item.charId) : null,
                dps: values[item.id] ?? 0,
                updateAt: item.build?.updateAt || item.updateAt,
            } satisfies RankedItem
        })
        next.sort((a, b) => b.dps - a.dps)
        rankedItems.value = next
    } finally {
        if (token === recomputeToken) {
            computing.value = false
        }
    }
}

async function mapRanking(result: RankingList | null) {
    ranking.value = result || null
    rawItems.value = result?.items || []
    await rebuildRankedItems()
}

/**
 * 切换抗性覆盖值；null 表示恢复为各构筑默认的敌人抗性，切换后立即按新抗性重算榜单。
 * @param value 抗性覆盖值
 */
function setResistanceOverride(value: number | null) {
    if (resistanceOverride.value === value) return
    resistanceOverride.value = value
    if (rawItems.value.length > 0) {
        void rebuildRankedItems()
    }
}

async function loadRankingList() {
    const result = await rankingListsQuery({}, { requestPolicy: "network-only" }).catch(() => [])
    rankingOptions.value = result || []
}

async function loadRanking() {
    loading.value = true
    try {
        if (!rankingId.value) {
            if (!rankingOptions.value.length) {
                await loadRankingList()
            }
            const first = rankingOptions.value[0]
            if (first) {
                await router.replace(`/ranking/${first.id}`)
                return
            }
            await mapRanking(null)
            return
        }
        const result = await rankingListQuery({ id: rankingId.value }, { requestPolicy: "network-only" })
        await mapRanking(result || null)
    } finally {
        loading.value = false
    }
}

async function switchRanking(id: string) {
    if (!id || id === rankingId.value) return
    switching.value = true
    try {
        await router.push(`/ranking/${id}`)
    } finally {
        switching.value = false
    }
}

watch(
    () => route.params.id,
    () => {
        if (rankingOptions.value.length) {
            loadRanking()
        }
    }
)

onMounted(async () => {
    await loadRankingList()
    await loadRanking()
})
</script>

<template>
    <ScrollArea class="h-full">
        <div class="mx-auto flex max-w-7xl flex-col gap-4 p-4 sm:p-5">
            <div class="stagger-rise flex flex-col gap-4">
                <section class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm sm:p-4">
                    <div class="flex flex-col gap-4">
                        <div class="flex flex-wrap items-center justify-between gap-3">
                            <div class="min-w-0">
                                <p
                                    class="mb-1.5 inline-flex items-center gap-2 text-[0.625rem] font-semibold tracking-[0.32em] text-primary uppercase"
                                >
                                    <span class="h-px w-5 bg-primary" aria-hidden="true" />
                                    Ranking
                                </p>
                                <h1
                                    class="truncate font-orbitron text-xl leading-tight font-bold tracking-tight text-base-content sm:text-2xl"
                                >
                                    {{ ranking?.name }}
                                </h1>
                                <div class="mt-2.5 flex flex-wrap gap-x-3 gap-y-1 text-xs text-base-content/55">
                                    <span v-if="ranking?.desc">{{ ranking?.desc }}</span>
                                    <span>条目 {{ rankedItems.length }}</span>
                                    <span class="tabular-nums">更新时间 {{ ranking ? formatDateTime(ranking.updateAt) : "-" }}</span>
                                </div>
                            </div>

                            <span
                                class="inline-flex h-6 shrink-0 items-center rounded-xs border px-2 text-[0.6875rem] transition-colors duration-150"
                                :class="
                                    loading || switching || computing
                                        ? 'border-primary/40 bg-primary/10 font-semibold text-primary'
                                        : 'border-base-content/15 text-base-content/50'
                                "
                            >
                                {{ loading || computing ? "计算中" : switching ? "切换中" : "就绪" }}
                            </span>
                        </div>

                        <ScrollArea :vertical="false" horizontal>
                            <div class="flex items-center gap-1.5 pb-1">
                                <button
                                    v-for="item in rankingOptions"
                                    :key="item.id"
                                    type="button"
                                    class="shrink-0 cursor-pointer whitespace-nowrap rounded-xs border px-3 py-1.5 text-xs transition-colors duration-150 active:scale-[0.97]"
                                    :class="
                                        rankingId === item.id
                                            ? 'border-primary bg-primary font-semibold text-primary-content'
                                            : 'border-base-content/20 text-base-content/60 hover:border-primary/60 hover:text-primary'
                                    "
                                    @click="switchRanking(item.id)"
                                >
                                    {{ item.name }}
                                </button>
                            </div>
                        </ScrollArea>

                        <div class="flex flex-col gap-2">
                            <div class="flex flex-wrap items-center gap-x-2 gap-y-1.5 border-t border-base-content/8 pt-3">
                                <span class="mr-1 shrink-0 text-xs text-base-content/55">{{
                                    t("ranking-view.enemy_resistance_coverage")
                                }}</span>
                                <button
                                    type="button"
                                    class="shrink-0 cursor-pointer whitespace-nowrap rounded-xs border px-3 py-1.5 text-xs transition-colors duration-150 active:scale-[0.97]"
                                    :class="
                                        resistanceOverride === null
                                            ? 'border-primary bg-primary font-semibold text-primary-content'
                                            : 'border-base-content/20 text-base-content/60 hover:border-primary/60 hover:text-primary'
                                    "
                                    @click="setResistanceOverride(null)"
                                >
                                    {{ t("默认") }}
                                </button>
                                <button
                                    v-for="res in enemyResistanceOptions"
                                    :key="res"
                                    type="button"
                                    class="shrink-0 cursor-pointer whitespace-nowrap rounded-xs border px-3 py-1.5 font-mono text-xs tabular-nums transition-colors duration-150 active:scale-[0.97]"
                                    :class="
                                        resistanceOverride === res
                                            ? 'border-primary bg-primary font-semibold text-primary-content'
                                            : 'border-base-content/20 text-base-content/60 hover:border-primary/60 hover:text-primary'
                                    "
                                    @click="setResistanceOverride(res)"
                                >
                                    {{ format100(res) }}
                                </button>
                                <span class="text-[0.6875rem] tabular-nums text-base-content/40">
                                    {{ resistanceOverride === null ? "使用默认抗性" : `抗性统一为 ${format100(resistanceOverride)}` }}
                                </span>
                            </div>

                            <div class="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                                <span class="mr-1 shrink-0 text-xs text-base-content/55">{{
                                    t("ranking-view.enemy_defense_coverage")
                                }}</span>
                                <button
                                    type="button"
                                    class="shrink-0 cursor-pointer whitespace-nowrap rounded-xs border px-3 py-1.5 text-xs transition-colors duration-150 active:scale-[0.97]"
                                    :class="
                                        defenseOverride === null
                                            ? 'border-primary bg-primary font-semibold text-primary-content'
                                            : 'border-base-content/20 text-base-content/60 hover:border-primary/60 hover:text-primary'
                                    "
                                    @click="setDefenseOverride(null)"
                                >
                                    {{ t("默认") }}
                                </button>
                                <button
                                    v-for="def in enemyDefenseOptions"
                                    :key="def"
                                    type="button"
                                    class="shrink-0 cursor-pointer whitespace-nowrap rounded-xs border px-3 py-1.5 font-mono text-xs tabular-nums transition-colors duration-150 active:scale-[0.97]"
                                    :class="
                                        defenseOverride === def
                                            ? 'border-primary bg-primary font-semibold text-primary-content'
                                            : 'border-base-content/20 text-base-content/60 hover:border-primary/60 hover:text-primary'
                                    "
                                    @click="setDefenseOverride(def)"
                                >
                                    {{ def.toLocaleString() }}
                                </button>
                                <span class="text-[0.6875rem] tabular-nums text-base-content/40">
                                    {{ defenseOverride === null ? "使用默认防御" : `防御统一为 ${defenseOverride.toLocaleString()}` }}
                                </span>
                            </div>

                            <div class="flex flex-wrap items-center gap-x-2 gap-y-1.5">
                                <span class="mr-1 shrink-0 text-xs text-base-content/55">{{ t("ranking-view.moon_rank_buff") }}</span>
                                <button
                                    type="button"
                                    class="shrink-0 cursor-pointer whitespace-nowrap rounded-xs border px-3 py-1.5 text-xs transition-colors duration-150 active:scale-[0.97]"
                                    :class="
                                        moonBuffOverride === null
                                            ? 'border-primary bg-primary font-semibold text-primary-content'
                                            : 'border-base-content/20 text-base-content/60 hover:border-primary/60 hover:text-primary'
                                    "
                                    @click="setMoonBuffOverride(null)"
                                >
                                    {{ t("默认") }}
                                </button>
                                <button
                                    v-for="buff in moonBuffOptions"
                                    :key="buff.name"
                                    type="button"
                                    :title="buff.description"
                                    class="shrink-0 cursor-pointer whitespace-nowrap rounded-xs border px-3 py-1.5 text-xs transition-colors duration-150 active:scale-[0.97]"
                                    :class="
                                        moonBuffOverride === buff.name
                                            ? 'border-primary bg-primary font-semibold text-primary-content'
                                            : 'border-base-content/20 text-base-content/60 hover:border-primary/60 hover:text-primary'
                                    "
                                    @click="setMoonBuffOverride(buff.name)"
                                >
                                    {{ buff.label }}
                                </button>
                                <span class="text-[0.6875rem] tabular-nums text-base-content/40">
                                    {{ moonBuffOverride === null ? "未添加月阶BUFF" : `已添加 ${moonBuffOverrideLabel}` }}
                                </span>
                            </div>
                        </div>
                    </div>
                </section>

                <section class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm sm:p-4">
                    <div v-if="loading && rankedItems.length === 0" class="grid gap-2.5">
                        <div
                            v-for="index in 5"
                            :key="index"
                            class="h-24 animate-pulse rounded-xs border border-base-content/10 bg-base-content/3"
                        ></div>
                    </div>

                    <div
                        v-else-if="rankedItems.length === 0"
                        class="flex min-h-96 flex-col items-center justify-center rounded-xs border border-dashed border-base-content/15 px-6 py-12 text-center text-sm text-base-content/45"
                    >
                        <Icon icon="ri:trophy-line" class="mb-4 h-12 w-12 opacity-40" />
                        {{ t("ranking-view.no_entries") }}
                    </div>

                    <div v-else class="grid gap-2.5">
                        <article
                            v-for="(item, index) in rankedItems"
                            :key="item.id"
                            class="group relative overflow-hidden rounded-xs border bg-base-content/3 p-4 transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/50"
                            :class="index < 3 ? 'border-primary/40' : 'border-base-content/12'"
                        >
                            <span
                                class="absolute inset-y-0 left-0 z-10 w-0.75 bg-primary transition-opacity duration-200"
                                :class="index < 3 ? 'opacity-100' : 'opacity-0'"
                                aria-hidden="true"
                            />

                            <div class="relative flex items-center gap-4 flex-wrap">
                                <div class="size-14 shrink-0 overflow-hidden rounded-xs border border-base-content/10 bg-base-content/5">
                                    <ImageFallback :src="item.charIcon" :alt="item.charName" class="h-full w-full object-cover object-top">
                                        <img
                                            src="/imgs/webp/T_Head_Empty.webp"
                                            :alt="item.charName"
                                            class="h-full w-full object-cover object-top"
                                        />
                                    </ImageFallback>
                                </div>

                                <div class="min-w-0 flex-1">
                                    <div class="flex items-center gap-2.5 min-w-24">
                                        <span
                                            class="shrink-0 rounded-xs border border-primary/40 bg-primary/10 px-1.5 py-0.5 text-[0.6875rem] font-medium text-primary"
                                        >
                                            {{ t(item.charName) }}
                                        </span>
                                        <SRouterLink
                                            :to="`/char/${item.charId}/${item.buildId}`"
                                            class="truncate text-base font-semibold text-base-content transition-colors duration-150 hover:text-primary"
                                        >
                                            {{ item.title }}
                                        </SRouterLink>
                                    </div>
                                    <div class="mt-2.5 flex flex-wrap items-center gap-x-4 gap-y-1.5 text-xs text-base-content/55">
                                        <div class="flex items-center gap-2">
                                            <QQAvatar class="size-6" :qq="item.authorQq" :name="item.authorName" />
                                            <span class="whitespace-nowrap">{{ item.authorName }}</span>
                                        </div>
                                        <span class="tabular-nums">{{ formatDateTime(item.updateAt) }}</span>
                                    </div>
                                </div>

                                <div class="flex shrink-0 gap-2">
                                    <div class="rounded-xs border border-base-content/10 bg-base-content/3 px-3 py-2">
                                        <div
                                            class="max-w-40 truncate text-[0.6875rem] text-base-content/55"
                                            :title="`${item.baseName} - ${item.targetFunction}`"
                                        >
                                            {{ item.targetLabel ?? t("transcend-build.mode_total") }}
                                        </div>
                                        <div
                                            class="mt-1 font-orbitron text-xl font-bold tabular-nums text-primary"
                                            :title="Math.round(item.dps).toLocaleString()"
                                        >
                                            {{ formatBigNumber(item.dps) }}
                                        </div>
                                    </div>
                                    <div class="w-28 rounded-xs border border-primary/30 bg-primary/10 px-3 py-2">
                                        <div class="text-[0.6875rem] text-base-content/55">{{ t("ranking-view.ranking") }}</div>
                                        <div class="mt-1 font-orbitron text-xl font-bold tabular-nums text-primary">#{{ index + 1 }}</div>
                                    </div>
                                </div>
                            </div>
                        </article>
                    </div>
                </section>
            </div>
        </div>
    </ScrollArea>
</template>
