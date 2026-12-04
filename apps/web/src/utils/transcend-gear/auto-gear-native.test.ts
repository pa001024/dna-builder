import { beforeEach, describe, expect, it, vi } from "vitest"
import {
    affixes,
    createDefaultCharSettings,
    getGearFinalMasterworkTargets,
    getGearTemperingAffixPool,
    getMasterworkMax,
    getTranscendSlotType,
    inlays,
    normalizeCharSettings,
    TRANSCEND_EQUIP_BASE_SCORE_MAX,
    type TranscendGearGroup,
    type TranscendGearItemConfig,
} from "@/data"
import { WasmUnavailableError } from "@/data/CalcWasm"
import {
    type AutoGearContext,
    type AutoGearResult,
    materializeAutoGearChoice,
    materializeAutoGearGroups,
    generateAutoGear as tsGenerateAutoGear,
} from "./auto-gear"
import { buildAutoGearNativeRequest, generateAutoGearNative } from "./auto-gear-native"
import { runAutoGear } from "./auto-gear-task"
import { getUniqueEquipOptions } from "./catalog"
import { getAffixRollRange, getRandomAffixPool } from "./generation"

/**
 * 原生自动配装入口：请求准备（参与侧 / 各侧映射）与选择物化；
 * worker 的 native → TS 回退切换用模块桩验证。
 */

const wasmReady = vi.hoisted(() => ({ ready: true }))
vi.mock("@/data/CalcWasm", async importOriginal => {
    const actual = await importOriginal<typeof import("@/data/CalcWasm")>()
    return { ...actual, isWasmAutogearReady: async () => wasmReady.ready }
})

vi.mock("./auto-gear-native", async importOriginal => {
    const actual = await importOriginal<typeof import("./auto-gear-native")>()
    return { ...actual, generateAutoGearNative: vi.fn() }
})

const tsResult: AutoGearResult = { groups: { main: [{ slotId: 1, item: { slotType: 1 } } as never] }, log: ["ts"] }
vi.mock("./auto-gear", async importOriginal => {
    const actual = await importOriginal<typeof import("./auto-gear")>()
    return { ...actual, generateAutoGear: vi.fn(async () => tsResult) }
})

const MAIN_ID = 1101

/** 单侧上下文：主控指定装备位，未装备任何物品 */
function contextOf(slotIds: number[] = [1], side: AutoGearContext["side"] = "main"): AutoGearContext {
    const settings = normalizeCharSettings(createDefaultCharSettings())
    settings.transcend.enabled = true
    return {
        charId: MAIN_ID,
        settings,
        side,
        ownerCharId: MAIN_ID,
        slotIds,
        gear: [] as TranscendGearGroup,
    }
}

/** 槽型 1 的一条随机词条（随机池按太古 / 终锻规则可入选者） */
function randomAffixOf(slotType: number) {
    return getRandomAffixPool(slotType).filter(affix => affix.plan === 2 || affix.plan === 3)[0]
}

/** 槽型对应的第一颗宝石 */
function gemOf(slotType: number): number | undefined {
    return inlays.find(inlay => Object.values(inlay.affixIdsBySlot).some(slotTypes => slotTypes.includes(slotType)))?.id
}

beforeEach(() => {
    wasmReady.ready = true
    vi.mocked(generateAutoGearNative).mockReset()
    vi.mocked(tsGenerateAutoGear).mockClear()
})

describe("auto-gear-native：请求准备", () => {
    it("各侧映射为 side / ownerCharId / slotIds / baseline，参与侧取自目标函数卡口径", () => {
        const main = contextOf([1, 2])
        const assist: AutoGearContext = { ...contextOf([9, 10], "assist1"), ownerCharId: 1501 }
        const request = buildAutoGearNativeRequest([main, assist])
        expect(request.charId).toBe(MAIN_ID)
        expect(request.targetSides).toEqual(["main"])
        expect(request.sides).toEqual([
            { side: "main", ownerCharId: MAIN_ID, slotIds: [1, 2], baseline: [] },
            { side: "assist1", ownerCharId: 1501, slotIds: [9, 10], baseline: [] },
        ])
    })

    it("无启用侧时 targetSides 为空（Rust 各侧回退自身）", () => {
        const context = contextOf([1])
        context.settings.mainTargetEnabled = false
        expect(buildAutoGearNativeRequest([context]).targetSides).toEqual([])
    })
})

describe("auto-gear-native：选择物化", () => {
    it("随机 / 淬炼 / 终锻 / 宝石按做装口径物化", () => {
        const slotType = getTranscendSlotType(1)
        const random = randomAffixOf(slotType)
        const temper = getGearTemperingAffixPool(slotType)[0]
        const gem = gemOf(slotType)
        expect(random).toBeDefined()
        expect(temper).toBeDefined()
        expect(gem).toBeDefined()
        const finalAffix = [random, affixes.find(affix => affix.id === temper.id)].find(affix => affix?.maxAffixUpdateFunc)
        const entry = materializeAutoGearChoice({
            slotId: 1,
            uniqueId: null,
            randomAffixIds: [random.id],
            temperingAffixId: temper.id,
            finalAffixId: finalAffix?.id ?? null,
            gemIds: [gem!, gem!],
        })
        expect(entry).not.toBeNull()
        const item = entry!.item as TranscendGearItemConfig
        expect(entry!.slotId).toBe(1)
        expect(item.slotType).toBe(slotType)
        expect(item.kind).toBe("normal")
        expect(item.rarityId).toBe(5)
        expect(item.equipBaseScore).toBe(TRANSCEND_EQUIP_BASE_SCORE_MAX)
        expect(item.craft?.masterworkLevel).toBe(getMasterworkMax())
        expect(item.affixes.some(roll => roll.source === "random" && roll.affixId === random.id)).toBe(true)
        const temperingRoll = item.affixes.find(roll => roll.source === "tempering" && roll.affixId === temper.id)
        expect(temperingRoll).toBeDefined()
        expect(temperingRoll?.rollLevel).toBe(getAffixRollRange(affixes.find(affix => affix.id === temper.id)!, 50).max)
        expect(item.affixes.some(roll => roll.source === "base")).toBe(true)
        expect(item.sockets?.map(socket => socket.gemId)).toEqual([gem, gem])
        if (finalAffix?.maxAffixUpdateFunc) {
            expect(getGearFinalMasterworkTargets(item)).toContain(item.craft?.finalMasterworkAffixIndex)
        }
    })

    it("暗金选择携带专属词条；非法槽位返回 null", () => {
        const unique = getUniqueEquipOptions(1)[0]
        expect(unique).toBeDefined()
        const entry = materializeAutoGearChoice({
            slotId: 1,
            uniqueId: unique.id,
            randomAffixIds: [],
            temperingAffixId: null,
            finalAffixId: null,
            gemIds: [],
        })
        expect(entry?.item.kind).toBe("unique")
        expect(entry?.item.uniqueId).toBe(unique.id)
        expect(entry?.item.uniqueAffix?.affixId).toBe(unique.affixId)
        expect(
            materializeAutoGearChoice({
                slotId: 99,
                uniqueId: null,
                randomAffixIds: [],
                temperingAffixId: null,
                finalAffixId: null,
                gemIds: [],
            })
        ).toBeNull()
    })

    it("整套物化按装备位排序并按 side 分组", () => {
        const groups = materializeAutoGearGroups({
            main: [
                { slotId: 2, uniqueId: null, randomAffixIds: [], temperingAffixId: null, finalAffixId: null, gemIds: [] },
                { slotId: 1, uniqueId: null, randomAffixIds: [], temperingAffixId: null, finalAffixId: null, gemIds: [] },
            ],
        })
        expect(groups.main?.map(entry => Math.round(Number(entry.slotId)))).toEqual([1, 2])
    })
})

describe("auto-gear-task：引擎切换", () => {
    it("原生可用时直接采用原生结果并转发日志", async () => {
        const native: AutoGearResult = { groups: { main: [{ slotId: 1, item: { slotType: 1 } } as never] }, log: ["native"] }
        vi.mocked(generateAutoGearNative).mockResolvedValue(native)
        const log: string[] = []
        const result = await runAutoGear([contextOf([1])], message => log.push(message))
        expect(result.groups).toBe(native.groups)
        expect(result.engine).toBe("wasm")
        expect(log).toEqual(["正在准备生成引擎…", "生成引擎：Rust（wasm）", "native"])
        expect(tsGenerateAutoGear).not.toHaveBeenCalled()
    })

    it("原生不可用（WasmUnavailableError）时回退 TS", async () => {
        vi.mocked(generateAutoGearNative).mockRejectedValue(new WasmUnavailableError())
        const result = await runAutoGear([contextOf([1])])
        expect(result.groups).toBe(tsResult.groups)
        expect(result.engine).toBe("ts")
        expect(tsGenerateAutoGear).toHaveBeenCalledOnce()
    })

    it("原生执行错误原样上抛，不用 TS 顶替", async () => {
        vi.mocked(generateAutoGearNative).mockRejectedValue(new Error("bad-input"))
        await expect(runAutoGear([contextOf([1])])).rejects.toThrow("bad-input")
        expect(tsGenerateAutoGear).not.toHaveBeenCalled()
    })
})
