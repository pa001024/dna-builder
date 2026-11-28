//! 溯源效果：从 `CharSettings` 与静态溯源表直接派生（TS `traceEffects.ts` 的 Rust 实现）。
//!
//! 静态溯源表由 TS 数据层导出到 wasm modules（`traceEffects`），Rust 不解析中文原文；
//! 选择 / 层数 / 覆盖 / 规则与技能等级增量的语义逐条对齐 TS。

use std::collections::{HashMap, HashSet};

use serde_json::{Map, Value};

use crate::config::{AssistSettings, CharSettings, TranscendSide};
use crate::models::LeveledBuff;
use crate::record::Record;
use crate::tables::BuildTables;

pub const TRACE_LEVEL_MAX: i64 = 7;
const TRACE_SKILL_LEVEL_MAX: f64 = 30.0;

/// 溯源数值：数字或表达式原文。
#[derive(Debug, Clone, PartialEq)]
pub enum TraceValue {
    Number(f64),
    Expr(String),
}

impl TraceValue {
    fn from_json(value: &Value) -> Option<Self> {
        if let Some(number) = value.as_f64() {
            return Some(Self::Number(number));
        }
        value.as_str().map(|text| Self::Expr(text.to_string()))
    }
}

#[derive(Debug, Clone)]
pub struct TraceSkillLevel {
    pub skill_id: i64,
    pub add: f64,
}

#[derive(Debug, Clone)]
pub struct TraceLayerDef {
    pub default: f64,
    pub with_grade: Vec<(f64, f64)>,
}

#[derive(Debug, Clone)]
pub enum TraceConditionSource {
    TraceLevel,
    SkillLevel(usize),
    Attr { key: String, side: String },
}

#[derive(Debug, Clone)]
pub struct TraceCondition {
    pub source: TraceConditionSource,
    pub op: String,
    pub value: f64,
}

#[derive(Debug, Clone)]
pub struct TraceRule {
    pub grade: f64,
    pub target: String,
    pub attrs: Vec<(String, TraceValue)>,
    pub when: Vec<TraceCondition>,
    pub scope: Option<String>,
}

#[derive(Debug, Clone)]
pub struct TraceEffect {
    pub char_id: i64,
    pub grade: f64,
    pub name: String,
    pub target: String,
    pub attrs: Vec<(String, TraceValue)>,
    pub skill_level: Vec<TraceSkillLevel>,
    pub layers: Option<TraceLayerDef>,
    pub mx: Option<f64>,
    pub requires_buff: Option<String>,
    pub stacks: Option<f64>,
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
    let name = object.get("name").and_then(Value::as_str).unwrap_or("").to_string();
    let target = object.get("target").and_then(Value::as_str).unwrap_or("self").to_string();
    let attrs = parse_value_entries(object.get("attrs"));
    let skill_level = object
        .get("skillLevel")
        .and_then(Value::as_array)
        .map(|items| {
            items
                .iter()
                .filter_map(|item| {
                    let entry = item.as_object()?;
                    Some(TraceSkillLevel {
                        skill_id: entry.get("skillId").and_then(Value::as_f64)? as i64,
                        add: entry.get("add").and_then(Value::as_f64)?,
                    })
                })
                .collect()
        })
        .unwrap_or_default();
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
        skill_level,
        layers,
        mx: object.get("mx").and_then(Value::as_f64),
        requires_buff: object.get("requiresBuff").and_then(Value::as_str).map(str::to_string),
        stacks: object.get("stacks").and_then(Value::as_f64),
        rules,
    })
}

fn parse_rule(value: &Value) -> Option<TraceRule> {
    let object = value.as_object()?;
    let when = object
        .get("when")
        .and_then(Value::as_array)
        .map(|items| items.iter().filter_map(parse_condition).collect())
        .unwrap_or_default();
    Some(TraceRule {
        grade: object.get("grade").and_then(Value::as_f64)?,
        target: object.get("target").and_then(Value::as_str)?.to_string(),
        attrs: parse_value_entries(object.get("attrs")),
        when,
        scope: object.get("scope").and_then(Value::as_str).map(str::to_string),
    })
}

fn parse_condition(value: &Value) -> Option<TraceCondition> {
    let object = value.as_object()?;
    let source = object.get("source")?.as_object()?;
    let kind = source.get("kind").and_then(Value::as_str)?;
    let source = match kind {
        "traceLevel" => TraceConditionSource::TraceLevel,
        "skillLevel" => TraceConditionSource::SkillLevel(source.get("slot").and_then(Value::as_f64)? as usize),
        _ => TraceConditionSource::Attr {
            key: source.get("key").and_then(Value::as_str).unwrap_or("").to_string(),
            side: source.get("side").and_then(Value::as_str).unwrap_or("source").to_string(),
        },
    };
    Some(TraceCondition {
        source,
        op: object.get("op").and_then(Value::as_str)?.to_string(),
        value: object.get("value").and_then(Value::as_f64)?,
    })
}

/// 一侧溯源上下文。
#[derive(Debug, Clone)]
struct TraceSideState {
    side: TranscendSide,
    char_id: Option<i64>,
    active: bool,
    trace_level: Option<f64>,
    off_roots: Option<Vec<i64>>,
    stacks: Vec<(i64, f64, Option<f64>)>,
    buff_names: HashSet<String>,
    base_skill_levels: [f64; 3],
}

fn normalize_char_id(value: Option<i64>) -> Option<i64> {
    let id = value?;
    if id <= 0 {
        return None;
    }
    Some(if id > 9999 { id / 100 } else { id })
}

/// 角色最大溯源级：`min(7, 角色溯源原文条数)`。
fn max_trace_level(tables: &BuildTables, char_id: Option<i64>) -> i64 {
    let Some(id) = char_id else { return 0 };
    let Some(record) = tables.chars.get(&id) else { return 0 };
    let count = record.value("溯源").and_then(Value::as_array).map(|items| items.len()).unwrap_or(0);
    (count as i64).min(TRACE_LEVEL_MAX)
}

fn root_limit(tables: &BuildTables, char_id: Option<i64>) -> i64 {
    let max = max_trace_level(tables, char_id);
    if max > 0 { max } else { TRACE_LEVEL_MAX }
}

/// 解析一侧的关闭根源：显式列表优先，否则按旧 `trace_level` 迁移。
fn resolve_off_roots(tables: &BuildTables, char_id: Option<i64>, off_roots: Option<&[i64]>, trace_level: Option<f64>) -> Vec<i64> {
    let limit = root_limit(tables, char_id);
    if let Some(off) = off_roots {
        let mut roots: Vec<i64> = off.iter().map(|root| *root).filter(|root| *root >= 1 && *root <= limit).collect();
        roots.sort_unstable();
        roots.dedup();
        return roots;
    }
    let known_max = max_trace_level(tables, char_id);
    let grade = if known_max > 0 {
        match trace_level.filter(|value| value.is_finite()) {
            Some(value) => value.round().clamp(0.0, known_max as f64) as i64,
            None => known_max,
        }
    } else {
        match trace_level.filter(|value| value.is_finite()) {
            Some(value) => value.round().clamp(0.0, TRACE_LEVEL_MAX as f64) as i64,
            None => TRACE_LEVEL_MAX,
        }
    };
    ((grade + 1)..=limit).collect()
}

/// 最高激活根源（0 表示全部关闭）。
fn highest_active_root(tables: &BuildTables, char_id: Option<i64>, off: &[i64]) -> i64 {
    let limit = root_limit(tables, char_id);
    let off: HashSet<i64> = off.iter().copied().collect();
    (1..=limit).filter(|root| !off.contains(root)).max().unwrap_or(0)
}

/// 某根源的层数 / 覆盖率（缺省 = `mx` 满层、覆盖率 1）。
fn stack_value(stacks: &[(i64, f64, Option<f64>)], root: i64, mx: Option<f64>) -> (f64, f64) {
    let max_level = match mx {
        Some(value) if value.is_finite() && value > 1.0 => value.round().max(1.0),
        _ => 1.0,
    };
    let entry = stacks.iter().rev().find(|(item_root, _, _)| *item_root == root);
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

/// 层数上下文：带 `layers` 的效果按溯级取值后取最大。
fn resolve_layers(tables: &BuildTables, char_id: i64, grade: i64, is_root_active: impl Fn(i64) -> bool) -> f64 {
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
            if *step_grade > grade as f64 || *step_grade <= applied {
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

/// 目标侧持有的 Q 追加伤害元素种数（菲娜 Q 四个元素键）。
fn count_q_damage_elements(tables: &BuildTables, buff_names: &HashSet<String>) -> f64 {
    if !buff_names.contains("菲娜Q") {
        return 0.0;
    }
    let Some(buff) = tables.buffs.get("菲娜Q") else { return 0.0 };
    let attr = buff.obj("attr");
    attr.keys().iter().filter(|key| key.ends_with("属性追伤")).count() as f64
}

/// 规则判定值：溯源等级 / 有效技能等级；`attr` 来源暂不支持。
fn condition_value(source: &TraceConditionSource, context: &TraceConditionContext) -> Option<f64> {
    match source {
        TraceConditionSource::TraceLevel => Some(context.trace_level),
        TraceConditionSource::SkillLevel(slot) => context.skill_level.get(*slot).copied(),
        TraceConditionSource::Attr { .. } => None,
    }
}

fn compare_trace_value(actual: f64, op: &str, expected: f64) -> bool {
    match op {
        ">=" => actual >= expected,
        ">" => actual > expected,
        "<=" => actual <= expected,
        "<" => actual < expected,
        "==" => actual == expected,
        "!=" => actual != expected,
        _ => false,
    }
}

/// 规则判定上下文：来源侧最高生效根源与有效技能等级。
struct TraceConditionContext {
    trace_level: f64,
    skill_level: [f64; 3],
}

fn evaluate_conditions(conditions: &[TraceCondition], context: &TraceConditionContext) -> bool {
    for condition in conditions {
        let Some(actual) = condition_value(&condition.source, context) else {
            return false;
        };
        if !compare_trace_value(actual, &condition.op, condition.value) {
            return false;
        }
    }
    true
}

/// 简单四则运算（占位符替换后的纯数字表达式）；不合法时返回 `None`。
fn eval_arithmetic(text: &str) -> Option<f64> {
    struct Parser<'a> {
        bytes: &'a [u8],
        index: usize,
    }
    impl<'a> Parser<'a> {
        fn new(text: &'a str) -> Self {
            Self { bytes: text.as_bytes(), index: 0 }
        }
        fn skip(&mut self) {
            while self.index < self.bytes.len() && (self.bytes[self.index] as char).is_whitespace() {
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
                && ((self.bytes[self.index] as char).is_ascii_digit() || self.bytes[self.index] == b'.')
            {
                self.index += 1;
            }
            if start == self.index {
                return None;
            }
            std::str::from_utf8(&self.bytes[start..self.index]).ok()?.parse().ok()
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
    if parser.index == parser.bytes.len() { Some(value) } else { None }
}

/// 规则 / 效果数值：数字原样；表达式替换占位符后如果是纯算术就求值，否则保留表达式原文。
fn resolve_trace_attr_value(value: &TraceValue, context: &TraceValueContext) -> TraceValue {
    match value {
        TraceValue::Number(number) => TraceValue::Number(*number),
        TraceValue::Expr(text) => {
            let mut substituted = String::with_capacity(text.len());
            let mut rest = text.as_str();
            while let Some(start) = rest.find('{') {
                substituted.push_str(&rest[..start]);
                let Some(end) = rest[start..].find('}') else {
                    substituted.push_str(&rest[start..]);
                    rest = "";
                    break;
                };
                let key = &rest[start + 1..start + end];
                let resolved = context.lookup(key);
                substituted.push_str(&format!("{}", if resolved.is_finite() { resolved } else { 0.0 }));
                rest = &rest[start + end + 1..];
            }
            substituted.push_str(rest);
            if substituted.chars().all(|ch| ch.is_ascii_digit() || ". +-*/()\t\r\n".contains(ch)) {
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

struct TraceValueContext {
    layers: f64,
    element_count: f64,
    extra_triggers: f64,
    trace_level: f64,
}

impl TraceValueContext {
    fn lookup(&self, key: &str) -> f64 {
        match key {
            "层数" => self.layers,
            "元素数" => self.element_count,
            "额外触发数" => self.extra_triggers,
            "溯级" => self.trace_level,
            _ => 0.0,
        }
    }
}

fn merge_trace_attr_value(existing: Option<&TraceValue>, incoming: TraceValue) -> TraceValue {
    match (existing, incoming) {
        (None, value) => value,
        (Some(TraceValue::Number(left)), TraceValue::Number(right)) => TraceValue::Number(left + right),
        (Some(left), right) => TraceValue::Expr(format!("({})+({})", value_text(left), value_text(&right))),
    }
}

fn value_text(value: &TraceValue) -> String {
    match value {
        TraceValue::Number(number) => format!("{number}"),
        TraceValue::Expr(text) => text.clone(),
    }
}

/// 技能 id → 技能等级槽位（0=E / 1=Q / 2+=被动，子技能沿用父槽位）。
fn resolve_skill_slot_index(tables: &BuildTables, char_id: i64, skill_id: i64) -> Option<usize> {
    fn visit(nodes: &[Record], skill_id: i64, parent: Option<usize>) -> Option<usize> {
        for (index, node) in nodes.iter().enumerate() {
            let slot = parent.unwrap_or(index);
            if node.id("id") == Some(skill_id) && node.str_ref("类型") != Some("协战") {
                return Some(slot.min(2));
            }
            let nested = node.objs_ref("子技能");
            if let Some(found) = visit(nested, skill_id, Some(slot)) {
                return Some(found);
            }
        }
        None
    }
    let record = tables.chars.get(&char_id)?;
    visit(record.objs_ref("技能"), skill_id, None)
}

/// 来源侧自身溯源技能等级增量（尊重 `requiresBuff`，每槽钳 30）。
fn accumulate_trace_skill_levels(tables: &BuildTables, source: &TraceSideState, grade: i64, off: &HashSet<i64>) -> [f64; 3] {
    let mut bonus = [0.0_f64; 3];
    let Some(char_id) = source.char_id else { return bonus };
    for effect in tables.trace_effects.get(&char_id).into_iter().flatten() {
        let effect_grade = effect.grade as i64;
        if effect_grade > grade || off.contains(&effect_grade) {
            continue;
        }
        if effect.target != "self" && effect.target != "all-teammates" {
            continue;
        }
        if let Some(required) = &effect.requires_buff {
            if !source.buff_names.contains(required) {
                continue;
            }
        }
        for entry in &effect.skill_level {
            let Some(index) = resolve_skill_slot_index(tables, char_id, entry.skill_id) else {
                continue;
            };
            if index > 2 {
                continue;
            }
            bonus[index] = TRACE_SKILL_LEVEL_MAX.min(bonus[index] + entry.add);
        }
    }
    bonus
}

/// 规则判定的来源侧自身增量（不检查 `requiresBuff`，与 TS 同口径）。
fn own_trace_skill_bonus(tables: &BuildTables, source: &TraceSideState, grade: i64, off: &HashSet<i64>) -> [f64; 3] {
    let mut bonus = [0.0_f64; 3];
    let Some(char_id) = source.char_id else { return bonus };
    for effect in tables.trace_effects.get(&char_id).into_iter().flatten() {
        let effect_grade = effect.grade as i64;
        if effect_grade > grade || off.contains(&effect_grade) {
            continue;
        }
        if effect.target != "self" && effect.target != "all-teammates" {
            continue;
        }
        for entry in &effect.skill_level {
            let Some(index) = resolve_skill_slot_index(tables, char_id, entry.skill_id) else {
                continue;
            };
            if index > 2 {
                continue;
            }
            bonus[index] = TRACE_SKILL_LEVEL_MAX.min(bonus[index] + entry.add);
        }
    }
    bonus
}

fn side_settings(settings: &CharSettings, side: TranscendSide, main_char_id: Option<i64>) -> TraceSideState {
    let (char_id, trace_level, off_roots, stacks, buffs, base_skill_levels) = match side {
        TranscendSide::Main => (
            normalize_char_id(main_char_id),
            settings.trace_level,
            settings.trace_off_roots.clone(),
            settings.trace_stacks.clone(),
            settings.buffs.iter().map(|entry| entry.0.clone()).collect::<HashSet<_>>(),
            settings.char_skill_level,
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
                normalize_char_id(team_id),
                assist.trace_level,
                assist.trace_off_roots.clone(),
                assist.trace_stacks.clone(),
                assist.buffs.iter().map(|entry| entry.0.clone()).collect::<HashSet<_>>(),
                assist.char_skill_level,
            )
        }
    };
    TraceSideState {
        side,
        char_id,
        active: char_id.is_some(),
        trace_level,
        off_roots,
        stacks: stacks
            .iter()
            .map(|entry| (entry[0] as i64, entry[1], entry.get(2).copied()))
            .collect(),
        buff_names: buffs,
        base_skill_levels,
    }
}

/// 收集某构筑位应注入的溯源效果（buff + 手动 BUFF 字段覆盖）。
///
/// 停用（目标函数「启用」）不参与收发判定（§158）。
pub fn collect_trace_effects(
    tables: &BuildTables,
    settings: &CharSettings,
    side: TranscendSide,
    main_char_id: Option<i64>,
) -> TraceCollect {
    let mut result = TraceCollect::default();
    let sides = [
        side_settings(settings, TranscendSide::Main, main_char_id),
        side_settings(settings, TranscendSide::Assist1, main_char_id),
        side_settings(settings, TranscendSide::Assist2, main_char_id),
    ];
    let target = sides.iter().find(|state| state.side == side).cloned();
    let target_names = target.as_ref().map(|state| state.buff_names.clone()).unwrap_or_default();
    let mut merged: HashMap<String, (TranscendSide, i64, i64, Vec<(String, TraceValue)>)> = HashMap::new();
    let mut overrides: HashMap<String, Vec<(String, TraceValue)>> = HashMap::new();
    let mut order: Vec<String> = Vec::new();

    for source in &sides {
        let Some(char_id) = source.char_id.filter(|_| source.active) else {
            continue;
        };
        let off_list = resolve_off_roots(tables, source.char_id, source.off_roots.as_deref(), source.trace_level);
        let off: HashSet<i64> = off_list.iter().copied().collect();
        let grade = highest_active_root(tables, source.char_id, &off_list);
        if grade == 0 {
            continue;
        }
        let own = source.side == side;
        let effects = tables.trace_effects.get(&char_id).cloned().unwrap_or_default();
        let layers = resolve_layers(tables, char_id, grade, |root| !off.contains(&root));
        let element_count = count_q_damage_elements(tables, &target_names);
        let condition_context = TraceConditionContext {
            trace_level: grade as f64,
            skill_level: super::transcend::add_skill_levels(
                source.base_skill_levels,
                own_trace_skill_bonus(tables, source, grade, &off),
            ),
        };
        let mut apply_rule = |rule: &TraceRule| {
            if rule.grade as i64 > grade || off.contains(&(rule.grade as i64)) {
                return;
            }
            let scope = rule.scope.as_deref().unwrap_or("all-teammates");
            let reaches_self = scope == "self" || scope == "all-teammates";
            let reaches_others = scope == "all-teammates" || scope == "other-teammates";
            if if own { !reaches_self } else { !reaches_others } {
                return;
            }
            if !target_names.contains(&rule.target) {
                return;
            }
            if !evaluate_conditions(&rule.when, &condition_context) {
                return;
            }
            let context = TraceValueContext {
                layers,
                element_count,
                extra_triggers: 5.0,
                trace_level: grade as f64,
            };
            let entry = overrides.entry(rule.target.clone()).or_default();
            for (property, value) in &rule.attrs {
                let resolved = resolve_trace_attr_value(value, &context);
                match entry.iter_mut().find(|(key, _)| key == property) {
                    Some(slot) => slot.1 = resolved,
                    None => entry.push((property.clone(), resolved)),
                }
            }
        };
        for effect in &effects {
            if effect.grade as i64 > grade || off.contains(&(effect.grade as i64)) {
                continue;
            }
            for rule in &effect.rules {
                apply_rule(rule);
            }
        }
        for effect in &effects {
            let effect_grade = effect.grade as i64;
            if effect_grade > grade || off.contains(&effect_grade) {
                continue;
            }
            let reaches_self = effect.target == "self" || effect.target == "all-teammates";
            let reaches_others = effect.target == "all-teammates" || effect.target == "other-teammates";
            if if own { !reaches_self } else { !reaches_others } {
                continue;
            }
            if let Some(required) = &effect.requires_buff {
                if !target_names.contains(required) {
                    continue;
                }
            }
            if effect.attrs.is_empty() {
                continue;
            }
            let context = TraceValueContext {
                layers,
                element_count,
                extra_triggers: effect.stacks.unwrap_or(5.0),
                trace_level: grade as f64,
            };
            let (stack_level, stack_coverage) = stack_value(&source.stacks, effect_grade, effect.mx);
            let scale = stack_level * stack_coverage;
            let key = format!("{}:{}:{}", side_key(source.side), char_id, effect_grade);
            if !merged.contains_key(&key) {
                order.push(key.clone());
                merged.insert(key.clone(), (source.side, char_id, effect_grade, Vec::new()));
            }
            let bucket = merged.get_mut(&key).expect("bucket");
            for (property, value) in &effect.attrs {
                let resolved = resolve_trace_attr_value(value, &context);
                let scaled = match (resolved, scale) {
                    (TraceValue::Number(number), scale) if scale != 1.0 => TraceValue::Number(number * scale),
                    (value, _) => value,
                };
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
        result.buffs.push(create_trace_buff(tables, char_id, grade, attrs));
    }
    if let Some(target) = &target {
        if target.active {
            if let Some(char_id) = target.char_id {
                let off_list = resolve_off_roots(tables, target.char_id, target.off_roots.as_deref(), target.trace_level);
                let off: HashSet<i64> = off_list.iter().copied().collect();
                let grade = highest_active_root(tables, target.char_id, &off_list);
                if grade > 0 {
                    let skill_attrs = accumulate_trace_skill_levels(tables, target, grade, &off);
                    if skill_attrs.iter().any(|value| *value != 0.0) {
                        result.buffs.push(create_trace_skill_buff(char_id, skill_attrs));
                    }
                }
            }
        }
    }
    for (target_name, attrs) in overrides {
        result.overrides.push(TraceOverride { target: target_name, attrs });
    }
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

/// 侧级合成技能等级 BUFF（`E/Q/P技能等级` 三键）。
fn create_trace_skill_buff(char_id: i64, attrs: [f64; 3]) -> LeveledBuff {
    let keys = ["E技能等级", "Q技能等级", "P技能等级"];
    let mut attr = Map::new();
    for (index, key) in keys.iter().enumerate() {
        if attrs[index] != 0.0 {
            attr.insert((*key).to_string(), serde_json::json!(attrs[index]));
        }
    }
    let mut data = Map::new();
    data.insert("id".to_string(), serde_json::json!(char_id));
    data.insert("名称".to_string(), serde_json::json!("溯源技能等级"));
    data.insert("描述".to_string(), serde_json::json!(""));
    data.insert("attr".to_string(), Value::Object(attr));
    LeveledBuff::new(Record::from_map(data), Some(1.0))
}

/// 把规则覆盖应用到手动 BUFF 的原始记录（同名属性覆盖，其它字段保留）。
pub fn apply_overrides(record: &Record, overrides: &[TraceOverride]) -> Record {
    let Some(entry) = overrides.iter().find(|item| item.target == record.text("名称")) else {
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
                TraceValue::Expr(text) => serde_json::json!(text),
            },
        );
    }
    map.insert("attr".to_string(), Value::Object(attr));
    Record::from_map(map)
}

/// 某侧溯源技能等级增量（供 `等级来源` 预解析复用）。
pub fn resolve_trace_skill_level_bonus(
    tables: &BuildTables,
    settings: &CharSettings,
    side: TranscendSide,
    main_char_id: Option<i64>,
) -> [f64; 3] {
    let state = side_settings(settings, side, main_char_id);
    let Some(_char_id) = state.char_id else { return [0.0; 3] };
    let off_list = resolve_off_roots(tables, state.char_id, state.off_roots.as_deref(), state.trace_level);
    let off: HashSet<i64> = off_list.iter().copied().collect();
    let grade = highest_active_root(tables, state.char_id, &off_list);
    if grade == 0 {
        return [0.0; 3];
    }
    accumulate_trace_skill_levels(tables, &state, grade, &off)
}
