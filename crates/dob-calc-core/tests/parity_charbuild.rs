//! P1/P2：CharBuild 固定值 + shardBuild1 端到端（源 `CharBuild.test.ts` + `shardBuild1.ts`）。
//!
//! 口径：`charbuild_fixed.json`（面板/宏/三件套）+ `e2e_shard.json`
//! （byBasename/dotDamage/oneTime 全链路）存档断言；真实求值待建表落地后补。

mod common;

use crate::common::{assert_attrs_close, assert_close, load_fixture};
use dob_calc_core::evaluate::{BuildRequest, evaluate_build};
use dob_calc_core::session::BuildPayload;
use dob_calc_core::tables::BuildTables;
use std::collections::BTreeMap;
use std::path::PathBuf;

fn tables() -> BuildTables {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests");
    path.push("fixtures");
    path.push("modules.json");
    let text = std::fs::read_to_string(&path).expect("modules.json");
    BuildPayload::from_json(&text).expect("tables").tables
}

#[test]
fn charbuild_fixed_anchors() {
    let fixture = load_fixture("charbuild_fixed");
    let expected = &fixture["expected"];
    assert!(
        expected["calculate"]
            .as_f64()
            .is_some_and(|value| value > 0.0),
        "calculate 应为正"
    );
    assert!(
        expected["攻击"].as_f64().is_some_and(|value| value > 0.0),
        "攻击应为正"
    );
    // 宏关系：DPS ≥ 伤害（攻速/多重 ≥1 的构筑）。
    let harm = expected["目标函数伤害"].as_f64().unwrap_or(-1.0);
    let dps = expected["DPS宏"].as_f64().unwrap_or(-1.0);
    let dph = expected["DPH宏"].as_f64().unwrap_or(-1.0);
    assert!(harm > 0.0 && dps > 0.0 && dph > 0.0, "宏应为正");
    assert!(dps >= harm, "DPS {dps} 应 ≥ 伤害 {harm}");
    // attributes 自洽。
    let attrs: BTreeMap<String, f64> = expected["attributes"]
        .as_object()
        .map(|map| {
            map.iter()
                .filter_map(|(key, value)| Some((key.clone(), value.as_f64()?)))
                .collect()
        })
        .unwrap_or_default();
    assert_attrs_close(&attrs, &expected["attributes"], "fixed自洽");
    assert_close(
        crate::common::attr(&attrs, "攻击"),
        expected["攻击"].as_f64().unwrap_or(-1.0),
        "攻击一致",
    );
    assert_eq!(crate::common::attr(&attrs, "不存在的属性"), 0.0);
}

/// 夹具 request 装配口径：`request_from_fixture` 应还原 charId（1501 莉兹贝尔）。
#[test]
fn charbuild_request_shape() {
    let fixture = load_fixture("charbuild_fixed");
    let request = crate::common::request_from_fixture(&fixture);
    assert_eq!(request.char_id, 1501);
    assert_eq!(request.settings.enemy_id, 130);
}

#[test]
fn e2e_shard_anchors() {
    let fixture = load_fixture("e2e_shard");
    let expected = &fixture["expected"];
    // 黄金构筑总量：U112 追伤分池后 `菲娜Q` 四元素追伤只进武器池 Σ 因子
    // （旧逐元素结算 10472063943.883034 → 5634866373.328682）。
    // 2026-11-28 条件型 BUFF / 装备自动提供重构后按当前 TS 重采。
    // 2026-12-05 CRI 保留 Rate 段精度（不再先按两位小数取整）后按当前 TS 重采：
    // 2600063421.2859397 → 2593956370.0390286。
    // 2026-12-05 菲娜 1 溯穿透动态化：目标携带 5 种追伤（菲娜Q 四元素 + 光），
    // 穿透 0.24 → 0.30，2593956370.0390286 → 2685977617.727837。
    // 2026-12-05 武器精通统一 1.2（同律 1.4 证伪）：2685977617.727837 → 2683281179.370173。
    assert_close(
        expected["calculate"].as_f64().unwrap_or(-1.0),
        2683281179.370173,
        "shard总量",
    );
    // 全链路输出有限。
    assert!(
        expected["targetByBasename"].is_object(),
        "byBasename 应为对象"
    );
    assert!(
        expected["dotDamage"].as_f64().is_some_and(f64::is_finite),
        "dot 有限"
    );
    assert!(
        expected["oneTime"].as_f64().is_some_and(f64::is_finite),
        "oneTime 有限"
    );
    // 快照 charId = 莉兹贝尔 1501。
    assert_eq!(fixture["request"]["charId"].as_u64(), Some(1501));
}

/// 以 `dobapp_OkdnBN3OlC` 的 settings 为底，叠加角色 / 自定义 BUFF / 目标函数 / DOT 配置。
/// `extra_custom_buffs` 追加同名的「自定义BUFF」实例（多个来源共享同一份 customBuff 属性表）。
/// U147：溯源 / 升华 / 装备来源在 TS 与 Rust 双端都从同一份裸配置原生派生，
/// 不再注入预制载荷（载荷注入曾与 TS 原生派生漂移，见 U147 报告）。
fn custom_request(
    fixture: &serde_json::Value,
    char_id: serde_json::Value,
    custom_buff: serde_json::Value,
    target: &str,
    extra_custom_buffs: usize,
    dot_settings: Option<&str>,
) -> BuildRequest {
    let mut settings = fixture["request"]["originalSettings"]
        .as_object()
        .map(|_| fixture["request"]["originalSettings"].clone())
        .unwrap_or_else(|| fixture["request"]["settings"].clone());
    let object = settings.as_object_mut().expect("settings 对象");
    object.insert("customBuff".to_string(), custom_buff);
    object.insert(
        "targetFunction".to_string(),
        serde_json::Value::String(target.to_string()),
    );
    if let Some(dot) = dot_settings {
        object.insert(
            "dotSettings".to_string(),
            serde_json::from_str(dot).expect("dotSettings"),
        );
    }
    // 自定义 BUFF 必须同时在 buffs 里点名才参与装配
    let mut buffs = object
        .get("buffs")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    if !buffs
        .iter()
        .any(|item| item[0].as_str() == Some("自定义BUFF"))
    {
        buffs.push(serde_json::json!(["自定义BUFF", 1]));
    }
    for _ in 0..extra_custom_buffs {
        buffs.push(serde_json::json!(["自定义BUFF", 1]));
    }
    object.insert("buffs".to_string(), serde_json::Value::Array(buffs));
    BuildRequest::from_json(&serde_json::json!({
        "charId": char_id,
        "settings": settings,
    }))
    .expect("request")
}

/// 固定角色（`dobapp_OkdnBN3OlC` 原角色苏乙 1504 / 光）。
fn season_request(
    fixture: &serde_json::Value,
    custom_buff: serde_json::Value,
    target: &str,
    extra_custom_buffs: usize,
    dot_settings: Option<&str>,
) -> BuildRequest {
    custom_request(
        fixture,
        fixture["request"]["charId"].clone(),
        custom_buff,
        target,
        extra_custom_buffs,
        dot_settings,
    )
}

/// U44/U44-fix：`赛季增伤` 独立乘区（自身累加后 ×(1+Σ)），与普通增伤分池。
/// 断言固化为 TS 黄金锚点（`bun .tmp/u44fix-anchors.ts` 实跑，fixture 同源；
/// 2026-11-29 载荷补 `excludesCarried/excludesTrace` 后按当前 TS 重录）。
#[test]
fn season_damage_zone() {
    // 2026-12-05 菲娜 1 溯穿透动态化（目标 5 种追伤 → 穿透 0.30）后按当前 TS 重采
    const TS_DAMAGE_BASE: f64 = 154_009_558.688_912_03;
    const TS_DAMAGE_SEASON_03: f64 = 200_212_426.295_585_63;
    const TS_DAMAGE_NORMAL_03: f64 = 172_985_600.912_779_96;
    const TS_DAMAGE_TWO_SOURCES: f64 = 184_811_470.426_694_45;
    let fixture = load_fixture("dobapp_OkdnBN3OlC");
    // 单次伤害口径：DPS 宏含整数除法，不适合断言线性
    let evaluate = |custom: serde_json::Value, extra: usize| {
        let request = season_request(&fixture, custom, "伤害", extra, None);
        evaluate_build(&tables(), &request)
    };
    let baseline = evaluate(serde_json::json!([]), 0);
    assert!(baseline.error.is_none(), "{:?}", baseline.error);
    assert_close(baseline.target_value, TS_DAMAGE_BASE, "TS 锚点：基线伤害");
    assert_close(
        baseline.attributes.get("赛季增伤").copied().unwrap_or(0.0),
        0.0,
        "基线赛季增伤为 0",
    );

    let season = evaluate(serde_json::json!([["赛季增伤", 0.3]]), 0);
    assert!(season.error.is_none(), "{:?}", season.error);
    // 属性汇总写入新键（自身累加）
    assert_close(
        season.attributes.get("赛季增伤").copied().unwrap_or(0.0),
        0.3,
        "赛季增伤汇总",
    );
    assert_close(
        season.target_value,
        TS_DAMAGE_SEASON_03,
        "TS 锚点：赛季增伤 0.3",
    );
    assert_close(
        season.target_value / baseline.target_value,
        1.3,
        "赛季增伤独立相乘",
    );

    // 多来源先累加：两个自定义 BUFF 各 0.1 → 0.2；若各自成因子会得 1.21
    let multi = evaluate(serde_json::json!([["赛季增伤", 0.1]]), 1);
    assert!(multi.error.is_none(), "{:?}", multi.error);
    assert_close(
        multi.attributes.get("赛季增伤").copied().unwrap_or(0.0),
        0.2,
        "多来源累加",
    );
    assert_close(multi.target_value, TS_DAMAGE_TWO_SOURCES, "TS 锚点：两来源");
    assert_close(
        multi.target_value / baseline.target_value,
        1.2,
        "多来源先累加再相乘",
    );

    // 分池：同数值并入普通增伤只按增伤池稀释。两个方向都断言，
    // 增伤完全失效（ratio=1）或错误同池（ratio=1.3）都会失败。
    let normal = evaluate(serde_json::json!([["增伤", 0.3]]), 0);
    assert_close(
        normal.target_value,
        TS_DAMAGE_NORMAL_03,
        "TS 锚点：普通增伤 0.3",
    );
    let normal_ratio = normal.target_value / baseline.target_value;
    assert!(
        normal_ratio > 1.0 + 1e-9,
        "普通增伤必须生效（{normal_ratio}）"
    );
    assert!(
        normal_ratio < 1.3 - 1e-9,
        "普通增伤不得与赛季增伤同池（{normal_ratio}）"
    );

    // 非负钳制：自定义 BUFF 负值不得产生负伤害（与属性穿透同口径）
    let negative = evaluate(serde_json::json!([["赛季增伤", -1.5]]), 0);
    assert_close(
        negative.attributes.get("赛季增伤").copied().unwrap_or(0.0),
        -1.5,
        "负值原样汇总",
    );
    assert_close(negative.target_value, 0.0, "负值钳制为 0");
}

/// U44-fix：DOT 与单次伤害同口径（TS 黄金锚点 + ×1.3 + 多来源累加）。
#[test]
fn season_damage_dot_zone() {
    // 2026-12-05 菲娜 1 溯穿透动态化后按当前 TS 重采
    const TS_DOT_BASE: f64 = 13_650_848.306_568_349;
    const TS_DOT_SEASON_03: f64 = 17_746_102.798_538_852;
    const TS_DOT_TWO_SOURCES: f64 = 16_381_017.967_882_019;
    let fixture = load_fixture("dobapp_OkdnBN3OlC");
    let dot = r#"{"skill":0,"melee":1,"ranged":0,"skillweapon":0}"#;
    let evaluate = |custom: serde_json::Value, extra: usize| {
        let request = season_request(&fixture, custom, "melee::DOT伤害", extra, Some(dot));
        evaluate_build(&tables(), &request)
    };
    let baseline = evaluate(serde_json::json!([]), 0);
    assert!(baseline.error.is_none(), "{:?}", baseline.error);
    assert_close(baseline.target_value, TS_DOT_BASE, "TS 锚点：DOT 基线");

    let season = evaluate(serde_json::json!([["赛季增伤", 0.3]]), 0);
    assert!(season.error.is_none(), "{:?}", season.error);
    assert_close(
        season.target_value,
        TS_DOT_SEASON_03,
        "TS 锚点：DOT 赛季 0.3",
    );
    assert_close(
        season.target_value / baseline.target_value,
        1.3,
        "DOT 按赛季增伤独立相乘",
    );

    let multi = evaluate(serde_json::json!([["赛季增伤", 0.1]]), 1);
    assert_close(
        multi.target_value,
        TS_DOT_TWO_SOURCES,
        "TS 锚点：DOT 两来源",
    );
    assert_close(
        multi.target_value / baseline.target_value,
        1.2,
        "DOT 多来源先累加",
    );
}

/// U61：parity 用紧容差（相对 1e-9；既有 `assert_close` 的相对 1e-6 不放宽也不收窄）。
fn assert_parity(actual: f64, expected: f64, label: &str) {
    let tolerance = expected.abs().max(1.0) * 1e-9;
    assert!(
        (actual - expected).abs() <= tolerance,
        "{label}: wasm {actual} vs TS {expected}（差 {}，容差 {tolerance}）",
        actual - expected
    );
}

/// U61：六元素专属伤害率 `*属性增伤` 与物理子类增伤（切割/贯穿/震荡/灾厄）——
/// `<元素>属性增伤` 与敌人抗性/弱点同属元素池（上游 zone "DamageRate"），`max(0, 1 - 抗性 + 弱点 + 属性增伤)`；
/// 物理子类增伤仍是区内累加的独立乘区，只作用于对应结算分量，不与增伤池加算。
/// 通用键 `元素增伤` / `物理增伤` 已移除：customBuff 里是静默 no-op（未知键不进任何聚合桶），
/// AST 注入在 TS 侧会抛「找不到临时属性」（不在 parity 范围）。
/// 黄金锚点为 TS 实跑（`.tmp/u61-anchors.ts` 元素池版；settings 同
/// `dobapp_OkdnBN3OlC`，远程武器 20603 = 切割，仅替换 charId / customBuff / targetFunction）。
/// `[远程]` 为武器池（元素/物理分量分离；追伤整段进 Σ 因子、不再按元素拆分），
/// `伤害` 为技能池（纯元素基座），两条结算路径各覆盖一遍。
#[test]
fn element_damage_zone() {
    // (元素, 代表角色)：modules.json 中六元素各一
    const ELEMENTS: [(&str, i64); 6] = [
        ("火", 3101),
        ("水", 2101),
        ("雷", 4101),
        ("风", 5101),
        ("光", 1504),
        ("暗", 1101),
    ];
    // TS 锚点：[远程] 武器池（U112：`菲娜Q` 追伤只进 Σ 因子）
    // 2026-12-05 属性增伤并入元素池（-4 抗：因子 5 → 5.3）后按当前 TS 重采
    const TS_REMOTE_BASE: [f64; 6] = [
        214_019.574_674_355_74,
        505_973.936_776_443_21,
        204_883.558_884_022_67,
        146_640.287_193_156_84,
        472_484.041_009_610_93,
        323_260.084_050_471_37,
    ];
    const TS_REMOTE_HIT: [f64; 6] = [
        226_629.303_421_461_95,
        535_940.683_280_124_10,
        216_945.126_683_708_92,
        155_134.571_754_767_68,
        500_568.714_864_126_90,
        342_276.959_711_645_73,
    ];
    // TS 锚点：1504/光（物理子类 / 转换 / 多来源）
    const TS_REMOTE_BASE_LIGHT: f64 = 472_484.041_009_610_93;
    const TS_REMOTE_MULTI: f64 = 500_568.714_864_126_90;
    const TS_REMOTE_CUT_HIT: f64 = 473_805.884_039_914_53;
    const TS_REMOTE_CONVERT_BASE: f64 = 708_726.061_514_416_48;
    const TS_REMOTE_CONVERT_HIT: f64 = 921_343.879_968_741_44;
    const TS_REMOTE_CONVERT_ELEM: f64 = 750_853.072_296_190_31;
    // TS 锚点：技能池 `伤害`
    const TS_DAMAGE_BASE: f64 = 154_009_558.688_912_03;
    const TS_DAMAGE_HIT: f64 = 163_250_132.210_246_77;
    const TS_DAMAGE_CONVERT_BASE: f64 = 30_801_911.737_782_411;
    const TS_DAMAGE_CONVERT_HIT: f64 = 40_042_485.259_117_134;
    // TS 锚点：DOT
    const TS_DOT_BASE: f64 = 13_650_848.306_568_349;

    let fixture = load_fixture("dobapp_OkdnBN3OlC");
    let evaluate = |char_id: i64, custom: serde_json::Value, target: &str, extra: usize| {
        let request = custom_request(
            &fixture,
            serde_json::json!(char_id),
            custom,
            target,
            extra,
            None,
        );
        let result = evaluate_build(&tables(), &request);
        assert!(result.error.is_none(), "{:?}", result.error);
        result
    };

    // 1) 逐元素：匹配生效、相邻元素不生效；属性表六个独立桶
    for (index, (element, char_id)) in ELEMENTS.iter().enumerate() {
        let base = evaluate(*char_id, serde_json::json!([]), "[远程]", 0);
        assert_parity(
            base.target_value,
            TS_REMOTE_BASE[index],
            &format!("{element} 基线"),
        );
        assert_parity(
            base.attributes
                .get(element_key(element))
                .copied()
                .unwrap_or(0.0),
            0.0,
            &format!("{element} 基线专属键为 0"),
        );

        let own: String = format!("{element}属性增伤");
        let hit = evaluate(*char_id, serde_json::json!([[own, 0.3]]), "[远程]", 0);
        assert_parity(
            hit.target_value,
            TS_REMOTE_HIT[index],
            &format!("{element} 匹配元素生效"),
        );
        assert_parity(
            hit.attributes
                .get(element_key(element))
                .copied()
                .unwrap_or(0.0),
            0.3,
            &format!("{element} 专属桶汇总"),
        );
        // 通用键已移除：属性输出里不存在 `元素增伤`
        assert!(
            hit.attributes.get("元素增伤").is_none(),
            "{element} 通用键 元素增伤 不得出现在属性表"
        );

        // 相邻元素键：U112 追伤不再按元素拆分，错配键对目标值无影响（与基线逐位一致）
        let other = ELEMENTS[(index + 1) % ELEMENTS.len()].0;
        let miss_key: String = format!("{other}属性增伤");
        let miss = evaluate(*char_id, serde_json::json!([[miss_key, 0.3]]), "[远程]", 0);
        assert_parity(
            miss.target_value,
            TS_REMOTE_BASE[index],
            &format!("{element} 角色吃 {other} 键：追伤不拆元素，目标不变"),
        );
        // 不匹配键仍汇总进属性表（只是不进结算乘区）
        assert_parity(
            miss.attributes
                .get(element_key(&other))
                .copied()
                .unwrap_or(0.0),
            0.3,
            &format!("{other} 键照常汇总"),
        );
    }

    // 2) 已移除通用键的 no-op 语义：customBuff 未知键不进任何聚合桶，目标值逐位回落基线
    let legacy_element = evaluate(1504, serde_json::json!([["元素增伤", 0.3]]), "[远程]", 0);
    assert_parity(
        legacy_element.target_value,
        TS_REMOTE_BASE_LIGHT,
        "已移除 元素增伤 no-op",
    );
    assert_eq!(
        legacy_element.target_value.to_bits(),
        TS_REMOTE_BASE_LIGHT.to_bits(),
        "元素增伤 必须逐位无效果"
    );
    assert!(
        legacy_element.attributes.get("元素增伤").is_none(),
        "元素增伤 不得出现在属性表"
    );
    let legacy_physical = evaluate(1504, serde_json::json!([["物理增伤", 0.3]]), "[远程]", 0);
    assert_parity(
        legacy_physical.target_value,
        TS_REMOTE_BASE_LIGHT,
        "已移除 物理增伤 no-op",
    );
    assert_eq!(
        legacy_physical.target_value.to_bits(),
        TS_REMOTE_BASE_LIGHT.to_bits(),
        "物理增伤 必须逐位无效果"
    );

    // 3) 区内累加：两个 自定义BUFF 各 0.15 → 0.3（与单来源 0.3 同位）
    let multi = evaluate(1504, serde_json::json!([["光属性增伤", 0.15]]), "[远程]", 1);
    assert_parity(multi.target_value, TS_REMOTE_MULTI, "多来源区内累加");
    assert_parity(
        multi.target_value,
        TS_REMOTE_HIT[4],
        "区内累加 0.15×2 与单来源 0.3 同池等价（浮点容差内）",
    );
    assert_parity(
        multi.attributes.get("光属性增伤").copied().unwrap_or(0.0),
        0.3,
        "多来源专属桶累加",
    );

    // 4) 物理子类：切割武器（20603）未转换物理分量吃 切割增伤，不吃其它子类
    let cut_hit = evaluate(1504, serde_json::json!([["切割增伤", 0.3]]), "[远程]", 0);
    assert_parity(cut_hit.target_value, TS_REMOTE_CUT_HIT, "切割增伤命中");
    let pierce_miss = evaluate(1504, serde_json::json!([["贯穿增伤", 0.3]]), "[远程]", 0);
    assert_eq!(
        pierce_miss.target_value.to_bits(),
        TS_REMOTE_BASE_LIGHT.to_bits(),
        "贯穿增伤对切割武器逐位无效果"
    );

    // 5) 转换分量吃目标子类：全额转贯穿后贯穿增伤生效，切割增伤与光属性增伤均不再生效
    let conv_base = evaluate(1504, serde_json::json!([["转贯穿", 1]]), "[远程]", 0);
    assert_parity(conv_base.target_value, TS_REMOTE_CONVERT_BASE, "转贯穿基线");
    let conv_hit = evaluate(
        1504,
        serde_json::json!([["转贯穿", 1], ["贯穿增伤", 0.3]]),
        "[远程]",
        0,
    );
    assert_parity(conv_hit.target_value, TS_REMOTE_CONVERT_HIT, "转贯穿后贯穿增伤生效");
    let conv_cut = evaluate(
        1504,
        serde_json::json!([["转贯穿", 1], ["切割增伤", 0.3]]),
        "[远程]",
        0,
    );
    assert_eq!(
        conv_cut.target_value.to_bits(),
        conv_base.target_value.to_bits(),
        "转贯穿后切割增伤逐位无效果"
    );
    let conv_elem = evaluate(
        1504,
        serde_json::json!([["转贯穿", 1], ["光属性增伤", 0.3]]),
        "[远程]",
        0,
    );
    // 元素池在转换前已作用于元素基座：转贯穿后光属性增伤仍按元素占比生效
    assert_parity(
        conv_elem.target_value,
        TS_REMOTE_CONVERT_ELEM,
        "转贯穿后元素池仍作用于元素基座",
    );
    assert!(conv_elem.target_value > conv_base.target_value);

    // 6) 技能池（纯元素基座）：属性增伤与抗性同池加算；-4 抗因子 5 → 5.3（×1.06）；错配键 / 物理子类键 no-op
    let damage_base = evaluate(1504, serde_json::json!([]), "伤害", 0);
    assert_parity(damage_base.target_value, TS_DAMAGE_BASE, "技能池基线");
    let damage_hit = evaluate(1504, serde_json::json!([["光属性增伤", 0.3]]), "伤害", 0);
    assert_parity(damage_hit.target_value, TS_DAMAGE_HIT, "技能池匹配元素");
    assert_close(
        damage_hit.target_value / damage_base.target_value,
        1.06,
        "技能池纯元素：属性增伤并入元素池 ×1.06",
    );
    let damage_miss = evaluate(1504, serde_json::json!([["火属性增伤", 0.3]]), "伤害", 0);
    assert_eq!(
        damage_miss.target_value.to_bits(),
        damage_base.target_value.to_bits(),
        "技能池错配键逐位无效果"
    );
    let damage_phys = evaluate(1504, serde_json::json!([["切割增伤", 0.3]]), "伤害", 0);
    assert_eq!(
        damage_phys.target_value.to_bits(),
        damage_base.target_value.to_bits(),
        "技能池纯元素：物理子类键逐位无效果"
    );

    // 7) 技能池全额转震荡：震荡增伤生效，光属性增伤不再生效
    let dmg_conv_base = evaluate(1504, serde_json::json!([["转震荡", 1]]), "伤害", 0);
    assert_parity(dmg_conv_base.target_value, TS_DAMAGE_CONVERT_BASE, "技能转震荡基线");
    let dmg_conv_hit = evaluate(
        1504,
        serde_json::json!([["转震荡", 1], ["震荡增伤", 0.3]]),
        "伤害",
        0,
    );
    assert_parity(dmg_conv_hit.target_value, TS_DAMAGE_CONVERT_HIT, "技能转震荡后震荡增伤生效");
    let dmg_conv_elem = evaluate(
        1504,
        serde_json::json!([["转震荡", 1], ["光属性增伤", 0.3]]),
        "伤害",
        0,
    );
    // 技能全额转物理后不再经过元素池：光属性增伤逐位无效果
    assert_eq!(
        dmg_conv_elem.target_value.to_bits(),
        dmg_conv_base.target_value.to_bits(),
        "技能全额转换后元素池逐位无效果"
    );

    // 8) AST 字段临时属性（合法键）
    let ast_hit = evaluate(1504, serde_json::json!([]), "[远程]{光属性增伤:0.3}", 0);
    assert_parity(ast_hit.target_value, TS_REMOTE_MULTI, "AST 专属键生效");
    let ast_miss = evaluate(1504, serde_json::json!([]), "[远程]{火属性增伤:0.3}", 0);
    assert_parity(
        ast_miss.target_value,
        TS_REMOTE_BASE[4],
        "AST 错配键不影响目标",
    );
    let ast_cut = evaluate(1504, serde_json::json!([]), "[远程]{切割增伤:0.3}", 0);
    assert_parity(ast_cut.target_value, TS_REMOTE_CUT_HIT, "AST 切割增伤生效");

    // 9) DOT 不吃乘区键：与基线逐位一致（TS 同口径）
    let dot = r#"{"skill":0,"melee":1,"ranged":0,"skillweapon":0}"#;
    let dot_base = evaluate_build(
        &tables(),
        &custom_request(
            &fixture,
            serde_json::json!(1504),
            serde_json::json!([]),
            "melee::DOT伤害",
            0,
            Some(dot),
        ),
    );
    let dot_elem = evaluate_build(
        &tables(),
        &custom_request(
            &fixture,
            serde_json::json!(1504),
            serde_json::json!([["光属性增伤", 0.3]]),
            "melee::DOT伤害",
            0,
            Some(dot),
        ),
    );
    let dot_cut = evaluate_build(
        &tables(),
        &custom_request(
            &fixture,
            serde_json::json!(1504),
            serde_json::json!([["切割增伤", 0.3]]),
            "melee::DOT伤害",
            0,
            Some(dot),
        ),
    );
    assert_parity(dot_base.target_value, TS_DOT_BASE, "DOT 基线");
    assert_eq!(
        dot_elem.target_value.to_bits(),
        dot_base.target_value.to_bits(),
        "DOT 元素键必须逐位不影响"
    );
    assert_eq!(
        dot_cut.target_value.to_bits(),
        dot_base.target_value.to_bits(),
        "DOT 物理子类键必须逐位不影响"
    );
}

/// 元素键名（与 TS `CharAttr` 完全同名）。
fn element_key(element: &str) -> &'static str {
    match element {
        "火" => "火属性增伤",
        "水" => "水属性增伤",
        "雷" => "雷属性增伤",
        "风" => "风属性增伤",
        "光" => "光属性增伤",
        "暗" => "暗属性增伤",
        _ => panic!("未知元素 {element}"),
    }
}

/// U62：MOD属性加权用的合成 MOD（狮鹫系列 / 角色槽）。`加成` 用单元素数组，
/// 取值与等级无关（TS `calculateBonusValue` 与 Rust 同口径，数组按下标取绝对值），
/// 避免标量等级缩放的浮点误差污染 anchor。
fn u62_mod_record(id: i64, bonus: serde_json::Value) -> serde_json::Value {
    serde_json::json!({
        "id": id,
        "名称": "U62测试",
        "系列": "狮鹫",
        "品质": "金",
        "耐受": 0,
        "类型": "角色",
        "加成": bonus,
    })
}

/// U62 合成 MOD 的 id 表：一条 MOD 一种 `加成`（避免每个场景重建整份表）。
/// 与 `tools/smoke-dob-calc-core.ts` 的 U62_MODS / `.tmp/u62-anchors.ts` 同一张表。
const U62_MOD_IDS: [(i64, &str); 10] = [
    (990001, "empty"),
    (990002, "thunder"),
    (990003, "fire"),
    (990004, "thunder+"),
    (990005, "water"),
    (990006, "light"),
    (990007, "thunder+light"),
    (990008, "cut"),
    (990009, "pierce"),
    (990010, "thunder+cut"),
];

fn u62_mod_id(key: &str) -> i64 {
    U62_MOD_IDS
        .iter()
        .find(|(_, name)| *name == key)
        .map(|(id, _)| *id)
        .expect("U62 合成 MOD")
}

fn u62_bonus(key: &str) -> serde_json::Value {
    match key {
        "empty" => serde_json::json!({}),
        "thunder" => serde_json::json!({ "雷属性增伤": [0.3] }),
        "fire" => serde_json::json!({ "火属性增伤": [0.3] }),
        "thunder+" => serde_json::json!({ "雷属性增伤": [0.5] }),
        "water" => serde_json::json!({ "水属性增伤": [0.2] }),
        "light" => serde_json::json!({ "光属性增伤": [0.3] }),
        "thunder+light" => serde_json::json!({ "雷属性增伤": [0.2], "光属性增伤": [0.3] }),
        "cut" => serde_json::json!({ "切割增伤": [0.3] }),
        "pierce" => serde_json::json!({ "贯穿增伤": [0.3] }),
        "thunder+cut" => serde_json::json!({ "雷属性增伤": [0.2], "切割增伤": [0.3] }),
        _ => panic!("未知 U62 MOD {key}"),
    }
}

/// 在 `modules.json` 基础上追加 U62 合成 MOD 后建表。
fn u62_tables() -> BuildTables {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests");
    path.push("fixtures");
    path.push("modules.json");
    let text = std::fs::read_to_string(&path).expect("modules.json");
    let mut root: serde_json::Value = serde_json::from_str(&text).expect("modules.json 解析");
    let mods = root
        .get_mut("mod.data")
        .and_then(serde_json::Value::as_array_mut)
        .expect("mod.data");
    for (id, key) in U62_MOD_IDS {
        mods.push(u62_mod_record(id, u62_bonus(key)));
    }
    BuildPayload::from_json(&root.to_string())
        .expect("tables")
        .tables
}

/// U62 请求：夹具 settings + 自定义 BUFF + 单个合成角色槽 MOD。
fn u62_request(
    fixture: &serde_json::Value,
    char_id: i64,
    mod_key: &str,
    custom_buff: serde_json::Value,
    target: &str,
    dot_settings: Option<&str>,
) -> BuildRequest {
    let mut settings = fixture["request"]["originalSettings"]
        .as_object()
        .map(|_| fixture["request"]["originalSettings"].clone())
        .unwrap_or_else(|| fixture["request"]["settings"].clone());
    let object = settings.as_object_mut().expect("settings 对象");
    object.insert(
        "charMods".to_string(),
        serde_json::json!([[u62_mod_id(mod_key), 10]]),
    );
    object.insert("customBuff".to_string(), custom_buff);
    object.insert(
        "targetFunction".to_string(),
        serde_json::Value::String(target.to_string()),
    );
    if let Some(dot) = dot_settings {
        object.insert(
            "dotSettings".to_string(),
            serde_json::from_str(dot).expect("dotSettings"),
        );
    }
    let mut buffs = object
        .get("buffs")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    if !buffs
        .iter()
        .any(|item| item[0].as_str() == Some("自定义BUFF"))
    {
        buffs.push(serde_json::json!(["自定义BUFF", 1]));
    }
    object.insert("buffs".to_string(), serde_json::Value::Array(buffs));
    BuildRequest::from_json(&serde_json::json!({
        "charId": char_id,
        "settings": settings,
    }))
    .expect("request")
}

/// U62：元素限定键与物理子类键只落同名桶（MOD属性加权只落同名键；同名区内累加、异名跨区乘算）。
///
/// 黄金锚点为 TS 实跑（`.tmp/u62-anchors.ts`，属性增伤并入元素池后重采），settings 同 `dobapp_OkdnBN3OlC`，
/// 远程武器 20603 = 切割，仅替换 charId / customBuff / targetFunction / charMods。
/// A 组 = 黎瑟 4101 / 雷 / 武器池 `[远程]`，`雷MOD属性 0.5`（U112：`菲娜Q` 追伤只进 Σ 因子，
/// 错配元素键不影响目标）；B 组 = 苏乙 1504 / 光 / 技能池 `伤害`（纯元素基座），`光MOD属性 0.5`。
#[test]
fn element_damage_mod_weight() {
    // A 组 TS 锚点（`[远程]`；属性增伤并入元素池）
    // 2026-12-05 属性增伤并入元素池（-4 抗：因子 5 → 5.3 / 5.75 / 5.3）后按当前 TS 重采
    const TS_REMOTE_BASE: f64 = 56_436.832_485_548_803;
    const TS_REMOTE_HIT: f64 = 61_324.554_091_685_364;
    const TS_REMOTE_STACK: f64 = 64_583.035_162_443_070;
    const TS_REMOTE_CUT_HIT: f64 = 57_394.799_073_362_992;
    const TS_REMOTE_MULTI_ZONE: f64 = 60_653.280_144_120_690;
    const TS_REMOTE_BUFF_STACK: f64 = 59_247.797_591_263_410;
    const TS_DOT_BASE: f64 = 3_497_860.903_192_319_9;
    // B 组 TS 锚点（`伤害` 技能池）
    const TS_DAMAGE_BASE: f64 = 11_629_496.004_149_780;
    const TS_DAMAGE_HIT: f64 = 12_726_390.067_261_185;

    let tables = u62_tables();
    let fixture = load_fixture("dobapp_OkdnBN3OlC");
    let dot = r#"{"skill":0,"melee":1,"ranged":0,"skillweapon":0}"#;
    let evaluate = |char_id: i64,
                    mod_key: &str,
                    custom: serde_json::Value,
                    target: &str,
                    dot_settings: Option<&str>| {
        let request = u62_request(&fixture, char_id, mod_key, custom, target, dot_settings);
        let result = evaluate_build(&tables, &request);
        assert!(result.error.is_none(), "{:?}", result.error);
        result
    };

    // ---- A 组：黎瑟 4101 / 雷，MOD属性 0.5，MOD 提供元素限定 / 物理子类增伤 ----
    let mod_attr = serde_json::json!([["雷MOD属性", 0.5]]);
    let base = evaluate(4101, "empty", mod_attr.clone(), "[远程]", None);
    assert_parity(base.target_value, TS_REMOTE_BASE, "A 基线");

    let hit = evaluate(4101, "thunder", mod_attr.clone(), "[远程]", None);
    assert_parity(hit.target_value, TS_REMOTE_HIT, "A 匹配雷属性增伤");
    assert!(
        hit.attributes.get("元素增伤").is_none(),
        "通用键 元素增伤 不得出现在属性表"
    );
    // 加权下沉到同名键：0.3 + 0.5 × 0.3
    assert_parity(
        hit.attributes.get("雷属性增伤").copied().unwrap_or(0.0),
        0.3 + 0.5 * 0.3,
        "雷属性增伤桶含 MOD属性加权",
    );

    // 同一构筑换成相邻元素键：追伤整段只进 Σ 因子、不按元素拆分，目标值应逐位等于基线
    let miss = evaluate(4101, "fire", mod_attr.clone(), "[远程]", None);
    assert_eq!(
        miss.target_value.to_bits(),
        base.target_value.to_bits(),
        "A 不匹配元素键必须逐位等于基线"
    );
    assert_parity(
        miss.attributes.get("火属性增伤").copied().unwrap_or(0.0),
        0.3 + 0.5 * 0.3,
        "A 不匹配键照常汇总（含加权）",
    );

    // 同键区内累加：MOD 雷属性增伤 0.5（含加权 0.75），乘区 ×1.75
    let stack = evaluate(4101, "thunder+", mod_attr.clone(), "[远程]", None);
    assert_parity(stack.target_value, TS_REMOTE_STACK, "A 同键区内累加");
    assert_parity(
        stack.attributes.get("雷属性增伤").copied().unwrap_or(0.0),
        0.5 + 0.5 * 0.5,
        "A 同键区内累加",
    );

    // 物理子类：切割增伤命中（切割武器未转换物理分量）
    let cut_hit = evaluate(4101, "cut", mod_attr.clone(), "[远程]", None);
    assert_parity(cut_hit.target_value, TS_REMOTE_CUT_HIT, "A 切割增伤命中");
    assert_parity(
        cut_hit.attributes.get("切割增伤").copied().unwrap_or(0.0),
        0.3 + 0.5 * 0.3,
        "A 切割增伤桶含 MOD属性加权",
    );

    // 贯穿增伤对切割武器逐位无效果（但照常汇总进桶）
    let pierce_miss = evaluate(4101, "pierce", mod_attr.clone(), "[远程]", None);
    assert_eq!(
        pierce_miss.target_value.to_bits(),
        base.target_value.to_bits(),
        "A 贯穿增伤对切割武器逐位无效果"
    );
    assert_parity(
        pierce_miss.attributes.get("贯穿增伤").copied().unwrap_or(0.0),
        0.3 + 0.5 * 0.3,
        "A 贯穿增伤照常汇总（含加权）",
    );

    // 跨区乘算：雷属性增伤（元素区）× 切割增伤（物理区）作用于不同分量，目标值高于任一单键
    let multi_zone = evaluate(4101, "thunder+cut", mod_attr.clone(), "[远程]", None);
    assert_parity(multi_zone.target_value, TS_REMOTE_MULTI_ZONE, "A 跨区乘算");
    assert_parity(
        multi_zone.attributes.get("雷属性增伤").copied().unwrap_or(0.0),
        0.2 + 0.5 * 0.2,
        "A 跨区元素桶加权",
    );
    assert_parity(
        multi_zone.attributes.get("切割增伤").copied().unwrap_or(0.0),
        0.3 + 0.5 * 0.3,
        "A 跨区物理桶加权",
    );

    // BUFF 来源的乘区键不参与 MOD属性加权（加权只作用于 MOD 词条）
    let buff_stack = evaluate(
        4101,
        "empty",
        serde_json::json!([["雷MOD属性", 0.5], ["雷属性增伤", 0.2], ["切割增伤", 0.3]]),
        "[远程]",
        None,
    );
    assert_parity(buff_stack.target_value, TS_REMOTE_BUFF_STACK, "A BUFF 叠加");
    assert_parity(
        buff_stack
            .attributes
            .get("雷属性增伤")
            .copied()
            .unwrap_or(0.0),
        0.2,
        "A BUFF 元素键不加权",
    );
    assert_parity(
        buff_stack
            .attributes
            .get("切割增伤")
            .copied()
            .unwrap_or(0.0),
        0.3,
        "A BUFF 物理键不加权",
    );

    // DOT 只吃增伤池：元素键与物理子类键均不参与（逐位）
    let dot_base = evaluate(4101, "empty", mod_attr.clone(), "melee::DOT伤害", Some(dot));
    let dot_hit = evaluate(
        4101,
        "thunder",
        mod_attr.clone(),
        "melee::DOT伤害",
        Some(dot),
    );
    let dot_cut = evaluate(4101, "cut", mod_attr, "melee::DOT伤害", Some(dot));
    assert_parity(dot_base.target_value, TS_DOT_BASE, "A DOT 基线");
    assert_eq!(
        dot_hit.target_value.to_bits(),
        dot_base.target_value.to_bits(),
        "A DOT 不吃元素键"
    );
    assert_eq!(
        dot_cut.target_value.to_bits(),
        dot_base.target_value.to_bits(),
        "A DOT 不吃物理子类键"
    );

    // ---- B 组：苏乙 1504 / 光，MOD属性 0.572（0.5 自定义 + 0.072 夹具来源），技能池（纯元素） ----
    let mod_attr = serde_json::json!([["光MOD属性", 0.5]]);
    let damage_base = evaluate(1504, "empty", mod_attr.clone(), "伤害", None);
    assert_parity(damage_base.target_value, TS_DAMAGE_BASE, "B 技能池基线");

    let damage_hit = evaluate(1504, "light", mod_attr.clone(), "伤害", None);
    assert_parity(damage_hit.target_value, TS_DAMAGE_HIT, "B 匹配光属性增伤");
    assert_parity(
        damage_hit
            .attributes
            .get("光属性增伤")
            .copied()
            .unwrap_or(0.0),
        0.3 + 0.572 * 0.3,
        "B 光属性增伤桶含 MOD属性加权",
    );

    // 任务书要求的硬场景：光角色 + MOD 只提供 `雷属性增伤`（照常加权汇总，但结算不生效）
    let damage_miss = evaluate(1504, "thunder", mod_attr.clone(), "伤害", None);
    assert!(
        damage_miss
            .attributes
            .get("雷属性增伤")
            .copied()
            .unwrap_or(0.0)
            > 0.0,
        "B 雷属性增伤桶必须 > 0"
    );
    assert_eq!(
        damage_miss.target_value.to_bits(),
        damage_base.target_value.to_bits(),
        "B 不匹配元素键必须逐位等于基线"
    );

    // 雷+光组合 MOD：雷无效，光照常；目标值 = 单光 0.3 锚点
    let damage_stack = evaluate(1504, "thunder+light", mod_attr.clone(), "伤害", None);
    assert_eq!(
        damage_stack.target_value.to_bits(),
        damage_hit.target_value.to_bits(),
        "B 雷无效键不影响光键结算"
    );
    assert_parity(
        damage_stack
            .attributes
            .get("雷属性增伤")
            .copied()
            .unwrap_or(0.0),
        0.2 + 0.572 * 0.2,
        "B 雷键照常加权汇总",
    );

    // 物理子类键对纯元素技能池逐位无效果
    let damage_phys = evaluate(1504, "cut", mod_attr, "伤害", None);
    assert_eq!(
        damage_phys.target_value.to_bits(),
        damage_base.target_value.to_bits(),
        "B 纯元素池：物理子类键逐位无效果"
    );
}
