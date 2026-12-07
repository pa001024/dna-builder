// 字段静态事实 dump：四个实例的字段记录 + merged/panel 攻击读数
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
    for skill in ctx.all_skills() {
        if !matches!(skill.safe_name.as_str(), "迸发射击" | "涡流狙击" | "求索") {
            continue;
        }
        for field in &skill.fields {
            println!(
                "{}::{} v1={} v2={} fmt={:?} atkbase={:?} attrprop={:?} tags={:?} dmgtype={:?}",
                skill.safe_name,
                field.name,
                field.value,
                field.value2,
                field.format,
                field.attack_base,
                field.attr_prop,
                field.tags,
                field.damage_type
            );
        }
    }
    let weapon = ctx.calculate_weapon_attributes(None);
    println!("attrs 攻击={:?}", weapon.char.get("攻击"));
    let panels = ctx.all_weapon_panels_with_selected(weapon.panel.clone());
    for key in ["远程", "近战", "同律"] {
        println!(
            "panel {} 攻击={:?}",
            key,
            panels.get(key).and_then(|p| p.get("攻击"))
        );
    }
}
