/**
 * 升华装备收益参考（加算方向）真实浏览器回归。
 * 覆盖：新建编辑器随机词缀收益参考（正收益可见 + 无收益折叠）、淬炼 tab 候选卡数值 + 收益
 * （跨配方组计算、正收益浮顶、0 收益折叠但收益文本非空——收益上下文断链时文本为空即回归）。
 * 运行: pnpm test:browser -- gain-reference
 */
export default ({ test, snapshot }) => {
    const POSITIVE_GAIN = /^\+/

    test("构筑页新建装备：随机收益参考 + 淬炼候选收益卡", async ctx => {
        ctx.ignoreConsoleErrors.push(/无法映射的旧溯源条目/)
        await ctx.goto("/char/1101", { timeout: 60000 })
        const hasSlots = await ctx.page.evaluate(async () => {
            for (let i = 0; i < 60; i++) {
                if (document.querySelector("[data-gear-slot]")) return true
                await new Promise(resolve => setTimeout(resolve, 500))
            }
            return false
        })
        if (!hasSlots) throw new Error("升华装备槽位未出现")

        await ctx.page.evaluate(() => document.querySelector('[data-gear-slot="2"]')?.scrollIntoView({ block: "center" }))
        await ctx.page.click('[data-gear-slot="2"]')
        await ctx.page.waitForFunction(() => document.querySelector("[data-transcend-gear-picker]") !== null, undefined, { timeout: 10000 })
        await ctx.page.evaluate(() => {
            const inputs = [...document.querySelectorAll("[data-transcend-gear-picker] input[type=radio]")]
            inputs.find(input => input.value === "create")?.click()
        })
        await ctx.page.waitForFunction(() => document.querySelector("[data-transcend-gear-create]") !== null, undefined, { timeout: 10000 })
        await ctx.page.evaluate(() => document.querySelector('[data-rarity-id="5"]')?.click())

        // 随机词缀收益参考：至少一条正收益可见行，其余折叠
        const randomResult = await ctx.page.evaluate(async positiveSource => {
            const positive = new RegExp(positiveSource)
            for (let i = 0; i < 80; i++) {
                const rows = [...document.querySelectorAll("[data-gain-affix-id]")]
                const visiblePositive = rows.filter(el => positive.test(el.getAttribute("data-gain-value") ?? ""))
                const pending = rows.some(el => (el.getAttribute("data-gain-value") ?? "") === "…")
                if (visiblePositive.length > 0 && !pending) {
                    return {
                        ok: true,
                        positiveCount: visiblePositive.length,
                        firstGain: visiblePositive[0].getAttribute("data-gain-value"),
                        collapsed: document.querySelector("[data-gain-collapsed-toggle]")?.textContent?.trim() ?? "",
                    }
                }
                await new Promise(resolve => setTimeout(resolve, 500))
            }
            return { ok: false }
        }, POSITIVE_GAIN.source)
        console.log(`   random gain reference: ${JSON.stringify(randomResult)}`)
        if (!randomResult.ok) throw new Error("随机词缀收益参考未出现正收益行（或收益一直未算出）")

        // 淬炼 tab：逐配方组验证候选卡收益文本非空且已结算
        await ctx.page.evaluate(() => document.querySelector('[data-craft-tab="temper"]')?.scrollIntoView({ block: "center" }))
        await ctx.page.click('[data-craft-tab="temper"]')
        await ctx.page.waitForFunction(() => document.querySelector("[data-craft-panel='temper']") !== null, undefined, { timeout: 5000 })
        const poolIds = await ctx.page.evaluate(() =>
            [...document.querySelectorAll("[data-temper-pool-id]")].map(el => el.getAttribute("data-temper-pool-id"))
        )
        if (!poolIds.length) throw new Error("淬炼配方组未出现")

        let positiveGroups = 0
        for (const poolId of poolIds) {
            await ctx.page.evaluate(id => document.querySelector(`[data-temper-pool-id="${id}"]`)?.click(), poolId)
            const info = await ctx.page.evaluate(async positiveSource => {
                const positive = new RegExp(positiveSource)
                const readCards = () => {
                    const visible = [...document.querySelectorAll("[data-temper-gain-cards] [data-temper-affix-id]")]
                    const collapsedShown = [...document.querySelectorAll("[data-temper-collapsed] [data-temper-affix-id]")]
                    return { visible, collapsedShown }
                }
                // 等可见卡全部结算（收益上下文存在时每张卡都有非空收益文本；"" = 上下文断链，"…" = 未算完）
                let settled = false
                for (let i = 0; i < 80; i++) {
                    const { visible } = readCards()
                    if (visible.length && visible.every(el => (el.getAttribute("data-temper-gain") ?? "…") !== "…")) {
                        settled = true
                        break
                    }
                    // 组内全部折叠（无可见卡）时看折叠开关出现即结算
                    const toggle = document.querySelector("[data-temper-collapsed-toggle]")
                    if (!visible.length && toggle) {
                        settled = true
                        break
                    }
                    await new Promise(resolve => setTimeout(resolve, 500))
                }
                const toggle = document.querySelector("[data-temper-collapsed-toggle]")
                if (toggle) toggle.click()
                await new Promise(resolve => setTimeout(resolve, 400))
                const { visible, collapsedShown } = readCards()
                const gainOf = el => el.getAttribute("data-temper-gain") ?? ""
                const notCurrent = el => el.getAttribute("data-temper-current") !== "1"
                return {
                    settled,
                    visibleCount: visible.length,
                    visiblePositive: visible.filter(el => positive.test(gainOf(el))).length,
                    visibleGains: visible.slice(0, 4).map(gainOf),
                    emptyGainCards: [...visible, ...collapsedShown].filter(el => notCurrent(el) && gainOf(el) === "").length,
                    collapsedCount: collapsedShown.length,
                    collapsedEmpty: collapsedShown.filter(el => notCurrent(el) && (gainOf(el) === "" || gainOf(el) === "…")).length,
                }
            }, POSITIVE_GAIN.source)
            console.log(`   temper pool ${poolId}: ${JSON.stringify(info)}`)
            if (!info.settled) throw new Error(`淬炼配方组 ${poolId} 收益未在 40s 内结算`)
            if (info.emptyGainCards > 0)
                throw new Error(`淬炼配方组 ${poolId} 有 ${info.emptyGainCards} 张卡收益文本为空（收益上下文断链？）`)
            if (info.collapsedEmpty > 0) throw new Error(`淬炼配方组 ${poolId} 折叠区有 ${info.collapsedEmpty} 张卡收益未算出`)
            if (info.visiblePositive > 0) positiveGroups += 1
        }
        if (positiveGroups === 0) throw new Error("全部淬炼配方组均无正收益候选（收益计算疑似全零回归）")
        console.log(`   正收益配方组: ${positiveGroups}/${poolIds.length}`)

        // 应用一条淬炼后：该词缀固定首位、标记当前、不展示收益、不进折叠区
        const pinning = await ctx.page.evaluate(async () => {
            document.querySelector("[data-temper-collapsed-toggle]")?.click()
            await new Promise(resolve => setTimeout(resolve, 300))
            const target =
                document.querySelector("[data-temper-gain-cards] [data-temper-affix-id]") ??
                document.querySelector("[data-temper-collapsed] [data-temper-affix-id]")
            if (!target) return { skipped: "no temper candidate to apply" }
            const affixId = target.getAttribute("data-temper-affix-id")
            target.click()
            await new Promise(resolve => setTimeout(resolve, 500))
            if (!document.querySelector("[data-craft-tempering-current]")) return { skipped: "temper apply did not stick" }
            for (let i = 0; i < 40; i++) {
                const cards = [...document.querySelectorAll("[data-temper-gain-cards] [data-temper-affix-id]")]
                const index = cards.findIndex(el => el.getAttribute("data-temper-affix-id") === affixId)
                if (index === 0) {
                    const card = cards[0]
                    const collapsedHit = document.querySelector(`[data-temper-collapsed] [data-temper-affix-id="${affixId}"]`) !== null
                    return {
                        affixId,
                        first: true,
                        marked: card.getAttribute("data-temper-current") === "1",
                        gainEmpty: (card.getAttribute("data-temper-gain") ?? "") === "",
                        collapsedHit,
                    }
                }
                if (index > 0) return { affixId, first: false, index }
                await new Promise(resolve => setTimeout(resolve, 500))
            }
            return { affixId, missing: true }
        })
        console.log(`   temper pinning: ${JSON.stringify(pinning)}`)
        if (!pinning.skipped) {
            if (pinning.missing) throw new Error("已淬炼词缀未出现在候选卡中（应固定首位展示）")
            if (!pinning.first) throw new Error(`已淬炼词缀未固定首位（实际位置 ${pinning.index}）`)
            if (!pinning.marked) throw new Error("已淬炼词缀缺少 data-temper-current 标记")
            if (!pinning.gainEmpty) throw new Error("已淬炼词缀仍展示收益")
            if (pinning.collapsedHit) throw new Error("已淬炼词缀不应进入折叠区")
        }

        const file = await snapshot(ctx, "temper-gains")
        console.log(`   截图: ${file}`)
    })
}
