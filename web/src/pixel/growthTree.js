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

/* --accent 可能再引用一层 var()，getPropertyValue 拿到的是未解析文本 → 扔进临时元素让浏览器算成 rgb() */
function cssColor(v) {
  const p = document.createElement('span');
  p.style.cssText = `position:absolute;visibility:hidden;color:${v}`;
  document.body.appendChild(p);
  const c = getComputedStyle(p).color;
  p.remove();
  return c && c !== 'rgba(0, 0, 0, 0)' ? c : '#3b82f6';
}

/* 单个字 = 一个组件：把字按 12px 设计格画进一块方画布（em 方框 = 12×12 设计格），
   每格拆成 sub×sub 小块、块间留 gap 比例的缝；画布外圈各留半条缝，
   这样边缘那一排像素块是完整的、不会被切掉一半。 */
const blockCache = new Map();
function charBlock(ch, size, sub, gapRatio) {
  const fam = getFontFamily();
  const color = cssColor('var(--accent)');
  const key = `${ch}|${size}|${sub}|${gapRatio}|${fam}|${color}`;
  const hit = blockCache.get(key);
  if (hit) return hit;
  if (document.fonts && !document.fonts.check('12px ' + fam, ch)) return null;

  const D = 12;                        // 设计格边长（em 方框）
  const PAD = 8;                       // 光栅化留白：字形可能超出 em 方框，先大画再裁
  const src = document.createElement('canvas');
  src.width = src.height = D + PAD * 2;
  const sg = src.getContext('2d');
  sg.font = '12px ' + fam;
  sg.textBaseline = 'top';
  sg.fillStyle = '#fff';
  sg.fillText(ch, PAD, PAD);
  const S = src.width;
  const data = sg.getImageData(0, 0, S, S).data;
  /* 找墨迹包围盒：textBaseline='top' 时字形常整体偏下，固定按 0,0 取 12×12 会把顶部笔画切掉 */
  let minX = S, minY = S, maxX = -1, maxY = -1;
  for (let y = 0; y < S; y++) {
    for (let x = 0; x < S; x++) {
      if (data[(y * S + x) * 4 + 3] < 128) continue;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  if (maxX < 0) return null;           // 空白字形
  /* 把墨迹包围盒居中放进 12×12 设计格（整像素对齐，保持原字号比例，不做缩放） */
  const ox = Math.round((minX + maxX + 1) / 2 - D / 2);
  const oy = Math.round((minY + maxY + 1) / 2 - D / 2);

  const cell = size / D / sub;         // 每个小块的格边长
  const seam = cell * gapRatio;
  const side = D * sub * cell + seam;  // 组件边长（含外圈半缝）
  const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
  const cv = document.createElement('canvas');
  cv.width = Math.round(side * dpr);
  cv.height = Math.round(side * dpr);
  const g = cv.getContext('2d');
  g.scale(dpr, dpr);
  g.fillStyle = color;
  for (let y = 0; y < D; y++) {
    for (let x = 0; x < D; x++) {
      const sxp = ox + x, syp = oy + y;
      if (sxp < 0 || syp < 0 || sxp >= S || syp >= S) continue;
      if (data[(syp * S + sxp) * 4 + 3] < 128) continue;
      for (let sy = 0; sy < sub; sy++) {
        for (let sx = 0; sx < sub; sx++) {
          g.fillRect(
            (x * sub + sx) * cell + seam / 2,
            (y * sub + sy) * cell + seam / 2,
            cell - seam, cell - seam,
          );
        }
      }
    }
  }
  const out = { url: cv.toDataURL('image/png'), side };
  blockCache.set(key, out);
  return out;
}

function getFontFamily() {
  const v = getComputedStyle(document.documentElement).getPropertyValue('--px').trim();
  return v || '"Fusion Pixel 12px Proportional SC", monospace';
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

  /* 空仓占位：字先按 12px 设计格光栅化，再把每个点阵像素拆成 SUB×SUB 小块、块间留 GAP 比例的缝。
     拆小块是为了让笔画内部的空隙露出来（整块 6px 时字糊成一坨）；不用 SVG 文本是因为
     文本只能整块放大，没法插缝。字体没加载完会退化成 SVG 文本，字体到了再画一次。 */
  let emptyCw = 0;
  let emptyTried = false;
  function paintEmpty(cw) {
    emptyCw = cw;
    svg.textContent = '';
    svg.setAttribute('viewBox', `0 0 ${cw} 220`);
    svg.setAttribute('width', '100%');
    svg.setAttribute('height', '220');
    const SIZE = 72;                    // 12 的整数倍，≈ 画布高 220 的 33%
    const SUB = 2, GAP = 0.16, WORD = '暂无进度';
    const PAD = Math.round(SIZE * 0.14); // 字与字之间的统一留白
    const cx = Math.round(cw / 2), cy = 110;
    const blocks = [...WORD].map((ch) => charBlock(ch, SIZE, SUB, GAP));
    if (blocks.every(Boolean)) {
      const pitch = SIZE + PAD;                       // 组件等宽、等距
      let x = cx - Math.round((pitch * blocks.length - PAD) / 2);
      for (const b of blocks) {
        const g = el('g', { class: 'pxcell' });
        el('image', {
          href: b.url, x, y: cy - Math.round(b.side / 2),
          width: b.side, height: b.side, preserveAspectRatio: 'none',
        }, g);
        x += pitch;
      }
      return;
    }
    const t = el('text', { x: cx, y: cy, 'text-anchor': 'middle', 'dominant-baseline': 'central', class: 'pxempty' });
    t.style.fontSize = SIZE + 'px';
    t.style.fill = 'var(--accent)';
    t.textContent = WORD;
    if (!emptyTried && document.fonts) {
      emptyTried = true;
      /* 光栅化前必须真的把字面加载进来（check 返回 false 时 face 还只是 unloaded，canvas 会画成回退字体） */
      document.fonts.load('12px ' + getFontFamily(), WORD)
        .then(() => { if (!nodes.length && !vnodes.length) paintEmpty(emptyCw); })
        .catch(() => {});
    }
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
    if (!rounds.length) {
      /* 空仓不画主干：清掉 Canvas 与宽度基准，连画布本身一起藏起来，等有 issue 再显示 */
      if (trunk) { trunk.clear(); lastW = 0; }
      if (opts.canvas) opts.canvas.style.display = 'none';
      /* 画布中央赛博像素占位：宽高按容器铺满（否则 SVG 只有 360 宽，字看着偏左） */
      const cw = Math.max(W, wrap ? wrap.clientWidth : W, 360);
      paintEmpty(cw);
      return;
    }
    if (opts.canvas) opts.canvas.style.display = '';
    if (trunk) {
      trunk.setup(W, rounds, scene);
      // 首次加载/缩放直接满格（不伪造历史、缩放不播生长）；新增段落从旧宽度接着长
      trunk.play(lastW === 0 || zoomChanged ? W : lastW);
      lastW = W;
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
