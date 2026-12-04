---
name: db-style
description: DNA Builder 资料库（/db）页面风格改造标准。对 apps/web/src/views/DB*.vue 及其 DetailItem 子组件做 Home 设计语言统一改造时使用，定义卡片分层、方章、下划线搜索、章节头等可复制的类名配方与禁则。
---

# DB 页面风格改造标准（Home 设计语言）

以 `apps/web/src/views/DBCharListView.vue`、`apps/web/src/components/DBCharDetailItem.vue`、`apps/web/src/components/CharSkillShow.vue` 为**唯一权威参考实现**。改造前先通读这三个文件。

> 组件库已替换为 `packages/dob-ui`（daisyUI 的 db-style 分支，类名与 daisyUI 完全一致、**无前缀**）：
> `input` / `select` / `textarea` 默认即下划线，`btn` 默认即方章，`card` 默认即半透明纸面，
> `badge` 默认即直角半透明底。本文的工具类配方仍然有效（显式工具类优先级高于组件层），
> 需要精确控制时用配方，通用控件直接用组件类。详见 `.agents/docs/dob-ui.md`。

## 设计原则

1. **纸面直角美学**：直角（`rounded-xs` 或无圆角）、细边框、hairline 分隔线；禁止 `rounded` / `rounded-full` / `rounded-lg` 药丸胶囊。
2. **半透明分层**：页面不设实底背景色（去掉根节点 `bg-base-100` 等），靠窗口本体 `bg-base-100/30`、内容区 `bg-base-200/50` 透出透明窗体或自定义底图。
3. **主色克制强调**：primary 只用于选中态、序号块、数值、kicker 徽记、下划线指示条。
4. **子页面无页头**：/db 下所有页面都是 ResizeableWindow 的子页面，**禁止**添加 hero/header 大标题区。
5. **等宽对齐**：`font-mono` 本身就是等宽，不再叠加 `tabular-nums`；只有时间显示用 `font-orbitron`＋`tabular-nums`，纯数值（计数、分数、等级）只用 `font-orbitron`。装饰性**纯英文**小标用 `font-mono text-[0.625rem] uppercase tracking-[0.2em] text-base-content/40`（kicker 专用，原 10px 的 rem 等价，随 UI 缩放）；含中文的文本禁止 font-mono（见禁则清单）。
6. **动画不进祖先**：任何 opacity/transform 入场动画（含 `animate-ef-rise`）只能加在「自身带 backdrop-filter」或「无 blur 后代」的元素上；需要容器级交错入场用 `.stagger-rise`（详见动效章节）。

## 卡片分层体系（严格两级，不得混用）

| 层级       | 类名配方                                                                                                         | 用途                                            |
| ---------- | ---------------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| 外层区块卡 | `rounded-xs border border-base-content/10 bg-base-100/60 p-3 backdrop-blur-sm`                                   | 页面顶级 section（属性、技能、溯源、筛选区…）   |
| 内层小卡   | `rounded-xs border border-base-content/10 bg-base-content/3 p-2.5`                                               | 外层卡内的条目卡（皮肤条目、子技能、武器名片…） |
| 属性格     | `flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-2` | 键值对小格                                      |
| 数值文本   | `font-orbitron text-[0.8125rem] font-semibold text-primary`                                                           | 属性数值、计数（原 13px 的 rem 等价，随 UI 缩放）                                  |

规则：

- `backdrop-blur-sm` **只加在外层区块卡和列表项卡上**；内层小卡不加（父级已 blur）。
- 旧样式映射：`p-3 bg-base-200 rounded` → 外层区块卡；`p-2/p-3 bg-base-300 rounded` → 内层小卡或属性格。

## 分组禁止套卡（嵌套层级卡禁令）

**不得为表达层级/分组关系在外层区块卡内再套一层「分组卡」。** 卡片只承载两类内容：

1. **外层区块卡**：页面顶级 section（一个页面可以有多个）。
2. **条目卡**：一个条目/实体一张卡（皮肤条目、子技能、武器名片、词条、波次…），即「内层小卡」。

分组层一律用**平级小标题行 + hairline** 表达，禁止包卡：

```html
<div v-for="group in groups" :key="group.key">
    <div class="mb-2 flex items-center gap-2">
        <span class="text-sm font-medium">{{ group.name }}</span>
        <CopyID v-if="group.id" :id="group.id" />
        <span class="h-px min-w-8 flex-1 bg-base-content/10" aria-hidden="true" />
        <!-- 右侧可放计数 / 全选 / 清空等纯文本或按钮操作 -->
    </div>
    <div class="grid grid-cols-4 gap-2 lg:grid-cols-8">
        <XxxItem v-for="item in group.items" :key="item.id" ... />
    </div>
</div>
```

组与组之间靠 `space-y-*` 间距分隔；组量大到值得独立成区时，拆成多个外层区块卡（各自带 SectionHeader），而不是在一张卡内套卡。

**判定测试**：把中间那张卡的 wrapper 去掉后，里面剩下的若只有「一行组标题 + 可独立平铺的条目」，这张卡就是纯层级壳——必须拆平。**与条目数量无关**：label + 单个 RewardItem/单块内容同样违规（分组壳的定性看「wrapper 是否只起层级作用」，不看条目数）；纯文本说明段落的描边框属于单块内容、不算分组壳，但能用纯文本就别包卡。
条目卡若携带**自身事实内容**（自身的属性行、描述、成本，而不只是包着下级条目），它代表一个实体条目，允许存在；其下级条目平铺为**兄弟节点**（同样用标题行分隔），不得再嵌在条目卡内部。

允许的例外（不算层级卡）：

- 键值行/属性格/内容行（`flex justify-between … px-2.5 py-2`、 bordered input row）是**内容**不是层级。
- 功能性镶嵌面：滚动容器（`max-h-* overflow-y-auto`）、棋盘/画布容器——容器本身就是交互表面。
- 徽章/方章/图标盒等微件。
- 单块纯内容（一段说明文字的描边框）不算分组，但能用纯文本就别包卡。

反面案例（`AutoBuild.vue` 修正前）：SETTINGS 外层卡内，每个 MOD 槽位类型（角色/近战/远程）各套一张分组卡，卡内只有「类型名+计数+全选/清空」标题行和 MOD 格子网格——纯层级壳，拆平为标题行+网格。

正面参考：`DBWeaponDetailItem.vue` 的「招式魔之楔」——`技能名+CopyID+hairline` 小标题行下直接平铺条目卡；`DBCharDetailItem.vue` 的皮肤条目卡（条目卡承载自身内容）。

## 章节头

外层区块卡的标题一律用现成组件（自动导入，无需 import）：

```html
<SectionHeader no-animate compact kicker="ATTRIBUTES" :title="$t('char-build.base_attr')" />
```

- `kicker` 用装饰性英文大写（LEVEL / ATTRIBUTES / BONUS / SKILLS / TRACE / SIGNATURE…）。
- 右侧附加内容放 `<template #trailing>`。
- 列表页顶部如需页面级标题行，可用 kicker + hairline 组合，但**不做**大标题 header。

## 档案头（详情页 `DB*DetailItem.vue` 的 `<header>`）

四件套**缺一不可**，`DBCharDetailItem.vue` 是基准：

```html
<header class="relative overflow-hidden border-b-2 border-primary pb-4">
    <!-- 引导线网格（装饰性，随主题明暗） -->
    <div
        class="pointer-events-none absolute inset-0"
        style="
            background-image:
                linear-gradient(to right, color-mix(in oklab, var(--color-base-content) 7%, transparent) 1px, transparent 1px),
                linear-gradient(to bottom, color-mix(in oklab, var(--color-base-content) 7%, transparent) 1px, transparent 1px);
            background-size: 26px 26px;
            mask-image: linear-gradient(to bottom, black, transparent 85%);
        "
        aria-hidden="true"
    />
    <!-- 右上角斜切楔形 -->
    <span
        class="pointer-events-none absolute top-0 right-0 h-8 w-8 bg-primary [clip-path:polygon(100%_0,100%_100%,0_0)]"
        aria-hidden="true"
    />
    <div class="relative flex items-start gap-3.5">
        <div class="min-w-0 flex-1">
            <p class="mb-2 inline-flex items-center gap-2 text-[0.625rem] font-semibold tracking-[0.32em] text-primary uppercase">
                <span class="h-px w-6 bg-primary" aria-hidden="true" />
                Character File
            </p>
            <div class="relative flex flex-wrap items-center gap-x-2 gap-y-1">
                <SRouterLink class="truncate font-orbitron text-xl font-bold leading-tight tracking-tight text-base-content transition-colors duration-150 hover:text-primary sm:text-2xl">…</SRouterLink>
                <CopyID :id="char.id" />
            </div>
        </div>
    </div>
</header>
```

规则：

- **每个直接子内容元素都要加 `relative`**（两个 absolute 装饰层在下、内容在上），漏加会被网格/楔形盖住。
- 标题：链接加 `transition-colors duration-150 hover:text-primary`；纯文本标题（`h2`/`span`）去掉这两项。
- **`leading-none` → `leading-tight`**：`truncate` 的 `overflow:hidden` 会把 CJK 墨迹切掉 0.5~1px。
- ⚠️ **含 `top-full` 绝对浮窗的 header 例外**：写成 `relative z-10 border-b-2 border-primary pb-4`，
  `z-10` 必需（否则被后续 `backdrop-blur` 的 section 盖住、点不到），**且绝不能带 `overflow-hidden`**（会裁掉浮窗）。
  见 `topics/floating-panel-layer.md`。
- 原本是「flex 名片头」的组件（图标 + 标题并排）改档案头时，**要自己包一层 `relative flex items-center gap-3`**，
  否则图标与文字块会竖排。
- 内嵌型组件（`DBIronSurvival` / `DBForge` / `DBFishSpot` 这类嵌在别页里的）**不加档案头**，
  只做「外层区块卡 + SectionHeader + 内层小卡/属性格」与违规项清理。

## 方章（chip / toggle）

筛选值 chip 直接用 dob-ui 的 `btn`（默认即方章，见 `.agents/docs/dob-ui.md` 映射表）：

```html
<button type="button" class="btn btn-xs whitespace-nowrap" :class="active ? 'btn-primary' : ''"></button>
```

- 未选态不用再写边框/文字/hover（plain `btn` 默认透明底 + 细边框 + 主色悬停）；
- 选中态只加 `btn-primary`（实底主色 + primary-content 文字，与旧 `border-primary bg-primary …` 等价）；
- 数字 chip 追加 `font-mono`（本身等宽，不叠 `tabular-nums`）；禁用追加 `disabled:cursor-not-allowed disabled:opacity-40`；
- 变体 tone（危险/描边主色）保留自己的颜色 token 覆写 `btn`，只删底座部分，例如：
  `class="btn btn-xs whitespace-nowrap border-error/40 text-error/80 hover:border-error hover:bg-error/10 hover:text-error"`；
- 静态常选按钮（如抽卡/连抽）直接 `class="btn btn-xs whitespace-nowrap btn-primary"`。

过滤器开关方章（tint 选中，dob-ui 暂无等价组件，保留手写；底座已统一为 `btn btn-xs`，tint 分支原样保留在 `:class` 里）：

```html
<button type="button" class="btn btn-xs" :class="on ? 'border-primary bg-primary/10 font-semibold text-primary' : ''"></button>
```

筛选组标签（**纯英文**才配 mono/大写）：`mr-1 shrink-0 font-mono text-[0.625rem] uppercase tracking-[0.2em] text-base-content/40`；中文组标签用普通字体：`mr-1 shrink-0 text-[0.6875rem] tracking-wide text-base-content/55`（分别为原 10px / 11px 的 rem 等价）。

## 下划线搜索框

```html
<div class="relative">
    <Icon icon="ri:search-line" class="absolute left-0 top-1/2 h-4 w-4 -translate-y-1/2 text-base-content/35" />
    <input
        v-model="keyword"
        type="text"
        placeholder="..."
        class="w-full rounded-none border-b border-base-content/25 bg-transparent py-1.5 pl-7 pr-12 text-sm outline-none transition-colors duration-200 placeholder:text-base-content/35 focus:border-primary"
    />
    <span class="pointer-events-none absolute right-0 top-1/2 -translate-y-1/2 font-mono text-[0.6875rem] text-base-content/40"
        >{{ list.length }}</span
    >
</div>
```

## 输入框与选择框（统一控件标准）

### 下划线输入框（默认，替代 daisyUI `input input-*`）

```html
<input
    v-model="keyword"
    type="text"
    class="w-full rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] text-base-content outline-none transition-colors duration-150 placeholder:text-base-content/30 focus:border-primary"
/>
```

- 除「宽度/栅格/禁用/等宽数字」外，**其余类不得增删**：`w-full` / `w-24` / `col-span-*` 按布局补。
- 数值输入追加 `font-mono`（本身等宽，编辑态对齐）；**展示态**数值用 `font-orbitron text-[0.8125rem] font-semibold text-primary`。
- 只读/禁用：追加 `disabled:border-base-content/10 disabled:opacity-50`。
- 百分比输入（`usePercentInput` / `toInputDisplayValue`）只换 class，`step`、label 后缀与换算逻辑保持不变。
- 搜索框仍用上面的「下划线搜索框」配方（带图标与计数），不要混用。

### 下拉选择（统一用 `Select.vue`，禁止原生 `<select>`）

```html
<Select
    v-model="item.stepId"
    class="col-span-9 min-w-0 rounded-none border-b border-base-content/20 bg-transparent px-0.5 pb-1 text-[0.8125rem] outline-none focus:border-primary"
>
    <SelectItem v-for="option in options" :key="option.id" :value="option.id">{{ option.label }}</SelectItem>
</Select>
```

- `Select` / `SelectItem` / `SelectTrigger` / `SelectValue` **全局自动注册，不要写 import**。
- `class` 经 `$attrs` 落到 `SelectTrigger`（`SelectRoot` 是 renderless 节点），所以宽度与栅格类直接写在 `<Select>` 上。
- 变体：默认（配 `$attrs` 类，如上）/ `variant="ghost"` 透明紧凑 / `variant="chip"` 胶囊底（工具栏）。
- 自定义触发器用 `#trigger` 插槽 + `SelectTrigger` / `SelectValue`（如按钮式触发器）。
- 选项值支持 number/string，组件内置「值与选项文案」回填，不会回退成裸 ID。
- value 不可为空值，如果需要表达「未选择」用 `"-"` 代替。
- 结构映射：`<option v-for="x in xs" :key="k" :value="v">{{ label }}</option>` → `<SelectItem v-for="x in xs" :key="k" :value="v">{{ label }}</SelectItem>`；
  静态 `<option>` → 静态 `<SelectItem>`；`<option disabled>` → `<SelectItem disabled>`；`v-model` 原样保留。
- 受控写法：`:value="x" @change="h"`（handler 读 `$event.target.value`）→ `:model-value="x"` + `@update:model-value="h"`，
  handler 形参从 Event 改为**值本身**；能直改成 `v-model` 的就直改。`disabled` 直接透传。
- **非表单标签误用 daisyUI `input` 类的**（`<div class="input …">` / `<button class="input …">` 这类容器/展示块）：
  只摘掉 daisyUI 控件 token，保留其余类；**不要**套下划线配方（配方只给真正的 `<input>` / `<textarea>`）。

### 旧写法映射表

| 旧写法                                              | 新写法                                            |
| --------------------------------------------------- | ------------------------------------------------- |
| `input input-sm input-bordered w-full`              | 下划线输入框配方（+ 布局宽度类）                  |
| `input input-xs input-bordered w-24 font-mono`      | 下划线输入框 + `w-24 font-mono`                     |
| `input input-primary` / `input-ghost`（提交、内联） | 下划线输入框配方；提交动作交给方章按钮            |
| `<select class="select select-sm">…</select>`       | `<Select>` + `<SelectItem>`（禁止原生下拉）       |
| `<textarea class="textarea textarea-bordered">`     | 下划线输入框配方 + `resize-none`（多行加 `py-1`） |

## 主从列表页（master-detail）

列表项卡：

```html
<article
    class="group relative cursor-pointer overflow-hidden rounded-xs border backdrop-blur-sm transition-all duration-200 hover:-translate-y-0.5 active:scale-[0.99] animate-ef-rise motion-reduce:animate-none"
    :class="
        selectedId === item.id
            ? 'dbx-item-active border-primary/70 bg-primary/10'
            : 'border-base-content/15 bg-base-100/60 hover:border-primary/50'
    "
    :style="{ animationDelay: `${Math.min(index * 30, 300)}ms` }"
    @click="selectedId = item.id"
></article>
```

- 每个页面用自己的标记类前缀（`dbw-` / `dbm-` …），选中态必须带 `{prefix}-item-active` 类。
- 若页面调用 `useInitialScrollToSelectedItem()`，必须改为显式选择器：
  `useInitialScrollToSelectedItem({ selectedSelector: ".dbx-item-active" })`
- **切换选中必须重播入场动画**：右侧内嵌 DetailItem 必须绑定选中参数作为 key：
  `<DBXxxDetailItem :key="selectedXxxId" :xxx="selectedXxx" />`
- 选中项名称加 `text-primary`；可在左侧加主色竖条 `absolute inset-y-0 left-0 z-10 w-[3px] bg-primary`（选中时 opacity-100）。
- 底部统计条：`flex-none border-t border-base-content/15 px-4 py-2.5` + `text-[0.6875rem] tracking-wide text-base-content/50` 文本（含中文**不加 font-mono**，原 11px 的 rem 等价），数字用 `font-orbitron text-sm font-semibold text-primary`。
- 面板分隔线用 `border-base-content/10~15`（替代旧 `border-base-200`）。

## 动效（与毛玻璃的硬性约束）

- 入场：`animate-ef-rise motion-reduce:animate-none`（全局工具类，勿再写 keyframes）。
- 列表项 stagger：`:style="{ animationDelay: \`${Math.min(index * 30, 300)}ms\` }"`。
- **⚠️ 动画祖先会杀死后代毛玻璃**：Chromium 把"带 opacity/transform 动画（fill 保留）"的元素当作 backdrop root，其后代的 `backdrop-filter` 只能采样子树内部 → 模糊失效且动画结束时会跳变。因此：
    - `animate-ef-rise` 只允许加在「**自身带 backdrop-filter**」或「**无 blur 后代**」的元素上；
    - 容器需要子元素交错入场时，用全局工具类 **`.stagger-rise`**（style.css 已定义，直接子元素依次上浮，nth-child 延迟）——blur 卡片自己动，全程无跳变；
    - 排查口诀：剩余每个 `animate-ef-rise` 必须与 `backdrop-blur-*` 同元素，或其子树内没有任何 blur 元素。
- 禁止新增 `<style scoped>` 块；一切样式用 Tailwind 工具类表达。

## ID 展示与复制

- 实体 ID 一律用 `<CopyID :id="x.id" />`（普通方章样式），**禁止 `#{{ x.id }}` 纯文本形式**。
- compact 模式仅用于既有 hover 展开场景（父级需有 `group` 类），新代码默认非 compact。
- 序号/层数/楼层等非实体编号保留纯文本（如 `#{{ index + 1 }}`、深渊层数）。

## 稀有度/品质徽章

- 统一使用 `apps/web/src/utils/rarity-utils.ts`：
    - 徽章：`:class="getRarityBadgeClass(x.rarity)"`（返回完整方章配方——直角细边框 + 半透明底 + 同色系文字，接受数字或中文品质名）；调用处不要再补形状类
    - 文本：`getRarityName(x.rarity)`；图标底色渐变：`getRarityGradientClass(...)`
- ❌ 本地再写任何稀有度色表（`bg-gray-500 text-white` / `bg-X-200 text-X-800` 一律删除改走 util）。

## 弹窗与浮层

- 点击条目展开详情的交互一律改为弹窗，统一用现成组件 `SourceDetailDialog.vue`（reka-ui 封装）：
    ```html
    <SourceDetailDialog v-model="showDetail">
        <DBXxxDetailItem v-if="selected" :xxx="selected" />
    </SourceDetailDialog>
    ```
    它**没有内置标题头**（由内容自带的档案头承担标题，避免重复）；半透明毛玻璃面板 + 遮罩。
- 小型 popover / 下拉面板：`rounded-xs border border-base-content/15 bg-base-100/85 p-3 shadow-lg backdrop-blur-md`（不要纯 `bg-base-100`）。
- 全屏覆盖层：`bg-base-100/85 backdrop-blur-md`。

## 禁则清单

- ❌ **分组层级套卡**：在外层区块卡内为表达层级关系再套「分组卡」（wrapper 里只有标题行+可平铺条目）。分组用平级标题行+hairline，见「分组禁止套卡」章节
- ❌ 实底背景卡：`bg-base-200` / `bg-base-300` 作为卡片底色（图标稀有度渐变 `bg-linear-*` 除外）；页面根节点/详情包装页不得有实底（`bg-base-300` 等）
- ❌ `rounded-full` / `rounded-md` / `rounded-lg` 卡片与按钮（头像图片内 `rounded-xs` 可用）
- ❌ `text-white`（用 `text-primary-content`；数据驱动实色徽记如稀有度色表、副本类型色除外）
- ❌ 旧 daisyUI 实底控件类（`input-bordered` / `input-primary` 等）；`dob-ui` 的 `input` / `select` / `textarea` 已是下划线配方，`modal` / `btn-ghost` 图标按钮 / `toggle` / `checkbox` 等非列表控件可继续使用
- ❌ 手写方章底座（`shrink-0 cursor-pointer … rounded-xs border px-2 … active:scale`）：一律用 `btn btn-xs`，选中加 `btn-primary`；tint 开关只保留 `:class` 分支，底座同样走 `btn`（`btn-ghost` 图标按钮等非列表场景继续可用）
- ❌ 页面级 header / hero 区
- ❌ 新增 scoped CSS、!important hack
- ❌ 改动业务逻辑：script 中仅允许 ① 滚动定位选择器参数 ② 抽取重复属性行为 computed/函数（带中文 JSDoc）。所有 `$t()` 调用、数据流、事件处理保持不变。
- ❌ **font-mono 用于可能含中文的文本**：mono 字体栈无中文字形，配套 `uppercase` 与大字距对中文是灾难。移除 mono 时一并移除配套 uppercase/大字距（tracking-[0.1em~0.3em]）。**允许保留**：纯英文大写徽记 kicker、纯数字/ASCII 小字（ID、版本号、Lv、CD、百分比）。**禁止 `font-mono`＋`tabular-nums` 叠写**（mono 本身等宽）；只有时间显示用 `font-orbitron`＋`tabular-nums`，纯数值不加。
- ❌ 动画祖先包 blur 后代（见动效章节）——`animate-ef-rise` 与 `backdrop-blur-*` 必须同元素或无嵌套关系
- ❌ **`leading-none` 用在标题 / 可能换行或被 `truncate` 的文本上**：CJK 字形墨迹会被 `overflow:hidden` 切掉 0.5~1px，改 `leading-tight`。**允许保留**：徽章方章内部——`getRarityBadgeClass` 与 `CopyID` 自身就用 `leading-none`。
- ❌ `#{{ xxx.id }}` 纯文本实体 ID（改 CopyID）
- ❌ **px 固定像素字号**（`text-[10px]` / `text-[11px]` / `text-[13px]` 等不随 UI 缩放）：正文一律用 rem 系（`text-xs/sm/base/lg…`），微标注/数值/输入框用 rem 等价（10px→`text-[0.625rem]`、11px→`text-[0.6875rem]`、13px→`text-[0.8125rem]`，以 16px 为基准的精确等价，默认缩放下像素一致）。

## 其他约定

- 注释一律中文 JSDoc（遵循 AGENTS.md）。
- 图标只能用已注册的（见 `apps/web/src/components/Icon.vue`）；需要新图标时**不要自行运行 icon_tool**，在结果报告中列出所需图标名（如 `ri:sword-line`），由主会话统一添加。
- 不要运行 `pnpm lint` / `pnpm test` / `pnpm dev`，由主会话统一验证。
- 已完成改造的参考页：DBCharListView、DBCharDetailView、DBCharDetailItem、CharSkillShow、AniTabs、ResourceCostItem、SourceDetailDialog、MonsterItem、WeaponItem（与 ModItem 同构）、DBEventDetailItem、LimitedPrizeSimulator、DBDamageView（输入/选择框标准落地范例）、DBView（db-rise 风格，可对照但不必改动）、RaceLottery + RaceLotterySimulator（整页 db 化：SectionHeader 标题行 / 外层卡 / 列表项卡 / 浮层配方，非 /db 页的整页改造范例）。
- **全部 `DB*DetailItem.vue` 已按「档案头」章节统一**（25 个文件，2026-09）。新增详情组件一律照「档案头」四件套写；
  内嵌型（`DBIronSurvival` / `DBForge` / `DBFishSpot`）按内嵌标准，不加档案头。
- 内嵌在已迁移页面里的小组件（活动页的模拟/解谜类）同样按「外层区块卡 + SectionHeader(no-animate compact) + 内层小卡/属性格」改造，
  根元素用 `<section>`，交给宿主的 `.stagger-rise` 做入场，自己不加 `animate-ef-rise`。
- 动作按钮（抽卡/重置这类非筛选操作）同样用 `btn btn-xs`（dob 的 `btn` 即方章）；主要动作用 `btn btn-xs btn-primary`，禁用态追加 `disabled:cursor-not-allowed disabled:opacity-40`（dob 的 disabled 层已处理底色与 pointer-events）。
