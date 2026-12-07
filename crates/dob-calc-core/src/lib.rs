//! dob-calc-core：CharBuild 计算流程的跨平台 Rust 实现。
//! std-only，可编译到任意平台
//! （含 `wasm32-unknown-unknown`）：无 FS/网络/线程/时间依赖，无平台 `cfg` 门控
//! （仅 `prof` 特性开关）。
//! 对外只有三件套：建表（[`TableBuilder::build`]）/ 求值（[`evaluate_build`]）/
//! C ABI（[`capi`]，wasm/cdylib 用）。`BuildPayload` 会话只给 capi 用，
//! rlib 调用方自定缓存策略。

#[macro_use]
pub mod prof;
pub mod additional_damage;
mod ast_eval;
mod ast_parser;
mod attributes;
pub mod attrmap;
pub mod autobuild;
pub mod autogear;
pub mod buff_exclusion;
pub mod buff_level;
pub mod capi;
pub mod carried;
pub(crate) mod closure;
pub mod config;
mod const_tables;
pub mod context;
mod damage;
pub mod damage_truth;
mod dynamic;
pub mod engine;
pub mod error;
pub mod evaluate;
mod expr_compile;
pub mod income;
pub mod limits;
mod log_stream;
pub mod models;
mod pet;
pub mod record;
pub mod session;
pub mod tables;
mod target_compile;
pub(crate) mod templates;
pub mod timeline;
pub mod trace_effects;
pub mod transcend;
pub mod transcend_resolve;

pub use ast_eval::Evaluator;
pub use attrmap::AttrMap;
pub use autobuild::{AutobuildOptions, AutobuildRequest, AutobuildResult, ModCandidate, autobuild};
pub use error::CalcError;
pub use evaluate::{
    BuffScope, BuildRequest, BuildResult, CalcSession, DamageBreakdown, ExpressionResult,
    PanelSelection, PanelsRequest, SkillFieldView, evaluate_build, evaluate_expressions,
    evaluate_panels, macros, panels_for, skill_fields_for,
};
pub use income::{ModSlotKey, WeaponCandidate, calc_weapon_replacement_incomes};
pub use session::{BuildPayload, ModulesJson};
pub use tables::{BuildTables, TableBuilder};
pub use timeline::RawTimelineData;

#[cfg(test)]
pub(crate) mod test_fixtures {
    use serde_json::Value;
    use std::path::PathBuf;

    /// 读取合并夹具袋 `cases.json` 中的具名用例（`$ref` 就地展开）。
    pub(crate) fn load_case(name: &str) -> Value {
        static CASES: std::sync::OnceLock<Value> = std::sync::OnceLock::new();
        let cases = CASES.get_or_init(|| {
            let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
            path.push("tests");
            path.push("fixtures");
            path.push("cases.json");
            let text = std::fs::read_to_string(&path)
                .unwrap_or_else(|_| panic!("missing {}", path.display()));
            serde_json::from_str(&text).expect("cases.json")
        });
        let value = cases["cases"][name].clone();
        assert!(!value.is_null(), "cases.json has no case {name}");
        resolve_refs(value, &cases["shared"])
    }

    fn resolve_refs(mut node: Value, shared: &Value) -> Value {
        match &mut node {
            Value::Object(map) => {
                if map.len() == 1 {
                    if let Some(reference) = map.get("$ref").and_then(Value::as_str) {
                        let target = shared[reference].clone();
                        assert!(!target.is_null(), "cases.json shared missing {reference}");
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
}

