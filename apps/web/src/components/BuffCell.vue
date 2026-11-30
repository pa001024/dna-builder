<script setup lang="ts">
import { useTranslation } from "i18next-vue"
import { LeveledBuff } from "@/data/leveled"
import { format100 } from "@/util"
import { effectConditionKey } from "@/utils/effect-condition"

const { t } = useTranslation()

const props = defineProps<{
    buff: LeveledBuff
    lv: number
    selected?: boolean
    income: number
    title?: string
    /** 展示名（缺省取 `t(buff.名称)`；溯源卡片传本地化根源名） */
    displayName?: string
    /** 覆盖率（0-1，仅选中且父级提供时显示覆盖率控件） */
    coverage?: number
    /** 显式描述（特效行传入的国际化熔炼/效果文案，仅在 buff 无自带手写描述时展示） */
    description?: string
    /** BUFF 是否被已装备 MOD 禁用（数据 `禁用` 命中）：名称加删除线且不产生收益 */
    disabled?: boolean
    /** 禁用该 BUFF 的 MOD 名称（用于悬停提示） */
    disabledBy?: string
    /** 不可控条件勾选文案（特效选择中展示） */
    conditionLabel?: string
    /** 不可控条件是否计入 */
    conditionChecked?: boolean
}>()
const emit = defineEmits<{
    setBuffLv: [buff: LeveledBuff, level: number]
    setBuffCoverage: [buff: LeveledBuff, coverage: number]
    setBuffCondition: [buff: LeveledBuff, checked: boolean]
}>()

const setBuffLv = (buff: LeveledBuff, lv: number) => {
    emit("setBuffLv", buff, lv)
}

/** 切换不可控条件勾选 */
function setBuffCondition(event: Event) {
    emit("setBuffCondition", props.buff, (event.target as HTMLInputElement).checked)
}
</script>
<template>
    <div class="flex">
        <ShowProps
            side="top"
            :props="buff.getProperties()"
            :attr="buff.dynamicAttr"
            :code="buff.code"
            :applicable-skill="buff.技能"
            :title="title"
            :note="disabled ? (disabledBy ? t('buff-editor.disabled_by', { mod: disabledBy }) : t('buff-editor.disabled')) : undefined"
        >
            <div
                class="relative flex h-full min-h-22 flex-1 cursor-pointer flex-col gap-2 overflow-hidden rounded-xs border p-3 transition-colors duration-200"
                :class="{
                    'border-primary/70 bg-primary/8 hover:border-primary': selected,
                    'border-base-content/10 bg-base-content/3 hover:border-primary/40 hover:bg-primary/3': !selected,
                }"
            >
                <span v-if="selected" class="pointer-events-none absolute inset-y-0 left-0 w-0.5 bg-primary" aria-hidden="true" />
                <div class="flex min-h-8 items-start gap-2">
                    <div class="flex min-w-0 flex-1 items-start gap-1.5 text-sm font-medium leading-snug">
                        <Icon
                            v-if="selected"
                            icon="ri:checkbox-circle-fill"
                            class="mt-0.5 size-3.5 shrink-0 text-primary"
                        />
                        <span class="wrap-break-word" :class="{ 'line-through decoration-base-content/50': disabled }">
                            {{ displayName ?? t(buff.名称) }}
                        </span>
                    </div>
                    <div v-if="income" class="shrink-0 text-right">
                        <div class="text-[0.625rem] font-medium tracking-[0.12em] text-base-content/40">
                            {{ t("char-build.income") }}
                        </div>
                        <div class="mt-1 font-orbitron text-[0.8125rem] font-semibold leading-none text-primary">
                            {{ format100(income) }}
                        </div>
                    </div>
                </div>
                <div v-if="buff.描述 || description" class="line-clamp-3 text-xs leading-5 text-base-content/55">
                    {{ buff.描述 ? t(buff.描述) : description }}
                </div>
                <div
                    v-if="buff.mx || (selected && coverage !== undefined) || (selected && conditionLabel)"
                    class="mt-auto flex items-center gap-2 border-t border-base-content/10 pt-2"
                >
                    <div v-if="buff.mx" class="flex h-6 items-center gap-1.5">
                        <span class="font-orbitron text-[0.625rem] tracking-wide text-base-content/40">Lv.</span>
                        <template v-if="buff.等级来源">
                            <span class="font-orbitron text-xs font-medium text-base-content/70">{{ lv }}</span>
                            <span class="font-orbitron text-[0.625rem] tracking-wide text-base-content/40">({{ buff.等级来源 }})</span>
                        </template>
                        <NumberInput
                            v-else-if="selected"
                            :model-value="lv"
                            :min="buff.lx || 0"
                            :max="buff.mx"
                            @update:model-value="setBuffLv(buff, $event)"
                        />
                        <span v-else class="font-orbitron text-xs font-medium text-base-content/70">{{ lv }}</span>
                    </div>
                    <label
                        v-if="selected && conditionLabel"
                        class="flex items-center gap-1.5 text-[0.6875rem] text-base-content/60 cursor-pointer"
                        @click.stop
                    >
                        <input
                            type="checkbox"
                            class="checkbox checkbox-xs checkbox-primary"
                            :checked="conditionChecked"
                            @change="setBuffCondition"
                        />
                        {{ t(effectConditionKey(conditionLabel)) }}
                    </label>
                    <div v-if="selected && coverage !== undefined" class="ml-auto shrink-0">
                        <CoverageDialog
                            :coverage="coverage"
                            :title="t('char-build.coverage')"
                            :hint="t('char-build.set_buff_coverage')"
                            @update-coverage="emit('setBuffCoverage', buff, $event)"
                        />
                    </div>
                </div>
            </div>
        </ShowProps>
    </div>
</template>
