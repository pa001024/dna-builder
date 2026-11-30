//! U146：`dobcc_income` 的 `target` 条目逐侧求值与错误透出。
//!
//! 直接走 C ABI（与 wasm 边界同一入口）：`target` 条目带 `side` 时按
//! `createAssistBuildFromSettings` 口径装配协战 peer；装配 / 求值错误逐 key
//! 进 `errors` 表、值归零；既有条目行为不变。

use std::path::PathBuf;

use serde_json::Value;

use dob_calc_core::capi::{dobcc_alloc, dobcc_dealloc, dobcc_income, dobcc_open_session};
use dob_calc_core::context::{AssistSide, assemble_assist_side};
use dob_calc_core::evaluate::BuildRequest;
use dob_calc_core::session::BuildPayload;
use dob_calc_core::tables::BuildTables;

/// 与 parity_team_namespace 同一份配置：黎瑟(4101) 主控 + 扶疏(2401) 1 号协战（武器 10302）。
const SETTINGS: &str = r#"{"charLevel":80,"baseName":"涡旋电场","hpPercent":1,"resonanceGain":3,"enemyId":130,"enemyLevel":80,"enemyResistance":0,"isRouge":false,"targetFunction":"","mainTargetEnabled":true,"customVariables":[],"charSkillLevel":[10,10,10],"extraMastery":"","meleeWeapon":10302,"meleeWeaponLevel":80,"meleeWeaponRefine":5,"rangedWeapon":20601,"rangedWeaponLevel":80,"rangedWeaponRefine":5,"auraMod":31524,"imbalance":false,"charMods":[null,null,null,null,null,null,null,null],"meleeMods":[null,null,null,null,null,null,null,null],"rangedMods":[null,null,null,null,null,null,null,null],"skillWeaponMods":[null,null,null,null],"modVariantIndex":0,"modVariants":[],"buffs":[],"customBuff":[],"petId":0,"petLevel":3,"petCoverage":1,"petAutoCoverage":true,"traits":[null,null,null,null],"team1":2401,"team1Weapon":10302,"team1Build":"-","team1BuildVariant":"A","team2":"-","team2Weapon":"-","team2Build":"-","team2BuildVariant":"A","assist1":{"charLevel":80,"charSkillLevel":[10,10,10],"baseName":"提挈浮沉","extraMastery":"","weaponLevel":80,"weaponRefine":5,"targetFunction":"","customVariables":[],"dotSettings":{"skill":0,"melee":0,"ranged":0,"skillweapon":0,"forceOwnAdditionalDamage":false},"enabled":true,"auraMod":0,"charMods":[[41001,10],null,null,null,null,null,null,null],"meleeMods":[null,null,null,null,null,null,null,null],"rangedMods":[null,null,null,null,null,null,null,null],"skillWeaponMods":[null,null,null,null],"modVariantIndex":0,"modVariants":[],"buffs":[["菲娜4溯",10]],"customBuff":[],"useGlobal":false,"effectConfig":{}},"assist2":{"charLevel":80,"charSkillLevel":[10,10,10],"baseName":"","extraMastery":"","weaponLevel":80,"weaponRefine":5,"targetFunction":"","customVariables":[],"dotSettings":{"skill":0,"melee":0,"ranged":0,"skillweapon":0,"forceOwnAdditionalDamage":false},"enabled":true,"auraMod":0,"charMods":[null,null,null,null,null,null,null,null],"meleeMods":[null,null,null,null,null,null,null,null],"rangedMods":[null,null,null,null,null,null,null,null],"skillWeaponMods":[null,null,null,null],"modVariantIndex":0,"modVariants":[],"buffs":[],"customBuff":[],"useGlobal":false,"effectConfig":{}},"timelineDPS":false,"useGlobal":false,"effectConfig":{},"dotSettings":{"skill":0,"melee":0,"ranged":0,"skillweapon":0,"forceOwnAdditionalDamage":false},"actions":{"enable":false,"i":[],"b":[],"hp":[],"bgs":[]}}"#;

const MAIN_ID: i64 = 4101;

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

fn settings_json() -> Value {
    serde_json::from_str(SETTINGS).expect("SETTINGS 合法 JSON")
}

/// 走真实 ABI 跑一次 `dobcc_income`，返回解析后的 result JSON。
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
        let envelope: Value = serde_json::from_slice(&out).expect("信封是合法 JSON");
        assert_eq!(envelope["ok"], true, "信封应成功：{envelope}");
        envelope["result"].clone()
    }
}

fn open_session() -> u64 {
    let modules = modules_json();
    let bytes = modules.as_bytes();
    let session = unsafe { dobcc_open_session(bytes.as_ptr(), bytes.len()) };
    assert!(session != 0, "会话建立失败");
    session
}

fn income_request(items: Value) -> Value {
    serde_json::json!({
        "base": { "charId": MAIN_ID, "settings": settings_json() },
        "items": items,
    })
}

fn target_item(key: &str, side: Option<&str>, settings: Value) -> Value {
    match side {
        Some(side) => {
            serde_json::json!({"key": key, "kind": "target", "charId": MAIN_ID, "settings": settings, "side": side})
        }
        None => {
            serde_json::json!({"key": key, "kind": "target", "charId": MAIN_ID, "settings": settings})
        }
    }
}

#[test]
fn target_without_side_matches_base_evaluation() {
    let session = open_session();
    // base 只被非 target 条目消费：掺一条 buff_remove 强制基准求值（该条目对未装备的 BUFF 无害）
    let result = run_income(
        session,
        &income_request(serde_json::json!([
            target_item("main", None, settings_json()),
            {"key": "force-base", "kind": "buff_remove", "name": "菲娜4溯"},
        ])),
    );
    let base = result["base"].as_f64().expect("base 数值");
    let main = result["values"]["main"].as_f64().expect("main 数值");
    assert!(base > 0.0, "基准应为正：{base}");
    assert_eq!(main, base, "同配置无 side 的 target 应与基准逐位一致");
    assert!(
        result["errors"].as_object().expect("errors 表").is_empty(),
        "不应有错误"
    );
}

#[test]
fn target_only_batch_skips_base_evaluation() {
    let session = open_session();
    // 全 target 批量（装备收益形态）：base 不消费基准值，响应 base 为 0 占位
    let result = run_income(
        session,
        &income_request(serde_json::json!([target_item(
            "main",
            None,
            settings_json()
        ),])),
    );
    assert_eq!(
        result["base"].as_f64().expect("base 数值"),
        0.0,
        "全 target 批量不应求基准"
    );
    assert!(
        result["values"]["main"].as_f64().expect("main 数值") > 0.0,
        "target 条目仍正常求值"
    );
}

#[test]
fn target_assist_side_matches_direct_peer_assembly() {
    let session = open_session();
    let result = run_income(
        session,
        &income_request(serde_json::json!([target_item(
            "assist",
            Some("assist1"),
            settings_json()
        ),])),
    );
    let value = result["values"]["assist"].as_f64().expect("assist 数值");

    // 同输入直接装配 peer 的参照值：ABI 路径与库内路径必须逐位一致。
    let tables = tables();
    let settings = dob_calc_core::config::CharSettings::from_json(&settings_json());
    let peer = assemble_assist_side(&tables, &settings, AssistSide::Assist1, MAIN_ID)
        .expect("assist1 应可装配");
    let reference =
        dob_calc_core::timeline::finish_calculate_peer_try(*peer, None).expect("peer 求值");
    assert_eq!(value, reference, "ABI 逐侧求值应与直接装配逐位一致");

    // 协战值与主控值是不同角色：不应巧合相等。
    let main_result = run_income(
        session,
        &income_request(serde_json::json!([target_item(
            "main",
            None,
            settings_json()
        ),])),
    );
    let main_value = main_result["values"]["main"].as_f64().expect("main 数值");
    assert_ne!(value, main_value, "协战侧与主控侧目标值应不同");
}

#[test]
fn unconfigured_side_is_per_item_error() {
    let session = open_session();
    let result = run_income(
        session,
        &income_request(serde_json::json!([
            target_item("main", None, settings_json()),
            target_item("a2", Some("assist2"), settings_json()),
        ])),
    );
    assert_eq!(result["values"]["a2"].as_f64(), Some(0.0), "失败条目值归零");
    let errors = result["errors"].as_object().expect("errors 表");
    assert!(
        errors.contains_key("a2"),
        "assist2 未配置应进 errors：{errors:?}"
    );
    assert!(!errors.contains_key("main"), "成功条目不进 errors");
    assert!(
        result["values"]["main"].as_f64().expect("main 数值") > 0.0,
        "其他条目不受影响"
    );
}

#[test]
fn missing_weapon_side_is_per_item_error() {
    let mut settings = settings_json();
    settings["team1Weapon"] = serde_json::json!("-");
    let session = open_session();
    let result = run_income(
        session,
        &income_request(serde_json::json!([target_item(
            "a1",
            Some("assist1"),
            settings
        ),])),
    );
    assert_eq!(result["values"]["a1"].as_f64(), Some(0.0));
    assert!(
        result["errors"]
            .as_object()
            .expect("errors 表")
            .contains_key("a1"),
        "协战无武器应进 errors"
    );
}

#[test]
fn invalid_expression_is_per_item_error() {
    let mut settings = settings_json();
    settings["targetFunction"] = serde_json::json!("1 +");
    let session = open_session();
    let result = run_income(
        session,
        &income_request(serde_json::json!([target_item("bad", None, settings),])),
    );
    assert_eq!(
        result["values"]["bad"].as_f64(),
        Some(0.0),
        "表达式错误条目值归零"
    );
    assert!(
        result["errors"]
            .as_object()
            .expect("errors 表")
            .contains_key("bad"),
        "非法表达式应进 errors"
    );
}

#[test]
fn unknown_side_name_is_per_item_error() {
    let session = open_session();
    let result = run_income(
        session,
        &income_request(serde_json::json!([target_item(
            "x",
            Some("assist3"),
            settings_json()
        ),])),
    );
    assert!(
        result["errors"]
            .as_object()
            .expect("errors 表")
            .contains_key("x")
    );
}

#[test]
fn explicit_main_side_matches_no_side() {
    let session = open_session();
    let result = run_income(
        session,
        &income_request(serde_json::json!([
            target_item("bare", None, settings_json()),
            target_item("main", Some("main"), settings_json()),
        ])),
    );
    assert_eq!(
        result["values"]["bare"].as_f64(),
        result["values"]["main"].as_f64(),
        "显式 main 与缺省应一致"
    );
    assert!(result["errors"].as_object().expect("errors 表").is_empty());
}

#[test]
fn error_free_items_keep_legacy_shape() {
    // 非 target 条目（buff/mod 类）行为不变：无错误时不进 errors。
    let session = open_session();
    let result = run_income(
        session,
        &income_request(serde_json::json!([
            {"key": "m1", "kind": "mod_add", "id": 41001, "level": 10},
        ])),
    );
    assert!(result["values"]["m1"].is_number(), "mod_add 仍照常求值");
    assert!(result["errors"].as_object().expect("errors 表").is_empty());
}

#[test]
fn build_request_try_evaluates() {
    // 库级入口：`calculate_request` 与 `_try` 变体在合法输入上逐位一致。
    let tables = tables();
    let raw = serde_json::json!({"charId": MAIN_ID, "settings": settings_json()});
    let request = BuildRequest::from_json(&raw).expect("请求");
    let plain = dob_calc_core::timeline::calculate_request(&tables, &request);
    let fallible = dob_calc_core::timeline::calculate_request_try(&tables, &request).expect("求值");
    assert_eq!(plain, fallible);
}
