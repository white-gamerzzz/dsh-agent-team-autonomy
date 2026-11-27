// 生长树：Canvas 主干（首尾不可见 + 涌动波）+ 细线 S 弯 + 高清像素节点（五色状态）
// 状态全部用节点颜色表达，与五种统计卡一一对应：
//   灰=待派 READY → 橙=进行中 RUNNING → 蓝=待合并 REVIEW → 绿=已完成 DONE；红=异常 FAILED
// 主干改由 components/trunk-canvas.js 绘制（rAF 原生帧率、零 DOM），本文件只剩 SVG 分支/节点（DOM 极少）
(() => {
  const svg = document.getElementById('tree');
  const wrap = document.getElementById('treewrap');
  const NS = 'http://www.w3.org/2000/svg';
  const { orb, rect, palettes, GRID } = CS.art;
  const T = 110; // 主干 y
  const sleep = (ms) => new Promise(r => setTimeout(r, ms));

  // ---- 场景：五轮（轮宽 280；轮 1/4 全完成出版本；轮 2/3 有橙=生长中段） ----
  const ROUNDS = [
    { label: '第 1 轮 · 2/2 合并', x0: 40, x1: 320, active: false, items: [
      { id: 11, x: 120, y: 50,  st: 'DONE' },
      { id: 12, x: 230, y: 170, st: 'DONE' },
    ], version: { x: 300, pal: 'done', label: 'v1' } },
    { label: '第 2 轮 · 1/3 合并', x0: 320, x1: 600, active: true, items: [
      { id: 13, x: 370, y: 50,  st: 'DONE' },
      { id: 14, x: 455, y: 170, st: 'REVIEW' },
      { id: 15, x: 540, y: 50,  st: 'RUNNING' },
    ], version: { x: 580, pal: 'idle', label: 'v2' } },
    { label: '第 3 轮 · 0/2 合并', x0: 600, x1: 880, active: true, items: [
      { id: 16, x: 680, y: 50,  st: 'RUNNING' },
      { id: 17, x: 790, y: 170, st: 'FAILED' },
    ], version: { x: 850, pal: 'idle', label: 'v3' } },
    { label: '第 4 轮 · 2/2 合并', x0: 880, x1: 1160, active: false, items: [
      { id: 18, x: 960, y: 50,  st: 'DONE' },
      { id: 19, x: 1070, y: 170, st: 'DONE' },
    ], version: { x: 1140, pal: 'done', label: 'v4' } },
    { label: '第 5 轮 · 0/2 合并', x0: 1160, x1: 1440, active: false, items: [
      { id: 20, x: 1230, y: 50,  st: 'READY' },
      { id: 21, x: 1340, y: 170, st: 'REVIEW' },
    ], version: { x: 1410, pal: 'idle', label: 'v5' } },
  ];
  const W = 1480;
  const PAL = { READY: 'idle', RUNNING: 'run', REVIEW: 'review', DONE: 'done', FAILED: 'fail' };

  // ---- Canvas 主干：履历三色（完成比例淡绿 / 活跃轮亮蓝 / 未来灰）+ 渐变涌动波 ----
  // 波：从上一已亮版本节点（或可视前一轮）生成 → 涌向最右 RUNNING 分出点 → 到达消散 + 该节点脉冲
  function frontierNode(){
    let best = null;
    for (const r of rounds) for (const n of r.nodes)
      if (n.st === 'RUNNING' && (!best || n.x > best.x)) best = n;
    return best;
  }
  const trunk = CS.createTrunk(document.getElementById('trunkcv'), {
    T, height: 220,
    getView: () => ({ left: wrap.scrollLeft, width: wrap.clientWidth }),
  });
  trunk.setup(W, ROUNDS.map(r => ({
    x0: r.x0, x1: r.x1,
    doneRatio: r.items.filter(i => i.st === 'DONE').length / r.items.length,
    active: r.items.some(i => i.st === 'RUNNING'),
  })), {
    versions: ROUNDS.map(r => ({ x: r.version.x, lit: r.version.pal === 'done' })),
    frontier: () => { const n = frontierNode(); return n ? { x: n.x - 55 } : null; },
    onArrive: () => {
      const n = frontierNode();
      if (!n) return;
      n.orb.classList.add('pulse');
      setTimeout(() => n.orb.classList.remove('pulse'), 400);
    },
  });
  trunk.start();

  // ---- 工厂 ----
  function curve(x0, y0, x1, y1){
    const d = Math.max(30, Math.abs(x1 - x0) * 0.45);
    const n = document.createElementNS(NS, 'path');
    n.setAttribute('d', `M${x0} ${y0} C${x0 + d} ${y0} ${x1 - d} ${y1} ${x1} ${y1}`);
    n.setAttribute('stroke', palettes.idle.lo); n.setAttribute('stroke-width', 1.5); // 初始灰，setState 时染状态色
    n.setAttribute('fill', 'none'); n.setAttribute('stroke-linecap', 'round');
    n.setAttribute('class', 'gpath');
    svg.appendChild(n);
    return n;
  }
  function txt(x, y, s, fill){
    const t = document.createElementNS(NS, 'text');
    t.setAttribute('x', x); t.setAttribute('y', y); t.setAttribute('text-anchor', 'middle');
    t.setAttribute('class', 'tlabel');
    if (fill) t.setAttribute('fill', fill);
    t.textContent = s; svg.appendChild(t);
    return t;
  }
  function roundLine(x){
    const n = document.createElementNS(NS, 'line');
    n.setAttribute('x1', x); n.setAttribute('x2', x);
    n.setAttribute('y1', 26); n.setAttribute('y2', 196);
    n.setAttribute('stroke', '#2a313b'); n.setAttribute('stroke-dasharray', '3 4');
    n.setAttribute('class', 'tlabel');
    svg.appendChild(n);
    return n;
  }

  // ---- 建场景（节点初始灰色=待派；播放时按状态机变色） ----
  const rounds = ROUNDS.map(r => ({
    ...r,
    labelEl: txt((r.x0 + r.x1) / 2, 14, r.label, '#8b93a1'),
    sepEl: r.x0 > 40 ? roundLine(r.x0) : null,
    nodes: r.items.map(it => ({
      ...it,
      out: curve(it.x - 55, T, it.x, it.y),
      orb: orb(svg, it.x, it.y, 12, palettes.idle, { grid: 2 }),
      text: txt(it.x, it.y < T ? it.y - 24 : it.y + 30, '#' + it.id),
    })),
    vnode: {
      ...r.version,
      orb: orb(svg, r.version.x, T, 14, palettes.idle, { gem: true, grid: 2 }),
      text: txt(r.version.x, T + 34, r.version.label, palettes[r.version.pal].fill),
    },
  }));
  for (const r of rounds) for (const n of r.nodes){
    rect(svg, n.x - 55 - GRID, T - GRID, GRID * 2, palettes.idle.fill);
  }

  // ---- 时间轴滚动条（隐藏原生滚动条后由它充当） ----
  const bar = document.getElementById('tscroll');
  const cur = document.getElementById('tscursor');
  function syncScroll(){
    const tw = bar.clientWidth || 1;
    const cw = Math.max(20, Math.min(1, wrap.clientWidth / W) * tw);
    cur.style.width = cw + 'px';
    cur.style.left = Math.min(tw - cw, (wrap.scrollLeft / W) * tw) + 'px';
  }
  let drag = false, grab = 0;
  bar.addEventListener('pointerdown', e => {
    const cr = cur.getBoundingClientRect();
    grab = (e.clientX >= cr.left && e.clientX <= cr.right) ? e.clientX - cr.left : cr.width / 2;
    drag = true; bar.setPointerCapture(e.pointerId); pan(e);
  });
  function pan(e){
    if (!drag) return;
    const r = bar.getBoundingClientRect();
    wrap.scrollLeft = Math.max(0, Math.min(W - wrap.clientWidth, ((e.clientX - r.left - grab) / r.width) * W));
  }
  bar.addEventListener('pointermove', pan);
  bar.addEventListener('pointerup', () => { drag = false; });
  wrap.addEventListener('scroll', syncScroll);
  syncScroll();

  // ---- 动画 ----
  const paths = rounds.flatMap(r => r.nodes.map(n => n.out));
  const orbs = rounds.flatMap(r => [...r.nodes.map(n => n.orb), r.vnode.orb]);
  const labels = rounds.flatMap(r => [r.labelEl, r.sepEl, ...r.nodes.map(n => n.text), r.vnode.text].filter(Boolean));

  function reset(){
    svg.classList.add('noanim');
    for (const p of paths){
      const len = p.getTotalLength();
      p.style.strokeDasharray = String(len);
      p.style.strokeDashoffset = String(len);
      p.setAttribute('stroke', palettes.idle.lo); // 重置灰
    }
    for (const g of orbs){
      g.classList.remove('pulse'); g.classList.add('hidden');
      if (g.recolor) g.recolor(palettes.idle);
    }
    for (const t of labels) t.style.opacity = '0';
    void svg.getBoundingClientRect();
    svg.classList.remove('noanim');
    trunk.play(); // 主干同步重新生长（波前推进，完成后开始涌动）
  }
  const grow = (p) => { p.style.strokeDashoffset = '0'; };
  const pop = (g, t) => { g.classList.remove('hidden'); if (t) t.style.opacity = '1'; };
  const show = (t) => { if (t) t.style.opacity = '1'; };
  function setState(n, st, pulse){
    n.orb.recolor(palettes[PAL[st]]);
    n.out.setAttribute('stroke', palettes[PAL[st]].fill); // 分支曲线随状态着色（不再是统一亮蓝）
    if (pulse){
      n.orb.classList.add('pulse');
      setTimeout(() => n.orb.classList.remove('pulse'), 400);
    }
  }

  let runId = 0;
  async function play(){
    const id = ++runId;
    const alive = () => id === runId;
    reset();
    await sleep(150); if (!alive()) return;
    for (const r of rounds){
      show(r.labelEl); show(r.sepEl);
      for (const n of r.nodes) grow(n.out);
      await sleep(950); if (!alive()) return;
      for (const n of r.nodes) pop(n.orb, n.text);
      await sleep(500); if (!alive()) return;
      for (const n of r.nodes) if (n.st !== 'READY') setState(n, 'RUNNING');
      await sleep(600); if (!alive()) return;
      for (const n of r.nodes) if (n.st === 'DONE' || n.st === 'REVIEW') setState(n, 'REVIEW');
      await sleep(600); if (!alive()) return;
      for (const n of r.nodes){
        if (n.st === 'DONE') setState(n, 'DONE', true);
        if (n.st === 'FAILED') setState(n, 'FAILED', true);
      }
      await sleep(500); if (!alive()) return;
      const allDone = r.nodes.every(n => n.st === 'DONE');
      r.vnode.orb.recolor(allDone ? palettes.done : palettes.idle);
      pop(r.vnode.orb, r.vnode.text);
      await sleep(500); if (!alive()) return;
    }
  }

  document.getElementById('treplay').addEventListener('click', play);
  play();
})();
