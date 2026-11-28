import { describe, expect, it } from "vitest"
import { affixes, resolveGearEffects, TRANSCEND_BUFF_MAP, type TranscendGearItemConfig } from "@/data"
import { getUniqueAffixDetailRows } from "./display"
import { createAffixIncomeCandidates } from "./income"

/**
 * 210101（水雾增压护额）：30% × 12000% 追击按字段级「技能倍率加数」建模，不落面板属性。
 * 收益明细行用 `attrs: ["技能倍率加数"]` 抑制单独求差，展示行走 `getAffixModeledValues` 的预格式化文本。
 */

function boostBrowguard(): TranscendGearItemConfig {
    return {
        kind: "unique",
        slotType: 1,
        uniqueId: 110003,
        uniqueAffix: { affixId: 210101, rollLevel: 1, masterworkLevel: 0, ancient: false, finalMasterwork: false },
        affixes: [],
    }
}

describe("210101 字段级倍率：收益明细行与组件抑制", () => {
    it("手写 BUFF 按技能倍率加数计入（0.3 × 120 = 36）", () => {
        expect(TRANSCEND_BUFF_MAP.get("升华·海月水母追击")?.attr).toEqual({ 技能倍率加数: 36 })
    })

    it("组件候选：技能等级与字段级倍率各自成行，后者按属性键抑制", () => {
        const candidates = createAffixIncomeCandidates(boostBrowguard(), { charId: 2101 })
        expect(candidates.map(candidate => candidate.key)).toEqual([
            "unique:210101",
            "unique-component:210101:attr:0:E技能等级",
            "unique-component:210101:modeled:0:技能倍率加数",
        ])
        expect(candidates[1].suppress).toEqual({ affixId: 210101, attrs: ["E技能等级"] })
        expect(candidates[2].suppress).toEqual({ affixId: 210101, attrs: ["技能倍率加数"] })
    })

    it("明细行：技能等级之后追加「技能倍率加数 30% × 12000% = 36」", () => {
        const affix = affixes.find(item => item.id === 210101)!
        const translate = (key: string, options?: Record<string, unknown>) =>
            key === "db-transcendence.gear.modeled_scope_field" ? `限定 ${options?.value} 字段` : key
        const rows = getUniqueAffixDetailRows(
            affix,
            { affixId: 210101, rollLevel: 1, masterworkLevel: 0, ancient: false, finalMasterwork: false },
            1,
            translate,
            text => text
        )
        expect(rows.map(row => row.key)).toEqual(["attr:0:E技能等级", "modeled:0:技能倍率加数"])
        expect(rows[0]).toMatchObject({ name: "E技能等级", value: "+10" })
        expect(rows[1]).toMatchObject({ name: "技能倍率加数（限定 召唤物伤害 字段）", value: "30% × 12000% = 36" })
    })

    it("resolveGearEffects：抑制技能倍率加数后整条 BUFF 不挂载", () => {
        const entry = { slotId: 1, affixId: 210101, rollLevel: 1, masterworkLevel: 0, ancient: false, finalMasterwork: false }
        const normal = resolveGearEffects([entry], "main", { charId: 2101 })
        expect(normal.buffs.map(buff => buff.buff.名称)).toContain("升华·海月水母追击")

        const suppressed = resolveGearEffects([entry], "main", { charId: 2101, suppress: { affixId: 210101, attrs: ["技能倍率加数"] } })
        expect(suppressed.buffs.map(buff => buff.buff.名称)).not.toContain("升华·海月水母追击")
        // 技能等级词条不受影响
        expect(suppressed.attrs.E技能等级).toBe(10)
    })
})
