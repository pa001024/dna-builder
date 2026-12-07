//! 原生自动配装基准：完整升华夹具 × 主控 8 槽，打印每次耗时与 prof 报告。
//! 运行：`cargo run --release --example bench_autogear --features prof`

use std::time::Instant;

use dob_calc_core::autogear::{AutogearRequest, AutogearSide, GearSide, autogear};
use dob_calc_core::config::CharSettings;
use dob_calc_core::session::BuildPayload;
use dob_calc_core::tables::BuildTables;
use serde_json::{Value, json};

fn fixture(name: &str) -> Value {
    let mut path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests");
    path.push("fixtures");
    path.push(format!("{name}.json"));
    let text =
        std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("读取 {name} 失败: {error}"));
    serde_json::from_str(&text).expect("fixture json")
}

fn tables() -> BuildTables {
    let data = fixture("transcend_raw_data");
    BuildPayload::from_json(&data.to_string())
        .expect("建表")
        .tables
}

fn prepared_case(cases: &Value, name: &str) -> (i64, CharSettings, Value) {
    let case = cases["cases"]
        .as_array()
        .expect("cases")
        .iter()
        .find(|case| case["name"].as_str() == Some(name))
        .unwrap_or_else(|| panic!("缺少用例 {name}"));
    let char_id = case["charId"].as_i64().expect("charId");
    let mut raw = case["settings"].clone();
    let team1 = raw.get("team1").and_then(Value::as_i64).unwrap_or(0);
    let team1_weapon = raw.get("team1Weapon").and_then(Value::as_i64).unwrap_or(0);
    if team1 > 0 && team1_weapon == 0 {
        raw["team1Weapon"] = json!(10206);
    }
    if let Some(transcend) = raw.get_mut("transcend").and_then(Value::as_object_mut) {
        let active = transcend
            .get("activeGearVariant")
            .and_then(Value::as_str)
            .map(str::to_string);
        let variants = transcend
            .get("gearVariants")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        let picked = active
            .and_then(|id| {
                variants
                    .iter()
                    .find(|variant| variant.get("id").and_then(Value::as_str) == Some(id.as_str()))
                    .cloned()
            })
            .or_else(|| variants.first().cloned());
        if let Some(variant) = picked {
            for key in ["mainGear", "assist1Gear", "assist2Gear"] {
                let value = variant.get(key).cloned().unwrap_or(json!([]));
                transcend.insert(key.to_string(), value);
            }
        }
        transcend.insert("gearVariants".to_string(), json!([]));
        transcend.remove("activeGearVariant");
    }
    (char_id, CharSettings::from_json(&raw), raw)
}

fn baseline_of(raw: &Value, key: &str) -> Vec<Value> {
    raw.get("transcend")
        .and_then(|transcend| transcend.get(key))
        .and_then(Value::as_array)
        .cloned()
        .unwrap_or_default()
}

fn main() {
    let tables = tables();
    let cases = fixture("transcend_raw_case");
    let (char_id, settings, raw) = prepared_case(&cases, "chest-1017-昂扬");
    let request = AutogearRequest {
        char_id,
        settings,
        target_sides: vec![GearSide::Main],
        labels: Default::default(),
        sides: vec![AutogearSide {
            side: GearSide::Main,
            owner_char_id: char_id,
            slot_ids: (1..=8).collect(),
            baseline: baseline_of(&raw, "mainGear"),
        }],
    };
    let _ = autogear(&tables, &request).expect("预热失败");
    dob_calc_core::prof::reset();
    let mut best = std::time::Duration::MAX;
    for index in 0..5 {
        let started = Instant::now();
        let result = autogear(&tables, &request).expect("生成失败");
        let elapsed = started.elapsed();
        best = best.min(elapsed);
        println!(
            "主控 8 槽 #{}: {:?}（日志 {} 行）",
            index,
            elapsed,
            result.log.len()
        );
    }
    println!("best: {best:?}");
    println!("{}", dob_calc_core::prof::report());
    println!("--- counters ---");
    println!("{}", dob_calc_core::prof::counters_dump());
}
