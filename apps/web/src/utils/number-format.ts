import { useLocalStorage } from "@vueuse/core"
import i18next from "i18next"

/** 大数字格式风格：auto 跟随语言（沿用历史 W/E 与 M/B 写法），kmb 通用 K/M/B/T，wan 万/亿/万亿，commas 千分位。 */
export type NumberFormatStyle = "auto" | "kmb" | "wan" | "commas"

export const NUMBER_FORMAT_STYLES: readonly NumberFormatStyle[] = ["auto", "kmb", "wan", "commas"]

/** 设置项下拉的展示文案键（与 `NUMBER_FORMAT_STYLES` 一一对应） */
export const NUMBER_FORMAT_STYLE_LABELS: Record<NumberFormatStyle, string> = {
    auto: "setting.numberFormatAuto",
    kmb: "setting.numberFormatKmb",
    wan: "setting.numberFormatWan",
    commas: "setting.numberFormatCommas",
}

/** 设置项与共享格式化实例共用的存储键 / 默认值（改这里即同时作用于设置 store 与展示层） */
export const NUMBER_FORMAT_STORAGE_KEY = "setting_number_format"
export const DEFAULT_NUMBER_FORMAT: NumberFormatStyle = "auto"

/**
 * 共享的格式风格响应式引用，与设置 store 的 numberFormat 字段读写同一 localStorage 键。
 * vueuse 的 useStorage 写入时派发同文档 StorageEvent，两个实例互相同步；
 * 这里独立持有一份是刻意解耦：格式化函数被 worker/SSG/测试等无 Pinia 环境广泛引用，
 * 不能依赖 store 及其整条依赖链。无 localStorage 环境（SSR、worker、测试）恒为默认值 auto。
 */
const numberFormatStyleRef =
    typeof window === "undefined"
        ? { value: DEFAULT_NUMBER_FORMAT }
        : useLocalStorage<string>(NUMBER_FORMAT_STORAGE_KEY, DEFAULT_NUMBER_FORMAT)

/**
 * 读取用户设置的大数字格式风格；存储值非法时回落 auto，避免脏数据破坏所有数字展示。
 * 返回值读取 .value，组件渲染/计算属性内调用时会被依赖收集。
 */
export function resolveNumberFormatStyle(): NumberFormatStyle {
    const style = numberFormatStyleRef.value
    return NUMBER_FORMAT_STYLES.includes(style as NumberFormatStyle) ? (style as NumberFormatStyle) : DEFAULT_NUMBER_FORMAT
}

/**
 * 万/亿/万亿单位：繁体中文用正字，其余语言沿用简体写法（数据包与翻译表统一简体口径）。
 */
function wanUnits(): [string, string, string] {
    const lang = i18next.language ?? ""
    return lang.startsWith("zh-TW") || lang.startsWith("zh-Hant") ? ["萬", "億", "萬億"] : ["万", "亿", "万亿"]
}

/**
 * 按指定风格格式化大数字。
 * @param n 数值
 * @param style 格式风格；auto 时 zh 语言沿用历史 W/E 写法、其余语言沿用历史 M/B 写法（均不带 K 档）
 * @param d 缩放档位的小数位数；未缩放数值至多保留 2 位小数
 */
export function formatBigNumberWithStyle(n: number, style: NumberFormatStyle = "auto", d = 3): string {
    if (style === "commas") {
        return n.toLocaleString("en-US", { maximumFractionDigits: Math.min(Math.max(d, 0), 2) })
    }
    if (style === "kmb") {
        if (n >= 1e12) return `${+(n / 1e12).toFixed(d)}T`
        if (n >= 1e9) return `${+(n / 1e9).toFixed(d)}B`
        if (n >= 1e6) return `${+(n / 1e6).toFixed(d)}M`
        if (n >= 1e3) return `${+(n / 1e3).toFixed(d)}K`
    } else if (style === "wan") {
        const [wan, yi, wanyi] = wanUnits()
        if (n >= 1e12) return `${+(n / 1e12).toFixed(d)}${wanyi}`
        if (n >= 1e8) return `${+(n / 1e8).toFixed(d)}${yi}`
        if (n >= 1e4) return `${+(n / 1e4).toFixed(d)}${wan}`
    } else {
        if ((i18next.language ?? "").startsWith("zh")) {
            if (n >= 1e8) return `${+(n / 1e8).toFixed(d)}E`
            if (n >= 1e5) return `${+(n / 1e4).toFixed(3)}W`
        } else {
            if (n >= 1e9) return `${+(n / 1e9).toFixed(d)}B`
            if (n >= 1e6) return `${+(n / 1e6).toFixed(3)}M`
        }
    }
    return `${+n.toFixed(2)}`
}
