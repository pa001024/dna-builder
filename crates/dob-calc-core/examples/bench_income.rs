//! 收益批量基准：`dobcc_income` 快路径 vs 逐条全量装配（buff_add / mod_add 批量）。
//! 运行：`cargo run --release --example bench_income --manifest-path crates/dob-calc-core/Cargo.toml`

mod common;
use std::path::PathBuf;
use std::time::Instant;

use serde_json::{Value, json};

use dob_calc_core::capi::{dobcc_alloc, dobcc_dealloc, dobcc_income, dobcc_open_session};
use dob_calc_core::evaluate::BuildRequest;
use dob_calc_core::income::{
    build_value, calc_equipped_buff_income, calc_income_buff, calc_income_mod, mod_slot_key,
};
use dob_calc_core::models::{LeveledBuff, LeveledMod};
use dob_calc_core::session::BuildPayload;
use dob_calc_core::tables::BuildTables;

fn fixture(name: &str) -> Value {
    common::load_case(name)
}

fn modules_json() -> String {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests");
    path.push("fixtures");
    path.push("modules.json");
    std::fs::read_to_string(&path).expect("modules.json")
}

fn run_income(session: u64, request: &Value) -> Value {
    let text = serde_json::to_string(request).expect("请求序列化");
    let bytes = text.as_bytes();
    unsafe {
        let req_ptr = dobcc_alloc(bytes.len());
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), req_ptr, bytes.len());
        let len_ptr = dobcc_alloc(8);
        let out_ptr = dobcc_income(session, req_ptr, bytes.len(), len_ptr as *mut usize);
        let out_len = std::ptr::read(len_ptr as *mut usize);
        let out = std::slice::from_raw_parts(out_ptr, out_len).to_vec();
        dobcc_dealloc(req_ptr, bytes.len());
        dobcc_dealloc(len_ptr, 8);
        dobcc_dealloc(out_ptr, out_len);
        let envelope: Value = serde_json::from_slice(&out).expect("信封 JSON");
        assert_eq!(envelope["ok"], true, "信封应成功");
        envelope["result"].clone()
    }
}

fn open_session_with(modules: &str) -> u64 {
    let bytes = modules.as_bytes();
    let session = unsafe { dobcc_open_session(bytes.as_ptr(), bytes.len()) };
    assert!(session != 0, "会话建立失败");
    session
}

fn open_session() -> u64 {
    open_session_with(&modules_json())
}

/// 全部已装备 BUFF 的移除收益批量：快路径 vs 逐条全量，返回快路径 prof 报告。
fn bench_remove(
    label: &str,
    tables: &BuildTables,
    session: u64,
    char_id: i64,
    settings_value: &Value,
    base: f64,
) -> String {
    let request = BuildRequest::from_json(&json!({
        "charId": char_id,
        "settings": settings_value.clone(),
    }))
    .expect("请求解析");
    let Some(context) =
        dob_calc_core::context::BuildContext::new(tables, char_id, &request.settings)
    else {
        println!("buff_remove[{label}] 基准装配失败，跳过");
        return String::new();
    };
    let mut items = Vec::new();
    let mut cases: Vec<(String, String, Option<Value>)> = Vec::new();
    for (index, buff) in context.buffs.iter().enumerate() {
        let name = buff.name.clone();
        let source = buff.raw.value("source").cloned();
        let key = format!("{label}:{index}:{name}");
        items.push(match &source {
            Some(source) => json!({
                "key": key,
                "kind": "buff_remove",
                "name": name,
                "source": source,
            }),
            None => json!({"key": key, "kind": "buff_remove", "name": name}),
        });
        cases.push((key, name, source));
    }
    let sourced = cases
        .iter()
        .filter(|(_, _, source)| source.is_some())
        .count();
    println!(
        "buff_remove[{label}] 候选 {}（带来源身份 {sourced}）",
        cases.len()
    );
    dob_calc_core::prof::reset();
    let started = Instant::now();
    let fast = run_income(
        session,
        &json!({
            "base": { "charId": char_id, "settings": settings_value.clone() },
            "items": items,
        }),
    );
    let fast_elapsed = started.elapsed();
    let prof = dob_calc_core::prof::report();
    let started = Instant::now();
    let mut mismatches: Vec<(f64, String, f64, f64)> = Vec::new();
    for (key, name, source) in &cases {
        let slow = calc_equipped_buff_income(
            tables,
            char_id,
            &request.settings,
            name,
            source.as_ref(),
            None,
            Some(base),
        );
        if let Some(actual) = fast["values"].get(key).and_then(Value::as_f64) {
            let diff = (actual - slow).abs();
            if diff > 1e-9 * slow.abs().max(1.0) {
                mismatches.push((diff, key.clone(), actual, slow));
            }
        }
    }
    let slow_elapsed = started.elapsed();
    mismatches.sort_by(|left, right| right.0.total_cmp(&left.0));
    for (diff, key, actual, slow) in mismatches.iter().take(12) {
        println!("  差异 {key}: fast={actual:.6} slow={slow:.6} diff={diff:.6}");
    }
    println!(
        "buff_remove[{label}] ×{}：快路径 {:?} / 逐条全量 {:?}（快 {:.1}×；差异 {}/{}）",
        cases.len(),
        fast_elapsed,
        slow_elapsed,
        slow_elapsed.as_secs_f64() / fast_elapsed.as_secs_f64(),
        mismatches.len(),
        cases.len()
    );
    prof
}

fn main() {
    let payload = BuildPayload::from_json(&modules_json()).expect("建表");
    let tables: &BuildTables = &payload.tables;
    let online = fixture("dobapp_OkdnBN3OlC");
    let char_id = online["request"]["charId"].as_i64().expect("charId");
    let settings_value = online["request"]["settings"].clone();
    let request = BuildRequest::from_json(&json!({
        "charId": char_id,
        "settings": settings_value.clone(),
    }))
    .expect("请求解析");
    let session = open_session();
    let base = build_value(tables, char_id, &request.settings, None);
    let trace_sensitive = dob_calc_core::trace_effects::referenced_buff_names(tables);
    let eligible = |name: &str, raw: &dob_calc_core::record::Record| {
        name != "自定义BUFF"
            && raw.str_ref("等级来源").is_none()
            && !trace_sensitive.contains(name)
            && {
                let level = raw.num("mx").unwrap_or(1.0).max(1.0);
                let mut buff = LeveledBuff::new(raw.clone(), Some(level));
                buff.update_properties();
                !["E技能等级", "Q技能等级", "P技能等级"].iter().any(|key| {
                    buff.props.contains_key(*key)
                        || buff
                            .attr_expressions
                            .iter()
                            .any(|(name, _)| name.as_str() == *key)
                })
            }
    };
    let mut eligible_count = 0;

    // buff_add：全量 BUFF 表作为候选（与收益面板的 BUFF 列表同量级）
    let mut buff_items = Vec::new();
    let mut names: Vec<String> = tables.buffs.keys().cloned().collect();
    names.sort();
    for name in &names {
        let Some(raw) = tables.buffs.get(name) else {
            continue;
        };
        if eligible(name, raw) {
            eligible_count += 1;
        }
        let level = raw.num("mx").unwrap_or(1.0).max(1.0);
        buff_items.push(json!({
            "key": format!("buff:{name}"),
            "kind": "buff_add",
            "name": name,
            "level": level,
            "coverage": 1.0,
        }));
    }
    println!(
        "buff_add 候选 {}/{} 满足快路径条件",
        eligible_count,
        buff_items.len()
    );
    dob_calc_core::prof::reset();
    let started = Instant::now();
    let buff_fast = run_income(
        session,
        &json!({
            "base": { "charId": char_id, "settings": settings_value.clone() },
            "items": buff_items,
        }),
    );
    let fast_elapsed = started.elapsed();
    let buff_prof = dob_calc_core::prof::report();
    let started = Instant::now();
    let mut slow_sum = 0.0;
    let mut mismatches: Vec<(f64, String, f64, f64)> = Vec::new();
    for name in &names {
        let Some(raw) = tables.buffs.get(name) else {
            continue;
        };
        let level = raw.num("mx").unwrap_or(1.0).max(1.0);
        let mut buff = LeveledBuff::new(raw.clone(), Some(level));
        buff.update_properties();
        let slow = calc_income_buff(tables, char_id, &request.settings, &buff, None, Some(base));
        slow_sum += slow.abs();
        let key = format!("buff:{name}");
        if let Some(fast) = buff_fast["values"].get(&key).and_then(Value::as_f64) {
            let diff = (fast - slow).abs();
            if diff > 1e-9 * slow.abs().max(1.0) {
                mismatches.push((diff, key, fast, slow));
            }
        }
    }
    let slow_elapsed = started.elapsed();
    mismatches.sort_by(|left, right| right.0.total_cmp(&left.0));
    for (diff, key, fast, slow) in mismatches.iter().take(12) {
        println!("  差异 {key}: fast={fast:.6} slow={slow:.6} diff={diff:.6}");
    }
    println!("  差异条目 {}/{}", mismatches.len(), buff_items.len());
    let fast_values = buff_fast["values"].as_object().expect("values");
    let fast_sum: f64 = fast_values
        .values()
        .filter_map(Value::as_f64)
        .map(f64::abs)
        .sum();
    println!(
        "buff_add ×{}：快路径 {:?} / 逐条全量 {:?}（快 {:.1}×；逐条 Σ|v| {:.6}）",
        buff_items.len(),
        fast_elapsed,
        slow_elapsed,
        slow_elapsed.as_secs_f64() / fast_elapsed.as_secs_f64(),
        slow_sum.abs()
    );
    println!(
        "  快路径 Σ|v| {fast_sum:.6}；base 快 {:?} / 慢 {base}",
        buff_fast["base"]
    );

    // buff_remove：线上构筑（手动 + 少量派生来源）
    let remove_prof = bench_remove("online", tables, session, char_id, &settings_value, base);

    // buff_remove：升华满天赋构筑（派生移除样本更多）
    let transcend_data = fixture("transcend_raw_data").to_string();
    let transcend_tables = BuildPayload::from_json(&transcend_data)
        .expect("升华建表")
        .tables;
    let transcend_session = open_session_with(&transcend_data);
    let cases = fixture("transcend_raw_case");
    let case = cases["cases"]
        .as_array()
        .and_then(|cases| {
            cases
                .iter()
                .find(|case| case["name"].as_str() == Some("chest-1017-昂扬"))
        })
        .expect("缺少升华用例");
    let case_char_id = case["charId"].as_i64().expect("charId");
    let case_settings = case["settings"].clone();
    let case_request = BuildRequest::from_json(&json!({
        "charId": case_char_id,
        "settings": case_settings.clone(),
    }))
    .expect("升华请求解析");
    let case_base = build_value(
        &transcend_tables,
        case_char_id,
        &case_request.settings,
        None,
    );
    bench_remove(
        "transcend",
        &transcend_tables,
        transcend_session,
        case_char_id,
        &case_settings,
        case_base,
    );

    // mod_add：全量 MOD 表中属于主控槽位的候选
    let mut mod_items = Vec::new();
    let mut mod_ids: Vec<i64> = tables.mods.keys().copied().collect();
    mod_ids.sort();
    for id in mod_ids {
        let Some(source) = tables.mods.get(&id) else {
            continue;
        };
        let kind = source.data.text("类型");
        if mod_slot_key(&kind) != dob_calc_core::income::ModSlotKey::Char {
            continue;
        }
        mod_items.push(json!({
            "key": format!("mod:{id}"),
            "kind": "mod_add",
            "id": id,
            "level": 10,
        }));
    }
    dob_calc_core::prof::reset();
    let started = Instant::now();
    let mod_fast = run_income(
        session,
        &json!({
            "base": { "charId": char_id, "settings": settings_value },
            "items": mod_items,
        }),
    );
    let fast_elapsed = started.elapsed();
    let mod_prof = dob_calc_core::prof::report();
    let started = Instant::now();
    let mut slow_sum = 0.0;
    let mut mismatches: Vec<(f64, String, f64, f64)> = Vec::new();
    for item in &mod_items {
        let id = item["id"].as_i64().expect("id");
        let Some(source) = tables.mods.get(&id) else {
            continue;
        };
        let candidate = LeveledMod::from_source(source, Some(10.0), None);
        let slow = calc_income_mod(
            tables,
            char_id,
            &request.settings,
            &candidate,
            None,
            Some(base),
        );
        slow_sum += slow.abs();
        let key = format!("mod:{id}");
        if let Some(fast) = mod_fast["values"].get(&key).and_then(Value::as_f64) {
            let diff = (fast - slow).abs();
            if diff > 1e-9 * slow.abs().max(1.0) {
                mismatches.push((diff, key, fast, slow));
            }
        }
    }
    let slow_elapsed = started.elapsed();
    mismatches.sort_by(|left, right| right.0.total_cmp(&left.0));
    for (diff, key, fast, slow) in mismatches.iter().take(12) {
        println!("  差异 {key}: fast={fast:.6} slow={slow:.6} diff={diff:.6}");
    }
    println!("  差异条目 {}/{}", mismatches.len(), mod_items.len());
    let fast_values = mod_fast["values"].as_object().expect("values");
    let fast_sum: f64 = fast_values
        .values()
        .filter_map(Value::as_f64)
        .map(f64::abs)
        .sum();
    println!(
        "mod_add ×{}：快路径 {:?} / 逐条全量 {:?}（快 {:.1}×；逐条 Σ|v| {:.6}）",
        mod_items.len(),
        fast_elapsed,
        slow_elapsed,
        slow_elapsed.as_secs_f64() / fast_elapsed.as_secs_f64(),
        slow_sum.abs()
    );
    println!("  快路径 Σ|v| {fast_sum:.6}");

    // mod_replace：全部主控槽候选替换槽 0
    let mut replace_items = Vec::new();
    for item in &mod_items {
        let id = item["id"].as_i64().expect("id");
        replace_items.push(json!({
            "key": format!("replace:{id}"),
            "kind": "mod_replace",
            "slot": "charMods",
            "index": 0,
            "id": id,
            "level": 10,
        }));
    }
    let started = Instant::now();
    let replace_fast = run_income(
        session,
        &json!({
            "base": { "charId": char_id, "settings": settings_value.clone() },
            "items": replace_items,
        }),
    );
    let fast_elapsed = started.elapsed();
    let started = Instant::now();
    let mut mismatches = 0usize;
    for item in &replace_items {
        let id = item["id"].as_i64().expect("id");
        let Some(source) = tables.mods.get(&id) else {
            continue;
        };
        let candidate = LeveledMod::from_source(source, Some(10.0), None);
        let slow = dob_calc_core::income::calc_replacement_mod_income(
            tables,
            char_id,
            &request.settings,
            None,
            dob_calc_core::income::ModSlotKey::Char,
            0,
            &candidate,
            None,
            Some(base),
        );
        let key = format!("replace:{id}");
        if let Some(fast) = replace_fast["values"].get(&key).and_then(Value::as_f64)
            && (fast - slow).abs() > 1e-9 * slow.abs().max(1.0)
        {
            mismatches += 1;
        }
    }
    let slow_elapsed = started.elapsed();
    println!(
        "mod_replace ×{}：快路径 {:?} / 逐条全量 {:?}（快 {:.1}×；差异 {mismatches}）",
        replace_items.len(),
        fast_elapsed,
        slow_elapsed,
        slow_elapsed.as_secs_f64() / fast_elapsed.as_secs_f64()
    );

    // mod_add：稀疏空槽（中段补位）
    let mut hole_settings = settings_value;
    hole_settings["charMods"][1] = Value::Null;
    hole_settings["charMods"][2] = Value::Null;
    let started = Instant::now();
    let hole_fast = run_income(
        session,
        &json!({
            "base": { "charId": char_id, "settings": hole_settings.clone() },
            "items": mod_items,
        }),
    );
    let fast_elapsed = started.elapsed();
    let hole_request = BuildRequest::from_json(&json!({
        "charId": char_id,
        "settings": hole_settings,
    }))
    .expect("请求解析");
    let hole_base = build_value(tables, char_id, &hole_request.settings, None);
    let started = Instant::now();
    let mut mismatches = 0usize;
    for item in &mod_items {
        let id = item["id"].as_i64().expect("id");
        let Some(source) = tables.mods.get(&id) else {
            continue;
        };
        let candidate = LeveledMod::from_source(source, Some(10.0), None);
        let slow = calc_income_mod(
            tables,
            char_id,
            &hole_request.settings,
            &candidate,
            None,
            Some(hole_base),
        );
        let key = format!("mod:{id}");
        if let Some(fast) = hole_fast["values"].get(&key).and_then(Value::as_f64)
            && (fast - slow).abs() > 1e-9 * slow.abs().max(1.0)
        {
            mismatches += 1;
        }
    }
    let slow_elapsed = started.elapsed();
    println!(
        "mod_add 空槽 ×{}：快路径 {:?} / 逐条全量 {:?}（快 {:.1}×；差异 {mismatches}）",
        mod_items.len(),
        fast_elapsed,
        slow_elapsed,
        slow_elapsed.as_secs_f64() / fast_elapsed.as_secs_f64()
    );

    println!("--- buff 快路径 prof ---\n{buff_prof}");
    println!("--- buff_remove 快路径 prof ---\n{remove_prof}");
    println!("--- mod 快路径 prof ---\n{mod_prof}");
}
