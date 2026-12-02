/**
 * 特效不可控条件文案 → i18n 键。
 * 数据侧 `条件勾选` 存中文 label（与 effect.data 同口径），展示时按此表取词；
 * 未登记的 label 原样返回，兼容数据包新增条件。
 */
const CONDITION_LABEL_KEYS: Record<string, string> = {
    被治疗效果: "effect-settings.condition_healing_received",
    受到伤害: "effect-settings.condition_take_damage",
    击败敌人: "effect-settings.condition_defeat_enemy",
    敌人等级高于自身: "effect-settings.condition_enemy_higher_level",
    "生命值高于 80%（32% 概率翻倍）": "effect-settings.condition_hp80",
    "目标已挂火属性弱点（8 秒）": "effect-settings.condition_fire_weakness",
    "已触发紊乱（10 秒内）": "effect-settings.condition_disorder",
    "六属性追伤已满 10 层（12 秒内）": "effect-settings.condition_bonus_damage_full",
    "治疗覆盖中（8 秒）": "effect-settings.condition_healing",
    "重奏 > 36 层": "effect-settings.condition_symphony",
    "送葬状态（啼鸣交织触发）": "effect-settings.condition_funeral",
    "0.2 秒自动射击（替换后技能）": "effect-settings.condition_auto_fire",
    "目标有火属性紊乱（毁灭灵感 > 300）": "effect-settings.condition_fire_disorder",
}

/**
 * 取条件文案的 i18n 键。
 * @param label 数据侧条件 label
 * @returns i18n 键；未登记时为原 label
 */
export function effectConditionKey(label: string): string {
    return CONDITION_LABEL_KEYS[label] ?? label
}
