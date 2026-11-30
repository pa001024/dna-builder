import { useLocalStorage } from "@vueuse/core"
import i18next from "i18next"

/**
 * 大数字格式风格：
 * - auto 跟随语言（沿用历史 W/E 与 M/B 写法）
 * - kmb 通用 K/M/B/T/Qa/Qi…（超出 Vg 档回落科学计数法）
 * - wan 组合式中文单位 万/亿/万亿，超出后接亿亿、万亿亿…
 * - myriad 万进单字单位 万/亿/兆/京/垓/秭…
 * - science 科学计数法，如 1.235×10⁸
 * - commas 千分位
 */
export type NumberFormatStyle = "auto" | "kmb" | "wan" | "myriad" | "science" | "commas"

export const NUMBER_FORMAT_STYLES: readonly NumberFormatStyle[] = ["auto", "kmb", "wan", "myriad", "science", "commas"]

/** 设置项下拉的展示文案键（与 `NUMBER_FORMAT_STYLES` 一一对应） */
export const NUMBER_FORMAT_STYLE_LABELS: Record<NumberFormatStyle, string> = {
    auto: "setting.numberFormatAuto",
    kmb: "setting.numberFormatKmb",
    wan: "setting.numberFormatWan",
    myriad: "setting.numberFormatMyriad",
    science: "setting.numberFormatScience",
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

/** 万进单字单位，每级 ×10^4；超出载的数量级并入载（如 10000载）。 */
const MYRIAD_UNITS_CN = ["万", "亿", "兆", "京", "垓", "秭", "穰", "沟", "涧", "正", "载"] as const
const MYRIAD_UNITS_TW = ["萬", "億", "兆", "京", "垓", "秭", "穰", "溝", "澗", "正", "載"] as const

/** 短级差单位（每档 ×1000）：K/M/B/T 之后沿用短级差名称缩写，超出 Vg 回落科学计数法。 */
const KMB_UNITS = [
    "K",
    "M",
    "B",
    "T",
    "Qa",
    "Qi",
    "Sx",
    "Sp",
    "Oc",
    "No",
    "Dc",
    "Ud",
    "Dd",
    "Td",
    "Qad",
    "Qid",
    "Sxd",
    "Spd",
    "Ocd",
    "Nod",
    "Vg",
] as const

/** 繁体中文用正字，其余语言沿用简体写法（数据包与翻译表统一简体口径）。 */
function isTraditionalChinese(): boolean {
    const lang = i18next.language ?? ""
    return lang.startsWith("zh-TW") || lang.startsWith("zh-Hant")
}

/**
 * 选择档位并计算展示尾数：tier=0 对应 base，每档 ×base。
 * 尾数按显示精度四舍五入，进位到 base 时同步升档（避免 1000Vg 之类越档尾数）；封顶档不再升档。
 * @param n 数值（调用方保证 >= base）
 * @param d 尾数小数位数
 * @param base 每档倍率
 * @param maxTier 档位上限，供单位表有限时封顶
 * @returns 档位与展示尾数
 */
function resolveTier(n: number, d: number, base: number, maxTier = Number.POSITIVE_INFINITY): { tier: number; mantissa: number } {
    let tier = 0
    let scale = base
    while (tier < maxTier && n >= scale * base) {
        scale *= base
        tier += 1
    }
    let mantissa = +(n / scale).toFixed(d)
    if (tier < maxTier && mantissa >= base) {
        tier += 1
        scale *= base
        mantissa = +(n / scale).toFixed(d)
    }
    return { tier, mantissa }
}

/** 组合式单位：万、亿、万亿、亿亿、万亿亿…（每 10^4 进一档，偶数档加「万」前缀）。 */
function wanUnitLabel(tier: number): string {
    const [wan, yi] = isTraditionalChinese() ? ["萬", "億"] : ["万", "亿"]
    if (tier === 0) return wan
    if (tier === 1) return yi
    return (tier % 2 === 0 ? wan : "") + yi.repeat(Math.ceil(tier / 2))
}

/** 科学计数法上标数字，逐位替换。 */
const SUPERSCRIPT_DIGITS = ["⁰", "¹", "²", "³", "⁴", "⁵", "⁶", "⁷", "⁸", "⁹"] as const

function toSuperscript(value: number): string {
    return String(value).replace(/\d/g, digit => SUPERSCRIPT_DIGITS[+digit])
}

/** 科学计数法：尾数×10上标；尾数四舍五入后进位则指数递增。 */
function formatScientific(n: number, d: number): string {
    let exponent = Math.floor(Math.log10(n))
    let mantissa = +(n / 10 ** exponent).toFixed(d)
    if (mantissa >= 10) {
        exponent += 1
        mantissa = +(n / 10 ** exponent).toFixed(d)
    }
    return `${mantissa}×10${toSuperscript(exponent)}`
}

/**
 * 按指定风格格式化大数字。
 * @param n 数值
 * @param style 格式风格；auto 时 zh 语言沿用历史 W/E 写法、其余语言沿用历史 M/B 写法（均不带 K 档）
 * @param d 缩放档位的小数位数；未缩放数值至多保留 2 位小数
 */
export function formatBigNumberWithStyle(n: number, style: NumberFormatStyle = "auto", d = 3): string {
    // 非有限值不参与缩放，同时避免档位循环无法收敛
    if (!Number.isFinite(n)) return `${n}`
    if (style === "commas") {
        return n.toLocaleString("en-US", { maximumFractionDigits: Math.min(Math.max(d, 0), 2) })
    }
    if (style === "science") {
        if (n < 1e4) return `${+n.toFixed(2)}`
        return formatScientific(n, d)
    }
    if (style === "myriad") {
        if (n < 1e4) return `${+n.toFixed(2)}`
        const units = isTraditionalChinese() ? MYRIAD_UNITS_TW : MYRIAD_UNITS_CN
        const { tier, mantissa } = resolveTier(n, d, 1e4, units.length - 1)
        return `${mantissa}${units[tier]}`
    }
    if (style === "wan") {
        if (n < 1e4) return `${+n.toFixed(2)}`
        const { tier, mantissa } = resolveTier(n, d, 1e4)
        return `${mantissa}${wanUnitLabel(tier)}`
    }
    if (style === "kmb") {
        if (n >= 1e3) {
            const { tier, mantissa } = resolveTier(n, d, 1e3)
            if (tier >= KMB_UNITS.length) return formatScientific(n, d)
            return `${mantissa}${KMB_UNITS[tier]}`
        }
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
