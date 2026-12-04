/**
 * 构筑页升华词缀收益排行真实浏览器回归。
 * 覆盖：部位列展示词缀全部可用部位（纯静态，无实测槽位）、单列收益结算（正收益存在）、
 * 排序切换、勾选形态生效（全部勾选时技能等级 = 太古 + 终锻 = +8）、精锻锁定。
 * 运行: pnpm test:browser -- --filter affix-income-rank
 * 前置: ego lite 已安装并运行；dev server 已在 http://localhost:1420 启动。
 */
export default ({ test, snapshot }) => {
    test("构筑页升华词缀收益排行：部位全集 + 单列收益 + 勾选形态", async ctx => {
        ctx.ignoreConsoleErrors.push(/无法映射的旧溯源条目/)
        await ctx.goto("/char/1101", { timeout: 60000 })
        // 专业模式持久化后重载（简洁模式不渲染章节体系）；收益排行的持久化偏好清零，保证从默认态起步
        await ctx.page.evaluate(() => {
            localStorage.setItem("char-build-view-mode", "pro")
            for (const key of ["transcend-affix-income-side", "transcend-affix-income-form", "transcend-affix-income-sort-desc"]) {
                localStorage.removeItem(key)
            }
        })
        await ctx.goto("/char/1101", { timeout: 60000 })

        // 等待升华开关出现并确保已启用
        const hasToggle = await ctx.page.evaluate(async () => {
            for (let i = 0; i < 60; i++) {
                if (document.querySelector('[data-agent="toggle-transcend"]')) return true
                await new Promise(resolve => setTimeout(resolve, 500))
            }
            return false
        })
        if (!hasToggle) throw new Error("升华开关未出现（可能未安装数据包或页面未就绪）")
        await ctx.page.evaluate(() => {
            const toggle = document.querySelector('[data-agent="toggle-transcend"]')
            if (toggle && toggle.getAttribute("aria-pressed") !== "true") toggle.click()
        })

        // 展开词缀收益章节（默认折叠 + lazy，展开才挂载）
        await ctx.page.waitForFunction(() => document.querySelector('[data-section="transcendAffixIncome"]') !== null, undefined, {
            timeout: 15000,
        })
        await ctx.page.evaluate(() => {
            const section = document.querySelector('[data-section="transcendAffixIncome"]')
            section?.scrollIntoView({ block: "center" })
            const header = section?.querySelector("[aria-expanded]")
            if (header && header.getAttribute("aria-expanded") !== "true") header.click()
        })
        await ctx.page.waitForFunction(() => document.querySelector("[data-affix-income-rank]") !== null, undefined, { timeout: 10000 })

        // 等收益全部结算：有行、无脉冲占位、无加载提示（单次批量回填，预算 150s）
        // 单元格是两行结构（上行数值 / 下行收益），读取收益行必须取最后一个直接 div 子节点
        const settle = await ctx.page.evaluate(async () => {
            const incomeOf = row => {
                const cell = row.querySelector('[data-affix-income-cell="current"]')
                const divs = cell?.querySelectorAll(":scope > div") ?? []
                return divs.length ? divs[divs.length - 1].textContent.trim() : ""
            }
            const cellValue = row =>
                row.querySelector('[data-affix-income-cell="current"] [data-affix-income-value]')?.textContent.trim() ?? ""
            for (let i = 0; i < 300; i++) {
                const rows = [...document.querySelectorAll("[data-affix-income-row]")]
                const pending = document.querySelectorAll("[data-affix-income-rank] .animate-pulse").length
                const loading = document.querySelector("[data-affix-income-loading]") !== null
                if (rows.length > 0 && pending === 0 && !loading) {
                    return {
                        ok: true,
                        rows: rows.length,
                        empty: document.querySelector("[data-affix-income-empty]") !== null,
                        multiSlotRows: rows.filter(row => (row.querySelector("[data-affix-income-host]")?.textContent ?? "").includes("/"))
                            .length,
                        measuredMarks: rows.filter(row => row.querySelector("[data-affix-income-measured]") !== null).length,
                        valued: rows.filter(row => {
                            const text = cellValue(row)
                            return text !== "" && text !== "—"
                        }).length,
                        positive: rows.filter(row => incomeOf(row).startsWith("+")).length,
                    }
                }
                await new Promise(resolve => setTimeout(resolve, 500))
            }
            return { ok: false }
        })
        console.log(`   settle: ${JSON.stringify(settle)}`)
        if (!settle.ok) throw new Error("词缀收益未在 150s 内结算完毕")
        if (settle.empty) throw new Error("收益排行为空（数据未就绪或行集合为空）")
        if (settle.rows < 30) throw new Error(`词缀行数过少：${settle.rows}（随机 ∪ 淬炼并集应远多于此）`)
        if (settle.multiSlotRows === 0) throw new Error("没有任何词缀显示多个部位（部位全集显示回归）")
        if (settle.measuredMarks > 0) throw new Error("出现实测槽位标记（收益应为纯 BUFF 载荷口径，不应有槽位测量）")
        if (settle.positive === 0) throw new Error("单列无任何正收益（收益计算疑似全零回归）")
        if (settle.valued === 0) throw new Error("单列无任何数值文本（词缀数值行回归）")
        console.log(`   正收益行: ${settle.positive}/${settle.rows}；多部位行 ${settle.multiSlotRows}/${settle.rows}`)

        // 技能等级词缀（1038/1039/1040）：默认全部勾选 → 太古 + 终锻叠加 = +8
        const skillLevelRows = await ctx.page.evaluate(() => {
            const readOf = id => {
                const row = document.querySelector(`[data-affix-income-row="${id}"]`)
                if (!row) return { id, missing: true }
                const cell = row.querySelector('[data-affix-income-cell="current"]')
                const divs = cell?.querySelectorAll(":scope > div") ?? []
                return {
                    id,
                    value: cell?.querySelector("[data-affix-income-value]")?.textContent.trim() ?? "",
                    income: divs.length ? divs[divs.length - 1].textContent.trim() : "",
                }
            }
            return [1038, 1039, 1040].map(readOf)
        })
        console.log(`   技能等级行: ${JSON.stringify(skillLevelRows)}`)
        for (const row of skillLevelRows) {
            if (row.missing) throw new Error(`技能等级词缀行缺失：${row.id}`)
            if (row.value !== "+8") throw new Error(`技能等级词缀全部勾选应显示 +8：${row.id} = ${row.value}`)
            if (!row.income || row.income === "—") throw new Error(`技能等级词缀无收益：${row.id}`)
        }
        // 默认目标是 E 技能（月猎）：战技技能等级 +8 必须带来正收益
        const eSkillRow = skillLevelRows.find(row => row.id === 1038)
        if (!eSkillRow.income.startsWith("+")) throw new Error(`战技技能等级收益应为正：${eSkillRow.income}`)

        // 构筑位 tab：默认主控激活；协战未启用时禁用
        const sideTabs = await ctx.page.evaluate(() => {
            const tabs = [...document.querySelectorAll("[data-affix-income-side]")]
            return {
                count: tabs.length,
                mainActive:
                    document.querySelector('[data-affix-income-side="main"]')?.getAttribute("data-affix-income-side-active") === "1",
                assist1Disabled: document.querySelector('[data-affix-income-side="assist1"]')?.disabled ?? true,
            }
        })
        console.log(`   side tabs: ${JSON.stringify(sideTabs)}`)
        if (sideTabs.count !== 3) throw new Error(`构筑位 tab 数异常：${sideTabs.count}`)
        if (!sideTabs.mainActive) throw new Error("默认主控 tab 未激活")

        // 槽位筛选：点某个部位片后行数收窄且每行部位列都含该片；筛选纯展示不重算（无加载态）
        const filterResult = await ctx.page.evaluate(async () => {
            const chips = [...document.querySelectorAll("[data-affix-income-slot-filter]")].filter(
                el => el.getAttribute("data-affix-income-slot-filter") !== "0"
            )
            if (!chips.length) return { skipped: "no slot chips" }
            const before = document.querySelectorAll("[data-affix-income-row]").length
            // 选第一个能收窄行数的部位（多部位词缀居多，单点任一部位都应收窄）
            let picked = null
            for (const chip of chips) {
                chip.click()
                await new Promise(resolve => setTimeout(resolve, 250))
                const rows = [...document.querySelectorAll("[data-affix-income-row]")]
                if (rows.length > 0 && rows.length < before) {
                    const slotType = chip.getAttribute("data-affix-income-slot-filter")
                    const names = rows.map(row => row.querySelector("[data-affix-income-host]")?.textContent ?? "")
                    picked = {
                        slotType,
                        slotName: chip.textContent.trim(),
                        before,
                        after: rows.length,
                        allInclude: names.every(text => text.includes(chip.textContent.trim())),
                        loadingShown: document.querySelector("[data-affix-income-loading]") !== null,
                    }
                    break
                }
            }
            return picked ?? { error: `no chip narrowed rows (before=${before})` }
        })
        console.log(`   slot filter: ${JSON.stringify(filterResult)}`)
        if (filterResult.error) throw new Error(`槽位筛选未收窄行：${filterResult.error}`)
        if (!filterResult.skipped) {
            if (!filterResult.allInclude) throw new Error("筛选后有行的部位列不含所选部位")
            if (filterResult.loadingShown) throw new Error("槽位筛选触发了重新求值（应为纯展示过滤）")
            // 还原全部
            await ctx.page.evaluate(() => document.querySelector('[data-affix-income-slot-filter="0"]')?.click())
            await new Promise(resolve => setTimeout(resolve, 250))
        }

        // 协战 tab（启用时）：切侧重算并重新结算；未启用则跳过
        const assistCheck = await ctx.page.evaluate(async () => {
            const tab = document.querySelector('[data-affix-income-side="assist1"]')
            if (!tab || tab.disabled) return { skipped: true }
            tab.click()
            for (let i = 0; i < 300; i++) {
                await new Promise(resolve => setTimeout(resolve, 500))
                const rows = document.querySelectorAll("[data-affix-income-row]").length
                const pending = document.querySelectorAll("[data-affix-income-rank] .animate-pulse").length
                const loading = document.querySelector("[data-affix-income-loading]") !== null
                if (rows > 0 && pending === 0 && !loading) {
                    const positive = [...document.querySelectorAll("[data-affix-income-row]")].filter(row => {
                        const cell = row.querySelector('[data-affix-income-cell="current"]')
                        const divs = cell?.querySelectorAll(":scope > div") ?? []
                        return divs.length ? divs[divs.length - 1].textContent.trim().startsWith("+") : false
                    }).length
                    // 切回主控
                    document.querySelector('[data-affix-income-side="main"]')?.click()
                    return { rows, positive }
                }
            }
            return { error: "assist1 settle timeout" }
        })
        console.log(`   assist1 side: ${JSON.stringify(assistCheck)}`)
        if (assistCheck.error) throw new Error(`协战一侧结算失败：${assistCheck.error}`)

        // 排序：唯一收益列默认降序；点击后切换升序且数值非递减
        const sortDefault = await ctx.page.evaluate(
            () => document.querySelector('[data-affix-income-sort="current"]')?.classList.contains("text-primary") ?? false
        )
        if (!sortDefault) throw new Error("收益列头未高亮")
        await ctx.page.evaluate(() => document.querySelector('[data-affix-income-sort="current"]')?.click())
        await new Promise(resolve => setTimeout(resolve, 300))
        const sortCheck = await ctx.page.evaluate(() => {
            const values = [...document.querySelectorAll("[data-affix-income-row]")]
                .map(row => {
                    const cell = row.querySelector('[data-affix-income-cell="current"]')
                    const divs = cell?.querySelectorAll(":scope > div") ?? []
                    return divs.length ? divs[divs.length - 1].textContent.trim() : ""
                })
                .filter(text => text.endsWith("%"))
                .map(text => Number.parseFloat(text.replace("+", "").replace("%", "")))
            let monotonic = true
            for (let i = 1; i < values.length; i++) {
                if (values[i] < values[i - 1] - 1e-9) {
                    monotonic = false
                    break
                }
            }
            return { count: values.length, monotonic, head: values.slice(0, 3) }
        })
        console.log(`   sort ascending: ${JSON.stringify(sortCheck)}`)
        if (sortCheck.count > 2 && !sortCheck.monotonic) throw new Error("升序排序结果非单调")

        // 精锻锁定：默认太古 + 终锻勾选 → 精锻锁定；关掉太古与终锻后可关精锻，技能等级回落到基础形态
        const lockInitial = await ctx.page.evaluate(() => {
            const input = document.querySelector('[data-affix-income-form-toggle="masterwork"]')
            return { disabled: input?.disabled ?? false, locked: input?.getAttribute("data-affix-income-form-locked") === "1" }
        })
        if (!lockInitial.disabled || !lockInitial.locked) throw new Error(`精锻默认应锁定禁用：${JSON.stringify(lockInitial)}`)
        await ctx.page.evaluate(() => {
            document.querySelector('[data-affix-income-form-toggle="ancient"]')?.click()
            document.querySelector('[data-affix-income-form-toggle="finalMasterwork"]')?.click()
        })
        await new Promise(resolve => setTimeout(resolve, 300))
        const lockReleased = await ctx.page.evaluate(() => {
            const input = document.querySelector('[data-affix-income-form-toggle="masterwork"]')
            return { disabled: input?.disabled ?? true }
        })
        if (lockReleased.disabled) throw new Error("关闭太古与终锻后精锻仍被锁定")
        await ctx.page.evaluate(() => document.querySelector('[data-affix-income-form-toggle="masterwork"]')?.click())
        await new Promise(resolve => setTimeout(resolve, 500))
        const baseFormValue = await ctx.page.evaluate(
            () => document.querySelector('[data-affix-income-row="1038"] [data-affix-income-value]')?.textContent.trim() ?? ""
        )
        console.log(`   基础形态 1038: ${baseFormValue}`)
        if (baseFormValue !== "+5") throw new Error(`取消全部勾选后技能等级应为 +5：${baseFormValue}`)
        // 还原默认全部勾选
        await ctx.page.evaluate(() => {
            for (const key of ["ancient", "finalMasterwork", "masterwork"]) {
                const input = document.querySelector(`[data-affix-income-form-toggle="${key}"]`)
                if (input && !input.checked) input.click()
            }
        })
        await new Promise(resolve => setTimeout(resolve, 500))
        const restoredValue = await ctx.page.evaluate(
            () => document.querySelector('[data-affix-income-row="1038"] [data-affix-income-value]')?.textContent.trim() ?? ""
        )
        if (restoredValue !== "+8") throw new Error(`还原全部勾选后技能等级应为 +8：${restoredValue}`)
        console.log("   勾选形态与精锻锁定行为符合规则")

        const file = await snapshot(ctx, "affix-income-rank")
        console.log(`   截图: ${file}`)
    })
}
