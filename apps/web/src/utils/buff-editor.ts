import type { CharBuild, LeveledBuff } from "@/data"
import { formatSkillLevelBonus, isSkillLevelAttrKey } from "@/data/skillLevels"
import { roundBuffValue } from "@/util"
import { displayBuffKey } from "@/utils/page-eval"
import { matchPinyin } from "./pinyin-utils"

export interface BuffEditorOption {
    label: string
    value: LeveledBuff
    /** 展示用描述（特效行传国际化后的熔炼/效果文案；缺省时用 value.描述匹配） */
    description?: string
}

export interface ParsedBuffEntry {
    name: string
    level: number | undefined
}

/**
 * BUFF 在编辑器中的选中身份：带挂载点的特效按 `pt/pid` 区分（金/紫同名特效不能互相串选），
 * 普通 BUFF 没有挂载点，按名称匹配。
 * @param buff BUFF 实例
 * @returns 稳定的选择键
 */
export function buffSelectionKey(buff: Pick<LeveledBuff, "名称" | "pt" | "pid">): string {
    return buff.pid === undefined ? buff.名称 : `${buff.pt ?? ""}:${buff.pid}`
}

type DisplayBuff = Pick<LeveledBuff, "名称" | "等级" | "getProperties">

const summaryNumKeys = new Set([
    "有效生命",
    "基础攻击",
    "基础生命",
    "基础护盾",
    "基础防御",
    "攻击范围",
    "固定攻击",
    "固定生命",
    "神智回复",
    "单次神智回复",
    "神智消耗",
    "最大耐受",
    "基础装填",
    "基础弹匣",
    "连击持续时间",
    "子弹爆炸范围",
    "技能倍率加数",
    "技能倍率赋值",
])

/**
 * 格式化自定义 BUFF 摘要中的数值。
 * @param prop 属性名
 * @param value 属性值
 * @returns 格式化后的文本
 */
function formatSummaryValue(prop: string, value: number) {
    if (isSkillLevelAttrKey(prop)) return formatSkillLevelBonus(value)
    if (summaryNumKeys.has(prop)) {
        return value > 0 && !prop.startsWith("基础") ? `+${+value.toFixed(2)}` : `${+value.toFixed(2)}`
    }
    const percent = value * 100
    return `${percent >= 0 ? "+" : ""}${percent % 1 === 0 ? percent.toFixed(0) : percent.toFixed(1)}%`
}

/**
 * 格式化自定义 BUFF 的附加摘要。
 * @param buff BUFF 实例
 * @returns 形如“(攻击+100%)”的摘要；没有有效属性时返回空字符串
 */
export function formatCustomBuffSummary(buff: DisplayBuff): string {
    const parts = Object.entries(buff.getProperties())
        .filter(([, value]) => value !== 0)
        .map(([prop, value]) => `${prop}${formatSummaryValue(prop, value)}`)
    return parts.length > 0 ? `(${parts.join(", ")})` : ""
}

/**
 * 格式化 BUFF 的展示名称。
 * @param buff BUFF 实例
 * @returns 用于列表、复制等场景的名称
 */
export function formatBuffDisplayName(buff: DisplayBuff): string {
    if (buff.名称 !== "自定义BUFF") {
        return buff.名称
    }
    return `${buff.名称}${formatCustomBuffSummary(buff)}`
}

/**
 * 按 BUFF 语法切分剪贴板文本，忽略自定义 BUFF 摘要中的逗号。
 * @param text 剪贴板文本
 * @returns 片段列表
 */
export function splitBuffClipboardTokens(text: string): string[] {
    const tokens: string[] = []
    let current = ""
    let depth = 0

    for (let index = 0; index < text.length; index += 1) {
        const char = text[index]
        if (char === "(") {
            depth += 1
            current += char
            continue
        }
        if (char === ")") {
            depth = Math.max(0, depth - 1)
            current += char
            continue
        }
        if (depth === 0 && (char === "," || char === "\n" || char === "\r" || char === "，")) {
            const trimmed = current.trim()
            if (trimmed) {
                tokens.push(trimmed)
            }
            current = ""
            continue
        }
        current += char
    }

    const trimmed = current.trim()
    if (trimmed) {
        tokens.push(trimmed)
    }

    return tokens
}

/**
 * 从自定义 BUFF 文本中解析属性列表。
 * @param token 单个自定义 BUFF 文本片段
 * @returns 属性列表；无法解析时返回 null
 */
export function parseCustomBuffSummary(token: string): [string, number][] | null {
    const normalized = token.replace(/\s+/g, "")
    const match = normalized.match(/^自定义BUFF(?:\((.*)\))?(?:\*(\d+))?$/)
    if (!match) {
        return null
    }

    const summary = match[1]
    if (!summary) {
        return []
    }

    return summary
        .split(/[,\n，]+/g)
        .map(part => part.trim())
        .filter(Boolean)
        .map(part => {
            const propertyMatch = part.match(/^(.+?)([+-]?\d+(?:\.\d+)?)(%)?$/)
            if (!propertyMatch) return null
            const property = propertyMatch[1]
            const value = Number(propertyMatch[2])
            if (Number.isNaN(value)) return null
            // 百分数除以100与累加可能产生浮点尾差（如0.23499999），统一舍入到6位小数后再序列化
            return [property, roundBuffValue(propertyMatch[3] ? value / 100 : value)] as [string, number]
        })
        .filter((item): item is [string, number] => item !== null)
}

/**
 * 将 BUFF 列表格式化为剪贴板文本。
 * @param buffs 当前选中的 BUFF 列表
 * @param buffOptions BUFF 选项列表
 * @returns 逗号分隔的 BUFF 文本
 */
export function formatBuffClipboardText(buffs: Pick<LeveledBuff, "名称" | "等级">[], buffOptions: BuffEditorOption[]): string {
    const optionMap = new Map(buffOptions.map(option => [option.label, option]))
    return buffs
        .map(buff => {
            const option = optionMap.get(buff.名称)
            const defaultLevel = option?.value.等级
            const displayName = option?.label === "自定义BUFF" ? formatBuffDisplayName(option.value) : buff.名称
            if (defaultLevel === undefined || buff.等级 !== defaultLevel) {
                return `${displayName}*${buff.等级}`
            }
            return displayName
        })
        .join(", ")
}

/**
 * 解析剪贴板中的 BUFF 文本。
 * @param text 剪贴板文本
 * @returns 解析后的 BUFF 条目
 */
export function parseBuffClipboardText(text: string): ParsedBuffEntry[] {
    return splitBuffClipboardTokens(text)
        .filter(Boolean)
        .map<ParsedBuffEntry | null>(token => {
            const normalized = token.replace(/\s+/g, "")
            const customMatch = normalized.match(/^自定义BUFF(?:\([^)]*\))?(?:\*(\d+))?$/)
            if (customMatch) {
                return {
                    name: "自定义BUFF",
                    level: customMatch[1] ? Number(customMatch[1]) : undefined,
                }
            }
            const match = normalized.match(/^(.+?)(?:\*(\d+))?$/)
            if (!match) return null
            return {
                name: match[1],
                level: match[2] ? Number(match[2]) : undefined,
            }
        })
        .filter((item): item is ParsedBuffEntry => item !== null)
}

/**
 * 判断 BUFF 是否匹配搜索词。
 * @param option BUFF 选项
 * @param query 搜索词
 * @returns 是否匹配
 */
export function matchBuffOptionQuery(option: BuffEditorOption, query: string): boolean {
    const normalizedQuery = query.trim()
    if (!normalizedQuery) return true
    if (option.label.includes(normalizedQuery)) return true
    if (option.description?.includes(normalizedQuery)) return true
    if (option.value.描述?.includes(normalizedQuery)) return true
    if (matchPinyin(option.label, normalizedQuery).match) return true
    if (option.description && matchPinyin(option.description, normalizedQuery).match) return true
    if (option.value.描述 && matchPinyin(option.value.描述, normalizedQuery).match) return true
    return false
}

/**
 * 把 worker 求值包给出的最终数值表覆盖到展示实例上（动态表达式键按当前构筑求值后的结果）。
 * 覆盖后再无 prepareBuff 需求：展示链不再触发主线程整轮属性重算。
 * @param buff 展示实例（克隆）
 * @param values 最终数值表；缺省时原样返回
 * @returns 覆盖后的实例
 */
export function applyEvaluatedBuffValues(buff: LeveledBuff, values: Record<string, number> | undefined): LeveledBuff {
    if (!values) return buff
    for (const [key, value] of Object.entries(values)) {
        buff.values[key] = value
    }
    return buff
}

/**
 * 已选 BUFF 的展示实例：按名称 + 挂载点（`pt` / `pid`）从已选列表取实际生效实例，再按构筑求值。
 * 已选实例可能带溯源规则的字段覆盖（如 `菲娜被动(团队)` 45%），未选 / 不同挂载点回落到候选实例基础值。
 * 提供 worker 求值值表（`buffValues`）时按表覆盖（主线程零求值）；否则回退 `prepareBuff` 现算。
 * @param label 候选 BUFF 名称（`buffOptions.label`）
 * @param value 候选 BUFF 实例（数据基础值）
 * @param selectedBuffs 已选 BUFF 实例（含覆盖后的字段）
 * @param charBuild 当前构筑（缺省时原样返回）
 * @param buffValues worker 求值的最终数值表（key = `${名称}|${pt}|${pid}`）
 * @returns 展示用 BUFF 实例
 */
export function resolveSelectedDisplayBuff(
    label: string,
    value: LeveledBuff,
    selectedBuffs: readonly LeveledBuff[],
    charBuild: CharBuild | undefined,
    buffValues?: Record<string, Record<string, number>>
): LeveledBuff {
    const mounted = selectedBuffs.find(buff => buff.名称 === label && buff.pt === value.pt && buff.pid === value.pid)
    const source = mounted ?? value
    const evaluated = buffValues?.[displayBuffKey(source.名称, source.pt, source.pid)] ?? buffValues?.[displayBuffKey(source.名称)]
    if (evaluated) {
        // 展示值绝不就地写入共享实例（候选项在宿主间共享）：统一克隆后覆盖
        return applyEvaluatedBuffValues(source.clone(), evaluated)
    }
    return charBuild?.prepareBuff(source) || source
}
