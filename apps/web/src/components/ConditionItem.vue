<script lang="ts" setup>
import { useTranslation } from "i18next-vue"
import { computed } from "vue"
import { useGameText } from "@/composables/useGameText"
import { questChainMap, questMap, resourceMap } from "@/data/d"
import type { ConditionItem } from "@/data/d/condition.data"
import { rougeLikeBlessingGroups, rougeLikeTreasureGroups } from "@/data/d/rouge.data"
import { useSettingStore } from "@/store/setting"
import { replaceStoryPlaceholders, type StoryTextConfig } from "@/utils/story-text"

const { t } = useTranslation()

const props = defineProps<{
    condition: ConditionItem
    /** 隐藏条件自身的备注：解锁条件场景下备注是内部 id（如 ex02_11020101），不宜展示 */
    hideRemark?: boolean
}>()

/**
 * 游戏原文取词：备注与解析出来的名称（任务/任务链/资源）都来自游戏数据，
 * 需按当前语言取词；而条件术语（「等级」「已读对话」等）是界面文案，用 i18n 键经 `$t` 渲染。
 */
const { gt } = useGameText()
const settingStore = useSettingStore()

/** 剧情文本替换配置：备注里的占位符（如 `{性别2：少年|少女}`）按主角名与性别代入 */
const storyTextConfig = computed<StoryTextConfig>(() => ({
    nickname: settingStore.protagonistName1?.trim() || "维塔",
    nickname2: settingStore.protagonistName2?.trim() || "墨斯",
    gender: settingStore.protagonistGender,
    gender2: settingStore.protagonistGender2,
}))

/**
 * 翻译游戏原文并代入剧情占位符。
 * @param text 游戏原文（可含 `{nickname}` / `{性别：…}` 占位符）
 * @returns 当前语言下可展示的文本
 */
function formatGameText(text: string | undefined): string {
    return replaceStoryPlaceholders(gt(text), storyTextConfig.value)
}

const condition = computed(() => props.condition)

/** 片段类型：术语（i18n 键）/ 运算符 / 数值 / 组名 / 名称引用 / 括号 / 原样文本 */
type SegmentType = "term" | "op" | "value" | "group" | "name" | "paren" | "raw"

interface ConditionSegment {
    type: SegmentType
    text: string
    /** 站内跳转路由（任务 / 任务链名称可点击跳转） */
    to?: string
}

interface ConditionClause {
    segments: ConditionSegment[]
}

/** 祝福组 / 宝物组的界面文案键（类型未知时回退为原样展示类型名） */
const groupTypeNames: Record<string, string> = {
    Blessing: "condition-item.group_blessing",
    Treasure: "condition-item.group_treasure",
}

/**
 * 解析祝福组/宝物组名称。
 * @param type 组类型（Blessing / Treasure）
 * @param groupId 组 ID
 * @returns 组名称，无法解析时回退为 ID
 */
function getGroupName(type: string, groupId: number): string {
    if (type === "Blessing") {
        return rougeLikeBlessingGroups.find(group => group.id === groupId)?.name ?? String(groupId)
    }
    if (type === "Treasure") {
        return rougeLikeTreasureGroups.find(group => group.id === groupId)?.name ?? String(groupId)
    }
    return String(groupId)
}

/**
 * 格式化标量值为字符串。
 * @param value 值
 * @returns 字符串
 */
function formatScalar(value: unknown): string {
    if (typeof value === "string" || typeof value === "number") {
        return String(value)
    }
    return JSON.stringify(value)
}

/**
 * 解析任务 id 对应的任务名（解锁条件里的 Quest 取值是任务 id）。
 * @param questId 任务 id
 * @returns 任务名，查不到时回退为 id 字符串
 */
function getQuestItemName(questId: number): string {
    for (const story of questMap.values()) {
        const quest = story.quests.find(item => item.id === questId)
        if (quest) {
            return quest.name
        }
    }
    return String(questId)
}

/**
 * 解析任务链 id 对应的任务链名。
 * @param chainId 任务链 id
 * @returns 任务链名，查不到时回退为 id 字符串
 */
function getQuestChainName(chainId: number): string {
    return questChainMap.get(chainId)?.name ?? String(chainId)
}

/**
 * 查找任务 id 所属的任务链 id。
 * @param questId 任务 id
 * @returns 任务链 id，查不到时返回 undefined（此时名称不做跳转）
 */
function getQuestChainId(questId: number): number | undefined {
    for (const chain of questChainMap.values()) {
        if (chain.quests.some(quest => quest.id === questId)) {
            return chain.id
        }
    }
    for (const [chainId, story] of questMap.entries()) {
        if (story.quests.some(quest => quest.id === questId)) {
            return chainId
        }
    }
    return undefined
}

/**
 * 解析资源 id 对应的资源名（拥有类条件「HaveResource」的取值是资源 id）。
 * @param resourceId 资源 id
 * @returns 资源名，查不到时回退为 #id
 */
function getResourceName(resourceId: unknown): string {
    if (typeof resourceId !== "string" && typeof resourceId !== "number") {
        return formatScalar(resourceId)
    }
    return resourceMap.get(resourceId)?.name ?? `#${resourceId}`
}

/**
 * 比较运算符取反。
 * @param op 原运算符
 * @returns 取反后的运算符
 */
function negateOp(op: string): string {
    if (op === "=") return "≠"
    if (op === "≠") return "="
    if (op === "≥") return "<"
    if (op === "≤") return ">"
    if (op === ">") return "≤"
    if (op === "<") return "≥"
    return op
}

/**
 * 将单条条件子句格式化为片段数组。
 * @param key 条件映射键
 * @param entry 子条件值
 * @param negated 是否取反（isNot）
 * @returns 子句片段
 */
function formatClause(key: string, entry: unknown, negated: boolean): ConditionClause {
    if (key === "RougeLikePassRoom") {
        const op = negated ? negateOp("≥") : "≥"
        return {
            segments: [
                { type: "term", text: "condition-item.pass_room" },
                { type: "op", text: op },
                { type: "value", text: `${entry}` },
            ],
        }
    }
    if (key === "RougeLikeDifficulty") {
        const id = Array.isArray(entry) ? entry[0] : entry
        const op = negated ? negateOp("=") : "="
        return {
            segments: [
                { type: "term", text: "condition-item.difficulty" },
                { type: "op", text: op },
                { type: "value", text: `${Number(id) - 100}` },
            ],
        }
    }
    if (key === "RougeLikeGroupMin" || key === "RougeLikeGroupMax") {
        const isMin = key === "RougeLikeGroupMin"
        const [type, groupId, count] = Array.isArray(entry) ? entry : [entry]
        const op = isMin ? (negated ? "<" : "≥") : negated ? ">" : "≤"
        const groupTypeKey = groupTypeNames[`${type}`]
        return {
            segments: [
                groupTypeKey ? { type: "term", text: groupTypeKey } : { type: "raw", text: `${type}` },
                { type: "paren", text: "(" },
                { type: "group", text: getGroupName(`${type}`, Number(groupId)) },
                { type: "paren", text: ")" },
                { type: "op", text: op },
                { type: "value", text: `${count}` },
                { type: "term", text: "condition-item.count_unit" },
            ],
        }
    }
    if (key === "RougeLikePreRoom") {
        const op = negated ? negateOp("=") : "="
        return {
            segments: [
                { type: "term", text: "condition-item.pre_room" },
                { type: "op", text: op },
                { type: "value", text: `${entry}` },
            ],
        }
    }
    if (key === "RougeLikeManual") {
        const op = negated ? negateOp("=") : "="
        return {
            segments: [
                { type: "term", text: "condition-item.manual" },
                { type: "op", text: op },
                {
                    type: "value",
                    text: (Array.isArray(entry) ? entry : [entry]).map(formatScalar).join(" / "),
                },
            ],
        }
    }

    if (key === "Quest" || key === "TrueQuest") {
        const ids = (Array.isArray(entry) ? entry : [entry]).map(value => Number(value))
        const op = negated ? negateOp("=") : "="
        const segments: ConditionSegment[] = [
            { type: "term", text: "condition-item.quest" },
            { type: "op", text: op },
        ]
        ids.forEach((questId, index) => {
            if (index > 0) {
                segments.push({ type: "raw", text: " / " })
            }
            const chainId = getQuestChainId(questId)
            segments.push({
                type: "name",
                text: getQuestItemName(questId),
                ...(chainId !== undefined ? { to: `/db/questchain/${chainId}/${questId}` } : {}),
            })
        })
        return { segments }
    }
    if (key === "QuestChain" || key === "TrueQuestChain") {
        const ids = (Array.isArray(entry) ? entry : [entry]).map(value => Number(value))
        const op = negated ? negateOp("=") : "="
        const segments: ConditionSegment[] = [
            { type: "term", text: "condition-item.quest_chain" },
            { type: "op", text: op },
        ]
        ids.forEach((chainId, index) => {
            if (index > 0) {
                segments.push({ type: "raw", text: " / " })
            }
            segments.push({
                type: "name",
                text: getQuestChainName(chainId),
                ...(questChainMap.has(chainId) ? { to: `/db/questchain/${chainId}` } : {}),
            })
        })
        return { segments }
    }

    if (key === "DialogueHasRead") {
        const ids = (Array.isArray(entry) ? entry : [entry]).map(formatScalar)
        const op = negated ? negateOp("=") : "="
        return {
            segments: [
                { type: "term", text: "condition-item.dialogue_read" },
                { type: "op", text: op },
                { type: "value", text: ids.join(" / ") },
            ],
        }
    }
    if (key === "PlayerLevelMin" || key === "PlayerLevelMax") {
        const isMin = key === "PlayerLevelMin"
        const value = Array.isArray(entry) ? entry[0] : entry
        const op = isMin ? (negated ? "<" : "≥") : negated ? ">" : "≤"
        return {
            segments: [
                { type: "term", text: "condition-item.player_level" },
                { type: "op", text: op },
                { type: "value", text: formatScalar(value) },
            ],
        }
    }
    if (key === "Impression") {
        const [impressionId, level] = Array.isArray(entry) ? entry : [entry]
        const op = negated ? negateOp("≥") : "≥"
        return {
            segments: [
                { type: "term", text: "condition-item.impression" },
                { type: "value", text: `#${formatScalar(impressionId)}` },
                { type: "op", text: op },
                { type: "value", text: formatScalar(level) },
            ],
        }
    }
    if (key === "HaveResource") {
        const [resourceId, count] = Array.isArray(entry) ? entry : [entry]
        const op = negated ? negateOp("=") : "="
        return {
            segments: [
                { type: "term", text: "condition-item.have" },
                { type: "op", text: op },
                { type: "name", text: getResourceName(resourceId) },
                { type: "value", text: `× ${formatScalar(count)}` },
            ],
        }
    }
    if (key === "VarEqual") {
        const [varName, value] = Array.isArray(entry) ? entry : [entry]
        const op = negated ? negateOp("=") : "="
        return {
            segments: [
                { type: "term", text: "condition-item.variable" },
                { type: "value", text: formatScalar(varName) },
                { type: "op", text: op },
                { type: "value", text: formatScalar(value) },
            ],
        }
    }

    // 通用回退：直接展示键与值（键本身是未收录的内部字段名，原样展示）
    const raw = Array.isArray(entry) ? (entry as unknown[]).map(formatScalar).join(", ") : formatScalar(entry)
    const op = negated ? negateOp("=") : "="
    return {
        segments: [
            { type: "raw", text: key },
            { type: "op", text: op },
            { type: "value", text: raw },
        ],
    }
}

/**
 * 将条件映射展开为子句列表，并按 isNot 取反。
 */
const clauses = computed<ConditionClause[]>(() => {
    const entries: ConditionClause[] = []
    for (const [key, value] of Object.entries(condition.value.map)) {
        const arr = Array.isArray(value) ? value : [value]
        for (const entry of arr) {
            entries.push(formatClause(key, entry, condition.value.isNot ?? false))
        }
    }
    return entries
})

/**
 * 取反后子句间的连接逻辑（De Morgan）。
 */
const joinLogic = computed<"AND" | "OR">(() => {
    if (condition.value.isNot) {
        return condition.value.logic === "AND" ? "OR" : "AND"
    }
    return condition.value.logic
})
</script>

<template>
    <div class="rounded-xs border border-base-content/10 bg-base-content/3 p-3 space-y-1.5">
        <div class="flex items-center">
            <div v-if="condition.remark && !hideRemark" class="text-sm text-base-content/80">{{ formatGameText(condition.remark) }}</div>
            <div class="flex-1"></div>
            <CopyID :id="condition.id" />
        </div>
        <div class="flex flex-wrap items-center gap-1">
            <template v-for="(clause, index) in clauses" :key="index">
                <span
                    v-if="index > 0"
                    class="rounded-xs border border-primary/30 bg-primary/10 px-1.5 py-0.5 font-mono text-[0.625rem] font-semibold uppercase tracking-wider text-primary"
                >
                    {{ joinLogic }}
                </span>
                <span class="rounded-xs border border-base-content/15 bg-base-content/4 px-1.5 py-0.5 text-xs text-base-content/80">
                    <template v-for="(segment, segIndex) in clause.segments" :key="segIndex">
                        <span v-if="segment.type === 'term'" class="text-base-content/60">{{ t(segment.text) }}</span>
                        <span
                            v-else-if="segment.type === 'op'"
                            class="px-0.5 font-orbitron text-[0.6875rem] font-semibold"
                            :class="segment.text === '≠' || segment.text === '>' || segment.text === '<' ? 'text-error' : 'text-primary'"
                        >
                            {{ segment.text }}
                        </span>
                        <span v-else-if="segment.type === 'group'" class="text-secondary">{{ formatGameText(segment.text) }}</span>
                        <SRouterLink
                            v-else-if="segment.type === 'name' && segment.to"
                            :to="segment.to"
                            class="font-medium text-base-content/90 hover:underline"
                            >{{ formatGameText(segment.text) }}</SRouterLink
                        >
                        <span v-else-if="segment.type === 'name'" class="font-medium text-base-content/90">{{
                            formatGameText(segment.text)
                        }}</span>
                        <span v-else-if="segment.type === 'value'" class="font-medium tabular-nums">{{ segment.text }}</span>
                        <span v-else>{{ segment.text }}</span>
                    </template>
                </span>
            </template>
        </div>
    </div>
</template>
