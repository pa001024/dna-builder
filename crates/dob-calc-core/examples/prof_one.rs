//! 单次冷求值 prof 报告：`cargo run --release --features prof --example prof_one -- <fixture>`。
//! 先跑一发热身（数据包缓存/dll 加载），重置计数后再跑一次冷求值输出分解。

use std::path::PathBuf;
use std::time::Instant;

use dob_calc_core::evaluate::{BuildRequest, evaluate_build};
use dob_calc_core::session::BuildPayload;

fn fixture_path(name: &str) -> PathBuf {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests");
    path.push("fixtures");
    path.push(name);
    path
}

fn main() {
    let name = std::env::args()
        .nth(1)
        .unwrap_or_else(|| "dobapp_shardBuild1".to_string());
    let text = std::fs::read_to_string(fixture_path("modules.json")).expect("modules.json");
    let tables = BuildPayload::from_json(&text).expect("tables").tables;
    let fixture_text =
        std::fs::read_to_string(fixture_path(&format!("{name}.json"))).expect("fixture");
    let fixture: serde_json::Value = serde_json::from_str(&fixture_text).expect("json");
    let req = BuildRequest::from_json(&serde_json::json!({
        "charId": fixture["request"]["charId"],
        "settings": fixture["request"]["settings"],
    }))
    .expect("request");
    // 热身一发（编译缓存/数据包页入内存）
    std::hint::black_box(evaluate_build(&tables, &req));
    dob_calc_core::prof::reset();
    let start = Instant::now();
    let result = evaluate_build(&tables, &req);
    let elapsed = start.elapsed();
    println!(
        "target: {}  cold: {:.1}µs\n",
        result.target_value,
        elapsed.as_nanos() as f64 / 1000.0
    );
    println!("{}", dob_calc_core::prof::report());
}
