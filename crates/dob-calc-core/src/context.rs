//! 构筑求值的内部状态：把数据表 + 配置装配成一份可反复查询的构筑对象。
//!
//! 对应上游 `CharBuild` 实例化后的状态部分（构造函数 + `set char` + `mods` 派生列表 +
//! `bonusSourceTable`）。上游把这一切揉在一个可变类里，并用「版本号」做缓存失效；
//! 这里是**一次性构建、只读查询**，因此不需要缓存层——直接算好各张展开表即可。
//!
//! 顺序敏感迭代路径清单（全 crate 统一放在这里）：
//! - 顺序**敏感**（保序：Vec 键值对 / 数组原序 / 记录 `keys()` 原序，不引新依赖）：
//!   1. `run_dynamic_buff_codes` 全局 code 按 `dynamic_buffs` 装配序逐条施加
//!      （code 有副作用——写 attrs/面板——必须保装配序；见 attributes.rs）；
//!   2. `conditional_buff_props_list` 同条件条目按 buffs 装配序聚合（Vec 插入序）；
//!   3. `LeveledBuff.base_keys` 由 `Record.keys()` 原序收集，武器 `update_properties`
//!      按该原序写 props（models.rs）；
//!   4. 技能字段表 `fields_with_attr` 按 `self.字段` 数组原序生成，
//!      AST 求值 `field_of` 取首个命中（models.rs / ast_eval.rs）；
//!   5. 同律武器聚合 `aggregate_skill_weapon_fields` 按角色技能数组原序收集伤害字段；
//!   6. `CHARACTER_BONUS_ATTRIBUTES` 40 项顺序即上游 `characterBonusAttributes` 原序
//!      （仅用于遍历求和，顺序本身不影响数值，保序为对齐可读性）。
//! - 顺序**不敏感**（保留 `BTreeMap`/`HashMap`，求和/查表语义与顺序无关）：
//!   `AttrMap`（BTreeMap，有序快照利于断言）、`BonusSourceTable` 各池的加和、
//!   `weapons_by_base` / `weapon_panels` / `damage_cache` / `conditional_buff_cache` 查表。
//!   TS 侧 `Map` 插入序 vs Rust `BTreeMap` 键序：数值求和可交换故无差异；
//!   唯一曾被怀疑的 `baseValue`（`evaluate_format` `{}`/`{%}` 交替计数）走出现序计数，
//!   与 map 顺序无关（见 ast_eval.rs `evaluate_format`）。

use std::collections::{BTreeMap, HashMap, HashSet};

use serde_json::Value;

use super::additional_damage::{
    KEYS as ADDITIONAL_DAMAGE_KEYS, LEGACY_KEY as LEGACY_ADDITIONAL_DAMAGE_KEY,
    fold_key as fold_additional_damage_key,
};
use super::config::{
    AssistSettings, CharSettings, ModSlot, ModVariant, TranscendSide, TranscendSkillReplacement,
    resolve_skill_level,
};
use super::dynamic::{self, CodeEnv};
use super::limits;
use super::models::{
    AttrMap, BuffFieldConditional, LeveledBuff, LeveledChar, LeveledMod, LeveledMonster,
    LeveledSkill, LeveledSkillWeapon, LeveledWeapon, is_multiplicative_attr, to_expr_identifier,
};
use super::record::Record;
use super::tables::BuildTables;

/// 条件属性条目（`apply_conditional_attrs` 内收集的待应用属性）：
/// 属性名 + 标量值 + `[倍率, 上限]` 对。
type ConditionalProp = (String, Option<f64>, Option<(f64, f64)>);

/// 默认怪物（id130 未知怪）记录模板：装配占位随后即被替换，进程级只建一次。
fn default_enemy_record() -> Record {
    static RECORD: std::sync::LazyLock<Record> = std::sync::LazyLock::new(|| {
        Record::from_value(
            &serde_json::json!({"id": 130, "n": "未知", "atk": 0, "def": 0, "hp": 0}),
        )
    });
    RECORD.clone()
}

/// 槽位别名：`协战1` / `assist1` 等价（与 TS `teamResolver.ts` 的 `SIDE_ALIASES` 一致）。
fn is_side_alias(namespace: &str) -> bool {
    matches!(namespace, "协战1" | "assist1" | "协战2" | "assist2")
}

/// MOD 槽位取整：TS `normalizeModSlots` / `normalizeModVariants` 对 id 与等级都做 `Math.round`。
fn round_mod_slots(slots: &[ModSlot]) -> Vec<ModSlot> {
    slots
        .iter()
        .map(|slot| slot.map(|(id, level)| (id, level.round())))
        .collect()
}

pub fn prefix_scope(prefix: &str) -> &str {
    // `普通近战/普通远程` 是普通武器面板专属前缀：归入近战/远程作用域，
    // 因此 BUFF 作用域判定不会让它进入同律共享池（同律面板也不主动查询 `普通*`）。
    if prefix.starts_with("普通近战") {
        "近战"
    } else if prefix.starts_with("普通远程") {
        "远程"
    } else if prefix.starts_with("同律近战") {
        "同律近战"
    } else if prefix.starts_with("同律远程") {
        "同律远程"
    } else if prefix.starts_with("近战") {
        "近战"
    } else if prefix.starts_with("远程") {
        "远程"
    } else {
        prefix
    }
}

/// MOD 作用域桶下标（`mods_by_scope` 数组索引）；未知作用域返回 `None`（查不到，等价于旧哈希表的 miss）。
fn scope_bucket_index(scope: &str) -> Option<usize> {
    match scope {
        "角色" => Some(0),
        "近战" => Some(1),
        "远程" => Some(2),
        "同律近战" => Some(3),
        "同律远程" => Some(4),
        _ => None,
    }
}

/// 「来源 → 属性」汇总表；对应上游 `buildBonusSourceTable`。
///
/// 字段名与上游一致，便于对照阅读。
#[derive(Debug, Clone, Default)]
pub struct BonusSourceTable {
    /// 角色自带的 `加成`。
    pub char: AttrMap,
    /// 近战武器的 `加成` + 效果层。
    pub melee: AttrMap,
    /// 远程武器的 `加成` + 效果层。
    pub ranged: AttrMap,
    /// 武器效果层（两把武器合并，按 BUFF 口径汇总）。
    pub weapon_buff_props: AttrMap,
    /// 全部 MOD 的词条（按作用域分桶；下标见 `scope_bucket_index`）。
    pub mods_by_scope: [AttrMap; 5],
    /// 角色槽 MOD 的词条（可穿透到武器的属性用）。
    pub mods_char: AttrMap,
    /// 全部 MOD 的词条（作用域为空时用）。
    pub mods_all: AttrMap,
    /// 全部 MOD 的 BUFF 层属性（`@` 前缀）。
    pub mods_buff_props: AttrMap,
    /// 全部 BUFF 的属性。
    pub buffs: AttrMap,
}

/// 协战位（表达式团队命名空间的解析目标）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AssistSide {
    Assist1,
    Assist2,
}

impl AssistSide {
    fn index(self) -> usize {
        match self {
            Self::Assist1 => 0,
            Self::Assist2 => 1,
        }
    }
}

/// 构筑实例：一次性装配完成的只读快照。
///
/// `Clone` 供时间轴/收益/自动配装的 `clone().applyBuffs` 等价路径（见 `timeline.rs`）；
/// 热循环应避免克隆。
#[derive(Debug, Clone)]
pub struct BuildContext<'a> {
    pub tables: &'a BuildTables,
    /// 构筑配置的**拥有式**快照：自动配装需要在同一上下文中增量改配置
    /// （追加一个候选 MOD），借用调用方的 `settings` 会让状态无法原地更新。
    pub settings: CharSettings,
    pub char: LeveledChar,
    /// 装配用的最终技能等级 `[E, Q, P]`：基础三元组 + `E/Q/P技能等级` 属性池汇总后二次解析。
    pub char_skill_levels: [f64; 3],
    pub aura_mod: Option<LeveledMod>,
    pub char_mods: Vec<LeveledMod>,
    pub melee_mods: Vec<LeveledMod>,
    pub ranged_mods: Vec<LeveledMod>,
    pub skill_mods: Vec<LeveledMod>,
    pub melee_weapon: LeveledWeapon,
    pub ranged_weapon: LeveledWeapon,
    pub skill_weapon: Option<LeveledSkillWeapon>,
    /// 全部 BUFF 实例（装配序，唯一存身处；纯 `code` 也在内，聚合循环按槽位语义过滤）。
    pub buffs: Vec<LeveledBuff>,
    /// 与 `buffs` 下标对齐的生效标记：BUFF 数据 `禁用` 命中任一已装备 MOD id 时为 false，
    /// 不参与属性汇总 / 减伤 / 乘法 / 条件 / code 施加。MOD 增删后由
    /// [`Self::refresh_buff_activation`] 重算。
    pub buff_active: Vec<bool>,
    /// 动态槽位：`buffs` 的下标（装配序），取代整表深拷贝。
    pub dynamic_buffs: Vec<usize>,
    /// 装配期剔除的 BUFF（收益计算的移除口径；对应上游 clone 后过滤合并 BUFF 表）。
    /// 只覆盖 settings.buffs 装配不到的来源：潜质（settings.traits）、魔灵（settings.pet_id）、
    /// 装备派生 / 溯源 / 升华合成 BUFF；常规 BUFF 仍走调用方的 settings 克隆剔除。
    /// 带结构化来源的条目按「名称 + 来源身份」精确匹配，其余按名整体剔除。其余路径恒为空。
    pub excluded_buffs: Vec<crate::buff_exclusion::BuffExclusion>,
    pub enemy: LeveledMonster,
    /// 全部 MOD（四槽 + 中枢），顺序与上游 `mods` 一致。
    pub mods: Vec<usize>,
    /// 基础加成表。
    pub source_table: BonusSourceTable,
    /// 条件BUFF字段级增量缓存；对应上游 `scopedCodeConditionalsCache`。
    /// 一次性构建的上下文里只需防同一次求值内重复差分。
    pub(crate) conditional_props_cache: Option<Vec<BuffFieldConditional>>,
    /// 技能字段表缓存（`Evaluator::new` 输入三元组的版本键缓存）。
    /// 输入（收敛属性/条件增量/远程多重）全部是上下文状态的纯函数，
    /// 同一 `memo.version` 下逐位一致；状态变更经 `invalidate_derived` 清空。
    /// 上游 `createAstEvalContext` 每次重建，本移植为批量复用同一会话而缓存
    /// （单次求值仍是冷构建，行为一致）。

    /// 条件 code 差分基线是否正在计算中（重入保护标志，对应上游 `scopedCodeComputing`）。
    /// 基线计算内部经 attr 型 BUFF 的表达式求值会再次进入差分函数，
    /// 此时直接返回空（基线本就不含条件 code），同时掐断无限递归。
    pub(crate) scoped_code_computing: bool,
    /// `weapon_panels_for` 选中槽 code 回填重入保护：回填经全量属性重算，
    /// 其内部 code 沙盒装配会再次进入本函数，重入时跳过回填（返回裸槽位面板）。
    pub(crate) panels_correcting: bool,
    /// 召唤物继承比例等按字段上下文查询时需要原属性。
    pub custom_variables: HashMap<String, String>,
    /// 团队武器类别（协战武器）。
    pub team_weapon_categories: Vec<String>,
    /// 协战 peer 属性惰性缓存：下标 0/1 = assist1/assist2。
    /// 外层 `None` 表示尚未求值，内层 `None` 表示该侧不可查询（未配置 / 无武器 / 装配失败）。
    peer_attrs: [Option<Option<AttrMap>>; 2],
    /// 协战 peer 上下文惰性缓存（与 `peer_attrs` 并列）：技能字段求值需要完整上下文。
    /// 外层 `None` 表示尚未装配，内层 `None` 表示该侧不可查询。
    peer_contexts: [Option<Option<Box<BuildContext<'a>>>>; 2],
    /// 协战技能字段缓存：`(side, namespace, field)` → 值；`None` 表示不可解析（按 0）。
    peer_skill_values: HashMap<(u8, String, String), Option<f64>>,
    /// 协战技能命名空间索引（命名空间 → 协战位）：构建一次，表达式求值期零扫描。
    peer_skill_index: std::sync::OnceLock<HashMap<String, AssistSide>>,
    /// restricted peer 的全局技能命名空间集合（全部角色，值恒不可解析）：
    /// 与 TS restricted resolver 一致，跨侧技能引用按干净的 0 求值而不是报无效命名空间。
    restricted_skill_names: std::sync::OnceLock<HashSet<String>>,
    /// 当前上下文是否为协战 peer：团队命名空间统一按不可解析处理（自身角色名除外）。
    pub restricted_namespaces: bool,
    /// 求值记忆：状态版本号 + 属性 / 武器面板结果缓存（见 [`EvalMemo`]）。
    pub(crate) memo: EvalMemo,
    /// DOT 频率分解缓存（版本键；同一状态下的多次 `DOT伤害` 查询共享一次计算）。
    pub(crate) dot_cache: Option<(u64, std::sync::Arc<Vec<super::damage::DotSourceFreq>>)>,
    /// `code` 沙盒的 MOD 槽位词条表（版本键）。
    pub(crate) mod_maps_cache: Option<(u64, std::sync::Arc<HashMap<String, AttrMap>>)>,
    /// `code` 沙盒的只读基础值子对象（与构筑武器绑定，上下文生命周期内不变）。
    pub(crate) code_bases_cache: Option<std::sync::Arc<HashMap<String, AttrMap>>>,
    /// 武器技能（含 MOD 技能替换）一次装配后不变，懒建一次。
    skill_lists: std::sync::OnceLock<std::sync::Arc<SkillLists>>,
    pub(crate) eval_statics: Option<EvalStatics>,
}

#[derive(Debug, Clone, Default)]
pub(crate) struct EvalStatics {
    variables: Vec<(String, String)>,
    skill_lists_addr: usize,
    pub variable_asts: HashMap<String, std::sync::Arc<crate::ast_parser::AstNode>>,
    pub skill_keys: HashMap<String, String>,
    pub functions: HashMap<String, (Vec<String>, String)>,
    pub function_asts: HashMap<String, std::sync::Arc<crate::ast_parser::AstNode>>,
}

/// 装配后不变的技能列表快照。
#[derive(Debug, Default)]
pub struct SkillLists {
    pub melee: Vec<LeveledSkill>,
    pub ranged: Vec<LeveledSkill>,
    pub skill: Vec<LeveledSkill>,
    pub by_base: HashMap<String, WeaponRef>,
}

/// 属性计算记忆化。
///
/// `version` 在任何会影响属性结果的状态变更（条件 MOD 改写、BUFF attr 刷新、
/// BUFF 入列、字段表 / 条件缓存重建）时递增；结果只在「计算期间版本未变」时入表，
/// 命中即与重算逐位一致。
#[derive(Debug, Clone)]
pub(crate) struct EvalMemo {
    pub version: u64,
    /// 来源表对应的状态版本（`None` 表示尚未建表）。
    pub source_version: Option<u64>,
    pub attrs: [Option<(u64, AttrMap)>; 8],
    /// `code` 之前的属性基座（`nocode`/`code` 两个变体共用同一份）。
    pub base_attrs: [Option<(u64, AttrMap)>; 8],
    pub weapon: [Option<(u64, super::attributes::WeaponAttributes)>; 40],
}

impl Default for EvalMemo {
    fn default() -> Self {
        Self {
            version: 0,
            source_version: None,
            attrs: std::array::from_fn(|_| None),
            base_attrs: std::array::from_fn(|_| None),
            weapon: std::array::from_fn(|_| None),
        }
    }
}

impl EvalMemo {
    pub fn bump(&mut self) {
        self.version += 1;
        self.attrs = std::array::from_fn(|_| None);
        self.base_attrs = std::array::from_fn(|_| None);
        self.weapon = std::array::from_fn(|_| None);
    }

    /// 来源表已按当前状态重建后调用：版本递增且来源表视为最新。
    pub fn bump_with_source(&mut self) {
        self.bump();
        self.source_version = Some(self.version);
    }
}

/// 属性记忆下标：`memo_key` 的低 2 位是参数、高 4 位是重入标志，压缩到 0-7。
pub(crate) fn memo_slot(key: u8) -> usize {
    ((key & 3) | ((key >> 4) << 2)) as usize
}

/// 武器记忆下标：槽位（`None`/近战/远程/同律/`Selected`）× 8 属性槽。
pub(crate) fn memo_weapon_slot(key: u8, weapon: Option<WeaponRef>) -> usize {
    let slot = match weapon {
        None => 0,
        Some(WeaponRef::Melee) => 1,
        Some(WeaponRef::Ranged) => 2,
        Some(WeaponRef::Skill) => 3,
        Some(WeaponRef::Selected) => 4,
    };
    slot * 8 + memo_slot(key)
}

/// MOD 探针放置方式（收益批量候选的槽位语义）。
#[derive(Debug, Clone, Copy)]
pub(crate) enum ModProbePlacement {
    /// 插入紧凑列表 `position`；`slot` 指定覆盖的稀疏槽位，`None` = 补首个空槽 / 追加
    Insert {
        position: usize,
        slot: Option<usize>,
    },
    /// 替换紧凑列表 `position`（稀疏槽位为第 position 个非空槽）
    Replace { position: usize },
}

impl<'a> BuildContext<'a> {
    /// 装配一份构筑；对应上游 `createCharBuildFromSettings` + `new CharBuild(...)`。
    ///
    /// 返回 `None` 表示关键数据缺失（角色记录/武器记录查不到），调用方应提示而不是崩。
    /// 请求未携带 `transcendEffects` 载荷时，装备来源 BUFF 由 Rust 按完整 settings 直接派生。
    pub fn new(tables: &'a BuildTables, char_id: i64, settings: &CharSettings) -> Option<Self> {
        Self::assemble(tables, char_id, settings, &[], None, None, None)
    }

    /// 带预计算装备来源 / 溯源效果的装配（协战 peer 用：上下文取主控完整 settings）。
    pub fn new_with_extras(
        tables: &'a BuildTables,
        char_id: i64,
        settings: &CharSettings,
        carried: Vec<crate::models::LeveledBuff>,
        trace: crate::trace_effects::TraceCollect,
        buff_levels: Option<Vec<f64>>,
    ) -> Option<Self> {
        Self::assemble(
            tables,
            char_id,
            settings,
            &[],
            Some(carried),
            Some(trace),
            buff_levels,
        )
    }

    /// 带 BUFF 排除集的装配：收益计算的移除口径用（对应上游 clone 后按名过滤合并 BUFF 表）。
    ///
    /// 排除集只作用于 settings.buffs 装配不到的来源（潜质 / 魔灵 / 派生 / 合成 BUFF）
    /// （常规 BUFF 由调用方在 settings 克隆上剔除）；其余调用方走 `new`（空集逐位一致）。
    pub fn new_excluding(
        tables: &'a BuildTables,
        char_id: i64,
        settings: &CharSettings,
        excluded: &[crate::buff_exclusion::BuffExclusion],
    ) -> Option<Self> {
        Self::assemble(tables, char_id, settings, excluded, None, None, None)
    }

    /// `new` / `new_excluding` 的公共装配体。
    fn assemble(
        tables: &'a BuildTables,
        char_id: i64,
        settings: &CharSettings,
        excluded: &[crate::buff_exclusion::BuffExclusion],
        carried: Option<Vec<crate::models::LeveledBuff>>,
        trace: Option<crate::trace_effects::TraceCollect>,
        buff_levels: Option<Vec<f64>>,
    ) -> Option<Self> {
        crate::prof!("context::new");
        // 兜底：直接装配（收益 / 自动配装 / 技能字段）也可能携带原始升华配置。
        let mut owned_settings;
        let settings =
            match crate::transcend_resolve::with_derived_payload(tables, char_id, settings) {
                Some(payload) => {
                    owned_settings = settings.clone();
                    owned_settings.transcend_effects = Some(payload);
                    &owned_settings
                }
                None => settings,
            };
        // 角色：上游 `LeveledCharHelper.fromId` 支持「id > 9999 时右移两位」（皎皎角用的 6 位 id）
        let lookup_id = crate::models::normalize_team_char_id(Some(char_id)).unwrap_or(char_id);
        let char_raw = tables
            .chars
            .get(&lookup_id)
            .or_else(|| tables.chars.get(&char_id))?;
        // 装配起点只用基础等级：`E/Q/P技能等级` 属性池在 BUFF / MOD 汇总后二次装配
        // 不改 `settings.char_skill_level`（自动配装会把 settings 序列化回填，
        // 改写会重复叠加）。
        let transcend_effects = settings
            .transcend_effects
            .as_ref()
            .and_then(|payload| payload.for_side(settings.transcend_side));
        let char_skill_levels = settings.char_skill_level;
        let char_level = settings.char_level;
        let char =
            tables
                .templates
                .char_cached(lookup_id, Some(char_level), &char_skill_levels, || {
                    LeveledChar::new(
                        char_raw.clone(),
                        Some(char_level),
                        &char_skill_levels,
                        &crate::const_tables::COMMON_LEVEL_UP,
                    )
                });

        let settings_snapshot = {
            crate::prof!("context::settings_clone");
            settings.clone()
        };
        let mut context = Self {
            tables,
            settings: settings_snapshot,
            char,
            char_skill_levels,
            aura_mod: None,
            char_mods: Vec::new(),
            melee_mods: Vec::new(),
            ranged_mods: Vec::new(),
            skill_mods: Vec::new(),
            melee_weapon: LeveledWeapon::empty(),
            ranged_weapon: LeveledWeapon::empty(),
            skill_weapon: None,
            buffs: Vec::new(),
            buff_active: Vec::new(),
            dynamic_buffs: Vec::new(),
            excluded_buffs: excluded.to_vec(),
            enemy: LeveledMonster::build(
                default_enemy_record(),
                80.0,
                false,
                1.0,
                &crate::const_tables::MOB_LEVEL_UP,
                false,
            ),
            mods: Vec::new(),
            source_table: BonusSourceTable::default(),
            conditional_props_cache: None,
            scoped_code_computing: false,
            panels_correcting: false,
            custom_variables: settings.custom_variables.iter().cloned().collect(),
            team_weapon_categories: Vec::new(),
            peer_attrs: [None, None],
            peer_contexts: [None, None],
            peer_skill_values: HashMap::new(),
            peer_skill_index: std::sync::OnceLock::new(),
            restricted_skill_names: std::sync::OnceLock::new(),
            restricted_namespaces: false,
            memo: EvalMemo::default(),
            dot_cache: None,
            mod_maps_cache: None,
            code_bases_cache: None,
            skill_lists: std::sync::OnceLock::new(),
            eval_statics: None,
        };

        // `等级来源`：手动 BUFF 等级取来源侧有效技能等级（wasm 请求不再预改写）；
        // 协战 peer 由主控上下文预算后传入，避免 team 字段清空后无法跨侧解析。
        let legacy_payload = settings
            .transcend_effects
            .as_ref()
            .is_some_and(|payload| !payload.excludes_carried && !payload.excludes_trace);
        if !legacy_payload {
            let buff_levels = buff_levels.unwrap_or_else(|| {
                crate::buff_level::resolve_side_buff_levels(
                    tables,
                    settings,
                    settings.transcend_side,
                    Some(char_id),
                )
            });
            for (entry, level) in context.settings.buffs.iter_mut().zip(buff_levels) {
                entry.1 = level;
            }
        }

        // 升华词条技能替换先于同律武器派生：同律吃替换后的字段（与 TS `set char` 同顺序）
        if let Some(effects) = transcend_effects {
            crate::transcend::apply_skill_replacements(
                &mut context.char.skills,
                &effects.skill_replacements,
            );
        }

        // MOD 特效等级：上游 `getModBuffLvFromSetting`（无配置时取特效 `mx`，无特效时 1）
        // TS 严格口径：下线 MOD 整份失败（spec §6.4(2)），`?` 转为 `None`。
        let char_mods = build_mods(tables, settings.char_slots(), settings, false).ok()?;
        let melee_mods = build_mods(tables, settings.melee_slots(), settings, false).ok()?;
        let ranged_mods = build_mods(tables, settings.ranged_slots(), settings, false).ok()?;
        let skill_mods = build_mods(tables, settings.skill_slots(), settings, false).ok()?;
        context.aura_mod = {
            // 中枢 0/缺省 = 无中枢（TS `auraMod=0` 不装配）；只有正数 id 才查表。
            let aura = settings.variant_aura();
            if aura > 0 {
                build_mods(tables, &[Some((aura, 10.0))], settings, true)
                    .ok()?
                    .pop()
            } else {
                None
            }
        };

        // 武器（TS 严格口径：未知武器整份失败，spec §6.4(2) 查表入口一致性）
        context.melee_weapon = build_weapon(
            tables,
            settings.melee_weapon,
            settings.melee_weapon_refine,
            settings.melee_weapon_level,
            settings,
            &context.char,
        )?;
        context.ranged_weapon = build_weapon(
            tables,
            settings.ranged_weapon,
            settings.ranged_weapon_refine,
            settings.ranged_weapon_level,
            settings,
            &context.char,
        )?;

        // 同律武器：从角色记录的 `同律武器[0]` 取（技能等级 = 当前角色技能等级）
        context.rebuild_skill_weapon();

        // MOD 顺序：四槽（角色/近战/远程/同律）→ 中枢；与上游 `mods` 一致
        context.char_mods = char_mods;
        context.melee_mods = melee_mods;
        context.ranged_mods = ranged_mods;
        context.skill_mods = skill_mods;
        context.rebuild_mod_index();

        // 武器精通 → 熔炼潜能生效；同律继承时同步伤害类型
        let melee_mastered = context.is_weapon_category_mastered(&context.melee_weapon.category);
        context.melee_weapon.set_forge_effective(melee_mastered);
        let ranged_mastered = context.is_weapon_category_mastered(&context.ranged_weapon.category);
        context.ranged_weapon.set_forge_effective(ranged_mastered);
        context.sync_inherited_skill_weapon();

        // BUFF：配置里的 BUFF + 自定义 BUFF（未知手动 BUFF 静默丢弃、旧存档兼容；MOD / 武器 / 怪物仍整份失败）
        // 装备来源：载荷声明 `excludesCarried` 时从完整 settings 派生；旧载荷已含 carried，跳过避免双计。
        // 溯源仅在未带 `transcendEffects` 载荷时派生，载荷路径已由 TS 合成。
        let derive_carried = settings
            .transcend_effects
            .as_ref()
            .map_or(true, |payload| payload.excludes_carried);
        let carried_buffs = if derive_carried {
            carried.unwrap_or_else(|| {
                crate::carried::carried_buffs_for_side(
                    tables,
                    settings,
                    Some(char_id),
                    settings.transcend_side,
                )
            })
        } else {
            Vec::new()
        };
        // 溯源：载荷声明 `excludesTrace` 时从完整 settings 派生；旧载荷已含 trace，跳过避免双计。
        let derive_trace = settings
            .transcend_effects
            .as_ref()
            .map_or(true, |payload| payload.excludes_trace);
        let trace_effects = if derive_trace {
            trace.unwrap_or_else(|| {
                crate::trace_effects::collect_trace_effects(
                    tables,
                    settings,
                    settings.transcend_side,
                    Some(char_id),
                )
            })
        } else {
            crate::trace_effects::TraceCollect::default()
        };
        context.build_buffs(
            &carried_buffs,
            &trace_effects.overrides,
            &trace_effects.buffs,
        );
        // BUFF 生效标记：MOD 数据先装配，`禁用` 互斥可一次性定下初始状态
        context.refresh_buff_activation();
        // 技能等级属性化：BUFF / MOD / 自定义 BUFF 的 `E/Q/P技能等级`
        // 汇总后二次装配角色技能与同律武器（此前先用基础等级装配）
        context.refresh_skill_levels();
        // 怪物（TS 严格口径：未知怪物整份失败，见 spec §6.4(1)）
        context.enemy = build_enemy(tables, settings).ok()?;

        // 协战武器类别
        context.team_weapon_categories = [settings.team1_weapon, settings.team2_weapon]
            .into_iter()
            .flatten()
            .map(|id| {
                tables
                    .weapons
                    .get(&id)
                    .map(|source| {
                        let types = source.data.texts("类型");
                        types.get(1).cloned().unwrap_or_default()
                    })
                    .unwrap_or_default()
            })
            .filter(|value| !value.is_empty())
            .collect();

        // 技能字段表与条件BUFF增量均由求值会话按需构建，装配期不做预热。
        Some(context)
    }

    /// 判断角色是否精通该武器类别（自带精通 / 全部类型 / 额外精通）。
    pub fn is_weapon_category_mastered(&self, category: &str) -> bool {
        self.char.mastery.iter().any(|item| item == category)
            || self.char.mastery.iter().any(|item| item == "全部类型")
            || category == self.settings.extra_mastery
    }

    /// 命名空间是否为团队命名空间。
    ///
    /// 主控只认已配置协战角色名 + 槽位别名（镜像 `createTeamResolver(role="main")`）；
    /// 协战 peer 认**全部角色名** + 槽位别名（restricted 语义，`attrOf` 恒不可用）。
    pub fn is_team_namespace(&self, namespace: &str) -> bool {
        if self.restricted_namespaces {
            return is_side_alias(namespace)
                || self
                    .tables
                    .chars
                    .values()
                    .any(|record| record.str_ref("名称") == Some(namespace));
        }
        self.team_side_of(namespace).is_some()
    }

    /// 团队命名空间对应的协战位；未注册（含未配置任何协战）返回 `None`。
    ///
    /// 角色名重名按 assist1 → assist2 取名；槽位别名在任一侧配置了有效角色 id 时全量注册，
    /// 与 TS `createTeamResolver` 的 `index` 顺序一致。
    pub fn team_side_of(&self, namespace: &str) -> Option<AssistSide> {
        let teams = [self.settings.team1, self.settings.team2];
        if !teams.iter().flatten().any(|id| *id > 0) {
            return None;
        }
        for (index, id) in teams.iter().enumerate() {
            let Some(id) = id else { continue };
            if *id > 0 && self.char_name(*id) == Some(namespace) {
                return Some(if index == 0 {
                    AssistSide::Assist1
                } else {
                    AssistSide::Assist2
                });
            }
        }
        match namespace {
            "协战1" | "assist1" => Some(AssistSide::Assist1),
            "协战2" | "assist2" => Some(AssistSide::Assist2),
            _ => None,
        }
    }

    /// 协战位的最新属性表（惰性装配 + 每侧最多一次）。
    ///
    /// `None` 表示该侧不可查询（`teamN` / `teamNWeapon` 未配置、角色或武器查不到）。
    /// `assistN.enabled` 不参与本函数：停用的协战仍可被 `角色名::属性` 查询。
    pub fn peer_attributes(&mut self, side: AssistSide) -> Option<&AttrMap> {
        let index = side.index();
        if self.peer_attrs[index].is_none() {
            let attrs = self
                .peer_context(side)
                .map(|peer| peer.calculate_attributes(false, false));
            self.peer_attrs[index] = Some(attrs);
        }
        self.peer_attrs[index]
            .as_ref()
            .and_then(|value| value.as_ref())
    }

    /// 读取协战位最终属性中的某个字段；缺失按不可解析返回 `None`。
    pub fn peer_attribute(&mut self, side: AssistSide, attribute: &str) -> Option<f64> {
        self.peer_attributes(side)?.get(attribute).copied()
    }

    /// 协战技能命名空间对应的协战位（名称 / safeName / 表达式标识符，assist1 优先）。
    ///
    /// 与 TS `createTeamResolver` 的 `getSkillIndex` 同口径：只看已配置的 `teamN`，
    /// 不看该侧能否装配 build（缺武器时命名空间仍注册，求值恒 0）；peer 上下文内无协战。
    /// 索引按上下文构建一次并缓存（表达式求值的每个命名空间属性都会查询）。
    pub fn peer_skill_side_of(&self, namespace: &str) -> Option<AssistSide> {
        if self.restricted_namespaces {
            return None;
        }
        self.peer_skill_index
            .get_or_init(|| self.build_peer_skill_index())
            .get(namespace)
            .copied()
    }

    /// 命名空间 → 协战位索引：每侧技能的三种写法都注册，先到先得（assist1 → assist2）。
    fn build_peer_skill_index(&self) -> HashMap<String, AssistSide> {
        let mut index = HashMap::new();
        for side in [AssistSide::Assist1, AssistSide::Assist2] {
            let Some(char_id) = Self::side_char_id(&self.settings, side) else {
                continue;
            };
            let Some(record) = self.tables.chars.get(&char_id) else {
                continue;
            };
            for skill in record.objs_ref("技能") {
                let Some(name) = skill.str_ref("名称") else {
                    continue;
                };
                if name.is_empty() {
                    continue;
                }
                for key in [
                    name.to_string(),
                    name.replace('/', "_"),
                    to_expr_identifier(name),
                ] {
                    index.entry(key).or_insert(side);
                }
            }
        }
        index
    }

    /// 是否为协战技能命名空间（任一已配置协战侧；restricted peer 认全部角色技能，恒不可解析）。
    pub fn is_peer_skill_namespace(&self, namespace: &str) -> bool {
        if self.restricted_namespaces {
            return self
                .restricted_skill_names
                .get_or_init(|| {
                    let mut names = HashSet::new();
                    for record in self.tables.chars.values() {
                        for skill in record.objs_ref("技能") {
                            let Some(name) = skill.str_ref("名称") else {
                                continue;
                            };
                            if name.is_empty() {
                                continue;
                            }
                            names.insert(name.to_string());
                            names.insert(name.replace('/', "_"));
                            names.insert(to_expr_identifier(name));
                        }
                    }
                    names
                })
                .contains(namespace);
        }
        self.peer_skill_side_of(namespace).is_some()
    }

    /// 协战技能字段值：在协战 peer 上下文中求值 `${exprName}::${field}.原值`。
    ///
    /// 与 TS `teamResolver.skillFieldOf` 同语义：命名空间按名称 / safeName / 表达式标识符消歧后
    /// 统一用表达式标识符求值；peer 内团队命名空间仍为 0。不可解析返回 `None`（调用方按 0）。
    pub fn peer_skill_field(
        &mut self,
        side: AssistSide,
        namespace: &str,
        field: &str,
    ) -> Option<f64> {
        let key = (side.index() as u8, namespace.to_string(), field.to_string());
        if let Some(cached) = self.peer_skill_values.get(&key) {
            return *cached;
        }
        let value = self
            .peer_skill_expr_name(side, namespace)
            .and_then(|name| self.evaluate_peer_skill(side, &format!("{name}::{field}.原值")))
            .filter(|value| value.is_finite());
        self.peer_skill_values.insert(key, value);
        value
    }

    /// 命名空间 → 技能表达式标识符（peer 静态技能表口径）。
    fn peer_skill_expr_name(&self, side: AssistSide, namespace: &str) -> Option<String> {
        let char_id = Self::side_char_id(&self.settings, side)?;
        let record = self.tables.chars.get(&char_id)?;
        record.objs_ref("技能").iter().find_map(|skill| {
            let name = skill.str_ref("名称")?;
            if name.is_empty() {
                return None;
            }
            (name == namespace
                || name.replace('/', "_") == namespace
                || to_expr_identifier(name) == namespace)
                .then(|| to_expr_identifier(name))
        })
    }

    /// 在 peer 求值会话中执行表达式；解析 / 求值失败按不可解析返回 `None`。
    fn evaluate_peer_skill(&mut self, side: AssistSide, expression: &str) -> Option<f64> {
        let peer = self.peer_context(side)?;
        let mut evaluator = crate::ast_eval::Evaluator::new(peer);
        evaluator.evaluate(expression).ok()
    }

    /// 协战 peer 上下文（惰性装配 + 每侧最多一次，与 `peer_attrs` 并列复用）。
    fn peer_context(&mut self, side: AssistSide) -> Option<&mut BuildContext<'a>> {
        let index = side.index();
        if self.peer_contexts[index].is_none() {
            let context = self.build_peer_context(side);
            self.peer_contexts[index] = Some(context);
        }
        self.peer_contexts[index]
            .as_mut()?
            .as_mut()
            .map(|context| context.as_mut())
    }

    /// 按 `createAssistBuildFromSettings` 口径装配 peer 上下文。
    fn build_peer_context(&self, side: AssistSide) -> Option<Box<BuildContext<'a>>> {
        assemble_assist_side(self.tables, &self.settings, side, self.char.id)
    }

    /// 协战位角色 id（`teamN` 为正数时有效）。
    fn side_char_id(settings: &CharSettings, side: AssistSide) -> Option<i64> {
        match side {
            AssistSide::Assist1 => settings.team1,
            AssistSide::Assist2 => settings.team2,
        }
        .filter(|id| *id > 0)
    }

    /// 角色名（与 TS `charMap.get(charId)` 一致，不做 6 位 id 右移）。
    fn char_name(&self, char_id: i64) -> Option<&str> {
        self.tables.chars.get(&char_id)?.str_ref("名称")
    }

    /// 魔灵生效技能等级；对应上游 `getEffectivePetLevel`。
    ///
    /// = 突破等级 + 潜质加成（如「老道」+1），钳制到 0-4。该值同时是魔灵技能 BUFF 的等级。
    pub fn effective_pet_level(&self) -> f64 {
        let base = if self.settings.pet_level.is_finite() {
            self.settings.pet_level
        } else {
            3.0
        };
        (base + self.trait_pet_level_bonus()).clamp(0.0, 4.0)
    }

    /// 潜质带来的魔灵技能等级加成；对应上游 `getTraitPetLevelBonus`。
    ///
    /// 只有「老道」（基础潜质 id 1030）提供 +1——这类效果无法用属性表达。
    fn trait_pet_level_bonus(&self) -> f64 {
        self.settings
            .traits
            .iter()
            .flatten()
            .filter(|(bid, _)| *bid == 1030)
            .count() as f64
    }

    /// 魔灵主动技的原始冷却（秒）；对应上游 `getPetBaseCd`。
    pub fn pet_base_cd(&self) -> f64 {
        if self.settings.pet_id == 0 {
            return 0.0;
        }
        self.tables
            .pets
            .get(&self.settings.pet_id)
            .map(|pet| pet.obj("主动").num_or("cd", 0.0))
            .unwrap_or(0.0)
    }

    /// 魔灵主动技的效果持续时间（秒）；对应上游 `getPetActiveDuration`。
    ///
    /// 数据里没有独立的持续字段，时长写在描述里（形如「持续{}秒」）：
    /// 数出该占位符在描述中的序号，再取 `主动.值[序号][档位]`。
    fn pet_active_duration(&self, level_index: f64) -> f64 {
        let Some(pet) = self.tables.pets.get(&self.settings.pet_id) else {
            return 0.0;
        };
        let active = pet.obj("主动");
        let description = active.str_or_empty("描述");
        if description.is_empty() {
            return 0.0;
        }
        // 逐个扫描 `{}` / `{%}`，找到后面紧跟「秒」的那个
        let chars: Vec<char> = description.chars().collect();
        let mut placeholder_index: Option<usize> = None;
        let mut seen = 0usize;
        let mut index = 0;
        while index < chars.len() {
            if chars[index] == '{' {
                let percent = chars.get(index + 1) == Some(&'%');
                let close = if percent { index + 2 } else { index + 1 };
                if chars.get(close) == Some(&'}') {
                    // 紧跟「秒」的 `{}`（非 `{%}`）即时长占位符
                    if !percent && chars.get(close + 1) == Some(&'秒') {
                        placeholder_index = Some(seen);
                        break;
                    }
                    seen += 1;
                    index = close + 1;
                    continue;
                }
            }
            index += 1;
        }
        let Some(position) = placeholder_index else {
            return 0.0;
        };
        // `主动.值` 是「一行一个占位符」的二维数组：`[[档位值…], …]`，
        // 因此第 `position` 行即该占位符的各档位取值。
        let Some(serde_json::Value::Array(rows)) = active.value("值") else {
            return 0.0;
        };
        let Some(serde_json::Value::Array(slots)) = rows.get(position) else {
            return 0.0;
        };
        if slots.is_empty() {
            return 0.0;
        }
        let pick = level_index.max(0.0).min((slots.len() - 1) as f64) as usize;
        slots[pick].as_f64().unwrap_or(0.0)
    }

    /// 潜质提供的魔灵CD缩减总和；对应上游 `getTraitCdReduce`。
    pub fn trait_cd_reduce(&self) -> f64 {
        let mut reduce = 0.0;
        for (bid, level) in self.settings.traits.iter().flatten() {
            let Some(trait_record) = self
                .tables
                .pet_traits
                .get(bid)
                .and_then(|levels| levels.get(&(*level as u32)))
            else {
                continue;
            };
            let buff_name = format!("魔灵潜质:{}", trait_record.str_ref("name").unwrap_or(""));
            if let Some(raw) = self.tables.buffs.get(&buff_name).cloned() {
                let trait_level = *level;
                let buff = self.tables.templates.buff_cached(
                    &buff_name,
                    Some(trait_level),
                    None,
                    None,
                    || LeveledBuff::new(raw, Some(trait_level)),
                );
                if let Some(value) = buff.property("魔灵CD缩减") {
                    reduce += value;
                }
            }
        }
        reduce.clamp(0.0, 1.0)
    }

    /// 魔灵主动技的生效覆盖率；对应上游 `resolvePetCoverage`。
    ///
    /// 自动模式按「效果持续时间 / 实际冷却（原始冷却 × (1 - 缩减)）」；
    /// 无法自动计算（无主动技 / 无时长占位符 / 冷却为 0）时退回手动值。
    fn resolve_pet_coverage(&self, _pet: &Record, level_index: f64) -> f64 {
        let clamp = |value: f64| {
            // 非有限值回落满覆盖（上游 `getCoverageFromCdReduce` 口径）：
            // `.clamp()` 在 NaN 输入时返回 NaN，会改变该回落语义，故保留旧链。
            #[allow(clippy::manual_clamp)]
            if value.is_finite() {
                value.max(0.0).min(1.0)
            } else {
                1.0
            }
        };
        if !self.settings.pet_auto_coverage {
            return clamp(self.settings.pet_coverage);
        }
        let duration = self.pet_active_duration(level_index);
        let cooldown = self.pet_base_cd() * (1.0 - self.trait_cd_reduce());
        if duration == 0.0 || cooldown <= 0.0 {
            return clamp(self.settings.pet_coverage);
        }
        clamp(duration / cooldown)
    }

    /// 按当前角色技能等级重建同律武器（装配起点与技能等级二次装配共用）。
    ///
    /// 关键：数据包里同律武器**没有** `技能` 字段——它的技能是上游在运行时
    /// 从角色技能里筛出来拼的（`CharBuild.set char`）：
    /// 取 `同律武器.skill`（默认 `[1]`，即下标 1 的角色技能）作为来源技能，
    /// 把其中名称匹配 `同律武器.filter`（默认 `伤害`）且以「伤害」结尾的字段
    /// 汇成一条 `同律武器伤害` 技能。少这一步，同律武器的伤害字段会整体取不到。
    fn rebuild_skill_weapon(&mut self) {
        let Some(mut raw) = self.char.raw.objs("同律武器").into_iter().next() else {
            self.skill_weapon = None;
            return;
        };
        // 同律技能等级取来源技能的最终等级（无来源时退回被动等级，
        // 与 Python SDK 口径一致；上游 `resolveCharSkillLevel(this.skillLevel, syncSourceIndex)`）。
        // 注意：必须在聚合技能写回前读取原始 `skill` 下标（上游同顺序）。
        let sync_index = skill_sync_source_index(&raw);
        // 上游 TS 无条件覆盖 `uweaponData.技能`（`set char` 每次重算）。
        // 必须同样无条件重写：TS 引擎会**原地改共享武器记录**塞入烘焙过的聚合技能，
        // 这份记录随后被序列进 wasm 会话 tables；若因记录里已有 `技能` 就跳过聚合，
        // 整份会话就被钉死在第一个 UI 构筑的技能等级上（收益计算失真）。
        if let Some(aggregated) = aggregate_skill_weapon_fields(&raw, &self.char) {
            raw.insert("技能", serde_json::json!([aggregated]));
        }
        self.skill_weapon = Some(LeveledSkillWeapon::build(
            &raw,
            Some(resolve_skill_level(&self.char_skill_levels, sync_index)),
            Some(self.settings.char_level),
            &crate::const_tables::COMMON_LEVEL_UP,
        ));
    }

    /// 技能等级属性池 `[E, Q, P]`：=`E/Q/P技能等级` 属性的**静态数值**聚合（不是最终等级）。
    ///
    /// 对应 TS `getStaticSkillLevelBonus`：字符串表达式 attr 在 `apply_buff_attr` 求值后
    /// 会回写 `props`，这里扣掉；被 MOD 禁用 / 条件 BUFF 本就不进来源表，扣减同样跳过。
    pub fn skill_level_bonus(&mut self) -> [f64; 3] {
        self.ensure_source_table();
        let keys = ["E技能等级", "Q技能等级", "P技能等级"];
        let mut bonus = [0.0; 3];
        for (slot, key) in keys.iter().enumerate() {
            bonus[slot] = self.total_bonus(key, "角色", true);
        }
        for (index, buff) in self.buffs.iter().enumerate() {
            if buff.attr_expressions.is_empty()
                || !self.is_buff_active(index)
                || !Self::in_plain_slot(buff)
                || buff.is_field_conditional()
            {
                continue;
            }
            for (slot, key) in keys.iter().enumerate() {
                if buff.attr_expressions.iter().any(|(name, _)| name == key) {
                    bonus[slot] -= buff.props.get(*key).copied().unwrap_or(0.0);
                }
            }
        }
        bonus
    }

    /// 按 `E/Q/P技能等级` 属性池二次装配技能等级。
    ///
    /// 最终等级 = `clamp(round(base + Σ三键), 1..30)`（与 TS `resolveEffectiveSkillLevels`
    /// 同口径）；等级变化时用 `char_cached` 重建角色技能、重放技能替换、重建同律武器。
    /// 幂等：属性池不变时重复调用不再重建。
    pub fn refresh_skill_levels(&mut self) {
        // 不按「加成为零」提前返回：最后一个三键来源被移除时（MOD 回滚 / BUFF 失效）
        // 等级必须回到基础值；幂等由「levels 与当前值比较」保证。
        let bonus = self.skill_level_bonus();
        let levels = crate::transcend::add_skill_levels(self.settings.char_skill_level, bonus);
        if levels == self.char_skill_levels {
            return;
        }
        self.char_skill_levels = levels;
        let lookup_id =
            crate::models::normalize_team_char_id(Some(self.char.id)).unwrap_or(self.char.id);
        let char_level = self.settings.char_level;
        let raw = self.char.raw.clone();
        let mut char =
            self.tables
                .templates
                .char_cached(lookup_id, Some(char_level), &levels, || {
                    LeveledChar::new(
                        raw.clone(),
                        Some(char_level),
                        &levels,
                        &crate::const_tables::COMMON_LEVEL_UP,
                    )
                });
        // 技能替换与装配起点同序：替换后的字段供同律武器聚合读取
        if let Some(effects) = self.transcend_effects() {
            crate::transcend::apply_skill_replacements(
                &mut char.skills,
                &effects.skill_replacements,
            );
        }
        self.char = char;
        self.rebuild_skill_weapon();
        self.sync_inherited_skill_weapon();
        // 武器技能列表按等级派生（含 MOD 替换），等级变化后必须重建
        self.skill_lists = std::sync::OnceLock::new();
    }

    /// 同律武器继承近战/远程时同步伤害类型；对应上游 `syncInheritedSkillWeapon`。
    fn sync_inherited_skill_weapon(&mut self) {
        let Some(skill_weapon) = self.skill_weapon.as_mut() else {
            return;
        };
        let Some(inherit) = skill_weapon.inherit.clone() else {
            return;
        };
        let source = if inherit == "melee" {
            &self.melee_weapon
        } else {
            &self.ranged_weapon
        };
        if source.is_empty() {
            return;
        }
        skill_weapon.damage_type = source.damage_type.clone();
    }

    /// 该 BUFF 实例是否在装配排除集中（收益移除口径用）。
    /// 排除条目不带来源时按名匹配（潜质 / 魔灵 / 旧的按名口径）；
    /// 带来源时还要求实例原始记录的 `source` 逐字段同值（派生 BUFF 同名多来源互不牵连）。
    fn is_buff_excluded(&self, name: &str, raw: &crate::record::Record) -> bool {
        self.excluded_buffs
            .iter()
            .any(|excluded| excluded.matches(name, raw))
    }

    /// 当前构筑位对应的升华效果集；`peer_settings` 会把 `transcend_side` 切到协战侧。
    fn transcend_effects(&self) -> Option<&crate::config::TranscendEffectSet> {
        self.settings
            .transcend_effects
            .as_ref()?
            .for_side(self.settings.transcend_side)
    }

    /// 装配 BUFF 列表；对应上游构造函数里的 `buffs` / `dynamicBuffs` 划分。
    ///
    /// 上游口径：有 `code` **且**没有普通属性的 BUFF 只进 `dynamicBuffs`；
    /// 有 `code` 但同时有普通属性的复合 BUFF 两边都进（普通属性先汇总，code 后施加）。
    /// TS 工厂口径：配置点名的手动 BUFF 查不到时静默丢弃（旧存档引用已删行的兼容）。
    /// 魔灵潜质 / 魔灵本体按存在性跳过（玩法潜质与未实装被动不产生属性）。
    fn build_buffs(
        &mut self,
        carried: &[crate::models::LeveledBuff],
        overrides: &[crate::trace_effects::TraceOverride],
        trace_buffs: &[crate::models::LeveledBuff],
    ) {
        crate::prof!("context::build_buffs");
        // 旧载荷（未声明 excludesCarried/Trace）由 TS 按归一化设置预组装：手动条目过滤已做，Rust 不再重复
        let legacy_payload = self
            .settings
            .transcend_effects
            .as_ref()
            .is_some_and(|payload| !payload.excludes_carried && !payload.excludes_trace);
        let mut buffs: Vec<LeveledBuff> = Vec::new();
        // 过滤开关与队内角色 id 与条目无关：循环外算一次（autobuild 每个候选都会重建上下文）
        let filter_manual_buffs = !legacy_payload && !self.settings.bypass_buff_filters;
        let team_char_ids = [
            Some(self.char.id),
            crate::models::normalize_team_char_id(self.settings.team1),
            crate::models::normalize_team_char_id(self.settings.team2),
        ]
        .into_iter()
        .flatten()
        .collect::<Vec<_>>();
        for (name, level, coverage) in &self.settings.buffs {
            let coverage_value = *coverage;
            let level_value = *level;
            let instance = if name == "自定义BUFF" {
                // 自定义 BUFF：从配置里现拼一条新格式记录（数值进 `attr` 表）
                let mut custom = LeveledBuff::new(
                    crate::models::custom_buff_record(&self.settings.custom_buff),
                    Some(level_value),
                );
                if let Some(value) = coverage_value {
                    custom.coverage = value;
                    custom.update_properties();
                }
                custom
            } else {
                let Some(raw) = self.tables.buffs.get(name).cloned() else {
                    // TS 工厂口径：已删行的旧引用静默丢弃（旧存档兼容）
                    continue;
                };
                if filter_manual_buffs {
                    // 武器 / 魔之楔自动提供的同名条目、在队角色已被溯源接管的旧 `*溯` 条目：不再手动注入（TS 工厂同口径）
                    let auto_provided = raw.obj("条件").value("武器").is_some()
                        || !raw.obj("条件").nums("魔之楔").is_empty();
                    let own_legacy_trace = raw.id("id").is_some_and(|owner_id| {
                        crate::trace_effects::is_team_legacy_trace_buff(
                            self.tables,
                            owner_id,
                            name,
                            &team_char_ids,
                        )
                    });
                    if auto_provided || own_legacy_trace {
                        continue;
                    }
                }
                let buff_name = name.clone();
                // 溯源规则命中同名手动 BUFF：先用覆盖后的记录构造，跳过模板缓存
                if overrides.iter().any(|item| item.target == buff_name) {
                    let mut built = LeveledBuff::new(
                        crate::trace_effects::apply_overrides(&raw, overrides),
                        Some(level_value),
                    );
                    if let Some(value) = coverage_value {
                        built.coverage = value;
                        built.update_properties();
                    }
                    built
                } else {
                    self.tables.templates.buff_cached(
                        &buff_name,
                        Some(level_value),
                        None,
                        coverage_value,
                        || {
                            let mut built = LeveledBuff::new(raw, Some(level_value));
                            if let Some(value) = coverage_value {
                                built.coverage = value;
                                built.update_properties();
                            }
                            built
                        },
                    )
                }
            };
            buffs.push(instance);
        }

        // 魔灵潜质：`[基础潜质 id, 等级]` → 名称 `魔灵潜质:<潜质名>` 的 BUFF。
        // 无对应 BUFF 的潜质（如「拾取范围」这类玩法潜质）不产生属性，跳过。
        for slot in &self.settings.traits {
            let Some((bid, level)) = slot else { continue };
            let Some(trait_record) = self
                .tables
                .pet_traits
                .get(bid)
                .and_then(|levels| levels.get(&(*level as u32)))
            else {
                continue;
            };
            let buff_name = format!("魔灵潜质:{}", trait_record.str_ref("name").unwrap_or(""));
            let trait_level = *level;
            let Some(raw) = self.tables.buffs.get(&buff_name).cloned() else {
                continue;
            };
            // 收益移除口径：潜质 BUFF 排除（上游 `魔灵潜质:激进` 这类移除此前恒为 0）。
            if self.is_buff_excluded(&buff_name, &raw) {
                continue;
            }
            buffs.push(self.tables.templates.buff_cached(
                &buff_name,
                Some(trait_level),
                None,
                None,
                || LeveledBuff::new(raw, Some(trait_level)),
            ));
        }

        // 魔灵自身：被动物按魔灵名，主动技按 `魔灵名(主动)`，等级取「生效技能等级」。
        let pet_level = self.effective_pet_level();
        if let Some(pet) = self.tables.pets.get(&self.settings.pet_id) {
            let pet_name = pet.text("名称");
            // 收益移除口径：魔灵被动排除（上游按名过滤只摘该 BUFF，主动保留）。
            let passive_raw = self.tables.buffs.get(&pet_name).cloned();
            if !passive_raw
                .as_ref()
                .is_some_and(|raw| self.is_buff_excluded(&pet_name, raw))
            {
                if let Some(raw) = passive_raw {
                    let passive_name = pet_name.clone();
                    buffs.push(self.tables.templates.buff_cached(
                        &passive_name,
                        Some(pet_level),
                        None,
                        None,
                        || LeveledBuff::new(raw, Some(pet_level)),
                    ));
                }
            }
            let active_name = format!("{}(主动)", pet_name);
            // 收益移除口径：魔灵主动排除（被动保留）。
            let active_raw = self.tables.buffs.get(&active_name).cloned();
            if !active_raw
                .as_ref()
                .is_some_and(|raw| self.is_buff_excluded(&active_name, raw))
            {
                let active_coverage = self.resolve_pet_coverage(pet, pet_level);
                if let Some(raw) = active_raw {
                    buffs.push(self.tables.templates.buff_cached(
                        &active_name,
                        Some(pet_level),
                        None,
                        Some(active_coverage),
                        || {
                            // 主动技按覆盖率缩放（自动模式按「时长 / 实际冷却」折算）
                            let mut active = LeveledBuff::new(raw, Some(pet_level));
                            active.coverage = active_coverage;
                            active.update_properties();
                            active
                        },
                    ));
                }
            }
        }

        // 装备来源 BUFF：与 TS 同序（手动 BUFF → 潜质 → 魔灵 → 装备来源 → 溯源 / 升华）
        {
            crate::prof!("build_buffs::carried");
            for buff in carried {
                if self.is_buff_excluded(&buff.name, &buff.raw) {
                    continue;
                }
                buffs.push(buff.clone());
            }
            for buff in trace_buffs {
                if self.is_buff_excluded(&buff.name, &buff.raw) {
                    continue;
                }
                buffs.push(buff.clone());
            }
        }

        // 升华合成 BUFF 追加在最后：与 TS 工厂同序（手动 BUFF → 潜质 → 魔灵 → 升华）
        if let Some(effects) = self.transcend_effects() {
            crate::prof!("build_buffs::transcend");
            crate::transcend::append_buffs(&mut buffs, &effects.buffs, &self.excluded_buffs);
        }

        // 双槽位语义（上游「同一实例同时位于两个槽位」）：`buffs` 存全部实例，
        // `dynamic_buffs` 只记下标。无深拷贝，复合 BUFF 两槽天然同一份。
        self.buffs = buffs;
        self.dynamic_buffs = self
            .buffs
            .iter()
            .enumerate()
            .filter(|(_, buff)| buff.code.is_some())
            .map(|(index, _)| index)
            .collect();
    }

    /// 命中率：取某属性的总加成（加法）；对应上游 `getTotalBonus`。
    pub fn total_bonus(&self, attribute: &str, prefix: &str, include_mods: bool) -> f64 {
        crate::prof!("context::total_bonus");
        // 聚合只读：`追加伤害` 只由七分量求和产生，不接受任何独立输入
        if attribute == LEGACY_ADDITIONAL_DAMAGE_KEY {
            return ADDITIONAL_DAMAGE_KEYS
                .iter()
                .map(|key| self.total_bonus(key, prefix, include_mods))
                .sum();
        }
        let scope = prefix_scope(prefix);
        let mut bonus = 0.0;

        // 角色自带加成
        if prefix == "角色" || attribute != "攻击" {
            bonus += self
                .source_table
                .char
                .get(attribute)
                .copied()
                .unwrap_or(0.0);
        }
        // 近战武器
        if (scope == "角色" || (scope == "近战" && attribute != "攻击"))
            && self.melee_weapon.forge_effective
        {
            bonus += self
                .source_table
                .melee
                .get(attribute)
                .copied()
                .unwrap_or(0.0);
        }
        // 远程武器
        if (scope == "角色" || (scope == "远程" && attribute != "攻击"))
            && self.ranged_weapon.forge_effective
        {
            bonus += self
                .source_table
                .ranged
                .get(attribute)
                .copied()
                .unwrap_or(0.0);
        }

        // MOD 词条
        bonus += self.sum_mods(attribute, scope, include_mods);

        let buff_in_scope = is_buff_in_scope(attribute, scope);
        // 近战/远程作用域下 攻击/增伤/阵营增伤 只取该作用域自身的加成，不叠加通用池
        // （阵营增伤与 增伤 同口径：角色侧已含 BUFF，武器面板只取本槽 MOD，避免 BUFF 重复计入）
        let shared_pool = scope == "角色"
            || (attribute != "攻击"
                && attribute != "增伤"
                && !is_faction_bonus_attribute(attribute));
        if buff_in_scope && shared_pool {
            bonus += self
                .source_table
                .buffs
                .get(attribute)
                .copied()
                .unwrap_or(0.0);
            bonus += self
                .source_table
                .mods_buff_props
                .get(attribute)
                .copied()
                .unwrap_or(0.0);
        }
        if shared_pool {
            bonus += self
                .source_table
                .weapon_buff_props
                .get(attribute)
                .copied()
                .unwrap_or(0.0);
        }
        bonus
    }

    /// 同 `total_bonus`，但**不含 BUFF 共享池**（BUFF / MOD 效果层 / 武器效果层）。
    ///
    /// 攻击细分乘区按来源做精确度短路时，由 `attack_type_buff_bonus` 单独聚合 BUFF，
    /// 避免同一 BUFF 被多个候选键重复计入（对应上游 `getTotalBonus(..., { includeBuffs: false })`）。
    pub fn total_bonus_without_buffs(
        &self,
        attribute: &str,
        prefix: &str,
        include_mods: bool,
    ) -> f64 {
        crate::prof!("context::total_bonus_without_buffs");
        if attribute == LEGACY_ADDITIONAL_DAMAGE_KEY {
            return ADDITIONAL_DAMAGE_KEYS
                .iter()
                .map(|key| self.total_bonus_without_buffs(key, prefix, include_mods))
                .sum();
        }
        let scope = prefix_scope(prefix);
        let mut bonus = 0.0;

        if prefix == "角色" || attribute != "攻击" {
            bonus += self
                .source_table
                .char
                .get(attribute)
                .copied()
                .unwrap_or(0.0);
        }
        if (scope == "角色" || (scope == "近战" && attribute != "攻击"))
            && self.melee_weapon.forge_effective
        {
            bonus += self
                .source_table
                .melee
                .get(attribute)
                .copied()
                .unwrap_or(0.0);
        }
        if (scope == "角色" || (scope == "远程" && attribute != "攻击"))
            && self.ranged_weapon.forge_effective
        {
            bonus += self
                .source_table
                .ranged
                .get(attribute)
                .copied()
                .unwrap_or(0.0);
        }
        bonus += self.sum_mods(attribute, scope, include_mods);
        bonus
    }

    /// 同 `total_bonus_mul`，但**不含 BUFF 共享池**（对应上游 `includeBuffs: false`）。
    pub fn total_bonus_mul_without_buffs(
        &self,
        attribute: &str,
        prefix: &str,
        include_mods: bool,
    ) -> f64 {
        crate::prof!("context::total_bonus_mul_without_buffs");
        let scope = prefix_scope(prefix);
        let mut bonus = 1.0;
        if let Some(value) = self.char.bonus.num(attribute) {
            bonus *= 1.0 + value;
        }
        if include_mods {
            bonus *= self.scoped_mods_mul_bonus(attribute, scope);
        }
        bonus - 1.0
    }

    /// BUFF 共享池在攻击细分乘区上的合计：同一来源命中多个候选键时只取最精确的一档（短路），
    /// 不逐层累加；不同来源之间互不影响。对应上游 `getWeaponAttackTypeBuffBonus`。
    /// @param keys 候选键（从最精确到最宽泛）
    /// @param multiplicative 是否按独立乘区 `Π(1+v)` 聚合
    pub fn attack_type_buff_bonus(&self, keys: &[String], multiplicative: bool) -> f64 {
        crate::prof!("context::attack_type_buff_bonus");
        let mut total = if multiplicative { 1.0 } else { 0.0 };
        for (index, buff) in self.buffs.iter().enumerate() {
            if !self.is_buff_active(index) {
                continue;
            }
            // 与 `buffs_mul_bonus` / 来源表同口径：code-only 动态 BUFF 不进共享池。
            if !Self::in_plain_slot(buff) {
                continue;
            }
            if buff.is_field_conditional() {
                continue;
            }
            for key in keys {
                if let Some(value) = buff.property(key) {
                    if multiplicative {
                        total *= 1.0 + value;
                    } else {
                        total += value;
                    }
                    break;
                }
            }
        }
        if multiplicative { total - 1.0 } else { total }
    }

    /// MOD 效果层（`mods_buff_props`）与武器效果层（`weapon_buff_props`）在攻击细分乘区上的合计。
    /// 与 BUFF 共享池同口径：每层按候选键精确度短路，只取最精确的一档，避免同一效果被多层重复计入。
    /// 对应上游 `getWeaponAttackTypeEffectBonus`。
    pub fn attack_type_effect_bonus(&self, keys: &[String]) -> f64 {
        crate::prof!("context::attack_type_effect_bonus");
        let mut total = 0.0;
        for pool in [
            &self.source_table.mods_buff_props,
            &self.source_table.weapon_buff_props,
        ] {
            for key in keys {
                if let Some(value) = pool.get(key) {
                    total += value;
                    break;
                }
            }
        }
        total
    }

    /// MOD 词条合计；对应上游 `sumModsFromTable`。
    fn sum_mods(&self, attribute: &str, scope: &str, include_mods: bool) -> f64 {
        crate::prof!("context::sum_mods");
        if !include_mods {
            return 0.0;
        }
        // 这些属性可以从角色槽穿透到武器槽（`match` 按长度分派，比线性 `contains` 快）。
        let penetrates = matches!(
            attribute,
            "暴击"
                | "暴伤"
                | "触发"
                | "攻速"
                | "充盈转化"
                | "召唤物攻击速度转化"
                | "召唤物范围转化"
        );
        if penetrates {
            let mut bonus = self
                .source_table
                .mods_char
                .get(attribute)
                .copied()
                .unwrap_or(0.0);
            if scope != "角色" {
                bonus += scope_bucket_index(scope)
                    .and_then(|index| self.source_table.mods_by_scope[index].get(attribute))
                    .copied()
                    .unwrap_or(0.0);
            }
            return bonus;
        }
        if scope.is_empty() {
            self.source_table
                .mods_all
                .get(attribute)
                .copied()
                .unwrap_or(0.0)
        } else {
            scope_bucket_index(scope)
                .and_then(|index| self.source_table.mods_by_scope[index].get(attribute))
                .copied()
                .unwrap_or(0.0)
        }
    }

    /// 该作用域的 MOD 列表；对应上游 `getScopedMods`。
    pub fn scoped_mods(&self, scope: &str) -> Vec<&LeveledMod> {
        self.iter_mods()
            .filter(|mod_| mod_.in_scope(scope))
            .collect()
    }

    /// 遍历全部 MOD（含中枢）。
    pub fn iter_mods(&self) -> impl DoubleEndedIterator<Item = &LeveledMod> {
        self.char_mods
            .iter()
            .chain(self.melee_mods.iter())
            .chain(self.ranged_mods.iter())
            .chain(self.skill_mods.iter())
            .chain(self.aura_mod.iter())
    }

    /// 可变遍历全部 MOD（含中枢，与 [`Self::iter_mods`] 同序）。
    fn iter_mods_mut(&mut self) -> impl DoubleEndedIterator<Item = &mut LeveledMod> {
        self.char_mods
            .iter_mut()
            .chain(self.melee_mods.iter_mut())
            .chain(self.ranged_mods.iter_mut())
            .chain(self.skill_mods.iter_mut())
            .chain(self.aura_mod.iter_mut())
    }

    /// MOD 乘法聚合 `Π(1+v)`；对应上游 `getScopedModsMulBonus`。
    pub fn scoped_mods_mul_bonus(&self, attribute: &str, scope: &str) -> f64 {
        crate::prof!("context::scoped_mods_mul_bonus");
        let mut product = 1.0;
        for mod_ in self.scoped_mods(scope) {
            if let Some(value) = mod_.add_attr_value(attribute) {
                product *= 1.0 + value;
            }
        }
        product
    }

    /// 指定作用域的 MOD 词条合计（只含 MOD，不含 BUFF / 武器效果）；
    /// 对应上游 `getModsScopeBonus`。
    pub fn scoped_mods_bonus(&self, attribute: &str, scope: &str) -> f64 {
        if scope.is_empty() {
            self.source_table
                .mods_all
                .get(attribute)
                .copied()
                .unwrap_or(0.0)
        } else {
            scope_bucket_index(scope)
                .and_then(|index| self.source_table.mods_by_scope[index].get(attribute))
                .copied()
                .unwrap_or(0.0)
        }
    }

    /// 普通槽位成员判定：无 `code` 的全部参与；有 `code` 的仅含普通属性的复合 BUFF 参与。
    fn in_plain_slot(buff: &LeveledBuff) -> bool {
        buff.code.is_none() || !buff.props.is_empty()
    }

    /// 该 BUFF 是否被已装备 MOD 禁用（数据 `禁用` 命中任一 MOD id）。
    pub(crate) fn buff_disabled_by_mods(&self, buff: &LeveledBuff) -> bool {
        if buff.disabled_by.is_empty() {
            return false;
        }
        self.iter_mods()
            .any(|mod_| buff.disabled_by.contains(&mod_.id))
    }

    /// 重算全部 BUFF 的生效标记；返回是否有变化。
    ///
    /// 生效状态只由「已装备 MOD id」与 BUFF 数据的 `禁用` 决定，MOD 增删后必须重算；
    /// 状态变化会使来源表失效（调用方据此走全量重建）。
    pub fn refresh_buff_activation(&mut self) -> bool {
        let mut changed = self.buff_active.len() != self.buffs.len();
        self.buff_active.resize(self.buffs.len(), true);
        for index in 0..self.buffs.len() {
            let active = !self.buff_disabled_by_mods(&self.buffs[index]);
            if self.buff_active[index] != active {
                self.buff_active[index] = active;
                changed = true;
            }
        }
        changed
    }

    /// BUFF 下标对应的生效标记（越界按 true，兼容时间轴等追加路径）。
    fn is_buff_active(&self, index: usize) -> bool {
        self.buff_active.get(index).copied().unwrap_or(true)
    }

    /// 动态槽位实例迭代（装配序）。
    pub fn dynamic_buff_iter(&self) -> impl Iterator<Item = &LeveledBuff> {
        self.dynamic_buffs
            .iter()
            .filter(|index| self.is_buff_active(**index))
            .filter_map(|index| self.buffs.get(*index))
    }

    /// 全部 BUFF 的乘法聚合 `Π(1+v)`；对应上游 `getBuffsMulBonus`。
    pub fn buffs_mul_bonus(&self, attribute: &str) -> f64 {
        let mut product = 1.0;
        for (index, buff) in self.buffs.iter().enumerate() {
            // 被已装备 MOD 禁用的 BUFF 不参与乘法聚合
            if !self.is_buff_active(index) {
                continue;
            }
            if !Self::in_plain_slot(buff) {
                continue;
            }
            // 条件BUFF（技能/tag限定）只对命中条件的字段生效，不参与全局乘法聚合
            if buff.is_field_conditional() {
                continue;
            }
            if let Some(value) = buff.property(attribute) {
                product *= 1.0 + value;
            }
        }
        product
    }

    /// 减伤（独立递减）；对应上游 `getTotalBonusReduce`。
    pub fn total_bonus_reduce(&self, attribute: &str, prefix: Option<&str>) -> f64 {
        crate::prof!("context::total_bonus_reduce");
        let mut bonus = 0.0;
        for mod_ in self.iter_mods() {
            if let Some(scope) = prefix
                && !scope.is_empty()
                && mod_.kind != scope
            {
                continue;
            }
            if let Some(value) = mod_.props.get(attribute).copied() {
                bonus = 1.0 - (1.0 - bonus) * (1.0 - value);
            }
        }
        for (index, buff) in self.buffs.iter().enumerate() {
            // 被已装备 MOD 禁用的 BUFF 不参与减伤聚合
            if !self.is_buff_active(index) {
                continue;
            }
            if !Self::in_plain_slot(buff) {
                continue;
            }
            // 条件BUFF（技能/tag限定）只对命中条件的字段生效，不参与全局减伤聚合
            if buff.is_field_conditional() {
                continue;
            }
            if let Some(value) = buff.property(attribute) {
                bonus = 1.0 - (1.0 - bonus) * (1.0 - value);
            }
        }
        bonus
    }

    /// 乘法加成净增量；对应上游 `getTotalBonusMul`。
    pub fn total_bonus_mul(&self, attribute: &str, prefix: &str, include_mods: bool) -> f64 {
        crate::prof!("context::total_bonus_mul");
        let scope = prefix_scope(prefix);
        let mut bonus = 1.0;
        if let Some(value) = self.char.bonus.num(attribute) {
            bonus *= 1.0 + value;
        }
        if include_mods {
            bonus *= self.scoped_mods_mul_bonus(attribute, scope);
        }
        let buff_in_scope = is_buff_in_scope(attribute, scope);
        let shared_pool = scope == "角色" || attribute != "独立增伤";
        if buff_in_scope && shared_pool {
            bonus *= self.buffs_mul_bonus(attribute);
        }
        bonus - 1.0
    }

    /// 清掉属性派生缓存（条件增量 + 技能字段表）。
    ///
    /// 每个 `memo.bump*` 同步点必须同步调用：派生缓存的键是 `memo.version`，
    /// 状态变更（条件 MOD 改写、BUFF attr 刷新、BUFF 入列/等级变更）不清空就会静默读旧值。
    /// 调用方自查清单：`apply_conditions` / `apply_buff_attr`（条件改写分支）、
    /// `push_buff_to_slots`（BUFF 入列）、`refresh_skill_fields`（重算前）。
    pub(crate) fn invalidate_derived(&mut self) {
        self.conditional_props_cache = None;
    }

    /// 取当前构筑全部条件BUFF的字段级属性增量列表；对应上游 `getConditionalBuffPropsList`。
    ///
    /// 静态条件BUFF按 `技能` + `tag` 聚合同条件的数值（乘法池属性按 Π(1+v) 合并，其余加算），
    /// 再并上条件codeBUFF的差分增量（见 `scoped_code_buff_conditionals`）。
    /// 供 `fields_with_attr` 在字段值计算处（如 技能倍率乘数）应用条件BUFF。
    pub fn conditional_buff_props_list(&mut self) -> Vec<BuffFieldConditional> {
        crate::prof!("context::conditional_buff_props_list");
        if let Some(cached) = self.conditional_props_cache.as_ref() {
            return cached.clone();
        }
        let mut list: Vec<BuffFieldConditional> = Vec::new();
        for (index, buff) in self.buffs.iter().enumerate() {
            // 被已装备 MOD 禁用的 BUFF 不参与字段条件聚合
            if !self.is_buff_active(index) {
                continue;
            }
            if !Self::in_plain_slot(buff) {
                continue;
            }
            if !buff.is_field_conditional() {
                continue;
            }
            let skill = buff.skill.clone();
            let tag = buff.tag.clone();
            let entry = match list
                .iter_mut()
                .find(|item| item.skill == skill && item.tag == tag)
            {
                Some(entry) => entry,
                None => {
                    list.push(BuffFieldConditional {
                        pattern: buff.skill_pattern.clone(),
                        skill,
                        tag,
                        props: AttrMap::new(),
                    });
                    list.last_mut().expect("上一步刚 push")
                }
            };
            for (prop, value) in &buff.props {
                if *value == 0.0 {
                    continue;
                }
                // `自属性追伤` 是输入侧别名，按角色自身元素折叠进具体元素分量；聚合 `追加伤害` 只读跳过
                let Some(prop) = chase_source_key(prop, &self.char.element) else {
                    continue;
                };
                if is_multiplicative_attr(prop) {
                    let current = entry.props.get(prop).copied().unwrap_or(0.0);
                    entry
                        .props
                        .insert(prop, (1.0 + current) * (1.0 + value) - 1.0);
                } else {
                    *entry.props.entry(prop).or_insert(0.0) += value;
                }
            }
        }
        list.extend(self.scoped_code_buff_conditionals());
        self.conditional_props_cache = Some(list.clone());
        list
    }

    /// 汇总命中字段的条件BUFF属性增量；对应上游 `getConditionalBuffProps`。
    ///
    /// 条件BUFF只在求值字段命中条件（字段名匹配 `技能`，支持 `|` 交替多技能；
    /// 或字段标签命中 `tag`）时，把其数值属性叠加进该字段的属性上下文；
    /// 乘法池属性按 Π(1+v) 聚合后以净增量形式返回，与 minusAttr 的乘法逆元口径一致。
    pub fn conditional_buff_props(
        &mut self,
        field_name: &str,
        field_tag: Option<&[String]>,
    ) -> Option<AttrMap> {
        let empty: &[String] = &[];
        let tags = field_tag.unwrap_or(empty);
        let mut result: Option<AttrMap> = None;
        for entry in self.conditional_buff_props_list() {
            if !entry.matches(field_name, tags) {
                continue;
            }
            let props = result.get_or_insert_with(AttrMap::new);
            for (prop, value) in &entry.props {
                if is_multiplicative_attr(prop) {
                    let current = props.get(prop).copied().unwrap_or(0.0);
                    props.insert(prop, (1.0 + current) * (1.0 + value) - 1.0);
                } else {
                    *props.entry(prop).or_insert(0.0) += value;
                }
            }
        }
        result
    }

    /// 推进装配期状态（对应上游 `getFieldsWithAttr(attrs)` 的副作用）：
    /// 属性收敛（条件 MOD / BUFF attr）+ 条件BUFF增量缓存定格。
    /// 技能字段表由求值会话按需（用到的技能）现建，装配期不预热。
    pub fn refresh_skill_fields(&mut self) {
        crate::prof!("context::refresh_skill_fields");
        self.invalidate_derived();
        self.calculate_attributes(true, false);
        self.conditional_buff_props_list();
        self.ranged_multi(None);
    }

    /// 全部技能（角色技能 + 武器技能，含 MOD 技能替换）；顺序与上游 `allSkills` 一致。
    ///
    /// 惰性链式迭代（角色 → 近战 → 远程 → 同律），零拷贝。
    pub fn all_skills(&self) -> impl DoubleEndedIterator<Item = &LeveledSkill> + '_ {
        let lists = self.lists();
        self.char
            .skills
            .iter()
            .chain(lists.melee.iter())
            .chain(lists.ranged.iter())
            .chain(lists.skill.iter())
    }

    /// 装配后不变的技能列表（共享句柄，便于与 `&mut self` 调用交错使用）。
    pub fn skill_lists(&self) -> std::sync::Arc<SkillLists> {
        self.lists();
        self.skill_lists.get().expect("lists 已初始化").clone()
    }

    pub(crate) fn eval_statics(&mut self) -> EvalStatics {
        let lists = self.skill_lists();
        let addr = std::sync::Arc::as_ptr(&lists) as *const () as usize;
        if let Some(cached) = self.eval_statics.as_ref()
            && cached.variables == self.settings.custom_variables
            && cached.skill_lists_addr == addr
        {
            return cached.clone();
        }
        let mut statics = EvalStatics {
            variables: self.settings.custom_variables.clone(),
            skill_lists_addr: addr,
            variable_asts: crate::ast_eval::compiled_variables(self),
            skill_keys: crate::ast_eval::build_skill_keys(self),
            functions: self.valid_custom_functions(),
            function_asts: HashMap::new(),
        };
        statics.function_asts = statics
            .functions
            .iter()
            .filter_map(|(name, (_, body))| {
                crate::ast_eval::parse_cached(body)
                    .ok()
                    .map(|ast| (name.clone(), ast))
            })
            .collect();
        self.eval_statics = Some(statics.clone());
        statics
    }

    fn lists(&self) -> &SkillLists {
        self.skill_lists.get_or_init(|| {
            crate::prof!("context::skill_lists");
            // 升华词条替换与 MOD 同源时 MOD 优先（TS `replaceWeaponSkills` 口径）
            let affix = self
                .transcend_effects()
                .map(|effects| &effects.skill_replacements)
                .filter(|replacements| !replacements.is_empty());
            let melee = replace_weapon_skills(&self.melee_weapon.skills, &self.melee_mods, affix);
            let ranged =
                replace_weapon_skills(&self.ranged_weapon.skills, &self.ranged_mods, affix);
            let skill = match self.skill_weapon.as_ref() {
                Some(weapon) => replace_weapon_skills(&weapon.skills, &self.skill_mods, affix),
                None => Vec::new(),
            };
            let mut by_base: HashMap<String, WeaponRef> = HashMap::new();
            by_base.insert("近战".to_string(), WeaponRef::Melee);
            by_base.insert("远程".to_string(), WeaponRef::Ranged);
            by_base.insert("melee".to_string(), WeaponRef::Melee);
            by_base.insert("ranged".to_string(), WeaponRef::Ranged);
            if self.skill_weapon.is_some() {
                by_base.insert("同律".to_string(), WeaponRef::Skill);
                by_base.insert("skill".to_string(), WeaponRef::Skill);
            }
            for item in &melee {
                by_base.insert(item.name.clone(), WeaponRef::Melee);
            }
            for item in &ranged {
                by_base.insert(item.name.clone(), WeaponRef::Ranged);
            }
            for item in &skill {
                by_base.insert(item.name.clone(), WeaponRef::Skill);
            }
            if let Some(weapon) = self.skill_weapon.as_ref() {
                by_base.insert(weapon.name.clone(), WeaponRef::Skill);
            }
            std::sync::Arc::new(SkillLists {
                melee,
                ranged,
                skill,
                by_base,
            })
        })
    }

    /// 近战武器技能（含 MOD 技能替换）。
    pub fn melee_weapon_skills(&self) -> &[LeveledSkill] {
        &self.lists().melee
    }

    /// 远程武器技能（含 MOD 技能替换）。
    pub fn ranged_weapon_skills(&self) -> &[LeveledSkill] {
        &self.lists().ranged
    }

    /// 同律武器技能（含 MOD 技能替换）。
    pub fn skill_weapon_skills(&self) -> &[LeveledSkill] {
        &self.lists().skill
    }

    /// 武器面板键 → 武器；对应上游 `getAllWeaponsByBase`。
    pub fn weapons_by_base(&self) -> &HashMap<String, WeaponRef> {
        &self.lists().by_base
    }

    /// 解析命名空间为技能引用；对应上游 `resolveSkillContext`（不克隆技能）。
    pub fn resolve_skill_ref(&self, namespace: &str) -> Option<&LeveledSkill> {
        let alias = match namespace {
            "E" | "e" => Some(0usize),
            "Q" | "q" => Some(1),
            "P" | "p" => Some(2),
            _ => None,
        };
        if let Some(index) = alias {
            return self.char.skills.get(index);
        }
        self.all_skills()
            .find(|skill| skill.name == namespace || skill.safe_name == namespace)
    }

    /// 命名空间对应的技能字段表键（`safeName`）；解析不到时用原文。
    pub fn skill_field_key<'s>(&'s self, namespace: &'s str) -> &'s str {
        self.resolve_skill_ref(namespace)
            .map(|skill| skill.safe_name.as_str())
            .unwrap_or(namespace)
    }

    /// 解析命名空间为技能上下文；对应上游 `resolveSkillContext`。
    pub fn resolve_skill_context(&self, namespace: &str) -> Option<LeveledSkill> {
        let alias = match namespace {
            "E" | "e" => Some(0usize),
            "Q" | "q" => Some(1),
            "P" | "p" => Some(2),
            _ => None,
        };
        if let Some(index) = alias {
            return self.char.skills.get(index).cloned();
        }
        self.all_skills()
            .find(|skill| skill.name == namespace || skill.safe_name == namespace)
            .cloned()
    }

    /// 取（或计算）角色属性；对应上游 `calculateAttributes()`。
    pub fn attrs(&mut self) -> AttrMap {
        self.calculate_attributes(false, false)
    }

    /// 取（或计算）武器属性；对应上游 `calculateWeaponAttributes()`。
    pub fn weapon_attrs(
        &mut self,
        weapon: Option<WeaponRef>,
    ) -> super::attributes::WeaponAttributes {
        self.calculate_weapon_attributes(weapon)
    }

    /// BUFF 的 `attr` 声明刷新（依赖角色属性）；对应上游 `applyBuffAttr`。
    ///
    /// 返回是否发生变更。`attr` 里的表达式按**完整构筑上下文**求值
    /// （上游即 `this.evaluateAST(expression, {...attrs})`）。
    /// 每个 BUFF 的表达式按「不含该 BUFF 自身贡献」的属性求值：封顶属性回放后重新取上限，
    /// `原技能范围` 等标识符则回放到未截断合计（见 TS `applyBuffAttrValue`）。
    pub fn apply_buff_attr(&mut self, attrs: &AttrMap, uncapped_attrs: &[f64; 4]) -> bool {
        crate::prof!("context::apply_buff_attr");
        if self
            .buffs
            .iter()
            .filter(|buff| Self::in_plain_slot(buff))
            .all(|buff| buff.attr_expressions.is_empty())
        {
            return false;
        }
        // 一次会话算完全部 `attr` 表达式：面板只取一次，避免每条表达式重建求值器。
        let expressions: Vec<(usize, Vec<(String, String)>)> = self
            .buffs
            .iter()
            .enumerate()
            .filter(|(_, buff)| Self::in_plain_slot(buff) && !buff.attr_expressions.is_empty())
            .map(|(index, buff)| (index, buff.attr_expressions.clone()))
            .collect();
        // 各 BUFF 自身在封顶属性上的当前贡献（求值时从基线中扣除）
        let own_values: Vec<[f64; 4]> = self
            .buffs
            .iter()
            .map(|buff| {
                limits::CAPPED_SKILL_ATTRS
                    .map(|(key, _)| buff.props.get(key).copied().unwrap_or(0.0))
            })
            .collect();
        let mut namespaces: Vec<&str> = Vec::new();
        for (_, list) in &expressions {
            for (_, expression) in list {
                let mut rest = expression.as_str();
                while let Some(pos) = rest.find("::") {
                    let head = rest[..pos]
                        .rsplit(|c: char| !c.is_alphanumeric() && c != '_')
                        .next()
                        .unwrap_or("")
                        .trim();
                    if !head.is_empty() {
                        namespaces.push(head);
                    }
                    rest = &rest[pos + 2..];
                }
            }
        }
        let panels = if namespaces.is_empty() {
            std::collections::HashMap::new()
        } else {
            let by_base = self.weapons_by_base();
            let (mut melee, mut ranged, mut skill, mut fallback) = (false, false, false, false);
            for ns in namespaces {
                match by_base.get(ns) {
                    Some(WeaponRef::Melee) => melee = true,
                    Some(WeaponRef::Ranged) => ranged = true,
                    Some(WeaponRef::Skill) => skill = true,
                    Some(WeaponRef::Selected) => fallback = true,
                    None => {}
                }
            }
            if fallback {
                self.all_weapon_panels()
            } else {
                self.weapon_panels_for(melee, ranged, skill)
            }
        };
        let attrs_owned = attrs.clone();
        let mut evaluator = crate::ast_eval::Evaluator::with_panels(self, attrs_owned, panels);
        let mut computed: Vec<(usize, String, f64)> = Vec::new();
        for (index, list) in &expressions {
            let own = own_values[*index];
            for (i, (key, limit)) in limits::CAPPED_SKILL_ATTRS.iter().enumerate() {
                // 面板键：扣除该 BUFF 自身贡献后重新取上限；`原*`：未截断合计
                let current = attrs.get(*key).copied().unwrap_or(0.0);
                evaluator
                    .attrs
                    .insert((*key).to_string(), (current - own[i]).min(*limit));
                evaluator
                    .attrs
                    .insert(format!("原{key}"), uncapped_attrs[i] - own[i]);
            }
            for (key, expression) in list {
                let value = evaluator.evaluate(expression).unwrap_or(0.0);
                computed.push((*index, key.clone(), value));
            }
        }
        drop(evaluator);
        let mut changed = false;
        for (index, key, value) in computed {
            let coverage = self.buffs[index].coverage;
            let next = if value.is_finite() { value } else { 0.0 } * coverage;
            if self.buffs[index].props.get(&key).copied() != Some(next) {
                self.buffs[index].props.insert(key, next);
                changed = true;
            }
        }

        if changed {
            // 属性表含 BUFF，需重建
            self.source_table = self.build_source_table();
            self.memo.bump_with_source();
            self.invalidate_derived();
        }
        changed
    }

    /// MOD 条件属性的判定与应用；对应上游 `applyCondition` + `getConditionValues`。
    ///
    /// 返回是否有 MOD 的属性发生变化（需要重算一遍属性）。
    pub fn apply_conditions(&mut self, attrs: &AttrMap) -> bool {
        crate::prof!("context::apply_conditions");
        // 无条件 MOD 是常态：先做零成本判定，省掉条件值表与整轮遍历。
        if !self.iter_mods().any(|mod_| mod_.has_condition) {
            return false;
        }
        let condition_values = self.condition_values();
        let tables = self.condition_tables(&condition_values);
        let mut changed = false;
        for index in 0..self.char_mods.len() {
            changed |= self.apply_mod_condition(index, Section::Char, attrs, &tables);
        }
        for index in 0..self.melee_mods.len() {
            changed |= self.apply_mod_condition(index, Section::Melee, attrs, &tables);
        }
        for index in 0..self.ranged_mods.len() {
            changed |= self.apply_mod_condition(index, Section::Ranged, attrs, &tables);
        }
        for index in 0..self.skill_mods.len() {
            changed |= self.apply_mod_condition(index, Section::Skill, attrs, &tables);
        }
        if self.aura_mod.is_some() {
            changed |= self.apply_mod_condition(0, Section::Aura, attrs, &tables);
        }
        if changed {
            self.source_table = self.build_source_table();
            self.memo.bump_with_source();
            self.invalidate_derived();
        }
        changed
    }

    /// 统计「近战 + 远程 + 同律（非继承）+ 队友」的武器类别数量；对应上游 `getConditionValues`。
    pub(crate) fn condition_values(&self) -> HashMap<String, f64> {
        let mut values: HashMap<String, f64> = HashMap::new();
        if !self.melee_weapon.is_empty() {
            *values
                .entry(self.melee_weapon.category.clone())
                .or_insert(0.0) += 1.0;
        }
        if !self.ranged_weapon.is_empty() {
            *values
                .entry(self.ranged_weapon.category.clone())
                .or_insert(0.0) += 1.0;
        }
        // 同律武器有继承关系时不再单独算一类
        if let Some(weapon) = self.skill_weapon.as_ref()
            && weapon.inherit.is_none()
        {
            *values.entry(weapon.category.clone()).or_insert(0.0) += 1.0;
        }
        for category in &self.team_weapon_categories {
            *values.entry(category.clone()).or_insert(0.0) += 1.0;
        }
        values
    }

    /// 条件判定公共表（极性统计与同 id 计数只统计角色槽 + 中枢）。
    pub(crate) fn condition_tables(
        &self,
        condition_values: &HashMap<String, f64>,
    ) -> ConditionTables {
        let mut polarity_table: HashMap<String, f64> = HashMap::new();
        let mut id_table: HashMap<i64, f64> = HashMap::new();
        for item in self.char_mods.iter().chain(self.aura_mod.iter()) {
            if let Some(polarity) = item.polarity.as_ref() {
                *polarity_table.entry(polarity.clone()).or_insert(0.0) += 1.0;
            }
            *id_table.entry(item.id).or_insert(0.0) += 1.0;
        }
        ConditionTables {
            values: condition_values.clone(),
            polarity: polarity_table,
            max_id_count: id_table.values().copied().fold(0.0, f64::max),
        }
    }

    /// 条件是否生效（纯判定，不写回）；对应上游 `LeveledMod.checkCondition`。
    ///
    /// `apply_mod_condition` 与自动配装的条件预热共用。
    pub(crate) fn check_mod_condition(
        conditions: &[(String, String, f64)],
        attrs: &AttrMap,
        tables: &ConditionTables,
    ) -> bool {
        let polarity_table = &tables.polarity;
        let condition_values = &tables.values;
        let max_id_count = tables.max_id_count;
        conditions.iter().all(|item| {
            let attr = item.0.as_str();
            let op = item.1.as_str();
            let target = item.2;
            if attr == "*id" {
                return match op {
                    "*" => true,
                    "=" => max_id_count == target,
                    ">" => max_id_count > target,
                    ">=" => max_id_count >= target,
                    "<" => max_id_count < target,
                    "<=" => max_id_count <= target,
                    "!=" => max_id_count != target,
                    _ => false,
                };
            }
            // 上游口径：`poTable[attr.slice(0, 1)]`——极性表按属性名的**首字**查
            // （`A趋向` 的首字是 `A`）；查不到再退到条件值表，最后才查属性表
            let polarity_key: String = attr.chars().take(1).collect();
            let attr_value = polarity_table
                .get(&polarity_key)
                .copied()
                .or_else(|| condition_values.get(attr).copied())
                .or_else(|| attrs.get(attr).copied())
                .unwrap_or(0.0);
            match op {
                "*" => true,
                "=" => attr_value == target,
                ">" => attr_value > target,
                ">=" => attr_value >= target,
                "<" => attr_value < target,
                "<=" => attr_value <= target,
                "!=" => attr_value != target,
                _ => false,
            }
        })
    }

    fn apply_mod_condition(
        &mut self,
        index: usize,
        section: Section,
        attrs: &AttrMap,
        tables: &ConditionTables,
    ) -> bool {
        let Some(mod_) = self.mod_at(section, index) else {
            return false;
        };
        if !mod_.has_condition {
            return false;
        }
        let raw_conditions = mod_.condition_conditions.clone();
        let effective = Self::check_mod_condition(&raw_conditions, attrs, tables);
        // 应用条件属性（生效则写入，失效则移除）
        let props: Vec<ConditionalProp> = self
            .mod_at(section, index)
            .map(|mod_| mod_.condition_props.clone())
            .unwrap_or_default();
        let mod_ = self.mod_at_mut(section, index).unwrap();

        let mut changed = false;
        for (key, scalar, pair) in props {
            if effective {
                let next = match (scalar, pair) {
                    // 数组形态：`[倍率, 上限]`，取 `min(基础值 × 倍率, 上限)`
                    (_, Some((ratio, cap))) => {
                        let cond_attr = raw_conditions
                            .first()
                            .map(|item| item.0.clone())
                            .unwrap_or_default();
                        let base_value = tables
                            .values
                            .get(&cond_attr)
                            .copied()
                            .or_else(|| attrs.get(&cond_attr).copied())
                            .unwrap_or(0.0);
                        Some((base_value * ratio).min(cap))
                    }
                    (Some(value), None) => Some(value),
                    _ => None,
                };
                if let Some(next) = next
                    && mod_.props.get(&key).copied() != Some(next)
                {
                    mod_.props.insert(key, next);
                    changed = true;
                }
            } else if mod_.props.remove(&key).is_some() {
                changed = true;
            }
        }
        changed
    }

    fn mod_at(&self, section: Section, index: usize) -> Option<&LeveledMod> {
        match section {
            Section::Char => self.char_mods.get(index),
            Section::Melee => self.melee_mods.get(index),
            Section::Ranged => self.ranged_mods.get(index),
            Section::Skill => self.skill_mods.get(index),
            Section::Aura => self.aura_mod.as_ref(),
        }
    }

    fn mod_at_mut(&mut self, section: Section, index: usize) -> Option<&mut LeveledMod> {
        match section {
            Section::Char => self.char_mods.get_mut(index),
            Section::Melee => self.melee_mods.get_mut(index),
            Section::Ranged => self.ranged_mods.get_mut(index),
            Section::Skill => self.skill_mods.get_mut(index),
            Section::Aura => self.aura_mod.as_mut(),
        }
    }

    /// 有效的自定义函数定义；对应上游 `getValidCustomFunctions`。
    ///
    /// 键形如 `f(x) = …` 的归为函数，其余归为变量；同名函数取**后出现**的那个
    /// （与上游 `Map` 的覆盖语义一致）。
    pub fn valid_custom_functions(&self) -> HashMap<String, (Vec<String>, String)> {
        let mut map = HashMap::new();
        for (key, expression) in &self.settings.custom_variables {
            if let Some((name, params)) = parse_custom_function(key) {
                map.insert(name, (params, expression.clone()));
            }
        }
        map
    }

    /// 有效的自定义变量（排除函数定义）；对应上游 `getValidCustomVariables`。
    pub fn valid_custom_variables(&self) -> Vec<(String, String)> {
        self.settings
            .custom_variables
            .iter()
            .filter(|(key, _)| parse_custom_function(key).is_none())
            .cloned()
            .collect()
    }

    /// 自定义变量有效名集合（供表达式校验用）。
    pub fn custom_variable_names(&self) -> Vec<String> {
        let mut names: Vec<String> = self
            .valid_custom_variables()
            .into_iter()
            .map(|(key, _)| key)
            .collect();
        names.extend(self.valid_custom_functions().keys().cloned());
        names
    }
}

/// peer 技能名归一化：不在该角色技能表时回退首个技能（镜像 `normalizeAssistSideSettings`）。
fn peer_base_name_of(tables: &BuildTables, char_id: i64, base_name: &str) -> String {
    // 与 TS `charMap.get(Math.round(teamId))` 一致：不做 6 位 id 右移
    let Some(record) = tables.chars.get(&char_id) else {
        return String::new();
    };
    let names: Vec<String> = record
        .objs("技能")
        .iter()
        .filter_map(|skill| skill.str_ref("名称").map(str::to_string))
        .collect();
    if names.iter().any(|name| name == base_name) {
        base_name.to_string()
    } else {
        names.first().cloned().unwrap_or_default()
    }
}

/// 由主控配置派生 peer 配置：loadout 取 assistN，环境 / 血量 / 共振 / 失衡继承主控。
fn derive_peer_settings(
    tables: &BuildTables,
    settings: &CharSettings,
    side: AssistSide,
    char_id: i64,
    weapon_id: i64,
    assist: &AssistSettings,
) -> CharSettings {
    let mut peer = settings.clone();
    let is_melee = tables.weapons.get(&weapon_id).is_some_and(|source| {
        source.data.texts("类型").first().map(String::as_str) == Some("近战")
    });

    peer.char_level = assist.char_level;
    peer.char_skill_level = assist.char_skill_level;
    peer.base_name = peer_base_name_of(tables, char_id, &assist.base_name);
    peer.extra_mastery = assist.extra_mastery.clone();
    peer.target_function = assist.target_function.clone();
    peer.custom_variables = assist.custom_variables.clone();
    peer.dot_settings = assist.dot_settings.clone();
    peer.trace_off_roots = assist.trace_off_roots.clone();
    peer.trace_stacks = assist.trace_stacks.clone();
    peer.aura_mod = assist.aura_mod;
    peer.char_mods = round_mod_slots(&assist.char_mods);
    peer.melee_mods = round_mod_slots(&assist.melee_mods);
    peer.ranged_mods = round_mod_slots(&assist.ranged_mods);
    peer.skill_mods = round_mod_slots(&assist.skill_mods);
    peer.mod_variant_index = assist.mod_variant_index;
    peer.mod_variants = assist
        .mod_variants
        .iter()
        .map(|variant| ModVariant {
            aura: variant.aura,
            char_mods: round_mod_slots(&variant.char_mods),
            melee_mods: round_mod_slots(&variant.melee_mods),
            ranged_mods: round_mod_slots(&variant.ranged_mods),
            skill_mods: round_mod_slots(&variant.skill_mods),
        })
        .collect();
    // TS `createCharBuildFromSettings` 对单条 BUFF 构造失败是 catch + 跳过；
    // 下线/改名的 BUFF 只跳过自身，不能让整个 peer 变成不可查询。
    peer.buffs = assist
        .buffs
        .iter()
        .filter(|(name, _, _)| name == "自定义BUFF" || tables.buffs.contains_key(name))
        .cloned()
        .collect();
    peer.custom_buff = assist.custom_buff.clone();
    peer.use_global = assist.use_global;
    peer.effect_config = assist.effect_config.clone();
    // 单武器按类型落槽，另一槽置空（与 teamBuild 的协战口径一致）
    peer.melee_weapon = if is_melee { weapon_id } else { 0 };
    peer.melee_weapon_level = assist.weapon_level;
    peer.melee_weapon_refine = assist.weapon_refine;
    peer.ranged_weapon = if is_melee { 0 } else { weapon_id };
    peer.ranged_weapon_level = assist.weapon_level;
    peer.ranged_weapon_refine = assist.weapon_refine;
    // 协战不参与队伍 / 魔灵 / 潜质 / 时间线：清空递归字段，避免 peer 内再构造协战
    peer.team1 = None;
    peer.team1_weapon = None;
    peer.team2 = None;
    peer.team2_weapon = None;
    peer.pet_id = 0;
    peer.pet_level = 0.0;
    peer.pet_coverage = 1.0;
    peer.pet_auto_coverage = true;
    peer.traits = Vec::new();
    peer.assist1 = None;
    peer.assist2 = None;
    // 升华载荷按该协战位选侧：协战不吃天赋由 TS 载荷（assistN 集）保证
    peer.transcend_side = match side {
        AssistSide::Assist1 => TranscendSide::Assist1,
        AssistSide::Assist2 => TranscendSide::Assist2,
    };
    peer
}

/// 按 `createAssistBuildFromSettings` 口径装配某一协战侧的 peer 上下文。
///
/// 收益计算的逐侧目标值求值与 `build_peer_context` 共用同一装配：
/// restricted 命名空间、跨侧装备来源 / 溯源 / `等级来源` 均从主控完整 settings 派生。
/// 返回 `None` 表示该侧不可查询（未配置角色 / 无武器 / 缺 loadout / 装配失败）。
pub fn assemble_assist_side<'a>(
    tables: &'a BuildTables,
    settings: &CharSettings,
    side: AssistSide,
    main_char_id: i64,
) -> Option<Box<BuildContext<'a>>> {
    let char_id = match side {
        AssistSide::Assist1 => settings.team1,
        AssistSide::Assist2 => settings.team2,
    }
    .filter(|id| *id > 0)?;
    let weapon_id = match side {
        AssistSide::Assist1 => settings.team1_weapon,
        AssistSide::Assist2 => settings.team2_weapon,
    }
    .filter(|id| *id > 0)?;
    // 与 TS `createAssistBuildFromSettings` 的 `if (!assist) return undefined` 一致：
    // teamN 有效但 assistN 缺失时该侧不可查询（TS 归一化路径总会补默认 loadout）。
    let assist = match side {
        AssistSide::Assist1 => settings.assist1.as_ref(),
        AssistSide::Assist2 => settings.assist2.as_ref(),
    }?;
    let peer_settings = derive_peer_settings(tables, settings, side, char_id, weapon_id, assist);
    // 装备来源始终从主控完整 settings 派生（peer_settings 已清空 team 字段）；
    // 溯源在请求带载荷时由 TS 合成，Rust 不再派生（避免双计）。
    let side_group = match side {
        AssistSide::Assist1 => TranscendSide::Assist1,
        AssistSide::Assist2 => TranscendSide::Assist2,
    };
    let carried =
        crate::carried::carried_buffs_for_side(tables, settings, Some(main_char_id), side_group);
    // 溯源：载荷声明 `excludesTrace` 时从主控完整 settings 派生；旧载荷已由 TS 合成。
    let derive_trace = settings
        .transcend_effects
        .as_ref()
        .map_or(true, |payload| payload.excludes_trace);
    let trace = if derive_trace {
        crate::trace_effects::collect_trace_effects(
            tables,
            settings,
            side_group,
            Some(main_char_id),
        )
    } else {
        crate::trace_effects::TraceCollect::default()
    };
    let buff_levels = crate::buff_level::resolve_side_buff_levels(
        tables,
        settings,
        side_group,
        Some(main_char_id),
    );
    let mut peer = BuildContext::new_with_extras(
        tables,
        char_id,
        &peer_settings,
        carried,
        trace,
        Some(buff_levels),
    )?;
    peer.restricted_namespaces = true;
    Some(Box::new(peer))
}

/// 判断一个自定义变量键是否是函数定义（`f(x) = …`）；对应上游 `parseCustomFunctionDefinition`。
///
/// 形如 `名称(参数1, 参数2)`，参数名不能重复、不能为空；不匹配时返回 `None`
/// （此时该键按普通变量处理）。
pub fn parse_custom_function(key: &str) -> Option<(String, Vec<String>)> {
    let open = key.find('(')?;
    if !key.ends_with(')') {
        return None;
    }
    let name = key[..open].trim();
    if name.is_empty() {
        return None;
    }
    let params_text = &key[open + 1..key.len() - 1];
    let mut params: Vec<String> = Vec::new();
    if !params_text.trim().is_empty() {
        for param in params_text.split(',') {
            let trimmed = param.trim();
            if trimmed.is_empty() || params.iter().any(|item| item == trimmed) {
                return None;
            }
            params.push(trimmed.to_string());
        }
    }
    Some((name.to_string(), params))
}

impl<'a> BuildContext<'a> {
    /// 构建加成来源表；对应上游 `buildBonusSourceTable`。
    /// 来源表按状态版本惰性重建。
    pub fn ensure_source_table(&mut self) {
        if self.memo.source_version != Some(self.memo.version) {
            self.source_table = self.build_source_table();
            self.memo.source_version = Some(self.memo.version);
        }
    }

    pub fn build_source_table(&self) -> BonusSourceTable {
        crate::prof!("context::build_source_table");
        let char_element = self.char.element.as_str();
        let mut table = BonusSourceTable::default();
        // 追伤键折叠与聚合惰性跳过的统一入口：非追伤键原样累加
        fn accumulate<'a>(
            bucket: &mut AttrMap,
            key: &'a str,
            value: f64,
            char_element: &str,
        ) {
            if let Some(key) = chase_source_key(key, char_element) {
                *bucket.entry(key).or_insert(0.0) += value;
            }
        }
        for (key, value) in self.char.bonus.numeric_iter() {
            accumulate(&mut table.char, key, value, char_element);
        }
        // 武器：只取 `加成` 缩放后的词条（效果层单独进 weaponBuffProps，与上游遍历
        // 武器实例自有数值键的口径一致，不能把效果层算两遍）
        if self.melee_weapon.forge_effective {
            for (key, value) in &self.melee_weapon.props {
                accumulate(&mut table.melee, key, *value, char_element);
            }
        }
        if self.ranged_weapon.forge_effective {
            for (key, value) in &self.ranged_weapon.props {
                accumulate(&mut table.ranged, key, *value, char_element);
            }
        }
        for (key, value) in &self.melee_weapon.buff_props {
            accumulate(&mut table.weapon_buff_props, key, *value, char_element);
        }
        for (key, value) in &self.ranged_weapon.buff_props {
            accumulate(&mut table.weapon_buff_props, key, *value, char_element);
        }
        // MOD
        for mod_ in self.iter_mods() {
            add_mod_to_source(&mut table, mod_, char_element);
        }
        // BUFF
        for (index, buff) in self.buffs.iter().enumerate() {
            // 被已装备 MOD 禁用的 BUFF 不进全局汇总表
            if !self.is_buff_active(index) {
                continue;
            }
            if !Self::in_plain_slot(buff) {
                continue;
            }
            // 条件BUFF（技能/tag限定）只对命中条件的字段生效，不进全局汇总表
            if buff.is_field_conditional() {
                continue;
            }
            for (key, value) in &buff.props {
                accumulate(&mut table.buffs, key, *value, char_element);
            }
        }
        table
    }
}

impl<'a> BuildContext<'a> {
    /// 槽位键对应的 MOD 列表（紧凑列表，索引即已装备顺序）。
    fn mods_ref(&self, key: crate::income::ModSlotKey) -> &Vec<LeveledMod> {
        match key {
            crate::income::ModSlotKey::Char => &self.char_mods,
            crate::income::ModSlotKey::Melee => &self.melee_mods,
            crate::income::ModSlotKey::Ranged => &self.ranged_mods,
            crate::income::ModSlotKey::Skill => &self.skill_mods,
        }
    }

    /// 槽位键对应的 MOD 列表（可变）。
    fn mods_mut(&mut self, key: crate::income::ModSlotKey) -> &mut Vec<LeveledMod> {
        match key {
            crate::income::ModSlotKey::Char => &mut self.char_mods,
            crate::income::ModSlotKey::Melee => &mut self.melee_mods,
            crate::income::ModSlotKey::Ranged => &mut self.ranged_mods,
            crate::income::ModSlotKey::Skill => &mut self.skill_mods,
        }
    }

    /// 追加一个 MOD 候选并重建派生状态；返回新上下文（共享不可变数据，克隆廉价）。
    ///
    /// 自动配装的热循环用它替代「每次候选重跑 `BuildContext::new`」：
    /// 武器/角色/BUFF 装配结果和记录 `Arc` 全部复用，只重算来源表与失效缓存。
    pub fn with_extra_mod(
        &self,
        key: crate::income::ModSlotKey,
        id: i64,
        level: f64,
        buff_level: Option<f64>,
    ) -> Option<Self> {
        let mut next = self.clone();
        if !next.push_mod_candidate(key, id, level, buff_level) {
            return None;
        }
        Some(next)
    }

    pub fn with_mod_probe<R>(
        &mut self,
        key: crate::income::ModSlotKey,
        id: i64,
        level: f64,
        buff_level: Option<f64>,
        evaluate: impl FnOnce(&mut Self) -> R,
    ) -> Option<R> {
        let mod_props: Vec<AttrMap> = self.iter_mods().map(|item| item.props.clone()).collect();
        let buff_props: Vec<AttrMap> = self.buffs.iter().map(|item| item.props.clone()).collect();
        let buff_active = self.buff_active.clone();
        let source_table = self.source_table.clone();
        let version = self.memo.version;
        let source_version = self.memo.source_version;
        let mods_len = self.mods.len();
        let skill_lists = self.skill_lists.get().cloned();
        // 三键 MOD 可能触发技能等级二次装配：角色 / 同律武器必须与技能列表一起回滚
        let char = self.char.clone();
        let char_skill_levels = self.char_skill_levels;
        let skill_weapon = self.skill_weapon.clone();
        // 变体感知：快照/恢复必须命中激活变体（B/C），否则探针回滚会 corrupt 配置 A。
        let slots = self.settings.active_slots(key.index()).clone();
        // 特效等级可能在既有键上覆盖（`push_mod_candidate`），必须整表快照而非只记长度。
        let effect_config = self.settings.effect_config.clone();
        let scoped_flag = self.scoped_code_computing;
        let vec_len = self.mods_ref(key).len();
        if !self.push_mod_candidate(key, id, level, buff_level) {
            return None;
        }
        let result = evaluate(self);
        self.mods_mut(key).truncate(vec_len);
        for (item, props) in self.iter_mods_mut().zip(mod_props) {
            item.props = props;
        }
        for (item, props) in self.buffs.iter_mut().zip(buff_props) {
            item.props = props;
        }
        self.source_table = source_table;
        self.memo = EvalMemo::default();
        self.memo.version = version;
        self.memo.source_version = source_version;
        self.mods.truncate(mods_len);
        self.buff_active = buff_active;
        self.char = char;
        self.char_skill_levels = char_skill_levels;
        self.skill_weapon = skill_weapon;
        self.skill_lists = std::sync::OnceLock::new();
        if let Some(lists) = skill_lists {
            let _ = self.skill_lists.set(lists);
        }
        *self.settings.active_slots_mut(key.index()) = slots;
        self.settings.effect_config = effect_config;
        self.conditional_props_cache = None;
        self.scoped_code_computing = scoped_flag;
        Some(result)
    }

    pub fn with_mod_remove_probe<R>(
        &mut self,
        key: crate::income::ModSlotKey,
        index: usize,
        evaluate: impl FnOnce(&mut Self) -> R,
    ) -> Option<R> {
        let mod_props: Vec<AttrMap> = self.iter_mods().map(|item| item.props.clone()).collect();
        let buff_props: Vec<AttrMap> = self.buffs.iter().map(|item| item.props.clone()).collect();
        let buff_active = self.buff_active.clone();
        let source_table = self.source_table.clone();
        let version = self.memo.version;
        let source_version = self.memo.source_version;
        let mods_index = self.mods.clone();
        let skill_lists = self.skill_lists.get().cloned();
        // 同 `with_mod_probe`：三键 MOD 可能触发技能等级二次装配，角色 / 同律武器一并回滚
        let char = self.char.clone();
        let char_skill_levels = self.char_skill_levels;
        let skill_weapon = self.skill_weapon.clone();
        // 变体感知：同 `with_mod_probe`，快照激活变体槽位。
        let slots = self.settings.active_slots(key.index()).clone();
        let scoped_flag = self.scoped_code_computing;
        let removed = self.mods_ref(key).get(index).cloned()?;
        if !self.remove_mod_candidate(key, index) {
            return None;
        }
        let result = evaluate(self);
        self.mods_mut(key).insert(index, removed);
        for (item, props) in self.iter_mods_mut().zip(mod_props) {
            item.props = props;
        }
        for (item, props) in self.buffs.iter_mut().zip(buff_props) {
            item.props = props;
        }
        self.source_table = source_table;
        self.memo = EvalMemo::default();
        self.memo.version = version;
        self.memo.source_version = source_version;
        self.mods = mods_index;
        self.buff_active = buff_active;
        self.char = char;
        self.char_skill_levels = char_skill_levels;
        self.skill_weapon = skill_weapon;
        self.skill_lists = std::sync::OnceLock::new();
        if let Some(lists) = skill_lists {
            let _ = self.skill_lists.set(lists);
        }
        *self.settings.active_slots_mut(key.index()) = slots;
        self.conditional_props_cache = None;
        self.scoped_code_computing = scoped_flag;
        Some(result)
    }

    /// 纯数值 BUFF 探针：临时追加一条 BUFF 求值，返回后恢复全部可变属性并失效缓存。
    ///
    /// 自动配装的候选词条只追加普通数值属性（不改变装配结构），用它替代逐候选
    /// `BuildContext::new`：热路径只重建来源表 / 重算属性。进入时快照 `attr` 表达式 BUFF
    /// 与 MOD 的属性（求值期会被条件 / 表达式改写），退出时弹出探针并恢复快照，
    /// 保证下一轮从装配初值出发。
    pub(crate) fn with_buff_probe<R>(
        &mut self,
        buff: LeveledBuff,
        evaluate: impl FnOnce(&mut Self) -> R,
    ) -> R {
        let buff_props: Vec<(usize, AttrMap)> = self
            .buffs
            .iter()
            .enumerate()
            .filter(|(_, buff)| !buff.attr_expressions.is_empty())
            .map(|(index, buff)| (index, buff.props.clone()))
            .collect();
        // 求值期只有带条件的 MOD 会改写 props（`apply_conditions` 无条件是提前返回）
        let mod_props: Option<Vec<AttrMap>> = self
            .iter_mods()
            .any(|mod_| mod_.has_condition)
            .then(|| self.iter_mods().map(|mod_| mod_.props.clone()).collect());
        let buffs_len = self.buffs.len();
        let active_len = self.buff_active.len();
        let dynamic_len = self.dynamic_buffs.len();
        self.push_buff_to_slots(buff);
        let result = evaluate(self);
        self.buffs.truncate(buffs_len);
        self.buff_active.truncate(active_len);
        self.dynamic_buffs.truncate(dynamic_len);
        for (index, props) in buff_props {
            self.buffs[index].props = props;
        }
        if let Some(mod_props) = mod_props {
            for (mod_, props) in self.iter_mods_mut().zip(mod_props) {
                mod_.props = props;
            }
        }
        self.memo.bump();
        self.invalidate_derived();
        result
    }

    /// 已装备 BUFF 移除探针：把命中实例标记为失效后重算，求值后恢复全部可变状态。
    ///
    /// 装配期排除集只过滤 BUFF 列表本身（不动 MOD / 武器 / 技能替换），因此移除等价于
    /// 「生效标记置 false + 重建来源表 / 技能等级」。`source` 缺省按名整体移除
    /// （对应 `settings.buffs.retain` + 排除集）；提供时按「名称 + 来源身份」精确移除。
    /// 无命中返回 `None`（全量口径下移除为空操作，收益为 0）。
    pub(crate) fn with_buff_remove_probe<R>(
        &mut self,
        name: &str,
        source: Option<&crate::buff_exclusion::SourceIdentity>,
        evaluate: impl FnOnce(&mut Self) -> R,
    ) -> Option<R> {
        // 与装配期排除集同口径：名称 + 结构化来源身份（缺省按名整体移除）
        let exclusion = crate::buff_exclusion::BuffExclusion {
            name: name.to_string(),
            source: source.cloned(),
        };
        let matches: Vec<usize> = self
            .buffs
            .iter()
            .enumerate()
            .filter(|(_, buff)| exclusion.matches(&buff.name, &buff.raw))
            .map(|(index, _)| index)
            .collect();
        if matches.is_empty() {
            return None;
        }
        let buff_active = self.buff_active.clone();
        let buff_props: Vec<(usize, AttrMap)> = self
            .buffs
            .iter()
            .enumerate()
            .filter(|(_, buff)| !buff.attr_expressions.is_empty())
            .map(|(index, buff)| (index, buff.props.clone()))
            .collect();
        let mod_props: Option<Vec<AttrMap>> = self
            .iter_mods()
            .any(|mod_| mod_.has_condition)
            .then(|| self.iter_mods().map(|mod_| mod_.props.clone()).collect());
        let char = self.char.clone();
        let char_skill_levels = self.char_skill_levels;
        let skill_weapon = self.skill_weapon.clone();
        let skill_lists = self.skill_lists.get().cloned();
        let scoped_flag = self.scoped_code_computing;
        for index in matches {
            self.buff_active[index] = false;
        }
        self.source_table = self.build_source_table();
        self.memo.bump_with_source();
        self.invalidate_derived();
        self.refresh_skill_levels();
        let result = evaluate(self);
        self.buff_active = buff_active;
        self.char = char;
        self.char_skill_levels = char_skill_levels;
        self.skill_weapon = skill_weapon;
        self.skill_lists = std::sync::OnceLock::new();
        if let Some(lists) = skill_lists {
            let _ = self.skill_lists.set(lists);
        }
        for (index, props) in buff_props {
            self.buffs[index].props = props;
        }
        if let Some(mod_props) = mod_props {
            for (mod_, props) in self.iter_mods_mut().zip(mod_props) {
                mod_.props = props;
            }
        }
        self.memo.bump();
        self.invalidate_derived();
        self.scoped_code_computing = scoped_flag;
        Some(result)
    }

    /// MOD 插入 / 替换探针：按稀疏槽位语义放置候选，求值后完整回滚。
    pub(crate) fn with_mod_place_probe<R>(
        &mut self,
        key: crate::income::ModSlotKey,
        placement: ModProbePlacement,
        id: i64,
        level: f64,
        buff_level: Option<f64>,
        evaluate: impl FnOnce(&mut Self) -> R,
    ) -> Option<R> {
        let Some(source) = self.tables.mods.get(&id) else {
            return None;
        };
        // 未显式给特效等级时按装配口径解析（`effect_config` 或特效 `mx`），
        // 不能留 `None` 让构造函数回落到 `dx`——全量重建走 `effect_level_for_mod`。
        let buff_level = buff_level.or_else(|| effect_level_for_mod(self.tables, &self.settings, id, false));
        let instance = self
            .tables
            .templates
            .mod_cached(id, Some(level), buff_level, || {
                LeveledMod::from_source(source, Some(level), buff_level)
            });
        let mods_len = self.mods_ref(key).len();
        let slots_len = self.settings.active_slots(key.index()).len();
        let some_count = self
            .settings
            .active_slots(key.index())
            .iter()
            .filter(|slot| slot.is_some())
            .count();
        // 先验证，避免中途返回留下半改状态
        match placement {
            ModProbePlacement::Insert { position, slot } => {
                if position > mods_len || slot.is_some_and(|index| index >= slots_len) {
                    return None;
                }
            }
            ModProbePlacement::Replace { position } => {
                if position >= mods_len || position >= some_count {
                    return None;
                }
            }
        }
        let mod_props: Vec<AttrMap> = self.iter_mods().map(|mod_| mod_.props.clone()).collect();
        let buff_props: Vec<AttrMap> = self.buffs.iter().map(|buff| buff.props.clone()).collect();
        let buff_active = self.buff_active.clone();
        let source_table = self.source_table.clone();
        let version = self.memo.version;
        let source_version = self.memo.source_version;
        let mods_index = self.mods.clone();
        let skill_lists = self.skill_lists.get().cloned();
        let char = self.char.clone();
        let char_skill_levels = self.char_skill_levels;
        let skill_weapon = self.skill_weapon.clone();
        let slot_snapshot = self.settings.active_slots(key.index()).clone();
        let effect_config = self.settings.effect_config.clone();
        let scoped_flag = self.scoped_code_computing;
        {
            let slots = self.settings.active_slots_mut(key.index());
            match placement {
                ModProbePlacement::Insert { slot, .. } => {
                    if let Some(index) = slot {
                        slots[index] = Some((id, level));
                    } else if let Some(target) = slots.iter_mut().find(|slot| slot.is_none()) {
                        *target = Some((id, level));
                    } else {
                        slots.push(Some((id, level)));
                    }
                }
                ModProbePlacement::Replace { position } => {
                    if let Some(target) = slots.iter_mut().filter(|slot| slot.is_some()).nth(position)
                    {
                        *target = Some((id, level));
                    }
                }
            }
        }
        let replaced = match placement {
            ModProbePlacement::Insert { position, .. } => {
                self.mods_mut(key).insert(position, instance);
                None
            }
            ModProbePlacement::Replace { position } => {
                Some(std::mem::replace(&mut self.mods_mut(key)[position], instance))
            }
        };
        if let Some(level) = buff_level {
            crate::income::set_effect_level(&mut self.settings, "m", id, level);
        }
        // 替换 / 中段插入都会改变顺序：来源表全量重建，技能替换列表保守失效
        self.rebuild_after_mod_remove();
        let result = evaluate(self);
        match placement {
            ModProbePlacement::Insert { position, .. } => {
                self.mods_mut(key).remove(position);
            }
            ModProbePlacement::Replace { position } => {
                if let Some(old) = replaced {
                    self.mods_mut(key)[position] = old;
                }
            }
        }
        self.source_table = source_table;
        self.memo = EvalMemo::default();
        self.memo.version = version;
        self.memo.source_version = source_version;
        self.mods = mods_index;
        self.buff_active = buff_active;
        self.char = char;
        self.char_skill_levels = char_skill_levels;
        self.skill_weapon = skill_weapon;
        self.skill_lists = std::sync::OnceLock::new();
        if let Some(lists) = skill_lists {
            let _ = self.skill_lists.set(lists);
        }
        *self.settings.active_slots_mut(key.index()) = slot_snapshot;
        self.settings.effect_config = effect_config;
        for (mod_, props) in self.iter_mods_mut().zip(mod_props) {
            mod_.props = props;
        }
        for (buff, props) in self.buffs.iter_mut().zip(buff_props) {
            buff.props = props;
        }
        self.conditional_props_cache = None;
        self.scoped_code_computing = scoped_flag;
        Some(result)
    }

    pub fn push_mod_candidate(
        &mut self,
        key: crate::income::ModSlotKey,
        id: i64,
        level: f64,
        buff_level: Option<f64>,
    ) -> bool {
        let Some(source) = self.tables.mods.get(&id) else {
            return false;
        };
        let instance = self
            .tables
            .templates
            .mod_cached(id, Some(level), buff_level, || {
                LeveledMod::from_source(source, Some(level), buff_level)
            });
        self.mods_mut(key).push(instance.clone());
        self.settings
            .active_slots_mut(key.index())
            .push(Some((id, level)));
        if let Some(level) = buff_level {
            crate::income::set_effect_level(&mut self.settings, "m", id, level);
        }
        self.rebuild_after_mod_change(&instance);
        true
    }

    pub fn remove_mod_candidate(&mut self, key: crate::income::ModSlotKey, index: usize) -> bool {
        let mods = self.mods_mut(key);
        if index >= mods.len() {
            return false;
        }
        mods.remove(index);
        // 变体感知：`index` 为已方阵 compact 序号，对应激活变体稀疏槽位中第 `index` 个非空槽。
        let slots = self.settings.active_slots_mut(key.index());
        if let Some(slot) = slots.iter_mut().filter(|slot| slot.is_some()).nth(index) {
            *slot = None;
        }
        self.rebuild_after_mod_remove();
        true
    }

    /// 按四槽 + 中枢顺序重建 MOD 下标表。
    fn rebuild_mod_index(&mut self) {
        let mut mods = Vec::new();
        mods.extend(0..self.char_mods.len());
        let melee_base = self.char_mods.len();
        mods.extend(melee_base..melee_base + self.melee_mods.len());
        let ranged_base = melee_base + self.melee_mods.len();
        mods.extend(ranged_base..ranged_base + self.ranged_mods.len());
        let skill_base = ranged_base + self.ranged_mods.len();
        mods.extend(skill_base..skill_base + self.skill_mods.len());
        if self.aura_mod.is_some() {
            mods.push(skill_base + self.skill_mods.len());
        }
        self.mods = mods;
    }

    fn rebuild_after_mod_remove(&mut self) {
        self.rebuild_mod_index();
        self.skill_lists = std::sync::OnceLock::new();
        // MOD 移除可能解除 BUFF 的 `禁用` 互斥，全量重建前先刷新生效标记
        self.refresh_buff_activation();
        self.source_table = self.build_source_table();
        self.memo.bump_with_source();
        self.invalidate_derived();
        // 增量路径同样按三键属性二次装配（现状数据无三键 MOD，守卫未来数据）
        self.refresh_skill_levels();
    }
    fn rebuild_after_mod_change(&mut self, added: &LeveledMod) {
        self.rebuild_mod_index();
        // 技能替换只依赖带替换表的 MOD：新 MOD 无替换表时复用已有列表。
        if !added.raw.obj("技能替换").is_empty() {
            self.skill_lists = std::sync::OnceLock::new();
        }
        // BUFF 生效状态可能因新 MOD 的 `禁用` 互斥而改变：变化时来源表必须全量重建
        let activation_changed = self.refresh_buff_activation();
        // 增量路径：来源表已是最新，只需把新追加的 MOD 累加进去（全量重建是 O(全部词条)）。
        let incremental =
            if !activation_changed && self.memo.source_version == Some(self.memo.version) {
                let mut table = self.source_table.clone();
                let char_element = self.char.element.clone();
                add_mod_to_source(&mut table, added, &char_element);
                Some(table)
            } else {
                None
            };
        match incremental {
            Some(table) => {
                self.source_table = table;
                self.memo.bump_with_source();
            }
            None => {
                self.source_table = self.build_source_table();
                self.memo.bump_with_source();
            }
        }
        self.invalidate_derived();
        // 增量路径同样按三键属性二次装配（现状数据无三键 MOD，守卫未来数据）
        self.refresh_skill_levels();
    }
}

/// 追伤来源键：`自属性追伤` 按角色元素折叠；聚合 `追加伤害` 只读，输入侧一律跳过（返回 `None`）。
fn chase_source_key<'a>(key: &'a str, char_element: &str) -> Option<&'a str> {
    let key = fold_additional_damage_key(key, char_element);
    if key == LEGACY_ADDITIONAL_DAMAGE_KEY {
        return None;
    }
    Some(key)
}

/// 把单个 MOD 的词条累加进来源表（全量重建与增量追加共用）。
///
/// 追伤折叠与上游 `accumulate` 同口径：`自属性追伤` 是输入侧别名，
/// 按角色自身元素并入 `<元素>属性追伤`；聚合 `追加伤害` 只读，不作为输入。
fn add_mod_to_source(table: &mut BonusSourceTable, mod_: &LeveledMod, char_element: &str) {
    let scope = mod_.attr_type();
    let mut bucket = scope_bucket_index(scope).map(|index| &mut table.mods_by_scope[index]);
    for (key, value) in &mod_.props {
        let Some(key) = chase_source_key(key, char_element) else {
            continue;
        };
        *table.mods_all.entry(key).or_insert(0.0) += value;
        if let Some(bucket) = bucket.as_deref_mut() {
            *bucket.entry(key).or_insert(0.0) += value;
        }
        if scope == "角色" {
            *table.mods_char.entry(key).or_insert(0.0) += value;
        }
    }
    for (key, value) in &mod_.buff_props {
        let Some(key) = chase_source_key(key, char_element) else {
            continue;
        };
        *table.mods_buff_props.entry(key).or_insert(0.0) += value;
    }
}

/// 条件判定的公共表（每次 `apply_conditions` 只建一次）。
pub(crate) struct ConditionTables {
    pub values: HashMap<String, f64>,
    pub polarity: HashMap<String, f64>,
    pub max_id_count: f64,
}

/// MOD 所在槽位分组。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Section {
    Char,
    Melee,
    Ranged,
    Skill,
    Aura,
}

/// 武器面板引用。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub enum WeaponRef {
    /// 当前基底名对应的武器（`selectedWeapon`）。
    Selected,
    Melee,
    Ranged,
    Skill,
}

/// 按 MOD 技能替换表替换武器技能；对应上游 `replaceWeaponSkillsByMods`。
///
/// 升华词条替换（`affix`）同源时 MOD 优先：MOD 命中即不再应用词条载荷。
fn replace_weapon_skills(
    skills: &[LeveledSkill],
    mods: &[LeveledMod],
    affix: Option<&BTreeMap<i64, TranscendSkillReplacement>>,
) -> Vec<LeveledSkill> {
    let mut replace_map: HashMap<i64, Record> = HashMap::new();
    for mod_ in mods {
        let replace = mod_.raw.obj("技能替换");
        for key in replace.keys_ref() {
            if let Some(value) = replace.value(key)
                && let Ok(id) = key.parse::<i64>()
            {
                replace_map.insert(id, Record::from_value(value));
            }
        }
    }
    if replace_map.is_empty() && affix.is_none_or(BTreeMap::is_empty) {
        return skills.to_vec();
    }
    skills
        .iter()
        .map(|skill| match replace_map.get(&skill.id) {
            Some(replacement) => {
                // 替换数据补齐缺失字段（名称/类型/描述回落到原技能）
                let mut map = replacement.as_map().clone();
                map.entry("id".to_string())
                    .or_insert_with(|| serde_json::json!(skill.id));
                if !map.contains_key("名称") {
                    map.insert("名称".to_string(), serde_json::json!(skill.name));
                }
                LeveledSkill::new(
                    Record::from_map(map),
                    Some(skill.level),
                    None,
                    String::new(),
                )
            }
            None => match affix.and_then(|replacements| replacements.get(&skill.id)) {
                Some(replacement) => crate::transcend::apply_replacement(skill, replacement),
                None => skill.clone(),
            },
        })
        .collect()
}

/// 属性是否落在当前作用域内；对应上游 `isBuffAttributeInScope`。
pub fn is_buff_in_scope(attribute: &str, scope: &str) -> bool {
    let attribute_scope = prefix_scope(attribute);
    if attribute_scope == "近战" || attribute_scope == "远程" || attribute_scope.starts_with("同律")
    {
        return scope == attribute_scope;
    }
    true
}

/// 敌方阵营（monster.f，见 game-const Faction）→ 阵营增伤属性键。
///
/// 1=秽兽→秽兽增伤，2=海伯利亚帝国→军团增伤，3=神弃者同盟→神弃者增伤，
/// 4=艾利西安传颂会→神使增伤，5=华胥→华胥增伤；未知阵营返回 `None`（仅泛化 `歧视` 生效）。
pub fn faction_bonus_key_for_enemy(faction: i64) -> Option<&'static str> {
    match faction {
        1 => Some("秽兽增伤"),
        2 => Some("军团增伤"),
        3 => Some("神弃者增伤"),
        4 => Some("神使增伤"),
        5 => Some("华胥增伤"),
        _ => None,
    }
}

/// 是否阵营增伤属性（含泛化兜底 `歧视`）：武器作用域下不吃共享池（与 攻击/增伤 同口径）。
pub fn is_faction_bonus_attribute(attribute: &str) -> bool {
    matches!(
        attribute,
        "歧视" | "秽兽增伤" | "军团增伤" | "神弃者增伤" | "神使增伤" | "华胥增伤"
    )
}

/// 同律技能的来源技能索引；对应上游 `skillIds.find(整数 && >= 0) ?? 2`。
///
/// `skill` 缺失时上游按 `[1]` 处理（即取 Q 等级）。
fn skill_sync_source_index(weapon: &Record) -> i64 {
    let Some(Value::Array(items)) = weapon.value("skill") else {
        return 1;
    };
    for item in items {
        if let Some(value) = item.as_f64()
            && value.is_finite()
            && value.fract() == 0.0
            && value >= 0.0
        {
            return value as i64;
        }
    }
    2
}

/// 最小 JS 正则子集匹配（`String.match` 语义）：支持 `|` 分支、`^`/`$` 锚与 `\x` 转义字面量；
/// 覆盖数据实态（如 `疑星落|星河寥落`、`^\[萨麦尔\]`），其余元字符按字面量处理。
fn filter_regex_matches(pattern: &str, text: &str) -> bool {
    // 顶层 `|` 分支（分支内不支持未转义括号分组，数据用不到）
    for branch in pattern.split('|') {
        let mut literal = String::with_capacity(branch.len());
        let mut anchored_start = false;
        let mut anchored_end = false;
        let mut chars = branch.chars().peekable();
        let mut first = true;
        while let Some(ch) = chars.next() {
            if ch == '^' && first {
                anchored_start = true;
                continue;
            }
            first = false;
            if ch == '$' && chars.peek().is_none() {
                anchored_end = true;
                continue;
            }
            if ch == '\\' {
                if let Some(escaped) = chars.next() {
                    literal.push(escaped);
                }
                continue;
            }
            literal.push(ch);
        }
        let haystacks: Vec<(usize, &str)> = text.char_indices().map(|(i, _)| (i, &text[i..])).collect();
        let mut matched = false;
        for (byte_start, tail) in haystacks.iter().chain(std::iter::once(&(text.len(), ""))) {
            if anchored_start && *byte_start != 0 {
                break;
            }
            let hit = if literal.is_empty() {
                true
            } else {
                tail.starts_with(literal.as_str())
            };
            if hit && (!anchored_end || tail.len() == literal.len()) {
                matched = true;
                break;
            }
        }
        if matched {
            return true;
        }
    }
    false
}

/// 把角色技能里属于同律武器的伤害字段汇成一条「同律武器伤害」技能；
/// 对应上游 `CharBuild.set char` 中 `uweaponData.技能 = [uweaponSkillData]` 那段。
///
/// 规则（逐条对齐上游）：
/// - 来源技能：`同律武器.skill`（下标数组，默认 `[1]`）指向的角色技能；
/// - 取字段条件：名称匹配 `同律武器.filter`（正则，默认 `伤害`）**且**以「伤害」结尾；
/// - 技能名取同律武器名，图标取第一个来源技能的图标。
///
/// 返回 `None` 只留作签名兼容：当前实现恒为 `Some`（与上游无条件覆盖同口径）。
fn aggregate_skill_weapon_fields(weapon: &Record, char: &LeveledChar) -> Option<serde_json::Value> {
    // 来源技能下标（默认 `[1]`，即第二个角色技能；`includes` 按 SameValueZero
    // 比对，非整数下标不命中任何技能）。
    let indices: Vec<usize> = match weapon.value("skill") {
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(|item| {
                let value = item.as_f64()?;
                if !value.is_finite() || value.fract() != 0.0 || value < 0.0 {
                    return None;
                }
                Some(value as usize)
            })
            .collect(),
        _ => vec![1],
    };
    // `filter` 是**正则**源码（上游 `field.名称.match(uweaponData.filter || "伤害")`）。
    // 数据实态只有字面量 / `|` 分支 / `^` `$` 锚 / 字符转义（如 `疑星落|星河寥落`），
    // 用最小 JS 正则子集对齐；其余语法退化为转义后的字面量匹配。
    let filter = weapon.str_or_empty("filter").to_string();
    let source: Vec<&LeveledSkill> = indices
        .iter()
        .filter_map(|index| char.skills.get(*index))
        .collect();
    // 来源为空时上游仍会把空字段的聚合技能写回 `技能`（forEach 空转），
    // 不能返回 None 保留记录里可能残留的内嵌值。

    let mut fields: Vec<Value> = Vec::new();
    for skill in &source {
        // 上游复制的是来源技能**已按各自等级解析并去重后**的字段对象
        // （`sourceSkill.字段` 是 `LeveledSkill` 的输出：标量 `值` / `值2`，同名后写覆盖）。
        // 聚合技能的自身等级不再参与取值，被动等级变化才能传导到聚合字段；
        // 原始记录只用来补齐 `格式` / `削韧` / `tag` 等元数据键。
        for resolved in &skill.fields {
            let name = resolved.base.name.as_str();
            if !name.ends_with("伤害") {
                continue;
            }
            if !filter.is_empty() && !filter_regex_matches(&filter, name) {
                continue;
            }
            let Some(raw) = skill
                .raw_fields
                .iter()
                .rev()
                .find(|field| field.str_ref("名称") == Some(name))
            else {
                continue;
            };
            let mut value = raw.clone().into_value();
            if let Some(object) = value.as_object_mut() {
                object.insert("值".to_string(), serde_json::json!(resolved.value));
                // 上游只在源字段有 `值2` 时才写入解析值（`if (obj.值2)`），键缺失保持缺失
                if object.contains_key("值2") {
                    object.insert("值2".to_string(), serde_json::json!(resolved.value2));
                }
            }
            fields.push(value);
        }
    }

    Some(serde_json::json!({
        "名称": weapon.text("名称"),
        "类型": "同律武器伤害",
        "字段": fields,
    }))
}

/// 从配置构造 MOD 列表；对应上游 `LeveledModHelper.fromId(id, 等级, buffLv)`。
///
/// TS 严格口径（spec §6.4(2)）：下线 MOD 直接报错，由 [`BuildContext::new`] 转为 `None`。
fn build_mods(
    tables: &BuildTables,
    slots: &[ModSlot],
    settings: &CharSettings,
    is_aura: bool,
) -> Result<Vec<LeveledMod>, String> {
    crate::prof!("context::build_mods");
    let mut result = Vec::new();
    for slot in slots {
        let Some((id, level)) = slot else { continue };
        let Some(source) = tables.mods.get(id) else {
            return Err(format!("未知 MOD：{id}"));
        };
        let buff_level = effect_level_for_mod(tables, settings, *id, is_aura);
        result.push(
            tables
                .templates
                .mod_cached(*id, Some(*level), buff_level, || {
                    LeveledMod::from_source(source, Some(*level), buff_level)
                }),
        );
    }
    Ok(result)
}

/// MOD 特效等级；对应上游 `getModBuffLvFromSetting`。
fn effect_level_for_mod(
    tables: &BuildTables,
    settings: &CharSettings,
    mod_id: i64,
    is_aura: bool,
) -> Option<f64> {
    if is_aura {
        // 中枢 MOD 固定按满级（上游 `variant_aura` 走 `fromId(id)` 不带等级 → 等级取满级）
        return None;
    }
    if let Some(level) = settings.mod_effect_level(mod_id) {
        return Some(level);
    }
    // 无配置时取特效上限 `mx`，无特效按 1
    let effect = tables
        .mods
        .get(&mod_id)
        .and_then(|source| source.effect.as_ref());
    match effect {
        Some(record) => Some(record.num("mx").unwrap_or(1.0)),
        None => Some(1.0),
    }
}

/// 从配置构造武器；对应上游 `LeveledWeaponHelper.fromId(...)`。
///
/// TS 严格口径（spec §6.4(2) 的查表入口一致性）：配置点名的武器 id 查不到时整份失败，
/// 由 [`BuildContext::new`] 转为 `None`；`id == 0` 仍表示未装备，返回空武器。
fn build_weapon(
    tables: &BuildTables,
    weapon_id: i64,
    refine: f64,
    level: f64,
    settings: &CharSettings,
    char: &LeveledChar,
) -> Option<LeveledWeapon> {
    crate::prof!("context::build_weapon");
    // id 为 0 表示未装备
    if weapon_id == 0 {
        return Some(LeveledWeapon::empty());
    }
    let source = tables.weapons.get(&weapon_id)?;
    let effect_level = weapon_effect_level(tables, settings, weapon_id, &char.element);
    Some(
        tables
            .templates
            .weapon_cached(weapon_id, Some(refine), Some(level), effect_level, || {
                LeveledWeapon::from_source(
                    source,
                    Some(refine),
                    Some(level),
                    effect_level,
                    &crate::const_tables::COMMON_LEVEL_UP,
                )
            }),
    )
}

/// 武器特效等级；对应上游 `getWBuffLvFromSetting`（限定元素不符时为 0）。
fn weapon_effect_level(
    tables: &BuildTables,
    settings: &CharSettings,
    weapon_id: i64,
    element: &str,
) -> Option<f64> {
    let effect = tables
        .weapons
        .get(&weapon_id)
        .and_then(|source| source.effect.as_ref());
    if let Some(limit) = effect.and_then(|record| {
        let text = record.str_or_empty("限定");
        if text.is_empty() { None } else { Some(text) }
    }) && limit != element
        && element != "any"
    {
        return Some(0.0);
    }
    if let Some(level) = settings.weapon_effect_level(weapon_id) {
        return Some(level);
    }
    match effect {
        Some(record) => Some(record.num("mx").unwrap_or(1.0)),
        None => Some(1.0),
    }
}

/// 目标怪物；对应上游 `new LeveledMonster(enemyId, enemyLevel)`。
///
/// TS 严格口径：查不到怪物时返回 [`crate::error::CalcError::UnknownMonster`]，
/// 由外层（[`BuildContext::new`]）转为 `None`（调用方决定回退策略，见 spec §6.4(1)）。
fn build_enemy(
    tables: &BuildTables,
    settings: &CharSettings,
) -> Result<LeveledMonster, crate::error::CalcError> {
    let Some(raw) = tables.monsters.get(&settings.enemy_id).cloned() else {
        return Err(crate::error::CalcError::UnknownMonster(format!(
            "怪物 {} 未在数据表中找到",
            settings.enemy_id
        )));
    };
    // 启用升华的构筑按梦乡（赛季）变体结算敌人属性（怪物 `s` 覆盖表），与 TS `CharBuild` 同口径
    let use_season_variant = settings.transcend_enabled();
    Ok(tables.templates.monster_cached(
        settings.enemy_id,
        settings.enemy_level,
        settings.is_rouge,
        1.0,
        use_season_variant,
        || {
            LeveledMonster::build(
                raw,
                settings.enemy_level,
                settings.is_rouge,
                // 上游 `LeveledMonster` 的 hpMultiplier 默认 1（构筑里没有血量倍率配置）
                1.0,
                &crate::const_tables::MOB_LEVEL_UP,
                use_season_variant,
            )
        },
    ))
}

/// 便于构造面板子对象（`char.x` / `weapon.x` 等只读基础值）。
pub fn base_map(entries: &[(&str, f64)]) -> AttrMap {
    entries
        .iter()
        .map(|(key, value)| ((*key).to_string(), *value))
        .collect()
}

impl<'a> BuildContext<'a> {
    /// `code` 沙盒的 MOD 槽位词条表（按状态版本缓存，逐条 code 共享同一份）。
    pub(crate) fn mod_slot_maps_cached(&mut self) -> std::sync::Arc<HashMap<String, AttrMap>> {
        if let Some((version, cached)) = &self.mod_maps_cache
            && *version == self.memo.version
        {
            return cached.clone();
        }
        let map = std::sync::Arc::new(mod_slot_maps(self));
        self.mod_maps_cache = Some((self.memo.version, map.clone()));
        map
    }
}

/// 构造 `code` 执行环境里用的 MOD 槽位词条表。
pub fn mod_slot_maps(context: &BuildContext<'_>) -> HashMap<String, AttrMap> {
    let mut map = HashMap::new();
    map.insert("charMods".to_string(), sum_mod_attrs(&context.char_mods));
    map.insert("meleeMods".to_string(), sum_mod_attrs(&context.melee_mods));
    map.insert(
        "rangedMods".to_string(),
        sum_mod_attrs(&context.ranged_mods),
    );
    map.insert("skillMods".to_string(), sum_mod_attrs(&context.skill_mods));
    map
}

fn sum_mod_attrs(mods: &[LeveledMod]) -> AttrMap {
    let mut result = AttrMap::new();
    for mod_ in mods {
        for (key, value) in mod_.add_attr() {
            *result.entry(key).or_insert(0.0) += value;
        }
    }
    result
}

/// 跑一段 `code`，把结果写回属性表。
pub fn run_dynamic_buff(
    code: &str,
    attrs: &mut AttrMap,
    field_attrs: std::sync::Arc<HashMap<String, AttrMap>>,
    bases: std::sync::Arc<HashMap<String, AttrMap>>,
    mod_attrs: std::sync::Arc<HashMap<String, AttrMap>>,
    enemy_level: f64,
) -> (
    std::sync::Arc<HashMap<String, AttrMap>>,
    dynamic::CodeOutcome,
) {
    let mut env = CodeEnv {
        attrs,
        field_attrs,
        bases,
        mod_attrs,
        enemy: dynamic::enemy_attr_map(enemy_level),
        component_targets: Vec::new(),
    };
    let outcome = dynamic::run_code(code, &mut env);
    (env.field_attrs, outcome)
}

#[cfg(test)]
mod send_tests {
    #[test]
    fn context_is_send_sync() {
        fn assert_send_sync<T: Send + Sync>() {}
        assert_send_sync::<super::BuildContext<'static>>();
        assert_send_sync::<super::SkillLists>();
    }
}
