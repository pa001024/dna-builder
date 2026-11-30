import { describe, expect, it } from "vitest"
import { CharBuild } from "../CharBuild"
import { LeveledBuff, LeveledChar, LeveledMod, LeveledWeapon } from "../leveled"

/**
 * 构造妮弗尔夫人测试构筑：角色 30% + 专武 60% + 天光·燎原 33% 技能范围，再叠加天赋档位。
 * @param rangeTalents 升华天赋·技能范围的档位数值
 * @param extraBuffs 追加 BUFF
 * @param baseName 选中技能名（默认 E「月猎」）
 * @returns 未套上限前的技能范围 = 1 + 1.23 + Σ rangeTalents
 */
function createBuild(rangeTalents: number[], extraBuffs: LeveledBuff[] = [], baseName = "月猎") {
    const talent = (value: number) => new LeveledBuff({ 名称: "升华天赋·技能范围", 描述: "", attr: { 技能范围: value } })
    return new CharBuild({
        char: new LeveledChar("妮弗尔夫人", 80),
        hpPercent: 1,
        resonanceGain: 0,
        skillLevel: 10,
        baseName,
        melee: new LeveledWeapon(10299, 0, 80),
        ranged: new LeveledWeapon(20603, 5, 80),
        charMods: [new LeveledMod(51326, 10)],
        buffs: [...rangeTalents.map(talent), ...extraBuffs],
    })
}

describe("转化类词条读取上限前合计（原技能范围）", () => {
    it("妮弗尔夫人Q：超出上限的合计不被 -180% 重复抵扣", () => {
        const build = createBuild([0.45, 0.45, 0.675, 0.675], [new LeveledBuff("妮弗尔夫人Q")])
        // 未截断合计 4.48；Q 转换/扣除上限内的 1.8（180%），溢出部分保留在面板上
        expect(build.getUncappedAttrValues()["原技能范围"]).toBeCloseTo(4.48, 10)
        // 反复求值不震荡
        expect(build.calculateAttributes().技能范围).toBeCloseTo(2.68, 10)
        expect(build.calculateAttributes().技能范围).toBeCloseTo(2.68, 10)
        const q = build.buffs.find(buff => buff.名称 === "妮弗尔夫人Q")!
        expect(q.getAttrValue("技能范围")).toBeCloseTo(-1.8, 10)
        expect(q.getAttrValue("技能威力")).toBeCloseTo(1.8, 10)
        // 武器面板路径同口径
        expect(build.calculateWeaponAttributes().技能范围).toBeCloseTo(2.68, 10)
    })

    it("妮弗尔夫人Q：上限内的范围仍降至 100%", () => {
        const build = createBuild([0.45], [new LeveledBuff("妮弗尔夫人Q")])
        expect(build.calculateAttributes().技能范围).toBeCloseTo(1, 10)
    })

    it("技能字段含同名子串时不抢占面板标识符（! 强制按属性解析）", () => {
        // 「雾海安魂」含字段「[送葬]状态技能范围转化比例」，裸 `技能范围` 会被该字段覆盖
        const qBuild = createBuild([0.45, 0.45, 0.675, 0.675], [new LeveledBuff("妮弗尔夫人Q")], "雾海安魂")
        expect(qBuild.calculateAttributes().技能范围).toBeCloseTo(2.68, 10)
        const q = qBuild.buffs.find(buff => buff.名称 === "妮弗尔夫人Q")!
        expect(q.getAttrValue("技能威力")).toBeCloseTo(1.8, 10)
        const boundary = new LeveledBuff({
            名称: "升华·范围转化",
            描述: "",
            attr: {
                技能范围: "min(0,1-原技能范围)",
                独立增伤: "0.04858*max(0,原技能范围!-1)",
            },
        })
        const boundaryBuild = createBuild([0.45, 0.45, 0.675, 0.675], [boundary], "雾海安魂")
        expect(boundaryBuild.calculateAttributes().独立增伤).toBeCloseTo(0.04858 * 3.48, 10)
    })

    it("界限反转耳环·技能范围：转化无上限，溢出全额转独立增伤并扣至 100%", () => {
        const boundary = new LeveledBuff({
            名称: "升华·范围转化",
            描述: "技能范围超过 100% 的部分按 4.858% 转化为独立增伤。",
            attr: {
                技能范围: "min(0,1-原技能范围)",
                独立增伤: "0.04858*max(0,原技能范围!-1)",
            },
        })
        const build = createBuild([0.45, 0.45, 0.675, 0.675], [boundary])
        // 未截断合计 4.48：增益与减益同读原技能范围，范围扣至 100%，转化 3.48×4.858%
        expect(build.calculateAttributes().技能范围).toBeCloseTo(1, 10)
        expect(build.calculateAttributes().技能范围).toBeCloseTo(1, 10)
        const attrs = build.calculateAttributes()
        expect(attrs.独立增伤).toBeCloseTo(0.04858 * 3.48, 10)
        // 低溢出（未截断 2.68）同样全额转化，不再受 280% 转化上限约束
        const inside = createBuild([0.45], [boundary])
        const insideAttrs = inside.calculateAttributes()
        expect(insideAttrs.技能范围).toBeCloseTo(1, 10)
        expect(insideAttrs.独立增伤).toBeCloseTo(0.04858 * 1.68, 10)
    })

    it("现有标识符保持面板语义：纯增益 code 仍读上限内的技能速度", () => {
        const speed = new LeveledBuff({
            名称: "速度上限测试",
            描述: "",
            attr: { 技能速度: 2 },
        })
        const build = createBuild([], [speed])
        expect(build.getUncappedAttrValues()["原技能速度"]).toBeCloseTo(3, 10)
        expect(build.calculateAttributes().技能速度).toBeCloseTo(2.8, 10)
    })

    it("四项上限（效益 / 耐久 / 范围 / 技速）统一按面板口径钳制", () => {
        const caps = new LeveledBuff({
            名称: "上限测试",
            描述: "",
            attr: { 技能效益: 3, 技能耐久: 5, 技能范围: 3, 技能速度: 4 },
        })
        const build = createBuild([], [caps])
        const attrs = build.calculateAttributes()
        expect(attrs.技能效益).toBeCloseTo(1.75, 10)
        expect(attrs.技能耐久).toBeCloseTo(4, 10)
        expect(attrs.技能范围).toBeCloseTo(2.8, 10)
        expect(attrs.技能速度).toBeCloseTo(2.8, 10)
    })
})
