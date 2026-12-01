# 小小狩月人（AFKSupport）奖励管道协议

> 本文描述《二重螺旋》官方桌面工具「小小狩月人」(`AFKSupport.exe`) 与游戏本体
> (`EM-Win64-Shipping.exe`) 之间的本机通讯协议，以及 DNA Builder 侧兼容接收端的实现约定。
>
> 接收端代码：`apps/web/src-tauri/src/submodules/afk_protocol.rs`（纯协议：分帧 + 解码）、
> `apps/web/src-tauri/src/submodules/afk_bridge.rs`（管道服务端 + 运行状态 + Tauri 事件）、
> `apps/web/src/api/afkSupport.ts`（前端调用与事件订阅）、
> `apps/web/src/store/afkSupport.ts`（事件消费与 UI 状态）、
> `apps/web/src/components/AfkSupportSetting.vue`（设置页开关与事件列表）。
>
> 结论均来自对官方程序的静态逆向（IL 反编译）、游戏二进制字符串分析与管道上的真实报文抓取；
> 每个断言都标注了**来源**，`[推断]` 表示未直接观测。
>
> **版本沿革**：2026-12-01 客户端更新把管道名从 `TBH_RewardPipe` 改为 `AFKSupport_RewardPipe`，
> 并新增 `account` / `charlist` / `charpanel` 三种消息与 `death` 角色状态；传输层与帧格式未变。

---

## 1. 一句话结论

游戏是**命名管道客户端**，官方工具是**服务端**；单向、UTF-8、**一行一条 JSON**（行尾 `\n`）、无握手无 ACK。
因此**任何人都可以顶替官方工具当服务端**——代价是与官方工具互斥（同一个管道名同一时刻只应有一个服务端在用）。

```
EM-Win64-Shipping.exe  ──(写, 一行一个 JSON)──►  \\.\pipe\AFKSupport_RewardPipe  ◄──(读)  AFKSupport.exe / DNA Builder
```

## 2. 分析对象

| 项 | 值 |
|---|---|
| 工具 | `E:\game\Duet Night Abyss\DNA Game\EM\Binaries\Win64\AFKSupport\AFKSupport.exe`（170,917,536 B） |
| 托管程序集 | bundle 内 `AFKSupport.dll`，17,400,320 B，SHA-256 `c9dd4692d946d0e8b6826dc10df140df735b1151228785012d361df5c24d013c` |
| 运行时 | .NET 8.0（`net8.0` + `Microsoft.WindowsDesktop.App 8.0.20`，WPF），单文件自包含发布 |
| 程序集版本 | `AFKSupport/1.0.0`（`AFKSupport.deps.json`） |
| 命名空间 | `TBH_TaskbarRewardWidget`（进程内类名，与游戏内 "TBH" 代号一致） |
| 签名 | DigiCert G4 Code Signing |
| 日志 | `%LOCALAPPDATA%\AFKSupport\widget.log`（新版；旧版文件名 `tbh_widget.log`） |
| 配置 | `%LOCALAPPDATA%\AFKSupport\settings.json`、`<安装目录>\Res\config\app.json` + `rewards.json`、`Res\Runtime\{display,manifest}.json`、`Res\lang.json` |
| 游戏侧 | `EM-Win64-Shipping.exe` 内嵌 UTF-16 字符串 `AFKSupport_RewardPipe`（写死管道名，旧版不在二进制中出现同名旧串） |

旧版（2026-10 抓取时）：`AFKSupport.exe` 170,901,152 B，dll SHA-256 `c1def04c…f82`，管道名 `TBH_RewardPipe`，日志 `tbh_widget.log`。

### 2.1 解包方法（可复现）

`AFKSupport.exe` 是 .NET 单文件 bundle（原生 apphost + 内嵌托管程序集，未压缩）。文件尾部是
Authenticode 签名，bundle 文件表在签名之前：每项为
`int64 offset int64 size int64 compressedSize uint8 type <7bit-len> path`（`type`：1=Assembly，
2=Native，3=DepsJson，4=RuntimeConfigJson）。锚定表尾的 `AFKSupport.dll` 路径串向前解析即可切出
全部 443 个内嵌文件（`compressedSize` 全为 0）。`ilspycmd` 可直接反编译取出的 `AFKSupport.dll`。
提取脚本样本：`.tmp/afk-extract/extract_v2.py`（随用随弃，不入库）。

## 3. 传输层

### 3.1 管道

| 项 | 值 | 来源 |
|---|---|---|
| 管道名 | `AFKSupport_RewardPipe`（旧版 `TBH_RewardPipe`） | `Res/config/app.json` → `"pipeName"`；`AppConfig.PipeName` 默认值同；游戏二进制 UTF-16 硬编码 |
| 完整路径 | `\\.\pipe\AFKSupport_RewardPipe` | 同上 |
| 服务端访问 | `PIPE_ACCESS_INBOUND`（`PipeDirection.In`） | `PipeServer.RunAsync` 反编译 |
| 客户端访问 | 只需写权限 | 由 inbound 决定 |
| 传输模式 | `PipeTransmissionMode.Byte`（字节流，非消息模式） | 同上 |
| 最大实例数 | `1` | 同上（`maxNumberOfServerInstances = 1`） |
| 异步 | `PipeOptions.Asynchronous` | 同上 |
| 服务端缓冲 | 由运行时默认值决定（官方未指定） | `[推断]` |

服务端创建代码（反编译原文语义，`TBH_TaskbarRewardWidget.PipeServer`）：

```csharp
NamedPipeServerStream pipe = new NamedPipeServerStream(_pipeName, PipeDirection.In, 1,
                                                       PipeTransmissionMode.Byte, PipeOptions.Asynchronous);
await pipe.WaitForConnectionAsync(ct);
using StreamReader reader = new StreamReader(pipe, Encoding.UTF8, detectEncodingFromByteOrderMarks: false, 1024, leaveOpen: true);
while (!reader.EndOfStream && !ct.IsCancellationRequested) {
    string text = await reader.ReadLineAsync(ct);
    if (!string.IsNullOrWhiteSpace(text)) _onMessage(text);
}
```

### 3.2 方向与握手

- **严格单向**：服务端只有读通道，官方工具**从不回写**（`PipeDirection.In`，全工程无管道写入代码）。
- **无握手、无版本协商、无 ACK、无心跳**：连上就开始逐行发。
- **无鉴权**：任何本机进程都能创建同名服务端；管道上没有任何身份校验字段。

### 3.3 帧格式

- **一行一条 JSON**：行尾是 `\n`（LF）。`[已验证]` 2026-12-01 23:43 在新管道上抓到的每一帧 hex 均以 `0A` 结尾。
  接收端仍应三种分隔符都接受（`\r\n` / `\n` / `\r`，与 `StreamReader.ReadLine` 语义一致）。
- **无长度前缀**，无帧头，无结束标记；管道是字节流，单次 `Read` 的边界与消息边界无关
  （实测连接瞬间的回放 burst 中一帧一次 `Read`，但这是巧合不是协议）。
- **编码 UTF-8**，不带 BOM（`detectEncodingFromByteOrderMarks: false`），中文以 UTF-8 三字节出现。
- 空行/纯空白行被丢弃（`string.IsNullOrWhiteSpace`）。
- 单行大小：实测 40~90 字节（`character`/`dungeon`/`chat` 帧）。`[推断]` 游戏不会发超过数千字节的单行。
- JSON 是**单层扁平对象**，`System.Text.Json` 解析，字段名区分大小写。

### 3.4 游戏侧客户端行为（2026-12-01 版，字符串证据）

游戏二进制里 `AFKSupport_RewardPipe` 附近的日志字符串揭示了完整的 worker 模型：

| 字符串 | 含义 |
|---|---|
| `Creating pipe worker for pipe: %s` / `Pipe worker thread started for pipe: %s` | 游戏为管道创建独立 worker 线程 |
| `Trying to connect pipe` / `CreateFile failed, err=%d, will retry.` / `CreateFile succeeded, pipe handle acquired.` | 连接失败会**重试**（实测：服务端建实例后 30 秒内游戏连上） |
| `Connected to taskbar widget pipe.` / `Disconnecting pipe.` | 连接生命周期日志 |
| `EnqueueMessage: queue size=%d, msg=%s` | **消息先进队列**，管道不可用时攒着 |
| `Failed to connect to taskbar widget pipe after %d attempts. Worker will idle until next message.` | 重试若干次后 worker 休眠，**等下一条消息再醒** |
| `Pipe not available, retry in 0.1s...` | 发送路径的短重试 |
| `Failed to write to taskbar widget pipe, message requeued, reconnecting.` | 写失败：消息回队列 + 重连 |
| `EnqueueShutdownMessage: shutdown payload registered.` / `ShutdownWidget: shutdown message not confirmed within 0.3s, proceeding anyway.` | 退出时尽力发一条 `shutdown`，不等确认 |
| `LaunchWidget called: enabled=1, editor=%d, path=%s, pipe=%s` / `Launched taskbar widget: %s` | **游戏会自己启动 `AFKSupport.exe`** |
| `Taskbar widget launch skipped: not a supported platform (Windows PC, non-cloud-game only).` | 仅 Windows PC 非云游戏平台 |
| `Taskbar widget launch skipped because bEnableTaskbarRewardWidget is false.` | 存在开关 `bEnableTaskbarRewardWidget`（cvar 或配置） |
| `Taskbar widget is already running, launch skipped.` | 已在跑则不重复启动 |
| `Shipping widget exe not found (%s), falling back to dev path: %s` → `AFKSupport/AFKSupport.exe` | 启动路径 = `<游戏目录>\AFKSupport\AFKSupport.exe` |

**推论**：进入挂机场景时游戏拉起官方浮窗并建 worker 连接管道。官方浮窗若因管道被占而收不到事件，
用户看到的就是「官方浮窗在跑但没数据」——与 DNA Builder 抢管道的表现一致（见 §6.2）。
`bEnableTaskbarRewardWidget` 若可由玩家配置关闭，则理论上可以让游戏完全不拉官方浮窗。`[未验证]`

### 3.5 服务端生命周期（官方工具）

1. `MainWindow` 构造：`new PipeServer(appConfig.PipeName, HandlePipeMessage, TimeSpan.FromSeconds(appConfig.Pipe.DisconnectCloseSeconds))`
   并 `Start()`；`disconnectCloseSeconds` 默认 3（新版 `app.json` 的 `pipe.disconnectCloseSeconds`）。
2. 连接建立后逐行读，每行先 `Read line: <原文>`，再 `HandlePipeMessage called: <原文>`。
3. 客户端断开 → 重建实例继续等连接；同时启动**自动关闭倒计时**（默认 3 s）：倒计时内无人重连且
   曾收到过至少一条消息，则 `OnPipeClientTimedOut: game is gone, closing widget.`，浮窗自行退出。
   重连则取消倒计时（`client reconnected, disconnect countdown cancelled.`）。
   → 说明**游戏在挂机结束/退出时会主动断开管道**，官方浮窗靠这个判断游戏离场。
4. 进程退出：`PipeServer.Dispose()` → `Stop()`。

### 3.6 单实例与权限

- 官方工具用命名互斥体 `TBH_TaskbarRewardWidget_SingleInstance` 保证只跑一个实例（类名沿用旧代号）。
- 该互斥体**只保护官方工具自身**，不保护管道。管道本身也没有 ACL，默认继承创建者 DACL（同用户可读写）。
- **冲突语义**：管道名 + 服务端 `maxNumberOfServerInstances = 1` 意味着同一时刻只应有一个「活跃服务端」。
  若官方工具与 DNA Builder 同时运行，事件流归属不确定 → 见 §6 切换方式。

## 4. 消息 Schema

分发逻辑（`MainWindow.HandlePipeMessage`，2026-12-01 版反编译）：

- `type` 缺省（或不是字符串）= `"reward"`。
- `switch (type)` 精确匹配（区分大小写）：`shutdown`、`language`、`hittest`、`history`、
  `craftpanel`、**`charpanel`**（新）、`scroll`、`settings`、`tab`、`zoom`、
  **`charlist`**（新）、**`account`**（新）、`character`、`monster`。
- 之后再用 `OrdinalIgnoreCase` 依次比较 `craft` → `dungeon` → `chat`。
- **兜底是 reward**：只要对象里有 `name`（字符串）就当成奖励；没有 `name` 则记日志丢弃
  （`HandlePipeMessage: reward message missing 'name' field.`）。
- 字段类型严格按 `JsonElement.ValueKind` 校验，类型不符等于字段缺失（例如 `id` 是字符串时
  `character`/`monster` 会被丢弃；`dungeon.id` 则同时接受数字与字符串）。

### 4.1 数据类消息（DNA Builder 关心这些）

| type | 字段 | 类型 | 必填 | 默认 | 语义 |
|---|---|---|---|---|---|
| `reward` | `name` | string | ✅ | — | 物品名（本地化后的中文，如 `透析·缠缚`） |
| | `id` | number(int32) | ❌ | 0 | 物品 ID（`51007`） |
| | `rarity` | number(int32) | ❌ | 1 | 品质 1..5（5 = 金色） |
| | `count` | number(int32) | ❌ | 1 | 数量 |
| `craft` | `name` | string | ✅ | — | 铸造产物名；缺失则整条丢弃 |
| | `rarity` | number(int32) | ❌ | 1 | 品质 |
| | `count` | number(int32) | ❌ | 1 | 数量 |
| `dungeon` | `id` | number 或 string | ❌ | `""` | 副本/委托 ID（实测 `"616006"` / `"24103"` 字符串、`616006` 数字皆有） |
| | `status` | string | ✅ | `""` | `enter` / `complete`（大小写不敏感）；其它值在 `AddDungeonStatus` 里跳过 |
| | `name` | string | ❌ | `""` | 副本/委托名（`避险`、`驱离/更多升华装备`、`螺旋迷境`） |
| `character` | `id` | number(int32) | ✅ | — | 角色 ID（`4103`）；缺失或非数字整条丢弃 |
| | `skin` | number(int32) | ❌ | null | 皮肤 ID |
| | `state` | string | ❌ | `"idle"` | `idle` / `combat` / **`death`**（新；其它值按原样透传） |
| | `name` | string | ❌ | `""` | 角色显示名（`黎瑟·浴火`） |
| | `scene` | string | ❌ | null | 背景场景 ID（`BG01`..`BG07`） |
| `monster` | `id` | number(int32) | ✅ | — | >0 强制指定刷怪，≤0 恢复随机 |
| `chat` | `team` | number(int32) | ❌ | 0 | 队伍未读数 |
| | `world` | number(int32) | ❌ | 0 | 世界（协会）未读数 |
| | `party` | number(int32) | ❌ | 0 | 私聊未读数 |
| | `count` | number(int32) | ❌ | — | 兼容字段，等价于 `party`（覆盖写入） |
| `language` | `lang` | string | ❌ | `""` | 游戏语言（`zh` / `zht` / …），首次生效后忽略后续 |
| **`account`**（新） | `uid` | number(int32) | ❌ | 0 | 当前登录账号 UID；≤0 被官方忽略。游戏侧日志 `SendAccount called: uid=%d` |
| **`charlist`**（新） | `characters` | array | ❌ | `[]` | 账号已拥有角色列表；逐元素取 `id`(int32)，非数字元素静默忽略。游戏侧日志 `SendTaskbarCharacterList called: count=%d` |

### 4.2 控制类消息（官方工具 UI 指令，DNA Builder 只透传不执行）

| type | 字段 | 说明 |
|---|---|---|
| `shutdown` | — | 关闭工具 |
| `history` | — | 切换历史面板 |
| `craftpanel` | — | 切换铸造面板 |
| **`charpanel`**（新） | — | 切换角色选择面板 |
| `settings` | — | 切换设置面板 |
| `tab` | `index` (int) | 选中设置页签 |
| `scroll` | `value` (double) | 历史列表滚动偏移 |
| `zoom` | `value` (double) | 窗口缩放 |
| `hittest` | `x`,`y` (double) | 命中测试调试（工具把结果写日志） |

> 这些指令由游戏侧 UI 发出（游戏内按钮/热区驱动工具窗口），是**游戏 → 工具**的控制通道，
> 与奖励数据共用一条管道。DNA Builder 收到后仅记录原始 `type`，不改变自身行为。

### 4.3 消费侧行为（官方工具，供对齐语义）

- `reward` → `AddReward(name, rarity, count, itemId)`：进历史列表 + 漂浮提示（品质配色）。
- `craft` → `AddCraftReward(...)`：`CraftingCompleteNotify` 关闭时只打日志不显示。
- `dungeon` → `AddDungeonStatus(id, status, name)`：status 不是 enter/complete 直接跳过；
  `enter`/`complete` 都进历史。文本模板 `Main.DungeonEnter(NoLevel)` / `Main.DungeonComplete(NoLevel)`。
- `character` / `monster` → 驱动任务栏浮窗的像素战斗动画；`death` 状态有独立 sprite sheet。
  新版支持 `AutoSyncCharacter` 关闭时用手动选择角色（`ManualCharId`）覆盖游戏推送。
- `charlist` → 更新已拥有角色集合，校验手动角色选择（不属于该账号则清除）。
- `account` → 切换账号档案（`%LOCALAPPDATA%\AFKSupport` 下按 uid 分设置），清空会话状态
  （未读数/历史/铸造列表）。
- `chat` → 未读数角标。

**没有去重**：官方工具对重复帧来者不拒（实测同一副本 complete 一秒内出现几十次，全部入列）。
DNA Builder 侧必须自己按内容+时间窗去重。

## 5. 真实样本

### 5.1 2026-12-01 抓取（新管道 `AFKSupport_RewardPipe`）

抓取方法：自建 .NET 管道服务端（与官方同参数：byte + inbound + maxInstances=1）监听新管道名，
**游戏在 30 秒内主动连上**，随即回放积压事件（连接后 17 ms 内 40+ 帧）。每帧 hex 均以 `0A` 结尾：

```
{"type":"character","id":4103,"state":"combat","name":"黎瑟·浴火","scene":"BG06"}\n
{"type":"chat","team":0,"world":0,"party":1}\n
{"type":"character","id":4103,"state":"idle","name":"黎瑟·浴火","scene":"BG06"}\n
{"type":"dungeon","id":"24103","status":"enter","name":"驱离/更多升华装备"}\n
{"type":"character","id":2102,"state":"idle","name":"伊薇","scene":"BG06"}\n
{"type":"dungeon","id":"24104","status":"complete","name":"避险/更多精锻材料"}\n
{"type":"dungeon","id":"24001","status":"enter","name":"螺旋迷境"}\n
{"type":"dungeon","id":"24002","status":"complete","name":"螺旋迷境"}\n
{"type":"character","id":3202,"state":"combat","name":"卡米拉","scene":"BG06"}\n
```

观察：
- 新协议帧格式与旧版逐字段一致（`character`/`dungeon`/`chat` schema 未变）。
- **积压回放依旧**：连接瞬间把挂机历史一次性推完。
- 新版 dungeon 名带斜杠后缀（`驱离/更多升华装备`），是副本名的本地化格式变化，非协议变化。
- 本次抓取未出现 `account` / `charlist` / `charpanel` / `craft` / `monster` / 控制类帧——
  它们的存在性由官方反编译分支与游戏侧发送日志字符串（`SendAccount called: uid=%d` 等）共同证明。`[未实测]`

### 5.2 2026-10-22 抓取（旧管道 `TBH_RewardPipe`，schema 未变的类型仍有效）

```
{"type":"reward","id":51007,"name":"坚守","rarity":5,"count":1}
{"type":"dungeon","id":"616006","status":"complete","name":"避险"}
{"type":"character","id":4103,"state":"combat","name":"黎瑟·浴火","scene":"BG06"}
{"type":"language","lang":"zh"}
```

流量模型：连接后第一秒 100 帧积压回放，之后事件驱动；119 帧里只有 32 条不同内容（重复帧必须由接收端去重）。

## 6. DNA Builder 接收端

### 6.1 角色选择

协议只有一种可行实现：**我们当服务端**（`PIPE_ACCESS_INBOUND` 等价物），因为游戏是客户端且从不读。
Rust 侧用 `tokio::net::windows::named_pipe::ServerOptions` 建实例，逐行读；官方工具不可能与我们共存于同一条活跃连接。

### 6.2 与官方工具的互斥

- **不要同时开**。两边都当服务端时，游戏 worker 的每一次连接会被其中一边接走，另一边一直空等；
  更麻烦的是**游戏自己会启动官方 `AFKSupport.exe`**（见 §3.4），所以「用户不主动开官方浮窗」并不等于它不跑。
- 官方工具那边没有错误提示（`CreateNamedPipe` 同名多实例仍可能成功，随后一直 `Waiting for connection`）。
- 新版额外变量：官方浮窗在游戏断开管道 3 秒后会**自行退出**（`disconnectCloseSeconds`）——
  如果它从未连上（管道被我们占着），退出逻辑不触发，因为要求「曾收到过至少一条消息」。
- 切换方式（都是用户操作，程序不代劳）：
  1. 退出 DNA Builder 的接收功能（设置页开关 → `afk_bridge_stop`，会释放管道实例）；
  2. 再启动官方 `AFKSupport.exe`（或在游戏里重进挂机场景让它拉起）；
  3. 反之若要切回 DNA Builder：先关官方工具，再开 DNA Builder 开关。
- 开关**默认关闭**，避免用户装了 DNA Builder 就无感抢走官方浮窗的管道。

### 6.3 实现要点

| 关注点 | 实现 |
|---|---|
| 重连 | 单实例循环：`connect` → 读循环 → 断开后重建实例（同官方 `RunAsync`），重试间隔 1 s |
| 任务派生 | `afk_bridge_start` 是同步命令，必须用 `tauri::async_runtime::spawn`；在同步上下文里直接 `tokio::spawn` 会因「no reactor running」panic |
| 互斥检测 | 建实例时带 `FILE_FLAG_FIRST_PIPE_INSTANCE`：官方工具已经占着管道名时 `create` 直接失败，设置页显示错误并每秒重试，而不是两个服务端同时静默监听 |
| 编码 | 按 UTF-8 严格解码；非法序列用 `from_utf8_lossy` 兜底并计一次丢弃 |
| 分帧 | 自写行切分，接受 `\r\n` / `\n` / `\r`（实测游戏发 `\n`）；不依赖单次 `read` 边界 |
| 背压/半包 | 累积缓冲 + 上限（1 MiB）保护，超限丢半包并重同步 |
| 解析 | `serde_json` → 归一化 `AfkEvent`（`kind` + 强类型字段 + `raw`），与 §4 的默认值/校验逐条对齐 |
| 前端 | `app.emit("afk-support://event", payload)`；状态变更 `app.emit("afk-support://status", …)` |
| 去重 | 前端 store 以「kind + 关键字段 + count」在 3 s 窗口内去重（回放 burst 大量重复） |
| 权限 | 不写游戏目录、不注入、不读游戏内存；只创建/读取本机命名管道 |

## 7. 已知边界与未决项

| 项 | 状态 |
|---|---|
| 管道名会不会被配置改写 | 会（`app.json.pipeName`）；接收端把它当常量 `AFKSupport_RewardPipe`，不读官方配置文件。游戏侧写死在二进制里 |
| 游戏何时发起连接 | `[部分验证]` worker 在消息驱动下重试：服务端建实例后 30 s 内连上（2026-12-01 实测）；空闲时 `worker will idle until next message`，进入挂机场景产生消息即触发 |
| 行尾 | `[已验证]` `\n`（LF），接收端三种都接受 |
| 单行编码 | UTF-8 无 BOM（官方 `StreamReader` 参数确定；实测中文三字节一致） |
| 是否有多客户端并发 | 否，官方只接受 1 个；游戏侧只有一个 worker |
| 协议版本号 | 不存在 |
| 消息签名/加密 | 不存在 |
| `bEnableTaskbarRewardWidget` 能否关闭游戏侧自动拉起 | `[未验证]` 若可配置（cvar/ini），是避免与官方浮窗互斥的正解 |
| `account`/`charlist`/`charpanel` 实际帧 | `[未实测]` schema 按官方解析逻辑对齐，等真机抓到后补样本 |
| 会话期间工具崩溃 | 游戏侧把积压事件留到下次连接再补发（积压回放 burst 证明） |

## 8. 验证记录

### 8.1 已实测（真机、真字节）

| 项 | 手段 | 结果 |
|---|---|---|
| 游戏持续重试连接 | 自建服务端监听 `AFKSupport_RewardPipe`（游戏运行中，挂机进行中） | 建实例 30 s 内游戏连上并回放积压（2026-12-01 23:43） |
| 行尾 | 上述抓取逐帧 hex | 全部 `0A`（LF） |
| 新协议 schema 兼容 | 抓取的 character/dungeon/chat 帧逐字段比对旧 schema | 完全一致 |
| 服务端可建同名管道 | `CreateNamedPipeW` 自建实例 | 成功 |
| 真实帧解码 | 用真实帧跑 `parse_event` | 协议单测全绿（`REAL_CHAT` / `REAL_DUNGEON_NEW` 等） |
| 分帧健壮性 | 把真实帧按 3 字节切片喂 `LineSplitter`（含 `\r\n` 被切断） | 还原完整帧，逐条解析成功 |
| 管道端到端 | 真实命名管道（与生产同参数）+ 仅写客户端，写入多帧 | 服务端逐条收到并解码 |

> 端到端测试用独立管道名 `\\.\pipe\AFKSupport_RewardPipe-DnaBuilderTest`，不占生产管道。
> 应用 crate 的 `cargo test` 在本机因原生依赖（opencv/DirectML 链）加载报
> `0xC0000139 STATUS_ENTRYPOINT_NOT_FOUND`（`--list` 阶段即失败，与本改动无关，仓库 CI 也不跑它），
> 因此上述测试是把 `afk_protocol.rs` 用 `#[path]` 引到独立 crate 后执行的。

### 8.2 未实测

1. `account` / `charlist` / `charpanel` / `craft` / `monster` / 控制类的真实帧——
   存在性有反编译与游戏字符串双重证据，字段 schema 按官方解析端对齐。
2. `bEnableTaskbarRewardWidget` 的配置入口与效果。
3. 游戏主动断开管道的时机（挂机结束？退出游戏？）——官方浮窗的 3 s 自动关闭逻辑暗示存在主动断开。
