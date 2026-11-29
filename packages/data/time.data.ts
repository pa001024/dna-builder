/**
 * 版本时间与版本号的对应关系，深渊与活动列表页统一复用。
 * 版本边界取当版首批活动开始时间（早于同期深渊开始时间），不能直接用深渊开始时间。
 */
export const abyssDungeonVersionRanges = [
    { startTime: 1761512400, endTime: 1766437200, version: "1.0" },
    { startTime: 1766437200, endTime: 1770688800, version: "1.1" },
    { startTime: 1770688800, endTime: 1775527200, version: "1.2" },
    { startTime: 1775527200, endTime: 1780304400, version: "1.3" },
    { startTime: 1780304400, endTime: 1785204000, version: "1.4" },
    { startTime: 1785204000, endTime: 1788746400, version: "1.5" },
    { startTime: 1788746400, endTime: 1792375200, version: "1.6" },
    { startTime: 1792375200, endTime: 1796004000, version: "1.7" },
    { startTime: 1796004000, endTime: Number.POSITIVE_INFINITY, version: "1.8" },
] as const

/**
 * 根据时间推导版本号。
 * @param timestamp 时间戳
 * @returns 版本号，未匹配时返回空字符串
 */
export function getVersionByTime(timestamp?: number): string {
    if (!timestamp) {
        return ""
    }

    if (timestamp < abyssDungeonVersionRanges[0].startTime) {
        return abyssDungeonVersionRanges[0].version
    }

    const range = abyssDungeonVersionRanges.find(item => timestamp >= item.startTime && timestamp < item.endTime)
    return range?.version || ""
}
