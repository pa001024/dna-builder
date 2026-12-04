//! C ABI（wasm/cdylib 用）。
//!
//! 全 `#[no_mangle] pub unsafe extern "C"`，`memory` 导出，空 imports 可实例化。
//! `dobcc_evaluate` 恒返回合法 JSON 信封 `{"ok":true,"result":{…}}` /
//! `{"ok":false,"error":"…"}`，调用方用 `dobcc_dealloc(ptr, out_len)` 释放。

use std::alloc::{alloc, dealloc, Layout};
use std::ptr;
use std::slice;

use crate::config::CharSettings;
use crate::evaluate::{evaluate_build, BuildRequest, PanelSelection, PanelsRequest};
use crate::income::income_gain;
use crate::session::{self, BuildPayload};

fn byte_layout(size: usize) -> Option<Layout> {
    if size == 0 {
        return None;
    }
    Layout::from_size_align(size, 8).ok()
}

fn export_text(text: String, out_len: *mut usize) -> *mut u8 {
    let bytes = text.into_bytes();
    if !out_len.is_null() {
        unsafe {
            *out_len = bytes.len();
        }
    }
    let Some(layout) = byte_layout(bytes.len()) else {
        return ptr::null_mut();
    };
    let ptr = unsafe { alloc(layout) };
    if ptr.is_null() {
        return ptr::null_mut();
    }
    unsafe {
        ptr::copy_nonoverlapping(bytes.as_ptr(), ptr, bytes.len());
    }
    ptr
}

/// 从线性内存分配一段字节，返回指针。
///
/// # Safety
/// 返回指针在 `dobcc_dealloc` 前有效；长度必须与释放时一致。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dobcc_alloc(size: usize) -> *mut u8 {
    let Some(layout) = byte_layout(size) else {
        return ptr::null_mut();
    };
    unsafe { alloc(layout) }
}

/// 释放由 `dobcc_alloc` / `dobcc_evaluate` 返回的字节。
///
/// # Safety
/// ptr 必须是本模块的返回值且尚未被释放。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dobcc_dealloc(ptr: *mut u8, size: usize) {
    let Some(layout) = byte_layout(size) else {
        return;
    };
    if ptr.is_null() {
        return;
    }
    unsafe { dealloc(ptr, layout) }
}

/// 打开求值会话：把调用方注好的模块 JSON 建表，返回会话句柄；0 = 失败。
///
/// # Safety
/// `tables_ptr` 必须指向 `tables_len` 字节的可读线性内存（UTF-8 模块 JSON）。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dobcc_open_session(tables_ptr: *const u8, tables_len: usize) -> u64 {
    if tables_ptr.is_null() {
        return 0;
    }
    let bytes = unsafe { slice::from_raw_parts(tables_ptr, tables_len) };
    let text = match std::str::from_utf8(bytes) {
        Ok(text) => text,
        Err(_) => return 0,
    };
    match BuildPayload::from_json(text) {
        Ok(payload) => session::insert_payload(payload),
        Err(_) => 0,
    }
}

/// 在会话里求值一份构筑，恒返回合法 JSON 信封，长度写 `out_len`。
///
/// 请求 JSON：`{charId, settings, seed?, timeline?}`。
/// 信封：`{"ok":true,"result":{…}}` / `{"ok":false,"error":"…"}`。
///
/// # Safety
/// `req_ptr` 必须指向 `req_len` 字节的可读内存；`out_len` 必须可写。
/// 返回指针用 `dobcc_dealloc(ptr, out_len)` 释放。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dobcc_evaluate(
    session: u64,
    req_ptr: *const u8,
    req_len: usize,
    out_len: *mut usize,
) -> *mut u8 {
    export_text(evaluate_envelope(session, req_ptr, req_len), out_len)
}

fn error_envelope(message: impl std::fmt::Display) -> String {
    serde_json::json!({"ok": false, "error": message.to_string()}).to_string()
}

fn ok_envelope(result: serde_json::Value) -> String {
    serde_json::json!({"ok": true, "result": result}).to_string()
}

fn request_json(req_ptr: *const u8, req_len: usize) -> Result<serde_json::Value, String> {
    if req_ptr.is_null() {
        return Err("求值请求为空".to_string());
    }
    let bytes = unsafe { slice::from_raw_parts(req_ptr, req_len) };
    serde_json::from_slice(bytes).map_err(|error| format!("请求 JSON 非法：{error}"))
}

fn evaluate_envelope(session: u64, req_ptr: *const u8, req_len: usize) -> String {
    let raw = match request_json(req_ptr, req_len) {
        Ok(raw) => raw,
        Err(error) => return error_envelope(error),
    };
    // 请求形状 `{charId, settings}`：settings 缺失/类型不符时按 CharSettings 容错范式取默认。
    let Some(char_id) = raw.get("charId").and_then(crate::config::json_id) else {
        return error_envelope("构筑配置解析失败：缺少 charId");
    };
    let settings = raw
        .get("settings")
        .map(CharSettings::from_json)
        .unwrap_or_default();
    let request = BuildRequest {
        char_id,
        settings,
        panels: PanelSelection::from_json(&raw),
        seed: None,
        timeline: None,
    };
    match session::with_payload(session, |payload| evaluate_build(&payload.tables, &request)) {
        Ok(result) => ok_envelope(build_result_json(&result)),
        Err(error) => error_envelope(error),
    }
}

/// `BuildResult` → dob-app `evaluate.rs` 口径的结果 JSON。
fn build_result_json(result: &crate::evaluate::BuildResult) -> serde_json::Value {
    let attributes: serde_json::Map<String, serde_json::Value> = result
        .attributes
        .iter()
        .map(|(key, value)| (key.to_string(), serde_json::Value::from(*value)))
        .collect();
    let weapon: Option<serde_json::Map<String, serde_json::Value>> =
        result.weapon.as_ref().map(|panel| {
            panel
                .iter()
                .map(|(key, value)| (key.to_string(), serde_json::Value::from(*value)))
                .collect()
        });
    let damage = result.damage.map(|item| {
        serde_json::json!({
            "expectedDamage": item.expected_damage,
            "noHpDamage": item.no_hp_damage,
            "physicalDamage": item.physical_damage,
            "elementDamage": item.element_damage,
            "higherCritExpectedTrigger": item.higher_crit_expected_trigger,
            "lowerCritExpectedTrigger": item.lower_crit_expected_trigger,
        })
    });
    let buffs: Vec<serde_json::Value> = result
        .buffs
        .iter()
        .map(|buff| {
            serde_json::json!({
                "name": buff.name,
                "applicableSkill": buff.skill,
                "tags": buff.tags,
            })
        })
        .collect();
    serde_json::json!({
        "attributes": attributes,
        "weapon": weapon,
        "panels": panels_json(&result.panels),
        "targetValue": result.target_value,
        "damage": damage,
        "targetFunction": result.target_function,
        "buffs": buffs,
        "error": result.error,
    })
}

/// 关闭会话并释放其表；重复关闭安全。
///
/// # Safety
/// `session` 为 `dobcc_*` 建表调用返回的会话句柄（`0` 表示空会话，直接返回）；
/// 本函数只做映射移除，不解引用任何裸指针，任意线程调用安全。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dobcc_close_session(session: u64) {
    session::remove_payload(session);
}

/// 打开计算会话：复用表会话的表建 `CalcSession`，返回计算句柄；0 = 失败。
///
/// 同构筑重复求值时复用装配与记忆化状态（对标 TS `CharBuild` 实例热复用），
/// 只差目标函数/自定义变量时约十微秒级，全同请求约一微秒级。
/// 句柄绑定创建线程（`BuildContext` 含 `Rc` 缓存）；跨线程使用返回无效句柄错误。
///
/// # Safety
/// `session` 为 `dobcc_open_session` 返回的表会话句柄；本函数不解引用裸指针。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dobcc_calc_open(session: u64) -> u64 {
    match session::with_payload(session, |payload| payload.tables.clone()) {
        Ok(tables) => session::insert_calc_session(&tables),
        Err(_) => 0,
    }
}

/// 在计算会话里求值一份构筑，恒返回合法 JSON 信封（同 `dobcc_evaluate` 约定）。
///
/// 请求 JSON：`{charId, settings, seed?, timeline?}`（含 `timeline` 时不缓存，透传全量）。
///
/// # Safety
/// `req_ptr` 必须指向 `req_len` 字节的可读内存；`out_len` 必须可写。
/// 返回指针用 `dobcc_dealloc(ptr, out_len)` 释放。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dobcc_calc_evaluate(
    calc: u64,
    req_ptr: *const u8,
    req_len: usize,
    out_len: *mut usize,
) -> *mut u8 {
    export_text(calc_evaluate_envelope(calc, req_ptr, req_len), out_len)
}

fn calc_evaluate_envelope(calc: u64, req_ptr: *const u8, req_len: usize) -> String {
    let raw = match request_json(req_ptr, req_len) {
        Ok(raw) => raw,
        Err(error) => return error_envelope(error),
    };
    let request = match BuildRequest::from_json(&raw) {
        Ok(request) => request,
        Err(error) => return error_envelope(error),
    };
    match session::with_calc_session(calc, |session| session.evaluate(&request)) {
        Ok(result) => ok_envelope(build_result_json(&result)),
        Err(error) => error_envelope(error),
    }
}

/// 关闭计算会话；重复关闭安全。
///
/// # Safety
/// `calc` 为 `dobcc_calc_open` 返回的计算句柄（`0` 直接返回）；
/// 只做映射移除，不解引用任何裸指针。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dobcc_calc_close(calc: u64) {
    session::remove_calc_session(calc);
}

/// 取某技能的结算字段表，恒返回合法 JSON 信封（同 `dobcc_evaluate` 约定）。
///
/// 请求 JSON：`{charId, settings, skill?}`（`skill` 按名称或 safeName 匹配；
/// 缺省/未命中时 `fields` 为空数组）。
///
/// # Safety
/// 与 `dobcc_evaluate` 同（`req_ptr` 可读 `req_len` 字节，`out_len` 可写，返回指针需释放）。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dobcc_skill_fields(
    session: u64,
    req_ptr: *const u8,
    req_len: usize,
    out_len: *mut usize,
) -> *mut u8 {
    export_text(skill_fields_envelope(session, req_ptr, req_len), out_len)
}

fn skill_fields_envelope(session: u64, req_ptr: *const u8, req_len: usize) -> String {
    let payload = match session::with_payload(session, |payload| payload.tables.clone()) {
        Ok(tables) => tables,
        Err(error) => return error_envelope(error),
    };
    let raw = match request_json(req_ptr, req_len) {
        Ok(raw) => raw,
        Err(error) => return error_envelope(error),
    };
    let request = match BuildRequest::from_json(&raw) {
        Ok(request) => request,
        Err(error) => return error_envelope(error),
    };
    let skill = raw
        .get("skill")
        .and_then(serde_json::Value::as_str)
        .unwrap_or("");
    let fields = crate::evaluate::skill_fields_for(&payload, &request, skill)
        .unwrap_or_default()
        .into_iter()
        .map(|field| {
            serde_json::json!({
                "name": field.name,
                "safeName": field.safe_name,
                "value": field.value,
                "value2": field.value2,
                "format": field.format,
                "base": field.base,
                "tags": field.tags,
                "damageType": field.damage_type,
            })
        })
        .collect::<Vec<_>>();
    ok_envelope(serde_json::json!({"fields": fields}))
}

/// 取武器面板，恒返回合法 JSON 信封（同 `dobcc_evaluate` 约定）。
///
/// 请求 JSON：
/// - `{charId, settings, panels?: ["char" | "melee" | "ranged" | "skill", …]}`：独立面板请求，
///   同一构筑只装配一次，按请求批量返回（角色面板键为 `char`，武器面板键为槽名，
///   没有对应武器的槽位缺席）；
/// - 不带 `panels` 时沿用 inspect 口径，返回上游 `weapon_panels` 的全量键集
///   （近战/远程/同律 + melee/ranged/skill + 各武器技能名）。
///
/// # Safety
/// 与 `dobcc_evaluate` 同（`req_ptr` 可读 `req_len` 字节，`out_len` 可写，返回指针需释放）。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dobcc_panels(
    session: u64,
    req_ptr: *const u8,
    req_len: usize,
    out_len: *mut usize,
) -> *mut u8 {
    export_text(panels_envelope(session, req_ptr, req_len), out_len)
}

fn panels_envelope(session: u64, req_ptr: *const u8, req_len: usize) -> String {
    let payload = match session::with_payload(session, |payload| payload.tables.clone()) {
        Ok(tables) => tables,
        Err(error) => return error_envelope(error),
    };
    let raw = match request_json(req_ptr, req_len) {
        Ok(raw) => raw,
        Err(error) => return error_envelope(error),
    };
    // 显式 panels 数组走批量面板请求；缺省保留 inspect 的全量键集。
    if raw.get("panels").is_some() {
        let request = match PanelsRequest::from_json(&raw) {
            Ok(request) => request,
            Err(error) => return error_envelope(error),
        };
        let settings = crate::transcend_resolve::prepare_settings(
            &payload,
            request.char_id,
            &request.settings,
        );
        let request = PanelsRequest {
            settings,
            ..request
        };
        if request.settings.missing_transcend_payload() {
            return error_envelope("缺少升华载荷：wasm 尚未支持直接解析 transcend 配置");
        }
        let Some(panels) = crate::evaluate::evaluate_panels(&payload, &request) else {
            return error_envelope("角色未在数据表中找到");
        };
        return ok_envelope(serde_json::json!({"panels": panels_json(&panels)}));
    }
    let request = match BuildRequest::from_json(&raw) {
        Ok(request) => request,
        Err(error) => return error_envelope(error),
    };
    let panels = crate::evaluate::panels_for(&payload, &request).unwrap_or_default();
    ok_envelope(serde_json::json!({"panels": panels_json(&panels)}))
}

/// 面板表 → JSON（键排序保证输出稳定）。
fn panels_json(
    panels: &std::collections::HashMap<String, crate::attrmap::AttrMap>,
) -> serde_json::Value {
    let mut map = serde_json::Map::new();
    let mut keys: Vec<&String> = panels.keys().collect();
    keys.sort();
    for key in keys {
        let panel: serde_json::Map<String, serde_json::Value> = panels[key]
            .iter()
            .map(|(name, value)| (name.to_string(), serde_json::Value::from(*value)))
            .collect();
        map.insert(key.to_string(), serde_json::Value::Object(panel));
    }
    serde_json::Value::Object(map)
}

/// 在会话里跑整轮自动配装，恒返回合法 JSON 信封（同 `dobcc_evaluate` 约定）。
///
/// 请求 JSON：`{base: BuildRequest, candidates, options, seed}`（见 spec §4.1）。
///
/// # Safety
/// `req_ptr` 必须指向 `req_len` 字节的可读内存；`out_len` 必须可写。
/// 返回指针用 `dobcc_dealloc(ptr, out_len)` 释放。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dobcc_autobuild(
    session: u64,
    req_ptr: *const u8,
    req_len: usize,
    out_len: *mut usize,
) -> *mut u8 {
    export_text(autobuild_envelope(session, req_ptr, req_len), out_len)
}

fn autobuild_envelope(session: u64, req_ptr: *const u8, req_len: usize) -> String {
    let payload = match session::with_payload(session, |payload| payload.tables.clone()) {
        Ok(tables) => tables,
        Err(error) => return error_envelope(error),
    };
    let raw = match request_json(req_ptr, req_len) {
        Ok(raw) => raw,
        Err(error) => return error_envelope(error),
    };
    let request = match crate::autobuild::AutobuildRequest::from_json(&raw) {
        Ok(request) => request,
        Err(error) => return error_envelope(error),
    };
    let result = crate::autobuild::autobuild(&payload, &request);
    let timeline = request.base.timeline.as_ref();
    let target_value = crate::timeline::calculate_with_settings(
        &payload,
        request.base.char_id,
        &result.settings,
        timeline,
    );
    ok_envelope(crate::autobuild::AutobuildRequest::result_json(
        &result,
        target_value,
    ))
}

/// 在会话里生成整套升华装备（分阶段贪心 + 全槽回溯），恒返回合法 JSON 信封。
///
/// 请求 JSON：`{charId, settings, targetSides, sides}`（见 `autogear::AutogearRequest`）。
///
/// # Safety
/// 与 `dobcc_autobuild` 同（`req_ptr` 可读 `req_len` 字节，`out_len` 可写，返回指针需释放）。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dobcc_autogear(
    session: u64,
    req_ptr: *const u8,
    req_len: usize,
    out_len: *mut usize,
) -> *mut u8 {
    export_text(autogear_envelope(session, req_ptr, req_len), out_len)
}

fn autogear_envelope(session: u64, req_ptr: *const u8, req_len: usize) -> String {
    let payload = match session::with_payload(session, |payload| payload.tables.clone()) {
        Ok(tables) => tables,
        Err(error) => return error_envelope(error),
    };
    let raw = match request_json(req_ptr, req_len) {
        Ok(raw) => raw,
        Err(error) => return error_envelope(error),
    };
    let request = match crate::autogear::AutogearRequest::from_json(&raw) {
        Ok(request) => request,
        Err(error) => return error_envelope(error),
    };
    match crate::autogear::autogear(&payload, &request) {
        Ok(result) => ok_envelope(result.to_json()),
        Err(error) => error_envelope(error),
    }
}

/// 收益批量：`targetSides` 非空时走团队合计口径（`items` 仅 `buff_add`，`data` 携原始
/// BUFF 载荷、`side` 为持有侧）；缺省维持单构筑 `base` + 候选条目口径。
///
/// # Safety
/// 与 `dobcc_autobuild` 同（`req_ptr` 可读 `req_len` 字节，`out_len` 可写，返回指针需释放）。
#[unsafe(no_mangle)]
pub unsafe extern "C" fn dobcc_income(
    session: u64,
    req_ptr: *const u8,
    req_len: usize,
    out_len: *mut usize,
) -> *mut u8 {
    export_text(income_envelope(session, req_ptr, req_len), out_len)
}

fn income_envelope(session: u64, req_ptr: *const u8, req_len: usize) -> String {
    let payload = match session::with_payload(session, |payload| payload.tables.clone()) {
        Ok(tables) => tables,
        Err(error) => return error_envelope(error),
    };
    let raw = match request_json(req_ptr, req_len) {
        Ok(raw) => raw,
        Err(error) => return error_envelope(error),
    };
    // 团队合计口径：targetSides 非空时只支持 buff_add（原始 BUFF 载荷探针）
    if raw
        .get("targetSides")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|sides| !sides.is_empty())
    {
        return match crate::income::compute_team_buff_incomes(&payload, &raw) {
            Ok(result) => {
                let values: serde_json::Map<String, serde_json::Value> = result
                    .incomes
                    .into_iter()
                    .map(|(key, value)| (key, serde_json::json!(value)))
                    .collect();
                let errors: serde_json::Map<String, serde_json::Value> = result
                    .errors
                    .into_iter()
                    .map(|(key, error)| (key, serde_json::json!(error)))
                    .collect();
                ok_envelope(serde_json::json!({
                    "base": result.base,
                    "values": values,
                    "errors": errors,
                }))
            }
            Err(error) => error_envelope(error),
        };
    }
    let base = match raw.get("base").map(BuildRequest::from_json).transpose() {
        Ok(base) => base,
        Err(error) => return error_envelope(error),
    };
    let Some(base) = base else {
        return error_envelope("缺少 base");
    };
    let skill_inherit = raw.get("skillInherit").and_then(|v| v.as_str());
    let items = raw
        .get("items")
        .and_then(serde_json::Value::as_array)
        .cloned()
        .unwrap_or_default();
    // target 条目自带完整 settings，不消费基准值：全 target 批量（装备收益）跳过 base 装配求值
    let needs_base = items
        .iter()
        .any(|item| item.get("kind").and_then(serde_json::Value::as_str) != Some("target"));
    // 快路径：无时间轴时基准上下文只装配一次，纯追加 / 移除候选走差量探针；
    // 其余条目（含时间轴 / 装备移除）仍逐条全量装配。
    let mut fast = if needs_base && base.timeline.is_none() {
        crate::context::BuildContext::new(&payload, base.char_id, &base.settings).map(
            |base_context| IncomeFast {
                base: base_context,
                bypass: None,
                trace_sensitive: None,
            },
        )
    } else {
        None
    };
    let base_value = match fast.as_mut() {
        Some(fast) => income_target(&mut fast.base),
        None if needs_base => crate::income::build_value(
            &payload,
            base.char_id,
            &base.settings,
            base.timeline.as_ref(),
        ),
        None => 0.0,
    };
    let mut values = serde_json::Map::new();
    let mut errors = serde_json::Map::new();
    for item in &items {
        let key = item
            .get("key")
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
            .to_string();
        let result = fast
            .as_mut()
            .and_then(|fast| {
                income_fast_item(&payload, &base, skill_inherit, item, base_value, fast)
            })
            .unwrap_or_else(|| income_item_value(&payload, &base, skill_inherit, item, base_value));
        match result {
            Ok(value) => {
                values.insert(key, serde_json::json!(value));
            }
            Err(error) => {
                values.insert(key.clone(), serde_json::json!(0.0));
                errors.insert(key, serde_json::json!(error));
            }
        }
    }
    ok_envelope(serde_json::json!({"base": base_value, "values": values, "errors": errors}))
}

/// 收益批量快路径状态：一份基准上下文 + 延迟装配的 `buff_add` 候选上下文。
struct IncomeFast<'a> {
    base: crate::context::BuildContext<'a>,
    /// `buff_add` 候选口径的上下文（关闭手动 BUFF 过滤）；`Some(None)` = 装配失败
    bypass: Option<Option<crate::context::BuildContext<'a>>>,
    /// 溯源规则会按名改写 / 按名触发的 BUFF（命中时该候选回退全量装配）
    trace_sensitive: Option<std::collections::HashSet<String>>,
}

impl IncomeFast<'_> {
    /// 溯源规则会按名改写 / 按名触发的 BUFF 名集合（懒建一次，名称集合很小）。
    fn trace_sensitive(
        &mut self,
        payload: &crate::tables::BuildTables,
    ) -> &std::collections::HashSet<String> {
        self.trace_sensitive
            .get_or_insert_with(|| crate::trace_effects::referenced_buff_names(payload))
    }
}

/// 按名移除手动 BUFF 是否连带改写其他 `等级来源` BUFF 的有效等级
/// （有效等级会重新聚合移除后剩余条目的静态三键）。
fn buff_remove_changes_levels(
    payload: &crate::tables::BuildTables,
    settings: &CharSettings,
    name: &str,
) -> bool {
    let any_level_source = settings
        .buffs
        .iter()
        .filter(|(entry, _, _)| entry.as_str() != name)
        .any(|(entry, _, _)| {
            payload
                .buffs
                .get(entry)
                .is_some_and(|raw| raw.str_ref("等级来源").is_some())
        });
    if !any_level_source {
        return false;
    }
    settings
        .buffs
        .iter()
        .filter(|(entry, _, _)| entry.as_str() == name)
        .any(|(entry, _, _)| {
            crate::buff_level::entry_contributes_skill_levels(payload, entry, &settings.custom_buff)
        })
}

/// 单次目标函数值（快路径与 `build_value` 同为单次求值，错误按 0）。
fn income_target(context: &mut crate::context::BuildContext<'_>) -> f64 {
    let mut state = crate::timeline::EnemyState::fresh(&context.enemy);
    context.calculate_one_time(&mut state)
}

/// 收益快路径单条求值；`None` 表示该候选不满足快路径条件，调用方回退全量装配。
fn income_fast_item<'a>(
    payload: &'a crate::tables::BuildTables,
    base: &BuildRequest,
    skill_inherit: Option<&str>,
    item: &serde_json::Value,
    base_value: f64,
    fast: &mut IncomeFast<'a>,
) -> Option<Result<f64, String>> {
    let text = |key: &str| {
        item.get(key)
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
    };
    let num = |key: &str| item.get(key).and_then(serde_json::Value::as_f64);
    match text("kind") {
        "buff_add" => {
            let name = text("name");
            let level = num("level");
            let coverage = num("coverage").unwrap_or(1.0);
            let Some(raw) = payload.buffs.get(name).cloned() else {
                return Some(Ok(0.0));
            };
            // `等级来源` / 技能等级属性会改写整侧有效等级；自定义 BUFF 走配置字段
            if name == "自定义BUFF" || raw.str_ref("等级来源").is_some() {
                return None;
            }
            let mut buff = crate::models::LeveledBuff::new(raw, level);
            buff.coverage = coverage;
            buff.update_properties();
            if crate::buff_level::SKILL_LEVEL_KEYS.iter().any(|key| {
                buff.props.contains_key(*key)
                    || buff
                        .attr_expressions
                        .iter()
                        .any(|(name, _)| name.as_str() == *key)
            }) {
                return None;
            }
            // 溯源按 `settings.buffs` 里的名称做字段覆盖 / 触发条件：新增名称可能激活
            // 覆盖或 `requiresBuff`，逐条保守回退（名称集合很小）。
            if fast.trace_sensitive(payload).contains(name) {
                return None;
            }
            if fast.bypass.is_none() {
                // 复用基准上下文已派生的升华载荷（避免整份载荷二次派生），只切换手动过滤
                let mut settings = fast.base.settings.clone();
                settings.bypass_buff_filters = true;
                fast.bypass = Some(crate::context::BuildContext::new(
                    payload,
                    base.char_id,
                    &settings,
                ));
            }
            let Some(Some(context)) = fast.bypass.as_mut() else {
                return None;
            };
            let value = context.with_buff_probe(buff, income_target);
            Some(Ok(income_gain(value, base_value)))
        }
        "buff_remove" => {
            let name = text("name");
            let identity = crate::buff_exclusion::SourceIdentity::parse(item.get("source"));
            if identity.is_none() {
                // 按名移除会改动手动 BUFF 名单：溯源触发与 `等级来源` 有效等级可能连带变化
                if fast.trace_sensitive(payload).contains(name)
                    || buff_remove_changes_levels(payload, &base.settings, name)
                {
                    return None;
                }
            }
            let Some(removed) =
                fast.base
                    .with_buff_remove_probe(name, identity.as_ref(), income_target)
            else {
                return Some(Ok(0.0));
            };
            Some(Ok(income_gain(base_value, removed)))
        }
        "mod_add" => {
            let id = item.get("id").and_then(crate::config::json_id).unwrap_or(0);
            let level = num("level");
            let buff_level = num("buffLevel");
            let source = payload.mods.get(&id)?;
            let candidate = crate::models::LeveledMod::from_source(source, level, buff_level);
            let key = crate::income::mod_slot_key(&candidate.kind);
            if base_value.abs() < f64::EPSILON {
                return Some(Ok(0.0));
            }
            let slots = base.settings.active_slots(key.index());
            let position = match slots.iter().position(Option::is_none) {
                Some(hole) => slots[..hole].iter().filter(|slot| slot.is_some()).count(),
                None => slots.iter().filter(|slot| slot.is_some()).count(),
            };
            let value = fast.base.with_mod_place_probe(
                key,
                crate::context::ModProbePlacement::Insert {
                    position,
                    slot: None,
                },
                id,
                candidate.level,
                buff_level,
                income_target,
            )?;
            Some(Ok(income_gain(value, base_value)))
        }
        "mod_replace" => {
            let id = item.get("id").and_then(crate::config::json_id).unwrap_or(0);
            let level = num("level");
            let buff_level = num("buffLevel");
            let index = num("index").unwrap_or(0.0) as usize;
            let key = item
                .get("slot")
                .and_then(crate::income::ModSlotKey::from_json_value)
                .unwrap_or(crate::income::ModSlotKey::Char)
                .resolve(skill_inherit);
            let Some(source) = payload.mods.get(&id) else {
                return None;
            };
            let candidate = crate::models::LeveledMod::from_source(source, level, buff_level);
            if base_value.abs() < f64::EPSILON {
                return Some(Ok(0.0));
            }
            let slots = base.settings.active_slots(key.index());
            // 越界退化附加口径（`calcReplacementModIncome:4490`），交给全量路径
            if index >= slots.len() {
                return None;
            }
            let position = slots[..index].iter().filter(|slot| slot.is_some()).count();
            let placement = if slots[index].is_some() {
                crate::context::ModProbePlacement::Replace { position }
            } else {
                crate::context::ModProbePlacement::Insert {
                    position,
                    slot: Some(index),
                }
            };
            let value = fast.base.with_mod_place_probe(
                key,
                placement,
                id,
                candidate.level,
                buff_level,
                income_target,
            )?;
            Some(Ok(income_gain(value, base_value)))
        }
        "mod_remove" => {
            let index = num("index").unwrap_or(0.0) as usize;
            let key = item
                .get("slot")
                .and_then(crate::income::ModSlotKey::from_json_value)
                .unwrap_or(crate::income::ModSlotKey::Char)
                .resolve(skill_inherit);
            let slots = base.settings.active_slots(key.index());
            let Some(slot) = slots.get(index) else {
                return Some(Ok(0.0));
            };
            if slot.is_none() {
                return Some(Ok(0.0));
            }
            let compact = slots[..index].iter().filter(|slot| slot.is_some()).count();
            let removed = fast
                .base
                .with_mod_remove_probe(key, compact, income_target)?;
            if removed == 0.0 {
                Some(Ok(0.0))
            } else {
                Some(Ok(base_value / removed - 1.0))
            }
        }
        _ => None,
    }
}

fn income_item_value(
    payload: &crate::tables::BuildTables,
    base: &BuildRequest,
    skill_inherit: Option<&str>,
    item: &serde_json::Value,
    base_value: f64,
) -> Result<f64, String> {
    let text = |key: &str| {
        item.get(key)
            .and_then(serde_json::Value::as_str)
            .unwrap_or("")
    };
    let num = |key: &str| item.get(key).and_then(serde_json::Value::as_f64);
    let kind = text("kind");
    let timeline = base.timeline.as_ref();
    match kind {
        "buff_add" => {
            let name = text("name");
            let level = num("level");
            let coverage = num("coverage").unwrap_or(1.0);
            // 静态表已删行的旧引用（在线构筑携带的过期名称）：追加等于无操作，收益按 0 处理，
            // 不阻断整批收益计算（对齐装配期 `build_buffs` 的静默跳过口径）
            let Some(raw) = payload.buffs.get(name).cloned() else {
                return Ok(0.0);
            };
            let mut buff = crate::models::LeveledBuff::new(raw, level);
            buff.coverage = coverage;
            buff.update_properties();
            Ok(crate::income::calc_income_buff(
                payload,
                base.char_id,
                &base.settings,
                &buff,
                timeline,
                Some(base_value),
            ))
        }
        "buff_remove" => {
            let name = text("name");
            let source = item.get("source");
            Ok(crate::income::calc_equipped_buff_income(
                payload,
                base.char_id,
                &base.settings,
                name,
                source,
                timeline,
                Some(base_value),
            ))
        }
        "effect_set" => {
            let id = item.get("id").and_then(crate::config::json_id).unwrap_or(0);
            let level = num("level").unwrap_or(0.0);
            // 挂载点与上游 `buff.pt` 一致：Weapon 特效走 `w:<id>`，其余（Mod）走 `m:<id>`
            let prefix = if text("owner") == "Weapon" { "w" } else { "m" };
            Ok(crate::income::calc_effect_income(
                payload,
                base.char_id,
                &base.settings,
                prefix,
                id,
                level,
                timeline,
                Some(base_value),
            ))
        }
        "mod_add" => {
            let id = item.get("id").and_then(crate::config::json_id).unwrap_or(0);
            let level = num("level");
            let buff_level = num("buffLevel");
            let Some(source) = payload.mods.get(&id) else {
                return Err(format!("未知 MOD：{id}"));
            };
            let candidate = crate::models::LeveledMod::from_source(source, level, buff_level);
            Ok(crate::income::calc_income_mod(
                payload,
                base.char_id,
                &base.settings,
                &candidate,
                timeline,
                Some(base_value),
            ))
        }
        "mod_replace" => {
            let id = item.get("id").and_then(crate::config::json_id).unwrap_or(0);
            let level = num("level");
            let buff_level = num("buffLevel");
            let index = num("index").unwrap_or(0.0) as usize;
            let key = item
                .get("slot")
                .and_then(crate::income::ModSlotKey::from_json_value)
                .unwrap_or(crate::income::ModSlotKey::Char);
            let Some(source) = payload.mods.get(&id) else {
                return Err(format!("未知 MOD：{id}"));
            };
            let candidate = crate::models::LeveledMod::from_source(source, level, buff_level);
            Ok(crate::income::calc_replacement_mod_income(
                payload,
                base.char_id,
                &base.settings,
                skill_inherit,
                key,
                index,
                &candidate,
                timeline,
                Some(base_value),
            ))
        }
        "mod_remove" => {
            let index = num("index").unwrap_or(0.0) as usize;
            let key = item
                .get("slot")
                .and_then(crate::income::ModSlotKey::from_json_value)
                .unwrap_or(crate::income::ModSlotKey::Char);
            Ok(crate::income::calc_equipped_mod_income(
                payload,
                base.char_id,
                &base.settings,
                skill_inherit,
                key,
                index,
                timeline,
                Some(base_value),
            ))
        }
        "target" => {
            let settings = item
                .get("settings")
                .map(CharSettings::from_json)
                .unwrap_or_else(|| base.settings.clone());
            let char_id = item
                .get("charId")
                .and_then(crate::config::json_id)
                .unwrap_or(base.char_id);
            // 协战侧目标值：按 `createAssistBuildFromSettings` 口径装配 peer（restricted 命名空间、
            // 跨侧装备来源 / `等级来源` 从完整 settings 派生），缺角色 / 无武器 / 缺 loadout 即条目错误。
            let side = match text("side") {
                "" | "main" => None,
                "assist1" => Some(crate::context::AssistSide::Assist1),
                "assist2" => Some(crate::context::AssistSide::Assist2),
                other => return Err(format!("未知构筑位：{other}")),
            };
            match side {
                Some(side) => {
                    let peer =
                        crate::context::assemble_assist_side(payload, &settings, side, char_id)
                            .ok_or_else(|| {
                                "协战侧不可装配：缺角色 / 无武器 / 缺 loadout".to_string()
                            })?;
                    crate::timeline::finish_calculate_peer_try(*peer, timeline)
                }
                None => crate::timeline::calculate_request_try(
                    payload,
                    &BuildRequest {
                        char_id,
                        settings,
                        panels: None,
                        seed: None,
                        timeline: timeline.cloned(),
                    },
                ),
            }
        }
        _ => Ok(0.0),
    }
}
