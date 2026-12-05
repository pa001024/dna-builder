import { describe, expect, it } from "vitest"
import { mergeAutobuildResultSettings } from "../CalcWasm"
import { type CharSettings, createDefaultCharSettings, normalizeCharSettings } from "../charSettings"

/**
 * 自动配装结果 settings 的合并口径：内核序列化是「变换后请求副本」的回吐，
 * 落盘时只允许回填搜索管理的字段（MOD 槽位 / 武器 / 特效等级），其余字段以调用方原始配置为真源。
 * 回归场景：被溯源规则覆盖的手动 BUFF（菲娜被动(团队)）在请求期被移入载荷，
 * 旧实现整体落盘内核结果时该 BUFF 永久丢失（实测 -3.9% 总目标）。
 */

/** 构造一份带手动 BUFF 与内核未知字段的配置 */
function createInputSettings(): CharSettings {
    const settings = normalizeCharSettings({
        ...createDefaultCharSettings(),
        mainTargetEnabled: false,
        buffs: [
            ["菲娜被动(团队)", 1],
            ["自定义BUFF", 1],
        ],
        actions: { enable: false, i: [], b: [], hp: [], bgs: [] },
    } as unknown as CharSettings)
    return settings
}

describe("mergeAutobuildResultSettings", () => {
    it("非托管字段以输入为真源：内核序列化丢失的字段全部存活", () => {
        const input = createInputSettings()
        // 模拟内核回程：buffs 里被规则覆盖 / 自动派生的条目被剔除，未知字段丢失
        const kernelResult = {
            ...JSON.parse(JSON.stringify(input)),
            buffs: [["自定义BUFF", 1]],
            meleeMods: [[52004, 10], null, null, null, null, null, null, null],
        }
        delete (kernelResult as Record<string, unknown>).mainTargetEnabled
        delete (kernelResult as Record<string, unknown>).actions

        const merged = mergeAutobuildResultSettings(input, kernelResult as unknown as CharSettings)
        expect(merged.buffs).toEqual(input.buffs)
        expect((merged as unknown as Record<string, unknown>).mainTargetEnabled).toBe(false)
        expect((merged as unknown as Record<string, unknown>).actions).toEqual((input as unknown as Record<string, unknown>).actions)
    })

    it("托管字段以内核结果为准：槽位 / 武器 / 特效等级被回填", () => {
        const input = createInputSettings()
        const kernelResult = {
            ...JSON.parse(JSON.stringify(input)),
            meleeWeapon: 10107,
            meleeWeaponRefine: 3,
            meleeMods: [[52004, 10], [52102, 10], null, null, null, null, null, null],
            charMods: [[51911, 10], null, null, null, null, null, null, null],
            effectConfig: { "m:52004": 0 },
        }
        const merged = mergeAutobuildResultSettings(input, kernelResult as unknown as CharSettings)
        expect(merged.meleeWeapon).toBe(10107)
        expect(merged.meleeWeaponRefine).toBe(3)
        expect(merged.meleeMods[0]).toEqual([52004, 10])
        expect(merged.charMods[0]).toEqual([51911, 10])
        expect((merged as unknown as Record<string, unknown>).effectConfig).toEqual({ "m:52004": 0 })
        // 内核未改写的武器侧：同样来自内核结果（值与输入一致，但口径是以内核为准）
        expect(merged.rangedWeapon).toBe(kernelResult.rangedWeapon)
    })

    it("回退场景（内核原样回吐输入槽位）：合并后与输入求值等价", () => {
        const input = createInputSettings()
        const kernelResult = JSON.parse(JSON.stringify(input)) as CharSettings
        const merged = mergeAutobuildResultSettings(input, kernelResult)
        // 槽位 / BUFF / 未知字段逐项一致
        expect(merged.meleeMods).toEqual(input.meleeMods)
        expect(merged.charMods).toEqual(input.charMods)
        expect(merged.buffs).toEqual(input.buffs)
        expect(merged.transcend).toEqual(input.transcend)
    })

    it("输入对象不被修改", () => {
        const input = createInputSettings()
        const buffsBefore = JSON.stringify(input.buffs)
        const kernelResult = { ...JSON.parse(JSON.stringify(input)), meleeMods: [[52004, 10]] }
        mergeAutobuildResultSettings(input, kernelResult as unknown as CharSettings)
        expect(JSON.stringify(input.buffs)).toBe(buffsBefore)
    })
})
