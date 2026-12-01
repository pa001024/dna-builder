//! 收益移除口径的 BUFF 排除条目。
//!
//! 与上游 `calcEquippedBuffIncome` 同语义：
//! - 只带名称 = 按名整体移除（魔灵 / 潜质 / 手动 BUFF 旧口径）；
//! - 名称 + 结构化来源 = 精确移除该来源实例（派生 BUFF 同名多来源互不牵连）。
//!
//! 来源身份只比较实例字段（kind / id / effectIndex / slotId / socketIndex /
//! affixSourceClass / ownerSide），忽略 `stackKey` 与溯源展示字段——与 TS
//! `isSameBuffSource` 逐字段同口径。

use serde_json::Value;

use crate::record::Record;

/// 结构化来源身份（已归一化：整数 id、空值剔除）。
#[derive(Debug, Clone, Default, PartialEq)]
pub struct SourceIdentity {
    pub kind: Option<String>,
    pub id: Option<i64>,
    pub effect_index: Option<i64>,
    pub slot_id: Option<i64>,
    pub socket_index: Option<i64>,
    pub affix_source_class: Option<String>,
    pub owner_side: Option<String>,
}

impl SourceIdentity {
    /// 从 JSON `source` 对象解析；非对象 / 全空时返回 None。
    pub fn parse(value: Option<&Value>) -> Option<Self> {
        let map = value?.as_object()?;
        let text = |key: &str| -> Option<String> {
            match map.get(key) {
                Some(Value::String(text)) if !text.is_empty() => Some(text.clone()),
                _ => None,
            }
        };
        let integer = |key: &str| -> Option<i64> {
            match map.get(key) {
                Some(Value::Number(number)) => {
                    if let Some(value) = number.as_i64() {
                        return Some(value);
                    }
                    if let Some(value) = number.as_u64() {
                        return i64::try_from(value).ok();
                    }
                    let float = number.as_f64()?;
                    if float.is_finite() && float.fract() == 0.0 {
                        Some(float as i64)
                    } else {
                        None
                    }
                }
                _ => None,
            }
        };
        let identity = Self {
            kind: text("kind"),
            id: integer("id"),
            effect_index: integer("effectIndex"),
            slot_id: integer("slotId"),
            socket_index: integer("socketIndex"),
            affix_source_class: text("affixSourceClass"),
            owner_side: text("ownerSide"),
        };
        if identity.kind.is_none()
            && identity.id.is_none()
            && identity.effect_index.is_none()
            && identity.slot_id.is_none()
            && identity.socket_index.is_none()
            && identity.affix_source_class.is_none()
            && identity.owner_side.is_none()
        {
            return None;
        }
        Some(identity)
    }

    /// 从 BUFF 原始记录读取实例来源（数据自带的 `source` 对象）。
    pub fn of_record(raw: &Record) -> Option<Self> {
        Self::parse(raw.value("source"))
    }
}

/// 一条 BUFF 排除：名称必带，来源可选。
#[derive(Debug, Clone)]
pub struct BuffExclusion {
    pub name: String,
    pub source: Option<SourceIdentity>,
}

impl BuffExclusion {
    /// 构造按名整体移除的排除条目。
    pub fn by_name(name: impl Into<String>) -> Self {
        Self {
            name: name.into(),
            source: None,
        }
    }

    /// 该排除是否命中某个 BUFF 实例：名称相等，且来源过滤（若有）逐字段同值。
    pub fn matches(&self, name: &str, raw: &Record) -> bool {
        if self.name != name {
            return false;
        }
        let Some(filter) = &self.source else {
            return true;
        };
        SourceIdentity::of_record(raw).as_ref() == Some(filter)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn record(value: serde_json::Value) -> Record {
        Record::from_value(&value)
    }

    #[test]
    fn source_identity_matches_exact_fields() {
        let raw = record(json!({
            "名称": "升华天赋·攻击",
            "source": { "kind": "talent", "id": 100001, "effectIndex": 0 }
        }));
        let same = SourceIdentity::parse(Some(&json!({ "kind": "talent", "id": 100001, "effectIndex": 0 })));
        let other_node = SourceIdentity::parse(Some(&json!({ "kind": "talent", "id": 100002, "effectIndex": 0 })));
        let other_index = SourceIdentity::parse(Some(&json!({ "kind": "talent", "id": 100001, "effectIndex": 1 })));
        assert_eq!(SourceIdentity::of_record(&raw), same);
        assert_ne!(SourceIdentity::of_record(&raw), other_node);
        assert_ne!(SourceIdentity::of_record(&raw), other_index);
    }

    #[test]
    fn exclusion_requires_source_when_present() {
        let raw = record(json!({
            "名称": "无解谜题5熔",
            "source": { "kind": "weapon", "id": 10199, "ownerSide": "main", "stackKey": "carry:main:weapon:10199:无解谜题5熔" }
        }));
        // stackKey 不参与身份比较：filter 不带它仍同判
        let exclusion = BuffExclusion {
            name: "无解谜题5熔".to_string(),
            source: SourceIdentity::parse(Some(&json!({ "kind": "weapon", "id": 10199, "ownerSide": "main" }))),
        };
        assert!(exclusion.matches("无解谜题5熔", &raw));
        assert!(!exclusion.matches("其他BUFF", &raw));
        let name_only = BuffExclusion::by_name("无解谜题5熔");
        assert!(name_only.matches("无解谜题5熔", &raw));
    }
}
