<script lang="ts" setup>
import i18next from "i18next"
import I18NextVue, { useTranslation } from "i18next-vue"
import { createPinia } from "pinia"
import { computed, createApp, h, nextTick, onBeforeUnmount, onUpdated, ref, watch } from "vue"
import { useRouter } from "vue-router"
import type { IconTypes } from "@/components/Icon.vue"
import { useUIStore } from "@/store/ui"
import { copyText } from "@/util"
import { type AgentChatMessage, type AgentChatReasoning, type AgentChatToolTrace, scopedI18nKey } from "@/utils/agent-chat"
import { formatCost, formatCount, formatDuration } from "@/utils/ai-log-format"
import { chatImageDataUrl } from "@/utils/chat-image"
import type { AskUserRequest, AskUserResponse } from "@/utils/db-ask-user"
import { isHashRouterMode, renderMarkdown } from "@/utils/markdown"
import { type ParsedRichComponent, parseRichComponents } from "@/utils/rich-component"
import { parseSiteRoute } from "@/utils/site-link"
import { parseSkillMentions } from "@/utils/skill-mention"

/**
 * 通用 Agent 对话消息流。
 *
 * 资料检索与配装助手共用同一套呈现：markdown 正文 + 白名单富组件、思考分段折叠、
 * 连续工具调用合并分组、过程耗时整体折叠、挂起提问卡片与流式滚动跟随。
 * 文案键前缀由 `i18nPrefix` 决定，两边各自维护自己的翻译。
 *
 * 只负责渲染，不读写任何持久化数据。
 * 助手回复中 AI 输出的白名单组件会被替换成真实业务组件，
 * 渲染位置由 `renderMarkdown` 留下的 `<!--rich:N-->` 注释占位符决定。
 */
const props = withDefaults(
    defineProps<{
        /** 消息列表 */
        messages: AgentChatMessage[]
        /** 是否正在流式输出 */
        busy: boolean
        /** 流式思考内容（部分模型返回，不落库） */
        reasoning: string
        /**
         * 当前等待用户回答的提问（由 ask_user 触发）。
         * 挂在最后一条助手消息上渲染；为空表示没有挂起的提问。
         */
        pendingAsk?: AskUserRequest | null
        /** 文案键前缀（对应翻译里的命名空间，默认走资料库的一套） */
        i18nPrefix?: string
        /** 空状态左上角的等宽小标 */
        emptyKicker?: string
        /** 空状态的示例提问（不传则取翻译里的默认三条） */
        examples?: string[]
    }>(),
    {
        pendingAsk: null,
        i18nPrefix: "dbAgent.ui",
        emptyKicker: "",
        examples: undefined,
    }
)

/**
 * 事件：把挂载在本组件内的提问交互冒泡给页面。
 * - answer：用户作答（选项与自由文本都在这里）；
 * - skip：用户跳过，让模型基于已有信息继续。
 */
const emit = defineEmits<{
    answer: [response: AskUserResponse]
    skip: []
}>()

const ui = useUIStore()
const router = useRouter()
const { t } = useTranslation()

/** 通用文案的回退命名空间：配装助手只声明措辞不同的键，其余继承资料库的一套 */
function label(key: string): string {
    return scopedI18nKey(props.i18nPrefix, key, t)
}

/** 消息滚动容器 */
const scrollerRef = ref<HTMLElement | null>(null)
/** 用户是否停留在底部（停留时才自动跟随新内容） */
const isAtBottom = ref(true)
/**
 * 展开的工具调用分组键集合：`${消息 id}:${分组 key}`。
 * 连续多次工具调用合并成一组，每组各自独立展开/收起。
 */
const expandedGroupKeys = ref<string[]>([])
/**
 * 整体展开了检索过程的已完成消息 id 集合。
 *
 * 检索完成后整块过程默认收成一行「已完成 13m34s」，用户点开才铺开
 * 思考与工具调用；正在流式输出的那条不受此控制，始终铺开展示。
 */
const expandedProcessIds = ref<number[]>([])
/** 展开思考内容的键集合：`${消息 id}:${段落序号}`，每条思考各自独立折叠 */
const expandedReasoningKeys = ref<string[]>([])
/** 展开了详情的工具调用键集合：`${消息 id}:${trace id}`，点击工具行查看完整参数与结果 */
const expandedToolKeys = ref<string[]>([])
/** 刚刚复制成功的消息 id（用于把复制图标临时换成对勾做反馈） */
const copiedId = ref(0)
/** 复制反馈的复位定时器 */
let copiedTimer: number | undefined
/** 助手消息渲染体元素（消息 id → 元素），供富组件挂载定位占位符。 */
const assistantBodies = new Map<number, HTMLElement>()

/**
 * 每条助手消息解析出的特殊组件（消息 id → 组件列表）。
 * 渲染体挂载后再按 `<!--rich:N-->` 占位符把组件逐个插入对应位置。
 */
const richComponents = new Map<number, ParsedRichComponent[]>()
/**
 * 单条消息已挂载富组件的记录（消息 id → 按挂载顺序排列）。
 *
 * 只记宿主元素不够：`v-html` 刷新会整体替换 innerHTML，被换掉的宿主早已脱离文档，
 * 但它们的应用实例还活着（异步组件 resolve 后会往 detached 节点里渲染，白白浪费一次）。
 * 每次重挂前按这份记录统一卸载，才能把流式过程中的实例数封在常数级。
 */
interface RichMountRecord {
    /** 宿主元素 */
    host: HTMLElement
    /** 对应应用的卸载函数；挂载失败（退化成占位文本）时为 null */
    unmount: (() => void) | null
    /** 组件指纹（名 + 属性），用于判断同值重解析时能否沿用已有的宿主 */
    signature: string | null
}
const richMountRecords = new Map<number, RichMountRecord[]>()

/** 当前是否为 hash 路由模式（决定 markdown 里站内链接的 href 形态） */
const hashMode = isHashRouterMode()

/** 需要在 DOM 更新后挂载特殊组件的消息 id */
const pendingRichMounts = new Set<number>()

/**
 * 渲染助手回复（markdown + 特殊组件解析，带缓存，避免流式过程中反复解析）。
 *
 * 内容变化时重新解析并清掉该消息的旧组件缓存；组件实际挂载推迟到
 * DOM 更新之后（`mountRichComponents`），因为此时占位符才存在于 DOM 中。
 * @param message 消息
 * @returns 渲染后的 HTML
 */
function renderAssistant(message: AgentChatMessage): string {
    const source = message.content

    if (message.renderedContentSource !== source) {
        const { markdown, components } = parseRichComponents(source)
        message.renderedContent = renderMarkdown(markdown, hashMode)
        message.renderedContentSource = source

        if (components.length) {
            richComponents.set(message.id, components)
            pendingRichMounts.add(message.id)
        } else {
            richComponents.delete(message.id)
        }
    }

    return message.renderedContent ?? ""
}

/**
 * 把解析出的特殊组件插入渲染体的占位符位置。
 *
 * 做法是把 `<!--rich:N-->` 注释替换成一个宿主 `<span>`，
 * 再用 `createApp().mount()` 把真实组件渲染进这个宿主。
 * 之所以不用 `v-html` 直接渲染组件：Vue 不会在 v-html 内容里实例化组件，
 * 所以只能采用「占位符 + 手动挂载」的方案。
 * @param messageId 消息 id
 * @param element 渲染体元素
 */
/**
 * 组件指纹：组件名 + 属性的 JSON，用于判断两次解析是否等价。
 * @param component 解析出的组件
 * @returns 指纹；属性不可序列化时返回 null（调用方按“不一致”处理，保证重挂）
 */
function richSignature(component: ParsedRichComponent): string | null {
    try {
        return `${component.name}:${JSON.stringify(component.props)}`
    } catch {
        return null
    }
}

/**
 * 卸载并移除某条消息名下所有的富组件宿主（含早已脱离文档的，只卸载不留痕）。
 * @param messageId 消息 id
 */
function dropRichMounts(messageId: number) {
    const records = richMountRecords.get(messageId)

    if (!records) {
        return
    }

    richMountRecords.delete(messageId)

    for (const record of records) {
        if (record.unmount) {
            try {
                record.unmount()
            } catch {
                // 卸载失败不影响后续清理
            }
        }

        record.host.remove()
    }
}

/**
 * 把解析出的特殊组件挂进一批占位符（注释 → 宿主 `<span>` → 独立应用实例）。
 *
 * 挂载记录按消息 id 存档，供下一次 flush 做“沿用 / 原位更新”判定。
 * @param messageId 消息 id
 * @param placeholders 占位符注释（文档顺序）
 * @param components 待挂载的组件（与占位符序号对应）
 */
function mountRichAtPlaceholders(messageId: number, placeholders: Comment[], components: ParsedRichComponent[]) {
    const records: RichMountRecord[] = []

    for (const placeholder of placeholders) {
        const index = Number(placeholder.data.slice("rich:".length))
        const component = components[index]

        if (!component) {
            continue
        }

        const host = document.createElement("span")
        host.className = "db-rich-inline"

        placeholder.parentNode?.replaceChild(host, placeholder)

        const signature = richSignature(component)

        try {
            const app = createApp({
                render: () => h(component.component, component.props),
            })
            app.use(createPinia()).use(I18NextVue, { i18next }).use(router)
            app.mount(host)
            records.push({ host, unmount: () => app.unmount(), signature })
        } catch (error) {
            // 单个组件渲染失败不应影响整条回复：退化为一段可读的占位文本
            console.error("特殊组件渲染失败:", component.name, error)
            host.textContent = `[${component.name} 渲染失败]`
            records.push({ host, unmount: null, signature })
        }
    }

    if (records.length) {
        richMountRecords.set(messageId, [...(richMountRecords.get(messageId) ?? []), ...records])
    }
}

/**
 * 把解析出的特殊组件插入渲染体的占位符位置。
 *
 * 做法是把 `<!--rich:N-->` 注释替换成一个宿主 `<span>`，
 * 再用 `createApp().mount()` 把真实组件渲染进这个宿主。
 * 之所以不用 `v-html` 直接渲染组件：Vue 不会在 v-html 内容里实例化组件，
 * 所以只能采用「占位符 + 手动挂载」的方案。
 * @param messageId 消息 id
 * @param element 渲染体元素
 */
function mountRichComponents(messageId: number, element: HTMLElement) {
    const components = richComponents.get(messageId)

    if (!components?.length) {
        return
    }

    mountRichAtPlaceholders(messageId, collectRichPlaceholders(element), components)
}

/**
 * 收集渲染体内的占位符注释。
 *
 * 只取注释节点里的占位符，避免误伤代码块等元素节点。
 * @param element 渲染体元素
 * @returns 文档顺序的占位符注释
 */
function collectRichPlaceholders(element: HTMLElement): Comment[] {
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_COMMENT)
    const placeholders: Comment[] = []

    while (walker.nextNode()) {
        const node = walker.currentNode as Comment

        if (node.data.startsWith("rich:")) {
            placeholders.push(node)
        }
    }

    return placeholders
}

/**
 * 在占位符缺失（innerHTML 没被刷新）但结构一致时，原位逐个重挂组件。
 *
 * 触发场景：新内容与旧内容渲染出的 HTML 逐字相同、但组件参数变了
 * （参数藏在标签里，剥离后不留痕迹，例如模型把 `name="A"` 改成了 `name="B"`）。
 * 旧宿主的位置就是新组件的位置，直接替换即可，不需要占位符。
 * @param messageId 消息 id
 * @param hosts 文档顺序的现存宿主（都在文档内）
 * @param components 待挂载的组件（与宿主位置对应）
 */
function remountRichInPlace(messageId: number, hosts: HTMLElement[], components: ParsedRichComponent[]) {
    // 先卸掉旧应用（宿主暂时留着占位），再逐个替换，避免中途出现空洞
    const previous = richMountRecords.get(messageId) ?? []
    richMountRecords.delete(messageId)

    for (const record of previous) {
        if (record.unmount) {
            try {
                record.unmount()
            } catch {
                // 卸载失败不影响后续清理
            }
        }
    }

    const records: RichMountRecord[] = []

    hosts.forEach((oldHost, position) => {
        const component = components[position]

        if (!component) {
            return
        }

        const host = document.createElement("span")
        host.className = "db-rich-inline"
        oldHost.replaceWith(host)

        const signature = richSignature(component)

        try {
            const app = createApp({
                render: () => h(component.component, component.props),
            })
            app.use(createPinia()).use(I18NextVue, { i18next }).use(router)
            app.mount(host)
            records.push({ host, unmount: () => app.unmount(), signature })
        } catch (error) {
            console.error("特殊组件渲染失败:", component.name, error)
            host.textContent = `[${component.name} 渲染失败]`
            records.push({ host, unmount: null, signature })
        }
    })

    if (records.length) {
        richMountRecords.set(messageId, records)
    }
}

/**
 * 在 DOM 更新后挂载所有待处理的特殊组件。
 *
 * 流式输出期间每次内容变化都会触发一次；已处理过的消息会被移出待办集合，
 * 不会重复插入。
 */
/**
 * 在 DOM 更新后挂载所有待处理的特殊组件。
 *
 * 流式输出期间每次内容变化都会触发一次；已处理过的消息会被移出待办集合，
 * 不会重复插入。
 *
 * 注意：有占位符才清旧宿主。`renderAssistant` 在内容不变的重渲染里会返回
 * 缓存的 HTML（例如落库时只清了 `renderedContent` 缓存标记），此时 Vue 因
 * 新旧字符串逐字相同而跳过 `innerHTML` 更新，DOM 里根本没有新鲜占位符——
 * 若照旧先清空，就会把活着的组件删掉却无处重挂（刷新前页面上只剩空白，
 * 这正是之前“流中不渲染、刷新后才有”的根因）。所以先看有没有占位符：
 * - 有：常规路径，清旧宿主后挂载；
 * - 没有但宿主活着且组件一致：同值重解析，什么都不做；
 * - 没有但组件参数变了：原位逐个重挂；
 * - 宿主与组件对不上：用缓存的 HTML 恢复占位符再挂载。
 */
async function flushRichMounts() {
    if (!pendingRichMounts.size) {
        return
    }

    await nextTick()

    for (const messageId of [...pendingRichMounts]) {
        const element = assistantBodies.get(messageId)

        if (!element) {
            continue
        }

        const components = richComponents.get(messageId)

        if (!components?.length) {
            pendingRichMounts.delete(messageId)
            continue
        }

        const placeholders = collectRichPlaceholders(element)

        if (placeholders.length) {
            // v-html 刚刷出新鲜占位符：卸掉旧实例后挂载
            dropRichMounts(messageId)
            mountRichAtPlaceholders(messageId, placeholders, components)
            pendingRichMounts.delete(messageId)
            continue
        }

        const hosts = [...element.querySelectorAll(".db-rich-inline")].filter((host): host is HTMLElement => host instanceof HTMLElement)
        const recordByHost = new Map((richMountRecords.get(messageId) ?? []).map(record => [record.host, record]))
        const liveSignatures = hosts.map(host => recordByHost.get(host)?.signature)
        const freshSignatures = components.map(richSignature)
        const verifiable = liveSignatures.every(signature => signature !== null && signature !== undefined)

        if (hosts.length === components.length && hosts.length > 0 && verifiable) {
            const unchanged = freshSignatures.every((signature, index) => signature !== null && signature === liveSignatures[index])

            if (!unchanged && freshSignatures.every(signature => signature !== null)) {
                remountRichInPlace(messageId, hosts, components)
            }

            pendingRichMounts.delete(messageId)
            continue
        }

        // 宿主与组件对不上（旧宿主被提前清掉、占位符也没了）：
        // 用缓存的 HTML 把占位符恢复出来再挂载，避免永久空白。
        const cached = props.messages.find(message => message.id === messageId)?.renderedContent

        if (cached && cached.includes("<!--rich:")) {
            dropRichMounts(messageId)
            element.innerHTML = cached
            mountRichComponents(messageId, element)
            pendingRichMounts.delete(messageId)
        }
        // 否则保持 pending，等下一次渲染/挂载时机重试
    }
}

/**
 * 清理所有由本组件挂载的特殊组件宿主与应用实例。
 */
function unmountRichComponents() {
    for (const messageId of [...richMountRecords.keys()]) {
        dropRichMounts(messageId)
    }

    richComponents.clear()
    pendingRichMounts.clear()
}

/**
 * 绑定助手消息渲染体元素（模板 ref 回调）。
 * 参数类型放宽到 `unknown`：函数式 ref 的实参在模板里会被推断成
 * `Element | ComponentPublicInstance | null` 的联合类型。
 * @param messageId 消息 id
 * @param element 对应的 DOM 元素；元素卸载时为 null
 */
function bindAssistantBody(messageId: number, element: unknown) {
    if (element instanceof HTMLElement) {
        assistantBodies.set(messageId, element)
        return
    }

    assistantBodies.delete(messageId)
}

/**
 * 拦截正文里的站内链接点击，走 SPA 跳转而不刷新整页。
 *
 * 只有带 `data-site-link` 标记的链接（由 markdown 层判定为站内路径）才接管；
 * 其余链接（外链）保持浏览器默认行为。修饰键点击也放行，
 * 让「新窗口打开」等习惯操作不受影响。
 * @param event 鼠标点击事件
 */
function handleBodyClick(event: MouseEvent) {
    if (event.defaultPrevented || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
        return
    }

    const anchor = (event.target as HTMLElement | null)?.closest?.("a[data-site-link]") as HTMLAnchorElement | null

    if (!anchor) {
        return
    }

    const route = parseSiteRoute(anchor.getAttribute("href") ?? "")

    if (!route) {
        return
    }

    event.preventDefault()
    void router.push(route)
}

/**
 * 单条消息的时间戳：HH:mm，等宽数字便于纵向对齐。
 * @param timestamp 消息创建时间
 * @returns 展示文本
 */
function formatMessageTime(timestamp: number): string {
    const date = new Date(timestamp)

    return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`
}

/**
 * 把用户提问里的技能提及（`$名称`）切成文本 / 技能片段。
 *
 * 对齐 ZCode 的气泡呈现：`$名称` 渲染成一枚带图标的 chip，而不是把 markdown
 * 原文（`[$名称](/名称/SKILL.md)`）暴露给用户。落库内容保持 canonical 原文不变。
 * @param text 用户提问原文
 * @returns 片段序列
 */
function userMentionParts(text: string): ReturnType<typeof parseSkillMentions> {
    return parseSkillMentions(text)
}

/**
 * 复制某条消息的原始 markdown。
 * @param message 消息
 */
async function copyMessage(message: AgentChatMessage) {
    const text = message.content

    if (!text.trim()) {
        return
    }

    try {
        await copyText(text)
        copiedId.value = message.id
        window.clearTimeout(copiedTimer)
        copiedTimer = window.setTimeout(() => {
            copiedId.value = 0
        }, 1200)
    } catch (error) {
        ui.showErrorMessage(t(label("copyFailed")), error instanceof Error ? error.message : "")
    }
}

/**
 * 滚动到底部。
 */
async function scrollToBottom() {
    await nextTick()
    const el = scrollerRef.value

    if (el) {
        el.scrollTop = el.scrollHeight
    }
}

/**
 * 记录用户是否仍在底部（用于决定是否自动跟随）。
 */
function handleScroll() {
    const el = scrollerRef.value

    if (!el) {
        return
    }

    isAtBottom.value = el.scrollTop + el.clientHeight >= el.scrollHeight - 24
}

/**
 * 工具调用分组的折叠键：消息 id + 分组 key，保证每组独立展开/收起。
 * @param messageId 消息 id
 * @param groupKey 分组 key（首条工具调用的稳定 key）
 */
function toolGroupKey(messageId: number, groupKey: string) {
    return `${messageId}:${groupKey}`
}

/**
 * 切换某条已完成消息的检索过程整体展开状态。
 * @param messageId 消息 id
 */
function toggleProcess(messageId: number) {
    expandedProcessIds.value = expandedProcessIds.value.includes(messageId)
        ? expandedProcessIds.value.filter(id => id !== messageId)
        : [...expandedProcessIds.value, messageId]
}

/**
 * 过程耗时的人类可读格式，形如 `13m34s` / `1h2m` / `8s`。
 *
 * 与 `utils/ai-log-format.ts` 的 `formatDuration` 口径不同：那边是日志页的精确格式
 * （`1.50s`），这边是对话流里粗粒度的过程耗时，按小时/分/秒取整。
 * @param ms 毫秒
 * @returns 展示文本
 */
function formatProcessDuration(ms: number): string {
    const totalSeconds = Math.max(0, Math.round(ms / 1000))
    const hours = Math.floor(totalSeconds / 3600)
    const minutes = Math.floor((totalSeconds % 3600) / 60)
    const seconds = totalSeconds % 60

    if (hours > 0) {
        return `${hours}h${minutes}m`
    }

    return minutes > 0 ? `${minutes}m${seconds}s` : `${seconds}s`
}

/**
 * 切换某个工具调用分组的展开状态。
 * @param messageId 消息 id
 * @param groupKey 分组 key
 */
function toggleToolGroup(messageId: number, groupKey: string) {
    const key = toolGroupKey(messageId, groupKey)

    expandedGroupKeys.value = expandedGroupKeys.value.includes(key)
        ? expandedGroupKeys.value.filter(item => item !== key)
        : [...expandedGroupKeys.value, key]
}

/**
 * 消息自带的统计小字：输入 / 输出 tokens、费用、耗时，字段与后台 AI 调用日志一致。
 * 输入是末次请求的上下文规模，输出是本轮累计输出；费用按每次模型请求的后端同口径累计。
 * @param message 助手消息
 * @returns 统计文案；没有任何可展示项时为空串
 */
function statsNoteOf(message: AgentChatMessage): string {
    const parts: string[] = []
    const usage = message.tokenUsage

    if (usage && (usage.input || usage.output)) {
        parts.push(t(label("tokenNote"), { input: formatCount(usage.input), output: formatCount(usage.output) }))
    }

    if (message.costMicros) {
        parts.push(formatCost(message.costMicros))
    }

    if (message.processMs) {
        parts.push(formatDuration(message.processMs))
    }

    return parts.join(" · ")
}

/** 思考段落的折叠键：消息 id + 段落序号，保证每条思考独立展开/收起 */
function reasoningKey(messageId: number, index: number) {
    return `${messageId}:${index}`
}

/**
 * 工具调用详情的折叠键：消息 id + trace id，保证每次调用独立展开/收起。
 * @param messageId 消息 id
 * @param traceId 工具调用 id
 */
function toolDetailKey(messageId: number, traceId: string) {
    return `${messageId}:${traceId}`
}

/**
 * 切换某个工具调用结果的展开状态（无结果原文的调用不可展开）。
 * @param messageId 消息 id
 * @param traceId 工具调用 id
 * @param hasResult 该调用是否带结果原文
 */
function toggleToolDetail(messageId: number, traceId: string, hasResult: boolean) {
    if (!hasResult) {
        return
    }

    const key = toolDetailKey(messageId, traceId)

    expandedToolKeys.value = expandedToolKeys.value.includes(key)
        ? expandedToolKeys.value.filter(item => item !== key)
        : [...expandedToolKeys.value, key]
}

/**
 * 切换某段思考的展开状态。
 * @param messageId 消息 id
 * @param index 段落序号
 */
function toggleReasoning(messageId: number, index: number) {
    const key = reasoningKey(messageId, index)

    expandedReasoningKeys.value = expandedReasoningKeys.value.includes(key)
        ? expandedReasoningKeys.value.filter(item => item !== key)
        : [...expandedReasoningKeys.value, key]
}

/**
 * 思考内容的收起态预览：取最后一个非空行并截断。
 * 收起时仍能看到模型「在想什么」，比纯粹的标题更有信息量。
 * @param text 思考文本
 * @returns 预览文本
 */
function reasoningPreview(text: string): string {
    const line = text
        .split("\n")
        .map(item => item.trim())
        .filter(Boolean)
        .at(-1)

    if (!line) {
        return ""
    }

    return line.length > 60 ? `${line.slice(0, 60)}…` : line
}

/**
 * 消息过程流中的一段：一段思考（可折叠）或一组连续的工具调用（可折叠）。
 *
 * 多个连续的工具调用合并成一组，标题一行概括「用了几个、哪些工具」，
 * 展开后逐条查看参数与结果；单次调用则直接铺成一行，不需要额外点击。
 */
interface TraceItem {
    /** 稳定 key */
    key: string
    /** 类型 */
    kind: "reasoning" | "toolGroup"
    /** 思考文本 */
    text?: string
    /** 该段思考的段落序号（用于折叠键） */
    index?: number
    /** 工具调用记录（toolGroup 时有值） */
    traces?: AgentChatToolTrace[]
}

/**
 * 取片段里的工具调用列表（思考片段为空数组）。
 * 单独抽出来是为了让模板里不用反复判空。
 * @param item 过程片段
 * @returns 工具调用列表
 */
function itemTraces(item: TraceItem): AgentChatToolTrace[] {
    return item.traces ?? []
}

/**
 * 把一条助手回复的执行过程整理成按时间顺序排列的片段列表。
 *
 * 顺序对应真实的 Agent 执行流：思考 → 工具调用 → 思考 → 工具调用 → 最终回答。
 * 思考片段可折叠；**连续多个工具调用合并成一组**（形如「使用了 3 个 模块清单、全库检索」），
 * 展开后逐条查看参数与结果，避免一次回复把整屏铺满工具条。
 *
 * **正在流式的那一段不在这里**：调用方约定「未收尾的思考不进 reasonings」，
 * 它只由 `props.reasoning` 单独渲染成末尾的「思考中」实时行。
 * 两者天然互斥，所以不会出现两个思考块。
 *
 * 历史数据（`reasonings` 尚未落库时的旧消息）只有 toolTraces，
 * 此时退化为纯工具调用列表，不会丢失执行过程。
 * @param message 助手消息
 * @returns 过程片段列表
 */
function traceItems(message: AgentChatMessage): TraceItem[] {
    const reasonings: AgentChatReasoning[] = message.reasonings ?? []
    const pending = new Map<string, AgentChatToolTrace>((message.toolTraces ?? []).map(trace => [trace.id, trace]))
    // 先按时间顺序拍平，再在第二步把连续的工具调用收成一组
    const flat: Array<{ kind: "reasoning"; key: string; text: string; index: number } | { kind: "tool"; trace: AgentChatToolTrace }> = []

    reasonings.forEach((reasoning, index) => {
        if (!reasoning.text.trim()) {
            return
        }

        flat.push({ kind: "reasoning", key: `r-${index}`, text: reasoning.text, index })

        for (const id of reasoning.toolCallIds) {
            const trace = pending.get(id)

            if (trace) {
                flat.push({ kind: "tool", trace })
                pending.delete(id)
            }
        }
    })

    // 剩余的（未与思考关联的，例如旧数据）工具调用按原顺序收尾
    for (const trace of pending.values()) {
        flat.push({ kind: "tool", trace })
    }

    const items: TraceItem[] = []
    let group: AgentChatToolTrace[] = []

    /** 把当前累积的工具调用收尾成一个分组片段 */
    const flushGroup = () => {
        if (!group.length) {
            return
        }

        items.push({ key: `g-${group[0].id}`, kind: "toolGroup", traces: group })
        group = []
    }

    for (const entry of flat) {
        if (entry.kind === "reasoning") {
            flushGroup()
            items.push({ key: entry.key, kind: "reasoning", text: entry.text, index: entry.index })
        } else {
            group.push(entry.trace)
        }
    }

    flushGroup()

    return items
}

/**
 * 工具调用分组标题里的工具名清单：按首次出现顺序去重后用「、」连接。
 * @param traces 分组内的工具调用
 * @returns 形如「模块清单、全库检索」的名称清单
 */
function groupToolNames(traces: AgentChatToolTrace[]): string {
    const names: string[] = []

    for (const trace of traces) {
        if (!names.includes(trace.label)) {
            names.push(trace.label)
        }
    }

    return names.join("、")
}

/**
 * 分组里是否还有正在执行的工具调用（决定标题是否显示转圈）。
 * @param item 过程片段
 * @returns 是否有调用在执行中
 */
function isGroupRunning(item: TraceItem): boolean {
    return itemTraces(item).some(trace => trace.status === "running")
}

/**
 * 单个工具参数值的可读文本：字符串原样、其它类型 JSON 化，过长截断。
 * @param value 参数值
 * @returns 展示文本
 */
function formatArgValue(value: unknown): string {
    const text = typeof value === "string" ? value : JSON.stringify(value)

    if (!text) {
        return ""
    }

    return text.length > 80 ? `${text.slice(0, 80)}…` : text
}

/**
 * 工具调用参数的单行摘要，形如 `module=achievement version=1.6`。
 * 空值（undefined / null / 空字符串）不展示，避免出现 `keyword=` 这类噪音。
 * @param trace 工具调用记录
 * @returns 参数摘要文本
 */
function formatToolArgs(trace: AgentChatToolTrace): string {
    return Object.entries(trace.args ?? {})
        .filter(([, value]) => value !== undefined && value !== null && value !== "")
        .map(([key, value]) => `${key}=${formatArgValue(value)}`)
        .join(" ")
}

/**
 * 工具调用参数的美化 JSON（详情展开后展示完整参数，替代行内截断的摘要）。
 * @param trace 工具调用记录
 * @returns 缩进后的 JSON 文本；无参数时为空串
 */
function formatToolJson(trace: AgentChatToolTrace): string {
    return trace.args && Object.keys(trace.args).length ? JSON.stringify(trace.args, null, 2) : ""
}

/**
 * 工具行的状态图标：执行中转圈、失败警示、完成检索。
 * @param status 执行状态
 * @returns 图标名
 */
function traceIcon(status: AgentChatToolTrace["status"]): IconTypes {
    if (status === "running") {
        return "ri:refresh-line"
    }

    return status === "error" ? "ri:error-warning-line" : "ri:search-line"
}

/**
 * 工具行状态图标的附加 class（转圈动画 / 错误配色）。
 * @param status 执行状态
 * @returns Tailwind class
 */
function traceIconClass(status: AgentChatToolTrace["status"]): string {
    if (status === "running") {
        return "animate-spin text-primary"
    }

    return status === "error" ? "text-error" : "text-base-content/40"
}

/**
 * 某条消息上挂着的提问卡片。
 *
 * 只取「当前挂起」或「消息自己落库的」两种来源：
 * - 当前挂起（props.pendingAsk）：本轮刚由模型发起，能续跑原循环；
 * - 消息自带（message.pendingAsk）：刷新 / 切换会话后从库里恢复，点了只能当新一轮提问。
 *
 * 用消息自带的兜底是为了不让刷新后的界面丢掉卡片——用户看到问题还在，
 * 只是作答会走新一轮，这比整张卡片凭空消失要好。
 * @param message 助手消息
 * @returns 提问请求；没有则 null
 */
function pendingAskOf(message: AgentChatMessage): AskUserRequest | null {
    const isLast = message.id === props.messages.at(-1)?.id

    if (isLast && props.pendingAsk) {
        return props.pendingAsk
    }

    return (message.pendingAsk as AskUserRequest | undefined) ?? null
}

/**
 * 某条消息当前是否正在流式输出（只有最后一条回复可能处于进行中）。
 * @param message 助手消息
 * @returns 是否正在生成
 */
function isLiveMessage(message: AgentChatMessage) {
    return props.busy && message.id === props.messages.at(-1)?.id
}

/**
 * 流式进行中、尚未收尾的思考文本（由 props.reasoning 提供）。
 * 它排在过程流末尾，等引擎收尾后由 message.reasonings 接管。
 * @param message 助手消息
 * @returns 未落库的思考文本；不属于当前消息时为 undefined
 */
function liveReasoningOf(message: AgentChatMessage): string | undefined {
    return isLiveMessage(message) && props.reasoning ? props.reasoning : undefined
}

/** 空状态下的示例提问：未显式传入时取翻译里的默认三条（响应式随语言切换） */
const exampleQuestions = computed(() => props.examples ?? [t(label("example1")), t(label("example2")), t(label("example3"))])

/**
 * 跟随信号：消息条数、最后一条内容长度或思考增量变化时触发滚动。
 */
const followSignal = computed(() => `${props.messages.length}:${props.messages.at(-1)?.content.length ?? 0}:${props.reasoning.length}`)

watch(followSignal, () => {
    // 特殊组件的挂载不依赖滚动，先排好再滚，避免挂载后高度变化导致位置跳动
    void flushRichMounts()

    if (isAtBottom.value) {
        void scrollToBottom()
    }
})

watch(
    () => props.messages.length,
    () => {
        isAtBottom.value = true
        void flushRichMounts()
        void scrollToBottom()
    }
)

/**
 * 会话切换信号：首条消息 id 变化即视为切会话（Dexie 自增 id 跨会话不会相同）。
 * 只看 length 时，新旧会话条数一致就不会触发强制滚动，这就是「切换对话后没有滚到底部」的根因。
 */
const conversationSignal = computed(() => props.messages[0]?.id ?? 0)

watch(conversationSignal, () => {
    // 清掉上个会话残留的富组件实例与待办（宿主已随旧 DOM 移除，不清会泄漏）
    const alive = new Set(props.messages.map(message => message.id))
    for (const id of [...richMountRecords.keys()]) {
        if (!alive.has(id)) {
            dropRichMounts(id)
        }
    }
    for (const id of [...richComponents.keys()]) {
        if (!alive.has(id)) {
            richComponents.delete(id)
        }
    }
    for (const id of [...pendingRichMounts]) {
        if (!alive.has(id)) {
            pendingRichMounts.delete(id)
        }
    }

    isAtBottom.value = true
    void scrollAfterSwitch()
})

/**
 * 切换会话后的滚动：等 DOM 落定 + 富组件挂载后再滚，异步组件与图片撑高后下一帧再补一次。
 */
async function scrollAfterSwitch() {
    await scrollToBottom()
    await flushRichMounts()
    await scrollToBottom()
    requestAnimationFrame(() => {
        if (isAtBottom.value) {
            void scrollToBottom()
        }
    })
}

/**
 * 渲染后再补一次挂载。
 *
 * `renderAssistant` 是在渲染过程中解析出特殊组件、把消息 id 记进待办的，
 * 而 watch 回调默认在渲染**之前**跑：只靠上面两个 watch，最后一次内容变化
 * （流式结束后不再有任何更新）解析出的占位符会一直留在待办里，页面上只剩一段注释，
 * 组件永远出不来。这里在每次更新后兜一次，保证占位符必然被替换成真实组件。
 */
onUpdated(() => {
    void flushRichMounts()
})

onBeforeUnmount(() => {
    window.clearTimeout(copiedTimer)
    unmountRichComponents()
    assistantBodies.clear()
})
</script>

<template>
    <!-- 消息滚动区：无背景；内容贴底（靠下显示），消息变多后自然向上滚动 -->
    <div ref="scrollerRef" class="db-chat-scroll min-h-0 flex-1 overflow-y-auto" @scroll="handleScroll">
        <div class="flex min-h-full flex-col justify-end">
            <div class="mx-auto w-full max-w-3xl px-1 pb-1">
                <!-- 空状态：给出可直接照抄的提问示例 -->
                <div v-if="!props.messages.length" class="py-2">
                    <p v-if="props.emptyKicker" class="text-[0.6875rem] uppercase tracking-[0.28em] text-base-content/35">
                        {{ props.emptyKicker }}
                    </p>
                    <p class="mt-2 text-sm text-base-content/60">{{ t(label("chatEmptyTip")) }}</p>
                    <ul class="mt-3 flex flex-col gap-1.5">
                        <li v-for="question in exampleQuestions" :key="question" class="text-xs text-base-content/45">· {{ question }}</li>
                    </ul>
                </div>

                <ul v-else class="flex flex-col gap-5">
                    <li v-for="message in props.messages" :key="message.id" class="group/msg">
                        <!-- 用户提问：右对齐，hairline 边框区分 -->
                        <div v-if="message.role === 'user'" class="flex flex-col items-end gap-1.5">
                            <!-- 附图排在正文之前：与发给模型的顺序一致，也符合「先看图再看问题」 -->
                            <div v-if="message.images?.length" class="flex max-w-[80%] flex-wrap justify-end gap-2">
                                <img
                                    v-for="(image, index) in message.images"
                                    :key="index"
                                    :src="chatImageDataUrl(image)"
                                    class="max-h-48 max-w-full border border-base-content/15 object-contain"
                                    :alt="t(label('userImage'))"
                                />
                            </div>

                            <!--
                              用户提问：技能提及（`$名称`）渲染成一枚带图标的 chip，
                              markdown 原文（`[$名称](/名称/SKILL.md)`）只留在落库内容与发往模型的正文里。
                            -->
                            <p
                                v-if="message.content"
                                class="db-selectable max-w-[80%] border border-base-content/15 bg-base-content/5 px-3 py-2 text-sm leading-6 whitespace-pre-wrap"
                            >
                                <template v-for="(part, index) in userMentionParts(message.content)" :key="index">
                                    <span
                                        v-if="part.type === 'skill'"
                                        class="inline-flex items-center gap-1 align-top leading-6 font-medium text-primary"
                                    >
                                        <Icon icon="ri:magic-line" class="h-3.5 w-3.5 shrink-0" />
                                        {{ part.name }}
                                    </span>
                                    <template v-else>{{ part.text }}</template>
                                </template>
                            </p>

                            <!-- 时间戳 + 操作：均仅悬停该条消息时显示，右侧对齐与气泡对齐 -->
                            <div
                                class="mt-1 flex h-4 items-center gap-1.5 opacity-0 transition-opacity duration-200 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100"
                            >
                                <span class="text-[0.625rem] tabular-nums text-base-content/35">
                                    {{ formatMessageTime(message.createdAt) }}
                                </span>
                                <button
                                    type="button"
                                    class="grid size-4 cursor-pointer place-items-center text-base-content/35 transition-colors duration-200 hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                                    :title="t(label('copyUserTitle'))"
                                    :aria-label="t(label('copyUserTitle'))"
                                    @click="copyMessage(message)"
                                >
                                    <Icon :icon="copiedId === message.id ? 'ri:check-line' : 'ri:file-copy-line'" class="h-3.5 w-3.5" />
                                </button>
                            </div>
                        </div>

                        <!--
                          上下文压缩边界：一条分隔线。摘要正文不进消息流（历史还在下方滚动区里），
                          模型侧以边界摘要替代边界之前的消息——两边看到的不是同一份内容，这条线就是分界。
                          中文文案不用 font-mono（见 db-style 禁则）。
                        -->
                        <div v-else-if="message.role === 'system'" class="flex items-center gap-3 py-1">
                            <span class="h-px min-w-0 flex-1 bg-base-content/12" />
                            <span class="flex shrink-0 items-center gap-1.5 text-[0.6875rem] tracking-wide text-base-content/40">
                                <Icon icon="ri:file-zip-line" class="h-3 w-3" />
                                {{ t(label("compactedSeparator")) }}
                            </span>
                            <span class="h-px min-w-0 flex-1 bg-base-content/12" />
                        </div>

                        <!-- 助手回复：执行过程（思考可折叠 + 连续工具调用合并折叠）+ markdown 正文 -->
                        <div v-else class="flex flex-col items-start gap-2">
                            <div v-if="traceItems(message).length || liveReasoningOf(message)" class="flex w-full flex-col gap-1">
                                <!--
                                  过程已完成：整块思考 / 工具调用收成一行并展示耗时，
                                  点击展开查看完整过程；正在流式输出的那条始终铺开，不受此折叠控制。
                                -->
                                <button
                                    v-if="!isLiveMessage(message)"
                                    type="button"
                                    class="flex w-full cursor-pointer items-center gap-1.5 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                                    :aria-expanded="expandedProcessIds.includes(message.id)"
                                    @click="toggleProcess(message.id)"
                                >
                                    <Icon
                                        icon="ri:arrow-right-s-line"
                                        class="h-3 w-3 shrink-0 text-base-content/35 transition-transform duration-200"
                                        :class="expandedProcessIds.includes(message.id) ? 'rotate-90' : ''"
                                    />
                                    <span class="text-[0.6875rem] text-base-content/45">
                                        {{
                                            message.processMs
                                                ? t(label("processDone"), { duration: formatProcessDuration(message.processMs) })
                                                : t(label("processDoneNoTime"))
                                        }}
                                    </span>
                                </button>

                                <template v-if="isLiveMessage(message) || expandedProcessIds.includes(message.id)">
                                    <template v-for="item in traceItems(message)" :key="item.key">
                                        <!-- 思考：默认折叠，标题右侧给末行预览；展开后完整显示 -->
                                        <div v-if="item.kind === 'reasoning'" class="flex flex-col gap-1">
                                            <button
                                                type="button"
                                                class="group/think flex w-full cursor-pointer items-baseline gap-1.5 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                                                :aria-expanded="expandedReasoningKeys.includes(reasoningKey(message.id, item.index ?? 0))"
                                                @click="toggleReasoning(message.id, item.index ?? 0)"
                                            >
                                                <Icon
                                                    icon="ri:arrow-right-s-line"
                                                    class="h-3 w-3 shrink-0 translate-y-0.5 text-base-content/35 transition-transform duration-200"
                                                    :class="
                                                        expandedReasoningKeys.includes(reasoningKey(message.id, item.index ?? 0))
                                                            ? 'rotate-90'
                                                            : ''
                                                    "
                                                />
                                                <span class="shrink-0 text-[0.625rem] uppercase tracking-[0.2em] text-base-content/40">
                                                    {{ t(label("thinking")) }}
                                                </span>
                                                <span
                                                    v-if="!expandedReasoningKeys.includes(reasoningKey(message.id, item.index ?? 0))"
                                                    class="min-w-0 flex-1 truncate text-[0.6875rem] text-base-content/35"
                                                >
                                                    {{ reasoningPreview(item.text ?? "") }}
                                                </span>
                                            </button>

                                            <p
                                                v-if="expandedReasoningKeys.includes(reasoningKey(message.id, item.index ?? 0))"
                                                class="db-selectable border-l border-base-content/12 pl-2 text-[0.6875rem] leading-5 text-base-content/45 whitespace-pre-wrap"
                                            >
                                                {{ item.text }}
                                            </p>
                                        </div>

                                        <!--
                                          工具调用：单次调用直接铺成一行；连续多次调用合并成一条总览，
                                          展开后逐条查看参数与结果（参考 Codex 的过程折叠方式）。
                                        -->
                                        <div v-else class="flex flex-col gap-1">
                                            <button
                                                v-if="itemTraces(item).length > 1"
                                                type="button"
                                                class="flex w-full cursor-pointer items-center gap-1.5 text-left focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                                                :title="
                                                    expandedGroupKeys.includes(toolGroupKey(message.id, item.key))
                                                        ? t(label('traceCollapse'))
                                                        : t(label('traceExpand'))
                                                "
                                                :aria-expanded="expandedGroupKeys.includes(toolGroupKey(message.id, item.key))"
                                                @click="toggleToolGroup(message.id, item.key)"
                                            >
                                                <Icon
                                                    icon="ri:arrow-right-s-line"
                                                    class="h-3 w-3 shrink-0 text-base-content/35 transition-transform duration-200"
                                                    :class="
                                                        expandedGroupKeys.includes(toolGroupKey(message.id, item.key))
                                                            ? 'rotate-90'
                                                            : ''
                                                    "
                                                />
                                                <Icon
                                                    v-if="isGroupRunning(item)"
                                                    icon="ri:refresh-line"
                                                    class="h-3 w-3 shrink-0 animate-spin text-primary"
                                                />
                                                <span class="text-[0.6875rem] text-base-content/45">
                                                    {{
                                                        t(label("toolsUsed"), {
                                                            total: itemTraces(item).length,
                                                            tools: groupToolNames(itemTraces(item)),
                                                        })
                                                    }}
                                                </span>
                                            </button>

                                            <ul
                                                v-if="
                                                    itemTraces(item).length === 1 ||
                                                    expandedGroupKeys.includes(toolGroupKey(message.id, item.key))
                                                "
                                                class="flex flex-col gap-0.5"
                                                :class="
                                                    itemTraces(item).length > 1 ? 'ml-1.5 border-l border-base-content/12 pl-2.5' : ''
                                                "
                                            >
                                                <li v-for="trace in itemTraces(item)" :key="trace.id" class="flex flex-col">
                                                    <!--
                                                      带结果原文（后台日志回放 / 新版落库）时整行可点击展开；
                                                      未展开时参数单行截断，展开后看完整参数与结果原文。
                                                      实时旧数据没有结果原文，行保持纯展示
                                                    -->
                                                    <component
                                                        :is="trace.result ? 'button' : 'div'"
                                                        :type="trace.result ? 'button' : undefined"
                                                        class="flex w-full items-baseline gap-1.5 text-left text-[0.6875rem] leading-5"
                                                        :class="
                                                            trace.result
                                                                ? 'cursor-pointer focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary'
                                                                : ''
                                                        "
                                                        :aria-expanded="
                                                            trace.result ? expandedToolKeys.includes(toolDetailKey(message.id, trace.id)) : undefined
                                                        "
                                                        @click="toggleToolDetail(message.id, trace.id, Boolean(trace.result))"
                                                    >
                                                        <Icon
                                                            :icon="traceIcon(trace.status)"
                                                            class="h-3 w-3 shrink-0 translate-y-0.5"
                                                            :class="traceIconClass(trace.status)"
                                                        />
                                                        <span class="shrink-0 text-base-content/55">{{ trace.label }}</span>
                                                        <span class="min-w-0 flex-1 truncate">
                                                            <span v-if="formatToolArgs(trace)" class="text-base-content/35"
                                                                >/ {{ formatToolArgs(trace) }}
                                                            </span>
                                                            <span v-if="trace.summary" class="text-base-content/30"
                                                                >· {{ trace.summary }}</span
                                                            >
                                                        </span>
                                                        <Icon
                                                            v-if="trace.result"
                                                            icon="ri:arrow-down-s-line"
                                                            class="h-3 w-3 shrink-0 self-center text-base-content/30 transition-transform duration-200"
                                                            :class="expandedToolKeys.includes(toolDetailKey(message.id, trace.id)) ? 'rotate-180' : ''"
                                                        />
                                                    </component>

                                                    <!-- 展开后的完整参数与结果原文（无则不渲染对应段）；db-selectable 允许选中复制 -->
                                                    <div
                                                        v-if="trace.result && expandedToolKeys.includes(toolDetailKey(message.id, trace.id))"
                                                        class="db-selectable mt-0.5 flex flex-col gap-1 border-l border-base-content/12 pl-2.5"
                                                    >
                                                        <pre
                                                            v-if="formatToolJson(trace)"
                                                            class="font-mono text-[0.6875rem] leading-5 whitespace-pre-wrap wrap-break-word text-base-content/60"
                                                        >{{ formatToolJson(trace) }}</pre>
                                                        <pre
                                                            class="max-h-48 overflow-auto border-l border-primary/40 pl-2 font-mono text-[0.6875rem] leading-5 whitespace-pre-wrap wrap-break-word text-base-content/45"
                                                        >{{ trace.result }}</pre>
                                                    </div>
                                                </li>
                                            </ul>
                                        </div>
                                    </template>

                                    <!-- 流式过程中尚未收尾的思考段落 -->
                                    <div v-if="liveReasoningOf(message)" class="flex items-baseline gap-1.5">
                                        <Icon icon="ri:refresh-line" class="h-3 w-3 shrink-0 translate-y-0.5 animate-spin text-primary" />
                                        <span class="shrink-0 text-[0.625rem] uppercase tracking-[0.2em] text-primary/70">{{
                                            t(label("thinkingLive"))
                                        }}</span>
                                        <span class="min-w-0 flex-1 truncate text-[0.6875rem] text-base-content/40">
                                            {{ reasoningPreview(liveReasoningOf(message) ?? "") }}
                                        </span>
                                    </div>
                                </template>
                            </div>

                            <div
                                v-if="message.content"
                                :ref="element => bindAssistantBody(message.id, element)"
                                class="db-md db-selectable text-sm leading-6 text-base-content/85"
                                v-html="renderAssistant(message)"
                                @click="handleBodyClick"
                            />

                            <p
                                v-else-if="props.busy && message.id === props.messages.at(-1)?.id"
                                class="flex items-center gap-1.5 text-xs text-base-content/40"
                            >
                                <Icon icon="ri:refresh-line" class="h-3.5 w-3.5 animate-spin" />
                                {{ t(label("searching")) }}
                            </p>

                            <!--
                              挂起的提问卡片：模型调用了 ask_user，等用户选择或输入。
                              只在最后一条助手消息上渲染——它是这条回复的一部分，
                              历史的提问卡片（已从库里恢复）点击后只能当新一轮提问发出。
                            -->
                            <DBAskUserPanel
                                v-if="pendingAskOf(message)"
                                class="w-full max-w-xl"
                                :request="pendingAskOf(message)!"
                                :busy="props.busy"
                                :i18n-prefix="props.i18nPrefix"
                                @answer="emit('answer', $event)"
                                @skip="emit('skip')"
                            />

                            <!-- 时间戳 + token 用量 + 操作：均仅悬停该条回复时显示，左侧对齐与正文对齐 -->
                            <div
                                class="flex h-4 items-center gap-1.5 opacity-0 transition-opacity duration-200 group-hover/msg:opacity-100 group-focus-within/msg:opacity-100"
                            >
                                <span class="text-[0.625rem] tabular-nums text-base-content/35">
                                    {{ formatMessageTime(message.createdAt) }}
                                </span>
                                <!-- 本条回复的输入 / 输出、费用与耗时：与时间同行的小字（含中文，不用 font-mono） -->
                                <span v-if="statsNoteOf(message)" class="text-[0.625rem] tabular-nums text-base-content/35">
                                    {{ statsNoteOf(message) }}
                                </span>
                                <button
                                    type="button"
                                    class="grid size-4 cursor-pointer place-items-center text-base-content/35 transition-colors duration-200 hover:text-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-primary"
                                    :title="t(label('copyAssistantTitle'))"
                                    :aria-label="t(label('copyAssistantTitle'))"
                                    @click="copyMessage(message)"
                                >
                                    <Icon :icon="copiedId === message.id ? 'ri:check-line' : 'ri:file-copy-line'" class="h-3.5 w-3.5" />
                                </button>
                            </div>

                            <!-- 元信息小字（后台日志回放用）：token 数 / 费用 / 耗时 / 失败原因，前端实时对话不渲染 -->
                            <p v-if="message.metaNote" class="font-mono text-[0.625rem] leading-4 text-base-content/35">
                                {{ message.metaNote }}
                            </p>
                        </div>
                    </li>
                </ul>
            </div>
        </div>
    </div>
</template>

<style scoped>
.db-selectable,
.db-selectable :deep(*) {
    user-select: text;
}

/* 消息区滚动条：细、无轨道 */
.db-chat-scroll {
    scrollbar-width: thin;
    scrollbar-color: color-mix(in srgb, var(--color-base-content) 22%, transparent) transparent;
}

.db-chat-scroll::-webkit-scrollbar {
    width: 6px;
    height: 6px;
}

.db-chat-scroll::-webkit-scrollbar-thumb {
    background: color-mix(in srgb, var(--color-base-content) 20%, transparent);
}

.db-chat-scroll::-webkit-scrollbar-track {
    background: transparent;
}

/* markdown 正文排版：直角、无背景、以间距与 hairline 区分层级 */
.db-md :deep(p) {
    margin: 0.35em 0;
}

.db-md :deep(h1),
.db-md :deep(h2),
.db-md :deep(h3),
.db-md :deep(h4) {
    margin: 0.6em 0 0.3em;
    font-weight: 600;
    color: var(--color-base-content);
}

.db-md :deep(h1) {
    font-size: 1.05rem;
}

.db-md :deep(h2) {
    font-size: 1rem;
}

.db-md :deep(h3),
.db-md :deep(h4) {
    font-size: 0.9rem;
}

.db-md :deep(ul),
.db-md :deep(ol) {
    margin: 0.35em 0;
    padding-left: 1.2em;
}

.db-md :deep(li) {
    margin: 0.15em 0;
}

.db-md :deep(blockquote) {
    margin: 0.4em 0;
    padding-left: 0.75em;
    border-left: 2px solid color-mix(in srgb, var(--color-primary) 45%, transparent);
    color: color-mix(in srgb, var(--color-base-content) 60%, transparent);
}

.db-md :deep(code) {
    padding: 0.1em 0.3em;
    background: color-mix(in srgb, var(--color-base-content) 8%, transparent);
    font-family: "CaskaydiaCove", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    font-size: 0.82em;
}

.db-md :deep(pre) {
    margin: 0.5em 0;
    padding: 0.6em 0.75em;
    overflow-x: auto;
    border: 1px solid color-mix(in srgb, var(--color-base-content) 12%, transparent);
}

.db-md :deep(pre code) {
    background: transparent;
    padding: 0;
}

.db-md :deep(table) {
    width: 100%;
    margin: 0.5em 0;
    border-collapse: collapse;
    font-size: 0.8rem;
}

.db-md :deep(th),
.db-md :deep(td) {
    padding: 0.35em 0.6em;
    border-bottom: 1px solid color-mix(in srgb, var(--color-base-content) 12%, transparent);
    text-align: left;
}

.db-md :deep(th) {
    font-weight: 600;
    color: color-mix(in srgb, var(--color-base-content) 70%, transparent);
}

.db-md :deep(a) {
    color: var(--color-primary);
    text-decoration: underline;
}

.db-md :deep(hr) {
    margin: 0.8em 0;
    border: 0;
    border-top: 1px solid color-mix(in srgb, var(--color-base-content) 12%, transparent);
}

.db-md :deep(strong) {
    font-weight: 600;
    color: var(--color-base-content);
}
</style>
