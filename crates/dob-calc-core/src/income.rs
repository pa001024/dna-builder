//! 收益试算（`CharBuild.calcIncome/calcEquippedModIncome/calcReplacementModIncome`，
//! `CharBuild.ts:4319-4496`；武器整槽替换 `CharBuildHelper.calcWeaponReplacementIncomes:132-162`）。
//!
//! 口径（注释标 TS 行号锚点）：
//! - 附加口径 `calcIncome`（`4319-4392`）：动态 BUFF 先 `prepareBuff`（`4320-4322`，
//!   刷新 `attr` 表达式再算）+ 零基线→`0` 保护（`4345/4388-4390`，`|mval|<EPS → 0`）。
//!   本移植经“改写后 `CharSettings` 克隆体重建”求值：动态 `attr` 在新上下文装配期
//!   自然刷新（`apply_buff_attr`），等价于 `prepareBuff`；`minusAttr` 的静态值取反
//!   与“移除重算”数学等价（加法池直接抵消；乘法池 `getMinusAttrValue`
//!   `minusAttr.ts:19-28` 的乘法逆元同样恰好抵消），故移除口径统一走重建移除。
//!   唯一已知差异：`minusAttr` 把 `极性` 置空（`LeveledMod.ts:635-643`），不参与极性计数；
//!   真实移除会减少极性计数——`趋向`条件 MOD 的移除收益以真实移除为准（更准）。
//! - 已装槽 `calcEquippedModIncome`（`4417-4452`）：克隆移除指定槽位后重算
//!   （`4424-4446`），`!removedValue → 0`（`4447-4449`）；同律按 `inherit` 重定向
//!   到近战/远程（`4419-4421`）。
//! - 替换 `calcReplacementModIncome`（`4464-4496`）：替换后/当前 `- 1`（`4495`），
//!   当前基线 `|base|<EPS → 0`（`4471`）；槽位越界退化附加口径（`4490`）。
//! - 武器整槽替换（`CharBuildHelper.ts:132-162`）：候选默认等级/精炼（`149` 附近，
//!   `fromData(weapon, undefined, undefined, …)` 即满级/满精）、熔炼判定同步
//!   （`151`，`setForgeEffective(isWeaponCategoryMastered)`——本移植在
//!   `BuildContext::new` 内自动完成）、目标 `0 → 收益 0`（`143-146`）、克隆上执行
//!   （`141`，本移植为重建求值，不碰原配置）。
//! - 团队合计（`targetSides`）：`buff_add` 条目可携原始 `data` 载荷，逐条追加到持有侧
//!   上下文求探针；候选合计 = 基准合计 - 持有侧基准 + 探针值。技能等级三键在克隆上下文
//!   重建等级后求值。
//!
//! 实现口径：内部走 `clone + 重算`（重建 `BuildContext`），不做 delta；
//! API 形状定死为单次调用携全部候选。

use super::config::{CharSettings, ModSlot};
use super::context::{AssistSide, BuildContext};
use super::models::{LeveledBuff, LeveledMod};
use super::record::Record;
use super::tables::BuildTables;
use super::timeline::{calculate_request, EnemyState, RawTimelineData};

/// 浮点零基线阈值（TS `Number.EPSILON`，`CharBuild.ts:4345/4388`）。
pub(crate) const EPS: f64 = f64::EPSILON;

/// 团队合计口径的构筑位（与目标函数卡参与侧同口径）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum IncomeSide {
    Main,
    Assist1,
    Assist2,
}

impl IncomeSide {
    /// 从 JSON 侧名解析（缺省 `main`）。
    pub fn from_json(value: Option<&serde_json::Value>) -> Option<Self> {
        match value.and_then(serde_json::Value::as_str).unwrap_or("main") {
            "" | "main" => Some(Self::Main),
            "assist1" => Some(Self::Assist1),
            "assist2" => Some(Self::Assist2),
            _ => None,
        }
    }

    /// 侧名（错误信息 / 日志用）。
    pub fn label(self) -> &'static str {
        match self {
            Self::Main => "main",
            Self::Assist1 => "assist1",
            Self::Assist2 => "assist2",
        }
    }

    /// 装配该构筑位上下文：主控走 `BuildContext::new`，协战走 peer 装配。
    fn assemble<'a>(
        self,
        tables: &'a BuildTables,
        char_id: i64,
        settings: &CharSettings,
    ) -> Option<Box<BuildContext<'a>>> {
        match self {
            Self::Main => BuildContext::new(tables, char_id, settings).map(Box::new),
            Self::Assist1 => {
                super::context::assemble_assist_side(tables, settings, AssistSide::Assist1, char_id)
            }
            Self::Assist2 => {
                super::context::assemble_assist_side(tables, settings, AssistSide::Assist2, char_id)
            }
        }
    }
}

/// 技能等级三键：命中时团队 BUFF 探针必须重建技能等级。
use crate::buff_level::SKILL_LEVEL_KEYS;

/// 收益比值 `value / base - 1`；分母为零基线时按 0（与 `calc_*` 同口径）。
pub(crate) fn income_gain(value: f64, base: f64) -> f64 {
    if base.abs() < EPS {
        0.0
    } else {
        value / base - 1.0
    }
}

/// 单次目标函数求值（无时间轴的一次性伤害，与收益 target 条目同口径）。
fn one_time_target(context: &mut BuildContext<'_>) -> Result<f64, String> {
    let mut state = EnemyState::fresh(&context.enemy);
    context.calculate_one_time_try(&mut state)
}

/// 解析团队收益的 `buff_add` 条目：`data` 为原始 BUFF 载荷（词缀合成 BUFF 等），
/// 缺省按 `name` 查数据表 BUFF；返回载荷与是否需要重建技能等级。
fn parse_team_buff_item(
    payload: &BuildTables,
    key: &str,
    item: &serde_json::Value,
) -> Result<(LeveledBuff, bool), String> {
    let kind = item
        .get("kind")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    if kind != "buff_add" {
        return Err(format!("团队收益仅支持 buff_add：{key}"));
    }
    let name = item
        .get("name")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    let level = item.get("level").and_then(serde_json::Value::as_f64);
    let coverage = item
        .get("coverage")
        .and_then(serde_json::Value::as_f64)
        .unwrap_or(1.0);
    let raw = match item.get("data") {
        Some(data) => Record::from_value(data),
        None => payload
            .buffs
            .get(name)
            .cloned()
            .ok_or_else(|| format!("未知 BUFF：{name}"))?,
    };
    let mut buff = LeveledBuff::new(raw, level);
    buff.coverage = coverage;
    buff.update_properties();
    let refresh_levels = SKILL_LEVEL_KEYS
        .iter()
        .any(|key| buff.props.contains_key(*key));
    Ok((buff, refresh_levels))
}

/// 团队合计口径的 BUFF 收益结果
pub struct TeamBuffIncomeResult {
    pub base: f64,
    pub incomes: Vec<(String, f64)>,
    pub errors: Vec<(String, String)>,
}

/// 团队合计口径的 BUFF 收益：基准 = 参与侧合计；候选 = 持有侧追加 BUFF 后的参与侧合计。
/// `targetSides` 非空时由 `dobcc_income` 走此分支；持有侧不在参与侧内时收益恒为 0。
pub fn compute_team_buff_incomes(
    tables: &BuildTables,
    raw: &serde_json::Value,
) -> Result<TeamBuffIncomeResult, String> {
    let base = raw
        .get("base")
        .ok_or_else(|| "团队收益缺少 base".to_string())?;
    let char_id = base
        .get("charId")
        .and_then(crate::config::json_id)
        .ok_or_else(|| "团队收益缺少 charId".to_string())?;
    let settings = base
        .get("settings")
        .map(CharSettings::from_json)
        .unwrap_or_default();
    let mut sides = Vec::new();
    for value in raw
        .get("targetSides")
        .and_then(serde_json::Value::as_array)
        .into_iter()
        .flatten()
    {
        let side = IncomeSide::from_json(Some(value)).ok_or_else(|| "未知参与侧".to_string())?;
        if !sides.contains(&side) {
            sides.push(side);
        }
    }
    if sides.is_empty() {
        return Err("团队收益缺少参与侧".to_string());
    }
    let items = raw
        .get("items")
        .and_then(serde_json::Value::as_array)
        .map(Vec::as_slice)
        .unwrap_or_default();
    // 参与侧上下文各装配一次（持有侧逐候选探针复用）；基准合计只求一次。
    let mut contexts: Vec<(IncomeSide, Box<BuildContext<'_>>, f64)> =
        Vec::with_capacity(sides.len());
    let mut base_total = 0.0;
    for side in &sides {
        let mut context = side
            .assemble(tables, char_id, &settings)
            .ok_or_else(|| format!("参与侧 {} 装配失败", side.label()))?;
        let value = one_time_target(&mut context)
            .map_err(|error| format!("参与侧 {} 求值失败：{error}", side.label()))?;
        if !value.is_finite() {
            return Err(format!("参与侧 {} 求值非有限", side.label()));
        }
        base_total += value;
        contexts.push((*side, context, value));
    }
    if !base_total.is_finite() {
        return Err("基准合计非有限".to_string());
    }
    let mut incomes = Vec::with_capacity(items.len());
    let mut errors = Vec::new();
    for item in items {
        let key = item
            .get("key")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .to_string();
        let Some(side) = IncomeSide::from_json(item.get("side")) else {
            errors.push((key, "未知构筑位".to_string()));
            continue;
        };
        let Some(index) = contexts.iter().position(|(entry, _, _)| *entry == side) else {
            // 持有侧不在参与侧内：该侧不进入目标函数卡合计，收益恒为 0
            incomes.push((key, 0.0));
            continue;
        };
        let (buff, refresh_levels) = match parse_team_buff_item(tables, &key, item) {
            Ok(parsed) => parsed,
            Err(error) => {
                errors.push((key, error));
                continue;
            }
        };
        let (_, context, owner_base) = &mut contexts[index];
        let probed = if refresh_levels {
            // 技能等级三键：克隆上下文追加 BUFF 后重建技能等级 / 同律武器再求值，
            // 原持有侧上下文不参与探针回滚，后续条目仍从装配初值出发。
            let mut probe = context.clone();
            probe.push_buff_to_slots(buff);
            probe.refresh_skill_levels();
            one_time_target(&mut probe)
        } else {
            context.with_buff_probe(buff, one_time_target)
        };
        match probed {
            Ok(value) if value.is_finite() => {
                let total = base_total - *owner_base + value;
                incomes.push((key, income_gain(total, base_total)));
            }
            Ok(_) => errors.push((key, "候选求值非有限".to_string())),
            Err(error) => errors.push((key, error)),
        }
    }
    Ok(TeamBuffIncomeResult {
        base: base_total,
        incomes,
        errors,
    })
}

/// MOD 槽位键（`CharBuild.ts:5535 ModTypeKey`）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ModSlotKey {
    Char,
    Melee,
    Ranged,
    Skill,
}

impl ModSlotKey {
    /// 同律按 `inherit` 重定向到近战/远程（`CharBuild.ts:4419-4421/4466-4468`）。
    pub fn resolve(self, skill_inherit: Option<&str>) -> Self {
        match (self, skill_inherit) {
            (Self::Skill, Some("melee")) => Self::Melee,
            (Self::Skill, Some("ranged")) => Self::Ranged,
            _ => self,
        }
    }

    /// 从 TS 槽位键名解析（`charMods/meleeMods/rangedMods/skillMods` 及其 `Mods` 后缀缺省形态）。
    pub fn from_json_value(value: &serde_json::Value) -> Option<Self> {
        match value.as_str()? {
            "charMods" | "char" | "角色" => Some(Self::Char),
            "meleeMods" | "melee" | "近战" => Some(Self::Melee),
            "rangedMods" | "ranged" | "远程" => Some(Self::Ranged),
            "skillMods" | "skill" | "同律" | "skillWeaponMods" => Some(Self::Skill),
            _ => None,
        }
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Self::Char => "charMods",
            Self::Melee => "meleeMods",
            Self::Ranged => "rangedMods",
            Self::Skill => "skillMods",
        }
    }

    /// 变体槽位下标（`config.rs: active_slots` 口径：0/1/2/3）。
    pub fn index(self) -> usize {
        match self {
            Self::Char => 0,
            Self::Melee => 1,
            Self::Ranged => 2,
            Self::Skill => 3,
        }
    }
}

/// 候选 MOD 的 `类型` → 槽位键（`calcIncome` 追加口径）。
pub fn mod_slot_key(kind: &str) -> ModSlotKey {
    if kind == "角色" {
        ModSlotKey::Char
    } else if kind == "近战" {
        ModSlotKey::Melee
    } else if kind == "远程" {
        ModSlotKey::Ranged
    } else if kind.starts_with("同律") {
        ModSlotKey::Skill
    } else {
        // 未知类型：落角色槽（TS `tempMod` 同样全局生效，见文件头注释）。
        ModSlotKey::Char
    }
}

/// 特效等级键的 id 部分（`m:<id>` / `w:<id>` 的 id 格式化；autobuild 复用）。
pub fn income_effect_key(id: i64) -> String {
    id.to_string()
}

/// 槽位数组可变引用（变体感知：命中激活变体 B/C，否则回落配置 A）。
fn slot_vec_mut(settings: &mut CharSettings, key: ModSlotKey) -> &mut Vec<ModSlot> {
    settings.active_slots_mut(key.index())
}

/// 写入特效等级覆盖（`m:<id>` / `w:<id>`，`config.rs: effect_config`）。
pub(crate) fn set_effect_level(settings: &mut CharSettings, prefix: &str, id: i64, level: f64) {
    let key = format!("{prefix}:{id}");
    if let Some(entry) = settings
        .effect_config
        .iter_mut()
        .find(|(name, _)| *name == key)
    {
        entry.1 = level;
    } else {
        settings.effect_config.push((key, level));
    }
}

/// 按 `类型` 把候选 MOD 追加到对应槽位（首个空槽，无空槽则追加到末尾；
/// TS `calcIncome` 的 `tempMod` 不占槽位但照样生效——重建口径下追加等价）。
fn push_mod_to_slot(
    settings: &mut CharSettings,
    kind: &str,
    id: i64,
    level: f64,
    buff_level: Option<f64>,
) {
    let key = mod_slot_key(kind);
    if let Some(buff_level) = buff_level {
        set_effect_level(settings, "m", id, buff_level);
    }
    let slots = slot_vec_mut(settings, key);
    if let Some(slot) = slots.iter_mut().find(|slot| slot.is_none()) {
        *slot = Some((id, level));
    } else {
        slots.push(Some((id, level)));
    }
}

/// 顶层求值（`calculate`，含时间轴分发；`timeline` 来自调用方 `BuildRequest.timeline`）。
pub fn build_value(
    tables: &BuildTables,
    char_id: i64,
    settings: &CharSettings,
    timeline: Option<&RawTimelineData>,
) -> f64 {
    calculate_request(
        tables,
        &super::evaluate::BuildRequest {
            char_id,
            settings: settings.clone(),
            panels: None,
            seed: None,
            timeline: timeline.cloned(),
        },
    )
}

/// 带 BUFF 排除集的顶层求值：收益计算的移除口径用（`calc_equipped_buff_income`）。
///
/// 与 `build_value` 唯一差别是装配期剔除（潜质 / 魔灵 / 派生 / 合成来源）；常规 BUFF
/// 仍由调用方在 settings 克隆上剔除，两处叠加与上游过滤口径一致。
fn build_value_excluding(
    tables: &BuildTables,
    char_id: i64,
    settings: &CharSettings,
    excluded: &[crate::buff_exclusion::BuffExclusion],
    timeline: Option<&RawTimelineData>,
) -> f64 {
    super::timeline::calculate_with_settings_excluding(
        tables, char_id, settings, excluded, timeline,
    )
}

/// 附加口径：候选 MOD 追加后的收益（`CharBuild.ts:4319-4392 calcIncome` 附加分支）。
///
/// `base` 缺省现算；当前总伤害 `|base|<EPS → 0`（`4388-4390`）。
pub fn calc_income_mod(
    tables: &BuildTables,
    char_id: i64,
    settings: &CharSettings,
    candidate: &LeveledMod,
    timeline: Option<&RawTimelineData>,
    base: Option<f64>,
) -> f64 {
    let base = base.unwrap_or_else(|| build_value(tables, char_id, settings, timeline));
    if base.abs() < EPS {
        return 0.0;
    }
    let mut owned = settings.clone();
    push_mod_to_slot(
        &mut owned,
        &candidate.kind,
        candidate.id,
        candidate.level,
        candidate.buff.as_ref().map(|buff| buff.level),
    );
    let value = build_value(tables, char_id, &owned, timeline);
    value / base - 1.0
}

/// 附加口径：候选 BUFF 追加后的收益（`calcIncome` BUFF 分支，`4371-4381`）。
///
/// 动态 `attr` BUFF 在新上下文装配期自然刷新，等价于 `prepareBuff`（`4320-4322`）。
pub fn calc_income_buff(
    tables: &BuildTables,
    char_id: i64,
    settings: &CharSettings,
    buff: &LeveledBuff,
    timeline: Option<&RawTimelineData>,
    base: Option<f64>,
) -> f64 {
    let base = base.unwrap_or_else(|| build_value(tables, char_id, settings, timeline));
    if base.abs() < EPS {
        return 0.0;
    }
    let mut owned = settings.clone();
    // 收益口径直接向已装配构筑追加 BUFF：跳过工厂期的手动来源过滤
    owned.bypass_buff_filters = true;
    owned
        .buffs
        .push((buff.name.clone(), buff.level, Some(buff.coverage)));
    let value = build_value(tables, char_id, &owned, timeline);
    value / base - 1.0
}

/// 已装备 BUFF 的边际收益：移除同名 BUFF 后重算（`calcEquippedBuffIncome:4399-4407`）。
///
/// 覆盖动态 `attr` BUFF 的移除路径（`4432-433` 分流到此）与 `code` 复合 BUFF
/// 双槽移除（`4428-4429`，重建口径下 `settings.buffs` 即双槽之源）。
/// 潜质（`魔灵潜质:<名>`，settings.traits）与魔灵被动/主动（settings.pet_id 派生）在
/// settings.buffs 里没有对应条目：只 `retain` 会静默无操作、收益恒为 0
/// （如潜质「激进/振奋」），故额外经装配排除集剔除（`BuildContext::new_excluding`），
/// 与上游 clone 后过滤合并 BUFF 表逐位一致。` |without|<EPS → 0`（`4405`）。
/// `source` 提供时按「名称 + 结构化来源身份」精确移除（派生 BUFF 同名多来源互不牵连，
/// 对应上游 `calcEquippedBuffIncome` 的 `source` 参数）；此时手动 settings 条目不按名剔除——
/// 手动条目没有结构化来源，精确口径不应牵连它们。缺省维持按名整体移除。
pub fn calc_equipped_buff_income(
    tables: &BuildTables,
    char_id: i64,
    settings: &CharSettings,
    buff_name: &str,
    source: Option<&serde_json::Value>,
    timeline: Option<&RawTimelineData>,
    base: Option<f64>,
) -> f64 {
    let base = base.unwrap_or_else(|| build_value(tables, char_id, settings, timeline));
    let source_identity = crate::buff_exclusion::SourceIdentity::parse(source);
    let mut owned = settings.clone();
    if source_identity.is_none() {
        owned.buffs.retain(|(name, _, _)| name != buff_name);
    }
    let excluded = [crate::buff_exclusion::BuffExclusion {
        name: buff_name.to_string(),
        source: source_identity,
    }];
    let without = build_value_excluding(tables, char_id, &owned, &excluded, timeline);
    if without.abs() < EPS {
        return 0.0;
    }
    base / without - 1.0
}

/// 特效等级收益：按 `m:<id>` / `w:<id>` 改写特效等级后重建求值。
///
/// 特效属性挂在 MOD / 武器实例上（`tables.mods[id].effect`），不在 `settings.buffs` 里，
/// `buff_add` / `buff_remove` 的按名查询覆盖不到，只能走特效等级键。
/// `level == 0` 为移除口径（`base/without - 1`，`|without|<EPS → 0`），
/// 否则为附加口径（`value/base - 1`，`|base|<EPS → 0`）。
pub fn calc_effect_income(
    tables: &BuildTables,
    char_id: i64,
    settings: &CharSettings,
    prefix: &str,
    id: i64,
    level: f64,
    timeline: Option<&RawTimelineData>,
    base: Option<f64>,
) -> f64 {
    let base = base.unwrap_or_else(|| build_value(tables, char_id, settings, timeline));
    let mut owned = settings.clone();
    set_effect_level(&mut owned, prefix, id, level);
    let value = build_value(tables, char_id, &owned, timeline);
    if level == 0.0 {
        if value.abs() < EPS {
            return 0.0;
        }
        base / value - 1.0
    } else if base.abs() < EPS {
        0.0
    } else {
        value / base - 1.0
    }
}

/// 已装备 MOD 的边际收益：移除指定槽位后重算（`calcEquippedModIncome:4417-4452`）。
///
/// 同律按 `inherit` 重定向（`4419-4421`）；未知槽位键返回 `0`（`4442-4443`）；
/// `!removedValue → 0`（`4447-4449`）。槽位越界返回 `0`
/// （TS 对越界数组写 `null` 等价无操作，收益为 `0`）。
/// 参数按 TS `calcEquippedModIncome:4417-4452` 调用形逐项展开（8 项对齐上游签名，
/// 打包反而失配）；`too_many_arguments` 系对签需要。
#[allow(clippy::too_many_arguments)]
pub fn calc_equipped_mod_income(
    tables: &BuildTables,
    char_id: i64,
    settings: &CharSettings,
    skill_inherit: Option<&str>,
    key: ModSlotKey,
    index: usize,
    timeline: Option<&RawTimelineData>,
    base: Option<f64>,
) -> f64 {
    let key = key.resolve(skill_inherit);
    let base = base.unwrap_or_else(|| build_value(tables, char_id, settings, timeline));
    let mut owned = settings.clone();
    let slots = slot_vec_mut(&mut owned, key);
    let Some(slot) = slots.get_mut(index) else {
        return 0.0;
    };
    if slot.is_none() {
        return 0.0;
    }
    *slot = None;
    let removed = build_value(tables, char_id, &owned, timeline);
    if removed == 0.0 {
        return 0.0;
    }
    base / removed - 1.0
}

/// 候选 MOD 替换指定槽位后的收益（`calcReplacementModIncome:4464-4496`）。
///
/// `|base|<EPS → 0`（`4471`）；槽位越界退化附加口径（`4490`）。
/// 参数按 TS `calcReplacementModIncome:4464-4496` 调用形逐项展开（9 项对齐上游签名，
/// 打包反而失配）；`too_many_arguments` 系对签需要。
#[allow(clippy::too_many_arguments)]
pub fn calc_replacement_mod_income(
    tables: &BuildTables,
    char_id: i64,
    settings: &CharSettings,
    skill_inherit: Option<&str>,
    key: ModSlotKey,
    index: usize,
    candidate: &LeveledMod,
    timeline: Option<&RawTimelineData>,
    base: Option<f64>,
) -> f64 {
    let base = base.unwrap_or_else(|| build_value(tables, char_id, settings, timeline));
    if base.abs() < EPS {
        return 0.0;
    }
    let key = key.resolve(skill_inherit);
    let mut owned = settings.clone();
    {
        let slots = slot_vec_mut(&mut owned, key);
        if index >= slots.len() {
            // 越界退化附加口径（`4490`）。
            return calc_income_mod(tables, char_id, settings, candidate, timeline, Some(base));
        }
        slots[index] = Some((candidate.id, candidate.level));
    }
    if let Some(buff_level) = candidate.buff.as_ref().map(|buff| buff.level) {
        set_effect_level(&mut owned, "m", candidate.id, buff_level);
    }
    let value = build_value(tables, char_id, &owned, timeline);
    value / base - 1.0
}

/// 武器候选（整槽替换收益的输入；等级/精炼缺省最大值，见 `CharBuildHelper.ts:126`）。
#[derive(Debug, Clone)]
pub struct WeaponCandidate {
    pub id: i64,
    pub level: f64,
    pub refine: f64,
    pub effect_level: Option<f64>,
}

impl WeaponCandidate {
    /// 默认满级/满精（候选列表既有语义：默认最大值）。
    pub fn maxed(id: i64) -> Self {
        Self {
            id,
            level: 80.0,
            refine: 5.0,
            effect_level: None,
        }
    }
}

/// 候选武器逐把替换进对应槽位后的收益（`CharBuildHelper.calcWeaponReplacementIncomes:132-162`）。
///
/// 按武器记录 `类型[0]` 定槽位（近战/远程）；未知武器 id 的收益为 `0`；
/// 当前总伤害为 `0` 时全部返回 `0`（`143-146`）；全程重建求值，不改原配置（`141`）。
/// 熔炼判定同步由 `BuildContext::new` 按精通自动完成（`151`）。
pub fn calc_weapon_replacement_incomes(
    tables: &BuildTables,
    char_id: i64,
    settings: &CharSettings,
    candidates: &[WeaponCandidate],
    timeline: Option<&RawTimelineData>,
) -> Vec<(i64, f64)> {
    if candidates.is_empty() {
        return Vec::new();
    }
    let current = build_value(tables, char_id, settings, timeline);
    if current == 0.0 {
        return candidates.iter().map(|item| (item.id, 0.0)).collect();
    }
    candidates
        .iter()
        .map(|candidate| {
            let Some(source) = tables.weapons.get(&candidate.id) else {
                return (candidate.id, 0.0);
            };
            let is_melee = source.data.text_eq("类型", "近战");
            let mut owned = settings.clone();
            if is_melee {
                owned.melee_weapon = candidate.id;
                owned.melee_weapon_level = candidate.level;
                owned.melee_weapon_refine = candidate.refine;
            } else {
                owned.ranged_weapon = candidate.id;
                owned.ranged_weapon_level = candidate.level;
                owned.ranged_weapon_refine = candidate.refine;
            }
            if let Some(effect_level) = candidate.effect_level {
                set_effect_level(&mut owned, "w", candidate.id, effect_level);
            }
            let value = build_value(tables, char_id, &owned, timeline);
            (candidate.id, value / current - 1.0)
        })
        .collect()
}

impl<'a> BuildContext<'a> {
    /// 当前 `BuildRequest.timeline` 对应的顶层值（含时间轴分发，供收益基线用）。
    fn income_base(&self, timeline: Option<&RawTimelineData>) -> f64 {
        build_value(self.tables, self.char.id, &self.settings, timeline)
    }

    /// 当前同律继承槽位（`melee` / `ranged`），供槽位重定向用。
    fn income_inherit(&self) -> Option<&str> {
        self.skill_weapon
            .as_ref()
            .and_then(|weapon| weapon.inherit.as_deref())
    }

    /// 附加口径：候选 MOD 追加收益（`calcIncome` MOD 分支）。
    pub fn calc_income_mod(
        &self,
        candidate: &LeveledMod,
        timeline: Option<&RawTimelineData>,
        base: Option<f64>,
    ) -> f64 {
        let base = base.unwrap_or_else(|| self.income_base(timeline));
        calc_income_mod(
            self.tables,
            self.char.id,
            &self.settings,
            candidate,
            timeline,
            Some(base),
        )
    }

    /// 附加口径：候选 BUFF 追加收益（`calcIncome` BUFF 分支）。
    pub fn calc_income_buff(
        &self,
        buff: &LeveledBuff,
        timeline: Option<&RawTimelineData>,
        base: Option<f64>,
    ) -> f64 {
        let base = base.unwrap_or_else(|| self.income_base(timeline));
        calc_income_buff(
            self.tables,
            self.char.id,
            &self.settings,
            buff,
            timeline,
            Some(base),
        )
    }

    /// 已装备 BUFF 边际收益（`calcEquippedBuffIncome`）。
    pub fn calc_equipped_buff_income(
        &self,
        buff_name: &str,
        timeline: Option<&RawTimelineData>,
        base: Option<f64>,
    ) -> f64 {
        let base = base.unwrap_or_else(|| self.income_base(timeline));
        calc_equipped_buff_income(
            self.tables,
            self.char.id,
            &self.settings,
            buff_name,
            None,
            timeline,
            Some(base),
        )
    }

    /// 已装备 MOD 边际收益（`calcEquippedModIncome`）。
    pub fn calc_equipped_mod_income(
        &self,
        key: ModSlotKey,
        index: usize,
        timeline: Option<&RawTimelineData>,
        base: Option<f64>,
    ) -> f64 {
        let inherit = self.income_inherit().map(str::to_string);
        let base = base.unwrap_or_else(|| self.income_base(timeline));
        calc_equipped_mod_income(
            self.tables,
            self.char.id,
            &self.settings,
            inherit.as_deref(),
            key,
            index,
            timeline,
            Some(base),
        )
    }

    /// 替换口径收益（`calcReplacementModIncome`）。
    pub fn calc_replacement_mod_income(
        &self,
        key: ModSlotKey,
        index: usize,
        candidate: &LeveledMod,
        timeline: Option<&RawTimelineData>,
        base: Option<f64>,
    ) -> f64 {
        let inherit = self.income_inherit().map(str::to_string);
        let base = base.unwrap_or_else(|| self.income_base(timeline));
        calc_replacement_mod_income(
            self.tables,
            self.char.id,
            &self.settings,
            inherit.as_deref(),
            key,
            index,
            candidate,
            timeline,
            Some(base),
        )
    }

    /// 武器整槽替换收益（`calcWeaponReplacementIncomes`）。
    pub fn calc_weapon_replacement_incomes(
        &self,
        candidates: &[WeaponCandidate],
        timeline: Option<&RawTimelineData>,
    ) -> Vec<(i64, f64)> {
        calc_weapon_replacement_incomes(
            self.tables,
            self.char.id,
            &self.settings,
            candidates,
            timeline,
        )
    }
}
