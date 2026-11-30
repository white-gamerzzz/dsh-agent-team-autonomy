# Changelog

## [Unreleased]

### Added
- `code_constraints` 工具与 `lib/studio-constraints.js`：审计判据引擎。三层判据（内置 10 条 `BUILTIN` + `<repo>/docs/constraints.md` 表格 + `rules.json` 里 `constraint:{id,level}` 派生）合并成一份数组，后者可覆盖前者的 level/action；`collectDiff/checkDiff/formatReport` 为不依赖模型的纯函数，git 与文件失败一律降级 WARN 不抛。`action=check` 输出 `VERDICT: PASS|FAIL|WARN`。审计判据已是可调用的纯函数，审校会话可直接用；合并闸的自动接线在 S4b。
- `code_role_heartbeat` 工具与 `lib/studio-roles.js`：主管换会话后可接上 `memory/roles/director/state.md` + 台账摘要；心跳写 delta/state/risk/next，`decision` 追加 `decisions.md`（超 500 行轮转）。system prompt 新增 `code-studio: director anchor` 段。

### Changed
- 移除提示词注入（pozhang）：shim、降级 stub 与 /hz 命令一并删除，`lib/index.js` 不再引用 `@whitegamerzzz/dsh-plugin-pozhang`（中途曾有过「可选加载 + 降级 stub」的过渡实现，已随本次清理移除）。
  - 迁出：原仓 `pozhang/` 整目录（含 `assets/破障v4.md`、`assets/codex-skills-v4/` 63 个 skill）与 `lib/pozhang-settings.js` 全部移入新包 `@whitegamerzzz/dsh-plugin-pozhang`。
  - `cordis.patch.yml`：工作室只剩 `code-studio` + `code-studio-agent-models` 两块；破障设置页 patch（`id: code-studio-pozhang`，服务名 `pozhangSettings`）由新包自带。
