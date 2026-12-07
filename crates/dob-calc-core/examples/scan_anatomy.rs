// 探针扫描解剖：replace_scan 式扫描中，逐候选记录探针值是否与 base 位级一致 + 写入键集。
// 判定短路方向的实证基础：值相同探针的写入键若是核心伤害输入（攻击/暴击/技威…）
// 则机制是值饱和（键级短路无效）；若是边缘键则键级短路有效。
use dob_calc_core::evaluate::BuildRequest;
use dob_calc_core::income::ModSlotKey;
use dob_calc_core::session::BuildPayload;
use dob_calc_core::timeline::EnemyState;
use std::path::PathBuf;

fn main() {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests/fixtures");
    let text = std::fs::read_to_string(path.join("modules.json")).expect("modules.json");
    let tables = BuildPayload::from_json(&text).expect("tables").tables;
    let fixture_text = std::fs::read_to_string(path.join("lise_fire.json")).expect("fixture");
    let fixture: serde_json::Value = serde_json::from_str(&fixture_text).expect("json");
    let req = BuildRequest::from_json(&serde_json::json!({
        "charId": fixture["request"]["charId"],
        "settings": fixture["request"]["settings"],
    }))
    .expect("request");
    let mut ids: Vec<i64> = tables
        .mods
        .iter()
        .filter(|(_, source)| {
            let kind = source.data.text("类型");
            kind.starts_with("角色") || kind.starts_with("近战") || kind.starts_with("远程")
        })
        .map(|(id, _)| *id)
        .collect();
    ids.sort_unstable();
    let mut ctx = dob_calc_core::context::BuildContext::new(&tables, req.char_id, &req.settings)
        .expect("ctx");
    let base = {
        let mut state = EnemyState::fresh(&ctx.enemy);
        ctx.calculate_one_time(&mut state)
    };
    println!("base bits: {:x}", base.to_bits());
    let mut same = 0usize;
    let mut diff = 0usize;
    let mut same_key_histogram: std::collections::HashMap<String, usize> = Default::default();
    let mut diff_key_histogram: std::collections::HashMap<String, usize> = Default::default();
    let mut probed = 0usize;
    for &id in ids.iter().take(200) {
        // 提取写入键（探针实例构建一次，借用模板缓存口径）
        let Some(source) = tables.mods.get(&id) else {
            continue;
        };
        let instance = dob_calc_core::models::LeveledMod::from_source(source, Some(10.0), None);
        let mut write_keys: Vec<String> = instance
            .props
            .keys()
            .map(str::to_string)
            .chain(instance.buff_props.keys().map(str::to_string))
            .collect();
        write_keys.extend(instance.condition_props.iter().map(|(k, _, _)| k.clone()));
        let value = ctx.with_mod_probe(ModSlotKey::Char, id, 10.0, None, |probe| {
            let mut state = EnemyState::fresh(&probe.enemy);
            probe.calculate_one_time(&mut state)
        });
        let Some(value) = value else { continue };
        probed += 1;
        if value.to_bits() == base.to_bits() {
            same += 1;
            for k in &write_keys {
                *same_key_histogram.entry(k.clone()).or_default() += 1;
            }
        } else {
            diff += 1;
            for k in &write_keys {
                *diff_key_histogram.entry(k.clone()).or_default() += 1;
            }
        }
    }
    println!("probed: {probed} same-value: {same} diff: {diff}");
    let mut same_keys: Vec<_> = same_key_histogram.into_iter().collect();
    same_keys.sort_by(|a, b| b.1.cmp(&a.1));
    println!("same-value probe write keys (top 20):");
    for (k, n) in same_keys.iter().take(20) {
        println!("  {n:4} {k}");
    }
    let mut diff_keys: Vec<_> = diff_key_histogram.into_iter().collect();
    diff_keys.sort_by(|a, b| b.1.cmp(&a.1));
    println!("diff-value probe write keys (top 10):");
    for (k, n) in diff_keys.iter().take(10) {
        println!("  {n:4} {k}");
    }
}
