/**
 * 升华等级页的真实浏览器验证（ego-browser-test）。
 * 运行: pnpm test:browser -- --filter 升华等级
 * 前置: ego lite 已安装并运行；dev server 已在 http://localhost:1420 启动。
 *
 * 覆盖：
 * 1. 导航入口直达 /db/transcendence/level，表格 100 行且数字为普通字体（无 font-orbitron）；
 * 2. 默认 1→100：所需经验为全部升级档之和 12,525,960，天赋点恰好 100；
 * 3. 修改区间后经验/奖励与高亮行实时更新，URL 参数同步；
 * 4. 倒置区间给行内提示而不是静默 0；
 * 5. 旧 ?view=levels 深链重定向到独立等级页。
 */
export default ({ test, expectCount, expectEval, expectNoConsoleErrors, snapshot }) => {
    test("升华等级: 导航入口与表格基本结构", async ctx => {
        await ctx.goto("/db/transcendence")
        await ctx.page.waitForSelector('a[href="/db/transcendence/level"]', { state: "visible", timeout: 30000 })
        await ctx.page.click('a[href="/db/transcendence/level"]')
        await ctx.page.waitForFunction(() => location.pathname === "/db/transcendence/level", undefined, { timeout: 10000 })
        await ctx.page.waitForSelector("[data-level-table]", { state: "visible", timeout: 30000 })
        await expectCount(ctx, "[data-level-table] tbody tr", 100)
        // 数字用普通字体：经验列单元格不带 font-orbitron
        await expectEval(
            ctx,
            'document.querySelector("[data-level-table] tbody tr td:nth-child(2)")?.classList.contains("font-orbitron")',
            false
        )
        // 默认 1→100：需求经验 = 全部升级档之和，天赋点 = 100
        await expectEval(ctx, 'document.querySelector("[data-range-exp] .tabular-nums")?.textContent', "12,525,960")
        await expectEval(ctx, 'document.querySelector("[data-range-reward] .tabular-nums")?.textContent', "×100")
        await expectNoConsoleErrors(ctx)
    })

    test("升华等级: 修改区间后经验、奖励与高亮行更新，URL 参数同步", async ctx => {
        await ctx.goto("/db/transcendence/level")
        await ctx.page.waitForSelector("[data-level-table]", { state: "visible", timeout: 30000 })
        // 文本编辑路径：聚焦后写入 50 并失焦提交，URL 应同步 from=50
        await ctx.page.click("[data-level-from] input")
        await ctx.page.evaluate(() => {
            const input = document.querySelector("[data-level-from] input")
            input.value = "50"
            input.dispatchEvent(new Event("input", { bubbles: true }))
            input.blur()
        })
        await ctx.page.waitForFunction(() => location.search.includes("from=50"), undefined, { timeout: 10000 })
        // 50→100 的经验 + 高亮行数 = 50（50..99 的升级档）
        await expectEval(ctx, 'document.querySelectorAll("[data-in-range]").length', 50)
        await expectEval(ctx, 'document.querySelector("[data-range-exp] .tabular-nums")?.textContent', "12,420,400")
        await expectEval(ctx, 'document.querySelector("[data-range-reward] .tabular-nums")?.textContent', "×51")
        await expectNoConsoleErrors(ctx)
    })

    test("升华等级: 倒置区间给行内提示", async ctx => {
        await ctx.goto("/db/transcendence/level?from=90&to=10")
        await ctx.page.waitForSelector("[data-level-table]", { state: "visible", timeout: 30000 })
        await expectEval(ctx, 'document.querySelector("[data-range-invalid]") !== null', true)
        await expectEval(ctx, 'document.querySelector("[data-range-exp]") === null', true)
    })

    test("升华等级: 旧 ?view=levels 深链重定向到独立等级页", async ctx => {
        await ctx.goto("/db/transcendence/talent?view=levels")
        await ctx.page.waitForFunction(
            () => location.pathname === "/db/transcendence/level" && !location.search.includes("view="),
            undefined,
            {
                timeout: 15000,
            }
        )
        await ctx.page.waitForSelector("[data-level-table]", { state: "visible", timeout: 30000 })
        const file = await snapshot(ctx, "transcendence-level")
        console.log(`   截图: ${file}`)
        await expectNoConsoleErrors(ctx)
    })
}
