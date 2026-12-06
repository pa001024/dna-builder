<script lang="ts" setup>
import { useTranslation } from "i18next-vue"
import { computed } from "vue"
import type { FilterSelectOption } from "@/components/FilterSelect.vue"
import { useInitialScrollToSelectedItem } from "@/composables/useInitialScrollToSelectedItem"
import { useSearchParam } from "@/composables/useSearchParam"
import { LeveledWeapon } from "@/data"
import weaponData from "@/data/d/weapon.data"
import { formatProp } from "@/util"
import { matchPinyin } from "@/utils/pinyin-utils"
import { getRarityGradientClass } from "@/utils/rarity-utils"

const { t } = useTranslation()

const searchKeyword = useSearchParam<string>("kw", "")
const selectedWeaponId = useSearchParam<number>("id", 0)
const selectedCategory = useSearchParam<string>("t", "")
const selectedDamageType = useSearchParam<string>("dt", "")
const selectedVersion = useSearchParam<string>("v", "")
const onlyCalamity = useSearchParam<boolean>("ca", false)

const selectedWeapon = computed(() => {
    return selectedWeaponId.value ? weaponData.find(weapon => weapon.id === selectedWeaponId.value) || null : null
})

const categories = computed(() => {
    const categorySet = new Set<string>()
    weaponData.forEach(w => {
        w.类型.forEach(t => {
            if (t !== "近战" && t !== "远程") {
                categorySet.add(t)
            }
        })
    })
    return Array.from(categorySet).sort()
})

const damageTypes = computed(() => {
    const typeSet = new Set<string>()
    weaponData.forEach(w => {
        typeSet.add(w.伤害类型)
    })
    return Array.from(typeSet).sort()
})

const versionOptions = computed(() => {
    const versionSet = new Set<string>()
    weaponData.forEach(w => {
        if (w.版本) {
            versionSet.add(w.版本)
        }
    })
    return Array.from(versionSet).sort()
})

const categoryFilterOptions = computed<FilterSelectOption[]>(() => [
    { value: "", label: t("common.all") },
    ...categories.value.map(cat => ({ value: cat, label: t(cat) })),
])

const damageTypeFilterOptions = computed<FilterSelectOption[]>(() => [
    { value: "", label: t("common.all") },
    ...damageTypes.value.map(type => ({ value: type, label: t(type) })),
])

const versionFilterOptions = computed<FilterSelectOption[]>(() => [
    { value: "", label: t("common.all") },
    ...versionOptions.value.map(version => ({ value: version, label: version })),
])

const filteredWeapons = computed(() => {
    return weaponData.filter(w => {
        const matchCategory = selectedCategory.value === "" || w.类型.includes(selectedCategory.value)
        const matchDamageType = selectedDamageType.value === "" || w.伤害类型 === selectedDamageType.value
        const matchVersion = selectedVersion.value === "" || w.版本 === selectedVersion.value
        const matchCalamity = !onlyCalamity.value || (w.熔炉?.length ?? 0) > 0

        if (searchKeyword.value === "") {
            return matchCategory && matchDamageType && matchVersion && matchCalamity
        }

        const query = searchKeyword.value

        const directMatch = w.名称.includes(query) || w.类型.some(t => t.includes(query)) || w.伤害类型.includes(query)
        if (directMatch) {
            return matchCategory && matchDamageType && matchVersion && matchCalamity
        }

        const nameMatch = matchPinyin(w.名称, query).match
        const typeMatch = w.类型.some(t => matchPinyin(t, query).match)
        const damageMatch = matchPinyin(w.伤害类型, query).match

        const matchKeyword = nameMatch || typeMatch || damageMatch

        return matchKeyword && matchCategory && matchDamageType && matchVersion && matchCalamity
    })
})

useInitialScrollToSelectedItem({ selectedSelector: ".dbw-item-active" })
</script>

<template>
    <div class="h-full flex flex-col">
        <SplitView :desktop-ratio="1 / 2" :detail-open="Boolean(selectedWeapon)" @collapse="selectedWeaponId = 0">
            <template #master>
                <div
                    class="flex-1 flex min-h-0 flex-col overflow-hidden min-w-0"
                    :class="{ 'sm:border-r border-base-content/10': selectedWeapon }"
                >
                    <div class="flex-none border-b border-base-content/15 px-4 pt-4 pb-3 stagger-rise">
                        <DbSearchBox
                            v-model="searchKeyword"
                            :placeholder="t('db-weapon-list.search_placeholder')"
                            :count="filteredWeapons.length"
                        />

                        <div class="mt-3 flex flex-wrap gap-1.5">
                            <button
                                type="button"
                                class="btn btn-xs"
                                :class="
                                onlyCalamity
                                    ? 'btn-primary'
                                    : ''
                            "
                                @click="onlyCalamity = !onlyCalamity"
                            >
                                {{ t("database.forge") }}
                            </button>
                            <FilterSelect
                                v-model="selectedCategory"
                                :options="categoryFilterOptions"
                                :label="t('common.weapon_category')"
                                :clear-title="t('common.clear')"
                            />
                            <FilterSelect
                                v-model="selectedDamageType"
                                :options="damageTypeFilterOptions"
                                :label="t('伤害类型')"
                                :clear-title="t('common.clear')"
                            />
                            <FilterSelect
                                v-model="selectedVersion"
                                :options="versionFilterOptions"
                                :label="t('char-build.version')"
                                :clear-title="t('common.clear')"
                            />
                        </div>
                    </div>

                    <ScrollArea class="flex-1">
                        <div class="p-3">
                            <div class="space-y-2">
                                <article
                                    v-for="(weapon, index) in filteredWeapons"
                                    :key="weapon.id"
                                    class="group relative cursor-pointer overflow-hidden rounded-xs border backdrop-blur-sm transition-all duration-200 hover:-translate-y-0.5 active:scale-[0.99] animate-ef-rise motion-reduce:animate-none"
                                    :class="
                                    selectedWeaponId === weapon.id
                                        ? 'dbw-item-active border-primary/70 bg-primary/10'
                                        : 'border-base-content/15 bg-base-100/60 hover:border-primary/50'
                                "
                                    :style="{ animationDelay: `${Math.min(index * 30, 300)}ms` }"
                                    @click="selectedWeaponId = weapon.id"
                                >
                                    <span
                                        class="absolute inset-y-0 left-0 z-10 w-0.75 bg-primary transition-opacity duration-200"
                                        :class="selectedWeaponId === weapon.id ? 'opacity-100' : 'opacity-0'"
                                        aria-hidden="true"
                                    />
                                    <div class="flex items-start gap-3 p-3">
                                        <div
                                            class="size-12 shrink-0 overflow-hidden rounded-xs bg-linear-15"
                                            :class="getRarityGradientClass(5)"
                                        >
                                            <img
                                                :src="LeveledWeapon.url(weapon.icon)"
                                                :alt="t('db-weapon-list.weapon_icon')"
                                                class="h-full w-full object-cover"
                                            />
                                        </div>
                                        <div class="min-w-0 flex-1">
                                            <div class="flex items-baseline gap-2">
                                                <h3
                                                    class="truncate text-sm font-semibold transition-colors duration-200 group-hover:text-primary"
                                                    :class="{ 'text-primary': selectedWeaponId === weapon.id }"
                                                >
                                                    {{ t(weapon.名称) }}
                                                </h3>
                                                <span class="ml-auto shrink-0"><CopyID :id="weapon.id" /></span>
                                            </div>
                                            <div
                                                class="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[0.6875rem] text-base-content/55"
                                            >
                                                <span>{{ weapon.类型.map((x) => t(x)).join(", ") }}</span>
                                                <span>{{ t(weapon.伤害类型) }}</span>
                                                <span>v{{ weapon.版本 }}</span>
                                            </div>
                                            <div
                                                class="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1 text-[0.6875rem] text-base-content/55"
                                            >
                                                <span class="inline-flex items-center gap-1">
                                                    {{ t("攻击") }}
                                                    <span class="font-medium tabular-nums">{{ formatProp("基础攻击", weapon.攻击) }}</span>
                                                </span>
                                                <span class="inline-flex items-center gap-1">
                                                    {{ t("暴击") }}
                                                    <span class="font-medium tabular-nums">{{ formatProp("基础暴击", weapon.暴击) }}</span>
                                                </span>
                                                <span class="inline-flex items-center gap-1">
                                                    {{ t("暴伤") }}
                                                    <span class="font-medium tabular-nums">{{ formatProp("基础暴伤", weapon.暴伤) }}</span>
                                                </span>
                                                <span class="inline-flex items-center gap-1">
                                                    {{ t("触发") }}
                                                    <span class="font-medium tabular-nums">{{ formatProp("基础触发", weapon.触发) }}</span>
                                                </span>
                                            </div>
                                        </div>
                                    </div>
                                </article>
                            </div>
                        </div>
                    </ScrollArea>

                    <div class="flex-none border-t border-base-content/15 px-4 py-2.5">
                        <p class="text-[0.6875rem] tracking-wide text-base-content/50">
                            {{ t("common.total_count") }}
                            <b class="font-orbitron text-sm font-semibold text-primary tabular-nums">{{ filteredWeapons.length }}</b>
                            {{ t("db-weapon-list.weapon_count") }}
                        </p>
                    </div>
                </div>
            </template>
            <template #detail>
                <ScrollArea v-if="selectedWeapon" class="min-h-0 min-w-0 flex-1">
                    <DBWeaponDetailItem :key="selectedWeaponId" :weapon="selectedWeapon" />
                </ScrollArea>
            </template>
        </SplitView>
    </div>
</template>
