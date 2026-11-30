<script setup lang="ts">
import type { DNAAPI, DNARoleEntity } from "dna-api"
import { useTranslation } from "i18next-vue"
import { computed, onMounted, ref } from "vue"
import { utils, writeFile } from "xlsx"
import { abyssUsageBaseQuery } from "@/api/combined"
import type {
    AbyssRoleUsageStat,
    AbyssUsageLevelStat,
    AbyssUsageLineupStat,
    AbyssUsageRoleParticipant,
    AbyssUsageSlotStat,
    AbyssUsageSlotStats,
    AbyssUsageSubmission,
    AbyssUsageWeaponParticipant,
    AbyssWeaponUsageStat,
} from "@/api/gen/api-types"
import { abyssUsageLineupStatsQuery, abyssUsageSubmissionsQuery, submitAbyssUsageMutation } from "@/api/graphql"
import { abyssDungeonMap, charMap, LeveledCharHelper, LeveledWeaponHelper, petMap, weaponMap } from "@/data"
import { LeveledChar } from "@/data/leveled/LeveledChar"
import { LeveledPet } from "@/data/leveled/LeveledPet"
import { useSettingStore } from "@/store/setting"
import { useUIStore } from "@/store/ui"
import { useUserStore } from "@/store/user"
import {
    type AbyssMissingWeaponSlot,
    type AbyssUploadOverrides,
    buildAbyssUploadPayload,
    detectMissingAbyssWeaponSlots,
    getCurrentAbyssSeason,
} from "@/utils/abyss-upload"
import { ABYSS_DUNGEON_ELEMENT_KEYS, getAbyssDungeonGroup } from "@/utils/dungeon-utils"
import { formatTimeRange } from "@/utils/time"

const { t } = useTranslation()

type LineupSlot = {
    kind: "char" | "weapon" | "pet"
    id: number
    icon: string
    link: string
    label: string
}

type UsageGroup = {
    label: string
    items: AbyssRoleUsageStat[]
}

type UsageGroupRow = {
    groups: UsageGroup[]
}

type SlotStatKind = "support" | "meleeWeapon" | "rangedWeapon" | "pet"

type SlotStatSection = {
    key: SlotStatKind
    label: string
    items: AbyssUsageSlotStat[]
    total: number
}

type DistributionItem = {
    level: number
    label: string
    percent: string
}

type LevelStatItem = AbyssUsageLevelStat & {
    percent: string
}

const setting = useSettingStore()
const ui = useUIStore()
const user = useUserStore()

let api: DNAAPI

const loading = ref(false)
const abyssUploading = ref(false)
const abyssCalamitySlots = ref<AbyssMissingWeaponSlot[]>([])
let abyssCalamityRole: DNARoleEntity | null = null
const exporting = ref(false)
const seasonInfo = ref<ReturnType<typeof getCurrentAbyssSeason>>(null)
const DEFAULT_LEVEL_RANGE_FROM = 1
const DEFAULT_LEVEL_RANGE_TO = 65
const levelRangeFrom = ref(DEFAULT_LEVEL_RANGE_FROM)
const levelRangeTo = ref(DEFAULT_LEVEL_RANGE_TO)
const abyssSubmissionsCount = ref(0)
const roleStats = ref<AbyssRoleUsageStat[]>([])
const weaponStats = ref<AbyssWeaponUsageStat[]>([])
const lineupStats = ref<AbyssUsageLineupStat[]>([])
const roleRanks = ref<AbyssRoleUsageStat[]>([])
const weaponRanks = ref<AbyssWeaponUsageStat[]>([])
const slotStats = ref<AbyssUsageSlotStats | null>(null)
const levelStats = ref<AbyssUsageLevelStat[]>([])
const selectedAssistantCharId = ref<number | null>(null)
const assistantMainOnly = ref(false)
const assistantLineupStats = ref<AbyssUsageLineupStat[]>([])

const seasonRoleName = computed(() => {
    const charId = seasonInfo.value?.bindCharId
    return charId ? charMap.get(charId)?.名称 || "--" : "--"
})

const seasonRoleIcon = computed(() => {
    const charId = seasonInfo.value?.bindCharId
    return charId ? LeveledCharHelper.idToUrl(charId) : ""
})

const seasonDungeonElementKeys = computed(() => {
    const dungeon = seasonDungeon.value
    const mb = dungeon?.mb
    if (!mb) {
        return []
    }

    return ABYSS_DUNGEON_ELEMENT_KEYS.filter(key => mb[key] > 0)
})

const seasonRangeText = computed(() => {
    if (!seasonInfo.value) {
        return ""
    }
    return formatTimeRange(seasonInfo.value.startTime, seasonInfo.value.endTime)
})

const seasonVersionText = computed(() => {
    const version = seasonInfo.value?.version
    if (!version) {
        return "--"
    }
    return `v${version}${seasonInfo.value?.half || ""}`
})

const seasonDungeon = computed(() => {
    const seasonId = seasonInfo.value?.seasonId
    if (!seasonId) {
        return null
    }
    return (
        Array.from(abyssDungeonMap.values())
            .filter(dungeon => dungeon.sid === seasonId && getAbyssDungeonGroup(dungeon) === "不朽剧目")
            .sort((left, right) => left.id - right.id)[0] || null
    )
})

const seasonDungeonLink = computed(() => {
    if (!seasonDungeon.value) {
        return "/db/abyss"
    }
    return `/db/abyss?dgg=%E4%B8%8D%E6%9C%BD%E5%89%A7%E7%9B%AE&id=${seasonDungeon.value.id}`
})

const seasonCharLink = computed(() => {
    const charId = seasonInfo.value?.bindCharId
    return charId ? `/db/char/${charId}` : "/db/char/0"
})

const lineupTotal = computed(() => abyssSubmissionsCount.value)

const currentLevelRange = computed(() => {
    const minLevel = Math.min(levelRangeFrom.value, levelRangeTo.value)
    const maxLevel = Math.max(levelRangeFrom.value, levelRangeTo.value)
    if (minLevel === DEFAULT_LEVEL_RANGE_FROM && maxLevel === DEFAULT_LEVEL_RANGE_TO) {
        return { minLevel: undefined, maxLevel: undefined }
    }
    return { minLevel, maxLevel }
})

const levelRangeLabel = computed(() => {
    if (currentLevelRange.value.minLevel == null || currentLevelRange.value.maxLevel == null) {
        return "全部等级"
    }
    return `Lv.${currentLevelRange.value.minLevel} - Lv.${currentLevelRange.value.maxLevel}`
})

const levelStatItems = computed<LevelStatItem[]>(() => {
    const total = levelStats.value.reduce((sum, item) => sum + (item.submissionCount || 0), 0)
    return levelStats.value.map(item => ({
        ...item,
        percent: total ? `${((item.submissionCount / total) * 100).toFixed(1)}%` : "0.0%",
    }))
})

const compactRoleGroupMaxItems = 6
const compactRoleRowMaxItems = 12

const slotStatSections = computed<SlotStatSection[]>(() => {
    const stats = slotStats.value
    if (!stats) {
        return []
    }
    return [
        {
            key: "support",
            label: "助战",
            items: stats.support || [],
            total: (stats.support || []).reduce((sum, item) => sum + item.submissionCount, 0),
        },
        {
            key: "meleeWeapon",
            label: "近战武器",
            items: stats.meleeWeapon || [],
            total: (stats.meleeWeapon || []).reduce((sum, item) => sum + item.submissionCount, 0),
        },
        {
            key: "rangedWeapon",
            label: "远程武器",
            items: stats.rangedWeapon || [],
            total: (stats.rangedWeapon || []).reduce((sum, item) => sum + item.submissionCount, 0),
        },
        {
            key: "pet",
            label: "魔灵",
            items: stats.pet || [],
            total: (stats.pet || []).reduce((sum, item) => sum + item.submissionCount, 0),
        },
    ].filter(section => section.items.length > 0) as SlotStatSection[]
})

const groupedRoleRanks = computed<UsageGroup[]>(() => {
    const groups: UsageGroup[] = [
        { label: "80% 以上", items: [] },
        { label: "60% - 80%", items: [] },
        { label: "40% - 60%", items: [] },
        { label: "20% - 40%", items: [] },
        { label: "20% 以下", items: [] },
    ]

    for (const item of roleRanks.value) {
        const owned = item.ownedCount || 0
        const rate = owned ? ((item.submissionCount || 0) / owned) * 100 : 0
        if (rate >= 80) {
            groups[0].items.push(item)
        } else if (rate >= 60) {
            groups[1].items.push(item)
        } else if (rate >= 40) {
            groups[2].items.push(item)
        } else if (rate >= 20) {
            groups[3].items.push(item)
        } else {
            groups[4].items.push(item)
        }
    }

    return groups.filter(group => group.items.length > 0)
})

/**
 * 将角色使用率分组合并为渲染行。
 * 条目较少的分组会和相邻的少量分组并排展示，避免整行只放一个窄分组。
 * @returns 渲染行列表。
 */
const groupedRoleRankRows = computed<UsageGroupRow[]>(() => {
    const rows: UsageGroupRow[] = []
    let pendingGroups: UsageGroup[] = []
    let pendingItems = 0

    for (const group of groupedRoleRanks.value) {
        const isCompact = group.items.length <= compactRoleGroupMaxItems

        if (!pendingGroups.length) {
            pendingGroups = [group]
            pendingItems = group.items.length
            continue
        }

        if (isCompact && pendingItems + group.items.length <= compactRoleRowMaxItems) {
            pendingGroups.push(group)
            pendingItems += group.items.length
            continue
        }

        rows.push({ groups: pendingGroups })
        pendingGroups = [group]
        pendingItems = group.items.length
    }

    if (pendingGroups.length) {
        rows.push({ groups: pendingGroups })
    }

    return rows
})

function getCharName(charId?: number) {
    return charId ? charMap.get(charId)?.名称 || String(charId) : "--"
}

function getWeaponName(weaponId?: number) {
    return weaponId ? weaponMap.get(weaponId)?.名称 || String(weaponId) : "--"
}

function getCharIcon(charId?: number) {
    return charId ? LeveledCharHelper.idToUrl(charId) : ""
}

function getWeaponIcon(weaponId?: number) {
    return weaponId ? LeveledWeaponHelper.idToUrl(weaponId) : ""
}

function getPetName(petId?: number) {
    return petId ? petMap.get(petId)?.名称 || String(petId) : "--"
}

function getPetIcon(petId?: number) {
    const pet = petId ? petMap.get(petId) : null
    return pet?.icon ? LeveledPet.url(pet.icon) : ""
}

function getCharLink(charId?: number) {
    return charId ? `/db/char/${charId}` : "/db/char/0"
}

function getWeaponLink(weaponId?: number) {
    return weaponId ? `/db/weapon/${weaponId}` : "/db/weapon"
}

function getPetLink(petId?: number) {
    return petId ? `/db/pet/${petId}` : "/db/pet"
}

/**
 * 拉取最新角色信息，不写入页面缓存。
 * @returns 最新角色信息。
 */
async function fetchLatestRoleInfo() {
    if (!api) {
        const client = await setting.getDNAAPI()
        if (!client) {
            ui.showErrorMessage("请先登录")
            return null
        }
        api = client
    }

    try {
        await setting.startHeartbeat()
        const roleRes = await api.defaultRoleForTool()
        if (roleRes.is_success && roleRes.data) {
            return roleRes.data
        }
        throw new Error(roleRes.msg || "获取默认角色信息失败")
    } catch (error) {
        ui.showErrorMessage("获取最新角色信息失败", error instanceof Error ? error.message : String(error))
        return null
    } finally {
        await setting.stopHeartbeat()
    }
}

/**
 * 上传当前深渊数据。
 */
async function uploadAbyssUsage() {
    abyssUploading.value = true
    try {
        const role = await fetchLatestRoleInfo()
        if (!role?.roleInfo?.abyssInfo?.bestTimeVo1) {
            ui.showErrorMessage("没有可上传的深渊数据")
            return
        }
        if (!role.roleInfo?.roleShow?.roleId) {
            ui.showErrorMessage("缺少 UID")
            return
        }

        // 主控 / 协战武器图标缺失时无法反解出武器 id（后端不下发灾厄武器），先让用户手动指定
        const missingSlots = detectMissingAbyssWeaponSlots(role)
        if (missingSlots.length > 0) {
            abyssCalamityRole = role
            abyssCalamitySlots.value = missingSlots
            return
        }

        await submitAbyssUsage(role, {})
    } finally {
        abyssUploading.value = false
    }
}

function cancelAbyssCalamity() {
    abyssCalamityRole = null
    abyssCalamitySlots.value = []
}

async function confirmAbyssCalamity(overrides: AbyssUploadOverrides) {
    const role = abyssCalamityRole
    cancelAbyssCalamity()
    if (!role) {
        return
    }
    await submitAbyssUsage(role, overrides)
}

async function submitAbyssUsage(role: DNARoleEntity, overrides: AbyssUploadOverrides) {
    abyssUploading.value = true
    try {
        const payload = await buildAbyssUploadPayload(role, overrides)
        if (!payload) {
            throw new Error("无法生成深渊上传数据")
        }
        console.info("深渊数据开始上传:", {
            ...payload,
            uidSha256: "[已隐藏]",
            ownedChars: payload.ownedChars?.length ?? 0,
            ownedWeapons: payload.ownedWeapons?.length ?? 0,
        })
        const result = await submitAbyssUsageMutation({ input: payload }, { requestPolicy: "network-only" })
        if (!result) {
            console.error("深渊数据上传结果为空")
            throw new Error("上传结果为空")
        }
        await user.refreshProfile()
        const awardedExp = result.reward?.awardedExp ?? 0
        const awardedPoints = result.reward?.awardedPoints ?? 0
        ui.showSuccessMessage(awardedExp > 0 ? `深渊数据上传成功，经验+${awardedExp}，积分+${awardedPoints}` : "深渊数据上传成功")
    } catch (error) {
        console.error("深渊数据上传异常:", error)
        ui.showErrorMessage("深渊数据上传失败", error instanceof Error ? error.message : String(error))
    } finally {
        abyssUploading.value = false
    }
}

/**
 * 获取单项统计名称。
 * @param kind 统计类型。
 * @param id 项目 ID。
 * @returns 名称。
 */
function getSlotStatName(kind: SlotStatKind, id: number) {
    if (kind === "support") {
        return getCharName(id)
    }
    if (kind === "pet") {
        return getPetName(id)
    }
    return getWeaponName(id)
}

/**
 * 获取单项统计图标。
 * @param kind 统计类型。
 * @param id 项目 ID。
 * @returns 图标地址。
 */
function getSlotStatIcon(kind: SlotStatKind, id: number) {
    if (kind === "support") {
        return getCharIcon(id)
    }
    if (kind === "pet") {
        return getPetIcon(id)
    }
    return getWeaponIcon(id)
}

/**
 * 获取单项统计链接。
 * @param kind 统计类型。
 * @param id 项目 ID。
 * @returns 跳转链接。
 */
function getSlotStatLink(kind: SlotStatKind, id: number) {
    if (kind === "support") {
        return getCharLink(id)
    }
    if (kind === "pet") {
        return getPetLink(id)
    }
    return getWeaponLink(id)
}

function formatSharePercent(value: number, total: number) {
    if (!total) {
        return "0.0%"
    }
    return `${((value / total) * 100).toFixed(1)}%`
}

/**
 * 处理等级范围筛选确认。
 * @param from 等级下限。
 * @param to 等级上限。
 */
async function handleLevelRangeChange(from: number, to: number) {
    levelRangeFrom.value = from
    levelRangeTo.value = to
    await loadStats()
}

/**
 * 将阿拉伯数字等级转为罗马数字。
 * @param level 等级数值。
 * @returns 罗马数字文本。
 */
function formatRomanLevel(level: number) {
    const numerals: Array<[number, string]> = [
        [10, "X"],
        [9, "IX"],
        [5, "V"],
        [4, "IV"],
        [1, "I"],
    ]
    let remaining = level
    let result = ""
    for (const [value, numeral] of numerals) {
        while (remaining >= value) {
            result += numeral
            remaining -= value
        }
    }
    return result || "0"
}

/**
 * 根据分布类型和等级索引读取 tooltip 文本。
 * @param kind 分布类型。
 * @param sourceId 角色或武器 ID。
 * @param levelIndex 等级索引。
 * @returns tooltip 文本。
 */
function getDistributionTooltip(kind: SlotStatKind, sourceId: number, levelIndex: number) {
    if (kind === "support") {
        const char = charMap.get(sourceId)
        return char?.溯源?.[levelIndex - 1]
    }
    const weapon = weaponMap.get(sourceId)
    return weapon?.熔炼?.[levelIndex]
}

/**
 * 判断是否需要展示分布 tooltip。
 * @param kind 分布类型。
 * @param levelIndex 等级索引。
 * @returns 是否展示 tooltip。
 */
function shouldShowDistributionTooltip(kind: SlotStatKind, sourceId: number, levelIndex: number) {
    return getDistributionTooltip(kind, sourceId, levelIndex) !== undefined
}

/**
 * 格式化等级分布为徽章展示项。
 * @param items 分布数组。
 * @returns 徽章展示项列表。
 */
function formatLevelDistribution(items?: number[]) {
    const total = (items || []).reduce((sum, count) => sum + count, 0)
    if (!total) {
        return [] as DistributionItem[]
    }
    return (items || [])
        .map((count, level) => ({ level, count }))
        .filter(item => item.count > 0)
        .map(item => ({
            level: item.level,
            label: item.level === 0 ? "未知" : formatRomanLevel(item.level),
            percent: `${((item.count / total) * 100).toFixed(1)}%`,
        }))
}

/**
 * 格式化使用率。
 * @param used 上场人数。
 * @param owned 持有人数。
 * @returns 使用率文本。
 */
function formatUsageRate(used: number, owned: number) {
    if (!owned) {
        return "0.0%"
    }
    return `${((used / owned) * 100).toFixed(1)}%`
}

const lineupCharOptions = computed(() => {
    return roleRanks.value
        .slice()
        .sort((left, right) => (right.submissionCount || 0) - (left.submissionCount || 0))
        .map(item => ({
            charId: item.charId,
            name: getCharName(item.charId),
        }))
})

/**
 * 加载配队助手的阵容查询结果。
 * @param charId 角色 ID。
 */
async function loadAssistantLineups(charId: number | null) {
    const seasonId = seasonInfo.value?.seasonId
    if (!seasonId || !charId) {
        assistantLineupStats.value = []
        return
    }
    const { minLevel, maxLevel } = currentLevelRange.value
    const result = await abyssUsageLineupStatsQuery(
        { seasonId, charId: charId || undefined, mainOnly: assistantMainOnly.value || undefined, limit: 6, minLevel, maxLevel },
        { requestPolicy: "network-only" }
    )
    assistantLineupStats.value = result ?? []
}

/**
 * 处理配队助手角色选择。
 * @param event 选择事件。
 */
async function handleAssistantCharChange(value: number | string) {
    selectedAssistantCharId.value = value ? Number(value) : null
    await loadAssistantLineups(selectedAssistantCharId.value)
}

/**
 * 处理仅主控开关切换。
 * @param event 勾选事件。
 */
async function handleAssistantMainOnlyChange(event: Event) {
    assistantMainOnly.value = (event.target as HTMLInputElement).checked
    await loadAssistantLineups(selectedAssistantCharId.value)
}

function getLineupSlots(item: AbyssUsageLineupStat): LineupSlot[] {
    const slots: LineupSlot[] = []
    if (item.charId) {
        slots.push({
            kind: "char",
            id: item.charId,
            icon: getCharIcon(item.charId),
            link: getCharLink(item.charId),
            label: getCharName(item.charId),
        })
    }
    if (item.meleeId) {
        slots.push({
            kind: "weapon",
            id: item.meleeId,
            icon: getWeaponIcon(item.meleeId),
            link: getWeaponLink(item.meleeId),
            label: getWeaponName(item.meleeId),
        })
    }
    if (item.rangedId) {
        slots.push({
            kind: "weapon",
            id: item.rangedId,
            icon: getWeaponIcon(item.rangedId),
            link: getWeaponLink(item.rangedId),
            label: getWeaponName(item.rangedId),
        })
    }
    if (item.support1) {
        slots.push({
            kind: "char",
            id: item.support1,
            icon: getCharIcon(item.support1),
            link: getCharLink(item.support1),
            label: getCharName(item.support1),
        })
    }
    if (item.supportWeapon1) {
        slots.push({
            kind: "weapon",
            id: item.supportWeapon1,
            icon: getWeaponIcon(item.supportWeapon1),
            link: getWeaponLink(item.supportWeapon1),
            label: getWeaponName(item.supportWeapon1),
        })
    }
    if (item.support2) {
        slots.push({
            kind: "char",
            id: item.support2,
            icon: getCharIcon(item.support2),
            link: getCharLink(item.support2),
            label: getCharName(item.support2),
        })
    }
    if (item.supportWeapon2) {
        slots.push({
            kind: "weapon",
            id: item.supportWeapon2,
            icon: getWeaponIcon(item.supportWeapon2),
            link: getWeaponLink(item.supportWeapon2),
            label: getWeaponName(item.supportWeapon2),
        })
    }
    if (item.petId) {
        slots.push({
            kind: "pet",
            id: item.petId,
            icon: getPetIcon(item.petId),
            link: getPetLink(item.petId),
            label: getPetName(item.petId),
        })
    }
    return slots
}

/**
 * 获取深渊提交导出文件名。
 * @returns 文件名。
 */
function getAbyssExportFileName() {
    const seasonId = seasonInfo.value?.seasonId || "all"
    return `abyss-usage-${seasonId}.xlsx`
}

/**
 * 拉取所有深渊提交。
 * @returns 全量提交列表。
 */
async function loadAllAbyssSubmissions() {
    const pageSize = 200
    const submissions: AbyssUsageSubmission[] = []
    const { minLevel, maxLevel } = currentLevelRange.value
    for (let offset = 0; ; offset += pageSize) {
        const page = await abyssUsageSubmissionsQuery({ limit: pageSize, offset, minLevel, maxLevel }, { requestPolicy: "network-only" })
        submissions.push(...(page || []))
        if (!page || page.length < pageSize) {
            break
        }
    }
    return submissions
}

/**
 * 格式化角色参与明细。
 * @param participants 角色参与列表。
 * @returns 可读文本。
 */
function formatRoleParticipants(participants?: AbyssUsageRoleParticipant[]) {
    return (participants || []).map(item => `${getCharName(item.charId)}(${item.charId})/${item.gradeLevel}`).join(" | ")
}

/**
 * 格式化武器参与明细。
 * @param participants 武器参与列表。
 * @returns 可读文本。
 */
function formatWeaponParticipants(participants?: AbyssUsageWeaponParticipant[]) {
    return (participants || []).map(item => `${getWeaponName(item.weaponId)}(${item.weaponId})/${item.skillLevel}`).join(" | ")
}

/**
 * 导出深渊提交为 Excel。
 */
async function exportAbyssSubmissions() {
    if (!user.isAdmin) {
        return
    }
    exporting.value = true
    try {
        const submissions = await loadAllAbyssSubmissions()
        if (!submissions.length) {
            ui.showErrorMessage("没有可导出的深渊提交")
            return
        }
        const workbook = utils.book_new()
        const submissionRows = [
            [
                "提交ID",
                "赛季ID",
                "UID_SHA256",
                "主角色",
                "主角色ID",
                "近战武器",
                "近战武器ID",
                "远程武器",
                "远程武器ID",
                "助战1",
                "助战1ID",
                "助战武器1",
                "助战武器1ID",
                "助战2",
                "助战2ID",
                "助战武器2",
                "助战武器2ID",
                "魔灵",
                "魔灵ID",
                "星级",
                "创建时间",
                "更新时间",
                "角色参与",
                "武器参与",
            ],
            ...submissions.map(item => [
                item.id,
                item.seasonId,
                item.uidSha256,
                getCharName(item.charId),
                item.charId,
                getWeaponName(item.meleeId),
                item.meleeId,
                getWeaponName(item.rangedId),
                item.rangedId,
                getCharName(item.support1),
                item.support1,
                getWeaponName(item.supportWeapon1),
                item.supportWeapon1,
                getCharName(item.support2),
                item.support2,
                getWeaponName(item.supportWeapon2),
                item.supportWeapon2,
                getPetName(item.petId),
                item.petId || "",
                item.stars,
                item.createdAt || "",
                item.updateAt || "",
                formatRoleParticipants(item.roleParticipants),
                formatWeaponParticipants(item.weaponParticipants),
            ]),
        ]
        const roleRows = [
            ["提交ID", "赛季ID", "角色ID", "角色名称", "角色类型", "等级", "创建时间"],
            ...submissions.flatMap(item =>
                (item.roleParticipants || []).map(participant => [
                    item.id,
                    item.seasonId,
                    participant.charId,
                    getCharName(participant.charId),
                    participant.roleType,
                    participant.gradeLevel,
                    participant.createdAt || "",
                ])
            ),
        ]
        const weaponRows = [
            ["提交ID", "赛季ID", "武器ID", "武器名称", "角色类型", "技能等级", "创建时间"],
            ...submissions.flatMap(item =>
                (item.weaponParticipants || []).map(participant => [
                    item.id,
                    item.seasonId,
                    participant.weaponId,
                    getWeaponName(participant.weaponId),
                    participant.roleType,
                    participant.skillLevel,
                    participant.createdAt || "",
                ])
            ),
        ]
        const submissionSheet = utils.aoa_to_sheet(submissionRows)
        const roleSheet = utils.aoa_to_sheet(roleRows)
        const weaponSheet = utils.aoa_to_sheet(weaponRows)
        utils.book_append_sheet(workbook, submissionSheet, "提交")
        utils.book_append_sheet(workbook, roleSheet, "角色参与")
        utils.book_append_sheet(workbook, weaponSheet, "武器参与")
        writeFile(workbook, getAbyssExportFileName())
        ui.showSuccessMessage("深渊提交已导出")
    } catch (error) {
        ui.showErrorMessage("导出深渊提交失败", error instanceof Error ? error.message : String(error))
    } finally {
        exporting.value = false
    }
}

async function loadStats() {
    loading.value = true
    try {
        const currentSeason = getCurrentAbyssSeason()
        seasonInfo.value = currentSeason
        const seasonId = currentSeason?.seasonId
        const { minLevel, maxLevel } = currentLevelRange.value
        const baseRes = await abyssUsageBaseQuery({ seasonId, limit: 6, minLevel, maxLevel }, { requestPolicy: "network-only" })
        roleStats.value = baseRes?.abyssUsageRoleStats ?? []
        weaponStats.value = baseRes?.abyssUsageWeaponStats ?? []
        lineupStats.value = baseRes?.abyssUsageLineupStats ?? []
        abyssSubmissionsCount.value = baseRes?.abyssUsageSubmissionsCount ?? 0
        slotStats.value = baseRes?.abyssUsageSlotStats ?? null
        levelStats.value = baseRes?.abyssUsageLevelStats ?? []
        roleRanks.value = baseRes?.abyssUsageRoleRank ?? []
        weaponRanks.value = baseRes?.abyssUsageWeaponRank ?? []
        assistantLineupStats.value = []
    } catch (error) {
        ui.showErrorMessage("加载深渊统计失败", error instanceof Error ? error.message : String(error))
    } finally {
        loading.value = false
    }
}

onMounted(async () => {
    try {
        await loadStats()
    } catch (error) {
        ui.showErrorMessage(error instanceof Error ? error.message : String(error))
    }
})
</script>

<template>
    <ScrollArea class="h-full">
        <div class="mx-auto flex max-w-7xl flex-col gap-4 p-4 sm:p-5">
            <div class="stagger-rise flex flex-col gap-4">
                <!-- 赛季信息卡：外层区块卡 -->
                <section class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm sm:p-4">
                    <div class="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                        <div class="min-w-0 space-y-2">
                            <p class="inline-flex items-center gap-2 text-[0.625rem] font-semibold tracking-[0.32em] text-primary uppercase">
                                <span class="h-px w-5 bg-primary" aria-hidden="true" />
                                Abyss Usage
                            </p>
                            <h1
                                class="flex flex-wrap items-center gap-2 font-orbitron text-xl leading-none font-bold tracking-tight sm:text-2xl"
                            >
                                <span>{{ t("沉浸式戏剧") }}</span>
                                <span class="inline-flex items-center gap-1">
                                    <img
                                        v-for="key in seasonDungeonElementKeys"
                                        :key="key"
                                        :src="LeveledChar.elementUrl(key)"
                                        alt=""
                                        class="h-6 inline-block"
                                    />
                                </span>
                            </h1>
                            <div class="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-base-content/55">
                                <RouterLink :to="seasonDungeonLink" class="transition-colors duration-150 hover:text-primary">
                                    {{ seasonVersionText }}
                                </RouterLink>
                                <RouterLink
                                    :to="seasonCharLink"
                                    class="inline-flex items-center gap-1.5 transition-colors duration-150 hover:text-primary"
                                >
                                    <img
                                        v-if="seasonRoleIcon"
                                        :src="seasonRoleIcon"
                                        :alt="seasonRoleName"
                                        class="size-5 rounded-xs object-cover"
                                    />
                                    <span>{{ seasonRoleName }}</span>
                                </RouterLink>
                                <span>{{ seasonRangeText }}</span>
                            </div>
                        </div>
                        <div class="flex flex-wrap items-center gap-2 self-start md:self-auto">
                            <RangeSelector
                                v-model:from="levelRangeFrom"
                                v-model:to="levelRangeTo"
                                :min="1"
                                :max="65"
                                class="btn btn-outline btn-sm min-w-28 rounded-xs"
                                @change="handleLevelRangeChange"
                            />
                            <button
                                v-if="user.isAdmin"
                                class="btn btn-outline btn-sm rounded-xs"
                                :disabled="exporting"
                                @click="exportAbyssSubmissions"
                            >
                                <span v-if="exporting" class="loading loading-spinner loading-xs"></span>
                                <Icon v-else icon="ri:file-excel-2-line" />
                                {{ t("common.export") }}
                            </button>
                            <button class="btn btn-primary btn-sm rounded-xs" :disabled="abyssUploading" @click="uploadAbyssUsage">
                                <span v-if="abyssUploading" class="loading loading-spinner loading-xs"></span>
                                <Icon v-else icon="ri:upload-2-line" />
                                {{ t("common.upload") }}
                            </button>
                            <button class="btn btn-ghost btn-sm rounded-xs" :disabled="loading" @click="loadStats">
                                <Icon icon="ri:refresh-line" class="size-4" />
                                <span>{{ t("common.refresh") }}</span>
                            </button>
                        </div>
                    </div>

                    <div v-if="loading" class="mt-3">
                        <span class="loading loading-spinner loading-sm"></span>
                    </div>
                </section>

                <!-- 角色使用率：外层区块卡 -->
                <section class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm sm:p-4">
                    <SectionHeader kicker="ROLE USAGE" :title="t('abyss-usage.char_usage_rate')" :count="lineupTotal" />
                    <p class="mb-3 text-xs leading-relaxed text-base-content/50">
                        本页面全部数据分析自 {{ lineupTotal }} 名玩家。使用率=上场该角色玩家数÷持有该角色玩家数
                    </p>
                    <div class="space-y-3">
                        <div
                            v-for="row in groupedRoleRankRows"
                            :key="row.groups.map(group => group.label).join('|')"
                            class="grid gap-3 lg:grid-cols-[repeat(auto-fit,minmax(0,1fr))]"
                        >
                            <div
                                v-for="group in row.groups"
                                :key="group.label"
                                class="space-y-2 rounded-xs border border-base-content/10 bg-base-content/3 p-2.5 transition-colors duration-200 hover:border-primary/40"
                            >
                                <div class="text-[0.6875rem] font-medium text-base-content/50">{{ group.label }}</div>
                                <div class="flex flex-wrap justify-center gap-2">
                                    <RouterLink
                                        v-for="item in group.items"
                                        :key="item.charId"
                                        :to="getCharLink(item.charId)"
                                        class="group relative block w-16 shrink-0 overflow-hidden rounded-xs border border-base-content/10 bg-base-content/3 transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/50"
                                        :title="getCharName(item.charId)"
                                    >
                                        <img
                                            class="pointer-events-none h-16 w-full object-cover object-top mask-b-from-55%"
                                            :src="getCharIcon(item.charId)"
                                            :alt="getCharName(item.charId)"
                                        />
                                        <div class="py-1.5 text-center">
                                            <span class="font-orbitron text-[0.6875rem] font-semibold text-primary">
                                                {{ formatUsageRate(item.submissionCount || 0, item.ownedCount || 0) }}
                                            </span>
                                        </div>
                                    </RouterLink>
                                </div>
                            </div>
                        </div>
                    </div>
                </section>

                <div class="grid gap-4 lg:grid-cols-2">
                    <!-- 最常用阵容：外层区块卡 -->
                    <section class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm sm:p-4">
                        <SectionHeader kicker="TOP LINEUPS" :title="t('abyss-usage.most_used_team')" />
                        <p class="mb-3 text-xs text-base-content/50">{{ t("abyss-usage.top_deploy_team") }}</p>
                        <div class="space-y-3">
                            <div
                                v-for="item in lineupStats.slice(0, 6)"
                                :key="`${item.charId}-${item.meleeId}-${item.rangedId}-${item.support1}-${item.support2}-${item.supportWeapon1}-${item.supportWeapon2}-${item.petId ?? 0}`"
                                class="rounded-xs border border-base-content/10 bg-base-content/3 p-2.5"
                            >
                                <div class="flex items-center justify-between gap-3">
                                    <div class="flex items-center gap-2 overflow-hidden">
                                        <div class="flex shrink-0 flex-wrap gap-1">
                                            <RouterLink
                                                v-for="slot in getLineupSlots(item)"
                                                :key="`${item.charId}-${slot.kind}-${slot.id}`"
                                                :to="slot.link"
                                                class="group"
                                                :title="slot.label"
                                            >
                                                <img
                                                    :src="slot.icon"
                                                    class="size-9 rounded-xs object-cover transition-transform duration-200 group-hover:scale-105"
                                                />
                                            </RouterLink>
                                        </div>
                                        <div class="min-w-0">
                                            <div class="truncate text-sm font-medium">{{ getCharName(item.charId) }}</div>
                                            <div class="truncate text-xs text-base-content/55">
                                                {{ getWeaponName(item.meleeId) }} / {{ getWeaponName(item.rangedId) }} /
                                                {{ getPetName(item.petId) }}
                                            </div>
                                        </div>
                                    </div>
                                    <span class="font-orbitron text-lg font-semibold text-primary">
                                        {{ formatSharePercent(item.submissionCount || 0, lineupTotal) }}
                                    </span>
                                </div>
                            </div>
                        </div>
                    </section>

                    <!-- 配队助手：外层区块卡 -->
                    <section class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm sm:p-4">
                        <SectionHeader kicker="TEAM ASSISTANT" :title="t('abyss-usage.team_builder')" />
                        <p class="mb-3 text-xs text-base-content/50">{{ t("abyss-usage.query_char_teams") }}</p>
                        <div class="mb-3 flex items-center gap-2">
                            <Select
                                class="min-w-0 flex-1 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                                :model-value="selectedAssistantCharId ?? undefined"
                                :placeholder="t('abyss-usage.select_char')"
                                @update:model-value="handleAssistantCharChange"
                            >
                                <SelectItem v-for="item in lineupCharOptions" :key="item.charId" :value="item.charId">
                                    {{ item.name }}
                                </SelectItem>
                            </Select>
                            <label class="label cursor-pointer gap-2 rounded-xs px-3 py-2">
                                <span class="whitespace-nowrap text-sm">{{ t("abyss-usage.main_control_only") }}</span>
                                <input
                                    type="checkbox"
                                    class="toggle toggle-primary toggle-sm"
                                    :checked="assistantMainOnly"
                                    @change="handleAssistantMainOnlyChange"
                                />
                            </label>
                        </div>
                        <div v-if="assistantLineupStats.length" class="space-y-3">
                            <div
                                v-for="item in assistantLineupStats"
                                :key="`${item.charId}-${item.meleeId}-${item.rangedId}-${item.support1}-${item.support2}-${item.supportWeapon1}-${item.supportWeapon2}-${item.petId ?? 0}`"
                                class="rounded-xs border border-base-content/10 bg-base-content/3 p-2.5"
                            >
                                <div class="flex items-center justify-between gap-3">
                                    <div class="flex items-center gap-2 overflow-hidden">
                                        <div class="flex shrink-0 flex-wrap gap-1">
                                            <RouterLink
                                                v-for="slot in getLineupSlots(item)"
                                                :key="`${item.charId}-${slot.kind}-${slot.id}`"
                                                :to="slot.link"
                                                class="group"
                                                :title="slot.label"
                                            >
                                                <img
                                                    :src="slot.icon"
                                                    class="size-9 rounded-xs object-cover transition-transform duration-200 group-hover:scale-105"
                                                />
                                            </RouterLink>
                                        </div>
                                        <div class="min-w-0">
                                            <div class="truncate text-sm font-medium">{{ getCharName(item.charId) }}</div>
                                            <div class="truncate text-xs text-base-content/55">
                                                {{ getWeaponName(item.meleeId) }} / {{ getWeaponName(item.rangedId) }} /
                                                {{ getPetName(item.petId) }}
                                            </div>
                                        </div>
                                    </div>
                                    <span class="font-orbitron text-lg font-semibold text-primary">
                                        {{ formatSharePercent(item.submissionCount || 0, lineupTotal) }}
                                    </span>
                                </div>
                            </div>
                        </div>
                        <div
                            v-else
                            class="rounded-xs border border-dashed border-base-content/15 py-6 text-center text-sm text-base-content/45"
                        >
                            {{ t("abyss-usage.no_result") }}
                        </div>
                    </section>
                </div>

                <div class="grid gap-4 lg:grid-cols-2 xl:grid-cols-4">
                    <!-- 槽位统计：外层区块卡 -->
                    <section
                        v-for="section in slotStatSections"
                        :key="section.key"
                        class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm sm:p-4"
                    >
                        <SectionHeader
                            no-animate
                            compact
                            :kicker="{ support: 'SUPPORT', meleeWeapon: 'MELEE', rangedWeapon: 'RANGED', pet: 'PET' }[section.key]"
                            :title="section.label"
                        />
                        <div class="space-y-2">
                            <div
                                v-for="item in section.items.slice(0, 6)"
                                :key="`${section.key}-${item.id}`"
                                class="rounded-xs border border-base-content/10 bg-base-content/3 p-2.5"
                            >
                                <div class="flex items-center gap-2">
                                    <RouterLink :to="getSlotStatLink(section.key, item.id)">
                                        <img :src="getSlotStatIcon(section.key, item.id)" class="size-9 rounded-xs object-cover" />
                                    </RouterLink>
                                    <div class="min-w-0 flex-1">
                                        <RouterLink
                                            :to="getSlotStatLink(section.key, item.id)"
                                            class="block truncate text-sm font-medium transition-colors duration-150 hover:text-primary"
                                        >
                                            {{ getSlotStatName(section.key, item.id) }}
                                        </RouterLink>
                                        <div class="text-[0.6875rem] text-base-content/45 tabular-nums">{{ item.submissionCount }} 次</div>
                                    </div>
                                    <span class="font-orbitron text-[0.8125rem] font-semibold text-primary">
                                        {{ formatSharePercent(item.submissionCount, section.total) }}
                                    </span>
                                </div>
                            </div>
                        </div>
                    </section>
                </div>

                <!-- 历练等级分布：外层区块卡 -->
                <section class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm sm:p-4">
                    <SectionHeader kicker="LEVEL DIST" :title="t('abyss-usage.level_distribution')">
                        <template #trailing>
                            <span class="shrink-0 text-[0.6875rem] text-base-content/50 tabular-nums">
                                {{ levelRangeLabel }}
                                · {{ abyssSubmissionsCount }} 次提交
                            </span>
                        </template>
                    </SectionHeader>
                    <div v-if="levelStatItems.length" class="space-y-2.5">
                        <div
                            v-for="item in levelStatItems"
                            :key="item.level"
                            class="grid gap-3 rounded-xs border border-base-content/10 bg-base-content/3 p-2.5 md:grid-cols-[4rem_minmax(0,1fr)_5rem] md:items-center"
                        >
                            <div class="font-orbitron text-sm font-semibold">Lv.{{ item.level }}</div>
                            <div class="space-y-1.5">
                                <div class="h-1.5 overflow-hidden rounded-xs bg-base-content/10">
                                    <div class="h-full bg-primary transition-[width] duration-500" :style="{ width: item.percent }"></div>
                                </div>
                                <div class="text-[0.6875rem] text-base-content/45 tabular-nums">{{ item.submissionCount }} 次</div>
                            </div>
                            <span class="text-right font-orbitron text-[0.8125rem] font-semibold text-primary">
                                {{ item.percent }}
                            </span>
                        </div>
                    </div>
                    <div
                        v-else
                        class="rounded-xs border border-dashed border-base-content/15 py-6 text-center text-sm text-base-content/45"
                    >
                        {{ t("abyss-usage.no_result") }}
                    </div>
                </section>

                <div class="grid gap-4 lg:grid-cols-2">
                    <!-- 角色溯源分布：外层区块卡 -->
                    <section class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm sm:p-4">
                        <SectionHeader kicker="TRACE DIST" title="角色溯源分布" />
                        <div class="space-y-2">
                            <div
                                v-for="item in roleStats"
                                :key="item.charId"
                                class="rounded-xs border border-base-content/10 bg-base-content/3 p-2.5"
                            >
                                <div class="flex items-center gap-2">
                                    <RouterLink :to="getCharLink(item.charId)">
                                        <img :src="getCharIcon(item.charId)" class="size-9 rounded-xs object-cover" />
                                    </RouterLink>
                                    <div class="min-w-0 flex-1">
                                        <RouterLink
                                            :to="getCharLink(item.charId)"
                                            class="block truncate text-sm font-medium transition-colors duration-150 hover:text-primary"
                                        >
                                            {{ getCharName(item.charId) }}
                                        </RouterLink>
                                        <div class="text-[0.6875rem] text-base-content/45 tabular-nums">{{ item.submissionCount }} 次</div>
                                    </div>
                                </div>
                                <div class="mt-2 flex flex-wrap gap-1">
                                    <template
                                        v-for="distribution in formatLevelDistribution(item.gradeLevelDistribution)"
                                        :key="`${item.charId}-${distribution.label}`"
                                    >
                                        <span
                                            v-if="!shouldShowDistributionTooltip('support', item.charId, distribution.level)"
                                            class="inline-flex items-center rounded-xs border border-primary/30 bg-primary/10 px-2 py-0.5 text-[0.6875rem] font-medium text-primary tabular-nums"
                                        >
                                            {{ distribution.label }} {{ distribution.percent }}
                                        </span>
                                        <FullTooltip v-else side="top">
                                            <template #tooltip>
                                                <div class="max-w-72 whitespace-normal wrap-break-word leading-snug">
                                                    {{ getDistributionTooltip("support", item.charId, distribution.level) }}
                                                </div>
                                            </template>
                                            <span
                                                class="inline-flex cursor-help items-center rounded-xs border border-primary/30 bg-primary/10 px-2 py-0.5 text-[0.6875rem] font-medium text-primary tabular-nums"
                                            >
                                                {{ distribution.label }} {{ distribution.percent }}
                                            </span>
                                        </FullTooltip>
                                    </template>
                                </div>
                            </div>
                        </div>
                    </section>

                    <!-- 武器熔铸分布：外层区块卡 -->
                    <section class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm sm:p-4">
                        <SectionHeader kicker="REFORGE DIST" title="武器熔铸分布" />
                        <div class="space-y-2">
                            <div
                                v-for="item in weaponStats"
                                :key="item.weaponId"
                                class="rounded-xs border border-base-content/10 bg-base-content/3 p-2.5"
                            >
                                <div class="flex items-center gap-2">
                                    <RouterLink :to="getWeaponLink(item.weaponId)">
                                        <img :src="getWeaponIcon(item.weaponId)" class="size-9 rounded-xs object-cover" />
                                    </RouterLink>
                                    <div class="min-w-0 flex-1">
                                        <RouterLink
                                            :to="getWeaponLink(item.weaponId)"
                                            class="block truncate text-sm font-medium transition-colors duration-150 hover:text-primary"
                                        >
                                            {{ getWeaponName(item.weaponId) }}
                                        </RouterLink>
                                        <div class="text-[0.6875rem] text-base-content/45 tabular-nums">{{ item.submissionCount }} 次</div>
                                    </div>
                                </div>
                                <div class="mt-2 flex flex-wrap gap-1">
                                    <template
                                        v-for="distribution in formatLevelDistribution(item.skillLevelDistribution)"
                                        :key="`${item.weaponId}-${distribution.label}`"
                                    >
                                        <span
                                            v-if="!shouldShowDistributionTooltip('meleeWeapon', item.weaponId, distribution.level)"
                                            class="inline-flex items-center rounded-xs border border-primary/30 bg-primary/10 px-2 py-0.5 text-[0.6875rem] font-medium text-primary tabular-nums"
                                        >
                                            {{ distribution.label }} {{ distribution.percent }}
                                        </span>
                                        <FullTooltip v-else side="top">
                                            <template #tooltip>
                                                <div class="max-w-72 whitespace-normal wrap-break-word leading-snug">
                                                    {{ getDistributionTooltip("meleeWeapon", item.weaponId, distribution.level) }}
                                                </div>
                                            </template>
                                            <span
                                                class="inline-flex cursor-help items-center rounded-xs border border-primary/30 bg-primary/10 px-2 py-0.5 text-[0.6875rem] font-medium text-primary tabular-nums"
                                            >
                                                {{ distribution.label }} {{ distribution.percent }}
                                            </span>
                                        </FullTooltip>
                                    </template>
                                </div>
                            </div>
                        </div>
                    </section>
                </div>
            </div>
        </div>
    </ScrollArea>

    <AbyssCalamityWeaponDialog :slots="abyssCalamitySlots" @confirm="confirmAbyssCalamity" @cancel="cancelAbyssCalamity" />
</template>
