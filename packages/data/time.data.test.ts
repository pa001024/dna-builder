import { describe, expect, it } from "vitest"
import { getVersionByTime } from "./time.data"

describe("getVersionByTime", () => {
    it("应该在 1.5 深渊开启时切换版本", () => {
        expect(getVersionByTime(1785203999)).toBe("1.4")
        expect(getVersionByTime(1785204000)).toBe("1.5")
    })

    it("应该在 1.8 首批活动开始时切换版本", () => {
        expect(getVersionByTime(1794276000)).toBe("1.7")
        expect(getVersionByTime(1796003999)).toBe("1.7")
        expect(getVersionByTime(1796004000)).toBe("1.8")
        expect(getVersionByTime(1796029200)).toBe("1.8")
        expect(getVersionByTime(1797904800)).toBe("1.8")
    })
})
