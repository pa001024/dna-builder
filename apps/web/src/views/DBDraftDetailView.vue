<script lang="ts" setup>
import { computed } from "vue"
import { useRoute } from "vue-router"
import draftData from "@/data/d/draft.data"

const route = useRoute()

const draft = computed(() => {
    const id = Number(route.params.id)
    const foundDraft = draftData.find(d => d.id === id)
    if (!foundDraft) {
        throw new Error(`Draft with id ${id} not found`)
    }
    return foundDraft
})
</script>

<template>
    <ScrollSpyLayout auto nav-kicker="DATABASE" class="h-full">
        <div class="mx-auto max-w-6xl px-4 py-4 md:px-5">
            <DBDraftDetailItem :draft="draft" />
        </div>
    </ScrollSpyLayout>
</template>
