import { describe, expect, it } from "vitest"
import { createCharBuildFromSettings } from "../CharBuildHelper"
import {
    type CharSettings,
    createDefaultAssistSideSettings,
    createDefaultCharSettings,
    normalizeCharSettings,
    serializeCharSettings,
    serializeCharSettingsForShare,
} from "../charSettings"
import { buffMap, charMap } from "../d"
import { LeveledBuff } from "../leveled"
import {
    applyTraceBuffOverrides,
    buildTraceRootCards,
    collectTraceEffects,
    getTraceEffects,
    isHiddenLegacyTraceBuff,
    normalizeTraceOffRoots,
    normalizeTraceStacks,
    resolveTraceAttrValue,
    resolveTraceLayers,
    resolveTraceOffRoots,
    resolveTraceStackValue,
    setTraceRootActive,
    setTraceStackCoverage,
    setTraceStackLevel,
    TRACE_BUFF_SOURCE,
} from "../traceEffects"
import { buildWasmTranscendPayload, withWasmTranscendPayload } from "../transcend-wasm"

const FEINA_ID = 1801
const LISE_ID = charMap.get("黎瑟")!.id
/** 全部关闭（菲娜 6 根源；通用上限 7 覆盖一切角色） */
const ALL_OFF = [1, 2, 3, 4, 5, 6, 7]

/** 菲娜技能名（数据表 `Skill.名称` 为可选字段） */
function skillName(index: number): string {
    const name = charMap.get(FEINA_ID)?.技能?.[index]?.名称
    if (!name) throw new Error(`菲娜缺少第 ${index} 个技能`)
    return name
}

/** 归一化的菲娜主控配置：默认全根源激活，可指定手动 BUFF / 协战 / 关闭列表 */
function feinaSettings(patch: Partial<CharSettings> = {}): CharSettings {
    const settings = createDefaultCharSettings()
    settings.baseName = skillName(1)
    settings.meleeWeapon = 10206
    settings.rangedWeapon = 20102
    settings.auraMod = 0
    return normalizeCharSettings({ ...settings, ...patch })
}

/** 从构筑里取某条溯源派生 BUFF */
function traceBuff(settings: CharSettings, charId: number, name: string) {
    const build = createCharBuildFromSettings(charId, settings)
    return build.buffs.find(buff => buff.pt === TRACE_BUFF_SOURCE && buff.名称 === name)
}

/** 收集结果中某根源派生 BUFF 的技能等级三键（无该 BUFF 时全 0） */
function rootSkillAttrs(effects: ReturnType<typeof collectTraceEffects>, name: string): [number, number, number] {
    const buff = effects.buffs.find(item => item.名称 === name)
    if (!buff) return [0, 0, 0]
    return [buff.values.E技能等级 ?? 0, buff.values.Q技能等级 ?? 0, buff.values.P技能等级 ?? 0]
}

/** 根源卡片 attrs 中的数值属性（表达式条目按 0 处理，仅用于断言数值键） */
function cardNumAttr(card: ReturnType<typeof buildTraceRootCards>[number], key: string): number {
    const value = card.attrs[key]
    return typeof value === "number" ? value : 0
}

describe("菲娜机制建模（精确表）", () => {
    it("菲娜 1 溯：持有 Q 追加伤害时全属性穿透 0.24（4 元素 × 6%），无 Q 为 0", () => {
        const withQ = feinaSettings({ buffs: [["菲娜Q", 10]] })
        // 穿透是表达式属性：values 不含未求值的字符串，经构筑求值后按实际追伤种数结算
        expect(traceBuff(withQ, FEINA_ID, "菲娜1溯")?.dynamicAttr.属性穿透).toBe("0.06*近战::追伤种类!")
        expect(createCharBuildFromSettings(FEINA_ID, withQ).calculateAttributes().属性穿透).toBeCloseTo(0.24, 10)

        const withoutQ = feinaSettings()
        expect(traceBuff(withoutQ, FEINA_ID, "菲娜1溯")).toBeUndefined()
        expect(createCharBuildFromSettings(FEINA_ID, withoutQ).calculateAttributes().属性穿透).toBe(0)
    })

    it("菲娜 2 溯：梦笔生花层数上限 30→45，4 溯按层数取 0.02/0.01", () => {
        expect(resolveTraceLayers(FEINA_ID, root => root !== 2)).toBe(30)
        expect(resolveTraceLayers(FEINA_ID)).toBe(45)
        // 层数占位符纯求值
        expect(resolveTraceAttrValue("0.02*{层数}", 30)).toBeCloseTo(0.6, 10)
        expect(resolveTraceAttrValue("0.01*{层数}", 30)).toBeCloseTo(0.3, 10)
        // 默认全开 → 45 层
        const settings = feinaSettings()
        const buff = traceBuff(settings, FEINA_ID, "菲娜4溯")!
        expect(buff.values.技能威力).toBeCloseTo(0.9, 10)
        expect(buff.values.技能范围).toBeCloseTo(0.45, 10)
    })

    it("菲娜 6 溯：属性额外触发暴击 1.2", () => {
        const settings = feinaSettings()
        const buff = traceBuff(settings, FEINA_ID, "菲娜6溯")!
        expect(buff.values.暴击).toBeCloseTo(1.2, 10)
    })

    it("菲娜 3/5 溯：E+2 / Q+2 / 被动+2 以普通属性键进入有效技能等级并联动 Q 数组与被动", () => {
        const base = feinaSettings({
            traceOffRoots: [3, 5],
            buffs: [
                ["菲娜Q", 10],
                ["菲娜被动(自身)", 1],
            ],
        })
        const baseBuild = createCharBuildFromSettings(FEINA_ID, base)
        expect(baseBuild.skillLevel).toEqual([10, 10, 10])
        expect(baseBuild.calculateAttributes().E技能等级).toBe(0)

        const full = feinaSettings({
            buffs: [
                ["菲娜Q", 10],
                ["菲娜被动(自身)", 1],
            ],
        })
        const fullBuild = createCharBuildFromSettings(FEINA_ID, full)
        // E +2（3 溯）/ Q +2（5 溯）/ 被动 +1 +1（3、5 溯），以技能等级三键属性进入标准属性池
        const fullAttrs = fullBuild.calculateAttributes()
        expect([fullAttrs.E技能等级, fullAttrs.Q技能等级, fullAttrs.P技能等级]).toEqual([2, 2, 2])
        expect(fullBuild.skillLevel).toEqual([12, 12, 12])
        // 技能等级键由 3/5 溯派生 BUFF 携带，不再有合成 BUFF
        expect(traceBuff(full, FEINA_ID, "菲娜3溯")?.values.E技能等级).toBe(2)
        expect(traceBuff(full, FEINA_ID, "菲娜5溯")?.values.Q技能等级).toBe(2)
        expect(fullBuild.buffs.some(buff => buff.名称 === "溯源技能等级")).toBe(false)
        // Q 等级 10 → 12：单元素追加伤害 0.15 → 0.172
        const qBuff = fullBuild.buffs.find(buff => buff.名称 === "菲娜Q")!
        expect(qBuff.等级).toBe(12)
        expect(fullBuild.prepareBuff(qBuff).values.水属性追伤).toBeCloseTo(0.172, 10)
    })

    it("队友注入：协战菲娜的团队溯源进入主控且 ownerSide 正确；停用协战只影响合计不拦截注入", () => {
        const settings = feinaSettings({
            traceOffRoots: ALL_OFF,
            buffs: [["菲娜Q", 12]],
            team1: FEINA_ID,
            team1Weapon: 10302,
            assist1: {
                ...createDefaultCharSettings().assist1,
                charSkillLevel: [10, 10, 10],
                baseName: skillName(1),
                enabled: true,
            },
        })
        const effects = collectTraceEffects(settings, "main", { charId: LISE_ID })
        const penetration = effects.buffs.find(buff => buff.名称 === "菲娜1溯")!
        expect(penetration.dynamicAttr.属性穿透).toBe("0.06*近战::追伤种类!")
        expect(penetration.source?.ownerSide).toBe("assist1")
        expect(penetration.source?.grade).toBe(1)
        // 6 溯的自身效果不会跨侧进入主控
        expect(effects.buffs.some(buff => buff.名称 === "菲娜6溯")).toBe(false)

        const disabled = { ...settings, assist1: { ...settings.assist1, enabled: false } }
        expect(collectTraceEffects(disabled, "main", { charId: LISE_ID }).buffs.some(buff => buff.名称 === "菲娜1溯")).toBe(true)
    })

    it("逐根源开关：主控全关不产生自身效果，协战全开照常注入队友", () => {
        const settings = feinaSettings({
            traceOffRoots: ALL_OFF,
            buffs: [["菲娜Q", 12]],
            team1: FEINA_ID,
            team1Weapon: 10302,
            assist1: {
                ...createDefaultCharSettings().assist1,
                baseName: skillName(1),
                enabled: true,
            },
        })
        const mainEffects = collectTraceEffects(settings, "main", { charId: FEINA_ID })
        expect(mainEffects.buffs.every(buff => buff.source?.ownerSide === "assist1")).toBe(true)
        const assistEffects = collectTraceEffects(settings, "assist1", { charId: FEINA_ID })
        expect(assistEffects.buffs.some(buff => buff.名称 === "菲娜6溯")).toBe(true)
    })

    it("旧兼容条目已删除：菲娜被动+1溯 / 达芙涅合并条目不再存在于数据表", () => {
        expect(buffMap.has("菲娜被动+1溯")).toBe(false)
        expect(buffMap.has("达芙涅1溯+6溯")).toBe(false)
        expect(buffMap.has("菲娜被动(团队·旧)")).toBe(false)
        expect(buffMap.has("菲娜1溯(旧)")).toBe(false)
    })

    it("本侧手动 `*溯` 固定键条目跳过注入：同一效果只从溯源区产生（防双计）", () => {
        const settings = feinaSettings({ buffs: [["贝蕾妮卡1溯", 1]] })
        const build = createCharBuildFromSettings(FEINA_ID, settings)
        // 非本角色（菲娜）的固定键条目仍可手选注入；同源双计防护只作用于本侧角色
        expect(build.buffs.filter(buff => buff.名称 === "贝蕾妮卡1溯").length).toBeGreaterThan(0)

        const ownSettings = normalizeCharSettings({
            ...createDefaultCharSettings(),
            baseName: charMap.get("贝蕾妮卡")!.技能[1].名称,
            meleeWeapon: 10206,
            rangedWeapon: 20102,
            auraMod: 0,
            buffs: [["贝蕾妮卡1溯", 1]],
        })
        const ownBuild = createCharBuildFromSettings(charMap.get("贝蕾妮卡")!.id, ownSettings)
        // 本角色的固定键条目：手动注入被跳过，只有溯源派生的一条
        expect(ownBuild.buffs.filter(buff => buff.名称 === "贝蕾妮卡1溯")).toHaveLength(1)
        expect(ownBuild.buffs.find(buff => buff.名称 === "贝蕾妮卡1溯")!.pt).toBe(TRACE_BUFF_SOURCE)
    })

    it("溯源不再进入 wasm 载荷：由 Rust 按完整 settings 直接派生", () => {
        const settings = feinaSettings({ buffs: [["菲娜Q", 10]] })
        // 只有溯源效果时载荷为空：Rust 装配期从 settings 派生溯源 BUFF 与三键
        expect(buildWasmTranscendPayload(FEINA_ID, settings)).toBeUndefined()

        // TS 侧溯源仍按原口径收集（Rust 同值由 cargo / wasm-artifact parity 覆盖）
        const build = createCharBuildFromSettings(FEINA_ID, settings)
        expect(build.buffs.find(buff => buff.名称 === "菲娜1溯")!.dynamicAttr.属性穿透).toBe("0.06*近战::追伤种类!")
        expect(build.calculateAttributes().属性穿透).toBeCloseTo(0.24, 10)
        // 技能等级三键并入 3/5 溯派生 BUFF（不再有合成 BUFF）
        expect(build.buffs.find(buff => buff.名称 === "菲娜3溯")!.values.E技能等级).toBe(2)
        expect(build.buffs.find(buff => buff.名称 === "菲娜5溯")!.values.Q技能等级).toBe(2)
    })
})

describe("技能等级固定模式（U147）", () => {
    it("全角色统一：3 根源 战技+2/被动+1、5 根源 终结技+2/被动+1，不解析原文、无角色特例", () => {
        for (const id of [FEINA_ID, charMap.get("苏乙")!.id, charMap.get("卡嘉")!.id, charMap.get("贝蕾妮卡")!.id]) {
            const effects = getTraceEffects(id)
            expect(effects.find(effect => effect.grade === 3)?.attrs).toEqual({ E技能等级: 2, P技能等级: 1 })
            expect(effects.find(effect => effect.grade === 5)?.attrs).toEqual({ Q技能等级: 2, P技能等级: 1 })
        }
    })

    it("固定模式不双计：charMap 双键注册下每个角色每根源只有一条模式效果", () => {
        for (const id of [FEINA_ID, charMap.get("卡嘉")!.id]) {
            const effects = getTraceEffects(id)
            expect(effects.filter(effect => effect.grade === 3)).toHaveLength(1)
            expect(effects.filter(effect => effect.grade === 5)).toHaveLength(1)
        }
        // 构筑属性池：3/5 根源合计 E+2 / Q+2 / 被动+2，不多不少
        const settings = feinaSettings({ buffs: [["菲娜Q", 10]] })
        const attrs = createCharBuildFromSettings(FEINA_ID, settings).calculateAttributes()
        expect([attrs.E技能等级, attrs.Q技能等级, attrs.P技能等级]).toEqual([2, 2, 2])
    })

    it("技能等级三键不受等级 / 覆盖率缩放", () => {
        const suyi = charMap.get("苏乙")!.id
        const base = normalizeCharSettings({
            ...createDefaultCharSettings(),
            meleeWeapon: 10206,
            rangedWeapon: 20102,
            auraMod: 0,
            baseName: "逐日",
        })
        const scaled = normalizeCharSettings({ ...base, traceStacks: [[3, 1, 0.5]] })
        const cardOf = (settings: CharSettings) => buildTraceRootCards(settings, "main", { charId: suyi }).find(card => card.root === 3)!
        expect(cardNumAttr(cardOf(scaled), "E技能等级")).toBe(2)
        expect(cardNumAttr(cardOf(scaled), "P技能等级")).toBe(1)
        const buffAttrs = (settings: CharSettings) => rootSkillAttrs(collectTraceEffects(settings, "main", { charId: suyi }), "苏乙3溯")
        expect(buffAttrs(scaled)).toEqual(buffAttrs(base))
        expect(buffAttrs(base)).toEqual([2, 0, 1])
    })
})

describe("根源开关（U147 逐根源口径）", () => {
    it("关闭列表归一化：整数去重升序、越界丢弃；缺省为全部激活", () => {
        expect(normalizeTraceOffRoots([3, 1, 3, 9, 0, -1, 2.7], FEINA_ID)).toEqual([1, 3])
        expect(resolveTraceOffRoots(undefined, FEINA_ID)).toEqual([])
        expect(resolveTraceOffRoots([2], FEINA_ID)).toEqual([2])
        expect(normalizeCharSettings(createDefaultCharSettings()).traceOffRoots).toEqual([])
    })

    it("翻转根源：写回关闭列表", () => {
        const settings = feinaSettings()
        expect(setTraceRootActive(settings, 3, false, FEINA_ID)).toEqual([3])
        expect(setTraceRootActive({ ...settings, traceOffRoots: [3, 5] }, 3, true, FEINA_ID)).toEqual([5])
    })

    it("存档往返：关闭状态经序列化 → 归一化保持；全开时主控省略空列表仍为全开", () => {
        const settings = feinaSettings({ buffs: [["菲娜Q", 10]] })
        settings.traceOffRoots = [2, 5]
        const restored = normalizeCharSettings(JSON.parse(serializeCharSettings(settings)))
        expect(restored.traceOffRoots).toEqual([2, 5])

        settings.traceOffRoots = []
        const allOn = JSON.parse(serializeCharSettings(settings))
        expect(allOn.traceOffRoots).toBeUndefined()
        expect(normalizeCharSettings(allOn).traceOffRoots).toEqual([])
    })

    it("关闭根源后：attrs / 技能等级增量 / 队友注入全部消失，层数按激活集合重算", () => {
        const withQ = feinaSettings({
            buffs: [
                ["菲娜Q", 10],
                ["菲娜被动(自身)", 1],
                ["菲娜被动(团队)", 1],
            ],
        })
        const all = collectTraceEffects(withQ, "main", { charId: FEINA_ID })
        expect(rootSkillAttrs(all, "菲娜3溯")).toEqual([2, 0, 1])
        expect(rootSkillAttrs(all, "菲娜5溯")).toEqual([0, 2, 1])
        expect(all.buffs.find(buff => buff.名称 === "菲娜4溯")!.values.技能威力).toBeCloseTo(0.9, 10)
        expect(all.buffs.find(buff => buff.名称 === "菲娜1溯")!.dynamicAttr.属性穿透).toContain("追伤种类")

        // 2 根源关闭：4 根源回到 30 层；3、5 根源关闭：技能等级增量归零
        const off = collectTraceEffects({ ...withQ, traceOffRoots: [2, 3, 5] }, "main", { charId: FEINA_ID })
        expect(off.buffs.some(buff => buff.名称 === "菲娜3溯" || buff.名称 === "菲娜5溯")).toBe(false)
        expect(off.buffs.find(buff => buff.名称 === "菲娜4溯")!.values.技能威力).toBeCloseTo(0.6, 10)
        expect(off.buffs.some(buff => buff.名称 === "菲娜1溯")).toBe(true)

        // 1 根源关闭：穿透消失，其余保持
        const offRoot1 = collectTraceEffects({ ...withQ, traceOffRoots: [1] }, "main", { charId: FEINA_ID })
        expect(offRoot1.buffs.some(buff => buff.名称 === "菲娜1溯")).toBe(false)
        expect(rootSkillAttrs(offRoot1, "菲娜3溯")).toEqual([2, 0, 1])
    })

    it("无累积口径：只开 4 根源时层数不按 2 根源提升（2 根源独立开关）", () => {
        const withQ = feinaSettings({
            traceOffRoots: [1, 2, 3, 5, 6],
            buffs: [["菲娜Q", 10]],
        })
        // 2 根源关闭 → 层数 30，4 根源 0.02*30 = 0.6
        expect(
            collectTraceEffects(withQ, "main", { charId: FEINA_ID }).buffs.find(buff => buff.名称 === "菲娜4溯")!.values.技能威力
        ).toBeCloseTo(0.6, 10)
    })

    it("分享序列化往返：主控 / 协战关闭列表保持", () => {
        const settings = feinaSettings({
            buffs: [["菲娜Q", 10]],
            traceOffRoots: [2],
            team1: FEINA_ID,
            team1Weapon: 10302,
            assist1: {
                ...createDefaultAssistSideSettings(),
                traceOffRoots: [1],
                baseName: skillName(1),
                enabled: true,
            },
        })
        const restored = normalizeCharSettings(JSON.parse(serializeCharSettingsForShare(settings)))
        expect(restored.traceOffRoots).toEqual([2])
        expect(restored.assist1.traceOffRoots).toEqual([1])
    })

    it("跨侧根源卡按受益侧（主控）上下文求值：协战菲娜 1 根源", () => {
        const base = {
            traceOffRoots: ALL_OFF,
            team1: FEINA_ID,
            team1Weapon: 10302,
            assist1: {
                ...createDefaultAssistSideSettings(),
                traceOffRoots: [],
                baseName: skillName(1),
                enabled: true,
            },
        }
        const withQ = feinaSettings({ ...base, buffs: [["菲娜Q", 12]] })
        const card = buildTraceRootCards(withQ, "assist1", { charId: LISE_ID }).find(item => item.root === 1)!
        expect(card.conditionMet).toBe(true)
        expect(card.contextSide).toBe("main")
        // 穿透是表达式属性：卡片与注入 BUFF 携带同一条表达式原文
        expect(card.attrs.属性穿透).toBe("0.06*近战::追伤种类!")
        const injected = collectTraceEffects(withQ, "main", { charId: LISE_ID }).buffs.find(buff => buff.名称 === "菲娜1溯")!
        expect(injected.dynamicAttr.属性穿透).toBe(card.attrs.属性穿透)

        const withoutQ = feinaSettings({ ...base })
        const closed = buildTraceRootCards(withoutQ, "assist1", { charId: LISE_ID }).find(item => item.root === 1)!
        expect(closed.conditionMet).toBe(false)
        expect(closed.note).toBe("菲娜Q")
        expect(cardNumAttr(closed, "属性穿透")).toBe(0)
    })

    it("协战侧关闭根源后不再向主控注入团队效果", () => {
        const settings = feinaSettings({
            traceOffRoots: ALL_OFF,
            buffs: [["菲娜Q", 12]],
            team1: FEINA_ID,
            team1Weapon: 10302,
            assist1: {
                ...createDefaultAssistSideSettings(),
                traceOffRoots: [],
                baseName: skillName(1),
                enabled: true,
            },
        })
        expect(collectTraceEffects(settings, "main", { charId: LISE_ID }).buffs.some(buff => buff.名称 === "菲娜1溯")).toBe(true)
        const closed = { ...settings, assist1: { ...settings.assist1, traceOffRoots: [1] } }
        expect(collectTraceEffects(closed, "main", { charId: LISE_ID }).buffs.some(buff => buff.名称 === "菲娜1溯")).toBe(false)
    })

    it("根源卡片：每个根源一张（含关闭根源），收益数值按当前激活集合求值", () => {
        const settings = feinaSettings({
            buffs: [
                ["菲娜Q", 10],
                ["菲娜被动(自身)", 1],
                ["菲娜被动(团队)", 1],
            ],
            traceOffRoots: [2],
        })
        const cards = buildTraceRootCards(settings, "main", { charId: FEINA_ID })
        expect(cards.map(card => card.root)).toEqual([1, 2, 3, 4, 5, 6])
        expect(cards[1].active).toBe(false)
        // 2 根源是层数 / 规则载体：无直接 attrs
        expect(cards[1].attrs).toEqual({})
        expect(cardNumAttr(cards[2], "E技能等级")).toBe(2)
        expect(cardNumAttr(cards[2], "P技能等级")).toBe(1)
        expect(cardNumAttr(cards[3], "技能威力")).toBeCloseTo(0.6, 10)
        expect(cardNumAttr(cards[4], "Q技能等级")).toBe(2)
        expect(cardNumAttr(cards[4], "P技能等级")).toBe(1)
        expect(cardNumAttr(cards[5], "暴击")).toBeCloseTo(1.2, 10)

        // 未持有 Q 追加伤害：1 根源条件不满足，不产出数值
        const withoutQ = buildTraceRootCards(feinaSettings({ traceOffRoots: [2] }), "main", { charId: FEINA_ID })
        expect(withoutQ[0].conditionMet).toBe(false)
        expect(withoutQ[0].note).toBe("菲娜Q")
        expect(cardNumAttr(withoutQ[0], "属性穿透")).toBe(0)
        // 未配置的协战侧不产出卡片
        expect(buildTraceRootCards(settings, "assist1", { charId: FEINA_ID })).toEqual([])
    })
})

describe("溯源等级与覆盖率", () => {
    const berenika = charMap.get("贝蕾妮卡")!
    const BERENIKA_ID = berenika.id

    /** 贝蕾妮卡主控配置：可指定层数设置 */
    function berenikaSettings(patch: Partial<CharSettings> = {}): CharSettings {
        return normalizeCharSettings({
            ...createDefaultCharSettings(),
            meleeWeapon: 10206,
            rangedWeapon: 20102,
            auraMod: 0,
            baseName: berenika.技能[1].名称,
            ...patch,
        })
    }

    /** 某根源派生 BUFF 的数值 */
    function rootValues(settings: CharSettings, name: string) {
        return traceBuff(settings, BERENIKA_ID, name)?.values
    }

    /** 某根源卡片 */
    function rootCard(settings: CharSettings, root: number) {
        return buildTraceRootCards(settings, "main", { charId: BERENIKA_ID }).find(card => card.root === root)!
    }

    it("派生表保留每层数值与 mx：1 根源 0.08/层 × 3 层，默认满层 0.24", () => {
        const effect = getTraceEffects(BERENIKA_ID).find(item => item.grade === 1)!
        expect(effect.mx).toBe(3)
        expect(effect.attrs).toEqual({ 技能效益: 0.08 })
        expect(rootValues(berenikaSettings(), "贝蕾妮卡1溯")!.技能效益).toBeCloseTo(0.24, 10)
        expect(rootCard(berenikaSettings(), 1)).toMatchObject({ mx: 3, level: 3, coverage: 1 })
        expect(cardNumAttr(rootCard(berenikaSettings(), 1), "技能效益")).toBeCloseTo(0.24, 10)
    })

    it("等级缩放：level 1 → 0.08，level 2 → 0.16；覆盖率 0.5 × level 3 → 0.12", () => {
        expect(rootValues(berenikaSettings({ traceStacks: [[1, 1]] }), "贝蕾妮卡1溯")!.技能效益).toBeCloseTo(0.08, 10)
        expect(rootValues(berenikaSettings({ traceStacks: [[1, 2]] }), "贝蕾妮卡1溯")!.技能效益).toBeCloseTo(0.16, 10)
        expect(rootValues(berenikaSettings({ traceStacks: [[1, 3, 0.5]] }), "贝蕾妮卡1溯")!.技能效益).toBeCloseTo(0.12, 10)

        const card = rootCard(berenikaSettings({ traceStacks: [[1, 2]] }), 1)
        expect(card).toMatchObject({ level: 2, coverage: 1 })
        expect(cardNumAttr(card, "技能效益")).toBeCloseTo(0.16, 10)
        const half = rootCard(berenikaSettings({ traceStacks: [[1, 3, 0.5]] }), 1)
        expect(half).toMatchObject({ level: 3, coverage: 0.5 })
        expect(cardNumAttr(half, "技能效益")).toBeCloseTo(0.12, 10)
    })

    it("无 mx 的固定效果：等级恒 1，仅覆盖率生效", () => {
        const leveled = berenikaSettings({ traceStacks: [[2, 4]] })
        expect(rootValues(leveled, "贝蕾妮卡2溯")!.增伤).toBeCloseTo(0.3, 10)
        expect(rootCard(leveled, 2)).toMatchObject({ mx: 1, level: 1, coverage: 1 })
        const half = berenikaSettings({ traceStacks: [[2, 4, 0.5]] })
        expect(rootValues(half, "贝蕾妮卡2溯")!.增伤).toBeCloseTo(0.15, 10)
        expect(rootCard(half, 2)).toMatchObject({ mx: 1, level: 1, coverage: 0.5 })
    })

    it("关闭的根源保留 level / coverage，重新打开后恢复缩放", () => {
        const closed = berenikaSettings({ traceOffRoots: [1], traceStacks: [[1, 2, 0.5]] })
        expect(rootCard(closed, 1)).toMatchObject({ active: false, level: 2, coverage: 0.5 })
        expect(collectTraceEffects(closed, "main", { charId: BERENIKA_ID }).buffs.some(buff => buff.名称 === "贝蕾妮卡1溯")).toBe(false)
        const reopened = { ...closed, traceOffRoots: [] }
        expect(rootValues(reopened, "贝蕾妮卡1溯")!.技能效益).toBeCloseTo(0.08, 10)
    })

    it("数组属性按等级取档 × 覆盖率（煜明 7 溯 属性穿透 [0, 0.2, 0.2]）", () => {
        const yuming = charMap.get("煜明")!.id
        const settings = (stacks?: [number, number, number?][]) =>
            normalizeCharSettings({
                ...createDefaultCharSettings(),
                meleeWeapon: 10206,
                rangedWeapon: 20102,
                auraMod: 0,
                baseName: charMap.get(yuming)!.技能[1].名称,
                ...(stacks ? { traceStacks: stacks } : {}),
            })
        const value = (s: CharSettings) =>
            collectTraceEffects(s, "main", { charId: yuming }).buffs.find(buff => buff.名称 === "煜明7溯")?.values.属性穿透 ?? 0
        // 默认满层（mx = 数组长度按手写条目）：level 3 → 0.2
        expect(value(settings())).toBeCloseTo(0.2, 10)
        // level 1 → 第一档 0
        expect(value(settings([[7, 1]]))).toBe(0)
        // level 2 → 第二档 0.2；覆盖率 0.5 → 0.1
        expect(value(settings([[7, 2, 0.5]]))).toBeCloseTo(0.1, 10)
    })

    it("traceStacks 归一化：去重取最后、升序、越界 / 非法丢弃，等级钳 1..99、覆盖率钳 0..1 保留 6 位", () => {
        expect(normalizeTraceStacks([[3, 2], [1, 5], [1, 2], [9, 1], [2.7, 3.2], ["x", 1], [4, Number.NaN], "bad"], BERENIKA_ID)).toEqual([
            [1, 2],
            [3, 3],
        ])
        expect(
            normalizeTraceStacks(
                [
                    [1, 0],
                    [2, 999],
                ],
                BERENIKA_ID
            )
        ).toEqual([
            [1, 1],
            [2, 99],
        ])
        expect(
            normalizeTraceStacks(
                [
                    [1, 1, 0.123456789],
                    [2, 1, 1],
                    [3, 1, 2],
                    [4, 1, -1],
                ],
                BERENIKA_ID
            )
        ).toEqual([
            [1, 1, 0.123457],
            [2, 1],
            [3, 1],
            [4, 1, 0],
        ])
        expect(normalizeTraceStacks(undefined, BERENIKA_ID)).toEqual([])
        expect(resolveTraceStackValue([[1, 2, 0.5]], 1, 3)).toEqual({ level: 2, coverage: 0.5 })
        expect(resolveTraceStackValue(undefined, 1, 3)).toEqual({ level: 3, coverage: 1 })
        expect(resolveTraceStackValue([[1, 99]], 1, 3)).toEqual({ level: 3, coverage: 1 })
    })

    it("写入等级 / 覆盖率：保留另一维，缺省条目按 mx 建档，覆盖率 1 时省第三项", () => {
        expect(setTraceStackLevel({ traceStacks: [[1, 2, 0.5]] }, 1, 3, BERENIKA_ID)).toEqual([[1, 3, 0.5]])
        expect(setTraceStackCoverage({ traceStacks: [[1, 2]] }, 1, 0.25, BERENIKA_ID)).toEqual([[1, 2, 0.25]])
        expect(setTraceStackCoverage({ traceStacks: [] }, 1, 0.5, BERENIKA_ID)).toEqual([[1, 3, 0.5]])
        expect(setTraceStackCoverage({ traceStacks: [[1, 2, 0.5]] }, 1, 1, BERENIKA_ID)).toEqual([[1, 2]])
    })

    it("存档 / 分享往返：主控省略空设置，协战侧完整携带", () => {
        const settings = berenikaSettings({
            traceStacks: [
                [1, 1],
                [2, 1, 0.5],
            ],
        })
        const restored = normalizeCharSettings(JSON.parse(serializeCharSettings(settings)))
        expect(restored.traceStacks).toEqual([
            [1, 1],
            [2, 1, 0.5],
        ])

        const empty = JSON.parse(serializeCharSettings(berenikaSettings()))
        expect(empty.traceStacks).toBeUndefined()
        expect(normalizeCharSettings(empty).traceStacks).toEqual([])

        const assist = normalizeCharSettings({
            ...createDefaultCharSettings(),
            team1: BERENIKA_ID,
            team1Weapon: 10302,
            assist1: {
                ...createDefaultAssistSideSettings(),
                baseName: berenika.技能[0].名称,
                traceStacks: [
                    [1, 2],
                    [4, 1, 0.5],
                ],
            },
        })
        expect(assist.assist1.traceStacks).toEqual([
            [1, 2],
            [4, 1, 0.5],
        ])
        const shared = normalizeCharSettings(JSON.parse(serializeCharSettingsForShare(assist)))
        expect(shared.assist1.traceStacks).toEqual([
            [1, 2],
            [4, 1, 0.5],
        ])
        const assistEffects = collectTraceEffects(assist, "assist1", { charId: BERENIKA_ID })
        expect(assistEffects.buffs.find(buff => buff.名称 === "贝蕾妮卡1溯")!.values.技能效益).toBeCloseTo(0.16, 10)
    })
})

describe("溯源规则与字段覆盖", () => {
    /** 黎瑟主控配置：可指定手动 BUFF / 协战；主控自身溯源默认关闭，隔离菲娜联动 */
    function liseSettings(patch: Partial<CharSettings> = {}): CharSettings {
        const lise = charMap.get("黎瑟")!
        return normalizeCharSettings({
            ...createDefaultCharSettings(),
            baseName: lise.技能?.[1]?.名称 ?? "",
            meleeWeapon: 10206,
            rangedWeapon: 20102,
            auraMod: 0,
            traceOffRoots: ALL_OFF,
            ...patch,
        })
    }

    /** 黎瑟主控 + 全溯源菲娜协战 */
    function feinaTeam(patch: Partial<CharSettings> = {}): CharSettings {
        return liseSettings({
            buffs: [
                ["菲娜Q", 10],
                ["菲娜被动(团队)", 1],
            ],
            team1: FEINA_ID,
            team1Weapon: 20509,
            assist1: {
                ...createDefaultAssistSideSettings(),
                enabled: true,
                baseName: skillName(1),
            },
            ...patch,
        })
    }

    it("菲娜 2 溯源规则：开启时把 菲娜被动(团队) 覆盖为 0.45、关闭 2 根源回落到 0.30", () => {
        const settings = feinaSettings({
            buffs: [
                ["菲娜Q", 10],
                ["菲娜被动(团队)", 1],
                ["菲娜被动(自身)", 1],
            ],
        })
        const open = createCharBuildFromSettings(FEINA_ID, settings)
        expect(open.buffs.find(buff => buff.名称 === "菲娜被动(团队)")!.values.增伤).toBeCloseTo(0.45, 10)
        // 覆盖只改字段：同名条目仍只有一条
        expect(open.buffs.filter(buff => buff.名称 === "菲娜被动(团队)")).toHaveLength(1)

        const closed = createCharBuildFromSettings(FEINA_ID, { ...settings, traceOffRoots: [2] })
        expect(closed.buffs.find(buff => buff.名称 === "菲娜被动(团队)")!.values.增伤).toBeCloseTo(0.3, 10)
        // 规则所属根源关闭：不产出覆盖
        expect(collectTraceEffects({ ...settings, traceOffRoots: [2] }, "main", { charId: FEINA_ID }).buffOverrides).toEqual([])
        // 团队 / 自身各一条规则：受益侧都持有目标 BUFF
        expect(collectTraceEffects(settings, "main", { charId: FEINA_ID }).buffOverrides).toHaveLength(2)
    })

    it("菲娜 2 溯源规则：菲娜被动(自身) 光追伤按 45 层，关闭 2 根源按 30 层", () => {
        const settings = feinaSettings({ buffs: [["菲娜被动(自身)", 1]] })
        const open = createCharBuildFromSettings(FEINA_ID, settings)
        const closed = createCharBuildFromSettings(FEINA_ID, { ...settings, traceOffRoots: [2] })
        const readValue = (build: ReturnType<typeof createCharBuildFromSettings>) => {
            const buff = build.buffs.find(item => item.名称 === "菲娜被动(自身)")!
            return build.prepareBuff(buff).values.光属性追伤
        }
        // 探针按同一构筑上下文求值（每层倍率受 4 溯技能威力影响，2 根源关闭时同步回落）
        const expectedValue = (build: ReturnType<typeof createCharBuildFromSettings>, layers: number) => {
            const probe = new LeveledBuff(
                {
                    名称: "探针",
                    attr: {
                        光属性追伤: `(坏巫师最怕阳光了::永续追加伤害倍率 + ${layers}*坏巫师最怕阳光了::[梦笔生花]每层追加伤害倍率)`,
                    },
                },
                1
            )
            return build.prepareBuff(probe).values.光属性追伤
        }
        expect(readValue(open)).toBeCloseTo(expectedValue(open, 45), 10)
        expect(readValue(closed)).toBeCloseTo(expectedValue(closed, 30), 10)
        // 45 层高于 30 层
        expect(readValue(open)).toBeGreaterThan(readValue(closed))
    })

    it("跨角色：协战菲娜全开时把主控 菲娜被动(团队) 覆盖为 0.45，穿透 0.24；未持有则不覆盖", () => {
        const settings = feinaTeam()
        const build = createCharBuildFromSettings(LISE_ID, settings)
        const team = build.buffs.find(buff => buff.名称 === "菲娜被动(团队)")!
        expect(team.values.增伤).toBeCloseTo(0.45, 10)
        expect(build.calculateAttributes().属性穿透).toBeCloseTo(0.24, 10)
        const overrides = collectTraceEffects(settings, "main", { charId: LISE_ID }).buffOverrides
        expect(overrides).toEqual([expect.objectContaining({ target: "菲娜被动(团队)", ownerSide: "assist1", grade: 2 })])

        // 主控未持有目标 BUFF：不产生覆盖（穿透仍由 1 溯源提供）
        const withoutTeam = feinaTeam({ buffs: [["菲娜Q", 10]] })
        expect(collectTraceEffects(withoutTeam, "main", { charId: LISE_ID }).buffOverrides).toEqual([])
        expect(createCharBuildFromSettings(LISE_ID, withoutTeam).calculateAttributes().属性穿透).toBeCloseTo(0.24, 10)
    })

    it("TS / wasm 一致：请求副本移除被覆盖的手动 BUFF，载荷携带同名覆盖后 BUFF", () => {
        const settings = feinaTeam()
        const payload = buildWasmTranscendPayload(LISE_ID, settings)!
        const carried = payload.main.buffs.find(buff => buff.data.名称 === "菲娜被动(团队)")!
        expect(carried.data.attr?.增伤).toBeCloseTo(0.45, 10)
        // 协战载荷不含主控持有的目标 BUFF
        expect(payload.assist1?.buffs.some(buff => buff.data.名称 === "菲娜被动(团队)")).toBe(false)

        const request = withWasmTranscendPayload(LISE_ID, settings)
        expect(request.buffs.map(([name]) => name)).not.toContain("菲娜被动(团队)")
        expect(request.buffs.map(([name]) => name)).toContain("菲娜Q")
        // 原配置不被修改
        expect(settings.buffs.map(([name]) => name)).toContain("菲娜被动(团队)")

        // TS 构筑同值
        const build = createCharBuildFromSettings(LISE_ID, settings)
        const tsValue = build.buffs.find(buff => buff.名称 === "菲娜被动(团队)")!.values.增伤
        expect(new LeveledBuff(carried.data, carried.level).values.增伤).toBeCloseTo(tsValue, 10)
    })

    it("协战菲娜关闭 2 根源：主控 菲娜被动(团队) 回落 0.30", () => {
        const base = feinaTeam()
        const teamValue = (settings: CharSettings) =>
            createCharBuildFromSettings(LISE_ID, settings).buffs.find(buff => buff.名称 === "菲娜被动(团队)")!.values.增伤
        expect(teamValue(base)).toBeCloseTo(0.45, 10)
        const closed = { ...base, assist1: { ...base.assist1!, traceOffRoots: [2] } }
        expect(teamValue(closed)).toBeCloseTo(0.3, 10)
    })

    it("wasm parity：菲娜被动(自身) 表达式覆盖按 45 层求值，团队覆盖保留覆盖率", () => {
        const settings = feinaSettings({
            buffs: [
                ["菲娜Q", 10],
                ["菲娜被动(团队)", 1, 0.5],
                ["菲娜被动(自身)", 1],
            ],
        })
        const build = createCharBuildFromSettings(FEINA_ID, settings)
        const payload = buildWasmTranscendPayload(FEINA_ID, settings)!

        // 团队 BUFF：覆盖后字段 + 覆盖率 0.5 进入载荷，与 TS 同值
        const carriedTeam = payload.main.buffs.find(buff => buff.data.名称 === "菲娜被动(团队)")!
        expect(carriedTeam.data.attr?.增伤).toBeCloseTo(0.45, 10)
        expect(carriedTeam.coverage).toBe(0.5)
        const carriedTeamBuff = new LeveledBuff(carriedTeam.data, carriedTeam.level)
        carriedTeamBuff.coverage = carriedTeam.coverage ?? 1
        const tsTeam = build.buffs.find(buff => buff.名称 === "菲娜被动(团队)")!
        expect(carriedTeamBuff.values.增伤).toBeCloseTo(tsTeam.values.增伤, 10)

        // 自身 BUFF：表达式按 45 层覆盖，等级取 P 有效等级
        const carriedSelf = payload.main.buffs.find(buff => buff.data.名称 === "菲娜被动(自身)")!
        expect(String(carriedSelf.data.attr?.光属性追伤)).toContain("45*")
        expect(carriedSelf.level).toBe(build.skillLevel[2])
        const tsSelf = build.buffs.find(buff => buff.名称 === "菲娜被动(自身)")!
        expect(build.prepareBuff(new LeveledBuff(carriedSelf.data, carriedSelf.level)).values.光属性追伤).toBeCloseTo(
            build.prepareBuff(tsSelf).values.光属性追伤,
            10
        )

        // 请求副本移除两条被覆盖的手动条目
        expect(withWasmTranscendPayload(FEINA_ID, settings).buffs.map(([name]) => name)).toEqual(["菲娜Q"])
    })

    it("applyTraceBuffOverrides：字段覆盖保留名称 / 等级 / 覆盖率 / 挂载点，未命中返回原实例", () => {
        const original = new LeveledBuff({ 名称: "同名特效", attr: { 增伤: 0.1 }, mx: 10 }, 3)
        original.pt = "Mod"
        original.pid = 42
        original.coverage = 0.5
        const [next] = applyTraceBuffOverrides([original], [{ target: "同名特效", attrs: { 增伤: 0.4 } }])
        expect(next).not.toBe(original)
        expect(next.名称).toBe("同名特效")
        expect(next.等级).toBe(3)
        expect(next.coverage).toBe(0.5)
        expect(next.pt).toBe("Mod")
        expect(next.pid).toBe(42)
        expect(next._originalBuffData.attr?.增伤).toBeCloseTo(0.4, 10)

        const untouched = new LeveledBuff({ 名称: "其他", attr: { 增伤: 0.2 } }, 1)
        expect(applyTraceBuffOverrides([untouched], [{ target: "同名特效", attrs: { 增伤: 0.4 } }])[0]).toBe(untouched)
        expect(applyTraceBuffOverrides([untouched], [])[0]).toBe(untouched)
    })

    it("派生 BUFF 命名与合并：每个来源侧 + 根源一条 `角色N溯`，技能等级三键并入 3/5 溯", () => {
        const settings = feinaSettings({
            buffs: [
                ["菲娜Q", 10],
                ["菲娜被动(自身)", 1],
            ],
        })
        const effects = collectTraceEffects(settings, "main", { charId: FEINA_ID })
        expect(effects.buffs.map(buff => buff.名称).sort()).toEqual(["菲娜1溯", "菲娜3溯", "菲娜4溯", "菲娜5溯", "菲娜6溯"])
        expect(effects.buffs.every(buff => buff.source?.kind === "trace")).toBe(true)
        expect(effects.buffs.map(buff => buff.source?.stackKey)).toEqual([
            "trace:main:1801:1",
            "trace:main:1801:3",
            "trace:main:1801:4",
            "trace:main:1801:5",
            "trace:main:1801:6",
        ])
        // 纯层数 / 纯规则根源不生成空展示行；3/5 溯携带技能等级三键；
        // 1 溯穿透是表达式属性（values 在构筑求值前为空，动态表达式在 dynamicAttr 里）
        expect(effects.buffs.some(buff => Object.keys(buff.values).length === 0 && Object.keys(buff.dynamicAttr).length === 0)).toBe(false)
        expect(effects.buffs.find(buff => buff.名称 === "菲娜3溯")!.values).toEqual({ E技能等级: 2, P技能等级: 1 })
        expect(effects.buffs.find(buff => buff.名称 === "菲娜5溯")!.values).toEqual({ Q技能等级: 2, P技能等级: 1 })
        expect(effects.buffs.some(buff => buff.名称 === "梦笔生花层数上限 30→45")).toBe(false)
    })
})

describe("手写 BUFF 派生（固定键复用）", () => {
    it("固定键隐藏与归属判定：`{角色名}{N}溯` 且归属本角色", () => {
        expect(isHiddenLegacyTraceBuff("菲娜4溯")).toBe(true)
        expect(isHiddenLegacyTraceBuff("卡嘉2溯")).toBe(true)
        expect(isHiddenLegacyTraceBuff("扶疏被动(4溯)")).toBe(false)
        expect(isHiddenLegacyTraceBuff("扶疏Q")).toBe(false)
        // 数据表不存在的名称不隐藏
        expect(isHiddenLegacyTraceBuff("菲娜3溯")).toBe(false)
    })

    it("卡嘉 2 溯：表达式经固定键复用进派生 BUFF 与卡片", () => {
        const kajia = charMap.get("卡嘉")!.id
        const effect = getTraceEffects(kajia).find(item => item.grade === 2)!
        expect(effect.attrs?.技能独立增伤).toBe("min(0.3,远程::多重!*0.06)")

        const settings = normalizeCharSettings({
            ...createDefaultCharSettings(),
            meleeWeapon: 10206,
            rangedWeapon: 20102,
            auraMod: 0,
            baseName: charMap.get(kajia)!.技能[1].名称,
        })
        // 派生 BUFF 携带表达式原文（构筑求值期按远程多重实时结算）
        const buff = collectTraceEffects(settings, "main", { charId: kajia }).buffs.find(item => item.名称 === "卡嘉2溯")!
        expect(buff.dynamicAttr.技能独立增伤).toContain("多重")
        // 根源卡片同样携带表达式（展示层按 BUFF 口径求值 / 展示）
        const card = buildTraceRootCards(settings, "main", { charId: kajia }).find(item => item.root === 2)!
        expect(card.attrs.技能独立增伤).toBe("min(0.3,远程::多重!*0.06)")
    })

    it("达芙涅 1 / 6 根源：精确表建模团队增伤 0.1 + 0.07×3，合计 0.31", () => {
        const dafune = charMap.get("达芙涅")!.id
        const settings = normalizeCharSettings({
            ...createDefaultCharSettings(),
            meleeWeapon: 10206,
            rangedWeapon: 20102,
            auraMod: 0,
            baseName: charMap.get(dafune)!.技能[1].名称,
        })
        const effects = collectTraceEffects(settings, "main", { charId: dafune })
        const gain = (name: string) => effects.buffs.find(buff => buff.名称 === name)?.values.增伤 ?? 0
        expect(gain("达芙涅1溯")).toBeCloseTo(0.1, 10)
        expect(gain("达芙涅6溯")).toBeCloseTo(0.21, 10)
        expect(gain("达芙涅1溯") + gain("达芙涅6溯")).toBeCloseTo(0.31, 10)
    })

    it("队友范围派生：`条件.队友 = all` 的条目跨侧注入（莉莉蔻 2 溯 / 扶疏 1 溯）", () => {
        const likou = charMap.get("莉莉蔻")!.id
        const fushu = charMap.get("扶疏")!.id
        expect(getTraceEffects(likou).find(effect => effect.grade === 2)?.target).toBe("all-teammates")
        expect(getTraceEffects(fushu).find(effect => effect.grade === 1)?.target).toBe("all-teammates")

        const lise = charMap.get("黎瑟")!
        const settings = normalizeCharSettings({
            ...createDefaultCharSettings(),
            baseName: lise.技能?.[1]?.名称 ?? "",
            meleeWeapon: 10206,
            rangedWeapon: 20102,
            auraMod: 0,
            traceOffRoots: ALL_OFF,
            team1: likou,
            team1Weapon: 10302,
            team2: fushu,
            team2Weapon: 10302,
            assist1: { ...createDefaultAssistSideSettings(), enabled: true, baseName: charMap.get(likou)!.技能[1].名称 },
            assist2: { ...createDefaultAssistSideSettings(), enabled: true, baseName: charMap.get(fushu)!.技能[1].名称 },
        })
        const effects = collectTraceEffects(settings, "main", { charId: LISE_ID })
        expect(effects.buffs.find(buff => buff.名称 === "莉莉蔻2溯")?.values.属性穿透).toBeCloseTo(0.2, 10)
        expect(effects.buffs.find(buff => buff.名称 === "扶疏1溯")?.values.技能无视防御).toBeCloseTo(0.3, 10)
    })

    it("松露与榛子 2 溯 / 煜明 4 溯固定键复用表达式；黎瑟·浴火 2 溯由精确表覆盖", () => {
        const songlu = charMap.get("松露与榛子")!.id
        const effect = getTraceEffects(songlu).find(item => item.grade === 2)!
        expect(effect.target).toBe("all-teammates")
        expect(String(effect.attrs?.固定攻击)).toContain("松露与榛子::生命")

        const yuming = charMap.get("煜明")!.id
        expect(String(getTraceEffects(yuming).find(item => item.grade === 4)?.attrs?.雷属性追伤)).toContain("技能威力")
        const liseFire = charMap.get("黎瑟·浴火")!.id
        // 精确条目与同根源手写条目冲突时以精确表为准（手写条目数值失真）
        expect(String(getTraceEffects(liseFire).find(item => item.grade === 2)?.attrs?.技能独立增伤)).toContain("技能速度")
    })
})
