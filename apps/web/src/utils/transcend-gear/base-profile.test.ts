import { describe, expect, it } from "vitest"
import { affixes, inlays, uniqueEquips } from "@/data"
import { getBaseNameAffixProfile } from "./base-profile"
import { isAffixConflicting } from "./generation"

/** 海蚀护胸：槽型 2（护胸），固定词条 103（生命） */
const CHEST_BASE_NAME_ID = 1004
/** 槽 8 的 211 池：护符 */
const AMULET_BASE_NAME_ID = 1022

const affix = (id: number) => affixes.find(item => item.id === id)!

describe("基础名词条画像", () => {
    it("槽 2 → 固定词条 103（生命）；强度只改数值（p=1/25/50）", () => {
        const profile = getBaseNameAffixProfile(CHEST_BASE_NAME_ID)!
        expect(profile.slot.id).toBe(2)
        expect(profile.baseAffix?.id).toBe(103)
        expect(profile.baseAffix?.plan).toBe(1)
        expect(profile.fixedAt(1)).toBeCloseTo(0.9171, 4)
        expect(profile.fixedAt(25)).toBeCloseTo(1.753, 4)
        expect(profile.fixedAt(50)).toBeCloseTo(2.6237, 4)
        // 固定词条不在随机池内，恒 1 条
        expect(profile.randomAffixes.some(item => item.id === 103)).toBe(false)
    })

    it("随机池按实测部位表：护胸 25 条，全部 Plan 2 且包含背水；不含移速等淬炼专属位", () => {
        const profile = getBaseNameAffixProfile(CHEST_BASE_NAME_ID)!
        expect(profile.randomAffixes).toHaveLength(25)
        expect(profile.randomAffixes.every(item => item.plan === 2)).toBe(true)
        expect(profile.randomAffixes.every(item => item.randomSlotTypes?.includes(2))).toBe(true)
        // 实测表修正：护胸可出昂扬 / 背水（不在护胸淬炼池 202/203/204）
        expect(profile.randomAffixes.some(item => item.id === 1017)).toBe(true)
        expect(profile.randomAffixes.some(item => item.id === 1018)).toBe(true)
        // 淬炼池内但不可随机掉的词条不进入随机池
        expect(profile.randomAffixes.some(item => item.id === 1012)).toBe(false)
        // 无池词缀 1030/1031 不在护胸随机池
        expect(profile.randomAffixes.some(item => item.id === 1030 || item.id === 1031)).toBe(false)
        // 宝石词缀与暗金专属词缀只能通过镶嵌 / 暗金进入装备
        const gemIds = new Set(inlays.flatMap(inlay => Object.keys(inlay.affixIdsBySlot).map(Number)))
        const uniqueAffixIds = new Set(uniqueEquips.map(equip => equip.affixId))
        expect(profile.randomAffixes.some(item => gemIds.has(item.id) || uniqueAffixIds.has(item.id))).toBe(false)
    })

    it("品质 1–5 → 随机 0/1/2/3/4 条；Plan 2 档位 = 10p−9..10p", () => {
        const profile = getBaseNameAffixProfile(CHEST_BASE_NAME_ID)!
        expect(profile.randomCountByRarity).toEqual({ 1: 0, 2: 1, 3: 2, 4: 3, 5: 4 })
        expect(profile.plan2RangeAt(1)).toEqual({ min: 1, max: 10 })
        expect(profile.plan2RangeAt(20)).toEqual({ min: 191, max: 200 })
        expect(profile.plan2RangeAt(50)).toEqual({ min: 491, max: 500 })
    })

    it("排斥判定复用生成规则：单向声明按双向生效；1042 排斥 1046、1042 与 1043 可共存", () => {
        expect(isAffixConflicting(affix(1042), new Set([1046]))).toBe(true)
        expect(isAffixConflicting(affix(1046), new Set([1042]))).toBe(true)
        expect(isAffixConflicting(affix(1042), new Set([1043]))).toBe(false)
        expect(isAffixConflicting(affix(1006), new Set([1007]))).toBe(true)
    })

    it("随机池排斥为精确成对：[小 id, 大 id] 排序去重，不推断传递关系", () => {
        const profile = getBaseNameAffixProfile(CHEST_BASE_NAME_ID)!
        const sorted = [...profile.randomExclusionPairs].sort(([leftA, rightA], [leftB, rightB]) => leftA - leftB || rightA - rightB)

        expect(profile.randomExclusionPairs).toEqual(sorted)
        expect(profile.randomExclusionPairs.every(([left, right]) => left < right)).toBe(true)
        expect(new Set(profile.randomExclusionPairs.map(([left, right]) => `${left}-${right}`)).size).toBe(
            profile.randomExclusionPairs.length
        )

        // 护胸随机池缺普远四件套：普近 / 同近 / 同远三系两两互斥 = 48 对
        expect(profile.randomExclusionPairs).toHaveLength(48)

        // 1042 排斥 1050-1057；1042 与 1043 不互斥（旧「连通组」口径会把二者并进同一组）
        const pairKeys = new Set(profile.randomExclusionPairs.map(([left, right]) => `${left}-${right}`))
        expect(pairKeys.has("1042-1050")).toBe(true)
        expect(pairKeys.has("1042-1043")).toBe(false)

        const relation1042 = profile.randomExclusionRelations.find(entry => entry.affixId === 1042)!
        const relation1043 = profile.randomExclusionRelations.find(entry => entry.affixId === 1043)!
        expect(relation1042.excludedAffixIds).toEqual([1050, 1051, 1052, 1053, 1054, 1055, 1056, 1057])
        // 对称性：1043 同样排斥 1050，且关系里不含 1042（数据只声明了 1042→1050 等单向关系）
        expect(relation1043.excludedAffixIds).toEqual(relation1042.excludedAffixIds)
        expect(relation1043.excludedAffixIds).not.toContain(1042)
    })

    it("淬炼池与随机池分离：护胸 202/203/204 三组，204 含移速且排除关系按池内词条收敛", () => {
        const profile = getBaseNameAffixProfile(CHEST_BASE_NAME_ID)!
        expect(profile.temperPoolGroups.map(group => group.poolId)).toEqual([202, 203, 204])

        const pool202 = profile.temperPoolGroups.find(group => group.poolId === 202)!
        expect(pool202.affixes.map(item => item.id)).toEqual([1002, 1003, 1004, 1061])
        expect(pool202.exclusionRelations).toEqual([])

        const pool203 = profile.temperPoolGroups.find(group => group.poolId === 203)!
        expect(pool203.affixes).toHaveLength(22)
        // 池内四系全量：pairs 只统计两端都在池内的组合（元素追伤 15 + 四系跨系 96）
        expect(pool203.exclusionPairs.filter(([left, right]) => left >= 1024 && right <= 1029)).toHaveLength(15)
        const relation1042 = pool203.exclusionRelations.find(entry => entry.affixId === 1042)!
        expect(relation1042.excludedAffixIds).toEqual([1046, 1047, 1048, 1049, 1050, 1051, 1052, 1053, 1054, 1055, 1056, 1057])

        const pool204 = profile.temperPoolGroups.find(group => group.poolId === 204)!
        expect(pool204.affixes).toHaveLength(12)
        expect(pool204.affixes.some(item => item.id === 1012)).toBe(true)
        expect(pool204.affixes.some(item => item.id === 1041)).toBe(true)
        expect(pool204.exclusionPairs).toEqual([])
    })

    it("槽 8 的 211 池与固定词条映射（104 / 111 / 106 / 107）", () => {
        const profile = getBaseNameAffixProfile(AMULET_BASE_NAME_ID)!
        expect(profile.slot.id).toBe(8)
        expect(profile.baseAffix?.id).toBe(107)
        expect(profile.temperPoolGroups).toHaveLength(1)
        expect(profile.temperPoolGroups[0].poolId).toBe(211)
        // 13 条 Plan 2 + 神智回复 1514（Plan 3）
        expect(profile.temperPoolGroups[0].affixes).toHaveLength(14)
        expect(profile.temperPoolGroups[0].exclusionRelations).toEqual([])
        // 随机池（未实测槽位按 211 回退）= 13 条 Plan 2 + 战技等级 1510
        expect(profile.randomAffixes).toHaveLength(14)
        expect(profile.randomAffixes.some(item => item.id === 1510)).toBe(true)
        expect(profile.randomAffixes.some(item => item.id === 1514)).toBe(false)

        const fixedAffixOf = (baseNameId: number) => getBaseNameAffixProfile(baseNameId)!.baseAffix?.id
        expect(fixedAffixOf(1013)).toBe(104)
        expect(fixedAffixOf(1016)).toBe(111)
        expect(fixedAffixOf(1019)).toBe(106)
        expect(fixedAffixOf(1022)).toBe(107)
    })

    it("未知基础名返回 null", () => {
        expect(getBaseNameAffixProfile(0)).toBeNull()
        expect(getBaseNameAffixProfile(999999)).toBeNull()
    })
})
