/**
 * 关联在线协战构筑的物化：本地 `assistN` 为空 loadout 时，把 `teamNBuild` 关联的
 * 在线构筑按 `convertTopSettingsToAssist` 口径转换成内嵌 loadout。
 *
 * 语义（2026-12 统一口径）：物化是**一次性导入**——写回后 assistN 成为本地副本，
 * 之后不再跟随在线构筑更新；要刷新只能清空后重新关联 / 再导入。两条消费路径：
 * - 编辑页（`CharBuildView`）：懒物化并**写回**本地存档，之后本地计算 / 分享导出都自洽；
 * - 构筑列表 / 分享页（`useBuildSummaries`）：在线 settings 是只读快照，只能**按需物化**进内存副本。
 *
 * 判定复用数据层 `isEmptyAssistSettings`（本地有实质内容时在线构筑不参与，双路径见
 * `resolveAssistBuildSource`），各处不得另写空 loadout 判定。
 */
import { buildQuery } from "@/api/graphql"
import {
    type CharSettings,
    type CharSettingsInput,
    getModVariantIndex,
    isEmptyAssistSettings,
    type ModVariantLetter,
    normalizeCharSettings,
    normalizeModVariantLetter,
    normalizeTeamCharId,
    resolveModVariantLetter,
} from "@/data"
import { type AssistImportResult, convertTopSettingsToAssist } from "@/utils/char-assist"

type AssistSlotSide = "assist1" | "assist2"

/** 协战位的关联构筑信息：本地 loadout 为空时按 `teamNBuild` 在线构筑物化。 */
export interface PendingAssistLink {
    side: AssistSlotSide
    buildId: string
    variant: ModVariantLetter
}

/**
 * 读取协战位待物化的关联构筑信息：本地 loadout 为空且配置了有效关联时返回链接；
 * 未配置角色 / 本地有实质内容 / 未关联时返回 null。
 * @param settings 归一化后的配置
 * @param side 协战位
 * @returns 待解析的链接；不需要解析时为 null
 */
export function pendingAssistLink(settings: CharSettings, side: AssistSlotSide): PendingAssistLink | null {
    const teamCharId = normalizeTeamCharId(side === "assist1" ? settings.team1 : settings.team2) ?? 0
    if (teamCharId <= 0) return null
    if (!isEmptyAssistSettings(settings[side])) return null
    const buildId = String(side === "assist1" ? settings.team1Build : (settings.team2Build ?? "")).trim()
    if (!buildId || buildId === "-") return null
    return {
        side,
        buildId,
        variant: normalizeModVariantLetter(side === "assist1" ? settings.team1BuildVariant : settings.team2BuildVariant),
    }
}

/** 在线构筑的归一化配置缓存（会话级）：物化是一次性导入，缓存只避免重复拉取与并发抖动 */
const onlineBuildCache = new Map<string, Promise<CharSettingsInput | null>>()

/**
 * 拉取在线构筑配置（含失败缓存：网络失败 / 构筑不存在在同一会话内不重试，
 * 避免懒写回场景下每次编辑都重新打一次无效请求）。
 * @param buildId 服务器构筑 id
 * @returns 归一化前的原始配置；拉取失败 / 数据损坏时为 null
 */
export function fetchOnlineBuildSettings(buildId: string): Promise<CharSettingsInput | null> {
    const cached = onlineBuildCache.get(buildId)
    if (cached) return cached
    const pending = (async () => {
        try {
            const build = await buildQuery({ id: buildId }, { requestPolicy: "network-only" })
            const raw: unknown = typeof build?.charSettings === "string" ? JSON.parse(build.charSettings) : build?.charSettings
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null
            return raw as CharSettingsInput
        } catch (error) {
            console.warn("关联协战构筑拉取失败", buildId, error)
            return null
        }
    })()
    onlineBuildCache.set(buildId, pending)
    return pending
}

/** 物化产物：内嵌 loadout 补丁 + 按来源推荐补齐的单武器（0 = 无需补齐） */
export interface MaterializedAssistLoadout {
    side: AssistSlotSide
    assist: AssistImportResult["assist"]
    weaponId: number
}

/**
 * 把在线构筑配置按关联变体物化为内嵌协战 loadout（纯转换，不写回）。
 * @param raw 在线构筑的原始配置
 * @param link 关联信息（含变体）
 * @param settings 主控完整配置（提供 teamN / teamNWeapon / 启用位上下文）
 * @returns 物化产物；配置损坏时为 null
 */
export function materializeAssistFromRaw(
    raw: CharSettingsInput,
    link: PendingAssistLink,
    settings: CharSettings
): MaterializedAssistLoadout | null {
    try {
        const top = normalizeCharSettings(raw)
        // 关联构筑按选择的变体物化：与 `buildAssistBuild` 的 linked 口径一致
        top.modVariantIndex = getModVariantIndex(resolveModVariantLetter(top, link.variant))
        const side = link.side
        const teamKey = side === "assist1" ? "team1" : "team2"
        const weaponKey = side === "assist1" ? "team1Weapon" : "team2Weapon"
        const { assist, weaponId } = convertTopSettingsToAssist(top, settings[teamKey], settings[weaponKey], settings[side].enabled)
        return { side, assist, weaponId }
    } catch (error) {
        console.warn("关联协战构筑物化失败", link.buildId, error)
        return null
    }
}

/**
 * 拉取在线协战构筑并物化进配置副本：本地 assistN 为空时以链接构筑为备用（与展示口径同源）。
 * 物化内容 = 内嵌 loadout（assistN）+ 空武器槽按来源推荐补齐；拉取失败 / 无链接时原样返回。
 * 用于只读快照（构筑列表 / 分享页）——不修改入参。
 * @param settings 归一化后的原始配置（不被修改）
 * @returns 物化后的配置副本
 */
export async function materializeLinkedAssists(settings: CharSettings): Promise<CharSettings> {
    const links = (["assist1", "assist2"] as const).map(side => pendingAssistLink(settings, side)).filter(link => link !== null)
    if (!links.length) return settings
    const materialized: CharSettings = { ...settings, assist1: { ...settings.assist1 }, assist2: { ...settings.assist2 } }
    await Promise.all(
        links.map(async link => {
            const raw = await fetchOnlineBuildSettings(link.buildId)
            if (!raw) return
            const result = materializeAssistFromRaw(raw, link, materialized)
            if (!result) return
            Object.assign(materialized[result.side], result.assist)
            const weaponKey = result.side === "assist1" ? "team1Weapon" : "team2Weapon"
            if (result.weaponId > 0 && !(typeof materialized[weaponKey] === "number" && materialized[weaponKey] > 0)) {
                materialized[weaponKey] = result.weaponId
            }
        })
    )
    return materialized
}
