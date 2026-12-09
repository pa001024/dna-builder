//! attr 表达式编译：收敛 pass 内逐字解释执行的表达式 AST 降为直线算子程序。
//!
//! 语义复制面（与 `ast_eval::Evaluator::with_panels` 轻量会话逐字对齐）：
//! - 读取解析链：技能字段（非伤害）→ 武器面板 → 角色属性，非零短路逐级 select；
//!   命名空间/字段模糊匹配/面板键归一全部编译期静态解析；
//! - 字段缩放管线 `fields_with_attr`：影响标记逐字段静态，缩放键读 per-BUFF 调整后快照；
//! - 封顶键 per-BUFF 扣除 / `原*` 未截断 / `充盈威力` 补差由调用方按 InputDesc 供值；
//! - 不可编译面（伤害/治疗字段、DOT、自定义变量、临时属性、召唤物字段、协战读取、
//!   hp/自定义函数）整体回退解释器——编译产物与解释器在收敛写回 harness 内共存。
//!
//! 位级论据：编译只是把语法树重排为直线算子，每个 f64 运算的次序、守卫
//! （`/` `%` `//` 的 rhs 零守卫、原始 `/=` 无守卫）与舍入与解释器逐字一致；
//! 常数折叠只做 IEEE 等值变换（同序同运算）。

use std::collections::HashMap;

use crate::ast_parser::{AstNode, parse_expression};
use crate::context::{BuildContext, WeaponRef};

/// 编译程序的输入描述：求值 harness 按描述逐 pass 供值。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub(crate) enum InputDesc {
    /// 角色属性键（驻留）+ 缺失默认值 bits：封顶键由 harness 按 per-BUFF 扣除/钳制供值，
    /// `原*`/`充盈威力` 等同理——程序本身不感知调整逻辑。
    /// 默认值逐读取点语义：字段缩放键 1.0（`unwrap_or(1.0)`），标识符属性读 0.0。
    Attr(&'static str, u64),
    /// 武器面板读取：`(解析后面板键, 驻留属性键)`。
    Panel(String, &'static str),
    /// 伤害实例合并属性读取：`(实例表下标, 驻留属性键)`——harness 按实例 spec
    /// 原样跑 summon_attrs（召唤继承 + 条件BUFF合并，不含临时属性）后逐键供值。
    Merged(u32, &'static str),
    /// `total_bonus(键, "角色", true)` 直读（触发倍率等伤害链直读面）。
    TotalBonus(&'static str),
    /// `scoped_mods_bonus(键, 槽域)` 直读（DOT 槽域歧视口径）。
    ScopedMods(&'static str, &'static str),
    /// 攻击细分乘区直读：`(实例表下标, 是否独立增伤)`——harness 走 attack_type_bonuses 缓存。
    AtkType(u32, bool),
    /// 任意原生供值（键为 intern 驻留串）：harness 原生表逐键填充，缺省取默认 bits。
    /// 用于不宜入编译面的杂项标量（箭雨惩罚 / DOT 开关聚合等）。
    Native(&'static str, u64),
}

/// 直线算子：下标即槽位（每个算子写自己的槽位，引用必在前）。
#[derive(Debug, Clone, Copy)]
pub(crate) enum XOp {
    Const(u64),
    Input(u32),
    Add(u32, u32),
    Sub(u32, u32),
    Mul(u32, u32),
    /// 原始 f64 除法（字段缩放管线的 `/=` 语义，无零守卫）。
    Div(u32, u32),
    /// 表达式 `/`：`rhs != 0` 时除，否则 0。
    DivZ(u32, u32),
    /// 表达式 `%`：同守卫。
    ModZ(u32, u32),
    /// 表达式 `//`：同守卫，商取 floor。
    FloorDivZ(u32, u32),
    Neg(u32),
    Floor(u32),
    Ceil(u32),
    MinF(u32, u32),
    MaxF(u32, u32),
    PowF(u32, u32),
    Ln(u32),
    /// `cond != 0` 取 `a` 否则 `b`（解析链的非零短路；两端都求值，选择无分支副作用）。
    SelectNz(u32, u32, u32),
    /// `f64::clamp` 语义（NaN 输入得 NaN）。
    Clamp(u32, u32, u32),
    /// 比较产出 1.0/0.0（IEEE 语义：NaN 一律 0.0）。
    Gt(u32, u32),
    Ge(u32, u32),
    Lt(u32, u32),
    Le(u32, u32),
    /// 是否为 NaN（1.0/0.0）。
    IsNan(u32),
}

/// 编译产物：直线算子程序 + 输入表。
#[derive(Debug, Clone)]
pub(crate) struct Program {
    pub(crate) ops: Vec<XOp>,
    pub(crate) inputs: Vec<InputDesc>,
    pub(crate) result: u32,
    /// 附加输出槽位（伤害成员的 12 路输出；空表 = 单输出程序）。
    pub(crate) extra_results: Vec<u32>,
}

impl Program {
    /// 直线求值：`input_values` 与 `inputs` 等长（harness 供值），`buf` 复用避免分配。
    pub(crate) fn eval(&self, input_values: &[f64], buf: &mut Vec<f64>) -> f64 {
        buf.clear();
        buf.reserve(self.ops.len());
        for op in &self.ops {
            let value = match *op {
                XOp::Const(bits) => f64::from_bits(bits),
                XOp::Input(index) => input_values.get(index as usize).copied().unwrap_or(0.0),
                XOp::Add(a, b) => buf[a as usize] + buf[b as usize],
                XOp::Sub(a, b) => buf[a as usize] - buf[b as usize],
                XOp::Mul(a, b) => buf[a as usize] * buf[b as usize],
                XOp::Div(a, b) => buf[a as usize] / buf[b as usize],
                XOp::DivZ(a, b) => {
                    let rhs = buf[b as usize];
                    if rhs != 0.0 {
                        buf[a as usize] / rhs
                    } else {
                        0.0
                    }
                }
                XOp::ModZ(a, b) => {
                    let rhs = buf[b as usize];
                    if rhs != 0.0 {
                        buf[a as usize] % rhs
                    } else {
                        0.0
                    }
                }
                XOp::FloorDivZ(a, b) => {
                    let rhs = buf[b as usize];
                    if rhs != 0.0 {
                        (buf[a as usize] / rhs).floor()
                    } else {
                        0.0
                    }
                }
                XOp::Neg(a) => -buf[a as usize],
                XOp::Floor(a) => buf[a as usize].floor(),
                XOp::Ceil(a) => buf[a as usize].ceil(),
                XOp::MinF(a, b) => buf[a as usize].min(buf[b as usize]),
                XOp::MaxF(a, b) => buf[a as usize].max(buf[b as usize]),
                XOp::PowF(a, b) => buf[a as usize].powf(buf[b as usize]),
                XOp::Ln(a) => buf[a as usize].ln(),
                XOp::SelectNz(cond, a, b) => {
                    if buf[cond as usize] != 0.0 {
                        buf[a as usize]
                    } else {
                        buf[b as usize]
                    }
                }
                XOp::Clamp(a, lo, hi) => buf[a as usize].clamp(buf[lo as usize], buf[hi as usize]),
                XOp::Gt(a, b) => {
                    if buf[a as usize] > buf[b as usize] {
                        1.0
                    } else {
                        0.0
                    }
                }
                XOp::Ge(a, b) => {
                    if buf[a as usize] >= buf[b as usize] {
                        1.0
                    } else {
                        0.0
                    }
                }
                XOp::Lt(a, b) => {
                    if buf[a as usize] < buf[b as usize] {
                        1.0
                    } else {
                        0.0
                    }
                }
                XOp::Le(a, b) => {
                    if buf[a as usize] <= buf[b as usize] {
                        1.0
                    } else {
                        0.0
                    }
                }
                XOp::IsNan(a) => {
                    if buf[a as usize].is_nan() {
                        1.0
                    } else {
                        0.0
                    }
                }
            };
            buf.push(value);
        }
        buf.get(self.result as usize).copied().unwrap_or(0.0)
    }

    /// 多输出求值：主结果 + 附加输出按序写入 `out`（长度须等于 extra_results）。
    pub(crate) fn eval_multi(
        &self,
        input_values: &[f64],
        buf: &mut Vec<f64>,
        out: &mut [f64],
    ) -> f64 {
        let main = self.eval(input_values, buf);
        for (index, slot) in self.extra_results.iter().enumerate() {
            if let Some(value) = out.get_mut(index) {
                *value = buf.get(*slot as usize).copied().unwrap_or(0.0);
            }
        }
        main
    }

    /// 输入表（harness 供值顺序与闭集分析的静态读取面共用）。
    pub(crate) fn input_descs(&self) -> &[InputDesc] {
        &self.inputs
    }
}

/// 单条表达式的编译结果。
pub(crate) enum CompileOutcome {
    Compiled(Program),
    /// 语言面超出编译子集：回退解释器（语义保持逐字）。
    Fallback,
}

/// lowering 内部的值代表：编译期常量直接折叠（IEEE 等值），否则引用槽位。
#[derive(Debug, Clone, Copy)]
pub(crate) enum V {
    Const(u64),
    Slot(u32),
}

impl V {
    pub(crate) fn as_const(&self) -> Option<f64> {
        match self {
            V::Const(bits) => Some(f64::from_bits(*bits)),
            V::Slot(_) => None,
        }
    }
}

pub(crate) struct Lowerer<'a> {
    pub(crate) ops: Vec<XOp>,
    pub(crate) inputs: Vec<InputDesc>,
    pub(crate) input_index: HashMap<InputDesc, u32>,
    pub(crate) ctx: &'a BuildContext<'a>,
    pub(crate) skill_keys: &'a HashMap<String, String>,
    pub(crate) panel_keys: &'a HashMap<String, String>,
}

impl<'a> Lowerer<'a> {
    pub(crate) fn emit(&mut self, op: XOp) -> V {
        let slot = self.ops.len() as u32;
        self.ops.push(op);
        V::Slot(slot)
    }

    pub(crate) fn constant(&mut self, value: f64) -> V {
        V::Const(value.to_bits())
    }

    pub(crate) fn input(&mut self, desc: InputDesc) -> V {
        if let Some(index) = self.input_index.get(&desc) {
            return self.emit(XOp::Input(*index));
        }
        let index = self.inputs.len() as u32;
        self.inputs.push(desc.clone());
        self.input_index.insert(desc, index);
        self.emit(XOp::Input(index))
    }

    pub(crate) fn attr(&mut self, key: &str) -> V {
        self.input(InputDesc::Attr(
            crate::attrmap::intern(key),
            0.0f64.to_bits(),
        ))
    }

    /// 字段缩放键读取（`fields_with_attr` 的 `unwrap_or(1.0)` 口径）。
    pub(crate) fn attr_scaling(&mut self, key: &str) -> V {
        self.input(InputDesc::Attr(
            crate::attrmap::intern(key),
            1.0f64.to_bits(),
        ))
    }

    /// 强制槽位化（select/binary 的操作数可以是常量，但算子只接受槽位引用）。
    pub(crate) fn materialize(&mut self, value: V) -> u32 {
        match value {
            V::Slot(slot) => slot,
            V::Const(bits) => match self.emit(XOp::Const(bits)) {
                V::Slot(slot) => slot,
                V::Const(_) => unreachable!(),
            },
        }
    }

    pub(crate) fn binary(
        &mut self,
        kind: fn(u32, u32) -> XOp,
        a: V,
        b: V,
        fold: fn(f64, f64) -> f64,
    ) -> V {
        if let (Some(x), Some(y)) = (a.as_const(), b.as_const()) {
            return self.constant(fold(x, y));
        }
        let sa = self.materialize(a);
        let sb = self.materialize(b);
        self.emit(kind(sa, sb))
    }

    pub(crate) fn unary(&mut self, kind: fn(u32) -> XOp, a: V, fold: fn(f64) -> f64) -> V {
        if let Some(x) = a.as_const() {
            return self.constant(fold(x));
        }
        let sa = self.materialize(a);
        self.emit(kind(sa))
    }

    /// `cond != 0 ? a : b`：常量条件直接折叠分支。
    pub(crate) fn select_nz(&mut self, cond: V, a: V, b: V) -> V {
        if let Some(c) = cond.as_const() {
            return if c != 0.0 { a } else { b };
        }
        if let (Some(x), Some(y)) = (a.as_const(), b.as_const())
            && x.to_bits() == y.to_bits()
        {
            return a;
        }
        let sc = self.materialize(cond);
        let sa = self.materialize(a);
        let sb = self.materialize(b);
        self.emit(XOp::SelectNz(sc, sa, sb))
    }

    pub(crate) fn add(&mut self, a: V, b: V) -> V {
        self.binary(XOp::Add, a, b, |x, y| x + y)
    }
    pub(crate) fn sub(&mut self, a: V, b: V) -> V {
        self.binary(XOp::Sub, a, b, |x, y| x - y)
    }
    pub(crate) fn mul(&mut self, a: V, b: V) -> V {
        self.binary(XOp::Mul, a, b, |x, y| x * y)
    }
    /// 原始除法（字段缩放 `/=`）：无守卫。
    pub(crate) fn div_raw(&mut self, a: V, b: V) -> V {
        self.binary(XOp::Div, a, b, |x, y| x / y)
    }
    /// 表达式 `/`：rhs 零守卫（`-0.0` 同为 0，IEEE 比较语义两侧一致）。
    pub(crate) fn div_z(&mut self, a: V, b: V) -> V {
        if let Some(y) = b.as_const() {
            if y == 0.0 {
                return self.constant(0.0);
            }
            if let Some(x) = a.as_const() {
                return self.constant(x / y);
            }
        }
        let sa = self.materialize(a);
        let sb = self.materialize(b);
        self.emit(XOp::DivZ(sa, sb))
    }
    pub(crate) fn mod_z(&mut self, a: V, b: V) -> V {
        if let Some(y) = b.as_const() {
            if y == 0.0 {
                return self.constant(0.0);
            }
            if let Some(x) = a.as_const() {
                return self.constant(x % y);
            }
        }
        let sa = self.materialize(a);
        let sb = self.materialize(b);
        self.emit(XOp::ModZ(sa, sb))
    }
    pub(crate) fn floor_div_z(&mut self, a: V, b: V) -> V {
        if let Some(y) = b.as_const() {
            if y == 0.0 {
                return self.constant(0.0);
            }
            if let Some(x) = a.as_const() {
                return self.constant((x / y).floor());
            }
        }
        let sa = self.materialize(a);
        let sb = self.materialize(b);
        self.emit(XOp::FloorDivZ(sa, sb))
    }
    pub(crate) fn neg(&mut self, a: V) -> V {
        self.unary(XOp::Neg, a, |x| -x)
    }
    pub(crate) fn floor(&mut self, a: V) -> V {
        self.unary(XOp::Floor, a, |x| x.floor())
    }
    pub(crate) fn ceil(&mut self, a: V) -> V {
        self.unary(XOp::Ceil, a, |x| x.ceil())
    }
    pub(crate) fn min_f(&mut self, a: V, b: V) -> V {
        self.binary(XOp::MinF, a, b, |x, y| x.min(y))
    }
    pub(crate) fn max_f(&mut self, a: V, b: V) -> V {
        self.binary(XOp::MaxF, a, b, |x, y| x.max(y))
    }
    pub(crate) fn clamp_f(&mut self, a: V, lo: V, hi: V) -> V {
        if let (Some(x), Some(l), Some(h)) = (a.as_const(), lo.as_const(), hi.as_const()) {
            return self.constant(x.clamp(l, h));
        }
        let sa = self.materialize(a);
        let sl = self.materialize(lo);
        let sh = self.materialize(hi);
        self.emit(XOp::Clamp(sa, sl, sh))
    }
    pub(crate) fn gt(&mut self, a: V, b: V) -> V {
        self.binary(XOp::Gt, a, b, |x, y| if x > y { 1.0 } else { 0.0 })
    }
    pub(crate) fn ge(&mut self, a: V, b: V) -> V {
        self.binary(XOp::Ge, a, b, |x, y| if x >= y { 1.0 } else { 0.0 })
    }
    pub(crate) fn lt(&mut self, a: V, b: V) -> V {
        self.binary(XOp::Lt, a, b, |x, y| if x < y { 1.0 } else { 0.0 })
    }
    pub(crate) fn le(&mut self, a: V, b: V) -> V {
        self.binary(XOp::Le, a, b, |x, y| if x <= y { 1.0 } else { 0.0 })
    }
    /// IEEE `==` 产出 1.0/0.0：(a>=b 且 a<=b)（NaN 两侧皆假 → 0.0，语义正确）。
    pub(crate) fn eq_f(&mut self, a: V, b: V) -> V {
        let ge = self.ge(a, b);
        let le = self.le(a, b);
        self.mul(ge, le)
    }
    /// `x != 0` 判定值（1.0/0.0）：`select(x, 1, 0)` 的直白形。
    pub(crate) fn nonzero(&mut self, x: V) -> V {
        let one = self.constant(1.0);
        let zero = self.constant(0.0);
        self.select_nz(x, one, zero)
    }
    /// 逻辑合取（操作数须为 1.0/0.0 判定值）。
    pub(crate) fn and01(&mut self, a: V, b: V) -> V {
        self.mul(a, b)
    }
    pub(crate) fn is_nan_op(&mut self, a: V) -> V {
        if let Some(x) = a.as_const() {
            return self.constant(if x.is_nan() { 1.0 } else { 0.0 });
        }
        let sa = self.materialize(a);
        self.emit(XOp::IsNan(sa))
    }

    // ---------- 读取解析（evaluate_identity 收敛形态逐字） ----------

    /// 技能字段查找：`field_of` 静态化——返回 (技能, 字段下标)。
    pub(crate) fn find_field(
        &self,
        name: &str,
        namespace: Option<&str>,
    ) -> Option<(&'a crate::models::LeveledSkill, usize)> {
        let key: String = match namespace {
            Some(namespace) => self
                .skill_keys
                .get(namespace)
                .cloned()
                .unwrap_or_else(|| namespace.to_string()),
            None => self.ctx.settings.base_name.clone(),
        };
        let skill = self.ctx.all_skills().find(|skill| skill.safe_name == key)?;
        let index = skill
            .fields
            .iter()
            .position(|field| field.safe_name.contains(name) || field.name.contains(name))?;
        Some((skill, index))
    }

    /// 非伤害字段的缩放值 lowering（`fields_with_attr` 收敛形态：conditional_props 恒空、
    /// ranged_multi 恒 1.0）；召唤物技能整体不可编译（字段表含召唤物派生字段）。
    pub(crate) fn lower_scaled_field(
        &mut self,
        skill: &crate::models::LeveledSkill,
        index: usize,
    ) -> Result<V, ()> {
        if skill.summon.is_some() {
            return Err(());
        }
        let field = &skill.fields[index];
        let name = field.name.as_str();
        let contains_damage = name.contains("伤害");
        // 正常支路：influence 为空时字段原值直出（倍率合并在管线内才发生）；
        // 非空时伤害含名字段先合并 `乘数/加数` 再走影响缩放
        let normal = if field.influence.is_empty() {
            self.constant(field.value)
        } else {
            let base = if contains_damage {
                let add = self.attr("技能倍率加数");
                let mul = self.attr("技能倍率乘数");
                let one = self.constant(1.0);
                let base_value = self.constant(field.value);
                let one_plus = self.add(one, mul);
                let scaled = self.mul(base_value, one_plus);
                self.add(scaled, add)
            } else {
                self.constant(field.value)
            };
            self.lower_influence_pipeline(field, base)?
        };
        if !contains_damage {
            return Ok(normal);
        }
        // `技能倍率赋值` 非零：整段替换为 `赋值*(1+乘数)+加数`（不走影响管线）；
        // 否则走正常支路——值分支选择复制早退语义
        let add = self.attr("技能倍率加数");
        let mul = self.attr("技能倍率乘数");
        let set = self.attr("技能倍率赋值");
        let one = self.constant(1.0);
        let one_plus = self.add(one, mul);
        let scaled = self.mul(set, one_plus);
        let set_value = self.add(scaled, add);
        Ok(self.select_nz(set, set_value, normal))
    }

    /// 影响标记缩放链：次序与 `fields_with_attr` 逐字
    /// （范围 → 威力 → 耐久 → 效益 → 速度 → 多重 → 神智消耗 ceil）。
    pub(crate) fn lower_influence_pipeline(
        &mut self,
        field: &crate::models::SkillField,
        base: V,
    ) -> Result<V, ()> {
        if field.influence.is_empty() {
            return Ok(base);
        }
        let name = field.name.as_str();
        let mut has_range = false;
        let mut has_power = false;
        let mut has_durability = false;
        let mut has_efficiency = false;
        let mut has_speed = false;
        let mut has_multi = false;
        for part in field.influence.split(',') {
            match part {
                "技能范围" => has_range = true,
                "技能威力" => has_power = true,
                "技能耐久" => has_durability = true,
                "技能效益" => has_efficiency = true,
                "技能速度" => has_speed = true,
                "多重" => has_multi = true,
                _ => {}
            }
        }
        let mut value = base;
        if has_range {
            let range = self.attr_scaling("技能范围");
            value = self.mul(value, range);
        }
        if has_power {
            let power = self.attr_scaling("技能威力");
            value = self.mul(value, power);
        }
        if has_durability {
            let durability = self.attr_scaling("技能耐久");
            value = if name.contains("每秒神智消耗") {
                self.div_raw(value, durability)
            } else {
                self.mul(value, durability)
            };
        }
        if has_efficiency {
            let efficiency = self.attr_scaling("技能效益");
            let two = self.constant(2.0);
            let diff = self.sub(two, efficiency);
            let base_value = self.constant(field.value);
            if has_durability {
                // 耐久与效益共同影响：`field.value * max(0.25, 2 - 效益) / 耐久`（重取基值）
                let quarter = self.constant(0.25);
                let factor = self.max_f(diff, quarter);
                let durability = self.attr_scaling("技能耐久");
                let scaled = self.mul(base_value, factor);
                value = self.div_raw(scaled, durability);
            } else {
                value = self.mul(base_value, diff);
            }
        }
        if has_speed {
            let speed = self.attr_scaling("技能速度");
            value = self.div_raw(value, speed);
        }
        if has_multi {
            // 收敛形态 `ranged_multi` 恒 1.0（轻量会话装配常量）
            let multi_one = self.constant(1.0);
            value = self.mul(value, multi_one);
        }
        if name.contains("神智消耗") {
            value = self.ceil(value);
        }
        Ok(value)
    }

    /// 武器面板读取（`weapon_field_value` 无临时属性形态）。
    /// 面板键编译期解析；面板缺失/键缺失按 0（与解释器 `unwrap_or(0.0)` 一致）。
    pub(crate) fn lower_weapon_field(&mut self, name: &str, namespace: Option<&str>) -> V {
        // 上游把 `武器攻击` 归一成 `攻击`
        let name = if name == "武器攻击" {
            "攻击"
        } else {
            name
        };
        let owned_base;
        let key = match namespace {
            Some(value) => value,
            None => {
                owned_base = self.ctx.settings.base_name.clone();
                owned_base.as_str()
            }
        };
        let Some(panel_key) = self.panel_keys.get(key).cloned() else {
            return self.constant(0.0);
        };
        self.input(InputDesc::Panel(panel_key, crate::attrmap::intern(name)))
    }

    /// 命名空间白名单（`is_known_namespace` 编译期形态）。
    pub(crate) fn is_known_namespace(&self, namespace: &str) -> bool {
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
            || self.ctx.weapons_by_base().contains_key(namespace)
    }

    /// 字段/面板/属性解析链（`evaluate_identity` 收敛形态）：
    /// 伤害面（伤害/治疗字段、伪字段、DOT、变量、协战、临时属性）返回 Err 走解释器。
    pub(crate) fn lower_identity(
        &mut self,
        name: &str,
        namespace: Option<&str>,
        force_attr: bool,
    ) -> Result<V, ()> {
        // 协战/团队命名空间：peer 属性是主控上下文级常量（peer 构筑固定、
        // 主控探针不触碰协战装配，解释器惰性 memo 后逐位恒定），编译为原生输入。
        // `restricted` 恒 0 与伪字段/DOT 短路是编译期常量，直接折叠。
        if let Some(ns) = namespace {
            let is_self = ns == self.ctx.char.name.as_str();
            if !is_self && self.ctx.is_team_namespace(ns) {
                if name == "DOT伤害"
                    || matches!(
                        name,
                        "[攻击]" | "[防御]" | "[生命]" | "[近战]" | "[远程]" | "[同律]"
                    )
                {
                    return Ok(self.constant(0.0));
                }
                if self.ctx.restricted_namespaces {
                    return Ok(self.constant(0.0));
                }
                let key = format!("peerattr::{ns}::{name}");
                return Ok(self.input(InputDesc::Native(
                    crate::attrmap::intern(&key),
                    0.0f64.to_bits(),
                )));
            }
        }
        // 协战技能命名空间：同上——peer 字段缩放终值是上下文级常量，原生输入供值
        if let Some(ns) = namespace
            && !force_attr
            && !self.skill_keys.contains_key(ns)
            && self.ctx.peer_skill_side_of(ns).is_some()
        {
            let key = format!("peerfv::{ns}::{name}");
            return Ok(self.input(InputDesc::Native(
                crate::attrmap::intern(&key),
                0.0f64.to_bits(),
            )));
        }
        if name == "DOT伤害" {
            return Err(());
        }
        if !force_attr && namespace.is_none() {
            // 自定义变量 / 函数形参：收敛会话无形参；变量求值不可编译
            if self.ctx.custom_variables.contains_key(name) {
                return Err(());
            }
        }
        // 自身角色名：直读主控属性（无落链）
        if let Some(ns) = namespace
            && ns == self.ctx.char.name.as_str()
        {
            return Ok(self.attr(name));
        }
        // 伪字段与伤害字段：不可编译（伤害链/召唤物/防御乘区）
        if matches!(name, "[攻击]" | "[防御]" | "[生命]")
            || crate::ast_eval::weapon_damage_field_base(name).is_some()
        {
            return Err(());
        }
        // 技能字段（非伤害）：编译期解析 + 缩放管线
        let mut skill_value = self.constant(0.0);
        if !force_attr {
            if let Some((skill, index)) = self.find_field(name, namespace) {
                let field = &skill.fields[index];
                if field.name.ends_with("伤害") || field.name.ends_with("治疗") {
                    return Err(());
                }
                skill_value = self.lower_scaled_field(&skill, index)?;
            } else {
                // 静态表查不到但技能运行时派生（召唤物）：解释器经 fields_for
                // 生成表取值，编译落进面板/角色属性查找是静默错读——回退。
                let key = match namespace {
                    Some(ns) => self
                        .skill_keys
                        .get(ns)
                        .cloned()
                        .unwrap_or_else(|| ns.to_string()),
                    None => self.ctx.settings.base_name.clone(),
                };
                if self
                    .ctx
                    .all_skills()
                    .any(|skill| skill.safe_name == key && skill.summon.is_some())
                {
                    return Err(());
                }
            }
        }
        match namespace {
            Some(ns) => {
                let weapon = self.lower_weapon_field(name, Some(ns));
                let attr = self.attr(name);
                let tail = if self.is_known_namespace(ns) {
                    self.select_nz(weapon, weapon, attr)
                } else {
                    // 未知命名空间：武器非零取武器，否则恒 0（不落主控属性）
                    let zero = self.constant(0.0);
                    self.select_nz(weapon, weapon, zero)
                };
                Ok(self.select_nz(skill_value, skill_value, tail))
            }
            None => {
                let attr = self.attr(name);
                let weapon = self.lower_weapon_field(name, None);
                let tail = self.select_nz(attr, attr, weapon);
                Ok(self.select_nz(skill_value, skill_value, tail))
            }
        }
    }

    // ---------- AST lowering ----------

    pub(crate) fn lower_node(&mut self, node: &AstNode) -> Result<V, ()> {
        match node {
            AstNode::Number(value) => Ok(self.constant(*value)),
            AstNode::Binary {
                operator,
                left,
                right,
            } => {
                let lhs = self.lower_node(left)?;
                let rhs = self.lower_node(right)?;
                Ok(match operator.as_str() {
                    "+" => self.add(lhs, rhs),
                    "-" => self.sub(lhs, rhs),
                    "*" => self.mul(lhs, rhs),
                    "/" => self.div_z(lhs, rhs),
                    "%" => self.mod_z(lhs, rhs),
                    "//" => self.floor_div_z(lhs, rhs),
                    _ => return Err(()),
                })
            }
            AstNode::Unary { operator, argument } => {
                let value = self.lower_node(argument)?;
                Ok(match operator.as_str() {
                    "+" => value,
                    "-" => self.neg(value),
                    _ => return Err(()),
                })
            }
            AstNode::Property {
                name,
                namespace,
                force_attr,
            } => {
                let value = self.lower_identity(name, namespace.as_deref(), *force_attr)?;
                // 伤害字段的默认伤害系数：伤害面已回退，编译面不存在该乘法
                Ok(value)
            }
            AstNode::Function { name, args, .. } => {
                let mut values = Vec::with_capacity(args.len());
                for arg in args {
                    values.push(self.lower_node(arg)?);
                }
                Ok(match name.as_str() {
                    "min" => {
                        let mut acc = self.constant(f64::INFINITY);
                        for value in values {
                            acc = self.min_f(acc, value);
                        }
                        acc
                    }
                    "max" => {
                        let mut acc = self.constant(f64::NEG_INFINITY);
                        for value in values {
                            acc = self.max_f(acc, value);
                        }
                        acc
                    }
                    "floor" => {
                        let first = values
                            .first()
                            .copied()
                            .unwrap_or_else(|| self.constant(f64::NAN));
                        self.floor(first)
                    }
                    "ceil" => {
                        let first = values
                            .first()
                            .copied()
                            .unwrap_or_else(|| self.constant(f64::NAN));
                        self.ceil(first)
                    }
                    "or" => {
                        if values.is_empty() {
                            self.constant(f64::NAN)
                        } else {
                            let last = *values.last().expect("non-empty");
                            let mut acc = last;
                            for value in values[..values.len() - 1].iter().rev() {
                                acc = self.select_nz(*value, *value, acc);
                            }
                            acc
                        }
                    }
                    "log" => {
                        let first = values
                            .first()
                            .copied()
                            .unwrap_or_else(|| self.constant(f64::NAN));
                        self.unary(XOp::Ln, first, |x| x.ln())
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
                        self.binary(XOp::PowF, first, second, |x, y| x.powf(y))
                    }
                    // hp / 自定义函数：收敛会话 functions 恒空——hp 依赖伤害链不可编译；
                    // 未知函数在解释器里整条报错（`evaluate` Err → 调用方 unwrap_or(0)），
                    // 局部位换 0 会把「整条归零」错成「部分求值」——同样回退。
                    _ => return Err(()),
                })
            }
            AstNode::MemberAccess { object, property } => {
                let Some((name, namespace, force_attr)) = property_parts(object) else {
                    // 非字段对象的成员访问：按上游返回对象值本身
                    return self.lower_node(object);
                };
                let object_value = self.lower_identity(&name, namespace.as_deref(), force_attr)?;
                if property == "原值" {
                    return Ok(object_value);
                }
                if property == "初始值" {
                    // `!` 强制属性读不改变 `.初始值` 语义：解释器仍按字段表查初始值
                    //（`attribute_value` 的对象求值与成员规则分两层）。
                    if let Some((skill, index)) = self.find_field(&name, namespace.as_deref())
                    {
                        let field = &skill.fields[index];
                        // 伤害/治疗字段同样只读初始值（数值常量，不进伤害链）
                        return Ok(self.constant(field.initial_value));
                    }
                    // 模板表查不到但技能运行时派生字段（召唤物）：初始值由
                    // `fields_with_attr` 生成期赋值，编译期不可得——回退解释器
                    //（`object_value` 恒低于派生初始值，直出即错值）。
                    let key = match namespace.as_deref() {
                        Some(ns) => self
                            .skill_keys
                            .get(ns)
                            .cloned()
                            .unwrap_or_else(|| ns.to_string()),
                        None => self.ctx.settings.base_name.clone(),
                    };
                    if self
                        .ctx
                        .all_skills()
                        .any(|skill| skill.safe_name == key && skill.summon.is_some())
                    {
                        return Err(());
                    }
                    return Ok(object_value);
                }
                // 非伤害字段的其余成员访问按上游返回对象值本身
                Ok(object_value)
            }
            AstNode::TemporaryAttributes { .. } => Err(()),
        }
    }
}

/// 提取成员访问对象的字段三元组（`property_context` 无临时属性形态——
/// 带临时属性的对象在 `lower_node` 已整体回退）。
fn property_parts(node: &AstNode) -> Option<(String, Option<String>, bool)> {
    match node {
        AstNode::Property {
            name,
            namespace,
            force_attr,
        } => Some((name.clone(), namespace.clone(), *force_attr)),
        _ => None,
    }
}

/// `validate_ast` 编译期等价：未知命名空间/团队命名空间函数等错误形态
/// 在解释器里整条表达式求值失败归零——编译为常量 0。
pub(crate) fn validate_static(
    node: &AstNode,
    ctx: &BuildContext<'_>,
    skill_keys: &HashMap<String, String>,
    panel_keys: &HashMap<String, String>,
) -> Result<(), ()> {
    let known = |ns: &str| {
        matches!(
            ns,
            "角色"
                | "char"
                | "character"
                | "近战"
                | "远程"
                | "同律"
                | "melee"
                | "ranged"
                | "skillweapon"
        ) || panel_keys.contains_key(ns)
            || skill_keys.contains_key(ns)
            || ctx.weapons_by_base().contains_key(ns)
    };
    match node {
        AstNode::Property {
            namespace: Some(namespace),
            ..
        } => {
            if !known(namespace)
                && !ctx.is_team_namespace(namespace)
                && !ctx.is_peer_skill_namespace(namespace)
                && namespace != crate::carried::OWNER_NAMESPACE
                && namespace != ctx.char.name.as_str()
            {
                return Err(());
            }
            Ok(())
        }
        AstNode::Property { .. } => Ok(()),
        AstNode::Function {
            namespace: Some(namespace),
            args,
            ..
        } => {
            if !known(namespace) {
                // 团队/自身/peer 命名空间函数同为求值失败；未知命名空间也是失败——
                // 全部归一到「整条 0」常量，无需区分错误文案
                return Err(());
            }
            for arg in args {
                validate_static(arg, ctx, skill_keys, panel_keys)?;
            }
            Ok(())
        }
        AstNode::Function { args, .. } => {
            for arg in args {
                validate_static(arg, ctx, skill_keys, panel_keys)?;
            }
            Ok(())
        }
        AstNode::MemberAccess { object, .. } => {
            validate_static(object, ctx, skill_keys, panel_keys)
        }
        AstNode::TemporaryAttributes { target, attributes } => {
            validate_static(target, ctx, skill_keys, panel_keys)?;
            for (_, value) in attributes {
                validate_static(value, ctx, skill_keys, panel_keys)?;
            }
            Ok(())
        }
        AstNode::Binary { left, right, .. } => {
            validate_static(left, ctx, skill_keys, panel_keys)?;
            validate_static(right, ctx, skill_keys, panel_keys)
        }
        AstNode::Unary { argument, .. } => validate_static(argument, ctx, skill_keys, panel_keys),
        AstNode::Number(_) => Ok(()),
    }
}

/// 编译单条 attr 表达式：完整语义复制成功返回 `Compiled`，
/// 语言面出界返回 `Fallback`（调用方回退解释器，同一会话内共存）。
pub(crate) fn compile_expression(
    ctx: &BuildContext<'_>,
    expression: &str,
    skill_keys: &HashMap<String, String>,
    panel_keys: &HashMap<String, String>,
) -> CompileOutcome {
    if expression.is_empty() {
        return CompileOutcome::Compiled(Program {
            ops: vec![XOp::Const(0.0f64.to_bits())],
            inputs: Vec::new(),
            result: 0,
            extra_results: Vec::new(),
        });
    }
    let Ok(ast) = parse_expression(expression, crate::evaluate::macros()) else {
        // 解析失败：解释器 `evaluate` 同样以 Err 归零
        return CompileOutcome::Compiled(Program {
            ops: vec![XOp::Const(0.0f64.to_bits())],
            inputs: Vec::new(),
            result: 0,
            extra_results: Vec::new(),
        });
    };
    if validate_static(&ast, ctx, skill_keys, panel_keys).is_err() {
        return CompileOutcome::Compiled(Program {
            ops: vec![XOp::Const(0.0f64.to_bits())],
            inputs: Vec::new(),
            result: 0,
            extra_results: Vec::new(),
        });
    }
    let mut lowerer = Lowerer {
        ops: Vec::new(),
        inputs: Vec::new(),
        input_index: HashMap::new(),
        ctx,
        skill_keys,
        panel_keys,
    };
    let Ok(value) = lowerer.lower_node(&ast) else {
        #[cfg(feature = "prof")]
        {
            use std::sync::Mutex;
            static SEEN: Mutex<Option<std::collections::HashSet<String>>> = Mutex::new(None);
            let mut guard = SEEN.lock().expect("seen");
            let set = guard.get_or_insert_with(std::collections::HashSet::new);
            if set.insert(expression.to_string()) {
                eprintln!("FALLBACK: {expression}");
            }
        }
        return CompileOutcome::Fallback;
    };
    let result = lowerer.materialize(value);
    CompileOutcome::Compiled(Program {
        ops: lowerer.ops,
        inputs: lowerer.inputs,
        result,
        extra_results: Vec::new(),
    })
}

/// 面板键归一（`build_panel_keys` 静态形态）：编译期与解释器共用同一张表面键集。
pub(crate) fn static_panel_keys(
    ctx: &BuildContext<'_>,
    panel_key_set: &[String],
) -> HashMap<String, String> {
    let mut keys: HashMap<String, String> = panel_key_set
        .iter()
        .map(|key| (key.clone(), key.clone()))
        .collect();
    for (name, weapon) in ctx.weapons_by_base() {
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
