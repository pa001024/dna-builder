//! 构筑求值的内部状态：把数据表 + 配置装配成一份可反复查询的构筑对象。
//! `bonusSourceTable`）。上游把这一切揉在一个可变类里，并用「版本号」做缓存失效；
//! 这里是**一次性构建、只读查询**，因此不需要缓存层——直接算好各张展开表即可。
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
//!      （仅用于遍历求和，顺序本身不影响数值，保序便于阅读 diff）。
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

/// 槽位别名：`协战1` / `assist1` 等价。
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

/// 「来源 → 属性」汇总表。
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

/// 共享编译缓存键（表级 `BuildTables.compile_cache`）：编译环境完整指纹 + 面板绑定指纹
/// + 表达式文本。
/// 信任模型与 v2_plans 相同：指纹相等（u64 单射编码散列）视为输入等价——
/// 编码必须对编译输入单射（可选字段带存在标记、变长序列带计数前缀，
/// 见 `compile_env_digest_uncached`），散列生日碰撞接受。
/// 编译产物是 `(环境输入, 面板绑定, 文本)` 的纯函数：命中即与重编译逐位一致。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct CompileKey {
    /// 编译环境内容指纹（`compile_env_digest`——环境输入全集的结构散列；
    /// 与 v2_plans 同一份「指纹相等 = 编译输入等价」的信任假设）。
    pub env: u64,
    /// 面板绑定表指纹（`panel_keys` 内容散列——编译期 `命名空间 → 面板键` 解析
    /// 依赖该表，而表随 pass 的 buff 表达式集变化：键集在场性不在环境指纹内。
    /// 目标编译恒 0：目标编译的面板键集是无条件全集（`all_weapon_panels`），
    /// 键在场性由环境指纹内事实（武器在场/技能名表）完全决定）。
    pub panel: u64,
    /// 目标编译 (`true`) 或 attr 表达式编译 (`false`)。
    pub is_target: bool,
    /// 表达式原文（目标函数或 buff attr 表达式）。
    pub text: String,
}

impl CompileKey {
    pub fn target(env: u64, text: &str) -> Self {
        Self {
            env,
            panel: 0,
            is_target: true,
            text: text.to_string(),
        }
    }
    pub fn expression(env: u64, panel: u64, text: &str) -> Self {
        Self {
            env,
            panel,
            is_target: false,
            text: text.to_string(),
        }
    }
}

/// 共享编译缓存条目：目标程序 / attr 表达式程序 / 各自的回退判定（回退同样可缓存——
/// 编译失败是环境纯函数，缓存避免逐候选重复失败编译的整轮开销）。
#[derive(Debug, Clone)]
pub(crate) enum CompileCacheEntry {
    Target(std::sync::Arc<crate::target_compile::TargetProgram>),
    TargetFallback,
    Expr(Option<std::sync::Arc<crate::expr_compile::Program>>),
}

/// 面板绑定表（`命名空间 → 面板键`）的内容指纹：单射编码（计数前缀 + 0xff 收尾，
/// 与 `compile_env_digest_uncached` 同约定）的 FNV-1a。
/// 编译期 `static_panel_keys` 解析与面板读取键集由该表完全决定——
/// 同表必同编译产物，异表必须异键。
pub(crate) fn panel_keys_signature(panel_keys: &HashMap<String, String>) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let mut pairs: Vec<(&String, &String)> = panel_keys.iter().collect();
    pairs.sort();
    hash = crate::evaluate::fnv1a(hash, &(pairs.len() as u64).to_le_bytes());
    for (namespace, key) in pairs {
        hash = crate::evaluate::fnv1a(hash, namespace.as_bytes());
        hash = crate::evaluate::fnv1a(hash, &[0xff]);
        hash = crate::evaluate::fnv1a(hash, key.as_bytes());
        hash = crate::evaluate::fnv1a(hash, &[0xff]);
    }
    hash
}

/// 构筑实例：一次性装配完成的只读快照。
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
    /// 与 `buffs` 下标一一对应的生效标记：BUFF 数据 `禁用` 命中任一已装备 MOD id 时为 false，
    /// 不参与属性汇总 / 减伤 / 乘法 / 条件 / code 施加。MOD 增删后由
    /// [`Self::refresh_buff_activation`] 重算。
    pub buff_active: Vec<bool>,
    /// 动态槽位：`buffs` 的下标（装配序），取代整表深拷贝。
    pub dynamic_buffs: Vec<usize>,
    /// 装配期剔除的 BUFF（收益计算的移除口径）。
    /// 只覆盖 settings.buffs 装配不到的来源：潜质（settings.traits）、魔灵（settings.pet_id）、
    /// 装备派生 / 溯源 / 升华合成 BUFF；常规 BUFF 仍走调用方的 settings 克隆剔除。
    /// 带结构化来源的条目按「名称 + 来源身份」精确匹配，其余按名整体剔除。其余路径恒为空。
    pub excluded_buffs: Vec<crate::buff_exclusion::BuffExclusion>,
    pub enemy: LeveledMonster,
    /// 全部 MOD（四槽 + 中枢），顺序与上游 `mods` 一致。
    pub mods: Vec<usize>,
    /// 基础加成表。
    pub source_table: BonusSourceTable,
    /// 条件BUFF字段级增量缓存。
    /// 一次性构建的上下文里只需防同一次求值内重复差分。
    pub(crate) conditional_props_cache: Option<Vec<BuffFieldConditional>>,
    /// 技能字段表缓存（`Evaluator::new` 输入三元组的版本键缓存）。
    /// 输入（收敛属性/条件增量/远程多重）全部是上下文状态的纯函数，
    /// 同一 `memo.version` 下逐位一致；状态变更经 `invalidate_derived` 清空。
    /// 上游 `createAstEvalContext` 每次重建，本移植为批量复用同一会话而缓存
    /// （单次求值仍是冷构建，行为一致）。

    /// 条件 code 差分基线是否正在计算中（重入保护标志）。
    /// 基线计算内部经 attr 型 BUFF 的表达式求值会再次进入差分函数，
    /// 此时直接返回空（基线本就不含条件 code），同时掐断无限递归。
    pub(crate) scoped_code_computing: bool,
    /// `weapon_panels_for` 选中槽 code 回填重入保护：回填经全量属性重算，
    /// 其内部 code 沙盒装配会再次进入本函数，重入时跳过回填（返回裸槽位面板）。
    pub(crate) panels_correcting: bool,
    /// 收敛迭代进行中的当前帧属性（重入读取语义）：收敛循环每 pass 开始时装入，
    /// 循环退出时取走。验证 pass 的回填面板会重入属性计算——嵌套重算在
    /// `panels_correcting` 保护下走无回填算子，而进入验证 pass 的前提是廉价迭代
    /// 已无写入（当前帧即该算子不动点），嵌套收敛到同一不动点，故重入时
    /// 直接返回当前帧与全量重收敛逐位一致。
    pub(crate) attrs_in_progress: Option<super::attrmap::AttrMap>,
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
    restricted_skill_names: std::sync::OnceLock<HashSet<String>>,
    /// 当前上下文是否为协战 peer：团队命名空间统一按不可解析处理（自身角色名除外）。
    pub restricted_namespaces: bool,
    /// 求值记忆：状态版本号 + 属性 / 武器面板结果缓存（见 [`EvalMemo`]）。
    pub(crate) memo: EvalMemo,
    /// v2 引擎缓存：装配指纹键控的编译产物（跨版本复用）+ memo.version 键控的 pass 求值。
    /// 结构变化必伴随版本 bump（v1 memo 的正确性同样依赖该不变式），因此版本命中即结构命中。
    pub(crate) v2_cache: Option<Box<V2Cache>>,
    /// 装配结构世代：MOD/BUFF 列表结构突变即 +1（指纹纯结构函数，世代不变即不变）。
    pub(crate) structure_version: u64,
    /// 结构指纹缓存：环形 4 世代 × `(窄参数化指纹, 空参指纹)`——
    /// 探针期基态 / 探针态两个世代交替，单世代槽会被交替驱逐打空。
    pub(crate) v2_fp_cache: Vec<(u64, Option<u64>, Option<u64>)>,
    /// DOT 频率分解缓存（版本键；同一状态下的多次 `DOT伤害` 查询共享一次计算）。
    pub(crate) dot_cache: Option<(u64, std::sync::Arc<Vec<super::damage::DotSourceFreq>>)>,
    /// `code` 沙盒的 MOD 槽位词条表（版本键）。
    pub(crate) mod_maps_cache: Option<(u64, std::sync::Arc<HashMap<String, AttrMap>>)>,
    /// `code` 沙盒的只读基础值子对象（与构筑武器绑定，上下文生命周期内不变）。
    pub(crate) code_bases_cache: Option<std::sync::Arc<HashMap<String, AttrMap>>>,
    /// 武器技能（含 MOD 技能替换）一次装配后不变，懒建一次。
    skill_lists: std::sync::OnceLock<std::sync::Arc<SkillLists>>,
    pub(crate) eval_statics: Option<EvalStatics>,
    /// 表达式求值的持久缓存宿主：求值会话借用（构造取出、析构还回），
    /// 收敛 pass 间与探针复用。嵌套会话空转时退化为全新冷缓存（等价 v1 每 pass 新建）。
    pub(crate) eval_store: crate::ast_eval::EvalStore,
    /// 探针逐位复用槽：扫描循环在探查前捕获基准快照与基准值，
    /// 探针求值输入逐位一致时直接复用基准值（跳过伤害链求值）。
    pub(crate) probe_reuse: Option<ProbeReuse>,
    /// 探针键级短路闭集（与 probe_reuse 同批捕获）：写入键 ∩ 闭集 = ∅
    /// 时整份探针求值（收敛 + 伤害链）可跳过，直接复用基准值。
    pub(crate) probe_closure: Option<crate::closure::ProbeClosure>,
    /// attr 表达式脚手架缓存：`(下标, 表达式集)` + 命名空间扫描结果按内容指纹
    /// 跨 pass/探针复用（attr_expressions 装配后不可变，指纹 = 逐 BUFF 表达式串
    /// 内容散列，命中即与现算逐字一致）。
    pub(crate) expr_scaffold: HashMap<u64, std::sync::Arc<ExprScaffold>>,
    /// attr 表达式编译缓存：`(skill_keys Arc, 面板绑定指纹)` 键控世代，
    /// 表达式串 → 编译产物（程序 / 回退标记）。技能替换重置 `skill_lists` 时
    /// `eval_statics` 重建 Arc，指针失配即整批重编译；面板绑定随探针 buff
    /// 表达式集变化（命名空间扫描旗标），指纹失配同样整批重编译——
    /// 编译产物的面板读取键集由绑定表决定，跨绑定复用即静默错读。
    pub(crate) expr_programs: (
        Option<(
            std::sync::Arc<HashMap<String, String>>,
            u64,
            std::sync::Arc<SkillLists>,
            [u64; 3],
        )>,
        HashMap<String, Option<std::sync::Arc<crate::expr_compile::Program>>>,
    ),
    /// 收敛证书命中标记：本 pass 全部编译表达式输入逐位命中上轮（收敛态），
    /// 主循环据此直跳出口（验证 pass 在 W=0 不变式下无信息）。
    pub(crate) conv_certified: bool,
    /// 条件通道证书状态：0=未验证/实例集变化 1=全实例输入逐位命中 2=存在失配。
    /// 捕获键为 (section 序, 实例下标)——实例集身份变化直接失配。
    pub(crate) cond_cert_state: u8,
    /// 条件 MOD 输入向量捕获：逐实例 [max_id_count bits, 逐条件解析值 bits]。
    pub(crate) cond_inputs: std::collections::HashMap<(u8, usize), Vec<u64>>,
    /// 编译表达式输入快照缓存：`(buff 下标, 写键)` → (上轮输入向量 bits, 输出值)。
    /// 输入逐位一致 ⇒ 程序输出逐位一致（纯函数），跳过供值后 VM 求值；
    /// 与编译产物同世代失效（技能替换重编译时一并清空）。
    pub(crate) compiled_input_cache: HashMap<(usize, String, String), (Vec<u64>, f64)>,
    /// 目标求值编译缓存：`(世代键, 程序或回退)`——世代键 = eval_statics 的
    /// skill_lists 地址 + custom_variables 快照（技能替换/变量变更即整批重编译）。
    pub(crate) target_program: Option<(
        usize,
        Vec<(String, String)>,
        String,
        Option<std::sync::Arc<crate::target_compile::TargetProgram>>,
    )>,
    /// endgame 写者结构缓存：`(plan 身份, 表达式覆盖签名, 技能列表句柄, 写者产物)`——
    /// 签名不一致即重建；技能替换重置 `skill_lists` 后句柄不再 ptr_eq，写者随之重建。
    pub(crate) endgame_writers_cache: Vec<(
        u64,
        crate::engine::converge::ExprCoverage,
        std::sync::Arc<SkillLists>,
        Vec<crate::engine::converge::ExprWriter>,
        Vec<[f64; 4]>,
    )>,
    /// endgame 振荡出口标志：本次 `converge_endgame` 经 16-pass 病态兜底退出
    /// （同 v1 分支的 pure_exit=false——出口 attrs 不可按当前版本入 memo）。
    pub(crate) endgame_cap_exit: bool,
    /// 编译环境指纹摊销：`(skill_lists 指针, memo.version, digest)`——
    /// 版本不变即无任何装配/写态变更（全部 mutation 都 bump），指纹必然逐位相同。
    /// 版本单调递增不回退（rollback 亦 bump），键失配只重算不错用。
    pub(crate) compile_digest_cache: Option<(usize, u64, u64)>,
}

/// 收敛表达式脚手架：pass 间不变的结构性事实（表达式集 + 命名空间扫描）。
#[derive(Debug)]
pub(crate) struct ExprScaffold {
    pub expressions: Vec<(usize, Vec<(String, String)>)>,
    pub namespaces: Vec<String>,
}

/// 探针复用快照：基准求值的全部**实际消费输入**逐位快照。
/// 完备性口径（与 expr_cache 读取集校验同一论证）：
/// - 录制器手表：求值路径全部 attr/panel 读取点（表达式/技能字段/自定义变量）
/// - 静态伤害键集：伤害链/DOT/召唤物/防御乘区的直读键（绕开求值器的直接读取）
/// - 直读键集：`total_bonus`/`scoped_mods_bonus`/mod 追伤直读等不走属性表的查询
/// - 字段输入快照：缩放键有效值 + 条件BUFF增量 + 技能等级（fields_with_attr 口径）
/// 全部逐位一致 ⇒ 求值是纯函数 ⇒ 结果逐位一致。
#[derive(Debug, Clone)]
pub(crate) struct ProbeReuse {
    target: String,
    pub(crate) value: f64,
    pub(crate) attr_watches: Vec<(&'static str, u64)>,
    pub(crate) panel_watches: Vec<(String, &'static str, u64)>,
    static_attrs: Vec<(&'static str, u64)>,
    static_panels: Vec<(String, &'static str, u64)>,
    cond_bits: Vec<u64>,
    skill_levels: [u64; 3],
    /// 攻击细分乘区输出快照：`attack_type_cache` 逐条目的 (bonus, independent) bits。
    /// total_bonus/scoped 聚合读逃逸手表与属性快照——只校验输入键集无法覆盖，
    /// 按输出整体比对（输出是聚合读的纯函数，求值只需输出本身）。
    atktype_entries: Vec<(String, u64, u64)>,
}

/// 伤害链/DOT/召唤物直读的角色属性键（`damage.rs` + `ast_eval` 字段层审计全集）。
/// 元素键按构筑角色元素与全要素两口径并入（元素集合固定六个，超集无漏）。
pub(crate) const DAMAGE_ATTR_KEYS: &[&str] = &[
    "攻击",
    "增伤",
    "技能伤害",
    "武器伤害",
    "独立增伤",
    "技能独立增伤",
    "召唤物独立增伤",
    "召唤物伤害",
    "召唤物属性继承比例",
    "召唤物攻击速度",
    "召唤物范围",
    "失衡易伤",
    "属性穿透",
    "赛季增伤",
    "歧视",
    "全属性弱点",
    "转属克",
    "转属逆",
    "转切割",
    "转贯穿",
    "转震荡",
    "转灾厄",
    "切割增伤",
    "贯穿增伤",
    "震荡增伤",
    "灾厄增伤",
    "昂扬",
    "背水",
    "技能无视防御",
    "无视防御",
    "技能触发",
    "追加伤害",
    "技能追伤",
    "充盈威力",
    "转充盈",
    "秽兽增伤",
    "军团增伤",
    "神弃者增伤",
    "神使增伤",
    "华胥增伤",
    "火属性弱点",
    "水属性弱点",
    "雷属性弱点",
    "风属性弱点",
    "光属性弱点",
    "暗属性弱点",
    "火属性增伤",
    "水属性增伤",
    "雷属性增伤",
    "风属性增伤",
    "光属性增伤",
    "暗属性增伤",
    "技能威力",
    "技能耐久",
    "技能效益",
    "技能范围",
    "技能速度",
    "技能倍率加数",
    "技能倍率乘数",
    "技能倍率赋值",
];

/// 伤害链直读的面板键（双爆/触发/攻击/增伤池/追伤分量/阵营）。
pub(crate) const DAMAGE_PANEL_KEYS: &[&str] = &[
    "攻击",
    "暴击",
    "暴伤",
    "触发",
    "增伤",
    "独立增伤",
    "歧视",
    "多重",
    "追加伤害",
    "技能追伤",
    "自属性追伤",
    "火属性追伤",
    "水属性追伤",
    "雷属性追伤",
    "风属性追伤",
    "光属性追伤",
    "暗属性追伤",
    "秽兽增伤",
    "军团增伤",
    "神弃者增伤",
    "神使增伤",
    "华胥增伤",
];

/// 绕过属性表的直读键（`total_bonus`/`scoped_mods_bonus`/`add_attr_value` 查询）：
/// 探针写入这些键即影响伤害链，即使面板/属性快照一致。
pub(crate) const DAMAGE_DIRECT_KEYS: &[&str] = &[
    "触发倍率",
    "歧视",
    "追加伤害",
    "自属性追伤",
    "火属性追伤",
    "水属性追伤",
    "雷属性追伤",
    "风属性追伤",
    "光属性追伤",
    "暗属性追伤",
    "秽兽增伤",
    "军团增伤",
    "神弃者增伤",
    "神使增伤",
    "华胥增伤",
    "召唤物范围转化",
    "E技能等级",
    "Q技能等级",
    "P技能等级",
];

#[derive(Debug, Clone, Default)]
pub(crate) struct EvalStatics {
    variables: Vec<(String, String)>,
    skill_lists_addr: usize,
    // 字段本体 Arc 共享：缓存命中/构造求值器的克隆只剩 Arc 计数
    // （收敛 pass 每 pass 两个求值器，整表克隆曾是 evaluator_new 的主成本）。
    pub variable_asts: std::sync::Arc<HashMap<String, std::sync::Arc<crate::ast_parser::AstNode>>>,
    pub skill_keys: std::sync::Arc<HashMap<String, String>>,
    pub functions: std::sync::Arc<HashMap<String, (Vec<String>, String)>>,
    pub function_asts: std::sync::Arc<HashMap<String, std::sync::Arc<crate::ast_parser::AstNode>>>,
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

/// v2 引擎的分层缓存：编译产物按装配结构指纹复用，pass 求值按状态版本复用。
///
/// `plan` 跨版本复用是正确的：求值期的全部可变输入（props 数值 / buff_active /
/// 条件与 attr 表达式的改写）都经模板归并或运行时谓词现判，不进编译产物。
#[derive(Debug, Clone)]
pub(crate) struct V2Cache {
    pub(crate) fingerprint: u64,
    plan: std::sync::Arc<crate::engine::plan::BuildPlan>,
    /// 增量求值状态（列 + 逐实例写入值 + 寄存器文件）：跨 pass 复用，版本间增量同步。
    pub(crate) state: crate::engine::plan::PlanState,
    /// 最近一次求值的状态版本（版本变即同步重跑）。
    pub(crate) eval_version: Option<u64>,
    /// 边界转换缓存：`(版本, base 输出, 逐槽面板输出)`——
    /// 版本内槽位内容不可变，AttrMap 转换结果确定。
    outputs_cache: (
        u64,
        Option<AttrMap>,
        std::collections::HashMap<crate::context::WeaponRef, Option<AttrMap>>,
    ),
}

/// v2 编译产物全局缓存（`BuildTables` 持有）：指纹命中即复用共享 plan，
/// 未命中编译后登记。容量上限整体清空（autogear 轮内结构基数小，清空代价一次编译）。
fn v2_plan_cached(
    ctx: &BuildContext<'_>,
    fingerprint: u64,
) -> std::sync::Arc<crate::engine::plan::BuildPlan> {
    {
        let guard = ctx.tables.v2_plans.lock().expect("v2 plan lock");
        if let Some(plan) = guard.get(&fingerprint) {
            crate::prof::incr("v2::plan_hit");
            return plan.clone();
        }
    }
    crate::prof::incr("v2::plan_miss");
    let plan = {
        crate::prof!("v2::compile");
        std::sync::Arc::new(crate::engine::plan::BuildPlan::compile(ctx))
    };
    let mut guard = ctx.tables.v2_plans.lock().expect("v2 plan lock");
    if guard.len() >= 256 && !guard.contains_key(&fingerprint) {
        guard.clear();
    }
    guard.insert(fingerprint, plan.clone());
    plan
}

impl<'a> BuildContext<'a> {
    /// 当前状态下 v2 统一 recipe 的求值保障：编译产物按结构指纹复用，
    /// 本版本已求值则零成本返回。返回 `(plan, slots)` 的不可变借用——
    /// 读取面是 `plan.base_outputs` / `plan.char_outputs` / `plan.panel_outputs(target)`。
    /// 结构指纹缓存读取：世代内首趟计算，后续零成本。
    /// 窄参数化（`Some`）与空参（`None`）各存一档——探针期往返不重算。
    /// 指纹是纯结构函数（键并集 + 静态装配量，无动态值，见 `structural_fingerprint`），
    /// 世代只随 MOD/BUFF 列表结构突变前进。
    fn v2_fingerprint_cached(&mut self, narrow: Option<&[usize; 4]>) -> u64 {
        let generation = self.structure_version;
        let keyed = narrow.is_some();
        if let Some(entry) = self.v2_fp_cache.iter().find(|entry| entry.0 == generation) {
            let hit = if keyed { entry.1 } else { entry.2 };
            if let Some(fingerprint) = hit {
                return fingerprint;
            }
        }
        let fingerprint = {
            crate::prof!("v2::fingerprint");
            crate::engine::plan::BuildPlan::fingerprint(self, narrow)
        };
        // 世代结构在求值期不变（mods_mut/buff 探针只在装配与探针边界进出），
        // 计算中途世代不变——直接写入对应世代槽。
        if self.v2_fp_cache.len() >= 4
            && !self.v2_fp_cache.iter().any(|entry| entry.0 == generation)
        {
            self.v2_fp_cache.remove(0);
        }
        match self
            .v2_fp_cache
            .iter_mut()
            .find(|entry| entry.0 == generation)
        {
            Some(entry) => {
                if keyed {
                    entry.1 = Some(fingerprint);
                } else {
                    entry.2 = Some(fingerprint);
                }
            }
            None => {
                self.v2_fp_cache.push((
                    generation,
                    keyed.then_some(fingerprint),
                    (!keyed).then_some(fingerprint),
                ));
            }
        }
        fingerprint
    }

    pub(crate) fn v2_eval(&mut self) -> (&crate::engine::plan::BuildPlan, &[f64]) {
        if self.v2_cache.is_none() {
            let fingerprint0 = self.v2_fingerprint_cached(None);
            let plan = v2_plan_cached(self, fingerprint0);
            let state = plan.new_state(self);
            self.v2_cache = Some(Box::new(V2Cache {
                fingerprint: fingerprint0,
                plan,
                state,
                eval_version: None,
                outputs_cache: (0, None, std::collections::HashMap::new()),
            }));
        }
        let version = self.memo.version;
        let need_eval =
            self.v2_cache.as_ref().and_then(|cache| cache.eval_version) != Some(version);
        if need_eval {
            // 结构指纹在借用缓存前算好（编译输入只含装配事实，与缓存写入不冲突）；
            // 整体取出再操作：重编译 / 求值都需要 ctx 的不可变借用，与缓存的可变借用冲突。
            // 指纹按缓存 plan 的窄模板覆盖数参数化：尾部追加落在通用溢出槽内时
            // （MOD 探针）指纹不变、编译产物复用。
            let narrow = self
                .v2_cache
                .as_ref()
                .map(|cache| cache.plan.mod_narrow_counts);
            let fingerprint = self.v2_fingerprint_cached(narrow.as_ref());
            crate::prof!("v2::reeval_block");
            let mut cache = self.v2_cache.take().expect("v2 cache");
            // 键集逃逸：探针 MOD 携带编译期键空间外的键时吸收会静默丢贡献，按结构变化处理
            // （重编译在探针态 intern 探针键，逃逸消失；回滚后键集回落指纹匹配复用）。
            let escaped = {
                crate::prof!("v2::key_escape");
                cache.plan.key_escape(self)
            };
            if cache.fingerprint != fingerprint || escaped {
                crate::prof::incr("v2::recompile");
                cache.plan = v2_plan_cached(self, fingerprint);
                cache.state = {
                    crate::prof!("v2::new_state");
                    cache.plan.new_state(self)
                };
                cache.fingerprint = fingerprint;
            } else {
                crate::prof!("v2::sync");
                cache.plan.sync(self, &mut cache.state);
            }
            {
                crate::prof!("v2::eval_slots");
                cache.plan.eval_slots(&mut cache.state);
            }
            cache.eval_version = Some(version);
            self.v2_cache = Some(cache);
        }
        if !need_eval {
            crate::prof::incr("v2::fastpath");
        }
        let cache = self.v2_cache.as_ref().expect("v2 cache");
        (
            cache.plan.as_ref() as &crate::engine::plan::BuildPlan,
            cache.state.slots(),
        )
    }

    /// 编译产物 Arc 克隆（调用方需跨借用持有 plan 的场景）。
    pub(crate) fn v2_plan_arc(&mut self) -> std::sync::Arc<crate::engine::plan::BuildPlan> {
        let _ = self.v2_eval();
        self.v2_cache.as_ref().expect("v2 cache").plan.clone()
    }

    /// v2 角色段输出（finalize 前、未截断；`base_attributes` 内脏的读取面）。
    pub(crate) fn v2_base_attrs(&mut self) -> AttrMap {
        crate::prof!("v2::read_outputs");
        let version = self.memo.version;
        if let Some(v2) = self.v2_cache.as_mut() {
            let cache = &mut v2.outputs_cache;
            if cache.0 == version
                && let Some(hit) = cache.1.as_ref()
            {
                crate::prof::incr("v2::out_hit");
                return hit.clone();
            }
            cache.0 = version;
            cache.1 = None;
            cache.2.clear();
        }
        crate::prof::incr("v2::out_miss");
        let converted = {
            let (plan, slots) = self.v2_eval();
            crate::prof!("v2::convert");
            plan.read_outputs(&plan.base_outputs, slots)
        };
        self.v2_cache.as_mut().expect("v2 cache").outputs_cache.1 = Some(converted.clone());
        converted
    }

    /// v2 面板段输出（未折叠；`weapon_panel` 内脏的读取面）。继承型同律无独立面板。
    pub(crate) fn v2_panel(&mut self, target: WeaponRef) -> Option<AttrMap> {
        let version = self.memo.version;
        if let Some(v2) = self.v2_cache.as_mut() {
            let cache = &mut v2.outputs_cache;
            if cache.0 != version {
                cache.0 = version;
                cache.1 = None;
                cache.2.clear();
            }
            if let Some(hit) = cache.2.get(&target) {
                crate::prof::incr("v2::out_hit");
                return hit.clone();
            }
        }
        crate::prof::incr("v2::out_miss");
        let converted = {
            let (plan, slots) = self.v2_eval();
            crate::prof!("v2::convert");
            plan.panel_outputs(target)
                .map(|outputs| plan.read_outputs(outputs, slots))
        };
        self.v2_cache
            .as_mut()
            .expect("v2 cache")
            .outputs_cache
            .2
            .insert(target, converted.clone());
        converted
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
    /// 装配一份构筑。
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

    /// 带 BUFF 排除集的装配：收益计算的移除口径用。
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
        // 不改 `settings.char_skill_level`（自动配装会把 settings 序列化回填）。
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
            let mut snapshot = settings.clone();
            snapshot.transcend_raw = None;
            snapshot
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
            enemy: {
                crate::prof!("ctxnew::default_enemy");
                LeveledMonster::build(
                    default_enemy_record(),
                    80.0,
                    false,
                    1.0,
                    &crate::const_tables::MOB_LEVEL_UP,
                    false,
                )
            },
            mods: Vec::new(),
            source_table: BonusSourceTable::default(),
            conditional_props_cache: None,
            scoped_code_computing: false,
            panels_correcting: false,
            attrs_in_progress: None,
            custom_variables: settings.custom_variables.iter().cloned().collect(),
            team_weapon_categories: Vec::new(),
            peer_attrs: [None, None],
            peer_contexts: [None, None],
            peer_skill_values: HashMap::new(),
            peer_skill_index: std::sync::OnceLock::new(),
            restricted_skill_names: std::sync::OnceLock::new(),
            restricted_namespaces: false,
            memo: EvalMemo::default(),
            v2_cache: None,
            structure_version: 0,
            v2_fp_cache: Vec::new(),
            dot_cache: None,
            mod_maps_cache: None,
            code_bases_cache: None,
            skill_lists: std::sync::OnceLock::new(),
            eval_statics: None,
            eval_store: crate::ast_eval::EvalStore::default(),
            probe_reuse: None,
            probe_closure: None,
            expr_scaffold: HashMap::new(),
            expr_programs: (None, HashMap::new()),
            compiled_input_cache: HashMap::new(),
            conv_certified: false,
            cond_cert_state: 0,
            cond_inputs: std::collections::HashMap::new(),
            target_program: None,
            endgame_writers_cache: Vec::new(),
            endgame_cap_exit: false,
            compile_digest_cache: None,
        };

        // `等级来源`：手动 BUFF 等级取来源侧有效技能等级（wasm 请求不再预改写）；
        // 协战 peer 由主控上下文预算后传入，避免 team 字段清空后无法跨侧解析。
        let legacy_payload = settings
            .transcend_effects
            .as_ref()
            .is_some_and(|payload| !payload.excludes_carried && !payload.excludes_trace);
        if !legacy_payload {
            crate::prof!("ctxnew::buff_levels");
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

        // 升华词条技能替换先于同律武器派生：同律吃替换后的字段
        if let Some(effects) = transcend_effects {
            crate::transcend::apply_skill_replacements(
                &mut context.char.skills,
                &effects.skill_replacements,
            );
        }

        // MOD 特效等级：上游 `getModBuffLvFromSetting`（无配置时取特效 `mx`，无特效时 1）
        // TS 严格口径：下线 MOD 整份失败（spec §6.4(2)），`?` 转为 `None`。
        let char_mods = {
            crate::prof!("ctxnew::mods");
            build_mods(tables, settings.char_slots(), settings, false).ok()?
        };
        let melee_mods = build_mods(tables, settings.melee_slots(), settings, false).ok()?;
        let ranged_mods = build_mods(tables, settings.ranged_slots(), settings, false).ok()?;
        let skill_mods = build_mods(tables, settings.skill_slots(), settings, false).ok()?;
        context.aura_mod = {
            // 中枢 0/缺省 = 无中枢；只有正数 id 才查表。
            let aura = settings.variant_aura();
            if aura > 0 {
                build_mods(tables, &[Some((aura, 10.0))], settings, true)
                    .ok()?
                    .pop()
            } else {
                None
            }
        };

        // 武器
        context.melee_weapon = {
            crate::prof!("ctxnew::weapons");
            build_weapon(
                tables,
                settings.melee_weapon,
                settings.melee_weapon_refine,
                settings.melee_weapon_level,
                settings,
                &context.char,
            )?
        };
        context.ranged_weapon = build_weapon(
            tables,
            settings.ranged_weapon,
            settings.ranged_weapon_refine,
            settings.ranged_weapon_level,
            settings,
            &context.char,
        )?;

        // 同律武器：从角色记录的 `同律武器[0]` 取（技能等级 = 当前角色技能等级）
        {
            crate::prof!("ctxnew::skill_weapon");
            context.rebuild_skill_weapon();
        }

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
        // 装备来源：载荷声明 `excludesCarried` 时从完整 settings 派生；否则视载荷为完整合成，不再派生以免双计。
        // 溯源仅在未带 `transcendEffects` 载荷时派生，载荷路径已由 TS 合成。
        let derive_carried = settings
            .transcend_effects
            .as_ref()
            .map_or(true, |payload| payload.excludes_carried);
        let carried_buffs = if derive_carried {
            crate::prof!("ctxnew::carried");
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
        // 溯源：载荷声明 `excludesTrace` 时从完整 settings 派生；否则视载荷为完整合成，不再派生以免双计。
        let derive_trace = settings
            .transcend_effects
            .as_ref()
            .map_or(true, |payload| payload.excludes_trace);
        let trace_effects = if derive_trace {
            crate::prof!("ctxnew::trace");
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
        {
            crate::prof!("ctxnew::activate");
            context.refresh_buff_activation();
        }
        // 技能等级属性化：BUFF / MOD / 自定义 BUFF 的 `E/Q/P技能等级`
        // 汇总后二次装配角色技能与同律武器
        {
            crate::prof!("ctxnew::skill_lv");
            context.refresh_skill_levels();
        }
        // 怪物
        context.enemy = {
            crate::prof!("ctxnew::enemy");
            build_enemy(tables, settings).ok()?
        };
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
    /// 角色名重名按 assist1 → assist2 取名；槽位别名在任一侧配置了有效角色 id 时全量注册，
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
    /// 只看已配置的 `teamN`，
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

    /// 角色名（不做 6 位 id 右移）。
    fn char_name(&self, char_id: i64) -> Option<&str> {
        self.tables.chars.get(&char_id)?.str_ref("名称")
    }

    /// 魔灵生效技能等级。
    /// = 突破等级 + 潜质加成（如「老道」+1），钳制到 0-4。该值同时是魔灵技能 BUFF 的等级。
    pub fn effective_pet_level(&self) -> f64 {
        let base = if self.settings.pet_level.is_finite() {
            self.settings.pet_level
        } else {
            3.0
        };
        (base + self.trait_pet_level_bonus()).clamp(0.0, 4.0)
    }

    /// 潜质带来的魔灵技能等级加成。
    /// 只有「老道」（基础潜质 id 1030）提供 +1——这类效果无法用属性表达。
    fn trait_pet_level_bonus(&self) -> f64 {
        self.settings
            .traits
            .iter()
            .flatten()
            .filter(|(bid, _)| *bid == 1030)
            .count() as f64
    }

    /// 魔灵主动技的原始冷却（秒）。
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

    /// 魔灵主动技的效果持续时间（秒）。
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

    /// 潜质提供的魔灵CD缩减总和。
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

    /// 魔灵主动技的生效覆盖率。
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
    /// 关键：数据包里同律武器**没有** `技能` 字段——它的技能是上游在运行时
    /// 从角色技能里筛出来拼的（`CharBuild.set char`）：
    /// 取 `同律武器.skill`（默认 `[1]`，即下标 1 的角色技能）作为来源技能，
    /// 把其中名称匹配 `同律武器.filter`（默认 `伤害`）且以「伤害」结尾的字段
    /// 汇成一条 `同律武器伤害` 技能。少这一步，同律武器的伤害字段会整体取不到。
    fn rebuild_skill_weapon(&mut self) {
        let Some(raw_record) = self.char.raw.objs("同律武器").into_iter().next() else {
            self.skill_weapon = None;
            return;
        };
        // 无技能替换时，聚合 + 构建是 `(角色 id, 技能等级, 角色等级)` 的纯函数——
        // 跨候选共享模板（替换改写角色技能字段、不进键，走慢路径现算）。
        let no_replacements = self
            .transcend_effects()
            .is_none_or(|effects| effects.skill_replacements.is_empty());
        if no_replacements {
            let char_id = self.char.id;
            let skill_levels = self.char_skill_levels;
            let char_level = self.settings.char_level;
            let weapon = self.tables.templates.skill_weapon_cached(
                char_id,
                &skill_levels,
                char_level,
                || self.build_skill_weapon_slow(&raw_record),
            );
            self.skill_weapon = Some(weapon);
            return;
        }
        self.skill_weapon = Some(self.build_skill_weapon_slow(&raw_record));
    }

    /// 同律武器慢路径构建：字段聚合 + 等级实例化（模板缓存未命中 / 有替换时）。
    fn build_skill_weapon_slow(
        &mut self,
        raw_record: &crate::record::Record,
    ) -> LeveledSkillWeapon {
        let mut raw = raw_record.clone();
        // 同律技能等级取来源技能的最终等级（无来源时退回被动等级）。
        // 与 Python SDK 口径一致。
        // 注意：必须在聚合技能写回前读取原始 `skill` 下标。
        let sync_index = skill_sync_source_index(&raw);
        // 聚合技能必须无条件重写：求值会话的共享武器记录可能已被塞入烘焙过的聚合技能，
        // 这份记录随后被序列进 wasm 会话 tables；若因记录里已有 `技能` 就跳过聚合，
        // 整份会话就被钉死在第一个 UI 构筑的技能等级上（收益计算失真）。
        {
            crate::prof!("skw::aggregate");
            if let Some(aggregated) = aggregate_skill_weapon_fields(&raw, &self.char) {
                raw.insert("技能", serde_json::json!([aggregated]));
            }
        }
        {
            crate::prof!("skw::build");
            LeveledSkillWeapon::build(
                &raw,
                Some(resolve_skill_level(&self.char_skill_levels, sync_index)),
                Some(self.settings.char_level),
                &crate::const_tables::COMMON_LEVEL_UP,
            )
        }
    }

    /// 技能等级属性池 `[E, Q, P]`：=`E/Q/P技能等级` 属性的**静态数值**聚合（不是最终等级）。
    /// 字符串表达式 attr 在 `apply_buff_attr` 求值后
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
    /// 最终等级 = `clamp(round(base + Σ三键), 1..30)`；
    /// 等级变化时用 `char_cached` 重建角色技能、重放技能替换、重建同律武器。
    /// 幂等：属性池不变时重复调用不再重建。
    pub fn refresh_skill_levels(&mut self) {
        // 不按「加成为零」提前返回：最后一个三键来源被移除时（MOD 回滚 / BUFF 失效）
        // 等级必须回到基础值；幂等由「levels 与当前值比较」保证。
        let bonus = {
            crate::prof!("skilllv::bonus");
            self.skill_level_bonus()
        };
        let levels = crate::transcend::add_skill_levels(self.settings.char_skill_level, bonus);
        if levels == self.char_skill_levels {
            crate::prof::incr("skilllv::unchanged");
            return;
        }
        crate::prof::incr("skilllv::changed");
        self.char_skill_levels = levels;
        let lookup_id =
            crate::models::normalize_team_char_id(Some(self.char.id)).unwrap_or(self.char.id);
        let char_level = self.settings.char_level;
        let raw = self.char.raw.clone();
        let mut char = {
            crate::prof!("skilllv::char_clone");
            self.tables
                .templates
                .char_cached(lookup_id, Some(char_level), &levels, || {
                    LeveledChar::new(
                        raw.clone(),
                        Some(char_level),
                        &levels,
                        &crate::const_tables::COMMON_LEVEL_UP,
                    )
                })
        };
        // 技能替换与装配起点同序：替换后的字段供同律武器聚合读取
        if let Some(effects) = self.transcend_effects() {
            crate::prof!("skilllv::replace");
            crate::transcend::apply_skill_replacements(
                &mut char.skills,
                &effects.skill_replacements,
            );
        }
        self.char = char;
        {
            crate::prof!("skilllv::rebuild_inner");
            self.rebuild_skill_weapon();
        }
        self.sync_inherited_skill_weapon();
        // 武器技能列表按等级派生（含 MOD 替换），等级变化后必须重建
        self.skill_lists = std::sync::OnceLock::new();
    }

    /// 同律武器继承近战/远程时同步伤害类型。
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

    /// 装配 BUFF 列表。
    /// 上游口径：有 `code` **且**没有普通属性的 BUFF 只进 `dynamicBuffs`；
    /// 有 `code` 但同时有普通属性的复合 BUFF 两边都进（普通属性先汇总，code 后施加）。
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
                    // 已删行的旧引用静默丢弃（旧存档兼容）
                    continue;
                };
                if filter_manual_buffs {
                    // 武器 / 魔之楔自动提供的同名条目、在队角色已被溯源接管的旧 `*溯` 条目：不再手动注入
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
            // 收益移除口径：潜质 BUFF 的移除收益恒为 0，直接排除。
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

        // 装备来源 BUFF（手动 BUFF → 潜质 → 魔灵 → 装备来源 → 溯源 / 升华的顺序）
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

        // 升华合成 BUFF 追加在最后（手动 BUFF → 潜质 → 魔灵 → 升华的顺序）
        if let Some(effects) = self.transcend_effects() {
            crate::prof!("build_buffs::transcend");
            crate::transcend::append_buffs(
                &mut buffs,
                &effects.buffs,
                &self.excluded_buffs,
                &self.tables.templates,
            );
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

    /// 命中率：取某属性的总加成（加法）。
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
        // （角色侧已含 BUFF，武器面板只取本槽 MOD，避免 BUFF 重复计入）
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
    /// 攻击细分乘区按来源做精确度短路时，由 `attack_type_buff_bonus` 单独聚合 BUFF，
    /// 避免同一 BUFF 被多个候选键重复计入。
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

    /// 同 `total_bonus_mul`，但**不含 BUFF 共享池**。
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
    /// 不逐层累加；不同来源之间互不影响。
    /// @param keys 候选键（从最精确到最宽泛）
    /// @param multiplicative 是否按独立乘区 `Π(1+v)` 聚合
    pub fn attack_type_buff_bonus(&self, keys: &[String], multiplicative: bool) -> f64 {
        crate::prof!("context::attack_type_buff_bonus");
        let mut total = if multiplicative { 1.0 } else { 0.0 };
        for (index, buff) in self.buffs.iter().enumerate() {
            if !self.is_buff_active(index) {
                continue;
            }
            // code-only 动态 BUFF 不进共享池。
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
    /// 每层按候选键精确度短路，只取最精确的一档，避免同一效果被多层重复计入。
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

    /// MOD 词条合计。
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

    /// 该作用域的 MOD 列表。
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
    pub(crate) fn iter_mods_mut(&mut self) -> impl DoubleEndedIterator<Item = &mut LeveledMod> {
        self.char_mods
            .iter_mut()
            .chain(self.melee_mods.iter_mut())
            .chain(self.ranged_mods.iter_mut())
            .chain(self.skill_mods.iter_mut())
            .chain(self.aura_mod.iter_mut())
    }

    /// MOD 乘法聚合 `Π(1+v)`。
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
    pub(crate) fn in_plain_slot(buff: &LeveledBuff) -> bool {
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

    /// 全部 BUFF 的乘法聚合 `Π(1+v)`。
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

    /// 减伤（独立递减）。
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

    /// 乘法加成净增量。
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
    /// 每个 `memo.bump*` 同步点必须同步调用：派生缓存的键是 `memo.version`，
    /// 状态变更（条件 MOD 改写、BUFF attr 刷新、BUFF 入列/等级变更）不清空就会静默读旧值。
    /// 调用方自查清单：`apply_conditions` / `apply_buff_attr`（条件改写分支）、
    /// `push_buff_to_slots`（BUFF 入列）、`refresh_skill_fields`（重算前）。
    pub(crate) fn invalidate_derived(&mut self) {
        self.conditional_props_cache = None;
    }

    /// 取当前构筑全部条件BUFF的字段级属性增量列表。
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
                .find(|item| item.skill == skill && item.tag == *tag)
            {
                Some(entry) => entry,
                None => {
                    list.push(BuffFieldConditional {
                        pattern: buff.skill_pattern.clone(),
                        skill,
                        tag: (*tag).clone(),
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

    /// 汇总命中字段的条件BUFF属性增量。
    /// 条件BUFF只在求值字段命中条件（字段名匹配 `技能`，支持 `|` 交替多技能）。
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

    /// 推进装配期状态：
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
        let functions = std::sync::Arc::new(self.valid_custom_functions());
        let function_asts: HashMap<String, std::sync::Arc<crate::ast_parser::AstNode>> = functions
            .iter()
            .filter_map(|(name, (_, body))| {
                crate::ast_eval::parse_cached(body)
                    .ok()
                    .map(|ast| (name.clone(), ast))
            })
            .collect();
        let statics = EvalStatics {
            variables: self.settings.custom_variables.clone(),
            skill_lists_addr: addr,
            variable_asts: std::sync::Arc::new(crate::ast_eval::compiled_variables(self)),
            skill_keys: std::sync::Arc::new(crate::ast_eval::build_skill_keys(self)),
            functions,
            function_asts: std::sync::Arc::new(function_asts),
        };
        self.eval_statics = Some(statics.clone());
        statics
    }

    fn lists(&self) -> &SkillLists {
        self.skill_lists.get_or_init(|| {
            crate::prof!("context::skill_lists");
            // 升华词条替换与 MOD 同源时 MOD 优先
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

    /// 武器面板键 → 武器。
    pub fn weapons_by_base(&self) -> &HashMap<String, WeaponRef> {
        &self.lists().by_base
    }

    /// 解析命名空间为技能引用。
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

    /// 解析命名空间为技能上下文。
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

    /// 捕获探针复用基准：录制基准求值的全部实际消费输入（手表 + 字段输入快照），
    /// 并按静态伤害键集补录直读值。调用方（扫描循环）在每次换批探查前调用一次。
    pub fn capture_probe_reuse(&mut self) {
        // A/B 对照开关：禁用复用时捕获归零（探针走完整求值，与原路径逐位一致）
        if std::env::var_os("DOBCC_NO_REUSE").is_some() {
            self.probe_reuse = None;
            return;
        }
        let target = if self.settings.target_function.is_empty() {
            "伤害".to_string()
        } else {
            self.settings.target_function.clone()
        };
        // 基准求值（录制器开启）：表达式/字段/变量的实际读取全量落表
        let (value, recorder) = {
            let mut evaluator = crate::ast_eval::Evaluator::new(self);
            evaluator.recorder = Some(crate::ast_eval::Recorder::default());
            let value = evaluator.evaluate(&target).unwrap_or(0.0);
            let recorder = evaluator.recorder.take().unwrap_or_default();
            (value, recorder)
        };
        // 手表拆分：attr 读 vs panel 读（panel 键求值期已解析成武器键）
        let mut attr_watches: Vec<(&'static str, u64)> = Vec::new();
        let mut panel_watches: Vec<(String, &'static str, u64)> = Vec::new();
        for (watch, bits) in &recorder.watches {
            match watch {
                crate::ast_eval::Watch::Attr(key) => attr_watches.push((*key, *bits)),
                crate::ast_eval::Watch::Panel(panel, key) => {
                    panel_watches.push((panel.to_string(), *key, *bits))
                }
            }
        }
        // 静态键集直读值：基准态装配一次求值输入（面板/属性），逐键落位。
        // 面板键按全部武器面板取（伤害链可读任一面板）；未命中键两态一致缺失，不录。
        let weapon = self.calculate_weapon_attributes(None);
        let panels_map = self.all_weapon_panels_with_selected(weapon.panel.clone());
        let mut static_attrs: Vec<(&'static str, u64)> = Vec::new();
        for key in DAMAGE_ATTR_KEYS {
            if let Some(value) = weapon.char.get(key) {
                static_attrs.push((key, value.to_bits()));
            }
        }
        // 数据驱动读取（格式串 attr_prop 派生键）：绕开手表与静态键集，
        // 按装配技能字段枚举并入逐位校验。
        for key in crate::closure::format_driven_reads(self).0 {
            let interned = crate::attrmap::intern(&key);
            if let Some(value) = weapon.char.get(interned) {
                static_attrs.push((interned, value.to_bits()));
            }
        }
        let mut static_panels: Vec<(String, &'static str, u64)> = Vec::new();
        for (name, panel) in &panels_map {
            for key in DAMAGE_PANEL_KEYS {
                if let Some(value) = panel.get(key) {
                    static_panels.push((name.clone(), *key, value.to_bits()));
                }
            }
        }
        // 直读键（total_bonus / scoped_mods_bonus / mod 追伤）：写入此类键的探针
        // 影响伤害链但不进手表——并入 attr_watches 的「属性表读值」口径无效
        // （total_bonus 读 recipe 输出而非 attrs），保守按「写入即非复用」：
        // 这些键加入 attr_watches 无从校验，改用写入键直接否决——在调用侧无写入键信息，
        // 故把直读键折进 attr 手表等价物：recipe 输出读值本身就是确定函数，
        // 以 `total_bonus` 现读值逐位比对即可（两态同读同一函数）。
        for key in DAMAGE_DIRECT_KEYS {
            let value = self.total_bonus(key, "角色", true);
            attr_watches.push((crate::attrmap::intern(key), value.to_bits()));
        }
        // 槽域直读（DOT 的 scoped_mods_bonus 口径）：逐武器槽位逐键现读值，
        // 写入侧探针落在哪个槽位都能被相应槽域的比对拦住。
        for scope in ["近战", "远程"] {
            for key in DAMAGE_DIRECT_KEYS {
                let value = self.scoped_mods_bonus(key, scope);
                attr_watches.push((
                    crate::attrmap::intern(&format!("{scope}::{key}")),
                    value.to_bits(),
                ));
            }
        }
        // 字段输入快照：缩放键/条件增量/技能等级逐位（与 capture_field_inputs 同口径）
        let cond_bits: Vec<u64> = {
            let mut bits = Vec::new();
            for conditional in self.conditional_buff_props_list() {
                for (key, value) in &conditional.props {
                    bits.push(crate::attrmap::intern(key).as_ptr() as usize as u64);
                    bits.push(value.to_bits());
                }
            }
            bits
        };
        let skill_levels = self.char_skill_levels.map(|level| level.to_bits());
        // 攻击细分乘区输出：基准求值期 attack_type_bonuses 的逐实例结果。
        // 实例集 = 消费面全集（解释器按需计算，未消费不实例化）。
        let atktype_entries: Vec<(String, u64, u64)> = {
            let mut entries: Vec<(String, u64, u64)> = self
                .eval_store
                .attack_type_entries()
                .map(|(key, (bonus, independent))| {
                    (key.to_string(), bonus.to_bits(), independent.to_bits())
                })
                .collect();
            entries.sort();
            entries
        };
        self.probe_reuse = Some(ProbeReuse {
            target,
            value,
            attr_watches,
            panel_watches,
            static_attrs,
            static_panels,
            cond_bits,
            skill_levels,
            atktype_entries,
        });
        self.probe_closure = Some(crate::closure::compute_probe_closure(self));
    }

    /// 探针复用判定：消费输入逐位一致时返回基准值。
    /// 逐键重读探针态的同一批输入并逐位比对；任一差异走完整求值。
    pub(crate) fn try_reuse_probe_value(&mut self, target: &str) -> Option<f64> {
        crate::prof::incr("probe::reuse_attempt");
        // take/put-back：借用冲突绕行（比对期间需要 &mut self 装配输入）。
        let reuse = self.probe_reuse.take()?;
        let result = (|| {
            if reuse.target != target {
                return None;
            }
            // 探针态求值输入（与捕获同装配口径）
            let weapon = self.calculate_weapon_attributes(None);
            let panels_map = self.all_weapon_panels_with_selected(weapon.panel.clone());
            // attr 手表：直读键与普通 attr 混合存放——直读键按 total_bonus 现读，
            // 普通键按 attrs 现读（DAMAGE_DIRECT_KEYS 静态表区分）。
            for (key, bits) in &reuse.attr_watches {
                let current = if let Some(scoped) = key.strip_prefix("近战::") {
                    self.scoped_mods_bonus(scoped, "近战").to_bits()
                } else if let Some(scoped) = key.strip_prefix("远程::") {
                    self.scoped_mods_bonus(scoped, "远程").to_bits()
                } else if DAMAGE_DIRECT_KEYS.contains(key) {
                    self.total_bonus(key, "角色", true).to_bits()
                } else {
                    weapon
                        .char
                        .get(key)
                        .map(|v| v.to_bits())
                        .unwrap_or(u64::MAX)
                };
                if current != *bits {
                    crate::prof::incr("probe::reuse_attr_diff");
                    crate::prof::event(|| format!("adiff key={key}"));
                    return None;
                }
            }
            for (name, key, bits) in &reuse.panel_watches {
                let current = panels_map
                    .get(name.as_str())
                    .and_then(|panel| panel.get(*key).copied())
                    .map(|v| v.to_bits())
                    .unwrap_or(u64::MAX);
                if current != *bits {
                    crate::prof::incr("probe::reuse_panel_diff");
                    return None;
                }
            }
            for (key, bits) in &reuse.static_attrs {
                let current = weapon
                    .char
                    .get(*key)
                    .map(|v| v.to_bits())
                    .unwrap_or(u64::MAX);
                if current != *bits {
                    crate::prof::incr("probe::reuse_static_attr_diff");
                    crate::prof::event(|| format!("sadiff key={key}"));
                    return None;
                }
            }
            for (name, key, bits) in &reuse.static_panels {
                let current = panels_map
                    .get(name.as_str())
                    .and_then(|panel| panel.get(*key).copied())
                    .map(|v| v.to_bits())
                    .unwrap_or(u64::MAX);
                if current != *bits {
                    crate::prof::incr("probe::reuse_static_panel_diff");
                    return None;
                }
            }
            let cond_bits: Vec<u64> = {
                let mut bits = Vec::new();
                for conditional in self.conditional_buff_props_list() {
                    for (key, value) in &conditional.props {
                        bits.push(crate::attrmap::intern(key).as_ptr() as usize as u64);
                        bits.push(value.to_bits());
                    }
                }
                bits
            };
            if cond_bits != reuse.cond_bits {
                return None;
            }
            // 攻击细分乘区：逐实例重算输出逐位比对（覆盖逃逸手表的聚合读）。
            if !reuse.atktype_entries.is_empty() {
                let mut evaluator = crate::ast_eval::Evaluator::with_full_panels(
                    self,
                    weapon.char.clone(),
                    panels_map.clone(),
                );
                for (cache_key, bonus_bits, independent_bits) in &reuse.atktype_entries {
                    let Some((base, name)) = cache_key.split_once("::") else {
                        continue;
                    };
                    let (bonus, independent) = evaluator.attack_type_bonuses_pub(base, Some(name));
                    if bonus.to_bits() != *bonus_bits || independent.to_bits() != *independent_bits
                    {
                        crate::prof::incr("probe::reuse_atktype_diff");
                        return None;
                    }
                }
            }
            if self.char_skill_levels.map(|level| level.to_bits()) != reuse.skill_levels {
                return None;
            }
            crate::prof::incr("probe::reuse_hit");
            Some(reuse.value)
        })();
        self.probe_reuse = Some(reuse);
        result
    }

    /// 目标求值编译路径：编译成功且供值完整时返回程序求值结果。
    ///
    /// 编译环境内容指纹：target_compile/expr_compile 编译期读取的全部环境输入的
    /// 结构散列（FNV-1a 逐域混合，序敏感域先排序保证确定性）：
    /// - 角色/敌人标量（element/name/level/defense/faction/id）
    /// - settings 编译面（base_name/抗性/hp/imbalance/dot/自定义变量全表）
    /// - 技能列表全量内容（名/safe_name/level/字段 base 全字段/initial_value bits——
    ///   `.初始值` 编译期烙常量、字段元数据驱动静态消解，全部必须进指纹）
    /// - 武器归属（id/inherit/damage_type/kind）与 weapons_by_base 绑定表
    /// - 协战命名空间面（team char id 集 + restricted_namespaces）
    /// 漏一项 ⇒ 跨上下文错误命中（静默错误编译，oracle 不一定覆盖）——新增编译期
    /// 环境读取必须同步进此函数。
    pub(crate) fn compile_env_digest(&mut self) -> u64 {
        let ptr = std::sync::Arc::as_ptr(&self.skill_lists()) as *const () as usize;
        let version = self.memo.version;
        if let Some((saved_ptr, saved_version, digest)) = self.compile_digest_cache
            && saved_ptr == ptr
            && saved_version == version
        {
            return digest;
        }
        let digest = self.compile_env_digest_uncached();
        self.compile_digest_cache = Some((ptr, version, digest));
        digest
    }

    fn compile_env_digest_uncached(&self) -> u64 {
        fn mix(hash: &mut u64, bytes: &[u8]) {
            *hash = crate::evaluate::fnv1a(*hash, bytes);
        }
        // 编码单射性约定：字符串以 0xff 收尾（0xff 永不出现在 UTF-8 字节序列中），
        // 定宽标量直接写入；可选字段先写存在标记字节，变长序列先写 u64 计数。
        // 满足此约定时字节流可按序无歧义反解，指纹差异当且仅当输入差异。
        let mix_str = |hash: &mut u64, s: &str| {
            mix(hash, s.as_bytes());
            mix(hash, &[0xff]);
        };
        let mix_f64 = |hash: &mut u64, v: f64| mix(hash, &v.to_bits().to_le_bytes());
        let mix_i64 = |hash: &mut u64, v: i64| mix(hash, &v.to_le_bytes());
        let mix_count = |hash: &mut u64, n: usize| mix(hash, &(n as u64).to_le_bytes());
        let mix_opt_str = |hash: &mut u64, value: &Option<String>| match value {
            Some(s) => {
                mix(hash, &[1]);
                mix_str(hash, s);
            }
            None => mix(hash, &[0]),
        };
        let mut h: u64 = 0xcbf2_9ce4_8422_2325;
        // 角色/敌人标量
        mix_str(&mut h, &self.char.element);
        mix_str(&mut h, &self.char.name);
        mix_f64(&mut h, self.char.level);
        mix_i64(&mut h, self.char.id);
        mix_f64(&mut h, self.enemy.level);
        mix_f64(&mut h, self.enemy.defense);
        mix_i64(&mut h, self.enemy.faction);
        mix_i64(&mut h, self.enemy.id);
        // settings 编译面
        mix_str(&mut h, &self.settings.base_name);
        mix_f64(&mut h, self.settings.enemy_resistance);
        mix_f64(&mut h, self.settings.hp_percent);
        mix(&mut h, &[self.settings.imbalance as u8]);
        mix_f64(&mut h, self.settings.dot_settings.skill);
        mix_f64(&mut h, self.settings.dot_settings.melee);
        mix_f64(&mut h, self.settings.dot_settings.ranged);
        mix_f64(&mut h, self.settings.dot_settings.skillweapon);
        mix(
            &mut h,
            &[self.settings.dot_settings.force_own_additional_damage as u8],
        );
        // 自定义变量全表（排序后序确定）
        let mut variables: Vec<(&String, &String)> = self.custom_variables.iter().collect();
        variables.sort();
        mix_count(&mut h, variables.len());
        for (name, expression) in variables {
            mix_str(&mut h, name);
            mix_str(&mut h, expression);
        }
        // 技能列表全量内容（含 `.初始值` 编译期烙入的 initial_value bits 与
        // `field.value` 缩放基值——后者由 id+level 传递决定，不单独混入）
        let lists = self.skill_lists();
        let skill_groups = [
            lists.melee.as_slice(),
            lists.ranged.as_slice(),
            lists.skill.as_slice(),
            self.char.skills.as_slice(),
        ];
        for group in skill_groups {
            mix_count(&mut h, group.len());
            for skill in group {
                mix_i64(&mut h, skill.id);
                mix_str(&mut h, &skill.name);
                mix_str(&mut h, &skill.safe_name);
                mix_f64(&mut h, skill.level);
                mix_count(&mut h, skill.fields.len());
                for field in &skill.fields {
                    mix_str(&mut h, &field.name);
                    mix_str(&mut h, &field.safe_name);
                    mix_str(&mut h, &field.influence);
                    mix_opt_str(&mut h, &field.format);
                    mix_opt_str(&mut h, &field.attack_base);
                    mix_opt_str(&mut h, &field.attr_prop);
                    mix_count(&mut h, field.tags.len());
                    for tag in &field.tags {
                        mix_str(&mut h, tag);
                    }
                    mix_opt_str(&mut h, &field.damage_type);
                    mix(&mut h, &field.index.to_le_bytes());
                    mix_f64(&mut h, field.initial_value);
                }
            }
        }
        // 武器归属与面板绑定表：`base_attack` 随等级变化且被
        // `lower_weapon_temp_attack` 烙为编译期常量，必须混入。
        for weapon in [&self.melee_weapon, &self.ranged_weapon] {
            mix_i64(&mut h, weapon.id);
            mix_str(&mut h, &weapon.damage_type);
            mix_f64(&mut h, weapon.base_attack);
        }
        mix(&mut h, &[self.skill_weapon.is_some() as u8]);
        if let Some(weapon) = self.skill_weapon.as_ref() {
            mix_i64(&mut h, weapon.id);
            mix_str(&mut h, &weapon.damage_type);
            mix_f64(&mut h, weapon.base_attack);
            mix_opt_str(&mut h, &weapon.inherit);
        }
        let mut bindings: Vec<(&String, &crate::context::WeaponRef)> =
            self.weapons_by_base().iter().collect();
        bindings.sort_by(|a, b| a.0.cmp(b.0));
        mix_count(&mut h, bindings.len());
        for (name, weapon) in bindings {
            mix_str(&mut h, name);
            mix(&mut h, &[*weapon as u8]);
        }
        // 协战命名空间面
        mix(&mut h, &[self.restricted_namespaces as u8]);
        mix_i64(&mut h, self.settings.team1.unwrap_or(0));
        mix_i64(&mut h, self.settings.team2.unwrap_or(0));
        h
    }

    /// 表达式编译世代守卫：`(skill_keys Arc, 面板绑定指纹)` 失配即整批失效——
    /// 技能替换重建 Arc、探针 buff 表达式集改变面板绑定时，旧编译产物的
    /// 面板读取键集与当前编译输入不再同构，复用即静默错读。
    /// Arc 指针相等先行短路（同分配必同内容），深比较兜底不同分配的等价重建。
    pub(crate) fn refresh_expr_generation(
        &mut self,
        skill_keys: &std::sync::Arc<HashMap<String, String>>,
        panel_sig: u64,
    ) {
        // 技能列表身份进世代：编译产物烙入字段数值（initial_value/缩放基值），
        // `E技能等级`/MOD 技能替换重建 skill_lists 后同名同绑定的字段值已变——
        // 内容等价的 skill_keys 不能掩盖列表替换（ptr_eq 失配即世代翻篇）。
        // 世代项持有 Arc 强引用：裸指针比对在旧列表释放后地址复用可假同，
        // 缓存自身保住旧分配则替换列表的 ptr_eq 必假（MOD 替换不改等级，
        // 等级 bits 锚点管不到这条通道）。
        let lists = self.skill_lists();
        let level_bits = self.char_skill_levels.map(f64::to_bits);
        let current = self.expr_programs.0.as_ref().is_some_and(|(keys, sig, held, levels)| {
            *sig == panel_sig
                && std::sync::Arc::ptr_eq(held, &lists)
                && *levels == level_bits
                && (std::sync::Arc::ptr_eq(keys, skill_keys) || **keys == **skill_keys)
        });
        if !current {
            self.expr_programs.0 = Some((skill_keys.clone(), panel_sig, lists, level_bits));
            self.expr_programs.1.clear();
            self.compiled_input_cache.clear();
        }
    }

    /// attr 表达式的共享编译缓存查询：命中免编译（含回退判定缓存）；
    /// 未命中现编译并登记。调用方仍负责本地世代缓存（`expr_programs`）的一线查表——
    /// 本助手只在其未命中时兜底，覆盖跨上下文（autogear 逐候选重建）的重编译浪费。
    pub(crate) fn compile_expression_shared(
        &mut self,
        expression: &str,
        skill_keys: &HashMap<String, String>,
        panel_keys: &HashMap<String, String>,
        panel_sig: u64,
    ) -> Option<std::sync::Arc<crate::expr_compile::Program>> {
        if std::env::var_os("DOBCC_NO_SHARED_COMPILE").is_some() {
            return match crate::expr_compile::compile_expression(
                self, expression, skill_keys, panel_keys,
            ) {
                crate::expr_compile::CompileOutcome::Compiled(program) => {
                    Some(std::sync::Arc::new(program))
                }
                crate::expr_compile::CompileOutcome::Fallback => None,
            };
        }
        let key = CompileKey::expression(self.compile_env_digest(), panel_sig, expression);
        let hit = self
            .tables
            .compile_cache
            .lock()
            .expect("编译缓存锁")
            .get(&key)
            .cloned();
        if let Some(CompileCacheEntry::Expr(program)) = hit {
            crate::prof::incr("xcompile::shared_hit");
            return program;
        }
        crate::prof::incr("xcompile::shared_miss");
        let compiled =
            match crate::expr_compile::compile_expression(self, expression, skill_keys, panel_keys)
            {
                crate::expr_compile::CompileOutcome::Compiled(program) => {
                    Some(std::sync::Arc::new(program))
                }
                crate::expr_compile::CompileOutcome::Fallback => None,
            };
        let mut cache = self.tables.compile_cache.lock().expect("编译缓存锁");
        if cache.len() >= 512 {
            cache.clear();
        }
        cache.insert(key, CompileCacheEntry::Expr(compiled.clone()));
        compiled
    }

    /// 输入供值口径（与解释器 `Evaluator::new` 同装配）：attrs 取
    /// `calculate_weapon_attributes(None).char`，面板取 `all_weapon_panels_with_selected`；
    /// `Merged`/`baseval`/`dot`/`tempskip` 等原生输入经同会话解释器复用其缓存逐字求值。
    /// oracle 模式（`DOBCC_ORACLE_TARGET`）对照解释器逐位比对，生产始终用编译值。
    /// 目标编译产物（世代缓存）：编译失败/禁用返回 None。
    /// 供 `try_compiled_target` / 攻击细分消费枚举（closure 与复用校验）共用。
    pub(crate) fn compiled_target_program(
        &mut self,
        target: &str,
    ) -> Option<std::sync::Arc<crate::target_compile::TargetProgram>> {
        if std::env::var_os("DOBCC_NO_TARGET_COMPILE").is_some() {
            return None;
        }
        // 世代键：skill_lists 地址 + custom_variables 快照（eval_statics 同口径）
        let generation = {
            let lists = self.skill_lists();
            std::sync::Arc::as_ptr(&lists) as *const () as usize
        };
        let variables_key: Vec<(String, String)> = self
            .settings
            .custom_variables
            .iter()
            .map(|(name, expression)| (name.clone(), expression.clone()))
            .collect();
        let stale = match self.target_program.as_ref() {
            Some((saved_gen, vars, saved_target, _)) => {
                *saved_gen != generation || *vars != variables_key || saved_target != target
            }
            None => true,
        };
        if stale {
            self.target_program = None;
        }
        if self.target_program.is_none() {
            // 共享编译缓存先行：环境指纹命中即免编译，且不再为 panel 键集付一次
            // 全量武器面板求值（命中路径的产物由指纹完全决定——面板键集本身
            // 就是指纹内输入的确定函数）。
            let shared_hit = if std::env::var_os("DOBCC_NO_SHARED_COMPILE").is_none() {
                let key = CompileKey::target(self.compile_env_digest(), target);
                let hit = self
                    .tables
                    .compile_cache
                    .lock()
                    .expect("编译缓存锁")
                    .get(&key)
                    .cloned();
                let hit_result: Option<(
                    bool,
                    Option<std::sync::Arc<crate::target_compile::TargetProgram>>,
                )> = match hit {
                    Some(CompileCacheEntry::Target(program)) => {
                        crate::prof::incr("tcompile::shared_hit");
                        Some((true, Some(program)))
                    }
                    Some(CompileCacheEntry::TargetFallback) => {
                        crate::prof::incr("tcompile::shared_hit");
                        Some((true, None))
                    }
                    _ => Some((false, None)),
                };
                hit_result
            } else {
                None
            };
            let compiled = match shared_hit {
                Some((true, program)) => program,
                _ => {
                    crate::prof::incr("tcompile::shared_miss");
                    let outcome = {
                        crate::prof!("target::compile");
                        let statics = self.eval_statics();
                        let weapon = self.calculate_weapon_attributes(None);
                        let panels_map = self.all_weapon_panels_with_selected(weapon.panel.clone());
                        let panel_key_set: Vec<String> = panels_map.keys().cloned().collect();
                        let panel_keys =
                            crate::expr_compile::static_panel_keys(self, &panel_key_set);
                        crate::target_compile::compile_target(
                            self,
                            target,
                            &statics.skill_keys,
                            &panel_keys,
                            &statics.variable_asts,
                        )
                    };
                    let program = match outcome {
                        crate::target_compile::TargetOutcome::Compiled(program) => {
                            Some(std::sync::Arc::new(program))
                        }
                        crate::target_compile::TargetOutcome::Fallback => None,
                    };
                    if std::env::var_os("DOBCC_NO_SHARED_COMPILE").is_none() {
                        let key = CompileKey::target(self.compile_env_digest(), target);
                        let mut cache = self.tables.compile_cache.lock().expect("编译缓存锁");
                        if cache.len() >= 512 {
                            cache.clear();
                        }
                        cache.insert(
                            key,
                            match program.clone() {
                                Some(program) => CompileCacheEntry::Target(program),
                                None => CompileCacheEntry::TargetFallback,
                            },
                        );
                    }
                    program
                }
            };
            self.target_program = Some((generation, variables_key, target.to_string(), compiled));
        }
        let (_, _, _, cached) = self.target_program.as_ref().expect("just set");
        cached.clone()
    }

    pub(crate) fn try_compiled_target(&mut self, target: &str) -> Option<f64> {
        crate::prof!("target::compiled_try");
        let compiled = self.compiled_target_program(target)?;
        crate::prof::incr("target::compiled");
        // ---- 输入供值 ----
        let inputs = self.gather_target_inputs(&compiled);
        let inputs = inputs?;
        let mut buf: Vec<f64> = Vec::with_capacity(256);
        let mut out: Vec<f64> = Vec::new();
        let value = {
            crate::prof!("target::eval");
            compiled.program.eval_multi(&inputs, &mut buf, &mut out)
        };
        // ---- oracle 对照 ----
        if std::env::var_os("DOBCC_ORACLE_TARGET").is_some() {
            let interpreted = {
                let mut evaluator = crate::ast_eval::Evaluator::new(self);
                evaluator.evaluate(target).unwrap_or(f64::NAN)
            };
            if interpreted.to_bits() == value.to_bits() {
                crate::prof::incr("target_oracle::match");
            } else {
                crate::prof::incr("target_oracle::mismatch");
                crate::prof::event(|| {
                    format!("target_oracle_mismatch compiled={value} interp={interpreted}")
                });
            }
        }
        Some(value)
    }

    /// 编译目标程序的输入供值：全部输入可求值时返回 Some，任一环节失败回退解释器。
    ///
    /// 输入在编译期已按 `InputDesc` 去重（`input()` 归并），每种输入恰好出现一次——
    /// 不需要去重缓存。两阶段借用分离：self 直读类在解释器构建前直填；
    /// `Merged`/`baseval`/`AtkType` 三类经求值会话在第二阶段回填，实例级结果按
    /// 实例下标 Vec 复用（同实例多输入共享一次合并/基值计算）。
    fn gather_target_inputs(
        &mut self,
        compiled: &crate::target_compile::TargetProgram,
    ) -> Option<Vec<f64>> {
        crate::prof!("target::gather");
        let descs = compiled.program.input_descs();
        let (char_attrs, panels_map) = {
            crate::prof!("target::gather_weaponcalc");
            let weapon = self.calculate_weapon_attributes(None);
            let char_attrs = weapon.char.clone();
            let panels_map = self.all_weapon_panels_with_selected(weapon.panel.clone());
            (char_attrs, panels_map)
        };
        // 阶段一：self 直读类直填；求值会话类留 NaN 占位（第二阶段回填）
        let mut values: Vec<f64> = Vec::with_capacity(descs.len());
        {
            crate::prof!("target::gather_p1loop");
        }
        for desc in descs {
            use crate::expr_compile::InputDesc as Desc;
            let value = match desc {
                Desc::Attr(name, default) => char_attrs
                    .get(*name)
                    .copied()
                    .unwrap_or(f64::from_bits(*default)),
                Desc::Panel(panel_key, name) => panels_map
                    .get(panel_key.as_str())
                    .and_then(|panel| panel.get(*name).copied())
                    .unwrap_or(0.0),
                Desc::TotalBonus(key) => self.total_bonus(key, "角色", true),
                Desc::ScopedMods(key, scope) => self.scoped_mods_bonus(key, scope),
                Desc::Merged(..) | Desc::AtkType(..) => f64::NAN,
                Desc::Native(key, _)
                    if key.starts_with("fv") || key.starts_with("fieldv::") =>
                {
                    f64::NAN
                }
                Desc::Native(key, default) => {
                    if key.starts_with("baseval::") {
                        f64::NAN
                    } else if *key == "dotmodadd" {
                        // 光/暗角色 MOD 侧追伤七分量合计（`dot_frequencies` mod_additional 逐字）
                        self.iter_mods()
                            .map(|item| {
                                let mut value = 0.0;
                                for chase in crate::additional_damage::KEYS {
                                    value += item.add_attr_value(chase).unwrap_or(0.0);
                                }
                                value
                            })
                            .sum()
                    } else if let Some(rest) = key.strip_prefix("tempskip::") {
                        let (instance, attribute) = rest.split_once("::")?;
                        let instance: u32 = instance.parse().ok()?;
                        let spec = compiled.instances.get(instance as usize)?;
                        let base = crate::ast_eval::weapon_damage_field_base(&spec.field_name)?;
                        let on_panel = panels_map
                            .get(base)
                            .is_some_and(|panel| panel.get(attribute).is_some());
                        if on_panel { 1.0 } else { 0.0 }
                    } else if key.strip_prefix("arrowrain::").is_some() {
                        if self.ranged_mods.iter().any(|mod_| mod_.id == 43604) {
                            -0.6
                        } else {
                            0.0
                        }
                    } else {
                        f64::from_bits(*default)
                    }
                }
            };
            values.push(value);
        }
        // 阶段二：求值会话服务三类输入
        let needs_evaluator = descs.iter().any(|desc| {
            use crate::expr_compile::InputDesc as Desc;
            matches!(desc, Desc::Merged(..) | Desc::AtkType(..))
                || matches!(desc, Desc::Native(key, _)
                    if key.starts_with("baseval::")
                        || key.starts_with("fv")
                        || key.starts_with("fieldv::"))
        });
        if needs_evaluator {
            crate::prof!("target::gather_evalnew");
        }
        let mut evaluator = needs_evaluator.then(|| {
            crate::ast_eval::Evaluator::with_full_panels(
                self,
                char_attrs.clone(),
                panels_map.clone(),
            )
        });
        let instance_count = compiled.instances.len();
        let mut summon_cache: Vec<Option<AttrMap>> = vec![None; instance_count];
        let mut baseval_cache: Vec<Option<f64>> = vec![None; instance_count];
        let mut scaled_cache: Vec<Option<(f64, f64)>> = vec![None; instance_count];
        for (position, desc) in descs.iter().enumerate() {
            use crate::expr_compile::InputDesc as Desc;
            match desc {
                Desc::Merged(instance, name) => {
                    let slot = *instance as usize;
                    let merged = match &summon_cache[slot] {
                        Some(merged) => merged,
                        None => {
                            crate::prof!("target::gather_summon");
                            let evaluator = evaluator.as_mut()?;
                            let spec = compiled.instances.get(slot)?;
                            let merged = summon_attrs_for_spec(evaluator, spec)?;
                            summon_cache[slot] = Some(merged);
                            summon_cache[slot].as_ref().expect("just inserted")
                        }
                    };
                    values[position] = merged.get(*name).copied().unwrap_or(0.0);
                }
                Desc::AtkType(instance, independent) => {
                    let evaluator = evaluator.as_mut()?;
                    let spec = compiled.instances.get(*instance as usize)?;
                    let key = crate::ast_eval::weapon_damage_field_base(&spec.field_name)
                        .map(str::to_string)
                        .or_else(|| spec.namespace.clone())
                        .unwrap_or_else(|| spec.key.clone());
                    let (bonus, independent_bonus) =
                        evaluator.attack_type_bonuses_pub(&key, Some(&spec.field_name));
                    values[position] = if *independent {
                        independent_bonus
                    } else {
                        bonus
                    };
                }
                Desc::Native(key, _) if key.starts_with("fieldv::") => {
                    let instance: u32 = key["fieldv::".len()..].parse().ok()?;
                    let slot = instance as usize;
                    let pair = match scaled_cache[slot] {
                        Some(pair) => pair,
                        None => {
                            let evaluator = evaluator.as_mut()?;
                            let spec = compiled.instances.get(slot)?;
                            let pair = evaluator
                                .scaled_field_values_pub(
                                    &spec.field_name,
                                    spec.namespace.as_deref(),
                                )
                                .unwrap_or((0.0, 0.0));
                            scaled_cache[slot] = Some(pair);
                            pair
                        }
                    };
                    values[position] = pair.0;
                }
                Desc::Native(key, _) if key.starts_with("fv") => {
                    let (kind, rest) = key.split_at(3);
                    let instance: u32 = rest[2..].parse().ok()?;
                    let slot = instance as usize;
                    let pair = match scaled_cache[slot] {
                        Some(pair) => pair,
                        None => {
                            let evaluator = evaluator.as_mut()?;
                            let spec = compiled.instances.get(slot)?;
                            let pair = evaluator
                                .scaled_field_values_pub(
                                    &spec.field_name,
                                    spec.namespace.as_deref(),
                                )
                                .unwrap_or((0.0, 0.0));
                            scaled_cache[slot] = Some(pair);
                            pair
                        }
                    };
                    values[position] = if kind == "fv1" { pair.0 } else { pair.1 };
                }
                Desc::Native(key, _) if key.starts_with("baseval::") => {
                    let instance: u32 = key["baseval::".len()..].parse().ok()?;
                    let slot = instance as usize;
                    let value = match baseval_cache[slot] {
                        Some(value) => value,
                        None => {
                            crate::prof!("target::gather_baseval");
                            let evaluator = evaluator.as_mut()?;
                            let spec = compiled.instances.get(slot)?;
                            let value = base_value_for_spec(evaluator, spec);
                            baseval_cache[slot] = Some(value);
                            value
                        }
                    };
                    values[position] = value;
                }
                _ => {}
            }
        }
        // 解释器显式归还持久缓存（drop 语义同求值路径）
        drop(evaluator);
        Some(values)
    }

    /// 诊断：dump 当前编译程序逐实例的 baseval/merged 供值对比（oracle 排障用）。
    #[cfg(feature = "prof")]
    pub fn debug_target_inputs(&mut self) -> String {
        let Some((_, _, _, cached)) = self.target_program.clone() else {
            return "no target program".to_string();
        };
        let Some(compiled) = cached else {
            return "fallback".to_string();
        };
        let mut out = format!(
            "instances={}
",
            compiled.instances.len()
        );
        {
            use crate::expr_compile::InputDesc as Desc;
            let (
                mut attr,
                mut panel,
                mut merged,
                mut atk,
                mut baseval_native,
                mut other_native,
                mut misc,
            ) = (0u32, 0u32, 0u32, 0u32, 0u32, 0u32, 0u32);
            for desc in compiled.program.input_descs() {
                match desc {
                    Desc::Attr(..) => attr += 1,
                    Desc::Panel(..) => panel += 1,
                    Desc::Merged(..) => merged += 1,
                    Desc::AtkType(..) => atk += 1,
                    Desc::Native(key, _) if key.starts_with("baseval::") => baseval_native += 1,
                    Desc::Native(..) => other_native += 1,
                    _ => misc += 1,
                }
            }
            out.push_str(&format!(
                "inputs: attr={attr} panel={panel} merged={merged} atktype={atk} baseval_native={baseval_native} other_native={other_native} misc={misc}
"
            ));
        }
        let inputs = self.gather_target_inputs(&compiled);
        let Some(inputs) = inputs else {
            return "gather failed".to_string();
        };
        let mut buf = Vec::new();
        let mut extra = Vec::new();
        let value = compiled.program.eval_multi(&inputs, &mut buf, &mut extra);
        out.push_str(&format!(
            "compiled_value={value}
"
        ));
        for (index, spec) in compiled.instances.iter().enumerate() {
            let temporary: HashMap<String, f64> = spec
                .temp_keys
                .iter()
                .map(|(key, bits)| (key.clone(), f64::from_bits(*bits)))
                .collect();
            let mut evaluator = crate::ast_eval::Evaluator::new(self);
            let native = evaluator
                .skill_field_value_pub(&spec.field_name, spec.namespace.as_deref(), &temporary)
                .unwrap_or(0.0);
            drop(evaluator);
            out.push_str(&format!(
                "  [{index}] {}::{:?} native_baseval={native}
",
                spec.field_name, spec.namespace
            ));
        }
        out
    }
    /// 取（或计算）角色属性。
    pub fn attrs(&mut self) -> AttrMap {
        self.calculate_attributes(false, false)
    }

    /// 取（或计算）武器属性。
    pub fn weapon_attrs(
        &mut self,
        weapon: Option<WeaponRef>,
    ) -> super::attributes::WeaponAttributes {
        self.calculate_weapon_attributes(weapon)
    }

    /// BUFF 的 `attr` 声明刷新（依赖角色属性）。
    /// 返回是否发生变更。`attr` 里的表达式按**完整构筑上下文**求值
    /// （上游即 `this.evaluateAST(expression, {...attrs})`）。
    /// 每个 BUFF 的表达式按「不含该 BUFF 自身贡献」的属性求值：封顶属性回放后重新取上限，
    /// `原技能范围` 等标识符则回放到未截断合计（见 TS `applyBuffAttrValue`）。
    pub fn apply_buff_attr(&mut self, attrs: &AttrMap, uncapped_attrs: &[f64; 4]) -> bool {
        self.apply_buff_attr_impl(attrs, uncapped_attrs, false)
    }

    /// `verified`：收敛迭代的验证 pass。非验证 pass 用去回填面板求值（中间 pass 的面板
    /// 随 props 写入即作废，回填的嵌套收敛是纯浪费）；验证 pass 用回填面板按上游口径
    /// 终态求值——无写入即到达同一不动点，有写入则按上游路径继续全量迭代。
    /// 协战 Native 输入供值（`peerattr::ns::name` / `peerfv::ns::name`）：
    /// 编译 harness 与 endgame 收敛写者共用的逐字口径。
    pub(crate) fn peer_native_feed(&mut self, key: &str) -> f64 {
        let rest = &key[key.find("::").expect("peer key") + 2..];
        let Some((ns, name)) = rest.split_once("::") else {
            unreachable!()
        };
        if key.starts_with("peerattr::") {
            self.team_side_of(ns)
                .and_then(|side| self.peer_attribute(side, name))
                .unwrap_or(0.0)
        } else {
            self.peer_skill_side_of(ns)
                .and_then(|side| self.peer_skill_field(side, ns, name))
                .unwrap_or(0.0)
        }
    }

    pub(crate) fn apply_buff_attr_impl(
        &mut self,
        attrs: &AttrMap,
        uncapped_attrs: &[f64; 4],
        verified: bool,
    ) -> bool {
        crate::prof!("context::apply_buff_attr");
        self.conv_certified = false;
        {
            crate::prof!("apply_buff_attr::earlyret");
            if self
                .buffs
                .iter()
                .filter(|buff| Self::in_plain_slot(buff))
                .all(|buff| buff.attr_expressions.is_empty())
            {
                return false;
            }
        }
        crate::prof!("apply_buff_attr::prelude");
        // 一次会话算完全部 `attr` 表达式：面板只取一次，避免每条表达式重建求值器。
        // 脚手架（表达式集 + 命名空间扫描）是结构事实，按内容指纹跨 pass/探针复用。
        let fingerprint = {
            crate::prof!("apply_buff_attr::fphash");
            let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
            let mut mix = |bytes: &[u8]| {
                for byte in bytes {
                    hash ^= u64::from(*byte);
                    hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
                }
            };
            mix(&(self.buffs.len() as u64).to_le_bytes());
            for buff in &self.buffs {
                if !Self::in_plain_slot(buff) {
                    continue;
                }
                mix(&(buff.attr_expressions.len() as u64).to_le_bytes());
                for (key, expression) in buff.attr_expressions.iter() {
                    mix(key.as_bytes());
                    mix(&[0xff]);
                    mix(expression.as_bytes());
                    mix(&[0xff]);
                }
            }
            hash
        };
        if self.expr_scaffold.len() > 32 && !self.expr_scaffold.contains_key(&fingerprint) {
            self.expr_scaffold.clear();
        }
        let scaffold = match self.expr_scaffold.get(&fingerprint) {
            Some(cached) => {
                crate::prof::incr("scaffold::hit");
                cached.clone()
            }
            None => {
                crate::prof::incr("scaffold::miss");
                let expressions: Vec<(usize, Vec<(String, String)>)> = self
                    .buffs
                    .iter()
                    .enumerate()
                    .filter(|(_, buff)| {
                        Self::in_plain_slot(buff) && !buff.attr_expressions.is_empty()
                    })
                    .map(|(index, buff)| (index, (*buff.attr_expressions).clone()))
                    .collect();
                let mut namespaces: Vec<String> = Vec::new();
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
                                namespaces.push(head.to_string());
                            }
                            rest = &rest[pos + 2..];
                        }
                    }
                }
                let scaffold = std::sync::Arc::new(ExprScaffold {
                    expressions,
                    namespaces,
                });
                self.expr_scaffold.insert(fingerprint, scaffold.clone());
                scaffold
            }
        };
        let expressions = &scaffold.expressions;
        // 各 BUFF 自身在封顶属性上的当前贡献（求值时从基线中扣除）
        let own_values: Vec<[f64; 4]> = {
            crate::prof!("apply_buff_attr::ownvals");
            self.buffs
                .iter()
                .map(|buff| {
                    limits::CAPPED_SKILL_ATTRS
                        .map(|(key, _)| buff.props.get(key).copied().unwrap_or(0.0))
                })
                .collect()
        };
        let panels = {
            crate::prof!("apply_buff_attr::panels");
            if scaffold.namespaces.is_empty() {
                std::collections::HashMap::new()
            } else {
                let by_base = self.weapons_by_base();
                let (mut melee, mut ranged, mut skill, mut fallback) = (false, false, false, false);
                for ns in &scaffold.namespaces {
                    match by_base.get(ns.as_str()) {
                        Some(WeaponRef::Melee) => melee = true,
                        Some(WeaponRef::Ranged) => ranged = true,
                        Some(WeaponRef::Skill) => skill = true,
                        Some(WeaponRef::Selected) => fallback = true,
                        None => {}
                    }
                }
                if verified {
                    if fallback {
                        self.all_weapon_panels()
                    } else {
                        self.weapon_panels_for(melee, ranged, skill)
                    }
                } else {
                    self.weapon_panels_no_backfill(melee, ranged, skill || fallback)
                }
            }
        };
        let weapon_fullness = self.total_weapon_fullness();
        // 封顶键与 `原*` 键的驻留对（常量表键，`OnceLock` 一次驻留，pass 间零分配）
        static CAPPED_KEYS: std::sync::OnceLock<[(&'static str, &'static str); 4]> =
            std::sync::OnceLock::new();
        let capped_keys = CAPPED_KEYS.get_or_init(|| {
            limits::CAPPED_SKILL_ATTRS.map(|(key, _)| {
                (
                    crate::attrmap::intern(key),
                    crate::attrmap::intern(&format!("原{key}")),
                )
            })
        });
        // 表达式编译：`(skill_keys Arc, 面板绑定指纹)` 键控世代
        // （技能替换重建 Arc / 探针 buff 表达式集变化即整批重编译）。
        // 编译输入与解释器逐字同源（同一面板键集 / 技能命名空间表）。
        let statics = self.eval_statics();
        let skill_keys = statics.skill_keys.clone();
        let panel_key_set: Vec<String> = panels.keys().cloned().collect();
        let panel_keys = {
            crate::prof!("apply_buff_attr::static_keys");
            crate::expr_compile::static_panel_keys(self, &panel_key_set)
        };
        let panel_sig = panel_keys_signature(&panel_keys);
        self.refresh_expr_generation(&skill_keys, panel_sig);
        let oracle = std::env::var_os("DOBCC_ORACLE_EXPR").is_some();
        // A/B 对照：禁用编译时全部表达式走解释器（语义与编译路径逐位一致）
        let compile_enabled = std::env::var_os("DOBCC_NO_EXPR_COMPILE").is_none();
        // 编译/回退分类：按 live 表达式集逐条查缓存，未缓存现编译
        let mut compiled: Vec<(
            usize,
            String,
            String,
            std::sync::Arc<crate::expr_compile::Program>,
        )> = Vec::new();
        let mut interpreted: Vec<(usize, Vec<(String, String)>)> = Vec::new();
        {
            crate::prof!("apply_buff_attr::compile");
            for (index, list) in expressions.iter() {
                let mut fallback_list: Vec<(String, String)> = Vec::new();
                for (key, expression) in list {
                    if !compile_enabled {
                        fallback_list.push((key.clone(), expression.clone()));
                        continue;
                    }
                    let outcome = match self.expr_programs.1.get(expression) {
                        Some(cached) => cached.clone(),
                        None => {
                            let compiled = self.compile_expression_shared(
                                expression,
                                &skill_keys,
                                &panel_keys,
                                panel_sig,
                            );
                            self.expr_programs
                                .1
                                .insert(expression.clone(), compiled.clone());
                            compiled
                        }
                    };
                    match outcome {
                        Some(program) => {
                            compiled.push((*index, key.clone(), expression.clone(), program))
                        }
                        None => fallback_list.push((key.clone(), expression.clone())),
                    }
                }
                if !fallback_list.is_empty() {
                    interpreted.push((*index, fallback_list));
                }
            }
        }
        for _ in 0..compiled.len() {
            crate::prof::incr("apply_buff_attr::compiled_n");
        }
        for _ in 0..interpreted
            .iter()
            .map(|(_, list)| list.len() as u64)
            .sum::<u64>()
        {
            crate::prof::incr("apply_buff_attr::fallback_n");
        }
        // 编译程序的输入供值：封顶扣除 / `原*` 未截断 / 充盈补差与解释器快照逐字同口径
        let fullness_adjusted = attrs.get("充盈威力").copied().unwrap_or(1.0) + weapon_fullness;
        let mut computed: Vec<(usize, String, f64)> = Vec::new();
        let mut cert_all_hit = true;
        if !compiled.is_empty() {
            crate::prof!("apply_buff_attr::compiled_eval");
            let mut buf: Vec<f64> = Vec::with_capacity(64);
            let mut input_values: Vec<f64> = Vec::with_capacity(8);
            for (index, key, expression, program) in &compiled {
                let own = own_values[*index];
                input_values.clear();
                // 输入逐位快照：供值完成前无法比对，先供值后与上轮输入向量逐位对照——
                // 逐位一致则结果逐位一致，跳过 VM 求值复用上轮输出。
                // 键含表达式文本：同 (buff 位, 写键) 的不同表达式程序输入向量
                // 可能逐位相同（空向量/全常量），不带文本会跨程序错误复用输出。
                let cache_key = (*index, key.clone(), expression.clone());
                for desc in program.input_descs() {
                    let value = match desc {
                        crate::expr_compile::InputDesc::Attr(name, default) => {
                            if let Some(i) = limits::CAPPED_SKILL_ATTRS
                                .iter()
                                .position(|(capped, _)| **capped == **name)
                            {
                                let (_, limit) = limits::CAPPED_SKILL_ATTRS[i];
                                let current = attrs.get(*name).copied().unwrap_or(0.0);
                                (current - own[i]).min(limit)
                            } else if let Some(i) =
                                capped_keys.iter().position(|(_, raw)| raw == name)
                            {
                                uncapped_attrs[i] - own[i]
                            } else if *name == "充盈威力" {
                                fullness_adjusted
                            } else {
                                attrs
                                    .get(*name)
                                    .copied()
                                    .unwrap_or(f64::from_bits(*default))
                            }
                        }
                        crate::expr_compile::InputDesc::Panel(panel_key, name) => panels
                            .get(panel_key.as_str())
                            .and_then(|panel| panel.get(*name).copied())
                            .unwrap_or(0.0),
                        // 协战原生输入：命名空间/字段解析与求值全在供值侧
                        //（peer 上下文惰性装配 memo，解释器逐字同口径）
                        crate::expr_compile::InputDesc::Native(key, _)
                            if key.starts_with("peerattr::") || key.starts_with("peerfv::") =>
                        {
                            self.peer_native_feed(key)
                        }
                        // 目标求值编译专用输入种类不会出现在收敛表达式程序里
                        crate::expr_compile::InputDesc::Merged(..)
                        | crate::expr_compile::InputDesc::TotalBonus(_)
                        | crate::expr_compile::InputDesc::ScopedMods(..)
                        | crate::expr_compile::InputDesc::AtkType(..)
                        | crate::expr_compile::InputDesc::Native(..) => 0.0,
                    };
                    input_values.push(value);
                }
                let input_bits: Vec<u64> = input_values.iter().map(|v| v.to_bits()).collect();
                let hit = self
                    .compiled_input_cache
                    .get(&cache_key)
                    .is_some_and(|(bits, _)| *bits == input_bits);
                cert_all_hit &= hit;
                let value = if hit {
                    crate::prof::incr("cexpr::input_hit");
                    self.compiled_input_cache
                        .get(&cache_key)
                        .map(|(_, value)| *value)
                        .expect("hit implies entry")
                } else {
                    crate::prof::incr("cexpr::input_miss");
                    let value = {
                        crate::prof!("apply_buff_attr::vm_eval");
                        program.eval(&input_values, &mut buf)
                    };
                    self.compiled_input_cache
                        .insert(cache_key, (input_bits, value));
                    value
                };
                computed.push((*index, key.clone(), value));
            }
        }
        // 回退表达式走解释器；oracle 模式全量对照（编译值写回、解释值仅比对落事件）
        let need_interpreter = !interpreted.is_empty() || oracle;
        if need_interpreter {
            let attrs_owned = attrs.clone();
            let mut evaluator = {
                crate::prof!("apply_buff_attr::evaluator_new");
                crate::ast_eval::Evaluator::with_panels(self, attrs_owned, panels)
            };
            evaluator
                .attrs
                .insert("充盈威力".to_string(), fullness_adjusted);
            {
                crate::prof!("apply_buff_attr::eval_exprs");
                for (index, list) in &interpreted {
                    let own = own_values[*index];
                    for (i, (_, limit)) in limits::CAPPED_SKILL_ATTRS.iter().enumerate() {
                        // 面板键：扣除该 BUFF 自身贡献后重新取上限；`原*`：未截断合计
                        let (key, raw_key) = capped_keys[i];
                        let current = attrs.get(key).copied().unwrap_or(0.0);
                        evaluator
                            .attrs
                            .insert_static(key, (current - own[i]).min(*limit));
                        evaluator
                            .attrs
                            .insert_static(raw_key, uncapped_attrs[i] - own[i]);
                    }
                    for (key, expression) in list {
                        // 键含表达式文本：同 (buff 位, 写键) 的不同表达式在
                        // 无读取集（全常量/缺省键）下校验恒过——不带文本会跨探针复用他者输出。
                        let cache_key = (*index, key.clone(), expression.clone());
                        // 读取集校验：输入逐位一致则沿用上轮结果（求值是给定输入的纯函数）；
                        // 命中跳过的不只是本条表达式，还有其背后的字段表/面板解析重建。
                        let hit = evaluator
                            .store
                            .expr_cache
                            .get(&cache_key)
                            .filter(|entry| evaluator.validate_entry(entry))
                            .map(|entry| entry.value);
                        let value = match hit {
                            Some(value) => value,
                            None => {
                                evaluator.recorder = Some(crate::ast_eval::Recorder::default());
                                let value = evaluator.evaluate(expression).unwrap_or(0.0);
                                let recorder = evaluator.recorder.take().unwrap_or_default();
                                if !recorder.volatile {
                                    evaluator.store.expr_cache.insert(
                                        cache_key,
                                        crate::ast_eval::ExprEntry {
                                            watches: recorder.watches,
                                            field_inputs: recorder.field_inputs,
                                            value,
                                        },
                                    );
                                } else {
                                    // 输入不可枚举的路径（伤害链/自定义变量…）不缓存值，
                                    // 但读取键集完整——留存供键级闭集分析覆盖其读取面；
                                    // 顺手清掉旧条目防错配
                                    evaluator
                                        .store
                                        .volatile_reads
                                        .insert(cache_key.clone(), recorder.watches);
                                    evaluator.store.expr_cache.remove(&cache_key);
                                }
                                value
                            }
                        };
                        computed.push((*index, key.clone(), value));
                    }
                }
                if oracle {
                    // oracle 对照：编译覆盖的表达式也用解释器重算一遍逐位比对
                    for (index, key, _, _) in &compiled {
                        let own = own_values[*index];
                        for (i, (_, limit)) in limits::CAPPED_SKILL_ATTRS.iter().enumerate() {
                            let (cap_key, raw_key) = capped_keys[i];
                            let current = attrs.get(cap_key).copied().unwrap_or(0.0);
                            evaluator
                                .attrs
                                .insert_static(cap_key, (current - own[i]).min(*limit));
                            evaluator
                                .attrs
                                .insert_static(raw_key, uncapped_attrs[i] - own[i]);
                        }
                        let expression = expressions
                            .iter()
                            .find(|(ei, _)| ei == index)
                            .and_then(|(_, list)| list.iter().find(|(name, _)| name == key))
                            .map(|(_, expression)| expression.clone())
                            .unwrap_or_default();
                        let interpreted_value = evaluator.evaluate(&expression).unwrap_or(0.0);
                        let compiled_value = computed
                            .iter()
                            .find(|(ci, ck, _)| ci == index && ck == key)
                            .map(|(_, _, value)| *value)
                            .unwrap_or(f64::NAN);
                        if compiled_value.to_bits() == interpreted_value.to_bits() {
                            crate::prof::incr("expr_oracle::match");
                        } else {
                            crate::prof::incr("expr_oracle::mismatch");
                            crate::prof::event(|| {
                                format!(
                                    "expr_oracle_mismatch buff={index} key={key} compiled={compiled_value} interp={interpreted_value} expr={expression}"
                                )
                            });
                        }
                    }
                }
            }
            drop(evaluator);
        }
        // 收敛证书：编译完备（无回退表达式）+ 无条件 MOD + 全部输入逐位命中上轮求值。
        // 命中即输入向量与上轮（收敛态）逐位一致——表达式输出是纯函数，写回必为
        // 已持有值（零写入），不动点方程受限形式相同 ⇒ 当前态即收敛态，
        // 验证 pass（回填口径复查）在 W=0 不变式下无信息，可直跳收敛出口。
        // 面板读×动态 code 回填的组合不得持证跳验证：验证 pass 用回填面板，
        // 面板输入在回填口径下变化时，廉价口径的不动点不是回填口径的不动点——
        // 输入逐位命中只证明「本轮 = 上轮廉价态」，不证明回填下无写入。
        let panel_backfill_sensitive = compiled.iter().any(|(_, _, _, program)| {
            program
                .input_descs()
                .iter()
                .any(|desc| matches!(desc, crate::expr_compile::InputDesc::Panel(..)))
        }) && self.panel_touching_dynamic_code();
        self.conv_certified = compile_enabled
            && interpreted.is_empty()
            && !compiled.is_empty()
            && cert_all_hit
            && !verified
            && !panel_backfill_sensitive
            && self.cond_cert_state == 1;
        if self.conv_certified {
            crate::prof::incr("cert::hit");
        } else {
            if !compile_enabled {
                crate::prof::incr("cert::d_noenable");
            }
            if !interpreted.is_empty() {
                crate::prof::incr("cert::d_interpreted");
            }
            if compiled.is_empty() {
                crate::prof::incr("cert::d_nocompile");
            }
            if !cert_all_hit {
                crate::prof::incr("cert::d_mismatch");
            }
            if verified {
                crate::prof::incr("cert::d_verify");
            }
            match self.cond_cert_state {
                0 => crate::prof::incr("cert::d_condmod"),
                2 => crate::prof::incr("cert::d_condmismatch"),
                _ => {}
            }
        }
        crate::prof!("apply_buff_attr::writeback");
        let mut changed = false;
        for (index, key, value) in computed {
            let coverage = self.buffs[index].coverage;
            let next = if value.is_finite() { value } else { 0.0 } * coverage;
            if self.buffs[index].props.get(&key).copied() != Some(next) {
                if verified {
                    crate::prof::incr("wb::verify_write");
                } else {
                    crate::prof::incr("wb::cheap_write");
                }
                self.buffs[index].props.insert(key, next);
                changed = true;
            }
        }

        if changed {
            // 属性表含 BUFF，需重建
            self.source_table = self.build_source_table();
            crate::prof::incr("bump::buff_attr_write");
            self.memo.bump_with_source();
            self.invalidate_derived();
        }
        changed
    }

    /// MOD 条件属性的判定与应用。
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
        let mut cert_ok = true;
        let mut cert_seen: std::collections::HashSet<(u8, usize)> =
            std::collections::HashSet::new();
        for index in 0..self.char_mods.len() {
            let (c, ok, seen) = self.apply_mod_condition(index, Section::Char, attrs, &tables);
            changed |= c;
            cert_ok &= ok;
            cert_seen.extend(seen);
        }
        for index in 0..self.melee_mods.len() {
            let (c, ok, seen) = self.apply_mod_condition(index, Section::Melee, attrs, &tables);
            changed |= c;
            cert_ok &= ok;
            cert_seen.extend(seen);
        }
        for index in 0..self.ranged_mods.len() {
            let (c, ok, seen) = self.apply_mod_condition(index, Section::Ranged, attrs, &tables);
            changed |= c;
            cert_ok &= ok;
            cert_seen.extend(seen);
        }
        for index in 0..self.skill_mods.len() {
            let (c, ok, seen) = self.apply_mod_condition(index, Section::Skill, attrs, &tables);
            changed |= c;
            cert_ok &= ok;
            cert_seen.extend(seen);
        }
        if self.aura_mod.is_some() {
            let (c, ok, seen) = self.apply_mod_condition(0, Section::Aura, attrs, &tables);
            changed |= c;
            cert_ok &= ok;
            cert_seen.extend(seen);
        }
        // 实例集身份核验：出现捕获表外的实例（新装/探针追加）即失配
        let key_set: std::collections::HashSet<(u8, usize)> =
            self.cond_inputs.keys().copied().collect();
        self.cond_cert_state = if cert_ok && cert_seen == key_set {
            1
        } else {
            2
        };
        if changed {
            self.source_table = self.build_source_table();
            crate::prof::incr("bump::conditions_write");
            self.memo.bump_with_source();
            self.invalidate_derived();
        }
        changed
    }

    /// 统计「近战 + 远程 + 同律（非继承）+ 队友」的武器类别数量。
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

    /// 条件是否生效（纯判定，不写回）。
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
    ) -> (bool, bool, Option<(u8, usize)>) {
        let Some(mod_) = self.mod_at(section, index) else {
            return (false, true, None);
        };
        if !mod_.has_condition {
            return (false, true, None);
        }
        let raw_conditions = mod_.condition_conditions.clone();
        let cert_key = (section as u8, index);
        let effective = Self::check_mod_condition(&raw_conditions, attrs, tables);
        // 应用条件属性（生效则写入，失效则移除）
        let props: Vec<ConditionalProp> = self
            .mod_at(section, index)
            .map(|mod_| mod_.condition_props.clone())
            .unwrap_or_default();
        let mod_ = self.mod_at_mut(section, index).unwrap();

        // 证书效果向量：判定 + 逐键写入结果（生效值 / 缺失标记 u64::MAX）。
        // 逐位一致 ⇒ 条件通道对 props 的净效果逐位一致——收敛相关的一切下游
        // （车道输入 / 表达式读取的 attrs）只依赖净效果而非判定路径，
        // 极性计数不跨阈值的变化同样命中。
        let mut cert_vec: Vec<u64> = Vec::with_capacity(props.len() + 1);
        cert_vec.push(effective as u64);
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
                cert_vec.push(next.map(|v| v.to_bits()).unwrap_or(u64::MAX));
                if let Some(next) = next
                    && mod_.props.get(&key).copied() != Some(next)
                {
                    mod_.props.insert(key, next);
                    changed = true;
                }
            } else {
                cert_vec.push(u64::MAX);
                if mod_.props.remove(&key).is_some() {
                    changed = true;
                }
            }
        }
        let cert_hit = self
            .cond_inputs
            .get(&cert_key)
            .is_some_and(|capture| *capture == cert_vec);
        self.cond_inputs.insert(cert_key, cert_vec);
        (changed, cert_hit, Some(cert_key))
    }

    pub(crate) fn mod_at(&self, section: Section, index: usize) -> Option<&LeveledMod> {
        match section {
            Section::Char => self.char_mods.get(index),
            Section::Melee => self.melee_mods.get(index),
            Section::Ranged => self.ranged_mods.get(index),
            Section::Skill => self.skill_mods.get(index),
            Section::Aura => self.aura_mod.as_ref(),
        }
    }

    pub(crate) fn mod_at_mut(&mut self, section: Section, index: usize) -> Option<&mut LeveledMod> {
        match section {
            Section::Char => self.char_mods.get_mut(index),
            Section::Melee => self.melee_mods.get_mut(index),
            Section::Ranged => self.ranged_mods.get_mut(index),
            Section::Skill => self.skill_mods.get_mut(index),
            Section::Aura => self.aura_mod.as_mut(),
        }
    }

    /// 有效的自定义函数定义。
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

    /// 有效的自定义变量（排除函数定义）。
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
    // teamN 有效但 assistN 缺失时该侧不可查询（归一化路径总会补默认 loadout）。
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

/// 判断一个自定义变量键是否是函数定义（`f(x) = …`）。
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
    /// 构建加成来源表。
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
        fn accumulate<'a>(bucket: &mut AttrMap, key: &'a str, value: f64, char_element: &str) {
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

/// MOD 探针的可变状态快照：追加 / 移除 / 放置候选会重建来源表与技能列表，求值后统一回滚。
struct ModProbeSnapshot {
    mods: Vec<usize>,
    mod_props: Vec<Option<AttrMap>>,
    buff_props: Vec<Option<AttrMap>>,
    buff_active: Vec<bool>,
    source_table: BonusSourceTable,
    version: u64,
    source_version: Option<u64>,
    skill_lists: Option<std::sync::Arc<SkillLists>>,
    char: LeveledChar,
    char_skill_levels: [f64; 3],
    skill_weapon: Option<LeveledSkillWeapon>,
    slots: Vec<ModSlot>,
    effect_config: Vec<(String, f64)>,
    scoped: bool,
}

impl<'a> BuildContext<'a> {
    /// 快照 MOD 探针会改写的全部可变状态（含激活变体槽位与特效等级）。
    fn snapshot_mod_probe(&self, key: crate::income::ModSlotKey) -> ModProbeSnapshot {
        ModProbeSnapshot {
            mods: self.mods.clone(),
            // 实例 props 写入面只有两处（见 restore 对应恢复循环的注释）：
            // 带条件的 MOD 与带 attr 表达式的 BUFF——只克隆可变实例，恢复时其余跳过
            mod_props: self
                .iter_mods()
                .map(|item| item.has_condition.then(|| item.props.clone()))
                .collect(),
            buff_props: self
                .buffs
                .iter()
                .map(|item| (!item.attr_expressions.is_empty()).then(|| item.props.clone()))
                .collect(),
            buff_active: self.buff_active.clone(),
            source_table: self.source_table.clone(),
            version: self.memo.version,
            source_version: self.memo.source_version,
            skill_lists: self.skill_lists.get().cloned(),
            char: self.char.clone(),
            char_skill_levels: self.char_skill_levels,
            skill_weapon: self.skill_weapon.clone(),
            slots: self.settings.active_slots(key.index()).clone(),
            effect_config: self.settings.effect_config.clone(),
            scoped: self.scoped_code_computing,
        }
    }

    /// 回滚 MOD 探针状态：恢复词条 / 来源表 / 技能装配 / 激活变体槽位并失效缓存。
    fn restore_mod_probe(&mut self, key: crate::income::ModSlotKey, snapshot: ModProbeSnapshot) {
        self.mods = snapshot.mods;
        for (item, props) in self.iter_mods_mut().zip(snapshot.mod_props) {
            if let Some(props) = props {
                item.props = props;
            }
        }
        for (item, props) in self.buffs.iter_mut().zip(snapshot.buff_props) {
            if let Some(props) = props {
                item.props = props;
            }
        }
        self.source_table = snapshot.source_table;
        // 版本号必须单调不回退：dot_cache / mod_maps_cache 以版本号为键命中即信，
        // 回退会让后续探针在重用到的版本号上读到上一探针不同内容下的缓存（跨条目污染）。
        // 当前计数已是探针求值期间到达过的最大值，+1 后是一个从未用过的新版本。
        let version = self.memo.version + 1;
        let source_fresh = snapshot.source_version == Some(snapshot.version);
        self.memo = EvalMemo::default();
        self.memo.version = version;
        self.memo.source_version = if source_fresh { Some(version) } else { None };
        self.buff_active = snapshot.buff_active;
        self.char = snapshot.char;
        self.char_skill_levels = snapshot.char_skill_levels;
        self.skill_weapon = snapshot.skill_weapon;
        self.skill_lists = std::sync::OnceLock::new();
        if let Some(lists) = snapshot.skill_lists {
            let _ = self.skill_lists.set(lists);
        }
        *self.settings.active_slots_mut(key.index()) = snapshot.slots;
        self.settings.effect_config = snapshot.effect_config;
        self.conditional_props_cache = None;
        self.scoped_code_computing = snapshot.scoped;
    }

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
        self.structure_version = self.structure_version.wrapping_add(1);
        match key {
            crate::income::ModSlotKey::Char => &mut self.char_mods,
            crate::income::ModSlotKey::Melee => &mut self.melee_mods,
            crate::income::ModSlotKey::Ranged => &mut self.ranged_mods,
            crate::income::ModSlotKey::Skill => &mut self.skill_mods,
        }
    }

    /// 追加一个 MOD 候选并重建派生状态；返回新上下文（共享不可变数据，克隆廉价）。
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
        let snapshot = {
            crate::prof!("probe::mod_snapshot");
            self.snapshot_mod_probe(key)
        };
        let vec_len = self.mods_ref(key).len();
        {
            crate::prof!("probe::mod_setup");
            if !self.push_mod_candidate(key, id, level, buff_level) {
                return None;
            }
        }
        // 探针标记：通用溢出槽只吸收标记实例的尾部追加；未标记追加（真实换件）
        // 改变结构指纹触发重编译，窄模板边界随之重定。
        if let Some(added) = self.mods_mut(key).last_mut() {
            added.probe = true;
        }
        let result = {
            crate::prof!("probe::mod_eval");
            evaluate(self)
        };
        {
            crate::prof!("probe::mod_rollback");
            self.mods_mut(key).truncate(vec_len);
            self.restore_mod_probe(key, snapshot);
        }
        Some(result)
    }

    pub fn with_mod_remove_probe<R>(
        &mut self,
        key: crate::income::ModSlotKey,
        index: usize,
        evaluate: impl FnOnce(&mut Self) -> R,
    ) -> Option<R> {
        let removed = self.mods_ref(key).get(index).cloned()?;
        let snapshot = self.snapshot_mod_probe(key);
        if !self.remove_mod_candidate(key, index) {
            return None;
        }
        let result = evaluate(self);
        self.mods_mut(key).insert(index, removed);
        self.restore_mod_probe(key, snapshot);
        Some(result)
    }

    /// 纯数值 BUFF 探针：临时追加一条 BUFF 求值，返回后恢复全部可变属性并失效缓存。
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
        self.structure_version = self.structure_version.wrapping_add(1);
        let mut buff = buff;
        buff.probe = true;
        self.push_buff_to_slots(buff);
        let result = evaluate(self);
        self.structure_version = self.structure_version.wrapping_add(1);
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
        crate::prof::incr("bump::probe_teardown");
        self.memo.bump();
        self.invalidate_derived();
        result
    }

    /// 已装备 BUFF 移除探针：把命中实例标记为失效后重算，求值后恢复全部可变状态。
    /// 装配期排除集只过滤 BUFF 列表本身（不动 MOD / 武器 / 技能替换），因此移除等价于
    /// 「生效标记置 false + 重建来源表 / 技能等级」。`source` 缺省按名整体移除
    /// ；提供时按「名称 + 来源身份」精确移除。
    /// 无命中返回 `None`（全量口径下移除为空操作，收益为 0）。
    pub(crate) fn with_buff_remove_probe<R>(
        &mut self,
        name: &str,
        source: Option<&crate::buff_exclusion::SourceIdentity>,
        evaluate: impl FnOnce(&mut Self) -> R,
    ) -> Option<R> {
        // 排除条目：名称 + 结构化来源身份（缺省按名整体移除）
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
        crate::prof::incr("bump::exclude_setup");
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
        let buff_level =
            buff_level.or_else(|| effect_level_for_mod(self.tables, &self.settings, id, false));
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
        let snapshot = self.snapshot_mod_probe(key);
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
                    if let Some(target) =
                        slots.iter_mut().filter(|slot| slot.is_some()).nth(position)
                    {
                        *target = Some((id, level));
                    }
                }
            }
        }
        let mut instance = instance;
        instance.probe = true;
        let replaced = match placement {
            ModProbePlacement::Insert { position, .. } => {
                self.mods_mut(key).insert(position, instance);
                None
            }
            ModProbePlacement::Replace { position } => Some(std::mem::replace(
                &mut self.mods_mut(key)[position],
                instance,
            )),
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
        self.restore_mod_probe(key, snapshot);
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
        crate::prof::incr("bump::remove_setup");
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
                crate::prof::incr("bump::probe_setup");
                self.memo.bump_with_source();
            }
            None => {
                self.source_table = self.build_source_table();
                crate::prof::incr("bump::probe_setup_full");
                self.memo.bump_with_source();
            }
        }
        self.invalidate_derived();
        // 增量路径同样按三键属性二次装配（现状数据无三键 MOD，守卫未来数据）
        self.refresh_skill_levels();
    }
}

/// 追伤来源键：`自属性追伤` 按角色元素折叠；聚合 `追加伤害` 与计数 `追伤种类` 只读，
/// 输入侧一律跳过（返回 `None`）。
fn chase_source_key<'a>(key: &'a str, char_element: &str) -> Option<&'a str> {
    let key = fold_additional_damage_key(key, char_element);
    if key == LEGACY_ADDITIONAL_DAMAGE_KEY || key == crate::additional_damage::COUNT_KEY {
        return None;
    }
    Some(key)
}

/// 把单个 MOD 的词条累加进来源表（全量重建与增量追加共用）。
/// 追伤折叠口径：`自属性追伤` 是输入侧别名，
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
pub(crate) enum Section {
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

/// 按 MOD 技能替换表替换武器技能。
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

/// 属性是否落在当前作用域内。
pub fn is_buff_in_scope(attribute: &str, scope: &str) -> bool {
    let attribute_scope = prefix_scope(attribute);
    if attribute_scope == "近战" || attribute_scope == "远程" || attribute_scope.starts_with("同律")
    {
        return scope == attribute_scope;
    }
    true
}

/// 敌方阵营（monster.f，见 game-const Faction）→ 阵营增伤属性键。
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

/// 是否阵营增伤属性（含泛化兜底 `歧视`）：武器作用域下不吃共享池。
pub fn is_faction_bonus_attribute(attribute: &str) -> bool {
    matches!(
        attribute,
        "歧视" | "秽兽增伤" | "军团增伤" | "神弃者增伤" | "神使增伤" | "华胥增伤"
    )
}

/// 同律技能的来源技能索引。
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
        let haystacks: Vec<(usize, &str)> =
            text.char_indices().map(|(i, _)| (i, &text[i..])).collect();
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
/// 规则：
/// - 来源技能：`同律武器.skill`（下标数组，默认 `[1]`）指向的角色技能；
/// - 取字段条件：名称匹配 `同律武器.filter`（正则，默认 `伤害`）**且**以「伤害」结尾；
/// - 技能名取同律武器名，图标取第一个来源技能的图标。
/// 返回 `None` 只留作签名兼容：当前实现恒为 `Some`。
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
    // 只实现数据实态用到的最小正则子集；其余语法退化为转义后的字面量匹配。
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

/// 从配置构造 MOD 列表。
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

/// MOD 特效等级。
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

/// 从配置构造武器。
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

/// 武器特效等级。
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

/// 目标怪物。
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
    // 启用升华的构筑按梦乡（赛季）变体结算敌人属性（怪物 `s` 覆盖表）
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

#[cfg(test)]
mod bench_probe_cycle {
    use super::*;
    use crate::models::LeveledBuff;
    use crate::record::Record;
    use crate::session::BuildPayload;
    use crate::tables::BuildTables;
    use std::path::PathBuf;
    use std::time::Instant;

    fn tables() -> BuildTables {
        let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        path.push("tests");
        path.push("fixtures");
        path.push("modules.json");
        let text = std::fs::read_to_string(&path).expect("modules.json");
        BuildPayload::from_json(&text).expect("tables").tables
    }

    #[test]
    #[ignore = "手动基准：cargo test --release --lib bench_probe_cycle -- --nocapture --ignored"]
    fn probe_cycle() {
        crate::prof::reset();
        let tables = tables();
        let fixture = crate::test_fixtures::load_case("dobapp_shardBuild1");
        let settings = crate::config::CharSettings::from_json(&fixture["request"]["settings"]);
        let char_id = fixture["request"]["charId"].as_i64().expect("charId");
        let mut ctx = BuildContext::new(&tables, char_id, &settings).expect("ctx");
        ctx.calculate_one_time(&mut crate::timeline::EnemyState::fresh(&ctx.enemy.clone()));
        let probe = LeveledBuff::new(Record::default(), Some(1.0));
        for _ in 0..3 {
            ctx.with_buff_probe(probe.clone(), |c| {
                std::hint::black_box(c.calculate_attributes(false, false));
                std::hint::black_box(c.calculate_one_time_try(
                    &mut crate::timeline::EnemyState::fresh(&c.enemy.clone()),
                ));
            });
        }
        crate::prof::reset();
        let n = 200;
        let start = Instant::now();
        for _ in 0..n {
            ctx.with_buff_probe(probe.clone(), |c| {
                std::hint::black_box(c.calculate_attributes(false, false));
                std::hint::black_box(c.calculate_one_time_try(
                    &mut crate::timeline::EnemyState::fresh(&c.enemy.clone()),
                ));
            });
        }
        println!(
            "probe cycle(生存+目标) avg: {:.1}µs",
            start.elapsed().as_nanos() as f64 / n as f64 / 1000.0
        );
        crate::prof::reset();
        let start = Instant::now();
        for _ in 0..n {
            ctx.with_buff_probe(probe.clone(), |c| {
                std::hint::black_box(c.calculate_attributes(false, false));
            });
        }
        println!(
            "probe survival-only avg: {:.1}µs",
            start.elapsed().as_nanos() as f64 / n as f64 / 1000.0
        );
        println!("{}", crate::prof::report());
    }

    /// MOD 探针吸收位级验证：通用溢出槽吸收的探针求值必须与「同候选真实装配重编译」
    /// 逐键逐位一致——探针落在段尾通用槽的扫描序与 v1 尾部追加的全量重扫同构。
    #[test]
    fn mod_probe_absorption_bit_exact() {
        use crate::income::ModSlotKey;
        let tables = tables();
        let fixture = crate::test_fixtures::load_case("dobapp_shardBuild1");
        let settings = crate::config::CharSettings::from_json(&fixture["request"]["settings"]);
        let char_id = fixture["request"]["charId"].as_i64().expect("charId");
        let mut base = BuildContext::new(&tables, char_id, &settings).expect("ctx");
        // 取一件类型匹配角色槽的候选 MOD
        let candidate_id = tables
            .mods
            .iter()
            .filter(|(_, source)| source.data.text("类型").starts_with("角色"))
            .map(|(id, _)| *id)
            .next()
            .expect("角色候选");
        let key = ModSlotKey::Char;
        // 探针路径（应被吸收：指纹不变、通用槽同步）
        let probed = base
            .with_mod_probe(key, candidate_id, 10.0, None, |ctx| {
                ctx.calculate_attributes(true, false)
            })
            .expect("probe");
        // 真实装配路径：克隆设置推入同一候选（重编译窄模板）
        let mut committed_settings = settings.clone();
        committed_settings
            .active_slots_mut(key.index())
            .push(Some((candidate_id, 10.0)));
        let mut committed = BuildContext::new(&tables, char_id, &committed_settings).expect("ctx2");
        let real = committed.calculate_attributes(true, false);
        let mut diffs = Vec::new();
        for (attr, value) in real.iter() {
            match probed.get(attr) {
                None => diffs.push(format!("probe 缺键 {attr}（real={value}）")),
                Some(other) if other.to_bits() != value.to_bits() => diffs.push(format!(
                    "{attr}: probe={other}({:#018x}) real={value}({:#018x})",
                    value.to_bits(),
                    other.to_bits()
                )),
                _ => {}
            }
        }
        for (attr, value) in probed.iter() {
            if real.get(attr).is_none() {
                diffs.push(format!("probe 多键 {attr}（probe={value}）"));
            }
        }
        if !diffs.is_empty() {
            let source = tables.mods.get(&candidate_id).expect("mod");
            let keys: Vec<String> = source
                .data
                .obj("加成")
                .keys_ref()
                .map(str::to_string)
                .collect();
            println!("候选 {candidate_id} 键集: {keys:?}");
        }
        assert!(
            diffs.is_empty(),
            "探针吸收与真实装配位级分歧（{} 处）：
{}",
            diffs.len(),
            diffs.iter().take(20).cloned().collect::<Vec<_>>().join(
                "
"
            )
        );
    }

    /// 全类型 × 面板输出的探针吸收验证：角色 / 近战 / 远程槽候选 + 面板键全覆盖。
    #[test]
    fn mod_probe_absorption_bit_exact_wide() {
        use crate::income::ModSlotKey;
        let tables = tables();
        let fixture = crate::test_fixtures::load_case("dobapp_shardBuild1");
        let settings = crate::config::CharSettings::from_json(&fixture["request"]["settings"]);
        let char_id = fixture["request"]["charId"].as_i64().expect("charId");
        let mut failures = Vec::new();
        for (key, prefix) in [
            (ModSlotKey::Char, "角色"),
            (ModSlotKey::Melee, "近战"),
            (ModSlotKey::Ranged, "远程"),
        ] {
            for (candidate_id, _) in tables
                .mods
                .iter()
                .filter(|(_, source)| source.data.text("类型").starts_with(prefix))
                .take(6)
            {
                let candidate_id = *candidate_id;
                let mut base = BuildContext::new(&tables, char_id, &settings).expect("ctx");
                let probed = base
                    .with_mod_probe(key, candidate_id, 10.0, None, |ctx| {
                        let attrs = ctx.calculate_attributes(true, false);
                        let mut panels: Vec<(String, crate::attrmap::AttrMap)> = Vec::new();
                        for target in [
                            crate::context::WeaponRef::Melee,
                            crate::context::WeaponRef::Ranged,
                            crate::context::WeaponRef::Skill,
                        ] {
                            if let Some(panel) = ctx
                                .calculate_weapon_attributes_raw(Some(target), true, true)
                                .panel
                            {
                                panels.push((format!("{target:?}"), panel));
                            }
                        }
                        (attrs, panels)
                    })
                    .expect("probe");
                let mut committed = BuildContext::new(&tables, char_id, &settings).expect("ctx2");
                committed.push_mod_candidate(key, candidate_id, 10.0, None);
                let real_attrs = committed.calculate_attributes(true, false);
                let mut diffs = Vec::new();
                for (attr, value) in real_attrs.iter() {
                    match probed.0.get(attr) {
                        Some(other) if other.to_bits() != value.to_bits() => {
                            diffs.push(format!("attrs {attr}: probe={other} real={value}"))
                        }
                        None => diffs.push(format!("attrs probe 缺键 {attr}")),
                        _ => {}
                    }
                }
                for target in [
                    crate::context::WeaponRef::Melee,
                    crate::context::WeaponRef::Ranged,
                    crate::context::WeaponRef::Skill,
                ] {
                    let Some(real_panel) = committed
                        .calculate_weapon_attributes_raw(Some(target), true, true)
                        .panel
                    else {
                        continue;
                    };
                    let Some((_, probe_panel)) = probed
                        .1
                        .iter()
                        .find(|(name, _)| *name == format!("{target:?}"))
                    else {
                        diffs.push(format!("probe 面板缺失 {target:?}"));
                        continue;
                    };
                    for (attr, value) in real_panel.iter() {
                        match probe_panel.get(attr) {
                            Some(other) if other.to_bits() != value.to_bits() => diffs.push(
                                format!("panel {target:?} {attr}: probe={other} real={value}"),
                            ),
                            None => diffs.push(format!("panel {target:?} probe 缺键 {attr}")),
                            _ => {}
                        }
                    }
                }
                if !diffs.is_empty() {
                    failures.push(format!(
                        "候选 {candidate_id}（{prefix}）：
{}",
                        diffs.iter().take(8).cloned().collect::<Vec<_>>().join(
                            "
"
                        )
                    ));
                }
            }
        }
        assert!(
            failures.is_empty(),
            "探针吸收分歧：
{}",
            failures.join(
                "
---
"
            )
        );
    }

    /// 分解实验：11404 单候选，分「先收敛后探针」与「探针内首编译」两种时序对照，
    /// 并打印 probe / real 两侧同键差异定位层。
    #[test]
    fn mod_probe_absorption_isolate_11404() {
        use crate::income::ModSlotKey;
        let tables = tables();
        let fixture = crate::test_fixtures::load_case("dobapp_shardBuild1");
        let settings = crate::config::CharSettings::from_json(&fixture["request"]["settings"]);
        let char_id = fixture["request"]["charId"].as_i64().expect("charId");
        let candidate_id = 11404i64;
        let key = ModSlotKey::Char;
        // 真实装配基准
        let mut committed = BuildContext::new(&tables, char_id, &settings).expect("ctx2");
        committed.push_mod_candidate(key, candidate_id, 10.0, None);
        let real = committed.calculate_attributes(true, false);
        // A：先收敛（编译完成）后探针
        let mut pre = BuildContext::new(&tables, char_id, &settings).expect("ctxA");
        pre.calculate_attributes(true, false);
        let probed_a = pre
            .with_mod_probe(key, candidate_id, 10.0, None, |ctx| {
                ctx.calculate_attributes(true, false)
            })
            .expect("probeA");
        // B：探针内首编译
        let mut fresh = BuildContext::new(&tables, char_id, &settings).expect("ctxB");
        let probed_b = fresh
            .with_mod_probe(key, candidate_id, 10.0, None, |ctx| {
                ctx.calculate_attributes(true, false)
            })
            .expect("probeB");
        let diff = |name: &str, probed: &crate::attrmap::AttrMap| {
            let mut out = Vec::new();
            for (attr, value) in real.iter() {
                if let Some(other) = probed.get(attr) {
                    if other.to_bits() != value.to_bits() {
                        out.push(format!("  {name} {attr}: probe={other} real={value}"));
                    }
                }
            }
            out
        };
        let da = diff("A", &probed_a);
        let db = diff("B", &probed_b);
        println!(
            "A(先收敛) 差异 {} 处
{}",
            da.len(),
            da.iter().take(10).cloned().collect::<Vec<_>>().join(
                "
"
            )
        );
        println!(
            "B(探针内首编译) 差异 {} 处
{}",
            db.len(),
            db.iter().take(10).cloned().collect::<Vec<_>>().join(
                "
"
            )
        );
    }

    /// 41003（护盾键）路径分解：A 先收敛 / B 探针内首编译 / C 探针内首编译但先 bump 一次。
    #[test]
    fn mod_probe_absorption_isolate_41003() {
        use crate::income::ModSlotKey;
        let tables = tables();
        let fixture = crate::test_fixtures::load_case("dobapp_shardBuild1");
        let settings = crate::config::CharSettings::from_json(&fixture["request"]["settings"]);
        let char_id = fixture["request"]["charId"].as_i64().expect("charId");
        let candidate_id = 41003i64;
        let key = ModSlotKey::Char;
        let mut committed = BuildContext::new(&tables, char_id, &settings).expect("ctx2");
        committed.push_mod_candidate(key, candidate_id, 10.0, None);
        let real = committed.calculate_attributes(true, false);
        let mut pre = BuildContext::new(&tables, char_id, &settings).expect("ctxA");
        pre.calculate_attributes(true, false);
        let probed_a = pre
            .with_mod_probe(key, candidate_id, 10.0, None, |ctx| {
                ctx.calculate_attributes(true, false)
            })
            .expect("probeA");
        let mut fresh = BuildContext::new(&tables, char_id, &settings).expect("ctxB");
        let probed_b = fresh
            .with_mod_probe(key, candidate_id, 10.0, None, |ctx| {
                ctx.calculate_attributes(true, false)
            })
            .expect("probeB");
        // 探针模板写入位对照：probe 上下文中 generic 槽的 props 写入（key id 寻址）
        let mut diag = BuildContext::new(&tables, char_id, &settings).expect("ctxD");
        diag.with_mod_probe(key, candidate_id, 10.0, None, |ctx| {
            ctx.calculate_attributes(true, false);
            let cache = ctx.v2_cache.as_ref().expect("cache");
            let narrow = cache.plan.mod_narrow_counts[0];
            println!(
                "narrow_counts={:?} char_len={}",
                cache.plan.mod_narrow_counts,
                ctx.char_mods.len()
            );
            for (i, mstate) in cache.state_mods().iter().enumerate() {
                let written: Vec<usize> = mstate
                    .props
                    .iter()
                    .enumerate()
                    .filter_map(|(pos, value)| value.map(|v| (pos, v)))
                    .map(|(pos, _)| pos)
                    .collect();
                if !written.is_empty() && i >= narrow {
                    println!("generic slot {i}: written positions {written:?}");
                }
            }
        });
        let diff = |name: &str, probed: &crate::attrmap::AttrMap| {
            let mut out = Vec::new();
            for (attr, value) in real.iter() {
                if let Some(other) = probed.get(attr) {
                    if other.to_bits() != value.to_bits() {
                        out.push(format!("  {name} {attr}: probe={other} real={value}"));
                    }
                }
            }
            out
        };
        println!(
            "A(先收敛) 差异 {} 处
{}",
            diff("A", &probed_a).len(),
            diff("A", &probed_a)
                .iter()
                .take(8)
                .cloned()
                .collect::<Vec<_>>()
                .join(
                    "
"
                )
        );
        println!(
            "B(探针内首编译) 差异 {} 处
{}",
            diff("B", &probed_b).len(),
            diff("B", &probed_b)
                .iter()
                .take(8)
                .cloned()
                .collect::<Vec<_>>()
                .join(
                    "
"
                )
        );
    }

    /// 攻击细分乘区复用校验归属证明：scoped 聚合桶注入蓄力增伤（等价于同律槽
    /// mod 携带该键的终态）——纯聚合变化不进 attrs/panels/手表，快照通道对此全盲；
    /// 复用校验必须经 atktype 输出比对拒绝。注入前后聚合值差证明测试面有效。
    #[test]
    fn probe_reuse_atktype_channel_attribution() {
        let tables = tables();
        let fixture = crate::test_fixtures::load_case("dobapp_shardBuild1");
        let settings = crate::config::CharSettings::from_json(&fixture["request"]["settings"]);
        let char_id = fixture["request"]["charId"].as_i64().expect("charId");
        let target = if settings.target_function.is_empty() {
            "伤害".to_string()
        } else {
            settings.target_function.clone()
        };
        let mut ctx = BuildContext::new(&tables, char_id, &settings).expect("ctx");
        ctx.capture_probe_reuse();
        // shard 是蓄力近战构筑：基准消费面必须非空
        assert!(
            ctx.probe_reuse
                .as_ref()
                .is_some_and(|reuse| !reuse.atktype_entries.is_empty()),
            "shard 基准必须捕获攻击细分条目"
        );
        let before = ctx.scoped_mods_bonus("蓄力增伤", "同律近战");

        // 注入：同律近战作用域桶蓄力增伤 +0.5（探针 mod 写同律键的终态等价物）
        ctx.memo.bump();
        ctx.ensure_source_table();
        {
            let bucket = &mut ctx.source_table.mods_by_scope[3];
            let current = bucket.get("蓄力增伤").copied().unwrap_or(0.0);
            bucket.insert("蓄力增伤", current + 0.5);
        }
        assert_ne!(
            before.to_bits(),
            ctx.scoped_mods_bonus("蓄力增伤", "同律近战").to_bits(),
            "注入必须改变 scoped 聚合"
        );

        // 纯 scoped 聚合变化（快照全同）下复用校验必须拒绝——atktype 输出比对是唯一拦截面
        assert!(
            ctx.try_reuse_probe_value(&target).is_none(),
            "scoped 聚合变化后复用校验必须拒绝"
        );
    }
}

/// 编译 harness：实例 spec 的临时属性表（常量值重建）。
fn spec_temporary(spec: &crate::target_compile::DamageSpec) -> HashMap<String, f64> {
    spec.temp_keys
        .iter()
        .map(|(key, bits)| (key.clone(), f64::from_bits(*bits)))
        .collect()
}

/// 编译 harness：`summon_attrs` 逐字复用（字段基底键按 `skill_field_value` 分支同口径）。
fn summon_attrs_for_spec(
    evaluator: &mut crate::ast_eval::Evaluator<'_, '_>,
    spec: &crate::target_compile::DamageSpec,
) -> Option<AttrMap> {
    let temporary = spec_temporary(spec);
    let field_base = crate::ast_eval::weapon_damage_field_base(&spec.field_name)
        .map(str::to_string)
        .or_else(|| spec.namespace.clone())
        .unwrap_or_default();
    Some(evaluator.summon_attrs_pub(
        &field_base,
        &temporary,
        Some(&spec.field_name),
        spec.namespace.as_deref(),
    ))
}

/// 编译 harness：基值×防御乘区积（`skill_field_value` 返回值原样——含格式串/防御/治疗分支）。
fn base_value_for_spec(
    evaluator: &mut crate::ast_eval::Evaluator<'_, '_>,
    spec: &crate::target_compile::DamageSpec,
) -> f64 {
    let temporary = spec_temporary(spec);
    evaluator
        .skill_field_value_pub(&spec.field_name, spec.namespace.as_deref(), &temporary)
        .unwrap_or(0.0)
}
