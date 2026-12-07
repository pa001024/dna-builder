//! calc-v2 收敛链路位级捕获/回归：内脏替换（P3a）前后的端到端真源。
//!
//! 捕获模式（`V2_CAPTURE=1 cargo test --test v2_oracle_converge`）：在 v1 内脏上跑
//! 新鲜装配的全链路，把收敛属性 / 各面板 / 动态层终态 props 按 `to_bits` 十六进制落盘
//! `tests/fixtures/v2_converge/<name>.json`。
//! 回归模式（默认）：同一计算在**当前**引擎上重跑，逐键逐位比对捕获文件。
//!
//! 覆盖的三层语义（分层定位分歧用）：
//! - `base`：`calculate_attributes(true,false)`——不动点收敛输出（条件/attr 表达式）；
//! - `cases`：`calculate_weapon_attributes_raw(weapon,false,false)` 的 char+panel——
//!   finalize + 动态 code 层之后的终态；
//! - `props`：attr 表达式 BUFF 与条件 MOD 的**收敛后 props**——动态层自身的写入面。

mod common;

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde_json::{Value, json};

use dob_calc_core::attrmap::AttrMap;
use dob_calc_core::context::{BuildContext, WeaponRef};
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

fn capture_dir() -> PathBuf {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests");
    path.push("fixtures");
    path.push("v2_converge");
    path
}

/// 参与捕获的夹具：有完整 settings 的构筑级用例（表达式单字段夹具不含在内，
/// 它们经 parity_ast 覆盖）。
const CASES: &[&str] = &[
    "dobapp_shardBuild1",
    "lise_fire",
    "dobapp_vy",
    "dobapp_lieseBathfire1",
    "dobapp_OkdnBN3OlC",
    "charbuild_fixed",
    "e2e_shard",
];

fn bits_map(attrs: &AttrMap) -> BTreeMap<String, String> {
    attrs
        .iter()
        .map(|(key, value)| (key.to_string(), format!("{:016x}", value.to_bits())))
        .collect()
}

struct Capture {
    base: BTreeMap<String, String>,
    cases: BTreeMap<String, Value>,
    expr_props: Vec<Value>,
    cond_props: Vec<Value>,
}

fn capture(tables: &BuildTables, name: &str) -> Option<Capture> {
    let fixture = common::load_fixture(name);
    let request = common::request_from_fixture(&fixture);
    let mut ctx = BuildContext::new(tables, request.char_id, &request.settings)?;
    let base = ctx.calculate_attributes(true, false);
    let mut cases = BTreeMap::new();
    for (label, weapon) in [
        ("selected", None),
        ("melee", Some(WeaponRef::Melee)),
        ("ranged", Some(WeaponRef::Ranged)),
        ("skill", Some(WeaponRef::Skill)),
    ] {
        let result = ctx.calculate_weapon_attributes_raw(weapon, false, false);
        cases.insert(
            label.to_string(),
            json!({
                "char": bits_map(&result.char),
                "panel": result.panel.as_ref().map(bits_map).unwrap_or_default(),
                "has_panel": result.panel.is_some(),
            }),
        );
    }
    let expr_props = ctx
        .buffs
        .iter()
        .enumerate()
        .filter(|(_, buff)| !buff.attr_expressions.is_empty())
        .map(|(index, buff)| {
            json!({
                "index": index,
                "name": buff.name,
                "props": bits_map(&buff.props),
            })
        })
        .collect();
    let cond_props = ctx
        .iter_mods()
        .enumerate()
        .filter(|(_, mod_)| mod_.has_condition)
        .map(|(index, mod_)| {
            json!({
                "index": index,
                "id": mod_.id,
                "props": bits_map(&mod_.props),
            })
        })
        .collect();
    Some(Capture {
        base: bits_map(&base),
        cases,
        expr_props,
        cond_props,
    })
}

fn write_capture(name: &str, capture: &Capture) {
    let dir = capture_dir();
    std::fs::create_dir_all(&dir).expect("创建捕获目录");
    let value = json!({
        "base": capture.base,
        "cases": capture.cases,
        "expr_props": capture.expr_props,
        "cond_props": capture.cond_props,
    });
    let text = serde_json::to_string_pretty(&value).expect("序列化");
    std::fs::write(dir.join(format!("{name}.json")), text).expect("写入捕获文件");
}

fn read_capture(name: &str) -> Value {
    let path = capture_dir().join(format!("{name}.json"));
    let text = std::fs::read_to_string(&path)
        .unwrap_or_else(|_| panic!("缺少捕获文件 {}（先以 V2_CAPTURE=1 生成）", path.display()));
    serde_json::from_str(&text).expect("捕获文件不是合法 JSON")
}

fn json_bits(value: &Value) -> BTreeMap<String, String> {
    value
        .as_object()
        .map(|map| {
            map.iter()
                .map(|(key, bits)| (key.clone(), bits.as_str().unwrap_or_default().to_string()))
                .collect()
        })
        .unwrap_or_default()
}

fn diff_bits(
    label: &str,
    expected: &Value,
    actual: &BTreeMap<String, String>,
    failures: &mut Vec<String>,
) {
    let Some(map) = expected.as_object() else {
        failures.push(format!("{label}: 捕获形状非法"));
        return;
    };
    for (key, bits) in map {
        let Some(expected_bits) = bits.as_str() else {
            continue;
        };
        match actual.get(key) {
            None => failures.push(format!("{label} 缺键 {key}（捕获={expected_bits}）")),
            Some(actual_bits) if actual_bits != expected_bits => {
                let parse = |hex: &str| {
                    u64::from_str_radix(hex, 16)
                        .map(f64::from_bits)
                        .unwrap_or(f64::NAN)
                };
                failures.push(format!(
                    "{label} {key}: 捕获 {}({}) vs 当前 {}({})",
                    expected_bits,
                    parse(expected_bits),
                    actual_bits,
                    parse(actual_bits),
                ));
            }
            _ => {}
        }
    }
    for key in actual.keys() {
        if !map.contains_key(key) {
            failures.push(format!("{label} 多键 {key}（当前={}）", actual[key]));
        }
    }
}

#[test]
fn v2_converge_capture_or_verify() {
    let tables = tables();
    if std::env::var("V2_CAPTURE").is_ok() {
        for name in CASES {
            let captured = capture(&tables, name).unwrap_or_else(|| panic!("{name}: 装配失败"));
            write_capture(name, &captured);
            eprintln!("captured {name}");
        }
        return;
    }
    let mut failures = Vec::new();
    for name in CASES {
        let expected = read_capture(name);
        let Some(actual) = capture(&tables, name) else {
            failures.push(format!("{name}: 装配失败"));
            continue;
        };
        diff_bits(
            &format!("{name}[base]"),
            &expected["base"],
            &actual.base,
            &mut failures,
        );
        for (label, case) in &actual.cases {
            let exp = &expected["cases"][label];
            diff_bits(
                &format!("{name}[{label}.char]"),
                &exp["char"],
                &json_bits(&case["char"]),
                &mut failures,
            );
            // 面板存在性 + 逐键
            let exp_has = exp["has_panel"].as_bool().unwrap_or(false);
            let act_has = case["has_panel"].as_bool().unwrap_or(false);
            if exp_has != act_has {
                failures.push(format!(
                    "{name}[{label}.panel] 存在性分歧: 捕获 {exp_has} vs 当前 {act_has}"
                ));
            }
            diff_bits(
                &format!("{name}[{label}.panel]"),
                &exp["panel"],
                &json_bits(&case["panel"]),
                &mut failures,
            );
        }
        // 动态层终态 props：按 (index,name) 对齐后逐键比对
        let exp_props = expected["expr_props"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        if exp_props.len() != actual.expr_props.len() {
            failures.push(format!(
                "{name}[expr_props] 数量分歧: 捕获 {} vs 当前 {}",
                exp_props.len(),
                actual.expr_props.len()
            ));
        }
        for (exp, act) in exp_props.iter().zip(actual.expr_props.iter()) {
            let label = format!("{}[expr:{}]", name, exp["name"].as_str().unwrap_or("?"));
            diff_bits(
                &label,
                &exp["props"],
                &json_bits(&act["props"]),
                &mut failures,
            );
        }
        let exp_cond = expected["cond_props"]
            .as_array()
            .cloned()
            .unwrap_or_default();
        if exp_cond.len() != actual.cond_props.len() {
            failures.push(format!(
                "{name}[cond_props] 数量分歧: 捕获 {} vs 当前 {}",
                exp_cond.len(),
                actual.cond_props.len()
            ));
        }
        for (exp, act) in exp_cond.iter().zip(actual.cond_props.iter()) {
            let label = format!("{}[cond:{}]", name, exp["id"]);
            diff_bits(
                &label,
                &exp["props"],
                &json_bits(&act["props"]),
                &mut failures,
            );
        }
    }
    assert!(
        failures.is_empty(),
        "v2 收敛链路位级分歧（{} 处）：\n{}",
        failures.len(),
        failures
            .iter()
            .take(40)
            .cloned()
            .collect::<Vec<_>>()
            .join("\n")
    );
}
