import { modEffectMap, weaponEffectMap } from "./d"

/** 特效条件勾选键：`t:m:<id>` / `t:w:<id>`，缺省视为勾选 */
export function getEffectToggleKey(kind: "m" | "w", id: number) {
    return `t:${kind}:${id}`
}

/** 读取勾选状态：键缺省视为勾选（不可控条件计入） */
function isToggleOn(effectConfig: Record<string, number> | undefined, key: string): boolean {
    return effectConfig?.[key] !== 0
}

/** 写入勾选状态：勾选时删除键（默认态），取消勾选写 0（原地修改） */
function setToggle(effectConfig: Record<string, number>, key: string, enabled: boolean): void {
    if (enabled) delete effectConfig[key]
    else effectConfig[key] = 0
}

/**
 * 读取特效条件勾选状态（不可控条件是否计入）。
 * @param effectConfig 构筑本地特效配置
 * @param kind 特效挂载类型（m = MOD / w = 武器）
 * @param id 挂载对象 id
 * @returns 是否计入
 */
export function isEffectToggleOn(effectConfig: Record<string, number> | undefined, kind: "m" | "w", id: number): boolean {
    return isToggleOn(effectConfig, getEffectToggleKey(kind, id))
}

/**
 * 写入特效条件勾选状态。
 * @param effectConfig 构筑本地特效配置（原地修改）
 * @param kind 特效挂载类型
 * @param id 挂载对象 id
 * @param enabled 是否计入
 */
export function setEffectToggle(effectConfig: Record<string, number>, kind: "m" | "w", id: number, enabled: boolean): void {
    setToggle(effectConfig, getEffectToggleKey(kind, id), enabled)
}

/** 装备词条特效条件勾选键：`t:g:<affixId>:<effectIndex>`，缺省视为勾选 */
export function getGearEffectToggleKey(affixId: number, effectIndex = 0) {
    return `t:g:${affixId}:${effectIndex}`
}

/**
 * 读取装备词条特效条件勾选状态（暗金词条不可控条件是否计入）。
 * @param effectConfig 构筑本地特效配置
 * @param affixId 词条 id
 * @param effectIndex 词条内 BUFF 下标（同一词条多效果时区分）
 * @returns 是否计入
 */
export function isGearEffectToggleOn(effectConfig: Record<string, number> | undefined, affixId: number, effectIndex = 0): boolean {
    return isToggleOn(effectConfig, getGearEffectToggleKey(affixId, effectIndex))
}

/**
 * 写入装备词条特效条件勾选状态。
 * @param effectConfig 构筑本地特效配置（原地修改）
 * @param affixId 词条 id
 * @param effectIndex 词条内 BUFF 下标
 * @param enabled 是否计入
 */
export function setGearEffectToggle(effectConfig: Record<string, number>, affixId: number, effectIndex = 0, enabled: boolean): void {
    setToggle(effectConfig, getGearEffectToggleKey(affixId, effectIndex), enabled)
}

/**
 * 从构筑本地配置读取 MOD 特殊效果等级。
 * 优先使用 effectConfig，缺省时返回效果最大值（榜单等场景默认全部最大）。
 * @param effectConfig 构筑本地特效等级配置
 * @param modId MOD ID
 * @returns 特效等级；效果不存在时按 1 处理（与"全部最大"一致）
 */
export function getModBuffLvFromSetting(effectConfig: Record<string, number> | undefined, modId: number) {
    if (effectConfig?.[`m:${modId}`] !== undefined) return effectConfig[`m:${modId}`]
    // MOD 特效按 id 精确匹配（金色/紫色分别配置）
    const buff = modEffectMap.get(modId)
    return buff?.mx || 1
}

/**
 * 从构筑本地配置读取武器特殊效果等级。
 * 优先使用 effectConfig，缺省时返回效果最大值；限定元素不匹配时返回 0。
 * @param effectConfig 构筑本地特效等级配置
 * @param weaponId 武器 ID
 * @param elm 当前角色属性
 * @returns 特效等级；效果不存在时按 1 处理（与"全部最大"一致）
 */
export function getWBuffLvFromSetting(effectConfig: Record<string, number> | undefined, weaponId: number, elm = "any") {
    // 武器特效按 id 精确匹配
    const buff = weaponEffectMap.get(weaponId)
    const scope = buff?.条件?.属性
    if (scope !== undefined && scope !== "all" && scope !== elm && elm !== "any") return 0
    if (effectConfig?.[`w:${weaponId}`] !== undefined) return effectConfig[`w:${weaponId}`]
    return buff?.mx || 1
}
