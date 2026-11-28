/**
 * 基础名详情页：随机词缀池与淬炼池分离（U-随机部位表）。
 * 运行: pnpm test:browser -- db-gear-base-pools
 * 前置: ego lite 已安装并运行；dev server 已在 http://localhost:1420 启动。
 */
export default ({ test, expectCount, expectEval, expectNoConsoleErrors, snapshot }) => {
    test("基础名详情: 随机池与淬炼池是两个独立分区", async ctx => {
        await ctx.goto("/db/transcendence/gear/base?id=1004")
        await ctx.page.waitForSelector('[data-base-pool-section="random"]', { state: "visible", timeout: 30000 })
        await expectCount(ctx, "[data-base-pool-section]", 2)
        // 护胸随机池 25 条：实测表含背水 1018，不含淬炼专属的移速 1012
        await expectCount(ctx, '[data-base-pool-section="random"] [data-base-affix]', 25)
        await expectEval(ctx, 'document.querySelector(\'[data-base-pool-section="random"] [data-base-affix="1018"]\') !== null', true)
        await expectEval(ctx, 'document.querySelector(\'[data-base-pool-section="random"] [data-base-affix="1012"]\') === null', true)
        const file = await snapshot(ctx, "base-random-pool")
        console.log(`   截图: ${file}`)
        await expectNoConsoleErrors(ctx)
    })

    test("淬炼池按槽位池切换，与随机池互不串数据", async ctx => {
        await ctx.goto("/db/transcendence/gear/base?id=1004")
        await ctx.page.waitForSelector('[data-base-pool-section="temper"]', { state: "visible", timeout: 30000 })
        await expectCount(ctx, '[data-base-pool-section="temper"] [data-base-pool-tab]', 3)
        await expectEval(ctx, 'document.querySelector(\'[data-base-pool-section="temper"] [data-base-affix="1002"]\') !== null', true)
        await ctx.page.evaluate(() =>
            document.querySelector('[data-base-pool-section="temper"] [data-base-pool-tab="204"]')?.scrollIntoView({ block: "center" })
        )
        await ctx.page.click('[data-base-pool-section="temper"] [data-base-pool-tab="204"]')
        await ctx.page.waitForFunction(
            () => document.querySelector('[data-base-pool-section="temper"] [data-base-affix="1012"]') !== null,
            undefined,
            { timeout: 10000 }
        )
        // 204 池含移速 / 技能威力，不含随机池才有的背水
        await expectEval(ctx, 'document.querySelector(\'[data-base-pool-section="temper"] [data-base-affix="1012"]\') !== null', true)
        await expectEval(ctx, 'document.querySelector(\'[data-base-pool-section="temper"] [data-base-affix="1018"]\') === null', true)
        const file = await snapshot(ctx, "base-pools")
        console.log(`   截图: ${file}`)
        await expectNoConsoleErrors(ctx)
    })
}
