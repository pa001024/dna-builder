import { readFileSync } from "node:fs"
import { describe, expect, it } from "vitest"
import {
    applyTranslationAliases,
    buildMobLevelUp,
    collectTitlePairs,
    collectTranslationPairs,
    correctUpstreamIconNames,
    parseVersion,
    resolveSkinBust,
    TRANSLATION_ALIASES,
} from "./import-i18n-data"

const TEXT_MAP = JSON.parse(readFileSync("E:/dev/DuetNightAbyssData2/out/TextMap_I18n.json", "utf8")) as Record<
    string,
    Record<string, string>
>

describe("translations 对照表：全新生成 + 静态声明", () => {
    it("数组一律按下标配对（上游各语言同顺序渲染）", () => {
        const table = new Map<string, string>()
        collectTranslationPairs(
            [
                { id: 2052, 名称: "密函：雀舞云屏" },
                { id: 2053, 名称: "密函：风云决" },
            ],
            [
                { id: 2052, 名称: "密函：雀舞雲屏" },
                { id: 2053, 名称: "密函：風雲決" },
            ],
            table
        )
        expect(table.get("密函：雀舞云屏")).toBe("密函：雀舞雲屏")
        expect(table.get("密函：风云决")).toBe("密函：風雲決")
    })

    it("同 id 多行按下标配对（华彩殿堂·闪烁不取·9）", () => {
        const table = new Map<string, string>()
        collectTranslationPairs(
            [
                { id: 10041, t: "HeadFrame", n: "华彩殿堂·闪烁" },
                { id: 10041, t: "TitleFrame", n: "华彩殿堂·9" },
            ],
            [
                { id: 10041, t: "HeadFrame", n: "華彩殿堂·閃爍" },
                { id: 10041, t: "TitleFrame", n: "華彩殿堂·9" },
            ],
            table
        )
        expect(table.get("华彩殿堂·闪烁")).toBe("華彩殿堂·閃爍")
        expect(table.get("华彩殿堂·9")).toBe("華彩殿堂·9")
    })

    it("无 id 的数组按下标配对", () => {
        const table = new Map<string, string>()
        collectTranslationPairs([{ n: "铜币" }], [{ n: "銅幣" }], table)
        expect(table.get("铜币")).toBe("銅幣")
    })

    it("称号后缀只补缺不覆盖（丽蓓卡取角色名 Rebecca）", () => {
        const table = new Map<string, string>([["丽蓓卡", "Rebecca"]])
        collectTitlePairs(
            [
                { id: 20076, name: "丽蓓卡", suf: true, src: "成就「休憩一刻·丽蓓卡」" },
                { id: 10001, name: "富裕的", suf: false, src: "成就「喜悦的鸣响Ⅲ」" },
            ],
            [
                { id: 20076, name: " Rebecca", suf: true, src: "Achievements: A Little Get-Together: Rebecca" },
                { id: 10001, name: "Affluent", suf: false, src: "Achievements: Joyful Chime Ⅲ" },
            ],
            table
        )
        expect(table.get("丽蓓卡")).toBe("Rebecca")
        expect(table.get("富裕的")).toBe("Affluent")
        expect(table.get("成就「休憩一刻·丽蓓卡」")).toBe("Achievements: A Little Get-Together: Rebecca")
    })

    it("称号后缀缺键时补入（去前导空格）", () => {
        const table = new Map<string, string>()
        collectTitlePairs([{ id: 1, name: "队长", suf: true }], [{ id: 1, name: " Captain", suf: true }], table)
        expect(table.get("队长")).toBe("Captain")
    })

    it("位置配对只产出当期中文，旧名自然消失", () => {
        const table = new Map<string, string>()
        collectTranslationPairs(
            [{ name: "雀舞云屏的枪管" }, { name: "雀舞云屏" }],
            [{ name: "雀舞雲屏的槍管" }, { name: "雀舞雲屏" }],
            table
        )
        expect(table.get("雀舞云屏的枪管")).toBe("雀舞雲屏的槍管")
        expect(table.has("雀舞银屏的枪管")).toBe(false)
    })

    it("术语字典按索引配对键与值（交响→交響，解释同步跟上）", () => {
        const table = new Map<string, string>()
        collectTranslationPairs({ 术语解释: { 交响: "消耗1层[交响]造成伤害" } }, { 术语解释: { 交響: "消耗1層[交響]造成傷害" } }, table)
        expect(table.get("交响")).toBe("交響")
        expect(table.get("消耗1层[交响]造成伤害")).toBe("消耗1層[交響]造成傷害")
    })

    it("别名按中文正典查 TextMap（暴击→暴击率→CRIT Chance）", () => {
        const table = new Map<string, string>()
        applyTranslationAliases(table, "en", TEXT_MAP)
        expect(table.get("暴击")).toBe("CRIT Chance")
        expect(table.get("不死鸟")).toBeDefined()
    })

    it("正典查不到则跳过，不写悬空条目", () => {
        const table = new Map<string, string>()
        applyTranslationAliases(table, "tc", {})
        expect(table.size).toBe(0)
    })

    it("别名覆盖位置配对的错位结果（不死鸟不取模块语境译法，取正典官方译法）", () => {
        const table = new Map<string, string>([["不死鸟", "不死鳥"]])
        applyTranslationAliases(table, "tc", TEXT_MAP)
        expect(table.get("不死鸟")).toBe("不死鳥之")
    })

    it("别名正典全部至少一门语言可解析（B类 only，自创公式键不许进）", () => {
        const locales = ["ContentTC", "ContentEN", "ContentJP", "ContentKR", "ContentFR"]
        const index = new Map<string, Record<string, string>>()
        for (const row of Object.values(TEXT_MAP)) {
            const c = (row as Record<string, string>)?.TextMapContent
            if (typeof c === "string" && c && !index.has(c)) index.set(c, row as Record<string, string>)
        }
        const dead: string[] = []
        for (const [key, canonical] of Object.entries(TRANSLATION_ALIASES)) {
            const ok = locales.some(f => {
                const t = index.get(canonical)?.[f]?.replace("{空格}", " ").trim()
                return !!t && t !== key
            })
            if (!ok) dead.push(`${key}=>${canonical}`)
        }
        expect(dead).toEqual([])
    })
})

describe("-v 历史版本参数", () => {
    it("-v / --version / --version= / -v 紧凑四种形态", () => {
        expect(parseVersion(["bun", "import-i18n-data.ts", "-v", "1.1"])).toBe("1.1")
        expect(parseVersion(["bun", "import-i18n-data.ts", "--version", "1.6"])).toBe("1.6")
        expect(parseVersion(["bun", "import-i18n-data.ts", "--version=v1.2"])).toBe("v1.2")
        expect(parseVersion(["bun", "import-i18n-data.ts", "-v1.6.4.1"])).toBe("1.6.4.1")
    })

    it("未携带返回 undefined（走最新数据，行为不变）", () => {
        expect(parseVersion(["bun", "import-i18n-data.ts"])).toBeUndefined()
        expect(parseVersion(["bun", "import-i18n-data.ts", "-f", "Weapon"])).toBeUndefined()
    })

    it("-v 与 -f 顺序无关，各扫各的 token", () => {
        expect(parseVersion(["bun", "x", "-v", "1.1", "-f", "Weapon"])).toBe("1.1")
        expect(parseVersion(["bun", "x", "-f", "Weapon", "-v", "1.1"])).toBe("1.1")
    })

    it("-v 缺值或值像 flag 时抛错", () => {
        expect(() => parseVersion(["bun", "x", "-v"])).toThrow("-v 需要一个版本号")
        expect(() => parseVersion(["bun", "x", "-v", "-f"])).toThrow("-v 需要一个版本号")
        expect(() => parseVersion(["bun", "x", "--version="])).toThrow("-v 需要一个版本号")
    })
})

describe("resolveSkinBust：按上游资产存在性保留 bust 并纠正大小写", () => {
    it("资产存在时保留；无 bust 字段的行原样返回", () => {
        const known = new Map([["t_bust_kajia", "T_Bust_Kajia"]])
        expect(resolveSkinBust({ id: 1, icon: "T_Head_X", bust: "T_Bust_Kajia" }, known)).toEqual({
            id: 1,
            icon: "T_Head_X",
            bust: "T_Bust_Kajia",
        })
        const bare = { id: 2, icon: "T_Head_Y" }
        expect(resolveSkinBust(bare, known)).toBe(bare)
    })

    it("大小写按资产真实基名纠正（上游行 SpLise → 资产 SPLise）", () => {
        const known = new Map([["t_bust_splise", "T_Bust_SPLise"]])
        expect(resolveSkinBust({ id: 4103, icon: "T_Head_X", bust: "T_Bust_SpLise" }, known)).toEqual({
            id: 4103,
            icon: "T_Head_X",
            bust: "T_Bust_SPLise",
        })
    })

    it("资产源里不存在时丢 bust 字段（妮弗尔夫人 / 主角基础皮肤）", () => {
        const known = new Map([["t_bust_kajia", "T_Bust_Kajia"]])
        expect(resolveSkinBust({ id: 1, icon: "T_Head_X", bust: "T_Bust_Nanzhu" }, known)).toEqual({
            id: 1,
            icon: "T_Head_X",
        })
    })
})

describe("correctUpstreamIconNames：上游错误资源名勘误", () => {
    it("嵌套结构里的 icon 字段按勘误表改写（子技能 Songlu01_02 → Songlu01_2）", () => {
        const rows = [{ 技能: [{ 子技能: [{ id: 510111, icon: "Songlu01_02" }], icon: "Songlu01" }] }]
        correctUpstreamIconNames(rows)
        expect(rows[0].技能[0].子技能?.[0].icon).toBe("Songlu01_2")
        expect(rows[0].技能[0].icon).toBe("Songlu01")
    })

    it("机傀头像场景贴图名改 UI 图标名（T_Jingjie → T_Head_JT_Jingjie）", () => {
        const rows = [
            { id: 6100115, icon: "T_Jingjie" },
            { id: 6100124, icon: "T_Tiequan" },
        ]
        correctUpstreamIconNames(rows)
        expect(rows[0].icon).toBe("T_Head_JT_Jingjie")
        expect(rows[1].icon).toBe("T_Head_JT_Tiequan")
    })

    it("非 icon 键的同名值不动；未知值不动", () => {
        const rows = [{ texture: "T_Jingjie", icon: "T_Other", nested: { path: "T_Tiequan" } }]
        correctUpstreamIconNames(rows)
        expect(rows[0].texture).toBe("T_Jingjie")
        expect(rows[0].icon).toBe("T_Other")
        expect(rows[0].nested.path).toBe("T_Tiequan")
    })
})

describe("buildMobLevelUp：上游 LevelUp.lua → 怪物等级曲线", () => {
    const row = (level: number, atk = level, hp = level * 10) => ({
        Level: level,
        ATKMon: atk,
        MaxHpMon: hp,
        MaxESMon: hp,
        RougeMaxHpMon: level,
        RougeMaxESMon: level,
    })

    it("按下标取五列并校验等级连续", () => {
        expect(buildMobLevelUp([row(1, 0.1, 0.4), row(2, 0.2, 0.5)])).toEqual([
            { atk: 0.1, hp: 0.4, es: 0.4, rhp: 1, res: 1 },
            { atk: 0.2, hp: 0.5, es: 0.5, rhp: 2, res: 2 },
        ])
    })

    it("对象形状按等级键排序", () => {
        expect(buildMobLevelUp({ 2: row(2), 1: row(1) })).toEqual([
            { atk: 1, hp: 10, es: 10, rhp: 1, res: 1 },
            { atk: 2, hp: 20, es: 20, rhp: 2, res: 2 },
        ])
    })

    it("空表 / 缺字段 / 等级错位时抛错", () => {
        expect(() => buildMobLevelUp([])).toThrow("为空或形状异常")
        expect(() => buildMobLevelUp([{}])).toThrow("缺少数值字段 ATKMon")
        expect(() => buildMobLevelUp([row(1), row(3)])).toThrow("等级不连续")
    })
})
