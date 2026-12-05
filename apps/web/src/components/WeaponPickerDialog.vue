<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import type { CharSettings } from "@/composables/useCharSettings"
import type { CharBuild } from "@/data"

/**
 * 武器选择弹窗：reka-ui 标准模态容器（半透明毛玻璃 + 直角细边框），与 MonsterPickerDialog 同构。
 * 内容区固定 85vh 高，为 WeaponListView 的虚拟滚动提供确定的视口高度；
 * 选中即关闭，由调用方在 change 事件里写入近战 / 远程武器槽位。
 */
const { t } = useTranslation()

const open = defineModel<boolean>({ default: false })

defineProps<{
    charBuild?: CharBuild
    melee?: number
    ranged?: number
    defaultTab?: string
    useGlobal?: boolean
    charSettings?: CharSettings
}>()

const emit = defineEmits<{
    change: [melee: number, ranged: number]
}>()

/**
 * 武器槽位变化即提交并关闭弹窗。
 * @param melee 近战武器 id
 * @param ranged 远程武器 id
 */
function pick(melee: number, ranged: number) {
    emit("change", melee, ranged)
    open.value = false
}
</script>

<template>
    <DialogRoot :open="open" @update:open="open = $event">
        <DialogPortal>
            <DialogOverlay class="fixed inset-0 z-30 bg-gray-900/50 backdrop-blur-sm data-[state=open]:animate-overlayShow" />
            <DialogContent
                class="fixed top-1/2 left-1/2 z-100 flex h-[85vh] w-[90vw] max-w-6xl translate-x-[-50%] translate-y-[-50%] flex-col overflow-hidden rounded-xs border border-base-content/15 bg-base-100/70 shadow-lg backdrop-blur-md data-[state=open]:animate-contentShow"
            >
                <div class="flex min-h-0 flex-1 flex-col">
                    <div class="shrink-0 border-b border-base-content/10 px-4 pt-3 pb-2">
                        <DialogTitle class="text-base font-semibold text-base-content">
                            {{ t("char-build.select_weapon") }}
                        </DialogTitle>
                    </div>
                    <WeaponListView
                        class="min-h-0 flex-1"
                        :char-build="charBuild"
                        :default-tab="defaultTab"
                        :melee="melee"
                        :ranged="ranged"
                        :use-global="useGlobal"
                        :char-settings="charSettings"
                        @change="pick"
                    />
                </div>
                <DialogClose
                    class="absolute top-2.5 right-2.5 z-10 cursor-pointer rounded-xs border border-base-content/20 bg-base-100/80 p-1 text-base-content/60 backdrop-blur transition-colors duration-150 hover:border-primary/50 hover:text-primary"
                    aria-label="close"
                >
                    <Icon icon="radix-icons:cross2" class="block size-3.5" />
                </DialogClose>
            </DialogContent>
        </DialogPortal>
    </DialogRoot>
</template>
