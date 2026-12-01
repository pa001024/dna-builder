<script lang="ts" setup>
import { useTranslation } from "i18next-vue"
import { computed, ref, watch } from "vue"
import { useGameText } from "@/composables/useGameText"
import { useSearchParam } from "@/composables/useSearchParam"
import type { Dungeon, RewardChild } from "@/data"
import {
    defenceData,
    getSeasonDungeonRuleId,
    ironSurvivalData,
    ironSurvivalDungeonData,
    isSeasonVariantDungeon,
    LeveledChar,
    LeveledMonsterHelper,
    MonsterLevelUpperLimit,
    resourceMap,
    rewardMap,
} from "@/data"
import { IronSurvivalMonsterLevelLimit, MaxMonsterLevelLimit } from "@/data/d/const.data"
import { commissionTiers } from "@/data/d/dnaseason.data"
import { getDungeonType } from "@/utils/dungeon-utils"
import { getRewardDetails, RewardItem as RewardItemType } from "@/utils/reward-utils"
import { buildSeasonTierRows, type JourneyCommissionRow, type SeasonTierRow } from "@/utils/transcendence-journey"
import type { NestRow } from "@/utils/transcendence-nest"
import type { RiftFloorRow } from "@/utils/transcendence-rift"

/** 螺旋楼层挑战行：文案与掉率由螺旋页预解析（组件不引 500 层数据包） */
interface RiftFloorChallengeRow {
    id: number
    title: string
    detailTitle: string
    detailDesc: string
    rates: number[]
}

/** 螺旋楼层解锁档位：难度名文案键 + 档内罗马序号（§90 不显示档位 ID / 「N 档」） */
interface RiftFloorTierRow {
    id: number
    nameKey: string
    nameTier: string
}

/** 螺旋副本候选：楼层副本引用缺失时由页面提供（24001 / 24002） */
interface RiftDungeonOption {
    id: number
    name: string
}

const props = defineProps<{
    dungeon: Dungeon
    /** 初始展示等级（默认取 dungeon.lv；爬塔楼层等场景按楼层怪物等级传入） */
    initialLevel?: number
    /** 梦魇迷境赛季字段：钥匙 / 首领 / 档位奖励（不传时组件行为与原来一致） */
    nest?: NestRow
    /** 委托赛季字段：规则 id / 档位奖励；怪物已由副本「怪物」页签展示，不重复 */
    commission?: JourneyCommissionRow
    /** 螺旋迷境楼层：时限 / 计分 / 怪组 / 通关奖励等赛季字段（不传时组件行为与原来一致） */
    riftFloor?: RiftFloorRow
    /** 楼层挑战（文案已清洗）；缺省时不渲染挑战区块 */
    riftChallenges?: RiftFloorChallengeRow[]
    /** 楼层解锁档位（难度名）；缺省时不渲染档位区块 */
    riftTiers?: RiftFloorTierRow[]
    /** 螺旋副本候选：副本数据同构且无 floorType 对应证据，由详情头部切换 */
    riftDungeonOptions?: RiftDungeonOption[]
}>()

const emit = defineEmits<{
    (event: "select-rift-dungeon", id: number): void
}>()

const { gt } = useGameText()
const { t } = useTranslation()

const currentLevel = ref(props.initialLevel ?? props.dungeon.lv)
const ENDLESS_MAX_WAVE = 99
const ENDLESS_LEVEL_STEP = 5
const IRON_SURVIVAL_MONSTER_HP_MULTIPLIER = 8
const maxMonsterLevel = computed(() => {
    return props.dungeon.id in ironSurvivalDungeonData ? IronSurvivalMonsterLevelLimit : MonsterLevelUpperLimit
})
type SpawnWave = NonNullable<Dungeon["spawn"]>[number]
type SpawnGenerator = SpawnWave[number]
type SpawnMonsterInfo = NonNullable<SpawnGenerator["m"]>[number]
type SpawnGroupInfo = NonNullable<SpawnGenerator["mg"]>[number]
type SpawnGroupMemberInfo = NonNullable<SpawnGroupInfo["m"]>[number]
type SpawnTagMonsterInfo = NonNullable<SpawnGenerator["sm"]>[number]
type DetailTab = "monster" | "wave" | "reward"
type RewardCostValue = number | [number, number, "Mod" | "Draft"]
const endlessStartWave = ref(1)
const endlessEndWave = ref(2)
const useNihaoBoxBonus = ref(false)
const useMobileSpawnRadius = ref(false)

interface CumulativeRewardBucket {
    key: string
    t: string
    id: number
    n: string
    d?: 1
    amount: number
}

interface CumulativeRewardDisplayItem {
    key: string
    name: string
    value: RewardCostValue
    amount: number
}

/**
 * 根据副本数据选择默认页签：有奖励（副本奖励组或赛季难度档奖励）优先奖励页签，
 * 否则优先展示信息量最大的怪物页签。
 * @param dungeon 副本数据
 * @param hasSeasonTierReward 是否有赛季难度档奖励
 * @returns 默认页签
 */
function getDefaultDetailTab(dungeon: Dungeon, hasSeasonTierReward: boolean): DetailTab {
    if (dungeon.r?.length || dungeon.sr?.length || hasSeasonTierReward) {
        return "reward"
    }

    if (dungeon.m?.length || dungeon.sm?.length) {
        return "monster"
    }

    if (dungeon.spawn?.length) {
        return "wave"
    }

    return "monster"
}

/**
 * 赛季拓展档位奖励（梦魇 / 委托共用同一份行结构）。
 * 未传赛季 props 时（如 /db/dungeon/28106 直链）按数据层规则 id 自行解析，
 * 保证「等级只跟难度档走」的口径在所有入口一致。
 */
const seasonTierRows = computed<SeasonTierRow[]>(() => {
    const propRows = props.nest?.tiers ?? props.commission?.tiers
    if (propRows?.length) {
        return propRows
    }

    const ruleId = getSeasonDungeonRuleId(props.dungeon.id)
    if (ruleId === undefined) {
        return []
    }

    return buildSeasonTierRows(commissionTiers.find(group => group.ruleId === ruleId))
})

/** 赛季难度档深链参数；0 表示未选择，回落到该副本的第一档 */
const selectedSeasonTierId = useSearchParam<number>("tier", 0)

/** 赛季副本的当前难度档行：等级/奖励都以它为准（怪物等级只跟难度档走，与副本表 lv 无关） */
const activeSeasonTier = computed(() => {
    const rows = seasonTierRows.value
    if (!rows.length) {
        return null
    }

    return rows.find(row => row.tierId === selectedSeasonTierId.value) ?? rows[0]
})

/** 当前难度档的赛季奖励组（奖励页签主展示项）；非赛季副本为 null */
const activeSeasonTierReward = computed(() => (activeSeasonTier.value?.reward ? activeSeasonTier.value : null))

/** 当前副本的赛季奖励规则 id（CommissionsTierRule）：赛季页传行时取行，直链按数据层口径自行解析 */
const seasonRuleId = computed(() => props.nest?.difficulty ?? props.commission?.ruleId ?? getSeasonDungeonRuleId(props.dungeon.id))

/**
 * 梦魇 Boss 的特定暗金掉落（蚀刻系列戒指，RewardView 的 UNIEQUIP_PREVIEW 预览资源）：
 * 同一规则跨 16 档恒定，不随页首难度档联动；普通委托规则没有此标注。
 */
const seasonUniqueEquip = computed(() => {
    if (seasonRuleId.value === undefined) {
        return null
    }
    const resourceId = commissionTiers.find(group => group.ruleId === seasonRuleId.value)?.uniqueEquipResourceId
    if (resourceId === undefined) {
        return null
    }
    const resource = resourceMap.get(resourceId)
    return resource ? { resourceId, resource } : null
})

/**
 * 副本表自带的掉落奖励是否适用：赛季副本（梦魇/委托）的奖励由难度档规则接管，
 * 副本表从模板继承的通用无尽波奖励（r/sr）并不实际产出，整组屏蔽。
 */
const useDungeonTableRewards = computed(() => !activeSeasonTier.value)

/** 奖励页签计数：副本奖励组 + 特殊奖励组 + 赛季难度档奖励（按选中的档位只算一组；赛季副本不计模板奖励） */
const rewardTabCount = computed(() => {
    const tableCount = useDungeonTableRewards.value ? (props.dungeon.ac?.length || props.dungeon.r?.length || 0) + (props.dungeon.sr?.length || 0) : 0

    return tableCount + (activeSeasonTierReward.value ? 1 : 0)
})

/** 赛季副本的奖励是主内容，默认落在奖励页签；非赛季副本行为不变 */
const activeTab = useSearchParam<DetailTab>("tab", getDefaultDetailTab(props.dungeon, activeSeasonTierReward.value !== null))

const detailTabs = computed(() => [
    { label: `${t("db-dungeon-detail.tab_reward")} (${rewardTabCount.value})`, value: "reward" },
    { label: `${t("db-dungeon-detail.tab_monster")} (${(props.dungeon.m?.length || 0) + (props.dungeon.sm?.length || 0)})`, value: "monster" },
    {
        label: `${t("db-dungeon-detail.tab_wave")} (${props.dungeon.t === "IronSurvival" ? getDungeonType(props.dungeon.t).label : props.dungeon.spawn?.length || 0})`,
        value: "wave",
    },
])

/**
 * 判断副本是否为无尽任务。
 * @returns 是否为无尽任务
 */
const isEndlessDungeon = computed(() => {
    if (props.dungeon.t === "DefenceMove") return false
    return props.dungeon.n.includes("无尽") || props.dungeon.ts?.includes("无尽")
})

/**
 * 获取当前副本怪物生命倍率。
 * 深境探险与扼守灾厄副本的怪物均为 8 倍生命。
 * @returns 生命与护盾倍率
 */
function getDungeonMonsterHpMultiplier(): number {
    return props.dungeon.id in ironSurvivalDungeonData ? IRON_SURVIVAL_MONSTER_HP_MULTIPLIER : 1
}

/**
 * 赛季玩法「步入梦乡」副本（委托 / 梦魇迷境 / 螺旋迷境）的怪物使用季节变体战斗属性。
 * 判定按数据层共享口径（isSeasonVariantDungeon），与副本来源（赛季页传入 / 直链 / 奖励反查）无关。
 */
const useSeasonVariantStats = computed(() => isSeasonVariantDungeon(props.dungeon))

/**
 * 是否为铁血副本（深境探险），使用等级区间滑块。
 */
const isIronSurvivalDungeon = computed(() => props.dungeon.id in ironSurvivalDungeonData)

const asyncCombatNormalRooms = computed(() => (props.dungeon.ac ?? []).filter(item => !item.t))
const asyncCombatFreeRooms = computed(() => (props.dungeon.ac ?? []).filter(item => item.t === 1))

/** 联袂演绎奖励倍率档位:普通房四档,免费房固定 1000%。 */
const ASYNC_COMBAT_MULTIPLIERS = [1, 2, 8, 20] as const
const ASYNC_COMBAT_FREE_MULTIPLIER = 10
const asyncCombatIsFree = ref(false)
const asyncCombatMultiplier = ref<number>(20)
const asyncCombatLeadCount = ref(1)

/** 当前生效倍率:免费房固定 10 倍,普通房按所选倍率。 */
const asyncCombatActiveMultiplier = computed(() => (asyncCombatIsFree.value ? ASYNC_COMBAT_FREE_MULTIPLIER : asyncCombatMultiplier.value))

/** MVP 档总百分比(含参与奖励,随主演人数线性增加):5 + 30 + 3 × 主演人数。 */
const asyncCombatMvpTotalPercent = computed(() => 35 + 3 * Math.max(0, Math.floor(asyncCombatLeadCount.value)))

/** 联袂演绎基础奖励:免费房勾选时用免费房清单,否则用普通房清单。 */
const asyncCombatBaseRooms = computed(() => (asyncCombatIsFree.value ? asyncCombatFreeRooms.value : asyncCombatNormalRooms.value))

/**
 * 计算联袂演绎某档最终奖励:基础奖励 × 倍率 × 档位百分比(整数百分比,向下取整)。
 * @param base 基础奖励数量
 * @param percent 档位百分比整数(如 5 表示 5%)
 * @returns 向下取整后的最终奖励数量
 */
function getAsyncCombatRewardAmount(base: number, percent: number): number {
    return Math.floor((base * asyncCombatActiveMultiplier.value * percent) / 100)
}

/**
 * 计算结束波次对应的等级基数（每波 +5，最高为副本等级上限）。
 * 铁血副本直接取等级区间的实际覆盖末档（结束等级不含）。
 */
const endlessLevelBase = computed(() => {
    if (isIronSurvivalDungeon.value) {
        return selectedIronEndLevel.value - ENDLESS_LEVEL_STEP
    }

    const level = props.dungeon.lv + (displayEndWave.value - 1) * ENDLESS_LEVEL_STEP
    return Math.min(maxMonsterLevel.value, level)
})

/**
 * 计算起始波次对应的等级基数（每波 +5，最高为副本等级上限）。
 * 铁血副本直接取等级区间的起始等级。
 */
const endlessStartLevelBase = computed(() => {
    if (isIronSurvivalDungeon.value) {
        return selectedIronStartLevel.value
    }

    const level = props.dungeon.lv + (displayStartWave.value - 1) * ENDLESS_LEVEL_STEP
    return Math.min(maxMonsterLevel.value, level)
})

/**
 * iron 副本（含 ironSurvivalDungeonData）的波次上限：
 * 以 AvaliableTicketLevel 为可选择的罗盘等级上限逆推最大波次。
 */
const ironMaxWave = computed(() => {
    const detail = ironSurvivalDungeonData[props.dungeon.id]
    if (!detail?.AvaliableTicketLevel?.length) {
        return 0
    }

    const maxTicketLevel = Math.max(...detail.AvaliableTicketLevel)
    return Math.max(1, Math.floor((maxTicketLevel - props.dungeon.lv) / ENDLESS_LEVEL_STEP) + 1)
})

/**
 * 当前无尽副本波次上限；iron 副本用 AvaliableTicketLevel 逆推，其余保持 99。
 */
const endlessMaxWave = computed(() => (ironMaxWave.value > 0 ? ironMaxWave.value : ENDLESS_MAX_WAVE))

// —— 铁血副本：等级区间滑块 [startLevel, endLevel) ——

const ironStartLevel = ref(props.dungeon.lv)
const ironEndLevel = ref(props.dungeon.lv + ENDLESS_LEVEL_STEP)

/**
 * 铁血副本起始等级（含），与结束等级保持至少一个步长的间距。
 */
const selectedIronStartLevel = computed(() =>
    Math.max(props.dungeon.lv, Math.min(ironStartLevel.value, ironEndLevel.value - ENDLESS_LEVEL_STEP))
)

/**
 * 铁血副本结束等级（不含），上限为副本等级上限（240），与起始等级保持至少一个步长的间距。
 */
const selectedIronEndLevel = computed(() =>
    Math.max(props.dungeon.lv + ENDLESS_LEVEL_STEP, Math.min(ironEndLevel.value, maxMonsterLevel.value))
)

// —— 非铁血无尽副本：波次区间滑块 [startWave, endWave) ——

/**
 * 当前无尽波次区间（限制在 1~上限，且起始不晚于结束）。
 */
const selectedEndlessWave = computed(() => {
    return Math.max(1, Math.min(endlessMaxWave.value, endlessEndWave.value))
})

const selectedEndlessStartWave = computed(() => {
    return Math.max(1, Math.min(selectedEndlessWave.value, endlessStartWave.value))
})

/**
 * 半开区间实际覆盖的起始波次。
 */
const displayStartWave = computed(() => {
    if (isIronSurvivalDungeon.value) {
        return Math.max(1, (selectedIronStartLevel.value - props.dungeon.lv) / ENDLESS_LEVEL_STEP + 1)
    }

    return selectedEndlessStartWave.value
})

/**
 * 半开区间实际覆盖的结束波次（含）。
 */
const displayEndWave = computed(() => {
    if (isIronSurvivalDungeon.value) {
        return Math.max(1, (selectedIronEndLevel.value - props.dungeon.lv) / ENDLESS_LEVEL_STEP)
    }

    return Math.max(1, selectedEndlessWave.value - 1)
})

/**
 * 怪物页签展示等级；赛季副本跟随难度档，无尽副本跟随区间选择，其他副本跟随等级滑块。
 */
const monsterTabLevel = computed(() => {
    if (activeSeasonTier.value) {
        return activeSeasonTier.value.monsterLevel
    }

    if (isEndlessDungeon.value) {
        return endlessLevelBase.value
    }

    return currentLevel.value
})

/**
 * 需要累计的奖励组数量（区间内覆盖的波次数，不能超过奖励数组长度）。
 */
const cumulativeWaveCount = computed(() => {
    if (!isEndlessDungeon.value || !props.dungeon.r?.length) {
        return 0
    }

    return Math.max(0, Math.min(displayEndWave.value, props.dungeon.r.length) - displayStartWave.value + 1)
})

/**
 * 区间内累计奖励的奖励组ID列表。
 */
const cumulativeWaveRewardIds = computed(() => {
    if (!cumulativeWaveCount.value) {
        return []
    }

    return props.dungeon.r?.slice(displayStartWave.value - 1, displayEndWave.value) || []
})

/**
 * 你好箱奖励倍率。
 */
const cumulativeRewardMultiplier = computed(() => {
    return useNihaoBoxBonus.value ? 1.3 : 1
})

/**
 * 格式化奖励组序号区间显示
 * @param indices 奖励组原始序号（从 0 开始）
 * @returns 形如 #1~#3、#1,#3~#4 的文本
 */
function formatRewardIndexRanges(indices: number[]): string {
    if (!indices.length) return ""

    const sorted = [...indices].sort((a, b) => a - b)
    const ranges: string[] = []
    let start = sorted[0]
    let prev = sorted[0]

    for (let i = 1; i < sorted.length; i++) {
        const current = sorted[i]
        if (current === prev + 1) {
            prev = current
            continue
        }

        ranges.push(start === prev ? `#${start + 1}` : `#${start + 1}~#${prev + 1}`)
        start = current
        prev = current
    }

    ranges.push(start === prev ? `#${start + 1}` : `#${start + 1}~#${prev + 1}`)

    return ranges.join(",")
}

/**
 * 将怪物等级限制在有效范围内；赛季副本档位最高 Lv.304，超出常规上限 180，按全局上限钳制。
 * @param level 原始等级
 * @returns 限制后的等级
 */
function clampMonsterLevel(level: number): number {
    const upperLimit = activeSeasonTier.value ? MaxMonsterLevelLimit : maxMonsterLevel.value
    return Math.max(1, Math.min(upperLimit, level))
}

/**
 * 获取刷怪展示的等级基数；赛季副本固定为难度档怪物等级，无尽任务使用设定波次计算基数。
 */
function getSpawnLevelBase(): number {
    if (activeSeasonTier.value) {
        return activeSeasonTier.value.monsterLevel
    }

    return isEndlessDungeon.value ? endlessLevelBase.value : props.dungeon.lv
}

/**
 * 计算普通怪物展示等级；lv 为相对偏移，默认按 0 处理。
 * @param spawnMonster 普通怪物刷怪配置
 * @returns 展示等级
 */
function getSpawnMonsterLevel(spawnMonster: SpawnMonsterInfo): number {
    return clampMonsterLevel(getSpawnLevelBase() + (spawnMonster.lv ?? 0))
}

/**
 * 计算号令者展示等级；lv 为相对偏移。
 * @param spawnTagMonster 号令者刷怪配置
 * @returns 展示等级
 */
function getSpawnTagMonsterLevel(spawnTagMonster: SpawnTagMonsterInfo): number {
    return clampMonsterLevel(getSpawnLevelBase() + (spawnTagMonster.lv ?? 0))
}

/**
 * 格式化单个普通怪物数量文本。
 * @param spawnMonster 普通怪物刷怪配置
 * @returns 数量文本
 */
function getSpawnMonsterCountText(spawnMonster: SpawnMonsterInfo): string {
    return `${spawnMonster.num}`
}

function getSpawnGeneratorMonsters(spawnGenerator: SpawnGenerator): SpawnMonsterInfo[] {
    return spawnGenerator.m || []
}

function getSpawnGeneratorGroups(spawnGenerator: SpawnGenerator): SpawnGroupInfo[] {
    return spawnGenerator.mg || []
}

function getSpawnGroupMembers(spawnGroup: SpawnGroupInfo): SpawnGroupMemberInfo[] {
    return spawnGroup.m || []
}

function getSpawnGroupCountText(spawnGroup: SpawnGroupInfo): string {
    return spawnGroup.num ? `${spawnGroup.num}` : "-"
}

function getSpawnGroupWeightText(spawnGroup: SpawnGroupInfo): string {
    return spawnGroup.w ? `${spawnGroup.w}` : "-"
}

/**
 * 计算波次概要文本。
 * @param wave 单波刷怪配置
 * @returns 波次概要文本
 */
function getSpawnWaveSummaryText(wave: SpawnWave): string {
    const generatorCount = wave.length
    let normalMonsterCount = 0
    let groupCount = 0
    let commanderPoolCount = 0

    wave.forEach(spawnGenerator => {
        normalMonsterCount += getSpawnGeneratorMonsters(spawnGenerator).reduce((sum, monster) => sum + monster.num, 0)
        groupCount += getSpawnGeneratorGroups(spawnGenerator).length
        commanderPoolCount += spawnGenerator.sm?.length || 0
    })

    if (!groupCount && !commanderPoolCount) {
        return t("db-dungeon-detail.spawn_summary_basic", { generators: generatorCount, normal: normalMonsterCount })
    }

    const parts = [
        t("db-dungeon-detail.spawn_generator_unit", { count: generatorCount }),
        t("db-dungeon-detail.spawn_normal_unit", { count: normalMonsterCount }),
    ]
    if (groupCount) {
        parts.push(t("db-dungeon-detail.spawn_group_unit", { count: groupCount }))
    }
    if (commanderPoolCount) {
        parts.push(t("db-dungeon-detail.spawn_commander_unit", { count: commanderPoolCount }))
    }
    return parts.join(" / ")
}

/**
 * 获取当前刷新范围显示平台。
 * @returns 平台名称
 */
function getSpawnRadiusPlatformText(): string {
    return useMobileSpawnRadius.value ? "移动端" : "PC"
}

/**
 * 格式化刷新范围（单位：米）。
 * @param radius 刷新范围数组，按 [PC最小, PC最大, 移动端最小, 移动端最大]
 * @returns 刷新范围文本
 */
function formatSpawnRadius(radius?: number[]): string {
    if (!radius?.length) {
        return "-"
    }

    if (radius.length < 2) {
        return radius.map(value => `${(value / 100).toFixed(2)}m`).join(" / ")
    }

    const isShowMobile = useMobileSpawnRadius.value && radius.length >= 4
    const min = isShowMobile ? radius[2] : radius[0]
    const max = isShowMobile ? radius[3] : radius[1]

    return `${(min / 100).toFixed(2)}~${(max / 100).toFixed(2)}m`
}

/**
 * 格式化号令者单次刷新数量池文本。
 * @param smnum 号令者单次刷新数量池
 * @returns 数量池文本
 */
function formatSpawnCommanderNumText(smnum?: number[]): string {
    if (!smnum?.length) {
        return "-"
    }

    return smnum.join(" / ")
}

/**
 * 计算号令者权重对应的百分比文本（保留两位小数）。
 * @param spawnGenerator 生成器配置
 * @param spawnTagMonster 号令者配置
 * @returns 百分比文本，不包含 % 符号
 */
function getSpawnTagMonsterWeightPercentText(spawnGenerator: SpawnGenerator, spawnTagMonster: SpawnTagMonsterInfo): string {
    const totalWeight = spawnGenerator.sm?.reduce((sum, item) => sum + item.w, 0) || 0
    if (totalWeight <= 0) {
        return "0.00"
    }

    return ((spawnTagMonster.w / totalWeight) * 100).toFixed(2)
}

/**
 * 格式化累计奖励显示数量（保留两位小数，整数不带小数）。
 * @param amount 原始数量
 * @returns 格式化后的数量
 */
function formatRewardAmount(amount: number): number {
    const rounded = Math.round(amount * 100) / 100
    if (Number.isInteger(rounded)) {
        return Math.trunc(rounded)
    }

    return rounded
}

/**
 * 归档单个奖励项到累计表。
 * @param buckets 累计容器
 * @param rewardChild 奖励项
 * @param amount 该奖励项应累计的数量
 */
function pushRewardBucket(buckets: Map<string, CumulativeRewardBucket>, rewardChild: RewardChild, amount: number): void {
    if (amount <= 0) {
        return
    }

    const key = `${rewardChild.t}-${rewardChild.id}-${rewardChild.d ? "draft" : "normal"}-${rewardChild.n || ""}`
    const existed = buckets.get(key)
    if (existed) {
        existed.amount += amount
        return
    }

    buckets.set(key, {
        key,
        t: rewardChild.t,
        id: rewardChild.id,
        n: rewardChild.n || `${rewardChild.t} ${rewardChild.id}`,
        d: rewardChild.d,
        amount,
    })
}

/**
 * 递归累计奖励组中的可展示奖励项。
 * @param rewardId 奖励组ID
 * @param buckets 累计容器
 * @param parentAmount 父节点的数量倍率
 * @param visiting 当前递归路径上的奖励组ID，防止循环引用
 */
function collectRewardGroupItems(
    rewardId: number,
    buckets: Map<string, CumulativeRewardBucket>,
    parentAmount: number,
    visiting: Set<number> = new Set()
): void {
    if (visiting.has(rewardId)) {
        return
    }

    const reward = rewardMap.get(rewardId)
    if (!reward) {
        return
    }

    const nextVisiting = new Set(visiting)
    nextVisiting.add(rewardId)

    reward.child.forEach(rewardChild => {
        const childAmount = parentAmount * (rewardChild.c || 1)
        if (rewardChild.t === "Reward") {
            collectRewardGroupItems(rewardChild.id, buckets, childAmount, nextVisiting)
            return
        }

        pushRewardBucket(buckets, rewardChild, childAmount)
    })
}

/**
 * 计算当前波次累计奖励（用于奖励页签顶部展示）。
 */
const cumulativeWaveRewards = computed<CumulativeRewardDisplayItem[]>(() => {
    if (!cumulativeWaveRewardIds.value.length) {
        return []
    }

    const buckets = new Map<string, CumulativeRewardBucket>()
    cumulativeWaveRewardIds.value.forEach(rewardId => {
        collectRewardGroupItems(rewardId, buckets, 1)
    })

    return Array.from(buckets.values())
        .map(bucket => {
            const finalAmount = formatRewardAmount(bucket.amount * cumulativeRewardMultiplier.value)
            if (bucket.t === "Mod") {
                return {
                    key: bucket.key,
                    name: bucket.n,
                    value: [finalAmount, bucket.id, bucket.d ? "Draft" : "Mod"] as RewardCostValue,
                    amount: bucket.amount,
                }
            }

            return {
                key: bucket.key,
                name: bucket.n,
                value: finalAmount,
                amount: bucket.amount,
            }
        })
        .sort((a, b) => b.amount - a.amount)
})

/**
 * 合并奖励列表中相同奖励组（按 reward.id）并记录原始索引
 */
const mergedDungeonRewards = computed(() => {
    const groupedRewards = new Map<number, { reward: RewardItemType; indices: number[] }>()

    props.dungeon.r?.forEach((rewardId, index) => {
        const reward = getRewardDetails(rewardId)
        if (!reward) return

        const grouped = groupedRewards.get(reward.id)
        if (grouped) {
            grouped.indices.push(index)
            return
        }

        groupedRewards.set(reward.id, {
            reward,
            indices: [index],
        })
    })

    return Array.from(groupedRewards.values())
})

/** 螺旋楼层精英池预览上限：完整列表在「精英池」子页 */
const RIFT_ELITE_PREVIEW_LIMIT = 24

/** 楼层通关奖励：交给共享 RewardItem 渲染（§90 不自造奖励 chip） */
const riftFloorReward = computed(() => (props.riftFloor?.rewardId !== undefined ? getRewardDetails(props.riftFloor.rewardId) : null))

const riftEliteHiddenCount = computed(() => Math.max((props.riftFloor?.eliteGroups.length ?? 0) - RIFT_ELITE_PREVIEW_LIMIT, 0))

/** 精英页签卡片：前 24 组展开后按 UnitId 去重（与「种类」口径一致） */
const riftElitePreviewUnits = computed(() => {
    const unitIds = new Set<number>()

    for (const group of props.riftFloor?.eliteGroups.slice(0, RIFT_ELITE_PREVIEW_LIMIT) ?? []) {
        for (const unitId of group.unitIds) {
            unitIds.add(unitId)
        }
    }

    return [...unitIds]
})

/** 螺旋入口副本（24001 / 24002）：本体没有奖励/怪物/波次，详情由赛季页与楼层字段承担 */
const isRiftDungeon = computed(() => props.dungeon.t === "Rift")
/** 螺旋副本入口的两种迷境类型（1 丰饶 / 2 荣耀） */
const RIFT_FLOOR_TYPES = [1, 2] as const

/** 怪物页子页签中代表「首领」的固定值，其余为 `group:<spawnId>` */
const RIFT_MONSTER_BOSS_TAB = "boss"

/** 楼层详情顶层页签（§99）：`reward | monster | elite`，首次进入/深链默认奖励；切楼层保留 */
const riftTab = ref<string>("reward")
/** 怪物页子页签：切楼层时重置回首领 */
const riftMonsterSubTab = ref<string>(RIFT_MONSTER_BOSS_TAB)

/** 奖励页签计数：通关奖励组 0 / 1 */
const riftRewardTabCount = computed(() => (props.riftFloor?.rewardId !== undefined ? 1 : 0))
/** 怪物页签计数：首领数 + 普通怪组数 */
const riftMonsterTabCount = computed(() => (props.riftFloor?.bosses.length ?? 0) + (props.riftFloor?.normalGroups.length ?? 0))
/** 精英页签计数：精英池种类数 */
const riftEliteTabCount = computed(() => props.riftFloor?.eliteKinds ?? 0)

const riftTabs = computed(() => [
    { label: `${t("db-transcendence.journey.rewards")} (${riftRewardTabCount.value})`, value: "reward" },
    { label: `${t("database.monster")} (${riftMonsterTabCount.value})`, value: "monster" },
    { label: `${t("db-transcendence.rift.score_elite")} (${riftEliteTabCount.value})`, value: "elite" },
])

/** 怪物页子页签：首领 + 每个普通刷怪组；组名重名时追加组序号，避免标签重复 */
const riftMonsterTabs = computed(() => {
    const floor = props.riftFloor

    if (!floor) {
        return []
    }

    const groupLabels = floor.normalGroups.map(group => {
        const firstId = group.unitIds[0]

        return firstId === undefined ? "" : gt(group.names[0]) || t("db-transcendence.unknown_entity", { id: firstId })
    })
    const labelCounts = new Map<string, number>()

    for (const label of groupLabels) {
        labelCounts.set(label, (labelCounts.get(label) ?? 0) + 1)
    }

    return [
        { label: t("db-transcendence.rift.bosses"), value: RIFT_MONSTER_BOSS_TAB, unitIds: floor.bosses.map(boss => boss.id) },
        ...floor.normalGroups.map((group, index) => {
            const label = groupLabels[index]
            const uniqueLabel = label && (labelCounts.get(label) ?? 0) > 1 ? `${label} (${index + 1})` : label

            return { label: uniqueLabel || `#${group.spawnId}`, value: `group:${group.spawnId}`, unitIds: group.unitIds }
        }),
    ]
})

/** 当前子页签（组被替换/移除时回落到首领） */
const activeRiftMonsterTab = computed(() =>
    riftMonsterTabs.value.some(tab => tab.value === riftMonsterSubTab.value) ? riftMonsterSubTab.value : RIFT_MONSTER_BOSS_TAB
)

/** 当前子页签展示的怪物 UnitId 列表 */
const activeRiftMonsterUnits = computed(() => riftMonsterTabs.value.find(tab => tab.value === activeRiftMonsterTab.value)?.unitIds ?? [])

/** 切楼层：保留顶层页签，怪物子页签重置回首领 */
watch(
    () => props.riftFloor?.id,
    () => {
        riftMonsterSubTab.value = RIFT_MONSTER_BOSS_TAB
    }
)

/**
 * 楼层类型 → 文案键（与 utils/transcendence-rift 同口径）。
 * 组件不引用 500 层螺旋数据包，避免把赛季数据带进其他副本详情页。
 * @param floorType 楼层类型
 * @returns i18n 文案键
 */
function getRiftTypeLabelKey(floorType: number): string {
    return floorType === 1 || floorType === 2 ? `db-transcendence.rift.floor_type_${floorType}` : "db-transcendence.rift.floor_type_unknown"
}

/**
 * 秒数格式化：与螺旋层表时限同口径（`分:秒`）。
 * @param seconds 秒数
 * @returns 时长文本
 */
function formatRiftSeconds(seconds: number): string {
    const safe = Math.max(0, Math.round(seconds))

    return `${Math.floor(safe / 60)}:${String(safe % 60).padStart(2, "0")}`
}

watch(
    () => [props.dungeon.id, props.initialLevel] as const,
    () => {
        currentLevel.value = props.initialLevel ?? props.dungeon.lv
        endlessStartWave.value = 1
        endlessEndWave.value = 2
        ironStartLevel.value = props.dungeon.lv
        ironEndLevel.value = props.dungeon.lv + ENDLESS_LEVEL_STEP
        useNihaoBoxBonus.value = false
        useMobileSpawnRadius.value = false
        asyncCombatIsFree.value = false
        asyncCombatMultiplier.value = 20
        asyncCombatLeadCount.value = 1
    }
)
</script>

<template>
    <div class="stagger-rise space-y-3 p-3 sm:p-4">
        <!-- 详情头部：纸面 + primary 强调线 -->
        <header class="relative overflow-hidden border-b-2 border-primary pb-4">
            <!-- 引导线网格（装饰性，随主题明暗） -->
            <div
                class="pointer-events-none absolute inset-0"
                style="
                    background-image:
                        linear-gradient(to right, color-mix(in oklab, var(--color-base-content) 7%, transparent) 1px, transparent 1px),
                        linear-gradient(to bottom, color-mix(in oklab, var(--color-base-content) 7%, transparent) 1px, transparent 1px);
                    background-size: 26px 26px;
                    mask-image: linear-gradient(to bottom, black, transparent 85%);
                "
                aria-hidden="true"
            />
            <!-- 右上角斜切楔形 -->
            <span
                class="pointer-events-none absolute top-0 right-0 h-8 w-8 bg-primary [clip-path:polygon(100%_0,100%_100%,0_0)]"
                aria-hidden="true"
            />
            <div class="relative flex items-start gap-3.5">
                <img
                    v-if="dungeon.e"
                    :src="LeveledChar.elementUrl(dungeon.e)"
                    alt=""
                    class="h-12 w-6 shrink-0 self-start rounded-xs object-cover"
                />
                <div class="min-w-0 flex-1">
                    <p class="mb-2 inline-flex items-center gap-2 text-[0.625rem] font-semibold tracking-[0.32em] text-primary uppercase">
                        <span class="h-px w-6 bg-primary" aria-hidden="true" />
                        Dungeon File
                    </p>
                    <div class="flex flex-wrap items-center gap-x-2 gap-y-1">
                        <SRouterLink
                            :to="`/db/dungeon/${dungeon.id}`"
                            class="truncate font-orbitron text-xl font-bold leading-tight tracking-tight text-base-content transition-colors duration-150 hover:text-primary sm:text-2xl"
                        >
                            {{ t(dungeon.n) }}
                        </SRouterLink>
                        <CopyID :id="dungeon.id" />
                    </div>
                    <div class="mt-3 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs text-base-content/60">
                        <span
                            v-if="dungeon.waves != null"
                            class="rounded-xs border border-base-content/15 px-1.5 py-0.5 text-[0.625rem] tracking-wide text-base-content/55"
                            :title="t('db-dungeon-detail.waves_per_stage')"
                        >
                            {{ t("common.count_waves", { count: dungeon.waves }) }}
                        </span>
                        <span
                            v-if="dungeon.mod != null"
                            class="rounded-xs border border-base-content/15 px-1.5 py-0.5 text-[0.625rem] tracking-wide text-base-content/55"
                        >
                            {{ t("db-dungeon-detail.level_requirement", { level: dungeon.mod }) }}
                        </span>
                        <span
                            class="rounded-xs px-1.5 py-0.5 text-[0.625rem] tracking-wide"
                            :class="getDungeonType(dungeon.t).color + ' text-white'"
                        >
                            {{ activeSeasonTier ? "" : `Lv.${dungeon.lv} ` }}{{ dungeon.t }}
                        </span>
                    </div>
                    <div class="mt-2 whitespace-pre-wrap text-sm leading-relaxed text-base-content/70">
                        <RichText :text="gt(dungeon.desc)" />
                    </div>
                </div>
            </div>
        </header>

        <!-- 赛季难度档选择：页面级控件（等级与奖励联动都只跟档位走），梦魇/委托共用，深链 ?tier=N -->
        <section v-if="seasonTierRows.length" class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
            <SectionHeader no-animate compact kicker="DIFFICULTY" :title="t('db-transcendence.overview.tiers')">
                <template #trailing>
                    <span v-if="activeSeasonTier" class="text-[0.6875rem] text-base-content/50">
                        {{ activeSeasonTier.nameKey ? `${t(activeSeasonTier.nameKey)} ${activeSeasonTier.nameTier}` : `#${activeSeasonTier.tierId}` }}
                        · Lv.{{ activeSeasonTier.monsterLevel }}
                    </span>
                </template>
            </SectionHeader>
            <div class="mt-2 flex flex-wrap items-center gap-1.5">
                <button
                    v-for="tier in seasonTierRows"
                    :key="tier.tierId"
                    type="button"
                    class="shrink-0 cursor-pointer whitespace-nowrap rounded-xs border px-2 py-0.5 text-[0.6875rem] tabular-nums transition-colors duration-150 active:scale-[0.97]"
                    :class="
                        tier.tierId === activeSeasonTier?.tierId
                            ? 'border-primary bg-primary/15 font-semibold text-primary'
                            : 'border-base-content/20 text-base-content/60 hover:border-primary/60 hover:text-primary'
                    "
                    @click="selectedSeasonTierId = tier.tierId"
                >
                    {{ tier.nameKey ? `${t(tier.nameKey)} ${tier.nameTier}` : `#${tier.tierId}` }}
                    <span class="ml-1 text-[0.625rem] opacity-80">Lv.{{ tier.monsterLevel }}</span>
                </button>
            </div>
        </section>

        <!-- 页签切换：螺旋入口副本本体没有奖励/怪物/波次数据，整块隐藏（其他副本行为不变） -->
        <template v-if="!isRiftDungeon">
            <AniTabs v-model="activeTab" :tabs="detailTabs" />

        <!-- 无尽副本区间调整（赛季副本整体隐藏：波次奖励不产出，怪物等级只跟难度档不随波次走） -->
        <section v-if="isEndlessDungeon && !activeSeasonTier" class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
            <SectionHeader no-animate compact kicker="ENDLESS" :title="t('db-dungeon-detail.endless_dungeon_settings')" />
            <template v-if="isIronSurvivalDungeon">
                <div class="mb-1 mt-2 flex items-center justify-between text-sm">
                    <span>{{ t("db-dungeon-detail.monster_level_range") }}</span>
                    <span class="text-[0.8125rem] font-semibold text-primary">
                        Lv.{{ selectedIronStartLevel }}
                        ~ Lv.{{ selectedIronEndLevel }}
                        / Lv.{{ maxMonsterLevel }}
                    </span>
                </div>
                <DualRangeSlider
                    v-model:start="ironStartLevel"
                    v-model:end="ironEndLevel"
                    :min="dungeon.lv"
                    :max="maxMonsterLevel"
                    :step="ENDLESS_LEVEL_STEP"
                    :min-gap="ENDLESS_LEVEL_STEP"
                    :start-label="t('db-dungeon-detail.start_level')"
                    :end-label="t('db-dungeon-detail.end_level')"
                />
                <div class="mt-1 text-xs text-base-content/70">
                    {{ t("db-dungeon-detail.range_cover_level", { start: endlessStartLevelBase, end: endlessLevelBase }) }}
                </div>
            </template>
            <template v-else>
                <div class="mb-1 mt-2 flex items-center justify-between text-sm">
                    <span>{{ t("db-dungeon-detail.endless_waves") }}</span>
                    <span class="font-orbitron text-[0.8125rem] font-semibold text-primary">
                        {{
                            t("db-dungeon-detail.wave_range_over_max", {
                                start: selectedEndlessStartWave,
                                end: selectedEndlessWave - 1,
                                max: endlessMaxWave - 1,
                            })
                        }}
                    </span>
                </div>
                <DualRangeSlider
                    v-model:start="endlessStartWave"
                    v-model:end="endlessEndWave"
                    :min="1"
                    :max="endlessMaxWave"
                    :step="1"
                    :min-gap="1"
                    :start-label="t('db-dungeon-detail.start_wave')"
                    :end-label="t('db-dungeon-detail.end_wave')"
                />
                <div class="mt-1 text-xs text-base-content/70">
                    {{
                        activeSeasonTier
                            ? t("db-dungeon-detail.range_cover_wave_only", { start: displayStartWave, end: displayEndWave })
                            : t("db-dungeon-detail.range_cover_wave_level", {
                                  start: displayStartWave,
                                  end: displayEndWave,
                                  lvStart: endlessStartLevelBase,
                                  lvEnd: endlessLevelBase,
                                  step: ENDLESS_LEVEL_STEP,
                                  max: maxMonsterLevel,
                              })
                    }}
                </div>
            </template>
        </section>

        <template v-if="activeTab === 'monster'">
            <!-- 普通怪物 -->
            <section v-if="dungeon.m?.length" class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
                <SectionHeader no-animate compact kicker="MONSTERS" :title="t('db-dungeon-detail.normal_monsters')">
                    <template #trailing>
                        <span class="text-[0.6875rem] tabular-nums text-base-content/40">{{
                            t("common.count_kinds", { count: dungeon.m.length })
                        }}</span>
                    </template>
                </SectionHeader>
                <!-- 等级展示：赛季副本按难度档（页首档位控件，怪物等级只跟档位走），其余副本按滑块/无尽区间 -->
                <div class="mt-2 mb-3">
                    <div class="flex items-center gap-4">
                        <span class="min-w-12 shrink-0 text-[0.8125rem] font-semibold text-primary">Lv. {{ monsterTabLevel }}</span>
                        <template v-if="activeSeasonTier">
                            <span class="text-xs text-base-content/70">
                                {{ activeSeasonTier.nameKey ? `${t(activeSeasonTier.nameKey)} ${activeSeasonTier.nameTier}` : "" }}
                            </span>
                        </template>
                        <input
                            v-else-if="!isEndlessDungeon"
                            v-model.number="currentLevel"
                            type="range"
                            class="range range-primary range-xs grow"
                            min="1"
                            :max="MonsterLevelUpperLimit"
                            step="1"
                        />
                        <span v-else class="text-xs text-base-content/70">{{ t("db-dungeon-detail.endless_level_hint") }}</span>
                    </div>
                </div>
                <div class="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-2">
                    <DBMonsterCompactCard
                        v-for="monsterId in dungeon.m"
                        :key="monsterId"
                        :monster="LeveledMonsterHelper.fromId(monsterId, monsterTabLevel, false, getDungeonMonsterHpMultiplier(), useSeasonVariantStats)"
                    />
                </div>
            </section>

            <!-- 特殊怪物 -->
            <section v-if="dungeon.sm?.length" class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
                <SectionHeader no-animate compact kicker="ELITE" :title="t('db-dungeon-detail.elite_monsters')">
                    <template #trailing>
                        <span class="text-[0.6875rem] tabular-nums text-base-content/40">{{
                            t("common.count_kinds", { count: dungeon.sm.length })
                        }}</span>
                    </template>
                </SectionHeader>
                <div class="mt-2 grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-2">
                    <DBMonsterCompactCard
                        v-for="monsterId in dungeon.sm"
                        :key="monsterId"
                        :monster="LeveledMonsterHelper.fromId(monsterId, monsterTabLevel, false, getDungeonMonsterHpMultiplier(), useSeasonVariantStats)"
                    />
                </div>
            </section>

            <div
                v-if="!dungeon.m?.length && !dungeon.sm?.length"
                class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm text-sm text-base-content/70"
            >
                {{ t("db-dungeon-detail.no_monster_data") }}
            </div>
        </template>

        <template v-else-if="activeTab === 'wave'">
            <DBIronSurvivalSpawn
                v-if="ironSurvivalData[dungeon.id] || defenceData[dungeon.id]"
                :dungeon-id="dungeon.id"
                hideTitle
                :wave="displayEndWave"
            />
            <template v-else>
                <section class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
                    <SectionHeader no-animate compact kicker="SPAWN" :title="t('db-dungeon-detail.spawn_range_title')" />
                    <div class="mt-2 flex items-center justify-between">
                        <span class="text-sm">{{ t("db-dungeon-detail.spawn_range_title") }}</span>
                        <label class="label cursor-pointer gap-2 p-0">
                            <span class="text-xs text-base-content/70">{{ t("db-dungeon-detail.mobile") }}</span>
                            <input v-model="useMobileSpawnRadius" type="checkbox" class="checkbox checkbox-xs" />
                        </label>
                    </div>
                    <div class="mt-1 text-xs text-base-content/70">
                        {{ t("db-dungeon-detail.current_platform", { platform: getSpawnRadiusPlatformText() }) }}
                    </div>
                </section>

                <!-- 怪物波次 -->
                <section v-if="dungeon.spawn?.length" class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
                    <SectionHeader no-animate compact kicker="WAVES" :title="t('db-dungeon-detail.monster_waves')">
                        <template #trailing>
                            <span class="text-[0.6875rem] tabular-nums text-base-content/40">{{
                                t("common.count_waves", { count: dungeon.spawn.length })
                            }}</span>
                        </template>
                    </SectionHeader>
                    <div class="mt-2 space-y-3">
                        <div
                            v-for="(wave, waveIndex) in dungeon.spawn"
                            :key="`${dungeon.id}-wave-${waveIndex}`"
                            class="rounded-xs border border-base-content/10 bg-base-content/3 p-2.5"
                        >
                            <div class="mb-2 flex items-center justify-between gap-2">
                                <span class="text-sm font-medium">{{ t("db-dungeon-detail.wave_n", { n: waveIndex + 1 }) }}</span>
                                <span class="text-[0.6875rem] tabular-nums text-base-content/55">{{ getSpawnWaveSummaryText(wave) }}</span>
                            </div>

                            <div class="space-y-3">
                                <div
                                    v-for="(spawnGenerator, spawnIndex) in wave"
                                    :key="`${waveIndex}-${spawnGenerator.id}-${spawnIndex}`"
                                    class="rounded-xs border border-base-content/10 bg-base-content/3 p-2.5"
                                >
                                    <div class="mb-2 grid gap-1 text-xs text-base-content/70 md:grid-cols-2">
                                        <div
                                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5"
                                        >
                                            <span>{{ t("db-dungeon-detail.generator_id") }}</span>
                                            <span class="shrink-0 font-orbitron text-[0.6875rem] font-semibold text-primary">{{
                                                spawnGenerator.id
                                            }}</span>
                                        </div>
                                        <div
                                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5"
                                        >
                                            <span>{{ t("db-dungeon-detail.check_time") }}</span>
                                            <span class="shrink-0 font-orbitron text-[0.6875rem] font-semibold text-primary">{{
                                                spawnGenerator.time ? `${spawnGenerator.time}s` : "-"
                                            }}</span>
                                        </div>
                                        <div
                                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5"
                                        >
                                            <span>{{ t("db-dungeon-detail.spawn_interval") }}</span>
                                            <span class="shrink-0 font-orbitron text-[0.6875rem] font-semibold text-primary">{{
                                                spawnGenerator.th ? `${spawnGenerator.th}s` : "-"
                                            }}</span>
                                        </div>
                                        <div
                                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5"
                                        >
                                            <span>{{
                                                t("db-dungeon-detail.spawn_radius", { platform: getSpawnRadiusPlatformText() })
                                            }}</span>
                                            <span class="shrink-0 font-orbitron text-[0.6875rem] font-semibold text-primary">{{
                                                formatSpawnRadius(spawnGenerator.radius)
                                            }}</span>
                                        </div>
                                    </div>

                                    <div v-if="getSpawnGeneratorMonsters(spawnGenerator).length" class="mb-2">
                                        <div class="text-xs text-base-content/55 mb-2">
                                            {{
                                                t("db-dungeon-detail.normal_monsters_count", {
                                                    count: getSpawnGeneratorMonsters(spawnGenerator).length,
                                                })
                                            }}
                                        </div>
                                        <div class="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-2">
                                            <div
                                                v-for="(spawnMonster, monsterIndex) in getSpawnGeneratorMonsters(spawnGenerator)"
                                                :key="`${spawnGenerator.id}-m-${spawnMonster.id}-${monsterIndex}`"
                                                class="space-y-1"
                                            >
                                                <DBMonsterCompactCard
                                                    :monster="
                                                        LeveledMonsterHelper.fromId(
                                                            spawnMonster.id,
                                                            getSpawnMonsterLevel(spawnMonster),
                                                            false,
                                                            getDungeonMonsterHpMultiplier(),
                                                            useSeasonVariantStats
                                                        )
                                                    "
                                                />
                                                <div
                                                    class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5 text-xs"
                                                >
                                                    <span>{{ t("db-dungeon-detail.quantity") }}</span>
                                                    <span class="shrink-0 font-orbitron text-[0.6875rem] font-semibold text-primary"
                                                        >x{{ getSpawnMonsterCountText(spawnMonster) }}</span
                                                    >
                                                </div>
                                            </div>
                                        </div>
                                    </div>

                                    <div v-if="getSpawnGeneratorGroups(spawnGenerator).length" class="mb-2">
                                        <div class="text-xs text-base-content/55 mb-2">
                                            {{
                                                t("db-dungeon-detail.group_spawns_count", {
                                                    count: getSpawnGeneratorGroups(spawnGenerator).length,
                                                })
                                            }}
                                        </div>
                                        <div class="space-y-2">
                                            <div
                                                v-for="(spawnGroup, groupIndex) in getSpawnGeneratorGroups(spawnGenerator)"
                                                :key="`${spawnGenerator.id}-mg-${spawnGroup.id}-${groupIndex}`"
                                                class="rounded-xs border border-base-content/10 bg-base-content/3 p-2.5"
                                            >
                                                <div class="mb-2 grid gap-1 text-xs text-base-content/70 md:grid-cols-3">
                                                    <div
                                                        class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5"
                                                    >
                                                        <span>{{ t("db-dungeon-detail.group_id") }}</span>
                                                        <span class="shrink-0 font-orbitron text-[0.6875rem] font-semibold text-primary">{{
                                                            spawnGroup.id
                                                        }}</span>
                                                    </div>
                                                    <div
                                                        class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5"
                                                    >
                                                        <span>{{ t("db-dungeon-detail.quantity") }}</span>
                                                        <span class="shrink-0 font-orbitron text-[0.6875rem] font-semibold text-primary">{{
                                                            getSpawnGroupCountText(spawnGroup)
                                                        }}</span>
                                                    </div>
                                                    <div
                                                        class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5"
                                                    >
                                                        <span>{{ t("db-dungeon-detail.weight") }}</span>
                                                        <span class="shrink-0 font-orbitron text-[0.6875rem] font-semibold text-primary">{{
                                                            getSpawnGroupWeightText(spawnGroup)
                                                        }}</span>
                                                    </div>
                                                    <div
                                                        class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5"
                                                    >
                                                        <span>{{ t("db-dungeon-detail.detect_time") }}</span>
                                                        <span class="shrink-0 font-orbitron text-[0.6875rem] font-semibold text-primary">{{
                                                            spawnGroup.gt ? `${spawnGroup.gt}s` : "-"
                                                        }}</span>
                                                    </div>
                                                    <div
                                                        class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5"
                                                    >
                                                        <span>{{ t("db-dungeon-detail.detect_delay") }}</span>
                                                        <span class="shrink-0 font-orbitron text-[0.6875rem] font-semibold text-primary">{{
                                                            spawnGroup.gdt ? `${spawnGroup.gdt}s` : "-"
                                                        }}</span>
                                                    </div>
                                                    <div
                                                        class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5"
                                                    >
                                                        <span>{{ t("db-dungeon-detail.refill_interval") }}</span>
                                                        <span class="shrink-0 font-orbitron text-[0.6875rem] font-semibold text-primary">{{
                                                            spawnGroup.gri ? `${spawnGroup.gri}s` : "-"
                                                        }}</span>
                                                    </div>
                                                    <div
                                                        class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5"
                                                    >
                                                        <span>{{ t("db-dungeon-detail.threshold") }}</span>
                                                        <span class="shrink-0 font-orbitron text-[0.6875rem] font-semibold text-primary">{{
                                                            spawnGroup.gth || "-"
                                                        }}</span>
                                                    </div>
                                                    <div
                                                        class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5"
                                                    >
                                                        <span>{{ t("db-dungeon-detail.group_limit") }}</span>
                                                        <span class="shrink-0 font-orbitron text-[0.6875rem] font-semibold text-primary">{{
                                                            spawnGroup.gl || "-"
                                                        }}</span>
                                                    </div>
                                                    <div
                                                        class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5"
                                                    >
                                                        <span>{{ t("db-dungeon-detail.group_radius_z") }}</span>
                                                        <span class="shrink-0 font-orbitron text-[0.6875rem] font-semibold text-primary"
                                                            >{{ spawnGroup.gar || "-" }}
                                                            / {{ spawnGroup.gz || "-" }}</span
                                                        >
                                                    </div>
                                                    <div
                                                        class="col-span-full flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5 md:col-span-3"
                                                    >
                                                        <span>{{ t("db-dungeon-detail.initial_center_range") }}</span>
                                                        <span class="shrink-0 font-orbitron text-[0.6875rem] font-semibold text-primary">{{
                                                            formatSpawnRadius(spawnGroup.gir)
                                                        }}</span>
                                                    </div>
                                                    <div
                                                        class="col-span-full flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5 md:col-span-3"
                                                    >
                                                        <span>{{ t("db-dungeon-detail.spawn_center_range") }}</span>
                                                        <span class="shrink-0 font-orbitron text-[0.6875rem] font-semibold text-primary">{{
                                                            formatSpawnRadius(spawnGroup.gr)
                                                        }}</span>
                                                    </div>
                                                </div>

                                                <div v-if="getSpawnGroupMembers(spawnGroup).length">
                                                    <div class="text-xs text-base-content/55 mb-2">
                                                        {{
                                                            t("db-dungeon-detail.group_members_count", {
                                                                count: getSpawnGroupMembers(spawnGroup).length,
                                                            })
                                                        }}
                                                    </div>
                                                    <div class="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-2">
                                                        <div
                                                            v-for="(groupMonster, memberIndex) in getSpawnGroupMembers(spawnGroup)"
                                                            :key="`${spawnGroup.id}-gm-${groupMonster.id}-${memberIndex}`"
                                                            class="space-y-1"
                                                        >
                                                            <DBMonsterCompactCard
                                                                :monster="
                                                                    LeveledMonsterHelper.fromId(
                                                                        groupMonster.id,
                                                                        getSpawnLevelBase(),
                                                                        false,
                                                                        getDungeonMonsterHpMultiplier(),
                                                                        useSeasonVariantStats
                                                                    )
                                                                "
                                                            />
                                                            <div
                                                                class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5 text-xs"
                                                            >
                                                                <span>{{ t("db-dungeon-detail.probability") }}</span>
                                                                <span class="shrink-0 font-orbitron text-[0.6875rem] font-semibold text-primary">
                                                                    {{ groupMonster.p ? `${Math.round(groupMonster.p * 100)}%` : "100%" }}
                                                                </span>
                                                            </div>
                                                        </div>
                                                    </div>
                                                </div>
                                            </div>
                                        </div>
                                    </div>

                                    <div v-if="spawnGenerator.sm?.length">
                                        <div
                                            class="mb-1 flex flex-wrap items-center justify-between gap-x-3 gap-y-1 text-xs font-medium text-base-content/70"
                                        >
                                            <span>{{ t("db-dungeon-detail.commander_count", { count: spawnGenerator.sm.length }) }}</span>
                                            <span class="font-normal text-base-content/55">{{
                                                t("db-dungeon-detail.spawn_num_pool", {
                                                    value: formatSpawnCommanderNumText(spawnGenerator.smnum),
                                                })
                                            }}</span>
                                        </div>
                                        <div class="grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-2">
                                            <div
                                                v-for="(spawnTagMonster, tagIndex) in spawnGenerator.sm"
                                                :key="`${spawnGenerator.id}-sm-${spawnTagMonster.id}-${tagIndex}`"
                                                class="space-y-1"
                                            >
                                                <DBMonsterCompactCard
                                                    :monster="
                                                        LeveledMonsterHelper.fromId(
                                                            spawnTagMonster.id,
                                                            getSpawnTagMonsterLevel(spawnTagMonster),
                                                            false,
                                                            getDungeonMonsterHpMultiplier(),
                                                            useSeasonVariantStats
                                                        )
                                                    "
                                                />
                                                <div
                                                    class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5 text-xs"
                                                >
                                                    <span>{{ t("db-dungeon-detail.weight") }}</span>
                                                    <span class="shrink-0 font-orbitron text-[0.6875rem] font-semibold text-primary">
                                                        {{ spawnTagMonster.w }}
                                                        ({{ getSpawnTagMonsterWeightPercentText(spawnGenerator, spawnTagMonster) }}%)
                                                    </span>
                                                </div>
                                            </div>
                                        </div>
                                    </div>
                                </div>
                            </div>
                        </div>
                    </div>
                </section>

                <div
                    v-else
                    class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm text-sm text-base-content/70"
                >
                    {{ t("db-dungeon-detail.no_wave_data") }}
                </div>
            </template>
        </template>

        <template v-else>
            <section v-if="dungeon.ac?.length" class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
                <SectionHeader no-animate compact kicker="SELECT" :title="t('奖励选择')" />
                <div class="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
                    <button
                        v-if="asyncCombatFreeRooms.length"
                        class="btn btn-xs whitespace-nowrap"
                        :class="
                            asyncCombatIsFree
                                ? 'btn-primary'
                                : ''
                        "
                        @click="asyncCombatIsFree = !asyncCombatIsFree"
                    >
                        {{ t("db-dungeon-detail.async_combat_free_room") }} (1000%)
                    </button>
                    <template v-if="!asyncCombatIsFree">
                        <span class="mr-1 shrink-0 text-[0.6875rem] tracking-wide text-base-content/55">{{
                            t("db-dungeon-detail.async_combat_multiplier")
                        }}</span>
                        <button
                            v-for="rate in ASYNC_COMBAT_MULTIPLIERS"
                            :key="rate"
                            class="btn btn-xs whitespace-nowrap tabular-nums"
                            :class="
                                asyncCombatMultiplier === rate
                                    ? 'btn-primary'
                                    : ''
                            "
                            @click="asyncCombatMultiplier = rate"
                        >
                            {{ rate * 100 }}%
                        </button>
                    </template>
                    <span class="mr-1 shrink-0 text-[0.6875rem] tracking-wide text-base-content/55">{{
                        t("db-dungeon-detail.async_combat_lead_count")
                    }}</span>
                    <input
                        v-model.number="asyncCombatLeadCount"
                        type="number"
                        min="0"
                        max="99"
                        class="w-16 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 font-mono text-[0.8125rem] tabular-nums outline-none transition-colors duration-150 focus:border-primary"
                    />
                </div>
                <div class="mt-2 text-xs tabular-nums text-base-content/55">
                    {{ asyncCombatIsFree ? "1000%" : `${asyncCombatMultiplier * 100}%` }} ×
                    {{ t(asyncCombatIsFree ? "db-dungeon-detail.async_combat_free_room" : "db-dungeon-detail.async_combat_normal_room") }}
                </div>
                <div class="mt-3 space-y-3">
                    <div>
                        <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-xs">
                            <span class="font-medium">{{ t("db-dungeon-detail.async_combat_participation_reward") }}: 5%</span>
                            <span class="text-base-content/55">{{ t("db-dungeon-detail.async_combat_require_contribution") }}</span>
                        </div>
                        <div class="mt-1 grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-2">
                            <ResourceCostItem
                                v-for="item in asyncCombatBaseRooms"
                                :key="`p-${item.id}`"
                                name=""
                                :value="[getAsyncCombatRewardAmount(item.c, 5), item.id, 'Resource']"
                            />
                        </div>
                    </div>
                    <div>
                        <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-xs">
                            <span class="font-medium"
                                >{{ t("db-dungeon-detail.async_combat_mvp_reward") }}({{
                                    t("db-dungeon-detail.async_combat_including_participation")
                                }}):
                                {{ asyncCombatMvpTotalPercent }}% = 5% + 30% + 3% ×
                                {{ Math.max(0, Math.floor(asyncCombatLeadCount)) }}</span
                            >
                            <span class="text-base-content/55">{{ t("db-dungeon-detail.async_combat_mvp_per_lead") }}</span>
                        </div>
                        <div class="mt-1 grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-2">
                            <ResourceCostItem
                                v-for="item in asyncCombatBaseRooms"
                                :key="`m-${item.id}`"
                                name=""
                                :value="[getAsyncCombatRewardAmount(item.c, asyncCombatMvpTotalPercent), item.id, 'Resource']"
                            />
                        </div>
                    </div>
                    <div>
                        <div class="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1 text-xs">
                            <span class="font-medium">{{ t("db-dungeon-detail.async_combat_lead_reward") }}: 100%</span>
                            <span class="text-base-content/55">{{ t("db-dungeon-detail.async_combat_require_lead") }}</span>
                        </div>
                        <div class="mt-1 grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-2">
                            <ResourceCostItem
                                v-for="item in asyncCombatBaseRooms"
                                :key="`l-${item.id}`"
                                name=""
                                :value="[getAsyncCombatRewardAmount(item.c, 100), item.id, 'Resource']"
                            />
                        </div>
                    </div>
                </div>
            </section>
            <template v-else>
                <!-- 赛季难度档奖励：只显示页首选中的难度档（梦魇/委托共用），掉落随档位联动 -->
                <section v-if="activeSeasonTierReward" class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
                    <SectionHeader no-animate compact kicker="SEASON REWARD" :title="t('db-transcendence.nest.tiers')" />
                    <div class="mt-2">
                        <RewardItem
                            :reward="activeSeasonTierReward.reward"
                            :reward-id="activeSeasonTierReward.rewardId"
                            hide-id
                            :header="activeSeasonTierReward.nameKey ? `${t(activeSeasonTierReward.nameKey)} ${activeSeasonTierReward.nameTier} · Lv.${activeSeasonTierReward.monsterLevel}` : '—'"
                        />
                    </div>
                </section>

                <!-- 梦魇 Boss 特定暗金掉落：跨 16 档恒定，独立于档位奖励另起一段（游戏内道具弹窗同款结构） -->
                <section v-if="seasonUniqueEquip" class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
                    <SectionHeader no-animate compact kicker="UNIQUE EQUIP" :title="t('暗金升华装备')" />
                    <div class="mt-2">
                        <ResourceCostItem :value="[0, seasonUniqueEquip.resourceId, 'Resource']" mini />
                        <p v-if="seasonUniqueEquip.resource.desc" class="mt-2 text-[0.6875rem] leading-relaxed text-base-content/60">
                            {{ gt(seasonUniqueEquip.resource.desc) }}
                        </p>
                    </div>
                </section>

                <section
                    v-if="isEndlessDungeon && useDungeonTableRewards && dungeon.r?.length"
                    class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm"
                >
                    <SectionHeader no-animate compact kicker="CUMULATIVE" :title="t('db-dungeon-detail.cumulative_wave_reward_title', { start: displayStartWave, end: displayEndWave })">
                        <template #trailing>
                            <label class="label cursor-pointer gap-2 p-0 text-xs">
                                <span>{{ t("db-dungeon-detail.hello_box") }}</span>
                                <input v-model="useNihaoBoxBonus" type="checkbox" class="checkbox checkbox-xs" />
                            </label>
                        </template>
                    </SectionHeader>
                    <div v-if="cumulativeWaveRewards.length" class="mt-2 grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-2">
                        <ResourceCostItem v-for="item in cumulativeWaveRewards" :key="item.key" :name="item.name" :value="item.value" />
                    </div>
                    <div v-else class="mt-2 text-sm text-base-content/70">{{ t("db-dungeon-detail.no_cumulative_reward") }}</div>
                </section>
                <!-- 深境探险奖励表 -->
                <DBIronSurvivalDetailItem
                    v-if="ironSurvivalDungeonData[dungeon.id]"
                    :dungeon-id="dungeon.id"
                    hideTitle
                    :start-level="selectedIronStartLevel"
                    :end-level="selectedIronEndLevel"
                />
                <!-- 奖励列表 -->
                <section v-if="useDungeonTableRewards && dungeon.r?.length" class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
                    <SectionHeader no-animate compact kicker="REWARDS" :title="t('db-dungeon-detail.reward_list')" />
                    <div class="mt-2 space-y-3">
                        <div
                            v-for="item in mergedDungeonRewards"
                            :key="`${item.reward.id}-${item.indices.join('-')}`"
                            class="rounded-xs border border-base-content/10 bg-base-content/3 p-2 transition-colors duration-200 hover:border-primary/40 hover:bg-base-content/5"
                        >
                            <!-- 使用 RewardItem 组件显示奖励 -->
                            <RewardItem :reward="item.reward" :header="`${formatRewardIndexRanges(item.indices)} 奖励组`" />
                        </div>
                    </div>
                </section>

                <!-- 特殊奖励 -->
                <section v-if="useDungeonTableRewards && dungeon.sr?.length" class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
                    <SectionHeader no-animate compact kicker="SPECIAL" :title="t('db-dungeon-detail.special_reward')">
                        <template #trailing>
                            <span class="text-[0.6875rem] tabular-nums text-base-content/40">{{
                                t("common.count_groups", { count: dungeon.sr.length })
                            }}</span>
                        </template>
                    </SectionHeader>
                    <div class="mt-2 space-y-3">
                        <div
                            v-for="reward in dungeon.sr.map(id => getRewardDetails(id)).filter((r): r is RewardItemType => !!r)"
                            :key="reward.id"
                            class="rounded-xs border border-base-content/10 bg-base-content/3 p-2 transition-colors duration-200 hover:border-primary/40 hover:bg-base-content/5"
                        >
                            <!-- 使用 RewardItem 组件显示奖励 -->
                            <RewardItem :reward="reward" :header="t('db-dungeon-detail.special_reward_group')" />
                        </div>
                    </div>
                </section>

                <div
                    v-if="rewardTabCount === 0"
                    class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm text-sm text-base-content/70"
                >
                    {{ t("db-dungeon-detail.no_reward_data") }}
                </div>

                <!-- 赛季扩展字段：梦魇钥匙 / 委托规则（静态信息，与难度档无关） -->
                <section v-if="nest || commission" class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
                    <SectionHeader
                        no-animate
                        compact
                        kicker="SEASON"
                        :title="nest ? t('db-transcendence.nest.title') : t('db-transcendence.overview.commissions')"
                    />
                    <div class="flex flex-wrap items-center gap-1.5">
                        <template v-if="nest">
                            <span v-if="nest.type" class="rounded-xs border border-base-content/15 px-1.5 py-0.5 text-[0.6875rem] text-base-content/60">{{ nest.type }}</span>
                            <CopyID :id="nest.difficulty" />
                            <SRouterLink
                                v-if="nest.hardBossId"
                                :to="`/db/hardboss/${nest.hardBossId}`"
                                class="rounded-xs border border-base-content/15 px-1.5 py-0.5 text-[0.6875rem] text-base-content/60 transition-colors duration-150 hover:border-primary/50 hover:text-primary"
                            >
                                {{ t("database.hard_boss") }}
                            </SRouterLink>
                            <span v-else class="rounded-xs border border-warning/40 px-1.5 py-0.5 text-[0.6875rem] text-warning">
                                {{ t("db-transcendence.nest.hardboss_unmapped") }}
                            </span>
                        </template>
                        <template v-else-if="commission">
                            <span v-if="commission.typeKey" class="rounded-xs border border-base-content/15 px-1.5 py-0.5 text-[0.6875rem] text-base-content/60">
                                {{ t(commission.typeKey) }}
                            </span>
                            <CopyID :id="commission.ruleId" />
                        </template>
                    </div>
                    <div v-if="nest" class="mt-2 flex flex-wrap items-center gap-2">
                        <span class="shrink-0 text-[0.6875rem] text-base-content/45">{{ t("db-transcendence.nest.key") }}</span>
                        <ResourceCostItem :value="[0, nest.key.id, 'Resource']" mini />
                    </div>
                    <p v-if="nest && nest.key.desc" class="mt-2 text-[0.6875rem] leading-relaxed text-base-content/45">{{ nest.key.desc }}</p>
                </section>
            </template>
        </template>
        </template>

        <!-- 螺旋副本入口（/db/dungeon/24001|24002 等无楼层上下文的场景）：给出迷境类型入口，避免空页 -->
        <section
            v-if="isRiftDungeon && !riftFloor"
            class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm"
        >
            <SectionHeader no-animate compact kicker="RIFT" :title="t('db-transcendence.tab.rift')" />
            <p class="text-[0.6875rem] leading-relaxed text-base-content/45">{{ t("db-transcendence.rift.type_hint") }}</p>
            <div class="mt-2 grid gap-2 sm:grid-cols-2">
                <SRouterLink
                    v-for="type in RIFT_FLOOR_TYPES"
                    :key="type"
                    :to="{ path: '/db/transcendence/rift', query: { ft: `${type}` } }"
                    class="group rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2 transition-colors duration-150 hover:border-primary/50"
                >
                    <span class="block text-xs font-semibold text-base-content/80 group-hover:text-primary">
                        {{ t(getRiftTypeLabelKey(type)) }}
                    </span>
                    <span class="mt-1 block text-[0.625rem] text-base-content/40">{{ t("db-transcendence.rift.view_floors") }}</span>
                </SRouterLink>
            </div>
        </section>

        <!-- 赛季扩展字段已并入奖励页签：难度档奖励在页签顶部，梦魇钥匙/委托规则在页签底部 -->

        <!-- 螺旋迷境楼层字段：楼层身份 / 副本切换 / 基础信息（未传 riftFloor 时不渲染） -->
        <template v-if="riftFloor">
            <section class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
                <SectionHeader no-animate compact kicker="RIFT FLOOR" :title="t('db-transcendence.rift.floor_title', { n: riftFloor.floor })">
                    <template #trailing>
                        <span class="inline-flex items-center gap-1.5">
                            <span class="rounded-xs border border-primary/40 px-1.5 text-[0.625rem] leading-4 text-primary">
                                {{ t(getRiftTypeLabelKey(riftFloor.floorType)) }}
                            </span>
                            <CopyID :id="riftFloor.id" />
                        </span>
                    </template>
                </SectionHeader>
                <div v-if="(riftDungeonOptions?.length ?? 0) > 1" class="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1.5 border-b border-base-content/8 pb-2.5">
                    <span class="shrink-0 text-[0.6875rem] text-base-content/45">{{ t("db-transcendence.rift.dungeons") }}</span>
                    <button
                        v-for="option in riftDungeonOptions"
                        :key="option.id"
                        type="button"
                        class="shrink-0 cursor-pointer whitespace-nowrap rounded-xs border px-2.5 py-1 text-[0.6875rem] transition-colors duration-150 active:scale-[0.97]"
                        :class="option.id === dungeon.id ? 'border-primary bg-primary font-semibold text-primary-content' : 'border-base-content/20 text-base-content/60 hover:border-primary/60 hover:text-primary'"
                        @click="emit('select-rift-dungeon', option.id)"
                    >
                        {{ gt(option.name) || t("db-transcendence.unknown_entity", { id: option.id }) }}
                        <span class="font-orbitron text-[0.625rem] tabular-nums opacity-70">#{{ option.id }}</span>
                    </button>
                </div>
                <div class="mt-2 grid grid-cols-2 gap-2 sm:grid-cols-3">
                    <div class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2">
                        <span class="text-[0.6875rem] text-base-content/50">{{ t("db-transcendence.rift.monster_level") }}</span>
                        <span class="text-[0.8125rem] font-semibold text-primary">{{ riftFloor.monsterLevel }}</span>
                    </div>
                    <div class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2">
                        <span class="text-[0.6875rem] text-base-content/50">{{ t("db-transcendence.rift.time_limit") }}</span>
                        <span class="font-orbitron text-[0.8125rem] font-semibold tabular-nums text-primary">{{ formatRiftSeconds(riftFloor.completeTime) }}</span>
                    </div>
                    <div class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2">
                        <span class="text-[0.6875rem] text-base-content/50">{{ t("db-transcendence.rift.normal_kinds") }}</span>
                        <span class="font-orbitron text-[0.8125rem] font-semibold tabular-nums text-primary">{{ riftFloor.normalKinds }}</span>
                    </div>
                </div>
                <div v-if="riftFloor.scoreRuleIds.length" class="mt-2 flex flex-wrap items-center gap-2">
                    <span class="text-[0.6875rem] text-base-content/50">{{ t("db-transcendence.rift.score_rules") }}</span>
                    <CopyID v-for="scoreRuleId in riftFloor.scoreRuleIds" :key="scoreRuleId" :id="scoreRuleId" />
                </div>
                <div v-if="riftTiers?.length" class="mt-2 flex flex-wrap items-center gap-2">
                    <span class="text-[0.6875rem] text-base-content/50">{{ t("db-transcendence.rift.unlock_tiers") }}</span>
                    <span
                        v-for="tier in riftTiers"
                        :key="tier.id"
                        class="rounded-xs border border-primary/40 bg-primary/10 px-1.5 text-[0.625rem] leading-4 text-primary"
                    >
                        {{ t(tier.nameKey) }} {{ tier.nameTier }}
                    </span>
                </div>
            </section>

            <!-- §99：楼层详情三页签（奖励默认 / 怪物 / 精英） -->
            <div data-rift-tabs>
                <AniTabs v-model="riftTab" :tabs="riftTabs" />
            </div>

            <!-- 奖励：通关奖励 + 挑战与掉落加成 + 跳层 -->
            <template v-if="riftTab === 'reward'">
                <section class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
                    <SectionHeader no-animate compact kicker="REWARD" :title="t('db-transcendence.rift.rewards')" />
                    <div v-if="riftFloor.rewardId !== undefined" class="mt-2">
                        <RewardItem :reward="riftFloorReward" :reward-id="riftFloor.rewardId" hide-id :header="t('db-transcendence.rift.rewards')" />
                    </div>
                    <p v-else class="text-[0.6875rem] text-base-content/40">{{ t("common.no_data") }}</p>
                </section>

                <section v-if="riftChallenges?.length" class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
                    <SectionHeader no-animate compact kicker="CHALLENGE" :title="t('db-transcendence.rift.challenges')" :count="riftChallenges.length" />
                    <div class="space-y-2">
                        <div v-for="challenge in riftChallenges" :key="challenge.id" class="rounded-xs border border-base-content/10 bg-base-content/3 p-2.5">
                            <div class="flex flex-wrap items-center gap-2">
                                <span class="text-xs font-semibold text-base-content/80">
                                    {{ challenge.title || t("db-transcendence.unknown_entity", { id: challenge.id }) }}
                                </span>
                                <CopyID :id="challenge.id" />
                            </div>
                            <p v-if="challenge.detailTitle" class="mt-1 text-[0.6875rem] text-base-content/60">{{ challenge.detailTitle }}</p>
                            <p v-if="challenge.detailDesc" class="mt-1 text-[0.6875rem] text-base-content/45">{{ challenge.detailDesc }}</p>
                            <p v-if="challenge.rates.length" class="mt-1 text-[0.6875rem] text-primary">
                                {{ challenge.rates.map(rate => t("db-transcendence.rift.drop_rate", { rate })).join(" · ") }}
                            </p>
                        </div>
                    </div>
                </section>

                <section v-if="riftFloor.jumps.length" class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
                    <SectionHeader no-animate compact kicker="SKIP" :title="t('db-transcendence.rift.jumps')" :count="riftFloor.jumps.length" />
                    <div class="flex flex-wrap gap-1.5">
                        <span
                            v-for="jump in riftFloor.jumps"
                            :key="`${jump.floor}-${jump.time}`"
                            class="rounded-xs border border-base-content/10 bg-base-content/3 px-2 py-1 text-[0.6875rem] tabular-nums text-base-content/60"
                        >
                            {{ t("db-transcendence.rift.jump_row", { time: formatRiftSeconds(jump.time), floor: jump.floor }) }}
                        </span>
                    </div>
                </section>
            </template>

            <!-- 怪物：首领 + 每个普通刷怪组一个子页签，只显示该组卡片 -->
            <template v-else-if="riftTab === 'monster'">
                <section class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
                    <div data-rift-monster-tabs>
                        <AniTabs v-model="riftMonsterSubTab" :tabs="riftMonsterTabs" />
                    </div>
                    <div
                        v-if="activeRiftMonsterUnits.length"
                        data-rift-monster-grid
                        class="mt-2 grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-2"
                    >
                        <DBMonsterCompactCard
                            v-for="unitId in activeRiftMonsterUnits"
                            :key="unitId"
                            :monster="LeveledMonsterHelper.fromId(unitId, riftFloor.monsterLevel, false, getDungeonMonsterHpMultiplier(), useSeasonVariantStats)"
                        />
                    </div>
                    <p v-else class="mt-2 text-sm text-base-content/70">{{ t("db-dungeon-detail.no_monster_data") }}</p>
                </section>
            </template>

            <!-- 精英：来源提示 + 种类数 + 精英池卡片（前 24 组） -->
            <template v-else>
                <section class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
                    <SectionHeader no-animate compact kicker="ELITE" :title="t('db-transcendence.rift.elite_pool')" :count="riftFloor.eliteGroups.length" />
                    <p class="text-[0.6875rem] leading-relaxed text-base-content/45">
                        {{ t(riftFloor.eliteFromFloor ? "db-transcendence.rift.elite_pool_from_floor" : "db-transcendence.rift.elite_pool_top") }}
                    </p>
                    <p class="mt-1 text-[0.6875rem] text-base-content/50">{{ t("common.count_kinds", { count: riftFloor.eliteKinds }) }}</p>
                    <div
                        v-if="riftElitePreviewUnits.length"
                        data-rift-monster-grid
                        class="mt-2 grid grid-cols-[repeat(auto-fill,minmax(300px,1fr))] gap-2"
                    >
                        <DBMonsterCompactCard
                            v-for="unitId in riftElitePreviewUnits"
                            :key="unitId"
                            :monster="LeveledMonsterHelper.fromId(unitId, riftFloor.monsterLevel, false, getDungeonMonsterHpMultiplier(), useSeasonVariantStats)"
                        />
                    </div>
                    <p v-else class="mt-2 text-[0.6875rem] text-base-content/35">{{ t("common.no_data") }}</p>
                    <p v-if="riftEliteHiddenCount > 0" class="mt-2 text-[0.6875rem] text-base-content/40">
                        {{ t("db-transcendence.rift.elite_pool_more", { count: riftEliteHiddenCount }) }}
                    </p>
                </section>
            </template>
        </template>
    </div>
</template>
