import { describe, expect, it } from "vitest"
import { ref } from "vue"
import { createDefaultCharSettings, normalizeCharSettings } from "@/composables/useCharSettings"
import { CharBuild, LeveledChar, LeveledWeapon } from "@/data"
import { createCharBuildFromSettings } from "@/data/CharBuildHelper"
import { createBuildFromSnapshot, createWorkerSnapshot } from "@/data/CharBuildSnapshot"

/**
 * 快照跨线程前的 JSON 洗消回归：配装页设置是深层 ref，customVariables 等数组按引用
 * 存进构筑实例，深层代理的数组直接 structuredClone/postMessage 会抛 DataCloneError
 *（`build.current` 在线上真实构筑上 30s 超时即此原因）。用非空变量表复现该形态。
 */
function buildFromReactiveSettings() {
    const settings = ref(
        normalizeCharSettings({
            ...createDefaultCharSettings(),
            baseName: "潜入夜色",
            customVariables: [
                ["[迸发射击]用时", "1.2"],
                ["[校准]用时", "[迸发射击]用时/2"],
            ],
        })
    ).value
    return createCharBuildFromSettings(3104, settings, undefined as never)
}

describe("createWorkerSnapshot", () => {
    it("响应式设置下的快照可结构化克隆", () => {
        const snapshot = createWorkerSnapshot(buildFromReactiveSettings())
        expect(() => structuredClone(snapshot)).not.toThrow()
    })

    it("洗消后的快照重建伤害一致", () => {
        const build = buildFromReactiveSettings()
        const snapshot = createWorkerSnapshot(build)
        expect(createBuildFromSnapshot(snapshot).calculate()).toBe(build.calculate())
    })
})

/** 含 310201 升华替换的构筑：终结技[清扫机]射击倍率改写为 903.552% × 15 */
function buildWithSkillReplacement() {
    return new CharBuild({
        char: new LeveledChar("希尔妲"),
        skillLevel: [10, 10, 10],
        hpPercent: 1,
        resonanceGain: 0,
        buffs: [],
        melee: new LeveledWeapon(10302),
        ranged: new LeveledWeapon(20201),
        baseName: "高温清扫",
        skillReplacements: {
            310201: { id: 310212, 名称: "高温清扫", 类型: "伤害" },
            310202: {
                字段改写: { "[轻型清扫机]伤害": { 值: 135.5328 }, "[重型清扫机]伤害": { 值: 135.5328 } },
            },
        },
    })
}

describe("升华技能替换快照（U83b-fix）", () => {
    it("快照携带替换载荷，重建后的终结技字段仍是改写后的数值", () => {
        const build = buildWithSkillReplacement()
        const snapshot = createWorkerSnapshot(build)
        expect(snapshot.skillReplacements?.[310201]).toMatchObject({ id: 310212 })
        expect(snapshot.skillReplacements?.[310202]).toMatchObject({ 字段改写: { "[轻型清扫机]伤害": { 值: 135.5328 } } })
        expect(() => structuredClone(snapshot)).not.toThrow()

        const restored = createBuildFromSnapshot(snapshot)
        expect(
            restored.charSkills.find(skill => skill.名称 === "倾情服务")?.字段.find(field => field.名称 === "[轻型清扫机]伤害")?.值
        ).toBeCloseTo(135.5328, 9)
        expect(restored.calculate()).toBeCloseTo(build.calculate(), 9)
    })

    it("worker 快照重建伤害与主线程一致", () => {
        const build = buildWithSkillReplacement()
        const restored = createBuildFromSnapshot(createWorkerSnapshot(build))
        expect(restored.calculate()).toBeCloseTo(build.calculate(), 8)
    })
})
