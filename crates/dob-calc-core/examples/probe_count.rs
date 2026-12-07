//! 单探针收敛/memo 计数诊断：`cargo run --release --features prof --example probe_count`。
//!
//! 复刻 autobuild 候选探针路径（with_mod_probe + calculate_one_time），
//! 输出每类 memo 命中/未命中与收敛 pass 分布。

use std::path::PathBuf;

use dob_calc_core::evaluate::BuildRequest;
use dob_calc_core::income::ModSlotKey;
use dob_calc_core::session::BuildPayload;

fn main() {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests/fixtures");
    let text = std::fs::read_to_string(path.join("modules.json")).expect("modules.json");
    let tables = BuildPayload::from_json(&text).expect("tables").tables;
    let fixture_text = std::fs::read_to_string(path.join("lise_fire.json")).expect("fixture");
    let fixture: serde_json::Value = serde_json::from_str(&fixture_text).expect("json");
    let raw = serde_json::json!({
        "charId": fixture["request"]["charId"],
        "settings": fixture["request"]["settings"],
    });
    let request = BuildRequest::from_json(&raw).expect("request");
    let mut ctx =
        dob_calc_core::context::BuildContext::new(&tables, request.char_id, &request.settings)
            .expect("装配");
    // 预热基准（autobuild 扫描起点同口径）
    {
        let mut state = dob_calc_core::timeline::EnemyState::fresh(&ctx.enemy);
        ctx.calculate_one_time(&mut state);
    }
    // 候选池前几个真实 MOD id（与 autobuild bench 同一排序口径）
    let mut ids: Vec<i64> = tables
        .mods
        .iter()
        .filter(|(_, source)| {
            let kind = source.data.text("类型");
            kind.starts_with("角色")
        })
        .map(|(id, _)| *id)
        .collect();
    ids.sort_unstable();

    // 最小复现：同上下文连调两次 calculate_attributes(false,false)，观察 memo 命中
    dob_calc_core::prof::reset_counts();
    ctx.calculate_attributes(false, false);
    ctx.calculate_attributes(false, false);
    println!("--- double-call same-version ---");
    println!("{}", dob_calc_core::prof::counters_dump());

    let probes = 16usize;
    ctx.capture_probe_reuse();
    dob_calc_core::prof::reset_counts();
    let mut values = Vec::new();
    for (index, id) in ids.iter().take(probes).enumerate() {
        if index == 2 {
            dob_calc_core::prof::reset_events();
        }
        let value = ctx
            .with_mod_probe(ModSlotKey::Char, *id, 10.0, None, |ctx| {
                let mut state = dob_calc_core::timeline::EnemyState::fresh(&ctx.enemy);
                ctx.calculate_one_time(&mut state)
            })
            .expect("probe");
        values.push(value);
        if index == 2 {
            println!("--- events inside probe #{index} ---");
            println!("{}", dob_calc_core::prof::events_dump());
        }
    }
    println!("probe values: {:?}", &values[..4.min(values.len())]);
    println!("--- counters over {probes} probes ---");
    println!("{}", dob_calc_core::prof::counters_dump());
    println!("--- per-probe averages ---");
    for line in dob_calc_core::prof::counters_dump().lines() {
        let mut parts = line.split_whitespace();
        let name = parts.next().unwrap_or("");
        let count: f64 = parts.next().and_then(|s| s.parse().ok()).unwrap_or(0.0);
        println!("{name:<40} {:.2}/probe", count / probes as f64);
    }
}
