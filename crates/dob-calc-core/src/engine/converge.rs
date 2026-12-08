//! 收敛反馈的 endgame 求值：写者层 → 折叠 → recipe 的三层迭代（design.md 会话六）。
//!
//! 替代 `base_attributes_cached` 的 v1 逐 pass 机器费：控制流逐字复制
//! （条件写入即整 pass 重启不跑表达式；表达式写入重启；pass 计数与 16 上限分支位
//! 完全一致），写者求值的输入供值与 `apply_mod_condition`/`apply_buff_attr_impl`
//! 逐项对齐——迭代轨迹与 v1 逐位一致不依赖反馈图无环（同帧同写者纯函数归纳），
//! 因此运行期不做环检测；失控兜底（64 pass）整体回退 v1 收敛。
//!
//! 适用性闸口（不满足即 None 回退，不写任何状态）：
//! - 任一参与求值的 attr 表达式编译回退（解释器面 volatile 读取不可槽位化）；
//! - 表达式写键/条件写键逃出 plan 键空间；
//! - 表达式输入出现收敛编译面不可能产出的 InputDesc 变体（防御性恒 0，与 harness 逐字）。

use std::collections::HashMap;
use std::sync::Arc;

use super::plan::{BuildPlan, PlanState};
use crate::context::{BuildContext, ConditionTables, Section, WeaponRef};
use crate::expr_compile::{InputDesc, Program};
use crate::limits::CAPPED_SKILL_ATTRS;
use crate::models::AttrMap;

/// 失控兜底总 pass 上限（v1 的病态循环在 cond 路径无上限，endgame 回退保活）。
const BAIL_PASSES: u32 = 64;

/// 三层迭代终止态。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum IterationEnd {
    /// 无写入退出（不动点）。
    Converged,
    /// 16-pass 病态振荡兜底退出：最后一次写入后未重算槽位
    /// （v1 取最后一轮的出口帧语义——属性提取吃写入前帧；但写态已变，
    /// 缓存槽位与写态不一致，调用方必须废弃 eval_version 并拒存 memo）。
    CapExit,
    /// 失控兜底（BAIL_PASSES）。
    Bail,
}

/// 条件判定运算符（编译期定型；未知 op 恒 false，v1 match 兜底逐字）。
#[derive(Debug, Clone, Copy)]
enum CondOp {
    Any,
    Eq,
    Gt,
    Ge,
    Lt,
    Le,
    Ne,
    False,
}

impl CondOp {
    fn parse(op: &str) -> Self {
        match op {
            "*" => CondOp::Any,
            "=" => CondOp::Eq,
            ">" => CondOp::Gt,
            ">=" => CondOp::Ge,
            "<" => CondOp::Lt,
            "<=" => CondOp::Le,
            "!=" => CondOp::Ne,
            _ => CondOp::False,
        }
    }
    fn test(self, value: f64, target: f64) -> bool {
        match self {
            CondOp::Any => true,
            CondOp::Eq => value == target,
            CondOp::Gt => value > target,
            CondOp::Ge => value >= target,
            CondOp::Lt => value < target,
            CondOp::Le => value <= target,
            CondOp::Ne => value != target,
            CondOp::False => false,
        }
    }
}

/// 条件读取源（构建期定型）。
/// 帧属性槽位为 slot+1 编码（0 = 键不在输出集恒读 0.0）；
/// `limit_idx` 为封顶键下标（0-3），-1 = 非封顶键。
#[derive(Debug, Clone, Copy)]
enum CondRead {
    /// 装配期常量（极性计数 / 武器类别计数 / max id 计数）。
    Const(f64),
    /// 帧属性：`slots[slot]`；封顶键按判定帧口径先钳制再读出。
    Attr(u32, i32),
}

impl CondRead {
    fn read(self, slots: &[f64]) -> f64 {
        match self {
            CondRead::Const(value) => value,
            CondRead::Attr(slot, limit_idx) => {
                if slot == 0 {
                    return 0.0;
                }
                let value = slots[(slot - 1) as usize];
                if limit_idx >= 0 {
                    value.min(CAPPED_SKILL_ATTRS[limit_idx as usize].1)
                } else {
                    value
                }
            }
        }
    }
}

/// 条件写者：单个 MOD 实例（判定共享，写键逐条）。
#[derive(Debug, Clone)]
struct CondWriter {
    mod_pos: usize,
    terms: Vec<(CondRead, CondOp, f64)>,
    array_base: CondRead,
    props: Vec<CondPropWrite>,
}

#[derive(Debug, Clone)]
struct CondPropWrite {
    pos: usize,
    /// 写入键（构建期驻留——镜像刷新/回写共享，不再逐处重新解析）。
    key: &'static str,
    value: CondPropValue,
    /// live props 的镜像（变更检测与回写；None = 键缺失）。
    mirror: Option<f64>,
}

#[derive(Debug, Clone, Copy)]
enum CondPropValue {
    Scalar(f64),
    Array(f64, f64),
    /// `(None, None)` 形态：生效判定下不写（键保持原值）；失效判定下照常移除。
    Never,
}

/// 表达式写者。
#[derive(Debug, Clone)]
pub(crate) struct ExprWriter {
    buff_pos: usize,
    pos: usize,
    program: Arc<Program>,
    inputs: Vec<FrameInput>,
    /// own 快照池下标。
    own_idx: usize,
    /// 写入键为封顶键时的 CAPPED 下标（构建期定型——own 快照更新用）。
    own_capped: Option<usize>,
    /// 写入键（构建期驻留——镜像刷新/回写共享）。
    key: &'static str,
    coverage: f64,
    /// live props 的镜像（变更检测与回写；非参与 buff 写不进写态槽时镜像是唯一真值）。
    mirror: Option<f64>,
}

#[derive(Debug, Clone)]
enum FrameInput {
    /// 封顶四键：`(capped(frame[slot]) − own[idx]).min(limit)`；limit 由 idx 查表。
    Capped(u32, usize),
    /// 原*键：`frame[slot] − own[idx]`（未截断）。
    RawCapped(u32, usize),
    /// 充盈威力：base 段槽位 + finalize 汇总槽（两槽相加；base 缺失默认 1.0）。
    Fullness { base: u32, total: u32 },
    /// 普通帧属性（slot+1 编码；缺失取编译期默认 bits）。
    Attr(u32, u64),
    /// 面板读（slot+1 编码；缺失恒 0）。
    Panel(u32),
    /// 常量（协战 Native 预解析值 / 不可达输入的恒 0 兜底——与编译 harness 逐字）。
    Const(f64),
}

/// 帧读取器。
struct Frame<'a> {
    slots: &'a [f64],
}

impl Frame<'_> {
    fn raw(&self, slot: u32) -> f64 {
        if slot == 0 {
            return 0.0;
        }
        self.slots[(slot - 1) as usize]
    }
    fn capped(&self, slot: u32, capped_idx: usize) -> f64 {
        self.raw(slot).min(CAPPED_SKILL_ATTRS[capped_idx].1)
    }
}

/// 写者编译产物（收敛入口构建；结构按覆盖签名跨收敛缓存复用，
/// 镜像/own 每次复用时按 live props 重初始化——结构解析与供值槽位化是真成本）。
#[derive(Debug, Clone)]
pub(crate) struct Writers {
    conds: Vec<CondWriter>,
    exprs: Vec<ExprWriter>,
    /// own 快照池：writer 按 own_idx 索引（pass 入口口径——写时更新即下 pass 初值）。
    owns: Vec<[f64; 4]>,
}

/// 表达式写者的覆盖签名：BUFF 集结构与表达式编译输入面。
/// 表达式**文本与写键必须进签名**——仅按数量计数会让「同计数不同表达式」的
/// 探针 BUFF 错误命中缓存的过期 Program（静默错误收敛，oracle 不可见）。
/// props 空/非空**进**签名：`in_plain_slot`（code 为空或 props 非空）的成员性
/// 依赖 props 空态，探针间同表达式、不同数值 props 的 buff 成员性会翻转——
/// 不纳入签名会让成员性翻转后错误沿用上一份写者集（漏算/错算表达式贡献）。
/// 翻转不可达论证不适用跨探针：签名比对的就是不同 live 输入。
/// （单调性副作用不存在：写回只增不删，已非空的 props 不会回空，无乒乓。）
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct ExprCoverage {
    /// `(下标, 表达式内容指纹, 有 code)`——指纹覆盖逐条 (写键, 表达式文本) 与 props 空态。
    pub buffs: Vec<(usize, u64, bool)>,
}

/// 表达式集内容指纹（FNV-1a）：逐条写入键与表达式文本 + props 空态
///（v1 scaffold 指纹同口径 + 成员性依据位）。
fn expr_digest(buff: &crate::models::LeveledBuff) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let mut mix = |bytes: &[u8]| {
        for byte in bytes {
            hash ^= u64::from(*byte);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
    };
    mix(&(buff.attr_expressions.len() as u64).to_le_bytes());
    mix(&[buff.props.is_empty() as u8]);
    for (key, expression) in buff.attr_expressions.iter() {
        mix(key.as_bytes());
        mix(&[0xff]);
        mix(expression.as_bytes());
        mix(&[0xff]);
    }
    hash
}

/// 键 → base 段输出槽位映射（slot+1 编码，0 = 不在输出集）。
fn base_slot_map(plan: &BuildPlan) -> Vec<u32> {
    let mut map = vec![0u32; plan.keys().len()];
    for &(key, slot) in &plan.base_outputs {
        map[key as usize] = slot + 1;
    }
    map
}

/// 帧属性读取解析（判定链：极性首字 → condition_values → attrs 帧；跳极性变体供数组 base）。
fn resolve_attr_read(
    plan: &BuildPlan,
    base_map: &[u32],
    attr: &str,
    tables: &ConditionTables,
    skip_polarity: bool,
) -> CondRead {
    if !skip_polarity && let Some(first) = attr.chars().next() {
        let mut buf = [0u8; 4];
        let key = first.encode_utf8(&mut buf);
        if let Some(value) = tables
            .polarity
            .iter()
            .find(|(k, _)| k.as_str() == key)
            .map(|(_, v)| *v)
        {
            return CondRead::Const(value);
        }
    }
    if let Some(value) = tables.values.get(attr) {
        return CondRead::Const(*value);
    }
    if let Some(id) = plan.keys().get(attr) {
        let slot = base_map[id as usize];
        let limit_idx = CAPPED_SKILL_ATTRS
            .iter()
            .position(|(key, _)| *key == attr)
            .map(|idx| idx as i32)
            .unwrap_or(-1);
        return CondRead::Attr(slot, limit_idx);
    }
    CondRead::Attr(0, -1)
}

/// 条件写者构建（每轮现构——极性/类别常量依赖 live 实例集，缓存收益不在此）。
fn build_cond_writers(
    ctx: &mut BuildContext<'_>,
    plan: &Arc<BuildPlan>,
    base_map: &[u32],
) -> Option<Vec<CondWriter>> {
    let values = ctx.condition_values();
    let tables = ctx.condition_tables(&values);

    // ---- 条件写者 ----
    let mut conds = Vec::new();
    let mut live_mods: Vec<(u8, Section, usize)> = Vec::new();
    for (section_u8, section, len) in [
        (0u8, Section::Char, ctx.char_mods.len()),
        (1, Section::Melee, ctx.melee_mods.len()),
        (2, Section::Ranged, ctx.ranged_mods.len()),
        (3, Section::Skill, ctx.skill_mods.len()),
    ] {
        for index in 0..len {
            live_mods.push((section_u8, section, index));
        }
    }
    if ctx.aura_mod.is_some() {
        live_mods.push((4u8, Section::Aura, 0));
    }
    for (section_u8, section, index) in live_mods {
        let has_condition = ctx
            .mod_at(section, index)
            .map(|mod_| mod_.has_condition)
            .unwrap_or(false);
        if !has_condition {
            continue;
        }
        let mod_pos = plan.mod_pos_of(section_u8, index as u16)?;
        let is_generic = plan.mod_is_generic(mod_pos);
        let mod_ = ctx.mod_at(section, index)?;
        let mut terms = Vec::new();
        for (attr, op, target) in &mod_.condition_conditions {
            let read = if attr == "*id" {
                CondRead::Const(tables.max_id_count)
            } else {
                resolve_attr_read(plan, &base_map, attr, &tables, false)
            };
            terms.push((read, CondOp::parse(op), *target));
        }
        // 数组形态 base 读取：第一条条件 attr，跳极性表（`*id` 落空两表自然恒 0）
        let array_base = match mod_.condition_conditions.first() {
            Some((attr, _, _)) if attr != "*id" => {
                resolve_attr_read(plan, &base_map, attr, &tables, true)
            }
            _ => CondRead::Attr(0, -1),
        };
        let mut props = Vec::new();
        for (key, scalar, pair) in &mod_.condition_props {
            let key_id = plan.keys().get(key.as_str())?;
            let pos = if is_generic {
                key_id as usize
            } else {
                match plan.mods[mod_pos]
                    .keys
                    .iter()
                    .position(|ops| ops.raw == key_id)
                {
                    Some(pos) => pos,
                    None => return None,
                }
            };
            let value = match (scalar, pair) {
                (_, Some((ratio, cap))) => CondPropValue::Array(*ratio, *cap),
                (Some(value), None) => CondPropValue::Scalar(*value),
                _ => CondPropValue::Never,
            };
            let mirror = mod_.props.get(key).copied();
            props.push(CondPropWrite {
                pos,
                key: crate::attrmap::intern(key),
                value,
                mirror,
            });
        }
        conds.push(CondWriter {
            mod_pos,
            terms,
            array_base,
            props,
        });
    }
    Some(conds)
}

/// 表达式写者构建（probe-buff 无关结构主体可缓存——面板在场旗标/槽位解析/
/// 程序编译输入全部由覆盖签名内事实决定）。
fn build_expr_writers(
    ctx: &mut BuildContext<'_>,
    plan: &Arc<BuildPlan>,
    base_map: &[u32],
) -> Option<(Vec<ExprWriter>, Vec<[f64; 4]>)> {
    // ---- 表达式写者 ----
    // 命名空间扫描（scaffold 逐字——面板在场性按全集表达式口径，含将回退者）
    let mut namespaces: Vec<String> = Vec::new();
    let mut expr_buffs: Vec<(usize, Vec<(String, String)>)> = Vec::new();
    for (index, buff) in ctx.buffs.iter().enumerate() {
        if !BuildContext::in_plain_slot(buff) || buff.attr_expressions.is_empty() {
            continue;
        }
        let mut list = Vec::new();
        for (key, expression) in buff.attr_expressions.iter() {
            list.push((key.clone(), expression.clone()));
            let mut rest = expression.as_str();
            while let Some(pos) = rest.find("::") {
                let head = rest[..pos]
                    .rsplit(|c: char| !c.is_alphanumeric() && c != '_')
                    .next()
                    .unwrap_or("")
                    .trim();
                if !head.is_empty() {
                    namespaces.push(head.to_string());
                }
                rest = &rest[pos + 2..];
            }
        }
        expr_buffs.push((index, list));
    }

    // 面板在场旗标（廉价口径逐字：by_base 永不产出 Selected ⇒ fallback 分支恒 false）
    let mut melee_f = false;
    let mut ranged_f = false;
    let mut skill_f = false;
    {
        let by_base = ctx.weapons_by_base();
        for ns in &namespaces {
            match by_base.get(ns.as_str()) {
                Some(WeaponRef::Melee) => melee_f = true,
                Some(WeaponRef::Ranged) => ranged_f = true,
                Some(WeaponRef::Skill) => skill_f = true,
                _ => {}
            }
        }
    }

    // 编译输入环境（与 v1 prelude 同源）：面板键集 + 技能键表
    let panel_key_set = panel_key_set_of(ctx, melee_f, ranged_f, skill_f);
    let statics = ctx.eval_statics();
    let skill_keys = statics.skill_keys.clone();
    if ctx.expr_programs.0.as_ref() != Some(&skill_keys) {
        ctx.expr_programs.0 = Some(skill_keys.clone());
        ctx.expr_programs.1.clear();
        ctx.compiled_input_cache.clear();
    }
    let panel_keys = crate::expr_compile::static_panel_keys(ctx, &panel_key_set);

    let mut exprs = Vec::new();
    let mut owns: Vec<[f64; 4]> = Vec::new();
    let mut own_index: HashMap<usize, usize> = HashMap::new();
    for (index, list) in &expr_buffs {
        let buff_pos = *index;
        if buff_pos >= ctx.buffs.len() {
            return None;
        }
        if !plan
            .buffs
            .get(buff_pos)
            .is_some_and(|bac| bac.index as usize == buff_pos)
        {
            // 模板覆盖外的 buff（不应出现——探针槽固定预留；防御性回退）
            return None;
        }
        let coverage = ctx.buffs[buff_pos].coverage;
        let own_idx = *own_index.entry(buff_pos).or_insert_with(|| {
            owns.push(
                CAPPED_SKILL_ATTRS
                    .map(|(key, _)| ctx.buffs[buff_pos].props.get(key).copied().unwrap_or(0.0)),
            );
            owns.len() - 1
        });
        for (key, expression) in list {
            let outcome = match ctx.expr_programs.1.get(expression) {
                Some(cached) => cached.clone(),
                None => {
                    let compiled = match crate::expr_compile::compile_expression(
                        ctx,
                        expression,
                        &skill_keys,
                        &panel_keys,
                    ) {
                        crate::expr_compile::CompileOutcome::Compiled(program) => {
                            Some(Arc::new(program))
                        }
                        crate::expr_compile::CompileOutcome::Fallback => None,
                    };
                    ctx.expr_programs
                        .1
                        .insert(expression.clone(), compiled.clone());
                    compiled
                }
            };
            let Some(program) = outcome else {
                // 解释器回退面：volatile 读取不可槽位化，整体回退 v1
                return None;
            };
            // 写键定位：探针槽 pos = 键 id；窄模板 pos = 模板键下标。键空间外 = 不适用。
            let key_id = plan.keys().get(key.as_str())?;
            let is_probe = plan.buff_is_probe(buff_pos);
            let pos = if is_probe {
                key_id as usize
            } else {
                match plan.buffs[buff_pos]
                    .keys
                    .iter()
                    .position(|ops| ops.raw == key_id)
                {
                    Some(pos) => pos,
                    None => return None,
                }
            };
            // 输入槽位化（peer 常量在此解析——需要 &mut ctx）
            let mut inputs = Vec::with_capacity(program.input_descs().len());
            for desc in program.input_descs() {
                inputs.push(lower_input(
                    ctx, desc, plan, &base_map, melee_f, ranged_f, skill_f,
                ));
            }
            let mirror = ctx.buffs[buff_pos].props.get(key).copied();
            let own_capped = CAPPED_SKILL_ATTRS
                .iter()
                .position(|(capped, _)| *capped == key.as_str());
            exprs.push(ExprWriter {
                buff_pos,
                pos,
                program,
                inputs,
                own_idx,
                own_capped,
                key: crate::attrmap::intern(key),
                coverage,
                mirror,
            });
        }
    }
    Some((exprs, owns))
}

/// 表达式覆盖签名快照：逐 buff 的表达式结构 + in_plain_slot 输入。
fn expr_coverage(ctx: &BuildContext<'_>) -> ExprCoverage {
    ExprCoverage {
        buffs: ctx
            .buffs
            .iter()
            .enumerate()
            .map(|(index, buff)| (index, expr_digest(buff), buff.code.is_some()))
            .collect(),
    }
}

/// 表达式输入槽位化（与 `apply_buff_attr_impl` 编译 harness 供值逐项同口径）。
fn lower_input(
    ctx: &mut BuildContext<'_>,
    desc: &InputDesc,
    plan: &BuildPlan,
    base_map: &[u32],
    melee_f: bool,
    ranged_f: bool,
    skill_f: bool,
) -> FrameInput {
    match desc {
        InputDesc::Attr(name, default) => {
            if let Some(idx) = CAPPED_SKILL_ATTRS
                .iter()
                .position(|(capped, _)| **capped == **name)
            {
                let (_, limit) = CAPPED_SKILL_ATTRS[idx];
                let slot = plan
                    .keys()
                    .get(*name)
                    .map(|id| base_map[id as usize])
                    .unwrap_or(0);
                let _ = limit;
                return FrameInput::Capped(slot, idx);
            }
            if let Some(stripped) = name.strip_prefix('原')
                && let Some(idx) = CAPPED_SKILL_ATTRS
                    .iter()
                    .position(|(capped, _)| *capped == stripped)
            {
                let slot = plan
                    .keys()
                    .get(CAPPED_SKILL_ATTRS[idx].0)
                    .map(|id| base_map[id as usize])
                    .unwrap_or(0);
                return FrameInput::RawCapped(slot, idx);
            }
            if *name == "充盈威力" {
                let base = plan
                    .keys()
                    .get("充盈威力")
                    .map(|id| base_map[id as usize])
                    .unwrap_or(0);
                return FrameInput::Fullness {
                    base,
                    total: plan.fullness_total + 1,
                };
            }
            let slot = plan
                .keys()
                .get(*name)
                .map(|id| base_map[id as usize])
                .unwrap_or(0);
            FrameInput::Attr(slot, *default)
        }
        InputDesc::Panel(panel_key, name) => {
            let slot = resolve_panel_slot(ctx, plan, panel_key, name, melee_f, ranged_f, skill_f);
            FrameInput::Panel(slot)
        }
        InputDesc::Native(key, _)
            if key.starts_with("peerattr::") || key.starts_with("peerfv::") =>
        {
            // 协战输入在供值侧解析（解释器/编译 harness 同口径）；上下文级常量预求值
            FrameInput::Const(peer_feed(ctx, key))
        }
        // 伤害链专用输入种类在收敛编译面不可达，harness 的逐字兜底同为恒 0
        _ => FrameInput::Const(0.0),
    }
}

/// 协战 Native 供值（`BuildContext::peer_native_feed` 的静态转发——签名对齐输入下沉闭包）。
fn peer_feed(ctx: &mut BuildContext<'_>, key: &str) -> f64 {
    ctx.peer_native_feed(key)
}

/// 面板键的槽位解析：`weapon_panels_impl` 键集构造 + 继承面板解析逐字。
/// 返回 slot+1 编码（0 = 键不在场或面板内无此键，读取恒 0）。
fn resolve_panel_slot(
    ctx: &BuildContext<'_>,
    plan: &BuildPlan,
    panel_key: &str,
    attr: &str,
    melee_f: bool,
    ranged_f: bool,
    skill_f: bool,
) -> u32 {
    let skill_target = |ctx: &BuildContext<'_>| match ctx.inherited_target(WeaponRef::Skill) {
        WeaponRef::Melee => WeaponRef::Melee,
        WeaponRef::Ranged => WeaponRef::Ranged,
        other => other,
    };
    let has_skill_panel = skill_f && ctx.skill_weapon.is_some();
    let (present, target) = match panel_key {
        "近战" | "melee" => (melee_f, WeaponRef::Melee),
        "远程" | "ranged" => (ranged_f, WeaponRef::Ranged),
        "同律" | "skill" => (has_skill_panel, skill_target(ctx)),
        _ => {
            // 武器技能名：近战 → 远程 → 同律（`or_insert` 在场规则逐字——
            // 槽位面板未请求时该技能名不注册，继续落到下一把武器）
            if melee_f
                && ctx
                    .melee_weapon_skills()
                    .iter()
                    .any(|s| s.name == panel_key)
            {
                (true, WeaponRef::Melee)
            } else if ranged_f
                && ctx
                    .ranged_weapon_skills()
                    .iter()
                    .any(|s| s.name == panel_key)
            {
                (true, WeaponRef::Ranged)
            } else if has_skill_panel
                && ctx
                    .skill_weapon_skills()
                    .iter()
                    .any(|s| s.name == panel_key)
            {
                (has_skill_panel, skill_target(ctx))
            } else {
                (false, WeaponRef::Melee)
            }
        }
    };
    if !present {
        return 0;
    }
    let Some((_, outputs)) = plan.panels.iter().find(|(t, _)| *t == target) else {
        return 0;
    };
    let Some(key_id) = plan.keys().get(attr) else {
        return 0;
    };
    outputs
        .iter()
        .find(|(k, _)| *k == key_id)
        .map(|(_, slot)| slot + 1)
        .unwrap_or(0)
}

/// 面板键集（`weapon_panels_impl` 输出键集构造逐字：槽位名 + 别名 + 武器技能名）。
fn panel_key_set_of(
    ctx: &BuildContext<'_>,
    melee_f: bool,
    ranged_f: bool,
    skill_f: bool,
) -> Vec<String> {
    let mut keys: Vec<String> = Vec::new();
    let has_skill_panel = skill_f && ctx.skill_weapon.is_some();
    let mut push = |key: String| {
        if !keys.contains(&key) {
            keys.push(key);
        }
    };
    if melee_f {
        push("近战".to_string());
        push("melee".to_string());
    }
    if ranged_f {
        push("远程".to_string());
        push("ranged".to_string());
    }
    if has_skill_panel {
        push("同律".to_string());
        push("skill".to_string());
    }
    if melee_f {
        for skill in ctx.melee_weapon_skills() {
            push(skill.name.clone());
        }
    }
    if ranged_f {
        for skill in ctx.ranged_weapon_skills() {
            push(skill.name.clone());
        }
    }
    if has_skill_panel {
        for skill in ctx.skill_weapon_skills() {
            push(skill.name.clone());
        }
    }
    keys
}

/// 缓存复用时的镜像/own 重初始化：写者结构（槽位/程序/读取源）由覆盖签名保证不变，
/// 但 live props 每轮探针不同——镜像与 own 快照必须按当前 live 重取
/// （pass 入口口径；v1 的 props.get 逐字同构）。
fn refresh_writer_mirrors(ctx: &BuildContext<'_>, writers: &mut Writers, plan: &BuildPlan) {
    for writer in writers.conds.iter_mut() {
        let mac = &plan.mods[writer.mod_pos];
        let section = match mac.section {
            0 => Section::Char,
            1 => Section::Melee,
            2 => Section::Ranged,
            3 => Section::Skill,
            _ => Section::Aura,
        };
        if let Some(mod_) = ctx.mod_at(section, mac.index as usize) {
            for prop in writer.props.iter_mut() {
                prop.mirror = mod_.props.get(prop.key).copied();
            }
        }
    }
    for writer in writers.exprs.iter_mut() {
        if let Some(buff) = ctx.buffs.get(writer.buff_pos) {
            writer.mirror = buff.props.get(writer.key).copied();
            writer.coverage = buff.coverage;
            writers.owns[writer.own_idx] =
                CAPPED_SKILL_ATTRS.map(|(key, _)| buff.props.get(key).copied().unwrap_or(0.0));
        }
    }
}

impl<'a> BuildContext<'a> {
    /// endgame 收敛（design.md 会话六）：写者层 → 折叠 → recipe 三层迭代至写态稳定。
    /// 成功收敛返回终态 attrs（capped、finalize 前；v1 `base_attributes_cached` 出口逐字）
    /// 并回写 live props + 失效下游；不适用/失控返回 `None`（状态已复原，调用方走 v1）。
    /// 16-pass 振荡出口（CapExit）置 `endgame_cap_exit`：调用方按 v1 同分支拒存 memo。
    pub(crate) fn converge_endgame(&mut self) -> Option<AttrMap> {
        crate::prof!("endgame::total");
        self.endgame_cap_exit = false;
        let plan = self.v2_plan_arc();
        // 表达式写者缓存：`(结构指纹, 覆盖签名, 技能列表句柄)` 命中即取出直接用、出口放回——
        // 缓存无需保真副本（镜像/own 每轮按 live 全量重初始化），克隆开销归零。
        // 指纹键而非 Arc 指针：plan 重编译后旧 Arc 可能释放，新 plan 复用同址会错误命中。
        // 技能列表句柄进键：技能替换探针重置 `skill_lists` 后命名空间绑定（`weapons_by_base`）
        // 与编译世代（`skill_keys`）全变，缓存写者的面板槽位解析与程序输入布局随之失效；
        // 持 Arc 比对 ptr_eq 免地址复用危害（缓存握有引用，旧句柄不可能释放后被复址）。
        // 条件写者每轮现构（极性/类别常量依赖 live 实例集，缓存不省真成本）。
        let base_map = base_slot_map(&plan);
        let conds = {
            crate::prof!("endgame::build_conds");
            build_cond_writers(self, &plan, &base_map)?
        };
        let plan_fingerprint = self
            .v2_cache
            .as_ref()
            .map(|cache| cache.fingerprint)
            .unwrap_or(0);
        let expr_cov = expr_coverage(self);
        let skill_lists = self.skill_lists();
        let hit_pos = self
            .endgame_writers_cache
            .iter()
            .position(|(fp, ec, lists, _, _)| {
                *fp == plan_fingerprint && *ec == expr_cov && Arc::ptr_eq(lists, &skill_lists)
            });
        let (exprs, owns) = match hit_pos {
            Some(pos) => {
                crate::prof::incr("endgame::writers_hit");
                let entry = &mut self.endgame_writers_cache[pos];
                (std::mem::take(&mut entry.3), std::mem::take(&mut entry.4))
            }
            None => {
                crate::prof::incr("endgame::writers_miss");
                crate::prof!("endgame::build_writers");
                build_expr_writers(self, &plan, &base_map)?
            }
        };
        let mut writers = Writers { conds, exprs, owns };
        // 面板读 × 动态 code 闸门：表达式读面板值且存在改写面板的动态 code 时，
        // v1 验证 pass 的回填面板（含 code 改写）与裸 recipe 面板分叉——endgame 无验证 pass，
        // 整体回退 v1 收敛（design.md W=0 不变式的运行时保险：违反即让位）。
        if writers.exprs.iter().any(|writer| {
            writer
                .inputs
                .iter()
                .any(|input| matches!(input, FrameInput::Panel(_)))
        }) && self.panel_touching_dynamic_code()
        {
            crate::prof::incr("endgame::panel_gate");
            // 命中位取出的写者必须归还——丢弃会让后续同签名探针命中空写者表，
            // 表达式整批跳过（静默错误收敛）
            self.endgame_writers_putback(hit_pos, plan_fingerprint, expr_cov, skill_lists, writers);
            return None;
        }
        // 镜像/own 统一按当前 live props 重初始化（命中缓存的镜像随上轮迭代漂移，
        // 现构写者的镜像也随探针 live 变化——两者同源处理）
        {
            crate::prof!("endgame::refresh");
            refresh_writer_mirrors(self, &mut writers, &plan);
        }
        // 迭代前确保缓存按当前版本求值（首 pass 帧 = 初始写态的求值结果）
        {
            let _ = self.v2_eval();
        }
        let mut cache = self.v2_cache.take().expect("v2 cache");
        let end = {
            crate::prof!("endgame::iterate");
            Self::iterate(&mut cache.state, &plan, &mut writers)
        };
        if end == IterationEnd::Bail {
            // 失控兜底：写态整体废弃重建（live 从未被触碰，new_state 即复原）
            crate::prof::incr("endgame::bail");
            cache.state = plan.new_state(self);
            cache.eval_version = None;
            self.v2_cache = Some(cache);
            self.endgame_writers_putback(hit_pos, plan_fingerprint, expr_cov, skill_lists, writers);
            return None;
        }
        if end == IterationEnd::CapExit {
            // 振荡出口：最后一次写入后未重算槽位（提取帧按 v1 取最后一轮语义保持写入前）。
            // 缓存槽位与最终写态脱节——废弃 eval_version 强制下次求值重算；
            // 同版本 memo 复用亦不安全（v1 同分支 pure_exit=false 拒存），由调用方读标志拒存。
            crate::prof::incr("endgame::cap_exit");
            cache.eval_version = None;
            self.endgame_cap_exit = true;
        }
        // 终态 attrs 提取（exit pass 帧：finalize 前 base 输出 + 封顶钳制；
        // slots 借用读取不复制——read_outputs 只吃切片）
        let attrs = {
            let slots = cache.state.slots();
            let mut map = plan.read_outputs(&plan.base_outputs, slots);
            crate::attributes::apply_skill_attr_caps(&mut map);
            map
        };
        self.v2_cache = Some(cache);
        // 写回 live props（净变更检测：与入口 live 比对，只在差异时重建 + 失效）
        let changed = self.endgame_writeback(&writers, &plan);
        self.endgame_writers_putback(hit_pos, plan_fingerprint, expr_cov, skill_lists, writers);
        if changed {
            self.source_table = self.build_source_table();
            crate::prof::incr("bump::endgame_write");
            self.memo.bump_with_source();
            self.invalidate_derived();
        }
        Some(attrs)
    }

    /// 是否存在改写武器面板的动态 code（全局执行面：`run_dynamic_buff_codes` 同口径——
    /// 字段条件 code 走差分路径不触碰面板对象，不在此列；`touches_panels` 判定逐字）。
    fn panel_touching_dynamic_code(&mut self) -> bool {
        let touches = |code: &str| {
            code.contains("eaponAttr") || code.contains("属性追伤") || code.contains("追加伤害")
        };
        let from_buffs = self
            .dynamic_buff_iter()
            .filter(|buff| !buff.is_field_conditional())
            .filter_map(|buff| buff.code.as_deref())
            .any(touches);
        if from_buffs {
            return true;
        }
        self.effect_code_buffs()
            .into_iter()
            .filter(|effect| !effect.is_field_conditional() && !effect.code.is_empty())
            .any(|effect| touches(&effect.code))
    }

    /// 写者归还：命中位放回取出的写者（镜像已漂移无所谓——下轮 refresh 重初始化）；
    /// 未命中按签名登记新条目（容量 4 覆盖探针进出/移除态的多路乒乓）。
    /// 技能列表句柄一并登记（技能替换重置后旧写者的面板绑定即失效，ptr_eq 不再命中）。
    fn endgame_writers_putback(
        &mut self,
        hit_pos: Option<usize>,
        fingerprint: u64,
        coverage: ExprCoverage,
        skill_lists: Arc<crate::context::SkillLists>,
        writers: Writers,
    ) {
        match hit_pos {
            Some(pos) => {
                let entry = &mut self.endgame_writers_cache[pos];
                entry.3 = writers.exprs;
                entry.4 = writers.owns;
            }
            None => {
                let cache = &mut self.endgame_writers_cache;
                if cache.len() >= 4 {
                    cache.remove(0);
                }
                cache.push((
                    fingerprint,
                    coverage,
                    skill_lists,
                    writers.exprs,
                    writers.owns,
                ));
            }
        }
    }

    /// 三层迭代主循环：控制流与 `base_attributes_cached` 逐字同构。
    /// - pass 计数从 1 起（每 pass 入口 +1），16 上限只在表达式写入分支检查；
    /// - 条件写入即整 pass 重启（表达式不跑）；表达式写入重启；
    /// - 条件与表达式在同一 pass 读同一帧（上轮写入后的重算结果；首 pass 用入口求值）；
    /// - own 快照按 pass 入口口径冻结：本 pass 的写入延迟到全部表达式求值完毕后
    ///   统一应用（v1 `apply_buff_attr_impl` 入口一次性快照 `own_values` 逐字——
    ///   pass 中途更新会让同 pass 后续表达式读到新 own，与 v1 分叉）。
    /// 返回终止态（Bail = 失控，调用方复原回退）。
    fn iterate(state: &mut PlanState, plan: &BuildPlan, writers: &mut Writers) -> IterationEnd {
        let mut pass = 0u32;
        let mut buf: Vec<f64> = Vec::with_capacity(64);
        let mut input_values: Vec<f64> = Vec::with_capacity(8);
        loop {
            pass += 1;
            crate::prof::incr("endgame::passes");
            if pass > BAIL_PASSES {
                return IterationEnd::Bail;
            }
            // 帧：首 pass 复用入口求值；后续 pass（必为有写入重启）先重算
            if pass > 1 {
                crate::prof!("endgame::eval_slots");
                plan.eval_slots(state);
            }
            // 条件写者层（帧读取 → 判定 → 写值收集 → 统一应用）
            let mut cond_changed = false;
            {
                let frame = Frame {
                    slots: state.slots(),
                };
                let mut writes: Vec<(usize, usize, Option<f64>)> = Vec::new();
                for writer in writers.conds.iter_mut() {
                    let effective = writer
                        .terms
                        .iter()
                        .all(|(read, op, target)| op.test(read.read(frame.slots), *target));
                    for prop in writer.props.iter_mut() {
                        let write_key = !matches!(prop.value, CondPropValue::Never) || !effective;
                        let next = if effective {
                            match prop.value {
                                CondPropValue::Scalar(value) => Some(value),
                                CondPropValue::Array(ratio, cap) => {
                                    let base = writer.array_base.read(frame.slots);
                                    Some((base * ratio).min(cap))
                                }
                                CondPropValue::Never => prop.mirror,
                            }
                        } else {
                            None
                        };
                        if write_key && prop.mirror != next {
                            writes.push((writer.mod_pos, prop.pos, next));
                            prop.mirror = next;
                            cond_changed = true;
                        }
                    }
                }
                for (mod_pos, pos, value) in writes {
                    plan.write_mod_prop(state, mod_pos, pos, value);
                }
            }
            if cond_changed {
                continue;
            }
            // 表达式写者层
            let mut expr_changed = false;
            if !writers.exprs.is_empty() {
                let frame = Frame {
                    slots: state.slots(),
                };
                let mut writes: Vec<(usize, usize, Option<f64>)> = Vec::new();
                let mut own_updates: Vec<(usize, usize, f64)> = Vec::new();
                for writer in writers.exprs.iter_mut() {
                    input_values.clear();
                    let own = writers.owns[writer.own_idx];
                    for input in &writer.inputs {
                        let value = match input {
                            FrameInput::Capped(slot, idx) => (frame.capped(*slot, *idx)
                                - own[*idx])
                                .min(CAPPED_SKILL_ATTRS[*idx].1),
                            FrameInput::RawCapped(slot, idx) => frame.raw(*slot) - own[*idx],
                            FrameInput::Fullness { base, total } => {
                                let base_value = if *base == 0 { 1.0 } else { frame.raw(*base) };
                                base_value + frame.raw(*total)
                            }
                            FrameInput::Attr(slot, default) => {
                                if *slot == 0 {
                                    f64::from_bits(*default)
                                } else {
                                    frame.raw(*slot)
                                }
                            }
                            FrameInput::Panel(slot) => frame.raw(*slot),
                            FrameInput::Const(value) => *value,
                        };
                        input_values.push(value);
                    }
                    let value = writer.program.eval(&input_values, &mut buf);
                    let next = if value.is_finite() { value } else { 0.0 } * writer.coverage;
                    // 变更检测对照镜像（coverage 乘法在比对前——v1 写回口径逐字）
                    if writer.mirror != Some(next) {
                        writes.push((writer.buff_pos, writer.pos, Some(next)));
                        writer.mirror = Some(next);
                        expr_changed = true;
                        // own 快照按写入键归属登记，pass 尾部统一应用（pass 入口口径——
                        // v1 一次性快照逐字）；封顶归属构建期定型
                        if let Some(idx) = writer.own_capped {
                            own_updates.push((writer.own_idx, idx, next));
                        }
                    }
                }
                for (own_idx, idx, value) in own_updates {
                    writers.owns[own_idx][idx] = value;
                }
                for (buff_pos, pos, value) in writes {
                    plan.write_buff_prop(state, buff_pos, pos, value);
                }
            }
            if expr_changed {
                if pass >= 16 {
                    // 病态振荡兜底：取最后一轮（v1 分支位逐字）
                    return IterationEnd::CapExit;
                }
                continue;
            }
            return IterationEnd::Converged;
        }
    }

    /// 终态写回 live props：净效果与入口 live 比对（最终值等同 ⇒ 零写入零失效）。
    /// 镜像即终态真值（生效判定下的 Never 键镜像恒初值——与 v1 「不写」一致；
    /// 失效判定下 Never 键照常移除）。返回是否存在净变更。
    fn endgame_writeback(&mut self, writers: &Writers, plan: &BuildPlan) -> bool {
        crate::prof!("endgame::writeback");
        let mut changed = false;
        for writer in &writers.conds {
            let mac = &plan.mods[writer.mod_pos];
            let section = match mac.section {
                0 => Section::Char,
                1 => Section::Melee,
                2 => Section::Ranged,
                3 => Section::Skill,
                _ => Section::Aura,
            };
            let index = mac.index as usize;
            let Some(mod_) = self.mod_at_mut(section, index) else {
                continue;
            };
            for prop in &writer.props {
                match prop.mirror {
                    Some(value) => {
                        if mod_.props.get(prop.key).copied() != Some(value) {
                            changed = true;
                            mod_.props.insert(prop.key, value);
                        }
                    }
                    None => {
                        if mod_.props.remove(prop.key).is_some() {
                            changed = true;
                        }
                    }
                }
            }
        }
        for writer in &writers.exprs {
            if let Some(value) = writer.mirror
                && let Some(buff) = self.buffs.get_mut(writer.buff_pos)
                && buff.props.get(writer.key).copied() != Some(value)
            {
                changed = true;
                buff.props.insert(writer.key, value);
            }
        }
        changed
    }
}
