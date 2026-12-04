# 构建与预渲染

AGENTS.md 的细节展开，覆盖「增量 lint」与「SSG 预渲染」两套机制。命令本身见 AGENTS.md。

## 增量 lint（`pnpm lint`）

`pnpm lint` = `bun tools/incremental-lint.ts`。设计规格与实施记录见
[incremental-lint-checker-spec.md](incremental-lint-checker-spec.md)。

- 无改动直接跳过；
- 有改动时 Biome 只跑改动文件；
- 类型检查由 **tsc-rs**（TypeScript 7 原生编译器的 Rust 移植，`devDependencies` 的 `tsc-rs` 包）
  完成，再按增量口径**过滤展示**：只展示「改动文件 + 依赖它们的下游文件」（反向依赖
  闭包）的诊断；上游依赖的错误在它们各自被改的那次已经展示过。`.vue` 文件经 `tsc-rs-vue-mapper`
 （`file:tools/vue-mapper`，content-mapper 插件，用 @vue/language-core 与 vue-tsc 相同的 codegen
  展开虚拟代码，诊断位置映射回原文件）参与检查。数据文件（`packages/data/d/` 下 `*.data.ts`，约 70MB）
  按「值变 / 类型变」二分处理：改动后重跑 `ts.transpileDeclaration` 求声明哈希，不变即类型未变；
  未改动的数据文件由 `tsc-rs-data-mapper`（`file:tools/data-mapper`，零依赖，按 manifest 用缓存
  `.d.ts` 覆盖内容）替代真实源码进 program，下游视图不变；改动过的数据文件本轮仍以真实源码参诊
  （体语义错误可见），只在声明哈希变化时才把下游带入根集合。纯值变走最小 program 快径
  （改动文件 + 工程 `.d.ts`，`components.d.ts` 除外；闭包含 `.vue` / 源文件全局声明 / `window` 引用
  时退回全量）：实测单文件值变约 1.2s，其中 tsc-rs 仅 0.4s。声明缓存在 `.tmp/lint-data-decls/`
 （按 mtime+size 寻址，声明哈希另存比对），失败运行不落盘不回收；`lint:full` 仍以真实源码全量兜底。临时 tsconfig（剥离 TS 7 已移除的 `baseUrl` / `esModuleInterop`，挂上
  contentMappers，include / paths 等相对路径转绝对）按 PID 生成在 `.tmp/tsc-rs-check/` 下
  （git 忽略区，不污染跟踪文件），运行结束即删，崩溃残留按「属主进程已死且超 10 分钟」清理；
  二进制路径可用 `TSC_RS_BIN` 环境变量覆盖；
  - 环境声明文件的**全局类型面变更**时展示全部诊断（不再是 40s 的自研全量，就是同一次 tsc-rs
    运行去掉过滤），影响面过半同理。全局类型面按哈希判定（GraphNode.ambientHash：
    `.d.ts` 为全文哈希，普通源文件为其 `declare global/module` 块文本的 sha1）——只含 window.*
    声明扩充的普通源文件（如 CharBuildView.vue、store/db.ts）改到声明以外的代码不算变更，仍走增量；
- mtime 指纹与依赖图缓存在 `.tmp/lint-cache.json`，**仅检查通过才写入**。文件集 = tsconfig include
  内的文件 **+ 数据文件**（它们被 tsconfig exclude，但通过 import 参与 program——旧版只改数据文件时
  类型检查会被整体跳过、下游类型陈旧，现版本已修复：数据文件改动会真查并传播到全部引用方）
  **+ tools 下的 .ts**（仓库级脚本，见下）；
- **tools program**：`tools/**/*.ts` 不进 Web program（口径不同：根 tsconfig 的 `types: ["bun-types"]`、
  lib ESNext 无 DOM），任一 tools 文件的 import 前向闭包命中改动路径时与主 program **并行**检查
  （约 4s，与主 program 的 10s 重叠）。只挂 data-mapper、不挂 vue-mapper——依赖链里的 `.vue` 无法解析
  是已知弱化（`tools/agent-exec.ts` 引 web 模块的类型面弱化），换来 tools program 不付 vue codegen
  成本。诊断只展示 `tools/` 根文件：主 program 排除 `tools/` 前缀（data 测试会 import tools 把它们
  带进主 program 闭包，但没有 bun-types 时全是假错误），tools program 排除其闭包内 web/data 的范围外
  噪音（无 DOM lib 口径下的必然产物，那些文件由主 program 负责）。纯数据值变的最小快径不触发
  tools 检查（类型面不变）。临时配置 `tsconfig.tools.<pid>.json` 与主配置同目录同生命周期；
  根 `tsconfig.json` 已进指纹清单，改它会整体失效缓存；
- `--full` / `pnpm lint:full` 走真 vue-tsc CLI 全量（不裁剪任何文件），是唯一覆盖数据体错误检查的
  最终真相；`pnpm lint:tsc` 只跑真 vue-tsc 类型检查（调试/对比用）。

典型耗时：无改动 0.5s 跳过；纯数据值变约 1.2s（最小 program，tsc-rs 仅 0.4s）；冷缓存全量约 13s
（含 66 文件声明重生成 + tsc-rs 约 10s），不再有 35~40s 的数据文件/环境声明慢路径；其它单文件增量
约 11~13s（下限即 tsc-rs 全量检查时间）。注意引擎是 TypeScript 7.1 而非 vue-tsc 的 TS 5.9，诊断不完全相同：夹具级
（script 错误、模板变量、跨文件 props）与 vue-tsc 逐条一致；400 文件实测中约 11 条是真实模板
bug（新 codegen 下 vue-tsc 同样报出，旧 pin 漏报），约 26 条是 TS7 严格度诊断。无原文位置的
虚拟合成区诊断（host 注记 `has no corresponding location in the original file`，行号常越界）
一律隐藏（`isVirtualOnlyDiagnostic`，vue-tsc 实际也不展示这类诊断），`--verbose` 下只报数量；
`lint:full` 仍是兜底真相。全局指令的类型注册放在 `apps/web/src/types/global-directives.d.ts`
（`declare module "vue"` 增补 `GlobalDirectives`；文件必须含顶层 `export {}` 使其成为模块，
否则会遮蔽整个 vue 模块。另注意不能在增补内部 `import("vue")` 自引用，同理致命）。
输出解析、根过滤、虚拟诊断识别与 tools program 相关纯函数（`computeToolsAffected` /
`prepareToolsTscRsConfig`）的单测在 `tools/tsc-rs-output.test.ts`。

## SSG 预渲染（仅网页版）

`pnpm build` 在 vite build 之后会跑 `node tools/ssg.mjs`：用 Vite 的 SSR 模块加载器
（middlewareMode 开发服务器 + `ssrLoadModule` 载入 `apps/web/src/ssr/entry-server.ts`）把主要路由渲染成静态
HTML，写成 `dist/<route>/index.html` 并注入各自的 title / description / canonical / og 标签。

- 客户端**不做 hydration**：静态标记只服务爬虫与首屏，`main.ts` 挂载时会整体替换 `#app` 的内容。
  预渲染时没有 `navigator`，页面要保证「无浏览器环境也能渲染出可看的静态版本」。
- 只有页面级兼容改动需要留意：新增页面若要在 node 侧渲染，setup 阶段不要直接操作 DOM。
- 桌面端构建（`DNA_BUILDER_APP_BUILD=1`）自动跳过；`DNA_SSG_SKIP=1` 手动跳过；
  `pnpm ssg` 可单独重跑，`node tools/ssg.mjs --only=/download` 只重跑一个路由（调样式时很方便）。
- 新增需要被搜索引擎收录的页面：把它加进 `tools/ssg.mjs` 的 `PAGES`（含 SEO 文案）。
- 单个路由渲染失败只会退化成「SEO 头 + 空 `#app`」的 SPA 外壳并在日志里告警，不会中断构建。

## Service Worker（网页版）

`sw.js` 由 vite-plugin-pwa 生成，**不做整站预缓存**，策略见 `apps/web/vite.config.ts` 的 `workbox`：

- 预缓存只有 `manifest.webmanifest` 一条（让生成器输出 `cleanupOutdatedCaches()`，清掉旧版留下的全量预缓存）；
- 导航请求 `NetworkFirst`（`page-cache`）：在线永远取最新 `index.html`，发版后立即生效；
- `/assets/` 产物 `CacheFirst`（`assets-cache`，600 条 / 30 天）：文件名带内容哈希，URL 与内容一一对应，
  不随版本清理——旧标签页的旧 chunk 仍能命中，避免新 SW 激活清缓存后白屏；
- JSON 走 `StaleWhileRevalidate`（`res-cache`），图片 `CacheFirst`（`image-cache`）。

不要改回 `globPatterns: ["**/*.{js,css,html,json}"]`：那会让每次发版重下约 37MB（529 条，含两个 10MB worker），
并且新 SW 激活时会清掉旧 chunk，仍开着旧页面的标签页随后加载懒模块就会白屏。

线上 `sw.js` 的响应头允许 Cloudflare 缓存 4 小时，所以注册 URL 带构建号（`main.ts` 的 `__BUILD_ID__`，
vite.config.ts 注入），`injectRegister: false` 且由 `main.ts` 手工注册。
`main.ts` 另监听 `vite:preloadError`：懒加载 chunk 404 时整页刷新一次（10 秒内不重复），兜住发版窗口。

## Vercel 部署

仓库根的 `vercel.json` 固定 monorepo 的构建口径：构建命令 `pnpm --filter dna-builder-web build:vercel`，
输出目录 `apps/web/dist`，其余路径 rewrite 到 `/index.html`（网页版用的是 history 路由，深链需要回退）。

Vercel Standard 构建机只有 8 GB 内存。2026-11 迁移到 **Vite 8（rolldown）** 之前，rollup(esbuild)
管线的 transform 阶段峰值 RSS 约 7.1 GB（6300+ 模块 × JS 端 AST，数据文件还在三个 worker 子构建里
重复处理），先顶穿 V8 堆、再被内核 OOM kill——表现是部署日志里先出现 `STATIC_BUILD_NO_OUT_DIR`，
下面才附带 "Out of Memory" 报告，`dist` 根本没生成。rolldown 把模块图挪进 Rust 原生内存后，
峰值降到约 5 GB（V8 堆实际只用 ~1 GB，堆上限不再是瓶颈）、构建时间从 3m12s 降到 42s。
`build` 脚本的 `--max-old-space-size` 现在只是保险丝，不是容量规划依据。

两条 rolldown/rollup 的解析差异，改动别名时别退回：

- `@/data` 精确匹配必须指向 `packages/data/index.ts`（`vite.config.ts` 与 `vitest.config.ts` 各有一份）。
  目录式解析在 rolldown 下会按 package.json 的 `main` 字段（`dist/index.js`，源码仓不构建产物）接管，
  dev/test 解析失败、build 直接报错。
- Vite 8 起 `worker.plugins` 是函数形式，且用户插件**默认不进 worker 子构建**：不给
  `worker.plugins` 的话数据包重写对 worker 不生效，worker 产物会把全量游戏数据原样打包进去
  （内存放大器 + 「worker 永远用打包时点旧数据」的正确性缺陷）。`vite.config.ts` 的 `worker`
  段已把 `dataPackRewritePlugin()` 显式挂进 worker 子构建，与主构建同口径——**改动
  `worker.plugins` 时不能丢掉这一项**。worker 产物因此必须是 es 格式（重写产物带
  top-level await，iife 不支持），仓库里所有 `new Worker` 调用点都显式传 `{ type: "module" }`，
  新增 worker 也必须带。
  `Calc.worker` 的唯一入口是 `apps/web/src/utils/calc-worker-entry.ts`（构筑求值 / 收益 / 自动配装 /
  升华装备生成 / 装备词条收益共用）；不要再为自动配装、生成器或装备收益单开 worker，
  否则会再复制一份构筑依赖与数据水合开销。

`vite-plugin-chunk-split` 自 2023 年起停更，rolldown 里 function-form `manualChunks` 属于
deprecated-but-working；后续应迁到 rolldown 原生 `codeSplitting`/`advancedChunks`。

## 前端构建的数据包改写（动手前必读）

## 桌面端版本同步（Tauri）

`apps/web/package.json` 里所有 `@tauri-apps/*` 依赖都用 `~` 钉住 minor：Tauri CLI 要求 JS 包与
Rust crate 的 major/minor 一致（见 `apps/web/src-tauri/Cargo.lock`），`^` 会在全新安装时浮到新 minor
直接导致 `tauri dev/build` 报 version mismatched。升级任一端时两端一起升。

`apps/web/src-tauri/Cargo.toml` 引用的 workspace 外部 crate 用相对仓库根的路径
（如 `mcp_server = { path = "../../../crates/mcp_server" }`）；移动 src-tauri 后若 cargo 报旧绝对路径，
是 `target/` 里指纹缓存中毒，`cd apps/web/src-tauri && cargo clean -p <包名>` 后重查即可（别整目录删）。

`pnpm build` 会启用 `apps/web/src/utils/data-pack/data-pack-rewrite-plugin.ts`，把 `packages/data/d/**/*.data.ts` 的导出改写成
**空 fallback + 运行时水合回填的活绑定**：生产环境里数据来自数据包（IndexedDB/OPFS），未安装数据包时
这些模块是空的。由此有两条硬约束：

- **水合按 realm 独立**：Worker 与主线程各有各的模块图，水合不跨线程。生产构建里 worker 子构建同样挂
  数据包重写插件（见上节 `worker.plugins`），带数据的 worker（构筑 worker / 沙箱 worker）在加载期自行从
  OPFS / IndexedDB 水合，与 dev 行为一致。**换数据包后主线程水合不会波及已在运行的 worker**：
  worker 单例必须在主线程水合回调里重建（`calc-worker.ts` / `code-sandbox.ts` 已注册
  `registerDataPackHydrationCallback` → 重置），新增的长驻数据 worker 同样要挂这个回调。
  注意 RAG 的语料通道有意不同：rag worker 不读数据模块，语料由主线程切好传入（见 `rag.md`），
  因为索引一份就够、且切块依赖主线程的语言选择，别把这条退化成「worker 不能碰数据」。
- **TLA 期间投递的消息会被静默丢弃**：worker 模块求值挂起在跨宏任务的 top-level await 上
  （水合读 OPFS / IndexedDB 即是）时，事件循环照常运转，期间到达的 message 事件会派发——
  而真正的 `onmessage` 还没装上，消息就此蒸发（Chromium 实测复现：宏任务 TLA 丢消息，
  纯微任务 TLA 与无 TLA 不丢；与规范直觉相悖，不要再浪费时间去「证明它在排队」）。
  带数据水合的 worker 必须走 `packages/data/worker-message-buffer.ts`：
  入口第一个 import 它（零依赖、求值不挂起，第一时间挂上缓冲 onmessage），
  收尾用 `installWorkerMessageHandler(...)` 替代 `self.onmessage = ...`
  （缓冲消息在处理器安装后以微任务冲刷，保证落到最终处理器而不是级联中间被覆盖的那个）。
  `calc-worker-entry.ts` 与 `Calc.worker` 已接入；凡新增「加载期有跨宏任务 TLA」的 worker 都必须照此办理，
  要么就宿主侧等 worker 主动报 ready 再投递（`LevelUpCalculator` 的现成做法）。
- **桌面端/网页端都要能"无数据"降级**：新功能不要在模块求值期就假设数据非空。

## e2e 与数据包（ego-browser-test）

ego lite 用真实浏览器 profile，TaskSpace 之间共享同一 profile 的 localhost:1420 存储（localStorage / IndexedDB）。没有数据包时页面数据为空，数据页会停在加载态。两种应对方式，按需选：

- **装一次、反复用**：在页面内 `const pack = await import("/src/utils/data-pack/data-pack.ts"); await pack.downloadDataPack()`。
  dev 的包基址是 `/mock/data-pack`，不联网也能装；写进 ego lite 当前 profile 的 localhost:1420 存储，之后重新导航即有水合后的数据。
  这会改用户 ego lite profile 的本地开发域存储，只在明确的本地测试环境执行。
- **页面内直接调用应用模块**：`await import("/src/utils/xxx.ts")` —— Vite 按解析后的 URL 去重模块实例，
  拿到的是应用正在用的同一份单例。**不要为了测试往产品代码里加 `window.__debug` 之类的钩子。**

