/**
 * gear 子页导航不携带搜索词：各子页搜索语义不同（词缀库 / 暗金 / 基底 / 镶嵌），
 * kw 跨页沿用会把不相关的过滤词带进新页面（搜索串味）。
 * 运行: pnpm test:browser -- db-gear-subnav-search
 * 前置: ego lite 已安装并运行；dev server 已在 http://localhost:1420 启动。
 */
export default ({ test, expectEval, expectNoConsoleErrors }) => {
    test("词缀库输入搜索词后切到暗金装备：kw 不随子导航跨页携带", async ctx => {
        await ctx.goto("/db/transcendence/gear/affix?kw=防御")
        await ctx.page.waitForSelector('[data-gear-subnav="unique"]', { state: "visible", timeout: 30000 })
        await expectEval(ctx, "location.search.includes('kw=')", true)

        await ctx.page.click('[data-gear-subnav="unique"]')
        await ctx.page.waitForFunction(() => location.pathname.endsWith("/gear/unique"), undefined, { timeout: 10000 })
        await ctx.page.evaluate(() => new Promise(resolve => setTimeout(resolve, 300)))
        await expectEval(ctx, "location.search.includes('kw=')", false)
        await expectNoConsoleErrors(ctx)
    })

    test("基底页搜索后切回词缀库：kw 同样被丢弃，不反向串味", async ctx => {
        await ctx.goto("/db/transcendence/gear/base?kw=海蚀")
        await ctx.page.waitForSelector('[data-gear-subnav="affix"]', { state: "visible", timeout: 30000 })

        await ctx.page.click('[data-gear-subnav="affix"]')
        await ctx.page.waitForFunction(() => location.pathname.endsWith("/gear/affix"), undefined, { timeout: 10000 })
        await ctx.page.evaluate(() => new Promise(resolve => setTimeout(resolve, 300)))
        await expectEval(ctx, "location.search.includes('kw=')", false)
        await expectNoConsoleErrors(ctx)
    })

    test("选中 id 依然不跨页沿用（原有口径不回退）", async ctx => {
        await ctx.goto("/db/transcendence/gear/base?id=1001")
        await ctx.page.waitForSelector('[data-gear-subnav="unique"]', { state: "visible", timeout: 30000 })

        await ctx.page.click('[data-gear-subnav="unique"]')
        await ctx.page.waitForFunction(() => location.pathname.endsWith("/gear/unique"), undefined, { timeout: 10000 })
        await ctx.page.evaluate(() => new Promise(resolve => setTimeout(resolve, 300)))
        await expectEval(ctx, "location.search.includes('id=')", false)
        await expectNoConsoleErrors(ctx)
    })
}
