import {
    getModVariantAura,
    getModVariantSlots,
    MOD_SLOT_TYPES,
    type AssistCharSettings,
    type CharSettings,
    type ModSlot,
    type ModVariant,
} from "./charSettings"
import buffData from "./d/buff.data"
import { charMap, weaponMap } from "./d"
import type { Buff } from "./data-types"
import type { TranscendSlotGroup } from "./transcendSettings"

/** 装备来源上下文需要的配置投影（`CharSettings` / `CharBuildSettingsInput` 均可传入） */
export interface CarriedBuffSettings {
    meleeWeapon?: number | "-"
    rangedWeapon?: number | "-"
    meleeWeaponRefine?: number
    rangedWeaponRefine?: number
    team1?: string | number
    team2?: string | number
    team1Weapon?: number | "-"
    team2Weapon?: number | "-"
    extraMastery?: string
    assist1?: Partial<AssistCharSettings> | null
    assist2?: Partial<AssistCharSettings> | null
    charMods?: ModSlot[]
    meleeMods?: ModSlot[]
    rangedMods?: ModSlot[]
    skillWeaponMods?: ModSlot[]
    modVariantIndex?: number
    modVariants?: ModVariant[]
    auraMod?: number
}

/** 装备来源的武器：id + 精炼等级 */
export interface CarriedBuffWeapon {
    id: number
    refine: number
}

/**
 * 构筑位的装备来源上下文：角色 / 武器 / 已装备魔之楔。
 * 只用于按携带者派生装备提供的 BUFF，不参与升华装备解析。
 */
export interface CarriedBuffSide {
    side: TranscendSlotGroup
    charId?: number
    charElement?: string
    /** 该侧角色是否已配置；目标函数「启用」开关只影响合计，不影响装备来源 */
    active: boolean
    weapons: CarriedBuffWeapon[]
    mods: number[]
    /** 该侧已精通的武器类别（含额外精通） */
    mastery: string[]
}

/** 由 `[武器 id, 精炼]` 读取构筑位武器（同一 id 取最高精炼） */
function readSideWeapons(entries: readonly (readonly [unknown, unknown])[]): CarriedBuffWeapon[] {
    const weapons = new Map<number, CarriedBuffWeapon>()
    for (const [raw, rawRefine] of entries) {
        if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) continue
        const id = Math.round(raw)
        const refine = typeof rawRefine === "number" && Number.isFinite(rawRefine) ? Math.round(rawRefine) : 5
        const previous = weapons.get(id)
        if (!previous || refine > previous.refine) weapons.set(id, { id, refine })
    }
    return [...weapons.values()]
}

/** 读取某构筑位当前激活变体的全部 MOD id（含中枢） */
function readSideMods(settings: Partial<CarriedBuffSettings> | null | undefined): number[] {
    if (!settings) return []
    const source = settings as unknown as CharSettings
    const variantIndex = typeof source.modVariantIndex === "number" ? source.modVariantIndex : 0
    const mods = new Set<number>()
    for (const type of MOD_SLOT_TYPES) {
        for (const slot of getModVariantSlots(source, type, variantIndex)) {
            if (Array.isArray(slot) && typeof slot[0] === "number" && slot[0] > 0) mods.add(Math.round(slot[0]))
        }
    }
    const aura = getModVariantAura(source, variantIndex)
    if (Number.isFinite(aura) && aura > 0) mods.add(Math.round(aura))
    return [...mods]
}

/** 角色 id 归一化：与构筑工厂同口径（6 位 id 右移两位） */
function normalizeCharId(value: unknown): number | undefined {
    if (typeof value !== "number" || !Number.isFinite(value)) return undefined
    const id = Math.round(value)
    if (id <= 0) return undefined
    return id > 9999 ? Math.trunc(id / 100) : id
}

/** 由角色 id 查元素 */
function elementOf(charId: number | undefined): string | undefined {
    return charId === undefined ? undefined : charMap.get(charId)?.属性
}

/** 该侧精通的武器类别（自带 + 额外精通） */
function masteryOf(charId: number | undefined, extraMastery: unknown): string[] {
    const categories = charId === undefined ? [] : [...(charMap.get(charId)?.精通 ?? [])]
    if (typeof extraMastery === "string" && extraMastery) categories.push(extraMastery)
    return categories
}

/**
 * 构造三侧装备来源上下文：主控取双武器 + 四槽 MOD，协战取单武器 + 本位 MOD。
 * `assistN.enabled` 不参与：它只决定该协战是否计入目标函数合计，停用的协战照样提供装备 BUFF。
 * @param settings 完整角色配置（可缺失 / 脏数据）
 * @param mainCharId 主控角色 id
 * @returns 三侧上下文（顺序恒为 main → assist1 → assist2）
 */
export function buildCarriedBuffSides(
    settings: Partial<CarriedBuffSettings> | null | undefined,
    mainCharId?: number
): CarriedBuffSide[] {
    const mainId = normalizeCharId(mainCharId)
    const assist1 = settings?.assist1
    const assist2 = settings?.assist2
    const assist1Id = normalizeCharId(settings?.team1)
    const assist2Id = normalizeCharId(settings?.team2)
    return [
        {
            side: "main",
            charId: mainId,
            charElement: elementOf(mainId),
            active: mainId !== undefined,
            weapons: readSideWeapons([
                [settings?.meleeWeapon, settings?.meleeWeaponRefine],
                [settings?.rangedWeapon, settings?.rangedWeaponRefine],
            ]),
            mods: readSideMods(settings),
            mastery: masteryOf(mainId, settings?.extraMastery),
        },
        {
            side: "assist1",
            charId: assist1Id,
            charElement: elementOf(assist1Id),
            active: assist1Id !== undefined,
            weapons: readSideWeapons([[settings?.team1Weapon, assist1?.weaponRefine]]),
            mods: readSideMods(assist1),
            mastery: masteryOf(assist1Id, assist1?.extraMastery),
        },
        {
            side: "assist2",
            charId: assist2Id,
            charElement: elementOf(assist2Id),
            active: assist2Id !== undefined,
            weapons: readSideWeapons([[settings?.team2Weapon, assist2?.weaponRefine]]),
            mods: readSideMods(assist2),
            mastery: masteryOf(assist2Id, assist2?.extraMastery),
        },
    ]
}

/** 装备自动提供的 BUFF（静态表顺序） */
const carriedBuffData: Buff[] = buffData.filter(
    buff => buff.条件?.武器 !== undefined || (buff.条件?.魔之楔?.length ?? 0) > 0
)

/** 属性范围是否覆盖目标角色（`all` / 缺省 / 元素未知时放行） */
function isElementAllowed(scope: string | undefined, element: string | undefined): boolean {
    return scope === undefined || scope === "all" || !element || scope === element
}

/** 该装备是否由来源侧提供，并返回命中的装备 id */
function findProvidedSource(condition: NonNullable<Buff["条件"]>, source: CarriedBuffSide): number | undefined {
    if (!isElementAllowed(condition.来源属性, source.charElement)) return undefined
    if (condition.武器 !== undefined) {
        const weapon = source.weapons.find(item => item.id === condition.武器)
        if (!weapon) return undefined
        const category = weaponMap.get(weapon.id)?.类型[1]
        if (category && !source.mastery.includes("全部类型") && !source.mastery.includes(category)) return undefined
        return condition.精炼 === undefined || weapon.refine >= condition.精炼 ? weapon.id : undefined
    }
    if (condition.魔之楔?.length) {
        return condition.魔之楔.find(id => source.mods.includes(id))
    }
    return undefined
}

/** 派生的装备来源 BUFF */
export interface CarriedBuff {
    /** 稳定去重 key：来源侧 + BUFF 名 */
    key: string
    buff: Buff
    level: number
    ownerSide: TranscendSlotGroup
    /** 提供该 BUFF 的装备类型与 id */
    sourceKind: "mod" | "weapon"
    sourceId: number
}

/** 构筑位稳定顺序：`single` 叠加按它取最早来源 */
const SIDE_ORDER: readonly TranscendSlotGroup[] = ["main", "assist1", "assist2"]

/** 持有者命名空间：只有装备来源派生路径知道持有者，`attr` 表达式里的它由派生期替换成角色名 */
const OWNER_NAMESPACE = "持有者"

/**
 * 把 `持有者::` 命名空间替换成装备持有者的角色名（持有者 = 装备该 MOD / 武器的角色）。
 * @param buff 原始 BUFF 定义
 * @param ownerName 装备持有者的角色名
 * @returns 替换后的副本；无 `持有者::` 引用时原样返回
 */
function bindOwnerNamespace(buff: Buff, ownerName: string | undefined): Buff {
    const attr = buff.attr
    if (!attr || !ownerName) return buff
    const token = `${OWNER_NAMESPACE}::`
    let changed = false
    const next = { ...attr }
    for (const [key, value] of Object.entries(next)) {
        if (typeof value !== "string" || !value.includes(token)) continue
        next[key] = value.replaceAll(token, `${ownerName}::`)
        changed = true
    }
    return changed ? { ...buff, attr: next } : buff
}

/**
 * 收集装备来源 BUFF：遍历三侧装备（武器 / 魔之楔），按 `条件.队友` 决定作用范围。
 * 装备者自身的份额由 MOD `加成` / `生效` 与武器特效承担，团队条目通常标记为 `other`。
 * @param sides 三侧装备来源上下文
 * @param targetSide 受益构筑位
 * @param targetCharElement 受益角色元素
 * @returns 按来源侧顺序排列的派生 BUFF
 */
export function collectCarriedBuffs(
    sides: readonly CarriedBuffSide[] | undefined,
    targetSide: TranscendSlotGroup,
    targetCharElement?: string
): CarriedBuff[] {
    if (!sides?.length) return []
    const ordered = [...sides].sort((left, right) => SIDE_ORDER.indexOf(left.side) - SIDE_ORDER.indexOf(right.side))
    const result: CarriedBuff[] = []
    const seen = new Set<string>()
    const singleSeen = new Set<string>()
    for (const source of ordered) {
        if (!source.active) continue
        // 持有者只认来源侧角色（不是受益方）
        const ownerName = source.charId === undefined ? undefined : charMap.get(source.charId)?.名称
        const isLocal = source.side === targetSide
        for (const buff of carriedBuffData) {
            const condition = buff.条件
            if (!condition) continue
            const scope = condition.队友 ?? "self"
            if (isLocal ? scope === "other" : scope === "self") continue
            if (!isElementAllowed(condition.属性, targetCharElement)) continue
            const sourceId = findProvidedSource(condition, source)
            if (sourceId === undefined) continue
            const sourceKind = condition.武器 !== undefined ? "weapon" : "mod"
            const key = `carry:${source.side}:${sourceKind}:${sourceId}:${buff.名称}`
            if (seen.has(key)) continue
            if (condition.叠加 === "single") {
                if (singleSeen.has(buff.名称)) continue
                singleSeen.add(buff.名称)
            }
            seen.add(key)
            result.push({
                key,
                buff: bindOwnerNamespace(buff, ownerName),
                level: Math.max(1, Math.round(buff.mx || 1)),
                ownerSide: source.side,
                sourceKind,
                sourceId,
            })
        }
    }
    return result
}
