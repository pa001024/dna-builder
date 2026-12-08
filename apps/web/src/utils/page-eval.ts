/**
 * 构筑页求值包：把页面全部重型数值求值（收敛属性 / 武器面板 / 队伍目标值 / DOT /
 * 溯源卡片数值 / 动态 BUFF 展示值 / 装备动态词缀 / 属性来源探针）统一成
 * `(charId, settings) → 纯数据` 的一次性计算。
 *
 * 主线程首屏与计算 worker 共用同一份实现（同口径同源）：
 * - 首屏同步算一次（TS 降级，保证立即可见）；
 * - 之后所有重算都在 worker 内执行，主线程只消费结果，UI 零卡顿。
 *
 * 本模块严禁引入 Vue / pinia：输入输出都是可结构化克隆的纯数据。
 */
import type { CharBuild, CharBuildInvSnapshot, CharBuildTimeline, CharSettings } from "@/data"
import { buffMap, buildCarriedBuffSides, buildTranscendTeamSides, charMap, LeveledBuff, type TranscendSlotGroup } from "@/data"
import { createBuffSelectContext, isBuffSelectable } from "@/data/buffFilter"
import type { CharBuildSettingsInput } from "@/data/CharBuildHelper"
import {
    createAssistBuildFromSettings,
    createCharBuildFromSettings,
    resolveSelectedManualBuffs,
    resolveTranscendEffectsForSettings,
} from "@/data/CharBuildHelper"
import { normalizeCharSettings, normalizeTeamCharId } from "@/data/charSettings"
import { isPetRelatedBuffName } from "@/data/petTrait"
import type { AssistSide } from "@/data/teamResolver"
import { buildTraceRootCards, isHiddenLegacyTraceBuff } from "@/data/traceEffects"
import { getTranscendSideGearGroup } from "@/data/transcendSettings"
import { evaluateBuiltSide } from "@/utils/char-team"
import {
    collectGearDynamicValues,
    type GearDynamicValues,
    gearGroupHasDynamicAffixes,
    mergeGearDynamicValues,
} from "@/utils/transcend-gear/dynamic-values"

/** 求值包输入：完整配置 + 主控角色 id + 可选背包特效快照与时间线（纯数据） */
export interface PageEvalInput {
    charId: number
    settings: CharSettings
    /** 背包特效快照（useGlobal 侧的特效等级来源；纯数据） */
    inv?: CharBuildInvSnapshot
    /** 主控时间线（class 实例经结构化克隆后为纯数据，工厂内 hydrate 还原） */
    timeline?: CharBuildTimeline
    /** 激活的构筑位面板（协战面板 / 探针按此计算）；缺省时协战面板与探针都不算 */
    activeSides?: TranscendSlotGroup[]
}

/** 单槽武器面板（`calculateWeaponAttributes(weapon).weapon` 的纯数据形状） */
export type PanelTable = Record<string, number>

/** 合并属性表（`calculateWeaponAttributes()` 的纯数据形状，附带 weapon 子表；数值键开放索引） */
export type MergedAttrTable = { weapon?: PanelTable } & {
    [key: string]: number | PanelTable | undefined
}

/** 队伍目标值单侧求值结果（纯数据） */
export interface TeamSideEval {
    damage: number | null
    error: string | null
    /** 求值状态：参与合计但表达式非法 / 装配或求值失败 */
    outcome: "ok" | "invalid" | "failed" | "skipped"
}

/** 队伍目标值求值结果（合计语义与 `computeCharTeamSnapshot` 一致） */
export interface TeamEvalResult {
    sides: Record<TranscendSlotGroup, TeamSideEval>
    total: number | null
    totalError: string | null
}

/** DOT 求值结果（目标卡结果行） */
export interface DotEvalResult {
    totalFreq: number
    damage: number
}

/** 展示用 BUFF 的最终数值表（`getProperties()` 形状；key = `${名称}|${pt ?? ""}|${pid ?? ""}`） */
export type DisplayBuffValues = Record<string, Record<string, number>>

/** 属性来源探针：属性键 → 来源行（动态 BUFF / 特效 code 差值，有效生命来源另行） */
export interface AttrProbeSource {
    /** 来源展示名（BUFF / 特效名） */
    sourceName: string
    /** 数据层 BUFF id（badge 解析用） */
    id?: number
    /** 结构化来源（跨侧派生 badge 用；纯数据） */
    source?: import("@/data").Buff["source"]
    value: number
}

/** 有效生命来源行（type 用于标签分类展示） */
export interface EffectiveHpProbeSource {
    type: "resonance" | "char" | "weapon" | "mod" | "buff"
    name: string
    value: number
}

/** 单侧属性来源探针结果（纯数据） */
export interface AttrProbeResult {
    /** 动态 BUFF 差值：属性键 → 来源行列表 */
    dynamic: Record<string, AttrProbeSource[]>
    /** 特效 code 差值：属性键 → 来源行列表 */
    effectCode: Record<string, AttrProbeSource[]>
    /** 有效生命来源（相对提升，移除重算差值 ÷ 移除后剩余值） */
    effectiveHp: EffectiveHpProbeSource[]
}

/** 求值包（全部纯数据，可结构化克隆） */
export interface PageEvalResult {
    /** 主控合并属性表（含 weapon 子表）；装配失败时为空 */
    main: {
        attributes: MergedAttrTable | null
        /** 各槽武器面板（同律继承时按被继承槽位口径） */
        weaponPanels: Partial<Record<"melee" | "ranged" | "skill", PanelTable>>
        /** 召唤物面板行（有召唤物技能时按近战作用域求出；`LeveledSkill.getSummonAttrs` 行形状） */
        summonAttrs: import("@/data/leveled/LeveledSkill").LeveledSkillField[] | null
        /** 主控单段目标值（`calculate()`，含表达式非法 / 求值失败时的 null） */
        targetValue: number | null
        error: string | null
    }
    /** 队伍目标值（三侧启用位内逐侧求值 + 合计） */
    team: TeamEvalResult
    /** 各参与侧 DOT 结果行 */
    dot: Partial<Record<TranscendSlotGroup, DotEvalResult>>
    /** 溯源卡片数值：key = `${side}:${root}` → 展示用最终数值表 */
    traceValues: Record<string, Record<string, number>>
    /** 动态 BUFF 展示值：key = `${名称}|${pt ?? ""}|${pid ?? ""}` → 最终数值表 */
    displayBuffValues: DisplayBuffValues
    /** 装备动态词缀求值表（三侧合并，协战受益优先） */
    gearDynamic: GearDynamicValues
    /** 各侧自定义变量的预览值（`evaluateCustomVariableDefinition` 口径；key = `${side}:${变量名}|${表达式}`，失败为 null） */
    variablePreviews: Record<string, number | null>
    /** 属性来源探针（仅请求的构筑位）：动态 BUFF / 特效 code / 有效生命贡献，
     * 与本包共享同一次装配与基线属性，tooltip 差值与面板数值恒一致 */
    probes: Partial<Record<TranscendSlotGroup, AttrProbeResult>>
    /** 协战面板（仅构造成功的侧）：合并属性 + 装备槽武器面板 */
    assists: Partial<
        Record<
            AssistSide,
            {
                attributes: MergedAttrTable | null
                weaponPanels: Partial<Record<"melee" | "ranged", PanelTable>>
            }
        >
    >
}

/** 展示用 BUFF 的取值 key（名称 + 挂载点，与 `buffSelectionKey` 同口径） */
export function displayBuffKey(name: string, pt?: string, pid?: number): string {
    return `${name}|${pt ?? ""}|${pid ?? ""}`
}

/** 合并属性表转可结构化克隆的纯数据（实例方法 / 原型链不跨 worker 边界） */
function plainAttrs(merged: MergedAttrTable): MergedAttrTable {
    return { ...merged, weapon: merged.weapon ? { ...merged.weapon } : undefined }
}

/**
 * 单侧求值：与 `evaluateBuiltSide`（char-team）同一份语义——表达式非法、非有限结果、
 * 求值异常的映射规则只有一处实现，避免两侧漂移。
 */
function evaluateSide(build: CharBuild, targetFunction: string) {
    const evaluation = evaluateBuiltSide("main", 0, build, targetFunction)
    if (!evaluation.result) return { error: null as string | null, damage: null as number | null }
    return { error: evaluation.result.error, damage: evaluation.result.damage }
}

/**
 * 装配主控构筑（与 `computeCharTeamSnapshot` 同口径：先归一化，再按工厂构造）。
 * @param input 求值输入
 * @param settings 归一化后的配置
 * @returns 主控构筑实例
 */
function createMainBuild(input: PageEvalInput, settings: CharSettings): CharBuild {
    return createCharBuildFromSettings(input.charId, settings as CharBuildSettingsInput, input.inv, input.timeline)
}

/**
 * 计算构筑页求值包（同步，引擎口径与页面现状逐点一致）。
 * 所有收敛求值共享每个构筑实例内的装配结果；展示值（溯源卡片 / 动态 BUFF）按
 * 上限后面板 + 上限前合计的共享上下文批量刷新，避免逐条重算收敛。
 * @param input 求值输入
 * @returns 求值包（纯数据）
 */
export function computePageEval(input: PageEvalInput): PageEvalResult {
    const settings = normalizeCharSettings(input.settings)
    const charId = input.charId

    const result: PageEvalResult = {
        main: { attributes: null, weaponPanels: {}, summonAttrs: null, targetValue: null, error: null },
        team: {
            sides: {
                main: { damage: null, error: null, outcome: "skipped" },
                assist1: { damage: null, error: null, outcome: "skipped" },
                assist2: { damage: null, error: null, outcome: "skipped" },
            },
            total: null,
            totalError: null,
        },
        dot: {},
        traceValues: {},
        displayBuffValues: {},
        gearDynamic: {},
        variablePreviews: {},
        probes: {},
        assists: {},
    }

    let mainBuild: CharBuild | null = null
    try {
        mainBuild = createMainBuild(input, settings)
    } catch (error) {
        result.main.error = error instanceof Error ? error.message : String(error)
    }

    // —— 主控：合并属性 / 武器面板 / 目标值 ——
    if (mainBuild) {
        try {
            result.main.attributes = plainAttrs(mainBuild.calculateWeaponAttributes() as unknown as MergedAttrTable)
        } catch {
            result.main.attributes = null
        }
        const panelOf = (weapon: CharBuild["meleeWeapon"] | undefined, key: "melee" | "ranged" | "skill") => {
            if (!weapon || weapon.isEmpty) return
            try {
                const attrs = mainBuild!.calculateWeaponAttributes(weapon as never)
                if (attrs.weapon) result.main.weaponPanels[key] = { ...attrs.weapon } as PanelTable
            } catch {
                // 面板求值失败：该槽缺席，UI 按未就绪展示
            }
        }
        panelOf(mainBuild.meleeWeapon, "melee")
        panelOf(mainBuild.rangedWeapon, "ranged")
        panelOf(mainBuild.skillWeapon as never, "skill")
        // 近战作用域合并属性只在有召唤物技能时才需要（EquipmentPreview 召唤物面板），否则不付这轮收敛
        try {
            const skill = mainBuild.selectedSkill
            if (skill?.召唤物) {
                const meleeScope = mainBuild.calculateWeaponAttributes(mainBuild.meleeWeapon)
                result.main.summonAttrs = (skill.getSummonAttrs(meleeScope) ?? []).map(row => ({ ...row }))
            }
        } catch {
            result.main.summonAttrs = null
        }
    }

    // —— 队伍目标值（语义与 evaluateMainSide / evaluateAssistSide 一致）——
    // 主控单段只装配求值一次：页面主控目标值与队伍合计主控段共用同一结果
    const teamEval = result.team
    if (mainBuild) {
        const evaluation = evaluateSide(mainBuild, settings.targetFunction)
        result.main.targetValue = evaluation.damage
        result.main.error = evaluation.error
        if (charId > 0 && settings.mainTargetEnabled) {
            teamEval.sides.main = {
                damage: evaluation.damage,
                error: evaluation.error,
                outcome: evaluation.error ? "invalid" : evaluation.damage === null ? "failed" : "ok",
            }
        }
    } else if (charId > 0 && settings.mainTargetEnabled) {
        teamEval.sides.main = { damage: null, error: null, outcome: "failed" }
    }

    const assistBuilds: Partial<Record<AssistSide, CharBuild>> = {}
    for (const side of ["assist1", "assist2"] as const) {
        const assist = settings[side]
        const sideCharId = normalizeTeamCharId(side === "assist1" ? settings.team1 : settings.team2)
        if (!(typeof sideCharId === "number" && sideCharId > 0)) continue
        let build: CharBuild | undefined
        try {
            // 与页面既有口径一致：协战装配不传背包快照（useGlobal 侧特效按 0 级物化）。
            // 主控与列表 / 榜单口径的差异是预存在问题（见 evaluateAssistSide 的 inv 缺省），不在本重构内修复。
            build = createAssistBuildFromSettings(settings, side, undefined, { mainCharId: charId })
        } catch {
            build = undefined
        }
        if (build) assistBuilds[side] = build
        if (!assist.enabled) continue
        if (!build) {
            teamEval.sides[side] = { damage: null, error: null, outcome: "failed" }
            continue
        }
        const evaluation = evaluateSide(build, assist.targetFunction)
        teamEval.sides[side] = {
            damage: evaluation.damage,
            error: evaluation.error,
            outcome: evaluation.error ? "invalid" : evaluation.damage === null ? "failed" : "ok",
        }
    }
    // 合计：参与段里任一非法 / 失败时不可用（与 computeCharTeamSnapshot 同口径）
    const participating = (["main", "assist1", "assist2"] as const).filter(side => teamEval.sides[side].outcome !== "skipped")
    const blocked = participating.some(side => teamEval.sides[side].outcome !== "ok")
    const firstError = participating.map(side => teamEval.sides[side].error).find(error => error) ?? null
    if (!blocked && participating.length > 0) {
        teamEval.total = participating.reduce((sum, side) => sum + (teamEval.sides[side].damage ?? 0), 0)
    }
    teamEval.totalError = blocked ? firstError : null

    // —— DOT（目标卡结果行：参与侧逐侧）——
    const dotSides: [TranscendSlotGroup, CharBuild | null | undefined][] = [
        ["main", settings.mainTargetEnabled ? mainBuild : null],
        ["assist1", settings.assist1.enabled ? assistBuilds.assist1 : null],
        ["assist2", settings.assist2.enabled ? assistBuilds.assist2 : null],
    ]
    for (const [side, build] of dotSides) {
        if (!build) continue
        try {
            result.dot[side] = {
                totalFreq: build.calculateDotFrequencies().totalFreq,
                damage: build.calculateDotDamage(),
            }
        } catch {
            // DOT 求值失败：该行缺席
        }
    }

    // —— 溯源卡片数值（按主控构筑上下文批量刷新，与 prepareBuff 同口径）——
    // 展示上下文三件套（上限后面板 / 上限前合计 / 武器充盈增量）全包只算一次，
    // 溯源卡片与动态 BUFF 展示值两段共用（原两段各自重复一轮计算）
    const displayCtx = mainBuild
        ? {
              attrs: mainBuild.calculateAttributes(true),
              uncapped: mainBuild.getUncappedAttrValues(),
              fullness: mainBuild.getWeaponFullnessTotal(),
          }
        : null
    if (mainBuild && displayCtx) {
        const charIds: Record<"main" | AssistSide, number> = {
            main: charId,
            assist1: normalizeTeamCharId(settings.team1) || 0,
            assist2: normalizeTeamCharId(settings.team2) || 0,
        }
        for (const side of ["main", "assist1", "assist2"] as const) {
            const sideCharId = charIds[side]
            if (sideCharId <= 0) continue
            for (const card of buildTraceRootCards(settings, side, { charId: sideCharId })) {
                const raw = new LeveledBuff(
                    {
                        名称: `char-build.root_${card.root}`,
                        描述: "",
                        attr: { ...card.attrs },
                        ...(card.mx > 1 ? { mx: card.mx, lx: 1 } : {}),
                    },
                    1
                )
                try {
                    mainBuild.applyBuffAttrValue(raw, displayCtx.attrs, displayCtx.uncapped, displayCtx.fullness)
                } catch {
                    // 表达式求值失败：保留基础值（与 prepareBuff 失败时的展示一致）
                }
                result.traceValues[`${side}:${card.root}`] = raw.getProperties()
            }
        }
    }

    // —— 动态 BUFF 展示值 ——
    if (mainBuild && displayCtx) {
        const evaluate = (buff: LeveledBuff, key: string) => {
            try {
                mainBuild!.applyBuffAttrValue(buff, displayCtx.attrs, displayCtx.uncapped, displayCtx.fullness)
            } catch {
                // 求值失败：保留基础值
            }
            result.displayBuffValues[key] = buff.getProperties()
        }
        // 已选条目：与视图 selectedBuffs 共用数据层同一条链（含溯源覆盖），按实例自身等级 / 覆盖率
        const mainEffects = resolveTranscendEffectsForSettings(settings, "main", {
            charId,
            charElement: mainBuild.char.属性,
            teamSides: buildTranscendTeamSides(settings, charId),
            carriedSides: buildCarriedBuffSides(settings, charId),
        })
        const selected = resolveSelectedManualBuffs(settings, charId, mainEffects.buffOverrides)
        for (const buff of selected) {
            if (!buff.hasDynamicAttr) continue
            evaluate(buff.clone(), displayBuffKey(buff.名称, buff.pt, buff.pid))
        }
        // 在档实例（手动 + 派生 / 魔灵 / 潜质 / 装备来源）：普通槽位的动态键已由收敛求值就地刷新，
        // 直接读取最终数值；纯 code 槽位（dynamicBuffs）收敛期不刷新，按共享上下文补算——
        // 派生条目（升华装备 / 天赋 / 队友来源）的展示值由此覆盖
        const converged = new Set(mainBuild.buffs)
        for (const buff of mainBuild.allBuffs ?? []) {
            if (!buff.hasDynamicAttr) continue
            if (converged.has(buff)) {
                result.displayBuffValues[displayBuffKey(buff.名称, buff.pt, buff.pid)] = buff.getProperties()
            } else {
                evaluate(buff.clone(), displayBuffKey(buff.名称, buff.pt, buff.pid))
            }
        }
        // 候选条目（数据基础值，覆盖率 1）：只刷含动态表达式的 BUFF，已选条目跳过（已按实例覆盖）。
        // 候选集合与视图 buffOptions 同一口径（isBuffSelectable + 魔灵 / 旧溯源条目剔除）：
        // 不可选的队友技能命名空间 BUFF 在主控上下文求值必失败（且控制台报错），不进展示值表。
        const selectCtx = createBuffSelectContext({
            charElm: mainBuild.char.属性,
            mainIds: [charId, settings.meleeWeapon, settings.rangedWeapon].filter((id): id is number => typeof id === "number" && id > 0),
            phantomIds: [
                charMap.get(settings.team1)?.id,
                charMap.get(settings.team2)?.id,
                typeof settings.team1Weapon === "number" ? settings.team1Weapon : undefined,
                typeof settings.team2Weapon === "number" ? settings.team2Weapon : undefined,
            ].filter((id): id is number => typeof id === "number"),
        })
        const selectedKeys = new Set(Object.keys(result.displayBuffValues))
        for (const data of buffMap.values()) {
            if (!Object.values(data.attr ?? {}).some(value => typeof value === "string")) continue
            if (isPetRelatedBuffName(data.名称) || isHiddenLegacyTraceBuff(data.名称)) continue
            if (!isBuffSelectable(data, selectCtx)) continue
            const key = displayBuffKey(data.名称)
            if (selectedKeys.has(key)) continue
            try {
                evaluate(new LeveledBuff(data, data.mx || 1), key)
            } catch {
                // 数据损坏的候选：跳过
            }
        }
    }

    // —— 自定义变量预览（目标面板悬浮示例值；函数定义路径会触发整轮收敛，必须留在 worker）——
    {
        const previewSide = (side: TranscendSlotGroup, build: CharBuild | null | undefined, variables: readonly [string, string][]) => {
            if (!build) return
            const rows = variables.filter(variable => variable[0] && variable[1])
            if (!rows.length) return
            // 逐行不再各自收敛：函数定义与普通表达式在原实现里都按「默认作用域」现算，
            // 这里共享同一份收敛结果逐行求值（表达式引用面板值时结果逐位一致）
            const sharedAttrs = build.calculateWeaponAttributes()
            // key 按变量名 + 表达式文本（内容键）：行号在草稿未提交 / 重排时会错位，内容键不受影响
            for (const variable of rows) {
                const key = `${side}:${variable[0]}|${variable[1]}`
                try {
                    const definition = build.parseCustomFunctionDefinition(variable[0])
                    let value: number
                    if (!definition) {
                        value = build.evaluateAST(variable[1], sharedAttrs)
                    } else {
                        const scope = new Map<string, number>()
                        definition.params.forEach((param, index) => scope.set(param, index + 1))
                        value = build.evaluateAST(variable[1], sharedAttrs, undefined, undefined, scope)
                    }
                    result.variablePreviews[key] = Number.isFinite(value) ? value : null
                } catch {
                    result.variablePreviews[key] = null
                }
            }
        }
        // 逐行不再各自收敛：与原缺省路径同一份「默认作用域」合并属性，预览值不变
        previewSide("main", mainBuild, settings.customVariables)
        previewSide("assist1", assistBuilds.assist1, settings.assist1.customVariables)
        previewSide("assist2", assistBuilds.assist2, settings.assist2.customVariables)
    }

    // —— 装备动态词缀（主控常驻 + 含动态词条的协战侧，合并序与页面一致：协战在前）——
    {
        const tables: GearDynamicValues[] = []
        for (const side of ["assist1", "assist2"] as const) {
            if (!gearGroupHasDynamicAffixes(getTranscendSideGearGroup(settings.transcend, side))) continue
            tables.push(collectGearDynamicValues(assistBuilds[side]))
        }
        tables.push(collectGearDynamicValues(mainBuild))
        result.gearDynamic = mergeGearDynamicValues(...tables)
    }

    // —— 协战面板：合并属性 + 装备槽武器面板 ——
    // 只在面板可见（探针激活侧）时计算：assist 页签从未打开时不必为每次设置变更付出收敛
    for (const side of ["assist1", "assist2"] as const) {
        if (!input.activeSides?.includes(side)) continue
        const build = assistBuilds[side]
        if (!build) continue
        const entry: { attributes: MergedAttrTable | null; weaponPanels: Partial<Record<"melee" | "ranged", PanelTable>> } = {
            attributes: null,
            weaponPanels: {},
        }
        try {
            entry.attributes = plainAttrs(build.calculateWeaponAttributes() as unknown as MergedAttrTable)
        } catch {
            entry.attributes = null
        }
        for (const key of ["melee", "ranged"] as const) {
            const weapon = key === "melee" ? build.meleeWeapon : build.rangedWeapon
            if (!weapon || weapon.isEmpty) continue
            try {
                const attrs = build.calculateWeaponAttributes(weapon)
                if (attrs.weapon) entry.weaponPanels[key] = { ...attrs.weapon } as PanelTable
            } catch {
                // 面板求值失败：缺席
            }
        }
        result.assists[side] = entry
    }

    // —— 属性来源探针（仅请求的激活侧）：与本包共享装配与基线，
    // 探针差值相对的就是面板当前显示的合并属性（独立通道的基线错位不存在）——
    for (const side of input.activeSides ?? []) {
        const build = side === "main" ? mainBuild : assistBuilds[side as AssistSide]
        if (!build) continue
        try {
            const baseline = (side === "main" ? result.main.attributes : result.assists[side as AssistSide]?.attributes) as
                | Record<string, number>
                | null
                | undefined
            if (!baseline) continue
            result.probes[side] = computeAttrProbes(build, baseline)
        } catch {
            // 探针失败：该侧缺席，tooltip 探针区为空
        }
    }

    return result
}

/**
 * 计算单侧的属性来源探针（动态 BUFF / 特效 code 差值 + 有效生命来源）。
 * 逐探针克隆构筑、移除单个来源后重算合并属性，差值即该来源的实际贡献；
 * 口径与 `BuildAttrPanel` 的 dynamicAttrSourceMap / effectCodeSourceMap / effectiveHpSources 逐点一致。
 * @param build 构筑实例
 * @param attributes 当前合并属性表（基准）
 * @returns 探针结果（纯数据）
 */
export function computeAttrProbes(build: CharBuild, attributes: Record<string, number>): AttrProbeResult {
    const epsilon = 1e-10
    const dynamic: Record<string, AttrProbeSource[]> = {}
    const effectCode: Record<string, AttrProbeSource[]> = {}
    const effectiveHp: EffectiveHpProbeSource[] = []

    const diffInto = (
        target: Record<string, AttrProbeSource[]>,
        label: string,
        meta: { id?: number; source?: import("@/data").Buff["source"] },
        attrsWithout: Record<string, number>
    ) => {
        for (const [attrKey, attrValue] of Object.entries(attributes)) {
            const withoutValue = attrsWithout[attrKey]
            if (typeof attrValue !== "number" || typeof withoutValue !== "number") continue
            const delta = attrValue - withoutValue
            if (Math.abs(delta) < epsilon) continue
            ;(target[attrKey] ??= []).push({
                sourceName: label,
                ...(meta.id !== undefined ? { id: meta.id } : {}),
                ...(meta.source ? { source: meta.source } : {}),
                value: delta,
            })
        }
    }

    const recalcWithout = (mutate: (clone: CharBuild) => void): Record<string, number> | undefined => {
        try {
            const clone = build.clone()
            mutate(clone)
            return clone.calculateWeaponAttributes() as unknown as Record<string, number>
        } catch {
            return undefined
        }
    }

    // 动态 BUFF：逐个移除后重算（与 dynamicAttrSourceMap 同口径，克隆条目逐项再克隆防共享实例串扰）
    build.dynamicBuffs.forEach((buff, buffIndex) => {
        const attrsWithout = recalcWithout(clone => {
            clone.dynamicBuffs = clone.dynamicBuffs.filter((_, index) => index !== buffIndex).map(item => item.clone())
        })
        if (attrsWithout) diffInto(dynamic, buff.名称, { id: buff.id, source: buff.source }, attrsWithout)
    })

    // 特效 code：逐个关闭后重算（与 effectCodeSourceMap 同口径）
    for (const target of collectProbeEffectCodeTargets(build)) {
        const attrsWithout = recalcWithout(clone => {
            target.disable(clone)
        })
        if (attrsWithout) diffInto(effectCode, target.label, { id: target.id }, attrsWithout)
    }

    // 有效生命来源：静态来源逐个移除后重算（与 effectiveHpSources 同口径）
    const total = attributes.有效生命
    if (typeof total === "number") {
        const hpEpsilon = 1e-9
        const pushHp = (type: EffectiveHpProbeSource["type"], name: string, without: number | undefined) => {
            if (typeof without !== "number" || without <= hpEpsilon) return
            const delta = total - without
            if (Math.abs(delta) < hpEpsilon) return
            effectiveHp.push({ type, name, value: delta / without })
        }
        const HP_INPUT_KEYS = ["生命", "护盾", "防御", "减伤", "固定生命"] as const
        const hasHpInput = (record: Record<string, unknown> | undefined | null): boolean => {
            if (!record) return false
            return HP_INPUT_KEYS.some(key => typeof record[key] === "number" && record[key] !== 0)
        }
        const zeroHpInputs = (record: Record<string, number>): Record<string, number> => {
            const copy = { ...record }
            for (const key of HP_INPUT_KEYS) {
                if (typeof copy[key] === "number") copy[key] = 0
            }
            return copy
        }
        if (build.resonanceGain) {
            pushHp(
                "resonance",
                "",
                recalcWithout(clone => {
                    clone.resonanceGain = 0
                })?.有效生命 as number | undefined
            )
        }
        if (hasHpInput(build.char.加成 as Record<string, unknown>)) {
            pushHp(
                "char",
                "",
                recalcWithout(clone => {
                    clone.char.加成 = zeroHpInputs({ ...(clone.char.加成 ?? {}) } as Record<string, number>) as never
                })?.有效生命 as number | undefined
            )
        }
        for (const [weapon, select] of [
            [build.meleeWeapon, (clone: CharBuild) => clone.meleeWeapon],
            [build.rangedWeapon, (clone: CharBuild) => clone.rangedWeapon],
        ] as const) {
            if (!hasHpInput(weapon as unknown as Record<string, unknown>) && !hasHpInput(weapon.buffProps)) continue
            pushHp(
                "weapon",
                weapon.名称,
                recalcWithout(clone => {
                    const targetWeapon = select(clone) as unknown as Record<string, unknown>
                    for (const key of HP_INPUT_KEYS) {
                        if (typeof targetWeapon[key] === "number") targetWeapon[key] = 0
                    }
                    select(clone).buffProps = zeroHpInputs({ ...select(clone).buffProps })
                })?.有效生命 as number | undefined
            )
        }
        if (build.auraMod && (hasHpInput(build.auraMod as unknown as Record<string, unknown>) || hasHpInput(build.auraMod.buffProps))) {
            pushHp(
                "mod",
                build.auraMod.名称,
                recalcWithout(clone => {
                    clone.auraMod = undefined
                })?.有效生命 as number | undefined
            )
        }
        const slots = [build.charMods, build.meleeMods, build.rangedMods, build.skillMods]
        slots.forEach((slot, slotIndex) => {
            slot.forEach((mod, modIndex) => {
                if (!mod) return
                if (!hasHpInput(mod as unknown as Record<string, unknown>) && !hasHpInput(mod.buffProps)) return
                pushHp(
                    "mod",
                    mod.名称,
                    recalcWithout(clone => {
                        const target = [clone.charMods, clone.meleeMods, clone.rangedMods, clone.skillMods][slotIndex]
                        target[modIndex] = null
                    })?.有效生命 as number | undefined
                )
            })
        })
        if (build.tempMod && (hasHpInput(build.tempMod as unknown as Record<string, unknown>) || hasHpInput(build.tempMod.buffProps))) {
            pushHp("mod", build.tempMod.名称, recalcWithout(() => {})?.有效生命 as number | undefined)
        }
        build.buffs.forEach((buff, buffIndex) => {
            if (!HP_INPUT_KEYS.some(key => buff.getAttrValue(key))) return
            pushHp(
                "buff",
                buff.名称,
                recalcWithout(clone => {
                    clone.buffs = clone.buffs.filter((_, index) => index !== buffIndex)
                })?.有效生命 as number | undefined
            )
        })
    }

    return { dynamic, effectCode, effectiveHp }
}

/** 特效 code 关闭目标（与 BuildAttrPanel.collectEffectCodeTargets 同口径） */
interface ProbeEffectCodeTarget {
    label: string
    id?: number
    disable: (build: CharBuild) => void
}

/**
 * 收集当前生效的特效 code 目标（动态 BUFF 之外、挂在 MOD / 武器实例上的 effect.data code）。
 * @param charBuild 当前构筑
 * @returns 各特效的展示名与关闭函数
 */
export function collectProbeEffectCodeTargets(charBuild: CharBuild): ProbeEffectCodeTarget[] {
    const targets: ProbeEffectCodeTarget[] = []
    const slots = [charBuild.charMods, charBuild.meleeMods, charBuild.rangedMods, charBuild.skillMods]
    const slotsOf = (build: CharBuild) => [build.charMods, build.meleeMods, build.rangedMods, build.skillMods]
    slots.forEach((slot, slotIndex) => {
        slot.forEach((mod, modIndex) => {
            const buff = mod?.buff
            if (!buff?.code || buff.等级 <= 0) return
            targets.push({
                label: buff.名称,
                id: buff.id,
                disable: target => {
                    const targetBuff = slotsOf(target)[slotIndex][modIndex]?.buff
                    if (targetBuff) targetBuff.code = ""
                },
            })
        })
    })
    const auraBuff = charBuild.auraMod?.buff
    if (auraBuff?.code && auraBuff.等级 > 0) {
        targets.push({
            label: auraBuff.名称,
            id: auraBuff.id,
            disable: target => {
                if (target.auraMod?.buff) target.auraMod.buff.code = ""
            },
        })
    }
    const weapons = [charBuild.meleeWeapon, charBuild.rangedWeapon] as const
    weapons.forEach((weapon, weaponIndex) => {
        const buff = weapon?.buff
        if (!buff?.code || buff.等级 <= 0 || !weapon.forgeEffective) return
        targets.push({
            label: buff.名称,
            id: buff.id,
            disable: target => {
                const targetWeapon = weaponIndex === 0 ? target.meleeWeapon : target.rangedWeapon
                if (targetWeapon?.buff) targetWeapon.buff.code = ""
            },
        })
    })
    return targets
}
