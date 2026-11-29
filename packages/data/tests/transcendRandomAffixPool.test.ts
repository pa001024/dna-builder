import { describe, expect, it } from "vitest"
import { affixes } from "../d"
import { getAffixSlotTypes } from "../transcend"

/** 随机词条部位（实测表）数据回归：与淬炼池字段互不推导。 */
describe("随机词条部位（randomSlotTypes）", () => {
    const random = affixes.filter(affix => affix.randomSlotTypes?.length)
    const slotsOf = (id: number) => affixes.find(affix => affix.id === id)?.randomSlotTypes

    it("主控 1001-1061 与协战技能等级 1510-1512 全部登记；其余协战词条不登记", () => {
        expect(random).toHaveLength(64)
        for (let id = 1001; id <= 1061; id += 1) {
            expect(slotsOf(id), `词条 ${id}`).toBeDefined()
            expect(
                slotsOf(id)!.every(slot => slot >= 1 && slot <= 7),
                `词条 ${id}`
            ).toBe(true)
        }
        expect(slotsOf(1510)).toEqual([8])
        expect(slotsOf(1511)).toEqual([9])
        expect(slotsOf(1512)).toEqual([10])
        for (const id of [1501, 1514]) {
            expect(slotsOf(id), `协战词条 ${id}`).toBeUndefined()
        }
    })

    it("部位映射与实测表一致（属性 / 伤害 / 暴击触发 / 技能等级）", () => {
        expect(slotsOf(1001)).toEqual([3, 4, 6, 7])
        expect(slotsOf(1012)).toEqual([4, 6])
        expect(slotsOf(1017)).toEqual([1, 2, 4, 5])
        expect(slotsOf(1030)).toEqual([4, 6, 7])
        expect(slotsOf(1031)).toEqual([7])
        expect(slotsOf(1038)).toEqual([3])
        expect(slotsOf(1039)).toEqual([5])
        expect(slotsOf(1040)).toEqual([6])
        expect(slotsOf(1058)).toEqual([5, 6])
        // 基攻 / 触发与暴击 / 暴伤的部位口径不同（戒指只有暴击暴伤，没有基攻触发）
        expect(slotsOf(1042)).toEqual([2, 3, 4, 5, 6])
        expect(slotsOf(1043)).toEqual([2, 3, 4, 7])
        expect(slotsOf(1046)).toEqual([1, 3, 4, 5, 6])
        expect(slotsOf(1047)).toEqual([1, 3, 4, 7])
        expect(slotsOf(1054)).toEqual([1, 2, 3, 5, 6])
        expect(slotsOf(1055)).toEqual([1, 2, 3, 7])
        // 11.29 实测表：戒指没有技能四件套 / 神智回复，项链没有最大神智
        for (const id of [1013, 1014, 1015, 1016, 1058]) expect(slotsOf(id), `戒指无 ${id}`).not.toContain(7)
        expect(slotsOf(1005), "项链无最大神智").not.toContain(6)
    })

    it("实测表的五处部位缺口：胸甲无普远 / 鞋子无同远 / 头盔无普近 / 手套无同近 / 戒指无技能四件套", () => {
        for (const id of [1046, 1047, 1048, 1049]) expect(slotsOf(id), `胸甲无普远 ${id}`).not.toContain(2)
        for (const id of [1054, 1055, 1056, 1057]) expect(slotsOf(id), `鞋子无同远 ${id}`).not.toContain(4)
        for (const id of [1042, 1043, 1044, 1045]) expect(slotsOf(id), `头盔无普近 ${id}`).not.toContain(1)
        for (const id of [1050, 1051, 1052, 1053]) expect(slotsOf(id), `手套无同近 ${id}`).not.toContain(3)
    })

    it("randomSlotTypes 不改变槽位兼容口径（slotTypes / 淬炼池推导保持原样）", () => {
        // 神智回复：可随机出在 5/6，但淬炼兼容仍按 205 池推导为 3/4/5/6
        expect(slotsOf(1058)).toEqual([5, 6])
        expect(getAffixSlotTypes(1058)).toEqual([3, 4, 5, 6])
        // 移速：可随机出在 4/6，但淬炼兼容仍按 204 池推导
        expect(slotsOf(1012)).toEqual([4, 6])
        expect(getAffixSlotTypes(1012)).toEqual([1, 2, 4, 6, 7])
        // 无池词条仍由显式 slotTypes 提供兼容口径
        expect(getAffixSlotTypes(1030)).toEqual([4, 6, 7])
        expect(getAffixSlotTypes(1031)).toEqual([7])
        // 协战技能等级：无池，slotTypes 与 randomSlotTypes 同表派生
        expect(getAffixSlotTypes(1510)).toEqual([8])
    })
})
