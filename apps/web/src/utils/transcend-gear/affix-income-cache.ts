import type { TranscendGearItemConfig } from "@/data"
import { createLruCache, gearItemKey } from "@/utils/transcend-gear/gain"
import { createAffixIncomeCandidates, type GearAffixIncomeSource, requestAffixIncomes, withGearItem } from "@/utils/transcend-gear/income"

/**
 * 逐词条移除收益的共享缓存：预览卡 Shift 详情态与一键做装同源，
 * 同一物品 / 上下文命中缓存或复用同一在飞请求，不重复请求 worker。
 */

/** 缓存上限（每项是一整件装备的逐词条收益表） */
const CACHE_LIMIT = 128
const resultCache = createLruCache<Record<string, number | null>>(CACHE_LIMIT)
const pendingRequests = new Map<string, Promise<Record<string, number | null> | null>>()

/**
 * 逐词条收益缓存键：口径 + 上下文 + 构筑位 + 物品 + 构筑位角色。
 * @param source 收益上下文
 * @param item 装备物品
 * @param slotId 装备位
 * @returns 稳定缓存键
 */
export function gearAffixIncomesCacheKey(source: GearAffixIncomeSource, item: TranscendGearItemConfig, slotId: number): string {
    return ["team-total:v1", source.key, source.side, slotId, gearItemKey(item), source.charId ?? 0].join("\u0000")
}

/**
 * 取某物品的逐词条收益：命中缓存直接返回，未命中合并同一键的在飞请求。
 * 无启用侧时回退装备者自身侧的结果不冒充团队合计，按空表处理（与 Shift 详情态同口径）。
 * @param source 收益上下文
 * @param item 装备物品
 * @param slotId 装备位
 * @param key 已算好的缓存键（调用方持有缓存键时复用，避免重复序列化物品）
 * @returns 收益表；请求失败为 null
 */
export function loadGearAffixIncomes(
    source: GearAffixIncomeSource,
    item: TranscendGearItemConfig,
    slotId: number,
    key = gearAffixIncomesCacheKey(source, item, slotId)
): Promise<Record<string, number | null> | null> {
    const cached = resultCache.get(key)
    if (cached !== undefined) return Promise.resolve(cached)
    const existing = pendingRequests.get(key)
    if (existing) return existing
    const request = requestAffixIncomes({
        side: source.side,
        baselineGear: withGearItem(source.gear, slotId, item),
        slotId,
        // 角色门控（专属词条 charIds）与构筑位角色同口径；无角色上下文时不做门控判定
        candidates: createAffixIncomeCandidates(item, { charId: source.charId }),
        gainContext: source.gainContext,
    })
        .then(result => {
            const incomes = result.target === "owner" ? {} : result.incomes
            resultCache.set(key, incomes)
            return incomes
        })
        .catch(() => null)
        .finally(() => pendingRequests.delete(key))
    pendingRequests.set(key, request)

    return request
}
