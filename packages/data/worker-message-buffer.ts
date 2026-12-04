/**
 * Worker 消息缓冲：必须在任何「带 top-level await 的模块」之前完成求值并挂上 onmessage。
 *
 * 背景：模块 worker 在求值期间遇到跨宏任务的 TLA（如数据包水合读 OPFS / IndexedDB）时，
 * 事件循环不会停摆——期间投递进来的 message 事件照常派发，而此时真正的处理器还没装上，
 * 消息被静默丢弃（纯微任务 TLA / 无 TLA 无此问题，已在 Chromium 实测复现）。
 * 本模块零运行时依赖，求值绝不挂起，委托器第一时间接管消息入口：
 * 处理器未就绪时消息入队，处理器安装后以微任务冲刷（此时求值级联已结束，
 * 最终处理器——而非中间被覆盖的——会收到全部消息），FIFO 顺序不破坏。
 *
 * 用法：worker 入口 import 本模块（必须排在数据模块之前），
 * 收尾用 {@link installWorkerMessageHandler} 替代 `self.onmessage = ...`。
 */

type WorkerMessageHandler = (event: MessageEvent) => void

const bufferedEvents: MessageEvent[] = []
let handler: WorkerMessageHandler | null = null

function flushBufferedEvents(): void {
    if (!handler || bufferedEvents.length === 0) return
    const events = bufferedEvents.splice(0, bufferedEvents.length)
    for (const event of events) handler(event)
}

self.onmessage = (event: MessageEvent) => {
    if (handler && bufferedEvents.length === 0) {
        handler(event)
        return
    }
    bufferedEvents.push(event)
    flushBufferedEvents()
}

/**
 * 安装 worker 消息处理器并冲刷缓冲队列。
 * 冲刷排在微任务里：求值级联中靠后的安装会覆盖靠前的（组合入口覆盖 `Calc.worker` 的独立入口），
 * 微任务在级联收尾后才执行，保证缓冲消息只经过最终处理器。
 * @param next 消息处理器
 */
export function installWorkerMessageHandler(next: WorkerMessageHandler): void {
    handler = next
    queueMicrotask(flushBufferedEvents)
}
