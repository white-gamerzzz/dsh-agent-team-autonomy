import { readFileSync } from 'node:fs';
const raw = readFileSync('C:/Users/White/source/repos/dsh-agent-team-autonomy/.code-studio/issues.json', 'utf8');
const j = JSON.parse(raw);
const list = Array.isArray(j) ? j : (j.issues ?? []);
const hit = list.find((x) => String(x.id) === '31');
console.log(hit ? hit.body ?? '(no body)' : 'not found');
