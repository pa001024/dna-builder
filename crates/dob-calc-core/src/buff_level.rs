//! `等级来源` BUFF 的有效等级解析（对应 TS `CharBuildHelper.resolveBuffSkillLevel`）。
//!
//! 有效技能等级 = 基础等级 + 该侧升华载荷三键 + 该侧溯源增量 + 该侧手动 / 自定义 BUFF 静态三键，
//! 加总后一次性四舍五入并钳制 1-30。表达式引用其他构筑位技能时取来源侧等级（主控优先）。

use std::collections::HashMap;

use crate::config::{CharSettings, TranscendSide};
use crate::models::{normalize_team_char_id, to_expr_identifier};
use crate::record::Record;
use crate::tables::BuildTables;

pub(crate) const SKILL_LEVEL_KEYS: [&str; 3] = ["E技能等级", "Q技能等级", "P技能等级"];

/// 等级来源 → 三键下标。
fn level_source_index(source: &str) -> Option<usize> {
    match source {
        "E" => Some(0),
        "Q" => Some(1),
        "P" => Some(2),
        _ => None,
    }
}

/// 某构筑位的设置投影（角色 id / 基础等级 / 手动 BUFF）。
struct SideProjection<'a> {
    char_id: Option<i64>,
    base: [f64; 3],
    buffs: &'a [(String, f64, Option<f64>)],
    custom: &'a [(String, f64)],
}

fn projection<'a>(
    settings: &'a CharSettings,
    side: TranscendSide,
    main_char_id: Option<i64>,
) -> SideProjection<'a> {
    match side {
        TranscendSide::Main => SideProjection {
            char_id: normalize_team_char_id(main_char_id),
            base: settings.char_skill_level,
            buffs: &settings.buffs,
            custom: &settings.custom_buff,
        },
        TranscendSide::Assist1 | TranscendSide::Assist2 => {
            let (team, assist) = match side {
                TranscendSide::Assist1 => (settings.team1, settings.assist1.as_ref()),
                _ => (settings.team2, settings.assist2.as_ref()),
            };
            match assist {
                Some(assist) => SideProjection {
                    char_id: normalize_team_char_id(team),
                    base: assist.char_skill_level,
                    buffs: &assist.buffs,
                    custom: &assist.custom_buff,
                },
                None => SideProjection {
                    char_id: normalize_team_char_id(team),
                    base: [10.0; 3],
                    buffs: &[],
                    custom: &[],
                },
            }
        }
    }
}

/// 手动 / 自定义 BUFF 的静态数据；条件 BUFF（`技能` / `tag`）与缺失条目返回 None。
fn manual_buff_record(
    tables: &BuildTables,
    name: &str,
    custom: &[(String, f64)],
) -> Option<Record> {
    if name == "自定义BUFF" {
        let data = crate::models::custom_buff_record(custom);
        return data.str_ref("技能").is_none().then_some(data);
    }
    let record = tables.buffs.get(name)?;
    if record.str_ref("技能").is_some()
        || record
            .value("tag")
            .and_then(serde_json::Value::as_array)
            .is_some_and(|items| !items.is_empty())
    {
        return None;
    }
    Some(record.clone())
}

/// 手动 / 自定义 BUFF 的静态三键加成（条件 BUFF 与字符串表达式不计，与引擎同口径）。
fn settings_buff_skill_attrs(
    tables: &BuildTables,
    buffs: &[(String, f64, Option<f64>)],
    custom: &[(String, f64)],
) -> [f64; 3] {
    let mut attrs = [0.0_f64; 3];
    for (name, stored_level, stored_coverage) in buffs {
        let Some(data) = manual_buff_record(tables, name, custom) else {
            continue;
        };
        let attr = data.obj("attr");
        if attr.is_empty() {
            continue;
        }
        let coverage = stored_coverage.unwrap_or(1.0);
        let level = if stored_level.is_finite() {
            *stored_level
        } else {
            1.0
        };
        let a = data.num("a").unwrap_or(0.0);
        let a = if a == 0.0 { 1.0 } else { a };
        let b = data.num("b").unwrap_or(0.0);
        let b = if b == 0.0 { 1.0 } else { b };
        let lx = data.num("lx").unwrap_or(1.0);
        let mx = data.num("mx").unwrap_or(0.0);
        let mx = if mx == 0.0 { 1.0 } else { mx };
        let x = mx.min(lx.max(level));
        for (index, key) in SKILL_LEVEL_KEYS.iter().enumerate() {
            match attr.value(key) {
                Some(serde_json::Value::Number(number)) => {
                    if let Some(raw) = number.as_f64() {
                        attrs[index] += (raw / a) * (1.0 + (x - lx) / b) * coverage;
                    }
                }
                Some(serde_json::Value::Array(items)) => {
                    let index_value = x.min(items.len() as f64) - lx;
                    if index_value.fract() == 0.0 && index_value >= 0.0 {
                        if let Some(Some(raw)) = items
                            .get(index_value as usize)
                            .map(serde_json::Value::as_f64)
                        {
                            attrs[index] += raw * coverage;
                        }
                    }
                }
                _ => {}
            }
        }
    }
    attrs
}

/// 该手动条目是否计入 `settings_buff_skill_attrs`（移除它会改写其他 `等级来源` BUFF 的有效等级）。
pub(crate) fn entry_contributes_skill_levels(
    tables: &BuildTables,
    name: &str,
    custom: &[(String, f64)],
) -> bool {
    let Some(data) = manual_buff_record(tables, name, custom) else {
        return false;
    };
    let attr = data.obj("attr");
    if attr.is_empty() {
        return false;
    }
    SKILL_LEVEL_KEYS.iter().any(|key| {
        matches!(
            attr.value(key),
            Some(serde_json::Value::Number(_) | serde_json::Value::Array(_))
        )
    })
}

/// 某构筑位的有效技能等级（三键）。
fn side_effective_levels(
    tables: &BuildTables,
    settings: &CharSettings,
    side: TranscendSide,
    main_char_id: Option<i64>,
) -> [f64; 3] {
    let projection = projection(settings, side, main_char_id);
    let mut transcend_bonus = [0.0_f64; 3];
    if let Some(payload) = settings.transcend_effects.as_ref() {
        if let Some(effects) = payload.for_side(side) {
            for buff in &effects.buffs {
                let attr = buff.data.obj("attr");
                for (index, key) in SKILL_LEVEL_KEYS.iter().enumerate() {
                    if let Some(value) = attr.num(key) {
                        transcend_bonus[index] += value;
                    }
                }
            }
        }
    }
    // 旧载荷（未声明 excludesTrace）的三键已含溯源增量：不再叠加，避免双计；
    // 新载荷只含升华三键，溯源增量仍需从 settings 计算。
    let payload_includes_trace = settings
        .transcend_effects
        .as_ref()
        .is_some_and(|payload| !payload.excludes_trace);
    let trace_bonus = if payload_includes_trace {
        [0.0_f64; 3]
    } else {
        crate::trace_effects::resolve_trace_skill_level_bonus(tables, settings, side, main_char_id)
    };
    let manual_bonus = settings_buff_skill_attrs(tables, projection.buffs, projection.custom);
    let mut levels = projection.base;
    for (index, level) in levels.iter_mut().enumerate() {
        *level = (*level + transcend_bonus[index] + trace_bonus[index] + manual_bonus[index])
            .round()
            .clamp(1.0, 30.0);
    }
    levels
}

/// 技能标识符在角色技能表的下标（名称 / safeName / exprName 三种写法）。
fn match_character_skill_index(
    tables: &BuildTables,
    char_id: i64,
    namespace: &str,
) -> Option<usize> {
    let record = tables.chars.get(&char_id)?;
    record.objs_ref("技能").iter().position(|skill| {
        let name = skill.text("名称");
        name == namespace
            || name.replace('/', "_") == namespace
            || to_expr_identifier(&name) == namespace
    })
}

fn namespace_char_allowed(ch: char) -> bool {
    ch.is_alphanumeric() || ch == '·' || ch == '_' || ch == '[' || ch == ']'
}

/// 收集 BUFF 表达式中的技能命名空间引用 `技能标识符::`。
fn collect_namespaces(attr: &Record) -> Vec<String> {
    let mut namespaces = Vec::new();
    for value in attr.as_map().values() {
        let Some(text) = value.as_str() else {
            continue;
        };
        let chars: Vec<char> = text.chars().collect();
        let mut token = String::new();
        let mut index = 0;
        while index < chars.len() {
            let ch = chars[index];
            if namespace_char_allowed(ch) {
                token.push(ch);
                index += 1;
            } else if ch == ':' && chars.get(index + 1) == Some(&':') {
                if !token.is_empty() {
                    namespaces.push(std::mem::take(&mut token));
                }
                index += 2;
            } else {
                token.clear();
                index += 1;
            }
        }
    }
    namespaces
}

/// 表达式引用的技能属于哪个构筑位：主控优先，其次已配置协战；未命中回退持有侧。
fn resolve_source_side(
    tables: &BuildTables,
    settings: &CharSettings,
    owner_side: TranscendSide,
    owner_char_id: Option<i64>,
    data: &Record,
) -> TranscendSide {
    if owner_side != TranscendSide::Main {
        return owner_side;
    }
    let namespaces = collect_namespaces(&data.obj("attr"));
    if namespaces.is_empty() {
        return owner_side;
    }
    let candidates = [
        (TranscendSide::Main, owner_char_id),
        (TranscendSide::Assist1, settings.team1),
        (TranscendSide::Assist2, settings.team2),
    ];
    for (side, raw_id) in candidates {
        let Some(char_id) = normalize_team_char_id(raw_id) else {
            continue;
        };
        if namespaces
            .iter()
            .any(|namespace| match_character_skill_index(tables, char_id, namespace).is_some())
        {
            return side;
        }
    }
    owner_side
}

/// 解析某侧手动 BUFF 列表的有效等级（与 settings 顺序一致；非 `等级来源` 保留存档等级）。
pub fn resolve_side_buff_levels(
    tables: &BuildTables,
    settings: &CharSettings,
    side: TranscendSide,
    main_char_id: Option<i64>,
) -> Vec<f64> {
    let projection = projection(settings, side, main_char_id);
    // 无任何 `等级来源` 条目时等级全部保留存档值：跳过有效技能等级的整趟解析
    // （手动 / 升华 / 溯源扫描在当前装配里结果必然被丢弃）。
    let needs_levels = projection.buffs.iter().any(|(name, _, _)| {
        tables
            .buffs
            .get(name)
            .and_then(|data| data.str_ref("等级来源"))
            .is_some()
    });
    if !needs_levels {
        return projection
            .buffs
            .iter()
            .map(|(_, stored_level, _)| *stored_level)
            .collect();
    }
    // 各侧有效技能等级按需懒算并缓存：首个 `等级来源` 条目触发，后续条目复用。
    let mut cache: HashMap<u8, [f64; 3]> = HashMap::new();
    let levels_of = |cache: &mut HashMap<u8, [f64; 3]>, target: TranscendSide| -> [f64; 3] {
        *cache
            .entry(target as u8)
            .or_insert_with(|| side_effective_levels(tables, settings, target, main_char_id))
    };
    let mut levels = Vec::with_capacity(projection.buffs.len());
    for (name, stored_level, _) in projection.buffs {
        let Some(data) = tables.buffs.get(name) else {
            levels.push(*stored_level);
            continue;
        };
        let Some(index) = data.str_ref("等级来源").and_then(level_source_index) else {
            levels.push(*stored_level);
            continue;
        };
        let source = resolve_source_side(tables, settings, side, projection.char_id, data);
        let source_levels = levels_of(&mut cache, source);
        levels.push(source_levels[index]);
    }
    levels
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn namespace_scan_matches_expression_identifiers() {
        let attr = Record::from_value(&serde_json::json!({
            "火属性追伤": "下午茶开始了::追加伤害倍率",
            "技能威力": "1+1",
        }));
        assert_eq!(collect_namespaces(&attr), vec!["下午茶开始了"]);
    }

    #[test]
    fn level_source_mapping() {
        assert_eq!(level_source_index("E"), Some(0));
        assert_eq!(level_source_index("Q"), Some(1));
        assert_eq!(level_source_index("P"), Some(2));
        assert_eq!(level_source_index("X"), None);
    }
}
