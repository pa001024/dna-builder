<script lang="ts" setup>
import { useTranslation } from "i18next-vue"
import { computed } from "vue"
import { useRoute } from "vue-router"
import {
    type RougeLikeBlessing,
    type RougeLikeContract,
    type RougeLikeRoom,
    type RougeLikeStoryEvent,
    type RougeLikeTalent,
    type RougeLikeTreasure,
    type RougeLikeTreasureGroup,
    rougeLikeBlessings,
    rougeLikeContracts,
    rougeLikeRooms,
    rougeLikeStoryEvents,
    rougeLikeTalents,
    rougeLikeTreasureGroups,
    rougeLikeTreasures,
} from "@/data/d/rouge.data"

const { t } = useTranslation()

const route = useRoute()

const kind = computed(() => String(route.params.kind || ""))
const id = computed(() => Number(route.params.id))

type LikeItem =
    | RougeLikeBlessing
    | RougeLikeTalent
    | RougeLikeTreasure
    | RougeLikeTreasureGroup
    | RougeLikeContract
    | RougeLikeRoom
    | RougeLikeStoryEvent

/**
 * 根据路由参数查找匹配的迷津条目。
 * @returns 找到的条目（含 kind）
 */
function findItem(): (LikeItem & { kind: string }) | null {
    switch (kind.value) {
        case "blessing":
            return rougeLikeBlessings.map(item => ({ kind: "blessing", ...item })).find(item => item.id === id.value) || null
        case "talent":
            return rougeLikeTalents.map(item => ({ kind: "talent", ...item })).find(item => item.id === id.value) || null
        case "treasure":
            return rougeLikeTreasures.map(item => ({ kind: "treasure", ...item })).find(item => item.id === id.value) || null
        case "treasureGroup":
            return rougeLikeTreasureGroups.map(item => ({ kind: "treasureGroup", ...item })).find(item => item.id === id.value) || null
        case "contract":
            return rougeLikeContracts.map(item => ({ kind: "contract", ...item })).find(item => item.id === id.value) || null
        case "room":
            return rougeLikeRooms.map(item => ({ kind: "room", ...item })).find(item => item.id === id.value) || null
        case "story":
            return rougeLikeStoryEvents.map(item => ({ kind: "story", ...item })).find(item => item.id === id.value) || null
    }

    return null
}

const item = computed(() => findItem())
</script>

<template>
    <ScrollSpyLayout auto nav-kicker="DATABASE" class="h-full">
        <!-- 居中容器：与首页一致的纸面排版宽度 -->
        <div v-if="item" class="mx-auto max-w-6xl px-4 py-4 md:px-5">
            <div>
                <DBRougeLikeDetailItem :item="item" :kind="kind" />
            </div>
        </div>
        <div v-else class="p-4">
            <div class="text-base-content/70">{{ t("db-rouge-detail-view.not_found") }}</div>
        </div>
    </ScrollSpyLayout>
</template>
