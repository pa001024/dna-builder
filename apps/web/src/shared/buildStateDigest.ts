/**
 * 「当前构筑快照」的纯文本渲染：装配层在每轮问答开头把它注入 meta_user 前缀，
 * 模型不必为「当前挂的是什么角色 / 目标函数写的是什么」先跑一轮 `build.state()` 探索。
 *
 * 这里是纯函数：采集（读 reactive 宿主）在 `src/utils/build-api.ts`，
 * 本文件只负责把快照数据压成紧凑、稳定、可测试的提示词文本。
 */

import type { BuildState } from "@/utils/build-api.contract"

/** 快照输入：state() 全量快照 + 面板属性键 + 升华装备行 */
export interface BuildDigestInput {
    state: BuildState
    /** 面板属性键（`attributes()` 的键序），写表达式时直接可用 */
    attributeKeys: string[]
    /** 升华装备行（逐件一条，已格式化）；空数组表示未启用或未装备 */
    transcendLines: string[]
}

/** 大数字的中文缩写（与攻略口径一致：亿 / 万） */
export function formatDigestNumber(value: number): string {
    if (!Number.isFinite(value)) {
        return String(value)
    }
    const abs = Math.abs(value)
    if (abs >= 1e8) {
        return `${+(value / 1e8).toFixed(2)}亿`
    }
    if (abs >= 1e4) {
        return `${+(value / 1e4).toFixed(2)}万`
    }
    return `${+value.toPrecision(4)}`
}

/** 自定义变量区的字符预算：表达式可以写很长，超出的部分截断并标注（完整内容仍可用 state() 查） */
const VARIABLES_CHAR_CAP = 2400
/** 面板属性键清单的字符预算 */
const ATTRIBUTE_KEYS_CHAR_CAP = 1200

/**
 * 截断并标注：超出预算时按行保留前缀，附「还有 N 条」。
 * @param lines 行列表
 * @param cap 字符预算
 * @returns 拼接后的文本
 */
function joinCapped(lines: string[], cap: number): string {
    const kept: string[] = []
    let used = 0

    for (const line of lines) {
        if (used + line.length > cap) {
            break
        }
        kept.push(line)
        used += line.length + 1
    }

    const rest = lines.length - kept.length
    if (rest > 0) {
        kept.push(`  …（还有 ${rest} 条，完整内容用 build.state() 查）`)
    }

    return kept.join("\n")
}

/**
 * 渲染构筑快照文本。
 * @param input 快照输入
 * @returns 提示词用的紧凑文本
 */
export function renderBuildStateDigest(input: BuildDigestInput): string {
    const { state, attributeKeys, transcendLines } = input
    const lines: string[] = []

    lines.push(
        `角色 ${state.char}（id ${state.charId}）Lv${state.charLevel}，技能 [E${state.skillLevel[0]}/Q${state.skillLevel[1]}/P${state.skillLevel[2]}]，变体 ${state.variant}（共 ${state.variantCount} 份）`
    )
    lines.push(
        `武器 近战 ${state.melee.name} Lv${state.melee.level}+${state.melee.refine} / 远程 ${state.ranged.name} Lv${state.ranged.level}+${state.ranged.refine}` +
            (state.aura ? `，中枢 ${state.aura.name}` : "")
    )

    for (const type of ["角色", "近战", "远程", "同律"] as const) {
        const mods = state.mods[type]
        const equipped = mods.filter(slot => slot.name).map(slot => `${slot.name}${slot.level === null ? "" : slot.level}`)
        lines.push(`${type}MOD：${equipped.join("、") || "（空）"}`)
    }

    if (state.pet) {
        lines.push(
            `魔灵 ${state.pet.name}（突破 ${state.pet.level}，覆盖率 ${state.pet.coverage}${state.pet.autoCoverage ? "，自动" : ""}）`
        )
    }

    const traits = state.traits.filter(trait => trait.name).map(trait => `${trait.name}${trait.level ?? ""}`)
    if (traits.length) {
        lines.push(`潜质：${traits.join("、")}`)
    }

    if (state.buffs.length) {
        lines.push(
            `BUFF（${state.buffs.length}）：${state.buffs.map(buff => `${buff.name} Lv${buff.level}${buff.coverage === 1 ? "" : ` ×${buff.coverage}`}`).join("、")}`
        )
    }
    if (state.customBuff.length) {
        lines.push(`自定义BUFF：${state.customBuff.map(buff => `${buff.property} ${buff.value}`).join("、")}`)
    }
    if (state.effects.length) {
        lines.push(`特效等级：${state.effects.map(effect => `${effect.name} Lv${effect.level}/${effect.maxLevel}`).join("、")}`)
    }

    for (const slot of [1, 2] as const) {
        const team = state.team[slot]
        if (!team.char) {
            continue
        }
        const assist = team.assist
        lines.push(
            `${slot}号协战 ${team.char}（${team.weapon ?? "无武器"}${assist.enabled ? "，参与合计" : "，不参与合计"}）` +
                (assist.buffs.length ? `，本位BUFF：${assist.buffs.map(buff => `${buff.name} Lv${buff.level}`).join("、")}` : "")
        )
    }

    lines.push(`敌人 ${state.enemy.name} Lv${state.enemy.level} 抗性${state.enemy.resistance}`)
    lines.push(`计算技能 baseName：${state.base || "（空，按目标函数）"}`)

    lines.push(`目标函数：${state.target || "（空，按 伤害 结算）"}`)

    if (state.variables.length) {
        lines.push(`自定义变量（${state.variables.length}）：`)
        lines.push(
            joinCapped(
                state.variables.map(variable => `  ${variable.name} = ${variable.expression}`),
                VARIABLES_CHAR_CAP
            )
        )
    }

    const dot = state.dot
    lines.push(
        `DOT频率（次/秒）：技能${dot.skill} 近战${dot.melee} 远程${dot.ranged} 同律${dot.skillweapon}${dot.forceOwnAdditionalDamage ? "，含自属性追伤" : ""}`
    )

    if (attributeKeys.length) {
        const joined = attributeKeys.join(" ")
        lines.push(
            `面板属性键（写表达式直接用，取值用 (await build.current()).attributes() 查）：${
                joined.length > ATTRIBUTE_KEYS_CHAR_CAP ? `${joined.slice(0, ATTRIBUTE_KEYS_CHAR_CAP)} …` : joined
            }`
        )
    }

    if (transcendLines.length) {
        lines.push(`升华装备：`)
        lines.push(...transcendLines.map(line => `  ${line}`))
    }

    lines.push(`当前目标函数结果：${formatDigestNumber(state.damage)}`)

    return lines.filter(line => line.trim()).join("\n")
}
