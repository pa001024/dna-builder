import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import {
    affixes,
    applyEnchant,
    applyFinalMasterwork,
    applyTemper,
    getGearCraftState,
    getMasterworkMax,
    resolveInlayAffixId,
    setGearMasterworkLevel,
    type TranscendGearAffixRoll,
    type TranscendGearItemConfig,
} from "@/data"
import { type AutoCraftEvaluator, type AutoCraftIncomeSource, autoCraftGearItem, createAutoCraftIncomeEvaluator } from "./auto-craft"
import { canAffixBeAncient, getAffixRollRange } from "./generation"
import { getAffixIncomeKey } from "./income"
import { IncomeTestWorker, installIncomeTestHarness, roll, stubGainContext, uninstallIncomeTestHarness } from "./income-test-harness"

/**
 * 一键做装：精锻满级 → 附魔（逐条移除收益最低的合法目标）→ 淬炼 → 最终精锻 → 镶孔宝石的单遍贪心。
 * 收益来源用可注入的假实现：排行按词缀权重 × 太古 / 终锻倍率，逐条移除按显式收益表，
 * 装备求值（宝石组合 / 总收益）按同样的权重算物品分数。
 */

/** 槽型 3 手套：基础 101；1001 / 1042 / 1043 在随机池，1024 仅在淬炼池，1038 为幻词条（附魔拒绝 Plan 3） */
function baseItem(affixesPatch: TranscendGearAffixRoll[] = [roll(1001, { source: "random" })]): TranscendGearItemConfig {
    return {
        kind: "normal",
        slotType: 3,
        rarityId: 5,
        equipBaseScore: 50,
        affixes: [roll(101, { source: "base" }), ...affixesPatch],
    }
}

function affixOf(id: number) {
    const affix = affixes.find(entry => entry.id === id)
    if (!affix) throw new Error(`affix ${id} missing`)
    return affix
}

/** 假物品分数：词缀按去重身份（淬炼 / 其余各算一次，与计算层同口径），太古 ×1.2、终锻 ×1.1；宝石按 id 加权 */
function scoreOf(item: TranscendGearItemConfig, weights: Record<number, number>, gemWeights: Record<number, number>): number {
    const seen = new Set<string>()
    let total = 0
    for (const entry of item.affixes) {
        const weight = weights[entry.affixId] ?? 0
        const dedupeClass = entry.source === "tempering" ? "tempering" : "other"
        const key = `${entry.affixId}:${dedupeClass}`
        if (!weight || seen.has(key)) continue
        seen.add(key)
        total += weight * (entry.ancient ? 1.2 : 1) * (entry.finalMasterwork ? 1.1 : 1)
    }
    for (const socket of item.sockets ?? []) total += gemWeights[socket.gemId] ?? 0
    return total
}

function evaluatorOf(weights: Record<number, number>, gemWeights: Record<number, number> = {}): AutoCraftEvaluator {
    return async (baseline, candidates) =>
        candidates.map(candidate => scoreOf(candidate, weights, gemWeights) - scoreOf(baseline, weights, gemWeights))
}

/** 假词缀排行：基础权重 × 太古 / 终锻倍率；宝石形态按宝石词缀权重 */
function rankOf(weights: Record<number, number>, gemWeights: Record<number, number> = {}): AutoCraftIncomeSource["rankIncomes"] {
    return async forms => {
        const incomes: Record<string, number | null> = {}
        for (const { key, form } of forms) {
            const base = key.startsWith("gem:") ? gemWeights[form.affixId] : weights[form.affixId]
            if (base === undefined) {
                incomes[key] = null
                continue
            }
            incomes[key] = base * (form.ancient ? 1.2 : 1) * (form.finalMasterwork ? 1.1 : 1)
        }
        return incomes
    }
}

/** 测试用一键做装：默认无移除收益表（走排行兜底） */
function autoCraft(
    item: TranscendGearItemConfig,
    weights: Record<number, number>,
    options: {
        gemWeights?: Record<number, number>
        gemRankWeights?: Record<number, number>
        removalIncomes?: Record<string, number | null>
        rankIncomes?: AutoCraftIncomeSource["rankIncomes"]
    } = {}
) {
    return autoCraftGearItem({
        item,
        slotId: 3,
        charId: 0,
        rankIncomes: options.rankIncomes ?? rankOf(weights, options.gemRankWeights),
        evaluate: evaluatorOf(weights, options.gemWeights),
        ...(options.removalIncomes ? { removalIncomes: async () => options.removalIncomes ?? {} } : {}),
    })
}

describe("autoCraftGearItem：完整流程", () => {
    const GEM_ID = 7001103
    const GEM_AFFIX_ID = resolveInlayAffixId(GEM_ID, 3) as number

    it("+10 精锻 → 附魔替换收益最低词条（Plan 3 被拒）→ 淬炼取太古 → 终锻按增量选行 → 补孔镶嵌", async () => {
        const weights = { 1001: 1, 1042: 100, 1024: 50, 1038: 5000 }
        const result = await autoCraft(baseItem(), weights, {
            gemWeights: { [GEM_ID]: 30 },
            gemRankWeights: { [GEM_AFFIX_ID]: 30 },
            removalIncomes: { [getAffixIncomeKey(1, 1001)]: 0.01 },
        })

        expect(result.steps.map(step => step.kind)).toEqual(["masterwork", "enchant", "temper", "final", "socket", "gem", "gem"])
        expect(result.steps.every(step => step.changed)).toBe(true)
        expect(result.changed).toBe(true)
        expect(typeof result.gain).toBe("number")

        const state = getGearCraftState(result.item)
        expect(state.masterworkLevel).toBe(getMasterworkMax())
        expect(result.item.affixes.every(entry => entry.masterworkLevel === getMasterworkMax())).toBe(true)
        // 1001 被替换；1038 是 Plan 3，附魔拒绝，不能出现在结果里
        expect(result.item.affixes.some(entry => entry.affixId === 1001)).toBe(false)
        expect(result.item.affixes.some(entry => entry.affixId === 1038)).toBe(false)

        expect(result.steps[1].targetAffixId).toBe(1001)
        const enchantRoll = state.enchantAffixIndex === undefined ? undefined : result.item.affixes[state.enchantAffixIndex]
        expect(enchantRoll?.affixId).toBe(1042)
        expect(enchantRoll?.source).toBe("enchant")
        expect(enchantRoll?.ancient).toBe(false)
        expect(enchantRoll?.rollLevel).toBe(getAffixRollRange(affixOf(1042), 50).max)

        // 同 id 附魔 / 淬炼双计：淬炼同样取收益最高的 1042（太古）
        const temperRoll = state.temperingAffixIndex === undefined ? undefined : result.item.affixes[state.temperingAffixIndex]
        expect(temperRoll?.affixId).toBe(1042)
        expect(temperRoll?.source).toBe("tempering")
        expect(temperRoll?.ancient).toBe(canAffixBeAncient(affixOf(1042)))

        // 终锻取增量最高的行（太古淬炼行 12 > 附魔行 10）
        expect(result.steps[3].affixId).toBe(1042)
        expect(state.finalMasterworkAffixIndex).toBe(state.temperingAffixIndex)

        // 补满 2 个镶孔并逐孔镶嵌收益最高的宝石
        expect(result.steps[4].socketCount).toBe(2)
        expect(result.item.sockets?.map(socket => socket.gemId)).toEqual([GEM_ID, GEM_ID])
    })

    it("终锻目标可以是附魔行（附魔行增量最高时）", async () => {
        const weights = { 1001: 1, 1042: 100, 1024: 50 }
        const baseRank = rankOf(weights)
        const rankIncomes: AutoCraftIncomeSource["rankIncomes"] = async forms => {
            const incomes = await baseRank(forms)
            // 模拟 1042 不作淬炼候选：让 1024 成为淬炼行，终锻增量由附魔行 1042 胜出
            for (const form of forms) {
                if (form.key.startsWith("temper:1042:")) incomes[form.key] = null
            }
            return incomes
        }
        const result = await autoCraft(baseItem(), weights, { rankIncomes })
        const state = getGearCraftState(result.item)

        expect(state.enchantAffixIndex).toBeDefined()
        expect(result.item.affixes[state.enchantAffixIndex as number]?.affixId).toBe(1042)
        expect(result.item.affixes[state.temperingAffixIndex as number]?.affixId).toBe(1024)
        expect(state.finalMasterworkAffixIndex).toBe(state.enchantAffixIndex)
    })

    it("附魔目标按逐条移除收益取最低，而不是按词缀固有排行", async () => {
        // 固有排行里 1001 高于 1042；移除收益表却表明 1001 最弱。
        // 原词缀也参与候选，但 1043 更强，仍会替换 1001（不降级到 1042）。
        const weights = { 1001: 100, 1042: 1, 1043: 200 }
        const item = baseItem([roll(1001, { source: "random" }), roll(1042, { source: "random" })])
        const result = await autoCraft(item, weights, {
            // 移除收益表：1001 最弱，1042 更强；排行兜底会选 1042
            removalIncomes: {
                [getAffixIncomeKey(1, 1001)]: 0.1,
                [getAffixIncomeKey(2, 1042)]: 1,
            },
        })

        expect(result.steps[1].targetAffixId).toBe(1001)
        expect(result.item.affixes.some(entry => entry.affixId === 1001)).toBe(false)
        expect(result.steps[1].affixId).toBe(1043)
    })

    it("附魔候选包含原词缀：原词缀更强时不降级", async () => {
        // 原词缀（1001）固有收益高于池内其他候选，且当前已是满档非太古：附魔应保留原词缀
        const weights = { 1001: 500, 1042: 100 }
        const item = baseItem([roll(1001, { source: "random", rollLevel: 500 })])
        const result = await autoCraft(item, weights, {
            removalIncomes: { [getAffixIncomeKey(1, 1001)]: 1 },
        })

        expect(result.steps[1].kind).toBe("enchant")
        expect(result.steps[1].changed).toBe(false)
        expect(result.steps[1].reason).toBe("no-improvement")
        expect(result.item.affixes.some(entry => entry.affixId === 1001)).toBe(true)
    })

    it("淬炼不降级：候选叠加收益低于当前行移除损失时保留当前淬炼", async () => {
        // 1002 只在随机池（附魔行）；淬炼候选为 1043（12%），当前淬炼 1024 的实际移除损失 20%
        const weights = { 1002: 0.5, 1024: 0.05, 1043: 0.1 }
        const item: TranscendGearItemConfig = {
            kind: "normal",
            slotType: 3,
            rarityId: 5,
            equipBaseScore: 50,
            affixes: [
                roll(101, { source: "base" }),
                roll(1002, { source: "enchant", rollLevel: 500 }),
                roll(1024, { source: "tempering", rollLevel: 500 }),
            ],
            craft: {
                masterworkLevel: getMasterworkMax(),
                enchantCount: 1,
                temperingCount: 1,
                enchantAffixIndex: 1,
                temperingAffixIndex: 2,
            },
        }
        const result = await autoCraft(item, weights, {
            removalIncomes: {
                [getAffixIncomeKey(1, 1002)]: 0.5,
                [getAffixIncomeKey(2, 1024)]: 0.2,
            },
        })

        expect(result.steps[2].kind).toBe("temper")
        expect(result.steps[2].changed).toBe(false)
        expect(result.steps[2].reason).toBe("no-improvement")
        expect(result.item.affixes.some(entry => entry.affixId === 1024)).toBe(true)
    })

    it("附魔不覆盖当前最终精锻目标行", async () => {
        const weights = { 1001: 1, 1042: 100, 1043: 200 }
        const item = applyFinalMasterwork(
            setGearMasterworkLevel(baseItem([roll(1001, { source: "random" }), roll(1042, { source: "random" })]), getMasterworkMax()),
            1
        )
        const result = await autoCraft(item, weights)

        // 合法目标 [1,2] 中 1 是终锻行，被排除；1001 仍在（由 1043 替换 1042）
        expect(result.steps[1].targetAffixId).toBe(1042)
        expect(result.item.affixes.some(entry => entry.affixId === 1001)).toBe(true)
        expect(result.steps[1].affixId).toBe(1043)
        expect(getGearCraftState(result.item).finalMasterworkAffixIndex).not.toBe(1)
    })

    it("附魔会覆盖太古词条，结果行不带太古", async () => {
        const weights = { 1001: 1, 1042: 100, 1043: 200 }
        const item = baseItem([roll(1001, { source: "random", ancient: true }), roll(1042, { source: "random" })])
        const result = await autoCraft(item, weights)

        expect(result.steps[1].targetAffixId).toBe(1001)
        expect(result.item.affixes.some(entry => entry.affixId === 1001)).toBe(false)
        const state = getGearCraftState(result.item)
        const enchantRoll = state.enchantAffixIndex === undefined ? undefined : result.item.affixes[state.enchantAffixIndex]
        expect(enchantRoll?.affixId).toBe(1043)
        expect(enchantRoll?.ancient).toBe(false)
    })

    it("已是最优形态时不改动物品（附魔无更优候选、淬炼保留当前、终锻保留当前、宝石不降级）", async () => {
        const weights = { 1001: 1, 1042: 100, 1024: 50 }
        const enchanted = applyEnchant(setGearMasterworkLevel(baseItem(), getMasterworkMax()), 1, {
            affixId: 1042,
            rollLevel: getAffixRollRange(affixOf(1042), 50).max,
        })
        // 同 id 的附魔 / 淬炼行在计算层双计：当前最强淬炼词条也是 1042（太古）
        const tempered = applyTemper(enchanted, {
            affixId: 1042,
            rollLevel: Math.max(1, Math.round(affixOf(1042).totalValueLevel || 1)),
            ancient: true,
        })
        const temperIndex = getGearCraftState(tempered).temperingAffixIndex as number
        const item = {
            ...applyFinalMasterwork(tempered, temperIndex),
            socketCount: 2,
            sockets: [
                { socketIndex: 0, gemId: GEM_ID },
                { socketIndex: 1, gemId: GEM_ID },
            ],
        }

        const result = await autoCraft(item, weights, {
            gemWeights: { [GEM_ID]: 30 },
            gemRankWeights: { [GEM_AFFIX_ID]: 30 },
        })

        expect(result.item).toBe(item)
        expect(result.changed).toBe(false)
        expect(result.steps.every(step => !step.changed)).toBe(true)
    })
})

describe("createAutoCraftIncomeEvaluator：收益请求口径", () => {
    it("基准物品放入装备位，候选差分转相对收益，失败候选为 null", async () => {
        installIncomeTestHarness("stub")
        try {
            const item = baseItem()
            const candidates = [baseItem(), baseItem([roll(1042, { source: "random" })])]
            IncomeTestWorker.deltas = { "auto-craft:0": 10, "auto-craft:1": -5 }
            IncomeTestWorker.failures = [{ key: "auto-craft:2", error: "boom" }]
            const evaluate = createAutoCraftIncomeEvaluator({ key: "ctx", side: "main", gear: [], gainContext: stubGainContext() }, 3)

            const gains = await evaluate(item, [...candidates, item])

            expect(gains).toEqual([0.1, -0.05, null])
            const post = IncomeTestWorker.posts[0]
            expect(post.side).toBe("main")
            expect((post.baselineGear.find(entry => entry.slotId === 3) as { item?: unknown } | undefined)?.item).toEqual(
                JSON.parse(JSON.stringify(item))
            )
        } finally {
            uninstallIncomeTestHarness()
        }
    })
})

describe("做装面板：一键做装接线（源码锚点）", () => {
    const panel = readFileSync(
        fileURLToPath(new URL("../../components/transcend-build/TranscendGearCraftPanel.vue", import.meta.url)),
        "utf8"
    )
    const component = readFileSync(
        fileURLToPath(new URL("../../components/transcend-build/TranscendGearAutoCraft.vue", import.meta.url)),
        "utf8"
    )

    it("一键做装独立组件带 data 锚点，面板只透传上下文与 apply", () => {
        expect(panel).toContain('from "./TranscendGearAutoCraft.vue"')
        expect(panel).toContain("<TranscendGearAutoCraft")
        const tag = panel.slice(panel.indexOf("<TranscendGearAutoCraft"), panel.indexOf("/>", panel.indexOf("<TranscendGearAutoCraft")))
        expect(tag).toContain(":item=")
        expect(tag).toContain(":slot-id=")
        expect(tag).toContain(":char-id=")
        expect(tag).toContain(":preserve-unknown=")
        expect(tag).toContain(":affix-income-source=")
        expect(tag).toContain('@apply="apply"')
        // 面板不再携带一键做装算法 / tooltip
        expect(panel).not.toContain("autoCraftGearItem")
        expect(panel).not.toContain("data-auto-craft-plan")
        expect(component).toContain("autoCraftGearItem")
        expect(component).toContain("createAutoCraftIncomeProvider")
        expect(component).toContain("data-auto-craft")
        expect(component).toContain("craft_auto_need_context")
        expect(component).toContain('emit("apply", result.item)')
        expect(component).toContain("data-auto-craft-status")
    })

    it("按钮不使用原生 title，悬停用 FullTooltip 展示算法算出的操作 / 数值 diff / 宝石 / 消耗", () => {
        const buttonTag = component.match(/<button[^>]*data-auto-craft[^>]*>/)?.[0] ?? ""
        expect(buttonTag).not.toContain("title")
        expect(component).toContain('@pointerenter="ensureAutoCraftPlan"')
        const tooltip = component.slice(component.indexOf("<FullTooltip"), component.indexOf("data-auto-craft-status"))
        expect(tooltip).toContain('size="wide"')
        // 词缀行按预览卡规则渲染（含太古 / 终锻 / 淬炼 / 附魔标记槽）
        expect(tooltip).toContain("TranscendGearAffixRow")
        for (const anchor of [
            "data-auto-craft-plan",
            "data-auto-craft-gain",
            "data-auto-craft-operations",
            "data-auto-craft-affix-diff",
            "data-auto-craft-gem-diff",
            "data-auto-craft-costs",
        ]) {
            expect(tooltip, anchor).toContain(anchor)
        }
        for (const key of ["autoCraftOperations", "autoCraftAffixDiff", "autoCraftGemDiff", "autoCraftResult.costs"]) {
            expect(tooltip, key).toContain(key)
        }
    })
})
