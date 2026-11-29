import { onBeforeUnmount, onMounted, type Ref, ref } from "vue"

/** ECharts 用的主题色（已解析为浏览器计算后的颜色串，canvas 可直接使用） */
export interface ChartPalette {
    text: string
    muted: string
    grid: string
    axis: string
    primary: string
    error: string
    success: string
    info: string
    surface: string
    border: string
    onPrimary: string
}

const TOKENS: Record<keyof ChartPalette, string> = {
    text: "var(--color-base-content)",
    muted: "color-mix(in oklab, var(--color-base-content) 55%, transparent)",
    grid: "color-mix(in oklab, var(--color-base-content) 8%, transparent)",
    axis: "color-mix(in oklab, var(--color-base-content) 22%, transparent)",
    primary: "var(--color-primary)",
    error: "var(--color-error)",
    success: "var(--color-success)",
    info: "var(--color-info)",
    surface: "color-mix(in oklab, var(--color-base-100) 94%, transparent)",
    border: "color-mix(in oklab, var(--color-base-content) 15%, transparent)",
    onPrimary: "var(--color-primary-content)",
}

let colorCtx: CanvasRenderingContext2D | null | undefined

/**
 * 把计算后的 CSS 颜色转成 zrender 能解析的 rgb/rgba。
 * 浏览器会把主题色序列化成 oklch / oklab，zrender 解析失败会让 emphasis 提亮把描边算成 undefined（hover 时曲线消失）。
 */
function toRenderableColor(color: string): string {
    if (colorCtx === undefined) {
        colorCtx = document.createElement("canvas").getContext("2d", { willReadFrequently: true })
    }
    if (!colorCtx) {
        return color
    }
    colorCtx.clearRect(0, 0, 1, 1)
    colorCtx.fillStyle = "#000000"
    colorCtx.fillStyle = color
    colorCtx.fillRect(0, 0, 1, 1)
    const [r, g, b, a] = colorCtx.getImageData(0, 0, 1, 1).data
    return a === 255 ? `rgb(${r}, ${g}, ${b})` : `rgba(${r}, ${g}, ${b}, ${Number((a / 255).toFixed(3))})`
}

/**
 * 读取当前主题的图表配色：借一个挂在 body 下的探针元素解析 CSS 变量，跟随 `body[data-theme]`。
 */
export function readChartPalette(): ChartPalette {
    const probe = document.createElement("span")
    probe.style.display = "none"
    document.body.appendChild(probe)
    const palette = {} as ChartPalette
    for (const key of Object.keys(TOKENS) as (keyof ChartPalette)[]) {
        probe.style.color = TOKENS[key]
        palette[key] = toRenderableColor(getComputedStyle(probe).color)
    }
    probe.remove()
    return palette
}

/** 响应式图表配色：主题切换（body / html 属性变化）时自动刷新 */
export function useChartPalette(): Ref<ChartPalette> {
    const palette = ref(readChartPalette())
    let observer: MutationObserver | null = null
    onMounted(() => {
        observer = new MutationObserver(() => {
            palette.value = readChartPalette()
        })
        observer.observe(document.body, { attributes: true, attributeFilter: ["data-theme", "class"] })
        observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class"] })
    })
    onBeforeUnmount(() => observer?.disconnect())
    return palette
}
