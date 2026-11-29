<script lang="ts" setup>
import { useTranslation } from "i18next-vue"
import { computed, ref } from "vue"
import { useRoute, useRouter } from "vue-router"
import { deleteRoomMutation, Room, roomsQuery } from "@/api/graphql"
import { useUIStore } from "@/store/ui"
import { useUserStore } from "@/store/user"
import { htmlToText } from "@/utils/html"

const { t } = useTranslation()

const user = useUserStore()
const ui = useUIStore()
const router = useRouter()
const route = useRoute()
const search = ref("")
const actived = computed(() => route.params.room)
const variables = computed(() => ({ name_like: search.value.trim() || undefined }))

function toLocaleTimeString(timestamp: number | string) {
    const date = new Date(timestamp)
    if (date.toLocaleDateString() !== new Date().toLocaleDateString()) {
        return date.toLocaleDateString()
    }
    return date.toLocaleTimeString().slice(0, -3)
}

const handle = ref<null | (() => Promise<void>)>(null)
async function reloadRooms() {
    await handle.value!()
}

async function enterRoom(room: Room) {
    router.push({ name: "room", params: { room: room.id } })
}
async function deleteRoom(room: Room) {
    if ((await ui.showDialog(t("chat.confirm"), t("chat.deleteRoomConfirm"))) && (await deleteRoomMutation({ id: room.id }))) {
        await reloadRooms()
    } else {
        ui.showErrorMessage(t("chat.deleteRoomFailed"))
    }
}

const toggleMenu = ref(true)
</script>

<template>
    <!-- 未登录：聊天室属社区功能，就地给出登录入口 -->
    <div v-if="!user.id" class="flex h-full w-full items-center justify-center p-6">
        <div class="w-full max-w-sm rounded-xs border border-base-content/10 bg-base-100/60 p-6 text-center backdrop-blur-sm">
            <Icon icon="ri:chat-3-line" class="mx-auto mb-3 size-10 text-base-content/35" />
            <div class="text-sm text-base-content/70">{{ t("chat.needLogin") }}</div>
            <LoginButton class="mt-4" size="md" />
        </div>
    </div>
    <div v-else class="w-full h-full flex overflow-hidden">
        <transition name="slide-right">
            <div
                v-show="toggleMenu"
                class="flex flex-col flex-none overflow-hidden w-full sm:w-60 sm:shadow-md"
                :class="{ 'max-sm:hidden': actived }"
            >
                <div class="flex p-2 gap-2 bg-base-100/30">
                    <!-- 搜索 -->
                    <div class="relative flex-1">
                        <Icon icon="ri:search-line" class="absolute left-0 top-1/2 h-4 w-4 -translate-y-1/2 text-base-content/35" />
                        <input
                            v-model="search"
                            type="text"
                            :placeholder="t('chat.search')"
                            class="w-full rounded-none border-b border-base-content/25 bg-transparent py-1.5 pl-7 pr-12 text-sm outline-none transition-colors duration-200 placeholder:text-base-content/35 focus:border-primary"
                        />
                    </div>
                    <Tooltip :tooltip="t('chat.refresh')" side="bottom">
                        <div class="btn btn-square btn-sm" @click="reloadRooms">
                            <Icon icon="ri:refresh-line" />
                        </div>
                    </Tooltip>
                </div>
                <!-- 列表 -->
                <GQAutoPage
                    v-slot="{ data: rooms }"
                    class="flex-1 overflow-hidden"
                    :size="10"
                    :query="roomsQuery"
                    :variables="variables"
                    @load="handle = $event"
                >
                    <ContextMenu v-for="r in rooms" v-if="rooms" :key="r.id">
                        <div
                            class="h-16 bg-base-100/50 p-4 flex flex-col justify-center group"
                            :class="{ 'active bg-primary': actived === r.id }"
                            @click="enterRoom(r)"
                        >
                            <!-- 房间名 -->
                            <div class="flex justify-between items-center group-[.active]:text-base-100 gap-2">
                                <div
                                    v-if="r.type && r.type !== 'normal'"
                                    class="whitespace-nowrap text-xs rounded-lg bg-primary text-base-100 px-2"
                                >
                                    {{ t(`chat.${r.type}`) }}
                                </div>
                                <div class="whitespace-nowrap flex-1 overflow-hidden text-ellipsis text-sm">{{ r.name }}</div>
                                <div class="text-xs text-base-content/70 group-[.active]:text-base-100">
                                    {{ toLocaleTimeString(r.lastMsg?.createdAt || r.updateAt || "") }}
                                </div>
                            </div>
                            <!-- 最新消息 -->
                            <div class="flex justify-between group-[.active]:text-base-100 text-base-content/50 space-x-4">
                                <div v-if="r.lastMsg" class="whitespace-nowrap max-w-36 text-xs flex-1 overflow-hidden text-ellipsis">
                                    {{ r.lastMsg.user!.name }}: {{ htmlToText(r.lastMsg.content) }}
                                </div>
                                <div
                                    v-if="(r.msgCount || 0) - (user.roomReadedCount[r.id] || 0) > 0"
                                    class="whitespace-nowrap text-xs font-bold text-base-100 rounded-lg bg-primary px-2 group-[.active]:hidden"
                                >
                                    {{ (r.msgCount || 0) - (user.roomReadedCount[r.id] || 0) }}
                                </div>
                            </div>
                        </div>

                        <template #menu>
                            <ContextMenuItem
                                :disabled="(r.owner?.id || '') !== user.id && !user.isAdmin"
                                class="group text-sm p-2 leading-none text-base-content rounded flex items-center relative select-none outline-none data-disabled:text-base-content/60 data-disabled:pointer-events-none data-highlighted:bg-primary data-highlighted:text-base-100"
                                @click="deleteRoom(r)"
                            >
                                <Icon class="size-4 mr-2" icon="ri:delete-bin-line" />
                                {{ t("room.remove") }}
                            </ContextMenuItem>
                        </template>
                    </ContextMenu>
                </GQAutoPage>
            </div>
        </transition>
        <!-- 展开按钮 -->
        <div class="h-full flex flex-none relative items-center max-sm:hidden group">
            <div class="absolute z-10">
                <button
                    class="btn btn-ghost m-1 w-6 p-1 h-32 btn-sm opacity-0 group-hover:opacity-100 transition-opacity duration-500"
                    @click="toggleMenu = !toggleMenu"
                >
                    <span
                        class="flex-none items-center justify-center text-lg text-base-content/50 swap swap-flip"
                        :class="{ 'swap-active': toggleMenu }"
                    >
                        <Icon icon="tabler:arrow-bar-to-left" class="swap-on" />
                        <Icon icon="tabler:arrow-bar-to-right" class="swap-off" />
                    </span>
                </button>
            </div>
        </div>
        <div class="grow" :class="[actived ? 'max-sm:block' : 'max-sm:hidden']">
            <RouterView v-slot="{ Component, route: { path } }">
                <transition name="slide-right">
                    <Suspense>
                        <div class="w-full h-full overflow-hidden">
                            <component :is="Component" :key="path" :room="actived" />
                        </div>
                        <template #fallback>
                            <div class="w-full h-full flex justify-center items-center">
                                <span class="loading loading-spinner loading-md"></span>
                            </div>
                        </template>
                    </Suspense>
                </transition>
            </RouterView>
        </div>
    </div>
</template>
