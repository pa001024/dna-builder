import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { createInstance, type i18n as I18n } from "i18next"
import i18nextVue from "i18next-vue"
import { createPinia } from "pinia"
import { beforeAll, describe, expect, it } from "vitest"
import { createSSRApp, defineComponent, h } from "vue"
import { renderToString } from "vue/server-renderer"
import TranscendGearAffixOverviewDialog from "@/components/transcend-build/TranscendGearAffixOverviewDialog.vue"
import { createDefaultTranscendBuildSettings, getGearTemperingAffixPool, inlays, type TranscendGearItemConfig, uniqueEquips } from "@/data"
import { getBaseNameOptions, getCurrentSeasonId, getGearIconSrc } from "@/utils/transcend-gear/catalog"
import { getGearAffixTitle, getItemAffixLines, getItemSocketLines, isBaseGearLine } from "@/utils/transcend-gear/display"
import { buildGearItem, canAffixBeAncient, getRandomAffixPool } from "@/utils/transcend-gear/generation"
import { cleanGameMarkup } from "@/utils/transcendence-display"

/**
 * 装备词缀一览弹窗 SSR：一件装备一行、词缀逐条平铺，行首标记 / 宝石孔位 / 品质底色来自装备卡；
 * 分组标题为角色头像 + `名称·角色位`；默认开启「隐藏数值」时不输出数值、基础固定词缀与暗金专属词条。
 */

const translation = JSON.parse(
    readFileSync(fileURLToPath(new URL("../../../public/i18n/zh-CN/translation.json", import.meta.url)), "utf8")
) as Record<string, unknown>

let i18n: I18n
beforeAll(async () => {
    i18n = createInstance()
    await i18n.init({ lng: "zh-CN", fallbackLng: false, resources: { "zh-CN": { translation } } })
})

/** 普通装备：基础词条 + 太古 / 随机 / 淬炼 + 满级最终精锻（与做装同口径） */
function normalItem(slotType: number): TranscendGearItemConfig {
    const base = getBaseNameOptions(slotType)[0]
    const pool = getRandomAffixPool(slotType)
    const ancientAffix = pool.find(affix => canAffixBeAncient(affix))
    const randomAffixes = pool
        .filter(affix => affix !== ancientAffix)
        .slice(0, 2)
        .map(affix => ({
            affixId: affix.id,
            rollLevel: Math.max(1, Math.round(affix.totalValueLevel || 1)),
            masterworkLevel: 0,
            ancient: false,
            finalMasterwork: false,
        }))
    if (ancientAffix) {
        randomAffixes.unshift({
            affixId: ancientAffix.id,
            rollLevel: Math.max(1, Math.round(ancientAffix.totalValueLevel || 1)),
            masterworkLevel: 0,
            ancient: true,
            finalMasterwork: false,
        })
    }
    const finalTarget = randomAffixes.find(roll => !roll.ancient) ?? randomAffixes[0]
    const tempering = getGearTemperingAffixPool(slotType)[0]
    const gemId = inlays[0]?.id
    return buildGearItem(slotType, {
        rarityId: 5,
        equipBaseScore: 50,
        iconId: base.id,
        randomAffixes,
        temperingAffix: tempering
            ? {
                  affixId: tempering.id,
                  rollLevel: Math.max(1, Math.round(tempering.totalValueLevel || 1)),
                  masterworkLevel: 0,
                  ancient: false,
                  finalMasterwork: false,
              }
            : undefined,
        masterworkLevel: 10,
        finalMasterworkAffixId: finalTarget?.affixId,
        sockets: gemId ? [{ socketIndex: 0, gemId }] : undefined,
        socketCount: gemId ? 1 : 0,
        seasonId: getCurrentSeasonId(),
    })
}

/** 暗金装备：专属词条单独存 `uniqueAffix` */
function uniqueItem(): { item: TranscendGearItemConfig; slotId: number } {
    const equip = uniqueEquips[0]
    return {
        slotId: 9,
        item: {
            kind: "unique",
            slotType: equip.slot,
            uniqueId: equip.id,
            uniqueAffix: { affixId: equip.affixId, rollLevel: 1, masterworkLevel: 0, ancient: false, finalMasterwork: false },
            affixes: [],
        },
    }
}

/** 全局组件桩：测试环境无 unplugin-vue-components 自动注册 */
const SectionHeaderStub = defineComponent({
    props: { title: { type: String, default: "" } },
    setup:
        (props, { slots }) =>
        () =>
            h("header", [h("h2", props.title), slots.trailing?.()]),
})
const ScrollAreaStub = defineComponent({
    setup:
        (_props, { slots }) =>
        () =>
            h("div", slots.default?.()),
})
const IconStub = defineComponent({ setup: () => () => h("span") })
const ImageFallbackStub = defineComponent({
    props: { src: { type: String, default: "" }, alt: { type: String, default: "" } },
    setup: props => () => (props.src ? h("img", { src: props.src, alt: props.alt }) : null),
})

/** SSR 渲染弹窗并取回 Teleport 到 body 的内容 */
async function renderDialog(settings: ReturnType<typeof createDefaultTranscendBuildSettings>): Promise<string> {
    const app = createSSRApp(
        defineComponent({
            render: () => h(TranscendGearAffixOverviewDialog, { open: true, settings }),
        })
    )
    app.use(createPinia())
    app.use(i18nextVue, { i18next: i18n })
    app.component("SectionHeader", SectionHeaderStub)
    app.component("ScrollArea", ScrollAreaStub)
    app.component("Icon", IconStub)
    app.component("ImageFallback", ImageFallbackStub)
    const context: { teleports?: Record<string, string> } = {}
    await renderToString(app, context)
    return context.teleports?.body ?? ""
}

/** 取文本全部出现的次数 */
function occurrences(html: string, text: string): number {
    return html.split(text).length - 1
}

describe("TranscendGearAffixOverviewDialog", () => {
    it("主控 / 协战各一件装备时逐件一行，默认隐藏数值并保留词缀标记", async () => {
        const settings = createDefaultTranscendBuildSettings(1102)
        settings.transcend.enabled = true
        const mainItem = normalItem(1)
        const assist = uniqueItem()
        settings.transcend.mainGear = [{ slotId: 1, item: mainItem }]
        settings.transcend.assist1Gear = [{ slotId: assist.slotId, item: assist.item }]

        const html = await renderDialog(settings)

        expect(html).toContain("装备词缀一览")
        // 分组标题：主控配了角色为「名称·主控」（角色位弱化呈灰色）并带头像，协战未配角色只剩角色位
        expect(html).toContain("芙罗拉<span")
        expect(html).toContain("·主控")
        expect(html).toContain("data-gear-affix-overview-avatar")
        expect(html).toContain("T_Head_Fuluo.webp")
        expect(html).toContain("协战一")
        expect(html).not.toContain("协战一装备")
        expect(html).toContain("未启用")
        expect(occurrences(html, "data-gear-affix-overview-row")).toBe(2)
        expect(occurrences(html, "data-gear-affix-overview-side")).toBe(3)

        const mainLines = getItemAffixLines(mainItem, 1)
        expect(mainLines.length).toBeGreaterThan(1)
        expect(mainLines.some(line => isBaseGearLine(line))).toBe(true)
        // 默认开启「隐藏数值」：随机词缀标题仍输出，数值 / 强度计数 / 基础固定词缀 / 暗金专属词条全部不展示。
        // 标题按非基础行同文案的出现次数精确计数（基础词缀常与随机 / 淬炼同名，不能裸用 not.toContain）
        const titleOf = (line: (typeof mainLines)[number]) =>
            line.affix
                ? cleanGameMarkup(getGearAffixTitle(line.affix, line.summaryParts, text => text ?? "", { effect: "效果:", unknown: "" }))
                : ""
        for (const line of mainLines) {
            if (!line.affix) continue
            const title = titleOf(line)
            const visibleCount = mainLines.filter(other => other.affix && !isBaseGearLine(other) && titleOf(other) === title).length
            expect(occurrences(html, `>${title}<`)).toBe(visibleCount)
            if (line.valueText) expect(html).not.toContain(line.valueText)
        }
        expect(html).not.toContain('data-affix-source="base"')
        expect(html).not.toContain("T50")
        expect(html).toContain("data-gear-overview-icon")
        expect(html).toContain(getGearIconSrc(mainItem))
        expect(html).toContain("bg-linear-15")
        expect(html).toContain("data-gear-affix-overview-hide-values")
        expect(html).toContain("checked")
        // 行首标记按装备卡规则输出：太古 / 最终精锻 / 淬炼（基础行无标记槽；专属行被隐藏）
        expect(mainLines.some(line => line.ancient)).toBe(true)
        expect(mainLines.some(line => line.finalMasterwork)).toBe(true)
        expect(mainLines.some(line => line.tempering)).toBe(true)
        expect(html).toContain('data-forge-layer="ancient"')
        expect(html).toContain('data-forge-layer="finalMasterwork"')
        expect(html).toContain('data-forge-layer="tempering"')
        expect(html).toContain('data-gear-line-point-style="1"')
        expect(html).not.toContain('data-gear-line-point-style="2"')
        // 宝石词缀用装备卡的孔位框 + 宝石图标，而不是色点；宝石数值同样隐藏
        const socketLines = getItemSocketLines(mainItem)
        expect(socketLines.length).toBe(1)
        expect(html).toContain('data-gear-groove-point-style="4"')
        expect(html).toContain("data-gear-groove-icon")
        expect(html).toContain(socketLines[0].iconSrc)
        if (socketLines[0].valueText) expect(html).not.toContain(socketLines[0].valueText)
        // 暗金装备本身仍占一行，专属词条不展示
        expect(html).toContain('data-gear-affix-overview-row="assist1:9"')
        expect(html).toContain(uniqueEquips[0].name)
    })

    it("没有已装备物品时输出空态", async () => {
        const settings = createDefaultTranscendBuildSettings(1102)
        settings.transcend.enabled = true

        const html = await renderDialog(settings)

        expect(html).toContain("当前没有已装备的升华装备")
        expect(occurrences(html, "data-gear-affix-overview-row")).toBe(0)
    })
})
