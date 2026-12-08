/**
 * 构筑页 worker 求值链路真实浏览器测试（ego-browser-test）。
 * 覆盖：
 * 1. 首屏（TS 降级）伤害结果立即可读；
 * 2. UI 交互改设置（失衡开关）后 worker 重算并刷新伤害读数——验证
 *    「设置变更 → 防抖 → worker 求值包 → 回包渲染」全链路无卡顿错误；
 * 3. 主控属性面板行渲染数值（worker 合并属性表）。
 * 运行: pnpm test:browser -- --filter page-eval-worker
 */
export default ({ test, expectNoConsoleErrors, snapshot }) => {
    const MAIN_CHAR = 1101
    const MODE_KEY = "char-build-view-mode"

    test("page-eval-worker 构筑页求值链路（首屏 / 交互重算 / 属性面板）", async ctx => {
        const { page } = ctx
        let backup = null

        const restore = async () => {
            if (!backup) return
            try {
                await page.evaluate(
                    ({ MODE_KEY, backup }) => {
                        if (backup.mode === null) localStorage.removeItem(MODE_KEY)
                        else localStorage.setItem(MODE_KEY, backup.mode)
                    },
                    { MODE_KEY, backup }
                )
            } catch (error) {
                console.log(`   (现场恢复失败: ${error?.message ?? error})`)
            }
        }

        try {
            // 备份并强制专业模式（目标卡 / 属性面板只在 pro 模式存在）
            await ctx.goto("/", { timeout: 60000 })
            backup = await page.evaluate(({ MODE_KEY }) => ({ mode: localStorage.getItem(MODE_KEY) }), { MODE_KEY })
            await page.evaluate(({ MODE_KEY }) => localStorage.setItem(MODE_KEY, JSON.stringify("pro")), { MODE_KEY })

            await ctx.goto(`/char/${MAIN_CHAR}`, { timeout: 60000 })
            // 首屏伤害结果（同步 TS 降级）：目标卡渲染且读数非空
            await page.waitForSelector('[data-agent="damage-result"]', { state: "visible", timeout: 30000 })
            await page.waitForFunction(
                () => {
                    const el = document.querySelector('[data-agent="damage-result"] .font-orbitron')
                    const text = el?.textContent?.trim() ?? ""
                    return text !== "" && text !== "—" && !/^0(?:\.0+)?$/.test(text)
                },
                undefined,
                { timeout: 30000 }
            )
            const before = await page.evaluate(
                () => document.querySelector('[data-agent="damage-result"] .font-orbitron')?.textContent?.trim() ?? ""
            )
            console.log(`   首屏伤害读数: ${before}`)

            // 主控属性面板：点击「角色」页签激活后，属性行应有数值（worker 合并属性表驱动）
            await page.waitForSelector('[data-tab="main:char"]', { state: "visible", timeout: 15000 })
            await page.click('[data-tab="main:char"]')
            await page.waitForSelector("[data-char-tab-panel='main-char']", { state: "visible", timeout: 15000 })
            const attrRowCount = await page.evaluate(() => {
                const panel = document.querySelector("[data-char-tab-panel='main-char']")
                return panel?.querySelectorAll(".font-orbitron").length ?? 0
            })
            if (attrRowCount < 3) throw new Error(`主控属性面板数值行过少（实际: ${attrRowCount}），worker 合并属性表可能未回包`)

            // 交互重算：先展开基本设置区（折叠态 lazy 不挂载内容），再点失衡开关，等待 worker 回包刷新读数
            await page.evaluate(() => {
                // 折叠状态跨会话持久化：只在内容未挂载时点击展开，避免把已开的区关掉
                const section = document.querySelector("[data-section='basic']")
                if (!section) return
                if (section.querySelector("input.toggle[type='checkbox']")) return
                const header = section.querySelector(".cursor-pointer")
                if (header instanceof HTMLElement) header.click()
            })
            await page.waitForFunction(
                () => Boolean(document.querySelector("[data-section='basic'] input.toggle[type='checkbox']")),
                undefined,
                { timeout: 8000 }
            )
            const toggled = await page.evaluate(() => {
                const input = document.querySelector("[data-section='basic'] input.toggle[type='checkbox']")
                if (!(input instanceof HTMLInputElement)) return false
                input.click()
                return true
            })
            if (!toggled) throw new Error("未找到失衡开关（基础设置区 checkbox）")

            const changed = await page
                .waitForFunction(
                    previous => {
                        const el = document.querySelector('[data-agent="damage-result"] .font-orbitron')
                        const text = el?.textContent?.trim() ?? ""
                        return text !== "" && text !== "—" && text !== previous
                    },
                    before,
                    { timeout: 8000 }
                )
                .then(() => true)
                .catch(() => false)
            const after = await page.evaluate(
                () => document.querySelector('[data-agent="damage-result"] .font-orbitron')?.textContent?.trim() ?? ""
            )
            console.log(`   失衡切换后伤害读数: ${after}`)
            if (!changed) throw new Error(`失衡开关切换后伤害读数未更新（仍为 ${before}）：worker 重算链路未生效`)

            // BUFF 区：仅在折叠时展开（原状态可能是开的），候选网格渲染后无求值控制台错误
            await page.waitForFunction(() => Boolean(document.querySelector("[data-section='buffs']")), undefined, { timeout: 8000 })
            await page.evaluate(() => {
                const section = document.querySelector("[data-section='buffs']")
                if (!section) return
                // collapse-open 标记在内容容器上；已开则不动，未开点头部展开
                const isOpen = Boolean(section.querySelector(".collapse-open, input:checked"))
                const hasContent = Boolean(section.querySelector("input[type='search']"))
                if (!isOpen && !hasContent) {
                    const header = section.querySelector(".cursor-pointer")
                    if (header instanceof HTMLElement) header.click()
                }
            })
            await page
                .waitForFunction(() => Boolean(document.querySelector("[data-section='buffs'] input[type='search']")), undefined, {
                    timeout: 8000,
                })
                .catch(() => {
                    throw new Error("BUFF 区展开后未渲染编辑器（搜索框缺席）")
                })
            const buffCellCount = await page.evaluate(
                () => document.querySelector("[data-section='buffs']")?.querySelectorAll(".transition-colors").length ?? 0
            )
            console.log(`   BUFF 区渲染元素数: ${buffCellCount}`)

            await expectNoConsoleErrors(ctx)
            const file = await snapshot(ctx, "page-eval-worker")
            console.log(`   截图: ${file}`)
        } finally {
            await restore()
        }
    })
}
