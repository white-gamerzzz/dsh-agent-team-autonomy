# issue #30 审校记录（S7 心跳：定时 + 事件强制）

## 第一轮审校（VERDICT: FAIL）

| 严重度 | 位置 | 发现 |
| --- | --- | --- |
| 高 | lib/index.js:471 | `ctx.effect(stop)` 把停止函数当 effect 回调，照既有 `ctx.effect(() => () => cleanup)` 语义会在注册当刻就 `clearInterval`，定时心跳永不 tick |
| 中 | lib/studio-heartbeat.js:117-121 | RUNNING 且无 progress 尾条时只看 `childId` 就判超时，刚派单必误报「#N 无进度超 30m（0m）」 |
| 低 | lib/studio-heartbeat.js:156-158,179 | `done` 先 `slice(0,5)` 再取 `.length`，台账有 12 条 DONE 也只报「完成 5」 |
| 低 | lib/studio-heartbeat.js:41-75,191-219 | 心跳状态是无互斥 read-modify-write，并发可能丢一条心跳，且无 `ponytail:` 注释标明天花板 |

## 修复

1. `lib/index.js:471` → `ctx.effect(() => stop)`，与 lib/index.js:110、lib/preset.js:62、lib/client.js:645、lib/web-server.js:241 同形。
   未直接观察 cordis `ctx.effect` 实现（app.asar 读不到），结论来自本仓 6 处既有用法。
2. 判据 1 退回 `progress 尾条 at || updatedAt/createdAt` 计时，只有真超 30m 才报；`buildHeartbeatText` 的在飞行同口径。
   无时间戳（0）不报，避免拿 `now` 自欺。
3. `done.length` 取全部 DONE，只把**显示**的单号截到最近 5 条。
4. 在 `runHeartbeat` 上方加 `ponytail:` 注释，说明丢一条流水的天花板与收紧路径（文件锁 / 单写者队列）。

## 复验

- `node lib/studio-heartbeat.js` → `studio-heartbeat: demo OK`（新增两条断言：刚派单 5s 不报超时；7 条 DONE 报「完成 7」）。
- `node --check lib/index.js lib/studio-heartbeat.js` 通过。

## 未观察

- cordis `ctx.effect` 库实现本身；按本仓既有用法反推。
- 「两项目心跳各自独立」依赖每个 repo 目录各带 `.code-studio`，未起两仓库实测。
