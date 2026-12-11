import {
    applyInventoryEffectLevels,
    type PanelKind,
    runWasmAutobuild,
    runWasmEvaluate,
    runWasmIncome,
    runWasmPanels,
    takeWasmSessionSetupMs,
    type WasmIncomeItem,
} from "./CalcWasm"
import type { ModTypeKey } from "./CharBuild"
import type { CharBuildWorkerSnapshot } from "./CharBuildSnapshot"
import type { CharSettings } from "./charSettings"
import { normalizeCharSettings, normalizeTeamCharId } from "./charSettings"
import type { Buff, Mod, Weapon } from "./data-types"
import { participatingTargetSides, resolveTargetSides } from "./teamTarget"
import { setTraceRootActive } from "./traceEffects"
import type { TranscendGearGroup } from "./transcendGear"
import type { TranscendSlotGroup } from "./transcendSettings"
import { installWorkerMessageHandler } from "./worker-message-buffer"

// 兼容旧引用：快照类型统一由 CharBuildSnapshot 提供
export type { CharBuildWorkerSnapshot } from "./CharBuildSnapshot"

/** 候选 BUFF（按「加入该 BUFF 后的伤害变化」或「移除该 BUFF 后的伤害变化」求收益） */
export type IncomeBuffItem = {
    key: string
    data: Buff
    level: number
    minus: boolean
    /** 覆盖率（0-1，默认1表示100%） */
    coverage?: number
    /** 特效挂载点（MOD / 武器 id）：特效 BUFF 不在 BUFF 表里，按特效等级求收益 */
    pid?: number
    /** 特效挂载类型（`Mod` / `Weapon`），与 `pid` 一起标识特效归属 */
    pt?: string
}

/** 候选魔之楔（按整槽替换求收益） */
export type IncomeModItem = {
    key: string
    data: Mod
    level: number
    buffLv?: number
    effect?: Buff
}

/** 候选魔之楔落槽位置：选楔弹窗正在编辑的槽位，同请求内全部候选共用 */
export type IncomeReplaceSlot = {
    type: string
    index: number
}

/** 已装备魔之楔（按移除对应槽位求收益） */
export type IncomeEquippedModItem = {
    key: string
    type: string
    index: number
}

/** 已装备 BUFF（含魔灵与魔灵潜质 / 装备派生：按移除该 BUFF 后重算的方式求边际收益） */
export type IncomeEquippedBuffItem = {
    key: string
    data: Buff
    level: number
    /** 覆盖率（0-1，默认1表示100%） */
    coverage?: number
    /** 结构化来源身份：提供时按「名称 + 来源」精确移除（派生 BUFF 同名多来源互不牵连）；缺省按名移除 */
    source?: Buff["source"]
}

export type TargetValueItem = {
    key: string
    build: CharBuildWorkerSnapshot
    settings?: CharSettings
    charId?: number
}

/** 溯源卡片收益条目：翻转某侧某根源的激活状态后重算 */
export type TraceIncomeItem = {
    key: string
    side: "main" | "assist1" | "assist2"
    /** 根源序号 1..该角色最大根源 */
    root: number
    /** 卡片当前是否激活（激活卡求关闭它的损失，关闭卡求打开它的收益） */
    active: boolean
}

/** 溯源卡片收益请求（wasm 批量）：只带配置与待翻转卡片，worker 按配置展开为逐侧 target 求值 */
export type CalcTraceIncomeRequest = {
    id: number
    kind: "traceIncome"
    charId: number
    settings: CharSettings
    items: TraceIncomeItem[]
    /** 构筑快照：useGlobal 侧的特效等级以快照实际生效值为准（与收益请求同一口径） */
    build?: CharBuildWorkerSnapshot
}

export type CalcModOption = {
    data: Mod
    level: number
    buffLv?: number
    effect?: Buff
    count: number
}

export type CalcWeaponOption = {
    data: Weapon
    refine: number
    level: number
    effectLv?: number
    effect?: Buff
    forgeEffective: boolean
}

export type CalcWasmSource = {
    charId?: number
    settings?: CharSettings
}

export type CalcAutobuildRequest = CalcWasmSource & {
    id: number
    kind: "autobuild"
    build: CharBuildWorkerSnapshot
    includeTypes: ModTypeKey[]
    preserveTypes: ModTypeKey[]
    /** 逐件保留：槽位类型 → 激活变体槽位数组下标（wasm 路径由内核按原顺序压紧保留） */
    preserveSlots?: Partial<Record<ModTypeKey, number[]>>
    fixedMelee: boolean
    fixedRanged: boolean
    modOptions: CalcModOption[]
    meleeOptions: CalcWeaponOption[]
    rangedOptions: CalcWeaponOption[]
    enableLog: boolean
}

export type CalcIncomeRequest = CalcWasmSource & {
    id: number
    kind?: "income"
    build: CharBuildWorkerSnapshot
    buffs?: IncomeBuffItem[]
    mods?: IncomeModItem[]
    /** 候选魔之楔的落槽位置：有则按替换该槽位求收益，无则退化为附加口径 */
    replaceSlot?: IncomeReplaceSlot
    equippedMods?: IncomeEquippedModItem[]
    equippedBuffs?: IncomeEquippedBuffItem[]
    skillInherit?: string
}

/** 节点编辑器的构筑求值请求：直接给角色 id 与完整配置，由 wasm 求值 */
export type CalcEvaluateRequest = {
    id: number
    kind: "evaluate"
    charId: number
    settings: CharSettings
    /** 覆盖 settings.targetFunction（如目标函数节点的表达式） */
    targetFunction?: string
    /** 覆盖 settings.baseName（武器伤害节点切到武器技能口径） */
    baseName?: string
    /** 附带面板数组：与目标值同一次装配计算，复用请求 */
    panels?: PanelKind[]
}

/** 面板请求：只算属性 / 武器面板，不跑目标函数与伤害明细（后者开销远大于面板） */
export type CalcPanelsRequest = {
    id: number
    kind: "panels"
    charId: number
    settings: CharSettings
    /** 需要的面板类型（角色 + 武器槽）；同一构筑一次装配批量计算 */
    panels: PanelKind[]
}

/** 批量面板结果：面板键 → 属性表；构筑没有对应武器时该槽缺席 */
export type CalcBuildPanels = Partial<Record<PanelKind, Record<string, number>>>

/** 升华装备收益结果（仅 gearIncome 请求回传） */
export interface CalcGearIncomeResult {
    baseline?: number
    incomes?: Record<string, number>
    failures?: { key: string; error: string }[]
    error?: string
    target?: "team" | "owner"
}

/** 词缀 BUFF 载荷收益结果（与装备收益同结构，仅 affixIncome 请求回传） */
export type CalcAffixIncomeResult = CalcGearIncomeResult

/** 构筑求值结果（属性 / 武器面板 / 附带面板 / 目标值 / 伤害明细） */
export interface CalcBuildEvaluation {
    attributes: Record<string, number>
    weapon: Record<string, number> | null
    /** 请求附带的面板；未请求时为空对象 */
    panels: CalcBuildPanels
    targetValue: number
    damage: {
        expectedDamage: number
        noHpDamage: number
        physicalDamage: number
        elementDamage: number
        higherCritExpectedTrigger: number
        lowerCritExpectedTrigger: number
    } | null
    targetFunction: string
    error: string | null
    engine: "ts" | "wasm"
}

export type CalcTargetValuesRequest = {
    id: number
    kind: "targetValues"
    builds: TargetValueItem[]
}

/** 实时日志消息：每生成一行构筑日志即回传主线程 */
export interface CalcLogMessage {
    id: number
    type: "log"
    message: string
}

export type CalcResponse = {
    id: number
    type: "result"
    newBuild?: CharBuildWorkerSnapshot
    log?: string
    iter?: number
    incomes?: Record<string, number>
    values?: Record<string, number>
    failed?: string[]
    settings?: CharSettings
    evaluation?: CalcBuildEvaluation
    panels?: CalcBuildPanels
    /** 升华装备生成结果：side → 装备组（仅 autoGear 请求回传） */
    gearGroups?: Partial<Record<TranscendSlotGroup, TranscendGearGroup>>
    /** 升华装备收益结果（仅 gearIncome 请求回传） */
    gearIncome?: CalcGearIncomeResult
    /** 词缀 BUFF 载荷收益结果（仅 affixIncome 请求回传） */
    affixIncome?: CalcAffixIncomeResult
    /** 构筑页求值包（仅 pageEval 请求回传；形状由 web 侧 page-eval 定义，数据层不依赖） */
    pageEval?: unknown
    engine?: "ts" | "wasm"
    wasmError?: string
    error?: string
    /** worker 端处理耗时（毫秒）：不含消息排队与 worker 冷启动加载时间 */
    elapsedMs?: number
    /** 本次响应前完成的 wasm 建表耗时（毫秒）：单独计入性能统计，不计入请求耗时 */
    wasmSetupMs?: number
}

export type CalcWorkerMessage = CalcLogMessage | CalcResponse

/**
 * 引擎选择唯一判据：请求是否携带 `charId` + 完整配置（构筑计算由 wasm 引擎统一执行）。
 * 表达式内容（命名空间 / 技能字段等）不参与引擎选择。
 * @param request 自动配装请求
 * @returns 请求携带 wasm 所需数据时为 true
 */
function wasmReady(request: CalcAutobuildRequest): request is CalcAutobuildRequest & { charId: number; settings: CharSettings } {
    return request.charId !== undefined && request.settings !== undefined
}

/**
 * 收益请求的 wasm 配置来源：显式配置优先，其次用构筑快照自带的原始配置。
 * 两条路径都拿不到配置时返回 undefined（请求缺数据，装配所需的队伍 / 升华 / 溯源上下文不全）。
 * @param request 收益请求
 * @returns 角色 id 与配置；不可用时为 undefined
 */
function incomeWasmSource(request: CalcIncomeRequest): { charId: number; settings: CharSettings } | undefined {
    if (request.charId !== undefined && request.settings !== undefined) {
        return { charId: request.charId, settings: request.settings }
    }
    if (!request.build.settings) return undefined
    return { charId: request.charId ?? request.build.char.data.id, settings: request.build.settings }
}

/**
 * 目标值条目的 wasm 配置来源：显式配置优先，其次用构筑快照自带的原始配置。
 * 两条路径都拿不到配置时返回 undefined，交由 TS 快照口径计算（请求缺数据，非能力门控）。
 * @param item 目标值条目
 * @returns 角色 id 与配置；不可用时为 undefined
 */
function targetWasmSource(item: TargetValueItem): { charId: number; settings: CharSettings } | undefined {
    if (item.charId !== undefined && item.settings !== undefined) {
        return { charId: item.charId, settings: item.settings }
    }
    if (!item.build.settings) return undefined
    return { charId: item.charId ?? item.build.char.data.id, settings: item.build.settings }
}

/**
 * 用构筑快照里实际生效的特效等级覆盖配置。
 * 配置可能按背包/全局等级取特效（useGlobal），worker 没有背包快照，直接交给 wasm 会退回特效上限。
 * @param settings 构筑配置
 * @param build 构筑快照
 * @returns 补齐特效等级后的配置副本
 */
function settingsWithBuildEffectLevels(settings: CharSettings, build: CharBuildWorkerSnapshot): CharSettings {
    const effectConfig = { ...(settings.effectConfig ?? {}) }
    const setMod = (mod: CharBuildWorkerSnapshot["charMods"][number]) => {
        if (mod && mod.buffLv !== undefined) effectConfig[`m:${mod.data.id}`] = mod.buffLv
    }
    build.charMods.forEach(setMod)
    build.meleeMods.forEach(setMod)
    build.rangedMods.forEach(setMod)
    build.skillMods.forEach(setMod)
    const setWeapon = (weapon: CharBuildWorkerSnapshot["melee"]) => {
        if (weapon.data.id && weapon.effectLv !== undefined) effectConfig[`w:${weapon.data.id}`] = weapon.effectLv
    }
    setWeapon(build.melee)
    setWeapon(build.ranged)
    return { ...settings, effectConfig }
}

/** 请求开始处理的时刻：worker 冷启动加载与消息排队不计入计算耗时 */
const requestStartedAt = new Map<number, number>()

/**
 * 回传结果并附带 worker 端处理耗时。
 * wasm 请求必须传入调用自身的耗时：多个请求可能同时等待同一个已就绪会话，
 * 若按「收到消息」或「会话就绪」计时，会把同批其他请求的计算时间重复计入。
 * @param response 结果体（不含 type / elapsedMs）
 * @param elapsedMs 本次请求自身的计算耗时；缺省按收到消息至当前时刻计算
 */
function postResult(response: Omit<CalcResponse, "type" | "elapsedMs">, elapsedMs?: number) {
    const startedAt = requestStartedAt.get(response.id)
    requestStartedAt.delete(response.id)
    // 建表耗时只随首个完成的响应上报一次，由主线程单独记账
    const wasmSetupMs = takeWasmSessionSetupMs()
    self.postMessage({
        ...response,
        type: "result",
        elapsedMs: elapsedMs ?? (startedAt === undefined ? undefined : performance.now() - startedAt),
        ...(wasmSetupMs === undefined ? {} : { wasmSetupMs }),
    } satisfies CalcResponse)
}

/** 构筑计算请求联合：装备生成（autoGear）由 web 侧统一入口分派，不进入本模块 */
export type CalcWorkerRequest =
    | CalcAutobuildRequest
    | CalcIncomeRequest
    | CalcTraceIncomeRequest
    | CalcTargetValuesRequest
    | CalcEvaluateRequest
    | CalcPanelsRequest

/**
 * 处理一条构筑计算请求：按类型分派到 wasm / TS 实现。
 * 既是本文件独立 worker 的消息入口，也被 web 侧统一 worker 入口复用（与装备生成共用线程）。
 * @param request 请求体
 */
export function handleCalcRequest(request: CalcWorkerRequest) {
    requestStartedAt.set(request.id, performance.now())
    if (request.kind === "traceIncome") {
        void handleTraceIncome(request)
        return
    }
    if (request.kind === "evaluate") {
        void handleEvaluate(request)
        return
    }
    if (request.kind === "panels") {
        void handlePanels(request)
        return
    }
    if (request.kind === "targetValues") {
        void handleTargetValues(request)
        return
    }
    if (request.kind === "autobuild") {
        if (wasmReady(request)) {
            void handleAutobuildWasm(request)
        } else {
            postResult({ id: request.id, error: "自动构筑缺少角色或配置" })
        }
        return
    }
    const incomeSource = incomeWasmSource(request)
    if (incomeSource) {
        void handleIncomeWasm({ ...request, ...incomeSource })
    } else {
        postResult({ id: request.id, error: "收益缺少角色或配置" })
    }
}

installWorkerMessageHandler((event: MessageEvent<CalcWorkerRequest>) => handleCalcRequest(event.data))

/**
 * 节点编辑器求值：走 wasm。执行错误按 `wasmError` 原样上报（含模块不可用），
 * 不允许 TS 顶替掩盖 Rust 缺陷。
 * @param request 求值请求
 */
async function handleEvaluate(request: CalcEvaluateRequest) {
    const { id } = request
    try {
        const call = await runWasmEvaluate({
            charId: request.charId,
            settings: request.settings,
            targetFunction: request.targetFunction,
            baseName: request.baseName,
            panels: request.panels,
        })
        postResult({ id, evaluation: { ...call.value, engine: "wasm" }, engine: "wasm" }, call.elapsedMs)
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        postResult({ id, error: reason, wasmError: reason, engine: "wasm" })
    }
}

/**
 * 武器面板求值：只算面板（同一构筑一次装配批量取多个槽位），不跑目标函数与伤害明细。
 * 引擎同 `handleEvaluate`：wasm 执行错误（含模块不可用）原样上报。
 * @param request 面板请求
 */
async function handlePanels(request: CalcPanelsRequest) {
    const { id } = request
    try {
        const call = await runWasmPanels({ charId: request.charId, settings: request.settings, panels: request.panels })
        postResult({ id, panels: call.value.panels, engine: "wasm" }, call.elapsedMs)
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        postResult({ id, error: reason, wasmError: reason, engine: "wasm" })
    }
}

async function handleAutobuildWasm(request: CalcAutobuildRequest & { charId: number; settings: CharSettings }) {
    const { id } = request
    try {
        // 会话建立 / 建表可能耗时数秒：先回一行状态，避免首条 Rust 日志前界面完全静默
        self.postMessage({ id, type: "log", message: "正在准备计算引擎…" } satisfies CalcLogMessage)
        const call = await runWasmAutobuild(
            {
                charId: request.charId,
                settings: request.settings,
                includeTypes: request.includeTypes,
                preserveTypes: request.preserveTypes,
                preserveSlots: request.preserveSlots,
                fixedMelee: request.fixedMelee,
                fixedRanged: request.fixedRanged,
                modOptions: request.modOptions,
                meleeOptions: request.meleeOptions,
                rangedOptions: request.rangedOptions,
            },
            // 搜索期间逐行推送进度
            message => {
                self.postMessage({ id, type: "log", message } satisfies CalcLogMessage)
            }
        )
        postResult(
            {
                id,
                settings: call.value.settings,
                log: call.value.log.join("\n"),
                iter: call.value.iters,
                engine: "wasm",
            },
            call.elapsedMs
        )
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        postResult({ id, error: reason, wasmError: reason, engine: "wasm" })
    }
}

/** 溯源收益的翻转收益换算：激活卡求关闭它的损失，关闭卡求打开它的收益（基线 / 翻转值不可用时为 0） */
function traceFlipIncome(active: boolean, base: number, flipped: number): number {
    let income = 0
    if (active) {
        if (flipped > 0) income = base / flipped - 1
    } else if (base > 0) {
        income = flipped / base - 1
    }
    return Number.isFinite(income) ? income : 0
}

/**
 * 溯源卡片收益（wasm 批量）：以目标函数卡参与侧合计为基线，逐个翻转某侧某根源的
 * 激活状态后重算合计；未启用侧回退装备者自身侧（与装备 / 词缀收益同一口径）。
 * 翻转逐条重算全部参与侧——跨侧溯源（`all` / `other`）与跨侧命名空间引用都可能让
 * 收益落到其他侧，单侧重算会漏；因此自身型根源在非参与侧的收益恒为 0。
 * 条目按侧展开为 `target` 求值（与目标值请求同构）：基线条目按参与侧去重共享一次求值，
 * 同一份翻转 settings 的三侧条目共享一次载荷生成。
 * 单条失败只记 0 并进入 `failed`，不影响其余卡片。
 * @param request 溯源收益请求
 */
async function handleTraceIncome(request: CalcTraceIncomeRequest) {
    const { charId, settings } = request
    if (!settings || !charId) {
        postResult({ id: request.id, error: "溯源收益缺少角色或配置" })
        return
    }
    try {
        // 归一化一次：参与侧判定（`mainTargetEnabled` / `assistN.enabled`）依赖归一化布尔值；
        // 特效等级以构筑快照实际生效值为准（useGlobal 时配置只有上限）
        const normalized = request.build
            ? settingsWithBuildEffectLevels(normalizeCharSettings(settings), request.build)
            : normalizeCharSettings(settings)
        /** 某卡片的合计参与侧：目标函数卡启用侧；全禁用时回退卡片所属侧 */
        const sidesOf = (item: { side: TranscendSlotGroup }) => resolveTargetSides(normalized, charId, item.side).sides
        /** 翻转后的配置副本（该侧对象缺失时为 undefined，调用方按 0 处理） */
        const flippedOf = (item: { side: TranscendSlotGroup; root: number; active: boolean }) => {
            const next = JSON.parse(JSON.stringify(normalized)) as CharSettings
            const target = item.side === "main" ? next : next[item.side]
            if (!target) return undefined
            const sideCharId = item.side === "main" ? charId : normalizeTeamCharId(item.side === "assist1" ? next.team1 : next.team2)
            target.traceOffRoots = setTraceRootActive(target, item.root, !item.active, sideCharId)
            return next
        }
        const incomes: Record<string, number> = {}
        const failed: string[] = []
        const items: WasmIncomeItem[] = []
        const baseSides = [...new Set(request.items.flatMap(item => sidesOf(item)))]
        for (const side of baseSides) {
            items.push({ key: `#base:${side}`, kind: "target", charId, settings: normalized, side })
        }
        const flippedKeys = new Map<string, string[]>()
        for (const item of request.items) {
            const flipped = flippedOf(item)
            if (!flipped) continue
            const keys: string[] = []
            for (const side of sidesOf(item)) {
                const key = `${item.key}#${side}`
                keys.push(key)
                items.push({ key, kind: "target", charId, settings: flipped, side })
            }
            flippedKeys.set(item.key, keys)
        }
        const call = await runWasmIncome({ charId, settings: normalized, items })
        const values = call.value.values ?? {}
        const errors = call.value.errors ?? {}
        /** 单侧求值：装配 / 求值错误或非有限值按不可用（与目标值「任一参与侧失败则合计不可用」同口径） */
        const sideValue = (key: string) => {
            if (key in errors) return undefined
            const value = values[key]
            return typeof value === "number" && Number.isFinite(value) ? value : undefined
        }
        const totalOf = (sides: TranscendSlotGroup[], keyOf: (side: TranscendSlotGroup) => string) => {
            let total = 0
            for (const side of sides) {
                const value = sideValue(keyOf(side))
                if (value === undefined) return undefined
                total += value
            }
            return total
        }
        for (const item of request.items) {
            const keys = flippedKeys.get(item.key)
            if (!keys?.length) {
                incomes[item.key] = 0
                continue
            }
            const sides = sidesOf(item)
            const base = totalOf(sides, side => `#base:${side}`)
            const flipped = totalOf(sides, side => `${item.key}#${side}`)
            if (base === undefined || flipped === undefined) {
                incomes[item.key] = 0
                failed.push(item.key)
                continue
            }
            incomes[item.key] = traceFlipIncome(item.active, base, flipped)
        }
        postResult({ id: request.id, incomes, ...(failed.length ? { failed } : {}), engine: "wasm" }, call.elapsedMs)
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        postResult({ id: request.id, error: reason, wasmError: reason, engine: "wasm" })
    }
}

async function handleIncomeWasm(request: CalcIncomeRequest & { charId: number; settings: CharSettings }) {
    const { id } = request
    try {
        const items: WasmIncomeItem[] = []
        request.buffs?.forEach(buff => {
            // 特效 BUFF 挂在 MOD / 武器实例上，不在 BUFF 表里：按特效等级改写求收益（移除即置 0）
            if (buff.pid !== undefined && buff.pt) {
                items.push({
                    key: buff.key,
                    kind: "effect_set",
                    owner: buff.pt,
                    id: buff.pid,
                    level: buff.minus ? 0 : buff.level,
                })
                return
            }
            // 已装备 BUFF 按真实移除求边际收益；候选 BUFF 按附加求收益
            if (buff.minus) items.push({ key: buff.key, kind: "buff_remove", name: buff.data.名称 })
            else items.push({ key: buff.key, kind: "buff_add", name: buff.data.名称, level: buff.level, coverage: buff.coverage })
        })
        request.mods?.forEach(mod => {
            if (request.replaceSlot) {
                items.push({
                    key: mod.key,
                    kind: "mod_replace",
                    slot: request.replaceSlot.type,
                    index: request.replaceSlot.index,
                    id: mod.data.id,
                    level: mod.level,
                    buffLevel: mod.buffLv,
                })
            } else {
                items.push({ key: mod.key, kind: "mod_add", id: mod.data.id, level: mod.level, buffLevel: mod.buffLv })
            }
        })
        request.equippedMods?.forEach(mod => {
            items.push({ key: mod.key, kind: "mod_remove", slot: mod.type, index: mod.index })
        })
        request.equippedBuffs?.forEach(buff => {
            items.push({ key: buff.key, kind: "buff_remove", name: buff.data.名称, ...(buff.source ? { source: buff.source } : {}) })
        })
        const call = await runWasmIncome({
            charId: request.charId,
            settings: settingsWithBuildEffectLevels(request.settings, request.build),
            skillInherit: request.skillInherit,
            items,
        })
        // 全部收益项（含已装备 BUFF 的移除收益）都由同一次 wasm 调用的基线换算
        // 逐 key 装配 / 求值错误（未知 BUFF / MOD 等）：值保持 0 并入 failed（0 是失败占位，不是真实零收益）
        const failedKeys = Object.keys(call.value.errors ?? {})
        postResult(
            { id, incomes: { ...call.value.values }, ...(failedKeys.length ? { failed: failedKeys } : {}), engine: "wasm" },
            call.elapsedMs
        )
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        postResult({ id, error: reason, wasmError: reason, engine: "wasm" })
    }
}

/**
 * 目标值条目的求值准备：归一化一次（参与侧判定与 wasm 装配共用同一份输入），
 * useGlobal 侧按缺背包快照物化为 0 级（与快照装配口径一致），再叠加主控快照的实际特效等级。
 * @param item 目标值条目
 * @param charId 主控角色 id
 * @param settings 原始配置（可含脏数据）
 * @returns 归一化配置与参与侧列表
 */
function prepareTargetEntry(item: TargetValueItem, charId: number, settings: CharSettings) {
    const materialized = settingsWithBuildEffectLevels(applyInventoryEffectLevels(normalizeCharSettings(settings), charId), item.build)
    return { settings: materialized, sides: participatingTargetSides(materialized, charId) }
}

/** 已完成求值准备的队内目标值条目（归一化配置 + 参与侧） */
interface PreparedTargetEntry {
    item: TargetValueItem
    charId: number
    settings: CharSettings
    sides: TranscendSlotGroup[]
}

/**
 * 构筑目标值批量（wasm）：目标值是「队伍合计」——按目标函数卡口径把每个参与侧展开为
 * 一条 target 条目求和，任一参与侧装配 / 求值失败时整条目失败（与卡上「合计不可用」同义）。
 * 条目缺原始配置时直接失败：快照口径没有队伍 / 升华 / 溯源上下文，TS 顶替会掩盖结果失真。
 */
async function handleTargetValues(request: CalcTargetValuesRequest) {
    const values: Record<string, number> = {}
    const failed: string[] = []
    const preparedItems: PreparedTargetEntry[] = []
    for (const item of request.builds) {
        const source = targetWasmSource(item)
        if (!source) {
            failed.push(item.key)
            continue
        }
        const prepared = prepareTargetEntry(item, source.charId, source.settings)
        preparedItems.push({ item, charId: source.charId, settings: prepared.settings, sides: prepared.sides })
    }
    if (preparedItems.length === 0) {
        postResult({ id: request.id, values, ...(failed.length > 0 ? { failed } : {}), engine: "wasm" })
        return
    }
    try {
        const first = preparedItems[0]
        const items: WasmIncomeItem[] = []
        for (const entry of preparedItems) {
            for (const side of entry.sides) {
                items.push({ key: `${entry.item.key}:${side}`, kind: "target", charId: entry.charId, settings: entry.settings, side })
            }
        }
        const call = await runWasmIncome({
            charId: first.charId,
            settings: first.settings,
            items,
        })
        const errors = call.value.errors ?? {}
        for (const entry of preparedItems) {
            if (!entry.sides.length) {
                failed.push(entry.item.key)
                continue
            }
            if (entry.sides.some(side => errors[`${entry.item.key}:${side}`])) {
                failed.push(entry.item.key)
                continue
            }
            const total = entry.sides.reduce((sum, side) => sum + (call.value.values[`${entry.item.key}:${side}`] ?? 0), 0)
            if (Number.isFinite(total)) values[entry.item.key] = total
            else failed.push(entry.item.key)
        }
        for (const [key, value] of Object.entries(values)) {
            if (!Number.isFinite(value)) {
                delete values[key]
                failed.push(key)
            }
        }
        postResult({ id: request.id, values, ...(failed.length > 0 ? { failed } : {}), engine: "wasm" }, call.elapsedMs)
    } catch (error) {
        const reason = error instanceof Error ? error.message : String(error)
        postResult({ id: request.id, error: reason, wasmError: reason, engine: "wasm" })
    }
}
