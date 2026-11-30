# Changelog

## [Unreleased]

### Changed
- 移除提示词注入（pozhang）：shim、降级 stub 与 /hz 命令一并删除，`lib/index.js` 不再引用 `@whitegamerzzz/dsh-plugin-pozhang`（中途曾有过「可选加载 + 降级 stub」的过渡实现，已随本次清理移除）。
  - 迁出：原仓 `pozhang/` 整目录（含 `assets/破障v4.md`、`assets/codex-skills-v4/` 63 个 skill）与 `lib/pozhang-settings.js` 全部移入新包 `@whitegamerzzz/dsh-plugin-pozhang`。
  - `cordis.patch.yml`：工作室只剩 `code-studio` + `code-studio-agent-models` 两块；破障设置页 patch（`id: code-studio-pozhang`，服务名 `pozhangSettings`）由新包自带。
