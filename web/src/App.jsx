import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@heroui/react/button';
import { Chip } from '@heroui/react/chip';
import { Card } from '@heroui/react/card';
import { Input } from '@heroui/react/input';
import { SearchField } from '@heroui/react/search-field';
import { Tooltip } from '@heroui/react/tooltip';
import { Modal } from '@heroui/react/modal';
import { Switch } from '@heroui/react/switch';

const SID = () => (window.__STUDIO__ && window.__STUDIO__.sid) || '';
const DIR = () => (window.__STUDIO__ && window.__STUDIO__.dir) || '';

async function api(path, body) {
  const q = 'sid=' + encodeURIComponent(SID()) + '&dir=' + encodeURIComponent(DIR());
  const r = await fetch(path + (path.includes('?') ? '&' : '?') + q, body
    ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
    : { method: 'GET' });
  let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
  if (!r.ok) throw new Error((j && j.error) || ('HTTP ' + r.status));
  return j;
}

const tagOf = (s) => (s === 'DONE' ? 'done'
  : s === 'REVIEW' ? 'review'
  : (s === 'FAILED' || s === 'BLOCKED' || s === 'CANCELLED') ? 'fail'
  : (s === 'RUNNING' || s === 'READY') ? 'run' : '');

/* 主题已交还宿主：颜色/深浅色全部走 studio.css 的 --dsw-alias 令牌 +
   main.jsx 的 syncTheme 跟随，不再有面板自绘背景/玻璃/渐变。 */

// ---- 工作状态图 ----
function Graph({ issues }) {
  const boxRef = useRef(null);
  return (
    <div className="graph" ref={boxRef}>
      <GraphSvg boxRef={boxRef} issues={issues} />
    </div>
  );
}
function GraphSvg({ boxRef, issues }) {
  const [W, setW] = useState(520);
  useEffect(() => {
    const read = () => { if (boxRef.current) setW(Math.max(boxRef.current.clientWidth || 520, 320)); };
    read();
    window.addEventListener('resize', read);
    return () => window.removeEventListener('resize', read);
  }, [boxRef]);
  const H = 178;
  const repos = [];
  for (const it of issues) {
    const name = String(it.repoName || (it.__dir ? it.__dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : '')) || '(未归属)';
    let g = repos.find((r) => r.name === name);
    if (!g) { g = { name, issues: [] }; repos.push(g); }
    g.issues.push(it);
  }
  if (!repos.length) return <svg viewBox={'0 0 ' + W + ' ' + H} width="100%" height={H}><text x="14" y={H / 2} className="nsub">还没有 issue，备单后出现在这里</text></svg>;
  const rootX = 40, regX = Math.min(170, W * 0.34), issX = Math.max(regX + 130, W - 120);
  const rootY = H / 2, topPad = 20, band = H / repos.length;
  const line = (x1, y1, x2, y2) => <path key={'l' + x1 + y1 + x2 + y2} d={'M' + x1 + ' ' + y1 + ' C' + ((x1 + x2) / 2) + ' ' + y1 + ' ' + ((x1 + x2) / 2) + ' ' + y2 + ' ' + x2 + ' ' + y2} className="edge" />;
  const nodes = [];
  const edges = [];
  const circles = [];
  const texts = [];
  circles.push(<circle key="root" cx={rootX} cy={rootY} r={12} className="node root" />);
  texts.push(<text key="roott" x={rootX} y={rootY - 19} className="nlabel" textAnchor="middle">workspace</text>);
  texts.push(<text key="roots" x={rootX} y={rootY + 25} className="nsub" textAnchor="middle">{issues.length + ' issue'}</text>);
  repos.forEach((g, i) => {
    const ris = g.issues;
    const ry = topPad + ((H - topPad * 2) / repos.length) * (i + 0.5);
    edges.push(line(rootX + 12, rootY, regX - 9, ry));
    const running = ris.some((x) => x.status === 'RUNNING');
    circles.push(<circle key={'r' + g.name} cx={regX} cy={ry} r={9} className={'node reg' + (running ? ' run' : '')} />);
    texts.push(<text key={'rt' + g.name} x={regX} y={ry - 16} className="nlabel" textAnchor="middle">{g.name}</text>);
    texts.push(<text key={'rs' + g.name} x={regX} y={ry + 22} className="nsub" textAnchor="middle">{ris.length + ' 个 issue'}</text>);
    const span = Math.min(band * 0.82, Math.max(ris.length - 1, 1) * 26);
    ris.forEach((it, k) => {
      const iy = ris.length === 1 ? ry : ry - span / 2 + (span / (ris.length - 1)) * k;
      edges.push(line(regX + 9, ry, issX - 6, iy));
      circles.push(<circle key={'i' + it.id} cx={issX} cy={iy} r={5.5} className={'node iss ' + tagOf(it.status)} />);
      texts.push(<text key={'it' + it.id} x={issX - 12.5} y={iy + 3.5} className="nlabel" textAnchor="end">{'#' + it.id}</text>);
    });
  });
  return <svg viewBox={'0 0 ' + W + ' ' + H} width="100%" height={H}>{edges}{circles}{texts}</svg>;
}

const RAIL = [
  { id: 'rRegion', icon: '▤', title: '折叠 / 展开左栏', nav: true },
];
const RAIL_BOT = [
  { id: 'rSrc', icon: '⇄', title: '数据源' },
  { id: 'rRefresh', icon: '⟳', title: '刷新' },
];

/* BH 双面板模式：?view=repos 只渲染仓库列表；?view=monitor 只渲染监控。
   两个 iframe 同源共享 localStorage，选中的 issue 互相跟随。 */
const VIEW = typeof window !== 'undefined' ? (new URLSearchParams(window.location.search).get('view') || '') : '';
const SOLO_REPOS = VIEW === 'repos';
const SOLO_MONITOR = VIEW === 'monitor';

export default function App({ boot }) {
  const [snap, setSnap] = useState(null);
  const [sel, setSel] = useState(() => { try { return localStorage.getItem('cs.sel') || undefined; } catch { return undefined; } });
  const [repo, setRepo] = useState(() => { try { return localStorage.getItem('cs.repo') || ''; } catch { return ''; } });
  const [expanded, setExpanded] = useState({});
  const [q, setQ] = useState('');
  /* 窄面板（DSH 右栏）默认分体：一次只显示一个窗格，rail 的窗格按钮切换 */
  const [sideCollapsed, setSideCollapsed] = useState(false);
  const [srcOpen, setSrcOpen] = useState(false);
  const [ghOpen, setGhOpen] = useState(false);
  const [toastMsg, setToastMsg] = useState(null);
  const [loadErr, setLoadErr] = useState(null);
  const lastErrRef = useRef(null);

  const toast = useCallback((msg, bad) => {
    setToastMsg({ msg, bad });
    clearTimeout(toast._t);
    toast._t = setTimeout(() => setToastMsg(null), 2600);
  }, []);

  const load = useCallback(async () => {
    try { setSnap(await api('/code-studio/api/state')); setLoadErr(null); }
    catch (e) { const m = String((e && e.message) || e); setLoadErr(m); if (m !== lastErrRef.current) toast('读取失败：' + m, true); lastErrRef.current = m; }
  }, [toast]);

  useEffect(() => { load(); const t = setInterval(load, 6000); return () => clearInterval(t); }, [load]);

  /* 双面板跟随：仓库列表面板选中 issue/仓库 → 监控面板跟着切（storage 事件只在另一个文档触发） */
  useEffect(() => {
    if (!SOLO_MONITOR && !SOLO_REPOS) return () => undefined;
    const on = (e) => {
      if (e.key === 'cs.sel' && e.newValue) setSel(e.newValue);
      if (e.key === 'cs.repo') setRepo(e.newValue || '');
    };
    window.addEventListener('storage', on);
    return () => window.removeEventListener('storage', on);
  }, []);

  const pickSel = (id) => {
    setSel(id);
    try { localStorage.setItem('cs.sel', String(id)); } catch { /* 无痕模式忽略 */ }
  };

  /* 仓库列表 → 监控：写 cs.repo（+ 首个 issue 进 cs.sel），再让宿主打开监控面板 */
  const pickRepo = (dir, firstId) => {
    setRepo(dir || '');
    try { localStorage.setItem('cs.repo', dir || ''); } catch { /* 无痕模式忽略 */ }
    if (firstId) pickSel(firstId);
    try { if (window.parent && window.parent !== window) window.parent.postMessage({ type: 'cs-open-monitor' }, '*'); } catch { /* 跨域忽略 */ }
  };

  const act = useCallback(async (op, extra) => {
    try {
      const r = await api('/code-studio/api/action', Object.assign({ op }, extra || {}));
      if (r && r.text) toast(r.text, r.ok === false);
      await load();
      return r;
    } catch (e) { toast(e.message, true); return { ok: false, error: e.message }; }
  }, [load, toast]);

  const issues = (snap && snap.issues) || [];
  const repos = (snap && snap.repos) || [];
  const workspaces = (snap && snap.workspaces) || [];

  const repoKey = (it) => String(it.repoName || (it.__dir ? it.__dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : '')) || '(未归属)';

  const groups = useMemo(() => {
    const byRepo = new Map();
    for (const it of issues) {
      const name = repoKey(it);
      if (!byRepo.has(name)) byRepo.set(name, []);
      byRepo.get(name).push(it);
    }
    let gs = [...byRepo.keys()].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')).map((name) => ({ name, issues: byRepo.get(name) }));
    const qq = String(q || '').trim().toLowerCase();
    if (qq) {
      const m = (s) => String(s == null ? '' : s).toLowerCase().includes(qq);
      gs = gs.map((g) => ({ ...g, issues: g.issues.filter((i) => m(i.title) || m(i.id) || m(g.name)) }))
             .filter((g) => g.issues.length || m(g.name));
    }
    return gs;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [issues, q]);

  /* 监控面板只看选中仓库（BH 双面板模式）；没选仓库就看全部 */
  const monIssues = SOLO_MONITOR && repo ? issues.filter((i) => i.__dir === repo) : issues;
  const repoMeta = repo ? repos.find((r) => r.dir === repo) : undefined;

  const cRun = monIssues.filter((i) => i.status === 'RUNNING').length;
  const cReview = monIssues.filter((i) => i.status === 'REVIEW').length;
  const cDone = monIssues.filter((i) => i.status === 'DONE').length;
  const cFail = monIssues.filter((i) => ['FAILED', 'BLOCKED', 'CANCELLED'].includes(i.status)).length;
  const cQueue = monIssues.filter((i) => !i.status || i.status === 'READY' || i.status === 'PENDING').length;
  const gh = (repo && snap && snap.githubByRepo && snap.githubByRepo[repo]) || (snap && snap.github) || {};
  const srcName = gh.enabled ? 'GitHub' : (snap && snap.watch && snap.watch.enabled ? '收件箱' : '本地');

  const selIssue = issues.find((i) => String(i.id) === sel);

  const railClick = (id) => {
    if (id === 'rRegion') { setSideCollapsed((v) => !v); return; }
    if (id === 'rSrc') { setSrcOpen((v) => !v); return; }
    if (id === 'rRefresh') { act('scan'); return; }
  };
  const railOn = (id) => (id === 'rRegion' ? !sideCollapsed : id === 'rSrc' ? srcOpen : false);

  const watchOn = !!(snap && snap.watch && snap.watch.enabled);

  return (
    <div className={'app' + (sideCollapsed ? ' side-collapsed' : '') + (SOLO_REPOS ? ' solo-repos' : '') + (SOLO_MONITOR ? ' solo-monitor' : '')}>
      {!SOLO_REPOS && !SOLO_MONITOR && (
      <aside className="rail">
        <div className="brand" title="代码总编工作室">
          <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8.5 7.5 4.5 12l4 4.5M15.5 7.5 19.5 12l-4 4.5" />
          </svg>
        </div>
        <nav className="railnav">
          {RAIL.map((r) => (
            <Tooltip key={r.id} content={r.title}>
              <Button isIconOnly variant="light" className={'rbtn' + (railOn(r.id) ? ' on' : '')} onPress={() => railClick(r.id)}>
                <i>{r.icon}</i>
              </Button>
            </Tooltip>
          ))}
        </nav>
        <div className="railbot">
          {RAIL_BOT.map((r) => (
            <Tooltip key={r.id} content={r.title}>
              <Button isIconOnly variant="light" className={'rbtn' + (railOn(r.id) ? ' on' : '')} onPress={() => railClick(r.id)}>
                <i>{r.icon}</i>
              </Button>
            </Tooltip>
          ))}
        </div>
      </aside>
      )}

      <div className="main">
        {!SOLO_REPOS && (
        <header className="top">
          <div className="ttl">
            <span className="dot" />
            <div className="ttlwrap">
              <h1>工作室</h1>
              <span className="sub2">代码总编 · 按仓库派单</span>
            </div>
            <Chip size="sm" variant="flat" className="pill">{issues.length + ' 个 issue'}</Chip>
          </div>
        </header>
        )}

        {loadErr && <div className="errbanner">读取失败：{loadErr}</div>}

        {srcOpen && (
          <section className="src" id="srcbar">
            <Button size="sm" variant="flat" className={'chip' + (watchOn ? ' on' : '')} onPress={() => act(watchOn ? 'watchOff' : 'watchOn')}>
              监听 <b>{watchOn ? '开' : '关'}</b>
            </Button>
          </section>
        )}

        {SOLO_REPOS ? (
          <ReposView repos={repos} workspaces={workspaces} act={act} toast={toast} issues={issues} onOpen={pickRepo} selRepo={repo} />
        ) : (
        <main className="grid">
          {!SOLO_MONITOR && (
          <aside className="col left">
            <SearchField className="search" aria-label="搜索" value={q} onChange={setQ}>
              <SearchField.Group>
                <SearchField.SearchIcon />
                <SearchField.Input placeholder="搜索 issue / 仓库" />
              </SearchField.Group>
            </SearchField>
            <div className="secttl">仓库 <Chip size="sm" variant="flat" className="pill sm">{groups.length}</Chip></div>
            <div className="tree">
              {!groups.length && <div className="empty">还没有 issue（备单后出现在这里）</div>}
              {groups.map((g) => {
                const key = g.orphan ? '\u0000orphan' : g.name;
                const running = g.issues.some((i) => i.status === 'RUNNING');
                const open = key in expanded ? !!expanded[key] : running;
                return (
                  <div key={key}>
                    <div className={'tgroup-head' + (open ? ' open' : '') + (running ? ' running' : '')}
                         onClick={() => { setExpanded((e) => ({ ...e, [key]: !open })); if (!open && g.issues[0]) pickSel(String(g.issues[0].id)); }}>
                      <span className="caret">{open ? '▾' : '▸'}</span>
                      {running && <span className="rdot" />}
                      <span className="tname">{g.name}</span>
                      <b className="tcount">{g.issues.length}</b>
                    </div>
                    {open && (
                      <div className="tgroup-kids">
                        {!g.issues.length && <div className="empty sm">这个仓库还没有 issue</div>}
                        {g.issues.map((it) => {
                          const id = String(it.id);
                          return (
                            <div key={id} className={'issrow' + (id === sel ? ' sel' : '')} data-st={tagOf(it.status)} onClick={() => pickSel(id)}>
                              <span className="iav"><i>{'#' + id}</i></span>
                              <div className="imid">
                                <div className="ittl">{it.title || it.body || '(untitled)'}</div>
                                <div className="isub"><span className="ist">{it.status || '待派'}</span>{Array.isArray(it.tags) && it.tags.length > 0 && <span className="ireg">{'· ' + it.tags.join(',')}</span>}</div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </aside>
          )}

          <section className="col right">
            {SOLO_MONITOR && (
              <div className="monrepo">
                <span className="tname">{repoMeta ? repoMeta.name : (repo ? repo.split(/[\\/]/).pop() : '全部仓库')}</span>
                {repoMeta && <Button size="sm" variant="light" className="gh-gear" aria-label={`${repoMeta.name} GitHub 设置`} title="GitHub 设置" onPress={() => setGhOpen(true)}>⚙</Button>}
                {repo && <Button size="sm" variant="light" onPress={() => pickRepo('')}>看全部</Button>}
              </div>
            )}
            <section className="mon">
              <Mc b={cRun} label="进行中" /><Mc b={cReview} label="待合并" /><Mc b={cQueue} label="待派" /><Mc b={cDone} label="已完成" />
              <Mc b={cFail} label="异常" /><Mc b={groups.length} label="仓库" /><Mc b={srcName} label="数据源" />
            </section>
            {SOLO_MONITOR && (
              <div className="tree">
                {!monIssues.length && <div className="empty">这个仓库还没有 issue</div>}
                {monIssues.map((it) => {
                  const id = String(it.id);
                  return (
                    <div key={id} className={'issrow' + (id === sel ? ' sel' : '')} data-st={tagOf(it.status)} onClick={() => pickSel(id)}>
                      <span className="iav"><i>{'#' + id}</i></span>
                      <div className="imid">
                        <div className="ittl">{it.title || it.body || '(untitled)'}</div>
                        <div className="isub"><span className="ist">{it.status || '待派'}</span>{Array.isArray(it.tags) && it.tags.length > 0 && <span className="ireg">{'· ' + it.tags.join(',')}</span>}</div>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}
            <div className="secttl">工作状态
              <span className="legend"><i className="d" />完成 <i className="v" />待合并 <i className="r" />进行 <i className="f" />失败</span>
            </div>
            <Graph issues={monIssues} />
            <div className="secttl">报告
              <span className="acts">
                <Button size="sm" color="success" isDisabled={!(selIssue && selIssue.status === 'REVIEW')} onPress={() => sel && act('merge', { id: sel, dir: selIssue.__dir })}>合并</Button>
                <Button size="sm" variant="flat" isDisabled={!(selIssue && selIssue.status === 'RUNNING')} onPress={() => sel && act('cancel', { id: sel, dir: selIssue.__dir })}>中止</Button>
              </span>
            </div>
            <Report issue={selIssue} />
          </section>
        </main>
        )}
      </div>

      {SOLO_MONITOR && repoMeta && ghOpen && (
        <GithubSettings key={repo} repoDir={repo} repoName={repoMeta.name} gh={gh} act={act} onClose={() => setGhOpen(false)} />
      )}
      {toastMsg && <div className={'toast show' + (toastMsg.bad ? ' bad' : '')}>{toastMsg.msg}</div>}
    </div>
  );
}
function Mc({ b, label }) {
  return <Card className="mcard" shadow="none"><b>{b}</b><span>{label}</span></Card>;
}

/* BH 左侧「仓库列表」面板：授权工作区 → 仓库行（名+简介+状态条）；点行 → 右侧监控面板自动切换 */
function ReposView({ repos, workspaces, act, toast, issues, onOpen, selRepo }) {
  const [v, setV] = useState('');
  const metaOf = (its) => {
    const n = its.length;
    const c = (s) => its.filter((i) => i.status === s).length;
    let m = n + ' 单';
    if (c('RUNNING')) m += ' · 进行' + c('RUNNING');
    if (c('REVIEW')) m += ' · 待合' + c('REVIEW');
    if (c('DONE')) m += ' · 完' + c('DONE');
    if (c('FAILED')) m += ' · 败' + c('FAILED');
    return m;
  };
  /* 仓库状态灯：按最需要关注的单子定色 running > review > failed > done > idle */
  const stOf = (its) => {
    const c = (s) => its.filter((i) => i.status === s).length;
    if (c('RUNNING')) return 'running';
    if (c('REVIEW')) return 'review';
    if (c('FAILED')) return 'failed';
    if (c('DONE') && c('DONE') === its.length) return 'done';
    return 'idle';
  };
  return (
    <main className="wsview">
      <div className="secttl">仓库 <Chip size="sm" variant="flat" className="pill sm">{repos.length}</Chip></div>
      <div className="wsadd">
        <Input size="sm" className="input" placeholder="粘贴工作区绝对路径授权，如 D:\code" value={v} onChange={(e) => setV(e.target.value)} />
        <Button size="sm" color="primary" variant="flat" onPress={() => { const s = v.trim(); if (!s) return toast('填工作区绝对路径', true); setV(''); act('authorize', { wsDir: s }); }}>授权</Button>
      </div>
      <div className="wslist2">
        {repos.map((r) => {
          const its = issues.filter((i) => i.__dir === r.dir);
          const active = selRepo === r.dir;
          return (
            <div key={r.dir} data-st={stOf(its)} className={'wsitem' + (active ? ' active' : '')} onClick={() => onOpen(r.dir, its.length ? String(its[0].id) : undefined)}>
              <div className="wshd">
                <span className="wsname">{r.name}</span>
                <span className="wsmeta">{metaOf(its)}</span>
              </div>
              <div className="wsdesc">{r.desc || '—'}</div>
            </div>
          );
        })}
        {!repos.length && <div className="empty">还没有仓库。粘贴一个工作区绝对路径授权，或让 bot 调 code_studio authorize。</div>}
      </div>
      {workspaces.length > 0 && (
        <>
          <div className="secttl">已授权工作区</div>
          <div className="wslist">
            {workspaces.map((w) => (
              <div key={w} className="wsrow">
                <span className="wsdir">{w}</span>
                <Button size="sm" variant="light" onPress={() => act('unauthorize', { wsDir: w })}>移除</Button>
              </div>
            ))}
          </div>
        </>
      )}
    </main>
  );
}

function GithubSettings({ repoDir, repoName, gh, act, onClose }) {
  const [slug, setSlug] = useState(gh.repo || '');
  const [enabled, setEnabled] = useState(!!gh.enabled);
  const [autoMerge, setAutoMerge] = useState(!!gh.autoMerge);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState(null);
  const busyRef = useRef(false);
  const patRef = useRef(null);
  const run = async (op, extra = {}) => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(op);
    setNotice(null);
    try {
      const result = await act(op, { ...extra, repoDir });
      const text = result?.error || result?.text || (result?.ok === false ? '操作失败。' : '操作完成。');
      setNotice({ bad: result?.ok === false, text });
      return result;
    } finally {
      busyRef.current = false;
      setBusy('');
    }
  };
  const saveConfig = async (patch) => {
    const result = await run('github', patch);
    if (result?.ok) {
      if (patch.repo !== undefined) setSlug(patch.repo);
      if (patch.enabled !== undefined) setEnabled(patch.enabled);
      if (patch.autoMerge !== undefined) setAutoMerge(patch.autoMerge);
    }
  };
  return (
    <Modal.Root isOpen onOpenChange={(open) => { if (!open && !busyRef.current) onClose(); }}>
      <Modal.Backdrop className="gh-modal-backdrop" isDismissable={!busy} isKeyboardDismissDisabled={!!busy}>
        <Modal.Container className="gh-modal-container">
          <Modal.Dialog className="gh-dialog" aria-label={`${repoName} GitHub 设置`}>
            <Modal.Header className="gh-dialog-head">
              <Modal.Heading>GitHub 设置 · {repoName}</Modal.Heading>
              <Modal.CloseTrigger aria-label="关闭 GitHub 设置" isDisabled={!!busy}>×</Modal.CloseTrigger>
            </Modal.Header>
            <Modal.Body className="gh-dialog-body">
              <div className="gh-status" role="status">
                <b>{gh.repo ? `已绑定 ${gh.repo}` : '未绑定 GitHub'}</b>
                <span>{gh.enabled ? '自动同步已开' : '自动同步已关'} · {gh.hasToken ? 'PAT 已保存' : 'PAT 未设置'} · autoMerge {gh.autoMerge ? '已开' : '关'}</span>
              </div>
              <div className="gh-field">
                <label htmlFor="gh-repo-slug">仓库（owner/repo）</label>
                <div className="gh-inline">
                  <Input id="gh-repo-slug" autoFocus size="sm" className="input" placeholder="owner/repo" value={slug} isDisabled={!!busy} onChange={(e) => setSlug(e.target.value)} />
                  <Button size="sm" variant="flat" isDisabled={!!busy || !slug.trim()} onPress={() => saveConfig({ repo: slug.trim() })}>绑定</Button>
                </div>
              </div>
              <div className="gh-setting">
                <div><b>自动同步</b><span>后台轮询不影响手动同步</span></div>
                <Switch aria-label="自动同步" isSelected={enabled} isDisabled={!!busy} onChange={(value) => saveConfig({ enabled: value })}>
                  <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
                </Switch>
              </div>
              <div className="gh-setting">
                <div><b>autoMerge</b><span>默认关闭；仍需 automerge 标签、独立审查与 CI 通过。</span></div>
                <Switch aria-label="autoMerge" isSelected={autoMerge} isDisabled={!!busy} onChange={(value) => saveConfig({ autoMerge: value })}>
                  <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
                </Switch>
              </div>
              <div className="gh-field">
                <label htmlFor="gh-pat">GitHub PAT（{gh.hasToken ? '已保存' : '未保存'}）</label>
                <div className="gh-inline">
                  <Input id="gh-pat" ref={patRef} defaultValue="" type="password" size="sm" className="input" placeholder="粘贴 PAT" isDisabled={!!busy} autoComplete="off" />
                  <Button size="sm" variant="flat" isDisabled={!!busy} onPress={async () => {
                    const token = patRef.current?.value.trim() || '';
                    if (!token) return setNotice({ bad: true, text: '请先粘贴 PAT。' });
                    const result = await run('token', { token });
                    if (result?.ok && patRef.current) patRef.current.value = '';
                  }}>保存 PAT</Button>
                </div>
                <span className="gh-hint">仅写入本机会话目录；保存成功后才会清空输入。</span>
              </div>
              <div className="gh-actions">
                <Button size="sm" color="primary" isDisabled={!!busy || !gh.repo} onPress={() => run('githubSync')}>{busy === 'githubSync' ? '同步中…' : '立即同步'}</Button>
                <Button size="sm" variant="flat" isDisabled={!!busy || !gh.hasToken} onPress={() => run('tokenOff')}>清除 PAT</Button>
                <Button size="sm" variant="danger-soft" isDisabled={!!busy || !gh.repo} onPress={async () => {
                  const result = await run('githubOff');
                  if (result?.ok) { setSlug(''); setEnabled(false); setAutoMerge(false); }
                }}>解绑</Button>
              </div>
              {notice && <div className={'gh-notice' + (notice.bad ? ' bad' : '')} role={notice.bad ? 'alert' : 'status'}>{notice.text}</div>}
            </Modal.Body>
            <Modal.Footer className="gh-dialog-foot">
              <Modal.CloseTrigger isDisabled={!!busy}>关闭</Modal.CloseTrigger>
            </Modal.Footer>
          </Modal.Dialog>
        </Modal.Container>
      </Modal.Backdrop>
    </Modal.Root>
  );
}

function Report({ issue }) {
  if (!issue) return <div className="report empty">选一个 issue 看报告</div>;
  const fold = issue.folders || [];
  return (
    <div className="report">
      <div className="meta">
        {issue.repoName && <span className="chip sm">仓库 · {issue.repoName}</span>}
        {fold.length > 0 && <span className="chip sm">{fold.join(', ')}</span>}
        {Array.isArray(issue.tags) && issue.tags.length > 0 && <span className="chip sm">{issue.tags.join(', ')}</span>}
      </div>
      {issue.prUrl && <a className="prlink" href={issue.prUrl} target="_blank" rel="noreferrer">{issue.prUrl}</a>}
      {issue.changedFiles && issue.changedFiles.length > 0 && (
        <div className="files">{issue.changedFiles.map((f) => <code key={String(f)}>{String(f)}</code>)}</div>
      )}
      <div className="body">{issue.report || (issue.status === 'FAILED' ? ('失败：' + (issue.error || '')) : '还没有报告')}</div>
    </div>
  );
}
