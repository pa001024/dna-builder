<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { LeveledWeapon } from "@/data"
import { formatProp } from "@/util"

const { t } = useTranslation()

defineProps<{
    weapon: LeveledWeapon
}>()
</script>
<template>
    <div class="flex gap-2 rounded-xs border border-base-content/10 bg-base-100/60 p-2 backdrop-blur-sm transition-colors duration-150 hover:border-base-content/20">
        <div class="flex h-12 w-12 shrink-0 items-center justify-center overflow-hidden rounded-xs border border-base-content/15 bg-base-content/5">
            <img :alt="t(weapon.名称)" class="h-full w-full object-cover" :src="weapon.url" />
        </div>
        <div class="flex min-w-0 flex-1 flex-col justify-between">
            <div class="flex flex-wrap items-center justify-between gap-2">
                <h5 class="whitespace-nowrap text-sm font-semibold text-base-content/85">
                    {{ t(weapon.名称) }}
                </h5>
                <span class="rounded-xs border border-base-content/20 bg-base-content/5 px-2 py-0.5 text-[0.625rem] uppercase tracking-wide text-base-content/55">
                    {{ t(weapon.类型) }}
                </span>
            </div>
            <p class="truncate text-xs text-base-content/50">
                {{
                    Object.entries(weapon.getSimpleProperties())
                        .filter(([_k, v]) => v)
                        .map(([k, v]) => `${t(k)} ${formatProp(k, v)}`)
                        .join(" | ")
                }}
            </p>
        </div>
    </div>
</template>
