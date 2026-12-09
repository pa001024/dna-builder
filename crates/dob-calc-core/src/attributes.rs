//! 属性汇总：`calculateAttributes` 与 `calculateWeaponAttributes` 的移植。
//! 这是整个构筑求值里最容易出的地方——数值全部由这一段决定，因此每个乘区、
//! 三处「看起来多余但必须保留」的细节：
//! 1. `Math.round(x * 100) / 100`：攻击力两位小数截断，链式乘算后会显出差异；
//! 2. `技能效益` 上限 1.75、`技能范围` 上限 2.8、`技能耐久` 上限 4；
//! 3. `有效生命 = (生命 / (1 - 防御/(300+防御)) + 护盾) / (1 - 减伤)`。

use std::borrow::Cow;
use std::collections::HashMap;

use super::additional_damage::LEGACY_KEY as LEGACY_ADDITIONAL_DAMAGE_KEY;
use super::context::{BuildContext, WeaponRef, base_map, run_dynamic_buff};
use super::limits;
use super::models::{
    AttrMap, BuffFieldConditional, EffectCodeBuff, is_multiplicative_attr, round2,
};

/// 面板属性上限（与 TS `applyAttributeCaps` 同口径）。
pub(crate) fn apply_skill_attr_caps(attrs: &mut AttrMap) {
    for (key, limit) in limits::CAPPED_SKILL_ATTRS {
        if let Some(value) = attrs.get_mut(key) {
            *value = value.min(limit);
        }
    }
}

/// 上限前合计（顺序与 `limits::CAPPED_SKILL_ATTRS` 一致）：供 `原技能范围` 等标识符求值。
fn uncapped_skill_attrs(attrs: &AttrMap) -> [f64; 4] {
    limits::CAPPED_SKILL_ATTRS.map(|(key, _)| attrs.get(key).copied().unwrap_or(0.0))
}

/// 武器属性汇总结果。
/// 上游把武器面板塞在同一个对象的 `weapon` 键上，这里拆成两个表：
/// 角色侧属性按名字取，武器面板单独一张，避免「键名撞车」与拼前缀取值。
#[derive(Debug, Clone, Default)]
pub struct WeaponAttributes {
    /// 角色属性（含 `充盈威力` 等经武器转化后的最终值）。
    pub char: AttrMap,
    /// 当前武器面板；无武器时为 `None`。
    pub panel: Option<AttrMap>,
    /// 本结果对应的武器引用。
    pub weapon: Option<WeaponRef>,
}

// 「金色系」MOD 系列（`属性MOD属性` 词条只作用于这些系列）。
// 上游口径「前缀为[狮鹫][百首][契约者]的魔之楔」：换生灵 / 海妖（羽翼）系不加权，勿回填
const ELEMENT_SERIES: &[&str] = &["狮鹫", "百首", "契约者"];

/// `属性MOD属性` 加权是否覆盖该 MOD 系列（上游「狮鹫/百首/契约者」口径）。
pub(crate) fn is_element_series(series: &str) -> bool {
    ELEMENT_SERIES.contains(&series)
}
/// 拼接前缀属性键（如 `近战攻击`、`暗MOD属性`）；命中静态表时零分配，未命中则回退到拼接。
/// 覆盖本文件实际用到的全部 `(前缀, 基名)` 组合：武器前缀（`近战`/`远程`/
/// `同律近战`/`同律远程`）× 12 种武器基名，以及 6 种元素 × `MOD属性`；
/// 其余组合走 `format!` 回退分支，行为与原来逐处拼接完全一致。
fn prefixed<'a>(prefix: &'a str, base: &'static str) -> Cow<'a, str> {
    match (prefix, base) {
        ("近战", "攻击") => Cow::Borrowed("近战攻击"),
        ("近战", "基础攻击") => Cow::Borrowed("近战基础攻击"),
        ("远程", "基础攻击") => Cow::Borrowed("远程基础攻击"),
        ("普通近战", "基础攻击") => Cow::Borrowed("普通近战基础攻击"),
        ("普通远程", "基础攻击") => Cow::Borrowed("普通远程基础攻击"),
        ("同律近战", "基础攻击") => Cow::Borrowed("同律近战基础攻击"),
        ("同律远程", "基础攻击") => Cow::Borrowed("同律远程基础攻击"),
        ("近战", "暴击") => Cow::Borrowed("近战暴击"),
        ("近战", "暴伤") => Cow::Borrowed("近战暴伤"),
        ("近战", "触发") => Cow::Borrowed("近战触发"),
        ("近战", "攻速") => Cow::Borrowed("近战攻速"),
        ("近战", "多重") => Cow::Borrowed("近战多重"),
        ("近战", "增伤") => Cow::Borrowed("近战增伤"),
        ("近战", "装填") => Cow::Borrowed("近战装填"),
        ("近战", "弹匣") => Cow::Borrowed("近战弹匣"),
        ("近战", "弹药") => Cow::Borrowed("近战弹药"),
        ("近战", "武器倍率") => Cow::Borrowed("近战武器倍率"),
        ("近战", "独立增伤") => Cow::Borrowed("近战独立增伤"),
        ("远程", "攻击") => Cow::Borrowed("远程攻击"),
        ("远程", "暴击") => Cow::Borrowed("远程暴击"),
        ("远程", "暴伤") => Cow::Borrowed("远程暴伤"),
        ("远程", "触发") => Cow::Borrowed("远程触发"),
        ("远程", "攻速") => Cow::Borrowed("远程攻速"),
        ("远程", "多重") => Cow::Borrowed("远程多重"),
        ("远程", "增伤") => Cow::Borrowed("远程增伤"),
        ("远程", "装填") => Cow::Borrowed("远程装填"),
        ("远程", "弹匣") => Cow::Borrowed("远程弹匣"),
        ("远程", "弹药") => Cow::Borrowed("远程弹药"),
        ("远程", "武器倍率") => Cow::Borrowed("远程武器倍率"),
        ("远程", "独立增伤") => Cow::Borrowed("远程独立增伤"),
        ("普通近战", "攻击") => Cow::Borrowed("普通近战攻击"),
        ("普通近战", "暴击") => Cow::Borrowed("普通近战暴击"),
        ("普通近战", "暴伤") => Cow::Borrowed("普通近战暴伤"),
        ("普通近战", "触发") => Cow::Borrowed("普通近战触发"),
        ("普通近战", "攻速") => Cow::Borrowed("普通近战攻速"),
        ("普通近战", "多重") => Cow::Borrowed("普通近战多重"),
        ("普通近战", "增伤") => Cow::Borrowed("普通近战增伤"),
        ("普通近战", "装填") => Cow::Borrowed("普通近战装填"),
        ("普通近战", "弹匣") => Cow::Borrowed("普通近战弹匣"),
        ("普通近战", "弹药") => Cow::Borrowed("普通近战弹药"),
        ("普通近战", "武器倍率") => Cow::Borrowed("普通近战武器倍率"),
        ("普通近战", "独立增伤") => Cow::Borrowed("普通近战独立增伤"),
        ("普通远程", "攻击") => Cow::Borrowed("普通远程攻击"),
        ("普通远程", "暴击") => Cow::Borrowed("普通远程暴击"),
        ("普通远程", "暴伤") => Cow::Borrowed("普通远程暴伤"),
        ("普通远程", "触发") => Cow::Borrowed("普通远程触发"),
        ("普通远程", "攻速") => Cow::Borrowed("普通远程攻速"),
        ("普通远程", "多重") => Cow::Borrowed("普通远程多重"),
        ("普通远程", "增伤") => Cow::Borrowed("普通远程增伤"),
        ("普通远程", "装填") => Cow::Borrowed("普通远程装填"),
        ("普通远程", "弹匣") => Cow::Borrowed("普通远程弹匣"),
        ("普通远程", "弹药") => Cow::Borrowed("普通远程弹药"),
        ("普通远程", "武器倍率") => Cow::Borrowed("普通远程武器倍率"),
        ("普通远程", "独立增伤") => Cow::Borrowed("普通远程独立增伤"),
        ("同律近战", "攻击") => Cow::Borrowed("同律近战攻击"),
        ("同律近战", "暴击") => Cow::Borrowed("同律近战暴击"),
        ("同律近战", "暴伤") => Cow::Borrowed("同律近战暴伤"),
        ("同律近战", "触发") => Cow::Borrowed("同律近战触发"),
        ("同律近战", "攻速") => Cow::Borrowed("同律近战攻速"),
        ("同律近战", "多重") => Cow::Borrowed("同律近战多重"),
        ("同律近战", "增伤") => Cow::Borrowed("同律近战增伤"),
        ("同律近战", "装填") => Cow::Borrowed("同律近战装填"),
        ("同律近战", "弹匣") => Cow::Borrowed("同律近战弹匣"),
        ("同律近战", "弹药") => Cow::Borrowed("同律近战弹药"),
        ("同律近战", "武器倍率") => Cow::Borrowed("同律近战武器倍率"),
        ("同律近战", "独立增伤") => Cow::Borrowed("同律近战独立增伤"),
        ("同律远程", "攻击") => Cow::Borrowed("同律远程攻击"),
        ("同律远程", "暴击") => Cow::Borrowed("同律远程暴击"),
        ("同律远程", "暴伤") => Cow::Borrowed("同律远程暴伤"),
        ("同律远程", "触发") => Cow::Borrowed("同律远程触发"),
        ("同律远程", "攻速") => Cow::Borrowed("同律远程攻速"),
        ("同律远程", "多重") => Cow::Borrowed("同律远程多重"),
        ("同律远程", "增伤") => Cow::Borrowed("同律远程增伤"),
        ("同律远程", "装填") => Cow::Borrowed("同律远程装填"),
        ("同律远程", "弹匣") => Cow::Borrowed("同律远程弹匣"),
        ("同律远程", "弹药") => Cow::Borrowed("同律远程弹药"),
        ("同律远程", "武器倍率") => Cow::Borrowed("同律远程武器倍率"),
        ("同律远程", "独立增伤") => Cow::Borrowed("同律远程独立增伤"),
        ("暗", "MOD属性") => Cow::Borrowed("暗MOD属性"),
        ("光", "MOD属性") => Cow::Borrowed("光MOD属性"),
        ("水", "MOD属性") => Cow::Borrowed("水MOD属性"),
        ("火", "MOD属性") => Cow::Borrowed("火MOD属性"),
        ("雷", "MOD属性") => Cow::Borrowed("雷MOD属性"),
        ("风", "MOD属性") => Cow::Borrowed("风MOD属性"),
        (prefix, base) => Cow::Owned(format!("{prefix}{base}")),
    }
}

impl<'a> BuildContext<'a> {
    /// 角色属性汇总。
    /// 递归语义逐字对照（spec §6.4(3)）：
    /// ```ts
    /// if (this.applyCondition(attrs, condMods)) return this.calculateAttributes(nocode)
    /// if (!attrApplied && this.applyBuffAttr(attrs)) return this.calculateAttributes(nocode, true)
    /// if (nocode) return attrs
    /// // …全局 code 施加…
    /// return attrs
    /// ```
    /// 终止条件（上游隐含）：`applyCondition`/`applyBuffAttr` 返回 false 即停；
    /// 每次重算都从「回到入口重算整份」开始，而不是在已算表上增量打补丁；
    /// `attrApplied=true` 的那一轮不再刷新 attr（掐断 `attr→属性→attr` 互触发），
    /// 但条件变更仍可再触发整份重算。有限状态（MOD 条件开/关 × attr 值收敛）
    /// 保证终止；病态 code 循环由 `dynamic` 解释器侧的步数上限兜底。
    /// `nocode` 为 true 时跳过 `code` 动态 BUFF（武器侧复用角色属性时用）。
    /// `attr_applied` 用于避免 `attr` 刷新与条件重算的无限递归。
    pub fn calculate_attributes(&mut self, nocode: bool, attr_applied: bool) -> AttrMap {
        let key = self.memo_key(nocode as u8 | (attr_applied as u8) << 1);
        let version = self.memo.version;
        let slot = super::context::memo_slot(key);
        if let Some((v, hit)) = self.memo.attrs[slot].as_ref()
            && *v == version
        {
            crate::prof::incr("memo::attrs_hit");
            return hit.clone();
        }
        crate::prof::incr("memo::attrs_miss");
        match key {
            0 => crate::prof::incr("memo::attrs_miss_k0"),
            1 => crate::prof::incr("memo::attrs_miss_k1"),
            2 => crate::prof::incr("memo::attrs_miss_k2"),
            3 => crate::prof::incr("memo::attrs_miss_k3"),
            16 => crate::prof::incr("memo::attrs_miss_k16"),
            17 => crate::prof::incr("memo::attrs_miss_k17"),
            18 => crate::prof::incr("memo::attrs_miss_k18"),
            19 => crate::prof::incr("memo::attrs_miss_k19"),
            _ => crate::prof::incr("memo::attrs_miss_kX"),
        }
        let result = self.calculate_attributes_uncached(nocode, attr_applied);
        // 嵌套收敛会把版本推进到终态：结果是出口版本的确定函数（收敛/动态 code 路径
        // 内部不写 props 之外的共享状态），按出口版本入 memo，避免同版本重算整轮收敛。
        // 16-pass 振荡出口（CapExit）：帧停在最后一次写入前，不是不动点——
        // 与 base memo 同口径拒存（否则二次调用从 memo 拿到欠收敛帧）。
        let exit_version = self.memo.version;
        if !self.endgame_cap_exit {
            self.memo.attrs[slot] = Some((exit_version, result.clone()));
        }
        result
    }

    /// 记忆键：调用参数 + 会影响嵌套求值的上下文标志。
    pub(crate) fn memo_key(&self, args: u8) -> u8 {
        // 条件BUFF缓存是否已建不影响属性结果本身；把它编进键会让「先算属性、
        // 后建条件缓存」的常规顺序白算一整份。只保留会改变嵌套求值的重入标志。
        args | (self.scoped_code_computing as u8) << 4
    }

    fn calculate_attributes_uncached(&mut self, nocode: bool, attr_applied: bool) -> AttrMap {
        let attrs = self.base_attributes_cached(attr_applied);
        if nocode {
            return attrs;
        }
        self.apply_dynamic_buffs(attrs)
    }

    /// `code` 之前的属性基座（条件 MOD / BUFF attr 收敛后）。
    /// `nocode` 与 `code` 两种求值路径的基座逐位相同，按
    /// `attr_applied + 重入标志` 单独记忆，`code` 施加放在外层。
    fn base_attributes_cached(&mut self, attr_applied: bool) -> AttrMap {
        crate::prof!("attributes::calculate_attributes");
        let key = self.memo_key(attr_applied as u8);
        let version = self.memo.version;
        let slot = super::context::memo_slot(key);
        if let Some((v, hit)) = self.memo.base_attrs[slot].as_ref()
            && *v == version
        {
            crate::prof::incr("memo::base_hit");
            return hit.clone();
        }
        // 重入快径：收敛进行中（验证 pass 的回填面板重入）直接返回当前帧，
        // 与嵌套全量重收敛逐位一致（论证见 `attrs_in_progress` 字段注释）。
        if let Some(in_progress) = self.attrs_in_progress.as_ref() {
            crate::prof::incr("memo::base_reentry");
            return in_progress.clone();
        }
        crate::prof::incr("memo::base_miss");
        match key {
            0 => crate::prof::incr("memo::base_miss_k0"),
            1 => crate::prof::incr("memo::base_miss_k1"),
            16 => crate::prof::incr("memo::base_miss_k16"),
            17 => crate::prof::incr("memo::base_miss_k17"),
            _ => crate::prof::incr("memo::base_miss_kX"),
        }
        // endgame 收敛（design.md 会话六）：三层迭代替代下方 v1 逐 pass 机器费。
        // 默认开启（endgame 不适用/失控自动回落 v1）；DOBCC_NO_ENDGAME=1 逃生通道；
        // DOBCC_ENDGAME_ORACLE=1 对照模式（endgame 与 v1 都跑，逐位比对落事件，
        // 返回仍按 endgame_mode 选定引擎——oracle 单独即可生效，无需叠加逃生通道）。
        // DOBCC_NO_EXPR_COMPILE=1 要求 BUFF 表达式全走解释器：endgame 只跑编译产物，
        // 该开关下 endgame 整体停用（否则解释器口径检查被旁路）。
        let endgame_mode = std::env::var_os("DOBCC_NO_ENDGAME").is_none()
            && std::env::var_os("DOBCC_NO_EXPR_COMPILE").is_none();
        let oracle_mode = std::env::var_os("DOBCC_ENDGAME_ORACLE").is_some()
            && std::env::var_os("DOBCC_NO_EXPR_COMPILE").is_none();
        let mut oracle_endgame: Option<AttrMap> = None;
        if (endgame_mode || oracle_mode) && !attr_applied {
            // oracle 双跑同起始态：endgame 的写回会改写 live props——
            // 快照并在 v1 起跑前恢复，否则 v1 从 endgame 终态续跑（比对失真），
            // 非 oracle 的回退路径同样依赖状态复原（converge 内部保证）。
            // oracle 双跑同起始态：endgame 写回改写 live props（BUFF 表达式 +
            // 条件 MOD 两层）——双层快照并在 v1 起跑前恢复，
            // 否则 v1 从 endgame 终态续跑（锁存型条件单向不对称，比对失真）。
            let oracle_snapshot = oracle_mode.then(|| {
                (
                    self.buffs
                        .iter()
                        .map(|buff| buff.props.clone())
                        .collect::<Vec<_>>(),
                    self.iter_mods()
                        .map(|mod_| mod_.props.clone())
                        .collect::<Vec<_>>(),
                )
            });
            let result = self.converge_endgame();
            if let Some((buff_props, mod_props)) = oracle_snapshot {
                for (buff, props) in self.buffs.iter_mut().zip(buff_props) {
                    buff.props = props;
                }
                for (mod_, props) in self.iter_mods_mut().zip(mod_props) {
                    mod_.props = props;
                }
                self.memo.bump();
                self.invalidate_derived();
            }
            if endgame_mode {
                match result {
                    Some(attrs) if !oracle_mode => {
                        crate::prof::incr("endgame::hit");
                        if !self.endgame_cap_exit {
                            // 振荡出口与 v1 同分支拒存 memo（pure_exit=false）
                            let exit_version = self.memo.version;
                            self.memo.base_attrs[slot] = Some((exit_version, attrs.clone()));
                        }
                        return attrs;
                    }
                    outcome => {
                        if outcome.is_none() {
                            crate::prof::incr("endgame::fallback");
                        }
                        oracle_endgame = outcome;
                    }
                }
            } else {
                oracle_endgame = result;
            }
        }
        // attr 表达式可自反馈（如 buff.data 中 `近战暴伤` 读 `技能威力`，另有动态 attr 写 `技能威力`）：
        // 单遍刷新读到的是欠收敛快照，TS 靠 UI 反复重算多代收敛。这里按「整份重算 + 再刷新」
        // 迭代到不动点，保证任一面板/求值路径拿到的都是收敛值、与刷新代数无关——否则同一请求里
        // 先算的裸面板（第一代）与后算的选中面板（第二代）混代，求值结果随 baseName 分叉。
        const MAX_ATTR_PASSES: u32 = 16;
        let mut pass = 0u32;
        // 验证模式：前一轮廉价迭代已无写入后切到回填口径终验。
        // 验证 pass 无写入 = 到达不动点（廉价/验证口径的迭代算子在无写入时一致，
        // 故该点同时是上游全量迭代的不动点）；验证 pass 有写入则退回廉价迭代继续收敛。
        let mut verified = false;
        // 出口 pass 是否在单一版本下纯计算（无写入）：纯则结果是终态版本的确定函数，
        // 可按出口版本入 memo；MAX_PASSES 病态逃逸不是不动点，不存。
        let mut pure_exit = false;
        let attrs = loop {
            pass += 1;
            let raw_attrs = self.base_attributes();
            // 上限前合计（`原技能范围` 等）：attr 表达式需要读到未截断的真实合计
            let uncapped_attrs = uncapped_skill_attrs(&raw_attrs);
            let mut attrs = raw_attrs;
            // 现有表达式语义不变：先按上限钳制，再跑条件 / attr 表达式
            apply_skill_attr_caps(&mut attrs);
            self.attrs_in_progress = Some(attrs.clone());
            // 条件 MOD：命中则整体重算（`applyCondition` 内部已改写 MOD 属性并重建来源表）
            if self.apply_conditions(&attrs) {
                continue;
            }
            // BUFF 动态 attr：命中则整份重算并再刷新，直到一轮下来不再变化（不动点）。
            // `apply_buff_attr` 取武器面板会重入属性计算：内层可能已应用同一批 attr 并推进版本，
            // 此时本帧的 `attrs` 是刷新前快照，必须按版本变化重算，不能返回旧值。
            if !attr_applied {
                let version_before_buff = self.memo.version;
                let applied = self.apply_buff_attr_impl(&attrs, &uncapped_attrs, verified);
                if applied || self.memo.version != version_before_buff {
                    if pass >= MAX_ATTR_PASSES {
                        // 病态振荡兜底：取最后一轮——非不动点帧，
                        // 与 endgame CapExit 同判据置位（各层 memo 拒存）。
                        self.endgame_cap_exit = true;
                        break attrs;
                    }
                    // 面板敏感构筑（存在改写面板的动态 code）在验证起步后
                    // 保持回填算子：廉价/回填两口径输入不同，来回切换只振荡不收敛
                    // （v1 真值引擎全程回填——此分支对齐其收敛语义）；
                    // 无回填影响时廉价算子与回填同构，重置重验零成本语义不变。
                    verified = verified && self.panel_touching_dynamic_code();
                    continue;
                }
                // 收敛证书命中：输入与收敛态逐位一致（验证 pass 在 W=0 不变式下
                // 无信息），直跳出口——等价于「廉价无写入 + 验证无写入」的双确认。
                if self.conv_certified {
                    crate::prof::incr("cert::exit");
                    pure_exit = true;
                    break attrs;
                }
                // 廉价迭代已无写入：切验证口径再跑一轮终验（回填面板）
                if !verified {
                    verified = true;
                    continue;
                }
            }
            pure_exit = true;
            break attrs;
        };
        self.attrs_in_progress = None;
        if pure_exit {
            let exit_version = self.memo.version;
            self.memo.base_attrs[slot] = Some((exit_version, attrs.clone()));
        }
        crate::prof::incr("converge::runs");
        for _ in 0..pass {
            crate::prof::incr("converge::passes");
        }
        // oracle 对照：endgame 终态与 v1 收敛终态逐位比对（键集 + 值 bits）。
        // 逐位口径：浮点相等判定会吞 ±0.0 差异、误报同位 NaN——锁定目标要求 to_bits 对照。
        if let Some(endgame_attrs) = oracle_endgame.as_ref() {
            let mut mismatch: Vec<String> = Vec::new();
            for (key, value) in &attrs {
                let other = endgame_attrs.get(key).copied().map(f64::to_bits);
                if other != Some(value.to_bits()) {
                    mismatch.push(format!(
                        "{key}: v1={value} endgame={:?}",
                        endgame_attrs.get(key).copied().unwrap_or(f64::NAN)
                    ));
                }
            }
            for (key, value) in endgame_attrs {
                if !attrs.contains_key(key) {
                    mismatch.push(format!("{key}: v1缺失 endgame={value}"));
                }
            }
            if mismatch.is_empty() {
                crate::prof::incr("endgame::oracle_match");
            } else {
                crate::prof::incr("endgame::oracle_mismatch");
                crate::prof::event(|| {
                    format!(
                        "endgame_oracle_mismatch {}",
                        mismatch
                            .iter()
                            .take(8)
                            .cloned()
                            .collect::<Vec<_>>()
                            .join(" | ")
                    )
                });
            }
        }
        // oracle + endgame 双开：返回选定引擎（endgame）的结果——memo 位按 endgame 终态覆写，
        // 避免调用方拿到与生产口径（endgame 早退）不一致的 v1 终态。
        if endgame_mode
            && oracle_mode
            && let Some(endgame_attrs) = oracle_endgame
        {
            if !self.endgame_cap_exit {
                let exit_version = self.memo.version;
                self.memo.base_attrs[slot] = Some((exit_version, endgame_attrs.clone()));
            }
            return endgame_attrs;
        }
        attrs
    }

    /// 属性汇总主体（不含条件 / attr / code）。
    fn base_attributes(&mut self) -> AttrMap {
        crate::prof!("attributes::base_attributes");
        // v2 统一 recipe 单 pass（角色段）：query 驱动的逐键 total_bonus 合成已由
        // 装配期编译的列摊派 + 算子序列承担，逐键逐位等价（oracle: tests/v2_oracle_converge.rs）。
        self.v2_base_attrs()
    }

    /// 施加 `code` 动态 BUFF（只需角色属性时用）。
    fn apply_dynamic_buffs(&mut self, attrs: AttrMap) -> AttrMap {
        crate::prof!("attributes::apply_dynamic_buffs");
        self.run_dynamic_buff_codes(attrs, None).0
    }

    /// 已装备 MOD / 武器的特效 code 列表。
    /// 用户勾选 BUFF 的 code 走 `dynamic_buffs`；特效 code 挂在装备实例上，
    /// 随装备更换与特效等级（含武器熔炼生效状态）动态变化，因此每次计算时现取：
    /// 只收已生效（特效等级 > 0，武器还需熔炼生效）的条目；
    /// `技能`/`tag` 限定的改由字段级条件合并应用（调用方按是否有条件分流）。
    /// 返回顺序与上游一致（四槽 + 中枢 MOD 在前，近战/远程武器在后）。
    pub(crate) fn effect_code_buffs(&self) -> Vec<EffectCodeBuff> {
        let mut out = Vec::new();
        for holder in self
            .char_mods
            .iter()
            .chain(self.melee_mods.iter())
            .chain(self.ranged_mods.iter())
            .chain(self.skill_mods.iter())
            .chain(self.aura_mod.iter())
        {
            if let Some(buff) = holder.buff.as_ref()
                && buff.code.is_some()
                && buff.level > 0.0
            {
                out.push(EffectCodeBuff {
                    skill: buff.skill.clone(),
                    pattern: buff.skill_pattern.clone(),
                    tag: (*buff.tag).clone(),
                    code: buff.code.clone().unwrap_or_default(),
                });
            }
        }
        for weapon in [&self.melee_weapon, &self.ranged_weapon] {
            if let Some(buff) = weapon.buff.as_ref()
                && buff.code.is_some()
                && buff.level > 0.0
                && weapon.forge_effective
            {
                out.push(EffectCodeBuff {
                    skill: buff.skill.clone(),
                    pattern: buff.skill_pattern.clone(),
                    tag: (*buff.tag).clone(),
                    code: buff.code.clone().unwrap_or_default(),
                });
            }
        }
        out
    }

    /// 跑一遍全部动态 BUFF 的 `code`。
    /// 关键语义（JS 的对象别名）：上游 `getAllWeaponsAttrs` 对「名称与被选武器相同」的槽位
    /// **复用同一个面板对象**，因此 `weaponAttr` 与 `skillWeaponAttr` 常常是同一份数据
    /// （被选武器是同律武器时），`code` 写其中一个、另一个也变。
    /// 这里把被选武器槽位统一用 `weaponAttr` 一个键，跑完再把它镜像回对应的槽位键。
    /// 注意不能按「没有动态 BUFF」提前返回：MOD / 武器特效的 code 与动态 BUFF 同批执行
    /// （上游 `[...dynamicBuffs, ...effectCodeBuffs]`），只挂特效 code 的构筑同样要跑。
    fn run_dynamic_buff_codes(
        &mut self,
        mut attrs: AttrMap,
        mut selected_panel: Option<AttrMap>,
    ) -> (AttrMap, Option<AttrMap>) {
        crate::prof!("attributes::run_dynamic_buff_codes");
        let codes: Vec<String> = self
            .dynamic_buff_iter()
            .filter_map(|buff| {
                if buff.is_field_conditional() {
                    None
                } else {
                    buff.code.clone()
                }
            })
            // 特效 code 并入全局属性（条件限定的改由字段级条件合并应用）
            .chain(self.effect_code_buffs().into_iter().filter_map(|effect| {
                if !effect.is_field_conditional() && !effect.code.is_empty() {
                    Some(effect.code)
                } else {
                    None
                }
            }))
            .collect();
        // 动态 BUFF 全被字段条件收走时没有任何全局 code：省掉面板/基础表/沙盒的整轮构建。
        if codes.is_empty() {
            return (attrs, selected_panel);
        }
        let mod_maps = self.mod_slot_maps_cached();
        let bases = self.code_bases();
        // 面板只在 code 引用 `…WeaponAttr` 或写追伤（裸写需重定向到面板）时才参与沙盒：
        // 数据里绝大多数 code 只写裸属性，跳过可省掉 3 个武器面板的整轮重算。
        let touches_panels = codes.iter().any(|code| {
            code.contains("eaponAttr") || code.contains("属性追伤") || code.contains("追加伤害")
        });
        let (selected_slot, mut field_attrs): (
            Option<usize>,
            std::sync::Arc<HashMap<String, AttrMap>>,
        ) = if touches_panels {
            let selected_ref = self.resolve_weapon_ref(None);
            let panels = self.all_weapon_attrs();
            // 被选武器所在槽位（`panels`: 0 未用 / 1 近战 / 2 远程 / 3 同律）
            let selected_slot = match selected_ref {
                Some(WeaponRef::Melee) => Some(1usize),
                Some(WeaponRef::Ranged) => Some(2),
                Some(WeaponRef::Skill) => Some(3),
                _ => None,
            };
            (selected_slot, code_field_attrs(&panels, selected_slot))
        } else {
            (None, std::sync::Arc::new(HashMap::new()))
        };
        // 别名组：`weaponAttr` 与被选武器那一槽是同一对象；继承型同律不持有独立面板，
        // `skillWeaponAttr` 与被继承的普通武器槽位也是同一对象（两组相交时合并为一个组）。
        let alias_groups = self.code_alias_groups(selected_slot);

        for code in codes {
            let before = field_attrs.clone();
            let (next_fields, _outcome) = run_dynamic_buff(
                &code,
                &mut attrs,
                field_attrs.clone(),
                bases.clone(),
                mod_maps.clone(),
                self.enemy.level,
            );
            field_attrs = next_fields;
            // 同步别名：把组内各键相对本条 code 之前的**增量**累加到基准上，
            // 再写回全组。这样「写 weaponAttr」与「写 skillWeaponAttr」都等价于
            // 写同一个对象（上游 JS 的引用语义）。
            for alias in &alias_groups {
                sync_alias_group(&mut field_attrs, &before, alias);
            }
        }

        // 回写：被选武器槽位的最终值就是 `weaponAttr`
        if selected_panel.is_some()
            && let Some(current) = field_attrs.get("weaponAttr")
        {
            selected_panel = Some(current.clone());
        }
        (attrs, selected_panel)
    }

    /// 差分条件codeBUFF（带 `技能`/`tag` 的动态属性 BUFF）在全局属性上产生的顶层属性增量；
    /// 以当前全局属性（不含条件codeBUFF，应用点已跳过）为基线逐条跑 code，
    /// 把数值差转成可合并的增量：乘法池属性（独立增伤系列等）存乘法因子对应的净增量，
    /// 其余属性存平值差。code 对武器面板等嵌套对象的修改不参与差分（沿用全局 code 的现有口径）。
    pub(super) fn scoped_code_buff_conditionals(&mut self) -> Vec<BuffFieldConditional> {
        crate::prof!("attributes::scoped_code_buff_conditionals");
        let mut scoped: Vec<EffectCodeBuff> = self
            .dynamic_buff_iter()
            .filter_map(|buff| {
                if !buff.is_field_conditional() {
                    return None;
                }
                Some(EffectCodeBuff {
                    skill: buff.skill.clone(),
                    pattern: buff.skill_pattern.clone(),
                    tag: (*buff.tag).clone(),
                    code: buff.code.clone()?,
                })
            })
            .collect();
        scoped.extend(
            self.effect_code_buffs()
                .into_iter()
                .filter(|effect| effect.is_field_conditional() && !effect.code.is_empty()),
        );
        if scoped.is_empty() {
            return Vec::new();
        }
        // 可重入保护：基线计算内部经 attr 型 BUFF 的表达式求值会再次进入本函数，
        // 此时外层基线尚未算出，直接返回空（基线本就不含条件 code）。
        if self.scoped_code_computing {
            return Vec::new();
        }
        self.scoped_code_computing = true;
        let base_attrs = self.calculate_weapon_attributes(None).char;
        let mod_maps = self.mod_slot_maps_cached();
        let bases = self.code_bases();
        let selected_slot = match self.resolve_weapon_ref(None) {
            Some(WeaponRef::Melee) => Some(1usize),
            Some(WeaponRef::Ranged) => Some(2),
            Some(WeaponRef::Skill) => Some(3),
            _ => None,
        };
        let enemy_level = self.enemy.level;
        let mut entries = Vec::new();
        for effect in scoped {
            // 每条 code 都拿「同一份基线 + 全新面板」跑（上游逐条 applyDynamicAttr 的口径）
            let code = effect.code;
            let panels = self.all_weapon_attrs();
            let mut snapshot = base_attrs.clone();
            let (_next_fields, _outcome) = run_dynamic_buff(
                &code,
                &mut snapshot,
                code_field_attrs(&panels, selected_slot),
                bases.clone(),
                mod_maps.clone(),
                enemy_level,
            );
            let mut props = AttrMap::new();
            for (key, value) in &snapshot {
                // 聚合 / 计数由分量派生，字段级增量只回放分量，避免派生值被重复计入
                if key == LEGACY_ADDITIONAL_DAMAGE_KEY || key == crate::additional_damage::COUNT_KEY
                {
                    continue;
                }
                let Some(before) = base_attrs.get(key) else {
                    continue;
                };
                if value == before {
                    continue;
                }
                if is_multiplicative_attr(key) {
                    if (1.0 + before).abs() < f64::EPSILON {
                        continue;
                    }
                    props.insert(key, (1.0 + value) / (1.0 + before) - 1.0);
                } else {
                    props.insert(key, value - before);
                }
            }
            let mut entry = BuffFieldConditional {
                props,
                ..Default::default()
            };
            if let Some(skill) = effect.skill {
                entry.pattern = effect.pattern.clone();
                entry.skill = Some(skill);
            }
            if !effect.tag.is_empty() {
                entry.tag = effect.tag;
            }
            entries.push(entry);
        }
        self.scoped_code_computing = false;
        entries
    }

    /// `code` 沙盒的面板键别名组。
    /// - `weaponAttr` 与被选武器那一槽是同一个面板对象；
    /// - 继承型同律不持有独立面板：`skillWeaponAttr` 与被继承的普通武器槽位是同一个对象，
    ///   动态 code 只允许操作这份普通面板。
    /// 两组相交（被选武器落在继承关联槽位）时合并为一个组；不相交时各自独立同步。
    fn code_alias_groups(&self, selected_slot: Option<usize>) -> Vec<Vec<String>> {
        let slot_key = |slot: usize| match slot {
            1 => Some("meleeWeaponAttr"),
            2 => Some("rangedWeaponAttr"),
            3 => Some("skillWeaponAttr"),
            _ => None,
        };
        let mut groups: Vec<Vec<String>> = Vec::new();
        if let Some(key) = selected_slot.and_then(slot_key) {
            groups.push(vec!["weaponAttr".to_string(), key.to_string()]);
        }
        let inherit_pair = self
            .skill_weapon
            .as_ref()
            .and_then(|weapon| weapon.inherit.as_deref())
            .map(|inherit| {
                vec![
                    (if inherit == "melee" {
                        "meleeWeaponAttr"
                    } else {
                        "rangedWeaponAttr"
                    })
                    .to_string(),
                    "skillWeaponAttr".to_string(),
                ]
            });
        if let Some(pair) = inherit_pair {
            if let Some(group) = groups
                .iter_mut()
                .find(|group| group.iter().any(|key| pair.contains(key)))
            {
                for key in pair {
                    if !group.contains(&key) {
                        group.push(key);
                    }
                }
            } else {
                groups.push(pair);
            }
        }
        groups
    }

    /// 同律武器槽的面板。
    /// 继承型同律在面板计算入口已解析为被继承武器，逐槽算出的面板数值与
    /// 被继承武器的普通面板逐项一致；沙盒槽位的「同一对象」语义由 `code_alias_groups` 承担。
    fn all_weapon_attrs(&mut self) -> [Option<AttrMap>; 4] {
        let melee = self
            .calculate_weapon_attributes_raw(Some(WeaponRef::Melee), true, true)
            .panel;
        let ranged = self
            .calculate_weapon_attributes_raw(Some(WeaponRef::Ranged), true, true)
            .panel;
        let skill = if self.skill_weapon.is_some() {
            // 继承型同律不持有独立面板：逐槽重算与被继承槽位逐项一致（入口已解析），
            // 直接复用普通面板跳过一整次面板计算（AttrMap 克隆只是引用计数）
            match self.inherited_target(WeaponRef::Skill) {
                WeaponRef::Melee => melee.clone(),
                WeaponRef::Ranged => ranged.clone(),
                _ => {
                    self.calculate_weapon_attributes_raw(Some(WeaponRef::Skill), true, true)
                        .panel
                }
            }
        } else {
            None
        };
        [None, melee, ranged, skill]
    }
}

/// `code` 沙盒的武器面板初始键表。
/// 四个沙盒键**全部**登记：上游那四个名字指向的对象都在 sandbox 里
/// （`weaponAttr` 与「被选武器那一槽」是同一对象），少了任何一个都会让
/// 形如 `if(skillWeaponAttr){…}` 的 `code` 整段跳过——数据里确实有这种写法。
fn code_field_attrs(
    panels: &[Option<AttrMap>; 4],
    selected_slot: Option<usize>,
) -> std::sync::Arc<HashMap<String, AttrMap>> {
    let slot_keys: [(&str, usize); 3] = [
        ("meleeWeaponAttr", 1),
        ("rangedWeaponAttr", 2),
        ("skillWeaponAttr", 3),
    ];
    let mut field_attrs: HashMap<String, AttrMap> = HashMap::new();
    for (key, index) in slot_keys {
        if let Some(panel) = panels[index].clone() {
            field_attrs.insert(key.to_string(), panel);
        }
    }
    if let Some(slot) = selected_slot
        && let Some(panel) = panels[slot].clone()
    {
        field_attrs.insert("weaponAttr".to_string(), panel);
    }
    std::sync::Arc::new(field_attrs)
}

/// 同步别名组：组内各键在上游是**同一个对象**，任一写入对其它键都可见。
/// 用「增量求和」模拟引用语义：先算出组内各键相对 [before] 的逐属性增量，
/// 累加到基准值上，再写回组内所有键。数据里的 `code` 都是 `+=` / `*=` 这类增量写法，
/// 该模型与共享对象的行为一致。
fn sync_alias_group(
    field_attrs: &mut std::sync::Arc<HashMap<String, AttrMap>>,
    before: &HashMap<String, AttrMap>,
    alias: &[String],
) {
    if alias.len() < 2 {
        return;
    }
    let field_attrs = std::sync::Arc::make_mut(field_attrs);
    // 以第一个键为基准
    let base_key = &alias[0];
    let Some(base) = field_attrs.get(base_key).cloned() else {
        return;
    };
    let before_base = before.get(base_key).cloned().unwrap_or_default();
    let mut merged = base.clone();
    for key in alias.iter().skip(1) {
        let Some(current) = field_attrs.get(key).cloned() else {
            continue;
        };
        let previous = before.get(key).cloned().unwrap_or_default();
        // 逐属性累加增量
        for (attribute, value) in current {
            let delta = value - previous.get(&attribute).copied().unwrap_or(0.0);
            if delta == 0.0 {
                continue;
            }
            *merged.entry(attribute).or_insert(0.0) += delta;
        }
    }
    // 基准键自身的增量已经包含在 `merged` 里，其余键直接同步
    for key in alias {
        field_attrs.insert(key.clone(), merged.clone());
    }
    let _ = before_base;
}

impl<'a> BuildContext<'a> {
    /// `code` 环境的只读基础值子对象（`char` / `weapon` / `meleeWeapon` / …）。
    /// 内容只依赖角色与武器的基础值（装备更换会整体重建上下文），建立一次即缓存。
    fn code_bases(&mut self) -> std::sync::Arc<HashMap<String, AttrMap>> {
        crate::prof!("attributes::code_bases");
        if let Some(cached) = &self.code_bases_cache {
            return cached.clone();
        }
        let mut map = HashMap::new();
        map.insert(
            "char".to_string(),
            base_map(&[
                ("基础攻击", self.char.base_attack),
                ("基础生命", self.char.base_hp),
                ("基础护盾", self.char.base_shield),
                ("基础防御", self.char.base_defense),
                ("基础神智", self.char.base_sanity),
            ]),
        );
        let weapon_map = |weapon: &super::models::LeveledWeapon| {
            base_map(&[
                ("基础攻击", weapon.base_attack),
                ("基础暴击", weapon.base_crit),
                ("基础暴伤", weapon.base_crit_damage),
                ("基础触发", weapon.base_trigger),
            ])
        };
        map.insert("weapon".to_string(), weapon_map(&self.melee_weapon));
        map.insert("meleeWeapon".to_string(), weapon_map(&self.melee_weapon));
        map.insert("rangedWeapon".to_string(), weapon_map(&self.ranged_weapon));
        if let Some(weapon) = self.skill_weapon.as_ref() {
            map.insert(
                "skillWeapon".to_string(),
                base_map(&[
                    ("基础攻击", weapon.base_attack),
                    ("基础暴击", weapon.base_crit),
                    ("基础暴伤", weapon.base_crit_damage),
                    ("基础触发", weapon.base_trigger),
                ]),
            );
        }
        let map = std::sync::Arc::new(map);
        self.code_bases_cache = Some(map.clone());
        map
    }

    /// 武器属性汇总。
    pub fn calculate_weapon_attributes(&mut self, weapon: Option<WeaponRef>) -> WeaponAttributes {
        self.calculate_weapon_attributes_raw(weapon, false, false)
    }

    /// 武器属性汇总主体。
    /// `nocode` 跳过动态 BUFF（`getAllWeaponsAttrs` 这类只取面板的调用用）；
    /// `nochar` 只算武器面板、不写角色侧汇总（同上）。
    pub fn calculate_weapon_attributes_raw(
        &mut self,
        weapon: Option<WeaponRef>,
        nocode: bool,
        nochar: bool,
    ) -> WeaponAttributes {
        // 来源表随状态版本重建：nochar 快径跳过角色属性装配，需在此确保
        // （base_attributes 只在算角色属性时建表；面板先行时表是空的）。
        self.ensure_source_table();
        let key = self.memo_key(nocode as u8 | (nochar as u8) << 1);
        let version = self.memo.version;
        let slot = super::context::memo_weapon_slot(key, weapon);
        if let Some((v, hit)) = self.memo.weapon[slot].as_ref()
            && *v == version
        {
            crate::prof::incr("memo::weapon_hit");
            return hit.clone();
        }
        crate::prof::incr("memo::weapon_miss");
        let result = self.calculate_weapon_attributes_uncached(weapon, nocode, nochar);
        // 同 calculate_attributes：嵌套收敛推进版本后，结果仍是出口版本的确定函数。
        // 嵌套的 calculate_attributes 振荡出口（CapExit）同样拒存——
        // char 帧欠收敛时整个武器结果按出口版本缓存会复用欠收敛态。
        let exit_version = self.memo.version;
        if !self.endgame_cap_exit {
            self.memo.weapon[slot] = Some((exit_version, result.clone()));
        }
        result
    }

    fn calculate_weapon_attributes_uncached(
        &mut self,
        weapon: Option<WeaponRef>,
        nocode: bool,
        nochar: bool,
    ) -> WeaponAttributes {
        crate::prof!("attributes::calculate_weapon_attributes_raw");
        let mut result = WeaponAttributes {
            // 角色侧属性：nocode 时只算到 code 之前（避免动态 BUFF 反复递归）
            char: if nochar {
                AttrMap::new()
            } else {
                self.calculate_attributes(true, false)
            },
            panel: None,
            weapon: None,
        };

        if let Some(target) = self.resolve_weapon_ref(weapon) {
            result.weapon = Some(target);
            // 继承型同律不持有独立面板：直接解析为被继承的普通武器，
            // 面板计算全部走普通武器口径（基础值、MOD 槽位、近战/远程与 `普通*` 前缀加成），
            // `同律*` 前缀加成不进入继承型同律面板。
            let effective = self.inherited_target(target);
            if !self.weapon_prefix_ref(effective).is_empty() {
                result.panel = Some(self.weapon_panel(effective));
            }
        }

        if nochar {
            // 裸面板（不走动态 code）同样在输出前折叠：面板不携带 `自属性追伤`
            if let Some(panel) = result.panel.as_mut() {
                crate::additional_damage::finalize_panel(panel, &self.char.element);
            }
            return result;
        }

        // 充盈威力（角色属性，1 起始总倍率）= 基础 1 + 角色 MOD 加成 + Σ 各武器溢出触发 × 该武器充盈转化
        let total_fullness = self.total_weapon_fullness();
        let current = result.char.get("充盈威力").copied().unwrap_or(1.0);
        result.char.insert("充盈威力", current + total_fullness);

        // 召唤物攻速 / 范围转化（角色属性）
        if !self.melee_weapon.is_empty() {
            let (attack_speed, conversion_rate) = self.weapon_summon_speed(WeaponRef::Melee);
            let current = result.char.get("召唤物攻击速度").copied().unwrap_or(0.0);
            result.char.insert(
                "召唤物攻击速度",
                current + attack_speed.max(0.0) * conversion_rate,
            );
            let range = self.total_bonus("召唤物范围转化", "近战", true);
            let current = result.char.get("召唤物范围").copied().unwrap_or(0.0);
            result.char.insert("召唤物范围", current + range);
        }

        if nocode {
            // 裸面板（不走动态 code）同样在输出前折叠：面板不携带 `自属性追伤`
            if let Some(panel) = result.panel.as_mut() {
                crate::additional_damage::finalize_panel(panel, &self.char.element);
            }
            return result;
        }
        // 动态 BUFF 会改写角色属性**同时**改写武器面板（如「权火将熄5熔」给同律武器加暴击/暴伤），
        // 因此把面板一起带进去跑。但**只有请求的就是被选武器**时才回写：
        // 上游 `applyDynamicAttr` 改的是「当前武器的面板对象」，
        // 查询其它武器（近战/远程面板）时不会被波及。
        let is_selected_request =
            result.weapon.is_none() || result.weapon == self.resolve_weapon_ref(None);
        let char = std::mem::take(&mut result.char);
        let (char, panel) = if is_selected_request {
            self.run_dynamic_buff_codes(char, result.panel.take())
        } else {
            (
                self.run_dynamic_buff_codes(char, None).0,
                result.panel.take(),
            )
        };
        result.char = char;
        result.panel = panel;
        // `自属性追伤` 是输入侧别名：动态 code 对面板的写入在输出前折进角色元素分量，
        // 面板不携带该键
        if let Some(panel) = result.panel.as_mut() {
            crate::additional_damage::finalize_panel(panel, &self.char.element);
        }
        result
    }

    /// 全部武器面板。
    pub fn all_weapon_panels(&mut self) -> HashMap<String, AttrMap> {
        self.weapon_panels_for(true, true, true)
    }

    pub fn weapon_panels_for(
        &mut self,
        need_melee: bool,
        need_ranged: bool,
        need_skill: bool,
    ) -> HashMap<String, AttrMap> {
        self.weapon_panels_impl(need_melee, need_ranged, need_skill, true)
    }

    /// `weapon_panels_for` 去回填变体：收敛迭代的中间 pass 用——
    /// 选中槽 code 回填需全量重算（嵌套收敛），而中间 pass 的面板值在下一次
    /// props 写入后即作废；不动点收敛后由 `verified` 验证 pass 补一次带回填的
    /// 终态求值，无写入即同一不动点。
    pub(crate) fn weapon_panels_no_backfill(
        &mut self,
        need_melee: bool,
        need_ranged: bool,
        need_skill: bool,
    ) -> HashMap<String, AttrMap> {
        self.weapon_panels_impl(need_melee, need_ranged, need_skill, false)
    }

    fn weapon_panels_impl(
        &mut self,
        need_melee: bool,
        need_ranged: bool,
        need_skill: bool,
        backfill: bool,
    ) -> HashMap<String, AttrMap> {
        crate::prof!("attributes::all_weapon_panels");
        let mut map = HashMap::new();
        let melee = if need_melee {
            self.calculate_weapon_attributes_raw(Some(WeaponRef::Melee), true, true)
                .panel
        } else {
            None
        };
        let ranged = if need_ranged {
            self.calculate_weapon_attributes_raw(Some(WeaponRef::Ranged), true, true)
                .panel
        } else {
            None
        };
        if let Some(panel) = melee.clone() {
            map.insert("近战".to_string(), panel.clone());
            map.insert("melee".to_string(), panel);
        }
        if let Some(panel) = ranged.clone() {
            map.insert("远程".to_string(), panel.clone());
            map.insert("ranged".to_string(), panel);
        }
        if need_skill && self.skill_weapon.is_some() {
            // 继承型同律不持有独立面板：面板计算入口已解析为被继承武器，
            // 此处算出的数值与被继承武器的普通面板逐项一致
            let panel = self
                .calculate_weapon_attributes_raw(Some(WeaponRef::Skill), true, true)
                .panel;
            if let Some(panel) = panel {
                map.insert("同律".to_string(), panel.clone());
                map.insert("skill".to_string(), panel);
            }
        }
        // 武器技能名 → 该武器的面板
        for skill in self.melee_weapon_skills() {
            if let Some(panel) = map.get("近战").cloned() {
                map.entry(skill.name.clone()).or_insert(panel);
            }
        }
        for skill in self.ranged_weapon_skills() {
            if let Some(panel) = map.get("远程").cloned() {
                map.entry(skill.name.clone()).or_insert(panel);
            }
        }
        for skill in self.skill_weapon_skills() {
            if let Some(panel) = map.get("同律").cloned() {
                map.entry(skill.name.clone()).or_insert(panel);
            }
        }
        // 选中槽位 code 回填：命中选中武器实例的键用全量面板覆盖
        // 重入保护：全量重算内部的 code 沙盒装配会再次进入本函数，
        // 重入时跳过回填（返回裸槽位面板，与回填前行为一致）。
        if backfill && !self.panels_correcting {
            self.panels_correcting = true;
            let full = {
                crate::prof!("panels::backfill");
                self.calculate_weapon_attributes(None)
            };
            self.panels_correcting = false;
            // 按**槽位来源**回填选中面板（与上游 `getCalculatedWeaponAttr` 覆盖口径一致）：
            // 继承型同律不持有独立面板，选中武器落在继承关联的任一槽位时，
            // 两个关联槽位的面板键都读取选中面板（动态 code 实际改写的就是这一份普通面板）。
            if let (Some(selected), Some(panel)) = (full.weapon, full.panel) {
                // 继承关联槽位对：继承型同律与被继承的普通武器槽位共享同一份面板；
                // 非继承时 `inherited_target` 返回 Skill 自身，关联对退化为仅匹配选中槽位
                let ordinary = self.inherited_target(WeaponRef::Skill);
                let has_inherit = ordinary != WeaponRef::Skill;
                let linked_pair =
                    |r: Option<WeaponRef>| r == Some(ordinary) || r == Some(WeaponRef::Skill);
                let linked = |key_ref: Option<WeaponRef>| {
                    if key_ref == Some(selected) {
                        return true;
                    }
                    if !has_inherit {
                        return false;
                    }
                    linked_pair(key_ref) && linked_pair(Some(selected))
                };
                let keys: Vec<String> = map.keys().cloned().collect();
                for key in keys {
                    if linked(self.panel_key_weapon_ref(&key)) {
                        map.insert(key, panel.clone());
                    }
                }
            }
        }
        map
    }

    /// 面板键对应的武器槽位来源（inherit 未消解；未知键返回 `None`）。
    pub(crate) fn panel_key_weapon_ref(&self, key: &str) -> Option<WeaponRef> {
        match key {
            "近战" | "melee" => Some(WeaponRef::Melee),
            "远程" | "ranged" => Some(WeaponRef::Ranged),
            "同律" | "skill" => Some(WeaponRef::Skill),
            name => {
                if self.melee_weapon_skills().iter().any(|s| s.name == name) {
                    return Some(WeaponRef::Melee);
                }
                if self.ranged_weapon_skills().iter().any(|s| s.name == name) {
                    return Some(WeaponRef::Ranged);
                }
                if self.skill_weapon_skills().iter().any(|s| s.name == name) {
                    return Some(WeaponRef::Skill);
                }
                None
            }
        }
    }

    /// 同律武器实例 id（inherit 指向被继承武器；无同律武器返回 `None`）。
    fn skill_weapon_instance_id(&self) -> Option<i64> {
        let weapon = self.skill_weapon.as_ref()?;
        match weapon.inherit.as_deref() {
            Some("melee") => Some(self.melee_weapon.id),
            Some("ranged") => Some(self.ranged_weapon.id),
            _ => Some(weapon.id),
        }
    }

    /// 计算引用对应的武器实例 id（inherit 已消解）。
    pub fn weapon_instance_id(&self, target: WeaponRef) -> Option<i64> {
        match target {
            WeaponRef::Melee => Some(self.melee_weapon.id),
            WeaponRef::Ranged => Some(self.ranged_weapon.id),
            WeaponRef::Skill => self.skill_weapon_instance_id(),
            // Selected 不应出现（resolve 已消解）；防御性回退再消解一次。
            WeaponRef::Selected => {
                self.resolve_weapon_ref(Some(WeaponRef::Selected))
                    .and_then(|resolved| match resolved {
                        WeaponRef::Selected => None,
                        concrete => self.weapon_instance_id(concrete),
                    })
            }
        }
    }

    /// 取远程武器多重射击（1 开始）：供技能字段 影响:"多重" 读取。
    /// 直接读已算好的武器面板时传该面板，避免重复汇总；缺省时按当前构筑现算
    ///（nochar 口径，只取面板）。无远程武器时为 1。
    pub fn ranged_multi(&mut self, ranged_panel: Option<f64>) -> f64 {
        if let Some(multi) = ranged_panel {
            return multi;
        }
        let computed = self.calculate_weapon_attributes_raw(Some(WeaponRef::Ranged), true, true);
        computed
            .panel
            .and_then(|panel| panel.get("多重").copied())
            .unwrap_or(1.0)
    }

    /// 全部武器面板，并把「被选武器的面板」换成带 `code` 改写的那一份。
    /// 上游 `getAllWeaponSkillsAttrs` 里被选武器那一项取自 `attrs.weapon`（已跑过 code）。
    pub fn all_weapon_panels_with_selected(
        &mut self,
        selected: Option<AttrMap>,
    ) -> HashMap<String, AttrMap> {
        crate::prof!("attributes::all_weapon_panels_with_selected");
        let mut map = self.all_weapon_panels();
        let Some(panel) = selected else { return map };
        let selected_ref = self.resolve_weapon_ref(None);
        let key = match selected_ref {
            Some(WeaponRef::Melee) => "近战",
            Some(WeaponRef::Ranged) => "远程",
            Some(WeaponRef::Skill) => "同律",
            _ => return map,
        };
        let alias = match selected_ref {
            Some(WeaponRef::Melee) => "melee",
            Some(WeaponRef::Ranged) => "ranged",
            Some(WeaponRef::Skill) => "skill",
            _ => return map,
        };
        map.insert(key.to_string(), panel.clone());
        map.insert(alias.to_string(), panel.clone());
        // 该武器的技能名也指向同一份面板
        let skills = match selected_ref {
            Some(WeaponRef::Melee) => self.melee_weapon_skills(),
            Some(WeaponRef::Ranged) => self.ranged_weapon_skills(),
            Some(WeaponRef::Skill) => self.skill_weapon_skills(),
            _ => &[],
        };
        for skill in skills {
            map.insert(skill.name.clone(), panel.clone());
        }
        map
    }

    /// 武器面板本体。
    /// `ordinary_prefix`（`普通近战`/`普通远程`）由**面板来源**决定：
    /// 普通面板与继承型同律面板（按继承方向）携带，非继承的同律面板传 `None`。
    /// v2 统一 recipe 单 pass（面板段）：目标槽位的面板输出（未折叠，边界 finalize_panel 职责不变）。
    /// 编译期已按 inherited_target 解析有效槽位，继承型同律到达不了这里（调用方前缀为空即跳过）。
    fn weapon_panel(&mut self, target: WeaponRef) -> AttrMap {
        crate::prof!("attributes::weapon_panel");
        self.v2_panel(target).unwrap_or_default()
    }

    /// 解析武器引用（`Selected` 按基底名定位）。
    pub(crate) fn resolve_weapon_ref(&self, weapon: Option<WeaponRef>) -> Option<WeaponRef> {
        crate::prof!("attributes::resolve_weapon_ref");
        match weapon {
            Some(WeaponRef::Melee) | Some(WeaponRef::Ranged) | Some(WeaponRef::Skill) => weapon,
            _ => {
                // `selectedWeapon`：基底名是哪个武器的技能名就用哪个
                let base = &self.settings.base_name;
                if self
                    .melee_weapon_skills()
                    .iter()
                    .any(|skill| &skill.name == base)
                {
                    Some(WeaponRef::Melee)
                } else if self
                    .ranged_weapon_skills()
                    .iter()
                    .any(|skill| &skill.name == base)
                {
                    Some(WeaponRef::Ranged)
                } else if self
                    .skill_weapon_skills()
                    .iter()
                    .any(|skill| &skill.name == base)
                    || self
                        .skill_weapon
                        .as_ref()
                        .map(|weapon| &weapon.name == base)
                        .unwrap_or(false)
                {
                    Some(WeaponRef::Skill)
                } else {
                    None
                }
            }
        }
    }

    /// 同律武器有继承关系时，取被继承武器。
    /// 解析之后全部走普通武器口径（基础值、MOD 槽位、近战/远程与 `普通*` 前缀加成），
    /// `同律*` 前缀加成对继承型同律不生效。
    pub(crate) fn inherited_target(&self, target: WeaponRef) -> WeaponRef {
        if target != WeaponRef::Skill {
            return target;
        }
        match self
            .skill_weapon
            .as_ref()
            .and_then(|weapon| weapon.inherit.as_deref())
        {
            Some("melee") => WeaponRef::Melee,
            Some("ranged") => WeaponRef::Ranged,
            _ => WeaponRef::Skill,
        }
    }

    /// 普通武器面板的专属前缀（`普通近战`/`普通远程`）。
    /// `普通<prefix><attr>` 只加成普通武器面板；继承型同律在面板计算入口已解析为被继承武器
    ///（见 `inherited_target`），到达这里的一定是解析后的槽位，非继承的同律武器返回 `None`。
    fn ordinary_panel_prefix(&self, source: WeaponRef) -> Option<&'static str> {
        match source {
            WeaponRef::Melee => Some("普通近战"),
            WeaponRef::Ranged => Some("普通远程"),
            _ => None,
        }
    }

    /// 普通面板追加的词条（`普通<scope><base>`）；非继承的同律面板恒为 0。
    fn ordinary_panel_bonus(&self, source: WeaponRef, prefix: &str, base: &'static str) -> f64 {
        match self.ordinary_panel_prefix(source) {
            Some(ordinary) => self.total_bonus(&prefixed(ordinary, base), prefix, true),
            None => 0.0,
        }
    }

    /// 武器类别的借用版本，避免面板计算逐次克隆。
    pub fn weapon_category_ref(&self, target: WeaponRef) -> &str {
        match target {
            WeaponRef::Melee => &self.melee_weapon.category,
            WeaponRef::Ranged => &self.ranged_weapon.category,
            WeaponRef::Skill => self
                .skill_weapon
                .as_ref()
                .map(|weapon| weapon.category.as_str())
                .unwrap_or(""),
            WeaponRef::Selected => {
                self.weapon_category_ref(self.resolve_weapon_ref(None).unwrap_or(WeaponRef::Melee))
            }
        }
    }

    pub fn weapon_category(&self, target: WeaponRef) -> String {
        self.weapon_category_ref(target).to_string()
    }

    #[allow(clippy::type_complexity)]
    fn weapon_bases_of(&self, target: WeaponRef) -> (f64, f64, f64, f64, f64, f64, f64, f64) {
        match target {
            WeaponRef::Skill => match self.skill_weapon.as_ref() {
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
                self.ranged_weapon.base_attack,
                self.ranged_weapon.base_crit,
                self.ranged_weapon.base_crit_damage,
                self.ranged_weapon.base_trigger,
                self.ranged_weapon.attack_speed.unwrap_or(1.0),
                self.ranged_weapon.reload,
                self.ranged_weapon.magazine,
                self.ranged_weapon.ammo,
            ),
            _ => (
                self.melee_weapon.base_attack,
                self.melee_weapon.base_crit,
                self.melee_weapon.base_crit_damage,
                self.melee_weapon.base_trigger,
                self.melee_weapon.attack_speed.unwrap_or(1.0),
                self.melee_weapon.reload,
                self.melee_weapon.magazine,
                self.melee_weapon.ammo,
            ),
        }
    }

    /// 参与充盈威力汇总的武器。
    /// 真值 FillHyperTriggerRateInfo 只有近战/远程两槽；非继承同律作为社区扩展保留（待 Layer 确认）。
    pub fn fullness_weapons(&self) -> Vec<WeaponRef> {
        let mut result = Vec::new();
        if !self.melee_weapon.is_empty() {
            result.push(WeaponRef::Melee);
        }
        if !self.ranged_weapon.is_empty() {
            result.push(WeaponRef::Ranged);
        }
        if self
            .skill_weapon
            .as_ref()
            .map(|weapon| weapon.inherit.is_none())
            .unwrap_or(false)
        {
            result.push(WeaponRef::Skill);
        }
        result
    }

    /// 单把武器的触发率与充盈转化。
    pub fn weapon_fullness(&self, target: WeaponRef) -> (f64, f64) {
        let prefix: &str = self.weapon_prefix_ref(target);
        if prefix.is_empty() {
            return (0.0, 1.0);
        }
        let mut trigger_bonus = self.total_bonus(&prefixed(prefix, "触发"), prefix, true)
            + self.total_bonus("触发", prefix, true)
            + self.ordinary_panel_bonus(target, prefix, "触发");
        if prefix.starts_with("同律") {
            let lower: String = prefix.chars().skip(2).collect();
            trigger_bonus += self.total_bonus(&prefixed(&lower, "触发"), &lower, false);
        }
        // 元组顺序是（攻击, 暴击, 暴伤, 触发, 攻速, 装填, 弹匣, 弹药）——触发在第 4 位
        let (_, _, _, base_trigger, _, _, _, _) = self.weapon_bases_of(target);
        let trigger_rate = round2(base_trigger * (1.0 + trigger_bonus));
        let conversion = 1.0 + self.total_bonus("充盈转化", prefix, true);
        (trigger_rate, conversion)
    }

    /// 各武器触发率溢出 100% 的部分 × 充盈转化的合计（角色充盈威力的武器转化项）。
    /// 作为唯一汇总口径，供 `calculate_weapon_attributes` 与 attr 表达式求值共用。
    pub fn total_weapon_fullness(&self) -> f64 {
        let mut total = 0.0;
        for target in self.fullness_weapons() {
            let (trigger_rate, conversion_rate) = self.weapon_fullness(target);
            total += (trigger_rate - 1.0).max(0.0) * conversion_rate;
        }
        total
    }

    /// 单把武器的攻速与召唤物攻速转化。
    fn weapon_summon_speed(&self, target: WeaponRef) -> (f64, f64) {
        let prefix: &str = self.weapon_prefix_ref(target);
        if prefix.is_empty() {
            return (0.0, 0.0);
        }
        let mut speed_bonus = self.total_bonus(&prefixed(prefix, "攻速"), prefix, true)
            + self.total_bonus("攻速", prefix, true)
            + self.ordinary_panel_bonus(target, prefix, "攻速");
        if prefix.starts_with("同律") {
            let lower: String = prefix.chars().skip(2).collect();
            speed_bonus += self.total_bonus(&prefixed(&lower, "攻速"), &lower, false);
        }
        let (_, _, _, _, base_speed, _, _, _) = self.weapon_bases_of(target);
        let attack_speed = base_speed * (1.0 + speed_bonus.min(limits::MAX_ATTACK_SPEED - 1.0));
        let conversion = self.total_bonus("召唤物攻击速度转化", prefix, true);
        (attack_speed, conversion)
    }

    /// 武器的属性前缀（`近战` / `远程` / `同律近战` / `同律远程`）。
    pub fn weapon_prefix(&self, target: WeaponRef) -> String {
        self.weapon_prefix_ref(target).to_string()
    }

    /// 武器属性前缀的借用版本，避免高频调用逐次分配；语义与 [`Self::weapon_prefix`] 一致。
    pub fn weapon_prefix_ref(&self, target: WeaponRef) -> &str {
        match target {
            WeaponRef::Melee => "近战",
            WeaponRef::Ranged => "远程",
            WeaponRef::Skill => self
                .skill_weapon
                .as_ref()
                .map(|weapon| weapon.kind.as_str())
                .unwrap_or(""),
            WeaponRef::Selected => "",
        }
    }
}

#[cfg(test)]
mod alias_tests {
    use super::{code_field_attrs, sync_alias_group};
    use crate::attrmap::AttrMap;
    use std::collections::HashMap;
    use std::sync::Arc;

    fn panel(attack: f64) -> AttrMap {
        let mut map = AttrMap::new();
        map.insert("攻击", attack);
        map
    }

    fn read(map: &AttrMap, key: &str) -> f64 {
        map.get(key).copied().unwrap_or(f64::NAN)
    }

    /// 三键别名组（继承型同律：weaponAttr / meleeWeaponAttr / skillWeaponAttr 同一对象）：
    /// 对任一键的写入按增量合并后同步全组，组外键不受影响。
    #[test]
    fn sync_alias_group_merges_three_key_inherit_group() {
        let panels: [Option<AttrMap>; 4] = [
            None,
            Some(panel(100.0)),
            Some(panel(50.0)),
            Some(panel(100.0)),
        ];
        let mut fields = code_field_attrs(&panels, Some(3));
        let before: HashMap<String, AttrMap> = (*fields).clone();
        // code 写 skillWeaponAttr.攻击 += 20（继承型同律：写普通面板）
        {
            let inner = Arc::make_mut(&mut fields);
            let skill = inner.get_mut("skillWeaponAttr").expect("skillWeaponAttr");
            *skill.entry("攻击".to_string()).or_insert(0.0) += 20.0;
        }
        let alias = vec![
            "weaponAttr".to_string(),
            "skillWeaponAttr".to_string(),
            "meleeWeaponAttr".to_string(),
        ];
        sync_alias_group(&mut fields, &before, &alias);
        let inner = fields.as_ref();
        // 组内三键都看到同一增量
        assert_eq!(read(&inner["weaponAttr"], "攻击"), 120.0);
        assert_eq!(read(&inner["meleeWeaponAttr"], "攻击"), 120.0);
        assert_eq!(read(&inner["skillWeaponAttr"], "攻击"), 120.0);
        // 远程槽位不在组内，不受影响
        assert_eq!(read(&inner["rangedWeaponAttr"], "攻击"), 50.0);
    }

    /// 多键同时写：不同键写不同属性时各自增量并存（与 JS 共享对象的逐属性合并一致）。
    #[test]
    fn sync_alias_group_merges_disjoint_writes() {
        let panels: [Option<AttrMap>; 4] = [
            None,
            Some(panel(100.0)),
            Some(panel(50.0)),
            Some(panel(100.0)),
        ];
        let mut fields = code_field_attrs(&panels, Some(1));
        let before: HashMap<String, AttrMap> = (*fields).clone();
        {
            let inner = Arc::make_mut(&mut fields);
            inner
                .get_mut("weaponAttr")
                .expect("weaponAttr")
                .insert("暴击".to_string(), 0.5);
            *inner
                .get_mut("skillWeaponAttr")
                .expect("skillWeaponAttr")
                .entry("攻击".to_string())
                .or_insert(0.0) += 30.0;
        }
        let alias = vec![
            "weaponAttr".to_string(),
            "meleeWeaponAttr".to_string(),
            "skillWeaponAttr".to_string(),
        ];
        sync_alias_group(&mut fields, &before, &alias);
        let inner = fields.as_ref();
        for key in ["weaponAttr", "meleeWeaponAttr", "skillWeaponAttr"] {
            assert_eq!(read(&inner[key], "攻击"), 130.0, "{key} 攻击");
            assert_eq!(read(&inner[key], "暴击"), 0.5, "{key} 暴击");
        }
    }
}
