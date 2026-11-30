# Changelog

## [Unreleased]

### Added
- S5：执行器桥适配器化。新增 `lib/adapters/`（`index.js` 注册表 + `dsh.js` + `cli.js`），每个适配器导出 `{ name, caps, start, wait, interrupt, resume? }`；`lib/executor.js` 对外签名不变，内部委派到适配器。新增 `resolveAdapter` / `capsFor` / `checkCaps`（缺能力返回 `CAPS_MISSING`）与 `normalizeOutcome`（`{status, report, verdict?, exitCode?, artifacts?, usage?}`，只有零碎证据时给 `unknown`）。派单层接线留到 S6。
- `code_constraints` 工具与 `lib/studio-constraints.js`：审计判据引擎。三层判据（内置 11 条 `BUILTIN` + `<repo>/docs/constraints.md` 表格 + `rules.json` 里 `constraint:{id,level}` 派生）合并成一份数组，后者可覆盖前者的 level/action（标 `fixed` 的判据不吃覆盖）；`collectDiff/checkDiff/formatReport` 为不依赖模型的纯函数，git 与文件失败不抛，返回 `verdict:'UNKNOWN'` 并在 `reason` 里写原因（判不了 ≠ 通过）；基分支（main/master）解析不出时同样给 `UNKNOWN`，不退 `HEAD`（空 diff 会静默 PASS）。`action=check` 输出 `VERDICT: PASS|FAIL|WARN|UNKNOWN`。
- `code_role_heartbeat` 工具与 `lib/studio-roles.js`：主管换会话后可接上 `memory/roles/director/state.md` + 台账摘要；心跳写 delta/state/risk/next，`decision` 追加 `decisions.md`（超 500 行轮转）。system prompt 新增 `code-studio: director anchor` 段。
- S4b：`auditor` 角色接线 + 合并闸接判据。`code_op dispatch id=N role=auditor` 起只读审计会话，任务书由插件铸（调用方 `prompt` 不采用），报告末行 `VERDICT: PASS|FAIL` 结算自动写 `issue.audit`（`AUDIT_BY_IMPLEMENTER` / `AUDIT_IDENTITY_UNKNOWN` 拦自评与未登记身份），`FAIL` 自动打回实现者（`audit.bounces`，上限 2），台账记 `auditorChildId`。审计票是**可选**的人工复核：机器判据由 `mergeWorkspace` 自己在副本上跑 `checkDiff`（它在可写会话里，git 跑得动；审计会话被钉只读，跑 git 会 `EPERM`）。闸门顺序 `REVIEW_REQUIRED` → `AUDIT_FAILED`（审计结论 FAIL = 人工否决，`skipAudit` 绕不过）→ `CONSTRAINT_FAILED`（判据 FAIL，`formatReport` 全文进回执）/ `CONSTRAINT_UNVERIFIED`（判据 `UNKNOWN`，判不了不静默放行，人工确认后 `skipAudit=true` 留痕）/ `WARN` 放行并附报告 → `USER_DRIFT` → 合并。台账状态集新增 `PLANNING`/`AUDITING`/`APPROVING`（`STATUSES`），`submit` 从 `folders` 派生 `write_scope` 供越界判据用。判据引擎同步修两处误报：`delete-not-declared` 对已声明删除不再提示、写域内降 WARN；`data-migration` 写域内降 WARN。判据规则改由合并闸从**合并目标**读取（`loadConstraints(主仓)` 后传入 `checkDiff`），副本内写 `docs/constraints.md` 给自己降级不再生效，只多触发 `constraint-rules-modified`（WARN，`fixed` 不吃项目层覆盖）。

### Changed
- 移除提示词注入（pozhang）：shim、降级 stub 与 /hz 命令一并删除，`lib/index.js` 不再引用 `@whitegamerzzz/dsh-plugin-pozhang`（中途曾有过「可选加载 + 降级 stub」的过渡实现，已随本次清理移除）。
  - 迁出：原仓 `pozhang/` 整目录（含 `assets/破障v4.md`、`assets/codex-skills-v4/` 63 个 skill）与 `lib/pozhang-settings.js` 全部移入新包 `@whitegamerzzz/dsh-plugin-pozhang`。
  - `cordis.patch.yml`：工作室只剩 `code-studio` + `code-studio-agent-models` 两块；破障设置页 patch（`id: code-studio-pozhang`，服务名 `pozhangSettings`）由新包自带。
