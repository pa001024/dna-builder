import { nestBosses, seasons } from "./d/dnaseason.data"

/**
 * 判断副本是否属于赛季玩法「步入梦乡」（委托 / 梦魇迷境 / 螺旋迷境）：
 * 其中的怪物按 SeasonBattleRoleId 季节变体战斗属性生成。
 * 按调用现查数据模块，不做模块级缓存——数据包水合前静态表为空，过早缓存会永久误判。
 * @param dungeon 副本（只需 id 与类型字段）
 * @returns 是否使用季节变体属性
 */
export function isSeasonVariantDungeon(dungeon: { id: number; t?: string }): boolean {
    if (dungeon.t === "Rift") {
        return true
    }
    if (nestBosses.some(boss => boss.dungeonId === dungeon.id)) {
        return true
    }
    return seasons.some(season => season.commissions.some(commission => commission.dungeonId === dungeon.id))
}

/**
 * 取赛季副本的奖励规则 id（CommissionsTierRule 的 ruleId）：
 * 梦魇迷境用 NestBossConfig.SeasonDifficulty，委托用 DNASeasonCommissions.CommissionsRuleId。
 * 怪物等级与掉落由「难度档（DNASeasonTier）× 该规则」共同决定，与副本表等级无关。
 * 与 isSeasonVariantDungeon 同口径：不做模块级缓存，水合后再查即得正确结果。
 * @param dungeonId 副本 id
 * @returns 奖励规则 id；非委托/梦魇副本返回 undefined（螺旋迷境按楼层取怪，无规则 id）
 */
export function getSeasonDungeonRuleId(dungeonId: number): number | undefined {
    const nest = nestBosses.find(boss => boss.dungeonId === dungeonId)
    if (nest) {
        return nest.seasonDifficulty
    }

    for (const season of seasons) {
        const commission = season.commissions.find(item => item.dungeonId === dungeonId)
        if (commission) {
            return commission.ruleId
        }
    }

    return undefined
}
