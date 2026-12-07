// oracle 诊断：跑 assist target 求值，dump oracle 失配事件
fn main() {
    unsafe {
        std::env::set_var("DOBCC_ORACLE_TARGET", "1");
    }
    // 直接复用测试夹具：income_target_side 的 settings_json
    // ——简化：跑 probe_time 同款 lise_fire base 求值两次（含协战），dump 事件
    let mut path = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests/fixtures");
    let text = std::fs::read_to_string(path.join("modules.json")).expect("modules.json");
    let tables = dob_calc_core::session::BuildPayload::from_json(&text)
        .expect("tables")
        .tables;
    let fixture_text = std::fs::read_to_string(path.join("lise_fire.json")).expect("fixture");
    let fixture: serde_json::Value = serde_json::from_str(&fixture_text).expect("json");
    let raw = serde_json::json!({
        "charId": fixture["request"]["charId"],
        "settings": fixture["request"]["settings"],
    });
    let request = dob_calc_core::evaluate::BuildRequest::from_json(&raw).expect("request");
    let mut ctx =
        dob_calc_core::context::BuildContext::new(&tables, request.char_id, &request.settings)
            .expect("装配");
    let mut state = dob_calc_core::timeline::EnemyState::fresh(&ctx.enemy);
    ctx.calculate_one_time(&mut state);
    println!("{}", dob_calc_core::prof::events_dump());
    println!("--- counters ---");
    println!("{}", dob_calc_core::prof::counters_dump());
}
