//! IDA / Lua 实证伤害公式纯函数；与 `packages/data/damage-truth.ts` 逐项对齐。
//! 计算器主链仍输出期望浮点；展示区间与 int64 定稿不污染期望值。

/// stage#13 防御系数：`K = clamp(攻方等级 - min(守方等级,80), -20,0)×10+300`。
pub fn calculate_defence_coef(
    attacker_level: f64,
    target_level: f64,
    target_def: f64,
    ignore_defence_accum: f64,
) -> f64 {
    let level_diff = (attacker_level - target_level.min(80.0)).clamp(-20.0, 0.0);
    let k = (level_diff * 10.0 + 300.0).max(0.0);
    let def_eff = target_def.max(0.0) * (1.0 - ignore_defence_accum).clamp(0.0, 1.0);
    k / (k + def_eff)
}

/// stage#9 LevelReduce：社区 `>=200` 级数值，保留原行为并作为独立乘区。
pub fn calculate_level_reduce_rate(enemy_level: f64) -> f64 {
    if enemy_level < 200.0 {
        1.0
    } else {
        1.0 / (1.0 + (enemy_level - 190.0) * 0.05)
    }
}

pub fn calculate_damage_reduction_multiplier(coef: f64, level_reduce_rate: f64) -> f64 {
    (coef.max(0.0) * level_reduce_rate.max(0.0)).min(1.0)
}

/// `UCrit::CalcCritRate`，倍率下限 0。
pub fn calculate_crit_rate_mult(level: f64, crit_damage: f64) -> f64 {
    (level * (crit_damage - 1.0) + 1.0).max(0.0)
}

pub fn calculate_crit_expected_mult(crit_rate: f64, crit_damage: f64) -> f64 {
    1.0 + crit_rate * (crit_damage - 1.0)
}

/// stage#2 HyperTriggerRate 六参公式。
pub fn calculate_hyper_trigger_rate(
    base: f64,
    melee_trigger_probability: f64,
    ranged_trigger_probability: f64,
    max_trigger_probability: f64,
    melee_convert_rate: f64,
    ranged_convert_rate: f64,
) -> f64 {
    base + (melee_trigger_probability - max_trigger_probability).max(0.0) * melee_convert_rate
        + (ranged_trigger_probability - max_trigger_probability).max(0.0) * ranged_convert_rate
}

/// stage#4 连击计数静态表 `{1,2,3,5,9}`。
pub fn heavy_attack_combo_rate(combo_count: f64) -> f64 {
    const RATES: [f64; 5] = [1.0, 2.0, 3.0, 5.0, 9.0];
    let index = combo_count.trunc().clamp(0.0, 4.0) as usize;
    RATES[index]
}

/// `FRateStruct::CalFinalValue` 的向零截断量化：`0<|v|<=1` 捕捉为 1。
pub fn quantize_damage(value: f64) -> i64 {
    let truncated = value.trunc() as i64;
    if value > 1.0 || value == 0.0 {
        truncated
    } else {
        1
    }
}

/// 权威端终值：逐类型浮点结算、stage#12 量化旁路、上限压缩、bonus、round-half-up。
pub fn calculate_final_damage(
    base_values: &[f64],
    multipliers: &[f64],
    cap: f64,
    cap_base: f64,
    bonus_fixed: i64,
    bonus_rate: f64,
) -> i64 {
    let mut per_type: Vec<f64> = base_values
        .iter()
        .enumerate()
        .map(|(i, base)| base * multipliers.get(i).copied().unwrap_or(1.0))
        .collect();
    let mut sum: f64 = per_type.iter().sum();
    let cap_value = cap * cap_base;
    if cap != 0.0 && cap_value < sum {
        let ratio = if sum > 0.0 { cap_value / sum } else { 0.0 };
        for value in &mut per_type {
            *value *= ratio;
        }
        sum = cap_value;
    }
    ((sum * (1.0 + bonus_rate) + 0.5).floor() as i64) + bonus_fixed
}

/// 单盾池先盾后血拆分；HP 溢出份额由调用方按破盾后口径另行结算。
pub fn split_shield_damage(damage: f64, current_shield: f64) -> (f64, f64) {
    let shield_damage = damage.max(0.0).min(current_shield.max(0.0));
    (shield_damage, damage.max(0.0) - shield_damage)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn truth_case_a_defence_and_crit() {
        assert!((calculate_defence_coef(1.0, 1.0, 200.0, 0.0) - 0.6).abs() < 1e-12);
        assert!((calculate_defence_coef(20.0, 40.0, 200.0, 0.0) - 1.0 / 3.0).abs() < 1e-12);
        assert!((calculate_defence_coef(80.0, 1.0, 200.0, 0.0) - 0.6).abs() < 1e-12);
        assert_eq!(calculate_final_damage(&[50.4], &[0.6], 0.0, 0.0, 0, 0.0), 30);
        assert_eq!(
            calculate_final_damage(&[50.4], &[0.6 * 2.1], 0.0, 0.0, 0, 0.0),
            64
        );
    }

    #[test]
    fn truth_case_b_level_floor_and_case_c_hypertrigger() {
        assert!((calculate_defence_coef(20.0, 40.0, 0.0, 0.0) - 1.0).abs() < 1e-12);
        assert_eq!(
            calculate_final_damage(&[(22.0 + 20.0) * 2.5897 * 1.2], &[1.1 / 3.0], 0.0, 0.0, 0, 0.0),
            48
        );
        assert!((calculate_hyper_trigger_rate(1.0, 1.5, 0.0, 1.0, 0.5, 0.0) - 1.25).abs() < 1e-12);
        assert_eq!(calculate_final_damage(&[100.0], &[1.25], 0.0, 0.0, 0, 0.0), 125);
    }

    #[test]
    fn crit_mults_are_nonnegative_and_stages_are_pure() {
        assert_eq!(calculate_crit_rate_mult(0.0, 2.1), 1.0);
        assert_eq!(calculate_crit_rate_mult(1.0, 2.1), 2.1);
        assert_eq!(calculate_crit_rate_mult(3.0, -1.0), 0.0);
        assert_eq!(calculate_crit_expected_mult(2.3, 2.1), 3.53);
        assert_eq!(heavy_attack_combo_rate(2.9), 3.0);
        assert_eq!(heavy_attack_combo_rate(99.0), 9.0);
        assert_eq!(quantize_damage(0.4), 1);
        assert_eq!(quantize_damage(30.9), 30);
    }

    #[test]
    fn shield_split_keeps_pre_clear_shield_damage() {
        assert_eq!(split_shield_damage(200.0, 100.0), (100.0, 100.0));
        assert_eq!(split_shield_damage(50.0, 100.0), (50.0, 0.0));
    }
}
