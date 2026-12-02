/* Unity module UI (runs in the Vice module tab; talks to backend.js through window.vice). */
'use strict';

// ------------------------------------------------------------------------------ helpers

const ICONS = {
  plus: '<path d="M12 5v14M5 12h14"/>',
  refresh: '<path d="M20 11a8 8 0 1 0-2.3 5.7M20 4v7h-7"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  play: '<path d="M7 5l12 7-12 7z"/>',
  hammer: '<path d="M14 6l4 4M3 21l9-9M12 4l8 8-3 3-8-8z"/>',
  check: '<path d="M5 12l5 5L20 7"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  stop: '<rect x="6" y="6" width="12" height="12" rx="2"/>',
  file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
  upload: '<path d="M12 16V4M6 10l6-6 6 6M4 20h16"/>',
  cube: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9z"/><path d="M12 12l8-4.5M12 12v9M12 12L4 7.5"/>',
  back: '<path d="M15 6l-6 6 6 6"/>',
  copy: '<rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/>',
};
function icon(name, cls = '') {
  return `<svg class="${cls}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ICONS[name] || ''}</svg>`;
}

function h(tag, attrs, ...children) {
  const el = document.createElement(tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v === null || v === undefined || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'html') el.innerHTML = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
      else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, String(v));
    }
  }
  for (const c of children.flat(Infinity)) {
    if (c === null || c === undefined || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
  return el;
}

function fmtBytes(n) {
  const v = Number(n) || 0;
  if (v < 1024) return `${v} B`;
  const u = ['KB', 'MB', 'GB', 'TB'];
  let x = v / 1024;
  let i = 0;
  while (x >= 1024 && i < u.length - 1) {
    x /= 1024;
    i++;
  }
  return `${x >= 100 ? x.toFixed(0) : x >= 10 ? x.toFixed(1) : x.toFixed(2)} ${u[i]}`;
}
function fmtDur(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ${String(s % 60).padStart(2, '0')}s`;
  return `${Math.floor(m / 60)}h ${String(m % 60).padStart(2, '0')}m`;
}
function fmtTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  const today = new Date();
  const same = d.toDateString() === today.toDateString();
  const t = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
  return same ? `Today ${t}` : `${d.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${t}`;
}
function ago(ms) {
  if (!ms) return '';
  const s = (Date.now() - ms) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}
const TARGET_LABEL = { Win64: 'Windows', Linux64: 'Linux', macOS: 'macOS', Android: 'Android' };
function jobTitle(j) {
  if (j.kind === 'test') return `${j.platform} tests`;
  const what = j.profile ? j.profile.split('/').pop().replace(/\.asset$/i, '') + ' profile' : TARGET_LABEL[j.target] || j.target || 'Build';
  return `${what}${j.version ? ' ' + j.version : ''}${j.development ? ' · dev' : ''}`;
}
function statusText(j) {
  if (j.status === 'running') return 'Running';
  if (j.status === 'succeeded') return j.kind === 'test' ? 'Passed' : 'Succeeded';
  if (j.status === 'cancelled') return 'Cancelled';
  return 'Failed';
}
function statusBadge(j) {
  const cls = j.status === 'succeeded' ? 'ok' : j.status === 'failed' ? 'bad' : j.status === 'running' ? 'info' : '';
  return h('span', { class: `badge ${cls}` }, statusText(j));
}

async function api(method, ...args) {
  try {
    return await window.vice.invoke('api', method, ...args);
  } catch (err) {
    const msg = String((err && err.message) || err).replace(/^Error invoking remote method 'api': (Error: )?/, '');
    toast(msg, true);
    throw new Error(msg);
  }
}

let toastTimer = null;
function toast(text, bad = false) {
  const el = document.getElementById('toast');
  el.textContent = text;
  el.className = `toast${bad ? ' bad' : ''}`;
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (el.hidden = true), bad ? 6000 : 3000);
}

function modal({ title, body, buttons }) {
  return new Promise((resolve) => {
    const root = document.getElementById('modal-root');
    const close = (v) => {
      root.innerHTML = '';
      resolve(v);
    };
    const back = h(
      'div',
      { class: 'modal-back', onclick: (e) => e.target === back && close(null) },
      h('div', { class: 'modal', role: 'dialog' }, h('h2', null, title), body, h('div', { class: 'buttons' }, buttons.map((b) => h('button', { class: `btn ${b.kind || ''}`, onclick: () => close(b.value) }, b.label))))
    );
    root.innerHTML = '';
    root.append(back);
  });
}

// ------------------------------------------------------------------------------ state

const S = {
  state: null,
  selected: null,
  tab: 'build',
  details: null,
  history: [],
  view: null, // job details being shown { job, report, results, groups }
  jobs: new Map(),
  form: null,
  editorLog: null,
  errorsSource: 'build',
  filter: '',
  assetFilter: '',
};

// The last project list, so the sidebar paints instantly on the next open (the backend's answer
// replaces it a moment later). Per-viewer convenience only; every access is guarded.
const LAST_KEY = 'vice-unity:last-state';
function saveLast() {
  try {
    const st = S.state;
    localStorage.setItem(
      LAST_KEY,
      JSON.stringify({ projects: st.projects, editors: st.editors.map((e) => ({ version: e.version })), hubFound: st.hubFound, selected: S.selected })
    );
  } catch {
    /* storage unavailable */
  }
}
function readLast() {
  try {
    const v = JSON.parse(localStorage.getItem(LAST_KEY) || 'null');
    return v && Array.isArray(v.projects) && Array.isArray(v.editors) ? v : null;
  } catch {
    return null;
  }
}

function selectedProject() {
  return S.state && S.state.projects.find((p) => p.path === S.selected);
}

async function loadState(fresh) {
  S.state = await api(fresh ? 'refresh' : 'state');
  S.cached = false;
  for (const j of S.state.running) S.jobs.set(j.id, j);
  if (!S.selected || !S.state.projects.some((p) => p.path === S.selected)) {
    const first = S.state.projects.find((p) => p.exists);
    S.selected = first ? first.path : null;
  }
  saveLast();
  renderSidebar();
  if (S.state.focusJob) await openJob(S.state.focusJob);
  else await loadDetails();
}

async function loadDetails() {
  if (!S.selected) {
    S.details = null;
    renderMain();
    return;
  }
  const path = S.selected;
  if (!S.details || S.details.path !== path) {
    // show the project's name and a placeholder right away instead of the previous project
    S.details = null;
    S.loadingDetails = path;
    renderMain();
  }
  let d, hist;
  try {
    [d, hist] = await Promise.all([api('details', path), api('history', path)]);
  } finally {
    if (S.loadingDetails === path) S.loadingDetails = null;
  }
  if (S.selected !== path) return;
  S.details = d;
  S.history = hist;
  if (d.runningJob) S.jobs.set(d.runningJob.id, d.runningJob);
  if (!S.form || S.form.path !== path) {
    S.form = { path, ...d.defaults, outputAbs: '' };
  }
  renderMain();
}

function runningJobFor(path, kind) {
  for (const j of S.jobs.values()) if (j.status === 'running' && j.projectPath === path && (!kind || j.kind === kind)) return j;
  return null;
}

// ------------------------------------------------------------------------------ sidebar

function renderSidebar() {
  const list = document.getElementById('project-list');
  list.innerHTML = '';
  const st = S.state;
  const q = S.filter.trim().toLowerCase();
  const projects = st.projects.filter((p) => !q || p.name.toLowerCase().includes(q) || p.path.toLowerCase().includes(q));
  if (!projects.length) {
    list.append(h('li', { class: 'empty', style: { padding: '24px 8px' } }, st.projects.length ? 'No match.' : st.hubFound ? 'No projects in Unity Hub yet.' : 'Unity Hub not found. Add a project folder with +.'));
  }
  for (const p of projects) {
    const running = runningJobFor(p.path);
    const dotCls = running ? 'running' : p.last ? p.last.status : '';
    const sub = [];
    sub.push(h('span', null, p.editorVersion || 'unknown version'));
    if (!p.exists) sub.push(h('span', { class: 'badge bad' }, 'Missing'));
    else if (!p.editorInstalled) sub.push(h('span', { class: 'badge warn', title: 'This Unity version is not installed' }, 'Editor missing'));
    if (p.open) sub.push(h('span', { class: 'badge info' }, 'Open in Unity'));
    if (running) sub.push(h('span', { class: 'badge info' }, running.kind === 'test' ? 'Testing…' : 'Building…'));
    list.append(
      h(
        'li',
        {
          class: `project-item${p.path === S.selected ? ' active' : ''}`,
          title: p.path,
          onclick: () => {
            if (S.selected === p.path && !S.view) return;
            S.selected = p.path;
            S.view = null;
            S.editorLog = null;
            if (!S.cached) saveLast();
            renderSidebar();
            loadDetails().catch(() => {});
          },
        },
        h('span', { class: `dot ${dotCls}` }),
        h('div', { class: 'info' }, h('div', { class: 'pname' }, p.name), h('div', { class: 'psub' }, sub))
      )
    );
  }
  const foot = document.getElementById('side-foot');
  const n = st.editors.length;
  foot.textContent = `${st.projects.length} project${st.projects.length === 1 ? '' : 's'} · ${n} editor${n === 1 ? '' : 's'} installed`;
}

// ------------------------------------------------------------------------------ main

function renderMain() {
  const main = document.getElementById('main');
  const scroll = main.scrollTop;
  main.innerHTML = '';
  const d = S.details;
  if (!d && S.loadingDetails) {
    const p = S.state && S.state.projects.find((x) => x.path === S.loadingDetails);
    main.append(
      h(
        'div',
        { class: 'proj-head loading' },
        h('div', { class: 'head-info' }, h('h1', null, p ? p.name : ''), h('div', { class: 'path' }, S.loadingDetails), h('div', { class: 'badges' }, h('span', { class: 'skel', style: { width: '90px' } }), h('span', { class: 'skel', style: { width: '60px' } })))
      ),
      h('div', { class: 'skel-block' }, h('div', { class: 'skel', style: { width: '40%' } }), h('div', { class: 'skel', style: { width: '85%' } }), h('div', { class: 'skel', style: { width: '70%' } }), h('div', { class: 'skel', style: { width: '78%' } }))
    );
    return;
  }
  if (!d) {
    main.append(h('div', { class: 'empty' }, h('div', { html: icon('cube'), style: { width: '40px', margin: '0 auto 10px', opacity: 0.6 } }), 'Select a project on the left, or add a project folder with +.'));
    return;
  }
  const badges = [];
  badges.push(h('span', { class: `badge ${d.editorInstalled ? 'ok' : 'warn'}` }, `Unity ${d.editorVersion || '?'}${d.editorInstalled ? '' : ' · not installed'}`));
  if (d.open) badges.push(h('span', { class: 'badge info' }, 'Open in Unity Editor'));
  if (d.player.productName) badges.push(h('span', { class: 'badge' }, d.player.productName));
  if (d.player.bundleVersion) badges.push(h('span', { class: 'badge' }, `v${d.player.bundleVersion}`));
  badges.push(h('span', { class: `badge ${d.helper.installed ? 'ok' : ''}`, title: 'Packages/com.vice.build' }, d.helper.installed ? 'Build helper installed' : 'No build helper'));
  main.append(
    h(
      'div',
      { class: 'proj-head' },
      h('div', { class: 'head-info' }, h('h1', null, d.name), h('div', { class: 'path' }, d.path), h('div', { class: 'badges' }, badges)),
      h(
        'div',
        { class: 'actions' },
        h('button', { class: 'btn', onclick: () => api('openFolder', d.path), html: `${icon('folder')} Folder` }),
        h('button', {
          class: 'btn',
          disabled: !d.editorInstalled || d.open || !!runningJobFor(d.path),
          title: d.open ? 'Already open in the Unity Editor' : !d.editorInstalled ? `Unity ${d.editorVersion} is not installed` : 'Open the project in the Unity Editor',
          onclick: async () => {
            const r = await api('openInUnity', d.path);
            toast(r.alreadyOpen ? 'Already open in Unity.' : `Opening in Unity ${r.version}…`);
          },
          html: `${icon('play')} Open in Unity`,
        })
      )
    )
  );
  const lastBuild = d.lastBuild;
  const errCount = lastBuild && lastBuild.errorCount ? lastBuild.errorCount : 0;
  const tabs = [
    ['build', 'Build'],
    ['tests', 'Tests'],
    ['history', 'History'],
    ['errors', 'Errors', errCount],
    ['settings', 'Settings'],
  ];
  main.append(
    h(
      'nav',
      { class: 'tabs' },
      tabs.map(([id, label, count]) =>
        h(
          'button',
          {
            class: `tab${S.tab === id && !S.view ? ' active' : ''}`,
            onclick: () => {
              S.tab = id;
              S.view = null;
              renderMain();
            },
          },
          label,
          count ? h('span', { class: 'count' }, count) : null
        )
      )
    )
  );
  const content = h('div', { class: 'content' });
  main.append(content);
  if (S.view) renderJobView(content, S.view);
  else if (S.tab === 'build') renderBuild(content, d);
  else if (S.tab === 'tests') renderTests(content, d);
  else if (S.tab === 'history') renderHistory(content, d);
  else if (S.tab === 'errors') renderErrors(content, d);
  else renderSettings(content, d);
  main.scrollTop = scroll;
}

// ------------------------------------------------------------------------------ build tab

function renderBuild(root, d) {
  const running = runningJobFor(d.path);
  if (running) {
    root.append(renderLive(running));
  } else {
    root.append(renderBuildForm(d));
  }
  if (d.lastBuild && (!running || running.kind !== 'build')) root.append(renderResultCard(d.lastBuild, d));
}

function renderBuildForm(d) {
  const f = S.form;
  const blocked = !d.exists ? 'The project folder is missing.' : !d.editorInstalled ? `Unity ${d.editorVersion} is not installed. Install it with Unity Hub (or pick an editor in Settings).` : d.open ? 'The project is open in the Unity Editor. Close it first — Unity can only open a project once.' : '';
  const card = h('div', { class: 'card' });
  card.append(h('h2', { html: `${icon('hammer')} New build` }));
  if (blocked) card.append(h('div', { class: 'notice warn' }, blocked));
  const useProfile = !!f.profile;
  const targetLabel = f.profile ? (d.profiles.find((p) => p.path === f.profile) || {}).target || 'profile' : f.target;
  const outputPreview = () => (f.outputAbs ? f.outputAbs : `${d.path}\\${(f.outputTemplate || 'Builds/{target}/{version}').replace(/\{target\}/g, targetLabel || 'Win64').replace(/\{version\}/g, (f.version || '0.0.0').replace(/[<>:"/\\|?*\s]/g, '_')).replace(/\{date\}/g, new Date().toISOString().slice(0, 10)).replace(/\//g, '\\')}`);
  const preview = h('div', { class: 'hint mono' }, outputPreview());
  const update = () => (preview.textContent = outputPreview());

  const seg = h(
    'div',
    { class: 'seg' },
    d.allTargets.map((t) =>
      h(
        'button',
        {
          class: f.target === t.id && !useProfile ? 'on' : '',
          disabled: !t.available || useProfile,
          title: t.available ? t.label : `${t.label} build support is not installed for Unity ${d.editorVersion}`,
          onclick: () => {
            f.target = t.id;
            renderMain();
          },
        },
        t.label
      )
    )
  );
  const grid = h('div', { class: 'form-grid' });
  grid.append(h('label', null, 'Target'), h('div', { class: 'field' }, seg));
  if (d.profiles.length) {
    const sel = h(
      'select',
      {
        onchange: (e) => {
          f.profile = e.target.value;
          renderMain();
        },
      },
      h('option', { value: '' }, 'None — use the target above'),
      d.profiles.map((p) => h('option', { value: p.path, selected: p.path === f.profile }, `${p.name}${p.target ? ` (${TARGET_LABEL[p.target] || p.target})` : ''}`))
    );
    grid.append(h('label', null, 'Build profile'), h('div', { class: 'field' }, sel, h('div', { class: 'hint' }, 'Unity 6 Build Profile (passed as -activeBuildProfile).')));
  }
  const ver = h('input', {
    type: 'text',
    value: f.version || '',
    placeholder: d.player.bundleVersion || '1.0.0',
    oninput: (e) => {
      f.version = e.target.value;
      update();
    },
  });
  grid.append(h('label', null, 'Version'), h('div', { class: 'field' }, ver, h('div', { class: 'hint' }, `Sets PlayerSettings.bundleVersion before building (now ${d.player.bundleVersion || 'not set'}).`)));
  const out = h('input', {
    type: 'text',
    value: f.outputAbs || f.outputTemplate || 'Builds/{target}/{version}',
    oninput: (e) => {
      const v = e.target.value.trim();
      if (/^[a-zA-Z]:[\\/]/.test(v)) {
        f.outputAbs = v;
      } else {
        f.outputAbs = '';
        f.outputTemplate = v;
      }
      update();
    },
  });
  grid.append(
    h('label', null, 'Output folder'),
    h(
      'div',
      { class: 'field' },
      h(
        'div',
        { class: 'row', style: { flexWrap: 'nowrap' } },
        out,
        h('button', {
          class: 'btn',
          onclick: async () => {
            const picked = await api('browseFolder', d.path);
            if (picked) {
              f.outputAbs = picked;
              out.value = picked;
              update();
            }
          },
          html: icon('folder'),
          title: 'Browse',
        })
      ),
      preview
    )
  );
  grid.append(
    h('label', null, 'Options'),
    h(
      'div',
      { class: 'field' },
      h(
        'label',
        { class: 'check' },
        h('input', {
          type: 'checkbox',
          checked: !!f.development,
          onchange: (e) => (f.development = e.target.checked),
        }),
        'Development build'
      )
    )
  );
  card.append(grid);
  const adv = h(
    'details',
    { class: 'adv' },
    h('summary', null, 'Advanced'),
    h(
      'div',
      { style: { marginTop: '10px' } },
      h(
        'label',
        { class: 'check' },
        h('input', {
          type: 'checkbox',
          checked: f.nographics != null ? !!f.nographics : !!S.state.settings.nographics,
          onchange: (e) => (f.nographics = e.target.checked),
        }),
        'No graphics device (-nographics) — faster on CI, but some projects need a GPU to build (shaders, lightmaps).'
      )
    )
  );
  card.append(adv);
  card.append(
    h(
      'div',
      { class: 'row', style: { marginTop: '14px' } },
      h('button', { class: 'btn primary', disabled: !!blocked, onclick: () => startBuild(d), html: `${icon('play')} Build` }),
      h('span', { class: 'muted' }, 'Unity runs in the background (batch mode); you can keep working.')
    )
  );
  return card;
}

async function startBuild(d, confirmed = false) {
  const f = S.form;
  const opts = { target: f.target, profile: f.profile || '', version: f.version, development: !!f.development, installHelper: confirmed };
  if (f.outputAbs) opts.outputDir = f.outputAbs;
  else opts.outputTemplate = f.outputTemplate;
  if (f.nographics != null) opts.nographics = !!f.nographics;
  const r = await api('startBuild', d.path, opts);
  if (r && r.needsHelper) {
    const ok = await modal({
      title: 'Add the Vice build helper to this project?',
      body: h(
        'div',
        null,
        h('p', null, 'Vice builds in the background by starting Unity with a small editor script. It is added to the project as an embedded package (Unity picks it up automatically; manifest.json is not changed):'),
        h(
          'ul',
          null,
          r.files.map((x) => h('li', null, x))
        ),
        h('p', null, 'It is editor-only and runs only when Vice starts a build. Remove it any time in Settings. Commit it, or add Packages/com.vice.build/ to .gitignore.')
      ),
      buttons: [
        { label: 'Cancel', value: false },
        { label: 'Add helper and build', value: true, kind: 'primary' },
      ],
    });
    if (ok) return startBuild(d, true);
    return;
  }
  if (r && r.id) {
    S.jobs.set(r.id, r);
    toast('Build started.');
    await loadDetails();
  }
}

function renderLive(job) {
  const card = h('div', { class: 'card' });
  const title = job.kind === 'test' ? `Running ${job.platform} tests` : `Building ${jobTitle(job)}`;
  card.append(
    h(
      'div',
      { class: 'live-head' },
      h('span', { class: 'spinner' }),
      h('span', { class: 'result-title' }, title),
      h('span', { class: 'elapsed', 'data-started': job.startedAt }, fmtDur((Date.now() - job.startedAt) / 1000)),
      h('span', { class: 'grow' }),
      h('button', { class: 'btn small', onclick: () => api('openLog', job.id), html: `${icon('file')} Open log` }),
      h('button', {
        class: 'btn small danger',
        disabled: job.cancelRequested,
        onclick: async () => {
          await api('cancel', job.id);
          toast('Cancelling…');
        },
        html: `${icon('stop')} ${job.cancelRequested ? 'Cancelling…' : 'Cancel'}`,
      })
    )
  );
  if (job.outputDir) card.append(h('div', { class: 'muted mono', style: { marginTop: '6px' } }, job.outputDir));
  card.append(renderPhases(job));
  if (job.imports) card.append(h('div', { class: 'muted', style: { marginTop: '8px' } }, `${job.imports} asset import${job.imports === 1 ? '' : 's'} so far`));
  return card;
}

function renderPhases(job) {
  const ul = h('ul', { class: 'phases' });
  const phases = job.phases || [];
  phases.forEach((p, i) => {
    const last = i === phases.length - 1;
    const active = last && job.status === 'running';
    const failed = last && job.status === 'failed';
    const stopped = last && job.status === 'cancelled';
    const st = active ? h('span', { class: 'spinner', style: { width: '12px', height: '12px' } }) : h('span', { html: icon(failed ? 'x' : stopped ? 'stop' : 'check', `st-icon ${failed ? 'st-error' : stopped ? 'st-stopped' : 'st-done'}`) });
    const dur = p.endedAt ? fmtDur((p.endedAt - p.startedAt) / 1000) : active ? h('span', { class: 'elapsed', 'data-started': p.startedAt }, fmtDur((Date.now() - p.startedAt) / 1000)) : '';
    ul.append(h('li', null, st, h('span', null, p.name, p.detail ? h('span', { class: 'pdetail' }, p.detail) : null), h('span', { class: 'pdur' }, dur)));
  });
  return ul;
}

function renderResultCard(job, d) {
  const ok = job.status === 'succeeded';
  const card = h('div', { class: 'card' });
  card.append(
    h(
      'div',
      { class: 'result-head' },
      h('span', { class: `result-title ${ok ? 'ok' : job.status === 'failed' ? 'bad' : ''}`, html: `${icon(ok ? 'check' : job.status === 'cancelled' ? 'stop' : 'x', 'st-icon')} ${job.kind === 'test' ? 'Last test run' : 'Last build'}: ${statusText(job)}` }),
      h('span', { class: 'muted' }, `${jobTitle(job)} · ${fmtTime(job.endedAt)}`)
    )
  );
  if (!ok && job.message) card.append(h('div', { class: 'notice bad', style: { marginTop: '10px' } }, job.message));
  const tiles = [['Duration', fmtDur(job.durationSec)]];
  if (job.kind === 'build') {
    if (ok) tiles.push(['Size', fmtBytes(job.size)]);
    tiles.push(['Errors', String(job.errorCount || 0)]);
    if (job.warningCount) tiles.push(['Warnings', String(job.warningCount)]);
  } else if (job.tests) {
    tiles.push(['Passed', String(job.tests.passed)], ['Failed', String(job.tests.failed)], ['Skipped', String(job.tests.skipped)]);
  }
  card.append(h('div', { class: 'tiles' }, tiles.map(([k, v]) => h('div', { class: 'tile' }, h('div', { class: 'k' }, k), h('div', { class: 'v' }, v)))));
  if (job.kind === 'build' && job.outputDir) card.append(h('div', { class: 'muted mono', style: { marginBottom: '10px' } }, job.outputDir));
  const btns = [];
  btns.push(h('button', { class: 'btn', onclick: () => openJob(job.id), html: `${icon('file')} ${job.kind === 'test' ? 'Results' : 'Build report'}` }));
  if (job.kind === 'build' && ok) btns.push(h('button', { class: 'btn', onclick: () => api('openOutput', job.id), html: `${icon('folder')} Open folder` }));
  btns.push(h('button', { class: 'btn', onclick: () => api('openLog', job.id), html: `${icon('file')} Log` }));
  if (job.errorCount)
    btns.push(
      h(
        'button',
        {
          class: 'btn',
          onclick: () => {
            S.tab = 'errors';
            S.errorsSource = 'build';
            renderMain();
          },
        },
        `Show ${job.errorCount} error${job.errorCount === 1 ? '' : 's'}`
      )
    );
  card.append(h('div', { class: 'row' }, btns));
  if (job.kind === 'build' && ok && (job.target === 'Win64' || job.target === 'Linux64')) card.append(renderSteamPipe(job));
  return card;
}

function renderSteamPipe(job) {
  const avail = S.state.features.steampipe;
  const box = h('div', { class: 'notice', style: { marginTop: '12px', marginBottom: 0, flexWrap: 'wrap' } });
  if (!avail) {
    box.append(h('span', { class: 'muted' }, 'Tip: install SteamPipe Uploader (Module Library) to upload builds to Steam from Vice.'));
    return box;
  }
  box.append(
    h('span', { html: icon('upload') , style: { width: '16px', display: 'inline-flex' } }),
    h('span', { class: 'grow' }, `Ready for Steam: version ${job.version || '?'} · ${job.outputDir}`),
    h('button', { class: 'btn small', title: 'Copy the version', onclick: () => api('copy', job.version).then(() => toast('Version copied.')), html: `${icon('copy')} Version` }),
    h('button', { class: 'btn small', title: 'Copy the folder', onclick: () => api('copy', job.outputDir).then(() => toast('Folder copied.')), html: `${icon('copy')} Folder` }),
    h('button', {
      class: 'btn small primary',
      onclick: async () => {
        const r = await api('steampipe', job.id);
        toast(r.opened ? 'Opened SteamPipe Uploader — the build folder is on your clipboard.' : 'SteamPipe Uploader is not available.');
      },
      html: `${icon('upload')} Upload with SteamPipe Uploader`,
    })
  );
  return box;
}

// ------------------------------------------------------------------------------ tests tab

function renderTests(root, d) {
  const running = runningJobFor(d.path);
  if (running) root.append(renderLive(running));
  const blocked = !d.editorInstalled ? `Unity ${d.editorVersion} is not installed.` : d.open ? 'The project is open in the Unity Editor. Close it first to run tests in the background.' : '';
  const card = h('div', { class: 'card' });
  card.append(h('h2', { html: `${icon('check')} Run tests` }));
  if (blocked) card.append(h('div', { class: 'notice warn' }, blocked));
  card.append(
    h(
      'div',
      { class: 'row' },
      ['EditMode', 'PlayMode'].map((pl) =>
        h('button', {
          class: `btn ${pl === 'EditMode' ? 'primary' : ''}`,
          disabled: !!blocked || !!running,
          onclick: async () => {
            const j = await api('startTests', d.path, pl);
            S.jobs.set(j.id, j);
            toast(`${pl} tests started.`);
            loadDetails();
          },
          html: `${icon('play')} ${pl} tests`,
        })
      ),
      h('span', { class: 'muted' }, 'Unity Test Framework, batch mode (-runTests).')
    )
  );
  root.append(card);
  if (d.lastTest && (!running || running.kind !== 'test')) {
    root.append(renderResultCard(d.lastTest, d));
    loadInlineResults(root, d.lastTest.id);
  }
}

async function loadInlineResults(root, id) {
  const det = await api('job', id);
  if (!det.results || !det.results.failures.length) return;
  const card = h('div', { class: 'card' }, h('h2', null, `Failures (${det.results.failures.length})`));
  card.append(renderFailures(det.results.failures));
  root.append(card);
}

function renderFailures(failures) {
  return h(
    'div',
    null,
    failures.map((c) =>
      h(
        'div',
        { class: 'failure' },
        h('div', { class: 'fname' }, c.fullName),
        c.message ? h('pre', null, c.message) : null,
        c.stack.map((s) => h('div', { class: 'stack-line' }, s.file ? h('button', { class: 'link', onclick: () => api('openFile', s.file, s.line) }, s.text) : s.text))
      )
    )
  );
}

// ------------------------------------------------------------------------------ history

function renderHistory(root, d) {
  const card = h('div', { class: 'card' });
  card.append(
    h(
      'h2',
      null,
      'Builds & test runs',
      h('span', { class: 'grow' }),
      S.history.length
        ? h(
            'button',
            {
              class: 'btn small',
              onclick: async () => {
                const ok = await modal({ title: 'Clear history?', body: h('p', null, 'Removes the list, logs and saved reports for this project from Vice. Builds on disk are not touched.'), buttons: [{ label: 'Cancel', value: false }, { label: 'Clear', value: true, kind: 'danger' }] });
                if (ok) {
                  await api('clearHistory', d.path);
                  loadDetails();
                }
              },
            },
            'Clear'
          )
        : null
    )
  );
  if (!S.history.length) {
    card.append(h('div', { class: 'muted' }, 'Nothing yet. Builds and test runs started from Vice show up here.'));
    root.append(card);
    return;
  }
  const table = h(
    'table',
    { class: 'grid' },
    h('thead', null, h('tr', null, h('th', null, 'When'), h('th', null, 'What'), h('th', null, 'Result'), h('th', { class: 'num' }, 'Duration'), h('th', { class: 'num' }, 'Size / tests'), h('th', null, 'By'))),
    h(
      'tbody',
      null,
      S.history.map((j) =>
        h(
          'tr',
          { class: 'clickable', onclick: () => openJob(j.id) },
          h('td', { title: new Date(j.startedAt).toLocaleString() }, fmtTime(j.startedAt)),
          h('td', null, j.kind === 'test' ? `Tests · ${j.platform}` : `Build · ${jobTitle(j)}`),
          h('td', null, statusBadge(j), j.errorCount ? h('span', { class: 'muted' }, ` ${j.errorCount} err`) : null),
          h('td', { class: 'num' }, fmtDur(j.durationSec)),
          h('td', { class: 'num' }, j.kind === 'test' ? (j.tests ? `${j.tests.passed}/${j.tests.total}` : '—') : j.size ? fmtBytes(j.size) : '—'),
          h('td', { class: 'muted' }, j.origin === 'agent' ? 'Agent' : j.origin === 'module' ? j.by || 'Module' : 'You')
        )
      )
    )
  );
  card.append(table);
  root.append(card);
}

async function openJob(id) {
  const det = await api('job', id);
  if (det.job.projectPath !== S.selected) {
    S.selected = det.job.projectPath;
    renderSidebar();
    S.details = await api('details', S.selected);
    S.history = await api('history', S.selected);
    S.form = { path: S.selected, ...S.details.defaults, outputAbs: '' };
  }
  S.view = det;
  S.assetFilter = '';
  renderMain();
  document.getElementById('main').scrollTop = 0;
}

function renderJobView(root, det) {
  const j = det.job;
  root.append(
    h('button', {
      class: 'btn small back',
      onclick: () => {
        S.view = null;
        renderMain();
      },
      html: `${icon('back')} Back`,
    })
  );
  const ok = j.status === 'succeeded';
  const head = h('div', { class: 'card' });
  head.append(
    h(
      'div',
      { class: 'result-head' },
      h('span', { class: `result-title ${ok ? 'ok' : j.status === 'failed' ? 'bad' : ''}` }, `${j.kind === 'test' ? 'Test run' : 'Build'} · ${jobTitle(j)} — ${statusText(j)}`),
      h('span', { class: 'grow' }),
      j.kind === 'build' && ok ? h('button', { class: 'btn small', onclick: () => api('openOutput', j.id), html: `${icon('folder')} Folder` }) : null,
      h('button', { class: 'btn small', onclick: () => api('openLog', j.id), html: `${icon('file')} Log` })
    )
  );
  if (!ok && j.message) head.append(h('div', { class: 'notice bad', style: { marginTop: '10px' } }, j.message));
  const r = det.report;
  const tiles = [
    ['Started', fmtTime(j.startedAt)],
    ['Duration', fmtDur(j.durationSec)],
  ];
  if (j.kind === 'build') {
    tiles.push(['Size on disk', j.size ? fmtBytes(j.size) : '—']);
    if (r && r.summary) tiles.push(['Unity total size', fmtBytes(r.summary.totalSize)]);
    tiles.push(['Version', j.version || '—'], ['Target', TARGET_LABEL[j.target] || (r ? r.buildTarget : j.target) || '—'], ['Errors', String(j.errorCount || (r && r.summary ? r.summary.totalErrors : 0))]);
  } else if (j.tests) {
    tiles.push(['Total', String(j.tests.total)], ['Passed', String(j.tests.passed)], ['Failed', String(j.tests.failed)], ['Skipped', String(j.tests.skipped)]);
  }
  tiles.push(['Unity', j.editorVersion || '—']);
  head.append(h('div', { class: 'tiles' }, tiles.map(([k, v]) => h('div', { class: 'tile' }, h('div', { class: 'k' }, k), h('div', { class: 'v small' }, v)))));
  if (ok && (j.outputPath || j.outputDir)) head.append(h('div', { class: 'muted mono' }, j.outputPath || j.outputDir));
  if (j.kind === 'build' && ok && (j.target === 'Win64' || j.target === 'Linux64')) head.append(renderSteamPipe(j));
  root.append(head);

  if (j.kind === 'build' && r) renderReport(root, r);
  else if (j.kind === 'build' && ok) root.append(h('div', { class: 'card muted' }, 'No size report for this build.'));

  if (det.groups && det.groups.length) {
    const c = h('div', { class: 'card' }, h('h2', null, `Compiler messages (${j.errorCount} error${j.errorCount === 1 ? '' : 's'}, ${j.warningCount} warning${j.warningCount === 1 ? '' : 's'})`));
    c.append(renderGroups(det.groups));
    root.append(c);
  }
  if (r && r.messages && r.messages.length) {
    const c = h('div', { class: 'card' }, h('h2', null, 'Build messages'));
    c.append(h('div', null, r.messages.slice(0, 50).map((m) => h('div', { class: 'stack-line', style: { color: m.type === 'error' ? 'var(--danger)' : 'var(--warn)', marginBottom: '4px' } }, m.text))));
    root.append(c);
  }
  if (det.results) {
    if (det.results.failures.length) root.append(h('div', { class: 'card' }, h('h2', null, `Failures (${det.results.failures.length})`), renderFailures(det.results.failures)));
    const others = det.results.cases.filter((c) => c.outcome !== 'failed');
    if (others.length)
      root.append(
        h(
          'div',
          { class: 'card' },
          h('h2', null, `Other tests (${others.length})`),
          h(
            'table',
            { class: 'grid' },
            h('tbody', null, others.slice(0, 500).map((c) => h('tr', null, h('td', null, c.fullName), h('td', null, h('span', { class: `badge ${c.outcome === 'passed' ? 'ok' : 'warn'}` }, c.outcome)), h('td', { class: 'muted' }, c.message || ''), h('td', { class: 'num' }, `${(c.durationSec * 1000).toFixed(0)} ms`))))
          )
        )
      );
  }
  const ph = h('div', { class: 'card' }, h('h2', null, 'Phases'), renderPhases(j));
  root.append(ph);
}

function renderReport(root, r) {
  const total = (r.summary && r.summary.packedAssetsSize) || r.sizeByType.reduce((a, b) => a + b.size, 0) || 1;
  const types = h('div', { class: 'card' }, h('h2', null, 'Size by asset type', h('span', { class: 'muted', style: { fontWeight: 400 } }, `${fmtBytes(total)} of packed assets`)));
  const max = Math.max(1, ...r.sizeByType.map((t) => t.size));
  types.append(
    h(
      'div',
      { class: 'bars' },
      r.sizeByType.slice(0, 14).map((t) =>
        h(
          'div',
          { class: 'bar-row', title: `${t.type}: ${fmtBytes(t.size)} (${((t.size / total) * 100).toFixed(1)}%)` },
          h('span', { class: 'name' }, t.type),
          h('div', { class: 'bar-track' }, h('div', { class: 'bar-fill', style: { width: `${(t.size / max) * 100}%` } })),
          h('span', { class: 'val' }, `${fmtBytes(t.size)} · ${((t.size / total) * 100).toFixed(0)}%`)
        )
      )
    )
  );
  root.append(types);

  const assetsCard = h('div', { class: 'card' });
  const tbody = h('tbody');
  const fill = () => {
    tbody.innerHTML = '';
    const q = S.assetFilter.toLowerCase();
    for (const a of r.topAssets.filter((x) => !q || x.path.toLowerCase().includes(q) || x.type.toLowerCase().includes(q))) {
      tbody.append(h('tr', null, h('td', { class: 'path' }, a.path), h('td', null, a.type), h('td', { class: 'num' }, fmtBytes(a.size)), h('td', { class: 'num muted' }, `${((a.size / total) * 100).toFixed(1)}%`)));
    }
  };
  assetsCard.append(
    h(
      'h2',
      null,
      `Largest assets (top ${r.topAssets.length})`,
      h('span', { class: 'grow' }),
      h('input', {
        class: 'filter',
        style: { width: '220px', fontWeight: 400 },
        placeholder: 'Filter by path or type',
        value: S.assetFilter,
        oninput: (e) => {
          S.assetFilter = e.target.value;
          fill();
        },
      })
    ),
    h('table', { class: 'grid' }, h('thead', null, h('tr', null, h('th', null, 'Asset'), h('th', null, 'Type'), h('th', { class: 'num' }, 'Size'), h('th', { class: 'num' }, 'Share'))), tbody)
  );
  fill();
  root.append(assetsCard);

  if (r.sizeByFile && r.sizeByFile.length) {
    root.append(
      h(
        'div',
        { class: 'card' },
        h('h2', null, 'By build file'),
        h('table', { class: 'grid' }, h('tbody', null, r.sizeByFile.slice(0, 30).map((f) => h('tr', null, h('td', { class: 'mono' }, f.file), h('td', { class: 'num' }, fmtBytes(f.size))))))
      )
    );
  }
}

// ------------------------------------------------------------------------------ errors

function renderGroups(groups) {
  return h(
    'div',
    null,
    groups.map((g) =>
      h(
        'div',
        { class: 'err-group' },
        h('div', { class: 'err-file' }, g.relFile, g.errors ? h('span', { class: 'badge bad' }, `${g.errors} error${g.errors === 1 ? '' : 's'}`) : null, g.warnings ? h('span', { class: 'badge warn' }, `${g.warnings} warning${g.warnings === 1 ? '' : 's'}`) : null),
        g.items.map((m) =>
          h(
            'div',
            { class: 'err-item', title: `${m.file}:${m.line}`, onclick: () => api('openFile', m.file, m.line) },
            h('span', { class: `sev-${m.severity}` }, `${m.line}:${m.col}`),
            h('span', { class: `mono sev-${m.severity}` }, m.code),
            h('span', null, m.message)
          )
        )
      )
    )
  );
}

function groupMessages(messages) {
  const map = new Map();
  for (const m of messages) {
    const k = m.file.toLowerCase();
    if (!map.has(k)) map.set(k, { file: m.file, relFile: m.relFile, errors: 0, warnings: 0, items: [] });
    const g = map.get(k);
    g.items.push(m);
    g[m.severity === 'error' ? 'errors' : 'warnings']++;
  }
  return [...map.values()].sort((a, b) => b.errors - a.errors || a.relFile.localeCompare(b.relFile));
}

function renderErrors(root, d) {
  const card = h('div', { class: 'card' });
  const src = S.errorsSource;
  card.append(
    h(
      'div',
      { class: 'row', style: { marginBottom: '12px' } },
      h(
        'div',
        { class: 'seg' },
        h(
          'button',
          {
            class: src === 'build' ? 'on' : '',
            onclick: () => {
              S.errorsSource = 'build';
              renderMain();
            },
          },
          'Last build'
        ),
        h(
          'button',
          {
            class: src === 'editor' ? 'on' : '',
            onclick: async () => {
              S.errorsSource = 'editor';
              S.editorLog = await api('editorLog', d.path);
              renderMain();
            },
          },
          'Editor.log'
        )
      ),
      src === 'editor'
        ? h(
            'button',
            {
              class: 'btn small',
              onclick: async () => {
                S.editorLog = await api('editorLog', d.path);
                renderMain();
              },
              html: `${icon('refresh')} Reload`,
            }
          )
        : null
    )
  );
  let messages = [];
  if (src === 'build') {
    const b = d.lastBuild;
    if (!b) card.append(h('div', { class: 'muted' }, 'No build yet.'));
    else {
      card.append(h('div', { class: 'muted', style: { marginBottom: '10px' } }, `${jobTitle(b)} · ${fmtTime(b.endedAt)} · ${statusText(b)}`));
      messages = b.compilerMessages || [];
    }
  } else if (S.editorLog) {
    const el = S.editorLog;
    if (!el.exists) card.append(h('div', { class: 'muted' }, `No Editor.log at ${el.file}.`));
    else {
      card.append(h('div', { class: 'muted mono', style: { marginBottom: '6px' } }, el.file));
      if (el.logProject && el.logProject.replace(/\//g, '\\').toLowerCase() !== d.path.toLowerCase()) card.append(h('div', { class: 'notice warn' }, `This Editor.log belongs to another project (${el.logProject}).`));
      messages = el.messages || [];
    }
  }
  if ((src === 'build' && d.lastBuild) || (src === 'editor' && S.editorLog && S.editorLog.exists)) {
    if (!messages.length) card.append(h('div', { class: 'notice' }, 'No compiler errors or warnings.'));
    else card.append(renderGroups(groupMessages(messages)));
  }
  root.append(card);
}

// ------------------------------------------------------------------------------ settings

function renderSettings(root, d) {
  const st = S.state;
  const ed = h('div', { class: 'card' }, h('h2', null, 'Unity Editor'));
  const sel = h(
    'select',
    {
      onchange: async (e) => {
        await api('setPrefs', d.path, { editorExe: e.target.value || null });
        await loadState();
      },
    },
    h('option', { value: '' }, `Automatic (Unity ${d.editorVersion || '?'}${d.editorInstalled && !d.prefs.editorExe ? '' : d.prefs.editorExe ? '' : ' — not installed'})`),
    st.editors.map((e) => h('option', { value: e.exe, selected: d.prefs.editorExe === e.exe }, `Unity ${e.version} (${e.platforms.map((p) => TARGET_LABEL[p]).join(', ') || 'no build support'})`))
  );
  ed.append(
    h('div', { class: 'form-grid' }, h('label', null, 'Editor'), h('div', { class: 'field' }, sel, h('div', { class: 'hint mono' }, d.editorExe || 'No matching editor installed.'))),
    h('div', { class: 'muted', style: { marginTop: '10px' } }, 'Picking another version than the project uses makes Unity upgrade/downgrade the project — use with care.')
  );
  root.append(ed);

  const hp = h('div', { class: 'card' }, h('h2', null, 'Build helper'));
  if (d.helper.installed) {
    hp.append(
      h(
        'div',
        { class: 'row' },
        h('span', { class: 'badge ok' }, `Build helper installed — v${d.helper.version}`),
        !d.helper.current ? h('span', { class: 'badge warn' }, `v${d.helperBundledVersion} available (updated on the next build)`) : null,
        h('span', { class: 'mono muted' }, 'Packages/com.vice.build'),
        h('span', { class: 'grow' }),
        h('button', {
          class: 'btn small danger',
          onclick: async () => {
            const ok = await modal({ title: 'Remove the build helper?', body: h('p', null, 'Deletes Packages/com.vice.build from this project. Vice will ask again before the next build.'), buttons: [{ label: 'Cancel', value: false }, { label: 'Remove', value: true, kind: 'danger' }] });
            if (!ok) return;
            await api('removeHelper', d.path);
            toast('Build helper removed.');
            loadDetails();
          },
        }, 'Remove')
      )
    );
  } else {
    hp.append(
      h('div', { class: 'muted' }, 'Not installed. Vice asks before adding it on your first build (an editor-only embedded package in Packages/com.vice.build; manifest.json is not changed).'),
      h('div', { class: 'row', style: { marginTop: '10px' } }, h('button', {
        class: 'btn small',
        disabled: !d.exists,
        onclick: async () => {
          await api('installHelper', d.path);
          toast('Build helper installed.');
          loadDetails();
        },
      }, 'Install now'))
    );
  }
  root.append(hp);

  const pj = h(
    'div',
    { class: 'card' },
    h('h2', null, 'This project'),
    h(
      'div',
      { class: 'row' },
      h('button', {
        class: 'btn small',
        onclick: async () => {
          await api('hideProject', d.path);
          S.selected = null;
          await loadState();
        },
      }, d.source === 'user' ? 'Remove from list' : 'Hide from list'),
      h('span', { class: 'muted' }, d.source === 'user' ? 'Added by you.' : 'From Unity Hub. Hiding only affects Vice.')
    )
  );
  root.append(pj);

  const s = st.settings;
  const toggle = (key, label, hint) =>
    h(
      'div',
      { style: { marginBottom: '10px' } },
      h(
        'label',
        { class: 'check' },
        h('input', {
          type: 'checkbox',
          checked: !!s[key],
          onchange: async (e) => {
            st.settings = await api('setSettings', { [key]: e.target.checked });
          },
        }),
        label
      ),
      hint ? h('div', { class: 'muted', style: { marginLeft: '24px', fontSize: '12px' } }, hint) : null
    );
  const g = h('div', { class: 'card' }, h('h2', null, 'Module settings'));
  g.append(
    toggle('notifyOnFinish', 'Notify me when a build or test run finishes'),
    toggle('notifyPhone', 'Also send it to my phone', "Uses the webhook from Vice's settings (Discord / Slack / Telegram)."),
    toggle('showActivity', 'Show progress cards in the Vice window', st.features.activity ? 'Small card in the window corner while Unity works.' : 'Needs a Vice version with activity cards.'),
    toggle('nographics', 'Use -nographics by default')
  );
  g.append(
    h('h3', null, 'Editor folders'),
    h('div', { class: 'muted', style: { marginBottom: '8px' } }, 'Unity Hub editors and C:\\Program Files\\Unity\\Hub\\Editor are found automatically. Add a folder that contains other <version>\\Editor\\Unity.exe folders:'),
    (s.extraEditorRoots || []).map((r) =>
      h('div', { class: 'row', style: { marginBottom: '4px' } }, h('span', { class: 'mono' }, r), h('button', {
        class: 'btn small',
        onclick: async () => {
          st.settings = await api('setSettings', { extraEditorRoots: s.extraEditorRoots.filter((x) => x !== r) });
          await loadState(true);
        },
      }, 'Remove'))
    ),
    h('button', {
      class: 'btn small',
      onclick: async () => {
        if (await api('addEditorRoot')) await loadState(true);
      },
      html: `${icon('plus')} Add editor folder`,
    }),
    s.hiddenCount
      ? h('div', { style: { marginTop: '12px' } }, h('button', {
          class: 'btn small',
          onclick: async () => {
            await api('unhideAll');
            await loadState();
          },
        }, `Show ${s.hiddenCount} hidden project${s.hiddenCount === 1 ? '' : 's'}`))
      : null
  );
  root.append(g);
}

// ------------------------------------------------------------------------------ live updates

function onJob(job) {
  const prev = S.jobs.get(job.id);
  S.jobs.set(job.id, job);
  const finished = job.status !== 'running' && (!prev || prev.status === 'running');
  if (finished) {
    loadState().catch(() => {});
    return;
  }
  if (job.projectPath === S.selected && !S.view && (S.tab === 'build' || S.tab === 'tests')) renderMain();
  if (!prev) renderSidebar();
}

setInterval(() => {
  for (const el of document.querySelectorAll('[data-started]')) el.textContent = fmtDur((Date.now() - Number(el.getAttribute('data-started'))) / 1000);
}, 1000);

function init() {
  document.getElementById('btn-add').innerHTML = icon('plus');
  document.getElementById('btn-refresh').innerHTML = icon('refresh');
  document.getElementById('btn-add').onclick = async () => {
    const r = await api('addProject');
    if (r && r.added) {
      S.selected = r.added;
      await loadState();
    }
  };
  document.getElementById('btn-refresh').onclick = () => loadState(true);
  document.getElementById('search').oninput = (e) => {
    S.filter = e.target.value;
    renderSidebar();
  };
  if (!window.vice) {
    document.getElementById('main').append(h('div', { class: 'empty' }, 'This page runs inside Vice Terminal.'));
    return;
  }
  window.vice.on('job', onJob);
  window.vice.on('history-changed', () => {});
  window.vice.on('features', (f) => {
    if (S.state) {
      S.state.features = f;
      renderMain();
    }
  });
  window.vice.on('focus-job', ({ id }) => openJob(id).catch(() => {}));
  window.vice.on('profiles', ({ path, profiles }) => {
    const d = S.details;
    if (!d || d.path !== path) return;
    d.profiles = profiles;
    d.profilesPending = false;
    if (S.form && S.form.path === path && S.form.profile && !profiles.some((x) => x.path === S.form.profile)) S.form.profile = '';
    if (!S.view && S.tab === 'build') renderMain();
  });
  const last = readLast();
  if (last) {
    S.state = { projects: last.projects, editors: last.editors, hubFound: last.hubFound, running: [], settings: {}, features: {} };
    S.cached = true;
    S.selected = last.selected && last.projects.some((p) => p.path === last.selected) ? last.selected : null;
    if (S.selected) S.loadingDetails = S.selected;
    renderSidebar();
    renderMain();
  }
  loadState().catch(() => {});
}

init();
