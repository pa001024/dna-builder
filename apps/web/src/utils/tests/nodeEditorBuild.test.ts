import { describe, expect, it } from "vitest"
import { createDefaultCharSettings } from "@/composables/useCharSettings"
import { charMap, modData } from "@/data"
import { createCharBuildFromSettings } from "@/data/CharBuildHelper"
import { resolveHighestActiveRoot, TRACE_LEVEL_MAX, type TraceStack } from "@/data/traceEffects"
import { NodeType } from "@/store/nodeEditorTypes"
import {
    type BuildGraphNode,
    collectCoreInputNodes,
    collectNumericParamVectors,
    collectVariableVectors,
    composeVectorInput,
    computeVectorStat,
    convertWiredBuildToAssist,
    createBuildContextFromInputs,
    createBuildContextFromJSONText,
    createBuildContextFromSettings,
    createBuildContextsFromInputs,
    createExpressionVectorOutput,
    createSettingsFromNodeInputs,
    createVectorDecomposeOutput,
    deriveTeamBuffs,
    ensureNodeModSettings,
    mergeBuffEntries,
    migrateLegacyTeamBuffs,
    type NodeBuildInputs,
    normalizeLabeledVector,
    normalizeNumericParamValue,
    readNodeVectorValues,
    readVectorCalcMode,
    reconcileTeamBuffs,
    resolveBuffSourceNode,
    resolveWiredAssists,
    serializeBuildContext,
    sortDownstreamIds,
    withExpressionSettings,
} from "@/utils/nodeEditorBuild"
import { CORE_INPUT } from "@/utils/nodeEditorPorts"

const CHAR_ID = 3104

/**
 * 构造节点图输入：角色节点携带角色级配置，自定义变量由独立输入端口提供。
 * @returns 节点图输入与原始配置
 */
function createInputs() {
    const settings = {
        ...createDefaultCharSettings(),
        baseName: "潜入夜色",
    }
    const charNode: BuildGraphNode = {
        id: "char",
        type: NodeType.CHAR_INPUT,
        data: { charId: CHAR_ID, charLevel: 80 },
    }
    const customVarsNode: BuildGraphNode = {
        id: "vars",
        type: NodeType.CUSTOM_VARS_INPUT,
        data: {
            customVariables: [
                ["倍率", "2"],
                ["额外", "3"],
            ],
        },
    }
    const inputs: NodeBuildInputs = {
        charInput: charNode,
        modInputs: [],
        buffInputs: [],
        customVarsInput: customVarsNode,
        duplicates: [],
    }
    return { inputs, settings }
}

describe("nodeEditorBuild", () => {
    it("自定义变量组作为输入参与构筑，目标函数不在核心上求值", () => {
        const { inputs } = createInputs()
        const { charId, settings } = createSettingsFromNodeInputs(inputs)

        expect(charId).toBe(CHAR_ID)
        expect(settings.targetFunction).toBe("")
        expect(settings.customVariables).toEqual([
            ["倍率", "2"],
            ["额外", "3"],
        ])
    })

    it("未连接自定义变量组时不会回退到角色节点旧快照", () => {
        const { inputs } = createInputs()
        inputs.charInput!.data.settings = {
            ...createDefaultCharSettings(),
            targetFunction: "旧目标",
            customVariables: [["旧变量", "1"]],
        }
        inputs.customVarsInput = undefined

        const { settings: resolved } = createSettingsFromNodeInputs(inputs)
        expect(resolved.targetFunction).toBe("")
        expect(resolved.customVariables).toEqual([])
    })

    it("角色节点只读取自身显式字段，忽略旧 settings 快照", () => {
        const { inputs } = createInputs()
        inputs.charInput!.data.extraMastery = "长柄"
        inputs.charInput!.data.settings = {
            ...createDefaultCharSettings(),
            charLevel: 1,
            isRouge: true,
            extraMastery: "双枪",
        }

        const { settings: resolved } = createSettingsFromNodeInputs(inputs)
        expect(resolved.charLevel).toBe(80)
        expect(resolved.isRouge).toBe(false)
        expect(resolved.extraMastery).toBe("长柄")
    })

    it("自定义变量可在 wasm/TS 同口径的目标函数中求值", () => {
        const { inputs } = createInputs()
        const { context } = createBuildContextFromInputs(inputs)
        expect(context).toBeDefined()

        const charBuild = context!.charBuild
        const attack = charBuild.calculateAttributes().攻击
        expect(charBuild.calculateTargetFunction(undefined, "倍率 * 攻击")).toBeCloseTo(attack * 2, 6)
        expect(charBuild.calculateTargetFunction(undefined, "额外 * 攻击")).toBeCloseTo(attack * 3, 6)
    })

    it("没有角色输入时不创建构筑上下文", () => {
        const { inputs } = createInputs()
        const { context, missing } = createBuildContextFromInputs({ ...inputs, charInput: undefined })
        expect(context).toBeUndefined()
        expect(missing).toContain("角色")
    })

    it("核心节点按端口 handle 收集输入，不再扫描下游节点", () => {
        const { inputs } = createInputs()
        const charNode = inputs.charInput!
        const customVarsNode = inputs.customVarsInput!
        const buffNode: BuildGraphNode = { id: "buff", type: NodeType.BUFF_INPUT, data: { buffs: [] } }
        const enemyNode: BuildGraphNode = { id: "enemy", type: NodeType.ENEMY_INPUT, data: {} }
        const nodes = [charNode, customVarsNode, buffNode, enemyNode]
        const edges = [
            { source: "char", target: "core", sourceHandle: "char", targetHandle: CORE_INPUT.char },
            { source: "vars", target: "core", sourceHandle: "customVariables", targetHandle: CORE_INPUT.customVariables },
            { source: "buff", target: "core", sourceHandle: "buff", targetHandle: CORE_INPUT.buff },
            { source: "enemy", target: "core", sourceHandle: "enemy", targetHandle: CORE_INPUT.enemy },
        ]

        const collected = collectCoreInputNodes(nodes, edges, "core")
        expect(collected.charInput?.id).toBe("char")
        expect(collected.customVarsInput?.id).toBe("vars")
        expect(collected.buffInputs.map(node => node.id)).toEqual(["buff"])
        expect(collected.enemyInput?.id).toBe("enemy")

        // 未连接端口的节点不会被静默并入核心
        const onlyChar = collectCoreInputNodes(nodes, [edges[0]], "core")
        expect(onlyChar.customVarsInput).toBeUndefined()
    })

    it("BUFF 合并：并集保留两边条目，同名取最高等级", () => {
        expect(
            mergeBuffEntries(
                [
                    ["攻击", 2],
                    ["防御", 3],
                ],
                [
                    ["攻击", 5, 0.5],
                    ["暴击", 1],
                ],
                "union"
            )
        ).toEqual([
            ["攻击", 5, 0.5],
            ["防御", 3],
            ["暴击", 1],
        ])
        // 等级相同时取覆盖率更高的一份
        expect(mergeBuffEntries([["极速", 3, 0.5]], [["极速", 3]], "union")).toEqual([["极速", 3]])
    })

    it("BUFF 合并：交集只保留两边共有条目，等级与覆盖率取较低值", () => {
        expect(
            mergeBuffEntries(
                [
                    ["攻击", 2],
                    ["防御", 3, 0.6],
                ],
                [
                    ["攻击", 5, 0.5],
                    ["暴击", 1],
                ],
                "intersect"
            )
        ).toEqual([["攻击", 2, 0.5]])
    })

    it("核心节点的 BUFF 端口穿透合并节点读取合并结果", () => {
        const nodes: BuildGraphNode[] = [
            {
                id: "buffA",
                type: NodeType.BUFF_INPUT,
                data: {
                    label: "BUFF A",
                    buffs: [
                        ["攻击", 2],
                        ["防御", 3],
                    ],
                },
            },
            {
                id: "buffB",
                type: NodeType.BUFF_INPUT,
                data: {
                    label: "BUFF B",
                    buffs: [
                        ["攻击", 5, 0.5],
                        ["暴击", 1],
                    ],
                    customBuff: [["攻击", 10]],
                    team1: 3101,
                    team1Weapon: 10206,
                },
            },
            { id: "merge", type: NodeType.BUFF_MERGE, data: { label: "合并", mergeMode: "union" } },
        ]
        const edges = [
            { source: "buffA", target: "merge", sourceHandle: "buff", targetHandle: "left" },
            { source: "buffB", target: "merge", sourceHandle: "buff", targetHandle: "right" },
            { source: "merge", target: "core", sourceHandle: "buff", targetHandle: CORE_INPUT.buff },
        ]

        const collected = collectCoreInputNodes(nodes, edges, "core")
        expect(collected.buffInputs).toHaveLength(1)
        expect(collected.buffInputs[0].data).toMatchObject({
            label: "合并",
            buffs: [
                ["攻击", 5, 0.5],
                ["防御", 3],
                ["暴击", 1],
            ],
            // 自定义 BUFF 属性与队友配置取后一路
            customBuff: [["攻击", 10]],
            team1: 3101,
            team1Weapon: 10206,
        })

        // 交集模式随节点数据切换
        nodes[2].data.mergeMode = "intersect"
        expect(collectCoreInputNodes(nodes, edges, "core").buffInputs[0].data.buffs).toEqual([["攻击", 2, 0.5]])
    })

    it("BUFF 合并节点可串联，子合并先按自身模式求值", () => {
        const nodes: BuildGraphNode[] = [
            {
                id: "a",
                type: NodeType.BUFF_INPUT,
                data: {
                    buffs: [
                        ["攻击", 1],
                        ["防御", 2],
                    ],
                },
            },
            {
                id: "b",
                type: NodeType.BUFF_INPUT,
                data: {
                    buffs: [
                        ["攻击", 4],
                        ["暴击", 3],
                    ],
                },
            },
            { id: "inner", type: NodeType.BUFF_MERGE, data: { mergeMode: "intersect" } },
            {
                id: "c",
                type: NodeType.BUFF_INPUT,
                data: {
                    buffs: [
                        ["攻击", 2],
                        ["防御", 5],
                    ],
                },
            },
            { id: "outer", type: NodeType.BUFF_MERGE, data: { mergeMode: "union" } },
        ]
        const edges = [
            { source: "a", target: "inner", targetHandle: "left" },
            { source: "b", target: "inner", targetHandle: "right" },
            { source: "inner", target: "outer", targetHandle: "left" },
            { source: "c", target: "outer", targetHandle: "right" },
            { source: "outer", target: "core", targetHandle: CORE_INPUT.buff },
        ]

        const collected = collectCoreInputNodes(nodes, edges, "core")
        // inner 交集 = [攻击1]；outer 并集 = [攻击2, 防御5]
        expect(collected.buffInputs[0].data.buffs).toEqual([
            ["攻击", 2],
            ["防御", 5],
        ])
    })

    it("BUFF 节点携带的队友 / 特效 / 魔灵输入按端口写入构筑配置", () => {
        const { inputs } = createInputs()
        inputs.buffInputs.push({
            id: "buff",
            type: NodeType.BUFF_INPUT,
            data: { buffs: [["助战50攻", 2]], team1: 3101, team1Weapon: 10206 },
        })
        inputs.effectInput = {
            id: "effect",
            type: NodeType.EFFECT_INPUT,
            data: { useGlobal: true, effectConfig: { "m:1": 3 } },
        }
        inputs.petInput = {
            id: "pet",
            type: NodeType.PET_INPUT,
            data: { petId: 300001, petLevel: 2, petCoverage: 0.5, petAutoCoverage: false, traits: [] },
        }

        const { settings } = createSettingsFromNodeInputs(inputs)
        expect(settings.team1).toBe(3101)
        expect(settings.team1Weapon).toBe(10206)
        expect(settings.buffs).toContainEqual(["助战50攻", 2])
        expect(settings.useGlobal).toBe(true)
        expect(settings.effectConfig).toEqual({ "m:1": 3 })
        expect(settings.petId).toBe(300001)
        expect(settings.petLevel).toBe(2)
        expect(settings.petCoverage).toBe(0.5)
        expect(settings.petAutoCoverage).toBe(false)
    })

    it("助战 BUFF 作为普通 BUFF 参与求值，等级以用户手选的条目为准", () => {
        const { inputs } = createInputs()
        inputs.buffInputs.push({
            id: "buff",
            type: NodeType.BUFF_INPUT,
            data: {
                buffs: [["煜明7溯", 2]],
                team1: 4201,
                team2: 2401,
                team1Weapon: 10203,
                team2Weapon: 10502,
            },
        })

        const { settings } = createSettingsFromNodeInputs(inputs)
        expect(settings.buffs).toContainEqual(["煜明7溯", 2])
        // 节点未手选的助战条目不会以隐藏派生层混入
        expect(settings.buffs.filter(([name]) => name === "煜明7溯")).toHaveLength(1)
        expect(settings.buffs.every(([name]) => name !== "煜明E")).toBe(true)
    })

    it("切换队友时助战 BUFF 作为普通条目增删，保留手选等级", () => {
        const ids = [2401, 10502, 4201, 10203]
        const initial = reconcileTeamBuffs([["煜明7溯", 2]], [], ids)
        expect(initial).toContainEqual(["煜明7溯", 2])
        expect(initial.map(([name]) => name)).toContain("煜明助战")

        // 取消煜明队友：其来源的助战条目（含手选的 煜明7溯）一并移除，与构筑页换队友的行为一致
        const removed = reconcileTeamBuffs(initial, ids, [2401, 10502])
        expect(removed.some(([name]) => name === "煜明助战")).toBe(false)
        expect(removed.some(([name]) => name === "煜明7溯")).toBe(false)

        // 切回煜明：重新补齐助战条目（顺序不影响求值）
        const restored = reconcileTeamBuffs(removed, [2401, 10502], ids)
        expect([...restored.map(([name]) => name)].sort()).toEqual([...initial.map(([name]) => name)].sort())
    })

    it("旧图 teamBuffs 派生层迁移：buffs 已含助战条目时直接丢弃覆盖层", () => {
        const buffs: [string, number][] = [
            ["煜明7溯", 2],
            ["扶疏助战", 1],
        ]
        const overlay = deriveTeamBuffs([2401, 10502, 4201, 10203])
        const migrated = migrateLegacyTeamBuffs(buffs, overlay)
        expect(migrated).toEqual(buffs)
        expect(migrated.some(([name, level]) => name === "煜明7溯" && level === 2)).toBe(true)
    })

    it("旧图 teamBuffs 派生层迁移：buffs 缺失助战条目时按派生层补齐", () => {
        const migrated = migrateLegacyTeamBuffs([], [["扶疏助战", 1]])
        expect(migrated).toEqual([["扶疏助战", 1]])
    })

    it("DOT 频率节点写入构筑配置", () => {
        const { inputs } = createInputs()
        inputs.dotInput = {
            id: "dot",
            type: NodeType.DOT_INPUT,
            data: { dotSettings: { skill: 2, melee: 1, ranged: 0, skillweapon: 0, forceOwnAdditionalDamage: true } },
        }
        const { settings } = createSettingsFromNodeInputs(inputs)
        expect(settings.dotSettings).toEqual({ skill: 2, melee: 1, ranged: 0, skillweapon: 0, forceOwnAdditionalDamage: true })
    })

    it("JSON 构筑文本解析为构筑上下文", () => {
        const { settings } = createInputs()
        const json = JSON.stringify({ charId: CHAR_ID, charSettings: JSON.stringify(settings) })
        const { context, error } = createBuildContextFromJSONText(json, { charId: CHAR_ID })
        expect(error).toBeUndefined()
        expect(context?.charId).toBe(CHAR_ID)
        expect(context?.settings.baseName).toBe("潜入夜色")

        expect(createBuildContextFromJSONText("{not json}", { charId: CHAR_ID }).error).toContain("JSON 解析失败")
    })

    it("JSON 构筑只接受标准 charSettings 文本，角色必须由角色端口提供", () => {
        const { settings } = createInputs()
        const json = JSON.stringify(settings)
        // 未连接角色端口时报错，不再从 JSON 读取 charId
        expect(createBuildContextFromJSONText(json).error).toContain("角色")
        const wrapped = JSON.stringify({ charId: CHAR_ID, charSettings: json })
        expect(createBuildContextFromJSONText(wrapped).error).toContain("角色")
        // 端口提供角色时解析成功；JSON 内携带的 charId 被忽略，端口非法 id 时报错
        const { context, error } = createBuildContextFromJSONText(json, { charId: CHAR_ID })
        expect(error).toBeUndefined()
        expect(context?.charId).toBe(CHAR_ID)
        expect(context?.settings.baseName).toBe("潜入夜色")
        const overridden = createBuildContextFromJSONText(wrapped, { charId: 9999 })
        expect(overridden.context).toBeUndefined()
        expect(overridden.error).toBeDefined()
    })

    it("构筑导出为标准 charSettings 文本（不带 charId），可回导", () => {
        const { settings } = createInputs()
        const built = createBuildContextFromSettings(CHAR_ID, settings)
        expect(built.error).toBeUndefined()
        const text = serializeBuildContext(built.context!)
        const parsed = JSON.parse(text)
        expect(parsed.charId).toBeUndefined()
        expect(parsed.charSettings).toBeUndefined()
        expect(parsed.baseName).toBe("潜入夜色")
        // 导出的标准文本配合角色端口可重新解析为同一构筑
        const { context, error } = createBuildContextFromJSONText(text, { charId: CHAR_ID })
        expect(error).toBeUndefined()
        expect(context?.charId).toBe(CHAR_ID)
        expect(context?.settings.baseName).toBe("潜入夜色")
    })

    it("自定义变量向量按变量名覆盖并展开为二维构筑", () => {
        const { inputs } = createInputs()
        const result = createBuildContextsFromInputs(inputs, [
            { id: "v1", variable: "倍率", values: [1, 2, 3], label: "向量1" },
            { id: "v2", variable: "额外", values: [10, 20, 30], label: "向量2" },
        ])
        expect(result.contexts).toHaveLength(9)
        expect(result.vector?.dimensions.map(dimension => dimension.values.length)).toEqual([3, 3])
        expect(result.vector?.labels).toHaveLength(9)
        expect(result.contexts[0].settings.customVariables.find(([name]) => name === "倍率")?.[1]).toBe("1")
        expect(result.contexts[1].settings.customVariables.find(([name]) => name === "额外")?.[1]).toBe("20")
        expect(result.contexts[4].settings.customVariables.find(([name]) => name === "倍率")?.[1]).toBe("2")
    })

    it("多个 MOD / BUFF 输入视为向量维度", () => {
        const { inputs } = createInputs()
        inputs.modInputs = [
            { id: "modA", type: NodeType.MOD_INPUT, data: { label: "MOD A" } },
            { id: "modB", type: NodeType.MOD_INPUT, data: { label: "MOD B" } },
        ]
        inputs.buffInputs = [
            { id: "buffA", type: NodeType.BUFF_INPUT, data: { label: "BUFF A", buffs: [] } },
            { id: "buffB", type: NodeType.BUFF_INPUT, data: { label: "BUFF B", buffs: [] } },
        ]
        const result = createBuildContextsFromInputs(inputs)
        expect(result.contexts).toHaveLength(4)
        expect(result.vector?.dimensions.map(dimension => dimension.values)).toEqual([
            ["MOD A", "MOD B"],
            ["BUFF A", "BUFF B"],
        ])
    })

    it("同名 MOD 输入的向量取值追加序号", () => {
        const { inputs } = createInputs()
        inputs.modInputs = [
            { id: "modA", type: NodeType.MOD_INPUT, data: { label: "MOD输入" } },
            { id: "modB", type: NodeType.MOD_INPUT, data: { label: "MOD输入" } },
        ]
        const result = createBuildContextsFromInputs(inputs)
        expect(result.vector?.dimensions[0].values).toEqual(["MOD输入", "MOD输入 #2"])
    })

    it("向量节点按变量行端口分别覆盖对应变量", () => {
        const nodes: BuildGraphNode[] = [
            {
                id: "vars",
                type: NodeType.CUSTOM_VARS_INPUT,
                data: {
                    customVariables: [
                        ["倍率", "1"],
                        ["额外", "2"],
                    ],
                },
            },
            { id: "vecA", type: NodeType.VECTOR_INPUT, data: { values: [1, 2], label: "倍率向量" } },
            { id: "vecB", type: NodeType.VECTOR_INPUT, data: { values: [10, 20], label: "额外向量" } },
        ]
        const edges = [
            { source: "vecA", target: "vars", sourceHandle: "vector", targetHandle: "vector-0" },
            { source: "vecB", target: "vars", sourceHandle: "vector", targetHandle: "vector-1" },
        ]
        expect(collectVariableVectors(nodes, edges, "vars")).toEqual([
            { id: "vecA", variable: "倍率", values: [1, 2], label: "倍率向量" },
            { id: "vecB", variable: "额外", values: [10, 20], label: "额外向量" },
        ])
    })

    it("旧图共享向量端口按向量节点的变量名兼容", () => {
        const nodes: BuildGraphNode[] = [
            { id: "vars", type: NodeType.CUSTOM_VARS_INPUT, data: { customVariables: [["倍率", "1"]] } },
            { id: "vec", type: NodeType.VECTOR_INPUT, data: { variable: "倍率", values: [1, 2], label: "向量输入" } },
        ]
        const edges = [{ source: "vec", target: "vars", sourceHandle: "vector", targetHandle: "vectors" }]
        expect(collectVariableVectors(nodes, edges, "vars")).toEqual([{ id: "vec", variable: "倍率", values: [1, 2], label: "向量输入" }])
    })

    it("核心节点连接两个 MOD 时自动展开为构筑向量", () => {
        const { inputs } = createInputs()
        const modA: BuildGraphNode = { id: "modA", type: NodeType.MOD_INPUT, data: { label: "MOD A" } }
        const modB: BuildGraphNode = { id: "modB", type: NodeType.MOD_INPUT, data: { label: "MOD B" } }
        const nodes = [inputs.charInput!, inputs.customVarsInput!, modA, modB]
        const edges = [
            { source: "char", target: "core", sourceHandle: "char", targetHandle: CORE_INPUT.char },
            { source: "vars", target: "core", sourceHandle: "customVariables", targetHandle: CORE_INPUT.customVariables },
            { source: "modA", target: "core", sourceHandle: "mod", targetHandle: CORE_INPUT.mod },
            { source: "modB", target: "core", sourceHandle: "mod", targetHandle: CORE_INPUT.mod },
        ]
        const collected = collectCoreInputNodes(nodes, edges, "core")
        expect(collected.modInputs.map(node => node.id)).toEqual(["modA", "modB"])

        const result = createBuildContextsFromInputs(collected)
        expect(result.contexts).toHaveLength(2)
        expect(result.vector?.dimensions).toEqual([{ label: "MOD", values: ["MOD A", "MOD B"] }])
    })

    it("覆盖模式：连线输入覆盖输入构筑的对应项目，其余项目保留", () => {
        const { inputs: baseInputs } = createInputs()
        const base = createBuildContextFromInputs(baseInputs)
        expect(base.context).toBeDefined()

        // 本地只连自定义变量组：角色与其余项目来自输入构筑
        const localInputs: NodeBuildInputs = {
            modInputs: [],
            buffInputs: [],
            customVarsInput: {
                id: "vars2",
                type: NodeType.CUSTOM_VARS_INPUT,
                data: { customVariables: [["额外", "9"]] },
            },
            duplicates: [],
        }
        const result = createBuildContextsFromInputs(
            localInputs,
            [],
            {},
            {
                contexts: [base.context!],
                dimensions: [],
                labels: [""],
                mode: "override",
            }
        )
        expect(result.contexts).toHaveLength(1)
        expect(result.missing).toEqual([])
        expect(result.vector).toBeUndefined()
        expect(result.contexts[0].charId).toBe(CHAR_ID)
        expect(result.contexts[0].settings.charLevel).toBe(base.context!.settings.charLevel)
        expect(result.contexts[0].settings.customVariables).toEqual([["额外", "9"]])
    })

    it("追加模式：原构筑与叠加后的构筑同时产出", () => {
        const mod = modData.find(item => item.类型 === "角色" && item.系列 !== "羽蛇")
        expect(mod).toBeDefined()
        const { inputs: baseInputs } = createInputs()
        const base = createBuildContextFromInputs(baseInputs)
        const localInputs: NodeBuildInputs = {
            modInputs: [{ id: "mod", type: NodeType.MOD_INPUT, data: { label: "MOD A", mods: [mod!.id], modLevels: [7] } }],
            buffInputs: [],
            duplicates: [],
        }
        const result = createBuildContextsFromInputs(
            localInputs,
            [],
            {},
            {
                contexts: [base.context!],
                dimensions: [],
                labels: [""],
                mode: "append",
            }
        )
        expect(result.contexts).toHaveLength(2)
        expect(result.vector?.labels).toEqual(["原构筑", "叠加输入"])
        expect(result.vector?.dimensions).toEqual([{ label: "组合", values: ["原构筑", "叠加输入"] }])
        expect(result.contexts[0].settings.charMods.every(slot => slot === null)).toBe(true)
        expect(result.contexts[1].settings.charMods).toContainEqual([mod!.id, 7])
        // 两组都保留输入构筑的自定义变量
        expect(result.contexts[1].settings.customVariables).toEqual([
            ["倍率", "2"],
            ["额外", "3"],
        ])
    })

    it("追加模式没有连线输入时不重复产出", () => {
        const { inputs: baseInputs } = createInputs()
        const base = createBuildContextFromInputs(baseInputs)
        const result = createBuildContextsFromInputs(
            { modInputs: [], buffInputs: [], duplicates: [] },
            [],
            {},
            {
                contexts: [base.context!],
                dimensions: [],
                labels: [""],
                mode: "append",
            }
        )
        expect(result.contexts).toHaveLength(1)
        expect(result.vector).toBeUndefined()
    })

    it("构筑输入本身是向量时逐组覆盖，维度与标签保留", () => {
        const { inputs: baseInputs } = createInputs()
        const base = createBuildContextFromInputs(baseInputs)
        const result = createBuildContextsFromInputs(
            { modInputs: [], buffInputs: [], duplicates: [] },
            [],
            {},
            {
                contexts: [base.context!, base.context!],
                dimensions: [{ label: "MOD", values: ["A", "B"] }],
                labels: ["A", "B"],
                mode: "override",
            }
        )
        expect(result.contexts).toHaveLength(2)
        expect(result.vector?.dimensions).toEqual([{ label: "MOD", values: ["A", "B"] }])
        expect(result.vector?.labels).toEqual(["A", "B"])
    })

    it("旧版平铺 MOD 数据迁移到对应槽位", () => {
        const mod = modData.find(item => item.类型 === "角色" && item.系列 !== "羽蛇")
        expect(mod).toBeDefined()

        const data: Record<string, any> = { mods: [mod!.id], modLevels: [7] }
        const settings = ensureNodeModSettings(data)
        expect(settings.charMods).toContainEqual([mod!.id, 7])
        expect(settings.meleeMods.every(slot => slot === null)).toBe(true)
    })

    it("目标函数输出带标题的向量：向量结果沿用组合标签，标量结果包装为单元素", () => {
        const vector = createExpressionVectorOutput({
            label: "综合DPS",
            vectorResult: { labels: ["倍率=1", "倍率=2"], values: [10, 20], valueLabel: "数值" },
        })
        expect(vector).toEqual({ title: "综合DPS", labels: ["倍率=1", "倍率=2"], values: [10, 20], valueLabel: "数值" })

        expect(createExpressionVectorOutput({ label: "木桩伤害", result: { value: 5 } })).toEqual({
            title: "木桩伤害",
            labels: ["木桩伤害"],
            values: [5],
            valueLabel: "数值",
        })
        expect(createExpressionVectorOutput({ label: "目标函数", result: { value: Number.NaN } })).toBeUndefined()
        expect(createExpressionVectorOutput({})).toBeUndefined()
    })

    it("图表向量归一化：带标题向量与向量输入节点数值列表", () => {
        expect(normalizeLabeledVector({ title: "综合DPS", labels: ["一", "二"], values: [1, 2] })).toEqual({
            title: "综合DPS",
            labels: ["一", "二"],
            values: [1, 2],
        })
        expect(normalizeLabeledVector({ label: "向量输入", values: [3, 4] })).toEqual({
            title: "向量输入",
            labels: ["1", "2"],
            values: [3, 4],
        })
        expect(normalizeLabeledVector([1, 2])).toEqual({ title: "向量", labels: ["1", "2"], values: [1, 2] })
        expect(normalizeLabeledVector({ values: [1, Number.NaN] })).toEqual({ title: "向量", labels: ["1"], values: [1] })
        expect(normalizeLabeledVector({ values: [Number.NaN] })).toBeUndefined()
        expect(normalizeLabeledVector({ values: [] })).toBeUndefined()
        expect(normalizeLabeledVector(null)).toBeUndefined()
    })

    it("多路向量输入按连线顺序合成，数值以来源节点名成项", () => {
        expect(
            composeVectorInput([
                { label: "乘法计算", value: { value: 58596 } },
                { label: "加法计算", value: { value: 628 } },
            ])
        ).toEqual({ title: "向量", labels: ["乘法计算", "加法计算"], values: [58596, 628] })
        expect(
            composeVectorInput(
                [
                    { label: "向量输入", value: { values: [1, 2], labels: ["一", "二"] } },
                    { label: "数值输入", value: 3 },
                ],
                "向量分解"
            )
        ).toEqual({ title: "向量分解", labels: ["一", "二", "数值输入"], values: [1, 2, 3] })
        // 单路输入保留来源向量的标题
        expect(composeVectorInput([{ label: "向量输入", value: { title: "综合DPS", values: [1, 2] } }], "图表")).toEqual({
            title: "综合DPS",
            labels: ["1", "2"],
            values: [1, 2],
        })
        expect(composeVectorInput([{ label: "空", value: null }])).toBeUndefined()
    })

    it("向量分解把各分量按端口顺序展开为数值", () => {
        expect(createVectorDecomposeOutput([3, 4])).toEqual({
            labels: ["1", "2"],
            values: [3, 4],
            outputs: { "value-0": 3, "value-1": 4 },
        })
        expect(createVectorDecomposeOutput({ title: "综合DPS", labels: ["一", "二"], values: [1, 2] })).toEqual({
            labels: ["一", "二"],
            values: [1, 2],
            outputs: { "value-0": 1, "value-1": 2 },
        })
        // 有效值保留原标签位置，端口按过滤后的顺序编号
        expect(createVectorDecomposeOutput({ values: [1, Number.NaN, 3] })).toEqual({
            labels: ["1", "3"],
            values: [1, 3],
            outputs: { "value-0": 1, "value-1": 3 },
        })
        expect(createVectorDecomposeOutput(null)).toBeUndefined()
        expect(createVectorDecomposeOutput({ values: [] })).toBeUndefined()
    })

    it("表达式覆盖不修改原配置", () => {
        const { settings } = createInputs()
        const next = withExpressionSettings(settings, "1 + 1", [["a", "1"]])

        expect(next).not.toBe(settings)
        expect(next.targetFunction).toBe("1 + 1")
        expect(next.customVariables).toEqual([["a", "1"]])
        expect(settings.targetFunction).toBe("")
        expect(settings.customVariables).toHaveLength(0)
    })

    it("同一份导入配置可重复创建构筑", () => {
        const { settings } = createInputs()
        expect(() => createCharBuildFromSettings(CHAR_ID, settings)).not.toThrow()
        expect(() => createCharBuildFromSettings(CHAR_ID, settings)).not.toThrow()
    })

    it("未装备中枢魔之楔（auraMod 为 0）时仍可创建构筑", () => {
        const { settings } = createInputs()
        expect(() => createCharBuildFromSettings(CHAR_ID, { ...settings, auraMod: 0 })).not.toThrow()
    })

    it("数值输出接入向量端口时按单元素向量读取", () => {
        expect(readNodeVectorValues({ id: "num", type: NodeType.NUMBER_INPUT, data: { value: 7 } }, "value")).toEqual([7])
        expect(readNodeVectorValues({ id: "vec", type: NodeType.VECTOR_INPUT, data: { values: [1, 2] } }, "vector")).toEqual([1, 2])
        expect(readNodeVectorValues({ id: "expr", type: NodeType.EXPRESSION_CALC, data: { result: { value: 3 } } }, "value")).toEqual([3])
        expect(
            readNodeVectorValues({ id: "ast", type: NodeType.AST_EXPRESSION_CALC, data: { vectorResult: { values: [4, 5] } } }, "vector")
        ).toEqual([4, 5])
        expect(normalizeLabeledVector(6)).toEqual({ title: "向量", labels: ["向量"], values: [6] })
    })

    it("数值参数取值按端口范围收敛", () => {
        expect(normalizeNumericParamValue("charLevel", 100)).toBe(80)
        expect(normalizeNumericParamValue("charLevel", 0)).toBe(1)
        expect(normalizeNumericParamValue("skillE", 0)).toBe(1)
        expect(normalizeNumericParamValue("level", 120)).toBe(90)
        expect(normalizeNumericParamValue("refine", 9)).toBe(5)
    })

    it("数值可以覆盖自定义变量端口", () => {
        const nodes: BuildGraphNode[] = [
            { id: "vars", type: NodeType.CUSTOM_VARS_INPUT, data: { customVariables: [["倍率", "1"]] } },
            { id: "num", type: NodeType.NUMBER_INPUT, data: { value: 7 } },
        ]
        const edges = [{ source: "num", target: "vars", sourceHandle: "value", targetHandle: "vector-0" }]
        expect(collectVariableVectors(nodes, edges, "vars")).toEqual([{ id: "num", variable: "倍率", values: [7], label: "向量" }])
    })

    it("角色与武器数值参数由连线驱动并展开为构筑维度", () => {
        const { inputs } = createInputs()
        const weaponNode: BuildGraphNode = {
            id: "melee",
            type: NodeType.MELEE_WEAPON_INPUT,
            data: { label: "近战武器", weapon: 0, level: 80, refine: 5 },
        }
        const charNode = inputs.charInput!
        charNode.data.label = "角色配置"
        const nodes: BuildGraphNode[] = [
            charNode,
            weaponNode,
            { id: "levels", type: NodeType.VECTOR_INPUT, data: { label: "等级向量", values: [1, 2, 3] } },
            { id: "skill", type: NodeType.NUMBER_INPUT, data: { value: 9 } },
            { id: "refine", type: NodeType.NUMBER_INPUT, data: { value: 4 } },
        ]
        const edges = [
            { source: "levels", target: "char", sourceHandle: "vector", targetHandle: "charLevel" },
            { source: "skill", target: "char", sourceHandle: "value", targetHandle: "skillE" },
            { source: "refine", target: "melee", sourceHandle: "value", targetHandle: "refine" },
        ]
        const withWeapon = { ...inputs, meleeWeapon: weaponNode }
        const paramVectors = collectNumericParamVectors(nodes, edges, withWeapon)
        expect(paramVectors).toEqual([
            { nodeId: "char", paramId: "charLevel", paramLabel: "等级", label: "角色配置·等级", values: [1, 2, 3] },
            { nodeId: "char", paramId: "skillE", paramLabel: "E 技能等级", label: "角色配置·E 技能等级", values: [9] },
            { nodeId: "melee", paramId: "refine", paramLabel: "精炼等级", label: "近战武器·精炼等级", values: [4] },
        ])

        const result = createBuildContextsFromInputs(withWeapon, [], {}, undefined, paramVectors)
        expect(result.contexts).toHaveLength(3)
        expect(result.contexts.map(context => context.settings.charLevel)).toEqual([1, 2, 3])
        expect(result.contexts.every(context => context.settings.charSkillLevel[0] === 9)).toBe(true)
        expect(result.contexts.every(context => context.settings.meleeWeaponRefine === 4)).toBe(true)
        expect(result.vector?.dimensions).toEqual([
            { label: "角色配置·等级", values: ["等级=1", "等级=2", "等级=3"] },
            { label: "角色配置·E 技能等级", values: ["E 技能等级=9"] },
            { label: "近战武器·精炼等级", values: ["精炼等级=4"] },
        ])
    })

    it("向量统计按模式聚合一维向量", () => {
        const values = [2, 4, 4, 4, 5, 5, 7, 9]
        expect(computeVectorStat("sum", values)).toBe(40)
        expect(computeVectorStat("mean", values)).toBe(5)
        expect(computeVectorStat("variance", values)).toBe(4)
        expect(computeVectorStat("std", values)).toBe(2)
        expect(computeVectorStat("min", values)).toBe(2)
        expect(computeVectorStat("max", values)).toBe(9)
        expect(computeVectorStat("median", values)).toBe(4.5)
        expect(computeVectorStat("median", [3, 1, 2])).toBe(2)
        expect(computeVectorStat("count", values)).toBe(8)
        expect(computeVectorStat("sum", [])).toBeUndefined()
        expect(readVectorCalcMode({})).toBe("sum")
        expect(readVectorCalcMode({ mode: "std" })).toBe("std")
        expect(readVectorCalcMode({ mode: "unknown" })).toBe("sum")
    })

    it("下游按拓扑序排列：上游在前，子图外输入不约束顺序", () => {
        const chain = [
            { source: "a", target: "b" },
            { source: "b", target: "c" },
        ]
        expect(sortDownstreamIds(["a"], chain)).toEqual(["a", "b", "c"])
        expect(sortDownstreamIds(["b"], chain)).toEqual(["b", "c"])

        const diamond = [
            { source: "a", target: "b" },
            { source: "a", target: "c" },
            { source: "b", target: "d" },
            { source: "c", target: "d" },
            { source: "x", target: "b" },
        ]
        const ordered = sortDownstreamIds(["a"], diamond)
        expect(ordered[0]).toBe("a")
        expect(ordered[ordered.length - 1]).toBe("d")
        expect(ordered).toHaveLength(4)
        expect(ordered).not.toContain("x")
        expect(ordered.indexOf("b")).toBeLessThan(ordered.indexOf("d"))
        expect(ordered.indexOf("c")).toBeLessThan(ordered.indexOf("d"))

        expect(sortDownstreamIds(["b", "c"], diamond)).toEqual(["b", "c", "d"])
        expect(sortDownstreamIds([], diamond)).toEqual([])
        // 环路兜底：不断不重，一个不少
        expect(sortDownstreamIds(["a"], [...diamond, { source: "d", target: "a" }]).sort()).toEqual(["a", "b", "c", "d"])
    })
})

describe("nodeEditorBuild 协战 loadout 往返（U88a-fix）", () => {
    /**
     * 构造一个只带角色节点与 BUFF 节点的最小图输入。
     * @param buffData BUFF 节点数据
     * @returns 节点图输入
     */
    function createTeamInputs(buffData: Record<string, unknown>): NodeBuildInputs {
        return {
            charInput: { id: "char", type: NodeType.CHAR_INPUT, data: { charId: CHAR_ID, charLevel: 80 } },
            modInputs: [],
            buffInputs: [{ id: "buff", type: NodeType.BUFF_INPUT, data: buffData }],
            duplicates: [],
        }
    }

    it("旧 BUFF 节点不含 assist 键时保留基底 assist1", () => {
        const settings = createDefaultCharSettings()
        settings.assist1.auraMod = 31524
        settings.assist1.charMods[0] = [51441, 10]
        settings.assist1.buffs = [["某BUFF", 2]]
        const baseBuild = { charId: CHAR_ID, settings, charBuild: createCharBuildFromSettings(CHAR_ID, settings), missing: [] }

        const { settings: resolved } = createSettingsFromNodeInputs(
            createTeamInputs({ buffs: [], team1: CHAR_ID, team1Weapon: 10206 }),
            {},
            { baseBuild }
        )

        // 基底内容原样保留；溯源等级按协战角色上限归一（与标准构筑载入期一致）
        expect(resolved.assist1).toMatchObject({ auraMod: 31524, buffs: [["某BUFF", 2]] })
        expect(resolved.assist1.charMods[0]).toEqual([51441, 10])
        expect(resolved.assist1.traceLevel).toBe(resolveHighestActiveRoot([], CHAR_ID))
    })

    it("节点携带残缺协战 loadout 时按默认值归一化", () => {
        const { settings } = createSettingsFromNodeInputs(
            createTeamInputs({ buffs: [], team1: CHAR_ID, assist1: { charSkillLevel: 12 }, assist2: {} }),
            {}
        )

        const firstSkill = charMap.get(CHAR_ID)?.技能?.[0]?.名称 ?? ""
        expect(firstSkill).not.toBe("")
        expect(settings.assist1.charSkillLevel).toEqual([10, 10, 10])
        expect(settings.assist1.charMods).toEqual(Array(8).fill(null))
        expect(settings.assist1.baseName).toBe(firstSkill)
        expect(settings.assist2.enabled).toBe(false)
        expect(settings.assist2.baseName).toBe("")
    })

    it("节点携带脏 assist 数据时丢弃并保留基底", () => {
        const settings = createDefaultCharSettings()
        settings.assist1.auraMod = 31524
        const baseBuild = { charId: CHAR_ID, settings, charBuild: createCharBuildFromSettings(CHAR_ID, settings), missing: [] }

        const { settings: resolved } = createSettingsFromNodeInputs(
            createTeamInputs({ buffs: [], team1: CHAR_ID, team1Weapon: 10206, assist1: 123, assist2: "x" }),
            {},
            { baseBuild }
        )

        // 脏数据丢弃、基底保留；溯源等级按标准口径归一
        expect(resolved.assist1.auraMod).toBe(31524)
        expect(resolved.assist1.traceLevel).toBe(resolveHighestActiveRoot([], CHAR_ID))
    })
})

describe("nodeEditorBuild 溯源状态往返与迁移", () => {
    /**
     * 构造只带角色节点与 BUFF 节点的最小图输入。
     * @param charData 角色节点数据
     * @param buffData BUFF 节点数据
     * @returns 节点图输入
     */
    function createTraceInputs(charData: Record<string, unknown>, buffData: Record<string, unknown>): NodeBuildInputs {
        return {
            charInput: { id: "char", type: NodeType.CHAR_INPUT, data: charData },
            modInputs: [],
            buffInputs: [{ id: "buff", type: NodeType.BUFF_INPUT, data: buffData }],
            duplicates: [],
        }
    }

    it("导入规格携带主控溯源三字段", async () => {
        const { createImportedGraphSpec } = await import("@/utils/importCharSettingsToNodeEditor")
        const settings = { ...createDefaultCharSettings(), traceLevel: 6, traceOffRoots: [3], traceStacks: [[3, 2, 0.5] as TraceStack] }
        const spec = createImportedGraphSpec("法露茜", settings)
        const char = spec.nodes.find(node => node.type === NodeType.CHAR_INPUT)
        expect(char?.data.traceOffRoots).toEqual([3])
        expect(char?.data.traceStacks).toEqual([[3, 2, 0.5]])
        expect(char?.data.traceLevel).toBe(6)
    })

    it("组装应用角色节点携带的主控溯源并同步溯级", () => {
        const { settings } = createSettingsFromNodeInputs(
            createTraceInputs({ charId: CHAR_ID, traceOffRoots: [3], traceStacks: [[3, 2] as TraceStack] }, { buffs: [] }),
            {}
        )
        expect(settings.traceOffRoots).toEqual([3])
        expect(settings.traceStacks).toEqual([[3, 2]])
        // 主控溯级取通用上限（与标准载入期一致，收集期再按角色实际上限钳制）
        expect(settings.traceLevel).toBe(resolveHighestActiveRoot([3], undefined))
    })

    it("未携带溯源时默认全激活", () => {
        const { settings } = createSettingsFromNodeInputs(createTraceInputs({ charId: CHAR_ID }, { buffs: [] }), {})
        expect(settings.traceOffRoots).toBeUndefined()
        expect(settings.traceLevel).toBe(TRACE_LEVEL_MAX)
    })

    it("协战侧旧溯源条目消费为溯级", () => {
        const { settings } = createSettingsFromNodeInputs(
            createTraceInputs({ charId: CHAR_ID }, { buffs: [], team1: 4201, team1Weapon: 10206, assist1: { buffs: [["煜明6溯", 3]] } }),
            {}
        )
        expect(settings.assist1.buffs.some(([name]) => name === "煜明6溯")).toBe(false)
        expect(settings.assist1.traceLevel).toBe(resolveHighestActiveRoot([], 4201))
    })

    it("主侧旧溯源条目保留配置但不进入计算", () => {
        const plain = createBuildContextFromInputs(createTraceInputs({ charId: CHAR_ID }, { buffs: [] }))
        const legacy = createBuildContextFromInputs(createTraceInputs({ charId: CHAR_ID }, { buffs: [["法露茜6溯", 1]] }))
        expect(legacy.context).toBeDefined()
        // 配置保留（导出 / 迁移口径与标准构筑一致）
        expect(legacy.context!.settings.buffs).toContainEqual(["法露茜6溯", 1])
        // 计算不双计：溯源自动注入已含该效果，手写条目不再叠加
        expect(legacy.context!.charBuild.calculateAttributes()["属性穿透"]).toBe(plain.context!.charBuild.calculateAttributes()["属性穿透"])
    })

    it("他侧旧溯源条目保留手选（跨侧借用）", () => {
        const { settings } = createSettingsFromNodeInputs(createTraceInputs({ charId: CHAR_ID }, { buffs: [["煜明7溯", 2]] }), {})
        expect(settings.buffs).toContainEqual(["煜明7溯", 2])
    })
})

describe("nodeEditorBuild 协战构筑传递（连线覆盖）", () => {
    /**
     * 构造连入来源构筑：近战 70 级 / 远程 60 级，用于断言单武器槽按 teamNWeapon 类型取值。
     * @returns 来源构筑上下文
     */
    function createSourceContext() {
        const raw = {
            ...createDefaultCharSettings(),
            baseName: "潜入夜色",
            meleeWeaponLevel: 70,
            rangedWeaponLevel: 60,
            auraMod: 0,
        }
        const { context, error } = createBuildContextFromSettings(CHAR_ID, raw)
        expect(error).toBeUndefined()
        return context!
    }

    it("连入构筑按单武器槽转换为协战 loadout", () => {
        const assist = convertWiredBuildToAssist(createSourceContext(), CHAR_ID, 10206, undefined)

        expect(assist?.weaponLevel).toBe(70)
        expect(assist?.weaponRefine).toBe(5)
        expect(assist?.charLevel).toBe(80)
        expect(assist?.baseName).toBe("潜入夜色")
        expect(assist?.enabled).toBe(true)
        // 协战位不含敌人环境等顶层字段
        expect(assist).not.toHaveProperty("enemyId")
        expect(assist).not.toHaveProperty("petId")
        expect(convertWiredBuildToAssist(undefined, CHAR_ID, 10206, undefined)).toBeUndefined()
    })

    it("来源技能不在协战角色技能表时回退首个技能", () => {
        const raw = { ...createDefaultCharSettings(), baseName: "不存在的技能" }
        const { context } = createBuildContextFromSettings(CHAR_ID, raw)
        const assist = convertWiredBuildToAssist(context, CHAR_ID, 10206, undefined)
        const firstSkill = charMap.get(CHAR_ID)?.技能?.[0]?.名称 ?? ""

        expect(firstSkill).not.toBe("")
        expect(assist?.baseName).toBe(firstSkill)
    })

    it("空队友位连入构筑仍归一化（未启用）", () => {
        const assist = convertWiredBuildToAssist(createSourceContext(), "-", "-", undefined)

        expect(assist?.enabled).toBe(false)
        expect(assist?.baseName).toBe("")
        expect(assist?.weaponLevel).toBe(70)
    })

    it("按 assist 端口查找连线并忽略非构筑输出", () => {
        const source = createSourceContext()
        const buffData = { buffs: [], team1: CHAR_ID, team1Weapon: 10206 }
        const buffNode: BuildGraphNode = { id: "buff", type: NodeType.BUFF_INPUT, data: buffData }
        const jsonNode: BuildGraphNode = { id: "json", type: NodeType.JSON_BUILD, data: { label: "来源构筑" } }
        const numNode: BuildGraphNode = { id: "num", type: NodeType.NUMBER_INPUT, data: { value: 1 } }
        const nodes = [buffNode, jsonNode, numNode]
        const resolve = (id: string) => (id === "json" ? source : undefined)

        // 正常连线：assist1 转换，assist2 为空
        const wired = resolveWiredAssists(
            "buff",
            buffData,
            new Map(nodes.map(item => [item.id, item])),
            [{ source: "json", target: "buff", sourceHandle: "build", targetHandle: "assist1" }],
            resolve
        )
        expect(wired.assist1?.weaponLevel).toBe(70)
        expect(wired.assist2).toBeUndefined()

        // 非构筑输出连到 assist2 时忽略
        const skipped = resolveWiredAssists(
            "buff",
            buffData,
            new Map(nodes.map(item => [item.id, item])),
            [{ source: "num", target: "buff", sourceHandle: "value", targetHandle: "assist2" }],
            resolve
        )
        expect(skipped.assist2).toBeUndefined()

        // 来源无构筑输出时忽略（保留静态配置）
        const missing = resolveWiredAssists(
            "buff",
            buffData,
            new Map(nodes.map(item => [item.id, item])),
            [{ source: "gone", target: "buff", sourceHandle: "build", targetHandle: "assist1" }],
            resolve
        )
        expect(missing.assist1).toBeUndefined()
    })

    it("连线覆盖经核心组装进入构筑，无连线时行为不变", () => {
        const source = createSourceContext()
        const charNode: BuildGraphNode = { id: "char", type: NodeType.CHAR_INPUT, data: { charId: CHAR_ID } }
        const buffNode: BuildGraphNode = {
            id: "buff",
            type: NodeType.BUFF_INPUT,
            data: { buffs: [], team1: CHAR_ID, team1Weapon: 10206 },
        }
        const jsonNode: BuildGraphNode = { id: "json", type: NodeType.JSON_BUILD, data: { label: "来源构筑" } }
        const nodes = [charNode, buffNode, jsonNode]
        const edges = [
            { source: "buff", target: "core", sourceHandle: "buff", targetHandle: CORE_INPUT.buff },
            { source: "json", target: "buff", sourceHandle: "build", targetHandle: "assist1" },
        ]
        const resolve = (id: string) => (id === "json" ? source : undefined)

        const { settings: wired } = createSettingsFromNodeInputs(collectCoreInputNodes(nodes, edges, "core", resolve), {})
        expect(wired.assist1.weaponLevel).toBe(70)
        expect(wired.assist1.baseName).toBe("潜入夜色")

        const { settings: plain } = createSettingsFromNodeInputs(collectCoreInputNodes(nodes, edges, "core"), {})
        // 无连线且无静态配置时沿用默认空 loadout（与旧图行为一致）
        expect(plain.assist1.weaponLevel).toBe(80)
        expect(plain.assist1.baseName).toBe("")
    })

    it("合并节点按 right 优先传递连入的协战构筑", () => {
        const source = createSourceContext()
        const buffA: BuildGraphNode = {
            id: "buffA",
            type: NodeType.BUFF_INPUT,
            data: { label: "BUFF A", buffs: [], team1: CHAR_ID, team1Weapon: 10206 },
        }
        const buffB: BuildGraphNode = {
            id: "buffB",
            type: NodeType.BUFF_INPUT,
            data: { label: "BUFF B", buffs: [], team1: CHAR_ID, team1Weapon: 10206, assist1: { auraMod: 31524 } },
        }
        const jsonNode: BuildGraphNode = { id: "json", type: NodeType.JSON_BUILD, data: { label: "来源构筑" } }
        const mergeNode: BuildGraphNode = { id: "merge", type: NodeType.BUFF_MERGE, data: { label: "合并" } }
        const nodes = [buffA, buffB, jsonNode, mergeNode]
        const edges = [
            { source: "buffA", target: "merge", sourceHandle: "buff", targetHandle: "left" },
            { source: "buffB", target: "merge", sourceHandle: "buff", targetHandle: "right" },
            { source: "json", target: "buffA", sourceHandle: "build", targetHandle: "assist1" },
        ]
        const resolve = (id: string) => (id === "json" ? source : undefined)

        // 右路静态 assist 优先：连入左路的构筑（auraMod 0）被右路静态（31524）覆盖
        const merged = resolveBuffSourceNode(mergeNode, nodes, edges, resolve)
        expect(merged.data.assist1.auraMod).toBe(31524)

        // 右路无队友配置时回退左路连入构筑
        const fallback = resolveBuffSourceNode(
            mergeNode,
            [buffA, { ...buffB, data: { label: "BUFF B", buffs: [] } }, jsonNode, mergeNode],
            edges,
            resolve
        )
        expect(fallback.data.assist1.weaponLevel).toBe(70)
    })
})
