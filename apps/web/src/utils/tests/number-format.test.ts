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
        it("小数值原样输出", () => {
            setI18nLanguage("zh-CN")
            expect(formatBigNumberWithStyle(9999, "wan")).toBe("9999")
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
