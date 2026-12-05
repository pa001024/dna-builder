import { PerspectiveCamera, Vector3 } from "three"
import { OrbitControls } from "three/addons/controls/OrbitControls.js"
import type { SkinModelMetadata, SkinModelPayload } from "./skin-model"
import type { SkinModelFit, SkinModelLoadResult } from "./skin-model-renderer"
import { SkinModelRenderer } from "./skin-model-renderer"

/**
 * 皮肤模型观察器（主线程代理）：渲染核心整个跑在 worker 里（GLB 合并、meshopt 解码、
 * 逐顶点分析、着色器编译、贴图上传都不落主线程——之前在主线程解析会把 UI 冻住好几秒）。
 *
 * 这里只留下三样轻量工作：
 * - OrbitControls 输入与相机数学（每帧不到 1µs，位姿镜像给 worker）；
 * - ResizeObserver / 可见性观察；
 * - rAF 心跳：worker 里没有 rAF，可见时每帧发一条 frame 消息驱动渲染节奏。
 *
 * 不支持 worker 渲染的环境（无 OffscreenCanvas）回退到主线程内联驱动，行为一致只是恢复卡顿。
 */

type PoseData = {
    position: [number, number, number]
    quaternion: [number, number, number, number]
    near: number
    far: number
    aspect: number
}

interface SkinViewerTransport {
    resize(width: number, height: number): void
    pose(pose: PoseData): void
    frame(time: number, width: number, height: number): void
    load(payload: SkinModelPayload): Promise<SkinModelLoadResult>
    setColors(ids: number[], hairIds: number[]): void
    dispose(): void
}

type PendingLoad = { resolve: (result: SkinModelLoadResult) => void; reject: (error: Error) => void }

/** worker 驱动：画布转移成 OffscreenCanvas，之后的渲染完全在 worker 线程。 */
class WorkerTransport implements SkinViewerTransport {
    private worker: Worker
    private pending = new Map<number, PendingLoad>()
    private nextId = 0

    constructor(canvas: HTMLCanvasElement, pixelRatio: number) {
        this.worker = new Worker(new URL("./skin-model-renderer.worker.ts", import.meta.url), { type: "module" })
        // worker-message-buffer 在求值第一时间接管消息入口，TLA 期间投递也不会丢，无需 ready 握手。
        this.worker.onmessage = (event: MessageEvent) => {
            const data = event.data as { type: string; id?: number; error?: string } & Partial<SkinModelLoadResult>
            if ((data.type === "loaded" || data.type === "loadError") && data.id !== undefined) {
                const entry = this.pending.get(data.id)
                if (!entry) return
                this.pending.delete(data.id)
                if (data.type === "loaded") entry.resolve({ metadata: data.metadata, fit: data.fit })
                else entry.reject(new Error(data.error ?? "模型解析失败"))
            }
        }
        this.worker.onerror = event => {
            const error = new Error(event.message || "模型渲染 worker 异常")
            for (const entry of this.pending.values()) entry.reject(error)
            this.pending.clear()
        }
        const offscreen = canvas.transferControlToOffscreen()
        this.worker.postMessage({ type: "init", canvas: offscreen, pixelRatio }, [offscreen])
    }

    private post(message: object) {
        this.worker.postMessage(message)
    }

    resize(width: number, height: number) {
        this.post({ type: "resize", width, height })
    }

    pose(pose: PoseData) {
        this.post({ type: "pose", pose })
    }

    frame(time: number, width: number, height: number) {
        this.post({ type: "frame", time, width, height })
    }

    load(payload: SkinModelPayload): Promise<SkinModelLoadResult> {
        const id = ++this.nextId
        return new Promise((resolve, reject) => {
            this.pending.set(id, { resolve, reject })
            // 部件字节在主线程缓存里还要复用（换皮肤回看不重下），不能 transfer，拷贝进 worker。
            this.post({ type: "load", id, payload })
        })
    }

    setColors(ids: number[], hairIds: number[]) {
        this.post({ type: "setColors", ids, hairIds })
    }

    dispose() {
        // terminate 直接回收 GL 上下文与所有未完成的解析，worker 侧不需要善终协议。
        this.worker.terminate()
        const error = new Error("模型渲染器已销毁")
        for (const entry of this.pending.values()) entry.reject(error)
        this.pending.clear()
    }
}

/** 内联回退：不支持 OffscreenCanvas 的老环境，渲染核心直接在主线程跑（恢复旧的卡顿行为）。 */
class InlineTransport implements SkinViewerTransport {
    private core: SkinModelRenderer

    constructor(canvas: HTMLCanvasElement, pixelRatio: number) {
        this.core = new SkinModelRenderer()
        this.core.init(canvas, pixelRatio)
    }

    resize(width: number, height: number) {
        this.core.resize(width, height)
    }

    pose(pose: PoseData) {
        this.core.setPose(pose)
    }

    frame(time: number, _width: number, _height: number) {
        this.core.frame(time)
    }

    load(payload: SkinModelPayload): Promise<SkinModelLoadResult> {
        return this.core.load(payload)
    }

    setColors(ids: number[], hairIds: number[]) {
        this.core.setColors(ids, hairIds)
    }

    dispose() {
        this.core.dispose()
    }
}

export class SkinModelViewer {
    private camera = new PerspectiveCamera(32, 1, 0.01, 10000)
    private controls: OrbitControls
    private canvas: HTMLCanvasElement
    private observer: ResizeObserver
    private transport: SkinViewerTransport
    private fit?: SkinModelFit
    private disposed = false
    private visible = true
    private heartbeat = 0
    /** worker 侧解析进行中：此时心跳不发 frame——消息只会在 worker 排队，
     * 解析结束后几十个过期帧一股脑冲刷，每个都触发一次全量绘制，首帧反而被拖慢。 */
    private loading = 0
    /** 最近一次同步给渲染侧的尺寸：frame 心跳随身带上，漏掉的 resize 一帧内自愈。 */
    private width = 1
    private height = 1

    constructor(host: HTMLElement) {
        const canvas = document.createElement("canvas")
        canvas.style.width = "100%"
        canvas.style.height = "100%"
        canvas.style.display = "block"
        canvas.style.touchAction = "none"
        host.append(canvas)
        this.canvas = canvas
        const pixelRatio = Math.min(window.devicePixelRatio, 2)
        const useWorker =
            typeof Worker !== "undefined" &&
            typeof OffscreenCanvas !== "undefined" &&
            typeof canvas.transferControlToOffscreen === "function"
        this.transport = useWorker ? new WorkerTransport(canvas, pixelRatio) : new InlineTransport(canvas, pixelRatio)
        this.controls = new OrbitControls(this.camera, canvas)
        this.controls.enableDamping = false
        this.controls.addEventListener("change", this.syncPose)
        this.observer = new ResizeObserver(() => this.applySize(host))
        this.observer.observe(host)
        this.applySize(host)
        document.addEventListener("visibilitychange", this.restartHeartbeat)
    }

    private applySize(host: HTMLElement) {
        const width = Math.max(1, host.clientWidth)
        const height = Math.max(1, host.clientHeight)
        this.width = width
        this.height = height
        this.camera.aspect = width / height
        this.camera.updateProjectionMatrix()
        this.transport.resize(width, height)
        this.syncPose()
    }

    /** 相机位姿镜像：OrbitControls 只改主线程这份纯数学相机，整包同步给渲染侧。 */
    private syncPose = () => {
        if (this.disposed) return
        this.transport.pose({
            position: [this.camera.position.x, this.camera.position.y, this.camera.position.z],
            quaternion: [this.camera.quaternion.x, this.camera.quaternion.y, this.camera.quaternion.z, this.camera.quaternion.w],
            near: this.camera.near,
            far: this.camera.far,
            aspect: this.camera.aspect,
        })
    }

    /** rAF 心跳：worker 里没有 rAF，可见时每帧驱动一次渲染节奏；不可见/后台时停摆。
     * 尺寸随帧携带：Teleport 搬家这类场景万一漏了 ResizeObserver，下一帧心跳也会纠正。 */
    private tick = (time: number) => {
        this.heartbeat = 0
        if (this.disposed || !this.visible || document.hidden) return
        if (!this.loading) this.transport.frame(time, this.width, this.height)
        this.heartbeat = requestAnimationFrame(this.tick)
    }

    private restartHeartbeat = () => {
        if (this.heartbeat || this.disposed || !this.visible || document.hidden) return
        this.heartbeat = requestAnimationFrame(this.tick)
    }

    setVisible(visible: boolean) {
        this.visible = visible
        this.restartHeartbeat()
    }

    async load(payload: SkinModelPayload): Promise<SkinModelMetadata | undefined> {
        this.loading++
        try {
            const result = await this.transport.load(payload)
            if (this.disposed) return undefined
            if (result.fit) {
                this.fit = result.fit
                this.resetCamera()
            }
            return result.metadata
        } finally {
            this.loading--
        }
    }

    resetCamera() {
        const fit = this.fit
        if (!fit || this.disposed) return
        // 相机裁剪面 / 缩放范围按外接球半径给（与描边深度反解共用同一对 near/far）。
        this.camera.near = Math.max(fit.radius / 1000, 0.001)
        this.camera.far = fit.radius * 40
        this.camera.updateProjectionMatrix()
        this.controls.minDistance = fit.radius * 0.05
        this.controls.maxDistance = fit.radius * 12
        const tanV = Math.tan((this.camera.fov * Math.PI) / 360)
        const aspect = Math.max(this.camera.aspect, 0.01)
        // 相机可绕 Y 轴转，水平方向用 xz 半径（而不是当前朝向的投影宽），侧视才不会裁掉。
        // 边距按「到最近表面」留 20%：角色本身有厚度，按中心距离算前胸/头发会占掉几个百分点。
        const distance = Math.max(fit.halfHeight / tanV, fit.radiusXZ / (tanV * aspect)) * 1.2
        const center = new Vector3(...fit.center)
        this.controls.target.copy(center)
        this.camera.position.copy(center)
        this.camera.position.z += distance
        this.controls.update()
        this.syncPose()
    }

    setColors(ids: number[], hairIds: number[] = []) {
        if (this.disposed) return
        // 染色 id 来自 Vue 响应式 props：Proxy 不能跨 worker 结构化克隆，这里收敛成纯数组。
        this.transport.setColors(Array.from(ids), Array.from(hairIds ?? []))
    }

    dispose() {
        this.disposed = true
        if (this.heartbeat) cancelAnimationFrame(this.heartbeat)
        this.heartbeat = 0
        document.removeEventListener("visibilitychange", this.restartHeartbeat)
        this.observer.disconnect()
        this.controls.dispose()
        this.transport.dispose()
        this.canvas.remove()
    }
}
