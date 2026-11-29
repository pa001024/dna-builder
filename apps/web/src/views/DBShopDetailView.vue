<script lang="ts" setup>
import { useTranslation } from "i18next-vue"
import { computed } from "vue"
import { useRoute } from "vue-router"
import shopData from "@/data/d/shop.data"

const { t } = useTranslation()

const route = useRoute()

const shopId = computed(() => route.params.shopId as string)
const shop = computed(() => shopData.find(s => s.id === shopId.value))
</script>

<template>
    <div class="h-full flex flex-col">
        <ScrollSpyLayout auto nav-kicker="DATABASE" v-if="shop" class="flex-1">
            <!-- 居中容器：与首页一致的纸面排版宽度 -->
            <div class="mx-auto max-w-6xl px-4 py-4 md:px-5">
                <div>
                    <!-- 使用 ShopDetailItem 组件显示商店详情 -->
                    <DBShopDetailItem :shop="shop" />
                </div>
            </div>
        </ScrollSpyLayout>

        <div v-else class="flex-1 flex items-center justify-center">
            <div class="text-base-content/70">{{ t("db-shop-detail-view.not_found") }}</div>
        </div>
    </div>
</template>
