// 像素时间轴 = 进度条 + 画布滚动条一体化（画布原生滚动条隐藏，拖这里平移）
// 进度填充 = 实际完成 issue 比例：前面的轮做完即覆盖，当前轮按完成比例部分覆盖（连续推进）。
// 游标 = 固定宽度小滑块（播放头）：位置 = 滚动进度；拖动游标/点击条任意处平移画布。
// 版本节点仍可点击 → onPickRound(roundIndex)（选轮+跳该轮）。
export function createTimeline(el, opts = {}) {
  const onScroll = opts.onScroll || (() => undefined);
  const onPickRound = opts.onPickRound || (() => undefined);
  el.classList.add('pxtl');
  el.innerHTML = '<div class="pxbar"><div class="pxfill"></div><div class="pxnodes"></div><div class="pxcursor"></div></div><div class="pxread"></div>';
  const bar = el.querySelector('.pxbar');
  const fill = el.querySelector('.pxfill');
  const nodesEl = el.querySelector('.pxnodes');
  const cursor = el.querySelector('.pxcursor');
  const read = el.querySelector('.pxread');
  let rounds = [];
  let view = { scrollLeft: 0, clientWidth: 1, scrollWidth: 1 };
  let dragging = false;
  let downX = 0, startLeft = 0;
  const CW = 12; // 游标固定宽

  // v = {scrollLeft, clientWidth, scrollWidth}（画布实际滚动状态）；无参则用上次状态重算
  function sync(v) {
    if (v) view = v;
    const trackW = bar.clientWidth || 1;
    // 游标与滚动共用同一套线性映射：left = progress*(trackW-CW)，拖动/回写不会打架
    const maxScroll = Math.max(0, view.scrollWidth - view.clientWidth);
    const progress = maxScroll > 0 ? Math.min(1, view.scrollLeft / maxScroll) : 0;
    cursor.style.width = CW + 'px';
    if (!dragging) cursor.style.left = Math.max(0, Math.min(trackW - CW, progress * (trackW - CW))) + 'px';
    if (rounds.length) {
      const cx = view.scrollLeft + view.clientWidth / 2;
      let r = rounds[0];
      for (const rr of rounds) if (cx >= rr.x0) r = rr;
      const doneAll = rounds.reduce((s, rr) => s + rr.done, 0);
      const totalAll = rounds.reduce((s, rr) => s + rr.total, 0);
      read.textContent = `第 ${r.index + 1}/${rounds.length} 轮 · 总完成 ${doneAll}/${totalAll}`;
    } else read.textContent = '暂无轮次';
  }
  // 拖动：游标直接跟鼠标（startLeft+dx），画布按同一线性映射平移（游标走全程=滚动走全程）
  function dragTo(clientX) {
    const trackW = bar.clientWidth || 1;
    const maxScroll = Math.max(0, view.scrollWidth - view.clientWidth);
    const left = Math.max(0, Math.min(trackW - CW, startLeft + (clientX - downX)));
    cursor.style.left = left + 'px';
    onScroll(maxScroll * (left / Math.max(1, trackW - CW)));
  }
  bar.addEventListener('pointerdown', (e) => {
    if (!rounds.length) return; // 没有轮次时不可拖
    if (e.target.closest('.pxnode')) return; // 版本节点的点击走它自己的 click
    e.preventDefault();
    downX = e.clientX;
    startLeft = parseFloat(cursor.style.left) || 0;
    const cr = cursor.getBoundingClientRect();
    if (e.clientX < cr.left || e.clientX > cr.right) {
      // 点击游标外：游标中心先跳到点击处，再以它为拖动基准
      const rect = bar.getBoundingClientRect();
      const trackW = bar.clientWidth || 1;
      startLeft = Math.max(0, Math.min(trackW - CW, e.clientX - rect.left - CW / 2));
      cursor.style.left = startLeft + 'px';
      const maxScroll = Math.max(0, view.scrollWidth - view.clientWidth);
      onScroll(maxScroll * (startLeft / Math.max(1, trackW - CW)));
    }
    dragging = true;
    bar.setPointerCapture(e.pointerId);
  });
  bar.addEventListener('pointermove', (e) => { if (dragging) dragTo(e.clientX); });
  bar.addEventListener('pointerup', () => { dragging = false; sync(); });
  bar.addEventListener('pointercancel', () => { dragging = false; sync(); });

  // rs = buildRounds 的产物（与生长树同源）
  function update(rs) {
    rounds = rs;
    el.classList.toggle('empty', !rs.length); // 无轮次：条与游标整体隐藏，只剩「暂无轮次」
    const totalAll = rs.reduce((s, r) => s + r.total, 0);
    const doneAll = rs.reduce((s, r) => s + r.done, 0);
    fill.style.width = (totalAll ? (doneAll / totalAll) * 100 : 0) + '%';
    nodesEl.replaceChildren();
    const W = rs.length ? rs[rs.length - 1].x1 + 40 : 1; // 与生长树同坐标系
    for (const r of rs) {
      const n = document.createElement('span');
      n.className = 'pxnode' + (r.version.done ? ' done' : '');
      n.style.left = ((r.version.x / W) * 100) + '%';
      const b = document.createElement('b');
      b.textContent = r.version.label;
      n.appendChild(b);
      n.addEventListener('click', () => onPickRound(r.index));
      nodesEl.appendChild(n);
    }
    sync();
  }
  return { update, sync };
}
