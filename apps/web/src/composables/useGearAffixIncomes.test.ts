import { afterEach, describe, expect, it, vi } from "vitest"
import { effectScope, nextTick, ref } from "vue"
import { createDefaultCharSettings, normalizeCharSettings, type TranscendGearGroup, type TranscendGearItemConfig } from "@/data"
import { getAffixIncomeKey } from "@/utils/transcend-gear/income"
import { IncomeTestWorker, installIncomeTestHarness, uninstallIncomeTestHarness } from "@/utils/transcend-gear/income-test-harness"
import { useGearAffixIncomes } from "./useGearAffixIncomes"

/**
 * U120 / §141：预览卡逐词条收益的取数编排——按住 Shift 才请求、松开清空显示、
 * 同一上下文 + 物品跨实例复用缓存，无上下文不请求。
 */

const KEY = getAffixIncomeKey(0, 1001)

const item: TranscendGearItemConfig = {
    kind: "normal",
    slotType: 1,
    equipBaseScore: 50,
    affixes: [{ affixId: 1001, rollLevel: 50, masterworkLevel: 0, ancient: false, finalMasterwork: false }],
}

function installRuntimeStubs() {
    installIncomeTestHarness("stub")
}

/** 取数上下文：gear 为空组，基准槽位由预览物品回填 */
function sourceOf(key: string, charId?: number) {
    const gear: TranscendGearGroup = []
    return {
        key,
        side: "main" as const,
        gear,
        gainContext: { key, charId: charId ?? 1101, settings: normalizeCharSettings(createDefaultCharSettings()) },
        charId,
    }
}

describe("useGearAffixIncomes", () => {
    afterEach(() => {
        uninstallIncomeTestHarness()
    })

    it("未启用（未按住 Shift / 无上下文）不请求、不显示", async () => {
        installRuntimeStubs()
        const enabled = ref(false)
        const scope = effectScope()
        const incomes = scope.run(() =>
            useGearAffixIncomes({
                source: () => sourceOf("ctx-disabled"),
                item: () => item,
                slotId: () => 1,
                enabled: () => enabled.value,
            })
        )!

        await nextTick()
        expect(incomes.value).toEqual({})
        expect(IncomeTestWorker.posts).toHaveLength(0)
        scope.stop()
    })

    it("按住后取值，松开清空显示；再次按住命中缓存不重复请求", async () => {
        installRuntimeStubs()
        IncomeTestWorker.deltas = { [KEY]: -10 }
        const enabled = ref(false)
        const scope = effectScope()
        const incomes = scope.run(() =>
            useGearAffixIncomes({
                source: () => sourceOf("ctx-toggle"),
                item: () => item,
                slotId: () => 1,
                enabled: () => enabled.value,
            })
        )!

        enabled.value = true
        await vi.waitFor(() => expect(incomes.value[KEY]).toBeCloseTo(10 / 90, 10))
        expect(IncomeTestWorker.posts).toHaveLength(1)

        enabled.value = false
        await nextTick()
        expect(incomes.value).toEqual({})

        enabled.value = true
        await vi.waitFor(() => expect(incomes.value[KEY]).toBeCloseTo(10 / 90, 10))
        expect(IncomeTestWorker.posts).toHaveLength(1)
        scope.stop()
    })

    it("同一上下文 + 物品的另一个实例直接读缓存；换物品才重新请求", async () => {
        installRuntimeStubs()
        IncomeTestWorker.deltas = { [KEY]: -10 }
        const firstScope = effectScope()
        const first = firstScope.run(() =>
            useGearAffixIncomes({
                source: () => sourceOf("ctx-shared"),
                item: () => item,
                slotId: () => 1,
                enabled: () => true,
            })
        )!
        await vi.waitFor(() => expect(first.value[KEY]).toBeCloseTo(10 / 90, 10))
        expect(IncomeTestWorker.posts).toHaveLength(1)

        const secondScope = effectScope()
        const second = secondScope.run(() =>
            useGearAffixIncomes({
                source: () => sourceOf("ctx-shared"),
                item: () => item,
                slotId: () => 1,
                enabled: () => true,
            })
        )!
        await vi.waitFor(() => expect(second.value[KEY]).toBeCloseTo(10 / 90, 10))
        expect(IncomeTestWorker.posts).toHaveLength(1)

        const changed = { ...item, equipBaseScore: 49 }
        const thirdScope = effectScope()
        thirdScope.run(() =>
            useGearAffixIncomes({
                source: () => sourceOf("ctx-shared"),
                item: () => changed,
                slotId: () => 1,
                enabled: () => true,
            })
        )!
        await vi.waitFor(() => expect(IncomeTestWorker.posts).toHaveLength(2))
        firstScope.stop()
        secondScope.stop()
        thirdScope.stop()
    })

    it("请求失败不显示也不缓存；下次按住重试", async () => {
        installRuntimeStubs()
        IncomeTestWorker.deltas = { [KEY]: -10 }
        IncomeTestWorker.error = "build-unavailable"
        const enabled = ref(false)
        const scope = effectScope()
        const incomes = scope.run(() =>
            useGearAffixIncomes({
                source: () => sourceOf("ctx-retry"),
                item: () => item,
                slotId: () => 1,
                enabled: () => enabled.value,
            })
        )!

        enabled.value = true
        await vi.waitFor(() => expect(IncomeTestWorker.posts).toHaveLength(1))
        await nextTick()
        expect(incomes.value).toEqual({})

        enabled.value = false
        await nextTick()
        IncomeTestWorker.error = undefined
        enabled.value = true
        await vi.waitFor(() => expect(incomes.value[KEY]).toBeCloseTo(10 / 90, 10))
        expect(IncomeTestWorker.posts).toHaveLength(2)
        scope.stop()
    })

    it("回退 owner 侧（无启用侧）时不显示收益；空表可复用，再次按住不重复请求", async () => {
        installRuntimeStubs()
        IncomeTestWorker.deltas = { [KEY]: -10 }
        IncomeTestWorker.target = "owner"
        const enabled = ref(true)
        const scope = effectScope()
        const incomes = scope.run(() =>
            useGearAffixIncomes({
                source: () => sourceOf("ctx-owner"),
                item: () => item,
                slotId: () => 1,
                enabled: () => enabled.value,
            })
        )!
        await vi.waitFor(() => expect(IncomeTestWorker.posts).toHaveLength(1))
        await nextTick()
        expect(incomes.value).toEqual({})

        enabled.value = false
        await nextTick()
        enabled.value = true
        await nextTick()
        expect(incomes.value).toEqual({})
        expect(IncomeTestWorker.posts).toHaveLength(1)
        scope.stop()
    })

    it("上下文键变化（启用位翻转）重新取数", async () => {
        installRuntimeStubs()
        IncomeTestWorker.deltas = { [KEY]: -10 }
        const contextKey = ref("ctx-enable-on")
        const scope = effectScope()
        scope.run(() =>
            useGearAffixIncomes({
                source: () => {
                    const source = sourceOf(contextKey.value)
                    return { ...source, gainContext: { ...source.gainContext, key: contextKey.value } }
                },
                item: () => item,
                slotId: () => 1,
                enabled: () => true,
            })
        )!
        await vi.waitFor(() => expect(IncomeTestWorker.posts).toHaveLength(1))

        contextKey.value = "ctx-enable-off"
        await vi.waitFor(() => expect(IncomeTestWorker.posts).toHaveLength(2))
        scope.stop()
    })

    it("切换 owner side 重新取数（side 参与缓存键）", async () => {
        installRuntimeStubs()
        IncomeTestWorker.deltas = { [KEY]: -10 }
        const side = ref<"main" | "assist1">("main")
        const scope = effectScope()
        scope.run(() =>
            useGearAffixIncomes({
                source: () => ({ ...sourceOf("ctx-side"), side: side.value }),
                item: () => item,
                slotId: () => 1,
                enabled: () => true,
            })
        )!
        await vi.waitFor(() => expect(IncomeTestWorker.posts).toHaveLength(1))

        side.value = "assist1"
        await vi.waitFor(() => expect(IncomeTestWorker.posts).toHaveLength(2))
        scope.stop()
    })

    it("source.charId 变化使缓存键失效（换角色重新取数，门控候选不被复用）", async () => {
        installRuntimeStubs()
        IncomeTestWorker.deltas = { [KEY]: -10 }
        const firstScope = effectScope()
        firstScope.run(() =>
            useGearAffixIncomes({
                source: () => sourceOf("ctx-char", 1801),
                item: () => item,
                slotId: () => 1,
                enabled: () => true,
            })
        )!
        await vi.waitFor(() => expect(IncomeTestWorker.posts).toHaveLength(1))

        const secondScope = effectScope()
        secondScope.run(() =>
            useGearAffixIncomes({
                source: () => sourceOf("ctx-char", 1102),
                item: () => item,
                slotId: () => 1,
                enabled: () => true,
            })
        )!
        await vi.waitFor(() => expect(IncomeTestWorker.posts).toHaveLength(2))
        firstScope.stop()
        secondScope.stop()
    })
})
