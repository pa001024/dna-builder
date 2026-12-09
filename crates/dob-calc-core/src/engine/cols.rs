//! 稠密累加列：分段聚合的运行时状态。
//!
//! 对应 v1 `BonusSourceTable` 9 池 + 乘法/递减链的稠密化，位级保序规则见
//! `.docs/calc-v2/join-algebra.md` §9：
//! - 列内按 v1 装配扫描序累积（MOD：char→melee→ranged→skill→aura；BUFF 装配序）；
//! - 乘法链初值 1.0 逐源 `*= (1+v)`；递减链初值 0.0 逐源 `b = 1-(1-b)(1-v)`；
//! - 静态池（char/双武器 props/武器 buff_props）编译期预合并为列初值，
//!   动态池（MOD/BUFF props）每 pass 直读实例词条重累积。

/// 加算列（`u16` 存储）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum AddCol {
    /// 角色自带加成（`char.bonus`，追伤折叠口径；静态）。
    Char = 0,
    /// 近战武器 `props`（静态）。
    Melee = 1,
    /// 远程武器 `props`（静态）。
    Ranged = 2,
    /// 全部 MOD 的 `buff_props`（`@` 层；动态——效果等级探针可改写）。
    ModsBuff = 3,
    /// 两把武器的 `buff_props` 合并（静态）。
    WeaponBuff = 4,
    /// 生效 BUFF 的 `props`（动态——attr 表达式每 pass 可改写）。
    Buffs = 5,
    /// 全部 MOD `props`（`mods_all`；动态——条件改写）。
    ModsAll = 6,
    /// MOD 分桶：`mods_by_scope[0..=4]`（角色/近战/远程/同律近战/同律远程）。
    ModsScope0 = 7,
    ModsScope1 = 8,
    ModsScope2 = 9,
    ModsScope3 = 10,
    ModsScope4 = 11,
    /// `属性MOD属性` 加权源：狮鹫/百首/契约者系列 MOD `props` 未折叠原键合计。
    Series = 12,
}

pub const ADD_COLS: usize = 13;

/// 乘法列（列值 = 逐实例 `Π(1+v)`，初值 1）。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[repr(u8)]
pub enum MulCol {
    /// BUFF 乘法链（active + in_plain_slot + 非字段条件，装配序）。
    Buffs = 0,
    /// MOD 乘法链（全量；空作用域查询用）。
    ModsAll = 1,
    /// MOD 乘法链分桶（`kind == scope`）。
    ModsScope0 = 2,
    ModsScope1 = 3,
    ModsScope2 = 4,
    ModsScope3 = 5,
    ModsScope4 = 6,
}

pub const MUL_COLS: usize = 7;

/// 递减列（`减伤` 单列）：MOD 全扫后接 BUFF 扫，链式 `b = 1-(1-b)(1-v)`。
pub const RED_COLS: usize = 1;

/// 列空间总宽（加算 + 乘法 + 递减，顺序排布）。
pub const TOTAL_COLS: usize = ADD_COLS + MUL_COLS + RED_COLS;

/// 乘法列在统一列空间中的偏移。
pub const MUL_OFFSET: usize = ADD_COLS;
/// 递减列在统一列空间中的偏移。
pub const RED_OFFSET: usize = ADD_COLS + MUL_COLS;

/// 稠密列集：`data[col * keyspace + key]` 单块存储。
#[derive(Debug, Clone)]
pub struct Cols {
    data: Vec<f64>,
    keyspace: usize,
    /// 列初值（静态预合并；`reset` 恢复到此快照 + 乘法/递减链基数）。
    base: Vec<f64>,
}

impl Cols {
    /// 分配并按编译期静态池初始化列初值。
    /// `static_adds`：[(col, key, value)] 静态加算累积（含扫描序）。
    pub fn new(keyspace: usize, static_adds: &[(u16, u32, f64)]) -> Self {
        let mut base = vec![0.0; TOTAL_COLS * keyspace];
        for &(col, key, value) in static_adds {
            base[col as usize * keyspace + key as usize] += value;
        }
        // 乘法列初值 1.0
        for col in MUL_OFFSET..MUL_OFFSET + MUL_COLS {
            for key in 0..keyspace {
                base[col * keyspace + key] = 1.0;
            }
        }
        Self {
            data: base.clone(),
            keyspace,
            base,
        }
    }

    #[inline]
    pub fn keyspace(&self) -> usize {
        self.keyspace
    }

    /// pass 开始：恢复列初值（动态池归零、静态池回快照、乘法链归 1）。
    #[inline]
    pub fn reset(&mut self) {
        self.data.copy_from_slice(&self.base);
    }

    #[inline]
    pub fn get(&self, col: u16, key: u32) -> f64 {
        self.data[col as usize * self.keyspace + key as usize]
    }

    /// 列初值快照（静态池合并值 / 乘法链 1.0 / 递减链 0.0）：重折叠的起累值。
    #[inline]
    pub fn base_at(&self, col: u16, key: u32) -> f64 {
        self.base[col as usize * self.keyspace + key as usize]
    }

    /// 加算累积。
    #[inline]
    pub fn add(&mut self, col: u16, key: u32, v: f64) {
        self.data[col as usize * self.keyspace + key as usize] += v;
    }

    /// 乘法链：`col[key] *= 1 + v`。
    #[inline]
    pub fn mul(&mut self, col: u16, key: u32, v: f64) {
        self.data[col as usize * self.keyspace + key as usize] *= 1.0 + v;
    }

    /// 递减链：`col[key] = 1 - (1 - col[key]) * (1 - v)`。
    #[inline]
    pub fn reduce(&mut self, col: u16, key: u32, v: f64) {
        let idx = col as usize * self.keyspace + key as usize;
        self.data[idx] = 1.0 - (1.0 - self.data[idx]) * (1.0 - v);
    }

    #[inline]
    pub fn set(&mut self, col: u16, key: u32, v: f64) {
        self.data[col as usize * self.keyspace + key as usize] = v;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reset_restores_static_base() {
        let mut cols = Cols::new(4, &[(AddCol::Char as u16, 0, 100.0)]);
        assert_eq!(cols.get(AddCol::Char as u16, 0), 100.0);
        cols.add(AddCol::Char as u16, 0, 5.0);
        assert_eq!(cols.get(AddCol::Char as u16, 0), 105.0);
        cols.reset();
        assert_eq!(cols.get(AddCol::Char as u16, 0), 100.0);
        // 乘法列初值 1
        assert_eq!(
            cols.get((MUL_OFFSET + MulCol::Buffs as usize) as u16, 0),
            1.0
        );
        cols.reset();
        assert_eq!(
            cols.get((MUL_OFFSET + MulCol::Buffs as usize) as u16, 0),
            1.0
        );
    }

    #[test]
    fn chains_match_v1_order() {
        let mut cols = Cols::new(4, &[]);
        cols.reset();
        let red = RED_OFFSET as u16;
        cols.reduce(red, 0, 0.2);
        cols.reduce(red, 0, 0.3);
        assert_eq!(cols.get(red, 0), 1.0 - (1.0 - 0.2) * (1.0 - 0.3));
        let mul = (MUL_OFFSET + MulCol::ModsAll as usize) as u16;
        cols.mul(mul, 0, 0.1);
        cols.mul(mul, 0, 0.2);
        assert_eq!(cols.get(mul, 0), 1.1 * 1.2);
    }
}
