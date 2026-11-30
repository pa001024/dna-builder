/**
 * 大数字格式设置的真实浏览器验证（ego-browser-test）。
 * 运行: pnpm test:browser -- --filter 大数字
 *
 * 覆盖三条链路：
 * 1. 设置页能渲染「大数字格式」区块，下拉六个选项齐全；
 * 2. 直接写 localStorage 键后，useLocalStorage 的另一实例（number-format.ts 的共享 ref）同页同步 ——
 *    这是整个 reactivity 设计的基石假设；
 * 3. 切换选项后设置页实时预览按新风格刷新（万进兆与组合单位万亿在万亿级样例下可区分）。
 */
export default ({ test, expectVisible, expectNoConsoleErrors, snapshot }) => {
    const ORIGINAL_KEY = "setting_number_format"

    test("大数字格式: 同页双实例 localStorage 同步", async ({ page }) => {
        // 经 number-format.ts 的共享 ref 读取，模拟另一个 useLocalStorage 实例的写入路径
        const result = await page.evaluate(async key => {
            const nf = await import("/src/utils/number-format.ts")
            const original = window.localStorage.getItem(key)
            // 不经过产品 store，模拟「另一个 useLocalStorage 实例」的写入路径
            window.localStorage.setItem(key, "kmb")
            window.dispatchEvent(new StorageEvent("storage", { key, newValue: "kmb", storageArea: window.localStorage }))
            await new Promise(resolve => setTimeout(resolve, 50))
            const afterWrite = nf.resolveNumberFormatStyle()
            // 恢复
            if (original === null) window.localStorage.removeItem(key)
            else window.localStorage.setItem(key, original)
            window.dispatchEvent(new StorageEvent("storage", { key, newValue: original, storageArea: window.localStorage }))
            await new Promise(resolve => setTimeout(resolve, 50))
            return { afterWrite, afterRestore: nf.resolveNumberFormatStyle() }
        }, ORIGINAL_KEY)
        if (result.afterWrite !== "kmb") throw new Error(`写入 kmb 后共享 ref 未同步（实际: ${result.afterWrite}）`)
    })

    test("大数字格式: 设置页区块与实时预览", async ctx => {
        // 自动化下页面不可见，queryLocalFonts 会抛 SecurityError（与数字格式无关的环境噪音）
        ctx.ignoreConsoleErrors.push(/获取系统字体列表失败/)
        await ctx.goto("/setting?section=appearance")
        await ctx.page.waitForSelector("text=大数字格式", { state: "visible", timeout: 20000 })
        // 清理上一次运行可能残留的风格值，回到 auto
        await ctx.page.evaluate(key => {
            window.localStorage.removeItem(key)
            window.dispatchEvent(new StorageEvent("storage", { key, newValue: null, storageArea: window.localStorage }))
        }, ORIGINAL_KEY)
        await ctx.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        const tipAuto = await readTip(ctx)
        if (!tipAuto.includes("12345.679E") && !tipAuto.includes("1234.568B")) {
            throw new Error(`auto 预览异常（实际: ${JSON.stringify(tipAuto)}）`)
        }
    })

    test("大数字格式: 切换为千分位后预览刷新", async ctx => {
        await selectStyle(ctx, "commas")
        await ctx.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        const tip = await readTip(ctx)
        if (!tip.includes("1,234,567,890,123")) throw new Error(`commas 预览异常（实际: ${JSON.stringify(tip)}）`)
        await expectNoConsoleErrors(ctx)
    })

    test("大数字格式: 切换为万/亿后预览刷新并截图", async ctx => {
        await selectStyle(ctx, "wan")
        await ctx.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        const tip = await readTip(ctx)
        if (!/1\.235(万亿|萬億)/.test(tip)) throw new Error(`wan 预览异常（实际: ${JSON.stringify(tip)}）`)
        await snapshot(ctx, "setting-number-format")
    })

    test("大数字格式: 切换为万进单字后预览刷新", async ctx => {
        await selectStyle(ctx, "myriad")
        await ctx.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        const tip = await readTip(ctx)
        if (!tip.includes("1.235兆")) throw new Error(`myriad 预览异常（实际: ${JSON.stringify(tip)}）`)
    })

    test("大数字格式: 切换为科学计数法后预览刷新", async ctx => {
        await selectStyle(ctx, "science")
        await ctx.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        const tip = await readTip(ctx)
        if (!tip.includes("1.235×10¹²")) throw new Error(`science 预览异常（实际: ${JSON.stringify(tip)}）`)
    })

    test("大数字格式: 切换为 K/M/B 后预览刷新", async ctx => {
        await selectStyle(ctx, "kmb")
        await ctx.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        const tip = await readTip(ctx)
        if (!tip.includes("1.235T")) throw new Error(`kmb 预览异常（实际: ${JSON.stringify(tip)}）`)
    })

    test("大数字格式: 还原为 auto（不留脏数据）", async ctx => {
        await ctx.page.evaluate(key => {
            window.localStorage.removeItem(key)
            window.dispatchEvent(new StorageEvent("storage", { key, newValue: null, storageArea: window.localStorage }))
        }, ORIGINAL_KEY)
        await ctx.page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
        const tip = await readTip(ctx)
        if (!tip.includes("12345.679E") && !tip.includes("1234.568B")) {
            throw new Error(`还原 auto 后预览异常（实际: ${JSON.stringify(tip)}）`)
        }
    })

    /** 读取「大数字格式」行的提示文本（含实时预览） */
    async function readTip(ctx) {
        return ctx.page.evaluate(() => {
            const rows = [...document.querySelectorAll(".label-text")]
            const row = rows.find(
                node =>
                    node.textContent?.includes("大数字格式") ||
                    node.textContent?.includes("大數字格式") ||
                    node.textContent?.includes("Large number")
            )
            return row?.querySelector(".text-xs")?.textContent?.trim() ?? ""
        })
    }

    /**
     * 打开设置页「大数字格式」下拉并选中目标风格。
     * reka-ui Select 打开后所有 option 都在 DOM 里，但排在前面的可能滚出可视区点不中，
     * 这里直接在 DOM 里按文本定位后用真实鼠标点击中心坐标。
     * @param ctx 测试上下文
     * @param style 目标风格值（auto/kmb/wan/myriad/science/commas）
     */
    async function selectStyle(ctx, style) {
        const { page } = ctx
        const triggerSelector = await page.evaluate(() => {
            const rows = [...document.querySelectorAll(".label-text")]
            const row = rows.find(
                node =>
                    node.textContent?.includes("大数字格式") ||
                    node.textContent?.includes("大數字格式") ||
                    node.textContent?.includes("Large number")
            )
            const container = row?.closest("div.flex.items-center.justify-between")
            const trigger = container?.querySelector("button[role='combobox'], [role='combobox']")
            if (!trigger) return null
            trigger.setAttribute("data-ego-nf-select", "1")
            return "[data-ego-nf-select]"
        })
        if (!triggerSelector) throw new Error("未找到「大数字格式」下拉触发器")
        await page.click(triggerSelector)
        // 等选项出现；选项按 value 无稳定标识，用文本匹配
        const texts = {
            auto: ["跟随语言", "跟隨語言", "Follow language"],
            kmb: ["K/M/B"],
            wan: ["万/亿/万亿", "萬/億/萬億"],
            myriad: ["万/亿/兆/京/垓", "萬/億/兆/京/垓"],
            science: ["科学计数法", "科學計數法", "Scientific notation"],
            commas: ["千分位", "Thousands separator"],
        }[style]
        const point = await page.evaluate(candidates => {
            const items = [...document.querySelectorAll("[data-slot='select-item'], [role='option']")]
            const hit = items.find(node => {
                const text = node.textContent?.trim() ?? ""
                if (!candidates.some(candidate => text.includes(candidate))) return false
                const rect = node.getBoundingClientRect()
                return rect.top > 0 && rect.bottom < window.innerHeight && rect.width > 0
            })
            if (!hit) return null
            const rect = hit.getBoundingClientRect()
            return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 }
        }, texts)
        if (!point) {
            // 打开状态下直接关回，避免影响后续用例
            await page.keyboard.press("Escape").catch(() => {})
            throw new Error(`未在可视区找到下拉项: ${texts.join("/")}`)
        }
        await page.mouse.click(point.x, point.y)
    }
}
