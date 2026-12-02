# BotHarness 记忆适配（设计备忘，未开工）

目标：code-studio 给 BotHarness 的 PersonaBot 派活/回话时，按**它的**记忆规则落盘，不自建第二套。

## 它的规则（来源：`F:\BotHarness` 一手文档）

- 每 PersonaBot 一个 Memory Repository（git 仓），根目录 `SOUL.md` + `MEMORY.md`，其余是普通 Markdown（ADR-0134/0047/0060）。
- `MEMORY.md` 是**索引不是仓库**：一条一行，指向主题文件；随 `SOUL.md` 在 Session 首次组装时冻结注入，默认上限 3000 字符（`SOUL.md` 5000，均可配 500–50000）。
- 主题文件带 YAML front-matter：必需 `summary` / `updated_at` / `sources`，可选 `tags`（ADR-0012）；缺了会优雅降级（首行当 summary、mtime 当 updated_at、下次写入修复）。
- 默认路径 `bots/<personabot-id>/memory/`；客户端桥 `PersonaBotDetail.memoryDir` 可取实际路径。

## 我们的适配器（三条）

1. **写入**：结论落 `<memoryDir>/tasks/<issue>-<slug>.md`，front-matter 按 ADR-0012（`summary` 一句话、`updated_at` ISO、`sources: ["code-studio:<issue>]`、`tags` 可选）；然后在 `MEMORY.md` 追加一行索引 `- [tasks/<file>.md] 一句话`。
2. **预算**：加索引行之前先量 `MEMORY.md` 当前字符数；加行会超 3000（或实际配置上限）就**不加行**，只在回执里说明「MEMORY.md 已满，索引行未写，文件已落盘」——让 Bot 自己整理（这正是它文档教的分工）。我们永不删改它已有的行。
3. **读取**：先读 `MEMORY.md` 索引，按需再读主题文件；**不碰 `SOUL.md`**（那是它的身份文件）。

## 不做

- 不改它的上限、不替它整理记忆、不生成第二份索引。
- 不搬 Hermes 式字符墙进我们自己的 state.md（它家研究文档明确拒过，理由同样适用于我们）。

## 开工前要核实的两件事

1. `memoryDir` 的实际取法：客户端桥字段 vs 约定路径，哪个在本地装的真实数据里成立。
2. 我们外部直写文件后，它的 git「接受提交」边界怎么走：它有自己的 commit 流程，还是期待外部直接改工作区？读 `packages/core` 的 memory service 代码确认。
