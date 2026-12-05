import { describe, expect, it } from "vitest"
import { CharBuild, type LeveledBuff, LeveledChar, LeveledMod, LeveledModHelper, LeveledWeapon } from "@/data"
import { createCustomBuff } from "@/data/CharBuildHelper"
import { collectWeaponAttrSources, getWeaponAttrFieldCandidates } from "./weapon-attr-sources"

describe("武器属性来源", () => {
    /**
     * 创建测试用构筑：真实近战/远程武器，MOD 与 BUFF 按用例注入。
     */
    function createBuild(
        options: {
            buffs?: LeveledBuff[]
            charMods?: LeveledMod[]
            meleeMods?: LeveledMod[]
            rangedMods?: LeveledMod[]
            skillMods?: LeveledMod[]
        } = {}
    ) {
        return new CharBuild({
            char: new LeveledChar("黎瑟"),
            hpPercent: 0.5,
            resonanceGain: 2,
            buffs: options.buffs ?? [],
            charMods: options.charMods ?? [],
            meleeMods: options.meleeMods ?? [],
            rangedMods: options.rangedMods ?? [],
            skillMods: options.skillMods ?? [],
            melee: new LeveledWeapon(10302),
            ranged: new LeveledWeapon(20601),
            baseName: "快速出击",
            targetFunction: "伤害",
        })
    }

    it("字段候选包含作用域前缀字段、普通面板专属字段与同律降级字段", () => {
        expect(getWeaponAttrFieldCandidates("触发", "近战")).toEqual([
            { field: "近战触发", scope: "近战", includeMods: true },
            { field: "触发", scope: "近战", includeMods: true },
            // 普通近战面板额外读取「普通近战」专属字段
            { field: "普通近战触发", scope: "近战", includeMods: true },
        ])

        // 同律面板不读取普通近战/远程专属字段
        expect(getWeaponAttrFieldCandidates("触发", "同律近战")).toEqual([
            { field: "同律近战触发", scope: "同律近战", includeMods: true },
            { field: "触发", scope: "同律近战", includeMods: true },
            // 前缀降级：同律近战读取近战作用域字段，但不纳入 MOD
            { field: "近战触发", scope: "近战", includeMods: false },
        ])

        // 继承型同律面板的 scope 会落到近战/远程，但面板来源仍是同律：不追加普通近战字段
        expect(getWeaponAttrFieldCandidates("触发", "近战", { isSkillWeaponPanel: true })).toEqual([
            { field: "近战触发", scope: "近战", includeMods: true },
            { field: "触发", scope: "近战", includeMods: true },
        ])
    })

    it("BUFF 的带前缀字段按作用域生效，同律面板含降级来源", () => {
        const build = createBuild({
            buffs: [createCustomBuff([["近战触发", 0.2]]), createCustomBuff([["触发", 0.1]]), createCustomBuff([["远程触发", 0.3]])],
        })

        const meleeSources = collectWeaponAttrSources(build, "近战", "触发")
        expect(meleeSources).toContainEqual({ name: "自定义BUFF", value: 0.2 })
        expect(meleeSources).toContainEqual({ name: "自定义BUFF", value: 0.1 })
        expect(meleeSources.some(source => source.value === 0.3)).toBe(false)

        // 同律面板：同律近战字段直接命中，近战字段经前缀降级命中，远程字段不参与
        const skillSources = collectWeaponAttrSources(build, "同律近战", "触发")
        expect(skillSources).toContainEqual({ name: "自定义BUFF", value: 0.2 })
        expect(skillSources).toContainEqual({ name: "自定义BUFF", value: 0.1 })
        expect(skillSources.some(source => source.value === 0.3)).toBe(false)
    })

    it("普通近战/远程字段只进普通面板，同律与继承型同律面板都不读取", () => {
        const build = createBuild({
            buffs: [createCustomBuff([["普通近战触发", 0.4]]), createCustomBuff([["普通远程触发", 0.5]])],
        })

        expect(collectWeaponAttrSources(build, "近战", "触发")).toContainEqual({ name: "自定义BUFF", value: 0.4 })
        expect(collectWeaponAttrSources(build, "远程", "触发")).toContainEqual({ name: "自定义BUFF", value: 0.5 })
        expect(collectWeaponAttrSources(build, "同律近战", "触发").some(source => source.value === 0.4)).toBe(false)
        expect(collectWeaponAttrSources(build, "同律远程", "触发").some(source => source.value === 0.5)).toBe(false)
        // 继承型同律面板 scope 落到近战，但面板来源是同律
        expect(collectWeaponAttrSources(build, "近战", "触发", { isSkillWeaponPanel: true }).some(source => source.value === 0.4)).toBe(
            false
        )
        expect(collectWeaponAttrSources(build, "远程", "触发", { isSkillWeaponPanel: true }).some(source => source.value === 0.5)).toBe(
            false
        )
    })

    it("裸「攻击」字段不进武器面板，带前缀的攻击字段正常计入", () => {
        const build = createBuild({
            buffs: [
                createCustomBuff([
                    ["攻击", 0.4],
                    ["近战攻击", 0.05],
                ]),
            ],
        })

        expect(collectWeaponAttrSources(build, "近战", "攻击")).toEqual([{ name: "自定义BUFF", value: 0.05 }])
    })

    it("角色自带加成同时覆盖裸字段与带前缀字段", () => {
        const build = createBuild()
        build.char.加成 = { 暴击: 0.1, 近战暴击: 0.05 }

        expect(collectWeaponAttrSources(build, "近战", "暴击")).toContainEqual({ name: build.char.名称, value: 0.05 })
        expect(collectWeaponAttrSources(build, "远程", "暴击")).not.toContainEqual({ name: build.char.名称, value: 0.05 })
    })

    it("武器自身词条只读取同作用域槽位", () => {
        const build = createBuild()
        const weaponName = build.meleeWeapon.名称
        build.meleeWeapon.触发 = 0.03
        build.meleeWeapon.近战触发 = 0.07

        expect(collectWeaponAttrSources(build, "近战", "触发")).toEqual(
            expect.arrayContaining([
                { name: weaponName, value: 0.07 },
                { name: weaponName, value: 0.03 },
            ])
        )

        // 远程面板不读取近战武器；同律面板只经降级读到带前缀字段，裸字段不参与
        expect(collectWeaponAttrSources(build, "远程", "触发").some(source => source.name === weaponName)).toBe(false)
        const skillSources = collectWeaponAttrSources(build, "同律近战", "触发")
        expect(skillSources).toContainEqual({ name: weaponName, value: 0.07 })
        expect(skillSources).not.toContainEqual({ name: weaponName, value: 0.03 })
    })

    it("MOD 按槽位作用域统计，且不随前缀降级穿透", () => {
        const meleeMod = new LeveledMod(12006) // 近战 · 触发
        const skillMod = new LeveledMod(14001) // 同律近战 · 攻击
        const charMod = new LeveledMod(41001) // 角色 · 攻击
        const build = createBuild({ charMods: [charMod], meleeMods: [meleeMod], skillMods: [skillMod] })

        // 近战槽位 MOD 在近战面板生效，跨作用域与同律降级都不生效
        expect(collectWeaponAttrSources(build, "近战", "触发")).toContainEqual({ name: meleeMod.名称, value: meleeMod.触发 })
        expect(collectWeaponAttrSources(build, "远程", "触发").some(source => source.name === meleeMod.名称)).toBe(false)
        expect(collectWeaponAttrSources(build, "同律近战", "触发").some(source => source.name === meleeMod.名称)).toBe(false)

        // 同律槽位 MOD 作用于同律面板自身的裸属性
        expect(collectWeaponAttrSources(build, "同律近战", "攻击")).toContainEqual({ name: skillMod.名称, value: skillMod.攻击 })
        // MOD 不含跨作用域穿透的「攻击」，角色槽 MOD 的攻击不进入武器面板
        expect(collectWeaponAttrSources(build, "近战", "攻击").some(source => source.name === charMod.名称)).toBe(false)
    })

    it("MOD 效果层（@ 属性）按 BUFF 口径计入来源合计", () => {
        // 反转（43342，远程槽）：效果以 @近战增伤 声明，跨槽位作用于近战武器面板
        const 反转 = LeveledModHelper.fromId(43342, 5, 5)
        const build = createBuild({ rangedMods: [反转] })

        expect(collectWeaponAttrSources(build, "近战", "增伤")).toContainEqual({ name: 反转.名称, value: 0.6 })
        // 远程面板不读取近战作用域属性；同律面板经降级候选读到
        expect(collectWeaponAttrSources(build, "远程", "增伤").some(source => source.name === 反转.名称)).toBe(false)
        expect(collectWeaponAttrSources(build, "同律近战", "增伤")).toContainEqual({ name: 反转.名称, value: 0.6 })

        // 与 CharBuild 前缀查询口径一致
        for (const scope of ["近战", "远程", "同律近战", "同律远程"]) {
            const listed = collectWeaponAttrSources(build, scope, "增伤").reduce((sum, source) => sum + source.value, 0)
            const ordinaryTerm = scope === "近战" || scope === "远程" ? build.getTotalBonus(`普通${scope}增伤`, scope) : 0
            const downgradeTerm = scope.startsWith("同律")
                ? build.getTotalBonus(`${scope.slice("同律".length)}增伤`, scope.slice("同律".length), { includeMods: false })
                : 0
            const expected = build.getTotalBonus(`${scope}增伤`, scope) + build.getTotalBonus("增伤", scope) + ordinaryTerm + downgradeTerm

            expect(listed).toBeCloseTo(expected, 10)
        }
    })

    it("基础攻击词缀键：桶1 作用域链带 mul，普通前缀只进普通面板，裸「基础攻击」键不作加成来源", () => {
        const build = createBuild({
            buffs: [
                createCustomBuff([
                    ["近战基础攻击", 0.3],
                    ["普通近战基础攻击", 0.4],
                    // 裸「基础攻击」是武器平值词条的同名键，不参与加成结算：绝不能进任何面板
                    ["基础攻击", 1],
                ]),
            ],
        })

        const meleeSources = collectWeaponAttrSources(build, "近战", "攻击")
        expect(meleeSources).toContainEqual({ name: "自定义BUFF", value: 0.3, mul: true })
        expect(meleeSources).toContainEqual({ name: "自定义BUFF", value: 0.4, mul: true })
        expect(meleeSources.some(source => source.value === 1)).toBe(false)

        // 同律面板：普通前缀不读取，裸近战前缀经降级命中
        const skillSources = collectWeaponAttrSources(build, "同律近战", "攻击")
        expect(skillSources).toContainEqual({ name: "自定义BUFF", value: 0.3, mul: true })
        expect(skillSources.some(source => source.value === 0.4)).toBe(false)
        expect(skillSources.some(source => source.value === 1)).toBe(false)

        // 继承型同律面板不读普通前缀
        const inheritSources = collectWeaponAttrSources(build, "近战", "攻击", { isSkillWeaponPanel: true })
        expect(inheritSources).toContainEqual({ name: "自定义BUFF", value: 0.3, mul: true })
        expect(inheritSources.some(source => source.value === 0.4)).toBe(false)
    })

    it("攻击行 mul 来源合计与 CharBuild 求值的完整桶1 一致（词缀键 + 物理/分型）", () => {
        const build = createBuild({
            buffs: [
                createCustomBuff([
                    ["近战基础攻击", 0.3],
                    ["远程基础攻击", 0.5],
                    ["物理", 0.1],
                ]),
            ],
        })

        for (const scope of ["近战", "远程"]) {
            const weapon = scope === "近战" ? build.meleeWeapon : build.rangedWeapon
            const listed = collectWeaponAttrSources(build, scope, "攻击")
                .filter(source => source.mul)
                .reduce((sum, source) => sum + source.value, 0)
            const expected =
                build.getTotalBonus(`${scope}基础攻击`, scope) +
                build.getTotalBonus(`普通${scope}基础攻击`, scope) +
                build.getTotalBonus("物理", scope) +
                build.getTotalBonus(`${weapon.伤害类型}攻击`, scope)
            expect(listed).toBeCloseTo(expected, 10)
        }
    })

    it("物理攻击乘区：伤害类型攻击 MOD 标记 mul 并按伤害类型匹配，只认自身槽位", () => {
        // 锋锐（52101，近战槽）：切割攻击 +99%；铸铁者（10302）伤害类型为切割
        const slashMod = new LeveledMod(52101)
        const build = createBuild({ meleeMods: [slashMod] })

        // 近战面板命中（武器伤害类型为切割），带 mul 标记
        const meleeSources = collectWeaponAttrSources(build, "近战", "攻击")
        expect(meleeSources).toContainEqual({ name: slashMod.名称, value: slashMod.切割攻击, mul: true })
        // 远程面板与降级路径都不收集近战槽 MOD 的乘区词条
        expect(collectWeaponAttrSources(build, "远程", "攻击").some(source => source.name === slashMod.名称)).toBe(false)
        expect(collectWeaponAttrSources(build, "同律近战", "攻击").some(source => source.name === slashMod.名称)).toBe(false)
        // 非「攻击」行不收集乘区来源
        expect(collectWeaponAttrSources(build, "近战", "触发").some(source => source.mul)).toBe(false)
    })

    it("物理攻击乘区：贯穿武器命中贯穿攻击词条，切割武器不命中", () => {
        // 透析（52102，近战槽）：贯穿攻击 +99%；孤子的缚锁（10102）伤害类型为贯穿
        const pierceMod = new LeveledMod(52102)
        const pierceBuild = createBuild({ meleeMods: [pierceMod] })
        pierceBuild.meleeWeapon = new LeveledWeapon(10102)
        expect(collectWeaponAttrSources(pierceBuild, "近战", "攻击")).toContainEqual({
            name: pierceMod.名称,
            value: pierceMod.贯穿攻击,
            mul: true,
        })

        // 铸铁者（10302）伤害类型为切割：求值不命中贯穿口径，来源同样不收集
        const slashBuild = createBuild({ meleeMods: [pierceMod] })
        expect(collectWeaponAttrSources(slashBuild, "近战", "攻击").some(source => source.name === pierceMod.名称)).toBe(false)
    })

    it("物理攻击乘区：同律面板认同律槽 MOD，且全作用域共享池生效", () => {
        // 贝蕾妮卡的同律武器伊弥尔为同律近战 · 切割；同律槽锋锐（24101）带切割攻击词条
        const skillSlashMod = new LeveledMod(24101)
        const meleeSlashMod = new LeveledMod(52101)
        const build = new CharBuild({
            char: new LeveledChar("贝蕾妮卡"),
            hpPercent: 0.5,
            resonanceGain: 2,
            buffs: [createCustomBuff([["切割攻击", 0.2]])],
            meleeMods: [meleeSlashMod],
            skillMods: [skillSlashMod],
            melee: new LeveledWeapon(10302),
            ranged: new LeveledWeapon(20601),
            baseName: "伊弥尔",
            targetFunction: "伤害",
        })

        const skillSources = collectWeaponAttrSources(build, "同律近战", "攻击")
        // 同律槽 MOD 命中同律面板自身槽位（两个槽位的锋锐同名，以词条值区分来源）
        expect(skillSources).toContainEqual({ name: skillSlashMod.名称, value: skillSlashMod.切割攻击, mul: true })
        // 近战槽 MOD 不穿透到同律面板（求值同口径）：不存在近战槽锋锐的 0.99 词条来源
        expect(skillSources.some(source => source.value === meleeSlashMod.切割攻击)).toBe(false)
        // BUFF 共享池全作用域生效
        expect(skillSources).toContainEqual({ name: "自定义BUFF", value: 0.2, mul: true })
    })

    it("物理攻击乘区：BUFF / 角色加成 / 效果层全作用域生效，泛化物理键与具体口径合并", () => {
        const slashMod = new LeveledMod(52101)
        const build = createBuild({
            meleeMods: [slashMod],
            buffs: [
                createCustomBuff([
                    ["切割攻击", 0.2],
                    ["物理", 0.1],
                ]),
            ],
        })
        build.char.加成 = { 切割攻击: 0.05 }

        const meleeSources = collectWeaponAttrSources(build, "近战", "攻击")
        // BUFF 的泛化物理键与具体口径按同一乘法池合并为一行
        const buffEntry = meleeSources.find(source => source.name === "自定义BUFF")
        expect(buffEntry?.mul).toBe(true)
        expect(buffEntry?.value).toBeCloseTo(0.3, 10)
        expect(meleeSources).toContainEqual({ name: build.char.名称, value: 0.05, mul: true })
    })

    it("物理攻击乘区来源合计与 CharBuild 的求值口径一致", () => {
        const slashMod = new LeveledMod(52101)
        const pierceMod = new LeveledMod(52102)
        const build = createBuild({
            meleeMods: [slashMod, pierceMod],
            buffs: [createCustomBuff([["切割攻击", 0.2]])],
        })
        // 双武器面板各自的伤害类型：近战铸铁者为切割（透析不命中）、远程烈焰孤沙为贯穿；
        // 近战槽 MOD 的乘区词条在远程面板两侧都不计入（MOD 只认自身槽位），仅共享池（BUFF）命中

        for (const scope of ["近战", "远程"]) {
            const weapon = scope === "近战" ? build.meleeWeapon : build.rangedWeapon
            const listed = collectWeaponAttrSources(build, scope, "攻击")
                .filter(source => source.mul)
                .reduce((sum, source) => sum + source.value, 0)
            // 求值口径：泛化物理 + 该武器伤害类型的具体口径
            const expected = build.getTotalBonus("物理", scope) + build.getTotalBonus(`${weapon.伤害类型}攻击`, scope)
            expect(listed).toBeCloseTo(expected, 10)
        }
    })

    it("来源合计与 CharBuild 的前缀查询口径一致", () => {
        const build = createBuild({
            buffs: [
                createCustomBuff([
                    ["触发", 0.1],
                    ["近战触发", 0.2],
                    ["普通近战触发", 0.15],
                ]),
                createCustomBuff([["同律近战触发", 0.05]]),
            ],
            meleeMods: [new LeveledMod(12006)],
        })

        for (const scope of ["近战", "远程", "同律近战", "同律远程"]) {
            const listed = collectWeaponAttrSources(build, scope, "触发").reduce((sum, source) => sum + source.value, 0)
            const ordinaryTerm = scope === "近战" || scope === "远程" ? build.getTotalBonus(`普通${scope}触发`, scope) : 0
            const downgradeTerm = scope.startsWith("同律")
                ? build.getTotalBonus(`${scope.slice("同律".length)}触发`, scope.slice("同律".length), { includeMods: false })
                : 0
            const expected = build.getTotalBonus(`${scope}触发`, scope) + build.getTotalBonus("触发", scope) + ordinaryTerm + downgradeTerm

            expect(listed).toBeCloseTo(expected, 10)
        }
    })
})
