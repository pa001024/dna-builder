<script lang="ts" setup>
import { useTranslation } from "i18next-vue"
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue"
import { type AiModelInfo, listAiModels } from "@/api/agent/models"
import { AI_PROVIDER_PRESETS, type AiProviderPreset, findAiProviderPreset, resolveAiProviderByBaseUrl } from "@/api/agent/providers"
import { aiTestConnection } from "@/api/agent/test-connection"
import type { FloatWindowConfig } from "@/api/app"
import { floatWindowDisable, floatWindowSet, floatWindowState, MATERIALS } from "@/api/app"
import { LAN_SYNC_HTTPS_PORT } from "@/api/lanSync"
import DesktopCloneSetting from "@/components/desktop-clone/DesktopCloneSetting.vue"
import type { IconTypes } from "@/components/Icon.vue"
import { useSearchParam } from "@/composables/useSearchParam"
import { closeSafeMode, openSafeMode } from "@/data/versionGate"
import { env } from "@/env"
import { i18nLanguages } from "@/i18n"
import { useDataPackStore } from "@/store/dataPack"
import { useLanSyncStore } from "@/store/lanSync"
import {
    isMemCleanSupported,
    MEM_CLEAN_MAX_INTERVAL_MIN,
    MEM_CLEAN_MAX_THRESHOLD_MB,
    MEM_CLEAN_MIN_INTERVAL_MIN,
    useSettingStore,
} from "@/store/setting"
import { useUIStore } from "@/store/ui"
import { formatBigNumber } from "@/util"
import { DEFAULT_AI_CONTEXT_WINDOW, DEFAULT_AI_MAX_TOKENS, formatTokenCount } from "@/utils/ai-config"
import { buildCdnUrl, resolveCdnUrls } from "@/utils/cdn"
import {
    clearAllDataPackStorage,
    type DataPackSourceKind,
    type DataPackVersionInfo,
    getInstalledDataPackVersions,
    getMergedDataPackVersions,
} from "@/utils/data-pack/data-pack"
import { isDataPackMajorSupported } from "@/utils/data-pack/data-pack-format"
import { deleteImgsCache, getImgsCacheStatus, type ImgsCacheStatus, imgsDownloadState } from "@/utils/data-pack/imgs-runtime"
import {
    getMoreItems,
    mergeSidebarCatalog,
    resolveSidebarEntries,
    SIDEBAR_DOCKED_PATHS,
    SIDEBAR_LOCKED_PATHS,
    type SidebarEntry,
} from "@/utils/entry-util"
import { cssQuoteFamily, customFontCssFamily } from "@/utils/font-storage"
import { NUMBER_FORMAT_STYLE_LABELS, NUMBER_FORMAT_STYLES } from "@/utils/number-format"
import { resetAppStorage } from "@/utils/reset-app-storage"

/** 底部常驻路径集合：账号与设置已有底部按钮，可选列表中直接隐藏 */
const SIDEBAR_DOCKED_PATH_SET = new Set<string>(SIDEBAR_DOCKED_PATHS)

import { buildFloatWindowConfig } from "@/utils/skill-cd-overlay"
import { DARK_THEMES, LIGHT_THEMES } from "@/utils/themes"

const setting = useSettingStore()
const ui = useUIStore()
const dataPack = useDataPackStore()
const lanSync = useLanSyncStore()

/**
 * 局域网同步开关的点击处理：未勾选可信网络确认时直接回退开关视觉状态。
 *
 * 开关的 :checked 绑定的是 running（响应式），而拒绝开启时不会触发任何状态变化，
 * Vue 不会重渲染，必须手动把 DOM 回退，否则开关看起来仍是被打开的。
 * @param event checkbox change 事件
 */
async function onLanSyncToggle(event: Event) {
    const input = event.target as HTMLInputElement
    const on = input.checked
    if (on && !lanSync.trustedConfirmed) {
        input.checked = false
        ui.showErrorMessage(t("setting.lanSyncTrustedRequired"))
        return
    }
    await lanSync.toggle(on)
}
// 目录文案随语言切换刷新，必须用 i18next-vue 的响应式 t（i18next 的裸 t 不参与依赖收集）
const { t } = useTranslation()
const isUpdatingLaunchAtStartup = ref(false)
const safeModeQuizOpen = ref(false)
const diagnosticsOpen = ref(false)
const dataPackFileInput = ref<HTMLInputElement | null>(null)
const dataPackSourceBaseUrl = ref("")
const dataPackSourceKind = ref<DataPackSourceKind>("auto")
/** 内置数据包地址：primary 为官方源（OSS 主站），backup 为镜像源（R2，dobapp） */
const OFFICIAL_DATA_PACK_BASE_URLS = resolveCdnUrls("data-pack")
/** 自动挡展示用的主地址（测速选定的快源） */
const CDN_DATA_PACK_BASE_URL = computed(() => buildCdnUrl("data-pack"))
/** 内置来源（自动 / 官方 / 镜像）只读展示的地址：自动挡并列展示快源与兜底两端 */
const builtinSourceDisplay = computed(() => {
    if (dataPackSourceKind.value === "official") {
        return OFFICIAL_DATA_PACK_BASE_URLS.primary
    }
    if (dataPackSourceKind.value === "mirror") {
        return OFFICIAL_DATA_PACK_BASE_URLS.backup
    }
    return `${OFFICIAL_DATA_PACK_BASE_URLS.primary} · ${OFFICIAL_DATA_PACK_BASE_URLS.backup}`
})
const versionDragUrls = ref<Record<string, string>>({})
const sourceSaveTimer = ref<number | null>(null)
const isApplyingSourceUpdate = ref(false)
const isClearingDataPackStorage = ref(false)
const isCleaningDataPackVersions = ref(false)
const formatSize = new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 1 })
const dataPackLoadingRemoteVersions = ref(false)

/** 跨页深链标记：带 section=<区块键> 进入时滚到对应区块（账本页「更多设置」、错误页「重置设置」等） */
const sectionTarget = useSearchParam<string>("section", "")
/** 深链对齐的补滚时刻（ms）：数据包版本列表、屏幕信息条预览等异步内容会把区块顶高 */
const DEEP_LINK_REALIGN_DELAYS = [600, 1800] as const
/** 判定「用户接管滚动」的事件：出现任一即停止补滚，避免跟用户抢滚动条 */
const DEEP_LINK_ABORT_EVENTS = ["wheel", "touchstart", "keydown"] as const
/** 深链补滚的定时器句柄 */
let deepLinkTimers: number[] = []

/**
 * 用户自行滚动时中止深链补滚。
 */
function abortDeepLinkFocus() {
    for (const timer of deepLinkTimers) {
        window.clearTimeout(timer)
    }
    deepLinkTimers = []
}

/**
 * 深链定位：其他页面带 section=<区块键> 跳过来时滚到对应区块，随后清掉参数，
 * 只在本次进入生效；异步内容补齐后再对齐两次，防止区块被顶出视口。
 */
async function focusDeepLinkTarget() {
    const key = sectionTarget.value
    if (!key) {
        return
    }

    await nextTick()
    // 目录项与异步区块在首帧后才补齐，等两帧再滚，避免按旧高度定位
    window.requestAnimationFrame(() => {
        window.requestAnimationFrame(() => {
            scrollLayoutRef.value?.scrollToKey(key)
            sectionTarget.value = ""
            abortDeepLinkFocus()
            for (const delay of DEEP_LINK_REALIGN_DELAYS) {
                deepLinkTimers.push(window.setTimeout(() => scrollLayoutRef.value?.scrollToKey(key), delay))
            }
        })
    })
}

/** 滚动布局引用：目录高亮与点击跳转由 ScrollSpyLayout 内部接管 */
const scrollLayoutRef = ref<{ contentEl: HTMLElement | null; scrollToKey: (key: string) => void } | null>(null)
/** 内存清理依赖 Windows 进程 API：Web 端与非 Windows 桌面端都不展示入口 */
const supportsMemClean = computed(() => isMemCleanSupported())
/** 桌面端专属区块（Web 端目录需一并隐藏） */
const APP_ONLY_SECTION_KEYS = new Set(["skill-cd", "screen-bar", "desktop-clone", "afk-support", "mem-clean"])
/**
 * 设置页目录。
 *
 * key 必须与内容区各区块的 data-scroll-section 一一对应，顺序也要一致 ——
 * 滚动高亮按 DOM 顺序判定，目录顺序错位会让高亮指到隔壁区块。
 * 技能 CD 指示器、内存清理是桌面端专属区块，Web 端不渲染，目录里也要一并去掉。
 */
const settingNavItems = computed<{ key: string; title: string; icon: IconTypes }[]>(() => {
    const items: { key: string; title: string; icon: IconTypes }[] = [
        { key: "appearance", title: t("setting.appearance"), icon: "ri:palette-line" },
        { key: "sidebar", title: t("setting.sidebar"), icon: "ri:menu-line" },
        { key: "skill-cd", title: t("skill-cd-overlay.title"), icon: "ri:timer-flash-line" },
        { key: "screen-bar", title: t("screenBar.sectionTitle"), icon: "ri:broadcast-line" },
        { key: "desktop-clone", title: t("desktop_clone.section_title"), icon: "ri:windows-fill" },
        { key: "afk-support", title: t("afk-support.title"), icon: "ri:gamepad-line" },
        { key: "mem-clean", title: t("setting.memCleanTitle"), icon: "ri:delete-bin-line" },
        { key: "data-pack", title: t("setting.dataPackManagement"), icon: "ri:database-2-line" },
        { key: "account", title: t("setting.account"), icon: "ri:user-line" },
        { key: "story", title: t("setting.storyText"), icon: "ri:book-open-line" },
        { key: "ai", title: t("setting.ai"), icon: "ri:robot-2-line" },
        { key: "other", title: t("setting.other"), icon: "ri:settings-4-line" },
    ]
    if (!env.isApp) return items.filter(item => !APP_ONLY_SECTION_KEYS.has(item.key))
    if (!supportsMemClean.value) return items.filter(item => item.key !== "mem-clean")
    return items
})

/** 当前环境的 More 入口（含 show 标记，解析时过滤） */
const sidebarMoreItems = computed(() => getMoreItems({ safeMode: setting.safeMode, scriptUnlocked: ui.scriptUnlocked }))
/** 布局解析后的侧边栏项目：顺序即展示顺序，脏路径丢弃、锁定项缺失自动补回 */
const sidebarLayoutEntries = computed(() => resolveSidebarEntries(ui.sidebarLayoutPaths, ui.tabs, sidebarMoreItems.value))
/** 可选列表：全目录中不在布局里的可见项，底部常驻（账号/设置）直接隐藏，顺序与 More 页一致 */
const sidebarCandidateEntries = computed(() => {
    const inLayout = new Set(ui.sidebarLayoutPaths)
    return mergeSidebarCatalog(ui.tabs, sidebarMoreItems.value).filter(
        entry =>
            entry.name &&
            entry.show !== false &&
            !inLayout.has(entry.path) &&
            entry.path !== "/more" &&
            !SIDEBAR_DOCKED_PATH_SET.has(entry.path)
    )
})
/**
 * 布局项是否锁定（主页/More）：不可移除，只能排序。
 * @param entry 布局项
 */
function isSidebarLocked(entry: SidebarEntry) {
    return (SIDEBAR_LOCKED_PATHS as readonly string[]).includes(entry.path)
}

const imgsDownloadSummary = computed(() => {
    const state = imgsDownloadState.value
    if (!state.active) {
        return ""
    }

    const speed = state.speedBps > 0 ? `${formatSize.format(state.speedBps / 1024 / 1024)} MB/s` : "0 MB/s"
    const size = state.bytesTotal > 0 ? `${formatSize.format(state.bytesTotal / 1024 / 1024)} MB` : "--"

    if (state.stage === "pack-current") {
        return `包 ${state.version} · ${state.currentPackFiles} 张 · ${size} · ${speed}`
    }

    return `单图 ${state.completed} / ${state.total} · ${speed}`
})

const imgsDownloadProgressLabel = computed(() => {
    const state = imgsDownloadState.value
    if (!state.active && state.total === 0) {
        return ""
    }

    if (state.stage === "pack-current") {
        return state.completed >= state.total && state.total > 0 ? "图片包下载完成" : `图片包 ${state.version} 下载中`
    }

    return state.completed >= state.total && state.total > 0 ? "图片下载完成" : "图片下载中"
})

const imgsDownloadProgressValue = computed(() => {
    const state = imgsDownloadState.value
    if (state.stage === "pack-current" && state.bytesTotal > 0) {
        return Math.round((state.bytesDownloaded / state.bytesTotal) * 100)
    }

    if (!state.total) {
        return 0
    }

    return Math.round((state.completed / state.total) * 100)
})

/** 图片缓存状态快照（OPFS 占用 / 运行时缓存 / 图片服务） */
const imgsCacheStatus = ref<ImgsCacheStatus | null>(null)
const isLoadingImgsCacheStatus = ref(false)
const isClearingImgsCache = ref(false)

/** 图片缓存状态：下载中优先，其次是安装标识与当前数据包是否一致 */
const imgsCacheState = computed<"downloading" | "scanning" | "unknown" | "unsupported" | "missing" | "stale" | "ready">(() => {
    if (imgsDownloadState.value.active) {
        return "downloading"
    }

    const status = imgsCacheStatus.value
    if (!status) {
        return isLoadingImgsCacheStatus.value ? "scanning" : "unknown"
    }
    if (!status.supported) {
        return "unsupported"
    }
    if (!status.fileCount) {
        return "missing"
    }

    const expectedVersion = dataPack.status?.version
    const expectedHash = dataPack.status?.manifest?.imgsHash
    const mismatch =
        (Boolean(expectedVersion) && status.installedVersion !== expectedVersion) || (Boolean(expectedHash) && status.manifestHash !== expectedHash)
    return mismatch ? "stale" : "ready"
})

/** 图片缓存状态文案 */
const imgsCacheStateLabel = computed(() => {
    const labels = {
        downloading: t("setting.imgsCacheStatusDownloading"),
        scanning: t("setting.imgsCacheStatusScanning"),
        unknown: t("setting.unknown"),
        unsupported: t("setting.imgsCacheUnsupported"),
        missing: t("setting.imgsCacheStatusMissing"),
        stale: t("setting.imgsCacheStatusStale"),
        ready: t("setting.imgsCacheStatusReady"),
    }
    return labels[imgsCacheState.value]
})

/** 图片缓存明细：版本、文件数与占用、运行时缓存条数；异常时补上图片服务状态 */
const imgsCacheDetailLabel = computed(() => {
    const status = imgsCacheStatus.value
    if (!status || !status.supported || !status.fileCount) {
        return ""
    }

    const parts = [
        t("setting.imgsCacheVersion", { version: status.installedVersion || t("setting.unknown") }),
        t("setting.imgsCacheFileCount", {
            count: status.fileCount,
            size: `${formatSize.format(status.totalBytes / 1024 / 1024)} MB`,
        }),
    ]
    if (status.runtimeCacheEntries > 0) {
        parts.push(t("setting.imgsCacheRuntimeCount", { count: status.runtimeCacheEntries }))
    }
    if (!status.serviceWorkerActive) {
        parts.push(t("setting.imgsCacheSwInactive"))
    }
    return parts.join(" · ")
})

/** 图片缓存状态圆点配色 */
const imgsCacheStateDotClass = computed(() => {
    const state = imgsCacheState.value
    if (state === "ready") {
        return "bg-success"
    }
    if (state === "downloading" || state === "stale") {
        return "bg-warning"
    }
    return "bg-base-content/30"
})

/** 上次内存清理结果的可读摘要（失败时逐进程列出原因）。 */
const memCleanSummary = computed(() => {
    if (setting.memCleanLastError) {
        return `${t("setting.memCleanError")}: ${setting.memCleanLastError}`
    }
    const report = setting.memCleanLastReport
    if (!report) return t("setting.memCleanLastNever")
    if (report.status === "unsupported") return t("setting.memCleanUnsupported")
    const time = setting.memCleanLastRunAt ? new Date(setting.memCleanLastRunAt).toLocaleTimeString() : ""
    if (report.status === "not_running") return `${time} · ${t("setting.memCleanNotRunning")}`
    const total = report.targets.length
    const ok = report.targets.filter(item => item.ok).length
    const head = t("setting.memCleanResult", { ok, total })
    const failed = report.targets.filter(item => !item.ok)
    if (failed.length === 0) return `${time} · ${head}`
    const detail = failed.map(item => `${item.name} (${item.pid}) ${item.error ?? ""}`.trim()).join("; ")
    return `${time} · ${head} · ${detail}`
})

/**
 * 自动清理开关：交由 store 同步启停轮询。
 * @param event checkbox change 事件
 */
function onMemCleanToggle(event: Event) {
    setting.setMemCleanEnabled((event.target as HTMLInputElement).checked)
}

/** 大数字格式设置的实时预览：依赖收集经 formatBigNumber 落到 setting.numberFormat，切换选项即刷新 */
const numberFormatPreview = computed(() => formatBigNumber(123456789))

/** 把字节数格式化为易读的内存占用文本（自动选 MB/GB）。 */
function formatMemUsage(bytes: number): string {
    if (bytes >= 1024 * 1024 * 1024) return `${(bytes / 1024 / 1024 / 1024).toFixed(2)} GB`
    return `${Math.round(bytes / 1024 / 1024)} MB`
}

/** 当前游戏内存占用的展示文本；进程未运行时给出占位说明。 */
const memCleanUsageText = computed(() => {
    if (!setting.memCleanUsageRunning) return t("setting.memCleanNotRunning")
    return formatMemUsage(setting.memCleanUsageBytes)
})

/** 折线图坐标点：历史采样映射到 96×28 视口，x 均布、y 按最大值归一（顶部留 1px 呼吸位）。 */
const memCleanUsagePoints = computed(() => {
    const history = setting.memCleanUsageHistory
    if (history.length < 2) return ""
    const max = Math.max(...history, 1)
    const stepX = 96 / (history.length - 1)
    return history
        .map((bytes, i) => `${(i * stepX).toFixed(1)},${(27 - (bytes / max) * 26).toFixed(1)}`)
        .join(" ")
})

/** 折线末端高亮点坐标（与 memCleanUsagePoints 同一换算）。 */
const memCleanUsageLastPoint = computed<[number, number] | null>(() => {
    const history = setting.memCleanUsageHistory
    if (history.length < 2) return null
    const max = Math.max(...history, 1)
    const last = history[history.length - 1]
    return [96, 27 - (last / max) * 26]
})

/** 内存占用轮询句柄：仅设置页可见时刷新，避免后台空转。 */
let memCleanUsageTimer: number | null = null

/** 启动占用轮询并立刻刷一次（进入设置页时调用）。 */
function startMemCleanUsagePolling() {
    if (memCleanUsageTimer !== null) return
    void setting.refreshMemCleanUsage()
    memCleanUsageTimer = window.setInterval(() => {
        void setting.refreshMemCleanUsage()
    }, 3000)
}

/** 停止占用轮询（离开设置页时调用）。 */
function stopMemCleanUsagePolling() {
    if (memCleanUsageTimer !== null) {
        window.clearInterval(memCleanUsageTimer)
        memCleanUsageTimer = null
    }
}

const dataPackVersions = computed(() => {
    const versions = dataPack.status?.versions || []
    return [...versions].sort((a, b) => b.version.localeCompare(a.version, "zh-CN", { numeric: true }))
})

// 数据包版本列表分页：每页最多展示的版本数
const DATA_PACK_PAGE_SIZE = 6
// 数据包版本列表当前页码（从 1 开始）
const dataPackPage = ref(1)

/**
 * 数据包版本列表总页数（至少为 1）。
 */
const dataPackTotalPages = computed(() => Math.max(1, Math.ceil(dataPackVersions.value.length / DATA_PACK_PAGE_SIZE)))

/**
 * 收敛后的当前页码：列表刷新导致页码越界时自动回落到最后一页。
 */
const currentDataPackPage = computed(() => Math.min(dataPackPage.value, dataPackTotalPages.value))

/**
 * 当前页展示的数据包版本切片。
 */
const pagedDataPackVersions = computed(() => {
    const start = (currentDataPackPage.value - 1) * DATA_PACK_PAGE_SIZE
    return dataPackVersions.value.slice(start, start + DATA_PACK_PAGE_SIZE)
})

/**
 * 切换数据包版本列表页码。
 * @param page 目标页码（1 起）
 */
function gotoDataPackPage(page: number) {
    dataPackPage.value = Math.min(Math.max(1, page), dataPackTotalPages.value)
}

const installedDataPackVersions = computed(() => {
    return new Set(dataPack.installedVersions)
})

/** 已安装但非激活的版本：一键清理只卸载这些 */
const inactiveDataPackVersions = computed(() => {
    const activeVersion = dataPack.status?.version
    return dataPack.installedVersions.filter(version => version !== activeVersion)
})

// 主题清单抽到 utils/themes 共享:主设置页与屏幕信息条的独立主题选择共用一份
const lightThemes = LIGHT_THEMES
const darkThemes = DARK_THEMES

watch(
    () => setting.winMaterial,
    v => setting.setWinMaterial(v)
)

watch(
    () => dataPack.sourceInfo?.baseUrl,
    v => {
        dataPackSourceBaseUrl.value = v || ""
    },
    { immediate: true }
)

watch(
    () => dataPack.sourceInfo?.sourceKind,
    v => {
        dataPackSourceKind.value = v || "auto"
    },
    { immediate: true }
)

watch(
    () => dataPackSourceKind.value,
    kind => {
        if (kind === "auto") {
            dataPackSourceBaseUrl.value = CDN_DATA_PACK_BASE_URL.value
        } else if (kind === "official") {
            dataPackSourceBaseUrl.value = OFFICIAL_DATA_PACK_BASE_URLS.primary
        } else if (kind === "mirror") {
            dataPackSourceBaseUrl.value = OFFICIAL_DATA_PACK_BASE_URLS.backup
        } else if (
            !dataPackSourceBaseUrl.value ||
            dataPackSourceBaseUrl.value === CDN_DATA_PACK_BASE_URL.value ||
            dataPackSourceBaseUrl.value === OFFICIAL_DATA_PACK_BASE_URLS.primary ||
            dataPackSourceBaseUrl.value === OFFICIAL_DATA_PACK_BASE_URLS.backup
        ) {
            dataPackSourceBaseUrl.value = "/mock/data-pack"
        }
    },
    { immediate: true }
)

watch(
    () => dataPackSourceBaseUrl.value,
    () => {
        if (isApplyingSourceUpdate.value) {
            return
        }

        if (sourceSaveTimer.value) {
            window.clearTimeout(sourceSaveTimer.value)
        }

        if (dataPackSourceKind.value !== "custom") {
            return
        }

        sourceSaveTimer.value = window.setTimeout(() => {
            void saveSourceBaseUrl()
        }, 600)
    }
)

function capitalize(str: string) {
    return str.charAt(0).toUpperCase() + str.slice(1)
}

// 自定义底图文件选择器引用
const wallpaperFileInput = ref<HTMLInputElement | null>(null)

/**
 * 打开自定义底图的文件选择器。
 */
function pickWallpaper() {
    wallpaperFileInput.value?.click()
}

/**
 * 清除自定义底图。
 */
async function clearWallpaper() {
    try {
        await setting.clearCustomWallpaper()
    } catch (error) {
        console.error("清除自定义底图失败", error)
        ui.showErrorMessage(error instanceof Error ? error.message : String(error))
    }
}

/**
 * 处理底图文件选择：压缩后写入 OPFS，失败时提示错误。
 * @param event 文件输入变更事件
 */
async function onWallpaperFileChange(event: Event) {
    const input = event.target as HTMLInputElement
    const file = input.files?.[0]
    input.value = ""
    if (!file) {
        return
    }
    if (!file.type.startsWith("image/")) {
        ui.showErrorMessage("请选择图片文件")
        return
    }

    try {
        const dataUrl = await compressImageToDataUrl(file)
        await setting.setCustomWallpaper(dataUrl)
        ui.showSuccessMessage("自定义底图已更新")
    } catch (error) {
        console.error("解析自定义底图失败", error)
        ui.showErrorMessage(error instanceof Error ? error.message : String(error))
    }
}

/**
 * 将图片文件压缩为适合本地存储的 JPEG 数据 URL。
 * 最长边不超过 1920px，透明区域填充白色（JPEG 不支持透明）。
 * @param file 图片文件
 * @returns 压缩后的数据 URL
 */
function compressImageToDataUrl(file: File): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader()
        reader.onerror = () => reject(new Error("读取图片失败"))
        reader.onload = () => {
            const img = new Image()
            img.onerror = () => reject(new Error("解析图片失败"))
            img.onload = () => {
                // 限制最长边，控制底图体积
                const MAX_EDGE = 1920
                const scale = Math.min(1, MAX_EDGE / Math.max(img.width, img.height))
                const canvas = document.createElement("canvas")
                canvas.width = Math.max(1, Math.round(img.width * scale))
                canvas.height = Math.max(1, Math.round(img.height * scale))
                const ctx = canvas.getContext("2d")
                if (!ctx) {
                    reject(new Error("无法创建画布上下文"))
                    return
                }
                ctx.fillStyle = "#ffffff"
                ctx.fillRect(0, 0, canvas.width, canvas.height)
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height)
                resolve(canvas.toDataURL("image/jpeg", 0.85))
            }
            img.src = String(reader.result)
        }
        reader.readAsDataURL(file)
    })
}

// 自定义字体：Select 中表示“默认字体”的哨兵值（空字符串值在部分组件中不可用）
const FONT_DEFAULT_VALUE = "__default__"
// 自定义字体：系统字体列表为空/加载中时的占位条目值
const FONT_SYSTEMS_EMPTY_VALUE = "__empty__"
// 自定义字体文件选择器引用
const fontFileInput = ref<HTMLInputElement | null>(null)
// Select 双向绑定：空字符串与哨兵值互转
const selectedFontFamily = computed({
    get: () => setting.appFontFamily || FONT_DEFAULT_VALUE,
    set: (value: string) => setting.setAppFontFamily(value === FONT_DEFAULT_VALUE ? "" : value),
})
// 当前选择是否为上传的自定义字体（决定显示“删除”还是“清除”按钮）
const isCustomFontSelected = computed(() => setting.customFonts.some(meta => customFontCssFamily(meta) === setting.appFontFamily))

/**
 * 打开自定义字体的文件选择器。
 */
function pickFontFile() {
    fontFileInput.value?.click()
}

/**
 * 处理字体文件选择：写入 OPFS 并注册后自动启用。
 * @param event 文件输入变更事件
 */
async function onFontFileChange(event: Event) {
    const input = event.target as HTMLInputElement
    const file = input.files?.[0]
    input.value = ""
    if (!file) {
        return
    }
    if (!/\.(ttf|otf|woff2?)$/i.test(file.name)) {
        ui.showErrorMessage("请选择 .ttf / .otf / .woff / .woff2 字体文件")
        return
    }

    try {
        await setting.uploadCustomFont(file)
        ui.showSuccessMessage("自定义字体已更新")
    } catch (error) {
        console.error("上传自定义字体失败", error)
        ui.showErrorMessage(error instanceof Error ? error.message : String(error))
    }
}

/**
 * 删除当前选中的已上传字体，并回退默认字体。
 */
async function deleteSelectedCustomFont() {
    const meta = setting.customFonts.find(item => customFontCssFamily(item) === setting.appFontFamily)
    if (!meta) {
        return
    }

    try {
        await setting.deleteCustomFont(meta.fileName)
        ui.showSuccessMessage("字体文件已删除")
    } catch (error) {
        console.error("删除自定义字体失败", error)
        ui.showErrorMessage(error instanceof Error ? error.message : String(error))
    }
}

function applySafeMode(enabled: boolean) {
    setting.safeMode = enabled
    // 开启 = 删除键（键不存在 → 与当前版本不一致 → 视为开启）；关闭 = 键写为当前版本
    if (enabled) {
        openSafeMode()
    } else {
        closeSafeMode()
    }
    location.reload()
}

/**
 * 安全模式开关：开启直接生效；关闭需弹出三题校验。
 * @param enabled 目标状态
 */
function handleSafeModeToggle(enabled: boolean) {
    if (enabled) {
        applySafeMode(true)
        return
    }
    safeModeQuizOpen.value = true
}

/**
 * 校验全部通过：关闭弹窗并关闭安全模式。
 */
function onSafeModeQuizPassed() {
    safeModeQuizOpen.value = false
    applySafeMode(false)
}

/**
 * 校验取消：安全模式保持开启。
 */
function onSafeModeQuizCancelled() {
    safeModeQuizOpen.value = false
    setting.safeMode = true
}

/** 重置进行中：DOM 上的 btn 不是按钮，disabled 不拦点击，额外用状态守卫避免重复触发 */
const isResettingStorage = ref(false)

/**
 * 重置全部本地存储：Service Worker、Cache Storage、OPFS、IndexedDB 与 Web Storage。
 * 清完直接刷新，让内存里的数据包 / 设置状态一并回到初始状态。
 */
async function resetStorage() {
    isResettingStorage.value = true
    try {
        const report = await resetAppStorage()
        console.info("本地存储已重置", report)
        location.reload()
    } catch (error) {
        console.error("重置本地存储失败", error)
        ui.showErrorMessage(error instanceof Error ? error.message : String(error))
        isResettingStorage.value = false
    }
}

async function openResetConfirmDialog() {
    if (isResettingStorage.value) {
        return
    }
    if (await ui.showDialog(t("setting.reset"), t("setting.resetTip"))) {
        await resetStorage()
    }
}

/** 测试连接按钮的忙态：探测期间禁用按钮并转菊花，避免重复点击 */
const aiTestBusy = ref(false)
/** API Key 是否明文显示：password 输入框没有标准的显隐按钮，由页面自己提供 */
const aiApiKeyVisible = ref(false)

/**
 * 用当前填写的自定义模型配置跑一轮连通性探测。
 *
 * 成功把模型回文片段放进成功提示（证明真实跑通而不只是端点可达）；
 * 失败直接展示原始错误（含上游状态码与鉴权信息），便于对照排查。
 */
async function testAiConnection() {
    if (aiTestBusy.value) {
        return
    }
    aiTestBusy.value = true
    try {
        const result = await aiTestConnection({
            baseUrl: setting.aiBaseUrl,
            apiKey: setting.aiApiKey,
            model: setting.aiModelName,
        })
        const echo = result.text.trim().slice(0, 60)
        ui.showSuccessMessage(t("setting.aiTestConnectionSuccess") + (echo ? `：${echo}` : ""))
    } catch (error) {
        ui.showErrorMessage(`${t("setting.aiTestConnectionFailed")}：${error instanceof Error ? error.message : String(error)}`)
    } finally {
        aiTestBusy.value = false
    }
}

/** 从上游 `/models` 取回的候选模型：仅内存态，不落库 */
const aiModels = ref<AiModelInfo[]>([])
/** 模型列表请求进行中 */
const aiModelsBusy = ref(false)

/** 供应商预设按分组归并；标签随语言切换刷新 */
const aiProviderGroups = computed<{ key: string; label: string; presets: AiProviderPreset[] }[]>(() => [
    {
        key: "official",
        label: t("setting.aiProviderOfficial"),
        presets: AI_PROVIDER_PRESETS.filter(preset => preset.group === "official"),
    },
    {
        key: "aggregator",
        label: t("setting.aiProviderAggregator"),
        presets: AI_PROVIDER_PRESETS.filter(preset => preset.group === "aggregator"),
    },
    {
        key: "local",
        label: t("setting.aiProviderLocal"),
        presets: AI_PROVIDER_PRESETS.filter(preset => preset.group === "local"),
    },
])

/** 当前基址命中的预设：用于下拉回显与本地网关提示 */
const matchedAiProvider = computed(() => resolveAiProviderByBaseUrl(setting.aiBaseUrl))

/** 预设把模型列表放在站点根时（magpie 的 /models）解析成绝对地址 */
const aiModelsEndpoint = computed(() => {
    const path = matchedAiProvider.value?.modelsPath

    if (!path) {
        return undefined
    }

    try {
        return new URL(path, setting.aiBaseUrl).toString()
    } catch {
        return undefined
    }
})

/** 供应商下拉的双向绑定：外部手改基址时回显「自定义」，选中预设时写入预设值 */
const selectedAiProviderId = computed({
    get: () => matchedAiProvider.value?.id ?? "",
    set: (id: string) => applyAiProviderPreset(id),
})

/** 模型列表状态文案：加载中 / 已加载数量 / 未获取提示 */
const aiModelsStatus = computed(() => {
    if (aiModelsBusy.value) {
        return t("setting.aiFetchModelsBusy")
    }

    return aiModels.value.length
        ? t("setting.aiModelsLoaded", { count: aiModels.value.length })
        : t("setting.aiFetchModelsHint")
})

/** 上下文窗口占位：用户未填时依次展示模型元数据与应用默认值 */
const aiContextWindowPlaceholder = computed(() =>
    formatTokenCount(setting.aiModelContextWindow ?? DEFAULT_AI_CONTEXT_WINDOW)
)

/** 输出上限占位：用户未填时依次展示模型元数据与应用默认值 */
const aiMaxTokensPlaceholder = computed(() => formatTokenCount(setting.aiModelMaxTokens ?? DEFAULT_AI_MAX_TOKENS))

/** 推理强度候选：取当前模型从 Magpie `/models` 拿到的 reasoning_levels */
const aiReasoningEffortOptions = computed(() => setting.aiModelReasoningLevels ?? [])

/**
 * 把选中模型的上下文 / 输出上限 / 推理强度候选同步到设置。
 * @param modelId 当前模型 id
 */
function syncAiModelMetadata(modelId: string) {
    const info = aiModels.value.find(model => model.id === modelId.trim())
    setting.aiModelContextWindow = info?.contextWindow ?? null
    setting.aiModelMaxTokens = info?.maxOutputTokens ?? null
    setting.aiModelReasoningLevels = info?.reasoningLevels ?? null
}

/**
 * 套用供应商预设：地址与密钥一次填好；换供应商时清掉旧模型名与旧列表。
 * @param id 预设 id
 */
function applyAiProviderPreset(id: string) {
    const preset = findAiProviderPreset(id)

    if (!preset) {
        return
    }

    const baseChanged = setting.aiBaseUrl.trim().replace(/\/+$/, "").toLowerCase() !== preset.baseUrl.toLowerCase()

    if (!baseChanged) {
        // 重复选中当前供应商只补本地网关的固定口令，不清掉用户自己填的密钥
        if (preset.apiKey && !setting.aiApiKey.trim()) {
            setting.aiApiKey = preset.apiKey
        }
        return
    }

    setting.aiBaseUrl = preset.baseUrl
    setting.aiApiKey = preset.apiKey ?? ""
    setting.aiModelName = ""
}

/**
 * 从当前基址读取模型列表；首次拿到结果且模型名为空时自动选中第一个。
 */
async function refreshAiModels() {
    if (aiModelsBusy.value) {
        return
    }

    if (!setting.aiBaseUrl.trim()) {
        ui.showErrorMessage(t("setting.aiFetchModelsNoBaseUrl"))
        return
    }

    aiModelsBusy.value = true
    try {
        const models = await listAiModels({
            baseUrl: setting.aiBaseUrl,
            apiKey: setting.aiApiKey,
            modelsEndpoint: aiModelsEndpoint.value,
        })
        aiModels.value = models

        if (!models.length) {
            ui.showErrorMessage(t("setting.aiFetchModelsEmpty"))
            return
        }

        if (!setting.aiModelName.trim()) {
            setting.aiModelName = models[0].id
        }
        syncAiModelMetadata(setting.aiModelName)
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        ui.showErrorMessage(`${t("setting.aiFetchModelsFailed")}：${message}`)
    } finally {
        aiModelsBusy.value = false
    }
}

// 手动改基址后旧列表不再可信，清掉避免选到别的供应商的模型
watch(
    () => setting.aiBaseUrl,
    () => {
        aiModels.value = []
        setting.aiModelContextWindow = null
        setting.aiModelMaxTokens = null
        setting.aiModelReasoningLevels = null
    }
)

// 切换模型时同步该模型的上下文 / 输出上限；不在列表里的模型按未知处理
watch(
    () => setting.aiModelName,
    modelId => syncAiModelMetadata(modelId)
)

async function updateLaunchAtStartup(enabled: boolean) {
    isUpdatingLaunchAtStartup.value = true
    try {
        await setting.setLaunchAtStartup(enabled)
    } catch (error) {
        console.error("更新开机启动设置失败", error)
        ui.showErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
        isUpdatingLaunchAtStartup.value = false
    }
}

async function refreshDataPackStatus(forceRefresh = false) {
    await dataPack.refreshStatus(forceRefresh)
    dataPackSourceBaseUrl.value = dataPack.sourceInfo?.baseUrl || ""
}

async function refreshDataPackVersionsInStages(forceRefresh = false) {
    dataPackLoadingRemoteVersions.value = true
    try {
        const localVersions = await getInstalledDataPackVersions()
        if (localVersions.length) {
            const currentStatus = dataPack.status || {
                ready: false,
                version: null,
                manifest: null,
                remote: null,
                versions: [],
            }
            dataPack.status = {
                ...currentStatus,
                versions: localVersions,
            }
        }

        if (!dataPack.isBootstrapping) {
            await dataPack.refreshStatus(forceRefresh)
        }

        const mergedVersions = await getMergedDataPackVersions(dataPack.status?.versions || [], localVersions)
        if (mergedVersions.length) {
            dataPack.status = {
                ...dataPack.status,
                versions: mergedVersions,
            } as typeof dataPack.status
        }
        dataPackSourceBaseUrl.value = dataPack.sourceInfo?.baseUrl || ""
    } finally {
        dataPackLoadingRemoteVersions.value = false
    }
}

async function downloadDataPack(version: string) {
    await dataPack.downloadVersion(version)
}

async function importDataPack() {
    dataPackFileInput.value?.click()
}

async function onImportFileChange(event: Event) {
    const input = event.target as HTMLInputElement
    const file = input.files?.[0]
    input.value = ""
    if (!file) {
        return
    }
    await dataPack.importFromFile(file)
}

async function saveSourceBaseUrl() {
    isApplyingSourceUpdate.value = true
    try {
        await dataPack.setSourceBaseUrl(dataPackSourceBaseUrl.value.trim())
    } finally {
        isApplyingSourceUpdate.value = false
    }
}

async function saveSourceKind(kind: DataPackSourceKind) {
    isApplyingSourceUpdate.value = true
    dataPackSourceKind.value = kind
    try {
        await dataPack.setSourceKind(kind)
        if (kind === "auto") {
            dataPackSourceBaseUrl.value = CDN_DATA_PACK_BASE_URL.value
        } else if (kind === "official") {
            dataPackSourceBaseUrl.value = OFFICIAL_DATA_PACK_BASE_URLS.primary
        } else if (kind === "mirror") {
            dataPackSourceBaseUrl.value = OFFICIAL_DATA_PACK_BASE_URLS.backup
        }
    } finally {
        isApplyingSourceUpdate.value = false
    }
}

async function refreshDataPackVersions() {
    await refreshDataPackVersionsInStages(true)
}

function formatVersionDate(date: string | undefined) {
    if (!date) {
        return t("setting.unknown")
    }

    return new Intl.DateTimeFormat("zh-CN", {
        dateStyle: "medium",
        timeStyle: "short",
    }).format(new Date(date))
}

function getVersionLabel(version: string) {
    return version
}

function isDownloadedVersion(version: string) {
    return version === dataPack.status?.version || installedDataPackVersions.value.has(version)
}

function isCurrentDataPackVersion(version: string) {
    return dataPack.status?.version === version
}

/** 版本清单里的 major 超出当前应用支持范围时，安装入口置灰。 */
function isDataPackVersionCompatible(version: DataPackVersionInfo) {
    return isDataPackMajorSupported(version.major, version.version)
}

function onVersionDragStart(event: DragEvent, version: string) {
    if (!event.dataTransfer || !isDownloadedVersion(version)) {
        event.preventDefault()
        return
    }

    try {
        const file = dataPack.versionFiles[version]
        if (!file) {
            throw new Error(`${t("setting.missingDragDataPack")} ${version}`)
        }
        event.dataTransfer.effectAllowed = "copy"
        event.dataTransfer.items.clear()
        event.dataTransfer.items.add(file)
        const fileUrl = versionDragUrls.value[version] || URL.createObjectURL(file)
        versionDragUrls.value[version] = fileUrl
        event.dataTransfer.setData("DownloadURL", `application/zip:${version}.zip:${fileUrl}`)
    } catch (error) {
        console.error("准备拖拽数据包失败", error)
        ui.showErrorMessage(error instanceof Error ? error.message : String(error))
        event.preventDefault()
    }
}

function onVersionDragEnd(version: string) {
    const fileUrl = versionDragUrls.value[version]
    if (fileUrl) {
        window.setTimeout(() => {
            URL.revokeObjectURL(fileUrl)
            delete versionDragUrls.value[version]
        }, 5000)
    }
}

async function useDataPackVersion(version: string) {
    if (isCurrentDataPackVersion(version)) {
        return
    }

    await dataPack.useVersion(version)
}

async function uninstallDataPackVersion(version: string) {
    if (!isDownloadedVersion(version)) {
        return
    }

    if (!(await ui.showDialog(t("setting.uninstallDataPack"), t("setting.uninstallDataPackConfirm", { version })))) {
        return
    }

    await dataPack.uninstallVersion(version)
}

async function cleanInactiveDataPackVersions() {
    const count = inactiveDataPackVersions.value.length
    if (!count) {
        return
    }

    if (!(await ui.showDialog(t("setting.cleanInactiveDataPacks"), t("setting.cleanInactiveDataPacksConfirm", { count })))) {
        return
    }

    isCleaningDataPackVersions.value = true
    try {
        await dataPack.cleanInactiveVersions()
    } catch (error) {
        console.error("清理非激活数据包版本失败", error)
        ui.showErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
        isCleaningDataPackVersions.value = false
    }
}

async function clearDataPackStorage() {
    if (!(await ui.showDialog(t("setting.reset"), "清空后会删除所有数据包和图片缓存，且无法恢复。"))) {
        return
    }

    isClearingDataPackStorage.value = true
    try {
        await clearAllDataPackStorage()
        await deleteImgsCache()
        await refreshDataPackStatus(true)
        await refreshImgsCacheStatus()
    } catch (error) {
        console.error("清空数据包存储失败", error)
        ui.showErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
        isClearingDataPackStorage.value = false
    }
}

/**
 * 刷新图片缓存状态（仅桌面端有本地图片缓存）。
 */
async function refreshImgsCacheStatus() {
    if (!env.isApp) {
        return
    }

    isLoadingImgsCacheStatus.value = true
    try {
        imgsCacheStatus.value = await getImgsCacheStatus()
    } catch (error) {
        console.error("读取图片缓存状态失败", error)
    } finally {
        isLoadingImgsCacheStatus.value = false
    }
}

/**
 * 清空图片缓存：删除 OPFS 图片与运行时 Cache Storage，不卸载图片服务线程。
 */
async function clearImgsCacheWithConfirm() {
    if (!(await ui.showDialog(t("setting.imgsCacheClear"), t("setting.imgsCacheClearConfirm")))) {
        return
    }

    isClearingImgsCache.value = true
    try {
        await deleteImgsCache()
        ui.showSuccessMessage(t("setting.imgsCacheClearDone"))
    } catch (error) {
        console.error("清空图片缓存失败", error)
        ui.showErrorMessage(error instanceof Error ? error.message : String(error))
    } finally {
        isClearingImgsCache.value = false
        await refreshImgsCacheStatus()
    }
}

// 图片下载结束后（启动预热或换包触发）重新统计缓存占用
watch(
    () => imgsDownloadState.value.active,
    active => {
        if (!active) {
            void refreshImgsCacheStatus()
        }
    }
)

// 切换数据包后安装标识可能变化，重新核对缓存是否为当前数据包版本
watch(
    () => dataPack.status?.version,
    () => {
        void refreshImgsCacheStatus()
    }
)

// ===== 技能 CD 倒计时浮窗 =====
// 详细配置(任意多按键、客户区百分比位置、外观等)已拆到独立页面 src/views/SkillCdOverlayView.vue,
// 设置页只保留总开关、运行状态与入口。
const skillCdOverlayBusy = ref(false)
const skillCdOverlayError = ref("")

/**
 * 把持久化设置组装成后端浮窗配置(按键绑定/位置/外观统一由工具函数归一化)。
 * @returns 后端 float_window_set 所需的完整配置
 */
function buildSkillCdOverlayConfig(): FloatWindowConfig {
    // 持久化对象本身就是一份设置片段,直接交给组装函数去挑字段;
    // 只有按键绑定需要额外走一次归一化(并写回),避免后端拿到脏数据。
    return buildFloatWindowConfig({
        ...setting.skillCdOverlay,
        keys: setting.ensureSkillCdOverlayKeys(),
    })
}

/**
 * 把当前持久化设置应用到后端(启用=启动或更新;停用=关闭)。
 * @param enable 目标启停状态,缺省取 store 中开关值
 */
async function syncSkillCdOverlay(enable = setting.skillCdOverlay.enabled) {
    if (!env.isApp) return
    skillCdOverlayBusy.value = true
    skillCdOverlayError.value = ""
    try {
        if (enable) {
            const state = await floatWindowSet(buildSkillCdOverlayConfig())
            setting.skillCdOverlayRunning = state.enabled
        } else {
            await floatWindowDisable()
            setting.skillCdOverlayRunning = false
        }
    } catch (error) {
        skillCdOverlayError.value = error instanceof Error ? error.message : String(error)
        setting.skillCdOverlayRunning = false
        setting.skillCdOverlay.enabled = false
        ui.showErrorMessage(skillCdOverlayError.value)
    } finally {
        skillCdOverlayBusy.value = false
    }
}

/**
 * 总开关变化:同步持久化开关并启停后端浮窗。
 * @param checked 新开关值
 */
async function toggleSkillCdOverlay(checked: boolean) {
    setting.skillCdOverlay.enabled = checked
    await syncSkillCdOverlay(checked)
}

/**
 * 页面挂载时对齐后端运行状态:应用重启后后端浮窗不会自启,
 * 若持久化开关为开则自动按上次设置恢复,保证状态一致。
 */
async function syncSkillCdOverlayOnMount() {
    if (!env.isApp) return
    try {
        const state = await floatWindowState()
        setting.skillCdOverlayRunning = state.enabled
        if (state.enabled) {
            if (!setting.skillCdOverlay.enabled) setting.skillCdOverlay.enabled = true
        } else if (setting.skillCdOverlay.enabled) {
            await syncSkillCdOverlay(true)
        }
    } catch {
        setting.skillCdOverlayRunning = false
    }
}

onMounted(() => {
    if (!dataPack.status) {
        void dataPack.bootstrap()
    }
    void refreshImgsCacheStatus()
    // 懒加载系统字体列表（桌面端读注册表；Web 端需要用户手势授权，失败时可手动刷新重试）
    void setting.loadSystemFonts()
    void syncSkillCdOverlayOnMount()
    // 设置页可见期间轮询游戏内存占用（桌面端才发 IPC；Web 端 supportsMemClean 为 false）
    startMemCleanUsagePolling()
    // 用户自行滚动时停止深链补滚，别跟用户抢滚动条
    for (const eventName of DEEP_LINK_ABORT_EVENTS) {
        window.addEventListener(eventName, abortDeepLinkFocus, { passive: true, capture: true })
    }
    // 跨页深链（section=<键>）统一在这里定位
    void focusDeepLinkTarget()
})

onUnmounted(() => {
    stopMemCleanUsagePolling()
    // 清理补滚定时器，避免组件销毁后回调仍触发
    abortDeepLinkFocus()
    for (const eventName of DEEP_LINK_ABORT_EVENTS) {
        window.removeEventListener(eventName, abortDeepLinkFocus, { capture: true })
    }
})
</script>

<template>
    <!-- 滚动双栏布局：目录 + 内容区滚动联动由 ScrollSpyLayout 接管，区块仍用 data-scroll-section 声明 -->
    <ScrollSpyLayout ref="scrollLayoutRef" :items="settingNavItems" nav-kicker="SETTINGS" :nav-description="t('setting.desc')">
        <div class="mx-auto flex max-w-2xl flex-col gap-4 p-4">
            <section data-scroll-section="appearance" class="flex flex-col">
                <SectionHeader no-animate compact :title="t('setting.appearance')" />
                <div
                    class="animate-ef-rise motion-reduce:animate-none rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm"
                >
                    <div class="flex flex-col gap-2">
                        <div
                            v-if="env.isApp"
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">{{ t("setting.theme") }}</span>
                            <Select
                                v-model="setting.theme"
                                class="w-40 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                            >
                                <SelectLabel class="p-2 text-sm font-semibold text-primary">{{ t("setting.lightTheme") }}</SelectLabel>
                                <SelectGroup>
                                    <SelectItem v-for="th in lightThemes" :key="th" :value="th">{{ capitalize(th) }}</SelectItem>
                                </SelectGroup>
                                <SelectSeparator />
                                <SelectLabel class="p-2 text-sm font-semibold text-primary">{{ t("setting.darkTheme") }}</SelectLabel>
                                <SelectGroup>
                                    <SelectItem v-for="th in darkThemes" :key="th" :value="th">{{ capitalize(th) }}</SelectItem>
                                </SelectGroup>
                                <SelectSeparator />
                                <SelectLabel class="p-2 text-sm font-semibold text-primary">{{ t("setting.customTheme") }}</SelectLabel>
                                <SelectGroup>
                                    <SelectItem value="custom">{{ t("setting.customThemeOption") }}</SelectItem>
                                </SelectGroup>
                            </Select>
                        </div>
                        <CustomThemeDesigner v-if="env.isApp && setting.theme === 'custom'" class="p-2" />
                        <div
                            v-if="env.isApp"
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">
                                {{ t("setting.windowTrasnparent") }}
                                <div class="text-xs text-base-content/50">{{ t("setting.windowTrasnparentTip") }}</div>
                            </span>
                            <input v-model="setting.windowTrasnparent" type="checkbox" class="toggle toggle-secondary" />
                        </div>
                        <!-- 自定义底图：上传图片作为全局背景 -->
                        <div
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">
                                {{ t("setting.customBackground") }}
                                <div class="text-xs text-base-content/50">{{ t("setting.customBackgroundTip") }}</div>
                            </span>
                            <div class="flex shrink-0 items-center gap-2">
                                <!-- 预览图：hover 显示「更换」覆盖层，点击触发文件选择，替代独立更换按钮 -->
                                <button
                                    v-if="setting.customWallpaper"
                                    type="button"
                                    class="group relative h-9 w-16 cursor-pointer overflow-hidden rounded-xs border border-base-content/15"
                                    @click="pickWallpaper"
                                >
                                    <img
                                        :src="setting.customWallpaper"
                                        :alt="t('setting.customBackgroundPreview')"
                                        class="h-full w-full object-cover"
                                    />
                                    <span
                                        class="absolute inset-0 flex items-center justify-center bg-base-content/55 text-[0.6875rem] font-medium text-base-100 opacity-0 transition-opacity duration-150 group-hover:opacity-100"
                                        >{{
                                            t("setting.replaceBackground")
                                        }}</span
                                    >
                                </button>
                                <button v-else class="btn btn-sm" @click="pickWallpaper">{{ t("setting.uploadBackground") }}</button>
                                <button v-if="setting.customWallpaper" class="btn btn-sm btn-error" @click="clearWallpaper">
                                    {{ t("setting.clearBackground") }}
                                </button>
                            </div>
                        </div>
                        <input ref="wallpaperFileInput" type="file" accept="image/*" class="hidden" @change="onWallpaperFileChange" />
                        <!-- 底图透明度：仅设置了底图后展示 -->
                        <div
                            v-if="setting.customWallpaper"
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">
                                {{ t("setting.backgroundOpacity") }}
                                <div class="text-xs text-base-content/50">{{ t("setting.backgroundOpacityTip") }}</div>
                            </span>
                            <div class="flex shrink-0 items-center gap-2">
                                <input
                                    :value="setting.customWallpaperOpacity"
                                    type="range"
                                    class="range range-secondary range-sm w-50"
                                    min="0"
                                    max="1"
                                    step="0.05"
                                    @input="setting.customWallpaperOpacity = +($event.target as HTMLInputElement)!.value"
                                />
                                <span class="w-8 text-right text-xs">{{ Math.round(setting.customWallpaperOpacity * 100) }}%</span>
                            </div>
                        </div>
                        <!-- 底图模糊度：仅设置了底图后展示 -->
                        <div
                            v-if="setting.customWallpaper"
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">
                                {{ t("setting.backgroundBlur") }}
                                <div class="text-xs text-base-content/50">{{ t("setting.backgroundBlurTip") }}</div>
                            </span>
                            <div class="flex shrink-0 items-center gap-2">
                                <input
                                    :value="setting.customWallpaperBlur"
                                    type="range"
                                    class="range range-secondary range-sm w-50"
                                    min="0"
                                    max="20"
                                    step="1"
                                    @input="setting.customWallpaperBlur = +($event.target as HTMLInputElement)!.value"
                                />
                                <span class="w-8 text-right text-xs">{{ setting.customWallpaperBlur }}px</span>
                            </div>
                        </div>
                        <!-- 自定义字体：选择系统字体或上传字体文件（OPFS），空值恢复默认 -->
                        <div
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">
                                {{ t("setting.customFont") }}
                                <div class="text-xs text-base-content/50">{{ t("setting.customFontTip") }}</div>
                            </span>
                            <div class="flex shrink-0 items-center gap-2">
                                <Select
                                    v-model="selectedFontFamily"
                                    class="w-44 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                                    :placeholder="'默认字体'"
                                >
                                    <SelectItem :value="FONT_DEFAULT_VALUE">{{ t("setting.defaultFont") }}</SelectItem>
                                    <SelectSeparator />
                                    <SelectLabel class="p-2 text-sm font-semibold text-primary">{{ t("setting.systemFont") }}</SelectLabel>
                                    <SelectGroup>
                                        <template v-if="setting.systemFonts.length">
                                            <SelectItem
                                                v-for="font in setting.systemFonts"
                                                :key="`sys-${font}`"
                                                :value="cssQuoteFamily(font)"
                                                :style="{ fontFamily: cssQuoteFamily(font) }"
                                            >
                                                {{ font }}
                                            </SelectItem>
                                        </template>
                                        <SelectItem v-else :value="FONT_SYSTEMS_EMPTY_VALUE" disabled>
                                            {{ setting.systemFontsLoading ? "加载中…" : "暂无，可点右侧刷新" }}
                                        </SelectItem>
                                    </SelectGroup>
                                    <template v-if="setting.customFonts.length">
                                        <SelectSeparator />
                                        <SelectLabel class="p-2 text-sm font-semibold text-primary">上传的字体</SelectLabel>
                                        <SelectGroup>
                                            <SelectItem
                                                v-for="meta in setting.customFonts"
                                                :key="`custom-${meta.fileName}`"
                                                :value="customFontCssFamily(meta)"
                                                :style="{ fontFamily: customFontCssFamily(meta) }"
                                            >
                                                {{ meta.displayName }}
                                            </SelectItem>
                                        </SelectGroup>
                                    </template>
                                </Select>
                                <button class="btn btn-sm btn-square" title="刷新系统字体" @click="setting.loadSystemFonts(true)">
                                    <span v-if="setting.systemFontsLoading" class="loading loading-spinner loading-xs" />
                                    <Icon v-else icon="ri:refresh-line" class="size-4" />
                                </button>
                                <button class="btn btn-sm" @click="pickFontFile">{{ t("setting.uploadBackground") }}</button>
                                <button v-if="isCustomFontSelected" class="btn btn-sm btn-error" @click="deleteSelectedCustomFont">
                                    删除
                                </button>
                                <button
                                    v-else-if="setting.appFontFamily"
                                    class="btn btn-sm"
                                    @click="selectedFontFamily = FONT_DEFAULT_VALUE"
                                >
                                    {{ t("setting.clearBackground") }}
                                </button>
                            </div>
                        </div>
                        <input ref="fontFileInput" type="file" accept=".ttf,.otf,.woff,.woff2" class="hidden" @change="onFontFileChange" />
                        <div
                            v-if="env.isApp"
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">
                                {{ t("setting.launchAtStartup") }}
                                <div class="text-xs text-base-content/50">{{ t("setting.launchAtStartupTip") }}</div>
                            </span>
                            <input
                                :checked="setting.launchAtStartup"
                                :disabled="isUpdatingLaunchAtStartup"
                                type="checkbox"
                                class="toggle toggle-secondary"
                                @change="updateLaunchAtStartup(($event.target as HTMLInputElement).checked)"
                            />
                        </div>
                        <div
                            v-if="env.isApp"
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">
                                {{ t("setting.closeBehavior") }}
                                <div class="text-xs text-base-content/50">{{ t("setting.closeBehaviorTip") }}</div>
                            </span>
                            <Select
                                v-model="setting.closeAction"
                                class="w-40 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                            >
                                <SelectItem value="ask">{{ t("setting.closeAsk") }}</SelectItem>
                                <SelectItem value="minimize">{{ t("setting.closeMinimize") }}</SelectItem>
                                <SelectItem value="exit">{{ t("setting.closeExit") }}</SelectItem>
                            </Select>
                        </div>
                        <div
                            v-if="env.isApp"
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">{{ t("setting.winMaterial") }}</span>
                            <Select
                                v-model="setting.winMaterial"
                                class="w-40 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                                :placeholder="t('setting.winMaterial')"
                            >
                                <SelectItem v-for="th in MATERIALS" :key="th" :value="th">{{ th }}</SelectItem>
                            </Select>
                        </div>
                        <div
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">{{ t("setting.lang") }}</span>
                            <Select
                                v-model="setting.lang"
                                class="w-40 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                                :placeholder="t('setting.lang')"
                                @update:model-value="setting.setLang($event)"
                            >
                                <SelectItem v-for="lang in i18nLanguages" :key="lang.code" :value="lang.code">{{ lang.name }}</SelectItem>
                            </Select>
                        </div>
                        <div
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">{{ t("setting.uiScale") }}</span>
                            <div class="min-w-56">
                                <input
                                    :value="setting.uiScale"
                                    type="range"
                                    class="range range-secondary"
                                    min="0.8"
                                    max="1.5"
                                    step="0.1"
                                    @input="setting.uiScale = +($event.target as HTMLInputElement)!.value"
                                />
                                <div class="w-full flex justify-between text-xs px-1">
                                    <span
                                        v-for="i in 8"
                                        :key="i"
                                        class="cursor-pointer hover:text-secondary"
                                        :class="{ 'text-secondary': setting.uiScale.toFixed(1) === (0.7 + i / 10).toFixed(1) }"
                                        @click="setting.uiScale = +(0.7 + i / 10).toFixed(1)"
                                        >{{
                                            (0.7 + i / 10).toFixed(1)
                                        }}</span
                                    >
                                </div>
                            </div>
                        </div>
                        <div
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">
                                {{ t("setting.numberFormat") }}
                                <div class="text-xs text-base-content/50">{{ t("setting.numberFormatTip") }} · {{ numberFormatPreview }}</div>
                            </span>
                            <Select
                                v-model="setting.numberFormat"
                                class="w-44 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                                :placeholder="t('setting.numberFormat')"
                            >
                                <SelectItem v-for="style in NUMBER_FORMAT_STYLES" :key="style" :value="style">{{ t(NUMBER_FORMAT_STYLE_LABELS[style]) }}</SelectItem>
                            </Select>
                        </div>
                        <div
                            v-if="env.isApp"
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">
                                {{ t("setting.safeMode") }}
                                <div class="text-xs text-base-content/50">{{ t("setting.safeModeHint") }}</div>
                            </span>
                            <input
                                :checked="setting.safeMode"
                                type="checkbox"
                                class="toggle toggle-secondary"
                                @click.prevent="handleSafeModeToggle(!setting.safeMode)"
                            />
                        </div>
                        <div
                            v-if="env.isApp && !setting.safeMode"
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text"> {{ t("setting.initScriptHotkeysAtStartup") }} </span>
                            <input v-model="setting.initScriptHotkeysAtStartup" type="checkbox" class="toggle toggle-secondary" />
                        </div>
                        <div
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">
                                隐藏ID
                                <div class="text-xs text-base-content/50">开启后所有页面的 CopyID 组件不再显示</div>
                            </span>
                            <input v-model="setting.hideID" type="checkbox" class="toggle toggle-secondary" />
                        </div>
                    </div>
                </div>
            </section>

            <section data-scroll-section="sidebar" class="flex flex-col">
                <SectionHeader no-animate compact :title="t('setting.sidebar')" />
                <div
                    class="animate-ef-rise motion-reduce:animate-none rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm"
                    :style="{ animationDelay: '0.02s' }"
                >
                    <div class="flex flex-col gap-2">
                        <div class="text-xs text-base-content/50 px-0.5">{{ t("setting.sidebarTip") }}</div>
                        <div class="flex items-center justify-between gap-2 px-0.5">
                            <span class="text-xs font-medium text-base-content/70"
                                >{{ t("setting.sidebarItems") }} · {{ sidebarLayoutEntries.length }}</span
                            >
                            <button v-if="ui.isSidebarLayoutCustomized" class="btn btn-ghost btn-xs" @click="ui.resetSidebarLayout()">
                                {{ t("setting.sidebarReset") }}
                            </button>
                        </div>
                        <div
                            v-for="(item, index) in sidebarLayoutEntries"
                            :key="item.path"
                            class="flex items-center justify-between gap-2 rounded-xs border px-2.5 py-2"
                            :class="isSidebarLocked(item) ? 'border-base-content/10 bg-base-content/3' : 'border-primary/30 bg-primary/5'"
                        >
                            <span class="flex min-w-0 items-center gap-2">
                                <Icon v-if="item.icon" :icon="item.icon" class="size-4 shrink-0 text-primary" />
                                <span class="truncate text-sm font-medium">{{ t(`${item.name}.title`) }}</span>
                                <span v-if="isSidebarLocked(item)" class="badge badge-ghost badge-sm shrink-0">{{
                                    t("setting.sidebarLocked")
                                }}</span>
                            </span>
                            <span class="flex shrink-0 items-center gap-1">
                                <button
                                    class="btn btn-ghost btn-xs btn-square"
                                    :disabled="index === 0"
                                    :title="'↑'"
                                    @click="ui.moveSidebarPath(item.path, -1)"
                                >
                                    <Icon icon="ri:arrow-up-line" class="size-3.5" />
                                </button>
                                <button
                                    class="btn btn-ghost btn-xs btn-square"
                                    :disabled="index === sidebarLayoutEntries.length - 1"
                                    :title="'↓'"
                                    @click="ui.moveSidebarPath(item.path, 1)"
                                >
                                    <Icon icon="ri:arrow-down-line" class="size-3.5" />
                                </button>
                                <button
                                    v-if="!isSidebarLocked(item)"
                                    class="btn btn-ghost btn-xs btn-square text-error/70 hover:text-error"
                                    @click="ui.removeSidebarPath(item.path)"
                                >
                                    <Icon icon="ri:close-line" class="size-3.5" />
                                </button>
                            </span>
                        </div>
                        <div class="mt-1 px-0.5 text-xs font-medium text-base-content/70">{{ t("setting.sidebarAvailable") }}</div>
                        <div
                            v-for="item in sidebarCandidateEntries"
                            :key="item.path"
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="flex min-w-0 items-center gap-2">
                                <Icon v-if="item.icon" :icon="item.icon" class="size-4 shrink-0 text-base-content/60" />
                                <span class="min-w-0">
                                    <span class="block truncate text-sm">{{ t(`${item.name}.title`) }}</span>
                                    <span class="block truncate text-[0.6875rem] text-base-content/50">{{ t(`${item.name}.desc`) }}</span>
                                </span>
                            </span>
                            <button class="btn btn-sm btn-outline shrink-0" @click="ui.addSidebarPath(item.path)">
                                <Icon icon="ri:add-line" class="size-4" />
                            </button>
                        </div>
                    </div>
                </div>
            </section>

            <section v-if="env.isApp" data-scroll-section="skill-cd" class="flex flex-col">
                <SectionHeader no-animate compact :title="t('skill-cd-overlay.title')" />
                <div
                    class="animate-ef-rise motion-reduce:animate-none rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm"
                    :style="{ animationDelay: '0.03s' }"
                >
                    <div class="flex flex-col gap-2">
                        <div
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">
                                技能 CD 倒计时浮窗
                                <div class="text-xs text-base-content/50">
                                    原生 Win32 置顶浮窗(点击穿透、不抢焦点);可绑定任意多个按键的 CD,
                                    位置相对游戏窗口客户区百分比,详细设置见独立页面。
                                </div>
                                <div v-if="skillCdOverlayError" class="mt-0.5 text-xs text-error">
                                    {{ skillCdOverlayError }}
                                </div>
                            </span>
                            <div class="flex shrink-0 items-center gap-2">
                                <span v-if="skillCdOverlayBusy" class="loading loading-spinner loading-xs" />
                                <span
                                    v-else
                                    class="text-xs"
                                    :class="setting.skillCdOverlayRunning ? 'text-success' : 'text-base-content/40'"
                                    >{{
                                        setting.skillCdOverlayRunning ? "运行中" : "未运行"
                                    }}</span
                                >
                                <input
                                    type="checkbox"
                                    class="toggle toggle-secondary"
                                    :checked="setting.skillCdOverlay.enabled"
                                    :disabled="skillCdOverlayBusy"
                                    @change="toggleSkillCdOverlay(($event.target as HTMLInputElement).checked)"
                                />
                            </div>
                        </div>
                        <RouterLink
                            :to="{ name: 'skill-cd-overlay' }"
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2 transition-colors hover:border-primary/40 hover:bg-primary/5"
                        >
                            <span class="label-text">
                                按键 / 冷却 / 位置(拖拽调整)
                                <div class="text-xs text-base-content/50">
                                    已配置 {{ setting.skillCdOverlay.keys.length }} 个按键 · 锚点
                                    {{ setting.skillCdOverlay.anchorXPercent.toFixed(0) }}% ,
                                    {{ setting.skillCdOverlay.anchorYPercent.toFixed(0) }}%
                                </div>
                            </span>
                            <span class="btn btn-sm btn-outline">打开设置页</span>
                        </RouterLink>
                    </div>
                </div>
            </section>

            <section v-if="env.isApp" data-scroll-section="screen-bar" class="flex flex-col">
                <SectionHeader no-animate compact :title="t('screenBar.sectionTitle')" />
                <ScreenBarSetting />
            </section>

            <section v-if="env.isApp" data-scroll-section="desktop-clone" class="flex flex-col">
                <SectionHeader no-animate compact :title="t('desktop_clone.section_title')" />
                <DesktopCloneSetting />
            </section>

            <section v-if="env.isApp" data-scroll-section="afk-support" class="flex flex-col">
                <SectionHeader no-animate compact :title="t('afk-support.title')" />
                <AfkSupportSetting />
            </section>

            <section v-if="env.isApp" data-scroll-section="lan-sync" class="flex flex-col">
                <SectionHeader no-animate compact :title="t('setting.lanSync')" />
                <div
                    class="animate-ef-rise motion-reduce:animate-none rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm"
                    :style="{ animationDelay: '0.03s' }"
                >
                    <div class="flex flex-col gap-2">
                        <!-- 主开关 -->
                        <div
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">
                                {{ t("setting.lanSync") }}
                                <div class="text-xs text-base-content/50">{{ t("setting.lanSyncDesc") }}</div>
                                <div v-if="lanSync.lastError" class="mt-0.5 text-xs text-error">
                                    {{ lanSync.lastError }}
                                </div>
                            </span>
                            <div class="flex shrink-0 items-center gap-2">
                                <span v-if="lanSync.busy" class="loading loading-spinner loading-xs" />
                                <span v-else class="text-xs" :class="lanSync.running ? 'text-success' : 'text-base-content/40'">
                                    {{ lanSync.running ? t("setting.lanSyncRunning") : t("setting.lanSyncStopped") }}
                                </span>
                                <input
                                    type="checkbox"
                                    class="toggle toggle-secondary"
                                    :checked="lanSync.running"
                                    :disabled="lanSync.busy"
                                    @change="onLanSyncToggle"
                                />
                            </div>
                        </div>

                        <!-- 可信网络确认 -->
                        <label
                            class="flex cursor-pointer items-center gap-2.5 rounded-xs border px-2.5 py-2 transition-colors"
                            :class="
                                    lanSync.trustedConfirmed
                                        ? 'border-base-content/10 bg-base-content/3'
                                        : 'border-warning/40 bg-warning/5'
                                "
                        >
                            <input
                                v-model="lanSync.trustedConfirmed"
                                type="checkbox"
                                class="checkbox checkbox-secondary checkbox-sm"
                                @change="lanSync.setTrustedConfirmed(($event.target as HTMLInputElement).checked)"
                            />
                            <span class="text-xs leading-relaxed text-base-content/70">
                                {{ t("setting.lanSyncTrustedConfirm") }}
                            </span>
                        </label>

                        <!-- 运行中面板：地址 / 已配对设备 -->
                        <template v-if="lanSync.running && lanSync.status">
                            <div
                                class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                            >
                                <span class="label-text">{{ t("setting.lanSyncAddress") }}</span>
                                <span class="font-mono text-xs text-base-content/70">
                                    https://{{ lanSync.status.address }}:{{ lanSync.status.httpsPort || LAN_SYNC_HTTPS_PORT }}
                                </span>
                            </div>

                            <div class="rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2">
                                <div class="label-text mb-1.5">{{ t("setting.lanSyncDevices") }}</div>
                                <p v-if="lanSync.status.devices.length === 0" class="text-xs text-base-content/50">
                                    {{ t("setting.lanSyncNoDevices") }}
                                </p>
                                <div v-else class="flex flex-col gap-1">
                                    <div
                                        v-for="device in lanSync.status.devices"
                                        :key="device.token"
                                        class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-100/60 px-2 py-1.5"
                                    >
                                        <span class="flex min-w-0 items-center gap-2 text-xs">
                                            <Icon icon="ri:login-box-line" class="size-3.5 shrink-0 text-base-content/50" />
                                            <span class="truncate font-medium">{{ device.deviceName }}</span>
                                        </span>
                                        <button
                                            type="button"
                                            class="inline-flex h-6 w-6 shrink-0 cursor-pointer items-center justify-center rounded-xs text-error/70 transition-colors hover:bg-error/10 hover:text-error active:scale-[0.97]"
                                            :title="t('setting.lanSyncRemoveDevice')"
                                            @click="lanSync.removeDevice(device.token)"
                                        >
                                            <Icon icon="ri:delete-bin-line" class="size-3.5" />
                                        </button>
                                    </div>
                                </div>
                                <p class="mt-1.5 text-xs text-base-content/50">
                                    {{ t("setting.lanSyncPairTip") }}
                                    {{ t("setting.lanSyncHint") }}
                                </p>
                            </div>
                        </template>
                    </div>
                </div>
            </section>

            <section v-if="supportsMemClean" data-scroll-section="mem-clean" class="flex flex-col">
                <SectionHeader no-animate compact :title="t('setting.memCleanTitle')" />
                <div
                    class="animate-ef-rise motion-reduce:animate-none rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm"
                    :style="{ animationDelay: '0.03s' }"
                >
                    <div class="flex flex-col gap-2">
                        <!-- 自动清理总开关 -->
                        <div
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">
                                {{ t("setting.memCleanAuto") }}
                                <div class="text-xs text-base-content/50">{{ t("setting.memCleanDesc") }}</div>
                            </span>
                            <div class="flex shrink-0 items-center gap-2">
                                <span v-if="setting.memCleanBusy" class="loading loading-spinner loading-xs" />
                                <!-- 保持常挂载：定时清理在开关获焦时启动也不会卸载控件，避免键盘焦点丢失 -->
                                <input
                                    type="checkbox"
                                    class="toggle toggle-secondary"
                                    :checked="setting.memCleanEnabled"
                                    :disabled="setting.memCleanBusy"
                                    :aria-label="t('setting.memCleanAuto')"
                                    @change="onMemCleanToggle"
                                />
                            </div>
                        </div>

                        <!-- 清理间隔 -->
                        <div
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">
                                {{ t("setting.memCleanInterval") }}
                                <div class="text-xs text-base-content/50">{{ t("setting.memCleanIntervalDesc") }}</div>
                            </span>
                            <DragNumberInput
                                v-model="setting.memCleanIntervalMin"
                                :min="MEM_CLEAN_MIN_INTERVAL_MIN"
                                :max="MEM_CLEAN_MAX_INTERVAL_MIN"
                                :step="1"
                                :precision="0"
                                suffix="min"
                                :aria-label="t('setting.memCleanInterval')"
                                @change="setting.setMemCleanInterval"
                            />
                        </div>

                        <!-- 当前游戏内存占用：折线图 + 实时值 -->
                        <div
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text min-w-0">
                                {{ t("setting.memCleanUsage") }}
                                <div class="text-xs text-base-content/50">{{ t("setting.memCleanUsageDesc") }}</div>
                            </span>
                            <div class="flex shrink-0 items-center gap-2.5">
                                <svg
                                    v-if="setting.memCleanUsageRunning && memCleanUsagePoints"
                                    viewBox="0 0 96 28"
                                    class="h-7 w-24 overflow-visible"
                                    aria-hidden="true"
                                >
                                    <polyline
                                        :points="memCleanUsagePoints"
                                        fill="none"
                                        stroke="currentColor"
                                        stroke-width="1.5"
                                        stroke-linejoin="round"
                                        stroke-linecap="round"
                                        class="text-primary"
                                    />
                                    <circle
                                        v-if="memCleanUsageLastPoint"
                                        :cx="memCleanUsageLastPoint[0]"
                                        :cy="memCleanUsageLastPoint[1]"
                                        r="1.8"
                                        class="fill-primary"
                                    />
                                </svg>
                                <span class="text-sm" :class="setting.memCleanUsageRunning ? 'text-base-content' : 'text-base-content/40'">
                                    {{ memCleanUsageText }}
                                </span>
                            </div>
                        </div>

                        <!-- 触发阈值 -->
                        <div
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">
                                {{ t("setting.memCleanThreshold") }}
                                <div class="text-xs text-base-content/50">{{ t("setting.memCleanThresholdDesc") }}</div>
                            </span>
                            <DragNumberInput
                                v-model="setting.memCleanThresholdMb"
                                :min="0"
                                :max="MEM_CLEAN_MAX_THRESHOLD_MB"
                                :step="256"
                                :precision="0"
                                suffix="MB"
                                :aria-label="t('setting.memCleanThreshold')"
                                @change="setting.setMemCleanThreshold"
                            />
                        </div>

                        <!-- 立即清理与上次结果 -->
                        <div
                            class="flex items-start justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text min-w-0">
                                {{ t("setting.memCleanLastResult") }}
                                <div class="wrap-break-word text-xs text-base-content/50">{{ memCleanSummary }}</div>
                            </span>
                            <div class="flex shrink-0 items-center gap-2">
                                <button
                                    v-if="setting.memCleanNeedsElevation"
                                    type="button"
                                    class="btn btn-sm btn-warning"
                                    @click="setting.runMemCleanAsAdmin()"
                                >
                                    {{ t("setting.memCleanRunAsAdmin") }}
                                </button>
                                <button
                                    type="button"
                                    class="btn btn-sm btn-outline"
                                    :disabled="setting.memCleanBusy"
                                    @click="setting.trimMemoryNow()"
                                >
                                    <span v-if="setting.memCleanBusy" class="loading loading-spinner loading-xs" />
                                    {{ t("setting.memCleanRunNow") }}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            </section>

            <section data-scroll-section="data-pack" class="flex flex-col">
                <SectionHeader no-animate compact :title="t('setting.dataPackManagement')" />
                <div
                    class="animate-ef-rise motion-reduce:animate-none rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm"
                    :style="{ animationDelay: '0.05s' }"
                >
                    <div class="rounded-xs border border-base-content/10 bg-base-content/3 p-2.5">
                        <div class="flex flex-wrap items-center gap-2">
                            <Select
                                v-model="dataPackSourceKind"
                                class="w-40 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                                @update:model-value="saveSourceKind($event as DataPackSourceKind)"
                            >
                                <SelectItem value="auto">{{ t("setting.autoSource") }}</SelectItem>
                                <SelectItem value="official">{{ t("setting.officialSource") }}</SelectItem>
                                <SelectItem value="mirror">{{ t("setting.mirrorSource") }}</SelectItem>
                                <SelectItem value="custom">{{ t("setting.customSource") }}</SelectItem>
                            </Select>
                            <input
                                v-if="dataPackSourceKind === 'custom'"
                                v-model="dataPackSourceBaseUrl"
                                type="text"
                                class="min-w-40 flex-1 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                                :placeholder="t('setting.dataPackSourceAddress')"
                                @input="saveSourceBaseUrl()"
                            />
                            <div
                                v-else
                                class="min-w-40 flex-1 truncate rounded-none border-b border-base-content/20 px-0.5 pb-1 text-[0.8125rem] text-base-content/70"
                                :title="builtinSourceDisplay"
                            >
                                {{ builtinSourceDisplay }}
                            </div>
                            <button class="btn btn-sm" @click="importDataPack">{{ t("achievement.import") }}</button>
                            <button
                                class="btn btn-sm"
                                :disabled="isCleaningDataPackVersions || inactiveDataPackVersions.length === 0"
                                @click="cleanInactiveDataPackVersions"
                            >
                                <span v-if="isCleaningDataPackVersions" class="loading loading-spinner loading-xs" />
                                {{ t("setting.cleanInactiveDataPacks") }}
                            </button>
                            <button class="btn btn-sm btn-error" :disabled="isClearingDataPackStorage" @click="clearDataPackStorage">
                                清空
                            </button>
                        </div>
                    </div>

                    <!-- 图片缓存：常驻展示当前图片包加载状态，下载进度也在这里 -->
                    <div v-if="env.isApp" class="mt-2 rounded-xs border border-base-content/10 bg-base-content/3 px-3 py-2.5">
                        <div class="flex items-center justify-between gap-2">
                            <div class="flex min-w-0 items-center gap-2 text-xs text-base-content/60">
                                <Icon icon="ri:image-2-line" class="size-3.5 shrink-0" />
                                <span class="truncate">{{ t("setting.imgsCacheTitle") }}</span>
                            </div>
                            <div class="flex shrink-0 items-center gap-1.5">
                                <button
                                    type="button"
                                    class="btn btn-ghost btn-xs"
                                    :disabled="isLoadingImgsCacheStatus || isClearingImgsCache"
                                    @click="refreshImgsCacheStatus"
                                >
                                    <span v-if="isLoadingImgsCacheStatus" class="loading loading-spinner loading-xs" />
                                    {{ t("setting.refresh") }}
                                </button>
                                <button
                                    type="button"
                                    class="btn btn-error btn-xs"
                                    :disabled="isClearingImgsCache || imgsDownloadState.active"
                                    @click="clearImgsCacheWithConfirm"
                                >
                                    {{ t("setting.imgsCacheClear") }}
                                </button>
                            </div>
                        </div>
                        <div class="mt-1.5 flex items-center gap-1.5 text-[0.6875rem] text-base-content/60">
                            <span class="size-1.5 shrink-0 rounded-full" :class="imgsCacheStateDotClass" />
                            <span>{{ imgsCacheStateLabel }}</span>
                        </div>
                        <div v-if="imgsCacheDetailLabel" class="mt-0.5 text-[0.6875rem] text-base-content/50">{{ imgsCacheDetailLabel }}</div>

                        <div v-if="imgsDownloadState.active || imgsDownloadState.total > 0" class="mt-2">
                            <div class="flex items-center justify-between gap-2 text-xs text-base-content/70">
                                <span>{{ imgsDownloadProgressLabel }}</span>
                                <span class="font-orbitron text-[0.8125rem] font-semibold text-primary"> {{ imgsDownloadProgressValue }}% </span>
                            </div>
                            <div
                                v-if="imgsDownloadState.stage === 'pack-current' && imgsDownloadState.packTotal > 1"
                                class="mt-1 text-[0.6875rem] text-base-content/55"
                            >
                                包({{ imgsDownloadState.packCompleted }}/{{ imgsDownloadState.packTotal }})
                                {{ imgsDownloadState.version }} · {{ imgsDownloadState.currentPackFiles }} 张 ·
                                {{
                                    imgsDownloadState.bytesTotal > 0
                                        ? `${formatSize.format(imgsDownloadState.bytesTotal / 1024 / 1024)} MB`
                                        : "--"
                                }}
                                ·
                                {{
                                    imgsDownloadState.speedBps > 0
                                        ? `${formatSize.format(imgsDownloadState.speedBps / 1024 / 1024)} MB/s`
                                        : "0 MB/s"
                                }}
                            </div>
                            <div v-else class="mt-1 text-[0.6875rem] text-base-content/50">{{ imgsDownloadSummary }}</div>
                            <progress class="progress progress-primary w-full mt-2" :value="imgsDownloadProgressValue" max="100" />
                        </div>
                    </div>

                    <div class="mt-3 mb-2 flex items-center justify-between gap-2">
                        <div class="text-xs text-base-content/60">{{ t("setting.versionList") }}</div>
                        <button class="btn btn-ghost btn-xs" :disabled="dataPack.isBootstrapping" @click="refreshDataPackVersions">
                            {{ t("setting.refresh") }}
                        </button>
                    </div>

                    <div>
                        <div
                            v-if="dataPackVersions.length === 0"
                            class="rounded-xs border border-base-content/10 bg-base-content/3 px-3 py-6 text-sm text-base-content/60 text-center"
                        >
                            {{ t("setting.noAvailableVersions") }}
                        </div>
                        <div v-else class="flex flex-col gap-2">
                            <div
                                v-for="version in pagedDataPackVersions"
                                :key="version.version"
                                class="rounded-xs border bg-base-content/3 px-3 py-3 flex flex-col gap-3 transition-colors duration-200 sm:flex-row sm:items-center sm:justify-between"
                                :class="[
                                        isCurrentDataPackVersion(version.version) ? 'border-primary/70' : 'border-base-content/10',
                                        { 'opacity-80': isDownloadedVersion(version.version) },
                                    ]"
                                :draggable="isDownloadedVersion(version.version)"
                                @dragstart="onVersionDragStart($event, version.version)"
                                @dragend="onVersionDragEnd(version.version)"
                            >
                                <div class="min-w-0 flex-1">
                                    <div class="flex items-center gap-2 flex-wrap">
                                        <div class="font-medium break-all">{{ getVersionLabel(version.version) }}</div>
                                        <span
                                            v-if="isCurrentDataPackVersion(version.version)"
                                            class="rounded-xs border border-primary/30 bg-primary/10 px-2 py-0.5 text-[0.6875rem] font-medium text-primary"
                                            >{{
                                                t("setting.current")
                                            }}</span
                                        >
                                        <span
                                            v-else-if="isDownloadedVersion(version.version)"
                                            class="rounded-xs border border-success/30 bg-success/10 px-2 py-0.5 text-[0.6875rem] font-medium text-success"
                                            >{{
                                                t("setting.downloaded")
                                            }}</span
                                        >
                                        <span
                                            v-if="!isDataPackVersionCompatible(version)"
                                            class="rounded-xs border border-warning/30 bg-warning/10 px-2 py-0.5 text-[0.6875rem] font-medium text-warning"
                                        >
                                            {{ t("setting.dataPackRequiresAppUpdate") }}
                                        </span>
                                    </div>
                                    <div class="text-xs text-base-content/60">
                                        <span>{{ formatVersionDate(version.builtAt) }}</span>
                                        <span class="mx-2">·</span>
                                        <span>{{ version.notes || t("setting.noDescription") }}</span>
                                    </div>
                                </div>
                                <div class="sm:w-48">
                                    <div
                                        v-if="dataPack.isDownloading && dataPack.downloadingVersion === version.version"
                                        class="w-full flex flex-col gap-1"
                                    >
                                        <progress
                                            class="progress progress-primary w-full"
                                            :value="Math.round(dataPack.downloadProgress * 100)"
                                            max="100"
                                        />
                                        <div class="font-orbitron text-[0.8125rem] font-semibold text-primary text-right">
                                            {{ Math.round(dataPack.downloadProgress * 100) }}%
                                        </div>
                                    </div>
                                    <div v-else-if="isDownloadedVersion(version.version)" class="flex gap-2">
                                        <button class="btn btn-error btn-sm flex-1" @click="uninstallDataPackVersion(version.version)">
                                            {{ t("setting.uninstall") }}
                                        </button>
                                        <button
                                            class="btn btn-primary btn-sm flex-1"
                                            :disabled="isCurrentDataPackVersion(version.version)"
                                            @click="useDataPackVersion(version.version)"
                                        >
                                            {{ t("setting.use") }}
                                        </button>
                                    </div>
                                    <button
                                        v-else
                                        class="btn btn-primary btn-sm w-full"
                                        :disabled="dataPack.isDownloading || !isDataPackVersionCompatible(version)"
                                        :title="isDataPackVersionCompatible(version) ? undefined : t('setting.dataPackRequiresAppUpdate')"
                                        @click="downloadDataPack(version.version)"
                                    >
                                        {{ t("setting.download") }}
                                    </button>
                                </div>
                            </div>
                        </div>
                        <!-- 分页条：超过一页时展示 -->
                        <div v-if="dataPackTotalPages > 1" class="mt-3 flex items-center justify-center gap-1.5">
                            <button
                                type="button"
                                class="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-xs border transition-colors duration-150 active:scale-[0.97]"
                                :class="
                                        currentDataPackPage === 1
                                            ? 'pointer-events-none border-base-content/10 text-base-content/30'
                                            : 'border-base-content/20 text-base-content/60 hover:border-primary/60 hover:text-primary'
                                    "
                                :aria-label="'上一页'"
                                @click="gotoDataPackPage(currentDataPackPage - 1)"
                            >
                                <Icon icon="ri:arrow-left-line" class="size-3.5" />
                            </button>
                            <button
                                v-for="n in dataPackTotalPages"
                                :key="n"
                                type="button"
                                class="inline-flex h-6 min-w-6 cursor-pointer items-center justify-center rounded-xs border px-1.5 font-mono text-[0.6875rem] tabular-nums transition-colors duration-150 active:scale-[0.97]"
                                :class="
                                        currentDataPackPage === n
                                            ? 'border-primary bg-primary font-semibold text-primary-content'
                                            : 'border-base-content/20 text-base-content/60 hover:border-primary/60 hover:text-primary'
                                    "
                                @click="gotoDataPackPage(n)"
                            >
                                {{ n }}
                            </button>
                            <button
                                type="button"
                                class="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-xs border transition-colors duration-150 active:scale-[0.97]"
                                :class="
                                        currentDataPackPage === dataPackTotalPages
                                            ? 'pointer-events-none border-base-content/10 text-base-content/30'
                                            : 'border-base-content/20 text-base-content/60 hover:border-primary/60 hover:text-primary'
                                    "
                                :aria-label="'下一页'"
                                @click="gotoDataPackPage(currentDataPackPage + 1)"
                            >
                                <Icon icon="ri:arrow-right-line" class="size-3.5" />
                            </button>
                        </div>
                    </div>
                    <div v-if="dataPackVersions.length > 0" class="mt-2 text-center text-[0.6875rem] text-base-content/45">
                        共
                        <b class="font-orbitron text-[0.8125rem] font-semibold text-primary tabular-nums">{{ dataPackVersions.length }}</b>
                        个版本 · 第 {{ currentDataPackPage }}/{{ dataPackTotalPages }} 页
                    </div>
                    <input ref="dataPackFileInput" type="file" accept=".zip" class="hidden" @change="onImportFileChange" />
                </div>
            </section>

            <section data-scroll-section="account" class="flex flex-col">
                <SectionHeader no-animate compact :title="t('setting.account')" />
                <div
                    class="animate-ef-rise motion-reduce:animate-none rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm"
                    :style="{ animationDelay: '0.1s' }"
                >
                    <DOBAccountSetting />
                </div>
            </section>

            <section data-scroll-section="story" class="flex flex-col">
                <SectionHeader no-animate compact :title="t('setting.storyText')" />
                <div
                    class="animate-ef-rise motion-reduce:animate-none rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm"
                    :style="{ animationDelay: '0.15s' }"
                >
                    <div class="flex flex-col gap-2">
                        <div
                            class="flex items-center justify-between gap-4 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">{{ t("setting.protagonistName1") }}</span>
                            <input
                                v-model="setting.protagonistName1"
                                type="text"
                                class="w-64 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                            />
                        </div>
                        <div
                            class="flex items-center justify-between gap-4 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">{{ t("setting.protagonistGender1") }}</span>
                            <Select
                                v-model="setting.protagonistGender"
                                class="w-64 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                            >
                                <SelectItem value="female">{{ t("setting.female") }}</SelectItem>
                                <SelectItem value="male">{{ t("setting.male") }}</SelectItem>
                            </Select>
                        </div>
                        <div
                            class="flex items-center justify-between gap-4 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">{{ t("setting.protagonistName2") }}</span>
                            <input
                                v-model="setting.protagonistName2"
                                type="text"
                                class="w-64 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                            />
                        </div>
                        <div
                            class="flex items-center justify-between gap-4 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">{{ t("setting.protagonistGender2") }}</span>
                            <Select
                                v-model="setting.protagonistGender2"
                                class="w-64 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                            >
                                <SelectItem value="female">{{ t("setting.female") }}</SelectItem>
                                <SelectItem value="male">{{ t("setting.male") }}</SelectItem>
                            </Select>
                        </div>
                    </div>
                </div>
            </section>

            <section data-scroll-section="ai" class="flex flex-col">
                <SectionHeader no-animate compact :title="t('setting.ai')" />
                <div
                    class="animate-ef-rise motion-reduce:animate-none rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm"
                    :style="{ animationDelay: '0.18s' }"
                >
                    <div class="flex flex-col gap-2">
                        <div
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">
                                {{ t("setting.showAIChat") }}
                                <div class="text-xs text-base-content/50">{{ t("setting.showAIChatTip") }}</div>
                            </span>
                            <input v-model="setting.showAIChat" type="checkbox" class="toggle toggle-secondary" />
                        </div>
                        <div
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">
                                {{ t("setting.aiCustomModel") }}
                                <div class="text-xs text-base-content/50">{{ t("setting.aiCustomModelTip") }}</div>
                            </span>
                            <input v-model="setting.aiCustomModel" type="checkbox" class="toggle toggle-secondary" />
                        </div>
                        <div v-if="setting.aiCustomModel" class="animate-ef-rise motion-reduce:animate-none flex flex-col gap-2">
                            <div
                                class="flex items-center justify-between gap-4 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                            >
                                <span class="label-text">
                                    {{ t("setting.aiProvider") }}
                                    <div class="text-xs text-base-content/50">{{ t("setting.aiProviderTip") }}</div>
                                </span>
                                <Select
                                    v-model="selectedAiProviderId"
                                    :placeholder="t('setting.aiProviderPlaceholder')"
                                    class="w-64 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                                >
                                    <template v-for="(group, index) in aiProviderGroups" :key="group.key">
                                        <SelectSeparator v-if="index > 0" />
                                        <SelectLabel class="p-2 text-sm font-semibold text-primary">{{ group.label }}</SelectLabel>
                                        <SelectGroup>
                                            <SelectItem v-for="preset in group.presets" :key="preset.id" :value="preset.id">
                                                {{ preset.name }}
                                            </SelectItem>
                                        </SelectGroup>
                                    </template>
                                </Select>
                            </div>
                            <div
                                v-if="matchedAiProvider?.local"
                                class="rounded-xs border border-primary/20 bg-primary/5 px-2.5 py-2 text-xs leading-relaxed text-base-content/60"
                            >
                                {{ t("setting.aiLocalGatewayTip") }}
                            </div>
                            <div
                                class="flex items-center justify-between gap-4 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                            >
                                <span class="label-text">{{ t("setting.aiBaseUrl") }}</span>
                                <input
                                    v-model="setting.aiBaseUrl"
                                    type="text"
                                    class="w-64 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                                    placeholder="https://api.openai.com/v1"
                                />
                            </div>
                            <div
                                class="flex items-center justify-between gap-4 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                            >
                                <span class="label-text">{{ t("setting.aiApiKey") }}</span>
                                <div class="flex w-64 items-center gap-1">
                                    <input
                                        v-model="setting.aiApiKey"
                                        :type="aiApiKeyVisible ? 'text' : 'password'"
                                        autocomplete="off"
                                        spellcheck="false"
                                        class="min-w-0 grow rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                                        placeholder="sk-xxxxxxxxxxxxxxxx"
                                    />
                                    <button
                                        type="button"
                                        class="btn btn-ghost btn-xs h-6 min-h-0 w-6 shrink-0 p-0 text-base-content/50"
                                        :title="t('setting.aiApiKeyToggle')"
                                        :aria-label="t('setting.aiApiKeyToggle')"
                                        @click="aiApiKeyVisible = !aiApiKeyVisible"
                                    >
                                        <Icon
                                            :icon="aiApiKeyVisible ? 'ri:eye-off-line' : 'ri:eye-line'"
                                            class="size-3.5"
                                        />
                                    </button>
                                </div>
                            </div>
                            <div
                                class="flex items-center justify-between gap-4 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                            >
                                <span class="label-text">{{ t("setting.aiModelName") }}</span>
                                <AiModelPicker
                                    v-model="setting.aiModelName"
                                    :models="aiModels"
                                    :loading="aiModelsBusy"
                                    :placeholder="t('setting.aiModelPlaceholder')"
                                    class="w-64"
                                    @refresh="refreshAiModels"
                                />
                            </div>
                            <div class="flex items-center justify-between gap-2 px-1 text-xs text-base-content/45">
                                <span>{{ aiModelsStatus }}</span>
                                <button
                                    type="button"
                                    class="btn btn-ghost btn-xs h-6 min-h-0 gap-1 px-1.5 text-[0.6875rem]"
                                    :disabled="aiModelsBusy"
                                    @click="refreshAiModels"
                                >
                                    <Icon
                                        icon="ri:refresh-line"
                                        class="size-3.5"
                                        :class="aiModelsBusy ? 'animate-spin' : ''"
                                    />
                                    {{ t("setting.aiFetchModels") }}
                                </button>
                            </div>
                            <div
                                class="flex items-center justify-between gap-4 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                            >
                                <span class="label-text">{{ t("setting.aiReasoningEffort") }}</span>
                                <AiOptionPicker
                                    v-model="setting.aiReasoningEffort"
                                    :options="aiReasoningEffortOptions"
                                    :placeholder="t('setting.aiReasoningEffortDefault')"
                                    :empty-text="t('setting.aiReasoningEffortEmpty')"
                                    :default-label="t('setting.aiReasoningEffortDefault')"
                                    class="w-64"
                                />
                            </div>
                            <div
                                class="flex items-center justify-between gap-4 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                            >
                                <span class="label-text">{{ t("setting.aiContextWindow") }}</span>
                                <input
                                    v-model="setting.aiContextWindow"
                                    type="text"
                                    spellcheck="false"
                                    autocomplete="off"
                                    class="w-64 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 font-orbitron text-[0.8125rem] tabular-nums text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                                    :placeholder="aiContextWindowPlaceholder"
                                />
                            </div>
                            <div
                                class="flex items-center justify-between gap-4 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                            >
                                <span class="label-text">{{ t("setting.aiMaxTokens") }}</span>
                                <input
                                    v-model="setting.aiMaxTokens"
                                    type="text"
                                    spellcheck="false"
                                    autocomplete="off"
                                    class="w-64 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 font-orbitron text-[0.8125rem] tabular-nums text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                                    :placeholder="aiMaxTokensPlaceholder"
                                />
                            </div>
                            <div
                                class="flex items-center justify-between gap-4 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                            >
                                <span class="label-text">{{ t("setting.aiTestConnection") }}</span>
                                <button class="btn btn-sm btn-secondary w-64" :disabled="aiTestBusy" @click="testAiConnection">
                                    <span v-if="aiTestBusy" class="loading loading-spinner loading-xs" />
                                    {{ t("setting.aiTestConnection") }}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            </section>

            <section data-scroll-section="other" class="flex flex-col">
                <SectionHeader no-animate compact :title="t('setting.other')" />
                <div
                    class="animate-ef-rise motion-reduce:animate-none rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm"
                    :style="{ animationDelay: '0.2s' }"
                >
                    <div class="flex flex-col gap-2">
                        <div
                            v-if="env.isApp"
                            class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2"
                        >
                            <span class="label-text">
                                {{ t("setting.diagnostics") }}
                                <div class="text-xs text-base-content/50">{{ t("setting.diagnosticsTip") }}</div>
                            </span>
                            <div class="btn btn-secondary w-40" @click="diagnosticsOpen = true">
                                {{ t("setting.diagnosticsOpen") }}
                            </div>
                        </div>
                        <div class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2">
                            <span class="label-text">
                                {{ t("setting.reset") }}
                                <div class="text-xs text-base-content/50">{{ t("setting.resetTip") }}</div>
                            </span>
                            <div class="btn btn-secondary w-40" :disabled="isResettingStorage" @click="openResetConfirmDialog">
                                <span v-if="isResettingStorage" class="loading loading-spinner loading-xs"></span>
                                {{ t("setting.confirm") }}
                            </div>
                        </div>
                    </div>
                </div>
            </section>
        </div>
    </ScrollSpyLayout>

    <DiagnosticsDialog v-if="diagnosticsOpen" v-model="diagnosticsOpen" />
    <SafeModeQuizDialog v-model="safeModeQuizOpen" @passed="onSafeModeQuizPassed" @cancelled="onSafeModeQuizCancelled" />
</template>
