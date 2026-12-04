//! 升华原始配置 → wasm 载荷的 Rust 解析（TS `collectTranscendEffects` 的下沉实现）。
//!
//! 背景：web 请求由 TS 生成 `transcendEffects` 载荷；SDK 直接吃线上 `charSettings`，
//! 其中只有原始 `transcend` 配置。缺载荷时本模块按数据表（`dnaseasonequip.data` /
//! `dnaseasonprogress.data` / `transcendbuff.data`）重建与 TS 同口径的合成 BUFF 与技能替换，
//! 供 `BuildContext` 走标准属性管线。
//!
//! 只覆盖计算需要的部分：装备槽型 / 词缀数值 / 天赋 / 专属手写映射 / 队友限定 BUFF；
//! 展示快照、告警文案、编辑语义不在这里出现。

use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::{Map, Value};

use crate::config::{
    CharSettings, TranscendBuff, TranscendEffectSet, TranscendPayload, TranscendSkillReplacement,
};
use crate::record::Record;
use crate::tables::BuildTables;

/// 装备位 → 槽型（与 TS `SLOT_INDEX_TO_TYPE` 同口径）。
const SLOT_INDEX_TO_TYPE: [i64; 17] = [0, 1, 2, 3, 4, 5, 6, 7, 7, 8, 9, 10, 11, 8, 9, 10, 11];
const SLOT_MIN: i64 = 1;
const SLOT_MAX: i64 = 16;
const SLOT_TYPE_MIN: i64 = 1;
const SLOT_TYPE_MAX: i64 = 11;
const MASTERWORK_MAX: i64 = 10;
/// 单件随机词缀上限（不含基础 / 专属 / 淬炼）
const MAX_AFFIXES_PER_SLOT: usize = 4;

const SKILL_LEVEL_ATTR_KEYS: [&str; 3] = ["E技能等级", "Q技能等级", "P技能等级"];
const SKILL_TYPE_INDEX: [(&str, usize); 3] = [("Skill1", 0), ("Skill2", 1), ("Passive", 2)];

const ELEMENT_NAMES: [(&str, &str); 6] = [
    ("Fire", "火"),
    ("Water", "水"),
    ("Thunder", "雷"),
    ("Wind", "风"),
    ("Light", "光"),
    ("Dark", "暗"),
];
const ELEMENT_NAMES_CN: [&str; 6] = ["火", "水", "雷", "风", "光", "暗"];
const ELEMENT_DAMAGE_ATTRS: [&str; 6] = [
    "火属性增伤",
    "水属性增伤",
    "雷属性增伤",
    "风属性增伤",
    "光属性增伤",
    "暗属性增伤",
];
const ELEMENT_CHASE_ATTRS: [&str; 6] = [
    "火属性追伤",
    "水属性追伤",
    "雷属性追伤",
    "风属性追伤",
    "光属性追伤",
    "暗属性追伤",
];
const ELEMENT_WEAKNESS_ATTRS: [&str; 6] = [
    "火属性弱点",
    "水属性弱点",
    "雷属性弱点",
    "风属性弱点",
    "光属性弱点",
    "暗属性弱点",
];
const SELF_ADDITIONAL_DAMAGE_KEY: &str = "自属性追伤";

const WEAPON_SCOPE_PREFIX: [(&str, &str); 4] = [
    ("CMelee", "普通近战"),
    ("CRanged", "普通远程"),
    ("UMelee", "同律近战"),
    ("URanged", "同律远程"),
];
const WEAPON_ATTR_SUFFIX: [(&str, &str); 4] = [
    ("WeaponATKModifierRate", "攻击"),
    ("WeaponCRIModifierRate", "暴击"),
    ("WeaponCRDModifierRate", "暴伤"),
    ("TriggerProbModifierRate", "触发"),
];
const BASE_ATTR_KEYS: [(&str, &str); 12] = [
    ("ATK", "攻击"),
    ("MaxHp", "生命"),
    ("MaxES", "护盾"),
    ("DEF", "防御"),
    ("MaxSp", "神智"),
    ("SkillIntensity", "技能威力"),
    ("SkillEfficiency", "技能效益"),
    ("SkillSustain", "技能耐久"),
    ("SkillRange", "技能范围"),
    ("StrongValue", "昂扬"),
    ("EnmityValue", "背水"),
    ("HyperTriggerRate", "充盈威力"),
];
const DAMAGE_RATE_KEYS: [(&str, &str); 7] = [
    ("DamageRate_Melee_Normal", "近战增伤"),
    ("DamageRate_Ranged_Normal", "远程增伤"),
    ("DamageRate_Skill_Normal", "技能伤害"),
    ("DamageRate_Summon_Normal", "召唤物伤害"),
    ("DamageRate_Almighty", "属性穿透"),
    ("DamageRate_NoTag_S0DamageRate", "赛季增伤"),
    ("DamageRate", "增伤"),
];
const RATE_ZONE_ATTR_KEYS: [(&str, &str); 2] =
    [("S0DamageRate", "赛季增伤"), ("Almighty", "属性穿透")];
const RATE_ZONE_OVERRIDABLE_ATTRS: [&str; 4] = ["增伤", "属性穿透", "赛季增伤", "DamageRate"];
const DISPLAY_ONLY_ATTRS: [(&str, &str); 3] = [
    ("HpRecoverValue", "生命回复"),
    ("HpRecoverValueModifierRate", "生命恢复增幅"),
    ("WalkSpeedModifier", "移动速度"),
];
/// 规范名集合（TS `CANONICAL_ATTR_KEYS` 的静态部分；武器作用域组合在 `is_canonical` 中补）。
const CANONICAL_ATTRS: [&str; 31] = [
    "攻击",
    "生命",
    "护盾",
    "防御",
    "神智",
    "技能威力",
    "技能效益",
    "技能耐久",
    "技能范围",
    "昂扬",
    "背水",
    "充盈威力",
    "神智回复",
    "全属性弱点",
    "近战增伤",
    "远程增伤",
    "技能伤害",
    "召唤物伤害",
    "属性穿透",
    "赛季增伤",
    "增伤",
    "火属性增伤",
    "水属性增伤",
    "雷属性增伤",
    "风属性增伤",
    "光属性增伤",
    "暗属性增伤",
    "火属性弱点",
    "水属性弱点",
    "雷属性弱点",
    "风属性弱点",
];

/// 原始配置解析所需的数据模块（仅 SDK 会话注入）。
#[derive(Debug, Clone, Default)]
pub struct TranscendData {
    affixes: HashMap<i64, Record>,
    slots: HashMap<i64, Record>,
    inlays: Vec<Record>,
    unique_equips: Vec<Record>,
    /// 词缀档位表（`affixLevels`：power → plans[].minRollLevel / maxRollLevel），自动配装 roll 上限用。
    affix_levels: Vec<Record>,
    talents: HashMap<i64, Record>,
    stage_ids: HashSet<i64>,
    buffs: HashMap<String, Record>,
    unique_map: HashMap<i64, Value>,
}

impl TranscendData {
    /// 从三个数据模块解析；缺词条 / 槽位表时返回 None（保持「缺少载荷」错误）。
    pub fn parse(
        equip: Option<&Value>,
        progress: Option<&Value>,
        buff: Option<&Value>,
    ) -> Option<Self> {
        let equip = equip?.as_object()?;
        let mut data = Self::default();
        for item in equip
            .get("affixes")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let record = Record::from_value(item);
            if let Some(id) = record.id("id") {
                data.affixes.insert(id, record);
            }
        }
        for item in equip
            .get("slots")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            let record = Record::from_value(item);
            if let Some(id) = record.id("id") {
                data.slots.insert(id, record);
            }
        }
        for item in equip
            .get("inlays")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            data.inlays.push(Record::from_value(item));
        }
        for item in equip
            .get("uniqueEquips")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            data.unique_equips.push(Record::from_value(item));
        }
        for item in equip
            .get("affixLevels")
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
        {
            data.affix_levels.push(Record::from_value(item));
        }
        if let Some(progress) = progress.and_then(Value::as_object) {
            for item in progress
                .get("talents")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let record = Record::from_value(item);
                if let Some(id) = record.id("id") {
                    data.talents.insert(id, record);
                }
            }
            for item in progress
                .get("stages")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                if let Some(id) = Record::from_value(item).id("id") {
                    data.stage_ids.insert(id);
                }
            }
        }
        if let Some(buff) = buff.and_then(Value::as_object) {
            for item in buff
                .get("TRANSCEND_BUFFS")
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
            {
                let record = Record::from_value(item);
                let name = record.text("名称");
                if !name.is_empty() {
                    data.buffs.insert(name, record);
                }
            }
            if let Some(map) = buff.get("UNIQUE_AFFIX_MAP").and_then(Value::as_object) {
                for (key, value) in map {
                    if let Ok(id) = key.parse::<i64>() {
                        data.unique_map.insert(id, value.clone());
                    }
                }
            }
        }
        if data.affixes.is_empty() || data.slots.is_empty() {
            return None;
        }
        Some(data)
    }

    fn slot(&self, slot_type: i64) -> Option<&Record> {
        self.slots.get(&slot_type)
    }

    /// 词条记录（自动配装候选用）。
    pub(crate) fn affix(&self, id: i64) -> Option<&Record> {
        self.affixes.get(&id)
    }

    /// 全部词条记录（随机池复算用；调用方自行按 id 排序保证确定性）。
    pub(crate) fn affix_values(&self) -> impl Iterator<Item = &Record> {
        self.affixes.values()
    }

    /// 槽型记录（`baseAffixId` / `maxInlayCount` / `temperAffixPoolIds`）。
    pub(crate) fn slot_record(&self, slot_type: i64) -> Option<&Record> {
        self.slot(slot_type)
    }

    /// 镶嵌物记录。
    pub(crate) fn inlay_records(&self) -> &[Record] {
        &self.inlays
    }

    /// 唯一装记录（`slot` / `id` / `affixId`）。
    pub(crate) fn unique_equip_records(&self) -> &[Record] {
        &self.unique_equips
    }

    /// 词缀档位记录（`power` → `plans`）。
    pub(crate) fn affix_level_records(&self) -> &[Record] {
        &self.affix_levels
    }

    fn slot_name(&self, slot_type: i64) -> String {
        self.slot(slot_type)
            .map(|slot| slot.text("name"))
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| format!("槽型{slot_type}"))
    }
}

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

pub(crate) fn finite(value: Option<f64>) -> Option<f64> {
    value.filter(|value| value.is_finite())
}

fn num(value: &Value) -> Option<f64> {
    value.as_f64()
}

fn obj(value: &Value) -> Option<&Map<String, Value>> {
    value.as_object()
}

fn arr(value: &Value) -> &[Value] {
    value.as_array().map(Vec::as_slice).unwrap_or(&[])
}

fn positive_id(value: &Value) -> Option<i64> {
    let raw = num(value)?;
    let id = js_round(raw);
    (id.is_finite() && id > 0.0).then_some(id as i64)
}

fn finite_round(value: Option<f64>) -> Option<i64> {
    let value = finite(value)?;
    let rounded = js_round(value);
    rounded.is_finite().then_some(rounded as i64)
}

fn text_of<'a>(value: &'a Value, key: &str) -> Option<&'a str> {
    value.get(key).and_then(Value::as_str)
}

fn element_of_en(value: &str) -> Option<&'static str> {
    ELEMENT_NAMES
        .iter()
        .find(|(key, _)| *key == value)
        .map(|(_, name)| *name)
}

fn element_cn(value: &str) -> Option<&'static str> {
    ELEMENT_NAMES
        .iter()
        .find(|(_, name)| *name == value)
        .map(|(_, name)| *name)
}

/// 从元数据恢复元素：`element` → `elementType` → `type`。
fn element_from_meta(meta: Option<&Map<String, Value>>) -> Option<String> {
    let meta = meta?;
    for key in ["element", "elementType", "type"] {
        let Some(raw) = meta.get(key).and_then(Value::as_str) else {
            continue;
        };
        if let Some(element) = element_of_en(raw).or_else(|| element_cn(raw)) {
            return Some(element.to_string());
        }
    }
    None
}

/// 对象按键排序（JS 整数键按数值升序枚举；serde_json 默认 BTreeMap 下键序是字典序）。
fn sorted_numeric_entries(map: &Map<String, Value>) -> Vec<(i64, &Value)> {
    let mut entries: Vec<(i64, &Value)> = map
        .iter()
        .filter_map(|(key, value)| Some((key.parse::<i64>().ok()?, value)))
        .collect();
    entries.sort_by_key(|(key, _)| *key);
    entries
}

// ---------------------------------------------------------------------------
// 属性映射
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Default)]
struct Mapping {
    key: Option<String>,
    element: Option<String>,
    negate: bool,
}

impl Mapping {
    fn exact(key: &str) -> Self {
        Self {
            key: Some(key.to_string()),
            ..Default::default()
        }
    }

    fn with_element(key: &str, element: Option<String>) -> Self {
        Self {
            key: Some(key.to_string()),
            element,
            negate: false,
        }
    }

    fn unmapped() -> Self {
        Self::default()
    }
}

fn is_canonical(attr: &str) -> bool {
    if CANONICAL_ATTRS.contains(&attr) || ELEMENT_CHASE_ATTRS.contains(&attr) {
        return true;
    }
    if ELEMENT_WEAKNESS_ATTRS.contains(&attr) {
        return true;
    }
    for (_, key) in BASE_ATTR_KEYS {
        if key == attr {
            return true;
        }
    }
    for (_, key) in DAMAGE_RATE_KEYS {
        if key == attr {
            return true;
        }
    }
    if ELEMENT_DAMAGE_ATTRS.contains(&attr) {
        return true;
    }
    for (_, key) in RATE_ZONE_ATTR_KEYS {
        if key == attr {
            return true;
        }
    }
    if SKILL_LEVEL_ATTR_KEYS.contains(&attr) {
        return true;
    }
    for (_, prefix) in WEAPON_SCOPE_PREFIX {
        for (_, suffix) in WEAPON_ATTR_SUFFIX {
            if format!("{prefix}{suffix}") == attr {
                return true;
            }
        }
    }
    false
}

/// 把上游属性映射到 CharBuild 属性键（TS `mapTranscendAttr` 的计算相关子集）。
fn map_attr(attr: &str, meta: Option<&Map<String, Value>>) -> Mapping {
    // rateZone：已知分区只覆盖纯伤害率属性；其余忽略分区声明。
    if let Some(zone) = meta
        .and_then(|meta| meta.get("rateZone"))
        .and_then(Value::as_str)
    {
        if let Some((_, key)) = RATE_ZONE_ATTR_KEYS.iter().find(|(name, _)| *name == zone) {
            if RATE_ZONE_OVERRIDABLE_ATTRS.contains(&attr) {
                return Mapping::exact(key);
            }
        }
    }
    if let Some((_, key)) = DISPLAY_ONLY_ATTRS.iter().find(|(name, _)| *name == attr) {
        return Mapping::exact(key);
    }
    if attr == "减伤" || attr == "DamagedRate" {
        return Mapping {
            key: Some("减伤".to_string()),
            element: None,
            negate: true,
        };
    }
    if attr == "元素增伤" {
        // 旧数据折叠形态：`<Element>DamageRate` 的字面值 + element 元数据，迁回 `<元素>属性增伤`
        let Some(element) = element_from_meta(meta) else {
            return Mapping::unmapped();
        };
        return Mapping::with_element(&format!("{element}属性增伤"), Some(element));
    }
    if attr == "追加伤害" {
        let Some(element) = element_from_meta(meta) else {
            return Mapping::exact(SELF_ADDITIONAL_DAMAGE_KEY);
        };
        return Mapping::with_element(&format!("{element}属性追伤"), Some(element));
    }
    if let Some(index) = ELEMENT_DAMAGE_ATTRS.iter().position(|key| *key == attr) {
        return Mapping::with_element(attr, Some(ELEMENT_NAMES_CN[index].to_string()));
    }
    if ELEMENT_CHASE_ATTRS.contains(&attr) {
        return Mapping::exact(attr);
    }
    if let Some(element) = attr.strip_suffix("属性攻击") {
        if ELEMENT_NAMES_CN.contains(&element) {
            return Mapping::with_element(attr, Some(element.to_string()));
        }
    }
    if is_canonical(attr) {
        return Mapping::exact(attr);
    }
    if let Some((_, key)) = BASE_ATTR_KEYS.iter().find(|(raw, _)| *raw == attr) {
        return Mapping::exact(key);
    }
    if let Some((_, key)) = DAMAGE_RATE_KEYS.iter().find(|(raw, _)| *raw == attr) {
        return Mapping::exact(key);
    }
    if let Some((_, suffix)) = WEAPON_ATTR_SUFFIX.iter().find(|(raw, _)| *raw == attr) {
        let scope = attr.split('_').nth(1);
        if let Some(scope) = scope {
            if let Some((_, prefix)) = WEAPON_SCOPE_PREFIX.iter().find(|(raw, _)| *raw == scope) {
                return Mapping::exact(&format!("{prefix}{suffix}"));
            }
        }
        return Mapping::unmapped();
    }
    for (raw, suffix) in WEAPON_ATTR_SUFFIX {
        let Some(scope) = attr.strip_prefix(&format!("{raw}_")) else {
            continue;
        };
        if let Some((_, prefix)) = WEAPON_SCOPE_PREFIX.iter().find(|(key, _)| *key == scope) {
            return Mapping::exact(&format!("{prefix}{suffix}"));
        }
        return Mapping::unmapped();
    }
    if let Some(element) = attr.strip_prefix("ATK_").and_then(element_of_en) {
        return Mapping::with_element(&format!("{element}属性攻击"), Some(element.to_string()));
    }
    if let Some(element) = attr.strip_suffix("DamagedRate").and_then(element_of_en) {
        return Mapping::with_element(&format!("{element}属性弱点"), Some(element.to_string()));
    }
    if let Some(element) = attr.strip_suffix("DamageRate").and_then(element_of_en) {
        return Mapping::with_element(&format!("{element}属性增伤"), Some(element.to_string()));
    }
    if attr == "BonusDamage" || attr.starts_with("BonusDamage_") {
        let suffix = attr.strip_prefix("BonusDamage_").unwrap_or("");
        if let Some(element) = element_of_en(suffix) {
            return Mapping::with_element(&format!("{element}属性追伤"), Some(element.to_string()));
        }
        return Mapping::exact(SELF_ADDITIONAL_DAMAGE_KEY);
    }
    if attr == "SpRecoverValue" {
        return Mapping::exact("神智回复");
    }
    Mapping::unmapped()
}

// ---------------------------------------------------------------------------
// 配置解码 / 装备归一化
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct AffixRoll {
    affix_id: i64,
    roll_level: f64,
    masterwork_level: f64,
    ancient: bool,
    final_masterwork: bool,
    source: Option<String>,
}

#[derive(Debug, Clone, Default)]
struct CraftState {
    masterwork_level: f64,
    final_index: Option<usize>,
    tempering_index: Option<usize>,
    enchant_index: Option<usize>,
}

#[derive(Debug, Clone)]
struct GearItem {
    slot_id: i64,
    kind_unique: bool,
    slot_type: i64,
    affixes: Vec<AffixRoll>,
    unique_affix: Option<AffixRoll>,
    craft: CraftState,
    sockets: Vec<(i64, i64)>,
}

#[derive(Debug, Clone)]
enum GearEntry {
    Legacy { slot_id: i64, roll: AffixRoll },
    Item(GearItem),
}

#[derive(Debug, Clone, Default)]
struct DecodedTranscend {
    enabled: bool,
    talent_levels: Vec<(i64, f64)>,
    groups: [Vec<GearEntry>; 3],
}

fn slot_type_of(slot_id: i64) -> i64 {
    if (SLOT_MIN..=SLOT_MAX).contains(&slot_id) {
        SLOT_INDEX_TO_TYPE[slot_id as usize]
    } else {
        0
    }
}

fn group_of_slot(slot_id: i64) -> Option<usize> {
    match slot_id {
        1..=8 => Some(0),
        9..=12 => Some(1),
        13..=16 => Some(2),
        _ => None,
    }
}

fn side_name(side: usize) -> &'static str {
    match side {
        0 => "main",
        1 => "assist1",
        _ => "assist2",
    }
}

fn decode_affix_roll(value: &Value) -> Option<AffixRoll> {
    let object = obj(value)?;
    let affix_id = positive_id(object.get("affixId")?)?;
    Some(AffixRoll {
        affix_id,
        roll_level: finite_round(object.get("rollLevel").and_then(num)).unwrap_or(1) as f64,
        masterwork_level: finite_round(object.get("masterworkLevel").and_then(num)).unwrap_or(0)
            as f64,
        ancient: object
            .get("ancient")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        final_masterwork: object
            .get("finalMasterwork")
            .and_then(Value::as_bool)
            .unwrap_or(false),
        source: object
            .get("source")
            .and_then(Value::as_str)
            .filter(|source| {
                matches!(
                    *source,
                    "base" | "random" | "unique" | "tempering" | "enchant" | "unknown"
                )
            })
            .map(str::to_string),
    })
}

/// 解码一行 `[affixId, rollLevel?, ancient?]`（也接受对象）。
fn decode_affix_row(value: &Value) -> Option<AffixRoll> {
    if let Some(items) = value.as_array() {
        let affix_id = positive_id(items.first()?)?;
        let roll = finite_round(items.get(1).and_then(num)).unwrap_or(1) as f64;
        let ancient = matches!(items.get(2), Some(Value::Bool(true)))
            || items.get(2).and_then(num).is_some_and(|value| value == 1.0);
        return Some(AffixRoll {
            affix_id,
            roll_level: roll,
            masterwork_level: 0.0,
            ancient,
            final_masterwork: false,
            source: None,
        });
    }
    decode_affix_roll(value)
}

fn decode_affix_list(value: &Value) -> Vec<AffixRoll> {
    arr(value).iter().filter_map(decode_affix_row).collect()
}

fn decode_craft(value: &Value) -> Option<CraftState> {
    let object = obj(value)?;
    let index = |key: &str| {
        finite_round(object.get(key).and_then(num))
            .and_then(|index| (index >= 0).then_some(index as usize))
    };
    Some(CraftState {
        masterwork_level: finite_round(object.get("masterworkLevel").and_then(num)).unwrap_or(0)
            as f64,
        final_index: index("finalMasterworkAffixIndex"),
        tempering_index: index("temperingAffixIndex"),
        enchant_index: index("enchantAffixIndex"),
    })
}

fn decode_craft_row(value: &Value) -> Option<CraftState> {
    if let Some(items) = value.as_array() {
        let index = |position: usize| {
            items
                .get(position)
                .and_then(num)
                .filter(|value| value.is_finite() && *value >= 0.0)
                .map(|value| js_round(value) as usize)
        };
        return Some(CraftState {
            masterwork_level: finite_round(items.first().and_then(num)).unwrap_or(0) as f64,
            final_index: index(3),
            tempering_index: index(4),
            enchant_index: index(5),
        });
    }
    decode_craft(value)
}

fn decode_sockets(value: &Value) -> Vec<(i64, i64)> {
    let mut sockets: Vec<(i64, i64)> = Vec::new();
    for item in arr(value) {
        let (socket_index, gem_id) = if let Some(items) = item.as_array() {
            (items.first().and_then(num), items.get(1).and_then(num))
        } else if let Some(object) = obj(item) {
            (
                object.get("socketIndex").and_then(num),
                object.get("gemId").and_then(num),
            )
        } else {
            (None, None)
        };
        let (Some(socket_index), Some(gem_id)) = (socket_index, gem_id) else {
            continue;
        };
        let (socket_index, gem_id) = (js_round(socket_index), js_round(gem_id));
        if socket_index < 0.0 || gem_id <= 0.0 {
            continue;
        }
        if sockets
            .iter()
            .any(|(index, _)| *index == socket_index as i64)
        {
            continue;
        }
        sockets.push((socket_index as i64, gem_id as i64));
    }
    sockets.sort_by_key(|(index, _)| *index);
    sockets
}

/// 解码一行装备 `[slotId, kind, slotType, ...]`。
fn decode_item_row(value: &Value) -> Option<GearEntry> {
    let items = value.as_array()?;
    if items.len() < 3 {
        return None;
    }
    let slot_id = js_round(items[0].as_f64()?);
    if !(SLOT_MIN as f64..=SLOT_MAX as f64).contains(&slot_id) {
        return None;
    }
    let kind = items[1].as_f64()?;
    if kind != 0.0 && kind != 1.0 {
        return None;
    }
    let slot_type = js_round(items[2].as_f64()?);
    if !(SLOT_TYPE_MIN as f64..=SLOT_TYPE_MAX as f64).contains(&slot_type) {
        return None;
    }
    let slot_id = slot_id as i64;
    if slot_type as i64 != slot_type_of(slot_id) {
        return None;
    }
    let unique_id = items.get(3).and_then(positive_id);
    let unique_affix_id = items.get(9).and_then(positive_id);
    let affixes = items.get(10).map(decode_affix_list).unwrap_or_default();
    let craft = items.get(11).and_then(decode_craft_row).unwrap_or_default();
    let sockets = items.get(12).map(decode_sockets).unwrap_or_default();
    let unique_affix = if kind == 1.0 && unique_id.is_some() {
        unique_affix_id.map(|affix_id| AffixRoll {
            affix_id,
            roll_level: 1.0,
            masterwork_level: 0.0,
            ancient: false,
            final_masterwork: false,
            source: Some("unique".to_string()),
        })
    } else {
        None
    };
    Some(GearEntry::Item(GearItem {
        slot_id,
        kind_unique: unique_affix.is_some(),
        slot_type: slot_type as i64,
        affixes,
        unique_affix,
        craft,
        sockets,
    }))
}

/// 解码对象形状的单件装备 `{slotId, item}` 或物品本体。
fn decode_item_object(value: &Value) -> Option<GearEntry> {
    let object = obj(value)?;
    let slot_id = object.get("slotId").and_then(positive_id)?;
    if group_of_slot(slot_id).is_none() {
        return None;
    }
    let item = object.get("item").and_then(obj).unwrap_or(object);
    let kind_unique = item.get("kind").and_then(Value::as_str) == Some("unique");
    let slot_type = finite_round(item.get("slotType").and_then(num))?;
    if !(SLOT_TYPE_MIN..=SLOT_TYPE_MAX).contains(&slot_type) || slot_type != slot_type_of(slot_id) {
        return None;
    }
    let unique_affix = item.get("uniqueAffix").and_then(decode_affix_roll);
    let kind_unique = kind_unique && unique_affix.is_some();
    Some(GearEntry::Item(GearItem {
        slot_id,
        kind_unique,
        slot_type,
        affixes: item
            .get("affixes")
            .map(decode_affix_list)
            .unwrap_or_default(),
        unique_affix: kind_unique.then_some(unique_affix).flatten(),
        craft: item.get("craft").and_then(decode_craft).unwrap_or_default(),
        sockets: item.get("sockets").map(decode_sockets).unwrap_or_default(),
    }))
}

fn decode_group(value: &Value) -> Vec<GearEntry> {
    let mut entries = Vec::new();
    for raw in arr(value) {
        if raw.is_array() {
            if let Some(entry) = decode_item_row(raw) {
                entries.push(entry);
            }
            continue;
        }
        let Some(object) = obj(raw) else { continue };
        if object.contains_key("item")
            || (object.contains_key("slotId") && object.contains_key("slotType"))
        {
            if let Some(entry) = decode_item_object(raw) {
                entries.push(entry);
            }
            continue;
        }
        if object.contains_key("affixId") {
            let Some(slot_id) = object.get("slotId").and_then(positive_id) else {
                continue;
            };
            if group_of_slot(slot_id).is_none() {
                continue;
            }
            if let Some(roll) = decode_affix_roll(raw) {
                entries.push(GearEntry::Legacy { slot_id, roll });
            }
        }
    }
    entries
}

fn pick_variant<'a>(variants: &'a [Value], active: Option<&str>) -> Option<&'a Value> {
    if let Some(active) = active {
        if let Some(found) = variants
            .iter()
            .find(|variant| variant_id(variant) == Some(active))
        {
            return Some(found);
        }
    }
    variants.first()
}

fn variant_id(value: &Value) -> Option<&str> {
    if let Some(items) = value.as_array() {
        return items.first().and_then(Value::as_str);
    }
    value.get("id").and_then(Value::as_str)
}

fn variant_groups(value: &Value) -> [Value; 3] {
    if let Some(items) = value.as_array() {
        let get = |index: usize| items.get(index).cloned().unwrap_or(Value::Null);
        return [get(1), get(2), get(3)];
    }
    let get = |key: &str| value.get(key).cloned().unwrap_or(Value::Null);
    [get("mainGear"), get("assist1Gear"), get("assist2Gear")]
}

fn decode_active_groups(root: &Map<String, Value>) -> [Vec<GearEntry>; 3] {
    if let Some(variants) = root.get("gearVariants").and_then(Value::as_array) {
        if let Some(variant) = pick_variant(
            variants,
            root.get("activeGearVariant").and_then(Value::as_str),
        ) {
            let groups = variant_groups(variant);
            return [
                decode_group(&groups[0]),
                decode_group(&groups[1]),
                decode_group(&groups[2]),
            ];
        }
    }
    let get = |key: &str| root.get(key).cloned().unwrap_or(Value::Null);
    [
        decode_group(&get("mainGear")),
        decode_group(&get("assist1Gear")),
        decode_group(&get("assist2Gear")),
    ]
}

fn decode_transcend(raw: &Value, data: &TranscendData) -> DecodedTranscend {
    let Some(root) = obj(raw) else {
        return DecodedTranscend::default();
    };
    let enabled = matches!(root.get("enabled"), Some(Value::Bool(true)))
        || root
            .get("enabled")
            .and_then(num)
            .is_some_and(|value| value == 1.0);
    let groups = decode_active_groups(root);
    let talent_levels = match root.get("talentLevels").and_then(Value::as_array) {
        Some(items) => normalize_talent_levels(items, data),
        None => default_max_talents(data),
    };
    DecodedTranscend {
        enabled,
        talent_levels,
        groups,
    }
}

fn normalize_talent_levels(items: &[Value], data: &TranscendData) -> Vec<(i64, f64)> {
    let mut levels: BTreeMap<i64, f64> = BTreeMap::new();
    for item in items {
        let Some(pair) = item.as_array() else {
            continue;
        };
        let Some(id) = pair.first().and_then(num) else {
            continue;
        };
        let Some(level) = pair.get(1).and_then(num) else {
            continue;
        };
        let id = js_round(id) as i64;
        if id <= 0 || !level.is_finite() {
            continue;
        }
        let Some(talent) = data.talents.get(&id) else {
            continue;
        };
        let max_level = finite(talent.num("maxLevel"))
            .map(|value| js_round(value).max(1.0))
            .unwrap_or(1.0);
        levels.insert(id, js_round(level).clamp(1.0, max_level));
    }
    levels.into_iter().collect()
}

fn default_max_talents(data: &TranscendData) -> Vec<(i64, f64)> {
    let mut levels: Vec<(i64, f64)> = data
        .talents
        .iter()
        .filter_map(|(id, talent)| {
            let stage = finite(talent.num("stageId"))? as i64;
            if !data.stage_ids.contains(&stage) {
                return None;
            }
            let max_level = finite(talent.num("maxLevel")).unwrap_or(1.0);
            Some((*id, js_round(max_level).max(1.0)))
        })
        .collect();
    levels.sort_by_key(|(id, _)| *id);
    levels
}

// ---------------------------------------------------------------------------
// 装备展平
// ---------------------------------------------------------------------------

pub(crate) fn affix_total(record: &Record) -> f64 {
    finite(record.num("totalValueLevel"))
        .map(|value| js_round(value).max(1.0))
        .unwrap_or(1.0)
}

pub(crate) fn has_func(record: &Record, key: &str) -> bool {
    record.value(key).is_some_and(|value| !value.is_null())
}

fn normalize_roll(mut roll: AffixRoll, data: &TranscendData) -> Option<AffixRoll> {
    let record = data.affixes.get(&roll.affix_id)?;
    roll.roll_level = roll.roll_level.clamp(1.0, affix_total(record));
    roll.masterwork_level = roll.masterwork_level.clamp(0.0, MASTERWORK_MAX as f64);
    roll.ancient = roll.ancient && has_func(record, "ancientFunc");
    roll.final_masterwork = roll.final_masterwork && has_func(record, "maxAffixUpdateFunc");
    Some(roll)
}

fn base_affix_id(data: &TranscendData, slot_type: i64) -> Option<i64> {
    data.slot(slot_type)?.id("baseAffixId")
}

fn dedupe_class(source: Option<&str>) -> &'static str {
    if source == Some("tempering") {
        "tempering"
    } else {
        "other"
    }
}

fn with_source(mut roll: AffixRoll, base: Option<i64>, data: &TranscendData) -> AffixRoll {
    if base == Some(roll.affix_id) {
        roll.source = Some("base".to_string());
    } else if matches!(roll.source.as_deref(), Some("tempering") | Some("enchant")) {
        // 保留
    } else if data.affixes.contains_key(&roll.affix_id) {
        roll.source = Some("random".to_string());
    } else {
        roll.source = Some("unknown".to_string());
    }
    roll
}

/// 顺序数组去重 + 按「1 基础 + 1 淬炼 + 4 其他」裁剪（保持输入顺序）。
fn limit_affixes(
    rolls: Vec<AffixRoll>,
    base: Option<i64>,
    data: &TranscendData,
    hinted_tempering: Option<i64>,
) -> Vec<AffixRoll> {
    let sourced: Vec<AffixRoll> = rolls
        .into_iter()
        .map(|roll| with_source(roll, base, data))
        .collect();
    let mut deduped: Vec<AffixRoll> = Vec::new();
    let mut positions: HashMap<(String, i64), usize> = HashMap::new();
    for roll in sourced {
        let key = (
            dedupe_class(roll.source.as_deref()).to_string(),
            roll.affix_id,
        );
        if let Some(index) = positions.get(&key) {
            deduped[*index] = roll;
            continue;
        }
        positions.insert(key, deduped.len());
        deduped.push(roll);
    }
    let base_index = deduped
        .iter()
        .position(|roll| roll.source.as_deref() == Some("base"));
    let tempering: Vec<usize> = deduped
        .iter()
        .enumerate()
        .filter(|(_, roll)| roll.source.as_deref() == Some("tempering"))
        .map(|(index, _)| index)
        .collect();
    let tempering_index = hinted_tempering
        .and_then(|id| {
            tempering
                .iter()
                .copied()
                .find(|index| deduped[*index].affix_id == id)
        })
        .or_else(|| tempering.first().copied());
    let others: Vec<usize> = deduped
        .iter()
        .enumerate()
        .filter(|(_, roll)| !matches!(roll.source.as_deref(), Some("base") | Some("tempering")))
        .map(|(index, _)| index)
        .collect();
    let mut kept: HashSet<usize> = HashSet::new();
    if let Some(index) = base_index {
        kept.insert(index);
    }
    if let Some(index) = tempering_index {
        kept.insert(index);
    }
    for index in others.iter().take(MAX_AFFIXES_PER_SLOT) {
        kept.insert(*index);
    }
    deduped
        .into_iter()
        .enumerate()
        .filter_map(|(index, roll)| kept.contains(&index).then_some(roll))
        .collect()
}

fn find_roll_index(rolls: &[AffixRoll], id: i64, preferred: Option<&str>) -> Option<usize> {
    rolls
        .iter()
        .position(|roll| {
            roll.affix_id == id
                && preferred.map_or(true, |class| dedupe_class(roll.source.as_deref()) == class)
        })
        .or_else(|| rolls.iter().position(|roll| roll.affix_id == id))
}

fn normalize_item(mut item: GearItem, data: &TranscendData) -> Option<GearItem> {
    let base = base_affix_id(data, item.slot_type);
    let raw_affixes = item.affixes.clone();
    let hinted_tempering = item
        .craft
        .tempering_index
        .filter(|index| *index < raw_affixes.len())
        .map(|index| raw_affixes[index].affix_id);
    let unique_id = item.unique_affix.as_ref().map(|roll| roll.affix_id);
    let mut rolls: Vec<AffixRoll> = item
        .affixes
        .drain(..)
        .filter_map(|roll| normalize_roll(roll, data))
        .collect();
    if let Some(unique) = unique_id {
        rolls.retain(|roll| roll.affix_id != unique);
    }
    // craft 下标以原始词条数组为基准：指向的行先按淬炼类参与去重。
    if let Some(index) = item.craft.tempering_index {
        if let Some(target) = raw_affixes.get(index).map(|roll| roll.affix_id) {
            if let Some(roll) = rolls
                .iter_mut()
                .find(|roll| roll.affix_id == target && roll.source.is_none())
            {
                roll.source = Some("tempering".to_string());
            }
        }
    }
    let mut rolls = limit_affixes(rolls, base, data, hinted_tempering);
    let mut craft = item.craft.clone();
    craft.masterwork_level = craft.masterwork_level.clamp(0.0, MASTERWORK_MAX as f64);
    let raw_id_at = |index: usize| raw_affixes.get(index).map(|roll| roll.affix_id);
    let map_index = |raw: Option<usize>, preferred: Option<&str>| -> Option<usize> {
        let id = raw_id_at(raw?)?;
        if Some(id) == base || Some(id) == unique_id {
            return None;
        }
        find_roll_index(&rolls, id, preferred)
    };
    craft.final_index = map_index(craft.final_index, None).filter(|index| {
        let id = rolls[*index].affix_id;
        data.affixes
            .get(&id)
            .is_some_and(|affix| has_func(affix, "maxAffixUpdateFunc"))
            && craft.masterwork_level >= MASTERWORK_MAX as f64
    });
    craft.tempering_index = map_index(craft.tempering_index, Some("tempering"));
    craft.enchant_index = map_index(craft.enchant_index, Some("enchant"))
        .filter(|index| Some(*index) != craft.tempering_index);
    for (index, roll) in rolls.iter_mut().enumerate() {
        roll.masterwork_level = craft.masterwork_level;
        roll.final_masterwork = Some(index) == craft.final_index;
        if Some(roll.affix_id) == base {
            roll.source = Some("base".to_string());
        } else if Some(index) == craft.tempering_index {
            roll.source = Some("tempering".to_string());
        } else if Some(index) == craft.enchant_index {
            roll.source = Some("enchant".to_string());
        } else if matches!(
            roll.source.as_deref(),
            Some("tempering") | Some("enchant") | Some("unique")
        ) {
            roll.source = Some(if data.affixes.contains_key(&roll.affix_id) {
                "random".to_string()
            } else {
                "unknown".to_string()
            });
        }
    }
    let max_inlay = data
        .slot(item.slot_type)
        .and_then(|slot| slot.num("maxInlayCount"))
        .map(|value| js_round(value).max(0.0) as i64)
        .unwrap_or(0);
    item.sockets
        .retain(|(index, _)| *index >= 0 && *index < max_inlay);
    item.affixes = rolls;
    item.craft = craft;
    item.kind_unique = item.kind_unique && item.unique_affix.is_some();
    if !item.kind_unique {
        item.unique_affix = None;
    }
    Some(item)
}

fn craft_from_affixes(rolls: &[AffixRoll], data: &TranscendData) -> CraftState {
    let masterwork = rolls
        .iter()
        .map(|roll| roll.masterwork_level.clamp(0.0, MASTERWORK_MAX as f64))
        .fold(0.0, f64::max);
    let final_index = if masterwork >= MASTERWORK_MAX as f64 {
        rolls.iter().position(|roll| {
            roll.final_masterwork
                && data
                    .affixes
                    .get(&roll.affix_id)
                    .is_some_and(|affix| has_func(affix, "maxAffixUpdateFunc"))
        })
    } else {
        None
    };
    CraftState {
        masterwork_level: masterwork,
        final_index,
        tempering_index: rolls
            .iter()
            .position(|roll| roll.source.as_deref() == Some("tempering")),
        enchant_index: rolls
            .iter()
            .position(|roll| roll.source.as_deref() == Some("enchant")),
    }
}

fn migrate_legacy_group(slot_id: i64, entries: Vec<AffixRoll>, data: &TranscendData) -> GearItem {
    let slot_type = slot_type_of(slot_id);
    let base = base_affix_id(data, slot_type);
    let mut by_id: Vec<AffixRoll> = Vec::new();
    let mut positions: HashMap<i64, usize> = HashMap::new();
    for roll in entries {
        if let Some(index) = positions.get(&roll.affix_id) {
            by_id[*index] = roll;
        } else {
            positions.insert(roll.affix_id, by_id.len());
            by_id.push(roll);
        }
    }
    let mut unique_affix: Option<AffixRoll> = None;
    let mut remaining: Vec<AffixRoll> = Vec::new();
    for roll in by_id {
        let plan = data
            .affixes
            .get(&roll.affix_id)
            .and_then(|affix| affix.num("plan"));
        let has_candidate = plan == Some(4.0)
            && data.unique_equips.iter().any(|equip| {
                equip.id("affixId") == Some(roll.affix_id) && equip.id("slot") == Some(slot_type)
            });
        if unique_affix.is_none() && has_candidate {
            unique_affix = Some(AffixRoll {
                affix_id: roll.affix_id,
                roll_level: 1.0,
                masterwork_level: 0.0,
                ancient: false,
                final_masterwork: false,
                source: Some("unique".to_string()),
            });
            continue;
        }
        remaining.push(roll);
    }
    let mut affixes = limit_affixes(remaining, base, data, None);
    let craft = craft_from_affixes(&affixes, data);
    for roll in affixes.iter_mut() {
        roll.masterwork_level = craft.masterwork_level;
        roll.final_masterwork = false;
    }
    if let Some(index) = craft.final_index {
        if let Some(roll) = affixes.get_mut(index) {
            roll.final_masterwork = true;
        }
    }
    GearItem {
        slot_id,
        kind_unique: unique_affix.is_some(),
        slot_type,
        affixes,
        unique_affix,
        craft,
        sockets: Vec::new(),
    }
}

fn normalize_group(entries: Vec<GearEntry>, data: &TranscendData) -> Vec<GearItem> {
    let mut legacy_by_slot: BTreeMap<i64, Vec<AffixRoll>> = BTreeMap::new();
    let mut items: Vec<GearItem> = Vec::new();
    for entry in entries {
        match entry {
            GearEntry::Item(item) => items.push(item),
            GearEntry::Legacy { slot_id, roll } => {
                legacy_by_slot.entry(slot_id).or_default().push(roll);
            }
        }
    }
    let mut merged: BTreeMap<i64, GearItem> = BTreeMap::new();
    for (slot_id, rolls) in legacy_by_slot {
        merged.insert(slot_id, migrate_legacy_group(slot_id, rolls, data));
    }
    for item in items {
        merged.insert(item.slot_id, item);
    }
    let mut result: Vec<GearItem> = merged
        .into_values()
        .filter_map(|item| normalize_item(item, data))
        .collect();
    result.sort_by_key(|item| item.slot_id);
    result
}

#[derive(Debug, Clone)]
struct Entry {
    slot_id: i64,
    affix_id: i64,
    roll_level: f64,
    masterwork_level: f64,
    ancient: bool,
    final_masterwork: bool,
    source: Option<String>,
    socket_index: Option<i64>,
}

pub(crate) fn inlay_affix_id(data: &TranscendData, gem_id: i64, slot_type: i64) -> Option<i64> {
    let gem = data
        .inlays
        .iter()
        .find(|inlay| inlay.id("id") == Some(gem_id))?;
    let map = gem.obj("affixIdsBySlot").into_value();
    for (affix_id, slot_types) in sorted_numeric_entries(obj(&map)?) {
        if arr(slot_types)
            .iter()
            .filter_map(num)
            .any(|value| js_round(value) as i64 == slot_type)
        {
            return Some(affix_id);
        }
    }
    None
}

fn flatten_items(items: &[GearItem], data: &TranscendData) -> Vec<Entry> {
    let mut entries = Vec::new();
    for item in items {
        let craft = &item.craft;
        let mut push_roll = |roll: &AffixRoll,
                             craft_masterwork: Option<f64>,
                             final_masterwork: bool,
                             socket_index: Option<i64>| {
            entries.push(Entry {
                slot_id: item.slot_id,
                affix_id: roll.affix_id,
                roll_level: roll.roll_level,
                masterwork_level: craft_masterwork.unwrap_or(roll.masterwork_level),
                ancient: roll.ancient,
                final_masterwork,
                source: roll.source.clone(),
                socket_index,
            });
        };
        if let Some(unique) = &item.unique_affix {
            push_roll(unique, None, false, None);
        }
        for (index, roll) in item.affixes.iter().enumerate() {
            push_roll(
                roll,
                Some(craft.masterwork_level),
                Some(index) == craft.final_index,
                None,
            );
        }
        for (socket_index, gem_id) in &item.sockets {
            if let Some(affix_id) = inlay_affix_id(data, *gem_id, item.slot_type) {
                entries.push(Entry {
                    slot_id: item.slot_id,
                    affix_id,
                    roll_level: 1.0,
                    masterwork_level: 0.0,
                    ancient: false,
                    final_masterwork: false,
                    source: None,
                    socket_index: Some(*socket_index),
                });
            }
        }
    }
    entries
}

// ---------------------------------------------------------------------------
// 数值与技能字段
// ---------------------------------------------------------------------------

fn apply_func(value: f64, func: Option<&Value>) -> f64 {
    let Some(func) = func.and_then(Value::as_object) else {
        return value;
    };
    let multi = func.get("Multi").and_then(num).unwrap_or(1.0);
    let add = func.get("Add").and_then(num).unwrap_or(0.0);
    value * multi + add
}

fn compute_step_value(affix: &Record, roll_level: f64) -> f64 {
    let min = finite(affix.num("minValue")).unwrap_or(0.0);
    let max = finite(affix.num("maxValue")).unwrap_or(min);
    if min == max {
        return min;
    }
    let count = finite(affix.num("totalValueLevel"))
        .map(|value| js_round(value).max(1.0))
        .unwrap_or(1.0);
    let level = js_round(roll_level.max(1.0));
    if count == 1.0 || level > count {
        return if count == 1.0 { min } else { max };
    }
    min + (max - min) * (level - 1.0) / (count - 1.0)
}

fn resolve_affix_value(affix: &Record, entry: &Entry) -> f64 {
    let total = affix_total(affix);
    let roll_level = entry.roll_level.clamp(1.0, total);
    let masterwork = entry.masterwork_level.clamp(0.0, MASTERWORK_MAX as f64);
    let rolled = compute_step_value(affix, roll_level);
    let after_ancient = if entry.ancient {
        apply_func(
            finite(affix.num("maxValue")).unwrap_or(rolled),
            affix.value("ancientFunc"),
        )
    } else {
        rolled
    };
    let mut after_masterwork = after_ancient;
    for _ in 0..(masterwork as i64) {
        after_masterwork = apply_func(after_masterwork, affix.value("affixUpdatePerLvFunc"));
    }
    if entry.final_masterwork {
        if let Some(func) = affix
            .value("maxAffixUpdateFunc")
            .filter(|value| !value.is_null())
        {
            return apply_func(after_masterwork, Some(func));
        }
    }
    after_masterwork
}

struct SkillIndex(HashMap<i64, usize>);

impl SkillIndex {
    fn build(tables: &BuildTables) -> Self {
        let mut map = HashMap::new();
        fn walk(skills: &[Record], parent: Option<usize>, out: &mut HashMap<i64, usize>) {
            for (index, skill) in skills.iter().enumerate() {
                let slot = parent.unwrap_or(index);
                if let Some(id) = skill.id("id") {
                    if skill.text("类型") != "协战" {
                        out.insert(id, slot.min(2));
                    }
                }
                let children = skill.objs("子技能");
                if !children.is_empty() {
                    walk(&children, Some(slot), out);
                }
            }
        }
        for char in tables.chars.values() {
            walk(&char.objs("技能"), None, &mut map);
        }
        Self(map)
    }
}

fn skill_level_keys(affix: &Record, skill_index: &SkillIndex) -> Vec<String> {
    let add = affix.obj("addSkillLevel");
    if add.is_empty() {
        return Vec::new();
    }
    let mut indexes: Vec<usize> = Vec::new();
    for skill_type in add.texts("skillTypes") {
        if let Some((_, index)) = SKILL_TYPE_INDEX.iter().find(|(key, _)| *key == skill_type) {
            if !indexes.contains(index) {
                indexes.push(*index);
            }
        }
    }
    for skill_id in add.nums("skillIds") {
        if let Some(index) = skill_index.0.get(&(js_round(skill_id) as i64)) {
            if !indexes.contains(index) {
                indexes.push(*index);
            }
        }
    }
    indexes.sort_unstable();
    indexes
        .into_iter()
        .map(|index| SKILL_LEVEL_ATTR_KEYS[index].to_string())
        .collect()
}

/// 词条参与装配的普通属性键（自动配装相关性剪枝用）。
/// 专属 / 宝石词条（plan 4，带手写 BUFF / 技能替换）与技能等级词条返回 None，表示不参与剪枝。
pub(crate) fn affix_attr_keys(affix: &Record) -> Option<Vec<String>> {
    if affix.num("plan").unwrap_or(0.0) == 4.0 || !affix.obj("addSkillLevel").is_empty() {
        return None;
    }
    let mut keys = Vec::new();
    for entry in affix.objs("addAttrs") {
        let attr = entry.text("attr");
        if attr.is_empty() {
            continue;
        }
        if let Some(key) = map_attr(&attr, Some(entry.as_map())).key {
            keys.push(key);
        }
    }
    Some(keys)
}

/// 词条按 roll 参数产生的纯数值属性（自动配装差量探针用）。
///
/// 与 `resolve_gear_effects` 的 `addAttrs` 合成同口径（元素过滤 / 取反 / 聚合）。
/// 专属 / 宝石手写效果、技能替换、技能等级词条返回 `None`：这些会改变装配结构，
/// 调用方必须回退完整重建。
pub(crate) fn affix_probe_attrs(
    data: &TranscendData,
    affix_id: i64,
    roll_level: f64,
    masterwork_level: f64,
    ancient: bool,
    final_masterwork: bool,
    char_id: Option<i64>,
    element: Option<&str>,
) -> Option<Vec<(String, f64)>> {
    let affix = data.affixes.get(&affix_id)?;
    if !affix.obj("addSkillLevel").is_empty() {
        return None;
    }
    if affix
        .value("skillReplacements")
        .and_then(Value::as_object)
        .is_some_and(|map| !map.is_empty())
    {
        return None;
    }
    if matches!(affix_id, 310201 | 2040601) {
        return None;
    }
    if affix.num("plan").unwrap_or(1.0) == 4.0
        && (data.unique_map.contains_key(&affix_id)
            || data
                .unique_equips
                .iter()
                .any(|equip| equip.id("affixId") == Some(affix_id)))
    {
        return None;
    }
    let char_ids = affix.nums("charIds");
    if !char_ids.is_empty() && char_id.is_some_and(|id| !char_ids.contains(&(id as f64))) {
        return Some(Vec::new());
    }
    let entry = Entry {
        slot_id: 0,
        affix_id,
        roll_level,
        masterwork_level,
        ancient,
        final_masterwork,
        source: None,
        socket_index: None,
    };
    let value = resolve_affix_value(affix, &entry);
    let mut attrs: BTreeMap<String, f64> = BTreeMap::new();
    for attr_entry in &affix.objs("addAttrs") {
        let attr = attr_entry.text("attr");
        if attr.is_empty() {
            continue;
        }
        let mapping = map_attr(&attr, Some(attr_entry.as_map()));
        let Some(key) = mapping.key else { continue };
        if let Some(mapping_element) = mapping.element.as_deref() {
            if element.is_some_and(|element| element != mapping_element) {
                continue;
            }
        }
        if mapping.negate && value > 0.0 {
            continue;
        }
        // 技能等级会触发角色 / 同律武器二次装配，不属于纯数值探针
        if SKILL_LEVEL_ATTR_KEYS.contains(&key.as_str()) {
            return None;
        }
        let raw = if mapping.negate && value < 0.0 {
            -value
        } else {
            value
        };
        *attrs.entry(key).or_insert(0.0) += raw;
    }
    Some(attrs.into_iter().collect())
}

fn affix_attr_entries(affix: &Record, skill_index: &SkillIndex) -> Vec<Value> {    let mut entries: Vec<Value> = affix
        .objs("addAttrs")
        .into_iter()
        .map(|attr| attr.into_value())
        .collect();
    let mut keys: HashSet<String> = entries
        .iter()
        .filter_map(|entry| text_of(entry, "attr").map(str::to_string))
        .collect();
    for key in skill_level_keys(affix, skill_index) {
        if keys.insert(key.clone()) {
            entries.push(serde_json::json!({"attr": key, "addType": "Value", "isPercent": false}));
        }
    }
    entries
}

// ---------------------------------------------------------------------------
// 效果解析
// ---------------------------------------------------------------------------

#[derive(Debug, Clone)]
struct SourcedBuff {
    key: String,
    id: i64,
    effect_index: Option<usize>,
    data: Value,
    coverage: Option<f64>,
}

#[derive(Debug, Clone, Default)]
struct SideEffects {
    buffs: Vec<SourcedBuff>,
    skill_replacements: BTreeMap<i64, Value>,
}

fn effect_config_of(settings: &CharSettings, side: usize) -> &[(String, f64)] {
    match side {
        0 => &settings.effect_config,
        1 => settings
            .assist1
            .as_ref()
            .map(|assist| assist.effect_config.as_slice())
            .unwrap_or(&[]),
        _ => settings
            .assist2
            .as_ref()
            .map(|assist| assist.effect_config.as_slice())
            .unwrap_or(&[]),
    }
}

fn toggle_on(config: &[(String, f64)], affix_id: i64, index: usize) -> bool {
    let key = format!("t:g:{affix_id}:{index}");
    config
        .iter()
        .find(|(name, _)| *name == key)
        .map(|(_, value)| *value != 0.0)
        .unwrap_or(true)
}

fn buff_element_allowed(buff: &Record, element: Option<&str>) -> bool {
    let scope = buff.obj("条件").text("属性");
    scope.is_empty() || scope == "all" || element.is_none() || Some(scope.as_str()) == element
}

/// `条件` 子对象（直接读 Value，避免 `Record::from_value` 的深拷贝）。
fn buff_condition<'a>(data: &'a Value, key: &str) -> Option<&'a Value> {
    data.get("条件")?.get(key)
}

fn buff_team_scope_value(data: &Value) -> Option<&str> {
    buff_condition(data, "队友")
        .and_then(Value::as_str)
        .filter(|scope| !scope.is_empty())
}

fn buff_stack_single_value(data: &Value) -> bool {
    buff_condition(data, "叠加").and_then(Value::as_str) == Some("single")
}

fn buff_max_stacks_value(data: &Value) -> f64 {
    finite(buff_condition(data, "每源上限").and_then(Value::as_f64)).unwrap_or(1.0)
}

fn buff_element_allowed_value(data: &Value, element: Option<&str>) -> bool {
    let scope = buff_condition(data, "属性")
        .and_then(Value::as_str)
        .unwrap_or("");
    scope.is_empty() || scope == "all" || element.is_none() || Some(scope) == element
}

fn gear_buff_key(
    slot_id: i64,
    affix_id: i64,
    socket_index: Option<i64>,
    source: Option<&str>,
) -> String {
    format!(
        "gear:{slot_id}:{}:{affix_id}:{}",
        socket_index
            .map(|index| index.to_string())
            .unwrap_or_else(|| "-".to_string()),
        dedupe_class(source)
    )
}

/// 手写技能替换兜底（TS `TRANSCEND_SKILL_REPLACEMENTS`）。
fn manual_skill_replacement(affix_id: i64, source_id: i64) -> Option<Value> {
    match (affix_id, source_id) {
        (310201, 310201) => Some(serde_json::json!({
            "字段改写": { "伤害": { "值": 9.03552 } }
        })),
        (2040601, 2040601) => Some(serde_json::json!({ "保留源字段": true })),
        _ => None,
    }
}

fn merge_skill_replacement(
    affix_id: i64,
    source_id: i64,
    exported: Option<&Value>,
) -> Option<Value> {
    let manual = manual_skill_replacement(affix_id, source_id);
    let Some(exported) = exported else {
        return manual;
    };
    let mut merged = Map::new();
    for key in ["id", "名称", "类型", "描述"] {
        if let Some(value) = exported
            .get(key)
            .cloned()
            .or_else(|| manual.as_ref().and_then(|manual| manual.get(key).cloned()))
        {
            merged.insert(key.to_string(), value);
        }
    }
    let exported_fields = exported
        .get("字段")
        .and_then(Value::as_array)
        .filter(|fields| !fields.is_empty());
    let manual_keep = manual
        .as_ref()
        .and_then(|manual| manual.get("保留源字段"))
        .and_then(Value::as_bool)
        .unwrap_or(false);
    if manual_keep {
        return Some(Value::Object(merged));
    }
    if let Some(fields) = exported_fields {
        merged.insert("字段".to_string(), Value::Array(fields.clone()));
        return Some(Value::Object(merged));
    }
    if let Some(fields) = manual
        .as_ref()
        .and_then(|manual| manual.get("字段"))
        .and_then(Value::as_array)
        .filter(|fields| !fields.is_empty())
    {
        merged.insert("字段".to_string(), Value::Array(fields.clone()));
    } else if let Some(manual) = manual {
        if let Some(edits) = manual.get("字段改写").cloned() {
            merged.insert("字段改写".to_string(), edits);
        }
        if let Some(removed) = manual.get("移除字段").cloned() {
            merged.insert("移除字段".to_string(), removed);
        }
    }
    Some(Value::Object(merged))
}

fn unique_mapping<'a>(data: &'a TranscendData, affix_id: i64) -> Option<&'a Value> {
    data.unique_map.get(&affix_id)
}

fn apply_unique_buffs(
    affix: &Record,
    special: &Value,
    slot_id: i64,
    socket_index: Option<i64>,
    affix_class: &str,
    element: Option<&str>,
    effect_config: &[(String, f64)],
    data: &TranscendData,
    buff_key: &str,
    output: &mut Vec<SourcedBuff>,
) {
    let affix_id = affix.id("id").unwrap_or(0);
    let Some(names) = special.get("buffs").and_then(Value::as_array) else {
        return;
    };
    let coverage = special.get("coverage").and_then(num);
    for (index, name) in names.iter().enumerate() {
        let Some(name) = name.as_str() else { continue };
        let Some(buff) = data.buffs.get(name) else {
            continue;
        };
        if !toggle_on(effect_config, affix_id, index) || !buff_element_allowed(buff, element) {
            continue;
        }
        let mut map = buff.clone().into_map();
        if !map.contains_key("id") {
            map.insert("id".to_string(), serde_json::json!(affix_id));
        }
        let mut source = serde_json::json!({
            "kind": "gear",
            "id": affix_id,
            "slotId": slot_id,
            "affixSourceClass": affix_class,
            "effectIndex": index,
        });
        if let (Some(source), Some(socket_index)) = (source.as_object_mut(), socket_index) {
            source.insert("socketIndex".to_string(), serde_json::json!(socket_index));
        }
        map.insert("source".to_string(), source);
        output.push(SourcedBuff {
            key: format!("{buff_key}:{index}"),
            id: affix_id,
            effect_index: Some(index),
            data: Value::Object(map),
            coverage,
        });
    }
}

fn resolve_gear_effects(
    entries: &[Entry],
    side: usize,
    char_id: Option<i64>,
    weapon_ids: Option<&[i64]>,
    element: Option<&str>,
    effect_config: &[(String, f64)],
    skill_index: &SkillIndex,
    data: &TranscendData,
) -> SideEffects {
    let mut output = SideEffects::default();
    let mut seen: HashSet<String> = HashSet::new();
    // 暗金专属词条同侧只生效一次：唯一装目录引用的词条跨装备位的重复副本不再计数（首个副本生效）；
    // 宝石词条（同为 Plan 4、可复数镶嵌）与跨构筑位 / 跨角色不受影响（每次调用只解析本侧，天然各自一份）
    let unique_affix_ids: HashSet<i64> = data
        .unique_equips
        .iter()
        .filter_map(|equip| equip.id("affixId"))
        .collect();
    let mut applied_unique_affixes: HashSet<i64> = HashSet::new();
    let mut pending_replacements: Vec<(usize, i64, i64, Value)> = Vec::new();
    for entry in entries {
        if group_of_slot(entry.slot_id) != Some(side) {
            continue;
        }
        let Some(affix) = data.affixes.get(&entry.affix_id) else {
            continue;
        };
        let affix_class = dedupe_class(entry.source.as_deref());
        let buff_key = gear_buff_key(
            entry.slot_id,
            entry.affix_id,
            entry.socket_index,
            entry.source.as_deref(),
        );
        if !seen.insert(buff_key.clone()) {
            continue;
        }
        let plan = affix.num("plan").unwrap_or(1.0);
        let special = (plan == 4.0)
            .then(|| unique_mapping(data, entry.affix_id))
            .flatten();
        let char_ids = affix.nums("charIds");
        if !char_ids.is_empty()
            && char_id.is_some_and(|char_id| !char_ids.contains(&(char_id as f64)))
        {
            continue;
        }
        // 武器专属词条按手写表 weaponIds 准入（与 charIds 同口径）：整条词条（固定属性 / 手写 BUFF / 技能替换）不生效；
        // 未提供该侧武器上下文时不做武器过滤（纯数据场景）
        let special_weapon_ids: Vec<f64> = special
            .and_then(|special| special.get("weaponIds"))
            .and_then(Value::as_array)
            .into_iter()
            .flatten()
            .filter_map(Value::as_f64)
            .collect();
        if !special_weapon_ids.is_empty()
            && weapon_ids.is_some_and(|ids| !special_weapon_ids.iter().any(|id| ids.contains(&(*id as i64))))
        {
            continue;
        }
        // 同侧重复专属词条整体跳过（技能等级 / 手写 BUFF / 技能替换均不重复计入）；
        // 专属口径 = 唯一装目录引用（宝石词条同为 Plan 4 但不在目录，复数镶嵌照常叠加）；
        // 只有真正计数的副本占据名额：被 charIds / weaponIds 过滤掉的副本不阻挡后续副本
        if plan == 4.0 && unique_affix_ids.contains(&entry.affix_id) && !applied_unique_affixes.insert(entry.affix_id) {
            continue;
        }
        // 技能替换：导出 / 手写合并，槽位高者覆盖（排序稳定）。
        let exported = affix.value("skillReplacements").and_then(Value::as_object);
        let has_manual = matches!(entry.affix_id, 310201 | 2040601);
        if exported.is_some() || has_manual {
            let manual_buffs: Vec<&Record> = special
                .and_then(|special| special.get("buffs"))
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .filter_map(|name| name.as_str())
                .filter_map(|name| data.buffs.get(name))
                .collect();
            let all_disallowed = !manual_buffs.is_empty()
                && manual_buffs
                    .iter()
                    .all(|buff| !buff_element_allowed(buff, element));
            let conditional_index = special
                .and_then(|special| special.get("buffs"))
                .and_then(Value::as_array)
                .into_iter()
                .flatten()
                .enumerate()
                .find(|(_, name)| {
                    name.as_str()
                        .and_then(|name| data.buffs.get(name))
                        .is_some_and(|buff| !buff.text("条件勾选").is_empty())
                })
                .map(|(index, _)| index);
            let toggled_off = conditional_index
                .is_some_and(|index| !toggle_on(effect_config, entry.affix_id, index));
            if !all_disallowed && !toggled_off {
                let mut source_ids: Vec<i64> = exported
                    .into_iter()
                    .flat_map(|exported| exported.keys())
                    .filter_map(|key| key.parse::<i64>().ok())
                    .collect();
                if has_manual && !source_ids.contains(&entry.affix_id) {
                    source_ids.push(entry.affix_id);
                }
                for source_id in source_ids {
                    let value = exported.and_then(|exported| exported.get(&source_id.to_string()));
                    if let Some(merged) = merge_skill_replacement(entry.affix_id, source_id, value)
                    {
                        pending_replacements.push((
                            entry.slot_id as usize,
                            source_id,
                            entry.affix_id,
                            merged,
                        ));
                    }
                }
            }
        }
        let attr_entries = affix_attr_entries(affix, skill_index);
        let mut attrs: Map<String, Value> = Map::new();
        let attr_names: Vec<String> = attr_entries
            .iter()
            .filter_map(|entry| text_of(entry, "attr").map(str::to_string))
            .collect();
        if !attr_entries.is_empty() {
            let value = resolve_affix_value(affix, entry);
            for attr_entry in &attr_entries {
                let Some(attr) = text_of(attr_entry, "attr") else {
                    continue;
                };
                let mapping = map_attr(attr, obj(attr_entry));
                let Some(key) = mapping.key else {
                    continue;
                };
                if let Some(mapping_element) = mapping.element.as_deref() {
                    if element.is_some_and(|element| element != mapping_element) {
                        continue;
                    }
                }
                if mapping.negate && value > 0.0 {
                    continue;
                }
                let raw = if mapping.negate && value < 0.0 {
                    -value
                } else {
                    value
                };
                let amount = if SKILL_LEVEL_ATTR_KEYS.contains(&key.as_str()) {
                    js_round(raw)
                } else {
                    raw
                };
                let current = attrs.get(&key).and_then(num).unwrap_or(0.0);
                attrs.insert(key, serde_json::json!(current + amount));
            }
        }
        if !attrs.is_empty() && !attr_names.is_empty() {
            let name = format!(
                "升华装备·{}·{}",
                data.slot_name(slot_type_of(entry.slot_id)),
                attr_names.join("·")
            );
            let mut source = serde_json::json!({
                "kind": "gear",
                "id": entry.affix_id,
                "slotId": entry.slot_id,
                "affixSourceClass": affix_class,
            });
            if let (Some(source), Some(socket_index)) = (source.as_object_mut(), entry.socket_index)
            {
                source.insert("socketIndex".to_string(), serde_json::json!(socket_index));
            }
            output.buffs.push(SourcedBuff {
                key: buff_key.clone(),
                id: entry.affix_id,
                effect_index: None,
                data: serde_json::json!({
                    "id": entry.affix_id,
                    "source": source,
                    "名称": name,
                    "描述": affix.text("desc"),
                    "attr": Value::Object(attrs),
                }),
                coverage: None,
            });
        }
        if let Some(special) = special {
            apply_unique_buffs(
                affix,
                special,
                entry.slot_id,
                entry.socket_index,
                affix_class,
                element,
                effect_config,
                data,
                &buff_key,
                &mut output.buffs,
            );
        }
    }
    pending_replacements.sort_by_key(|(slot_id, _, _, _)| *slot_id);
    for (_, source_id, _, payload) in pending_replacements {
        output.skill_replacements.insert(source_id, payload);
    }
    output
}

fn resolve_talent_effects(
    levels: &[(i64, f64)],
    element: Option<&str>,
    data: &TranscendData,
) -> Vec<SourcedBuff> {
    let mut output = Vec::new();
    let mut seen: HashSet<i64> = HashSet::new();
    for (talent_id, level) in levels {
        let Some(talent) = data.talents.get(talent_id) else {
            continue;
        };
        if !seen.insert(*talent_id) || *level <= 0.0 {
            continue;
        }
        for (index, effect) in talent.objs("effects").iter().enumerate() {
            let unlock = finite(effect.num("unlockLevel")).unwrap_or(1.0);
            if *level < unlock {
                continue;
            }
            let attr = effect.text("attr");
            if attr.is_empty() {
                continue;
            }
            let meta = effect.clone().into_map();
            let mapping = map_attr(&attr, Some(&meta));
            let Some(key) = mapping.key else {
                continue;
            };
            if let Some(mapping_element) = mapping.element.as_deref() {
                if element.is_some_and(|element| element != mapping_element) {
                    continue;
                }
            }
            let base = finite(effect.num("base")).unwrap_or(0.0);
            let grow = finite(effect.num("levelGrow")).unwrap_or(0.0);
            let raw = base + grow * *level;
            if raw == 0.0 {
                continue;
            }
            let value = if mapping.negate && raw < 0.0 {
                -raw
            } else {
                raw
            };
            let description = effect.text("description");
            let desc = if description.is_empty() {
                talent.text("desc")
            } else {
                description
            };
            output.push(SourcedBuff {
                key: format!("talent:{talent_id}:{index}"),
                id: *talent_id,
                effect_index: Some(index),
                data: serde_json::json!({
                    "id": talent_id,
                    "source": { "kind": "talent", "id": talent_id, "effectIndex": index },
                    "名称": format!("升华天赋·{key}"),
                    "描述": desc,
                    "attr": { key: value },
                }),
                coverage: None,
            });
        }
    }
    output
}

/// 用已解析的三侧效果收集队友限定 BUFF（缓存版：不再重复解析来源侧装备）。
fn collect_teammate_buffs(
    resolved: &[SideEffects; 3],
    target_side: usize,
    target_element: Option<&str>,
    character_ids: &[Option<i64>; 3],
) -> Vec<SourcedBuff> {
    let mut result = Vec::new();
    for source_side in 0..3 {
        if source_side == target_side || character_ids[source_side].is_none() {
            continue;
        }
        let source = &resolved[source_side];
        let mut instances: HashMap<String, HashSet<String>> = HashMap::new();
        for buff in &source.buffs {
            let data = &buff.data;
            let scope = buff_team_scope_value(data);
            if !matches!(scope, Some("other") | Some("all")) {
                continue;
            }
            if !buff_element_allowed_value(data, target_element) {
                continue;
            }
            if !buff_stack_single_value(data) {
                let key = format!(
                    "{source_side}:{}:{}",
                    buff.id,
                    buff.effect_index.unwrap_or(0)
                );
                let source = data.get("source");
                let instance = format!(
                    "{}:{}",
                    source
                        .and_then(|source| source.get("slotId"))
                        .and_then(Value::as_i64)
                        .unwrap_or(0),
                    source
                        .and_then(|source| source.get("socketIndex"))
                        .and_then(Value::as_i64)
                        .unwrap_or(-1)
                );
                let bucket = instances.entry(key).or_default();
                if !bucket.contains(&instance) {
                    if bucket.len() as f64 >= buff_max_stacks_value(data) {
                        continue;
                    }
                    bucket.insert(instance);
                }
            }
            let stack_key = format!("team:{}:{}", side_name(source_side), buff.key);
            let mut data = buff.data.clone();
            if let Some(map) = data.as_object_mut() {
                let source = map
                    .entry("source".to_string())
                    .or_insert_with(|| serde_json::json!({}));
                if let Some(source) = source.as_object_mut() {
                    source.insert(
                        "ownerSide".to_string(),
                        serde_json::json!(side_name(source_side)),
                    );
                    source.insert("stackKey".to_string(), serde_json::json!(stack_key));
                }
            }
            result.push(SourcedBuff {
                key: stack_key,
                id: buff.id,
                effect_index: buff.effect_index,
                data,
                coverage: buff.coverage,
            });
        }
    }
    result
}

/// 解析单侧装备效果（自动配装逐候选只重跑变化侧）。
fn resolve_side_effects(
    settings: &CharSettings,
    decoded: &DecodedTranscend,
    side: usize,
    character_ids: &[Option<i64>; 3],
    elements: &[Option<String>; 3],
    data: &TranscendData,
    skill_index: &SkillIndex,
) -> SideEffects {
    crate::prof!("transcend::resolve_side_effects");
    let items = normalize_group(decoded.groups[side].clone(), data);
    let entries = flatten_items(&items, data);
    resolve_gear_effects(
        &entries,
        side,
        character_ids[side],
        Some(&side_weapon_ids(settings, side)),
        elements[side].as_deref(),
        effect_config_of(settings, side),
        skill_index,
        data,
    )
}

/// 预转换的天赋 BUFF（同组 `single` 已取首条，逐候选直接复用）。
#[derive(Debug, Clone)]
struct CachedTalent {
    key: String,
    group: Option<String>,
    buff: TranscendBuff,
}

/// 天赋候选一次性转换：过滤队友限定、`single` 同组仅留首条、按 key 去重。
fn cache_talents(talents: &[SourcedBuff]) -> Vec<CachedTalent> {
    let mut seen_keys = HashSet::new();
    let mut seen_groups = HashSet::new();
    let mut output = Vec::new();
    for talent in talents {
        if buff_team_scope_value(&talent.data) == Some("other") {
            continue;
        }
        let single = buff_stack_single_value(&talent.data);
        let group = single.then(|| format!("{}:{}", talent.id, talent.effect_index.unwrap_or(0)));
        if let Some(group) = &group {
            if !seen_groups.insert(group.clone()) {
                continue;
            }
        }
        if !seen_keys.insert(talent.key.clone()) {
            continue;
        }
        output.push(CachedTalent {
            key: talent.key.clone(),
            group,
            buff: TranscendBuff {
                data: Record::from_value(&talent.data),
                level: 1.0,
                coverage: talent.coverage.filter(|coverage| *coverage != 1.0),
            },
        });
    }
    output
}

/// 由已解析的三侧效果组装单侧载荷（天赋只进主控，已预转换；队友限定 BUFF 从缓存取）。
fn assemble_side_effects(
    resolved: &[SideEffects; 3],
    side: usize,
    character_ids: &[Option<i64>; 3],
    elements: &[Option<String>; 3],
    talents: &[CachedTalent],
) -> TranscendEffectSet {
    let element = elements[side].as_deref();
    let teammate_buffs = if side != 0 && character_ids[side].is_none() {
        Vec::new()
    } else {
        collect_teammate_buffs(resolved, side, element, character_ids)
    };
    let gear = &resolved[side];
    let mut candidates: Vec<(SourcedBuff, usize)> = gear
        .buffs
        .iter()
        .cloned()
        .filter(|buff| buff_team_scope_value(&buff.data) != Some("other"))
        .map(|buff| (buff, side))
        .collect();
    for buff in teammate_buffs {
        let order = buff
            .data
            .get("source")
            .and_then(|source| source.get("ownerSide"))
            .and_then(Value::as_str)
            .map(|side| match side {
                "main" => 0,
                "assist1" => 1,
                _ => 2,
            })
            .unwrap_or(side);
        candidates.push((buff, order));
    }
    // 天赋恒在主控侧且顺序最小：同组 `single` 天赋永胜，装备只需在本侧内比较。
    let talent_groups: HashSet<&str> = talents
        .iter()
        .filter_map(|talent| talent.group.as_deref())
        .collect();
    // `single`：同一词条 + 效果下标只保留最早来源。
    let mut single_best: HashMap<String, usize> = HashMap::new();
    for (index, (buff, order)) in candidates.iter().enumerate() {
        if !buff_stack_single_value(&buff.data) {
            continue;
        }
        let group = format!("{}:{}", buff.id, buff.effect_index.unwrap_or(0));
        if talent_groups.contains(group.as_str()) {
            continue;
        }
        let best = single_best.get(&group).copied();
        if best.map_or(true, |best| *order < candidates[best].1) {
            single_best.insert(group, index);
        }
    }
    let mut seen: HashSet<String> = talents
        .iter()
        .map(|talent| talent.key.clone())
        .collect();
    let mut buffs: Vec<TranscendBuff> = talents
        .iter()
        .map(|talent| talent.buff.clone())
        .collect();
    for (index, (buff, _)) in candidates.iter().enumerate() {
        if buff_stack_single_value(&buff.data) {
            let group = format!("{}:{}", buff.id, buff.effect_index.unwrap_or(0));
            if talent_groups.contains(group.as_str()) || single_best.get(&group) != Some(&index) {
                continue;
            }
        }
        if !seen.insert(buff.key.clone()) {
            continue;
        }
        buffs.push(TranscendBuff {
            data: Record::from_value(&buff.data),
            level: 1.0,
            coverage: buff.coverage.filter(|coverage| *coverage != 1.0),
        });
    }
    TranscendEffectSet {
        buffs,
        skill_replacements: gear
            .skill_replacements
            .iter()
            .filter_map(|(id, value)| Some((*id, TranscendSkillReplacement::from_json(value)?)))
            .collect(),
    }
}

/// 自动配装用三侧载荷缓存：未变化的侧复用已解析效果，逐候选只重解析当前侧。
pub(crate) struct PayloadDeriver {
    skill_index: SkillIndex,
    character_ids: [Option<i64>; 3],
    elements: [Option<String>; 3],
    decoded: DecodedTranscend,
    resolved: [SideEffects; 3],
    talents: Vec<CachedTalent>,
    /// 上次组装的三侧载荷（未变化侧直接复用）
    payload: TranscendPayload,
    /// 上次变化的侧是否含队友限定 BUFF（含则其它侧需重新组装）
    last_team_scope: bool,
}

impl PayloadDeriver {
    /// 从完整配置建缓存；未启用升华 / 缺数据表时返回 None。
    pub(crate) fn new(tables: &BuildTables, char_id: i64, settings: &CharSettings) -> Option<Self> {
        let data = tables.transcend.as_ref()?;
        let decoded = decode_transcend(settings.transcend_raw.as_ref()?, data);
        if !decoded.enabled {
            return None;
        }
        let skill_index = SkillIndex::build(tables);
        let character_ids = side_char_ids(settings, char_id);
        let elements = [
            element_of(tables, character_ids[0]),
            element_of(tables, character_ids[1]),
            element_of(tables, character_ids[2]),
        ];
        let mut deriver = Self {
            skill_index,
            character_ids,
            elements,
            decoded,
            resolved: Default::default(),
            talents: Vec::new(),
            payload: TranscendPayload {
                main: TranscendEffectSet::default(),
                assist1: None,
                assist2: None,
                excludes_carried: true,
                excludes_trace: true,
            },
            last_team_scope: false,
        };
        for side in 0..3 {
            deriver.resolved[side] = resolve_side_effects(
                settings,
                &deriver.decoded,
                side,
                &deriver.character_ids,
                &deriver.elements,
                data,
                &deriver.skill_index,
            );
        }
        deriver.talents = cache_talents(&resolve_talent_effects(
            &deriver.decoded.talent_levels,
            deriver.elements[0].as_deref(),
            data,
        ));
        deriver.reassemble_all(data);
        Some(deriver)
    }

    /// 全部已配置侧重新组装（初始化 / 队友 BUFF 变化时）。
    fn reassemble_all(&mut self, _data: &TranscendData) {
        let empty: [CachedTalent; 0] = [];
        self.payload.main = assemble_side_effects(
            &self.resolved,
            0,
            &self.character_ids,
            &self.elements,
            &self.talents,
        );
        self.payload.assist1 = self.character_ids[1].map(|_| {
            assemble_side_effects(
                &self.resolved,
                1,
                &self.character_ids,
                &self.elements,
                &empty,
            )
        });
        self.payload.assist2 = self.character_ids[2].map(|_| {
            assemble_side_effects(
                &self.resolved,
                2,
                &self.character_ids,
                &self.elements,
                &empty,
            )
        });
    }

    /// 单侧重新组装。
    fn reassemble_side(&mut self, side: usize) {
        let empty: [CachedTalent; 0] = [];
        let set = assemble_side_effects(
            &self.resolved,
            side,
            &self.character_ids,
            &self.elements,
            if side == 0 { &self.talents } else { &empty },
        );
        match side {
            0 => self.payload.main = set,
            1 => self.payload.assist1 = Some(set),
            _ => self.payload.assist2 = Some(set),
        }
    }

    /// 替换某侧原始装备组并重解析该侧，返回三侧载荷。
    pub(crate) fn derive_with_group(
        &mut self,
        settings: &CharSettings,
        side: usize,
        group: &Value,
        data: &TranscendData,
    ) -> TranscendPayload {
        self.decoded.groups[side] = decode_group(group);
        self.resolved[side] = resolve_side_effects(
            settings,
            &self.decoded,
            side,
            &self.character_ids,
            &self.elements,
            data,
            &self.skill_index,
        );
        let team_scope = self.resolved[side]
            .buffs
            .iter()
            .any(|buff| matches!(buff_team_scope_value(&buff.data), Some("other") | Some("all")));
        self.reassemble_side(side);
        // 当前侧或上次变化侧含队友限定 BUFF：其它侧缓存已失效，全部重组装
        if team_scope || self.last_team_scope {
            self.reassemble_all(data);
        }
        self.last_team_scope = team_scope;
        crate::prof!("transcend::payload_clone");
        self.payload.clone()
    }
}

// ---------------------------------------------------------------------------
// 载荷入口
// ---------------------------------------------------------------------------

/// 该侧已装配武器 id（武器专属词条准入用）：主控 = 近战 + 远程双槽；协战 = `teamNWeapon` 单槽。
/// 未装配 / id 非正数即空列表（词条不生效）；与 TS `readWeaponIdsRaw` 的数组语义一致。
fn side_weapon_ids(settings: &CharSettings, side: usize) -> Vec<i64> {
    let mut ids = Vec::new();
    let mut push = |id: i64| {
        if id > 0 && !ids.contains(&id) {
            ids.push(id);
        }
    };
    match side {
        0 => {
            push(settings.melee_weapon);
            push(settings.ranged_weapon);
        }
        1 => {
            if let Some(id) = settings.team1_weapon {
                push(id);
            }
        }
        _ => {
            if let Some(id) = settings.team2_weapon {
                push(id);
            }
        }
    }
    ids
}

fn side_char_ids(settings: &CharSettings, char_id: i64) -> [Option<i64>; 3] {
    [
        crate::models::normalize_team_char_id(Some(char_id)),
        crate::models::normalize_team_char_id(settings.team1),
        crate::models::normalize_team_char_id(settings.team2),
    ]
}

fn element_of(tables: &BuildTables, char_id: Option<i64>) -> Option<String> {
    let element = tables.chars.get(&char_id?)?.text("属性");
    (!element.is_empty()).then_some(element)
}

/// 由原始 `transcend` 配置派生载荷；缺数据表 / 未启用时返回 None。
pub fn derive_payload(
    tables: &BuildTables,
    char_id: i64,
    settings: &CharSettings,
) -> Option<TranscendPayload> {
    let data = tables.transcend.as_ref()?;
    let raw = settings.transcend_raw.as_ref()?;
    let decoded = decode_transcend(raw, data);
    if !decoded.enabled {
        return None;
    }
    let skill_index = SkillIndex::build(tables);
    let character_ids = side_char_ids(settings, char_id);
    let elements = [
        element_of(tables, character_ids[0]),
        element_of(tables, character_ids[1]),
        element_of(tables, character_ids[2]),
    ];
    let mut resolved: [SideEffects; 3] = Default::default();
    for side in 0..3 {
        resolved[side] = resolve_side_effects(
            settings,
            &decoded,
            side,
            &character_ids,
            &elements,
            data,
            &skill_index,
        );
    }
    let talents = cache_talents(&resolve_talent_effects(
        &decoded.talent_levels,
        elements[0].as_deref(),
        data,
    ));
    let empty: [CachedTalent; 0] = [];
    let main = assemble_side_effects(&resolved, 0, &character_ids, &elements, &talents);
    let assist1 = character_ids[1].map(|_| {
        assemble_side_effects(&resolved, 1, &character_ids, &elements, &empty)
    });
    let assist2 = character_ids[2].map(|_| {
        assemble_side_effects(&resolved, 2, &character_ids, &elements, &empty)
    });
    Some(TranscendPayload {
        main,
        assist1,
        assist2,
        excludes_carried: true,
        excludes_trace: true,
    })
}

/// 缺载荷时补派生；已有载荷 / 数据表缺失时原样返回。
pub fn with_derived_payload(
    tables: &BuildTables,
    char_id: i64,
    settings: &CharSettings,
) -> Option<TranscendPayload> {
    if settings.transcend_effects.is_some() {
        return None;
    }
    derive_payload(tables, char_id, settings)
}

/// 请求入口用：返回带派生载荷的配置副本（已有载荷 / 无原始配置时只克隆）。
pub fn prepare_settings(
    tables: &BuildTables,
    char_id: i64,
    settings: &CharSettings,
) -> CharSettings {
    let mut next = settings.clone();
    if next.transcend_effects.is_none() {
        if let Some(payload) = derive_payload(tables, char_id, settings) {
            next.transcend_effects = Some(payload);
        }
    }
    next
}
