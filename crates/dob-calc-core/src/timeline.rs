//! 时间轴执行（`calculate` / `calculateOneTime`）+ 输入形状（`RawTimelineData`）。
//! 移植约束：`BuildContext` 虽已派生 `Clone`（供自动配装增量探查），但时间轴事件语义是
//! 「从 base 配置出发、每事件独立叠加 BUFF 后求值」，增量 `apply_buffs` 需回滚语义且缺
//! 回归抓手（`parity_timeline` 不跑求值），故仍按“改写后 `CharSettings` 克隆体重建
//! `BuildContext`”求值（`clone().applyBuffs` 的等价实现）；敌人当前血量状态
//! （`currentHP/currentShield`）由 [`EnemyState`] 在本文件内显式携带，不进 `BuildContext`。

use std::collections::HashSet;

use serde::Deserialize;

use crate::context::{BuildContext, WeaponRef};
use crate::evaluate::BuildRequest;
use crate::models::LeveledBuff;
use crate::tables::BuildTables;

/// 时间轴单个条目；字段名是数据协议的短键（`i/n/t/d/l`）。
#[derive(Debug, Clone, Default, Deserialize)]
pub struct TimelineItem {
    /// 轨道号。
    pub i: f64,
    /// 条目名：技能事件为技能/武器名，BUFF 事件为 BUFF 名。
    pub n: String,
    /// 开始时间（秒）。
    pub t: f64,
    /// 持续时间（秒）。
    #[serde(default)]
    pub d: f64,
    /// BUFF 等级（有值即 BUFF 事件，无值即技能事件）。
    pub l: Option<f64>,
}

/// 时间轴输入。
#[derive(Debug, Clone, Default, Deserialize)]
pub struct RawTimelineData {
    pub name: String,
    #[serde(default)]
    pub tracks: Vec<String>,
    #[serde(default)]
    pub items: Vec<TimelineItem>,
    /// 血量曲线 `[时间, 血量值][]`。
    pub hp: Option<Vec<(f64, f64)>>,
}

/// 敌人当前血量状态（`LeveledMonster.currentHP/currentShield` 的显式携带版）。
#[derive(Debug, Clone, Copy)]
pub struct EnemyState {
    pub hp: f64,
    pub shield: f64,
}

impl EnemyState {
    /// 满血（`LeveledMonster.resetHP:335-338`：`currentHP = hp; currentShield = es || 0`）。
    pub fn fresh(enemy: &super::models::LeveledMonster) -> Self {
        Self {
            hp: enemy.hp,
            shield: enemy.shield.unwrap_or(0.0),
        }
    }
}

/// 按当前配置构造 BUFF 实例（`CharBuildHelper.ts: createBuffFromSettings:192-198`）。
/// `自定义BUFF` 从配置的 `custom_buff` 现拼；其余按名查表，查不到返回 `None`
/// （时间轴水合时调用方转错误，见 `hydrate_timeline_buffs`）。
fn buff_from_settings(
    context: &BuildContext<'_>,
    name: &str,
    level: f64,
    coverage: f64,
) -> Option<LeveledBuff> {
    if name == "自定义BUFF" {
        let mut buff = LeveledBuff::new(
            super::models::custom_buff_record(&context.settings.custom_buff),
            Some(level),
        );
        if coverage != 1.0 {
            buff.coverage = coverage;
            buff.update_properties();
        }
        return Some(buff);
    }
    let raw = context.tables.buffs.get(name)?.clone();
    let templates = &context.tables.templates;
    let buff_name = name.to_string();
    Some(
        templates.buff_cached(&buff_name, Some(level), None, Some(coverage), || {
            let mut buff = LeveledBuff::new(raw, Some(level));
            if coverage != 1.0 {
                buff.coverage = coverage;
                buff.update_properties();
            }
            buff
        }),
    )
}

/// 预构建时间线 BUFF 实例（`CharBuildHelper.ts: hydrateCharBuildTimeline:207-216`）。
/// 有 `lv` 的条目按 `(name, lv)` 查 BUFF 表补实例；查不到返回 `Err(缺少名)`
/// 无 `lv` 的技能事件不补实例。调用方在装配后、对 `calculate` 前执行一次。
pub fn hydrate_timeline_buffs(
    context: &BuildContext<'_>,
    raw: &RawTimelineData,
) -> Result<Vec<Option<LeveledBuff>>, String> {
    raw.items
        .iter()
        .map(|item| match item.l {
            Some(level) => buff_from_settings(context, &item.n, level, 1.0)
                .map(Some)
                .ok_or_else(|| format!("时间线 BUFF \"{}\" 缺少预构建实例", item.n)),
            None => Ok(None),
        })
        .collect()
}

/// 按时间在 HP 曲线上线性插值（`CharBuild.ts:4129-4155 getHpPercentAtTime`）。
/// 空曲线返回 `0`；早于首点取首值，晚于末点取末值，区间内线性插值。
fn hp_percent_at_time(time: f64, hp_data: &[(f64, f64)]) -> f64 {
    if hp_data.is_empty() {
        return 0.0;
    }
    if time <= hp_data[0].0 {
        return hp_data[0].1;
    }
    if time >= hp_data[hp_data.len() - 1].0 {
        return hp_data[hp_data.len() - 1].1;
    }
    for window in hp_data.windows(2) {
        let (time1, hp1) = window[0];
        let (time2, hp2) = window[1];
        if time >= time1 && time <= time2 {
            if time2 == time1 {
                return hp1;
            }
            let ratio = (time - time1) / (time2 - time1);
            return hp1 + (hp2 - hp1) * ratio;
        }
    }
    0.0
}

/// 求一次目标函数（无状态；`calculateTargetFunction` 的取值部分）。
fn target_value_of(context: &mut BuildContext<'_>) -> f64 {
    target_value_try_of(context).unwrap_or(0.0)
}

/// 求一次目标函数（错误透出变体）：表达式解析 / 求值错误原样返回。
fn target_value_try_of(context: &mut BuildContext<'_>) -> Result<f64, String> {
    let target_function = if context.settings.target_function.is_empty() {
        "伤害".to_string()
    } else {
        context.settings.target_function.clone()
    };
    // 探针逐位复用：装配输入与扫描基准逐位一致时伤害链结果逐位一致，
    // 跳过整轮解释求值（自动构筑扫描里写入无关键的候选占大头）。
    if let Some(value) = context.try_reuse_probe_value(&target_function) {
        return Ok(value);
    }
    // 编译目标程序：编译/供值任一环节失败回退解释器（oracle 模式内嵌逐位对照）
    if let Some(value) = context.try_compiled_target(&target_function) {
        return Ok(value);
    }
    let mut evaluator = super::ast_eval::Evaluator::new(context);
    evaluator.evaluate(&target_function)
}

impl<'a> BuildContext<'a> {
    /// 把 BUFF 加入对应生效槽位（`CharBuild.ts:4295-4298 pushBuffToSlots`）。
    /// 实例只存一份进 `buffs` 尾部；含 `code` 的追加下标进 `dynamic_buffs`。
    /// 普通槽位成员判定见 `in_plain_slot`（无 `code` 或含普通属性）。
    pub fn push_buff_to_slots(&mut self, buff: LeveledBuff) {
        crate::prof::incr("bump::push_buff");
        self.memo.bump();
        self.invalidate_derived();
        // 结构世代推进：buff 集变化改变 plan 模板需求（装配数进结构指纹）——
        // `v2_fingerprint_cached` 按世代键控，不推进会沿旧指纹复用模板，
        // 追加的真实 BUFF 落在模板覆盖外静默丢贡献。
        self.structure_version = self.structure_version.wrapping_add(1);
        let has_code = buff.code.is_some();
        // 新增 BUFF 的生效标记：`禁用` 命中任一已装备 MOD 时失效
        let active = !self.buff_disabled_by_mods(&buff);
        self.buffs.push(buff);
        self.buff_active.push(active);
        if has_code {
            self.dynamic_buffs.push(self.buffs.len() - 1);
        }
    }

    /// 时间轴 BUFF 附加（`CharBuild.ts:4263-4280 applyBuffs`）。
    /// 已在场的同名 BUFF 等级 `+1`（时间线 BUFF 与技能自带 BUFF 同名时按等级相加）。
    /// `set_level` 钳 `lx..mx`）；新 BUFF 按槽位入列后重建来源表与技能字段。
    /// 派生缓存（条件增量 + 技能字段表）经 `invalidate_derived` 失效，
    /// 末尾 `refresh_skill_fields` 按新状态重填（`calculate_with_timeline` 逐事件重建上下文即此口径）。
    pub fn apply_buffs(&mut self, buffs: &[LeveledBuff]) {
        let incoming: HashSet<&str> = buffs.iter().map(|buff| buff.name.as_str()).collect();
        for buff in self.buffs.iter_mut() {
            if incoming.contains(buff.name.as_str()) {
                buff.set_level(buff.level + 1.0);
            }
        }
        for buff in buffs {
            if self.buffs.iter().any(|item| item.name == buff.name) {
                continue;
            }
            self.push_buff_to_slots(buff.clone());
        }
        self.source_table = self.build_source_table();
        crate::prof::incr("bump::apply_buffs");
        self.memo.bump_with_source();
        self.refresh_skill_fields();
    }

    /// 求一次目标函数（无状态；供 `calculate_one_time` / 事件伤害共用）。
    pub fn target_value(&mut self) -> f64 {
        target_value_of(self)
    }

    /// 单次目标函数求值 + 护盾/血量状态机（`CharBuild.ts:4069-4094 calculateOneTime`）。
    /// `final <= 0` 返回 `0`；护盾 `> 0` 时先扣护盾，破盾那一击的返回值含清零前的盾伤，
    /// 溢出部分按二次求值 `radio = after / final` 折算生命伤害。每次调用推进 `state`。
    pub fn calculate_one_time(&mut self, state: &mut EnemyState) -> f64 {
        self.calculate_one_time_try(state).unwrap_or(0.0)
    }

    /// 单次目标函数求值（错误透出变体）：目标函数表达式错误原样返回，状态机口径同 `calculate_one_time`。
    pub fn calculate_one_time_try(&mut self, state: &mut EnemyState) -> Result<f64, String> {
        let final_value = target_value_try_of(self)?;
        if final_value <= 0.0 {
            return Ok(0.0);
        }
        if state.shield > 0.0 {
            if final_value >= state.shield {
                let (shield_damage, overflow) =
                    crate::damage_truth::split_shield_damage(final_value, state.shield);
                state.shield = 0.0;
                let after = target_value_try_of(self)?;
                let radio = if final_value > 0.0 {
                    after / final_value
                } else {
                    0.0
                };
                let hp_damage = overflow * radio;
                state.hp -= hp_damage;
                Ok(shield_damage + hp_damage)
            } else {
                state.shield -= final_value;
                Ok(final_value)
            }
        } else {
            state.hp -= final_value;
            Ok(final_value)
        }
    }

    /// 时间轴主计算（`CharBuild.ts:4100-4200 calculate`）。
    /// 事件顺序 = 数组序；BUFF 采样按 `(time, track)` 轨道区间
    /// （`track <= buff.track < 下一技能轨道`，起止含端点，`4120-4126`）；
    /// HP 按曲线线性插值（无曲线不改 `hpPercent`，`4161-4163`）；
    /// 每事件重建上下文（`clone().applyBuffs` 等价，`4166`）后走
    /// `event_damage`（目标函数 + 召唤次数 + 弹匣装填折算）累加；
    /// `timelineDPS` 为真时按总时长折算（总时长 `0 → 0`，除零保护，`4196-4198`）。
    /// 入口先满血（`enemy.resetHP`，`4101`）。
    pub fn calculate_with_timeline(&mut self, timeline: &RawTimelineData) -> f64 {
        self.calculate_with_timeline_impl(timeline, false)
            .unwrap_or(0.0)
    }

    /// 时间轴主计算（错误透出变体）：水合失败 / 事件装配失败 / 表达式错误都透出；
    /// 事件一旦失败整体求值失败（更接近 TS `calculate` 的抛错语义）。
    pub fn calculate_with_timeline_try(
        &mut self,
        timeline: &RawTimelineData,
    ) -> Result<f64, String> {
        self.calculate_with_timeline_impl(timeline, true)
    }

    /// 时间轴主计算共享实现：strict 时水合 / 装配 / 表达式错误透出（求值即败）；
    /// 宽松模式跳过装配失败的事件、事件求值错误归零（历史 calculate 口径）。
    fn calculate_with_timeline_impl(
        &mut self,
        timeline: &RawTimelineData,
        strict: bool,
    ) -> Result<f64, String> {
        let hydrated = hydrate_timeline_buffs(self, timeline)?;
        let mut buff_items: Vec<(&TimelineItem, LeveledBuff)> = Vec::new();
        let mut skill_indices: Vec<usize> = Vec::new();
        for (index, item) in timeline.items.iter().enumerate() {
            if item.l.is_some() {
                if let Some(Some(buff)) = hydrated.get(index).map(|slot| slot.as_ref()) {
                    buff_items.push((item, buff.clone()));
                }
            } else {
                skill_indices.push(index);
            }
        }
        let skill_layer_keys: Vec<f64> = {
            let mut keys: Vec<f64> = skill_indices
                .iter()
                .map(|index| timeline.items[*index].i)
                .collect();
            keys.sort_by(|a, b| a.partial_cmp(b).unwrap_or(std::cmp::Ordering::Equal));
            keys.dedup_by(|a, b| *a == *b);
            keys
        };

        let mut state = EnemyState::fresh(&self.enemy);
        let mut total = 0.0;
        let hp_curve: Vec<(f64, f64)> = timeline.hp.clone().unwrap_or_default();
        let mut owned_settings = self.settings.clone();
        let base_buffs = self.settings.buffs.clone();
        let base_name = self.settings.base_name.clone();
        let base_hp = self.settings.hp_percent;
        for index in skill_indices {
            let item = &timeline.items[index];
            let max_track = skill_layer_keys
                .iter()
                .copied()
                .find(|key| *key > item.i)
                .unwrap_or(f64::INFINITY);
            let active: Vec<LeveledBuff> = buff_items
                .iter()
                .filter(|(buff_item, _)| {
                    buff_item.t <= item.t
                        && item.t <= buff_item.t + buff_item.d
                        && buff_item.i >= item.i
                        && buff_item.i < max_track
                })
                .map(|(_, buff)| buff.clone())
                .collect();
            owned_settings.buffs.clone_from(&base_buffs);
            owned_settings.base_name.clone_from(&base_name);
            owned_settings.hp_percent = base_hp;
            if !hp_curve.is_empty() {
                owned_settings.hp_percent = hp_percent_at_time(item.t, &hp_curve);
            }
            owned_settings.base_name = item.n.clone();
            for buff in &active {
                if let Some(entry) = owned_settings
                    .buffs
                    .iter_mut()
                    .find(|entry| entry.0 == buff.name)
                {
                    entry.1 += 1.0;
                } else {
                    owned_settings
                        .buffs
                        .push((buff.name.clone(), buff.level, Some(buff.coverage)));
                }
            }
            let Some(mut owned) = BuildContext::new_excluding(
                self.tables,
                self.char.id,
                &owned_settings,
                &self.excluded_buffs,
            ) else {
                if strict {
                    return Err(format!("时间轴事件 \"{}\" 装配失败", item.n));
                }
                continue;
            };
            total += if strict {
                owned.event_damage_try(item, &mut state)?
            } else {
                owned.event_damage(item, &mut state)
            };
        }
        if self.settings.timeline_dps {
            let total_time: f64 = timeline
                .items
                .iter()
                .map(|item| item.t + item.d)
                .fold(0.0, f64::max);
            if total_time > 0.0 {
                Ok(total / total_time)
            } else {
                Ok(0.0)
            }
        } else {
            Ok(total)
        }
    }

    /// 单事件伤害：目标函数（含护盾/血量状态机）+ 召唤次数 + 弹匣装填折算
    /// （`CharBuild.ts:4167-4192`）。
    /// 召唤次数 `floor((min(持续, 事件长) - 延迟) / 间隔)`（`4175-4178`）。
    /// 间隔已在 `summon_map` 内除以 `(1+攻速)`）；弹匣装填
    /// `attackTimes = floor(事件长 × at × 攻速)`（`at = 攻击时间/(攻击时间+装填)`）。
    /// `4186-4189`；面板缺失或武器无射速时不折算）。
    fn event_damage(&mut self, item: &TimelineItem, state: &mut EnemyState) -> f64 {
        self.event_damage_try(item, state).unwrap_or(0.0)
    }

    /// 单事件伤害（错误透出变体）：折算口径同 `event_damage`，目标函数错误透出。
    fn event_damage_try(
        &mut self,
        item: &TimelineItem,
        state: &mut EnemyState,
    ) -> Result<f64, String> {
        let attrs = self.calculate_weapon_attributes(None);
        let panel = attrs.panel.clone();
        let mut event_damage = self.calculate_one_time_try(state)?;
        // 召唤物（`4171-4179`）：技能名按当前事件名解析。
        if let Some(skill) = self.all_skills().find(|skill| skill.name == item.n)
            && let Some(map) = skill.summon_map(&attrs.char)
        {
            let duration = map.duration.min(item.d);
            if map.interval != 0.0 {
                let attack_times = ((duration - map.delay) / map.interval).floor();
                event_damage *= attack_times;
            }
        }
        // 弹匣装填（`4182-4191`）：`attrs.weapon && selectedWeapon?.射速`。
        let has_rate = match self.weapons_by_base().get(&item.n).copied() {
            Some(WeaponRef::Melee) => self.melee_weapon.attack_speed.is_some(),
            Some(WeaponRef::Ranged) => self.ranged_weapon.attack_speed.is_some(),
            Some(WeaponRef::Skill) => self.skill_weapon.is_some(),
            _ => false,
        };
        if has_rate && let Some(panel) = panel {
            let reload = panel.get("装填").copied().unwrap_or(0.0);
            let magazine = panel.get("弹匣").copied().unwrap_or(1e11);
            let attack_speed = panel.get("攻速").copied().unwrap_or(1.0);
            let attack_time = magazine / attack_speed;
            let at = if attack_time + reload == 0.0 {
                0.0
            } else {
                attack_time / (attack_time + reload)
            };
            let attack_times = (item.d * at * attack_speed).floor();
            event_damage *= attack_times;
        }
        Ok(event_damage)
    }
}

/// 顶层求值（含时间轴分发）：无时间轴走单次目标函数求值，
/// 有时间轴走 `calculate_with_timeline`（先满血，见 `calculate:4101`）。
/// 供 `income` / `autobuild` 复用（顶层复用 `calculate`，spec §6.1），
/// 也供 `evaluate_build_inner` 的 `target_value` 分支调用。
pub fn calculate_with_settings(
    tables: &BuildTables,
    char_id: i64,
    settings: &super::config::CharSettings,
    timeline: Option<&RawTimelineData>,
) -> f64 {
    let Some(context) = BuildContext::new(tables, char_id, settings) else {
        return 0.0;
    };
    finish_calculate(context, timeline)
}

/// 带 BUFF 排除集的顶层求值：收益计算的移除口径用。
/// 时间轴内逐事件重建同样携带排除集（见 `calculate_with_timeline`）。
pub fn calculate_with_settings_excluding(
    tables: &BuildTables,
    char_id: i64,
    settings: &super::config::CharSettings,
    excluded: &[crate::buff_exclusion::BuffExclusion],
    timeline: Option<&RawTimelineData>,
) -> f64 {
    let Some(context) = BuildContext::new_excluding(tables, char_id, settings, excluded) else {
        return 0.0;
    };
    finish_calculate(context, timeline)
}

/// 装配后求值收尾（单次目标函数 / 时间轴分发）。
fn finish_calculate(mut context: BuildContext, timeline: Option<&RawTimelineData>) -> f64 {
    match timeline {
        Some(timeline) => context.calculate_with_timeline(timeline),
        None => {
            let mut state = EnemyState::fresh(&context.enemy);
            context.calculate_one_time(&mut state)
        }
    }
}

/// 装配后求值收尾（错误透出变体）。
fn finish_calculate_try(
    mut context: BuildContext,
    timeline: Option<&RawTimelineData>,
) -> Result<f64, String> {
    match timeline {
        Some(timeline) => context.calculate_with_timeline_try(timeline),
        None => {
            let mut state = EnemyState::fresh(&context.enemy);
            context.calculate_one_time_try(&mut state)
        }
    }
}

/// 从 `BuildRequest` 顶层求值（`request.timeline` 自动分发）。
pub fn calculate_request(tables: &BuildTables, request: &BuildRequest) -> f64 {
    calculate_with_settings(
        tables,
        request.char_id,
        &request.settings,
        request.timeline.as_ref(),
    )
}

/// 从 `BuildRequest` 顶层求值（错误透出变体）：装配失败 / 表达式 / 时间轴错误原样透出。
pub fn calculate_request_try(tables: &BuildTables, request: &BuildRequest) -> Result<f64, String> {
    let Some(context) = BuildContext::new(tables, request.char_id, &request.settings) else {
        return Err(format!("角色 {} 构筑装配失败", request.char_id));
    };
    finish_calculate_try(context, request.timeline.as_ref())
}

/// 按已装配上下文求值（错误透出变体，供收益协战侧 peer 求值复用）。
pub fn finish_calculate_peer_try(
    context: BuildContext,
    timeline: Option<&RawTimelineData>,
) -> Result<f64, String> {
    finish_calculate_try(context, timeline)
}
