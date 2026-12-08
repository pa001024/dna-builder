//! 升华装备自动生成（`dobcc_autogear`）。
//! 搜索全程在 Rust 内完成：候选装配（计算字段：强度 50、
//! 满 roll、太古、精锻 10、终锻目标、逐孔宝石）、团队合计收益评估（目标函数卡启用侧求和）、
//! 分阶段贪心 + 全槽回溯。
//! 输出只含**选择**（暗金 id / 随机词条 id 列表 / 淬炼 / 终锻 / 宝石），由 TS 用
//! `buildGearItem` 物化成最终物品：展示字段、craft 索引与快照与做装 UI 完全一致，
//! 同时避免在 wasm 边界逐候选序列化整份 settings。

use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use serde_json::{Map, Value, json};

use crate::attrmap::AttrMap;
use crate::config::CharSettings;
use crate::context::{AssistSide, BuildContext, assemble_assist_side};
use crate::log_stream::LogSink;
use crate::models::{LeveledBuff, is_multiplicative_attr, js_round};
use crate::record::Record;
use crate::tables::BuildTables;
use crate::timeline::{EnemyState, finish_calculate_peer_try};
use crate::transcend_resolve::{
    PayloadDeriver, TranscendData, affix_total, finite, has_func, slot_type_of,
};

/// 装备强度（满档）：基础词条档位与随机词条 roll 范围都按它取。
const STRENGTH: f64 = 50.0;
/// 单件随机词条上限（与品质 5 / 10 的 `minAffixCount` 一致）。
const RANDOM_AFFIX_LIMIT: usize = 4;
/// 精锻上限（`getMasterworkMax`）。
const MASTERWORK_MAX: f64 = 10.0;
/// 收益比较 epsilon。
/// 随机词条每轮复评的候选上限（A* beam width：首轮全量评估后按收益取前 K 条）。
const RANDOM_BEAM: usize = 8;
/// 宝石每孔复评的候选上限。
const GEM_BEAM: usize = 4;
const EPS: f64 = 1e-9;

/// 无伤害收益时的生存评分权重：有效生命 + 生命回复 × 10（回复按 10 秒窗口折算量级）。
const REGEN_SURVIVAL_WEIGHT: f64 = 10.0;

/// 构筑位。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GearSide {
    Main,
    Assist1,
    Assist2,
}

impl GearSide {
    /// 从 JSON 文本解析构筑位。
    pub fn from_json(value: Option<&Value>) -> Option<Self> {
        match value?.as_str()? {
            "main" => Some(Self::Main),
            "assist1" => Some(Self::Assist1),
            "assist2" => Some(Self::Assist2),
            _ => None,
        }
    }

    /// 文本键（结果分组与日志用）。
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Main => "main",
            Self::Assist1 => "assist1",
            Self::Assist2 => "assist2",
        }
    }

    /// 写回 `transcend` 原始配置的装备组键。
    fn gear_key(self) -> &'static str {
        match self {
            Self::Main => "mainGear",
            Self::Assist1 => "assist1Gear",
            Self::Assist2 => "assist2Gear",
        }
    }

    fn assist(self) -> Option<AssistSide> {
        match self {
            Self::Main => None,
            Self::Assist1 => Some(AssistSide::Assist1),
            Self::Assist2 => Some(AssistSide::Assist2),
        }
    }

    /// 三侧下标（与 `transcend` 载荷 / 解码组顺序一致）。
    fn index(self) -> usize {
        match self {
            Self::Main => 0,
            Self::Assist1 => 1,
            Self::Assist2 => 2,
        }
    }
}

/// 单侧生成请求。
#[derive(Debug, Clone)]
pub struct AutogearSide {
    /// 该侧构筑位。
    pub side: GearSide,
    /// 该侧角色 id（角色专属词条门控；协战取 teamN）。
    pub owner_char_id: i64,
    /// 该侧装备位。
    pub slot_ids: Vec<i64>,
    /// 该侧原始装备组（`[{slotId, item}]`；生成时逐槽替换）。
    pub baseline: Vec<Value>,
}

/// 日志展示名（由 TS 数据层提供；缺项回落 id）。
#[derive(Debug, Clone, Default)]
pub struct AutogearLabels {
    /// 槽型 → 部位名（头盔 / 护胸 / …）
    slots: HashMap<i64, String>,
    /// 词条 id → 属性摘要
    affixes: HashMap<i64, String>,
    /// 暗金 id → 名称
    uniques: HashMap<i64, String>,
    /// 宝石 id → 名称
    gems: HashMap<i64, String>,
}

impl AutogearLabels {
    fn from_json(value: Option<&Value>) -> Self {
        let parse = |key: &str| {
            let mut map = HashMap::new();
            if let Some(object) = value
                .and_then(|value| value.get(key))
                .and_then(Value::as_object)
            {
                for (id, text) in object {
                    let Some(text) = text.as_str().filter(|text| !text.is_empty()) else {
                        continue;
                    };
                    if let Ok(id) = id.parse::<i64>() {
                        map.insert(id, text.to_string());
                    }
                }
            }
            map
        };
        Self {
            slots: parse("slots"),
            affixes: parse("affixes"),
            uniques: parse("uniques"),
            gems: parse("gems"),
        }
    }

    fn slot(&self, slot_type: i64) -> &str {
        self.slots.get(&slot_type).map(String::as_str).unwrap_or("")
    }

    fn affix(&self, id: i64) -> String {
        self.affixes
            .get(&id)
            .cloned()
            .unwrap_or_else(|| format!("#{id}"))
    }

    fn unique(&self, id: i64) -> String {
        self.uniques
            .get(&id)
            .cloned()
            .unwrap_or_else(|| format!("#{id}"))
    }

    fn gem(&self, id: i64) -> String {
        self.gems
            .get(&id)
            .cloned()
            .unwrap_or_else(|| format!("#{id}"))
    }

    fn affix_list(&self, ids: &[i64]) -> String {
        if ids.is_empty() {
            return "无".to_string();
        }
        ids.iter()
            .map(|id| self.affix(*id))
            .collect::<Vec<_>>()
            .join("、")
    }

    fn gem_list(&self, ids: &[i64]) -> String {
        if ids.is_empty() {
            return "无".to_string();
        }
        ids.iter()
            .map(|id| self.gem(*id))
            .collect::<Vec<_>>()
            .join("、")
    }
}

/// 自动生成请求。
#[derive(Debug, Clone)]
pub struct AutogearRequest {
    /// 主控角色 id。
    pub char_id: i64,
    /// 宿主完整配置（未携带 `transcendEffects`；收益评估期按候选装备从数据表派生）。
    pub settings: CharSettings,
    /// 目标函数卡参与合计的侧（空 = 各侧回退自身）。
    pub target_sides: Vec<GearSide>,
    /// 待生成侧。
    pub sides: Vec<AutogearSide>,
    /// 日志展示名（缺省时日志回落 id）。
    pub labels: AutogearLabels,
}

impl AutogearRequest {
    /// 从请求 JSON 解析；缺字段时返回明确错误。
    pub fn from_json(raw: &Value) -> Result<Self, String> {
        let char_id = raw
            .get("charId")
            .and_then(crate::config::json_id)
            .ok_or_else(|| "缺少 charId".to_string())?;
        let settings = raw
            .get("settings")
            .ok_or_else(|| "缺少 settings".to_string())
            .map(CharSettings::from_json)?;
        let target_sides = raw
            .get("targetSides")
            .and_then(Value::as_array)
            .map(|items| {
                items
                    .iter()
                    .filter_map(|value| GearSide::from_json(Some(value)))
                    .collect()
            })
            .unwrap_or_default();
        let sides = raw
            .get("sides")
            .and_then(Value::as_array)
            .ok_or_else(|| "缺少 sides".to_string())?
            .iter()
            .map(Self::side_from_json)
            .collect::<Result<Vec<_>, _>>()?;
        if sides.is_empty() {
            return Err("sides 为空".to_string());
        }
        Ok(Self {
            char_id,
            settings,
            target_sides,
            sides,
            labels: AutogearLabels::from_json(raw.get("labels")),
        })
    }

    fn side_from_json(raw: &Value) -> Result<AutogearSide, String> {
        let side = GearSide::from_json(raw.get("side")).ok_or_else(|| "侧名非法".to_string())?;
        let owner_char_id = raw
            .get("ownerCharId")
            .and_then(crate::config::json_id)
            .ok_or_else(|| format!("{} 缺少 ownerCharId", side.as_str()))?;
        let slot_ids = raw
            .get("slotIds")
            .and_then(Value::as_array)
            .ok_or_else(|| format!("{} 缺少 slotIds", side.as_str()))?
            .iter()
            .filter_map(Value::as_f64)
            .map(js_round)
            .filter(|value| (1.0..=16.0).contains(value))
            .map(|value| value as i64)
            .collect();
        let baseline = raw
            .get("baseline")
            .and_then(Value::as_array)
            .cloned()
            .unwrap_or_default();
        Ok(AutogearSide {
            side,
            owner_char_id,
            slot_ids,
            baseline,
        })
    }
}

/// 自动生成结果：side → 选择数组 + 逐槽日志。
#[derive(Debug, Clone)]
pub struct AutogearResult {
    /// side → `[{slotId, uniqueId, randomAffixIds, temperingAffixId, finalAffixId, gemIds}]`
    pub groups: BTreeMap<&'static str, Vec<Value>>,
    /// 逐槽日志
    pub log: Vec<String>,
}

impl AutogearResult {
    /// 结果 JSON（`{groups, log}`）。
    pub fn to_json(&self) -> Value {
        let groups: Map<String, Value> = self
            .groups
            .iter()
            .map(|(side, entries)| (side.to_string(), Value::Array(entries.clone())))
            .collect();
        json!({ "groups": Value::Object(groups), "log": self.log })
    }
}

/// 单条候选词条（计算字段；`source` 用 TS 词缀来源名）。
#[derive(Debug, Clone, PartialEq)]
struct SpecRoll {
    affix_id: i64,
    roll_level: f64,
    ancient: bool,
    source: &'static str,
}

/// 单件候选装备（底子 + 词条 + 终锻目标 + 宝石）。
#[derive(Debug, Clone)]
struct ItemSpec {
    unique_id: Option<i64>,
    /// 基础 + 随机 + 淬炼，顺序与 `buildGearItem` 一致（基础在最前，淬炼在最后）。
    rolls: Vec<SpecRoll>,
    final_affix_id: Option<i64>,
    gems: Vec<i64>,
}

impl ItemSpec {
    /// 普通底子（品质 5）；随机词条随阶段追加。
    fn normal(slot_type: i64, data: &TranscendData) -> Self {
        Self {
            unique_id: None,
            rolls: base_roll(slot_type, data).into_iter().collect(),
            final_affix_id: None,
            gems: Vec::new(),
        }
    }

    /// 暗金底子（品质 10 + 专属词条）。
    fn unique(slot_type: i64, data: &TranscendData, unique_id: i64) -> Self {
        Self {
            unique_id: Some(unique_id),
            ..Self::normal(slot_type, data)
        }
    }
}

/// 基础词条 roll（强度档位；基础词条不可太古）。
fn base_roll(slot_type: i64, data: &TranscendData) -> Option<SpecRoll> {
    let affix_id = data.slot_record(slot_type)?.id("baseAffixId")?;
    Some(SpecRoll {
        affix_id,
        roll_level: STRENGTH,
        ancient: false,
        source: "base",
    })
}

/// 随机 / 淬炼词条 roll：满 roll + 支持太古时标太古。
fn max_roll(data: &TranscendData, affix: &Record, source: &'static str) -> SpecRoll {
    SpecRoll {
        affix_id: affix.id("id").unwrap_or(0),
        roll_level: roll_range_max(data, affix),
        ancient: has_func(affix, "ancientFunc"),
        source,
    }
}

/// 缺行回退档位。
fn fallback_roll_range(power: f64, plan: f64) -> (f64, f64) {
    if plan == 1.0 {
        (power, power)
    } else if plan == 2.0 {
        (power * 10.0 - 9.0, power * 10.0)
    } else if plan == 3.0 {
        let tier = (power / 10.0).floor();
        ((1.0f64).max(tier), (5.0f64).min(tier + 1.0))
    } else {
        (1.0, 1.0)
    }
}

/// 强度对应的词缀档位范围。
fn affix_roll_range(data: &TranscendData, affix: &Record, strength: f64) -> (f64, f64) {
    let power = strength.clamp(1.0, STRENGTH).round();
    let plan = affix.num("plan").unwrap_or(1.0).round();
    let total = affix_total(affix);
    let (mut min, mut max) = fallback_roll_range(power, plan);
    if let Some(row) = data
        .affix_level_records()
        .iter()
        .find(|row| row.num("power") == Some(power))
    {
        if let Some(plan_row) = row
            .objs("plans")
            .into_iter()
            .find(|plan_row| plan_row.num("planId") == Some(plan))
        {
            min = plan_row.num("minRollLevel").unwrap_or(min);
            max = plan_row.num("maxRollLevel").unwrap_or(max);
        }
    }
    (min.min(total).max(1.0), max.min(total).max(1.0))
}

/// 满 roll 档位（`getAffixRollRange(...).max`）。
fn roll_range_max(data: &TranscendData, affix: &Record) -> f64 {
    affix_roll_range(data, affix, STRENGTH).1
}

/// 词条是否只含已判定无贡献的属性（自动配装相关性剪枝）；无法判定时不剪枝。
fn affix_is_dead(affix: &Record, dead: &HashSet<String>) -> bool {
    if dead.is_empty() {
        return false;
    }
    match crate::transcend_resolve::affix_attr_keys(affix) {
        Some(keys) if !keys.is_empty() => keys.iter().all(|key| dead.contains(key)),
        _ => false,
    }
}

/// 生存评分计入的属性键（`有效生命` 的组成 + `生命回复`）。
const SURVIVAL_KEYS: [&str; 5] = ["生命", "护盾", "防御", "减伤", "生命回复"];

/// 词条是否含生存属性（补位词条的类别优先：同为零收益时防御向词条优于移动速度等纯展示词条）。
fn affix_has_survival_key(affix: &Record) -> bool {
    match crate::transcend_resolve::affix_attr_keys(affix) {
        Some(keys) => keys.iter().any(|key| SURVIVAL_KEYS.contains(&key.as_str())),
        None => false,
    }
}

/// 宝石是否只含已判定无贡献的属性（按槽型解析镶嵌词条；专属 / 手写效果不剪枝）。
fn gem_is_dead(data: &TranscendData, gem_id: i64, slot_type: i64, dead: &HashSet<String>) -> bool {
    if dead.is_empty() {
        return false;
    }
    let Some(affix_id) = crate::transcend_resolve::inlay_affix_id(data, gem_id, slot_type) else {
        return false;
    };
    data.affix(affix_id)
        .is_none_or(|affix| affix_is_dead(affix, dead))
}

/// 角色专属词条门控（`isAffixAllowedForChar`）。
fn affix_allowed_for_char(affix: &Record, char_id: i64) -> bool {
    if char_id <= 0 {
        return true;
    }
    let char_ids = affix.nums("charIds");
    char_ids.is_empty() || char_ids.contains(&(char_id as f64))
}

/// 词条与已选词条的互斥（双向；`isAffixConflicting`）。
fn affix_conflicting(data: &TranscendData, affix: &Record, selected: &HashSet<i64>) -> bool {
    let own = affix.nums("exclusionAffixIds");
    if own
        .iter()
        .any(|id| selected.contains(&(js_round(*id) as i64)))
    {
        return true;
    }
    let affix_id = affix.id("id").unwrap_or(0);
    selected.iter().any(|id| {
        data.affix(*id)
            .map(|selected_affix| {
                selected_affix
                    .nums("exclusionAffixIds")
                    .iter()
                    .any(|excluded| js_round(*excluded) as i64 == affix_id)
            })
            .unwrap_or(false)
    })
}

/// 随机词条池。
fn random_pool(data: &TranscendData, slot_type: i64) -> Vec<Record> {
    let pool_ids: HashSet<i64> = data
        .slot_record(slot_type)
        .map(|slot| slot.nums("temperAffixPoolIds"))
        .unwrap_or_default()
        .into_iter()
        .map(|value| js_round(value) as i64)
        .collect();
    let gem_ids: HashSet<i64> = data
        .inlay_records()
        .iter()
        .flat_map(|inlay| inlay.obj("affixIdsBySlot").keys())
        .filter_map(|key| key.parse::<i64>().ok())
        .collect();
    let unique_ids: HashSet<i64> = data
        .unique_equip_records()
        .iter()
        .filter_map(|equip| equip.id("affixId"))
        .collect();
    let mut pool: Vec<Record> = data
        .affix_values()
        .filter(|affix| {
            let plan = affix.num("plan").unwrap_or(0.0);
            if plan != 2.0 && plan != 3.0 {
                return false;
            }
            let Some(id) = affix.id("id") else {
                return false;
            };
            if gem_ids.contains(&id) || unique_ids.contains(&id) {
                return false;
            }
            let random_slots = affix.nums("randomSlotTypes");
            if !random_slots.is_empty() {
                return random_slots
                    .iter()
                    .any(|value| js_round(*value) as i64 == slot_type);
            }
            let slots = affix.nums("slotTypes");
            if !slots.is_empty() {
                return slots
                    .iter()
                    .any(|value| js_round(*value) as i64 == slot_type);
            }
            let pool_id = affix.num("pool").filter(|value| value.is_finite());
            plan == 2.0 && pool_id.is_some_and(|value| pool_ids.contains(&(js_round(value) as i64)))
        })
        .cloned()
        .collect();
    pool.sort_by_key(|affix| affix.id("id").unwrap_or(0));
    pool
}

/// 淬炼词条池。
fn tempering_pool(data: &TranscendData, slot_type: i64) -> Vec<Record> {
    let Some(slot) = data.slot_record(slot_type) else {
        return Vec::new();
    };
    let pool_ids: HashSet<i64> = slot
        .nums("temperAffixPoolIds")
        .into_iter()
        .map(|value| js_round(value) as i64)
        .collect();
    if pool_ids.is_empty() {
        return Vec::new();
    }
    let mut pool: Vec<Record> = data
        .affix_values()
        .filter(|affix| {
            finite(affix.num("pool"))
                .is_some_and(|value| pool_ids.contains(&(js_round(value) as i64)))
        })
        .cloned()
        .collect();
    pool.sort_by_key(|affix| {
        (
            js_round(affix.num("pool").unwrap_or(0.0)) as i64,
            affix.id("id").unwrap_or(0),
        )
    });
    pool
}

/// 该槽型可用宝石。
fn gem_options(data: &TranscendData, slot_type: i64) -> Vec<i64> {
    data.inlay_records()
        .iter()
        .filter(|inlay| {
            let map = inlay.obj("affixIdsBySlot");
            map.keys().iter().any(|key| {
                map.value(key)
                    .and_then(Value::as_array)
                    .is_some_and(|items| {
                        items.iter().any(|item| {
                            item.as_f64()
                                .is_some_and(|n| js_round(n) as i64 == slot_type)
                        })
                    })
            })
        })
        .filter_map(|inlay| inlay.id("id"))
        .collect()
}

/// 槽型最大镶嵌孔数（`getSlotMaxInlayCount`）。
fn max_inlay_count(data: &TranscendData, slot_type: i64) -> usize {
    data.slot_record(slot_type)
        .and_then(|slot| finite(slot.num("maxInlayCount")))
        .map(|value| js_round(value).max(0.0) as usize)
        .unwrap_or(0)
}

/// 单件候选物品的计算字段 JSON（`decode_item_object` 可读；展示字段由 TS 物化）。
fn item_json(data: &TranscendData, slot_type: i64, spec: &ItemSpec) -> Value {
    let mut final_index = None;
    let mut tempering_index = None;
    let mut affixes = Vec::with_capacity(spec.rolls.len());
    for (index, roll) in spec.rolls.iter().enumerate() {
        if roll.source == "tempering" {
            tempering_index = Some(index);
        }
        if final_index.is_none()
            && Some(roll.affix_id) == spec.final_affix_id
            && roll.source != "base"
            && data
                .affix(roll.affix_id)
                .is_some_and(|affix| has_func(affix, "maxAffixUpdateFunc"))
        {
            final_index = Some(index);
        }
        affixes.push(json!({
            "affixId": roll.affix_id,
            "rollLevel": roll.roll_level,
            "masterworkLevel": MASTERWORK_MAX,
            "ancient": roll.ancient,
            "source": roll.source,
        }));
    }
    let mut item = Map::new();
    item.insert(
        "kind".to_string(),
        json!(if spec.unique_id.is_some() {
            "unique"
        } else {
            "normal"
        }),
    );
    item.insert("slotType".to_string(), json!(slot_type));
    item.insert(
        "rarityId".to_string(),
        json!(if spec.unique_id.is_some() { 10 } else { 5 }),
    );
    item.insert("equipBaseScore".to_string(), json!(STRENGTH));
    if let Some(unique_id) = spec.unique_id {
        item.insert("uniqueId".to_string(), json!(unique_id));
        if let Some(affix_id) = data
            .unique_equip_records()
            .iter()
            .find(|equip| equip.id("id") == Some(unique_id))
            .and_then(|equip| equip.id("affixId"))
        {
            item.insert(
                "uniqueAffix".to_string(),
                json!({
                    "affixId": affix_id,
                    "rollLevel": 1,
                    "masterworkLevel": 0,
                    "ancient": false,
                    "finalMasterwork": false,
                    "source": "unique",
                }),
            );
        }
    }
    item.insert("affixes".to_string(), Value::Array(affixes));
    let mut craft = Map::new();
    craft.insert("masterworkLevel".to_string(), json!(MASTERWORK_MAX));
    craft.insert(
        "temperingCount".to_string(),
        json!(if tempering_index.is_some() { 1 } else { 0 }),
    );
    craft.insert("enchantCount".to_string(), json!(0));
    if let Some(index) = final_index {
        craft.insert("finalMasterworkAffixIndex".to_string(), json!(index));
    }
    if let Some(index) = tempering_index {
        craft.insert("temperingAffixIndex".to_string(), json!(index));
    }
    item.insert("craft".to_string(), Value::Object(craft));
    if !spec.gems.is_empty() {
        let sockets: Vec<Value> = spec
            .gems
            .iter()
            .enumerate()
            .map(|(index, gem_id)| json!({ "socketIndex": index, "gemId": gem_id }))
            .collect();
        item.insert("sockets".to_string(), Value::Array(sockets));
        item.insert("socketCount".to_string(), json!(spec.gems.len()));
    }
    Value::Object(item)
}

/// 选择 JSON（结果返回给 TS 物化）。
fn choice_json(slot_id: i64, spec: &ItemSpec) -> Value {
    let random_affix_ids: Vec<i64> = spec
        .rolls
        .iter()
        .filter(|roll| roll.source == "random")
        .map(|roll| roll.affix_id)
        .collect();
    let tempering_affix_id = spec
        .rolls
        .iter()
        .find(|roll| roll.source == "tempering")
        .map(|roll| roll.affix_id);
    json!({
        "slotId": slot_id,
        "uniqueId": spec.unique_id,
        "randomAffixIds": random_affix_ids,
        "temperingAffixId": tempering_affix_id,
        "finalAffixId": spec.final_affix_id,
        "gemIds": spec.gems,
    })
}

/// 装备组条目（`{slotId, item}`）按装备位排序。
fn sort_group(mut entries: Vec<Value>) -> Vec<Value> {
    entries.sort_by_key(|entry| {
        entry
            .get("slotId")
            .and_then(Value::as_f64)
            .map(js_round)
            .unwrap_or(0.0) as i64
    });
    entries
}

/// 去掉指定装备位后的装备组。
fn group_without(entries: &[Value], slot_id: i64) -> Vec<Value> {
    entries
        .iter()
        .filter(|entry| {
            entry
                .get("slotId")
                .and_then(Value::as_f64)
                .map(js_round)
                .unwrap_or(0.0) as i64
                != slot_id
        })
        .cloned()
        .collect()
}

/// 在装备组里替换 / 追加指定装备位。
fn group_with_item(entries: &[Value], slot_id: i64, item: Value) -> Vec<Value> {
    let mut next = group_without(entries, slot_id);
    next.push(json!({ "slotId": slot_id, "item": item }));
    sort_group(next)
}

/// 取收益最高的候选下标（`bestGain` 口径：严格 `> 0`，`1e-9` 容差，平手取先出现者）。
fn best_positive(gains: &[f64]) -> Option<usize> {
    let mut best: Option<(usize, f64)> = None;
    for (index, gain) in gains.iter().enumerate() {
        match best {
            None => best = Some((index, *gain)),
            Some((_, value)) if *gain > value + EPS => best = Some((index, *gain)),
            Some(_) => {}
        }
    }
    best.filter(|(_, value)| *value > 0.0)
        .map(|(index, _)| index)
}

/// 构筑位展示名。
fn side_label(side: GearSide) -> &'static str {
    match side {
        GearSide::Main => "主控",
        GearSide::Assist1 => "协战一",
        GearSide::Assist2 => "协战二",
    }
}

/// 日志用槽位标签：`槽 3（护胸）`，无名时退回 `槽 3`。
fn slot_label(labels: &AutogearLabels, slot_id: i64, slot_type: i64) -> String {
    let name = labels.slot(slot_type);
    if name.is_empty() {
        format!("槽 {slot_id}")
    } else {
        format!("槽 {slot_id}（{name}）")
    }
}

/// 取有限收益里的最高者（宝石阶段；平手取先出现者）。
fn best_finite(gains: &[f64]) -> Option<usize> {
    let mut best: Option<(usize, f64)> = None;
    for (index, gain) in gains.iter().enumerate() {
        if !gain.is_finite() {
            continue;
        }
        match best {
            None => best = Some((index, *gain)),
            Some((_, value)) if *gain > value => best = Some((index, *gain)),
            Some(_) => {}
        }
    }
    best.map(|(index, _)| index)
}

/// 底子阶段：伤害收益优先，全非正时按生存评分；都不可求值时取首个候选。
fn pick_base(damage: &[f64], survival: &[f64]) -> usize {
    if let Some(index) = best_positive(damage) {
        return index;
    }
    if let Some(index) = best_positive(survival) {
        return index;
    }
    let mut best = 0;
    let mut value = f64::NEG_INFINITY;
    for (index, gain) in survival.iter().enumerate() {
        if gain.is_finite() && *gain > value {
            value = *gain;
            best = index;
        }
    }
    if value > f64::NEG_INFINITY {
        return best;
    }
    for (index, gain) in damage.iter().enumerate() {
        if *gain > value {
            value = *gain;
            best = index;
        }
    }
    best
}

/// 词条 / 终锻阶段：伤害正收益优先，否则生存正收益。
fn best_damage_or_survival(damage: &[f64], survival: &[f64]) -> Option<usize> {
    best_positive(damage).or_else(|| best_positive(survival))
}

/// 候选相对基准的有限差值；任一侧非有限（求值失败）返回负无穷。
fn finite_delta(candidate: f64, base: f64) -> f64 {
    if candidate.is_finite() && base.is_finite() {
        candidate - base
    } else {
        f64::NEG_INFINITY
    }
}

/// 首轮相关性剪枝：主目标前 K 名 + 次目标全部正收益项对应的 id。
fn beam_keep(
    damage: &[f64],
    survival: &[f64],
    beam: usize,
    id_of: impl Fn(usize) -> i64,
) -> HashSet<i64> {
    let (values, other) = if best_positive(damage).is_some() {
        (damage, survival)
    } else {
        (survival, damage)
    };
    let mut ranked: Vec<(usize, f64)> = values
        .iter()
        .enumerate()
        .filter_map(|(index, value)| (value.is_finite() && *value > 0.0).then_some((index, *value)))
        .collect();
    ranked.sort_by(|left, right| right.1.total_cmp(&left.1));
    ranked
        .iter()
        .take(beam)
        .map(|(index, _)| id_of(*index))
        .chain(other.iter().enumerate().filter_map(|(index, value)| {
            (value.is_finite() && *value > 0.0).then_some(id_of(index))
        }))
        .collect()
}

/// 生存评分：有效生命 + 生命回复 × 权重（无伤害收益时的替代目标）。
fn survival_score(attrs: &AttrMap) -> f64 {
    let effective_hp = attrs.get("有效生命").copied().unwrap_or(0.0);
    let regen = attrs.get("生命回复").copied().unwrap_or(0.0);
    effective_hp + REGEN_SURVIVAL_WEIGHT * regen
}

/// 差量探针求值：装备者生存评分 + 目标函数（一次探针内共享属性缓存）。
fn evaluate_probe(context: &mut BuildContext<'_>) -> (Option<f64>, f64) {
    let survival = survival_score(&context.calculate_attributes(false, false));
    let target = context
        .calculate_one_time_try(&mut EnemyState::fresh(&context.enemy))
        .ok()
        .filter(|value| value.is_finite());
    (target, survival)
}

/// 空探针 BUFF：基线求值也走探针机制，使表达式 BUFF / MOD 属性恢复到装配初值。
fn empty_probe_buff() -> LeveledBuff {
    LeveledBuff::new(Record::default(), Some(1.0))
}

/// 属性增量 → 探针 BUFF（只含数值 `attr`）。
fn probe_buff(attrs: &[(String, f64)]) -> LeveledBuff {
    let mut attr = Map::new();
    for (key, value) in attrs {
        attr.insert(key.clone(), json!(*value));
    }
    let mut raw = Map::new();
    raw.insert("名称".to_string(), json!(crate::models::PROBE_BUFF_NAME));
    raw.insert("attr".to_string(), Value::Object(attr));
    LeveledBuff::new(Record::from_map(raw), Some(1.0))
}

/// 终锻差量：两条属性表相减；乘法池 / 减伤键无法用追加 BUFF 表示，返回 None。
fn additive_delta(before: &[(String, f64)], after: &[(String, f64)]) -> Option<Vec<(String, f64)>> {
    let before: BTreeMap<&str, f64> = before
        .iter()
        .map(|(key, value)| (key.as_str(), *value))
        .collect();
    let after: BTreeMap<&str, f64> = after
        .iter()
        .map(|(key, value)| (key.as_str(), *value))
        .collect();
    let keys: BTreeSet<&str> = before.keys().chain(after.keys()).copied().collect();
    let mut delta = Vec::new();
    for key in keys {
        let old = before.get(key).copied().unwrap_or(0.0);
        let new = after.get(key).copied().unwrap_or(0.0);
        // `神智回复` 在 LeveledBuff 物化时取整，差量按取整后的值计算
        let value = if key == "神智回复" {
            js_round(new) - js_round(old)
        } else {
            new - old
        };
        if value == 0.0 {
            continue;
        }
        if key == "减伤" {
            crate::prof::incr("ag::delta_block_jianshang");
            return None;
        }
        if is_multiplicative_attr(key) {
            crate::prof::incr("ag::delta_block_mult");
            return None;
        }
        delta.push((key.to_string(), value));
    }
    Some(delta)
}

/// 批次级差量探针基准：装备者上下文 + 各目标侧基准值。
struct ProbeBatch<'a> {
    /// 装备者侧上下文（探针只作用在这里）
    owner: BuildContext<'a>,
    /// 装备者侧在基准中的目标值（参与目标合计时）
    owner_target: Option<f64>,
    /// 基准目标合计
    base_total: f64,
    /// 装备者基准生存评分
    base_survival: f64,
}

impl ProbeBatch<'_> {
    /// 探针一条纯数值 BUFF，返回候选的团队目标值与装备者生存评分。
    fn probe(&mut self, buff: LeveledBuff) -> (f64, f64) {
        crate::prof::incr("ag::probe_eval");
        crate::prof!("ag::probe_wall");
        let (target, survival) = self.owner.with_buff_probe(buff, evaluate_probe);
        let damage = match self.owner_target {
            Some(base) => match target {
                Some(value) => self.base_total - base + value,
                None => f64::NEG_INFINITY,
            },
            // 装备者不参与目标合计：纯数值差量不影响其它侧
            None => self.base_total,
        };
        (damage, survival)
    }
}

/// 单个候选配置的求值结果。
#[derive(Debug, Clone, Copy)]
struct CandidateOutcome {
    damage: f64,
    survival: f64,
}

/// 单侧搜索器：宿主设置 + 参与侧 + 当前装备组。
struct SideSearch<'a> {
    tables: &'a BuildTables,
    data: &'a TranscendData,
    settings: &'a CharSettings,
    char_id: i64,
    owner_char_id: i64,
    side: GearSide,
    target_sides: &'a [GearSide],
    /// 三侧载荷缓存：逐候选只重解析当前侧
    deriver: RefCell<PayloadDeriver>,
    /// 已判定对当前目标无贡献的属性键（跨槽累计）：全键命中的候选跳过完整求值
    dead_keys: RefCell<HashSet<String>>,
    /// 差量探针用的角色 id / 元素（与载荷解析的侧口径一致）
    probe_char_id: Option<i64>,
    probe_element: Option<String>,
    /// 日志展示名
    labels: &'a AutogearLabels,
}

impl<'a> SideSearch<'a> {
    /// 把候选装备组写进 settings 副本，并用缓存派生三侧载荷（变化侧重解析、其余复用）。
    fn settings_with_group(&self, gear: &[Value]) -> Result<CharSettings, String> {
        let mut next = {
            crate::prof!("autogear::settings_clone");
            self.settings.clone()
        };
        let mut raw = next
            .transcend_raw
            .take()
            .ok_or_else(|| "缺少 transcend 配置".to_string())?;
        let Some(object) = raw.as_object_mut() else {
            return Err("transcend 配置非对象".to_string());
        };
        // 变体优先于顶层三组：候选只改顶层，必须去掉变体，避免读到旧装备。
        object.remove("gearVariants");
        object.remove("activeGearVariant");
        object.insert(
            self.side.gear_key().to_string(),
            Value::Array(gear.to_vec()),
        );
        next.transcend_raw = Some(raw);
        let payload = self.deriver.borrow_mut().derive_with_group(
            &next,
            self.side.index(),
            &Value::Array(gear.to_vec()),
            self.data,
        );
        next.transcend_effects = Some(payload);
        Ok(next)
    }

    /// 单个候选配置：团队合计目标值 + 装备者生存评分（同一批装配，避免二次重建）。
    fn evaluate_config(&self, settings: &CharSettings) -> CandidateOutcome {
        crate::prof::incr("ag::full_eval");
        crate::prof!("ag::full_wall");
        let sides: Vec<GearSide> = if self.target_sides.is_empty() {
            vec![self.side]
        } else {
            self.target_sides.to_vec()
        };
        let mut total = 0.0;
        let mut damage_ok = true;
        let mut survival: Option<f64> = None;
        for side in &sides {
            let context_result = {
                crate::prof!("ag::side_assemble");
                self.assemble_side(settings, *side)
            };
            let Some(mut context) = context_result else {
                damage_ok = false;
                break;
            };
            if *side == self.side {
                survival = Some(survival_score(&context.calculate_attributes(false, false)));
            }
            let outcome = {
                crate::prof!("ag::side_eval");
                finish_calculate_peer_try(context, None)
            };
            match outcome {
                Ok(value) if value.is_finite() => total += value,
                _ => {
                    damage_ok = false;
                    break;
                }
            }
        }
        let damage = if damage_ok { total } else { f64::NEG_INFINITY };
        let survival = survival
            .or_else(|| self.owner_survival(settings).ok())
            .unwrap_or(f64::NEG_INFINITY);
        CandidateOutcome { damage, survival }
    }

    /// 装备者自身的生存评分（主控 / 协战 peer 的 `有效生命 + 生命回复×10`）。
    fn owner_survival(&self, settings: &CharSettings) -> Result<f64, String> {
        let mut context = self
            .assemble_side(settings, self.side)
            .ok_or_else(|| format!("{} 不可装配", self.side.as_str()))?;
        Ok(survival_score(&context.calculate_attributes(false, false)))
    }

    /// 批量求差分：`others` 为其它槽已定稿装备组；`None` 候选 = 该槽为空。
    /// 返回（团队伤害差分, 装备者生存差分）。
    fn evaluate_with_survival(
        &self,
        slot_id: i64,
        others: &[Value],
        candidates: &[Option<Value>],
    ) -> (Vec<f64>, Vec<f64>) {
        let baseline = self
            .settings_with_group(others)
            .map(|settings| self.evaluate_config(&settings));
        let Ok(baseline) = baseline else {
            return (
                vec![f64::NEG_INFINITY; candidates.len()],
                vec![f64::NEG_INFINITY; candidates.len()],
            );
        };
        let mut damage = Vec::with_capacity(candidates.len());
        let mut survival = Vec::with_capacity(candidates.len());
        for item in candidates {
            let outcome = match item {
                None => CandidateOutcome {
                    damage: 0.0,
                    survival: 0.0,
                },
                Some(item) => self
                    .settings_with_group(&group_with_item(others, slot_id, item.clone()))
                    .map(|settings| self.evaluate_config(&settings))
                    .unwrap_or(CandidateOutcome {
                        damage: f64::NEG_INFINITY,
                        survival: f64::NEG_INFINITY,
                    }),
            };
            damage.push(finite_delta(outcome.damage, baseline.damage));
            survival.push(finite_delta(outcome.survival, baseline.survival));
        }
        (damage, survival)
    }

    /// 阶段候选相对当前草稿的边际收益：候选共享已选词条，必须扣除草稿自身的贡献。
    /// 否则「整件已有伤害」会让每个候选都显示为正收益，生存回退永远不会触发。
    /// 纯数值词条（随机 / 淬炼 / 宝石 / 终锻目标）走「基准上下文 + 差量 BUFF 探针」，
    /// 每个批次只完整装配一次；其余候选逐条回退 [`Self::evaluate_marginal_full`]。
    fn evaluate_marginal(
        &self,
        slot_id: i64,
        slot_type: i64,
        others: &[Value],
        base: &ItemSpec,
        candidates: &[ItemSpec],
    ) -> (Vec<f64>, Vec<f64>) {
        let deltas: Vec<Option<Vec<(String, f64)>>> = candidates
            .iter()
            .map(|candidate| self.probe_delta(slot_type, base, candidate))
            .collect();
        let probe_ready = deltas
            .iter()
            .any(|delta| delta.as_ref().is_some_and(|attrs| !attrs.is_empty()));
        if !probe_ready {
            crate::prof::incr("ag::marginal_full");
            return self.evaluate_marginal_full(slot_id, slot_type, others, base, candidates);
        }
        crate::prof::incr("ag::marginal_probe");
        let Some(mut batch) =
            self.prepare_probe_batch(slot_id, others, item_json(self.data, slot_type, base))
        else {
            return self.evaluate_marginal_full(slot_id, slot_type, others, base, candidates);
        };
        let base_damage = batch.base_total;
        let base_survival = batch.base_survival;
        let mut damage = Vec::with_capacity(candidates.len());
        let mut survival = Vec::with_capacity(candidates.len());
        for (index, candidate) in candidates.iter().enumerate() {
            let (candidate_damage, candidate_survival) = match &deltas[index] {
                Some(attrs) if attrs.is_empty() => (base_damage, base_survival),
                Some(attrs) => batch.probe(probe_buff(attrs)),
                None => {
                    let outcome = self
                        .settings_with_group(&group_with_item(
                            others,
                            slot_id,
                            item_json(self.data, slot_type, candidate),
                        ))
                        .map(|settings| self.evaluate_config(&settings))
                        .unwrap_or(CandidateOutcome {
                            damage: f64::NEG_INFINITY,
                            survival: f64::NEG_INFINITY,
                        });
                    (outcome.damage, outcome.survival)
                }
            };
            damage.push(finite_delta(candidate_damage, base_damage));
            survival.push(finite_delta(candidate_survival, base_survival));
        }
        (damage, survival)
    }

    /// 逐候选完整装配的边际收益路径（差量探针的全量回退）。
    fn evaluate_marginal_full(
        &self,
        slot_id: i64,
        slot_type: i64,
        others: &[Value],
        base: &ItemSpec,
        candidates: &[ItemSpec],
    ) -> (Vec<f64>, Vec<f64>) {
        let mut all: Vec<Option<Value>> = Vec::with_capacity(candidates.len() + 1);
        all.push(Some(item_json(self.data, slot_type, base)));
        for spec in candidates {
            all.push(Some(item_json(self.data, slot_type, spec)));
        }
        let (damage, survival) = self.evaluate_with_survival(slot_id, others, &all);
        let base_damage = damage.first().copied().unwrap_or(f64::NEG_INFINITY);
        let base_survival = survival.first().copied().unwrap_or(f64::NEG_INFINITY);
        let shift = |values: &[f64], base: f64| -> Vec<f64> {
            values[1..]
                .iter()
                .map(|value| finite_delta(*value, base))
                .collect()
        };
        (shift(&damage, base_damage), shift(&survival, base_survival))
    }

    /// 装配某个构筑位的上下文（主控 / 协战 peer）。
    fn assemble_side(&self, settings: &CharSettings, side: GearSide) -> Option<BuildContext<'a>> {
        match side.assist() {
            None => BuildContext::new(self.tables, self.char_id, settings),
            Some(assist) => {
                assemble_assist_side(self.tables, settings, assist, self.char_id).map(|peer| *peer)
            }
        }
    }

    /// 为一批候选完整装配一次基准上下文（装备者 + 各目标侧基准值）。
    /// 任一侧装配失败返回 None，调用方回退逐候选全量路径。
    fn prepare_probe_batch(
        &self,
        slot_id: i64,
        others: &[Value],
        base_item: Value,
    ) -> Option<ProbeBatch<'a>> {
        let settings = self
            .settings_with_group(&group_with_item(others, slot_id, base_item))
            .ok()?;
        let sides: Vec<GearSide> = if self.target_sides.is_empty() {
            vec![self.side]
        } else {
            self.target_sides.to_vec()
        };
        let owner_in_target = sides.contains(&self.side);
        let mut base_total = 0.0;
        for side in &sides {
            if *side == self.side {
                continue;
            }
            let mut context = self.assemble_side(&settings, *side)?;
            let (target, _) = context.with_buff_probe(empty_probe_buff(), evaluate_probe);
            base_total += target.filter(|value| value.is_finite())?;
        }
        let mut owner = self.assemble_side(&settings, self.side)?;
        let (target, base_survival) = owner.with_buff_probe(empty_probe_buff(), evaluate_probe);
        let owner_target = if owner_in_target {
            let value = target.filter(|value| value.is_finite())?;
            base_total += value;
            Some(value)
        } else {
            None
        };
        Some(ProbeBatch {
            owner,
            owner_target,
            base_total,
            base_survival,
        })
    }

    /// 候选相对基准草稿的纯数值属性增量；None 表示必须回退全量装配。
    fn probe_delta(
        &self,
        slot_type: i64,
        base: &ItemSpec,
        candidate: &ItemSpec,
    ) -> Option<Vec<(String, f64)>> {
        // 追加一条随机 / 淬炼词条
        if candidate.unique_id == base.unique_id
            && candidate.gems == base.gems
            && candidate.final_affix_id == base.final_affix_id
            && candidate.rolls.len() == base.rolls.len() + 1
            && base.rolls[..] == candidate.rolls[..base.rolls.len()]
        {
            let roll = candidate.rolls.last()?;
            if roll.source != "random" && roll.source != "tempering" {
                return None;
            }
            return self.affix_probe(
                roll.affix_id,
                roll.roll_level,
                MASTERWORK_MAX,
                roll.ancient,
                false,
            );
        }
        // 追加一颗宝石
        if candidate.unique_id == base.unique_id
            && candidate.final_affix_id == base.final_affix_id
            && candidate.rolls == base.rolls
            && candidate.gems.len() == base.gems.len() + 1
            && candidate.gems[..base.gems.len()] == base.gems[..]
        {
            let gem_id = *candidate.gems.last()?;
            let affix_id = crate::transcend_resolve::inlay_affix_id(self.data, gem_id, slot_type)?;
            return self.affix_probe(affix_id, 1.0, 0.0, false, false);
        }
        crate::prof::incr("ag::probe_delta_try");
        // 终锻目标：只改变一条已有 roll 的终锻生效状态
        if candidate.unique_id == base.unique_id
            && candidate.gems == base.gems
            && candidate.rolls == base.rolls
            && base.final_affix_id.is_none()
            && candidate.final_affix_id.is_some()
        {
            let affix_id = candidate.final_affix_id?;
            let roll = candidate.rolls.iter().find(|roll| {
                roll.affix_id == affix_id
                    && roll.source != "base"
                    && self
                        .data
                        .affix(roll.affix_id)
                        .is_some_and(|affix| has_func(affix, "maxAffixUpdateFunc"))
            })?;
            let before = self.affix_probe(
                roll.affix_id,
                roll.roll_level,
                MASTERWORK_MAX,
                roll.ancient,
                false,
            )?;
            let after = self.affix_probe(
                roll.affix_id,
                roll.roll_level,
                MASTERWORK_MAX,
                roll.ancient,
                true,
            )?;
            return additive_delta(&before, &after);
        }
        None
    }

    /// 词条的纯数值属性（按侧角色 / 元素过滤）。
    fn affix_probe(
        &self,
        affix_id: i64,
        roll_level: f64,
        masterwork_level: f64,
        ancient: bool,
        final_masterwork: bool,
    ) -> Option<Vec<(String, f64)>> {
        crate::transcend_resolve::affix_probe_attrs(
            self.data,
            affix_id,
            roll_level,
            masterwork_level,
            ancient,
            final_masterwork,
            self.probe_char_id,
            self.probe_element.as_deref(),
        )
    }

    /// 生成单槽装备：底子 → 随机 → 淬炼 → 终锻 → 宝石，逐阶段按边际收益贪心。
    fn generate_slot(
        &self,
        slot_id: i64,
        slot_type: i64,
        others: &[Value],
        log: &mut LogSink,
    ) -> ItemSpec {
        let data = self.data;
        // 阶段 A：底子（普通 vs 全部暗金），整件基础 + 专属词条一起计入收益
        let mut base_candidates: Vec<ItemSpec> = vec![ItemSpec::normal(slot_type, data)];
        for equip in data.unique_equip_records() {
            if equip.num("slot").map(js_round).map(|value| value as i64) != Some(slot_type) {
                continue;
            }
            let Some(unique_id) = equip.id("id") else {
                continue;
            };
            base_candidates.push(ItemSpec::unique(slot_type, data, unique_id));
        }
        let (base_damage, base_survival) = self.evaluate_with_survival(
            slot_id,
            others,
            &base_candidates
                .iter()
                .map(|spec| Some(item_json(data, slot_type, spec)))
                .collect::<Vec<_>>(),
        );
        let best_index = pick_base(&base_damage, &base_survival);
        let mut survival_used = false;
        let mut spec = base_candidates[best_index].clone();
        log.push(match spec.unique_id {
            Some(unique_id) => format!(
                "{}：底子 暗金 {}",
                slot_label(self.labels, slot_id, slot_type),
                self.labels.unique(unique_id)
            ),
            None => format!("{}：底子 普通", slot_label(self.labels, slot_id, slot_type)),
        });

        // 阶段 B：随机词条（每轮取边际收益最高的一条；品质 5 / 暗金装备固定 4 条随机词条）。
        // 收益耗尽后用池内合法词条补位）
        let pool = random_pool(data, slot_type);
        let mut selected: Vec<SpecRoll> = Vec::new();
        let mut selected_ids: HashSet<i64> = HashSet::new();
        // 相关性剪枝：首轮全量评估后按主目标收益降序排名全部候选，次目标正收益词条常驻窗口。
        // 排名是候选的优先级而非静态成员集合：每轮按当前合法性（未选 / 不互斥 / 非 dead）
        // 从头部取前 K 条，互斥家族（如六元素追伤）随选中退出后由后续词条递补，
        // 不会像静态成员集合那样被互斥集体清空而中断搜索。
        let mut rank_order: Option<Vec<i64>> = None;
        let mut keep_secondary: HashSet<i64> = HashSet::new();
        // 补位词条：池内剩余合法词条（不受 dead 剪枝与 beam 窗口影响；剪枝只做收益评估的
        // 性能优化，不影响词条在游戏里的合法性）。生存类优先、同类按池顺序（id 升序）。
        // 品质 5 / 暗金的随机词条固定 4 条：收益耗尽后补满，保证生成结果可以在游戏里做出来。
        let pick_filler = |selected_ids: &HashSet<i64>| -> Option<&Record> {
            let filler = |survival: bool| {
                pool.iter().find(|affix| {
                    let id = affix.id("id").unwrap_or(0);
                    !selected_ids.contains(&id)
                        && affix_allowed_for_char(affix, self.owner_char_id)
                        && !affix_conflicting(data, affix, selected_ids)
                        && affix_has_survival_key(affix) == survival
                })
            };
            filler(true).or_else(|| filler(false))
        };
        for round in 0..RANDOM_AFFIX_LIMIT {
            let dead = self.dead_keys.borrow();
            let legal: Vec<&Record> = pool
                .iter()
                .filter(|affix| {
                    let id = affix.id("id").unwrap_or(0);
                    !selected_ids.contains(&id)
                        && affix_allowed_for_char(affix, self.owner_char_id)
                        && !affix_conflicting(data, affix, &selected_ids)
                        && !affix_is_dead(affix, &dead)
                })
                .collect();
            drop(dead);
            if legal.is_empty() {
                // 合法集耗尽（含 dead 剪枝清空）：收益评估已无对象，直接补位；
                // 补位词条即使属性被剪枝判定为零收益，也比留空一条更符合装备规则
                let Some(affix) = pick_filler(&selected_ids) else {
                    break;
                };
                let roll = max_roll(data, affix, "random");
                selected_ids.insert(roll.affix_id);
                selected.push(roll);
                continue;
            }
            let options: Vec<&Record> = match &rank_order {
                None => legal.clone(),
                Some(order) => {
                    let mut window: Vec<&Record> = legal
                        .iter()
                        .copied()
                        .filter(|affix| keep_secondary.contains(&affix.id("id").unwrap_or(0)))
                        .collect();
                    let mut remaining = RANDOM_BEAM.saturating_sub(window.len());
                    for id in order {
                        if remaining == 0 {
                            break;
                        }
                        if window.iter().any(|affix| affix.id("id") == Some(*id)) {
                            continue;
                        }
                        if let Some(affix) = legal.iter().find(|affix| affix.id("id") == Some(*id))
                        {
                            window.push(*affix);
                            remaining -= 1;
                        }
                    }
                    window
                }
            };
            let candidates: Vec<ItemSpec> = options
                .iter()
                .map(|affix| {
                    let mut candidate = spec.clone();
                    candidate.rolls.extend(selected.iter().cloned());
                    candidate.rolls.push(max_roll(data, affix, "random"));
                    candidate
                })
                .collect();
            let mut base_spec = spec.clone();
            base_spec.rolls.extend(selected.iter().cloned());
            let (damage, survival) =
                self.evaluate_marginal(slot_id, slot_type, others, &base_spec, &candidates);
            if rank_order.is_none() {
                // 首轮全量评估后按当前主目标（伤害优先，否则生存）收益降序排名全部候选；
                // 另一维度的正收益词条常驻窗口：主目标收益耗尽后要能回退到生存 / 伤害。
                let (primary, secondary) = if best_positive(&damage).is_some() {
                    (&damage, &survival)
                } else {
                    (&survival, &damage)
                };
                let mut ranked: Vec<(usize, f64)> = options
                    .iter()
                    .enumerate()
                    .map(|(index, _)| {
                        (
                            index,
                            primary.get(index).copied().unwrap_or(f64::NEG_INFINITY),
                        )
                    })
                    .collect();
                ranked.sort_by(|left, right| right.1.total_cmp(&left.1));
                rank_order = Some(
                    ranked
                        .iter()
                        .map(|(index, _)| options[*index].id("id").unwrap_or(0))
                        .collect(),
                );
                keep_secondary = secondary
                    .iter()
                    .enumerate()
                    .filter_map(|(index, value)| {
                        (value.is_finite() && *value > 0.0)
                            .then(|| options[index].id("id").unwrap_or(0))
                    })
                    .collect();
            }
            if round == 0 {
                // 累积「无贡献属性键」：双零词条的属性键若未在任何正收益词条上出现，
                // 后续槽位 / 回溯 / 淬炼 / 宝石阶段都无需再完整求值这些词条。
                let mut positive = HashSet::new();
                let mut zero = HashSet::new();
                for (index, affix) in options.iter().enumerate() {
                    let Some(keys) = crate::transcend_resolve::affix_attr_keys(affix) else {
                        continue;
                    };
                    let damage_gain = damage.get(index).copied().unwrap_or(0.0);
                    let survival_gain = survival.get(index).copied().unwrap_or(0.0);
                    if (damage_gain.is_finite() && damage_gain > 0.0)
                        || (survival_gain.is_finite() && survival_gain > 0.0)
                    {
                        positive.extend(keys);
                    } else {
                        zero.extend(keys);
                    }
                }
                let mut dead = self.dead_keys.borrow_mut();
                for key in &positive {
                    dead.remove(key);
                }
                for key in zero {
                    if !positive.contains(&key) {
                        dead.insert(key);
                    }
                }
            }
            // 品质 5 / 暗金的随机词条固定 4 条：收益耗尽（窗口内无正收益）后，
            // 用池内剩余合法词条补位，保证生成结果可以在游戏里做出来。
            // 补位优先生存类词条（有效生命组成 + 生命回复，同为零收益时防御向词条更有用），
            // 同类内按池顺序（id 升序）；补位不改变最优解。
            let affix = match best_damage_or_survival(&damage, &survival) {
                Some(index) => {
                    if best_positive(&damage).is_none() {
                        survival_used = true;
                    }
                    options[index]
                }
                None => match pick_filler(&selected_ids) {
                    Some(affix) => affix,
                    None => break,
                },
            };
            let roll = max_roll(data, affix, "random");
            selected_ids.insert(roll.affix_id);
            selected.push(roll);
        }
        spec.rolls.extend(selected.iter().cloned());
        log.push(format!(
            "{}：随机词条 {}",
            slot_label(self.labels, slot_id, slot_type),
            self.labels.affix_list(
                &selected
                    .iter()
                    .map(|roll| roll.affix_id)
                    .collect::<Vec<_>>()
            )
        ));

        // 阶段 C：淬炼词条（池内取边际收益最高者；与随机同 id 可共存）
        let dead = self.dead_keys.borrow();
        let temper_pool: Vec<Record> = tempering_pool(data, slot_type)
            .into_iter()
            .filter(|affix| {
                affix_allowed_for_char(affix, self.owner_char_id) && !affix_is_dead(affix, &dead)
            })
            .collect();
        drop(dead);
        let temper_candidates: Vec<ItemSpec> = temper_pool
            .iter()
            .map(|affix| {
                let mut candidate = spec.clone();
                candidate.rolls.push(max_roll(data, affix, "tempering"));
                candidate
            })
            .collect();
        let (temper_damage, temper_survival) =
            self.evaluate_marginal(slot_id, slot_type, others, &spec, &temper_candidates);
        if let Some(index) = best_damage_or_survival(&temper_damage, &temper_survival) {
            spec = temper_candidates[index].clone();
        }
        let tempering_affix_id = spec
            .rolls
            .iter()
            .find(|roll| roll.source == "tempering")
            .map(|roll| roll.affix_id);
        log.push(format!(
            "{}：淬炼 {}",
            slot_label(self.labels, slot_id, slot_type),
            tempering_affix_id
                .map(|id| self.labels.affix(id))
                .unwrap_or_else(|| "无".to_string())
        ));

        // 阶段 D：终锻目标（满级精锻 + 全件可承载词条里取边际收益最高者）
        let mut final_pool: Vec<i64> = Vec::new();
        for roll in spec.rolls.iter().filter(|roll| roll.source != "base") {
            if final_pool.contains(&roll.affix_id) {
                continue;
            }
            let carries = data
                .affix(roll.affix_id)
                .is_some_and(|affix| has_func(affix, "maxAffixUpdateFunc"));
            if carries {
                final_pool.push(roll.affix_id);
            }
        }
        let final_candidates: Vec<ItemSpec> = final_pool
            .iter()
            .map(|affix_id| {
                let mut candidate = spec.clone();
                candidate.final_affix_id = Some(*affix_id);
                candidate
            })
            .collect();
        let (final_damage, final_survival) =
            self.evaluate_marginal(slot_id, slot_type, others, &spec, &final_candidates);
        if let Some(index) = best_damage_or_survival(&final_damage, &final_survival) {
            spec.final_affix_id = Some(final_pool[index]);
        }
        log.push(format!(
            "{}：终锻 {}",
            slot_label(self.labels, slot_id, slot_type),
            spec.final_affix_id
                .map(|id| self.labels.affix(id))
                .unwrap_or_else(|| "无".to_string())
        ));

        // 阶段 E：宝石（逐孔选边际收益最高者；槽型 8-11 无孔）
        let gem_count = max_inlay_count(data, slot_type);
        let all_gems = gem_options(data, slot_type);
        let dead = self.dead_keys.borrow();
        let filtered_gems: Vec<i64> = all_gems
            .iter()
            .copied()
            .filter(|gem_id| !gem_is_dead(data, *gem_id, slot_type, &dead))
            .collect();
        drop(dead);
        // 全部宝石都被判定无贡献时保留全量，保证「仍按要求镶嵌」
        let gems = if filtered_gems.is_empty() {
            all_gems
        } else {
            filtered_gems
        };
        let mut chosen_gems: Vec<i64> = Vec::new();
        // 宝石相关性剪枝：首孔保留对伤害 / 生存有正贡献的宝石，后续孔只评估这些
        let mut gem_relevant: Option<HashSet<i64>> = None;
        if gem_count > 0 && !gems.is_empty() {
            for _ in 0..gem_count {
                let active_gems: Vec<i64> = gems
                    .iter()
                    .copied()
                    .filter(|gem_id| gem_relevant.as_ref().is_none_or(|set| set.contains(gem_id)))
                    .collect();
                if active_gems.is_empty() {
                    break;
                }
                let candidates: Vec<ItemSpec> = active_gems
                    .iter()
                    .map(|gem_id| {
                        let mut candidate = spec.clone();
                        candidate.gems = chosen_gems
                            .iter()
                            .copied()
                            .chain(std::iter::once(*gem_id))
                            .collect();
                        candidate
                    })
                    .collect();
                let mut base_spec = spec.clone();
                base_spec.gems = chosen_gems.clone();
                let (damage, survival) =
                    self.evaluate_marginal(slot_id, slot_type, others, &base_spec, &candidates);
                // 按当前主目标排序取前 K 颗宝石，另一维度的正收益宝石同样保留
                // （主目标耗尽后要能回退），后续孔只复评这些（同一宝石可重复镶嵌）
                let keep = beam_keep(&damage, &survival, GEM_BEAM, |index| active_gems[index]);
                if !keep.is_empty() {
                    gem_relevant = Some(keep);
                }
                // 镶嵌是用户显式要求：伤害正收益优先，否则生存评分最高，最后退回任意有限值
                let picked = best_positive(&damage)
                    .or_else(|| best_finite(&survival))
                    .or_else(|| best_finite(&damage));
                let Some(index) = picked else { break };
                chosen_gems.push(active_gems[index]);
            }
            spec.gems = chosen_gems;
        }
        log.push(format!(
            "{}：宝石 {}",
            slot_label(self.labels, slot_id, slot_type),
            self.labels.gem_list(&spec.gems)
        ));

        // 阶段 F：按最终词条组强制重估暗金底子。底子专属效果的价值随本件词条缩放
        // （威力喂养团队光环的泽被万物护符、耐久/范围/效益转化系列），裸底子阶段的比较
        // 结构性低估这类暗金——彼时本件词条尚未生成，必须把成型词条组带回来重比一次。
        let unique_ids: Vec<i64> = data
            .unique_equip_records()
            .iter()
            .filter(|equip| {
                equip.num("slot").map(js_round).map(|value| value as i64) == Some(slot_type)
            })
            .filter_map(|equip| equip.id("id"))
            .collect();
        if !unique_ids.is_empty() {
            let mut rebase_candidates: Vec<ItemSpec> = vec![{
                let mut normal = spec.clone();
                normal.unique_id = None;
                normal
            }];
            for unique_id in &unique_ids {
                let mut candidate = spec.clone();
                candidate.unique_id = Some(*unique_id);
                rebase_candidates.push(candidate);
            }
            // 当前底子在候选里的位置：普通 = 0，暗金 = 1 + 目录序
            let current_index = match spec.unique_id {
                None => 0,
                Some(unique_id) => {
                    1 + unique_ids
                        .iter()
                        .position(|id| *id == unique_id)
                        .unwrap_or(0)
                }
            };
            let (rebase_damage, rebase_survival) = self.evaluate_with_survival(
                slot_id,
                others,
                &rebase_candidates
                    .iter()
                    .map(|candidate| Some(item_json(data, slot_type, candidate)))
                    .collect::<Vec<_>>(),
            );
            let best_index = pick_base(&rebase_damage, &rebase_survival);
            if best_index != current_index {
                let previous = spec.unique_id;
                spec.unique_id = rebase_candidates[best_index].unique_id;
                log.push(format!(
                    "{}：重估底子 {} → {}",
                    slot_label(self.labels, slot_id, slot_type),
                    match previous {
                        Some(unique_id) => format!("暗金 {}", self.labels.unique(unique_id)),
                        None => "普通".to_string(),
                    },
                    match spec.unique_id {
                        Some(unique_id) => format!("暗金 {}", self.labels.unique(unique_id)),
                        None => "普通".to_string(),
                    }
                ));
            }
        }

        if survival_used {
            log.push(format!(
                "{}：无伤害收益，按有效生命 / 生命回复优先",
                slot_label(self.labels, slot_id, slot_type)
            ));
        }
        spec
    }

    /// 单侧整套生成 + 一次全槽回溯。
    fn generate_side(
        &self,
        slot_ids: &[i64],
        baseline: Vec<Value>,
        log: &mut LogSink,
    ) -> Vec<Value> {
        let mut gear = sort_group(baseline);
        let mut specs: BTreeMap<i64, ItemSpec> = BTreeMap::new();
        for slot_id in slot_ids {
            let slot_type = slot_type_of(*slot_id);
            if slot_type == 0 {
                continue;
            }
            let others = group_without(&gear, *slot_id);
            let spec = self.generate_slot(*slot_id, slot_type, &others, log);
            gear = group_with_item(&others, *slot_id, item_json(self.data, slot_type, &spec));
            specs.insert(*slot_id, spec);
        }
        // 回溯：以最终整套为基准，重新生成一次每槽（稀释后的边际收益可能改变最优选）
        log.push("回溯复核：按最终装备组重新评估各槽选择".to_string());
        for slot_id in slot_ids {
            let slot_type = slot_type_of(*slot_id);
            if slot_type == 0 {
                continue;
            }
            let Some(current_spec) = specs.get(slot_id) else {
                continue;
            };
            let others = group_without(&gear, *slot_id);
            let candidate = self.generate_slot(*slot_id, slot_type, &others, log);
            let pair = [
                Some(item_json(self.data, slot_type, current_spec)),
                Some(item_json(self.data, slot_type, &candidate)),
            ];
            let (damage, survival) = self.evaluate_with_survival(*slot_id, &others, &pair);
            let current_damage = damage.first().copied().unwrap_or(f64::NEG_INFINITY);
            let candidate_damage = damage.get(1).copied().unwrap_or(f64::NEG_INFINITY);
            // 伤害有差异按伤害；命中 epsilon 时按生存评分（无收益装备的替代目标）
            let better = if candidate_damage > current_damage + EPS {
                true
            } else if current_damage > candidate_damage + EPS {
                false
            } else {
                survival.get(1).copied().unwrap_or(f64::NEG_INFINITY)
                    > survival.first().copied().unwrap_or(f64::NEG_INFINITY) + EPS
            };
            if better {
                gear = group_with_item(
                    &others,
                    *slot_id,
                    item_json(self.data, slot_type, &candidate),
                );
                specs.insert(*slot_id, candidate);
            }
        }
        slot_ids
            .iter()
            .filter_map(|slot_id| specs.get(slot_id).map(|spec| choice_json(*slot_id, spec)))
            .collect()
    }
}

/// 生成全部参与侧装备。
pub fn autogear(tables: &BuildTables, request: &AutogearRequest) -> Result<AutogearResult, String> {
    let data = tables
        .transcend
        .as_ref()
        .ok_or_else(|| "缺少升华装备数据（dnaseasonequip）".to_string())?;
    if !request.settings.transcend_enabled() {
        return Err("未启用升华".to_string());
    }
    let mut groups = BTreeMap::new();
    let mut log = LogSink::default();
    for side in &request.sides {
        log.push(format!(
            "开始生成 {} 装备（{} 槽）",
            side_label(side.side),
            side.slot_ids.len()
        ));
        let deriver = PayloadDeriver::new(tables, request.char_id, &request.settings)
            .ok_or_else(|| "无法派生升华载荷（缺少 transcend 配置或数据表）".to_string())?;
        let probe_char_id = crate::models::normalize_team_char_id(Some(side.owner_char_id));
        let probe_element = probe_char_id
            .and_then(|id| tables.chars.get(&id))
            .map(|record| record.text("属性"))
            .filter(|element| !element.is_empty());
        let search = SideSearch {
            tables,
            data,
            settings: &request.settings,
            char_id: request.char_id,
            owner_char_id: side.owner_char_id,
            side: side.side,
            target_sides: &request.target_sides,
            deriver: RefCell::new(deriver),
            dead_keys: RefCell::new(HashSet::new()),
            probe_char_id,
            probe_element,
            labels: &request.labels,
        };
        let entries = search.generate_side(&side.slot_ids, side.baseline.clone(), &mut log);
        groups.insert(side.side.as_str(), entries);
        log.push(format!("完成 {} 装备生成", side_label(side.side)));
    }
    Ok(AutogearResult {
        groups,
        log: log.into_lines(),
    })
}
