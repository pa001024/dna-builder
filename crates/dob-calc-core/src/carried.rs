//! 装备来源 BUFF：由三侧武器 / 魔之楔按 `条件` 自动派生（TS `carriedBuffs.ts` 的 Rust 实现）。
//!
//! 目标函数「启用」开关（`assistN.enabled` / `mainTargetEnabled`）只决定该侧是否计入合计，
//! 不参与来源与受益判定：停用的协战照样提供装备 BUFF（§158）。

use std::collections::HashSet;

use serde_json::Value;

use crate::config::{AssistSettings, CharSettings, ModSlot, TranscendSide};
use crate::models::{LeveledBuff, normalize_team_char_id};
use crate::record::Record;
use crate::tables::BuildTables;

/// 单个构筑位的装备来源上下文。
#[derive(Debug, Clone)]
pub struct CarriedSide {
    pub side: TranscendSide,
    pub char_id: Option<i64>,
    pub char_element: Option<String>,
    /// 该侧角色是否已配置（只看角色是否存在；启用开关不参与）。
    pub active: bool,
    /// `(武器 id, 精炼)`：同一 id 取最高精炼。
    pub weapons: Vec<(i64, f64)>,
    /// 当前激活变体的全部 MOD id（含中枢）。
    pub mods: Vec<i64>,
    /// 已精通的武器类别（含额外精通）。
    pub mastery: Vec<String>,
}

/// 由 `[id, 精炼]` 读取武器（同一 id 取最高精炼）。
fn read_side_weapons(entries: &[(Option<i64>, f64)]) -> Vec<(i64, f64)> {
    let mut weapons: Vec<(i64, f64)> = Vec::new();
    for (raw, raw_refine) in entries {
        let Some(id) = raw.filter(|id| *id > 0) else {
            continue;
        };
        let refine = if raw_refine.is_finite() {
            raw_refine.round()
        } else {
            5.0
        };
        match weapons.iter_mut().find(|(weapon, _)| *weapon == id) {
            Some(slot) if refine > slot.1 => slot.1 = refine,
            Some(_) => {}
            None => weapons.push((id, refine)),
        }
    }
    weapons
}

/// 读取一个变体的全部 MOD id（四槽 + 中枢，正数去重保序）。
fn collect_mods(slots: [&Vec<ModSlot>; 4], aura: i64) -> Vec<i64> {
    let mut mods: Vec<i64> = Vec::new();
    for list in slots {
        for slot in list {
            let Some((id, _)) = slot else { continue };
            let id = *id;
            if id > 0 && !mods.contains(&id) {
                mods.push(id);
            }
        }
    }
    if aura > 0 && !mods.contains(&aura) {
        mods.push(aura);
    }
    mods
}

/// 由角色 id 查元素（`charMap.get(charId)?.属性`）。
fn element_of(tables: &BuildTables, char_id: Option<i64>) -> Option<String> {
    let id = char_id?;
    let element = tables.chars.get(&id)?.text("属性");
    if element.is_empty() {
        None
    } else {
        Some(element)
    }
}

/// 该侧精通的武器类别（自带 + 额外精通）。
fn mastery_of(tables: &BuildTables, char_id: Option<i64>, extra_mastery: &str) -> Vec<String> {
    let mut categories = char_id
        .and_then(|id| tables.chars.get(&id))
        .map(|record| record.texts("精通"))
        .unwrap_or_default();
    if !extra_mastery.is_empty() {
        categories.push(extra_mastery.to_string());
    }
    categories
}

/// 构造主控的装备来源上下文。
fn build_main_side(
    tables: &BuildTables,
    settings: &CharSettings,
    main_char_id: Option<i64>,
) -> CarriedSide {
    let char_id = normalize_team_char_id(main_char_id);
    CarriedSide {
        side: TranscendSide::Main,
        char_id,
        char_element: element_of(tables, char_id),
        active: char_id.is_some(),
        weapons: read_side_weapons(&[
            (Some(settings.melee_weapon), settings.melee_weapon_refine),
            (Some(settings.ranged_weapon), settings.ranged_weapon_refine),
        ]),
        mods: collect_mods(
            [
                settings.char_slots(),
                settings.melee_slots(),
                settings.ranged_slots(),
                settings.skill_slots(),
            ],
            settings.variant_aura(),
        ),
        mastery: mastery_of(tables, char_id, &settings.extra_mastery),
    }
}

/// 构造协战的装备来源上下文。
fn build_assist_side(
    tables: &BuildTables,
    settings: &CharSettings,
    side: TranscendSide,
) -> CarriedSide {
    let (team_id, weapon_id, assist) = match side {
        TranscendSide::Assist1 => (
            settings.team1,
            settings.team1_weapon,
            settings.assist1.as_ref(),
        ),
        TranscendSide::Assist2 => (
            settings.team2,
            settings.team2_weapon,
            settings.assist2.as_ref(),
        ),
        TranscendSide::Main => unreachable!("main 不走协战构造"),
    };
    let char_id = normalize_team_char_id(team_id);
    let empty = AssistSettings::default();
    let assist = assist.unwrap_or(&empty);
    CarriedSide {
        side,
        char_id,
        char_element: element_of(tables, char_id),
        active: char_id.is_some(),
        weapons: read_side_weapons(&[(weapon_id, assist.weapon_refine)]),
        mods: collect_mods(
            [
                assist.active_slots(0),
                assist.active_slots(1),
                assist.active_slots(2),
                assist.active_slots(3),
            ],
            assist.variant_aura(),
        ),
        mastery: mastery_of(tables, char_id, &assist.extra_mastery),
    }
}

/// 构造三侧装备来源上下文（顺序恒为 main → assist1 → assist2）。
pub fn build_carried_sides(
    tables: &BuildTables,
    settings: &CharSettings,
    main_char_id: Option<i64>,
) -> Vec<CarriedSide> {
    vec![
        build_main_side(tables, settings, main_char_id),
        build_assist_side(tables, settings, TranscendSide::Assist1),
        build_assist_side(tables, settings, TranscendSide::Assist2),
    ]
}

/// 属性范围是否覆盖目标角色（`all` / 缺省 / 元素未知时放行）。
fn is_element_allowed(scope: Option<&str>, element: Option<&str>) -> bool {
    match scope {
        None | Some("all") => true,
        Some(scope) => element.is_none_or(|element| element == scope),
    }
}

/// 装备是否由来源侧提供；命中时返回 `(装备 id, 来源类型)`。
fn find_provided_source(
    tables: &BuildTables,
    condition: &Record,
    source: &CarriedSide,
) -> Option<(i64, &'static str)> {
    if !is_element_allowed(
        condition.str_ref("来源属性"),
        source.char_element.as_deref(),
    ) {
        return None;
    }
    if let Some(raw_weapon) = condition.num("武器") {
        let weapon_id = raw_weapon.round() as i64;
        let (_, refine) = *source.weapons.iter().find(|(id, _)| *id == weapon_id)?;
        let category = tables
            .weapons
            .get(&weapon_id)
            .and_then(|weapon| weapon.data.texts("类型").get(1).cloned())
            .unwrap_or_default();
        if !category.is_empty()
            && !source.mastery.iter().any(|item| item == "全部类型")
            && !source.mastery.iter().any(|item| item == &category)
        {
            return None;
        }
        return match condition.num("精炼") {
            Some(required) if refine < required => None,
            _ => Some((weapon_id, "weapon")),
        };
    }
    let mod_ids = condition.nums("魔之楔");
    if mod_ids.is_empty() {
        return None;
    }
    mod_ids
        .into_iter()
        .map(|raw| raw.round() as i64)
        .find(|id| source.mods.contains(id))
        .map(|id| (id, "mod"))
}

/// 持有者占位命名空间：只在装备来源派生期替换成持有者角色名，未绑定求值为 0。
pub const OWNER_NAMESPACE: &str = "持有者";

/// 持有者命名空间：`attr` 表达式里的 `持有者::` 替换成装备持有者的角色名
/// （持有者 = 装备该 MOD / 武器的角色；缺角色时返回 `None`，与 TS `bindOwnerNamespace` 同口径）。
fn bind_owner_namespace(
    tables: &BuildTables,
    buff: &Record,
    char_id: Option<i64>,
) -> Option<Record> {
    let token = format!("{OWNER_NAMESPACE}::");
    let owner = tables.chars.get(&char_id?)?.text("名称");
    if owner.is_empty() {
        return None;
    }
    let attr = buff.obj("attr");
    if attr.is_empty() {
        return None;
    }
    let replacement = format!("{owner}::");
    let mut next = attr.into_map();
    let mut hit = false;
    for value in next.values_mut() {
        if let Value::String(expression) = value {
            if expression.contains(&token) {
                *expression = expression.replace(&token, &replacement);
                hit = true;
            }
        }
    }
    if !hit {
        return None;
    }
    let mut result = buff.clone();
    result.insert("attr", Value::Object(next));
    Some(result)
}

/// 收集某构筑位应获得的装备来源 BUFF（按来源侧顺序 main → assist1 → assist2）。
///
/// `target` 为受益构筑位：`条件.队友 = other` 不作用于来源侧自身，`self` 不跨侧。
pub fn collect_carried_buffs(
    tables: &BuildTables,
    sides: &[CarriedSide],
    target: TranscendSide,
    target_element: Option<&str>,
) -> Vec<LeveledBuff> {
    let mut ordered: Vec<&CarriedSide> = sides.iter().collect();
    ordered.sort_by_key(|side| match side.side {
        TranscendSide::Main => 0,
        TranscendSide::Assist1 => 1,
        TranscendSide::Assist2 => 2,
    });
    let mut result = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    let mut single_seen: HashSet<String> = HashSet::new();
    for source in ordered {
        if !source.active {
            continue;
        }
        let is_local = source.side == target;
        for buff in &tables.carried_buffs {
            let condition = buff.obj("条件");
            let scope = condition.str_ref("队友").unwrap_or("self");
            if is_local {
                if scope == "other" {
                    continue;
                }
            } else if scope == "self" {
                continue;
            }
            if !is_element_allowed(condition.str_ref("属性"), target_element) {
                continue;
            }
            let Some((source_id, kind)) = find_provided_source(tables, &condition, source) else {
                continue;
            };
            let name = buff.text("名称");
            let key = format!(
                "carry:{}:{}:{}:{}",
                side_key(source.side),
                kind,
                source_id,
                name
            );
            if !seen.insert(key.clone()) {
                continue;
            }
            if condition.str_ref("叠加") == Some("single") && !single_seen.insert(name.clone()) {
                continue;
            }
            let level = buff
                .num("mx")
                .filter(|value| value.is_finite())
                .map(|value| value.round().max(1.0))
                .unwrap_or(1.0);
            let mut raw =
                bind_owner_namespace(tables, buff, source.char_id).unwrap_or_else(|| buff.clone());
            // 结构化来源写进原始记录（与 TS `createCarriedBuffs` 同口径）：
            // 收益按「名称 + 来源身份」精确移除时依赖数据自带的 `source`。
            raw.insert(
                "source",
                serde_json::json!({
                    "kind": kind,
                    "id": source_id,
                    "ownerSide": side_key(source.side),
                    "stackKey": key,
                }),
            );
            result.push(LeveledBuff::new(raw, Some(level)));
        }
    }
    result
}

/// 来源侧稳定 key（与 TS 派生 key 无关，仅用于去重）。
fn side_key(side: TranscendSide) -> &'static str {
    match side {
        TranscendSide::Main => "main",
        TranscendSide::Assist1 => "assist1",
        TranscendSide::Assist2 => "assist2",
    }
}

/// 目标函数「启用」不参与来源：本函数只按角色配置判定，供上下文装配调用。
pub fn carried_buffs_for_side(
    tables: &BuildTables,
    settings: &CharSettings,
    main_char_id: Option<i64>,
    side: TranscendSide,
) -> Vec<LeveledBuff> {
    crate::prof!("carried::carried_buffs_for_side");
    let sides = build_carried_sides(tables, settings, main_char_id);
    let target_element = sides
        .iter()
        .find(|item| item.side == side)
        .and_then(|item| item.char_element.clone());
    collect_carried_buffs(tables, &sides, side, target_element.as_deref())
}
