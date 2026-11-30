<script setup lang="ts">
import { getCurrentWindow } from "@tauri-apps/api/window"
import { provideClient } from "@urql/vue"
import { useTranslation } from "i18next-vue"
import { computed, onBeforeUnmount, onMounted, watch, watchEffect } from "vue"
import { useRoute, useRouter } from "vue-router"
import { dataPackBootstrapLoading, isDataAvailable } from "@/utils/data-pack/data-pack-bridge"
import { DESKTOP_CLONE_WINDOW_LABEL } from "./api/desktop-clone"
import { claimDailyLaunchExperienceMutation, claimDailyOnlineExperienceMutation, gqClient } from "./api/graphql"
import { useAfkWidget } from "./composables/useAfkWidget"
import { useForgeIconSync } from "./composables/useForgeIconSync"
import { restoreScreenBar, startScreenBarWatchdog } from "./composables/useScreenBar"
import { restoreSkillCdOverlay } from "./composables/useSkillCdOverlay"
import { env } from "./env"
import { useAfkLedgerStore } from "./store/afkLedger"
import { useAfkSupportStore } from "./store/afkSupport"
import { useForgeAlarm } from "./store/forgeAlarm"
import { useLanSyncStore } from "./store/lanSync"
import { useMihanNotify } from "./store/mihan"
import { useScriptRuntimeStore } from "./store/scriptRuntime"
import { probeMemCleanSupport, useSettingStore } from "./store/setting"
import { useUIStore } from "./store/ui"
import { useUserStore } from "./store/user"
import { installAdminUploadHook, uninstallAdminUploadHook } from "./utils/admin-data-sync"
import { buildCustomThemeCss, CUSTOM_THEME_ID, captureCurrentThemeVars } from "./utils/customTheme"
import { setupDeepLink } from "./utils/deep-link"
import { SCREEN_BAR_WINDOW_LABEL } from "./utils/screen-bar"
import { postVisitorCount } from "./vercount"

const { t } = useTranslation()

const setting = useSettingStore()
const ui = useUIStore()
/** 桌面分身克隆窗口：只做外壳与状态界面，远程桌面由原生子窗口绘制。 */
const isDesktopCloneWindow = env.isApp && getCurrentWindow().label === DESKTOP_CLONE_WINDOW_LABEL
/**
 * 密函轮询与铸造提醒只在主窗口/浮窗实例化。
 * 克隆窗口实例化它们会重复整点轮询、发系统通知，甚至按共享 localStorage 提前清空主窗口的提醒。
 */
const mihanNotify = isDesktopCloneWindow ? null : useMihanNotify()
const forgeAlarm = isDesktopCloneWindow ? null : useForgeAlarm()
const lanSync = useLanSyncStore()
const afkSupport = useAfkSupportStore()
const afkLedger = useAfkLedgerStore()
/** 狩月动画小窗的双向同步：启动时即按开关对齐窗口，不必等进一次 /afk 页 */
const { syncWindowWithSetting: syncAfkWidgetWindow } = useAfkWidget()
const scriptRuntime = useScriptRuntimeStore()
const route = useRoute()
const vueRouter = useRouter()
/** 外层 transition 的 key：带 meta.transitionKey 的页面（如升华大区的 layout）在子路由间切换时复用同一容器，不播整页动画 */
const transitionKey = computed(() => {
    const key = route.meta.transitionKey

    return typeof key === "string" ? key : route.path
})
const user = useUserStore()
/** 深链监听的取消函数（桌面端 `dobapp://` 协议，见 `utils/deep-link.ts`） */
let deepLinkUnlisten: (() => void) | null = null
const ONLINE_EXPERIENCE_TICK_MS = 60 * 1000
const ONLINE_EXPERIENCE_RETRY_AT_KEY = "user_online_experience_retry_at"
let onlineExperienceTimer: number | null = null
const isMainWindow = env.isApp ? getCurrentWindow().label === "main" : true
/**
 * 当前窗口是否为屏幕信息条(顶部通用浮窗)。
 * 该窗口由主窗口创建,只渲染一条信息:不加载底图与数据包、不参与登录/签到/访问统计,
 * 也不重复拉起主程序的后台任务(密函推送轮询、技能 CD 浮窗恢复等)。
 */
const isScreenBarWindow = env.isApp && getCurrentWindow().label === SCREEN_BAR_WINDOW_LABEL
/** 狩月动画独立小窗：与信息条一样是透明浮窗，不套主窗口外壳。 */
const isAfkWidgetWindow = env.isApp && getCurrentWindow().label === "afk-widget"

// 铸造产物图片缓存：浮窗不加载数据包,图片由主窗口解析好写入,供「最近完成」条目出图
if (!isScreenBarWindow && !isDesktopCloneWindow) {
    useForgeIconSync()
}

/**
 * 当前窗口生效的主题 id。
 *
 * 信息条浮窗允许通过 screenBar.theme 设置独立主题(空字符串表示跟随主应用),
 * 其余窗口一律用主应用主题;自定义主题在两处都映射到固定的 data-theme id。
 */
const effectiveTheme = computed(() => (isScreenBarWindow && setting.screenBar.theme ? setting.screenBar.theme : setting.theme))

/**
 * 上报页面访问统计，不阻塞主流程。
 */
function reportVisitorCount() {
    void postVisitorCount(window.location.href)
}

/**
 * @description 生成本地自然日键，用于前端区分每天的在线奖励请求状态。
 * @returns 当前日期键。
 */
function getLocalDateKey() {
    return new Intl.DateTimeFormat("en-CA", {
        timeZone: "Asia/Shanghai",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
    }).format(new Date())
}

/**
 * @description 确保经验奖励 mutation 返回的用户资料会同步回本地状态。
 * @param result 奖励接口返回值。
 */
function applyExperienceRewardResult(result?: { user?: any; retryAfterMs?: number; source?: string; success?: boolean } | null) {
    if (!result) return
    if (result.user) {
        user.setProfile(result.user)
    }

    if (typeof result.retryAfterMs === "number") {
        const retryAt = Date.now() + Math.max(0, result.retryAfterMs)
        localStorage.setItem(ONLINE_EXPERIENCE_RETRY_AT_KEY, String(retryAt))
    }
}

/**
 * @description 在用户已登录时领取“每日打开软件”经验，并同步用户资料。
 */
async function claimLaunchExperienceIfNeeded() {
    if (!user.jwtToken) return
    const result = await claimDailyLaunchExperienceMutation()
    applyExperienceRewardResult(result)
}

/**
 * @description 定时向服务端请求“每日在线一小时”奖励。
 * 是否满足 1 小时门槛由服务端基于今日打开软件奖励时间校验。
 */
async function tickOnlineExperience() {
    if (!user.jwtToken) {
        return
    }

    const now = Date.now()
    const dateKey = getLocalDateKey()
    const storedDateKey = localStorage.getItem("user_online_experience_date")
    const storedClaimedDateKey = localStorage.getItem("user_online_experience_claimed_date")
    const didCrossDay = !!storedDateKey && storedDateKey !== dateKey

    if (storedDateKey !== dateKey) {
        localStorage.setItem("user_online_experience_date", dateKey)
        localStorage.removeItem("user_online_experience_claimed_date")
        localStorage.removeItem(ONLINE_EXPERIENCE_RETRY_AT_KEY)

        /**
         * @description 软件持续运行跨越 0 点时，也应视为进入了新的自然日。
         * 这里补发新一天的“每日打开软件”奖励，避免该奖励只在冷启动时触发。
         */
        if (didCrossDay) {
            await claimLaunchExperienceIfNeeded()
        }
    }
    if (document.hidden) return

    if (storedClaimedDateKey === dateKey) {
        return
    }

    const retryAt = Number(localStorage.getItem(ONLINE_EXPERIENCE_RETRY_AT_KEY) || "0")
    if (retryAt > now) {
        return
    }

    const result = await claimDailyOnlineExperienceMutation()
    applyExperienceRewardResult(result)
    if (result?.success) {
        localStorage.setItem("user_online_experience_claimed_date", dateKey)
        localStorage.removeItem(ONLINE_EXPERIENCE_RETRY_AT_KEY)
    }
}

/**
 * @description 启动在线经验计时器，仅在应用存活期间运行一个实例。
 */
function startOnlineExperienceTimer() {
    if (onlineExperienceTimer !== null) return
    onlineExperienceTimer = window.setInterval(() => {
        void tickOnlineExperience()
    }, ONLINE_EXPERIENCE_TICK_MS)
}

/**
 * @description 停止在线经验计时器，避免重复注册。
 */
function stopOnlineExperienceTimer() {
    if (onlineExperienceTimer === null) return
    window.clearInterval(onlineExperienceTimer)
    onlineExperienceTimer = null
}

/**
 * @description 切换到自定义主题时，先捕获当前已应用主题（body 此刻仍挂在上一个 data-theme 上）
 * 的全部 CSS 变量作为编辑起点，保证页面视觉零变化；之后再应用自定义主题。
 * 此 watch 必须注册在下方设置 data-theme 的 watchEffect 之前，才能读到旧主题的样式。
 */
watch(
    () => setting.theme,
    (next, prev) => {
        // 信息条/克隆窗口只消费主题,绝不能在这里触发"捕获当前变量":它们一触发就会用
        // 自己的渲染状态覆盖主窗口里正在设计的自定义主题(该数据两窗口共用一份存储)
        if (isScreenBarWindow || isDesktopCloneWindow) return
        if (next === "custom" && prev !== "custom") {
            setting.customTheme = captureCurrentThemeVars(setting.customTheme)
        }
    }
)

watchEffect(() => {
    // 自定义主题使用固定的 data-theme id（配套注入的 [data-theme] 样式）
    const themeName = effectiveTheme.value === "custom" ? CUSTOM_THEME_ID : effectiveTheme.value
    document.body.setAttribute("data-theme", themeName)
    // 两个透明浮窗（信息条 / 狩月动画）的 body 必须保持透明；克隆窗口是不透明外壳，
    // 不能跟随主窗口的透明底设置，否则原生 RDP 子窗口周围会露出白底。
    document.body.style.background =
        isScreenBarWindow || isAfkWidgetWindow || (!isDesktopCloneWindow && setting.windowTrasnparent)
            ? "transparent"
            : "var(--color-base-300)"
    document.documentElement.style.setProperty("--uiscale", String(setting.uiScale))
})

/**
 * @description 自定义主题样式注入：将用户设计的主题变量以 [data-theme] 规则写入 <style>，
 * 与 daisyUI 内置主题同机制生效；切换回内置主题时移除注入的样式。
 */
let customThemeStyleEl: HTMLStyleElement | null = null
watchEffect(() => {
    // 信息条浮窗选了独立"自定义"主题时同样要注入样式,否则浮窗侧没有 [data-theme] 规则可挂
    if (effectiveTheme.value !== "custom") {
        customThemeStyleEl?.remove()
        customThemeStyleEl = null
        return
    }
    if (!customThemeStyleEl) {
        customThemeStyleEl = document.createElement("style")
        document.head.appendChild(customThemeStyleEl)
    }
    customThemeStyleEl.textContent = buildCustomThemeCss(setting.customTheme)
})

watch(
    () => route.path,
    () => {
        // 信息条/克隆窗口不是真实访问来源，不参与访问统计
        if (isScreenBarWindow || isDesktopCloneWindow) return
        reportVisitorCount()
    }
)

watch(
    [() => user.isAdmin, () => setting.dnaUserId],
    ([isAdmin, dnaUserId]) => {
        if (env.isApp && isMainWindow && isAdmin && dnaUserId !== 0) {
            installAdminUploadHook()
            return
        }
        uninstallAdminUploadHook()
    },
    { immediate: true }
)

watch(
    () => user.jwtToken,
    async token => {
        if (!token) {
            user.clearProfile()
            return
        }
        if (isDesktopCloneWindow) return
        await user.refreshProfile()
        await claimLaunchExperienceIfNeeded()
    },
    { immediate: true }
)

provideClient(gqClient)
if (env.isApp && !isScreenBarWindow && !isDesktopCloneWindow) {
    // 自动签到
    if (setting.autoSign) {
        setting.startAutoSign()
    }
    // 自动内存清理：仅主窗口持有轮询定时器（浮窗/分身窗口同样挂载 App，不能重复计时）。
    // 支持性须先向真实后端探测（UA 不可靠），探测完成再按开关同步轮询。
    if (isMainWindow) {
        void probeMemCleanSupport().then(() => setting.syncMemCleanPolling())
    }
    void setting.syncLaunchAtStartup().catch(error => {
        console.error("同步开机启动状态失败:", error)
    })
    if (setting.initScriptHotkeysAtStartup) {
        void scriptRuntime.initScriptHotkeysAtStartup().catch(error => {
            console.error("启动时注册脚本热键失败:", error)
        })
    }
} else if (!env.isApp) {
    onMounted(() => {
        if (!setting.windowTrasnparent) return
        const app = document.getElementById("main-window")!
        app.style.backdropFilter = "blur(1px)"
        // 获取canvas对象
        const canvas = document.getElementById("background")! as HTMLCanvasElement
        // 获取画笔
        const ctx = canvas.getContext("2d")!

        // 设置canvas宽高
        canvas.height = innerHeight
        canvas.width = innerWidth

        // 定义一个粒子数组
        const particlesArray: Particle[] = []
        // 定义页面内粒子的数量
        const count = ~~((canvas.width / 80) * (canvas.height / 80))

        const angle = (72 / 180) * Math.PI
        // 定义粒子类
        class Particle {
            // x，y轴的移动速度  -0.5 -- 0.5
            directionX: number
            directionY: number
            size: number
            constructor(
                public x: number,
                public y: number
            ) {
                const speed = 0.5 + Math.random() * 1.5
                this.directionX = Math.cos(angle) * speed
                this.directionY = Math.sin(angle) * speed
                this.size = 1 + Math.random() * 1
            }

            // 更新点的坐标
            update() {
                this.x += this.directionX
                this.y += this.directionY
            }

            // 绘制粒子
            draw() {
                ctx.beginPath()
                ctx.arc(this.x, this.y, this.size, 0, Math.PI * 2)
                ctx.closePath()
                ctx.fillStyle = "white"
                ctx.fill()
            }
        }

        // 创建粒子
        function createParticle() {
            // 计算当前角度下粒子出现的位置
            const random = Math.random()
            // 计算在垂直于角度方向平面上的投影长度
            const xProjection = Math.sin(angle) * innerWidth
            const yProjection = Math.cos(angle) * innerHeight
            const totalWeight = xProjection + yProjection
            let x, y
            // 粒子出现在画布的左边和上边
            if (angle >= 0 && angle < Math.PI / 2) {
                if (random < yProjection / totalWeight) {
                    // 粒子落在左边界
                    x = 0
                    y = innerHeight - (random * totalWeight) / Math.cos(angle) // 左边界的随机位置
                } else {
                    // 粒子落在上边界
                    x = (random * totalWeight) / Math.sin(angle) // 上边界的随机位置
                    y = 0
                }
            } else {
                x = 0
                y = 0
            }
            particlesArray.push(new Particle(x, y))
        }

        // 处理粒子
        // 先更新坐标，再绘制出来
        function handleParticle() {
            for (var i = 0; i < particlesArray.length; i++) {
                var particle = particlesArray[i]
                particle.update()
                particle.draw()
                // 超出范围就将这个粒子删除
                if (particle.x < 0 || particle.x > canvas.width || particle.y < 0 || particle.y > canvas.height) {
                    particlesArray.splice(i, 1)
                }
            }
        }

        function draw() {
            // 首先清空画布
            ctx.clearRect(0, 0, canvas.width, canvas.height)
            // 如果粒子数量小于规定数量，就生成新的粒子
            if (particlesArray.length < count) {
                createParticle()
            }

            // 处理粒子
            handleParticle()
        }

        // setInterval(draw, 1000 / 60)
        requestAnimationFrame(function drawLoop() {
            draw()
            requestAnimationFrame(drawLoop)
        })
    })
}

onMounted(async () => {
    // 信息条窗口只需要字体(时钟数字用等宽字体 Aber Mono),其余启动流程一律跳过
    if (isScreenBarWindow) {
        void setting.initAppFont()
        return
    }
    // 狩月动画小窗：只画本地素材，不加载数据包、不拉后台任务
    if (isAfkWidgetWindow) return
    // 克隆窗口：只保留主题/字体等纯展示初始化，其余主窗口任务一律跳过
    if (isDesktopCloneWindow) {
        void setting.initAppFont()
        return
    }
    // 从 OPFS 加载自定义底图与自定义字体，不阻塞启动流程
    void setting.initCustomWallpaper()
    void setting.initAppFont()
    // 内存清理支持性由真实后端探测（不能用 UA：桌面端为兼容验证码登录会改 UA）
    void probeMemCleanSupport()
    // 后端浮窗不随应用自启：上次开启过就按持久化设置恢复（不阻塞启动）
    void restoreSkillCdOverlay()
    // 屏幕信息条同理：窗口由主窗口按需创建
    void restoreScreenBar()
    // 狩月动画小窗按开关双向对齐（开关开但窗不在就拉起，有孤儿窗但开关关就关闭）
    void syncAfkWidgetWindow()
    // 任务栏模式看门狗：explorer 重启连带销毁嵌入的信息条窗口后自动重建
    startScreenBarWatchdog()
    // 局域网设备同步：按持久化开关恢复服务（不阻塞启动）
    void lanSync.init()
    // 狩月账本先初始化，保证快照与数据库在管道事件到达前就绪
    void afkLedger.init()
    // 小小狩月人奖励管道：按持久化开关恢复接收端（默认关闭，与官方工具互斥）
    void afkSupport.init()
    ui.setLoginState(setting.dnaUserId !== 0)
    ui.startTimer()
    reportVisitorCount()
    startOnlineExperienceTimer()
    forgeAlarm?.restore()
    if (mihanNotify?.shouldKeepWatch()) {
        await mihanNotify.ensureWatch()
    }
    // 深链：主窗口独占监听（浮窗不重复注册），冷启动链接与运行中收到的链接都打开
    if (isMainWindow && env.isApp) {
        void setupDeepLink(vueRouter)
            .then(unlisten => {
                deepLinkUnlisten = unlisten
            })
            .catch(error => {
                console.error("深链监听注册失败", error)
            })
    }
})

onBeforeUnmount(() => {
    stopOnlineExperienceTimer()
    uninstallAdminUploadHook()
    deepLinkUnlisten?.()
    deepLinkUnlisten = null
})
</script>

<template>
    <!-- 独立浮窗/克隆窗口：只渲染自身路由，不套主窗口外壳（ResizeableWindow 会给窗口加亚克力材质） -->
    <RouterView v-if="isScreenBarWindow || isAfkWidgetWindow || isDesktopCloneWindow" />
    <template v-else>
        <canvas v-if="setting.windowTrasnparent && !env.isApp" id="background" class="fixed w-full h-full z-0 bg-indigo-300" />
        <!-- 自定义底图：铺满视口的用户上传背景，位于窗口内容之下（窗口本体为半透明，可透出底图） -->
        <div
            v-if="setting.customWallpaper"
            class="pointer-events-none fixed z-0 bg-cover bg-center bg-no-repeat"
            :class="[setting.customWallpaperBlur ? '-inset-6' : 'inset-0']"
            :style="{
                backgroundImage: `url(${setting.customWallpaper})`,
                opacity: setting.customWallpaperOpacity,
                filter: setting.customWallpaperBlur ? `blur(${setting.customWallpaperBlur}px)` : undefined,
            }"
        />
        <StartupModal />
        <!-- 全局账号弹窗：任意页面都能通过 useAuthStore().openLogin() / requireLogin() 拉起 -->
        <LoginDialog />
        <!-- 局域网同步配对确认弹窗：手机端发起配对时在任意页面弹出（Teleport 到 body 顶层） -->
        <LanSyncPairDialog :requests="lanSync.pendingPairRequests" @resolve="lanSync.resolvePairRequest" />
        <ScriptRuntimeFloatingBar v-if="isMainWindow" />
        <!-- 分享 MOD 下载队列（后台串行下载 + 安装，切页面不中断） -->
        <ModDownloadPanel />
        <ResizeableWindow
            id="main-window"
            :title="
                ui.title || t((typeof $route.meta?.title === 'string' ? $route.meta?.title : undefined) || `${String($route.name)}.title`, '')
            "
            darkable
            pinable
            :class="{ 'is-app': env.isApp }"
        >
            <RouterView
                v-slot="{ Component, route }"
                v-if="route.meta.requireData === false || isDataAvailable() || !dataPackBootstrapLoading"
            >
                <transition name="slide-right">
                    <KeepAlive v-if="route.meta.keepAlive">
                        <Suspense>
                            <component :is="Component" />
                            <template #fallback>
                                <div class="w-full h-full flex justify-center items-center">
                                    <span class="loading loading-spinner loading-md" />
                                </div>
                            </template>
                        </Suspense>
                    </KeepAlive>
                    <div v-else :key="transitionKey" class="w-full h-full overflow-hidden">
                        <Suspense>
                            <ErrorBoundary>
                                <component :is="Component" />
                            </ErrorBoundary>
                            <template #fallback>
                                <div class="flex h-full w-full flex-col items-center justify-center gap-3">
                                    <img src="/app-icon.png" class="size-10 object-contain" alt="" />
                                    <span class="loading loading-spinner loading-sm text-primary" />
                                    <span class="text-[0.6875rem] tracking-wide text-base-content/45">正在加载…</span>
                                </div>
                            </template>
                        </Suspense>
                    </div>
                </transition>
            </RouterView>
        </ResizeableWindow>
        <div
            v-if="dataPackBootstrapLoading && !isDataAvailable() && $route.meta.requireData !== false"
            class="fixed inset-0 z-50 flex flex-col items-center justify-center bg-base-100/80 backdrop-blur-sm gap-2"
        >
            <span>{{ t("ai.loading") }}</span>
            <span class="loading loading-dots" />
        </div>
    </template>
</template>

<style>
/*
 * 进出场同时进行，两个页面必须叠在同一格内。
 * 否则普通流会把新页面排到旧页面下方（视口之外），它的入场动画整段在屏幕外播完，
 * 旧页面一移除新页面就直接「跳」出来，滑入与淡入都白做。
 * 承载页面的是 relative 容器，绝对定位后两者共用同一尺寸的盒子，不会挤压布局。
 */
.slide-right-enter-active,
.slide-right-leave-active {
    position: absolute;
    inset: 0;
}

.slide-right-enter-active {
    transition: all 0.3s cubic-bezier(0.16, 1, 0.3, 1);
}

.slide-right-leave-active {
    transition: all 0.2s cubic-bezier(0.6, -0.28, 0.73, 0.04);
}

.slide-right-enter-from {
    opacity: 0;
    transform: translateX(-2rem);
}

.slide-right-leave-to {
    opacity: 0;
    transform: translateX(2rem);
}

@media (prefers-reduced-motion: reduce) {
    .slide-right-enter-active,
    .slide-right-leave-active {
        transition: none;
    }
}
</style>
