//! 升华装备自动生成（`dobcc_autogear`）原生搜索的行为测试。
//!
//! 数据用 `transcend_raw_data.json`（基础模块 + 三个升华数据模块），设置用
//! `transcend_raw_case.json` 的线上存储形态；先把激活变体同步到顶层三组并去掉变体
//! （与 TS 请求准备同口径），再跑原生搜索。

mod common;

use dob_calc_core::autogear::{AutogearRequest, AutogearSide, GearSide, autogear};
use dob_calc_core::config::CharSettings;
use dob_calc_core::session::BuildPayload;
use dob_calc_core::tables::BuildTables;
use serde_json::{Value, json};

fn tables() -> BuildTables {
    let path = common::fixture_dir().join("transcend_raw_data.json");
    let text = std::fs::read_to_string(&path).expect("缺少升华数据夹具");
    BuildPayload::from_json(&text)
        .expect("升华数据夹具建表失败")
        .tables
}

/// 升华装备数据模块（断言用；与建表同源）。
fn season_modules() -> Value {
    common::load_fixture("transcend_raw_data")["dnaseasonequip.data"].clone()
}

/// 取一个启用升华的线上形态 settings，并把激活变体同步到顶层（去变体）。
fn prepared_case(name: &str) -> (i64, CharSettings, Value) {
    let cases = common::load_fixture("transcend_raw_case");
    let case = cases["cases"]
        .as_array()
        .expect("cases")
        .iter()
        .find(|case| case["name"].as_str() == Some(name))
        .unwrap_or_else(|| panic!("缺少用例 {name}"));
    let char_id = case["charId"].as_i64().expect("charId");
    let mut raw = case["settings"].clone();
    // 夹具只记录协战角色与载荷，不记录武器：补一把合法武器让协战侧可装配（生产由 teamBuild 提供）
    let team1 = raw.get("team1").and_then(|value| value.as_i64()).unwrap_or(0);
    let team1_weapon = raw.get("team1Weapon").and_then(|value| value.as_i64()).unwrap_or(0);
    if team1 > 0 && team1_weapon == 0 {
        raw["team1Weapon"] = serde_json::json!(10206);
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

fn slot_type_of(slot_id: i64) -> i64 {
    const SLOT_INDEX_TO_TYPE: [i64; 17] =
        [0, 1, 2, 3, 4, 5, 6, 7, 7, 8, 9, 10, 11, 8, 9, 10, 11];
    if (1..=16).contains(&slot_id) {
        SLOT_INDEX_TO_TYPE[slot_id as usize]
    } else {
        0
    }
}

/// 槽型最大镶嵌孔数（读数据模块 `slots[].maxInlayCount`）。
fn max_inlay(modules: &Value, slot_type: i64) -> usize {
    modules["slots"]
        .as_array()
        .and_then(|slots| {
            slots
                .iter()
                .find(|slot| slot["id"].as_i64() == Some(slot_type))
        })
        .and_then(|slot| slot["maxInlayCount"].as_f64())
        .map(|value| (value + 0.5).floor().max(0.0) as usize)
        .unwrap_or(0)
}

/// 暗金目录里的槽型。
fn unique_slot(modules: &Value, unique_id: i64) -> Option<i64> {
    modules["uniqueEquips"]
        .as_array()?
        .iter()
        .find(|equip| equip["id"].as_i64() == Some(unique_id))
        .and_then(|equip| equip["slot"].as_i64())
}

#[test]
fn 主控整套生成_槽位齐全且确定性可复现() {
    let tables = tables();
    let modules = season_modules();
    let (char_id, settings, raw) = prepared_case("chest-1017-昂扬");
    let request = AutogearRequest {
        char_id,
        settings,
        target_sides: vec![GearSide::Main],
        labels: Default::default(),
        sides: vec![AutogearSide {
            side: GearSide::Main,
            owner_char_id: char_id,
            slot_ids: vec![1, 6, 8],
            baseline: baseline_of(&raw, "mainGear"),
        }],
    };
    let result = autogear(&tables, &request).expect("autogear 失败");

    let main = &result.groups["main"];
    assert_eq!(main.len(), 3);
    for entry in main {
        let slot_id = entry["slotId"].as_i64().expect("slotId");
        let slot_type = slot_type_of(slot_id);
        assert!((1..=8).contains(&slot_id));
        let random = entry["randomAffixIds"].as_array().expect("randomAffixIds");
        // 品质 5 / 暗金固定 4 条随机词条：收益耗尽也应补满（补位优先生存类），不得产出残缺装备
        assert_eq!(random.len(), 4, "槽 {slot_id} 随机词条应固定 4 条，实际 {random:?}");
        let gems = entry["gemIds"].as_array().expect("gemIds");
        assert_eq!(
            gems.len(),
            max_inlay(&modules, slot_type),
            "槽 {slot_id} 宝石孔数不符"
        );
        if let Some(unique_id) = entry["uniqueId"].as_i64() {
            assert_eq!(
                unique_slot(&modules, unique_id),
                Some(slot_type),
                "暗金槽型不符"
            );
        }
    }
    assert!(result.log.iter().any(|line| line.contains("回溯复核")));

    let again = autogear(&tables, &request).expect("autogear 重跑失败");
    assert_eq!(result.to_json(), again.to_json(), "两次生成结果不一致");
}

#[test]
fn 主控护胸_伤害收益耗尽后按生存选词条与最高档宝石() {
    let tables = tables();
    let modules = season_modules();
    let (char_id, settings, raw) = prepared_case("chest-1017-昂扬");
    let request = AutogearRequest {
        char_id,
        settings,
        target_sides: vec![GearSide::Main],
        labels: Default::default(),
        sides: vec![AutogearSide {
            side: GearSide::Main,
            owner_char_id: char_id,
            slot_ids: vec![2],
            baseline: baseline_of(&raw, "mainGear"),
        }],
    };
    let result = autogear(&tables, &request).expect("autogear 失败");
    let entry = &result.groups["main"][0];
    let random: Vec<i64> = entry["randomAffixIds"]
        .as_array()
        .expect("randomAffixIds")
        .iter()
        .filter_map(Value::as_i64)
        .collect();
    // 护胸基础词条无伤害：随机池没有伤害正收益，应选减伤 / 生命 / 防御 / 护盾
    assert!(random.contains(&1061), "应优先减伤，实际 {random:?}");
    assert!(result.log.iter().any(|line| line.contains("无伤害收益")));
    // 宝石阶段同样没有伤害收益：应取生存评分最高的档位（数据里最高档 id 以 5 结尾）
    let gems: Vec<i64> = entry["gemIds"]
        .as_array()
        .expect("gemIds")
        .iter()
        .filter_map(Value::as_i64)
        .collect();
    assert_eq!(gems.len(), max_inlay(&modules, slot_type_of(2)));
    assert!(
        gems.iter().all(|id| id % 10 == 5),
        "宝石应取最高档生存宝石，实际 {gems:?}"
    );
}

#[test]
fn 协战一整套生成_按团队合计评估() {
    let tables = tables();
    let (char_id, settings, raw) = prepared_case("assist1-1512-四槽位-太古终锻");
    let owner_char_id = settings.team1.expect("用例应配置协战一角色");
    let request = AutogearRequest {
        char_id,
        settings,
        target_sides: vec![GearSide::Main, GearSide::Assist1],
        labels: Default::default(),
        sides: vec![AutogearSide {
            side: GearSide::Assist1,
            owner_char_id,
            slot_ids: vec![9, 12],
            baseline: baseline_of(&raw, "assist1Gear"),
        }],
    };
    let result = autogear(&tables, &request).expect("autogear 失败");
    let assist = &result.groups["assist1"];
    assert_eq!(assist.len(), 2);
    for entry in assist {
        let slot_id = entry["slotId"].as_i64().expect("slotId");
        assert!((9..=12).contains(&slot_id));
        // 槽型 8-11 上游无孔
        assert!(entry["gemIds"].as_array().expect("gemIds").is_empty());
        // 无伤害收益时应补生存词条（防御 / 生命 / 护盾 / 减伤）
        let random: Vec<i64> = entry["randomAffixIds"]
            .as_array()
            .expect("randomAffixIds")
            .iter()
            .filter_map(Value::as_i64)
            .collect();
        assert!(
            random.iter().any(|id| [1501, 1502, 1503, 1517].contains(id)),
            "协战随机词条应含生存词条，实际 {random:?}"
        );
    }
    assert!(result.log.iter().any(|line| line.contains("协战一")));
}
