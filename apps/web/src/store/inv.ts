import { useLocalStorage } from "@vueuse/core"
import { defineStore } from "pinia"
import {
    LeveledModHelper,
    LeveledWeaponHelper,
    type ModTypeKey,
    ModTypeMap,
    modData,
    modEffectMap,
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
        getBuffLv(modId: number) {
            if (modId in this.buffLv) return this.buffLv[modId] || 0
            return modEffectMap.get(modId)?.mx || 1
        },
        setBuffLv(modId: number, lv: number) {
            if (lv <= 0) delete this.buffLv[modId]
            else this.buffLv[modId] = lv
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
            if (weaponId in this.wLv) return this.wLv[weaponId] || 0
            return eff?.mx || 1
        },
        setWBuffLv(weaponId: number, lv: number) {
            if (lv <= 0) delete this.wLv[weaponId]
            else this.wLv[weaponId] = lv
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
                              const mc = LeveledModHelper.withCountFromId(Number(modId), lv, this.getBuffLv(Number(modId)), count)
                              return mc
                          } catch {
                              return undefined
                          }
                      })
                      .filter(mod => mod && this.enableMods[mod.品质 as keyof typeof this.enableMods]) as ReturnType<
                      typeof LeveledModHelper.withCountFromId
                  >[])
                : []

            return [...noInv.map(mod => LeveledModHelper.withCount(mod, undefined, this.getBuffLv(mod.id), 8)), ...invMods]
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
