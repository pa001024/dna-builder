import path from "node:path"
import { fileURLToPath } from "node:url"

/**
 * 上游数据仓库（DuetNightAbyssData2）路径解析：importdata / dnaseason / bust-import 共用同一口径。
 * Bun 会自动读取项目根 `.env` 并注入 process.env，无需额外加载。
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

/**
 * 上游仓库根：`--upstream` 参数 > `.env` 的 DNA_UPSTREAM > 同级 `../DuetNightAbyssData2`。
 * @param argv 命令行参数列表（供 `--upstream` 覆盖）
 * @returns 上游仓库根绝对路径
 */
export function resolveUpstreamRoot(argv: string[]): string {
    const index = argv.indexOf("--upstream")
    const configured = (index >= 0 ? argv[index + 1] : undefined) ?? process.env.DNA_UPSTREAM
    return configured ? path.resolve(configured) : path.resolve(REPO_ROOT, "..", "DuetNightAbyssData2")
}

/**
 * 上游多语言数据集根（final/i18n）：`.env` 的 DNA_UPSTREAM_I18N > `<上游根>/final/i18n`。
 * 允许把 i18n 产物目录指到别处（如只拿到 final 产物的机器），优先级同「.env > 默认」。
 * @param upstreamRoot 上游仓库根（resolveUpstreamRoot 的结果）
 * @returns i18n 数据集根绝对路径
 */
export function resolveUpstreamI18nRoot(upstreamRoot: string): string {
    return process.env.DNA_UPSTREAM_I18N ? path.resolve(process.env.DNA_UPSTREAM_I18N) : path.join(upstreamRoot, "final", "i18n")
}
