import { describe, expect, it } from "vitest"
import { cdnBustKey, computeMissingBusts, parsePositional } from "./bust-import"

describe("parsePositional", () => {
    it("跳过 flag 及其值，只收立绘名", () => {
        expect(parsePositional(["T_Bust_Kajia", "--client", "D:\\Games\\DNA Game", "T_Bust_Kajia01.webp"])).toEqual([
            "T_Bust_Kajia",
            "T_Bust_Kajia01",
        ])
    })
})

describe("computeMissingBusts", () => {
    it("数据有、盘上无才算缺失", () => {
        const disk = new Set(["T_Bust_Saiqi.webp"])
        expect(computeMissingBusts(["T_Bust_Kajia", "T_Bust_Saiqi"], disk)).toEqual(["T_Bust_Kajia"])
    })

    it("落盘判定大小写不敏感：数据写法与落盘基名大小写不同不算缺失（SpLise/SPLise）", () => {
        const disk = new Set(["T_Bust_SPLise.webp"])
        expect(computeMissingBusts(["T_Bust_SpLise", "T_Bust_Kajia"], disk)).toEqual(["T_Bust_Kajia"])
    })

    it("去重保序", () => {
        expect(computeMissingBusts(["T_Bust_A", "T_Bust_A", "T_Bust_B"], new Set())).toEqual(["T_Bust_A", "T_Bust_B"])
    })
})

describe("cdnBustKey", () => {
    it("Windows 反斜杠路径只取基名", () => {
        expect(cdnBustKey("E:\\dev\\dna-builder\\.tmp\\bust-full\\T_Bust_Kajia.webp")).toBe("img/res/T_Bust_Kajia.webp")
    })

    it("posix 路径正常", () => {
        expect(cdnBustKey("/tmp/bust-full/T_Bust_Kajia01.webp")).toBe("img/res/T_Bust_Kajia01.webp")
    })
})
