import { computed, onBeforeUnmount, type Ref, readonly, ref, watch } from "vue"
import type { TranscendGearItemConfig } from "@/data"
import { createRelativeGainCache, gearItemKey } from "@/utils/transcend-gear/gain"
import {
    type AdditiveIncomeCandidate,
    type GearAffixIncomeSource,
    requestAdditiveIncomes,
    withGearItem,
} from "@/utils/transcend-gear/income"

/**
 * 新建 / 编辑表单的收益参考（加算方向）：候选 = 预览物品 + 随机词条 / 淬炼词条，
 * 与 Shift 详情态的逐条移除收益共用同一 worker 与团队合计口径。
 * 按「上下文键 + 构筑位 + 槽位 + 基准物品 + 候选物品」缓存；候选物品未变时复用，不重复整体求值。
 * 无构筑上下文（库存编辑 / DB）不请求、不显示。
 */

/** 候选收益缓存（每项是一个候选物品的收益；失败 / 不可计算不写入，重试自然发生） */
const resultCache = createRelativeGainCache()
/** 每批请求的候选数上限（与库存收益同口径） */
const BATCH_SIZE = 12
/** 表单输入（强度滑杆 / 勾选）的取数防抖 */
const DEBOUNCE_MS = 300

/**
 * 收益降序比较器：数值收益降序，未算出 / 算不出排在最后。
 * @param gainOf 取收益数值的函数
 * @returns 排序比较函数
 */
export function gainSortCompare<T>(gainOf: (item: T) => number | null | undefined): (left: T, right: T) => number {
    return (left, right) => {
        const a = gainOf(left)
        const b = gainOf(right)
        return (typeof b === "number" ? b : -Infinity) - (typeof a === "number" ? a : -Infinity)
    }
}

/** 计算结束后是否有非正收益（收益 ≤ 0 / 算不出 / 加载完成后仍未算出） */
export function isNonPositiveGain(value: number | null | undefined, loading: boolean): boolean {
    if (value === undefined) return !loading
    return typeof value !== "number" || value <= 0
}

/** 收益文本配色：正收益主色，负收益警示，零 / 未知弱化 */
export function gainValueClass(value: number | null | undefined): string {
    if (typeof value !== "number") return "text-base-content/40"
    if (value > 0) return "text-primary"
    if (value < 0) return "text-error/80"
    return "text-base-content/40"
}

/** 收益参考的取数选项 */
export interface GearGainReferenceOptions {
    /** 收益上下文（宿主具备完整构筑时传入） */
    source: () => GearAffixIncomeSource | null | undefined
    /** 当前预览物品（候选基准） */
    item: () => TranscendGearItemConfig | null | undefined
    /** 预览物品所在装备位 */
    slotId: () => number
    /** 候选物品与 key（表单按当前可用词条实时生成） */
    candidates: () => AdditiveIncomeCandidate[]
    /** 是否取数（缺省始终取） */
    enabled?: () => boolean
}

/**
 * 订阅收益参考：候选 key → 加算相对收益比例（undefined = 尚未算出，null = 算不出）。
 * 分批请求（共享一次基准），单批返回即合并；在飞结果回填前校验签名，过期结果丢弃。
 * @param options 上下文 / 物品 / 槽位 / 候选
 * @returns 收益表（键 = 候选 key）与加载状态
 */
export function useGearGainReference(options: GearGainReferenceOptions): {
    incomes: Readonly<Ref<Record<string, number | null | undefined>>>
    loading: Readonly<Ref<boolean>>
} {
    const incomes = ref<Record<string, number | null | undefined>>({})
    const loading = ref(false)
    let timer: ReturnType<typeof setTimeout> | undefined
    let requestId = 0

    /** 基准 + 候选集合签名：任一变化重新取数 */
    const signature = computed(() => {
        if (options.enabled && !options.enabled()) return null
        const source = options.source()
        const item = options.item()
        if (!source || !item) return null
        const candidates = options.candidates()
        if (!candidates.length) return null
        return [
            source.key,
            source.side,
            options.slotId(),
            gearItemKey(item),
            candidates
                .map(candidate => `${candidate.key}=${gearItemKey(candidate.item)}`)
                .sort()
                .join("|"),
        ].join("\u0000")
    })

    /**
     * 候选缓存键：上下文 + 基准物品 + 候选物品（不随整组签名 / 请求次序变化）。
     * @param source 收益上下文
     * @param item 基准物品
     * @param candidate 候选
     * @returns 稳定键
     */
    function candidateCacheKey(source: GearAffixIncomeSource, item: TranscendGearItemConfig, candidate: AdditiveIncomeCandidate): string {
        return [source.key, source.side, options.slotId(), gearItemKey(item), gearItemKey(candidate.item)].join("\u0000")
    }

    /** 实际取数：已命中缓存的候选直接回填，未命中分批请求（每批共享基准） */
    async function refresh(key: string): Promise<void> {
        const source = options.source()
        const item = options.item()
        if (!source || !item) return
        const candidates = options.candidates()
        const baselineGear = withGearItem(source.gear, options.slotId(), item)
        const id = ++requestId
        loading.value = true
        const next: Record<string, number | null | undefined> = {}
        try {
            const missing: AdditiveIncomeCandidate[] = []
            const missingKeys = new Set<string>()
            for (const candidate of candidates) {
                const cacheKey = candidateCacheKey(source, item, candidate)
                const cached = resultCache.get(cacheKey)
                if (cached !== undefined) {
                    next[candidate.key] = cached
                    continue
                }
                if (!missingKeys.has(cacheKey)) {
                    missingKeys.add(cacheKey)
                    missing.push(candidate)
                }
            }
            incomes.value = { ...next }
            for (let start = 0; start < missing.length; start += BATCH_SIZE) {
                const batch = missing.slice(start, start + BATCH_SIZE)
                const result = await requestAdditiveIncomes({
                    side: source.side,
                    baselineGear,
                    slotId: options.slotId(),
                    candidates: batch,
                    gainContext: source.gainContext,
                })
                if (requestId !== id || signature.value !== key) return
                // 无启用侧时回退的是装备者自身侧：不冒充团队合计，整组按未算出处理
                const ownerFallback = result.target === "owner"
                for (const candidate of batch) {
                    const value = ownerFallback ? null : (result.incomes[candidate.key] ?? null)
                    if (typeof value === "number") resultCache.set(candidateCacheKey(source, item, candidate), value)
                    next[candidate.key] = value
                }
                incomes.value = { ...next }
            }
        } catch {
            // 请求失败（数据包不可用 / worker 错误）：保留已回填项，下次签名变化重试
        } finally {
            if (requestId === id) loading.value = false
        }
    }

    watch(
        signature,
        key => {
            if (timer !== undefined) {
                clearTimeout(timer)
                timer = undefined
            }
            if (!key) {
                incomes.value = {}
                loading.value = false
                requestId += 1
                return
            }
            timer = setTimeout(() => {
                timer = undefined
                void refresh(key)
            }, DEBOUNCE_MS)
        },
        { immediate: true }
    )

    onBeforeUnmount(() => {
        if (timer !== undefined) clearTimeout(timer)
    })

    return { incomes: readonly(incomes), loading: readonly(loading) }
}
