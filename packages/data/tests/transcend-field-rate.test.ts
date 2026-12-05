import { describe, expect, it } from "vitest"
import { type CharAttr, CharBuild } from "../CharBuild"
import { LeveledBuff, LeveledChar, LeveledWeapon } from "../leveled"
import { type BuffFieldConditional, LeveledSkill } from "../leveled/LeveledSkill"
import { TRANSCEND_BUFF_MAP } from "../transcendBuffs"
import { createDefaultTranscendBuildSettings, createTranscendBuild } from "../transcendBuild"
import type { TranscendGearItemConfig } from "../transcendGear"

/**
 * 条件「技能倍率加数」（暗金 210101 水雾增压护额）：30% 概率追加一次 12000% 水属性伤害，
 * 按期望 30% × 12000% = 3600% 折算成海月水母攻击字段的加数（36，与字段倍率同单位）。
 */

function rebeccaSettings() {
    const settings = createDefaultTranscendBuildSettings(2101)
    settings.main.baseName = "缠绵之触"
    settings.main.targetFunction = "总伤"
    settings.main.charSkillLevel = [10, 10, 10]
    settings.transcend.enabled = true
    settings.transcend.mainGear = []
    return settings
}

function boostBrowguard(): TranscendGearItemConfig {
    return {
        kind: "unique",
        slotType: 1,
        uniqueId: 110003,
        uniqueAffix: { affixId: 210101, rollLevel: 1, masterworkLevel: 0, ancient: false, finalMasterwork: false },
        affixes: [],
    }
}

describe("210101 水雾增压护额：12000% 追击按期望计入技能倍率加数", () => {
    it("装备收益 = 等级提升 × (1 + 0.3 × 120 / 召唤物伤害原始倍率)", () => {
        const settings = rebeccaSettings()
        const base = createTranscendBuild(settings, "main")!.build
        const baseDamage = base.calculate()

        settings.transcend.mainGear = [{ slotId: 1, item: boostBrowguard() }]
        const geared = createTranscendBuild(settings, "main")!.build
        const gearedDamage = geared.calculate()
        // 同一构筑去掉追击 BUFF：只保留 +10 战技等级带来的提升
        const levelOnly = createTranscendBuild(settings, "main")!.build
        levelOnly.buffs = levelOnly.buffs.filter(buff => buff.名称 !== "升华·海月水母追击")
        const levelOnlyDamage = levelOnly.calculate()

        const raw = geared.selectedSkill!.字段.find(field => field.名称 === "召唤物伤害")!.值 as number
        const expectedExtra = (0.3 * 120) / raw
        // 加数对海月水母伤害的净收益
        expect(gearedDamage / levelOnlyDamage - 1).toBeCloseTo(expectedExtra, 10)
        // 整件装备收益仍高于只有等级提升的旧口径
        expect(gearedDamage).toBeGreaterThan(levelOnlyDamage)
        expect(gearedDamage / baseDamage - 1).toBeCloseTo((levelOnlyDamage / baseDamage) * (1 + expectedExtra) - 1, 10)
    })

    it("只作用于海月水母攻击字段：战技以外的目标函数不受影响", () => {
        const settings = rebeccaSettings()
        settings.main.baseName = "爱神蜜露"
        settings.main.targetFunction = "伤害"
        const base = createTranscendBuild(settings, "main")!.build.calculate()

        settings.transcend.mainGear = [{ slotId: 1, item: boostBrowguard() }]
        const geared = createTranscendBuild(settings, "main")!.build.calculate()
        // 装备只提升 E 技能等级与海月水母追击，Q（爱神蜜露）完全不变
        expect(geared).toBeCloseTo(base, 8)
    })

    it("非丽蓓卡角色：charIds 门控跳过整条专属词条", () => {
        const settings = createDefaultTranscendBuildSettings(2102)
        settings.main.baseName = "庆典开始喽"
        settings.main.targetFunction = "总伤"
        settings.transcend.enabled = true
        settings.transcend.mainGear = []
        const base = createTranscendBuild(settings, "main")!.build
        const baseDamage = base.calculate()

        settings.transcend.mainGear = [{ slotId: 1, item: boostBrowguard() }]
        const geared = createTranscendBuild(settings, "main")!.build
        expect(geared.buffs.some(buff => buff.名称 === "升华·海月水母追击")).toBe(false)
        expect(geared.calculate()).toBeCloseTo(baseDamage, 8)
    })
})

describe("320301 爆破天才战靴：三模式倍率按字段条件计入", () => {
    it("速射 / 贯穿 / 轰炸分别 ×4.193 / ×5.089 / ×6.082（相对等级提升后的基线）", () => {
        const settings = createDefaultTranscendBuildSettings(3203)
        settings.main.baseName = "猫猫头出击！"
        settings.main.targetFunction = "[速射模式]伤害"
        settings.main.charSkillLevel = [10, 10, 10]
        settings.transcend.enabled = true
        settings.transcend.mainGear = []

        settings.transcend.mainGear = [
            {
                slotId: 4,
                item: {
                    kind: "unique",
                    slotType: 4,
                    uniqueId: 140001,
                    uniqueAffix: { affixId: 320301, rollLevel: 1, masterworkLevel: 0, ancient: false, finalMasterwork: false },
                    affixes: [],
                },
            },
        ]
        const geared = createTranscendBuild(settings, "main")!.build
        // 只保留 +10 终结技等级：去掉三条模式倍率 BUFF 后作为对照
        const levelOnly = createTranscendBuild(settings, "main")!.build
        levelOnly.buffs = levelOnly.buffs.filter(buff => !buff.名称.startsWith("升华·猫猫头") || buff.名称 === "升华·猫猫头模式")
        const attrs = geared.calculateWeaponAttributes()
        const levelAttrs = levelOnly.calculateWeaponAttributes()

        const ratioOf = (target: string) =>
            geared.calculateTargetFunction(attrs, target) / levelOnly.calculateTargetFunction(levelAttrs, target)
        expect(ratioOf("[速射模式]伤害")).toBeCloseTo(4.193, 10)
        expect(ratioOf("[贯穿模式]伤害")).toBeCloseTo(5.089, 10)
        expect(ratioOf("[轰炸模式]伤害")).toBeCloseTo(6.082, 10)
        // 模式倍率只命中伤害字段，范围字段不受影响
        expect(ratioOf("[轰炸模式]伤害范围")).toBeCloseTo(1, 10)
    })
})

describe("180102 晦月契约耳环：四召唤兽领域 267% 每跳计入", () => {
    it("领域每 2 秒 4×267% 按持续伤害字段加数计入", () => {
        const settings = createDefaultTranscendBuildSettings(1801)
        settings.main.baseName = "“下午茶开始了！”"
        settings.main.targetFunction = "持续伤害"
        settings.main.charSkillLevel = [10, 10, 10]
        settings.transcend.enabled = true
        settings.transcend.mainGear = []

        settings.transcend.mainGear = [
            {
                slotId: 5,
                item: {
                    kind: "unique",
                    slotType: 5,
                    uniqueId: 150001,
                    uniqueAffix: { affixId: 180102, rollLevel: 1, masterworkLevel: 0, ancient: false, finalMasterwork: false },
                    affixes: [],
                },
            },
        ]
        const geared = createTranscendBuild(settings, "main")!.build
        const levelOnly = createTranscendBuild(settings, "main")!.build
        levelOnly.buffs = levelOnly.buffs.filter(buff => buff.名称 !== "升华·下午茶领域")
        const raw = geared.selectedSkill!.字段.find(field => field.名称 === "持续伤害")!.值 as number
        expect(geared.calculate() / levelOnly.calculate() - 1).toBeCloseTo(10.68 / raw, 10)
    })
})

describe("条件 技能倍率加数 的字段级折算", () => {
    const conditional: BuffFieldConditional[] = [{ tag: ["召唤物"], props: { 技能倍率加数: 36 } }]

    it("命中字段按加算抬高倍率，原始倍率越高相对收益越低", () => {
        const skillData = {
            名称: "测试召唤",
            类型: "召唤",
            字段: [{ 名称: "召唤物伤害", 影响: "技能威力", 值: [10, 20, 30], tag: ["技能", "召唤物"] }],
        }
        // 条件属性要合并进求值上下文，因此必须给 attrs（空对象即「无面板加成」）
        const noPanel = {} as CharAttr
        const low = new LeveledSkill(skillData, 1).getFieldsWithAttr(noPanel, conditional)[0]
        const high = new LeveledSkill(skillData, 3).getFieldsWithAttr(noPanel, conditional)[0]

        expect(low.值).toBeCloseTo(46, 10)
        expect(high.值).toBeCloseTo(66, 10)
        // 相对收益 = 加数 / 原始倍率
        expect(low.值 / 10 - 1).toBeCloseTo(3.6, 10)
        expect(high.值 / 30 - 1).toBeCloseTo(1.2, 10)
    })

    it("未命中 tag 的字段不加成", () => {
        const skillData = {
            名称: "测试技能",
            类型: "伤害",
            字段: [{ 名称: "[常规]伤害", 影响: "技能威力", 值: 10, tag: ["技能"] }],
        }
        const field = new LeveledSkill(skillData, 1).getFieldsWithAttr(undefined, conditional)[0]
        expect(field.值).toBe(10)
    })
})

describe("无影响武器字段的条件倍率改写", () => {
    const skillData = {
        名称: "射击",
        类型: "武器伤害",
        字段: [
            { 名称: "子弹伤害", 值: 0.17, tag: ["远程", "武器", "Shotgun20406"] },
            { 名称: "射击伤害", 值: 0.05, tag: ["远程", "武器", "Shotgun20406"] },
        ],
    }
    const conditional: BuffFieldConditional[] = [
        { 技能: "^子弹伤害$", pattern: /^子弹伤害$/, tag: ["Shotgun20406"], props: { 技能倍率乘数: 1.2 } },
    ]

    it("命中时按 ×(1+技能倍率乘数) 改写字段系数，邻名字段不变", () => {
        const [bullet, shot] = new LeveledSkill(skillData, 1).getFieldsWithAttr(undefined, conditional)
        expect(bullet.值).toBeCloseTo(0.374, 10)
        expect(shot.值).toBeCloseTo(0.05, 10)
    })

    it("tag 不匹配时不改写（其他霰弹枪的同名字段）", () => {
        const other: BuffFieldConditional[] = [
            { 技能: "^子弹伤害$", pattern: /^子弹伤害$/, tag: ["Shotgun20401"], props: { 技能倍率乘数: 1.2 } },
        ]
        const [bullet] = new LeveledSkill(skillData, 1).getFieldsWithAttr(undefined, other)
        expect(bullet.值).toBeCloseTo(0.17, 10)
    })

    it("技能倍率加数按加算叠加", () => {
        const add: BuffFieldConditional[] = [
            { 技能: "^子弹伤害$", pattern: /^子弹伤害$/, tag: ["Shotgun20406"], props: { 技能倍率加数: 0.1 } },
        ]
        const [bullet] = new LeveledSkill(skillData, 1).getFieldsWithAttr(undefined, add)
        expect(bullet.值).toBeCloseTo(0.27, 10)
    })
})

describe("320302 火紊乱追击：加数按最终充盈威力求值", () => {
    /** 卡嘉 + 近战触发溢出：基础触发 0.22 × (1 + 4) = 1.1 → 武器转化 +0.1 */
    function createBuild(triggerBonus: number) {
        const trigger = new LeveledBuff({ 名称: "测试·近战触发", 描述: "", attr: { 近战触发: triggerBonus } })
        const affix = new LeveledBuff(TRANSCEND_BUFF_MAP.get("升华·火紊乱追击")!)
        const build = new CharBuild({
            char: new LeveledChar("卡嘉", 80),
            hpPercent: 1,
            resonanceGain: 0,
            skillLevel: 10,
            baseName: "猫猫头出击！",
            melee: new LeveledWeapon(10199, 0, 80),
            ranged: new LeveledWeapon(20512, 0, 80),
            buffs: [trigger, affix],
        })
        return { build, affix }
    }

    it("700% 加数 = 7 × calculateWeaponAttributes().充盈威力（含武器触发溢出转化）", () => {
        const { build, affix } = createBuild(4)
        const charFullness = build.calculateAttributes(true).充盈威力
        const finalFullness = build.calculateWeaponAttributes().充盈威力
        expect(charFullness).toBeCloseTo(1, 10)
        expect(finalFullness).toBeCloseTo(1.1, 10)
        expect(affix.getAttrValue("技能倍率加数")).toBeCloseTo(7 * finalFullness, 10)
    })

    it("字段倍率按加数 × 技能威力结算", () => {
        const { build } = createBuild(4)
        const attrs = build.calculateWeaponAttributes()
        const conditional = build.getConditionalBuffPropsList()
        const skill = build.selectedSkill!
        const fields = skill.getFieldsWithAttr(attrs, conditional, build.getRangedMulti())
        const field = fields.find(item => item.名称 === "[速射模式]伤害")!
        const raw = skill.字段.find(item => item.名称 === "[速射模式]伤害")!.值
        expect(field.值).toBeCloseTo((raw + 7 * attrs.充盈威力) * attrs.技能威力, 8)
    })

    it("无武器触发溢出时等于角色侧充盈威力", () => {
        const { build, affix } = createBuild(0)
        const charFullness = build.calculateAttributes(true).充盈威力
        const finalFullness = build.calculateWeaponAttributes().充盈威力
        expect(finalFullness).toBeCloseTo(charFullness, 10)
        expect(affix.getAttrValue("技能倍率加数")).toBeCloseTo(7 * charFullness, 10)
    })
})
