// baseval 编译生效核验：dump 编译程序输入种类统计（prof 特性门控）
#[cfg(feature = "prof")]
fn main() {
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
    println!("{}", ctx.debug_target_inputs());
}

#[cfg(not(feature = "prof"))]
fn main() {}
