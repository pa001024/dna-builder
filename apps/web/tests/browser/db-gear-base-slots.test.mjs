/**
 * 基底页「部位」分区：abyss 式双选 + 默认项。
 * 卡片标题选默认基底、卡内基底子 tab 选具体基底，右侧展示对应基底详情；
 * 选中在部位 / 基底两个分区共用，不会被 URL 写回弹走。
 * 运行: pnpm test:browser -- db-gear-base-slots
 * 前置: ego lite 已安装并运行；dev server 已在 http://localhost:1420 启动。
 */
export default ({ test, expectCount, expectEval, expectNoConsoleErrors, snapshot }) => {
    test("部位分区: 11 张部位卡，点卡片标题选中默认基底（第一个）并展开详情", async ctx => {
        await ctx.goto("/db/transcendence/gear/base")
        await ctx.page.waitForSelector('[data-section="slot"]', { state: "visible", timeout: 30000 })
        await ctx.page.click('[data-section="slot"]')
        await ctx.page.waitForSelector("[data-slot-card]", { state: "visible", timeout: 10000 })
        await expectCount(ctx, "[data-slot-card]", 11)
        await expectCount(ctx, "[data-slot-card='1'] [data-slot-base]", 3)

        await ctx.page.click("[data-slot-card='1'] h3")
        await ctx.page.waitForFunction(() => location.search.includes("id=1001"), undefined, { timeout: 10000 })
        // 选中后仍停留在部位分区，且详情面板出现基础词缀
        await expectEval(ctx, 'document.querySelector("[data-section=\\"slot\\"]")?.classList.contains("btn-primary")', true)
        await expectEval(ctx, 'document.querySelector("[data-base-fixed-value]") !== null', true)
        // 头盔卡片处于激活态，默认基底 1001 的子 tab 高亮
        await expectEval(ctx, 'document.querySelector("[data-slot-card=\\"1\\"]")?.classList.contains("dbtg-slot-active")', true)
        await expectEval(ctx, 'document.querySelector("[data-slot-base=\\"1001\\"]")?.classList.contains("btn-primary")', true)
        const file = await snapshot(ctx, "slot-default-base")
        console.log(`   截图: ${file}`)
        await expectNoConsoleErrors(ctx)
    })

    test("部位分区: 点基底子 tab 选具体基底；再点卡片标题保持当前选中（默认项跟随）", async ctx => {
        await ctx.goto("/db/transcendence/gear/base")
        await ctx.page.waitForSelector('[data-section="slot"]', { state: "visible", timeout: 30000 })
        await ctx.page.click('[data-section="slot"]')
        await ctx.page.waitForSelector("[data-slot-card]", { state: "visible", timeout: 10000 })

        await ctx.page.click("[data-slot-base='1003']")
        await ctx.page.waitForFunction(() => location.search.includes("id=1003"), undefined, { timeout: 10000 })
        await expectEval(ctx, 'document.querySelector("[data-slot-base=\\"1003\\"]")?.classList.contains("btn-primary")', true)

        // 已选 1003 属于头盔：再点头盔卡片应保持 1003 而不是回落 1001
        await ctx.page.click("[data-slot-card='1'] h3")
        await ctx.page.evaluate(() => new Promise(resolve => setTimeout(resolve, 300)))
        await expectEval(ctx, "location.search.includes('id=1003')", true)
        const file = await snapshot(ctx, "slot-sub-base")
        console.log(`   截图: ${file}`)
        await expectNoConsoleErrors(ctx)
    })

    test("部位 / 基底分区共用选中态：基底分区选中后切到部位分区，对应卡片激活", async ctx => {
        await ctx.goto("/db/transcendence/gear/base?id=1013")
        // 深链落在基底分区
        await ctx.page.waitForSelector("[data-base-card]", { state: "visible", timeout: 30000 })
        await expectEval(ctx, 'document.querySelector("[data-base-card=\\"1013\\"]") !== null', true)

        await ctx.page.click('[data-section="slot"]')
        await ctx.page.waitForSelector("[data-slot-card]", { state: "visible", timeout: 10000 })
        // 1013 是耳环（部位 5）的第一个基底：选中不丢，耳环卡片激活，详情仍在
        await expectEval(ctx, "location.search.includes('id=1013')", true)
        await expectEval(ctx, 'document.querySelector("[data-slot-card=\\"5\\"]")?.classList.contains("dbtg-slot-active")', true)
        await expectEval(ctx, 'document.querySelector("[data-base-fixed-value]") !== null', true)
        const file = await snapshot(ctx, "slot-shared-selection")
        console.log(`   截图: ${file}`)
        await expectNoConsoleErrors(ctx)
    })

    test("部位分区: 选中后切到品质参考表，选中与 URL id 一并清掉", async ctx => {
        await ctx.goto("/db/transcendence/gear/base")
        await ctx.page.waitForSelector('[data-section="slot"]', { state: "visible", timeout: 30000 })
        await ctx.page.click('[data-section="slot"]')
        await ctx.page.waitForSelector("[data-slot-card]", { state: "visible", timeout: 10000 })
        await ctx.page.click("[data-slot-card='1'] h3")
        await ctx.page.waitForFunction(() => location.search.includes("id=1001"), undefined, { timeout: 10000 })

        await ctx.page.click('[data-section="rarity"]')
        await ctx.page.waitForFunction(() => !location.search.includes("id="), undefined, { timeout: 10000 })
        await expectEval(ctx, 'document.querySelector("[data-rarity-list]") !== null', true)
        await expectNoConsoleErrors(ctx)
    })
}
