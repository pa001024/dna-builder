import { computed, onBeforeUnmount, type Ref, readonly, ref, watch } from "vue"
import { getMasterworkMax, type TranscendBuildSettings, type TranscendSlotGroup } from "@/data"
import { dataPackHydrationKey } from "@/utils/data-pack/data-pack-bridge"
import { type AffixRankIncomeItem, requestAffixRankIncomes } from "@/utils/transcend-gear/affix-income"
import {
    type AffixRankFormSelection,
    type AffixRankRow,
    affixRankSelectionKey,
    getAffixRankForm,
    getAffixRankValueText,
    isAffixRankSelectionAvailable,
    planAffixRankRows,
} from "@/utils/transcend-gear/affix-income-rank"
import { createRelativeGainCache } from "@/utils/transcend-gear/gain"
import { type GearGainContext, isGearIncomeDataReady } from "@/utils/transcend-gear/income"

/**
 * 升华词缀收益排行（BUFF 载荷口径）：词缀池 × 当前勾选形态逐词缀求边际收益。
 * 每行 = 把词缀按勾选形态（精锻 / 太古 / 终锻可叠加）折算成合成 BUFF，叠加到当前构筑
 * （与 buff 收益同口径）；不构造装备 / 槽位 / 基准装备组。按「上下文键 + 构筑位 + 勾选形态
 * + 词缀」缓存，设置 / 数据包 / 勾选变化触发重取，一次请求批量回填。
 */

/** 收益单元格状态：undefined = 未算出（加载中 / 未请求），null = 不可测量 / 失败 */
export type AffixIncomeCell = number | null | undefined

/** 缓存上限（每项是一个词缀一格的收益） */
const resultCache = createRelativeGainCache(1024)
/** 输入防抖（设置编辑高频触发） */
const DEBOUNCE_MS = 350

/** 缓存键分隔符（NUL：键内容不会包含） */
const KEY_SEP = "\x00"

/** 排行取数选项 */
export interface AffixIncomeRankOptions {
    /** 升华构筑设置（宿主 facade；只用于侧启用 / 角色门控与缓存失效） */
    settings: () => TranscendBuildSettings
    /** 宿主完整构筑收益上下文 */
    gainContext: () => GearGainContext | null | undefined
    /** 当前勾选形态（精锻 / 太古 / 终锻可叠加） */
    selection: () => AffixRankFormSelection
    /** 测量的构筑位（主控 / 协战一 / 协战二；BUFF 只叠加到该侧） */
    side: () => TranscendSlotGroup
}

/**
 * 订阅词缀收益排行：行集合同步规划，收益一次批量异步求值。
 * @param options 设置 / 收益上下文 / 勾选形态 / 构筑位
 * @returns 行 / 收益表 / 数值文本 / 加载状态
 */
export function useAffixIncomeRank(options: AffixIncomeRankOptions): {
    rows: Readonly<Ref<readonly AffixRankRow[]>>
    incomes: Readonly<Ref<Record<number, AffixIncomeCell>>>
    /** 当前勾选形态下的词缀数值文本（不可测量的词缀缺省） */
    valueTexts: Readonly<Ref<Record<number, string>>>
    loading: Readonly<Ref<boolean>>
} {
    const incomes = ref<Record<number, AffixIncomeCell>>({})
    const valueTexts = ref<Record<number, string>>({})
    const loading = ref(false)
    let timer: ReturnType<typeof setTimeout> | undefined
    let requestId = 0

    /** 数据就绪（版本门限后词缀 / 槽位表非空；随数据包水合键响应） */
    const ready = computed(() => {
        dataPackHydrationKey.value
        return isGearIncomeDataReady()
    })

    /** 行集合：词缀池按构筑位角色门控过滤（同步规划，构建轻量） */
    const rows = computed<AffixRankRow[]>(() => {
        if (!ready.value) return []
        return planAffixRankRows(options.settings(), options.side())
    })

    /** 单元格缓存键：构筑位 + 上下文 + 勾选形态 + 词缀 + 数据包 */
    function cellCacheKey(side: TranscendSlotGroup, ctxKey: string, selectionKey: string, affixId: number): string {
        return [side, ctxKey, selectionKey, affixId, String(dataPackHydrationKey.value)].join(KEY_SEP)
    }

    /**
     * 汇总取数签名：构筑位 + 宿主上下文 + 勾选形态 + 数据包。
     * 上下文键已含完整设置 / 队伍 / 背包 / 时间线；词缀不模拟装备，但基准是当前构筑，
     * 装备变化仍会改变基准伤害，因此仍随上下文键失效。
     */
    const signature = computed(() => {
        if (!ready.value) return null
        return [
            options.side(),
            options.gainContext()?.key ?? "no-ctx",
            affixRankSelectionKey(options.selection()),
            String(dataPackHydrationKey.value),
        ].join(KEY_SEP)
    })

    /** 实际取数：全部词缀一次 worker 批量（当前勾选形态唯一）。 */
    async function refresh(key: string): Promise<void> {
        const gainContext = options.gainContext()
        const selection = options.selection()
        const selectionKey = affixRankSelectionKey(selection)
        const masterworkLevel = getMasterworkMax()
        const side = options.side()
        const id = ++requestId
        loading.value = true
        const nextIncomes: Record<number, AffixIncomeCell> = {}
        const nextValueTexts: Record<number, string> = {}
        const planned: { row: AffixRankRow; item: AffixRankIncomeItem; cacheKey: string }[] = []
        try {
            for (const row of rows.value) {
                // 数值文本是词缀 × 勾选形态的固有值：与收益是否可测无关
                nextValueTexts[row.affix.id] = getAffixRankValueText(row.affix, selection, masterworkLevel)
                if (!isAffixRankSelectionAvailable(row.affix, selection)) {
                    nextIncomes[row.affix.id] = null
                    continue
                }
                if (!gainContext) {
                    nextIncomes[row.affix.id] = null
                    continue
                }
                const cacheKey = cellCacheKey(side, gainContext.key, selectionKey, row.affix.id)
                const cached = resultCache.get(cacheKey)
                if (cached !== undefined) {
                    nextIncomes[row.affix.id] = cached
                    continue
                }
                planned.push({
                    row,
                    item: { key: String(row.affix.id), form: getAffixRankForm(row.affix, selection, masterworkLevel) },
                    cacheKey,
                })
            }
            incomes.value = { ...nextIncomes }
            valueTexts.value = nextValueTexts
            if (!gainContext || !planned.length) return

            const result = await requestAffixRankIncomes({
                side,
                items: planned.map(entry => entry.item),
                gainContext,
            })
            if (requestId !== id || signature.value !== key) return
            const failed = new Set(result.failures.map(failure => failure.key))
            for (const entry of planned) {
                const value = failed.has(entry.item.key) ? null : (result.incomes[entry.item.key] ?? null)
                if (typeof value === "number") resultCache.set(entry.cacheKey, value)
                nextIncomes[entry.row.affix.id] = value
            }
            incomes.value = { ...nextIncomes }
        } catch {
            // 请求失败（数据包 / worker 错误）：已规划但未回填的词缀落 null，避免无限脉冲；签名变化后重试
            if (requestId === id) {
                for (const entry of planned) {
                    if (incomes.value[entry.row.affix.id] === undefined) nextIncomes[entry.row.affix.id] = null
                }
                incomes.value = { ...nextIncomes }
            }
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
                valueTexts.value = {}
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

    return { rows, incomes: readonly(incomes), valueTexts: readonly(valueTexts), loading: readonly(loading) }
}
