// 必须排在所有静态导入之前：TLA 期间投递的消息靠它缓冲（见 worker-message-buffer 头注释）
import { installWorkerMessageHandler } from "@/data/worker-message-buffer"
import type { SkinModelPayload } from "./skin-model"
import type { SkinCameraPose, SkinModelLoadResult } from "./skin-model-renderer"
import { SkinModelRenderer } from "./skin-model-renderer"

/**
 * 皮肤渲染 worker：GLB 合并 / meshopt 解码 / 逐顶点分析 / 着色器编译 / 贴图上传全部在这里跑，
 * 主线程只负责输入与相机数学。worker 里没有 rAF，渲染节奏由主线程可见时的心跳消息驱动。
 */

type SkinWorkerRequest =
    | { type: "init"; canvas: OffscreenCanvas; pixelRatio: number }
    | { type: "resize"; width: number; height: number }
    | { type: "pose"; pose: SkinCameraPose }
    | { type: "frame"; time: number; width: number; height: number }
    | { type: "load"; id: number; payload: SkinModelPayload }
    | { type: "setColors"; ids: number[]; hairIds: number[] }

const renderer = new SkinModelRenderer()

/**
 * 渲染合并：frame 消息每 16.7ms 来一条，而大尺寸超采样绘制一帧可能花掉几十毫秒。
 * 若收到就同步画，慢机器上消息队列会越积越长，之后的输入/resize 全部排队受害。
 * 改成消息里只记账、setTimeout(0) 里画最新一帧：渲染节奏自适应绘制耗时，
 * 过期帧只更新状态直接丢弃，pose/resize 最多只排一次绘制的队。
 */
let latestFrameTime = 0
let renderScheduled = false

function scheduleRender() {
    if (renderScheduled) return
    renderScheduled = true
    setTimeout(() => {
        renderScheduled = false
        renderer.frame(latestFrameTime)
    }, 0)
}

installWorkerMessageHandler((event: MessageEvent<SkinWorkerRequest>) => {
    const message = event.data
    switch (message.type) {
        case "init":
            renderer.init(message.canvas, message.pixelRatio)
            break
        case "resize":
            renderer.resize(message.width, message.height)
            scheduleRender()
            break
        case "pose":
            renderer.setPose(message.pose)
            scheduleRender()
            break
        case "frame":
            latestFrameTime = message.time
            // 尺寸随身带：Teleport 搬家万一漏了 resize 消息，下一帧心跳即纠正。
            if (
                message.width > 0 &&
                message.height > 0 &&
                (message.width !== renderer.canvasWidth || message.height !== renderer.canvasHeight)
            )
                renderer.resize(message.width, message.height)
            scheduleRender()
            break
        case "setColors":
            renderer.setColors(message.ids, message.hairIds)
            scheduleRender()
            break
        case "load":
            renderer.load(message.payload).then(
                (result: SkinModelLoadResult) => self.postMessage({ type: "loaded", id: message.id, ...result }),
                (error: unknown) =>
                    self.postMessage({ type: "loadError", id: message.id, error: error instanceof Error ? error.message : String(error) })
            )
            break
    }
})
