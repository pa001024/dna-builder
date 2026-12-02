<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { computed } from "vue"
import BuildAttrPanel from "@/components/char-build/BuildAttrPanel.vue"
import { useAttrI18n } from "@/composables/useAttrI18n"
import { useCharSettings } from "@/composables/useCharSettings"
import { useExprDrag } from "@/composables/useExprDrag"
import { CharAttr, CharBuild, LeveledMod, LeveledWeapon } from "@/data"
import { ADDITIONAL_DAMAGE_ELEMENT_KEYS, LEGACY_ADDITIONAL_DAMAGE_KEY, SELF_ADDITIONAL_DAMAGE_KEY } from "@/data/leveled/additionalDamage"
import { format100, format100r, formatWeaponProp } from "@/util"
import { copyExprField } from "@/utils/expr-field-copy"
import { collectWeaponAttrSources, type WeaponAttrSource } from "@/utils/weapon-attr-sources"

const { t } = useTranslation()

const props = defineProps<{
    charBuild: CharBuild
    wkey: "melee" | "ranged" | "skill"
    attributes: CharAttr
}>()

const charIdRef = computed(() => props.charBuild?.char?.id || 0)
const charSettings = useCharSettings(charIdRef)
const { getAttrName, getAttrDesc } = useAttrI18n()
const weaponAttrs = computed(() => props.charBuild.calculateWeaponAttributes(props.charBuild[`${props.wkey}Weapon`]).weapon!)

const emit = defineEmits<{
    openWeaponSelect: []
}>()

/**
 * 获取武器页签在表达式中使用的中文命名空间。
 * @returns 近战、远程或同律命名空间
 */
function getWeaponNamespace() {
    return { melee: "近战", ranged: "远程", skill: "同律" }[props.wkey]
}

/**
 * 武器属性行对应的表达式字段文本（如 近战::攻击!）。
 * @param key 武器属性键名
 * @returns 表达式字段文本
 */
function weaponAttrExpression(key: string) {
    return `${getWeaponNamespace()}::${key}!`
}

const { startExprDrag } = useExprDrag()

/**
 * 指针按下时抓起武器属性字段：鼠标可拖到表达式 / 自定义变量输入框放置，触控为「点击抓起 → 点击放置」。
 * @param key 武器属性键名
 * @param event 指针按下事件
 */
function startWeaponAttrDrag(key: string, event: PointerEvent) {
    startExprDrag({ expr: weaponAttrExpression(key), label: t(attrName(key)) }, event)
}

/**
 * 双击武器属性行：把该属性的表达式字段复制到剪贴板。
 * @param key 武器属性键名
 */
function handleWeaponAttrDblClick(key: string) {
    void copyExprField(weaponAttrExpression(key))
}

const baseWeapon = computed(() => {
    let wkey = props.wkey
    if (props.wkey == "skill" && props.charBuild.skillWeapon!.inherit) {
        wkey = props.charBuild.skillWeapon!.inherit
    }
    return props.charBuild[`${wkey}Weapon`]!
})

/**
 * 判断当前面板是否为 inherit 型同律武器的攻击词条。
 * @param key 属性键名
 * @returns 是否需要展示属性转换标记
 */
function isInheritedAttackLabel(key: string) {
    return key === "攻击" && props.wkey === "skill" && !!props.charBuild.skillWeapon?.inherit && props.charBuild.skillWeapon?.atk === "all"
}

/**
 * 获取武器攻击展示前缀。
 * @param key 属性键名
 * @returns 展示前缀 key
 */
function getWeaponAttackLabelPrefix(key: string) {
    if (key !== "攻击") return ""
    if (isInheritedAttackLabel(key)) {
        return `${props.charBuild.char.属性}属性`
    }
    return props.charBuild[`${props.wkey}Weapon`]!.伤害类型
}

/**
 * 获取 inherit 型同律攻击的来源说明。
 * @returns tooltip 文案
 */
function getInheritedAttackTooltip() {
    return baseWeapon.value.伤害类型
}

/**
 * 获取当前面板武器的精通倍率：同律武器 1.4，普通武器 1.2。
 * 与 CharBuild.calculateWeaponAttributes 保持一致，inherit 型同律武器按被继承武器面板结算。
 * @returns 精通倍率
 */
function getWeaponMasteryRatio(): number {
    return baseWeapon.value.类型.startsWith("同律") ? 1.4 : 1.2
}

const model = defineModel<boolean>("modelShow")

function openWeaponSelect() {
    emit("openWeaponSelect")
    model.value = true
}

interface DynamicAttrSource {
    sourceName: string
    value: number
}

/**
 * 将动态 BUFF 造成的基础属性差值转换为等效 MOD 加成。
 * @param key 武器属性键名
 * @param value 动态 BUFF 造成的面板差值
 * @returns 用于 tooltip 展示的等效 MOD 值
 */
function getDynamicBuffDisplayValue(key: string, value: number) {
    const baseAttributeMap = {
        攻击: "基础攻击",
        暴击: "基础暴击",
        暴伤: "基础暴伤",
        触发: "基础触发",
        攻速: "射速",
        装填: "基础装填",
        弹匣: "基础弹匣",
        弹药: "基础弹药",
    } as const
    const baseAttribute = baseAttributeMap[key as keyof typeof baseAttributeMap]
    const baseValue = baseAttribute ? (baseWeapon.value as Record<string, unknown>)[baseAttribute] : undefined

    return typeof baseValue === "number" && baseValue !== 0 ? value / baseValue : value
}

/**
 * 获取当前武器面板参与结算的武器作用域前缀（近战 / 远程 / 同律近战 / 同律远程）。
 * inherit 型同律武器按被继承武器结算，与 CharBuild.calculateWeaponAttributes 的 weapon.类型 保持一致。
 * @returns 武器作用域前缀
 */
function getWeaponScopePrefix() {
    return baseWeapon.value.类型
}

/**
 * 记录动态BUFF（code 型）对武器属性的显示来源：移除该 BUFF 后重算，用差值作为贡献值。
 * 静态字段与 attr 型 BUFF 的字段由 collectWeaponAttrSources 统一汇总，这里不重复处理。
 */
const dynamicWeaponAttrSourceMap = computed<Record<string, DynamicAttrSource[]>>(() => {
    const sourceMap: Record<string, DynamicAttrSource[]> = {}
    const epsilon = 1e-10

    props.charBuild.dynamicBuffs.forEach(buff => {
        const buildWithoutBuff = props.charBuild.clone()
        buildWithoutBuff.dynamicBuffs = buildWithoutBuff.dynamicBuffs.filter(item => item.名称 !== buff.名称)
        const weaponWithoutBuff = buildWithoutBuff[`${props.wkey}Weapon`]
        const weaponAttrsWithoutBuff = weaponWithoutBuff ? buildWithoutBuff.calculateWeaponAttributes(weaponWithoutBuff).weapon : undefined
        if (!weaponAttrsWithoutBuff) return

        Object.entries(weaponAttrs.value).forEach(([attrKey, attrValue]) => {
            const withoutValue = weaponAttrsWithoutBuff[attrKey as keyof typeof weaponAttrsWithoutBuff]
            if (typeof attrValue !== "number" || typeof withoutValue !== "number") return

            const delta = attrValue - withoutValue
            if (Math.abs(delta) < epsilon) return

            sourceMap[attrKey] ||= []
            sourceMap[attrKey].push({
                sourceName: buff.名称,
                value: getDynamicBuffDisplayValue(attrKey, delta),
            })
        })
    })

    return sourceMap
})

/**
 * 武器属性行的静态加成来源（角色加成 / 武器词条 / 武器效果 / MOD / BUFF）。
 * 字段候选与作用域判定交给 collectWeaponAttrSources，覆盖「近战触发」这类带武器作用域前缀的来源，
 * 并包含同律武器从下位作用域降级来的来源。
 */
const weaponAttrSourceMap = computed<Record<string, WeaponAttrSource[]>>(() => {
    const sourceMap: Record<string, WeaponAttrSource[]> = {}
    const scope = getWeaponScopePrefix()
    // 继承型同律武器的面板就是普通面板（读取 普通近战/远程 专属字段）；仅非继承的同律面板排除
    const isSkillWeaponPanel = props.wkey === "skill" && !props.charBuild.skillWeapon?.inherit
    // 先读面板值：attr 型 BUFF 的字段在 calculateWeaponAttributes 内刷新，保证汇总的是最新字段
    const keys = Object.keys(weaponAttrs.value)

    for (const key of keys) {
        sourceMap[key] = collectWeaponAttrSources(props.charBuild, scope, key, { isSkillWeaponPanel })
    }

    return sourceMap
})

const modAttributeBonusSources = computed(() => {
    const modAttributeBonus = props.charBuild.getTotalBonus(`${props.charBuild.char.属性}MOD属性`)

    if (modAttributeBonus > 0) {
        const modsBySeries = props.charBuild.charMods.filter(
            (mod): mod is LeveledMod => mod !== null && CharBuild.elmSeries.includes(mod.系列)
        )
        return modsBySeries
    }
    return []
})

/**
 * 狮鹫百首契约者MOD属性加权的来源词条合计：与 calculateWeaponAttributes 的折叠口径一致，
 * 角色元素的追伤分量行要把 MOD 的 `自属性追伤` 词条也计入（面板求值侧同样折叠）；
 * 聚合「追加伤害」行按六元素分量合计（`自属性追伤` 别名只随角色元素行计一次）。
 * @param key 面板属性键名
 * @returns 加权前的来源词条合计
 */
function weightedModAttrValue(key: string): number {
    const keys =
        key === LEGACY_ADDITIONAL_DAMAGE_KEY
            ? [...ADDITIONAL_DAMAGE_ELEMENT_KEYS, SELF_ADDITIONAL_DAMAGE_KEY]
            : key === `${props.charBuild.char.属性}属性追伤`
              ? [key, SELF_ADDITIONAL_DAMAGE_KEY]
              : [key]
    return modAttributeBonusSources.value.reduce((sum, mod) => {
        let value = 0
        for (const attrKey of keys) value += mod.addAttr[attrKey] ?? 0
        return sum + value
    }, 0)
}

/**
 * 武器属性行的展示名：攻击行带武器伤害类型（或同律继承的角色元素）前缀，其余属性原样。
 * 该名字既是翻译键（上游成品译名，如「Pyro ATK」「Slash ATK」），也是上游属性说明的查找键。
 * @param key 武器属性键名
 * @returns 属性的 zh-CN 展示名
 */
function attrName(key: string): string {
    return getAttrName(key, getWeaponAttackLabelPrefix(key))
}

/**
 * 各武器属性行的上游属性说明（AttrConfig.AttrDesc 导入的文案），仅保留确实配置了说明的属性。
 */
const weaponAttrDescMap = computed<Record<string, string>>(() => {
    const map: Record<string, string> = {}
    for (const key of Object.keys(weaponAttrs.value)) {
        const desc = getAttrDesc(attrName(key))
        if (desc) {
            map[key] = desc
        }
    }
    return map
})
</script>
<template>
    <!-- 武器 -->
    <div
        v-if="charBuild[`${wkey}Weapon`] && weaponAttrs"
        class="rounded-xs border border-base-content/10 bg-base-100/70 backdrop-blur-sm shadow-sm p-3 space-y-3"
    >
        <SectionHeader no-animate compact>
            <template #title>
                <div class="flex min-w-0 flex-col gap-1" data-tour="weapon-select">
                    <div
                        class="flex cursor-pointer items-center gap-1.5 text-lg font-semibold text-base-content"
                        @click="wkey !== 'skill' && openWeaponSelect()"
                    >
                        <span class="truncate">{{ t(charBuild[`${wkey}Weapon`]!.名称 || "") }}</span>
                        <Icon v-if="wkey !== 'skill'" icon="ri:exchange-line" class="h-4 w-4 shrink-0 text-primary" />
                    </div>
                    <Select
                        v-if="wkey !== 'skill' && !charBuild[`${wkey}Weapon`]._originalWeaponData.熔炉"
                        v-model="charSettings[`${wkey}WeaponRefine`]"
                        hidebtn
                        class="text-sm text-primary"
                    >
                        <SelectItem v-for="i in [0, 1, 2, 3, 4, 5]" :key="i" :value="i">{{ t("精炼") + i }}</SelectItem>
                    </Select>
                </div>
            </template>
            <template #trailing>
                <span class="shrink-0 font-orbitron text-sm font-semibold text-primary tabular-nums">
                    Lv. {{ wkey === "skill" ? charSettings.charLevel : charSettings[`${wkey}WeaponLevel`] }}
                </span>
            </template>
        </SectionHeader>
        <div class="flex items-center gap-2 text-sm p-1">
            <div class="flex-1">
                <input
                    v-if="wkey !== 'skill'"
                    v-model.number="charSettings[`${wkey}WeaponLevel`]"
                    type="range"
                    class="range range-primary range-xs w-full"
                    min="1"
                    max="80"
                    step="1"
                />
                <input
                    v-else
                    v-model.number="charSettings.charLevel"
                    type="range"
                    class="range range-primary range-xs w-full"
                    min="1"
                    max="80"
                    step="1"
                />
            </div>
        </div>
        <!-- 词条 -->
        <div class="space-y-1">
            <BuildAttrPanel
                :attributes="attributes"
                :char-build="charBuild"
                :resonance-gain="charSettings.resonanceGain"
                :include-keys="wkey === 'skill' ? ['攻击', '技能威力'] : ['攻击']"
            />
            <FullTooltip
                v-for="[key, val] in Object.entries(weaponAttrs).filter(
                    ([k, v]) => v && (!charBuild[`${wkey}Weapon`]?.类型.includes('近战') || k !== '多重')
                )"
                :key="key"
                side="bottom"
            >
                <template #tooltip>
                    <div class="flex flex-col gap-2">
                        <div class="text-base-content/50 text-xs">{{ t(attrName(key)) }}</div>
                        <div v-if="weaponAttrDescMap[key]" class="max-w-75 text-xs text-base-content/60 whitespace-pre-line">
                            {{ weaponAttrDescMap[key] }}
                        </div>
                        <ul class="space-y-1">
                            <li v-if="'基础' + key in baseWeapon" class="flex justify-between gap-8 text-sm text-primary">
                                <div class="text-base-content/80">
                                    {{
                                        key === "攻击"
                                            ? t("char-build.base_weapon_attack_label", { dmg: t(getWeaponAttackLabelPrefix(key)) })
                                            : t("char-build.base_attr_label", { attr: t(key) })
                                    }}
                                </div>
                                {{
                                    formatWeaponProp(
                                        key === "攻击" ? "基础攻击" : key,
                                        (baseWeapon as LeveledWeapon)[("基础" + key) as keyof LeveledWeapon]!
                                    )
                                }}
                            </li>
                            <li v-if="key === '攻速'" class="flex justify-between gap-8 text-sm text-primary">
                                <div class="text-base-content/80">{{ t("char-build.base_attr_label", { attr: t(key) }) }}</div>
                                {{ formatWeaponProp("基础攻击", (baseWeapon as LeveledWeapon)["射速"] ?? 1) }}
                            </li>
                            <!-- 加成来源：角色加成 / 武器词条 / 武器效果 / MOD / BUFF（含「近战触发」这类带作用域前缀的来源） -->
                            <li
                                v-for="(source, index) in weaponAttrSourceMap[key] || []"
                                :key="`${source.name}-${key}-${index}`"
                                class="flex justify-between gap-8 text-sm text-primary"
                            >
                                <div class="text-base-content/80">{{ t(source.name) }}</div>
                                {{ format100r(source.value) }}
                            </li>
                            <li
                                v-for="(dynamicSource, index) in dynamicWeaponAttrSourceMap[key] || []"
                                :key="`${dynamicSource.sourceName}-${index}`"
                                class="flex justify-between gap-8 text-sm text-primary"
                            >
                                <div class="text-base-content/80">{{ dynamicSource.sourceName }}</div>
                                {{ format100r(dynamicSource.value) }}
                            </li>
                            <li
                                v-if="
                                    key === '攻击' &&
                                    (charBuild.char.精通.includes(baseWeapon.类别) || charBuild.char.精通.includes('全部类型'))
                                "
                                class="flex justify-between gap-8 text-sm text-primary"
                            >
                                <div class="text-base-content/80">武器精通</div>
                                *{{ format100(getWeaponMasteryRatio()) }}
                            </li>
                            <li
                                v-if="
                                    charBuild.getTotalBonus(`${charBuild.char.属性}MOD属性`) > 0 &&
                                    baseWeapon.伤害类型 === charBuild.char.属性 &&
                                    weightedModAttrValue(key) !== 0
                                "
                                v-for="(buff, index) in charBuild.buffs.filter(b => b.getAttrValue(`${charBuild.char.属性}MOD属性`))"
                                :key="index"
                                class="flex justify-between gap-8 text-sm text-primary"
                            >
                                <div class="text-base-content/80">{{ buff.名称 }}</div>
                                {{ format100r(weightedModAttrValue(key) * buff.getAttrValue(`${charBuild.char.属性}MOD属性`)!) }}
                            </li>
                        </ul>
                        <div class="text-xs text-base-content/50">{{ t("char-build.drag_field_hint") }}</div>
                    </div>
                </template>
                <div
                    class="flex cursor-grab items-center justify-between gap-3 rounded-xs px-2 py-1.5 transition-colors duration-150 select-none hover:bg-base-content/5 active:cursor-grabbing"
                    @pointerdown="startWeaponAttrDrag(key, $event)"
                    @dblclick="handleWeaponAttrDblClick(key)"
                >
                    <div class="flex min-w-0 items-center gap-1 truncate text-sm text-base-content/70">
                        <span>{{ t(attrName(key)) }}</span>
                        <FullTooltip v-if="isInheritedAttackLabel(key)" side="top">
                            <template #tooltip>
                                <div class="text-sm text-base-content">
                                    {{ t("char-build.weapon_attack_converted_from", { dmg: t(getInheritedAttackTooltip()) }) }}
                                </div>
                            </template>
                            <button class="inline-flex text-base-content/60 hover:text-primary" @click.stop>
                                <Icon icon="ri:question-line" class="h-3.5 w-3.5" />
                            </button>
                        </FullTooltip>
                    </div>
                    <div class="shrink-0 font-orbitron text-sm font-semibold whitespace-nowrap text-primary">
                        {{ formatWeaponProp(["攻速", "多重", "弹匣", "装填", "弹药"].includes(key) ? "基础攻击" : key, val) }}
                    </div>
                </div>
            </FullTooltip>
        </div>
        <!-- 技能选择 -->
        <SkillTabs
            :skills="charBuild[`${wkey}WeaponSkills`]"
            :selected-skill-name="charSettings.baseName"
            @select="charSettings.baseName = $event"
        />
        <SkillFields
            v-if="charBuild[`is_${wkey}`] && charBuild.selectedSkill"
            :skill="charBuild.selectedSkill"
            :selected-identifiers="charBuild.getIdentifierNames(charBuild.targetFunction)"
            :char-build="charBuild"
            :attributes="attributes"
        />
        <div v-else class="flex justify-center items-center text-sm opacity-60">{{ t("char-build.select_skill_weapon") }}</div>
    </div>
</template>
