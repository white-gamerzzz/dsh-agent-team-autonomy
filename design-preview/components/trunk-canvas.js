// 主干 Canvas 渲染器：整条统一主题色 + 主题色亮化渐变涌动波（零 DOM，rAF 满帧）
// 主干 = --accent 主题色，从头到尾完全覆盖（生长波前从左到右推进，完成后整段常亮）
// 涌动波：继承主题色、向白色亮化（波头最亮→核心→主题色尾迹渐隐），无纯白、无主题外颜色
//   从「上一已亮版本节点 / 可视左端前一轮」生成，涌向当前生长前沿（最右 RUNNING 分出点），
//   到达即消散并回调 onArrive（节点脉冲）；无 RUNNING 时退化为全域循环
(() => {
  window.CS = window.CS || {};
  const hex2rgb = (h) => { const s = h.replace('#', ''); return [0, 2, 4].map(i => parseInt(s.substr(i, 2), 16)); };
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

  CS.createTrunk = function (canvas, opts) {
    const T = opts.T || 110;
    const H = opts.height || 220;
    const GRID = opts.GRID || 3;
    const getView = opts.getView || (() => ({ left: 0, width: canvas.width }));
    const ACCENT = toRgb(cssColor('--accent', '#3b82f6')); // 主干=主题色
    const ACCENT_CSS = `rgb(${ACCENT[0]},${ACCENT[1]},${ACCENT[2]})`;
    const WHITE = [255, 255, 255];
    const HI = mixC(ACCENT, WHITE, 0.72);   // 波峰=主题色向白亮化 72%
    const FILL = mixC(ACCENT, WHITE, 0.28); // 核心=亮化 28%
    const LO = ACCENT;                      // 尾迹末端落回主题色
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
    // 可视左端所在轮的再前一轮 x0（波不无缘无故从屏外很远跑来）
    function viewPrevRoundX(left) {
      let ri = 0;
      for (let i = 0; i < rounds.length; i++) if (left >= rounds[i].x0) ri = i;
      const prev = rounds[ri - 1];
      return prev ? prev.x0 : 0;
    }
    // 上一已亮版本节点 x（不超过前沿）
    function prevVersionX(limit) {
      const vs = (scene.versions || []).filter(v => v.lit && v.x < limit);
      return vs.length ? Math.max(...vs.map(v => v.x)) : 0;
    }
    function spawnWave(left) {
      const f = scene.frontier ? scene.frontier() : null;
      const targetX = f ? f.x : W;
      // 起点取「上一已亮版本节点」与「可视前一轮」的较小者：波从视野左缘附近出发，
      // 穿越整个可视区奔向生长前沿——保证波在屏内可观赏，而不是在屏外短程送达
      const startX = Math.min(prevVersionX(targetX), viewPrevRoundX(left));
      return { x: Math.max(0, Math.min(startX, targetX - 120)), age: 0, targeted: !!f };
    }
    function frame(now) {
      const dt = Math.min(50, now - lastNow || 16); lastNow = now;
      const v = getView();
      const pad = 80;
      const x0 = Math.max(0, v.left - pad), x1 = Math.min(W, v.left + v.width + pad);
      const grownX = playStart ? (now - playStart) * GROW_SPEED : W;
      const gx = Math.min(x1, grownX);
      ctx.clearRect(0, 0, W, H); // 全清防滚动残影；只画可视区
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
        const f = scene.frontier ? scene.frontier() : null;
        const targetX = wave.targeted && f ? f.x : W;
        const ramp = Math.min(1, wave.age / 120);           // 起步 120ms 加速
        let speed = WAVE_SPEED * ramp;
        if (targetX - wave.x < 60) speed *= 0.6;            // 前沿 60px 内减速「送达」
        wave.x += speed * dt;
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
        if (wave.targeted && f && wave.x >= f.x) {          // 到达生长前沿：消散 + 节点脉冲
          wave = null; lastWaveEnd = now;
          if (scene.onArrive) scene.onArrive();
        } else if (wave.x - TAIL * STEP > W) {              // 全域循环：涌出主干尾部
          wave = null; lastWaveEnd = now;
        }
      }
      raf = requestAnimationFrame(frame);
    }
    return {
      setup,
      play() { playStart = performance.now(); wave = null; },
      stop() { cancelAnimationFrame(raf); },
      start() { if (!raf) { lastNow = performance.now(); raf = requestAnimationFrame(frame); } },
    };
  };
})();
