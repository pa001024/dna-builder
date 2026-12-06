<script lang="ts" setup>
import { computed } from "vue"
import { useRoute } from "vue-router"
import { eventData } from "@/data"

const route = useRoute()

const eventItem = computed(() => {
    const id = Number(route.params.id)
    const foundEvent = eventData.find(item => item.id === id)
    if (!foundEvent) {
        throw new Error(`Event with id ${id} not found`)
    }
    return foundEvent
})
</script>

<template>
    <ScrollSpyLayout auto nav-kicker="DATABASE" class="h-full">
        <div class="mx-auto max-w-6xl px-4 py-4 md:px-5">
            <DBEventDetailItem :event="eventItem" />
        </div>
    </ScrollSpyLayout>
</template>
