import { describe, expect, it } from "vitest"
import { type CharAttr, CharBuild } from "../CharBuild"
import { LeveledBuff, LeveledChar, LeveledMod, LeveledModHelper, LeveledMonster, LeveledWeapon } from "../leveled"

/**
 * 构造动态 BUFF 测试用的属性基线。
 * 转换类 BUFF 只读取自己关心的字段（攻击/生命/属性攻击等），其余字段不参与断言。
 * @param overrides 需要覆盖的属性
 * @returns 角色属性上下文
 */
function createDynamicAttrContext(overrides: Partial<CharAttr> = {}) {
    return { 攻击: 1000, 生命: 1000, 属性攻击: 0, ...overrides } as unknown as CharAttr
}

// 测试LeveledMod类
describe("LeveledMod类测试", () => {
    // 测试1：创建带等级的MOD
    it("成功创建带等级的MOD", () => {
        const 炽灼3级 = new LeveledMod(11001, 3)
        expect(炽灼3级).toBeTruthy()
        expect(炽灼3级.等级).toBe(3)
    })

    // 测试2：创建不带等级的MOD（默认等级为1）
    it("成功创建默认等级的MOD", () => {
        const 炽灼默认级 = new LeveledMod(11001)
        expect(炽灼默认级).toBeTruthy()
        expect(炽灼默认级.等级).toBe(3)
    })

    // 测试3：设置超出上限的等级（应该被限制在等级上限）
    it("MOD等级被正确限制在等级上限", () => {
        const 雷鸣极昼 = new LeveledMod(51334, 20) // 金品质，等级上限10
        expect(雷鸣极昼.等级).toBe(10)
    })

    // 测试4：设置低于下限的等级（应该被限制在0）
    it("MOD等级被正确限制在0", () => {
        const 炽灼 = new LeveledMod(11001, -1)
        expect(炽灼.等级).toBe(0)
    })

    // 测试5：验证属性计算公式
    it("属性计算公式正确", () => {
        const 炽灼3级 = new LeveledMod(11001, 3)
        const 炽灼1级 = new LeveledMod(11001, 1)

        // 白品质，等级上限3，所以属性公式为：满级属性/(3+1)*(等级+1)
        // 3级时应该是：满级属性/4*4 = 满级属性
        // 1级时应该是：满级属性/4*2 = 满级属性/2

        // 白品质，等级上限3，所以属性公式为：满级属性/(3+1)*(等级+1)
        // 满级攻击是0.15，3级时：0.15/4*4 = 0.15
        // 1级时：0.15/4*2 = 0.075
        expect(炽灼3级.攻击).toBe(0.15)
        expect(炽灼1级.攻击).toBe(0.075)
    })

    // 测试7：测试不存在的MOD ID
    it("测试不存在的MOD ID会抛出错误", () => {
        expect(() => {
            new LeveledMod(99999)
        }).toThrow(Error)

        expect(() => {
            new LeveledMod(99999)
        }).toThrow("99999")
    })

    it("普通属性的单元素数组应按等级取数组项", () => {
        const mod0级 = new LeveledMod(41413, 0)
        const mod满级 = new LeveledMod(41413)

        expect(mod0级.技能伤害).toBe(-0.5)
        expect(mod满级.技能伤害).toBe(-0.5)
    })

    it("减伤单元素数组应按等级取数组项", () => {
        const mod0级 = new LeveledMod(56142, 0)
        const mod满级 = new LeveledMod(56142)

        expect(mod0级.减伤).toBe(0.5)
        expect(mod满级.减伤).toBe(0.5)
    })

    it("普通属性的多元素数组应像Buff一样按等级取值", () => {
        const 测试mod0级 = new LeveledMod(
            {
                id: 99001,
                名称: "测试数组属性",
                系列: "测试",
                品质: "金",
                耐受: 10,
                类型: "角色",
                加成: { 技能伤害: [0.1, 0.2, 0.3] },
            },
            0
        )
        const 测试mod1级 = new LeveledMod(
            {
                id: 99001,
                名称: "测试数组属性",
                系列: "测试",
                品质: "金",
                耐受: 10,
                类型: "角色",
                加成: { 技能伤害: [0.1, 0.2, 0.3] },
            },
            1
        )
        const 测试mod满级 = new LeveledMod(
            {
                id: 99001,
                名称: "测试数组属性",
                系列: "测试",
                品质: "金",
                耐受: 10,
                类型: "角色",
                加成: { 技能伤害: [0.1, 0.2, 0.3] },
            },
            10
        )

        expect(测试mod0级.技能伤害).toBe(0.1)
        expect(测试mod1级.技能伤害).toBe(0.2)
        expect(测试mod满级.技能伤害).toBe(0.3)
    })
})
describe("DynamicBuff", () => {
    it("applyDynamicAttr", () => {
        const buff = new LeveledBuff({
            名称: "测试范围转威力",
            描述: "范围超过100%的部分转威力",
            code: "if(技能范围>1)技能威力+=技能范围-1,技能范围=1",
        })
        const char = new LeveledChar("妮弗尔夫人")
        let attrs: CharAttr = {
            // 基础属性
            攻击: 1,
            生命: 1,
            护盾: 1,
            防御: 1,
            神智: 1,
            // 其他属性
            技能威力: 1,
            技能耐久: 1,
            技能效益: 1,
            技能范围: 2,
            昂扬: 1,
            背水: 1,
            增伤: 1,
            武器伤害: 1,
            技能伤害: 1,
            技能追伤: 0,
            独立增伤: 1,
            技能独立增伤: 0,
            属性穿透: 1,
            无视防御: 1,
            技能无视防御: 1,
            技能速度: 1,
            失衡易伤: 1,
            技能倍率加数: 1,
            召唤物属性继承比例: 1,
            召唤物攻击速度: 1,
            召唤物范围: 1,
            召唤物伤害: 1,
            召唤物独立增伤: 0,
            减伤: 1,
            技能倍率赋值: 0,
            技能倍率乘数: 1,
            有效生命: 1,
            充盈威力: 1,
            元素增伤: 0,
            物理增伤: 0,
            属性攻击: 0,
            技能触发: 0,
            魔灵CD: 0,
            魔灵CD缩减: 0,
            神智回复: 0,
        }
        attrs = buff.applyDynamicAttr(char, attrs, [])
        expect(attrs.技能威力).toBe(2)
        expect(attrs.技能范围).toBe(1)
    })

    it("applyDynamicAttr supports enemy context", () => {
        const buff = new LeveledBuff({
            名称: "测试目标怪物动态属性",
            描述: "测试用动态属性",
            code: "技能威力+=enemy.等级/100",
        })
        const char = new LeveledChar("妮弗尔夫人")
        const enemy = new LeveledMonster(130, 200)
        let attrs: CharAttr = {
            攻击: 1,
            生命: 1,
            护盾: 1,
            防御: 1,
            神智: 1,
            技能威力: 1,
            技能耐久: 1,
            技能效益: 1,
            技能范围: 1,
            昂扬: 1,
            背水: 1,
            增伤: 1,
            武器伤害: 1,
            技能伤害: 1,
            技能追伤: 0,
            独立增伤: 1,
            技能独立增伤: 0,
            属性穿透: 1,
            无视防御: 1,
            技能无视防御: 1,
            技能速度: 1,
            失衡易伤: 1,
            技能倍率加数: 1,
            召唤物属性继承比例: 1,
            召唤物攻击速度: 1,
            召唤物范围: 1,
            召唤物伤害: 1,
            召唤物独立增伤: 0,
            减伤: 1,
            技能倍率赋值: 0,
            技能倍率乘数: 1,
            有效生命: 1,
            充盈威力: 1,
            元素增伤: 0,
            物理增伤: 0,
            属性攻击: 0,
            技能触发: 0,
            魔灵CD: 0,
            魔灵CD缩减: 0,
            神智回复: 0,
        }

        attrs = buff.applyDynamicAttr(char, attrs, [], undefined, enemy)

        expect(attrs.技能威力).toBe(3)
    })

    it("applyDynamicAttr 支持读取原始 MOD 属性总和（不受 BUFF 影响）", () => {
        const buff = new LeveledBuff({
            名称: "测试读取原始MOD效果",
            描述: "测试用动态属性",
            code: "技能威力+=meleeMods.暴击+charMods.技能伤害,攻击+=skillMods.触发",
        })
        const char = new LeveledChar("妮弗尔夫人")
        // 构造各槽位原始 MOD 属性总和，模拟 CharBuild.getModAttrs() 的输出
        const modAttrs = {
            charMods: { 技能伤害: 0.2 },
            meleeMods: { 暴击: 1, 暴伤: 1.5, 触发: 0.5 },
            rangedMods: { 攻击: 0.75 },
            skillMods: { 触发: 0.3 },
        }
        let attrs: CharAttr = {
            攻击: 1,
            生命: 1,
            护盾: 1,
            防御: 1,
            神智: 1,
            技能威力: 1,
            技能耐久: 1,
            技能效益: 1,
            技能范围: 1,
            昂扬: 1,
            背水: 1,
            增伤: 1,
            武器伤害: 1,
            技能伤害: 1,
            技能追伤: 0,
            独立增伤: 1,
            技能独立增伤: 0,
            属性穿透: 1,
            无视防御: 1,
            技能无视防御: 1,
            技能速度: 1,
            失衡易伤: 1,
            技能倍率加数: 1,
            召唤物属性继承比例: 1,
            召唤物攻击速度: 1,
            召唤物范围: 1,
            召唤物伤害: 1,
            召唤物独立增伤: 0,
            减伤: 1,
            技能倍率赋值: 0,
            技能倍率乘数: 1,
            有效生命: 1,
            充盈威力: 1,
            元素增伤: 0,
            物理增伤: 0,
            属性攻击: 0,
            技能触发: 0,
            魔灵CD: 0,
            魔灵CD缩减: 0,
            神智回复: 0,
        }

        attrs = buff.applyDynamicAttr(char, attrs, [], undefined, undefined, modAttrs)

        // meleeMods.暴击(1) + charMods.技能伤害(0.2) 加到技能威力，skillMods.触发(0.3) 加到攻击
        expect(attrs.技能威力).toBe(2.2)
        expect(attrs.攻击).toBe(1.3)
    })

    it("法露茜Q 只把角色基础攻击与角色槽MOD攻击加成转化为生命", () => {
        const buff = new LeveledBuff("法露茜Q")
        const char = new LeveledChar("法露茜")
        // 角色槽MOD提供 100% 攻击加成：可转换攻击 = 基础攻击 200.84 × 2 = 401.68
        const modAttrs = { charMods: { 攻击: 1 }, meleeMods: {}, rangedMods: {}, skillMods: {} }
        const attrs = buff.applyDynamicAttr(char, createDynamicAttrContext({ 攻击: 1000, 生命: 1000 }), [], undefined, undefined, modAttrs)

        // floor(401.68 / 100) = 4 → 生命 +4000，攻击 -400（不足 100 的部分保留为攻击）
        expect(attrs.生命).toBe(5000)
        expect(attrs.攻击).toBe(600)
    })

    it("法露茜Q 的可转换攻击带属性攻击乘区", () => {
        const buff = new LeveledBuff("法露茜Q")
        const char = new LeveledChar("法露茜")
        const modAttrs = { charMods: { 攻击: 1 }, meleeMods: {}, rangedMods: {}, skillMods: {} }
        // 属性攻击 +100%：可转换攻击 = 200.84 × 2 × 2 = 803.36
        const attrs = buff.applyDynamicAttr(
            char,
            createDynamicAttrContext({ 攻击: 1000, 生命: 1000, 属性攻击: 1 }),
            [],
            undefined,
            undefined,
            modAttrs
        )

        // floor(803.36 / 100) = 8 → 生命 +8000，攻击 -800
        expect(attrs.生命).toBe(9000)
        expect(attrs.攻击).toBe(200)
    })

    it("法露茜Q 的转换不作用于和鸣增益与各类BUFF提供的攻击", () => {
        const buff = new LeveledBuff("法露茜Q")
        const char = new LeveledChar("法露茜")
        const modAttrs = { charMods: { 攻击: 1 }, meleeMods: {}, rangedMods: {}, skillMods: {} }
        const lowAttack = buff.applyDynamicAttr(char, createDynamicAttrContext({ 攻击: 1000 }), [], undefined, undefined, modAttrs)
        // 和鸣增益/BUFF 层把攻击抬到 5000，可转换攻击仍只取 基础攻击 × (1 + MOD加成)
        const highAttack = buff.applyDynamicAttr(char, createDynamicAttrContext({ 攻击: 5000 }), [], undefined, undefined, modAttrs)

        expect(highAttack.生命).toBe(lowAttack.生命)
        expect(highAttack.攻击 - lowAttack.攻击).toBe(4000)
    })

    it("法露茜Q 在角色槽MOD无攻击加成时只折算角色基础攻击", () => {
        const buff = new LeveledBuff("法露茜Q")
        const char = new LeveledChar("法露茜")
        // 角色槽MOD只有技能伤害：可转换攻击 = 基础攻击 200.84 → floor(200.84 / 100) = 2
        const modAttrs = { charMods: { 技能伤害: 0.2 }, meleeMods: {}, rangedMods: {}, skillMods: {} }
        const attrs = buff.applyDynamicAttr(char, createDynamicAttrContext({ 攻击: 1000, 生命: 1000 }), [], undefined, undefined, modAttrs)

        expect(attrs.生命).toBe(3000)
        expect(attrs.攻击).toBe(800)
    })
})
// 测试LeveledBuff类
describe("LeveledBuff类测试", () => {
    // 测试1：创建带等级的Buff
    it("成功创建带等级的Buff", () => {
        const 助战50攻2级 = new LeveledBuff("助战50攻", 2)
        expect(助战50攻2级).toBeTruthy()
        expect(助战50攻2级.等级).toBe(2)
    })

    // 测试2：创建不带等级的Buff（默认使用dx）
    it("成功创建默认等级的Buff", () => {
        const 助战50攻默认级 = new LeveledBuff("助战50攻")
        expect(助战50攻默认级).toBeTruthy()
        expect(助战50攻默认级.等级).toBe(1)
    })

    // 测试3：验证Buff属性计算公式
    it("Buff属性计算公式正确", () => {
        const 助战50攻1级 = new LeveledBuff("助战50攻", 1)
        const 助战50攻2级 = new LeveledBuff("助战50攻", 2)

        // 假设该Buff的参数为：a=1, b=1, lx=1, dx=1, mx=2
        // 攻击属性（实际是百分比）：
        // 1级时：0.5/1*(1+1/1*(1-1)) = 0.5*1 = 0.5
        // 2级时：0.5/1*(1+1/1*(2-1)) = 0.5*(1+1) = 1.0

        expect(助战50攻1级.getAttrValue("攻击")).toBe(0.5)
        expect(助战50攻2级.getAttrValue("攻击")).toBe(1.0)
    })

    it("Buff克隆后应保留动态倍率", () => {
        const 助战50攻2级 = new LeveledBuff("助战50攻", 2)
        const cloned = 助战50攻2级.clone()

        expect(cloned.ratio).toBeCloseTo(助战50攻2级.ratio, 10)
        expect(cloned.getAttrValue("攻击")).toBeCloseTo(助战50攻2级.getAttrValue("攻击")!, 10)
    })

    // 测试4：设置超出上限的等级（应该被限制在mx）
    it("Buff等级被正确限制在mx", () => {
        const 助战50攻 = new LeveledBuff("助战50攻", 3) // mx=2
        expect(助战50攻.等级).toBe(2)
    })

    // 测试5：获取完整属性
    it("获取Buff完整属性包含等级和攻击信息", () => {
        const 助战50攻2级 = new LeveledBuff("助战50攻", 2)
        const fullProps = 助战50攻2级.getProperties()
        expect(fullProps.攻击).toBeDefined()
    })

    it("倾力仅提高依附的近战MOD，不影响同律近战", () => {
        const createBuild = (meleeMods: LeveledMod[]) =>
            new CharBuild({
                char: new LeveledChar("贝蕾妮卡"),
                skillLevel: 10,
                hpPercent: 0.5,
                resonanceGain: 2,
                charMods: [],
                meleeMods,
                buffs: [],
                melee: new LeveledWeapon(10302),
                ranged: new LeveledWeapon(20601),
                baseName: "普通攻击",
                enemyId: 130,
                enemyLevel: 80,
                enemyResistance: 0.5,
                targetFunction: "伤害",
            })
        const baseline = createBuild([])
        const with倾力 = createBuild([new LeveledMod(32301)])

        expect(with倾力.meleeMods[0]?.暴击).toBeCloseTo(0.8, 10)
        expect(with倾力.calculateWeaponAttributes(with倾力.meleeWeapon).weapon?.暴击).toBeGreaterThan(
            baseline.calculateWeaponAttributes(baseline.meleeWeapon).weapon?.暴击 || 0
        )
        expect(with倾力.calculateWeaponAttributes(with倾力.skillWeapon).weapon?.暴击).toBe(
            baseline.calculateWeaponAttributes(baseline.skillWeapon).weapon?.暴击
        )
    })

    it("乘算BUFF的minusAttr应返回逆向倍率", () => {
        const buff = new LeveledBuff("煜明2溯")
        const minusAttr = buff.minusAttr

        expect(minusAttr.getAttrValue("技能倍率乘数")).toBeCloseTo(
            -(buff.getAttrValue("技能倍率乘数")! / (1 + buff.getAttrValue("技能倍率乘数")!)),
            10
        )
    })

    it("覆盖率应缩放BUFF数值并随等级变化保持一致", () => {
        const buff = new LeveledBuff("助战50攻", 1)
        buff.coverage = 0.5

        expect(buff.getAttrValue("攻击")).toBeCloseTo(0.5 * 0.5, 10)

        buff.等级 = 2
        expect(buff.getAttrValue("攻击")).toBeCloseTo(1.0 * 0.5, 10)
    })

    it("覆盖率设置回100%后数值应恢复原值", () => {
        const buff = new LeveledBuff("助战50攻", 1)
        buff.coverage = 0.5
        buff.coverage = 1

        expect(buff.getAttrValue("攻击")).toBeCloseTo(0.5, 10)
    })

    it("clone应保留覆盖率", () => {
        const buff = new LeveledBuff("助战50攻", 1)
        buff.coverage = 0.5
        const cloned = buff.clone()

        expect(cloned.coverage).toBe(0.5)
        expect(cloned.getAttrValue("攻击")).toBeCloseTo(0.25, 10)
    })

    it("特效数据中以 @ 前缀声明的属性物化时剥离前缀", () => {
        // 反转（43342）的效果：@ 前缀表示该属性归属 BUFF 层，BUFF 实例上按真实属性名存放
        const buff = new LeveledBuff({ 名称: "反转", 描述: "测试", attr: { "@近战增伤": 0.6 } })

        expect(buff.getAttrValue("近战增伤")).toBeCloseTo(0.6, 10)
        expect(buff.getAttrValue("@近战增伤")).toBeUndefined()
        expect(buff.getProperties()).toEqual({ 近战增伤: 0.6 })
        // 供 MOD 层路由判断：该属性来自 @ 前缀键
        expect(buff.isBuffLayerProperty("近战增伤")).toBe(true)
        expect(buff.isBuffLayerProperty("攻击")).toBe(false)
    })

    // 测试6：测试不存在的Buff名称
    it("测试不存在的Buff名称会抛出错误", () => {
        expect(() => {
            new LeveledBuff("不存在的Buff")
        }).toThrow(Error)

        expect(() => {
            new LeveledBuff("不存在的Buff")
        }).toThrow("不存在的Buff")
    })
})

describe("LeveledMod乘算反向属性测试", () => {
    it("独立增伤的minusAttr应返回逆向倍率", () => {
        // 合成数据：乘算池属性的反向值走乘法逆元，而非直接取反（旧 31526 的独立增伤已移入描述文本）
        const mod = new LeveledMod(
            {
                id: 99002,
                名称: "测试独立增伤",
                系列: "测试",
                品质: "金",
                耐受: 10,
                类型: "角色",
                加成: { 独立增伤: -0.15 },
            },
            10
        )
        const minusAttr = mod.minusAttr

        expect(minusAttr.独立增伤).toBeCloseTo(-(mod.独立增伤 / (1 + mod.独立增伤)), 10)
    })
})

describe("LeveledMonster", () => {
    it("生命倍率应同时作用于生命和护盾", () => {
        const normal = new LeveledMonster(115, 10)
        const multiplied = new LeveledMonster(115, 10, false, 8)

        expect(multiplied.hp).toBe(normal.hp * 8)
        expect(multiplied.es).toBe((normal.es || 0) * 8)
        expect(multiplied.currentHP).toBe(multiplied.hp)
        expect(multiplied.currentShield).toBe(multiplied.es)
        expect(multiplied.getHPByLevel(10)).toBe(normal.getHPByLevel(10) * 8)
    })
})

// LeveledChar 测试套件
describe("LeveledChar", () => {
    it("应该能够创建角色实例", () => {
        const char = new LeveledChar("黎瑟")
        expect(char).toBeDefined()
        expect(char.名称).toBe("黎瑟")
        expect(char.属性).toBe("雷")
    })

    it("应该能够设置和获取角色等级", () => {
        const char = new LeveledChar("黎瑟")
        expect(char.等级).toBe(80)

        char.等级 = 50
        expect(char.等级).toBe(50)
    })

    it("等级1时的属性计算正确", () => {
        const char = new LeveledChar("黎瑟", 1)
        expect(char.等级).toBe(1)

        expect(char.基础攻击).toBe(22)

        expect(char.基础生命).toBe(94)

        expect(char.基础护盾).toBe(94)

        expect(char.基础防御).toBe(276)
    })

    it("等级80时的属性计算正确（使用原始值）", () => {
        const char = new LeveledChar("黎瑟", 80)
        expect(char.等级).toBe(80)

        // 80级时应该使用原始值
        expect(char.基础攻击).toBe(276.15)
        expect(char.基础生命).toBe(1180)
        expect(char.基础护盾).toBe(1180)
        expect(char.基础防御).toBe(276)
    })

    it("等级50时的属性计算正确", () => {
        const char = new LeveledChar("黎瑟", 50)
        expect(char.等级).toBe(50)

        expect(char.基础攻击).toBe(146.12)

        expect(char.基础生命).toBe(624)

        expect(char.基础护盾).toBe(624)

        expect(char.基础防御).toBe(276)
    })

    it("等级超出范围时应该被限制", () => {
        const char = new LeveledChar("黎瑟", 100)
        expect(char.等级).toBe(80)

        char.等级 = 0
        expect(char.等级).toBe(1)
    })

    it("创建不存在的角色时应该抛出错误", () => {
        expect(() => {
            new LeveledChar("不存在的角色")
        }).toThrow('角色 "不存在的角色" 未在静态表中找到')
    })

    it("等级未设置时应该保持原始80级属性", () => {
        const char = new LeveledChar("黎瑟")
        expect(char.等级).toBe(80)

        // 未设置等级时应该使用原始80级值
        expect(char.基础攻击).toBe(276.15)
        expect(char.基础生命).toBe(1180)
        expect(char.基础护盾).toBe(1180)
        expect(char.基础防御).toBe(276)
    })
})

// 测试LeveledWeapon类
describe("LeveledWeapon类测试", () => {
    // 测试1：创建近战武器
    it("成功创建带等级的近战武器", () => {
        // 使用铸铁者的名称
        const 铸铁者5级 = new LeveledWeapon(10302, 3, 5)
        expect(铸铁者5级).toBeTruthy()
        expect(铸铁者5级.名称).toBe("铸铁者")
        expect(铸铁者5级.类型).toBe("近战")
        expect(铸铁者5级.类别).toBe("重剑")
        expect(铸铁者5级.精炼).toBe(3)
        expect(铸铁者5级.等级).toBe(5)
    })

    // 测试2：创建远程武器
    it("成功创建带等级的远程武器", () => {
        // 使用烈焰孤沙的名称
        const 烈焰孤沙7级 = new LeveledWeapon(20604, 4, 7)
        expect(烈焰孤沙7级).toBeTruthy()
        expect(烈焰孤沙7级.名称).toBe("裂魂")
        expect(烈焰孤沙7级.类型).toBe("远程")
        expect(烈焰孤沙7级.类别).toBe("弓")
        expect(烈焰孤沙7级.精炼).toBe(4)
        expect(烈焰孤沙7级.等级).toBe(7)
    })

    // 测试3：创建默认等级的武器（默认等级为80，默认精炼为5）
    it("成功创建默认等级的武器", () => {
        const 铸铁者默认级 = new LeveledWeapon(10302)
        expect(铸铁者默认级).toBeTruthy()
        expect(铸铁者默认级.精炼).toBe(5)
        expect(铸铁者默认级.等级).toBe(80)
    })

    // 测试3：设置超过上限的精炼等级（应该被限制在5）
    it("武器精炼等级被正确限制在精炼等级上限5", () => {
        const 铸铁者 = new LeveledWeapon(10302, 15, 80)
        expect(铸铁者.精炼).toBe(5)
    })

    // 测试5：设置低于下限的精炼等级（应该被限制在0）
    it("武器精炼等级被正确限制在0", () => {
        const 铸铁者 = new LeveledWeapon(10302, -1)
        expect(铸铁者.精炼).toBe(0)
    })

    // 测试6：设置超出上限的等级（应该被限制在80）
    it("武器等级被正确限制在等级上限80", () => {
        const 铸铁者 = new LeveledWeapon(10302, 5, 90)
        expect(铸铁者.等级).toBe(80)
    })

    // 测试7：设置低于下限的等级（应该被限制在1）
    it("武器等级被正确限制在1", () => {
        const 铸铁者 = new LeveledWeapon(10302, 5, 0)
        expect(铸铁者.等级).toBe(1)
    })

    // 测试8：验证基础攻击受等级影响
    it("武器基础攻击受等级影响", () => {
        const 铸铁者1级 = new LeveledWeapon(10302, 0, 1)
        const 铸铁者80级 = new LeveledWeapon(10302, 0, 80)

        // 1级时基础攻击 = 原始值 * 0.079666848
        // 80级时基础攻击 = 原始值 * 1
        expect(铸铁者1级.基础攻击).toBeCloseTo(225.94 * 0.079666848, 2)
        expect(铸铁者80级.基础攻击).toBe(225.94)
    })

    // 测试9：验证精炼等级影响其他属性
    it("武器精炼等级影响其他属性", () => {
        const 铸铁者精炼0级 = new LeveledWeapon(10302, 0)
        const 铸铁者精炼5级 = new LeveledWeapon(10302, 5)

        // 精炼0级时，暴击属性应该是原始值/2
        // 精炼5级时，暴击属性应该是原始值
        expect(铸铁者精炼0级.暴击).toBeCloseTo(1 / 2, 2)
        expect(铸铁者精炼5级.暴击).toBe(1)
    })

    // 测试10：验证精炼等级不影响基础暴击属性
    it("武器精炼等级不影响基础暴击属性", () => {
        const 铸铁者精炼0级 = new LeveledWeapon(10302, 0)
        const 铸铁者精炼5级 = new LeveledWeapon(10302, 5)

        // 基础暴击属性应该始终保持原始值0.2，不受精炼等级影响
        expect(铸铁者精炼0级.基础暴击).toBe(0.2)
        expect(铸铁者精炼5级.基础暴击).toBe(0.2)
    })

    // 测试10.1：带熔炉的武器加成不应随精炼等级缩放
    it("带熔炉的武器加成不应随精炼等级变化", () => {
        const 无止无休精炼0级 = new LeveledWeapon(10299, 0)
        const 无止无休精炼5级 = new LeveledWeapon(10299, 5)

        expect(无止无休精炼0级.技能威力).toBeCloseTo(0.45, 10)
        expect(无止无休精炼0级.攻击).toBeCloseTo(0.9, 10)
        expect(无止无休精炼0级.技能范围).toBeCloseTo(0.9, 10)
        expect(无止无休精炼0级.昂扬).toBeCloseTo(0.35, 10)

        expect(无止无休精炼5级.技能威力).toBeCloseTo(0.45, 10)
        expect(无止无休精炼5级.攻击).toBeCloseTo(0.9, 10)
        expect(无止无休精炼5级.技能范围).toBeCloseTo(0.9, 10)
        expect(无止无休精炼5级.昂扬).toBeCloseTo(0.35, 10)
    })

    // 测试10：获取完整属性
    it("获取武器完整属性包含等级和攻击信息", () => {
        const 铸铁者5级 = new LeveledWeapon(10302, 5)
        const fullProps = 铸铁者5级.getProperties()
        expect(fullProps.暴击).toBe(1)
    })

    // 测试10.1：同名基础属性与效果属性应在简单属性中累加
    it("getSimpleProperties会累加武器基础属性与效果属性的同名项", () => {
        const 希冀的丰稔 = new LeveledWeapon("希冀的丰稔")
        const simpleProps = 希冀的丰稔.getSimpleProperties()

        expect(simpleProps.背水).toBeCloseTo(0.26, 10)
        expect(simpleProps.攻速).toBeCloseTo(0.3, 10)
    })

    it("近战武器的基础攻速默认应为1", () => {
        const 铸铁者 = new LeveledWeapon(10302)

        expect(铸铁者.射速 ?? 1).toBe(1)
    })

    it("BUFF的近战攻速应进入武器属性汇总", () => {
        const 暴虐 = new LeveledBuff({
            名称: "暴虐",
            描述: "击败敌人后，获得1层攻击速度提高30.0%，持续10.0秒，最多叠加2层。",
            attr: { 近战攻速: 0.3 },
        })
        const weapon = new LeveledWeapon(10302)
        weapon.buff = 暴虐
        weapon.updateProperties()

        expect(weapon.getSimpleProperties().近战攻速).toBeCloseTo(0.3, 10)
    })

    it("MOD effect的近战攻速应归一化为MOD自身属性", () => {
        const 暴虐mod = new LeveledMod(42311)
        expect(暴虐mod.攻速).toBeCloseTo(0.6, 10)
        expect(暴虐mod.近战攻速).toBeUndefined()
    })

    it("MOD特效中以 @ 前缀声明的属性穿透到BUFF层而非MOD层", () => {
        // 反转（43342，远程槽）：效果为近战武器伤害提高 60%，需跨槽位作用于近战，因此以 @近战增伤 声明
        const 反转满级 = LeveledModHelper.fromId(43342, 5, 5)
        expect(反转满级.attrType).toBe("远程")
        // BUFF 层：剥离 @ 前缀，不写入 MOD 自身属性（addAttr）
        expect(反转满级.buffProps.近战增伤).toBeCloseTo(0.6, 10)
        expect(反转满级.addAttr).toEqual({})
        // 展示口径包含 BUFF 层属性
        expect(反转满级.getProperties().近战增伤).toBeCloseTo(0.6, 10)

        // 与词条/效果属性使用同一等级倍率：紫品质满级 5，0 级为满级的 1/6
        expect(LeveledModHelper.fromId(43342, 0, 5).buffProps.近战增伤).toBeCloseTo(0.1, 10)

        // 重复设置等级不会让 BUFF 层属性自我累加
        反转满级.等级 = 5
        expect(反转满级.buffProps.近战增伤).toBeCloseTo(0.6, 10)
    })

    it("同名词条与效果属性叠加，且重复设置等级不自我累加", () => {
        // 薰风吐息（41951）：词条 技能威力 0.3 与效果 技能威力 0.84 按既有语义叠加
        const 薰风吐息 = new LeveledMod(41951)
        expect(薰风吐息.技能威力).toBeCloseTo(0.3 + 0.84, 10)

        // 等级变更是重复调用 updateProperties 的入口：结果必须与单次计算一致
        薰风吐息.等级 = 5
        薰风吐息.等级 = 5
        expect(薰风吐息.技能威力).toBeCloseTo(0.3 + 0.84, 10)
    })

    it("紫色MOD正确应用特效数值（特效按MOD id匹配，金色/紫色分别配置）", () => {
        // 蛮勇：紫满级 54% / 金满级 100%（修复前紫也吃到金色的 100%）
        const 蛮勇紫 = new LeveledMod(41312)
        expect(蛮勇紫.品质).toBe("紫")
        expect(蛮勇紫.技能威力).toBeCloseTo(0.54, 10)

        const 蛮勇金 = new LeveledMod(51312)
        expect(蛮勇金.品质).toBe("金")
        expect(蛮勇金.技能威力).toBeCloseTo(1, 10)

        // 进击（每层 6%/11%，最多 15 层）：紫 0.06×15=0.9 / 金 0.11×15=1.65
        expect(new LeveledMod(41311).攻击).toBeCloseTo(0.9, 10)
        expect(new LeveledMod(51311).攻击).toBeCloseTo(1.65, 10)

        // 决斗：紫 24% / 金 44%
        expect(new LeveledMod(41313).增伤).toBeCloseTo(0.24, 10)
        expect(new LeveledMod(51313).增伤).toBeCloseTo(0.44, 10)

        // 仅紫色存在的MOD（暴虐）保持自身数值，不受金色满级假设影响
        expect(new LeveledMod(42311).攻速).toBeCloseTo(0.6, 10)
    })

    // 测试11：测试不存在的武器名称
    it("测试不存在的武器名称会抛出错误", () => {
        expect(() => {
            new LeveledWeapon(123)
        }).toThrow(Error)

        expect(() => {
            new LeveledWeapon(345)
        }).toThrow(Error)
    })

    // 测试12：测试不同类型的武器属性
    it("测试不同类型武器的特定属性", () => {
        // 近战武器（重剑）
        const 铸铁者 = new LeveledWeapon(10302)
        expect(铸铁者.伤害类型).toBe("切割")

        // 远程武器（弓）
        const 裂魂 = new LeveledWeapon(20604)
        expect(裂魂.伤害类型).toBe("震荡")
        expect(裂魂.弹道类型).toBe("弹道")
    })
})
