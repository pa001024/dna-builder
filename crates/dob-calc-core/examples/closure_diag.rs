// 闭集诊断：定位 切割攻击 扰动影响路径
use dob_calc_core::session::BuildPayload;
use std::path::PathBuf;

fn main() {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests/fixtures");
    let text = std::fs::read_to_string(path.join("modules.json")).expect("modules.json");
    let tables = BuildPayload::from_json(&text).expect("tables").tables;
    let fixture_text =
        std::fs::read_to_string(path.join("dobapp_shardBuild1.json")).expect("fixture");
    let fixture: serde_json::Value = serde_json::from_str(&fixture_text).expect("json");
    let raw = serde_json::json!({
        "charId": fixture["request"]["charId"],
        "settings": fixture["request"]["settings"],
    });
    let request = dob_calc_core::evaluate::BuildRequest::from_json(&raw).expect("request");
    let mut ctx =
        dob_calc_core::context::BuildContext::new(&tables, request.char_id, &request.settings)
            .expect("装配");
    ctx.calculate_attributes(true, false);
    let plan = dob_calc_core::engine::plan::BuildPlan::compile(&ctx);
    // 切割攻击 的 key id 与读取它的算子
    let cut_id = plan.keys().get("切割攻击");
    println!("切割攻击 key id: {cut_id:?}");
    if let Some(id) = cut_id {
        let mut reads = 0;
        for (i, op) in plan.recipe.ops.iter().enumerate() {
            let hit = match op {
                dob_calc_core::engine::recipe::Op::Col { key, .. } => *key == id,
                dob_calc_core::engine::recipe::Op::GateMulAdd { key, .. } => *key == id,
                dob_calc_core::engine::recipe::Op::GateMulAdd2 { k1, k2, .. } => {
                    *k1 == id || *k2 == id
                }
                _ => false,
            };
            if hit {
                reads += 1;
                println!("  op[{i}]: {op:?}");
            }
        }
        println!("ops reading 切割攻击 cell: {reads}");
    }
    // 实例 2/1 的键集
    if let Some(mod_) = ctx.ranged_mods.get(1) {
        println!(
            "ranged[1] {} keys: {:?}",
            mod_.name,
            mod_.props.keys().collect::<Vec<_>>()
        );
        println!(
            "  series: {:?} attr_type: {:?}",
            mod_.series,
            mod_.attr_type()
        );
    }
    // 扰动测试定位：攻击 输出（角色 vs 面板）
    let mut state = plan.new_state(&ctx);
    plan.sync(&ctx, &mut state);
    let base: Vec<f64> = plan.eval_slots(&mut state).to_vec();
    {
        let mod_mut = &mut ctx.ranged_mods[1];
        if let Some(v) = mod_mut.props.get("切割攻击").copied() {
            mod_mut
                .props
                .insert("切割攻击".to_string(), if v == 0.37 { 0.73 } else { 0.37 });
        }
    }
    plan.sync(&ctx, &mut state);
    let after = plan.eval_slots(&mut state).to_vec();
    for &(key, slot) in &plan.char_outputs {
        if after[slot as usize].to_bits() != base[slot as usize].to_bits() {
            println!(
                "CHAR output changed: {} (slot {slot})",
                plan.keys().name(key)
            );
        }
    }
    for (target, outputs) in &plan.panels {
        for &(key, slot) in outputs {
            if after[slot as usize].to_bits() != base[slot as usize].to_bits() {
                println!(
                    "PANEL {target:?} output changed: {} (slot {slot})",
                    plan.keys().name(key)
                );
            }
        }
    }
}
