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
