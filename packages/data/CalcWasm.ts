import type { ModTypeKey } from "./CharBuild"
import { type CharSettings, getModVariantAura, getModVariantSlots } from "./charSettings"
import { modEffectMap, petMap, weaponEffectMap } from "./d"
import { petEntrys } from "./d/pet.data"
import type { Mod, Weapon } from "./data-types"
import { buffData, charData, modData, monsterData, weaponData } from "./index"
import { type CharBuildInvSnapshot, getBuffLvFromSnapshot, getWBuffLvFromSnapshot } from "./leveled/LeveledHelpers"
import { buildLegacyTraceBuffNames, buildTraceEffectTable } from "./traceEffects"
import { charElementOfCharId, type TranscendGearSuppress } from "./transcend"
import { withWasmTranscendPayload } from "./transcend-wasm"

export interface WasmModOption {
    data: Mod
    level: number
    buffLv?: number
    count: number
}

export interface WasmWeaponOption {
    data: Weapon
    refine: number
    level: number
    effectLv?: number
}

type DobccExports = WebAssembly.Exports & {
    memory: WebAssembly.Memory
    dobcc_alloc(size: number): number
    dobcc_dealloc(pointer: number, size: number): void
    dobcc_open_session(tablesPtr: number, tablesLen: number): bigint
    dobcc_evaluate(session: bigint, reqPtr: number, reqLen: number, outLenPtr: number): number
    dobcc_panels(session: bigint, reqPtr: number, reqLen: number, outLenPtr: number): number
    dobcc_autobuild(session: bigint, reqPtr: number, reqLen: number, outLenPtr: number): number
    dobcc_income(session: bigint, reqPtr: number, reqLen: number, outLenPtr: number): number
    dobcc_close_session(session: bigint): void
}

export interface WasmAutobuildInput {
    charId: number
    settings: CharSettings
    includeTypes: ModTypeKey[]
    preserveTypes: ModTypeKey[]
    fixedMelee: boolean
    fixedRanged: boolean
    modOptions: WasmModOption[]
    meleeOptions: WasmWeaponOption[]
    rangedOptions: WasmWeaponOption[]
}

export interface WasmAutobuildResult {
    settings: CharSettings
    log: string[]
    iters: number
}

/** 构筑求值结果（对应 Rust `BuildResult` 的 JSON 口径）。 */
export interface WasmEvaluateResult {
    attributes: Record<string, number>
    weapon: Record<string, number> | null
    /** 请求附带的面板；未请求时为空对象 */
    panels: Partial<Record<PanelKind, Record<string, number>>>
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
    buffs: { name: string; applicableSkill: string | null; tags: string[] }[]
    error: string | null
}

export interface WasmEvaluateInput {
    charId: number
    settings: CharSettings
    /** 覆盖 settings.targetFunction 的目标函数（节点编辑器按节点指定表达式时使用） */
    targetFunction?: string
    /** 覆盖 settings.baseName 的技能基名（武器伤害节点切到武器技能口径） */
    baseName?: string
    /** 附带面板数组：与目标值同一次装配计算，复用请求 */
    panels?: PanelKind[]
}

/** 可批量请求的面板类型：角色属性面板 + 武器槽面板 */
export type PanelKind = "char" | "melee" | "ranged" | "skill"

export interface WasmPanelsInput {
    charId: number
    settings: CharSettings
    /** 需要的面板类型：同一构筑一次装配批量计算 */
    panels: PanelKind[]
}

export interface WasmPanelsResult {
    /** 面板键 → 属性表；`char` 为角色面板，构筑没有对应武器（如无同律武器）时该槽缺席 */
    panels: Partial<Record<PanelKind, Record<string, number>>>
}

const textEncoder = new TextEncoder()
const textDecoder = new TextDecoder()

let sessionPromise: Promise<{ exports: DobccExports; session: bigint } | undefined> | undefined
let sessionDataKey = ""

/**
 * 数据包水合会整体替换静态数据；用长度与首尾 id 做低成本指纹，变化时重建 wasm 会话。
 * @returns 当前数据指纹
 */
function currentDataKey(): string {
    const sample = (list: readonly { id?: number }[]) => `${list.length}:${list[0]?.id ?? ""}:${list[list.length - 1]?.id ?? ""}`
    return [
        sample(charData),
        sample(modData),
        sample(weaponData),
        sample(buffData),
        sample(monsterData),
        modEffectMap.size,
        weaponEffectMap.size,
        petMap.size,
        petEntrys.length,
    ].join("|")
}

function buildModulesJson(): string {
    return JSON.stringify({
        "char.data": charData,
        "mod.data": modData,
        "weapon.data": weaponData,
        "buff.data": buffData,
        "effect.data": [...modEffectMap.values(), ...weaponEffectMap.values()],
        "monster.data": monsterData,
        "pet.data": [...petMap.values()],
        petTraits: petEntrys,
        // 静态溯源表：Rust 直接按 settings 求值（不解析中文原文、不依赖 TS 预组装）
        traceEffects: buildTraceEffectTable(),
        // 已由结构化溯源接管的旧 `*溯` 条目：Rust 跳过同名手动 BUFF
        legacyTraceBuffNames: buildLegacyTraceBuffNames(),
    })
}

/** 最近一次建表（数据填充 + open_session）耗时；由结果消息取走，只上报一次 */
let sessionSetupMs: number | undefined

/** wasm 同步调用结果：附带本次调用耗时 */
export interface WasmCallResult<T> {
    value: T
    /** 会话就绪后的同步调用耗时：含请求序列化与结果解析，不含建表与排队 */
    elapsedMs: number
}

/**
 * 执行一次同步 wasm 调用并计时：从请求序列化开始算起，避免把会话等待摊入请求耗时。
 * @param action 同步调用
 * @returns 调用结果与耗时
 */
/**
 * wasm 模块在当前环境不可用（文件缺失 / 导出缺失 / 会话建立失败）。
 *
 * 这是唯一允许切换到 TS 引擎的原因（环境选择）；wasm 执行错误必须原样上报，
 * 不得用 TS 结果顶替——Rust 与 TS 的逐值等价由 parity 测试保证。
 */
export class WasmUnavailableError extends Error {
    constructor(message = "wasm 不可用") {
        super(message)
        this.name = "WasmUnavailableError"
    }
}

function callTimed<T>(action: () => T): WasmCallResult<T> {
    const startedAt = performance.now()
    const value = action()
    return { value, elapsedMs: performance.now() - startedAt }
}

async function getSession(): Promise<{ exports: DobccExports; session: bigint } | undefined> {
    const dataKey = currentDataKey()
    // 数据包换入后旧会话的静态表已过期；不主动关闭，避免与在途求值竞争
    if (sessionPromise && sessionDataKey !== dataKey) sessionPromise = undefined
    if (!sessionPromise) {
        sessionDataKey = dataKey
        sessionPromise = (async () => {
            try {
                const base =
                    typeof self !== "undefined" && self.location?.origin
                        ? self.location.origin
                        : typeof location !== "undefined"
                          ? location.origin
                          : ""
                const response = await fetch(`${base}/wasm/dob_calc_core.wasm`)
                if (!response.ok) return undefined
                const { instance } = await WebAssembly.instantiate(await response.arrayBuffer(), {})
                const wasm = instance.exports as DobccExports
                if (
                    typeof wasm.dobcc_evaluate !== "function" ||
                    typeof wasm.dobcc_autobuild !== "function" ||
                    typeof wasm.dobcc_income !== "function"
                ) {
                    return undefined
                }
                // 建表（序列化数据表 + open_session）单独计时：耗时远大于单次求值，不能混进首个请求
                const fillStartedAt = performance.now()
                const bytes = textEncoder.encode(buildModulesJson())
                const ptr = wasm.dobcc_alloc(bytes.length)
                new Uint8Array(wasm.memory.buffer).set(bytes, ptr)
                const session = wasm.dobcc_open_session(ptr, bytes.length)
                wasm.dobcc_dealloc(ptr, bytes.length)
                if (!session) return undefined
                sessionSetupMs = performance.now() - fillStartedAt
                return { exports: wasm, session }
            } catch (error) {
                console.warn("dob-calc-core wasm 会话建立失败", error)
                return undefined
            }
        })()
    }
    return sessionPromise
}

/**
 * 取走最近一次 wasm 建表耗时（只上报一次，避免重复计入性能统计）。
 * @returns 建表耗时（毫秒）；尚未建表或已被取走时为 undefined
 */
export function takeWasmSessionSetupMs(): number | undefined {
    const value = sessionSetupMs
    sessionSetupMs = undefined
    return value
}

export function buildWasmAutobuildRequest(input: WasmAutobuildInput): string {
    return JSON.stringify({
        // 升华效果随 settings 走：Rust 按 `transcendSide` 选三侧载荷装配
        base: { charId: input.charId, settings: withWasmTranscendPayload(input.charId, input.settings) },
        modCandidates: input.modOptions.map(mod => ({
            id: mod.data.id,
            level: mod.level,
            buffLevel: mod.buffLv,
            count: mod.count,
        })),
        meleeCandidates: input.meleeOptions.map(weapon => ({
            id: weapon.data.id,
            level: weapon.level,
            refine: weapon.refine,
            effectLevel: weapon.effectLv,
        })),
        rangedCandidates: input.rangedOptions.map(weapon => ({
            id: weapon.data.id,
            level: weapon.level,
            refine: weapon.refine,
            effectLevel: weapon.effectLv,
        })),
        options: {
            includeTypes: input.includeTypes,
            preserveTypes: input.preserveTypes,
            fixedMelee: input.fixedMelee,
            fixedRanged: input.fixedRanged,
        },
    })
}

function callDobcc<T>(wasm: DobccExports, invoke: (reqPtr: number, reqLen: number, lenPtr: number) => number, requestJson: string): T {
    const reqBytes = textEncoder.encode(requestJson)
    const reqPtr = wasm.dobcc_alloc(reqBytes.length)
    new Uint8Array(wasm.memory.buffer).set(reqBytes, reqPtr)
    const lenPtr = wasm.dobcc_alloc(8)
    new Uint8Array(wasm.memory.buffer).fill(0, lenPtr, lenPtr + 8)
    const outPtr = invoke(reqPtr, reqBytes.length, lenPtr)
    const outLen = new DataView(wasm.memory.buffer).getUint32(lenPtr, true)
    const outBytes = outPtr ? new Uint8Array(wasm.memory.buffer).slice(outPtr, outPtr + outLen) : new Uint8Array()
    wasm.dobcc_dealloc(reqPtr, reqBytes.length)
    wasm.dobcc_dealloc(lenPtr, 8)
    if (outPtr) wasm.dobcc_dealloc(outPtr, outLen)
    const envelope = JSON.parse(textDecoder.decode(outBytes)) as { ok: true; result: T } | { ok: false; error: string }
    if (!envelope.ok) throw new Error(envelope.error)
    return envelope.result
}

export async function runWasmAutobuild(input: WasmAutobuildInput): Promise<WasmCallResult<WasmAutobuildResult>> {
    const ready = await getSession()
    if (!ready) throw new WasmUnavailableError()
    return callTimed(() =>
        callDobcc<WasmAutobuildResult>(
            ready.exports,
            (reqPtr, reqLen, lenPtr) => ready.exports.dobcc_autobuild(ready.session, reqPtr, reqLen, lenPtr),
            buildWasmAutobuildRequest(input)
        )
    )
}

/**
 * 在 wasm 侧求值一份构筑（属性 / 当前武器面板 / 目标函数 / 伤害明细，可附带面板数组）。
 * @param input 角色 id、构筑配置、可选的目标函数覆盖与附带面板
 * @returns wasm 求值结果与本次调用耗时
 */
export async function runWasmEvaluate(input: WasmEvaluateInput): Promise<WasmCallResult<WasmEvaluateResult>> {
    const ready = await getSession()
    if (!ready) throw new WasmUnavailableError()
    const payloadSettings = withWasmTranscendPayload(input.charId, input.settings)
    const settings =
        input.targetFunction === undefined && input.baseName === undefined
            ? payloadSettings
            : {
                  ...payloadSettings,
                  targetFunction: input.targetFunction ?? input.settings.targetFunction,
                  baseName: input.baseName ?? input.settings.baseName,
              }
    return callTimed(() =>
        callDobcc<WasmEvaluateResult>(
            ready.exports,
            (reqPtr, reqLen, lenPtr) => ready.exports.dobcc_evaluate(ready.session, reqPtr, reqLen, lenPtr),
            JSON.stringify({ charId: input.charId, settings, panels: input.panels })
        )
    )
}

/**
 * 在 wasm 侧批量计算武器面板：只装配构筑与面板，不跑目标函数 / 伤害明细。
 * @param input 角色 id、构筑配置与需要面板的武器槽
 * @returns 各槽位武器面板与本次调用耗时
 */
export async function runWasmPanels(input: WasmPanelsInput): Promise<WasmCallResult<WasmPanelsResult>> {
    const ready = await getSession()
    if (!ready) throw new WasmUnavailableError()
    return callTimed(() =>
        callDobcc<WasmPanelsResult>(
            ready.exports,
            (reqPtr, reqLen, lenPtr) => ready.exports.dobcc_panels(ready.session, reqPtr, reqLen, lenPtr),
            JSON.stringify({ charId: input.charId, settings: withWasmTranscendPayload(input.charId, input.settings), panels: input.panels })
        )
    )
}

export type WasmIncomeItem =
    | { key: string; kind: "buff_add"; name: string; level: number; coverage?: number }
    | { key: string; kind: "buff_remove"; name: string }
    | { key: string; kind: "effect_set"; owner: string; id: number; level: number }
    | { key: string; kind: "mod_add"; id: number; level: number; buffLevel?: number }
    | { key: string; kind: "mod_replace"; slot: string; index: number; id: number; level: number; buffLevel?: number }
    | { key: string; kind: "mod_remove"; slot: string; index: number }
    | {
          key: string
          kind: "target"
          charId: number
          settings: CharSettings
          /** 求值构筑位：缺省 / "main" = 主控；协战位按 peer 口径装配（受限命名空间 / 跨侧来源） */
          side?: "main" | "assist1" | "assist2"
          /** 收益候选的组件抑制（载荷生成期消费，不进入 wasm 请求） */
          suppress?: TranscendGearSuppress
      }

export interface WasmIncomeInput {
    charId: number
    settings: CharSettings
    skillInherit?: string
    items: WasmIncomeItem[]
}

export interface WasmIncomeResult {
    base: number
    values: Record<string, number>
    /** 逐 key 的装配 / 求值错误（对应条目值为 0）；无错误时为空表 */
    errors: Record<string, string>
}

/**
 * 收益请求 JSON：base 与每条 `target` 条目都按自身 settings / charId 携带升华载荷。
 * @param input 收益请求
 * @returns 请求 JSON
 */
export function buildWasmIncomeRequest(input: WasmIncomeInput): string {
    // target 条目可能来自不同构筑（targetValues 批量），载荷必须逐条生成；
    // suppress 只参与载荷生成，不进 wasm 请求（Rust 不认识该键）。
    // side 不影响载荷内容：同一份 (settings, suppress) 的三侧条目共享一次生成。
    const payloadCache = new Map<object, Map<string, ReturnType<typeof withWasmTranscendPayload>>>()
    const payloadOf = (
        charId: number,
        settings: CharSettings,
        side: "main" | "assist1" | "assist2" | undefined,
        suppress: TranscendGearSuppress | undefined
    ) => {
        let byKey = payloadCache.get(settings)
        if (!byKey) {
            byKey = new Map()
            payloadCache.set(settings, byKey)
        }
        // charId 参与元素专属词条门控：同一 settings 不同 charId 不能共享载荷
        const cacheKey = `${charId}:${suppress ? JSON.stringify(suppress) : ""}`
        const cached = byKey.get(cacheKey)
        if (cached) return cached
        const generated = withWasmTranscendPayload(charId, settings, side ?? "main", suppress)
        byKey.set(cacheKey, generated)
        return generated
    }
    const items = input.items.map(item => {
        if (item.kind !== "target") return item
        const { suppress, ...rest } = item
        return { ...rest, settings: payloadOf(item.charId, item.settings, item.side, suppress) }
    })
    return JSON.stringify({
        base: { charId: input.charId, settings: withWasmTranscendPayload(input.charId, input.settings) },
        skillInherit: input.skillInherit,
        items,
    })
}

export async function runWasmIncome(input: WasmIncomeInput): Promise<WasmCallResult<WasmIncomeResult>> {
    const ready = await getSession()
    if (!ready) throw new WasmUnavailableError()
    return callTimed(() =>
        callDobcc<WasmIncomeResult>(
            ready.exports,
            (reqPtr, reqLen, lenPtr) => ready.exports.dobcc_income(ready.session, reqPtr, reqLen, lenPtr),
            buildWasmIncomeRequest(input)
        )
    )
}

/** 角色元素：缺失时为 "any"（useGlobal 武器特效快照解析的档位键语义） */
function elementOf(charId: number | undefined): string {
    return charElementOfCharId(typeof charId === "number" && Number.isFinite(charId) ? charId : undefined) ?? "any"
}

/**
 * 把激活变体的 MOD 槽位（四槽 + 中枢）的 id 收集出来。
 * @param carrier 主控 / 协战配置
 * @returns MOD id 列表（去重）
 */
function equippedModIds(carrier: Parameters<typeof getModVariantSlots>[0]): number[] {
    const ids = new Set<number>()
    for (const type of ["角色", "近战", "远程", "同律"] as const) {
        for (const slot of getModVariantSlots(carrier, type)) {
            if (slot && slot[0] > 0) ids.add(slot[0])
        }
    }
    const aura = getModVariantAura(carrier)
    if (aura > 0) ids.add(aura)
    return [...ids]
}

/**
 * 把背包快照解析出的特效等级写进 `useGlobal` 侧的 `effectConfig`（`m:` / `w:`）。
 *
 * wasm 请求没有 CharBuild 装配期的 useGlobal 分支：TS 在 `useGlobal` 为真时忽略 `effectConfig` 里的
 * 等级改读背包快照，Rust 只认 `effectConfig`，所以必须在请求准备期把背包等级物化进去。
 * 缺背包快照时按 TS 同口径解析为 0（显式写 0，防止 Rust 回退特效 `mx` 造成数值漂移）；
 * `t:` 条件勾选键原样保留（Rust 装配期先行判定）。`useGlobal` 为假的侧不改动。
 * @param settings 完整角色配置（主控已归一化）
 * @param charId 主控角色 id
 * @param inv 背包快照
 * @returns 写入特效等级后的新配置；无需写入时原样返回
 */
export function applyInventoryEffectLevels(settings: CharSettings, charId: number, inv?: CharBuildInvSnapshot): CharSettings {
    let next = settings
    /** 单侧写入：复制该侧 effectConfig 并物化背包等级；useGlobal 为假时返回 undefined（无需写入） */
    const applySide = (
        useGlobal: boolean | undefined,
        effectConfig: Record<string, number> | undefined,
        mods: readonly number[],
        weaponIds: readonly number[],
        element: string
    ): Record<string, number> | undefined => {
        if (!useGlobal) return undefined
        const merged = { ...(effectConfig ?? {}) }
        for (const id of mods) merged[`m:${id}`] = getBuffLvFromSnapshot(inv, id)
        for (const id of weaponIds) if (id > 0) merged[`w:${id}`] = getWBuffLvFromSnapshot(inv, id, element)
        return merged
    }
    const weaponIdOf = (value: number | undefined): number[] =>
        typeof value === "number" && Number.isFinite(value) && value > 0 ? [Math.round(value)] : []
    const mainConfig = applySide(
        settings.useGlobal,
        settings.effectConfig,
        equippedModIds(settings),
        [settings.meleeWeapon, settings.rangedWeapon],
        elementOf(charId)
    )
    if (mainConfig) next = { ...next, effectConfig: mainConfig }
    for (const side of ["assist1", "assist2"] as const) {
        const assist = next[side]
        if (!assist) continue
        const teamCharId = side === "assist1" ? settings.team1 : settings.team2
        const teamWeapon = side === "assist1" ? settings.team1Weapon : settings.team2Weapon
        const assistConfig = applySide(
            assist.useGlobal,
            assist.effectConfig,
            equippedModIds(assist),
            weaponIdOf(teamWeapon as number | undefined),
            elementOf(teamCharId as number | undefined)
        )
        if (!assistConfig) continue
        next = { ...next, [side]: { ...assist, effectConfig: assistConfig } }
    }
    return next
}
