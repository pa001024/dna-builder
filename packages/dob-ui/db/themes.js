/**
 * 内置主题的形状令牌剥离。
 *
 * db-style 的形状语义是全局统一的（纸面直角 + 无深度 + 无噪点，见 `db/tokens.js`），
 * 主题只决定色调，不允许内置主题自带 `--radius-*` / `--depth` / `--noise` 参与级联。
 *
 * 为什么不能靠「同层后写入」压住主题：
 * 主题块的选择器是 `:root:has(input.theme-controller[...]):checked, [data-theme=x]` 逗号对，
 * 生产构建经 lightningcss 压缩时会被合并成 `:is(逗号两侧)` —— `:is()` 的特异度取参数最大值，
 * 而 `:has()` 分支的特异度是 (0,4,1)，远高于 `[data-theme]` 匹配到的 (0,1,0)。
 * 合并后主题块对 body[data-theme] 的特异度被意外抬高，同层后写入的 db 令牌规则反被打败：
 * dev（不压缩、逗号原样保留）半径 / 深度正常，release 全部回退到主题自带值。
 * 只要主题块不再声明形状令牌，这条级联冲突就从结构上消失，与压缩器行为无关。
 *
 * 实现为模块加载期对共享 `theme/object.js` 的一次性剥离：
 * 主题块由 `functions/pluginOptionsHandler.js` / `theme/index.js` 在插件运行时从该对象生成，
 * 而本模块（经 `index.js` 的 db 注册）总是先于任何插件调用完成求值，时序安全。
 */

const SHAPE_TOKEN_KEYS = ["--radius-selector", "--radius-field", "--radius-box", "--depth", "--noise"]

/**
 * 从主题对象中剥离形状令牌（原地修改并返回同一对象）。
 * @param themesObject 内置主题表（`theme/object.js` 默认导出）
 * @returns 剥离后的同一对象
 */
export function stripShapeTokens(themesObject) {
    for (const theme of Object.values(themesObject)) {
        if (!theme || typeof theme !== "object") continue
        for (const key of SHAPE_TOKEN_KEYS) delete theme[key]
    }
    return themesObject
}

export { SHAPE_TOKEN_KEYS }
