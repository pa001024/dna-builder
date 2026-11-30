//! 裸 `transcend` 配置（SDK 口径）→ 载荷 → 求值 parity。
//!
//! 夹具 `transcend_raw_data.json` = 基础模块 + `dnaseasonequip` / `dnaseasonprogress` /
//! `transcendbuff` 三个数据模块；`transcend_raw_case.json` 的每个用例是 TS
//! `serializeCharSettingsForShare` 产出的线上存储形态 settings、TS 实跑 target / attributes，
//! 以及 TS `withWasmTranscendPayload` 的逐侧载荷（用于校验 Rust 原生派生结果）。
//!
//! 载荷比较按语义口径：数字容差（两端浮点计算顺序不同会差 1 ulp）、对象键缺省与 `null` 等价、
//! BUFF 顺序必须一致。

mod common;

use std::collections::{BTreeMap, HashSet};

use common::{assert_attrs_close, assert_close, fixture_dir};
use dob_calc_core::config::{CharSettings, TranscendEffectSet, TranscendPayload};
use dob_calc_core::evaluate::{BuildRequest, CalcSession};
use dob_calc_core::session::BuildPayload;
use serde_json::Value;

fn tables() -> dob_calc_core::tables::BuildTables {
    let path = fixture_dir().join("transcend_raw_data.json");
    let text = std::fs::read_to_string(&path).expect("缺少升华数据夹具");
    BuildPayload::from_json(&text)
        .expect("升华数据夹具建表失败")
        .tables
}

/// 语义相等：数字容差；对象键缺省与显式 `null` 等价（TS `undefined` 不落 JSON）。
fn value_close(left: &Value, right: &Value) -> bool {
    match (left, right) {
        (Value::Number(left), Value::Number(right)) => match (left.as_f64(), right.as_f64()) {
            (Some(left), Some(right)) => {
                (left - right).abs() <= 1e-9 * (1.0 + left.abs().max(right.abs()))
            }
            _ => false,
        },
        (Value::Object(left), Value::Object(right)) => {
            let mut keys: HashSet<&str> = left.keys().map(String::as_str).collect();
            keys.extend(right.keys().map(String::as_str));
            keys.into_iter()
                .all(|key| match (left.get(key), right.get(key)) {
                    (None, Some(Value::Null)) | (Some(Value::Null), None) => true,
                    (Some(left), Some(right)) => value_close(left, right),
                    _ => false,
                })
        }
        (Value::Array(left), Value::Array(right)) => {
            left.len() == right.len()
                && left
                    .iter()
                    .zip(right)
                    .all(|(left, right)| value_close(left, right))
        }
        _ => left == right,
    }
}

fn buff_json(buff: &dob_calc_core::config::TranscendBuff) -> Value {
    serde_json::json!({
        "data": Value::Object(buff.data.as_map().clone()),
        "level": buff.level,
        "coverage": buff.coverage,
    })
}

fn assert_effect_set_close(
    name: &str,
    side: &str,
    got: &TranscendEffectSet,
    want: &TranscendEffectSet,
) {
    assert_eq!(
        got.buffs.len(),
        want.buffs.len(),
        "{name} {side}: BUFF 数量不一致"
    );
    for (index, (got, want)) in got.buffs.iter().zip(want.buffs.iter()).enumerate() {
        assert!(
            value_close(&buff_json(got), &buff_json(want)),
            "{name} {side}: 第 {index} 条 BUFF 不一致\n  got  {}\n  want {}",
            buff_json(got),
            buff_json(want)
        );
    }
    assert_eq!(
        got.skill_replacements.len(),
        want.skill_replacements.len(),
        "{name} {side}: 技能替换数量不一致"
    );
    for (id, want) in &want.skill_replacements {
        let got = got
            .skill_replacements
            .get(id)
            .unwrap_or_else(|| panic!("{name} {side}: 缺少技能替换 {id}"));
        assert!(
            value_close(&got.to_canonical_value(), &want.to_canonical_value()),
            "{name} {side}: 技能替换 {id} 不一致\n  got  {}\n  want {}",
            got.to_canonical_value(),
            want.to_canonical_value()
        );
    }
}

fn assert_payload_close(name: &str, got: &TranscendPayload, want: &TranscendPayload) {
    assert_eq!(
        got.excludes_carried, want.excludes_carried,
        "{name}: excludesCarried"
    );
    assert_eq!(
        got.excludes_trace, want.excludes_trace,
        "{name}: excludesTrace"
    );
    assert_effect_set_close(name, "main", &got.main, &want.main);
    for (side, got, want) in [
        ("assist1", got.assist1.as_ref(), want.assist1.as_ref()),
        ("assist2", got.assist2.as_ref(), want.assist2.as_ref()),
    ] {
        match (got, want) {
            (Some(got), Some(want)) => assert_effect_set_close(name, side, got, want),
            (None, None) => {}
            _ => panic!("{name} {side}: 载荷存在性与 TS 不一致"),
        }
    }
}

#[test]
fn raw_transcend_settings_match_ts() {
    let tables = tables();
    let fixture = common::load_fixture("transcend_raw_case");
    let cases = fixture["cases"].as_array().expect("cases 必须是数组");
    assert!(!cases.is_empty(), "夹具至少包含一个用例");
    for case in cases {
        let name = case["name"].as_str().unwrap_or("?");
        let char_id = case["charId"].as_i64().expect("charId");
        let settings = CharSettings::from_json(&case["settings"]);
        assert!(
            settings.transcend_raw.is_some(),
            "{name}: 夹具必须包含原始 transcend 配置"
        );

        let expected_targets = &case["expected"];
        let derived = dob_calc_core::transcend_resolve::derive_payload(&tables, char_id, &settings)
            .unwrap_or_else(|| panic!("{name}: 应派生出载荷"));
        let expected_payload = TranscendPayload::from_json(&expected_targets["payload"])
            .unwrap_or_else(|| panic!("{name}: 期望载荷形状非法"));
        assert_payload_close(name, &derived, &expected_payload);

        let request = BuildRequest::from_json(&serde_json::json!({
            "charId": case["charId"],
            "settings": case["settings"],
        }))
        .expect("用例请求形状非法");
        let result = dob_calc_core::evaluate::evaluate_build(&tables, &request);
        assert_eq!(result.error, None, "{name}: 求值失败");
        assert_close(
            result.target_value,
            expected_targets["target"]
                .as_f64()
                .expect("expected.target"),
            &format!("{name} target"),
        );
        let mut attrs: BTreeMap<String, f64> = BTreeMap::new();
        attrs.extend(
            result
                .attributes
                .iter()
                .map(|(key, value)| (key.to_string(), *value)),
        );
        assert_attrs_close(&attrs, &expected_targets["attributes"], name);
    }
}

/// 按「升华·激昂号令」BUFF 的来源侧统计载荷内份数（ownerSide 缺省 = 本地）。
fn count_2015_by_owner(set: &TranscendEffectSet) -> BTreeMap<String, usize> {
    let mut counts: BTreeMap<String, usize> = BTreeMap::new();
    for buff in &set.buffs {
        if buff.data.text("名称") != "升华·激昂号令" {
            continue;
        }
        let owner = buff
            .data
            .obj("source")
            .text("ownerSide")
            .to_string();
        *counts.entry(owner).or_insert(0) += 1;
    }
    counts
}

#[test]
fn duplicate_unique_affix_applies_once_per_side_but_stacks_across_sides() {
    let tables = tables();
    let fixture = common::load_fixture("transcend_raw_case");
    let cases = fixture["cases"].as_array().expect("cases");
    let base = cases
        .iter()
        .find(|case| case["name"].as_str() == Some("unique-2015-队友昂扬"))
        .expect("缺少 2015 用例");
    let char_id = base["charId"].as_i64().expect("charId");
    let amulet_row = serde_json::json!([9, 1, 8, 210003, null, null, null, null, null, 2015]);

    // 同侧两件同暗金（协战一 9 / 10 号位各一件 210003）：受益侧只收到协战一一股
    // gearVariants 行布局：["A", mainGear, assist1Gear, assist2Gear]
    let mut slot10 = amulet_row.clone();
    slot10[0] = serde_json::json!(10);
    let mut slot13 = amulet_row.clone();
    slot13[0] = serde_json::json!(13);
    let mut same_side = base["settings"].clone();
    same_side["transcend"]["gearVariants"][0] = serde_json::json!(["A", [], [amulet_row, slot10], []]);
    let settings = CharSettings::from_json(&same_side);
    let payload = dob_calc_core::transcend_resolve::derive_payload(&tables, char_id, &settings)
        .expect("应派生出载荷");
    assert_eq!(
        count_2015_by_owner(&payload.main),
        BTreeMap::from([("assist1".to_string(), 1)]),
        "同侧重复专属词条只生效一次"
    );
    assert_eq!(
        count_2015_by_owner(payload.assist1.as_ref().expect("assist1 载荷")),
        BTreeMap::new(),
        "other 队友 BUFF 不注入装备者自身"
    );

    // 不同来源（协战一 + 协战二）各一件同暗金：受益侧两股叠加
    let mut cross_side = base["settings"].clone();
    cross_side["team2"] = serde_json::json!(1501);
    cross_side["transcend"]["gearVariants"][0] = serde_json::json!(["A", [], [amulet_row], [slot13]]);
    let settings = CharSettings::from_json(&cross_side);
    let payload = dob_calc_core::transcend_resolve::derive_payload(&tables, char_id, &settings)
        .expect("应派生出载荷");
    assert_eq!(
        count_2015_by_owner(&payload.main),
        BTreeMap::from([("assist1".to_string(), 1), ("assist2".to_string(), 1)]),
        "不同来源的同一专属词条在受益侧保留叠加"
    );
}

#[test]
fn raw_transcend_calc_session_matches_ts() {
    let tables = tables();
    let fixture = common::load_fixture("transcend_raw_case");
    let mut session = CalcSession::new(&tables);
    for case in fixture["cases"].as_array().expect("cases") {
        let name = case["name"].as_str().unwrap_or("?");
        let request = BuildRequest::from_json(&serde_json::json!({
            "charId": case["charId"],
            "settings": case["settings"],
        }))
        .expect("用例请求形状非法");
        let result = session.evaluate(&request);
        assert_eq!(result.error, None, "{name}: 会话求值失败");
        assert_close(
            result.target_value,
            case["expected"]["target"]
                .as_f64()
                .expect("expected.target"),
            &format!("{name} session target"),
        );
        let mut attrs: BTreeMap<String, f64> = BTreeMap::new();
        attrs.extend(
            result
                .attributes
                .iter()
                .map(|(key, value)| (key.to_string(), *value)),
        );
        assert_attrs_close(
            &attrs,
            &case["expected"]["attributes"],
            &format!("{name} session"),
        );
    }
}

#[test]
fn raw_transcend_without_modules_is_an_error_not_a_fork() {
    let path = fixture_dir().join("modules.json");
    let text = std::fs::read_to_string(&path).expect("缺少 modules.json");
    let tables = BuildPayload::from_json(&text)
        .expect("modules.json 建表失败")
        .tables;
    let fixture = common::load_fixture("transcend_raw_case");
    for case in fixture["cases"].as_array().expect("cases") {
        let name = case["name"].as_str().unwrap_or("?");
        let request = BuildRequest::from_json(&serde_json::json!({
            "charId": case["charId"],
            "settings": case["settings"],
        }))
        .expect("用例请求形状非法");
        let result = dob_calc_core::evaluate::evaluate_build(&tables, &request);
        assert!(
            result.error.is_some(),
            "{name}: 缺升华数据模块时必须报错，不能静默少算"
        );
        let mut session = CalcSession::new(&tables);
        let via_session = session.evaluate(&request);
        assert!(via_session.error.is_some(), "{name}: 会话路径同样必须报错");
    }
}
