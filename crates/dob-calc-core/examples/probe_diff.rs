// 探针属性差分：定位生命系键的下游影响面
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

    // 基准：收敛属性 + 三面板 + 目标值
    let base_attrs = ctx.calculate_attributes(true, false);
    let base_melee = ctx
        .calculate_weapon_attributes(Some(dob_calc_core::context::WeaponRef::Melee))
        .panel;
    let base_ranged = ctx
        .calculate_weapon_attributes(Some(dob_calc_core::context::WeaponRef::Ranged))
        .panel;
    let base_skill = ctx
        .calculate_weapon_attributes(Some(dob_calc_core::context::WeaponRef::Skill))
        .panel;
    let base_target = ctx.target_value();
    println!("base target: {base_target}");

    let id: i64 = std::env::var("PROBE_ID")
        .ok()
        .and_then(|v| v.parse().ok())
        .unwrap_or(41002);
    let key = dob_calc_core::income::ModSlotKey::Char;
    let probed = ctx.with_mod_probe(key, id, 10.0, None, |probe| {
        let attrs = probe.calculate_attributes(true, false);
        let melee = probe
            .calculate_weapon_attributes(Some(dob_calc_core::context::WeaponRef::Melee))
            .panel;
        let ranged = probe
            .calculate_weapon_attributes(Some(dob_calc_core::context::WeaponRef::Ranged))
            .panel;
        let skill = probe
            .calculate_weapon_attributes(Some(dob_calc_core::context::WeaponRef::Skill))
            .panel;
        let target = probe.target_value();
        (attrs, melee, ranged, skill, target)
    });
    let Some((attrs, melee, ranged, skill, target)) = probed else {
        println!("probe failed");
        return;
    };
    println!(
        "probe target: {target} (bits equal: {})",
        target.to_bits() == base_target.to_bits()
    );
    println!("--- converged char attrs diff ---");
    let mut keys: Vec<&str> = base_attrs.keys().chain(attrs.keys()).collect();
    keys.sort();
    keys.dedup();
    for k in keys {
        let a = base_attrs.get(k).copied().unwrap_or(0.0);
        let b = attrs.get(k).copied().unwrap_or(0.0);
        if a.to_bits() != b.to_bits() {
            println!("  {k}: {a} -> {b}");
        }
    }
    for (name, bp, pp) in [
        ("melee", &base_melee, &melee),
        ("ranged", &base_ranged, &ranged),
        ("skill", &base_skill, &skill),
    ] {
        println!("--- {name} panel diff ---");
        if let (Some(bp), Some(pp)) = (bp, pp) {
            let mut keys: Vec<&str> = bp.keys().chain(pp.keys()).collect();
            keys.sort();
            keys.dedup();
            for k in keys {
                let a = bp.get(k).copied().unwrap_or(0.0);
                let b = pp.get(k).copied().unwrap_or(0.0);
                if a.to_bits() != b.to_bits() {
                    println!("  {k}: {a} -> {b}");
                }
            }
        }
    }
}
