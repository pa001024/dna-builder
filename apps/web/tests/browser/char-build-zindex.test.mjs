/**
 * 角色构筑页层级回归：顶栏「保存项目」下拉必须盖在吸顶章节导航（z-20）之上。
 * 回归背景：header 因 backdrop-blur + relative z-* 形成堆叠上下文，z-10 时整棵子树被
 * 正文吸顶导航 z-20 压盖，下拉面板上半截被导航遮住。
 * 运行: pnpm test:browser -- --filter zindex
 */
export default ({ test, snapshot }) => {
    test("保存项目下拉覆盖吸顶章节导航", async ctx => {
        ctx.ignoreConsoleErrors.push(/无法映射的旧溯源条目/)
        await ctx.goto("/char/1101", { timeout: 60000 })
        const ready = await ctx.page.evaluate(async () => {
            for (let i = 0; i < 80; i++) {
                if (document.querySelector("header .dropdown") && document.querySelector("[data-section-nav]")) return true
                await new Promise(resolve => setTimeout(resolve, 500))
            }
            return false
        })
        if (!ready) throw new Error("顶栏或吸顶章节导航未出现（可能未安装数据包）")

        // 滚回顶部，确保吸顶导航贴着正文顶部（与下拉重叠的姿势）
        await ctx.page.evaluate(() => {
            document.querySelector("[data-char-column='main']")?.scrollTo({ top: 0 })
        })

        await ctx.page.click("header .dropdown [role='button']")
        await ctx.page.waitForSelector("header .dropdown-content", { state: "visible", timeout: 5000 })

        // 下拉与导航的矩形交集内采样多个点：每个点 elementFromPoint 命中的都必须是下拉内部元素
        const result = await ctx.page.evaluate(() => {
            const dropdown = document.querySelector("header .dropdown-content")
            const nav = document.querySelector("[data-section-nav]")
            if (!dropdown || !nav) return { error: "缺少下拉或导航节点" }
            const dr = dropdown.getBoundingClientRect()
            const nr = nav.getBoundingClientRect()
            const ix1 = Math.max(dr.left, nr.left)
            const ix2 = Math.min(dr.right, nr.right)
            const iy1 = Math.max(dr.top, nr.top)
            const iy2 = Math.min(dr.bottom, nr.bottom)
            if (ix2 - ix1 < 4 || iy2 - iy1 < 4) {
                return { error: `下拉与导航无交集（dropdown ${JSON.stringify(dr)} nav ${JSON.stringify(nr)}），场景未复现` }
            }
            const samples = []
            for (const fx of [0.25, 0.5, 0.75]) {
                for (const fy of [0.5]) {
                    const x = ix1 + (ix2 - ix1) * fx
                    const y = iy1 + (iy2 - iy1) * fy
                    const hit = document.elementFromPoint(x, y)
                    samples.push({
                        x: Math.round(x),
                        y: Math.round(y),
                        insideDropdown: Boolean(hit && dropdown.contains(hit)),
                        hitTag: hit ? `${hit.tagName}.${String(hit.className).slice(0, 60)}` : "null",
                    })
                }
            }
            return { samples, overlap: { width: Math.round(ix2 - ix1), height: Math.round(iy2 - iy1) } }
        })
        if (result.error) throw new Error(result.error)
        console.log(`   交集 ${result.overlap.width}x${result.overlap.height}，采样: ${JSON.stringify(result.samples)}`)
        for (const sample of result.samples) {
            if (!sample.insideDropdown) {
                throw new Error(`采样点 (${sample.x},${sample.y}) 命中 ${sample.hitTag}，下拉仍被吸顶导航压盖`)
            }
        }

        await snapshot(ctx, "char-build-project-dropdown")
        // 点击空白处收起下拉，避免影响后续用例
        await ctx.page.click("header h1")
    })
}
