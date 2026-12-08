<script setup lang="ts">
import WeaponTab from "@/components/WeaponTab.vue"
import type { CharAttr, CharBuild, TranscendSideLoadout } from "@/data"
import type { BuffSourceSideNames } from "@/utils/buff-source-badge"

// 复用 `WeaponTab` 的协战模式（传 loadout，读写走 update patch，不读 useCharSettings），
// 避免把协战角色写进自己的 build.<assistId>

defineProps<{
    loadout: TranscendSideLoadout
    charBuild?: CharBuild | null
    attributes?: CharAttr
    /** 和鸣增益：属性面板显式传入，避免面板内部读老存档 */
    resonanceGain: number
    /** 各构筑位角色名：属性面板标注非本构筑位来源 */
    sourceNames?: BuffSourceSideNames
    /** worker 求值的武器面板（协战装备槽） */
    weaponAttrs?: Record<string, number> | null
    /** worker 属性来源探针（透传给 WeaponTab） */
    attrDetail?: import("@/utils/page-eval").AttrProbeResult | null
}>()

const emit = defineEmits<{
    (event: "update", patch: Partial<TranscendSideLoadout>): void
}>()
</script>

<template>
    <div data-char-tab-panel="assist-weapon">
        <WeaponTab
            :loadout="loadout"
            wkey="melee"
            single
            :char-build="charBuild"
            :attributes="attributes"
            :resonance-gain="resonanceGain"
            :source-names="sourceNames"
            :weapon-attrs="weaponAttrs"
            :attr-detail="attrDetail"
            @update="emit('update', $event)"
        />
    </div>
</template>
