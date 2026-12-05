import { TRANSCEND_BUFFS, UNIQUE_AFFIX_MAP } from "./d/transcendbuff.data"
import type { Buff, BuffTeammateScope, SkillReplacement } from "./data-types"

/** 数据本体在 `d/transcendbuff.data.ts`（进数据包），这里重导出以保持既有导入方零改动 */
export { TRANSCEND_BUFFS, UNIQUE_AFFIX_MAP }

/** 手写词条名 → BUFF 的索引（按名称唯一；换包后由 `rebuildTranscendBuffIndex` 就地重建） */
export const TRANSCEND_BUFF_MAP: Map<string, Buff> = new Map()

/**
 * 重建手写词条索引。
 *
 * `TRANSCEND_BUFFS` 是数据包绑定，换包时整体替换，派生 Map 必须跟着重建
 * （与 `rebuildStaticIndexes` 里其余派生索引同批执行）。
 */
export function rebuildTranscendBuffIndex(): void {
    TRANSCEND_BUFF_MAP.clear()
    for (const buff of TRANSCEND_BUFFS) {
        TRANSCEND_BUFF_MAP.set(buff.名称, buff)
    }
}

rebuildTranscendBuffIndex()

/** @deprecated 旧拼写别名，保留向后兼容；新代码请用 `TRANSCEND_BUFFS` */
export { TRANSCEND_BUFFS as TRANSEND_BUFFS }
/** @deprecated 旧拼写别名，保留向后兼容；新代码请用 `TRANSCEND_BUFF_MAP` */
export const TRANSEND_BUFF_MAP = TRANSCEND_BUFF_MAP

/** 手写 BUFF 的技能字段名展示口径：剥掉正则锚点与转义反斜杠（`^\[速射模式\]伤害$` → `[速射模式]伤害`） */
function displayFieldName(pattern: string): string {
    return pattern.replace(/^\^+|\$+$/g, "").replace(/\\(.)/g, "$1")
}

/**
 * 从手写 BUFF 属性表推导展示数值行：剥 `@` 前缀、按属性名去重，
 * 生效范围标注（scope）取 BUFF 的 `技能` / `tag` 字段。
 * 手写 BUFF 不用等级数组，故这里不做档位取值（数组原样保留并视为非法数据）。
 * @param buffNames 手写 BUFF 名称（按映射顺序）
 * @returns 展示数值行（未折算 coverage）
 */
export function deriveTranscendDisplayValues(buffNames: readonly string[]): TranscendAffixDisplayValue[] {
    const seen = new Set<string>()
    const rows: TranscendAffixDisplayValue[] = []

    for (const buffName of buffNames) {
        const buff = TRANSCEND_BUFF_MAP.get(buffName)

        if (!buff?.attr) {
            continue
        }

        const scope: TranscendAffixValueScope = {}

        if (buff.技能) {
            scope.field = displayFieldName(buff.技能)
        }
        if (buff.tag?.length) {
            scope.tag = buff.tag.join("/")
        }

        for (const [key, raw] of Object.entries(buff.attr)) {
            const name = key.startsWith("@") ? key.slice(1) : key

            if (seen.has(name) || Array.isArray(raw)) {
                continue
            }

            seen.add(name)
            rows.push({ name, value: raw, ...(scope.field || scope.tag ? { scope: { ...scope } } : {}) })
        }
    }

    return rows
}

/** 展示数值单位：percent 为比例（0.175 = 17.5%），flat 为绝对值 */
export type TranscendAffixValueUnit = "percent" | "flat"

/** 展示数值行的生效范围：技能字段名与 / 或字段标签（游戏原文，展示时过 `gt`） */
export interface TranscendAffixValueScope {
    /** 技能字段名限定（如「星河寥落」） */
    field?: string
    /** 字段标签限定（如「下落攻击」） */
    tag?: string
}

/** 展示数值行：string 为表达式原文；除覆写行外由 `deriveTranscendDisplayValues` 从手写 BUFF 推导 */
export interface TranscendAffixDisplayValue {
    name: string
    /** percent 时为比例（0.175 = 17.5%）；flat 为绝对值 */
    value: number | string
    unit?: TranscendAffixValueUnit
    /** 预格式化展示文本（优先于 value；用于「30% × 12000%」这类非单一数值口径） */
    display?: string
    /** 界面文案键；存在时优先于 name（name 仅作检索/兜底） */
    labelKey?: string
    /** 生效范围标注（只作展示，不参与计算） */
    scope?: TranscendAffixValueScope
}

/** 效果作用目标：`other` / `all` 为队友范围，其余为本侧字段目标 */
export type TranscendAffixTarget = "self" | "summon" | "other" | "all" | "enemy"

/** 效果触发事件 */
export type TranscendAffixTrigger =
    | "ultimate"
    | "spiral-leap"
    | "dodge"
    | "skill-hit"
    | "weapon-hit"
    | "heal"
    | "disorder"
    | "combo"
    | "passive"
    | "none"

/** 效果事件参数：目标 / 触发 / 概率 / 持续 / 层数 */
export interface TranscendAffixEffectMeta {
    target?: TranscendAffixTarget
    trigger?: TranscendAffixTrigger
    chance?: number
    /** 秒；-1 = 无限 */
    duration?: number
    maxLayers?: number
}

/** 队友限定增益的目标口径：全队 / 其他队友 / 自身 */
export type TranscendTeammateTarget = BuffTeammateScope

/** 队友限定增益范式：由 BUFF `条件` 推导的只读展示视图 */
export interface TranscendTeammateMeta {
    target: TranscendTeammateTarget
    trigger?: TranscendAffixTrigger
    /** 秒；-1 = 无限 */
    duration?: number
    /** 多来源叠加：per-source = 每个来源侧一份；single = 全队只保留一份 */
    stackScope?: "per-source" | "single"
    maxStacksPerSource?: number
}

/**
 * Plan 4 专属词条的本地建模口径。
 *
 * - `status` 与上游 `affixes[].mappingStatus` 对齐：`exact` 自动映射引擎属性，`handwritten` 手写建模。
 * - 展示数值默认由 `buffs` 引用的手写 BUFF 属性表推导（`deriveTranscendDisplayValues`）；
 *   `values` 是推导不出来的覆写行（labelKey / flat 单位 / display 文本），存在时整体替换推导结果。
 * - `effect` 登记事件事实；`partial` 表示手写口径只覆盖了效果的一部分，`excluded` 只保留精确的计算缺口。
 * - 带 `addAttrs` 的词条（生命回复）仍由属性映射产出 BUFF，`buffs` 留空，只登记建模口径。
 */
export interface TranscendAffixMapping {
    /** 引用的手写 BUFF 名称（`TRANSCEND_BUFFS`）；属性映射词条为空 */
    buffs: string[]
    status: "exact" | "handwritten"
    /**
     * 武器准入（本地手写建模）：装备侧装配其中任一武器时词条才生效（整条跳过）；
     * 与角色词条的 `charIds` 同口径，仅武器专属词条登记（如 2030301 花宴 / 2040601 切割齿轮）。
     */
    weaponIds?: number[]
    /** 展示覆写行（未折算 coverage）；存在时整体替换推导，空数组表示不展示 */
    values?: TranscendAffixDisplayValue[]
    /** 效果事件参数 */
    effect?: TranscendAffixEffectMeta
    /** 只覆盖部分效果 */
    partial?: boolean
    /** 已计入的机械可读 token（UI 本地化） */
    included?: string[]
    /** 未计入的机械可读 token（UI 本地化） */
    excluded?: string[]
    /** 计入时的覆盖率（0-1），缺省 1 */
    coverage?: number
    /** 本地建模说明（非官方文案） */
    note?: string
}

/**
 * 词条手写 BUFF 携带的技能替换：按映射 BUFF 顺序合并（同源技能后者覆盖）。
 * @param affixId 词条 id
 * @returns 源技能 id → 替换载荷
 */
export function getAffixSkillReplacements(affixId: number): Record<string, SkillReplacement> {
    const result: Record<string, SkillReplacement> = {}
    for (const name of UNIQUE_AFFIX_MAP[affixId]?.buffs ?? []) {
        const replacements = TRANSCEND_BUFF_MAP.get(name)?.技能替换
        if (!replacements) continue
        for (const [sourceId, payload] of Object.entries(replacements)) result[sourceId] = payload
    }
    return result
}
