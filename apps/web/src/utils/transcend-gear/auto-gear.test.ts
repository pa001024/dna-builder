import { beforeEach, describe, expect, it, vi } from "vitest"
import {
    createDefaultCharSettings,
    getGearCraftState,
    getGearFinalMasterworkTargets,
    getMasterworkMax,
    getSlotMaxInlayCount,
    getTranscendSlotType,
    normalizeCharSettings,
    TRANSCEND_EQUIP_BASE_SCORE_MAX,
    type TranscendGearGroup,
    type TranscendGearItemConfig,
} from "@/data"
import { type AutoGearContext, generateAutoGear, generateAutoGearSide } from "./auto-gear"
import { getBaseNameOptions, getUniqueEquipOptions } from "./catalog"
import { getBaseAffix, getRandomAffixPool } from "./generation"

/**
 * 自动生成装备：候选构造规则 + 分阶段贪心 + 回溯。
 * 批量收益求值走 `income-core` 的进程内桩（按 key 给固定差分），不依赖真实 wasm / Worker。
 */

const stub = vi.hoisted(() => ({
    defaultGain: 0,
    gains: {} as Record<string, number>,
    batches: [] as string[][],
    survivalAffixes: {} as Record<number, number>,
    survivalGems: {} as Record<number, number>,
    survivalUniques: {} as Record<number, number>,
}))

vi.mock("./income-core", async importOriginal => {
    const actual = await importOriginal<typeof import("./income-core")>()
    return {
        ...actual,
        evaluateGearCandidates: async (
            _context: unknown,
            _baselineGear: unknown,
            _slotId: number,
            candidates: readonly { key: string }[]
        ) => {
            stub.batches.push(candidates.map(candidate => candidate.key))
            const incomes: Record<string, number> = {}
            for (const candidate of candidates) {
                incomes[candidate.key] = candidate.key === "__base__" ? 0 : (stub.gains[candidate.key] ?? stub.defaultGain)
            }
            return { baseline: 0, incomes, failures: [] }
        },
    }
})

vi.mock("./income-oracle", async importOriginal => {
    const actual = await importOriginal<typeof import("./income-oracle")>()
    return {
        ...actual,
        evaluateGearSurvival: (
            _context: unknown,
            gear: readonly {
                item?: { affixes?: readonly { affixId: number }[]; sockets?: readonly { gemId: number }[]; uniqueId?: number }
            }[]
        ) => {
            let score = 0
            for (const entry of gear) {
                for (const roll of entry.item?.affixes ?? []) score += stub.survivalAffixes[roll.affixId] ?? 0
                for (const socket of entry.item?.sockets ?? []) score += stub.survivalGems[socket.gemId] ?? 0
                if (entry.item?.uniqueId) score += stub.survivalUniques[entry.item.uniqueId] ?? 0
            }
            return score
        },
    }
})

const MAIN_ID = 1101

/** 单侧上下文：主控 1 号槽，未装备任何物品 */
function contextOf(slotIds: number[] = [1]): AutoGearContext {
    const settings = normalizeCharSettings(createDefaultCharSettings())
    settings.transcend.enabled = true
    return {
        charId: MAIN_ID,
        settings,
        side: "main",
        ownerCharId: MAIN_ID,
        slotIds,
        gear: [] as TranscendGearGroup,
    }
}

beforeEach(() => {
    stub.defaultGain = 0
    stub.gains = {}
    stub.batches = []
    stub.survivalAffixes = {}
    stub.survivalGems = {}
    stub.survivalUniques = {}
    vi.clearAllMocks()
})

describe("auto-gear：候选构造规则", () => {
    it("基础词条不可太古 / 不可终锻，暴露的 baseAffix 与数据表一致", () => {
        const base = getBaseAffix(1)
        expect(base).toBeDefined()
        expect(base?.ancientFunc).toBeFalsy()
        expect(base?.maxAffixUpdateFunc).toBeFalsy()
    })

    it("普通 / 暗金底子候选、随机词条候选、宝石候选都进入批量求值", async () => {
        stub.defaultGain = 1
        const result = await generateAutoGear([contextOf([1])])
        expect(result.groups.main).toHaveLength(1)
        const allKeys = stub.batches.flat()
        expect(allKeys).toContain("base:normal")
        for (const equip of getUniqueEquipOptions(1)) expect(allKeys).toContain(`base:${equip.id}`)
        for (const affix of getRandomAffixPool(1)) expect(allKeys).toContain(`random:${affix.id}`)
        expect(allKeys.some(key => key.startsWith("gem:"))).toBe(true)
        expect(allKeys).toContain("current")
        expect(allKeys).toContain("candidate")
    })

    it("槽型 1-7 有孔，8-11 无孔；装备位与槽型映射同源", () => {
        expect(getSlotMaxInlayCount(1)).toBeGreaterThan(0)
        expect(getSlotMaxInlayCount(8)).toBe(0)
        expect(getTranscendSlotType(8)).toBe(7)
        expect(getTranscendSlotType(9)).toBe(8)
    })

    it("终锻上限与数据层同源（满级精锻）", () => {
        expect(getMasterworkMax()).toBe(10)
    })
})

describe("auto-gear：整套生成", () => {
    it("所有候选收益为正时生成整套装备，物品满强度 / 满精锻 / 全太古词条", async () => {
        stub.defaultGain = 1
        const result = await generateAutoGear([contextOf([1])])
        const group = result.groups.main
        expect(group).toBeDefined()
        expect(group).toHaveLength(1)
        const entry = group![0] as { slotId: number; item: TranscendGearItemConfig }
        expect(entry.slotId).toBe(1)
        const item = entry.item
        expect(item.equipBaseScore).toBe(TRANSCEND_EQUIP_BASE_SCORE_MAX)
        expect(getGearCraftState(item).masterworkLevel).toBe(getMasterworkMax())
        // 随机 / 淬炼词条全部太古；基础词条保持非太古
        const baseId = getBaseAffix(item.slotType)?.id
        for (const roll of item.affixes) {
            if (roll.affixId === baseId) expect(roll.ancient).toBe(false)
            else expect(roll.ancient).toBe(true)
        }
        // 终锻目标可承载（有 MaxAffixUpdateFunc）
        const targets = getGearFinalMasterworkTargets(item)
        if (item.craft?.finalMasterworkAffixIndex !== undefined) {
            expect(targets).toContain(item.craft.finalMasterworkAffixIndex)
        }
        // 槽型 1 有 2 孔：逐孔镶嵌
        expect(item.sockets?.length ?? 0).toBe(getSlotMaxInlayCount(item.slotType))
        // 日志含各阶段与回溯
        expect(result.log.some(line => line.includes("回溯复核"))).toBe(true)
    })

    it("暗金收益高于普通底子时优先选择暗金，并携带专属词条", async () => {
        stub.defaultGain = 1
        const unique = getUniqueEquipOptions(1)[0]
        expect(unique).toBeDefined()
        stub.gains[`base:${unique.id}`] = 99
        const group = await generateAutoGearSide(contextOf([1]))
        const item = (group[0] as { item: TranscendGearItemConfig }).item
        expect(item.kind).toBe("unique")
        expect(item.uniqueId).toBe(unique.id)
        expect(item.uniqueAffix?.affixId).toBe(unique.affixId)
    })

    it("多侧生成按 side 分组，协战侧装备位从 9 开始", async () => {
        stub.defaultGain = 1
        const settings = normalizeCharSettings(createDefaultCharSettings())
        settings.transcend.enabled = true
        const main = contextOf([1])
        const assist: AutoGearContext = {
            charId: MAIN_ID,
            settings,
            side: "assist1",
            ownerCharId: 1501,
            slotIds: [9, 10, 11, 12],
            gear: [],
        }
        const result = await generateAutoGear([main, assist])
        expect(result.groups.main).toHaveLength(1)
        expect(result.groups.assist1).toHaveLength(4)
        expect((result.groups.assist1![0] as { slotId: number }).slotId).toBe(9)
    })

    it("无伤害收益时按有效生命优先：减伤先于其它生存词条，宝石取生存评分最高", async () => {
        stub.survivalAffixes = { 1061: 100, 1002: 60, 1003: 50, 1004: 10 }
        stub.survivalGems = { 7001101: 10, 7001505: 500 }
        const logLines: string[] = []
        const group = await generateAutoGearSide(contextOf([1]), message => logLines.push(message))
        const item = (group[0] as { item: TranscendGearItemConfig }).item
        const randomIds = item.affixes.filter(roll => roll.source === "random").map(roll => roll.affixId)
        expect(randomIds[0]).toBe(1061)
        expect(item.sockets?.map(socket => socket.gemId)).toEqual([7001505, 7001505])
        expect(logLines.some(line => line.includes("无伤害收益"))).toBe(true)
    })

    it("候选全部零收益时随机词条按生存类优先补满 4 条（装备固定条数），淬炼 / 终锻不写，宝石仍逐孔镶嵌", async () => {
        const group = await generateAutoGearSide(contextOf([1]))
        expect(group).toHaveLength(1)
        const item = (group[0] as { item: TranscendGearItemConfig }).item
        const randomIds = item.affixes.filter(roll => roll.source === "random").map(roll => roll.affixId)
        // 品质 5 / 暗金固定 4 条随机词条：零收益时按「生存类优先 + 池顺序」补位
        // （槽型 1 池内生存词条按 id 升序为 防御 / 生命 / 护盾 / 生命回复）
        expect(randomIds).toEqual([1002, 1003, 1004, 1059])
        expect(item.affixes.filter(roll => roll.source === "tempering")).toHaveLength(0)
        expect(item.craft?.finalMasterworkAffixIndex).toBeUndefined()
        expect(item.sockets ?? []).toHaveLength(getSlotMaxInlayCount(item.slotType))
    })

    it("回溯：候选不优于当前装备时保留原选择，不无谓改写整套", async () => {
        stub.defaultGain = 1
        const group = await generateAutoGearSide(contextOf([1]))
        expect(group).toHaveLength(1)
        const item = (group[0] as { item: TranscendGearItemConfig }).item
        // current 与 candidate 收益相同（桩默认 1）→ 回溯不替换，物品仍为首次定稿结果
        expect(item.sockets?.length ?? 0).toBe(getSlotMaxInlayCount(item.slotType))
        expect(item.affixes.some(roll => roll.source === "random")).toBe(true)
    })

    it("普通底子的基础名 / 名称前缀来自数据表", () => {
        const baseNames = getBaseNameOptions(1)
        expect(baseNames.length).toBeGreaterThan(0)
        expect(baseNames[0].id).toBeGreaterThan(0)
    })
})
