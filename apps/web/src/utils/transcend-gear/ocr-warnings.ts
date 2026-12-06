import type { GearOcrWarning, GearOcrWarningCode } from "./ocr-import"

/** 警告 code → 六语言文案键（detail 只作参数）；OCR 导入弹窗与槽位选择器共用 */
export const GEAR_OCR_WARNING_KEYS: Record<GearOcrWarningCode, string> = {
    slot_missing: "transcend-build.gear_ocr_warn_slot_missing",
    strength_missing: "transcend-build.gear_ocr_warn_strength_missing",
    name_missing: "transcend-build.gear_ocr_warn_name_missing",
    base_affix_missing: "transcend-build.gear_ocr_warn_base_affix_missing",
    unique_affix_missing: "transcend-build.gear_ocr_warn_unique_affix_missing",
    affix_unmatched: "transcend-build.gear_ocr_warn_affix_unmatched",
    affix_duplicate: "transcend-build.gear_ocr_warn_affix_duplicate",
    affix_out_of_pool: "transcend-build.gear_ocr_warn_affix_out_of_pool",
    affix_value_uncertain: "transcend-build.gear_ocr_warn_affix_value_uncertain",
    ancient_inferred: "transcend-build.gear_ocr_warn_ancient_inferred",
    final_masterwork_inferred: "transcend-build.gear_ocr_warn_final_masterwork_inferred",
    rarity_inferred: "transcend-build.gear_ocr_warn_rarity_inferred",
    text_unparsed: "transcend-build.gear_ocr_warn_text_unparsed",
}

/**
 * 警告文案：按 code 映射 i18n，detail 只作参数；无 detail 时去掉模板尾部的冒号。
 * @param warning 结构化警告
 * @param translate 界面文案翻译函数
 * @returns 当前语言文案
 */
export function formatGearOcrWarning(
    warning: GearOcrWarning,
    translate: (key: string, options?: Record<string, unknown>) => string
): string {
    const key = GEAR_OCR_WARNING_KEYS[warning.code] ?? "transcend-build.gear_ocr_warnings"
    const text = translate(key, { detail: warning.detail ?? "" })
    return warning.detail ? text : text.replace(/[\s:：]+$/, "")
}
