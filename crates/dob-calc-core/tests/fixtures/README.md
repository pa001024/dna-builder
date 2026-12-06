# dob-calc-core parity 夹具说明

`dob-app/_check/fixtures/*.json` 作为第二语料直接导入；与当前 TS 冲突时
**当前 TS 赢**（dob-app 夹具可能过期），冲突逐条记录。

## 目录结构

- `cases.json`：全量用例合并袋（`{"shared": {...}, "cases": {<名字>: 夹具}}`，紧凑单行）；
  `load_fixture(<名字>)` 优先读独立文件、缺省回退本袋。`shared` 是结构级去重袋：
  ≥512B 且重复 ≥2 次的子树只存一份，原位以 `{"$ref": <hash>}` 指代，加载时递归展开。
- `modules.json`：建表数据包（多测试共享，单独成文件）。
- `transcend_raw_data.json`：升华增量数据模块（只有 `dnaseasonequip/dnaseasonprogress/transcendbuff` 三个；
  建表用 `transcend_tables()` 与 `modules.json` 合并）。
- `transcend_raw_case.json`：升华 parity 用例（自带 shared 袋；重采管线见 `.tmp/gen-transcend-raw.ts`）。

## 导入清单（`tools/extract-calc-fixtures.ts#extractDobApp` 产出）

| 用例名 | dob-app 来源 | charId | target | 口径结论 |
|---|---|---|---|---|
| `dobapp_shardBuild1` | `fixture_shardBuild1.json` | 1501 莉兹贝尔 | `[若华纯蓄]DPS` | 一致：`dobTotal=5823675267.58358`，当前 TS 重算相对差 0 |
| `dobapp_vy` | `fixture_vy.json` | 2102 薇 | `总和DPS` | 一致：`dobTotal=1767082952.0447142`，相对差 0（含 26 probes，settings 46 键全解析） |
| `dobapp_lieseBathfire1` | `fixture_lieseBathfire1.json` | 4103 黎瑟 | `综合DPS` | **冲突**：`dobTotal=27281810428.826473`（未做技速上限），当前 TS 重算 `21978258684.30798`（技速 280% 上限后，以 TS 为准） |
| `dobapp_OkdnBN3OlC` | `fixture_OkdnBN3OlC.json` | 1504 | `[取消剑]DPS` | 一致：`dobTotal=1123660945.245696`，相对差 0 |

## 冲突记录

- `dobapp_lieseBathfire1`：dob 旧 total `27281810428.826473` 按 uncapped 技速 `3.214` 结算
  （含 `技能独立增伤 0.4821=3.214×0.15`）；技速 280% 上限（`技能速度=min(1+bonus,2.8)`）
  结算后为 `2.8`（独立增伤 `0.42`），当前 TS `21978258684.30798`。以本仓库 `expected.calculate` 为准。
- `dobapp_shardBuild1` / `e2e_shard` 的 `expected.calculate` 锚点是**本地旧数据快照 + 七分量迁移后的口径输出**
  （旧字面 `追加伤害` 不计入 `<元素>MOD属性` 加权），不是 dob-app 存档值；`dobTotal` 仍为 dob-app 旧口径存档。
若日后 dob-app 夹具过期：以本仓库 `expected.calculate`（当前 TS 值）为准，
在此追加「夹具 + 旧值 + 新值 + 原因」条目。

## 形态差异（非冲突，记录备查）

- dob-app `settings` 有时是 JSON 字符串（liese），有时是对象（其余三份）：
  抽取脚本统一 `typeof === "string" ? JSON.parse : identity` 后走 `normalizeCharSettings`。
- dob-app `tables` 键为 `{char, mods, modEffects, weapons, weaponEffects, monster,
  buffs, commonLevelUp, mobLevelUp, pets, petTraits}`（单角色子集表）；
  本仓库 parity 短期用存档断言，全量建表接线后 `request.settings` 可直接喂
  `TableBuilder::build(&ModulesJson)`（键名映射见 `session.rs#ModulesJson`）。
- dob-app `expected` 含 `probes`（vy 26 个中间表达式）：本仓库暂不逐项入库，
  目标函数总量一致即视为通过；需细查时以 `evaluate_expressions` 批量跑 probes。

## op 级 JSON 存档（无 Rust 落点，CorePort 已确认）

`modExclusionGroup/collectModOccupancy/isModSlotCompatible/isAuraCompatible/`
`isModEquipable/filterEquipableMods` 在 dob-app seed（`build/*.rs`）中无移植，
CorePort 不建 Rust 入口。`mod_equip.json` 的 op 级值仅作 TS 侧存档断言，
待 Main 排期决定内核归属后再转求值断言。
