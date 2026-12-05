import { CharBuild, type LeveledWeapon } from "@/data"
import { ADDITIONAL_DAMAGE_ELEMENT_KEYS, additionalDamageSourceKeys, LEGACY_ADDITIONAL_DAMAGE_KEY } from "@/data/leveled/additionalDamage"

/** 武器作用域下不参与 BUFF 与武器效果汇总的裸属性字段（与 CharBuild.getTotalBonus 的显式排除一致）。 */
const BARE_SCOPE_EXCLUDED = new Set(["攻击", "增伤"])

/**
 * 读取来源对象上若干字段的合计（追伤折叠别名按同一贡献合并为一行）。
 * @param record 来源对象的数值记录
 * @param fields 字段名列表
 * @returns 非零字段的合计；全部缺失/为零时返回 0
 */
function sumFields(record: Record<string, unknown> | undefined, fields: string[]): number {
    if (!record) return 0
    let sum = 0
    for (const field of fields) {
        const value = record[field]
        if (typeof value === "number") sum += value
    }
    return sum
}

/** 武器属性行的加成来源条目。 */
export interface WeaponAttrSource {
    /** 来源名称：角色名 / 武器名 / MOD 名 / BUFF 名 */
    name: string
    /** 来源贡献值，与属性面板同量纲（百分比类属性为小数） */
    value: number
    /** 是否乘法乘区来源（武器攻击桶1：`基础攻击` 词缀键 / `物理` / `<伤害类型>攻击`，与桶2 精确 ATK 异桶连乘）：展示时带 (*) 标识 */
    mul?: boolean
}

/** 武器属性在某作用域下的来源字段候选。 */
export interface WeaponAttrFieldCandidate {
    /** 来源对象上的字段名（如 近战触发 / 触发） */
    field: string
    /** 该字段参与结算的武器作用域（近战 / 远程 / 同律近战 / 同律远程） */
    scope: string
    /** 是否纳入 MOD 加成：同律前缀降级只作用于 BUFF 与武器效果，MOD 不随降级穿透 */
    includeMods: boolean
}

/** 构造字段候选时的面板来源选项。 */
export interface WeaponAttrCandidateOptions {
    /** 当前面板是否非继承型同律武器面板（不读取 `普通*`）；继承型同律面板为普通面板口径，传 false */
    isSkillWeaponPanel?: boolean
}

/**
 * 构造武器属性的来源字段候选，顺序与 CharBuild.calculateWeaponAttributes 的属性查询一致：
 * ① 武器作用域前缀字段（近战触发）→ ② 无前缀字段（触发）→ ③ 普通面板专属字段（普通近战触发）
 * → ④ 同律武器的下位作用域字段（近战触发）。
 * 其中 ③ 作用于普通近战/远程面板与继承型同律面板，非继承的同律面板不读取；
 * ④ 由同律武器的「前缀降级」而来，只覆盖 BUFF 与武器效果：近战/远程槽位 MOD 不随降级穿透到同律武器。
 * @param key 武器属性键名（如 触发）
 * @param scope 参与结算的武器类型前缀（近战 / 远程 / 同律近战 / 同律远程）
 * @param opts.isSkillWeaponPanel 当前面板是否非继承型同律武器面板
 * @returns 字段候选列表
 */
export function getWeaponAttrFieldCandidates(key: string, scope: string, opts?: WeaponAttrCandidateOptions): WeaponAttrFieldCandidate[] {
    const candidates: WeaponAttrFieldCandidate[] = [
        { field: `${scope}${key}`, scope, includeMods: true },
        { field: key, scope, includeMods: true },
    ]
    // 普通近战/远程专属前缀：只在普通面板计入（继承型同律面板同为普通面板），非继承的同律面板绝不读取
    const isOrdinaryScope = scope === "近战" || scope === "远程"
    if (isOrdinaryScope && !opts?.isSkillWeaponPanel) {
        candidates.push({ field: `普通${scope}${key}`, scope, includeMods: true })
    }
    // 同律前缀降级：同律近战 → 近战、同律远程 → 远程
    if (scope.startsWith("同律")) {
        const lowerScope = scope.slice("同律".length)
        candidates.push({ field: `${lowerScope}${key}`, scope: lowerScope, includeMods: false })
    }
    return candidates
}

/**
 * 武器攻击桶1 词缀键（`基础攻击`）的来源字段候选：与 `getWeaponAttrFieldCandidates` 同构，
 * 但没有裸键档位——裸 `基础攻击` 是武器基础攻击平值词条的同名键，不参与加成结算。
 * @param scope 参与结算的武器类型前缀（近战 / 远程 / 同律近战 / 同律远程）
 * @param opts.isSkillWeaponPanel 当前面板是否非继承型同律武器面板
 * @returns 字段候选列表
 */
export function getWeaponBaseAttackFieldCandidates(scope: string, opts?: WeaponAttrCandidateOptions): WeaponAttrFieldCandidate[] {
    const candidates: WeaponAttrFieldCandidate[] = [{ field: `${scope}基础攻击`, scope, includeMods: true }]
    const isOrdinaryScope = scope === "近战" || scope === "远程"
    if (isOrdinaryScope && !opts?.isSkillWeaponPanel) {
        candidates.push({ field: `普通${scope}基础攻击`, scope, includeMods: true })
    }
    if (scope.startsWith("同律")) {
        const lowerScope = scope.slice("同律".length)
        candidates.push({ field: `${lowerScope}基础攻击`, scope: lowerScope, includeMods: false })
    }
    return candidates
}

/**
 * 取某个武器作用域对应的武器槽位。
 * 同律槽位不读取「武器自身词条」（同律武器自身字段不参与前缀查询），返回 undefined。
 * @param build 构筑
 * @param scope 字段作用域
 * @returns 对应槽位的武器
 */
function scopedWeaponOf(build: CharBuild, scope: string): LeveledWeapon | undefined {
    if (scope === "近战") return build.meleeWeapon
    if (scope === "远程") return build.rangedWeapon
    return undefined
}

/**
 * 取面板武器的伤害类型攻击键列表（桶1 内的分型加成键）：泛化 `物理`（旧口径兜底）+ `<伤害类型>攻击` 具体口径，
 * 与 CharBuild.calculateWeaponAttributes 的桶1 求值同口径。
 * 近战/远程面板取槽位武器（继承型同律面板同槽位武器即被继承武器），非继承同律面板取同律武器。
 * @param build 构筑
 * @param scope 面板武器作用域
 * @returns 参与桶1 汇总的字段名列表
 */
function physicalAttackKeys(build: CharBuild, scope: string): string[] {
    const panelWeapon = scopedWeaponOf(build, scope) ?? (scope.startsWith("同律") ? build.skillWeapon : undefined)
    const damageType = panelWeapon?.伤害类型
    return damageType ? ["物理", `${damageType}攻击`] : ["物理"]
}

/**
 * 汇总武器属性行的加成来源，口径与 CharBuild.calculateWeaponAttributes 保持一致：
 * 覆盖「近战触发」这类带武器作用域前缀的字段，并包含同律武器由下位作用域降级来的来源。
 * 「攻击」行额外收集桶1（独立乘区）来源：升华「基础攻击力」词缀键（`基础攻击` 作用域链）与
 * `物理`/`<伤害类型>攻击` 分型键，均带 mul 标记（展示层 (*) 标识）。
 * 不含 code 型动态 BUFF 的差值来源与「MOD属性」转化来源，这两类由展示层单独处理。
 * @param build 构筑
 * @param scope 参与结算的武器类型前缀（近战 / 远程 / 同律近战 / 同律远程）
 * @param key 武器属性键名
 * @param opts.isSkillWeaponPanel 当前面板是否同律武器面板
 * @returns 来源列表，顺序为 角色加成 → 武器词条 → 武器效果 → MOD → MOD 效果（@ 属性） → BUFF
 */
export function collectWeaponAttrSources(
    build: CharBuild,
    scope: string,
    key: string,
    opts?: WeaponAttrCandidateOptions
): WeaponAttrSource[] {
    // 聚合「追加伤害」是只读 Σ：直查不到任何来源，改按六元素分量逐键收集后按来源名合并；
    // `自属性追伤` 的别名词条已随分量行收集（角色元素行内），不重复计入
    if (key === LEGACY_ADDITIONAL_DAMAGE_KEY) {
        const merged = new Map<string, number>()
        for (const component of ADDITIONAL_DAMAGE_ELEMENT_KEYS) {
            for (const source of collectWeaponAttrSources(build, scope, component, opts)) {
                merged.set(source.name, (merged.get(source.name) ?? 0) + source.value)
            }
        }
        return [...merged.entries()].filter(([, value]) => value !== 0).map(([name, value]) => ({ name, value }))
    }
    const charElement = build.char.属性

    // 追伤分量是角色作用域属性：面板按 `getTotalBonus(key, "角色")` 裸键汇总，不走武器作用域前缀，
    // 且 MOD 加成按 `modsAll` 计入（全槽位，不分作用域）。来源收集必须与求值同口径，
    // 否则角色槽 / 任意槽 MOD 的元素追伤词条永远显示不出来。
    if ((ADDITIONAL_DAMAGE_ELEMENT_KEYS as readonly string[]).includes(key)) {
        // `自属性追伤` 别名词条的逆映射展开由数据层统一口径（角色元素行追加别名键）
        const fields = additionalDamageSourceKeys(key, charElement)
        const sources: WeaponAttrSource[] = []
        const push = (name: string, value: number) => {
            if (value === 0) return
            sources.push({ name, value })
        }
        push(build.char.名称, sumFields(build.char.加成, fields))
        for (const weapon of [build.meleeWeapon, build.rangedWeapon]) {
            if (!build.isWeaponForgeEffective(weapon)) continue
            push(weapon.名称, sumFields(weapon as unknown as Record<string, unknown>, fields))
        }
        for (const weapon of [build.meleeWeapon, build.rangedWeapon]) {
            push(weapon.名称, sumFields(weapon.buffProps, fields))
        }
        for (const mod of build.mods) {
            // MOD 追伤词条按求值口径只有角色类型生效（attrAllowCharToWeapon 不含追伤键，
            // 近战/远程类型的词条读不进面板，同律槽同口径；不生效的词条不作来源）
            if (mod.attrType !== "角色") continue
            push(mod.名称, sumFields(mod.addAttr, fields))
        }
        for (const mod of build.mods) {
            push(mod.名称, sumFields(mod.buffProps, fields))
        }
        for (const buff of build.buffs) {
            push(buff.名称, sumFields(buff.values, fields))
        }
        return sources
    }
    const sources: WeaponAttrSource[] = []
    const candidates = getWeaponAttrFieldCandidates(key, scope, opts)
    // 「攻击」行的桶1（独立乘区）来源分两路：`基础攻击` 词缀键走作用域链（与普通候选同构、
    // 含同律降级与 `普通*` 档位，但没有裸键），`物理`/`<伤害类型>攻击` 分型键无作用域前缀变体
    // （BUFF/效果层本就全作用域生效，MOD 只认自身槽位），均带 mul 供展示层 (*) 标识。
    const mulCandidates = key === "攻击" ? getWeaponBaseAttackFieldCandidates(scope, opts) : []
    const mulKeys = key === "攻击" ? physicalAttackKeys(build, scope) : []

    /** 记录一条非零来源：值为 0 的字段对面板没有贡献，不进明细。 */
    const push = (name: string, value: number) => {
        if (value === 0) return
        sources.push({ name, value })
    }

    /** 记录一条非零乘法乘区来源（桶1：`基础攻击` 词缀键 / `物理` / `<伤害类型>攻击`）。 */
    const pushMul = (name: string, value: number) => {
        if (value === 0) return
        sources.push({ name, value, mul: true })
    }

    // 角色自带加成：武器作用域下只排除裸「攻击」字段，带前缀的「近战攻击」仍参与
    for (const candidate of candidates) {
        if (candidate.field === "攻击") continue
        push(build.char.名称, sumFields(build.char.加成, [candidate.field]))
    }
    // 桶1 词缀键同理按字段参与；分型乘区键无作用域门槛：角色加成在任意武器面板生效（attribute ≠ 裸「攻击」）
    for (const candidate of mulCandidates) {
        pushMul(build.char.名称, sumFields(build.char.加成, [candidate.field]))
    }
    if (mulKeys.length) pushMul(build.char.名称, sumFields(build.char.加成, mulKeys))

    // 武器自身词条：只读取与候选字段作用域同槽位的武器（跨作用域武器不参与），裸「攻击」由基础攻击承担
    for (const candidate of candidates) {
        if (candidate.field === "攻击") continue
        const weapon = scopedWeaponOf(build, candidate.scope)
        if (!weapon || !build.isWeaponForgeEffective(weapon)) continue
        push(weapon.名称, sumFields(weapon as unknown as Record<string, unknown>, [candidate.field]))
    }
    // 桶1 词缀键同口径按槽位读取
    for (const candidate of mulCandidates) {
        const weapon = scopedWeaponOf(build, candidate.scope)
        if (!weapon || !build.isWeaponForgeEffective(weapon)) continue
        pushMul(weapon.名称, sumFields(weapon as unknown as Record<string, unknown>, [candidate.field]))
    }
    // 分型乘区同样只认面板同槽位武器（近战/远程面板；同律面板武器词条不参与）
    if (mulKeys.length) {
        const weapon = scopedWeaponOf(build, scope)
        if (weapon && build.isWeaponForgeEffective(weapon))
            pushMul(weapon.名称, sumFields(weapon as unknown as Record<string, unknown>, mulKeys))
    }

    // 武器效果（熔炼 BUFF）：两把武器的效果都对任意武器生效，仅裸「攻击」「增伤」字段除外
    for (const candidate of candidates) {
        if (BARE_SCOPE_EXCLUDED.has(candidate.field)) continue
        for (const weapon of [build.meleeWeapon, build.rangedWeapon]) {
            push(weapon.名称, sumFields(weapon.buffProps, [candidate.field]))
        }
    }
    // 桶1 键非裸「攻击」「增伤」：武器效果层全作用域生效
    for (const candidate of mulCandidates) {
        for (const weapon of [build.meleeWeapon, build.rangedWeapon]) {
            pushMul(weapon.名称, sumFields(weapon.buffProps, [candidate.field]))
        }
    }
    if (mulKeys.length) {
        for (const weapon of [build.meleeWeapon, build.rangedWeapon]) {
            pushMul(weapon.名称, sumFields(weapon.buffProps, mulKeys))
        }
    }

    // MOD：只统计与候选字段作用域一致的槽位；跨作用域穿透仅对 attrAllowCharToWeapon 中的属性开放，
    // 同律降级候选（includeMods 为 false）不纳入 MOD
    for (const candidate of candidates) {
        if (!candidate.includeMods) continue
        const allowCrossScope = CharBuild.attrAllowCharToWeapon.has(candidate.field)
        for (const mod of build.mods) {
            if (mod.attrType !== candidate.scope && !(allowCrossScope && mod.attrType === "角色")) continue
            push(mod.名称, sumFields(mod.addAttr, [candidate.field]))
        }
    }
    // 桶1 词缀键同口径：不在穿透白名单中，MOD 只认自身槽位
    for (const candidate of mulCandidates) {
        if (!candidate.includeMods) continue
        const allowCrossScope = CharBuild.attrAllowCharToWeapon.has(candidate.field)
        for (const mod of build.mods) {
            if (mod.attrType !== candidate.scope && !(allowCrossScope && mod.attrType === "角色")) continue
            pushMul(mod.名称, sumFields(mod.addAttr, [candidate.field]))
        }
    }
    // 分型乘区键不在 attrAllowCharToWeapon 中：MOD 只认自身槽位（同 attrType），与求值口径一致
    if (mulKeys.length) {
        for (const mod of build.mods) {
            if (mod.attrType !== scope) continue
            pushMul(mod.名称, sumFields(mod.addAttr, mulKeys))
        }
    }

    // MOD 效果层（特效中以 @ 前缀声明的属性，见 LeveledMod.buffProps）：口径与 BUFF 一致，
    // 不受 MOD 槽位作用域限制（如远程槽 MOD 的近战增伤），也不随同律降级候选被排除
    for (const candidate of candidates) {
        if (BARE_SCOPE_EXCLUDED.has(candidate.field)) continue
        for (const mod of build.mods) {
            push(mod.名称, sumFields(mod.buffProps, [candidate.field]))
        }
    }
    // 桶1 键非裸「攻击」「增伤」：MOD 效果层全作用域生效
    for (const candidate of mulCandidates) {
        for (const mod of build.mods) {
            pushMul(mod.名称, sumFields(mod.buffProps, [candidate.field]))
        }
    }
    if (mulKeys.length) {
        for (const mod of build.mods) {
            pushMul(mod.名称, sumFields(mod.buffProps, mulKeys))
        }
    }

    // BUFF：字段自带作用域前缀时必须与候选字段作用域一致；裸「攻击」「增伤」字段不进入武器面板
    for (const candidate of candidates) {
        if (BARE_SCOPE_EXCLUDED.has(candidate.field)) continue
        for (const buff of build.buffs) {
            push(buff.名称, sumFields(buff.values, [candidate.field]))
        }
    }
    // 桶1 键非裸「攻击」「增伤」：BUFF 全作用域生效
    for (const candidate of mulCandidates) {
        for (const buff of build.buffs) {
            pushMul(buff.名称, sumFields(buff.values, [candidate.field]))
        }
    }
    if (mulKeys.length) {
        for (const buff of build.buffs) {
            pushMul(buff.名称, sumFields(buff.values, mulKeys))
        }
    }

    return sources
}
