// 闭集回退诊断：复刻 autobuild 捕获路径，输出 expr_cache 缺失的 BUFF/键
use dob_calc_core::session::BuildPayload;
use std::path::PathBuf;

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
    let request = dob_calc_core::evaluate::BuildRequest::from_json(&raw).expect("request");
    let mut ctx =
        dob_calc_core::context::BuildContext::new(&tables, request.char_id, &request.settings)
            .expect("装配");
    // 先求值一轮暖 expr_cache（与 capture_probe_reuse 的实际调用序一致）
    let _ = ctx.target_value();
    ctx.capture_probe_reuse();
    println!("--- events ---");
    println!("{}", dob_calc_core::prof::events_dump());
    println!("--- counters ---");
    println!("{}", dob_calc_core::prof::counters_dump());
}
