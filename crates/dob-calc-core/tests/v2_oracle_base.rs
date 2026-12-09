//! calc-v2 oracle 双跑：base 段 / 角色终态 / 武器面板位级对齐（golden_bits 护栏的开发期主力）。
//!
//! 口径：v1 `calculate_attributes(nocode=true)` 收敛后的构筑状态冻结，
//! 在同一冻结状态上编译 BuildPlan 并求值，逐键逐位（`to_bits`）比对：
//! - v2 `base_attrs`（finalize 前、补 caps）↔ v1 `calculate_attributes`；
//! - v2 `char_attrs`（finalize 后、补 caps）↔ v1 `calculate_weapon_attributes_raw(..).char`；
//! - v2 各面板（补 `finalize_panel`）↔ v1 对应槽位面板。

mod common;

use std::path::PathBuf;

use dob_calc_core::attrmap::AttrMap;
use dob_calc_core::context::BuildContext;
use dob_calc_core::engine::plan::BuildPlan;
use dob_calc_core::session::BuildPayload;
use dob_calc_core::tables::BuildTables;

fn tables() -> BuildTables {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests");
    path.push("fixtures");
    path.push("modules.json");
    let text = std::fs::read_to_string(&path).expect("modules.json");
    BuildPayload::from_json(&text).expect("tables").tables
}

const CASES: &[&str] = &[
    "dobapp_shardBuild1",
    "lise_fire",
    "dobapp_vy",
    "dobapp_lieseBathfire1",
    "dobapp_OkdnBN3OlC",
];

/// 逐键位级比对；返回分歧描述（空 = 全对齐）。
fn diff_bits(name: &str, v1: &AttrMap, v2: &AttrMap) -> Vec<String> {
    let mut diffs = Vec::new();
    for (key, value) in v1.iter() {
        match v2.get(key) {
            None => diffs.push(format!("{name} 缺键 {key}（v1={value}）")),
            Some(other) if other.to_bits() != value.to_bits() => diffs.push(format!(
                "{name} {key}: v1={value}({:#018x}) v2={other}({:#018x})",
                value.to_bits(),
                other.to_bits()
            )),
            _ => {}
        }
    }
    for (key, value) in v2.iter() {
        if v1.get(key).is_none() {
            diffs.push(format!("{name} 多键 {key}（v2={value}）"));
        }
    }
    diffs
}

#[test]
fn v2_oracle_bit_aligned() {
    let tables = tables();
    let mut failures = Vec::new();
    for name in CASES {
        let fixture = common::load_fixture(name);
        let request = common::request_from_fixture(&fixture);
        let mut ctx = BuildContext::new(&tables, request.char_id, &request.settings)
            .unwrap_or_else(|| panic!("{name}: 装配失败"));
        // v1 收敛（nocode：base + 条件/attr 不动点，caps 已含在返回表内）
        let v1_base = ctx.calculate_attributes(true, false);
        // v2 在收敛后的冻结状态上编译 + 单 pass 求值
        let plan = BuildPlan::compile(&ctx);
        let out = plan.eval(&ctx);

        // ① base 段：v2 base_attrs 补 caps ↔ v1 calculate_attributes
        let mut v2_base = out.base_attrs.clone();
        for (key, limit) in dob_calc_core::limits::CAPPED_SKILL_ATTRS {
            if let Some(value) = v2_base.get_mut(key) {
                *value = value.min(limit);
            }
        }
        failures.extend(diff_bits(&format!("{name}[base]"), &v1_base, &v2_base));

        // ② 面板：v2（补 finalize_panel）↔ v1 calculate_weapon_attributes_raw(target, true, true)
        for (target, panel) in &out.panels {
            let v1_panel = ctx
                .calculate_weapon_attributes_raw(Some(*target), true, true)
                .panel
                .unwrap_or_else(|| panic!("{name}[{target:?}]: v1 面板缺失"));
            let mut v2_panel = panel.clone();
            dob_calc_core::additional_damage::finalize_panel(&mut v2_panel, &ctx.char.element);
            failures.extend(diff_bits(
                &format!("{name}[panel {target:?}]"),
                &v1_panel,
                &v2_panel,
            ));
        }

        // ③ 角色终态：v2 char_attrs ↔ v1 calculate_weapon_attributes_raw(None, true, false).char
        let v1_char = ctx.calculate_weapon_attributes_raw(None, true, false).char;
        failures.extend(diff_bits(
            &format!("{name}[char]"),
            &v1_char,
            &out.char_attrs,
        ));
    }
    assert!(
        failures.is_empty(),
        "v2 oracle 位级分歧（{} 处）：\n{}",
        failures.len(),
        failures.join("\n")
    );
}
