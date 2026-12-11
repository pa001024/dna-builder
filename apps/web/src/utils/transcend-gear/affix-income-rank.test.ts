import { beforeAll, describe, expect, it } from "vitest"
import {
    affixes,
    createDefaultCharSettings,
    createDefaultTranscendBuildSettings,
    normalizeCharSettings,
    type TranscendBuildSettings,
} from "@/data"
import { type AffixIncomeComputeRequest, computeAffixIncomes } from "./affix-income-core"
import {
    AFFIX_RANK_SIDE_SLOT_TYPES,
    type AffixRankFormSelection,
    getAffixRankForm,
    getAffixRankSlotTypePools,
    getAffixRankValueText,
    planAffixRankRows,
} from "./affix-income-rank"
import { installWasmFetchStub } from "./income-test-harness"

/**
 * 词缀收益排行：池收集 / 行集合 / 勾选形态 + BUFF 载荷真实求值（真实 wasm，fetch 桩喂仓库字节）。
 * 数据口径：槽型 3 基础词缀 101、淬炼池 [201,203,205]；词缀 1001 randomSlotTypes [3,4,6,7]、
 * 1006 与 1007 互斥；全部 Plan 2/3 词缀同时携带太古 / 最终精锻公式。
 */

/** 勾选形态夹具（太古 / 终锻隐含满级精锻） */
const FORMS = {
    base: { masterwork: false, ancient: false, finalMasterwork: false },
    masterwork: { masterwork: true, ancient: false, finalMasterwork: false },
    ancient: { masterwork: true, ancient: true, finalMasterwork: false },
    final: { masterwork: true, ancient: false, finalMasterwork: true },
    all: { masterwork: true, ancient: true, finalMasterwork: true },
} satisfies Record<string, AffixRankFormSelection>

type FormKey = keyof typeof FORMS

function affixOf(id: number) {
    const affix = affixes.find(entry => entry.id === id)
    if (!affix) throw new Error(`affix ${id} missing`)
    return affix
}

function settingsWith(patch: (settings: TranscendBuildSettings) => void = () => {}): TranscendBuildSettings {
    const settings = createDefaultTranscendBuildSettings(1)
    settings.transcend.enabled = true
    patch(settings)
    return settings
}

/** 真实求值的宿主配置：月猎 / 近战 / 目标伤害（与页面工厂同源） */
function realSettings() {
    return normalizeCharSettings({
        ...createDefaultCharSettings(),
        baseName: "月猎",
        charSkillLevel: [10, 10, 10],
        meleeWeapon: 10302,
        traceOffRoots: [1, 2, 3, 4, 5, 6, 7],
        targetFunction: "伤害",
        transcend: { ...createDefaultCharSettings().transcend, enabled: true },
    })
}

/** 单条词缀形态的收益请求 */
function incomeRequest(affixId: number, forms: FormKey[]): AffixIncomeComputeRequest {
    return {
        charId: 1502,
        settings: realSettings(),
        side: "main",
        items: forms.map(key => ({ key, form: getAffixRankForm(affixOf(affixId), FORMS[key]) })),
    }
}

describe("collectAffixRankPool：随机 ∪ 淬炼按 id 去重", () => {
    it("词缀唯一、至少一个池标记为真，且不存在基础 / 专属 / 宝石词缀", () => {
        const rows = planAffixRankRows(settingsWith(), "main")
        expect(rows.length).toBeGreaterThan(0)
        const ids = rows.map(row => row.affix.id)
        expect(new Set(ids).size).toBe(ids.length)
        for (const row of rows) {
            expect(row.pools.random || row.pools.temper).toBe(true)
            expect(row.affix.plan === 2 || row.affix.plan === 3).toBe(true)
        }
    })

    it("淬炼池成员标注 temper；randomSlotTypes 显式部位的词缀标注 random", () => {
        const byId = new Map(planAffixRankRows(settingsWith(), "main").map(row => [row.affix.id, row]))
        expect(byId.get(1001)?.pools.random).toBe(true)
        expect(byId.get(1001)?.pools.temper).toBe(true)
        const assistSettings = settingsWith(settings => {
            settings.assist1.enabled = true
            settings.assist1.charId = 1101
        })
        const assistById = new Map(planAffixRankRows(assistSettings, "assist1").map(row => [row.affix.id, row]))
        expect(assistById.get(1501)?.pools.random).toBe(true)
        expect(assistById.get(1501)?.pools.temper).toBe(true)
    })
})

describe("planAffixRankRows：按构筑位角色门控与槽型过滤", () => {
    it("协战未启用时协战侧空集；启用后主控只含 1-7 槽型词缀，协战只含 8-11 槽型词缀", () => {
        expect(planAffixRankRows(settingsWith(), "assist1")).toHaveLength(0)
        const settings = settingsWith(settings => {
            settings.assist1.enabled = true
            settings.assist1.charId = 1101
        })
        const mainRows = planAffixRankRows(settings, "main")
        const assistRows = planAffixRankRows(settings, "assist1")
        expect(mainRows.length).toBeGreaterThan(0)
        expect(assistRows.length).toBeGreaterThan(0)
        // 协战专属池 211（1506 技能威力）不得混入主控，主控词缀（1013 技能威力）也不得混入协战
        expect(mainRows.some(row => row.affix.id === 1506)).toBe(false)
        expect(assistRows.some(row => row.affix.id === 1506)).toBe(true)
        expect(mainRows.some(row => row.affix.id === 1013)).toBe(true)
        expect(assistRows.some(row => row.affix.id === 1013)).toBe(false)
        for (const row of mainRows) {
            expect(
                row.slotTypePools.some(entry => AFFIX_RANK_SIDE_SLOT_TYPES.main.includes(entry.slotType)),
                `main affix ${row.affix.id}`
            ).toBe(true)
        }
        for (const row of assistRows) {
            expect(
                row.slotTypePools.some(entry => AFFIX_RANK_SIDE_SLOT_TYPES.assist1.includes(entry.slotType)),
                `assist affix ${row.affix.id}`
            ).toBe(true)
        }
        expect(planAffixRankRows(settings, "assist2")).toHaveLength(0)
    })

    it("槽型入池表是纯静态数据，不依赖装备", () => {
        const pools = getAffixRankSlotTypePools(affixOf(1001))
        expect(pools.some(entry => entry.slotType === 3 && entry.pool === "both")).toBe(true)
        expect(pools.every(entry => entry.pool === "random" || entry.pool === "temper" || entry.pool === "both")).toBe(true)
    })
})

describe("AffixRankRow.slotTypes：适用部位", () => {
    it("优先随机槽型；本侧只有淬炼槽型的词缀回退到淬炼槽型", () => {
        const settings = settingsWith(settings => {
            settings.assist1.enabled = true
            settings.assist1.charId = 1101
        })
        const main1013 = planAffixRankRows(settings, "main").find(row => row.affix.id === 1013)
        expect(main1013).toBeTruthy()
        expect(main1013!.slotTypes).toEqual([1, 2, 3, 4, 5])

        const assist1514 = planAffixRankRows(settings, "assist1").find(row => row.affix.id === 1514)
        expect(assist1514).toBeTruthy()
        expect(assist1514!.slotTypes).toEqual([8, 9, 10, 11])
    })
})

describe("getAffixRankForm / getAffixRankValueText：勾选形态", () => {
    it("基础形态精锻 0；勾选精锻 / 太古 / 终锻后满级 10，太古与终锻可叠加", () => {
        const affix = affixOf(1001)
        expect(getAffixRankForm(affix, FORMS.base)).toMatchObject({ masterworkLevel: 0, ancient: false, finalMasterwork: false })
        expect(getAffixRankForm(affix, FORMS.masterwork)).toMatchObject({ masterworkLevel: 10, ancient: false, finalMasterwork: false })
        expect(getAffixRankForm(affix, FORMS.ancient)).toMatchObject({ masterworkLevel: 10, ancient: true, finalMasterwork: false })
        expect(getAffixRankForm(affix, FORMS.final)).toMatchObject({ masterworkLevel: 10, ancient: false, finalMasterwork: true })
        expect(getAffixRankForm(affix, FORMS.all)).toMatchObject({ masterworkLevel: 10, ancient: true, finalMasterwork: true })
    })

    it("数值文本随勾选递增；太古 + 终锻叠加大于单勾选", () => {
        const affix = affixOf(1001)
        /** 取文本里最后一个数值（多属性文本取末项，足够做单调性断言） */
        const textValueOf = (key: FormKey) => {
            const numbers = getAffixRankValueText(affix, FORMS[key]).match(/[-\d.]+/g) ?? []
            return Number.parseFloat(numbers[numbers.length - 1] ?? "")
        }
        const base = textValueOf("base")
        const masterwork = textValueOf("masterwork")
        const ancient = textValueOf("ancient")
        const final = textValueOf("final")
        const all = textValueOf("all")
        expect(base).toBeGreaterThan(0)
        expect(masterwork).toBeGreaterThan(base)
        expect(final).toBeGreaterThan(masterwork)
        expect(ancient).toBeGreaterThan(masterwork)
        expect(all).toBeGreaterThan(Math.max(ancient, final))
    })

    it("技能等级词缀全部勾选 = 太古 + 终锻叠加（1038 为 +8）", () => {
        expect(getAffixRankValueText(affixOf(1038), FORMS.all)).toBe("+8")
    })
})

describe("computeAffixIncomes：BUFF 载荷真实求值（真实 wasm 端到端）", () => {
    beforeAll(() => {
        installWasmFetchStub()
    })
    it("攻击词缀收益为正，勾选形态单调不减且太古 + 终锻叠加最高", async () => {
        const result = await computeAffixIncomes(incomeRequest(1001, ["base", "masterwork", "ancient", "final", "all"]))
        expect(result.error).toBeUndefined()
        expect(result.failures).toEqual([])
        expect(result.incomes!.base).toBeGreaterThan(0)
        expect(result.incomes!.masterwork).toBeGreaterThanOrEqual(result.incomes!.base)
        expect(result.incomes!.ancient).toBeGreaterThanOrEqual(result.incomes!.masterwork)
        expect(result.incomes!.final).toBeGreaterThanOrEqual(result.incomes!.masterwork)
        expect(result.incomes!.all).toBeGreaterThanOrEqual(Math.max(result.incomes!.ancient, result.incomes!.final))
    }, 30000)

    it("防御词缀对伤害目标收益为零（可区分正负）", async () => {
        const result = await computeAffixIncomes(incomeRequest(1002, ["masterwork"]))
        expect(result.error).toBeUndefined()
        expect(result.failures).toEqual([])
        expect(result.incomes!.masterwork).toBe(0)
    }, 30000)

    it("词缀载荷不依赖装备：空装备组即可求值，带装备组仍正常结算", async () => {
        const request = incomeRequest(1001, ["masterwork"])
        const plain = await computeAffixIncomes(request)
        const withGear = await computeAffixIncomes({
            ...request,
            settings: normalizeCharSettings({
                ...request.settings,
                transcend: {
                    ...request.settings.transcend,
                    mainGear: [
                        {
                            slotId: 3,
                            item: {
                                kind: "normal",
                                slotType: 3,
                                affixes: [
                                    {
                                        affixId: 101,
                                        rollLevel: 1,
                                        masterworkLevel: 0,
                                        ancient: false,
                                        finalMasterwork: false,
                                        source: "base",
                                    },
                                ],
                            },
                        },
                    ],
                },
            }),
        })
        expect(plain.error).toBeUndefined()
        expect(withGear.error).toBeUndefined()
        expect(plain.failures).toEqual([])
        expect(withGear.failures).toEqual([])
        expect(plain.incomes!.masterwork).toBeGreaterThan(0)
        expect(withGear.incomes!.masterwork).toBeGreaterThan(0)
    }, 30000)
})
