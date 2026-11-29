#!/usr/bin/env bun

import { createHash } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import {
    buildPakConfig,
    getArgValue as fmodelGetArgValue,
    resolveClientRoot,
    resolveDevSibling,
    resolveFmodelConfig,
    runCliOneShot,
    runOneShotPool,
    searchGamePaths,
} from "./fmodel"

/**
 * 从 pak 直解 FMOD `.assets.bank` → ogg，替代 FModel 手工点选导出。
 *
 * 语音：`Desktop/voice/<lang>/<cat>/*.assets.bank` 的子曲名与 EM 树文件名 1:1
 * （如 `voice_ch_char_Aote_vo_appear`），全量同步缺失文件到语音数据集，不覆盖已有。
 * BGM：各地块 `bgm_<版本>.assets.bank` 解出全部子曲（生产名，如中文工作名），
 * 落 `.tmp/audio-import/bgm/<bank>/` 供映射；`--match-existing` 按 PCM 哈希自动认出已有曲目。
 * bank 解码靠 vgmstream（缺失时自动下载 win64 包到 `.tmp/vgmstream`），转码靠 ffmpeg。
 *
 * 用法:
 *   bun tools/audio-import.ts --voice                                   # 语音全量 diff（默认数据集 ../dna-voice-dataset）
 *   bun tools/audio-import.ts --voice --lang ch,en --cat char           # 只看中英角色语音
 *   bun tools/audio-import.ts --voice-bank voice_ch_char_Kajia          # 只导指定 bank
 *   bun tools/audio-import.ts --bgm bgm_1_8                             # 解出某版本 bgm 全子曲到 .tmp
 *   bun tools/audio-import.ts --bgm bgm_1_8 --match-existing <ogg目录>  # PCM 哈希自动认出已知曲目
 *   bun tools/audio-import.ts --dry-run                                 # 只列出缺口与来源，不解码不落盘
 *   bun tools/audio-import.ts --client <客户端根>                       # pak 直读时的客户端根（含 EM/Content/Paks 的那层）
 *   bun tools/audio-import.ts --dataset <dir>                           # 语音数据集根（默认仓库同级 dna-voice-dataset）
 *
 * 环境变量同样生效: AUDIO_IMPORT_CLIENT / AUDIO_IMPORT_DATASET / VGMSTREAM_CLI / FFMPEG_BIN / FMODEL_MCP_CONFIG
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const TMP_DIR = path.join(REPO_ROOT, ".tmp", "audio-import")
const VGM_DIR = path.join(REPO_ROOT, ".tmp", "vgmstream")
const VGM_VERSION = "r2168"
const VGM_URL = `https://github.com/vgmstream/vgmstream/releases/download/${VGM_VERSION}/vgmstream-win64.zip`

const rawArgv: string[] = typeof Bun === "undefined" ? process.argv : Bun.argv
const args = rawArgv.slice(2)
const DRY_RUN = args.includes("--dry-run")
const FORCE_TMP = args.includes("--force")

function getArgValue(flag: string): string | undefined {
    return fmodelGetArgValue(args, flag)
}

function getArgValues(flag: string): string[] {
    const values: string[] = []
    for (let i = 0; i < args.length; i++) {
        if (args[i] === flag && i + 1 < args.length) values.push(args[i + 1])
    }
    return values
}

/** vgmstream 可执行文件：`VGMSTREAM_CLI` 环境变量优先，否则用 `.tmp/vgmstream` 下的（缺失自动下载） */
async function ensureVgmstream(): Promise<string> {
    if (process.env.VGMSTREAM_CLI && fs.existsSync(process.env.VGMSTREAM_CLI)) return process.env.VGMSTREAM_CLI
    const local = path.join(VGM_DIR, "vgmstream-cli.exe")
    if (fs.existsSync(local)) return local
    console.log(`下载 vgmstream ${VGM_VERSION}…`)
    const response = await fetch(VGM_URL, { headers: { "User-Agent": "bun" } })
    if (!response.ok) throw new Error(`vgmstream 下载失败: ${response.status}`)
    const zipPath = path.join(TMP_DIR, "vgmstream-win64.zip")
    fs.mkdirSync(path.dirname(zipPath), { recursive: true })
    await Bun.write(zipPath, response)
    const child = Bun.spawn(["powershell", "-NoProfile", "-Command", `Expand-Archive -Force "${zipPath}" "${VGM_DIR}"`], {
        stdout: "pipe",
        stderr: "pipe",
    })
    const exitCode = await child.exited
    if (exitCode !== 0 || !fs.existsSync(local)) throw new Error("vgmstream 解压失败")
    return local
}

/** ffmpeg 可执行文件：`FFMPEG_BIN` 环境变量优先，否则走 PATH 上的 ffmpeg */
async function ensureFfmpeg(): Promise<string> {
    const candidate = process.env.FFMPEG_BIN ?? "ffmpeg"
    const child = Bun.spawn([candidate, "-version"], { stdout: "pipe", stderr: "pipe" })
    const [exitCode] = await Promise.all([child.exited, new Response(child.stdout).arrayBuffer().catch(() => null)])
    if (exitCode !== 0) throw new Error(`找不到可用的 ffmpeg（设 FFMPEG_BIN 环境变量）：${candidate}`)
    return candidate
}

/**
 * 缓存的临时 pak 配置（search + export-file 共用，一次 pak 索引）。
 */
let cachedPakConfig = ""
function getPakConfig(clientRoot: string): string {
    if (cachedPakConfig) return cachedPakConfig
    const base = resolveFmodelConfig(getArgValue("--config"))
    if (!base) throw new Error("找不到 fmodel-mcp 基地配置（用 --config 指定或设 FMODEL_MCP_CONFIG）")
    cachedPakConfig = buildPakConfig(path.resolve(clientRoot), base, path.join(TMP_DIR, "config.json"))
    return cachedPakConfig
}

function requireClientRoot(): string {
    const root = resolveClientRoot(args, "AUDIO_IMPORT_CLIENT")
    if (!root) throw new Error("缺少 pak 来源：传 --client <新客户端根>（含 EM/Content/Paks 的那层），或把 BUST_IMPORT_CLIENT 写进 .env")
    return root
}

/**
 * 从 pak 导出单个文件到临时目录。
 * 产物路径是确定的（`<配置目录>/exports/<游戏路径>`，见 buildPakConfig 与 CLI 的 export-file），
 * 已存在则直接复用不重导——698 个 bank 的重扫大头就是这些一次性进程的 pak 索引开销。
 * 客户端原地更新（同目录换包）时缓存会旧，用 `--force` 绕过。
 * @param gamePath 游戏内路径（如 EM/Content/.../X.assets.bank）
 * @param configPath 临时 pak 配置路径
 * @returns 落盘的本地绝对路径
 */
async function exportPakFile(gamePath: string, configPath: string): Promise<string> {
    const cached = path.join(path.dirname(configPath), "exports", ...gamePath.split("/"))
    if (!FORCE_TMP && fs.existsSync(cached)) return cached
    const parsed = await runCliOneShot(["export-file", gamePath], { extraEnv: { FMODEL_MCP_CONFIG: configPath } })
    const outPath = String(parsed.outputPath ?? "")
    if (!outPath || !fs.existsSync(outPath)) throw new Error(`export-file 产物不存在: ${gamePath}`)
    return outPath
}

/**
 * 列出 bank 全部子曲（顺序即 subsong 序号 1..N）。
 * @param vgm vgmstream 可执行文件
 * @param bankFile 本地 .assets.bank 路径
 * @returns 子曲名列表
 */
async function listSubsongNames(vgm: string, bankFile: string): Promise<string[]> {
    const child = Bun.spawn([vgm, "-m", "-s", "1", "-S", "0", bankFile], { stdout: "pipe", stderr: "pipe" })
    const [stdout, exitCode] = await Promise.all([new Response(child.stdout).text(), child.exited])
    void exitCode
    return stdout
        .split("\n")
        .map(line => line.trim())
        .filter(line => line.toLowerCase().startsWith("stream name:"))
        .map(line => line.slice("stream name:".length).trim())
        .filter(Boolean)
}

/**
 * 解出 bank 全部子曲为 wav（`?n` 按子曲名命名）。
 * @returns 解出的 wav 绝对路径列表
 */
async function decodeBankAll(vgm: string, bankFile: string, outDir: string): Promise<string[]> {
    fs.mkdirSync(outDir, { recursive: true })
    const child = Bun.spawn([vgm, "-s", "1", "-S", "0", "-i", "-o", path.join(outDir, "?n.wav"), bankFile], {
        stdout: "pipe",
        stderr: "pipe",
    })
    const [stdout, stderr, exitCode] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
    ])
    if (exitCode !== 0) throw new Error(`vgmstream 解码失败 ${bankFile}: ${(stderr || stdout).trim().slice(0, 300)}`)
    return fs
        .readdirSync(outDir)
        .filter(name => name.toLowerCase().endsWith(".wav"))
        .map(name => path.join(outDir, name))
}

/**
 * 取 wav 文件基名（平台无关：`path.posix.basename` 切不开 Windows 反斜杠）。
 */
export function wavBaseName(wavPath: string): string {
    return path.basename(wavPath).replace(/\.wav$/i, "")
}

/**
 * wav 转 ogg（vorbis 48kHz 单声道 q1，贴近数据集现存语音规格）。
 */
async function wavToOgg(ffmpeg: string, wavPath: string, oggPath: string): Promise<void> {
    fs.mkdirSync(path.dirname(oggPath), { recursive: true })
    const child = Bun.spawn(
        [ffmpeg, "-y", "-loglevel", "error", "-i", wavPath, "-c:a", "libvorbis", "-q:a", "1", "-ar", "48000", "-ac", "1", oggPath],
        {
            stdout: "pipe",
            stderr: "pipe",
        }
    )
    const [stderr, exitCode] = await Promise.all([new Response(child.stderr).text(), child.exited])
    if (exitCode !== 0 || !fs.existsSync(oggPath)) throw new Error(`ffmpeg 转码失败 ${wavPath}: ${stderr.trim().slice(0, 300)}`)
}

/**
 * 音频 PCM 哈希（解码为 48kHz 单声道 s16le 后 sha256，与容器/编码无关，用于认出同源曲目）。
 */
async function pcmHash(ffmpeg: string, audioPath: string): Promise<string> {
    const child = Bun.spawn(
        [ffmpeg, "-loglevel", "error", "-i", audioPath, "-f", "s16le", "-acodec", "pcm_s16le", "-ar", "48000", "-ac", "1", "-"],
        {
            stdout: "pipe",
            stderr: "pipe",
        }
    )
    const [stdout, , exitCode] = await Promise.all([
        new Response(child.stdout).arrayBuffer(),
        new Response(child.stderr).text(),
        child.exited,
    ])
    if (exitCode !== 0) throw new Error(`PCM 解码失败: ${audioPath}`)
    return createHash("sha256").update(Buffer.from(stdout)).digest("hex")
}

/**
 * 数据集根：`--dataset` > `AUDIO_IMPORT_DATASET` > 仓库同级 dna-voice-dataset。
 */
function resolveDatasetRoot(): string {
    const override = getArgValue("--dataset") ?? process.env.AUDIO_IMPORT_DATASET
    if (override) return path.resolve(override)
    return resolveDevSibling("dna-voice-dataset") ?? path.resolve(REPO_ROOT, "..", "dna-voice-dataset")
}

/**
 * 列出 pak 里全部语音 bank 并解析语言/分类。
 */
export type VoiceBank = { gamePath: string; lang: string; cat: string; base: string }

/**
 * 解析语音 bank 游戏路径：Desktop/voice/<lang>/<cat>/<base>.assets.bank。
 * @param gamePath 游戏内路径（含扩展名）
 * @returns 解析结果；非语音 bank 返回 null
 */
export function parseVoiceBankPath(gamePath: string): VoiceBank | null {
    const m = gamePath.match(/Desktop\/voice\/([^/]+)\/([^/]+)\/(.+)\.assets\.bank$/)
    if (!m) return null
    const [, lang, cat, base] = m
    return { gamePath: gamePath.replace(/\.assets\.bank$/, ""), lang, cat, base }
}

async function listVoiceBanks(configPath: string, langs?: Set<string>, cats?: Set<string>, onlyBases?: Set<string>): Promise<VoiceBank[]> {
    const matches = await searchGamePaths("**Desktop/voice/**.assets.bank", configPath, 5000)
    const banks: VoiceBank[] = []
    for (const match of matches) {
        const parsed = parseVoiceBankPath(match)
        if (!parsed) continue
        if (langs?.size && !langs.has(parsed.lang)) continue
        if (cats?.size && !cats.has(parsed.cat)) continue
        if (onlyBases?.size && !onlyBases.has(parsed.base)) continue
        banks.push(parsed)
    }
    return banks.sort((a, b) => a.gamePath.localeCompare(b.gamePath))
}

async function runVoice(datasetRoot: string): Promise<void> {
    const vgm = await ensureVgmstream()
    const ffmpeg = await ensureFfmpeg()
    const langs = new Set(
        (getArgValue("--lang") ?? process.env.AUDIO_IMPORT_LANG ?? "")
            .split(",")
            .map(s => s.trim())
            .filter(Boolean)
    )
    const cats = new Set(
        (getArgValue("--cat") ?? "")
            .split(",")
            .map(s => s.trim())
            .filter(Boolean)
    )
    const onlyBases = new Set(getArgValues("--voice-bank"))
    if (!onlyBases.size) {
        for (const positional of parsePositionals()) onlyBases.add(positional)
    }
    const configPath = getPakConfig(requireClientRoot())
    const banks = await listVoiceBanks(configPath, langs, cats, onlyBases.size ? onlyBases : undefined)
    if (!banks.length) {
        console.log("pak 里没找到语音 bank。")
        return
    }
    console.log(`语音 bank ${banks.length} 个`)
    // 扫描阶段（导 bank + 列子曲 + diff 数据集）是耗时大头：698 个 bank 串行要几十分钟，
    // 各 bank 相互独立（导出落各自子路径），按 jobs 并发扫描后再串行解码缺口。
    const scanJobs = Math.max(1, Number(getArgValue("--jobs") ?? process.env.AUDIO_IMPORT_JOBS ?? "4") || 4)
    type ScanResult = { bank: (typeof banks)[number]; names: string[]; missing: string[]; bankFile: string }
    const scanned: ScanResult[] = []
    let scanDone = 0
    const { errors: scanErrors } = await runOneShotPool(
        banks,
        async bank => {
            const bankFile = await exportPakFile(`${bank.gamePath}.assets.bank`, configPath)
            const names = await listSubsongNames(vgm, bankFile)
            const missing = names.filter(name => !fs.existsSync(path.join(datasetRoot, bank.lang, bank.cat, `${name}.ogg`)))
            scanDone += 1
            if (scanDone % 50 === 0 || scanDone === banks.length) console.log(`  扫描进度 ${scanDone}/${banks.length}`)
            scanned.push({ bank, names, missing, bankFile })
            return null
        },
        undefined,
        scanJobs
    )
    for (const { item, error } of scanErrors) console.error(`扫描失败 ${item.base}: ${error}`)
    scanned.sort((a, b) => banks.indexOf(a.bank) - banks.indexOf(b.bank))
    let added = 0
    let skipped = 0
    for (const { bank, names, missing, bankFile } of scanned) {
        if (!missing.length) {
            skipped += names.length
            continue
        }
        console.log(`${bank.base}: ${names.length} 子曲，缺 ${missing.length} 个`)
        if (DRY_RUN) continue
        const wavDir = path.join(TMP_DIR, "voice", bank.lang, bank.cat, bank.base)
        if (FORCE_TMP || !fs.existsSync(wavDir)) {
            for (const wav of await decodeBankAll(vgm, bankFile, wavDir)) {
                const name = wavBaseName(wav)
                if (!missing.includes(name)) {
                    try {
                        fs.unlinkSync(wav)
                    } catch {}
                }
            }
        }
        for (const name of missing) {
            const wav = path.join(wavDir, `${name}.wav`)
            if (!fs.existsSync(wav)) {
                console.warn(`[warn] 子曲未解出（跳过）: ${name}`)
                continue
            }
            await wavToOgg(ffmpeg, wav, path.join(datasetRoot, bank.lang, bank.cat, `${name}.ogg`))
            added++
        }
        skipped += names.length - missing.length
    }
    console.log(`语音完成：新增 ${added} 个，已存在跳过 ${skipped} 个（数据集只增不改）`)
}

/**
 * 取位置参数里形如 bank 基名的项（`--voice-bank` 的等价写法）。
 */
function parsePositionals(): string[] {
    const values: string[] = []
    const valueFlags = new Set([
        "--client",
        "--config",
        "--dataset",
        "--lang",
        "--cat",
        "--voice-bank",
        "--bgm",
        "--match-existing",
        "--jobs",
    ])
    for (let i = 0; i < args.length; i++) {
        if (valueFlags.has(args[i])) {
            i++
            continue
        }
        if (!args[i].startsWith("-")) values.push(args[i])
    }
    return values
}

async function runBgm(): Promise<void> {
    const vgm = await ensureVgmstream()
    const ffmpeg = await ensureFfmpeg()
    const bases = [...getArgValues("--bgm"), ...parsePositionals()]
    if (!bases.length) throw new Error("bgm 模式请给 bank 基名，如 --bgm bgm_1_8（可重复）")
    const configPath = getPakConfig(requireClientRoot())
    const matchDir = getArgValue("--match-existing")
    let knownHashes = new Map<string, string>()
    if (matchDir) {
        console.log(`对已知目录建 PCM 哈希索引: ${matchDir}`)
        knownHashes = await buildPcmIndex(ffmpeg, matchDir)
        console.log(`已知音频 ${knownHashes.size} 个`)
    }
    for (const base of bases) {
        const found = await searchGamePaths(`**Desktop/bgm/${base}.assets.bank`, configPath, 10)
        if (!found.length) {
            console.warn(`[warn] pak 里没找到 bgm bank: ${base}`)
            continue
        }
        const raw = found[0]
        const bankGamePath = raw.endsWith(".assets.bank") ? raw : raw.replace(/\.[^.]+$/, ".assets.bank")
        const bankFile = await exportPakFile(bankGamePath, configPath)
        const outDir = path.join(TMP_DIR, "bgm", base)
        const wavs = DRY_RUN ? [] : await decodeBankAll(vgm, bankFile, outDir)
        const names = await listSubsongNames(vgm, bankFile)
        console.log(`\n${base}: ${names.length} 子曲`)
        for (const [index, name] of names.entries()) {
            let mark = ""
            if (matchDir) {
                const wav = wavs[index]
                if (wav && fs.existsSync(wav)) {
                    const hit = knownHashes.get(await pcmHash(ffmpeg, wav))
                    if (hit) mark = `  <= 已知: ${hit}`
                }
            }
            console.log(`  - ${name}${mark}`)
        }
        if (DRY_RUN) continue
        for (const wav of wavs) {
            await wavToOgg(ffmpeg, wav, path.join(outDir, `${wavBaseName(wav)}.ogg`))
        }
        console.log(`ogg 已落盘: ${outDir}（映射后按数据集 bgm/<版本>/ 布局手工归档，见 dob-update skill）`)
    }
}

/**
 * 对目录下全部 ogg/wav 建 PCM 哈希索引（值冲突时保留字典序更小的路径）。
 */
async function buildPcmIndex(ffmpeg: string, dir: string): Promise<Map<string, string>> {
    const index = new Map<string, string>()
    const walk = (current: string): string[] => {
        const out: string[] = []
        for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
            const abs = path.join(current, entry.name)
            if (entry.isDirectory()) out.push(...walk(abs))
            else if (/\.(ogg|wav)$/i.test(entry.name)) out.push(abs)
        }
        return out
    }
    const files = walk(dir)
    for (const [i, file] of files.entries()) {
        if (i % 50 === 0) console.log(`  哈希索引 ${i}/${files.length}`)
        try {
            const hash = await pcmHash(ffmpeg, file)
            const prev = index.get(hash)
            if (prev === undefined || file < prev) index.set(hash, file)
        } catch {
            console.warn(`[warn] 哈希失败（跳过）: ${file}`)
        }
    }
    return index
}

async function main(): Promise<void> {
    const positionals = parsePositionals()
    const wantBgm = getArgValues("--bgm").length > 0
    const wantVoice = args.includes("--voice") || getArgValues("--voice-bank").length > 0 || (!wantBgm && positionals.length > 0)
    if (!wantVoice && !wantBgm) return runVoice(resolveDatasetRoot())
    if (wantVoice) await runVoice(resolveDatasetRoot())
    if (wantBgm) await runBgm()
}

// 直接执行时才跑；被测试 import 时只取纯函数，不触发导入。
if (import.meta.main) {
    main().catch(error => {
        console.error(error instanceof Error ? error.message : error)
        process.exit(1)
    })
}
