#!/usr/bin/env node
/**
 * migrate-memory.mjs —— 把旧 md 记忆流水迁成 JSONL 事件（#21 / docs §9）。
 *
 * 迁移源：
 *   <root>/.code-studio/sessions/<sid>/memory.md
 *   <root>/.code-studio/sessions/<sid>/agents/<child>.md
 *   <root>/.code-studio/memory/workspace.md（若存在）
 * 只看以 `- ` 开头的行；每行转一条事件（ts 取文件 mtime，issue 从 `- #16 …` 抽）。
 * 迁完把旧文件改名 `.migrated`，不删。重复跑不会重复迁。
 *
 * 用法：node scripts/migrate-memory.mjs [root]
 */
import { existsSync, readFileSync, readdirSync, renameSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { appendEvent } from '../lib/studio-memory-events.js';

const root = process.argv[2] ? join(process.argv[2]) : process.cwd();
const sessionRoot = join(root, '.code-studio', 'sessions');
let migrated = 0;

function migrateFile(file, { sid, actor } = {}) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return; }
  let ts;
  try { ts = statSync(file).mtime.toISOString(); } catch { ts = new Date().toISOString(); }
  let count = 0;
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('- ')) continue;
    const body = line.slice(2).trim();
    if (!body) continue;
    const issue = /^#(\d+)/.exec(body)?.[1];
    const ev = {
      ts,
      ...(issue ? { issue } : {}),
      role: actor ? 'agent' : 'worker',
      ...(actor ? { actor } : {}),
      text: body,
      summary: body,
    };
    appendEvent(root, { ev });
    if (sid) appendEvent(root, { scope: 'session', sid, ev });
    count += 1;
  }
  if (count) {
    renamed(file);
    migrated += count;
    console.log(`迁移 ${count} 条 ← ${file}`);
  }
}

function renamed(file) {
  try { renameSync(file, `${file}.migrated`); } catch { /* 改名失败下次再来 */ }
}

/** `<sid>/memory.md` + `<sid>/agents/*.md`，外加 memory/workspace.md。 */
function walk() {
  const targets = [];
  try {
    for (const sid of readdirSync(sessionRoot, { withFileTypes: true })) {
      if (!sid.isDirectory()) continue;
      const dir = join(sessionRoot, sid.name);
      const main = join(dir, 'memory.md');
      if (existsSync(main)) targets.push({ file: main, sid: sid.name });
      const agents = join(dir, 'agents');
      if (existsSync(agents)) {
        for (const name of readdirSync(agents)) {
          if (name.endsWith('.md')) targets.push({ file: join(agents, name), sid: sid.name, actor: name.replace(/\.md$/, '') });
        }
      }
    }
  } catch { /* 无 sessions 目录 */ }
  const ws = join(root, '.code-studio', 'memory', 'workspace.md');
  if (existsSync(ws)) targets.push({ file: ws });
  return targets;
}

for (const t of walk()) migrateFile(t.file, { sid: t.sid, actor: t.actor });
console.log(`迁移 ${migrated} 条`);
