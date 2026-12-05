//! 位级黄金基线（perf 护栏）：优化只许改过程，不许改结果。
//!
//! 5 个 e2e fixture 的 `target_value.to_bits()` 硬断言（u64 位比较，非近似比较），
//! 外加 attributes / weapon 面板的 FNV 哈希（抓 B 组属性重构的中间产物漂移）。
//! 数值由 `examples/dump_bits.rs` 在当前正确版本上 dump 得到。
//!
//! 2026-11-19（U44 赛季增伤）：新增角色属性键 `赛季增伤`（缺省 0），
//! `target_value` 位不变，只有 attributes 哈希随之更新。
//!
//! 2026-11-20（U61 六元素增伤）：新增 `火/水/雷/风/光/暗属性增伤` 六个键（缺省 0），
//! 同样只有 attributes 哈希更新；`target_value` / weapon 面板逐位不变。
//!
//! 2026-11-20（U71 追伤七分量）：新增 `火/水/雷/风/光/暗/自属性追伤` 七个键与只读聚合
//! `追加伤害`（Σ 七分量）。旧数据字面 `追加伤害` 迁移为自属性，因此只有
//! `dobapp_shardBuild1` 的 `target_value` 变化（旧口径把元素系列 MOD 的 `追加伤害`
//! 计入 `<元素>MOD属性` 加权，U70 起 `getModsBonus` 只读分量键，差 -12,744,600.362205505）；
//! 其余用例 target 位不变，attributes / weapon 面板哈希全部更新。
//!
//! 2026-11-22（U95 元素弱点）：新增 `火/水/雷/风/光/暗属性弱点` 与 `全属性弱点` 七个键
//!（缺省 0）。`target_value` / weapon 面板逐位不变，只有 attributes 哈希更新。
//!
//! 2026-11-23（U99a 技能等级属性）：新增只读结果属性 `E技能等级` / `Q技能等级` / `P技能等级`
//!（= 基础 + 升华载荷的最终等级）。`target_value` / weapon 面板逐位不变，只有 attributes 哈希更新。
//!
//! 2026-11-23（U99b 技能等级加成属性）：三键语义改为**等级加成**（进入加成池，不再是最终等级）。
//! `target_value` / weapon 面板逐位不变，只有 attributes 哈希更新。
//!
//! 2026-11-23（U101b 逐分量追伤 + 删除 `异常数量`）：武器池改为逐元素追加分量，
//! `菲娜Q` 数据由聚合 `追加伤害` + `异常数量` 重建为火水雷风四分量。
//! - `dobapp_shardBuild1`（含 菲娜Q）`target_value` 由 5811416640.401375 变为
//!   10472549917.063034（+2.752 追伤分量按逐元素结算，且完整进入武器池）；
//! - 其余用例无追伤分量，`target_value` 位不变；
//! - 全部 attributes 哈希更新（`异常数量` 键删除 + 数据重建）。
//!
//! 2026-11-23（U112 追伤分池）：角色属性不再持有任何追伤键（仅保留 `技能追伤`），
//! 武器池改为整段 Σ 因子 `max(0, 1 + Σ 面板七分量)`，技能池只吃 `技能追伤`；
//! 追伤不再按元素拆分，也不吃弱点 / 元素增伤 / 转属。
//! - `dobapp_shardBuild1` / `dobapp_vy` / `dobapp_OkdnBN3OlC` 的 `target_value` 变化
//!   （追伤分量由逐元素 part 变为整段因子）；
//! - `lise_fire` 夹具 request 同步刷新为 `normalizeCharSettings` 全量（补齐 assist 默认 loadout）；
//! - 全部 attributes 哈希更新（追伤七键 + 聚合键删除）。
//!
//! 2026-11-24（基础技能等级上限修正为 10）：设置里的 `charSkillLevel` 只存基础等级，
//! 游戏内升级为 1–10；旧档把溯源 3/5 根源的 +2 算进基础的 12 回落到 10（溯源加成由
//! 装配期重新叠加）。5 个 e2e 夹具与 `e2e_shard` 的 request 同步刷新为
//! `withWasmTranscendPayload` 全量（补齐溯源 BUFF / 技能等级增量，与 app wasm 请求同形），
//! `target_value` 与 attributes / weapon 面板哈希按新口径重采。
//!
//! 2026-11-28（扶疏Q 来源面板光环）：`扶疏Q` 由静态 `+1.2` 改为
//! `min(扶疏::技能威力 × 形与神俱九针比例, 120%)`，并叠加 240101 移除上限的补足词条。
//! 含扶疏协战的 3 个 e2e 用例 `target_value` 随来源面板下降（如 lise_fire
//! 66.74 亿 → 61.76 亿）；全部 attributes / weapon 面板哈希重采。
//!
//! 2026-11-28（条件型 BUFF / 装备自动提供重构）：夹具与 `modules.json` 全量重生成，
//! `lise_fire` 按补全扶疏威力 MOD 后的构筑重建（71.67 亿）；全部锚点按新口径重采。
//!
//! 2026-11-30（U147 溯源固定键）：夹具 request 回到裸设置（无 `transcendEffects` /
//! `transcendSide` 预制载荷），TS 与 Rust 双端从同一份配置原生派生溯源 / 升华 / 装备来源。
//! `dobapp_vy` 逐位不变；其余 4 例 `target_value` 随溯源口径变化（均已与当前 TS 逐位核对一致）；
//! attributes 哈希更新（溯源 BUFF 键改由派生区注入），weapon 面板逐位不变。
//!
//! 2026-12-01（属性增伤/物理子类增伤独立乘区）：`<元素>属性增伤` 与物理子类增伤
//!（切割/贯穿/震荡/灾厄）改为区内累加的独立乘区，不再并入增伤池加算；通用键
//! `元素增伤` / `物理增伤` 从属性输出移除，新增四个物理子类键（缺省 0）。
//! `lise_fire` / `dobapp_vy` 的 `target_value` 随乘区口径变化（均已与当前 TS 逐位核对一致）；
//! 全部 attributes 哈希更新，weapon 面板逐位不变。
//!
//! 2026-12-05（属性增伤并入元素池）：`<元素>属性增伤` 与 `<元素>DamagedRate`（抗性/弱点）
//! 在上游同属 zone `"DamageRate"`，改为 `max(0, 1 - 抗性 + 弱点 + 属性增伤)` 同池加算；
//! `lise_fire` / `dobapp_vy` 的 `target_value` 随口径变化（已与当前 TS 逐位核对一致），
//! attributes / weapon 面板逐位不变。
//!
//! 2026-12-03（追伤迁移机制全删 + 自属性折叠）：`追加伤害` 裸键回归纯只读聚合（Σ 元素分量），
//! 静态输入与动态 code 写入一律惰性忽略（ normalize / 聚合写入迁移机制删除）；
//! `自属性追伤` 仅为输入侧别名，折叠进角色元素分量，面板不再携带该键。
//! 5 例 `target_value` 与 attributes 哈希逐位不变（真实夹具无旧键输入），
//! 3 例 weapon 面板哈希更新（`自属性追伤` 键移除 + 分量折叠）。
//!
//! 2026-12-05（CRI 保留 Rate 段精度）：武器面板 `暴击` 不再先按两位小数取整，
//! 显示层可单独 round；暴击档位/期望直接用 Rate 段精度。3 例含武器暴击位的
//! `target_value` 与 weapon 面板哈希重采，attributes 哈希不变：
//! - `dobapp_shardBuild1` 2182469549.2038455 → 2177343988.335902；
//! - `lise_fire` 9795584597.001923 → 9790196284.918673；
//! - `dobapp_lieseBathfire1` 3567649128.1320386 → 3565736564.967928；
//! - `dobapp_vy` / `dobapp_OkdnBN3OlC` 位不变。
//!
//! 2026-12-05（武器精通统一 1.2）：移除同律武器 1.4 分支（native 取证证伪，统一 1.2）。
//! `dobapp_shardBuild1` 含同律武器，`target_value` 与 weapon 面板哈希重采为
//! 2252294543.303276 / 0x137ccb83c50489fc；其余 4 例位不变，attributes 哈希全部不变。
//!
//! 2026-12-05（菲娜 1 溯穿透动态化 + 追伤种类面板计数）：新增武器面板只读计数键
//! `追伤种类`（非零六元素分量种数，随聚合 `追加伤害` 同口径维护）；菲娜 1 溯穿透由
//! 固定 0.24 改为表达式 `0.06*近战::追伤种类!`，按受益侧面板实际追伤种数结算。
//! - `dobapp_shardBuild1` / `dobapp_OkdnBN3OlC` 的菲娜Q 目标携带 5 种追伤（Q 四元素 + 光），
//!   穿透 0.24 → 0.30，`target_value` 随穿透乘区上升；attributes 哈希更新（穿透终值变化）；
//! - 3 例非空 weapon 面板哈希更新（新键 `追伤种类`），`target_value` 其余例逐位不变。

mod common;

use std::path::PathBuf;

use dob_calc_core::attrmap::AttrMap;
use dob_calc_core::evaluate::{BuildRequest, evaluate_build};
use dob_calc_core::session::BuildPayload;
use dob_calc_core::tables::BuildTables;

fn fnv1a64(mut hash: u64, bytes: &[u8]) -> u64 {
    for byte in bytes {
        hash ^= *byte as u64;
        hash = hash.wrapping_mul(0x100000001b3);
    }
    hash
}

fn hash_map(map: &AttrMap) -> u64 {
    let mut hash = 0xcbf29ce484222325u64;
    for (key, value) in map.iter() {
        hash = fnv1a64(hash, key.as_bytes());
        hash = fnv1a64(hash, &value.to_bits().to_le_bytes());
    }
    hash
}

fn tables() -> BuildTables {
    let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    path.push("tests");
    path.push("fixtures");
    path.push("modules.json");
    let text = std::fs::read_to_string(&path).expect("modules.json");
    BuildPayload::from_json(&text).expect("tables").tables
}

const CASES: &[(&str, u64, u64, u64)] = &[
    (
        "dobapp_shardBuild1",
        0x41e0c7e931e9b470,
        0xf24ead819b3a6f0e,
        0x137ccb83c50489fc,
    ),
    (
        "lise_fire",
        0x41fd0f8972c7f5cd,
        0xb0696c0acd264fe7,
        0x1af92a3b6662b855,
    ),
    (
        "dobapp_vy",
        0x41b6c197a5718f6b,
        0x66fe92d1980516ef,
        0x9e3779b97f4a7c15,
    ),
    (
        "dobapp_lieseBathfire1",
        0x41ea911a4e9ef944,
        0x9bf95127828958f2,
        0x3414f3e8f5eec7e5,
    ),
    (
        "dobapp_OkdnBN3OlC",
        0x41c45af94d9c27af,
        0x3338adab98c0e1eb,
        0x9e3779b97f4a7c15,
    ),
];

#[test]
fn golden_bit_baseline() {
    let tables = tables();
    for (name, target_bits, attrs_hash, weapon_hash) in CASES {
        let fixture = common::load_fixture(name);
        let request = BuildRequest::from_json(&fixture["request"]).expect("request");
        let result = evaluate_build(&tables, &request);
        assert!(
            result.error.is_none(),
            "{name}: 求值出错 {:?}",
            result.error
        );
        assert_eq!(
            result.target_value.to_bits(),
            *target_bits,
            "{name}: target_value 位漂移（{:#018x} vs {:#018x}）",
            result.target_value.to_bits(),
            target_bits,
        );
        assert_eq!(
            hash_map(&result.attributes),
            *attrs_hash,
            "{name}: attributes 漂移"
        );
        let weapon = result
            .weapon
            .as_ref()
            .map(hash_map)
            .unwrap_or(0x9e3779b97f4a7c15);
        assert_eq!(weapon, *weapon_hash, "{name}: weapon 面板漂移");
    }
}
