//! 表达式求值：目标函数、自定义变量与伤害字段的动态解析。
//! **与 [`crate::ast_parser`] 的分工**：那个模块是「静态表求值」——调用方把属性 / 技能 /
//! 武器面板预先算成表，引擎只查表。但构筑里的伤害字段**不能预先算**：
//! `[萨麦尔]S级蓄力攻击伤害` 的值取决于该字段的 tag（是否召唤物 / 是否充盈）、
//! 字段上的临时属性（`{转属克:1}`）、以及该字段属于技能还是武器——
//! 这些都要在**求值现场**才能确定。
//! 因此本模块复用 `expr` 的**词法 / 语法分析**（`parse_expression`），自己实现求值：
//! 字段解析时按上游顺序回查技能字段 → 武器面板 → 角色属性，命中伤害字段就现场调
//! [`super::damage`] 算出伤害与防御乘区。这样两边不会漂移，也不重复写一遍解析器。

use std::collections::HashMap;
use std::sync::Arc;

use crate::ast_parser::{AstNode, parse_expression, strip_brackets};

use super::attributes::WeaponAttributes;
use super::carried::OWNER_NAMESPACE;
use super::context::{BuildContext, WeaponRef};
use super::damage::{DamageCalcOptions, DamageResult};
use super::models::{AttrMap, BuffFieldConditional, is_multiplicative_attr};

/// 求值时的字段临时属性（`[攻击]{增伤:0.2}`）。
pub type TemporaryAttrs = HashMap<String, f64>;

/// 依赖当前角色面板的括号伪字段：协战命名空间下不可读（一律 0）。
fn is_main_panel_pseudo_field(name: &str) -> bool {
    matches!(
        name,
        "[攻击]" | "[防御]" | "[生命]" | "[近战]" | "[远程]" | "[同律]"
    )
}

/// 字段引用：共享字段表 + 下标，克隆只加引用计数（避免每次查找深拷贝 `SkillField`）。
#[derive(Debug, Clone)]
struct FieldRef {
    fields: Arc<Vec<super::models::SkillField>>,
    index: usize,
}

impl FieldRef {
    #[inline]
    fn get(&self) -> &super::models::SkillField {
        &self.fields[self.index]
    }
}

/// 跨求值会话的持久缓存宿主；挂在 `BuildContext` 上随装配存活。
///
/// 值依赖缓存分两类：表达式结果（`expr`）按读取集逐键校验、输入不变即免重估——
/// 收敛迭代与探针复用的核心；其余缓存（字段表 / 伤害 / 防御 / 变量…）无读取集校验，
/// 按 `(memo.version, attrs 是否过 code)` 时代整批失效。解析产物（AST / 函数表）
/// 是装配常量，跨时代天然有效。
#[derive(Debug, Clone, Default)]
pub(crate) struct EvalStore {
    /// 各技能按当前属性算好的字段表（键为 `safeName`），随输入快照戳记：
    /// 快照逐位一致即跨时代复用（探针间大头收益），不一致懒重建。按表达式实际引用懒建。
    /// 缓存身份含技能列表 Arc 强引用：MOD 技能替换（同名单技能字段数值改写）
    /// 不动输入快照四要素——ptr_eq 失配即拒用；缓存持引用则旧分配存活，
    /// 替换列表的 ptr_eq 恒假（地址复用不可假同）。
    skill_fields: HashMap<
        String,
        (
            FieldInputsSnapshot,
            Arc<Vec<super::models::SkillField>>,
            Arc<crate::context::SkillLists>,
        ),
    >,
    /// 字段查找缓存：`命名空间::字段名` → 共享字段引用。
    field_cache: HashMap<String, Option<FieldRef>>,
    /// 条件BUFF属性增量缓存：同一字段名在一次求值内只汇总一次（上游 `conditionalBuffCache`）。
    conditional_buff_cache: HashMap<String, Option<AttrMap>>,
    /// 伤害缓存：`字段键::字段名` → (外露快照, 返回值)。外露快照是充盈缩放前的
    /// 明细（冷路径 `last_damage` 口径），返回值是缩放后的伤害——
    /// 两者必须分开存，命中恢复外露快照时不能混入缩放值。
    damage_cache: HashMap<String, (DamageResult, DamageResult)>,
    /// 防御乘区缓存：`是否技能::命名空间::字段名` → 乘区。
    def_cache: HashMap<String, f64>,
    /// 自定义变量值。
    variable_cache: HashMap<String, f64>,
    /// 武器细分乘区（普攻/蓄力/… × 增伤/独立增伤）按字段缓存。
    attack_type_cache: HashMap<String, (f64, f64)>,
    /// 值依赖缓存的时代签名：(memo 版本, attrs 快照是否已过 code)。版本翻转即整批失效。
    epoch: Option<(u64, bool)>,
    /// 表达式结果缓存：`(BUFF 下标, 键)` → 读取集 + 结果。不走时代——
    /// 校验逐键重读输入，跨版本/跨探针命中正是收敛提速的来源。
    pub(crate) expr_cache: HashMap<(usize, String, String), ExprEntry>,
    /// volatile 表达式的读取手表留存：不缓存值（输入不可逐位校验），
    /// 但读取键集完整记录过——键级闭集分析据此覆盖其读取面。
    pub(crate) volatile_reads: HashMap<(usize, String, String), Vec<(Watch, u64)>>,
}

impl EvalStore {
    /// 攻击细分乘区缓存的只读迭代（探针复用校验的快照捕获用）。
    pub(crate) fn attack_type_entries(&self) -> impl Iterator<Item = (&str, (f64, f64))> + '_ {
        self.attack_type_cache
            .iter()
            .map(|(key, value)| (key.as_str(), *value))
    }

    /// 时代校验：签名变化时清空全部值依赖缓存（保守——版本翻动不必然改变全部输入，
    /// 但正确性优先；表达式级缓存不走时代，另按读取集逐键校验）。
    pub(crate) fn check_epoch(&mut self, epoch: (u64, bool)) {
        if self.epoch == Some(epoch) {
            return;
        }
        self.epoch = Some(epoch);
        // 字段表不清：输入快照逐位校验跨时代命中；`field_cache` 内嵌表引用且分辨率廉价，
        // 随时代整批清（防跨时代引用已过期快照的表）
        self.field_cache.clear();
        self.conditional_buff_cache.clear();
        self.damage_cache.clear();
        self.def_cache.clear();
        self.variable_cache.clear();
        self.attack_type_cache.clear();
    }
}

/// 表达式读取集的记录项：求值路径上实际读到的输入与当时的位级值。
/// 校验 = 逐项重读比较 bits——全部一致则整条求值路径与结果逐位可复现
/// （前提：路径上的全部结果相关输入都被记录，见各记录点的保守口径）。
#[derive(Debug, Clone, Copy, PartialEq)]
pub(crate) enum Watch {
    /// 求值器 `attrs` 快照的某键（含 `apply_buff_attr` 扣除/上限钳制/充盈补差后的有效值）。
    Attr(&'static str),
    /// 武器面板某键（解析后键）。
    Panel(&'static str, &'static str),
}

/// 字段表输入快照：缩放键有效值 + `ranged_multi` + 条件BUFF增量值 + 技能等级，
/// 全部按位保存（拒绝散列——位级硬约束下不接受碰撞概率）。求值与校验两侧用同一
/// 口径重建后逐位比对。
#[derive(Debug, Clone, Default, PartialEq)]
pub(crate) struct FieldInputsSnapshot {
    /// `SCALING_KEYS` 序位的有效值 bits。
    scaling: Vec<u64>,
    ranged_multi: u64,
    /// 条件BUFF增量：逐条目的 (键, 值) 按迭代序平铺（长度本身参与比对）。
    cond_bits: Vec<u64>,
    /// 技能等级（`char_skill_levels` 迭代序）。
    level_bits: Vec<u64>,
}

/// 读取集记录器：装配在求值会话上（仅 `apply_buff_attr` 的收敛求值开启），
/// 求值路径的每个原语读取点向它登记。`volatile` 置位表示路径经过无法枚举输入的
/// 区域（伤害链 / 自定义变量 / DOT / hp()），整条表达式放弃缓存。
#[derive(Debug, Default)]
pub(crate) struct Recorder {
    pub watches: Vec<(Watch, u64)>,
    pub field_inputs: Option<FieldInputsSnapshot>,
    pub volatile: bool,
}

impl Recorder {
    fn record(&mut self, watch: Watch, value: f64) {
        self.watches.push((watch, value.to_bits()));
    }
}

/// 表达式级缓存条目（按 `(BUFF 下标, 键)` 存放）。
#[derive(Debug, Clone)]
pub(crate) struct ExprEntry {
    pub watches: Vec<(Watch, u64)>,
    pub field_inputs: Option<FieldInputsSnapshot>,
    pub value: f64,
}

/// 字段表缩放键：`fields_with_attr` 的全部 `attrs` 读取（威力/耐久/效益/范围/速度 +
/// 倍率加数/乘数/赋值）。组合指纹逐位记录这些键的有效值。
pub(crate) const SCALING_KEYS: &[&str] = &[
    "技能威力",
    "技能耐久",
    "技能效益",
    "技能范围",
    "技能速度",
    "技能倍率加数",
    "技能倍率乘数",
    "技能倍率赋值",
];

/// 单次求值会话；对应上游 `evaluateAstWithContext` 的闭包集合。
////// 持有可变借用（`getDamage` 需要按字段算伤害，而伤害依赖完整构筑状态），
/// 因此生命周期与 [`BuildContext`] 绑定，不能脱离构筑单独使用。
pub struct Evaluator<'a, 'b> {
    pub context: &'b mut BuildContext<'a>,
    /// 跨会话缓存（析构时还回 context）。
    pub(crate) store: EvalStore,
    /// 已算好的角色属性（含武器转化）。
    pub attrs: AttrMap,
    /// 武器面板表（键为 `近战` / `远程` / `同律` / 武器技能名）。
    pub weapon_panels: HashMap<String, AttrMap>,
    /// 远程多重（字段 `影响:多重` 用）；装配期一次算好。
    ranged_multi: f64,
    /// 命名空间 → 技能字段表键（装配期一次建表，求值期零线性扫描）。
    skill_keys: std::sync::Arc<HashMap<String, String>>,
    /// 命名空间 → 武器面板键（同上）。
    panel_keys: HashMap<String, String>,
    /// 条件BUFF字段级增量（求值会话内固定）。
    conditional_props: Vec<BuffFieldConditional>,
    resolving_variables: Vec<String>,
    /// 预编译的自定义变量 / 函数体（解析只做一次，求值零解析）。
    variable_asts: std::sync::Arc<HashMap<String, std::sync::Arc<AstNode>>>,
    function_asts: std::sync::Arc<HashMap<String, std::sync::Arc<AstNode>>>,
    /// 自定义函数。
    functions: std::sync::Arc<HashMap<String, (Vec<String>, String)>>,
    resolving_functions: Vec<String>,
    /// 自定义函数的形参作用域栈（上游把 `scope` 逐层透传，这里用栈模拟）。
    scope_stack: Vec<HashMap<String, f64>>,
    /// 最近一次求值算出的伤害明细。
    last_damage: Option<DamageResult>,
    /// 读取集记录器（仅收敛求值装配；`None` 时各记录点零开销）。
    pub(crate) recorder: Option<Recorder>,
}

impl Evaluator<'_, '_> {
    /// 登记一条读取记录（记录器缺席时为零成本空调用——内联后整个分支消失）。
    #[inline]
    fn rec(&mut self, watch: Watch, value: f64) {
        if let Some(recorder) = self.recorder.as_mut() {
            recorder.record(watch, value);
        }
    }

    /// 标记当前求值路径不可枚举输入（伤害链 / 自定义变量 / DOT / 持有者）。
    #[inline]
    fn volatile(&mut self) {
        if let Some(recorder) = self.recorder.as_mut() {
            recorder.volatile = true;
        }
    }
}
impl<'a, 'b> Evaluator<'a, 'b> {
    /// 构造会话。
    pub fn new(context: &'b mut BuildContext<'a>) -> Self {
        crate::prof!("ast_eval::new");
        // 面板必须用「带 code 改写」的那一份：`applyDynamicAttr` 会改被选武器的面板
        // （如「权火将熄5熔」给同律武器加暴击/暴伤/触发），
        // 直接取静态面板会让 `萨麦尔::暴击` 这类字段读到未被改写的值。
        let attrs = context.calculate_weapon_attributes(None);
        let selected_panel = attrs.panel.clone();
        let weapon_panels = context.all_weapon_panels_with_selected(selected_panel.clone());
        // 条件BUFF字段级增量：技能倍率乘数等属性在字段值计算处应用，需在构建字段列表时传入
        let conditional_props = context.conditional_buff_props_list();
        let ranged_multi = context.ranged_multi(
            weapon_panels
                .get("远程")
                .and_then(|panel| panel.get("多重").copied()),
        );
        let statics = {
            crate::prof!("ast_eval::new_statics");
            context.eval_statics()
        };
        let panel_keys = {
            crate::prof!("ast_eval::new_panel_keys");
            build_panel_keys(context, &weapon_panels)
        };
        let functions = statics.functions;
        let variable_asts = statics.variable_asts;
        let skill_keys = statics.skill_keys;
        let function_asts = statics.function_asts;
        // 持久缓存最后取出：构造期的面板/属性计算（含收敛重入）先用完并还回，
        // 这里拿到的是 warmed 版本；嵌套求值中槽位为空则退化为全新冷缓存（正确性等价 v1）。
        let mut store = std::mem::take(&mut context.eval_store);
        store.check_epoch((context.memo.version, true));
        Self {
            context,
            store,
            attrs: attrs.char,
            weapon_panels,
            ranged_multi,
            skill_keys,
            panel_keys,
            conditional_props,
            resolving_variables: Vec::new(),
            variable_asts,
            function_asts,
            functions,
            resolving_functions: Vec::new(),
            scope_stack: Vec::new(),
            last_damage: None,
            recorder: None,
        }
    }

    /// 完整会话复用构造：调用方已算出同口径的收敛 attrs / 面板快照时，
    /// 跳过 `new` 内部的重算（gather harness 先取快照再构造求值器的场景）。
    /// 语义与 `new` 逐字一致——conditional_props / ranged_multi / 静态表同口径装配。
    pub fn with_full_panels(
        context: &'b mut BuildContext<'a>,
        attrs: AttrMap,
        weapon_panels: HashMap<String, AttrMap>,
    ) -> Self {
        let conditional_props = context.conditional_buff_props_list();
        let ranged_multi = context.ranged_multi(
            weapon_panels
                .get("远程")
                .and_then(|panel| panel.get("多重").copied()),
        );
        let statics = context.eval_statics();
        let panel_keys = build_panel_keys(context, &weapon_panels);
        let functions = statics.functions;
        let variable_asts = statics.variable_asts;
        let skill_keys = statics.skill_keys;
        let function_asts = statics.function_asts;
        let mut store = std::mem::take(&mut context.eval_store);
        store.check_epoch((context.memo.version, true));
        Self {
            context,
            store,
            attrs,
            weapon_panels,
            ranged_multi,
            skill_keys,
            panel_keys,
            conditional_props,
            resolving_variables: Vec::new(),
            variable_asts,
            function_asts,
            functions,
            resolving_functions: Vec::new(),
            scope_stack: Vec::new(),
            last_damage: None,
            recorder: None,
        }
    }

    /// 轻量会话：调用方已备好面板快照时用，不重算任何面板。
    /// `createAstEvalContext` 直接用调用方快照，不调 `calculateWeaponAttributes`。
    /// `apply_buff_attr` 等重入路径必须用此构造，否则经 `new` 重算面板会无限递归。
    pub fn with_panels(
        context: &'b mut BuildContext<'a>,
        attrs: AttrMap,
        weapon_panels: HashMap<String, AttrMap>,
    ) -> Self {
        // 技能命名空间表是装配期事实：复用 `eval_statics` 缓存（pass 间零重建）
        let skill_keys = context.eval_statics().skill_keys;
        let panel_keys = build_panel_keys(context, &weapon_panels);
        let mut store = std::mem::take(&mut context.eval_store);
        store.check_epoch((context.memo.version, false));
        Self {
            context,
            store,
            attrs,
            weapon_panels,
            ranged_multi: 1.0,
            skill_keys,
            panel_keys,
            conditional_props: Vec::new(),
            resolving_variables: Vec::new(),
            variable_asts: Default::default(),
            function_asts: Default::default(),
            functions: Default::default(),
            resolving_functions: Vec::new(),
            scope_stack: Vec::new(),
            last_damage: None,
            recorder: None,
        }
    }

    /// 求值表达式；对应 `CharBuild.evaluateAST`。
    pub fn evaluate(&mut self, expression: &str) -> Result<f64, String> {
        crate::prof!("ast_eval::evaluate");
        if expression.is_empty() {
            return Ok(0.0);
        }
        let ast = {
            crate::prof!("ast_eval::parse");
            parse_cached(expression)?
        };
        self.validate_ast(&ast)?;
        self.eval(&ast, &TemporaryAttrs::new())
    }

    /// 命名空间前置校验。
    /// 未知命名空间与团队命名空间函数在 TS 侧是「整条表达式求值失败 → 0」，
    /// 不能只让单个属性取 0（否则 `1+未知::攻击` 会留下 1）。
    fn validate_ast(&self, node: &AstNode) -> Result<(), String> {
        match node {
            AstNode::Property {
                namespace: Some(namespace),
                ..
            } => {
                // `持有者` 是装备来源占位命名空间：派生期才会绑定持有者，未绑定求值为 0
                if !self.is_known_namespace(namespace)
                    && !self.context.is_team_namespace(namespace)
                    && !self.context.is_peer_skill_namespace(namespace)
                    && namespace != OWNER_NAMESPACE
                    && namespace != self.context.char.name.as_str()
                {
                    return Err(format!("无效命名空间: \"{namespace}\""));
                }
                Ok(())
            }
            AstNode::Property { .. } => Ok(()),
            AstNode::Function {
                name,
                namespace: Some(namespace),
                args,
            } => {
                if !self.is_known_namespace(namespace) {
                    if self.context.is_team_namespace(namespace)
                        || namespace == self.context.char.name.as_str()
                    {
                        return Err(format!("团队命名空间不支持函数: \"{namespace}::{name}\""));
                    }
                    if self.context.is_peer_skill_namespace(namespace) {
                        return Err(format!("技能命名空间不支持函数: \"{namespace}::{name}\""));
                    }
                    return Err(format!("无效命名空间: \"{namespace}\""));
                }
                for arg in args {
                    self.validate_ast(arg)?;
                }
                Ok(())
            }
            AstNode::Function { args, .. } => {
                for arg in args {
                    self.validate_ast(arg)?;
                }
                Ok(())
            }
            AstNode::MemberAccess { object, .. } => self.validate_ast(object),
            AstNode::TemporaryAttributes { target, attributes } => {
                self.validate_ast(target)?;
                for (_, value) in attributes {
                    self.validate_ast(value)?;
                }
                Ok(())
            }
            AstNode::Binary { left, right, .. } => {
                self.validate_ast(left)?;
                self.validate_ast(right)
            }
            AstNode::Unary { argument, .. } => self.validate_ast(argument),
            AstNode::Number(_) => Ok(()),
        }
    }

    /// 求值某个节点。
    fn eval(&mut self, node: &AstNode, temporary: &TemporaryAttrs) -> Result<f64, String> {
        match node {
            AstNode::Number(value) => Ok(*value),
            AstNode::Binary {
                operator,
                left,
                right,
            } => {
                let lhs = self.eval(left, temporary)?;
                let rhs = self.eval(right, temporary)?;
                match operator.as_str() {
                    "+" => Ok(lhs + rhs),
                    "-" => Ok(lhs - rhs),
                    "*" => Ok(lhs * rhs),
                    "/" => Ok(if rhs != 0.0 { lhs / rhs } else { 0.0 }),
                    "%" => Ok(if rhs != 0.0 { lhs % rhs } else { 0.0 }),
                    "//" => Ok(if rhs != 0.0 { (lhs / rhs).floor() } else { 0.0 }),
                    other => Err(format!("未知的二元运算符: {}", other)),
                }
            }
            AstNode::Unary { operator, argument } => {
                let value = self.eval(argument, temporary)?;
                match operator.as_str() {
                    "+" => Ok(value),
                    "-" => Ok(-value),
                    // 上游一元运算只有 `+` / `-`；其他符号在解析阶段就被拒
                    other => Err(format!("未知的一元运算符: {}", other)),
                }
            }
            AstNode::Property {
                name,
                namespace,
                force_attr,
            } => {
                let value =
                    self.evaluate_identity(name, namespace.as_deref(), *force_attr, temporary)?;
                if !force_attr {
                    // 自定义变量直接返回（不再乘伤害系数）
                    if namespace.is_none() && self.context.custom_variables.contains_key(name) {
                        return Ok(value);
                    }
                    // 伤害字段要乘默认伤害系数
                    if self.is_damage_skill_field(name, namespace.as_deref()) {
                        return Ok(
                            value * self.member_value(None, namespace.as_deref(), name, temporary)
                        );
                    }
                }
                Ok(value)
            }
            AstNode::Function { name, args, .. } => {
                let values = args
                    .iter()
                    .map(|arg| self.eval(arg, temporary))
                    .collect::<Result<Vec<f64>, String>>()?;
                match name.as_str() {
                    "min" => Ok(values.iter().copied().fold(f64::INFINITY, f64::min)),
                    "max" => Ok(values.iter().copied().fold(f64::NEG_INFINITY, f64::max)),
                    "floor" => Ok(values.first().copied().unwrap_or(f64::NAN).floor()),
                    "ceil" => Ok(values.first().copied().unwrap_or(f64::NAN).ceil()),
                    "or" => Ok(values
                        .iter()
                        .find(|value| **value != 0.0)
                        .copied()
                        .unwrap_or_else(|| values.last().copied().unwrap_or(f64::NAN))),
                    "log" => Ok(values.first().copied().unwrap_or(f64::NAN).ln()),
                    "power" => Ok(values
                        .first()
                        .copied()
                        .unwrap_or(f64::NAN)
                        .powf(values.get(1).copied().unwrap_or(f64::NAN))),
                    "hp" => Ok(self.evaluate_hp(values.first().copied().unwrap_or(f64::NAN))),
                    _ => match self.evaluate_custom_function(name, &values)? {
                        Some(value) => Ok(value),
                        None => Err(format!("未知的函数: {}", name)),
                    },
                }
            }
            AstNode::MemberAccess { object, property } => {
                // 对象部分不乘默认伤害系数，因此单独取原始字段
                let Some((name, namespace, force_attr, field_temporary)) =
                    self.property_context(object, temporary)
                else {
                    let value = self.eval(object, temporary)?;
                    return Ok(value);
                };
                let object_value = self.evaluate_identity(
                    &name,
                    namespace.as_deref(),
                    force_attr,
                    &field_temporary,
                )?;
                // `.原值`：取技能字段逐级原值，不乘伤害成员系数（伤害倍率类字段的数值化入口）
                if property == "原值" {
                    return Ok(object_value);
                }
                // `.初始值`：技能字段影响管线（技能威力等）与条件 BUFF 结算前的逐级原值；
                // 非技能字段对象回退对象值本身
                if property == "初始值" {
                    let namespace_ref = namespace.as_deref();
                    if let Some(field_ref) = self.field_of(&name, namespace_ref) {
                        let initial = field_ref.get().initial_value;
                        return Ok(initial);
                    }
                    return Ok(object_value);
                }
                // 非伤害字段的成员访问按上游返回对象值本身
                if force_attr || !self.is_damage_skill_field(&name, namespace.as_deref()) {
                    return Ok(object_value);
                }
                Ok(object_value
                    * self.member_value(
                        Some(property),
                        namespace.as_deref(),
                        &name,
                        &field_temporary,
                    ))
            }
            AstNode::TemporaryAttributes { target, attributes } => {
                let merged = self.merge_temporary(attributes, temporary)?;
                self.eval(target, &merged)
            }
        }
    }

    /// 解析属性值。
    /// 查找顺序：团队命名空间 → DOT伤害 → 自定义变量/形参（无命名空间）
    /// → 技能字段 → 武器属性 → 角色属性；协战 peer 内团队命名空间一律不可解析。
    fn evaluate_identity(
        &mut self,
        name: &str,
        namespace: Option<&str>,
        force_attr: bool,
        temporary: &TemporaryAttrs,
    ) -> Result<f64, String> {
        // 协战命名空间优先隔离（自身名除外）：只读协战最终属性，不参与 DOT / 技能 / 武器 / 主控面板查询；
        // 括号伪字段与 DOT伤害 依赖当前面板，不属于协战最终属性
        if let Some(ns) = namespace {
            let is_self = ns == self.context.char.name.as_str();
            if !is_self && self.context.is_team_namespace(ns) {
                if name == "DOT伤害" || is_main_panel_pseudo_field(name) {
                    return Ok(0.0);
                }
                if self.context.restricted_namespaces {
                    return Ok(0.0);
                }
                let Some(side) = self.context.team_side_of(ns) else {
                    return Ok(0.0);
                };
                return Ok(self.context.peer_attribute(side, name).unwrap_or(0.0));
            }
        }
        // 协战技能命名空间：在 peer 上下文中求值该字段（本地同名技能优先，等价 TS 已绑定的 skillContext）；
        // peer 内团队命名空间仍为 0。不可解析按 0，不落入主控属性回落。
        if let Some(ns) = namespace
            && !force_attr
            && !self.skill_keys.contains_key(ns)
            && let Some(side) = self.context.peer_skill_side_of(ns)
        {
            return Ok(self.context.peer_skill_field(side, ns, name).unwrap_or(0.0));
        }
        // DOT伤害 特殊标识符：无命名空间为全部来源，加命名空间只计算该来源
        // （如 角色::DOT伤害 技能分量 / 近战::DOT伤害 近战分量）。
        if name == "DOT伤害" {
            self.volatile();
            // 上游 `calculateDotDamage(ns, attrs)` 复用求值上下文的武器属性（含充盈叠加）
            let attrs = self.attrs.clone();
            return Ok(self.context.dot_damage(namespace, &attrs));
        }
        if !force_attr && namespace.is_none() {
            // 自定义函数的形参（上游 `currentScope`，优先于一切查表）
            if let Some(value) = self.scope_value(name) {
                return Ok(value);
            }
            if let Some(value) = self.evaluate_custom_variable(name) {
                return Ok(value);
            }
        }
        // 自身角色名：直接读当前面板（主控即来源 / 协战自身引用），不新建 peer
        if let Some(ns) = namespace
            && ns == self.context.char.name.as_str()
        {
            return Ok(self.attribute_value(name, temporary));
        }
        let skill = if force_attr {
            0.0
        } else {
            self.skill_field_value(name, namespace, temporary)?
        };
        if skill != 0.0 {
            return Ok(skill);
        }
        if let Some(ns) = namespace {
            let weapon = self.weapon_field_value(name, namespace, temporary);
            if weapon != 0.0 {
                return Ok(weapon);
            }
            // 未知命名空间（如未配置协战的角色名 / 拼错的技能名）直接 0，不得回落主控属性
            if !self.is_known_namespace(ns) {
                return Ok(0.0);
            }
            return Ok(self.attribute_value(name, temporary));
        }
        let attribute = self.attribute_value(name, temporary);
        if attribute != 0.0 {
            return Ok(attribute);
        }
        Ok(self.weapon_field_value(name, namespace, temporary))
    }

    /// 命名空间是否可解析（固定武器别名 / 武器面板 / 技能名），镜像 TS `evaluateIdentity` 的回落白名单。
    fn is_known_namespace(&self, namespace: &str) -> bool {
        matches!(
            namespace,
            "角色"
                | "char"
                | "character"
                | "近战"
                | "远程"
                | "同律"
                | "melee"
                | "ranged"
                | "skillweapon"
        ) || self.panel_keys.contains_key(namespace)
            || self.skill_keys.contains_key(namespace)
            || self.context.weapons_by_base().contains_key(namespace)
    }

    /// 角色属性取值（含字段临时属性的平值加算）。
    fn attribute_value(&mut self, name: &str, temporary: &TemporaryAttrs) -> f64 {
        let mut value = self.attrs.get(name).copied().unwrap_or(0.0);
        self.rec(Watch::Attr(crate::attrmap::intern(name)), value);
        for (attribute, increment) in temporary {
            let target = crate::ast_parser::temporary_flat_attribute(attribute);
            if crate::ast_parser::attribute_matches(target, name) {
                value += increment;
            }
        }
        value
    }

    /// 武器面板属性取值（含字段临时属性按基础值缩放）。
    fn weapon_field_value(
        &mut self,
        name: &str,
        namespace: Option<&str>,
        temporary: &TemporaryAttrs,
    ) -> f64 {
        crate::prof!("ast_eval::weapon_field_value");
        // 上游把 `武器攻击` 归一成 `攻击`
        let name = if name == "武器攻击" {
            "攻击"
        } else {
            name
        };
        // 无命名空间时按 `baseName` 取面板（上游 `getCalculatedWeaponAttr` 的 `base || this.baseName`），
        // `panel_keys` 只收录显式命名空间，不回退会漏掉裸标识符（如 `攻速`）的武器面板值。
        let owned_base;
        let key = match namespace {
            Some(value) => value,
            None => {
                owned_base = self.context.settings.base_name.clone();
                owned_base.as_str()
            }
        };
        let Some(panel_key) = self.panel_keys.get(key).cloned() else {
            return 0.0;
        };
        let Some(panel) = self.weapon_panels.get(panel_key.as_str()) else {
            return 0.0;
        };
        let base = panel.get(name).copied().unwrap_or(0.0);
        // 面板键/属性键都是驻留键（AttrMap 键空间）；记录解析后键的原始面板值
        self.rec(
            Watch::Panel(
                crate::attrmap::intern(panel_key.as_str()),
                crate::attrmap::intern(name),
            ),
            base,
        );
        // 临时属性：`面板值 + 基础值 × 增量`
        let increment = temporary
            .iter()
            .find(|(attribute, _)| crate::ast_parser::attribute_matches(attribute, name))
            .map(|(_, value)| *value);
        let Some(increment) = increment else {
            return base;
        };
        let Some(base_name) = crate::ast_parser::weapon_attribute_base(strip_brackets(name)) else {
            // 无独立基础字段的属性以 1 为基准
            return base + increment;
        };
        let weapon_base = self.weapon_base_value(key, base_name);
        base + weapon_base * increment
    }

    /// 武器的基础属性值（`基础攻击` / `基础暴击` …）。
    fn weapon_base_value(&self, key: &str, base_name: &str) -> f64 {
        let (attack, crit, crit_damage, trigger) = match key {
            "远程" | "ranged" => (
                self.context.ranged_weapon.base_attack,
                self.context.ranged_weapon.base_crit,
                self.context.ranged_weapon.base_crit_damage,
                self.context.ranged_weapon.base_trigger,
            ),
            "同律" | "skill" => match self.context.skill_weapon.as_ref() {
                Some(weapon) => (
                    weapon.base_attack,
                    weapon.base_crit,
                    weapon.base_crit_damage,
                    weapon.base_trigger,
                ),
                None => (0.0, 0.0, 0.0, 0.0),
            },
            _ => (
                self.context.melee_weapon.base_attack,
                self.context.melee_weapon.base_crit,
                self.context.melee_weapon.base_crit_damage,
                self.context.melee_weapon.base_trigger,
            ),
        };
        match base_name {
            "基础攻击" => attack,
            "基础暴击" => crit,
            "基础暴伤" => crit_damage,
            "基础触发" => trigger,
            _ => 1.0,
        }
    }

    /// 技能字段取值。
    fn skill_field_value(
        &mut self,
        name: &str,
        namespace: Option<&str>,
        temporary: &TemporaryAttrs,
    ) -> Result<f64, String> {
        crate::prof!("ast_eval::skill_field_value");
        // 武器伤害关键词（`[近战]` / `[远程]` / `[同律]`）走武器攻击
        let weapon_field_base = weapon_damage_field_base(name);
        if let Some(base) = weapon_field_base {
            if !self.weapon_panels.contains_key(base) {
                return Ok(0.0);
            }
            let current = self.summon_attrs(base, temporary, Some(name), namespace, None);
            let attack = current.get("攻击").copied().unwrap_or(0.0)
                + self.weapon_field_value("攻击", Some(base), temporary);
            return Ok(
                attack * self.defense_for(&current, Some(base), Some(name), None, None, temporary)
            );
        }

        match name {
            "[攻击]" => {
                let field_base = namespace.unwrap_or("");
                let current = self.summon_attrs(field_base, temporary, Some(name), namespace, None);
                let attack = current.get("攻击").copied().unwrap_or(0.0)
                    + self.weapon_field_value("攻击", namespace, temporary);
                return Ok(attack
                    * self.defense_for(&current, namespace, Some(name), None, None, temporary));
            }
            "[防御]" => {
                let field_base = namespace.unwrap_or("");
                let current = self.summon_attrs(field_base, temporary, Some(name), namespace, None);
                return Ok(current.get("防御").copied().unwrap_or(0.0)
                    * self.defense_for(&current, namespace, Some(name), None, None, temporary));
            }
            "[生命]" => {
                let field_base = namespace.unwrap_or("");
                let current = self.summon_attrs(field_base, temporary, Some(name), namespace, None);
                return Ok(current.get("生命").copied().unwrap_or(0.0)
                    * self.defense_for(&current, namespace, Some(name), None, None, temporary));
            }
            _ => {}
        }

        // 普通属性名（无对应技能字段）在字段查找后直接返回，避免无谓克隆整张属性表。
        let Some(field_ref) = self.field_of(name, namespace) else {
            return Ok(0.0);
        };
        let field = field_ref.get();
        let field_base = namespace.unwrap_or("");
        // 伤害 / 治疗字段：按格式串求值（含上游 BaseAttr 语义：基础覆写强制指定攻击来源面板）。
        // 伤害/治疗消费 `current`（召唤物继承属性表，输入无法枚举）——读取集不可校验，
        // 且治疗路径不经过 defense_for 的 volatile 标记，必须在消费前统一标记。
        if field.name.ends_with("伤害") || field.name.ends_with("治疗") {
            self.volatile();
            // 与 `field_of` 同 key（`skill_keys[ns] or base_name`），复用免二次扫描。
            let current = self.summon_attrs(
                field_base,
                temporary,
                Some(name),
                namespace,
                Some(field_ref.clone()),
            );
            let value1 = field.value;
            let value2 = field.value2;
            let base_value = if field.attack_base.as_deref() == Some("角色") {
                current.get("攻击").copied().unwrap_or(0.0)
            } else if field.attack_base.as_deref() == Some("近战")
                || field.attack_base.as_deref() == Some("远程")
            {
                current.get("攻击").copied().unwrap_or(0.0)
                    + self.weapon_field_value(
                        "攻击",
                        Some(field.attack_base.as_deref().unwrap_or("近战")),
                        temporary,
                    )
            } else if field.attr_prop.is_none() {
                // tag 含「武器」的角色技能字段归属同律武器面板：
                // 聚合字段的武器攻击必须计入基础值，否则与 `圆舞::` 路径分叉。
                let base_key = match namespace {
                    Some(ns) => self.bind_skill_weapon_key(ns, Some(name), namespace),
                    None => {
                        if field.tags.iter().any(|tag| tag == "武器") {
                            if field.tags.iter().any(|tag| tag == "近战") {
                                "近战".to_string()
                            } else if field.tags.iter().any(|tag| tag == "远程") {
                                "远程".to_string()
                            } else if self.context.skill_weapon.is_some() {
                                "同律".to_string()
                            } else {
                                String::new()
                            }
                        } else {
                            String::new()
                        }
                    }
                };
                let patk = if base_key.is_empty() && namespace.is_none() {
                    self.weapon_field_value("攻击", namespace, temporary)
                } else {
                    self.weapon_field_value("攻击", Some(base_key.as_str()), temporary)
                };
                current.get("攻击").copied().unwrap_or(0.0) + patk
            } else if field.attr_prop.as_deref() == Some("生命") {
                current.get("生命").copied().unwrap_or(0.0)
            } else if field.attr_prop.as_deref() == Some("防御") {
                current.get("防御").copied().unwrap_or(0.0)
            } else {
                0.0
            };
            let base_damage = match field.format.as_deref() {
                Some(format) => self.evaluate_format(format, value1, value2, base_value),
                None => value1 * base_value + value2,
            };
            if field.name.ends_with("治疗") {
                // 治疗不吃防御
                return Ok(base_damage);
            }
            return Ok(base_damage
                * self.defense_for(
                    &current,
                    namespace,
                    Some(name),
                    Some(&field.tags),
                    field.attack_base.as_deref(),
                    temporary,
                ));
        }
        // 非伤害字段的纯字段值：输入 = 字段表构建参数（缩放键有效值 / ranged_multi /
        // 条件BUFF增量 / 技能等级）。快照在求值会话内一次捕获（attrs 在单条表达式
        // 求值期间不变），同一表达式多次字段读取共享一份。
        if self.recorder.is_some() {
            let snapshot = self.capture_field_inputs();
            if let Some(recorder) = self.recorder.as_mut() {
                if recorder.field_inputs.is_none() {
                    recorder.field_inputs = Some(snapshot);
                }
            }
        }
        Ok(field.value)
    }

    /// 字段表输入快照：缩放键（技能威力/耐久/效益/范围/速度 + 倍率三键）有效值 ×
    /// ranged_multi × 条件BUFF增量 × 技能等级（`.初始值`/字段基础值随等级）。
    /// 校验侧用同一口径重建逐位比对——拒绝散列，位级硬约束下不接受碰撞。
    fn capture_field_inputs(&self) -> FieldInputsSnapshot {
        // 缩放五键的缺省有效值是 1.0（`fields_with_attr` 口径）——快照必须按同口径
        // 落位，否则「键缺失」与「显式 0」共享字段表；倍率三键缺省为 0。
        let scaling = crate::ast_eval::SCALING_KEYS
            .iter()
            .map(|key| {
                let default = if matches!(*key, "技能倍率加数" | "技能倍率乘数" | "技能倍率赋值")
                {
                    0.0
                } else {
                    1.0
                };
                self.attrs.get(key).copied().unwrap_or(default).to_bits()
            })
            .collect();
        let mut cond_bits = Vec::new();
        for conditional in &self.conditional_props {
            for (key, value) in &conditional.props {
                cond_bits.push(crate::attrmap::intern(key).as_ptr() as usize as u64);
                cond_bits.push(value.to_bits());
            }
        }
        let level_bits = self
            .context
            .char_skill_levels
            .iter()
            .map(|level| level.to_bits())
            .collect();
        FieldInputsSnapshot {
            scaling,
            ranged_multi: self.ranged_multi.to_bits(),
            cond_bits,
            level_bits,
        }
    }

    /// 表达式缓存校验：逐项重读比较 bits，全部一致则结果可逐位复现。
    /// 读取的是求值会话当前快照（与潜在重估完全同一输入口径），与会话种类无关。
    pub(crate) fn validate_entry(&self, entry: &ExprEntry) -> bool {
        for (watch, bits) in &entry.watches {
            let current = match watch {
                Watch::Attr(key) => self.attrs.get(key).copied().unwrap_or(0.0).to_bits(),
                Watch::Panel(panel_key, attr_key) => self
                    .weapon_panels
                    .get(*panel_key)
                    .and_then(|panel| panel.get(attr_key).copied())
                    .unwrap_or(0.0)
                    .to_bits(),
            };
            if current != *bits {
                return false;
            }
        }
        match &entry.field_inputs {
            Some(snapshot) => *snapshot == self.capture_field_inputs(),
            // 求值路径没碰字段表输入（纯属性/面板表达式）——无需校验
            None => true,
        }
    }

    /// 按字段名找技能字段（含命名空间对应的技能上下文）。
    /// 查找结果按 `命名空间::字段名` 缓存；字段表共享 `Rc`，命中只克隆引用计数。
    /// 召唤物技能不缓存：其字段表输入快照覆盖不全（`fields_for` 同口径放弃命中检查），
    /// 缓存引用会跳过 `volatile()` 标记——同会话第二次读取命中即漏标易失性。
    fn field_of(&mut self, name: &str, namespace: Option<&str>) -> Option<FieldRef> {
        crate::prof!("ast_eval::field_of");
        let key: String = match namespace {
            Some(namespace) => self
                .skill_keys
                .get(namespace)
                .cloned()
                .unwrap_or_else(|| namespace.to_string()),
            None => self.context.settings.base_name.clone(),
        };
        let summon = self
            .context
            .all_skills()
            .find(|skill| skill.safe_name == key)
            .is_some_and(|skill| skill.summon.is_some());
        let cache_key = match namespace {
            Some(namespace) => format!("{namespace}::{name}"),
            None => format!("::{}", name),
        };
        if !summon && let Some(cached) = self.store.field_cache.get(&cache_key) {
            return cached.clone();
        }
        let found = self.fields_for(&key).and_then(|fields| {
            fields
                .iter()
                .position(|field| field.safe_name.contains(name) || field.name.contains(name))
                .map(|index| FieldRef { fields, index })
        });
        if !summon {
            self.store.field_cache.insert(cache_key, found.clone());
        }
        found
    }

    /// 取某个技能字段表（按 `safeName` 键）；首次用到的技能现场按当前属性构建。
    ///
    /// 持久缓存：输入快照（缩放键有效值 / ranged_multi / 条件BUFF增量 / 技能等级）
    /// 逐位一致即跨求值时代复用——探针/收敛 pass 间未变化的技能不再重建整表。
    pub fn fields_for(&mut self, key: &str) -> Option<Arc<Vec<super::models::SkillField>>> {
        // 召唤物技能：`summon_map` 读取缩放键之外的 attrs（召唤物攻击速度/范围/继承比例），
        // 快照覆盖不全——该技能的字段读取放弃表达式级缓存（命中检查同样不得先行）。
        let has_summon = self
            .context
            .all_skills()
            .find(|skill| skill.safe_name == key)?
            .summon
            .is_some();
        if has_summon {
            self.volatile();
        } else {
            let lists = self.context.skill_lists();
            if let Some((stamp, found, held)) = self.store.skill_fields.get(key)
                && *stamp == self.capture_field_inputs()
                && std::sync::Arc::ptr_eq(held, &lists)
            {
                return Some(found.clone());
            }
        }
        let evaluator = &mut *self;
        let skill = evaluator
            .context
            .all_skills()
            .find(|skill| skill.safe_name == key)?;
        let fields = {
            crate::prof!("ast_eval::fields_with_attr");
            Arc::new(skill.fields_with_attr(
                &evaluator.attrs,
                &evaluator.conditional_props,
                evaluator.ranged_multi,
            ))
        };
        if !has_summon {
            let stamp = evaluator.capture_field_inputs();
            let lists = evaluator.context.skill_lists();
            evaluator
                .store
                .skill_fields
                .insert(key.to_string(), (stamp, fields.clone(), lists));
        }
        Some(fields)
    }

    /// 召唤物属性继承 + 字段临时属性 + 条件BUFF增量。
    /// `hint` 是调用方已查到的同一字段（与 `skill_field_for_tag` 同 key 时复用）。
    /// 省一次字段表扫描；`None` 时内部重查）。
    fn summon_attrs(
        &mut self,
        base: &str,
        temporary: &TemporaryAttrs,
        field_name: Option<&str>,
        namespace: Option<&str>,
        hint: Option<FieldRef>,
    ) -> AttrMap {
        crate::prof!("ast_eval::summon_attrs");
        // 用于条件BUFF命中的字段；
        // 解析不到时退回无 tag（上游 `fieldTag` 为 undefined 时只按技能名匹配）。
        // `owned_base` 把 `key` 的借用落在局部变量上，避免与后续 `&mut self` 调用冲突。
        let owned_base;
        let key = if base.is_empty() {
            owned_base = self.context.settings.base_name.clone();
            owned_base.as_str()
        } else {
            base
        };
        let summon_field = hint.or_else(|| self.skill_field_for_tag(key, field_name, namespace));
        // 字段 tag 含「召唤物」即继承召唤物属性
        let is_summon_field = summon_field
            .as_ref()
            .map(|field| field.get().tags.iter().any(|tag| tag == "召唤物"))
            .unwrap_or(false);
        let ratio = if is_summon_field {
            self.attrs.get("召唤物属性继承比例").copied().unwrap_or(1.0)
        } else {
            1.0
        };
        let mut result = if ratio == 1.0 {
            self.attrs.clone()
        } else {
            let mut scaled = self.attrs.clone();
            for (attribute, value) in [("攻击", true), ("昂扬", true), ("背水", true)] {
                let _ = value;
                let current = scaled.get(attribute).copied().unwrap_or(0.0);
                scaled.insert(attribute, current * ratio);
            }
            scaled
        };
        // 条件BUFF：字段名/tag命中时把属性增量合并进该字段的独立属性上下文
        if let Some(field_name) = field_name {
            let field_tags = summon_field
                .as_ref()
                .map(|field| field.get().tags.as_slice());
            if let Some(props) = self.conditional_props_for(key, field_name, field_tags) {
                for (attribute, value) in props {
                    // 乘法池属性（独立增伤系列等）在全局以 Π(1+v) 聚合，字段级合并同样按乘法叠加
                    if is_multiplicative_attr(&attribute) {
                        let Some(current) = result.get(&attribute).copied() else {
                            continue;
                        };
                        result.insert(attribute, (1.0 + current) * (1.0 + value) - 1.0);
                        continue;
                    }
                    // 平值属性（固定攻击/固定生命等）与临时属性：映射到基础属性平值加算
                    let target =
                        crate::ast_parser::temporary_flat_attribute(&attribute).to_string();
                    let Some(current) = result.get(&target).copied() else {
                        continue;
                    };
                    result.insert(target, current + value);
                }
            }
        }
        if temporary.is_empty() {
            return result;
        }
        // 字段临时属性：已在武器面板承载的不重复加到角色属性。
        // 上游逐属性判定（`getSummonAttrs`）：仅当字段有武器基座、且该属性本身存在于
        // 对应武器面板时才跳过；其余（如 `{雷属性增伤:0.5}` / `{光属性增伤:0.3}`）仍并入角色属性。
        let weapon_field_base = weapon_damage_field_base(field_name.unwrap_or(""));
        for (attribute, value) in temporary {
            let on_weapon_panel = weapon_field_base
                .and_then(|base| self.weapon_panels.get(base))
                .is_some_and(|panel| panel.get(attribute).is_some());
            if on_weapon_panel {
                continue;
            }
            let target = crate::ast_parser::temporary_flat_attribute(attribute);
            let current = result.get(target).copied().unwrap_or(0.0);
            result.insert(target, current + value);
        }
        result
    }

    /// 取命中字段的条件BUFF属性增量（一次求值内按 `基底::字段名` 缓存）。
    fn conditional_props_for(
        &mut self,
        base: &str,
        field_name: &str,
        field_tag: Option<&[String]>,
    ) -> Option<AttrMap> {
        crate::prof!("ast_eval::conditional_props_for");
        let cache_key = format!("{base}::{field_name}");
        if let Some(cached) = self.store.conditional_buff_cache.get(&cache_key) {
            return cached.clone();
        }
        // 会话快照口径：`conditional_props` 在 `Evaluator::new` 时随字段表同一快照固化，
        // 此处只做纯匹配过滤（`BuildContext::conditional_buff_props` 的聚合口径），
        // 不再回头调 `context`（同源数据，同结果；且求值期不再产生新的可变借用）。
        let empty: &[String] = &[];
        let tags = field_tag.unwrap_or(empty);
        let mut result: Option<AttrMap> = None;
        for entry in &self.conditional_props {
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
        self.store
            .conditional_buff_cache
            .insert(cache_key, result.clone());
        result
    }

    /// 取用于 tag 判定的字段（含命名空间对应的技能）。
    fn skill_field_for_tag(
        &mut self,
        key: &str,
        field_name: Option<&str>,
        namespace: Option<&str>,
    ) -> Option<FieldRef> {
        let field_name = field_name?;
        let resolved = namespace
            .and_then(|value| self.skill_keys.get(value).map(String::as_str))
            .unwrap_or(key)
            .to_string();
        let fields = self.fields_for(&resolved)?;
        fields
            .iter()
            .position(|field| {
                field.safe_name.contains(field_name) || field.name.contains(field_name)
            })
            .map(|index| FieldRef { fields, index })
    }

    /// 防御乘区（按是否技能区分）。
    /// 技能伤害字段视为技能伤害：防御按技能口径结算，吃技能无视防御；
    /// `基础` 覆写为「角色」同样走技能口径。
    fn defense_for(
        &mut self,
        field_attrs: &AttrMap,
        namespace: Option<&str>,
        field_name: Option<&str>,
        field_tag: Option<&[String]>,
        attack_base: Option<&str>,
        temporary: &TemporaryAttrs,
    ) -> f64 {
        crate::prof!("ast_eval::defense_for");
        // 防御/伤害链读整条乘区上下文（召唤物继承属性表 + 条件增量），输入无法枚举——
        // 凡经过此处的求值路径放弃表达式级缓存
        self.volatile();
        let is_skill_field = field_tag
            .map(|tags| tags.iter().any(|tag| tag == "技能"))
            .unwrap_or(false)
            || attack_base == Some("角色");
        let base_name;
        let key = match namespace {
            Some(value) => value,
            None => {
                base_name = self.context.settings.base_name.clone();
                &base_name
            }
        };
        // tag 含「武器」的角色技能字段按武器口径结算防御
        let bound_key;
        let key = if !is_skill_field
            && field_tag
                .map(|tags| tags.iter().any(|tag| tag == "武器"))
                .unwrap_or(false)
        {
            bound_key = self.bind_skill_weapon_key(key, field_name, namespace);
            bound_key.as_str()
        } else {
            key
        };
        let has_weapon = !is_skill_field
            && self.context.weapons_by_base().contains_key(key)
            && self
                .panel_keys
                .get(key)
                .is_some_and(|resolved| self.weapon_panels.contains_key(resolved.as_str()));
        let is_skill = !has_weapon;
        // 条件BUFF按字段命中：防御乘区与伤害乘区取同一份字段级属性上下文（召唤继承 + 条件增量 + 临时属性），
        // 缓存键带上字段条件签名，避免不同字段共用一份乘区。
        let cache_key = format!("{is_skill}::{key}::{}", field_name.unwrap_or(""));
        if temporary.is_empty()
            && let Some(cached) = self.store.def_cache.get(&cache_key)
        {
            return *cached;
        }
        let value = self.context.defense_multiplier(field_attrs, None, is_skill);
        if temporary.is_empty() {
            self.store.def_cache.insert(cache_key, value);
        }
        value
    }

    /// 武器归属键解析：tag 含「武器」的角色技能字段按 tag 的武器类型归属面板
    /// （含「近战」取近战面板、含「远程」取远程面板；纯「武器」回退同律槽位）。
    /// 命名空间本身已是武器槽/武器技能名时不重定向。
    fn bind_skill_weapon_key(
        &mut self,
        key: &str,
        field_name: Option<&str>,
        namespace: Option<&str>,
    ) -> String {
        if self.context.weapons_by_base().contains_key(key) {
            return key.to_string();
        }
        let Some(name) = field_name else {
            return key.to_string();
        };
        let Some(field) = self.field_of(name, namespace) else {
            return key.to_string();
        };
        let tags = &field.get().tags;
        if !tags.iter().any(|tag| tag == "武器") {
            return key.to_string();
        }
        if tags.iter().any(|tag| tag == "近战") {
            return "近战".to_string();
        }
        if tags.iter().any(|tag| tag == "远程") {
            return "远程".to_string();
        }
        if self.context.skill_weapon.is_some() {
            return "同律".to_string();
        }
        key.to_string()
    }

    /// 是否伤害字段。
    fn is_damage_skill_field(&mut self, name: &str, namespace: Option<&str>) -> bool {
        crate::prof!("ast_eval::is_damage_skill_field");
        if matches!(name, "[攻击]" | "[防御]" | "[生命]")
            || weapon_damage_field_base(name).is_some()
        {
            return true;
        }
        self.field_of(name, namespace).is_some_and(|field| {
            // 仅「…伤害」是伤害量；「…伤害倍率」是逐级倍率，表达式按原值读取
            field.get().name.ends_with("伤害")
        })
    }

    /// 伤害成员取值。
    fn member_value(
        &mut self,
        member: Option<&str>,
        namespace: Option<&str>,
        name: &str,
        temporary: &TemporaryAttrs,
    ) -> f64 {
        crate::prof!("ast_eval::member_value");
        let damage = self.damage_for(namespace, Some(name), temporary);
        let Some(member) = member else {
            return damage.expected_damage;
        };
        // 上游把「非 / 低」规范化成「未」：可达组合有限，直接展开匹配（零分配）。
        // 「未触发暴击」类单位置 3 种，「未暴击未触发」类双位置 3×3=9 种，不可漏项。
        match member {
            "N" => damage.no_hp_damage,
            "物理" => damage.physical_damage,
            "元素" => damage.element_damage,
            "暴击" => damage.higher_crit_expected_trigger,
            "未暴击" | "非暴击" | "低暴击" => damage.lower_crit_expected_trigger,
            "触发" => damage.expected_crit_trigger,
            "未触发" | "非触发" | "低触发" => damage.expected_crit_no_trigger,
            "暴击触发" | "触发暴击" => damage.higher_crit_trigger,
            "未触发暴击" | "非触发暴击" | "低触发暴击" | "暴击未触发" | "暴击非触发"
            | "暴击低触发" => damage.higher_crit_no_trigger,
            "触发未暴击" | "触发非暴击" | "触发低暴击" | "未暴击触发" | "非暴击触发"
            | "低暴击触发" => damage.lower_crit_trigger,
            "未暴击未触发" | "未暴击非触发" | "未暴击低触发" | "非暴击未触发" | "非暴击非触发"
            | "非暴击低触发" | "低暴击未触发" | "低暴击非触发" | "低暴击低触发"
            | "未触发未暴击" | "未触发非暴击" | "未触发低暴击" | "非触发未暴击"
            | "非触发非暴击" | "非触发低暴击" | "低触发未暴击" | "低触发非暴击"
            | "低触发低暴击" => damage.lower_crit_no_trigger,
            _ => 0.0,
        }
    }

    /// 计算某字段的伤害。
    fn damage_for(
        &mut self,
        base: Option<&str>,
        field_name: Option<&str>,
        temporary: &TemporaryAttrs,
    ) -> DamageResult {
        crate::prof!("ast_eval::damage_for");
        let weapon_field_base = field_name.and_then(weapon_damage_field_base);
        let key = weapon_field_base
            .map(|value| value.to_string())
            .or_else(|| base.map(|value| value.to_string()))
            .unwrap_or_else(|| self.context.settings.base_name.clone());
        let cache_key = match field_name {
            Some(name) => format!("{}::{}", key, name),
            None => key.clone(),
        };
        if temporary.is_empty()
            && let Some((exposed, returned)) = self.store.damage_cache.get(&cache_key)
        {
            // 命中也要恢复伤害明细：`last_damage` 是会话级状态，
            // 跨会话复用缓存时新会话的 `last_damage` 为 None——
            // 不补写会让 `evaluate_on_context` 的分量明细缺失（冷算外露面的全字段快照）。
            // 外露快照是缩放前明细（冷路径口径），与缩放后的返回值分开恢复。
            self.last_damage = Some(*exposed);
            return *returned;
        }

        // 乘区与分量按字段 tag 结算：tag 含「技能」走技能池（技能伤害 + 技能追伤 +
        // 纯元素分量），含「武器」走武器池；无 tag 按归属回退（有武器面板→武器池，
        // 否则→技能池）。双爆（暴击/触发）按归属结算，见 `calculate_damage`。
        let field = field_name.and_then(|name| self.field_of(name, base));
        // 无 tag 的字段传 None（上游 `field?.tag` 为 undefined 时按归属回退）。
        // 空数组取不到 tag，同样回退，不要传空数组）。
        let field_tag: Option<&[String]> = field.as_ref().and_then(|item| {
            let item = item.get();
            if item.tags.is_empty() {
                None
            } else {
                Some(item.tags.as_slice())
            }
        });
        let field_damage_type: Option<&str> = field
            .as_ref()
            .and_then(|item| item.get().damage_type.as_deref());
        // 字段上下文属性（召唤物继承 + 字段临时属性），细分乘区经选项传入
        let context_attrs = self.summon_attrs(&key, temporary, field_name, base, None);
        // 细分乘区（普攻 / 蓄力 / 下落 / 滑行）：字段 tag 查找用未绑定键，
        // 武器实例归属在 `compute_attack_type_bonuses` 内部按 tag 绑定
        let (attack_type_bonus, attack_type_independent) =
            self.attack_type_bonuses(&key, field_name);
        // 上游 BaseAttr 口径：`基础` 显式指定攻击来源面板（角色/近战/远程）时强制按该面板结算；
        // 「角色」按角色面板（无武器归属的技能链路），「近战」/「远程」强制用对应槽位面板
        let attack_override: Option<&str> = match field.as_ref() {
            Some(item) => match item.get().attack_base.as_deref() {
                Some("角色") | Some("近战") | Some("远程") => {
                    item.get().attack_base.as_deref()
                }
                _ => None,
            },
            None => None,
        };
        let effective_key: Option<String> = match attack_override {
            Some("角色") => None,
            Some(slot) => Some(slot.to_string()),
            None => Some(self.bind_skill_weapon_key(&key, field_name, base)),
        };
        let weapon_opt = effective_key
            .as_deref()
            .and_then(|name| self.context.weapons_by_base().get(name).copied());
        // 基础覆写为「角色」时强制走技能池（无武器归属的技能链路），否则按 tag/归属判定
        let is_skill_pool = match attack_override {
            Some("角色") => true,
            _ => match &field_tag {
                Some(tags) => tags.iter().any(|tag| tag == "技能"),
                None => weapon_opt.is_none(),
            },
        };
        // 箭雨的独立降伤只作用于武器自身攻击：灾厄伤害字段豁免，且只剔除箭雨自身词条
        let arrow_rain_penalty = if weapon_opt == Some(WeaponRef::Ranged)
            && field_damage_type == Some("灾厄")
            && self.context.ranged_mods.iter().any(|mod_| mod_.id == 43604)
        {
            -0.6
        } else {
            0.0
        };
        // 技能池 + 有武器面板：触发期望按「武器面板触发 + 技能触发」封顶后的覆盖率结算
        //（未触发 1 倍）。不再重写面板触发区与属性增伤区：原写法把武器增伤/武器独立增伤
        // 乘进技能池、把武器追加伤害清零（丢了技能追伤）、把武器攻分量套在技能分量上，
        // 导致计算错误；现全部改为显式参数传入。
        let panel_trigger = weapon_opt
            .and_then(|_| {
                effective_key.as_deref().and_then(|name| {
                    self.weapon_panels
                        .get(name)
                        .and_then(|panel| panel.get("触发").copied())
                })
            })
            .unwrap_or(0.0);
        let skill_trigger_coverage = if is_skill_pool && weapon_opt.is_some() {
            (context_attrs.get("技能触发").copied().unwrap_or(0.0) + panel_trigger).clamp(0.0, 1.0)
        } else {
            1.0
        };
        let panel = weapon_opt.and_then(|_| {
            effective_key
                .as_deref()
                .and_then(|name| self.weapon_panels.get(name).cloned())
        });
        let wrapped = WeaponAttributes {
            char: context_attrs.clone(),
            panel: None,
            weapon: None,
        };
        let options = DamageCalcOptions {
            damage_type: field_damage_type,
            field_tag,
            is_skill_pool: Some(is_skill_pool),
            is_summon: None,
            skill_trigger_coverage: Some(skill_trigger_coverage),
            attack_type_damage_bonus: Some(attack_type_bonus),
            attack_type_independent_bonus: Some(attack_type_independent),
            weapon_independent_penalty: Some(arrow_rain_penalty),
        };
        let mut damage = self
            .context
            .calculate_damage(&wrapped, weapon_opt, panel, &options);
        let exposed = damage;
        self.last_damage = Some(exposed);

        // 充盈乘区（`充盈威力` 为 1 起始总倍率）：字段 tag 含「充盈」直接整体加成，
        // 否则按 转充盈 比例折算溢出部分，两者互斥。
        let mut fullness_multiplier = 1.0;
        if field
            .as_ref()
            .map(|item| item.get().tags.iter().any(|tag| tag == "充盈"))
            .unwrap_or(false)
        {
            fullness_multiplier = context_attrs.get("充盈威力").copied().unwrap_or(1.0);
        } else {
            let convert = context_attrs.get("转充盈").copied().unwrap_or(0.0).max(0.0);
            if convert > 0.0 {
                fullness_multiplier =
                    1.0 + convert * (context_attrs.get("充盈威力").copied().unwrap_or(1.0) - 1.0);
            }
        }
        if fullness_multiplier != 1.0 {
            damage.expected_damage *= fullness_multiplier;
            damage.no_hp_damage *= fullness_multiplier;
            damage.physical_damage *= fullness_multiplier;
            damage.element_damage *= fullness_multiplier;
            damage.lower_crit_no_trigger *= fullness_multiplier;
            damage.higher_crit_no_trigger *= fullness_multiplier;
            damage.lower_crit_trigger *= fullness_multiplier;
            damage.higher_crit_trigger *= fullness_multiplier;
            damage.lower_crit_expected_trigger *= fullness_multiplier;
            damage.higher_crit_expected_trigger *= fullness_multiplier;
            damage.expected_crit_trigger *= fullness_multiplier;
            damage.expected_crit_no_trigger *= fullness_multiplier;
        }
        if temporary.is_empty() {
            self.store
                .damage_cache
                .insert(cache_key, (exposed, damage));
        }
        damage
    }

    /// 武器攻击细分乘区（普攻 / 蓄力 / 下落 / 滑行）。
    /// 一次解析同时算出「增伤」与「独立增伤」并缓存，避免同一字段重复解析技能上下文与拼属性名。
    fn attack_type_bonuses(&mut self, base: &str, field_name: Option<&str>) -> (f64, f64) {
        let Some(name) = field_name else {
            return (0.0, 0.0);
        };
        let cache_key = format!("{base}::{name}");
        if let Some(cached) = self.store.attack_type_cache.get(&cache_key) {
            return *cached;
        }
        let result = self.compute_attack_type_bonuses(base, Some(name));
        self.store.attack_type_cache.insert(cache_key, result);
        result
    }

    /// `base` 是**未绑定**的命名空间键（字段 tag 查找用）；武器实例按 tag 归属键解析，
    /// 非武器命名空间回退选中武器 / 近战。
    fn compute_attack_type_bonuses(&mut self, base: &str, field_name: Option<&str>) -> (f64, f64) {
        let Some(prefix) = self.attack_type_prefix(base, field_name) else {
            return (0.0, 0.0);
        };
        let bound_key = self.bind_skill_weapon_key(base, field_name, Some(base));
        let Some(weapon_ref) = self
            .context
            .weapons_by_base()
            .get(bound_key.as_str())
            .copied()
            .or_else(|| self.context.resolve_weapon_ref(None))
            .or(Some(WeaponRef::Melee))
        else {
            return (0.0, 0.0);
        };
        // 继承型同律不持有独立面板：解析为被继承的普通武器后，加成口径与普通武器一致
        //（`同律*` 前缀加成对继承型同律无影响）。
        let weapon_ref = self.context.inherited_target(weapon_ref);
        let weapon_prefix = self.context.weapon_prefix_ref(weapon_ref);
        if weapon_prefix.is_empty() {
            return (0.0, 0.0);
        }
        let scope = super::context::prefix_scope(weapon_prefix);
        let one =
            |attribute: &str| self.attack_type_bonus_one(weapon_prefix, &prefix, attribute, scope);
        (one("增伤"), one("独立增伤"))
    }

    fn attack_type_bonus_one(
        &self,
        weapon_prefix: &str,
        prefix: &str,
        attribute: &str,
        scope: &str,
    ) -> f64 {
        let multiplicative = attribute.ends_with("独立增伤");
        let get = |attr: &str, prefix: &str, include_mods: bool, include_buffs: bool| -> f64 {
            match (multiplicative, include_buffs) {
                (true, true) => self.context.total_bonus_mul(attr, prefix, include_mods),
                (true, false) => {
                    self.context
                        .total_bonus_mul_without_buffs(attr, prefix, include_mods)
                }
                (false, true) => self.context.total_bonus(attr, prefix, include_mods),
                (false, false) => {
                    self.context
                        .total_bonus_without_buffs(attr, prefix, include_mods)
                }
            }
        };
        // 候选键：按精确度从高到低（同律近战 / 近战 / 裸键；远程同构）。
        let keys = attack_type_keys(weapon_prefix, prefix, attribute);
        // 非 BUFF 来源逐层累计（MOD 只在自身作用域，降级不带 MOD）。
        let mut bonus = get(&keys[0], scope, true, false);
        if let Some(lower) = weapon_prefix.strip_prefix("同律") {
            let lower_scope = super::context::prefix_scope(lower);
            bonus += get(
                &format!("{}{}{}", lower, prefix, attribute),
                lower_scope,
                false,
                false,
            );
            // 同律槽位 MOD 直接作用于同律武器自身：其下位作用域（近战/远程）的细分属性同样生效。
            // 只有同律作用域 MOD 参与，近战/远程槽位 MOD 不随前缀降级穿透。
            if multiplicative {
                bonus += self
                    .context
                    .scoped_mods_mul_bonus(&format!("{}{}{}", lower, prefix, attribute), scope)
                    - 1.0;
            } else {
                bonus += self
                    .context
                    .scoped_mods_bonus(&format!("{}{}{}", lower, prefix, attribute), scope);
            }
        }
        // 近战系裸键（如 `下落增伤`）：普通/同律近战都只在这里计一次，降级分支不得重复累加。
        if weapon_prefix.contains("近战") {
            bonus += get(&format!("{}{}", prefix, attribute), scope, true, false);
        }
        // MOD/武器效果层（buffProps）与 BUFF：每层按精确度短路只取最精确一档；
        // 独立增伤不走效果层（与 total_bonus_mul 既有口径一致）。
        if !multiplicative {
            bonus += self.context.attack_type_effect_bonus(&keys);
        }
        // BUFF 共享池：按精确度短路，每个来源只在最精确的一档计一次（CSS specificity 式）。
        let buff_bonus = self.context.attack_type_buff_bonus(&keys, multiplicative);
        if multiplicative {
            // 非 BUFF 与 BUFF 各自成因子：Π(1+v) 无法由净增量相加还原
            bonus = (1.0 + bonus) * (1.0 + buff_bonus) - 1.0;
        } else {
            bonus += buff_bonus;
        }
        // 普通近战/远程专属细分键（`普通近战普攻增伤` 等）：只进普通面板；继承型同律在入口已解析为
        // 被继承武器，前缀天然是近战/远程追加，非继承的同律面板不追加。
        // 独立增伤与既有前缀键各自成因子，不做加性合并。
        if weapon_prefix == "近战" || weapon_prefix == "远程" {
            let ordinary = get(
                &format!("普通{}{}{}", weapon_prefix, prefix, attribute),
                scope,
                true,
                true,
            );
            if multiplicative {
                return (1.0 + bonus) * (1.0 + ordinary) - 1.0;
            }
            bonus += ordinary;
        }
        bonus
    }

    /// 字段 tag → 攻击类型前缀。
    fn attack_type_prefix(&mut self, base: &str, field_name: Option<&str>) -> Option<String> {
        let field_name = field_name?;
        let resolved = self
            .skill_keys
            .get(base)
            .map(String::as_str)
            .unwrap_or(base)
            .to_string();
        let fields = self.fields_for(&resolved)?;
        let field = fields.iter().find(|field| {
            field.safe_name.contains(field_name) || field.name.contains(field_name)
        })?;
        const MAP: &[(&str, &[&str])] = &[
            ("普攻", &["普攻", "普通攻击"]),
            ("蓄力", &["蓄力攻击"]),
            ("下落", &["下落攻击"]),
            ("滑行", &["滑行攻击"]),
        ];
        for (prefix, names) in MAP {
            if names
                .iter()
                .any(|name| field.tags.iter().any(|tag| tag == name))
            {
                return Some((*prefix).to_string());
            }
        }
        None
    }

    /// 技能表达式求值（`{%}` / `{}` 占位符）。
    fn evaluate_format(&mut self, format: &str, value1: f64, value2: f64, base_value: f64) -> f64 {
        crate::prof!("ast_eval::evaluate_format");
        // 也永不出现在多字节字符的后续字节中，故与字符扫描等价。
        let raw = format.as_bytes();
        let mut count = 0usize;
        let mut expression = String::with_capacity(format.len());
        let mut index = 0usize;
        let mut literal = 0usize;
        while index < raw.len() {
            let percent = raw[index] == b'{'
                && raw.get(index + 1) == Some(&b'%')
                && raw.get(index + 2) == Some(&b'}');
            let plain = !percent && raw[index] == b'{' && raw.get(index + 1) == Some(&b'}');
            if percent || plain {
                expression.push_str(&format[literal..index]);
                count += 1;
                let value = if count % 2 == 1 { value1 } else { value2 };
                if percent {
                    expression.push_str(&format!("({} * {})", value, base_value));
                } else {
                    expression.push_str(&format!("{}", value));
                }
                index += if percent { 3 } else { 2 };
                literal = index;
                continue;
            }
            // `{`/`}`/`%` 均为 ASCII，不可能出现在 UTF-8 后续字节中，逐字节步进即可；
            // 切片起止恒为字符边界（`literal`/`index` 只停在 ASCII 处）。
            index += 1;
        }
        expression.push_str(&format[literal..]);
        let expression = expression.replace('×', "*");
        // 纯算术表达式走轻量求值（语义与 AST 求值一致，见 `eval_arith`）；
        // 含变量 / 单位 / 中文的回退到完整解析求值。
        if let Some(fast) = eval_arith(&expression) {
            if !fast.is_nan() {
                return fast;
            }
            return format_arith_fallback(&expression, value1, base_value);
        }
        // 模板级分类：不含字段引用、且模板结构决定解析必失败的（如 `{}米`），
        // 直接回退，省掉每次拼串后的解析浪费。分类用零值试解析一次定格：
        // 占位符只换数字字面量，不改变解析成败（误判只损失优化，不改语义——
        // 见 `format_kind`）。
        if !expression.contains('[') && format_kind(format) == FormatKind::Fallback {
            return format_arith_fallback(&expression, value1, base_value);
        }
        // 数字表达式同样走本求值器（静态表求值器已按 spec §2 从 ast_parser 剥离）；
        // 此时表达式里只剩数字与算符，无变量/伤害字段，行为与静态求值一致。
        let saved_scope = std::mem::take(&mut self.scope_stack);
        let result =
            parse_cached(&expression).and_then(|ast| self.eval(&ast, &TemporaryAttrs::new()));
        self.scope_stack = saved_scope;
        if let Ok(value) = result
            && !value.is_nan()
        {
            return value;
        }
        format_arith_fallback(&expression, value1, base_value)
    }

    /// 求值自定义变量。
    fn evaluate_custom_variable(&mut self, name: &str) -> Option<f64> {
        crate::prof!("ast_eval::evaluate_custom_variable");
        // 变量缓存命中会跳过内层表达式的读取记录（读取集不可枚举）——整体放弃缓存
        self.volatile();
        if let Some(value) = self.store.variable_cache.get(name) {
            crate::prof::incr("var::hit");
            return Some(*value);
        }
        // 变量必须存在；解析失败按上游 `unwrap_or(0)` 记 0（不阻塞其它变量）。
        let expression = self.context.custom_variables.get(name)?.clone();
        if self.resolving_variables.iter().any(|item| item == name) {
            return Some(0.0);
        }
        // 轻量会话（`with_panels`）不预编译变量，按需解析（全局解析缓存）。
        let ast = match self.variable_asts.get(name) {
            Some(ast) => Some(ast.clone()),
            None => parse_cached(&expression).ok(),
        };
        self.resolving_variables.push(name.to_string());
        crate::prof::incr("var::eval");
        let value = match ast {
            // 变量表达式同样先校验命名空间；失败按上游「该变量求值 0」处理
            Some(ast) if self.validate_ast(&ast).is_ok() => {
                self.eval(&ast, &TemporaryAttrs::new()).unwrap_or(0.0)
            }
            Some(_) => 0.0,
            None => 0.0,
        };
        self.resolving_variables.pop();
        let safe = if value.is_finite() { value } else { 0.0 };
        match self.store.variable_cache.get(name) {
            Some(prev) if prev.to_bits() == safe.to_bits() => crate::prof::incr("var::same_value"),
            _ => crate::prof::incr("var::changed_value"),
        }
        self.store.variable_cache.insert(name.to_string(), safe);
        Some(safe)
    }

    /// 求值自定义函数。
    fn evaluate_custom_function(
        &mut self,
        name: &str,
        args: &[f64],
    ) -> Result<Option<f64>, String> {
        if self.functions.contains_key(name) {
            self.volatile();
        }
        let Some((params, body)) = self.functions.get(name).cloned() else {
            return Ok(None);
        };
        if params.len() != args.len() {
            return Err(format!(
                "函数 \"{}\" 需要 {} 个参数,实际传入 {}",
                name,
                params.len(),
                args.len()
            ));
        }
        if self.resolving_functions.iter().any(|item| item == name) {
            return Ok(Some(0.0));
        }
        // 函数体以参数作用域求值：这里用「参数替换」的方式复用主求值器
        let ast = match self.function_asts.get(name) {
            Some(ast) => ast.clone(),
            None => parse_cached(&body)?,
        };
        self.resolving_functions.push(name.to_string());
        let mut bound: HashMap<String, f64> = HashMap::new();
        for (index, param) in params.iter().enumerate() {
            bound.insert(param.clone(), args[index]);
        }
        self.scope_stack.push(bound);
        let value = self.eval(&ast, &TemporaryAttrs::new());
        self.scope_stack.pop();
        self.resolving_functions.pop();
        value.map(Some)
    }

    /// 合并字段临时属性。
    fn merge_temporary(
        &mut self,
        attributes: &[(String, AstNode)],
        inherited: &TemporaryAttrs,
    ) -> Result<TemporaryAttrs, String> {
        let mut merged = inherited.clone();
        for (name, node) in attributes {
            let increment = self.eval(node, inherited)?;
            // `自属性追伤` 是输入侧别名，按角色自身元素折叠进 `<元素>属性追伤`（面板不携带 `自属性追伤`）；
            // 聚合 `追加伤害` 与计数 `追伤种类` 只读，写入惰性忽略
            let name = crate::additional_damage::fold_key(name, &self.context.char.element);
            if name == crate::additional_damage::LEGACY_KEY
                || name == crate::additional_damage::COUNT_KEY
            {
                continue;
            }
            *merged.entry(name.to_string()).or_insert(0.0) += increment;
        }
        Ok(merged)
    }

    /// 取成员访问对象。
    fn property_context(
        &mut self,
        node: &AstNode,
        temporary: &TemporaryAttrs,
    ) -> Option<(String, Option<String>, bool, TemporaryAttrs)> {
        match node {
            AstNode::Property {
                name,
                namespace,
                force_attr,
            } => Some((
                name.clone(),
                namespace.clone(),
                *force_attr,
                temporary.clone(),
            )),
            AstNode::TemporaryAttributes { target, attributes } => {
                let merged = self.merge_temporary(attributes, temporary).ok()?;
                self.property_context(target, &merged)
            }
            _ => None,
        }
    }

    /// `hp(血量%)`：背水乘区 × 昂扬乘区。
    fn evaluate_hp(&mut self, hp_percent: f64) -> f64 {
        self.volatile();
        let attrs = &self.attrs;
        let desperate = self.context.desperate_multiplier(attrs, Some(hp_percent));
        let boost = self.context.boost_multiplier(attrs, Some(hp_percent));
        desperate * boost
    }

    /// 在参数作用域里取值（自定义函数的形参）。
    fn scope_value(&self, name: &str) -> Option<f64> {
        self.scope_stack
            .last()
            .and_then(|scope| scope.get(name).copied())
    }

    /// 编译 harness 复用通道：与求值路径同函数同缓存，逐位由构造保证。
    pub(crate) fn skill_field_value_pub(
        &mut self,
        name: &str,
        namespace: Option<&str>,
        temporary: &TemporaryAttrs,
    ) -> Result<f64, String> {
        self.skill_field_value(name, namespace, temporary)
    }

    /// 编译 harness 复用通道：缩放后字段值对（`fields_with_attr` 全链产物）。
    ///
    /// `field_of` 原样暴露——缩放/条件BUFF/多重/等级解析全部走解释器同一份代码。
    pub(crate) fn scaled_field_values_pub(
        &mut self,
        name: &str,
        namespace: Option<&str>,
    ) -> Option<(f64, f64)> {
        let field_ref = self.field_of(name, namespace)?;
        let field = field_ref.get();
        Some((field.value, field.value2))
    }

    /// 编译 harness 复用通道：`summon_attrs` 原样暴露。
    pub(crate) fn summon_attrs_pub(
        &mut self,
        base: &str,
        temporary: &TemporaryAttrs,
        field_name: Option<&str>,
        namespace: Option<&str>,
    ) -> AttrMap {
        self.summon_attrs(base, temporary, field_name, namespace, None)
    }

    /// 编译 harness 复用通道：`attack_type_bonuses` 原样暴露。
    pub(crate) fn attack_type_bonuses_pub(
        &mut self,
        base: &str,
        field_name: Option<&str>,
    ) -> (f64, f64) {
        self.attack_type_bonuses(base, field_name)
    }

    /// 编译 harness 复用通道：面板表只读视图。
    pub(crate) fn panels_pub(&self) -> &HashMap<String, AttrMap> {
        &self.weapon_panels
    }

    /// 最近一次求值算出的伤害明细（界面用它展示分量）。
    pub fn current_damage(&self) -> Option<DamageResult> {
        self.last_damage
    }
}

/// 会话结束把持久缓存还回 context：下次求值（含收敛重入的中间 pass）接着复用。
/// 嵌套会话各自取还，槽位空转的那次退化为全新冷缓存，与 v1 每 pass 新建等价。
impl Drop for Evaluator<'_, '_> {
    fn drop(&mut self) {
        let store = std::mem::take(&mut self.store);
        self.context.eval_store = store;
    }
}

/// 格式串兜底求值；对应上游 `evaluateExpression` 的 `Function` 安全求值分支：/// 含单位/中文的模板剥离非算术字符后求值（如 `(1736.7)最大生命+199.2` →
/// `(1736.7)+199.2`）。仍失败时调用方回退 `value1 * base_value`。
fn eval_sanitized_arith(expression: &str) -> Option<f64> {
    let clean: String = expression
        .chars()
        .filter(|c| c.is_ascii_digit() || "+-*/.() \t\n\r".contains(*c))
        .collect();
    if clean.trim().is_empty() {
        return None;
    }
    eval_arith(&clean)
}

/// 纯算术快路：占位后的表达式若只含数字与四则算符/括号，直接求值，跳过词法/语法分析。
/// 与 AST 求值一致的要点：除零得 `0.0`；`e`/`E`/`%`/`//` 直接回退（AST 把 `e`
/// 切成标识符，`1e3` 解析失败走回退）；运算符后的正负号、括号内前导正负号一律
/// 回退（回退即完整解析，结果相同）；任何语法失败返回 `None`。
fn eval_arith(expression: &str) -> Option<f64> {
    let bytes = expression.as_bytes();
    let mut has_digit = false;
    for &byte in bytes {
        match byte {
            b'0'..=b'9' => has_digit = true,
            b'+' | b'-' | b'*' | b'/' | b'(' | b')' | b'.' | b' ' => {}
            _ => return None,
        }
    }
    if !has_digit || expression.contains("//") {
        return None;
    }
    let mut parser = ArithParser {
        text: expression,
        bytes,
        pos: 0,
    };
    let value = parser.parse_expr()?;
    parser.skip_spaces();
    if parser.pos != bytes.len() {
        return None;
    }
    Some(value)
}

/// 递归下降算术解析：`expr := term (('+'|'-') term)*`，左结合，与 `ast_parser` 同优先级。
struct ArithParser<'x> {
    text: &'x str,
    bytes: &'x [u8],
    pos: usize,
}

impl ArithParser<'_> {
    fn skip_spaces(&mut self) {
        while self.pos < self.bytes.len() && self.bytes[self.pos] == b' ' {
            self.pos += 1;
        }
    }

    fn parse_expr(&mut self) -> Option<f64> {
        let mut left = self.parse_term()?;
        loop {
            self.skip_spaces();
            let op = match self.bytes.get(self.pos) {
                Some(b'+') => b'+',
                Some(b'-') => b'-',
                _ => return Some(left),
            };
            self.pos += 1;
            self.skip_spaces();
            // AST 把二元运算符后的正负号判为缺操作数，这里同样回退。
            if matches!(self.bytes.get(self.pos), Some(b'+') | Some(b'-')) {
                return None;
            }
            let right = self.parse_term()?;
            left = if op == b'+' {
                left + right
            } else {
                left - right
            };
        }
    }

    fn parse_term(&mut self) -> Option<f64> {
        let mut left = self.parse_factor()?;
        loop {
            self.skip_spaces();
            let op = match self.bytes.get(self.pos) {
                Some(b'*') => b'*',
                Some(b'/') => b'/',
                _ => return Some(left),
            };
            self.pos += 1;
            self.skip_spaces();
            if matches!(self.bytes.get(self.pos), Some(b'+') | Some(b'-')) {
                return None;
            }
            let right = self.parse_factor()?;
            // 除零得 `0.0`，与 `eval` 的 `/` 分支一致。
            left = if op == b'*' || right != 0.0 {
                if op == b'*' {
                    left * right
                } else {
                    left / right
                }
            } else {
                0.0
            };
        }
    }

    fn parse_factor(&mut self) -> Option<f64> {
        self.skip_spaces();
        let byte = *self.bytes.get(self.pos)?;
        if byte == b'(' {
            self.pos += 1;
            self.skip_spaces();
            // 括号内前导正负号回退（与完整解析结果相同）。
            if matches!(self.bytes.get(self.pos), Some(b'+') | Some(b'-')) {
                return None;
            }
            let value = self.parse_expr()?;
            self.skip_spaces();
            if self.bytes.get(self.pos) != Some(&b')') {
                return None;
            }
            self.pos += 1;
            return Some(value);
        }
        // 仅表达式开头允许前导负号（运算符后/括号内已在上层拒绝）。
        let negative = if byte == b'-' {
            self.pos += 1;
            self.skip_spaces();
            if matches!(self.bytes.get(self.pos), Some(b'+') | Some(b'-')) {
                return None;
            }
            true
        } else {
            false
        };
        // 数字扫描（须以数字开头；`.` 是独立 Dot 词法单元）。
        // `.5` 在完整解析中失败，故回退）；`1.2.3` 解析失败即回退
        // （AST 对应 `Number(NaN)`，调用方同样回退）。
        if self.pos >= self.bytes.len() || !self.bytes[self.pos].is_ascii_digit() {
            return None;
        }
        let start = self.pos;
        while self.pos < self.bytes.len()
            && (self.bytes[self.pos].is_ascii_digit() || self.bytes[self.pos] == b'.')
        {
            self.pos += 1;
        }
        let value: f64 = self.text[start..self.pos].parse().ok()?;
        Some(if negative { -value } else { value })
    }
}
/// 命名空间 → 技能字段表键：别名（E/Q/P）优先，其次技能名 / `safeName` / 表达式标识符。
pub(crate) fn build_skill_keys(context: &BuildContext<'_>) -> HashMap<String, String> {
    let mut keys = HashMap::new();
    for (index, aliases) in [["E", "e"], ["Q", "q"], ["P", "p"]].iter().enumerate() {
        if let Some(skill) = context.char.skills.get(index) {
            for alias in aliases {
                keys.insert((*alias).to_string(), skill.safe_name.clone());
            }
        }
    }
    for skill in context.all_skills() {
        keys.entry(skill.name.clone())
            .or_insert_with(|| skill.safe_name.clone());
        keys.entry(skill.safe_name.clone())
            .or_insert_with(|| skill.safe_name.clone());
        // 表达式标识符：技能名含引号 / 感叹号等词法器不接受的标点时仍可写进表达式
        keys.entry(super::models::to_expr_identifier(&skill.name))
            .or_insert_with(|| skill.safe_name.clone());
    }
    keys
}

/// 命名空间 → 武器面板键。
fn build_panel_keys(
    context: &BuildContext<'_>,
    weapon_panels: &HashMap<String, AttrMap>,
) -> HashMap<String, String> {
    let mut keys: HashMap<String, String> = weapon_panels
        .keys()
        .map(|key| (key.clone(), key.clone()))
        .collect();
    for (name, weapon) in context.weapons_by_base() {
        let slot = match weapon {
            WeaponRef::Melee => "近战",
            WeaponRef::Ranged => "远程",
            WeaponRef::Skill => "同律",
            WeaponRef::Selected => continue,
        };
        keys.entry(name.clone()).or_insert_with(|| slot.to_string());
    }
    keys
}

/// 预编译自定义变量表达式（解析失败按上游 `unwrap_or(0)` 处理，不放进表）。
pub(crate) fn compiled_variables(
    context: &BuildContext<'_>,
) -> HashMap<String, std::sync::Arc<AstNode>> {
    context
        .custom_variables
        .iter()
        .filter_map(|(name, expression)| {
            parse_cached(expression).ok().map(|ast| (name.clone(), ast))
        })
        .collect()
}

/// 武器伤害关键词 → 装备槽位。
/// 格式模板分类：`Fallback` = 拼串后解析必失败（可直接回退）；
/// `Evaluate` = 需完整解析求值（含变量引用或合法表达式结构）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum FormatKind {
    Fallback,
    Evaluate,
}

/// 格式串最终回退：先按上游 `Function` 口径剥离非算术字符求值，仍失败才取 `value1 * base`。
fn format_arith_fallback(expression: &str, value1: f64, base_value: f64) -> f64 {
    if let Some(value) = eval_sanitized_arith(expression)
        && !value.is_nan()
    {
        return value;
    }
    value1 * base_value
}

/// 模板分类（零值试解析一次定格，结果进程级缓存）。
/// 安全方向：零值试解析失败 → 实际值同样失败（占位符只换数字字面量）。
/// 不改变模板的词法结构）→ 回退等价；零值成功 → 一律真求值。
/// 数字打印的极端形态（`inf`/`NaN`/科学计数）只会让「本可回退的进了求值」
/// （`inf` 是合法标识符，parse 成功走求值，与原来一致），不会反向误判。
fn format_kind(template: &str) -> FormatKind {
    thread_local! {
        static KINDS: std::cell::RefCell<HashMap<String, FormatKind>> =
            std::cell::RefCell::new(HashMap::new());
    }
    if let Some(kind) = KINDS.with(|cache| cache.borrow().get(template).copied()) {
        return kind;
    }
    // 零值试解析：占位符按出现序填 0，`{%}` 填 `(0 * 0)`。
    let mut probe = String::with_capacity(template.len());
    let raw = template.as_bytes();
    let mut index = 0usize;
    let mut literal = 0usize;
    while index < raw.len() {
        let percent = raw[index] == b'{'
            && raw.get(index + 1) == Some(&b'%')
            && raw.get(index + 2) == Some(&b'}');
        let plain = !percent && raw[index] == b'{' && raw.get(index + 1) == Some(&b'}');
        if percent || plain {
            probe.push_str(&template[literal..index]);
            probe.push_str(if percent { "(0 * 0)" } else { "(0)" });
            index += if percent { 3 } else { 2 };
            literal = index;
            continue;
        }
        index += 1;
    }
    probe.push_str(&template[literal..]);
    let probe = probe.replace('×', "*");
    let kind = match parse_cached(&probe) {
        Ok(_) => FormatKind::Evaluate,
        Err(_) => FormatKind::Fallback,
    };
    KINDS.with(|cache| {
        cache.borrow_mut().insert(template.to_string(), kind);
    });
    kind
}

pub(crate) fn parse_cached(expression: &str) -> Result<std::sync::Arc<AstNode>, String> {
    thread_local! {
        static PARSED: std::cell::RefCell<HashMap<String, Result<std::sync::Arc<AstNode>, String>>> =
            std::cell::RefCell::new(HashMap::new());
    }
    PARSED.with(|cache| {
        if let Some(found) = cache.borrow().get(expression) {
            return found.clone();
        }
        let parsed =
            parse_expression(expression, crate::evaluate::macros()).map(std::sync::Arc::new);
        let mut cache = cache.borrow_mut();
        if cache.len() >= 4096 {
            cache.clear();
        }
        cache.insert(expression.to_string(), parsed.clone());
        parsed
    })
}

pub fn weapon_damage_field_base(field_name: &str) -> Option<&'static str> {
    match field_name {
        "[近战]" => Some("近战"),
        "[远程]" => Some("远程"),
        "[同律]" => Some("同律"),
        _ => None,
    }
}

/// 攻击细分乘区的候选键，按精确度从高到低排列（CSS specificity 式）。
/// 分词为 `同律近战 / 普通近战 / 近战`（远程同构）：面板专属键最精确，`近战`/`远程` 是普通与同律
/// 共享的次精确档，裸键 `<攻击类型><增伤>` 只对近战系生效、作为兜底档。
fn attack_type_keys(weapon_prefix: &str, prefix: &str, attribute: &str) -> Vec<String> {
    let mut keys = vec![format!("{}{}{}", weapon_prefix, prefix, attribute)];
    if let Some(lower) = weapon_prefix.strip_prefix("同律") {
        keys.push(format!("{}{}{}", lower, prefix, attribute));
    }
    if weapon_prefix.contains("近战") {
        keys.push(format!("{}{}", prefix, attribute));
    }
    keys
}

#[cfg(test)]
mod aggregate_tests {
    use super::*;
    use crate::config::CharSettings;
    use crate::record::Record;
    use crate::tables::BuildTables;
    use serde_json::json;

    #[test]
    fn summon_attrs_skips_char_chase_conditional_props() {
        let mut tables = BuildTables::default();
        tables.chars.insert(
            1,
            Record::from_value(&json!({
                "id": 1, "名称": "测试角色", "属性": "光", "精通": ["重剑"],
                "基础攻击": 100, "基础生命": 1000, "基础防御": 100,
                "基础护盾": 100, "基础神智": 100,
                "技能": [{
                    "id": 101, "名称": "测试技能", "类型": "E",
                    "字段": [{"名称": "[暗影奔袭]伤害", "影响": "技能威力", "值": 1.0}]
                }]
            })),
        );
        tables.monsters.insert(
            130,
            Record::from_value(&json!({
                "id": 130, "n": "木桩", "atk": 10, "def": 300, "hp": 1000
            })),
        );
        let buff = Record::from_value(&json!({
            "id": 2, "名称": "U71条件追伤", "技能": "暗影奔袭", "自属性追伤": 0.3
        }));
        tables.buffs.insert(buff.text("名称"), buff);
        let settings = CharSettings {
            base_name: "测试技能".to_string(),
            melee_weapon: 0,
            ranged_weapon: 0,
            aura_mod: 0,
            enemy_id: 130,
            buffs: vec![("U71条件追伤".to_string(), 1.0, None)],
            ..Default::default()
        };
        let mut context = BuildContext::new(&tables, 1, &settings).expect("装配构筑");
        let mut evaluator = Evaluator::new(&mut context);
        let attrs = evaluator.summon_attrs(
            "测试技能",
            &TemporaryAttrs::new(),
            Some("[暗影奔袭]伤害"),
            None,
            None,
        );
        // 角色不持有追伤：条件分量键不在角色属性中，合并时被跳过，也不产生聚合
        assert_eq!(attrs.get("自属性追伤"), None);
        assert_eq!(attrs.get("追加伤害"), None);

        // AST 临时属性：BonusDamage* 不产生追伤语义（只迁 追加伤害）
        let merged = evaluator
            .merge_temporary(
                &[(
                    "BonusDamage_Fire".to_string(),
                    crate::ast_parser::AstNode::Number(0.3),
                )],
                &TemporaryAttrs::new(),
            )
            .expect("merge");
        assert_eq!(merged.get("BonusDamage_Fire"), Some(&0.3));
        assert_eq!(merged.get("火属性追伤"), None);
        assert_eq!(merged.get("自属性追伤"), None);
        let merged = evaluator
            .merge_temporary(
                &[(
                    "追加伤害".to_string(),
                    crate::ast_parser::AstNode::Number(0.3),
                )],
                &TemporaryAttrs::new(),
            )
            .expect("merge");
        assert_eq!(merged.get("自属性追伤"), None);
        // 聚合 `追加伤害` 只读：临时属性写入惰性忽略，不产生任何分量
        assert_eq!(merged.get("光属性追伤"), None);
        assert_eq!(merged.get("追加伤害"), None);
    }
}
