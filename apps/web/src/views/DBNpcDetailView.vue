<script lang="ts" setup>
import { computed } from "vue"
import { useRoute } from "vue-router"
import { npcMap } from "@/data/d"

const route = useRoute()

const npcId = computed(() => Number(route.params.npcId))
const npc = computed(() => npcMap.get(npcId.value))
</script>

<template>
    <ScrollSpyLayout auto nav-kicker="DATABASE" class="h-full">
        <div v-if="npc" class="mx-auto max-w-6xl px-4 py-4 md:px-5">
            <DBNpcDetailItem :npc="npc" />
        </div>

        <div v-else class="p-4">
            <div class="text-base-content/70">未找到 NPC</div>
        </div>
    </ScrollSpyLayout>
</template>
