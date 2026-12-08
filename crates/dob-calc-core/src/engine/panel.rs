//! 武器面板 recipe 翻译：`weapon_panel`（attributes.rs:1293-1522）
//! 与角色属性 finalize 段（calculate_weapon_attributes_uncached 的充盈/召唤物转化，1042-1058）。
//!
//! 面板只读列与编译期常量（基础值/精通/继承/前缀全部装配期静态），与角色段无相互依赖——
//! 同一 recipe 内拓扑序天然成立。`充盈威力`/召唤物转化跨面板引用已算槽位（设计 §3.4）。

use super::cols::AddCol;
use super::compiler::Compiler;
use super::recipe::RecipeBuilder;
use crate::additional_damage::{COUNT_KEY, ELEMENT_KEYS, LEGACY_KEY, SELF_KEY, char_chase_key};
use crate::context::{BuildContext, WeaponRef};
use crate::limits;

/// 面板段编译产物：输出键集 + finalize 段引用的中间槽位。
pub struct PanelSlots {
    /// 输出 `(key, slot)`（AttrMap 字节序）。
    pub outputs: Vec<(u32, u32)>,
    /// `触发` 面板值（round2 后；充盈汇总用）。
    pub trigger_rate: u32,
    /// `充盈转化` 面板值（`1 + tb`；充盈汇总用）。
    pub fullness_conversion: u32,
    /// 攻速未取整值（召唤物攻速转化用）。
    pub attack_speed_pre: u32,
    /// `召唤物攻击速度转化` 面板值。
    pub summon_speed_conv: u32,
    /// `召唤物范围转化` 面板值。
    pub summon_range_conv: u32,
}

/// 编译单槽面板段。`target` 必须是**继承解析后**的有效槽位（调用方负责
/// `inherited_target`；继承型同律不单独编译）。
pub fn compile_panel_segment(
    comp: &mut Compiler<'_, '_>,
    ctx: &BuildContext<'_>,
    b: &mut RecipeBuilder,
    target: WeaponRef,
) -> PanelSlots {
    let prefix_owned = ctx.weapon_prefix_ref(target).to_string();
    let prefix = prefix_owned.as_str();
    let ordinary_prefix: Option<&'static str> = match target {
        WeaponRef::Melee => Some("普通近战"),
        WeaponRef::Ranged => Some("普通远程"),
        _ => None,
    };
    let is_skill = prefix.starts_with("同律");
    let lower_prefix: String = if is_skill {
        prefix.chars().skip(2).collect()
    } else {
        String::new()
    };

    // 查询辅助：`tq(key)` ≡ total_bonus(key, prefix, true)；`tq_lower` ≡ 同律降级段 include_mods=false
    macro_rules! tq {
        ($name:expr) => {{
            let key = comp.k($name);
            comp.acc_total(b, key, prefix, true)
        }};
    }
    macro_rules! tqm {
        ($name:expr) => {{
            let key = comp.k($name);
            comp.acc_total_mul(b, key, prefix, true)
        }};
    }
    macro_rules! ordinary {
        ($base:expr) => {{
            match ordinary_prefix {
                Some(ordinary) => {
                    let key = comp.k(&format!("{ordinary}{}", $base));
                    comp.acc_total(b, key, prefix, true)
                }
                None => b.konst(0.0),
            }
        }};
    }
    macro_rules! ordinary_mul {
        ($base:expr) => {{
            match ordinary_prefix {
                Some(ordinary) => {
                    let key = comp.k(&format!("{ordinary}{}", $base));
                    comp.acc_total_mul(b, key, prefix, true)
                }
                None => b.konst(0.0),
            }
        }};
    }
    /// `<prefix><base>` 前缀键查询（v1 `prefixed(prefix, base)` 逐字）。
    macro_rules! tqp {
        ($base:expr) => {{
            let key = comp.k(&format!("{prefix}{}", $base));
            comp.acc_total(b, key, prefix, true)
        }};
    }
    macro_rules! tqmp {
        ($base:expr) => {{
            let key = comp.k(&format!("{prefix}{}", $base));
            comp.acc_total_mul(b, key, prefix, true)
        }};
    }
    /// 三件套加算：`tb(前缀键) + tb(裸键) + ordinary`（v1 逐字顺序）。
    macro_rules! triple {
        ($base:expr) => {{
            let a = tqp!($base);
            let c = tq!($base);
            let s = b.add(a, c);
            let o = ordinary!($base);
            b.add(s, o)
        }};
    }

    let attack_bonus = triple!("攻击");
    // 桶1：`基础攻击` 前缀键 + ordinary，随后 += `物理` + `<伤害类型>攻击`（v1 逐字顺序）
    let base_attack_bonus = {
        let a = tqp!("基础攻击");
        let o = ordinary!("基础攻击");
        b.add(a, o)
    };
    let damage_type: String = match target {
        WeaponRef::Ranged => ctx.ranged_weapon.damage_type.clone(),
        WeaponRef::Skill => ctx
            .skill_weapon
            .as_ref()
            .map(|w| w.damage_type.clone())
            .unwrap_or_default(),
        _ => ctx.melee_weapon.damage_type.clone(),
    };
    {
        let physical = tq!("物理");
        let typed = if damage_type.is_empty() {
            b.konst(0.0)
        } else {
            let key = comp.k(&format!("{damage_type}攻击"));
            comp.acc_total(b, key, prefix, true)
        };
        let s = b.add(physical, typed);
        b.add_into(base_attack_bonus, s);
    }
    let crit_bonus = triple!("暴击");
    let crit_damage_bonus = triple!("暴伤");
    let trigger_bonus = triple!("触发");
    let mut speed_bonus = triple!("攻速");
    let multi_bonus = triple!("多重");
    let damage_increase = triple!("增伤");
    let reload_bonus = triple!("装填");
    let magazine_bonus = triple!("弹匣");
    let ammo_bonus = triple!("弹药");
    // 追伤六分量：面板分别汇总（`("角色", true)` 作用域）
    let chase_damages: Vec<u32> = ELEMENT_KEYS
        .iter()
        .map(|key| {
            let key = comp.k(key);
            comp.acc_total(b, key, "角色", true)
        })
        .collect();
    let char_chase_index = char_chase_key(&ctx.char.element)
        .and_then(|char_key| ELEMENT_KEYS.iter().position(|key| *key == char_key));
    let weapon_multiplier = triple!("武器倍率");
    // 独立增伤三因子连乘：前缀 × ordinary × 裸键（各减 1 后 (1+x) 连乘再 -1）
    let one = b.konst(1.0);
    let mut independent = {
        let a = tqmp!("独立增伤");
        let fa = b.add(one, a);
        let o = ordinary_mul!("独立增伤");
        let fo = b.add(one, o);
        let c = tqm!("独立增伤");
        let fc = b.add(one, c);
        let t = b.mul(fa, fo);
        let t = b.mul(t, fc);
        b.sub(t, one)
    };

    // `属性MOD属性` 对追伤分量的加权（Series 列原键直读）
    let mod_attr_key = format!("{}MOD属性", ctx.char.element);
    let mod_attribute_bonus = {
        let key = comp.k(&mod_attr_key);
        comp.acc_total(b, key, "角色", true)
    };
    for (index, key) in ELEMENT_KEYS.iter().enumerate() {
        let k1 = comp.k(key);
        if Some(index) == char_chase_index {
            // 角色元素分量：`自属性追伤` 原键并入（v1 逐字 `(series_sum(key) + self_weighted)`）
            let k2 = comp.k(SELF_KEY);
            b.gate_mul_add2(
                chase_damages[index],
                mod_attribute_bonus,
                AddCol::Series as u16,
                k1,
                k2,
            );
        } else {
            b.gate_mul_add(
                chase_damages[index],
                mod_attribute_bonus,
                AddCol::Series as u16,
                k1,
            );
        }
    }
    // 只读聚合：Σ 分量（左结合，从 0.0 起步——v1 `iter().sum()` 同序）
    // 累加器必须独占初始槽位：add_into 同槽读写，与只读常量共享会被污染。
    let zero = b.konst(0.0);
    let additional_damage = b.konst(0.0);
    for &slot in &chase_damages {
        b.add_into(additional_damage, slot);
    }

    // 同律降级段（`include_mods = false`；v1 逐键 `x += tb(降级前缀键)`）
    if is_skill && !lower_prefix.is_empty() {
        let lower = lower_prefix.clone();
        macro_rules! lower_add {
            ($dst:expr, $base:expr) => {{
                let key = comp.k(&format!("{lower}{}", $base));
                let q = comp.acc_total(b, key, &lower, false);
                b.add_into($dst, q);
            }};
        }
        lower_add!(attack_bonus, "攻击");
        lower_add!(base_attack_bonus, "基础攻击");
        lower_add!(crit_bonus, "暴击");
        lower_add!(crit_damage_bonus, "暴伤");
        lower_add!(trigger_bonus, "触发");
        lower_add!(speed_bonus, "攻速");
        lower_add!(damage_increase, "增伤");
        lower_add!(multi_bonus, "多重");
        lower_add!(reload_bonus, "装填");
        lower_add!(magazine_bonus, "弹匣");
        lower_add!(ammo_bonus, "弹药");
        lower_add!(weapon_multiplier, "武器倍率");
        // 独立增伤追加因子：`(1 + independent) * (1 + tbm_lower) - 1`
        {
            let key = comp.k(&format!("{lower}独立增伤"));
            let q = comp.acc_total_mul(b, key, &lower, false);
            let f = b.add(one, q);
            let t = b.add(one, independent);
            let t = b.mul(t, f);
            independent = b.sub(t, one);
        }
    }

    // 攻速上限（面板 1 起始，加成部分上限 = 上限值 - 1）
    {
        let cap = b.konst(limits::MAX_ATTACK_SPEED - 1.0);
        speed_bonus = b.min(speed_bonus, cap);
    }

    // 精通倍率：命中统一 1.2（编译期静态）
    let category = ctx.weapon_category_ref(target);
    let mastered = ctx.is_weapon_category_mastered(category);
    let atk_ratio = if mastered { 1.2 } else { 1.0 };

    // 基础值（编译期常量；weapon_bases_of 元组序：攻击/暴击/暴伤/触发/攻速/装填/弹匣/弹药）
    let (
        base_attack,
        base_crit,
        base_crit_damage,
        base_trigger,
        attack_speed_base,
        reload_base,
        magazine_base,
        ammo_base,
    ) = weapon_bases(ctx, target);

    // 合成（v1 逐字顺序）：桶1 × 桶2 × 精通；reload 除零保护分支
    let attack = {
        let ba = b.konst(base_attack);
        let f1 = b.add(one, base_attack_bonus);
        let f2 = b.add(one, attack_bonus);
        let ratio = b.konst(atk_ratio);
        let t = b.mul(ba, f1);
        let t = b.mul(t, f2);
        b.mul(t, ratio)
    };
    let crit_rate = {
        let base = b.konst(base_crit);
        let f = b.add(one, crit_bonus);
        b.mul(base, f)
    };
    let crit_damage = {
        let base = b.konst(base_crit_damage);
        let f = b.add(one, crit_damage_bonus);
        b.mul(base, f)
    };
    let trigger_rate_pre = {
        let base = b.konst(base_trigger);
        let f = b.add(one, trigger_bonus);
        b.mul(base, f)
    };
    let attack_speed_pre = {
        let base = b.konst(attack_speed_base);
        let f = b.add(one, speed_bonus);
        b.mul(base, f)
    };
    let reload = {
        let base = b.konst(reload_base);
        let f = b.add(one, reload_bonus);
        b.divz(base, f)
    };
    let magazine = {
        let base = b.konst(magazine_base);
        let f = b.add(one, magazine_bonus);
        b.mul(base, f)
    };
    let ammo = {
        let base = b.konst(ammo_base);
        let f = b.add(one, ammo_bonus);
        b.mul(base, f)
    };
    let multi_shot = {
        let f = b.add(one, multi_bonus);
        let cap = b.konst(limits::MAX_MULTI_SHOT);
        b.min(f, cap)
    };

    // 输出装配（v1 insert 逐字；round2/round3 链保持）
    let mut outputs: Vec<(u32, u32)> = Vec::with_capacity(32);
    macro_rules! out {
        ($name:expr, $slot:expr) => {{
            let key = comp.k($name);
            outputs.push((key, $slot));
        }};
    }
    let attack_r = b.round2(attack);
    out!("攻击", attack_r);
    out!("暴击", crit_rate);
    let crit_damage_r = b.round2(crit_damage);
    out!("暴伤", crit_damage_r);
    let trigger_rate = b.round2(trigger_rate_pre);
    out!("触发", trigger_rate);
    let attack_speed = b.round2(attack_speed_pre);
    out!("攻速", attack_speed);
    let multi_r = b.round2(multi_shot);
    out!("多重", multi_r);
    out!("增伤", damage_increase);
    let independent_r = b.round3(independent);
    out!("独立增伤", independent_r);
    for (index, key) in ELEMENT_KEYS.iter().enumerate() {
        out!(key, chase_damages[index]);
    }
    // `自属性追伤` 0 值种子（动态 code 读写承接；输出前由 fold_self 移除——
    // recipe 输出保留该键，边界 finalize_panel 与 v1 同职责）
    {
        out!(SELF_KEY, zero);
    }
    out!(LEGACY_KEY, additional_damage);
    // 追伤种类：非零六元素分量种数（左结合计数）
    {
        let count = b.konst(0.0);
        for &slot in &chase_damages {
            let flag = b.indicate(slot);
            b.add_into(count, flag);
        }
        out!(COUNT_KEY, count);
    }
    out!("装填", reload);
    out!("弹匣", magazine);
    out!("弹药", ammo);
    out!("武器倍率", weapon_multiplier);
    // 充盈转化：`1.0 + tb`（无前缀键/ordinary 段——v1 逐字）
    let fullness_conversion = {
        let q = tq!("充盈转化");
        b.add(one, q)
    };
    out!("充盈转化", fullness_conversion);
    let summon_speed_conv = tq!("召唤物攻击速度转化");
    out!("召唤物攻击速度转化", summon_speed_conv);
    let summon_range_conv = tq!("召唤物范围转化");
    out!("召唤物范围转化", summon_range_conv);
    out!("歧视", tq!("歧视"));
    out!("秽兽增伤", tq!("秽兽增伤"));
    out!("军团增伤", tq!("军团增伤"));
    out!("神弃者增伤", tq!("神弃者增伤"));
    out!("神使增伤", tq!("神使增伤"));
    out!("华胥增伤", tq!("华胥增伤"));

    outputs.sort_by_key(|(key, _)| comp.keys.name(*key));
    PanelSlots {
        outputs,
        trigger_rate,
        fullness_conversion,
        attack_speed_pre,
        summon_speed_conv,
        summon_range_conv,
    }
}

/// 编译期解析的武器槽位：v1 `inherited_target` 静态等价。
pub fn effective_target(ctx: &BuildContext<'_>, target: WeaponRef) -> WeaponRef {
    if target != WeaponRef::Skill {
        return target;
    }
    match ctx
        .skill_weapon
        .as_ref()
        .and_then(|weapon| weapon.inherit.as_deref())
    {
        Some("melee") => WeaponRef::Melee,
        Some("ranged") => WeaponRef::Ranged,
        _ => WeaponRef::Skill,
    }
}

/// 该槽位是否有面板（v1：`prefix` 非空即算面板——近战/远程恒有，同律依赖装配）。
pub fn panel_exists(ctx: &BuildContext<'_>, target: WeaponRef) -> bool {
    !ctx.weapon_prefix_ref(target).is_empty()
}

/// `weapon_bases_of`（attributes.rs:1621 逐字；编译期常量提取）。
#[allow(clippy::type_complexity)]
fn weapon_bases(
    ctx: &BuildContext<'_>,
    target: WeaponRef,
) -> (f64, f64, f64, f64, f64, f64, f64, f64) {
    match target {
        WeaponRef::Skill => match ctx.skill_weapon.as_ref() {
            Some(weapon) => (
                weapon.base_attack,
                weapon.base_crit,
                weapon.base_crit_damage,
                weapon.base_trigger,
                weapon.attack_speed,
                0.0,
                0.0,
                0.0,
            ),
            None => (0.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0),
        },
        WeaponRef::Ranged => (
            ctx.ranged_weapon.base_attack,
            ctx.ranged_weapon.base_crit,
            ctx.ranged_weapon.base_crit_damage,
            ctx.ranged_weapon.base_trigger,
            ctx.ranged_weapon.attack_speed.unwrap_or(1.0),
            ctx.ranged_weapon.reload,
            ctx.ranged_weapon.magazine,
            ctx.ranged_weapon.ammo,
        ),
        _ => (
            ctx.melee_weapon.base_attack,
            ctx.melee_weapon.base_crit,
            ctx.melee_weapon.base_crit_damage,
            ctx.melee_weapon.base_trigger,
            ctx.melee_weapon.attack_speed.unwrap_or(1.0),
            ctx.melee_weapon.reload,
            ctx.melee_weapon.magazine,
            ctx.melee_weapon.ammo,
        ),
    }
}

/// 编译角色属性 finalize 段（充盈威力 / 召唤物转化；attributes.rs:1042-1058 逐字）。
///
/// `base_outputs` 为角色段输出键集；返回**终态**输出键集（三键被替换为 finalize 后槽位，
/// 其余直通）与充盈汇总槽位（收敛反馈表达式 `充盈威力` 输入的两槽供值用）。
/// `panels` 按槽位给出已编译面板引用（用于复用触发/转化槽位）。
pub fn compile_finalize(
    comp: &mut Compiler<'_, '_>,
    ctx: &BuildContext<'_>,
    b: &mut RecipeBuilder,
    base_outputs: &[(u32, u32)],
    melee: Option<&PanelSlots>,
    ranged: Option<&PanelSlots>,
    skill: Option<&PanelSlots>,
) -> (Vec<(u32, u32)>, u32) {
    let zero = b.konst(0.0);
    let one = b.konst(1.0);

    // 充盈威力汇总：Σ 各武器 `max(trigger - 1, 0) × conversion`（fullness_weapons 装配序：
    // 近战 → 远程 → 非继承同律；空武器不进）。
    let total_fullness = b.konst(0.0);
    let mut fullness_acc = |slots: Option<&PanelSlots>| {
        if let Some(panel) = slots {
            let t = b.sub(panel.trigger_rate, one);
            let m = b.max(t, zero);
            let part = b.mul(m, panel.fullness_conversion);
            b.add_into(total_fullness, part);
        }
    };
    if !ctx.melee_weapon.is_empty() {
        fullness_acc(melee);
    }
    if !ctx.ranged_weapon.is_empty() {
        fullness_acc(ranged);
    }
    if ctx
        .skill_weapon
        .as_ref()
        .map(|weapon| weapon.inherit.is_none())
        .unwrap_or(false)
    {
        fullness_acc(skill);
    }

    // 终态输出：先复制角色段，再就地替换三键
    let mut final_outputs: Vec<(u32, u32)> = base_outputs.to_vec();
    let find = |outputs: &[(u32, u32)], name: &str| -> Option<usize> {
        let key = comp.keys.get(name)?;
        outputs.iter().position(|(k, _)| *k == key)
    };

    // 充盈威力：`current + total_fullness`（v1 无条件覆写——total_fullness 可为 0）
    if let Some(pos) = find(&final_outputs, "充盈威力") {
        let base_slot = final_outputs[pos].1;
        let total = b.add(base_slot, total_fullness);
        final_outputs[pos].1 = total;
    }

    // 召唤物转化（仅近战非空时；v1 `weapon_summon_speed(Melee)` 与近战面板同查询序列，
    // 攻速直接复用面板未取整槽位）
    if !ctx.melee_weapon.is_empty()
        && let Some(panel) = melee
    {
        if let Some(pos) = find(&final_outputs, "召唤物攻击速度") {
            let base_slot = final_outputs[pos].1;
            let m = b.max(panel.attack_speed_pre, zero);
            let part = b.mul(m, panel.summon_speed_conv);
            let total = b.add(base_slot, part);
            final_outputs[pos].1 = total;
        }
        if let Some(pos) = find(&final_outputs, "召唤物范围") {
            let base_slot = final_outputs[pos].1;
            let total = b.add(base_slot, panel.summon_range_conv);
            final_outputs[pos].1 = total;
        }
    }
    (final_outputs, total_fullness)
}
