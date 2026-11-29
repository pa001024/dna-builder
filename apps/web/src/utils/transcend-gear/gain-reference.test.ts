import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { affixes, getGearCraftState, TRANSCEND_MAX_ITEM_AFFIXES, type TranscendGearAffixRoll, type TranscendGearItemConfig } from "@/data"
import {
    createAdditiveAffixCandidate,
    createAdditiveTemperCandidate,
    getAdditiveAffixIncomeKey,
    getAdditiveTemperIncomeKey,
    requestAdditiveIncomes,
    withGearItem,
} from "./income"
import { IncomeTestWorker, installIncomeTestHarness, stubGainContext, uninstallIncomeTestHarness } from "./income-test-harness"

/**
 * 收益参考（加算方向）：候选构造与差分口径。
 * 候选 = 预览物品 + 随机 / 淬炼词条；收益 = (候选 - 基准) / 基准，与库存物品收益同口径。
 */

function roll(affixId: number, patch: Partial<TranscendGearAffixRoll> = {}): TranscendGearAffixRoll {
    return { affixId, rollLevel: 50, masterworkLevel: 0, ancient: false, finalMasterwork: false, ...patch }
}

/** 槽型 3 手套：基础 101，淬炼池含 1006 / 1024（与数据层测试同口径） */
const baseItem = (): TranscendGearItemConfig => ({
    kind: "normal",
    slotType: 3,
    rarityId: 5,
    equipBaseScore: 50,
    affixes: [roll(101, { source: "base" }), roll(1001, { source: "random" })],
})

function affixOf(id: number) {
    const affix = affixes.find(entry => entry.id === id)
    if (!affix) throw new Error(`affix ${id} missing`)
    return affix
}

describe("createAdditiveAffixCandidate：追加随机词条", () => {
    it("候选 = 原物品 + 一条满档随机词条，精锻 / craft 锚点按 commitGearCraft 重派生", () => {
        const crafted: TranscendGearItemConfig = {
            ...baseItem(),
            craft: { masterworkLevel: 10, temperingCount: 2, enchantCount: 0, temperingAffixIndex: 1, finalMasterworkAffixIndex: 1 },
        }
        const candidate = createAdditiveAffixCandidate(crafted, affixOf(1002), 50)!

        expect(candidate).not.toBe(crafted)
        expect(candidate.affixes).toHaveLength(3)
        const added = candidate.affixes.at(-1)!
        expect(added.affixId).toBe(1002)
        expect(added.source).toBe("random")
        expect(added.masterworkLevel).toBe(10)
        expect(candidate.craft?.temperingAffixIndex).toBe(1)
        expect(candidate.craft?.finalMasterworkAffixIndex).toBe(1)
        // 入参不被修改
        expect(crafted.affixes).toHaveLength(2)
    })

    it("词条数达到单件上限时返回 null", () => {
        const full: TranscendGearItemConfig = {
            ...baseItem(),
            affixes: Array.from({ length: TRANSCEND_MAX_ITEM_AFFIXES }, (_, index) => roll(2000 + index, { source: "random" })),
        }

        expect(createAdditiveAffixCandidate(full, affixOf(1002), 50)).toBeNull()
    })
})

describe("createAdditiveTemperCandidate：淬炼候选", () => {
    it("新增淬炼：候选带淬炼行（满档），次数回填为当前物品次数", () => {
        const item = baseItem()
        const candidate = createAdditiveTemperCandidate(item, affixOf(1006))!

        expect(candidate).not.toBe(item)
        const tempering = candidate.affixes.find(entry => entry.source === "tempering")!
        expect(tempering.affixId).toBe(1006)
        expect(tempering.rollLevel).toBe(Math.max(1, Math.round(affixOf(1006).totalValueLevel || 1)))
        expect(candidate.craft?.temperingCount).toBe(0)
    })

    it("已有淬炼：候选为替换后的物品，次数保持当前值（不累计 +1）", () => {
        const item = baseItem()
        const first = createAdditiveTemperCandidate(item, affixOf(1006))!
        const replaced = createAdditiveTemperCandidate({ ...first, craft: { ...first.craft!, temperingCount: 4 } }, affixOf(1024))!

        const temperingRows = replaced.affixes.filter(entry => entry.source === "tempering")
        expect(temperingRows).toHaveLength(1)
        expect(temperingRows[0].affixId).toBe(1024)
        expect(replaced.craft?.temperingCount).toBe(4)
        expect(getGearCraftState(item).temperingCount).toBe(0)
    })

    it("基础词条 / 池外词条返回 null", () => {
        const item = baseItem()

        expect(createAdditiveTemperCandidate(item, affixOf(101))).toBeNull()
        expect(createAdditiveTemperCandidate(item, affixOf(1002))).toBeNull()
    })
})

describe("requestAdditiveIncomes：加算方向差分", () => {
    afterEach(() => {
        uninstallIncomeTestHarness()
    })

    it("候选伤害高于基准 → 正收益：(候选 - 基准) / 基准，与库存收益同口径", async () => {
        installIncomeTestHarness("stub")
        const item = baseItem()
        const candidateItem = createAdditiveAffixCandidate(item, affixOf(1002), 50)!
        const key = getAdditiveAffixIncomeKey(1002)
        IncomeTestWorker.deltas = { [key]: 10 }
        const baselineGear = withGearItem([], 3, item)

        const result = await requestAdditiveIncomes({
            side: "main",
            baselineGear,
            slotId: 3,
            candidates: [{ key, item: candidateItem }],
            gainContext: stubGainContext(),
        })

        expect(result.failures).toEqual([])
        expect(result.incomes[key]).toBeCloseTo(10 / 100, 10)
        // 纯数据载荷：候选 = 基准组替换槽位，内容为候选物品
        const candidateGear = IncomeTestWorker.posts[0].candidates[0].gear
        expect((candidateGear.find(entry => entry.slotId === 3) as { item?: unknown } | undefined)?.item).toEqual(
            JSON.parse(JSON.stringify(candidateItem))
        )
        expect(IncomeTestWorker.posts[0].baselineGear).toEqual(JSON.parse(JSON.stringify(baselineGear)))
    })

    it("基准失败时明确 reject，不静默返回 0", async () => {
        installIncomeTestHarness("stub")
        IncomeTestWorker.error = "build-unavailable"
        await expect(
            requestAdditiveIncomes({
                side: "main",
                baselineGear: withGearItem([], 3, baseItem()),
                slotId: 3,
                candidates: [{ key: getAdditiveTemperIncomeKey(1006), item: baseItem() }],
                gainContext: stubGainContext(),
            })
        ).rejects.toThrow("build-unavailable")
    })
})

describe("TranscendGearCreate：收益参考接线（源码锚点）", () => {
    const source = readFileSync(fileURLToPath(new URL("../../components/transcend-build/TranscendGearCreate.vue", import.meta.url)), "utf8")

    it("取数用 useGearGainReference，候选按随机词条构造（淬炼收益在淬炼 tab，不混淆）", () => {
        expect(source).toContain("useGearGainReference")
        expect(source).toContain("createAdditiveAffixCandidate")
        expect(source).toContain("getAdditiveAffixIncomeKey")
        expect(source).not.toContain("createAdditiveTemperCandidate")
        expect(source).not.toContain("getAdditiveTemperIncomeKey")
    })

    it("随机卡点击走 addAffix（与 SearchSelect 同路径），详情走 FullTooltip 不用 title", () => {
        expect(source).toContain('@click="addAffix(row.affix.id)"')
        expect(source).toContain("<FullTooltip")
        const block = source.slice(source.indexOf("data-gain-reference>"), source.indexOf("</section>"))
        expect(block).not.toContain(":title")
    })

    it("autofill 网格（14rem 弹性轨道）+ 收益排序 + 无收益词条默认折叠", () => {
        expect(source).toContain("grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-1.5")
        expect(source).toContain("sortGainRows")
        expect(source).toContain("collapsedRandomGainRows")
        expect(source).toContain("data-gain-collapsed-toggle")
        expect(source).toContain("gear_gain_collapsed")
    })

    it("区块 data 锚点齐备", () => {
        for (const anchor of [
            "data-gain-reference",
            "data-gain-reference-random",
            "data-gain-affix-id",
            "data-gain-kind",
            "data-gain-value",
            "data-gain-collapsed",
        ]) {
            expect(source, anchor).toContain(anchor)
        }
    })

    it("做装面板接收收益上下文", () => {
        expect(source).toContain(':affix-income-source="affixIncomeSource"')
    })
})

describe("淬炼 tab：候选收益卡（源码锚点）", () => {
    const componentSource = (name: string) =>
        readFileSync(fileURLToPath(new URL(`../../components/transcend-build/${name}`, import.meta.url)), "utf8")
    const temper = componentSource("craft/TranscendCraftTemperTab.vue")

    it("候选为 autofill 数值 + 收益卡，按收益降序、无收益默认折叠", () => {
        expect(temper).toContain("grid grid-cols-[repeat(auto-fill,minmax(14rem,1fr))] gap-1.5")
        expect(temper).toContain("data-temper-gain-cards")
        expect(temper).toContain("data-temper-gain")
        expect(temper).toContain("sortedActiveGroupAffixes")
        expect(temper).toContain("collapsedTemperAffixes")
        expect(temper).toContain("data-temper-collapsed-toggle")
        expect(temper).toContain("gear_gain_collapsed")
    })

    it("候选收益与 applyTemper 同口径（createAdditiveTemperCandidate），详情走 FullTooltip 不用 title", () => {
        expect(temper).toContain("createAdditiveTemperCandidate")
        expect(temper).toContain("getAdditiveTemperIncomeKey")
        expect(temper).toContain("useGearGainReference")
        expect(temper).toContain("<FullTooltip")
        // 只截候选卡按钮的开标签（候选区在 data-temper-gain-cards 之后），太古勾选等既有 title 不受影响
        const cardsArea = temper.slice(temper.indexOf("data-temper-gain-cards"))
        const buttons = cardsArea.match(/<button[^>]*data-temper-affix-id[^>]*>/g) ?? []
        expect(buttons.length).toBeGreaterThan(0)
        for (const button of buttons) expect(button).not.toContain(":title")
    })

    it("当前已淬炼词缀固定首位、标记当前、不展示收益、不进折叠区、不产出收益候选", () => {
        expect(temper).toContain("isCurrentTemper")
        expect(temper).toContain("data-temper-current")
        expect(temper).toContain("craft_temper_current")
        // 排序： pinning 在收益排序之后（unshift 到首位）
        expect(temper).toContain("sorted.splice(currentIndex, 1)")
        // 收益文本与折叠判定都排除当前词缀
        expect(temper).toMatch(/temperGainCollapsed[\s\S]*?isCurrentTemper\(affix\)\) return false/)
        expect(temper).toMatch(/temperGainText[\s\S]*?isCurrentTemper\(affix\)\) return ""/)
        // 候选构造排除当前词缀（不产生收益请求）
        expect(temper).toMatch(/isSnapshotBlocked\(affix\) \|\| isCurrentTemper\(affix\)\) return \[\]/)
    })

    it("快照原词条保留禁用与说明，面板 / 弹窗透传收益上下文", () => {
        expect(temper).toContain("isSnapshotBlocked")
        expect(temper).toContain("gear_affix_snapshot_reserved")
        const panel = componentSource("TranscendGearCraftPanel.vue")
        expect(panel).toContain(':affix-income-source="props.affixIncomeSource"')
        const dialog = componentSource("TranscendGearCraftDialog.vue")
        expect(dialog).toContain(':affix-income-source="affixIncomeSource"')
    })
})
