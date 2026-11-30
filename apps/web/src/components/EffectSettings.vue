<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { computed } from "vue"
import type { CharSettings } from "@/composables/useCharSettings"
import { useGameText } from "@/composables/useGameText"
import { CharBuild, LeveledBuff, LeveledMod, LeveledWeapon } from "@/data"
import { getModBuffLvFromSetting, getWBuffLvFromSetting, isEffectToggleOn, setEffectToggle, setGearEffectToggle } from "@/data/effectLv"
import { useInvStore } from "@/store/inv"
import { effectConditionKey } from "@/utils/effect-condition"
import { describeEffectItem } from "@/utils/effect-description"
import type { GearEffectConditionOption } from "@/utils/transcendence-gear"

const { t } = useTranslation()

const inv = useInvStore()
const { gpt } = useGameText()
const props = defineProps<{
    mods: (LeveledMod | LeveledWeapon)[]
    charBuild: CharBuild
    useGlobal?: boolean
    charSettings: CharSettings
    /** 装备词条特效条件勾选（EFFECTS 区二次勾选） */
    gearEffects?: GearEffectConditionOption[]
}>()
const emit = defineEmits<{
    "update:useGlobal": [value: boolean]
}>()

const effectConfig = computed(() => props.charSettings.effectConfig || {})
/** 特效挂载类型：武器走 `w:`，MOD 走 `m:` */
function effectKind(mod: LeveledMod | LeveledWeapon): "m" | "w" {
    return mod.buff?.pt === "Weapon" ? "w" : "m"
}
const getLv = (mod: LeveledMod | LeveledWeapon, elm: string) => {
    if (props.useGlobal) {
        return mod.buff?.pt === "Weapon" ? inv.getWBuffLv(mod.id, elm) : inv.getBuffLv(mod.id)
    }
    return mod.buff?.pt === "Weapon"
        ? getWBuffLvFromSetting(effectConfig.value, mod.id, elm)
        : getModBuffLvFromSetting(effectConfig.value, mod.id)
}
const setLv = (mod: LeveledMod | LeveledWeapon, lv: number) => {
    const mx = mod.buff?.mx || 1
    if (props.useGlobal) {
        if (mod.buff?.pt === "Weapon") inv.setWBuffLv(mod.id, lv)
        else inv.setBuffLv(mod.id, lv)
        return
    }
    // 本地模式：等于最大值即默认态，删除键；否则写入配置
    if (lv >= mx) delete props.charSettings.effectConfig[mod.buff?.pt === "Weapon" ? `w:${mod.id}` : `m:${mod.id}`]
    else props.charSettings.effectConfig[mod.buff?.pt === "Weapon" ? `w:${mod.id}` : `m:${mod.id}`] = lv
}
const buffOptions = computed(() => {
    const elm = props.charBuild.char.属性
    return props.mods
        .filter(mod => mod.buff)
        .map(mod => {
            const buff = mod.buff!
            const lv = getLv(mod, elm)
            const kind = effectKind(mod)
            return {
                label: buff.名称 || "",
                value: lv <= 0 ? buff.clone().setLv(buff.mx || 1) : buff,
                lv: lv <= 0 ? buff.等级 : lv,
                description: describeEffectItem(mod, gpt),
                condition: buff.条件勾选
                    ? { label: buff.条件勾选, checked: isEffectToggleOn(effectConfig.value, kind, mod.id) }
                    : undefined,
            }
        })
})
const selectedBuffs = computed(() => {
    const elm = props.charBuild.char.属性
    return props.mods.filter(mod => mod.buff && getLv(mod, elm) > 0).map(mod => mod.buff!)
})
function toggleBuff(buff: LeveledBuff) {
    const mod = props.mods.find(m => m.buff?.pid === buff.pid)
    if (!mod) return
    const elm = props.charBuild.char.属性
    setLv(mod, getLv(mod, elm) <= 0 ? mod.buff?.mx || 1 : 0)
}
function setBuffLv(buff: LeveledBuff, lv: number) {
    const mod = props.mods.find(m => m.buff?.pid === buff.pid)
    if (!mod) return
    setLv(mod, lv)
}
function setAllMax() {
    props.mods.filter(m => m.buff).forEach(mod => setLv(mod, mod.buff?.mx || 1))
}
function setAllOff() {
    props.mods.filter(m => m.buff).forEach(mod => setLv(mod, 0))
}
/** 写入不可控条件勾选：勾选删除键（默认态），取消勾选写 0 */
function setBuffCondition(buff: LeveledBuff, checked: boolean) {
    const mod = props.mods.find(m => m.buff?.pid === buff.pid)
    if (!mod || !mod.buff?.条件勾选) return
    const config = props.charSettings.effectConfig ?? (props.charSettings.effectConfig = {})
    setEffectToggle(config, effectKind(mod), mod.id, checked)
}
/** 装备词条条件勾选：与 MOD / 武器特效共用 effectConfig，键为 `t:g:<affixId>:<effectIndex>` */
const gearEffects = computed(() => props.gearEffects ?? [])
function setGearCondition(effect: GearEffectConditionOption, checked: boolean) {
    const config = props.charSettings.effectConfig ?? (props.charSettings.effectConfig = {})
    setGearEffectToggle(config, effect.affixId, effect.effectIndex, checked)
}
</script>
<template>
    <div class="flex items-center gap-2 mb-3">
        <label class="flex items-center gap-2 text-sm text-base-content/80 cursor-pointer">
            <input
                :checked="useGlobal"
                type="checkbox"
                class="toggle toggle-sm toggle-primary"
                @change="emit('update:useGlobal', ($event.target as HTMLInputElement).checked)"
            />
            {{ t("effect-settings.use_global_settings") }}
            <RouterLink :title="t('effect-settings.goto_inventory')" to="/inventory" class="btn btn-xs btn-square btn-ghost text-sm text-base-content/50 hover:text-primary">
                <Icon icon="ri:question-line" />
            </RouterLink>
        </label>
        <div class="ml-auto flex items-center gap-2">
            <button type="button" class="btn btn-xs" @click="setAllMax">{{ t("effect-settings.all_max") }}</button>
            <button type="button" class="btn btn-xs text-base-content/60 hover:border-error/60 hover:bg-error/10 hover:text-error" @click="setAllOff">{{ t("effect-settings.all_off") }}</button>
        </div>
    </div>
    <BuffEditer
        :buff-options="buffOptions"
        :selected-buffs="selectedBuffs"
        :char-build="charBuild"
        @toggle-buff="toggleBuff"
        @set-buff-lv="setBuffLv"
        @set-buff-condition="setBuffCondition"
    />
    <div v-if="gearEffects.length" class="mt-4 space-y-2">
        <div class="mb-2 flex items-center gap-3">
            <span class="text-[0.6875rem] font-semibold tracking-[0.3em] text-base-content/55">{{ t("effect-settings.gear_effects") }}</span>
            <span class="h-px flex-1 bg-base-content/10" aria-hidden="true" />
        </div>
        <div v-for="effect in gearEffects" :key="effect.key" class="rounded-xs border border-base-content/10 bg-base-content/3 px-3 py-2.5">
            <div class="flex items-start gap-2">
                <div class="min-w-0 flex-1">
                    <div class="text-sm font-medium leading-snug">{{ t(effect.buff.名称) }}</div>
                    <div v-if="effect.buff.描述" class="mt-1 text-xs leading-5 text-base-content/55">{{ t(effect.buff.描述) }}</div>
                </div>
                <label v-if="effect.buff.条件勾选" class="flex shrink-0 items-center gap-1.5 text-[0.6875rem] text-base-content/60 cursor-pointer">
                    <input type="checkbox" class="checkbox checkbox-xs checkbox-primary" :checked="effect.checked" @change="setGearCondition(effect, ($event.target as HTMLInputElement).checked)" />
                    {{ t(effectConditionKey(effect.buff.条件勾选 ?? "")) }}
                </label>
            </div>
        </div>
    </div>
</template>
