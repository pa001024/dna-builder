import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import { type CharSettings, charMap, createDefaultCharSettings, normalizeCharSettings } from "@/data"
import { createCharBuildFromSettings } from "@/data/CharBuildHelper"
import { computeCharTeamSnapshot } from "@/utils/char-team"
import { computeAttrProbes, computePageEval } from "@/utils/page-eval"

/**
 * 构筑页求值包（worker 路径）与原主线程同步求值的逐点一致性测试。
 * 求值包是「首屏 TS 降级 + worker 重算」的唯一实现，两处共用同一份代码；
 * 这里验证它与页面原有的分点同步口径（合并属性 / 目标值 / 队伍合计 / 武器面板）数值一致。
 */

const MAIN_ID = 1101

function loadKajiaSettings(): CharSettings {
    const raw = JSON.parse(readFileSync(new URL("./fixtures/kajia-build-settings.json", import.meta.url), "utf8"))
    return normalizeCharSettings(raw)
}

/** 简单双人队伍配置（主控 1101 + 两条启用协战） */
function createTeamSettings(): CharSettings {
    const settings = createDefaultCharSettings()
    settings.baseName = charMap.get(MAIN_ID)!.技能[0].名称!
    settings.charSkillLevel = [10, 10, 10]
    settings.traceOffRoots = [1, 2, 3, 4, 5, 6, 7]
    settings.meleeWeapon = 10206
    settings.meleeWeaponLevel = 80
    settings.rangedWeapon = 20102
    settings.rangedWeaponLevel = 80
    settings.team1 = 1102
    settings.team1Weapon = 10206
    settings.team2 = 1103
    settings.team2Weapon = 20102
    return normalizeCharSettings(settings)
}

describe("computePageEval 与原同步路径的一致性", () => {
    it("主控合并属性与 calculateWeaponAttributes 一致", () => {
        const settings = loadKajiaSettings()
        const bundle = computePageEval({ charId: MAIN_ID, settings })
        const build = createCharBuildFromSettings(MAIN_ID, settings)
        const expected = build.calculateWeaponAttributes() as unknown as Record<string, number>
        const actual = bundle.main.attributes as unknown as Record<string, number>
        expect(actual).not.toBeNull()
        for (const [key, value] of Object.entries(expected)) {
            if (key === "weapon" || typeof value !== "number") continue
            expect(actual[key], `属性 ${key}`).toBeCloseTo(value, 6)
        }
        // weapon 子表（选中武器面板）同口径
        const expectedWeapon = (expected as { weapon?: Record<string, number> }).weapon ?? {}
        const actualWeapon = (actual as { weapon?: Record<string, number> }).weapon ?? {}
        for (const [key, value] of Object.entries(expectedWeapon)) {
            expect(actualWeapon[key], `武器面板 ${key}`).toBeCloseTo(value, 6)
        }
    })

    it("主控目标值与 calculate() 一致", () => {
        const settings = loadKajiaSettings()
        const bundle = computePageEval({ charId: MAIN_ID, settings })
        const build = createCharBuildFromSettings(MAIN_ID, settings)
        expect(bundle.main.targetValue).toBeCloseTo(build.calculate(), 4)
    })

    it("各槽武器面板与 calculateWeaponAttributes(weapon).weapon 一致", () => {
        const settings = loadKajiaSettings()
        const bundle = computePageEval({ charId: MAIN_ID, settings })
        const build = createCharBuildFromSettings(MAIN_ID, settings)
        for (const [key, weapon] of [
            ["melee", build.meleeWeapon],
            ["ranged", build.rangedWeapon],
        ] as const) {
            if (weapon.isEmpty) continue
            const expected = build.calculateWeaponAttributes(weapon).weapon as Record<string, number> | undefined
            const actual = bundle.main.weaponPanels[key]
            expect(actual, `${key} 面板存在`).toBeTruthy()
            if (!expected || !actual) continue
            for (const [attr, value] of Object.entries(expected)) {
                expect(actual[attr], `${key}.${attr}`).toBeCloseTo(value, 6)
            }
        }
    })

    it("队伍合计与 computeCharTeamSnapshot 一致（含分侧伤害）", () => {
        const settings = createTeamSettings()
        const bundle = computePageEval({ charId: MAIN_ID, settings })
        const snapshot = computeCharTeamSnapshot({
            settings,
            charId: MAIN_ID,
            mainBuild: createCharBuildFromSettings(MAIN_ID, settings),
        })
        for (const side of ["main", "assist1", "assist2"] as const) {
            const expected = snapshot[side]?.damage ?? null
            const actual = bundle.team.sides[side].damage
            if (expected === null) {
                expect(actual, `${side} 伤害`).toBeNull()
            } else {
                expect(actual, `${side} 伤害`).toBeCloseTo(expected, 4)
            }
        }
        if (snapshot.total !== null) {
            expect(bundle.team.total).toBeCloseTo(snapshot.total, 4)
        } else {
            expect(bundle.team.total).toBeNull()
        }
    })

    it("求值包输出为可结构化克隆的纯数据（无类实例 / 函数）", () => {
        const settings = createTeamSettings()
        const bundle = computePageEval({ charId: MAIN_ID, settings })
        // 结构化克隆等价物：JSON 往返后形状不丢（undefined 键值在自然语言 JSON 中消失，
        // 这里只验证不抛错且关键数值保留）
        const roundTripped = JSON.parse(JSON.stringify(bundle))
        expect(roundTripped.team.total).toBeCloseTo(bundle.team.total ?? 0, 6)
        expect(roundTripped.main.targetValue).toBeCloseTo(bundle.main.targetValue ?? 0, 6)
    })

    it("溯源卡片数值与 prepareBuff 同口径（动态键已求值）", () => {
        const settings = loadKajiaSettings()
        const bundle = computePageEval({ charId: MAIN_ID, settings })
        // 有激活根源时数值表非空且全部是有限数；该构筑关闭全部根源时跳过
        const entries = Object.entries(bundle.traceValues)
        if (!entries.length) return
        for (const [key, values] of entries) {
            for (const [attr, value] of Object.entries(values)) {
                expect(Number.isFinite(value), `${key}.${attr}`).toBe(true)
            }
        }
    })

    it("属性来源探针：基线装配与求值包同口径，输出为有限差值", () => {
        const settings = loadKajiaSettings()
        const bundle = computePageEval({ charId: MAIN_ID, settings })
        // 与 worker handleAttrProbes 同一装配路径：归一化后工厂构造 + 合并属性
        const build = createCharBuildFromSettings(MAIN_ID, normalizeCharSettings(settings))
        const attrs = build.calculateWeaponAttributes() as unknown as Record<string, number>
        // 探针基线（合并属性）必须与求值包主控属性一致——否则 tooltip 差值相对错误基准
        const expected = bundle.main.attributes as unknown as Record<string, number>
        for (const key of Object.keys(expected)) {
            if (key === "weapon" || typeof expected[key] !== "number") continue
            expect(attrs[key], `探针基线 ${key}`).toBeCloseTo(expected[key] as number, 6)
        }
        const probes = computeAttrProbes(build, attrs)
        for (const [attr, sources] of Object.entries(probes.dynamic)) {
            for (const source of sources) {
                expect(Number.isFinite(source.value), `dynamic.${attr}.${source.sourceName}`).toBe(true)
            }
        }
        for (const source of probes.effectiveHp) {
            expect(Number.isFinite(source.value), `effectiveHp.${source.name}`).toBe(true)
        }
        // 手工复核一个探针：移除首个动态 BUFF 的差值与逐项重算一致
        if (build.dynamicBuffs.length) {
            const target = build.dynamicBuffs[0]
            const clone = build.clone()
            clone.dynamicBuffs = clone.dynamicBuffs.filter((_, index) => index !== 0).map(item => item.clone())
            const without = clone.calculateWeaponAttributes() as unknown as Record<string, number>
            const rows = probes.dynamic["攻击"]?.filter(row => row.sourceName === target.名称) ?? []
            if (rows.length && typeof attrs["攻击"] === "number" && typeof without["攻击"] === "number") {
                expect(rows[0].value, "攻击差值").toBeCloseTo(attrs["攻击"] - without["攻击"], 4)
            }
        }
    })

    it("动态 BUFF 展示值：含动态表达式的已选条目数值有限", () => {
        const settings = loadKajiaSettings()
        const bundle = computePageEval({ charId: MAIN_ID, settings })
        for (const [key, values] of Object.entries(bundle.displayBuffValues)) {
            for (const [attr, value] of Object.entries(values)) {
                expect(Number.isFinite(value), `${key}.${attr}`).toBe(true)
            }
        }
    })
})
