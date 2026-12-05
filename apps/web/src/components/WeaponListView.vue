<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { computed, onBeforeUnmount, ref, shallowRef, watch } from "vue"
import type { CharSettings } from "@/composables/useCharSettings"
import { useGameText } from "@/composables/useGameText"
import { CharBuild, LeveledWeapon, weaponData, weaponMap } from "@/data"
import { iterWeaponReplacementIncomes } from "@/data/CharBuildHelper"
import type { Weapon } from "@/data/data-types"
import { getWBuffLvFromSetting } from "@/data/effectLv"
import { useInvStore } from "@/store/inv"
import { useUIStore } from "@/store/ui"
import { format100, format100r } from "@/util"
import { matchPinyin } from "@/utils/pinyin-utils"

const props = defineProps<{
    charBuild?: CharBuild
    melee?: number
    ranged?: number
    defaultTab?: string
    useGlobal?: boolean
    charSettings?: CharSettings
}>()

const { gt, gpt } = useGameText()
const { t } = useTranslation()

const inv = useInvStore()
const ui = useUIStore()

/**
 * 武器卡片高度的估算下界（px）：卡高随列宽浮动（立绘 aspect-square），
 * 首帧后由 VirtualList 按实测值校正，估值只需低于最窄列宽下的实测卡高。
 */
const WEAPON_CARD_HEIGHT = 290

/**
 * 收益分片计算的单片主线程预算（ms）：
 * 每片结束后让出主线程渲染，几十上百次全量构筑重算不再堵住弹窗首帧。
 */
const INCOME_CHUNK_BUDGET_MS = 8

/**
 * 获取武器效果等级：无配装上下文时取全局背包配置，否则取角色配装配置。
 * @param weaponId 武器 ID
 * @param elm 元素属性
 * @returns 效果等级
 */
const getWBuffLv = (weaponId: number, elm: string) =>
    props.useGlobal || !props.charSettings
        ? inv.getWBuffLv(weaponId, elm)
        : getWBuffLvFromSetting(props.charSettings.effectConfig, weaponId, elm)

const tabs = ["全部", "近战", "远程", "单手剑", "长柄", "重剑", "双刀", "鞭刃", "太刀", "手枪", "双枪", "榴炮", "霰弹枪", "突击枪", "弓"]
const activeTab = ref(props.defaultTab || tabs[0])
const searchQuery = ref("")
const selectedMelee = ref(props.melee || 0)
const selectedRanged = ref(props.ranged || 0)
const sortByIncome = ref(true)

// 分类方章 → 装备槽位映射（弹窗中只允许卸下“当前浏览槽位”已装备的武器）
const meleeTypeTabs = new Set(["近战", "单手剑", "长柄", "重剑", "双刀", "鞭刃", "太刀"])
const rangedTypeTabs = new Set(["远程", "手枪", "双枪", "榴炮", "霰弹枪", "突击枪", "弓"])

/** 当前浏览的分类对应装备槽位（全部等无槽位时返回 undefined） */
const currentSlot = computed<"melee" | "ranged" | undefined>(() => {
    if (meleeTypeTabs.has(activeTab.value)) return "melee"
    if (rangedTypeTabs.has(activeTab.value)) return "ranged"
    return undefined
})

/** 当前浏览槽位是否已装备武器（仅已装备时提供卸下按钮） */
const canUnequipCurrentWeapon = computed(
    () => (currentSlot.value === "melee" && selectedMelee.value > 0) || (currentSlot.value === "ranged" && selectedRanged.value > 0)
)

/** 灾厄武器判定依据：武器数据里的伤害类型（当前四把灾厄武器：无止无休 / 权火将熄 / 血染织羽 / 棘刺绝响） */
const CALAMITY_DAMAGE_TYPE = "灾厄"

/**
 * 判断武器是否为灾厄武器。
 * @param weaponId 武器 id（0 表示未装备）
 * @returns 是否为灾厄武器
 */
const isCalamityWeapon = (weaponId: number) => weaponMap.get(weaponId)?.伤害类型 === CALAMITY_DAMAGE_TYPE

/**
 * 拦截并提示灾厄武器装备冲突（同一配装最多只能带一把）。
 * 提示走 ui store 的全局提示条（z-index 高于武器弹窗，弹窗内也能看到），
 * 与换武器后剔除魔之楔的提示保持同一交互。
 * @param equipped 已装备的灾厄武器
 * @param incoming 试图再装备的灾厄武器
 */
function warnCalamityConflict(equipped: Weapon, incoming: Weapon) {
    ui.showErrorMessage(
        t("weapon-list.calamityConflict", {
            first: gt(equipped.名称),
            second: gt(incoming.名称),
        })
    )
}

// 武器大类颜色映射（悬停渐变）
const elementColors: Record<string, string> = {
    近战: "from-yellow-400 to-yellow-600",
    远程: "from-blue-400 to-blue-600",
}

// 武器大类英文徽记（纯装饰，配合等宽大写徽记的造型语言）
const weaponTypeNames: Record<string, string> = {
    近战: "Melee",
    远程: "Ranged",
}

/**
 * 过滤后的武器列表：先按分类方章过滤，再按关键词（中文/拼音）过滤。
 */
const filteredWeapons = computed(() => {
    let filtered = weaponData.filter(w => activeTab.value === "全部" || w.类型.includes(activeTab.value))

    if (searchQuery.value) {
        const query = searchQuery.value
        filtered = filtered.filter(w => {
            // 直接中文匹配
            if (w.名称.includes(query) || w.类型.some(tab => tab.includes(query))) {
                return true
            }
            // 拼音匹配（全拼/首字母）
            const nameMatch = matchPinyin(w.名称, query)
            if (nameMatch.match) return true
            const typeMatch = w.类型.some(tab => matchPinyin(tab, query).match)
            if (typeMatch) return true
            return false
        })
    }

    return filtered
})

// —— 收益计算：分片异步 + 按构筑实例缓存 ——

/**
 * 收益结果缓存：按构筑实例记忆。弹窗每次打开都会重挂载本组件，
 * 而构筑实例在配置未变时保持稳定，重开弹窗直接命中缓存、首帧即已排序；
 * 特效等级向量作为签名，背包 / 配装的特效等级改动会使缓存失效。
 */
const incomeCache = new WeakMap<CharBuild, { signature: string; incomes: Map<number, number> }>()

const weaponIncomes = shallowRef<Map<number, number>>(new Map())
/** 收益是否已完整就绪：就绪后列表才按收益排序，避免分片流入时多次洗牌 */
const incomesReady = ref(true)
/** 收益计算运行号：组件卸载 / 构筑变更后作废旧的分片任务 */
let incomeRunId = 0

/**
 * 收益签名：同一构筑实例下只有各武器特效等级会影响收益结果，
 * 构筑的其余输入（装备 / 魔之楔 / BUFF）变化必然伴随构筑实例重建。
 * @param charBuild 当前构筑
 * @returns 特效等级向量签名
 */
function computeIncomeSignature(charBuild: CharBuild): string {
    return weaponData.map(weapon => getWBuffLv(weapon.id, charBuild.char.属性)).join(",")
}

/**
 * 启动（或重启）收益分片计算：
 * 命中缓存时同步填充，重开弹窗零等待；未命中时按时间预算切片推进，
 * 中途每个分片结束让出主线程，收益数字流式落到卡片上。
 */
function startIncomeComputation(): void {
    incomeRunId++
    const charBuild = props.charBuild
    if (!charBuild) {
        weaponIncomes.value = new Map()
        incomesReady.value = true
        return
    }
    const signature = computeIncomeSignature(charBuild)
    const cached = incomeCache.get(charBuild)
    if (cached && cached.signature === signature) {
        weaponIncomes.value = cached.incomes
        incomesReady.value = true
        return
    }

    const runId = incomeRunId
    const incomes = new Map<number, number>()
    weaponIncomes.value = incomes
    incomesReady.value = false
    const iterator = iterWeaponReplacementIncomes(charBuild, weaponData, weapon => getWBuffLv(weapon.id, charBuild.char.属性))

    const finish = () => {
        weaponIncomes.value = new Map(incomes)
        incomesReady.value = true
        incomeCache.set(charBuild, { signature, incomes: new Map(incomes) })
    }

    const step = () => {
        if (runId !== incomeRunId) return
        const start = performance.now()
        for (;;) {
            const next = iterator.next()
            if (next.done) {
                finish()
                return
            }
            incomes.set(next.value[0], next.value[1])
            if (performance.now() - start >= INCOME_CHUNK_BUDGET_MS) break
        }
        // 流式发布中间结果：卡片收益数字随到随显（排序仍等就绪后一次性应用）
        weaponIncomes.value = new Map(incomes)
        setTimeout(step, 0)
    }
    setTimeout(step, 0)
}

startIncomeComputation()
watch(() => props.charBuild, startIncomeComputation)
onBeforeUnmount(() => {
    incomeRunId++
})

/**
 * 按收益排序后的展示列表；无配装上下文、未开启收益排序或收益未就绪时保持原顺序。
 * 就绪前不排序：分片流入期间多次洗牌会让用户找不到刚才在看的卡片。
 */
const displayedWeapons = computed(() => {
    const charBuild = props.charBuild
    if (!charBuild || !sortByIncome.value || !incomesReady.value) {
        return filteredWeapons.value
    }

    return [...filteredWeapons.value].sort((a, b) => (weaponIncomes.value.get(b.id) || 0) - (weaponIncomes.value.get(a.id) || 0))
})

/**
 * 已装备武器在展示列表中的下标：优先当前浏览槽位，全部页签取近战。
 * 虚拟滚动下选中项不一定在 DOM 中，靠下标滚入视口。
 */
const activeWeaponIndex = computed(() => {
    const ids =
        currentSlot.value === "melee"
            ? [selectedMelee.value]
            : currentSlot.value === "ranged"
              ? [selectedRanged.value]
              : [selectedMelee.value, selectedRanged.value]
    for (const id of ids) {
        if (id <= 0) continue
        const index = displayedWeapons.value.findIndex(weapon => weapon.id === id)
        if (index !== -1) return index
    }
    return null
})

/**
 * 判断武器是否处于选中状态（近战/远程分别对照对应武器槽位）。
 * @param weapon 武器数据
 * @returns 是否已选中
 */
function isSelected(weapon: Weapon) {
    return weapon.类型[0] === "近战" ? selectedMelee.value === weapon.id : selectedRanged.value === weapon.id
}

/**
 * 卡片是否因灾厄唯一限制而不可选：另一槽位已装备灾厄武器，且本卡是灾厄武器本身（再次点击当前选中的灾厄武器不算冲突）。
 * @param weapon 武器数据
 * @returns 是否被灾厄唯一限制挡住
 */
function isCalamityBlocked(weapon: Weapon) {
    if (!isCalamityWeapon(weapon.id) || isSelected(weapon)) return false
    const otherSlotWeaponId = weapon.类型[0] === "近战" ? selectedRanged.value : selectedMelee.value
    return isCalamityWeapon(otherSlotWeaponId)
}

/**
 * 卡片类名：选中态 / 灾厄禁用态 / 悬停反馈。卡片含 backdrop-blur 徽记，
 * 不能挂 animate-ef-rise 入场动画（动画祖先会杀死 blur 后代），故不在这里返回动画类。
 * @param weapon 武器数据
 * @returns 卡片动态类名
 */
function getCardClass(weapon: Weapon): string {
    if (isCalamityBlocked(weapon)) {
        return "cursor-not-allowed opacity-60 border-base-content/15 bg-base-100/50"
    }
    const hover = "cursor-pointer hover:-translate-y-0.5 active:scale-[0.985]"
    if (isSelected(weapon)) {
        return `${hover} border-primary/70 bg-primary/10`
    }
    const typeHover = weapon.类型[0] === "近战" ? "hover:border-yellow-500/70" : "hover:border-blue-500/70"
    return `${hover} ${typeHover} border-base-content/15 bg-base-100/50 hover:border-primary/50`
}

const emits = defineEmits<{
    change: [melee: number, ranged: number]
}>()

/**
 * 选中武器：按大类写入对应槽位并回传。
 *
 * 灾厄武器全局唯一：另一槽位已装备灾厄武器时拦截本次选择并提示，
 * 不写入槽位、也不触发 `change`（弹窗保持打开，等用户换选或先卸下另一把）。
 * @param weapon 被点击的武器
 */
function selectWeapon(weapon: Weapon) {
    const isMelee = weapon.类型[0] === "近战"
    const otherWeaponId = isMelee ? selectedRanged.value : selectedMelee.value
    const otherWeapon = weaponMap.get(otherWeaponId)
    if (isCalamityWeapon(weapon.id) && otherWeapon && isCalamityWeapon(otherWeaponId)) {
        warnCalamityConflict(otherWeapon, weapon)
        return
    }

    if (isMelee) {
        selectedMelee.value = weapon.id
    } else if (weapon.类型[0] === "远程") {
        selectedRanged.value = weapon.id
    } else {
        return
    }
    emits("change", selectedMelee.value, selectedRanged.value)
}

/**
 * 卸下当前浏览槽位已装备的武器（置为空武器 id 0）。
 * 只作用于当前槽位（近战/远程由 activeTab 决定），槽位未装备时不提供此操作。
 * 与选中武器一致：提交后由调用方关闭弹窗并生效。
 */
function unequipCurrentWeapon() {
    if (currentSlot.value === "melee") {
        selectedMelee.value = 0
    } else if (currentSlot.value === "ranged") {
        selectedRanged.value = 0
    } else {
        return
    }
    emits("change", selectedMelee.value, selectedRanged.value)
}
</script>

<template>
    <div class="flex h-full flex-col overflow-hidden">
        <!-- 检索带：下划线搜索 + 计数 + 排序/卸下方章 + 分类方章 -->
        <div class="flex-none border-b border-base-content/15 px-4 pt-4 pb-3">
            <div class="flex flex-wrap items-center gap-2">
                <div class="relative min-w-0 flex-1">
                    <Icon icon="ri:search-line" class="absolute left-0 top-1/2 h-4 w-4 -translate-y-1/2 text-base-content/35" />
                    <input
                        v-model="searchQuery"
                        type="text"
                        :placeholder="t('weapon-list.searchPlaceholder')"
                        class="w-full rounded-none border-b border-base-content/25 bg-transparent py-1.5 pl-7 pr-12 text-sm outline-none transition-colors duration-200 placeholder:text-base-content/35 focus:border-primary"
                    />
                    <span class="pointer-events-none absolute right-0 top-1/2 -translate-y-1/2 font-mono text-[0.6875rem] tabular-nums text-base-content/40">
                        {{ filteredWeapons.length }}
                    </span>
                </div>

                <button
                    type="button"
                    class="btn btn-xs gap-1.5 whitespace-nowrap"
                    :class="sortByIncome ? 'btn-primary' : ''"
                    @click="sortByIncome = !sortByIncome"
                >
                    <Icon icon="ri:sort-number-asc" class="h-3.5 w-3.5" />
                    {{ sortByIncome ? t("weapon-list.sortByIncome") : t("weapon-list.defaultOrder") }}
                </button>

                <button
                    v-if="canUnequipCurrentWeapon"
                    type="button"
                    class="btn btn-xs gap-1.5 whitespace-nowrap border-base-content/20 text-base-content/55 hover:border-error/60 hover:bg-error/10 hover:text-error"
                    @click="unequipCurrentWeapon"
                >
                    <Icon icon="ri:close-line" class="h-3.5 w-3.5" />
                    {{ t("weapon-list.unequipSlot") }}
                </button>
            </div>

            <div class="mt-3 flex flex-wrap gap-1.5">
                <button
                    v-for="tab in tabs"
                    :key="tab"
                    type="button"
                    class="btn btn-xs whitespace-nowrap"
                    :class="activeTab === tab ? 'btn-primary' : ''"
                    @click="activeTab = tab"
                >
                    {{ t(tab) }}
                </button>
            </div>
        </div>

        <!-- 武器网格：虚拟滚动，DOM 只保留可视区内的卡片 -->
        <div v-if="displayedWeapons.length === 0" class="flex flex-1 flex-col items-center justify-center py-24 text-base-content/50">
            <Icon icon="ri:emotion-sad-line" class="mb-5 h-14 w-14 opacity-40" />
            <p class="text-base">{{ t("weapon-list.noResults") }}</p>
        </div>
        <VirtualList
            v-else
            class="flex-1 min-h-0"
            :items="displayedWeapons"
            :item-height="WEAPON_CARD_HEIGHT"
            :item-key="weapon => weapon.id"
            :min-column-width="170"
            :active-index="activeWeaponIndex"
            :gap="12"
            columns="auto"
            v-slot="{ item: weapon, index, rowHeight }"
        >
            <button
                type="button"
                class="group relative flex flex-col overflow-hidden rounded-xs border text-left transition-all duration-200"
                :class="getCardClass(weapon as Weapon)"
                :style="{ minHeight: `${rowHeight}px` }"
                :title="isCalamityBlocked(weapon as Weapon) ? t('weapon-list.calamityConflictHint') : undefined"
                @click="selectWeapon(weapon as Weapon)"
            >
                <!-- 武器类型色条：悬停时显现 -->
                <div
                    class="absolute inset-x-0 top-0 z-10 h-0.5 bg-linear-to-r opacity-0 transition-opacity duration-300 group-hover:opacity-100"
                    :class="elementColors[(weapon as Weapon).类型[0]] || 'from-gray-400 to-gray-600'"
                />

                <!-- 武器立绘 -->
                <div class="relative aspect-square overflow-hidden bg-base-200">
                    <ImageFallback
                        :src="LeveledWeapon.url((weapon as Weapon).icon)"
                        :alt="(weapon as Weapon).名称"
                        class="h-full w-full object-cover transition-transform duration-500 group-hover:scale-105"
                        loading="lazy"
                    >
                        <Icon icon="ri:sword-line" class="h-full w-full opacity-50" />
                    </ImageFallback>

                    <!-- 幽灵序号 + 类型徽记 -->
                    <span
                        class="absolute left-1.5 top-1.5 z-10 bg-base-100/55 px-[0.35rem] py-[0.15rem] text-xl font-black leading-none tracking-[-0.02em] tabular-nums text-base-content/60 backdrop-blur-[2px] transition-colors duration-200 group-hover:text-primary/75"
                    >
                        {{ String(index + 1).padStart(2, "0") }}
                    </span>
                    <span
                        v-if="weaponTypeNames[(weapon as Weapon).类型[0]]"
                        class="absolute right-1.5 top-1.5 z-10 bg-base-100/55 px-[0.45rem] py-[0.2rem] font-mono text-[0.5625rem] uppercase tracking-[0.25em] text-base-content/55 backdrop-blur-[2px] transition-colors duration-200 group-hover:text-primary"
                    >
                        {{ weaponTypeNames[(weapon as Weapon).类型[0]] }}
                    </span>

                    <!-- 悬停遮罩 -->
                    <div class="absolute inset-0 bg-black/0 transition-all duration-300 group-hover:bg-black/20" />

                    <!-- 灾厄唯一锁：另一槽位已装备灾厄武器时，本卡不可再装备 -->
                    <div
                        v-if="isCalamityBlocked(weapon as Weapon)"
                        class="absolute inset-0 z-20 flex flex-col items-center justify-center gap-1 bg-base-300/70 backdrop-blur-[1px]"
                    >
                        <Icon icon="ri:lock-line" class="h-5 w-5 text-error" />
                        <span class="px-2 text-center text-[0.625rem] leading-tight text-base-content/70">
                            {{ t("weapon-list.calamityConflictHint") }}
                        </span>
                    </div>
                </div>

                <!-- 武器信息 -->
                <div class="flex flex-1 flex-col gap-1.5 p-2.5">
                    <h3 class="flex items-center gap-2 text-sm font-bold transition-colors duration-200 group-hover:text-primary">
                        <img
                            :src="LeveledWeapon.typeUrl((weapon as Weapon).类型[1])"
                            :alt="(weapon as Weapon).类型[1]"
                            class="h-7 w-3.5 shrink-0 object-cover pointer-events-none"
                        />
                        <span class="truncate">{{ t((weapon as Weapon).名称) }}</span>
                    </h3>

                    <!-- 伤害类型 + 熔炼：元信息行；伤害类型固定占位，熔炼文案过长时省略 -->
                    <p class="flex min-h-4 items-center gap-2 text-[0.625rem] tracking-wide text-base-content/40">
                        <span v-if="(weapon as Weapon).伤害类型" class="shrink-0">{{ t((weapon as Weapon).伤害类型) }}</span>
                        <span v-if="(weapon as Weapon).熔炼" class="min-w-0 truncate">{{ gpt((weapon as Weapon).熔炼, 5) }}</span>
                    </p>

                    <!-- 配装收益：分片计算途中显示占位，就绪后显示真实收益 -->
                    <div v-if="charBuild" class="flex items-center gap-1.5 text-xs">
                        <Icon icon="ri:bar-chart-line" class="h-3.5 w-3.5 shrink-0 text-primary/80" />
                        <span class="text-base-content/50">{{ t("weapon-list.income") }}:</span>
                        <span v-if="weaponIncomes.has((weapon as Weapon).id)" class="font-orbitron text-[0.8125rem] font-semibold text-primary">
                            {{ format100r(weaponIncomes.get((weapon as Weapon).id) || 0) }}
                        </span>
                        <span v-else class="font-orbitron text-[0.8125rem] font-semibold text-base-content/25">…</span>
                    </div>

                    <!-- 底部属性条：标签 + 数值纵排（与怪物卡片同构），数值占满格宽不挤图标 -->
                    <div class="mt-auto grid grid-cols-3 gap-1 border-t border-base-content/10 pt-1.5">
                        <div class="flex min-w-0 flex-col gap-0.5" :title="t('暴击')">
                            <span class="truncate text-[0.625rem] text-base-content/50">{{ t("暴击") }}</span>
                            <span class="truncate font-orbitron text-[0.6875rem] font-semibold text-warning">{{ format100((weapon as Weapon).暴击) }}</span>
                        </div>
                        <div class="flex min-w-0 flex-col gap-0.5" :title="t('暴伤')">
                            <span class="truncate text-[0.625rem] text-base-content/50">{{ t("暴伤") }}</span>
                            <span class="truncate font-orbitron text-[0.6875rem] font-semibold text-success">{{ format100((weapon as Weapon).暴伤) }}</span>
                        </div>
                        <div class="flex min-w-0 flex-col gap-0.5" :title="t('触发')">
                            <span class="truncate text-[0.625rem] text-base-content/50">{{ t("触发") }}</span>
                            <span class="truncate font-orbitron text-[0.6875rem] font-semibold text-primary">{{ format100((weapon as Weapon).触发) }}</span>
                        </div>
                    </div>
                </div>

                <!-- 选中主色竖条 -->
                <div
                    class="absolute inset-y-0 left-0 z-10 w-0.75 bg-primary transition-opacity duration-200"
                    :class="isSelected(weapon as Weapon) ? 'opacity-100' : 'opacity-0'"
                />
            </button>
        </VirtualList>

        <!-- 底部统计条 -->
        <div class="flex-none border-t border-base-content/15 px-4 py-2.5">
            <p class="text-[0.6875rem] tracking-wide text-base-content/50">
                共
                <b class="font-orbitron text-sm font-semibold text-primary">{{ displayedWeapons.length }}</b>
                件武器
            </p>
        </div>
    </div>
</template>
