import { describe, expect, it } from "vitest"
import { charMap } from "@/data"
import { createAssistBuildFromSettings, createCharBuildFromSettings } from "@/data/CharBuildHelper"
import { type CharSettings, createDefaultCharSettings, normalizeCharSettings } from "@/data/charSettings"
import { resolveBuffSourceBadge } from "../buff-source-badge"

const charId = (name: string) => charMap.get(name)!.id
const skillName = (id: number) => charMap.get(id)?.技能?.[1]?.名称 ?? ""
const translate = (text: string) => text

/** 最小可用主控配置：关溯源、清空武器 / 中枢，隔离装备来源 */
function baseSettings(mainName: string): CharSettings {
    const settings = createDefaultCharSettings()
    settings.baseName = skillName(charId(mainName))
    settings.charSkillLevel = [10, 10, 10]
    settings.traceOffRoots = [1, 2, 3, 4, 5, 6, 7]
    settings.meleeWeapon = 0
    settings.rangedWeapon = 0
    settings.auraMod = 0
    return settings
}

/** 绑定协战角色并写入其角色卡 MOD */
function withAssist(settings: CharSettings, side: "assist1" | "assist2", assistName: string, mods: [number, number][]): CharSettings {
    const id = charId(assistName)
    if (side === "assist1") settings.team1 = id
    else settings.team2 = id
    const assist = side === "assist1" ? settings.assist1 : settings.assist2
    const next = {
        ...assist,
        charLevel: 80,
        charSkillLevel: [10, 10, 10] as [number, number, number],
        baseName: charMap.get(id)?.技能?.[0]?.名称 ?? "",
        enabled: true,
        charMods: [...mods, ...assist.charMods.slice(mods.length)],
    }
    if (side === "assist1") settings.assist1 = next
    else settings.assist2 = next
    return settings
}

describe("来源 badge：非本构筑位来源命名", () => {
    it("协战 MOD 派生团队 BUFF 显示来源角色名", () => {
        const mainId = charId("松露与榛子")
        const settings = withAssist(baseSettings("松露与榛子"), "assist2", "法露茜", [[56153, 10]])
        settings.team2Weapon = 20601
        const build = createCharBuildFromSettings(mainId, normalizeCharSettings(settings))!
        const buff = build.buffs.find(item => item.名称 === "羽翼·鼓舞·背水(风)")!
        expect(resolveBuffSourceBadge(build, buff, translate)).toBe("法露茜")
    })

    it("协战武器 (队友) BUFF 显示来源角色名（不与 BUFF 名重复）", () => {
        const mainId = charId("菲娜")
        const settings = withAssist(baseSettings("菲娜"), "assist1", "扶疏", [])
        settings.team1Weapon = 10502
        const build = createCharBuildFromSettings(mainId, normalizeCharSettings(settings))!
        const buff = build.buffs.find(item => item.名称 === "泽世的慈雨(队友)")!
        expect(resolveBuffSourceBadge(build, buff, translate)).toBe("扶疏")
    })

    it("其他角色来源的手动 BUFF 显示角色名", () => {
        const settings = baseSettings("贝蕾妮卡")
        settings.buffs = [["松露与榛子助战", 1]]
        const build = createCharBuildFromSettings(charId("贝蕾妮卡"), normalizeCharSettings(settings))!
        const buff = build.buffs.find(item => item.名称 === "松露与榛子助战")!
        expect(resolveBuffSourceBadge(build, buff, translate)).toBe("松露与榛子")
    })

    it("本角色自己的 BUFF 不展示 badge", () => {
        // 开 4 根源：canonical 菲娜4溯 由溯源区注入（手动同名条目在队时按双计防护跳过）
        const settings = baseSettings("菲娜")
        settings.traceOffRoots = [1, 2, 3, 5, 6, 7]
        settings.buffs = [["菲娜4溯", 1]]
        const build = createCharBuildFromSettings(charId("菲娜"), normalizeCharSettings(settings))!
        const buff = build.buffs.find(item => item.名称 === "菲娜4溯")!
        expect(resolveBuffSourceBadge(build, buff, translate)).toBeUndefined()
    })

    it("本构筑位自己装备的 MOD 团队条目不展示 badge", () => {
        const settings = baseSettings("松露与榛子")
        settings.charMods[0] = [510101, 10]
        const build = createCharBuildFromSettings(charId("松露与榛子"), normalizeCharSettings(settings))!
        const buff = build.buffs.find(item => item.名称 === "榛子大冲击")!
        expect(resolveBuffSourceBadge(build, buff, translate)).toBeUndefined()
    })

    it("协战面板里主控 MOD 派生条目优先显示主控角色名，缺映射时回退魔之楔名", () => {
        const mainId = charId("松露与榛子")
        const settings = withAssist(baseSettings("松露与榛子"), "assist1", "扶疏", [])
        settings.team1Weapon = 20601
        settings.charMods[0] = [510101, 10]
        const build = createAssistBuildFromSettings(normalizeCharSettings(settings), "assist1", undefined, { mainCharId: mainId })!
        const buff = build.buffs.find(item => item.名称 === "榛子大冲击")!
        expect(buff.source).toMatchObject({ kind: "mod", id: 510101, ownerSide: "main" })
        expect(resolveBuffSourceBadge(build, buff, translate)).toBe("大冲击")
        expect(resolveBuffSourceBadge(build, buff, translate, { main: "松露与榛子" })).toBe("松露与榛子")
    })
})
