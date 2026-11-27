// 生长树（真实数据版）：轮次区间 + 状态色 S 弯曲线 + 高清像素节点（五色状态）
// 主干由 Canvas 渲染（trunkCanvas.js）：主题色全覆盖 + 涌动波；SVG 只画分支曲线与节点。
// 动画：新增结构逐渐生长（曲线 dashoffset 步进、节点 pop、主干只长新增段），
// 已有元素不重画不动画；状态翻转 recolor + 曲线染色 + 脉冲；结构（issue 集合）变化才重建分支层。
// 轮次 = 按 issue id 顺序每 per 个一批（对应并发上限），轮末版本节点全 DONE 才亮绿。
import { NS, GRID, orb, rect, palettes } from './art.js';
import { createTrunk } from './trunkCanvas.js';

const T = 110; // 主干 y
const PAL = { READY: 'idle', RUNNING: 'run', REVIEW: 'review', DONE: 'done', FAILED: 'fail', BLOCKED: 'fail', CANCELLED: 'fail' };
const palOf = (st) => palettes[PAL[st] || 'idle'];

// issues → 轮次几何。per = 每轮并发数（默认 2，对齐 MAX_GROUPS）；z = 时间轴缩放（Alt+滚轮），只拉伸水平几何，节点大小不变
export function buildRounds(issues, per = 2, z = 1) {
  const sorted = [...issues].sort((a, b) => (Number(a.id) - Number(b.id)) || String(a.id).localeCompare(String(b.id)));
  const groups = [];
  sorted.forEach((it, i) => {
    const ri = Math.floor(i / per);
    if (!groups[ri]) groups[ri] = [];
    groups[ri].push(it);
  });
  let x = 40;
  return groups.map((items, ri) => {
    const w = Math.max(240, items.length * 110 + 100) * z;
    const x0 = x; const x1 = x + w; x = x1;
    const done = items.filter((i) => i.status === 'DONE').length;
    return {
      index: ri, x0, x1,
      done, total: items.length,
      label: `第 ${ri + 1} 轮 · ${done}/${items.length} 完成`,
      active: items.some((i) => i.status === 'RUNNING'),
      items: items.map((it, k) => ({
        id: String(it.id), st: it.status || 'READY',
        x: x0 + 70 * z + k * 110 * z, y: k % 2 === 0 ? 50 : 170,
      })),
      version: { x: x1 - 20 * z, done: items.length > 0 && done === items.length, label: 'v' + (ri + 1) },
    };
  });
}

/* —— 生长动画三件套（WAAPI，steps 步进保持像素感） —— */
function grow(path, delay = 0) { // 曲线：dashoffset 步进，逐渐画出
  try {
    const L = path.getTotalLength();
    path.style.strokeDasharray = String(L);
    path.animate([{ strokeDashoffset: L }, { strokeDashoffset: 0 }],
      { duration: 420, delay, easing: 'steps(14)', fill: 'forwards' });
  } catch { /* 长度不可算时直接显示 */ }
}
function pop(g, delay = 0) { // 节点：从中心 0→1 弹出
  g.style.transformBox = 'fill-box';
  g.style.transformOrigin = 'center';
  g.animate([{ transform: 'scale(0)' }, { transform: 'scale(1)' }],
    { duration: 180, delay, easing: 'steps(3)', fill: 'backwards' });
}
function appear(el, delay = 0) { // 块/文本：delay 期间隐藏，到点直接出现（像素块没有渐变）
  el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1, delay, fill: 'backwards' });
}

export function createGrowthTree(svg, opts = {}) {
  const onSelect = opts.onSelect || (() => undefined);
  let structSig = null;   // 节点布局签名：变 → 重建分支层
  let lastW = 0;          // 上次画布宽度：Canvas 主干只长新增段
  let lastZoom = 1;       // 上次时间轴缩放：缩放变化时重排不播生长动画
  let nodes = [];         // {id, st, x, orb, text, path}
  let vnodes = [];        // {done, x, orb, text, round}
  let labels = [];        // {el, text}
  const wrap = opts.wrap;
  const trunk = opts.canvas
    ? createTrunk(opts.canvas, { T, getView: () => ({ left: wrap ? wrap.scrollLeft : 0, width: wrap ? wrap.clientWidth : 900 }) })
    : null;
  if (trunk) trunk.start();
  // 波经过正在工作的 issue 分出点（x-55）时脉冲该节点；key=nodes 项（两次 rebuild 间引用稳定）
  const scene = {
    runners: () => nodes.filter((n) => n.st === 'RUNNING').map((n) => ({ x: n.x - 55, key: n })),
    onPass: (n) => { if (n.orb) pulse(n.orb); },
  };

  function el(name, attrs, parent) {
    const n = document.createElementNS(NS, name);
    for (const k in attrs) n.setAttribute(k, attrs[k]);
    (parent || svg).appendChild(n);
    return n;
  }
  function txt(x, y, s, fill) {
    const t = el('text', { x, y, 'text-anchor': 'middle', class: 'tlabel' });
    t.style.fill = fill || 'var(--muted)';
    t.textContent = s;
    return t;
  }
  function curve(x0, y0, x1, y1, st) {
    const d = Math.max(30, Math.abs(x1 - x0) * 0.45);
    return el('path', {
      d: `M${x0} ${y0} C${x0 + d} ${y0} ${x1 - d} ${y1} ${x1} ${y1}`,
      stroke: palOf(st).fill, 'stroke-width': 1.5, fill: 'none', 'stroke-linecap': 'round', class: 'gpath',
    });
  }
  function pulse(g) {
    g.classList.remove('pulse');
    void g.getBoundingClientRect();
    g.classList.add('pulse');
    setTimeout(() => g.classList.remove('pulse'), 450);
  }

  function rebuild(rounds, prevIds, prevRoundCount, zoomChanged = false) {
    svg.replaceChildren(); // Canvas 主干由 CSS 层叠垫底，SVG 只画分支与节点
    nodes = []; vnodes = []; labels = [];
    const W = Math.max(360, (rounds.length ? rounds[rounds.length - 1].x1 : 40) + 40);
    svg.setAttribute('viewBox', `0 0 ${W} 220`);
    svg.setAttribute('width', W);
    const animFrom = lastW; // 生长动画位置基准（上一波长到哪里；先取旧值再推进 lastW）
    if (trunk) {
      trunk.setup(W, rounds, scene);
      // 首次加载/缩放直接满格（不伪造历史、缩放不播生长）；新增段落从旧宽度接着长
      trunk.play(lastW === 0 || zoomChanged ? W : lastW);
      lastW = W;
    }
    if (!rounds.length) {
      const t = txt(W / 2, T, '还没有 issue，备单后这里会长出分支', '#8b93a1');
      labels.push({ el: t, text: t.textContent });
      return;
    }
    for (const r of rounds) {
      const isNewRound = r.index >= prevRoundCount;
      const labelEl = txt((r.x0 + r.x1) / 2, 14, r.label, '#8b93a1');
      labels.push({ el: labelEl, text: r.label });
      if (isNewRound) appear(labelEl, Math.max(0, (r.x0 - animFrom)) * 1.6);
      // 轮次分隔虚线已挪进 trunk-canvas（画在主干下层，不盖住主干）
      for (const it of r.items) {
        const isNew = !prevIds.has(it.id);
        const p = curve(it.x - 55, T, it.x, it.y, it.st);
        const junction = rect(svg, it.x - 55 - GRID, T - GRID, GRID * 2, palettes.idle.fill);
        const o = orb(svg, it.x, it.y, 12, palOf(it.st), { grid: 2 });
        o.style.cursor = 'pointer';
        o.addEventListener('click', () => onSelect(it.id));
        const text = txt(it.x, it.y < T ? it.y - 24 : it.y + 30, '#' + it.id);
        if (isNew) {
          const d = Math.max(0, (it.x - 55 - animFrom)) * 1.6 + 120; // 等主干长到分叉点附近
          grow(p, d);
          appear(junction, d);
          pop(o, d + 380);
          appear(text, d + 460);
        }
        nodes.push({ id: it.id, st: it.st, x: it.x, orb: o, text, path: p });
      }
      const vo = orb(svg, r.version.x, T, 14, r.version.done ? palettes.done : palettes.idle, { gem: true, grid: 2 });
      const vt = txt(r.version.x, T + 34, r.version.label, r.version.done ? palettes.done.fill : '#8b93a1');
      if (isNewRound) {
        const d = Math.max(0, (r.version.x - animFrom)) * 1.6 + 200;
        pop(vo, d);
        appear(vt, d + 100);
      }
      vnodes.push({ done: r.version.done, x: r.version.x, orb: vo, text: vt, round: r.index });
    }
  }

  // issues: 真实 issue 数组；selId: 当前选中（高亮描边）
  function update(issues, selId, zoom = 1) {
    const rounds = buildRounds(issues, 2, zoom);
    const zoomChanged = zoom !== lastZoom;
    lastZoom = zoom;
    const sig = rounds.map((r) => r.items.map((i) => i.id).join(',')).join('|') + '@' + zoom;
    if (sig !== structSig) {
      const prevIds = new Set(nodes.map((n) => n.id));
      const prevRoundCount = vnodes.length ? Math.max(...vnodes.map((v) => v.round)) + 1 : 0;
      structSig = sig;
      rebuild(rounds, prevIds, prevRoundCount, zoomChanged);
    }
    if (!rounds.length) return;
    // 主干 Canvas 已在 rebuild 中 setup/play，这里只维护状态
    // 标签完成数（不重建，只改文本）
    for (const r of rounds) {
      const L = labels.find((l) => l.text.startsWith(`第 ${r.index + 1} 轮`));
      if (L && L.text !== r.label) { L.el.textContent = r.label; L.text = r.label; }
    }
    // 节点状态：变 → recolor + 脉冲
    for (const r of rounds) {
      for (const it of r.items) {
        const n = nodes.find((nn) => nn.id === it.id);
        if (!n) continue;
        if (n.st !== it.st) {
          n.st = it.st;
          n.orb.recolor(palOf(it.st));
          if (n.path) n.path.setAttribute('stroke', palOf(it.st).fill);
          pulse(n.orb);
        }
      }
      const v = vnodes.find((vv) => vv.round === r.index);
      if (v && v.done !== r.version.done) {
        v.done = r.version.done;
        v.orb.recolor(r.version.done ? palettes.done : palettes.idle);
        v.text.style.fill = r.version.done ? palettes.done.fill : 'var(--muted)';
        if (r.version.done) pulse(v.orb);
      }
    }
    for (const n of nodes) n.orb.classList.toggle('sel', selId != null && n.id === String(selId));
  }

  return { update, stop: () => { if (trunk) trunk.stop(); } };
}
