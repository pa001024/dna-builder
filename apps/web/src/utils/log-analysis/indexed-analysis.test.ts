import { describe, expect, it } from "vitest"
import type { LogAnalysisContext, LogEvent, LogIndexedKill, LogSessionDetail } from "@/api/logAnalysis"
import { analyzeIndexedSession, analyzeLog, buildIndexedSessionSummary, buildLogSessionIndex } from "./analysis"

const CONTEXT_KINDS = new Set<LogEvent["k"]>([
    "dunEnter",
    "enterGuide",
    "dunInit",
    "soloFloor",
    "soloInit",
    "map",
    "level",
    "taskbar",
    "hbEnter",
    "region",
    "eidInit",
    "slotSet",
    "slotName",
    "slotEn",
    "slotText",
    "panelSkill",
])

function normalizedEvents(events: LogEvent[]): LogEvent[] {
    let lastRaw: number | null = null
    let lastT = 0
    let offset = 0
    return events.map(event => {
        if (lastRaw !== null && event.t < lastRaw - 60) offset = lastT + 1 - event.t
        lastRaw = event.t
        lastT = event.t + offset
        return { ...event, t: lastT }
    })
}

function makeDetail(events: LogEvent[], ordinal: number): LogSessionDetail & { context: LogAnalysisContext } {
    const sessions = analyzeLog(events)
    const segment = buildLogSessionIndex(events)[ordinal]
    const normalized = normalizedEvents(events)
    const buckets = new Map<string, { eid: number; pre: string; count: number }>()
    for (const event of normalized.slice().sort((a, b) => a.t - b.t)) {
        if (event.k !== "skill") continue
        const pre = String(event.skillId).slice(0, 4)
        const key = `${event.eid}|${pre}`
        const bucket = buckets.get(key) ?? { eid: event.eid, pre, count: 0 }
        bucket.count++
        buckets.set(key, bucket)
    }
    const context: LogAnalysisContext = {
        events: normalized.filter(event => CONTEXT_KINDS.has(event.k)),
        skills: [...buckets.values()],
    }
    const session = sessions[ordinal]
    const kills: LogIndexedKill[] = [...session.kills, ...session.summons]
        .sort((a, b) => a.t - b.t)
        .map(kill => {
            if (kill.objId === null) throw new Error("夹具死亡缺少对象编号")
            const death = normalized.find(
                event =>
                    (event.k === "death" || event.k === "deadDetail") &&
                    event.objId === kill.objId &&
                    event.eid === kill.eid &&
                    Math.abs(event.t - kill.t) <= 5
            )
            return {
                t: kill.t,
                bp: kill.bp,
                objId: kill.objId,
                eid: kill.eid,
                createType: death?.k === "death" || death?.k === "deadDetail" ? death.createType : null,
                creatorId: death?.k === "death" || death?.k === "deadDetail" ? death.creatorId : null,
                x: kill.x,
                y: kill.y,
                z: kill.z,
                reason: kill.reason,
                source: "realDead",
            }
        })
    const from = Math.min(segment.start, segment.enterT) - 300
    const to = Math.max(segment.end, segment.settleT ?? segment.end) + 20
    return {
        sourceId: "fixture",
        generation: 1,
        contextVersion: 1,
        sessionId: segment.sessionId,
        version: segment.version,
        segment,
        context,
        events: normalized.filter(event => event.t >= from && event.t <= to),
        kills,
        bytesRead: 1024,
    }
}

function fixture(): LogEvent[] {
    const events: LogEvent[] = [
        { t: 1, k: "map", name: "/Game/Maps/TestMap" },
        { t: 2, k: "eidInit", bp: "BP_PhantomCharacter_Test_C_7", eid: 7 },
        { t: 3, k: "slotSet", slot: "phantom", bp: "BP_PhantomCharacter_Test_C_7" },
        { t: 4, k: "skill", eid: 7, skillId: 240101, localRole: 0 },
        { t: 480, k: "slotName", key: "UI_CHAR_NAME_101" },
        { t: 481, k: "slotEn", code: "Fushu" },
        { t: 482, k: "slotText", text: "扶疏" },
    ]
    for (let i = 0; i < 5; i++) {
        const t = 500 + 500 * i
        events.push(
            { t, k: "dunEnter", dungeonId: 40604 },
            { t: t + 1, k: "dunInit", mode: "AsyncCombat" },
            { t: t + 4, k: "unitCreate", eid: 2, unitId: 8513605, unitType: "Monster", x: 4, y: 5, z: 6 },
            { t: t + 10, k: "skill", eid: 1, skillId: 410321, localRole: 1 },
            { t: t + 11, k: "hit", x: 8, y: 9, z: 10 },
            { t: t + 12, k: "realDead", bp: "BP_Boss_Kuxiu", objId: 10 + i },
            {
                t: t + 12.1,
                k: "death",
                bp: "BP_Boss_Kuxiu",
                objId: 10 + i,
                eid: 2,
                createType: "StaticCreator",
                creatorId: 8513605,
            },
            { t: t + 12.2, k: "deathLoc", x: 1, y: 2, z: 3 },
            { t: t + 12.3, k: "reason", bp: "BP_Boss_Kuxiu", objId: 10 + i, reason: "Damage" },
            { t: t + 14, k: "mvp", index: 1, name: "昵称", damage: 1000 + i, score: 1 },
            { t: t + 15, k: "finish", dungeonId: 40604, ok: true, playerTime: 15, gameTime: 20 },
            { t: t + 16, k: "settle", dungeonId: 40604, win: true, playerTime: 15 },
            { t: t + 25, k: "reward", json: '{"type":"reward","id":14,"name":"赤色残响","rarity":4,"count":2}' }
        )
    }
    events.push({ t: 3000, k: "taskbar", id: 40604, status: "complete", name: "最终记录的副本名" })
    return events
}

describe("索引详情分析", () => {
    it("五场按需详情逐字段等于全量，摘要不需要历史详情", () => {
        const events = fixture()
        const expected = analyzeLog(events)
        expect(expected).toHaveLength(5)
        for (let i = 0; i < expected.length; i++) {
            const detail = makeDetail(events, i)
            expect(detail.events.length).toBeLessThan(events.length)
            expect(analyzeIndexedSession(detail)).toEqual(expected[i])
            expect(buildIndexedSessionSummary(detail.segment, detail.context)).toMatchObject({
                index: i,
                label: expected[i].label,
                info: expected[i].info,
                time: expected[i].settleT,
            })
        }
    })

    it("全局槽位前置状态和技能推断不因读取窗口丢失", () => {
        const events = fixture()
        const detail = makeDetail(events, 0)
        expect(detail.events.some(event => event.k === "slotSet")).toBe(false)
        const session = analyzeIndexedSession(detail)
        expect(session.party.find(slot => slot.eid === 7)).toMatchObject({ name: "扶疏", charId: 2401, en: "Fushu" })
        expect(session.info.dungeonName).toBe("最终记录的副本名")
        expect(session).toEqual(analyzeLog(events)[0])
    })

    it("使用可信全局死亡集合，不复活被对象池全局去重的历史别名", () => {
        const events = fixture()
        events.splice(14, 0, {
            t: 513,
            k: "death",
            bp: "BP_Mon_Gr_Jichong",
            objId: 900,
            eid: 20,
            createType: "",
            creatorId: 0,
        })
        events.splice(events.length - 1, 0, {
            t: 2513,
            k: "death",
            bp: "BP_Mon_Gr_Jichong",
            objId: 900,
            eid: 20,
            createType: "",
            creatorId: 0,
        })
        const detail = makeDetail(events, 4)
        expect(detail.events.some(event => event.k === "death" && event.objId === 900)).toBe(true)
        expect(detail.kills.some(kill => kill.objId === 900)).toBe(false)
        expect(analyzeIndexedSession(detail)).toEqual(analyzeLog(events)[4])
    })

    it("规范化时间不再次换纪元，保持原场次编号和未结算尾场", () => {
        const events: LogEvent[] = [
            { t: 1000, k: "dunEnter", dungeonId: 40604 },
            { t: 1010, k: "realDead", bp: "BP_Boss_Kuxiu", objId: 1 },
            { t: 1015, k: "finish", dungeonId: 40604, ok: true, playerTime: 15 },
            { t: 20, k: "dunEnter", dungeonId: 21701 },
            { t: 30, k: "realDead", bp: "BP_Mon_Gr_Jichong", objId: 2 },
        ]
        const detail = makeDetail(events, 1)
        expect(detail.segment.enterT).toBe(1026)
        expect(detail.segment.settleT).toBeNull()
        expect(analyzeIndexedSession(detail)).toEqual(analyzeLog(events)[1])
    })

    it("全局角色频数相同时保持首次时间序列顺序", () => {
        const events = fixture()
        events.splice(4, 0, { t: 5, k: "skill", eid: 7, skillId: 420101, localRole: 0 })
        expect(analyzeIndexedSession(makeDetail(events, 0))).toEqual(analyzeLog(events)[0])
    })

    it("拒绝详情与索引版本不匹配", () => {
        const detail = makeDetail(fixture(), 0)
        expect(() => analyzeIndexedSession({ ...detail, version: detail.version + 1 })).toThrow("版本不一致")
        expect(() => analyzeIndexedSession({ ...detail, sessionId: "other" })).toThrow("版本不一致")
    })

    it("详情载荷不重复发送上下文，调用方提供同版本索引上下文", () => {
        const events = fixture()
        const { context, ...detail } = makeDetail(events, 0)
        expect(analyzeIndexedSession(detail, context)).toEqual(analyzeLog(events)[0])
        expect(() => analyzeIndexedSession(detail)).toThrow("缺少索引上下文")
    })
})
