import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import {
    buildPakConfig,
    buildUassetIndex,
    collectProjectRootAliases,
    pickUasset,
    resolveClientRoot,
    resolveDevSibling,
    resolveExportRoot,
    resolveLocalUasset,
    stripExtension,
    toPosix,
    walkFiles,
} from "./fmodel"

describe("resolveDevSibling", () => {
    it("不存在的同级路径返回 undefined", () => {
        expect(resolveDevSibling("__不存在的同级__")).toBeUndefined()
    })

    it("存在的同级路径返回且真实存在", () => {
        const found = resolveDevSibling("dna-builder", "package.json")
        if (found) expect(fs.existsSync(found)).toBe(true)
    })
})

describe("toPosix / stripExtension", () => {
    it("相对路径转 posix 并去扩展名", () => {
        expect(toPosix(path.join("EM", "Content", "a.uasset"))).toBe("EM/Content/a.uasset")
        expect(stripExtension("EM/Content/a.uasset")).toBe("EM/Content/a")
        expect(stripExtension("无扩展名")).toBe("无扩展名")
    })
})

describe("walkFiles / buildUassetIndex", () => {
    it("递归建 basename 小写索引，非 EM 前缀跳过", () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "fmodel-test-"))
        const uassetDir = path.join(root, "EM", "Content", "UI")
        fs.mkdirSync(uassetDir, { recursive: true })
        fs.writeFileSync(path.join(uassetDir, "T_Bust_X.uasset"), "x")
        fs.writeFileSync(path.join(root, "other.uasset"), "x")
        expect(walkFiles(root, [".uasset"]).length).toBe(2)
        const index = buildUassetIndex(root)
        expect(index.get("t_bust_x")).toEqual(["EM/Content/UI/T_Bust_X"])
        expect(index.has("other")).toBe(false)
        fs.rmSync(root, { recursive: true })
    })
})

describe("pickUasset", () => {
    it("空列表返回 null", () => {
        expect(pickUasset([])).toBeNull()
    })

    it("层级最浅优先，相同层级字典序优先", () => {
        expect(pickUasset(["EM/Content/B/T", "EM/Content/A/T", "EM/T"])).toBe("EM/T")
        expect(pickUasset(["EM/Content/B/T", "EM/Content/A/T"])).toBe("EM/Content/A/T")
    })

    it("prefer 标记命中者优先于层级与字典序", () => {
        expect(pickUasset(["EM/T", "EM/Content/UI/X/T"], { prefer: ["/ui/"] })).toBe("EM/Content/UI/X/T")
    })

    it("prefer 标记链按顺序优先，组内再比层级", () => {
        const pkgs = ["EM/Content/Dynamic/Atlas/RougeLike/T", "EM/Content/Dynamic/Image/RougeLike/X/T"]
        expect(pickUasset(pkgs, { prefer: ["/dynamic/image/rougelike/", "/dynamic/atlas/rougelike/"] })).toBe(
            "EM/Content/Dynamic/Image/RougeLike/X/T"
        )
    })

    it("prefer 大小写不敏感且未命中者落到最后", () => {
        expect(pickUasset(["EM/Content/a/T", "em/content/UI/T"], { prefer: ["/UI/"] })).toBe("em/content/UI/T")
    })
})

describe("resolveExportRoot", () => {
    it("从树内任意深度反推 EM/ 的父目录", () => {
        const textureDir = path.join("F:", "test", "EM", "Content", "UI", "Texture")
        expect(toPosix(resolveExportRoot(textureDir))).toBe(toPosix(path.join("F:", "test")))
        expect(toPosix(resolveExportRoot(path.join("F:", "test")))).toBe(toPosix(path.join("F:", "test")))
    })
})

describe("resolveLocalUasset", () => {
    it(".uasset/.uexp 齐全才可解码，缺啥报啥", () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), "fmodel-test-"))
        const dir = path.join(root, "EM", "Content", "UI")
        fs.mkdirSync(dir, { recursive: true })
        fs.writeFileSync(path.join(dir, "Pair.uasset"), "x")
        fs.writeFileSync(path.join(dir, "Pair.uexp"), "x")
        fs.writeFileSync(path.join(dir, "Half.uasset"), "x")
        expect(resolveLocalUasset(root, "EM/Content/UI/Pair")).toEqual({ absPath: path.join(root, "EM", "Content", "UI", "Pair.uasset") })
        expect(resolveLocalUasset(root, "EM/Content/UI/Half")).toEqual({ reason: "uexp" })
        expect(resolveLocalUasset(root, "EM/Content/UI/None")).toEqual({ reason: "uasset" })
        fs.rmSync(root, { recursive: true })
    })
})

describe("collectProjectRootAliases", () => {
    it("至少包含仓库根本身", () => {
        expect(collectProjectRootAliases(process.cwd())).toContainEqual(process.cwd())
    })
})

describe("buildPakConfig", () => {
    it("基地配置缺失时报出去向", () => {
        expect(() => buildPakConfig("__不存在的客户端__", "__不存在的基地配置__", ".tmp/fmodel-test-config.json")).toThrow(/基地配置不存在/)
    })

    it("客户端根缺失时报 pak 目录不存在（借 package.json 充当合法基地配置）", () => {
        expect(() => buildPakConfig("__不存在的客户端__", "package.json", ".tmp/fmodel-test-config.json")).toThrow(/pak 目录不存在/)
    })
})

describe("resolveClientRoot", () => {
    const ENV_KEYS = ["AUDIO_IMPORT_CLIENT", "BUST_IMPORT_CLIENT", "BUST_IMPORT_CLIENT_ROOT"] as const

    function withCleanEnv(run: () => void): void {
        const backup = new Map(ENV_KEYS.map(key => [key, process.env[key]]))
        for (const key of ENV_KEYS) delete process.env[key]
        try {
            run()
        } finally {
            for (const [key, value] of backup) {
                if (value === undefined) delete process.env[key]
                else process.env[key] = value
            }
        }
    }

    it("--client 参数最优先", () => {
        withCleanEnv(() => {
            process.env.BUST_IMPORT_CLIENT = "D:/env-client"
            expect(resolveClientRoot(["x", "--client", "D:/cli-client"])).toBe("D:/cli-client")
        })
    })

    it("工具自有变量优先于共用变量；共用链按 BUST_IMPORT_CLIENT > BUST_IMPORT_CLIENT_ROOT", () => {
        withCleanEnv(() => {
            process.env.AUDIO_IMPORT_CLIENT = "D:/audio"
            process.env.BUST_IMPORT_CLIENT = "D:/shared"
            process.env.BUST_IMPORT_CLIENT_ROOT = "D:/legacy"
            expect(resolveClientRoot([], "AUDIO_IMPORT_CLIENT")).toBe("D:/audio")
            expect(resolveClientRoot([])).toBe("D:/shared")
            delete process.env.BUST_IMPORT_CLIENT
            expect(resolveClientRoot([])).toBe("D:/legacy")
        })
    })

    it("都没有时返回空字符串（由调用方决定报错或回退）", () => {
        withCleanEnv(() => {
            expect(resolveClientRoot([])).toBe("")
            expect(resolveClientRoot(["x", "--client"])).toBe("")
        })
    })
})
