import { type Ref, shallowRef, watch } from "vue"
import type { CharBuildTimeline, CharSettings, TranscendSlotGroup } from "@/data"
import { requestPageEval } from "@/utils/calc-worker"
import { computePageEval, type PageEvalInput, type PageEvalResult } from "@/utils/page-eval"

/**
 * 构筑页求值状态：页面全部重型数值求值的唯一来源。
 *
 * 数据流：
 * - 首屏（或换角色后的首个版本）在主线程同步计算一次（TS 降级，保证立即可见）；
 * - 之后的每次设置变更都交给共享 calc worker 重算，主线程只消费回包——
 *   收敛属性 / 伤害 / DOT / 探针不再占用主线程，UI 零卡顿；
 * - 回包按版本号防乱序覆盖；计算期间沿用旧值（与收益角标的陈旧口径一致），
 *   避免数字闪烁或缺帧；
 * - 求值输入指纹幂等去重：teamNBuild 链接 id / 变体字母等纯 UI 字段变化不发求值。
 *
 * 输入要求：`settings` 为响应式完整配置，`charId` / 探针激活侧变化同样触发重算。
 */
export function useCharBuildEval(options: {
    charId: Ref<number>
    settings: Ref<CharSettings>
    /** 主控时间线解析（每次求值调用一次；时间线内容变化需由调用方触发 schedule） */
    resolveTimeline?: () => CharBuildTimeline | undefined
    /** 背包特效快照（纯数据；useGlobal 侧的特效等级来源） */
    inv?: Ref<import("@/data").CharBuildInvSnapshot | undefined>
    /** 激活的构筑位面板（协战面板与探针的按需计算依据） */
    activeSides?: Ref<TranscendSlotGroup[]>
    /** 是否已就绪（数据包 / 角色可用）；未就绪不求值 */
    ready?: Ref<boolean>
    /** 数据包水合键：换包后全部求值必须按新数据表重算（worker 同步重置） */
    tick?: Ref<unknown>
}) {
    /** 当前生效的求值包（首屏同步填充，之后全部由 worker 回包替换） */
    const bundle = shallowRef<PageEvalResult | null>(null)

    /** 上一次派发求值的输入指纹（幂等去重 + 首版判定；含角色 id，跨角色不复用） */
    let lastFingerprint = ""
    /** 当前求值包所属的角色 */
    let lastCharId = 0
    let workerRequestId = 0
    let timer: ReturnType<typeof setTimeout> | undefined

    function plain<T>(value: T): T {
        return JSON.parse(JSON.stringify(value)) as T
    }

    function isReady(): boolean {
        return (options.ready?.value ?? true) && options.charId.value > 0
    }

    /** 组一次求值输入（响应式对象洗消一次，指纹与载荷共用同一份序列化） */
    function buildInput(): { input: PageEvalInput; fingerprint: string } {
        const settings = plain(options.settings.value) as unknown as Record<string, unknown>
        const timeline = options.resolveTimeline?.()
        const plainTimeline = timeline ? plain(timeline) : undefined
        const input: PageEvalInput = {
            charId: options.charId.value,
            settings: settings as unknown as CharSettings,
            inv: options.inv?.value ? plain(options.inv.value) : undefined,
            timeline: plainTimeline,
            activeSides: options.activeSides?.value?.length ? [...new Set(options.activeSides.value)] : undefined,
        }
        // 指纹 = 求值输入本身（纯 UI 字段剔除）：链接 id / 变体字母只决定懒物化来源，不影响计算
        const fingerprint = JSON.stringify({
            ...settings,
            team1Build: undefined,
            team1BuildVariant: undefined,
            team2Build: undefined,
            team2BuildVariant: undefined,
            charId: input.charId,
            inv: input.inv ?? null,
            timeline: plainTimeline ?? null,
            activeSides: input.activeSides ?? null,
        })
        return { input, fingerprint }
    }

    /** 发一次 worker 求值；只接受最后一次请求的回包 */
    function postWorkerEval(input: PageEvalInput) {
        const id = ++workerRequestId
        requestPageEval(input)
            .then(result => {
                if (id !== workerRequestId) return
                if (options.charId.value !== input.charId) return
                bundle.value = result
            })
            .catch(error => console.error("构筑页求值worker计算失败", error))
    }

    /** 触发一次重算：首版（或换角色首版）同步 TS 降级；后续变更防抖后全部交给 worker */
    function schedule() {
        if (!isReady()) {
            bundle.value = null
            lastFingerprint = ""
            return
        }
        const { input, fingerprint } = buildInput()
        // 求值输入未变（纯 UI 字段 / 链接 id 变化）：不重复占用 worker
        if (fingerprint === lastFingerprint) return
        // 换角色后旧求值包属于上一个角色：清空并走首版同步降级（跨角色不得复用旧数值）
        if (bundle.value && input.charId !== lastCharId) bundle.value = null
        lastCharId = input.charId
        lastFingerprint = fingerprint
        if (!bundle.value) {
            // 首屏 / 换角色首版：同步降级，不等待防抖与 worker 冷启动
            if (timer) {
                clearTimeout(timer)
                timer = undefined
            }
            try {
                bundle.value = computePageEval(input)
            } catch (error) {
                console.error("构筑页首屏求值失败", error)
            }
            postWorkerEval(input)
            return
        }
        if (timer) clearTimeout(timer)
        timer = setTimeout(() => {
            timer = undefined
            postWorkerEval(buildInput().input)
        }, 120)
    }

    watch(
        [
            options.charId,
            options.settings,
            ...(options.activeSides ? [options.activeSides] : []),
            ...(options.ready ? [options.ready] : []),
            ...(options.tick ? [options.tick] : []),
        ],
        () => schedule(),
        { deep: true, immediate: true }
    )

    return { bundle, schedule }
}
