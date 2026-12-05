import { srgbChannelToLinear } from "./color"

export type LinearRgb = [number, number, number]

export interface SkinModelMetadata {
    version: 1
    skinId: number
    charId: number
    hairId: number
    /**
     * 色板表。发布包与导出 GLB 都不再内嵌（各皮肤完全一致），渲染器加载时从数据包
     * （`skin-colorize.data.ts`）补齐；校验要求它存在，缺表由渲染器负责先补。
     */
    swatches: Record<string, { linear: LinearRgb; fresnel?: number }>
    allowedStockingIds: number[]
    parts: string[]
    captureVerified: boolean
}

/**
 * 虹膜在图集每格内的位置：圆心与角膜缘外缘半径，都是 0~1 的 UV。导出时从贴图量得。
 * 量不出（左右眼合图、虹膜不居中）时导出器只写 `channel`，圆心/半径缺失，渲染器用内置默认值。
 */
export interface EyeAtlas {
    center?: [number, number]
    radius?: number
    /** 虹膜图集画在哪套 UV 上：V10/V11 材质在 UV0，V14 在 UV1。导出时按网格实测。 */
    channel: 0 | 1
    /** 瞳孔中心与等效半径。着色器不读：瞳孔形态按「相对暗度 × 半径」从贴图直接取。 */
    pupil?: { center: [number, number]; radius: number }
}

/**
 * 虹膜图集画在哪套 UV 上的兜底规则：实测 202 个皮肤，`M_Player_Eye_V10`/`V11` 全部画在
 * UV0（187 个），`V14` 分画在 UV1 的 0~1 / 1~2 两格（15 个）。旧导出包既没有 `eyeAtlas`
 * 又丢了 UV1 时只能按这个判。
 */
export function eyeUvChannelFromParent(parent: string | undefined): 0 | 1 {
    return /M_Player_Eye_V14/.test(parent ?? "") ? 1 : 0
}

/** 上游主材质决定表面族；渲染分支只认这个，不再从名字/kind 猜测。 */
export type SkinSurface =
    | "body"
    | "skin"
    | "cloth"
    | "wing"
    | "billboard"
    | "energy"
    | "sheen"
    | "part"
    | "hair"
    | "hairPart"
    | "face"
    | "faceExpression"
    | "eye"
    | "eyeShadow"
    | "effectTrail"
    | "waterTail"
    | "waterWave"
    | "translucent"
    | "monster"
    | "weapon"
    | "empty"
    | "dof"

export type SkinShadingModel = "MSM_FaceToon" | "MSM_HairToon" | "MSM_SkinToon" | "MSM_Unlit"

/** 上游 `CharPartModel.lua` 的 PartType；帽子/背饰等由它决定，不按网格名匹配。 */
export type SkinPartType = "Body" | "Hair" | "Hat" | "Back" | "Tail" | "Face" | "Effect"

export interface SkinMaterialMetadata {
    version: 1
    kind: "packed" | "stocking" | "hair" | "hairPart" | "weapon" | "base" | "shadow" | "eye" | "waterTail" | "waterWave"
    role: "character" | "weapon"
    parent: string
    vectors: Record<string, LinearRgb>
    scalars: Record<string, number>
    textures: Record<string, number>
    /** 仅 kind === "eye"：虹膜图集参数，缺失时渲染器退回内置默认值。 */
    eyeAtlas?: EyeAtlas
    /** 上游主材质解析出的表面族（新导出包写入；旧包由 `resolveSkinSurface(parent)` 兜底）。 */
    surface?: SkinSurface
    /** 主材质的 UE shading model；`null` 表示前向半透明材质（无 GBuffer 延迟分支）。 */
    shadingModel?: SkinShadingModel | null
    /** 主材质 BlendMode（实例覆盖后的值）。 */
    blendMode?: string
    /** 解析后的 UMaterial 主材质包路径；用于排查与旧包兜底。 */
    masterMaterial?: string
    /** 主材质 TwoSided（实例覆盖后的值）。 */
    twoSided?: boolean
}

/** 上游主材质资产名 → 表面族。精确匹配，不做子串/正则猜测。 */
const SURFACE_BY_MATERIAL: Record<string, SkinSurface> = {
    M_Player_Body: "body",
    M_Player_Skin: "skin",
    M_Player_ShopSkin: "cloth",
    M_Player_Silk_ShopSkin: "cloth",
    M_Player_Silk_ShopSkin_LiquidGlow: "cloth",
    M_Player_ShopSkin_Crystal: "cloth",
    M_Char_Tint0: "cloth",
    M_Char_Tint6: "cloth",
    M_Char_Tint0_E1: "cloth",
    M_Char_Tint6_E1: "cloth",
    M_Char_Tint6_E1_2Sid_Silk: "cloth",
    M_Player_Wing_ShopSkin: "wing",
    M_Player_Billboard: "billboard",
    M_Player_Billboard_ShopSkin: "billboard",
    M_Player_Energy_ShopSkin: "energy",
    M_Player_Sheen_ShopSkin: "sheen",
    M_Player_Part_Turb: "part",
    M_Player_Hair_V10: "hair",
    M_Player_Hair_Tint: "hair",
    M_Player_HairPart_Tint: "hairPart",
    M_Player_HairPart_Crystal_Tran: "hairPart",
    M_Player_Face_V10: "face",
    M_Player_Face_V11: "face",
    M_Player_Face_V14: "face",
    M_Player_FaceExpres_V11: "faceExpression",
    M_Player_Eye_V10: "eye",
    M_Player_Eye_V11: "eye",
    M_Player_Eye_V14: "eye",
    M_EyeShadow_V10: "eyeShadow",
    M_EyeShadow_V14: "eyeShadow",
    MI_EyeShadow_V10: "eyeShadow",
    M_SimpleEffectTrail_SK: "effectTrail",
    M_Player_Part_WaterTail: "waterTail",
    M_Baiheng_WaterWave: "waterWave",
    M_Player_SilkTran: "translucent",
    M_Player_SilkTran_ShopSkin: "translucent",
    M_Player_SilkTran_ShopSkin_AfterDof: "translucent",
    M_Player_SilkTran_ShopSkin_LiquidGlow: "translucent",
    M_Player_SilkLaser_ShopSkin_Tran: "translucent",
    M_Player_ShopSkinTran_HasDepth: "translucent",
    M_Player_ShopSkinTran_LiquidGlow: "translucent",
    M_Player_ShopSkinTran_LiquidGlow_HasDepth: "translucent",
    M_Player_ShopSkin_Tran_V10: "translucent",
    M_Player_ShopSkin_Tran_V11: "translucent",
    M_Player_ShopSkin_Crystal_Tran: "translucent",
    M_Player_Tran_ShopSkin: "translucent",
    M_Translucent: "translucent",
    M_MonsterBase: "monster",
    M_Empty: "empty",
    M_SkeleBase_Dof: "dof",
}

/** 取资产路径最后一段（去 `.ObjectName` / `.N` 后缀），用于精确查表。 */
export function skinMaterialBasename(path: string | undefined): string {
    return (
        (path ?? "")
            .replace(/\\/g, "/")
            .split("/")
            .pop()
            ?.replace(/\.\d+$/, "") ?? ""
    )
}

/** 上游主材质/父材质路径 → 表面族；未知返回 undefined，由调用方决定旧包兜底。 */
export function resolveSkinSurface(path: string | undefined): SkinSurface | undefined {
    return SURFACE_BY_MATERIAL[skinMaterialBasename(path)]
}

export interface SkinHairDye {
    hair: [LinearRgb, LinearRgb, LinearRgb]
    hairPart: [LinearRgb, LinearRgb, LinearRgb]
    hairPartEmission: LinearRgb
}

/** 兼容已发布模型的材质分类与缺省参数：WaterTail 使用原着色器的固定色带，Tint6 补齐新版发光色。 */
export function normalizeSkinMaterial(data: SkinMaterialMetadata): SkinMaterialMetadata {
    if (/\/M_Baiheng_WaterWave(?:\.\d+)?$/.test(data.parent)) return { ...data, kind: "waterWave" }
    if (/\/M_Player_Part_WaterTail(?:\.\d+)?$/.test(data.parent)) {
        return {
            ...data,
            kind: "waterTail",
            vectors: {
                染色1: [0, 0, 0],
                染色2: [0.19798213, 0.23551302, 0.38020834],
                染色3: [0.17029703, 0.165625, 0.2],
                染色4: [0.06911901, 0.12149695, 0.25520799],
                染色5: [0, 0, 0],
                染色6: [0, 0, 0],
                ...data.vectors,
            },
        }
    }
    if (!/\/M_Char_Tint6(?:_[^/.]+)?(?:\.\d+)?$/.test(data.parent)) return data
    return {
        ...data,
        kind: "packed",
        vectors: {
            ...data.vectors,
            自发光颜色02: data.vectors.自发光颜色2 ?? [0, 0, 0],
            突破自发光: data.vectors.自发光颜色3 ?? [0, 0, 0],
        },
    }
}

export function validateSkinModelMetadata(value: unknown): SkinModelMetadata {
    const data = value as SkinModelMetadata | undefined
    if (
        data?.version !== 1 ||
        !Number.isInteger(data.skinId) ||
        !Number.isInteger(data.charId) ||
        !Array.isArray(data.parts) ||
        data.parts.length !== 9 ||
        !Array.isArray(data.allowedStockingIds) ||
        !data.swatches ||
        typeof data.swatches !== "object"
    )
        throw new Error("This GLB does not contain the skin dye metadata. Use tools/skin-model/export-skin.ts.")
    for (const swatch of Object.values(data.swatches)) {
        if (!Array.isArray(swatch.linear) || swatch.linear.length !== 3 || swatch.linear.some(v => !Number.isFinite(v) || v < 0)) {
            throw new Error("Invalid linear dye color in GLB")
        }
        if (swatch.fresnel !== undefined && !Number.isFinite(swatch.fresnel)) throw new Error("Invalid dye Fresnel")
    }
    return data
}

export function resolveSkinModelColor(metadata: SkinModelMetadata, ids: number[], part: number, fallback: LinearRgb): LinearRgb {
    const id = ids[part - 1]
    if (!id || id === -1 || (part === 8 && !metadata.allowedStockingIds.includes(id))) return [...fallback]
    return [...(metadata.swatches[id]?.linear ?? fallback)]
}

export function resolveSkinModelFresnel(metadata: SkinModelMetadata, ids: number[], fallback: number): number {
    const id = ids[7]
    if (!metadata.allowedStockingIds.includes(id)) return fallback
    return metadata.swatches[id]?.fresnel ?? fallback
}

/**
 * 渲染器的模型输入：下载层按清单拆好的部件字节 + 皮肤级染色元数据 + 展示动画。
 * 合并（`mergeGlbs`）与解析都在渲染侧完成，下载层只负责取字节——
 * 这样合并/解析可以整个放进 worker，不落主线程。
 */
export interface SkinModelPayload {
    parts: Uint8Array[]
    animation?: Uint8Array
    meta?: Record<string, unknown>
}

/** 数据包色板行：`rgb` 是 sRGB 0–255，`linear` 是着色器用的线性值。 */
export interface SwatchSource {
    id: number
    rgb: [number, number, number]
    linear?: [number, number, number]
    fresnel?: number
}

/** 数据包色板表转渲染器索引表：旧版数据包没有 `linear`，直接把 0–255 当线性值会整片发白。 */
export function swatchTable(swatches: SwatchSource[]): Record<string, { linear: LinearRgb; fresnel?: number }> {
    const result: Record<string, { linear: LinearRgb; fresnel?: number }> = {}
    for (const swatch of swatches) {
        const linear: LinearRgb = swatch.linear ?? ([...swatch.rgb.map(srgbChannelToLinear)] as LinearRgb)
        result[String(swatch.id)] = swatch.fresnel === undefined ? { linear } : { linear, fresnel: swatch.fresnel }
    }
    return result
}

/** 发型码 1–6 依次映射到头发 1–2、头饰 3–5 与头饰自发光 6。 */
export function resolveHairModelDye(metadata: SkinModelMetadata, ids: number[], fallbacks: SkinHairDye): SkinHairDye {
    return {
        hair: [
            resolveSkinModelColor(metadata, ids, 1, fallbacks.hair[0]),
            resolveSkinModelColor(metadata, ids, 2, fallbacks.hair[1]),
            [...fallbacks.hair[2]],
        ],
        hairPart: fallbacks.hairPart.map((fallback, index) => resolveSkinModelColor(metadata, ids, index + 3, fallback)) as [
            LinearRgb,
            LinearRgb,
            LinearRgb,
        ],
        hairPartEmission: resolveSkinModelColor(metadata, ids, 6, fallbacks.hairPartEmission),
    }
}
