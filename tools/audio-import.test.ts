import { describe, expect, it } from "vitest"
import { parseVoiceBankPath, wavBaseName } from "./audio-import"

describe("parseVoiceBankPath", () => {
    it("解析语言/分类/基名", () => {
        expect(parseVoiceBankPath("EM/Content/Asset/Audio/FMOD/Desktop/voice/ch/char/voice_ch_char_Kajia.assets.bank")).toEqual({
            gamePath: "EM/Content/Asset/Audio/FMOD/Desktop/voice/ch/char/voice_ch_char_Kajia",
            lang: "ch",
            cat: "char",
            base: "voice_ch_char_Kajia",
        })
        expect(parseVoiceBankPath("EM/Content/Asset/Audio/FMOD/Desktop/voice/jp/story/voice_jp_story_1001.assets.bank")?.cat).toBe("story")
    })

    it("非语音 bank 返回 null", () => {
        expect(parseVoiceBankPath("EM/Content/Asset/Audio/FMOD/Desktop/bgm/bgm_1_8.assets.bank")).toBeNull()
        expect(parseVoiceBankPath("EM/Content/UI/Texture/T_Head_Kajia.uasset")).toBeNull()
    })
})

describe("wavBaseName", () => {
    it("Windows 反斜杠与 posix 路径都能取基名", () => {
        expect(wavBaseName("E:\\tmp\\x\\kajiabgm做旧.wav")).toBe("kajiabgm做旧")
        expect(wavBaseName("/tmp/x/kajiabgm做旧.wav")).toBe("kajiabgm做旧")
    })
})
