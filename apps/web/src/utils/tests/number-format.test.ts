import i18next from "i18next"
import { afterEach, describe, expect, it } from "vitest"
import { formatBigNumberWithStyle } from "@/utils/number-format"

function setI18nLanguage(language: string | undefined) {
    Object.defineProperty(i18next, "language", { value: language, configurable: true, writable: true })
}

const originalLanguage = i18next.language

afterEach(() => {
    setI18nLanguage(originalLanguage)
})

describe("formatBigNumberWithStyle", () => {
    describe("commas 千分位", () => {
        it("整千分组，不受语言影响", () => {
            expect(formatBigNumberWithStyle(123456789, "commas")).toBe("123,456,789")
            expect(formatBigNumberWithStyle(1234, "commas")).toBe("1,234")
        })
        it("小数至多保留 2 位，d=0 时为纯整数", () => {
            expect(formatBigNumberWithStyle(1234.567, "commas")).toBe("1,234.57")
            expect(formatBigNumberWithStyle(1234.567, "commas", 0)).toBe("1,235")
        })
    })

    describe("kmb", () => {
        it("K/M/B/T 分档", () => {
            expect(formatBigNumberWithStyle(12_300, "kmb")).toBe("12.3K")
            expect(formatBigNumberWithStyle(1_234_567, "kmb")).toBe("1.235M")
            expect(formatBigNumberWithStyle(123_456_789, "kmb")).toBe("123.457M")
            expect(formatBigNumberWithStyle(1_234_567_890, "kmb")).toBe("1.235B")
            expect(formatBigNumberWithStyle(1_234_567_890_123, "kmb")).toBe("1.235T")
        })
        it("小数值原样输出（至多 2 位小数）", () => {
            expect(formatBigNumberWithStyle(999, "kmb")).toBe("999")
            expect(formatBigNumberWithStyle(12.345, "kmb")).toBe("12.35")
        })
        it("d 控制缩放档小数位数", () => {
            expect(formatBigNumberWithStyle(1_234_567, "kmb", 0)).toBe("1M")
            expect(formatBigNumberWithStyle(1_234_567, "kmb", 6)).toBe("1.234567M")
        })
        it("T 之后按短级差单位继续 Qa/Qi/Sx…", () => {
            expect(formatBigNumberWithStyle(1.5e15, "kmb")).toBe("1.5Qa")
            expect(formatBigNumberWithStyle(2.5e18, "kmb")).toBe("2.5Qi")
            expect(formatBigNumberWithStyle(1e21, "kmb")).toBe("1Sx")
            expect(formatBigNumberWithStyle(1e24, "kmb")).toBe("1Sp")
            expect(formatBigNumberWithStyle(3e27, "kmb")).toBe("3Oc")
            expect(formatBigNumberWithStyle(1e30, "kmb")).toBe("1No")
            expect(formatBigNumberWithStyle(1e33, "kmb")).toBe("1Dc")
            expect(formatBigNumberWithStyle(1.5e63, "kmb")).toBe("1.5Vg")
        })
        it("超出单位表回落科学计数法", () => {
            expect(formatBigNumberWithStyle(1e66, "kmb")).toBe("1×10⁶⁶")
            expect(formatBigNumberWithStyle(1e100, "kmb")).toBe("1×10¹⁰⁰")
        })
    })

    describe("wan 万/亿/万亿", () => {
        it("简体中文用简体单位", () => {
            setI18nLanguage("zh-CN")
            expect(formatBigNumberWithStyle(50_000, "wan")).toBe("5万")
            expect(formatBigNumberWithStyle(123_456_789, "wan")).toBe("1.235亿")
            expect(formatBigNumberWithStyle(1_234_567_890_123, "wan")).toBe("1.235万亿")
        })
        it("繁体中文用繁体单位", () => {
            setI18nLanguage("zh-TW")
            expect(formatBigNumberWithStyle(123_456_789, "wan")).toBe("1.235億")
            expect(formatBigNumberWithStyle(50_000, "wan")).toBe("5萬")
        })
        it("超出万亿后按亿亿、万亿亿逐级组合", () => {
            setI18nLanguage("zh-CN")
            expect(formatBigNumberWithStyle(1e13, "wan")).toBe("10万亿")
            expect(formatBigNumberWithStyle(1e16, "wan")).toBe("1亿亿")
            expect(formatBigNumberWithStyle(1.234567890123e20, "wan")).toBe("1.235万亿亿")
            expect(formatBigNumberWithStyle(5e24, "wan")).toBe("5亿亿亿")
        })
        it("繁体单位同步扩展", () => {
            setI18nLanguage("zh-TW")
            expect(formatBigNumberWithStyle(1e16, "wan")).toBe("1億億")
            expect(formatBigNumberWithStyle(1.234567890123e20, "wan")).toBe("1.235萬億億")
        })
        it("小数值原样输出", () => {
            setI18nLanguage("zh-CN")
            expect(formatBigNumberWithStyle(9999, "wan")).toBe("9999")
        })
    })

    describe("myriad 万进单字单位", () => {
        it("万/亿/兆/京/垓/秭 逐级", () => {
            setI18nLanguage("zh-CN")
            expect(formatBigNumberWithStyle(50_000, "myriad")).toBe("5万")
            expect(formatBigNumberWithStyle(1.23e8, "myriad")).toBe("1.23亿")
            expect(formatBigNumberWithStyle(1.5e12, "myriad")).toBe("1.5兆")
            expect(formatBigNumberWithStyle(1.5e16, "myriad")).toBe("1.5京")
            expect(formatBigNumberWithStyle(1.5e20, "myriad")).toBe("1.5垓")
            expect(formatBigNumberWithStyle(1.5e24, "myriad")).toBe("1.5秭")
        })
        it("繁体中文用正字", () => {
            setI18nLanguage("zh-TW")
            expect(formatBigNumberWithStyle(50_000, "myriad")).toBe("5萬")
            expect(formatBigNumberWithStyle(1.5e8, "myriad")).toBe("1.5億")
            expect(formatBigNumberWithStyle(1.5e32, "myriad")).toBe("1.5溝")
            expect(formatBigNumberWithStyle(1.5e36, "myriad")).toBe("1.5澗")
            expect(formatBigNumberWithStyle(1.5e44, "myriad")).toBe("1.5載")
        })
        it("小于万不缩放，超出载并入最高档", () => {
            setI18nLanguage("zh-CN")
            expect(formatBigNumberWithStyle(9999, "myriad")).toBe("9999")
            expect(formatBigNumberWithStyle(1e48, "myriad")).toBe("10000载")
        })
        it("d 控制缩放档小数位数", () => {
            setI18nLanguage("zh-CN")
            expect(formatBigNumberWithStyle(12_345_678, "myriad", 1)).toBe("1234.6万")
            expect(formatBigNumberWithStyle(12_345_678, "myriad", 6)).toBe("1234.5678万")
        })
    })

    describe("science 科学计数法", () => {
        it("按 10 的幂缩放为 尾数×10上标", () => {
            expect(formatBigNumberWithStyle(123_456_789, "science")).toBe("1.235×10⁸")
            expect(formatBigNumberWithStyle(7_510_000_000, "science")).toBe("7.51×10⁹")
            expect(formatBigNumberWithStyle(1e4, "science")).toBe("1×10⁴")
            expect(formatBigNumberWithStyle(1.234567890123e12, "science")).toBe("1.235×10¹²")
            expect(formatBigNumberWithStyle(1e100, "science")).toBe("1×10¹⁰⁰")
        })
        it("d 控制尾数位数；尾数进位时指数递增", () => {
            expect(formatBigNumberWithStyle(123_456_789, "science", 0)).toBe("1×10⁸")
            expect(formatBigNumberWithStyle(999_999_999, "science", 3)).toBe("1×10⁹")
            expect(formatBigNumberWithStyle(123_456_789, "science", 6)).toBe("1.234568×10⁸")
        })
        it("小于万不缩放，且不受语言影响", () => {
            setI18nLanguage("zh-TW")
            expect(formatBigNumberWithStyle(9999, "science")).toBe("9999")
            expect(formatBigNumberWithStyle(0, "science")).toBe("0")
        })
    })

    describe("auto 跟随语言（沿用历史行为）", () => {
        it("zh：E/W 字母档，W 档固定 3 位小数", () => {
            setI18nLanguage("zh-CN")
            expect(formatBigNumberWithStyle(123_456_789, "auto")).toBe("1.235E")
            expect(formatBigNumberWithStyle(500_000, "auto")).toBe("50W")
            expect(formatBigNumberWithStyle(123_456_789, "auto", 6)).toBe("1.234568E")
            // W 档历史行为：忽略 d，固定 3 位小数
            expect(formatBigNumberWithStyle(500_000, "auto", 0)).toBe("50W")
            // zh 语言 1e4~1e5 区间不做缩放
            expect(formatBigNumberWithStyle(50_000, "auto")).toBe("50000")
        })
        it("非 zh：B/M 字母档，无 K/T 档", () => {
            setI18nLanguage("en")
            expect(formatBigNumberWithStyle(123_456_789, "auto")).toBe("123.457M")
            expect(formatBigNumberWithStyle(1_234_567_890, "auto")).toBe("1.235B")
            expect(formatBigNumberWithStyle(50_000, "auto")).toBe("50000")
        })
    })
})
