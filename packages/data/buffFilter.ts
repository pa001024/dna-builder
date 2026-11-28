import { charMap, weaponMap } from "./d"
import type { Buff } from "./data-types"
import { isHiddenLegacyTraceBuff } from "./traceEffects"

/**
 * BUFF 在前端呈现时的过滤上下文。
 */
export interface BuffSelectContext {
    /** 当前主控角色属性（元素） */
    charElm: string
    /** 当前主控角色 id + 当前角色装备武器 id（角色与武器 id 空间不冲突） */
    mainIds: Set<number>
    /** 助战角色 id + 助战武器 id（同一集合） */
    phantomIds: Set<number>
    /** 可选元素集合（多构筑位合并上下文用）；缺省回退到 `charElm` */
    elements?: Set<string>
}

/**
 * 从当前角色与助战配置构建 BUFF 过滤上下文。
 * @param options 主控与助战 id 集合
 * @returns 过滤上下文
 */
export function createBuffSelectContext(options: {
    /** 当前主控角色属性（元素） */
    charElm: string
    /** 当前主控角色 id + 当前角色装备武器 id */
    mainIds: number[]
    /** 助战角色 id + 助战武器 id */
    phantomIds: number[]
    /** 可选元素集合（多构筑位合并时传入） */
    elements?: string[]
}): BuffSelectContext {
    const context: BuffSelectContext = {
        charElm: options.charElm,
        mainIds: new Set(options.mainIds),
        phantomIds: new Set(options.phantomIds),
    }
    if (options.elements) context.elements = new Set(options.elements.filter(Boolean) as string[])
    return context
}

/**
 * 合并多个构筑位的过滤上下文：任一构筑位可选即视为可选（用于列出全部可用 BUFF）。
 * @param contexts 各构筑位上下文
 * @returns 合并后的上下文
 */
export function unionBuffSelectContexts(contexts: readonly BuffSelectContext[]): BuffSelectContext {
    const ids = new Set<number>()
    const elements = new Set<string>()
    for (const context of contexts) {
        context.mainIds.forEach(id => ids.add(id))
        context.phantomIds.forEach(id => ids.add(id))
        if (context.charElm) elements.add(context.charElm)
        context.elements?.forEach(element => elements.add(element))
    }
    return {
        charElm: contexts[0]?.charElm ?? "",
        mainIds: new Set(ids),
        phantomIds: new Set(ids),
        elements,
    }
}

/**
 * 判断 BUFF 是否由魔之楔（MOD）提供且与手动条目互斥：数据 `禁用` 非空即表示同名增益来自 MOD，
 * 此类 BUFF 必须从可选列表与注入中排除（如「乘势」「磐石」）。
 * 团队型 MOD 增益走 `条件.魔之楔` 自动派生，不使用该字段。
 * @param buff BUFF 数据
 * @returns 是否互斥于魔之楔
 */
export function isModProvidedBuff(buff: { 禁用?: readonly number[] }): boolean {
    return (buff.禁用?.length ?? 0) > 0
}

/**
 * 判断 BUFF 是否由装备（武器 / 魔之楔）自动提供：这类条目按携带者自动注入，不进入手动选择器。
 * @param buff BUFF 数据
 * @returns 是否装备自动提供
 */
export function isAutoProvidedBuff(buff: Pick<Buff, "条件">): boolean {
    return buff.条件?.武器 !== undefined || (buff.条件?.魔之楔?.length ?? 0) > 0
}

/**
 * 判断 BUFF 是否应在当前构筑中可选（前端呈现过滤）。
 *
 * 规则：
 * 1. 装备来源（`条件.武器` / `条件.魔之楔`）自动注入，不进入手动选择器。
 * 2. `条件.角色`：本源角色可选；带 `队友` 的团队 BUFF 也认助战角色。
 * 3. `条件.属性`：按当前元素（或合并上下文的元素集合）过滤。
 * 4. 无来源条件的通用 BUFF 始终可选。
 *
 * @param buff BUFF 数据
 * @param ctx 过滤上下文
 * @returns 是否可选
 */
export function isBuffSelectable(buff: Buff, ctx: BuffSelectContext): boolean {
    // 已由溯源区接管 / 旧存档兼容的 `*溯` 条目：由溯源区与存档迁移生成，通用选择器不再提供
    if (isHiddenLegacyTraceBuff(buff.名称)) return false
    if (isAutoProvidedBuff(buff)) return false
    const condition = buff.条件
    if (condition?.角色 !== undefined) {
        if (ctx.mainIds.has(condition.角色)) return true
        const team = condition.队友 === "all" || condition.队友 === "other"
        return team && ctx.phantomIds.has(condition.角色)
    }
    if (condition?.属性 !== undefined && condition.属性 !== "all") {
        return ctx.elements ? ctx.elements.has(condition.属性) : condition.属性 === ctx.charElm
    }
    // 无来源 id 的通用 BUFF 始终可选
    if (buff.id === undefined) return true
    // 角色来源：当前角色 或 助战角色
    if (charMap.has(buff.id)) {
        return ctx.mainIds.has(buff.id) || ctx.phantomIds.has(buff.id)
    }
    // 武器来源：武器 BUFF 只看助战武器
    if (weaponMap.has(buff.id)) return ctx.phantomIds.has(buff.id)
    // 未知来源 id：仅在助战集合中才显示
    return ctx.phantomIds.has(buff.id)
}
