<script lang="ts" setup>
import { open as openDialog } from "@tauri-apps/plugin-dialog"
import { useTranslation } from "i18next-vue"
import { computed, onMounted, ref, watch } from "vue"
import { fmtBytes, fmtInt } from "@/components/log-analysis/format"
import { env } from "@/env"
import { useGameStore } from "@/store/game"
import { useLogAnalysisStore } from "@/store/logAnalysis"
import { formatDateTime, formatRelativeTime } from "@/utils/time"

const store = useLogAnalysisStore()
const game = useGameStore()
const { t } = useTranslation()

const sessions = computed(() => store.sessionOptions)
const session = computed(() => store.selectedSession)
const hasSessions = computed(() => sessions.value.length > 0)
const status = computed(() => store.status)
const activeSessionIndex = computed(() => store.effectiveSessionIndex)
const pathText = computed(() => status.value?.path || store.logPath || "—")
const settingsOpen = ref(false)
const scanProgress = computed(() => status.value?.fileSize ? Math.min(100, Math.floor(status.value.bytesRead / status.value.fileSize * 100)) : 0)
const statusLabel = computed(() => {
    if (!store.running) return t("log-analysis.status_idle")
    if (status.value?.phase === "indexing") return t("log-analysis.status_indexing")
    if (status.value?.phase === "loadingRecent") return t("log-analysis.status_loading_recent")
    return t("log-analysis.status_live")
})

/** 工具栏只展示最近三场（倒序），更早的收进「更多」 */
const RECENT_SESSION_COUNT = 3
/** 更多列表每页场次数 */
const SESSION_PAGE_SIZE = 6

const moreOpen = ref(false)
const moreQuery = ref("")
const morePage = ref(1)

const recentSessions = computed(() => {
    const total = sessions.value.length
    const out: Array<{ index: number; place: string; relative: string }> = []
    for (let offset = 0; offset < RECENT_SESSION_COUNT; offset++) {
        const index = total - 1 - offset
        const value = sessions.value[index]
        if (index < 0 || !value) break
        out.push({
            index: value.index,
            place: value.place,
            relative: formatRelativeTime(value.time),
        })
    }
    return out
})

const allSessionOptions = computed(() => store.sessionOptions.slice().reverse())
const filteredSessionOptions = computed(() => {
    const query = moreQuery.value.trim().toLowerCase()
    if (!query) return allSessionOptions.value
    return allSessionOptions.value.filter(option => {
        const text = `${option.label} ${option.place} ${formatDateTime(option.time)}`
        return text.toLowerCase().includes(query)
    })
})
const sessionPageCount = computed(() => Math.max(1, Math.ceil(filteredSessionOptions.value.length / SESSION_PAGE_SIZE)))
const sessionPage = computed(() => Math.min(Math.max(1, morePage.value), sessionPageCount.value))
const pagedSessionOptions = computed(() => {
    const start = (sessionPage.value - 1) * SESSION_PAGE_SIZE
    return filteredSessionOptions.value.slice(start, start + SESSION_PAGE_SIZE)
})
const hasMoreSessions = computed(() => store.sessionOptions.length > RECENT_SESSION_COUNT)
/** 正在查看的场次不在最近三场内时，高亮「更多」提示来源 */
const moreActive = computed(
    () => hasMoreSessions.value && !recentSessions.value.some(option => option.index === activeSessionIndex.value)
)

watch(
    moreQuery,
    () => {
        morePage.value = 1
    },
    { flush: "sync" }
)

watch(moreOpen, open => {
    if (!open) return
    moreQuery.value = ""
    const position = allSessionOptions.value.findIndex(option => option.index === activeSessionIndex.value)
    morePage.value = Math.max(1, Math.floor(Math.max(0, position) / SESSION_PAGE_SIZE) + 1)
})

function changeSessionPage(delta: number) {
    morePage.value = Math.min(sessionPageCount.value, Math.max(1, sessionPage.value + delta))
}

function sessionOptionClass(index: number) {
    return index === activeSessionIndex.value
        ? "border-primary/40 bg-primary/10 text-primary"
        : "border-transparent hover:bg-base-content/5"
}

function selectFromMore(index: number) {
    selectSession(index)
    moreOpen.value = false
}

async function handleStart() {
    await store.start()
}

async function handleOpenFile() {
    try {
        const selected = await openDialog({
            multiple: false,
            directory: false,
            defaultPath: store.logPath || undefined,
            title: t("log-analysis.open_file"),
            filters: [
                { name: t("log-analysis.log_file"), extensions: ["log"] },
                { name: t("misc.all_files"), extensions: ["*"] },
            ],
        })
        if (!selected || Array.isArray(selected)) return
        await store.openFile(selected)
    } catch (error) {
        store.reportError(error instanceof Error ? error.message : String(error))
    }
}

async function handleStop() {
    await store.stop()
}

function handleClear() {
    store.reset()
}

function selectSession(index: number) {
    store.selectSession(index)
}

onMounted(async () => {
    if (!env.isApp) return
    try {
        await store.initListeners()
    } catch (error) {
        console.error("初始化日志分析监听失败", error)
    }
})
</script>

<template>
    <div class="h-full w-full overflow-y-auto">
        <div class="stagger-rise flex w-full flex-col gap-3 p-4">
            <!-- 工具栏：监听控制、对局切换与设置入口 -->
            <div class="sticky top-0 z-20 flex flex-wrap items-center gap-2 rounded-xs border border-base-content/10 bg-base-100/60 px-3 py-2 backdrop-blur-sm">
                <button class="btn btn-xs btn-primary" type="button" :disabled="store.running" @click="handleStart">
                    <Icon icon="ri:play-fill" class="size-3.5" />
                    {{ $t("log-analysis.start") }}
                </button>
                <button class="btn btn-xs" type="button" :disabled="!store.running" @click="handleStop">
                    <Icon icon="ri:stop-line" class="size-3.5" />
                    {{ $t("log-analysis.stop") }}
                </button>
                <button class="btn btn-xs" type="button" :disabled="!store.hasData" @click="handleClear">
                    <Icon icon="ri:delete-bin-line" class="size-3.5" />
                    {{ $t("log-analysis.clear") }}
                </button>
                <span class="h-3 w-px bg-base-content/15" aria-hidden="true" />
                <span
                    class="border px-2 py-0.5 font-mono text-[0.625em] font-semibold tracking-[0.2em]"
                    :class="
                        store.running
                            ? 'border-success/50 bg-success/10 text-success'
                            : 'border-base-content/20 bg-base-content/5 text-base-content/50'
                    "
                >
                    {{ statusLabel }}
                </span>
                <span
                    v-if="status"
                    class="hidden shrink-0 items-center gap-1 font-mono text-[0.625em] tabular-nums text-base-content/45 md:inline-flex"
                    :title="`${$t('log-analysis.lines_read')} / ${$t('log-analysis.events_title')}`"
                >
                    <Icon icon="ri:file-list-line" class="size-3" />
                    {{ fmtInt(status.linesRead) }}
                    <span class="text-base-content/20">/</span>
                    <Icon icon="ri:node-tree" class="size-3" />
                    {{ fmtInt(store.eventCount) }}
                </span>

                <!-- 对局切换放在工具栏中间，只留最近三场，其余收进「更多」 -->
                <div class="flex min-w-0 flex-1 items-center gap-1.5 overflow-x-auto">
                    <span v-if="hasSessions" class="shrink-0 text-[0.6875em] tracking-wide text-base-content/50">
                        {{ $t("log-analysis.sessions") }}
                    </span>
                    <button
                        v-for="option in recentSessions"
                        :key="option.index"
                        type="button"
                        class="btn btn-xs gap-1.5 whitespace-nowrap"
                        :class="option.index === activeSessionIndex ? 'btn-primary' : ''"
                        @click="selectSession(option.index)"
                    >
                        <span class="max-w-40 truncate font-semibold">{{ option.place }}</span>
                        <span class="text-[0.625em] tabular-nums opacity-60">{{ option.relative }}</span>
                    </button>
                    <Popover
                        v-if="hasMoreSessions"
                        v-model="moreOpen"
                        as-child
                        side="bottom"
                        :title="$t('log-analysis.session_older')"
                        noconfirm
                    >
                        <button
                            type="button"
                            class="btn btn-xs gap-1 whitespace-nowrap"
                            :class="moreOpen || moreActive ? 'btn-primary' : ''"
                        >
                            <Icon icon="ri:more-line" class="size-3.5" />
                            {{ $t("log-analysis.session_more") }}
                        </button>
                        <template #content>
                            <div class="flex flex-col gap-2">
                                <DbSearchBox
                                    v-model="moreQuery"
                                    :placeholder="$t('log-analysis.session_search')"
                                    :count="filteredSessionOptions.length"
                                />
                                <div v-if="pagedSessionOptions.length" class="flex max-h-64 flex-col gap-0.5 overflow-y-auto">
                                    <button
                                        v-for="option in pagedSessionOptions"
                                        :key="option.index"
                                        type="button"
                                        class="flex w-full items-center gap-2 rounded-xs border px-2 py-1.5 text-left transition-colors"
                                        :class="sessionOptionClass(option.index)"
                                        @click="selectFromMore(option.index)"
                                    >
                                        <span class="min-w-0 flex-1 truncate text-xs">{{ option.label }}</span>
                                        <span class="shrink-0 font-mono text-[0.625em] tabular-nums text-base-content/45">
                                            {{ formatDateTime(option.time) }}
                                        </span>
                                    </button>
                                </div>
                                <div
                                    v-else
                                    class="flex flex-col items-center justify-center py-6 text-center text-xs text-base-content/40"
                                >
                                    <Icon icon="ri:history-line" class="mb-2 size-6 opacity-50" />
                                    {{ $t("log-analysis.session_empty") }}
                                </div>
                                <div
                                    v-if="sessionPageCount > 1"
                                    class="flex items-center justify-between border-t border-base-content/10 pt-2"
                                >
                                    <button
                                        type="button"
                                        class="btn btn-ghost btn-xs btn-square"
                                        :disabled="sessionPage <= 1"
                                        :title="$t('log-analysis.session_prev_page')"
                                        @click="changeSessionPage(-1)"
                                    >
                                        <Icon icon="ri:arrow-left-s-line" class="size-4" />
                                    </button>
                                    <span class="font-mono text-[0.625em] tabular-nums text-base-content/45">
                                        {{ $t("log-analysis.session_page", { page: sessionPage, pages: sessionPageCount }) }}
                                    </span>
                                    <button
                                        type="button"
                                        class="btn btn-ghost btn-xs btn-square"
                                        :disabled="sessionPage >= sessionPageCount"
                                        :title="$t('log-analysis.session_next_page')"
                                        @click="changeSessionPage(1)"
                                    >
                                        <Icon icon="ri:arrow-right-s-line" class="size-4" />
                                    </button>
                                </div>
                            </div>
                        </template>
                    </Popover>
                </div>

                <!-- 打开指定日志文件：从文件头解析，不改变默认游戏日志路径 -->
                <button
                    type="button"
                    class="btn btn-xs btn-square shrink-0 border-base-content/15"
                    :title="$t('log-analysis.open_file')"
                    :aria-label="$t('log-analysis.open_file')"
                    @click="handleOpenFile"
                >
                    <Icon icon="ri:folder-open-line" class="size-3.5" />
                </button>

                <!-- 配置入口：点开才展示 -->
                <Popover v-model="settingsOpen" as-child side="bottom" :title="$t('log-analysis.settings')" noconfirm>
                    <button
                        type="button"
                        class="btn btn-xs btn-square shrink-0"
                        :class="settingsOpen ? 'border-primary bg-primary/10 text-primary' : 'border-base-content/15'"
                        :title="$t('log-analysis.settings')"
                    >
                        <Icon icon="ri:settings-3-line" class="size-3.5" />
                    </button>
                    <template #content>
                        <div class="flex flex-col gap-2">
                            <div class="flex flex-wrap items-center gap-x-3 gap-y-1">
                                <span class="text-[0.6875em] tracking-wide text-base-content/50">{{ $t("log-analysis.log_path") }}</span>
                                <span class="min-w-0 flex-1 truncate text-xs text-base-content/75" :title="pathText">{{ pathText }}</span>
                            </div>
                            <div class="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-base-content/10 pt-2">
                                <label class="label cursor-pointer items-center gap-1.5 px-0 py-0.5">
                                    <input v-model="store.fromStart" type="checkbox" class="checkbox checkbox-primary checkbox-xs" />
                                    <span class="label-text text-xs">{{ $t("log-analysis.from_start") }}</span>
                                </label>
                                <label
                                    class="label tooltip cursor-pointer items-center gap-1.5 px-0 py-0.5"
                                    :data-tip="$t('log-analysis.launch_param_tip')"
                                >
                                    <input v-model="game.logAnalysisEnable" type="checkbox" class="checkbox checkbox-primary checkbox-xs" />
                                    <span class="label-text text-xs">{{ $t("log-analysis.launch_param") }}</span>
                                </label>
                                <label
                                    class="label tooltip cursor-pointer items-center gap-1.5 px-0 py-0.5"
                                    :data-tip="$t('log-analysis.feed_ledger_tip')"
                                >
                                    <input v-model="store.feedLedger" type="checkbox" class="checkbox checkbox-primary checkbox-xs" />
                                    <span class="label-text text-xs">{{ $t("log-analysis.feed_ledger") }}</span>
                                </label>
                            </div>
                            <div class="flex flex-wrap items-center gap-x-4 gap-y-2 border-t border-base-content/10 pt-2">
                                <span class="inline-flex items-center gap-1.5">
                                    <span class="text-[0.6875em] text-base-content/50">{{ $t("log-analysis.lines_read") }}</span>
                                    <span class="font-orbitron text-[0.8125em] font-semibold text-primary">{{ status ? fmtInt(status.linesRead) : "—" }}</span>
                                </span>
                                <span class="inline-flex items-center gap-1.5">
                                    <span class="text-[0.6875em] text-base-content/50">{{ $t("log-analysis.bytes_read") }}</span>
                                    <span class="font-orbitron text-[0.8125em] font-semibold text-primary">{{ status ? fmtBytes(status.bytesRead) : "—" }}</span>
                                </span>
                                <span class="inline-flex items-center gap-1.5">
                                    <span class="text-[0.6875em] text-base-content/50">{{ $t("log-analysis.file_size") }}</span>
                                    <span class="font-orbitron text-[0.8125em] font-semibold text-primary">{{ status ? fmtBytes(status.fileSize) : "—" }}</span>
                                </span>
                            </div>
                        </div>
                    </template>
                </Popover>
            </div>

            <!-- 错误提示条 -->
            <div
                v-if="store.lastError || store.analysisError"
                class="flex items-start gap-2 rounded-xs border border-error/40 bg-error/5 px-3 py-2 text-xs text-error"
            >
                <Icon icon="ri:error-warning-line" class="mt-px size-4 shrink-0" />
                <span class="min-w-0 break-all">{{ store.lastError || store.analysisError }}</span>
            </div>

            <!-- 未开始监听 -->
            <section v-if="!store.hasData && !store.running" class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
                <div class="flex flex-col items-center py-6 text-center">
                    <Icon icon="ri:file-list-line" class="mb-3 size-10 text-base-content/25" />
                    <p class="text-sm font-semibold">{{ $t("log-analysis.empty_title") }}</p>
                    <p class="mt-1 max-w-md text-xs text-base-content/55">{{ $t("log-analysis.empty_intro") }}</p>
                    <ol class="mt-3 list-decimal space-y-1 pl-5 text-left text-xs text-base-content/65">
                        <li>{{ $t("log-analysis.empty_step_1") }}</li>
                        <li>{{ $t("log-analysis.empty_step_2") }}</li>
                        <li>{{ $t("log-analysis.empty_step_3") }}</li>
                    </ol>
                </div>
            </section>

            <section v-else-if="status?.phase === 'indexing' && !hasSessions" class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm" aria-busy="true">
                <div class="flex flex-col items-center gap-3 py-6 text-center">
                    <span class="loading loading-spinner loading-md text-primary" />
                    <p class="text-sm font-semibold">{{ $t("log-analysis.status_indexing") }}</p>
                    <p class="max-w-md text-xs text-base-content/55">{{ $t("log-analysis.indexing_hint") }}</p>
                    <progress class="progress progress-primary w-64 max-w-full" :value="scanProgress" max="100" />
                    <span class="font-mono text-xs tabular-nums text-base-content/55">{{ scanProgress }}% · {{ fmtBytes(status.bytesRead) }} / {{ fmtBytes(status.fileSize) }}</span>
                </div>
            </section>

            <!-- 已监听但尚未识别到对局 -->
            <section v-else-if="!hasSessions" class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm">
                <div class="flex flex-col items-center py-6 text-center">
                    <Icon icon="ri:time-line" class="mb-3 size-10 text-primary/40" />
                    <p class="text-sm font-semibold">{{ store.hasData ? $t("log-analysis.waiting_no_session", { count: store.eventCount }) : $t("log-analysis.waiting_title") }}</p>
                    <p class="mt-1 max-w-md text-xs text-base-content/55">{{ $t("log-analysis.waiting_hint") }}</p>
                </div>
            </section>

            <section v-else-if="store.detailState === 'loading'" class="rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm" aria-busy="true">
                <div class="flex flex-col items-center gap-3 py-6 text-center">
                    <span class="loading loading-spinner loading-md text-primary" />
                    <p class="text-sm font-semibold">{{ $t("log-analysis.detail_loading") }}</p>
                    <p class="text-xs text-base-content/55">{{ $t("log-analysis.detail_loading_hint") }}</p>
                </div>
            </section>

            <section v-else-if="store.detailState === 'error'" class="rounded-xs border border-error/30 bg-base-100/60 p-3 backdrop-blur-sm">
                <div class="flex flex-col items-center gap-3 py-6 text-center">
                    <Icon icon="ri:error-warning-line" class="size-8 text-error" />
                    <p class="text-sm font-semibold">{{ $t("log-analysis.detail_failed") }}</p>
                    <p class="max-w-md break-all text-xs text-base-content/55">{{ store.selectedDetailError }}</p>
                    <button class="btn btn-xs btn-primary" type="button" @click="store.loadSessionDetail()">{{ $t("log-analysis.detail_retry") }}</button>
                </div>
            </section>

            <div v-else-if="session" class="grid gap-3 xl:grid-cols-2">
                <LogAnalysisKpi :session="session" class="xl:col-span-2" />
                <LogOverviewCard :session="session" class="xl:col-span-2" />
                <LogRhythmCard :session="session" class="xl:col-span-2" />
                <LogCompositionCard :session="session" />
                <LogSupplyCard :session="session" />
                <LogSpaceCard :session="session" class="xl:col-span-2" />
                <LogBossTimelineCard :session="session" class="xl:col-span-2" />
                <LogDamageBoardCard :session="session" />
                <LogCombatStatsCard :session="session" />
                <LogSkillsCard :session="session" />
                <LogEventsCard :session="session" />
            </div>
        </div>
    </div>
</template>
