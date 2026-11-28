//! `等级来源` BUFF 等级解析 parity：Rust 直接从完整 settings 求来源侧有效技能等级。

use dob_calc_core::buff_level::resolve_side_buff_levels;
use dob_calc_core::config::{CharSettings, TranscendSide};
use dob_calc_core::session::BuildPayload;
use dob_calc_core::tables::BuildTables;
use serde_json::json;
use std::path::PathBuf;

fn tables() -> BuildTables {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests");
    path.push("fixtures");
    path.push("modules.json");
    let text = std::fs::read_to_string(&path).expect("modules.json");
    BuildPayload::from_json(&text).expect("tables").tables
}

fn settings(value: serde_json::Value) -> CharSettings {
    CharSettings::from_json(&value)
}

#[test]
fn level_source_uses_payload_skill_bonus() {
    let tables = tables();
    let settings = settings(json!({
        "charLevel": 80,
        "charSkillLevel": [10, 10, 10],
        "meleeWeapon": 0,
        "rangedWeapon": 0,
        "auraMod": 0,
        "traceOffRoots": [1, 2, 3, 4, 5, 6, 7],
        "buffs": [["菲娜Q", 12]],
        "transcendEffects": {
            "excludesCarried": true,
            "main": { "buffs": [{ "data": { "名称": "测试·Q技能等级", "attr": { "Q技能等级": 5 } }, "level": 1 }] }
        }
    }));
    // 存档等级 12 不参与：基础 Q10 + 载荷三键 +5 = 15
    assert_eq!(
        resolve_side_buff_levels(&tables, &settings, TranscendSide::Main, Some(1801)),
        vec![15.0]
    );
}

#[test]
fn level_source_resolves_cross_side_skill_and_assist_own_buff() {
    let tables = tables();
    let settings = settings(json!({
        "charLevel": 80,
        "charSkillLevel": [10, 10, 10],
        "meleeWeapon": 0,
        "rangedWeapon": 0,
        "auraMod": 0,
        "traceOffRoots": [1, 2, 3, 4, 5, 6, 7],
        "buffs": [["菲娜Q", 12]],
        "team1": 1801,
        "team1Weapon": 20509,
        "assist1": {
            "charLevel": 80,
            "charSkillLevel": [10, 10, 10],
            "traceLevel": 0,
            "traceOffRoots": [1, 2, 3, 4, 5, 6, 7],
            "customBuff": [["Q技能等级", 10]],
            "buffs": [["自定义BUFF", 1], ["菲娜被动(自身)", 1]]
        }
    }));
    // 主控 buff 引用菲娜 Q → 来源侧协战一：基础 Q10 + 自定义三键 +10 = 20
    assert_eq!(
        resolve_side_buff_levels(&tables, &settings, TranscendSide::Main, Some(1501)),
        vec![20.0]
    );
    // 协战自身 `等级来源 P`：基础被动 10（Q 加成不串槽）；自定义 BUFF 无来源保留存档等级
    assert_eq!(
        resolve_side_buff_levels(&tables, &settings, TranscendSide::Assist1, Some(1501)),
        vec![1.0, 10.0]
    );
}

#[test]
fn buffs_without_level_source_keep_stored_level() {
    let tables = tables();
    let settings = settings(json!({
        "charLevel": 80,
        "charSkillLevel": [10, 10, 10],
        "meleeWeapon": 0,
        "rangedWeapon": 0,
        "auraMod": 0,
        "traceOffRoots": [1, 2, 3, 4, 5, 6, 7],
        "buffs": [["全盛·振奋", 3]]
    }));
    assert_eq!(
        resolve_side_buff_levels(&tables, &settings, TranscendSide::Main, Some(1801)),
        vec![3.0]
    );
}


