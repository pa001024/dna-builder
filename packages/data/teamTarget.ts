/**
 * 三人目标函数合计的纯数据规则：参与侧判定与结果行标签。
 *
 * 这是跨页面 / 跨进程的唯一真源——原版构筑页目标卡、构筑列表卡、worker 批量求值
 * 共用同一份「谁参与合计」与「合计值叫什么名字」的口径；参与段里任一表达式无效或
 * 装配失败时合计不可用（各消费端自行处理失败表现），不在本模块展开。
 *
 * 所有函数只读归一化后的 `CharSettings`（`normalizeCharSettings` 输出），不做任何构筑装配。
 */
import { type CharSettings, normalizeTeamCharId } from "./charSettings"
import type { TranscendSlotGroup } from "./transcendSettings"

/**
 * 求参与目标值合计的侧集合：主控要 `mainTargetEnabled` 且角色有效，
 * 协战要 `assistN.enabled` 且 `teamN` 为正数角色 id。全部禁用时返回空数组（合计不可用）。
 * @param settings 归一化后的完整角色配置
 * @param charId 主控角色 id
 * @returns 参与合计的侧列表（按 主控 → 协战一 → 协战二 顺序）
 */
export function participatingTargetSides(settings: CharSettings, charId: number): TranscendSlotGroup[] {
    const sides: TranscendSlotGroup[] = []
    if (charId > 0 && settings.mainTargetEnabled) sides.push("main")
    for (const side of ["assist1", "assist2"] as const) {
        const teamCharId = normalizeTeamCharId(side === "assist1" ? settings.team1 : settings.team2) ?? 0
        if (teamCharId <= 0 || !settings[side]?.enabled) continue
        sides.push(side)
    }
    return sides
}

/** 收益 / 装备生成的参与侧与口径标记 */
export interface TeamTargetSides {
    sides: TranscendSlotGroup[]
    /** team = 目标函数卡启用侧合计；owner = 无启用侧时回退装备者自身侧 */
    target: "team" | "owner"
}

/**
 * 收益 / 装备生成参与侧：目标函数卡启用侧；无启用侧时回退装备者自身侧并标记 owner。
 * @param settings 归一化后的完整角色配置
 * @param charId 主控角色 id
 * @param ownerSide 装备者自身侧
 * @returns 参与侧与口径标记
 */
export function resolveTargetSides(settings: CharSettings, charId: number, ownerSide: TranscendSlotGroup): TeamTargetSides {
    const sides = participatingTargetSides(settings, charId)
    if (!sides.length) return { sides: [ownerSide], target: "owner" }
    return { sides, target: "team" }
}

/**
 * 构筑位对应的角色 id：主控取页面角色，协战取 `teamN`（非正数视为未配置）。
 * @param settings 归一化配置
 * @param side 构筑位
 * @param charId 主控角色 id
 * @returns 角色 id；未配置为 0
 */
export function ownerCharIdOf(settings: CharSettings, side: TranscendSlotGroup, charId: number): number {
    if (side === "main") return charId
    return normalizeTeamCharId(side === "assist1" ? settings.team1 : settings.team2) ?? 0
}

/**
 * 队伍目标合计的结果行标签（目标函数卡 / 构筑列表卡共用同一条规则）：
 * 1. 主控参与且目标表达式非空 → 主控表达式（自定义口径的构筑，表达式本身就是这个值的名称）；
 * 2. 恰好一段参与 → 该段表达式，否则该段技能名（默认表达式「伤害」的构筑按技能称呼）；
 * 3. 其余（多段参与且主控无表达式、无参与段、均无可用名称）→ null，调用方显示「合计」。
 * @param settings 归一化后的完整角色配置
 * @param charId 主控角色 id
 * @returns 标签文本；无可用名称时为 null
 */
export function getTeamTargetLabel(settings: CharSettings, charId: number): string | null {
    const participating = participatingTargetSides(settings, charId)
    if (participating.includes("main")) {
        const expression = settings.targetFunction.trim()
        if (expression) return expression
    }
    if (participating.length === 1) {
        const side = participating[0]
        if (side === "main") return settings.targetFunction.trim() || settings.baseName || null
        return settings[side].targetFunction.trim() || settings[side].baseName || null
    }
    return null
}
