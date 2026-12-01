/**
 * 报告解析：切成「标题 + 若干段」，每段再切成块（段落 / 列表 / 表格 / 代码）。
 *
 * 契约：`# x` 在最前 → title；`## x` / 整行 `**x**` / 纯关键词行 → 段标题；
 * 段内 ``` 围栏 → code，连续 `|` 行 → table，`- ` `* ` `+ ` `1. ` → list，
 * 其余连续非空行合并成 p；行内 `x` → {text, code:true}。
 * 老报告没有 `## `，靠关键词行分段；一个结构标记都没有就整篇一段。
 */

const HEADING_KEYS = /^(问题|做法|改动|修复|验证|测试|遗留|结论|风险|依据|摘要|背景|原因|方案|结果)$/;

function cleanHeading(line) {
  return line
    .replace(/^\s*#{1,6}\s*/, '')
    .replace(/^\s*\*\*|\*\*\s*$/g, '')
    .replace(/^\s*[【[]|[】\]]\s*$/g, '')
    .replace(/[：:]\s*$/, '')
    .trim();
}

/** 是段标题吗：`## x` / 整行 `**x**` / 纯关键词行。 */
function headingOf(line) {
  const t = line.trim();
  if (!t) return '';
  if (/^#{1,6}\s+\S/.test(t)) return cleanHeading(t);
  if (/^\*\*[^*]+\*\*$/.test(t)) return cleanHeading(t);
  if (t.length <= 12 && HEADING_KEYS.test(cleanHeading(t))) return cleanHeading(t);
  return '';
}

const isTableRow = (line) => line.trim().startsWith('|') && line.trim().length > 1;
const isTableSeparator = (line) => /^\|[\s:|-]+\|?$/.test(line.trim());
const isListRow = (line) => /^(?:[-*+]|\d+[.)])\s+/.test(line.trim());

/* 切单元格：反引号内的 `|` 与转义的 `\|` 都不是列分隔符 —— 否则 `` `${ts}|${issue}` `` 这种
   行内 code 会被拆成多格，而表格又按表头列数渲染，多出来的格子就静默丢了正文。 */
const cellsOf = (line) => {
  const s = line.trim().replace(/^\|/, '').replace(/\|$/, '');
  const out = [];
  let cell = '';
  let inCode = false;
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (ch === '`') { inCode = !inCode; cell += ch; continue; }
    if (ch === '\\' && s[i + 1] === '|') { cell += '|'; i += 1; continue; }
    if (ch === '|' && !inCode) { out.push(cell.trim()); cell = ''; continue; }
    cell += ch;
  }
  out.push(cell.trim());
  return out;
};

/** 行内代码 → 片段数组，渲染端拼 <code>。 */
export function parseInline(text) {
  const out = [];
  const re = /`([^`]+)`/g;
  let last = 0;
  let m;
  while ((m = re.exec(text))) {
    if (m.index > last) out.push({ text: text.slice(last, m.index) });
    out.push({ text: m[1], code: true });
    last = m.index + m[0].length;
  }
  if (last < text.length) out.push({ text: text.slice(last) });
  return out.length ? out : [{ text }];
}

function blocksOf(lines) {
  const blocks = [];
  let i = 0;
  while (i < lines.length) {
    const t = lines[i].trim();
    if (!t) { i += 1; continue; }

    if (t.startsWith('```')) {
      const code = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) { code.push(lines[i]); i += 1; }
      i += 1;
      blocks.push({ kind: 'code', text: code.join('\n') });
      continue;
    }

    if (isTableRow(lines[i])) {
      const rows = [];
      while (i < lines.length && isTableRow(lines[i])) {
        if (!isTableSeparator(lines[i])) rows.push(cellsOf(lines[i]));
        i += 1;
      }
      if (rows.length) blocks.push({ kind: 'table', head: rows[0], rows: rows.slice(1) });
      continue;
    }

    if (isListRow(lines[i])) {
      const items = [];
      while (i < lines.length && isListRow(lines[i])) {
        items.push(parseInline(lines[i].trim().replace(/^(?:[-*+]|\d+[.)])\s+/, '')));
        i += 1;
      }
      blocks.push({ kind: 'list', items });
      continue;
    }

    const para = [];
    while (i < lines.length) {
      const s = lines[i].trim();
      if (!s || isTableRow(lines[i]) || s.startsWith('```') || isListRow(lines[i])) break;
      para.push(s);
      i += 1;
    }
    if (para.length) blocks.push({ kind: 'p', parts: parseInline(para.join('\n')) });
  }
  return blocks;
}

/**
 * @returns {{title: string, sections: Array<{heading: string, blocks: Array<object>}>}}
 */
export function parseReport(text) {
  const raw = String(text ?? '').replace(/\r\n?/g, '\n');
  if (!raw.trim()) return { title: '', sections: [] };

  const lines = raw.split('\n');
  while (lines.length && !lines[0].trim()) lines.shift();

  // 首行 `# 标题` 或 `#31 标题 · tag`（`#` 后无空格也认，别把 #31 吃掉）→ 报告标题
  let title = '';
  if (/^#(?!#)\s*\S/.test(lines[0].trim())) {
    title = lines.shift().trim().replace(/^#\s+/, '').trim();
  }

  const buckets = [{ heading: '', lines: [] }];
  let fenced = false;
  for (const line of lines) {
    if (line.trim().startsWith('```')) fenced = !fenced;
    const h = fenced ? '' : headingOf(line);
    if (h) { buckets.push({ heading: h, lines: [] }); continue; }
    buckets[buckets.length - 1].lines.push(line);
  }

  const sections = buckets
    .map((b) => ({ heading: b.heading, blocks: blocksOf(b.lines) }))
    .filter((s) => s.heading || s.blocks.length);

  return { title, sections: sections.length ? sections : [{ heading: '', blocks: [{ kind: 'p', parts: [{ text: raw.trim() }] }] }] };
}
