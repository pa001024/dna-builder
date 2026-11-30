import { resolve } from "node:path"
import vue from "@vitejs/plugin-vue"
import { defineConfig } from "vitest/config"

export default defineConfig({
    // 插件宿主（host.ts）直接导出 .vue 组件，单测 import 链会经过它们
    plugins: [vue()],
    test: {
        setupFiles: [resolve(__dirname, "src/test/vitest-setup.ts")],
        // 124+ 文件并发 transform + import 极吃内存，封顶 4 worker（峰值约 2GB）
        maxWorkers: 4,
        // 只运行 Web 应用自身的测试；tools 的测试由仓库根 vitest.config.ts 负责，
        // node_modules、apps/server、packages、e2e 等自动排除
        include: ["src/**/*.test.ts"],
    },
    resolve: {
        alias: [
            // 数据包（packages/data）源码直引：必须排在 "@" 之前，按顺序取首个命中的前缀。
            // 精确匹配 "@/data" 指向 index.ts：Vite 8/rolldown 对目录式解析会按 package.json 的
            // main 字段（dist/index.js，源码仓不存在）接管，绕过直引源码的意图。
            { find: /^@\/data$/, replacement: resolve(__dirname, "../../packages/data/index.ts") },
            { find: "@/data", replacement: resolve(__dirname, "../../packages/data") },
            { find: "@", replacement: resolve(__dirname, "src") },
            { find: "dna-api", replacement: resolve(__dirname, "../../packages/dna-api/src/index.ts") },
            { find: "node:async_hooks", replacement: resolve(__dirname, "src/polyfills/async_hooks.ts") },
            { find: "async_hooks", replacement: resolve(__dirname, "src/polyfills/async_hooks.ts") },
        ],
    },
})
