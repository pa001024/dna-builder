import { describe, expect, it } from "vitest"
import { CharBuild } from "../CharBuild"
import { createAssistBuildFromSettings, createBuffLevelResolver, createCharBuildFromSettings } from "../CharBuildHelper"
import { type CharSettings, createDefaultAssistSideSettings, createDefaultCharSettings, normalizeCharSettings } from "../charSettings"
import buffData from "../d/buff.data"
import { LeveledBuff, LeveledChar, LeveledWeapon } from "../leveled"
import { withWasmTranscendPayload } from "../transcend-wasm"
import type { TranscendEquippedGear } from "../transcendGear"

/** 20 条技能等级 BUFF：名称 → 等级来源 */
const SKILL_LEVEL_BUFFS: Record<string, "E" | "Q" | "P"> = {
    法露茜Q: "Q",
    菲娜Q: "Q",
    "主角-水Q": "Q",
    "主角-水被动": "P",
    "主角-光Q(6溯)": "Q",
    "主角-暗Q": "Q",
    刻舟被动: "P",
    刻舟E: "E",
    止流Q: "Q",
    煜明E: "E",
    煜明被动: "P",
    扶疏被动: "P",
    "扶疏被动(4溯)": "P",
    松露与榛子E: "E",
    奥特赛德Q: "Q",
    奥特赛德被动: "P",
    妮弗尔夫人Q日蚀: "Q",
    海尔法被动: "P",
    幻景Q: "Q",
    赛琪被动: "P",
}

/** 主控/协战共用的基础配置（武器只用于满足构筑装配；本文件验证等级来源口径，关闭溯源） */
function createSettings(patch: Partial<CharSettings> = {}): CharSettings {
    return normalizeCharSettings({
        ...createDefaultCharSettings(),
        traceOffRoots: [1, 2, 3, 4, 5, 6, 7],
        meleeWeapon: 10399,
        rangedWeapon: 20510,
        ...patch,
    })
}

/** 菲娜主控配置：Q 有效等级可调，带一条菲娜Q；超过基础上限 10 的部分用三键自定义 BUFF 补 */
function feinaSettings(qLevel: number, patch: Partial<CharSettings> = {}): CharSettings {
    const base = Math.min(qLevel, 10)
    const extra: [string, number][] = qLevel > base ? [["自定义BUFF", 1]] : []
    return createSettings({
        charSkillLevel: [10, base, 10],
        customBuff: qLevel > base ? [["Q技能等级", qLevel - base]] : [],
        buffs: [["菲娜Q", 12], ...extra],
        ...patch,
    })
}

const CHASE_KEYS = ["水属性追伤", "火属性追伤", "雷属性追伤", "风属性追伤"] as const

describe("技能等级 BUFF 数据契约", () => {
    it("20 条 BUFF 均为技能字段表达式 + 等级来源（非叠层、不镜像技能等级），且不再有 12 项等级数组", () => {
        for (const [name, source] of Object.entries(SKILL_LEVEL_BUFFS)) {
            const buff = buffData.find(item => item.名称 === name)
            expect(buff, name).toBeTruthy()
            expect(buff!.等级来源, name).toBe(source)
            // 等级是真实层数：非叠层 BUFF 不设 mx，等级恒为 1
            expect(buff!.mx, name).toBeUndefined()
            const values = Object.values(buff!.attr ?? {})
            expect(values.length, name).toBeGreaterThan(0)
            for (const value of values) {
                if (Array.isArray(value)) {
                    // 常量部分（6 溯暴击 / 4 溯昂扬）保持单元素数组，任意等级同值
                    expect(value, name).toHaveLength(1)
                } else {
                    expect(typeof value, name).toBe("string")
                }
            }
        }
        const twelve = buffData.filter(buff => Object.values(buff.attr ?? {}).some(value => Array.isArray(value) && value.length === 12))
        expect(twelve.map(buff => buff.名称)).toEqual([])
        expect(buffData.some(buff => "异常数量" in (buff.attr ?? {}))).toBe(false)
    })

    it("菲娜Q 四键引用「下午茶开始了」Q 技能字段", () => {
        const feinaQ = buffData.find(buff => buff.名称 === "菲娜Q")!
        for (const key of CHASE_KEYS) {
            expect(feinaQ.attr?.[key]).toBe("下午茶开始了::追加伤害倍率")
        }
    })
})

describe("等级来源联动（主控 / 协战）", () => {
    it("主控菲娜 Q=10/12/30 → 四元素 0.15/0.172/0.37；等级是真实层数（恒 1），展示等级取有效技能等级", () => {
        for (const [qLevel, expected] of [
            [10, 0.15],
            [12, 0.172],
            [30, 0.37],
        ] as const) {
            const settings = feinaSettings(qLevel)
            const build = createCharBuildFromSettings(1801, settings)
            const panel = build.calculateWeaponAttributes(build.meleeWeapon).weapon!
            for (const key of CHASE_KEYS) expect(panel[key], `${key} Q=${qLevel}`).toBeCloseTo(expected, 9)
            const buff = build.buffs.find(buff => buff.名称 === "菲娜Q")!
            // 等级是真实层数：非叠层 BUFF 不设 mx，实例等级恒 1
            expect(buff.等级).toBe(1)
            // 展示用技能等级（不改写 BUFF 等级）：与有效 Q 同步
            const resolver = createBuffLevelResolver(settings, "main", 1801, build.skillLevel)
            expect(resolver(buff)).toBe(qLevel)
        }
    })

    it("协战菲娜按来源侧有效 Q 等级求值，主控收到的值与等级同步，存档等级不被改写", () => {
        const settings = createSettings({
            buffs: [["菲娜Q", 12]],
            team1: 1801,
            team1Weapon: 20509,
            assist1: { ...createDefaultAssistSideSettings(), traceOffRoots: [1, 2, 3, 4, 5, 6, 7], charSkillLevel: [10, 10, 10] },
        })
        const q10 = createCharBuildFromSettings(1501, settings)
        expect(q10.calculateWeaponAttributes(q10.meleeWeapon).weapon!.水属性追伤).toBeCloseTo(0.15, 9)
        const q10Buff = q10.buffs.find(buff => buff.名称 === "菲娜Q")!
        expect(q10Buff.等级).toBe(1)
        expect(createBuffLevelResolver(settings, "main", 1501, q10.skillLevel)(q10Buff)).toBe(10)

        const raised = normalizeCharSettings({
            ...settings,
            assist1: {
                ...settings.assist1,
                charSkillLevel: [10, 10, 10],
                customBuff: [["Q技能等级", 10]],
                buffs: [["自定义BUFF", 1]],
            },
        })
        const q20 = createCharBuildFromSettings(1501, raised)
        expect(q20.calculateWeaponAttributes(q20.meleeWeapon).weapon!.水属性追伤).toBeCloseTo(0.26, 9)
        const q20Buff = q20.buffs.find(buff => buff.名称 === "菲娜Q")!
        expect(q20Buff.等级).toBe(1)
        expect(createBuffLevelResolver(raised, "main", 1501, q20.skillLevel)(q20Buff)).toBe(20)
        expect(raised.buffs[0]).toEqual(["菲娜Q", 12])
    })

    it("升华技能等级词条让有效 Q +7：BUFF 值与等级同步（主控 10 → 17）", () => {
        const gear = (affixId: number): TranscendEquippedGear => ({
            slotId: 5,
            item: {
                kind: "normal",
                slotType: 5,
                rarityId: 5,
                affixes: [{ affixId, rollLevel: 1, masterworkLevel: 0, ancient: true, finalMasterwork: false }],
                craft: { masterworkLevel: 0, temperingCount: 0, enchantCount: 0 },
            },
        })
        const settings = feinaSettings(10, { transcend: { enabled: true, mainGear: [gear(1039)] } as CharSettings["transcend"] })
        const build = createCharBuildFromSettings(1801, settings)
        expect(build.getSkillLevel(1)).toBe(17)
        expect(build.calculateWeaponAttributes(build.meleeWeapon).weapon!.水属性追伤).toBeCloseTo(0.227, 9)
        expect(build.buffs.find(buff => buff.名称 === "菲娜Q")!.等级).toBe(1)
    })

    it("自定义 BUFF 静态三键计入等级来源预解析：Q+5 → 菲娜Q 15 级", () => {
        // 「自定义BUFF」条目 + customBuff 同时存在时引擎与预解析都应计入 Q+5
        const settings = feinaSettings(10, {
            buffs: [
                ["菲娜Q", 12],
                ["自定义BUFF", 1],
            ],
            customBuff: [["Q技能等级", 5]],
        })
        const build = createCharBuildFromSettings(1801, settings)
        expect(build.getSkillLevel(1)).toBe(15)
        expect(build.buffs.find(buff => buff.名称 === "菲娜Q")!.等级).toBe(1)
    })
})

describe("wasm 请求副本", () => {
    it("请求副本保留存档等级，有效等级由装配期按来源侧解析", () => {
        const gear = (affixId: number): TranscendEquippedGear => ({
            slotId: 5,
            item: {
                kind: "normal",
                slotType: 5,
                rarityId: 5,
                affixes: [{ affixId, rollLevel: 1, masterworkLevel: 0, ancient: true, finalMasterwork: false }],
                craft: { masterworkLevel: 0, temperingCount: 0, enchantCount: 0 },
            },
        })
        // 主控菲娜 + Q 词条：有效等级 17；请求副本与存档都保持 12（Rust 装配期解析）
        const mainSettings = feinaSettings(10, { transcend: { enabled: true, mainGear: [gear(1039)] } as CharSettings["transcend"] })
        const mainRequest = withWasmTranscendPayload(1801, mainSettings)
        expect(mainRequest.buffs[0]?.slice(0, 2)).toEqual(["菲娜Q", 12])
        expect(mainSettings.buffs[0]?.slice(0, 2)).toEqual(["菲娜Q", 12])
        expect(createCharBuildFromSettings(1801, mainSettings)!.getSkillLevel(1)).toBe(17)

        // 协战菲娜：主控 buff 等级取协战侧有效 Q（20），协战自身 buff 取 10；请求副本不改写
        const assistSettings = createSettings({
            buffs: [["菲娜Q", 12]],
            team1: 1801,
            team1Weapon: 20509,
            assist1: {
                ...createDefaultAssistSideSettings(),
                traceOffRoots: [1, 2, 3, 4, 5, 6, 7],
                charSkillLevel: [10, 10, 10],
                customBuff: [["Q技能等级", 10]],
                buffs: [
                    ["菲娜被动(自身)", 1],
                    ["自定义BUFF", 1],
                ],
            },
        })
        const assistRequest = withWasmTranscendPayload(1501, assistSettings)
        expect(assistRequest.buffs[0]?.slice(0, 2)).toEqual(["菲娜Q", 12])
        expect(assistRequest.assist1?.buffs[0]?.slice(0, 2)).toEqual(["菲娜被动(自身)", 1])
        const assistBuild = createCharBuildFromSettings(1501, assistSettings)!
        const mainQBuff = assistBuild.buffs.find(buff => buff.名称 === "菲娜Q")!
        expect(mainQBuff.等级).toBe(1)
        // 主控持有菲娜Q：展示等级取来源侧（协战菲娜）有效 Q（20）
        expect(createBuffLevelResolver(assistSettings, "main", 1501, assistBuild.skillLevel)(mainQBuff)).toBe(20)
        const peerBuild = createAssistBuildFromSettings(assistSettings, "assist1")!
        const peerPassive = peerBuild.buffs.find(buff => buff.名称 === "菲娜被动(自身)")!
        expect(peerPassive.等级).toBe(1)
        // 协战自身持有：展示等级取本侧有效 P（10）
        expect(createBuffLevelResolver(assistSettings, "assist1", 1801, peerBuild.skillLevel)(peerPassive)).toBe(10)
        expect(assistSettings.buffs[0]?.slice(0, 2)).toEqual(["菲娜Q", 12])
        expect(assistSettings.assist1.buffs[0]?.slice(0, 2)).toEqual(["菲娜被动(自身)", 1])
    })
})

describe("技能倍率加数类 BUFF 反解逐级原值（不吃两次威力 / 不自反馈）", () => {
    /** 妮弗尔夫人构筑：技能威力由 powerBonus 抬高，验证加数与伤害比随威力不变 */
    function nifuBuild(withQ: boolean, powerBonus: number) {
        const buffs: LeveledBuff[] = []
        if (powerBonus) buffs.push(new LeveledBuff({ 名称: "测试威力", 描述: "", attr: { 技能威力: powerBonus } }))
        if (withQ) buffs.push(new LeveledBuff("妮弗尔夫人Q日蚀"))
        return new CharBuild({
            char: new LeveledChar("妮弗尔夫人", 80),
            hpPercent: 1,
            resonanceGain: 0,
            skillLevel: 10,
            baseName: "月猎",
            melee: new LeveledWeapon(10299, 0, 80),
            ranged: new LeveledWeapon(20603, 5, 80),
            buffs,
        })
    }

    it("妮弗尔夫人Q日蚀：加数为 10 级逐级原值 68，不随技能威力缩放", () => {
        for (const powerBonus of [0, 1]) {
            const build = nifuBuild(true, powerBonus)
            const power = build.calculateAttributes().技能威力
            expect(power).toBeCloseTo(1 + powerBonus, 9)
            const buff = build.buffs.find(b => b.名称 === "妮弗尔夫人Q日蚀")!
            expect(buff.getAttrValue("技能倍率加数")).toBeCloseTo(68, 9)
            // 反复求值不震荡
            build.calculateAttributes()
            expect(buff.getAttrValue("技能倍率加数")).toBeCloseTo(68, 9)
        }
    })

    it("妮弗尔夫人Q日蚀：[日食]伤害比恒为 (34+68)/34，不吃两次威力", () => {
        for (const powerBonus of [0, 1]) {
            const withQ = nifuBuild(true, powerBonus)
            const withoutQ = nifuBuild(false, powerBonus)
            const ratio =
                withQ.calculateTargetFunction(undefined, "E::[日食]伤害") / withoutQ.calculateTargetFunction(undefined, "E::[日食]伤害")
            expect(ratio).toBeCloseTo((34 + 68) / 34, 9)
        }
    })

    it("幻景Q：加数收敛到 2.8×10=28，反复求值不发散", () => {
        const build = new CharBuild({
            char: new LeveledChar("幻景", 80),
            hpPercent: 1,
            resonanceGain: 0,
            skillLevel: 10,
            baseName: "幕启",
            melee: new LeveledWeapon(10299, 0, 80),
            ranged: new LeveledWeapon(20510, 0, 80),
            buffs: [new LeveledBuff({ 名称: "测试威力", 描述: "", attr: { 技能威力: 1 } }), new LeveledBuff("幻景Q")],
        })
        const buff = build.buffs.find(b => b.名称 === "幻景Q")!
        build.calculateAttributes()
        expect(buff.getAttrValue("技能倍率加数")).toBeCloseTo(28, 6)
        // 全局键的自反馈必须被反解表达式抵消：逐轮 ×威力 会发散，必须逐轮稳定
        for (let round = 0; round < 3; round++) {
            build.calculateAttributes()
            expect(buff.getAttrValue("技能倍率加数")).toBeCloseTo(28, 6)
        }
    })
})
