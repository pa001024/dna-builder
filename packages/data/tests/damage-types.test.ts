import { describe, expect, it } from "vitest"
import {
    cutToughnessRate,
    DAMAGE_TYPE_IDS,
    DAMAGE_TYPE_PROFILES,
    type DamageTargetLayers,
    type DamageTypeId,
    DMG_TYPE_TO_DAMAGE_TYPE,
    damageTypeFlags,
    getDamageTypeProfile,
    PHYSICAL_DAMAGE_LAYER,
    PHYSICAL_TRIGGER_EFFECTS,
    resolveDamageLayers,
    roundHalfUp,
    shieldCalPriorityOf,
    sortByShieldCalPriority,
} from "../damage-types"

/**
 * DamageType 行为层用例。
 *
 * 数据快照锁死 DamageType.lua 的 15 行关键列；分摊用例锁死
 * OverShield → ES 顺序、±0.5 取整与类型标志，不依赖 CharBuild 内部状态。
 */

const target = (overShield = 0, es = 0, hp = 1000, extra: Partial<DamageTargetLayers> = {}): DamageTargetLayers => ({
    hp,
    es,
    overShield,
    tn: 150,
    ...extra,
})

const profileRow = (type: DamageTypeId) => {
    const profile = DAMAGE_TYPE_PROFILES[type]
    return [
        type,
        profile.hpRate ?? null,
        profile.esRate ?? null,
        profile.ignoreHp ?? false,
        profile.ignoreEnergyShield ?? false,
        profile.ignoreDamageRate ?? false,
        profile.ignoreInvincible ?? false,
        profile.shildCalPriority,
        profile.cutToughnessRate ?? null,
        profile.counterRate ?? null,
        profile.weaknessTypeId ?? null,
    ]
}

describe("DAMAGE_TYPE_PROFILES 与 DamageType.lua 一致", () => {
    it("15 行关键字段快照", () => {
        expect(DAMAGE_TYPE_IDS).toHaveLength(15)
        expect(DAMAGE_TYPE_IDS.map(profileRow)).toEqual([
            ["Dark", null, null, false, false, false, false, 2, null, null, 1],
            ["Default", null, null, false, false, false, false, 2, null, null, 0],
            ["EsDamage", null, null, true, false, false, false, 2, null, null, null],
            ["Fire", null, null, false, false, false, false, 2, null, null, 3],
            ["HpConsume", null, null, false, true, true, true, 2, null, null, null],
            ["Light", null, null, false, false, false, false, 2, null, null, 6],
            ["Psionic", null, null, false, false, false, false, 2, null, 1, null],
            ["SaiqiHpConsume", null, null, false, true, true, true, 2, null, null, null],
            ["Slash", null, 1, false, false, false, false, 1, null, null, null],
            ["Smash", null, null, false, false, false, false, 2, 1, null, null],
            ["Spike", 0.5, null, false, false, false, false, 3, null, null, null],
            ["Thunder", null, null, false, false, false, false, 2, null, null, 4],
            ["TrueDamage", null, null, false, true, true, false, 2, null, null, null],
            ["Water", null, null, false, false, false, false, 2, null, null, 2],
            ["Wind", null, null, false, false, false, false, 2, null, null, 5],
        ])
    })

    it("元素异常 AdditionalBuff 为 101-106 且固定 6 秒", () => {
        expect(DAMAGE_TYPE_PROFILES.Dark.additionalBuff).toEqual({ BuffId: 101, LastTime: 6 })
        expect(DAMAGE_TYPE_PROFILES.Water.additionalBuff).toEqual({ BuffId: 102, LastTime: 6 })
        expect(DAMAGE_TYPE_PROFILES.Fire.additionalBuff).toEqual({ BuffId: 103, LastTime: 6 })
        expect(DAMAGE_TYPE_PROFILES.Thunder.additionalBuff).toEqual({ BuffId: 104, LastTime: 6 })
        expect(DAMAGE_TYPE_PROFILES.Wind.additionalBuff).toEqual({ BuffId: 105, LastTime: 6 })
        expect(DAMAGE_TYPE_PROFILES.Light.additionalBuff).toEqual({ BuffId: 106, LastTime: 6 })
        for (const type of ["Slash", "Smash", "Spike", "Psionic", "Default", "TrueDamage"] as const) {
            expect(DAMAGE_TYPE_PROFILES[type].additionalBuff).toBeUndefined()
        }
    })

    it("未知行键回退 Default，不抛错", () => {
        expect(getDamageTypeProfile("NotAType" as DamageTypeId).id).toBe("Default")
    })
})

describe("resolveDamageLayers 分层顺序与取整", () => {
    it("普通类型先 OverShield 后 ES", () => {
        const result = resolveDamageLayers("Default", 100, target(30, 100))

        expect(result).toMatchObject({
            amount: 100,
            overShieldDamage: 30,
            esDamage: 70,
            hpDamage: 0,
            unabsorbed: 0,
        })
        expect(result.remaining).toEqual({ hp: 1000, es: 30, overShield: 0 })
    })

    it("Slash 全量打盾，盾不足时才溢出到生命", () => {
        expect(resolveDamageLayers("Slash", 100, target(0, 100))).toMatchObject({
            esDamage: 100,
            hpDamage: 0,
        })
        expect(resolveDamageLayers("Slash", 100, target(0, 40))).toMatchObject({
            esDamage: 40,
            hpDamage: 60,
        })
    })

    it("Spike 半穿盾：一半直接生命，一半先打盾", () => {
        expect(resolveDamageLayers("Spike", 100, target(0, 100))).toMatchObject({
            hpDamage: 50,
            esDamage: 50,
        })
        expect(resolveDamageLayers("Spike", 100, target(0, 30))).toMatchObject({
            hpDamage: 70,
            esDamage: 30,
        })
    })

    it("EsDamage 只打盾，盾不足部分丢弃", () => {
        expect(resolveDamageLayers("EsDamage", 100, target(20, 30))).toMatchObject({
            overShieldDamage: 20,
            esDamage: 30,
            hpDamage: 0,
            unabsorbed: 50,
        })
    })

    it("TrueDamage 跳过全部护盾池", () => {
        expect(resolveDamageLayers("TrueDamage", 100, target(30, 100))).toMatchObject({
            overShieldDamage: 0,
            esDamage: 0,
            hpDamage: 100,
        })
    })

    it("无护盾时普通伤害落到生命", () => {
        expect(resolveDamageLayers("Default", 100, target(0, 0))).toMatchObject({
            hpDamage: 100,
            esDamage: 0,
            overShieldDamage: 0,
        })
    })

    it("±0.5 half-up 边界：0.499→0、0.5→1、0.744→1", () => {
        expect(roundHalfUp(0.499)).toBe(0)
        expect(roundHalfUp(0.5)).toBe(1)
        expect(roundHalfUp(0.744)).toBe(1)
        expect(roundHalfUp(10.49)).toBe(10)
        expect(roundHalfUp(10.5)).toBe(11)
        expect(roundHalfUp(-5)).toBe(0)
    })

    it("小数值伤害同样按 half-up 分配", () => {
        expect(resolveDamageLayers("Default", 0.744, target(0, 10))).toMatchObject({ amount: 1, esDamage: 1 })
        expect(resolveDamageLayers("Default", 0.499, target(0, 10))).toMatchObject({ amount: 0, esDamage: 0 })
        expect(resolveDamageLayers("Spike", 0.744, target(0, 10))).toMatchObject({ amount: 1, hpDamage: 1 })
    })

    it("负伤害归零", () => {
        expect(resolveDamageLayers("Default", -10, target(0, 100))).toMatchObject({
            amount: 0,
            hpDamage: 0,
            esDamage: 0,
        })
    })

    it("不修改入参 target", () => {
        const layers = target(30, 100)
        const before = JSON.stringify(layers)
        resolveDamageLayers("Spike", 100, layers)
        expect(JSON.stringify(layers)).toBe(before)
    })
})

describe("类型标志与无敌", () => {
    it("damageTypeFlags 反映表内穿透/增伤标志", () => {
        expect(damageTypeFlags("TrueDamage")).toEqual({
            ignoreHp: false,
            ignoreEnergyShield: true,
            ignoreDamageRate: true,
            ignoreInvincible: false,
        })
        expect(damageTypeFlags("HpConsume")).toEqual({
            ignoreHp: false,
            ignoreEnergyShield: true,
            ignoreDamageRate: true,
            ignoreInvincible: true,
        })
        expect(damageTypeFlags("Slash")).toEqual({
            ignoreHp: false,
            ignoreEnergyShield: false,
            ignoreDamageRate: false,
            ignoreInvincible: false,
        })
    })

    it("IgnoreInvincible 穿透无敌；TrueDamage 无该标志会被拦截", () => {
        expect(resolveDamageLayers("HpConsume", 100, target(100, 100, 1000, { invincible: true }))).toMatchObject({
            blocked: false,
            hpDamage: 100,
            overShieldDamage: 0,
            esDamage: 0,
        })
        expect(resolveDamageLayers("TrueDamage", 100, target(0, 100, 1000, { invincible: true }))).toMatchObject({
            blocked: true,
            hpDamage: 0,
            esDamage: 0,
            overShieldDamage: 0,
        })
    })

    it("结果携带 IgnoreDamageRate 标志供乘区层跳过", () => {
        expect(resolveDamageLayers("TrueDamage", 1, target()).damageRateIgnored).toBe(true)
        expect(resolveDamageLayers("Slash", 1, target()).damageRateIgnored).toBe(false)
    })
})

describe("优先级与削韧接口", () => {
    it("ShildCalPriority：Slash=1 < 常规=2 < Spike=3", () => {
        const input: DamageTypeId[] = ["Spike", "Dark", "Slash"]
        const sorted = sortByShieldCalPriority(input)
        expect(shieldCalPriorityOf("Slash")).toBe(1)
        expect(shieldCalPriorityOf("Dark")).toBe(2)
        expect(shieldCalPriorityOf("Spike")).toBe(3)
        expect(sorted).toEqual(["Slash", "Dark", "Spike"])
        expect(input).toEqual(["Spike", "Dark", "Slash"])
        expect(sorted).not.toBe(input)
    })

    it("CutToughnessRate 是死配置，削韧不走伤害派生", () => {
        expect(cutToughnessRate("Smash")).toBe(1)
        expect(cutToughnessRate("Slash")).toBe(0)
        expect(cutToughnessRate("Default")).toBe(0)
    })
})

describe("物理子类映射区分实证字段与社区触发口径", () => {
    it("表字段推导的主要结算层", () => {
        expect(PHYSICAL_DAMAGE_LAYER).toEqual({
            Slash: { type: "Slash", primaryLayer: "es" },
            Spike: { type: "Spike", primaryLayer: "hp" },
            Smash: { type: "Smash", primaryLayer: "tn" },
        })
    })

    it("社区触发倍率增量：Smash 只翻倍削韧，不是伤害", () => {
        expect(PHYSICAL_TRIGGER_EFFECTS.Slash).toEqual({ condition: "es", damageIncrement: 1, toughnessIncrement: 0 })
        expect(PHYSICAL_TRIGGER_EFFECTS.Spike).toEqual({ condition: "hp", damageIncrement: 0.5, toughnessIncrement: 0 })
        expect(PHYSICAL_TRIGGER_EFFECTS.Smash).toEqual({ condition: "tn", damageIncrement: 0, toughnessIncrement: 1 })
        expect(PHYSICAL_TRIGGER_EFFECTS.Psionic).toEqual({
            condition: "attribute",
            damageIncrement: 1,
            toughnessIncrement: 0,
        })
    })

    it("中文伤害类型到表行键的映射", () => {
        expect(DMG_TYPE_TO_DAMAGE_TYPE).toEqual({
            切割: "Slash",
            贯穿: "Spike",
            震荡: "Smash",
            灾厄: "Psionic",
        })
    })
})
