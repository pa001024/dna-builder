import { type Ref, readonly, ref } from "vue"

/**
 * 全局 Shift 按住状态（模块级单例）：预览装备卡据此展开专属词条的生效字段。
 *
 * 短按（按下到松开小于 300ms）翻转常驻开关；长按期间按住即展开，松开一律关闭
 * （含短按建立的常驻）——松开行为只看持有时长，两种手势共用同一条时长判定。
 * 在 window 捕获阶段监听 keydown / keyup（焦点在输入框或子组件阻止冒泡时仍能感知），
 * 窗口失焦 / 页面隐藏时复位物理按住态（常驻开关保留），避免松开 Shift 后卡在按住态。
 * 无 window 环境（SSR / node 测试）安全降级为恒 false，不注册任何监听。
 * 监听在模块加载时即挂载：用户先按住 Shift 再首次打开预览，也要立即进入详情态。
 */

/** 短按判定时长（毫秒）：按下到松开小于该值视为短按 */
export const SHIFT_TAP_THRESHOLD_MS = 300

const physHeld = ref(false)
const tapToggle = ref(false)
const shiftHeld = ref(false)
const shiftHeldState = readonly(shiftHeld)
let listening = false
let pressStartedAt: number | null = null

/**
 * 合并物理按住与常驻开关（相同值不触发响应式更新）。
 */
function syncShiftHeld() {
    const value = physHeld.value || tapToggle.value

    if (shiftHeld.value !== value) shiftHeld.value = value
}

/**
 * keydown：Shift 本体或其组合键（`shiftKey`）都视为按住；
 * 仅在 Shift 本体按下且非自动重复时记录按下时刻，供松开时判定短按。
 * @param event 键盘事件
 */
function handleKeyDown(event: KeyboardEvent) {
    if (event.key === "Shift" && !event.repeat && !physHeld.value) pressStartedAt = Date.now()
    if (event.key === "Shift" || event.shiftKey) {
        physHeld.value = true
        syncShiftHeld()
    }
}

/**
 * keyup：释放 Shift 本体时按持有时长分流——短按翻转常驻开关，长按只收回按住态；
 * 任意按键释放时 `shiftKey` 已为 false 则兜底清掉按住态（Shift 在窗口外松开）。
 * @param event 键盘事件
 */
function handleKeyUp(event: KeyboardEvent) {
    if (event.key === "Shift") {
        const duration = pressStartedAt === null ? Number.POSITIVE_INFINITY : Date.now() - pressStartedAt

        pressStartedAt = null
        if (duration < SHIFT_TAP_THRESHOLD_MS) tapToggle.value = !tapToggle.value
        else tapToggle.value = false
        physHeld.value = false
        syncShiftHeld()
    } else if (!event.shiftKey) {
        physHeld.value = false
        syncShiftHeld()
    }
}

/** 窗口失焦复位物理按住态（常驻开关保留） */
function resetShiftHeld() {
    pressStartedAt = null
    physHeld.value = false
    syncShiftHeld()
}

/** 页面切走后复位（keyup 可能收不到） */
function handleVisibilityChange() {
    if (window.document.hidden) resetShiftHeld()
}

/** 挂载单例监听（幂等；无 window 的 SSR / node 环境跳过） */
function ensureShiftHeldListeners() {
    if (listening || typeof window === "undefined") return
    listening = true
    window.addEventListener("keydown", handleKeyDown, true)
    window.addEventListener("keyup", handleKeyUp, true)
    window.addEventListener("blur", resetShiftHeld)
    window.document.addEventListener("visibilitychange", handleVisibilityChange)
}

// 模块加载即预热：首次 useShiftHeld（首张预览卡挂载）之前已按住的 Shift 也能被记录
ensureShiftHeldListeners()

/**
 * Shift 按住状态（单例，所有订阅者共享）。
 * @returns 只读响应式状态：按住 Shift 为 true
 */
export function useShiftHeld(): Readonly<Ref<boolean>> {
    ensureShiftHeldListeners()

    return shiftHeldState
}
