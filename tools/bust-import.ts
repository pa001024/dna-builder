#!/usr/bin/env bun

import fs from "node:fs"
import path from "node:path"
import { fileURLToPath, pathToFileURL } from "node:url"
import {
    buildPakConfig,
    buildUassetIndex,
    getArgValue,
    pickUasset,
    requireFmodelCli,
    resolveClientRoot,
    resolveExportRoot,
    resolveFmodelConfig,
    resolveLocalUasset,
    runCliOneShot,
    runOneShotPool,
    searchGamePaths,
    stripExtension,
} from "./fmodel"

/**
 * 完整立绘导入（独立于 webp-import）。
 *
 * webp-import 只处理数据已枚举的小图（含 bust 缩略图存量修复），新立绘走这里：
 * 数据 skinData 的 bust → 客户端解出全尺寸 PNG → 两份产物：
 *   1. 全尺寸无损 webp（默认落 `.tmp/bust-full/`，`--upload` 时同步传 CDN `img/res/` 双端）；
 *   2. 128×128 有损 q90 缩略图（`public/imgs/bust/`，与 webp-import 的 bust 规则一致）。
 * 名单从已导入数据（packages/data/d/accessory.data.ts 的 skinData）取而不是上游 Skin.json：
 * importdata 已按上游资产存在性过滤过 bust 字段，上游行里的幻影引用
 * （T_Bust_Nanzhu / WeitaF 等 pak 里根本不存在）不会进数据，也不会在这里被当成缺口。
 * 因此本工具须在 importdata 之后跑（dob-update skill 的第 1 → 2 步）。
 * 落盘文件名按资产真实基名（pak/uasset 包路径 basename，与数据 bust 字段同口径），
 * 对象存储区分大小写，两边始终拼同一个文件名。缺口 diff 与跳过判断大小写不敏感。
 *
 * 来源优先级：`--source` 本地 .uasset 树（export-tex-file，不读 pak）优先；
 * 缺失时用新客户端 pak 直读（export-tex + search 需一次 pak 索引约十几秒，
 * export-tex 按 webp-import 的教训走独立进程隔离）。
 * pak 配置由 fmodel-mcp 的 config.json 取 AES key / mappings（项目内自带，无需授权），
 * PaksDir 指向 `--client` 新客户端后写临时配置经 FMODEL_MCP_CONFIG 传入子进程。
 * fmodel / pak / uasset 底层能力见 `tools/fmodel.ts`，本文件只留立绘业务逻辑。
 *
 * 用法:
 *   bun tools/bust-import.ts                                # 自动 diff：数据 bust − 已落盘缩略图
 *   bun tools/bust-import.ts T_Bust_Kajia T_Bust_Kajia01    # 只导指定立绘
 *   bun tools/bust-import.ts --dry-run                     # 只列缺口与来源，不解码不落盘
 *   bun tools/bust-import.ts --force                       # 覆盖已存在的缩略图/大图
 *   bun tools/bust-import.ts --source <dir>                # uasset 树（.../EM/Content/UI/Texture）
 *   bun tools/bust-import.ts --client <客户端根>  # pak 直读时的客户端根（含 EM/Content/Paks 的那层，如 .../DNA Game）；
 *                                                 # 缺省取 .env 的 BUST_IMPORT_CLIENT（bun 自动加载，解析口径见 fmodel.ts）
 *   bun tools/bust-import.ts --upload                       # 大图传 CDN（需用户授权）
 *   bun tools/bust-import.ts --jobs 2                       # export-tex 并发数（默认 2）
 *
 * 环境变量同样生效: BUST_IMPORT_SOURCE / BUST_IMPORT_CLIENT / FMODEL_CLI / FMODEL_MCP_CONFIG
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const WEB_DIR = path.join(REPO_ROOT, "apps", "web")
const BUST_THUMB_DIR = path.join(WEB_DIR, "public", "imgs", "bust")
const FULL_OUT_DIR = path.join(REPO_ROOT, ".tmp", "bust-full")
const TMP_DIR = path.join(REPO_ROOT, ".tmp", "bust-import")

const rawArgv: string[] = typeof Bun === "undefined" ? process.argv : Bun.argv
const args = rawArgv.slice(2)
const DRY_RUN = args.includes("--dry-run")
const FORCE = args.includes("--force")
const SHOULD_UPLOAD = args.includes("--upload")
const JOBS = Math.max(1, Number(getArgValue(args, "--jobs") ?? process.env.BUST_IMPORT_JOBS ?? "2") || 2)
const BASE_FMODEL_CONFIG = resolveFmodelConfig(getArgValue(args, "--config"))
/** bust 缩略图边长与质量（与 webp-import 的 bust 规则一致） */
const THUMB_SIZE = 128
const THUMB_QUALITY = 90

/** 带值的 flag：其后一个 token 是值，不是立绘名 */
const VALUE_FLAGS = new Set(["--source", "--client", "--config", "--jobs", "--upstream"])

/**
 * 取位置参数（立绘名）：跳过 flag 及其值。
 * @param argv 参数列表
 * @returns 去重保序的立绘基名列表
 */
export function parsePositional(argv: string[]): string[] {
    const names: string[] = []
    const seen = new Set<string>()
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        if (VALUE_FLAGS.has(arg)) {
            i++
            continue
        }
        if (arg.startsWith("-") || arg.includes(":") || arg.includes("/") || arg.includes("\\")) continue
        const name = arg.replace(/\.webp$/i, "")
        if (!seen.has(name)) {
            seen.add(name)
            names.push(name)
        }
    }
    return names
}

/**
 * 算出缺失的立绘名单：数据 bust − 已落盘缩略图。
 * 落盘判定大小写不敏感：数据写法与资产真实基名可能不同（历史遗留），
 * 盘上文件按资产真实基名落盘，这里若按精确匹配会把已有立绘误判为缺失。
 * @param bustNames 数据 skinData 的 bust 基名列表
 * @param diskFiles public/imgs/bust 下精确文件名集合（含 .webp 后缀）
 * @returns 缺失的 bust 基名（去重保序）
 */
export function computeMissingBusts(bustNames: string[], diskFiles: Set<string>): string[] {
    const missing: string[] = []
    const seen = new Set<string>()
    const diskLower = new Set([...diskFiles].map(name => name.toLowerCase()))
    for (const name of bustNames) {
        if (!name || seen.has(name)) continue
        seen.add(name)
        if (!diskLower.has(`${name}.webp`.toLowerCase())) missing.push(name)
    }
    return missing
}

/**
 * 在 pak 里按基名搜立绘包路径（一次 search 全量 bust，只付一次索引开销；UI 目录优先）。
 * @param names bust 基名列表
 * @param configPath 临时 pak 配置路径
 * @returns 基名小写 → 游戏内包路径
 */
export async function searchBustPackages(names: string[], configPath: string): Promise<Map<string, string>> {
    const found = new Map<string, string>()
    if (!names.length) return found
    const matches = await searchGamePaths("**T_Bust_**", configPath)
    const wanted = new Set(names.map(name => name.toLowerCase()))
    const grouped = new Map<string, string[]>()
    for (const match of matches) {
        const base = path.posix.basename(stripExtension(match)).toLowerCase()
        if (!wanted.has(base)) continue
        grouped.set(base, [...(grouped.get(base) ?? []), stripExtension(match)])
    }
    for (const [base, pkgs] of grouped) {
        const picked = pickUasset(pkgs, { prefer: ["/ui/"] })
        if (picked) found.set(base, picked)
    }
    return found
}

/**
 * 转码并落盘：全尺寸无损大图 + 128×128 有损 q90 缩略图（规则与 webp-import 的 bust 一致）。
 * @param sourcePng 解出的全尺寸源 PNG
 * @param bustName bust 基名
 * @returns 大图与缩略图的落盘路径
 */
export async function convertBust(sourcePng: string, bustName: string): Promise<{ fullPath: string; thumbPath: string }> {
    const fullPath = path.join(FULL_OUT_DIR, `${bustName}.webp`)
    const thumbPath = path.join(BUST_THUMB_DIR, `${bustName}.webp`)
    fs.mkdirSync(path.dirname(fullPath), { recursive: true })
    fs.mkdirSync(path.dirname(thumbPath), { recursive: true })
    const image = new Bun.Image(sourcePng)
    const meta = await image.metadata()
    const full = image.webp({ lossless: true })
    await full.write(fullPath)
    const thumb =
        meta.width <= THUMB_SIZE && meta.height <= THUMB_SIZE
            ? new Bun.Image(sourcePng).webp({ quality: THUMB_QUALITY, lossless: false })
            : new Bun.Image(sourcePng).resize(THUMB_SIZE, THUMB_SIZE).webp({ quality: THUMB_QUALITY, lossless: false })
    await thumb.write(thumbPath)
    return { fullPath, thumbPath }
}

/**
 * 由本地大图路径拼 CDN key：先把 Windows 反斜杠转正斜杠再取 basename，
 * 否则整条本地路径会被当成 key 传上去。
 * @param fullPath 本地大图绝对路径
 * @returns `img/res/<基名>.webp`
 */
export function cdnBustKey(fullPath: string): string {
    return `img/res/${path.posix.basename(fullPath.replaceAll("\\", "/"))}`
}

/**
 * 读已导入数据的 skinData bust 名单（去重保序）。
 * 与 webp-import 同源：数据已被 importdata 按上游资产存在性过滤，
 * 上游幻影引用（pak 里不存在的 T_Bust_Nanzhu 等）不会产生缺口任务。
 */
async function readDataBustNames(): Promise<string[]> {
    const dataPath = path.join(REPO_ROOT, "packages", "data", "d", "accessory.data.ts")
    const { skinData } = (await import(pathToFileURL(dataPath).href)) as { skinData: { bust?: string }[] }
    return [...new Set(skinData.map(row => row.bust).filter((bust): bust is string => Boolean(bust)))]
}

async function main(): Promise<void> {
    requireFmodelCli()
    /** 已落盘缩略图的精确文件名（含 .webp）——缺口 diff 与跳过判断共用，只读一次目录 */
    const diskFiles = new Set(
        fs.existsSync(BUST_THUMB_DIR) ? fs.readdirSync(BUST_THUMB_DIR).filter(name => name.toLowerCase().endsWith(".webp")) : []
    )
    const names = parsePositional(args)
    if (!names.length) {
        const bustNames = await readDataBustNames()
        names.push(...computeMissingBusts(bustNames, diskFiles))
    }
    if (!names.length) {
        console.log("没有缺失的立绘（数据 bust 已全部落盘）。")
        return
    }
    console.log(`待处理立绘 ${names.length} 个: ${names.join(", ")}`)

    const sourceOpt = getArgValue(args, "--source") ?? process.env.BUST_IMPORT_SOURCE
    // 导出根（EM/ 的父目录）由 --source 反推：索引扫描与解码拼接必须用同一层，否则索引恒空
    const exportRoot = sourceOpt ? resolveExportRoot(path.resolve(sourceOpt)) : ""
    const uassetIndex = exportRoot ? buildUassetIndex(exportRoot) : new Map<string, string[]>()

    // 一次求值导出三种名单：待解码（queue）、已有缩略图跳过（skipped）、本地无源需 pak（needPak）。
    // 落盘判定大小写不敏感：盘上文件按资产真实基名（可能与上游行写法不同，如 SpLise/SPLise）。
    const diskThumbs = new Set([...diskFiles].map(file => file.toLowerCase()))
    const queue: string[] = []
    const skipped: string[] = []
    const needPak: string[] = []
    for (const name of names) {
        if (!FORCE && diskThumbs.has(`${name}.webp`.toLowerCase())) {
            skipped.push(name)
            continue
        }
        queue.push(name)
        if (!(uassetIndex.get(name.toLowerCase())?.length ?? 0)) needPak.push(name)
    }

    let pakPaths = new Map<string, string>()
    let pakConfigPath = ""
    if (needPak.length) {
        const clientRoot = resolveClientRoot(args)
        if (!clientRoot) {
            throw new Error(
                `以下立绘在 --source 树里没有 .uasset，请传 --client <新客户端根> 走 pak 直读（或把 BUST_IMPORT_CLIENT 写进 .env，AES key 项目内自带）: ${needPak.join(", ")}`
            )
        }
        if (!BASE_FMODEL_CONFIG) {
            throw new Error("找不到 fmodel-mcp 基地配置（用 --config 指定或设 FMODEL_MCP_CONFIG）")
        }
        pakConfigPath = buildPakConfig(path.resolve(clientRoot), BASE_FMODEL_CONFIG, path.join(TMP_DIR, "config.json"))
        if (DRY_RUN) {
            console.log(`[dry-run] 将用临时 pak 配置 ${pakConfigPath} 搜: ${needPak.join(", ")}`)
        } else {
            pakPaths = await searchBustPackages(needPak, pakConfigPath)
            const lost = needPak.filter(name => !pakPaths.has(name.toLowerCase()))
            if (lost.length) console.warn(`[warn] pak 里没搜到: ${lost.join(", ")}（用 FModel GUI 从客户端导出后重跑）`)
        }
    }

    // 每个立绘的解码来源（本地 .uasset 优先，否则 pak）与资产真实基名：
    // 落盘文件名 / CDN key 按真实基名（大小写正典），与 importdata 的 resolveUpstreamBusts 纠正口径一致，
    // 上游行写法不一致时（T_Bust_SpLise）两边仍会合到同一个文件名（T_Bust_SPLise）。
    // dry-run 不搜 pak，pak 来源此时为空，只影响输出展示。
    const sourceOf = new Map<string, { pkg: string; local: boolean }>()
    const canonicalOf = new Map<string, string>()
    for (const name of names) {
        const local = pickUasset(uassetIndex.get(name.toLowerCase()) ?? [], { prefer: ["/ui/"] })
        const pkg = local ?? pakPaths.get(name.toLowerCase())
        if (pkg) sourceOf.set(name, { pkg, local: Boolean(local) })
        canonicalOf.set(name, pkg ? path.posix.basename(pkg) : name)
    }

    if (DRY_RUN) {
        for (const name of names) {
            const src = sourceOf.get(name)
            const source = src ? `${src.local ? "本地 .uasset" : "pak"} ${src.pkg}` : `pak (未搜)`
            const canonical = canonicalOf.get(name)
            console.log(`[dry-run] ${name}${canonical && canonical !== name ? `（落盘名 ${canonical}）` : ""}: ${source}`)
        }
        console.log("[dry-run] 仅列出缺口与来源，未解码。可加 --upload 预览 CDN key（不执行）。注意 --upload 传 CDN 需用户授权。")
        return
    }

    for (const name of skipped) console.log(`跳过解码（缩略图已存在）: ${name}`)
    const { results: decoded, errors } = await runOneShotPool(
        queue,
        async name => {
            const src = sourceOf.get(name)
            if (!src) throw new Error("本地 .uasset 与 pak 均无来源")
            let pngPath = ""
            if (src.local) {
                const local = resolveLocalUasset(exportRoot, src.pkg)
                if ("reason" in local) throw new Error(`本地 ${src.pkg} 缺 .${local.reason}，无法解码（.uasset 与 .uexp 必须成对）`)
                const parsed = await runCliOneShot(["export-tex-file", local.absPath])
                pngPath = String(parsed.outputPath)
            } else {
                const parsed = await runCliOneShot(["export-tex", src.pkg], { extraEnv: { FMODEL_MCP_CONFIG: pakConfigPath } })
                pngPath = String(parsed.outputPath)
            }
            const canonical = canonicalOf.get(name) ?? name
            const { fullPath, thumbPath } = await convertBust(pngPath, canonical)
            console.log(`完成: ${name}${canonical !== name ? `（落盘名 ${canonical}）` : ""}（缩略图 ${thumbPath}，大图 ${fullPath}）`)
            return { name, fullPath }
        },
        undefined,
        JOBS
    )
    const failures = errors.map(({ item, error }) => `${item}: ${error}`)
    for (const { item, error } of errors) console.error(`失败: ${item}`, error)

    if (SHOULD_UPLOAD) {
        const uploadPaths = decoded.map(({ fullPath }) => fullPath)
        const decodedNames = new Set(decoded.map(({ name }) => name))
        for (const name of names) {
            if (decodedNames.has(name)) continue
            const canonical = canonicalOf.get(name) ?? name
            const existing = path.join(FULL_OUT_DIR, `${canonical}.webp`)
            if (!fs.existsSync(existing))
                throw new Error(`${name} 没有可传的大图（.tmp/bust-full/${canonical}.webp 不存在，先不带 --upload 跑一遍解码）`)
            uploadPaths.push(existing)
        }
        const { putFile } = await import("./object-storage")
        await Promise.all(
            uploadPaths.map(async fullPath => {
                const key = cdnBustKey(fullPath)
                await putFile(key, fullPath)
                console.log(`已传 CDN: ${key}`)
            })
        )
    } else if (decoded.length) {
        console.log(`大图在 .tmp/bust-full/ 待传 CDN（传 CDN 需用户授权）: ${decoded.map(({ fullPath }) => fullPath).join(", ")}`)
    }

    if (failures.length) {
        console.error(`\n${failures.length} 个失败:\n${failures.join("\n")}`)
        process.exit(1)
    }
    console.log(`\n全部完成。下一步: bun imgs-upload（缩略图补传双端）。数据侧 bust 字段由 importdata 按上游资产直接判定，无需回填。`)
}

// 直接执行时才跑导入；被测试 import 时只取纯函数，不触发导入。
if (import.meta.main) {
    main().catch(error => {
        console.error(error instanceof Error ? error.message : error)
        process.exit(1)
    })
}
