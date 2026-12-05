// 导出所有模块

export * from "./attr-limits"
export * from "./buffSource"
export * from "./CharBuild"
export * from "./carriedBuffs"
export * from "./charSettings"
export * from "./damage-types"
export * from "./expr-name"
export * from "./leveled"
export * from "./leveled/LeveledHelpers"
export * from "./seasonDungeon"
export * from "./skillLevels"
export * from "./teamBuild"
export type { AssistSide, TeamResolver, TeamRole } from "./teamResolver"
export * from "./teamTarget"
export * from "./transcend"
export * from "./transcendBuffs"
export * from "./transcendBuild"
export * from "./transcendGear"
export * from "./transcendGearCode"
export * from "./transcendGearCraft"
export * from "./transcendSettings"

import charData from "./d/char.data"

export { charData }

import modData from "./d/mod.data"

export { modData }

import weaponData from "./d/weapon.data"

export { weaponData }

import monsterData from "./d/monster.data"

export type { DynamicMonster, Monster } from "./d/monster.data"
/** 木桩怪物（id 即防御值），见 `d/monster.data.ts` 的 mock */
export { mock as monsterStubData } from "./d/monster.data"
export { Faction } from "./game-const"
export { monsterData }

import buffData from "./d/buff.data"

export { buffData }

import effectData from "./d/effect.data"

export { effectData }

import { eventData } from "./d/event.data"

export { weaponVerifyData } from "./d/weapon-verify.data"
export { eventData }

import { forgeLevelData, forgeLevelQuestData } from "./d/forge.data"
import { defenceData, ironSurvivalData, ironSurvivalDungeonData, monsterLevelDropData } from "./d/ironsurvival.data"

export { defenceData, forgeLevelData, forgeLevelQuestData, ironSurvivalData, ironSurvivalDungeonData, monsterLevelDropData }

import achievementData from "./d/achievement.data"

export * from "./d"
export * from "./data-types"
export { achievementData }
