<script lang="ts" setup>
import { useTranslation } from "i18next-vue"
import { computed } from "vue"
import { useRoute } from "vue-router"
import { abyssDungeonMap } from "@/data/d/index"

const { t } = useTranslation()

const route = useRoute()

const dungeonId = computed(() => Number(route.params.dungeonId))
const dungeon = computed(() => abyssDungeonMap.get(dungeonId.value))
</script>

<template>
    <div class="h-full flex flex-col">
        <ScrollSpyLayout auto nav-kicker="DATABASE" v-if="dungeon" class="flex-1">
            <!-- 居中容器：与百科详情页一致的纸面排版宽度 -->
            <div class="mx-auto max-w-6xl px-4 py-4 md:px-5">
                <DBAbyssDungeonDetailItem :dungeon="dungeon" />
            </div>
        </ScrollSpyLayout>

        <div v-else class="flex-1 flex items-center justify-center">
            <div class="text-base-content/70">{{ t("abyss-dungeon-detail.notFound") }}</div>
        </div>
    </div>
</template>
