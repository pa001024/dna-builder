// 闭集短路可行性测量：伤害链静态输出键 + input_closure 反传的输入键闭集，
// 对 lise_fire 候选池逐候选判「写入键 ∩ 闭集」不相交率。
// 不相交率是键级探针短路的收益上限（attr 表达式/动态 code 展开只会缩小闭集外的
// 不相交集，此测量按「无展开」上界口径——若展开后比例仍可观则方向成立）。
use dob_calc_core::evaluate::BuildRequest;
use dob_calc_core::session::BuildPayload;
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
    let mut ctx = dob_calc_core::context::BuildContext::new(&tables, req.char_id, &req.settings)
        .expect("ctx");
    ctx.calculate_attributes(true, false);
    let plan = dob_calc_core::engine::plan::BuildPlan::compile(&ctx);

    // 伤害链静态读取的输出键（damage.rs + damage_truth + 字段层缩放审计全集）
    let elements = ["火", "水", "雷", "风", "光", "暗"];
    let mut char_keys: Vec<String> = vec![
        "攻击",
        "增伤",
        "技能伤害",
        "武器伤害",
        "独立增伤",
        "技能独立增伤",
        "召唤物独立增伤",
        "召唤物伤害",
        "失衡易伤",
        "属性穿透",
        "赛季增伤",
        "歧视",
        "全属性弱点",
        "转属克",
        "转属逆",
        "转切割",
        "转贯穿",
        "转震荡",
        "转灾厄",
        "切割增伤",
        "贯穿增伤",
        "震荡增伤",
        "灾厄增伤",
        "昂扬",
        "背水",
        "技能无视防御",
        "无视防御",
        "技能触发",
        "触发倍率",
        "追加伤害",
        "技能追伤",
        "充盈威力",
        "召唤物攻击速度",
        "召唤物范围",
        "秽兽增伤",
        "军团增伤",
        "神弃者增伤",
        "神使增伤",
        "华胥增伤",
        // 字段缩放键（fields_with_attr）
        "技能威力",
        "技能耐久",
        "技能效益",
        "技能范围",
        "技能速度",
        "技能倍率加数",
        "技能倍率乘数",
        "技能倍率赋值",
    ]
    .into_iter()
    .map(str::to_string)
    .collect();
    for element in elements {
        char_keys.push(format!("{element}属性弱点"));
        char_keys.push(format!("{element}属性增伤"));
    }
    // 面板键（双爆/触发/攻击/追伤/增伤池/阵营）
    let panel_keys: Vec<String> = vec![
        "攻击",
        "暴击",
        "暴伤",
        "触发",
        "增伤",
        "独立增伤",
        "歧视",
        "追加伤害",
        "技能追伤",
        "自属性追伤",
        "火属性追伤",
        "水属性追伤",
        "雷属性追伤",
        "风属性追伤",
        "光属性追伤",
        "暗属性追伤",
        "追伤种类",
        "秽兽增伤",
        "军团增伤",
        "神弃者增伤",
        "神使增伤",
        "华胥增伤",
        "多重",
    ]
    .into_iter()
    .map(str::to_string)
    .collect();

    // (key, slot) 对：char_outputs + 全部 panels 输出
    let mut outputs: Vec<(u32, u32)> = Vec::new();
    let mut missing: Vec<String> = Vec::new();
    for key in &char_keys {
        let id = plan.keys().get(key);
        let Some(id) = id else {
            missing.push(format!("char:{key}"));
            continue;
        };
        if let Some((_, slot)) = plan.char_outputs.iter().find(|(k, _)| *k == id) {
            outputs.push((id, *slot));
        }
    }
    for (_, panel_outputs) in &plan.panels {
        for key in &panel_keys {
            let id = plan.keys().get(key);
            let Some(id) = id else { continue };
            if let Some((_, slot)) = panel_outputs.iter().find(|(k, _)| *k == id) {
                outputs.push((id, *slot));
            }
        }
    }
    outputs.sort_unstable();
    outputs.dedup();
    println!(
        "output roots: {} (missing char keys: {missing:?})",
        outputs.len()
    );

    let closure = plan.input_closure(&outputs);
    let closure_set: std::collections::HashSet<u32> = closure.iter().copied().collect();
    println!("closure size: {}/{}", closure.len(), plan.keys().len());

    // 候选池写入键不相交率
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
    let mut total = 0usize;
    let mut disjoint = 0usize;
    let mut intersect_keys: std::collections::HashMap<String, usize> = Default::default();
    let mut disjoint_keys: std::collections::HashMap<String, usize> = Default::default();
    let mut series_or_code = 0usize;
    for &id in ids.iter() {
        let Some(source) = tables.mods.get(&id) else {
            continue;
        };
        let instance = dob_calc_core::models::LeveledMod::from_source(source, Some(10.0), None);
        // 携带 code 的候选保守 fallback（code 可写任意键，键级分析不可界定）；
        // 系列 MOD 无需排除：系列加权只改贡献数值缩放，写入键集不变，
        // `{元素}MOD属性` 作为普通写入键已在闭集分析内。
        if let Some(buff) = instance.buff.as_ref()
            && buff.code.is_some()
            && !buff.code.as_deref().unwrap_or("").is_empty()
        {
            series_or_code += 1;
            continue;
        }
        let mut write_keys: Vec<String> = instance
            .props
            .keys()
            .map(str::to_string)
            .chain(instance.buff_props.keys().map(str::to_string))
            .collect();
        write_keys.extend(instance.condition_props.iter().map(|(k, _, _)| k.clone()));
        write_keys.sort();
        write_keys.dedup();
        total += 1;
        let hits: Vec<&String> = write_keys
            .iter()
            .filter(|key| {
                let kid = plan.keys().get(key);
                kid.is_some_and(|kid| closure_set.contains(&kid))
            })
            .collect();
        if hits.is_empty() {
            disjoint += 1;
            for k in &write_keys {
                *disjoint_keys.entry(k.clone()).or_default() += 1;
            }
        } else {
            for k in hits {
                *intersect_keys.entry(k.clone()).or_default() += 1;
            }
        }
    }
    println!(
        "candidates: {total} disjoint: {disjoint} ({:.1}%) series/code-excluded: {series_or_code}",
        disjoint as f64 / total.max(1) as f64 * 100.0
    );
    let mut inter: Vec<_> = intersect_keys.into_iter().collect();
    inter.sort_by(|a, b| b.1.cmp(&a.1));
    println!("intersecting write keys (top 15):");
    for (k, n) in inter.iter().take(15) {
        println!("  {n:4} {k}");
    }
    let mut disj: Vec<_> = disjoint_keys.into_iter().collect();
    disj.sort_by(|a, b| b.1.cmp(&a.1));
    println!("disjoint probe write keys (top 15):");
    for (k, n) in disj.iter().take(15) {
        println!("  {n:4} {k}");
    }
}
