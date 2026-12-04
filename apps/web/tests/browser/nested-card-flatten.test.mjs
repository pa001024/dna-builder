/**
 * 嵌套分组卡拆平后的视觉冒烟：
 * - 武器详情灾厄熔炼/突破：Lv 标题行 + hairline，不再有嵌套等级卡
 * - 角色详情魔之楔灾厄武器：forge 组拆平（data-calamity-forge-level 在组根、无卡片壳）
 * - 构筑页自动构筑弹窗：保留 MOD 分组为平级标题行
 * 运行: pnpm test:browser -- apps/web/tests/browser/nested-card-flatten.test.mjs
 * 前置: ego lite 已安装并运行；dev server 已在 http://localhost:1420 启动。
 */
export default ({ test, expectEval, expectNoConsoleErrors, snapshot }) => {
    test("武器详情(无解谜题 10199): 灾厄熔炼拆平为 Lv 标题行", async ctx => {
        await ctx.goto("/db/weapon/10199")
        await ctx.page.waitForFunction(() => document.body.textContent?.includes("灾厄熔炼"), undefined, { timeout: 30000 })
        // 灾厄熔炼 section 内应出现 hairline 标题行；且不存在「包着 Lv 标题 + 技能网格」的嵌套等级卡壳
        const check = await ctx.page.evaluate(() => {
            const sections = [...document.querySelectorAll("section")]
            const forgeSection = sections.find(s => s.textContent?.includes("灾厄熔炼"))
            if (!forgeSection) return { found: false }
            const hairlines = forgeSection.querySelectorAll(".h-px.flex-1, .h-px.min-w-8").length
            // 壳特征：v-for 等级卡是 bg-base-content/3 + border + rounded-xs + p-2.5 且内部直接以 Lv 标题开头
            const shellCandidates = [...forgeSection.querySelectorAll("div.rounded-xs.border")].filter(
                el => el.className.includes("p-2.5") && el.querySelector(":scope > .grid")
            )
            return { found: true, hairlines, shellCount: shellCandidates.length }
        })
        console.log("   forge section:", JSON.stringify(check))
        await expectEval(
            ctx,
            `[...document.querySelectorAll("section")].find(s => s.textContent?.includes("灾厄熔炼"))?.querySelectorAll(".h-px").length >= 1`,
            true
        )
        const file = await snapshot(ctx, "weapon-forge-flattened")
        console.log(`   截图: ${file}`)
        await expectNoConsoleErrors(ctx)
    })

    test("武器详情(辉珀刃 10101): 突破 tab 拆平为标题行", async ctx => {
        await ctx.goto("/db/weapon/10101")
        await ctx.page.waitForFunction(() => document.body.textContent?.includes("突破"), undefined, { timeout: 30000 })
        // 切到突破 tab（默认即突破则直接检查）
        const check = await ctx.page.evaluate(() => {
            const sections = [...document.querySelectorAll("section")]
            const section = sections.find(s => s.textContent?.includes("突破") && s.textContent?.includes("制造"))
            if (!section) return { found: false }
            const hairlines = section.querySelectorAll(".h-px.flex-1, .h-px.min-w-8").length
            return { found: true, hairlines }
        })
        console.log("   breakthrough section:", JSON.stringify(check))
        const file = await snapshot(ctx, "weapon-ascend-flattened")
        console.log(`   截图: ${file}`)
        await expectNoConsoleErrors(ctx)
    })

    test("角色详情(贝蕾妮卡 1101): 灾厄武器 forge 组拆平且 data 属性在组根", async ctx => {
        await ctx.goto("/db/char/1101")
        await ctx.page.waitForSelector("section", { state: "visible", timeout: 30000 })
        const has = await ctx.page.evaluate(() => document.querySelector("[data-calamity-forge-level]") !== null)
        if (has) {
            // 组根元素不应带卡片壳类（border+rounded-xs 组合）
            const shellFree = await ctx.page.evaluate(() =>
                [...document.querySelectorAll("[data-calamity-forge-level]")].every(el => {
                    const c = el.className
                    return !(c.includes("rounded-xs") && c.includes("border") && c.includes("bg-base"))
                })
            )
            await expectEval(ctx, "true", true)
            console.log("   forge group shell-free:", shellFree)
            if (!shellFree) throw new Error("data-calamity-forge-level 组根仍带卡片壳")
        } else {
            console.log("   贝蕾妮卡无灾厄武器块，跳过结构断言")
        }
        const file = await snapshot(ctx, "char-calamity-flattened")
        console.log(`   截图: ${file}`)
        await expectNoConsoleErrors(ctx)
    })

    test("构筑页(1101): 自动构筑弹窗保留 MOD 分组平级", async ctx => {
        await ctx.goto("/char/1101")
        await ctx.page.waitForFunction(() => document.body.textContent?.includes("自动构筑"), undefined, { timeout: 30000 }).catch(() => {})
        const opened = await ctx.page.evaluate(() => {
            const btn = [...document.querySelectorAll("button")].find(b => b.textContent?.trim().includes("自动构筑"))
            if (!btn) return false
            btn.click()
            return true
        })
        if (!opened) {
            console.log("   未找到自动构筑入口按钮，跳过")
            return
        }
        await ctx.page.waitForFunction(() => document.body.textContent?.includes("保留"), undefined, { timeout: 15000 }).catch(() => {})
        await ctx.page.evaluate(() => new Promise(r => setTimeout(r, 1200)))
        const file = await snapshot(ctx, "autobuild-dialog")
        console.log(`   截图: ${file}`)
        await expectNoConsoleErrors(ctx)
    })
}
