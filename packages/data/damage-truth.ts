/**
 * IDA / Lua 实证的伤害公式纯函数。
 *
 * 这些函数只描述权威端单次数值口径：计算器主链仍输出期望浮点，
 * 展示区间与 int64 定稿不污染期望值。
 */

/** 防御系数：K = clamp(攻方等级 - min(守方等级,80), -20,0)×10+300；coef = K/(K+DefEff) */
export function calculateDefenceCoef(attackerLevel: number, targetLevel: number, targetDef: number, ignoreDefenceAccum = 0): number {
    const levelDiff = Math.max(-20, Math.min(0, attackerLevel - Math.min(targetLevel, 80)))
    const k = levelDiff * 10 + 300
    const effectiveDef = Math.max(0, targetDef) * Math.max(0, Math.min(1, 1 - ignoreDefenceAccum))
    return k / (k + effectiveDef)
}

/** stage#9 LevelReduce：社区 >=200 级数值，保留原行为，作为独立乘区而非防御系数的一部分 */
export function calculateLevelReduceRate(enemyLevel: number): number {
    return enemyLevel < 200 ? 1 : 1 / (1 + (enemyLevel - 190) * 0.05)
}

/** stage#13 Defence 与 stage#9 LevelReduce 分离后组合，保持旧输出不变 */
export function calculateDamageReductionMultiplier(coef: number, levelReduceRate: number): number {
    return Math.max(0, Math.min(1, coef * levelReduceRate))
}

/** UCrit::CalcCritRate：倍率下限 0 */
export function calculateCritRateMult(level: number, critDamage: number): number {
    return Math.max(0, level * (critDamage - 1) + 1)
}

/** UCrit::GetCritLevel 的期望级数与暴击倍率期望 */
export function calculateCritExpectedMult(critRate: number, critDamage: number): number {
    return 1 + critRate * (critDamage - 1)
}

/** stage#2 HyperTriggerRate 六参公式；x1/x2 为近/远程触发概率，x3 为 MaxTriggerProbability */
export function calculateHyperTriggerRate(
    base: number,
    meleeTriggerProbability: number,
    rangedTriggerProbability: number,
    maxTriggerProbability: number,
    meleeConvertRate: number,
    rangedConvertRate: number
): number {
    return (
        base +
        Math.max(0, meleeTriggerProbability - maxTriggerProbability) * meleeConvertRate +
        Math.max(0, rangedTriggerProbability - maxTriggerProbability) * rangedConvertRate
    )
}

/** stage#4 连击计数静态表 {1,2,3,5,9} */
export function heavyAttackComboRate(comboCount: number): number {
    const rates = [1, 2, 3, 5, 9]
    const index = Math.max(0, Math.min(4, Math.trunc(comboCount)))
    return rates[index]
}

/** FRateStruct::CalFinalValue 的向零截断量化：0<|v|<=1 捕捉为 1 */
export function quantizeDamage(value: number): number {
    const truncated = Math.trunc(value)
    return value > 1 || value === 0 ? truncated : 1
}

/** 权威端终值：逐类型浮点结算、stage#12 量化旁路、上限压缩、bonus、round-half-up */
export function calculateFinalDamage(input: {
    baseValues: number[]
    multipliers: number[]
    cap?: number
    capBase?: number
    bonusFixed?: number
    bonusRate?: number
}): number {
    const perType = input.baseValues.map((base, i) => base * (input.multipliers[i] ?? 1))
    const cap = input.cap ?? 0
    const capBase = input.capBase ?? 0
    const capValue = cap * capBase
    let sum = perType.reduce((total, value) => total + value, 0)
    if (cap !== 0 && capValue < sum) {
        const ratio = sum > 0 ? capValue / sum : 0
        for (let i = 0; i < perType.length; i++) perType[i] *= ratio
        sum = capValue
    }
    const bonusRate = 1 + (input.bonusRate ?? 0)
    return Math.floor(sum * bonusRate + 0.5) + (input.bonusFixed ?? 0)
}

/** 单盾池的先盾后血拆分；HP 溢出份额由调用方按破盾后口径另行结算 */
export function splitShieldDamage(damage: number, currentShield: number): { shieldDamage: number; overflow: number } {
    const shieldDamage = Math.min(Math.max(0, damage), Math.max(0, currentShield))
    return { shieldDamage, overflow: Math.max(0, damage) - shieldDamage }
}
