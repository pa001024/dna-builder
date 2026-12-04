/**
 * 升华等级曲线的纯计算：累计经验、区间经验、区间奖励。
 * 页面（DBTranscendenceLevelView）与测试共用，口径变更只改这里。
 */

export interface LevelCurveRow {
    level: number
    requiredExp: number
    /** 1 级升到本级所需的全部经验（不含本级自身的升级档） */
    totalExp: number
}

/**
 * 按行序累计 totalExp；输入需已按 level 升序。
 * @param levels 单阶段的等级曲线行（含 requiredExp）
 * @returns 带 totalExp 的曲线行
 */
export function buildLevelCurve<T extends { level: number; requiredExp: number }>(levels: T[]): (T & LevelCurveRow)[] {
    let total = 0
    return levels.map(row => {
        const totalExp = total
        total += row.requiredExp
        return { ...row, totalExp }
    })
}

/**
 * 从 from 级升到 to 级所需的经验：sum(requiredExp[from..to-1])。
 * 利用 totalExp 差值 O(1) 求解；from >= to 或等级缺失时返回 0。
 * @param curve buildLevelCurve 的结果
 * @param from 起始等级
 * @param to 目标等级
 * @returns 升级所需经验
 */
export function rangeRequiredExp(curve: LevelCurveRow[], from: number, to: number): number {
    if (from >= to) {
        return 0
    }

    const start = curve.find(row => row.level === from)?.totalExp
    const end = curve.find(row => row.level === to)?.totalExp

    return start === undefined || end === undefined ? 0 : end - start
}

/**
 * from..to（含两端）各级达到时领取的奖励按奖励 id 汇总。
 * 游戏语义：升到第 N 级时领取该级奖励，故 1→100 恰好覆盖全部 100 档。
 * @param rows 带 reward 的曲线行
 * @param from 起始等级
 * @param to 目标等级
 * @returns 奖励 id → 累计数量
 */
export function rangeRewardTotals<T extends { level: number; rewardId: number; rewardCount: number }>(
    rows: T[],
    from: number,
    to: number
): Map<number, number> {
    const totals = new Map<number, number>()
    if (from >= to) {
        return totals
    }

    for (const row of rows) {
        if (row.level < from || row.level > to) {
            continue
        }
        totals.set(row.rewardId, (totals.get(row.rewardId) ?? 0) + row.rewardCount)
    }

    return totals
}
