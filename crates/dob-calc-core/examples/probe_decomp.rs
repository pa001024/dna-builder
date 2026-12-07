//! 单轮编译态探针成本分解：预热后 16 探针（仅编译开）的 prof 全景。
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
    // 预热：编译产物 + 探针槽位全部就位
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
    dob_calc_core::prof::reset();
    dob_calc_core::prof::reset_counts();
    let start = std::time::Instant::now();
    let probes = 16usize;
    for id in ids.iter().take(probes) {
        std::hint::black_box(ctx.with_mod_probe(
            dob_calc_core::income::ModSlotKey::Char,
            *id,
            10.0,
            None,
            |ctx| {
                let mut state = dob_calc_core::timeline::EnemyState::fresh(&ctx.enemy);
                ctx.calculate_one_time(&mut state)
            },
        ));
    }
    let elapsed = start.elapsed().as_nanos() as f64 / 1e3 / probes as f64;
    println!("avg per probe: {elapsed:.1}us");
    println!("--- timers ---");
    println!("{}", dob_calc_core::prof::report());
    println!("--- counters ---");
    println!("{}", dob_calc_core::prof::counters_dump());
}
