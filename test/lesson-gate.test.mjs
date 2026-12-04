// #72 教训必须声明归宿：@gate 指向真实判据、@nongate 自动落规则（带额度）、无归宿只计数。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { addKnowledge, auditKnowledge, KNOWLEDGE_FILE } from '../lib/studio-knowledge.js';
import { addRule, loadRules, isAutoRule, AUTO_RULES_MAX, MAX_TEXT, MAX_RULES, archivePath, rulesPath, rulesSectionText } from '../lib/studio-rules.js';
import { harvestAndStore, harvest } from '../lib/studio-experience.js';

function tmpWs() {
  const root = mkdtempSync(join(tmpdir(), 'lesson-gate-'));
  mkdirSync(join(root, '.coordinate', 'memory'), { recursive: true });
  return root;
}

const EXPERIENCE_LINE = (body) => `- [经验] ${body}`;

test('harvest 解析 @gate / @nongate（与 #tag 先后不定），gate/nongate 互斥 gate 优先', () => {
  const a = harvest(EXPERIENCE_LINE('解冲突先 --abort 再重试 #git @gate:merge-conflict'));
  assert.equal(a.items.length, 1);
  assert.equal(a.items[0].gate, 'merge-conflict');
  assert.equal(a.items[0].nongate, undefined);
  assert.equal(a.items[0].rule, '解冲突先 --abort 再重试');
  assert.deepEqual(a.items[0].tags, ['git']);

  const b = harvest(EXPERIENCE_LINE('审校口味没法机器判 @nongate:依赖主观判断 #review'));
  assert.equal(b.items[0].nongate, '依赖主观判断');
  assert.equal(b.items[0].gate, undefined);
  assert.deepEqual(b.items[0].tags, ['review']);

  const c = harvest(EXPERIENCE_LINE('两头都写 @gate:merge-conflict @nongate:假的'));
  assert.equal(c.items[0].gate, 'merge-conflict');
  assert.equal(c.items[0].nongate, undefined);

  // 无后缀：不携带归宿字段
  const d = harvest(EXPERIENCE_LINE('老式一条 #x'));
  assert.equal(d.items[0].gate, undefined);
  assert.equal(d.items[0].nongate, undefined);
});

test('@gate 写进知识库并落盘：normalizeItem 白名单不丢字段（#42/#43 同类回归）', async () => {
  const ws = tmpWs();
  try {
    await addKnowledge(ws, { rule: '带闸的经验', repos: ['lib'], source: { issue: '72', role: 'worker' }, gate: 'secret-in-code' });
    const raw = JSON.parse(readFileSync(join(ws, KNOWLEDGE_FILE), 'utf8'));
    assert.equal(raw.items[0].gate, 'secret-in-code');
    // 再写一条 nongate 的，合并命中后归宿补挂（老条目没写时）
    await addKnowledge(ws, { rule: '带闸的经验', repos: ['lib'], source: { issue: '73', role: 'worker' }, nongate: '重复文本命中' });
    const after = JSON.parse(readFileSync(join(ws, KNOWLEDGE_FILE), 'utf8'));
    assert.equal(after.items.length, 1);
    assert.equal(after.items[0].gate, 'secret-in-code'); // gate 优先，不被 nongate 覆盖
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('auditKnowledge：合法 gate 通过；@gate:no-such-gate 进 invalidGate；无归宿只计数', async () => {
  const ws = tmpWs();
  try {
    await addKnowledge(ws, { rule: '好的', source: { issue: '1' }, gate: 'secret-in-code' });
    await addKnowledge(ws, { rule: '坏的', source: { issue: '1' }, gate: 'no-such-gate' });
    await addKnowledge(ws, { rule: '老的', source: { issue: '1' } });
    await addKnowledge(ws, { rule: '豁免的', source: { issue: '1' }, nongate: '主观' });
    const audit = await auditKnowledge(ws);
    assert.equal(audit.invalidGate.length, 1);
    assert.equal(audit.invalidGate[0].gate, 'no-such-gate');
    assert.equal(audit.unclassified, 1);
    assert.equal(audit.total, 4);
    assert.ok(audit.gates.includes('secret-in-code'));
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('@nongate 教训自动落成规则（source=lesson:<issue>）；合并命中不重复落', async () => {
  const ws = tmpWs();
  try {
    const r1 = await harvestAndStore(ws, { text: EXPERIENCE_LINE('主观经验甲 @nongate:机器判不了'), issue: '72', role: 'worker', repos: ['lib'], folders: ['lib'] });
    assert.equal(r1.added, 1);
    assert.equal(r1.rulesAdded, 1);
    const doc = loadRules(ws);
    const auto = doc.rules.filter(isAutoRule);
    assert.equal(auto.length, 1);
    assert.equal(auto[0].source, 'lesson:72');
    assert.equal(auto[0].createdBy, 'lesson');
    // 同文再次结算 → 知识库合并命中，不再加规则
    const r2 = await harvestAndStore(ws, { text: EXPERIENCE_LINE('主观经验甲 @nongate:机器判不了'), issue: '73', role: 'worker', repos: ['lib'], folders: ['lib'] });
    assert.equal(r2.merged, 1);
    assert.equal(r2.rulesAdded, 0);
    assert.equal(loadRules(ws).rules.filter(isAutoRule).length, 1);
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('自动准入子集 AUTO_RULES_MAX 封顶：超出先轮转最老的自动规则，手工不动', () => {
  const ws = tmpWs();
  try {
    for (let i = 0; i < AUTO_RULES_MAX; i++) {
      const r = addRule(ws, { text: `自动 ${i}`, source: `lesson:9${i}` });
      assert.ok(r.ok, `auto ${i} added`);
    }
    let doc = loadRules(ws);
    assert.equal(doc.rules.filter(isAutoRule).length, AUTO_RULES_MAX);
    // 再来一条自动的：最老的「自动 0」被轮转，手工规则一条不少
    addRule(ws, { text: '手工锚点', source: 'chat' });
    const r = addRule(ws, { text: '自动 最新', source: 'lesson:99' });
    assert.equal(r.rotated, 1);
    doc = loadRules(ws);
    assert.equal(doc.rules.filter(isAutoRule).length, AUTO_RULES_MAX);
    assert.ok(!doc.rules.some((x) => x.text === '自动 0'), 'oldest auto rotated');
    assert.ok(doc.rules.some((x) => x.text === '手工锚点'), 'manual untouched');
    const arc = JSON.parse(readFileSync(archivePath(ws), 'utf8'));
    assert.equal(arc.rules.length, 1);
    assert.equal(arc.rules[0].text, '自动 0');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('注入预算 worst case：AUTO_RULES_MAX 条自动规则全部写满 MAX_TEXT，rulesSectionText 仍 < 2000 字符', () => {
  const ws = tmpWs();
  try {
    // 每条都顶到 MAX_TEXT，且带满 6 个 tags（逐行占位最大）
    for (let i = 0; i < AUTO_RULES_MAX; i++) {
      const text = `自动${i}${'填'.repeat(MAX_TEXT)}`.slice(0, MAX_TEXT);
      const r = addRule(ws, { text, source: `lesson:${i}`, tags: ['a', 'b', 'c', 'd', 'e', 'f'] });
      assert.ok(r.ok, `auto ${i} added`);
      assert.equal(r.rule.text.length, MAX_TEXT);
    }
    assert.equal(loadRules(ws).rules.filter(isAutoRule).length, AUTO_RULES_MAX);
    const section = rulesSectionText(ws);
    // 数字全从模块读：谁调大 AUTO_RULES_MAX 或 MAX_TEXT，这条就红。
    assert.ok(
      section.length < 2000,
      `自动子集打满后注入 ${section.length} 字符，超 2000 预算（AUTO_RULES_MAX=${AUTO_RULES_MAX}, MAX_TEXT=${MAX_TEXT}）`,
    );
  } finally { rmSync(ws, { recursive: true, force: true }); }
});

test('总量 MAX_RULES 超限时自动规则先于手工规则滚档（同类按 createdAt 最老先走）', () => {
  const ws = tmpWs();
  try {
    // 填满：AUTO_RULES_MAX 条自动 + (MAX_RULES - AUTO_RULES_MAX) 条手工
    for (let i = 0; i < AUTO_RULES_MAX; i++) addRule(ws, { text: `自动 ${i}`, source: `lesson:${i}` });
    const manualCount = MAX_RULES - AUTO_RULES_MAX;
    for (let i = 0; i < manualCount; i++) addRule(ws, { text: `手工 ${i}`, source: 'chat' });
    assert.equal(loadRules(ws).rules.length, MAX_RULES);
    // 再加一条手工：应轮转最老的自动规则，而不是手工
    const r = addRule(ws, { text: '手工 新', source: 'chat' });
    assert.equal(r.rotated, 1);
    const doc = loadRules(ws);
    assert.equal(doc.rules.length, MAX_RULES);
    assert.ok(!doc.rules.some((x) => x.text === '自动 0'), 'auto evicted first');
    assert.ok(doc.rules.some((x) => x.text === '手工 0'), 'oldest manual kept');
  } finally { rmSync(ws, { recursive: true, force: true }); }
});
