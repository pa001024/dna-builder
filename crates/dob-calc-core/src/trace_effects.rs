//! 溯源效果：从 `CharSettings` 与静态溯源表直接派生。
//! 静态溯源表由数据层导出到 wasm modules（`traceEffects`，含手写 BUFF 派生 + 精确表合并），
//! Rust 不解析中文原文；语义口径：
//! - 逐根源开关：各根源独立生效，效果 / 层数档位 / 规则只看所属根源是否开启；
//! - 数字为每层数值 × 等级 × 覆盖率；数组按等级取档 × 覆盖率；
//!   技能等级三键永不缩放（半个技能等级不存在）；
//!   表达式不按等级缩放（自带量纲），但乘覆盖率（与 BUFF `applyAttr` 口径一致）。

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value};

use crate::buff_level::SKILL_LEVEL_KEYS;
use crate::config::{AssistSettings, CharSettings, TranscendSide};
use crate::models::{LeveledBuff, normalize_team_char_id};
use crate::record::Record;
use crate::tables::BuildTables;

pub const TRACE_LEVEL_MAX: i64 = 7;

/// 溯源规则会按名改写 / 按名触发的 BUFF 名集合（收益快路径的保守回退名单）。
pub fn referenced_buff_names(tables: &BuildTables) -> HashSet<String> {
    let mut names = HashSet::new();
    for effects in tables.trace_effects.values() {
        for effect in effects {
            if let Some(required) = &effect.requires_buff {
                names.insert(required.clone());
            }
            for rule in &effect.rules {
                names.insert(rule.target.clone());
            }
        }
    }
    names
}

/// 技能等级三键：数值属性按等级 × 覆盖率缩放时跳过（半个技能等级不存在）。
fn is_skill_level_attr_key(property: &str) -> bool {
    SKILL_LEVEL_KEYS.contains(&property)
}

/// 溯源数值：数字（每层）/ 数组（各等级绝对值）/ 表达式原文。
#[derive(Debug, Clone, PartialEq)]
pub enum TraceValue {
    Number(f64),
    Array(Vec<f64>),
    Expr(String),
}

impl TraceValue {
    fn from_json(value: &Value) -> Option<Self> {
        if let Some(number) = value.as_f64() {
            return Some(Self::Number(number));
        }
        if let Some(items) = value.as_array() {
            let numbers: Vec<f64> = items.iter().filter_map(Value::as_f64).collect();
            if !numbers.is_empty() {
                return Some(Self::Array(numbers));
            }
            return None;
        }
        value.as_str().map(|text| Self::Expr(text.to_string()))
    }
}

#[derive(Debug, Clone)]
pub struct TraceLayerDef {
    pub default: f64,
    pub with_grade: Vec<(f64, f64)>,
}

#[derive(Debug, Clone)]
pub struct TraceRule {
    pub grade: f64,
    pub target: String,
    pub attrs: Vec<(String, TraceValue)>,
    pub scope: Option<String>,
}

#[derive(Debug, Clone)]
pub struct TraceEffect {
    pub char_id: i64,
    pub grade: f64,
    pub name: String,
    pub target: String,
    pub attrs: Vec<(String, TraceValue)>,
    pub layers: Option<TraceLayerDef>,
    pub mx: Option<f64>,
    pub requires_buff: Option<String>,
    pub rules: Vec<TraceRule>,
}

/// 一条生效的字段覆盖（作用于同名手动 BUFF）。
#[derive(Debug, Clone)]
pub struct TraceOverride {
    pub target: String,
    pub attrs: Vec<(String, TraceValue)>,
}

/// 一次溯源收集的结果。
#[derive(Debug, Clone, Default)]
pub struct TraceCollect {
    pub buffs: Vec<LeveledBuff>,
    pub overrides: Vec<TraceOverride>,
}

/// 解析静态溯源表：`{ charId: [effect, ...] }`。
pub fn parse_trace_table(value: Option<&Value>) -> HashMap<i64, Vec<TraceEffect>> {
    let mut table: HashMap<i64, Vec<TraceEffect>> = HashMap::new();
    let Some(object) = value.and_then(Value::as_object) else {
        return table;
    };
    for (raw_id, list) in object {
        let Ok(char_id) = raw_id.parse::<i64>() else {
            continue;
        };
        let Some(entries) = list.as_array() else {
            continue;
        };
        let effects: Vec<TraceEffect> = entries.iter().filter_map(parse_effect).collect();
        if !effects.is_empty() {
            table.insert(char_id, effects);
        }
    }
    table
}

fn parse_value_entries(value: Option<&Value>) -> Vec<(String, TraceValue)> {
    let Some(object) = value.and_then(Value::as_object) else {
        return Vec::new();
    };
    object
        .iter()
        .filter_map(|(key, value)| Some((key.clone(), TraceValue::from_json(value)?)))
        .collect()
}

fn parse_effect(value: &Value) -> Option<TraceEffect> {
    let object = value.as_object()?;
    let char_id = object.get("charId").and_then(Value::as_f64)? as i64;
    let grade = object.get("grade").and_then(Value::as_f64)?;
    let name = object
        .get("name")
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    let target = object
        .get("target")
        .and_then(Value::as_str)
        .unwrap_or("self")
        .to_string();
    let attrs = parse_value_entries(object.get("attrs"));
    let layers = object.get("layers").and_then(|value| {
        let object = value.as_object()?;
        Some(TraceLayerDef {
            default: object.get("default").and_then(Value::as_f64)?,
            with_grade: object
                .get("withGrade")
                .and_then(Value::as_array)
                .map(|steps| {
                    steps
                        .iter()
                        .filter_map(|step| {
                            let step = step.as_object()?;
                            Some((
                                step.get("grade").and_then(Value::as_f64)?,
                                step.get("layers").and_then(Value::as_f64)?,
                            ))
                        })
                        .collect()
                })
                .unwrap_or_default(),
        })
    });
    let rules = object
        .get("rules")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(parse_rule).collect())
        .unwrap_or_default();
    Some(TraceEffect {
        char_id,
        grade,
        name,
        target,
        attrs,
        layers,
        mx: object.get("mx").and_then(Value::as_f64),
        requires_buff: object
            .get("requiresBuff")
            .and_then(Value::as_str)
            .map(str::to_string),
        rules,
    })
}

fn parse_rule(value: &Value) -> Option<TraceRule> {
    let object = value.as_object()?;
    Some(TraceRule {
        grade: object.get("grade").and_then(Value::as_f64)?,
        target: object.get("target").and_then(Value::as_str)?.to_string(),
        attrs: parse_value_entries(object.get("attrs")),
        scope: object
            .get("scope")
            .and_then(Value::as_str)
            .map(str::to_string),
    })
}

/// 一侧溯源上下文。
#[derive(Debug, Clone)]
struct TraceSideState {
    side: TranscendSide,
    char_id: Option<i64>,
    active: bool,
    off_roots: Option<Vec<i64>>,
    stacks: Vec<(i64, f64, Option<f64>)>,
    buff_names: HashSet<String>,
}

/// 角色最大根源数：`min(7, 角色溯源原文条数)`。
fn max_trace_level(tables: &BuildTables, char_id: Option<i64>) -> i64 {
    let Some(id) = char_id else { return 0 };
    let Some(record) = tables.chars.get(&id) else {
        return 0;
    };
    let count = record
        .value("溯源")
        .and_then(Value::as_array)
        .map(|items| items.len())
        .unwrap_or(0);
    (count as i64).min(TRACE_LEVEL_MAX)
}

fn root_limit(tables: &BuildTables, char_id: Option<i64>) -> i64 {
    let max = max_trace_level(tables, char_id);
    if max > 0 { max } else { TRACE_LEVEL_MAX }
}

/// 归一化关闭的根源集合（整数、按角色上限过滤；缺省 = 全部激活）与是否有任一根源开启。
/// 全关时调用方整侧跳过，避免为空集合重复扫描。
fn resolve_off_roots(
    tables: &BuildTables,
    char_id: Option<i64>,
    off_roots: Option<&[i64]>,
) -> (HashSet<i64>, bool) {
    let limit = root_limit(tables, char_id);
    let off: HashSet<i64> = off_roots
        .unwrap_or(&[])
        .iter()
        .copied()
        .filter(|root| *root >= 1 && *root <= limit)
        .collect();
    let active = (1..=limit).any(|root| !off.contains(&root));
    (off, active)
}

/// `*溯` 手写条目是否恰是「所属角色名 + 数字 + 溯」的固定键（已由结构化溯源接管）。
pub fn is_legacy_trace_buff_name(tables: &BuildTables, owner_id: i64, name: &str) -> bool {
    let Some(record) = tables.chars.get(&owner_id) else {
        return false;
    };
    let prefix = record.text("名称");
    if prefix.is_empty() || !name.starts_with(prefix.as_str()) || !name.ends_with('溯') {
        return false;
    }
    let digits = &name[prefix.len()..name.len() - '溯'.len_utf8()];
    if digits.is_empty() || !digits.chars().all(|ch| ch.is_ascii_digit()) {
        return false;
    }
    let Ok(grade) = digits.parse::<i64>() else {
        return false;
    };
    grade >= 1 && grade <= max_trace_level(tables, Some(owner_id))
}

/// 固定键 `*溯` 条目的持有角色是否已在队内：持有者在队时其溯源区自动注入，
/// 手动条目（任意侧）不再注入；持有者不在队时仍可跨角色借用。
pub fn is_team_legacy_trace_buff(
    tables: &BuildTables,
    owner_id: i64,
    name: &str,
    team_char_ids: &[i64],
) -> bool {
    is_legacy_trace_buff_name(tables, owner_id, name) && team_char_ids.contains(&owner_id)
}

/// 某根源的层数 / 覆盖率（缺省 = `mx` 满层、覆盖率 1）。
fn stack_value(stacks: &[(i64, f64, Option<f64>)], root: i64, mx: Option<f64>) -> (f64, f64) {
    let max_level = match mx {
        Some(value) if value.is_finite() && value > 1.0 => value.round().max(1.0),
        _ => 1.0,
    };
    let entry = stacks
        .iter()
        .rev()
        .find(|(item_root, _, _)| *item_root == root);
    let level = match entry {
        Some((_, level, _)) if level.is_finite() => level.round().clamp(1.0, max_level),
        _ => max_level,
    };
    let coverage = match entry {
        Some((_, _, Some(coverage))) if coverage.is_finite() => coverage.clamp(0.0, 1.0),
        _ => 1.0,
    };
    (level, coverage)
}

/// 层数上下文：提升档位只看所属根源是否开启（逐根源开关，无累积口径）。
fn resolve_layers(tables: &BuildTables, char_id: i64, is_root_active: impl Fn(i64) -> bool) -> f64 {
    let Some(effects) = tables.trace_effects.get(&char_id) else {
        return 0.0;
    };
    let mut has_layers = false;
    let mut layers = 0.0_f64;
    for effect in effects {
        let Some(def) = &effect.layers else { continue };
        has_layers = true;
        let mut value = def.default;
        let mut applied = -1.0_f64;
        for (step_grade, step_layers) in &def.with_grade {
            if *step_grade <= applied {
                continue;
            }
            if !is_root_active(*step_grade as i64) {
                continue;
            }
            applied = *step_grade;
            value = *step_layers;
        }
        layers = layers.max(value);
    }
    if has_layers { layers } else { 0.0 }
}

/// 简单四则运算（占位符替换后的纯数字表达式）；不合法时返回 `None`。
fn eval_arithmetic(text: &str) -> Option<f64> {
    struct Parser<'a> {
        bytes: &'a [u8],
        index: usize,
    }
    impl<'a> Parser<'a> {
        fn new(text: &'a str) -> Self {
            Self {
                bytes: text.as_bytes(),
                index: 0,
            }
        }
        fn skip(&mut self) {
            while self.index < self.bytes.len() && (self.bytes[self.index] as char).is_whitespace()
            {
                self.index += 1;
            }
        }
        fn peek(&mut self) -> Option<u8> {
            self.skip();
            self.bytes.get(self.index).copied()
        }
        fn take(&mut self, expected: u8) -> bool {
            if self.peek() == Some(expected) {
                self.index += 1;
                true
            } else {
                false
            }
        }
        fn number(&mut self) -> Option<f64> {
            self.skip();
            let start = self.index;
            while self.index < self.bytes.len()
                && ((self.bytes[self.index] as char).is_ascii_digit()
                    || self.bytes[self.index] == b'.')
            {
                self.index += 1;
            }
            if start == self.index {
                return None;
            }
            std::str::from_utf8(&self.bytes[start..self.index])
                .ok()?
                .parse()
                .ok()
        }
        fn factor(&mut self) -> Option<f64> {
            if self.take(b'(') {
                let value = self.expr()?;
                return if self.take(b')') { Some(value) } else { None };
            }
            if self.take(b'-') {
                return Some(-self.factor()?);
            }
            if self.take(b'+') {
                return self.factor();
            }
            self.number()
        }
        fn term(&mut self) -> Option<f64> {
            let mut value = self.factor()?;
            loop {
                match self.peek() {
                    Some(b'*') => {
                        self.index += 1;
                        value *= self.factor()?;
                    }
                    Some(b'/') => {
                        self.index += 1;
                        let divisor = self.factor()?;
                        if divisor == 0.0 {
                            return None;
                        }
                        value /= divisor;
                    }
                    _ => return Some(value),
                }
            }
        }
        fn expr(&mut self) -> Option<f64> {
            let mut value = self.term()?;
            loop {
                match self.peek() {
                    Some(b'+') => {
                        self.index += 1;
                        value += self.term()?;
                    }
                    Some(b'-') => {
                        self.index += 1;
                        value -= self.term()?;
                    }
                    _ => return Some(value),
                }
            }
        }
    }
    let mut parser = Parser::new(text);
    let value = parser.expr()?;
    parser.skip();
    if parser.index == parser.bytes.len() {
        Some(value)
    } else {
        None
    }
}

/// 规则 / 效果数值占位符替换：数字 / 数组原样；`{层数}` 替换后纯算术求值，否则保留表达式原文。
fn resolve_trace_attr_value(value: &TraceValue, layers: f64) -> TraceValue {
    match value {
        TraceValue::Number(number) => TraceValue::Number(*number),
        TraceValue::Array(items) => TraceValue::Array(items.clone()),
        TraceValue::Expr(text) => {
            let substituted = text.replace("{层数}", &format!("{layers}"));
            if substituted
                .chars()
                .all(|ch| ch.is_ascii_digit() || ". +-*/()\t\r\n".contains(ch))
            {
                match eval_arithmetic(&substituted) {
                    Some(number) if number.is_finite() => TraceValue::Number(number),
                    _ => TraceValue::Number(0.0),
                }
            } else {
                TraceValue::Expr(substituted)
            }
        }
    }
}

/// 按根源等级 / 覆盖率物化单条溯源属性：
/// 数字 × 等级 × 覆盖率；数组按等级取档（钳 1..长度）× 覆盖率；技能等级三键不缩放；
/// 表达式不按等级缩放（自带量纲），但乘覆盖率（与 BUFF `applyAttr` 的覆盖率口径一致），
/// 以乘法前缀的形式拼进表达式。
fn materialize_trace_attr_value(
    value: &TraceValue,
    layers: f64,
    level: f64,
    coverage: f64,
    property: &str,
) -> TraceValue {
    // 数组按等级取档：直接索引，避免为选一个元素克隆整个数组
    if let TraceValue::Array(items) = value {
        let index = (level.round().max(1.0) as usize).min(items.len().max(1)) - 1;
        let picked = items.get(index).copied().unwrap_or(0.0);
        return TraceValue::Number(picked * coverage);
    }
    match resolve_trace_attr_value(value, layers) {
        // 纯算术表达式会在此固化为数字，缩放口径与数字属性一致
        TraceValue::Number(number) => {
            if is_skill_level_attr_key(property) {
                TraceValue::Number(number)
            } else {
                TraceValue::Number(number * level * coverage)
            }
        }
        TraceValue::Expr(text) if coverage < 1.0 => {
            TraceValue::Expr(format!("({coverage})*({text})"))
        }
        other => other,
    }
}

fn merge_trace_attr_value(existing: Option<&TraceValue>, incoming: TraceValue) -> TraceValue {
    match (existing, incoming) {
        (None, value) => value,
        (Some(TraceValue::Number(left)), TraceValue::Number(right)) => {
            TraceValue::Number(left + right)
        }
        (Some(left), right) => {
            TraceValue::Expr(format!("({})+({})", value_text(left), value_text(&right)))
        }
    }
}

fn value_text(value: &TraceValue) -> String {
    match value {
        TraceValue::Number(number) => format!("{number}"),
        TraceValue::Array(items) => items
            .last()
            .map(|number| format!("{number}"))
            .unwrap_or_else(|| "0".to_string()),
        TraceValue::Expr(text) => text.clone(),
    }
}

/// 某侧溯源技能等级增量：求和生效效果里的数值技能等级键
///（`self` / `all-teammates`，尊重 `requiresBuff`；3 溯 战技+2/被动+1、5 溯 终结技+2/被动+1 的属性键形态）。
fn trace_skill_level_bonus(
    tables: &BuildTables,
    char_id: i64,
    off: &HashSet<i64>,
    buff_names: &HashSet<String>,
) -> [f64; 3] {
    let mut bonus = [0.0_f64; 3];
    for effect in tables.trace_effects.get(&char_id).into_iter().flatten() {
        let effect_grade = effect.grade as i64;
        if off.contains(&effect_grade) {
            continue;
        }
        if effect.target != "self" && effect.target != "all-teammates" {
            continue;
        }
        if let Some(required) = &effect.requires_buff {
            if !buff_names.contains(required) {
                continue;
            }
        }
        for (property, value) in &effect.attrs {
            let TraceValue::Number(number) = value else {
                continue;
            };
            let Some(index) = SKILL_LEVEL_KEYS.iter().position(|key| *key == property) else {
                continue;
            };
            bonus[index] += number;
        }
    }
    bonus
}

fn side_settings(
    settings: &CharSettings,
    side: TranscendSide,
    main_char_id: Option<i64>,
) -> TraceSideState {
    let (char_id, off_roots, stacks, buffs) = match side {
        TranscendSide::Main => (
            normalize_team_char_id(main_char_id),
            settings.trace_off_roots.clone(),
            settings.trace_stacks.clone(),
            settings
                .buffs
                .iter()
                .map(|entry| entry.0.clone())
                .collect::<HashSet<_>>(),
        ),
        _ => {
            let (team_id, assist) = match side {
                TranscendSide::Assist1 => (settings.team1, settings.assist1.as_ref()),
                TranscendSide::Assist2 => (settings.team2, settings.assist2.as_ref()),
                TranscendSide::Main => unreachable!(),
            };
            let empty = AssistSettings::default();
            let assist = assist.unwrap_or(&empty);
            (
                normalize_team_char_id(team_id),
                assist.trace_off_roots.clone(),
                assist.trace_stacks.clone(),
                assist
                    .buffs
                    .iter()
                    .map(|entry| entry.0.clone())
                    .collect::<HashSet<_>>(),
            )
        }
    };
    TraceSideState {
        side,
        char_id,
        active: char_id.is_some(),
        off_roots,
        stacks: stacks
            .iter()
            .map(|entry| (entry[0] as i64, entry[1], entry.get(2).copied()))
            .collect(),
        buff_names: buffs,
    }
}

/// 收集某构筑位应注入的溯源效果（buff + 手动 BUFF 字段覆盖）。
/// 停用（目标函数「启用」）不参与收发判定（§158）。
/// 溯源 memo 输入散列：三侧 char id / 层数 / 关闭根 / 手动 BUFF 名集（逐位混合）。
fn hash_trace_inputs(sides: &[TraceSideState; 3]) -> u64 {
    let mut h = 0xcbf29ce484222325u64;
    let mut mix = |value: u64| {
        h ^= value;
        h = h.wrapping_mul(0x100000001b3);
    };
    for state in sides {
        mix(state.char_id.unwrap_or(-1) as u64);
        mix(state.active as u64);
        for (root, level, coverage) in &state.stacks {
            mix(*root as u64);
            mix(level.to_bits());
            mix(coverage.map(|v| v.to_bits()).unwrap_or(u64::MAX));
        }
        mix(u64::MAX - 1);
        let mut off: Vec<i64> = state.off_roots.clone().unwrap_or_default();
        off.sort_unstable();
        for root in off {
            mix(root as u64);
        }
        mix(u64::MAX - 2);
        let mut names: Vec<&str> = state.buff_names.iter().map(String::as_str).collect();
        names.sort_unstable();
        for name in names {
            for byte in name.as_bytes() {
                mix(u64::from(*byte));
            }
            mix(u64::MAX - 3);
        }
        mix(u64::MAX - 4);
    }
    h
}

pub fn collect_trace_effects(
    tables: &BuildTables,
    settings: &CharSettings,
    side: TranscendSide,
    main_char_id: Option<i64>,
) -> TraceCollect {
    crate::prof!("trace::collect_trace_effects");
    let sides = [
        side_settings(settings, TranscendSide::Main, main_char_id),
        side_settings(settings, TranscendSide::Assist1, main_char_id),
        side_settings(settings, TranscendSide::Assist2, main_char_id),
    ];
    // memo：输入面 = 三侧 char id / 层数 / 关闭根 / 手动 BUFF 名集（装备无关）。
    // 自动配装逐候选只变升华装备，散列跨候选恒定命中。
    let memo_key = (side as u8, hash_trace_inputs(&sides));
    {
        let guard = tables.trace_memo.lock().expect("trace memo lock");
        if let Some(hit) = guard.get(&memo_key) {
            crate::prof::incr("trace::memo_hit");
            return hit.clone();
        }
    }
    crate::prof::incr("trace::memo_miss");
    let mut result = TraceCollect::default();
    let target_names = sides
        .iter()
        .find(|state| state.side == side)
        .map(|state| &state.buff_names);
    let mut merged: HashMap<String, (TranscendSide, i64, i64, Vec<(String, TraceValue)>)> =
        HashMap::new();
    let mut overrides: HashMap<String, Vec<(String, TraceValue)>> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    for source in &sides {
        let Some(char_id) = source.char_id.filter(|_| source.active) else {
            continue;
        };
        let (off, active) = resolve_off_roots(tables, source.char_id, source.off_roots.as_deref());
        if !active {
            continue;
        }
        let own = source.side == side;
        // 按引用迭代静态溯源表：收集过程不改动表，深拷贝纯属分配开销（装配热路径）
        let effects: &[TraceEffect] = tables
            .trace_effects
            .get(&char_id)
            .map(Vec::as_slice)
            .unwrap_or(&[]);
        let layers = resolve_layers(tables, char_id, |root| !off.contains(&root));
        let mut apply_rule = |rule: &TraceRule| {
            if off.contains(&(rule.grade as i64)) {
                return;
            }
            let scope = rule.scope.as_deref().unwrap_or("all-teammates");
            let reaches_self = scope == "self" || scope == "all-teammates";
            let reaches_others = scope == "all-teammates" || scope == "other-teammates";
            if if own { !reaches_self } else { !reaches_others } {
                return;
            }
            if !target_names.is_some_and(|names| names.contains(&rule.target)) {
                return;
            }
            let entry = overrides.entry(rule.target.clone()).or_default();
            for (property, value) in &rule.attrs {
                let resolved = resolve_trace_attr_value(value, layers);
                match entry.iter_mut().find(|(key, _)| key == property) {
                    Some(slot) => slot.1 = resolved,
                    None => entry.push((property.clone(), resolved)),
                }
            }
        };
        for effect in effects {
            if off.contains(&(effect.grade as i64)) {
                continue;
            }
            for rule in &effect.rules {
                apply_rule(rule);
            }
        }
        for effect in effects {
            let effect_grade = effect.grade as i64;
            if off.contains(&effect_grade) {
                continue;
            }
            let reaches_self = effect.target == "self" || effect.target == "all-teammates";
            let reaches_others =
                effect.target == "all-teammates" || effect.target == "other-teammates";
            if if own { !reaches_self } else { !reaches_others } {
                continue;
            }
            if let Some(required) = &effect.requires_buff {
                if !target_names.is_some_and(|names| names.contains(required)) {
                    continue;
                }
            }
            if effect.attrs.is_empty() {
                continue;
            }
            let (stack_level, stack_coverage) =
                stack_value(&source.stacks, effect_grade, effect.mx);
            let key = format!("{}:{}:{}", side_key(source.side), char_id, effect_grade);
            if !merged.contains_key(&key) {
                order.push(key.clone());
                merged.insert(
                    key.clone(),
                    (source.side, char_id, effect_grade, Vec::new()),
                );
            }
            let bucket = merged.get_mut(&key).expect("bucket");
            for (property, value) in &effect.attrs {
                let scaled = materialize_trace_attr_value(
                    value,
                    layers,
                    stack_level,
                    stack_coverage,
                    property,
                );
                let existing = bucket.3.iter_mut().find(|(name, _)| name == property);
                match existing {
                    Some(slot) => slot.1 = merge_trace_attr_value(Some(&slot.1), scaled),
                    None => bucket.3.push((property.clone(), scaled)),
                }
            }
        }
    }

    for key in order {
        let Some((_owner_side, char_id, grade, attrs)) = merged.remove(&key) else {
            continue;
        };
        if attrs.is_empty() {
            continue;
        }
        result
            .buffs
            .push(create_trace_buff(tables, char_id, grade, attrs));
    }
    for (target_name, attrs) in overrides {
        result.overrides.push(TraceOverride {
            target: target_name,
            attrs,
        });
    }
    tables
        .trace_memo
        .lock()
        .expect("trace memo lock")
        .insert(memo_key, result.clone());
    result
}

fn side_key(side: TranscendSide) -> &'static str {
    match side {
        TranscendSide::Main => "main",
        TranscendSide::Assist1 => "assist1",
        TranscendSide::Assist2 => "assist2",
    }
}

/// 构造一条溯源派生 BUFF（数值在收集期固化，等级恒为 1）。
fn create_trace_buff(
    tables: &BuildTables,
    char_id: i64,
    grade: i64,
    attrs: Vec<(String, TraceValue)>,
) -> LeveledBuff {
    let name = tables
        .chars
        .get(&char_id)
        .map(|record| format!("{}{}溯", record.text("名称"), grade))
        .unwrap_or_else(|| "溯源".to_string());
    let description = tables
        .chars
        .get(&char_id)
        .and_then(|record| {
            record
                .value("溯源")
                .and_then(Value::as_array)
                .and_then(|items| items.get((grade - 1).max(0) as usize))
                .and_then(Value::as_str)
                .map(str::to_string)
        })
        .unwrap_or_default();
    let mut attr = Map::new();
    for (property, value) in attrs {
        attr.insert(
            property,
            match value {
                TraceValue::Number(number) => serde_json::json!(number),
                TraceValue::Array(items) => serde_json::json!(items),
                TraceValue::Expr(text) => serde_json::json!(text),
            },
        );
    }
    let mut data = Map::new();
    data.insert("id".to_string(), serde_json::json!(char_id));
    data.insert("名称".to_string(), serde_json::json!(name));
    data.insert("描述".to_string(), serde_json::json!(description));
    data.insert("attr".to_string(), Value::Object(attr));
    LeveledBuff::new(Record::from_map(data), Some(1.0))
}

/// 把规则覆盖应用到手动 BUFF 的原始记录（同名属性覆盖，其它字段保留）。
pub fn apply_overrides(record: &Record, overrides: &[TraceOverride]) -> Record {
    let Some(entry) = overrides
        .iter()
        .find(|item| item.target == record.text("名称"))
    else {
        return record.clone();
    };
    let mut map = record.as_map().clone();
    let mut attr = map
        .get("attr")
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    for (key, value) in &entry.attrs {
        attr.insert(
            key.clone(),
            match value {
                TraceValue::Number(number) => serde_json::json!(number),
                TraceValue::Array(items) => serde_json::json!(items),
                TraceValue::Expr(text) => serde_json::json!(text),
            },
        );
    }
    map.insert("attr".to_string(), Value::Object(attr));
    Record::from_map(map)
}

/// 某侧溯源技能等级增量（供 `等级来源` 预解析复用）：求和生效效果里的数值技能等级键。
pub fn resolve_trace_skill_level_bonus(
    tables: &BuildTables,
    settings: &CharSettings,
    side: TranscendSide,
    main_char_id: Option<i64>,
) -> [f64; 3] {
    let state = side_settings(settings, side, main_char_id);
    let Some(char_id) = state.char_id else {
        return [0.0; 3];
    };
    let (off, active) = resolve_off_roots(tables, state.char_id, state.off_roots.as_deref());
    if !active {
        return [0.0; 3];
    }
    trace_skill_level_bonus(tables, char_id, &off, &state.buff_names)
}
