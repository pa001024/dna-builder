/**
 * 溯源结构化效果表：无法由 `{角色名}{N}溯` 手写 BUFF 直接表达的条目。
 *
 * 溯源数值的第一来源是 buff 表本身：根源 N 的效果按固定键 `{角色名}{N}溯` 匹配手写
 * BUFF，属性 / 层数上限（mx）/ 作用范围（`条件.队友`）直接复用，不重复建模。
 * 技能等级是固定模式（第 3 根源 战技+2/被动+1、第 5 根源 终结技+2/被动+1，全角色一致），
 * 由引擎直接产出 `E技能等级` / `Q技能等级` / `P技能等级` 属性键。
 * 本表只收固定键无法覆盖的内容（精确条目与同根源手写条目冲突时以本表为准）：
 * - 菲娜机制建模：手写条目数值已失真（固定层数 / 固定触发数），按层数上下文与规则重写；
 * - code 脚本（黎瑟·浴火 2）：脚本不入结构化表，按叠加属性池口径重写为表达式；
 * - 达芙涅团队增伤（1 / 6 根源）：游戏内无逐根源手写条目，按原文建模到各根源。
 *
 * 所有角色走同一条精确表 + 手写 BUFF 合并管线，无角色特例分支。
 * 技能等级一律写 `E技能等级` / `Q技能等级` / `P技能等级` 属性键（不随等级 / 覆盖率缩放，
 * 半个技能等级不存在）；其余数值属性按根源等级 × 覆盖率缩放；表达式属性不按等级缩放（自带量纲），
 * 但乘覆盖率（与 BUFF `applyAttr` 口径一致）。
 */

/** 溯源作用目标 */
export type TraceTarget = "self" | "all-teammates" | "other-teammates" | "enemy"

/** 层数上限定义：默认层数 + 指定根源开启后的层数 */
export interface TraceLayerDef {
    default: number
    withGrade?: { grade: number; layers: number }[]
}

/**
 * 单条溯源效果。`target` 缺省为 `self`；手写条目派生的效果按 `条件.队友` 推导，
 * 仅无法推导的精确条目（菲娜机制建模、达芙涅合并条目拆分）才显式声明。
 */
export interface TraceEffect {
    charId: number
    grade: number
    /** 展示名（游戏原文或本地建模名） */
    name: string
    target?: TraceTarget
    /** 属性表（与 BUFF `attr` 同口径）：数字为每层数值；数组为各等级绝对值；字符串支持 `{层数}` 占位符或技能字段表达式 */
    attrs?: Record<string, number | number[] | string>
    /** 层数定义（如 2 溯把梦笔生花上限 30→45） */
    layers?: TraceLayerDef
    /** 可叠加层数上限（等级输入范围 1..mx）；缺省 1 表示无等级控件 */
    mx?: number
    /** 目标侧必须持有该手动 BUFF 时才注入 */
    requiresBuff?: string
    /** 数值条件规则：命中后覆盖受益侧同名手动 BUFF 的字段（不产生增量 BUFF） */
    rules?: TraceBuffRule[]
    note?: string
    /** 明确未建模的子效果 */
    unmodeled?: boolean
}

/**
 * 溯源规则：受益侧持有 `target` 手动 BUFF 时，用 `attrs` 覆盖其同名字段。
 * 规则归属 `grade`：该根源开启时生效、关闭时整条失效（激活就是逐根源开关，
 * 不存在「根源数 ≥ N」的累积口径）。
 */
export interface TraceBuffRule {
    charId: number
    /** 规则归属根源（关闭时整条失效） */
    grade: number
    /** 目标手动 BUFF 名称（按受益侧查找） */
    target: string
    /** 命中后覆盖目标 BUFF 的同名字段（数字或技能字段表达式） */
    attrs: Record<string, number | string>
    /** 规则作用范围（同 `TraceEffect.target`），缺省 `all-teammates` */
    scope?: TraceTarget
    note?: string
}

/** 精确建模的溯源效果（charId → 效果列表） */
export const traceEffectData: Record<number, TraceEffect[]> = {
    1801: [
        {
            charId: 1801,
            grade: 1,
            name: "全属性穿透",
            target: "all-teammates",
            requiresBuff: "菲娜Q",
            // 每种非零元素追伤 +6%：追伤按「角色」聚合口径各面板一致，读面板派生计数 `追伤种类` 即可
            attrs: { 属性穿透: "0.06*近战::追伤种类!" },
            note:
                "每种非零元素追伤 +6%，按受益侧面板派生计数 `追伤种类` 动态求值" +
                "（菲娜Q 四元素为基线 24%；菲娜被动光追伤、武器/词条追伤等额外种数同样计入）；无 Q 追伤目标时不注入",
        },
        {
            charId: 1801,
            grade: 2,
            name: "梦笔生花层数上限 30→45",
            layers: { default: 30, withGrade: [{ grade: 2, layers: 45 }] },
            note: "层数上限提高；影响 4 溯与被动公式（未建模：E 额外叠层 / 领域每秒叠层）",
            unmodeled: true,
        },
        {
            charId: 1801,
            grade: 2,
            name: "被动层数联动（数值条件覆盖）",
            rules: [
                {
                    charId: 1801,
                    grade: 2,
                    target: "菲娜被动(团队)",
                    scope: "all-teammates",
                    attrs: { 增伤: 0.45 },
                    note: "2 溯源：梦笔生花 30→45 层，团队增伤 45%",
                },
                {
                    charId: 1801,
                    grade: 2,
                    target: "菲娜被动(自身)",
                    scope: "self",
                    attrs: { 光属性追伤: "(坏巫师最怕阳光了::永续追加伤害倍率 + 45*坏巫师最怕阳光了::[梦笔生花]每层追加伤害倍率)" },
                    note: "2 溯源：梦笔生花 30→45 层，自身光追伤按 45 层",
                },
            ],
            note: "2 溯源时覆盖持有侧的 `菲娜被动(团队)` 增伤与 `菲娜被动(自身)` 光追伤，不产生增量 BUFF",
        },
        {
            charId: 1801,
            grade: 4,
            name: "每层技能威力 +2% / 技能范围 +1%",
            attrs: { 技能威力: "0.02*{层数}", 技能范围: "0.01*{层数}" },
            note: "层数由 2 溯决定（默认 30 / 2 溯 45）",
        },
        {
            charId: 1801,
            grade: 6,
            name: "属性额外触发·暴击",
            attrs: { 暴击: 1.2 },
            note: "每个属性额外触发效果 +24% 暴击，按 5 个触发的旧手写口径取 1.2；实际随目标所带触发效果数动态变化，弱点转换未建模",
            unmodeled: true,
        },
    ],
    4103: [
        {
            charId: 4103,
            grade: 2,
            name: "技能独立增伤（技能速度换算）",
            attrs: { 技能独立增伤: "技能速度*0.15" },
            note: "技能速度 ×15%，按 280% 上限后的生效值求值；不判 200% 阈值（低技能速度构筑需关闭根源）；隐身 / 锁定机制未建模",
            unmodeled: true,
        },
    ],
    5401: [
        {
            charId: 5401,
            grade: 1,
            name: "翠玉弥散团队增伤",
            target: "all-teammates",
            attrs: { 增伤: 0.1 },
            note: "翠玉弥散持续期间 +10%，按领域常驻口径（覆盖率未建模）",
            unmodeled: true,
        },
        {
            charId: 5401,
            grade: 6,
            name: "配方增伤",
            target: "all-teammates",
            attrs: { 增伤: 0.07 },
            mx: 3,
            note: "净化配方攻击腐朽配方每层 +7% 最多 3 层（默认满层，可按覆盖率 / 层数下调）；每秒最多触发 1 次未建模",
            unmodeled: true,
        },
    ],
}

export default traceEffectData
