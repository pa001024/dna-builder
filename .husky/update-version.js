#!/usr/bin/env node
import fs from "node:fs"
import path from "node:path"

// 解析命令行参数：-v/--version 指定版本号（优先于 VERSION 环境变量），
// -m/--message 把当前版本的更新文案写入 apps/web/public/versions.json
function parseArgs(argv) {
    const args = {}
    for (let i = 0; i < argv.length; i++) {
        const arg = argv[i]
        const inlineMatch = arg.match(/^(--version|--message|-v|-m)=(.*)$/s)
        if (inlineMatch) {
            args[inlineMatch[1] === "-v" || inlineMatch[1] === "--version" ? "version" : "message"] = inlineMatch[2]
            continue
        }
        if (arg === "-v" || arg === "--version") {
            args.version = argv[++i] ?? ""
        } else if (arg === "-m" || arg === "--message") {
            args.message = argv[++i] ?? ""
        }
    }
    return args
}

const args = parseArgs(process.argv.slice(2))

// 优先级：-v 参数 > VERSION 环境变量；值允许带 v 前缀，落库版本号统一去掉
const version = (args.version || process.env.VERSION || "").trim().replace(/^v/i, "")

// 读取package.json文件
const packageJsonPath = path.join(import.meta.url.replace("file:///", ""), "..", "..", "package.json")
const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, "utf8"))

// 读取tauri.conf.json文件（前端工程已收拢到 apps/web）
const tauriConfPath = path.join(import.meta.url.replace("file:///", ""), "..", "..", "apps", "web", "src-tauri", "tauri.conf.json")
const tauriConf = JSON.parse(fs.readFileSync(tauriConfPath, "utf8"))

// 读取Cargo.toml文件
const cargoTomlPath = path.join(import.meta.url.replace("file:///", ""), "..", "..", "apps", "web", "src-tauri", "Cargo.toml")
const cargoTomlContent = fs.readFileSync(cargoTomlPath, "utf8")

// 递增小版本号
// function incrementPatchVersion(version) {
//     const [major, minor, patch] = version.split(".").map(Number)
//     return `${major}.${minor}.${patch + 1}`
// }

// 更新版本号
const newVersion = version || packageJson.version // incrementPatchVersion(packageJson.version)
const updatedCargoTomlContent = cargoTomlContent.replace(/version = "(.*?)"/, `version = "${newVersion}"`)
const packageJsonVersionChanged = packageJson.version !== newVersion
const tauriConfVersionChanged = tauriConf.version !== newVersion
const cargoTomlVersionChanged = updatedCargoTomlContent !== cargoTomlContent

// 写入更新后的文件
// 更新Cargo.toml中的版本号
if (packageJsonVersionChanged) {
    packageJson.version = newVersion
    fs.writeFileSync(packageJsonPath, `${JSON.stringify(packageJson, null, 4)}\n`)
}
// 同步 workspace 成员版本：与根版本是否变化无关，根版本手工改过（钩子内 root 未变）时同样要对齐
const workspacePackages = [
    ["apps", "web", "package.json"],
    ["packages", "data", "package.json"],
]
for (const segments of workspacePackages) {
    const workspacePackageJsonPath = path.join(import.meta.url.replace("file:///", ""), "..", "..", ...segments)
    const workspacePackageJson = JSON.parse(fs.readFileSync(workspacePackageJsonPath, "utf8"))
    if (workspacePackageJson.version !== newVersion) {
        workspacePackageJson.version = newVersion
        fs.writeFileSync(workspacePackageJsonPath, `${JSON.stringify(workspacePackageJson, null, 4)}\n`)
    }
}
if (tauriConfVersionChanged) {
    tauriConf.version = newVersion
    fs.writeFileSync(tauriConfPath, `${JSON.stringify(tauriConf, null, 4)}\n`)
}
if (cargoTomlVersionChanged) {
    fs.writeFileSync(cargoTomlPath, updatedCargoTomlContent)
}

// -m/--message：写入更新日志条目，versions.json 按最新在前排序，version 字段带 v 前缀
if (args.message?.trim()) {
    const versionsPath = path.join(import.meta.url.replace("file:///", ""), "..", "..", "apps", "web", "public", "versions.json")
    let versions = []
    if (fs.existsSync(versionsPath)) {
        versions = JSON.parse(fs.readFileSync(versionsPath, "utf8"))
    }
    if (!Array.isArray(versions)) versions = []
    const versionLabel = `v${newVersion}`
    const msg = args.message.trim()
    const existing = versions.find(entry => entry && entry.version === versionLabel)
    if (existing) {
        existing.msg = msg
    } else {
        versions.unshift({ version: versionLabel, msg })
    }
    fs.writeFileSync(versionsPath, `${JSON.stringify(versions, null, 4)}\n`)
}

// console.log(`Version updated to ${newVersion}`)

// sort JSON
function sortJson(obj) {
    if (typeof obj !== "object" || obj === null) return obj
    if (Array.isArray(obj)) return obj.map(sortJson)
    return Object.fromEntries(
        Object.entries(obj)
            .map(([key, value]) => [key, sortJson(value)])
            .sort(([a], [b]) => a.localeCompare(b))
    )
}

const langs = ["en", "zh-CN", "zh-TW", "ja", "ko", "fr"]
for (const lang of langs) {
    const i18nPath = path.join(
        import.meta.url.replace("file:///", ""),
        "..",
        "..",
        "apps",
        "web",
        "public",
        "i18n",
        lang,
        `translation.json`
    )
    let i18n = JSON.parse(fs.readFileSync(i18nPath, "utf8"))
    i18n = sortJson(i18n)
    fs.writeFileSync(i18nPath, `${JSON.stringify(i18n, null, 4)}\n`)
}
