//! 反馈写者依赖图：attr 表达式与条件 MOD 的读×写静态分析。
//!
//! 写者节点 = 一个表达式写键（buff, key）或一个条件写键（mod instance, key）。
//! 边 W1 → W2 存在当 W1 的写键在 W2 任一读键的 recipe 输入闭集内
//! （读键含面板键时先取面板输出的输入闭集，attr 键取角色段输出的输入闭集）。
//! SCC（Tarjan）非单点的族必须走迭代/v1 回退；实践无环 ⇒ 单趟拓扑序与迭代不动点等价。

use std::collections::HashMap;

use super::plan::BuildPlan;
use crate::context::BuildContext;

/// 写者节点（编译期静态身份）。
#[derive(Debug, Clone, PartialEq, Eq, Hash)]
pub enum Writer {
    /// BUFF attr 表达式写键：(buff 下标, 写键)。
    Expr(usize, String),
    /// 条件 MOD 写键：(section, 实例下标, 写键)。
    Cond(u8, usize, String),
}

/// 依赖图分析结果。
#[derive(Debug, Default)]
pub struct FeedbackGraph {
    /// 写者节点表（下标即节点 id）。
    pub writers: Vec<Writer>,
    /// 每写者的写键（与 writers 同序）。
    pub write_keys: Vec<String>,
    /// 邻接表：edges[i] = i 的出边目标（被 i 的写键影响的写者）。
    pub edges: Vec<Vec<usize>>,
    /// Tarjan SCC 划分：每组是写者下标集（降拓扑序——依赖在前）。
    pub sccs: Vec<Vec<usize>>,
    /// 是否含多节点 SCC 或真自环（含 own-value 无法打破的）：有则不可单趟拓扑。
    pub cyclic: bool,
    /// 最长依赖链深度（DAG 部分；0 = 写者互无依赖）。
    pub depth: usize,
}

/// 收集装配态全部写者（表达式 + 条件）及其读键。
fn collect_writers(ctx: &BuildContext<'_>) -> Vec<(Writer, String, Vec<WriterRead>)> {
    let mut out = Vec::new();
    // 条件 MOD：读键 = 条件 attr 列（全量保守，含被极性/计数遮蔽的）+ 数组形态 base 键。
    // 中枢（aura）槽位同为条件写者（`build_cond_writers` 按 section=4 index=0 收集——
    // 漏收 aura 会把读 x 写同键的中枢 MOD 误判为无环）
    for (section, mods) in [
        (0u8, ctx.char_mods.as_slice()),
        (1u8, ctx.melee_mods.as_slice()),
        (2u8, ctx.ranged_mods.as_slice()),
        (3u8, ctx.skill_mods.as_slice()),
        (
            4u8,
            ctx.aura_mod
                .as_ref()
                .map(std::slice::from_ref)
                .unwrap_or(&[]),
        ),
    ] {
        for (index, mod_) in mods.iter().enumerate() {
            if !mod_.has_condition {
                continue;
            }
            let mut reads: Vec<WriterRead> = Vec::new();
            for (attr, _, _) in &mod_.condition_conditions {
                if attr == "*id" {
                    continue;
                }
                reads.push(WriterRead::Attr(attr.clone()));
            }
            // 数组形态 base 读取 = 第一条条件 attr（与 write 口径一致）
            if mod_
                .condition_props
                .iter()
                .any(|(_, _, pair)| pair.is_some())
                && let Some((first, _, _)) = mod_.condition_conditions.first()
                && first != "*id"
            {
                reads.push(WriterRead::Attr(first.clone()));
            }
            for (key, _, _) in &mod_.condition_props {
                out.push((
                    Writer::Cond(section, index, key.clone()),
                    key.clone(),
                    reads.clone(),
                ));
            }
        }
    }
    // BUFF 表达式：读键静态枚举（编译产物 InputDesc；解释器回退的按 AST 扫描保守上界）
    for (index, buff) in ctx.buffs.iter().enumerate() {
        if buff.attr_expressions.is_empty() {
            continue;
        }
        for (key, expression) in buff.attr_expressions.iter() {
            let reads = expression_reads(ctx, index, key, expression);
            out.push((Writer::Expr(index, key.clone()), key.clone(), reads));
        }
    }
    out
}

/// 读项分类：角色属性键（含 capped 语义下的全部读取）或武器面板键。
#[derive(Debug, Clone, PartialEq)]
pub enum WriterRead {
    Attr(String),
    Panel(String, String),
}

/// 表达式的静态读键枚举：编译产物 InputDesc 全量；未编译（回退）按 AST 文本扫描保守上界。
fn expression_reads(
    ctx: &BuildContext<'_>,
    _buff_index: usize,
    _write_key: &str,
    expression: &str,
) -> Vec<WriterRead> {
    // 编译产物（与收敛求值同源缓存）
    if let Some(Some(program)) = ctx.expr_programs.1.get(expression) {
        let mut reads = Vec::new();
        for desc in program.input_descs() {
            match desc {
                crate::expr_compile::InputDesc::Attr(attr, _) => {
                    reads.push(WriterRead::Attr((*attr).to_string()));
                }
                crate::expr_compile::InputDesc::Panel(panel, attr) => {
                    reads.push(WriterRead::Panel(panel.clone(), (*attr).to_string()));
                }
                _ => {}
            }
        }
        return reads;
    }
    // 回退保守扫描：`标识符` / `命名空间::键` 文本形态（含误报属正确保守方向）
    let mut reads = Vec::new();
    for token in scan_expression_tokens(expression) {
        match token {
            TokenRead::Attr(name) => reads.push(WriterRead::Attr(name)),
            TokenRead::Namespaced(ns, key) => {
                // 武器面板命名空间解析：基底键与槽位键都算面板读；
                // 非武器命名空间（技能字段/协战）编译期已回退——这些读取经 volatile 面处理，
                // 对反馈图按角色属性保守并入（高估依赖，不误漏）
                if ctx.weapons_by_base().contains_key(ns.as_str())
                    || matches!(
                        ns.as_str(),
                        "近战" | "远程" | "同律" | "melee" | "ranged" | "skill"
                    )
                {
                    reads.push(WriterRead::Panel(ns, key));
                } else {
                    reads.push(WriterRead::Attr(key));
                }
            }
        }
    }
    reads
}

enum TokenRead {
    Attr(String),
    Namespaced(String, String),
}

/// 表达式文本的键引用粗扫描：中文/字母/数字/下划线标识符与 `ns::key` 双冒号形态。
fn scan_expression_tokens(expression: &str) -> Vec<TokenRead> {
    let mut out = Vec::new();
    let bytes = expression.as_bytes();
    let mut pos = 0usize;
    while pos < bytes.len() {
        // 标识符起点：非 ASCII（中文）或字母/下划线
        let is_start = |b: u8| b >= 0x80 || b.is_ascii_alphabetic() || b == b'_';
        if !is_start(bytes[pos]) {
            pos += 1;
            continue;
        }
        let start = pos;
        while pos < bytes.len() && is_start(bytes[pos])
            || pos < bytes.len()
                && (bytes[pos] >= 0x80 || bytes[pos].is_ascii_alphanumeric() || bytes[pos] == b'_')
        {
            pos += 1;
        }
        let word = &expression[start..pos];
        // 跳过 `.初始值`/`.原值` 成员后缀与数字后缀粘连
        if bytes[pos..].starts_with(b"::") {
            let rest = &expression[pos + 2..];
            let end = rest
                .find(|c: char| !(c.is_alphanumeric() || c == '_'))
                .unwrap_or(rest.len());
            let key = &rest[..end];
            if !key.is_empty() {
                out.push(TokenRead::Namespaced(word.to_string(), key.to_string()));
                pos += 2 + end;
                continue;
            }
        }
        if !word.is_empty()
            && !matches!(
                word,
                "min" | "max" | "ceil" | "floor" | "abs" | "if" | "or" | "and"
            )
        {
            out.push(TokenRead::Attr(word.to_string()));
        }
    }
    out
}

/// 构建反馈写者依赖图。读键经 recipe input_closure 展开到输入键，
/// 写者写键命中另一写者任一读键闭集即连边。
pub fn build_feedback_graph(ctx: &BuildContext<'_>, plan: &BuildPlan) -> FeedbackGraph {
    let collected = collect_writers(ctx);
    let mut graph = FeedbackGraph {
        writers: collected.iter().map(|(w, _, _)| w.clone()).collect(),
        write_keys: collected.iter().map(|(_, k, _)| k.clone()).collect(),
        ..Default::default()
    };
    let n = graph.writers.len();
    graph.edges = vec![Vec::new(); n];

    // 键 → 写者索引（同键多写者：fan-in 全部连边）
    let mut by_key: HashMap<&str, Vec<usize>> = HashMap::new();
    for (i, key) in graph.write_keys.iter().enumerate() {
        by_key.entry(key.as_str()).or_default().push(i);
    }

    // 预解析：recipe 输出 (key, slot) 表
    let outputs_of = |name: &str, panel: Option<&str>| -> Vec<(u32, u32)> {
        let mut out = Vec::new();
        let Some(id) = plan.keys().get(name) else {
            return out;
        };
        match panel {
            None => {
                if let Some(pair) = plan.char_outputs.iter().find(|(k, _)| *k == id) {
                    out.push(*pair);
                }
            }
            Some(panel_key) => {
                // 面板键 → 有效槽位（装配序）；槽位键与别名都尝试。
                // 继承型同律不持有独立面板：`同律::武器攻击` 实际读被继承武器的面板——
                // 必须按 inherited_target 解析，否则找不到 Skill 面板输出而按裸键 `攻击`
                // 退化闭集，漏掉 `近战攻击` 写者的依赖边
                let weapon = ctx
                    .panel_key_weapon_ref(panel_key)
                    .map(|w| ctx.inherited_target(w));
                for (target, outputs) in &plan.panels {
                    if let Some(w) = weapon
                        && target != &w
                    {
                        continue;
                    }
                    if weapon.is_none() && !matches!(panel_key, "近战" | "远程" | "同律") {
                        continue;
                    }
                    if let Some(pair) = outputs.iter().find(|(k, _)| *k == id) {
                        out.push(*pair);
                    }
                }
            }
        }
        out
    };

    // 逐写者展开读闭集，反向连边
    for (i, (_, _, reads)) in collected.iter().enumerate() {
        let mut closure_keys: Vec<String> = Vec::new();
        for read in reads {
            let (name, panel) = match read {
                WriterRead::Attr(name) => (name.as_str(), None),
                WriterRead::Panel(panel, attr) => (attr.as_str(), Some(panel.as_str())),
            };
            // `原*` 未截断读取键：运行期读的是底层封顶键的同一槽位（recipe 无独立输出）——
            // 按底层键展开依赖，漏映射会把跨写者环（A 写底层键 / B 读原* 键）误判为无环链
            let expanded_name = if panel.is_none()
                && let Some(stripped) = name.strip_prefix('原')
                && crate::limits::CAPPED_SKILL_ATTRS
                    .iter()
                    .any(|(capped, _)| *capped == stripped)
            {
                stripped
            } else {
                name
            };
            let pairs = outputs_of(expanded_name, panel);
            if pairs.is_empty() {
                // 非 recipe 输出键（裸键/静态量）：读键自身作为闭集成员（同键写者依赖）
                closure_keys.push(name.to_string());
                continue;
            }
            for id in plan.input_closure(&pairs) {
                closure_keys.push(plan.keys().name(id).to_string());
            }
        }
        closure_keys.sort_unstable();
        closure_keys.dedup();
        for key in &closure_keys {
            if let Some(targets) = by_key.get(key.as_str()) {
                for &target in targets {
                    if target != i || graph.write_keys[i] != *key {
                        graph.edges[target].push(i);
                    } else {
                        // 真自环（同写者同键自依赖）：一律保留。封顶键的 own-value 扣除
                        // 不能静态打破依赖——求值先按上限钳制再扣 own，钳制生效时扣除不再
                        // 抵消自身贡献（且非封顶键如 `技能威力` 本就直读含自身的合计）
                        graph.edges[target].push(i);
                    }
                }
            }
        }
    }
    for edges in graph.edges.iter_mut() {
        edges.sort_unstable();
        edges.dedup();
    }

    // Tarjan SCC（迭代版，写者规模小）
    graph.sccs = tarjan(&graph.edges);
    // 深度：SCC 缩点 DAG 最长链
    graph.depth = dag_depth(&graph.edges, &graph.sccs);
    // 环判定：多节点 SCC 或单节点带自环
    graph.cyclic = graph
        .sccs
        .iter()
        .any(|scc| scc.len() > 1 || scc.iter().any(|&node| graph.edges[node].contains(&node)));
    graph
}

/// Tarjan SCC（迭代实现）；返回按依赖序的组（组内节点无序）。
fn tarjan(edges: &[Vec<usize>]) -> Vec<Vec<usize>> {
    let n = edges.len();
    let mut index = vec![usize::MAX; n];
    let mut low = vec![0usize; n];
    let mut on_stack = vec![false; n];
    let mut stack: Vec<usize> = Vec::new();
    let mut sccs = Vec::new();
    let mut counter = 0usize;

    for start in 0..n {
        if index[start] != usize::MAX {
            continue;
        }
        // 迭代 DFS
        let mut work: Vec<(usize, usize)> = vec![(start, 0)];
        while let Some(&(node, child)) = work.last() {
            if child == 0 {
                index[node] = counter;
                low[node] = counter;
                counter += 1;
                stack.push(node);
                on_stack[node] = true;
            }
            let mut advanced = false;
            for (pos, &next) in edges[node].iter().enumerate().skip(child) {
                work.last_mut().unwrap().1 = pos + 1;
                if index[next] == usize::MAX {
                    work.push((next, 0));
                    advanced = true;
                    break;
                } else if on_stack[next] {
                    low[node] = low[node].min(index[next]);
                }
            }
            if advanced {
                continue;
            }
            if low[node] == index[node] {
                let mut scc = Vec::new();
                while let Some(top) = stack.pop() {
                    on_stack[top] = false;
                    scc.push(top);
                    if top == node {
                        break;
                    }
                }
                sccs.push(scc);
            }
            work.pop();
            if let Some(&(parent, _)) = work.last() {
                low[parent] = low[parent].min(low[node]);
            }
        }
    }
    sccs
}

/// 缩点 DAG 最长链深度（边数；0 = 无依赖）。
fn dag_depth(edges: &[Vec<usize>], sccs: &[Vec<usize>]) -> usize {
    let n = edges.len();
    let mut owner = vec![usize::MAX; n];
    for (i, scc) in sccs.iter().enumerate() {
        for &node in scc {
            owner[node] = i;
        }
    }
    // 组内拓扑：SCC 间 DAG 记忆化 DFS
    let mut memo: HashMap<usize, usize> = HashMap::new();
    fn depth_of(
        scc: usize,
        owner: &[usize],
        edges: &[Vec<usize>],
        sccs: &[Vec<usize>],
        memo: &mut HashMap<usize, usize>,
    ) -> usize {
        if let Some(hit) = memo.get(&scc) {
            return *hit;
        }
        let mut best = 0usize;
        for &node in &sccs[scc] {
            for &next in &edges[node] {
                let target = owner[next];
                if target != scc {
                    best = best.max(1 + depth_of(target, owner, edges, sccs, memo));
                }
            }
        }
        memo.insert(scc, best);
        best
    }
    (0..sccs.len())
        .map(|scc| depth_of(scc, &owner, edges, sccs, &mut memo))
        .max()
        .unwrap_or(0)
}

#[cfg(test)]
mod feedback_tests {
    use super::*;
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

    /// 实证基线：全部构筑夹具的反馈图形状（SCC 数/深度/写者规模）。
    /// 单趟拓扑可行性的直接证据——多节点 SCC 或真自环存在时必须回退。
    #[test]
    fn feedback_graph_shape_by_fixture() {
        let tables = tables();
        let mut report = Vec::new();
        for name in [
            "dobapp_shardBuild1",
            "lise_fire",
            "dobapp_vy",
            "dobapp_lieseBathfire1",
            "dobapp_OkdnBN3OlC",
            "charbuild_fixed",
            "e2e_shard",
        ] {
            let fixture = crate::test_fixtures::load_case(name);
            let settings = crate::config::CharSettings::from_json(&fixture["request"]["settings"]);
            let char_id = fixture["request"]["charId"].as_i64().expect("charId");
            let mut ctx = BuildContext::new(&tables, char_id, &settings).expect("ctx");
            // 表达式编译产物是读键枚举面——先跑一次收敛填充 expr_programs
            ctx.calculate_attributes(true, false);
            let plan = ctx.v2_plan_arc();
            let graph = build_feedback_graph(&ctx, &plan);
            assert!(
                graph.depth <= 1,
                "{name}: feedback graph depth {} exceeds fixture limit 1",
                graph.depth,
            );
            let multi = graph.sccs.iter().filter(|scc| scc.len() > 1).count();
            let self_loops = graph
                .sccs
                .iter()
                .filter(|scc| scc.len() == 1 && graph.edges[scc[0]].contains(&scc[0]))
                .count();
            report.push(format!(
                "{name}: writers={} sccs={} multi={} selfloop={} depth={} cyclic={}",
                graph.writers.len(),
                graph.sccs.len(),
                multi,
                self_loops,
                graph.depth,
                graph.cyclic,
            ));
        }
        for line in &report {
            assert!(
                line.contains("cyclic=false"),
                "cyclic feedback graph: {line}"
            );
            assert!(
                line.contains("multi=0") && line.contains("selfloop=0"),
                "feedback graph shape degraded (multi-node SCC or self loop): {line}"
            );
        }
    }
}
