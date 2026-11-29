<script setup lang="ts">
import { openUrl } from "@tauri-apps/plugin-opener"
import { useLocalStorage } from "@vueuse/core"
import { useTranslation } from "i18next-vue"
import { computed, onMounted, ref, watch } from "vue"
import { useRoute, useRouter } from "vue-router"
import { checkUpdate, downloadAndInstallFullUpdate, downloadAndInstallUpdate } from "@/api/update"
import { env } from "@/env"
import { useDataPackStore } from "@/store/dataPack"
import { useUIStore } from "@/store/ui"
import { dataPackBootstrapLoading, isDataPackRewriteDisabled } from "@/utils/data-pack/data-pack-bridge"
import { isDataPackMajorSupported } from "@/utils/data-pack/data-pack-format"
import pg from "../../package.json"

const router = useRouter()
const route = useRoute()
const ui = useUIStore()
const dataPack = useDataPackStore()
/** 界面文案取词：用 useTranslation 的 t 才会随语言切换重算 */
const { t } = useTranslation()

const searchParams = new URLSearchParams(window.location.search)
const hideUpdateInfo = searchParams.get("hideUpdateInfo") === "1"

// DISABLE_REWRITE=1 时不注册数据回填绑定，不会真正缺包，禁用数据包弹窗。
const isRewriteDisabled = isDataPackRewriteDisabled()

// 当前页面是否需要数据包：路由 meta.requireData === false 时（如脚本页面）不依赖数据包，
// 跳过数据包更新/安装弹窗，默认值为 true（需要数据包）。
const dataRequired = computed(() => route.meta.requireData !== false)

// ---------- 应用更新 ----------
const updateProgress = ref(0)
const appUpdateChecked = ref(false)

const versions = ref<{ version: string; msg: string }[]>([])
let versionsPromise: Promise<void> | null = null
const lastPopupVersion = useLocalStorage("lastPopupVersion", "v0.0.0")
const currentVersion = `v${pg.version}`

// ---------- 数据包 ----------
const dataPackChecked = ref(false)
const lastApply = useLocalStorage("datapack.lastApply", 0)

// 远端列表会带出当前应用读不了的版本（设置页置灰展示）；自动更新只取受支持的最新版本
const latestVersionInfo = computed(() => {
    const status = dataPack.status
    if (!status) {
        return null
    }
    return status.remote ?? status.versions.find(item => isDataPackMajorSupported(item.major, item.version)) ?? null
})
const latestVersion = computed(() => latestVersionInfo.value?.version || "")
const latestNotes = computed(() => latestVersionInfo.value?.notes?.trim() || "")
const currentPackVersion = computed(() => dataPack.status?.version || "")
const isReady = computed(() => Boolean(dataPack.status?.ready))
const hasNewPack = computed(() => {
    const latest = latestVersionInfo.value
    const current = dataPack.status?.version
    if (!latest || !current || latest.version === current) {
        return false
    }

    const latestUpdatedAt = Date.parse(latest.builtAt)
    return Number.isFinite(latestUpdatedAt) && latestUpdatedAt > lastApply.value
})

// ---------- 流程编排：应用更新 -> 数据包 -> 更新日志 ----------
type Step =
    | { kind: "app-new-version"; version: string; body: string; requiresFullInstall: boolean; installerUrl?: string }
    | { kind: "app-update" }
    | { kind: "pack-install"; version: string; notes: string }
    | { kind: "pack-update"; from: string; to: string; notes: string }
    | { kind: "pack-progress" }
    | { kind: "changelog" }
    | { kind: "idle" }

const step = ref<Step>({ kind: "idle" })
const dialogOpen = ref(false)

const isBusy = computed(() => step.value.kind === "app-update" || step.value.kind === "pack-progress")

const appNewVersion = computed(() => (step.value.kind === "app-new-version" ? step.value.version : ""))
const appNewBody = computed(() => (step.value.kind === "app-new-version" ? step.value.body : ""))
const appNewRequiresFullInstall = computed(() =>
    step.value.kind === "app-new-version" ? step.value.requiresFullInstall : false
)

/**
 * 应用更新说明条目：将 release body 按逗号/换行切分为列表项（与更新日志版本说明展示一致）。
 */
const appNewNotes = computed(() =>
    appNewBody.value
        .split(/[，,]+|\n+/)
        .map(part => part.trim())
        .filter(Boolean)
)
const packStepVersion = computed(() =>
    step.value.kind === "pack-install" ? step.value.version : step.value.kind === "pack-update" ? step.value.to : ""
)
const packStepFrom = computed(() => (step.value.kind === "pack-update" ? step.value.from : ""))
const packStepNotes = computed(() => (step.value.kind === "pack-install" || step.value.kind === "pack-update" ? step.value.notes : ""))

const dialogTitle = computed(() => {
    switch (step.value.kind) {
        case "app-new-version":
            return t("updater.newVersionTitle")
        case "app-update":
            return t("updater.updating")
        case "pack-install":
            return t("startup-modal.pack_install_title")
        case "pack-update":
            return t("startup-modal.pack_update_title")
        case "pack-progress":
            return t("startup-modal.pack_download_title")
        case "changelog":
            return t("home.update_log")
        default:
            return ""
    }
})

function openStep(next: Step): void {
    step.value = next
    dialogOpen.value = true
}

function closeDialog(): void {
    dialogOpen.value = false
    step.value = { kind: "idle" }
}

function handleDismiss(): void {
    if (isBusy.value) {
        return
    }
    switch (step.value.kind) {
        case "app-new-version":
            skipAppUpdate()
            break
        case "pack-install":
        case "pack-update":
            dismissPack()
            break
        case "changelog":
            finishChangelog()
            break
        default:
            closeDialog()
    }
}

// 版本比较
function compareVersions(v1: string, v2: string): number {
    const parts1 = v1.replace("v", "").split(".").map(Number)
    const parts2 = v2.replace("v", "").split(".").map(Number)

    for (let i = 0; i < Math.max(parts1.length, parts2.length); i++) {
        const p1 = parts1[i] || 0
        const p2 = parts2[i] || 0
        if (p1 > p2) return 1
        if (p1 < p2) return -1
    }
    return 0
}

async function fetchVersions() {
    try {
        const response = await fetch("/versions.json")
        versions.value = await response.json()
    } catch (error) {
        console.error("Failed to fetch versions:", error)
    }
}

function newVersions() {
    return versions.value.filter(version => compareVersions(version.version, lastPopupVersion.value) > 0)
}

// ---------- 应用更新 ----------
async function siteCheck(): Promise<boolean> {
    if (location.hostname !== "xn--chq26veyq.icu") {
        return false
    }
    return ui.showDialog(t("updater.siteRedirectTitle"), t("updater.siteRedirectMessage"))
}

async function checkAppUpdateOnly(): Promise<boolean> {
    if (env.isApp) {
        const updateInfo = await checkUpdate()
        if (updateInfo?.available) {
            openStep({
                kind: "app-new-version",
                version: updateInfo.latestVersion,
                body: updateInfo.body || "",
                requiresFullInstall: updateInfo.requiresFullInstall,
                installerUrl: updateInfo.installerUrl,
            })
            return true
        }
    } else if (await siteCheck()) {
        window.location.href = "https://dna-builder.cn/"
        return true
    }
    return false
}

async function runAppUpdateFlow(): Promise<void> {
    if (await checkAppUpdateOnly()) {
        return
    }

    appUpdateChecked.value = true
    await runPackFlow()
}

async function applyUpdate(): Promise<void> {
    // DLL / resources 有变化的版本走 tauri updater 的整包 MSI 安装（与改动前的更新流程一致）
    const requiresFullInstall = step.value.kind === "app-new-version" && step.value.requiresFullInstall
    /** 插件源里没有该版本，已改为打开下载页交给用户手动安装 */
    let handedOff = false

    openStep({ kind: "app-update" })
    try {
        if (requiresFullInstall) {
            const installed = await downloadAndInstallFullUpdate(progress => {
                updateProgress.value = progress
            })
            if (!installed) {
                await openFullInstaller()
                handedOff = true
            }
        } else {
            await downloadAndInstallUpdate(progress => {
                updateProgress.value = progress
            })
        }
    } catch (error: any) {
        console.error("更新失败:", error)
        await ui.showDialog(t("updater.updateFailed"), error || t("updater.updateErrorMessage"))
    } finally {
        updateProgress.value = 0
        appUpdateChecked.value = true
        // 交接到下载页时走 skipAppUpdate（关弹窗并继续数据包流程），避免与 runPackFlow 重复
        if (handedOff) skipAppUpdate()
        else await runPackFlow()
    }
}

/** 整包版本无法用插件安装时，打开安装包下载页让用户手动安装。 */
async function openFullInstaller(): Promise<void> {
    const url = step.value.kind === "app-new-version" ? step.value.installerUrl : undefined
    if (!url) {
        throw new Error(t("updater.updateErrorMessage"))
    }
    await openUrl(url)
}

function skipAppUpdate(): void {
    appUpdateChecked.value = true
    closeDialog()
    void runPackFlow()
}

// ---------- 数据包 ----------
async function checkDataPack(): Promise<void> {
    // hideUpdateInfo=1 时整体禁用弹窗（含更新日志）：
    // 浏览器冒烟测试（ego-browser-test / Playwright）等场景没有数据包，弹窗会挡住页面导致无法断言 DOM。
    if (hideUpdateInfo) {
        dataPackChecked.value = true
        return
    }

    // DISABLE_REWRITE=1：数据随源码直接就绪，跳过数据包弹窗但仍走更新日志。
    if (isRewriteDisabled) {
        dataPackChecked.value = true
        await runChangelogFlow()
        return
    }

    if (dataPack.isBootstrapping) {
        return
    }

    if (!dataPack.status) {
        await dataPack.refreshStatus()
    }

    dataPackChecked.value = true

    if (hasNewPack.value && latestVersionInfo.value) {
        openStep({
            kind: "pack-update",
            from: currentPackVersion.value,
            to: latestVersionInfo.value.version,
            notes: latestNotes.value,
        })
        return
    }

    if (!isReady.value) {
        openStep({ kind: "pack-install", version: latestVersion.value, notes: latestNotes.value })
        return
    }

    await runChangelogFlow()
}

async function runPackFlow(): Promise<void> {
    // 页面不依赖数据包（如脚本页面）时跳过数据包检查/更新/安装弹窗
    if (!dataRequired.value) {
        dataPackChecked.value = true
        await runChangelogFlow()
        return
    }

    if (dataPackChecked.value) {
        await runChangelogFlow()
        return
    }

    if (dataPackBootstrapLoading.value) {
        return
    }

    await checkDataPack()
}

async function downloadPack(): Promise<void> {
    const version = latestVersion.value
    if (!version) {
        ui.showErrorMessage(t("startup-modal.pack_version_missing"))
        return
    }

    openStep({ kind: "pack-progress" })
    try {
        await dataPack.downloadVersion(version)
        lastApply.value = Date.now()
    } catch (error) {
        ui.showErrorMessage(error instanceof Error ? error.message : String(error))
    }
    closeDialog()
    await runChangelogFlow()
}

async function goSetting(): Promise<void> {
    closeDialog()
    await router.push({ name: "setting" })
}

function dismissPack(): void {
    // 忽略本次数据包提示：将 lastApply 记为当前时间，使 hasNewPack 判定（builtAt > lastApply）失效，
    // 从而阻止同一数据包（同一 builtAt）再次弹出更新/安装提示。
    lastApply.value = Date.now()
    closeDialog()
    void runChangelogFlow()
}

// ---------- 更新日志 ----------
async function runChangelogFlow(): Promise<void> {
    if (versionsPromise) {
        await versionsPromise
    }

    if (newVersions().length > 0) {
        openStep({ kind: "changelog" })
        return
    }
    closeDialog()
}

function finishChangelog(): void {
    lastPopupVersion.value = currentVersion
    closeDialog()
}

// 数据包版本在设置页切换后，更新“最近一次应用”时间，避免重复提示。
watch(
    () => dataPack.status?.version,
    (version, previousVersion) => {
        if (version && previousVersion && version !== previousVersion) {
            lastApply.value = Date.now()
        }
    }
)

onMounted(async () => {
    if (hideUpdateInfo) {
        return
    }

    versionsPromise = fetchVersions()
    await runAppUpdateFlow()
})

// 数据包启动加载完成后，若应用更新流程已结束，则继续数据包流程。
// requireData=false 的页面、hideUpdateInfo=1、或 DISABLE_REWRITE=1 时均不弹数据包提示。
watch(dataPackBootstrapLoading, loading => {
    if (loading || !appUpdateChecked.value || dataPackChecked.value || !dataRequired.value || hideUpdateInfo || isRewriteDisabled) {
        return
    }
    void checkDataPack()
})

// 供设置页 / 主页手动触发检查
window.updateApp = async () => {
    if (dialogOpen.value) {
        return
    }
    await checkAppUpdateOnly()
}

declare global {
    interface Window {
        updateApp: () => Promise<void>
    }
}
</script>

<template>
    <Teleport to="body">
        <dialog v-if="dialogOpen && step.kind !== 'idle'" class="modal modal-open" @click="handleDismiss">
            <div
                class="modal-box w-[calc(100vw-2rem)] max-w-160 overflow-hidden rounded-xs border border-base-content/15 bg-base-100/85 p-0 shadow-2xl backdrop-blur-md"
                @click.stop
            >
                <!-- 顶部横幅：纸面直角风格（hairline 分隔 + 主色克制强调） -->
                <div class="relative flex-none border-b border-base-content/10 px-6 py-5 sm:px-8">
                    <div class="flex items-center gap-3.5">
                        <div
                            class="flex h-10 w-10 flex-none items-center justify-center rounded-xs border border-primary/25 bg-primary/10 text-lg text-primary"
                        >
                            <Icon
                                :icon="
                                    step.kind === 'app-update'
                                        ? 'ri:rocket-2-line'
                                        : step.kind === 'pack-progress'
                                          ? 'ri:download-2-line'
                                          : step.kind === 'pack-install'
                                            ? 'ri:box-3-line'
                                            : step.kind === 'pack-update'
                                              ? 'ri:refresh-line'
                                              : 'ri:magic-line'
                                "
                            />
                        </div>
                        <div class="min-w-0 flex-1">
                            <p class="flex items-center gap-2 text-[0.6875em] font-semibold tracking-[0.3em] text-primary uppercase">
                                <span class="h-px w-5 bg-primary" aria-hidden="true" />
                                DNA Builder
                            </p>
                            <h3 class="mt-1 truncate text-lg font-semibold text-base-content sm:text-xl">{{ dialogTitle }}</h3>
                        </div>
                        <!-- 关闭按钮：忙碌步骤禁用，行为与遮罩点击一致 -->
                        <button
                            type="button"
                            class="flex-none cursor-pointer rounded-xs border border-base-content/20 bg-base-100/80 p-1.5 text-base-content/60 transition-colors duration-150 hover:border-primary/50 hover:text-primary disabled:cursor-not-allowed disabled:opacity-40"
                            :title="$t('common.close')"
                            :disabled="isBusy"
                            @click="handleDismiss"
                        >
                            <Icon icon="radix-icons:cross2" class="block size-4" />
                        </button>
                    </div>
                </div>

                <!-- 主体内容 -->
                <div class="px-6 py-5 sm:px-8 sm:py-6">
                    <!-- 应用更新：版本+内容块（与更新日志一致） -->
                    <template v-if="step.kind === 'app-new-version'">
                        <p class="text-sm leading-6 text-base-content/70">
                            {{ $t("updater.newVersionFound", { version: appNewVersion }) }}
                        </p>
                        <div class="mt-4 rounded-xs border border-base-content/10 bg-base-100/60 p-3">
                            <div class="font-orbitron text-[0.8125em] font-semibold text-primary tabular-nums">
                                {{ appNewVersion }}
                            </div>
                            <ul v-if="appNewNotes.length" class="mt-1.5 space-y-1">
                                <li v-for="item in appNewNotes" :key="item" class="flex items-start gap-1.5 text-xs text-base-content/65">
                                    <span class="mt-1.25 h-1 w-1 shrink-0 rounded-full bg-primary/60" aria-hidden="true" />
                                    <span class="min-w-0">{{ item }}</span>
                                </li>
                            </ul>
                        </div>
                        <p v-if="appNewRequiresFullInstall" class="mt-3 text-xs leading-5 text-base-content/60">
                            {{ $t("updater.fullInstallHint") }}
                        </p>
                        <div class="mt-6 flex flex-col gap-3 sm:flex-row sm:justify-end">
                            <button class="btn btn-ghost w-full min-w-28 sm:w-auto" @click="skipAppUpdate">{{ $t('startup-modal.later') }}</button>
                            <button class="btn btn-primary w-full min-w-36 sm:w-auto" @click="applyUpdate">
                                <Icon icon="ri:download-2-line" />
                                {{ $t("updater.downloadUpdate") }}
                            </button>
                        </div>
                    </template>

                    <!-- 应用更新进度 -->
                    <div v-else-if="step.kind === 'app-update'" class="py-2">
                        <p class="text-sm leading-6 text-base-content/70">{{ $t("updater.updating") }}</p>
                        <div class="mt-4 h-1.5 w-full overflow-hidden rounded-xs bg-base-content/10">
                            <div class="h-full bg-primary transition-[width] duration-200" :style="{ width: `${updateProgress}%` }" />
                        </div>
                        <p class="mt-2 text-xs tabular-nums text-base-content/50">{{ updateProgress.toFixed(0) }}%</p>
                    </div>

                    <!-- 数据包安装 / 更新 -->
                    <template v-else-if="step.kind === 'pack-install' || step.kind === 'pack-update'">
                        <p class="text-sm leading-6 text-base-content/70">
                            <template v-if="step.kind === 'pack-update'">
                                {{ $t("startup-modal.pack_update_hint", { from: packStepFrom }) }}
                            </template>
                            <template v-else>{{ $t("startup-modal.pack_install_hint") }}</template>
                        </p>

                        <div class="mt-6 grid gap-2.5 sm:grid-cols-2">
                            <div class="rounded-xs border border-base-content/10 bg-base-content/3 px-3 py-2.5">
                                <div class="text-[0.6875em] tracking-wide text-base-content/50">{{ $t("startup-modal.current_version") }}</div>
                                <div class="mt-1 break-all text-sm font-semibold text-base-content tabular-nums">
                                    {{ currentPackVersion || $t("startup-modal.inactive") }}
                                </div>
                            </div>
                            <div class="rounded-xs border border-base-content/10 bg-base-content/3 px-3 py-2.5">
                                <div class="text-[0.6875em] tracking-wide text-base-content/50">{{ $t("startup-modal.latest_version") }}</div>
                                <div class="mt-1 break-all text-sm font-semibold text-base-content tabular-nums">
                                    {{ packStepVersion || $t("startup-modal.none_yet") }}
                                </div>
                            </div>
                            <div v-if="packStepNotes" class="rounded-xs border border-base-content/10 bg-base-content/3 p-3 sm:col-span-2">
                                <div class="text-[0.6875em] tracking-wide text-base-content/50">{{ $t("startup-modal.release_notes") }}</div>
                                <div class="mt-1.5 whitespace-pre-wrap wrap-break-word text-sm leading-6 text-base-content/75">
                                    {{ packStepNotes }}
                                </div>
                            </div>
                        </div>

                        <div class="mt-7 flex flex-col gap-3 sm:flex-row sm:flex-wrap">
                            <button
                                class="btn btn-primary w-full min-w-36 sm:w-auto"
                                :disabled="!latestVersion || dataPack.isDownloading"
                                @click="downloadPack"
                            >
                                <span class="loading loading-dots" v-if="dataPack.isDownloading" />
                                <Icon v-else icon="ri:download-2-line" />
                                {{
                                    dataPack.isDownloading
                                        ? $t("startup-modal.downloading")
                                        : latestVersion
                                          ? $t("startup-modal.download_version", { version: latestVersion })
                                          : $t("startup-modal.download_latest_pack")
                                }}
                            </button>
                            <button class="btn btn-ghost w-full min-w-28 sm:w-auto" @click="goSetting">{{ $t("startup-modal.open_settings") }}</button>
                            <button class="btn btn-ghost w-full min-w-24 sm:w-auto" @click="dismissPack">{{ $t("startup-modal.ignore") }}</button>
                        </div>
                    </template>

                    <!-- 数据包下载进度 -->
                    <div v-else-if="step.kind === 'pack-progress'" class="py-2">
                        <p class="text-sm leading-6 text-base-content/70">{{ $t("startup-modal.pack_downloading_wait") }}</p>
                        <div class="mt-4 h-1.5 w-full overflow-hidden rounded-xs bg-base-content/10">
                            <div
                                class="h-full bg-primary transition-[width] duration-200"
                                :style="{ width: `${Math.round(dataPack.downloadProgress * 100)}%` }"
                            />
                        </div>
                        <p class="mt-2 text-xs tabular-nums text-base-content/50">{{ Math.round(dataPack.downloadProgress * 100) }}%</p>
                    </div>

                    <!-- 更新日志：版本+内容块（与首页 Changelog.vue 一致） -->
                    <div v-else-if="step.kind === 'changelog'" class="flex flex-col">
                        <p class="text-sm leading-6 text-base-content/70">
                            {{ $t("home.welcome") }}
                            <span class="font-orbitron font-semibold text-primary tabular-nums">{{ currentVersion }}</span>
                        </p>
                        <div class="mt-4 max-h-72 space-y-1.5 overflow-y-auto pr-1">
                            <template v-if="versions.length > 0">
                                <div
                                    v-for="version in newVersions()"
                                    :key="version.version"
                                    class="rounded-xs border border-base-content/10 bg-base-100/60 p-3"
                                >
                                    <div class="font-orbitron text-[0.8125em] font-semibold text-primary tabular-nums">
                                        {{ version.version }}
                                    </div>
                                    <ul class="mt-1.5 space-y-1">
                                        <li
                                            v-for="item in version.msg.split(', ')"
                                            :key="item"
                                            class="flex items-start gap-1.5 text-xs text-base-content/65"
                                        >
                                            <span class="mt-1.25 h-1 w-1 shrink-0 rounded-full bg-primary/60" aria-hidden="true" />
                                            <span class="min-w-0">{{ item }}</span>
                                        </li>
                                    </ul>
                                </div>
                            </template>
                            <div
                                v-else
                                class="rounded-xs border border-dashed border-base-content/15 py-8 text-center text-sm text-base-content/50"
                            >
                                {{ $t("home.noupdate") }}
                            </div>
                        </div>
                        <!-- 支持信息 + 确认 -->
                        <div
                            class="mt-5 flex flex-col gap-3 border-t border-base-content/10 pt-4 sm:flex-row sm:items-center sm:justify-between"
                        >
                            <div class="flex flex-col gap-1 text-[0.6875em] leading-5 text-base-content/55">
                                <span>{{ $t("updater.supportIntro") }}</span>
                                <span class="flex flex-wrap items-center gap-x-1">
                                    {{ $t("updater.supportDonate") }}：
                                    <a
                                        class="text-primary underline decoration-primary/40 underline-offset-[3px] hover:decoration-primary"
                                        href="https://ifdian.net/a/pa001024"
                                        target="_blank"
                                        >https://ifdian.net/a/pa001024</a
                                    >
                                </span>
                                <span class="flex flex-wrap items-center gap-x-1">
                                    {{ $t("updater.supportBuyApp") }}：
                                    <a
                                        class="text-primary underline decoration-primary/40 underline-offset-[3px] hover:decoration-primary"
                                        href="https://apps.microsoft.com/detail/9nk8zw43shb1"
                                        target="_blank"
                                        >https://apps.microsoft.com/detail/9nk8zw43shb1</a
                                    >
                                </span>
                            </div>
                            <button class="btn btn-primary w-full min-w-28 sm:w-auto" @click="finishChangelog">
                                {{ $t("home.understand") }}
                            </button>
                        </div>
                    </div>
                </div>
            </div>
            <div class="modal-backdrop" @click="handleDismiss" />
        </dialog>
    </Teleport>
</template>
