//! 探针计时分解：16 个真实 MOD 探针的 prof 计时报告。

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
    {
        let mut state = dob_calc_core::timeline::EnemyState::fresh(&ctx.enemy);
        ctx.calculate_one_time(&mut state);
    }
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
    let probes = 16usize;
    ctx.capture_probe_reuse();
    // 第一发探针走编译（缓存预热），计时从第二发起
    for id in ids.iter().take(1) {
        ctx.with_mod_probe(ModSlotKey::Char, *id, 10.0, None, |ctx| {
            let mut state = dob_calc_core::timeline::EnemyState::fresh(&ctx.enemy);
            ctx.calculate_one_time(&mut state)
        });
    }
    let run_round = |ctx: &mut dob_calc_core::context::BuildContext, compiled: bool| -> f64 {
        unsafe {
            if compiled {
                std::env::remove_var("DOBCC_NO_TARGET_COMPILE");
            } else {
                std::env::set_var("DOBCC_NO_TARGET_COMPILE", "1");
            }
        }
        let start = std::time::Instant::now();
        for id in ids.iter().take(probes) {
            std::hint::black_box(
                ctx.with_mod_probe(ModSlotKey::Char, *id, 10.0, None, |ctx| {
                    let mut state = dob_calc_core::timeline::EnemyState::fresh(&ctx.enemy);
                    ctx.calculate_one_time(&mut state)
                }),
            );
        }
        start.elapsed().as_nanos() as f64 / 1e3 / probes as f64
    };
    // 交替配对：on/off 各 rounds 轮，同进程同机条件消除漂移
    let rounds = 5usize;
    let mut on_total = 0.0;
    let mut off_total = 0.0;
    let mut on_min = f64::MAX;
    let mut off_min = f64::MAX;
    for round in 0..rounds {
        let off = run_round(&mut ctx, false);
        let on = run_round(&mut ctx, true);
        println!(
            "round {round}: on={on:.1}us off={off:.1}us delta={:.1}us",
            off - on
        );
        on_total += on;
        off_total += off;
        on_min = on_min.min(on);
        off_min = off_min.min(off);
    }
    println!(
        "avg: on={:.1}us off={:.1}us delta={:.1}us | min: on={:.1} off={:.1} delta={:.1}",
        on_total / rounds as f64,
        off_total / rounds as f64,
        (off_total - on_total) / rounds as f64,
        on_min,
        off_min,
        off_min - on_min,
    );
    println!("{}", dob_calc_core::prof::report());
    println!("--- counters ---");
    println!("{}", dob_calc_core::prof::counters_dump());
}
