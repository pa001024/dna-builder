import type { CharSkillLevels } from "./charSettings"
import { normalizeTeamCharId, TRACE_LEVEL_MAX } from "./charSettings"
import { buffMap, charMap } from "./d"
import type { TraceBuffRule, TraceEffect } from "./d/trace.data"
import { traceEffectData } from "./d/trace.data"
import type { Buff } from "./data-types"
import { LeveledBuff } from "./leveled/LeveledBuff"
import { isSkillLevelAttrKey, SKILL_LEVEL_ATTR_KEYS } from "./skillLevels"
import type { TranscendTeamSideContext } from "./transcend"
import type { TranscendSlotGroup } from "./transcendSettings"

/**
 * 角色溯源：`角色 × 根源` 的结构化效果表 + 收集引擎。
 * 效果数据在 `d/trace.data.ts`（仅收手写 BUFF 无法表达的精确条目），本文件只含引擎与设置归一化。
 *
 * 口径：
 * - 根源数值的第一来源是 buff 表：按固定键 `{角色名}{N}溯` 匹配手写 BUFF 直接复用其
 *   attr / mx / `条件.队友` 作用范围，不做二次建模；无法表达的（层数联动 / 规则 / code / 合并拆分）
 *   才进精确表 `d/trace.data.ts`，精确条目与同根源手写条目冲突时以精确表为准。
 * - 每侧以 `traceOffRoots`（关闭的根源序号）逐根源开关，缺省全部激活——没有累积
 *   逐根源开关：各根源独立生效，层数档位与规则只看所属根源是否开启。
 * - `self` 只注入来源侧；`all-teammates` 注入全队（含自身）；`other-teammates` 只注入队友。
 * - `requiresBuff` 只在该侧手动选中了对应 BUFF 时注入（如 1 溯穿透要求持有 `菲娜Q` 追加伤害）。
 * - 属性值与 BUFF `attr` 同口径：数字为每层数值（× 等级 × 覆盖率），数组按等级取档（× 覆盖率），
 *   字符串为动态表达式（不按等级缩放，但乘覆盖率——与 BUFF `applyAttr` 的覆盖率口径一致）；
 *   `{层数}` 占位符在收集期替换，纯数字算术当场求值。
 * - 有 `mx` 的效果按每侧 `traceStacks`（`[根源, 等级, 覆盖率?]`）缩放：缺省等级 = mx、覆盖率 1；
 *   技能等级三键不受缩放（半个技能等级不存在）。
 * - 技能等级是固定模式：有第 3 根源 → 战技 +2 / 被动 +1，有第 5 根源 → 终结技 +2 / 被动 +1，
 *   全角色一致，直接产出 `E技能等级` / `Q技能等级` / `P技能等级` 属性键，不解析原文。
 * - 溯源效果以派生 BUFF（`pt = Trace`）注入构筑，不写回 `settings.buffs`，避免双计；
 *   选择器中的同名手写条目按固定键隐藏，本侧副本由构筑工厂跳过注入。
 * - 同一来源侧 + 同一根源的效果合并为一条派生 BUFF，名称为 `<角色名><N>溯`。
 * - 规则（`TraceBuffRule`）在归属根源开启且受益侧持有目标 BUFF 时覆盖其字段，不产生增量 BUFF。
 */

/** 溯源派生 BUFF 的挂载类型（`LeveledBuff.pt`） */
export const TRACE_BUFF_SOURCE = "Trace"

/** 根源序号上限：定义在 `charSettings`（设置默认值与钳制共用的常量），此处再导出保持既有 import 面 */
export { TRACE_LEVEL_MAX }

/** 归一化期的等级上限（收集期再按角色实际 `mx` 钳制） */
const TRACE_STACK_LEVEL_MAX = 99

/** 单条溯源层数设置：`[根源序号, 等级, 覆盖率?]`；缺省（无条目）= 该根源按层数上限满层、覆盖率 1 */
export type TraceStack = [number, number, number?]

/** 一条生效的字段覆盖（由规则求值产出，TS 与 wasm 请求副本共用） */
export interface TraceBuffOverride {
    /** 目标 BUFF 名称 */
    target: string
    /** 覆盖字段 */
    attrs: Record<string, number | string>
    /** 规则来源角色 / 根源 / 构筑位（排查与展示用） */
    charId?: number
    grade?: number
    ownerSide?: TranscendSlotGroup
    note?: string
}

/** 溯源注入结果（与 `TranscendEffects` 同构的可并集子集） */
export interface TraceEffects {
    buffs: LeveledBuff[]
    warnings: string[]
    /** 命中条件的字段覆盖（按受益侧收集） */
    buffOverrides: TraceBuffOverride[]
}

/** 溯源收集所需的设置投影（兼容 `CharSettings` 与升华构筑设置） */
export interface TraceSideSettings {
    /** 关闭的根源序号（1..该角色最大根源）；缺省 = 全部激活 */
    traceOffRoots?: number[]
    /** 层数 / 覆盖率设置；缺省 = 全部按 `mx` 满层、覆盖率 1 */
    traceStacks?: TraceStack[]
    buffs?: readonly [string, number, number?][]
}

export interface TraceSettingsSource {
    /** 关闭的根源序号（1..该角色最大根源）；缺省 = 全部激活 */
    traceOffRoots?: number[]
    /** 层数 / 覆盖率设置；缺省 = 全部按 `mx` 满层、覆盖率 1 */
    traceStacks?: TraceStack[]
    buffs?: readonly [string, number, number?][]
    main?: {
        traceOffRoots?: number[]
        traceStacks?: TraceStack[]
    } | null
    team1?: string | number
    team2?: string | number
    assist1?: TraceSideSettings | null
    assist2?: TraceSideSettings | null
}

/** 收集选项 */
export interface TraceCollectOptions {
    /** 主控角色 id（无 `teamSides` 时用于主控侧） */
    charId?: number
    /** 三侧团队上下文：缺省时按 settings 的 team1/team2 推断 */
    teamSides?: readonly TranscendTeamSideContext[]
    /** 覆盖某侧的手动 BUFF 名称来源（升华构筑设置为全局 BUFF 列表） */
    buffNames?: Partial<Record<TranscendSlotGroup, readonly string[]>>
}

/** 溯源手写 BUFF 的固定键：`{角色名}{N}溯`（buff 表是溯源数值的第一来源） */
function legacyTraceBuffName(charName: string, grade: number): string {
    return `${charName}${grade}溯`
}

/** 派生溯源表缓存（数据包换入会清空重建 Map，按表体量失效） */
let derivedCache: { key: string; effects: Map<number, TraceEffect[]> } | null = null

/**
 * 角色最大根源数：由角色数据 `溯源` 条数推导（6/7）；角色未知或没有溯源时为 0。
 * @param charId 角色 id
 * @returns 最大根源数
 */
export function getMaxTraceLevel(charId: number | undefined): number {
    if (typeof charId !== "number" || !Number.isFinite(charId)) return 0
    const char = charMap.get(charId > 9999 ? Math.trunc(charId / 100) : charId)
    return Math.min(TRACE_LEVEL_MAX, char?.溯源?.length ?? 0)
}

/**
 * 归一化关闭的根源列表：整数、去重、升序，只保留 1..该角色最大根源（未知角色按通用上限）。
 * @param value 原始关闭列表
 * @param charId 角色 id（决定上限）
 * @returns 关闭的根源序号
 */
export function normalizeTraceOffRoots(value: unknown, charId?: number): number[] {
    const limit = resolveRootLimit(charId)
    if (!Array.isArray(value)) return []
    const roots = new Set<number>()
    for (const entry of value) {
        if (!Number.isFinite(entry)) continue
        const root = Math.round(entry as number)
        if (root >= 1 && root <= limit) roots.add(root)
    }
    return [...roots].sort((left, right) => left - right)
}

/**
 * 解析一侧的关闭根源列表：只做归一化（整数、去重、按角色上限过滤），缺省为全部激活。
 * @param offRoots 关闭的根源序号
 * @param charId 角色 id（决定上限）
 * @returns 关闭的根源序号
 */
export function resolveTraceOffRoots(offRoots: unknown, charId?: number): number[] {
    return normalizeTraceOffRoots(offRoots, charId)
}

/**
 * 翻转一侧某根源的激活状态，返回新的关闭列表（不改入参）。
 * @param target 该侧设置（读 `traceOffRoots`）
 * @param root 根源序号
 * @param active 目标激活状态
 * @param charId 角色 id（决定上限）
 * @returns 新的关闭根源列表
 */
export function setTraceRootActive(
    target: { traceOffRoots?: number[] } | null | undefined,
    root: number,
    active: boolean,
    charId?: number
): number[] {
    const off = new Set(resolveTraceOffRoots(target?.traceOffRoots, charId))
    if (active) off.delete(root)
    else off.add(root)
    return normalizeTraceOffRoots([...off], charId)
}

/**
 * 归一化层数 / 覆盖率设置：根源取整数并按角色根源上限过滤，等级钳 1..99，
 * 覆盖率钳 0..1 且保留 6 位小数（1 时省略第三项）；同根源去重取最后一条，按根源升序。
 * 非法项（非数组 / 根源或等级非有限数 / 越界根源）直接丢弃。
 * @param value 原始设置
 * @param charId 角色 id（决定根源上限；未知角色按通用上限 7）
 * @returns 归一化后的层数设置
 */
export function normalizeTraceStacks(value: unknown, charId?: number): TraceStack[] {
    const limit = resolveRootLimit(charId)
    if (!Array.isArray(value)) return []
    const entries = new Map<number, TraceStack>()
    for (const entry of value) {
        if (!Array.isArray(entry)) continue
        const [rawRoot, rawLevel, rawCoverage] = entry as unknown[]
        if (!Number.isFinite(rawRoot) || !Number.isFinite(rawLevel)) continue
        const root = Math.round(rawRoot as number)
        if (root < 1 || root > limit) continue
        const level = Math.max(1, Math.min(TRACE_STACK_LEVEL_MAX, Math.round(rawLevel as number)))
        const coverage =
            typeof rawCoverage === "number" && Number.isFinite(rawCoverage) ? Math.max(0, Math.min(1, Number(rawCoverage.toFixed(6)))) : 1
        entries.set(root, coverage >= 1 ? [root, level] : [root, level, coverage])
    }
    return [...entries.values()].sort((left, right) => left[0] - right[0])
}

/**
 * 读取某根源的生效等级与覆盖率：缺省等级 = `mx`（无 mx 恒 1），等级钳 1..mx，覆盖率钳 0..1。
 * @param stacks 该侧的层数设置
 * @param root 根源序号
 * @param mx 该效果的层数上限
 * @returns 生效等级与覆盖率
 */
export function resolveTraceStackValue(
    stacks: readonly TraceStack[] | undefined,
    root: number,
    mx?: number
): { level: number; coverage: number } {
    const maxLevel = typeof mx === "number" && Number.isFinite(mx) && mx > 1 ? Math.round(mx) : 1
    let entry: TraceStack | undefined
    for (const item of stacks ?? []) {
        if (Array.isArray(item) && item[0] === root) entry = item
    }
    const level = entry && Number.isFinite(entry[1]) ? Math.max(1, Math.min(maxLevel, Math.round(entry[1] as number))) : maxLevel
    const coverage = entry && typeof entry[2] === "number" && Number.isFinite(entry[2]) ? Math.max(0, Math.min(1, entry[2])) : 1
    return { level, coverage }
}

/**
 * 某根源的默认等级（该根源各效果的 `mx` 最大值；无 mx 为 1）。
 * @param charId 角色 id
 * @param root 根源序号
 * @returns 默认等级
 */
export function resolveDefaultTraceStackLevel(charId: number | undefined, root: number): number {
    if (typeof charId !== "number" || charId <= 0) return 1
    let mx = 1
    for (const effect of getTraceEffects(charId)) {
        if (effect.grade === root) mx = Math.max(mx, Math.round(effect.mx ?? 1))
    }
    return Math.max(1, mx)
}

/**
 * 写入某侧某根源的等级（保留既有覆盖率），返回新的层数设置（不改入参）。
 * @param target 该侧设置
 * @param root 根源序号
 * @param level 目标等级（归一化期钳 1..99，收集期再按 mx 钳制）
 * @param charId 角色 id（决定根源上限）
 * @returns 新的层数设置
 */
export function setTraceStackLevel(
    target: { traceStacks?: TraceStack[] } | null | undefined,
    root: number,
    level: number,
    charId?: number
): TraceStack[] {
    const stacks = normalizeTraceStacks(target?.traceStacks, charId)
    const entry = stacks.find(item => item[0] === root)
    const next = stacks.filter(item => item[0] !== root)
    const merged: TraceStack = entry && entry[2] !== undefined ? [root, level, entry[2]] : [root, level]
    next.push(merged)
    return normalizeTraceStacks(next, charId)
}

/**
 * 写入某侧某根源的覆盖率（保留既有等级；缺省条目按该根源默认等级 `mx` 建档），
 * 返回新的层数设置（不改入参）。
 * @param target 该侧设置
 * @param root 根源序号
 * @param coverage 覆盖率 0-1
 * @param charId 角色 id（决定根源上限与默认等级）
 * @returns 新的层数设置
 */
export function setTraceStackCoverage(
    target: { traceStacks?: TraceStack[] } | null | undefined,
    root: number,
    coverage: number,
    charId?: number
): TraceStack[] {
    const stacks = normalizeTraceStacks(target?.traceStacks, charId)
    const entry = stacks.find(item => item[0] === root)
    const level = entry?.[1] ?? resolveDefaultTraceStackLevel(charId, root)
    const next = stacks.filter(item => item[0] !== root)
    next.push([root, level, coverage])
    return normalizeTraceStacks(next, charId)
}

function resolveKnownMax(charId?: number): number {
    return typeof charId === "number" && charId > 0 ? getMaxTraceLevel(charId) : 0
}

/** 根源序号上限：已知角色取其数据上限，否则按通用上限 7 */
function resolveRootLimit(charId?: number): number {
    const max = resolveKnownMax(charId)
    return max > 0 ? max : TRACE_LEVEL_MAX
}

/**
 * 推导溯源表：buff 表是溯源数值的第一来源，按固定键 `{角色名}{N}溯` 逐根源匹配手写 BUFF，
 * attr 原样复用（数字 / 数组 / 表达式），`mx` 与 `条件.队友` 作用范围一并带入；
 * 已由精确表建模的根源跳过。另按固定模式补技能等级条目：
 * 有第 3 根源 → 战技 +2 / 被动 +1，有第 5 根源 → 终结技 +2 / 被动 +1（全角色一致，不解析原文）。
 * @returns charId → 溯源效果
 */
function getDerivedTraceTable(): { effects: Map<number, TraceEffect[]> } {
    const key = `${buffMap.size}:${charMap.size}`
    if (derivedCache?.key === key) return derivedCache
    const effects = new Map<number, TraceEffect[]>()
    /** 精确表已覆盖的（角色, 根源） */
    const explicitGrade = (charId: number, grade: number) => (traceEffectData[charId] ?? []).some(effect => effect.grade === grade)
    const push = (charId: number, effect: TraceEffect) => {
        const list = effects.get(charId) ?? []
        list.push(effect)
        effects.set(charId, list)
    }
    // charMap 按名称与 id 双键注册同一角色，必须按 id 去重，否则条目注入两遍（双计）
    const seenChars = new Set<number>()
    for (const char of charMap.values()) {
        if (typeof char?.id !== "number" || !char.溯源?.length || seenChars.has(char.id)) continue
        seenChars.add(char.id)
        const max = getMaxTraceLevel(char.id)
        for (let grade = 1; grade <= max; grade++) {
            if (explicitGrade(char.id, grade)) continue
            const buff = buffMap.get(legacyTraceBuffName(char.名称, grade))
            // 固定键必须归属本角色（防跨角色重名），attr 为空的纯机制条目不产生效果行
            if (!buff || buff.id !== char.id || !buff.attr || !Object.keys(buff.attr).length) continue
            const attrs: Record<string, number | number[] | string> = {}
            const leveled = new LeveledBuff(buff, 1)
            const materialized = leveled.getProperties()
            for (const [property, value] of Object.entries(buff.attr)) {
                if (typeof value === "string") {
                    attrs[property] = value
                } else if (Array.isArray(value)) {
                    attrs[property] = value.filter(item => typeof item === "number" && Number.isFinite(item))
                } else {
                    const perLevel = materialized[property]
                    if (typeof perLevel === "number" && Number.isFinite(perLevel) && perLevel !== 0) attrs[property] = perLevel
                }
            }
            if (!Object.keys(attrs).length) continue
            const mx = typeof buff.mx === "number" && buff.mx > 1 ? Math.round(buff.mx) : undefined
            push(char.id, {
                charId: char.id,
                grade,
                name: buff.名称,
                // 作用范围沿用条目 `条件.队友`（all/other），缺省只作用自身
                target: buff.条件?.队友 === "all" ? "all-teammates" : buff.条件?.队友 === "other" ? "other-teammates" : "self",
                attrs,
                ...(mx !== undefined ? { mx } : {}),
            })
        }
        // 技能等级固定模式：不读原文、全角色一致；精确表同根源有建模时跳过
        const patterns: [number, Record<string, number>][] = [
            [3, { E技能等级: 2, P技能等级: 1 }],
            [5, { Q技能等级: 2, P技能等级: 1 }],
        ]
        for (const [root, attrs] of patterns) {
            if (root > max || explicitGrade(char.id, root)) continue
            push(char.id, {
                charId: char.id,
                grade: root,
                name: `第${root}根源`,
                target: "self",
                attrs,
                note: "技能等级固定模式（3 溯 战技+2/被动+1、5 溯 终结技+2/被动+1）",
            })
        }
    }
    for (const list of effects.values()) list.sort((left, right) => left.grade - right.grade)
    derivedCache = { key, effects }
    return derivedCache
}

/**
 * 读取某角色的全部溯源效果（手写 BUFF 派生 + 精确表建模），按根源升序。
 * 精确条目与派生条目同根源冲突时精确优先。
 * @param charId 角色 id
 * @returns 溯源效果列表；无溯源时为空
 */
export function getTraceEffects(charId: number): TraceEffect[] {
    const explicit = traceEffectData[charId]
    // 派生表已按 grade 升序且无精确条目的角色直接复用缓存数组（只读），避免每次调用复制 + 重排
    if (!explicit) return getDerivedTraceTable().effects.get(charId) ?? []
    const derived = (getDerivedTraceTable().effects.get(charId) ?? []).filter(entry => !explicit.some(item => item.grade === entry.grade))
    return [...explicit, ...derived].sort((left, right) => left.grade - right.grade)
}

/**
 * 导出静态溯源表（wasm modules 的 `traceEffects` 数据）：charId → 效果列表。
 * 只含数据（派生 + 精确表），Rust 据此做选择 / 层数 / 规则求值，不解析中文原文。
 * @returns 非空角色映射
 */
export function buildTraceEffectTable(): Record<number, TraceEffect[]> {
    const table: Record<number, TraceEffect[]> = {}
    const seen = new Set<number>()
    for (const char of charMap.values()) {
        if (typeof char?.id !== "number" || seen.has(char.id)) continue
        seen.add(char.id)
        const list = getTraceEffects(char.id)
        if (list.length) table[char.id] = list
    }
    return table
}

/**
 * 是否为已被结构化溯源接管的手写 `*溯` 条目：名称恰是「所属角色名 + 数字 + 溯」的固定键。
 * 这类条目由溯源区按根源自动注入，从通用 BUFF 选择器隐藏。
 * @param name BUFF 名称
 * @returns 是否隐藏
 */
export function isHiddenLegacyTraceBuff(name: string): boolean {
    const buff = buffMap.get(name)
    if (!buff || typeof buff.id !== "number") return false
    const char = charMap.get(buff.id)
    if (!char?.名称) return false
    const prefix = `${char.名称}`
    if (!name.startsWith(prefix) || !name.endsWith("溯")) return false
    const digits = name.slice(prefix.length, -1)
    if (!/^\d+$/.test(digits)) return false
    const grade = Number(digits)
    return grade >= 1 && grade <= getMaxTraceLevel(buff.id)
}

/**
 * 固定键条目的持有角色是否已在队内：持有者在队时其溯源区自动注入，
 * 手动条目（任意侧）不再注入，避免双计；持有者不在队时仍可跨角色借用。
 * @param name BUFF 名称
 * @param teamCharIds 队内全部角色 id（含本侧）
 * @returns 是否跳过注入
 */
export function isTeamLegacyTraceBuff(name: string, teamCharIds: Iterable<number | undefined>): boolean {
    if (!isHiddenLegacyTraceBuff(name)) return false
    const ownerId = buffMap.get(name)?.id
    if (typeof ownerId !== "number") return false
    for (const id of teamCharIds) {
        if (typeof id === "number" && id > 0 && normalizeTeamCharId(id) === ownerId) return true
    }
    return false
}

/**
 * 安全求值纯数字四则运算（+ - * / 括号），用于把 `0.02*45` 这类模板固化为数字。
 * @param expression 纯数字表达式
 * @returns 结果；非法时为 NaN
 */
function evaluateArithmetic(expression: string): number {
    let index = 0
    const source = expression.replace(/\s+/g, "")
    const peek = () => source[index]
    const parseFactor = (): number => {
        if (peek() === "(") {
            index++
            const value = parseExpr()
            if (peek() === ")") index++
            return value
        }
        if (peek() === "-") {
            index++
            return -parseFactor()
        }
        if (peek() === "+") {
            index++
            return parseFactor()
        }
        const start = index
        while (index < source.length && /[\d.]/.test(source[index])) index++
        return start === index ? Number.NaN : Number(source.slice(start, index))
    }
    const parseTerm = (): number => {
        let value = parseFactor()
        while (peek() === "*" || peek() === "/") {
            const operator = source[index++]
            const right = parseFactor()
            value = operator === "*" ? value * right : value / right
        }
        return value
    }
    const parseExpr = (): number => {
        let value = parseTerm()
        while (peek() === "+" || peek() === "-") {
            const operator = source[index++]
            const right = parseTerm()
            value = operator === "+" ? value + right : value - right
        }
        return value
    }
    const result = parseExpr()
    return index === source.length ? result : Number.NaN
}

export function resolveTraceAttrValue(value: number | string, layers: number): number | string
export function resolveTraceAttrValue(value: number | number[] | string, layers: number): number | number[] | string
/**
 * 解析单条溯源属性：数字 / 数组原样；`{层数}` 占位符替换后，纯数字算术固化为数字，
 * 其余（引用技能字段的表达式）原样下发。
 * @param value 属性值
 * @param layers 层数上下文（2 溯层数上限决定的生效层数）
 * @returns 数字 / 数组或表达式字符串
 */
export function resolveTraceAttrValue(value: number | number[] | string, layers: number): number | number[] | string {
    if (typeof value === "number" || Array.isArray(value)) return value
    const substituted = value.replace(/\{层数\}/g, String(layers))
    if (/^[\d.\s+\-*/()]+$/.test(substituted)) {
        const result = evaluateArithmetic(substituted)
        return Number.isFinite(result) ? result : 0
    }
    return substituted
}

/**
 * 按根源等级 / 覆盖率物化单条溯源属性（与 BUFF 等级语义同口径）：
 * - 数字为每层数值 × 等级 × 覆盖率；技能等级三键永不缩放（半个技能等级不存在）；
 * - 数组按等级取档（钳 1..数组长度），只乘覆盖率；
 * - 表达式不按等级缩放（自带量纲），但乘覆盖率（与 BUFF `applyAttr` 的覆盖率口径一致），
 *   以乘法前缀的形式拼进表达式交给引擎按构筑上下文求值。
 * @param value 属性值（未替换 `{层数}`）
 * @param layers 层数上下文
 * @param level 生效等级
 * @param coverage 覆盖率 0..1
 * @param property 属性键（技能等级判定用）
 * @returns 物化后的数字或表达式
 */
export function materializeTraceAttrValue(
    value: number | number[] | string,
    layers: number,
    level: number,
    coverage: number,
    property: string
): number | string {
    const resolved = resolveTraceAttrValue(value, layers)
    if (typeof resolved === "string") {
        return coverage < 1 ? `(${coverage})*(${resolved})` : resolved
    }
    if (Array.isArray(resolved)) {
        const index = Math.min(Math.max(Math.round(level), 1), Math.max(resolved.length, 1)) - 1
        const picked = resolved[index] ?? 0
        return picked * coverage
    }
    if (isSkillLevelAttrKey(property)) return resolved
    return resolved * level * coverage
}

/**
 * 把规则产出的字段覆盖应用到同名手动 BUFF（名称 / 身份 / 等级 / 覆盖率不变，只覆盖字段）。
 * 同一目标的多条规则按收集顺序叠加（后者覆盖同名字段），不修改入参。
 * @param buffs 已构造的手动 BUFF 列表
 * @param overrides 生效的字段覆盖
 * @returns 覆盖后的 BUFF 列表（无覆盖时原样返回）
 */
export function applyTraceBuffOverrides(buffs: readonly LeveledBuff[], overrides: readonly TraceBuffOverride[]): LeveledBuff[] {
    if (!overrides.length) return buffs as LeveledBuff[]
    const merged = new Map<string, Record<string, number | string>>()
    for (const override of overrides) {
        merged.set(override.target, { ...(merged.get(override.target) ?? {}), ...override.attrs })
    }
    return buffs.map(buff => {
        const attrs = merged.get(buff.名称)
        if (!attrs) return buff
        const data = buff._originalBuffData
        const next = new LeveledBuff({ ...data, attr: { ...(data.attr ?? {}), ...attrs } }, buff.等级)
        next.coverage = buff.coverage
        // 挂载点（特效 BUFF 的金 / 紫同名区分）不随字段覆盖变化
        next.pt = buff.pt
        next.pid = buff.pid
        return next
    })
}

/**
 * 解析某角色的生效层数（如菲娜梦笔生花 30 / 2 溯 45）。
 * 默认层数始终生效；提升档位只看所属根源是否开启（逐根源开关，无累积口径）。
 * @param charId 角色 id
 * @param isRootActive 根源是否激活（关闭的根源不参与层数上限）；缺省全部激活
 * @returns 层数；该角色未定义层数时为 0
 */
export function resolveTraceLayers(charId: number, isRootActive?: (root: number) => boolean): number {
    let hasLayers = false
    let layers = 0
    for (const effect of getTraceEffects(charId)) {
        if (!effect.layers) continue
        hasLayers = true
        let value = effect.layers.default
        let applied = -1
        for (const step of effect.layers.withGrade ?? []) {
            if (step.grade <= applied) continue
            if (isRootActive && !isRootActive(step.grade)) continue
            applied = step.grade
            value = step.layers
        }
        layers = Math.max(layers, value)
    }
    return hasLayers ? layers : 0
}

/** 一侧溯源上下文 */
interface TraceSideState {
    side: TranscendSlotGroup
    charId?: number
    /** 该侧角色是否已配置；目标函数「启用」开关只影响合计，不影响溯源收发 */
    active: boolean
    offRoots: number[]
    traceStacks: TraceStack[]
    buffNames: ReadonlySet<string>
}

/** 从设置读取一侧的关闭根源 / 层数设置与 BUFF 名称 */
function readSideSettings(settings: TraceSettingsSource, side: TranscendSlotGroup) {
    if (side === "main") {
        return {
            traceOffRoots: settings.main?.traceOffRoots ?? settings.traceOffRoots,
            traceStacks: settings.main?.traceStacks ?? settings.traceStacks,
            buffs: settings.buffs,
        }
    }
    const assist = side === "assist1" ? settings.assist1 : settings.assist2
    return {
        traceOffRoots: assist?.traceOffRoots,
        traceStacks: assist?.traceStacks,
        buffs: assist?.buffs,
    }
}

/**
 * 构造三侧溯源上下文（角色 id 优先取 `teamSides`，根源开关与 BUFF 名称取设置）。
 * `active` 只表示该侧角色是否已配置：目标函数「启用」开关不参与，停用的构筑位仍照常收发溯源 BUFF。
 * @param settings 设置投影
 * @param options 收集选项
 * @returns 三侧上下文（main → assist1 → assist2）
 */
function buildTraceSides(settings: TraceSettingsSource, options: TraceCollectOptions): TraceSideState[] {
    const teamSides = options.teamSides
    const sideOf = (side: TranscendSlotGroup) => teamSides?.find(context => context.side === side)
    const mainId = normalizeTeamCharId(sideOf("main")?.charId ?? options.charId)
    const assist1Id = normalizeTeamCharId(sideOf("assist1")?.charId ?? settings.team1)
    const assist2Id = normalizeTeamCharId(sideOf("assist2")?.charId ?? settings.team2)
    const make = (side: TranscendSlotGroup, charId: number | undefined): TraceSideState => {
        const sideSettings = readSideSettings(settings, side)
        const names = new Set<string>(options.buffNames?.[side] ?? sideSettings.buffs?.map(entry => entry[0]) ?? [])
        return {
            side,
            charId,
            active: charId !== undefined,
            offRoots: resolveTraceOffRoots(sideSettings.traceOffRoots, charId),
            traceStacks: normalizeTraceStacks(sideSettings.traceStacks, charId),
            buffNames: names,
        }
    }
    return [make("main", mainId), make("assist1", assist1Id), make("assist2", assist2Id)]
}

/**
 * 该侧的根源开关集合。
 * @param state 一侧上下文
 * @returns `off` 关闭集合、`active` 是否有任一根源开启（全关时整侧跳过）
 */
function resolveActiveRoots(state: TraceSideState) {
    const off = new Set(state.offRoots)
    const max = getMaxTraceLevel(state.charId)
    let active = false
    for (let root = 1; root <= max; root++) {
        if (!off.has(root)) active = true
    }
    return { off, active }
}

/** 溯源效果注入的稳定去重 key（同一来源侧 + 同一根源合并为一条） */
function traceStackKey(source: TraceSideState, grade: number): string {
    return `trace:${source.side}:${source.charId}:${grade}`
}

/**
 * 派生 BUFF 名称：保留「角色名 + N溯」口径（`贝蕾妮卡2溯` / `菲娜4溯`），便于辨认归属。
 * @param charId 来源角色 id
 * @param grade 根源序号
 * @returns 派生 BUFF 名称
 */
function traceRootBuffName(charId: number | undefined, grade: number): string {
    const name = typeof charId === "number" ? charMap.get(charId)?.名称 : undefined
    return `${name ?? "溯源"}${grade}溯`
}

/**
 * 构造一条溯源派生 BUFF：数值在收集期固化（数字或技能字段表达式），等级恒为 1。
 * @param source 来源侧
 * @param grade 根源序号
 * @param attrs 合并后的属性表
 * @returns 带来源标识的等级化 BUFF
 */
function createTraceBuff(source: TraceSideState, grade: number, attrs: Record<string, number | string>): LeveledBuff {
    const description = charMap.get(source.charId as number)?.溯源?.[grade - 1] ?? ""
    const data: Buff = {
        id: source.charId,
        名称: traceRootBuffName(source.charId, grade),
        描述: description,
        attr: attrs,
        source: {
            kind: "trace",
            id: source.charId as number,
            grade,
            ownerSide: source.side,
            stackKey: traceStackKey(source, grade),
        },
    }
    const buff = new LeveledBuff(data, 1)
    buff.pt = TRACE_BUFF_SOURCE
    return buff
}

/** 合并同根源数值：数字累加，任一侧为表达式时保留为相加表达式 */
function mergeTraceAttrValue(existing: number | string | undefined, incoming: number | string): number | string {
    if (existing === undefined) return incoming
    if (typeof existing === "number" && typeof incoming === "number") return existing + incoming
    return `(${existing})+(${incoming})`
}

/**
 * 收集某构筑位应注入的溯源效果（与 `collectTranscendEffects` 同构）：
 * 本侧效果留在本侧；`all-teammates` / `other-teammates` 遍历其他已启用侧跨位注入；
 * 关闭的根源整条跳过；技能等级三键不受等级 / 覆盖率缩放。
 * 同一来源侧 + 同一根源的数值效果合并为一条 `角色N溯` BUFF（数值属性按来源侧 `traceStacks` 缩放）。
 * 规则在条件命中且受益侧持有目标 BUFF 时产出字段覆盖（`buffOverrides`），不产生增量 BUFF。
 * @param settings 设置投影（`CharSettings` / 升华构筑设置）
 * @param side 受益构筑位
 * @param options 角色 id / 三侧上下文 / BUFF 名称覆盖
 * @returns 可并入 `CharBuild` 的溯源 BUFF 与字段覆盖
 */
export function collectTraceEffects(
    settings: TraceSettingsSource | null | undefined,
    side: TranscendSlotGroup,
    options: TraceCollectOptions = {}
): TraceEffects {
    const result: TraceEffects = { buffs: [], warnings: [], buffOverrides: [] }
    if (!settings) return result
    const sides = buildTraceSides(settings, options)
    const target = sides.find(state => state.side === side)
    const targetBuffNames = target?.buffNames ?? new Set<string>()
    /** 每来源侧 + 根源合并后的数值属性 */
    const merged = new Map<string, { source: TraceSideState; grade: number; attrs: Record<string, number | string> }>()
    /** 规则字段覆盖（同名目标按收集顺序叠加） */
    const overrides = new Map<string, TraceBuffOverride>()
    for (const source of sides) {
        if (!source.active || !source.charId) continue
        const { off, active } = resolveActiveRoots(source)
        if (!active) continue
        const own = source.side === side
        const layers = resolveTraceLayers(source.charId, root => !off.has(root))
        const effects = getTraceEffects(source.charId)
        // 规则：归属根源开启、受益侧持有目标 BUFF 时产出字段覆盖
        const applyRule = (rule: TraceBuffRule) => {
            if (off.has(rule.grade)) return
            const scope = rule.scope ?? "all-teammates"
            const reachesSelf = scope === "self" || scope === "all-teammates"
            const reachesOthers = scope === "all-teammates" || scope === "other-teammates"
            if (own ? !reachesSelf : !reachesOthers) return
            if (!targetBuffNames.has(rule.target)) return
            const attrs: Record<string, number | string> = {}
            for (const [property, value] of Object.entries(rule.attrs)) {
                attrs[property] = resolveTraceAttrValue(value, layers)
            }
            overrides.set(rule.target, {
                target: rule.target,
                attrs: { ...(overrides.get(rule.target)?.attrs ?? {}), ...attrs },
                charId: source.charId,
                grade: rule.grade,
                ownerSide: source.side,
                note: rule.note,
            })
        }
        for (const effect of effects) {
            if (off.has(effect.grade)) continue
            for (const rule of effect.rules ?? []) applyRule(rule)
        }
        for (const effect of effects) {
            if (off.has(effect.grade)) continue
            const target2 = effect.target ?? "self"
            const reachesSelf = target2 === "self" || target2 === "all-teammates"
            const reachesOthers = target2 === "all-teammates" || target2 === "other-teammates"
            if (own ? !reachesSelf : !reachesOthers) continue
            if (effect.requiresBuff && !targetBuffNames.has(effect.requiresBuff)) continue
            const attrEntries = Object.entries(effect.attrs ?? {})
            // 纯规则 / 纯机制条目：不生成逐根源空展示 BUFF
            if (!attrEntries.length) continue
            const stack = resolveTraceStackValue(source.traceStacks, effect.grade, effect.mx)
            const key = `${source.side}:${source.charId}:${effect.grade}`
            let bucket = merged.get(key)
            if (!bucket) {
                bucket = { source, grade: effect.grade, attrs: {} }
                merged.set(key, bucket)
            }
            for (const [property, value] of attrEntries) {
                // 数字 × 等级 × 覆盖率；数组按等级取档 × 覆盖率；技能等级三键与表达式不缩放
                const scaled = materializeTraceAttrValue(value, layers, stack.level, stack.coverage, property)
                bucket.attrs[property] = mergeTraceAttrValue(bucket.attrs[property], scaled)
            }
        }
    }
    for (const bucket of merged.values()) {
        if (!Object.keys(bucket.attrs).length) continue
        result.buffs.push(createTraceBuff(bucket.source, bucket.grade, bucket.attrs))
    }
    result.buffOverrides = [...overrides.values()]
    return result
}

/**
 * 只解析某构筑位的溯源技能等级增量（3 溯 战技+2/被动+1、5 溯 终结技+2/被动+1）。
 * 预解析专用：直接读 `getTraceEffects`（不构造 BUFF、不走引擎通道），与派生 BUFF 注入同值，
 * 供 `等级来源` 解析复用。
 * @param settings 设置投影
 * @param side 构筑位
 * @param charId 该侧角色 id
 * @returns 技能等级增量 `[E, Q, P]`
 */
export function resolveTraceSkillLevelBonus(
    settings: TraceSettingsSource | null | undefined,
    side: TranscendSlotGroup,
    charId: number | undefined
): CharSkillLevels {
    const bonus: CharSkillLevels = [0, 0, 0]
    if (!settings) return bonus
    const target = buildTraceSides(settings, { charId }).find(state => state.side === side)
    if (!target?.active || !target.charId) return bonus
    const { off, active } = resolveActiveRoots(target)
    if (!active) return bonus
    for (const effect of getTraceEffects(target.charId)) {
        if (off.has(effect.grade)) continue
        if ((effect.target ?? "self") !== "self" && (effect.target ?? "self") !== "all-teammates") continue
        if (effect.requiresBuff && !target.buffNames.has(effect.requiresBuff)) continue
        for (const [property, value] of Object.entries(effect.attrs ?? {})) {
            if (typeof value !== "number" || !isSkillLevelAttrKey(property)) continue
            const index = SKILL_LEVEL_ATTR_KEYS.indexOf(property as (typeof SKILL_LEVEL_ATTR_KEYS)[number])
            if (index >= 0 && index <= 2) bonus[index] += value
        }
    }
    return bonus
}

/** 单张根源卡片的展示数据（只读，不写回设置、不注入构筑） */
export interface TraceRootCard {
    /** 根源序号 1..max */
    root: number
    /** 当前是否激活 */
    active: boolean
    /** 按当前激活根源 / 层数求值的属性：数字为已求值数值，字符串为动态表达式原文
     *（与 BUFF 的 attr 表同口径，展示层按 BUFF 方式求值 / 展示表达式；含技能等级三键） */
    attrs: Record<string, number | string>
    /** 层数上限（该根源各效果 mx 的最大值；无 mx 为 1，不显示等级控件） */
    mx: number
    /** 当前生效等级（缺省 = mx） */
    level: number
    /** 当前覆盖率（0-1，缺省 1） */
    coverage: number
    /** `requiresBuff` 未满足时的条件名 */
    note?: string
    /** `requiresBuff` 是否满足（无条件的根源恒为 true） */
    conditionMet: boolean
    /** 跨侧效果（all / other-teammates）的实际求值受益侧；纯本侧效果为 undefined */
    contextSide?: TranscendSlotGroup
}

/**
 * 构造某侧某角色的根源卡片数据：包含被关闭的根源（卡片需要能重新打开），
 * 数值按当前激活集合与 `traceStacks` 等级 / 覆盖率求值，`requiresBuff` 未满足的效果不产出数值。
 * @param settings 设置投影（`CharSettings` / 升华构筑设置）
 * @param side 构筑位（卡片所属侧）
 * @param options 角色 id / 三侧上下文 / BUFF 名称覆盖
 * @returns 1..该角色最大根源的卡片；该侧未激活或角色无溯源时为空
 */
export function buildTraceRootCards(
    settings: TraceSettingsSource | null | undefined,
    side: TranscendSlotGroup,
    options: TraceCollectOptions = {}
): TraceRootCard[] {
    if (!settings) return []
    const sides = buildTraceSides(settings, options)
    const target = sides.find(state => state.side === side)
    if (!target?.active || !target.charId) return []
    const charId = target.charId
    const max = getMaxTraceLevel(charId)
    if (!max) return []
    const { off } = resolveActiveRoots(target)
    const layers = resolveTraceLayers(charId, root => !off.has(root))
    const mainSide = sides.find(state => state.side === "main")
    const effects = getTraceEffects(charId)
    const cards: TraceRootCard[] = []
    for (let root = 1; root <= max; root++) {
        const attrs: Record<string, number | string> = {}
        let conditionMet = true
        let note: string | undefined
        let contextSide: TranscendSlotGroup | undefined
        let mx = 1
        for (const effect of effects) {
            if (effect.grade !== root) continue
            mx = Math.max(mx, Math.round(effect.mx ?? 1))
            // 跨侧效果的数值取决于受益侧（主控）的 BUFF 列表；本侧效果仍按来源侧
            const cross = (effect.target ?? "self") === "all-teammates" || (effect.target ?? "self") === "other-teammates"
            const beneficiary = cross ? (mainSide ?? target) : target
            if (cross && beneficiary.side !== side) contextSide = beneficiary.side
            if (effect.requiresBuff && !beneficiary.buffNames.has(effect.requiresBuff)) {
                conditionMet = false
                note = effect.requiresBuff
                continue
            }
            const stack = resolveTraceStackValue(target.traceStacks, root, effect.mx)
            for (const [property, value] of Object.entries(effect.attrs ?? {})) {
                // 与引擎同口径：数值 × 等级 × 覆盖率；数组按等级取档；技能等级三键与表达式不缩放
                const scaled = materializeTraceAttrValue(value, layers, stack.level, stack.coverage, property)
                if (typeof scaled === "number" && (!Number.isFinite(scaled) || scaled === 0)) continue
                attrs[property] = mergeTraceAttrValue(attrs[property], scaled)
            }
        }
        const stack = resolveTraceStackValue(target.traceStacks, root, mx)
        cards.push({
            root,
            active: !off.has(root),
            attrs,
            mx,
            level: stack.level,
            coverage: stack.coverage,
            note,
            conditionMet,
            ...(contextSide ? { contextSide } : {}),
        })
    }
    return cards
}

export type { TraceBuffRule, TraceEffect, TraceTarget } from "./d/trace.data"
