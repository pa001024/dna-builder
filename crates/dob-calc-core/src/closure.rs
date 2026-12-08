//! 探针键级短路闭集：消费输出键 → recipe 输入键闭集 + 动态读取层展开。
//!
//! 论证链：探针写入键 ∩ 闭集 = ∅ ⇒ 求值的全部输入逐位不变 ⇒ 目标值逐位一致
//! （求值是输入的纯函数；收敛/条件翻转/表达式改写都是输入驱动的确定行为）。
//!
//! 读取面的完备口径（**无条件**展开——读取键作为输出根并入 input_closure，
//! 其上游输入链自动入闭集；不做「写入键相关才展开」的条件触发，
//! 条件触发在「读取键输入闭集未被展开」时不完备）：
//! - recipe 层：输出根（录制器手表 + 静态伤害键）的 input_closure 单趟反传
//! - attr 表达式：expr_cache 手表（读取逐位枚举）全部并入输出根
//! - 条件 MOD：条件判定读取的 attr 并入输出根
//! - 动态 code：语法树保守扫描全部读取（裸标识符=角色属性 / `xxxWeaponAttr`=面板 /
//!   `xxxMods`=裸 mod 直读键），code 可写任意键故读取面必须全量覆盖
//! - 直读键（total_bonus/scoped_mods_bonus/DOT 追伤/技能等级）直接并入输入键集
//!
//! 键级分析不可界定的结构性改写整体回退（调用方侧）：
//! 探针携带 code / 技能tag 条件 BUFF / 技能替换表 / 命中基底 BUFF 的 `禁用` id。

use std::collections::HashSet;

use super::context::{BuildContext, DAMAGE_DIRECT_KEYS, WeaponRef};

/// 探针短路闭集：输入键名集合（含直读键）+ 保守回退标志 + 基底 BUFF 禁用 id 集。
#[derive(Debug, Clone)]
pub(crate) struct ProbeClosure {
    /// 输入键名集：探针写入键命中任一即必须完整求值。
    pub keys: HashSet<String>,
    /// 保守回退：存在无法界定的读取路径（表达式缓存缺失 / code 解析失败）。
    pub fallback: bool,
    /// 基底构筑全部 BUFF 的 `禁用` MOD id 并集：探针 id 命中即回退
    /// （增删 MOD 翻转 BUFF 生效态，键级不可界定）。
    pub disabled_by_ids: HashSet<i64>,
    /// 条件 MOD 引用的极性字母集（`{A,D,O,V}趋向` 计数条件）：
    /// 角色/中枢槽探针的极性命中即回退（计数门槛翻转条件施放，键级不可界定）。
    pub polarity_letters: HashSet<String>,
    /// `*id` 计数条件存在标志：探针 id 已在基底装配（角色/中枢槽）时回退。
    pub has_id_count_condition: bool,
}

/// 动态 code 扫描出的读取项分类。
enum CodeRead {
    /// 裸标识符：角色收敛属性。
    Attr(String),
    /// `xxxWeaponAttr.xxx`：武器面板（`weaponAttr` 别名按全部面板保守展开）。
    Panel(Option<WeaponRef>, String),
    /// `xxxMods.xxx`：裸 MOD 直读键（不进收敛，直接并入输入键集）。
    Mods(String),
}

/// 攻击细分消费键族枚举：伤害字段含攻击类型 tag（普攻/蓄力/下落/滑行）时，
/// 伤害链经 `attack_type_bonuses` 读 `{武器前缀}{类型}{增伤|独立增伤}` 族键的
/// total_bonus/scoped_mods 聚合——这些读取逃逸手表与 attrs/panels 快照，
/// 闭集必须按写键字符串同形并入（裸键/降级键/普通专属键全族）。
/// 消费实例取编译目标程序的实例表（精确）；编译失败/禁用保守回退全武器技能扫描。
pub(crate) fn attack_type_consumption_keys(ctx: &mut BuildContext<'_>) -> Vec<String> {
    let target = if ctx.settings.target_function.is_empty() {
        "伤害".to_string()
    } else {
        ctx.settings.target_function.clone()
    };
    let specs: Vec<(String, String, Option<String>)> = match ctx.compiled_target_program(&target) {
        Some(program) => program
            .instances
            .iter()
            .map(|spec| {
                (
                    spec.key.clone(),
                    spec.field_name.clone(),
                    spec.namespace.clone(),
                )
            })
            .collect(),
        None => Vec::new(),
    };
    let mut keys: Vec<String> = Vec::new();
    if specs.is_empty() {
        // 回退口径：全技能攻击类型字段（编译不可用的构筑保守覆盖；角色技能含
        // `武器` tag 的伤害字段同样消费攻击细分键——与求值器 all_skills 解析同口径）
        for skill in ctx.all_skills() {
            for field in skill.fields.iter() {
                if !field.name.ends_with("伤害") {
                    continue;
                }
                for type_prefix in attack_type_prefixes_of(&field.tags) {
                    if let Some(weapon_prefix) = bound_weapon_prefix(ctx, &skill.name, &field.tags)
                    {
                        push_attack_family(&mut keys, &weapon_prefix, type_prefix);
                    }
                }
            }
        }
        return finish_keys(keys);
    }
    for (key, field_name, namespace) in &specs {
        // 归属键解析（与 gather 的 base 重建同口径）→ 绑定武器 → 前缀
        let base = crate::ast_eval::weapon_damage_field_base(field_name)
            .map(str::to_string)
            .or_else(|| namespace.clone())
            .unwrap_or_else(|| key.clone());
        // 伪字段（[近战]/[远程]/[同律]）：武器伤害按成员分解消费全部四种攻击类型
        if let Some(class) = crate::ast_eval::weapon_damage_field_base(field_name) {
            let weapon = match class {
                "近战" => WeaponRef::Melee,
                "远程" => WeaponRef::Ranged,
                _ => WeaponRef::Skill,
            };
            let effective = ctx.inherited_target(weapon);
            let weapon_prefix = ctx.weapon_prefix_ref(effective).to_string();
            if !weapon_prefix.is_empty() {
                for type_prefix in ["普攻", "蓄力", "下落", "滑行"] {
                    push_attack_family(&mut keys, &weapon_prefix, type_prefix);
                }
            }
            continue;
        }
        // 字段定位：tag 攻击类型 + 武器绑定（compute_attack_type_bonuses 同逻辑）
        let Some((type_prefix, weapon_prefix)) =
            resolve_attack_type_consumption(ctx, &base, field_name)
        else {
            continue;
        };
        push_attack_family(&mut keys, &weapon_prefix, type_prefix);
    }
    finish_keys(keys)
}

fn finish_keys(mut keys: Vec<String>) -> Vec<String> {
    keys.sort_unstable();
    keys.dedup();
    keys
}

/// 字段 tags → 攻击类型前缀列表（与 attack_type_prefix 的 tag 表同口径）。
fn attack_type_prefixes_of(tags: &[String]) -> Vec<&'static str> {
    const MAP: &[(&str, &[&str])] = &[
        ("普攻", &["普攻", "普通攻击"]),
        ("蓄力", &["蓄力攻击"]),
        ("下落", &["下落攻击"]),
        ("滑行", &["滑行攻击"]),
    ];
    let mut out = Vec::new();
    for (prefix, names) in MAP {
        if names.iter().any(|name| tags.iter().any(|tag| tag == name)) {
            out.push(*prefix);
        }
    }
    out
}

/// `{武器前缀}{类型}{增伤|独立增伤}` 全族键并入（裸键/降级/普通专属）。
fn push_attack_family(keys: &mut Vec<String>, weapon_prefix: &str, type_prefix: &str) {
    for attribute in ["增伤", "独立增伤"] {
        keys.push(format!("{weapon_prefix}{type_prefix}{attribute}"));
        if let Some(lower) = weapon_prefix.strip_prefix("同律") {
            keys.push(format!("{lower}{type_prefix}{attribute}"));
        }
        if weapon_prefix.contains("近战") {
            keys.push(format!("{type_prefix}{attribute}"));
        }
        if weapon_prefix == "近战" || weapon_prefix == "远程" {
            keys.push(format!("普通{weapon_prefix}{type_prefix}{attribute}"));
        }
    }
}

/// 实例的攻击类型消费解析：字段 tag 攻击类型 + 武器绑定前缀（求值期同逻辑）。
/// 无攻击类型 tag 的字段不消费攻击细分键，返回 None。
fn resolve_attack_type_consumption(
    ctx: &BuildContext<'_>,
    base: &str,
    field_name: &str,
) -> Option<(&'static str, String)> {
    // 字段定位（`all_skills` 全序——角色技能在前：`攻击类型` tag 的角色字段
    // （如 1201 回魂的 [漆黑之手]伤害）同样经 attack_type_bonuses 消费细分键；
    // 仅扫武器列表会漏掉整族读取，探针短路键级不完备）
    let mut found: Option<&crate::models::SkillField> = None;
    for skill in ctx.all_skills() {
        let matched = skill.name == base
            || skill.safe_name == base
            || crate::models::to_expr_identifier(&skill.name) == base;
        if !matched {
            // E/Q/P 别名：按角色技能位次解析（evaluator skill_keys 同口径）
            let alias_index = match base {
                "E" | "e" => Some(0usize),
                "Q" | "q" => Some(1),
                "P" | "p" => Some(2),
                _ => None,
            };
            let alias_hit = alias_index
                .and_then(|index| ctx.char.skills.get(index))
                .is_some_and(|aliased| std::ptr::eq(aliased, skill));
            if !alias_hit {
                continue;
            }
        }
        if let Some(field) = skill
            .fields
            .iter()
            .find(|field| field.safe_name.contains(field_name) || field.name.contains(field_name))
        {
            found = Some(field);
            break;
        }
    }
    let field = found?;
    let type_prefix = attack_type_prefixes_of(&field.tags).into_iter().next()?;
    let weapon_prefix = bound_weapon_prefix(ctx, base, &field.tags)?;
    Some((type_prefix, weapon_prefix))
}

/// 武器绑定前缀解析（`compute_attack_type_bonuses` 逐字）：
/// 命名空间本身已绑定武器（`weapons_by_base` 命中——含武器技能名与槽位名）时优先保留；
/// 否则按字段 tag（`武器`+`近战/远程`，纯 `武器` 回同律）；最终回退选中武器再近战。
/// 继承型同律解析为被继承武器，前缀为空（面板不存在）返回 None。
fn bound_weapon_prefix(ctx: &BuildContext<'_>, base: &str, tags: &[String]) -> Option<String> {
    let bound: Option<WeaponRef> = ctx.weapons_by_base().get(base).copied().or_else(|| {
        if !tags.iter().any(|tag| tag == "武器") {
            return None;
        }
        if tags.iter().any(|tag| tag == "近战") {
            Some(WeaponRef::Melee)
        } else if tags.iter().any(|tag| tag == "远程") {
            Some(WeaponRef::Ranged)
        } else if ctx.skill_weapon.is_some() {
            Some(WeaponRef::Skill)
        } else {
            None
        }
    });
    let weapon = bound
        .or_else(|| ctx.resolve_weapon_ref(None))
        .unwrap_or(WeaponRef::Melee);
    let effective = ctx.inherited_target(weapon);
    let prefix = ctx.weapon_prefix_ref(effective);
    if prefix.is_empty() {
        return None;
    }
    Some(prefix.to_string())
}

/// 计算探针短路闭集。调用时机：扫描批次基准求值之后（probe_reuse 已捕获，
/// expr_cache 已有基准态的 attr 表达式读取集）。
pub(crate) fn compute_probe_closure(ctx: &mut BuildContext<'_>) -> ProbeClosure {
    // 输出根：(段, 键)——`None` 角色收敛属性 / `Some(面板键)` 武器面板。
    let mut char_roots: HashSet<String> = HashSet::new();
    let mut panel_roots: HashSet<(String, String)> = HashSet::new();
    let mut direct: HashSet<String> = HashSet::new();
    let mut fallback = false;

    // 录制器手表 + 静态伤害键（与 tier-2 校验同一基准）
    if let Some(reuse) = ctx.probe_reuse.as_ref() {
        for (key, _) in &reuse.attr_watches {
            char_roots.insert((*key).to_string());
        }
        for (name, key, _) in &reuse.panel_watches {
            panel_roots.insert((name.clone(), (*key).to_string()));
        }
    }
    for key in super::context::DAMAGE_ATTR_KEYS {
        char_roots.insert((*key).to_string());
    }
    // 静态面板键（面板段输出）：借面板键名占位，解析在下方统一做
    for key in super::context::DAMAGE_PANEL_KEYS {
        panel_roots.insert((String::new(), (*key).to_string()));
    }

    // ---- 动态读取层：attr 表达式手表（全量无条件）----
    // 缓存条目（可校验表达式）与 volatile 留存（不可枚举路径的读取键集）并集。
    let mut expr_watches: Vec<crate::ast_eval::Watch> = Vec::new();
    for entry in ctx.eval_store.expr_cache.values() {
        expr_watches.extend(entry.watches.iter().map(|(watch, _)| *watch));
    }
    for watches in ctx.eval_store.volatile_reads.values() {
        expr_watches.extend(watches.iter().map(|(watch, _)| *watch));
    }
    for watch in &expr_watches {
        match watch {
            crate::ast_eval::Watch::Attr(attr) => {
                char_roots.insert((*attr).to_string());
            }
            crate::ast_eval::Watch::Panel(panel, attr) => {
                panel_roots.insert(((*panel).to_string(), (*attr).to_string()));
            }
        }
    }
    // 编译表达式的静态读取面：编译程序不经录制器，读取键集在编译产物内静态枚举
    for outcome in ctx.expr_programs.1.values() {
        let Some(program) = outcome else { continue };
        for desc in program.input_descs() {
            match desc {
                crate::expr_compile::InputDesc::Attr(attr, _) => {
                    char_roots.insert((*attr).to_string());
                }
                crate::expr_compile::InputDesc::Panel(panel, attr) => {
                    panel_roots.insert((panel.clone(), (*attr).to_string()));
                }
                // 目标求值编译专用输入种类不出现在收敛表达式程序里
                crate::expr_compile::InputDesc::Merged(..)
                | crate::expr_compile::InputDesc::TotalBonus(_)
                | crate::expr_compile::InputDesc::ScopedMods(..)
                | crate::expr_compile::InputDesc::AtkType(..)
                | crate::expr_compile::InputDesc::Native(..) => {}
            }
        }
    }
    // 读取面缺失判回退：普通槽位 BUFF 声明了表达式但缓存与 volatile 留存均无条目
    // （从未求值——读取面无从枚举）。capture 态活跃的 BUFF 在基准求值内全部求值过，
    // 缺失只可能来自结构性异常，保守回退。
    for (index, buff) in ctx.buffs.iter().enumerate() {
        if !super::context::BuildContext::in_plain_slot(buff) {
            continue;
        }
        for (write_key, expression) in buff.attr_expressions.iter() {
            let cache_key = (index, write_key.clone());
            // 编译成功的表达式：读取面由编译产物静态枚举（上方并入），无需录制证据
            let compiled = ctx
                .expr_programs
                .1
                .get(expression)
                .is_some_and(|outcome| outcome.is_some());
            if !compiled
                && !ctx.eval_store.expr_cache.contains_key(&cache_key)
                && !ctx.eval_store.volatile_reads.contains_key(&cache_key)
            {
                crate::prof::incr("fb::expr_reads_missing");
                crate::prof::event(|| format!("fbmiss buff={} key={write_key}", buff.name));
                fallback = true;
            }
        }
    }
    // 字段条件 BUFF 的表达式：字段叠加层读取面无手表通道——按保守回退
    for (index, buff) in ctx.buffs.iter().enumerate() {
        if super::context::BuildContext::in_plain_slot(buff) {
            continue;
        }
        if !buff.attr_expressions.is_empty() {
            let _ = index;
            crate::prof::incr("fb::field_cond_expr");
            crate::prof::event(|| format!("fbfield buff={}", buff.name));
            fallback = true;
        }
    }

    // 条件 BUFF 合并读取：merge_conditional_props 按 props 键读 attrs 合并值，
    // props 键集装配期固定——逐键作为角色输出根并入。
    for conditional in ctx.conditional_buff_props_list() {
        for key in conditional.props.keys() {
            char_roots.insert(key.to_string());
        }
    }

    // 伤害/治疗字段的数据驱动读取并入输出根（与 tier-2 校验同一枚举口径）；
    // 含 `[xx]` 变量引用的格式不可键级界定——整体回退。
    let (format_keys, format_var_refs) = format_driven_reads(ctx);
    for key in format_keys {
        char_roots.insert(key);
    }
    if format_var_refs {
        crate::prof::incr("fb::format_var_refs");
        fallback = true;
    }

    // ---- 条件 MOD：条件判定读取键（全量无条件）----
    for instance in ctx.iter_mods() {
        for (read_key, _, _) in &instance.condition_conditions {
            char_roots.insert(read_key.clone());
        }
    }

    // ---- 动态 code：语法树保守扫描（全量无条件）----
    for code in active_codes(ctx) {
        match scan_code_reads(&code) {
            Some(reads) => {
                for read in reads {
                    match read {
                        CodeRead::Attr(key) => {
                            char_roots.insert(key.clone());
                            direct.insert(key);
                        }
                        CodeRead::Panel(weapon, key) => {
                            match weapon {
                                Some(weapon) => {
                                    let panel_key = match weapon {
                                        WeaponRef::Melee => "近战",
                                        WeaponRef::Ranged => "远程",
                                        WeaponRef::Skill => "同律",
                                        WeaponRef::Selected => "",
                                    };
                                    if panel_key.is_empty() {
                                        for slot in ["近战", "远程", "同律"] {
                                            panel_roots.insert((slot.to_string(), key.clone()));
                                        }
                                    } else {
                                        panel_roots.insert((panel_key.to_string(), key.clone()));
                                    }
                                }
                                None => {
                                    for slot in ["近战", "远程", "同律"] {
                                        panel_roots.insert((slot.to_string(), key.clone()));
                                    }
                                }
                            }
                            direct.insert(key);
                        }
                        CodeRead::Mods(key) => {
                            direct.insert(key);
                        }
                    }
                }
            }
            None => {
                crate::prof::incr("fb::code_parse");
                fallback = true;
            }
        }
    }

    // ---- 输出根 → recipe 输入闭集 ----
    // 面板键 → 槽位归属先解析（v2_eval 借用期间不能再调 ctx 方法）；
    // 空名占位（静态面板键）按全面板保守展开。
    let mut panel_resolutions: Vec<(String, Option<WeaponRef>)> = Vec::new();
    for (panel_key, attr) in &panel_roots {
        if panel_key.is_empty() {
            panel_resolutions.push((attr.clone(), None));
        } else {
            panel_resolutions.push((attr.clone(), ctx.panel_key_weapon_ref(panel_key)));
        }
    }
    let closure_inputs = {
        let (plan, _) = ctx.v2_eval();
        let mut pairs: Vec<(u32, u32)> = Vec::new();
        for name in &char_roots {
            let Some(id) = plan.keys().get(name) else {
                continue;
            };
            if let Some((_, slot)) = plan.char_outputs.iter().find(|(k, _)| *k == id) {
                pairs.push((id, *slot));
            }
        }
        for (attr, weapon) in &panel_resolutions {
            let Some(id) = plan.keys().get(attr) else {
                continue;
            };
            match weapon {
                Some(weapon) => {
                    for (target, outputs) in &plan.panels {
                        if target != weapon {
                            continue;
                        }
                        if let Some((_, slot)) = outputs.iter().find(|(k, _)| *k == id) {
                            pairs.push((id, *slot));
                        }
                    }
                }
                None => {
                    for (_, outputs) in &plan.panels {
                        if let Some((_, slot)) = outputs.iter().find(|(k, _)| *k == id) {
                            pairs.push((id, *slot));
                        }
                    }
                }
            }
        }
        pairs.sort_unstable();
        pairs.dedup();
        plan.input_closure(&pairs)
            .iter()
            .map(|&id| plan.keys().name(id).to_string())
            .collect::<Vec<_>>()
    };
    let mut keys: HashSet<String> = closure_inputs.into_iter().collect();

    // 读取键裸名并入（非 recipe 管理的读取路径：裸 mod 直读 / 未收敛键）
    keys.extend(direct);
    // 直读键（total_bonus / scoped_mods_bonus / DOT 追伤 / 技能等级）
    for key in DAMAGE_DIRECT_KEYS {
        keys.insert((*key).to_string());
    }
    // 攻击细分消费键族（攻击类型 tag 的伤害字段存在时）：
    // damage 链 attack_type_bonuses 的聚合读逃逸手表——写族内键的探针必须完整求值
    for key in attack_type_consumption_keys(ctx) {
        keys.insert(key);
    }

    // 基底 BUFF 禁用 id 并集（探针增删翻转生效态不可键级界定）
    let mut disabled_by_ids: HashSet<i64> = HashSet::new();
    for buff in ctx.buffs.iter() {
        for id in buff.disabled_by.iter() {
            disabled_by_ids.insert(*id);
        }
    }

    // 条件计数面：条件 attr 形如 `{字母}趋向`（极性计数）或 `*id`（同 id 计数）——
    // 计数随探针增删变化，翻转条件施放不经过任何写入键。
    let mut polarity_letters: HashSet<String> = HashSet::new();
    let mut has_id_count_condition = false;
    for instance in ctx.iter_mods() {
        for (attr, _, _) in &instance.condition_conditions {
            if attr == "*id" {
                has_id_count_condition = true;
            } else if attr.ends_with("趋向")
                && let Some(letter) = attr.chars().next()
            {
                polarity_letters.insert(letter.to_string());
            }
        }
    }

    ProbeClosure {
        keys,
        fallback,
        disabled_by_ids,
        polarity_letters,
        has_id_count_condition,
    }
}

/// 当前活跃的动态 code 集（动态 BUFF + 装备特效，与 run_dynamic_buff_codes 同口径）。
fn active_codes(ctx: &BuildContext<'_>) -> Vec<String> {
    let mut codes: Vec<String> = ctx
        .dynamic_buff_iter()
        .filter_map(|buff| buff.code.clone())
        .collect();
    // 字段条件 code 走差分路径，同样读写属性——一并扫描（保守）
    codes.extend(ctx.effect_code_buffs().into_iter().filter_map(|effect| {
        if effect.code.is_empty() {
            None
        } else {
            Some(effect.code)
        }
    }));
    codes
}

/// 扫描动态 code 语法树的读取键（保守：全分支并集，scope 局部变量遮蔽剔除）。
/// 返回 None 表示解析失败（调用方回退）。
fn scan_code_reads(code: &str) -> Option<Vec<CodeRead>> {
    let statements = crate::dynamic::parse_statements(code).ok()?;
    let mut reads: Vec<CodeRead> = Vec::new();
    let mut scopes: Vec<HashSet<String>> = vec![HashSet::new()];
    for statement in &statements {
        scan_statement(statement, &mut scopes, &mut reads);
    }
    Some(reads)
}

/// 成员根名分类：面板对象 / MOD 直读对象 / 基础值与敌人（装配期固定，读取无关闭集）。
fn classify_root(root: &str, property: &str) -> Option<CodeRead> {
    match root {
        "weaponAttr" => Some(CodeRead::Panel(None, property.to_string())),
        "meleeWeaponAttr" => Some(CodeRead::Panel(
            Some(WeaponRef::Melee),
            property.to_string(),
        )),
        "rangedWeaponAttr" => Some(CodeRead::Panel(
            Some(WeaponRef::Ranged),
            property.to_string(),
        )),
        "skillWeaponAttr" => Some(CodeRead::Panel(
            Some(WeaponRef::Skill),
            property.to_string(),
        )),
        "charMods" | "meleeMods" | "rangedMods" | "skillMods" => {
            Some(CodeRead::Mods(property.to_string()))
        }
        // `char` / `weapon` / `meleeWeapon` / `rangedWeapon` / `skillWeapon` / `enemy`：
        // 装配期固定基础值，探针 MOD 不改变
        _ => None,
    }
}

fn scan_statement(
    statement: &crate::dynamic::Statement,
    scopes: &mut Vec<HashSet<String>>,
    reads: &mut Vec<CodeRead>,
) {
    use crate::dynamic::Statement;
    match statement {
        Statement::Var(decls) => {
            for (name, expr) in decls {
                scan_expr(expr, scopes, reads);
                if let Some(scope) = scopes.last_mut() {
                    scope.insert(name.clone());
                }
            }
        }
        Statement::If {
            condition,
            then,
            otherwise,
        } => {
            scan_expr(condition, scopes, reads);
            for item in then {
                scan_statement(item, scopes, reads);
            }
            for item in otherwise {
                scan_statement(item, scopes, reads);
            }
        }
        Statement::Return(expr) | Statement::Expression(expr) => {
            scan_expr(expr, scopes, reads);
        }
    }
}

fn scan_expr(
    expr: &crate::dynamic::Expr,
    scopes: &mut Vec<HashSet<String>>,
    reads: &mut Vec<CodeRead>,
) {
    use crate::dynamic::Expr;
    match expr {
        Expr::Number(_) => {}
        Expr::Ident(name) => {
            let shadowed = scopes.iter().any(|scope| scope.contains(name));
            let is_root = matches!(
                name.as_str(),
                "weaponAttr"
                    | "meleeWeaponAttr"
                    | "rangedWeaponAttr"
                    | "skillWeaponAttr"
                    | "charMods"
                    | "meleeMods"
                    | "rangedMods"
                    | "skillMods"
                    | "char"
                    | "weapon"
                    | "meleeWeapon"
                    | "rangedWeapon"
                    | "skillWeapon"
                    | "enemy"
                    | "Math"
            );
            if !shadowed && !is_root {
                reads.push(CodeRead::Attr(name.clone()));
            }
        }
        Expr::Member(object, property) => {
            if let Expr::Ident(root) = object.as_ref() {
                if let Some(read) = classify_root(root, property) {
                    reads.push(read);
                }
                // 根是对象名时不再递归（对象身份读取不产生键依赖）；
                // 未知根保守：属性名按角色属性并入
                else if !matches!(
                    root.as_str(),
                    "char" | "weapon" | "meleeWeapon" | "rangedWeapon" | "skillWeapon" | "enemy"
                ) {
                    reads.push(CodeRead::Attr(property.clone()));
                }
            } else {
                scan_expr(object, scopes, reads);
                reads.push(CodeRead::Attr(property.clone()));
            }
        }
        Expr::Assign {
            target,
            operator: _,
            value,
        } => {
            scan_expr(value, scopes, reads);
            // 复合赋值（+=/-= 等）读取目标旧值
            scan_expr(target, scopes, reads);
        }
        Expr::Sequence(items) => {
            for item in items {
                scan_expr(item, scopes, reads);
            }
        }
        Expr::Binary { left, right, .. } => {
            scan_expr(left, scopes, reads);
            scan_expr(right, scopes, reads);
        }
        Expr::Unary { argument, .. } => scan_expr(argument, scopes, reads),
        Expr::Ternary {
            condition,
            then,
            otherwise,
        } => {
            scan_expr(condition, scopes, reads);
            scan_expr(then, scopes, reads);
            scan_expr(otherwise, scopes, reads);
        }
        Expr::Call { args, .. } => {
            for arg in args {
                scan_expr(arg, scopes, reads);
            }
        }
    }
}

/// 伤害/治疗字段格式串的数据驱动属性读取键：模板残留的属性标识符经完整 AST 求值
/// 读 attrs 克隆（`attr_prop` 生命/防御派生同理）——绕过手表录制与静态键集，
/// tier-2 校验与键级闭集共用此枚举。
/// 返回 `(读取键, 含变量引用)`：`[xx]` 引用解析到自定义变量/动态状态，
/// 键级不可界定——调用方据此整体回退。
pub(crate) fn format_driven_reads(ctx: &BuildContext<'_>) -> (Vec<String>, bool) {
    let mut keys: Vec<String> = Vec::new();
    let mut has_var_refs = false;
    for skill in ctx.all_skills() {
        for field in &skill.fields {
            let Some(format) = field.format.as_ref() else {
                continue;
            };
            if format.contains('[') && !format_refs_statically_bounded(ctx, format) {
                has_var_refs = true;
            }
            if !(field.name.ends_with("伤害") || field.name.ends_with("治疗")) {
                continue;
            }
            for key in ["生命", "防御", "护盾", "神智"] {
                if format.contains(key) && !keys.iter().any(|k| k == key) {
                    keys.push(key.to_string());
                }
            }
        }
    }
    (keys, has_var_refs)
}

/// 格式串 `[xx]` 引用的静态可界定判定：`[`/`]` 在词法上是标识符字符——
/// `[花刺]层数` 是一个完整标识符（括号名 + 后缀同属一词），按自定义变量解析进入求值。
/// 命名空间/技能字段等读取不可键级界定必须回退；**纯数字常量自定义变量**
/// （表达式编译期可按解释器 IEEE 语义折叠成常量——`[花刺]层数 = 12` 这类）
/// 与求值状态无关，不构成读取面，不解锁回退。
/// 嵌套变量引用递归展开判定（循环引用按动态处理——上游求值本就归零/死循环保护）。
fn format_refs_statically_bounded(ctx: &BuildContext<'_>, format: &str) -> bool {
    let is_part = |c: char| {
        c.is_ascii_alphanumeric()
            || c == '_'
            || ('\u{4e00}'..='\u{9fa5}').contains(&c)
            || c == '·'
            || c == '['
            || c == ']'
    };
    let chars: Vec<char> = format.chars().collect();
    let mut pos = 0usize;
    while pos < chars.len() {
        if chars[pos] != '[' {
            pos += 1;
            continue;
        }
        let start = pos;
        while pos < chars.len() && is_part(chars[pos]) {
            pos += 1;
        }
        let name: String = chars[start..pos].iter().collect();
        if !const_variable_value(ctx, &name, 0).is_some() {
            return false;
        }
    }
    true
}

/// 自定义变量的编译期常量值：表达式可完整常量折叠返回 Some；
/// 含属性/面板/字段读取或解析失败返回 None（动态量，格式读取不可界定）。
/// depth 是互引递归保险（病态数据防栈溢出，命中按动态处理）。
thread_local! {
    /// 变量折叠 memo（按上下文指针分代）：折叠结果是变量名的纯函数
    /// （深度只决定「能否折完」不改变可折完时的数值）——
    /// `vN=4×vPrev` 引用链无 memo 时深度 16 即十亿级叶节点，
    /// memo 化后每变量只展开一次，膨胀链退化为线性工作。
    static FOLD_MEMO: std::cell::RefCell<(usize, std::collections::HashMap<String, Option<f64>>)> =
        std::cell::RefCell::new((0, std::collections::HashMap::new()));
}

fn const_variable_value(ctx: &BuildContext<'_>, name: &str, depth: u32) -> Option<f64> {
    if depth >= 16 {
        return None;
    }
    let generation = ctx as *const BuildContext<'_> as usize;
    if let Some(value) = FOLD_MEMO.with(|memo| {
        let memo = memo.borrow();
        (memo.0 == generation)
            .then(|| memo.1.get(name).copied())
            .flatten()
    }) {
        return value;
    }
    let expression = ctx.custom_variables.get(name)?;
    let ast = crate::ast_eval::parse_cached(expression).ok()?;
    let value = const_fold_with_variables(ctx, &ast, depth);
    FOLD_MEMO.with(|memo| {
        let mut memo = memo.borrow_mut();
        if memo.0 != generation {
            memo.0 = generation;
            memo.1.clear();
        }
        memo.1.insert(name.to_string(), value);
    });
    value
}

/// 数字常量子表达式折叠（与 target_compile `const_fold_numeric` 同语义 +
/// 自定义变量递归展开）：解释器 eval 的 IEEE 语义逐字
///（除零/取模除零/整除地板归零；一元 ±；其余节点 None）。
fn const_fold_with_variables(
    ctx: &BuildContext<'_>,
    node: &crate::ast_parser::AstNode,
    depth: u32,
) -> Option<f64> {
    use crate::ast_parser::AstNode;
    match node {
        AstNode::Number(value) => Some(*value),
        AstNode::Binary {
            operator,
            left,
            right,
        } => {
            let lhs = const_fold_with_variables(ctx, left, depth)?;
            let rhs = const_fold_with_variables(ctx, right, depth)?;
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
            let value = const_fold_with_variables(ctx, argument, depth)?;
            match operator.as_str() {
                "+" => Some(value),
                "-" => Some(-value),
                _ => None,
            }
        }
        AstNode::Property {
            name,
            namespace,
            force_attr,
        } if namespace.is_none() && !force_attr => const_variable_value(ctx, name, depth + 1),
        _ => None,
    }
}
