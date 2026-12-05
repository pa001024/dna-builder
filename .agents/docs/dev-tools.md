# Dev Tools（tools/ 脚本明细）

AGENTS.md 只列命令，这里是每个脚本的用途、输入输出与注意事项。

## i18n

统一 CLI `bun i18n`（= `bun tools/i18n.ts`，取代旧的 `tools/i18n-tool.ts` 与 `tools/i18n-check.ts`）：

- `bun i18n add <key> [语言参数…]` — 插入或覆盖翻译。语言参数用短名
  （`-cn/-en/-jp/-ja/-kr/-ko/-fr/-tw`），别名见 `bun i18n langs`；未指定的语言不写入，运行期回落 zh-CN。
  key 含 `.` 时按嵌套命名空间写入，`--flat` 强制顶层，`--dry-run` 只预览。
  **新增文案默认补齐 6 种语言、每种用自己的语言书写**；命令结束按实际文件内容检查，
  缺语言时输出 `⚠ warning`（只改一门译文、文件本就齐全时不误报）。
- `bun i18n get <key> [--lang cn,en] [--json]` — 读取某键各语言的值（默认全部 6 种）。
- `bun i18n find <文本> [--lang cn,en] [--exact] [--limit N] [--json]`（`search` 同义）— 按译文反查 key，默认 6 语言大小写不敏感子串匹配。
- `bun i18n ref <查询> [--lang cn,en] [--exact] [--limit N] [--json] [--no-shard]`（`reference` 同义）—
  查上游官方文本表 TextMap：先按 TextMapId 直查，未命中再按任意语言原文检索，展示原始翻译 ID 与
  cn/en/jp/kr/fr/tc 官方译文。数据源 `Script/Datas/TextMap_I18n.lua` + `TextMap_ContentXX.lua`
  （分片优先，同上游 `src/i18n/TextMap.ts`）；上游路径取 `.env` 的 `DNA_UPSTREAM`，首次读取约 10 秒。
  取数复用 `tools/import-i18n-data.ts` 的 luaLoader（`readLuaTableRaw`，不深排序）。
- `bun i18n rm <key>` — 删除某键（所有语言）。
- `bun i18n export|import` — 导出缺失翻译到 `tools/i18n-diff.json`、导入后删除该文件。
- `bun i18n check [--json] [--locale-gap]` — 扫描代码中静态引用（`t("x")` 系列）但 zh-CN 未配置的键。
- 并发写安全：写命令自带跨进程文件锁与原子写（机制见下），多进程同时 `bun i18n add` 会按锁串行化、互不覆盖。但每条命令持锁走完整批写，批量加键仍建议一条命令带齐参数或 `&&` 串行，减少锁等待。

并发写机制（`tools/i18n-io.ts`）：写命令（`add`/`rm`/`import`/`export`）经
`withFileLock`（`.tmp/i18n.lock`，`open(wx)` 抢独占锁；持锁进程崩溃后按「PID 已退出 / 锁超龄 10 分钟 /
空锁超 5 秒」回收，回收前二次校验快照防误删他人新锁；获取后 settle 回读确认所有权，临界区可 `assertOwned()`
复核）+ `writeFileAtomic`（同目录临时文件 + rename 覆盖）。Windows 平台坑位，均已按重试处理：

- rename / unlink 在目标被并发占用时报 EPERM/EACCES/EBUSY，占用窗口实测可达上百毫秒（8 进程并发 p90 ≈ 256ms），
  重试预算 12×40ms，低于此预算会偶发失败；
- unlink 完成但句柄未放尽时文件处于 delete-pending：此时 `open(wx)` 重建可能报 EPERM 甚至 ENOENT，
  按「未抢到锁」重试而不是当致命错误（ENOENT 需父目录仍在，否则是真错误直接抛）；
- `process.kill(pid, 0)`（陈旧锁的 PID 存活判定）在目标进程处于杀软扫描期内会**同步阻塞数秒**：
  bun.exe 体积上百 MB，冷启动触发 Defender 全量扫描（首次 spawn 本身实测 3.5~4s），扫描期内
  OpenProcess 阻塞。属偶发一次性的短暂停顿，可自愈，等待方只是多等几秒，不影响正确性。

add 的完整示例（6 种语言各用自己的语言书写，不要漏、不要 6 个都填中文）：

```bash
bun i18n add setting.generative_ai \
  -cn "生成式AI" -tw "生成式AI" -en "Generative AI" -jp "生成AI" -kr "생성형 AI" -fr "IA générative"
```

## 图标

`bun tools/icon-tool.ts add|import|check|clean|list` — 管理 `apps/web/src/components/Icon.vue` 里的图标；
lint 报「icon not found」时用它。

```bash
bun icon import apps/web/public/imgs/webp/T_Tab_Season_Craft_FinalForge.webp gi:final-forge
```

`import` 接受仓库根目录相对路径或绝对路径，支持 WebP、PNG、JPEG 等 Bun 可解码的位图。
有透明背景时描摹 alpha，否则按明暗描摹（用四角推断背景是深色还是浅色）。曲边拟合为三次贝塞尔曲线，保留明显的尖角、直边、镂空与长宽比。
图标写入 `Icon.vue` 的 `24×24` viewBox，使用 `currentColor` 着色，不保留源图颜色。默认不覆盖同名图标，追加 `--force` 可重新生成。
导入后可用 `<Icon icon="gi:final-forge" />`。

## API 生成

`pnpm gen` — 由 `tools/generate-api-calls.ts` 生成 API 调用。

## 称号框（title frames）

`pnpm itf`（`bun tools/import-title-frame.ts`）— 重新生成称号框渲染数据：

- 资产**优先从 FModel 导出目录里的本地 .uasset 解码**（fmodel-cli 的 `read-file` /
  `inspect-file` / `export-tex-file`），本地没有该包时才回退到 pak（`read` / `inspect` / `export-tex`）。
  导出根目录默认按仓库同级 `dna-unpack/Fmodel/Output/Exports` 盘符无关探测，可用 `TITLE_FRAME_EXPORTS`
  （或 `DNA_UNPACK_EXPORTS`）覆盖；反编译 Lua 默认同级 `dna-unpack/lua/...`，其次上游 `Script/Datas/`（`DNA_UPSTREAM`）；
- 产物：`apps/web/src/utils/title-frame/title-frame.generated.ts`、
  `apps/web/src/utils/title-frame/title-frame-textures.json`（webp 文件名 → 游戏内包路径的清单）、
  `public/imgs/titleframe/*.webp`；
- 预览：dev server 上打开 `tools/title-frame-preview.html`（`?frames=07_1,09_1` 可缩小范围）。

贴图同名冲突：遇到冲突会改写成带父目录前缀的名字（如 `13_T_PersonalInfo_Title_13_08.webp`），
basename 与源 PNG 对不上。`tools/webp-import.ts` 会读上面那份清单，按包路径补齐这些贴图，
因此 `bun tools/webp-import.ts` 也能覆盖它们，不会误报缺失。

新客户端资源滞后（本地 pak 还没有对应 WBP，如 16_x）：直接用 FModel 把资产导出到
同级 `dna-unpack/Fmodel/Output/Exports/`（保持 `EM/Content/...` 原结构，`.uasset/.uexp/.ubulk`
齐全即可），然后跑 `pnpm itf`/`pnpm ihf`——脚本会直接从这些 .uasset 解码，**不需要再打补充包**。
**不要用 `--frames`**，它会按选中子集重写生成文件并删掉其余贴图。

## 音频（audio-import：pak 直解 FMOD bank）

`bun tools/audio-import.ts` — 从客户端 pak 直解 `.assets.bank`（元数据 `.bank` 无音频流）→ ogg，
替代 FModel 手工点选导出。语音子曲名与数据集文件名 1:1，全量同步缺失文件（只增不改）；
BGM 子曲是中文工作名，解到 `.tmp/audio-import/bgm/<bank>/` 后按映射归档，`--match-existing` 按 PCM 哈希自动认出已知曲目。
bank 查找/导出走 `tools/fmodel.ts` 公共能力；解码靠 vgmstream（缺失自动下载，`VGMSTREAM_CLI` 覆盖），
转码靠 `FFMPEG_BIN` 或 PATH 上的 ffmpeg。详见 dob-update skill 第 4 步与 dna-voice-dataset 的 skill。
全量语音扫描（698+ bank）的导出/列子曲阶段按 `--jobs`（默认 4，`AUDIO_IMPORT_JOBS` 覆盖）并发，
串行跑要几十分钟会撞超时；缺口确定后解码/转码阶段仍按 bank 串行。

脚本侧对新客户端的兼容（`tools/import-title-frame.ts`）：

- 引用路径归一：新资产内部用 `/Game/` 挂载前缀，`objectPathToPackage` 统一改写回 `EM/Content/`；
- 烘焙 PNG 兜底：某贴图缺 `.uasset`、只有 FModel 烘焙 PNG 时，`exportTexture` 改用
  `status.outputDir` 下同名 PNG（宽高从 IHDR 头读取），不再直接抛错中断。

> fmodel-cli 的 `read-file` / `inspect-file` 与带外置 `.ubulk` 的 `export-tex-file`
> 是为这条路径补的子命令（源码在 fmodel-mcp 仓库的 `Cli` 目录，`dotnet publish` 到 `bin/publish`）。

## 图片（webp）

`bun tools/webp-import.ts` — 把纹理解码成 WebP 落到 `public/imgs/`（增量，`--force` 重转、`--dry-run` 只统计、`--filter <正则>` 只处理匹配目标路径的资源）。fmodel/pak/uasset 底层能力（CLI 探测与会话、.uasset 索引、pak 临时配置）在 `tools/fmodel.ts`，与 bust-import 共用。

**源是本地 1.8 客户端 uasset 树，默认不读 pak**：目标名按导出根下的 `.uasset` 索引反推包路径，
`fmodel-cli export-tex-file <本地 .uasset>` 直接解码成 PNG（`.uasset` 与 `.uexp` 必须齐全），
结果落在导出目录（与 FModel 界面导出同布局）。优先于同名 PNG 现货；没有 `.uasset` 才用 PNG。

- `--source <dir>`：指向 `.../EM/Content/UI/Texture`（保留 `EM/Content` 层级，导出根由此反推）。
  默认候选只有同级 `dna-unpack/uasset-1.8/EM/Content/UI/Texture`，找不到会要求显式传 `--source`。
- `--allow-pak`：仅兜底用。开启后才允许 `export-tex` 直读 pak 与全 pak `search`；
  默认两者都关闭，本地无 `.uasset` 的引用只进缺失清单，不会静默读旧 pak。
- `--no-uasset-first`：回退旧行为（同名 PNG 现货优先），排查用。
- `--no-uasset`：完全不调 fmodel-cli，只报缺失。`--jobs N` 并发解码数（默认 4）。

引用来源为两者合并：`src/{data,components,utils,views}` 里的 `/imgs/**` 字面量扫描，以及 `evaluateDataUrls()` 的数据评估。
**数据里不含 `/imgs/` 前缀的字段（如线索板 / 剧情回顾的 `pic1` / `pic2`、百科条目的 `img` 与页签 `icon`、活动拍照 `photoView`、
升华（DNASeason）的赛季主图 / 委托图 / 掉落加成图标 / 唯一装与基础名图标 / 天赋节点图标）
必须在 `evaluateDataUrls()` 里枚举**，否则整批贴图不会被导入，只会静默缺失。

`pnpm wi:dnaseason` 覆盖的类别：`res/` 与 `webp/` 下的 `T_Season_*`（赛季主图、委托图、掉落加成、唯一装、基础名、挑战）
以及 `webp/T_Rouge_Talent_*`（升华阶段 / 天赋节点；该前缀与 Rouge 玩法共用，均已存在的图标只会跳过）。

尺寸规则：`res/T_Season_*` 保持源分辨率（`FULL_SIZE_RULES`，游戏原图 256×256）；
`webp/T_Rouge_Talent_*` 固定 128×128（`FIXED_SIZE_RULES`），源优先 `Dynamic/Image/RougeLike` 512 整图、
Image 缺失才回退 `Dynamic/Atlas/RougeLike` 图集——图集版本字形只占画布约 40%，直接用会让图标位里字形偏小。

从新客户端重建源树（不读 pak 全量解包，按需只取 UI 贴图）：

```bash
# 主 pak 解出 UI 贴图（约 7 万文件 / 10 GB / 3 分钟）
repak -a <AES key> unpack "<...>/pakchunk0-WindowsNoEditor.pak" -o "F:/test/uasset-1.8" \
  -i "EM/Content/UI/Texture" -i "EM/Content/UI/WBP" -f
# 按 110001..110008 顺序覆盖补丁包（同 include 过滤）
for v in 110001 110002 110003 110004 110005 110006 110007 110008; do
  for p in "<...>/Patch/$v"/*.pak; do
    repak -a <AES key> unpack "$p" -o "F:/test/uasset-1.8" -i "EM/Content/UI/Texture" -i "EM/Content/UI/WBP" -f
  done
done

# 重导（--filter 收口，--force 全量重做）
bun tools/webp-import.ts --source "F:/test/uasset-1.8/EM/Content/UI/Texture" \
  --filter "^(res|webp)/(T_Season_|T_Tab_Season_|T_Rouge_Talent_)" --force
```

旧版本的 FModel 导出目录 / `PaksDir` 已废弃：`F:/test/EM` 这类混合树里 PNG 现货可能是历史烘焙，
只有 `.uasset/.uexp` 可信；同名覆盖后 CDN / PWA / 桌面 OPFS 按路径缓存不会自动刷新，见 `U67b`。

桌面端（Tauri）的 `/imgs` 由 OPFS 提供，预缓存集合来自数据包的 `imgs.json`。本流程只保证 Web 端验收通过；
新图片要等下一次 `pnpm dp -v <version>` 重建数据包并部署后，桌面端才会挂载。

## 完整立绘（bust-import）

`bun tools/bust-import.ts` — 新皮肤完整立绘链路（独立于 webp-import，见 dob-update skill 第 2 步）：
数据 `skinData[].bust` 名单（与 webp-import 同源；不读上游 Skin.json，幻影引用已被 importdata 滤掉）→
客户端（`--source` 本地 .uasset 树优先，否则 pak 直读；客户端根取 `--client` > `.env` 的 `BUST_IMPORT_CLIENT`，
与 importdata / audio-import 共用 `tools/fmodel.ts` 的 `resolveClientRoot` 口径，
临时 pak 配置经 `FMODEL_MCP_CONFIG` 传入，AES key 取 fmodel-mcp 基地配置）解出全尺寸 PNG →
全尺寸无损 webp 落 `.tmp/bust-full/` + 128×128 有损 q90 缩略图落 `public/imgs/bust/`。
落盘文件名按**资产真实基名**（非上游行写法，如 SpLise → SPLise），与 importdata 数据侧 bust 字段的
纠正口径（`resolveUpstreamBusts`）一致。`--upload` 传大图到 CDN `img/res/` 双端（需用户授权，默认只落盘）。
数据侧 bust 字段由 importdata 按上游资产存在性一次写入（`--client`/`--source`），无需事后回填。
**bust-import 必须先于 webp-import 跑**：否则 webp-import 先把缩略图落盘，bust-import 的 diff 会把新立绘判为不缺失，大图永远不解码。
Drive 无关：fmodel-cli 与基地配置经仓库同级 `fmodel-mcp/` 按盘符别名探测（`collectProjectRootAliases`），不写死盘符。

## 属性 i18n

属性导入已并入 `pnpm importdata`（实现在 `tools/import-i18n-data.ts`，**直读上游 Lua**，
不依赖上游 `out/` 的旧导出物）；`pnpm iattr`（`bun tools/import-attr-i18n.ts`）是单独跑的薄包装，
`bun importdata -f attr` 是等价的模块过滤入口。导入内容：

- 属性名（`Attr_*_Name`，如 `Attr_ATK_Fire_Name`、`Attr_BonusDamage_Dark_Name`）→ 写入根命名空间；
- 属性说明（`ATTR_DESC_*`，如 `ATTR_DESC_ATK_Fire`）→ 写入 `attrDesc` 命名空间（整体替换）。

规则与落地位置：

- 根命名空间的键是**内部数据键**（CharAttr / WeaponAttr 的键，如 `火属性攻击`、`暗属性追伤`），
  值是本地化展示名；`attrDesc` 的键同为内部数据键；
- **内部键与展示名解耦**：键用上游主索引中文名（`Attr_BonusDamage_*` 的「追伤」缩写与数据键一致），
  展示名按上游官方口径取、**TextMap 分片优先**（cn 分片里「暗属性追伤」已改名「暗属性追加伤害」，
  主索引是旧文案）。展示名与键不同的少数属性（追伤七分量）连 zh-CN 也写根键，
  映射表在 `ATTR_DISPLAY_NAME_OVERRIDES`；
- **上游条目覆盖写入**（唯一权威——旧版「已存在不覆盖」曾把手工编造的 jp/tc 错译锁死）；
  前端自造条目（`FRONTEND_COINED_ATTRS`：魔灵CD、减伤、追伤说明等）只补缺；
  没有 `AttrDesc` 的上游属性也导入名字（`BonusDamage_*` 只有名没有说明，说明在 `FRONTEND_COINED_ATTRS`）；
- 读取入口 `apps/web/src/composables/useAttrI18n.ts`，展示在角色属性面板与武器面板的属性行与说明 tooltip 里；
- 上游目录取数与 importdata 同口径（`.env` 的 `DNA_UPSTREAM` / `--upstream`）；
  `pnpm iattr --check` 只比对不落盘。

## 游戏文本包

`pnpm importdata`（`bun tools/import-i18n-data.ts`）是数据层主导入脚本：把上游各模块文本表写进
`packages/data/d/<stem>.data.ts`，并额外产出 `packages/data/d/translations.data.ts` —— 把上游
`final/i18n/<locale>/translation.json`（本身就是「简体中文原文 → 译文」扁平表）压成 tc/en/jp/kr/fr
五份对照表，随数据包下发。

- **取数直读上游 Lua，不依赖上游 `out/`**：`out/*.json` 是上游 `bun out export-raw` 对
  `Script/Datas/*.lua` 的原样导出（属上游本地生成物，被其 `.gitignore` 忽略）。本脚本改为用
  `pathToFileURL` 动态 import 上游 `src/lua/LuaDataManager.ts` + `deepSort.ts`，直接执行 Lua 表并
  按 `deepSortJson` 排序，产物与旧 `out/<name>.json` 逐键一致；`final/i18n/**` 一侧仍照读（它是 i18n
  渲染产物，不是 raw 表）。
- **上游根目录从 `.env` 读，默认同级 `../DuetNightAbyssData2`**：项目根 `.env` 可设
  `DNA_UPSTREAM=<DuetNightAbyssData2 仓库根>`（Bun 自动加载 `.env`），也可用 `--upstream <dir>` 覆盖；
  优先级 `--upstream` > `.env` > 同级默认。`final/i18n` 一侧默认取 `<仓库根>/final/i18n`，可用
  `DNA_UPSTREAM_I18N=<目录>` 单独指向别处（如只拿到 final 产物的机器）。
- 前端由 `apps/web/src/utils/data-pack/translations-pack.ts` 在读包后注入 i18next（走 `data-pack.ts` 的激活钩子，
  **禁止反向 import 以免循环依赖**）；
- 检索层的反向索引（译文 → 原文）优先查这份表；
- `pnpm prune-i18n`（`bun tools/prune-migrated-i18n.ts`）据此把 `public/i18n` 里已迁移的中文键条目删掉，
  `--check` 只报告；
- **对照表全新生成、不读存量**：`translations.data.ts` = 当期模块位置配对（数组行按 id 配对，
  术语字典`奖励/术语解释/字段`按索引配对键与值）+ 别名表（`TRANSLATION_ALIASES`，前端展示名→官方中文正典，
  按正典查 TextMap 现场解析，强制覆盖）+ 前端自造展示名（`SUPPLEMENTAL_*`，强制覆盖），每次完整重写。
  上游各语言的 `translation.json`（本地生成物、不进版本库，生成脚本只读旧合并从不删除）
  不再参与合并，旧键自然消失；必须保留的新条目手工补进 `TRANSLATION_ALIASES` 或 `SUPPLEMENTAL_*`
  （显式、可 review）。`-f <模块>` 局部导入不碰 translations 表，改名后跑一次全量 `pnpm importdata` 生效。
- **特质文案不进 public/i18n**：角色特质名/描述（`CharTrait`）是结构化数据，对照表按 id 自动配对，
  界面 `t(特质名/描述)` 经数据包注入表解析；不要再往 `public/i18n/*/translation.json` 顶层手补特质串
  （A类自创公式键如 DPS 系列只留 public，不进对照表）。
- **属性名能进对照表的不进 public/i18n**：`昂扬/暴击/背水`等 11 个属性名数据包表逐字复现
  （`tools/import-i18n-data.ts` 的 `DATA_PACK_COVERED_ATTR_NAMES` 跳过写入，防复活），
  同名不同义的（如`副本/委托密函商店/远程武器`）仍留 public（`t` 优先 public，语境为准）。
- **保留项**：英文点号键的界面文案、角色特质、属性名与 `attrDesc`（上游没有这些文案）；
  zh-CN 整体不动（fallbackLng，不进包）；
- 数据包未安装时界面显示中文原文，属预期降级。
- **上游资源名勘误**：`UPSTREAM_ICON_CORRECTIONS` 修上游写错的资源引用名（与 bust 大小写
  纠正同类问题，但错的不是大小写而是名字本身——如松露子技能写成 `Songlu01_02`、真实资产是
  `Songlu01_2`；机傀头像写成场景贴图 `T_Jingjie`/`T_Tiequan`、UI 图标实为
  `T_Head_JT_Jingjie`/`T_Head_JT_Tiequan`）。`correctUpstreamIconNames` 递归改写数据行里
  `icon` 键的命中值（非 icon 键的同名值不动），经映射表条目的 `postProcess` 钩子挂在
  Char / Resource 模块上，解析后落盘前执行。pak 里实际不存在的名字会在 webp-import 缺失
  清单里冒出来——排查这类缺失时先确认是不是上游写错名，是则加勘误表而不是改 public 文件名。

## 数据包与图片包

- `pnpm dp`（`bun tools/data-pack.ts build|upload`）— 打包 `packages/data/d/**/*.data.ts` 为 msgpack
  数据包并（可选）上传 OSS/CDN，同时写 `apps/web/mock/data-pack/versions.json`；
  包内 `manifest.json` 与版本列表条目都带 `major`（`apps/web/src/utils/data-pack/data-pack-format.ts` 的
  `DATA_PACK_FORMAT_MAJOR`，改动包格式、老读包侧会崩时加一；抓取侧只收 `major <= 当前值` 的包）。
  `bun tools/data-pack.ts backfill` 给本地版本列表回填缺失的 major；缺 major 的老条目按
  `1.6.208.7` 分割线推断（之前为 1，自 MOD 数值挪进 `加成` 起为 2）；
- `pnpm ip`（`bun tools/imgs-pack.ts upload`）— 图片包：打包与上传必须同步完成。
  不带 `upload` 只产本地 zip、不改 `versions.json` 并以失败退出（防止本地清单领先 CDN
  引用不存在的包）；`bun tools/imgs-pack.ts repack <版本…> upload` 用当前 `public/imgs`
  重新打包指定历史版本后再上传（源文件缺失直接报错）。
- `pnpm mp`（`bun tools/models-pack.ts`）— 3D 皮肤模型，参数 `[--force] [--only <id>] [--src <dir>] [--max-size <MiB>] [--texture cutout=0.45:lossless,…] [--check] [upload]`。
  上传看远端清单（`--upload` 时先拉 `models/manifest.json` 再决定传哪些），本地清单只管跳过重压；
  先 build 后 upload 的两段式跑法不会漏传。`--check` 只对比本地与远端、不构建不上传。
  主端 CDN 的 `manifest.json` 边缘缓存约 1 小时，发版后最多 1 小时全量生效（R2 侧实时）。
  源 GLB 放在 `models-src/`（git 忽略，`tools/skin-model/export-flora.ts` 的默认输出目录），
  压缩后写 `apps/web/mock/models/`，并按 `models/` 前缀上传对象存储。
  **按部件发布，不是按皮肤**：202 个可染色皮肤一共引用 669 个网格，去重后只有 177 个不同网格
  （另有 3 个皮肤各带效果生物网格，见下），逐皮肤各存一份会重复打包 492 次（实测 175.6 MiB → 2426.8 MiB）。
  工具把每个皮肤拆成部件（`apps/web/src/utils/skin-model-parts.ts`），同名的只存一份，
  清单 `manifest.json` 只记录「皮肤 → 部件名顺序」；运行期再按顺序合并回去。
  **渲染整个跑在 worker 里**（`skin-model-renderer.worker.ts`）：下载层（`skin-model-runtime.ts`）
  只取部件字节凑齐元数据，GLB 合并 / meshopt 解码 / 逐顶点分析 / 着色器编译 / 贴图上传全部在
  worker 完成——这些在主线程会把 UI 冻住几秒。主线程的 `skin-model-viewer.ts` 只做三件轻活：
  OrbitControls 输入与相机数学（位姿镜像给 worker）、ResizeObserver、rAF 心跳
  （worker 无 rAF，渲染节奏靠主线程可见时的 frame 消息驱动；解析期间暂停心跳，
  否则过期帧会在 worker 里排队，解析结束后一股脑触发多次全量绘制）。
  frame 消息随身带画布尺寸，worker 侧发现与后备缓冲不符就就地 resize——Teleport 搬家这类场景
  万一漏了 ResizeObserver 消息，下一帧心跳即自愈；同尺寸的 resize 在渲染核心里早退，
  否则 `setSize` 每帧重置后备缓冲把画面清空。渲染在 worker 里是**合并执行**的：
  消息只记账、`setTimeout(0)` 画最新一帧——frame 每 16.7ms 来一条而大尺寸超采样绘制可能花几十毫秒，
  收到就同步画会让消息队列越积越长，之后的输入 / resize 全排在后面（实测全屏 resize 被拖慢近 1 秒）。
  worker 入口首行必须 import `@/data/worker-message-buffer`（TLA 期间投递的消息会被静默丢弃）；
  跨 worker 边界的参数必须收敛成纯数据（Vue 响应式数组过不了结构化克隆）。
  不支持 OffscreenCanvas 的环境回退主线程内联渲染（`InlineTransport`），行为一致只是恢复卡顿。
  皮肤级染色元数据（部件名、丝袜白名单）从部件里摘出，只存在清单里；
  **色板表不进模型也不进清单**：它是全局数据，已随数据包下发（`packages/data/d/skin-colorize.data.ts`
  的 `linear` / `fresnel` 字段），渲染器加载时从数据包补。202 个皮肤各存一份色表会凭空多出半兆。
  展示动画单独成 `<id>.anim.glb`，通道按骨骼名记录，合并完成后再绑回节点索引。
  实测 6 个皮肤：逐皮肤 55.1 MiB → 部件化 12.9 MiB（单皮肤 3.2–6.0 MiB）。
  模型不进 `public/`、不随前端打包：前端打开染色页时才按皮肤清单下载缺的部件。
  下载进度由 `skin-model-runtime.ts` 的进度泵驱动：显示值取「真实字节」与「缓动曲线」的较小值，
  并保证至少展示 900ms（`MIN_PROGRESS_MS`）——本地 mock 与 Cache Storage 命中时数据瞬间到齐，
  不铺节奏的话进度条会在同一帧从 0 跳到 100%，用户只能看到画面突然出现。
  浮层必须锚在画布容器（`.relative` 只包画布）上，包含说明文字的外层不能当定位父级，
  否则 `bottom-0` 会盖住下方的提示文案。
  增量口径是部件内容哈希，没变的部件不会重压重传。`models-src` 只允许平铺的 `<id>.glb`，
  同一 id 出现在两个路径会直接报错。
  压缩由 `tools/skin-model/compress.ts` 完成：剔除武器、贴图按材质槽语义分四档
  （剪影/遮罩无损、法线/颜色有损降采样）、顶点属性收窄 + `EXT_meshopt_compression`。
  **剪影档（cutout）固定原分辨率、q95 有损**：剪影是腿上的荆棘/蛛网细线，降采样后 alphaTest 一裁就成断线锯齿
  （SP15 结丝夜行大腿最典型），无损 WebP 每张 2~4 MiB 又放不下，所以只压质量不压尺寸。
  Tint 主材质的 `时装BaseClor` 底图 B 也是剪影（PC basepass 的 discard 通道），同样进剪影档。
  默认按 `--max-size 5`（MiB）做体积上限：不同皮肤贴图张数差别大，固定档位压出来会飘，
  超限时先按 `BUDGET_LADDER` 只缩遮罩/法线/颜色，仍超限才按 `CUTOUT_LADDER` 动剪影分辨率。
  注意：染色着色器用的贴图（混合/丝绸混合/法线/自发光）**只登记在 `dnaColorize.textures` 里**，
  glTF 材质字段只引用底图；拆分与压缩都必须按元数据把这些贴图一起带上，否则丝袜会缺遮罩贴图。
  染色色号与亮度取贴图的**原始字节**（游戏按 sRGB 采样后又用 `1.055*c^(1/2.4)-0.055` 编码回去，
  两者相消），色带 `x = G * (5 + 量化)`，`染色1..6` 依次按 `clamp(x-0..4)` 混合。
  两类着色器取色号的位置不同：
  - `M_Player_Silk_ShopSkin`（BodyUP 贴身衣）走 `dnaPacked`：底图 UV0 的 G 是色号、R 是亮度，
    染色覆盖权重取法线 XY 重建的 Z（法线贴图 B 存的是几何 Z，不是遮罩）；`丝绸混合贴图` 是各向异性贴图
    （渲染器按 RG=方向、B=强度喂给 three 的 anisotropyMap，sheen 只留少量布面柔光），底图 B 才是丝绸层剪影（进 alphaTest）。
    **帽子网格例外**：帽子的底图 B 是花边/各向异性装饰遮罩而不是剪影，按剪影裁 alpha 会把帽檐挖出大片空洞。
  - `M_Player_SilkTran_ShopSkin`（贴身薄纱、纱裙）底图 B 同样是布料覆盖率，但这层只比皮肤高 0.2~0.6mm，
    游戏里是透明度混合的薄纱。渲染器按 alpha 混合处理（alpha = B×0.55，关 alphaTest、不写深度、加多边形偏移）：
    按剪影硬裁会让整片纱压住皮肤和白色衬衣（染色后远看只剩一片色块），掠射角还会和皮肤互相遮挡闪成噪点。
    薄纱的染色覆盖取**混合贴图 G**（花纹/花边遮罩），花纹外保留白色底布（亮度取底图 R）：
    底图 RGB 只是色号/亮度的编码载体，整片按染色铺满会让白纱远看变成一片色块（SP15 白/红染色最明显）。
    注意这条只限薄纱：贴身衣（Silk）如果也按花纹遮罩染色，会把 SP14 这类袖子上的彩色花纹洗成白色。
  - `M_Player_Energy_ShopSkin`（SP13 这类贴身纹身/能量层）没有丝绸贴图，但底图 B 同样是剪影：
    B=0 处透空露出皮肤。这层走 alpha 混合而不是 alphaTest——底图 B 与 `混合贴图` R 直接相乘作 alpha，
    细线条在 mip 平均后保留为半透明墨迹；按阈值二值化会把细线整段裁掉，远景还会闪。
  - `M_Player_Skin`（皮肤/丝袜）的暗部染色：覆盖范围取**混合贴图 B**（与其它材质 B=剪影同一约定），
    G 只是覆盖区内的编织/花纹权重。只看 G 会在 G 饱和的皮肤上把裸露皮肤整片压成暗部色
    （逐光追雪 B=0、G≈0.98，原先整只模型发黑）。R 是编织层 AO，同样只在覆盖区内相乘：
    裸皮区的 R 可能为 0（领口、拼接缝），无条件相乘会把脖子、胸口压成纯黑。
  - `M_Player_Wing_ShopSkin`（BodyDN、羽翼/垂饰）走 `dnaWing`：色号在 `时装BaseClor_2U` 遮罩的 G、
    覆盖权重在同贴图 R，按 **UV1** 采样，底图只提供亮度（R）和剪影（B）。底图 G 在这里恒为 0，
    拿它当色号会把整片羽毛压成 1 号色。材质没覆盖 2U 槽时游戏用父材质默认白图
    （R=1 全覆盖、G=1 → 6 号色），渲染器同样退回白图。
  导出必须保留 UV1（`optimizeGlb` 的 `dropExtraUvs: false`）：丢掉 UV1 就等于丢掉 Wing 的分区；
  旧缓存模型没有 UV1 时渲染器退回底图算法，避免整片压成 1 号色。
  - `M_Char_Tint6*`（角色 master 染色套装，如 SP18 的 BodyDN/BodyUP）走 `dnaPacked`；
    底图 B 是布料剪影，PC basepass 的裁切为 `mix(1, linear(D.b), N.z) − 0.3333 < 0`
    （`N.z` = 法线图 B 通道，PC SP18 恒 1），按材质自身的 alphaCutoff（0.3333）裁。
    帽子（`PartType=Hat`）例外；没有 `时装BaseClor` 的 Tint0 头饰保持普通颜色贴图路径，
    不能把整张 albedo 当成六色掩码。
  - `M_Player_Billboard`（珍珠链、帽子上的花）是**卡片网格**：同一张卡的四角顶点位置完全重合，
    只有 UV 落在图集里的一小块 sprite 上，游戏在顶点着色器里按 UV 把卡片展开成朝向相机的四边形。
    不展开就是一堆重合点，整条链子直接消失。渲染器按位置聚类出卡片（不能按索引两两配对：
    SP07/SP14 的四边形不共享对角线），把 UV 相对 sprite 矩形中心的偏移写进 `dnaCardCorner` 顶点属性，
    顶点着色器里 `mvPosition.xy += dnaCardCorner * (顶点色 R × 尺寸)` 在视图空间展开；
    顶点色 R 是每张卡的半径，卡片尺寸按最近邻间距中位数反推（跨皮肤自适应，写死米数换皮肤就会错）。
    卡片朝向相机，法线贴图直接按视图空间采样；必须 `DoubleSide`（否则背面卡片被剔除）。
    剪影通道看版本：`kind: packed`（SP07/SP11/SP14）写在底图 **B**，`kind: base`（SP15）才在 alpha。
    取错通道会渲染成整块不透明方片或整条消失。
  远景抗闪烁：染色贴图统一开最大各向异性过滤；alphaTest 材质在 MSAA 画布上开 alphaToCoverage
  （覆盖率平滑），否则细花纹（纹身、蕾丝、发片）随镜头移动会闪成噪点。
- `bun tools/skin-model/export-flora.ts` — 从游戏资产导出皮肤 GLB。默认导出**全部可染色皮肤**
  （含系列皮肤：没有 `SkinTag`，靠模型表拼「公共体型 + 角色头发」）；`--skin <id>` 只导一个，
  `--skip-existing` 做增量。
  皮肤 → 网格 → 材质的映射全部来自游戏数据表（`tools/skin-model/catalog.ts` 解析
  `Skin.lua` → `Model.lua` → `CharPartModel.lua`，含 `T.RT_N` 复用常量），不硬编码角色。
  材质按名字逐个候选路径试（角色目录、**每个部件网格**的 Materials 目录、公共 Body/Face 目录），
  都失败再全局搜并优先落在角色目录的结果——身体材质躺在身体网格旁，不在头发网格旁。
  展示动画按角色目录实搜 `<Tag>_Armory_Idle`，搜到后**逐个候选试导出**：搜得到不代表解得了
  （Songlu / Zhangyu 等 17 个角色的动画是 ACL 压缩，CUE4Parse 报 `Unsupported compressed data type`），
  一个失败就换 `_Turn90_Idle` / `_Turn180_Idle` / `_Turn90_Start`，全失败才留空动画。
  角色动画里针对默认头饰的 `Sp_headparts*` 轨道与帽子自己的绑定姿态不是一套：帽子和身体在
  游戏里是两个独立组件，帽子只跟随头部骨。渲染器加载后会按帽子网格**实际蒙皮用到的骨骼**
  剔除这些轨道，否则 `_Armory_Idle` 会把帽檐甩到头顶上（SP15 结丝夜行是典型）。
  角色目录优先取模型表的 `MontageFolder`：系列皮肤的脸来自公共体型目录，靠脸网格推不出角色。
  默认染色值以**材质实例自身的参数**为准（那就是游戏里的默认外观），
  `DT_ShopskinTint` / `DT_HairTint` 只补材质没写的槽（`暗部颜色`、部分 `自发光颜色`）。
  表里的行名是网格名（`QNF_SP14_Body_SM`），材质名是另一套写法（`MI_QNF01_SP14_BodyUP`），
  匹配按「套装码 `SP14`/`TP03` + 体型前缀」对齐（`tools/skin-model/tint-row.ts`）——
  只比首段会让所有同体型套装共用 SP01 那一行，整只皮肤套用别人的蓝衣红羽配色。
  数据表里的部件路径也可能在当版本缺失（SP17 / Lilikou 的公共体型没打包，身体被拆成
  `QNF_SP17_Part01/02_SM` 放在角色目录下），按名字搜不到时退到同前缀的 `*Part*_SM` 全部导出。
  材质名与资产名的 `MI_` 前缀也可能对不上（网格写 `Lilikou_SP01_Hair`、资产是 `MI_Lilikou_SP01_Hair`），
  两种写法都要试。特效/水面类材质没有染色底图，退化成扁平色并保留元数据——
  **任何材质都不能缺 `dnaColorize`**，渲染器逐材质重建，缺一个整只模型不渲染。
  皮肤品阶效果生物（`Skin2LevelUpEffectCreature` → `EffectCreature.MeshResourceId` →
  `Model.SkeletonMeshPath`）是**独立骨架**的附加网格（芙洛拉「赦罪者」的翅膀等），不在 `PartModelsId` 里，
  却是展示界面上最显眼的部分。导出时把它的骨架根改名为 `<网格>_Root`（否则合并去重时会被当成角色
  `Root` 并到脚下），绑定后再整体挂到 `spine_03` 并抵消骨骼世界旋转；用角色共享 `Biped` 骨架的效果网格
  不挂接，按普通部件合并。效果网格里没有染色底图的贴片（水面/能量类，如 `m_wave_dh_058`）在预览里只会
  退化成不透明白色整片盖住翅膀，导出时直接剔除；贴片全被剔除的网格不发布（`meshNames` 跳过空网格）。
  `fmodel-cli` 输出是 UTF-8，必须按严格 UTF-8 解码、失败才回退 GBK；早先无条件按 GBK 解，
  中文槽名（`时装BaseClor`、`染色1`…）全变乱码，材质取不到底图、染色拿到错误默认色。
  **走常驻 `batch` 子命令**（`fmodel-cli batch`，一次建 pak 索引、stdin 逐行收命令）：
  单次启动要 ~13 秒重建 60 万文件索引，一个皮肤 30+ 次调用就会多花 7 分钟；
  批处理后一个皮肤从 7 分钟降到 1 分钟出头。`--no-batch` 可退回逐次调用排查问题。
  `/Engine/EngineResources/*` 是引擎内置纯色贴图，不在内容 pak 里，脚本按名字合成 2×2 PNG 顶替。
- dev 环境数据包基址是 `/mock/data-pack`，模型基址是 `/mock/models`，无需联网即可安装；
  vite 用一条通用中间件服务整个 `mock/<子目录>/`（白名单见 `MOCK_DEFAULT_FILES`）。
  模型清单以本地 mock 优先，mock 目录缺失或中间件关闭时自动回落到 CDN 双源（部件与清单同源）；
  本地 mock 源本身由 `src/env.ts` 的 `useLocalModelMock` 控制，置 false即从候选里移除。
