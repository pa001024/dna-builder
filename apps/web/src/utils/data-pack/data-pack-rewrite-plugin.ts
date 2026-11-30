import fs from "node:fs"
import path from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"
import type { Plugin } from "vite"

/**
 * 定位数据包源码目录（packages/data/d）。
 * 数据包已独立为 workspace 包，不再位于 Vite root 之下，不能再用 cwd 相对路径；
 * 从本文件位置向上找到 pnpm-workspace.yaml 即仓库根，再拼出数据目录。
 */
function resolveDataPackDir(): string {
    let dir = path.dirname(fileURLToPath(import.meta.url))
    while (true) {
        if (fs.existsSync(path.join(dir, "pnpm-workspace.yaml"))) return path.join(dir, "packages", "data", "d")
        const parent = path.dirname(dir)
        if (parent === dir) break
        dir = parent
    }
    return path.resolve("packages/data/d")
}

const DATA_PACK_MODULES = new Set([
    "accessory.data.ts",
    "archive.data.ts",
    "achievement.data.ts",
    "autochess.data.ts",
    "backpackpuzzle.data.ts",
    "char.data.ts",
    "book.data.ts",
    "mod.data.ts",
    "weapon.data.ts",
    "monster.data.ts",
    "buff.data.ts",
    "effect.data.ts",
    "convert.data.ts",
    "draft.data.ts",
    "dungeon.data.ts",
    "event.data.ts",
    "abyss.data.ts",
    "dnaseason.data.ts",
    "dnaseasonequip.data.ts",
    "dnaseasonprogress.data.ts",
    "dnaseasonrift.data.ts",
    "fish.data.ts",
    "forge.data.ts",
    "headsculpture.data.ts",
    "iconticket.data.ts",
    "ironsurvival.data.ts",
    "jargon.data.ts",
    "levelup.data.ts",
    "limitedprize.data.ts",
    "music.data.ts",
    "charext.data.ts",
    "clue.data.ts",
    "charvoice.data.ts",
    "optreward.data.ts",
    "reward.data.ts",
    "condition.data.ts",
    "rouge.data.ts",
    "cutoff.data.ts",
    "reputation.data.ts",
    "resource.data.ts",
    "review.data.ts",
    "shop.data.ts",
    "solotreasure.data.ts",
    "subregion.data.ts",
    "title.data.ts",
    "titleframe.data.ts",
    "transcendbuff.data.ts",
    "trace.data.ts",
    "translations.data.ts",
    "pet.data.ts",
    "monstertag.data.ts",
    "mount.data.ts",
    "npc.data.ts",
    "walnut.data.ts",
    "partytopic.data.ts",
    "quest.data.ts",
    "questchain.data.ts",
    "extvoice.data.ts",
    "storysummary.data.ts",
])

type ExportFallback = {
    code: string
    kind: "array" | "object" | "map" | "undefined"
    /** `applyVersionGateToValue(value, empty, "1.8")` 的整体门限版本 */
    version?: string
}

/** 解析字符串字面量或指向字符串字面量的标识符（生成数据的 `VERSION` 常量）。 */
function resolveStringLiteral(
    expression: ts.Expression | undefined,
    declarations: Map<string, ts.VariableDeclaration>
): string | undefined {
    if (!expression) {
        return undefined
    }
    if (ts.isStringLiteral(expression)) {
        return expression.text
    }
    if (ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression) || ts.isTypeAssertionExpression(expression)) {
        return resolveStringLiteral(expression.expression, declarations)
    }
    if (ts.isIdentifier(expression)) {
        const initializer = declarations.get(expression.text)?.initializer
        return initializer && ts.isStringLiteral(initializer) ? initializer.text : undefined
    }
    return undefined
}

/**
 * 从声明语句生成空值。
 * @param declaration 变量声明
 * @returns 空值代码与类型
 */
function getFallbackFromExpression(
    expression: ts.Expression | undefined,
    declarations: Map<string, ts.VariableDeclaration>
): ExportFallback {
    if (!expression) {
        return { code: "undefined", kind: "undefined" }
    }

    if (ts.isParenthesizedExpression(expression)) {
        return getFallbackFromExpression(expression.expression, declarations)
    }

    if (ts.isAsExpression(expression) || ts.isTypeAssertionExpression(expression)) {
        return getFallbackFromExpression(expression.expression, declarations)
    }

    const isSatisfiesExpression = (
        ts as typeof ts & {
            isSatisfiesExpression?: (node: ts.Node) => node is ts.SatisfiesExpression
        }
    ).isSatisfiesExpression

    if (isSatisfiesExpression?.(expression)) {
        return getFallbackFromExpression(expression.expression, declarations)
    }

    if (ts.isArrayLiteralExpression(expression)) {
        return { code: "[]", kind: "array" }
    }

    if (ts.isObjectLiteralExpression(expression)) {
        return { code: "{}", kind: "object" }
    }

    if (ts.isNewExpression(expression) && ts.isIdentifier(expression.expression) && expression.expression.text === "Map") {
        return { code: "new Map()", kind: "map" }
    }

    if (ts.isCallExpression(expression)) {
        // 非记录型导出的整体门限：`applyVersionGateToValue(raw, empty, "1.8")`
        if (ts.isIdentifier(expression.expression) && expression.expression.text === "applyVersionGateToValue") {
            const nested = getFallbackFromExpression(expression.arguments[0], declarations)
            const version = resolveStringLiteral(expression.arguments[2], declarations)
            return version ? { ...nested, version } : nested
        }

        if (ts.isPropertyAccessExpression(expression.expression) && expression.expression.name.text === "map") {
            return { code: "[]", kind: "array" }
        }

        if (expression.arguments[0]) {
            const nested = getFallbackFromExpression(expression.arguments[0] as ts.Expression, declarations)
            if (nested.kind !== "undefined") {
                return nested
            }
        }

        if (ts.isIdentifier(expression.expression)) {
            const nested = getFallbackFromExpression(declarations.get(expression.expression.text)?.initializer, declarations)
            if (nested.kind !== "undefined") {
                return nested
            }
        }
    }

    if (ts.isIdentifier(expression)) {
        const declaration = declarations.get(expression.text)
        return getFallbackFromExpression(declaration?.initializer, declarations)
    }

    return { code: "undefined", kind: "undefined" }
}

/**
 * 提取顶层导出初始化语句。
 * @param sourcePath 源文件路径
 * @returns 导出与空值策略
 */
function collectExportFallbacks(sourcePath: string): Map<string, ExportFallback> {
    const source = fs.readFileSync(sourcePath, "utf8")
    const fallbacks = new Map<string, ExportFallback>()
    const declarations = new Map<string, ts.VariableDeclaration>()

    const sourceFile = ts.createSourceFile(sourcePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS)

    for (const statement of sourceFile.statements) {
        if (!ts.isVariableStatement(statement)) {
            continue
        }

        for (const declaration of statement.declarationList.declarations) {
            if (!ts.isIdentifier(declaration.name)) {
                continue
            }

            declarations.set(declaration.name.text, declaration)
            if (statement.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword)) {
                const exportName = declaration.name.text
                fallbacks.set(exportName, getFallbackFromExpression(declaration.initializer, declarations))
            }
        }
    }

    for (const statement of sourceFile.statements) {
        if (!ts.isExportAssignment(statement) || statement.isExportEquals) {
            continue
        }

        const fallback = getFallbackFromExpression(statement.expression, declarations)
        if (fallback.kind === "undefined" && ts.isCallExpression(statement.expression) && statement.expression.arguments[0]) {
            const nested = getFallbackFromExpression(statement.expression.arguments[0] as ts.Expression, declarations)
            if (nested.kind !== "undefined") {
                fallbacks.set("default", nested)
                continue
            }
        }
        fallbacks.set("default", fallback)
    }

    return fallbacks
}

/**
 * 生成数据包壳模块代码。
 * @param sourcePath 源文件路径
 * @returns 重写后的模块代码，未命中时返回 null
 */
export function rewriteDataPackModule(sourcePath: string): string | null {
    const fileName = path.basename(sourcePath)
    if (!DATA_PACK_MODULES.has(fileName)) {
        return null
    }

    const moduleKey = path.relative(resolveDataPackDir(), sourcePath).replaceAll(path.sep, "/").replace(/\.ts$/, "")
    const source = fs.readFileSync(sourcePath, "utf8")
    const hasDefaultExport = /export\s+default\b/.test(source)
    const namedExports = [...source.matchAll(/export\s+(const|function|enum|class)\s+([A-Za-z0-9_]+)/g)]
        .map(match => match[2])
        .filter(Boolean)
    const exportNames = [...new Set([...namedExports, ...(hasDefaultExport ? ["default"] : [])])]
    const fallbacks = collectExportFallbacks(sourcePath)

    const lines = [
        `import { registerDataPackBinding } from "@/utils/data-pack/data-pack-bridge"`,
        `import { syncDataPackModuleBindings } from "@/utils/data-pack/data-pack"`,
        "",
    ]

    for (const exportName of exportNames) {
        if (exportName === "default") {
            const fallback = fallbacks.get("default") ?? { code: "undefined", kind: "undefined" }
            const versionArg = fallback.version ? `, ${JSON.stringify(fallback.version)}` : ""
            lines.push(`export let defaultExport = ${fallback.code}`)
            lines.push(
                `registerDataPackBinding(${JSON.stringify(moduleKey)}, "default", ${JSON.stringify(fallback.kind)}, value => { defaultExport = value as typeof defaultExport }${versionArg})`
            )
            continue
        }
        const fallback = fallbacks.get(exportName) ?? { code: "undefined", kind: "undefined" }
        const versionArg = fallback.version ? `, ${JSON.stringify(fallback.version)}` : ""
        lines.push(`export let ${exportName} = ${fallback.code}`)
        lines.push(
            `registerDataPackBinding(${JSON.stringify(moduleKey)}, ${JSON.stringify(exportName)}, ${JSON.stringify(fallback.kind)}, value => { ${exportName} = value as typeof ${exportName} }${versionArg})`
        )
    }

    lines.push("")
    lines.push(`await syncDataPackModuleBindings(${JSON.stringify(moduleKey)})`)

    lines.push("")
    if (exportNames.includes("default")) {
        lines.push("export { defaultExport as default }")
    }
    return lines.join("\n")
}

/**
 * 创建数据包重写插件。
 * @returns Vite 插件
 */
export function dataPackRewritePlugin(): Plugin {
    return {
        name: "dna-builder-data-pack-rewrite",
        enforce: "pre",
        async load(id) {
            const cleanId = id.split("?")[0]
            if (!cleanId.endsWith(".data.ts")) {
                return null
            }

            const rewritten = rewriteDataPackModule(cleanId)
            return rewritten
        },
    }
}
