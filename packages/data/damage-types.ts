/**
 * DamageType 行为层：真实表数据 + 护盾/生命分摊纯函数。
 *
 * 数据来源：`dna-rework/decomp/lua-src/Datas/DamageType.lua`（15 行全量）。
 * 字段语义与证据等级见 `packages/data/tests/damage-types.test.ts` 与
 * `.docs/damage-truth-audit.md`；缺省 HpRate/ESRate 的 C++ 语义未实证，
 * 本模块使用文档化的保守默认（先盾后血），不代表游戏真值。
 */

/** DamageType 表的 15 个真实行键（按表内顺序） */
export const DAMAGE_TYPE_IDS = [
    "Dark",
    "Default",
    "EsDamage",
    "Fire",
    "HpConsume",
    "Light",
    "Psionic",
    "SaiqiHpConsume",
    "Slash",
    "Smash",
    "Spike",
    "Thunder",
    "TrueDamage",
    "Water",
    "Wind",
] as const

export type DamageTypeId = (typeof DAMAGE_TYPE_IDS)[number]

/** 命中后附加的 buff（表列 AdditionalBuff，结构体 {BuffId, LastTime}） */
export interface DamageTypeAdditionalBuff {
    readonly BuffId: number
    readonly LastTime: number
}

/**
 * 一行 DamageType 行为参数。
 *
 * 字段均为表列原名转 camelCase；缺省表示该行未写该列，不表示 false/0。
 * 【实证】= DamageType.lua 直接给出的值；【推断】= 由列名与护盾顺序规格推导。
 */
export interface DamageTypeProfile {
    readonly id: DamageTypeId
    /** 表列 HpRate：直接进入生命层的伤害份额【实证仅 Spike=0.5；缺省语义未知】 */
    readonly hpRate?: number
    /** 表列 ESRate：非生命份额中可被护盾吸收的比例【实证仅 Slash=1；缺省语义未知】 */
    readonly esRate?: number
    /** 表列 IgnoreHp：跳过生命层【实证 EsDamage】 */
    readonly ignoreHp?: boolean
    /** 表列 IgnoreEnergyShield：跳过护盾层【实证 TrueDamage/HpConsume/SaiqiHpConsume】 */
    readonly ignoreEnergyShield?: boolean
    /** 表列 IgnoreDamageRate：不吃增伤/减伤系数【实证 TrueDamage/HpConsume/SaiqiHpConsume】 */
    readonly ignoreDamageRate?: boolean
    /** 表列 IgnoreInvincible：穿透无敌【实证 HpConsume/SaiqiHpConsume】 */
    readonly ignoreInvincible?: boolean
    /** 表列 ShildCalPriority（保留原拼写）：盾血结算优先级，越小越先【实证全行 1/2/3】 */
    readonly shildCalPriority: number
    /**
     * 表列 CutToughnessRate：上游零消费者的死配置。
     * 1,078 个 effect 全部有显式削韧配置（grow 缩放后的 Value/BossValue），不存在伤害派生削韧。
     */
    readonly cutToughnessRate?: number
    /** 表列 CounterRate：反击率【实证仅 Psionic=1】 */
    readonly counterRate?: number
    /** 表列 WeaknessTypeID：1=Dark 2=Water 3=Fire 4=Thunder 5=Wind 6=Light 0=无【实证】 */
    readonly weaknessTypeId?: number
    /** 表列 AdditionalBuff：元素异常 buff【实证 101-106，LastTime=6】 */
    readonly additionalBuff?: DamageTypeAdditionalBuff
    /** 表列 ParticipationTrigger：参与随机额外效果判定【实证元素六行/物理三行/Psionic】 */
    readonly participationTrigger?: boolean
    /** 表列 DisablePassiveEffect：不触发被动【实证 HpConsume/TrueDamage】 */
    readonly disablePassiveEffect?: boolean
    /** 表列 DisableUIEffect：禁用 UI 表现【实证 HpConsume/SaiqiHpConsume】 */
    readonly disableUiEffect?: boolean
    /** 表列 DisableAddColor：禁用附加染色【实证 EsDamage/HpConsume/SaiqiHpConsume/TrueDamage】 */
    readonly disableAddColor?: boolean
}

const additionalBuff = (BuffId: number): DamageTypeAdditionalBuff => Object.freeze({ BuffId, LastTime: 6 })

/** DamageType.lua 全量 15 行（逐行照抄，未写列保持缺省） */
export const DAMAGE_TYPE_PROFILES: Readonly<Record<DamageTypeId, DamageTypeProfile>> = Object.freeze({
    Dark: {
        id: "Dark",
        shildCalPriority: 2,
        weaknessTypeId: 1,
        additionalBuff: additionalBuff(101),
        participationTrigger: true,
    },
    Default: {
        id: "Default",
        shildCalPriority: 2,
        weaknessTypeId: 0,
    },
    EsDamage: {
        id: "EsDamage",
        ignoreHp: true,
        shildCalPriority: 2,
        disableAddColor: true,
    },
    Fire: {
        id: "Fire",
        shildCalPriority: 2,
        weaknessTypeId: 3,
        additionalBuff: additionalBuff(103),
        participationTrigger: true,
    },
    HpConsume: {
        id: "HpConsume",
        shildCalPriority: 2,
        ignoreDamageRate: true,
        ignoreEnergyShield: true,
        ignoreInvincible: true,
        disablePassiveEffect: true,
        disableUiEffect: true,
        disableAddColor: true,
    },
    Light: {
        id: "Light",
        shildCalPriority: 2,
        weaknessTypeId: 6,
        additionalBuff: additionalBuff(106),
        participationTrigger: true,
    },
    Psionic: {
        id: "Psionic",
        shildCalPriority: 2,
        counterRate: 1,
        participationTrigger: true,
    },
    SaiqiHpConsume: {
        id: "SaiqiHpConsume",
        shildCalPriority: 2,
        ignoreDamageRate: true,
        ignoreEnergyShield: true,
        ignoreInvincible: true,
        disableUiEffect: true,
        disableAddColor: true,
    },
    Slash: {
        id: "Slash",
        shildCalPriority: 1,
        esRate: 1,
        participationTrigger: true,
    },
    Smash: {
        id: "Smash",
        shildCalPriority: 2,
        cutToughnessRate: 1,
        participationTrigger: true,
    },
    Spike: {
        id: "Spike",
        shildCalPriority: 3,
        hpRate: 0.5,
        participationTrigger: true,
    },
    Thunder: {
        id: "Thunder",
        shildCalPriority: 2,
        weaknessTypeId: 4,
        additionalBuff: additionalBuff(104),
        participationTrigger: true,
    },
    TrueDamage: {
        id: "TrueDamage",
        shildCalPriority: 2,
        ignoreDamageRate: true,
        ignoreEnergyShield: true,
        disablePassiveEffect: true,
        disableAddColor: true,
    },
    Water: {
        id: "Water",
        shildCalPriority: 2,
        weaknessTypeId: 2,
        additionalBuff: additionalBuff(102),
        participationTrigger: true,
    },
    Wind: {
        id: "Wind",
        shildCalPriority: 2,
        weaknessTypeId: 5,
        additionalBuff: additionalBuff(105),
        participationTrigger: true,
    },
})

/** 表内缺省 HpRate 的保守取值（假设：不直接穿生命） */
export const DEFAULT_DAMAGE_HP_RATE = 0
/** 表内缺省 ESRate 的保守取值（假设：剩余份额先由护盾吸收） */
export const DEFAULT_DAMAGE_ES_RATE = 1
/** ShildCalPriority 缺省值（全表除 Slash/Spike 外均为 2） */
export const DEFAULT_SHIELD_CAL_PRIORITY = 2

/** gen 伤害类型中文名 → DamageType 行键（切割=Slash 贯穿=Spike 震荡=Smash 灾厄=Psionic） */
export const DMG_TYPE_TO_DAMAGE_TYPE = {
    切割: "Slash",
    贯穿: "Spike",
    震荡: "Smash",
    灾厄: "Psionic",
} as const satisfies Record<string, DamageTypeId>

/**
 * 物理子类 → 主要结算层。直接由表字段推导【实证】：
 * Slash ESRate=1（护盾）、Spike HpRate=0.5（生命，仅一半份额）、Smash CutToughnessRate=1（韧性）。
 * tn 层是削韧量，不是伤害份额。
 */
export const PHYSICAL_DAMAGE_LAYER = {
    Slash: { type: "Slash", primaryLayer: "es" },
    Spike: { type: "Spike", primaryLayer: "hp" },
    Smash: { type: "Smash", primaryLayer: "tn" },
} as const satisfies Record<string, { type: DamageTypeId; primaryLayer: "hp" | "es" | "tn" }>

/**
 * 社区「触发倍率」的额外效果增量（1 = ×2，0.5 = ×1.5）。
 *
 * 来源是游戏内属性说明（ATTR_DESC_ATK_*），不是 DamageType 表字段；
 * Smash 的 ×2 作用于战姿削减，不是伤害，故 damageIncrement=0。
 * 该映射用于区分「实证表字段」与「社区口径」，不参与 resolveDamageLayers。
 */
export const PHYSICAL_TRIGGER_EFFECTS = {
    Slash: { condition: "es", damageIncrement: 1, toughnessIncrement: 0 },
    Spike: { condition: "hp", damageIncrement: 0.5, toughnessIncrement: 0 },
    Smash: { condition: "tn", damageIncrement: 0, toughnessIncrement: 1 },
    Psionic: { condition: "attribute", damageIncrement: 1, toughnessIncrement: 0 },
} as const satisfies Record<string, { condition: "hp" | "es" | "tn" | "attribute"; damageIncrement: number; toughnessIncrement: number }>

/** 类型标志的布尔化视图 */
export interface DamageTypeFlags {
    readonly ignoreHp: boolean
    readonly ignoreEnergyShield: boolean
    readonly ignoreDamageRate: boolean
    readonly ignoreInvincible: boolean
}

/** 取一行 profile；未知行键回退 Default（不抛错，便于数据热更新） */
export function getDamageTypeProfile(type: DamageTypeId): DamageTypeProfile {
    return DAMAGE_TYPE_PROFILES[type] ?? DAMAGE_TYPE_PROFILES.Default
}

/** 取类型的布尔标志（缺省视为 false） */
export function damageTypeFlags(type: DamageTypeId): DamageTypeFlags {
    const profile = getDamageTypeProfile(type)
    return {
        ignoreHp: profile.ignoreHp ?? false,
        ignoreEnergyShield: profile.ignoreEnergyShield ?? false,
        ignoreDamageRate: profile.ignoreDamageRate ?? false,
        ignoreInvincible: profile.ignoreInvincible ?? false,
    }
}

/** 取护盾结算优先级；越小越先（Slash=1 < 常规=2 < Spike=3） */
export function shieldCalPriorityOf(type: DamageTypeId): number {
    return getDamageTypeProfile(type).shildCalPriority ?? DEFAULT_SHIELD_CAL_PRIORITY
}

/** 按 ShildCalPriority 升序返回新数组；同优先级保持输入顺序 */
export function sortByShieldCalPriority(types: readonly DamageTypeId[]): DamageTypeId[] {
    return [...types].sort((left, right) => shieldCalPriorityOf(left) - shieldCalPriorityOf(right))
}

/** 取表列削韧率；上游零消费者，仅用于保留表值 */
export function cutToughnessRate(type: DamageTypeId): number {
    return getDamageTypeProfile(type).cutToughnessRate ?? 0
}

/** 正数 half-up 取整（±0.5 口径）；负值按 0 处理 */
export function roundHalfUp(value: number): number {
    return Math.floor(Math.max(0, value) + 0.5)
}

/** 目标当前三层状态；hp/es/overShield 为池余量，tn 仅供后续削韧接口使用 */
export interface DamageTargetLayers {
    readonly hp: number
    readonly es: number
    readonly overShield: number
    /** 韧性余量；本函数不修改，也不做破韧状态机 */
    readonly tn?: number
    /** 无敌状态；仅 IgnoreInvincible 类型可穿透 */
    readonly invincible?: boolean
}

/** 单类型伤害的分层结果；不修改入参 target */
export interface DamageLayerAllocation {
    readonly type: DamageTypeId
    /** 参与结算的总量（已按 half-up 取整） */
    readonly amount: number
    /** 直接进入生命层的伤害（IgnoreHp 时为 0） */
    readonly hpDamage: number
    /** 对护盾（ES）的消耗 */
    readonly esDamage: number
    /** 对超限护盾（OverShield）的消耗 */
    readonly overShieldDamage: number
    /** IgnoreHp 导致未能落地、被丢弃的份额；普通类型为 0 */
    readonly unabsorbed: number
    /** 是否因无敌被完全拦截 */
    readonly blocked: boolean
    /** 类型忽略增伤/减伤：调用方应在乘区阶段跳过 */
    readonly damageRateIgnored: boolean
    /** 结算后的池余量（便于多类型按优先级串行调用） */
    readonly remaining: {
        readonly hp: number
        readonly es: number
        readonly overShield: number
    }
}

/**
 * 按 DamageType 行为把一次伤害分摊到 OverShield → ES → HP。
 *
 * 实证口径：护盾顺序 OverShield 先、ES 后，份额按 half-up 取整（IDA-SynthRules §3）。
 * 假设（未实证）：缺省 hpRate=0 / esRate=1（先盾后血）；IgnoreEnergyShield 解释为跳过全部护盾池；
 * 表列 HpRate/ESRate 的精确分配式仍待 IDA FDamage_Shield 深挖。
 */
export function resolveDamageLayers(type: DamageTypeId, amount: number, target: DamageTargetLayers): DamageLayerAllocation {
    const profile = getDamageTypeProfile(type)
    const flags = damageTypeFlags(type)
    const total = roundHalfUp(amount)
    const remaining = {
        hp: Math.max(0, target.hp),
        es: Math.max(0, target.es),
        overShield: Math.max(0, target.overShield),
    }
    const empty = {
        type,
        amount: total,
        hpDamage: 0,
        esDamage: 0,
        overShieldDamage: 0,
        unabsorbed: 0,
        blocked: false,
        damageRateIgnored: flags.ignoreDamageRate,
        remaining,
    }

    if (total === 0) return empty
    if (target.invincible && !flags.ignoreInvincible) return { ...empty, blocked: true }

    const hpRate = Math.max(0, Math.min(1, profile.hpRate ?? DEFAULT_DAMAGE_HP_RATE))
    const esRate = Math.max(0, Math.min(1, profile.esRate ?? DEFAULT_DAMAGE_ES_RATE))
    const hpDirect = Math.min(total, roundHalfUp(total * hpRate))
    const shieldBudget = Math.min(total - hpDirect, roundHalfUp((total - hpDirect) * esRate))
    const hpResidual = total - hpDirect - shieldBudget

    let poolRemaining = shieldBudget
    let overShieldDamage = 0
    let esDamage = 0
    // IgnoreEnergyShield 只有一个标志位；按表语义解释为跳过整个护盾阶段（含 OverShield）。
    if (!flags.ignoreEnergyShield) {
        overShieldDamage = Math.min(remaining.overShield, poolRemaining)
        poolRemaining -= overShieldDamage
        esDamage = Math.min(remaining.es, poolRemaining)
        poolRemaining -= esDamage
    }

    const hpDamage = flags.ignoreHp ? 0 : hpDirect + hpResidual + poolRemaining
    const unabsorbed = flags.ignoreHp ? hpDirect + hpResidual + poolRemaining : 0

    return {
        type,
        amount: total,
        hpDamage,
        esDamage,
        overShieldDamage,
        unabsorbed,
        blocked: false,
        damageRateIgnored: flags.ignoreDamageRate,
        remaining: {
            hp: Math.max(0, remaining.hp - hpDamage),
            es: Math.max(0, remaining.es - esDamage),
            overShield: Math.max(0, remaining.overShield - overShieldDamage),
        },
    }
}
