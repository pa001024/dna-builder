//! 等级档模板缓存：装配期零 JSON 解析、零等级重算。
//! 同一数据包内，`Leveled*` 实例是其 `(业务键, 等级, …)` 的纯函数（`update_properties`
//! 只读 record + 等级/精炼/覆盖率/熔炼标）。首次构造后按档缓存，后续 `clone()` 取用。
//! 缓存挂在 [`crate::tables::BuildTables`] 上（`Arc<Mutex<..>>`，Clone 共享同源模板），
//! 原因：多版本数据包可共存，全局缓存会被不同表互相污染。
//! 浮点安全：缓存只复用**同一输入逐位相同的计算结果**，不改变任何算术顺序；
//! 所有权标记（`owner_id/kind`）与熔炼生效标（`forge_effective`）不进缓存，命中后重打。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use crate::models::{LeveledBuff, LeveledChar, LeveledMod, LeveledMonster, LeveledWeapon};

/// MOD 模板键：`(id, 等级位, 特效等级位)`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct ModKey {
    id: i64,
    level: u64,
    buff_lv: u64,
}

/// 派生 BUFF 指针键：`Record` 共享身份 + 等级/覆盖率位。
#[derive(Debug, PartialEq, Eq, Hash)]
struct BuffPtrKey {
    ptr: usize,
    level: u64,
    coverage: u64,
}

/// BUFF 完整键（含等级/精炼比/覆盖率位）。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
struct BuffFullKey {
    name: String,
    level: u64,
    ratio: u64,
    coverage: u64,
}

/// 角色模板键：`(id, 等级位, 三技能等级位)`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct CharKey {
    id: i64,
    level: u64,
    skills: [u64; 3],
}

/// 武器模板键：`(id, 精炼位, 等级位, 特效等级位)`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct WeaponKey {
    id: i64,
    refine: u64,
    level: u64,
    effect_lv: u64,
}

/// 同律武器模板键：`(角色 id, 三技能等级位, 角色等级位)`。
/// 仅在无升华技能替换时使用（替换改写角色技能字段，不进键）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct SkillWeaponKey {
    char_id: i64,
    skills: [u64; 3],
    level: u64,
}

/// 怪物模板键：`(id, 等级位, rouge, 血量倍率位, 季节变体)`。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
struct MonsterKey {
    id: i64,
    level: u64,
    rouge: bool,
    hp_mult: u64,
    season: bool,
}

#[derive(Debug, Default)]
struct TemplatesCache {
    mods: HashMap<ModKey, LeveledMod>,
    buffs: HashMap<BuffFullKey, LeveledBuff>,
    buffs_ptr: HashMap<BuffPtrKey, LeveledBuff>,
    records: HashMap<u64, crate::record::Record>,
    weapons: HashMap<WeaponKey, LeveledWeapon>,
    chars: HashMap<CharKey, LeveledChar>,
    skill_weapons: HashMap<SkillWeaponKey, crate::models::LeveledSkillWeapon>,
    monsters: HashMap<MonsterKey, LeveledMonster>,
}

/// 等级档模板缓存（`BuildTables` 持有，见模块文档）。
#[derive(Debug, Clone, Default)]
pub struct Templates {
    inner: Arc<Mutex<TemplatesCache>>,
}

fn bits(value: f64) -> u64 {
    value.to_bits()
}

fn opt_bits(value: Option<f64>) -> u64 {
    value.map(bits).unwrap_or(u64::MAX)
}

impl Templates {
    fn cached<K, V>(
        &self,
        field: fn(&mut TemplatesCache) -> &mut HashMap<K, V>,
        key: K,
        build: impl FnOnce() -> V,
    ) -> V
    where
        K: Eq + std::hash::Hash,
        V: Clone,
    {
        if let Some(hit) = field(&mut self.inner.lock().expect("模板锁")).get(&key) {
            return hit.clone();
        }
        let value = build();
        field(&mut self.inner.lock().expect("模板锁")).insert(key, value.clone());
        value
    }

    pub fn mod_cached(
        &self,
        id: i64,
        level: Option<f64>,
        buff_lv: Option<f64>,
        build: impl FnOnce() -> LeveledMod,
    ) -> LeveledMod {
        let key = ModKey {
            id,
            level: opt_bits(level),
            buff_lv: opt_bits(buff_lv),
        };
        self.cached(|cache| &mut cache.mods, key, build)
    }

    /// `Value` 内容寻址包装：同内容全局共享同一 `Record` 分配——
    /// 派生 BUFF 跨候选复用指针身份（`buff_cached_ptr` 命中的前提）。
    /// `Record` 设计上共享不可变（变更走克隆重建），跨候选共享无写穿风险。
    /// 散列碰撞按内容等价处理：serde `Value` 的散列与相等性同源递归，
    /// 碰撞概率忽略（与 `buff_cached` 键同级假设）。
    pub fn record_intern(&self, value: &serde_json::Value) -> crate::record::Record {
        use std::hash::Hasher;
        let mut hasher = std::collections::hash_map::DefaultHasher::new();
        hash_json_value(value, &mut hasher);
        let key = hasher.finish();
        let hit = {
            let guard = self.inner.lock().expect("模板锁");
            guard.records.get(&key).cloned()
        };
        if let Some(record) = hit {
            crate::prof::incr("recintern::hit");
            return record;
        }
        crate::prof::incr("recintern::miss");
        let record = crate::record::Record::from_value(value);
        self.inner
            .lock()
            .expect("模板锁")
            .records
            .insert(key, record.clone());
        record
    }

    /// 派生 BUFF（升华合成）的指针键缓存：`Record` 共享身份 + 等级 + 覆盖率。
    /// 缓存值 `LeveledBuff` 内嵌 `raw: Record` 克隆持有同一 `Arc`——
    /// 分配永存，指针无复用风险；内容寻址 memo 命中的同载荷天然共享指针。
    pub fn buff_cached_ptr(
        &self,
        record: &crate::record::Record,
        level: f64,
        coverage: Option<f64>,
        build: impl FnOnce() -> LeveledBuff,
    ) -> LeveledBuff {
        let key = BuffPtrKey {
            ptr: record.ptr_id(),
            level: level.to_bits(),
            coverage: opt_bits(coverage),
        };
        {
            let mut guard = self.inner.lock().expect("模板锁");
            if let Some(hit) = guard.buffs_ptr.get(&key) {
                crate::prof::incr("buffptr::hit");
                return hit.clone();
            }
        }
        crate::prof::incr("buffptr::miss");
        let value = build();
        self.inner
            .lock()
            .expect("模板锁")
            .buffs_ptr
            .insert(key, value.clone());
        value
    }

    /// 同律武器模板缓存：聚合 + 构建是 `(角色 id, 技能等级, 角色等级)` 的纯函数
    /// （调用方保证无升华技能替换——替换改写角色技能字段、不进键）。
    /// 命中克隆 `skills` 向量（`LeveledSkill` 内 `raw` 为共享 Record），量级远低于重建。
    pub fn skill_weapon_cached(
        &self,
        char_id: i64,
        skill_levels: &[f64; 3],
        char_level: f64,
        build: impl FnOnce() -> crate::models::LeveledSkillWeapon,
    ) -> crate::models::LeveledSkillWeapon {
        let key = SkillWeaponKey {
            char_id,
            skills: [
                bits(skill_levels[0]),
                bits(skill_levels[1]),
                bits(skill_levels[2]),
            ],
            level: bits(char_level),
        };
        {
            let hit = {
                let guard = self.inner.lock().expect("模板锁");
                guard.skill_weapons.contains_key(&key)
            };
            crate::prof::incr(if hit {
                "skwcache::hit"
            } else {
                "skwcache::miss"
            });
        }
        self.cached(|cache| &mut cache.skill_weapons, key, build)
    }

    /// `ratio` 为武器特效精炼比位；表 BUFF／宠物／时间轴 BUFF 传 `None`（此时位为 [`u64::MAX`]）。
    pub fn buff_cached(
        &self,
        name: &str,
        level: Option<f64>,
        ratio: Option<f64>,
        coverage: Option<f64>,
        build: impl FnOnce() -> LeveledBuff,
    ) -> LeveledBuff {
        let key = BuffFullKey {
            name: name.to_string(),
            level: opt_bits(level),
            ratio: opt_bits(ratio),
            coverage: opt_bits(coverage),
        };
        self.cached(|cache| &mut cache.buffs, key, build)
    }

    /// 缓存存的是构造默认值（`forge_effective=true`）；命中与否调用方都必须重打
    /// `set_forge_effective`，故熔炼标不进键。
    pub fn weapon_cached(
        &self,
        id: i64,
        refine: Option<f64>,
        level: Option<f64>,
        effect_lv: Option<f64>,
        build: impl FnOnce() -> LeveledWeapon,
    ) -> LeveledWeapon {
        let key = WeaponKey {
            id,
            refine: opt_bits(refine),
            level: opt_bits(level),
            effect_lv: opt_bits(effect_lv),
        };
        self.cached(|cache| &mut cache.weapons, key, build)
    }

    pub fn char_cached(
        &self,
        id: i64,
        level: Option<f64>,
        skill_levels: &[f64; 3],
        build: impl FnOnce() -> LeveledChar,
    ) -> LeveledChar {
        let key = CharKey {
            id,
            level: opt_bits(level),
            skills: [
                bits(skill_levels[0]),
                bits(skill_levels[1]),
                bits(skill_levels[2]),
            ],
        };
        self.cached(|cache| &mut cache.chars, key, build)
    }

    pub fn monster_cached(
        &self,
        id: i64,
        level: f64,
        rouge: bool,
        hp_mult: f64,
        season: bool,
        build: impl FnOnce() -> LeveledMonster,
    ) -> LeveledMonster {
        let key = MonsterKey {
            id,
            level: bits(level),
            rouge,
            hp_mult: bits(hp_mult),
            season,
        };
        self.cached(|cache| &mut cache.monsters, key, build)
    }
}

/// serde `Value` 递归散列：对象键序归一（BTree 序）——内容语义散列与键序无关。
fn hash_json_value(value: &serde_json::Value, hasher: &mut impl std::hash::Hasher) {
    use serde_json::Value;
    use std::hash::Hash;
    match value {
        Value::Null => 0u8.hash(hasher),
        Value::Bool(bit) => (1u8, bit).hash(hasher),
        Value::Number(number) => {
            2u8.hash(hasher);
            number.to_string().hash(hasher);
        }
        Value::String(text) => (3u8, text).hash(hasher),
        Value::Array(items) => {
            4u8.hash(hasher);
            items.len().hash(hasher);
            for item in items {
                hash_json_value(item, hasher);
            }
        }
        Value::Object(map) => {
            5u8.hash(hasher);
            map.len().hash(hasher);
            for (key, item) in map {
                key.hash(hasher);
                hash_json_value(item, hasher);
            }
        }
    }
}
