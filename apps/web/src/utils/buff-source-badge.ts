import { type BuffSource, type CharBuild, charMap, modMap, weaponMap } from "@/data"

/** 构筑位 → 角色名（协战面板无法从自身配置解析其他位时由页面传入） */
export type BuffSourceSideNames = Partial<Record<"main" | "assist1" | "assist2", string>>

/**
 * 构筑位对应的角色名：优先用页面传入的映射，其次从主控配置的 team1 / team2 解析。
 * @param build 当前构筑
 * @param side 来源构筑位
 * @param sideNames 页面传入的构筑位角色名
 * @returns 角色展示名；无法解析时为 undefined
 */
function sideCharName(build: CharBuild, side: BuffSource["ownerSide"], sideNames?: BuffSourceSideNames): string | undefined {
    if (!side) return undefined
    const passed = sideNames?.[side]
    if (passed) return passed
    const settings = build.settings
    if (!settings) return undefined
    const value = side === "assist1" ? settings.team1 : side === "assist2" ? settings.team2 : undefined
    if (typeof value !== "number" || value <= 0) return undefined
    return charMap.get(Math.round(value))?.名称
}

/**
 * 非本构筑位来源的 badge 文案：优先显示来源角色名，解析不到角色时回退武器 / 魔之楔名。
 * 本构筑位自身提供的 BUFF 不展示（主控面板里即只标注协战来源）。
 * @param build 当前构筑（提供来源侧与角色 id）
 * @param buff BUFF 实例（可只带 id / source）
 * @param translate 游戏原文翻译函数（`gt`）
 * @param sideNames 页面传入的构筑位角色名（协战面板跨位解析用）
 * @returns badge 展示文案；属于本构筑位或无法解析时为 undefined
 */
export function resolveBuffSourceBadge(
    build: CharBuild,
    buff: { id?: number; source?: BuffSource },
    translate: (text: string) => string,
    sideNames?: BuffSourceSideNames
): string | undefined {
    const source = buff.source
    if (source?.ownerSide) {
        if (source.ownerSide === build.teamRole) return undefined
        const charName = sideCharName(build, source.ownerSide, sideNames)
        if (charName) return translate(charName)
        const itemName =
            source.kind === "weapon" ? weaponMap.get(source.id)?.名称 : source.kind === "mod" ? modMap.get(source.id)?.名称 : undefined
        return itemName ? translate(itemName) : undefined
    }
    if (source) return undefined
    const id = buff.id
    if (id === undefined) return undefined
    if (charMap.has(id)) {
        if (id === build.char.id) return undefined
        const charName = charMap.get(id)?.名称
        return charName ? translate(charName) : undefined
    }
    const weaponName = weaponMap.get(id)?.名称
    return weaponName ? translate(weaponName) : undefined
}
