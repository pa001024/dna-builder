//! parity 测试公共桩：容差 helper + 夹具加载 + `evaluate_build` 薄封装。
//! 口径见 spec §6.3（抄 dob-app `fixture_tests::assert_close`）：
//! 期望绝对值 < 1e-9 时退化为绝对误差 1e-9，否则取 `max(|exp|×1e-6, 1e-9)`。
//! 只调 spec §4.1 的公开 API（`evaluate_build` / `TableBuilder::build` /
//! CorePort 广播的 `BuildRequest`）；`evaluate_expressions` 落地后补批量探针。
//! 夹具形态（`tools/extract-calc-fixtures.ts` 产出，见 `tests/fixtures/README.md`）：
//! `{meta, request: {charId, settings}, expected}`；settings 即 TS `CharSettings`
//! JSON（`CharSettings::from_json` 容错解析），expected 键随 kind 而异。

#![allow(dead_code)]

use std::collections::BTreeMap;
use std::path::PathBuf;

use serde_json::Value;

use dob_calc_core::evaluate::BuildRequest;

/// spec §6.3 容差：`|exp|<1e-9 → 1e-9 else max(|exp|×1e-6, 1e-9)`。
pub fn assert_close(actual: f64, expected: f64, label: &str) {
    let tolerance = if expected.abs() < 1e-9 {
        1e-9
    } else {
        (expected.abs() * 1e-6).max(1e-9)
    };
    assert!(
        (actual - expected).abs() <= tolerance,
        "{label}: 本地 {actual} vs 上游 {expected}（差 {}）",
        actual - expected
    );
}

/// 缺失字段按 0 处理的属性取值（上游面板只记录非零项，缺键即零）。
pub fn attr(map: &BTreeMap<String, f64>, key: &str) -> f64 {
    map.get(key).copied().unwrap_or(0.0)
}

/// 升华合并数据包文本：`modules.json` 基础模块 + `transcend_raw_data.json` 升华增量。
pub fn transcend_modules_json() -> String {
    let base = std::fs::read_to_string(fixture_dir().join("modules.json")).expect("缺少 modules.json");
    let extra = std::fs::read_to_string(fixture_dir().join("transcend_raw_data.json"))
        .expect("缺少升华数据夹具");
    let mut merged: Value = serde_json::from_str(&base).expect("modules.json 不是合法 JSON");
    let extra: Value = serde_json::from_str(&extra).expect("升华数据夹具不是合法 JSON");
    for (key, value) in extra.as_object().expect("升华数据夹具必须是对象") {
        merged[key.clone()] = value.clone();
    }
    serde_json::to_string(&merged).expect("合并数据序列化失败")
}

/// 升华建表：`modules.json` 基础模块 + `transcend_raw_data.json` 升华增量合并。
pub fn transcend_tables() -> dob_calc_core::tables::BuildTables {
    dob_calc_core::session::BuildPayload::from_json(&transcend_modules_json())
        .expect("升华数据夹具建表失败")
        .tables
}

/// 夹具目录（相对 crate 根，即 `crates/dob-calc-core/tests/fixtures`）。
pub fn fixture_dir() -> PathBuf {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests");
    path.push("fixtures");
    path
}

/// 读取单个夹具 JSON：优先独立文件（大体积数据包），否则查 `cases.json` 合并袋。
pub fn load_fixture(name: &str) -> Value {
    let path = fixture_dir().join(format!("{name}.json"));
    if let Ok(text) = std::fs::read_to_string(&path) {
        let mut doc: Value =
            serde_json::from_str(&text).unwrap_or_else(|_| panic!("夹具 {name} 不是合法 JSON"));
        // 独立夹具自带 shared 袋时：cases / 顶层字段内的 $ref 就地展开
        if doc.get("shared").is_some() {
            let shared = doc["shared"].clone();
            if let Some(cases) = doc.get_mut("cases") {
                let resolved = resolve_refs(cases.take(), &shared);
                doc["cases"] = resolved;
            }
        }
        return doc;
    }
    static CASES: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    let cases = CASES.get_or_init(|| {
        let path = fixture_dir().join("cases.json");
        let text =
            std::fs::read_to_string(&path).unwrap_or_else(|_| panic!("缺少夹具 {}", path.display()));
        serde_json::from_str(&text).unwrap_or_else(|_| panic!("cases.json 不是合法 JSON"))
    });
    let value = &cases["cases"][name];
    assert!(!value.is_null(), "cases.json 没有夹具 {name}");
    resolve_refs(value.clone(), &cases["shared"])
}

/// 递归展开 `$ref`：`{"$ref": <hash>}` 整体替换为 shared 袋对应值（内部同样展开）。
fn resolve_refs(mut node: Value, shared: &Value) -> Value {
    match &mut node {
        Value::Object(map) => {
            if map.len() == 1 {
                if let Some(reference) = map.get("$ref").and_then(Value::as_str) {
                    let target = shared[reference].clone();
                    assert!(!target.is_null(), "cases.json shared 缺 {reference}");
                    return resolve_refs(target, shared);
                }
            }
            for value in map.values_mut() {
                let resolved = resolve_refs(value.take(), shared);
                *value = resolved;
            }
            node
        }
        Value::Array(items) => {
            for value in items.iter_mut() {
                let resolved = resolve_refs(value.take(), shared);
                *value = resolved;
            }
            node
        }
        _ => node,
    }
}

/// 数据包版本（`packages/data/package.json`）；夹具 `tsBaseline` 应与之对齐，
/// 不一致即夹具是旧版数据抽取的，需要重跑 `tools/extract-calc-fixtures.ts`。
pub fn data_package_version() -> String {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.pop();
    path.pop();
    path.push("packages");
    path.push("data");
    path.push("package.json");
    let text =
        std::fs::read_to_string(&path).unwrap_or_else(|_| panic!("缺少 {}", path.display()));
    serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|json| json["version"].as_str().map(str::to_string))
        .unwrap_or_else(|| panic!("{} 没有 version 字段", path.display()))
}

/// 按夹具 `request` 装配 `BuildRequest`（settings 走 `CharSettings::from_json` 容错口径）。
/// timeline 由 FlowPort 拥有类型反序列化；失败（形状不符）时按缺省（无时间轴）处理。
pub fn request_from_fixture(fixture: &Value) -> BuildRequest {
    let raw = serde_json::json!({
        "charId": fixture["request"]["charId"],
        "settings": fixture["request"]["settings"],
        "seed": fixture["request"].get("seed"),
        "timeline": fixture["request"].get("timeline"),
    });
    BuildRequest::from_json(&raw).expect("夹具 request 形状非法")
}

/// 断言两个属性映射在容差内一致（期望侧缺键按 0，实际侧多余键忽略：
/// 上游面板只记录非零项，零值键可能缺失；反向（实际多余非零键）由单测逐键覆盖）。
pub fn assert_attrs_close(
    actual: &std::collections::BTreeMap<String, f64>,
    expected: &Value,
    label: &str,
) {
    let Some(map) = expected.as_object() else {
        panic!("{label}: expected 不是对象");
    };
    for (key, value) in map {
        let Some(number) = value.as_f64() else {
            continue;
        };
        assert_close(
            actual.get(key).copied().unwrap_or(0.0),
            number,
            &format!("{label} {key}"),
        );
    }
}
