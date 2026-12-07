//! examples 共享夹具读取：散文件优先，缺失时回退 cases.json 合并袋（$ref 就地展开）。

use serde_json::Value;
use std::path::PathBuf;

pub fn fixture_dir() -> PathBuf {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests");
    path.push("fixtures");
    path
}

pub fn load_case(name: &str) -> Value {
    let path = fixture_dir().join(format!("{name}.json"));
    if let Ok(text) = std::fs::read_to_string(&path) {
        return serde_json::from_str(&text).unwrap_or_else(|_| panic!("夹具 {name} 不是合法 JSON"));
    }
    static CASES: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
    let cases = CASES.get_or_init(|| {
        let path = fixture_dir().join("cases.json");
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|_| panic!("缺少夹具 {}", path.display()));
        serde_json::from_str(&text).unwrap_or_else(|_| panic!("cases.json 不是合法 JSON"))
    });
    let value = cases["cases"][name].clone();
    assert!(!value.is_null(), "cases.json 没有夹具 {name}");
    resolve_refs(value, &cases["shared"])
}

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
