<script setup lang="ts">
import * as echarts from "echarts"
import { computed, nextTick, onMounted, onUnmounted, ref, watch } from "vue"
import { useChartPalette } from "@/utils/chart-theme"

const props = withDefaults(
    defineProps<{
        /** 背水值 */
        desperate: number
        /** 昂扬值 */
        boost: number
        /** 当前生命值比例（0-1），竖线标记用 */
        hpPercent?: number
        /** 图表宽度 */
        width?: number
        /** 图表高度 */
        height?: number
    }>(),
    {
        hpPercent: 1,
        height: 400,
    }
)

const emit = defineEmits<{
    /** 点击曲线区域选择生命值比例（0-1，对齐设置下拉的档位） */
    "update:hpPercent": [value: number]
}>()

const chartRef = ref<HTMLElement | null>(null)
let chartInstance: echarts.ECharts | null = null
let resizeObserver: ResizeObserver | null = null
const palette = useChartPalette()

/**
 * 计算背水收益倍率。
 * @param hpPercent 血量百分比
 * @returns 背水收益倍率
 */
function calculateDesperateMultiplier(hpPercent: number): number {
    const clampedHpPercent = Math.max(0.25, Math.min(1, hpPercent))
    return 1 + 4 * props.desperate * (1 - clampedHpPercent) * (1.5 - clampedHpPercent)
}

/**
 * 计算昂扬收益倍率。
 * @param hpPercent 血量百分比
 * @returns 昂扬收益倍率
 */
function calculateBoostMultiplier(hpPercent: number): number {
    const clampedHpPercent = Math.max(0, Math.min(1, hpPercent))
    return 1 + props.boost * clampedHpPercent
}

/**
 * 计算总计收益倍率。
 * @param hpPercent 血量百分比
 * @returns 总计收益倍率
 */
function calculateTotalMultiplier(hpPercent: number): number {
    return calculateDesperateMultiplier(hpPercent) * calculateBoostMultiplier(hpPercent)
}

const chartData = computed(() => {
    const hpValues: number[] = []
    const desperateValues: number[] = []
    const boostValues: number[] = []
    const totalValues: number[] = []
    let maxValue = 1

    for (let i = 0; i <= 100; i++) {
        const hpPercent = i / 100
        const desperate = calculateDesperateMultiplier(hpPercent)
        const boost = calculateBoostMultiplier(hpPercent)
        const total = calculateTotalMultiplier(hpPercent)

        hpValues.push(i)
        desperateValues.push(Number(desperate.toFixed(4)))
        boostValues.push(Number(boost.toFixed(4)))
        totalValues.push(Number(total.toFixed(4)))
        maxValue = Math.max(maxValue, desperate, boost, total)
    }

    return {
        hpValues,
        desperateValues,
        boostValues,
        totalValues,
        maxValue: Math.ceil(maxValue * 5) / 5,
    }
})

const totalExtremePoint = computed(() => {
    let maxIndex = 0
    let maxValue = chartData.value.totalValues[0] ?? 0

    chartData.value.totalValues.forEach((value, index) => {
        if (value > maxValue) {
            maxValue = value
            maxIndex = index
        }
    })

    return {
        hp: chartData.value.hpValues[maxIndex] ?? 0,
        value: maxValue,
    }
})

const chartOption = computed<echarts.EChartsOption>(() => {
    const c = palette.value
    return {
        textStyle: { color: c.muted, fontSize: 11 },
        animation: false,
        grid: {
            left: 44,
            right: 20,
            top: 24,
            bottom: 40,
            containLabel: true,
        },
        legend: {
            textStyle: { color: c.muted, fontSize: 11 },
            icon: "roundRect",
            itemWidth: 12,
            itemHeight: 3,
            top: 4,
            data: ["背水", "昂扬", "总计"],
        },
        tooltip: {
            backgroundColor: c.surface,
            borderColor: c.border,
            textStyle: { color: c.text, fontSize: 12 },
            trigger: "axis",
            axisPointer: {
                type: "line",
            },
            valueFormatter: value => (typeof value === "number" ? value.toFixed(3) : String(value)),
        },
        xAxis: {
            type: "value",
            name: "血量百分比 (%)",
            nameLocation: "center",
            nameGap: 18,
            min: 0,
            max: 100,
            interval: 20,
            nameTextStyle: { color: c.muted, fontSize: 11 },
            axisLine: { lineStyle: { color: c.axis } },
            axisTick: { show: false },
            axisLabel: {
                color: c.muted,
                margin: 6,
                hideOverlap: false,
                showMinLabel: true,
                showMaxLabel: true,
                formatter: value => `${Number(value)}`,
            },
            splitLine: {
                show: true,
                lineStyle: {
                    color: c.grid,
                },
            },
        },
        yAxis: {
            type: "value",
            name: "收益倍数",
            nameLocation: "middle",
            nameRotate: 90,
            nameGap: 18,
            min: 1,
            max: chartData.value.maxValue + 0.2,
            scale: true,
            nameTextStyle: { color: c.muted, fontSize: 11 },
            axisLine: { lineStyle: { color: c.axis } },
            axisTick: { show: false },
            axisLabel: {
                color: c.muted,
                margin: 6,
                hideOverlap: false,
                showMinLabel: true,
                showMaxLabel: true,
                formatter: value => Number(value).toFixed(1),
            },
            splitLine: {
                show: true,
                lineStyle: {
                    color: c.grid,
                },
            },
        },
        series: [
            {
                name: "背水",
                type: "line",
                showSymbol: false,
                smooth: true,
                data: chartData.value.hpValues.map((hp, index) => [hp, chartData.value.desperateValues[index]]),
                lineStyle: {
                    width: 2,
                    color: c.error,
                },
                itemStyle: {
                    color: c.error,
                },
                emphasis: {
                    focus: "series",
                },
            },
            {
                name: "昂扬",
                type: "line",
                showSymbol: false,
                smooth: true,
                data: chartData.value.hpValues.map((hp, index) => [hp, chartData.value.boostValues[index]]),
                lineStyle: {
                    width: 2,
                    color: c.primary,
                },
                itemStyle: {
                    color: c.primary,
                },
                emphasis: {
                    focus: "series",
                },
            },
            {
                name: "总计",
                type: "line",
                showSymbol: false,
                smooth: true,
                data: chartData.value.hpValues.map((hp, index) => [hp, chartData.value.totalValues[index]]),
                lineStyle: {
                    width: 2,
                    color: c.success,
                    type: "dashed",
                },
                itemStyle: {
                    color: c.success,
                },
                markPoint: {
                    symbol: "pin",
                    symbolSize: 44,
                    label: {
                        formatter: "{b}\n{c}",
                        color: c.onPrimary,
                    },
                    itemStyle: {
                        color: c.success,
                    },
                    data: [
                        {
                            name: "极值点",
                            value: Number(totalExtremePoint.value.value.toFixed(3)),
                            xAxis: totalExtremePoint.value.hp,
                            yAxis: totalExtremePoint.value.value,
                        },
                    ],
                },
                markLine: {
                    silent: true,
                    symbol: ["none", "none"],
                    lineStyle: {
                        color: c.muted,
                        width: 1,
                        type: "solid",
                    },
                    label: {
                        formatter: `当前 ${Number((props.hpPercent * 100).toFixed(1))}%`,
                        // 贴到底部：顶部是极值点 pin 与其标签，靠边时按方向翻转对齐避免出界
                        position: "insideStartTop",
                        align: props.hpPercent >= 0.7 ? "right" : props.hpPercent <= 0.3 ? "left" : "center",
                        rotate: 0,
                        distance: 6,
                        color: c.text,
                        fontSize: 11,
                        backgroundColor: c.surface,
                        borderColor: c.border,
                        borderWidth: 1,
                        borderRadius: 2,
                        padding: [2, 5],
                    },
                    data: [{ xAxis: props.hpPercent * 100 }],
                },
                emphasis: {
                    focus: "series",
                },
            },
        ],
    }
})

/**
 * 点击绘图区选择生命值比例：对齐设置下拉的档位（1% 或 5% 的整数倍）。
 * @param event zrender 点击事件坐标
 */
function handleChartClick(event: { offsetX: number; offsetY: number }): void {
    if (!chartInstance) {
        return
    }

    const point: [number, number] = [event.offsetX, event.offsetY]
    if (!chartInstance.containPixel({ gridIndex: 0 }, point)) {
        return
    }

    const [value] = chartInstance.convertFromPixel({ gridIndex: 0 }, point) as number[]
    if (!Number.isFinite(value)) {
        return
    }

    const percent = value <= 3 ? 1 : Math.max(5, Math.min(100, Math.round(value / 5) * 5))
    if (Math.abs(percent / 100 - props.hpPercent) > 1e-6) {
        emit("update:hpPercent", percent / 100)
    }
}

/**
 * 重绘图表。
 */
function renderChart(): void {
    if (!chartRef.value) {
        return
    }

    if (!chartInstance) {
        chartInstance = echarts.init(chartRef.value)
        chartInstance.getZr().on("click", handleChartClick)
    }

    chartInstance.setOption(chartOption.value, { notMerge: true })
    chartInstance.resize()
}

/**
 * 处理图表尺寸变化。
 */
function handleResize(): void {
    chartInstance?.resize()
}

watch(
    chartOption,
    async () => {
        await nextTick()
        renderChart()
    },
    { immediate: true }
)

onMounted(() => {
    window.addEventListener("resize", handleResize)

    if (chartRef.value && "ResizeObserver" in window) {
        resizeObserver = new ResizeObserver(() => {
            chartInstance?.resize()
        })
        resizeObserver.observe(chartRef.value)
    }

    renderChart()
})

onUnmounted(() => {
    window.removeEventListener("resize", handleResize)
    resizeObserver?.disconnect()
    resizeObserver = null
    chartInstance?.dispose()
    chartInstance = null
})
</script>

<template>
    <div class="w-full overflow-hidden">
        <div ref="chartRef" :style="{ height: `${props.height}px` }" class="w-full"></div>
    </div>
</template>
