import fs from "node:fs"
import { resolve } from "node:path"
import tailwindcss from "@tailwindcss/vite"
import vue from "@vitejs/plugin-vue"
import vueJsx from "@vitejs/plugin-vue-jsx"
import RekaResolver from "reka-ui/resolver"
// @ts-expect-error
import graphqlTag from "rollup-plugin-graphql-tag"
import Component from "unplugin-vue-components/vite"
import { defineConfig } from "vite"
import { chunkSplitPlugin } from "vite-plugin-chunk-split"
import { VitePWA } from "vite-plugin-pwa"
import { i18nHmrPlugin } from "./src/i18n-hmr-plugin"
import { dataPackRewritePlugin } from "./src/utils/data-pack/data-pack-rewrite-plugin"

const host = process.env.TAURI_DEV_HOST
const isAppBuild = process.env.DNA_BUILDER_APP_BUILD === "1"
const isDisableRewrite = process.env.DISABLE_REWRITE === "1"
/** 每次构建唯一：注册 sw.js 时带在 URL 上，绕过 CDN 对 SW 脚本的缓存 */
const buildId = Date.now().toString(36)
/** workspace 根：apps/web 之外的数据包与 pnpm 依赖都在这里 */
const workspaceRoot = resolve(__dirname, "../..")

/**
 * 从构建产物中剔除 public/imgs 资源。
 */
function stripPublicImgsPlugin(): import("vite").Plugin {
    let outDir = resolve(__dirname, "dist")

    return {
        name: "dna-builder-strip-public-imgs",
        configResolved(config) {
            outDir = resolve(config.root, config.build.outDir)
        },
        closeBundle() {
            fs.rmSync(resolve(outDir, "imgs"), { recursive: true, force: true })
        },
    }
}

// https://vite.dev/config/
export default defineConfig(async () => ({
    test: {
        includeSource: ["src/**/*.{js,ts}"],
    },
    define: {
        "import.meta.vitest": "undefined",
        __APP_BUILD__: JSON.stringify(isAppBuild),
        __WEB_BUILD__: JSON.stringify(!isAppBuild),
        __BUILD_ID__: JSON.stringify(buildId),
    },
    resolve: {
        alias: [
            // 数据包（packages/data）源码直引：必须排在 "@" 之前，Vite 按顺序取首个命中的前缀。
            // 精确匹配 "@/data" 指向 index.ts：目录式解析会被 rolldown 按 package.json 的
            // main 字段（dist/index.js，源码仓不存在）接管，绕过本条别名直引源码的意图。
            { find: /^@\/data$/, replacement: resolve(workspaceRoot, "packages/data/index.ts") },
            { find: "@/data", replacement: resolve(workspaceRoot, "packages/data") },
            { find: "@", replacement: resolve(__dirname, "src") },
            // "dna-api": resolve(__dirname, "../../packages/dna-api/src/index.ts"),
            { find: "node:async_hooks", replacement: resolve(__dirname, "src/polyfills/async_hooks.ts") },
            { find: "async_hooks", replacement: resolve(__dirname, "src/polyfills/async_hooks.ts") },
        ],
    },
    plugins: [
        ...(isAppBuild ? [stripPublicImgsPlugin()] : []),
        i18nHmrPlugin(),
        // 仅在构建时启用数据包重写插件，dev 启动（command 为 serve）时直接使用源码数据模块
        ...(!isDisableRewrite ? [dataPackRewritePlugin()] : []),
        vue({
            template: {
                // 模板注释不进产物：默认值取自 compiler 的构建模式（prod 关、dev 开），
                // 而 SSG 预渲染跑在 middlewareMode 开发服务器里，走的是 dev 编译器，
                // 不显式关掉的话 dist/*/index.html 里会留下一堆 <!-- 中文说明 -->。
                compilerOptions: {
                    comments: false,
                },
            },
        }),
        vueJsx(),
        tailwindcss(),
        Component({
            dts: "./src/components.d.ts",
            resolvers: [RekaResolver()],
        }),
        chunkSplitPlugin({
            strategy: "default",
            customSplitting: {
                // DNA/DB 两类页面存在交叉依赖，拆成独立 chunk 容易形成循环引用，统一合并到同一块避免闭环
                // db: [/src\/views\/DB/],
            },
        }),
        graphqlTag({
            include: ["src/**/*.{vue,js,ts}"],
        }),
        VitePWA({
            registerType: "autoUpdate",
            // 注册逻辑在 main.ts 里手写（需要给 sw.js 加构建号查询参数），禁止插件再注入一份
            injectRegister: false,
            includeAssets: [],
            includeManifestIcons: false,
            manifest: {
                name: "DNA Builder",
                short_name: "DNA Builder",
                description: "A character builder and damage calculator for Duet Night Abyss",
                theme_color: "#ffffff",
                icons: [
                    {
                        src: "app-icon.png",
                        sizes: "192x192",
                        type: "image/png",
                    },
                    {
                        src: "app-icon.png",
                        sizes: "512x512",
                        type: "image/png",
                    },
                    {
                        src: "app-icon.png",
                        sizes: "512x512",
                        type: "image/png",
                        purpose: "any maskable",
                    },
                ],
            },
            workbox: {
                // 只预缓存一个稳定的小文件：预缓存全量产物会让每次发版重下约 40MB，
                // 且新 SW 激活时会清掉旧 chunk，仍开着旧页面的标签页随后加载懒模块就会白屏。
                // 保留一条清单也为了让生成器输出 cleanupOutdatedCaches()，清掉旧版留下的全量缓存。
                globPatterns: ["manifest.webmanifest"],
                // 关闭导航回退：导航交给下面的 NetworkFirst，在线时永远拿到最新 index.html
                navigateFallback: undefined,
                skipWaiting: true,
                clientsClaim: true,
                runtimeCaching: [
                    {
                        // 页面导航：优先网络（发版后立即生效），断网时回退到最近一次访问的 HTML
                        urlPattern: ({ request, url }) =>
                            request.mode === "navigate" && !url.pathname.startsWith("/api") && !url.pathname.startsWith("/graphql"),
                        handler: "NetworkFirst",
                        options: {
                            cacheName: "page-cache",
                            networkTimeoutSeconds: 3,
                            expiration: {
                                maxEntries: 30,
                                maxAgeSeconds: 60 * 60 * 24 * 7,
                            },
                        },
                    },
                    {
                        // 构建产物文件名带内容哈希，同一 URL 的内容不会变：按需缓存，
                        // 且不随版本清理，旧页面的旧 chunk 仍能命中，避免发版后白屏
                        urlPattern: ({ url }) => url.pathname.startsWith("/assets/"),
                        handler: "CacheFirst",
                        options: {
                            cacheName: "assets-cache",
                            expiration: {
                                maxEntries: 600,
                                maxAgeSeconds: 60 * 60 * 24 * 30,
                            },
                            cacheableResponse: {
                                statuses: [200],
                            },
                        },
                    },
                    {
                        urlPattern: /\.json$/,
                        handler: "StaleWhileRevalidate",
                        options: {
                            cacheName: "res-cache",
                            expiration: {
                                maxEntries: 60,
                                maxAgeSeconds: 60 * 60 * 24 * 30,
                            },
                        },
                    },
                    {
                        urlPattern: /\.(?:png|jpg|jpeg|svg|gif|webp|avif)$/,
                        handler: "CacheFirst",
                        options: {
                            cacheName: "image-cache",
                            expiration: {
                                maxEntries: 60,
                                maxAgeSeconds: 60 * 60 * 24 * 30,
                            },
                        },
                    },
                ],
            },
        }),
    ],
    // 这些依赖只被懒加载 chunk 首次引入：它们由 unplugin-vue-components 自动注册的组件
    // （DNAGameInfo、CharHPCurve、GameSimulator、CodeEditor、ResourceTreeGraph、Sidebar 等）在运行时才带入，
    // Vite 启动时的依赖扫描器无法跟踪这种插件注入的 import，会在用户首次进入对应页面时才"新发现"依赖，
    // 触发 "optimized dependencies changed. reloading page" 整页刷新。
    // 这里显式预声明，让它们从启动时就进入预构建缓存（node_modules/.vite），避免进页面被强制 reload。
    optimizeDeps: {
        // jSquash 的 wasm 胶水层用 import.meta.url 定位 .wasm，经 esbuild 预构建后路径会失效，保持原样交给 Vite 处理
        exclude: ["@jsquash/webp"],
        include: [
            "html-to-image",
            "echarts",
            "three",
            "@antv/g",
            "@antv/g6",
            "@codemirror/commands",
            "@codemirror/lang-javascript",
            "@codemirror/language",
            "@codemirror/state",
            "@codemirror/view",
            "@lezer/highlight",
            "gsap",
            "js-ini",
            "@tauri-apps/plugin-updater",
            "@tauri-apps/plugin-process",
            "@tauri-apps/plugin-opener",
            "@tauri-apps/api/path",
            "zod",
            "@chenglou/pretext",
            "bcryptjs",
            "lexical",
            "@lexical/plain-text",
            "@lexical/history",
            "@vue-flow/background",
            "@vue-flow/controls",
            "@vue-flow/core",
            "@vue-flow/minimap",
        ],
    },
    build: {
        rollupOptions: {
            input: {
                index: resolve(__dirname, "index.html"),
                login: resolve(__dirname, "login_jjj.html"),
            },
        },
    },

    // Worker 子构建默认不带任何用户插件（Vite 8 起 worker.plugins 是唯一入口），
    // 不配的话数据包重写不生效，worker 会把全量游戏数据原样打进产物——既是内存放大器，
    // 也是「worker 永远用打包时点旧数据」的正确性缺陷。这里让 worker 与主构建同口径：
    // 数据模块编译成空壳，运行时各自从 OPFS / IndexedDB 水合（dev 下 worker 本来就走这条路）。
    // 重写产物带 top-level await，必须配 es 格式（iife 不支持）；
    // 本仓库所有 new Worker 调用点本来就显式传 { type: "module" }，新增 worker 也必须带。
    worker: {
        format: "es",
        plugins: () => [...(!isDisableRewrite ? [dataPackRewritePlugin()] : [])],
    },

    // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
    //
    // 1. prevent Vite from obscuring rust errors
    clearScreen: false,
    // 2. tauri expects a fixed port, fail if that port is not available
    css: {
        preprocessorOptions: {
            less: {
                javascriptEnabled: true,
            },
        },
    },
    server: {
        port: 1420,
        strictPort: true,
        host: host || false,
        hmr: host
            ? {
                  protocol: "ws",
                  host,
                  port: 1421,
              }
            : undefined,
        proxy: {
            // 代理API请求到后端服务器
            "/api/v1": {
                target: "http://localhost:8887",
                changeOrigin: true,
                secure: false,
            },
        },
        // "@/data" 别名指向 workspace 根下的 packages/data（项目根之外），必须显式放行；
        // pnpm 提升的依赖（@jsquash/webp）位于根 node_modules，其 wasm 通过 /@fs 直出也要放行
        fs: {
            allow: [".", resolve(workspaceRoot, "packages"), resolve(workspaceRoot, "node_modules")],
        },
        middlewareMode: false,
        configureServer(server: {
            middlewares: {
                use: (arg0: string, arg1: { (req: any, res: any, next: any): void; (req: any, res: any, next: any): void }) => void
            }
        }) {
            /**
             * 统一的 mock 静态资源服务：`/mock/<子目录>/<文件>` 映射到 `apps/web/mock/<子目录>/<文件>`。
             *
             * 数据包、插件、3D 模型都走这一条，新增 mock 目录不必再写一遍中间件。
             * 访问目录时按各子目录的默认入口文件返回（`/` → 该目录的索引）。
             */
            const MOCK_DEFAULT_FILES: Record<string, string> = {
                plugins: "plugins.json",
                "data-pack": "versions.json",
                models: "manifest.json",
                "imgs-pack": "versions.json",
            }
            const MOCK_CONTENT_TYPES: Record<string, string> = {
                ".json": "application/json; charset=utf-8",
                ".zip": "application/zip",
                ".glb": "model/gltf-binary",
                ".webp": "image/webp",
                ".png": "image/png",
            }
            server.middlewares.use((req, res, next) => {
                const url = decodeURIComponent((req.url || "/").split("?")[0])
                // 只接管 /mock/<白名单子目录>/...；其余请求原样放行
                if (!url.startsWith("/mock/")) {
                    next()
                    return
                }
                const [group, ...rest] = url.slice("/mock/".length).split("/")
                if (!group || !Object.hasOwn(MOCK_DEFAULT_FILES, group)) {
                    next()
                    return
                }
                const rootDir = resolve(__dirname, "mock", group)
                const segments = rest.filter(Boolean)
                // 目录请求（无文件名）落到该子目录的入口文件，避免被 SPA fallback 抢走
                if (!segments.length) {
                    const entry = MOCK_DEFAULT_FILES[group]
                    res.statusCode = 302
                    res.setHeader("Location", `/mock/${group}/${entry}`)
                    res.end()
                    return
                }
                const relative = segments.join("/")
                const absPath = resolve(rootDir, relative)
                if (!absPath.startsWith(rootDir)) {
                    res.statusCode = 403
                    res.end("Forbidden")
                    return
                }
                fs.readFile(absPath, (error, buffer) => {
                    if (error) {
                        next()
                        return
                    }
                    const extension = absPath.slice(absPath.lastIndexOf("."))
                    res.statusCode = 200
                    const contentType = MOCK_CONTENT_TYPES[extension]
                    if (contentType) res.setHeader("Content-Type", contentType)
                    res.end(buffer)
                })
            })
        },
        watch: {
            // 3. tell Vite to ignore watching `src-tauri`
            ignored: [
                "**/src-tauri/**",
                "**/*.md",
                "**/*.test.ts",
                "**/mcp_server/**",
                "**/server/**",
                "**/sdk/**",
                "**/.tmp/**",
                "**/.agents/**",
                "**/tools/**",
                // "**/packages/**",
                // ...
            ],
        },
    },
}))
