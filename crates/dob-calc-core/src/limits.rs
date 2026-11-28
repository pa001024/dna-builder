//! 属性硬上限（上游 `LimitValue`），与 TS `packages/data/attr-limits.ts` 同源。
//!
//! 技能四项 / 多重 / 攻速 / 跳跃速度均为 `1` 起始的倍率，移速为比例。
//! `移速` 与 `跳跃速度` 目前只作展示口径（引擎不计算）。

pub const SKILL_RANGE: f64 = 2.8;
pub const SKILL_SPEED: f64 = 2.8;
pub const SKILL_SUSTAIN: f64 = 4.0;
pub const SKILL_EFFICIENCY: f64 = 1.75;
pub const MAX_MULTI_SHOT: f64 = 7.0;
pub const MAX_ATTACK_SPEED: f64 = 3.0;
pub const WALK_SPEED_MODIFIER: f64 = 0.6;
pub const JUMP_SPEED: f64 = 3.0;

/// 角色面板上带硬上限的技能倍率属性（键名与 TS `CAPPED_SKILL_ATTRS` 一致）。
pub const CAPPED_SKILL_ATTRS: [(&str, f64); 4] = [
    ("技能效益", SKILL_EFFICIENCY),
    ("技能耐久", SKILL_SUSTAIN),
    ("技能范围", SKILL_RANGE),
    ("技能速度", SKILL_SPEED),
];
