<script lang="ts" setup>
import { computed } from "vue"
import { useRoute } from "vue-router"
import { dynQuestMap } from "@/data/d"

const route = useRoute()

const questId = computed(() => Number(route.params.questId))
const quest = computed(() => dynQuestMap.get(questId.value))
</script>

<template>
    <ScrollSpyLayout auto nav-kicker="DATABASE" class="h-full">
        <div v-if="quest" class="mx-auto max-w-6xl px-4 py-4 md:px-5">
            <DBDynQuestDetailItem :quest="quest" />
        </div>

        <div v-else class="p-4">
            <div class="text-base-content/70">未找到委托</div>
        </div>
    </ScrollSpyLayout>
</template>
