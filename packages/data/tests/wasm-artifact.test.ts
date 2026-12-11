import { readFile } from "node:fs/promises"
import { describe, expect, it } from "vitest"
import { createCharBuildFromSettings } from "../CharBuildHelper"
import { type CharSettings, createDefaultCharSettings, normalizeCharSettings } from "../charSettings"
import { charMap } from "../d"
import { buildWasmTranscendPayload, withWasmTranscendPayload } from "../transcend-wasm"
import {
    getTranscendSlotType,
    type TranscendEquippedGear,
    type TranscendGearAffixRoll,
    type TranscendGearItemConfig,
} from "../transcendGear"

/**
 * wasm 产物过期校验：读取仓库内 `apps/web/public/wasm/dob_calc_core.wasm`，
 * 跑三键来源（装备 / 溯源 / 自定义 BUFF）并把 targetValue / 三键面板与 TS 对比。
 */

const WASM_URL = new URL("../../../apps/web/public/wasm/dob_calc_core.wasm", import.meta.url)
const MODULES_URL = new URL("../../../crates/dob-calc-core/tests/fixtures/modules.json", import.meta.url)

/** 叠层表达式缩放探针：黎瑟·浴火被动（mx 6）按单层值 × 等级缩放是重构引入的新语义，
 * 旧产物（表达式只乘覆盖率）会把层数收益放大 mx 倍，行为级测试比字符串标记更可靠。 */

/** wasm 导出。 */
interface WasmExports {
    memory: WebAssembly.Memory
    dobcc_alloc(size: number): number
    dobcc_dealloc(ptr: number, size: number): void
    dobcc_open_session(ptr: number, len: number): bigint | number
    dobcc_evaluate(session: bigint | number, reqPtr: number, reqLen: number, outLenPtr: number): number
    dobcc_autobuild(session: bigint | number, reqPtr: number, reqLen: number, outLenPtr: number): number
    dobcc_close_session(session: bigint | number): void
}

interface Envelope {
    ok: boolean
    error?: string
    result?: {
        targetValue?: number
        attributes?: Record<string, number>
        error?: string | null
    }
}

/**
 * 在真实 wasm 上批量求值请求。
 * @param requests 求值请求（`{charId, settings}`）
 * @returns 每次求值的响应信封
 */
async function evaluateWithWasm(requests: readonly { charId: number; settings: CharSettings }[]): Promise<Envelope[]> {
    // Rust 长任务经 env.dobcc_log 推送进度；本测试只校验求值，忽略日志
    const { instance } = await WebAssembly.instantiate(await readFile(WASM_URL), { env: { dobcc_log: () => {} } })
    const wasm = instance.exports as unknown as WasmExports
    const encoder = new TextEncoder()
    const decoder = new TextDecoder()
    const copyIn = (bytes: Uint8Array) => {
        const ptr = wasm.dobcc_alloc(bytes.length)
        new Uint8Array(wasm.memory.buffer).set(bytes, ptr)
        return ptr
    }
    const modulesBytes = await readFile(MODULES_URL)
    const modulesPtr = copyIn(modulesBytes)
    const session = wasm.dobcc_open_session(modulesPtr, modulesBytes.length)
    wasm.dobcc_dealloc(modulesPtr, modulesBytes.length)
    expect(session).toBeTruthy()
    try {
        return requests.map(request => {
            const bytes = encoder.encode(JSON.stringify(request))
            const reqPtr = copyIn(bytes)
            const lenPtr = wasm.dobcc_alloc(8)
            new Uint8Array(wasm.memory.buffer).fill(0, lenPtr, lenPtr + 8)
            const outPtr = wasm.dobcc_evaluate(session, reqPtr, bytes.length, lenPtr)
            const outLen = new DataView(wasm.memory.buffer).getUint32(lenPtr, true)
            const outBytes = new Uint8Array(wasm.memory.buffer).slice(outPtr, outPtr + outLen)
            wasm.dobcc_dealloc(reqPtr, bytes.length)
            wasm.dobcc_dealloc(lenPtr, 8)
            if (outPtr) wasm.dobcc_dealloc(outPtr, outLen)
            return JSON.parse(decoder.decode(outBytes)) as Envelope
        })
    } finally {
        wasm.dobcc_close_session(session)
    }
}

/** 角色技能名（数据表 `Skill.名称` 为可选字段） */
function skillName(charId: number, index: number): string {
    const name = charMap.get(charId)?.技能?.[index]?.名称
    if (!name) throw new Error(`角色 ${charId} 缺少第 ${index} 个技能`)
    return name
}

/** 一件单词条升华装备（默认最低档位、无养成） */
function gear(slotId: number, affixId: number): TranscendEquippedGear {
    return {
        slotId,
        item: {
            kind: "normal",
            slotType: getTranscendSlotType(slotId),
            rarityId: 5,
            affixes: [{ affixId, rollLevel: 1, masterworkLevel: 0, ancient: false, finalMasterwork: false }],
            craft: { masterworkLevel: 0, temperingCount: 0, enchantCount: 0 },
        },
    }
}

/** 基础配置：关闭溯源，隔离三键来源 */
function baseSettings(charId: number, target: string): CharSettings {
    const settings = createDefaultCharSettings()
    settings.baseName = skillName(charId, 1)
    settings.charSkillLevel = [10, 10, 10]
    settings.traceOffRoots = [1, 2, 3, 4, 5, 6, 7]
    settings.meleeWeapon = 10302
    settings.rangedWeapon = 20601
    settings.auraMod = 0
    settings.targetFunction = target
    return normalizeCharSettings(settings)
}

describe("wasm 产物（三键技能等级）", () => {
    it("叠层表达式按单层值 × 等级缩放（旧产物表达式只乘覆盖率，未重建会被抓到）", async () => {
        const lise = 4103 // 黎瑟·浴火
        // 黎瑟·浴火被动 mx 6：单层值随被动等级求值，层数由 BUFF 等级控制；
        // 等级 2 的加成是单层的 2 倍，等级 6 是 6 倍——旧产物（只乘覆盖率）给不出等级缩放
        const make = (level: number) =>
            normalizeCharSettings({
                ...createDefaultCharSettings(),
                baseName: "迸发射击",
                charSkillLevel: [10, 10, 10],
                meleeWeapon: 10302,
                rangedWeapon: 20102,
                auraMod: 0,
                traceOffRoots: [1, 2, 3, 4, 5, 6, 7],
                targetFunction: "伤害",
                buffs: [["黎瑟·浴火被动", level]],
            })
        const requests = [make(1), make(2), make(6)].map(settings => ({ charId: lise, settings: withWasmTranscendPayload(lise, settings) }))
        const envelopes = await evaluateWithWasm(requests)
        for (const [index, settings] of [make(1), make(2), make(6)].entries()) {
            const envelope = envelopes[index]
            expect(envelope.ok, envelope.error).toBe(true)
            expect(envelope.result?.error ?? "").toBe("")
            const tsValue = createCharBuildFromSettings(lise, settings)!.calculate()
            const wasmValue = envelope.result?.targetValue ?? Number.NaN
            const tolerance = Math.max(Math.abs(tsValue) * 1e-9, 1e-9)
            expect(
                Math.abs(wasmValue - tsValue),
                `叠层缩放 lv${settings.buffs[0][1]}: wasm ${wasmValue} vs TS ${tsValue}`
            ).toBeLessThanOrEqual(tolerance)
        }
    }, 120_000)

    it("装备 / 溯源 / 自定义 BUFF 三键来源与 TS 同值", async () => {
        const xierda = charMap.get("希尔妲")!.id
        const feina = charMap.get("菲娜")!.id
        const cases: {
            label: string
            charId: number
            settings: CharSettings
            /** 期望的三键面板（E/Q/P） */
            skillAttrs: [number, number, number]
        }[] = [
            {
                label: "装备技能等级 1038 E+1",
                charId: xierda,
                settings: normalizeCharSettings({
                    ...baseSettings(xierda, "E::伤害"),
                    transcend: {
                        ...createDefaultCharSettings().transcend,
                        enabled: true,
                        mainGear: [gear(3, 101), gear(3, 1038)],
                    },
                }),
                skillAttrs: [1, 0, 0],
            },
            {
                label: "溯源技能等级（菲娜满溯）",
                charId: feina,
                settings: normalizeCharSettings({
                    ...createDefaultCharSettings(),
                    baseName: skillName(feina, 1),
                    meleeWeapon: 10206,
                    rangedWeapon: 20102,
                    auraMod: 0,
                    targetFunction: "Q::伤害",
                }),
                skillAttrs: [2, 2, 2],
            },
            {
                label: "自定义 BUFF Q+5",
                charId: xierda,
                settings: normalizeCharSettings({
                    ...baseSettings(xierda, "Q::伤害"),
                    buffs: [["自定义BUFF", 1]],
                    customBuff: [["Q技能等级", 5]],
                }),
                skillAttrs: [0, 5, 0],
            },
        ]
        const requests = cases.map(item => ({ charId: item.charId, settings: withWasmTranscendPayload(item.charId, item.settings) }))
        const envelopes = await evaluateWithWasm(requests)
        for (let index = 0; index < cases.length; index++) {
            const item = cases[index]
            const envelope = envelopes[index]
            expect(envelope.ok, `${item.label}: ${envelope.error}`).toBe(true)
            expect(envelope.result?.error ?? "", `${item.label} 求值错误`).toBe("")
            const tsValue = createCharBuildFromSettings(item.charId, item.settings)!.calculate()
            const wasmValue = envelope.result?.targetValue ?? Number.NaN
            const tolerance = Math.max(Math.abs(tsValue) * 1e-9, 1e-9)
            expect(Math.abs(wasmValue - tsValue), `${item.label}: wasm ${wasmValue} vs TS ${tsValue}`).toBeLessThanOrEqual(tolerance)
            const keys = ["E技能等级", "Q技能等级", "P技能等级"] as const
            for (let slot = 0; slot < keys.length; slot++) {
                expect(envelope.result?.attributes?.[keys[slot]] ?? 0, `${item.label} ${keys[slot]}`).toBe(item.skillAttrs[slot])
            }
        }
    }, 120_000)
})

describe("wasm 产物（防御乘区条件属性）", () => {
    /** 2007 / 420101 三组探针：真实 settings 下 TS 与 wasm 的 targetValue 逐条一致 */
    const cases = [
        {
            label: "2007 召唤破防",
            charName: "伊薇",
            baseName: "乐园构想",
            slotId: 7,
            affixId: 2007,
            exprs: ["E::[召唤物·战车]技能伤害", "普通攻击::一段伤害"],
        },
        {
            label: "420101 星河破防",
            charName: "煜明",
            baseName: "玉山崩",
            slotId: 2,
            affixId: 420101,
            exprs: ["E::[星河寥落]伤害", "E::[疑星落]伤害", "E::[奔雷]伤害"],
        },
    ]

    it("2007 / 420101 真实 settings 的 TS/wasm 同值", async () => {
        const requests: { charId: number; settings: CharSettings; expr: string }[] = []
        for (const item of cases) {
            const charId = charMap.get(item.charName)!.id
            const settings = normalizeCharSettings({
                ...createDefaultCharSettings(),
                baseName: item.baseName,
                traceOffRoots: [1, 2, 3, 4, 5, 6, 7],
                transcend: {
                    ...createDefaultCharSettings().transcend,
                    enabled: true,
                    mainGear: [gear(item.slotId, item.affixId)],
                },
            })
            for (const expr of item.exprs) requests.push({ charId, settings, expr })
        }
        const envelopes = await evaluateWithWasm(
            requests.map(item => ({
                charId: item.charId,
                settings: withWasmTranscendPayload(item.charId, { ...item.settings, targetFunction: item.expr }),
            }))
        )
        for (let index = 0; index < requests.length; index++) {
            const item = requests[index]
            const envelope = envelopes[index]
            expect(envelope.ok, `${item.expr}: ${envelope.error}`).toBe(true)
            expect(envelope.result?.error ?? "", `${item.expr} 求值错误`).toBe("")
            const tsValue = createCharBuildFromSettings(item.charId, item.settings)!.calculateTargetFunction(undefined, item.expr)
            const wasmValue = envelope.result?.targetValue ?? Number.NaN
            const tolerance = Math.max(Math.abs(tsValue) * 1e-9, 1e-9)
            expect(Math.abs(wasmValue - tsValue), `${item.expr}: wasm ${wasmValue} vs TS ${tsValue}`).toBeLessThanOrEqual(tolerance)
        }
    }, 120_000)
})

describe("wasm 产物（同 id 随机 + 淬炼双行）", () => {
    it("双行载荷含两条同 id 词条，wasm 与 TS 同值", async () => {
        const charId = charMap.get("希尔妲")!.id
        const affixRoll = (affixId: number): TranscendGearAffixRoll => ({
            affixId,
            rollLevel: 1,
            masterworkLevel: 0,
            ancient: false,
            finalMasterwork: false,
        })
        const twinItem: TranscendGearItemConfig = {
            kind: "normal",
            slotType: 3,
            rarityId: 5,
            equipBaseScore: 50,
            affixes: [affixRoll(101), affixRoll(1001), affixRoll(1001)],
            craft: { masterworkLevel: 0, temperingAffixIndex: 2, temperingCount: 1, enchantCount: 0 },
        }
        const settings = normalizeCharSettings({
            ...baseSettings(charId, "伤害"),
            transcend: {
                ...createDefaultCharSettings().transcend,
                enabled: true,
                mainGear: [{ slotId: 3, item: twinItem }],
            },
        })
        // 基础 101 + 随机 1001 + 淬炼 1001：载荷必须带三条（同 id 的两行不被吞并）
        const payload = buildWasmTranscendPayload(charId, settings)!
        expect(payload.main.buffs.filter(buff => buff.data.名称 === "升华装备·手套·攻击")).toHaveLength(3)

        const [envelope] = await evaluateWithWasm([{ charId, settings: withWasmTranscendPayload(charId, settings) }])
        expect(envelope.ok, envelope.error).toBe(true)
        expect(envelope.result?.error ?? "", "求值错误").toBe("")
        const tsValue = createCharBuildFromSettings(charId, settings)!.calculate()
        const wasmValue = envelope.result?.targetValue ?? Number.NaN
        expect(Math.abs(wasmValue - tsValue), `wasm ${wasmValue} vs TS ${tsValue}`).toBeLessThanOrEqual(
            Math.max(Math.abs(tsValue) * 1e-9, 1e-9)
        )
    }, 120_000)
})

describe("wasm 产物（2014 净化涤荡护符 other 跨侧注入）", () => {
    it("协战装备 210002：主控属性穿透 +75%，wasm 与 TS 同值", async () => {
        const mainId = charMap.get("妮弗尔夫人")!.id
        const assistId = charMap.get("莉兹贝尔")!.id
        const base = baseSettings(mainId, "伤害")
        const settings = normalizeCharSettings({
            ...base,
            team1: assistId,
            team1Weapon: 10302,
            assist1: { ...base.assist1, charLevel: 80, charSkillLevel: [10, 10, 10], baseName: skillName(assistId, 1) },
            transcend: { ...base.transcend, enabled: true, assist1Gear: [gear(9, 2014)] },
        })
        const tsAttributes = createCharBuildFromSettings(mainId, settings)!.calculateAttributes()
        const baseline = createCharBuildFromSettings(mainId, {
            ...settings,
            transcend: { ...settings.transcend, assist1Gear: [] },
        })!.calculateAttributes()
        expect(tsAttributes.属性穿透 - (baseline.属性穿透 ?? 0)).toBeCloseTo(0.75, 6)

        const [envelope] = await evaluateWithWasm([{ charId: mainId, settings: withWasmTranscendPayload(mainId, settings) }])
        expect(envelope.ok, envelope.error).toBe(true)
        expect(envelope.result?.error ?? "", "求值错误").toBe("")
        expect(envelope.result?.attributes?.属性穿透 ?? 0).toBeCloseTo(tsAttributes.属性穿透, 6)
    }, 120_000)
})

describe("wasm 产物（装备来源团队 BUFF 自动联动）", () => {
    it("协战装备 51415 全盛·振奋：主控增伤 +20%，wasm 与 TS 同值", async () => {
        const mainId = charMap.get("贝蕾妮卡")!.id
        const assistId = charMap.get("幻景")!.id
        const base = baseSettings(mainId, "伤害")
        const settings = normalizeCharSettings({
            ...base,
            team1: assistId,
            team1Weapon: 20601,
            charMods: [[51415, 10], ...base.charMods.slice(1)],
            assist1: {
                ...base.assist1,
                charLevel: 80,
                charSkillLevel: [10, 10, 10],
                baseName: skillName(assistId, 1),
                charMods: [[51415, 10], ...base.assist1.charMods.slice(1)],
            },
        })
        const baseline = normalizeCharSettings({
            ...settings,
            assist1: { ...settings.assist1, charMods: base.assist1.charMods },
        })
        const tsAttributes = createCharBuildFromSettings(mainId, settings)!.calculateAttributes()
        const baselineAttributes = createCharBuildFromSettings(mainId, baseline)!.calculateAttributes()
        expect((tsAttributes.增伤 ?? 0) - (baselineAttributes.增伤 ?? 0)).toBeCloseTo(0.2, 6)

        const [envelope] = await evaluateWithWasm([{ charId: mainId, settings: withWasmTranscendPayload(mainId, settings) }])
        expect(envelope.ok, envelope.error).toBe(true)
        expect(envelope.result?.error ?? "", "求值错误").toBe("")
        expect(envelope.result?.attributes?.增伤 ?? 0).toBeCloseTo(tsAttributes.增伤 ?? 0, 6)
    }, 120_000)
})

describe("wasm 产物（特效条件勾选）", () => {
    it("关闭不可控条件后 TS 与 wasm 同值", async () => {
        const charId = charMap.get("贝蕾妮卡")!.id
        const settings = normalizeCharSettings({
            ...baseSettings(charId, "伤害"),
            charMods: [[41311, 10], ...baseSettings(charId, "伤害").charMods.slice(1)],
            effectConfig: { "t:m:41311": 0 },
        })
        const tsAttributes = createCharBuildFromSettings(charId, settings)!.calculateAttributes()
        expect(createCharBuildFromSettings(charId, settings)!.charMods[0]?.buff?.等级).toBe(0)

        const [envelope] = await evaluateWithWasm([{ charId, settings }])
        expect(envelope.ok, envelope.error).toBe(true)
        expect(envelope.result?.error ?? "", "求值错误").toBe("")
        expect(envelope.result?.attributes?.攻击 ?? 0).toBeCloseTo(tsAttributes.攻击 ?? 0, 6)
    }, 120_000)

    it("协战侧关闭不可控条件后 TS 与 wasm 同值", async () => {
        const mainId = charMap.get("贝蕾妮卡")!.id
        const assistId = charMap.get("幻景")!.id
        const base = baseSettings(mainId, "协战1::攻击")
        const settings = normalizeCharSettings({
            ...base,
            team1: assistId,
            team1Weapon: 20601,
            assist1: {
                ...base.assist1,
                charLevel: 80,
                charSkillLevel: [10, 10, 10],
                baseName: skillName(assistId, 1),
                charMods: [[41311, 10], ...base.assist1.charMods.slice(1)],
                effectConfig: { "t:m:41311": 0 },
            },
        })
        const enabled = normalizeCharSettings({
            ...settings,
            assist1: { ...settings.assist1, effectConfig: {} },
        })
        const tsValue = createCharBuildFromSettings(mainId, settings)!.calculate()
        const enabledValue = createCharBuildFromSettings(mainId, enabled)!.calculate()
        expect(enabledValue).toBeGreaterThan(tsValue)

        const [envelope] = await evaluateWithWasm([{ charId: mainId, settings }])
        expect(envelope.ok, envelope.error).toBe(true)
        expect(envelope.result?.error ?? "", "求值错误").toBe("")
        const wasmValue = envelope.result?.targetValue ?? Number.NaN
        const tolerance = Math.max(Math.abs(tsValue) * 1e-9, 1e-9)
        expect(Math.abs(wasmValue - tsValue)).toBeLessThanOrEqual(tolerance)
    }, 120_000)
})

describe("wasm 产物（梦乡变种敌人）", () => {
    // 凛霜 疾冲秽兽（6001011）：基础 def 300，梦乡变体 def 600；
    // 启用升华后防御乘区变化显著，TS 与 wasm 必须同口径跟随
    const SEASON_ENEMY = 6001011

    it("启用升华 + 变体敌人：TS 与 wasm 同值且显著区别于未启用", async () => {
        const charId = charMap.get("贝蕾妮卡")!.id
        const base = baseSettings(charId, "伤害")
        base.enemyId = SEASON_ENEMY
        base.enemyLevel = 80
        const enabled = normalizeCharSettings({
            ...base,
            transcend: { ...base.transcend, enabled: true, mainGear: [gear(3, 101)] },
        })
        const disabled = normalizeCharSettings({ ...base })

        const tsEnabled = createCharBuildFromSettings(charId, enabled)!.calculate()
        const tsDisabled = createCharBuildFromSettings(charId, disabled)!.calculate()
        // 防御 300→600 压低伤害：若比值贴近 1 说明规则没有生效，测试失去意义
        expect(tsEnabled / tsDisabled).toBeLessThan(0.9)

        const requests = [
            { charId, settings: withWasmTranscendPayload(charId, enabled) },
            { charId, settings: withWasmTranscendPayload(charId, disabled) },
        ]
        const [onEnv, offEnv] = await evaluateWithWasm(requests)
        for (const [label, envelope, tsValue] of [
            ["启用", onEnv, tsEnabled],
            ["未启用", offEnv, tsDisabled],
        ] as const) {
            expect(envelope.ok, `${label}: ${envelope.error}`).toBe(true)
            expect(envelope.result?.error ?? "", `${label} 求值错误`).toBe("")
            const wasmValue = envelope.result?.targetValue ?? Number.NaN
            const tolerance = Math.max(Math.abs(tsValue) * 1e-9, 1e-9)
            expect(Math.abs(wasmValue - tsValue), `${label}: wasm ${wasmValue} vs TS ${tsValue}`).toBeLessThanOrEqual(tolerance)
        }
        // wasm 两侧比值应与 TS 比值一致（变体口径在 wasm 内真实生效）
        const wasmRatio = (onEnv.result?.targetValue ?? 0) / (offEnv.result?.targetValue ?? 1)
        expect(wasmRatio).toBeCloseTo(tsEnabled / tsDisabled, 6)
    }, 120_000)

    it("启用升华 + 木桩敌人（无变体表）：TS 与 wasm 同值", async () => {
        const charId = charMap.get("贝蕾妮卡")!.id
        const base = baseSettings(charId, "伤害")
        const settings = normalizeCharSettings({
            ...base,
            transcend: { ...base.transcend, enabled: true, mainGear: [gear(3, 101)] },
        })
        const tsValue = createCharBuildFromSettings(charId, settings)!.calculate()

        const [envelope] = await evaluateWithWasm([{ charId, settings: withWasmTranscendPayload(charId, settings) }])
        expect(envelope.ok, envelope.error).toBe(true)
        expect(envelope.result?.error ?? "", "求值错误").toBe("")
        const wasmValue = envelope.result?.targetValue ?? Number.NaN
        const tolerance = Math.max(Math.abs(tsValue) * 1e-9, 1e-9)
        expect(Math.abs(wasmValue - tsValue), `wasm ${wasmValue} vs TS ${tsValue}`).toBeLessThanOrEqual(tolerance)
    }, 120_000)
})

describe("wasm 产物（320302 追加伤害的充盈威力口径）", () => {
    it("武器触发溢出转化计入 7*充盈威力，wasm 与 TS 同值", async () => {
        const charId = charMap.get("卡嘉")!.id
        const expression = "猫猫头出击::[速射模式]伤害"
        const settings = normalizeCharSettings({
            ...createDefaultCharSettings(),
            baseName: "猫猫头出击！",
            traceOffRoots: [1, 2, 3, 4, 5, 6, 7],
            meleeWeapon: 10199,
            rangedWeapon: 20512,
            // 近战触发 0.22 × (1 + 4) = 1.1：制造 0.1 的武器充盈转化，区分角色侧与最终充盈威力
            buffs: [["自定义BUFF", 1]],
            customBuff: [["近战触发", 4]],
            transcend: {
                ...createDefaultCharSettings().transcend,
                enabled: true,
                mainGear: [gear(6, 320302)],
            },
            targetFunction: expression,
        })
        const build = createCharBuildFromSettings(charId, settings)!
        const tsValue = build.calculateTargetFunction(undefined, expression)
        expect(build.calculateWeaponAttributes().充盈威力).toBeCloseTo(1.1, 10)
        expect(build.buffs.find(buff => buff.名称 === "升华·火紊乱追击")?.getAttrValue("技能倍率加数")).toBeCloseTo(7.7, 10)

        const [envelope] = await evaluateWithWasm([{ charId, settings: withWasmTranscendPayload(charId, settings) }])
        expect(envelope.ok, envelope.error).toBe(true)
        expect(envelope.result?.error ?? "", "求值错误").toBe("")
        const wasmValue = envelope.result?.targetValue ?? Number.NaN
        const tolerance = Math.max(Math.abs(tsValue) * 1e-9, 1e-9)
        expect(Math.abs(wasmValue - tsValue), `wasm ${wasmValue} vs TS ${tsValue}`).toBeLessThanOrEqual(tolerance)
    }, 120_000)
})

describe("wasm 产物（自动配装结果落盘的请求期变换泄漏）", () => {
    /**
     * 在真实 wasm 上跑一次自动配装，返回结果信封。
     * @param request 自动配装请求（`{base, modCandidates, options}`）
     * @returns 响应信封
     */
    async function autobuildWithWasm(
        request: Record<string, unknown>
    ): Promise<{ ok: boolean; error?: string; result?: { settings?: Record<string, unknown>; log?: string[] } }> {
        const { instance } = await WebAssembly.instantiate(await readFile(WASM_URL), { env: { dobcc_log: () => {} } })
        const wasm = instance.exports as unknown as WasmExports
        const encoder = new TextEncoder()
        const decoder = new TextDecoder()
        const copyIn = (bytes: Uint8Array) => {
            const ptr = wasm.dobcc_alloc(bytes.length)
            new Uint8Array(wasm.memory.buffer).set(bytes, ptr)
            return ptr
        }
        const modulesBytes = await readFile(MODULES_URL)
        const modulesPtr = copyIn(modulesBytes)
        const session = wasm.dobcc_open_session(modulesPtr, modulesBytes.length)
        wasm.dobcc_dealloc(modulesPtr, modulesBytes.length)
        expect(session).toBeTruthy()
        try {
            const bytes = encoder.encode(JSON.stringify(request))
            const reqPtr = copyIn(bytes)
            const lenPtr = wasm.dobcc_alloc(8)
            new Uint8Array(wasm.memory.buffer).fill(0, lenPtr, lenPtr + 8)
            const outPtr = wasm.dobcc_autobuild(session, reqPtr, bytes.length, lenPtr)
            const outLen = new DataView(wasm.memory.buffer).getUint32(lenPtr, true)
            const outBytes = new Uint8Array(wasm.memory.buffer).slice(outPtr, outPtr + outLen)
            wasm.dobcc_dealloc(reqPtr, bytes.length)
            wasm.dobcc_dealloc(lenPtr, 8)
            if (outPtr) wasm.dobcc_dealloc(outPtr, outLen)
            return JSON.parse(decoder.decode(outBytes))
        } finally {
            wasm.dobcc_close_session(session)
        }
    }

    it("内核结果回吐的是变换后副本：覆盖目标 BUFF 缺席，合并后以原始配置为真源", async () => {
        const { mergeAutobuildResultSettings } = await import("../CalcWasm")
        const mainId = charMap.get("贝蕾妮卡")!.id
        const feinaId = charMap.get("菲娜")!.id
        const input = normalizeCharSettings({
            ...createDefaultCharSettings(),
            baseName: skillName(mainId, 1),
            team1: feinaId,
            team1Weapon: 10302,
            buffs: [["菲娜被动(团队)", 1]],
            assist1: {
                ...createDefaultCharSettings().assist1,
                charLevel: 80,
                charSkillLevel: [10, 10, 10],
                baseName: skillName(feinaId, 1),
            },
        } as unknown as CharSettings)

        // 请求期变换必须把覆盖目标 BUFF 移出列表（其数值由载荷 / Rust 派生承担）——这是泄漏的源头
        const transformed = withWasmTranscendPayload(mainId, input)
        expect(transformed.buffs.some(entry => entry[0] === "菲娜被动(团队)")).toBe(false)

        const envelope = await autobuildWithWasm({
            base: { charId: mainId, settings: transformed },
            modCandidates: [],
            meleeCandidates: [],
            rangedCandidates: [],
            options: { includeTypes: [], preserveTypes: [], fixedMelee: true, fixedRanged: true },
        })
        expect(envelope.ok, envelope.error).toBe(true)
        const kernel = envelope.result?.settings as Record<string, unknown> | undefined
        expect(kernel).toBeTruthy()
        // 内核序列化是请求副本的回吐：buffs 缺覆盖目标，未知字段缺席（bug 的实证，不是期望语义）
        const kernelBuffs = (kernel?.buffs as [string, number][] | undefined) ?? []
        expect(kernelBuffs.some(entry => entry[0] === "菲娜被动(团队)")).toBe(false)
        expect(kernel).not.toHaveProperty("mainTargetEnabled")

        // 合并后的落盘配置：BUFF 与未知字段全部存活，除托管键外与输入逐项一致
        const merged = mergeAutobuildResultSettings(input, kernel as unknown as CharSettings)
        expect(merged.buffs.some(entry => entry[0] === "菲娜被动(团队)")).toBe(true)
        const MANAGED = new Set([
            "meleeWeapon",
            "meleeWeaponLevel",
            "meleeWeaponRefine",
            "rangedWeapon",
            "rangedWeaponLevel",
            "rangedWeaponRefine",
            "auraMod",
            "charMods",
            "meleeMods",
            "rangedMods",
            "skillWeaponMods",
            "modVariants",
            "effectConfig",
        ])
        const stripManaged = (value: Record<string, unknown>) =>
            Object.fromEntries(
                Object.entries(JSON.parse(JSON.stringify(value)) as Record<string, unknown>)
                    .filter(([key]) => !MANAGED.has(key))
                    .sort(([a], [b]) => a.localeCompare(b))
            )
        expect(stripManaged(merged as unknown as Record<string, unknown>)).toEqual(
            stripManaged(input as unknown as Record<string, unknown>)
        )

        // 合并结果求值与输入同值（菲娜被动(团队) 的增伤不丢失）
        const mergedValue = createCharBuildFromSettings(mainId, merged)!.calculate()
        const inputValue = createCharBuildFromSettings(mainId, input)!.calculate()
        const tolerance = Math.max(Math.abs(inputValue) * 1e-9, 1e-9)
        expect(Math.abs(mergedValue - inputValue), `merged ${mergedValue} vs input ${inputValue}`).toBeLessThanOrEqual(tolerance)
    }, 120_000)

    it("逐件保留：全量下标不回退（种子 = 完整构筑），部分下标回退且保留件存活", async () => {
        const { mergeAutobuildResultSettings } = await import("../CalcWasm")
        const charId = charMap.get("贝蕾妮卡")!.id
        // 从数据表挑该角色近战武器兼容的三件近战 MOD
        const { default: modData } = await import("../d/mod.data")
        const { weaponMap } = await import("../d")
        const meleeId = 10302
        const weapon = weaponMap.get(meleeId)!
        const compatible = modData
            .filter(mod => {
                if (mod.类型 !== "近战") return false
                if (mod.系列 === "羽蛇") return false
                if (mod.限定 !== undefined && mod.限定 !== null && ![weapon.类型[1], weapon.伤害类型].includes(mod.限定 as string))
                    return false
                return true
            })
            .slice(0, 8)
        expect(compatible.length).toBeGreaterThanOrEqual(3)
        const ids = compatible.slice(0, 3).map(mod => mod.id)
        const input = normalizeCharSettings({
            ...createDefaultCharSettings(),
            baseName: skillName(charId, 1),
            traceOffRoots: [1, 2, 3, 4, 5, 6, 7],
            meleeWeapon: meleeId,
            meleeMods: [[ids[0], 10], [ids[1], 10], [ids[2], 10], null, null, null, null, null],
        } as unknown as CharSettings)
        const runOnce = async (preserveSlots: Record<string, number[]>) => {
            const envelope = await autobuildWithWasm({
                base: { charId, settings: withWasmTranscendPayload(charId, input) },
                modCandidates: [],
                meleeCandidates: [],
                rangedCandidates: [],
                options: { includeTypes: ["meleeMods"], preserveTypes: ["meleeMods"], preserveSlots, fixedMelee: true, fixedRanged: true },
            })
            expect(envelope.ok, envelope.error).toBe(true)
            return envelope.result!
        }

        // 全量下标选中：种子即完整构筑，无可添加候选 → best == start，不回退
        const full = await runOnce({ meleeMods: [0, 1, 2] })
        expect((full.log ?? []).join("\n")).not.toContain("已回退")
        // 部分下标选中：种子只剩保留件，搜索达不到原构筑 → 回退；
        // 回退返回完整原始 settings，叠加合并后三件 MOD 全部存活
        const partial = await runOnce({ meleeMods: [1] })
        expect((partial.log ?? []).join("\n")).toContain("已回退")
        const merged = mergeAutobuildResultSettings(input, partial.settings as unknown as CharSettings)
        expect(
            merged.meleeMods
                .filter(Boolean)
                .map(slot => slot![0])
                .sort((a, b) => a - b)
        ).toEqual([...ids].sort((a, b) => a - b))
    }, 120_000)

    it("逐件保留原位回填：保留件留在原下标（含空洞），二次搜索沿用同组下标不丢件", async () => {
        // 升华装备回溯的回归：第一遍结果若把保留件压紧到首位，第二遍沿用原下标会保留错误的槽位、
        // 真正的勾选件被当作可消耗件换掉。内核回填原位后，两轮共用同一组下标语义自洽。
        const { mergeAutobuildResultSettings } = await import("../CalcWasm")
        const charId = charMap.get("贝蕾妮卡")!.id
        const { default: modData } = await import("../d/mod.data")
        const { weaponMap } = await import("../d")
        const meleeId = 10302
        const weapon = weaponMap.get(meleeId)!
        const compatible = modData
            .filter(mod => {
                if (mod.类型 !== "近战") return false
                if (mod.系列 === "羽蛇") return false
                if (mod.限定 !== undefined && mod.限定 !== null && ![weapon.类型[1], weapon.伤害类型].includes(mod.限定 as string))
                    return false
                return true
            })
            .slice(0, 8)
        expect(compatible.length).toBeGreaterThanOrEqual(4)
        // 原始构筑只装一件保留件（下标 3）：起始总值即种子总值，
        // 追加只接受正收益 → 任何结局都不会回退，稳定覆盖非回退路径
        const preservedId = compatible[0]!.id
        const preservedIndex = 3
        const meleeMods: ([number, number] | null)[] = Array.from({ length: 8 }, () => null)
        meleeMods[preservedIndex] = [preservedId, 10]
        const input = normalizeCharSettings({
            ...createDefaultCharSettings(),
            baseName: skillName(charId, 1),
            traceOffRoots: [1, 2, 3, 4, 5, 6, 7],
            meleeWeapon: meleeId,
            meleeMods,
        } as unknown as CharSettings)
        const candidates = compatible.slice(1, 6).map(mod => ({ id: mod.id, level: 10, count: 8 }))
        const preserveSlots = { meleeMods: [preservedIndex] }
        const runOnce = async (settings: CharSettings) => {
            const envelope = await autobuildWithWasm({
                base: { charId, settings: withWasmTranscendPayload(charId, settings) },
                modCandidates: candidates,
                meleeCandidates: [],
                rangedCandidates: [],
                options: { includeTypes: ["meleeMods"], preserveTypes: ["meleeMods"], preserveSlots, fixedMelee: true, fixedRanged: true },
            })
            expect(envelope.ok, envelope.error).toBe(true)
            return envelope.result!
        }

        // 第一遍：保留件回填原下标 3（而非压紧到 0），其余件顺次填入剩余空位（空洞保活）
        const first = await runOnce(input)
        expect((first.log ?? []).join("\n")).not.toContain("已回退")
        const mergedFirst = mergeAutobuildResultSettings(input, first.settings as unknown as CharSettings)
        expect(mergedFirst.meleeMods[preservedIndex]?.[0]).toBe(preservedId)
        expect(mergedFirst.meleeMods.length).toBe(8)
        expect(mergedFirst.meleeMods.filter(Boolean).length).toBeGreaterThan(1)

        // 第二遍（回溯）：沿用同一组下标——原下标命中的正是保留件本身，勾选件绝不因下标漂移被消耗
        const second = await runOnce(mergedFirst)
        const mergedSecond = mergeAutobuildResultSettings(mergedFirst, second.settings as unknown as CharSettings)
        expect(mergedSecond.meleeMods[preservedIndex]?.[0]).toBe(preservedId)
    }, 120_000)
})
