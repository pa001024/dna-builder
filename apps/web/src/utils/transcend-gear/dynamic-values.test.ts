import { describe, expect, it } from "vitest"
import { createDefaultCharSettings, normalizeCharSettings } from "@/data"
import { createCharBuildFromSettings } from "@/data/CharBuildHelper"
import {
    affixHasDynamicBuffs,
    collectGearDynamicValues,
    formatModeledEvaluatedValue,
    type GearDynamicValues,
    gearDynamicValuesKey,
    gearGroupHasDynamicAffixes,
    mergeGearDynamicValues,
} from "./dynamic-values"

/**
 * 装备动态词缀的构筑求值收集：转化耳环（升华·范围转化）随 原技能范围 求值，
 * 收集口径与引擎 `applyBuffAttr` 一致（上限后面板 + 上限前合计，剔除自身贡献），
 * 且不回写构筑内 BUFF 实例（展示收集不污染计算态）。
 */

const FEINA_ID = 1801

/** 界限反转耳环·技能范围（150003 / 2005）+ 权能 MOD（技能范围来源）的主控配置 */
function conversionEarringSettings() {
    return normalizeCharSettings({
        ...createDefaultCharSettings(),
        charLevel: 80,
        transcend: {
            enabled: true,
            talentLevels: [],
            mainGear: [
                {
                    slotId: 5,
                    item: {
                        kind: "unique",
                        slotType: 5,
                        uniqueId: 150003,
                        rarityId: 10,
                        equipBaseScore: 50,
                        affixes: [],
                        uniqueAffix: { affixId: 2005, rollLevel: 1, masterworkLevel: 0, ancient: false, finalMasterwork: false },
                    },
                },
            ],
        },
        charMods: [[31203, 10]],
        meleeWeapon: 10206,
    })
}

describe("affixHasDynamicBuffs / gearGroupHasDynamicAffixes", () => {
    it("转化类词条命中（2005 / 2004 / 2006），静态词条不命中（180101）", () => {
        expect(affixHasDynamicBuffs(2005)).toBe(true)
        expect(affixHasDynamicBuffs(2004)).toBe(true)
        expect(affixHasDynamicBuffs(2006)).toBe(true)
        expect(affixHasDynamicBuffs(180101)).toBe(false)
    })

    it("装备组按已装备物品判定：含转化耳环为 true，空组 / v1 平铺为 false", () => {
        const group = conversionEarringSettings().transcend.mainGear
        expect(gearGroupHasDynamicAffixes(group)).toBe(true)
        expect(gearGroupHasDynamicAffixes([])).toBe(false)
        expect(gearGroupHasDynamicAffixes(undefined)).toBe(false)
        expect(gearGroupHasDynamicAffixes([{ slotId: 5, affixId: 2005, level: 1 }])).toBe(false)
    })
})

describe("collectGearDynamicValues", () => {
    it("转化耳环：技能范围为负、独立增伤为正，与引擎物化值一致", () => {
        const settings = conversionEarringSettings()
        const build = createCharBuildFromSettings(FEINA_ID, settings)
        build.calculateAttributes()
        const table = collectGearDynamicValues(build)
        const key = gearDynamicValuesKey(5, 2005)

        expect(table[key]).toBeDefined()
        expect(table[key].技能范围).toBeLessThan(0)
        expect(table[key].独立增伤).toBeGreaterThan(0)

        const gearBuff = build.buffs.find(buff => buff.source?.kind === "gear")!
        expect(table[key].技能范围).toBeCloseTo(gearBuff.values.技能范围, 8)
        expect(table[key].独立增伤).toBeCloseTo(gearBuff.values.独立增伤, 8)
    })

    it("不回写构筑内 BUFF 实例：收集前后物化值逐键相等", () => {
        const build = createCharBuildFromSettings(FEINA_ID, conversionEarringSettings())
        build.calculateAttributes()
        const gearBuff = build.buffs.find(buff => buff.source?.kind === "gear")!
        const before = JSON.stringify(gearBuff.values)

        collectGearDynamicValues(build)
        collectGearDynamicValues(build)

        expect(JSON.stringify(gearBuff.values)).toBe(before)
    })

    it("空构筑 / 无动态装备返回空表", () => {
        const settings = conversionEarringSettings()
        settings.transcend.mainGear = []
        const build = createCharBuildFromSettings(FEINA_ID, settings)
        expect(collectGearDynamicValues(build)).toEqual({})
        expect(collectGearDynamicValues(null)).toEqual({})
        expect(collectGearDynamicValues(undefined)).toEqual({})
    })
})

describe("mergeGearDynamicValues", () => {
    it("后者覆盖前者（owner 侧在后时优先），不同 key 并存", () => {
        const key = gearDynamicValuesKey(5, 2005)
        const main: GearDynamicValues = { [key]: { 技能范围: -0.3 } }
        const assist: GearDynamicValues = { [key]: { 技能范围: -0.5, 独立增伤: 0.02 }, "9:240102": { 增伤: 0.1 } }

        const ownerFirst = mergeGearDynamicValues(main, assist)
        expect(ownerFirst[key].技能范围).toBe(-0.5)
        expect(ownerFirst[key].独立增伤).toBe(0.02)
        expect(ownerFirst["9:240102"].增伤).toBe(0.1)

        const recipientFirst = mergeGearDynamicValues(assist, main)
        expect(recipientFirst[key].技能范围).toBe(-0.3)
        expect(recipientFirst[key].独立增伤).toBe(0.02)
    })
})

describe("formatModeledEvaluatedValue", () => {
    it("percent ×100 三位小数去尾零、非负带正号；flat 两位小数无百分号", () => {
        expect(formatModeledEvaluatedValue(0.014574)).toBe("+1.457%")
        expect(formatModeledEvaluatedValue(-0.30000000000000004)).toBe("-30%")
        expect(formatModeledEvaluatedValue(0.172)).toBe("+17.2%")
        expect(formatModeledEvaluatedValue(3, "flat")).toBe("+3")
        expect(formatModeledEvaluatedValue(-0.5, "flat")).toBe("-0.5")
    })
})
