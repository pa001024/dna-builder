//! 装备来源 BUFF 直连口径：不携带 `transcendEffects` 载荷时由 Rust 从三侧装备派生。
//!
//! 覆盖 §158：目标函数「启用」开关只影响合计，不影响协战装备提供的团队 BUFF；
//! wasm 载荷不再包含 carried，带载荷时同样由 Rust 派生。

use dob_calc_core::config::{AssistSettings, CharSettings};
use dob_calc_core::context::BuildContext;
use dob_calc_core::session::BuildPayload;
use dob_calc_core::tables::BuildTables;
use std::path::PathBuf;

fn tables() -> BuildTables {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests");
    path.push("fixtures");
    path.push("modules.json");
    let text = std::fs::read_to_string(&path).expect("modules.json");
    BuildPayload::from_json(&text).expect("tables").tables
}

fn char_id(tables: &BuildTables, name: &str) -> i64 {
    tables
        .chars
        .values()
        .find(|record| record.text("名称") == name)
        .map(|record| record.id("id").expect("id"))
        .unwrap_or_else(|| panic!("缺少角色 {name}"))
}

/// 贝蕾妮卡 + 幻景协战；`assist_mod` 为协战是否装备 51415（全盛·振奋：自身与队友增伤 0.2）。
fn team_settings(tables: &BuildTables, assist_mod: bool, assist_enabled: bool) -> CharSettings {
    let mut settings = CharSettings::default();
    settings.char_level = 80.0;
    settings.char_skill_level = [10.0, 10.0, 10.0];
    settings.melee_weapon = 0;
    settings.ranged_weapon = 0;
    settings.aura_mod = 0;
    settings.char_mods[0] = Some((51415, 10.0));
    settings.team1 = Some(char_id(tables, "幻景"));
    settings.team1_weapon = Some(20601);
    let mut assist_mods = vec![None; 8];
    if assist_mod {
        assist_mods[0] = Some((51415, 10.0));
    }
    settings.assist1 = Some(AssistSettings {
        char_level: 80.0,
        char_skill_level: [10.0, 10.0, 10.0],
        weapon_level: 80.0,
        weapon_refine: 5.0,
        enabled: assist_enabled,
        char_mods: assist_mods,
        ..Default::default()
    });
    settings
}

fn damage_bonus(tables: &BuildTables, settings: &CharSettings) -> f64 {
    let main_id = char_id(tables, "贝蕾妮卡");
    let mut context = BuildContext::new(tables, main_id, settings).expect("装配");
    context
        .calculate_attributes(false, false)
        .get("增伤")
        .copied()
        .unwrap_or(0.0)
}

/// 空装备主控：只保留角色本体与溯源设置，避免其它来源干扰断言。
fn bare_settings() -> CharSettings {
    let mut settings = CharSettings::default();
    settings.char_level = 80.0;
    settings.char_skill_level = [10.0, 10.0, 10.0];
    settings.melee_weapon = 0;
    settings.ranged_weapon = 0;
    settings.aura_mod = 0;
    settings
}

fn attrs_of(
    tables: &BuildTables,
    char_name: &str,
    settings: &CharSettings,
) -> std::collections::BTreeMap<String, f64> {
    let id = char_id(tables, char_name);
    let mut context = BuildContext::new(tables, id, settings).expect("装配");
    context.calculate_attributes(false, false).to_btree()
}

#[test]
fn trace_buffs_apply_without_payload() {
    let tables = tables();
    let mut off = bare_settings();
    off.trace_off_roots = Some(vec![1, 2, 3, 4, 5, 6, 7]);
    let baseline = attrs_of(&tables, "贝蕾妮卡", &off);

    let full = bare_settings();
    let attrs = attrs_of(&tables, "贝蕾妮卡", &full);
    // 1 溯 技能效益 0.08 × 3 层；2 溯 增伤 0.3
    assert!(
        (attrs.get("技能效益").copied().unwrap_or(0.0)
            - baseline.get("技能效益").copied().unwrap_or(0.0)
            - 0.24)
            .abs()
            < 1e-9
    );
    assert!(
        (attrs.get("增伤").copied().unwrap_or(0.0)
            - baseline.get("增伤").copied().unwrap_or(0.0)
            - 0.3)
            .abs()
            < 1e-9
    );
}

#[test]
fn assist_mod_team_buff_applies_without_payload() {
    let tables = tables();
    let baseline = damage_bonus(&tables, &team_settings(&tables, false, true));
    let with_assist = damage_bonus(&tables, &team_settings(&tables, true, true));
    assert!(
        (with_assist - baseline - 0.2).abs() < 1e-6,
        "协战 MOD 的团队增伤应计入主控：{baseline} → {with_assist}"
    );
}

/// 激扬寒波（51922）：数值 = min(持有者::攻击 × 0.209, 275)，持有者取装备该 MOD 的协战侧。
#[test]
fn carried_buff_uses_owner_attack_panel() {
    let tables = tables();
    let main_id = char_id(&tables, "贝蕾妮卡");
    let mut values: Vec<f64> = Vec::new();
    for level in [1.0, 80.0] {
        let mut settings = team_settings(&tables, false, true);
        {
            let assist = settings.assist1.as_mut().expect("assist1");
            assist.char_level = level;
            assist.char_mods[0] = Some((51922, 10.0));
        }
        let mut context = BuildContext::new(&tables, main_id, &settings).expect("装配");
        // `固定攻击` 不进属性表，按平值折进 `攻击`，因此用「装 / 不装 51922」的差值判定
        let attack_with = context
            .calculate_attributes(false, false)
            .get("攻击")
            .copied()
            .unwrap_or(0.0);
        let owner_attack = context
            .peer_attribute(dob_calc_core::context::AssistSide::Assist1, "攻击")
            .expect("协战攻击");
        let buff_value = context
            .buffs
            .iter()
            .find(|buff| buff.name == "激扬寒波")
            .and_then(|buff| buff.props.get("固定攻击").copied())
            .expect("激扬寒波 派生");

        let mut baseline = settings.clone();
        baseline.assist1.as_mut().expect("assist1").char_mods[0] = None;
        let attack_without = BuildContext::new(&tables, main_id, &baseline)
            .expect("装配")
            .calculate_attributes(false, false)
            .get("攻击")
            .copied()
            .unwrap_or(0.0);

        assert!(
            (buff_value - (owner_attack * 0.209).min(275.0)).abs() < 1e-6,
            "数值应按持有者面板换算：level={level} owner={owner_attack} value={buff_value}"
        );
        assert!(
            (attack_with - attack_without - buff_value).abs() < 0.011,
            "平值攻击应全额加到主控（面板保留 2 位）：{attack_without} + {buff_value} vs {attack_with}"
        );
        values.push(buff_value);
    }
    assert!(values[0] < values[1], "来源攻击随等级上升：{values:?}");
    assert!(values[1] <= 275.0, "不得超过上限：{values:?}");
}

#[test]
fn assist_disabled_still_provides_team_buff() {
    let tables = tables();
    let enabled = damage_bonus(&tables, &team_settings(&tables, true, true));
    let disabled = damage_bonus(&tables, &team_settings(&tables, true, false));
    assert!(
        (enabled - disabled).abs() < 1e-9,
        "目标函数停用只影响合计，不应移除协战装备 BUFF：{enabled} vs {disabled}"
    );
}

#[test]
fn payload_path_still_derives_carried() {
    let tables = tables();
    let mut settings = team_settings(&tables, true, true);
    // 本节只看装备来源：关闭溯源，避免载荷路径与直连的溯源口径差异干扰断言
    settings.trace_off_roots = Some(vec![1, 2, 3, 4, 5, 6, 7]);
    let plain = damage_bonus(&tables, &settings);
    // 新载荷只含溯源 / 升华（excludesCarried）：Rust 仍需从 settings 派生装备来源，载荷 BUFF 正常叠加
    let mut with_payload = settings.clone();
    with_payload.transcend_effects = Some(dob_calc_core::config::TranscendPayload::from_json(
        &serde_json::json!({
            "excludesCarried": true,
            "main": { "buffs": [{ "data": { "名称": "测试·升华增伤", "attr": { "增伤": 0.5 } }, "level": 1 }] }
        }),
    )
    .expect("payload"));
    let payload_value = damage_bonus(&tables, &with_payload);
    assert!(
        (payload_value - plain - 0.5).abs() < 1e-6,
        "新载荷不含 carried 时 Rust 应继续派生装备来源：{plain} + 0.5 vs {payload_value}"
    );
}

#[test]
fn legacy_payload_skips_carried_derivation() {
    let tables = tables();
    let mut settings = team_settings(&tables, true, true);
    settings.trace_off_roots = Some(vec![1, 2, 3, 4, 5, 6, 7]);
    let plain = damage_bonus(&tables, &settings);
    // 旧载荷未声明 excludesCarried：已由 TS 合成 carried，Rust 不再派生（无 excludesCarried 的夹具兼容）
    let mut with_payload = settings.clone();
    with_payload.transcend_effects = Some(
        dob_calc_core::config::TranscendPayload::from_json(
            &serde_json::json!({ "main": { "buffs": [] } }),
        )
        .expect("payload"),
    );
    let payload_value = damage_bonus(&tables, &with_payload);
    assert!(
        (payload_value - plain + 0.2).abs() < 1e-6,
        "旧载荷路径不派生 carried：{plain} - 0.2 vs {payload_value}"
    );
}

/// 收益移除口径：命中结构化来源时按实例剔除，不命中时原样保留。
/// 「全盛·振奋」由协战 51415 跨侧派生给主控（self 不作用于来源侧自身，主控自装 51415 不派生）。
#[test]
fn carried_buff_removal_income_matches_source() {
    use dob_calc_core::income::{build_value, calc_equipped_buff_income};
    let tables = tables();
    let main_id = char_id(&tables, "贝蕾妮卡");
    let mut settings = team_settings(&tables, true, true);
    settings.trace_off_roots = Some(vec![1, 2, 3, 4, 5, 6, 7]);
    // 主控自装的 51415 不派生（self），卸掉避免其它来源混入断言
    settings.char_mods[0] = None;
    settings.melee_weapon = 10206;
    settings.melee_weapon_level = 80.0;
    settings.melee_weapon_refine = 5.0;
    settings.ranged_weapon = 20102;
    settings.ranged_weapon_level = 80.0;
    settings.ranged_weapon_refine = 5.0;
    settings.base_name = "射击".to_string();
    settings.target_function = "伤害".to_string();

    let base = build_value(&tables, main_id, &settings, None);
    assert!(base > 0.0, "基准伤害应为正");

    let correct = serde_json::json!({ "kind": "mod", "id": 51415, "ownerSide": "assist1" });
    let income = calc_equipped_buff_income(&tables, main_id, &settings, "全盛·振奋", Some(&correct), None, Some(base));
    // 唯一副本：与按名整体移除同值（增伤 0.2 独立乘区，必为正）
    let by_name = calc_equipped_buff_income(&tables, main_id, &settings, "全盛·振奋", None, None, Some(base));
    assert!(by_name > 0.0, "按名移除收益应为正，实得 {by_name}");
    assert!(
        (income - by_name).abs() < 1e-9,
        "唯一副本时按来源移除应与按名移除同值：{income} vs {by_name}"
    );

    // 不命中的来源身份（另一侧 / 另一装备）：移除集匹配不到实例，without == base，收益为 0
    for wrong in [
        serde_json::json!({ "kind": "mod", "id": 51415, "ownerSide": "assist2" }),
        serde_json::json!({ "kind": "mod", "id": 51416, "ownerSide": "assist1" }),
        serde_json::json!({ "kind": "weapon", "id": 51415, "ownerSide": "assist1" }),
    ] {
        let missed =
            calc_equipped_buff_income(&tables, main_id, &settings, "全盛·振奋", Some(&wrong), None, Some(base));
        assert_eq!(missed, 0.0, "不命中来源 {wrong} 时不应移除任何实例");
    }
}
