/**
 * 属性硬上限（上游 `LimitValue`）。
 *
 * 键为面板属性名，值为面板口径的上限：技能四项 / 多重 / 攻速 / 跳跃速度均为 `1` 起始的倍率，
 * 移速为比例。`移速` 与 `跳跃速度` 目前只作展示口径（引擎不计算），保留在此便于与上游表对齐。
 */
export const ATTR_LIMITS = {
    技能范围: 2.8,
    技能速度: 2.8,
    技能耐久: 4,
    技能效益: 1.75,
    多重: 7,
    攻速: 3,
    移速: 0.6,
    跳跃速度: 3,
} as const

export type AttrLimitKey = keyof typeof ATTR_LIMITS

/** 角色面板上带硬上限的技能倍率属性：`applyAttributeCaps` 与 `原*` 标识符共用该键表。 */
export const CAPPED_SKILL_ATTRS = ["技能效益", "技能耐久", "技能范围", "技能速度"] as const satisfies readonly AttrLimitKey[]
