import { readFileSync } from "node:fs"
import { fileURLToPath } from "node:url"
import { createInstance, type i18n as I18n } from "i18next"
import i18nextVue from "i18next-vue"
import { beforeAll, describe, expect, it } from "vitest"
import { type Component, createSSRApp, defineComponent, h } from "vue"
import { renderToString } from "vue/server-renderer"
import CustomBuffEditor from "@/components/CustomBuffEditor.vue"
import type { SearchSelectOption } from "@/components/SearchSelect.vue"
import { CUSTOM_BUFF_PROPERTIES } from "@/utils/customBuffProperties"
import { matchPinyin } from "@/utils/pinyin-utils"

/**
 * 自定义 BUFF 属性选择：SearchSelect 自适应宽度 + input-bordered 数值框（U150）。
 * 属性名套一层翻译（label = t(键)，缺翻译回落键名），搜索走 label/value 双匹配：
 * 「被动技能等级」既可搜「被动」（译名）也可搜「P技能等级 / p」（原始键）。
 * 仓库无 DOM 挂载环境，SSR 断言接线 + 源码锚点 + matchPinyin 行为三层覆盖。
 */

const translation = JSON.parse(
    readFileSync(fileURLToPath(new URL("../../../public/i18n/zh-CN/translation.json", import.meta.url)), "utf8")
) as Record<string, unknown>

let i18n: I18n
beforeAll(async () => {
    i18n = createInstance()
    await i18n.init({ lng: "zh-CN", fallbackLng: false, resources: { "zh-CN": { translation } } })
})

function componentSource(relative: string): string {
    return readFileSync(new URL(relative, import.meta.url), "utf8")
}

/** 捕获 SearchSelect 收到的 props，验证 options 的翻译接线 */
function createCapture() {
    const captured: { options: SearchSelectOption[]; modelValue: unknown }[] = []
    const SearchSelectStub = defineComponent({
        props: ["modelValue", "options", "label", "clearValue", "clearTitle", "menuWidth", "searchPlaceholder"],
        setup(props) {
            captured.push({ options: props.options as SearchSelectOption[], modelValue: props.modelValue })
            return () => h("div", { "data-search-select-stub": "" }, String(props.label))
        },
    })
    return { captured, SearchSelectStub }
}

async function renderEditor() {
    const { captured, SearchSelectStub } = createCapture()
    const app = createSSRApp(CustomBuffEditor as Component, { buffs: [] })
    app.use(i18nextVue, { i18next: i18n })
    app.component("SearchSelect", SearchSelectStub)
    const html = await renderToString(app)
    return { html, captured }
}

describe("自定义 BUFF 属性选择（SearchSelect 化）", () => {
    it("选项接线：label 套翻译、value 恒为原始键、数量与可写清单一致", async () => {
        const { captured } = await renderEditor()
        expect(captured).toHaveLength(1)
        const options = captured[0].options
        expect(options).toHaveLength(CUSTOM_BUFF_PROPERTIES.length)
        expect(options.map(option => option.value)).toEqual([...CUSTOM_BUFF_PROPERTIES])

        const passive = options.find(option => option.value === "P技能等级")!
        expect(passive.label).toBe("被动技能等级")
        const ultimate = options.find(option => option.value === "Q技能等级")!
        expect(ultimate.label).toBe("终结技技能等级")
        const combat = options.find(option => option.value === "E技能等级")!
        expect(combat.label).toBe("战技技能等级")
    })

    it("无翻译的属性回落键名（攻击 → 攻击）", async () => {
        const { captured } = await renderEditor()
        const attack = captured[0].options.find(option => option.value === "攻击")!
        expect(attack.label).toBe("攻击")
    })

    it("双匹配：译名与原始键都能命中同一选项", () => {
        const label = "被动技能等级"
        const value = "P技能等级"
        const matches = (query: string) => matchPinyin(label, query).match || matchPinyin(String(value), query).match

        expect(matches("被动")).toBe(true)
        expect(matches("beidong")).toBe(true)
        expect(matches("bd")).toBe(true)
        expect(matches("P")).toBe(true)
        expect(matches("p")).toBe(true)
        expect(matches("P技能")).toBe(true)
        expect(matches("格挡")).toBe(false)
    })

    it("SearchSelect 过滤同时吃 label 与 value（双匹配的实现锚点）", () => {
        const source = componentSource("../../components/SearchSelect.vue")
        expect(source).toContain("matchPinyin(option.label, query).match")
        expect(source).toContain("matchPinyin(String(option.value), query).match")
    })

    it("表单结构：SearchSelect + input-bordered 数值框同行，不再用旧 Select", () => {
        const source = componentSource("../../components/CustomBuffEditor.vue")
        expect(source).toContain("<SearchSelect")
        expect(source).toContain(':options="propertyOptions"')
        expect(source).toContain("input input-xs input-bordered")
        expect(source).toContain("label: t(prop)")
        expect(source).not.toContain("<SelectItem")
    })

    it("条目卡片：db-style 派生增益同款 chips，名称套翻译，外层无卡片包裹", () => {
        const source = componentSource("../../components/CustomBuffEditor.vue")
        // 派生增益同款：细边框 + base-content/3 底色 + px-2 py-1 紧凑 chips，网格与 data-derived-buffs 一致
        expect(source).toContain("grid-cols-[repeat(auto-fill,minmax(11rem,1fr))] gap-1")
        expect(source).toContain("bg-base-content/3 px-2 py-1")
        expect(source).toContain("{{ t(buff[0]) }}")
        // 外层不再套卡片：旧包裹类的圆角边框/磨砂/阴影全部移除
        expect(source).not.toContain("backdrop-blur-sm")
        expect(source).not.toContain("bg-base-100/70")
        expect(source).not.toContain("btn-ghost btn-error")
    })

    it("SSR 渲染空态提示", async () => {
        const { html } = await renderEditor()
        expect(html).toContain("暂无自定义BUFF")
    })
})
