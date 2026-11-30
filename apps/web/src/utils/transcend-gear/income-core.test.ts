import { describe, expect, it } from "vitest"
import { charMap, createDefaultCharSettings, normalizeCharSettings, type TranscendGearItemConfig } from "@/data"
import { applyInventoryEffectLevels } from "@/data/CalcWasm"
import { createAssistBuildFromSettings, createCharBuildFromSettings } from "@/data/CharBuildHelper"
import { computeGearIncomes, evaluatePlanTs, prepareIncomePlan, resolveIncomeSides } from "./income-core"
import { createIncomeTeamSettings, normalItem, roll, skillName } from "./income-test-harness"

/**
 * U146 收益内核：求值计划构造与 TS 求值路径的行为锚点。
 * vitest 环境 wasm 不可用（`fetch` 拿不到 `/wasm/dob_calc_core.wasm`），
 * `computeGearIncomes` 端到端自然走 TS 回退；wasm 引擎数值等价由 wasm parity 文件覆盖。
 */

const MAIN_ID = charMap.get("妮弗尔夫人")!.id
const ASSIST1_ID = charMap.get("莉兹贝尔")!.id

describe("resolveIncomeSides：参与合计的侧集合", () => {
    it("三侧规则：主控看 mainTargetEnabled，协战看 teamN 正数 + assistN.enabled", () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, null)
        expect(resolveIncomeSides(settings, "main", MAIN_ID)).toEqual({ sides: ["main", "assist1"], target: "team" })

        const noMain = { ...settings, mainTargetEnabled: false }
        expect(resolveIncomeSides(noMain, "main", MAIN_ID).sides).toEqual(["assist1"])

        const noAssist = { ...settings, assist1: { ...settings.assist1, enabled: false } }
        expect(resolveIncomeSides(noAssist, "main", MAIN_ID).sides).toEqual(["main"])

        const noTeamChar = { ...settings, team1: "-" as number | "-" }
        expect(resolveIncomeSides(noTeamChar, "main", MAIN_ID).sides).toEqual(["main"])
    })

    it("无任何启用侧：回退装备者自身侧并标记 owner", () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, null)
        settings.mainTargetEnabled = false
        settings.assist1.enabled = false
        expect(resolveIncomeSides(settings, "main", MAIN_ID)).toEqual({ sides: ["main"], target: "owner" })
        expect(resolveIncomeSides(settings, "assist1", MAIN_ID)).toEqual({ sides: ["assist1"], target: "owner" })
    })
})

describe("prepareIncomePlan：归一化一次 + 装备组覆写", () => {
    it("基准在 configs[0]，候选按序跟随；装备组只写 owner 侧且不入归一化", () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, null)
        const baselineGear = [{ slotId: 3, item: normalItem(3, 1001) }]
        const candidateGear = [{ slotId: 3, item: normalItem(3, 1002) }]
        const plan = prepareIncomePlan({
            charId: MAIN_ID,
            settings,
            side: "main",
            baselineGear,
            candidates: [{ key: "c1", gear: candidateGear }],
        })

        expect(plan.configs).toHaveLength(2)
        expect(plan.configs[0].key).toBe("__base__")
        expect(plan.configs[0].settings.transcend.mainGear).toEqual(baselineGear)
        expect(plan.configs[1].key).toBe("c1")
        expect(plan.configs[1].settings.transcend.mainGear).toEqual(candidateGear)
        // 非 owner 侧装备组保持归一化后的原值（本夹具为空）
        expect(plan.configs[0].settings.transcend.assist1Gear).toEqual([])
        // 入参不被修改
        expect(settings.transcend.mainGear ?? []).toEqual([])
    })

    it("候选 suppress 只挂在该配置上，不进入 settings", () => {
        const plan = prepareIncomePlan({
            charId: MAIN_ID,
            settings: createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, null),
            side: "main",
            baselineGear: [],
            candidates: [{ key: "c1", gear: [], suppress: { affixId: 180101, attrs: ["E技能等级"] } }],
        })

        expect(plan.configs[1].suppress).toEqual({ affixId: 180101, attrs: ["E技能等级"] })
        expect(JSON.stringify(plan.configs[1].settings)).not.toContain("suppress")
    })
})

describe("evaluatePlanTs：逐配置逐侧求和", () => {
    it("空装备组基准 = 主控 + 协战工厂伤害之和（逐位同口径）", () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, null)
        const plan = prepareIncomePlan({
            charId: MAIN_ID,
            settings,
            side: "main",
            baselineGear: [],
            candidates: [],
        })
        const result = evaluatePlanTs(plan, MAIN_ID)

        const main = createCharBuildFromSettings(MAIN_ID, settings).calculate()
        const assist = createAssistBuildFromSettings(settings, "assist1", undefined, { mainCharId: MAIN_ID })!.calculate()
        expect(result.error).toBeUndefined()
        expect(result.baseline).toBeCloseTo(main + assist, 8)
    })

    it("增益词条候选差分为正；与工厂独立参考一致", () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, null)
        const item = normalItem(3, 1001)
        const plan = prepareIncomePlan({
            charId: MAIN_ID,
            settings,
            side: "main",
            baselineGear: [],
            candidates: [{ key: "c1", gear: [{ slotId: 3, item }] }],
        })
        const result = evaluatePlanTs(plan, MAIN_ID)

        expect(result.failures).toEqual([])
        const delta = result.incomes!.c1
        expect(delta).toBeGreaterThan(0)

        // 独立参考：工厂按完整 settings 直接装配（装备写进配置，不走候选覆写）
        const geared = normalizeCharSettings({
            ...settings,
            transcend: { ...settings.transcend, enabled: true, mainGear: [{ slotId: 3, item }] },
        })
        const plainMain = createCharBuildFromSettings(MAIN_ID, settings).calculate()
        const gearedMain = createCharBuildFromSettings(MAIN_ID, geared).calculate()
        expect(delta).toBeCloseTo(gearedMain - plainMain, 8)
    })

    it("协战位装备：差分来自协战侧伤害变化", () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, null)
        const item = normalItem(8, 1506)
        const plan = prepareIncomePlan({
            charId: MAIN_ID,
            settings,
            side: "assist1",
            baselineGear: [],
            candidates: [{ key: "c1", gear: [{ slotId: 9, item }] }],
        })
        const result = evaluatePlanTs(plan, MAIN_ID)

        const plainAssist = createAssistBuildFromSettings(settings, "assist1", undefined, { mainCharId: MAIN_ID })!.calculate()
        const geared = normalizeCharSettings({
            ...settings,
            transcend: { ...settings.transcend, enabled: true, assist1Gear: [{ slotId: 9, item }] },
        })
        const gearedAssist = createAssistBuildFromSettings(geared, "assist1", undefined, { mainCharId: MAIN_ID })!.calculate()
        expect(result.incomes!.c1).toBeCloseTo(gearedAssist - plainAssist, 8)
    })

    it("协战目标表达式按本侧求值（x2 时侧伤害翻倍进合计）", () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, null)
        settings.assist1 = { ...settings.assist1, targetFunction: "伤害 * 2" }
        const plan = prepareIncomePlan({ charId: MAIN_ID, settings, side: "main", baselineGear: [], candidates: [] })
        const result = evaluatePlanTs(plan, MAIN_ID)

        const main = createCharBuildFromSettings(MAIN_ID, settings).calculate()
        // 协战 calculate() 已按本侧 x2 表达式求值：参考不再乘 2
        const assist = createAssistBuildFromSettings(settings, "assist1", undefined, { mainCharId: MAIN_ID })!.calculate()
        const defaultAssist = createAssistBuildFromSettings(
            { ...settings, assist1: { ...settings.assist1, targetFunction: "伤害" } },
            "assist1",
            undefined,
            { mainCharId: MAIN_ID }
        )!.calculate()
        expect(assist).toBeCloseTo(defaultAssist * 2, 8)
        expect(result.baseline).toBeCloseTo(main + assist, 8)
    })

    it("基准某侧装配失败（协战无武器）→ error，不返回部分和", () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, null)
        settings.team1Weapon = "-"
        const plan = prepareIncomePlan({ charId: MAIN_ID, settings, side: "main", baselineGear: [], candidates: [] })
        const result = evaluatePlanTs(plan, MAIN_ID)

        expect(result.error).toBe("build-unavailable")
        expect(result.baseline).toBeUndefined()
    })

    it("基准某侧目标表达式非法 → error 且不是 build-unavailable（透出校验原因）", () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, null)
        settings.assist1 = { ...settings.assist1, targetFunction: "1 +" }
        const plan = prepareIncomePlan({ charId: MAIN_ID, settings, side: "main", baselineGear: [], candidates: [] })
        const result = evaluatePlanTs(plan, MAIN_ID)

        expect(result.error).toBeTruthy()
        expect(result.error).not.toBe("build-unavailable")
    })

    it("候选侧失败 → 逐项 failure，基准与兄弟候选不受影响", () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, null)
        const plan = prepareIncomePlan({
            charId: MAIN_ID,
            settings,
            side: "main",
            baselineGear: [],
            candidates: [
                { key: "broken", gear: [] },
                { key: "fine", gear: [{ slotId: 3, item: normalItem(3, 1001) }] },
            ],
        })
        // 手工破坏 broken 配置：主控目标表达式非法（候选构造不改表达式，这里直接改计划模拟装配失败）
        const brokenSettings = { ...plan.configs[1].settings, targetFunction: "1 +" }
        plan.configs[1] = { ...plan.configs[1], settings: brokenSettings }
        const result = evaluatePlanTs(plan, MAIN_ID)

        expect(result.error).toBeUndefined()
        expect(result.incomes!.broken).toBeUndefined()
        expect(result.failures!).toHaveLength(1)
        expect(result.failures![0].key).toBe("broken")
        expect(result.incomes!.fine).toBeGreaterThan(0)
    })

    it("suppress 候选：技能等级被隔离后合计下降（穿透到求值）", () => {
        // 180101 E技能等级专属词条有角色门控（菲娜）：菲娜主控才能挂上固定属性
        const feinaId = charMap.get("菲娜")!.id
        const settings = createDefaultCharSettings()
        settings.baseName = skillName(feinaId)
        settings.charSkillLevel = [10, 10, 10]
        settings.meleeWeapon = 10302
        settings.traceOffRoots = [1, 2, 3, 4, 5, 6, 7]
        settings.targetFunction = "伤害"
        settings.transcend = { ...settings.transcend, enabled: true }
        const normalized = normalizeCharSettings(settings)
        const item: TranscendGearItemConfig = {
            kind: "unique",
            slotType: 1,
            affixes: [],
            uniqueAffix: roll(180101, { source: "unique", rollLevel: 1 }),
        }
        const gear = [{ slotId: 1, item }]
        const plan = prepareIncomePlan({
            charId: feinaId,
            settings: normalized,
            side: "main",
            baselineGear: gear,
            candidates: [{ key: "suppressed", gear, suppress: { affixId: 180101, attrs: ["E技能等级"], ownerSide: "main", slotId: 1 } }],
        })
        const result = evaluatePlanTs(plan, feinaId)

        expect(result.failures).toEqual([])
        // 差分 = 候选 - 基准：抑制后伤害下降 → 负值；suppress 未穿透时为 0
        expect(result.incomes!.suppressed).toBeLessThan(0)
    })
})

describe("computeGearIncomes：vitest 环境自然回退 TS（wasm 不可用）", () => {
    it("端到端结果与 evaluatePlanTs 一致并带口径标记", async () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, null)
        const request = {
            charId: MAIN_ID,
            settings,
            side: "main" as const,
            baselineGear: [] as never[],
            candidates: [{ key: "c1", gear: [{ slotId: 3, item: normalItem(3, 1001) }] }],
        }
        const result = await computeGearIncomes(request)
        const reference = evaluatePlanTs(prepareIncomePlan(request), MAIN_ID)

        expect(result.target).toBe("team")
        expect(result.baseline).toBeCloseTo(reference.baseline!, 10)
        expect(result.incomes?.c1).toBeCloseTo(reference.incomes!.c1, 10)
    })
})

describe("applyInventoryEffectLevels：背包特效等级物化", () => {
    it("useGlobal 主控：装备 MOD / 武器按快照写 m: / w: 键，缺快照显式 0", () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, null)
        settings.useGlobal = true
        settings.charMods = [[41803, 10]]
        settings.meleeWeapon = 10302
        const inv = { buffLv: { 41803: 3 }, wLv: { 10302: 2 } }

        const next = applyInventoryEffectLevels(settings, MAIN_ID, inv)
        expect(next.effectConfig?.["m:41803"]).toBe(3)
        expect(next.effectConfig?.["w:10302"]).toBe(2)

        const missing = applyInventoryEffectLevels(settings, MAIN_ID, undefined)
        expect(missing.effectConfig?.["m:41803"]).toBe(0)
        expect(missing.effectConfig?.["w:10302"]).toBe(0)
    })

    it("useGlobal 为假的侧不写；t: 勾选键原样保留", () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, null)
        settings.useGlobal = false
        settings.effectConfig = { "t:m:41803": 0 }
        settings.charMods = [[41803, 10]]
        const next = applyInventoryEffectLevels(settings, MAIN_ID, { buffLv: { 41803: 5 }, wLv: {} })

        expect(next.effectConfig?.["m:41803"]).toBeUndefined()
        expect(next.effectConfig?.["t:m:41803"]).toBe(0)
    })

    it("useGlobal 协战：武器特效按队伍角色元素写 w: 键", () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, null)
        settings.assist1 = { ...settings.assist1, useGlobal: true }
        settings.team1Weapon = 10302
        const inv = { buffLv: {}, wLv: { 10302: 4 } }
        const next = applyInventoryEffectLevels(settings, MAIN_ID, inv)

        expect(next.assist1?.effectConfig?.["w:10302"]).toBe(4)
        // 主控未开 useGlobal：不动
        expect(next.effectConfig?.["w:10302"]).toBeUndefined()
    })
})
