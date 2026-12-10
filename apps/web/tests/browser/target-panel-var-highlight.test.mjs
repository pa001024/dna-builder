/**
 * 自定义变量引用高亮真实浏览器测试（ego-browser-test）。
 * 回归：构筑页版式重构（目标面板抽为 BuildTargetPanel）时丢失了
 * 「聚焦变量名 → 高亮引用它的表达式框（变量行 + 目标函数）」接线。
 * 本用例：新增 引用源 / 引用方 / 无关行 三行，引用方表达式与目标函数引用「引用源」；
 * 聚焦「引用源」变量名后，引用方行与目标函数框应高亮、无关行与源行本身不高亮；
 * 失焦后高亮消失；把源改为函数定义后，仅函数调用形式计为引用。
 * 运行: pnpm test:browser -- --filter target-panel-var-highlight
 */
export default ({ test, expectNoConsoleErrors }) => {
    const MAIN_CHAR = 1101
    const MODE_KEY = "char-build-view-mode"
    const MAIN_KEY = `build.${MAIN_CHAR}`
    const HIGHLIGHT = "ring-primary/60"

    test("自定义变量聚焦高亮被引用变量", async ctx => {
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

            await page.waitForSelector("[data-target-side-panel='main']", { state: "visible", timeout: 30000 })

            // 在已有行末尾追加三行空变量：引用源 / 引用方 / 无关行
            const base = await page.evaluate(() => {
                const panel = document.querySelector("[data-target-side-panel='main']")
                const before = panel?.querySelectorAll("[data-variable-name-index]").length ?? 0
                const add = [...(panel?.querySelectorAll("button") ?? [])].find(
                    node => node.className.includes("flex-1") && node.className.includes("bg-primary/10")
                )
                if (!add) throw new Error("未找到「添加变量」按钮")
                add.click()
                add.click()
                add.click()
                return before
            })
            await page.waitForFunction(
                ({ base }) => document.querySelectorAll("[data-target-side-panel='main'] [data-variable-name-index]").length === base + 3,
                { base },
                { timeout: 10000 }
            )

            const setup = await page.evaluate(
                ({ base }) => {
                    const panel = document.querySelector("[data-target-side-panel='main']")
                    const setName = (index, value) => {
                        const el = panel?.querySelector(`[data-variable-name-index="${index}"]`)
                        if (!(el instanceof HTMLInputElement)) throw new Error(`变量名输入框 ${index} 不存在`)
                        const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
                        setter?.call(el, value)
                        el.dispatchEvent(new Event("input", { bubbles: true }))
                    }
                    const setExpr = (wrapper, text) => {
                        const editor = wrapper?.querySelector(".cm-content")
                        if (!(editor instanceof HTMLElement)) throw new Error("表达式编辑器不存在")
                        editor.focus()
                        document.execCommand("selectAll", false)
                        document.execCommand("insertText", false, text)
                    }
                    const dropOf = index => panel?.querySelector(`[data-expr-drop="custom-variable:${index}"]`)

                    setName(base, "引用源")
                    setExpr(dropOf(base), "攻击")
                    setName(base + 1, "引用方")
                    setExpr(dropOf(base + 1), "引用源 * 2")
                    setName(base + 2, "无关行")
                    setExpr(dropOf(base + 2), "攻击")
                    setExpr(panel?.querySelector("[data-target-expression]"), "引用源")

                    return {
                        srcText: dropOf(base)?.querySelector(".cm-content")?.textContent ?? "",
                        refText: dropOf(base + 1)?.querySelector(".cm-content")?.textContent ?? "",
                    }
                },
                { base }
            )
            console.log(`   表达式填入: 源行=${JSON.stringify(setup.srcText)} 引用行=${JSON.stringify(setup.refText)}`)

            // 真实点击聚焦变量名：页内 el.focus() 编程聚焦在本环境不派发 focus 事件，必须走浏览器层输入
            await page.click(`[data-target-side-panel='main'] [data-variable-name-index="${base}"]`)

            const highlighted = () =>
                page.evaluate(
                    ({ base, HIGHLIGHT }) => {
                        const panel = document.querySelector("[data-target-side-panel='main']")
                        const has = selector => panel?.querySelector(selector)?.className.includes(HIGHLIGHT) ?? false
                        return {
                            src: has(`[data-expr-drop="custom-variable:${base}"]`),
                            ref: has(`[data-expr-drop="custom-variable:${base + 1}"]`),
                            other: has(`[data-expr-drop="custom-variable:${base + 2}"]`),
                            target: has("[data-target-expression]"),
                        }
                    },
                    { base, HIGHLIGHT }
                )

            await page.waitForFunction(
                ({ base, HIGHLIGHT }) => {
                    const panel = document.querySelector("[data-target-side-panel='main']")
                    return (
                        panel?.querySelector(`[data-expr-drop="custom-variable:${base + 1}"]`)?.className.includes(HIGHLIGHT) &&
                        panel?.querySelector("[data-target-expression]")?.className.includes(HIGHLIGHT)
                    )
                },
                { base, HIGHLIGHT },
                { timeout: 10000 }
            )
            const matrix = await highlighted()
            console.log(`   聚焦「引用源」高亮矩阵: ${JSON.stringify(matrix)}`)
            if (matrix.ref !== true || matrix.target !== true) throw new Error("引用「引用源」的表达式框未高亮")
            if (matrix.src || matrix.other) throw new Error("未引用「引用源」的表达式框被误高亮")

            // 失焦后高亮消失：点击已在位的「主控」页签（selectSide 对同位是空操作），只起移焦作用
            await page.click("[data-target-side-tab='main']")
            await page.waitForFunction(
                ({ base, HIGHLIGHT }) => {
                    const panel = document.querySelector("[data-target-side-panel='main']")
                    return !panel?.querySelector(`[data-expr-drop="custom-variable:${base + 1}"]`)?.className.includes(HIGHLIGHT)
                },
                { base, HIGHLIGHT },
                { timeout: 10000 }
            )
            const afterBlur = await highlighted()
            if (afterBlur.ref || afterBlur.target) throw new Error(`失焦后高亮未消失: ${JSON.stringify(afterBlur)}`)

            // 源改为函数定义：只认调用形式（引用行改成 函数甲(2)，目标函数仍写裸名「引用源」不再命中）
            await page.evaluate(
                ({ base }) => {
                    const panel = document.querySelector("[data-target-side-panel='main']")
                    const name = panel?.querySelector(`[data-variable-name-index="${base}"]`)
                    if (!(name instanceof HTMLInputElement)) throw new Error("变量名输入框不存在")
                    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set
                    setter?.call(name, "函数甲(x)")
                    name.dispatchEvent(new Event("input", { bubbles: true }))

                    const editor = panel?.querySelector(`[data-expr-drop="custom-variable:${base + 1}"]`)?.querySelector(".cm-content")
                    if (!(editor instanceof HTMLElement)) throw new Error("引用行表达式编辑器不存在")
                    editor.focus()
                    document.execCommand("selectAll", false)
                    document.execCommand("insertText", false, "函数甲(2)")
                },
                { base }
            )
            await page.click(`[data-target-side-panel='main'] [data-variable-name-index="${base}"]`)
            await page.waitForFunction(
                ({ base, HIGHLIGHT }) => {
                    const panel = document.querySelector("[data-target-side-panel='main']")
                    return panel?.querySelector(`[data-expr-drop="custom-variable:${base + 1}"]`)?.className.includes(HIGHLIGHT)
                },
                { base, HIGHLIGHT },
                { timeout: 10000 }
            )
            const fnMatrix = await highlighted()
            console.log(`   聚焦函数定义高亮矩阵: ${JSON.stringify(fnMatrix)}`)
            if (fnMatrix.ref !== true) throw new Error("函数调用形式未被高亮")
            if (fnMatrix.target || fnMatrix.src || fnMatrix.other) throw new Error(`函数定义高亮误伤其他框: ${JSON.stringify(fnMatrix)}`)

            await expectNoConsoleErrors(ctx)
        } finally {
            await restore()
        }
    })
}
