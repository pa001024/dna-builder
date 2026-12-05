import { useLocalStorage } from "@vueuse/core"
import { defineStore } from "pinia"
import {
    LeveledModHelper,
    LeveledWeaponHelper,
    type ModTypeKey,
    ModTypeMap,
    modData,
    modMap,
    weaponData,
    weaponEffectMap,
    weaponMap,
} from "@/data"

export const useInvStore = defineStore("inv", {
    state: () => {
        return {
            meleeWeapons: useLocalStorage("inv.meleeWeapons", {} as Record<number, number>),
            rangedWeapons: useLocalStorage("inv.rangedWeapons", {} as Record<number, number>),
            enableWeapons: useLocalStorage("inv.enableWeapon", {
                近战: false,
                远程: false,
            }),
            mods: useLocalStorage("inv.mods", {} as Record<number, [number, number]>),
            enableMods: useLocalStorage("inv.enableMod", {
                金: false,
                紫: false,
                蓝: false,
                绿: false,
                白: false,
            }),
            buffLv: useLocalStorage("inv.buffLv", {} as Record<number, number>),
            wLv: useLocalStorage("inv.wLv", {} as Record<number, number>),
        }
    },
    getters: {
        weapons: state => ({
            ...state.meleeWeapons,
            ...state.rangedWeapons,
        }),
    },
    actions: {
        setWeaponRefineLv(weaponId: number, lv: number) {
            if (weaponId in this.meleeWeapons) this.meleeWeapons[weaponId] = lv
            else if (weaponId in this.rangedWeapons) this.rangedWeapons[weaponId] = lv
        },
        /** 全局特效等级：缺省为 0（关闭） */
        getBuffLv(modId: number) {
            return this.buffLv[modId] ?? 0
        },
        setBuffLv(modId: number, lv: number) {
            this.buffLv[modId] = lv
        },
        getWBuffLv(weaponId: number, elm: string = "any") {
            const weapon = weaponMap.get(weaponId)
            if (!weapon?.名称) {
                return 0
            }
            // 武器特效按 id 精确匹配
            const eff = weaponEffectMap.get(weaponId)
            const scope = eff?.条件?.属性
            if (scope !== undefined && scope !== "all" && scope !== elm && elm !== "any") {
                return 0
            }
            return this.wLv[weaponId] ?? 0
        },
        setWBuffLv(weaponId: number, lv: number) {
            this.wLv[weaponId] = lv
        },
        getModLv(modId: number, quality?: string) {
            if (!quality) quality = modMap.get(modId)?.品质 || "白"
            if (!this.enableMods[quality as keyof typeof this.enableMods]) return undefined
            return this.mods[modId]?.[0] || undefined
        },
        getModCount(modId: number, quality?: string) {
            if (!quality) quality = modMap.get(modId)?.品质 || "白"
            if (!this.enableMods[quality as keyof typeof this.enableMods]) return 8
            return this.mods[modId]?.[1] || 0
        },
        getModsWithCount(useInv: boolean, includeTypes: ModTypeKey[]) {
            const types = new Set(includeTypes.map(type => ModTypeMap[type] as string))
            const all = modData.filter(mod => types.has(mod.类型.substring(0, 2)))
            const noInv = useInv ? all.filter(mod => !this.enableMods[mod.品质 as keyof typeof this.enableMods]) : all

            const invMods = useInv
                ? (Object.entries(this.mods)
                      .map(([modId, [lv, count]]) => {
                          try {
                              const mc = LeveledModHelper.withCountFromId(Number(modId), lv, this.buffLv[Number(modId)], count)
                              return mc
                          } catch {
                              return undefined
                          }
                      })
                      .filter(mod => mod && this.enableMods[mod.品质 as keyof typeof this.enableMods]) as ReturnType<
                      typeof LeveledModHelper.withCountFromId
                  >[])
                : []

            // 特效等级只传用户显式配置值；未配置（undefined）由搜索按构筑 effectConfig / 满级默认口径回落——
            // 传 0 会把全部候选特效关掉，搜索永远追不上「手动装配默认满级」的起始构筑，触发无谓回退
            return [...noInv.map(mod => LeveledModHelper.withCount(mod, undefined, this.buffLv[mod.id], 8)), ...invMods]
        },
        getMeleeWeapons(useInv: boolean, elm: string) {
            return useInv && this.enableWeapons.近战
                ? Object.entries(this.meleeWeapons)
                      .filter(([id]) => !Number.isNaN(+id))
                      .map(([id, level]) => LeveledWeaponHelper.fromId(+id, level, undefined, this.getWBuffLv(+id, elm)))
                : weaponData
                      .filter(weapon => weapon.类型[0] === "近战")
                      .map(weapon => LeveledWeaponHelper.fromId(weapon.id, undefined, undefined, this.getWBuffLv(weapon.id, elm)))
        },
        getRangedWeapons(useInv: boolean, elm: string) {
            return useInv && this.enableWeapons.远程
                ? Object.entries(this.rangedWeapons)
                      .filter(([id]) => !Number.isNaN(+id))
                      .map(([id, level]) => LeveledWeaponHelper.fromId(+id, level, undefined, this.getWBuffLv(+id, elm)))
                : weaponData
                      .filter(weapon => weapon.类型[0] === "远程")
                      .map(weapon => LeveledWeaponHelper.fromId(weapon.id, undefined, undefined, this.getWBuffLv(weapon.id, elm)))
        },
    },
})
