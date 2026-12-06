import { describe, expect, it } from "vitest"
import { createAssistBuildFromSettings, createCharBuildFromSettings } from "../CharBuildHelper"
import { buildCarriedBuffSides, collectCarriedBuffs } from "../carriedBuffs"
import { type CharSettings, createDefaultCharSettings, normalizeCharSettings } from "../charSettings"
import { charMap } from "../d"
import { TRANSCEND_BUFF_SOURCE } from "../transcend"

const charId = (name: string): number => charMap.get(name)!.id

/** 构造最小可用配置：主控角色 + 可选协战一 */
function makeSettings(mainName: string, assistName: string, patch: (settings: CharSettings) => void = () => {}): CharSettings {
    const assistId = charId(assistName)
    const settings = createDefaultCharSettings()
    settings.baseName = charMap.get(charId(mainName))?.技能?.[1]?.名称 ?? ""
    settings.charSkillLevel = [10, 10, 10]
    settings.traceOffRoots = [1, 2, 3, 4, 5, 6, 7]
    settings.meleeWeapon = 0
    settings.rangedWeapon = 0
    settings.auraMod = 0
    settings.team1 = assistId
    settings.team1Weapon = 20601
    settings.assist1 = {
        ...settings.assist1,
        charLevel: 80,
        charSkillLevel: [10, 10, 10],
        baseName: charMap.get(assistId)?.技能?.[0]?.名称 ?? "",
        weaponLevel: 80,
        weaponRefine: 5,
        enabled: true,
    }
    patch(settings)
    return normalizeCharSettings(settings)
}

/** 取属性差 */
function attrDiff(before: CharSettings, after: CharSettings, mainName: string, key: "增伤" | "技能伤害"): number {
    const mainId = charId(mainName)
    const beforeValue = createCharBuildFromSettings(mainId, before)!.calculateAttributes()[key] ?? 0
    const afterValue = createCharBuildFromSettings(mainId, after)!.calculateAttributes()[key] ?? 0
    return afterValue - beforeValue
}

describe("装备来源 BUFF 自动联动", () => {
    it("协战装备的 MOD 团队增益自动计入主控（无需手动选择）", () => {
        // 51415 全盛·振奋（暗）：MOD 自身提供增伤 0.2，团队条目对队友再提供 0.2
        const baseline = makeSettings("贝蕾妮卡", "幻景", settings => {
            settings.charMods[0] = [51415, 10]
        })
        const withAssistMod = makeSettings("贝蕾妮卡", "幻景", settings => {
            settings.charMods[0] = [51415, 10]
            settings.assist1.charMods[0] = [51415, 10]
        })
        expect(attrDiff(baseline, withAssistMod, "贝蕾妮卡", "增伤")).toBeCloseTo(0.2, 6)

        const build = createCharBuildFromSettings(charId("贝蕾妮卡"), withAssistMod)!
        const carried = build.buffs.find(buff => buff.名称 === "全盛·振奋" && buff.pt === TRANSCEND_BUFF_SOURCE)
        expect(carried?.source).toMatchObject({ kind: "mod", id: 51415, ownerSide: "assist1" })
    })

    it("装备者自己不会重复获得 other 团队条目（MOD 自身增益已计入）", () => {
        const settings = makeSettings("贝蕾妮卡", "幻景", settings => {
            settings.charMods[0] = [51415, 10]
            settings.assist1.charMods[0] = [51415, 10]
        })
        const sides = buildCarriedBuffSides(settings, charId("贝蕾妮卡"))
        const assist1 = sides.find(side => side.side === "assist1")
        expect(assist1?.mods).toContain(51415)
    })

    it("协战武器 (队友) 条目自动计入主控", () => {
        // 10502 泽世的慈雨（鞭刃，水来源）：为其他队友提供技能伤害 +0.34
        const baseline = makeSettings("菲娜", "扶疏")
        const withWeapon = makeSettings("菲娜", "扶疏", settings => {
            settings.team1Weapon = 10502
        })
        expect(attrDiff(baseline, withWeapon, "菲娜", "技能伤害")).toBeCloseTo(0.34, 6)
    })

    it("5熔节点条目按武器与精通自动生效", () => {
        // 20599 棘刺绝响（突击枪，熔炉武器）：5 熔节点提供近战蓄力增伤 3。
        // 熔炉武器恒按满熔炼建模，节点条目不设精炼门槛。
        const settings = makeSettings("菲娜", "扶疏", value => {
            value.rangedWeapon = 20599
            value.rangedWeaponLevel = 80
        })
        const build = createCharBuildFromSettings(charId("菲娜"), settings)!
        const carried = build.buffs.find(buff => buff.名称 === "棘刺绝响5熔")
        expect(carried?.values.近战蓄力增伤).toBeCloseTo(3, 6)
        expect(carried?.source).toMatchObject({ kind: "weapon", id: 20599, ownerSide: "main" })
    })

    it("精通不满足时熔炉武器条目不注入", () => {
        // 菲娜原生精通单手剑/突击枪；换用她不精通的 10699 限界无明（太刀）时不注入
        const settings = makeSettings("菲娜", "扶疏", value => {
            value.meleeWeapon = 10699
            value.meleeWeaponLevel = 80
        })
        const build = createCharBuildFromSettings(charId("菲娜"), settings)!
        expect(build.allBuffs.some(buff => buff.名称 === "限界无明5熔")).toBe(false)
    })

    it("MOD 510101 榛子大冲击：装备者自身与队友都获得背水", () => {
        const settings = makeSettings("贝蕾妮卡", "松露与榛子", value => {
            value.assist1.charMods[0] = [510101, 10]
        })
        const mainBuild = createCharBuildFromSettings(charId("贝蕾妮卡"), settings)!
        const mainBuff = mainBuild.buffs.find(buff => buff.名称 === "榛子大冲击")
        expect(mainBuff?.values.背水).toBeCloseTo(0.22, 6)
        expect(mainBuff?.source).toMatchObject({ kind: "mod", id: 510101, ownerSide: "assist1" })

        const sides = buildCarriedBuffSides(settings, charId("贝蕾妮卡"))
        const assistBuffs = collectCarriedBuffs(sides, "assist1", charMap.get(charId("松露与榛子"))?.属性)
        expect(assistBuffs.some(item => item.buff.名称 === "榛子大冲击" && item.ownerSide === "assist1")).toBe(true)
    })

    it("激扬寒波 按持有者攻击面板换算（上限 275）", () => {
        // 51922 激扬寒波：数值 = min(扶疏::攻击 × 0.209, 275)，持有者取装备该 MOD 的协战侧
        const atLevel = (charLevel: number) =>
            makeSettings("贝蕾妮卡", "扶疏", value => {
                value.assist1.charLevel = charLevel
                value.assist1.charMods[0] = [51922, 10]
            })
        const mainId = charId("贝蕾妮卡")
        const values: number[] = []
        for (const charLevel of [1, 80]) {
            const build = createCharBuildFromSettings(mainId, atLevel(charLevel))!
            // 动态表达式在属性汇总时才写入 values
            const ownerAttack = build.evaluateAST("扶疏::攻击", build.calculateAttributes())
            const buff = build.buffs.find(item => item.名称 === "激扬寒波")
            expect(buff?.source).toMatchObject({ kind: "mod", id: 51922, ownerSide: "assist1" })
            // 数据里的 `持有者::` 由派生期换成持有者角色名
            expect(buff?.dynamicAttr?.固定攻击).toBe("min(扶疏::攻击 * 0.209, 275)")
            expect(ownerAttack).toBeGreaterThan(0)
            expect(buff?.values.固定攻击).toBeCloseTo(Math.min(ownerAttack * 0.209, 275), 6)
            values.push(buff?.values.固定攻击 ?? Number.NaN)
        }
        // 等级 1 的来源攻击远低于封顶线（275 / 0.209 ≈ 1315.79），数值必须随来源面板下降（旧口径恒为 275）
        expect(values[0]).toBeLessThan(values[1])
        expect(values[1]).toBeLessThanOrEqual(275)
    })

    it("协战侧 restricted 下持有者面板不可解析（记 0）", () => {
        const settings = makeSettings("贝蕾妮卡", "扶疏", value => {
            value.assist1.charMods[0] = [51922, 10]
            value.team2 = charId("幻景")
            value.team2Weapon = 20601
            value.assist2 = {
                ...value.assist2,
                charLevel: 80,
                charSkillLevel: [10, 10, 10],
                baseName: charMap.get(charId("幻景"))?.技能?.[0]?.名称 ?? "",
                weaponLevel: 80,
                weaponRefine: 5,
                enabled: true,
            }
        })
        const build = createAssistBuildFromSettings(settings, "assist2")!
        build.calculateAttributes()
        const buff = build.buffs.find(item => item.名称 === "激扬寒波")
        expect(buff?.source).toMatchObject({ kind: "mod", id: 51922, ownerSide: "assist1" })
        // 协战 build 的 restricted resolver 恒不可解析他人面板（与 扶疏Q 同口径）
        expect(buff?.values.固定攻击).toBe(0)
    })

    it("协战目标函数停用不影响其装备来源 BUFF（开关只决定是否计入合计）", () => {
        const withCarried = (assistEnabled: boolean) =>
            makeSettings("贝蕾妮卡", "幻景", settings => {
                settings.charMods[0] = [51415, 10]
                settings.assist1.charMods[0] = [51415, 10]
                settings.assist1.enabled = assistEnabled
            })
        const enabled = withCarried(true)
        const disabled = withCarried(false)
        expect(attrDiff(enabled, disabled, "贝蕾妮卡", "增伤")).toBeCloseTo(0, 6)

        const build = createCharBuildFromSettings(charId("贝蕾妮卡"), disabled)!
        const carried = build.buffs.find(buff => buff.名称 === "全盛·振奋" && buff.pt === TRANSCEND_BUFF_SOURCE)
        expect(carried?.source).toMatchObject({ kind: "mod", id: 51415, ownerSide: "assist1" })
    })

    it("未装备对应 MOD 时旧存档的手动条目不再注入", () => {
        const withoutBuff = makeSettings("贝蕾妮卡", "幻景")
        const withStaleBuff = makeSettings("贝蕾妮卡", "幻景", settings => {
            settings.buffs = [["全盛·振奋", 10]]
        })
        expect(attrDiff(withoutBuff, withStaleBuff, "贝蕾妮卡", "增伤")).toBeCloseTo(0, 6)
        expect(withStaleBuff.buffs).toHaveLength(1)
        expect(createCharBuildFromSettings(charId("贝蕾妮卡"), withStaleBuff)!.buffs.some(buff => buff.名称 === "全盛·振奋")).toBe(false)
    })
})

describe("特效不可控条件勾选", () => {
    it("取消勾选后特效按 0 级计入（等级配置保留）", () => {
        const settings = makeSettings("贝蕾妮卡", "幻景", value => {
            value.charMods[0] = [41311, 10]
        })
        const mainId = charId("贝蕾妮卡")
        const on = createCharBuildFromSettings(mainId, settings)!
        expect(on.charMods[0]?.buff?.等级).toBe(15)
        expect(on.calculateAttributes().攻击).toBeGreaterThan(0)

        const offSettings: CharSettings = { ...settings, effectConfig: { "t:m:41311": 0 } }
        const off = createCharBuildFromSettings(mainId, offSettings)!
        expect(off.charMods[0]?.buff?.等级).toBe(0)
        expect(off.calculateAttributes().攻击).toBeLessThan(on.calculateAttributes().攻击)
        expect(offSettings.effectConfig["m:41311"]).toBeUndefined()
    })
})
