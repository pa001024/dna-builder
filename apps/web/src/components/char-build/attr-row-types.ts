/**
 * 属性面板行的结构化模型：`AttrRows.vue` 通用渲染的唯一输入。
 * 角色属性面板（BuildAttrPanel）与武器面板（WeaponTab / AssistWeaponTab）各自只做
 * 「数据 → 模型」的适配，行结构 / tooltip / 拖拽复制全部由通用组件渲染。
 */

/** tooltip 中的一条加成来源（或基础值） */
export interface AttrRowSource {
    /** 来源展示名（已本地化；base 行的 label 由调用方组装） */
    label: string
    /** 已格式化的数值文本（含符号 / 单位 / 乘区标记） */
    value: string
    /** 跨构筑位来源徽标（协战面板标注主控 / 另一协战来源） */
    badge?: string
}

/** 一条属性面板行 */
export interface AttrRowModel {
    /** 唯一键（属性键名） */
    key: string
    /** 行内展示名（已本地化） */
    label: string
    /** 行尾数值文本（已格式化） */
    value: string
    /** 拖拽 / 双击复制的表达式字段（如 近战::攻击!）；空串则关闭交互 */
    expr: string
    /** tooltip 顶部的说明文案（上游 AttrDesc） */
    desc?: string
    /** 展示名旁问号提示（如同律继承攻击的来源说明） */
    labelHint?: string
    /** tooltip 内的来源 / 基础值行 */
    sources: AttrRowSource[]
    /** 目标函数引用高亮 */
    used?: boolean
}
