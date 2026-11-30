<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { computed, onMounted, ref } from "vue"
import { fetchBuildsWithCount, supportsBuildTypeFilter } from "@/api/builds-compat"
import {
    Build,
    buildQuery,
    deleteBuildMutation,
    likeBuildMutation,
    recommendBuildMutation,
    unlikeBuildMutation,
    updateBuildMutation,
} from "@/api/graphql"
import { type BuildSummary, type BuildSummaryWeapon, useBuildSummaries } from "@/composables/useBuildSummaries"
import { useCharRemote } from "@/composables/useCharRemote"
import { CharSettings, serializeCharSettings, useCharSettings } from "@/composables/useCharSettings"
import { serializeCharSettingsForShare } from "@/data"
import { env } from "@/env"
import { useAuthStore } from "@/store/auth"
import { useUIStore } from "@/store/ui"
import { useUserStore } from "@/store/user"
import { copyText, formatBigNumber } from "@/util"
import { formatDateTime } from "@/utils/time"

const props = defineProps<{
    charId: number
}>()

const ui = useUIStore()
const userStore = useUserStore()
const auth = useAuthStore()
const { t } = useTranslation()

// 搜索和筛选
const searchKeyword = ref("")
const sortBy = ref<"latest" | "views">("latest")
/** 构筑类型筛选：空串 = 全部；旧服务端降级后会被清空 */
const buildTypeFilter = ref<"" | "normal" | "transcend">("")
const buildTypeSupported = ref(supportsBuildTypeFilter())
/** Select 不接受空字符串 value，展示层用 all 占位 */
const buildTypeSelectValue = computed(() => buildTypeFilter.value || "all")
const loading = ref(false)
const loadingBuild = ref<string | null>(null)
const builds = ref<Build[]>([])
const totalCount = ref(0)
const LIMIT = 10

// 编辑弹窗
const edit_model_show = ref(false)
const editingBuildId = ref<string | null>(null)
const editingBuild = ref<Build | null>(null)
const edit_title = ref("")
const edit_desc = ref("")
const updatingBuild = ref<string | null>(null)
const deletingBuild = ref<string | null>(null)
const recommendingBuild = ref<string | null>(null)
const expandedBuildIds = ref<Record<string, boolean>>({})
const DESCRIPTION_COLLAPSE_THRESHOLD = 40

// 当前角色的 charSettings
const charSettings = useCharSettings(computed(() => props.charId))
const remoteId = useCharRemote(computed(() => props.charId))

// 构筑概要（目标值 / 武器 / 协战角色）：列表接口已带 charSettings，本地解析 + worker 算目标值
const { summaries: buildSummaries, refresh: refreshSummaries } = useBuildSummaries()

/**
 * 把列表条目转成概要解析入参。
 * @param list 构筑列表
 * @returns 概要来源数组
 */
function toSummarySources(list: Build[]) {
    return list.map(build => ({ key: build.id, charId: build.charId, charSettings: build.charSettings, buildType: build.info?.buildType }))
}

/**
 * 读取指定构筑的概要。
 * @param buildId 构筑 ID
 * @returns 概要；尚未解析完成时为 undefined
 */
function buildSummary(buildId: string): BuildSummary | undefined {
    return buildSummaries.value[buildId]
}

/**
 * 取出概要里可展示的武器（近战 + 远程）。
 * @param summary 构筑概要
 * @returns 有图有名字的武器列表
 */
function weaponsOf(summary?: BuildSummary): BuildSummaryWeapon[] {
    if (!summary) return []
    return [summary.melee, summary.ranged].filter((weapon): weapon is BuildSummaryWeapon => weapon !== null)
}

/**
 * 目标函数值的展示文本：卡片空间窄，用全站大数口径压缩显示。
 * @param value 目标函数计算结果
 * @returns 展示文本，无数据时为短横
 */
function formatTargetValue(value?: number | null): string {
    if (typeof value !== "number" || !Number.isFinite(value)) return "—"
    return formatBigNumber(value)
}

/**
 * 目标函数值的精确值（悬停时补全被压缩的位数）。
 * @param value 目标函数计算结果
 * @returns 千分位整数文本，无数据时为空串
 */
function formatTargetValueExact(value?: number | null): string {
    if (typeof value !== "number" || !Number.isFinite(value)) return ""
    return Math.round(value).toLocaleString()
}

/**
 * 目标函数的全量说明（截断展示时用 tooltip 补全）。
 * @param summary 构筑概要
 * @returns 「计算技能 - 目标函数」文本
 */
function summaryTitle(summary?: BuildSummary): string {
    if (!summary) return ""
    return [summary.baseName, summary.targetFunction].filter(Boolean).join(" - ")
}

/**
 * 判断描述是否超过折叠阈值，超长时显示展开按钮。
 * @param desc 构筑描述文本。
 * @returns 是否需要显示“查看全部”按钮。
 */
function shouldShowExpandButton(desc?: string | null): boolean {
    return Boolean(desc?.trim() && desc.trim().length > DESCRIPTION_COLLAPSE_THRESHOLD)
}

/**
 * 判断指定构筑描述是否处于展开状态。
 * @param buildId 构筑 ID。
 * @returns 当前描述是否展开。
 */
function isDescriptionExpanded(buildId: string): boolean {
    return Boolean(expandedBuildIds.value[buildId])
}

/**
 * 切换指定构筑描述的展开/收起状态。
 * @param buildId 构筑 ID。
 */
function toggleDescriptionExpand(buildId: string) {
    expandedBuildIds.value[buildId] = !expandedBuildIds.value[buildId]
}

// 格式化日期
function formatDate(timestamp: number): string {
    return formatDateTime(timestamp).split(" ")[0] ?? ""
}

// 获取构筑列表
async function fetchBuilds(offset = 0) {
    loading.value = true
    try {
        const result = await fetchBuildsWithCount({
            limit: LIMIT,
            offset,
            search: searchKeyword.value || undefined,
            charId: props.charId,
            sortBy: sortBy.value,
            buildType: buildTypeFilter.value || undefined,
        })
        // 旧服务端会降级为不筛选的旧查询：同步能力位并清空筛选，避免状态与结果不一致
        buildTypeSupported.value = supportsBuildTypeFilter()
        if (!buildTypeSupported.value) buildTypeFilter.value = ""

        builds.value = result.builds
        totalCount.value = result.buildsCount
        expandedBuildIds.value = {}
        void refreshSummaries(toSummarySources(result.builds))
    } catch (error) {
        ui.showErrorMessage("加载构筑列表失败:", error instanceof Error ? error.message : "未知错误")
    } finally {
        loading.value = false
    }
}

// 搜索处理
function handleSearch() {
    fetchBuilds(0)
}

/**
 * 切换排序方式后重新查询构筑列表。
 */
function handleSortChange() {
    fetchBuilds(0)
}

/**
 * 切换排序方式并重新检索。
 * @param value Select 控件回传的排序键
 */
function handleSortSelect(value: string) {
    sortBy.value = value as "latest" | "views"
    handleSortChange()
}

/**
 * 切换构筑类型筛选：重置分页并重新查询（计数随同过滤）。
 * @param value Select 回传的值（all / normal / transcend）
 */
function handleBuildTypeSelect(value: string) {
    buildTypeFilter.value = value === "normal" || value === "transcend" ? value : ""
    fetchBuilds(0)
}

const emits = defineEmits<{
    useBuild: [loadedSettings: CharSettings, remoteId: string]
}>()

// 使用构筑
async function useBuild(buildId: string) {
    loadingBuild.value = buildId
    try {
        const result = await buildQuery({ id: buildId }, { requestPolicy: "network-only" })

        if (result?.charSettings) {
            const loadedSettings = JSON.parse(result.charSettings)
            emits("useBuild", loadedSettings, buildId)
        }
    } catch (error) {
        ui.showErrorMessage("加载构筑失败:", error instanceof Error ? error.message : "未知错误")
    } finally {
        loadingBuild.value = null
    }
}

// 打开编辑弹窗
function openEditModal(build: Build) {
    editingBuildId.value = build.id
    editingBuild.value = build
    edit_title.value = build.title
    edit_desc.value = build.desc || ""
    edit_model_show.value = true
}

// 确认编辑
async function confirmEdit() {
    if (!editingBuildId.value || !editingBuild.value) return

    // 权限检查：只有当前用户创建的配装或管理员才能被编辑
    if (userStore.id !== editingBuild.value.userId && !userStore.isAdmin) {
        ui.showErrorMessage("没有权限编辑该构筑")
        edit_model_show.value = false
        editingBuildId.value = null
        editingBuild.value = null
        return
    }

    updatingBuild.value = editingBuildId.value
    // 保存的是当前页面的配置，成功后概要要按这份配置重算，否则目标值 / 武器会停在旧数据上
    const savedId = editingBuildId.value
    const savedCharId = editingBuild.value.charId
    try {
        const result = await updateBuildMutation({
            id: savedId,
            input: {
                title: edit_title.value,
                desc: edit_desc.value,
                charId: savedCharId,
                // 上传用分享安全序列化（只带当前激活升华变体），满足服务端 20,000 上限
                charSettings: serializeCharSettingsForShare(charSettings.value),
            },
        })

        if (result) {
            // 更新本地构筑列表
            const index = builds.value.findIndex(b => b.id === savedId)
            if (index > -1) {
                builds.value[index].title = edit_title.value
                builds.value[index].desc = edit_desc.value
            }
            void refreshSummaries([{ key: savedId, charId: savedCharId, charSettings: serializeCharSettings(charSettings.value) }])
            ui.showSuccessMessage("构筑已更新")
        }
    } catch (error) {
        ui.showErrorMessage("更新构筑失败:", error instanceof Error ? error.message : "未知错误")
    } finally {
        updatingBuild.value = null
        edit_model_show.value = false
        editingBuildId.value = null
        editingBuild.value = null
    }
}

// 切换构筑的推荐状态（仅管理员，后端也会校验权限）
/**
 * 切换当前编辑构筑的推荐状态，成功后同步更新弹窗与列表中对应构筑的标记。
 * @returns Promise<void>
 */
async function toggleRecommend() {
    if (!editingBuildId.value || !editingBuild.value) return
    // 权限检查：推荐操作仅管理员可见、可用
    if (!userStore.isAdmin) return

    // 预先捕获构筑引用，避免弹窗关闭后 editingBuild 已被置空
    const editingBuildIdVal = editingBuildId.value
    const editingBuildVal = editingBuild.value
    recommendingBuild.value = editingBuildIdVal
    try {
        const result = await recommendBuildMutation({
            id: editingBuildIdVal,
            recommended: !editingBuildVal.isRecommended,
        })

        if (result) {
            const recommended = result.isRecommended ?? false
            // editingBuild 与列表项为同一对象引用，更新后卡片角标同步刷新
            editingBuildVal.isRecommended = recommended
            ui.showSuccessMessage(recommended ? "构筑已推荐" : "构筑已取消推荐")
        }
    } catch (error) {
        ui.showErrorMessage("推荐操作失败:", error instanceof Error ? error.message : "未知错误")
    } finally {
        recommendingBuild.value = null
    }
}

// 删除构筑
async function deleteBuild() {
    if (!editingBuildId.value || !editingBuild.value) return

    // 权限检查：只有当前用户创建的配装或管理员才能删除
    if (userStore.id !== editingBuild.value.userId && !userStore.isAdmin) {
        ui.showErrorMessage("没有权限删除该构筑")
        return
    }

    // 确认删除
    if (!(await ui.showDialog("删除确认", "确定要删除该构筑吗？此操作不可恢复。"))) {
        return
    }

    deletingBuild.value = editingBuildId.value
    try {
        const result = await deleteBuildMutation({
            id: editingBuildId.value,
        })

        if (result) {
            // 从本地列表中移除
            builds.value = builds.value.filter(b => b.id !== editingBuildId.value)
            totalCount.value--
            ui.showSuccessMessage("构筑已删除")
            edit_model_show.value = false
        }
    } catch (error) {
        ui.showErrorMessage("删除构筑失败:", error instanceof Error ? error.message : "未知错误")
    } finally {
        deletingBuild.value = null
        editingBuildId.value = null
        editingBuild.value = null
    }
}

function copyLink(url: string) {
    copyText(url)
    ui.showSuccessMessage("链接已复制")
}

// 点赞/取消点赞
async function toggleLike(build: Build) {
    // 点赞需要账号：未登录时先拉起全局登录弹窗
    if (!auth.requireLogin(t("login-dialog.need_login_hint"))) {
        return
    }

    try {
        if (build.isLiked) {
            // 取消点赞
            const result = await unlikeBuildMutation({ id: build.id })
            if (result) {
                build.isLiked = result.isLiked
                build.likes = result.likes
            }
        } else {
            // 点赞
            const result = await likeBuildMutation({ id: build.id })
            if (result) {
                build.isLiked = result.isLiked
                build.likes = result.likes
            }
        }
    } catch (error) {
        ui.showErrorMessage("点赞操作失败:", error instanceof Error ? error.message : "未知错误")
    }
}

// 加载更多
async function loadMore() {
    if (builds.value.length < totalCount.value) {
        const offset = builds.value.length
        loading.value = true
        try {
            const result = await fetchBuildsWithCount({
                limit: LIMIT,
                offset,
                search: searchKeyword.value || undefined,
                charId: props.charId,
                sortBy: sortBy.value,
                buildType: buildTypeFilter.value || undefined,
            })
            buildTypeSupported.value = supportsBuildTypeFilter()
            if (!buildTypeSupported.value) buildTypeFilter.value = ""

            builds.value.push(...result.builds)
            void refreshSummaries(toSummarySources(result.builds))
        } catch (error) {
            ui.showErrorMessage("加载更多失败:", error instanceof Error ? error.message : "未知错误")
        } finally {
            loading.value = false
        }
    }
}

onMounted(() => {
    fetchBuilds()
})

defineExpose({
    fetchBuilds,
})
</script>

<template>
    <div class="h-full flex flex-col">
        <!-- 搜索和筛选栏 -->
        <div class="p-2">
            <div class="flex flex-wrap gap-2 p-1.5">
                <input
                    v-model="searchKeyword"
                    type="text"
                    :placeholder="t('搜索构筑标题...')"
                    class="flex-1 min-w-50 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                    @keyup.enter="handleSearch"
                />
                <Select
                    :model-value="sortBy"
                    class="w-36 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                    @update:model-value="handleSortSelect"
                >
                    <SelectItem value="latest">{{ t("dob-build-show.recently_modified") }}</SelectItem>
                    <SelectItem value="views">{{ t("dob-build-show.most_viewed") }}</SelectItem>
                </Select>
                <Select
                    :model-value="buildTypeSelectValue"
                    :disabled="!buildTypeSupported"
                    class="w-28 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary disabled:cursor-not-allowed disabled:opacity-50"
                    data-build-type-filter
                    @update:model-value="handleBuildTypeSelect"
                >
                    <SelectItem value="all">{{ t("build-info.filter_all") }}</SelectItem>
                    <SelectItem value="normal">{{ t("build-info.type_normal") }}</SelectItem>
                    <SelectItem value="transcend">{{ t("build-info.type_transcend") }}</SelectItem>
                </Select>
                <button class="btn btn-primary btn-sm" @click="handleSearch">
                    <Icon icon="ri:search-line" class="w-4 h-4" />
                    {{ t("搜索") }}
                </button>
            </div>
        </div>

        <!-- 构筑列表 -->
        <ScrollArea class="flex-1">
            <div v-if="loading && builds.length === 0" class="flex justify-center items-center h-full m-4">
                <span class="loading loading-spinner loading-lg" />
            </div>

            <div v-else-if="builds.length === 0" class="flex justify-center items-center h-full text-base-content/50 m-4">
                <div class="text-center">
                    <Icon icon="ri:inbox-line" class="w-16 h-16 mx-auto mb-2 opacity-30" />
                    <div>{{ t("暂无构筑") }}</div>
                </div>
            </div>

            <div v-else class="p-2 grid grid-cols-[repeat(auto-fill,minmax(280px,1fr))] gap-4">
                <div
                    v-for="(build, index) in builds"
                    :key="build.id"
                    class="group flex flex-col rounded-xs border border-base-content/10 bg-base-100/60 backdrop-blur-sm transition-all duration-200 hover:-translate-y-0.5 hover:border-primary/60 hover:shadow-lg animate-ef-rise motion-reduce:animate-none"
                    :style="{ animationDelay: `${Math.min(index * 40, 400)}ms` }"
                >
                    <div class="flex flex-1 flex-col p-4">
                        <!-- 标题和标签 -->
                        <div class="flex items-start justify-between mb-2">
                            <a
                                :href="`${env.endpoint}/char/${charId}/${build.id}`"
                                :title="t('dob-build-show.click_copy_link')"
                                @click.prevent="copyLink(`${env.endpoint}/char/${charId}/${build.id}`)"
                                class="line-clamp-2 flex-1 text-base font-semibold text-base-content transition-colors duration-200 group-hover:text-primary"
                            >
                                {{ build.title }}
                            </a>
                            <div class="flex gap-1 ml-2">
                                <BuildTypeBadge :build-type="buildSummary(build.id)?.buildType" />
                                <div v-if="remoteId === build.id" class="badge badge-success badge-sm gap-1">
                                    <Icon icon="ri:check-line" class="w-3 h-3" />
                                    {{ t("dob-build-show.in_use") }}
                                </div>
                                <div v-if="build.isRecommended" class="badge badge-warning badge-sm">
                                    <Icon icon="ri:star-fill" class="w-3 h-3" />
                                </div>
                                <div v-if="build.isPinned" class="badge badge-primary badge-sm">
                                    <Icon icon="ri:pushpin-fill" class="w-3 h-3" />
                                </div>
                            </div>
                        </div>
                        <div class="text-sm text-base-content/60 flex-1 mb-2">
                            <div :class="{ 'line-clamp-2': !isDescriptionExpanded(build.id) }">
                                {{ build.desc || "作者很懒没填任何东西..." }}
                            </div>
                            <button
                                v-if="shouldShowExpandButton(build.desc)"
                                type="button"
                                class="text-primary cursor-pointer text-xs mt-1"
                                @click.stop="toggleDescriptionExpand(build.id)"
                            >
                                {{ isDescriptionExpanded(build.id) ? t("收起") : t("查看全部") }}
                            </button>
                        </div>

                        <!-- 用户信息 -->
                        <div v-if="build.user" class="flex items-center gap-2 mb-3">
                            <div class="avatar placeholder">
                                <div
                                    class="bg-neutral text-neutral-content rounded-full w-6 h-6 inline-flex justify-center items-center text-xs"
                                >
                                    <QQAvatar :qq="build.user.qq || 0" :name="build.user.name" />
                                </div>
                            </div>
                            <span class="text-xs text-base-content/70">{{ build.user.name }}</span>
                        </div>

                        <!-- 构筑概要：目标值 + 所用武器 + 协战角色 -->
                        <div
                            class="mb-3 flex items-center justify-between gap-2 rounded-xs"
                        >
                            <div class="flex min-w-0 items-center gap-0.5">
                                <ShowProps v-for="weapon in weaponsOf(buildSummary(build.id))" :key="weapon.id" :weapon="weapon.weapon">
                                    <ImageFallback
                                        :src="weapon.icon"
                                        :alt="weapon.name"
                                        class="size-6 rounded-full bg-base-200 object-cover"
                                        loading="lazy"
                                    >
                                        <Icon icon="ri:sword-line" class="size-6 opacity-30" />
                                    </ImageFallback>
                                </ShowProps>
                                <template v-if="buildSummary(build.id)?.team.length">
                                    <span class="h-4 w-px shrink-0 bg-base-content/15" />
                                    <template v-for="mate in buildSummary(build.id)?.team" :key="mate.id">
                                        <ShowProps :char="mate.char">
                                            <ImageFallback
                                                :src="mate.icon"
                                                :alt="mate.name"
                                                class="size-6 rounded-full bg-base-200 object-cover"
                                                loading="lazy"
                                            >
                                                <Icon icon="ri:user-line" class="size-6 opacity-40" />
                                            </ImageFallback>
                                        </ShowProps>
                                        <ShowProps v-if="mate.weapon" :weapon="mate.weapon.weapon">
                                            <ImageFallback
                                                :src="mate.weapon.icon"
                                                :alt="mate.weapon.name"
                                                class="size-6 rounded-full bg-base-200 object-cover"
                                                loading="lazy"
                                            >
                                                <Icon icon="ri:sword-line" class="size-6 opacity-30" />
                                            </ImageFallback>
                                        </ShowProps>
                                    </template>
                                </template>
                            </div>
                            <div class="flex min-w-0 flex-1 flex-col items-end justify-center gap-0.5 leading-none">
                                <span
                                    class="w-full truncate text-right text-[0.6875rem] text-base-content/55"
                                    :title="summaryTitle(buildSummary(build.id))"
                                >
                                    {{ buildSummary(build.id)?.targetLabel ?? (buildSummary(build.id) ? t("transcend-build.mode_total") : "—") }}
                                </span>
                                <span
                                    class="w-full truncate text-right font-orbitron text-sm font-bold tabular-nums text-primary"
                                    :title="formatTargetValueExact(buildSummary(build.id)?.targetValue)"
                                >
                                    {{ formatTargetValue(buildSummary(build.id)?.targetValue) }}
                                </span>
                            </div>
                        </div>

                        <!-- 统计信息 -->
                        <div class="flex items-center justify-between text-xs text-base-content/50 mb-3">
                            <div class="flex items-center gap-3">
                                <div class="flex items-center gap-1 font-orbitron tabular-nums">
                                    <Icon icon="ri:eye-line" class="w-4 h-4" />
                                    <span>{{ build.views }}</span>
                                </div>
                                <div
                                    class="flex items-center gap-1 font-orbitron tabular-nums cursor-pointer hover:opacity-80 transition-opacity duration-200"
                                    @click="toggleLike(build)"
                                >
                                    <Icon
                                        :icon="build.isLiked ? 'ri:heart-fill' : 'ri:heart-line'"
                                        class="w-4 h-4"
                                        :class="build.isLiked ? 'text-secondary' : ''"
                                    />
                                    <span>{{ build.likes }}</span>
                                </div>
                            </div>
                            <span class="font-orbitron tabular-nums">{{ formatDate(build.updateAt) }}</span>
                        </div>

                        <!-- 操作按钮 -->
                        <div class="card-actions justify-end mt-2 flex gap-2">
                            <button
                                v-if="userStore.id === build.userId || userStore.isAdmin"
                                class="btn btn-secondary btn-sm flex-1"
                                :class="{ 'btn-disabled': updatingBuild === build.id }"
                                @click.stop="openEditModal(build)"
                            >
                                <span v-if="updatingBuild === build.id" class="loading loading-spinner loading-sm" />
                                <Icon v-else icon="ri:edit-line" class="w-4 h-4" />
                                {{ t("编辑") }}
                            </button>
                            <button
                                class="btn btn-primary btn-sm flex-1"
                                :class="{ 'btn-disabled': loadingBuild === build.id }"
                                @click.stop="useBuild(build.id)"
                            >
                                <span v-if="loadingBuild === build.id" class="loading loading-spinner loading-sm" />
                                <Icon v-else icon="ri:download-2-line" class="w-4 h-4" />
                                {{ loadingBuild === build.id ? t("加载中...") : t("使用") }}
                            </button>
                        </div>
                    </div>
                </div>
            </div>

            <!-- 加载更多 -->
            <div class="flex justify-center p-4">
                <button
                    v-if="builds.length >= LIMIT && builds.length < totalCount"
                    class="btn btn-ghost btn-sm border border-base-content/15"
                    :class="{ 'btn-disabled': loading }"
                    @click="loadMore"
                >
                    <span v-if="loading" class="loading loading-spinner loading-sm" />
                    <span v-else>{{ t("加载更多") }}</span>
                </button>
            </div>
        </ScrollArea>

        <!-- 统计栏 -->
        <div class="p-2 border-t border-base-content/10 text-center text-xs text-base-content/50">
            {{ t("共") }} <span class="font-orbitron tabular-nums">{{ totalCount }}</span> {{ t("个构筑") }}
        </div>

        <!-- 编辑弹窗 -->
        <DialogModel v-model="edit_model_show" class="bg-base-300">
            <div class="space-y-4">
                <h3 class="text-xl font-bold">{{ t("编辑构筑") }}</h3>
                <div>
                    <label class="label" for="edit-title">
                        <span class="label-text">{{ t("标题") }}</span>
                    </label>
                    <input
                        id="edit-title"
                        v-model="edit_title"
                        type="text"
                        class="w-full rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                        :placeholder="t('输入标题...')"
                        maxlength="50"
                    />
                </div>
                <div>
                    <label class="label" for="edit-desc">
                        <span class="label-text">{{ t("描述") }}</span>
                    </label>
                    <textarea
                        id="edit-desc"
                        v-model="edit_desc"
                        class="w-full resize-none rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 py-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
                        :placeholder="t('输入描述...')"
                        rows="3"
                        maxlength="800"
                    ></textarea>
                </div>
                <!-- 推荐状态（仅管理员可见） -->
                <div
                    v-if="userStore.isAdmin"
                    class="flex items-center justify-between gap-3 rounded-xs border border-base-content/10 bg-base-100/60 p-3"
                >
                    <div class="flex min-w-0 items-center gap-2">
                        <Icon
                            :icon="editingBuild?.isRecommended ? 'ri:star-fill' : 'ri:star-line'"
                            class="size-4 shrink-0"
                            :class="editingBuild?.isRecommended ? 'text-warning' : 'text-base-content/40'"
                        />
                        <div class="min-w-0">
                            <div class="text-sm font-medium">{{ t("推荐") }}</div>
                            <div class="text-xs text-base-content/60">{{ t("推荐后将在首页推荐区域展示该构筑") }}</div>
                        </div>
                    </div>
                    <button
                        type="button"
                        class="btn btn-sm shrink-0"
                        :class="editingBuild?.isRecommended ? 'btn-warning' : 'btn-ghost border border-base-content/20'"
                        :disabled="recommendingBuild === editingBuildId"
                        @click="toggleRecommend"
                    >
                        <span v-if="recommendingBuild === editingBuildId" class="loading loading-spinner loading-sm" />
                        <Icon v-else :icon="editingBuild?.isRecommended ? 'ri:star-fill' : 'ri:star-line'" class="w-4 h-4" />
                        {{ editingBuild?.isRecommended ? t("已推荐") : t("推荐") }}
                    </button>
                </div>
            </div>
            <template #action>
                <button
                    type="button"
                    class="btn btn-danger flex-1"
                    @click="deleteBuild"
                    :class="{ 'btn-disabled': deletingBuild === editingBuildId }"
                >
                    <span v-if="deletingBuild === editingBuildId" class="loading loading-spinner loading-sm" />
                    <Icon v-else icon="ri:delete-bin-line" class="w-4 h-4" />
                    {{ t("game-launcher.delete") }}
                </button>
                <button
                    type="button"
                    class="btn btn-primary flex-1"
                    @click="confirmEdit"
                    :class="{ 'btn-disabled': updatingBuild === editingBuildId }"
                >
                    <span v-if="updatingBuild === editingBuildId" class="loading loading-spinner loading-sm" />
                    {{ t("char-build.save") }}
                </button>
            </template>
        </DialogModel>
    </div>
</template>
