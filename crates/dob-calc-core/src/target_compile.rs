//! 目标求值编译：自定义变量 DAG + 伤害链 + 字段格式串整体降为直线算子程序。
//!
//! 与 `expr_compile`（收敛 attr 表达式）的分工：那里是 `with_panels` 轻量会话语义
//! （conditional_props 恒空、ranged_multi 恒 1、无函数），这里是 `Evaluator::new`
//! 完整会话语义——条件BUFF逐字段合并、远程多重、自定义变量递归内联、伤害乘区树。
//!
//! 语义复制面（逐字对齐 `ast_eval`/`damage`）：
//! - 伤害字段读 = 格式串基值 × 防御乘区 × 成员系数（`calculate_damage` 乘区树）；
//! - 分量条件推入按 `select(c, acc+v, acc)` 守卫累加，跳过语义与逐位顺序不变；
//! - 合并属性（召唤继承 + 条件BUFF + 临时属性）全部在程序内按解释器同序折叠；
//!   临时属性/条件增量的值是表达式输入，键集结构编译期静态；
//! - 冲突保护：同一目标属性被 2+ 临时键/条件键命中时折叠次序依赖 HashMap 迭代序，
//!   编译期检测到即整体回退解释器（位级硬约束不接受次序猜测）；
//! - DOT伤害 频率/抗性/乘区全链编译（面板走 `InputDesc::Panel`——`panels_map` 与
//!   `dot_frequencies` 口径逐项一致）；光/暗角色 MOD 追伤扫描走 `dotmodadd` Native 输入。
//!
//! 编译键纪律：字段身份/命名空间/临时属性键集/settings 静态量进编译键；
//! 属性/面板/直读值一律走输入。输入供值 harness 见 `context::target_program_inputs`。

use std::collections::HashMap;
use std::sync::Arc;

use crate::ast_parser::AstNode;
use crate::context::BuildContext;
use crate::expr_compile::{InputDesc, Lowerer, V, XOp};

/// 伤害成员输出顺序（`DamageResult` 12 路，与 `damage.rs` 字段序一致）。
pub(crate) const DAMAGE_MEMBER_ORDER: &[&str] = &[
    "lower_crit_no_trigger",
    "higher_crit_no_trigger",
    "lower_crit_trigger",
    "higher_crit_trigger",
    "lower_crit_expected_trigger",
    "higher_crit_expected_trigger",
    "expected_crit_trigger",
    "expected_crit_no_trigger",
    "expected_damage",
    "no_hp_damage",
    "physical_damage",
    "element_damage",
];

/// 成员访问名 → 输出位（`member_value` 编译期等价；None = 默认期望伤害）。
pub(crate) fn damage_member_index(member: Option<&str>) -> Option<usize> {
    let name = match member {
        None => return Some(8),
        Some(member) => member,
    };
    let index = match name {
        "N" => 9,
        "物理" => 10,
        "元素" => 11,
        "暴击" => 5,
        "未暴击" | "非暴击" | "低暴击" => 4,
        "触发" => 6,
        "未触发" | "非触发" | "低触发" => 7,
        "暴击触发" | "触发暴击" => 3,
        "未触发暴击" | "非触发暴击" | "低触发暴击" | "暴击未触发" | "暴击非触发" | "暴击低触发" => {
            1
        }
        "触发未暴击" | "触发非暴击" | "触发低暴击" | "未暴击触发" | "非暴击触发" | "低暴击触发" => {
            2
        }
        "未暴击未触发" | "未暴击非触发" | "未暴击低触发" | "非暴击未触发" | "非暴击非触发"
        | "非暴击低触发" | "低暴击未触发" | "低暴击非触发" | "低暴击低触发" | "未触发未暴击"
        | "未触发非暴击" | "未触发低暴击" | "非触发未暴击" | "非触发非暴击" | "非触发低暴击"
        | "低触发未暴击" | "低触发非暴击" | "低触发低暴击" => 0,
        _ => return None,
    };
    Some(index)
}

/// 单次伤害字段读取的静态实例身份（归属键 / 字段 / 命名空间 / 临时属性集）。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) struct DamageSpec {
    /// `damage_for` 的归属键（`key`：武器字段基底 / 命名空间 / baseName 回退后）。
    pub key: String,
    /// 字段名（`[攻击]`/`[防御]`/`[生命]`/`[近战]` 等伪字段或技能字段名）。
    pub field_name: String,
    /// 命名空间原文（字段表/tag 查找用）。
    pub namespace: Option<String>,
    /// 临时属性键值对（合并后的常量值 bits，按键名排序）：值必须是数字字面量——
    /// 非常量临时值表达式无法离线求值，编译期直接回退。
    pub temp_keys: Vec<(String, u64)>,
}

/// 编译产物 + 实例表（harness 供值按实例 spec 跑原生片段）。
#[derive(Debug, Clone)]
pub(crate) struct TargetProgram {
    pub program: crate::expr_compile::Program,
    pub instances: Vec<DamageSpec>,
}

pub(crate) enum TargetOutcome {
    Compiled(TargetProgram),
    Fallback,
}

/// 目标求值 lowering 状态：复用 expr lowering 原语，叠加伤害实例表与变量递归栈。
struct TargetLowerer<'a> {
    inner: Lowerer<'a>,
    instances: Vec<DamageSpec>,
    instance_index: HashMap<DamageSpec, u32>,
    /// 实例乘区树输出槽位缓存：实例下标 → 12 路输出槽位。
    instance_slots: HashMap<u32, Vec<u32>>,
    /// 变量内联递归栈（命中即 0，与解释器 `resolving_variables` 同口径）。
    resolving: Vec<String>,
    /// 自定义变量 AST 表（装配期解析产物）。
    variable_asts: &'a HashMap<String, Arc<AstNode>>,
    /// 当前临时属性键值作用域（声明序合并的常量值 bits）：`{…}` 嵌套按
    /// merge_temporary 同序折叠（同键 += 累加在编译期以 IEEE 同序折叠——常数精确）。
    temporary: Vec<(String, u64)>,
    /// 递归深度保险（格式串/变量互引的病态数据）。
    depth: u32,
    /// 变量内联总工作预算：深度上限挡不住指数膨胀引用链
    /// （`vN=vPrev+vPrev` 16 层即百万节点）——预算耗尽回退解释器。
    work_budget: u32,
}

/// 变量内联节点预算（每次 `lower_variable` 消耗 1；线性链远在限内，指数链快速耗尽）。
const VARIABLE_WORK_BUDGET: u32 = 4096;

/// AST 节点数（预算计费口径——验证与下降的成本与节点数成正比）。
fn ast_node_count(node: &AstNode) -> u32 {
    use AstNode as N;
    let children: u32 = match node {
        N::Binary { left, right, .. } => ast_node_count(left) + ast_node_count(right),
        N::Unary { argument, .. } => ast_node_count(argument),
        N::Function { args, .. } => args.iter().map(ast_node_count).sum(),
        N::MemberAccess { object, .. } => ast_node_count(object),
        N::TemporaryAttributes { target, attributes } => {
            ast_node_count(target) + attributes.iter().map(|(_, v)| ast_node_count(v)).sum::<u32>()
        }
        _ => 0,
    };
    1 + children
}

const MAX_DEPTH: u32 = 24;

impl<'a> TargetLowerer<'a> {
    fn constant(&mut self, value: f64) -> V {
        self.inner.constant(value)
    }

    /// 属性读：临时属性作用域内的裸属性读回退（临时并入全在 harness 侧的
    /// 合并属性/基值输入里，编译面不接裸读加算——此类形态实测只出现在伤害读取语境）。
    fn attr_read(&mut self, name: &str) -> Result<V, ()> {
        if !self.temporary.is_empty() {
            return Err(());
        }
        Ok(self.inner.attr(name))
    }

    /// 武器面板读：临时作用域内回退（理由同 attr_read）。
    fn weapon_read(&mut self, name: &str, namespace: Option<&str>) -> Result<V, ()> {
        if !self.temporary.is_empty() {
            return Err(());
        }
        let normalized = if name == "武器攻击" {
            "攻击"
        } else {
            name
        };
        let owned_base;
        let key = match namespace {
            Some(value) => value,
            None => {
                owned_base = self.inner.ctx.settings.base_name.clone();
                owned_base.as_str()
            }
        };
        let Some(panel_key) = self.inner.panel_keys.get(key).cloned() else {
            return Ok(self.constant(0.0));
        };
        Ok(self.inner.input(InputDesc::Panel(
            panel_key.clone(),
            crate::attrmap::intern(normalized),
        )))
    }

    /// 合并属性读（伤害实例的 context_attrs 视角）：
    /// 召唤继承缩放 → 条件BUFF逐条合并 → 临时属性平值加算（面板承载的跳过）。
    ///
    /// 全部在程序内折叠：条件增量/临时值走输入或表达式 lowering，合并次序静态。
    fn merged_attr_read(&mut self, spec: &DamageSpec, instance: u32, name: &str) -> Result<V, ()> {
        // 纯输入：harness 按实例 spec 跑 summon_attrs（召唤继承 + 条件BUFF + 完整临时属性语境），
        // 合并/缩放/并入次序与解释器逐字同码（同函数复用），程序内零合并算术。
        let _ = spec;
        Ok(self
            .inner
            .input(InputDesc::Merged(instance, crate::attrmap::intern(name))))
    }

    /// 注册伤害实例（同签名去重），返回实例下标。
    fn register_instance(&mut self, spec: DamageSpec) -> u32 {
        if let Some(index) = self.instance_index.get(&spec) {
            return *index;
        }
        let index = self.instances.len() as u32;
        self.instances.push(spec.clone());
        self.instance_index.insert(spec, index);
        index
    }
}

// ---------- calculate_damage 乘区树 lowering ----------

/// `damage_for` 静态解析结果：编译期一次定格，乘区树按其裁剪。
pub(crate) struct DamageStatics {
    /// 有效归属键（attack_override/绑定消解后；`None` = 角色链路无武器归属）。
    pub effective_key: Option<String>,
    /// 武器实例归属（weapons_by_base 解析）。
    pub has_weapon: bool,
    pub is_skill_pool: bool,
    pub is_summon: bool,
    /// 伤害类型（字段覆写或武器自身；空串 = 无）。
    pub damage_type: String,
    pub inherit_all_skill_weapon: bool,
    pub use_weapon_split: bool,
    pub panel_key: Option<String>,
    pub arrow_rain_probe: bool,
}

impl<'a> TargetLowerer<'a> {
    /// 合并属性读取的实例视图简写。
    fn merged(&mut self, instance: u32, spec: &DamageSpec, name: &str) -> Result<V, ()> {
        self.merged_attr_read(spec, instance, name)
    }

    /// 面板键读取（原始面板，未经合并）。
    fn panel_read(&mut self, panel_key: &str, name: &str) -> V {
        self.inner.input(InputDesc::Panel(
            panel_key.to_string(),
            crate::attrmap::intern(name),
        ))
    }

    /// `damage_for` 静态解析（攻击覆写/武器归属/tag 池/伤害类型/继承消解）。
    fn damage_statics(&self, spec: &DamageSpec) -> Result<DamageStatics, ()> {
        let ctx = self.inner.ctx;
        let weapon_field_base = crate::ast_eval::weapon_damage_field_base(&spec.field_name);
        let key = weapon_field_base
            .map(str::to_string)
            .or_else(|| spec.namespace.clone())
            .unwrap_or_else(|| ctx.settings.base_name.clone());
        // 字段静态解析（tag/伤害类型/attack_base）
        let base_ns = spec.namespace.as_deref();
        let (tags, field_damage_type, attack_base): (Vec<String>, Option<String>, Option<String>) =
            if weapon_field_base.is_some()
                || spec.field_name.starts_with('[')
                    && spec.field_name.ends_with(']')
                    && matches!(spec.field_name.as_str(), "[攻击]" | "[防御]" | "[生命]")
            {
                (Vec::new(), None, None)
            } else {
                match self.inner.find_field(&spec.field_name, base_ns) {
                    Some((skill, index)) => {
                        let field = &skill.fields[index];
                        (
                            field.tags.clone(),
                            field.damage_type.clone(),
                            field.attack_base.clone(),
                        )
                    }
                    None => (Vec::new(), None, None),
                }
            };
        let attack_override: Option<&str> = match attack_base.as_deref() {
            Some("角色") | Some("近战") | Some("远程") => attack_base.as_deref(),
            _ => None,
        };
        let effective_key: Option<String> = match attack_override {
            Some("角色") => None,
            Some(slot) => Some(slot.to_string()),
            None => Some(self.bind_key_static(&key, &spec.field_name, base_ns, &tags)),
        };
        let weapon_opt = effective_key
            .as_deref()
            .and_then(|name| ctx.weapons_by_base().get(name).copied());
        // 面板存在性静态：面板键解析到槽位后，近战/远程面板恒存（空武器也有零值面板），
        // 同律面板需 skill_weapon 在场（继承型已消解为普通槽位）
        let has_weapon = weapon_opt.is_some()
            && effective_key
                .as_deref()
                .and_then(|name| self.inner.panel_keys.get(name))
                .is_some_and(|resolved| self.panel_exists_static(resolved));
        // `damage_for` 口径：字段 tag 非空只看「技能」（武器 tag 不进池判定），
        // 无 tag/空 tag 按归属回退（weapon_opt 为空即技能池）
        let is_skill_pool = match attack_override {
            Some("角色") => true,
            _ => {
                if !tags.is_empty() {
                    tags.iter().any(|tag| tag == "技能")
                } else {
                    weapon_opt.is_none()
                }
            }
        };
        let is_summon = tags.iter().any(|tag| tag == "召唤物");
        let damage_type = match field_damage_type.as_deref() {
            Some(value) => value.to_string(),
            None => weapon_opt
                .map(|weapon| match weapon {
                    crate::context::WeaponRef::Skill => ctx
                        .skill_weapon
                        .as_ref()
                        .map(|item| item.damage_type.clone())
                        .unwrap_or_default(),
                    crate::context::WeaponRef::Ranged => ctx.ranged_weapon.damage_type.clone(),
                    _ => ctx.melee_weapon.damage_type.clone(),
                })
                .unwrap_or_default(),
        };
        let inherit_all_skill_weapon = weapon_opt == Some(crate::context::WeaponRef::Skill)
            && ctx
                .skill_weapon
                .as_ref()
                .map(|item| item.inherit.is_some() && item.atk.as_deref() == Some("all"))
                .unwrap_or(false);
        let use_weapon_split = !is_skill_pool && has_weapon;
        let panel_key = if has_weapon {
            effective_key
                .as_deref()
                .and_then(|name| self.inner.panel_keys.get(name).cloned())
        } else {
            None
        };
        let arrow_rain_probe = weapon_opt == Some(crate::context::WeaponRef::Ranged)
            && field_damage_type.as_deref() == Some("灾厄");
        Ok(DamageStatics {
            effective_key,
            has_weapon,
            is_skill_pool,
            is_summon,
            damage_type,
            inherit_all_skill_weapon,
            use_weapon_split,
            panel_key,
            arrow_rain_probe,
        })
    }

    /// 面板存在性静态（`calculate_weapon_attributes_uncached` 逐字口径）：
    /// 有效槽位（继承消解后）的前缀非空才有面板——近战/远程恒有前缀（恒存），
    /// 同律无武器或前缀空则面板不存在。
    fn panel_exists_static(&self, resolved: &str) -> bool {
        let ctx = self.inner.ctx;
        let slot = match resolved {
            "近战" | "melee" => crate::context::WeaponRef::Melee,
            "远程" | "ranged" => crate::context::WeaponRef::Ranged,
            "同律" | "skill" => crate::context::WeaponRef::Skill,
            _ => return true,
        };
        !ctx.weapon_prefix_ref(ctx.inherited_target(slot)).is_empty()
    }

    /// `bind_skill_weapon_key` 静态形态（tag 含武器的角色技能字段按武器类型归属面板）。
    fn bind_key_static(
        &self,
        key: &str,
        field_name: &str,
        namespace: Option<&str>,
        tags: &[String],
    ) -> String {
        let ctx = self.inner.ctx;
        if ctx.weapons_by_base().contains_key(key) {
            return key.to_string();
        }
        if !tags.iter().any(|tag| tag == "武器") {
            return key.to_string();
        }
        // 字段查找失败的形态在 find_field 已处理；这里 tag 集合来自同一字段
        let _ = (field_name, namespace);
        if tags.iter().any(|tag| tag == "近战") {
            return "近战".to_string();
        }
        if tags.iter().any(|tag| tag == "远程") {
            return "远程".to_string();
        }
        if ctx.skill_weapon.is_some() {
            return "同律".to_string();
        }
        key.to_string()
    }

    /// `calculate_damage` + 充盈乘区整树：返回 12 路成员输出槽位。
    fn lower_damage_zones(&mut self, instance: u32, spec: &DamageSpec) -> Result<Vec<u32>, ()> {
        let statics = self.damage_statics(spec)?;
        let ctx = self.inner.ctx;
        let one = self.constant(1.0);
        let zero = self.constant(0.0);

        // ---- 常驻乘区（merged 视角） ----
        let boost_attr = self.merged(instance, spec, "昂扬")?;
        let desperate_attr = self.merged(instance, spec, "背水")?;
        let hp = self.constant(ctx.settings.hp_percent);
        let hp_clamped_boost = self.inner.clamp_f(hp, zero, one);
        let quarter = self.constant(0.25);
        let hp_clamped_desperate = self.inner.clamp_f(hp, quarter, one);
        let boost = {
            let product = self.inner.mul(boost_attr, hp_clamped_boost);
            self.inner.add(one, product)
        };
        let desperate = {
            let four = self.constant(4.0);
            let t1 = self.inner.mul(four, desperate_attr);
            let t2 = self.inner.sub(one, hp_clamped_desperate);
            let three_half = self.constant(1.5);
            let t3 = self.inner.sub(three_half, hp_clamped_desperate);
            let t12 = self.inner.mul(t1, t2);
            let product = self.inner.mul(t12, t3);
            self.inner.add(one, product)
        };
        let imbalance = if ctx.settings.imbalance {
            let vulnerability = self.merged(instance, spec, "失衡易伤")?;
            let three_half = self.constant(1.5);
            self.inner.add(vulnerability, three_half)
        } else {
            one
        };
        let hp_more = self.inner.mul(boost, desperate);
        let penetration_attr = self.merged(instance, spec, "属性穿透")?;
        let resistance_penetration = {
            let sum = self.inner.add(one, penetration_attr);
            self.inner.max_f(sum, zero)
        };
        let season_attr = self.merged(instance, spec, "赛季增伤")?;
        let season_damage_multiplier = {
            let sum = self.inner.add(one, season_attr);
            self.inner.max_f(sum, zero)
        };

        // ---- 阵营增伤（静态键；技能池无面板侧） ----
        let faction_key = crate::context::faction_bonus_key_for_enemy(ctx.enemy.faction);
        let panel_key = statics.panel_key.clone();
        let panel_attr = |lowerer: &mut Self, name: &str| -> V {
            match panel_key.as_deref() {
                Some(panel) => lowerer.panel_read(panel, name),
                None => lowerer.constant(0.0),
            }
        };
        let discrimination_char = self.merged(instance, spec, "歧视")?;
        let discrimination_panel = if statics.is_skill_pool {
            zero
        } else {
            panel_attr(self, "歧视")
        };
        let mut faction_bonus = self.inner.add(discrimination_char, discrimination_panel);
        if let Some(key) = faction_key {
            let char_side = self.merged(instance, spec, key)?;
            let panel_side = if statics.is_skill_pool {
                zero
            } else {
                panel_attr(self, key)
            };
            let both = self.inner.add(char_side, panel_side);
            faction_bonus = self.inner.add(faction_bonus, both);
        }

        // ---- 增伤基座 ----
        let increase_char = self.merged(instance, spec, "增伤")?;
        let attack_type_bonus = self.inner.input(InputDesc::AtkType(instance, false));
        let damage_increase_base = {
            let base = if statics.is_skill_pool {
                let mut acc = self.inner.add(one, increase_char);
                let skill_damage = self.merged(instance, spec, "技能伤害")?;
                acc = self.inner.add(acc, skill_damage);
                if statics.is_summon {
                    let summon_damage = self.merged(instance, spec, "召唤物伤害")?;
                    acc = self.inner.add(acc, summon_damage);
                }
                self.inner.add(acc, faction_bonus)
            } else {
                let mut acc = self.inner.add(one, increase_char);
                let increase_panel = panel_attr(self, "增伤");
                acc = self.inner.add(acc, increase_panel);
                let weapon_damage = self.merged(instance, spec, "武器伤害")?;
                acc = self.inner.add(acc, weapon_damage);
                self.inner.add(acc, faction_bonus)
            };
            self.inner.add(base, attack_type_bonus)
        };

        // ---- 元素池组件 ----
        let element = ctx.char.element.clone();
        let element_increase = self.merged(instance, spec, &format!("{element}属性增伤"))?;
        let element_weakness = {
            let own = self.merged(instance, spec, &format!("{element}属性弱点"))?;
            let all = self.merged(instance, spec, "全属性弱点")?;
            self.inner.add(own, all)
        };

        // ---- 独立增伤 ----
        let independent_char = self.merged(instance, spec, "独立增伤")?;
        let independent_base = if statics.is_skill_pool {
            let factor1 = self.inner.add(one, independent_char);
            let skill_independent = self.merged(instance, spec, "技能独立增伤")?;
            let factor2 = self.inner.add(one, skill_independent);
            self.inner.mul(factor1, factor2)
        } else {
            let factor1 = self.inner.add(one, independent_char);
            let independent_panel = panel_attr(self, "独立增伤");
            let factor2 = self.inner.add(one, independent_panel);
            let product = self.inner.mul(factor1, factor2);
            let penalty = if statics.arrow_rain_probe {
                self.inner.input(InputDesc::Native(
                    crate::attrmap::intern(&format!("arrowrain::{instance}")),
                    0.0f64.to_bits(),
                ))
            } else {
                zero
            };
            let divisor = self.inner.add(one, penalty);
            self.inner.div_raw(product, divisor)
        };
        let attack_type_independent = self.inner.input(InputDesc::AtkType(instance, true));
        let independent = {
            let factor = self.inner.add(one, attack_type_independent);
            self.inner.mul(independent_base, factor)
        };

        // ---- 追伤分池 ----
        let additional_damage = if statics.is_skill_pool {
            let chase = self.merged(instance, spec, "技能追伤")?;
            let sum = self.inner.add(one, chase);
            self.inner.max_f(sum, zero)
        } else {
            let chase = panel_attr(self, crate::additional_damage::LEGACY_KEY);
            let sum = self.inner.add(one, chase);
            self.inner.max_f(sum, zero)
        };

        // ---- 召唤物独立增伤 ----
        let summon_independent = if statics.is_summon {
            let value = self.merged(instance, spec, "召唤物独立增伤")?;
            self.inner.add(one, value)
        } else {
            one
        };

        let other_more = {
            let mut acc = self.inner.mul(independent, additional_damage);
            acc = self.inner.mul(acc, summon_independent);
            acc = self.inner.mul(acc, imbalance);
            acc = self.inner.mul(acc, resistance_penetration);
            self.inner.mul(acc, season_damage_multiplier)
        };
        let common_more = self.inner.mul(hp_more, other_more);

        // 物理子类增伤（按子类名静态实例化）
        // `physical_increase_multiplier`：`format!("{}增伤", type)`——空类型读裸「增伤」键（逐字）
        let physical_increase = |lowerer: &mut Self, physical_type: &str| -> Result<V, ()> {
            let attr = lowerer.merged(instance, spec, &format!("{physical_type}增伤"))?;
            let one_c = lowerer.constant(1.0);
            Ok(lowerer.inner.add(one_c, attr))
        };

        // ---- 转换池 ----
        let enemy_resistance = ctx.settings.enemy_resistance;
        let resistance_c = self.constant(enemy_resistance);
        let resistance_factor_of = |lowerer: &mut Self, resistance: V| -> V {
            let mut acc = lowerer.inner.sub(one, resistance);
            acc = lowerer.inner.add(acc, element_weakness);
            acc = lowerer.inner.add(acc, element_increase);
            lowerer.inner.max_f(acc, zero)
        };
        let flipped_resistance = self.constant(if enemy_resistance > 0.0 { -4.0 } else { 0.5 });
        let flipped_factor = resistance_factor_of(self, flipped_resistance);
        let active_element_key: Option<&str> = if enemy_resistance > 0.0 {
            Some("转属克")
        } else if enemy_resistance < 0.0 {
            Some("转属逆")
        } else {
            None
        };
        let raw_element_convert = match active_element_key {
            Some(key) => {
                let value = self.merged(instance, spec, key)?;
                self.inner.max_f(value, zero)
            }
            None => zero,
        };
        let mut raw_physical_convert = zero;
        for key in ["转切割", "转贯穿", "转震荡", "转灾厄"] {
            let value = self.merged(instance, spec, key)?;
            let clamped = self.inner.max_f(value, zero);
            raw_physical_convert = self.inner.add(raw_physical_convert, clamped);
        }
        let pool_total = self.inner.add(raw_element_convert, raw_physical_convert);
        let convert_scale = {
            let exceeds = self.inner.gt(pool_total, one);
            let reciprocal = self.inner.div_raw(one, pool_total);
            self.inner.select_nz(exceeds, reciprocal, one)
        };
        let unconverted = {
            let capped = self.inner.min_f(pool_total, one);
            let remainder = self.inner.sub(one, capped);
            self.inner.max_f(remainder, zero)
        };

        // ---- 双爆（归属） ----
        let skill_trigger = self.merged(instance, spec, "技能触发")?;
        let (lower_crit_damage, higher_crit_damage, crit_expected_damage, trigger_rate) =
            if statics.has_weapon {
                let panel = statics.panel_key.as_deref().expect("has_weapon 蕴含 panel");
                let rate = self.panel_read(panel, "暴击");
                let damage = self.panel_read(panel, "暴伤");
                let lower = {
                    let floored = self.inner.floor(rate);
                    let t = self.inner.sub(damage, one);
                    let t2 = self.inner.mul(floored, t);
                    let t3 = self.inner.add(t2, one);
                    self.inner.max_f(t3, zero)
                };
                let higher = {
                    let ceiled = self.inner.ceil(rate);
                    let t = self.inner.sub(damage, one);
                    let t2 = self.inner.mul(ceiled, t);
                    let t3 = self.inner.add(t2, one);
                    self.inner.max_f(t3, zero)
                };
                let expected = {
                    let t = self.inner.sub(damage, one);
                    let t2 = self.inner.mul(rate, t);
                    self.inner.add(one, t2)
                };
                let trigger = if statics.is_skill_pool {
                    // 覆盖率 = (merged 技能触发 + 面板触发) clamp(0,1)
                    let panel_trigger = self.panel_read(panel, "触发");
                    let sum = self.inner.add(skill_trigger, panel_trigger);
                    self.inner.clamp_f(sum, zero, one)
                } else {
                    let raw = self.panel_read(panel, "触发");
                    self.inner.clamp_f(raw, zero, one)
                };
                (lower, higher, expected, trigger)
            } else {
                let trigger = self.inner.clamp_f(skill_trigger, zero, one);
                (one, one, one, trigger)
            };

        // ---- 触发倍率（灾厄门控动态） ----
        let any_weakness = {
            let mut acc = self.merged(instance, spec, "全属性弱点")?;
            acc = self.inner.nonzero(acc);
            for el in ["火", "水", "雷", "风", "光", "暗"] {
                let value = self.merged(instance, spec, &format!("{el}属性弱点"))?;
                let flag = self.inner.nonzero(value);
                // or：任一非零即 1——1/0 值域下 max 等价 or
                acc = self.inner.max_f(acc, flag);
            }
            acc
        };
        let calamity_trigger_active = if enemy_resistance != 0.0 {
            one
        } else {
            any_weakness
        };
        let trigger_bonus_input = self
            .inner
            .input(InputDesc::TotalBonus(crate::attrmap::intern("触发倍率")));
        let trigger_multiplier = |lowerer: &mut Self, kind: &str| -> V {
            if kind == "灾厄" {
                let bonus = lowerer.inner.add(one, trigger_bonus_input);
                return lowerer
                    .inner
                    .select_nz(calamity_trigger_active, bonus, zero);
            }
            if kind == "贯穿" {
                let half = lowerer.constant(0.5);
                return lowerer.inner.add(half, trigger_bonus_input);
            }
            lowerer.constant(0.0)
        };

        // ---- 分量装配（静态分支裁剪 + 动态守卫累加） ----
        let damage_type = statics.damage_type.clone();
        let calamity_physical = damage_type == "灾厄" && !statics.inherit_all_skill_weapon;

        // 分量记录：(守卫, ratio, resistance, trigger, settles_static, increase)；
        // 守卫为 1.0/0.0 判定值——解释器条件推入（ratio>0 / physical_base>0 / unconverted>0）
        // 逐字化为 select 跳过：cond 假时累加器原值不变（不是 +0），与跳过分量逐位一致
        let mut parts: Vec<(V, V, V, V, bool, V)> = Vec::new();
        if statics.use_weapon_split {
            let panel = statics.panel_key.as_deref().expect("split 蕴含 panel");
            let char_attack = self.merged(instance, spec, "攻击")?;
            let weapon_attack = self.panel_read(panel, "攻击");
            let total_attack = self.inner.add(char_attack, weapon_attack);
            let convert_elemental_to_physical = calamity_physical;
            let total_zero = self.inner.eq_f(total_attack, zero);
            let weapon_damage_physical = if convert_elemental_to_physical {
                one
            } else if statics.inherit_all_skill_weapon {
                zero
            } else {
                let ratio = self.inner.div_raw(weapon_attack, total_attack);
                self.inner.select_nz(total_zero, zero, ratio)
            };
            let weapon_damage_elemental = if convert_elemental_to_physical {
                zero
            } else if statics.inherit_all_skill_weapon {
                one
            } else {
                let ratio = self.inner.div_raw(char_attack, total_attack);
                self.inner.select_nz(total_zero, zero, ratio)
            };
            let element_convert_ratio = {
                let capped = self.inner.min_f(raw_element_convert, one);
                self.inner.mul(capped, convert_scale)
            };
            let resistance = if enemy_resistance == 0.0 {
                resistance_factor_of(self, zero)
            } else {
                let base_factor = resistance_factor_of(self, resistance_c);
                let flipped = resistance_factor_of(self, flipped_resistance);
                let t1 = self.inner.sub(one, element_convert_ratio);
                let t2 = self.inner.mul(t1, base_factor);
                let t3 = self.inner.mul(element_convert_ratio, flipped);
                self.inner.add(t2, t3)
            };
            let elemental_part = self.inner.mul(weapon_damage_elemental, resistance);
            let physical_base = weapon_damage_physical;
            let inc_element = damage_increase_base;
            let physical_positive = self.inner.gt(physical_base, zero);
            let unconverted_positive = self.inner.gt(unconverted, zero);
            let both_positive = self.inner.and01(physical_positive, unconverted_positive);
            if statics.inherit_all_skill_weapon {
                // 同律 inherit+atk=all：纯元素伤害，仅 unconverted>0 守卫
                parts.push((
                    unconverted_positive,
                    self.inner.mul(elemental_part, unconverted),
                    one,
                    zero,
                    true,
                    inc_element,
                ));
            } else {
                let inc_phys = {
                    let mult = physical_increase(self, &damage_type)?;
                    self.inner.mul(damage_increase_base, mult)
                };
                parts.push((
                    both_positive,
                    self.inner.mul(physical_base, unconverted),
                    one,
                    trigger_multiplier(self, &damage_type),
                    false,
                    inc_phys,
                ));
                parts.push((
                    unconverted_positive,
                    self.inner.mul(elemental_part, unconverted),
                    one,
                    zero,
                    true,
                    inc_element,
                ));
            }
            if let Some(key) = active_element_key {
                let raw = self.merged(instance, spec, key)?;
                let ratio = {
                    let clamped = self.inner.max_f(raw, zero);
                    self.inner.mul(clamped, convert_scale)
                };
                let ratio_positive = self.inner.gt(ratio, zero);
                if !statics.inherit_all_skill_weapon {
                    let guard = self.inner.and01(ratio_positive, physical_positive);
                    parts.push((
                        guard,
                        self.inner.mul(physical_base, ratio),
                        flipped_factor,
                        zero,
                        true,
                        inc_element,
                    ));
                }
                parts.push((
                    ratio_positive,
                    self.inner.mul(elemental_part, ratio),
                    one,
                    zero,
                    true,
                    inc_element,
                ));
            }
            for key in ["转切割", "转贯穿", "转震荡", "转灾厄"] {
                let raw = self.merged(instance, spec, key)?;
                let ratio = {
                    let clamped = self.inner.max_f(raw, zero);
                    self.inner.mul(clamped, convert_scale)
                };
                let ratio_positive = self.inner.gt(ratio, zero);
                let convert_type = &key[3..];
                let trigger_add = trigger_multiplier(self, convert_type);
                let inc_phys = {
                    let mult = physical_increase(self, convert_type)?;
                    self.inner.mul(damage_increase_base, mult)
                };
                if statics.inherit_all_skill_weapon {
                    parts.push((
                        ratio_positive,
                        self.inner.mul(elemental_part, ratio),
                        one,
                        trigger_add,
                        false,
                        inc_phys,
                    ));
                } else {
                    let guard = self.inner.and01(ratio_positive, physical_positive);
                    parts.push((
                        guard,
                        self.inner.mul(physical_base, ratio),
                        one,
                        trigger_add,
                        false,
                        inc_phys,
                    ));
                    parts.push((
                        ratio_positive,
                        self.inner.mul(elemental_part, ratio),
                        one,
                        trigger_add,
                        false,
                        inc_phys,
                    ));
                }
            }
        } else {
            // 技能分量（纯元素基座 / 灾厄物理基座）
            let skill_trigger_add = if statics.has_weapon {
                trigger_multiplier(self, &damage_type)
            } else {
                zero
            };
            let unconverted_positive = self.inner.gt(unconverted, zero);
            if calamity_physical {
                let inc_phys = {
                    let mult = physical_increase(self, &damage_type)?;
                    self.inner.mul(damage_increase_base, mult)
                };
                parts.push((
                    unconverted_positive,
                    unconverted,
                    one,
                    skill_trigger_add,
                    false,
                    inc_phys,
                ));
                if let Some(key) = active_element_key {
                    let raw = self.merged(instance, spec, key)?;
                    let ratio = {
                        let clamped = self.inner.max_f(raw, zero);
                        self.inner.mul(clamped, convert_scale)
                    };
                    let ratio_positive = self.inner.gt(ratio, zero);
                    parts.push((
                        ratio_positive,
                        ratio,
                        flipped_factor,
                        zero,
                        true,
                        damage_increase_base,
                    ));
                }
            } else {
                let base_factor = resistance_factor_of(self, resistance_c);
                parts.push((
                    unconverted_positive,
                    unconverted,
                    base_factor,
                    skill_trigger_add,
                    true,
                    damage_increase_base,
                ));
                if let Some(key) = active_element_key {
                    let raw = self.merged(instance, spec, key)?;
                    let ratio = {
                        let clamped = self.inner.max_f(raw, zero);
                        self.inner.mul(clamped, convert_scale)
                    };
                    let ratio_positive = self.inner.gt(ratio, zero);
                    parts.push((
                        ratio_positive,
                        ratio,
                        flipped_factor,
                        skill_trigger_add,
                        true,
                        damage_increase_base,
                    ));
                }
            }
            for key in ["转切割", "转贯穿", "转震荡", "转灾厄"] {
                let raw = self.merged(instance, spec, key)?;
                let ratio = {
                    let clamped = self.inner.max_f(raw, zero);
                    self.inner.mul(clamped, convert_scale)
                };
                let ratio_positive = self.inner.gt(ratio, zero);
                let convert_type = &key[3..];
                let trigger_add = if statics.has_weapon {
                    trigger_multiplier(self, convert_type)
                } else if key == "转灾厄" {
                    trigger_multiplier(self, "灾厄")
                } else {
                    zero
                };
                let inc_phys = {
                    let mult = physical_increase(self, convert_type)?;
                    self.inner.mul(damage_increase_base, mult)
                };
                parts.push((ratio_positive, ratio, one, trigger_add, false, inc_phys));
            }
        }

        // ---- 守卫累加（acc = select(guard, acc + v, acc)：跳过分量逐字） ----
        let mut no_trigger_part = zero;
        let mut expected_trigger_part = zero;
        let mut full_trigger_part = zero;
        let mut physical_expected = zero;
        let mut element_expected = zero;
        for (guard, ratio, resistance, trigger, settles, increase) in parts {
            let base = self.inner.mul(ratio, resistance);
            let inc1 = self.inner.mul(base, increase);
            let added = self.inner.add(no_trigger_part, inc1);
            no_trigger_part = self.inner.select_nz(guard, added, no_trigger_part);
            let t_inner = self.inner.mul(trigger, trigger_rate);
            let t_plus = self.inner.add(one, t_inner);
            let t2 = self.inner.mul(base, t_plus);
            let expected = self.inner.mul(t2, increase);
            let added = self.inner.add(expected_trigger_part, expected);
            expected_trigger_part = self.inner.select_nz(guard, added, expected_trigger_part);
            let f_plus = self.inner.add(one, trigger);
            let f2 = self.inner.mul(base, f_plus);
            let full = self.inner.mul(f2, increase);
            let added = self.inner.add(full_trigger_part, full);
            full_trigger_part = self.inner.select_nz(guard, added, full_trigger_part);
            if settles {
                let added = self.inner.add(element_expected, expected);
                element_expected = self.inner.select_nz(guard, added, element_expected);
            } else {
                let added = self.inner.add(physical_expected, expected);
                physical_expected = self.inner.select_nz(guard, added, physical_expected);
            }
        }

        let expected_crit_no_trigger_base = self.inner.mul(crit_expected_damage, common_more);
        let mut slots: Vec<u32> = Vec::with_capacity(12);
        // 输出序 = DAMAGE_MEMBER_ORDER
        let emit = |lowerer: &mut Self, value: V| -> u32 { lowerer.inner.materialize(value) };
        // lower_crit_no_trigger
        let v = {
            let t = self.inner.mul(no_trigger_part, lower_crit_damage);
            self.inner.mul(t, common_more)
        };
        slots.push(emit(self, v));
        // higher_crit_no_trigger
        let v = {
            let t = self.inner.mul(no_trigger_part, higher_crit_damage);
            self.inner.mul(t, common_more)
        };
        slots.push(emit(self, v));
        // lower_crit_trigger
        let v = {
            let t = self.inner.mul(full_trigger_part, lower_crit_damage);
            self.inner.mul(t, common_more)
        };
        slots.push(emit(self, v));
        // higher_crit_trigger
        let v = {
            let t = self.inner.mul(full_trigger_part, higher_crit_damage);
            self.inner.mul(t, common_more)
        };
        slots.push(emit(self, v));
        // lower_crit_expected_trigger
        let v = {
            let t = self.inner.mul(expected_trigger_part, lower_crit_damage);
            self.inner.mul(t, common_more)
        };
        slots.push(emit(self, v));
        // higher_crit_expected_trigger
        let v = {
            let t = self.inner.mul(expected_trigger_part, higher_crit_damage);
            self.inner.mul(t, common_more)
        };
        slots.push(emit(self, v));
        // expected_crit_trigger
        let v = self
            .inner
            .mul(expected_trigger_part, expected_crit_no_trigger_base);
        slots.push(emit(self, v));
        // expected_crit_no_trigger
        let v = self
            .inner
            .mul(no_trigger_part, expected_crit_no_trigger_base);
        slots.push(emit(self, v));
        // expected_damage
        let v = self
            .inner
            .mul(expected_trigger_part, expected_crit_no_trigger_base);
        slots.push(emit(self, v));
        // no_hp_damage
        let v = {
            let t = self.inner.mul(expected_trigger_part, crit_expected_damage);
            self.inner.mul(t, other_more)
        };
        slots.push(emit(self, v));
        // physical_damage
        let v = self
            .inner
            .mul(physical_expected, expected_crit_no_trigger_base);
        slots.push(emit(self, v));
        // element_damage
        let v = self
            .inner
            .mul(element_expected, expected_crit_no_trigger_base);
        slots.push(emit(self, v));

        // ---- 充盈乘区（tag 静态分支；×1.0 恒等免守卫） ----
        let fullness_in_tag = self.instance_has_tag(spec, "充盈");
        let fullness_power = self.merged(instance, spec, "充盈威力")?;
        let fullness_multiplier = if fullness_in_tag {
            fullness_power
        } else {
            let convert = self.merged(instance, spec, "转充盈")?;
            let convert_clamped = self.inner.max_f(convert, zero);
            let positive = self.inner.gt(convert_clamped, zero);
            let t1 = self.inner.sub(fullness_power, one);
            let t2 = self.inner.mul(convert_clamped, t1);
            let scaled = self.inner.add(one, t2);
            self.inner.select_nz(positive, scaled, one)
        };
        // 解释器 `if fullness_multiplier != 1.0` 守卫逐字：等于 1 时成员原值直出
        // （×1.0 对 NaN 载荷不保证恒等，守卫不省）
        let ne_one = {
            let eq = self.inner.eq_f(fullness_multiplier, one);
            self.inner.select_nz(eq, zero, one)
        };
        let mut scaled_slots = Vec::with_capacity(12);
        for slot in slots {
            let value = V::Slot(slot);
            let scaled = self.inner.mul(value, fullness_multiplier);
            let picked = self.inner.select_nz(ne_one, scaled, value);
            scaled_slots.push(self.inner.materialize(picked));
        }
        Ok(scaled_slots)
    }

    /// 字段 tag 静态判定（实例字段缺失/伪字段 → false）。
    fn instance_has_tag(&self, spec: &DamageSpec, tag: &str) -> bool {
        let Some((skill, index)) = self
            .inner
            .find_field(&spec.field_name, spec.namespace.as_deref())
        else {
            return false;
        };
        skill.fields[index].tags.iter().any(|item| item == tag)
    }
}

// ---------- 伤害读取胶水 / identity / 变量内联 ----------

impl<'a> TargetLowerer<'a> {
    /// 伤害实例的 12 路成员槽位（同实例去重共享乘区树）。
    fn damage_slots(&mut self, instance: u32, spec: &DamageSpec) -> Result<Vec<u32>, ()> {
        if let Some(slots) = self.instance_slots.get(&instance) {
            return Ok(slots.clone());
        }
        if self.depth >= MAX_DEPTH {
            return Err(());
        }
        self.depth += 1;
        let slots = self.lower_damage_zones(instance, spec);
        self.depth -= 1;
        let slots = slots?;
        self.instance_slots.insert(instance, slots.clone());
        Ok(slots)
    }

    /// 字段/伪字段的伤害读取：`基值×防御（Native 输入）× 成员系数（乘区树）`。
    /// `member` 为 None 是裸读（期望伤害）；成员名未知 → 编译期常量 0（与 member_value 一致）。
    fn lower_damage_read(
        &mut self,
        name: &str,
        namespace: Option<&str>,
        member: Option<&str>,
    ) -> Result<V, ()> {
        // 临时属性键集进实例签名；值是当前作用域的 lowering 结果
        let mut temp_keys = self.temporary.clone();
        temp_keys.sort();
        let spec = DamageSpec {
            key: crate::ast_eval::weapon_damage_field_base(name)
                .map(str::to_string)
                .or_else(|| namespace.map(str::to_string))
                .unwrap_or_else(|| self.inner.ctx.settings.base_name.clone()),
            field_name: name.to_string(),
            namespace: namespace.map(str::to_string),
            temp_keys,
        };
        let Some(member_index) = damage_member_index(member) else {
            return Ok(self.constant(0.0));
        };
        let instance = self.register_instance(spec.clone());
        // 基值×防御乘区积：格式/防御链编译，非算术形态回退 Native
        let base_value = self.baseval_or_native(instance, &spec);
        let slots = self.damage_slots(instance, &spec)?;
        let coefficient = V::Slot(slots[member_index]);
        Ok(self.inner.mul(base_value, coefficient))
    }

    /// 目标会话的 `evaluate_identity` 完整形态。
    fn lower_identity_target(
        &mut self,
        name: &str,
        namespace: Option<&str>,
        force_attr: bool,
    ) -> Result<V, ()> {
        // 团队/协战命名空间：peer 属性读取不可编译（目标函数在主控上下文求值，
        // 协战命名空间在自检清单里罕见——回退）
        if let Some(ns) = namespace {
            let is_self = ns == self.inner.ctx.char.name.as_str();
            if !is_self && self.inner.ctx.is_team_namespace(ns) {
                if name == "DOT伤害"
                    || matches!(
                        name,
                        "[攻击]" | "[防御]" | "[生命]" | "[近战]" | "[远程]" | "[同律]"
                    )
                {
                    return Ok(self.constant(0.0));
                }
                if self.inner.ctx.restricted_namespaces {
                    return Ok(self.constant(0.0));
                }
                return Err(());
            }
        }
        if let Some(ns) = namespace
            && !force_attr
            && !self.inner.skill_keys.contains_key(ns)
            && self.inner.ctx.peer_skill_side_of(ns).is_some()
        {
            return Err(());
        }
        // DOT伤害：频率/抗性/乘区全链编译
        if name == "DOT伤害" {
            return self.lower_dot(namespace);
        }
        if !force_attr && namespace.is_none() {
            // 自定义变量：递归内联（循环命中即 0，与解释器同口径）
            if self.inner.ctx.custom_variables.contains_key(name) {
                return self.lower_variable(name);
            }
        }
        if let Some(ns) = namespace
            && ns == self.inner.ctx.char.name.as_str()
        {
            return self.attr_read(name);
        }
        // 伪字段与武器伤害关键词：伤害链编译
        if matches!(name, "[攻击]" | "[防御]" | "[生命]")
            || crate::ast_eval::weapon_damage_field_base(name).is_some()
        {
            if force_attr {
                // force_attr 伪字段：attribute_value 直读（无名属性按 0）
                return self.attr_read(name);
            }
            return self.lower_damage_read(name, namespace, None);
        }
        // 技能字段解析链：伤害字段走伤害链，其余走缩放管线（目标会话形态）
        // 召唤物技能的运行时生成字段（`fields_with_attr` 追加，不在静态 fields 表）：
        // `find_field` 按静态表解析必然 miss，而解释器经 `field_of` 取生成字段表——
        // 编译侧无对应生成机制，带 summon 的技能字段整体回退。
        if !force_attr {
            let key = match namespace {
                Some(ns) => self
                    .inner
                    .skill_keys
                    .get(ns)
                    .cloned()
                    .unwrap_or_else(|| ns.to_string()),
                None => self.inner.ctx.settings.base_name.clone(),
            };
            if self
                .inner
                .ctx
                .all_skills()
                .find(|skill| skill.safe_name == key)
                .is_some_and(|skill| skill.summon.is_some())
            {
                return Err(());
            }
        }
        let mut skill_value = self.constant(0.0);
        let mut is_damage_field = false;
        if !force_attr {
            if let Some((skill, index)) = self.inner.find_field(name, namespace) {
                let field = &skill.fields[index];
                if field.name.ends_with("伤害") {
                    is_damage_field = true;
                } else if field.name.ends_with("治疗") {
                    // 治疗字段：基值（无防御）—— Native 输入直供最终值
                    let spec = DamageSpec {
                        key: namespace
                            .map(str::to_string)
                            .unwrap_or_else(|| self.inner.ctx.settings.base_name.clone()),
                        field_name: name.to_string(),
                        namespace: namespace.map(str::to_string),
                        temp_keys: {
                            let mut keys = self.temporary.clone();
                            keys.sort();
                            keys
                        },
                    };
                    let instance = self.register_instance(spec.clone());
                    return Ok(self.baseval_or_native(instance, &spec));
                } else {
                    // 非伤害字段值：目标会话含条件合并/多重——Native 输入供缩放后终值。
                    // 与 fv1/fv2 同口径按实例注册：harness 经解释器 `field_of`
                    // 字段表供值（生成字段/条件合并/多重缩放语义零复制）。
                    let spec = DamageSpec {
                        key: namespace
                            .map(str::to_string)
                            .unwrap_or_else(|| self.inner.ctx.settings.base_name.clone()),
                        field_name: name.to_string(),
                        namespace: namespace.map(str::to_string),
                        temp_keys: {
                            let mut keys = self.temporary.clone();
                            keys.sort();
                            keys
                        },
                    };
                    let instance = self.register_instance(spec);
                    skill_value = self.inner.input(InputDesc::Native(
                        crate::attrmap::intern(&format!("fieldv::{instance}")),
                        0.0f64.to_bits(),
                    ));
                }
            }
        }
        if is_damage_field {
            // 伤害字段裸读：evaluate_identity 返回基值×防御，Property 层乘期望系数——
            // 为保持「非零短路」判定语义（identity 值非零才短路），这里只降基值部分，
            // 系数乘法在 Property 分派处叠加
            return self.lower_damage_read_base(name, namespace);
        }
        match namespace {
            Some(ns) => {
                let weapon = self.weapon_read(name, Some(ns))?;
                let attr = self.attr_read(name)?;
                let tail = if self.inner.is_known_namespace(ns) {
                    self.inner.select_nz(weapon, weapon, attr)
                } else {
                    let zero = self.constant(0.0);
                    self.inner.select_nz(weapon, weapon, zero)
                };
                Ok(self.inner.select_nz(skill_value, skill_value, tail))
            }
            None => {
                let attr = self.attr_read(name)?;
                let weapon = self.weapon_read(name, None)?;
                let tail = self.inner.select_nz(attr, attr, weapon);
                Ok(self.inner.select_nz(skill_value, skill_value, tail))
            }
        }
    }

    /// 伤害字段的基值×防御部分（Property 分派再乘成员系数）。
    fn lower_damage_read_base(&mut self, name: &str, namespace: Option<&str>) -> Result<V, ()> {
        let mut temp_keys = self.temporary.clone();
        temp_keys.sort();
        let spec = DamageSpec {
            key: namespace
                .map(str::to_string)
                .unwrap_or_else(|| self.inner.ctx.settings.base_name.clone()),
            field_name: name.to_string(),
            namespace: namespace.map(str::to_string),
            temp_keys,
        };
        let instance = self.register_instance(spec.clone());
        Ok(self.baseval_or_native(instance, &spec))
    }

    /// 伤害字段的期望系数（Property 裸读乘法）：与同实例乘区树共享。
    fn lower_damage_coefficient(
        &mut self,
        name: &str,
        namespace: Option<&str>,
        member: Option<&str>,
    ) -> Result<V, ()> {
        let mut temp_keys = self.temporary.clone();
        temp_keys.sort();
        let spec = DamageSpec {
            key: crate::ast_eval::weapon_damage_field_base(name)
                .map(str::to_string)
                .or_else(|| namespace.map(str::to_string))
                .unwrap_or_else(|| self.inner.ctx.settings.base_name.clone()),
            field_name: name.to_string(),
            namespace: namespace.map(str::to_string),
            temp_keys,
        };
        let Some(member_index) = damage_member_index(member) else {
            return Ok(self.constant(0.0));
        };
        let instance = self.register_instance(spec.clone());
        let slots = self.damage_slots(instance, &spec)?;
        Ok(V::Slot(slots[member_index]))
    }

    /// `weapon_field_value("攻击", ns)` 编译形态：面板攻击 + 临时属性增量×武器基础攻击。
    ///
    /// 面板键缺失时解释器提前返回 0.0（增量不生效）——编译期静态同口径。
    /// 临时属性多键命中 `攻击` 时匹配次序依赖 HashMap 迭代序，回退。
    fn lower_weapon_temp_attack(
        &mut self,
        spec: &DamageSpec,
        namespace: Option<&str>,
    ) -> Result<V, ()> {
        let owned_base;
        let key = match namespace {
            Some(value) => value,
            None => {
                owned_base = self.inner.ctx.settings.base_name.clone();
                owned_base.as_str()
            }
        };
        let Some(panel_key) = self.inner.panel_keys.get(key).cloned() else {
            return Ok(self.constant(0.0));
        };
        if !self.panel_exists_static(&panel_key) {
            return Ok(self.constant(0.0));
        }
        let base = self.panel_read(&panel_key, "攻击");
        // 临时属性增量：`attribute_matches(键, "攻击")` 命中（平键或 [攻击] 形态）
        let matches: Vec<&(String, u64)> = spec
            .temp_keys
            .iter()
            .filter(|(attribute, _)| crate::ast_parser::attribute_matches(attribute, "攻击"))
            .collect();
        if matches.len() > 1 {
            return Err(());
        }
        let Some((_, bits)) = matches.first() else {
            return Ok(base);
        };
        let increment = self.constant(f64::from_bits(*bits));
        // `攻击` 的基础字段恒为 `基础攻击`；武器基础攻击是静态装配量
        let weapon_base = match key {
            "远程" | "ranged" => self.inner.ctx.ranged_weapon.base_attack,
            "同律" | "skill" => self
                .inner
                .ctx
                .skill_weapon
                .as_ref()
                .map(|weapon| weapon.base_attack)
                .unwrap_or(0.0),
            _ => self.inner.ctx.melee_weapon.base_attack,
        };
        let base_const = self.constant(weapon_base);
        let product = self.inner.mul(base_const, increment);
        Ok(self.inner.add(base, product))
    }

    /// `defense_for` 编译形态：静态 key/口径解析 + `calculate_defence_coef` 公式 lowering。
    /// `ignore` 读 merged 属性（技能口径加 `技能无视防御`）。
    fn lower_defense(&mut self, instance: u32, spec: &DamageSpec) -> Result<V, ()> {
        let ctx = self.inner.ctx;
        let zero = self.constant(0.0);
        let one = self.constant(1.0);
        // 字段静态事实（与 damage_statics 同源重新解析——防御口径独立：
        // `is_skill_field` = tag 含技能 或 attack_base=角色）
        let base_ns = spec.namespace.as_deref();
        let tags: Vec<String> = if crate::ast_eval::weapon_damage_field_base(&spec.field_name)
            .is_some()
            || matches!(spec.field_name.as_str(), "[攻击]" | "[防御]" | "[生命]")
        {
            Vec::new()
        } else {
            match self.inner.find_field(&spec.field_name, base_ns) {
                Some((skill, index)) => skill.fields[index].tags.clone(),
                None => Vec::new(),
            }
        };
        let attack_base: Option<String> =
            if crate::ast_eval::weapon_damage_field_base(&spec.field_name).is_some()
                || matches!(spec.field_name.as_str(), "[攻击]" | "[防御]" | "[生命]")
            {
                None
            } else {
                match self.inner.find_field(&spec.field_name, base_ns) {
                    Some((skill, index)) => skill.fields[index].attack_base.clone(),
                    None => None,
                }
            };
        let is_skill_field =
            tags.iter().any(|tag| tag == "技能") || attack_base.as_deref() == Some("角色");
        // 武器伤害关键词（`[近战]`/`[远程]`/`[同律]`）的防御槽位按武器槽位解析——
        // 解释器 `skill_field_value` 对该分支传 `Some(base)` 而非字段命名空间，
        // 否则 base_name 为角色技能时编译侧会按角色技能作用域取防御系数（分叉）。
        let key = if let Some(base) = crate::ast_eval::weapon_damage_field_base(&spec.field_name) {
            base.to_string()
        } else {
            spec.namespace
                .clone()
                .unwrap_or_else(|| ctx.settings.base_name.clone())
        };
        let key = if !is_skill_field && tags.iter().any(|tag| tag == "武器") {
            self.bind_key_static(&key, &spec.field_name, base_ns, &tags)
        } else {
            key
        };
        let has_weapon = !is_skill_field
            && ctx.weapons_by_base().contains_key(key.as_str())
            && self
                .inner
                .panel_keys
                .get(key.as_str())
                .is_some_and(|resolved| self.panel_exists_static(resolved));
        let is_skill = !has_weapon;
        // 无视防御（merged 口径）：技能加技能无视防御
        let ignore = if is_skill {
            let skill_ignore = self.merged(instance, spec, "技能无视防御")?;
            let plain = self.merged(instance, spec, "无视防御")?;
            self.inner.add(skill_ignore, plain)
        } else {
            self.merged(instance, spec, "无视防御")?
        };
        // 静态常量：等级/敌方防御/减伤率
        let enemy_level = if ctx.enemy.level == 0.0 {
            80.0
        } else {
            ctx.enemy.level
        };
        let char_level = if ctx.char.level == 0.0 {
            80.0
        } else {
            ctx.char.level
        };
        let level_diff = (char_level - enemy_level.min(80.0)).clamp(-20.0, 0.0);
        let k = (level_diff * 10.0 + 300.0).max(0.0);
        let def_static = ctx.enemy.defense.max(0.0);
        let reduce = crate::damage_truth::calculate_level_reduce_rate(enemy_level);
        // def_eff = def × clamp(1 - ignore, 0, 1)
        let clamped = {
            let diff = self.inner.sub(one, ignore);
            self.inner.clamp_f(diff, zero, one)
        };
        let def_const = self.constant(def_static);
        let def_eff = self.inner.mul(def_const, clamped);
        // coef = k / (k + def_eff)（原始除法，与公式逐字）
        let k_const = self.constant(k);
        let denom = self.inner.add(k_const, def_eff);
        let coef = self.inner.div_raw(k_const, denom);
        // result = min(max(coef,0) × max(reduce,0), 1)
        let coef_pos = self.inner.max_f(coef, zero);
        let reduce_const = self.constant(reduce);
        let reduce_pos = self.inner.max_f(reduce_const, zero);
        let product = self.inner.mul(coef_pos, reduce_pos);
        Ok(self.inner.min_f(product, one))
    }

    /// `skill_field_value` 伤害/治疗/伪字段/武器关键词链的基值×防御编译形态。
    ///
    /// merged 属性读 / 面板读 / 防御公式全部入程序；格式串按 `lower_format` 口径，
    /// 非算术形态回退（调用方落 Native 输入）。
    fn lower_baseval(&mut self, instance: u32, spec: &DamageSpec) -> Result<V, ()> {
        let zero = self.constant(0.0);
        let namespace = spec.namespace.as_deref();
        // 武器伤害关键词（`[近战]` / `[远程]` / `[同律]`）
        if let Some(base) = crate::ast_eval::weapon_damage_field_base(&spec.field_name) {
            // 面板存在性静态：面板键缺失或槽位无面板恒 0
            let panel_exists = self
                .inner
                .panel_keys
                .get(base)
                .is_some_and(|resolved| self.panel_exists_static(resolved));
            if !panel_exists {
                return Ok(zero);
            }
            let merged_attack = self.merged(instance, spec, "攻击")?;
            let weapon_attack = self.lower_weapon_temp_attack(spec, Some(base))?;
            let attack = self.inner.add(merged_attack, weapon_attack);
            let defense = self.lower_defense(instance, spec)?;
            return Ok(self.inner.mul(attack, defense));
        }
        // 伪字段
        match spec.field_name.as_str() {
            "[攻击]" => {
                let merged_attack = self.merged(instance, spec, "攻击")?;
                let weapon_attack = self.lower_weapon_temp_attack(spec, namespace)?;
                let attack = self.inner.add(merged_attack, weapon_attack);
                let defense = self.lower_defense(instance, spec)?;
                return Ok(self.inner.mul(attack, defense));
            }
            "[防御]" => {
                let merged = self.merged(instance, spec, "防御")?;
                let defense = self.lower_defense(instance, spec)?;
                return Ok(self.inner.mul(merged, defense));
            }
            "[生命]" => {
                let merged = self.merged(instance, spec, "生命")?;
                let defense = self.lower_defense(instance, spec)?;
                return Ok(self.inner.mul(merged, defense));
            }
            _ => {}
        }
        // 技能字段伤害/治疗链
        let base_ns = spec.namespace.as_deref();
        let Some((skill, index)) = self.inner.find_field(&spec.field_name, base_ns) else {
            return Ok(zero);
        };
        // 缩放后字段值（`fields_with_attr` 全链：倍率三键/影响缩放/条件BUFF/多重）
        // 作 Native 输入——harness 经解释器 `field_of` 同一张字段表供值，
        // 缩放语义零复制、位级天然一致（`capture_field_inputs` 快照口径已含全部输入）
        let value1 = self.inner.input(InputDesc::Native(
            crate::attrmap::intern(&format!("fv1::{instance}")),
            0.0f64.to_bits(),
        ));
        let value2 = self.inner.input(InputDesc::Native(
            crate::attrmap::intern(&format!("fv2::{instance}")),
            0.0f64.to_bits(),
        ));
        let field = &skill.fields[index];
        let attack_base = field.attack_base.clone();
        let attr_prop = field.attr_prop.clone();
        let tags = field.tags.clone();
        let format = field.format.clone();
        let base_value = if attack_base.as_deref() == Some("角色") {
            self.merged(instance, spec, "攻击")?
        } else if attack_base.as_deref() == Some("近战") || attack_base.as_deref() == Some("远程")
        {
            let merged_attack = self.merged(instance, spec, "攻击")?;
            let slot = attack_base.as_deref().unwrap_or("近战");
            let weapon_attack = self.lower_weapon_temp_attack(spec, Some(slot))?;
            self.inner.add(merged_attack, weapon_attack)
        } else if attr_prop.is_none() {
            // tag 武器归属同律面板（`patkBase` 绑定静态消解）
            let base_key = match namespace {
                Some(ns) => self.bind_key_static(ns, &spec.field_name, namespace, &tags),
                None => {
                    if tags.iter().any(|tag| tag == "武器") {
                        if tags.iter().any(|tag| tag == "近战") {
                            "近战".to_string()
                        } else if tags.iter().any(|tag| tag == "远程") {
                            "远程".to_string()
                        } else if self.inner.ctx.skill_weapon.is_some() {
                            "同律".to_string()
                        } else {
                            String::new()
                        }
                    } else {
                        String::new()
                    }
                }
            };
            let merged_attack = self.merged(instance, spec, "攻击")?;
            let weapon_attack = if base_key.is_empty() && namespace.is_none() {
                self.lower_weapon_temp_attack(spec, None)?
            } else {
                self.lower_weapon_temp_attack(spec, Some(base_key.as_str()))?
            };
            self.inner.add(merged_attack, weapon_attack)
        } else if attr_prop.as_deref() == Some("生命") {
            self.merged(instance, spec, "生命")?
        } else if attr_prop.as_deref() == Some("防御") {
            self.merged(instance, spec, "防御")?
        } else {
            zero
        };
        // 格式串字段回退 Native：占位符把运行时缩放值烙入展开串，
        // 负号/NaN/Inf 改变串结构——快路成败与数值耦合，无法静态消解
        if format.is_some() {
            return Err(());
        }
        let base_damage = {
            let product = self.inner.mul(value1, base_value);
            self.inner.add(product, value2)
        };
        // 治疗判定按解析后的字段名：`e::持续` 命中 `持续治疗` 字段时
        // 解释器按治疗结算（无防御系数）——请求文本不含「治疗」后缀，
        // 用请求文本判定会把治疗误乘防御。
        if field.name.ends_with("治疗") {
            return Ok(base_damage);
        }
        let defense = self.lower_defense(instance, spec)?;
        Ok(self.inner.mul(base_damage, defense))
    }

    /// 基值×防御：编译成功用编译值，失败回退 Native 输入（harness 解释器供值）。
    fn baseval_or_native(&mut self, instance: u32, spec: &DamageSpec) -> V {
        match self.lower_baseval(instance, spec) {
            Ok(value) => value,
            Err(()) => self.inner.input(InputDesc::Native(
                crate::attrmap::intern(&format!("baseval::{instance}")),
                0.0f64.to_bits(),
            )),
        }
    }

    /// DOT 单来源武器面板的其余属性元素种数：
    /// 六元素追伤分量中「有限且非零且 != 角色元素」的个数（`dot_other_element_count` 逐字；
    /// 元素 != 角色元素是静态判定，编译期裁剪）。
    fn lower_dot_elements(&mut self, slot: &str) -> V {
        const ELEMENTS: [&str; 6] = ["火", "水", "雷", "风", "光", "暗"];
        let char_element = self.inner.ctx.char.element.as_str();
        let mut count = self.constant(0.0);
        for (index, key) in crate::additional_damage::ELEMENT_KEYS.iter().enumerate() {
            if ELEMENTS[index] == char_element {
                continue;
            }
            let value = self.panel_read(slot, key);
            let zero = self.constant(0.0);
            // 有限判定：x - x == 0（inf-inf=NaN、NaN 传播，eq 对 NaN 恒假）
            let finite = {
                let diff = self.inner.sub(value, value);
                self.inner.eq_f(diff, zero)
            };
            let nonzero = self.inner.nonzero(value);
            let both = self.inner.and01(finite, nonzero);
            count = self.inner.add(count, both);
        }
        count
    }

    /// `dot_resistance_factor` 的 factor 分量：max((1 - resistance) + weakness, 0)。
    /// `1 - resistance` 静态精确折叠（0.5/-4 为二进制分数）。
    fn dot_resist_part(&mut self, resistance: f64, weakness: V) -> V {
        let base = self.constant(1.0 - resistance);
        let sum = self.inner.add(base, weakness);
        let zero = self.constant(0.0);
        self.inner.max_f(sum, zero)
    }

    /// DOT 抗性区（`dot_resistance_factor` 逐字）：抗性 0 直出；负抗转属逆（等效 0.5）；
    /// 正抗转属克（等效 -4），convert clamp 01 线性混合。
    fn lower_dot_resistance(&mut self, weakness: V) -> V {
        let zero = self.constant(0.0);
        let one = self.constant(1.0);
        let enemy_resistance = self.inner.ctx.settings.enemy_resistance;
        if enemy_resistance == 0.0 {
            return self.dot_resist_part(0.0, weakness);
        }
        let (key, flipped) = if enemy_resistance < 0.0 {
            ("转属逆", 0.5)
        } else {
            ("转属克", -4.0)
        };
        let raw = self.inner.attr(key);
        let convert = self.inner.clamp_f(raw, zero, one);
        let base_factor = self.dot_resist_part(enemy_resistance, weakness);
        let flipped_factor = self.dot_resist_part(flipped, weakness);
        let t1 = self.inner.sub(one, convert);
        let t2 = self.inner.mul(t1, base_factor);
        let t3 = self.inner.mul(convert, flipped_factor);
        self.inner.add(t2, t3)
    }

    /// `build_dot_source` 逐字：cap = hidden ? 0 : 1/(0.4×触发)；
    /// effective = min(freq×(doubled ? 2 : 1), cap)；doubled = !hidden && has_additional。
    /// 返回 (cap, effective_freq, other_freq, weapon_attack)；other_freq 技能来源恒 0。
    #[allow(clippy::too_many_arguments)]
    fn dot_build_source(
        &mut self,
        trigger: V,
        freq_setting: f64,
        other_elements: V,
        weapon_attack: V,
        is_skill: bool,
        has_additional: V,
    ) -> (V, V, V, V) {
        let zero = self.constant(0.0);
        let one = self.constant(1.0);
        let two = self.constant(2.0);
        let hidden = self.inner.le(trigger, zero);
        let point4 = self.constant(0.4);
        let denom = self.inner.mul(point4, trigger);
        let cap_value = self.inner.div_raw(one, denom);
        let cap = self.inner.select_nz(hidden, zero, cap_value);
        let freq = self.constant(freq_setting.max(0.0));
        let double_mult = self.inner.select_nz(has_additional, two, one);
        let multiplier = self.inner.select_nz(hidden, one, double_mult);
        let scaled = self.inner.mul(freq, multiplier);
        let effective = self.inner.min_f(scaled, cap);
        let other = if is_skill {
            zero
        } else {
            self.inner.mul(effective, other_elements)
        };
        (cap, effective, other, weapon_attack)
    }

    /// `dot_damage` 编译形态：`dot_frequencies` 频率分解 + 抗性/乘区装配逐字。
    ///
    /// 全部读取走求值上下文口径：角色属性 = `InputDesc::Attr`（harness `char` 表，
    /// 与解释器 `self.attrs` 同源）；武器面板 = `InputDesc::Panel`（`panels_map` 与
    /// `calculate_weapon_attributes(slot)` 口径逐项一致——选中槽同为 code 回填面板）。
    fn lower_dot(&mut self, namespace: Option<&str>) -> Result<V, ()> {
        // namespace 来源过滤（静态）：未命中来源集为空 → 0（频率/抗性机件结果全部丢弃，
        // 编译期直接折常量）
        let selected: Vec<usize> = match namespace {
            None => vec![0, 1, 2, 3],
            Some("角色") | Some("char") | Some("character") => vec![0],
            Some("melee") | Some("近战") => vec![1],
            Some("ranged") | Some("远程") => vec![2],
            Some("skillweapon") | Some("同律") => vec![3],
            Some(_) => vec![],
        };
        if selected.is_empty() {
            return Ok(self.constant(0.0));
        }
        let ctx = self.inner.ctx;
        let zero = self.constant(0.0);
        let one = self.constant(1.0);
        let dot = &ctx.settings.dot_settings;
        let char_element = ctx.char.element.as_str();
        let is_light_or_dark = char_element == "光" || char_element == "暗";

        // has_additional（1.0/0.0 判定值）：force 静态 / 光暗 MOD 七分量直读 / 其余聚合只读键
        let has_additional = if dot.force_own_additional_damage {
            one
        } else if is_light_or_dark {
            let sum = self.inner.input(InputDesc::Native(
                crate::attrmap::intern("dotmodadd"),
                0.0f64.to_bits(),
            ));
            self.inner.gt(sum, zero)
        } else {
            let total = self
                .inner
                .input(InputDesc::TotalBonus(crate::attrmap::intern(
                    crate::additional_damage::LEGACY_KEY,
                )));
            self.inner.gt(total, zero)
        };

        // 四来源（技能/近战/远程/同律）触发与攻击、元素种数读取
        let skill_trigger = {
            let raw = self.inner.attr("技能触发");
            self.inner.max_f(raw, zero)
        };
        let melee_trigger = {
            let raw = self.panel_read("近战", "触发");
            self.inner.clamp_f(raw, zero, one)
        };
        let ranged_trigger = {
            let raw = self.panel_read("远程", "触发");
            self.inner.clamp_f(raw, zero, one)
        };
        let skillw_trigger = {
            let raw = self.panel_read("同律", "触发");
            self.inner.clamp_f(raw, zero, one)
        };
        let melee_attack = self.panel_read("近战", "攻击");
        let ranged_attack = self.panel_read("远程", "攻击");
        let skillw_attack = self.panel_read("同律", "攻击");
        let melee_elements = self.lower_dot_elements("近战");
        let ranged_elements = self.lower_dot_elements("远程");
        let skillw_elements = self.lower_dot_elements("同律");

        let sources = [
            self.dot_build_source(skill_trigger, dot.skill, zero, zero, true, has_additional),
            self.dot_build_source(
                melee_trigger,
                dot.melee,
                melee_elements,
                melee_attack,
                false,
                has_additional,
            ),
            self.dot_build_source(
                ranged_trigger,
                dot.ranged,
                ranged_elements,
                ranged_attack,
                false,
                has_additional,
            ),
            self.dot_build_source(
                skillw_trigger,
                dot.skillweapon,
                skillw_elements,
                skillw_attack,
                false,
                has_additional,
            ),
        ];
        // 共享上限 = 各来源 cap 的 fold(max)（初值 0，按来源序）；技能→近战→远程→同律填充
        let mut cap_max = zero;
        for (cap, _, _, _) in &sources {
            cap_max = self.inner.max_f(cap_max, *cap);
        }
        let mut remaining = cap_max;
        let mut own_freqs: Vec<V> = Vec::with_capacity(4);
        for (_, effective, _, _) in &sources {
            let own = self.inner.min_f(*effective, remaining);
            remaining = self.inner.sub(remaining, own);
            own_freqs.push(own);
        }

        // 抗性区：自身 = 角色元素弱点 + 全属性弱点；其余 = 仅全属性弱点
        let penetration = {
            let attr = self.inner.attr("属性穿透");
            self.inner.add(one, attr)
        };
        let own_weakness = {
            let own_key = format!("{char_element}属性弱点");
            let own = self.inner.attr(&own_key);
            let all = self.inner.attr("全属性弱点");
            self.inner.add(own, all)
        };
        let all_weakness = self.inner.attr("全属性弱点");
        let own_zone = {
            let resistance = self.lower_dot_resistance(own_weakness);
            let product = self.inner.mul(resistance, penetration);
            self.inner.max_f(product, zero)
        };
        // 其余属性抗性（`other_dot_resistance_factor` 逐字）：种数取武器来源最大值；
        // 抗性 0 或种数 <= 0 → normal；负抗全翻转 0.5；正抗一种 -4 其余原抗性取均值
        let other_count = {
            let mut acc = zero;
            for elements in [melee_elements, ranged_elements, skillw_elements] {
                acc = self.inner.max_f(acc, elements);
            }
            acc
        };
        let other_zone = {
            let normal = {
                let resistance = self.lower_dot_resistance(all_weakness);
                self.inner.max_f(resistance, zero)
            };
            let enemy_resistance = ctx.settings.enemy_resistance;
            let base = if enemy_resistance == 0.0 {
                normal
            } else if enemy_resistance < 0.0 {
                let flipped_base = self.constant(1.0 - 0.5);
                let sum = self.inner.add(flipped_base, all_weakness);
                let flipped = self.inner.max_f(sum, zero);
                let count_positive = self.inner.gt(other_count, zero);
                self.inner.select_nz(count_positive, flipped, normal)
            } else {
                let flipped_base = self.constant(1.0 - -4.0);
                let sum = self.inner.add(flipped_base, all_weakness);
                let flipped = self.inner.max_f(sum, zero);
                let t1 = self.inner.sub(other_count, one);
                let t2 = self.inner.mul(normal, t1);
                let numerator = self.inner.add(flipped, t2);
                let mean = self.inner.div_raw(numerator, other_count);
                let count_positive = self.inner.gt(other_count, zero);
                self.inner.select_nz(count_positive, mean, normal)
            };
            self.inner.mul(base, penetration)
        };
        let season = {
            let attr = self.inner.attr("赛季增伤");
            let sum = self.inner.add(one, attr);
            self.inner.max_f(sum, zero)
        };
        // 昂扬/背水：hp 取 settings 静态（dot_damage 不传 hp_percent），clamp 常量折叠
        let hp = self.constant(ctx.settings.hp_percent);
        let hp_boost = self.inner.clamp_f(hp, zero, one);
        let quarter = self.constant(0.25);
        let hp_desperate = self.inner.clamp_f(hp, quarter, one);
        let boost = {
            let boost_attr = self.inner.attr("昂扬");
            let product = self.inner.mul(boost_attr, hp_boost);
            self.inner.add(one, product)
        };
        let desperate = {
            let desperate_attr = self.inner.attr("背水");
            let four = self.constant(4.0);
            let t1 = self.inner.mul(four, desperate_attr);
            let t2 = self.inner.sub(one, hp_desperate);
            let three_half = self.constant(1.5);
            let t3 = self.inner.sub(three_half, hp_desperate);
            let t12 = self.inner.mul(t1, t2);
            let product = self.inner.mul(t12, t3);
            self.inner.add(one, product)
        };
        let hp_more = self.inner.mul(boost, desperate);
        let fullness = self.inner.input(InputDesc::Attr(
            crate::attrmap::intern("充盈威力"),
            1.0f64.to_bits(),
        ));
        let attack = self.inner.attr("攻击");
        let faction_key = crate::context::faction_bonus_key_for_enemy(ctx.enemy.faction);
        let char_faction = {
            let discrimination = self.inner.attr("歧视");
            match faction_key {
                Some(key) => {
                    let specific = self.inner.attr(key);
                    self.inner.add(discrimination, specific)
                }
                None => discrimination,
            }
        };
        let increase = self.inner.attr("增伤");
        let base_increase = {
            let t = self.inner.add(one, increase);
            self.inner.add(t, char_faction)
        };
        // 逐来源装配：(attack+watk)×0.2×6×4×充盈×增伤×hp_more × (own×own_zone+other×other_zone) × 赛季
        let mut total = zero;
        for index in selected {
            let (_, _, other_freq, weapon_attack) = &sources[index];
            let own_freq = own_freqs[index];
            let scope_key = match index {
                1 => Some("近战"),
                2 => Some("远程"),
                3 => Some(
                    ctx.skill_weapon
                        .as_ref()
                        .map(|w| w.kind.as_str())
                        .unwrap_or("同律"),
                ),
                _ => None,
            };
            let mod_bonus = match scope_key {
                Some(scope) => {
                    let mut acc = self.inner.input(InputDesc::ScopedMods(
                        crate::attrmap::intern("歧视"),
                        crate::attrmap::intern(scope),
                    ));
                    if let Some(key) = faction_key {
                        let specific = self.inner.input(InputDesc::ScopedMods(
                            crate::attrmap::intern(key),
                            crate::attrmap::intern(scope),
                        ));
                        acc = self.inner.add(acc, specific);
                    }
                    acc
                }
                None => zero,
            };
            let damage_increase = self.inner.add(base_increase, mod_bonus);
            let base = {
                let t1 = self.inner.add(attack, *weapon_attack);
                let c02 = self.constant(0.2);
                let t2 = self.inner.mul(t1, c02);
                let c6 = self.constant(6.0);
                let t3 = self.inner.mul(t2, c6);
                let c4 = self.constant(4.0);
                let t4 = self.inner.mul(t3, c4);
                let t5 = self.inner.mul(t4, fullness);
                let t6 = self.inner.mul(t5, damage_increase);
                self.inner.mul(t6, hp_more)
            };
            let zone = {
                let t1 = self.inner.mul(own_freq, own_zone);
                let t2 = self.inner.mul(*other_freq, other_zone);
                self.inner.add(t1, t2)
            };
            let contribution = {
                let t = self.inner.mul(base, zone);
                self.inner.mul(t, season)
            };
            total = self.inner.add(total, contribution);
        }
        Ok(total)
    }

    /// 自定义变量内联：递归展开 AST（循环 → 回退；解析/校验失败 → 0；非有限值 select 归零）。
    /// 总节点预算：深度上限挡不住 `vN=vPrev+vPrev` 的指数膨胀（16 层即百万节点），
    /// 超预算回退解释器（解释器按变量缓存线性求值）。
    fn lower_variable(&mut self, name: &str) -> Result<V, ()> {
        // 引用本体消耗 1，展开体按节点数计费（验证/下降成本随体规模）——
        // 小型变量线性链远在限内，`vN=vPrev+vPrev` 指数链快速耗尽回退。
        let body_cost = self
            .variable_asts
            .get(name)
            .map(|ast| ast_node_count(ast))
            .unwrap_or(1)
            .max(1);
        self.work_budget = self.work_budget.saturating_sub(1 + body_cost);
        if self.work_budget == 0 {
            return Err(());
        }
        if self.resolving.iter().any(|item| item == name) {
            // 循环引用：解释器按变量缓存的序敏感语义求值（先求者冻结展开点），
            // 编译期展开无法复现该顺序——回退解释器。
            return Err(());
        }
        if self.depth >= MAX_DEPTH {
            return Err(());
        }
        let Some(ast) = self.variable_asts.get(name).cloned() else {
            // 解析失败/缺失：解释器按 0（变量缓存同口径）
            return Ok(self.constant(0.0));
        };
        if crate::expr_compile::validate_static(
            &ast,
            self.inner.ctx,
            self.inner.skill_keys,
            self.inner.panel_keys,
        )
        .is_err()
        {
            return Ok(self.constant(0.0));
        }
        self.resolving.push(name.to_string());
        self.depth += 1;
        let value = self.lower_node_target(&ast);
        self.depth -= 1;
        self.resolving.pop();
        let value = value?;
        // 非有限值归零：`select(isnan|±inf)` —— is_finite ⟺ 非 NaN 且非 ±inf；
        // inf 检测：x - x = NaN（inf）vs 0（有限）——用 isnan(x-x) 统一覆盖 NaN/inf
        let diff = self.inner.sub(value, value);
        let bad = self.inner.is_nan_op(diff);
        let zero = self.constant(0.0);
        Ok(self.inner.select_nz(bad, zero, value))
    }

    /// 目标会话 AST 分派（含伤害系数乘法 / 临时属性作用域 / hp()）。
    fn lower_node_target(&mut self, node: &AstNode) -> Result<V, ()> {
        match node {
            AstNode::Number(value) => Ok(self.constant(*value)),
            AstNode::Binary {
                operator,
                left,
                right,
            } => {
                let lhs = self.lower_node_target(left)?;
                let rhs = self.lower_node_target(right)?;
                Ok(match operator.as_str() {
                    "+" => self.inner.add(lhs, rhs),
                    "-" => self.inner.sub(lhs, rhs),
                    "*" => self.inner.mul(lhs, rhs),
                    "/" => self.inner.div_z(lhs, rhs),
                    "%" => self.inner.mod_z(lhs, rhs),
                    "//" => self.inner.floor_div_z(lhs, rhs),
                    _ => return Err(()),
                })
            }
            AstNode::Unary { operator, argument } => {
                let value = self.lower_node_target(argument)?;
                Ok(match operator.as_str() {
                    "+" => value,
                    "-" => self.inner.neg(value),
                    _ => return Err(()),
                })
            }
            AstNode::Property {
                name,
                namespace,
                force_attr,
            } => {
                let ns = namespace.as_deref();
                let value = self.lower_identity_target(name, ns, *force_attr)?;
                if !force_attr {
                    // 自定义变量直接返回（无系数乘法）
                    if namespace.is_none() && self.inner.ctx.custom_variables.contains_key(name) {
                        return Ok(value);
                    }
                    // 伤害字段：基值 × 期望成员系数
                    if self.is_damage_field_static(name, ns) {
                        let coefficient = self.lower_damage_coefficient(name, ns, None)?;
                        return Ok(self.inner.mul(value, coefficient));
                    }
                }
                Ok(value)
            }
            AstNode::Function { name, args, .. } => {
                let mut values = Vec::with_capacity(args.len());
                for arg in args {
                    values.push(self.lower_node_target(arg)?);
                }
                Ok(match name.as_str() {
                    "min" => {
                        let mut acc = self.constant(f64::INFINITY);
                        for value in values {
                            acc = self.inner.min_f(acc, value);
                        }
                        acc
                    }
                    "max" => {
                        let mut acc = self.constant(f64::NEG_INFINITY);
                        for value in values {
                            acc = self.inner.max_f(acc, value);
                        }
                        acc
                    }
                    "floor" => {
                        let first = values
                            .first()
                            .copied()
                            .unwrap_or_else(|| self.constant(f64::NAN));
                        self.inner.floor(first)
                    }
                    "ceil" => {
                        let first = values
                            .first()
                            .copied()
                            .unwrap_or_else(|| self.constant(f64::NAN));
                        self.inner.ceil(first)
                    }
                    "or" => {
                        if values.is_empty() {
                            self.constant(f64::NAN)
                        } else {
                            let last = *values.last().expect("non-empty");
                            let mut acc = last;
                            for value in values[..values.len() - 1].iter().rev() {
                                acc = self.inner.select_nz(*value, *value, acc);
                            }
                            acc
                        }
                    }
                    "log" => {
                        let first = values
                            .first()
                            .copied()
                            .unwrap_or_else(|| self.constant(f64::NAN));
                        self.inner.unary(XOp::Ln, first, |x| x.ln())
                    }
                    "power" => {
                        let first = values
                            .first()
                            .copied()
                            .unwrap_or_else(|| self.constant(f64::NAN));
                        let second = values
                            .get(1)
                            .copied()
                            .unwrap_or_else(|| self.constant(f64::NAN));
                        self.inner
                            .binary(XOp::PowF, first, second, |x, y| x.powf(y))
                    }
                    // hp(x) = (1 + 4×背水×(1-hp)×(1.5-hp))[hp clamp 0.25..1] × (1 + 昂扬×hp)[clamp 0..1]
                    "hp" => {
                        let first = values
                            .first()
                            .copied()
                            .unwrap_or_else(|| self.constant(f64::NAN));
                        let zero = self.constant(0.0);
                        let one = self.constant(1.0);
                        let hp_boost = self.inner.clamp_f(first, zero, one);
                        let quarter = self.constant(0.25);
                        let hp_desperate = self.inner.clamp_f(first, quarter, one);
                        let boost_attr = self.attr_read("昂扬")?;
                        let desperate_attr = self.attr_read("背水")?;
                        let desperate = {
                            let four = self.constant(4.0);
                            let t1 = self.inner.mul(four, desperate_attr);
                            let t2 = self.inner.sub(one, hp_desperate);
                            let three_half = self.constant(1.5);
                            let t3 = self.inner.sub(three_half, hp_desperate);
                            let t12 = self.inner.mul(t1, t2);
                            let product = self.inner.mul(t12, t3);
                            self.inner.add(one, product)
                        };
                        let boost = {
                            let product = self.inner.mul(boost_attr, hp_boost);
                            self.inner.add(one, product)
                        };
                        self.inner.mul(desperate, boost)
                    }
                    // 自定义函数：目标会话 functions 在场——形参作用域机制不进编译面，回退
                    _ => return Err(()),
                })
            }
            AstNode::MemberAccess { object, property } => {
                let Some((name, namespace, force_attr)) = property_parts_target(object) else {
                    // 临时属性对象上的成员访问（`[攻击]{...}.未暴击未触发` / `.初始值`）：
                    // 解释器解包临时对象后按成员系数/字段初始值结算，
                    // 裸降对象会吞掉成员语义——回退。
                    if matches!(object.as_ref(), AstNode::TemporaryAttributes { .. }) {
                        return Err(());
                    }
                    return self.lower_node_target(object);
                };
                let ns = namespace.as_deref();
                let object_value = self.lower_identity_target(&name, ns, force_attr)?;
                if property == "原值" {
                    return Ok(object_value);
                }
                if property == "初始值" {
                    // `!` 强制属性读不改变 `.初始值` 语义（解释器 field_of 无 force_attr 分支）：
                    // 字段 lookup 不得被 force_attr 门控，否则属性缺失时把字段初始值错成 0。
                    if let Some((skill, index)) = self.inner.find_field(&name, ns) {
                        return Ok(self.constant(skill.fields[index].initial_value));
                    }
                    // 静态表查不到但技能运行时派生（召唤物）：生成期初始值编译期
                    // 不可得——回退解释器（`object_value` 恒 0 低于派生初始值即错值）。
                    let key = match ns {
                        Some(ns) => self
                            .inner
                            .skill_keys
                            .get(ns)
                            .cloned()
                            .unwrap_or_else(|| ns.to_string()),
                        None => self.inner.ctx.settings.base_name.clone(),
                    };
                    if self
                        .inner
                        .ctx
                        .all_skills()
                        .any(|skill| skill.safe_name == key && skill.summon.is_some())
                    {
                        return Err(());
                    }
                    return Ok(object_value);
                }
                if force_attr || !self.is_damage_field_static(&name, ns) {
                    return Ok(object_value);
                }
                let coefficient = self.lower_damage_coefficient(&name, ns, Some(property))?;
                Ok(self.inner.mul(object_value, coefficient))
            }
            AstNode::TemporaryAttributes { target, attributes } => {
                // 键值静态折叠：值必须是数字字面量（非常量无法离线求值——回退）；
                // 同键 += 按声明序 IEEE 常数折叠（与 merge_temporary 的 entry 累加逐位同序）；
                // 自属性追伤折角色元素键、聚合/计数键惰性忽略
                let saved = self.temporary.clone();
                for (attr_name, value_node) in attributes {
                    // 常量折叠：解释器逐字 IEEE 语义（除零归零 / 取模除零归零 / 整除地板）。
                    // 编译期按同序同指令折叠与解释器逐位一致——临时属性值本就是数字常量
                    // 域，`{触发:+9}` 的一元符形态不得再把整条目标编译拖回解释器。
                    let Some(literal) = const_fold_numeric(value_node) else {
                        self.temporary = saved;
                        return Err(());
                    };
                    let folded =
                        crate::additional_damage::fold_key(attr_name, &self.inner.ctx.char.element);
                    if folded == crate::additional_damage::LEGACY_KEY
                        || folded == crate::additional_damage::COUNT_KEY
                    {
                        continue;
                    }
                    let key = folded.to_string();
                    match self.temporary.iter_mut().find(|(name, _)| *name == key) {
                        Some(existing) => {
                            let merged = f64::from_bits(existing.1) + literal;
                            existing.1 = merged.to_bits();
                        }
                        None => self.temporary.push((key, literal.to_bits())),
                    }
                }
                let value = self.lower_node_target(target);
                self.temporary = saved;
                value
            }
        }
    }

    /// `is_damage_skill_field` 静态形态（伪字段/武器关键词/字段名以伤害结尾）。
    fn is_damage_field_static(&self, name: &str, namespace: Option<&str>) -> bool {
        if matches!(name, "[攻击]" | "[防御]" | "[生命]")
            || crate::ast_eval::weapon_damage_field_base(name).is_some()
        {
            return true;
        }
        self.inner
            .find_field(name, namespace)
            .is_some_and(|(skill, index)| skill.fields[index].name.ends_with("伤害"))
    }
}

/// 数字常量子表达式编译期折叠（解释器 `eval` 的 IEEE 语义逐字）：
/// 除零 / 取模除零 / 整除除零均归零；非数字节点（属性引用等）返回 None。
fn const_fold_numeric(node: &AstNode) -> Option<f64> {
    match node {
        AstNode::Number(value) => Some(*value),
        AstNode::Binary {
            operator,
            left,
            right,
        } => {
            let lhs = const_fold_numeric(left)?;
            let rhs = const_fold_numeric(right)?;
            match operator.as_str() {
                "+" => Some(lhs + rhs),
                "-" => Some(lhs - rhs),
                "*" => Some(lhs * rhs),
                "/" => Some(if rhs != 0.0 { lhs / rhs } else { 0.0 }),
                "%" => Some(if rhs != 0.0 { lhs % rhs } else { 0.0 }),
                "//" => Some(if rhs != 0.0 { (lhs / rhs).floor() } else { 0.0 }),
                _ => None,
            }
        }
        AstNode::Unary { operator, argument } => {
            let value = const_fold_numeric(argument)?;
            match operator.as_str() {
                "+" => Some(value),
                "-" => Some(-value),
                _ => None,
            }
        }
        _ => None,
    }
}

/// 成员访问对象的字段三元组（`property_context` 编译形态——临时属性对象
/// 在 lower_node_target 的 TemporaryAttributes 分派已处理嵌套，这里只认裸 Property）。
fn property_parts_target(node: &AstNode) -> Option<(String, Option<String>, bool)> {
    match node {
        AstNode::Property {
            name,
            namespace,
            force_attr,
        } => Some((name.clone(), namespace.clone(), *force_attr)),
        _ => None,
    }
}

// ---------- 编译入口 ----------

/// 编译目标函数表达式（`Evaluator::new` 完整会话语义）。
///
/// `skill_keys`/`panel_keys`/`variable_asts` 为装配期静态表（与解释器同批构建）。
/// 语义复制失败（伤害面/函数/协战读取等）返回 `Fallback`，调用方回退解释器。
pub(crate) fn compile_target(
    ctx: &BuildContext<'_>,
    expression: &str,
    skill_keys: &HashMap<String, String>,
    panel_keys: &HashMap<String, String>,
    variable_asts: &HashMap<String, Arc<AstNode>>,
) -> TargetOutcome {
    if expression.is_empty() {
        return TargetOutcome::Fallback;
    }
    let Ok(ast) = crate::ast_eval::parse_cached(expression) else {
        // 解析失败必须回退解释器： 的错误透出（errors 表）
        // 依赖解释器 Err 路径，编译成常量 0 会吞掉错误语义
        return TargetOutcome::Fallback;
    };
    if crate::expr_compile::validate_static(&ast, ctx, skill_keys, panel_keys).is_err() {
        // 命名空间校验失败：解释器 Err 语义（team income 等严格调用方依赖
        // 错误透出）——编译成常量 0 会把错误吞成数值结果，必须回退。
        return TargetOutcome::Fallback;
    }
    let mut lowerer = TargetLowerer {
        inner: Lowerer {
            ops: Vec::new(),
            inputs: Vec::new(),
            input_index: HashMap::new(),
            ctx,
            skill_keys,
            panel_keys,
        },
        instances: Vec::new(),
        instance_index: HashMap::new(),
        instance_slots: HashMap::new(),
        resolving: Vec::new(),
        variable_asts,
        temporary: Vec::new(),
        depth: 0,
            work_budget: VARIABLE_WORK_BUDGET,
    };
    let Ok(value) = lowerer.lower_node_target(&ast) else {
        return TargetOutcome::Fallback;
    };
    let result = lowerer.inner.materialize(value);
    TargetOutcome::Compiled(TargetProgram {
        program: crate::expr_compile::Program {
            ops: lowerer.inner.ops,
            inputs: lowerer.inner.inputs,
            result,
            extra_results: Vec::new(),
        },
        instances: lowerer.instances,
    })
}

#[cfg(test)]
mod tests {
    use super::damage_member_index;

    /// 成员别名表与解释器 `member_value` 的「非/低→未」展开矩阵逐字同形：
    /// 双位置组合是 3×3=9 种，「低暴击非触发」位曾因笔误写成「低暴击非暴击」——
    /// 该别名命中编译零系数且不回退解释器，目标求值静默归零。
    #[test]
    fn damage_member_alias_matrix() {
        // 单位置与双词
        assert_eq!(damage_member_index(Some("未暴击")), Some(4));
        assert_eq!(damage_member_index(Some("低触发")), Some(7));
        assert_eq!(damage_member_index(Some("暴击触发")), Some(3));
        // 触发×暴击 3×3 矩阵的代表格（笔误高发位）
        assert_eq!(damage_member_index(Some("低暴击非触发")), Some(0));
        assert_eq!(damage_member_index(Some("低暴击未触发")), Some(0));
        assert_eq!(damage_member_index(Some("低暴击低触发")), Some(0));
        assert_eq!(damage_member_index(Some("未触发低暴击")), Some(0));
        assert_eq!(damage_member_index(Some("暴击低触发")), Some(1));
        assert_eq!(damage_member_index(Some("低触发暴击")), Some(1));
        assert_eq!(damage_member_index(Some("低暴击触发")), Some(2));
        // 无此组合（笔误形态不得复活）
        assert_eq!(damage_member_index(Some("低暴击非暴击")), None);
        // 默认期望
        assert_eq!(damage_member_index(None), Some(8));
    }
}
