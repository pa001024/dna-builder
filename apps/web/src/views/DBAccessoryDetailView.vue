<script lang="ts" setup>
import { useTranslation } from "i18next-vue"
import { computed } from "vue"
import { useRoute } from "vue-router"
import { charAccessoryData, hairData, headFrameData, skinData, weaponAccessoryData, weaponSkinData } from "@/data/d/accessory.data"
import { headSculptureData } from "@/data/d/headsculpture.data"
import { titleFrameData } from "@/data/d/titleframe.data"
import { titleFrameIdToKey } from "@/utils/title-frame/title-frame.generated"

const { t } = useTranslation()

type AccessoryType = "char" | "weapon" | "skin" | "weaponskin" | "hair" | "headframe" | "head" | "titleframe"
type AccessoryDetailItem =
    | ((typeof charAccessoryData)[number] & { accessoryType: "char" })
    | ((typeof weaponAccessoryData)[number] & { accessoryType: "weapon" })
    | ((typeof skinData)[number] & { accessoryType: "skin" })
    | ((typeof weaponSkinData)[number] & { accessoryType: "weaponskin" })
    | ((typeof hairData)[number] & { accessoryType: "hair" })
    | ((typeof headFrameData)[number] & { accessoryType: "headframe" })
    | ((typeof headSculptureData)[number] & { accessoryType: "head" })
    | ((typeof titleFrameData)[number] & { accessoryType: "titleframe"; frame: string })

const route = useRoute()

/**
 * 从路由参数读取饰品类型。
 */
const accessoryType = computed(() => {
    const value = route.params.accessoryType as string
    if (value === "weapon") {
        return "weapon"
    }
    if (value === "headframe") {
        return "headframe"
    }
    if (value === "head") {
        return "head"
    }
    if (value === "weaponskin") {
        return "weaponskin"
    }
    if (value === "hair") {
        return "hair"
    }
    if (value === "titleframe") {
        return "titleframe"
    }
    return value === "skin" ? "skin" : "char"
})

/**
 * 从路由参数读取饰品 ID。
 */
const accessoryId = computed(() => Number(route.params.accessoryId))

/**
 * 根据类型和 ID 获取饰品详情。
 */
const accessory = computed(() => {
    // 称号框的数据结构与外观看不同（框面 key 单独查），单独分支
    if (accessoryType.value === "titleframe") {
        const item = titleFrameData.find(v => v.id === accessoryId.value)
        return item ? { ...item, accessoryType: "titleframe" as const, frame: titleFrameIdToKey[item.id] ?? "" } : null
    }
    const sourceMap = {
        char: charAccessoryData,
        weapon: weaponAccessoryData,
        skin: skinData,
        weaponskin: weaponSkinData,
        hair: hairData,
        headframe: headFrameData,
        head: headSculptureData,
    }
    const source = sourceMap[accessoryType.value]
    const item = source.find(v => v.id === accessoryId.value)
    return item ? ({ ...item, accessoryType: accessoryType.value as AccessoryType } as AccessoryDetailItem) : null
})
</script>

<template>
    <div class="h-full flex flex-col">
        <ScrollSpyLayout auto nav-kicker="DATABASE" v-if="accessory" class="flex-1">
            <!-- 居中容器：与首页一致的纸面排版宽度 -->
            <div class="mx-auto max-w-6xl px-4 py-4 md:px-5">
                <div>
                    <DBAccessoryDetailItem :accessory="accessory" />
                </div>
            </div>
        </ScrollSpyLayout>

        <div v-else class="flex-1 flex items-center justify-center">
            <div class="text-base-content/70">{{ t("accessory.notFound") }}</div>
        </div>
    </div>
</template>
