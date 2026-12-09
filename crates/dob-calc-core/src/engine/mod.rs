//! calc-v2 引擎：贡献驱动 + 编译期展开的求值基底（重写实施见 `.docs/calc-v2/design.md`）。
//!
//! 分层：
//! - [`keys`] 键空间：字符串键编译期 intern 为 `u32`，热路径零字符串；
//! - [`cols`] 稠密列：v1 来源表 9 池 + 乘法/递减链的稠密化，pass 期 `reset` 单块清零；
//! - [`recipe`] 合成算子序列：`base_attributes`/`weapon_panel` 逐行命令式代码的扁平化，
//!   浮点运算顺序与 v1 逐字一致（位级对齐的根本保证）；
//! - [`compiler`] 查询编译：`total_bonus*` 的包含规则编译期静态展开为 Col/Add 序列；
//! - [`plan`] 装配期编译产物：静态列初值 + 逐实例键操作模板（累积程序）+ 合成 recipe。

pub mod cols;
pub mod compiler;
pub mod converge;
// E1 反馈图分析器：实证证据工件（全夹具无环深度≤1 的形状断言测试）。
// 运行期不依赖无环（迭代轨迹与 v1 逐位一致由控制流复制保证），生产编译不含此模块。
#[cfg(test)]
pub mod feedback;
pub mod keys;
pub mod panel;
pub mod plan;
pub mod recipe;
pub mod recipes;
