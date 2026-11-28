/**
 * 节点图协战构筑传递（连线覆盖）真实浏览器测试。
 * 覆盖：JSON 构筑连入 BUFF 节点 assist1 端口后核心构筑取用连入配置；
 * 断开连线后回退静态导入配置；节点 UI 显示连入状态。
 * 通过「关闭自动保存 + 备份 currentGraphId + 跑完 loadGraphFromDB 复原」隔离用户数据，全程不写库。
 * 运行: pnpm test:browser -- --filter 节点图
 */
/** 页面内备份现场（关自动保存 + 记当前图），供用例结束复原 */
const BACKUP_EVAL = `(async () => {
    const { useNodeEditorStore } = await import("/src/store/nodeEditor.ts")
    const store = useNodeEditorStore()
    window.__egoAssistBackup = {
        prevAutoSave: store.autoSaveEnabled,
        savedId: store.currentGraphId,
        savedName: store.currentGraphName,
    }
    store.setAutoSaveEnabled(false)
    return "backed-up"
})()`
/** 页面内复原现场 */
const RESTORE_EVAL = `(async () => {
    const { useNodeEditorStore } = await import("/src/store/nodeEditor.ts")
    const store = useNodeEditorStore()
    const backup = window.__egoAssistBackup
    if (!backup) return "no-backup"
    if (backup.savedId) await store.loadGraphFromDB(backup.savedId)
    else {
        store.clearGraph()
        store.currentGraphName = backup.savedName
    }
    store.setAutoSaveEnabled(backup.prevAutoSave)
    delete window.__egoAssistBackup
    return backup.savedId ? "restored-graph" : "restored-empty"
})()`
export default ({ test, expectNoConsoleErrors, snapshot }) => {
    test("节点图协战传递: 连入覆盖与断开回退", async ctx => {
        const { page } = ctx
        await ctx.goto("/flow", { timeout: 60000 })
        await page.waitForSelector(".vue-flow", { state: "visible", timeout: 30000 }).catch(() => null)

        const restore = async () => {
            return await page.evaluate(RESTORE_EVAL)
        }

        try {
            await page.evaluate(BACKUP_EVAL)
            const summary = await page.evaluate(`(async () => {
                const { useNodeEditorStore } = await import("/src/store/nodeEditor.ts")
                const store = useNodeEditorStore()
                const fail = message => {
                    throw new Error(message)
                }

                store.clearGraph()
                const add = node => {
                    store.addNode(node)
                }
                add({ id: "t-char", type: "char-input", position: { x: 0, y: 0 }, data: { label: "角色输入", charId: 3104, charLevel: 80 } })
                add({
                    id: "t-buff",
                    type: "buff-input",
                    position: { x: 0, y: 300 },
                    data: { label: "BUFF与队友", buffs: [], team1: 3104, team1Weapon: 10206, team2: "-", team2Weapon: "-" },
                })
                add({
                    id: "t-json",
                    type: "json-build",
                    position: { x: 0, y: 600 },
                    data: {
                        label: "来源构筑",
                        text: JSON.stringify({
                            charLevel: 80,
                            baseName: "潜入夜色",
                            meleeWeaponLevel: 70,
                            meleeWeaponRefine: 4,
                            auraMod: 0,
                            targetFunction: "",
                            customVariables: [],
                        }),
                    },
                })
                add({ id: "t-core", type: "core-calc", position: { x: 450, y: 150 }, data: { label: "核心计算" } })
                const link = edge => {
                    if (!store.addEdge(edge)) fail("连线失败: " + JSON.stringify(edge))
                }
                link({ id: "e1", source: "t-char", target: "t-core", sourceHandle: "char", targetHandle: "char" })
                link({ id: "e2", source: "t-buff", target: "t-core", sourceHandle: "buff", targetHandle: "buff" })
                link({ id: "e3", source: "t-char", target: "t-json", sourceHandle: "char", targetHandle: "char" })

                const coreAssist = () => {
                    const core = store.nodes.find(n => n.id === "t-core")
                    const build = core?.data?.build
                    if (!build) fail("核心未产出构筑: " + (core?.data?.error ?? "未知错误"))
                    return build.settings.assist1
                }

                // 静态阶段：无连线，沿用导入默认（空 loadout）
                const plain = coreAssist()
                if (plain.weaponLevel !== 80 || plain.baseName !== "") {
                    fail("静态 assist 不符合预期: " + JSON.stringify({ weaponLevel: plain.weaponLevel, baseName: plain.baseName }))
                }

                // 连入阶段：JSON 构筑 → assist1，覆盖静态配置
                link({ id: "e4", source: "t-json", target: "t-buff", sourceHandle: "build", targetHandle: "assist1" })
                const wired = coreAssist()
                if (wired.weaponLevel !== 70 || wired.weaponRefine !== 4) {
                    fail("连入 assist 武器等级未覆盖: " + JSON.stringify({ weaponLevel: wired.weaponLevel, weaponRefine: wired.weaponRefine }))
                }
                if (wired.baseName !== "潜入夜色") fail("连入 assist 技能名未覆盖: " + wired.baseName)
                if (wired.enabled !== true) fail("连入 assist 启用位错误")
                if ("enemyId" in wired || "petId" in wired) fail("连入 assist 混入顶层字段")

                // 回退阶段：断开连线，恢复静态配置
                store.removeEdge("e4")
                const fallback = coreAssist()
                if (fallback.weaponLevel !== 80 || fallback.baseName !== "") {
                    fail("断开后未回退静态配置: " + JSON.stringify({ weaponLevel: fallback.weaponLevel, baseName: fallback.baseName }))
                }

                // 重新连入，供 UI 断言与截图
                link({ id: "e5", source: "t-json", target: "t-buff", sourceHandle: "build", targetHandle: "assist1" })
                coreAssist()
                return { staticOk: true, wiredWeaponLevel: wired.weaponLevel, fallbackOk: true }
            })()`)

            console.log(`   传递链路: ${JSON.stringify(summary)}`)

            // UI 断言：BUFF 节点显示已连入来源
            await page
                .waitForFunction(() => document.body.textContent?.includes("已连入"), undefined, { timeout: 15000 })
                .catch(() => {
                    throw new Error("BUFF 节点未显示「已连入」状态")
                })
            await snapshot(ctx, "node-assist-wired")
            await expectNoConsoleErrors(ctx)
        } finally {
            const outcome = await restore()
            console.log(`   现场复原: ${outcome}`)
        }
    })

    test("节点图溯源与队伍合计: 开关写回与三侧汇总", async ctx => {
        const { page } = ctx
        await ctx.goto("/flow", { timeout: 60000 })
        await page.waitForSelector(".vue-flow", { state: "visible", timeout: 30000 }).catch(() => null)
        const restore = async () => {
            return await page.evaluate(RESTORE_EVAL)
        }

        try {
            await page.evaluate(BACKUP_EVAL)
            const summary = await page.evaluate(`(async () => {
                const { useNodeEditorStore } = await import("/src/store/nodeEditor.ts")
                const store = useNodeEditorStore()
                const fail = message => {
                    throw new Error(message)
                }
                store.clearGraph()
                const add = node => {
                    store.addNode(node)
                }
                add({ id: "s-char", type: "char-input", position: { x: 0, y: 0 }, data: { label: "角色输入", charId: 3104, charLevel: 80 } })
                add({
                    id: "s-buff",
                    type: "buff-input",
                    position: { x: 0, y: 300 },
                    data: {
                        label: "BUFF与队友",
                        buffs: [],
                        team1: 4201,
                        team1Weapon: 10206,
                        team2: "-",
                        team2Weapon: "-",
                        assist1: { targetFunction: "1", enabled: true },
                    },
                })
                add({ id: "s-core", type: "core-calc", position: { x: 450, y: 150 }, data: { label: "核心计算" } })
                add({ id: "s-ast", type: "ast-expression-calc", position: { x: 850, y: 150 }, data: { label: "目标函数", expression: "1" } })
                const link = edge => {
                    if (!store.addEdge(edge)) fail("连线失败: " + JSON.stringify(edge))
                }
                link({ id: "e1", source: "s-char", target: "s-core", sourceHandle: "char", targetHandle: "char" })
                link({ id: "e2", source: "s-buff", target: "s-core", sourceHandle: "buff", targetHandle: "buff" })
                link({ id: "e3", source: "s-core", target: "s-ast", sourceHandle: "build", targetHandle: "build" })
                // 把节点搬进当前画布视口：VueFlow 视口状态跨用例保留，页级滚动到不了画布内元素
                const viewport = document.querySelector(".vue-flow__viewport")
                const pane = document.querySelector(".vue-flow")
                if (viewport && pane) {
                    const m = /translate(([-d.]+)px,s*([-d.eE+-]+)px)s*scale(([-d.eE+-]+))/.exec(
                        viewport.style.transform || ""
                    )
                    const tx = m ? Number(m[1]) : 0
                    const ty = m ? Number(m[2]) : 0
                    const k = m ? Number(m[3]) : 1
                    const cx = (pane.clientWidth / 2 - tx) / k
                    const cy = (pane.clientHeight / 2 - ty) / k
                    const at = (id, dx, dy) => {
                        const target = store.nodes.find(n => n.id === id)
                        if (target) target.position = { x: Math.round(cx + dx), y: Math.round(cy + dy) }
                    }
                    at("s-char", -380, -160)
                    at("s-buff", -380, 220)
                    at("s-core", 60, -80)
                    at("s-ast", 430, -80)
                }
                const core = store.nodes.find(n => n.id === "s-core")
                const settings = core?.data?.build?.settings
                if (!settings) fail("核心未产出构筑: " + (core?.data?.error ?? "未知错误"))
                if (settings.assist1.targetFunction !== "1") fail("协战目标函数未组装")
                return { assistTarget: settings.assist1.targetFunction, traceRoots: settings.traceOffRoots ?? null }
            })()`)
            console.log(`   组装: ${JSON.stringify(summary)}`)

            // 溯源区渲染：主控与协战一均应有根源行
            await page
                .waitForFunction(() => document.querySelectorAll('[data-trace-card][data-trace-side="main"]').length > 0, undefined, {
                    timeout: 15000,
                })
                .catch(() => {
                    throw new Error("角色节点未渲染主控溯源行")
                })
            await page
                .waitForFunction(() => document.querySelectorAll('[data-trace-card][data-trace-side="assist1"]').length > 0, undefined, {
                    timeout: 15000,
                })
                .catch(() => {
                    throw new Error("BUFF 节点未渲染协战溯源行")
                })

            // 点击主控第 1 根源行（行级 @click 与开关同为 toggleTrace 入口）→ 节点数据关闭该根源；
            // ego 对子元素覆盖的 actionability 校验严格，这里用派发点击（同一 Vue handler，验证写回等价）
            await page.evaluate(`(() => {
                const row = document.querySelector('.vue-flow__node[data-id="s-char"] [data-trace-root="1"]')
                if (!row) throw new Error("未找到主控第 1 根源行")
                row.scrollIntoView({ block: "center" })
                row.click()
            })()`)
            await page.evaluate(`(async () => {
                const { useNodeEditorStore } = await import("/src/store/nodeEditor.ts")
                window.__egoNodeStore = useNodeEditorStore()
            })()`)
            await page
                .waitForFunction(
                    () => window.__egoNodeStore?.nodes.find(n => n.id === "s-char")?.data.traceOffRoots?.includes(1),
                    undefined,
                    {
                        timeout: 15000,
                    }
                )
                .catch(async () => {
                    const off = await page.evaluate(`window.__egoNodeStore?.nodes.find(n => n.id === "s-char")?.data.traceOffRoots ?? null`)
                    throw new Error(`点击开关后 traceOffRoots 未写入 1（实际: ${JSON.stringify(off)}）`)
                })
            console.log("   溯源开关写回通过")

            // 队伍合计：打开开关 → 合计 = 主控(1) + 协战一(1) = 2
            await page.evaluate(`(async () => {
                const { useNodeEditorStore } = await import("/src/store/nodeEditor.ts")
                useNodeEditorStore().updateNodeData("s-ast", { teamMode: true })
            })()`)
            await page
                .waitForFunction(
                    () => {
                        const text = document.body.textContent ?? ""
                        return text.includes("合计")
                    },
                    undefined,
                    { timeout: 15000 }
                )
                .catch(() => {
                    throw new Error("目标函数节点未显示队伍合计")
                })
            const teamTotal = await page.evaluate(`(async () => {
                const { useNodeEditorStore } = await import("/src/store/nodeEditor.ts")
                const node = useNodeEditorStore().nodes.find(n => n.id === "s-ast")
                let teamResult = null
                try {
                    teamResult = node?.data.teamResult === undefined ? "<undefined>" : JSON.parse(JSON.stringify(node.data.teamResult))
                } catch (error) {
                    teamResult = "<unserializable: " + (error?.message ?? error) + ">"
                }
                return { teamMode: node?.data.teamMode ?? null, teamResult, error: node?.data.error ?? null, result: node?.data.result ?? null }
            })()`)
            console.log(`   队伍合计: ${JSON.stringify(teamTotal)}`)
            if (!teamTotal || teamTotal.teamResult?.total !== 2) throw new Error(`队伍合计应为 2（实际: ${JSON.stringify(teamTotal)}）`)
            if (teamTotal.teamResult.sides.main.damage !== 1 || teamTotal.teamResult.sides.assist1.damage !== 1) {
                throw new Error(`分侧结果错误: ${JSON.stringify(teamTotal.teamResult.sides)}`)
            }
            await snapshot(ctx, "node-team-total")
            await expectNoConsoleErrors(ctx)
        } finally {
            const outcome = await restore()
            console.log(`   现场复原: ${outcome}`)
        }
    })
}
