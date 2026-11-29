import { describe, expect, it } from "vitest"
import { resolveGearEffects } from "../transcend"
import type { TranscendGearEntry } from "../transcendGear"

/** 最小装备词条条目（只带槽位与词条 id） */
function gear(slotId: number, affixId: number): TranscendGearEntry {
    return { slotId, affixId, rollLevel: 1, masterworkLevel: 0, ancient: false, finalMasterwork: false }
}

describe("暗金词条条件勾选（Effect 二次勾选链路）", () => {
    it("320302 700% 追击按技能倍率加数计入，关闭后整条 BUFF 不挂载", () => {
        const options = { charId: 3203, charElement: "火" }
        const on = resolveGearEffects([gear(6, 320302)], "main", options)
        const conditional = on.buffs.filter(item => item.buff.条件勾选)
        expect(conditional).toHaveLength(1)
        expect(conditional[0].buff).toMatchObject({
            名称: "升华·火紊乱追击",
            条件勾选: "目标有火属性紊乱（毁灭灵感 > 300）",
            tag: ["KajiaPaotai"],
            attr: { 技能倍率加数: "7*充盈威力" },
        })
        const off = resolveGearEffects([gear(6, 320302)], "main", {
            ...options,
            effectConfig: { "t:g:320302:0": 0 },
        })
        expect(off.buffs.filter(item => item.buff.条件勾选)).toEqual([])
    })

    it("150201 送葬额外释放按 +60% 技能倍率计入，关闭后整条 BUFF 不挂载", () => {
        const on = resolveGearEffects([gear(6, 150201)], "main", { charId: 1502 })
        const conditional = on.buffs.filter(item => item.buff.条件勾选)
        expect(conditional).toHaveLength(1)
        expect(conditional[0].buff).toMatchObject({
            名称: "升华·妮弗尔送葬",
            条件勾选: "送葬状态（啼鸣交织触发）",
            技能: "月猎|日食",
            attr: { 技能倍率乘数: 0.6 },
        })
        const off = resolveGearEffects([gear(6, 150201)], "main", {
            charId: 1502,
            effectConfig: { "t:g:150201:0": 0 },
        })
        expect(off.buffs.filter(item => item.buff.条件勾选)).toEqual([])
    })

    it("310201 关闭条件勾选同时停用技能替换", () => {
        const on = resolveGearEffects([gear(1, 310201)], "main", { charId: 3102 })
        expect(on.skillReplacements[310201]).toBeDefined()
        const off = resolveGearEffects([gear(1, 310201)], "main", {
            charId: 3102,
            effectConfig: { "t:g:310201:0": 0 },
        })
        expect(off.skillReplacements).toEqual({})
        expect(off.buffs.filter(item => item.buff.条件勾选)).toEqual([])
    })

    it("2008 火属性弱点条件可关闭（元素角色仍按火过滤）", () => {
        const on = resolveGearEffects([gear(7, 2008)], "main", { charElement: "火" })
        expect(on.buffs.filter(item => item.buff.条件勾选)).toHaveLength(1)
        const off = resolveGearEffects([gear(7, 2008)], "main", {
            charElement: "火",
            effectConfig: { "t:g:2008:0": 0 },
        })
        expect(off.buffs.filter(item => item.buff.条件勾选)).toEqual([])
    })

    it("110201 只登记资源机制条件，不影响伤害属性", () => {
        const result = resolveGearEffects([gear(6, 110201)], "main", { charId: 1102 })
        const conditional = result.buffs.filter(item => item.buff.条件勾选)
        expect(conditional).toHaveLength(1)
        expect(conditional[0].buff).toMatchObject({
            名称: "升华·芙罗拉重奏",
            条件勾选: "重奏 > 36 层",
        })
        expect(conditional[0].buff.attr).toBeUndefined()
    })

    it("ignoreEffectToggles 让已关闭项仍可被 EFFECTS 区展示", () => {
        const result = resolveGearEffects([gear(6, 320302)], "main", {
            charId: 3203,
            charElement: "火",
            effectConfig: { "t:g:320302:0": 0 },
            ignoreEffectToggles: true,
        })
        expect(result.buffs.filter(item => item.buff.条件勾选)).toHaveLength(1)
    })
})
