---
name: dob-update
description: 新版本开版全流水线（上游数据导入 → 完整立绘链路 → 语音/BGM → 小图导入 → 称号框 → time.data.ts 版本切分 → questchain 版本区间 → 门限/公告/发包）。当用户说「新版本数据到了」「开版」「1.x 流水线」「深渊/活动版本标签不对」「新角色立绘不显示」时使用。
---

# 新版本开版流水线（dob-update）

一次开版 = 下面 11 步，**顺序不能乱**。两条硬性依赖：

1. **bust-import 必须先于任何一次 webp-import**：数据第 1 步就带新立绘 bust 字段，webp-import 会枚举它们的缩略图任务——若它先跑，bust-import 的 diff 会因「缩略图已落盘」把新立绘判为不缺失，大图永远不解码。webp-import 对已有文件幂等跳过，反向无此问题。
2. webp-import 读称号框 manifest 依赖 itf/ihf 先跑（见第 6 步末尾的补跑）。

## 0. 前置

- 上游 `DuetNightAbyssData2` 拉到新版本；`.env` 的 `DNA_UPSTREAM` 指向它（默认同级目录），也可用 `--upstream <dir>` 覆盖。
- 新客户端 pak 就绪，`.env` 的 `BUST_IMPORT_CLIENT` 指向它（含 `EM/Content/Paks` 的那层，随版本安装目录更新，如 `E:/game/DNA 1.9/DNA Game`）——bun 自动加载 `.env`，之后 importdata / bust-import / audio-import **不带 `--client` 与显式传参行为一致**（三个工具的解析口径统一在 `tools/fmodel.ts` 的 `resolveClientRoot`）。
- 如需从 pak 重建 uasset 树，见 `dev-tools.md`「图片（webp）」的 repack 命令；AES key 在仓库同级的 `fmodel-mcp/config.json` 里项目内自带，用 key 无需授权。
- 历史版本导入用 `-v`（`bun importdata -v 1.8` 会先在上游跑 `bun out -v 1.8`，两侧版本一致；不带则走最新）。

## 1. 上游数据导入（importdata）

```bash
bun importdata
```

- 写 `packages/data/d/*.data.ts`（AbyssDungeon / Event / QuestChain / Char / Weapon / Mod / Skin…，映射表见 `tools/import-i18n-data.ts` 的 `MAPPINGS`）+ `translations.data.ts` 全量重写。
- 皮肤 bust 按**上游资产存在性**判定（pak 直读，客户端根取 `.env` 的 `BUST_IMPORT_CLIENT`，`--client` / `--source` 本地 uasset 树可覆盖）：资产在 pak 里就保留字段、大小写按资产真实基名纠正（`T_Bust_SpLise` → `T_Bust_SPLise`）；pak 里不存在的引用（主角皮 `T_Bust_Nanzhu` 等）照旧丢弃。**一次到位，新立绘不需要事后回填**——客户端根与 `--source` 都没有时会回退按 `public/imgs/bust` 落盘判断（旧行为，新立绘被丢，工具会打 warn）。
- 验：`git diff --stat` 确认新增行（新角色 `版本: "1.8"`、新活动批次、新深渊期、新 questchain 行）；新皮肤直接带 `bust: "T_Bust_X"`。

## 2. 完整立绘链路（`bun tools/bust-import.ts`，独立于 webp-import）

**必须在本步先把新立绘解完，再进第 4 步的 webp-import**（原因见开头依赖 1）。webp-import 的 bust = 128px 缩略图；**真正要传的是完整立绘**（CDN `img/res/<bust>.webp` 全尺寸无损，视图 full-url 用），两者是不同产物、不同链路。新立绘走独立工具：

```bash
# 自动 diff：数据 skinData 的 bust − 已落盘缩略图（客户端根默认取 .env 的 BUST_IMPORT_CLIENT）
bun tools/bust-import.ts
# 只导指定立绘 / 只看缺口与来源（不解码不落盘）
bun tools/bust-import.ts T_Bust_Kajia T_Bust_Kajia01
bun tools/bust-import.ts --dry-run
# --client <客户端根> 覆盖 .env；--source <dir> 有本地 .uasset 树时优先本地解码；--force 覆盖已存在；--jobs N export 并发（默认 2）
```

工具行为（AES key 从 fmodel-mcp 配置读，项目内自带、无需授权；fmodel/pak/uasset 底层能力在 `tools/fmodel.ts`，与 webp-import 共用同一套）：

- 名单：位置参数直接指定；不带参数时读**已导入数据** `skinData[].bust`（与 webp-import 同源）减去 `public/imgs/bust/` 已有文件（大小写不敏感）。读数据而不读上游 Skin.json 的原因：importdata 已按 pak 存在性过滤，上游行里的幻影引用（`T_Bust_Nanzhu` 等 pak 里不存在的）不会产生缺口任务。
- 来源：`--source` 树按基名找 `T_Bust_<名>.uasset`（EM/ 下 basename 匹配，`.uasset`+`.uexp` 成对，命中多个取 `/ui/` 优先、层级最浅）`export-tex-file` 解码；没有则拼临时 pak 配置（PaksDir/补丁目录指向 `--client`，AES key/mappings/UE 版本复用基地配置，经 `FMODEL_MCP_CONFIG` 传入）搜包后 `export-tex` 解码（注意 fmodel 单 `*` 不跨 `/`，搜包必须 `**T_Bust_**`；export-tex 走独立进程，batch 会话不稳定）。
- 产物：全尺寸**无损** webp → `.tmp/bust-full/`；缩到 **128×128、有损 q90** → `public/imgs/bust/`（与 webp-import 的 bust 规则一致）。**落盘文件名按资产真实基名**（不是上游行写法），与 importdata 数据侧纠正口径一致，两边始终拼同一个文件名。
- `--upload`：大图同步传 CDN `img/res/` 双端——**传 CDN 需用户授权**，默认只落盘本地、大图待传。

然后补传缩略图：

```bash
bun imgs-upload               # 缩略图补传双端
```

数据侧 bust 字段第 1 步已按上游资产直接写入，**无需再跑 `bun importdata -f accessory` 回填**。若本步有 pak 解不出的立绘（`[warn] pak 里没搜到`），数据里虽有字段但缩略图会 404，须先解决来源再交付。

## 3. 语音 / BGM（`bun tools/audio-import.ts`：pak 直解 bank）

FModel 手工点选导出已可替代：pak 里的 FMOD `.assets.bank`（元数据 `.bank` 无音频流）直接解出全部子曲。语音子曲名与数据集文件名 1:1（如 `voice_ch_char_Aote_vo_appear`），全量同步缺失文件；BGM 子曲是中文工作名（如 `火车站 260515-Yang Qu`），先解到 `.tmp` 再映射归档。

```bash
# 语音：bank → 数据集镜像（只增不改；默认数据集为仓库同级 dna-voice-dataset；客户端根默认取 .env）
bun tools/audio-import.ts --voice
bun tools/audio-import.ts --voice --lang ch,en --cat char
bun tools/audio-import.ts --voice-bank voice_ch_char_Kajia
# BGM：解出某版本 bank 全子曲到 .tmp，上报名称；--match-existing 按 PCM 哈希自动认出已知曲目
bun tools/audio-import.ts --bgm bgm_1_8
bun tools/audio-import.ts --bgm bgm_1_8 --match-existing <已有ogg目录>
# --dry-run 只列缺口；--dataset 改数据集根；--client 覆盖 .env 客户端根；vgmstream 缺失自动下载（VGMSTREAM_CLI 覆盖），转码走 FFMPEG_BIN 或 PATH 上的 ffmpeg
```

BGM 事件→子曲映射仍靠 FModel 日志配对（见 `tools/import-music-audio.ts` 的既有流程）或 `--match-existing`；残留 UNMAPPED/MULTI 人工定夺。语音写盘后按 dna-voice-dataset 仓库的 skill 拆 commit 推送（不带 zip，走 LFS）。

## 4. 小图导入（webp-import：与立绘无关）

```bash
bun tools/webp-import.ts --source "<uasset树>/EM/Content/UI/Texture"
```

- 只管数据枚举的小图：头像 `T_Head_*` → `webp/`、时装 → `fashion/`、奖励 → `res/` 等，增量落到 `apps/web/public/imgs/`；`--force` 全量重做，`--dry-run` 只统计，`--filter <正则>` 按目标路径收口（如升华类见 `pnpm wi:dnaseason`）。
- bust 缩略图此时已由第 2 步落盘，webp-import 对它们一律幂等跳过，不产生冲突；它只兜住 bust-import 解不出来的存量修复场景。
- 验：输出的缺失清单里不应再有新版本图标类。

## 5. 称号框 / 头像框（`pnpm itf` / `pnpm ihf`）

新版本称号框/头像框：上游 `Script/Datas/TitleFrame.lua` / `HeadFrame.lua`（importdata 只导文本表）+ 包内 WBP，跑 `bun tools/import-title-frame.ts`（称号框）与 `bun tools/import-head-frame.ts`（头像框，同一脚本 `UI_FRAME_KIND=head` 包装）生成渲染数据（`title-frame.generated.ts`）、文件名→包路径 manifest、`public/imgs/titleframe|headframe/` 贴图；跑完再跑一次 `wi`，webp-import 会读 manifest 补齐改名贴图。

```bash
bun tools/import-title-frame.ts   # 增量；--force 重做；--probe 只解析不落盘
bun tools/import-head-frame.ts
# 反编译 Lua、导出根、fmodel-cli 默认按仓库同级盘符无关探测（TITLE_FRAME_LUA / TITLE_FRAME_EXPORTS / FMODEL_CLI 覆盖）
```

**不要用 `--frames`**，它会按选中子集重写生成文件并删掉其余贴图。

## 6. 版本切分（time.data.ts）

深渊列表与活动列表共用 `getVersionByTime`，边界取**当版首批活动在数据里的 `startTime`**（`event.data.ts` 里新版本活动批次的最小 `startTime`），**不能取深渊开始时间、也不能取维护时间**：

- 反例（1.8）：深渊卡嘉期 `st = 1796029200`（11/30 17:00），但 1.8 活动（愚人的喜剧/汽笛为谁而鸣/祷音回廊/华彩图记/恶作剧行动）`startTime` 都是 `1796004000`（11/30 10:00，早 7 小时）。边界取深渊时间会把这批 1.8 活动标成 1.7。
- 正例：1.6 边界 09/07 10:00 = 当批活动开始（维护 09/08，深渊 09/08 10:00）；1.7 边界 10/19 10:00 = 当批活动开始（维护 10/20，深渊同期 10/19 17:00）。

```ts
{ startTime: 1792375200, endTime: 1796004000, version: "1.7" },
{ startTime: 1796004000, endTime: Number.POSITIVE_INFINITY, version: "1.8" },
```

判定标准（二者必须同时成立，否则边界取错）：新区间的深渊期 `st ≥ 边界`（卡嘉期 11/30 17:00 → v1.8）；旧版最后一个活动 `startTime < 边界`（11/24 签到 → v1.7）。旧版 `endTime` 收成新边界。

同步在 `packages/data/time.data.test.ts` 加边界用例（前 1 秒旧版、当秒新版 + 新深渊期 + 新活动各一例），跑 `pnpm --filter dna-builder-data test -- time.data`。

## 7. 任务链版本区间（questchain.data.ts）

`git diff packages/data/d/questchain.data.ts` 找 `版本: "新版"` 的新行（如 1.8 的 `120801 汽笛为谁而鸣`），按 id 连续段追加：

```ts
[120801, 120801, "1.8"],
```

验：`questChain2Version[id]` 覆盖所有新行；`DBEventListView` / 任务链详情的版本筛选出现新版。

## 8. 安全模式门限（versionGate.ts）

```ts
export const DNA_SAFE_VERSION_LIMIT = 1.8
```

与数据里最高 `版本` 对齐：`applyVersionGate` 按此隐藏未达门限的内容。**开版前如需隐藏未上线内容则暂缓 bump**，数据先进库、门限等开服再放。

## 9. 版本公告入库（apps/server/skills/version-announcements/）

按既有格式新增 `references/<版本>-<版本名>.md`（维护时间/补偿/新内容/活动时间全抄官方原文，UTC+8 保留），并更新 `SKILL.md` 的版本索引表（覆盖范围 `1.0–1.8` → 新版、关键内容速查）。

## 10. 打包发布（⚠ 需用户明确授权，未经授权不得执行）

- `pnpm dp`（数据包 build；发版带 upload）→ 桌面端 OPFS 下次重建后生效。
- `pnpm ip upload`（图片包**必须带 upload**，只产 zip 不改 `versions.json` 会失败退出，防本地清单领先 CDN）。
- 同理第 2 步的 `--upload`（大图传 CDN）也要先经用户授权。
- 模型/自动化包当版无新增可跳过（`pnpm mp`、`pnpm ap`，同样先授权再跑）。

## 11. 验证

```bash
pnpm lint
pnpm --filter dna-builder-data test -- time.data
```

界面实测：`DBAbyssDungeonListView` 新深渊期标签 = 新版；`DBEventListView` 按 `ver=` 筛新版，首批活动与深渊期都在新版内、无串版。桌面端特有问题走 `tauri-cdp`，Web 端冒烟走 `ego-browser-test`。
