/**
 * 简洁模式协战构筑弹窗双路径真实浏览器测试。
 * 覆盖：本地 assistN 优先（不发网络请求 / 激活变体 / 近战与远程分组）、
 * 空 loadout 回退在线构筑 id（发请求 + 错误态）、两条路径都没有时不可点击。
 * 通过 localStorage 种子 + 备份恢复隔离用户数据，跑完后现场复原。
 * 运行: pnpm test:browser -- --filter assist-build-dialog
 */
export default ({ test, expectNoConsoleErrors, snapshot }) => {
    const MAIN_CHAR = 1101
    const ASSIST_CHAR = 4101
    const MELEE_WEAPON = 10101 // 辉珀刃 [近战]
    const RANGED_WEAPON = 20102 // 剥离 [远程]
    const NORMAL_MOD = 11001 // 炽灼（普通槽）
    const AURA_MOD = 31524 // 警惕（中枢）
    const MAIN_KEY = `build.${MAIN_CHAR}`
    const MODE_KEY = "char-build-view-mode"
    const FAKE_BUILD_ID = "e2e-not-exist-build"

    const emptySlots = length => Array.from({ length }, () => null)

    test("协战构筑弹窗: 本地优先 / 在线备用双路径", async ctx => {
        const { page } = ctx
        let backup = null

        // 用户其它存档里的过期 BUFF 引用在页面加载时报警，与本测试无关（同 char-build-zindex 的旧溯源噪音）
        ctx.ignoreConsoleErrors.push(/未在静态表中找到/)

        const restore = async () => {
            if (!backup) return
            try {
                await page.evaluate(
                    ({ MAIN_KEY, MODE_KEY, backup }) => {
                        if (backup.main === null) localStorage.removeItem(MAIN_KEY)
                        else localStorage.setItem(MAIN_KEY, backup.main)
                        if (backup.mode === null) localStorage.removeItem(MODE_KEY)
                        else localStorage.setItem(MODE_KEY, backup.mode)
                        localStorage.removeItem("__teamBuildProbeHits")
                    },
                    { MAIN_KEY, MODE_KEY, backup }
                )
                await ctx.goto(`/char/${MAIN_CHAR}`, { timeout: 60000 })
                await page.waitForSelector(".sc-name", { state: "visible", timeout: 30000 }).catch(() => {})
            } catch (error) {
                console.log(`   (现场恢复失败，需人工检查 localStorage: ${error?.message ?? error})`)
            }
        }

        const seedMain = async patch => {
            await page.evaluate(
                ({ MAIN_KEY, patch }) => {
                    const raw = localStorage.getItem(MAIN_KEY)
                    const main = raw ? JSON.parse(raw) : {}
                    Object.assign(main, patch)
                    localStorage.setItem(MAIN_KEY, JSON.stringify(main))
                },
                { MAIN_KEY, patch }
            )
        }

        const reloadChar = async () => {
            await ctx.goto(`/char/${MAIN_CHAR}`, { timeout: 60000 })
            const ready = await page
                .waitForSelector(".sc-name", { state: "visible", timeout: 30000 })
                .then(() => true)
                .catch(() => false)
            if (!ready) throw new Error("简洁模式未渲染（数据包未就绪？）")
            await page.waitForSelector(".sc-team-slot", { state: "visible", timeout: 15000 })
        }

        const openFirstMemberChar = async () => {
            await page.click(".sc-team-slot:first-child .sc-team-avatar")
            await page.waitForSelector(".tb-root .tb-panel", { state: "visible", timeout: 15000 })
        }

        const closeDialog = async () => {
            await page.click(".tb-close")
            await page.waitForFunction(() => !document.querySelector(".tb-root"), undefined, { timeout: 15000 })
        }

        /**
         * 挂 fetch 探针：统计带指定构筑 id 的 GraphQL 请求次数。
         * 必须走 CDP addScriptToEvaluateOnNewDocument：page.evaluate 不一定跑在主世界，
         * 在那里补 window.fetch 拦不到应用自身发起的请求；document-start 脚本则在主世界
         * 且早于应用模块，之后每次导航自动重装，无需重复挂载。
         * 注意：本项目 GraphQL 查询走 GET（变量编码在 URL 里），不能靠 init.body 过滤。
         */
        const installFetchProbe = async () => {
            await page.cdp("Page.addScriptToEvaluateOnNewDocument", {
                source: `(() => {
                    try {
                        if (window.__teamBuildFetchPatched) return
                        window.__teamBuildFetchPatched = true
                        const rawFetch = window.fetch.bind(window)
                        window.fetch = async (input, init) => {
                            try {
                                const url = typeof input === "string" ? input : input?.url ?? ""
                                const body = typeof init?.body === "string" ? init.body : ""
                                if (url.includes("graphql") && (url.includes(${JSON.stringify(FAKE_BUILD_ID)}) || body.includes(${JSON.stringify(FAKE_BUILD_ID)}))) {
                                    localStorage.setItem("__teamBuildProbeHits", String(Number(localStorage.getItem("__teamBuildProbeHits") ?? 0) + 1))
                                }
                            } catch {}
                            return rawFetch(input, init)
                        }
                    } catch {}
                })()`,
            })
        }

        /** 读取探针命中次数（跨导航累计） */
        const probeHits = async () => Number((await page.evaluate(() => localStorage.getItem("__teamBuildProbeHits") ?? "0")) || 0)

        try {
            // 首次进入：备份现场 + 强制简洁模式 + 确保数据包就绪
            await ctx.goto(`/char/${MAIN_CHAR}`, { timeout: 60000 })
            backup = await page.evaluate(
                ({ MAIN_KEY, MODE_KEY }) => ({ main: localStorage.getItem(MAIN_KEY), mode: localStorage.getItem(MODE_KEY) }),
                { MAIN_KEY, MODE_KEY }
            )
            const dataReady = await page
                .evaluate(
                    `(async () => { const pack = await import("/src/utils/data-pack/data-pack.ts"); return await pack.downloadDataPack() })()`
                )
                .then(() => true)
                .catch(() => false)
            if (!dataReady) console.log("   (数据包安装调用失败，依赖已有数据继续)")
            // vueuse useLocalStorage 对字符串默认值用纯文本序列化（无引号），写错格式会被当成非法值
            await page.evaluate(
                ({ MODE_KEY }) => {
                    localStorage.setItem(MODE_KEY, "simple")
                    localStorage.setItem("__teamBuildProbeHits", "0")
                },
                { MODE_KEY }
            )
            // document-start 探针挂一次即可：之后的每次导航都会在应用代码前自动重装
            await installFetchProbe()

            // 场景 A：本地 assist1 有内容（激活变体 B + 远程武器）+ 已关联在线构筑 → 必须走本地，不发在线请求
            await seedMain({
                team1: ASSIST_CHAR,
                team1Weapon: RANGED_WEAPON,
                team1Build: FAKE_BUILD_ID,
                team1BuildVariant: "C",
                assist1: {
                    charLevel: 61,
                    baseName: "涡旋电场",
                    targetFunction: "1",
                    // 远程魔之楔只装在变体 B（modVariants[0]）：若错误降级回配置 A，远程组必为空
                    modVariantIndex: 1,
                    modVariants: [
                        {
                            中枢: AURA_MOD,
                            角色: [[NORMAL_MOD, 3], ...emptySlots(7)],
                            远程: [[NORMAL_MOD, 4], ...emptySlots(7)],
                        },
                    ],
                },
            })
            await reloadChar()

            await openFirstMemberChar()
            await snapshot(ctx, "assist-build-dialog-local")
            const localView = await page.evaluate(() => {
                const root = document.querySelector(".tb-root")
                const groups = [...document.querySelectorAll(".tb-group")].map(group => group.dataset.group)
                const mods = [...document.querySelectorAll('.tb-group[data-group="ranged"] .tb-mod:not(.is-empty) .tb-mod-name')].map(el =>
                    el.textContent.trim()
                )
                const aura = document.querySelector('.tb-group[data-group="char"] .tb-mod-tag')
                return {
                    title: root?.querySelector(".tb-title")?.textContent.trim() ?? "",
                    variant: root?.querySelector(".tb-variant")?.textContent.trim() ?? "",
                    groups,
                    mods,
                    hasAura: Boolean(aura),
                    error: Boolean(root?.querySelector(".tb-note.is-error")),
                }
            })
            if (!/本地/.test(localView.title)) throw new Error(`本地路径标题错误: ${localView.title}`)
            if (!localView.variant.startsWith("B")) throw new Error(`本地路径应展示激活变体 B，实际: ${localView.variant}`)
            if (localView.variant.includes("无配置")) throw new Error(`归一化后的激活变体不应降级: ${localView.variant}`)
            if (localView.groups.includes("melee")) throw new Error("远程武器不应渲染近战分组")
            if (!localView.groups.includes("ranged")) throw new Error("远程武器应渲染远程分组")
            if (!localView.mods.length) throw new Error("远程分组未渲染已装配魔之楔")
            if (!localView.hasAura) throw new Error("角色分组未渲染变体 B 的中枢魔之楔")
            if (localView.error) throw new Error("本地路径不应出现错误态")
            if ((await probeHits()) !== 0) throw new Error(`本地路径不应发起在线构筑请求，实际 ${await probeHits()} 次`)
            console.log("   场景 A 通过：本地优先 + 激活变体 B + 远程分组 + 无网络请求")
            await closeDialog()
            await expectNoConsoleErrors(ctx)

            // 场景 B：清空本地 loadout（只留默认启用位），保留在线关联 → 回退在线路径（发请求）
            // 在线请求按预期失败时弹窗自身会 console.error，属于本场景的预期噪音
            ctx.ignoreConsoleErrors.push(/加载协战构筑失败/)
            await seedMain({ assist1: {} })
            await reloadChar()
            await openFirstMemberChar()
            await page
                .waitForFunction(
                    () =>
                        Boolean(document.querySelector(".tb-root .tb-note.is-error")) ||
                        Boolean(document.querySelector(".tb-root .tb-group")),
                    undefined,
                    { timeout: 30000 }
                )
                .catch(() => {})
            await snapshot(ctx, "assist-build-dialog-online-fallback")
            const onlineView = await page.evaluate(() => ({
                error: document.querySelector(".tb-root .tb-note.is-error")?.textContent.trim() ?? "",
                groups: [...document.querySelectorAll(".tb-group")].length,
                variantText: document.querySelector(".tb-variant")?.textContent.trim() ?? "",
            }))
            if ((await probeHits()) < 1) throw new Error("空 loadout 应回退在线构筑并发起请求")
            if (!onlineView.error && !onlineView.groups) throw new Error("在线路径既未渲染构筑也未出现错误态")
            if (onlineView.error) console.log(`   场景 B 通过：回退在线路径（按预期请求失败: ${onlineView.error.slice(0, 40)}…）`)
            else console.log(`   场景 B 通过：回退在线路径（构筑拉取成功，渲染 ${onlineView.groups} 个分组）`)
            await closeDialog()
            await expectNoConsoleErrors(ctx)

            // 场景 C：未关联在线构筑且本地为空 → 协战区不可点击（无 role=button），点击不弹窗
            await seedMain({ team1Build: "-", assist1: {} })
            await reloadChar()
            const clickable = await page.evaluate(
                () => document.querySelector(".sc-team-slot:first-child .sc-team-avatar")?.getAttribute("role") ?? ""
            )
            if (clickable === "button") throw new Error("两条路径都没有时不应可点击")
            await page.click(".sc-team-slot:first-child .sc-team-avatar").catch(() => {})
            await page.waitForTimeout(600)
            const opened = await page.evaluate(() => Boolean(document.querySelector(".tb-root")))
            if (opened) throw new Error("两条路径都没有时不应弹出构筑弹窗")
            console.log("   场景 C 通过：无来源时协战区不可点击")
            await expectNoConsoleErrors(ctx)

            // 场景 D：近战武器本地 loadout → 渲染近战分组
            await seedMain({
                team1Weapon: MELEE_WEAPON,
                assist1: { charLevel: 45, baseName: "快速出击", meleeMods: [[NORMAL_MOD, 2], ...emptySlots(7)] },
            })
            await reloadChar()
            await openFirstMemberChar()
            const meleeView = await page.evaluate(() => ({
                groups: [...document.querySelectorAll(".tb-group")].map(group => group.dataset.group),
                mods: [...document.querySelectorAll('.tb-group[data-group="melee"] .tb-mod:not(.is-empty) .tb-mod-name')].map(el =>
                    el.textContent.trim()
                ),
                variant: document.querySelector(".tb-variant")?.textContent.trim() ?? "",
            }))
            if (!meleeView.groups.includes("melee")) throw new Error("近战武器应渲染近战分组")
            if (meleeView.groups.includes("ranged")) throw new Error("近战武器不应渲染远程分组")
            if (!meleeView.mods.length) throw new Error("近战分组未渲染已装配魔之楔")
            if (!meleeView.variant.startsWith("A")) throw new Error(`无变体时应展示配置 A，实际: ${meleeView.variant}`)
            console.log("   场景 D 通过：近战武器本地分组")
            await closeDialog()
            await expectNoConsoleErrors(ctx)
        } finally {
            await restore()
        }
    })
}
