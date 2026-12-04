import { createPinia, setActivePinia } from "pinia"
import { beforeEach, describe, expect, it } from "vitest"
import {
    createDefaultCharSettings,
    getBuffLvFromSnapshot,
    getWBuffLvFromSnapshot,
    modEffectMap,
    normalizeCharSettings,
    weaponEffectMap,
} from "@/data"
import { createCharBuildFromSettings } from "@/data/CharBuildHelper"
import { useInvStore } from "@/store/inv"

const MOD_ID = 32301
const WEAPON_ID = 10201
const MOD_MAX = modEffectMap.get(MOD_ID)?.mx || 1
const WEAPON_MAX = weaponEffectMap.get(WEAPON_ID)?.mx || 1

const localStorageMock = (() => {
    let store: Record<string, string> = {}
    return {
        clear: () => {
            store = {}
        },
        getItem: (key: string) => (key in store ? store[key] : null),
        setItem: (key: string, value: string) => {
            store[key] = value
        },
        removeItem: (key: string) => {
            delete store[key]
        },
    }
})()

/** 有等级上限的 MOD / 武器特效；未显式配置的全局模式应为关闭 */
function globalSettings() {
    return normalizeCharSettings({
        ...createDefaultCharSettings(),
        useGlobal: true,
        charMods: [[MOD_ID, 10], ...Array(7).fill(null)] as ([number, number] | null)[],
        meleeWeapon: WEAPON_ID,
    })
}

/** 读取当前库存状态下真实构筑装配出的特效等级 */
function buildEffectLevels(inv: ReturnType<typeof useInvStore>) {
    const build = createCharBuildFromSettings(1504, globalSettings(), {
        buffLv: inv.buffLv,
        wLv: inv.wLv,
    })
    return {
        mod: build.charMods.find(item => item?.id === MOD_ID)?.buffLv,
        weapon: build.meleeWeapon?.effectLv,
    }
}

describe("库存管理全局特效编辑", () => {
    beforeEach(() => {
        Object.defineProperty(globalThis, "localStorage", { configurable: true, value: localStorageMock })
        localStorage.clear()
        setActivePinia(createPinia())
    })

    it("未配置的全局特效默认关闭，与快照和构筑装配口径一致", () => {
        const inv = useInvStore()
        expect(inv.getBuffLv(MOD_ID)).toBe(0)
        expect(inv.getWBuffLv(WEAPON_ID)).toBe(0)
        expect(getBuffLvFromSnapshot(inv, MOD_ID)).toBe(0)
        expect(getWBuffLvFromSnapshot(inv, WEAPON_ID)).toBe(0)
        expect(buildEffectLevels(inv)).toEqual({ mod: 0, weapon: 0 })
    })

    it("全部最大写入上限，再全部关闭写回 0：库存、快照和全局构筑同步", () => {
        const inv = useInvStore()
        inv.setBuffLv(MOD_ID, MOD_MAX)
        inv.setWBuffLv(WEAPON_ID, WEAPON_MAX)
        expect(inv.getBuffLv(MOD_ID)).toBe(MOD_MAX)
        expect(inv.getWBuffLv(WEAPON_ID)).toBe(WEAPON_MAX)
        expect(getBuffLvFromSnapshot(inv, MOD_ID)).toBe(MOD_MAX)
        expect(getWBuffLvFromSnapshot(inv, WEAPON_ID)).toBe(WEAPON_MAX)
        expect(buildEffectLevels(inv)).toEqual({ mod: MOD_MAX, weapon: WEAPON_MAX })

        inv.setBuffLv(MOD_ID, 0)
        inv.setWBuffLv(WEAPON_ID, 0)
        expect(inv.getBuffLv(MOD_ID)).toBe(0)
        expect(inv.getWBuffLv(WEAPON_ID)).toBe(0)
        expect(getBuffLvFromSnapshot(inv, MOD_ID)).toBe(0)
        expect(getWBuffLvFromSnapshot(inv, WEAPON_ID)).toBe(0)
        expect(buildEffectLevels(inv)).toEqual({ mod: 0, weapon: 0 })
    })
})
