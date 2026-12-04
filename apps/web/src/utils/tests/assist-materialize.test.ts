import { beforeEach, describe, expect, it, vi } from "vitest"

const mocks = vi.hoisted(() => ({ buildQuery: vi.fn() }))

vi.mock("@/api/graphql", () => ({ buildQuery: mocks.buildQuery }))

import { charData } from "@/data"
import { createDefaultCharSettings, normalizeCharSettings, serializeCharSettings } from "@/data/charSettings"
import { fetchOnlineBuildSettings, materializeAssistFromRaw, materializeLinkedAssists, pendingAssistLink } from "@/utils/assist-materialize"

const mateIds = [charData[1].id, charData[2].id]

/** 在线构筑配置：assist1 物化后能区分的标记（buffs 条目 + 中枢 MOD） */
function onlineSource() {
    const settings = createDefaultCharSettings()
    settings.buffs = [["测试来源增益", 3]]
    return serializeCharSettings(settings)
}

function linkedSettings(buildId = "online-build-id") {
    const settings = createDefaultCharSettings()
    settings.team1 = mateIds[0]
    settings.team1Build = buildId
    settings.team1BuildVariant = "A"
    return normalizeCharSettings(settings)
}

beforeEach(() => {
    mocks.buildQuery.mockReset()
})

describe("pendingAssistLink（空 loadout 判定与链接解析）", () => {
    it("本地 assistN 为空且配置了关联时返回链接", () => {
        const settings = linkedSettings()
        expect(pendingAssistLink(settings, "assist1")).toEqual({ side: "assist1", buildId: "online-build-id", variant: "A" })
        expect(pendingAssistLink(settings, "assist2")).toBeNull()
    })

    it("本地 assistN 有实质内容时不走在线路径", () => {
        const settings = linkedSettings()
        settings.assist1.buffs = [["本地增益", 1]]
        expect(pendingAssistLink(settings, "assist1")).toBeNull()
    })

    it("未关联 / 未配置角色时不物化", () => {
        const settings = linkedSettings()
        settings.team1Build = "-"
        expect(pendingAssistLink(settings, "assist1")).toBeNull()
        settings.team1Build = "online-build-id"
        settings.team1 = "-"
        expect(pendingAssistLink(settings, "assist1")).toBeNull()
    })
})

describe("materializeLinkedAssists（只读快照的按需物化）", () => {
    it("空 loadout 按关联在线构筑物化进副本，原配置不被修改", async () => {
        const settings = linkedSettings("build-basic")
        mocks.buildQuery.mockResolvedValue({ charSettings: onlineSource() })

        const materialized = await materializeLinkedAssists(settings)

        expect(materialized.assist1.buffs).toEqual([["测试来源增益", 3]])
        expect(settings.assist1.buffs).toEqual([])
        expect(settings.assist1.charMods.every(slot => slot === null)).toBe(true)
    })

    it("空武器槽按来源推荐补齐，已配置武器不被覆盖", async () => {
        const settings = linkedSettings("build-weapon")
        expect(settings.team1Weapon).toBe("-")
        mocks.buildQuery.mockResolvedValue({ charSettings: onlineSource() })

        const materialized = await materializeLinkedAssists(settings)

        expect(typeof materialized.team1Weapon).toBe("number")
        expect(materialized.team1Weapon).toBeGreaterThan(0)
        expect(settings.team1Weapon).toBe("-")

        const preset = linkedSettings("build-weapon")
        preset.team1Weapon = 10102
        const kept = await materializeLinkedAssists(preset)
        expect(kept.team1Weapon).toBe(10102)
    })

    it("本地有实质内容的侧不物化，未关联侧不受影响", async () => {
        const settings = linkedSettings("build-local-wins")
        settings.assist1.buffs = [["本地增益", 1]]
        mocks.buildQuery.mockResolvedValue({ charSettings: onlineSource() })

        const materialized = await materializeLinkedAssists(settings)

        expect(materialized.assist1.buffs).toEqual([["本地增益", 1]])
        expect(mocks.buildQuery).not.toHaveBeenCalled()
    })

    it("拉取失败 / 数据损坏时原样返回", async () => {
        const settings = linkedSettings("build-fails")
        mocks.buildQuery.mockRejectedValue(new Error("network down"))
        expect((await materializeLinkedAssists(settings)).assist1.buffs).toEqual([])

        mocks.buildQuery.mockResolvedValue({ charSettings: "{not json}" })
        expect((await materializeLinkedAssists(settings)).assist1.buffs).toEqual([])
    })

    it("同一构筑重复拉取走会话缓存", async () => {
        const settings = linkedSettings("build-cached")
        mocks.buildQuery.mockResolvedValue({ charSettings: onlineSource() })

        await materializeLinkedAssists(settings)
        await materializeLinkedAssists(settings)

        expect(mocks.buildQuery).toHaveBeenCalledTimes(1)
    })
})

describe("materializeAssistFromRaw（纯转换）", () => {
    it("按关联变体物化 loadout", () => {
        const settings = linkedSettings()
        const link = pendingAssistLink(settings, "assist1")!
        const raw = JSON.parse(onlineSource())

        const result = materializeAssistFromRaw(raw, link, settings)

        expect(result).not.toBeNull()
        expect(result!.side).toBe("assist1")
        expect(result!.assist.buffs).toEqual([["测试来源增益", 3]])
        expect(result!.weaponId).toBeGreaterThan(0)
    })
})

describe("fetchOnlineBuildSettings（失败缓存）", () => {
    it("拉取失败在同一会话内缓存，不重复请求", async () => {
        mocks.buildQuery.mockRejectedValue(new Error("offline"))

        expect(await fetchOnlineBuildSettings("failing-build")).toBeNull()
        expect(await fetchOnlineBuildSettings("failing-build")).toBeNull()
        expect(mocks.buildQuery).toHaveBeenCalledTimes(1)
    })
})
