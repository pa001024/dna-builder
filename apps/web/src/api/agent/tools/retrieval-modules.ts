import type { DbRetrievalToolOptions } from "./db-retrieval"

/**
 * 配装助手的检索模块白名单。
 *
 * 升华装备（暗金 / 专属词条 / 天赋）是改 DPS 公式与赛季配装的高频数据源，
 * 不收进来模型只能靠 mod 模块瞎猜暗金效果的归属（已在真实会话里踩过）。
 */
export const BUILD_RETRIEVAL_MODULES = [
    "char",
    "weapon",
    "mod",
    "monster",
    "pet",
    "damage",
    "transcendence-talent",
    "transcendence-affix",
    "transcendence-unique",
] as const

export const DB_RETRIEVAL_PROFILES: Record<string, DbRetrievalToolOptions> = {
    db: { story: true, askUser: true, page: true },
    build: { modules: BUILD_RETRIEVAL_MODULES, story: false, askUser: true },
}
