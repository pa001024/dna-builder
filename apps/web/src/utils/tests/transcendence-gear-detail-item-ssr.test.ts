import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { createInstance, type i18n as I18n } from "i18next"
import i18nextVue from "i18next-vue"
import { beforeAll, describe, expect, it } from "vitest"
import { createSSRApp, defineComponent, h } from "vue"
import { renderToString } from "vue/server-renderer"
import DBTranscendenceGearDetailItem from "@/components/DBTranscendenceGearDetailItem.vue"
import { affixes } from "@/data"

/**
 * 升华词条详情卡：技能等级必须以标准属性出现在「属性数值」区块，
 * 不再在「效果信息」区块单开「技能等级」特例行。
 */

const translation = JSON.parse(
    readFileSync(fileURLToPath(new URL("../../../public/i18n/zh-CN/translation.json", import.meta.url)), "utf8")
) as Record<string, unknown>

let i18n: I18n
beforeAll(async () => {
    i18n = createInstance()
    await i18n.init({ lng: "zh-CN", fallbackLng: false, resources: { "zh-CN": { translation } } })
})

const SectionHeaderStub = defineComponent({
    props: { kicker: { type: String, default: "" }, title: { type: String, default: "" }, count: Number },
    setup:
        (props, { slots }) =>
        () =>
            h("div", { "data-section": props.kicker }, [props.title, slots.default?.()]),
})
const CopyIDStub = defineComponent({
    props: { id: { type: [Number, String], default: 0 }, compact: Boolean },
    setup: props => () => h("span", { "data-copy-id": String(props.id) }),
})
const ImageFallbackStub = defineComponent({
    props: { src: { type: String, default: "" }, alt: { type: String, default: "" } },
    setup:
        (props, { slots }) =>
        () =>
            props.src ? h("img", { src: props.src, alt: props.alt }) : slots.default?.(),
})
const IconStub = defineComponent({ setup: () => () => h("span") })
const SRouterLinkStub = defineComponent({
    props: { to: { type: [String, Object], default: "" } },
    setup:
        (_props, { slots }) =>
        () =>
            h("a", slots.default?.()),
})
const RichTextStub = defineComponent({
    props: { text: { type: String, default: "" } },
    setup: props => () => h("span", props.text),
})
const SkillFieldsStub = defineComponent({ props: { skill: Object }, setup: () => () => h("div") })
const AffixCalcStub = defineComponent({ props: { affix: Object }, setup: () => () => h("div") })

async function renderAffix(affixId: number): Promise<string> {
    const affix = affixes.find(item => item.id === affixId)!
    const app = createSSRApp(defineComponent({ render: () => h(DBTranscendenceGearDetailItem, { affix }) }))
    app.use(i18nextVue, { i18next: i18n })
    app.component("SectionHeader", SectionHeaderStub)
    app.component("CopyID", CopyIDStub)
    app.component("ImageFallback", ImageFallbackStub)
    app.component("Icon", IconStub)
    app.component("SRouterLink", SRouterLinkStub)
    app.component("RichText", RichTextStub)
    app.component("SkillFields", SkillFieldsStub)
    app.component("DBTranscendenceAffixCalc", AffixCalcStub)

    return renderToString(app)
}

/** 取指定 kicker 的区块全文（含嵌套标签） */
function sectionOf(html: string, kicker: string): string {
    const start = html.indexOf(`data-section="${kicker}"`)
    expect(start, `未找到区块 ${kicker}`).toBeGreaterThanOrEqual(0)
    const next = html.indexOf("data-section=", start + 1)

    return html.slice(start, next < 0 ? undefined : next)
}

describe("DBTranscendenceGearDetailItem 技能等级：标准属性", () => {
    it("180101：战技技能等级 +10 进入属性数值，不再渲染特例技能等级行", async () => {
        const html = await renderAffix(180101)
        const attrs = sectionOf(html, "ATTRIBUTES")

        expect(attrs).toContain("战技技能等级")
        expect(attrs).toContain("+10")
        expect(html).not.toContain("data-skill-level")
        expect(html).not.toContain("data-skill-level-value")
    })

    it("180102：终结技技能等级按标准属性名展示", async () => {
        const html = await renderAffix(180102)

        expect(sectionOf(html, "ATTRIBUTES")).toContain("终结技技能等级")
        expect(html).not.toContain("data-skill-level-value")
    })

    it("1038（Plan 3 技能等级）：属性数值展示战技技能等级，标题取标准属性名，描述不重复", async () => {
        const html = await renderAffix(1038)

        expect(sectionOf(html, "ATTRIBUTES")).toContain("战技技能等级")
        expect(html).not.toContain('data-section="DESCRIPTION"')
        expect(html).not.toContain("data-skill-level-value")
    })

    it("无技能等级词条不出现技能等级属性行（150401）", async () => {
        const html = await renderAffix(150401)

        expect(sectionOf(html, "ATTRIBUTES")).not.toContain("技能等级")
        expect(html).not.toContain("data-skill-level-value")
    })
})

describe("DBTranscendenceGearDetailItem 适用部位：随机 / 淬炼分组", () => {
    /** SLOTS 区块内指定来源组的槽位行数（按 data-slot-group 计数） */
    function slotGroupCount(html: string, group: string): number {
        return [...sectionOf(html, "SLOTS").matchAll(new RegExp(`data-slot-group="${group}"`, "g"))].length
    }

    it("1009（雷属性攻击）：随机组 2 部位、淬炼组 4 部位分行展示，不再杂糅", async () => {
        const html = await renderAffix(1009)
        const slots = sectionOf(html, "SLOTS")

        expect(slotGroupCount(html, "random")).toBe(2)
        expect(slotGroupCount(html, "temper")).toBe(4)
        expect(slots).toContain("随机")
        expect(slots).toContain("淬炼")
        expect(slots).toContain("手套")
        expect(slots).toContain("戒指")
        expect(slots).toContain("靴子")
        expect(slots).toContain("耳环")
        expect(slots).toContain("项链")
        expect(slots).not.toContain("头盔")
    })

    it("1038（无池随机词缀）：只有随机组，不出现淬炼组", async () => {
        const html = await renderAffix(1038)

        expect(slotGroupCount(html, "random")).toBe(1)
        expect(slotGroupCount(html, "temper")).toBe(0)
    })

    it("2001（暗金词缀）：只有无标号单组，不出现随机 / 淬炼标号", async () => {
        const html = await renderAffix(2001)
        const slots = sectionOf(html, "SLOTS")

        expect(slotGroupCount(html, "random")).toBe(0)
        expect(slotGroupCount(html, "temper")).toBe(0)
        expect(slotGroupCount(html, "other")).toBe(1)
        expect(slots).not.toContain(">随机<")
        expect(slots).not.toContain(">淬炼<")
    })
})
