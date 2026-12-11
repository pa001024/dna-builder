/**
 * ScrollArea 滚动锚定回归：内容高度变化时 scrollTop 必须保持恒定。
 * 背景：Chromium scroll anchoring 会按锚节点选择偶发补偿 scrollTop（表现像锁定滚动底部），
 * 视口位移把 hover 目标带离光标形成 pointerleave/enter 抖动循环；修复是 viewport overflow-anchor:none。
 * 场景：角色构筑专业模式 /char/1102。
 * 运行: pnpm test:browser -- --filter scroll-anchor
 */
export default ({ test }) => {
    test("scroll 位置不随内容高度变化补偿（注入法）", async ctx => {
        ctx.ignoreConsoleErrors.push(/无法映射的旧溯源条目/)
        await ctx.goto("/char/1102", { timeout: 60000 })
        await ctx.page.evaluate(() => {
            localStorage.setItem("zz-ego-saved-view-mode", localStorage.getItem("char-build-view-mode") ?? "__none__")
            localStorage.setItem("char-build-view-mode", "pro")
        })
        await ctx.goto("/char/1102", { timeout: 60000 })
        await ctx.page.waitForSelector("[data-char-column='left'] [data-reka-scroll-area-viewport]", { state: "visible", timeout: 60000 })
        await ctx.page.waitForTimeout(1200)

        // 在左栏内容流里注入可变高 spacer，逐个滚动位置测量增高 150px 后 scrollTop 的增量。
        // 修复前（锚定生效）pos=1600 处 growDelta=+150；修复后所有位置必须为 0。
        const sweep = await ctx.page.evaluate(async () => {
            const sleep = ms => new Promise(r => setTimeout(r, ms))
            const vp = document.querySelector("[data-char-column='left'] [data-reka-scroll-area-viewport]")
            const content = vp.firstElementChild
            const flow = content.firstElementChild
            const spacer = document.createElement("div")
            spacer.style.cssText = "height:0px;flex:none"
            flow.insertBefore(spacer, flow.children[2] || null)
            const results = []
            for (const pos of [200, 600, 1000, 1400, 1600]) {
                spacer.style.height = "0px"
                vp.scrollTop = pos
                await sleep(120)
                const before = vp.scrollTop
                spacer.style.height = "150px"
                await sleep(150)
                const mid = vp.scrollTop
                spacer.style.height = "0px"
                await sleep(150)
                const back = vp.scrollTop
                results.push({ pos, growDelta: mid - before, shrinkDelta: back - mid })
            }
            spacer.remove()
            vp.scrollTop = 0
            return results
        })
        for (const r of sweep) {
            if (r.growDelta !== 0 || r.shrinkDelta !== 0) {
                throw new Error(`scroll anchoring 仍在补偿: pos=${r.pos} growDelta=${r.growDelta} shrinkDelta=${r.shrinkDelta}`)
            }
        }
        console.log(`   注入法: ${sweep.length} 个滚动位置 scrollTop 均无补偿`)

        // 还原视图模式
        await ctx.page.evaluate(() => {
            const key = "char-build-view-mode"
            const saved = localStorage.getItem("zz-ego-saved-view-mode")
            if (saved === "__none__" || saved === null) localStorage.removeItem(key)
            else localStorage.setItem(key, saved)
            localStorage.removeItem("zz-ego-saved-view-mode")
        })
    })

    test("hover 技能页签期间 scrollTop 恒定（真实 hover 法）", async ctx => {
        ctx.ignoreConsoleErrors.push(/无法映射的旧溯源条目/)
        await ctx.goto("/char/1102", { timeout: 60000 })
        await ctx.page.evaluate(() => {
            localStorage.setItem("zz-ego-saved-view-mode", localStorage.getItem("char-build-view-mode") ?? "__none__")
            localStorage.setItem("char-build-view-mode", "pro")
        })
        await ctx.goto("/char/1102", { timeout: 60000 })
        await ctx.page.waitForSelector("[data-tab='main:char']", { state: "visible", timeout: 60000 })
        await ctx.page.click("[data-tab='main:char']")
        await ctx.page.waitForSelector("[data-char-tab-panel='main-char'] [data-tour='skill-select']", { state: "visible", timeout: 15000 })
        await ctx.page.waitForTimeout(1200)

        // 逐帧采样 scrollTop；setup 滚动完成后再开始记录（与 hover 阶段隔离）
        await ctx.page.evaluate(() => {
            window.__st = []
            const vp = document.querySelector("[data-char-column='left'] [data-reka-scroll-area-viewport]")
            const tick = () => {
                window.__st.push(vp.scrollTop)
                requestAnimationFrame(tick)
            }
            tick()
        })

        // setup：把页签行滚到视口中部，提交第一页签
        await ctx.page.evaluate(() => {
            const vp = document.querySelector("[data-char-column='left'] [data-reka-scroll-area-viewport]")
            const tabs = document.querySelector("[data-char-tab-panel='main-char'] [data-tour='skill-select']")
            const r = tabs.getBoundingClientRect()
            const vr = vp.getBoundingClientRect()
            vp.scrollTop += r.top - vr.top - 400
            document.querySelectorAll("[data-char-tab-panel='main-char'] [data-tour='skill-select'] button")[0]?.click()
        })
        await ctx.page.waitForTimeout(800)
        await ctx.page.evaluate(() => {
            window.__st = []
        })

        // hover 阶段：逐帧采样中 scrollTop 不得变化
        await ctx.page.evaluate(() => {
            const buttons = document.querySelectorAll("[data-char-tab-panel='main-char'] [data-tour='skill-select'] button")
            buttons[2]?.dispatchEvent(new PointerEvent("pointerenter", { bubbles: true }))
        })
        await ctx.page.waitForTimeout(700)
        const hoverSt = await ctx.page.evaluate(() => window.__st.splice(0))
        const hoverUnique = [...new Set(hoverSt)]
        if (hoverUnique.length > 1) {
            throw new Error(`hover 期间 scrollTop 发生变化: ${JSON.stringify(hoverUnique)}`)
        }

        // away 阶段同理
        await ctx.page.evaluate(() => {
            document
                .querySelector("[data-char-tab-panel='main-char'] [data-tour='skill-select']")
                ?.dispatchEvent(new PointerEvent("pointerleave", { bubbles: false }))
        })
        await ctx.page.waitForTimeout(700)
        const awaySt = await ctx.page.evaluate(() => window.__st.splice(0))
        const awayUnique = [...new Set(awaySt)]
        if (awayUnique.length > 1) {
            throw new Error(`离开 hover 后 scrollTop 发生变化: ${JSON.stringify(awayUnique)}`)
        }
        console.log(`   hover 法: hover/away 两阶段 scrollTop 恒定（${hoverUnique[0]}）`)

        // 还原：点回第一页签 + 恢复视图模式
        await ctx.page.evaluate(() => {
            document.querySelector("[data-char-tab-panel='main-char'] [data-tour='skill-select'] button")?.click()
            const key = "char-build-view-mode"
            const saved = localStorage.getItem("zz-ego-saved-view-mode")
            if (saved === "__none__" || saved === null) localStorage.removeItem(key)
            else localStorage.setItem(key, saved)
            localStorage.removeItem("zz-ego-saved-view-mode")
        })
    })
}
