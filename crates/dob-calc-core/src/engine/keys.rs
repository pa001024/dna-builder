//! 属性键空间：字符串键 → 编译期 `u32` id 的一次性解析。
//!
//! calc-v2 的基石：装配期把全部键（静态池键、前缀合成键、面板键、attr 表达式读写键、
//! 动态 code 引用键）intern 一次，热路径全部走 `u32` 下标，字符串只留在边界。
//!
//! intern 复用 [`crate::attrmap::intern`] 的进程级驻留：同一字符串在全进程内
//! 是同一份 `&'static str`（指针唯一），因此查 id 用**指针地址**做哈希键，
//! 不做字节比较。

use std::collections::HashMap;

use crate::attrmap::intern;

/// 属性键空间：id 分配随编译递增，稠密表按 `len` 定长。
#[derive(Debug, Clone)]
pub struct KeySpace {
    names: Vec<&'static str>,
    /// 驻留指针地址 → id（驻留保证指针唯一且永不释放）。
    ids: HashMap<usize, u32>,
}

impl Default for KeySpace {
    fn default() -> Self {
        Self::new()
    }
}

impl KeySpace {
    pub fn new() -> Self {
        Self {
            names: Vec::with_capacity(512),
            ids: HashMap::with_capacity(512),
        }
    }

    /// 注册键（幂等）；返回 id。
    #[inline]
    pub fn intern(&mut self, key: &str) -> u32 {
        let key = intern(key);
        self.intern_static(key)
    }

    /// 注册已驻留键（热路径免二次驻留）。
    #[inline]
    pub fn intern_static(&mut self, key: &'static str) -> u32 {
        let ptr = key.as_ptr() as usize;
        if let Some(id) = self.ids.get(&ptr) {
            return *id;
        }
        let id = self.names.len() as u32;
        self.names.push(key);
        self.ids.insert(ptr, id);
        id
    }

    /// 查 id（未注册返回 `None`，不插入也不驻留）。
    #[inline]
    pub fn get(&self, key: &str) -> Option<u32> {
        // 非插入查询：未驻留的输入串必未注册（注册必经 intern），
        // distinct miss 不应在驻留表累积进程级内存。
        let key = crate::attrmap::interned(key)?;
        self.ids.get(&(key.as_ptr() as usize)).copied()
    }

    /// id → 键名（调试 / 序列化边界用）。
    #[inline]
    pub fn name(&self, id: u32) -> &'static str {
        self.names[id as usize]
    }

    #[inline]
    pub fn len(&self) -> usize {
        self.names.len()
    }

    #[inline]
    pub fn is_empty(&self) -> bool {
        self.names.is_empty()
    }

    /// 全部键按 AttrMap 字节序排序后的 id 序列：dense → AttrMap 边界转换用
    ///（预排序保证转换是单次顺序写，不在插入时逐键二分）。
    pub fn sorted_ids(&self) -> Vec<u32> {
        let mut ids: Vec<u32> = (0..self.names.len() as u32).collect();
        ids.sort_by(|a, b| self.names[*a as usize].cmp(self.names[*b as usize]));
        ids
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn intern_is_idempotent_and_dense() {
        let mut space = KeySpace::new();
        let a = space.intern("攻击");
        let b = space.intern("生命");
        assert_eq!(a, 0);
        assert_eq!(b, 1);
        assert_eq!(space.intern("攻击"), a);
        assert_eq!(space.get("生命"), Some(b));
        assert_eq!(space.get("不存在"), None);
        assert_eq!(space.len(), 2);
        assert_eq!(space.name(a), "攻击");
    }

    #[test]
    fn sorted_ids_match_btreemap_order() {
        let mut space = KeySpace::new();
        for key in ["暴击", "攻击", "暴伤", "近战攻击"] {
            space.intern(key);
        }
        let sorted = space.sorted_ids();
        let names: Vec<&str> = sorted.iter().map(|id| space.name(*id)).collect();
        let mut expect = vec!["暴击", "攻击", "暴伤", "近战攻击"];
        expect.sort();
        assert_eq!(names, expect);
    }
}
