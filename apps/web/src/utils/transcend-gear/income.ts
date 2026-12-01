import type { CharBuildInvSnapshot, CharSettings } from "@/data"
import {
    affixes,
    applyTemper,
    commitGearCraft,
    type DnaSeasonAffix,
    getGearCraftState,
    slots,
    TRANSCEND_BUFF_MAP,
    TRANSCEND_MAX_ITEM_AFFIXES,
    type TranscendGearCraftState,
    type TranscendGearGroup,
    type TranscendGearItemConfig,
    type TranscendGearSuppress,
    type TranscendSlotGroup,
    UNIQUE_AFFIX_MAP,
} from "@/data"
import { isDataAvailable } from "@/utils/data-pack/data-pack-bridge"
import { getAffixAttrs, getAffixById, getAffixModeledValues, getAffixUniqueEquips } from "@/utils/transcendence-gear"
import { FIELD_RATE_VALUE_NAMES, type GearAffixLine, isUniqueGearLine } from "./display"
import { relativeGain } from "./gain"
import { createAffixRoll, isAffixAllowedForChar } from "./generation"
import type { GearIncomeFailure, GearIncomeRequest, GearIncomeResponse } from "./income.worker"

/** 收益请求的候选物品（装备组由客户端在主线程改写，装配与求值全部在 worker） */
export interface GearIncomeInput {
    key: string
    item: TranscendGearItemConfig
}

/**
 * 升华装备收益 worker 客户端：主线程只做纯数据改写（`withGearItem` 装备组替换），
 * 归一化 / 载荷 / 装配 / 求值全部下沉 worker（wasm 引擎批量，模块不可用时 TS 回退）。
 * 失败 / 超时明确 reject，候选失败逐项返回。
 */

export interface GearIncomeResult {
    /** 基准口径的伤害：团队合计（owner 回退 = 装备者自身侧伤害） */
    baseline: number
    incomes: Record<string, number>
    failures: GearIncomeFailure[]
    /** 口径标记：team = 目标函数卡启用侧合计；owner = 无启用侧时回退装备者自身侧 */
    target?: GearIncomeTarget
}

/** 收益测量口径 */
export type GearIncomeTarget = "team" | "owner"

/**
 * 宿主构筑收益上下文（纯数据）：原构筑页把升华装备并入完整构筑（MOD / BUFF / 时间轴）后，
 * 相对收益必须与页面实际结果同口径。worker 拿到宿主完整设置后自行归一化 / 装配。
 */
export interface GearGainContext {
    /** 缓存键：宿主完整设置 + 数据包；MOD / BUFF / 时间轴变化必须使缓存失效 */
    key: string
    /** 主控角色 id */
    charId: number
    /** 宿主完整角色配置（未归一化；worker 侧归一化一次后复用于基准与全部候选） */
    settings: CharSettings
    /**
     * 背包快照（全局特效等级）：必须是只含 `buffLv` / `wLv` 的纯数据。
     * 不能传 pinia store 实例——生产构建里 store 的 `_p` 可枚举，序列化进 worker 载荷时会
     * 沿 pinia → Vue app → 根实例走进 vnode 循环引用，JSON.stringify 直接抛循环结构错误
     * （dev 下 `_p` 不可枚举恰好不炸，是经典的只在 release 复现的坑）。
     */
    inv?: CharBuildInvSnapshot
    /** 主控时间线：只参与缓存键（收益求值暂不使用，与快照口径一致——已知限制） */
    timeline?: unknown
}

/** 单次请求超时（wasm 批量求值含表达式求值，正常远低于此值） */
const REQUEST_TIMEOUT_MS = 20_000

let worker: Worker | null = null
let requestId = 0
const pending = new Map<number, { resolve: (value: GearIncomeResult) => void; reject: (reason: Error) => void; timer: number }>()

/** 重置 worker 并拒绝全部未完成请求 */
function resetWorker(error: Error): void {
    worker?.terminate()
    worker = null
    for (const entry of pending.values()) {
        clearTimeout(entry.timer)
        entry.reject(error)
    }
    pending.clear()
}

/** 获取 worker（首次调用创建） */
function getWorker(): Worker {
    if (!worker) {
        const instance = new Worker(new URL("./income.worker.ts", import.meta.url), { type: "module" })
        instance.onmessage = (event: MessageEvent<GearIncomeResponse>) => {
            const entry = pending.get(event.data.id)
            if (!entry) return
            pending.delete(event.data.id)
            clearTimeout(entry.timer)
            if (event.data.error || event.data.incomes === undefined || event.data.baseline === undefined) {
                entry.reject(new Error(event.data.error || "gear income failed"))
                return
            }
            entry.resolve({
                baseline: event.data.baseline,
                incomes: event.data.incomes,
                failures: event.data.failures ?? [],
                target: event.data.target,
            })
        }
        instance.onerror = () => resetWorker(new Error("装备收益 worker 出错，已重置"))
        worker = instance
    }
    return worker
}

/**
 * 用候选物品替换装备组中的槽位（纯函数；同槽旧物品移除，其余槽位原样保留）。
 * 宿主快照收益按「装备组」构造候选，不经过 `withItem` 的整套设置拷贝。
 * @param group 装备组
 * @param slotId 装备位
 * @param item 候选物品（null 表示清空该槽）
 * @returns 新的装备组（按装备位排序）
 */
export function withGearItem(group: readonly unknown[], slotId: number, item: TranscendGearItemConfig | null): TranscendGearGroup {
    const id = Math.round(Number(slotId))
    const next: TranscendGearGroup = []
    for (const raw of Array.isArray(group) ? group : []) {
        const entrySlot = Math.round(Number((raw as { slotId?: number } | null)?.slotId))
        if (entrySlot === id) continue
        next.push(raw as TranscendGearGroup[number])
    }
    if (item) next.push({ slotId: id, item })
    return next.sort((left, right) => Math.round(Number(left.slotId)) - Math.round(Number(right.slotId)))
}

/**
 * 升华收益所需数据是否可用：数据包已水合，且版本门限后的词条 / 槽位表非空。
 * 安全模式下 `applyVersionGate` 会清空 1.8 的升华表，此时 hydrated 仍为 true，
 * 必须显式判空，否则候选会被算成 0.0。
 * @param affixTable 词条表（测试可注入）
 * @param slotTable 槽位表（测试可注入）
 * @returns 可计算为 true
 */
export function isGearIncomeDataReady(affixTable: readonly unknown[] = affixes, slotTable: readonly unknown[] = slots): boolean {
    return isDataAvailable() && affixTable.length > 0 && slotTable.length > 0
}

/**
 * 把请求交给 worker 求值。
 * @param request 收益计算请求（纯数据）
 * @returns 基准合计、key → 伤害差分与失败列表
 */
function postIncomeRequest(request: Omit<GearIncomeRequest, "id">): Promise<GearIncomeResult> {
    const instance = getWorker()
    const id = ++requestId
    return new Promise((resolve, reject) => {
        const timer = window.setTimeout(() => {
            resetWorker(new Error("装备收益计算超时"))
        }, REQUEST_TIMEOUT_MS)
        pending.set(id, { resolve, reject, timer })
        // Vue 响应式代理无法结构化克隆：统一转普通数据后再投递
        instance.postMessage(JSON.parse(JSON.stringify({ ...request, id })))
    })
}

/**
 * 请求候选装备的收益（相对目标函数卡的团队合计）。
 * 基准 / 候选只在 owner side 改写装备组，其余侧共享宿主构筑；主线程不做任何装配。
 * @param payload 请求体（基准装备组、构筑位、槽位、候选物品、宿主收益上下文）
 * @returns 基准合计、key → 伤害差与候选失败列表
 */
export function requestGearIncomes(payload: {
    /** 基准装备组（owner 侧；已含 / 已剔除基准物品由调用方决定） */
    baselineGear: TranscendGearGroup
    side: TranscendSlotGroup
    slotId: number
    candidates: GearIncomeInput[]
    gainContext: GearGainContext
}): Promise<GearIncomeResult> {
    if (!isGearIncomeDataReady()) return Promise.reject(new Error("data-unavailable"))
    return postIncomeRequest({
        charId: payload.gainContext.charId,
        settings: payload.gainContext.settings,
        inv: payload.gainContext.inv,
        side: payload.side,
        baselineGear: payload.baselineGear,
        candidates: payload.candidates.map(candidate => ({
            key: candidate.key,
            gear: withGearItem(payload.baselineGear, payload.slotId, candidate.item),
        })),
    })
}

/**
 * 预览卡片逐词条收益上下文（宿主具备完整构筑时传入；纯库存 / DB 无上下文时不显示）。
 * `gear` 为当前构筑位装备组，基准会把预览物品放入预览槽位。
 */
export interface GearAffixIncomeSource {
    /** 缓存键前缀：宿主完整设置 + 数据包（与 `GearGainContext.key` 同源） */
    key: string
    /** 构筑位 */
    side: TranscendSlotGroup
    /** 该构筑位当前装备组 */
    gear: TranscendGearGroup
    gainContext: GearGainContext
    /** 该构筑位角色 id（角色门控收益取数用；缺省 / 0 表示无角色上下文，不做门控判定） */
    charId?: number
}

/** 普通词条行收益 key：与 `GearAffixLine.affixIndex` 对齐 */
export function getAffixIncomeKey(affixIndex: number, affixId: number): string {
    return `affix:${affixIndex}:${affixId}`
}

/** 专属词条整体收益 key（去掉该 Plan 4 词条的差分） */
export function getUniqueAffixIncomeKey(affixId: number): string {
    return `unique:${affixId}`
}

/** 专属词条组件收益 key 前缀：`unique-component:<affixId>:<行 key>` */
export function getUniqueComponentIncomePrefix(affixId: number): string {
    return `unique-component:${affixId}:`
}

/**
 * 从收益表里取出某专属词条的组件收益，按行 key（`attr:<index>:<name>` / `modeled:<index>:<name>`）索引。
 * @param incomes 收益表
 * @param affixId 专属词条 id
 * @returns 行 key → 收益比例
 */
export function pickUniqueComponentIncomes(
    incomes: Readonly<Record<string, number | null>>,
    affixId: number
): Record<string, number | null> {
    const prefix = getUniqueComponentIncomePrefix(affixId)
    const picked: Record<string, number | null> = {}
    for (const [key, value] of Object.entries(incomes)) {
        if (!key.startsWith(prefix)) continue
        picked[key.slice(prefix.length)] = value
    }
    return picked
}

/**
 * 去掉指定下标的词条（用于逐条收益候选）：craft 下标同步重映射，
 * 保证候选仍代表「只去掉该条」——`finalMasterwork` 等由 craft 下标决定，不搬迁会让效果迁移到别的词条。
 * 目标正是被删词条时清除并同步清零次数，位于其后的下标按被删数量前移；`enchantSnapshot` 同口径。
 * @param item 装备物品
 * @param indices 被去掉的词条在 `affixes` 中的原下标集合
 * @returns 只去掉这些词条的候选物品
 */
function withoutAffixIndices(item: TranscendGearItemConfig, indices: ReadonlySet<number>): TranscendGearItemConfig {
    const affixRolls = Array.isArray(item.affixes) ? item.affixes : []
    const affixes = affixRolls.filter((_, other) => !indices.has(other))
    const craft = item.craft
    if (!craft) return { ...item, affixes }
    const shiftOf = (index: number): number => {
        let shift = 0
        for (const removed of indices) if (removed < index) shift += 1
        return index - shift
    }
    const remap = (value: number | undefined): number | undefined => {
        if (value === undefined) return undefined
        if (indices.has(value)) return undefined
        return shiftOf(value)
    }
    const finalMasterworkAffixIndex = remap(craft.finalMasterworkAffixIndex)
    const temperingAffixIndex = remap(craft.temperingAffixIndex)
    const enchantAffixIndex = remap(craft.enchantAffixIndex)
    const nextCraft: TranscendGearCraftState = {
        masterworkLevel: craft.masterworkLevel,
        temperingCount: temperingAffixIndex === undefined ? 0 : craft.temperingCount,
        enchantCount: enchantAffixIndex === undefined ? 0 : craft.enchantCount,
    }
    if (finalMasterworkAffixIndex !== undefined) nextCraft.finalMasterworkAffixIndex = finalMasterworkAffixIndex
    if (temperingAffixIndex !== undefined) nextCraft.temperingAffixIndex = temperingAffixIndex
    if (enchantAffixIndex !== undefined) nextCraft.enchantAffixIndex = enchantAffixIndex
    if (enchantAffixIndex !== undefined && craft.enchantSnapshot) {
        const snapshotIndex = remap(craft.enchantSnapshot.affixIndex)
        if (snapshotIndex !== undefined) nextCraft.enchantSnapshot = { ...craft.enchantSnapshot, affixIndex: snapshotIndex }
    }
    return { ...item, affixes, craft: nextCraft }
}

/** 去掉单个下标 */
function withoutAffixIndex(item: TranscendGearItemConfig, index: number): TranscendGearItemConfig {
    return withoutAffixIndices(item, new Set([index]))
}

/**
 * 去掉专属词条后的候选物品：清空 `uniqueAffix`（`kind` 保留，解析器不再展开该词条），
 * 并移除数组内同 id 的重复数据（脏存档 / OCR 会把专属词条同时写进 `affixes`，只清字段会让效果残留）。
 * craft 下标随数组内移除同步重映射，其余字段原样保留。
 * @param item 装备物品
 * @param affixId 专属词条 id
 * @returns 去掉该专属词条的候选物品
 */
export function withoutUniqueAffix(item: TranscendGearItemConfig, affixId: number): TranscendGearItemConfig {
    const indices = new Set<number>()
    const affixRolls = Array.isArray(item.affixes) ? item.affixes : []
    affixRolls.forEach((roll, index) => {
        if (roll.affixId === affixId) indices.add(index)
    })
    const next = withoutAffixIndices(item, indices)
    if (item.uniqueAffix?.affixId !== affixId) return next
    return { ...next, uniqueAffix: undefined }
}

/** 收益候选：物品 + 可选的组件抑制（抑制不写入物品，随请求一次性生效） */
export interface AffixIncomeCandidate extends GearIncomeInput {
    /** 组件候选的解析抑制（固定属性 / 建模属性）；整体候选不传 */
    suppress?: TranscendGearSuppress
}

/**
 * 词条行的整体收益 key：专属行（含数组内同 id 脏数据）统一走 `unique:<affixId>`，
 * 普通行按数组下标；基础 / 无下标行无收益语义。
 * @param line 词条行
 * @returns 收益 key；不适用时为 undefined
 */
export function getAffixLineIncomeKey(line: Pick<GearAffixLine, "unique" | "source" | "affixIndex" | "roll">): string | undefined {
    if (isUniqueGearLine(line)) return getUniqueAffixIncomeKey(line.roll.affixId)
    if (line.affixIndex === undefined || line.affixIndex < 0) return undefined
    return getAffixIncomeKey(line.affixIndex, line.roll.affixId)
}

/**
 * 专属词条实际挂载的手写 BUFF 属性键（剥 `@` 前缀）：只对这些键做组件抑制，
 * 展示值名与 BUFF attr 键不对齐的行不产出候选（避免空转与同名错配）。
 * @param affixId 专属词条 id
 * @returns 属性键集合
 */
export function getUniqueAffixMountedAttrKeys(affixId: number): ReadonlySet<string> {
    const keys = new Set<string>()
    for (const name of UNIQUE_AFFIX_MAP[affixId]?.buffs ?? []) {
        const attr = TRANSCEND_BUFF_MAP.get(name)?.attr
        if (!attr) continue
        for (const key of Object.keys(attr)) keys.add(key.startsWith("@") ? key.slice(1) : key)
    }
    return keys
}

/**
 * 专属词条的组件候选：与 `getUniqueAffixDetailRows` 同分支（固定属性优先，字段级倍率单独成行，其余建模值按属性键）。
 * 固定属性按标准属性键抑制（技能等级三键同口径），建模行只在该展示名命中实际挂载的 BUFF 属性键时产出候选。
 * @param affixId 专属词条 id
 * @returns 行 key 对齐的组件候选；无可隔离组件时为空数组
 */
function createUniqueComponentCandidates(affixId: number): { key: string; suppress: TranscendGearSuppress }[] {
    const affix = getAffixById(affixId)
    // 与 `getUniqueAffixDetailRows` 同判定：只有被唯一装引用的 Plan 4 词条才有明细行
    if (affix?.plan !== 4 || !getAffixUniqueEquips(affixId).length) return []
    const prefix = getUniqueComponentIncomePrefix(affixId)
    const attrs = getAffixAttrs(affix)
    // 字段级倍率不落面板属性：按建模行名称识别，用 `attrs` 抑制对应属性键单独求差；
    // 即使词条带技能等级也单独成行（与 `getUniqueAffixDetailRows` 同口径）。
    const fieldRateComponents = (): { key: string; suppress: TranscendGearSuppress }[] =>
        getAffixModeledValues(affixId).flatMap((value, index) =>
            FIELD_RATE_VALUE_NAMES.has(value.name)
                ? [{ key: `${prefix}modeled:${index}:${value.name}`, suppress: { affixId, attrs: [value.name] } }]
                : []
        )
    if (attrs.length) {
        return [
            ...attrs.map((attr, index) => ({
                key: `${prefix}attr:${index}:${attr.attr}`,
                suppress: { affixId, attrs: [attr.attr] },
            })),
            ...fieldRateComponents(),
        ]
    }
    const mounted = getUniqueAffixMountedAttrKeys(affixId)
    const modeled: { key: string; suppress: TranscendGearSuppress }[] = []
    for (const [index, value] of getAffixModeledValues(affixId).entries()) {
        if (!mounted.has(value.name)) continue
        modeled.push({ key: `${prefix}modeled:${index}:${value.name}`, suppress: { affixId, attrs: [value.name] } })
    }
    return modeled
}

/**
 * 逐条移除普通词条后的候选物品：只过滤 `affixes`（专属词条不在数组内，不参与），
 * craft 下标随移除同步重映射（最终精锻 / 淬炼 / 附魔不迁移），其余字段（孔位 / 专属）原样保留。
 * 专属整体候选 `unique:<affixId>` 与组件候选 `unique-component:<affixId>:<行 key>` 追加在后；
 * 角色门控不匹配（`isAffixAllowedForChar`）时整组（含明细行）不产出候选，界面因此不显示收益。
 * @param item 装备物品
 * @param options 可选的构筑位角色 id（0 / 缺省 = 无角色上下文，不做门控判定）
 * @returns 候选列表
 */
export function createAffixIncomeCandidates(item: TranscendGearItemConfig, options: { charId?: number } = {}): AffixIncomeCandidate[] {
    const affixRolls = Array.isArray(item.affixes) ? item.affixes : []
    const uniqueAffixId = item.uniqueAffix?.affixId
    const candidates: AffixIncomeCandidate[] = []
    for (const [index, roll] of affixRolls.entries()) {
        if (uniqueAffixId !== undefined && roll.affixId === uniqueAffixId) continue
        candidates.push({ key: getAffixIncomeKey(index, roll.affixId), item: withoutAffixIndex(item, index) })
    }
    if (uniqueAffixId !== undefined) {
        const affix = getAffixById(uniqueAffixId)
        const charId = options.charId ?? 0
        const gated = affix !== undefined && charId > 0 && !isAffixAllowedForChar(affix, charId)
        if (!gated) {
            candidates.push({ key: getUniqueAffixIncomeKey(uniqueAffixId), item: withoutUniqueAffix(item, uniqueAffixId) })
            for (const component of createUniqueComponentCandidates(uniqueAffixId)) {
                candidates.push({ ...component, item })
            }
        }
    }
    return candidates
}

/** 逐词条收益请求：基准 = 预览物品（全部词条），候选 = 去掉该条后的同一物品 */
export interface AffixIncomeRequest {
    side: TranscendSlotGroup
    /** 已放入预览物品的基准装备组 */
    baselineGear: TranscendGearGroup
    /** 预览物品所在装备位 */
    slotId: number
    /** 逐条移除普通词条后的候选物品（专属组件候选可带抑制选项） */
    candidates: AffixIncomeCandidate[]
    gainContext: GearGainContext
}

export interface AffixIncomeResult {
    /** 词条 key → 去掉该词条后的相对收益比例（正号百分比口径）；算不出为 null */
    incomes: Record<string, number | null>
    failures: GearIncomeFailure[]
    /** 口径标记：team = 目标函数卡启用侧合计；owner = 无启用侧回退装备者自身侧 */
    target?: GearIncomeTarget
}

/** 增益参考候选：加算方向（候选 = 预览物品 + 词条），与移除方向的 `AffixIncomeCandidate` 区分 */
export type AdditiveIncomeCandidate = GearIncomeInput

/** 随机词条候选收益 key（与淬炼 / 移除候选的 key 命名空间隔离） */
export function getAdditiveAffixIncomeKey(affixId: number): string {
    return `add:random:${affixId}`
}

/** 淬炼词条候选收益 key */
export function getAdditiveTemperIncomeKey(affixId: number): string {
    return `add:temper:${affixId}`
}

/**
 * 收益参考的随机词条候选：候选 = 预览物品追加一条随机词条（满档），与点击「添加词缀」后
 * 重新组装的物品同口径——精锻 / 最终精锻 / 淬炼 / 附魔锚点经 `commitGearCraft` 原样重派生。
 * 超过单件词条硬上限（基础 + 其它 + 淬炼）时返回 null，界面仍列出该词条但收益不可计算。
 * @param item 当前预览物品
 * @param affix 待添加词缀
 * @param equipBaseScore 强度（决定新词条档位范围）
 * @returns 候选物品；词条数已满时为 null
 */
export function createAdditiveAffixCandidate(
    item: TranscendGearItemConfig,
    affix: DnaSeasonAffix,
    equipBaseScore: number
): TranscendGearItemConfig | null {
    const rolls = Array.isArray(item.affixes) ? item.affixes : []
    if (rolls.length >= TRANSCEND_MAX_ITEM_AFFIXES) return null
    const state = getGearCraftState(item)
    const roll = { ...createAffixRoll(affix, "random", Math.max(1, Math.round(equipBaseScore))), masterworkLevel: state.masterworkLevel }
    return commitGearCraft(item, [...rolls, roll], state, {
        finalMasterworkAffixIndex: state.finalMasterworkAffixIndex,
        temperingAffixIndex: state.temperingAffixIndex,
        enchantAffixIndex: state.enchantAffixIndex,
    })
}

/**
 * 收益参考的淬炼词条候选：与淬炼 tab 点击同口径 `applyTemper`（新增或替换，满档），
 * 然后把次数回填为当前物品的累计次数——候选代表「对当前装备做这次淬炼」，不是又一次真实淬炼。
 * 词条不合法（池外 / 基础 / 专属 / 附魔快照原词条 / 品质门槛）返回 null。
 * @param item 当前预览物品
 * @param affix 淬炼词缀
 * @returns 候选物品；淬炼不成立时为 null
 */
export function createAdditiveTemperCandidate(item: TranscendGearItemConfig, affix: DnaSeasonAffix): TranscendGearItemConfig | null {
    const next = applyTemper(item, { affixId: affix.id })
    if (next === item) return null
    const state = getGearCraftState(item)
    if (!next.craft || state.temperingCount === next.craft.temperingCount) return next
    return { ...next, craft: { ...next.craft, temperingCount: state.temperingCount } }
}

/**
 * 逐词条 / 加算参考的公共请求：候选只改写 owner side 的装备组，组件抑制收敛到 owner 侧 + 当前装备位。
 * @param payload 请求体
 * @returns 基准合计、key → 伤害差分与失败列表
 */
function postAffixIncomeRequest(payload: AffixIncomeRequest): Promise<GearIncomeResult> {
    const candidates = payload.candidates.map(candidate => {
        const scoped = candidate.suppress
            ? {
                  ...candidate.suppress,
                  // 收敛到 owner 侧 + 当前装备位：同词条装在别的侧时不重复扣除
                  ownerSide: candidate.suppress.ownerSide ?? payload.side,
                  slotId: candidate.suppress.slotId ?? payload.slotId,
              }
            : undefined
        return {
            key: candidate.key,
            gear: withGearItem(payload.baselineGear, payload.slotId, candidate.item),
            ...(scoped ? { suppress: scoped } : {}),
        }
    })
    return postIncomeRequest({
        charId: payload.gainContext.charId,
        settings: payload.gainContext.settings,
        inv: payload.gainContext.inv,
        side: payload.side,
        baselineGear: payload.baselineGear,
        candidates,
    })
}

/**
 * 请求增益参考候选的相对收益（加算方向）：`(候选 - 基准) / 基准`，与库存物品收益同口径。
 * 基准 = 已放入预览物品的装备组；候选只改写 owner side 的装备组。
 * @param payload 请求体
 * @returns key → 收益比例与候选失败列表
 */
export function requestAdditiveIncomes(payload: AffixIncomeRequest): Promise<AffixIncomeResult> {
    if (!payload.candidates.length) return Promise.resolve({ incomes: {}, failures: [] })
    if (!isGearIncomeDataReady()) return Promise.reject(new Error("data-unavailable"))
    return postAffixIncomeRequest(payload).then(result => {
        const incomes: Record<string, number | null> = {}
        for (const candidate of payload.candidates) {
            const delta = result.incomes[candidate.key]
            incomes[candidate.key] = typeof delta === "number" ? relativeGain(result.baseline + delta, result.baseline) : null
        }
        return { incomes, failures: result.failures, target: result.target }
    })
}

/**
 * 请求预览物品逐条词条的相对收益：`(全量 - 去掉该条) / 去掉该条`，与装备相对收益同口径。
 * 基准 / 候选均按目标函数卡的团队合计求值（候选只改写 owner side 的装备组）。
 * worker 差分是「候选 - 基准」，因此基准取全量物品、候选取去掉一条后的物品。
 * @param payload 请求体
 * @returns key → 收益比例与候选失败列表
 */
export function requestAffixIncomes(payload: AffixIncomeRequest): Promise<AffixIncomeResult> {
    if (!payload.candidates.length) return Promise.resolve({ incomes: {}, failures: [] })
    if (!isGearIncomeDataReady()) return Promise.reject(new Error("data-unavailable"))
    return postAffixIncomeRequest(payload).then(result => {
        const incomes: Record<string, number | null> = {}
        for (const candidate of payload.candidates) {
            const delta = result.incomes[candidate.key]
            incomes[candidate.key] = typeof delta === "number" ? relativeGain(result.baseline, result.baseline + delta) : null
        }
        return { incomes, failures: result.failures, target: result.target }
    })
}
