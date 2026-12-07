//! 单探针事件流 dump：版本迁移与面板/收敛重算结构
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
    {
        let mut state = dob_calc_core::timeline::EnemyState::fresh(&ctx.enemy);
        ctx.calculate_one_time(&mut state);
    }
    let mut ids: Vec<i64> = tables
        .mods
        .iter()
        .filter(|(_, source)| source.data.text("类型").starts_with("角色"))
        .map(|(id, _)| *id)
        .collect();
    ids.sort_unstable();
    ctx.capture_probe_reuse();
    for id in ids.iter().take(2) {
        ctx.with_mod_probe(
            dob_calc_core::income::ModSlotKey::Char,
            *id,
            10.0,
            None,
            |ctx| {
                let mut state = dob_calc_core::timeline::EnemyState::fresh(&ctx.enemy);
                ctx.calculate_one_time(&mut state)
            },
        );
    }
    dob_calc_core::prof::reset_events();
    let id = ids[3];
    ctx.with_mod_probe(
        dob_calc_core::income::ModSlotKey::Char,
        id,
        10.0,
        None,
        |ctx| {
            let mut state = dob_calc_core::timeline::EnemyState::fresh(&ctx.enemy);
            ctx.calculate_one_time(&mut state)
        },
    );
    let dump = dob_calc_core::prof::events_dump();
    let lines: Vec<&str> = dump.lines().collect();
    println!("total events: {}", lines.len());
    // 压缩输出：连续相同事件折叠
    let mut last = "";
    let mut count = 0u32;
    for line in &lines {
        if *line == last {
            count += 1;
        } else {
            if count > 0 {
                println!("{last} x{count}");
            }
            last = line;
            count = 1;
        }
    }
    if count > 0 {
        println!("{last} x{count}");
    }
}
