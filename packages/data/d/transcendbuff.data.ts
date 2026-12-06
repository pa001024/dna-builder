import type { Buff } from "../data-types"
import type { TranscendAffixMapping } from "../transcendBuffs"

/**
 * 升华（DNASeason）手写数值词条与专属词条口径表。
 *
 * 纯数据模块：`TRANSCEND_BUFFS`（手写 BUFF）与 `UNIQUE_AFFIX_MAP`（专属词条映射），
 * 由数据包收录（`tools/data-pack.ts` 扫描 `d` 下的 `*.data.ts`，module key `transcendbuff.data`）。
 * 类型与派生索引留在 `packages/data/transcendBuffs.ts`；BUFF 形状复用既有 `Buff`，
 * 由 `transcend.ts` 直接构造 `LeveledBuff` 注入构筑，不写进 `buff.data.ts`。
 *
 * 口径：每条专属词条要么自动映射引擎属性（exact），要么在手写表里登记（handwritten）；
 * 手写表必须显式给出 `partial` 与 `included` / `excluded`，不允许用覆盖率假设含糊带过。
 * 展示数值默认由 `buffs` 引用的手写 BUFF 属性表推导（scope 取 BUFF 的 `技能` / `tag`），
 * `values` 只保留推导不出来的覆写行（labelKey 展示文案 / flat 单位 / display 文本 / 空数组抑制推导）。
 */

/** Plan 4 手写词条：属性值支持表达式（随构筑属性求值，见 LeveledBuff.applyAttr） */
export const TRANSCEND_BUFFS: Buff[] = [
    {
        名称: "升华·螺旋跃击",
        描述: "螺旋飞跃后的下一次下落攻击伤害提高。",
        attr: {
            下落增伤: 9,
        },
    },
    {
        名称: "升华·连击暴击",
        描述: "普通攻击连击点数满且生命值高于 80% 时，有 32% 概率使本次伤害翻倍（按期望折算）。",
        条件勾选: "生命值高于 80%（32% 概率翻倍）",
        attr: {
            近战普攻独立增伤: 0.32,
        },
    },
    {
        名称: "升华·弹药补给箱",
        描述: "每累计消耗 50 点神智掉落 1 个弹药补给箱（补给机制，无战斗属性）。",
    },
    {
        名称: "升华·耐久转化",
        描述: "技能耐久超过 100% 的部分按 2.373% 转化为独立增伤。",
        attr: {
            // 转化无上限：减益（扣除）与增益（转化）都按上限前合计 `原技能耐久` 求值
            技能耐久: "min(0,1-原技能耐久)",
            独立增伤: "0.02373*max(0,原技能耐久!-1)",
        },
    },
    {
        名称: "升华·范围转化",
        描述: "技能范围超过 100% 的部分按 4.858% 转化为独立增伤。",
        attr: {
            技能范围: "min(0,1-原技能范围)",
            独立增伤: "0.04858*max(0,原技能范围!-1)",
        },
    },
    {
        名称: "升华·效益转化",
        描述: "技能效益超过 100% 的部分按 5.6417% 转化为独立增伤。",
        attr: {
            技能效益: "min(0,1-原技能效益)",
            独立增伤: "0.056417*max(0,原技能效益!-1)",
        },
    },
    {
        名称: "升华·召唤破防",
        描述: "水属性角色的召唤物造成伤害时无视目标部分防御。",
        // 条件 BUFF：只对水属性角色生效；官方只作用于召唤物伤害字段，按字段标签「召唤物」限定
        条件: { 属性: "水" },
        tag: ["召唤物"],
        attr: {
            技能无视防御: 0.175,
        },
    },
    {
        名称: "升华·火属性弱点",
        描述: "技能伤害命中时概率为目标附加火属性弱点（与敌人抗性同区加算），按高频技能满覆盖的上界计入。",
        条件勾选: "目标已挂火属性弱点（8 秒）",
        条件: { 属性: "火" },
        attr: {
            火属性弱点: 0.54,
        },
    },
    {
        名称: "升华·充盈转武伤",
        描述: "风属性角色充盈威力超过 100% 的部分按 11.1% 转化为武器伤害。",
        条件: { 属性: "风" },
        attr: {
            // 上游 LuaPassive S1_C07_WindWeaponOverload：Bonus=(HyperTriggerRate-BaseSubtract 1)×BonusCoefficient 0.111，
            // 仅 Weapon tag 命中时 AddGlobalDamageRate(1+Bonus, RateZone="Normal") —— Normal 区即普通增伤池，非独立倍率
            武器伤害: "0.111*max(0,充盈威力-1)",
        },
    },
    {
        名称: "升华·雷鸣重复",
        描述: "雷属性角色技能伤害有 33.3% 概率重复结算，按重复概率折算计入。",
        条件: { 属性: "雷" },
        attr: {
            技能独立增伤: 0.333,
        },
    },
    {
        名称: "升华·光耀紊乱",
        描述: "触发紊乱后的技能伤害提高，按 10 秒持续期内全覆盖计入。",
        条件勾选: "已触发紊乱（10 秒内）",
        条件: { 属性: "光" },
        attr: {
            技能伤害: 5.15,
        },
    },
    {
        名称: "升华·随机属性追伤",
        描述: "暗属性角色武器伤害命中时叠随机属性追伤，按每种属性满 10 层计入。",
        条件勾选: "六属性追伤已满 10 层（12 秒内）",
        条件: { 属性: "暗" },
        attr: {
            火属性追伤: 0.64,
            水属性追伤: 0.64,
            雷属性追伤: 0.64,
            风属性追伤: 0.64,
            光属性追伤: 0.64,
            暗属性追伤: 0.64,
        },
    },
    {
        名称: "升华·闪避移速",
        描述: "闪避后移动速度提高 30%，持续 5 秒（移速只作展示，不参与伤害）。",
        attr: {
            移动速度: 0.3,
        },
    },
    {
        名称: "升华·净疗穿透",
        描述: "造成治疗效果时使其他队友获得全属性穿透。",
        条件勾选: "治疗覆盖中（8 秒）",
        // 治疗目标按其他队友建模；Buff 9014 挂目标身是同一实例：多来源实测只刷新不叠加（single 全队只保留最早一份）
        条件: { 队友: "other", 属性: "all", 叠加: "single" },
        attr: {
            属性穿透: 0.75,
        },
    },
    {
        名称: "升华·激昂号令",
        描述: "释放终结技后使其他构筑位获得昂扬与技能速度（自身不获得）。",
        条件: { 队友: "other", 属性: "all" },
        attr: {
            昂扬: 4.3,
            技能速度: 0.8,
        },
    },
    {
        名称: "升华·芙罗拉重奏",
        描述: "芙罗拉[重奏]超高时自动叠[交响]，[交响]命中少目标时额外获得连击点，根源改为消耗[交响]叠[花刺]。",
        条件勾选: "重奏 > 36 层",
    },
    {
        名称: "升华·妮弗尔送葬",
        描述: "妮弗尔夫人[啼鸣交织]触发的[月猎]/[日食]可被雾海安魂提升，并按概率增加[送葬]次数与持续时间。",
        条件勾选: "送葬状态（啼鸣交织触发）",
        // 条件 BUFF：每次啼鸣交织按 60% 概率额外释放 1 次月猎/日食；按期望折算为技能倍率乘数
        技能: "月猎|日食",
        attr: {
            技能倍率乘数: 0.6,
        },
    },
    {
        名称: "升华·妮弗尔固化",
        描述: "妮弗尔夫人释放[日食]后不再切换至[月猎]。",
    },
    {
        名称: "升华·月猎强化",
        描述: "妮弗尔夫人[月猎]伤害提升 150%，且释放后不再切换至[日食]。",
        // 条件 BUFF：官方只提升 [月猎] 字段，按字段名限定，不参与全局属性汇总
        技能: "月猎",
        attr: {
            技能伤害: 1.5,
        },
    },
    {
        名称: "升华·遨游永续",
        描述: "遨游层数达 10 层时获得技能速度提高 120%。",
        attr: {
            技能速度: 1.2,
        },
    },
    {
        名称: "升华·午后独立",
        描述: "菲娜[在一个暖和的午后]替换为[夜莺]炮塔：每 0.5 秒消耗 5 发弹药造成一次伤害（视为远程武器伤害），并使本技能伤害提高 3%（独立，最多叠 10 层），按满层 30% 计入。",
        技能替换: {
            "180101": {
                描述: "消耗相等于远程武器[最大弹药量]10.0%的弹夹弹药（上限5发），对前方范围内的敌人造成[消耗量×34.0%]光属性伤害，视为远程武器伤害，并使此次技能造成的伤害提高3.0%（独立），最多叠加10次。随后[夜莺]留在原地，每0.5秒重复上述效果，长按释放此技能或弹夹内剩余弹药为0时结束并重置伤害提高效果。",
                字段: [
                    {
                        名称: "神智消耗",
                        影响: "技能效益",
                        值: 15,
                        格式: "{}",
                    },
                    {
                        名称: "伤害",
                        值: 1.7,
                        tag: ["远程", "武器", "战技"],
                        削韧: 15,
                    },
                    {
                        名称: "伤害半径",
                        影响: "技能范围",
                        值: 6,
                        格式: "{}米",
                    },
                ],
            },
        },
        // 条件 BUFF：官方只提升此次战技（Skill1）造成的伤害，按字段标签「战技」限定，不参与全局属性汇总；
        // 变体命中 tag 为 Ranged/Weapon/Skill1 走武器伤害池，独立乘区按全池生效的「独立增伤」计入而非「技能独立增伤」；
        // 不带条件勾选：勾选关闭会把同 BUFF 携带的整条技能替换一并撤下（勾选只服务可选上限假设，替换是机制本体）
        tag: ["战技"],
        attr: {
            独立增伤: 0.3,
        },
    },
    {
        名称: "升华·下午茶强化",
        描述: "菲娜[喧闹下午茶]强化：[夜莺][猎犬][独角兽][蝴蝶]同时出场，为自身和队友附加 4 种对应属性的 20% 追加伤害（单一增益），每 2 秒对领域内敌人造成 267% 对应属性伤害各 1 次（视为远程武器伤害）。",
        技能替换: {
            "180102": {
                描述: "[夜莺][猎犬][独角兽][蝴蝶]同时出场，为自身和队友附加4种对应属性的20.0%追加伤害（单一增益），每2.0秒对领域内敌人造成267.0%对应属性伤害各1次，视为远程武器伤害，并触发1次[“故事还没有结束”]（需解锁）。领域持续期间，受到伤害时不会产生僵直，取消领域切换及[“在一个暖和的午后”]的变化效果。",
                字段: [
                    {
                        名称: "神智消耗",
                        影响: "技能效益",
                        值: 10,
                        格式: "{}",
                    },
                    {
                        名称: "每秒神智消耗",
                        影响: "技能效益,技能耐久",
                        值: 12,
                        格式: "{}",
                    },
                    {
                        名称: "[喧闹下午茶]效果半径",
                        影响: "技能范围",
                        值: 10,
                        格式: "{}米",
                    },
                    {
                        // 强化领域每 2 秒水/火/雷/风各一跳 267%（DamageTag Skill2/Weapon/Ranged，ATK_Ranged 基数）：
                        // 四跳无法分元素建模，按合并倍率 4×267% 计入同一伤害字段（无影响管线，不吃技能威力）
                        名称: "持续伤害",
                        值: 10.68,
                        tag: ["远程", "武器", "终结技"],
                    },
                    {
                        // 强化追伤固定 20%（上游 Buff 180151，与等级无关）：替换原版随技能等级的追加伤害倍率数组，
                        // 供「菲娜Q」等动态表达式按字段口径读到强化后的单一增益数值
                        名称: "追加伤害倍率",
                        值: 0.2,
                    },
                ],
            },
        },
    },
    {
        名称: "升华·切割齿轮",
        描述: "[切割齿轮]子弹攻击倍率提升 120%，多重射击转为延长主弹片持续时间。",
        // 导出字段是源技能原值镜像，不能表达官方 +120% 子弹倍率：保留源字段不覆盖
        技能替换: {
            "2040601": { 保留源字段: true },
        },
        // 条件 BUFF：只提升切割齿轮的子弹字段系数；tag 限定武器，避免命中其他霰弹枪的同名字段
        技能: "子弹伤害",
        tag: ["Shotgun20406"],
        attr: {
            技能倍率乘数: 1.2,
        },
    },
    {
        名称: "升华·海月水母追击",
        描述: "丽蓓卡[海月水母]攻击时概率追加一次高倍率水属性伤害（按每次攻击的期望折算）。",
        // 条件 BUFF：只作用于海月水母的攻击字段；30% × 12000% 的期望 3600% 按技能倍率加数计入
        技能: "召唤物伤害",
        tag: ["召唤物"],
        attr: {
            技能倍率加数: 36,
        },
    },
    {
        名称: "升华·九针无上限",
        描述: "扶疏[九针治未]提供的技能威力提高移除上限（实际收益取决于叠层）。",
        条件: { 队友: "other", 属性: "all" },
        // 与「扶疏Q」的 min(…, 120%) 模型互补：只补超出上限的部分，合计等于未封顶值
        attr: {
            技能威力: "max(0, 扶疏::技能威力 * 形与神俱::[九针治未]技能威力提高 - 形与神俱::[九针治未]技能威力提高上限)",
        },
    },
    {
        名称: "升华·形神穿透",
        描述: "扶疏释放[形与神俱]时按自身技能威力的 3.36% 获得全属性穿透。",
        attr: {
            属性穿透: "0.0336*技能威力",
        },
    },
    {
        名称: "升华·四属追伤",
        描述: "扶疏[形与神俱]攻速提高期间获得水、火、风、雷四属性追加伤害，每种 100%。",
        attr: {
            水属性追伤: 1.0,
            火属性追伤: 1.0,
            风属性追伤: 1.0,
            雷属性追伤: 1.0,
        },
    },
    {
        名称: "升华·高温清扫",
        描述: "希尔妲[高温清扫]改为[清扫机]自动射击：间隔 0.2 秒、单发倍率 903.6%，按原 3 秒射击间隔折算 15 发。",
        条件勾选: "0.2 秒自动射击（替换后技能）",
        // 替换的是终结技[倾情服务]的[清扫机]射击伤害：903.552% × 15（0.2 秒相对原 3 秒的射击频率）
        技能替换: {
            "310202": {
                字段改写: {
                    "[轻型清扫机]伤害": { 值: 9.03552 * 15 },
                    "[重型清扫机]伤害": { 值: 9.03552 * 15 },
                },
            },
        },
    },
    {
        名称: "升华·优雅怒意",
        描述: "优雅怒意持续期间造成的伤害提高 200%，弹夹清空时自动装填。",
        attr: {
            增伤: 2,
        },
    },
    {
        名称: "升华·猫猫头模式",
        描述: "卡嘉[猫猫头出击！]改为自身操控[猫猫头炮台]，速射/贯穿/轰炸模式伤害倍率分别提高。",
    },
    {
        名称: "升华·猫猫头速射",
        描述: "自身操控的[速射模式]相对小型炮台伤害倍率提高 319.3%。",
        技能: "^\\[速射模式\\]伤害$",
        attr: {
            技能倍率乘数: 3.193,
        },
    },
    {
        名称: "升华·猫猫头贯穿",
        描述: "自身操控的[贯穿模式]相对小型炮台伤害倍率提高 408.9%。",
        技能: "^\\[贯穿模式\\]伤害$",
        attr: {
            技能倍率乘数: 4.089,
        },
    },
    {
        名称: "升华·猫猫头轰炸",
        描述: "自身操控的[轰炸模式]相对小型炮台伤害倍率提高 508.2%。",
        技能: "^\\[轰炸模式\\]伤害$",
        attr: {
            技能倍率乘数: 5.082,
        },
    },
    {
        名称: "升华·火紊乱追击",
        描述: "卡嘉[毁灭灵感]高于 300 时，[猫猫头炮台]消耗目标火属性紊乱追加一次火属性充盈伤害。",
        条件勾选: "目标有火属性紊乱（毁灭灵感 > 300）",
        // 条件 BUFF：炮台每次命中消耗 1 层火属性紊乱追加 700% 火属性充盈伤害；
        // 充盈伤害另吃充盈威力乘区（字段 tag 不含「充盈」），故加数 = 7 × 充盈威力
        tag: ["KajiaPaotai"],
        attr: {
            技能倍率加数: "7*充盈威力",
        },
    },
    {
        名称: "升华·星河破防",
        描述: "煜明连击等级 S 释放[星河寥落]时，伤害无视目标 100% 防御并消耗全部连击点数。",
        // 条件 BUFF：官方只作用于 [星河寥落] 下落攻击字段，字段名 + 字段标签同时限定
        技能: "星河寥落",
        tag: ["下落攻击"],
        attr: {
            无视防御: 1.0,
        },
    },
    {
        名称: "升华·花宴独立",
        描述: "每轮射击仅消耗 1 枚子弹，并按技能威力属性值获得独立增伤。",
        // 条件 BUFF：tag「爆炸」只存在于远程武器的攻击字段（炽枪的花宴为爆炸 / 二段爆炸 / 三段爆炸伤害），
        // 角色技能字段（含菲娜「视为远程武器伤害」与玛尔洁同名字段）均不带该 tag；其余带爆炸 tag 的榴炮 / 霰弹枪由武器准入排除
        tag: ["爆炸"],
        attr: {
            独立增伤: "0.0584488560441114*技能威力",
        },
    },
]

/**
 * Plan 4 手写词条（affixId）→ 本地建模口径。
 * 覆盖全部 38 条 handwritten 词条：展示数值由 `buffs` 引用的手写 BUFF 属性表推导；
 * 属性词条（生命回复）与展示-only 行（320301 / 320302 / 210101）用 `values` 登记覆写，
 * 240101 用空数组覆写抑制推导（跨角色占位符表达式只参与计算）。
 */
export const UNIQUE_AFFIX_MAP: Record<number, TranscendAffixMapping> = {
    2001: {
        buffs: ["升华·螺旋跃击"],
        status: "handwritten",
        effect: { target: "self", trigger: "spiral-leap", duration: 20 },
        included: ["下落攻击增伤"],
        note: "Zone Normal 仅 FallAttack tag",
    },
    2002: {
        buffs: ["升华·连击暴击"],
        status: "handwritten",
        effect: { target: "self", trigger: "combo", chance: 0.32 },
        partial: true,
        included: ["普攻独立增伤"],
        excluded: ["单次命中暴击率"],
        note: "0.32 已含 32% 概率 ×2 的期望（含生命值高于 80% 的翻倍概率）；条件可在特效设置取消勾选；官方 +100 个百分点暴击率只作用于单次命中，面板暴击无法表达",
    },
    2003: {
        buffs: ["升华·弹药补给箱"],
        status: "handwritten",
        effect: { target: "self", trigger: "passive" },
        partial: true,
        excluded: ["弹药补给箱"],
        note: "补给机制无战斗属性",
    },
    2004: {
        buffs: ["升华·耐久转化"],
        status: "handwritten",
        effect: { target: "self", trigger: "passive" },
        included: ["独立增伤"],
    },
    2005: {
        buffs: ["升华·范围转化"],
        status: "handwritten",
        effect: { target: "self", trigger: "passive" },
        included: ["独立增伤"],
    },
    2006: {
        buffs: ["升华·效益转化"],
        status: "handwritten",
        effect: { target: "self", trigger: "passive" },
        included: ["独立增伤"],
    },
    2007: {
        buffs: ["升华·召唤破防"],
        status: "handwritten",
        effect: { target: "summon", trigger: "passive" },
        included: ["技能无视防御"],
        note: "水属性角色的召唤物伤害字段无视 17.5% 防御（技能无视防御按 tag 召唤物 限定）",
    },
    2008: {
        buffs: ["升华·火属性弱点"],
        status: "handwritten",
        effect: { target: "enemy", trigger: "skill-hit", chance: 0.25, duration: 8 },
        partial: true,
        included: ["火属性弱点"],
        excluded: ["目标减益", "覆盖率"],
        note: "官方为 25% 概率施加 8 秒目标火属性弱点（FireDamagedRate，与敌人抗性同区加算）；当前按 100% 覆盖上界计入，可在特效设置取消勾选",
    },
    2009: {
        buffs: ["升华·充盈转武伤"],
        status: "handwritten",
        effect: { target: "self", trigger: "passive" },
        included: ["武器伤害"],
    },
    2010: {
        buffs: ["升华·雷鸣重复"],
        status: "handwritten",
        effect: { target: "self", trigger: "skill-hit", chance: 0.333 },
        included: ["技能独立增伤"],
        note: "按 33.3% 重复概率折算计入；MaxRepeat=1 已覆盖重复上限",
    },
    2011: {
        buffs: ["升华·光耀紊乱"],
        status: "handwritten",
        effect: { target: "self", trigger: "disorder", duration: 10 },
        partial: true,
        included: ["技能伤害"],
        excluded: ["紊乱触发覆盖率"],
        note: "按 10 秒持续期内全覆盖计入（上界），可在特效设置取消勾选",
    },
    2012: {
        buffs: ["升华·随机属性追伤"],
        status: "handwritten",
        effect: { target: "self", trigger: "weapon-hit", chance: 0.25, duration: 12, maxLayers: 10 },
        partial: true,
        included: ["火属性追伤", "水属性追伤", "雷属性追伤", "风属性追伤", "光属性追伤", "暗属性追伤"],
        excluded: ["武器命中覆盖率"],
        note: "随机属性按六属性追伤各满 10 层 × 6.4% 计入（上界），可在特效设置取消勾选",
    },
    2013: {
        buffs: ["升华·闪避移速"],
        status: "handwritten",
        effect: { target: "self", trigger: "dodge", duration: 5 },
        included: ["移动速度"],
        note: "移动速度只作展示，不参与伤害",
    },
    2014: {
        buffs: ["升华·净疗穿透"],
        status: "handwritten",
        effect: { target: "other", trigger: "heal", duration: 8 },
        partial: true,
        included: ["属性穿透"],
        excluded: ["覆盖率"],
        note: "官方在治疗时给其他队友挂 8 秒全属性穿透；本地按 8 秒内满覆盖计入（偏高），可在特效设置取消勾选",
    },
    2015: {
        buffs: ["升华·激昂号令"],
        status: "handwritten",
        effect: { target: "other", trigger: "ultimate", duration: -1 },
        included: ["昂扬", "技能速度"],
        note: "仅其他构筑位；每名装备者各提供一份，不同来源可叠加，自身不获得",
    },
    110201: {
        buffs: ["升华·芙罗拉重奏"],
        status: "handwritten",
        effect: { target: "self", trigger: "passive" },
        partial: true,
        excluded: ["连击点数", "技能效果替换"],
        note: "[重奏]大于 36 层时的[交响]生成、连击点数与[花刺]为资源/循环机制，未直接计入伤害；可在特效设置取消勾选",
    },
    150201: {
        buffs: ["升华·妮弗尔送葬"],
        status: "handwritten",
        effect: { target: "self", trigger: "passive", chance: 0.6 },
        partial: true,
        included: ["技能倍率乘数"],
        excluded: ["雾海安魂", "送葬"],
        note: "每次[啼鸣交织]有 60% 概率额外释放 1 次[月猎]/[日食]；按期望 +60% 技能倍率计入（字段名 月猎|日食 限定），送葬持续时间延长 0.5 秒未建模；可在特效设置取消勾选",
    },
    150202: {
        buffs: ["升华·妮弗尔固化"],
        status: "handwritten",
        effect: { target: "self", trigger: "passive" },
        partial: true,
        excluded: ["技能效果替换"],
        note: "机制类效果，未建模",
    },
    150203: {
        buffs: ["升华·月猎强化"],
        status: "handwritten",
        effect: { target: "self", trigger: "passive" },
        partial: true,
        included: ["技能伤害"],
        excluded: ["技能效果替换"],
        note: "[月猎]伤害按技能伤害计入，仅命中[月猎]字段（字段名限定）；替换参数未导出",
    },
    150401: {
        buffs: ["升华·遨游永续"],
        status: "handwritten",
        effect: { target: "self", trigger: "passive", maxLayers: 10 },
        partial: true,
        included: ["技能速度"],
        excluded: ["遨游永续", "剑如虹弹药"],
        note: "遨游 10 层技能速度 +120% 计入；永续与弹药 3 枚属蓝图逻辑，未建模",
    },
    180101: {
        buffs: ["升华·午后独立"],
        status: "handwritten",
        effect: { target: "self", trigger: "skill-hit", maxLayers: 10 },
        partial: true,
        included: ["技能替换", "独立增伤"],
        excluded: ["弹药消耗", "叠层递增", "夜莺重复"],
        note: "战技替换为夜莺炮塔：每 tick 倍率按上限 34%×5 计入（耗弹 = min(floor(备弹×10%), 5, 弹匣余弹)，备弹不足 50 的武器每 tick 倍率更低），走武器伤害池；3%/层独立增伤按满层 30% 计入；弹匣/余弹决定持续时长、逐层递增过程未建模",
    },
    180102: {
        buffs: ["升华·下午茶强化"],
        status: "handwritten",
        // 空数组覆写：数值全部走替换后技能字段（追伤倍率 / 持续伤害），属性推导无可展示行
        values: [],
        effect: { target: "all", trigger: "passive" },
        partial: true,
        included: ["技能替换", "四属性追伤", "四属性领域伤害"],
        excluded: ["领域切换取消", "受击僵直免疫", "故事还没有结束联动"],
        note: "终结技替换为强化领域：追伤固定 20%（替换字段供「菲娜Q」表达式读取，不再另设追伤 BUFF 以免双计）；每 2 秒四属性各 267%（Skill2/Weapon/Ranged，ATK_Ranged 基数）合并按 1068% 计入持续伤害字段、走武器伤害池（无法分元素结算）；原版随等级的领域 DoT 与追伤倍率随替换移除；僵直免疫、取消切换/E 联动、[故事还没有结束]每秒触发（只影响梦笔生花增益覆盖率）未建模",
    },
    2040601: {
        buffs: ["升华·切割齿轮"],
        status: "handwritten",
        weaponIds: [20406],
        effect: { target: "self", trigger: "weapon-hit" },
        partial: true,
        included: ["武器限定", "技能替换", "子弹攻击倍率"],
        excluded: ["多重射击机制", "主弹片持续时间", "主弹片最多 3 枚"],
        note: "切割齿轮武器专属：未装备切割齿轮时整条词条不生效；子弹攻击倍率 +120% 按字段系数 ×2.2 计入（tag Shotgun20406 限定，仅命中[子弹伤害]）；多重射击改为主弹片持续时间与同时最多 3 枚的机制未建模",
    },
    210101: {
        buffs: ["升华·海月水母追击"],
        status: "handwritten",
        values: [{ name: "技能倍率加数", value: 36, unit: "flat", display: "30% × 12000% = 36", scope: { field: "召唤物伤害" } }],
        effect: { target: "summon", trigger: "skill-hit", chance: 0.3 },
        included: ["12000% 水属性伤害", "召唤物攻击频率覆盖率"],
        note: "30% 概率追加一次 12000% 水属性伤害：按每次海月水母攻击的期望折算（30% × 120）计入召唤物伤害字段的技能倍率加数，与字段同享技能威力 / 召唤物 / 技能乘区",
    },
    240101: {
        buffs: ["升华·九针无上限"],
        status: "handwritten",
        // 空数组覆写：跨角色占位符表达式（扶疏::技能威力 / 形与神俱::…）只参与计算，不作展示
        values: [],
        effect: { target: "other", trigger: "passive" },
        included: ["九针层数上限"],
        note: "按扶疏最终技能威力 × [九针治未]比例计算；本词条补足超过 120% 上限的部分，随叠层与来源面板变化",
    },
    240102: {
        buffs: ["升华·形神穿透"],
        status: "handwritten",
        effect: { target: "self", trigger: "passive" },
        partial: true,
        included: ["属性穿透"],
        excluded: ["队友九针移除"],
        note: "上游 S0EquipRate=0.0336；队友九针移除未建模",
    },
    240103: {
        buffs: ["升华·四属追伤"],
        status: "handwritten",
        effect: { target: "self", trigger: "passive" },
        partial: true,
        included: ["水属性追伤", "火属性追伤", "风属性追伤", "雷属性追伤", "四属性追伤"],
        excluded: ["形与神俱攻速条件"],
        note: "对齐 Buff[240128] 四条元素追伤；四属性各额外造成一段可触发额外效果的属性伤害",
    },
    310201: {
        buffs: ["升华·高温清扫"],
        status: "handwritten",
        effect: { target: "self", trigger: "passive" },
        partial: true,
        included: ["技能替换", "903.6% 倍率", "0.2 射击间隔"],
        excluded: ["技能效果替换"],
        note: "技能替换：[倾情服务]的[轻型清扫机]/[重型清扫机]射击伤害按 903.552% × 15 折算（上游 SkillEffects 310234 的 903.6% 为 0.2 秒单发倍率，原 3 秒射击间隔对应 15 发）；光束替换为自动射击的技能效果未建模；可在特效设置取消勾选（取消后回到基础数值）",
    },
    310202: {
        buffs: ["升华·优雅怒意"],
        status: "handwritten",
        effect: { target: "self", trigger: "passive" },
        partial: true,
        included: ["增伤"],
        excluded: ["覆盖率", "自动装填"],
        note: "增伤 200% 计入；持续期覆盖率与自动装填未建模",
    },
    3202: {
        buffs: [],
        status: "handwritten",
        values: [{ name: "生命回复", value: 12, unit: "flat" }],
        included: ["生命回复"],
        excluded: ["生存属性不计入伤害"],
        note: "生命回复由属性映射产出，只作展示",
    },
    3212: {
        buffs: [],
        status: "handwritten",
        values: [{ name: "生命回复", value: 24, unit: "flat" }],
        included: ["生命回复"],
        excluded: ["生存属性不计入伤害"],
        note: "生命回复由属性映射产出，只作展示",
    },
    3222: {
        buffs: [],
        status: "handwritten",
        values: [{ name: "生命回复", value: 36, unit: "flat" }],
        included: ["生命回复"],
        excluded: ["生存属性不计入伤害"],
        note: "生命回复由属性映射产出，只作展示",
    },
    3232: {
        buffs: [],
        status: "handwritten",
        values: [{ name: "生命回复", value: 48, unit: "flat" }],
        included: ["生命回复"],
        excluded: ["生存属性不计入伤害"],
        note: "生命回复由属性映射产出，只作展示",
    },
    3242: {
        buffs: [],
        status: "handwritten",
        values: [{ name: "生命回复", value: 60, unit: "flat" }],
        included: ["生命回复"],
        excluded: ["生存属性不计入伤害"],
        note: "生命回复由属性映射产出，只作展示",
    },
    320301: {
        buffs: ["升华·猫猫头模式", "升华·猫猫头速射", "升华·猫猫头贯穿", "升华·猫猫头轰炸"],
        status: "handwritten",
        values: [
            { name: "速射模式倍率", value: 3.193, labelKey: "db-transcendence.gear.mode_rapid" },
            { name: "贯穿模式倍率", value: 4.089, labelKey: "db-transcendence.gear.mode_pierce" },
            { name: "轰炸模式倍率", value: 5.082, labelKey: "db-transcendence.gear.mode_bombard" },
        ],
        effect: { target: "self", trigger: "passive" },
        partial: true,
        included: ["技能替换", "速射/贯穿/轰炸模式倍率"],
        excluded: ["炮台形态改动"],
        note: "技能替换按上游目标技能应用；三种模式按字段名条件倍率计入（速射×4.193 / 贯穿×5.089 / 轰炸×6.082），炮台不再消耗毁灭灵感 / 生成小型炮台 / 提供增益",
    },
    320302: {
        buffs: ["升华·火紊乱追击"],
        status: "handwritten",
        values: [
            {
                name: "700% 追加伤害",
                labelKey: "db-transcendence.gear.coverage.bonus_dmg_700",
                value: 7,
                unit: "flat",
                display: "700%",
            },
        ],
        effect: { target: "enemy", trigger: "disorder" },
        partial: true,
        included: ["700% 追加伤害"],
        excluded: ["火属性紊乱层数"],
        note: "消耗 1 层火属性紊乱追加一次 700% 火属性充盈伤害；按每次炮台命中均可触发（技能倍率加数 7，tag KajiaPaotai），紊乱层数供给未建模；可在特效设置取消勾选",
    },
    420101: {
        buffs: ["升华·星河破防"],
        status: "handwritten",
        effect: { target: "enemy", trigger: "combo" },
        partial: true,
        included: ["无视防御"],
        excluded: ["连击等级 S"],
        note: "官方 DamageIgnoreDefence 只作用于 [星河寥落] 下落攻击字段（字段名 + tag 下落攻击 限定）；连击等级 S 条件未建模，按始终生效计入",
    },
    2030301: {
        buffs: ["升华·花宴独立"],
        status: "handwritten",
        weaponIds: [20302],
        effect: { target: "self", trigger: "weapon-hit" },
        partial: true,
        included: ["武器限定", "独立增伤"],
        excluded: ["每轮 1 弹"],
        note: "炽枪的花宴武器专属：未装备该武器时整条词条不生效；独立增伤公式精确，按 tag 爆炸限定只命中花宴三条攻击字段（近战 / 技能 / 其他武器均不吃），每轮只耗 1 弹未建模",
    },
}
