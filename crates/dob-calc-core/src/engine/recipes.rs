//! recipe 翻译：`base_attributes`（attributes.rs:254-531）的逐行编译。
//!
//! 每一行 v1 代码对应注释标明行号语义；翻译时保持完全相同的浮点运算顺序。
//! 输出键集与 v1 `attrs.insert` 全集一致（含派生键），值全部走寄存器槽位。

use super::compiler::Compiler;
use super::recipe::RecipeBuilder;
use crate::context::BuildContext;

/// 编译 `base_attributes` 段：把角色属性合成的算子追加进既有 builder，
/// 返回本段输出键集 `(key, slot)`（已按 AttrMap 字节序排序）。
///
/// 与面板段共享同一 builder：统一 recipe 单趟求值（面板只依赖列与常量，
/// 与角色段无相互依赖，拓扑序天然成立）。
pub fn compile_base_segment(
    comp: &mut Compiler<'_, '_>,
    ctx: &BuildContext<'_>,
    b: &mut RecipeBuilder,
) -> Vec<(u32, u32)> {
    // 记录输出键 → 槽位
    let mut outputs: Vec<(u32, u32)> = Vec::with_capacity(80);

    // ---- v1: total_bonus 查询段（attributes.rs:260-354） ----
    // 辅助：`tb(key)` ≡ total_bonus(key, "角色", true)
    macro_rules! tb {
        ($name:expr) => {{
            let key = comp.k($name);
            comp.acc_total(b, key, "角色", true)
        }};
    }
    let attack_bonus = tb!("攻击");
    let attack_add = tb!("固定攻击");
    let health_add = tb!("固定生命");
    let health_bonus = tb!("生命");
    let shield_bonus = tb!("护盾");
    let defense_bonus = tb!("防御");
    let sanity_bonus = tb!("神智");

    // `属性攻击` + `<元素>属性攻击` 双兼容（v1: 两个独立查询相加）
    let elem_generic = tb!("属性攻击");
    let element_key_name = format!("{}属性攻击", ctx.char.element);
    let elem_specific = {
        let key = comp.k(&element_key_name);
        comp.acc_total(b, key, "角色", true)
    };
    let elem_damage_bonus = b.add(elem_generic, elem_specific);

    // 基础值为 1 的属性：`1.0 + tb(...)`（先取列和再加 1，v1 同序）
    let one = b.konst(1.0);
    macro_rules! tb_one {
        ($name:expr) => {{
            let q = tb!($name);
            b.add(one, q)
        }};
    }
    let power = tb_one!("技能威力");
    let durability = tb_one!("技能耐久");
    let efficiency = tb_one!("技能效益");
    let range = tb_one!("技能范围");

    // 基础值为 0 的属性
    let boost = tb!("昂扬");
    let desperate = tb!("背水");
    let damage_increase = tb!("增伤");
    let fire_di = tb!("火属性增伤");
    let water_di = tb!("水属性增伤");
    let thunder_di = tb!("雷属性增伤");
    let wind_di = tb!("风属性增伤");
    let light_di = tb!("光属性增伤");
    let dark_di = tb!("暗属性增伤");
    let fire_weak = tb!("火属性弱点");
    let water_weak = tb!("水属性弱点");
    let thunder_weak = tb!("雷属性弱点");
    let wind_weak = tb!("风属性弱点");
    let light_weak = tb!("光属性弱点");
    let dark_weak = tb!("暗属性弱点");
    let all_weak = tb!("全属性弱点");
    let cut_di = tb!("切割增伤");
    let pierce_di = tb!("贯穿增伤");
    let shock_di = tb!("震荡增伤");
    let calamity_di = tb!("灾厄增伤");
    let weapon_damage = tb!("武器伤害");
    let skill_damage = tb!("技能伤害");
    let skill_additional_damage = tb!("技能追伤");
    let skill_speed = tb_one!("技能速度");
    let penetration = tb!("属性穿透");
    let season_di = tb!("赛季增伤");
    let imbalance_damage = tb!("失衡易伤");
    let discrimination = tb!("歧视");
    let beast = tb!("秽兽增伤");
    let legion = tb!("军团增伤");
    let forsaken = tb!("神弃者增伤");
    let herald = tb!("神使增伤");
    let huaxu = tb!("华胥增伤");
    let skill_add = tb!("技能倍率加数");
    let summon_inherit = tb_one!("召唤物属性继承比例");
    let summon_attack_speed = tb!("召唤物攻击速度");
    let summon_range = tb!("召唤物范围");
    let summon_damage = tb!("召唤物伤害");
    let summon_independent = tb!("召唤物独立增伤");

    // 乘法/递减/赋值类
    let ignore_defense_raw = tb!("无视防御");
    let skill_ignore_defense_raw = tb!("技能无视防御");
    let independent_net = {
        let key = comp.k("独立增伤");
        comp.acc_total_mul(b, key, "角色", true)
    };
    let skill_independent_net = {
        let key = comp.k("技能独立增伤");
        comp.acc_total_mul(b, key, "角色", true)
    };
    let damage_reduce_raw = {
        let key = comp.k("减伤");
        comp.acc_reduce(b, key)
    };
    let skill_multiplier_set_raw = tb!("技能倍率赋值");
    let skill_multiplier_net = {
        let key = comp.k("技能倍率乘数");
        comp.acc_total_mul(b, key, "角色", true)
    };

    // 转 xx 系列
    let convert_cut = tb!("转切割");
    let convert_pierce = tb!("转贯穿");
    let convert_impact = tb!("转震荡");
    let convert_calamity = tb!("转灾厄");
    let convert_fullness = tb!("转充盈");
    let convert_restraint = tb!("转属克");
    let convert_reverse = tb!("转属逆");
    let fullness_bonus = tb_one!("充盈威力");
    let skill_trigger = tb!("技能触发");
    let pet_cd_reduce_raw = tb!("魔灵CD缩减");
    let sanity_regen_bonus = tb!("神智回复");

    // ---- `属性MOD属性` 加权段（attributes.rs:357-413） ----
    let mod_attr_key = format!("{}MOD属性", ctx.char.element);
    let mod_attribute_bonus = {
        let key = comp.k(&mod_attr_key);
        comp.acc_total(b, key, "角色", true)
    };
    // v1：`if mod_attribute_bonus > 0` 门内逐键 `x += modattr * weighted(key)`。
    // weighted 直读系列 MOD props（Series 列，未折叠原键）。
    macro_rules! gate {
        ($dst:expr, $name:expr) => {{
            let key = comp.k($name);
            b.gate_mul_add(
                $dst,
                mod_attribute_bonus,
                super::cols::AddCol::Series as u16,
                key,
            );
        }};
    }
    gate!(attack_bonus, "攻击");
    gate!(health_bonus, "生命");
    gate!(shield_bonus, "护盾");
    gate!(defense_bonus, "防御");
    // 元素攻击：泛化 + 具体双键先加后乘（`modattr * (w(属性攻击) + w(<元素>属性攻击))`）
    {
        let k1 = comp.k("属性攻击");
        let k2 = comp.k(&element_key_name);
        b.gate_mul_add2(
            elem_damage_bonus,
            mod_attribute_bonus,
            super::cols::AddCol::Series as u16,
            k1,
            k2,
        );
    }
    gate!(power, "技能威力");
    gate!(durability, "技能耐久");
    gate!(efficiency, "技能效益");
    gate!(range, "技能范围");
    gate!(boost, "昂扬");
    gate!(desperate, "背水");
    gate!(damage_increase, "增伤");
    gate!(fire_di, "火属性增伤");
    gate!(water_di, "水属性增伤");
    gate!(thunder_di, "雷属性增伤");
    gate!(wind_di, "风属性增伤");
    gate!(light_di, "光属性增伤");
    gate!(dark_di, "暗属性增伤");
    gate!(cut_di, "切割增伤");
    gate!(pierce_di, "贯穿增伤");
    gate!(shock_di, "震荡增伤");
    gate!(calamity_di, "灾厄增伤");
    gate!(weapon_damage, "武器伤害");
    gate!(skill_damage, "技能伤害");
    gate!(skill_additional_damage, "技能追伤");
    gate!(skill_speed, "技能速度");
    gate!(penetration, "属性穿透");
    gate!(season_di, "赛季增伤");
    gate!(imbalance_damage, "失衡易伤");
    gate!(skill_add, "技能倍率加数");
    gate!(summon_inherit, "召唤物属性继承比例");
    gate!(summon_attack_speed, "召唤物攻击速度");
    gate!(summon_range, "召唤物范围");
    gate!(summon_damage, "召唤物伤害");
    gate!(summon_independent, "召唤物独立增伤");
    gate!(sanity_regen_bonus, "神智回复");

    // ---- 基础属性合成（attributes.rs:416-429） ----
    let resonance = b.konst(ctx.settings.resonance_gain);
    // attack = base_attack * (1 + attack_bonus + resonance)
    let base_attack = b.konst(ctx.char.base_attack);
    let base_hp = b.konst(ctx.char.base_hp);
    let base_shield = b.konst(ctx.char.base_shield);
    let base_defense = b.konst(ctx.char.base_defense);
    let base_sanity = b.konst(ctx.char.base_sanity);

    // `1 + bonus + resonance`：v1 左结合 `(1 + bonus) + resonance`
    let attack_factor = {
        let t = b.add(one, attack_bonus);
        b.add(t, resonance)
    };
    let mut attack = b.mul(base_attack, attack_factor);
    let health_factor = {
        let t = b.add(one, health_bonus);
        b.add(t, resonance)
    };
    let mut health = b.mul(base_hp, health_factor);
    let shield_factor = {
        let t = b.add(one, shield_bonus);
        b.add(t, resonance)
    };
    let shield_pre = b.mul(base_shield, shield_factor);
    let defense_factor = {
        let t = b.add(one, defense_bonus);
        b.add(t, resonance)
    };
    let defense_pre = b.mul(base_defense, defense_factor);
    let sanity_factor = b.add(one, sanity_bonus);
    let sanity_pre = b.mul(base_sanity, sanity_factor);

    // attack = attack * (1 + elem_bonus) + attack_add
    {
        let elem_factor = b.add(one, elem_damage_bonus);
        let t = b.mul(attack, elem_factor);
        attack = b.add(t, attack_add);
    }
    // health = (health + health_add).round()（v1 用 Rust f64::round：half away from zero）
    {
        let t = b.add(health, health_add);
        health = b.round(t);
    }
    let shield = b.round(shield_pre);
    let defense = b.round(defense_pre);
    let sanity = b.round(sanity_pre);
    let attack = b.round2(attack);

    // ---- 钳制与条件常量（attributes.rs:433-440） ----
    let zero = b.konst(0.0);
    let damage_reduce = b.clamp(damage_reduce_raw, 0.0, 1.0);
    let ignore_defense = b.clamp(ignore_defense_raw, 0.0, 1.0);
    let skill_ignore_defense = b.clamp(skill_ignore_defense_raw, 0.0, 1.0);
    // `if skill_multiplier_set > 0 { 本身 } else { 0 }`
    let skill_multiplier_set = b.max(skill_multiplier_set_raw, zero);

    // ---- 输出装配（attributes.rs:442-530 的 insert 全集） ----
    macro_rules! out {
        ($name:expr, $slot:expr) => {{
            let key = comp.k($name);
            outputs.push((key, $slot));
        }};
    }
    out!("攻击", attack);
    out!("生命", health);
    out!("护盾", shield);
    out!("防御", defense);
    out!("神智", sanity);
    out!("技能威力", power);
    out!("技能耐久", durability);
    out!("技能效益", efficiency);
    out!("技能范围", range);
    out!("昂扬", boost);
    out!("背水", desperate);
    out!("增伤", damage_increase);
    out!("火属性增伤", fire_di);
    out!("水属性增伤", water_di);
    out!("雷属性增伤", thunder_di);
    out!("风属性增伤", wind_di);
    out!("光属性增伤", light_di);
    out!("暗属性增伤", dark_di);
    out!("火属性弱点", fire_weak);
    out!("水属性弱点", water_weak);
    out!("雷属性弱点", thunder_weak);
    out!("风属性弱点", wind_weak);
    out!("光属性弱点", light_weak);
    out!("暗属性弱点", dark_weak);
    out!("全属性弱点", all_weak);
    out!("切割增伤", cut_di);
    out!("贯穿增伤", pierce_di);
    out!("震荡增伤", shock_di);
    out!("灾厄增伤", calamity_di);
    out!("属性攻击", elem_damage_bonus);
    out!("武器伤害", weapon_damage);
    out!("技能伤害", skill_damage);
    out!("技能追伤", skill_additional_damage);
    out!("独立增伤", independent_net);
    out!("技能独立增伤", skill_independent_net);
    out!("属性穿透", penetration);
    out!("赛季增伤", season_di);
    out!("无视防御", ignore_defense);
    out!("技能无视防御", skill_ignore_defense);
    out!("技能速度", skill_speed);
    out!("失衡易伤", imbalance_damage);
    out!("歧视", discrimination);
    out!("秽兽增伤", beast);
    out!("军团增伤", legion);
    out!("神弃者增伤", forsaken);
    out!("神使增伤", herald);
    out!("华胥增伤", huaxu);
    out!("技能倍率加数", skill_add);
    out!("技能倍率乘数", skill_multiplier_net);
    out!("召唤物属性继承比例", summon_inherit);
    out!("召唤物攻击速度", summon_attack_speed);
    out!("召唤物范围", summon_range);
    out!("召唤物伤害", summon_damage);
    out!("召唤物独立增伤", summon_independent);
    out!("减伤", damage_reduce);
    out!("技能倍率赋值", skill_multiplier_set);

    // 有效生命 = (生命 / (1 - 防御/(300+防御)) + 护盾) / (1 - 减伤)
    {
        let c300 = b.konst(300.0);
        let denom_base = b.add(c300, defense);
        let ratio = b.div(defense, denom_base);
        let one_minus = b.sub(one, ratio);
        let hp_part = b.div(health, one_minus);
        let hp_shield = b.add(hp_part, shield);
        let dr_minus = b.sub(one, damage_reduce);
        let effective_hp = b.div(hp_shield, dr_minus);
        out!("有效生命", effective_hp);
    }
    out!("转切割", convert_cut);
    out!("转贯穿", convert_pierce);
    out!("转震荡", convert_impact);
    out!("转灾厄", convert_calamity);
    out!("转充盈", convert_fullness);
    out!("转属克", convert_restraint);
    out!("转属逆", convert_reverse);
    out!("充盈威力", fullness_bonus);
    out!("技能触发", skill_trigger);

    // 魔灵CD：`(pet_base_cd * (1 - clamped)).max(0)`；pet_base_cd 静态常量
    let pet_cd_reduce = b.clamp(pet_cd_reduce_raw, 0.0, 1.0);
    {
        let base_cd = b.konst(ctx.pet_base_cd());
        let one_minus = b.sub(one, pet_cd_reduce);
        let cd = b.mul(base_cd, one_minus);
        let cd = b.max(cd, zero);
        out!("魔灵CD", cd);
    }
    out!("魔灵CD缩减", pet_cd_reduce);

    // 神智回复 = bonus + 2 + floor(神智/200)（左结合；神智取 round 后值）
    {
        let c2 = b.konst(2.0);
        let c200 = b.konst(200.0);
        let s = b.add(sanity_regen_bonus, c2);
        let ratio = b.div(sanity, c200);
        let floored = b.floor(ratio);
        let total = b.add(s, floored);
        out!("神智回复", total);
    }

    // 技能等级三键（pool 查询原样输出）
    out!("E技能等级", tb!("E技能等级"));
    out!("Q技能等级", tb!("Q技能等级"));
    out!("P技能等级", tb!("P技能等级"));

    // 排序输出（AttrMap 字节序；dense → AttrMap 边界顺序写）
    outputs.sort_by_key(|(key, _)| comp.keys.name(*key));
    outputs
}
