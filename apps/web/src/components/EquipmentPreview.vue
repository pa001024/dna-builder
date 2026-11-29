<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { computed } from "vue"
import { useAttrI18n } from "@/composables/useAttrI18n"
import type { CharSettings } from "@/composables/useCharSettings"
import { useGameText } from "@/composables/useGameText"
import type { CharAttr, CharBuild } from "@/data"
import { formatSkillLevelBonus, isAttrValueVisible, isSkillLevelAttrKey } from "@/data/skillLevels"
import { formatSkillProp } from "@/util"
import { getBuffDisplayName } from "@/utils/transcendence-display"

const props = defineProps<{
    charBuild: CharBuild
    attributes: CharAttr
    charName: string
    charSettings: CharSettings // readonly
}>()

const { getAttrName } = useAttrI18n()
const { gt } = useGameText()
const { t } = useTranslation()

/**
 * BUFF 展示名：合成升华名称（`升华装备·槽型·属性`）逐段本地化，其余名称按游戏原文翻译。
 * @param name 数据层 BUFF 名称
 * @returns 当前语言下的展示名
 */
function buffNameText(name: string): string {
    return getBuffDisplayName(name, gt, key => t(key))
}

// 计算武器属性
const weaponAttrs = computed(() => (props.charBuild.selectedWeapon ? props.charBuild.calculateWeaponAttributes().weapon : null))
// 计算总伤害
const totalDamage = computed(() => props.charBuild.calculate())

const summonAttributes = computed(() => {
    const skill = props.charBuild.selectedSkill
    if (skill?.召唤物) {
        const attrs = props.charBuild.calculateWeaponAttributes(props.charBuild.meleeWeapon)
        return skill.getSummonAttrs(attrs)
    }
    return undefined
})

/**
 * 判断当前武器属性名是否为 inherit 型同律攻击。
 * @param key 属性键名
 * @returns 是否需要按属性攻击展示
 */
function isInheritedWeaponAttack(key: string) {
    return (
        key === "攻击" &&
        !!props.charBuild.skillWeapon?.inherit &&
        props.charBuild.skillWeapon?.atk === "all" &&
        props.charBuild.selectedWeapon === props.charBuild.skillWeapon
    )
}

/**
 * 获取武器攻击展示前缀。
 * @param key 属性键名
 * @returns 展示前缀 key
 */
function getWeaponAttackLabelPrefix(key: string) {
    if (key !== "攻击") return ""
    if (isInheritedWeaponAttack(key)) {
        return `${props.charBuild.char.属性}属性`
    }
    return props.charBuild.selectedWeapon?.伤害类型 || ""
}

/**
 * 属性行的展示名：攻击行带元素/伤害类型前缀，其余属性原样。
 * 与角色属性面板、武器面板共用上游导入的属性名，避免各面板译名不一致。
 * @param key 属性键名
 * @returns 属性的 zh-CN 展示名
 */
function attrName(key: string): string {
    return getAttrName(key, getWeaponAttackLabelPrefix(key))
}

/**
 * 角色属性的展示格式：技能等级（U99b）按带符号整数（`+N`），数值型属性按平值，其余按百分比。
 * @param key 属性键名
 * @param value 属性值
 * @returns 展示字符串
 */
function formatCharAttrValue(key: string, value: number): string {
    if (isSkillLevelAttrKey(key)) return formatSkillLevelBonus(value)
    if (["攻击", "生命", "护盾", "防御", "神智", "有效生命"].includes(key)) return `${+value.toFixed(key === "攻击" ? 2 : 0)}`
    return `${+(value * 100).toFixed(2)}%`
}
</script>
<template>
    <!-- 角色头部信息 -->
    <div class="mb-5 mt-2 border-b border-base-content/10 pb-4">
        <div class="flex gap-4">
            <div class="relative h-20 w-20 shrink-0 overflow-hidden rounded-xs border border-primary/30">
                <ImageFallback :src="charBuild.char.url" :alt="$t('common.char_avatar')" class="h-full w-full object-cover object-top">
                    <Icon icon="ri:question-mark" class="h-full w-full" />
                </ImageFallback>
                <div class="absolute inset-0 bg-linear-to-t from-black/50 via-transparent to-transparent" />
            </div>
            <div class="flex min-w-0 flex-1 flex-col justify-between py-0.5">
                <div>
                    <div class="font-mono text-[0.625em] uppercase tracking-[0.2em] text-base-content/40">CHARACTER</div>
                    <h3 class="flex items-center gap-2 text-xl font-bold text-base-content/90">
                        <img :src="charBuild.char.elementUrl" :alt="charBuild.char.属性" class="h-8 w-5 object-cover" />
                        {{ $t(charName) }}
                    </h3>
                </div>
                <span class="self-start rounded-xs border border-primary/30 bg-primary/10 px-2 py-0.5 font-orbitron text-xs font-semibold text-primary tabular-nums"
                    >LV {{ charBuild.char.等级 }}</span
                >
            </div>
        </div>
        <div class="mt-3 flex flex-wrap gap-3">
            <template v-for="slot in [{ key: 'melee', label: '近战' }, { key: 'ranged', label: '远程' }]" :key="slot.key">
                <BuildWeaponCard
                    v-if="!charBuild[`${slot.key}Weapon`].isEmpty"
                    :weapon="charBuild[`${slot.key}Weapon`]"
                    class="min-w-0 flex-1"
                />
                <div
                    v-else
                    class="flex min-w-0 flex-1 items-center gap-3 rounded-xs border border-dashed border-base-content/15 p-2"
                >
                    <div class="grid h-10 w-10 shrink-0 place-items-center rounded-xs border border-dashed border-base-content/20 text-base-content/30">
                        <Icon icon="ri:add-line" class="size-4" />
                    </div>
                    <div class="min-w-0 flex-1">
                        <div class="text-xs text-base-content/50">
                            {{ $t(slot.label) }} · {{ $t("char-build.weapon_slot_not_equipped") }}
                        </div>
                        <p class="truncate text-[0.6875em] text-base-content/35">{{ $t("char-build.weapon_slot_empty_desc") }}</p>
                    </div>
                </div>
            </template>
        </div>
    </div>

    <!-- 属性展示 -->
    <div class="space-y-6">
        <!-- 角色属性 -->
        <div>
            <SectionHeader number="01" kicker="STATS" :title="$t('char-build.char_attributes')" no-animate>
                <template #trailing>
                    <span class="text-[0.6875em] font-medium text-base-content/50"
                        >{{ $t("char-build.resonance_gain") }} {{ charSettings.resonanceGain * 100 }}%</span
                    >
                </template>
            </SectionHeader>
            <!-- 技能伤害主值：独占一行醒目展示 -->
            <div class="mb-2 flex items-center justify-between gap-2 rounded-xs border border-primary/30 bg-primary/10 px-2.5 py-2">
                <div class="font-mono text-[0.625em] uppercase tracking-[0.2em] text-base-content/50">
                    {{ charSettings.baseName }}{{ charBuild.selectedSkill?.召唤物?.名称 ? ` [${charBuild.selectedSkill?.召唤物?.名称}]` : "" }}
                </div>
                <div class="font-orbitron text-base font-semibold text-primary group">
                    <span class="group-hover:hidden">{{ Math.round(totalDamage) }}</span>
                    <span class="hidden group-hover:inline">{{ Math.round(totalDamage * 0.95) }}~{{ Math.round(totalDamage * 1.05) }}</span>
                </div>
            </div>
            <!-- 属性网格：自适应多列，宽屏 4-5 列，窄屏 2-3 列 -->
            <div class="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-1.5">
                <div
                    v-for="[key, val] in Object.entries(attributes).filter(([k, v]) => !['召唤物攻击速度', '召唤物范围'].includes(k) && isAttrValueVisible(v))"
                    :key="key"
                    class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5"
                >
                    <div class="text-xs text-base-content/65">{{ $t(attrName(key)) }}</div>
                    <div class="font-orbitron text-[0.8125em] font-semibold text-primary">{{ formatCharAttrValue(key, val) }}</div>
                </div>
            </div>
        </div>

        <!-- 召唤物属性 -->
        <div v-if="summonAttributes">
            <SectionHeader
                number="02"
                kicker="SUMMON"
                :title="summonAttributes.find(p => p.名称 === '召唤物名称')?.格式 || '召唤物'"
                no-animate
            />
            <div class="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-1.5">
                <div
                    v-for="prop in summonAttributes.filter(p => p.值)"
                    :key="prop.名称"
                    class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5"
                >
                    <div class="text-xs text-base-content/65">{{ prop.名称 }}</div>
                    <div class="font-orbitron text-[0.8125em] font-semibold text-primary">{{ formatSkillProp(prop.名称, prop) }}</div>
                </div>
            </div>
        </div>

        <!-- 武器属性 -->
        <div v-if="charBuild.selectedWeapon && weaponAttrs">
            <SectionHeader number="03" kicker="WEAPON" :title="$t('char-build.weapon_attributes')" no-animate />
            <div class="grid grid-cols-[repeat(auto-fill,minmax(160px,1fr))] gap-1.5">
                <div
                    v-for="[key, val] in Object.entries(weaponAttrs).filter(([_, v]) => v)"
                    :key="key"
                    class="flex items-center justify-between gap-2 rounded-xs border border-base-content/10 bg-base-content/3 px-2.5 py-1.5"
                >
                    <div class="text-xs text-base-content/65">{{ $t(attrName(key)) }}</div>
                    <div class="font-orbitron text-[0.8125em] font-semibold text-primary">
                        {{ ["攻击", "攻速", "多重", "弹匣", "装填"].includes(key) ? `${+val.toFixed(2)}` : `${+(val * 100).toFixed(2)}%` }}
                        {{ key === "多重" && (charBuild.selectedWeapon?.弹片数 || 1) > 1 ? ` * ${charBuild.selectedWeapon.弹片数! * val}` : "" }}
                    </div>
                </div>
            </div>
        </div>

        <!-- MOD展示 -->
        <template v-for="key in ['charMods', 'meleeMods', 'rangedMods', 'skillMods'] satisfies (keyof CharBuild)[]" :key="key">
            <div v-if="charBuild[key].filter(v => v).length > 0">
                <SectionHeader number="04" kicker="MODS" :title="`${$t(`char-build.${key.slice(0, -4)}`)}MOD`" no-animate />
                <div class="grid grid-cols-[repeat(auto-fill,minmax(140px,1fr))] gap-2">
                    <div
                        v-for="mod in charBuild[key].reduce((r, v) => {
                            if (!v) return r
                            if (r[v.名称]) {
                                r[v.名称].count += 1
                            } else {
                                r[v.名称] = { count: 1, mod: v }
                            }
                            return r
                        }, {} as any)"
                        :key="mod.mod.名称"
                        class="relative flex items-center gap-2 rounded-xs border border-base-content/10 bg-base-100/70 px-3 py-2 text-sm"
                    >
                        <!-- 重复数量角标（右上角） -->
                        <span
                            v-if="mod.count > 1"
                            class="absolute -top-2 -right-2 inline-flex h-5 min-w-5 items-center justify-center rounded-xs bg-primary px-1 font-orbitron text-[0.6875em] font-semibold text-primary-content tabular-nums"
                            >×{{ mod.count }}</span
                        >
                        <img class="w-8 h-8 object-cover rounded-xs" :src="mod.mod.url" alt="" />
                        <span class="font-medium">{{ $t(mod.mod.名称) }} <span class="text-base-content/60">+{{ mod.mod.等级 }}</span></span>
                    </div>
                </div>
            </div>
        </template>

        <!-- BUFF展示 -->
        <div v-if="charBuild.buffs.length > 0">
            <SectionHeader number="05" kicker="BUFFS" title="BUFF" no-animate />
            <div class="flex flex-wrap gap-1.5">
                <span
                    v-for="(buff, index) in charBuild.buffs"
                    :key="index"
                    class="rounded-xs border border-base-content/10 bg-base-content/5 px-3 py-1 text-xs text-base-content/70"
                >
                    {{ buffNameText(buff.名称) }}
                </span>
            </div>
        </div>
    </div>
</template>
