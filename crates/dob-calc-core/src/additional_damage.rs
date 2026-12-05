//! 追伤七分量：六元素 + 自属性（对齐 TS `packages/data/leveled/additionalDamage.ts`）。
//!
//! `追加伤害` 是**只读聚合**（Σ 七分量），仅供展示 / 表达式读取，不得作为属性输入——
//! 裸键已不存在于任何数据，写到该键的静态输入与动态写入一律惰性忽略（聚合只由分量求和重算）；
//! 角色属性不持有追伤（仅 `技能追伤` 独立成技能池乘区），武器伤害池按
//! `max(0, 1 + Σ 面板七分量)` 整段结算（见 [`crate::damage`]），不吃弱点 / 属性增伤 / 转属；
//! DOT 元素种数由面板分量集合推导。
//! `自属性追伤` 只是**输入侧别名**：构筑求值时按角色自身元素折叠进 `<元素>属性追伤`
//!（[`fold_key`] / [`fold_self`]），面板输出不携带该键；
//! `BonusDamage*` **不**走来源表（TS 只在升华词条解码 `transcend.ts` 处理），
//! 由 [`decode_transcend_key`] 单独解码。

use super::attrmap::AttrMap;

/// 角色元素分量键；非六元素时返回 `None`。
///
/// 面板求值热路径每表调用：字面量直接驻留，不走 `intern`（无需分配与锁）。
pub fn char_chase_key(char_element: &str) -> Option<&'static str> {
    match char_element {
        "火" => Some("火属性追伤"),
        "水" => Some("水属性追伤"),
        "雷" => Some("雷属性追伤"),
        "风" => Some("风属性追伤"),
        "光" => Some("光属性追伤"),
        "暗" => Some("暗属性追伤"),
        _ => None,
    }
}

/// 构筑求值时的追伤键折叠：`自属性追伤` 按角色自身元素并入 `<元素>属性追伤`；
/// 非追伤键原样返回（对齐 TS `foldChaseKeyForChar`）。
pub fn fold_key<'a>(key: &'a str, char_element: &str) -> &'a str {
    if key != SELF_KEY {
        return key;
    }
    match char_chase_key(char_element) {
        Some(folded) => folded,
        None => key,
    }
}

/// 把记录里的 `自属性追伤` 折叠进角色元素分量并移除该键（面板输出用；
/// 对齐 TS `foldSelfAdditionalDamage`）。非有限值（NaN / ±Infinity）直接丢弃。
pub fn fold_self(record: &mut AttrMap, char_element: &str) {
    let Some(key) = char_chase_key(char_element) else {
        return;
    };
    let self_value = record.get(SELF_KEY).copied().unwrap_or(0.0);
    if self_value.is_finite() && self_value != 0.0 {
        let current = record.get(key).copied().unwrap_or(0.0);
        let current = if current.is_finite() { current } else { 0.0 };
        record.insert(key, current + self_value);
    }
    record.remove(SELF_KEY);
}

/// 面板输出前的统一收尾：`自属性追伤` 折进角色元素分量后按分量重算只读聚合
///（对齐上游 `foldSelfAdditionalDamage` + `recomputeAdditionalDamage` 的成对调用）。
pub fn finalize_panel(record: &mut AttrMap, char_element: &str) {
    fold_self(record, char_element);
    recompute(record);
}

/// 六元素追伤分量键（顺序与属性增伤一致；聚合求和必须保持该顺序）。
pub const ELEMENT_KEYS: [&str; 6] = [
    "火属性追伤",
    "水属性追伤",
    "雷属性追伤",
    "风属性追伤",
    "光属性追伤",
    "暗属性追伤",
];

/// 自属性追伤：按角色自身元素结算，对任意元素角色的武器池生效。
pub const SELF_KEY: &str = "自属性追伤";

/// 七分量键（六元素 + 自属性）。
pub const KEYS: [&str; 7] = [
    "火属性追伤",
    "水属性追伤",
    "雷属性追伤",
    "风属性追伤",
    "光属性追伤",
    "暗属性追伤",
    "自属性追伤",
];

/// 聚合键：面板上的只读 Σ（Σ 七分量），只由分量求和重算，不得作为属性输入。
pub const LEGACY_KEY: &str = "追加伤害";

/// 追伤种数键：面板上的只读内部计数（非零六元素分量种数），随聚合一起重算，不得作为属性输入。
pub const COUNT_KEY: &str = "追伤种类";

/// 统计记录里非零的六元素追伤分量种数（有限且 `!= 0` 即计 1 种，负值同样视为存在——
/// 与 DOT 元素种数同口径；对齐 TS `countAdditionalDamageTypes`）。
/// `自属性追伤` 是输入侧别名：输出面板按角色元素折叠后不携带该键，计数只认六元素分量。
pub fn count_types(record: &AttrMap) -> f64 {
    let mut count = 0.0;
    for key in ELEMENT_KEYS {
        if let Some(value) = record.get(key)
            && value.is_finite()
            && *value != 0.0
        {
            count += 1.0;
        }
    }
    count
}

/// 升华词条（`transcend.ts#mapTranscendAttr`）的旧追伤键解码。
///
/// 仅用于升华装备 / 旧词条解码，不用于来源表 / AST / 自定义 BUFF：
/// - `BonusDamage`（无元素信息）→ `自属性追伤`；
/// - `BonusDamage_<EnglishElement>` → `<元素>属性追伤`；
/// - 未知 / 非元素 `BonusDamage_<X>` → `自属性追伤`（不再空键丢弃）；
/// - 非 `BonusDamage*` 返回 `None`。
pub fn decode_transcend_key(key: &str) -> Option<&'static str> {
    if key == "BonusDamage" {
        return Some(SELF_KEY);
    }
    let suffix = key.strip_prefix("BonusDamage_")?;
    Some(match suffix {
        "Fire" => "火属性追伤",
        "Water" => "水属性追伤",
        "Thunder" => "雷属性追伤",
        "Wind" => "风属性追伤",
        "Light" => "光属性追伤",
        "Dark" => "暗属性追伤",
        _ => SELF_KEY,
    })
}

/// 求七分量之和（顺序固定，忽略缺失与非有限值；对齐 TS `sumAdditionalDamage`）。
pub fn sum(record: &AttrMap) -> f64 {
    let mut total = 0.0;
    for key in KEYS {
        if let Some(value) = record.get(key)
            && value.is_finite()
        {
            total += value;
        }
    }
    total
}

/// 把聚合值写成七分量之和、追伤种数写成非零分量计数（只读派生语义）。
pub fn recompute(record: &mut AttrMap) {
    let total = sum(record);
    record.insert(LEGACY_KEY, total);
    let count = count_types(record);
    record.insert(COUNT_KEY, count);
}

#[cfg(test)]
mod tests {
    use super::*;

    fn map(entries: &[(&str, f64)]) -> AttrMap {
        entries.iter().copied().collect()
    }

    #[test]
    fn sum_uses_fixed_component_order() {
        let record = map(&[
            ("火属性追伤", 0.1),
            ("自属性追伤", 0.2),
            ("暗属性追伤", 0.3),
        ]);
        assert!((sum(&record) - 0.6).abs() < 1e-12);
    }

    #[test]
    fn transcend_decode_handles_bonus_damage() {
        assert_eq!(decode_transcend_key("BonusDamage"), Some(SELF_KEY));
        assert_eq!(decode_transcend_key("BonusDamage_Fire"), Some("火属性追伤"));
        assert_eq!(
            decode_transcend_key("BonusDamage_Water"),
            Some("水属性追伤")
        );
        assert_eq!(
            decode_transcend_key("BonusDamage_Thunder"),
            Some("雷属性追伤")
        );
        assert_eq!(decode_transcend_key("BonusDamage_Wind"), Some("风属性追伤"));
        assert_eq!(
            decode_transcend_key("BonusDamage_Light"),
            Some("光属性追伤")
        );
        assert_eq!(decode_transcend_key("BonusDamage_Dark"), Some("暗属性追伤"));
        // 未知 / 非元素后缀统一落自属性，不再空键丢弃
        assert_eq!(decode_transcend_key("BonusDamage_Foo"), Some(SELF_KEY));
        assert_eq!(decode_transcend_key("BonusDamage_火"), Some(SELF_KEY));
        assert_eq!(decode_transcend_key("追加伤害"), None);
        assert_eq!(decode_transcend_key("技能追伤"), None);
    }

    #[test]
    fn sum_ignores_non_finite_components() {
        let mut record = map(&[
            ("火属性追伤", f64::NAN),
            ("水属性追伤", f64::INFINITY),
            ("雷属性追伤", 1.0),
            ("风属性追伤", f64::NEG_INFINITY),
            ("光属性追伤", 0.5),
            ("追加伤害", 99.0),
        ]);
        assert_eq!(sum(&record), 1.5);
        recompute(&mut record);
        assert_eq!(record.get(LEGACY_KEY), Some(&1.5));
    }
}
