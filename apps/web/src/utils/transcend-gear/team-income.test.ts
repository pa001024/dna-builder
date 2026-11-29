import { afterEach, describe, expect, it } from "vitest"
import { affixes, CharBuild, type CharSettings, charMap, TRANSCEND_BUFF_MAP, type TranscendGearItemConfig, UNIQUE_AFFIX_MAP } from "@/data"
import { createAssistBuildFromSettings, createCharBuildFromSettings } from "@/data/CharBuildHelper"
import { createBuildFromSnapshot, createWorkerSnapshot } from "@/data/CharBuildSnapshot"
import { computeCharTeamSnapshot } from "@/utils/char-team"
import { createTranscendGainContext } from "./gain-context"
import {
    createAffixIncomeCandidates,
    getAffixIncomeKey,
    getUniqueAffixIncomeKey,
    requestAffixIncomes,
    requestGearIncomes,
    withoutUniqueAffix,
} from "./income"
import { computeGearIncomes } from "./income-core"
import {
    createIncomeTeamSettings,
    installIncomeTestHarness,
    normalItem,
    roll,
    setGear,
    skillName,
    uninstallIncomeTestHarness,
    uniqueItemOf,
} from "./income-test-harness"

/**
 * U137 / U146：收益一律按目标函数卡当前显示的团队合计测量。
 * baseline = `computeCharTeamSnapshot(...).total`（启用侧伤害之和），
 * 候选只改写 owner side 装备组后按同一口径重建全部启用侧。
 * U146 起装配与求值下沉 worker（wasm 引擎优先，vitest 环境走 TS 回退），
 * 行为断言一律对页面口径（工厂 / `computeCharTeamSnapshot`）做独立参考。
 */

const MAIN_ID = charMap.get("妮弗尔夫人")!.id
const ASSIST1_ID = charMap.get("莉兹贝尔")!.id
const ASSIST2_ID = charMap.get("刻舟")!.id
const FU_SHU_ID = charMap.get("扶疏")!.id
/** 主控槽位（1-8）中匹配该槽型的装备位 */
function mainSlotOf(slotType: number): number {
    return [1, 2, 3, 4, 5, 6, 7, 8].find(id => (id === 8 ? 7 : id) === slotType)!
}

/** synthetic 队友词条 id：不在数据表里 → 任意槽位可装 */
const SYNTH_TEAMMATE_ID = 9902015

/**
 * 页面等价主控构造（U137-fix）：与 `CharBuildView` 一样只传 `teamWeapons`，
 * 不显式给 `teamWeaponCategories`，用于验证页面与工厂同源。
 * @param build 工厂主控（取其已解析的字段做深拷贝）
 * @param teamWeapons 协战武器 id 列表
 * @returns 页面等价构筑
 */
function pageEquivalentMainBuild(build: CharBuild, teamWeapons: (number | string)[]): CharBuild {
    return new CharBuild({
        char: build.char.clone(),
        hpPercent: build.hpPercent,
        resonanceGain: build.resonanceGain,
        imbalance: build.imbalance,
        auraMod: build.auraMod ? build.auraMod.clone() : undefined,
        charMods: build.charMods.map(mod => (mod ? mod.clone() : null)),
        meleeMods: build.meleeMods.map(mod => (mod ? mod.clone() : null)),
        rangedMods: build.rangedMods.map(mod => (mod ? mod.clone() : null)),
        skillMods: build.skillMods.map(mod => (mod ? mod.clone() : null)),
        buffs: [...new Set([...build.buffs, ...build.dynamicBuffs])].map(buff => buff.clone()),
        melee: build.meleeWeapon.clone(),
        ranged: build.rangedWeapon.clone(),
        baseName: build.baseName,
        enemyId: build.enemyId,
        enemy: build.enemy.clone(),
        enemyLevel: build.enemyLevel,
        enemyResistance: build.enemyResistance,
        targetFunction: build.targetFunction,
        customVariables: build.customVariables.map(variable => [...variable] as [string, string]),
        skillLevel: [...build.baseSkillLevel],
        timeline: build.timeline,
        timelineDPS: build.timelineDPS,
        teamWeapons,
        extraMastery: build.extraMastery,
        dotSettings: { ...build.dotSettings },
        petBaseCd: build.petBaseCd,
        settings: build.settings,
        skillReplacements: build.skillReplacements,
        teamRole: "main",
    })
}

/**
 * 页面目标卡同口径的团队合计。
 * @param settings 完整配置
 * @returns 合计；不可用时为 null
 */
function panelTotal(settings: CharSettings): number | null {
    return computeCharTeamSnapshot({
        settings,
        charId: MAIN_ID,
        mainBuild: createCharBuildFromSettings(MAIN_ID, settings),
    }).total
}

/** 真实求值 harness：worker 内进程调用 computeGearIncomes（wasm 不可用 → TS 回退） */
function installRealHarness() {
    installIncomeTestHarness("real")
}

/**
 * synthetic 纯队友词条：临时注册词条 / 映射 / BUFF，回调完成后逐项恢复。
 * 必须 await 回调：U146 起求值在 worker（异步）完成，同步恢复会在求值前把表拆掉。
 * 真实数据里可装的 other 词条只有 2015（协战槽），主控侧规则用本夹具验证。
 * @param run 使用注入数据的回调
 * @returns 回调结果
 */
async function withSyntheticTeammateAffix<T>(run: () => T | Promise<T>): Promise<T> {
    const affix = {
        id: SYNTH_TEAMMATE_ID,
        plan: 4,
        minValue: 1,
        maxValue: 1,
        totalValueLevel: 1,
        desc: "测试：释放终结技后使其他队友获得昂扬",
        mappingStatus: "handwritten",
    } as (typeof affixes)[number]
    const buffName = "测试·合成队友昂扬"
    const savedMapping = UNIQUE_AFFIX_MAP[SYNTH_TEAMMATE_ID]
    affixes.push(affix)
    UNIQUE_AFFIX_MAP[SYNTH_TEAMMATE_ID] = {
        buffs: [buffName],
        status: "handwritten",
    }
    TRANSCEND_BUFF_MAP.set(buffName, {
        名称: buffName,
        attr: { 昂扬: 1 },
        条件: { 队友: "other", 属性: "all", 叠加: "per-source" },
    })
    try {
        return await run()
    } finally {
        const index = affixes.indexOf(affix)
        if (index >= 0) affixes.splice(index, 1)
        if (savedMapping) UNIQUE_AFFIX_MAP[SYNTH_TEAMMATE_ID] = savedMapping
        else delete UNIQUE_AFFIX_MAP[SYNTH_TEAMMATE_ID]
        TRANSCEND_BUFF_MAP.delete(buffName)
    }
}

describe("U137 团队合计基准", () => {
    afterEach(uninstallIncomeTestHarness)

    it("baseline 与 computeCharTeamSnapshot.total 一致（三侧启用，2015 在协战一）", async () => {
        installRealHarness()
        const item = uniqueItemOf(2015)
        const gear = [{ slotId: 9, item }]
        const settings = setGear(createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID), { assist1Gear: gear })
        const context = createTranscendGainContext({ settings, charId: MAIN_ID })

        const result = await requestGearIncomes({
            baselineGear: gear,
            side: "assist1",
            slotId: 9,
            candidates: [],
            gainContext: context,
        })
        expect(result.target).toBe("team")
        expect(result.baseline).toBeCloseTo(panelTotal(settings)!, 8)
    })

    it("缓存键覆盖合计口径 / 三侧角色 id（换口径或换队伍必须失效）", () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        const keyOf = (patch: Partial<CharSettings> = {}, charId = MAIN_ID) =>
            createTranscendGainContext({ settings: { ...settings, ...patch }, charId }).key
        const first = keyOf()

        expect(first.startsWith("team-total:v1")).toBe(true)
        expect(keyOf({}, ASSIST1_ID)).not.toBe(first)
        expect(keyOf({ team1: ASSIST2_ID })).not.toBe(first)
        expect(keyOf({ team2: "-" as number | "-" })).not.toBe(first)
        expect(keyOf({ mainTargetEnabled: false })).not.toBe(first)
        expect(keyOf({ assist1: { ...settings.assist1, enabled: false } })).not.toBe(first)
        expect(keyOf({ assist2: { ...settings.assist2, enabled: false } })).not.toBe(first)
        expect(keyOf({}, MAIN_ID)).toBe(first)
    })
})

describe("U137 协战装备收益 = 对团队合计的贡献", () => {
    afterEach(uninstallIncomeTestHarness)

    it("2015 装协战一：团队合计收益 > 0，协战一自身伤害不变", async () => {
        installRealHarness()
        const item = uniqueItemOf(2015)
        const gear = [{ slotId: 9, item }]
        const settings = setGear(createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID), { assist1Gear: gear })
        const context = createTranscendGainContext({ settings, charId: MAIN_ID })
        const candidates = createAffixIncomeCandidates(item, { charId: ASSIST1_ID })

        const result = await requestAffixIncomes({
            side: "assist1",
            baselineGear: gear,
            slotId: 9,
            candidates,
            gainContext: context,
        })

        expect(result.target).toBe("team")
        expect(result.failures).toEqual([])
        expect(result.incomes[getUniqueAffixIncomeKey(2015)]).toBeGreaterThan(0)

        // 自身侧口径仍是 0：2015 只给其他构筑位，差分必须来自团队合计
        const withoutGear = setGear(createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID), { assist1Gear: [] })
        const withAssist = createAssistBuildFromSettings(settings, "assist1", undefined, { mainCharId: MAIN_ID })!
        const withoutAssist = createAssistBuildFromSettings(withoutGear, "assist1", undefined, { mainCharId: MAIN_ID })!
        expect(withAssist.calculate()).toBeCloseTo(withoutAssist.calculate(), 8)

        // 去掉 2015 后团队合计确实下降（收益来自其他侧获得昂扬）
        expect(panelTotal(settings)!).toBeGreaterThan(panelTotal(withoutGear)!)
    })

    it("2015 整件装备（空槽 → 装备）的团队合计收益 > 0", async () => {
        installRealHarness()
        const item = uniqueItemOf(2015)
        const settings = setGear(createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID), {})
        const context = createTranscendGainContext({ settings, charId: MAIN_ID })
        const result = await requestGearIncomes({
            baselineGear: [],
            side: "assist1",
            slotId: 9,
            candidates: [{ key: "item", item }],
            gainContext: context,
        })

        expect(result.target).toBe("team")
        expect(result.incomes.item).toBeGreaterThan(0)
        expect(result.baseline).toBeCloseTo(panelTotal(settings)!, 8)
    })

    it("2015 是唯一启用侧：没有其他队友可吃 buff，团队合计收益 = 0", async () => {
        installRealHarness()
        const item = uniqueItemOf(2015)
        const gear = [{ slotId: 9, item }]
        const settings = setGear(createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID), { assist1Gear: gear })
        settings.mainTargetEnabled = false
        settings.team2 = "-"
        settings.assist2.enabled = false
        const context = createTranscendGainContext({ settings, charId: MAIN_ID })
        const result = await requestAffixIncomes({
            side: "assist1",
            baselineGear: gear,
            slotId: 9,
            candidates: createAffixIncomeCandidates(item, { charId: ASSIST1_ID }),
            gainContext: context,
        })

        expect(result.target).toBe("team")
        expect(result.incomes[getUniqueAffixIncomeKey(2015)]).toBe(0)
    })

    it("合成主控可装纯队友词条：有队友 > 0，无队友 = 0（不为 2015 特判）", async () => {
        installRealHarness()
        await withSyntheticTeammateAffix(async () => {
            const item: TranscendGearItemConfig = {
                kind: "unique",
                slotType: 5,
                affixes: [],
                uniqueAffix: roll(SYNTH_TEAMMATE_ID, { source: "unique", rollLevel: 1 }),
            }
            const gear = [{ slotId: 5, item }]
            const candidate = { key: getUniqueAffixIncomeKey(SYNTH_TEAMMATE_ID), item: withoutUniqueAffix(item, SYNTH_TEAMMATE_ID) }

            const withTeam = setGear(createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID), { mainGear: gear })
            const withTeamResult = await requestAffixIncomes({
                side: "main",
                baselineGear: gear,
                slotId: 5,
                candidates: [candidate],
                gainContext: createTranscendGainContext({ settings: withTeam, charId: MAIN_ID }),
            })
            expect(withTeamResult.incomes[candidate.key]).toBeGreaterThan(0)

            const solo = setGear(createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID), { mainGear: gear })
            solo.team1 = "-"
            solo.team2 = "-"
            solo.assist1.enabled = false
            solo.assist2.enabled = false
            const soloResult = await requestAffixIncomes({
                side: "main",
                baselineGear: gear,
                slotId: 5,
                candidates: [candidate],
                gainContext: createTranscendGainContext({ settings: solo, charId: MAIN_ID }),
            })
            expect(soloResult.incomes[candidate.key]).toBe(0)
        })
    })

    it("普通词条装协战一：收益 = 对团队合计的贡献，不再等于协战自身差分", async () => {
        installRealHarness()
        const item = normalItem(8, 1506)
        const gear = [{ slotId: 9, item }]
        const settings = setGear(createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID), { assist1Gear: gear })
        const context = createTranscendGainContext({ settings, charId: MAIN_ID })
        const result = await requestAffixIncomes({
            side: "assist1",
            baselineGear: gear,
            slotId: 9,
            candidates: createAffixIncomeCandidates(item),
            gainContext: context,
        })

        // 与页面同口径：基准 = 含该词条，候选 = 去掉该词条
        const withoutItem = { ...item, affixes: [] }
        const withoutSettings = setGear(createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID), {
            assist1Gear: [{ slotId: 9, item: withoutItem }],
        })
        const expected = (panelTotal(settings)! - panelTotal(withoutSettings)!) / panelTotal(withoutSettings)!
        const withoutSelf = createAssistBuildFromSettings(withoutSettings, "assist1", undefined, { mainCharId: MAIN_ID })!
        const withSelf = createAssistBuildFromSettings(settings, "assist1", undefined, { mainCharId: MAIN_ID })!
        const selfGain = (withSelf.calculate() - withoutSelf.calculate()) / withoutSelf.calculate()

        const key = getAffixIncomeKey(0, 1506)
        expect(result.incomes[key]).toBeCloseTo(expected, 8)
        expect(result.incomes[key]).not.toBeCloseTo(selfGain, 2)
    })

    it("主控 item：收益按团队合计计算（与主控单侧口径的差异来自分母）", async () => {
        installRealHarness()
        const item = normalItem(2, 1013)
        const slotId = mainSlotOf(2)
        const gear = [{ slotId, item }]
        const settings = setGear(createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID), { mainGear: gear })
        const context = createTranscendGainContext({ settings, charId: MAIN_ID })
        const result = await requestAffixIncomes({
            side: "main",
            baselineGear: gear,
            slotId,
            candidates: createAffixIncomeCandidates(item),
            gainContext: context,
        })

        const withoutItem = { ...item, affixes: [] }
        const withoutSettings = setGear(createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID), {
            mainGear: [{ slotId, item: withoutItem }],
        })
        const expected = (panelTotal(settings)! - panelTotal(withoutSettings)!) / panelTotal(withoutSettings)!
        const withMain = createCharBuildFromSettings(MAIN_ID, settings)
        const withoutMain = createCharBuildFromSettings(MAIN_ID, withoutSettings)
        const mainGain = (withMain.calculate() - withoutMain.calculate()) / withoutMain.calculate()

        const key = getAffixIncomeKey(0, 1013)
        expect(result.incomes[key]).toBeCloseTo(expected, 8)
        expect(result.incomes[key]).not.toBeCloseTo(mainGain, 2)
    })
})

describe("U137 专属组件抑制端到端", () => {
    afterEach(uninstallIncomeTestHarness)

    it("协战一装备 240101：整体与技能等级组件收益均 > 0", async () => {
        installRealHarness()
        const item = uniqueItemOf(240101)
        const gear = [{ slotId: 9, item }]
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        // 扶疏（2401）才能装 240101：替换协战一角色与技能
        settings.team1 = FU_SHU_ID
        settings.assist1 = { ...settings.assist1, baseName: skillName(FU_SHU_ID, 1), enabled: true }
        setGear(settings, { assist1Gear: gear })
        const context = createTranscendGainContext({ settings, charId: MAIN_ID })
        const candidates = createAffixIncomeCandidates(item, { charId: FU_SHU_ID })
        const componentKey = "unique-component:240101:attr:0:Q技能等级"

        expect(candidates.map(candidate => candidate.key)).toContain(componentKey)
        const result = await requestAffixIncomes({
            side: "assist1",
            baselineGear: gear,
            slotId: 9,
            candidates,
            gainContext: context,
        })

        const overall = result.incomes[getUniqueAffixIncomeKey(240101)]
        const component = result.incomes[componentKey]
        expect(overall).toBeGreaterThan(0)
        expect(component).toBeGreaterThan(0)
        // 该词条的手写被动无伤害属性：整体收益 = 技能等级组件收益
        expect(component!).toBeLessThanOrEqual(overall!)
    })

    it("团队词条 2015 建模组件：suppress 昂扬后跨侧副本不再提供昂扬", async () => {
        installRealHarness()
        const item = uniqueItemOf(2015)
        const gear = [{ slotId: 9, item }]
        const settings = setGear(createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID), { assist1Gear: gear })
        const context = createTranscendGainContext({ settings, charId: MAIN_ID })
        const componentKey = "unique-component:2015:modeled:0:昂扬"
        const candidates = createAffixIncomeCandidates(item, { charId: ASSIST1_ID })
        expect(candidates.map(candidate => candidate.key)).toContain(componentKey)

        // 修复 `collectTeammateBuffs` suppress 透传前该组件收益恒 0
        const result = await requestAffixIncomes({
            side: "assist1",
            baselineGear: gear,
            slotId: 9,
            candidates,
            gainContext: context,
        })
        expect(result.incomes[componentKey]).toBeGreaterThan(0)

        // 独立参考：suppress 直接传工厂，主控构筑不再收到昂扬副本，伤害随之下降
        const plain = createCharBuildFromSettings(MAIN_ID, settings)
        const suppressed = createCharBuildFromSettings(MAIN_ID, settings, undefined, undefined, "main", undefined, {
            transcendSuppress: { affixId: 2015, attrs: ["昂扬"], ownerSide: "assist1", slotId: 9 },
        })
        const yangOf = (build: CharBuild) =>
            build.buffs
                .filter(buff => buff.名称 === "升华·激昂号令")
                .map(buff => buff.values?.昂扬 ?? 0)
                .reduce((sum, value) => sum + value, 0)
        expect(yangOf(plain)).toBeGreaterThan(0)
        expect(yangOf(suppressed)).toBe(0)
        expect(plain.calculate()).toBeGreaterThan(suppressed.calculate())
    })
})

describe("U137 无启用侧回退", () => {
    afterEach(uninstallIncomeTestHarness)

    it("三侧全部停用：回退 owner 侧并标记，不冒充团队合计", async () => {
        installRealHarness()
        const item = normalItem(2, 1013)
        const slotId = mainSlotOf(2)
        const gear = [{ slotId, item }]
        const settings = setGear(createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID), { mainGear: gear })
        settings.mainTargetEnabled = false
        settings.team1 = "-"
        settings.team2 = "-"
        settings.assist1.enabled = false
        settings.assist2.enabled = false
        const context = createTranscendGainContext({ settings, charId: MAIN_ID })

        const affixResult = await requestAffixIncomes({
            side: "main",
            baselineGear: gear,
            slotId,
            candidates: createAffixIncomeCandidates(item),
            gainContext: context,
        })
        expect(affixResult.target).toBe("owner")
        expect(affixResult.incomes[getAffixIncomeKey(0, 1013)]).not.toBeNull()

        const gearResult = await requestGearIncomes({
            baselineGear: gear,
            side: "main",
            slotId,
            candidates: [{ key: "c1", item: { ...item, affixes: [] } }],
            gainContext: context,
        })
        expect(gearResult.target).toBe("owner")
        expect(typeof gearResult.baseline).toBe("number")
    })
})

describe("U137-fix P1：页面等价主控与工厂同源（41803 重剑）", () => {
    it("teamWeapons 派生类别与工厂一致；页面式 / 工厂伤害一致", () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        settings.charMods = [[41803, 10]]
        settings.meleeWeapon = 10302
        settings.team1Weapon = 10302
        settings.team2Weapon = 10302
        const factory = createCharBuildFromSettings(MAIN_ID, settings)

        expect(factory.teamWeaponCategories).toEqual(["重剑", "重剑"])
        const pageLike = pageEquivalentMainBuild(factory, [settings.team1Weapon, settings.team2Weapon])
        expect(pageLike.teamWeaponCategories).toEqual(["重剑", "重剑"])
        expect(pageLike.calculate()).toBeCloseTo(factory.calculate(), 8)

        // wasm 快照路径携带类别，重建后数值一致
        const snapshot = createWorkerSnapshot(pageLike)
        expect(snapshot.teamWeaponCategories).toEqual(["重剑", "重剑"])
        expect(createBuildFromSnapshot(snapshot).calculate()).toBeCloseTo(pageLike.calculate(), 8)
    })

    it("目标卡（页面式）与收益 baseline（U146 求值管线）同值", async () => {
        installRealHarness()
        try {
            const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
            settings.charMods = [[41803, 10]]
            const pageLike = pageEquivalentMainBuild(createCharBuildFromSettings(MAIN_ID, settings), [
                settings.team1Weapon,
                settings.team2Weapon,
            ])
            const panel = computeCharTeamSnapshot({ settings, charId: MAIN_ID, mainBuild: pageLike })

            const result = await requestGearIncomes({
                baselineGear: [],
                side: "main",
                slotId: 1,
                candidates: [],
                gainContext: createTranscendGainContext({ settings, charId: MAIN_ID }),
            })
            expect(result.baseline).toBeCloseTo(panel.total!, 8)
        } finally {
            uninstallIncomeTestHarness()
        }
    })

    it("显式 teamWeaponCategories 优先于 teamWeapons 派生；字符串 / 空槽忽略", () => {
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        const factory = createCharBuildFromSettings(MAIN_ID, settings)
        const explicit = pageEquivalentMainBuild(factory, [10302, 10302])
        expect(explicit.teamWeaponCategories).toEqual(["重剑", "重剑"])

        const ignored = pageEquivalentMainBuild(factory, ["-", 10302])
        expect(ignored.teamWeaponCategories).toEqual(["重剑"])
        expect(pageEquivalentMainBuild(factory, ["-", "-"]).teamWeaponCategories).toEqual([])
    })
})

describe("U137-fix：每侧目标函数与失败语义", () => {
    afterEach(uninstallIncomeTestHarness)

    it("协战一目标表达式 x2：按本侧表达式求值进合计", async () => {
        installRealHarness()
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        settings.assist1.targetFunction = "伤害 * 2"
        const defaultSettings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        const context = createTranscendGainContext({ settings, charId: MAIN_ID })
        const result = await requestGearIncomes({
            baselineGear: [],
            side: "assist1",
            slotId: 9,
            candidates: [],
            gainContext: context,
        })
        const panel = computeCharTeamSnapshot({
            settings,
            charId: MAIN_ID,
            mainBuild: createCharBuildFromSettings(MAIN_ID, settings),
        })
        const defaultPanel = computeCharTeamSnapshot({
            settings: defaultSettings,
            charId: MAIN_ID,
            mainBuild: createCharBuildFromSettings(MAIN_ID, defaultSettings),
        })

        expect(result.baseline).toBeCloseTo(panel.total!, 8)
        expect(panel.assist1?.damage).toBeCloseTo((defaultPanel.assist1?.damage ?? 0) * 2, 8)
        expect(result.baseline).not.toBeCloseTo(defaultPanel.total!, 2)
    })

    it("协战无武器：baseline 明确失败，不返回部分和", async () => {
        installRealHarness()
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        settings.team1Weapon = "-"
        const context = createTranscendGainContext({ settings, charId: MAIN_ID })
        await expect(
            requestGearIncomes({ baselineGear: [], side: "assist1", slotId: 9, candidates: [], gainContext: context })
        ).rejects.toThrow("build-unavailable")
        await expect(
            requestAffixIncomes({
                side: "assist1",
                baselineGear: [{ slotId: 9, item: normalItem(8, 1506) }],
                slotId: 9,
                candidates: createAffixIncomeCandidates(normalItem(8, 1506)),
                gainContext: context,
            })
        ).rejects.toThrow("build-unavailable")
    })

    it("协战目标表达式非法：baseline 明确失败（透出校验原因）", async () => {
        installRealHarness()
        const settings = createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID)
        settings.assist1.targetFunction = "1 +"
        const context = createTranscendGainContext({ settings, charId: MAIN_ID })
        await expect(
            requestGearIncomes({ baselineGear: [], side: "main", slotId: 2, candidates: [], gainContext: context })
        ).rejects.toBeInstanceOf(Error)
    })
})

describe("U137-fix：suppress 收敛到 owner 侧 / 装备位", () => {
    afterEach(uninstallIncomeTestHarness)

    it("同一 2015 两侧共存：scoped suppress 只扣除 owner 侧副本，伤害损失小于 unscoped", async () => {
        const item = uniqueItemOf(2015)
        const gear = [{ slotId: 9, item }]
        const settings = setGear(createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID), {
            assist1Gear: gear,
            assist2Gear: [{ slotId: 13, item }],
        })
        const baselineGear = gear

        /** 同配置的组件候选收益求值（suppress 收敛差异的唯一变量） */
        const incomeOf = async (ownerSide?: "assist1") => {
            const result = await computeGearIncomes({
                charId: MAIN_ID,
                settings,
                side: "assist1",
                baselineGear,
                candidates: [
                    {
                        key: "c",
                        gear: baselineGear,
                        suppress: { affixId: 2015, attrs: ["昂扬"], ...(ownerSide ? { ownerSide, slotId: 9 } : {}) },
                    },
                ],
            })
            return result.incomes?.c ?? 0
        }

        const scoped = await incomeOf("assist1")
        const unscoped = await incomeOf(undefined)
        // 差分 = 候选 - 基准（负值 = 损失）：scoped 只扣 owner 侧一份，unscoped 两侧全扣
        expect(scoped).toBeLessThan(0)
        expect(unscoped).toBeLessThan(scoped)

        // 独立参考：工厂直建主控，主控吃到的昂扬总量 scoped 减半 / unscoped 归零
        const yangOf = (suppress?: { affixId: number; attrs: string[]; ownerSide?: string }) => {
            const build = suppress
                ? createCharBuildFromSettings(MAIN_ID, settings, undefined, undefined, "main", undefined, {
                      transcendSuppress: suppress as never,
                  })
                : createCharBuildFromSettings(MAIN_ID, settings)
            return build.buffs
                .filter(buff => buff.名称 === "升华·激昂号令")
                .map(buff => buff.values?.昂扬 ?? 0)
                .reduce((sum, value) => sum + value, 0)
        }
        const plain = yangOf()
        expect(plain).toBeGreaterThan(0)
        expect(yangOf({ affixId: 2015, attrs: ["昂扬"], ownerSide: "assist1" })).toBeCloseTo(plain / 2, 8)
        expect(yangOf({ affixId: 2015, attrs: ["昂扬"] })).toBe(0)
    })

    it("请求层候选自动带 ownerSide + slotId：组件收益与「手动收敛」同口径", async () => {
        installRealHarness()
        const item = uniqueItemOf(2015)
        const gear = [{ slotId: 9, item }]
        const settings = setGear(createIncomeTeamSettings(MAIN_ID, ASSIST1_ID, ASSIST2_ID), {
            assist1Gear: gear,
            assist2Gear: [{ slotId: 13, item }],
        })
        const context = createTranscendGainContext({ settings, charId: MAIN_ID })
        const componentKey = "unique-component:2015:modeled:0:昂扬"

        const result = await requestAffixIncomes({
            side: "assist1",
            baselineGear: gear,
            slotId: 9,
            candidates: createAffixIncomeCandidates(item, { charId: ASSIST1_ID }),
            gainContext: context,
        })
        // 两侧共存时组件收益仍 > 0：suppress 只扣 owner 侧副本，assist2 的副本继续提供昂扬
        expect(result.incomes[componentKey]).toBeGreaterThan(0)

        // 独立参考：scoped 差分（候选 - 基准）换算相对收益后与请求层一致
        const direct = await computeGearIncomes({
            charId: MAIN_ID,
            settings,
            side: "assist1",
            baselineGear: gear,
            candidates: [{ key: "c", gear, suppress: { affixId: 2015, attrs: ["昂扬"], ownerSide: "assist1", slotId: 9 } }],
        })
        const totalPlain = direct.baseline!
        const totalSuppressed = totalPlain + direct.incomes!.c
        expect(result.incomes[componentKey]).toBeCloseTo((totalPlain - totalSuppressed) / totalSuppressed, 8)
    })
})
