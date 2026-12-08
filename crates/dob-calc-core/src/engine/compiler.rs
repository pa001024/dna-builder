//! 编译器：装配实例 → 键空间 / 列初值 / 累积程序 / 合成 recipe。
//!
//! 逐字翻译 v1 `attributes.rs` 的 `base_attributes` 与 `weapon_panel`：
//! 每一处 `total_bonus*` 调用按 `.docs/calc-v2/join-algebra.md` 的包含规则静态展开，
//! 每一条赋值/运算保持完全相同的浮点顺序。
//!
//! 翻译原则（保序铁律）：
//! - `x = a * b + c` 逐符号展开为 Mul/Add 序列，禁融合；
//! - `x += y` 翻译为 `add_into`（同槽读写）；
//! - 初始值形态严格对应：`1.0 + tb(...)` 先取列后加 1，`tb(...)` 直接取列；
//! - 静态值（base_*/resonance/pet_cd/weapon bases）烘焙为 Const。

use super::cols::{AddCol, MUL_OFFSET, MulCol, RED_OFFSET};
use super::keys::KeySpace;
use super::recipe::RecipeBuilder;
use crate::attrmap::intern;
use crate::context::BuildContext;

/// 作用域：编译期把 v1 的字符串作用域解析成闭集。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    /// `角色`。
    Char,
    /// `近战`（含 `普通近战` 归并）。
    Melee,
    /// `远程`（含 `普通远程`）。
    Ranged,
    /// `同律近战`。
    SyncMelee,
    /// `同律远程`。
    SyncRanged,
    /// 空作用域（`sum_mods` 用 `mods_all`）。
    Empty,
    /// 未知作用域（`mods_by_scope` 无桶，查 0）。
    Unknown,
}

/// `prefix_scope` 结果串 → 编译期作用域闭集（仅用于分桶判定；字符串级语义一律回原文）。
pub fn compile_scope(scope_str: &str) -> Scope {
    match scope_str {
        "角色" => Scope::Char,
        "近战" => Scope::Melee,
        "远程" => Scope::Ranged,
        "同律近战" => Scope::SyncMelee,
        "同律远程" => Scope::SyncRanged,
        "" => Scope::Empty,
        _ => Scope::Unknown,
    }
}

/// `prefix_scope`（context.rs:74）的编译期调用点封装：先取字符串级作用域再归闭集。
pub fn compile_prefix_scope(prefix: &str) -> Scope {
    compile_scope(crate::context::prefix_scope(prefix))
}

/// `scope_bucket_index`（context.rs:95）。
pub(super) fn scope_bucket(scope: Scope) -> Option<usize> {
    match scope {
        Scope::Char => Some(0),
        Scope::Melee => Some(1),
        Scope::Ranged => Some(2),
        Scope::SyncMelee => Some(3),
        Scope::SyncRanged => Some(4),
        _ => None,
    }
}

/// `is_buff_in_scope`（context.rs:3223 逐字）：键自身的作用域限定。
/// `attribute_scope` 为 `prefix_scope(键名)` 的原始字符串——`starts_with("同律")` 的
/// 判定对象是全串（如 `同律影刃暴击` 这类非常规键也按 v1 口径落在同律分支）。
fn buff_in_scope(attribute_scope: &str, query_scope: &str) -> bool {
    if attribute_scope == "近战" || attribute_scope == "远程" || attribute_scope.starts_with("同律")
    {
        return query_scope == attribute_scope;
    }
    true
}

/// `is_faction_bonus_attribute`（context.rs:3248）。
fn is_faction_bonus(attribute: &str) -> bool {
    matches!(
        attribute,
        "歧视" | "秽兽增伤" | "军团增伤" | "神弃者增伤" | "神使增伤" | "华胥增伤"
    )
}

/// penetrates 键集（context.rs:1538-1547）。
fn penetrates(attribute: &str) -> bool {
    matches!(
        attribute,
        "暴击" | "暴伤" | "触发" | "攻速" | "充盈转化" | "召唤物攻击速度转化" | "召唤物范围转化"
    )
}

/// 编译上下文：键空间 + 实例事实 + 静态列初值。
pub struct Compiler<'a, 'b> {
    pub keys: KeySpace,
    ctx: &'a BuildContext<'b>,
    /// 静态加算累积（列初值）：(col, key, value)，按 v1 扫描序。
    static_adds: Vec<(u16, u32, f64)>,
}

impl<'a, 'b> Compiler<'a, 'b> {
    pub fn new(ctx: &'a BuildContext<'b>) -> Self {
        Self {
            keys: KeySpace::new(),
            ctx,
            static_adds: Vec::new(),
        }
    }

    #[inline]
    pub fn k(&mut self, name: &str) -> u32 {
        self.keys.intern(name)
    }

    /// 前缀合成键（编译期字符串拼接一次）。
    #[inline]
    pub fn prefixed(&mut self, prefix: &str, base: &str) -> u32 {
        self.keys.intern(&format!("{prefix}{base}"))
    }

    /// 静态池构建：char.bonus / 双武器 props / 武器 buff_props（v1 `build_source_table` 的静态段）。
    ///
    /// 返回是否已初始化（幂等）；列初值在 `finish` 时交给 Cols。
    pub fn compile_static_pools(&mut self) {
        let element = self.ctx.char.element.clone();
        // 角色自带（v1: char.bonus.numeric_iter 逐键 accumulate，含折叠）
        for (key, value) in self.ctx.char.bonus.numeric_iter() {
            let Some(folded) = self.folded_key_name(key) else {
                continue;
            };
            let id = self.keys.intern(folded);
            self.static_adds.push((AddCol::Char as u16, id, value));
        }
        let _ = element;
        // 武器 props（forge_effective 才收）
        if self.ctx.melee_weapon.forge_effective {
            let props: Vec<(String, f64)> = self
                .ctx
                .melee_weapon
                .props
                .iter()
                .map(|(k, v)| (k.to_string(), *v))
                .collect();
            for (key, value) in props {
                if let Some(folded) = self.folded_key_name(&key) {
                    let id = self.keys.intern(folded);
                    self.static_adds.push((AddCol::Melee as u16, id, value));
                }
            }
        }
        if self.ctx.ranged_weapon.forge_effective {
            let props: Vec<(String, f64)> = self
                .ctx
                .ranged_weapon
                .props
                .iter()
                .map(|(k, v)| (k.to_string(), *v))
                .collect();
            for (key, value) in props {
                if let Some(folded) = self.folded_key_name(&key) {
                    let id = self.keys.intern(folded);
                    self.static_adds.push((AddCol::Ranged as u16, id, value));
                }
            }
        }
        // 武器 buff_props（先近战后排远程；无 forge 门槛——v1 此处不过滤 forge）
        for weapon in [&self.ctx.melee_weapon, &self.ctx.ranged_weapon] {
            let props: Vec<(String, f64)> = weapon
                .buff_props
                .iter()
                .map(|(k, v)| (k.to_string(), *v))
                .collect();
            for (key, value) in props {
                if let Some(folded) = self.folded_key_name(&key) {
                    let id = self.keys.intern(folded);
                    self.static_adds
                        .push((AddCol::WeaponBuff as u16, id, value));
                }
            }
        }
    }

    /// 键名折叠后 intern（`chase_source_key` 等价；不入列返回 None）。
    fn folded_key_name(&mut self, key: &str) -> Option<&'static str> {
        let folded = crate::additional_damage::fold_key(key, &self.ctx.char.element);
        if folded == crate::additional_damage::LEGACY_KEY
            || folded == crate::additional_damage::COUNT_KEY
        {
            return None;
        }
        Some(intern(folded))
    }

    /// 静态列初值（移交给 Cols）。
    pub fn static_adds(&self) -> &[(u16, u32, f64)] {
        &self.static_adds
    }

    // ================= 查询编译（包含规则静态展开） =================

    /// `total_bonus(key, prefix, include_mods)` 的编译期展开：
    /// 按 join-algebra §2 的包含规则把池读取翻译成 Col/Add 序列，返回寄存器。
    ///
    /// 位级注意：v1 的累加顺序是 char → melee → ranged → sum_mods → buffs →
    /// mods_buff_props → weapon_buff_props；被排除的池整体跳过。
    pub fn acc_total(
        &mut self,
        b: &mut RecipeBuilder,
        key: u32,
        prefix: &str,
        include_mods: bool,
    ) -> u32 {
        let name = self.keys.name(key);
        let scope_str = crate::context::prefix_scope(prefix);
        let attr_scope_str = crate::context::prefix_scope(name);
        let scope = compile_scope(scope_str);
        // 池包含判定（全部编译期静态）
        let in_char = prefix == "角色" || name != "攻击";
        let in_melee = (scope == Scope::Char || (scope == Scope::Melee && name != "攻击"))
            && self.ctx.melee_weapon.forge_effective;
        let in_ranged = (scope == Scope::Char || (scope == Scope::Ranged && name != "攻击"))
            && self.ctx.ranged_weapon.forge_effective;
        let bis = buff_in_scope(attr_scope_str, scope_str);
        let shared =
            scope == Scope::Char || (name != "攻击" && name != "增伤" && !is_faction_bonus(name));

        // 列读取序列（v1 累加顺序）；acc 从 Const(0.0) 起步——v1 `bonus = 0.0` 后逐池 `+=`，
        // 首池即便读出 -0.0 也是 `0.0 + (-0.0) = +0.0`，直接取列值会在负零上与 v1 末位分歧。
        let zero = b.konst(0.0);
        let mut acc = zero;
        macro_rules! add_col {
            ($b:ident, $col:expr) => {
                let c = $b.col($col, key);
                acc = $b.add(acc, c);
            };
        }
        if in_char {
            add_col!(b, AddCol::Char as u16);
        }
        if in_melee {
            add_col!(b, AddCol::Melee as u16);
        }
        if in_ranged {
            add_col!(b, AddCol::Ranged as u16);
        }
        // sum_mods
        if include_mods {
            if penetrates(name) {
                // 穿透双桶（角色桶 + 作用域桶）先合并再入总计：v1 `sum_mods` 在函数内
                // 先加两桶、返回值再 `bonus +=`——IEEE 非结合下逐桶分别 += 末位可分歧。
                let char_col = b.col(AddCol::ModsScope0 as u16, key);
                if scope != Scope::Char
                    && let Some(bucket) = scope_bucket(scope)
                {
                    let scope_col = b.col((AddCol::ModsScope0 as u16) + bucket as u16, key);
                    let pair = b.add(char_col, scope_col);
                    acc = b.add(acc, pair);
                } else {
                    acc = b.add(acc, char_col);
                }
            } else if scope == Scope::Empty {
                add_col!(b, AddCol::ModsAll as u16);
            } else if let Some(bucket) = scope_bucket(scope) {
                add_col!(b, (AddCol::ModsScope0 as u16) + bucket as u16);
            }
        }
        if bis && shared {
            add_col!(b, AddCol::Buffs as u16);
            add_col!(b, AddCol::ModsBuff as u16);
        }
        if shared {
            add_col!(b, AddCol::WeaponBuff as u16);
        }
        acc
    }

    /// `total_bonus_mul(key, prefix, include_mods)`（join-algebra §3）。
    ///
    /// v1 顺序：`bonus = 1.0` → `if char.bonus: *= (1+v)` → `if include_mods: *= scoped_mul` →
    /// `if bis && shared: *= buffs_mul` → 返回 `bonus - 1`。
    /// 返回的是**净增量**（减 1 后）；需要链值本身的调用方用 `acc_mul_chain`。
    pub fn acc_total_mul(
        &mut self,
        b: &mut RecipeBuilder,
        key: u32,
        prefix: &str,
        include_mods: bool,
    ) -> u32 {
        let chain = self.acc_mul_chain(b, key, prefix, include_mods);
        let one = b.konst(1.0);
        b.sub(chain, one)
    }

    /// 乘法链本身（未减 1）：`Π` 的完整合成。
    pub fn acc_mul_chain(
        &mut self,
        b: &mut RecipeBuilder,
        key: u32,
        prefix: &str,
        include_mods: bool,
    ) -> u32 {
        let name = self.keys.name(key);
        let scope_str = crate::context::prefix_scope(prefix);
        let attr_scope_str = crate::context::prefix_scope(name);
        let scope = compile_scope(scope_str);
        // v1: bonus = 1.0; char.bonus → scoped_mods → buffs
        let mut acc = b.konst(1.0);
        if let Some(v) = self.ctx.char.bonus.num(name) {
            let factor = b.konst(1.0 + v);
            acc = b.mul(acc, factor);
        }
        if include_mods {
            // scoped_mods_mul_bonus：in_scope(scope) 过滤。
            // scope 为空串 → 全量（ModsAll）；已知桶 → 分桶列；未知桶 → 无实例命中（链=1，跳过）。
            let mul_col = match scope {
                Scope::Empty => Some(MulCol::ModsAll),
                s => scope_bucket(s).map(|bucket| match bucket {
                    0 => MulCol::ModsScope0,
                    1 => MulCol::ModsScope1,
                    2 => MulCol::ModsScope2,
                    3 => MulCol::ModsScope3,
                    _ => MulCol::ModsScope4,
                }),
            };
            if let Some(col) = mul_col {
                let c = b.col((MUL_OFFSET + col as usize) as u16, key);
                acc = b.mul(acc, c);
            }
        }
        let bis = buff_in_scope(attr_scope_str, scope_str);
        let shared = scope == Scope::Char || name != "独立增伤";
        if bis && shared {
            let c = b.col((MUL_OFFSET + MulCol::Buffs as usize) as u16, key);
            acc = b.mul(acc, c);
        }
        acc
    }

    /// `total_bonus_reduce(key, None)`（join-algebra §4）：递减链终值。
    pub fn acc_reduce(&mut self, b: &mut RecipeBuilder, key: u32) -> u32 {
        b.col(RED_OFFSET as u16, key)
    }

    /// `weighted(key)`：`属性MOD属性` 加权段的系列 MOD 直读合计（Series 列）。
    pub fn weighted(&mut self, b: &mut RecipeBuilder, key: u32) -> u32 {
        b.col(AddCol::Series as u16, key)
    }
}
