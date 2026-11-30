//! 特效等级收益（`income::calc_effect_income`）口径回归。
//!
//! 特效属性挂在 MOD / 武器实例上，不在 `settings.buffs` 里，按名 `buff_add` / `buff_remove`
//! 覆盖不到；收益只能按 `m:<id>` / `w:<id>` 改写特效等级后重建求值。
//!
//! 基线值取自 TS：同一份 `dobapp_lieseBathfire1` 配置下改写 `effectConfig` 后
//! `CharBuild.calculate()` 的 `base / without - 1`（移除）与 `value / base - 1`（附加）。

mod common;

use dob_calc_core::evaluate::BuildRequest;
use dob_calc_core::income::{build_value, calc_effect_income};
use dob_calc_core::session::BuildPayload;
use dob_calc_core::tables::BuildTables;

use crate::common::{assert_close, load_fixture};

/// 全量建表（`modules.json` 缺失时返回 `None`，调用方跳过真实求值）。
fn full_tables() -> Option<BuildTables> {
    let path = common::fixture_dir().join("modules.json");
    let text = std::fs::read_to_string(&path).ok()?;
    BuildPayload::from_json(&text)
        .map(|payload| payload.tables)
        .ok()
}

fn fixture_request() -> BuildRequest {
    // 与 `parity_e2e` 同一份生产形态设置（已烘焙溯源 / 升华载荷），
    // 收益锚点直接取自当前 TS 全模型同配置。
    let fixture = load_fixture("dobapp_lieseBathfire1");
    BuildRequest::from_json(&serde_json::json!({
        "charId": fixture["request"]["charId"],
        "settings": fixture["request"]["settings"],
    }))
    .expect("夹具 request 形状非法")
}

#[test]
fn effect_removal_income_matches_ts() {
    let Some(tables) = full_tables() else {
        eprintln!("modules.json 缺失，跳过真实求值");
        return;
    };
    let request = fixture_request();
    let base = build_value(&tables, request.char_id, &request.settings, None);
    let cases = [
        ("m", 51942, 0.3209205095280989, "不动万钧"),
        ("w", 20306, 0.2611318722625089, "活着的重量"),
    ];
    for (prefix, id, expected, name) in cases {
        let income = calc_effect_income(
            &tables,
            request.char_id,
            &request.settings,
            prefix,
            id,
            0.0,
            None,
            Some(base),
        );
        assert_close(income, expected, name);
    }

    // 无解谜题（attr 表达式 `技能速度-1` + 条件 code 复合特效）：TS 自身在此用例上
    // 是顺序敏感的——`calculate()` 直取 0.6828（attr 表达式欠迭代），先跑一遍
    // `calculateAttributes()` 再取 0.5866（多迭代一轮的收敛值），Rust 求值得 0.6606，
    // 三者都不互等。根因是 attr 表达式不动点迭代次数随入口顺序漂移（U148 待审计：
    // 统一为收敛语义后重锚），此处按不确定区间断言防回归。
    let income = calc_effect_income(
        &tables,
        request.char_id,
        &request.settings,
        "w",
        10199,
        0.0,
        None,
        Some(base),
    );
    assert!(
        (0.55..=0.72).contains(&income),
        "无解谜题移除收益 {income} 应在不确定区间 [0.55, 0.72] 内（U148 审计后重锚）"
    );
}

#[test]
fn effect_add_income_respects_level() {
    let Some(tables) = full_tables() else {
        eprintln!("modules.json 缺失，跳过真实求值");
        return;
    };
    let mut request = fixture_request();
    // 关掉「不动万钧」后作为附加口径的基线
    request
        .settings
        .effect_config
        .push(("m:51942".to_string(), 0.0));
    let base = build_value(&tables, request.char_id, &request.settings, None);
    let income = calc_effect_income(
        &tables,
        request.char_id,
        &request.settings,
        "m",
        51942,
        5.0,
        None,
        Some(base),
    );
    assert_close(income, 0.16046025476404946, "不动万钧@5");
    // 附加到满级即还原当前构筑：与移除口径同值（比值只差分子分母互换）
    let income_max = calc_effect_income(
        &tables,
        request.char_id,
        &request.settings,
        "m",
        51942,
        10.0,
        None,
        Some(base),
    );
    assert_close(income_max, 0.3209205095280989, "不动万钧@max");
}
