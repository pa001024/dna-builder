import { computed, type Ref, readonly, ref, watch } from "vue"
import type { TranscendGearItemConfig } from "@/data"
import { gearAffixIncomesCacheKey, loadGearAffixIncomes } from "@/utils/transcend-gear/affix-income-cache"
import type { GearAffixIncomeSource } from "@/utils/transcend-gear/income"

/**
 * 预览卡片逐词条收益：按住 Shift 且预览卡挂载时按需请求，
 * 按「上下文键 + 构筑位 + 槽位 + 物品」缓存；松开 Shift / 关闭预览不丢缓存，再次按住直接复用。
 * 无构筑上下文（纯库存 / DB）不请求、不显示。
 */

/** 逐词条收益的取数选项 */
export interface GearAffixIncomesOptions {
    /** 收益上下文（宿主具备完整构筑时传入） */
    source: () => GearAffixIncomeSource | null | undefined
    /** 预览物品 */
    item: () => TranscendGearItemConfig | null | undefined
    /** 预览物品所在装备位 */
    slotId: () => number
    /** 是否处于 Shift 详情态 */
    enabled: () => boolean
}

/**
 * 订阅预览卡逐词条收益（Shift 详情态）。
 * @param options 上下文 / 物品 / 装备位 / 启用状态
 * @returns 词条行 key → 相对收益比例
 */
export function useGearAffixIncomes(options: GearAffixIncomesOptions): Readonly<Ref<Record<string, number | null>>> {
    const incomes = ref<Record<string, number | null>>({})
    const cacheKey = computed(() => {
        if (!options.enabled()) return null
        const source = options.source()
        const item = options.item()
        if (!source || !item) return null
        // 口径 + owner side + 构筑位角色 id 共同参与缓存键：换侧 / 换角色必须重新取数
        return gearAffixIncomesCacheKey(source, item, options.slotId())
    })

    watch(
        cacheKey,
        async key => {
            if (!key) {
                incomes.value = {}
                return
            }
            const source = options.source()
            const item = options.item()
            if (!source || !item) return
            const result = await loadGearAffixIncomes(source, item, options.slotId(), key)
            // 请求期间切换物品 / 松开 Shift：旧结果不得回填
            if (cacheKey.value === key) incomes.value = result ?? {}
        },
        { immediate: true }
    )

    return readonly(incomes)
}
