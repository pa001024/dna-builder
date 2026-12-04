/**
 * 技能页签 hover 预览回归：hover 未选中页签只切换下方字段展示（不落存档、不触发重算），
 * 点击才提交选中。
 * 场景：角色构筑专业模式 /char/1102（芙罗拉，三技能 风花飞旋/繁花舞会/群花邀约）。
 * 运行: pnpm test:browser -- --filter hover-preview
 */
export default ({ test }) => {
    test("hover 页签预览字段且不改选中，点击才提交", async ctx => {
        ctx.ignoreConsoleErrors.push(/无法映射的旧溯源条目/)
        await ctx.goto("/char/1102", { timeout: 60000 })

        // 强制专业模式（简洁模式无技能页签区），用后恢复原值。
        // 保存的哨兵值本身写入 storage（勿挂 window，reload 即丢）；重载走 goto
        // （evaluate 内 location.reload 会销毁执行上下文，ego 下 evaluate 永不返回）
        await ctx.page.evaluate(() => {
            localStorage.setItem("zz-ego-saved-view-mode", localStorage.getItem("char-build-view-mode") ?? "__none__")
            localStorage.setItem("char-build-view-mode", "pro")
        })
        await ctx.goto("/char/1102", { timeout: 60000 })
        // 左栏页签持久选中态不可控：显式切到角色页签再等待面板
        await ctx.page.waitForSelector("[data-tab='main:char']", { state: "visible", timeout: 60000 })
        await ctx.page.click("[data-tab='main:char']")
        await ctx.page.waitForSelector("[data-char-tab-panel='main-char'] [data-tour='skill-select']", { state: "visible", timeout: 15000 })

        /** 读取面板状态：页签选中态、技能字段区文本、滑条禁用态与存档 baseName */
        const state = async () =>
            ctx.page.evaluate(() => {
                const panel = document.querySelector("[data-char-tab-panel='main-char']")
                if (!panel) return { error: "主控角色面板未渲染" }
                const tabs = [...panel.querySelectorAll("[data-tour='skill-select'] button")].map(button => ({
                    name: button.textContent.trim(),
                    primary: button.classList.contains("btn-primary"),
                }))
                // SkillFields 根节点是面板内唯一的 .text-sm.mt-2 容器（取最后一个兜底）
                const fieldsRoot = [...panel.querySelectorAll(".text-sm.mt-2")].pop()
                const slider = [...panel.querySelectorAll("[data-tour='skill-select'] ~ div input[type='range']")].pop()
                return {
                    tabs,
                    fieldsText: fieldsRoot?.innerText ?? "",
                    sliderDisabled: Boolean(slider?.disabled),
                    baseName: JSON.parse(localStorage.getItem("build.1102") || "{}").baseName,
                }
            })

        const first = await state()
        if (first.error) throw new Error(first.error)
        if (first.tabs.length < 3) throw new Error(`技能页签不足 3 个: ${JSON.stringify(first.tabs)}`)
        const tabNames = first.tabs.map(tab => tab.name)

        // 先确保选中态确定：点击第一个页签（风花飞旋）
        if (!first.tabs[0].primary) {
            await ctx.page.evaluate(() => {
                document.querySelector("[data-char-tab-panel='main-char'] [data-tour='skill-select'] button")?.click()
            })
        }
        const base = await state()
        if (!base.tabs[0].primary) throw new Error("点击第一页签后未成为选中态")
        const committedFields = base.fieldsText
        const committedBaseName = base.baseName

        // hover 第三个页签（群花邀约）：字段应切换、选中态与存档不变
        await ctx.page.evaluate(() => {
            const buttons = document.querySelectorAll("[data-char-tab-panel='main-char'] [data-tour='skill-select'] button")
            buttons[2]?.dispatchEvent(new PointerEvent("pointerenter", { bubbles: true }))
        })
        const hovered = await state()
        if (hovered.tabs[2].primary) throw new Error("hover 第三个页签不应改变选中态")
        if (!hovered.tabs[0].primary) throw new Error("hover 后第一页签应保持选中态")
        if (hovered.baseName !== committedBaseName) throw new Error(`hover 不应写入 baseName: ${committedBaseName} → ${hovered.baseName}`)
        if (!hovered.fieldsText || hovered.fieldsText === committedFields) {
            throw new Error("hover 预览字段未切换")
        }
        if (!hovered.sliderDisabled) throw new Error("hover 预览期间等级滑条应为只读")
        console.log(`   hover ${tabNames[2]}: 字段已切换，滑条锁定，存档未动`)

        // 离开页签行：字段应回到选中技能
        await ctx.page.evaluate(() => {
            document
                .querySelector("[data-char-tab-panel='main-char'] [data-tour='skill-select']")
                ?.dispatchEvent(new PointerEvent("pointerleave", { bubbles: false }))
        })
        const reverted = await state()
        if (reverted.fieldsText !== committedFields) throw new Error("离开页签行后字段未回到选中技能")
        if (reverted.sliderDisabled) throw new Error("离开预览后滑条应恢复可编辑")

        // hover 后点击第三个页签：提交选中
        await ctx.page.evaluate(() => {
            const buttons = document.querySelectorAll("[data-char-tab-panel='main-char'] [data-tour='skill-select'] button")
            buttons[2]?.dispatchEvent(new PointerEvent("pointerenter", { bubbles: true }))
            buttons[2]?.click()
        })
        const clicked = await state()
        if (!clicked.tabs[2].primary) throw new Error("点击第三个页签后未成为选中态")
        console.log(`   点击 ${tabNames[2]}: 已提交选中`)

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
