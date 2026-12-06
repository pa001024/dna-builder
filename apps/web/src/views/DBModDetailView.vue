<script lang="ts" setup>
import { computed } from "vue"
import { useRoute } from "vue-router"
import modData from "@/data/d/mod.data"

const route = useRoute()

const mod = computed(() => {
    const id = Number(route.params.id)
    const foundMod = modData.find(m => m.id === id)
    if (!foundMod) {
        throw new Error(`Mod with id ${id} not found`)
    }
    return foundMod
})
</script>

<template>
    <ScrollSpyLayout auto nav-kicker="DATABASE" class="h-full">
        <div class="mx-auto max-w-6xl px-4 py-4 md:px-5">
            <DBModDetailItem :mod="mod" />
        </div>
    </ScrollSpyLayout>
</template>
