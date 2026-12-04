import { readFileSync } from "node:fs"
import { beforeAll, describe, expect, it, vi } from "vitest"
import { charMap, createDefaultCharSettings, getSlotMaxInlayCount, normalizeCharSettings, type TranscendGearGroup } from "@/data"
import { runWasmAutogear } from "@/data/CalcWasm"
import { materializeAutoGearChoice } from "./auto-gear"
import { buildAutoGearNativeRequest } from "./auto-gear-native"

/**
 * 原生自动配装 wasm 冒烟：fetch-stub 喂仓库内 wasm 字节，完整走一遍
 * 请求准备 → `dobcc_autogear`（真实 wasm 会话，含三个升华数据模块）→ 选择物化。
 * 只验证链路与产物形状；与 TS 的算法等价由 `crates/dob-calc-core/tests/autogear.rs` 与夹具保证。
 */

const WASM_URL = new URL("../../../public/wasm/dob_calc_core.wasm", import.meta.url)
const MAIN_ID = charMap.get("希尔妲")!.id

beforeAll(() => {
    const bytes = readFileSync(WASM_URL)
    const originalFetch = globalThis.fetch?.bind(globalThis)
    vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input)
        if (url.includes("/wasm/dob_calc_core.wasm")) return new Response(bytes, { status: 200 })
        if (originalFetch) return originalFetch(input, init)
        throw new Error(`unexpected fetch: ${url}`)
    })
})

describe("原生自动配装（dobcc_autogear）", () => {
    it("单槽生成：返回完整选择，物化后满足做装口径", async () => {
        const settings = normalizeCharSettings(createDefaultCharSettings())
        settings.transcend = { ...settings.transcend, enabled: true }
        const contexts = [
            {
                charId: MAIN_ID,
                settings,
                side: "main" as const,
                ownerCharId: MAIN_ID,
                slotIds: [3],
                gear: [] as TranscendGearGroup,
            },
        ]
        const streamed: string[] = []
        const call = await runWasmAutogear(buildAutoGearNativeRequest(contexts), line => streamed.push(line))
        const choices = call.value.groups.main
        // 宿主导入 env.dobcc_log 流式推送：逐行日志与最终结果完全一致
        expect(streamed).toEqual(call.value.log)
        expect(choices).toHaveLength(1)
        expect(choices![0].slotId).toBe(3)
        expect(choices![0].randomAffixIds.length).toBeLessThanOrEqual(4)
        expect(call.value.log.some(line => line.includes("完成 主控 装备生成"))).toBe(true)
        expect(call.value.log.some(line => line.includes("手套"))).toBe(true)

        const entry = materializeAutoGearChoice(choices![0])
        expect(entry).not.toBeNull()
        expect(entry!.item.slotType).toBe(3)
        expect(entry!.item.equipBaseScore).toBe(50)
        expect(entry!.item.sockets?.length ?? 0).toBe(getSlotMaxInlayCount(3))
        expect(entry!.item.affixes.some(roll => roll.source === "base")).toBe(true)
    }, 120_000)
})
