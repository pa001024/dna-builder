import { describe, expect, it } from "vitest"
import { createDefaultAssistSideSettings, createDefaultCharSettings } from "@/data/charSettings"
import { NodeType } from "@/store/nodeEditorTypes"
import { createImportedGraphSpec, isEmptyAssistForMigration } from "@/utils/importCharSettingsToNodeEditor"

describe("导入规格协战关联自动添加", () => {
    it("空 loadout 判定", () => {
        expect(isEmptyAssistForMigration(createDefaultAssistSideSettings())).toBe(true)
        expect(isEmptyAssistForMigration({ ...createDefaultAssistSideSettings(), auraMod: 31524 })).toBe(false)
        expect(isEmptyAssistForMigration({ ...createDefaultAssistSideSettings(), buffs: [["某BUFF", 2] as [string, number]] })).toBe(false)
        expect(isEmptyAssistForMigration({ ...createDefaultAssistSideSettings(), targetFunction: "1" })).toBe(false)
        expect(isEmptyAssistForMigration({ ...createDefaultAssistSideSettings(), customVariables: [["a", "1"]] })).toBe(false)
        expect(isEmptyAssistForMigration({ ...createDefaultAssistSideSettings(), modVariants: [{ 中枢: 0 } as never] })).toBe(false)
    })

    it("空协战 + 分享关联 → 自动创建在线构筑节点并连入对应端口", () => {
        const settings = {
            ...createDefaultCharSettings(),
            team1: 4201,
            team1Weapon: 10206,
            team1Build: "link-assist1",
            team2Build: "-",
        }
        const spec = createImportedGraphSpec("煜明", settings)
        const online = spec.nodes.filter(node => node.type === NodeType.ONLINE_BUILD)
        expect(online).toHaveLength(1)
        expect(online[0].data.buildId).toBe("link-assist1")
        const buffId = spec.nodes.find(node => node.type === NodeType.BUFF_INPUT)?.id
        expect(buffId).toBeTruthy()
        expect(spec.edges).toContainEqual({ source: online[0].id, target: buffId, sourceHandle: "build", targetHandle: "assist1" })
    })

    it("静态有内容时不自动添加（不断开用户数据）", () => {
        const settings = {
            ...createDefaultCharSettings(),
            team1: 4201,
            team1Weapon: 10206,
            team1Build: "link-assist1",
            assist1: { ...createDefaultAssistSideSettings(), buffs: [["某BUFF", 2] as [string, number]] },
        }
        const spec = createImportedGraphSpec("煜明", settings)
        expect(spec.nodes.filter(node => node.type === NodeType.ONLINE_BUILD)).toHaveLength(0)
        expect(spec.edges.some(edge => edge.targetHandle === "assist1")).toBe(false)
    })

    it("无分享关联时不自动添加", () => {
        const settings = { ...createDefaultCharSettings(), team1: 4201, team1Weapon: 10206, team1Build: "-" }
        const spec = createImportedGraphSpec("煜明", settings)
        expect(spec.nodes.filter(node => node.type === NodeType.ONLINE_BUILD)).toHaveLength(0)
    })
})
