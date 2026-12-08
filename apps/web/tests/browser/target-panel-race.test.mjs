/**
 * 目标面板输入持久性真实浏览器测试（ego-browser-test）。
 * 回归：求值 worker 化后，worker 回包重建快照替换 sides 克隆，
 * 面板「外部替换设置」watch 曾把 500ms 提交窗口内的未提交输入重置掉并 cancel 未发出的提交，
 * 表现为「快速点击两次添加变量只加一个 / 第二个过段时间消失」。
 * 本用例：连点两次添加变量 → 等待超过防抖窗口 + worker 回包 → 两行必须都在，
 * 且写回设置（settings.customVariables）里也是两行。
 * 运行: pnpm test:browser -- --filter target-panel-race
 */
export default ({ test, expectNoConsoleErrors }) => {
    const MAIN_CHAR = 1101
    const MODE_KEY = "char-build-view-mode"
    const MAIN_KEY = `build.${MAIN_CHAR}`

    test("target-panel-race 连点添加变量不回退", async ctx => {
        const { page } = ctx
        let backup = null

        const restore = async () => {
            if (!backup) return
            try {
                await page.evaluate(
                    ({ MODE_KEY, MAIN_KEY, backup }) => {
                        if (backup.mode === null) localStorage.removeItem(MODE_KEY)
                        else localStorage.setItem(MODE_KEY, backup.mode)
                        if (backup.main === null) localStorage.removeItem(MAIN_KEY)
                        else localStorage.setItem(MAIN_KEY, backup.main)
                    },
                    { MODE_KEY, MAIN_KEY, backup }
                )
            } catch (error) {
                console.log(`   (现场恢复失败: ${error?.message ?? error})`)
            }
        }

        try {
            await ctx.goto("/", { timeout: 60000 })
            backup = await page.evaluate(
                ({ MODE_KEY, MAIN_KEY }) => ({
                    mode: localStorage.getItem(MODE_KEY),
                    main: localStorage.getItem(MAIN_KEY),
                }),
                { MODE_KEY, MAIN_KEY }
            )
            await page.evaluate(({ MODE_KEY }) => localStorage.setItem(MODE_KEY, JSON.stringify("pro")), { MODE_KEY })
            await ctx.goto(`/char/${MAIN_CHAR}`, { timeout: 60000 })

            // 目标卡（左栏停靠态）就绪：等变量区的「添加变量」按钮出现
            await page.waitForSelector("[data-target-side-panel='main']", { state: "visible", timeout: 30000 })

            const rowsBefore = await page.evaluate(
                () => document.querySelectorAll("[data-target-side-panel='main'] input[type='text']").length
            )

            // 连点两次添加变量（间隔远小于 500ms 提交窗口）
            const clicked = await page.evaluate(() => {
                const buttons = [...document.querySelectorAll("[data-target-side-panel='main'] button")]
                // 行内添加按钮是第一个 flex-1 的按钮（含图标与文本）
                const target = buttons.find(node => node.className.includes("flex-1") && node.className.includes("bg-primary/10"))
                if (!target) return false
                target.click()
                target.click()
                return true
            })
            if (!clicked) throw new Error("未找到「添加变量」按钮")

            const rowsAfterClick = await page.evaluate(
                () => document.querySelectorAll("[data-target-side-panel='main'] input[type='text']").length
            )
            console.log(`   变量输入行: 点击前 ${rowsBefore} → 连点后 ${rowsAfterClick}`)
            if (rowsAfterClick !== rowsBefore + 2) {
                // 每行 1 个文本输入（变量名 input[type=text]；表达式是 ExprInput 非原生 input）：两行 = +2
                throw new Error(`连点两次后行数不符（预期 ${rowsBefore + 2}，实际 ${rowsAfterClick}）`)
            }

            // 等过防抖提交窗口（500ms）+ worker 往返（最多 4s），行数必须保持
            await new Promise(resolve => setTimeout(resolve, 4000))
            const rowsAfterSettle = await page.evaluate(
                () => document.querySelectorAll("[data-target-side-panel='main'] input[type='text']").length
            )
            console.log(`   4s 后变量输入行: ${rowsAfterSettle}`)
            if (rowsAfterSettle !== rowsAfterClick) {
                throw new Error(`worker 回包后行数回退（${rowsAfterClick} → ${rowsAfterSettle}）：回声重置竞态仍在`)
            }

            // 设置层同样应有这两个空行（防抖提交确实发出去了）
            const committed = await page.evaluate(
                ({ MAIN_KEY }) => {
                    const raw = localStorage.getItem(MAIN_KEY)
                    if (!raw) return -1
                    try {
                        const settings = JSON.parse(raw)
                        return Array.isArray(settings.customVariables) ? settings.customVariables.length : -1
                    } catch {
                        return -1
                    }
                },
                { MAIN_KEY }
            )
            const settingsRowsBefore = rowsBefore
            if (committed !== settingsRowsBefore + 2) {
                throw new Error(`设置层 customVariables 行数不符（预期 ${settingsRowsBefore + 2}，实际 ${committed}）`)
            }

            // —— 表达式回声：目标函数输入文本在 worker 回包后不得被重置 ——
            // CodeMirror 承载（ExprInput）：用 insertText 注入，随后等过防抖窗口 + worker 往返
            const exprTyped = await page.evaluate(() => {
                const panel = document.querySelector("[data-target-expression]")
                const editor = panel?.querySelector(".cm-content")
                if (!(editor instanceof HTMLElement)) return false
                editor.focus()
                document.execCommand("insertText", false, "伤害")
                return true
            })
            if (!exprTyped) {
                console.log("   (目标表达式编辑器未找到，跳过表达式回声检查)")
            } else {
                await new Promise(resolve => setTimeout(resolve, 3500))
                const exprAfter = await page.evaluate(() => {
                    const panel = document.querySelector("[data-target-expression]")
                    return panel?.querySelector(".cm-content")?.textContent?.trim() ?? ""
                })
                if (!exprAfter.includes("伤害")) {
                    throw new Error(`目标表达式文本被重置（现读: ${JSON.stringify(exprAfter)}）：表达式回声重置竞态仍在`)
                }
                console.log(`   表达式回声检查通过（读回: ${exprAfter.slice(0, 24)}）`)
            }

            await expectNoConsoleErrors(ctx)
        } finally {
            await restore()
        }
    })
}
