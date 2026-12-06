import { writeFileSync } from "node:fs"
import { createCharBuildFromSettings } from "../packages/data/CharBuildHelper"
import { createDefaultCharSettings, normalizeCharSettings, serializeCharSettingsForShare } from "../packages/data/charSettings"
import * as equip from "../packages/data/d/dnaseasonequip.data"
import { uniqueEquips } from "../packages/data/d/dnaseasonequip.data"
import * as progress from "../packages/data/d/dnaseasonprogress.data"
import { talents } from "../packages/data/d/dnaseasonprogress.data"
import * as tb from "../packages/data/d/transcendbuff.data"
import { withWasmTranscendPayload } from "../packages/data/transcend-wasm"
import { getTranscendSlotType } from "../packages/data/transcendGear"
import { createMaxedReachableTalentLevels, encodeTranscendSettings } from "../packages/data/transcendSettings"
import { dedupeFixtures } from "./lib/fixture-dedupe"

const modules = {
    "dnaseasonequip.data": equip,
    "dnaseasonprogress.data": progress,
    "transcendbuff.data": tb,
}
writeFileSync("crates/dob-calc-core/tests/fixtures/transcend_raw_data.json", JSON.stringify(modules))

const roll = (affixId: number, patch: Record<string, unknown> = {}) => ({
    affixId,
    rollLevel: 5,
    masterworkLevel: 0,
    ancient: false,
    finalMasterwork: false,
    ...patch,
})
const uniqueItem = (slotId: number, affixId: number) => {
    const equipInfo = uniqueEquips.find(item => item.affixId === affixId)!
    return {
        slotId,
        item: {
            kind: "unique",
            slotType: getTranscendSlotType(slotId),
            uniqueId: equipInfo.id,
            affixes: [],
            uniqueAffix: roll(affixId, { rollLevel: 1, source: "unique" }),
        },
    }
}
const chest1017 = {
    slotId: 2,
    item: {
        kind: "normal",
        slotType: 2,
        affixes: [roll(1017, { rollLevel: 300, masterworkLevel: 10, finalMasterwork: true })],
        craft: { masterworkLevel: 10, finalMasterworkAffixIndex: 0 },
    },
}

interface CaseInput {
    name: string
    charId: number
    overrides: Record<string, unknown>
    /** 为 false 时直接落归一化对象（v1 / 手写变体），不走分享序列化 */
    share?: boolean
    /** 覆盖最终存入 settings 的 transcend（已编码 / 原始形态） */
    transcend?: unknown
}

function buildCase(input: CaseInput) {
    const base = createDefaultCharSettings() as Record<string, unknown>
    const normalized = normalizeCharSettings({ ...base, ...input.overrides } as never)
    let stored: Record<string, unknown>
    if (input.share === false) {
        stored = JSON.parse(JSON.stringify(normalized)) as Record<string, unknown>
        if (input.transcend !== undefined) stored.transcend = input.transcend
    } else {
        stored = JSON.parse(serializeCharSettingsForShare(normalized)) as Record<string, unknown>
    }
    const settings = normalizeCharSettings(stored as never)
    const build = createCharBuildFromSettings(input.charId, settings)
    const target = build.calculate()
    const { weapon: _weapon, ...attributes } = JSON.parse(JSON.stringify(build.calculateWeaponAttributes())) as Record<string, unknown>
    const payload = (withWasmTranscendPayload(input.charId, settings) as { transcendEffects?: unknown }).transcendEffects
    if (payload === undefined) throw new Error(`${input.name}: 缺少载荷`)
    return {
        name: input.name,
        charId: input.charId,
        settings: stored,
        expected: { target, attributes, payload },
    }
}

const team2401 = {
    charLevel: 80,
    charSkillLevel: [10, 10, 10],
    team1: 2401,
    team1Weapon: 0,
    assist1: { enabled: true, charLevel: 80, charSkillLevel: [10, 10, 10], baseName: "扶疏", targetFunction: "伤害" },
}

const talentSubset = Object.values(talents)
    .filter(talent => typeof talent.stageId === "number")
    .slice(0, 12)
    .map(talent => [talent.id, talent.maxLevel || 1])

const variantsTranscend = encodeTranscendSettings({
    enabled: true,
    talentLevels: createMaxedReachableTalentLevels(),
    gearVariants: [
        { id: "A", mainGear: [chest1017] },
        { id: "B", mainGear: [{ slotId: 1, item: { kind: "normal", slotType: 1, affixes: [roll(1017, { rollLevel: 200 })] } }] },
    ],
    activeGearVariant: "B",
} as never)

const cases = [
    buildCase({
        name: "chest-1017-昂扬",
        charId: 1101,
        overrides: {
            charLevel: 80,
            charSkillLevel: [10, 10, 10],
            targetFunction: "角色::攻击",
            transcend: { enabled: true, mainGear: [chest1017] },
        },
    }),
    buildCase({
        name: "unique-310201-技能替换",
        charId: 3102,
        overrides: {
            charLevel: 80,
            charSkillLevel: [10, 10, 10],
            targetFunction: "E::伤害",
            transcend: { enabled: true, mainGear: [uniqueItem(1, 310201)] },
        },
    }),
    buildCase({
        name: "gem-7001101-孔位词条",
        charId: 1101,
        overrides: {
            charLevel: 80,
            charSkillLevel: [10, 10, 10],
            targetFunction: "角色::攻击",
            transcend: {
                enabled: true,
                mainGear: [
                    {
                        slotId: 2,
                        item: {
                            ...chest1017.item,
                            sockets: [{ socketIndex: 0, gemId: 7001101 }],
                            socketCount: 2,
                        },
                    },
                ],
            },
        },
    }),
    buildCase({
        name: "assist1-1512-被动等级",
        charId: 1101,
        overrides: {
            ...team2401,
            targetFunction: "角色::攻击",
            transcend: {
                enabled: true,
                assist1Gear: [
                    {
                        slotId: 11,
                        item: {
                            kind: "normal",
                            slotType: 10,
                            affixes: [roll(1512), roll(1512), roll(1512), roll(1512)],
                            craft: { masterworkLevel: 10 },
                        },
                    },
                ],
            },
        },
    }),
    buildCase({
        name: "assist1-1512-四槽位-太古终锻",
        charId: 1101,
        overrides: {
            ...team2401,
            targetFunction: "角色::攻击",
            transcend: {
                enabled: true,
                assist1Gear: [9, 10, 11, 12].map(slotId => ({
                    slotId,
                    item: {
                        kind: "normal",
                        slotType: getTranscendSlotType(slotId),
                        affixes: [roll(1512, { rollLevel: 5, ancient: true, masterworkLevel: 10, finalMasterwork: true })],
                        craft: { masterworkLevel: 10, finalMasterworkAffixIndex: 0 },
                    },
                })),
            },
        },
    }),
    buildCase({
        name: "talentLevels-显式",
        charId: 1101,
        overrides: {
            charLevel: 80,
            charSkillLevel: [10, 10, 10],
            targetFunction: "角色::攻击",
            transcend: { enabled: true, talentLevels: talentSubset },
        },
    }),
    buildCase({
        name: "gearVariants-B-激活",
        charId: 1101,
        share: false,
        overrides: { charLevel: 80, charSkillLevel: [10, 10, 10], targetFunction: "角色::攻击" },
        transcend: variantsTranscend,
    }),
    buildCase({
        name: "unique-2015-队友昂扬",
        charId: 1101,
        overrides: {
            ...team2401,
            targetFunction: "角色::攻击",
            transcend: { enabled: true, assist1Gear: [uniqueItem(9, 2015)] },
        },
    }),
    buildCase({
        name: "effect-toggle-off-2015",
        charId: 1101,
        overrides: {
            ...team2401,
            targetFunction: "角色::攻击",
            assist1: { ...team2401.assist1, effectConfig: { "t:g:2015:0": 0 } },
            transcend: { enabled: true, assist1Gear: [uniqueItem(9, 2015)] },
        },
    }),
]

writeFileSync(
    "crates/dob-calc-core/tests/fixtures/transcend_raw_case.json",
    `${JSON.stringify(dedupeFixtures(cases))}
`
)
for (const item of cases) {
    console.log(
        item.name,
        "target",
        item.expected.target,
        "attrs",
        Object.keys(item.expected.attributes).length,
        "sides",
        Object.keys(item.expected.payload as object).filter(key => !key.startsWith("excludes")),
        "main buffs",
        (item.expected.payload as { main: { buffs: unknown[] } }).main.buffs.length
    )
}
