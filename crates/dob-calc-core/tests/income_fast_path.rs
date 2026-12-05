//! `dobcc_income` 批量快路径（buff_add / mod_add / mod_replace / mod_remove）
//! 与逐条全量装配逐值对拍。
//!
//! 快路径复用一份基准上下文：纯追加 / 替换 / 移除候选走差量探针，其余逐条回退。
//! 覆盖线上完整构筑、bypass 手动 BUFF 过滤、满槽替换与稀疏空槽补位。

use std::collections::HashMap;
use std::path::PathBuf;

use serde_json::{Value, json};

use dob_calc_core::capi::{dobcc_alloc, dobcc_dealloc, dobcc_income, dobcc_open_session};
use dob_calc_core::evaluate::BuildRequest;
use dob_calc_core::income::{
    ModSlotKey, calc_equipped_buff_income, calc_equipped_mod_income, calc_income_buff,
    calc_income_mod, calc_replacement_mod_income,
};
use dob_calc_core::models::{LeveledBuff, LeveledMod};
use dob_calc_core::session::BuildPayload;
use dob_calc_core::tables::BuildTables;

const SKILL_LEVEL_KEYS: [&str; 3] = ["E技能等级", "Q技能等级", "P技能等级"];

fn fixture(name: &str) -> Value {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests");
    path.push("fixtures");
    path.push(format!("{name}.json"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|_| panic!("缺少夹具 {name}"));
    serde_json::from_str(&text).expect("夹具 JSON")
}

fn modules_json() -> String {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests");
    path.push("fixtures");
    path.push("modules.json");
    std::fs::read_to_string(&path).expect("modules.json 缺失")
}

fn tables() -> BuildTables {
    BuildPayload::from_json(&modules_json())
        .expect("建表")
        .tables
}

fn run_income(session: u64, request: &Value) -> Value {
    let text = serde_json::to_string(request).expect("请求序列化");
    let bytes = text.as_bytes();
    unsafe {
        let req_ptr = dobcc_alloc(bytes.len());
        assert!(!req_ptr.is_null(), "请求分配失败");
        std::ptr::copy_nonoverlapping(bytes.as_ptr(), req_ptr, bytes.len());
        let len_ptr = dobcc_alloc(8);
        let out_ptr = dobcc_income(session, req_ptr, bytes.len(), len_ptr as *mut usize);
        let out_len = std::ptr::read(len_ptr as *mut usize);
        let out = std::slice::from_raw_parts(out_ptr, out_len).to_vec();
        dobcc_dealloc(req_ptr, bytes.len());
        dobcc_dealloc(len_ptr, 8);
        dobcc_dealloc(out_ptr, out_len);
        let envelope: Value = serde_json::from_slice(&out).expect("信封 JSON");
        assert_eq!(envelope["ok"], true, "信封应成功：{envelope}");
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

/// 基准构筑全部已装备 BUFF 的移除条目（派生条目带结构化来源身份）。
fn buff_remove_items(
    tables: &BuildTables,
    char_id: i64,
    request: &BuildRequest,
) -> Vec<Value> {
    let context = dob_calc_core::context::BuildContext::new(tables, char_id, &request.settings)
        .expect("基准装配");
    let mut items = Vec::new();
    for (index, buff) in context.buffs.iter().enumerate() {
        let key = format!("remove:{index}:{}", buff.name);
        match buff.raw.value("source") {
            Some(source) => items.push(json!({
                "key": key,
                "kind": "buff_remove",
                "name": buff.name,
                "source": source,
            })),
            None => items.push(json!({
                "key": key,
                "kind": "buff_remove",
                "name": buff.name,
            })),
        }
    }
    for (name, _, _) in request.settings.buffs.iter().take(4) {
        items.push(json!({"key": format!("manual:{name}"), "kind": "buff_remove", "name": name}));
    }
    items.push(json!({"key": "unknown", "kind": "buff_remove", "name": "不存在的BUFF"}));
    items
}

fn probe_buff(raw: &Value) -> LeveledBuff {
    let mut buff = LeveledBuff::new(
        dob_calc_core::record::Record::from_value(raw),
        Some(5.0),
    );
    buff.coverage = 0.5;
    buff.update_properties();
    buff
}

/// 跑一次批量 ABI，并逐条与全量装配函数对拍。
fn compare_fast(
    tables: &BuildTables,
    session: u64,
    char_id: i64,
    settings_value: &Value,
    items: &[Value],
) {
    let request = BuildRequest::from_json(&json!({
        "charId": char_id,
        "settings": settings_value.clone(),
    }))
    .expect("请求解析");
    let result = run_income(
        session,
        &json!({
            "base": { "charId": char_id, "settings": settings_value },
            "items": items,
        }),
    );
    let base_value = result["base"].as_f64().expect("base 数值");
    let values = result["values"].as_object().expect("values 表");
    let mut expected: HashMap<String, f64> = HashMap::new();
    for item in items {
        let key = item["key"].as_str().expect("key").to_string();
        let value = match item["kind"].as_str().expect("kind") {
            "buff_add" => {
                let name = item["name"].as_str().expect("name");
                let raw = tables
                    .buffs
                    .get(name)
                    .expect("BUFF 存在")
                    .clone()
                    .into_value();
                let buff = probe_buff(&raw);
                calc_income_buff(
                    tables,
                    char_id,
                    &request.settings,
                    &buff,
                    None,
                    Some(base_value),
                )
            }
            "mod_add" => {
                let source = tables.mods.get(&item["id"].as_i64().expect("id")).expect("MOD");
                let candidate = LeveledMod::from_source(
                    source,
                    item["level"].as_f64(),
                    item["buffLevel"].as_f64(),
                );
                calc_income_mod(
                    tables,
                    char_id,
                    &request.settings,
                    &candidate,
                    None,
                    Some(base_value),
                )
            }
            "mod_replace" => {
                let source = tables.mods.get(&item["id"].as_i64().expect("id")).expect("MOD");
                let candidate = LeveledMod::from_source(
                    source,
                    item["level"].as_f64(),
                    item["buffLevel"].as_f64(),
                );
                calc_replacement_mod_income(
                    tables,
                    char_id,
                    &request.settings,
                    None,
                    ModSlotKey::Char,
                    item["index"].as_f64().expect("index") as usize,
                    &candidate,
                    None,
                    Some(base_value),
                )
            }
            "mod_remove" => calc_equipped_mod_income(
                tables,
                char_id,
                &request.settings,
                None,
                ModSlotKey::Char,
                item["index"].as_f64().expect("index") as usize,
                None,
                Some(base_value),
            ),
            "buff_remove" => calc_equipped_buff_income(
                tables,
                char_id,
                &request.settings,
                item["name"].as_str().expect("name"),
                item.get("source"),
                None,
                Some(base_value),
            ),
            other => panic!("未覆盖的条目 {other}"),
        };
        expected.insert(key, value);
    }
    for (key, expected_value) in expected {
        let actual = values[&key].as_f64().expect("收益数值");
        let tolerance = 1e-9 * expected_value.abs().max(1.0);
        assert!(
            (actual - expected_value).abs() <= tolerance,
            "{key}: 快路径 {actual} vs 全量 {expected_value}（差 {}）",
            actual - expected_value
        );
    }
}

fn online_case() -> (i64, Value) {
    let fixture = fixture("dobapp_OkdnBN3OlC");
    let char_id = fixture["request"]["charId"].as_i64().expect("charId");
    (char_id, fixture["request"]["settings"].clone())
}

#[test]
fn income_fast_path_matches_full_rebuild() {
    let tables = tables();
    let session = open_session();
    let (char_id, settings_value) = online_case();
    let request = BuildRequest::from_json(&json!({
        "charId": char_id,
        "settings": settings_value.clone(),
    }))
    .expect("请求解析");

    let mut items: Vec<Value> = Vec::new();
    let mut buff_names: Vec<String> = tables.buffs.keys().cloned().collect();
    buff_names.sort();
    let mut picked = 0;
    for name in buff_names {
        if name == "自定义BUFF" {
            continue;
        }
        let Some(raw) = tables.buffs.get(&name) else { continue };
        if raw.str_ref("等级来源").is_some() {
            continue;
        }
        let buff = probe_buff(&raw.clone().into_value());
        if SKILL_LEVEL_KEYS.iter().any(|key| {
            buff.props.contains_key(*key)
                || buff.attr_expressions.iter().any(|(name, _)| name.as_str() == *key)
        }) {
            continue;
        }
        items.push(json!({
            "key": format!("buff:{name}"),
            "kind": "buff_add",
            "name": name,
            "level": 5,
            "coverage": 0.5,
        }));
        picked += 1;
        if picked >= 8 {
            break;
        }
    }
    let mut mod_ids: Vec<i64> = Vec::new();
    for slot in request.settings.active_slots(0) {
        if let Some((id, _)) = slot
            && !mod_ids.contains(id)
        {
            mod_ids.push(*id);
        }
    }
    for id in mod_ids.iter().take(4) {
        items.push(json!({
            "key": format!("mod:{id}"),
            "kind": "mod_add",
            "id": id,
            "level": 10,
            "buffLevel": 10,
        }));
    }
    for (index, id) in mod_ids.iter().take(2).enumerate() {
        items.push(json!({
            "key": format!("replace:{index}:{id}"),
            "kind": "mod_replace",
            "slot": "charMods",
            "index": index,
            "id": id,
            "level": 10,
            "buffLevel": 10,
        }));
    }
    for index in [0usize, 3] {
        items.push(json!({
            "key": format!("remove:{index}"),
            "kind": "mod_remove",
            "slot": "charMods",
            "index": index,
        }));
    }
    assert!(items.len() >= 12, "夹具应产生足够候选");
    compare_fast(&tables, session, char_id, &settings_value, &items);
}

#[test]
fn income_fast_path_matches_buff_remove() {
    let tables = tables();
    let session = open_session();
    let (char_id, settings_value) = online_case();
    let request = BuildRequest::from_json(&json!({
        "charId": char_id,
        "settings": settings_value.clone(),
    }))
    .expect("请求解析");
    let items = buff_remove_items(&tables, char_id, &request);
    assert!(items.len() > 8, "夹具应产生足够候选");
    compare_fast(&tables, session, char_id, &settings_value, &items);
}

#[test]
fn income_fast_path_matches_buff_remove_transcend() {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests");
    path.push("fixtures");
    path.push("transcend_raw_data.json");
    let data = std::fs::read_to_string(&path).expect("transcend_raw_data");
    let tables = BuildPayload::from_json(&data).expect("建表").tables;
    let session = open_session_with(&data);
    let cases = fixture("transcend_raw_case");
    let case = cases["cases"]
        .as_array()
        .and_then(|cases| {
            cases
                .iter()
                .find(|case| case["name"].as_str() == Some("chest-1017-昂扬"))
        })
        .expect("缺少升华用例");
    let char_id = case["charId"].as_i64().expect("charId");
    let settings_value = case["settings"].clone();
    let request = BuildRequest::from_json(&json!({
        "charId": char_id,
        "settings": settings_value.clone(),
    }))
    .expect("请求解析");
    let items = buff_remove_items(&tables, char_id, &request);
    assert!(items.len() > 100, "升华夹具应产生大量派生条目");
    compare_fast(&tables, session, char_id, &settings_value, &items);
}

#[test]
fn income_fast_path_matches_with_sparse_slots() {
    let tables = tables();
    let session = open_session();
    let (char_id, mut settings_value) = online_case();
    // 中段空槽：mod_add 补首个空槽（紧凑位置 1）；mod_replace 命中空槽时按插入处理
    settings_value["charMods"][1] = Value::Null;
    settings_value["charMods"][2] = Value::Null;
    let request = BuildRequest::from_json(&json!({
        "charId": char_id,
        "settings": settings_value.clone(),
    }))
    .expect("请求解析");
    let mod_id = request.settings.active_slots(0)[0]
        .as_ref()
        .expect("槽 0 已装备")
        .0;
    let items = vec![
        json!({"key": "add", "kind": "mod_add", "id": mod_id, "level": 10}),
        json!({
            "key": "replace-full",
            "kind": "mod_replace",
            "slot": "charMods",
            "index": 0,
            "id": mod_id,
            "level": 10,
        }),
        json!({
            "key": "replace-hole",
            "kind": "mod_replace",
            "slot": "charMods",
            "index": 1,
            "id": mod_id,
            "level": 10,
        }),
        json!({"key": "remove", "kind": "mod_remove", "slot": "charMods", "index": 3}),
    ];
    compare_fast(&tables, session, char_id, &settings_value, &items);
}

/// 批内顺序无关性回归：replace-self 收益必须恒为 0，与批内前序条目无关。
///
/// 回归背景：探针回滚曾把 `memo.version` 计数器回退到快照值，版本号被重用；
/// `dot_cache` / `mod_maps_cache` 以版本号为键且命中即信，后续探针在重用到的
/// 版本号上读到前一探针不同内容下的缓存，self-replace 收益出现 ±1.x% 的漂移
/// （本用例 焚炎紊乱 在 不息 探针之后读数 -1.37%）。
#[test]
fn income_batch_order_independent() {
    let session = open_session();
    let settings = fixture("income_order_settings");
    let self_item = json!({
        "key": "self", "kind": "mod_replace", "slot": "charMods", "index": 2,
        "id": 51932, "level": 10, "buffLevel": 5,
    });
    let polluter = json!({
        "key": "polluter", "kind": "mod_replace", "slot": "charMods", "index": 2,
        "id": 51316, "level": 10, "buffLevel": 3,
    });
    let base = json!({ "charId": 3104, "settings": settings });

    let solo = run_income(session, &json!({ "base": base.clone(), "items": [self_item.clone()] }));
    assert_eq!(
        solo["values"]["self"].as_f64().expect("self 值"),
        0.0,
        "单项 self-replace 应为 0"
    );

    let batch = run_income(
        session,
        &json!({ "base": base.clone(), "items": [polluter.clone(), self_item.clone()] }),
    );
    assert_eq!(
        batch["values"]["self"].as_f64().expect("self 值"),
        0.0,
        "污染者在前时 self-replace 仍应为 0"
    );

    let reversed = run_income(
        session,
        &json!({ "base": base.clone(), "items": [self_item.clone(), polluter.clone()] }),
    );
    assert_eq!(
        reversed["values"]["self"].as_f64().expect("self 值"),
        0.0,
        "self 在前时收益应为 0"
    );
    assert_eq!(
        batch["values"]["polluter"].as_f64().expect("polluter 值"),
        reversed["values"]["polluter"].as_f64().expect("polluter 值"),
        "同一候选在批内不同位置应同值"
    );
}
