# 待办落盘（open.json）— issue #42 A：后端

长对话被压缩后，「还剩什么」只活在摘要文本里；做完的事不会自己失效。这里把它变成可核验文件。

## 文件

`<项目根>/.coordinate/open.json`（与 `issues.json` 同级，不进版本库）

```json
{
  "version": 1,
  "checkedAt": "2026-12-03T10:00:00.000Z",
  "lastCheck": { "at": "…", "results": { "push-autonomy": { "state": "changed", "value": "yes", "reason": "" } } },
  "items": [
    { "key": "push-autonomy", "title": "26 个提交推到 origin/main",
      "detail": "给 Agent 看的上下文…", 
      "probe": { "kind": "git-contains", "repo": "dsh-agent-team-autonomy", "sha": "539a0e8" },
      "snapshot": { "value": "no", "at": "2026-12-03T10:00:00Z" },
      "verifiedAt": "2026-12-03T10:13:00Z", "verifiedBy": "agent",
      "doneAt": null, "doneBy": null }
  ]
}
```

- 也接受裸数组（只有 items）。
- `key` 短、唯一、人看得懂；面板只显示 key + title，不展开 detail。
- `probe` 三种，全部本地毫秒级：`path`（present/absent）、`hash`（sha256 前 16 位/absent）、
  `git-contains`（repo + sha → yes/no/absent，走 `git merge-base --is-ancestor`）。不给远端查询。
- `probe` 可为空（纯签字类）：永远 `unverifiable`，只能人/Agent 手划，但 verifiedAt 到期照样报。
- `snapshot` 是**基线**：机器只回答「和基线比变了没有」，永不下「算不算完成」的结论。

## 机器那趟（`lib/studio-open-items.js`）

`checkOpenItems(root, {now})`：

- 与 `snapshot.value` 相同 → `unchanged`（不惊动任何人）
- 不同 → `changed`（进 Agent 待确认队列）
- probe 跑不动 → `unverifiable`，不划掉

**节流**（用户 m39440 / m39447）：

- `checkedAt` 3 小时（`CHECK_THROTTLE_MS`）内直接返回上次结果，一个 probe 都不碰；超期才真跑一遍并刷新 `checkedAt`。
- 仓里有 RUNNING 单（正在干活）时整趟跳过，`checkedAt` 不动，沿用上次结果；等闲下来再跑。
- 机器比对只搭已经发生的 `code_op heartbeat` / `messenger` 调用的车：不主动调度、不自己起定时器、不为「该核了」唤醒任何会话。
- 手动重跑 = 删掉 `checkedAt`（或调用方传 `force:true`），不额外开工具口子。

`verifiedAt` 超 7 天（`STALE_MS`）→ `stale`，心跳与面板都要报出来。

## 接线

- 心跳（`lib/studio-heartbeat.js`）每次跑机器那趟（受节流），有 changed/stale 时多两行：
  `待办 3：变了 1 · 挂太久 1` / `待办待核（detail 见 .coordinate/open.json）：key…`；
  有 changed/stale 时即使没有在飞单也产报告（空闲豁免不吞待办）。
- `live.json` 加 `openItems: {total, changed, unverified, stale, checkedAt, items[]}`，
  由 `deriveLive` 只读上次比对缓存算出（不跑 probe）。
- 信使汇总（`projectsDigest`）带出未安静项目的待办摘要。

## Agent 那趟

心跳报出 changed / stale 时，Agent 才去 `read open.json` 取 `detail` 批量核一遍，
回写 `verifiedAt` / `verifiedBy:"agent"` / 新 `snapshot`；完成则写 `doneAt`。
用户面板（B 单）只读 + 「还作数」「已完成」两个按钮。
