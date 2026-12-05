import { useLocalStorage } from "@vueuse/core"
import type { Ref } from "vue"
import type { CharSettings, ModSlot, ModSlotType } from "@/composables/useCharSettings"
import {
    addModVariant,
    CHAR_SKILL_LEVEL_BASE_MAX,
    CHAR_SKILL_LEVEL_MIN,
    createDefaultCharSettings,
    getModVariantAura,
    getModVariantCount,
    getModVariantIndex,
    getModVariantLetter,
    getModVariantSlots,
    isEmptyInlineActions,
    MOD_SLOT_COUNTS,
    normalizeCharSettings,
    normalizeCharSkillLevels,
    removeLastModVariant,
    serializeCharSettings,
    setModVariantAura,
} from "@/composables/useCharSettings"
import type { ModTypeKey } from "@/data"
import {
    buffData,
    charData,
    dedupeBuffs,
    getBuffLvFromSnapshot,
    getWBuffLvFromSnapshot,
    LeveledBuffHelper,
    LeveledCharHelper,
    LeveledMod,
    LeveledModHelper,
    LeveledMonsterHelper,
    LeveledPetHelper,
    LeveledWeaponHelper,
    modData,
    weaponData,
} from "@/data"
import { createBuffSelectContext, isBuffSelectable } from "@/data/buffFilter"
import { CharBuild } from "@/data/CharBuild"
import { createAssistBuildFromSettings, createCharBuildFromSettings } from "@/data/CharBuildHelper"
import type { AssistCharSettings } from "@/data/charSettings"
import { charMap, modEffectMap, modMap, monsterData, monsterMap, petMap, weaponEffectMap, weaponMap, weaponNameMap } from "@/data/d"
import { affixes as transcendAffixes, uniqueEquips as transcendUniqueEquips } from "@/data/d/dnaseasonequip.data"
import petData, { petEntrys } from "@/data/d/pet.data"
import type { Buff } from "@/data/data-types"
import { getModBuffLvFromSetting, getWBuffLvFromSetting } from "@/data/effectLv"
import { isPetRelatedBuffName, normalizeTraitSlots, TRAIT_MAX_LEVEL, TRAIT_SLOT_COUNT, type TraitSlot } from "@/data/petTrait"
import { renderBuildStateDigest } from "@/shared/buildStateDigest"
import type { useInvStore } from "@/store/inv"
import type {
    ApiResult,
    AssistState,
    BuffEntry,
    BuffView,
    BuildApi,
    BuildSide,
    BuildState,
    CharBuildView,
    CharEntry,
    EffectEntry,
    EffectLevelView,
    ModEntry,
    ModSlotView,
    ModType,
    PetEntry,
    TraitEntry,
    TraitView,
    TranscendEquippedGear,
    TranscendGearGroup,
    WeaponEntry,
} from "@/utils/build-api.contract"
import { clickBuildTarget, pressBuildKey, readBuildPage, selectBuildOption, typeBuildText } from "@/utils/build-ui-driver"
import { toId } from "@/utils/char-assist"
import { cleanGameMarkup } from "@/utils/transcendence-display"

export interface BuildApiHost {
    charSettings: Ref<CharSettings>
    selectedChar: Ref<string>
    charBuild: Ref<CharBuild>
    inv: ReturnType<typeof useInvStore>
    setChar: (name: string) => void
}

let current: BuildApi | null = null
let deadline = 0

export function setBuildApi(api: BuildApi | null): void {
    current = api
}

export function getBuildApi(): BuildApi | null {
    return current
}

/**
 * 各 api 实例的同步快照函数：供系统提示词的「当前构筑快照」注入。
 *
 * 沙箱契约（`build-api.contract.d.ts`）面向 worker 线程，不收录它——它只在主线程消费，
 * 由装配层在每轮问答开头渲染成提示词前缀，避免模型为「当前挂的是什么」先跑一轮探索。
 */
const stateDigestProviders = new WeakMap<BuildApi, () => string>()

/**
 * 取当前构筑的提示词快照文本（本轮问答开始时的状态）。
 * @returns 快照文本；宿主未注册或渲染失败时为空串
 */
export function getBuildStateDigest(): string {
    if (!current) {
        return ""
    }
    try {
        return stateDigestProviders.get(current)?.() ?? ""
    } catch (error) {
        console.warn("渲染构筑快照失败:", error)
        return ""
    }
}

export function setBuildDeadline(at: number): void {
    deadline = at
}

const charById = new Map(charData.map(item => [item.id, item]))
const charByName = new Map(charData.map(item => [item.名称, item]))
const modByName = new Map(modData.map(item => [item.名称, item]))
const weaponByName = new Map(weaponData.map(item => [item.名称, item]))
const petByName = new Map(petData.map(item => [item.名称, item]))
const buffByName = new Map(buffData.map(item => [item.名称, item]))
const monsterByName = new Map(monsterData.map(item => [item.n, item]))
const traitByBid = new Map<number, string>()
const traitBidsByName = new Map<string, number>()

for (const entry of petEntrys) {
    if (!traitByBid.has(entry.bid)) {
        traitByBid.set(entry.bid, entry.name)
    }
    traitBidsByName.set(entry.name, entry.bid)
}

const MOD_TYPES: ModType[] = ["角色", "近战", "远程", "同律"]

/** 契约里的槽位类型 → CharBuild / 库存侧的键名（两者命名不同，别混用） */
const MOD_TYPE_KEY: Record<ModType, ModTypeKey> = {
    角色: "charMods",
    近战: "meleeMods",
    远程: "rangedMods",
    同律: "skillMods",
}
const RESONANCE_STEPS = [0, 0.5, 1, 1.5, 2, 2.5, 3]
const SIDE_LABELS: Record<BuildSide, string> = { main: "主控", assist1: "1 号协战", assist2: "2 号协战" }

/** 主控 / 协战共有的、可被同一套写入方法编辑的配置形状 */
type SideSettings = CharSettings | AssistCharSettings

function isAssistSide(side: BuildSide): side is "assist1" | "assist2" {
    return side === "assist1" || side === "assist2"
}

/** 协战位在 CharSettings 上的四个关联键 */
function teamKeysOf(side: "assist1" | "assist2") {
    return side === "assist1"
        ? ({ char: "team1", weapon: "team1Weapon", build: "team1Build", variant: "team1BuildVariant" } as const)
        : ({ char: "team2", weapon: "team2Weapon", build: "team2Build", variant: "team2BuildVariant" } as const)
}

function fail(error: string): ApiResult {
    return { ok: false, error, message: error }
}

function ok(message: string, damage?: number): ApiResult {
    return { ok: true, message, ...(damage === undefined ? {} : { damage }) }
}

function clamp(value: number, min: number, max: number): number {
    return Math.max(min, Math.min(max, value))
}

function modEffectText(item: (typeof modData)[number]): string[] {
    const raw = (item as { 效果?: unknown }).效果
    if (typeof raw === "string") {
        return [raw]
    }
    if (Array.isArray(raw)) {
        return raw.map(entry => (typeof entry === "string" ? entry : String(entry))).slice(0, 6)
    }
    return []
}

/** 取参数化文本的模板（首项）：特效展示文案走武器 `熔炼` / MOD `效果`，此处只取模板原文供检索/展示 */
function paramTemplate(raw: unknown): string {
    if (typeof raw === "string") return raw
    if (Array.isArray(raw) && typeof raw[0] === "string") return raw[0]
    return ""
}

/** 特效表条目 → 给模型看的纯数据（关键词匹配要用到的字段都在这里） */
function toEffectEntry(source: "mod" | "weapon", id: number, item: Buff, owner: string, 描述 = ""): EffectEntry {
    return {
        source,
        id,
        owner,
        名称: item.名称,
        // 已有手写描述优先采用，只在缺失时回退到武器 `熔炼` / MOD `效果` 模板
        描述: item.描述 || 描述,
        maxLevel: item.mx || 1,
        ...(item.条件?.属性 ? { 属性: item.条件.属性 } : {}),
    }
}

function readDamage(build: CharBuild | null | undefined): number {
    try {
        const value = build?.calculate?.()
        return Number.isFinite(value) ? (value as number) : 0
    } catch {
        return 0
    }
}

function readAttributes(build: CharBuild | null | undefined): Record<string, number> {
    const raw = build?.calculateWeaponAttributes?.() ?? {}
    const out: Record<string, number> = {}

    for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
        if (typeof value === "number") {
            out[key] = value
        }
    }

    return out
}

function wrapBuild(build: CharBuild): CharBuildView {
    return {
        damage: async () => readDamage(build),
        attributes: async () => readAttributes(build),
        async bonus(attr, prefix = "角色", includeMods = true) {
            return build.getTotalBonus(attr, prefix, { includeMods })
        },
        async fullness() {
            return build.getFullnessWeaponSources().map(item => ({
                weapon: (item.weapon as { 名称?: string }).名称 ?? "",
                triggerRate: item.triggerRate,
                conversionRate: item.conversionRate,
                value: item.value,
            }))
        },
        async cost(type?: ModType) {
            if (type) {
                return { used: build.getModCost(type), cap: build.getModCap(type) }
            }
            const out = {} as Record<ModType, { used: number; cap: number }>
            for (const key of MOD_TYPES) {
                out[key] = { used: build.getModCost(key), cap: build.getModCap(key) }
            }
            return out
        },
        async mods(type) {
            return build.getMods(type).map(item => ({
                name: item?.名称 ?? "",
                level: item?.等级 ?? 0,
                tolerance: item?.耐受 ?? 0,
            }))
        },
        weapons: async () => ({ 近战: build.meleeWeapon.名称, 远程: build.rangedWeapon.名称 }),
        skills: async () => build.allSkills.map(item => item.名称),
        async variable(name) {
            const hit = build.customVariables.find(item => item[0] === name)
            if (!hit) {
                throw new Error(`当前构筑没有自定义变量「${name}」`)
            }
            return build.evaluateCustomVariableDefinition(hit[0], hit[1])
        },
        async eval(expression) {
            return build.evaluateAST(expression)
        },
        raw: build,
    } as CharBuildView
}

/**
 * 把等级化实例之类的活对象转成能跨线程传输的纯数据（结构化克隆不认类实例上的方法）。
 * @param value 原始值
 * @returns 纯数据
 */
export function toPlain(value: unknown): Record<string, unknown> {
    try {
        return JSON.parse(JSON.stringify(value ?? null)) as Record<string, unknown>
    } catch {
        return { 名称: String(value) }
    }
}

function parseSettings(json: string | Record<string, unknown>): CharSettings | null {
    try {
        const raw = typeof json === "string" ? JSON.parse(json) : json
        if (!raw || typeof raw !== "object") {
            return null
        }
        return normalizeCharSettings(raw as Partial<CharSettings>)
    } catch {
        return null
    }
}

export function createBuildApi(host: BuildApiHost): BuildApi {
    const logs: string[] = []
    const buildCache = new Map<string, CharBuild>()

    function cachedBuild(charId: number, settings: CharSettings): CharBuild {
        const key = `${charId}|${serializeCharSettings(settings)}`
        const hit = buildCache.get(key)
        if (hit) {
            return hit
        }
        const made = createCharBuildFromSettings(charId, settings, host.inv)
        buildCache.set(key, made)
        if (buildCache.size > 64) {
            const oldest = buildCache.keys().next().value
            if (oldest !== undefined) {
                buildCache.delete(oldest)
            }
        }
        return made
    }

    function record(text: string): void {
        logs.push(text)
        if (logs.length > 200) {
            logs.shift()
        }
    }

    function checkDeadline(): void {
        if (deadline && Date.now() > deadline) {
            throw new Error("执行超时：请把长任务拆成几段，或缩小循环次数")
        }
    }

    function damage(): number {
        return readDamage(host.charBuild.value)
    }

    /** 当前主控角色 id（构筑实例还没生成时按所选角色名兜底） */
    function currentCharId(): number {
        return host.charBuild.value?.char?.id ?? charByName.get(host.selectedChar.value)?.id ?? 0
    }

    /** 当前主控角色属性（元素），武器特效的限定判定要用 */
    function currentCharElm(): string {
        return host.charBuild.value?.char?.属性 ?? charById.get(currentCharId())?.属性 ?? ""
    }

    /** 协战位角色 id；未配置为 0 */
    function assistCharId(side: "assist1" | "assist2"): number {
        return toId(host.charSettings.value[teamKeysOf(side).char])
    }

    /** 协战位单武器 id；未配置为 0 */
    function assistWeaponId(side: "assist1" | "assist2"): number {
        return toId(host.charSettings.value[teamKeysOf(side).weapon])
    }

    /** 指定构筑位的可写配置对象 */
    function sideSettings(side: BuildSide): SideSettings {
        return isAssistSide(side) ? host.charSettings.value[side] : host.charSettings.value
    }

    /** 指定构筑位的角色属性（元素）；协战未选角色时为空串 */
    function sideElm(side: BuildSide): string {
        if (!isAssistSide(side)) return currentCharElm()
        return charMap.get(assistCharId(side))?.属性 ?? ""
    }

    /**
     * 指定构筑位的校验用构筑实例。
     * 主控直接复用页面构筑；协战按 `assistN` 重建，MOD 编辑路径允许未装备武器。
     */
    function sideBuild(side: BuildSide, options: { allowMissingWeapon?: boolean } = {}): CharBuild | null {
        if (!isAssistSide(side)) {
            return host.charBuild.value
        }
        if (!assistCharId(side)) {
            return null
        }
        return (
            createAssistBuildFromSettings(host.charSettings.value, side, undefined, {
                mainCharId: currentCharId(),
                allowMissingWeapon: options.allowMissingWeapon === true,
            }) ?? null
        )
    }

    /** 指定构筑位的 BUFF 可选性上下文（与配装页 BUFF 面板同口径；协战按本位角色 / 武器过滤） */
    function buffSelectContext(side: BuildSide = "main") {
        const settings = host.charSettings.value
        if (isAssistSide(side)) {
            const other = side === "assist1" ? "assist2" : "assist1"
            return createBuffSelectContext({
                charElm: sideElm(side),
                mainIds: [assistCharId(side), assistWeaponId(side)].filter(id => id > 0),
                phantomIds: [
                    currentCharId(),
                    settings.meleeWeapon,
                    settings.rangedWeapon,
                    assistCharId(other),
                    assistWeaponId(other),
                ].filter(id => id > 0),
            })
        }
        return createBuffSelectContext({
            charElm: currentCharElm(),
            mainIds: [currentCharId(), settings.meleeWeapon, settings.rangedWeapon].filter(id => id > 0),
            phantomIds: [
                typeof settings.team1 === "number" ? charMap.get(settings.team1)?.id : undefined,
                typeof settings.team2 === "number" ? charMap.get(settings.team2)?.id : undefined,
                settings.team1Weapon,
                settings.team2Weapon,
            ].filter((id): id is number => typeof id === "number" && id > 0),
        })
    }

    /**
     * 某个构筑位里带特效的件与生效等级（口径与 createCharBuildFromSettings 一致：
     * useGlobal 走背包，否则走本位 effectConfig；中枢不参与）。
     * @param settings 主控 / 协战配置
     * @param elm 该构筑位的角色属性（武器特效限定用）
     * @param weaponIds 该构筑位的武器 id 列表（主控两把 / 协战一把 / 未装备为空）
     * @returns 生效等级条目
     */
    function effectLevelsFor(settings: SideSettings, elm: string, weaponIds: number[]): EffectLevelView[] {
        const useGlobal = settings.useGlobal
        const effectConfig = settings.effectConfig
        const out: EffectLevelView[] = []
        const seenMods = new Set<number>()
        for (const type of MOD_TYPES) {
            for (const slot of getModVariantSlots(settings, type)) {
                const id = slot?.[0]
                if (!id || seenMods.has(id) || !modEffectMap.has(id)) {
                    continue
                }
                seenMods.add(id)
                out.push({
                    source: "mod",
                    id,
                    name: modMap.get(id)?.名称 ?? `#${id}`,
                    level: useGlobal ? getBuffLvFromSnapshot(host.inv, id) : getModBuffLvFromSetting(effectConfig, id),
                    maxLevel: modEffectMap.get(id)?.mx || 1,
                })
            }
        }
        for (const weaponId of weaponIds) {
            const entry = weaponEffectMap.get(weaponId)
            if (!entry) {
                continue
            }
            out.push({
                source: "weapon",
                id: weaponId,
                name: weaponMap.get(weaponId)?.名称 ?? `#${weaponId}`,
                level: useGlobal ? getWBuffLvFromSnapshot(host.inv, weaponId, elm) : getWBuffLvFromSetting(effectConfig, weaponId, elm),
                maxLevel: entry.mx || 1,
            })
        }
        return out
    }

    function resolveMod(input: { name?: string; id?: number }): (typeof modData)[number] | null {
        if (typeof input.id === "number" && input.id > 0) {
            return modMap.get(input.id) ?? null
        }
        if (typeof input.name === "string" && input.name.trim()) {
            const mod = modByName.get(input.name.trim())
            if (mod) {
                return mod
            }
            const byId = Number(input.name)
            return Number.isFinite(byId) ? (modMap.get(byId) ?? null) : null
        }
        return null
    }

    function resolveWeapon(input: { name?: string; id?: number }): (typeof weaponData)[number] | null {
        if (typeof input.id === "number" && input.id > 0) {
            return weaponMap.get(input.id) ?? null
        }
        if (typeof input.name === "string" && input.name.trim()) {
            const weapon = weaponByName.get(input.name.trim())
            if (weapon) {
                return weapon
            }
            const byId = Number(input.name)
            return Number.isFinite(byId) ? (weaponMap.get(byId) ?? null) : null
        }
        return null
    }

    function resolveTraitBid(input: { name?: string; bid?: number }): number | null {
        if (typeof input.bid === "number" && input.bid > 0) {
            return traitByBid.has(input.bid) ? input.bid : null
        }
        if (typeof input.name === "string" && input.name.trim()) {
            return traitBidsByName.get(input.name.trim()) ?? null
        }
        return null
    }

    function currentTraits(): TraitSlot[] {
        return normalizeTraitSlots(host.charSettings.value.traits)
    }

    function writeTraits(list: ({ name?: string; bid?: number; level?: number } | null)[]): ApiResult {
        const slots: TraitSlot[] = Array.from({ length: TRAIT_SLOT_COUNT }, () => null)
        const used = new Set<number>()
        const names: string[] = []

        for (let index = 0; index < Math.min(TRAIT_SLOT_COUNT, list.length); index += 1) {
            const item = list[index]
            if (!item) {
                continue
            }
            const bid = resolveTraitBid(item)
            if (bid === null) {
                return fail(`找不到潜质「${item.name ?? item.bid}」，请用 build.data.traits({ keyword }) 查准确名称`)
            }
            if (used.has(bid)) {
                return fail(`潜质「${traitByBid.get(bid)}」重复占用多个槽位，同一潜质只能占一槽`)
            }
            used.add(bid)
            const level = clamp(Math.round(item.level ?? TRAIT_MAX_LEVEL), 1, TRAIT_MAX_LEVEL)
            slots[index] = [bid, level]
            names.push(`${traitByBid.get(bid)} r${level + 2}`)
        }

        host.charSettings.value.traits = slots
        record(`魔灵潜质设为 ${names.join("、") || "（全空）"}`)
        return ok(`魔灵潜质已更新：${names.join("、") || "（全空）"}`, damage())
    }

    /**
     * 校验单个 MOD 能否装入指定槽位：失败返回给模型的中文原因，成功返回 null。
     * 口径与选装弹窗 / 自动构筑共用 CharBuild 原生能力，杜绝「不该装的装上」。
     * @param build 目标构筑位的构筑实例（主控或协战）
     * @param raw 候选 MOD 原始数据
     * @param key CharBuild 槽位键
     * @param typeLabel 展示用槽位名
     * @param siblingRaws 同槽其余已装 MOD 原始数据（不含被替换的目标槽）
     * @returns 失败原因；可装返回 null
     */
    function checkModEquipable(
        build: CharBuild | null,
        raw: (typeof modData)[number],
        key: ModTypeKey,
        typeLabel: ModType,
        siblingRaws: ((typeof modData)[number] | null)[]
    ): string | null {
        if (!build) return "构筑尚未就绪，请先选定角色"
        if (raw.系列 === "羽蛇") return `「${raw.名称}」是中枢光环（羽蛇系列），不能装入普通槽位，请用 build.aura 设置`
        if (!build.isModSlotCompatible(raw, key)) {
            if (key === "skillMods" ? !raw.类型.startsWith("同律") : raw.类型 !== typeLabel) {
                return `「${raw.名称}」是${raw.类型}魔之楔，装不上${typeLabel}槽`
            }
            if (raw.属性 && raw.属性 !== build.char.属性) {
                return `「${raw.名称}」需要${raw.属性}属性角色，当前是${build.char.属性}属性${build.char.名称}`
            }
            return `「${raw.名称}」有装配限定（${String(raw.限定)}），当前构筑不满足`
        }
        // 同槽占用只看系列 / 名称 / 数量：实例化后走统一收集（等级不影响互斥判定）
        const siblings: ReturnType<typeof LeveledModHelper.fromId>[] = []
        for (const sibling of siblingRaws) {
            if (!sibling) continue
            try {
                siblings.push(LeveledModHelper.fromId(sibling.id))
            } catch {}
        }
        const occupancy = CharBuild.collectModOccupancy(siblings)
        const group = LeveledMod.exclusionGroupOf(raw.系列, raw.id)
        if (group.some(key => occupancy.series.has(key))) {
            const rival = siblings.find(
                installed =>
                    (CharBuild.exclusiveSeries.includes(installed.系列) ||
                        LeveledMod.normalizeExclusiveSeries(installed.系列, installed.id) !== installed.系列) &&
                    installed.excludeSeries.some(key => group.includes(key))
            )
            return rival ? `「${raw.名称}」与已装的「${rival.名称}」系列互斥，不能同槽` : `「${raw.名称}」与已装 MOD 系列互斥，不能同槽`
        }
        if (raw.系列 !== "契约者" && occupancy.names.has(raw.名称)) {
            return `「${raw.名称}」与已装的同名魔之楔冲突（非契约者同名只能装一张），请先卸下旧的`
        }
        const owned = host.inv?.getModCount?.(raw.id, raw.品质) ?? Number.POSITIVE_INFINITY
        if ((occupancy.counts.get(raw.id) ?? 0) >= owned) {
            return `「${raw.名称}」库存只有 ${owned} 张，同槽已装满，请先卸下旧的或换一张`
        }
        return null
    }

    /** 指定构筑位某个槽位类型在当前激活变体下的槽位视图 */
    function readModViews(settings: SideSettings): Record<ModType, ModSlotView[]> {
        const mods = {} as Record<ModType, ModSlotView[]>
        for (const type of MOD_TYPES) {
            const slots = getModVariantSlots(settings, type)
            mods[type] = Array.from({ length: MOD_SLOT_COUNTS[type] }, (_, position): ModSlotView => {
                const slot = slots[position]
                return {
                    index: position,
                    id: slot ? slot[0] : null,
                    name: slot ? (modMap.get(slot[0])?.名称 ?? `#${slot[0]}`) : null,
                    level: slot ? slot[1] : null,
                }
            })
        }
        return mods
    }

    /**
     * 校验协战位的 MOD 编辑上下文：角色 / 武器是否存在，以及武器类型与槽位是否匹配。
     * @param side 协战位
     * @param type 目标槽位类型
     * @returns 失败原因；可编辑返回 null
     */
    function checkAssistModContext(side: "assist1" | "assist2", type: ModType): string | null {
        const label = SIDE_LABELS[side]
        if (!assistCharId(side)) {
            return `${label}还没选角色，先用 build.team({ slot: ${side === "assist1" ? 1 : 2}, char: "..." })`
        }
        if (type === "角色") {
            return null
        }
        const weaponId = assistWeaponId(side)
        if (!weaponId) {
            return `${label}还没装备武器，先用 build.weapon({ slot: "melee" / "ranged", name: "...", side: "${side}" })`
        }
        const weaponType = weaponMap.get(weaponId)?.类型[0]
        if (type === "近战" && weaponType !== "近战") {
            return `${label}装备的是${weaponType}武器，不能装近战 MOD`
        }
        if (type === "远程" && weaponType !== "远程") {
            return `${label}装备的是${weaponType}武器，不能装远程 MOD`
        }
        return null
    }

    function writeMods(
        side: BuildSide,
        type: ModType,
        list: ({ name?: string; id?: number; level?: number } | null)[],
        variant?: string
    ): ApiResult {
        const target = sideSettings(side)
        const label = SIDE_LABELS[side]
        const index = variant ? getModVariantIndex(variant) : target.modVariantIndex
        if (index >= getModVariantCount(target)) {
            return fail(
                `${label}没有配置 ${getModVariantLetter(index)}，先 build.addVariant(${isAssistSide(side) ? `"${side}"` : ""}) 再写入`
            )
        }
        if (isAssistSide(side)) {
            const contextError = checkAssistModContext(side, type)
            if (contextError) {
                return fail(contextError)
            }
        }
        const slots = getModVariantSlots(target, type, index)
        const next: ([number, number] | null)[] = Array.from({ length: MOD_SLOT_COUNTS[type] }, (_, position) => {
            const item = list[position]
            if (!item) {
                return null
            }
            const mod = resolveMod(item)
            return mod ? ([mod.id, clamp(Math.round(item.level ?? 10), 0, 10)] as [number, number]) : null
        })
        const names: string[] = []
        const missing: string[] = []

        for (const item of list) {
            if (!item) {
                continue
            }
            const mod = resolveMod(item)
            if (mod) {
                names.push(mod.名称)
            } else {
                missing.push(String(item.name ?? item.id))
            }
        }

        if (missing.length) {
            return fail(`找不到魔之楔：${missing.join("、")}，请用 build.data.mods({ keyword }) 查准确名称`)
        }

        // 整批写入同样逐项过可装备校验：后项能看到前项的占用，同批内的互斥也在口径内
        const key = MOD_TYPE_KEY[type]
        const build = sideBuild(side, { allowMissingWeapon: isAssistSide(side) })
        if (!build) {
            return fail(`${label}的构筑尚未就绪（检查角色与武器）`)
        }
        const accepted: (typeof modData)[number][] = []
        for (const raw of next) {
            if (!raw) continue
            const resolved = modMap.get(raw[0])
            if (!resolved) continue
            const reason = checkModEquipable(build, resolved, key, type, accepted)
            if (reason) return fail(reason)
            accepted.push(resolved)
        }

        slots.splice(0, slots.length, ...(next as ModSlot[]))
        record(`${label} ${type}MOD${variant ? `（配置 ${getModVariantLetter(index)}）` : ""} 设为 ${names.join("、") || "（全空）"}`)
        return ok(`${label} ${type}MOD 已更新：${names.join("、") || "（全空）"}`, damage())
    }

    function state(): BuildState {
        const settings = host.charSettings.value
        const build = host.charBuild.value
        const charId = build?.char?.id ?? charByName.get(host.selectedChar.value)?.id ?? 0

        const pet = petMap.get(settings.petId)
        const aura = modMap.get(settings.auraMod)
        const traits = currentTraits()

        return {
            char: host.selectedChar.value,
            charId,
            charLevel: settings.charLevel,
            skillLevel: settings.charSkillLevel,
            hpPercent: settings.hpPercent,
            resonanceGain: settings.resonanceGain,
            isRouge: settings.isRouge,
            extraMastery: settings.extraMastery,
            imbalance: settings.imbalance,
            useGlobal: settings.useGlobal,
            timelineDPS: settings.timelineDPS,
            variant: getModVariantLetter(settings.modVariantIndex),
            variantCount: getModVariantCount(settings),
            aura: aura ? { id: aura.id, name: aura.名称 } : null,
            melee: {
                id: settings.meleeWeapon,
                name: weaponMap.get(settings.meleeWeapon)?.名称 ?? `#${settings.meleeWeapon}`,
                level: settings.meleeWeaponLevel,
                refine: settings.meleeWeaponRefine,
            },
            ranged: {
                id: settings.rangedWeapon,
                name: weaponMap.get(settings.rangedWeapon)?.名称 ?? `#${settings.rangedWeapon}`,
                level: settings.rangedWeaponLevel,
                refine: settings.rangedWeaponRefine,
            },
            mods: readModViews(settings),
            pet: pet
                ? {
                      id: settings.petId,
                      name: pet.名称,
                      level: settings.petLevel,
                      coverage: settings.petCoverage,
                      autoCoverage: settings.petAutoCoverage,
                  }
                : null,
            traits: Array.from({ length: TRAIT_SLOT_COUNT }, (_, index): TraitView => {
                const slot = traits[index]
                return {
                    index,
                    bid: slot ? slot[0] : null,
                    name: slot ? (traitByBid.get(slot[0]) ?? `#${slot[0]}`) : null,
                    level: slot ? slot[1] : null,
                }
            }),
            buffs: settings.buffs.map(([name, level, coverage]): BuffView => ({ name, level, coverage: coverage ?? 1 })),
            customBuff: settings.customBuff.map(([property, value]) => ({ property, value })),
            effects: effectLevelsFor(settings, currentCharElm(), [settings.meleeWeapon, settings.rangedWeapon]),
            team: {
                1: readTeam(1, settings),
                2: readTeam(2, settings),
            },
            enemy: {
                id: settings.enemyId,
                name: monsterMap.get(settings.enemyId)?.n ?? `#${settings.enemyId}`,
                level: settings.enemyLevel,
                resistance: settings.enemyResistance,
            },
            base: settings.baseName,
            target: settings.targetFunction,
            variables: settings.customVariables.map(([name, expression]) => ({ name, expression })),
            dot: { ...settings.dotSettings },
            damage: readDamage(build),
        }
    }

    function readTeam(slot: 1 | 2, settings: CharSettings): BuildState["team"][1] {
        const side = slot === 1 ? "assist1" : "assist2"
        const keys = teamKeysOf(side)
        const charId = toId(settings[keys.char])
        const weaponId = toId(settings[keys.weapon])

        return {
            slot,
            char: charId ? (charById.get(charId)?.名称 ?? `#${charId}`) : null,
            weapon: weaponId ? (weaponMap.get(weaponId)?.名称 ?? `#${weaponId}`) : null,
            build: settings[keys.build] === "-" ? null : settings[keys.build],
            variant: settings[keys.variant],
            assist: readAssistState(slot),
        }
    }

    /** 读取协战位的完整配置快照（角色 / 武器 / 变体 / MOD / BUFF / 特效 / 目标函数） */
    function readAssistState(slot: 1 | 2): AssistState {
        const side = slot === 1 ? "assist1" : "assist2"
        const keys = teamKeysOf(side)
        const settings = host.charSettings.value
        const assist = settings[side]
        const charId = toId(settings[keys.char])
        const weaponId = toId(settings[keys.weapon])
        const char = charId ? charById.get(charId) : undefined
        const weapon = weaponId ? weaponMap.get(weaponId) : undefined
        const auraId = getModVariantAura(assist)
        const aura = auraId ? modMap.get(auraId) : undefined

        return {
            slot,
            char: char?.名称 ?? null,
            charId,
            charLevel: assist.charLevel,
            skillLevel: [...assist.charSkillLevel] as [number, number, number],
            enabled: assist.enabled,
            weapon: weaponId
                ? { id: weaponId, name: weapon?.名称 ?? `#${weaponId}`, level: assist.weaponLevel, refine: assist.weaponRefine }
                : null,
            aura: aura ? { id: aura.id, name: aura.名称 } : null,
            variant: getModVariantLetter(assist.modVariantIndex),
            variantCount: getModVariantCount(assist),
            mods: readModViews(assist),
            buffs: assist.buffs.map(([name, level, coverage]): BuffView => ({ name, level, coverage: coverage ?? 1 })),
            customBuff: assist.customBuff.map(([property, value]) => ({ property, value })),
            effects: effectLevelsFor(assist, sideElm(side), weaponId ? [weaponId] : []),
            base: assist.baseName,
            target: assist.targetFunction,
            variables: assist.customVariables.map(([name, expression]) => ({ name, expression })),
            extraMastery: assist.extraMastery,
            useGlobal: assist.useGlobal,
        }
    }

    /** 页面保存的队友 BUFF 等级偏好（`teamBuffLvs`）；测试 / 无 localStorage 时为空 */
    function readTeamBuffLevels(): Record<string, number> {
        if (typeof localStorage === "undefined") return {}
        try {
            const parsed = JSON.parse(localStorage.getItem("teamBuffLvs") ?? "{}")
            return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, number>) : {}
        } catch {
            return {}
        }
    }

    /**
     * 换协战角色 / 武器后同步主控的队友来源 BUFF：移除旧来源，按上限加入新来源。
     * 与配装页 `applyTeamBuffChanges` 同口径，避免换人后留下不属于新队友的旧 BUFF。
     * @param changes 每项为 `[新 id, 旧 id]`，`"-"` 表示该侧未配置
     */
    function applyTeamBuffChanges(changes: [number | "-", number | "-"][]): void {
        const settings = host.charSettings.value
        const removals = changes.map(([, oldValue]) => oldValue).filter((value): value is number => typeof value === "number")
        const additions = changes.map(([newValue]) => newValue).filter((value): value is number => typeof value === "number")
        if (!removals.length && !additions.length) return
        const ctx = buffSelectContext("main")
        const levels = readTeamBuffLevels()
        const kept = settings.buffs.filter(([name]) => {
            const sourceId = buffByName.get(name)?.id
            return !removals.some(oldValue => (sourceId !== undefined ? sourceId === oldValue : name.includes(String(oldValue))))
        })
        for (const added of additions) {
            for (const buff of buffData) {
                if (buff.id !== added || isPetRelatedBuffName(buff.名称) || !isBuffSelectable(buff, ctx)) {
                    continue
                }
                const level = levels[buff.名称] || buff.mx || 1
                if (level > 0) {
                    kept.push([buff.名称, level])
                }
            }
        }
        settings.buffs = dedupeBuffs(kept)
    }

    const api: BuildApi = {
        state: async () => state(),
        damage: async () => damage(),
        async attributes() {
            return readAttributes(host.charBuild.value)
        },
        async log() {
            return [...logs]
        },

        async char(name) {
            checkDeadline()
            const char = charByName.get(name.trim())
            if (!char) {
                return fail(
                    `找不到角色「${name}」，可用角色示例：${charData
                        .slice(0, 8)
                        .map(item => item.名称)
                        .join("、")}`
                )
            }
            host.setChar(char.名称)
            record(`切换角色为 ${char.名称}`)
            return ok(`已切换角色为 ${char.名称}`)
        },

        async level(input) {
            checkDeadline()
            const side = input.side ?? "main"
            const settings = sideSettings(side)
            if (input.char !== undefined) {
                settings.charLevel = clamp(Math.round(input.char), 1, 80)
            }
            if (input.skill !== undefined || input.e !== undefined || input.q !== undefined || input.passive !== undefined) {
                const current = normalizeCharSkillLevels(settings.charSkillLevel)
                const next = normalizeCharSkillLevels(input.skill !== undefined ? input.skill : current)
                if (input.e !== undefined) next[0] = clamp(Math.round(input.e), CHAR_SKILL_LEVEL_MIN, CHAR_SKILL_LEVEL_BASE_MAX)
                if (input.q !== undefined) next[1] = clamp(Math.round(input.q), CHAR_SKILL_LEVEL_MIN, CHAR_SKILL_LEVEL_BASE_MAX)
                if (input.passive !== undefined) next[2] = clamp(Math.round(input.passive), CHAR_SKILL_LEVEL_MIN, CHAR_SKILL_LEVEL_BASE_MAX)
                settings.charSkillLevel = next
            }
            const label = SIDE_LABELS[side]
            record(`${label}等级设为 角色${settings.charLevel} 技能${settings.charSkillLevel}`)
            return ok(`${label}等级 ${settings.charLevel}，技能等级 ${settings.charSkillLevel}`, damage())
        },

        async settings(input) {
            checkDeadline()
            const side = input.side ?? "main"
            const label = SIDE_LABELS[side]

            if (isAssistSide(side)) {
                const globalOnly = [
                    input.hpPercent !== undefined ? "血量" : "",
                    input.resonanceGain !== undefined ? "和鸣增益" : "",
                    input.isRouge !== undefined ? "Rouge" : "",
                    input.imbalance !== undefined ? "失衡" : "",
                    input.timelineDPS !== undefined ? "时间轴 DPS" : "",
                ].filter(Boolean)
                if (globalOnly.length) {
                    return fail(`协战位不单独设置${globalOnly.join("、")}（继承主控），只能改 extraMastery / useGlobal / enabled`)
                }
                const assist = host.charSettings.value[side]
                const touched: string[] = []
                if (input.extraMastery !== undefined) {
                    assist.extraMastery = input.extraMastery
                    touched.push(`额外精通${input.extraMastery || "无"}`)
                }
                if (input.useGlobal !== undefined) {
                    assist.useGlobal = input.useGlobal === true
                    touched.push(`全局背包特效${assist.useGlobal ? "开" : "关"}`)
                }
                if (input.enabled !== undefined) {
                    assist.enabled = input.enabled === true
                    touched.push(`参与合计${assist.enabled ? "开" : "关"}`)
                }
                if (!touched.length) {
                    return fail("没有给出要修改的字段")
                }
                record(`${label}设置：${touched.join("、")}`)
                return ok(`${label}已更新 ${touched.join("、")}`, damage())
            }

            if (input.enabled !== undefined) {
                return fail("enabled 只用于协战位；主控目标参与开关请用 raw() 改 mainTargetEnabled")
            }

            const settings = host.charSettings.value
            const touched: string[] = []

            if (input.hpPercent !== undefined) {
                settings.hpPercent = clamp(input.hpPercent, 0, 1)
                touched.push(`血量${Math.round(settings.hpPercent * 100)}%`)
            }
            if (input.resonanceGain !== undefined) {
                const nearest = RESONANCE_STEPS.reduce((best, step) =>
                    Math.abs(step - input.resonanceGain!) < Math.abs(best - input.resonanceGain!) ? step : best
                )
                settings.resonanceGain = nearest
                touched.push(`和鸣增益${nearest}`)
            }
            if (input.isRouge !== undefined) {
                settings.isRouge = input.isRouge === true
                touched.push(`Rouge${settings.isRouge ? "开" : "关"}`)
            }
            if (input.extraMastery !== undefined) {
                settings.extraMastery = input.extraMastery
                touched.push(`额外精通${input.extraMastery || "无"}`)
            }
            if (input.imbalance !== undefined) {
                settings.imbalance = input.imbalance === true
                touched.push(`失衡${settings.imbalance ? "开" : "关"}`)
            }
            if (input.useGlobal !== undefined) {
                settings.useGlobal = input.useGlobal === true
                touched.push(`全局背包特效${settings.useGlobal ? "开" : "关"}`)
            }
            if (input.timelineDPS !== undefined) {
                settings.timelineDPS = input.timelineDPS === true
                touched.push(`时间轴DPS${settings.timelineDPS ? "开" : "关"}`)
            }

            if (!touched.length) {
                return fail("没有给出要修改的字段")
            }

            record(`基本设置：${touched.join("、")}`)
            return ok(`已更新 ${touched.join("、")}`, damage())
        },

        async weapon(input) {
            checkDeadline()
            const weapon = resolveWeapon(input)
            if (!weapon) {
                return fail(`找不到武器「${input.name ?? input.id}」，请用 build.data.weapons({ keyword }) 查准确名称`)
            }
            const side = input.side ?? "main"

            if (isAssistSide(side)) {
                const label = SIDE_LABELS[side]
                if (!assistCharId(side)) {
                    return fail(`${label}还没选角色，先用 build.team({ slot: ${side === "assist1" ? 1 : 2}, char: "..." })`)
                }
                const actualSlot = weapon.类型[0] === "近战" ? "melee" : "ranged"
                if (input.slot !== actualSlot) {
                    return fail(`「${weapon.名称}」是${weapon.类型[0]}武器，slot 应填 "${actualSlot}"`)
                }
                const assist = host.charSettings.value[side]
                host.charSettings.value[teamKeysOf(side).weapon] = weapon.id
                if (input.level !== undefined) {
                    assist.weaponLevel = clamp(Math.round(input.level), 1, 80)
                }
                if (input.refine !== undefined) {
                    assist.weaponRefine = clamp(Math.round(input.refine), 0, 5)
                }
                record(`${label}武器换为 ${weapon.名称}（Lv.${assist.weaponLevel} 精炼${assist.weaponRefine}）`)
                return ok(`${label}已装备武器 ${weapon.名称}`, damage())
            }

            const settings = host.charSettings.value
            const isMelee = input.slot === "melee"
            const otherId = isMelee ? settings.rangedWeapon : settings.meleeWeapon
            const otherWeapon = otherId ? (weaponMap.get(otherId) ?? null) : null
            if (weapon.伤害类型 === "灾厄" && otherWeapon?.伤害类型 === "灾厄") {
                return fail(
                    `灾厄武器只能装备一把：${isMelee ? "远程" : "近战"}槽已装备「${otherWeapon.名称}」，无法再装备「${weapon.名称}」，请先换下另一槽位的灾厄武器再试`
                )
            }
            const prefix = isMelee ? "meleeWeapon" : "rangedWeapon"
            const level = input.level ?? (isMelee ? settings.meleeWeaponLevel : settings.rangedWeaponLevel)
            const refine = input.refine ?? (isMelee ? settings.meleeWeaponRefine : settings.rangedWeaponRefine)
            settings[prefix] = weapon.id
            settings[`${prefix}Level` as "meleeWeaponLevel"] = clamp(Math.round(level), 1, 80)
            settings[`${prefix}Refine` as "meleeWeaponRefine"] = clamp(Math.round(refine), 1, 5)
            record(`${isMelee ? "近战" : "远程"}武器换为 ${weapon.名称}（Lv.${level} 精炼${refine}）`)
            return ok(`已装备${isMelee ? "近战" : "远程"}武器 ${weapon.名称}`, damage())
        },

        async effect(input) {
            checkDeadline()
            const side = input.side ?? "main"
            const label = SIDE_LABELS[side]
            const source = input.source === "weapon" ? "weapon" : "mod"
            const found = source === "mod" ? resolveMod(input) : resolveWeapon(input)
            if (!found) {
                return fail(`找不到${source === "mod" ? "魔之楔" : "武器"}「${input.name ?? input.id}」`)
            }
            const target = sideSettings(side)
            const maxLevel = (source === "mod" ? modEffectMap.get(found.id)?.mx : weaponEffectMap.get(found.id)?.mx) || 1
            const level = clamp(Math.round(input.level), 0, maxLevel)
            if (target.useGlobal) {
                if (!host.inv) {
                    return fail("全局背包尚未就绪，没法写全局特效等级")
                }
                if (source === "mod") {
                    host.inv.setBuffLv(found.id, level)
                } else {
                    host.inv.setWBuffLv(found.id, level)
                }
            } else {
                const key = `${source === "mod" ? "m" : "w"}:${found.id}`
                const config = target.effectConfig ?? (target.effectConfig = {})
                if (level >= maxLevel) {
                    delete config[key]
                } else {
                    config[key] = level
                }
            }
            record(`${label} ${found.名称} 特效等级设为 ${level}（${target.useGlobal ? "全局背包" : "本位配置"}）`)
            return ok(`${label}${found.名称} 特效等级已设为 ${level}`, damage())
        },

        async mod(input) {
            checkDeadline()
            const side = input.side ?? "main"
            const label = SIDE_LABELS[side]
            const settings = sideSettings(side)
            const slots = getModVariantSlots(settings, input.type)
            if (input.slot < 0 || input.slot >= MOD_SLOT_COUNTS[input.type]) {
                return fail(`${input.type}只有 ${MOD_SLOT_COUNTS[input.type]} 个槽位，slot 需在 0-${MOD_SLOT_COUNTS[input.type] - 1} 之间`)
            }
            const remove = !input.name && !input.id
            const mod = remove ? null : resolveMod(input)
            if (!remove && !mod) {
                return fail(`找不到魔之楔「${input.name ?? input.id}」，请用 build.data.mods({ keyword }) 查准确名称`)
            }
            if (mod) {
                if (isAssistSide(side)) {
                    const contextError = checkAssistModContext(side, input.type)
                    if (contextError) {
                        return fail(contextError)
                    }
                }
                // 单槽写入先过可装备校验：目标槽自身除外，其余同槽已装参与互斥与数量判定
                const siblings = slots.map((slot, position) =>
                    position === input.slot ? null : (slot && (modMap.get(slot[0]) ?? null)) || null
                )
                const build = sideBuild(side, { allowMissingWeapon: isAssistSide(side) })
                if (!build) {
                    return fail(`${label}的构筑尚未就绪（检查角色与武器）`)
                }
                const reason = checkModEquipable(build, mod, MOD_TYPE_KEY[input.type], input.type, siblings)
                if (reason) return fail(reason)
            }
            slots[input.slot] = mod ? [mod.id, clamp(Math.round(input.level ?? 10), 0, 10)] : null
            record(`${label}${input.type}槽 ${input.slot + 1} ${mod ? `装上 ${mod.名称}` : "已卸下"}`)
            return ok(
                mod ? `${label}${input.type}槽 ${input.slot + 1} 装上 ${mod.名称}` : `${label}${input.type}槽 ${input.slot + 1} 已卸下`,
                damage()
            )
        },

        async mods(input) {
            checkDeadline()
            return writeMods(input.side ?? "main", input.type, input.list, input.variant)
        },

        async aura(nameOrId, side = "main") {
            checkDeadline()
            const label = SIDE_LABELS[side]
            const mod =
                typeof nameOrId === "number"
                    ? (modMap.get(nameOrId) ?? null)
                    : (modByName.get(String(nameOrId).trim()) ?? modMap.get(Number(nameOrId)) ?? null)
            if (!mod) {
                return fail(`找不到魔之楔「${nameOrId}」`)
            }
            if (mod.系列 !== "羽蛇") {
                return fail(`「${mod.名称}」不是光环（羽蛇系列），中枢槽只能装羽蛇系列，请用 build.mod 装入普通槽位`)
            }
            if (isAssistSide(side) && !assistCharId(side)) {
                return fail(`${label}还没选角色，先用 build.team({ slot: ${side === "assist1" ? 1 : 2}, char: "..." })`)
            }
            const build = sideBuild(side, { allowMissingWeapon: true })
            if (build && !build.isAuraCompatible(mod)) {
                if (mod.类型 !== "角色") {
                    return fail(`「${mod.名称}」是${mod.类型}魔之楔，装不上中枢槽`)
                }
                if (mod.属性 && mod.属性 !== build.char.属性) {
                    return fail(`「${mod.名称}」需要${mod.属性}属性角色，当前${label}是${build.char.属性}属性${build.char.名称}`)
                }
                return fail(`「${mod.名称}」有装配限定（${String(mod.限定)}），当前构筑不满足`)
            }
            setModVariantAura(sideSettings(side), mod.id)
            record(`${label}中枢魔之楔换为 ${mod.名称}`)
            return ok(`${label}中枢魔之楔已设为 ${mod.名称}`, damage())
        },

        async variant(letter, side = "main") {
            checkDeadline()
            const index = getModVariantIndex(letter)
            const settings = sideSettings(side)
            const label = SIDE_LABELS[side]
            if (index > settings.modVariants.length) {
                return fail(`${label}没有配置 ${String(letter).toUpperCase()}，当前只有 ${settings.modVariants.length + 1} 份`)
            }
            settings.modVariantIndex = index
            record(`${label}切换到 MOD 变体 ${getModVariantLetter(index)}`)
            return ok(`${label}已切换到配置 ${getModVariantLetter(index)}`, damage())
        },

        async addVariant(side = "main") {
            checkDeadline()
            const index = addModVariant(sideSettings(side))
            if (index < 0) {
                return fail("已有 A/B/C 三份配置，不能再新增")
            }
            record(`${SIDE_LABELS[side]}新增 MOD 变体 ${getModVariantLetter(index)}`)
            return ok(`${SIDE_LABELS[side]}已新增配置 ${getModVariantLetter(index)} 并切换过去`, damage())
        },

        async removeVariant(side = "main") {
            checkDeadline()
            const settings = sideSettings(side)
            const removed = removeLastModVariant(settings)
            if (!removed) {
                return fail("只有配置 A 时不能删除")
            }
            record(`${SIDE_LABELS[side]}删除末尾的 MOD 变体`)
            return ok(`${SIDE_LABELS[side]}已删除末尾配置，当前在配置 ${getModVariantLetter(settings.modVariantIndex)}`, damage())
        },

        async pet(input) {
            checkDeadline()
            const pet =
                typeof input.id === "number" && input.id > 0
                    ? (petMap.get(input.id) ?? null)
                    : input.name
                      ? (petByName.get(input.name.trim()) ?? petMap.get(Number(input.name)) ?? null)
                      : null
            if (!pet) {
                return fail(`找不到魔灵「${input.name ?? input.id}」，请用 build.data.pets({ keyword }) 查准确名称`)
            }
            const settings = host.charSettings.value
            settings.petId = pet.id
            if (input.level !== undefined) {
                settings.petLevel = clamp(Math.round(input.level), 0, 3)
            }
            if (input.coverage !== undefined) {
                settings.petCoverage = clamp(input.coverage, 0, 1)
                settings.petAutoCoverage = false
            }
            if (input.autoCoverage !== undefined) {
                settings.petAutoCoverage = input.autoCoverage === true
            }
            record(`魔灵换为 ${pet.名称}（突破${settings.petLevel}）`)
            return ok(`已选择魔灵 ${pet.名称}`, damage())
        },

        async trait(input) {
            checkDeadline()
            const slots = currentTraits()
            if (input.slot < 0 || input.slot >= TRAIT_SLOT_COUNT) {
                return fail(`潜质只有 ${TRAIT_SLOT_COUNT} 个槽位，slot 需在 0-${TRAIT_SLOT_COUNT - 1} 之间`)
            }
            const list = slots.map(slot => (slot ? { bid: slot[0], level: slot[1] } : null)) as ({
                bid?: number
                level?: number
            } | null)[]
            if (input.name === "" || input.bid === 0) {
                list[input.slot] = null
            } else {
                const bid = resolveTraitBid(input)
                if (bid === null) {
                    return fail(`找不到潜质「${input.name ?? input.bid}」，请用 build.data.traits({ keyword }) 查准确名称`)
                }
                list[input.slot] = { bid, level: input.level }
            }
            return writeTraits(list)
        },

        async traits(list) {
            checkDeadline()
            return writeTraits(list)
        },

        async buff(name, level, coverage, side = "main") {
            checkDeadline()
            const buff = buffByName.get(String(name).trim())
            if (!buff) {
                return fail(`找不到 BUFF「${name}」，请用 build.data.buffs({ keyword }) 查准确名称`)
            }
            return api.buffs([{ name: buff.名称, level, coverage }], side)
        },

        async removeBuff(name, side = "main") {
            checkDeadline()
            const settings = sideSettings(side)
            const index = settings.buffs.findIndex(item => item[0] === String(name).trim())
            if (index === -1) {
                return fail(`${SIDE_LABELS[side]}当前没有启用 BUFF「${name}」`)
            }
            settings.buffs.splice(index, 1)
            record(`${SIDE_LABELS[side]}移除 BUFF ${name}`)
            return ok(`${SIDE_LABELS[side]}已移除 BUFF ${name}`, damage())
        },

        async buffs(list, side = "main") {
            checkDeadline()
            const label = SIDE_LABELS[side]
            const settings = sideSettings(side)
            const problems: string[] = []
            const next: [string, number, number?][] = []

            for (const item of list ?? []) {
                const name = String(item.name).trim()
                const buff = buffByName.get(name)
                if (!buff) {
                    problems.push(`找不到 BUFF「${name}」，请用 build.data.buffs({ keyword }) 查准确名称`)
                    continue
                }
                const level = item.level ?? 1
                // level <= 0 等同于移除：允许清掉当前已不可选的旧条目
                if (level <= 0) {
                    continue
                }
                if (isPetRelatedBuffName(buff.名称)) {
                    problems.push(`「${buff.名称}」是魔灵相关 BUFF，由魔灵 / 潜质面板接管，不能手动挂到${label}`)
                    continue
                }
                if (!isBuffSelectable(buff, buffSelectContext(side))) {
                    problems.push(
                        `「${buff.名称}」不适用于${label}（限定角色 / 属性 / 队友不符），可用 build.data.buffs({ scope: "available", side: "${side}" }) 查可选条目`
                    )
                    continue
                }
                next.push(item.coverage === undefined ? [buff.名称, level] : [buff.名称, level, clamp(item.coverage, 0, 1)])
            }

            if (problems.length) {
                return fail(problems.join("；"))
            }

            settings.buffs = next
            record(`${label}BUFF 设为 ${next.map(item => `${item[0]}×${item[1]}`).join("、") || "（清空）"}`)
            return ok(`${label}已设置 ${next.length} 个 BUFF`, damage())
        },

        async customBuff(property, value, side = "main") {
            checkDeadline()
            const settings = sideSettings(side)
            const label = SIDE_LABELS[side]
            const index = settings.customBuff.findIndex(item => item[0] === property)
            if (value === 0) {
                if (index !== -1) {
                    settings.customBuff.splice(index, 1)
                }
                record(`${label}移除自定义 BUFF ${property}`)
                return ok(`${label}已移除自定义 BUFF ${property}`, damage())
            }
            const entry: [string, number] = [property, value]
            if (index === -1) {
                settings.customBuff.push(entry)
            } else {
                settings.customBuff[index] = entry
            }
            record(`${label}自定义 BUFF ${property} = ${value}`)
            return ok(`${label}自定义 BUFF ${property} 已设为 ${value}`, damage())
        },

        async team(input) {
            checkDeadline()
            const settings = host.charSettings.value
            const side = input.slot === 1 ? "assist1" : "assist2"
            const keys = teamKeysOf(side)
            const label = SIDE_LABELS[side]
            const assist = settings[side]
            const changes: [number | "-", number | "-"][] = []

            if (input.clear) {
                const oldChar = toId(settings[keys.char]) || "-"
                const oldWeapon = toId(settings[keys.weapon]) || "-"
                settings[keys.char] = "-"
                settings[keys.weapon] = "-"
                settings[keys.build] = "-"
                settings[keys.variant] = "A"
                assist.baseName = ""
                assist.extraMastery = ""
                assist.enabled = false
                applyTeamBuffChanges([
                    ["-", oldChar],
                    ["-", oldWeapon],
                ])
                record(`清空${label}`)
                return ok(`已清空${label}`, damage())
            }

            if (input.char !== undefined) {
                const char = charByName.get(input.char.trim())
                if (!char) {
                    return fail(`找不到协战角色「${input.char}」`)
                }
                if (char.id === currentCharId()) {
                    return fail(`协战角色不能是当前角色 ${char.名称}`)
                }
                const otherSide = side === "assist1" ? "assist2" : "assist1"
                if (char.id === assistCharId(otherSide)) {
                    return fail(`协战角色不能与另一协战位相同（另一侧已是 ${char.名称}）`)
                }
                const previous = assistCharId(side)
                if (char.id !== previous) {
                    settings[keys.char] = char.id
                    settings[keys.build] = "-"
                    settings[keys.variant] = "A"
                    // 换人复位本位的计算技能 / 额外精通 / 启用位（与页面 resetAssistForChar 同口径）
                    assist.baseName = char.技能?.[0]?.名称 ?? ""
                    assist.extraMastery = ""
                    assist.enabled = true
                    changes.push([char.id, previous || "-"])
                }
            }

            if (input.weapon !== undefined) {
                const weapon = weaponByName.get(input.weapon.trim()) ?? weaponNameMap.get(input.weapon.trim()) ?? null
                if (!weapon) {
                    return fail(`找不到协战武器「${input.weapon}」`)
                }
                const previous = assistWeaponId(side)
                if (weapon.id !== previous) {
                    settings[keys.weapon] = weapon.id
                    changes.push([weapon.id, previous || "-"])
                }
            }

            if (input.weaponLevel !== undefined) {
                assist.weaponLevel = clamp(Math.round(input.weaponLevel), 1, 80)
            }
            if (input.weaponRefine !== undefined) {
                assist.weaponRefine = clamp(Math.round(input.weaponRefine), 0, 5)
            }

            if (input.build !== undefined) {
                const trimmed = input.build.trim()
                settings[keys.build] = trimmed && trimmed !== "-" ? trimmed : "-"
            }

            if (input.variant !== undefined) {
                settings[keys.variant] = input.variant
            }

            applyTeamBuffChanges(changes)

            const view = readTeam(input.slot, settings)
            const suffix = changes.length ? "（已同步队友来源 BUFF）" : ""
            record(`${label}设为 ${view.char ?? "空"} / ${view.weapon ?? "空"}`)
            return ok(`${label}：${view.char ?? "空"} / ${view.weapon ?? "空"}${suffix}`, damage())
        },

        async teamView(slot) {
            checkDeadline()
            const side = slot === 1 ? "assist1" : "assist2"
            const build = sideBuild(side)
            return build ? wrapBuild(build) : null
        },

        async enemy(input) {
            checkDeadline()
            const settings = host.charSettings.value
            const monster =
                typeof input.id === "number" && input.id > 0
                    ? (monsterMap.get(input.id) ?? null)
                    : input.name
                      ? (monsterByName.get(input.name.trim()) ?? null)
                      : null

            if ((input.id !== undefined || input.name !== undefined) && !monster) {
                return fail(`找不到敌人「${input.name ?? input.id}」`)
            }
            if (monster) {
                settings.enemyId = monster.id
            }
            if (input.level !== undefined) {
                settings.enemyLevel = clamp(Math.round(input.level), 1, 200)
            }
            if (input.resistance !== undefined) {
                settings.enemyResistance = input.resistance
            }
            record(`敌人设为 ${monster?.n ?? settings.enemyId}`)
            return ok(`敌人已设为 ${monster?.n ?? settings.enemyId}`, damage())
        },

        async base(name, side = "main") {
            checkDeadline()
            const label = SIDE_LABELS[side]
            if (isAssistSide(side)) {
                const char = charMap.get(assistCharId(side))
                if (!char) {
                    return fail(`${label}还没选角色，先用 build.team({ slot: ${side === "assist1" ? 1 : 2}, char: "..." })`)
                }
                const names = (char.技能 ?? []).map(skill => skill.名称).filter(Boolean)
                if (name && !names.includes(name)) {
                    return fail(`「${name}」不是${label}角色 ${char.名称} 的技能，可用技能：${names.slice(0, 6).join("、")}`)
                }
            }
            sideSettings(side).baseName = name
            record(`${label}计算技能设为 ${name || "（空）"}`)
            return ok(`${label}计算技能已设为 ${name || "（空）"}`, damage())
        },

        async target(expr, side = "main") {
            checkDeadline()
            sideSettings(side).targetFunction = expr
            record(`${SIDE_LABELS[side]}目标函数设为 ${expr}`)
            return ok(`${SIDE_LABELS[side]}目标函数已更新`, damage())
        },

        async variable(name, expression, side = "main") {
            checkDeadline()
            const settings = sideSettings(side)
            const list = settings.customVariables.filter(item => item[0] !== name)
            if (expression.trim()) {
                list.push([name, expression])
            }
            settings.customVariables = list
            record(`${SIDE_LABELS[side]}自定义变量 ${name} ${expression.trim() ? `= ${expression}` : "已删除"}`)
            return ok(`${SIDE_LABELS[side]}自定义变量 ${name} ${expression.trim() ? "已更新" : "已删除"}`, damage())
        },

        async dot(input) {
            checkDeadline()
            const side = input.side ?? "main"
            const settings = sideSettings(side)
            const keys = ["skill", "melee", "ranged", "skillweapon"] as const

            for (const key of keys) {
                const value = input[key]
                if (typeof value === "number") {
                    settings.dotSettings[key] = Math.max(0, value)
                }
            }
            if (input.forceOwnAdditionalDamage !== undefined) {
                settings.dotSettings.forceOwnAdditionalDamage = input.forceOwnAdditionalDamage === true
            }
            record(`${SIDE_LABELS[side]}DOT 频率设为 ${keys.map(key => `${key}=${settings.dotSettings[key]}`).join(" ")}`)
            return ok(`${SIDE_LABELS[side]}DOT 频率已更新`, damage())
        },

        async autoSolve(input = {}) {
            checkDeadline()
            const settings = host.charSettings.value
            const autoBuildSetting = useLocalStorage("autobuild.setting", {
                useInv: true,
                includeTypes: [] as ModSlotType[],
                preserveTypes: [] as ModSlotType[],
                includeMelee: false,
                includeRanged: false,
            })
            const includeTypes = (input.includeTypes ?? autoBuildSetting.value.includeTypes ?? []).map(type => MOD_TYPE_KEY[type])
            const preserveTypes = (
                input.preserveTypes ??
                (autoBuildSetting.value as { preserveTypes?: ModSlotType[] }).preserveTypes ??
                []
            ).map(type => MOD_TYPE_KEY[type])
            const useInv = input.useInv ?? autoBuildSetting.value.useInv
            const includeMelee = input.includeMelee ?? autoBuildSetting.value.includeMelee
            const includeRanged = input.includeRanged ?? autoBuildSetting.value.includeRanged
            const build = createCharBuildFromSettings(host.charBuild.value?.char?.id ?? 0, settings, host.inv)
            const { newBuild, iter } = build.autoBuild({
                includeTypes,
                preserveTypes,
                fixedMelee: !includeMelee,
                fixedRanged: !includeRanged,
                enableLog: false,
                modOptions: host.inv.getModsWithCount(useInv, includeTypes),
                meleeOptions: host.inv.getMeleeWeapons(useInv, build.char.属性),
                rangedOptions: host.inv.getRangedWeapons(useInv, build.char.属性),
            })

            if (input.apply) {
                const pairs: [ModType, unknown[]][] = [
                    ["角色", newBuild.charMods],
                    ["近战", newBuild.meleeMods],
                    ["远程", newBuild.rangedMods],
                    ["同律", newBuild.skillMods],
                ]
                for (const [type, mods] of pairs) {
                    const slots = getModVariantSlots(settings, type)
                    slots.splice(
                        0,
                        slots.length,
                        ...Array.from({ length: MOD_SLOT_COUNTS[type] }, (_, index) => {
                            const mod = mods[index] as { modId: number; level: number } | undefined
                            return mod ? ([mod.modId, mod.level] as ModSlot) : null
                        })
                    )
                }
                host.charSettings.value = {
                    ...settings,
                    meleeWeapon: newBuild.meleeWeapon.id,
                    meleeWeaponLevel: newBuild.meleeWeapon.等级,
                    meleeWeaponRefine: newBuild.meleeWeapon.精炼,
                    rangedWeapon: newBuild.rangedWeapon.id,
                    rangedWeaponLevel: newBuild.rangedWeapon.等级,
                    rangedWeaponRefine: newBuild.rangedWeapon.精炼,
                }
                record("已应用自动求解结果")
            }

            return {
                applied: input.apply === true,
                damage: input.apply ? damage() : readDamage(newBuild),
                weapons: { 近战: newBuild.meleeWeapon.名称, 远程: newBuild.rangedWeapon.名称 },
                mods: newBuild.mods.map(mod => mod.toString()),
                iterations: iter,
            }
        },

        async reset() {
            checkDeadline()
            const keep = host.charSettings.value
            host.charSettings.value = normalizeCharSettings({
                ...createDefaultCharSettings(),
                meleeWeapon: keep.meleeWeapon,
                rangedWeapon: keep.rangedWeapon,
            })
            record("恢复默认配置")
            return ok("已恢复默认配置", damage())
        },

        async patch(partial) {
            checkDeadline()
            const settings = host.charSettings.value
            const keys: string[] = []

            for (const [key, value] of Object.entries(partial ?? {})) {
                if (!(key in settings)) {
                    continue
                }
                ;(settings as unknown as Record<string, unknown>)[key] = value
                keys.push(key)
            }

            if (!keys.length) {
                return fail("没有可写入的字段（字段名需与构筑设置一致）")
            }

            record(`直接改写了 ${keys.join("、")}`)
            return ok(`已改写 ${keys.join("、")}`, damage())
        },

        async export() {
            return serializeCharSettings(host.charSettings.value)
        },

        async import(json) {
            checkDeadline()
            const parsed = parseSettings(json)
            if (!parsed) {
                return fail("构筑 JSON 无法解析，请检查格式")
            }
            host.charSettings.value = parsed
            record("导入构筑 JSON 并覆盖当前配置")
            return ok("已导入构筑 JSON", damage())
        },

        async simulate(json, charName) {
            checkDeadline()
            const parsed = parseSettings(json)
            if (!parsed) {
                throw new Error("构筑 JSON 无法解析，请检查格式")
            }
            const charId = charByName.get(charName ?? host.selectedChar.value)?.id ?? host.charBuild.value?.char?.id ?? 0
            return wrapBuild(cachedBuild(charId, parsed))
        },

        async raw() {
            // 返回完整内存结构（归一化 + 深拷贝），不把压缩载荷（数组 / 1|0）交给调用方；
            // 沿用序列化「未配置 actions 时省略」的口径
            const raw = JSON.parse(JSON.stringify(normalizeCharSettings(host.charSettings.value))) as CharSettings
            if (isEmptyInlineActions(raw.actions)) delete (raw as Partial<CharSettings>).actions
            return raw
        },

        async current() {
            const build = host.charBuild.value
            if (!build) {
                throw new Error("配装页还没生成构筑实例，稍后再试")
            }
            return wrapBuild(build)
        },

        compute: {
            async char(idOrName, level) {
                return toPlain(LeveledCharHelper.fromId(idOrName, level))
            },
            async mod(id, level, buffLv) {
                return toPlain(LeveledModHelper.fromId(id, level, buffLv))
            },
            async weapon(idOrName, refine, level, effectLv) {
                return toPlain(LeveledWeaponHelper.fromId(idOrName, refine, level, effectLv))
            },
            async buff(name, level) {
                return toPlain(LeveledBuffHelper.fromName(name, level))
            },
            async pet(id, level) {
                return toPlain(LeveledPetHelper.fromId(id, level))
            },
            async monster(id, level, isRouge) {
                return toPlain(LeveledMonsterHelper.fromId(id, level, isRouge))
            },
            async build(charIdOrName, settings) {
                checkDeadline()
                const charId = charByName.get(String(charIdOrName))?.id ?? Number(charIdOrName) ?? 0
                const normalized = normalizeCharSettings(settings as Partial<CharSettings>)
                return wrapBuild(cachedBuild(charId, normalized))
            },
        },

        util: {
            async normalize(settings) {
                return normalizeCharSettings(settings as Partial<CharSettings>)
            },
            async serialize(settings) {
                return serializeCharSettings(normalizeCharSettings(settings as Partial<CharSettings>))
            },
            async defaults() {
                return createDefaultCharSettings()
            },
            async clone(settings) {
                return JSON.parse(JSON.stringify(settings ?? {})) as CharSettings
            },
        },

        data: {
            async mods(query = {}) {
                const keyword = query.keyword?.trim()
                return modData
                    .filter(item => (query.type ? item.类型 === query.type : true))
                    .filter(item => (query.series ? item.系列 === query.series : true))
                    .filter(item => (keyword ? item.名称.includes(keyword) || item.系列.includes(keyword) : true))
                    .slice(0, query.limit ?? 30)
                    .map(
                        (item): ModEntry => ({
                            id: item.id,
                            名称: item.名称,
                            类型: item.类型 as ModType,
                            系列: item.系列,
                            品质: item.品质,
                            耐受: item.耐受,
                            词条: modEffectText(item),
                        })
                    )
            },
            async weapons(query = {}) {
                const keyword = query.keyword?.trim()
                return weaponData
                    .filter(item => (query.type ? item.类型.includes(query.type) : true))
                    .filter(item => (keyword ? item.名称.includes(keyword) : true))
                    .slice(0, query.limit ?? 30)
                    .map(
                        (item): WeaponEntry => ({
                            id: item.id,
                            名称: item.名称,
                            类型: item.类型,
                            伤害类型: item.伤害类型,
                            攻击: item.攻击,
                            暴击: item.暴击,
                            暴伤: item.暴伤,
                            触发: item.触发,
                        })
                    )
            },
            async chars(query = {}) {
                const keyword = query.keyword?.trim()
                return charData
                    .filter(item => (keyword ? item.名称.includes(keyword) : true))
                    .slice(0, 40)
                    .map((item): CharEntry => ({ id: item.id, 名称: item.名称, 属性: item.属性 ?? "" }))
            },
            async buffs(query = {}) {
                const keyword = query.keyword?.trim()
                const availableOnly = query.scope === "available"
                const context = buffSelectContext(query.side ?? "main")
                return buffData
                    .filter(item => (keyword ? item.名称.includes(keyword) || (item.描述 ?? "").includes(keyword) : true))
                    .filter(item => (availableOnly ? !isPetRelatedBuffName(item.名称) && isBuffSelectable(item, context) : true))
                    .slice(0, query.limit ?? 40)
                    .map(
                        (item): BuffEntry => ({
                            名称: item.名称,
                            描述: item.描述 ?? "",
                            maxLevel: item.mx || 1,
                            ...(item.条件 === undefined ? {} : { 条件: item.条件 }),
                        })
                    )
            },
            async effects(query = {}) {
                const keyword = query.keyword?.trim()
                const out: EffectEntry[] = []
                const collect = (
                    want: "mod" | "weapon",
                    map: Map<number, Buff>,
                    ownerOf: (id: number) => string | undefined,
                    descOf: (id: number) => string
                ) => {
                    if (query.source && query.source !== want) {
                        return
                    }
                    for (const [id, item] of map) {
                        const entry = toEffectEntry(want, id, item, ownerOf(id) ?? `#${id}`, descOf(id))
                        if (!keyword || entry.名称.includes(keyword) || entry.描述.includes(keyword) || entry.owner.includes(keyword)) {
                            out.push(entry)
                        }
                    }
                }
                collect(
                    "mod",
                    modEffectMap,
                    id => modMap.get(id)?.名称,
                    id => paramTemplate(modMap.get(id)?.效果)
                )
                collect(
                    "weapon",
                    weaponEffectMap,
                    id => weaponMap.get(id)?.名称,
                    id => paramTemplate(weaponMap.get(id)?.熔炼)
                )
                return out.slice(0, query.limit ?? 40)
            },
            async pets(query = {}) {
                const keyword = query.keyword?.trim()
                return petData
                    .filter(item => (keyword ? item.名称.includes(keyword) : true))
                    .slice(0, 40)
                    .map((item): PetEntry => ({ id: item.id, 名称: item.名称, 描述: item.描述 }))
            },
            async traits(query = {}) {
                const keyword = query.keyword?.trim()
                return petEntrys
                    .filter(item => (keyword ? item.name.includes(keyword) || item.desc.includes(keyword) : true))
                    .slice(0, 40)
                    .map(
                        (item): TraitEntry => ({
                            id: item.id,
                            bid: item.bid,
                            名称: item.name,
                            r: item.r,
                            level: item.r - 2,
                            描述: item.desc,
                        })
                    )
            },
        },

        ui: {
            async readPage(query = {}) {
                return readBuildPage({
                    scope: query.scope ?? "auto",
                    maxNodes: query.maxNodes,
                    contains: query.contains,
                })
            },
            async click(target) {
                return clickBuildTarget({ ...target, settle: 160 })
            },
            async type(target, text) {
                return typeBuildText({ ...target, text, clear: true })
            },
            async select(target, option) {
                return selectBuildOption({ ...target, option })
            },
            async press(key) {
                return pressBuildKey({ key })
            },
        },
    }

    /**
     * 渲染升华装备行：逐件一条「位N 名称，专属：<affixId> 摘要」。
     * 只走当前激活变体的三组装备；平铺词缀形（v1 存档）退化为词条计数。
     */
    function transcendDigestLines(): string[] {
        const transcend = host.charSettings.value.transcend
        if (!transcend?.enabled) {
            return []
        }

        const uniqueById = new Map(transcendUniqueEquips.map(item => [item.id, item]))
        const affixById = new Map(transcendAffixes.map(item => [item.id, item]))
        const lines: string[] = []

        const groups: [string, TranscendGearGroup][] = [
            ["主控", transcend.mainGear ?? []],
            ["协战一", transcend.assist1Gear ?? []],
            ["协战二", transcend.assist2Gear ?? []],
        ]

        for (const [label, group] of groups) {
            if (!Array.isArray(group) || !group.length) {
                continue
            }
            for (const entry of group) {
                const item = (entry as TranscendEquippedGear).item
                const slotId = (entry as TranscendEquippedGear).slotId
                if (!item) {
                    // v1 平铺词缀形：没有物品身份，只报词条 id
                    const flat = entry as { affixId?: number }
                    if (flat.affixId) {
                        lines.push(`${label} 位${slotId} 词条 ${flat.affixId}`)
                    }
                    continue
                }
                const unique = item.uniqueId ? uniqueById.get(item.uniqueId) : undefined
                const name = item.nameSnapshot || unique?.name || `#${item.uniqueId ?? "?"}`
                const parts = [`${label} 位${slotId} ${item.kind === "unique" ? "【暗金】" : ""}${name}`]
                if (item.uniqueAffix?.affixId) {
                    const affix = affixById.get(item.uniqueAffix.affixId)
                    const desc = cleanGameMarkup(affix?.desc).replace(/\s+/g, " ").slice(0, 240)
                    parts.push(`专属词条 ${item.uniqueAffix.affixId}${affix && desc ? `：${desc}` : ""}`)
                }
                lines.push(parts.join("，"))
            }
        }

        if (!lines.length) {
            lines.push(`升华已开启但未装备（天赋节点 ${transcend.talentLevels?.length ?? 0} 个）`)
        }

        return lines
    }

    /**
     * 本轮问答开头注入提示词的构筑快照。
     *
     * 与 `state()` 同源（同一份 reactive 宿主），外加 `state()` 里没有的两样：
     * 面板属性键清单（写表达式直接可用）与升华装备身份（暗金 / 专属词条）。
     * 渲染异常时回退为空串，绝不影响对话本身。
     */
    function stateDigest(): string {
        return renderBuildStateDigest({
            state: state(),
            attributeKeys: Object.keys(readAttributes(host.charBuild.value)),
            transcendLines: transcendDigestLines(),
        })
    }

    stateDigestProviders.set(api, stateDigest)

    return api
}
