//! 装配期编译产物与求值驱动：累积程序 + recipe 的每 pass 执行。
//!
//! 累积程序把 v1 `build_source_table` + 乘法/递减链扫描「正向摊派」为逐实例的键操作模板：
//! - 键集静态闭合：MOD `props` 的运行时键集 ∈ 编译时 `props ∪ condition_props`
//!   （`apply_mod_condition` 只增删 condition 键 / 改写已存在键），BUFF `props` 的运行时键集
//!   ∈ 编译时 `props`（`apply_attr` 只覆盖 attr_expressions 已声明键）——模板按编译期键集
//!   逐字节序预排序，pass 期与 live props 有序归并（两边同序，单趟线性）；
//! - 加算池（mods_all / 分桶 / mods_buff / buffs）写入折叠键，乘法/递减链与系列列读原键——
//!   v1 不对称口径的逐字复制（chase 折叠只发生在来源表 accumulate 侧）；
//! - 运行时出现模板外键（未声明写入路径的数据演进）走逐键冷解析：正确性兜底，
//!   这类键不在任何编译期查询的键集里，结果与 v1 一致。

use super::cols::{AddCol, Cols, MUL_OFFSET, MulCol, RED_OFFSET};
use super::compiler::{Compiler, compile_scope, scope_bucket};
use super::keys::KeySpace;
use super::recipe::{Op, Recipe};
use crate::additional_damage::{COUNT_KEY, LEGACY_KEY, fold_key};
use crate::attrmap::AttrMap;
use crate::context::BuildContext;

/// 单键的列操作模板：`raw` 为原键 id，`folded` 为追伤折叠后 id（`u32::MAX` = 不入加算池）。
#[derive(Debug, Clone, Copy)]
pub(crate) struct KeyOps {
    pub(crate) raw: u32,
    pub(crate) folded: u32,
}

const NO_FOLD: u32 = u32::MAX;

/// 预留的探针槽位数（`with_buff_probe` 的平铺使用场景；嵌套探针超出部分见编译注释）。
const PROBE_SLOTS: usize = 2;

/// 装配 BUFF 数（探针哨兵前的截断计数）：结构指纹与编译模板枚举的唯一口径来源——
/// 模板内容必须是指纹的纯函数，两处枚举走同一函数保证永不失配。
fn assembled_buff_count(ctx: &BuildContext<'_>) -> usize {
    ctx.buffs.iter().take_while(|buff| !buff.probe).count()
}

/// 每个 MOD 槽位段预留的通用溢出槽数（`with_mod_probe` 尾部追加的吸收位）。
/// 溢出槽键集 = 完整键空间、分桶/系列参与按 live 实例运行时判定，
/// 追加不超过溢出容量的 MOD 不改变结构指纹（不重编译）。
const MOD_PROBE_SLOTS: usize = 2;

/// 贡献者 pos 高位标记：MOD 实例的 `buff_props` 键（与 `props` 的 pos 空间区分）。
const CONTRIB_BUFF_PROPS: u32 = 1 << 31;
const POS_MASK: u32 = !CONTRIB_BUFF_PROPS;

/// MOD 实例累积模板。
#[derive(Debug, Clone)]
pub(crate) struct ModAccum {
    /// 槽位段（iter_mods 顺序定位用）：0=char 1=melee 2=ranged 3=skill 4=aura。
    pub(crate) section: u8,
    /// 槽内下标（aura 恒 0）。
    pub(crate) index: u16,
    /// `mods_by_scope` 分桶（`attr_type` 精确匹配）；未知作用域为 None。
    /// 通用溢出槽为 None：桶归属运行时从 live 实例取（同步进 ModState）。
    pub(crate) bucket: Option<usize>,
    /// 是否角色槽系列 MOD（狮鹫/百首/契约者，`属性MOD属性` 加权源）。
    /// 通用溢出槽恒 false：系列归属运行时判定。
    pub(crate) is_series: bool,
    /// 通用溢出槽：键集 = 完整键空间（pos = 键 id），分桶 / 系列参与运行时判定。
    pub(crate) is_generic: bool,
    /// `props` 键操作（字节序）。
    pub(crate) keys: Vec<KeyOps>,
    /// `buff_props` 键操作（字节序；只进 ModsBuff 列）。
    buff_keys: Vec<KeyOps>,
}

/// BUFF 实例累积模板（参与判定运行时现判：active + in_plain_slot + 非字段条件）。
#[derive(Debug, Clone)]
pub(crate) struct BuffAccum {
    pub(crate) index: u16,
    pub(crate) keys: Vec<KeyOps>,
    /// 合成探针槽：键集 = 完整键空间（pos = 键 id），同步走稀疏写入路径
    /// （只扫 live props 键 + 历史写入位，避免每 pass 全键空间归并）。
    pub(crate) is_probe: bool,
}

/// 贡献者定位：`(实例序位, 实例模板内键下标)`——实例序位统一编码
/// （0..len(mods) 为 MOD 模板下标，len(mods)+i 为 BUFF 模板下标），
/// 与 v1 来源表 accumulate 的扫描序（MOD 段序 → BUFF 装配序）一致。
#[derive(Debug, Clone, Copy)]
struct ContribRef {
    instance: u32,
    pos: u32,
}

/// `(列, 键)` 的贡献者表入口：重折叠严格按贡献者表序（= v1 扫描序）对当前值左折叠，
/// 与「全量重摊派」逐位等价、与写入历史无关——这是增量同步位级安全的根本保证。
#[derive(Debug, Clone, Default)]
struct ContribEntry {
    refs: Vec<ContribRef>,
}

/// 求值期实例状态（模板外的可变部分）：写入值 + 参与标记。
/// 同步 = 对照写入值与 live props 的差异，逐键重折叠受影响的列。
#[derive(Debug, Clone)]
pub(crate) struct ModState {
    /// `props` 各模板键的当前写入值（`None` = 未写入，与「键不在 live props」对应）。
    pub(crate) props: Vec<Option<f64>>,
    /// `buff_props` 各模板键的当前写入值。
    buff_props: Vec<Option<f64>>,
    /// 通用溢出槽的 live 分桶（未知作用域 / 空槽位 = None）。
    bucket: Option<usize>,
    /// 通用溢出槽的 live 系列标记。
    is_series: bool,
    /// 通用溢出槽的历史写入位（props / buff_props 分开记，pos = 键 id）。
    written: Vec<u32>,
    buff_written: Vec<u32>,
}

#[derive(Debug, Clone)]
pub(crate) struct BuffState {
    pub(crate) props: Vec<Option<f64>>,
    participating: bool,
    /// 探针槽的历史写入位（pos 集）：live 扫描后对照清理「上轮有值、本轮消失」的键。
    written: Vec<u32>,
}

/// 增量求值状态：列（含静态初值）+ 逐实例写入值 + 寄存器文件。
/// 装配生成时全量写入一次，之后只在模板键值变化时按源重折叠——
/// 不再每 pass 全量重摊派（上游 source-keyed 写入模型的同构实现）。
#[derive(Debug, Clone)]
pub struct PlanState {
    cols: Cols,
    pub(crate) mods: Vec<ModState>,
    pub(crate) buffs: Vec<BuffState>,
    slots: Vec<f64>,
}

/// 编译产物：键空间 + 静态列初值 + 贡献者表 + 统一合成 recipe（角色段 + 面板段 + finalize 段）。
#[derive(Debug, Clone)]
pub struct BuildPlan {
    keys: KeySpace,
    static_adds: Vec<(u16, u32, f64)>,
    pub(crate) mods: Vec<ModAccum>,
    pub(crate) buffs: Vec<BuffAccum>,
    /// 贡献者表：`contrib[col * keyspace + key]` → 按扫描序的贡献者列表。
    /// 加算列索引用折叠键、乘法/递减/系列列用原键（v1 不对称口径逐字）。
    contrib: Vec<ContribEntry>,
    /// 逐列通用溢出槽贡献者（实例序，与 `refs` 合并行走位级保序）：
    /// 通用槽键集 = 完整键空间，逐键登记会让贡献者表膨胀数百倍（编译 60→364µs），
    /// 折叠时按 (col, key) 的 key id 直读写入位，逐列一份共享。
    col_generics: Vec<Vec<u32>>,
    /// 加算折叠键 → 源原键 id 集（按原键名字节序）：通用槽/探针槽折叠时
    /// 对折叠键展开逐源读取（`自属性追伤` → 角色元素分量是唯一多源折叠，
    /// 其余键为单源自映射；`追加伤害`/`追伤种类` 惰性不入表）。
    fold_sources: Vec<Vec<u32>>,
    /// 键空间序键操作表（pos = 键 id）：探针 BUFF 槽 / MOD 通用溢出槽共享，
    /// 逐槽克隆是编译期分配热点——模板槽 keys 留空，同步/折叠按 generic/probe 标记取此表。
    keyspace_ops: Vec<KeyOps>,
    pub recipe: Recipe,
    /// 角色段输出（finalize 前；`原*`/诊断口径用）。
    pub base_outputs: Vec<(u32, u32)>,
    /// 角色终态输出（充盈/召唤物 finalize 后；v1 `calculate_attributes` 返回口径）。
    pub char_outputs: Vec<(u32, u32)>,
    /// 充盈汇总槽位（`total_fullness` 内部量；收敛反馈表达式供值用）。
    pub fullness_total: u32,
    /// 面板输出：`(有效槽位, outputs)`，槽位按 近战/远程/同律 装配序。
    pub panels: Vec<(crate::context::WeaponRef, Vec<(u32, u32)>)>,
    /// 四段（char/melee/ranged/skill）窄模板覆盖数（编译时各段实配长度）：
    /// 结构指纹按此界定「窄模板区 / 通用溢出区」（见 `structural_fingerprint`）。
    pub mod_narrow_counts: [usize; 4],
}

impl BuildPlan {
    /// 装配实例 → 编译产物。`ctx` 的实例集与键集在编译期快照，
    /// 求值期实例键值可变（条件改写 / attr 表达式），键集结构不变。
    pub fn compile(ctx: &BuildContext<'_>) -> Self {
        use super::panel::{
            compile_finalize, compile_panel_segment, effective_target, panel_exists,
        };
        use super::recipe::RecipeBuilder;
        use crate::context::WeaponRef;

        let mut comp = Compiler::new(ctx);
        comp.compile_static_pools();
        let mut b = RecipeBuilder::new();
        let base_outputs = super::recipes::compile_base_segment(&mut comp, ctx, &mut b);

        // 面板段：近战/远程恒编译（空武器出零面板，与 v1 同）；同律仅装配时；
        // 继承型同律不单独编译（面板解析为被继承武器，与 v1 面板计算入口一致）。
        let mut melee_slots = None;
        let mut ranged_slots = None;
        let mut skill_slots = None;
        let mut panels: Vec<(WeaponRef, Vec<(u32, u32)>)> = Vec::new();
        if panel_exists(ctx, WeaponRef::Melee) {
            let slots = compile_panel_segment(&mut comp, ctx, &mut b, WeaponRef::Melee);
            panels.push((WeaponRef::Melee, slots.outputs.clone()));
            melee_slots = Some(slots);
        }
        if panel_exists(ctx, WeaponRef::Ranged) {
            let slots = compile_panel_segment(&mut comp, ctx, &mut b, WeaponRef::Ranged);
            panels.push((WeaponRef::Ranged, slots.outputs.clone()));
            ranged_slots = Some(slots);
        }
        if ctx.skill_weapon.is_some() {
            let target = effective_target(ctx, WeaponRef::Skill);
            if target == WeaponRef::Skill && panel_exists(ctx, WeaponRef::Skill) {
                let slots = compile_panel_segment(&mut comp, ctx, &mut b, WeaponRef::Skill);
                panels.push((WeaponRef::Skill, slots.outputs.clone()));
                skill_slots = Some(slots);
            }
        }

        // finalize 段：充盈/召唤物转化跨面板引用已算槽位
        let (char_outputs, fullness_total) = compile_finalize(
            &mut comp,
            ctx,
            &mut b,
            &base_outputs,
            melee_slots.as_ref(),
            ranged_slots.as_ref(),
            skill_slots.as_ref(),
        );
        // 统一 recipe 的输出键集 = 角色终态 ∪ 各面板（同一槽位文件内的并集；
        // 输出边界按各自键集读取，这里并集仅为 Recipe.outputs 占位）
        let mut outputs = char_outputs.clone();
        for (_, panel_outputs) in &panels {
            outputs.extend(panel_outputs.iter().copied());
        }
        let recipe = b.finish(outputs);
        let element = ctx.char.element.clone();

        let mut mods = Vec::new();
        // 通用溢出槽占位（键集后填）：逐段插在段尾，与「探针 MOD 尾部追加」的扫描序一致——
        // 折叠按贡献者登记序（= v1 装配扫描序），探针追加落在段尾与 v1 全量重扫逐位等价。
        let mut push_mods = |comp: &mut Compiler<'_, '_>,
                             section: u8,
                             list: &[crate::models::LeveledMod],
                             is_char_slot: bool,
                             overflow: bool| {
            let narrow = narrow_len(list);
            for (index, mod_) in list.iter().enumerate() {
                // 键集 = 编译时 props 键 ∪ condition_props 键（改写只在这两集合内增删）
                let mut names: Vec<&str> = mod_.props.keys().collect();
                for (key, _, _) in &mod_.condition_props {
                    if !names.contains(&key.as_str()) {
                        names.push(key);
                    }
                }
                if index >= narrow {
                    // 尾部探针实例：由通用溢出槽接管（不建窄模板——否则与通用槽双重计数）；
                    // 键仍须 intern 进键空间，查询展开才能引用其贡献。
                    for name in names {
                        comp.keys.intern(name);
                    }
                    for name in mod_.buff_props.keys() {
                        comp.keys.intern(name);
                    }
                    continue;
                }
                let bucket = scope_bucket(compile_scope(mod_.attr_type()));
                let is_series = is_char_slot && crate::attributes::is_element_series(&mod_.series);
                let keys = key_ops(comp, &element, names);
                let buff_names: Vec<&str> = mod_.buff_props.keys().collect();
                let buff_keys = key_ops(comp, &element, buff_names);
                mods.push(ModAccum {
                    section,
                    index: index as u16,
                    bucket,
                    is_series,
                    is_generic: false,
                    keys,
                    buff_keys,
                });
            }
            if overflow {
                // 槽位下标从窄模板边界起算（尾部探针标记实例不占窄模板——探针态首编译时
                // 通用槽正好接管探针位置，与稳态编译的槽位口径一致）。
                // 嵌套探针按实际溢出数扩容：`with_mod_probe` 嵌套回调逐层追加，
                // 固定槽数装不下的实例在模板外静默丢贡献——按编译时可见溢出配足槽位
                // （溢出即结构变化必重编译，槽位扩容不产生额外编译）。
                let section_probes = list.iter().skip(narrow).filter(|mod_| mod_.probe).count();
                let probe_slots = MOD_PROBE_SLOTS.max(section_probes);
                for slot in 0..probe_slots {
                    mods.push(ModAccum {
                        section,
                        index: (narrow + slot) as u16,
                        bucket: None,
                        is_series: false,
                        is_generic: true,
                        keys: Vec::new(),
                        buff_keys: Vec::new(),
                    });
                }
            }
        };
        push_mods(&mut comp, 0, &ctx.char_mods, true, true);
        push_mods(&mut comp, 1, &ctx.melee_mods, false, true);
        push_mods(&mut comp, 2, &ctx.ranged_mods, false, true);
        push_mods(&mut comp, 3, &ctx.skill_mods, false, true);
        if let Some(mod_) = &ctx.aura_mod {
            push_mods(&mut comp, 4, std::slice::from_ref(mod_), false, false);
        }

        // 参与判定（active / in_plain_slot / 非字段条件）含运行时成分（`buff_active` 翻转、
        // 复合 BUFF 的 props 从空变非空），不能编译期过滤——全部实例进模板，摊派时逐实例现判。
        // BUFF 枚举与结构指纹同口径（`take_while` 截断在探针哨兵前）：
        // 模板内容必须是指纹的纯函数——指纹排除探针而编译包含探针时，探针态编译会把
        // 空探针烙成键并集为空的普通模板、预留探针槽错位一位，同指纹的共享缓存条目
        // 被先到的探针态编译毒化，后续真探针落在空模板位贡献静默归零。
        let mut buffs = Vec::new();
        let assembled = assembled_buff_count(ctx);
        for (index, buff) in ctx.buffs.iter().take(assembled).enumerate() {
            // 键集 = 编译时 props 键 ∪ attr 表达式写入键（`apply_buff_attr` 只覆盖表达式已声明键；
            // 字符串表达式在 `update_properties` 不物化，初始 props 不含这些键，必须显式并入）
            let mut names: Vec<&str> = buff.props.keys().collect();
            for (key, _) in buff.attr_expressions.iter() {
                if !names.contains(&key.as_str()) {
                    names.push(key);
                }
            }
            let keys = key_ops(&mut comp, &element, names);
            buffs.push(BuffAccum {
                index: index as u16,
                keys,
                is_probe: false,
            });
        }

        // 探针槽：`with_buff_probe` 的临时 BUFF 在装配序尾部追加/弹出，实例数随探针变化——
        // 若按真实实例编译，每次探针都改变结构指纹触发全量重编译（autogear 实测 270ms/566ms）。
        // 解决方案：预留固定数量的合成探针实例模板，键集 = 编译完成的完整键空间
        // （键空间外的键不被任何 recipe/列查询引用，语义惰性，无需覆盖），
        // 运行时探针 BUFF 落入槽位按模板逐键同步；槽位空转时全部键 None，零贡献。
        // 探针数量超过槽位数（嵌套探针）为未支持场景——同步层照常按键集闭集扫描，
        // 溢出实例的键不在模板内自然归零，与 v1 全量重扫口径在此场景的分歧属可接受边角。
        let probe_start = buffs.len();
        // 探针槽 / 通用溢出槽共用一份键空间序键操作表（pos = 键 id）：
        // 逐槽克隆是编译期最大的分配热点（每槽 keyspace×2 份 KeyOps），
        // 表内容逐槽逐字节相同——模板槽 keys 留空，同步/折叠按 generic 标记取共享表。
        let probe_keys = key_ops_by_id(&mut comp, &element);
        for slot in 0..PROBE_SLOTS {
            buffs.push(BuffAccum {
                index: (probe_start + slot) as u16,
                keys: Vec::new(),
                is_probe: true,
            });
        }
        // 通用溢出槽键集 = 完整键空间（与 BUFF 探针槽同口径）：MOD 追加探针不改结构指纹，
        // 模板按 live props 稀疏同步；键空间外的键语义惰性（recipe 不引用）。
        // 模板 keys 留空：同步/折叠共享 plan 级键空间序表。

        // 折叠键 → 源原键 id 集（原键名字节序）：折叠恒等以外的唯一多源是
        // `自属性追伤` → 角色元素分量。逐键 intern 期已闭合键空间，这里只读不回写。
        let keyspace_len = comp.keys.len() as u32;
        let mut fold_sources: Vec<Vec<u32>> = vec![Vec::new(); keyspace_len as usize];
        let mut raw_ids: Vec<u32> = (0..keyspace_len).collect();
        raw_ids.sort_by(|a, b| comp.keys.name(*a).cmp(comp.keys.name(*b)));
        for raw in raw_ids {
            let folded = comp.keys.name(raw);
            let folded = fold_key(folded, &element);
            if folded == LEGACY_KEY || folded == COUNT_KEY {
                continue;
            }
            if let Some(folded_id) = comp.keys.get(folded) {
                fold_sources[folded_id as usize].push(raw);
            }
        }
        let static_adds = comp.static_adds().to_vec();
        // 贡献者表：按累积扫描序（MOD 模板序 → BUFF 模板序）登记每个 (列, 键) 的贡献者。
        // 加算池：MOD props → ModsAll + 分桶（折叠键）；buff_props → ModsBuff（折叠键）；
        //         BUFF props → Buffs（折叠键）。乘法/递减：MOD+BUFF 同列同扫序（原键）。
        //         系列列：仅角色槽系列 MOD（原键）。
        let keyspace = comp.keys.len() as usize;
        let width = super::cols::TOTAL_COLS * keyspace;
        let mut contrib: Vec<ContribEntry> = Vec::new();
        contrib.resize_with(width, ContribEntry::default);
        let mut register = |col: u16, key: u32, instance: u32, pos: u32| {
            contrib[col as usize * keyspace + key as usize]
                .refs
                .push(ContribRef { instance, pos });
        };
        // 通用溢出槽逐列登记（每列一份实例序列表，折叠时与逐键 refs 合并行走）：
        // 参与列 = ModsAll / ModsBuff / 全部分桶 / 系列 / 乘法全量与分桶 / 递减。
        let generic_instance_cols: &[usize] = &[
            AddCol::ModsAll as usize,
            AddCol::ModsBuff as usize,
            AddCol::ModsScope0 as usize,
            AddCol::ModsScope1 as usize,
            AddCol::ModsScope2 as usize,
            AddCol::ModsScope3 as usize,
            AddCol::ModsScope4 as usize,
            AddCol::Series as usize,
            MUL_OFFSET + MulCol::ModsAll as usize,
            MUL_OFFSET + MulCol::ModsScope0 as usize,
            MUL_OFFSET + MulCol::ModsScope1 as usize,
            MUL_OFFSET + MulCol::ModsScope2 as usize,
            MUL_OFFSET + MulCol::ModsScope3 as usize,
            MUL_OFFSET + MulCol::ModsScope4 as usize,
            RED_OFFSET,
        ];
        let mut col_generics: Vec<Vec<u32>> = vec![Vec::new(); super::cols::TOTAL_COLS];
        for (mod_idx, mac) in mods.iter().enumerate() {
            let instance = mod_idx as u32;
            let bucket_col = mac.bucket.map(|b| (AddCol::ModsScope0 as u16) + b as u16);
            let mul_bucket = mac
                .bucket
                .map(|b| (MUL_OFFSET + MulCol::ModsScope0 as usize + b) as u16);
            if mac.is_generic {
                for col in generic_instance_cols {
                    col_generics[*col].push(instance);
                }
                continue;
            }
            for (pos, ops) in mac.keys.iter().enumerate() {
                let pos = pos as u32;
                if ops.folded != NO_FOLD {
                    register(AddCol::ModsAll as u16, ops.folded, instance, pos);
                    if let Some(col) = bucket_col {
                        register(col, ops.folded, instance, pos);
                    }
                }
                register(
                    (MUL_OFFSET + MulCol::ModsAll as usize) as u16,
                    ops.raw,
                    instance,
                    pos,
                );
                if let Some(col) = mul_bucket {
                    register(col, ops.raw, instance, pos);
                }
                register(RED_OFFSET as u16, ops.raw, instance, pos);
                if mac.is_series {
                    register(AddCol::Series as u16, ops.raw, instance, pos);
                }
            }
            for (pos, ops) in mac.buff_keys.iter().enumerate() {
                if ops.folded != NO_FOLD {
                    // buff_keys 与 keys 的 pos 空间不同：高位置位区分（同步时按位解析）
                    register(
                        AddCol::ModsBuff as u16,
                        ops.folded,
                        instance,
                        pos as u32 | CONTRIB_BUFF_PROPS,
                    );
                }
            }
        }
        for (buff_idx, bac) in buffs.iter().enumerate() {
            let instance = (mods.len() + buff_idx) as u32;
            if bac.is_probe {
                // 探针槽键集 = 完整键空间：与 MOD 通用槽同口径走逐列登记表，
                // 避免逐键登记的贡献者表膨胀；折叠时按键 id 寻址 + fold_sources 保序。
                col_generics[AddCol::Buffs as usize].push(instance);
                col_generics[MUL_OFFSET + MulCol::Buffs as usize].push(instance);
                col_generics[RED_OFFSET].push(instance);
                continue;
            }
            for (pos, ops) in bac.keys.iter().enumerate() {
                let pos = pos as u32;
                if ops.folded != NO_FOLD {
                    register(AddCol::Buffs as u16, ops.folded, instance, pos);
                }
                register(
                    (MUL_OFFSET + MulCol::Buffs as usize) as u16,
                    ops.raw,
                    instance,
                    pos,
                );
                register(RED_OFFSET as u16, ops.raw, instance, pos);
            }
        }
        Self {
            keys: comp.keys,
            static_adds,
            mods,
            buffs,
            contrib,
            col_generics,
            fold_sources,
            keyspace_ops: probe_keys,
            recipe,
            base_outputs,
            char_outputs,
            fullness_total,
            panels,
            mod_narrow_counts: [
                narrow_len(&ctx.char_mods),
                narrow_len(&ctx.melee_mods),
                narrow_len(&ctx.ranged_mods),
                narrow_len(&ctx.skill_mods),
            ],
        }
    }

    /// 单 pass 求值（测试/基准便利口）：临时状态全量同步后合成输出。
    /// 生产路径走 `V2Cache` 持有的长期 [`PlanState`]（跨 pass 增量同步）。
    pub fn eval(&self, ctx: &BuildContext<'_>) -> PlanOutput {
        let mut state = self.new_state(ctx);
        let slots = self.eval_slots(&mut state).to_vec();
        let mut char_attrs = self.read_outputs(&self.char_outputs, &slots);
        crate::attributes::apply_skill_attr_caps(&mut char_attrs);
        let base_attrs = self.read_outputs(&self.base_outputs, &slots);
        let panels = self
            .panels
            .iter()
            .map(|(target, outputs)| (*target, self.read_outputs(outputs, &slots)))
            .collect();
        PlanOutput {
            char_attrs,
            base_attrs,
            panels,
        }
    }
}

impl PlanState {
    /// 寄存器文件（最近一次 `eval_slots` 的合成输出）。
    pub fn slots(&self) -> &[f64] {
        &self.slots
    }
}

impl crate::context::V2Cache {
    /// 测试诊断用：逐 MOD 实例写入状态。
    #[cfg(test)]
    pub(crate) fn state_mods(&self) -> &[ModState] {
        &self.state.mods
    }
}

impl BuildPlan {
    /// 新建求值状态：列按静态初值分配，逐实例写入值经首趟 `sync` 从 live props 写入。
    pub fn new_state(&self, ctx: &BuildContext<'_>) -> PlanState {
        let keyspace = self.keys.len();
        let mut state = PlanState {
            cols: Cols::new(self.keys.len(), &self.static_adds),
            mods: self
                .mods
                .iter()
                .map(|mac| {
                    // 通用槽 keys 留空共享 keyspace_ops：写入位按键空间满宽分配
                    let width = if mac.is_generic {
                        keyspace
                    } else {
                        mac.keys.len()
                    };
                    let buff_width = if mac.is_generic {
                        keyspace
                    } else {
                        mac.buff_keys.len()
                    };
                    ModState {
                        props: vec![None; width],
                        buff_props: vec![None; buff_width],
                        bucket: mac.bucket,
                        is_series: mac.is_series,
                        written: Vec::new(),
                        buff_written: Vec::new(),
                    }
                })
                .collect(),
            buffs: self
                .buffs
                .iter()
                .map(|bac| {
                    let width = if bac.is_probe {
                        keyspace
                    } else {
                        bac.keys.len()
                    };
                    BuffState {
                        props: vec![None; width],
                        participating: false,
                        written: Vec::new(),
                    }
                })
                .collect(),
            slots: Vec::new(),
        };
        self.sync(ctx, &mut state);
        state
    }

    /// 增量同步：逐实例对照写入值与 live props，差异键触发受影响 (列, 键) 的重折叠。
    /// 初始写入与逐 pass 收敛共用同一入口（写入值初值全 `None`，首趟自然全写入）；
    /// 重折叠与写入历史无关（对当前值的规范序折叠），无需区分全量/增量。
    pub fn sync(&self, ctx: &BuildContext<'_>, state: &mut PlanState) {
        for mod_pos in 0..self.mods.len() {
            self.sync_mod(ctx, state, mod_pos);
        }
        for buff_pos in 0..self.buffs.len() {
            self.sync_buff(ctx, state, buff_pos);
        }
    }

    fn sync_mod(&self, ctx: &BuildContext<'_>, state: &mut PlanState, mod_pos: usize) {
        let mac = &self.mods[mod_pos];
        let live = mod_at(ctx, mac.section, mac.index);
        let width = self.keys.len() as usize;
        if mac.is_generic {
            self.sync_generic_mod(state, mod_pos, live, width);
            return;
        }
        for pos in 0..mac.keys.len() {
            let ops = mac.keys[pos];
            let name = self.keys.name(ops.raw);
            let live_value = live.and_then(|mod_| mod_.props.get(name).copied());
            if state.mods[mod_pos].props[pos] == live_value {
                continue;
            }
            state.mods[mod_pos].props[pos] = live_value;
            if ops.folded != NO_FOLD {
                self.recompute_key(state, AddCol::ModsAll as u16, ops.folded, width);
                if let Some(bucket) = mac.bucket {
                    self.recompute_key(
                        state,
                        (AddCol::ModsScope0 as u16) + bucket as u16,
                        ops.folded,
                        width,
                    );
                }
            }
            self.recompute_key(
                state,
                (MUL_OFFSET + MulCol::ModsAll as usize) as u16,
                ops.raw,
                width,
            );
            if let Some(bucket) = mac.bucket {
                self.recompute_key(
                    state,
                    (MUL_OFFSET + MulCol::ModsScope0 as usize + bucket) as u16,
                    ops.raw,
                    width,
                );
            }
            self.recompute_key(state, RED_OFFSET as u16, ops.raw, width);
            if mac.is_series {
                self.recompute_key(state, AddCol::Series as u16, ops.raw, width);
            }
        }
        for pos in 0..mac.buff_keys.len() {
            let ops = mac.buff_keys[pos];
            let name = self.keys.name(ops.raw);
            let live_value = live.and_then(|mod_| mod_.buff_props.get(name).copied());
            if state.mods[mod_pos].buff_props[pos] == live_value {
                continue;
            }
            state.mods[mod_pos].buff_props[pos] = live_value;
            if ops.folded != NO_FOLD {
                self.recompute_key(state, AddCol::ModsBuff as u16, ops.folded, width);
            }
        }
    }

    /// 通用溢出槽稀疏同步（探针键集 = 完整键空间，pos = 键 id；与 BUFF 探针同构）。
    /// 分桶 / 系列归属按 live 实例运行时判定：翻转时对全部历史写入键在所涉桶列
    /// 重折叠——重折叠对当前值规范序重放，多算（无关桶列）无害只费工。
    fn sync_generic_mod(
        &self,
        state: &mut PlanState,
        mod_pos: usize,
        live: Option<&crate::models::LeveledMod>,
        width: usize,
    ) {
        let live_bucket = live.and_then(|mod_| scope_bucket(compile_scope(mod_.attr_type())));
        let live_series =
            live.is_some_and(|mod_| crate::attributes::is_element_series(&mod_.series));
        let flags_changed = state.mods[mod_pos].bucket != live_bucket
            || state.mods[mod_pos].is_series != live_series;
        if flags_changed {
            state.mods[mod_pos].bucket = live_bucket;
            state.mods[mod_pos].is_series = live_series;
        }
        let mut seen: Vec<u32> = Vec::new();
        if let Some(mod_) = live {
            for (name, value) in &mod_.props {
                let Some(id) = self.keys.get(name) else {
                    continue;
                };
                seen.push(id);
                if state.mods[mod_pos]
                    .props
                    .get(id as usize)
                    .copied()
                    .flatten()
                    == Some(*value)
                    && !flags_changed
                {
                    continue;
                }
                state.mods[mod_pos].props[id as usize] = Some(*value);
                let ops = self.keyspace_ops[id as usize];
                if ops.folded != NO_FOLD {
                    self.recompute_key(state, AddCol::ModsAll as u16, ops.folded, width);
                    for bucket in 0..5 {
                        self.recompute_key(
                            state,
                            (AddCol::ModsScope0 as u16) + bucket as u16,
                            ops.folded,
                            width,
                        );
                    }
                }
                self.recompute_key(
                    state,
                    (MUL_OFFSET + MulCol::ModsAll as usize) as u16,
                    ops.raw,
                    width,
                );
                for bucket in 0..5 {
                    self.recompute_key(
                        state,
                        (MUL_OFFSET + MulCol::ModsScope0 as usize + bucket) as u16,
                        ops.raw,
                        width,
                    );
                }
                self.recompute_key(state, RED_OFFSET as u16, ops.raw, width);
                self.recompute_key(state, AddCol::Series as u16, ops.raw, width);
            }
        }
        // 历史写入位：本轮未出现的键归零（探针弹出 / 翻转清理；翻转时桶列已随上方分支重算）；
        // 清理后写入位集恒等于本轮 seen（在 written 的 seen 键不重复登记，否则逐 pass 翻倍）。
        let mut remaining = Vec::new();
        let written = std::mem::take(&mut state.mods[mod_pos].written);
        for pos in written.iter().copied() {
            if seen.contains(&pos) {
                continue;
            }
            if state.mods[mod_pos].props[pos as usize].take().is_some() {
                let ops = self.keyspace_ops[pos as usize];
                if ops.folded != NO_FOLD {
                    self.recompute_key(state, AddCol::ModsAll as u16, ops.folded, width);
                    for bucket in 0..5 {
                        self.recompute_key(
                            state,
                            (AddCol::ModsScope0 as u16) + bucket as u16,
                            ops.folded,
                            width,
                        );
                    }
                }
                self.recompute_key(
                    state,
                    (MUL_OFFSET + MulCol::ModsAll as usize) as u16,
                    ops.raw,
                    width,
                );
                for bucket in 0..5 {
                    self.recompute_key(
                        state,
                        (MUL_OFFSET + MulCol::ModsScope0 as usize + bucket) as u16,
                        ops.raw,
                        width,
                    );
                }
                self.recompute_key(state, RED_OFFSET as u16, ops.raw, width);
                self.recompute_key(state, AddCol::Series as u16, ops.raw, width);
            }
        }
        for pos in seen {
            remaining.push(pos);
        }
        state.mods[mod_pos].written = remaining;
        // buff_props（`@` 层）：同稀疏口径，只进 ModsBuff 列
        let mut buff_seen: Vec<u32> = Vec::new();
        if let Some(mod_) = live {
            for (name, value) in &mod_.buff_props {
                let Some(id) = self.keys.get(name) else {
                    continue;
                };
                buff_seen.push(id);
                if state.mods[mod_pos]
                    .buff_props
                    .get(id as usize)
                    .copied()
                    .flatten()
                    == Some(*value)
                {
                    continue;
                }
                state.mods[mod_pos].buff_props[id as usize] = Some(*value);
                let ops = self.keyspace_ops[id as usize];
                if ops.folded != NO_FOLD {
                    self.recompute_key(state, AddCol::ModsBuff as u16, ops.folded, width);
                }
            }
        }
        let mut buff_remaining = Vec::new();
        let buff_written = std::mem::take(&mut state.mods[mod_pos].buff_written);
        for pos in buff_written.iter().copied() {
            if buff_seen.contains(&pos) {
                continue;
            }
            if state.mods[mod_pos].buff_props[pos as usize]
                .take()
                .is_some()
            {
                let ops = self.keyspace_ops[pos as usize];
                if ops.folded != NO_FOLD {
                    self.recompute_key(state, AddCol::ModsBuff as u16, ops.folded, width);
                }
            }
        }
        for pos in buff_seen {
            buff_remaining.push(pos);
        }
        state.mods[mod_pos].buff_written = buff_remaining;
    }

    fn sync_buff(&self, ctx: &BuildContext<'_>, state: &mut PlanState, buff_pos: usize) {
        let bac = &self.buffs[buff_pos];
        let width = self.keys.len() as usize;
        let buff = ctx.buffs.get(bac.index as usize);
        // v1 `build_source_table` 的 BUFF 参与门槛逐字（active + 普通槽位 + 非字段条件）
        let participating = match buff {
            Some(buff) => {
                let active = ctx
                    .buff_active
                    .get(bac.index as usize)
                    .copied()
                    .unwrap_or(true);
                let plain = buff.code.is_none() || !buff.props.is_empty();
                active && plain && !buff.is_field_conditional()
            }
            None => false,
        };
        // 参与态翻转（探针排除 → 回滚复参与）必须强制重折叠：
        // 排除期写入被冻结在 state（`contrib_value` 忽略非参与实例），恢复后
        // stored 与 live 逐位相同的键会被增量同步跳过——残留排除期的折叠缺失。
        let participation_flipped = state.buffs[buff_pos].participating != participating;
        state.buffs[buff_pos].participating = participating;
        if bac.is_probe {
            self.sync_probe_buff(ctx, state, buff_pos, buff.filter(|_| participating));
            return;
        }
        for pos in 0..bac.keys.len() {
            let ops = bac.keys[pos];
            let name = self.keys.name(ops.raw);
            let live_value = if participating {
                buff.and_then(|buff| buff.props.get(name).copied())
            } else {
                None
            };
            if !participation_flipped && state.buffs[buff_pos].props[pos] == live_value {
                continue;
            }
            state.buffs[buff_pos].props[pos] = live_value;
            self.recompute_probe_key(state, bac, pos, width);
        }
    }

    /// 探针槽稀疏同步：探针键集 = 完整键空间（pos = 键 id），逐键归并是每 pass 数千次
    /// 查找的纯浪费（探针 props 只有几条键）。改为扫 live props + 历史写入位：
    /// live 键直接以键 id 定位写入；历史写入位对照清理消失键。重折叠按当前值规范序，
    /// 与写入顺序无关——扫描序差异不影响位级结果。
    fn sync_probe_buff(
        &self,
        _ctx: &BuildContext<'_>,
        state: &mut PlanState,
        buff_pos: usize,
        live: Option<&crate::models::LeveledBuff>,
    ) {
        let width = self.keys.len() as usize;
        let mut seen: Vec<u32> = Vec::new();
        if let Some(buff) = live {
            for (name, value) in &buff.props {
                let Some(id) = self.keys.get(name) else {
                    // 键空间外的键不被任何 recipe/列引用，语义惰性（recipe 读的键必然
                    // 已在编译期 intern）——跳过与 v1 全量扫描的结果一致。
                    continue;
                };
                let pos = id as usize;
                seen.push(id);
                if state.buffs[buff_pos].props.get(pos).copied().flatten() == Some(*value) {
                    continue;
                }
                state.buffs[buff_pos].props[pos] = Some(*value);
                self.recompute_probe_key(state, &self.buffs[buff_pos], pos, width);
            }
        }
        // 历史写入位：本轮未出现的键归零（含探针弹出/失效整组清理）；
        // 清理后写入位集恒等于本轮 seen（不重复登记在 written 的 seen 键）。
        let mut remaining = Vec::new();
        let written = std::mem::take(&mut state.buffs[buff_pos].written);
        for pos in written.iter().copied() {
            if seen.contains(&pos) {
                continue;
            }
            if state.buffs[buff_pos].props[pos as usize].take().is_some() {
                self.recompute_probe_key(state, &self.buffs[buff_pos], pos as usize, width);
            }
        }
        for pos in seen {
            remaining.push(pos);
        }
        state.buffs[buff_pos].written = remaining;
    }

    /// 探针/普通 BUFF 的单键重折叠派发：折叠键进加算池，原键进乘法/递减链。
    /// `pos` 既是模板键下标（普通 BUFF），也兼作键 id（探针槽键集 = 键空间序，
    /// 模板 keys 留空、键操作取共享 keyspace_ops 表）。
    fn recompute_probe_key(
        &self,
        state: &mut PlanState,
        bac: &BuffAccum,
        pos: usize,
        width: usize,
    ) {
        self.recompute_buff_key_ops(state, bac.is_probe, &bac.keys, pos, width);
    }

    /// 单键重折叠的键操作解析与执行（`is_probe`/`keys` 分解形态——
    /// 调用方无需克隆整个模板即可复用同一折叠纪律）。
    fn recompute_buff_key_ops(
        &self,
        state: &mut PlanState,
        is_probe: bool,
        keys: &[KeyOps],
        pos: usize,
        width: usize,
    ) {
        let ops = if is_probe {
            self.keyspace_ops[pos]
        } else {
            keys[pos]
        };
        if ops.folded != NO_FOLD {
            self.recompute_key(state, AddCol::Buffs as u16, ops.folded, width);
        }
        self.recompute_key(
            state,
            (MUL_OFFSET + MulCol::Buffs as usize) as u16,
            ops.raw,
            width,
        );
        self.recompute_key(state, RED_OFFSET as u16, ops.raw, width);
    }

    /// 收敛反馈写态直写（endgame）：写者层对写态槽的单键写入。
    /// 重折叠集合与 sync 同键变更的分支逐字同构；差异仅在写入值来源
    /// （写者求值结果而非 live props）。
    /// 通用槽不登记 `written`：写回 live 后的首次 sync 自然收编（收敛键进 live props），
    /// 中途废弃（回退 v1）的恢复走 `new_state` 全量重建，不依赖 written 清理。
    pub(crate) fn write_mod_prop(
        &self,
        state: &mut PlanState,
        mod_pos: usize,
        pos: usize,
        value: Option<f64>,
    ) {
        let mac = &self.mods[mod_pos];
        let width = self.keys.len() as usize;
        if mac.is_generic {
            if state.mods[mod_pos].props[pos] == value {
                return;
            }
            state.mods[mod_pos].props[pos] = value;
            // 通用槽稀疏同步的清理面依赖 written 登记表：收敛写入绕过登记会让
            // 探针回滚（live 内容消失）后写态残留成幽灵贡献——写入即登记，
            // 下次 sync 的清理扫描按 live 对照回收（与 sync 自身写入的登记口径一致）。
            if value.is_some() && !state.mods[mod_pos].written.contains(&(pos as u32)) {
                state.mods[mod_pos].written.push(pos as u32);
            }
            let ops = self.keyspace_ops[pos];
            if ops.folded != NO_FOLD {
                self.recompute_key(state, AddCol::ModsAll as u16, ops.folded, width);
                for bucket in 0..5 {
                    self.recompute_key(
                        state,
                        (AddCol::ModsScope0 as u16) + bucket as u16,
                        ops.folded,
                        width,
                    );
                }
            }
            self.recompute_key(
                state,
                (MUL_OFFSET + MulCol::ModsAll as usize) as u16,
                ops.raw,
                width,
            );
            for bucket in 0..5 {
                self.recompute_key(
                    state,
                    (MUL_OFFSET + MulCol::ModsScope0 as usize + bucket) as u16,
                    ops.raw,
                    width,
                );
            }
            self.recompute_key(state, RED_OFFSET as u16, ops.raw, width);
            self.recompute_key(state, AddCol::Series as u16, ops.raw, width);
            return;
        }
        if state.mods[mod_pos].props[pos] == value {
            return;
        }
        state.mods[mod_pos].props[pos] = value;
        let ops = mac.keys[pos];
        if ops.folded != NO_FOLD {
            self.recompute_key(state, AddCol::ModsAll as u16, ops.folded, width);
            if let Some(bucket) = mac.bucket {
                self.recompute_key(
                    state,
                    (AddCol::ModsScope0 as u16) + bucket as u16,
                    ops.folded,
                    width,
                );
            }
        }
        self.recompute_key(
            state,
            (MUL_OFFSET + MulCol::ModsAll as usize) as u16,
            ops.raw,
            width,
        );
        if let Some(bucket) = mac.bucket {
            self.recompute_key(
                state,
                (MUL_OFFSET + MulCol::ModsScope0 as usize + bucket) as u16,
                ops.raw,
                width,
            );
        }
        self.recompute_key(state, RED_OFFSET as u16, ops.raw, width);
        if mac.is_series {
            self.recompute_key(state, AddCol::Series as u16, ops.raw, width);
        }
    }

    /// 收敛反馈写态直写（BUFF）：与 `recompute_probe_key` 的重折叠集合逐字同构。
    pub(crate) fn write_buff_prop(
        &self,
        state: &mut PlanState,
        buff_pos: usize,
        pos: usize,
        value: Option<f64>,
    ) {
        let width = self.keys.len() as usize;
        if state.buffs[buff_pos].props[pos] == value {
            return;
        }
        state.buffs[buff_pos].props[pos] = value;
        // 探针槽同 MOD 通用槽的登记表纪律（见 write_mod_prop）：写入即登记，
        // 探针回滚后的 sync 清理扫描才能回收写态残留。
        if self.buffs[buff_pos].is_probe
            && value.is_some()
            && !state.buffs[buff_pos].written.contains(&(pos as u32))
        {
            state.buffs[buff_pos].written.push(pos as u32);
        }
        let bac = &self.buffs[buff_pos];
        self.recompute_buff_key_ops(state, bac.is_probe, &bac.keys, pos, width);
    }

    /// `(段, 槽内下标)` → plan.mods 序位（窄模板与通用溢出槽同表查找）。
    pub(crate) fn mod_pos_of(&self, section: u8, index: u16) -> Option<usize> {
        self.mods
            .iter()
            .position(|mac| mac.section == section && mac.index == index)
    }

    /// 通用溢出槽标记（写入 pos 语义分派用）。
    pub(crate) fn mod_is_generic(&self, mod_pos: usize) -> bool {
        self.mods[mod_pos].is_generic
    }

    /// BUFF 探针槽标记（写入 pos 语义分派用）。
    pub(crate) fn buff_is_probe(&self, buff_pos: usize) -> bool {
        self.buffs[buff_pos].is_probe
    }

    /// `(列, 键)` 重折叠：静态列初值起步，按贡献者表序（= v1 accumulate 扫描序）
    /// 对当前写入值左折叠。乘法链初值 1（初值含在列初值里，静态段无乘法写入——
    /// 链初值即 `cols.base` 快照值）。
    /// 逐键 refs 与逐列通用槽实例按实例序合并行走：折叠序 = v1 装配扫描序，
    /// 与写入历史无关（位级安全的根本保证）。
    fn recompute_key(&self, state: &mut PlanState, col: u16, key: u32, width: usize) {
        let idx = col as usize * width + key as usize;
        let entry = &self.contrib[idx];
        let is_mul = (col as usize) >= MUL_OFFSET && (col as usize) < RED_OFFSET;
        let is_red = (col as usize) == RED_OFFSET;
        // 列初值：静态池合并值（加算）/ 1.0（乘法链）/ 0.0（递减链）——直接从 base 快照取
        let mut acc = state.cols.base_at(col, key);
        let mut refs = entry.refs.as_slice();
        let mut generics = self.col_generics[col as usize].as_slice();
        while !refs.is_empty() || !generics.is_empty() {
            let take_generic = match (refs.first(), generics.first()) {
                (Some(cref), Some(instance)) => cref.instance >= *instance,
                (None, Some(_)) => true,
                _ => false,
            };
            if take_generic {
                let instance = generics[0];
                generics = &generics[1..];
                self.fold_generic_into(state, instance, key, col, &mut acc);
            } else {
                let cref = refs[0];
                refs = &refs[1..];
                if let Some(value) = self.contrib_value(state, &cref) {
                    if is_red {
                        acc = 1.0 - (1.0 - acc) * (1.0 - value);
                    } else if is_mul {
                        acc *= 1.0 + value;
                    } else {
                        acc += value;
                    }
                }
            }
        }
        state.cols.set(col, key, acc);
    }

    /// 通用槽实例对 `(col, key)` 的全部贡献折叠进 `acc`：
    /// 分桶列按 live 桶门控、系列列要求 live 角色槽系列；加算折叠键按
    /// `fold_sources`（原键名字节序）逐源读取，乘法/递减/系列列按键 id 直读。
    fn fold_generic_into(
        &self,
        state: &PlanState,
        instance: u32,
        key: u32,
        col: u16,
        acc: &mut f64,
    ) {
        let col_idx = col as usize;
        let is_mul = col_idx >= MUL_OFFSET && col_idx < RED_OFFSET;
        let is_red = col_idx == RED_OFFSET;
        let instance = instance as usize;
        if instance < self.mods.len() {
            let mac = &self.mods[instance];
            let Some(mstate) = state.mods.get(instance) else {
                return;
            };
            let in_scope_col = (AddCol::ModsScope0 as usize..=AddCol::ModsScope4 as usize)
                .contains(&col_idx)
                || ((MUL_OFFSET + MulCol::ModsScope0 as usize)
                    ..=(MUL_OFFSET + MulCol::ModsScope4 as usize))
                    .contains(&col_idx);
            if in_scope_col {
                let col_bucket = if col_idx <= AddCol::ModsScope4 as usize {
                    col_idx - AddCol::ModsScope0 as usize
                } else {
                    col_idx - MUL_OFFSET - MulCol::ModsScope0 as usize
                };
                if mstate.bucket != Some(col_bucket) {
                    return;
                }
            }
            let is_series_col = col_idx == AddCol::Series as usize;
            if is_series_col && !(mac.section == 0 && mstate.is_series) {
                return;
            }
            let raw_keyed = is_mul || is_red || is_series_col;
            if raw_keyed {
                if let Some(Some(value)) = mstate.props.get(key as usize).copied() {
                    if is_red {
                        *acc = 1.0 - (1.0 - *acc) * (1.0 - value);
                    } else if is_mul {
                        *acc *= 1.0 + value;
                    } else {
                        *acc += value;
                    }
                }
                return;
            }
            let use_buff_props = col_idx == AddCol::ModsBuff as usize;
            for &source in &self.fold_sources[key as usize] {
                let written = if use_buff_props {
                    mstate.buff_props.get(source as usize).copied().flatten()
                } else {
                    mstate.props.get(source as usize).copied().flatten()
                };
                if let Some(value) = written {
                    *acc += value;
                }
            }
            return;
        }
        let Some(bstate) = state.buffs.get(instance - self.mods.len()) else {
            return;
        };
        if !bstate.participating {
            return;
        }
        if is_mul || is_red {
            if let Some(Some(value)) = bstate.props.get(key as usize).copied() {
                if is_red {
                    *acc = 1.0 - (1.0 - *acc) * (1.0 - value);
                } else {
                    *acc *= 1.0 + value;
                }
            }
            return;
        }
        for &source in &self.fold_sources[key as usize] {
            if let Some(value) = bstate.props.get(source as usize).copied().flatten() {
                *acc += value;
            }
        }
    }

    /// 贡献者当前写入值（`None` = 未写入/不参与，跳过——v1 `props.get` 缺键跳过逐字）。
    fn contrib_value(&self, state: &PlanState, cref: &ContribRef) -> Option<f64> {
        let instance = cref.instance as usize;
        let pos = (cref.pos & POS_MASK) as usize;
        if instance < self.mods.len() {
            let mstate = state.mods.get(instance)?;
            if cref.pos & CONTRIB_BUFF_PROPS != 0 {
                mstate.buff_props.get(pos).copied().flatten()
            } else {
                mstate.props.get(pos).copied().flatten()
            }
        } else {
            let bstate = state.buffs.get(instance - self.mods.len())?;
            if !bstate.participating {
                return None;
            }
            bstate.props.get(pos).copied().flatten()
        }
    }

    /// 分段求值：recipe 合成（列已同步）。输出留在 `slots` 供调用方按需读取。
    pub fn eval_slots<'s>(&self, state: &'s mut PlanState) -> &'s [f64] {
        let cols = &state.cols;
        state.slots.clear();
        state.slots.resize(self.recipe.slots as usize, 0.0);
        self.recipe.eval(cols, &mut state.slots);
        &state.slots
    }

    /// 按 `(key, slot)` 输出集从已求值 slots 读取 AttrMap（边界转换）。
    /// 输出键集在编译期已按字节序排序——直接有序构造，零二分。
    pub fn read_outputs(&self, outputs: &[(u32, u32)], slots: &[f64]) -> AttrMap {
        let entries: Vec<(&'static str, f64)> = outputs
            .iter()
            .map(|&(key, slot)| (self.keys.name(key), slots[slot as usize]))
            .collect();
        AttrMap::from_sorted_static(entries)
    }

    /// 槽位面板输出键集（按装配面板序解析有效槽位）。
    pub fn panel_outputs(&self, target: crate::context::WeaponRef) -> Option<&[(u32, u32)]> {
        self.panels
            .iter()
            .find(|(t, _)| *t == target)
            .map(|(_, outputs)| outputs.as_slice())
    }

    /// 装配结构指纹：plan 的编译输入中所有「装配期决定、求值期不变」的事实的哈希。
    /// 命中即复用编译产物；props 数值 / buff_active 翻转不在内（它们是求值期输入，模板已闭合）。
    pub fn fingerprint(ctx: &BuildContext<'_>, narrow_counts: Option<&[usize; 4]>) -> u64 {
        structural_fingerprint(ctx, narrow_counts)
    }

    /// 键集逃逸检测：通用溢出槽覆盖区的 live MOD 实例是否携带键空间外的键。
    /// 键空间外的键不被任何 recipe / 列查询引用（编译期未 intern），吸收会静默丢贡献——
    /// 逃逸时必须重编译（编译在探针态进行会 intern 探针键，重编译后逃逸消失）。
    pub fn key_escape(&self, ctx: &BuildContext<'_>) -> bool {
        let sections: [&[crate::models::LeveledMod]; 4] = [
            &ctx.char_mods,
            &ctx.melee_mods,
            &ctx.ranged_mods,
            &ctx.skill_mods,
        ];
        for (index, section) in sections.into_iter().enumerate() {
            for mod_ in section
                .iter()
                .skip(self.mod_narrow_counts[index].min(section.len()))
            {
                let mut escaped = mod_
                    .props
                    .keys()
                    .chain(mod_.buff_props.keys())
                    .any(|key| self.keys.get(key).is_none());
                if !escaped {
                    escaped = mod_
                        .condition_props
                        .iter()
                        .any(|(key, _, _)| self.keys.get(key.as_str()).is_none());
                }
                if escaped {
                    return true;
                }
            }
        }
        false
    }

    /// 键空间（边界转换读键名用）。
    pub fn keys(&self) -> &KeySpace {
        &self.keys
    }

    /// 输出槽位集的输入键闭集（keyspace id，排序去重）：
    /// 沿 recipe 算子依赖逆走（槽位 → 列单元），列单元展开到写入键
    /// （加算折叠列按 `fold_sources` 展开全部源原键，乘法/递减/系列列取原键自身）。
    /// 键级口径：静态池与动态实例共用键名空间，闭集包含静态键是正确保守
    /// （同键探针写入会改变该列单元值）。
    /// 同名键在角色/面板段各占独立槽位——直接以 `(key, slot)` 对定位，
    /// 不按 key 解析（角色段与面板段的依赖不同，取首匹配会丢边）。
    ///
    /// 用途：探针短路判据（探针写入键 ∩ 闭集 = ∅ ⇒ 目标值逐位不变）与
    /// P3 编译期 SCC 依赖分析的共用基座。
    pub fn input_closure(&self, outputs: &[(u32, u32)]) -> Vec<u32> {
        let words = self.keys.len().div_ceil(64);
        if words == 0 {
            return Vec::new();
        }
        // 单趟前向并集：算子按依赖序执行（读必在写后），逐写位并集即保守传递闭包。
        let mut slot_bits: Vec<Vec<u64>> = vec![vec![0u64; words]; self.recipe.slots as usize];
        for op in &self.recipe.ops {
            let (dst, reads, cells): (u32, &[u32], &[(u16, u32)]) = match *op {
                Op::Const { dst, .. } => (dst, &[], &[]),
                Op::Col { dst, col, key } => (dst, &[], &[(col, key)]),
                Op::Add { dst, a, b }
                | Op::Sub { dst, a, b }
                | Op::Mul { dst, a, b }
                | Op::Div { dst, a, b }
                | Op::Min { dst, a, b }
                | Op::Max { dst, a, b }
                | Op::DivZ { dst, a, b } => (dst, &[a, b], &[]),
                Op::Clamp { dst, a, .. }
                | Op::JsRound { dst, a }
                | Op::Round { dst, a }
                | Op::Round2 { dst, a }
                | Op::Round3 { dst, a }
                | Op::Floor { dst, a }
                | Op::Ceil { dst, a }
                | Op::Indicate { dst, a } => (dst, &[a], &[]),
                Op::GateMulAdd {
                    dst,
                    cond,
                    col,
                    key,
                } => (dst, &[cond], &[(col, key)]),
                Op::GateMulAdd2 {
                    dst,
                    cond,
                    col,
                    k1,
                    k2,
                } => (dst, &[cond], &[(col, k1), (col, k2)]),
            };
            let mut merged: Vec<u64> = Vec::new();
            for &read in reads {
                if slot_bits[read as usize].iter().any(|word| *word != 0) {
                    if merged.is_empty() {
                        merged = slot_bits[read as usize].clone();
                    } else {
                        for (word, bits) in merged.iter_mut().zip(&slot_bits[read as usize]) {
                            *word |= bits;
                        }
                    }
                }
            }
            for &(col, key) in cells {
                if merged.is_empty() {
                    merged = vec![0u64; words];
                }
                self.expand_cell_keys(col, key, &mut merged);
            }
            if merged.is_empty() {
                continue;
            }
            let dst_bits = &mut slot_bits[dst as usize];
            for (word, bits) in dst_bits.iter_mut().zip(&merged) {
                *word |= bits;
            }
        }
        // 根集合：输出槽位的依赖位集并集
        let mut roots: Vec<u64> = vec![0u64; words];
        for &(_, slot) in outputs {
            for (word, bits) in roots.iter_mut().zip(&slot_bits[slot as usize]) {
                *word |= bits;
            }
        }
        let mut result = Vec::new();
        for (index, word) in roots.iter().enumerate() {
            let mut bits = *word;
            while bits != 0 {
                let bit = bits.trailing_zeros();
                result.push(index as u32 * 64 + bit);
                bits &= bits - 1;
            }
        }
        result
    }

    /// 列单元的写入键展开：加算折叠列按 `fold_sources` 取全部源原键，
    /// 其余列（乘法/递减/系列/静态池）取键自身。
    fn expand_cell_keys(&self, col: u16, key: u32, out: &mut [u64]) {
        let col_idx = col as usize;
        let folded_additive = matches!(col_idx, x if x == AddCol::ModsBuff as usize
            || x == AddCol::Buffs as usize
            || x == AddCol::ModsAll as usize
            || (AddCol::ModsScope0 as usize..=AddCol::ModsScope4 as usize).contains(&x));
        let set_bit = |bits: &mut [u64], id: u32| {
            bits[id as usize / 64] |= 1u64 << (id % 64);
        };
        if folded_additive {
            if let Some(sources) = self.fold_sources.get(key as usize) {
                for &source in sources {
                    set_bit(out, source);
                }
            }
        } else {
            set_bit(out, key);
        }
    }
}

/// 统一求值输出：角色终态属性 + finalize 前属性 + 各武器面板。
pub struct PlanOutput {
    /// 角色属性（caps 后，充盈/召唤物 finalize 后；v1 `calculate_attributes` 口径）。
    pub char_attrs: AttrMap,
    /// 角色属性（finalize 前、未截断；`原*`/诊断口径）。
    pub base_attrs: AttrMap,
    /// 面板：`(有效槽位, 面板)`，继承解析后（继承型同律不单独出现）。
    pub panels: Vec<(crate::context::WeaponRef, AttrMap)>,
}

/// 键名集 → 键操作模板（字节序）。
fn key_ops(comp: &mut Compiler<'_, '_>, element: &str, names: Vec<&str>) -> Vec<KeyOps> {
    let mut sorted = names;
    sorted.sort();
    sorted.dedup();
    sorted
        .into_iter()
        .map(|name| {
            let raw = comp.keys.intern(name);
            let folded = chase_fold(comp, element, name);
            KeyOps {
                raw,
                folded: folded.unwrap_or(NO_FOLD),
            }
        })
        .collect()
}

/// 键空间序的键操作模板（探针 / 通用溢出槽专用）：
/// 稀疏同步以「pos = 键 id」寻址写入位与重折叠目标，键操作向量必须按 id 序
/// （`key_ops` 的字典序排序会破坏该映射——写入落位与折叠读取错位，探针贡献全灭）。
fn key_ops_by_id(comp: &mut Compiler<'_, '_>, element: &str) -> Vec<KeyOps> {
    (0..comp.keys.len() as u32)
        .map(|id| {
            let name = comp.keys.name(id);
            let folded = chase_fold(comp, element, name);
            KeyOps {
                raw: id,
                folded: folded.unwrap_or(NO_FOLD),
            }
        })
        .collect()
}

/// 追伤折叠：非追伤键原样；`追加伤害` / `追伤种类` 惰性（不入加算池）。
fn chase_fold(comp: &mut Compiler<'_, '_>, element: &str, key: &str) -> Option<u32> {
    let folded = fold_key(key, element);
    if folded == LEGACY_KEY || folded == COUNT_KEY {
        return None;
    }
    Some(comp.keys.intern(folded))
}

fn mod_at<'a>(
    ctx: &'a BuildContext<'_>,
    section: u8,
    index: u16,
) -> Option<&'a crate::models::LeveledMod> {
    let index = index as usize;
    match section {
        0 => ctx.char_mods.get(index),
        1 => ctx.melee_mods.get(index),
        2 => ctx.ranged_mods.get(index),
        3 => ctx.skill_mods.get(index),
        _ => ctx.aura_mod.as_ref().filter(|_| index == 0),
    }
}

/// 装配结构指纹（FNV-1a）：编译输入中全部装配期事实。
///
/// 口径边界：
/// - MOD/BUFF 只散列**键集结构**（id / attr_type / series / 键名集）——props 数值是求值期输入；
/// - 武器 / 角色散列烘焙进 recipe / 静态列初值的全部数值与枚举（基础值 / props / forge / 精通…）；
/// - `buff_active` 翻转、条件与 attr 表达式对 props 的改写不散列（模板与谓词都是运行时现判）。
/// 编译期窄模板覆盖数：实配长度扣除尾部连续探针标记实例
/// （首编译发生在探针态时，探针槽位由通用溢出模板接管——与后续稳态的指纹口径一致）。
fn narrow_len(section: &[crate::models::LeveledMod]) -> usize {
    section.len() - section.iter().rev().take_while(|mod_| mod_.probe).count()
}

/// 实例键并集的独立摘要：排序去重后逐键分块混合（与指纹主流同函数族、独立种子）。
/// 并集按设计不变式是实例级运行时恒定，可挂实例 `OnceLock` 首趟缓存。
fn union_digest_of<'k>(
    interned: impl Iterator<Item = &'k str>,
    owned: impl Iterator<Item = &'k str>,
) -> u64 {
    let mut keys: Vec<&'k str> = interned.collect();
    keys.extend(owned);
    keys.sort_unstable();
    keys.dedup();
    let mut h = 0x517cc1b727220a95u64;
    for key in keys {
        h = mix(h, key.as_bytes());
        h ^= key.len() as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    h
}

fn mix(h: u64, bytes: &[u8]) -> u64 {
    let mut h = h;
    {
        let mut chunks = bytes.chunks_exact(8);
        for chunk in &mut chunks {
            let word = u64::from_le_bytes(chunk.try_into().expect("chunks_exact(8)"));
            h ^= word;
            h = h.wrapping_mul(0x100000001b3);
        }
        let remainder = chunks.remainder();
        if !remainder.is_empty() {
            let mut tail = [0u8; 8];
            tail[..remainder.len()].copy_from_slice(remainder);
            h ^= u64::from_le_bytes(tail) ^ (remainder.len() as u64) << 56;
            h = h.wrapping_mul(0x100000001b3);
        }
    }
    h
}

fn structural_fingerprint(ctx: &BuildContext<'_>, narrow_counts: Option<&[usize; 4]>) -> u64 {
    fn mix(h: &mut u64, bytes: &[u8]) {
        let mut chunks = bytes.chunks_exact(8);
        for chunk in &mut chunks {
            let word = u64::from_le_bytes(chunk.try_into().expect("chunks_exact(8)"));
            *h ^= word;
            *h = h.wrapping_mul(0x100000001b3);
        }
        let remainder = chunks.remainder();
        if !remainder.is_empty() {
            let mut tail = [0u8; 8];
            tail[..remainder.len()].copy_from_slice(remainder);
            *h ^= u64::from_le_bytes(tail) ^ (remainder.len() as u64) << 56;
            *h = h.wrapping_mul(0x100000001b3);
        }
    }
    fn mix_u64(h: &mut u64, value: u64) {
        mix(h, &value.to_le_bytes());
    }
    fn mix_f64(h: &mut u64, value: f64) {
        mix_u64(h, value.to_bits());
    }
    fn mix_str(h: &mut u64, value: &str) {
        mix(h, value.as_bytes());
        mix_u64(h, value.len() as u64);
    }
    let mut h = 0xcbf29ce484222325u64;
    // 角色：元素（折叠口径）+ bonus 静态池 + 基础值 + 共鸣 + 魔灵 CD
    mix_str(&mut h, &ctx.char.element);
    for (key, value) in ctx.char.bonus.numeric_iter() {
        mix_str(&mut h, key);
        mix_f64(&mut h, value);
    }
    mix_f64(&mut h, ctx.char.base_attack);
    mix_f64(&mut h, ctx.char.base_hp);
    mix_f64(&mut h, ctx.char.base_shield);
    mix_f64(&mut h, ctx.char.base_defense);
    mix_f64(&mut h, ctx.char.base_sanity);
    mix_f64(&mut h, ctx.settings.resonance_gain);
    mix_f64(&mut h, ctx.pet_base_cd());
    // 武器（近战 / 远程）：静态池 props / buff_props + 基础值 + forge / 精通 / 伤害类型 / 前缀类别
    for weapon in [&ctx.melee_weapon, &ctx.ranged_weapon] {
        mix_u64(&mut h, weapon.forge_effective as u64);
        mix_str(&mut h, &weapon.damage_type);
        mix_str(&mut h, &weapon.category);
        mix_u64(
            &mut h,
            ctx.is_weapon_category_mastered(&weapon.category) as u64,
        );
        mix_f64(&mut h, weapon.base_attack);
        mix_f64(&mut h, weapon.base_crit);
        mix_f64(&mut h, weapon.base_crit_damage);
        mix_f64(&mut h, weapon.base_trigger);
        mix_f64(&mut h, weapon.attack_speed.unwrap_or(f64::NAN));
        mix_f64(&mut h, weapon.reload);
        mix_f64(&mut h, weapon.magazine);
        mix_f64(&mut h, weapon.ammo);
        mix_u64(&mut h, weapon.is_empty() as u64);
        for (key, value) in &weapon.props {
            mix_str(&mut h, key);
            mix_f64(&mut h, *value);
        }
        mix_u64(&mut h, u64::MAX);
        for (key, value) in &weapon.buff_props {
            mix_str(&mut h, key);
            mix_f64(&mut h, *value);
        }
        mix_u64(&mut h, u64::MAX - 1);
    }
    // 同律武器：装配与否 / 继承 / 类型（前缀）/ 基础值
    match &ctx.skill_weapon {
        None => mix_u64(&mut h, 0),
        Some(weapon) => {
            mix_u64(&mut h, 1);
            mix_str(&mut h, &weapon.kind);
            mix_str(&mut h, weapon.inherit.as_deref().unwrap_or(""));
            mix_str(&mut h, &weapon.damage_type);
            mix_str(&mut h, &weapon.category);
            mix_u64(
                &mut h,
                ctx.is_weapon_category_mastered(&weapon.category) as u64,
            );
            mix_f64(&mut h, weapon.base_attack);
            mix_f64(&mut h, weapon.base_crit);
            mix_f64(&mut h, weapon.base_crit_damage);
            mix_f64(&mut h, weapon.base_trigger);
            mix_f64(&mut h, weapon.attack_speed);
        }
    }
    // 键集必须按**静态并集**散列：live props ∪ condition/expr/buff_props 键。
    // 条件与 attr 表达式的改写只在这个闭集内增删 live 子集——散列 live 子集会让指纹
    // 随 pass 翻转、编译产物每轮重建；并集（排序去重后）运行时恒定。
    // 全部键按内容散列：同名键同时存在于 props（驻留）与 condition/expr（String）时，
    // 去重幸存者是哪一份取决于输入多重集（运行时变化）；指针散列会让哈希随幸存者翻转，
    // 内容散列对两个幸存等价物产出同一哈希，与输入序无关。
    // MOD 段：`narrow` 为各段窄模板覆盖数（编译时实配长度，尾部探针不计）。
    // 内容按位置散列到 min(当前长度, narrow)——窄模板键集若与 live 实例失配
    // （同位置被换件）即产出不同指纹触发重编译。
    // narrow 之后的尾部区域：全部带探针标记且数量 ≤ MOD_PROBE_SLOTS 时折叠为 0
    // （通用溢出槽按键空间全键吸收，不重编译）；存在未标记追加（真实换件）、
    // 超容量或收缩（负值）时产出非零指纹——重编译把窄模板边界重定到当前实配。
    for (section_index, section) in [
        ctx.char_mods.as_slice(),
        ctx.melee_mods.as_slice(),
        ctx.ranged_mods.as_slice(),
        ctx.skill_mods.as_slice(),
    ]
    .into_iter()
    .enumerate()
    {
        let narrow = narrow_counts
            .map(|counts| counts[section_index])
            .unwrap_or_else(|| narrow_len(section));
        let overflow = section.len() as i64 - narrow as i64;
        let unmarked = section
            .iter()
            .skip(narrow.min(section.len()))
            .filter(|mod_| !mod_.probe)
            .count() as i64;
        let unstable = if overflow < 0 || unmarked > 0 || overflow > MOD_PROBE_SLOTS as i64 {
            (overflow + 128) as u64 * 8 + unmarked as u64 + 1
        } else {
            0
        };
        mix_u64(&mut h, unstable);
        // 未标记追加的身份进指纹：溢出计数相同的不同实例（真实换件）
        // 会复用按先者键集编译的模板——追加位读取按编译期模板键对齐，
        // 身份失配即错读键集。标记探针不入（通用溢出槽按键空间全键吸收）。
        for mod_ in section.iter().skip(narrow.min(section.len())) {
            if mod_.probe {
                continue;
            }
            mix_u64(&mut h, mod_.id as u64);
            mix_u64(
                &mut h,
                *mod_.union_digest.get_or_init(|| {
                    union_digest_of(
                        mod_.props.keys().map(|key| key as &str),
                        mod_.condition_props.iter().map(|(key, _, _)| key.as_str()),
                    )
                }),
            );
            // BUFF 层键同拆（与窄边界内同口径）：换级后 @键 新增不改变
            // MOD 层键集——漏拆时同 id 不同级实例共享缺层模板。
            mix_u64(
                &mut h,
                *mod_.buff_union_digest.get_or_init(|| {
                    union_digest_of(mod_.buff_props.keys().map(|key| key as &str), [].into_iter())
                }),
            );
        }
        for mod_ in section.iter().take(section.len().min(narrow)) {
            mix_u64(&mut h, mod_.id as u64);
            mix_str(&mut h, mod_.attr_type());
            mix_str(&mut h, &mod_.series);
            // MOD 层（props ∪ condition_props）与 BUFF 层（buff_props）分开进指纹：
            // 合并并集会掩盖「同 id 换级后 @键 新增」的结构差异——
            // 旧等级编译的模板没有 MOD 层槽位，合并命中会静默丢失新层贡献。
            let digest = *mod_.union_digest.get_or_init(|| {
                union_digest_of(
                    mod_.props.keys().map(|key| key as &str),
                    mod_.condition_props.iter().map(|(key, _, _)| key.as_str()),
                )
            });
            mix_u64(&mut h, digest);
            let buff_digest = *mod_.buff_union_digest.get_or_init(|| {
                union_digest_of(mod_.buff_props.keys().map(|key| key as &str), [].into_iter())
            });
            mix_u64(&mut h, buff_digest);
        }
    }
    if let Some(mod_) = &ctx.aura_mod {
        mix_u64(&mut h, mod_.id as u64);
        mix_str(&mut h, mod_.attr_type());
        mix_str(&mut h, &mod_.series);
        let digest = *mod_.union_digest.get_or_init(|| {
            union_digest_of(
                mod_.props.keys().map(|key| key as &str),
                mod_.condition_props.iter().map(|(key, _, _)| key.as_str()),
            )
        });
        mix_u64(&mut h, digest);
        let buff_digest = *mod_.buff_union_digest.get_or_init(|| {
            union_digest_of(mod_.buff_props.keys().map(|key| key as &str), [].into_iter())
        });
        mix_u64(&mut h, buff_digest);
    } else {
        mix_u64(&mut h, u64::MAX - 2);
    }
    // BUFF：装配序 × (id 语义名, props ∪ attr 表达式键的静态并集——同上的子集翻转问题)。
    // 探针 BUFF（`with_buff_probe` 尾部临时追加）不进指纹：plan 预留固定数量的合成探针槽
    // （键集 = 完整键空间），探针出入只改写槽位写入值，编译产物复用。
    let assembled = assembled_buff_count(ctx);
    mix_u64(&mut h, assembled as u64);
    for buff in ctx.buffs.iter().take(assembled) {
        mix_str(&mut h, &buff.name);
        let digest = *buff.union_digest.get_or_init(|| {
            union_digest_of(
                buff.props.keys().map(|key| key as &str),
                buff.attr_expressions.iter().map(|(key, _)| key.as_str()),
            )
        });
        mix_u64(&mut h, digest);
    }
    h
}

#[cfg(test)]
mod bench_v2 {
    use super::*;
    use crate::context::BuildContext;
    use crate::session::BuildPayload;
    use crate::tables::BuildTables;
    use std::path::PathBuf;
    use std::time::Instant;

    fn tables() -> BuildTables {
        let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        path.push("tests");
        path.push("fixtures");
        path.push("modules.json");
        let text = std::fs::read_to_string(&path).expect("modules.json");
        BuildPayload::from_json(&text).expect("tables").tables
    }

    fn best_of(samples: &mut [f64]) -> f64 {
        samples.sort_by(f64::total_cmp);
        samples[0]
    }

    #[test]
    #[ignore = "手动基准：cargo test --release --lib bench_v2 -- --nocapture --ignored"]
    fn bench() {
        let tables = tables();
        let fixture = crate::test_fixtures::load_case("dobapp_shardBuild1");
        let raw = serde_json::json!({
            "charId": fixture["request"]["charId"],
            "settings": fixture["request"]["settings"],
        });
        let request = crate::evaluate::BuildRequest::from_json(&raw).expect("request");
        let mut ctx = BuildContext::new(&tables, request.char_id, &request.settings).expect("装配");
        let _ = ctx.calculate_attributes(true, false);
        let v1_char = ctx.calculate_weapon_attributes_raw(None, true, false).char;

        // v1：bump 版本后全量重算（属性 + 三面板）
        let mut v1_samples = vec![0.0; 9];
        for sample in v1_samples.iter_mut() {
            let start = Instant::now();
            for _ in 0..50 {
                ctx.memo.bump();
                let attrs = ctx.calculate_attributes(true, false);
                std::hint::black_box(&attrs);
                let panels = ctx.weapon_panels_for(true, true, true);
                std::hint::black_box(&panels);
            }
            *sample = start.elapsed().as_nanos() as f64 / 1000.0 / 50.0;
        }
        let v1_best = best_of(&mut v1_samples);

        let plan = BuildPlan::compile(&ctx);
        let out = plan.eval(&ctx);
        assert_eq!(
            out.char_attrs.get("攻击").copied().unwrap_or(0.0).to_bits(),
            v1_char.get("攻击").copied().unwrap_or(0.0).to_bits(),
            "v2 攻击位级应与 v1 终态一致"
        );

        let mut eval_samples = vec![0.0; 9];
        let mut state = plan.new_state(&ctx);
        for sample in eval_samples.iter_mut() {
            let start = Instant::now();
            for _ in 0..1000 {
                plan.sync(&ctx, &mut state);
                let slots = plan.eval_slots(&mut state);
                std::hint::black_box(slots);
            }
            *sample = start.elapsed().as_nanos() as f64 / 1000.0 / 1000.0;
        }
        let eval_best = best_of(&mut eval_samples);

        let mut compile_samples = vec![0.0; 9];
        for sample in compile_samples.iter_mut() {
            let start = Instant::now();
            let plan = BuildPlan::compile(&ctx);
            std::hint::black_box(&plan);
            *sample = start.elapsed().as_nanos() as f64 / 1000.0;
        }
        let compile_best = best_of(&mut compile_samples);

        println!("v1 属性+三面板（收敛态 bump 重算）: best {v1_best:.1} µs/次");
        println!("v2 单 pass（摊派+合成+边界）: best {eval_best:.1} µs/次");
        println!("v2 编译: best {compile_best:.1} µs/次");
        println!("热循环提速比: {:.1}x", v1_best / eval_best);
    }
}

#[cfg(test)]
mod closure_tests {
    use super::*;
    use crate::context::BuildContext;
    use crate::session::BuildPayload;
    use crate::tables::BuildTables;
    use std::path::PathBuf;

    fn tables() -> BuildTables {
        let mut path = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
        path.push("tests");
        path.push("fixtures");
        path.push("modules.json");
        let text = std::fs::read_to_string(&path).expect("modules.json");
        BuildPayload::from_json(&text).expect("tables").tables
    }

    /// 输入键闭集的完备性验证：逐实例逐键单点扰动（含 None→Some 的缺失键激活），
    /// 任何输出位的变化必须落在该键的闭集成员资格内——
    /// 「输出变了但键不在其闭集」即漏边，短路复用会因此读到陈旧值。
    /// 反向（键在闭集而输出不变）合法：饱和/门控/零贡献都允许。
    #[test]
    fn input_closure_completeness_by_perturbation() {
        let tables = tables();
        let fixture = crate::test_fixtures::load_case("dobapp_shardBuild1");
        let raw = serde_json::json!({
            "charId": fixture["request"]["charId"],
            "settings": fixture["request"]["settings"],
        });
        let request = crate::evaluate::BuildRequest::from_json(&raw).expect("request");
        let mut ctx = BuildContext::new(&tables, request.char_id, &request.settings).expect("装配");
        ctx.calculate_attributes(true, false);
        let plan = BuildPlan::compile(&ctx);
        let mut state = plan.new_state(&ctx);
        plan.sync(&ctx, &mut state);
        let base: Vec<f64> = plan.eval_slots(&mut state).to_vec();

        // 输出键 id 集（角色段 + 各面板）
        let mut output_keys: Vec<u32> = plan.char_outputs.iter().map(|&(k, _)| k).collect();
        let mut outputs_all: Vec<(u32, u32)> = plan.char_outputs.clone();
        for (_, panel_outputs) in &plan.panels {
            for &(k, slot) in panel_outputs {
                if !output_keys.contains(&k) {
                    output_keys.push(k);
                }
                outputs_all.push((k, slot));
            }
        }
        let closure = plan.input_closure(&outputs_all);
        let in_closure = |id: u32| closure.binary_search(&id).is_ok();

        // 逐实例逐键扰动：原值翻转（0.37 ↔ 0.73），缺失键激活为 0.37
        let mut violations: Vec<String> = Vec::new();
        let mut perturbed = 0usize;
        for section in 0..4u8 {
            let list_len = match section {
                0 => ctx.char_mods.len(),
                1 => ctx.melee_mods.len(),
                2 => ctx.ranged_mods.len(),
                _ => ctx.skill_mods.len(),
            };
            for index in 0..list_len {
                let keys: Vec<String> = {
                    let mod_ = mod_at(&ctx, section, index as u16).expect("mod");
                    mod_.props.keys().map(str::to_string).collect()
                };
                for key_name in keys {
                    let Some(key_id) = plan.keys().get(&key_name) else {
                        continue;
                    };
                    let original = {
                        let mod_ = mod_at(&ctx, section, index as u16).expect("mod");
                        mod_.props.get(&key_name).copied()
                    };
                    {
                        let mod_mut = match section {
                            0 => &mut ctx.char_mods[index],
                            1 => &mut ctx.melee_mods[index],
                            2 => &mut ctx.ranged_mods[index],
                            _ => &mut ctx.skill_mods[index],
                        };
                        let replacement = if original == Some(0.37) { 0.73 } else { 0.37 };
                        mod_mut.props.insert(key_name.clone(), replacement);
                    }
                    perturbed += 1;
                    plan.sync(&ctx, &mut state);
                    let after = plan.eval_slots(&mut state).to_vec();
                    for &(out_key, slot) in &outputs_all {
                        let changed =
                            after[slot as usize].to_bits() != base[slot as usize].to_bits();
                        if changed && !in_closure(key_id) {
                            let out_name = plan.keys().name(out_key);
                            violations.push(format!(
                                "键 {key_name}（实例 {section}/{index}）扰动改变了输出 {out_name}，但不在其闭集"
                            ));
                            break;
                        }
                    }
                    // 还原
                    {
                        let mod_mut = match section {
                            0 => &mut ctx.char_mods[index],
                            1 => &mut ctx.melee_mods[index],
                            2 => &mut ctx.ranged_mods[index],
                            _ => &mut ctx.skill_mods[index],
                        };
                        match original {
                            Some(value) => {
                                mod_mut.props.insert(key_name.clone(), value);
                            }
                            None => {
                                mod_mut.props.remove(&key_name);
                            }
                        }
                    }
                    plan.sync(&ctx, &mut state);
                }
            }
        }
        println!(
            "perturbed {perturbed} (instance, key) pairs, closure size {}/{}",
            closure.len(),
            plan.keys().len()
        );
        assert!(
            violations.is_empty(),
            "闭集漏边（{} 处）：
{}",
            violations.len(),
            violations
                .iter()
                .take(10)
                .cloned()
                .collect::<Vec<_>>()
                .join(
                    "
"
                )
        );
        // 基态还原校验
        let restored = plan.eval_slots(&mut state).to_vec();
        for &(out_key, slot) in &outputs_all {
            assert_eq!(
                restored[slot as usize].to_bits(),
                base[slot as usize].to_bits(),
                "还原后输出位级应与基态一致"
            );
        }
    }
}
