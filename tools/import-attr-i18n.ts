#!/usr/bin/env bun
/**
 * import-attr-i18n.ts — 属性 i18n 导入的独立入口（薄包装）。
 *
 * 实现已并入 tools/import-i18n-data.ts（直读上游 Lua，TextMap 分片优先），
 * `bun importdata` 全量导入时自动执行；本入口只用于单独跑属性导入。
 *
 * 输出 public/i18n/<locale>/translation.json：
 *   1. 属性名 —— 根命名空间，键为 zh-CN 展示名。展示名按上游官方口径取
 *      （分片修正优先，如「暗属性追伤」的官方展示名是「暗属性追加伤害」，
 *      此时 zh-CN 也写根键，否则 fallback 会显示内部缩写键）。
 *      上游条目覆盖写入（唯一权威）；前端自造条目（魔灵CD 等）只补缺。
 *   2. 属性说明 —— `attrDesc` 命名空间，键为内部数据键，整体替换。
 *      读取入口：src/composables/useAttrI18n.ts。
 *
 * 用法:
 *   bun tools/import-attr-i18n.ts           # 按默认上游路径导入
 *   bun tools/import-attr-i18n.ts --check   # 只检查差异，不写文件（有差异时退出码 1）
 *   bun importdata -f attr                  # 等价入口（走 importdata 的模块过滤）
 */

import { importAttrI18n } from "./import-i18n-data"

async function main() {
    const check = process.argv.includes("--check")
    const result = await importAttrI18n({ check })

    if (check) {
        if (result.changedFiles.length === 0) {
            console.log("✓ 翻译文件已是最新，无需更新")
            return
        }
        console.log(`✗ 有 ${result.changedFiles.length} 个翻译文件需要更新：`)
        for (const file of result.changedFiles) {
            console.log(`- ${file}`)
        }
        process.exit(1)
    }

    console.log(`已更新 ${result.changedFiles.length} 个文件（写入属性名 ${result.writtenNameCount} 条）`)
    for (const file of result.changedFiles) {
        console.log(`- ${file}`)
    }
}

main().catch(error => {
    console.error(error)
    process.exit(1)
})
