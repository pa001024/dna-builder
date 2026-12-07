//! 合成 recipe：拉模式查询的编译期展开 + 位级保序的算子序列。
//!
//! v1 的 `base_attributes`/`weapon_panel` 是逐行命令式代码：变量累积、
//! 分支、舍入、钳制。recipe 把这些逐行翻译成扁平算子序列，
//! 顺序执行在稠密寄存器文件上——**每一个浮点运算的顺序与 v1 逐字一致**，
//! 这是 golden_bits 位级对齐的根本保证。
//!
//! 设计要点：
//! - 基础值（角色/武器 base、char.bonus 直读、resonance、pet_cd）装配期静态，
//!   全部烘焙为 `Const`；
//! - 池查询在编译期按作用域规则静态展开为若干 `Col` 读 + `Add`（包含/排除
//!   全部编译期可判定：prefix/键/forge/作用域无运行时依赖）；
//! - 乘法/递减链的逐源累积已在列累积阶段完成，recipe 只读列终值；
//! - 无融合乘加：乘和加是独立算子（f64 非结合，禁止 LLVM 缩并改变结果）。

use super::cols::Cols;

/// 算子。`dst` 为写槽，`a`/`b` 为读槽；顺序求值，允许同槽读写（模拟变量累积）。
#[derive(Debug, Clone, Copy)]
pub enum Op {
    /// `dst = v`（编译期常量）。
    Const { dst: u32, v: f64 },
    /// `dst = cols[col][key]`。
    Col { dst: u32, col: u16, key: u32 },
    /// `dst = a + b`。
    Add { dst: u32, a: u32, b: u32 },
    /// `dst = a - b`。
    Sub { dst: u32, a: u32, b: u32 },
    /// `dst = a * b`。
    Mul { dst: u32, a: u32, b: u32 },
    /// `dst = a / b`。
    Div { dst: u32, a: u32, b: u32 },
    /// `dst = min(a, b)`。
    Min { dst: u32, a: u32, b: u32 },
    /// `dst = max(a, b)`。
    Max { dst: u32, a: u32, b: u32 },
    /// `dst = a.clamp(lo, hi)`（f64::clamp 精确语义）。
    Clamp { dst: u32, a: u32, lo: f64, hi: f64 },
    /// `dst = js_round(a)`（JS Math.round 精确语义）。
    JsRound { dst: u32, a: u32 },
    /// `dst = a.round()`（Rust f64::round：half away from zero；v1 生命/护盾/防御/神智取整口径）。
    Round { dst: u32, a: u32 },
    /// `dst = round2(a)`（`js_round(x*100)/100`）。
    Round2 { dst: u32, a: u32 },
    /// `dst = round3(a)`。
    Round3 { dst: u32, a: u32 },
    /// `dst = floor(a)`。
    Floor { dst: u32, a: u32 },
    /// `dst = ceil(a)`。
    Ceil { dst: u32, a: u32 },
    /// 条件加权累加：`if cond > 0 { dst += cond * cols[col][key] }`。
    /// `属性MOD属性` 加权段专用：`if mod_attribute_bonus > 0` 门后的
    /// `x += modattr * weighted(key)`，乘法序保持 `modattr * weighted`。
    GateMulAdd {
        dst: u32,
        cond: u32,
        col: u16,
        key: u32,
    },
    /// 条件加权累加（双键合计版）：`if cond > 0 { dst += cond * (cols[col][k1] + cols[col][k2]) }`。
    GateMulAdd2 {
        dst: u32,
        cond: u32,
        col: u16,
        k1: u32,
        k2: u32,
    },
    /// 除零保护：`dst = if b == 0.0 { 0.0 } else { a / b }`（v1 装填分支逐字）。
    DivZ { dst: u32, a: u32, b: u32 },
    /// 非零指示：`dst = if a 有限且 != 0.0 { 1.0 } else { 0.0 }`（追伤种数计数分量）。
    Indicate { dst: u32, a: u32 },
}

/// 一条 recipe：算子序列 + 寄存器数 + 输出键映射。
#[derive(Debug, Clone, Default)]
pub struct Recipe {
    pub ops: Vec<Op>,
    pub slots: u32,
    /// 输出：`(key, slot)`，按 AttrMap 键序预排（dense → AttrMap 顺序写）。
    pub outputs: Vec<(u32, u32)>,
}

/// recipe 构建器：链式分配寄存器与算子。
#[derive(Debug, Default)]
pub struct RecipeBuilder {
    ops: Vec<Op>,
    next: u32,
}

impl RecipeBuilder {
    pub fn new() -> Self {
        Self::default()
    }

    #[inline]
    pub fn alloc(&mut self) -> u32 {
        let slot = self.next;
        self.next += 1;
        slot
    }

    #[inline]
    pub fn konst(&mut self, v: f64) -> u32 {
        let dst = self.alloc();
        self.ops.push(Op::Const { dst, v });
        dst
    }

    #[inline]
    pub fn col(&mut self, col: u16, key: u32) -> u32 {
        let dst = self.alloc();
        self.ops.push(Op::Col { dst, col, key });
        dst
    }

    /// 读列值直接进 `dst`（不新分配）。
    #[inline]
    pub fn col_into(&mut self, dst: u32, col: u16, key: u32) {
        self.ops.push(Op::Col { dst, col, key });
    }

    #[inline]
    pub fn add(&mut self, a: u32, b: u32) -> u32 {
        let dst = self.alloc();
        self.ops.push(Op::Add { dst, a, b });
        dst
    }

    /// `dst += a`（就地累加，模拟 v1 变量累积）。
    #[inline]
    pub fn add_into(&mut self, dst: u32, a: u32) {
        self.ops.push(Op::Add { dst, a: dst, b: a });
    }

    #[inline]
    pub fn sub(&mut self, a: u32, b: u32) -> u32 {
        let dst = self.alloc();
        self.ops.push(Op::Sub { dst, a, b });
        dst
    }

    #[inline]
    pub fn mul(&mut self, a: u32, b: u32) -> u32 {
        let dst = self.alloc();
        self.ops.push(Op::Mul { dst, a, b });
        dst
    }

    /// `dst *= a`（就地累乘）。
    #[inline]
    pub fn mul_into(&mut self, dst: u32, a: u32) {
        self.ops.push(Op::Mul { dst, a: dst, b: a });
    }

    #[inline]
    pub fn div(&mut self, a: u32, b: u32) -> u32 {
        let dst = self.alloc();
        self.ops.push(Op::Div { dst, a, b });
        dst
    }

    #[inline]
    pub fn min(&mut self, a: u32, b: u32) -> u32 {
        let dst = self.alloc();
        self.ops.push(Op::Min { dst, a, b });
        dst
    }

    #[inline]
    pub fn max(&mut self, a: u32, b: u32) -> u32 {
        let dst = self.alloc();
        self.ops.push(Op::Max { dst, a, b });
        dst
    }

    #[inline]
    pub fn clamp(&mut self, a: u32, lo: f64, hi: f64) -> u32 {
        let dst = self.alloc();
        self.ops.push(Op::Clamp { dst, a, lo, hi });
        dst
    }

    #[inline]
    pub fn js_round(&mut self, a: u32) -> u32 {
        let dst = self.alloc();
        self.ops.push(Op::JsRound { dst, a });
        dst
    }

    #[inline]
    pub fn round(&mut self, a: u32) -> u32 {
        let dst = self.alloc();
        self.ops.push(Op::Round { dst, a });
        dst
    }

    #[inline]
    pub fn round2(&mut self, a: u32) -> u32 {
        let dst = self.alloc();
        self.ops.push(Op::Round2 { dst, a });
        dst
    }

    #[inline]
    pub fn round3(&mut self, a: u32) -> u32 {
        let dst = self.alloc();
        self.ops.push(Op::Round3 { dst, a });
        dst
    }

    #[inline]
    pub fn floor(&mut self, a: u32) -> u32 {
        let dst = self.alloc();
        self.ops.push(Op::Floor { dst, a });
        dst
    }

    #[inline]
    pub fn ceil(&mut self, a: u32) -> u32 {
        let dst = self.alloc();
        self.ops.push(Op::Ceil { dst, a });
        dst
    }

    /// 除零保护：`dst = if b == 0 { 0 } else { a / b }`。
    #[inline]
    pub fn divz(&mut self, a: u32, b: u32) -> u32 {
        let dst = self.alloc();
        self.ops.push(Op::DivZ { dst, a, b });
        dst
    }

    /// 非零指示（追伤种数分量）。
    #[inline]
    pub fn indicate(&mut self, a: u32) -> u32 {
        let dst = self.alloc();
        self.ops.push(Op::Indicate { dst, a });
        dst
    }

    /// 条件加权累加：`if cond_slot > 0 { dst += cond * cols[col][key] }`。
    #[inline]
    pub fn gate_mul_add(&mut self, dst: u32, cond: u32, col: u16, key: u32) {
        self.ops.push(Op::GateMulAdd {
            dst,
            cond,
            col,
            key,
        });
    }

    /// 条件加权累加（双键）：`if cond > 0 { dst += cond * (cols[col][k1] + cols[col][k2]) }`。
    #[inline]
    pub fn gate_mul_add2(&mut self, dst: u32, cond: u32, col: u16, k1: u32, k2: u32) {
        self.ops.push(Op::GateMulAdd2 {
            dst,
            cond,
            col,
            k1,
            k2,
        });
    }

    pub fn finish(self, outputs: Vec<(u32, u32)>) -> Recipe {
        Recipe {
            ops: self.ops,
            slots: self.next,
            outputs,
        }
    }
}

impl Recipe {
    /// 顺序求值：寄存器文件复用调用方缓冲（热路径零分配）。
    #[inline]
    pub fn eval(&self, cols: &Cols, slots: &mut [f64]) {
        debug_assert!(slots.len() >= self.slots as usize);
        for op in &self.ops {
            match *op {
                Op::Const { dst, v } => slots[dst as usize] = v,
                Op::Col { dst, col, key } => slots[dst as usize] = cols.get(col, key),
                Op::Add { dst, a, b } => {
                    slots[dst as usize] = slots[a as usize] + slots[b as usize]
                }
                Op::Sub { dst, a, b } => {
                    slots[dst as usize] = slots[a as usize] - slots[b as usize]
                }
                Op::Mul { dst, a, b } => {
                    slots[dst as usize] = slots[a as usize] * slots[b as usize]
                }
                Op::Div { dst, a, b } => {
                    slots[dst as usize] = slots[a as usize] / slots[b as usize]
                }
                Op::Min { dst, a, b } => {
                    slots[dst as usize] = slots[a as usize].min(slots[b as usize])
                }
                Op::Max { dst, a, b } => {
                    slots[dst as usize] = slots[a as usize].max(slots[b as usize])
                }
                Op::Clamp { dst, a, lo, hi } => {
                    slots[dst as usize] = slots[a as usize].clamp(lo, hi)
                }
                Op::JsRound { dst, a } => {
                    slots[dst as usize] = crate::models::js_round(slots[a as usize])
                }
                Op::Round { dst, a } => slots[dst as usize] = slots[a as usize].round(),
                Op::Round2 { dst, a } => {
                    slots[dst as usize] = crate::models::round2(slots[a as usize])
                }
                Op::Round3 { dst, a } => {
                    slots[dst as usize] = crate::models::round3(slots[a as usize])
                }
                Op::Floor { dst, a } => slots[dst as usize] = slots[a as usize].floor(),
                Op::Ceil { dst, a } => slots[dst as usize] = slots[a as usize].ceil(),
                Op::GateMulAdd {
                    dst,
                    cond,
                    col,
                    key,
                } => {
                    let cond = slots[cond as usize];
                    if cond > 0.0 {
                        slots[dst as usize] += cond * cols.get(col, key);
                    }
                }
                Op::GateMulAdd2 {
                    dst,
                    cond,
                    col,
                    k1,
                    k2,
                } => {
                    let cond = slots[cond as usize];
                    if cond > 0.0 {
                        slots[dst as usize] += cond * (cols.get(col, k1) + cols.get(col, k2));
                    }
                }
                Op::DivZ { dst, a, b } => {
                    let divisor = slots[b as usize];
                    slots[dst as usize] = if divisor == 0.0 {
                        0.0
                    } else {
                        slots[a as usize] / divisor
                    };
                }
                Op::Indicate { dst, a } => {
                    let value = slots[a as usize];
                    slots[dst as usize] = if value.is_finite() && value != 0.0 {
                        1.0
                    } else {
                        0.0
                    };
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::engine::cols::Cols;

    #[test]
    fn eval_sequence() {
        let mut b = RecipeBuilder::new();
        let c1 = b.konst(2.0);
        let x = b.konst(3.0);
        let y = b.mul(c1, x);
        b.add_into(y, c1);
        let recipe = b.finish(vec![(0, y)]);
        let cols = Cols::new(1, &[]);
        let mut slots = vec![0.0; recipe.slots as usize];
        recipe.eval(&cols, &mut slots);
        assert_eq!(slots[y as usize], 2.0 * 3.0 + 2.0);
    }

    #[test]
    fn gate_mul_add_conditional() {
        let mut b = RecipeBuilder::new();
        let cond = b.konst(0.5);
        let dst = b.konst(10.0);
        b.gate_mul_add(dst, cond, 0, 0);
        let recipe = b.finish(vec![]);
        let mut cols = Cols::new(1, &[]);
        cols.add(0, 0, 4.0);
        let mut slots = vec![0.0; recipe.slots as usize];
        recipe.eval(&cols, &mut slots);
        assert_eq!(slots[dst as usize], 10.0 + 0.5 * 4.0);
    }
}
