// 主干 Canvas 渲染器（生产版）：整条统一主题色 + 主题色亮化渐变涌动波（零 DOM，rAF 满帧）
// 与 demo（design-preview/components/trunk-canvas.js）的差异：
//   1. 不伪造历史：play(fromX) 只让「新增的那一段」生长；首次加载 play(W) 直接满格
//   2. 主题切换自适应：盯 documentElement 的 style/class/data-theme，accent 变化即重读色板
//   3. scene.versions 可为函数（实时读版本点亮状态）
const hex2rgb = (h) => { const s = h.replace('#', ''); return [0, 2, 4].map((i) => parseInt(s.substr(i, 2), 16)); };
const lerp = (a, b, t) => Math.round(a + (b - a) * t);
const mixC = (c1, c2, t) => [lerp(c1[0], c2[0], t), lerp(c1[1], c2[1], t), lerp(c1[2], c2[2], t)];
const mix = (c1, c2, t) => `rgb(${lerp(c1[0], c2[0], t)},${lerp(c1[1], c2[1], t)},${lerp(c1[2], c2[2], t)})`;
// CSS 变量可能嵌套 var()，getPropertyValue 拿到的是未解析文本——用临时元素读计算色
function cssColor(varName, fallback) {
  const el = document.createElement('i');
  el.style.color = `var(${varName})`;
  el.style.display = 'none';
  document.body.appendChild(el);
  const c = getComputedStyle(el).color;
  el.remove();
  return c || fallback;
}
function toRgb(c) {
  if (c.startsWith('#')) return hex2rgb(c);
  const m = c.match(/(\d+),\s*(\d+),\s*(\d+)/);
  return m ? [+m[1], +m[2], +m[3]] : [59, 130, 246];
}

export function createTrunk(canvas, opts = {}) {
  const T = opts.T || 110;
  const H = opts.height || 220;
  const GRID = opts.GRID || 3;
  const getView = opts.getView || (() => ({ left: 0, width: canvas.width }));
  const WHITE = [255, 255, 255];
  let ACCENT = [59, 130, 246], ACCENT_CSS = '', HI = null, FILL = null, LO = null, SEP = '#8b93a1';
  function refreshColors() {
    ACCENT = toRgb(cssColor('--accent', '#3b82f6')); // 主干=主题色
    ACCENT_CSS = `rgb(${ACCENT[0]},${ACCENT[1]},${ACCENT[2]})`;
    HI = mixC(ACCENT, WHITE, 0.72);   // 波峰=主题色向白亮化 72%
    FILL = mixC(ACCENT, WHITE, 0.28); // 核心=亮化 28%
    LO = ACCENT;                      // 尾迹末端落回主题色
    SEP = cssColor('--muted', '#8b93a1'); // 轮次虚线=次级文字色，深浅主题都有对比度
  }
  refreshColors();
  // 主题切换（main.jsx copyTokens 改写 documentElement inline style / data-theme）→ 重读色板
  const mo = new MutationObserver(refreshColors);
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ['style', 'class', 'data-theme'] });
  const GROW_SPEED = 1.1;   // px/ms 主干生长波前
  const WAVE_SPEED = 0.46;  // px/ms 涌动全速（≈460px/s）
  const STEP = GRID * 2;    // 波格步距=格宽（连续渐变带）
  const TAIL = 19;          // 3 头 + 4 核心 + 12 尾
  let W = 0, rounds = [], scene = {};
  let playStart = 0, lastNow = 0, wave = null, lastWaveEnd = 0, raf = 0;
  const ctx = canvas.getContext('2d');

  function setup(width, rs, sc) {
    W = width; rounds = rs || []; scene = sc || {};
    canvas.width = W; canvas.height = H;
  }
  // 波从可视左缘出发、穿过用户当前可见全段（可视右缘+80）、尾迹走完才消散，800ms 再生；
  // 从不停在某个节点——经过正在工作的 issue 分出点时触发 onPass（节点脉冲）作为「光效经过」反馈
  function spawnWave(left) {
    const v = getView();
    const endX = v.left + v.width + 80;
    const startX = Math.max(0, Math.min(left - 30, endX - 120));
    return { x: startX, age: 0, endX, hit: new Set() };
  }
  function frame(now) {
    // 挂起：空画布或整树被隐藏（display:none）时不再排帧，等下一次 play()/start() 恢复
    if (!W || !canvas.clientWidth) { raf = 0; return; }
    const dt = Math.min(50, now - lastNow || 16); lastNow = now;
    const v = getView();
    const pad = 80;
    const x0 = Math.max(0, v.left - pad), x1 = Math.min(W, v.left + v.width + pad);
    const grownX = playStart ? (now - playStart) * GROW_SPEED : W;
    const gx = Math.min(x1, grownX);
    ctx.clearRect(0, 0, W, H); // 全清防滚动残影；只画可视区
    // 轮次分隔虚线：在主干之前画（下层），不再用 SVG line 盖住主干
    ctx.fillStyle = SEP;
    for (const r of rounds) {
      const rx = Math.round(r.x0 / GRID) * GRID;
      if (r.x0 <= 40 || rx < x0 || rx > x1) continue;
      for (let y = 26; y < Math.min(196, H); y += 7) ctx.fillRect(rx, y, GRID, 3);
    }
    const seg = (color, sx, ex) => {
      const a = Math.max(x0, sx), b = Math.min(gx, ex);
      if (b > a) { ctx.fillStyle = color; ctx.fillRect(a, T - 6, b - a, 12); }
    };
    seg(ACCENT_CSS, x0, gx); // 主干整段主题色，一次 fillRect 完全覆盖
    // 波：生长完成后循环
    if (grownX >= W) {
      if (!wave && now - lastWaveEnd > 800) wave = spawnWave(v.left);
    } else wave = null;
    if (wave) {
      wave.age += dt;
      const targetX = wave.endX;
      const ramp = Math.min(1, wave.age / 120);           // 起步 120ms 加速
      let speed = WAVE_SPEED * ramp;
      if (targetX - wave.x < 60) speed *= 0.6;            // 可见段尾减速
      wave.x += speed * dt;
      // 经过正在工作的 issue 分出点：节点脉冲一次（波不停，继续走）
      if (scene.runners && scene.onPass) {
        for (const r of scene.runners()) {
          if (!wave.hit.has(r.key) && wave.x >= r.x) { wave.hit.add(r.key); scene.onPass(r.key); }
        }
      }
      for (let i = 0; i < TAIL; i++) {
        const x = Math.round((wave.x - i * STEP) / GRID) * GRID;
        if (x < x0 || x > x1) continue;
        let color, alpha;
        if (i < 3) { color = mix(HI, HI, 0); alpha = 1 - i * 0.08; }        // 波峰：主题色最亮档
        else if (i < 7) { color = mix(HI, FILL, (i - 3) / 4); alpha = 0.95; } // 核心：最亮→亮化主题色
        else { const t = (i - 7) / 12; color = mix(FILL, LO, t); alpha = 0.9 * (1 - t); } // 尾迹：亮化→主题色渐隐
        ctx.globalAlpha = alpha;
        ctx.fillStyle = color;
        ctx.fillRect(x, T - 6, STEP, 12);
      }
      ctx.globalAlpha = 1;
      if (wave.x - TAIL * STEP > wave.endX) {             // 尾迹全部走出可见段：消散
        wave = null; lastWaveEnd = now;
      }
    }
    raf = requestAnimationFrame(frame);
  }
  return {
    setup,
    // fromX：生长起点。新增段落传旧宽度（只长新的一段）；首次加载传 W（直接满格，不伪造历史）
    play(fromX = 0) { playStart = performance.now() - fromX / GROW_SPEED; wave = null; this.start(); },
    /* 空仓：清空主干（宽度基准归零，下次有 issue 从零长起） */
    clear() { W = 0; rounds = []; scene = {}; wave = null; playStart = 0; lastWaveEnd = 0; ctx.clearRect(0, 0, canvas.width, canvas.height); },
    stop() { cancelAnimationFrame(raf); raf = 0; mo.disconnect(); },
    start() { if (!raf) { lastNow = performance.now(); raf = requestAnimationFrame(frame); } },
    refreshColors,
  };
}
