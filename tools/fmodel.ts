import { spawnSync } from "node:child_process"
import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"

/**
 * fmodel / pak / uasset 读取公共能力。
 *
 * `tools/webp-import.ts` 与 `tools/bust-import.ts` 共用：CLI 路径探测、一次性调用、
 * batch 常驻会话与并发池、本地 .uasset 索引、pak 临时配置与包搜索。
 * 各工具的业务逻辑（任务枚举、转码规则、落盘位置）仍在各自文件里。
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

/** 单次 fmodel-cli 调用的超时（毫秒）：Oodle 解压偶尔卡住，必须有兜底 */
const CLI_TIMEOUT_MS = 180_000

const CLI_NOT_FOUND_MESSAGE = "找不到 fmodel-cli（设 FMODEL_CLI 环境变量或把 fmodel-mcp 放到仓库同级）"

/**
 * 取可用的 fmodel-cli 路径；找不到或文件不存在时抛出点名去向的错误。
 * @returns 可执行文件绝对路径
 */
export function requireFmodelCli(): string {
    const cli = resolveFmodelCli()
    if (!cli || !fs.existsSync(cli)) {
        throw new Error(CLI_NOT_FOUND_MESSAGE)
    }
    return cli
}

/**
 * 解析命令行参数值。
 * @param argv 参数列表
 * @param flag 参数名
 * @returns 参数值；未提供时返回 undefined
 */
export function getArgValue(argv: string[], flag: string): string | undefined {
    const index = argv.indexOf(flag)
    return index >= 0 ? argv[index + 1] : undefined
}

/**
 * 客户端根（pak 直读来源，含 EM/Content/Paks 的那层）的统一解析口径：
 * `--client` 参数 > extraEnvKeys（工具自有变量，如 AUDIO_IMPORT_CLIENT）>
 * `BUST_IMPORT_CLIENT` > `BUST_IMPORT_CLIENT_ROOT`（后两者为历史变量名，全工具共用）。
 * bun 启动时自动加载仓库根 `.env` 注入 process.env，因此把 BUST_IMPORT_CLIENT 写进 `.env`
 * 后不带参数的调用与显式 `--client` 行为一致。
 * @param argv 命令行参数列表（供 `--client` 覆盖）
 * @param extraEnvKeys 工具自有环境变量名（按序优先于共用变量）
 * @returns 客户端根；都没有时返回空字符串，由调用方决定报错还是回退
 */
export function resolveClientRoot(argv: string[], ...extraEnvKeys: string[]): string {
    return (
        getArgValue(argv, "--client") ??
        extraEnvKeys.map(key => process.env[key]).find(Boolean) ??
        process.env.BUST_IMPORT_CLIENT ??
        process.env.BUST_IMPORT_CLIENT_ROOT ??
        ""
    )
}

let cachedCli: string | undefined

/**
 * 定位 fmodel-cli：`FMODEL_CLI` 环境变量优先，否则按仓库根的各盘符别名
 * 找同级 `fmodel-mcp/Cli/bin/publish/fmodel-cli.exe`（junction 视角无关）。
 * @returns 可执行文件路径；找不到返回空字符串，由调用方报错
 */
export function resolveFmodelCli(): string {
    if (cachedCli !== undefined) return cachedCli
    cachedCli = process.env.FMODEL_CLI ?? resolveDevSibling("fmodel-mcp", "Cli", "bin", "publish", "fmodel-cli.exe") ?? ""
    return cachedCli
}

/**
 * 定位 fmodel-mcp 基地配置：显式参数 > `FMODEL_MCP_CONFIG` 环境变量 > 仓库同级 `fmodel-mcp/config.json`。
 * @param override 显式指定的配置路径（`--config`）
 * @returns 配置路径；都不存在返回空字符串，由调用方报错
 */
export function resolveFmodelConfig(override?: string): string {
    if (override) return override
    if (process.env.FMODEL_MCP_CONFIG) return process.env.FMODEL_MCP_CONFIG
    return resolveDevSibling("fmodel-mcp", "config.json") ?? ""
}

/**
 * 收集项目根目录的所有路径别名。
 *
 * bun 会把 cwd 的 junction/符号链接解析成物理路径（如 D:\dev\dna-builder → E:\dev\dna-builder），
 * 而同级资源目录（dna-unpack / fmodel-mcp）可能只存在于链接形式的盘上。
 * 按各盘符 + 相对路径反查：realpath 回同一物理目录的路径形式都视为项目别名。
 * @param realRoot 项目根目录（bun 解析后的物理路径）
 * @returns 所有指向同一目录的绝对路径（含 realRoot 本身）
 */
export function collectProjectRootAliases(realRoot: string): string[] {
    const aliases = new Set<string>([realRoot])
    if (process.platform !== "win32") {
        return [...aliases]
    }

    const rel = path.relative(path.parse(realRoot).root, realRoot)
    for (let code = 65; code <= 90; code++) {
        const candidate = path.join(`${String.fromCharCode(code)}:\\`, rel)
        if (candidate.toLowerCase() === realRoot.toLowerCase()) {
            continue
        }
        try {
            if (fs.realpathSync(candidate).toLowerCase() === realRoot.toLowerCase()) {
                aliases.add(candidate)
            }
        } catch {
            // 盘符不存在或不可访问，跳过
        }
    }
    return [...aliases]
}

/**
 * 规范化相对路径为 posix 风格。
 * @param filePath 原始路径
 * @returns posix 风格相对路径
 */
export function toPosix(filePath: string): string {
    return filePath.replaceAll(path.sep, "/")
}

/**
 * 递归收集目录下匹配后缀的文件。
 * @param dirPath 目录路径
 * @param suffixes 后缀列表（小写）
 * @param relDir 相对目录
 * @returns 文件绝对路径列表
 */
export function walkFiles(dirPath: string, suffixes: string[], relDir = ""): string[] {
    if (!fs.existsSync(dirPath)) {
        return []
    }

    const files: string[] = []
    for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
        // 第三方依赖里没有 /imgs/** 引用，跳过（还能避开 pnpm 那种名字以 .js 结尾的目录 symlink）
        if (entry.name === "node_modules") {
            continue
        }
        const absPath = path.join(dirPath, entry.name)
        const relPath = relDir ? path.join(relDir, entry.name) : entry.name
        // entry.isDirectory() 对 symlink 返回 false，补一次 stat 跟随链接判断
        let isDir = entry.isDirectory()
        if (!isDir && entry.isSymbolicLink()) {
            try {
                isDir = fs.statSync(absPath).isDirectory()
            } catch {
                continue
            }
        }
        if (isDir) {
            files.push(...walkFiles(absPath, suffixes, relPath))
        } else if (suffixes.some(suffix => entry.name.toLowerCase().endsWith(suffix))) {
            files.push(absPath)
        }
    }
    return files
}

/**
 * 去掉文件扩展名。
 * @param relPath 相对路径
 * @returns 去掉扩展名后的路径
 */
export function stripExtension(relPath: string): string {
    const dot = relPath.lastIndexOf(".")
    return dot >= 0 ? relPath.slice(0, dot) : relPath
}

/**
 * 从 uasset 树里的任意目录反推导出根目录（EM/ 的父目录）。
 *
 * 导出目录形如 <导出根>/EM/Content/...，buildUassetIndex 与 export-tex-file 的包路径
 * 都必须相对这层拼接；--source 指向树内多深都不影响推导。
 * @param sourceDir uasset 树内任意目录
 * @returns 导出根目录；路径里没有 /em/content/ 片段时原样返回
 */
export function resolveExportRoot(sourceDir: string): string {
    const normalized = toPosix(sourceDir).toLowerCase()
    const marker = normalized.lastIndexOf("/em/content/")
    return marker >= 0 ? sourceDir.slice(0, marker) : sourceDir
}

/**
 * 本地 .uasset 的可解码性：CUE4Parse 解码贴图需要 `.uasset` 与 `.uexp` 同时存在。
 * @param exportRoot 导出根目录
 * @param pkg 游戏内包路径（不含扩展名）
 * @returns 可用时返回 .uasset 绝对路径，否则给出缺失的文件种类
 */
export function resolveLocalUasset(exportRoot: string, pkg: string): { absPath: string } | { reason: "uasset" | "uexp" } {
    const base = path.join(exportRoot, ...pkg.split("/"))
    const absPath = `${base}.uasset`
    if (!fs.existsSync(absPath)) {
        return { reason: "uasset" }
    }
    if (!fs.existsSync(`${base}.uexp`)) {
        return { reason: "uexp" }
    }
    return { absPath }
}

/**
 * 递归扫描导出根目录，建立贴图 basename（小写）到游戏内包路径的索引。
 * 导出目录结构与包路径一一对应（相对路径即包路径），.uasset 在包就在，
 * 之后 export-tex 可直接读 pak 烘焙，无需 FModel 界面导出。
 * @param exportRoot 导出根目录（其下应有 EM/Content/…）
 * @returns basename → 包路径列表（不含扩展名）
 */
export function buildUassetIndex(exportRoot: string): Map<string, string[]> {
    const index = new Map<string, string[]>()
    const contentDir = path.join(exportRoot, "EM", "Content")
    const scanRoot = fs.existsSync(contentDir) ? contentDir : exportRoot
    for (const absPath of walkFiles(scanRoot, [".uasset"])) {
        const relPath = toPosix(path.relative(exportRoot, absPath))
        // 只有 EM/ 开头的相对路径才能还原成合法包路径，--source 指向别处时跳过
        if (!relPath.toLowerCase().startsWith("em/")) {
            continue
        }
        const pkg = stripExtension(relPath)
        const key = path.posix.basename(pkg).toLowerCase()
        const list = index.get(key) ?? []
        list.push(pkg)
        index.set(key, list)
    }
    return index
}

/**
 * 从同名包路径里挑选最优者：prefer 标记链优先（按包路径片段匹配，越靠前越优先，
 * 第一个命中任一候选的标记定胜组），组内再按层级最浅、字典序优先。
 * @param pkgs 同名包路径列表
 * @param options.prefer 目录偏好标记链（小写子串匹配，如 ["/ui/"] 或 ROUGE_TALENT_SOURCE_ORDER）
 * @returns 选中的包路径；列表为空时返回 null
 */
export function pickUasset(pkgs: string[], options?: { prefer?: string[] }): string | null {
    if (!pkgs.length) {
        return null
    }
    const prefer = (options?.prefer ?? []).map(marker => marker.toLowerCase())
    const rank = (pkg: string): number => {
        const lower = pkg.toLowerCase()
        const index = prefer.findIndex(marker => lower.includes(marker))
        return index >= 0 ? index : prefer.length
    }
    return pkgs.reduce((best, current) => {
        const bestRank = rank(best)
        const currentRank = rank(current)
        if (currentRank !== bestRank) {
            return currentRank < bestRank ? current : best
        }
        const bestDepth = best.split("/").length
        const currentDepth = current.split("/").length
        if (currentDepth < bestDepth || (currentDepth === bestDepth && current < best)) {
            return current
        }
        return best
    })
}

function decodeCliOutput(bytes: Uint8Array): string {
    try {
        return new TextDecoder("utf-8", { fatal: true }).decode(bytes)
    } catch {
        return new TextDecoder("gbk", { fatal: false }).decode(bytes)
    }
}

/** CLI 调用的可选参数：extraEnv 注入环境变量（如 FMODEL_MCP_CONFIG 指向临时 pak 配置），timeoutMs 覆盖默认超时，cwd 子进程工作目录 */
export type CliInvokeOptions = {
    extraEnv?: Record<string, string>
    timeoutMs?: number
    cwd?: string
}

/**
 * 把 stdout 里的最后一行 JSON 解析出来（容忍日志掺杂）。
 * @param stdout stdout 原始字节
 * @param stderr stderr 文本（拼错误消息用）
 * @param exitCode 进程退出码
 * @returns 解析后的 JSON；无输出、非零退出或 ok!==true 时抛出
 */
function parseCliJson(stdout: Uint8Array, stderr: string, exitCode: number): Record<string, any> {
    const text = decodeCliOutput(stdout).trim()
    const line = text
        .split("\n")
        .map(item => item.trim())
        .filter(item => item.startsWith("{"))
        .at(-1)
    if (exitCode !== 0 && !line) {
        throw new Error(`exit ${exitCode}: ${stderr.trim().slice(0, 200) || text.slice(0, 200)}`)
    }
    if (!line) throw new Error(`无 JSON 输出: ${text.slice(0, 200)}`)
    const parsed = JSON.parse(line) as Record<string, any>
    if (parsed.ok !== true) throw new Error(String(parsed.error ?? line).slice(0, 300))
    return parsed
}

/**
 * 一次性 fmodel-cli 调用（非 batch）：export-tex 在 batch 会话里不稳定
 * （成功一次后会话即死，部分新贴图直接让进程崩溃、无任何输出），
 * 改走独立进程隔离，单个崩溃不影响其他任务。
 * @param commandArgs 子命令参数
 * @param options extraEnv / timeoutMs
 * @returns 解析后的 JSON（取最后一个 { 开头的行，容忍日志掺杂）
 */
export async function runCliOneShot(commandArgs: string[], options?: CliInvokeOptions): Promise<Record<string, any>> {
    const cli = requireFmodelCli()
    const child = Bun.spawn([cli, ...commandArgs], {
        stdout: "pipe",
        stderr: "pipe",
        cwd: options?.cwd,
        env: { ...process.env, ...options?.extraEnv },
    })
    const timer = setTimeout(() => {
        try {
            child.kill()
        } catch {}
    }, options?.timeoutMs ?? CLI_TIMEOUT_MS)
    try {
        const [stdout, stderr, exitCode] = await Promise.all([
            new Response(child.stdout).arrayBuffer(),
            new Response(child.stderr).text(),
            child.exited,
        ])
        return parseCliJson(new Uint8Array(stdout), stderr, exitCode)
    } finally {
        clearTimeout(timer)
        try {
            child.kill()
        } catch {}
    }
}

/**
 * 一次性 fmodel-cli 调用的同步变体：供给调用链全同步的工具（如 import-title-frame），
 * 语义与 runCliOneShot 一致（超时杀进程、GBK 兜底解码、只认最后一行 JSON）。
 * @param commandArgs 子命令参数
 * @param options extraEnv / timeoutMs
 * @returns 解析后的 JSON
 */
export function runCliOneShotSync(commandArgs: string[], options?: CliInvokeOptions): Record<string, any> {
    const cli = requireFmodelCli()
    const result = spawnSync(cli, commandArgs, {
        env: { ...process.env, ...options?.extraEnv },
        cwd: options?.cwd,
        timeout: options?.timeoutMs ?? CLI_TIMEOUT_MS,
        maxBuffer: 512 * 1024 * 1024,
    })
    if (result.error) {
        const reason =
            (result.error as NodeJS.ErrnoException).code === "ETIMEDOUT"
                ? `超时（${options?.timeoutMs ?? CLI_TIMEOUT_MS}ms）`
                : result.error.message
        throw new Error(`fmodel-cli ${commandArgs[0]} ${reason}`)
    }
    return parseCliJson(result.stdout ?? Buffer.alloc(0), (result.stderr ?? Buffer.alloc(0)).toString(), result.status ?? 1)
}

/**
 * 常驻 CLI 会话：`fmodel-cli batch` 一次建好 pak 索引，之后 stdin 逐行收命令、stdout 逐行回 JSON。
 * 会话内串行（batch 下 stdout 一行一结果，并发写会错位），并行靠开多个会话。
 */
export class CliSession {
    private child: ReturnType<typeof Bun.spawn> | undefined
    private buffer = ""
    private busy = false
    private waiter: { resolve: (line: string) => void; reject: (error: Error) => void } | undefined
    private lastStderr = ""
    private exitCode: number | null = null

    /** 排空 stderr：既防管道写满卡死子进程，也留作死亡诊断 */
    private drainStderr(child: ReturnType<typeof Bun.spawn>): void {
        void (async () => {
            const reader = (child.stderr as ReadableStream<Uint8Array>).getReader()
            const decoder = new TextDecoder()
            for (;;) {
                const { done, value } = await reader.read()
                if (done) break
                this.lastStderr = (this.lastStderr + decoder.decode(value, { stream: true })).slice(-2000)
            }
        })().catch(() => {})
    }

    /**
     * @param options extraEnv 注入子进程环境变量（如 FMODEL_MCP_CONFIG 指向临时 pak 配置）、
     *   cwd 子进程工作目录、timeoutMs 单条命令超时（默认 CLI_TIMEOUT_MS）
     */
    constructor(private readonly options?: CliInvokeOptions) {}

    private ensure(): ReturnType<typeof Bun.spawn> {
        if (!this.child) {
            const child = Bun.spawn([requireFmodelCli(), "batch"], {
                stdin: "pipe",
                stdout: "pipe",
                stderr: "pipe",
                cwd: this.options?.cwd,
                env: { ...process.env, ...this.options?.extraEnv },
            })
            this.child = child
            this.buffer = ""
            this.lastStderr = ""
            this.exitCode = null
            this.drainStderr(child)
            void child.exited.then(code => {
                if (this.child === child) {
                    this.child = undefined
                    this.exitCode = code
                }
            })
            void (async () => {
                try {
                    const reader = (child.stdout as ReadableStream<Uint8Array>).getReader()
                    const decoder = new TextDecoder()
                    for (;;) {
                        const { done, value } = await reader.read()
                        if (done) break
                        this.buffer += decoder.decode(value, { stream: true })
                        let index: number
                        while ((index = this.buffer.indexOf("\n")) >= 0) {
                            const line = this.buffer.slice(0, index).trim()
                            this.buffer = this.buffer.slice(index + 1)
                            if (!line) continue
                            // CLI 偶尔往 stdout 掺日志行：只收 JSON 响应，别的丢弃
                            if (!line.startsWith("{")) continue
                            this.waiter?.resolve(line)
                            this.waiter = undefined
                        }
                    }
                } finally {
                    if (this.child === child) this.child = undefined
                    this.waiter?.reject(
                        new Error(
                            `fmodel-cli batch 会话已结束(exit ${this.exitCode ?? "?"}${this.lastStderr ? ` stderr: ${this.lastStderr.slice(-300)}` : ""}`
                        )
                    )
                    this.waiter = undefined
                }
            })().catch(() => {})
        }
        return this.child
    }

    /** 跑一条命令，返回解析后的 JSON；超时或崩溃时重建会话并重试一次 */
    async run(commandArgs: string[]): Promise<Record<string, any>> {
        for (let attempt = 0; attempt < 2; attempt++) {
            const child = this.ensure()
            while (this.busy) await new Promise(resolve => setTimeout(resolve, 5))
            this.busy = true
            let timer: ReturnType<typeof setTimeout> | undefined
            const startTime = Date.now()
            try {
                const line = await new Promise<string>((resolve, reject) => {
                    this.waiter = { resolve, reject }
                    void (child.stdin as { write: (text: string) => void }).write(`${commandArgs.join(" ")}\n`)
                    timer = setTimeout(() => {
                        // 超时后迟到响应不能再要，否则整个会话错位：直接杀掉重建
                        if (this.child === child) {
                            try {
                                child.kill()
                            } catch {}
                            this.child = undefined
                        }
                        if (this.waiter) {
                            this.waiter = undefined
                            reject(new Error(`fmodel-cli batch 超时: ${commandArgs[0]}`))
                        }
                    }, this.options?.timeoutMs ?? CLI_TIMEOUT_MS)
                })
                const parsed = JSON.parse(line) as Record<string, any>
                if (parsed.ok !== true) throw new Error(String(parsed.error ?? line).slice(0, 300))
                const elapsed = Date.now() - startTime
                if (elapsed > 60_000) console.warn(`  ~ 慢命令 ${commandArgs.join(" ")} 用时 ${(elapsed / 1000).toFixed(0)}s`)
                return parsed
            } catch (error) {
                if (this.child) {
                    try {
                        this.child.kill()
                    } catch {}
                    this.child = undefined
                }
                if (attempt === 1) throw error
            } finally {
                clearTimeout(timer)
                // 定时器必须清掉：Bun 会等未到期的 timer 走完才退出进程
                this.busy = false
            }
        }
        throw new Error("unreachable")
    }

    close(): void {
        try {
            this.child?.kill()
        } catch {}
        this.child = undefined
    }
}

/**
 * 并发跑一批任务：每个 slot 一个 worker，共享队列取任务（work-stealing，单条耗时不均时尾部不留闲），
 * 失败的任务记入 errors（不中断整批）。slot 是 worker 级资源（如常驻会话），worker 内串行独占。
 */
async function runWorkStealingPool<T, R, S>(
    items: T[],
    slots: S[],
    worker: (slot: S, item: T, index: number) => Promise<R>,
    onProgress?: (done: number, total: number) => void
): Promise<{ results: R[]; errors: { item: T; error: string }[] }> {
    const queue = items.map((item, index) => ({ item, index }))
    const results: R[] = []
    const errors: { item: T; error: string }[] = []
    let done = 0
    await Promise.all(
        slots.map(async slot => {
            for (;;) {
                const next = queue.shift()
                if (!next) break
                try {
                    results.push(await worker(slot, next.item, next.index))
                } catch (error) {
                    errors.push({ item: next.item, error: error instanceof Error ? error.message : String(error) })
                }
                done += 1
                onProgress?.(done, items.length)
            }
        })
    )
    return { results, errors }
}

/**
 * 并发跑一批一次性 CLI 调用（export-tex-file 等 batch 会话不稳定的命令必须走独立进程，
 * 见 runCliOneShot）：按 jobs 起独立进程 worker，失败记入 errors。
 */
export async function runOneShotPool<T, R>(
    items: T[],
    worker: (item: T, index: number) => Promise<R>,
    onProgress?: (done: number, total: number) => void,
    jobs = 4
): Promise<{ results: R[]; errors: { item: T; error: string }[] }> {
    return runWorkStealingPool(
        items,
        Array.from({ length: Math.min(jobs, items.length) }, () => null),
        (_slot, item, index) => worker(item, index),
        onProgress
    )
}

/**
 * 并发跑一批 batch 会话命令（search 等会话内稳定的命令）：按 jobs 开常驻会话，
 * 每个会话绑定一个 worker 串行使用，失败的任务记入 errors（不中断整批）。
 * @param sessionOptions 传给每个常驻会话的选项（如 extraEnv 注入 FMODEL_MCP_CONFIG 指向新客户端 pak 配置）
 */
export async function runCliPool<T, R>(
    items: T[],
    worker: (session: CliSession, item: T, index: number) => Promise<R>,
    onProgress?: (done: number, total: number) => void,
    jobs = 4,
    sessionOptions?: CliInvokeOptions
): Promise<{ results: R[]; errors: { item: T; error: string }[] }> {
    const sessions = Array.from({ length: Math.min(jobs, items.length) }, () => new CliSession(sessionOptions))
    try {
        return await runWorkStealingPool(items, sessions, (session, item, index) => worker(session, item, index), onProgress)
    } finally {
        for (const session of sessions) session.close()
    }
}

/**
 * 在仓库同级目录里定位：遍历各盘符别名取首个存在的候选，盘符无关。
 * @param segments 同级目录下的相对路径段
 * @returns 首个存在的绝对路径；都不存在返回 undefined
 */
export function resolveDevSibling(...segments: string[]): string | undefined {
    for (const alias of collectProjectRootAliases(REPO_ROOT)) {
        const candidate = path.join(alias, "..", ...segments)
        if (fs.existsSync(candidate)) return candidate
    }
    return undefined
}

export type FmodelBaseConfig = {
    PaksDir: string
    OutputDir: string
    UeVersion: string
    MappingsFile?: string | null
    AesKey?: string | null
    MountPoint?: string | null
    PatchPaksDirs?: string[] | null
}

/**
 * 生成 pak 直读用的临时 fmodel 配置：复用基地配置的 AES key / mappings / UE 版本，
 * PaksDir 与补丁目录指向新客户端。AES key 项目内自带，无需授权。
 * @param clientRoot 新客户端根（含 EM/Content/Paks 的那层）
 * @param baseConfigPath 基地 fmodel-mcp 配置路径
 * @param outPath 临时配置落盘路径
 * @returns 临时配置路径
 */
export function buildPakConfig(clientRoot: string, baseConfigPath: string, outPath: string): string {
    if (!fs.existsSync(baseConfigPath)) {
        throw new Error(`fmodel-mcp 基地配置不存在: ${baseConfigPath}（用 --config 指定或设 FMODEL_MCP_CONFIG）`)
    }
    const base = JSON.parse(fs.readFileSync(baseConfigPath, "utf8")) as FmodelBaseConfig
    const pakDir = path.join(clientRoot, "EM", "Content", "Paks")
    const patchDir = path.join(clientRoot, "EM", "EMPatches", "Paks")
    if (!fs.existsSync(pakDir)) throw new Error(`客户端 pak 目录不存在: ${pakDir}`)
    const next: FmodelBaseConfig = {
        ...base,
        PaksDir: pakDir,
        PatchPaksDirs: fs.existsSync(patchDir) ? [patchDir] : [],
        OutputDir: path.join(path.dirname(outPath), "exports"),
    }
    fs.mkdirSync(path.dirname(outPath), { recursive: true })
    fs.writeFileSync(outPath, JSON.stringify(next, null, 2))
    return outPath
}

/**
 * 在 pak 里按 glob 搜包路径（调用方拼 pattern，注意单 `*` 不跨 `/`、跨目录用 `**`）。
 * @param pattern 搜索 pattern（如 `**T_Bust_**`）
 * @param configPath pak 配置路径（FMODEL_MCP_CONFIG 口径）
 * @param limit 最大命中数
 * @returns 游戏内包路径列表
 */
export async function searchGamePaths(pattern: string, configPath: string, limit = 2000): Promise<string[]> {
    const parsed = await runCliOneShot(["search", pattern, String(limit)], { extraEnv: { FMODEL_MCP_CONFIG: configPath } })
    return (parsed.matches ?? []) as string[]
}
