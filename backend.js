'use strict';
// Unity - a Vice module: background builds, build size reports, test runs and SteamPipe upload.

const fs = require('fs');
const path = require('path');
const childProcess = require('child_process');
const vice = require('vice');
const { ipcMain, dialog, shell, clipboard } = require('electron');

const D = require('./lib/discovery');
const helper = require('./lib/helper');
const { resolveOutputDir, validateVersion } = require('./lib/cmdline');
const { JobManager } = require('./lib/jobs');
const { History } = require('./lib/history');
const { parseCompilerMessages, groupByFile, formatMessages } = require('./lib/logparse');
const { parseNUnit } = require('./lib/nunit');
const { formatBytes, formatDuration } = require('./lib/format');

const envPaths = D.defaultEnv();
const dataDir = vice.dataDir;
const jobs = new JobManager({ dataDir });
const history = new History(dataDir);

// ------------------------------------------------------------------------------ settings

const DEFAULT_SETTINGS = {
  notifyOnFinish: true,
  notifyPhone: false,
  nographics: false,
  showActivity: true,
  extraProjects: [],
  hiddenProjects: [],
  extraEditorRoots: [],
  projects: {}, // pathKey -> { target, profile, outputTemplate, development, editorExe }
};

function getSettings() {
  const s = vice.storage.get('settings', {}) || {};
  return { ...DEFAULT_SETTINGS, ...s, projects: { ...(s.projects || {}) } };
}

function saveSettings(patch) {
  const next = { ...getSettings(), ...patch };
  vice.storage.set('settings', next);
  return next;
}

function prefsFor(projectPath) {
  return getSettings().projects[D.pathKey(projectPath)] || {};
}

function setPrefs(projectPath, patch) {
  const s = getSettings();
  const k = D.pathKey(projectPath);
  s.projects[k] = { ...(s.projects[k] || {}), ...patch };
  saveSettings({ projects: s.projects });
  return s.projects[k];
}

// ------------------------------------------------------------------------------ discovery

let editorCache = null;
function getEditors(force) {
  if (!force && editorCache && Date.now() - editorCache.at < 10000) return editorCache.list;
  const s = getSettings();
  editorCache = { at: Date.now(), list: D.readEditors(envPaths, { extraRoots: s.extraEditorRoots }) };
  return editorCache.list;
}

function rawProjects() {
  const s = getSettings();
  return D.listProjects(envPaths, { extraProjects: s.extraProjects, hidden: s.hiddenProjects }).map((p) => ({ ...p, editorOverride: (s.projects[D.pathKey(p.path)] || {}).editorExe || null }));
}

/** Last activity: opened in Unity (Hub) or built / tested from Vice. */
function recent(p) {
  return Math.max(p.lastModified || 0, (p.last && p.last.endedAt) || 0);
}

function projectList() {
  const editors = getEditors();
  return rawProjects()
    .map((p) => {
      const sum = D.projectSummary(p, editors);
      const running = jobs.runningFor(p.path);
      const last = history.latest(p.path);
      return {
        ...sum,
        runningJob: running ? running.id : null,
        last: last ? { id: last.id, kind: last.kind, status: last.status, endedAt: last.endedAt, target: last.target, version: last.version } : null,
      };
    })
    .sort((a, b) => Number(!!b.runningJob) - Number(!!a.runningJob) || Number(b.exists) - Number(a.exists) || recent(b) - recent(a) || a.name.localeCompare(b.name));
}

/** Find a project by absolute path or by name (Hub title or folder name, case-insensitive). */
function resolveProject(ref) {
  if (!ref || typeof ref !== 'string') return null;
  const list = rawProjects();
  const s = ref.trim();
  if (path.isAbsolute(s)) {
    const k = D.pathKey(s);
    const hit = list.find((p) => D.pathKey(p.path) === k);
    if (hit) return hit;
    if (D.isUnityProject(s)) return { path: path.resolve(s), title: path.basename(s), source: 'path', editorOverride: prefsFor(s).editorExe || null };
    return null;
  }
  const lc = s.toLowerCase();
  return list.find((p) => p.title.toLowerCase() === lc) || list.find((p) => path.basename(p.path).toLowerCase() === lc) || null;
}

// Build profiles: scanning Assets/ for them is the slow part of opening a project (seconds on a
// cold disk), so it runs in the background. details() answers at once with the last known list
// and the UI gets 'profiles' when a fresh scan differs.
const PROFILE_TTL_MS = 60 * 1000;
const profileCache = new Map(); // pathKey -> { at, list }
const profileScans = new Map(); // pathKey -> Promise<list>

function wantsProfiles(sum) {
  return sum.exists && /^6\d{3}\./.test(sum.editorVersion);
}

function scanProfiles(projectPath) {
  const k = D.pathKey(projectPath);
  if (profileScans.has(k)) return profileScans.get(k);
  const prev = profileCache.get(k);
  const run = D.findBuildProfilesAsync(projectPath)
    .catch(() => [])
    .then((list) => {
      profileCache.set(k, { at: Date.now(), list });
      if (!prev || JSON.stringify(prev.list) !== JSON.stringify(list)) {
        try {
          vice.ui.send('profiles', { path: projectPath, profiles: list });
        } catch {
          /* UI not open */
        }
      }
      return list;
    })
    .finally(() => profileScans.delete(k));
  profileScans.set(k, run);
  return run;
}

/** Cached list right away (maybe stale or empty); starts a background rescan when it is old. */
function cachedProfiles(projectPath) {
  const hit = profileCache.get(D.pathKey(projectPath));
  if (!hit || Date.now() - hit.at > PROFILE_TTL_MS) scanProfiles(projectPath);
  return { list: hit ? hit.list : [], pending: !hit };
}

function details(projectPath) {
  const p = resolveProject(projectPath);
  if (!p) throw new Error('Unknown project: ' + projectPath);
  const editors = getEditors();
  const sum = D.projectSummary(p, editors);
  const prefs = prefsFor(p.path);
  const player = D.readPlayerSettings(p.path);
  const editor = D.findEditor(editors, sum.editorVersion, prefs.editorExe);
  const platforms = editor ? editor.platforms : [];
  const prof = wantsProfiles(sum) ? cachedProfiles(p.path) : { list: [], pending: false };
  const profiles = prof.list;
  const target = prefs.target && platforms.includes(prefs.target) ? prefs.target : platforms.includes('Win64') ? 'Win64' : platforms[0] || 'Win64';
  const version = player.bundleVersion || '0.1.0';
  const running = jobs.runningFor(p.path);
  return {
    ...sum,
    editorExe: editor ? editor.exe : null,
    player,
    platforms,
    allTargets: D.TARGET_IDS.map((id) => ({ id, label: D.TARGETS[id].label, available: platforms.includes(id) })),
    profiles,
    profilesPending: prof.pending,
    helper: sum.exists ? helper.status(p.path) : { installed: false },
    helperBundledVersion: helper.bundledVersion(),
    prefs,
    defaults: {
      target,
      // while the first scan runs, keep the saved profile; the UI drops it if the scan doesn't find it
      profile: prefs.profile && (prof.pending || profiles.some((x) => x.path === prefs.profile)) ? prefs.profile : '',
      version,
      development: !!prefs.development,
      outputTemplate: prefs.outputTemplate || 'Builds/{target}/{version}',
      outputDir: resolveOutputDir(p.path, { template: prefs.outputTemplate, target, version }),
    },
    runningJob: running ? jobs.get(running.id) : null,
    lastBuild: history.latest(p.path, 'build'),
    lastTest: history.latest(p.path, 'test'),
  };
}

// ------------------------------------------------------------------------------ jobs

function editorFor(p) {
  const editors = getEditors();
  const version = D.readProjectVersion(p.path) || p.hubVersion || '';
  const editor = D.findEditor(editors, version, prefsFor(p.path).editorExe);
  if (!editor) throw new Error(`Unity ${version || '(unknown version)'} is not installed. Install it with Unity Hub, or pick an editor in the project's Settings.`);
  return editor;
}

/**
 * Start a build. Returns { needsHelper: true, files } when the helper is not installed yet and the
 * caller hasn't confirmed (`installHelper: true`), otherwise the job snapshot.
 */
function startBuild(projectPath, opts = {}, origin = 'ui', sessionId = null) {
  const p = resolveProject(projectPath);
  if (!p) throw new Error('Unknown project: ' + projectPath);
  if (!D.isUnityProject(p.path)) throw new Error('Not a Unity project (or the folder is missing): ' + p.path);
  const editor = editorFor(p);
  const profile = opts.profile ? String(opts.profile) : '';
  const target = opts.target || (profile ? null : 'Win64');
  if (!profile && !editor.platforms.includes(target)) {
    throw new Error(`The ${D.TARGETS[target] ? D.TARGETS[target].label : target} build support module is not installed for Unity ${editor.version} (add it in Unity Hub).`);
  }
  const st = helper.status(p.path);
  if (!st.installed) {
    if (!opts.installHelper) return { needsHelper: true, files: helper.FILES.map((f) => `Packages/${helper.PACKAGE_NAME}/${f}`) };
    helper.install(p.path);
  } else if (!st.current) {
    helper.install(p.path); // already accepted once: keep it up to date
  }
  const player = D.readPlayerSettings(p.path);
  const version = validateVersion(opts.version) || player.bundleVersion || '';
  const prefs = prefsFor(p.path);
  let targetLabel = target;
  if (profile) {
    const prof = D.findBuildProfiles(p.path).find((x) => x.path === profile);
    if (!prof) throw new Error('Build profile not found: ' + profile);
    targetLabel = prof.target || prof.name;
    if (prof.target && !editor.platforms.includes(prof.target)) {
      throw new Error(`The ${D.TARGETS[prof.target].label} build support module is not installed for Unity ${editor.version} (add it in Unity Hub).`);
    }
  }
  const jobTarget = profile ? (D.TARGETS[targetLabel] ? targetLabel : null) : target;
  const outputDir = opts.outputDir && path.isAbsolute(opts.outputDir) ? path.resolve(opts.outputDir) : resolveOutputDir(p.path, { template: opts.outputTemplate || prefs.outputTemplate, target: targetLabel, version });
  const job = jobs.startBuild({
    project: { path: p.path, name: p.title },
    editorExe: editor.exe,
    editorVersion: editor.version,
    target: jobTarget,
    profile: profile || null,
    outputDir,
    version,
    development: !!opts.development,
    nographics: opts.nographics != null ? !!opts.nographics : getSettings().nographics,
    origin,
    sessionId,
    by: opts.by || null,
  });
  if (origin === 'ui') {
    const patch = { profile: profile || '', development: !!opts.development };
    if (target) patch.target = target;
    if (opts.outputTemplate) patch.outputTemplate = opts.outputTemplate;
    setPrefs(p.path, patch);
  }
  return job;
}

function startTests(projectPath, platform, origin = 'ui', sessionId = null, by = null) {
  const p = resolveProject(projectPath);
  if (!p) throw new Error('Unknown project: ' + projectPath);
  if (!D.isUnityProject(p.path)) throw new Error('Not a Unity project: ' + p.path);
  const editor = editorFor(p);
  return jobs.startTests({
    project: { path: p.path, name: p.title },
    editorExe: editor.exe,
    editorVersion: editor.version,
    platform: platform === 'PlayMode' ? 'PlayMode' : 'EditMode',
    nographics: getSettings().nographics,
    origin,
    sessionId,
    by,
  });
}

function findJob(id) {
  return jobs.get(id) || history.get(id);
}

function jobDetails(id) {
  const job = findJob(id);
  if (!job) throw new Error('Unknown job: ' + id);
  const out = { job, report: null, results: null, groups: groupByFile(job.compilerMessages || []) };
  if (job.kind === 'build' && job.reportFile) {
    try {
      out.report = JSON.parse(fs.readFileSync(job.reportFile, 'utf8'));
    } catch {
      out.report = null;
    }
  }
  if (job.kind === 'test' && job.resultsFile && job.status !== 'running') {
    try {
      out.results = parseNUnit(fs.readFileSync(job.resultsFile, 'utf8'), { projectPath: job.projectPath });
    } catch {
      out.results = null;
    }
  }
  return out;
}

function jobLabel(job) {
  if (job.kind === 'test') return `${job.platform} tests`;
  const what = job.profile ? `${path.basename(job.profile, '.asset')} profile` : D.TARGETS[job.target] ? D.TARGETS[job.target].label : job.target || 'build';
  return `${what}${job.version ? ' ' + job.version : ''}${job.development ? ' (dev)' : ''}`;
}

// ------------------------------------------------------------------------------ activity cards

const cardJobs = new Map(); // cardId -> jobId
let pendingFocus = null;

function activityAvailable() {
  return !!(vice.activity && typeof vice.activity.show === 'function') && getSettings().showActivity !== false;
}

function cardIdFor(job) {
  return `job-${job.id}`;
}

function cardItems(job) {
  const running = job.status === 'running';
  const phases = job.phases || [];
  const items = phases.map((ph, i) => {
    const last = i === phases.length - 1;
    const st = !last || ph.endedAt ? 'done' : running ? 'running' : job.status === 'cancelled' ? 'stopped' : job.status === 'failed' ? 'error' : 'done';
    const item = { id: `p${i}`, label: ph.name, status: st, startedAt: ph.startedAt };
    if (ph.detail) item.detail = ph.detail;
    if (ph.endedAt) item.durationMs = Math.max(0, ph.endedAt - ph.startedAt);
    return item;
  });
  if (!running) {
    const bits = [];
    if (job.durationSec != null) bits.push(formatDuration(job.durationSec));
    if (job.size) bits.push(formatBytes(job.size));
    if (job.tests) bits.push(`${job.tests.passed} passed, ${job.tests.failed} failed`);
    if (job.errorCount) bits.push(`${job.errorCount} compiler error${job.errorCount === 1 ? '' : 's'}`);
    items.push({
      id: 'result',
      label: job.status === 'succeeded' ? (job.kind === 'test' ? 'Tests passed' : 'Build succeeded') : job.status === 'cancelled' ? 'Cancelled' : job.kind === 'test' ? 'Tests failed' : 'Build failed',
      detail: [bits.join(' · '), job.status === 'failed' ? job.message : ''].filter(Boolean).join(' — '),
      status: job.status === 'succeeded' ? 'done' : job.status === 'cancelled' ? 'stopped' : 'error',
    });
  }
  return items;
}

function cardStatus(job) {
  return job.status === 'running' ? 'running' : job.status === 'succeeded' ? 'done' : job.status === 'cancelled' ? 'stopped' : 'error';
}

function cardActions(job) {
  if (job.status === 'running') {
    return [
      { id: 'cancel', label: 'Cancel', kind: 'danger' },
      { id: 'log', label: 'Open log' },
    ];
  }
  return [
    { id: 'report', label: job.kind === 'test' ? 'Open results' : 'Open report', kind: 'primary' },
    { id: 'log', label: 'Open log' },
  ];
}

function safeActivity(fn) {
  if (!activityAvailable()) return;
  try {
    const r = fn();
    if (r && typeof r.catch === 'function') r.catch((err) => vice.log('activity failed:', err && err.message));
  } catch (err) {
    vice.log('activity failed:', err && err.message);
  }
}

function showCard(job) {
  const id = cardIdFor(job);
  cardJobs.set(id, job.id);
  safeActivity(() =>
    vice.activity.show({
      id,
      ...(job.sessionId ? { sessionId: job.sessionId } : {}),
      title: 'Unity',
      subtitle: `${job.projectName} · ${jobLabel(job)}`,
      iconModuleId: vice.moduleId,
      status: cardStatus(job),
      items: cardItems(job),
      actions: cardActions(job),
      autoCollapseMs: 20000,
    })
  );
}

function updateCard(job) {
  if (!cardJobs.has(cardIdFor(job))) return;
  safeActivity(() => vice.activity.update(cardIdFor(job), { status: cardStatus(job), items: cardItems(job), actions: cardActions(job) }));
}

if (typeof vice.on === 'function') {
  vice.on('activity-action', ({ cardId, actionId, questionId, answer }) => {
    if (consents.has(cardId)) {
      const c = consents.get(cardId);
      if (questionId) c.resolve(answer === CONSENT_YES);
      else if (actionId === 'vice:dismiss') c.resolve(false);
      return;
    }
    const jobId = cardJobs.get(cardId);
    if (!jobId) return;
    if (actionId === 'vice:dismiss') {
      cardJobs.delete(cardId);
      return;
    }
    if (actionId === 'cancel') jobs.cancel(jobId);
    else if (actionId === 'log') openLog(jobId).catch(() => {});
    else if (actionId === 'report') focusJob(jobId);
  });
}

function focusJob(jobId) {
  // A tab that is open gets the event; a tab that opens now asks for it with 'state'.
  const open = vice.ui && typeof vice.ui.isOpen === 'function' && vice.ui.isOpen();
  pendingFocus = open ? null : jobId;
  vice.ui.send('focus-job', { id: jobId });
  Promise.resolve(vice.ui.open()).catch(() => {});
}

// ------------------------------------------------------------------------------ job events

const lastSent = new Map();
jobs.on('started', (job) => {
  vice.ui.send('job', job);
  showCard(job);
});
jobs.on('update', (job) => {
  const t = Date.now();
  if (t - (lastSent.get(job.id) || 0) < 250) return;
  lastSent.set(job.id, t);
  vice.ui.send('job', job);
  updateCard(job);
});
jobs.on('finished', (job) => {
  lastSent.delete(job.id);
  history.add(job);
  vice.ui.send('job', job);
  vice.ui.send('history-changed', { projectPath: job.projectPath });
  updateCard(job);
  notifyFinished(job);
});

function notifyFinished(job) {
  const s = getSettings();
  if (!s.notifyOnFinish || job.status === 'cancelled' || typeof vice.notify !== 'function') return;
  const ok = job.status === 'succeeded';
  const title = job.kind === 'test' ? (ok ? 'Unity tests passed' : 'Unity tests failed') : ok ? 'Unity build succeeded' : 'Unity build failed';
  const bits = [job.projectName, jobLabel(job)];
  if (job.durationSec != null) bits.push(formatDuration(job.durationSec));
  if (ok && job.size) bits.push(formatBytes(job.size));
  if (job.tests) bits.push(`${job.tests.passed}/${job.tests.total} passed`);
  let body = bits.join(' · ');
  if (!ok && job.message) body += `\n${job.message}`;
  Promise.resolve(vice.notify(title, body, { webhook: !!s.notifyPhone })).catch((err) => vice.log('notify failed:', err && err.message));
}

// ------------------------------------------------------------------------------ actions

async function openPreview(file, line) {
  if (!file || !path.isAbsolute(file) || /^\\\\/.test(file)) throw new Error('Not a local absolute path: ' + file);
  if (!fs.existsSync(file)) throw new Error('File not found: ' + file);
  await vice.workspace.openPreview(file, Number(line) > 0 ? Number(line) : undefined);
}

async function openLog(jobId) {
  const job = findJob(jobId);
  if (!job) throw new Error('Unknown job: ' + jobId);
  await openPreview(job.logFile);
}

function openInUnity(projectPath) {
  const p = resolveProject(projectPath);
  if (!p) throw new Error('Unknown project: ' + projectPath);
  if (D.lockState(p.path) === 'open') return { alreadyOpen: true };
  if (jobs.runningFor(p.path)) throw new Error('A background build or test run is using this project right now.');
  const editor = editorFor(p);
  const child = childProcess.spawn(editor.exe, ['-projectPath', p.path], { detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', (err) => vice.log('open in Unity failed:', err.message));
  child.unref();
  return { started: true, version: editor.version };
}

function editorLogErrors(projectPath) {
  const file = path.join(envPaths.localAppData, 'Unity', 'Editor', 'Editor.log');
  let text = '';
  try {
    const st = fs.statSync(file);
    const fd = fs.openSync(file, 'r');
    try {
      const len = Math.min(st.size, 32 * 1024 * 1024);
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, st.size - len);
      text = buf.toString('utf8', 0, n);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { file, exists: false, messages: [], groups: [] };
  }
  // The Editor.log belongs to whichever project the Editor opened last.
  const m = /^(?:-projectpath|Successfully changed project path to:)\s*\r?\n?\s*(.+)$/im.exec(text);
  const messages = parseCompilerMessages(text, { projectPath });
  return { file, exists: true, logProject: m ? m[1].trim() : null, messages, groups: groupByFile(messages) };
}

async function steampipe(jobId) {
  const job = findJob(jobId);
  if (!job || job.kind !== 'build' || job.status !== 'succeeded') throw new Error('Pick a successful build first.');
  const text = job.outputDir;
  try {
    clipboard.writeText(text);
  } catch {
    /* ignore */
  }
  if (!vice.modules.isAvailable('steampipe-uploader')) return { opened: false, folder: job.outputDir, version: job.version };
  await vice.modules.open('steampipe-uploader');
  // TODO: call a `prepareUpload({ folder, version, target })` export once SteamPipe Uploader offers one.
  return { opened: true, folder: job.outputDir, version: job.version };
}

function features() {
  const avail = (id) => {
    try {
      return !!(vice.modules && vice.modules.isAvailable(id));
    } catch {
      return false;
    }
  };
  return { activity: !!(vice.activity && typeof vice.activity.show === 'function'), steampipe: avail('steampipe-uploader'), agentTools: avail('agent-tools') };
}

function publicSettings() {
  const s = getSettings();
  return { notifyOnFinish: s.notifyOnFinish, notifyPhone: s.notifyPhone, nographics: s.nographics, showActivity: s.showActivity, extraEditorRoots: s.extraEditorRoots, hiddenCount: s.hiddenProjects.length };
}

const api = {
  state() {
    const focus = pendingFocus;
    pendingFocus = null;
    return {
      projects: projectList(),
      editors: getEditors().map((e) => ({ version: e.version, exe: e.exe, platforms: e.platforms, source: e.source })),
      running: jobs.running(),
      settings: publicSettings(),
      features: features(),
      focusJob: focus,
      hubFound: fs.existsSync(path.join(D.hubDir(envPaths), 'projects-v1.json')),
    };
  },
  refresh() {
    getEditors(true);
    return api.state();
  },
  async addProject() {
    const r = await dialog.showOpenDialog({ title: 'Add a Unity project folder', properties: ['openDirectory'] });
    if (!r || r.canceled || !r.filePaths || !r.filePaths[0]) return { canceled: true };
    const dir = path.resolve(r.filePaths[0]);
    if (!D.isUnityProject(dir)) throw new Error('That folder is not a Unity project (no Assets/ and ProjectSettings/ProjectVersion.txt).');
    const s = getSettings();
    const k = D.pathKey(dir);
    const extra = s.extraProjects.filter((x) => D.pathKey(x) !== k).concat(dir);
    saveSettings({ extraProjects: extra, hiddenProjects: s.hiddenProjects.filter((x) => D.pathKey(x) !== k) });
    return { added: dir };
  },
  hideProject(projectPath) {
    const s = getSettings();
    const k = D.pathKey(projectPath);
    if (s.extraProjects.some((x) => D.pathKey(x) === k)) saveSettings({ extraProjects: s.extraProjects.filter((x) => D.pathKey(x) !== k) });
    else saveSettings({ hiddenProjects: s.hiddenProjects.concat(path.resolve(projectPath)) });
    return true;
  },
  unhideAll() {
    saveSettings({ hiddenProjects: [] });
    return true;
  },
  details: (p) => details(p),
  /** Fresh build profile scan (awaits it). */
  async profiles(p) {
    const proj = resolveProject(p);
    if (!proj) throw new Error('Unknown project: ' + p);
    return scanProfiles(proj.path);
  },
  setPrefs: (p, patch) => {
    const allowed = {};
    for (const k of ['target', 'profile', 'outputTemplate', 'development', 'editorExe']) if (patch && k in patch) allowed[k] = patch[k];
    return setPrefs(p, allowed);
  },
  openInUnity: (p) => openInUnity(p),
  async openFolder(p) {
    const err = await shell.openPath(p);
    if (err) throw new Error(err);
    return true;
  },
  installHelper(p) {
    const proj = resolveProject(p);
    if (!proj) throw new Error('Unknown project');
    return { written: helper.install(proj.path), status: helper.status(proj.path) };
  },
  removeHelper(p) {
    const proj = resolveProject(p);
    if (!proj) throw new Error('Unknown project');
    if (jobs.runningFor(proj.path)) throw new Error('A build is running for this project.');
    helper.remove(proj.path);
    return helper.status(proj.path);
  },
  startBuild: (p, opts) => startBuild(p, opts || {}, 'ui'),
  startTests: (p, platform) => startTests(p, platform, 'ui'),
  cancel: (id) => jobs.cancel(id),
  job: (id) => jobDetails(id),
  history: (p) => history.list(p),
  clearHistory: (p) => history.clear(p),
  openLog: (id) => openLog(id),
  openFile: (file, line) => openPreview(file, line),
  async openOutput(id) {
    const job = findJob(id);
    if (!job || !job.outputDir) throw new Error('No output folder.');
    const err = await shell.openPath(fs.existsSync(job.outputDir) ? job.outputDir : path.dirname(job.outputDir));
    if (err) throw new Error(err);
    return true;
  },
  editorLog: (p) => editorLogErrors(p),
  steampipe: (id) => steampipe(id),
  copy(text) {
    clipboard.writeText(String(text || ''));
    return true;
  },
  async browseFolder(defaultPath) {
    const r = await dialog.showOpenDialog({ title: 'Build output folder', defaultPath: defaultPath || undefined, properties: ['openDirectory', 'createDirectory'] });
    if (!r || r.canceled || !r.filePaths || !r.filePaths[0]) return null;
    return r.filePaths[0];
  },
  async addEditorRoot() {
    const r = await dialog.showOpenDialog({ title: 'Folder that contains Unity editors (e.g. D:\\Unity\\Editors)', properties: ['openDirectory'] });
    if (!r || r.canceled || !r.filePaths || !r.filePaths[0]) return null;
    const s = getSettings();
    saveSettings({ extraEditorRoots: [...new Set([...s.extraEditorRoots, r.filePaths[0]])] });
    getEditors(true);
    return r.filePaths[0];
  },
  setSettings(patch) {
    const allowed = {};
    for (const k of ['notifyOnFinish', 'notifyPhone', 'nographics', 'showActivity']) if (patch && k in patch) allowed[k] = !!patch[k];
    if (patch && Array.isArray(patch.extraEditorRoots)) allowed.extraEditorRoots = patch.extraEditorRoots.filter((x) => typeof x === 'string');
    saveSettings(allowed);
    if (allowed.extraEditorRoots) getEditors(true);
    return publicSettings();
  },
};

ipcMain.handle('api', async (_event, method, ...args) => {
  const fn = Object.prototype.hasOwnProperty.call(api, method) ? api[method] : null;
  if (!fn) throw new Error('Unknown method: ' + method);
  return fn(...args);
});

// ------------------------------------------------------------------------------ Agent Tools (optional)

const CONSENT_YES = 'Add and build';
const CONSENT_NO = 'Cancel';
/** Claude Code moves tool calls that run > 120 s to the background; ask well within that. */
const CONSENT_WAIT_MS = Number(process.env.VICE_UNITY_CONSENT_WAIT_MS) || 90 * 1000;
const consents = new Map(); // cardId -> { promise, resolve, projectPath }

/**
 * Ask the user, on an activity card next to the agent, whether the build helper may be added to
 * the project. Resolves true (installed) / false (declined) / null (no answer yet - the card stays
 * open; a later "yes" still installs it so the agent's retry works).
 */
function askHelperConsent(p, sessionId, who = 'An agent') {
  if (!activityAvailable()) return Promise.resolve(null);
  const id = 'consent-' + Buffer.from(p.path.toLowerCase()).toString('base64url').slice(-40);
  let entry = consents.get(id);
  if (!entry) {
    let resolve;
    const promise = new Promise((r) => (resolve = r));
    entry = { promise, resolve: null, projectPath: p.path };
    entry.resolve = (yes) => {
      if (!consents.has(id)) return;
      consents.delete(id);
      let installed = false;
      if (yes) {
        try {
          helper.install(p.path);
          installed = true;
        } catch (err) {
          vice.log('helper install failed:', err && err.message);
        }
      }
      safeActivity(() => vice.activity.close(id));
      resolve(yes ? installed : false);
    };
    consents.set(id, entry);
    safeActivity(() =>
      vice.activity.show({
        id,
        ...(sessionId ? { sessionId } : {}),
        title: 'Unity',
        subtitle: `${p.title} · build helper`,
        iconModuleId: vice.moduleId,
        status: 'waiting',
        question: {
          id: 'helper',
          text:
            `${who} wants to build "${p.title}". Vice needs its small build helper in the project first: ` +
            `Packages/${helper.PACKAGE_NAME} (${helper.FILES.length} editor-only files; remove it any time from the Unity tab).`,
          options: [CONSENT_YES, CONSENT_NO],
        },
      })
    );
    vice.notify('Unity: approve the build helper', `${who} wants to build "${p.title}" - answer on the activity card.`);
  }
  return Promise.race([entry.promise, new Promise((r) => setTimeout(() => r(null), CONSENT_WAIT_MS).unref?.())]);
}

const TOOLS = [
  {
    name: 'build',
    description:
      'Build a Unity project in the background (batch mode, Vice build helper) and wait for the result. ' +
      'Returns result, duration, size, output folder and the first compiler errors.',
    inputSchema: {
      type: 'object',
      properties: {
        project: { type: 'string', description: 'Project name (as in Unity Hub) or absolute project folder.' },
        target: { type: 'string', enum: D.TARGET_IDS, description: 'Default: the last target used in Vice, else Win64.' },
        version: { type: 'string', description: 'Sets PlayerSettings.bundleVersion. Default: current version.' },
        development: { type: 'boolean' },
      },
      required: ['project'],
    },
    timeoutMs: 30 * 60 * 1000,
    openUi: true,
    // Relevance hint for a future Agent Tools feature (ignored today): only offer this tool in
    // agent sessions whose folder is a Unity project.
    when: { files: ['ProjectSettings/ProjectVersion.txt'] },
  },
];

const toolCalls = new Map(); // callId -> jobId

vice.exports.handle('tool:build', async (_ctx, args = {}, meta = {}) => {
  const p = resolveProject(String(args.project || ''));
  if (!p) {
    const names = rawProjects().map((x) => x.title).slice(0, 20);
    throw new Error(`Unknown Unity project "${args.project}". Known projects: ${names.join(', ') || '(none)'}.`);
  }
  if (!helper.status(p.path).installed) {
    const ok = await askHelperConsent(p, meta.sessionId || null);
    if (ok === false) {
      throw new Error(`The user declined adding the Vice build helper to "${p.title}", so it can't be built from here. Don't retry unless the user asks.`);
    }
    if (ok === null) {
      throw new Error(
        activityAvailable()
          ? `Waiting for the user to approve adding the Vice build helper to "${p.title}" (question on the Unity activity card in Vice, ` +
              'next to your terminal). Tell the user, then call this tool again once they have answered.'
          : `The Vice build helper is not installed in "${p.title}". Ask the user to start one build from the Unity tab in Vice ` +
              '(it asks before adding Packages/com.vice.build to the project).'
      );
    }
  }
  let target = args.target;
  if (!target) {
    const d = details(p.path);
    target = d.defaults.target;
  }
  const job = startBuild(p.path, { target, version: args.version, development: !!args.development }, 'agent', meta.sessionId || null);
  if (job.needsHelper) throw new Error('The Vice build helper is not installed.');
  if (meta.callId) toolCalls.set(meta.callId, job.id);
  const limit = 29.5 * 60 * 1000;
  const done = await Promise.race([jobs.wait(job.id), new Promise((r) => setTimeout(() => r(null), limit).unref?.())]);
  if (meta.callId) toolCalls.delete(meta.callId);
  if (!done) {
    return { result: 'running', jobId: job.id, message: 'The build is still running; the user can follow it in the Unity tab of Vice.' };
  }
  const errors = (done.compilerMessages || []).filter((m) => m.severity === 'error');
  return {
    result: done.status,
    message: done.message,
    project: done.projectName,
    target: done.target,
    version: done.version,
    durationSec: done.durationSec,
    size: done.size,
    sizeText: done.size ? formatBytes(done.size) : '',
    outputDir: done.outputDir,
    outputPath: done.outputPath,
    errors: formatMessages(errors, 20),
    errorCount: errors.length,
  };
});

vice.exports.handle('tool:$cancel', (_ctx, { callId } = {}) => {
  const jobId = toolCalls.get(callId);
  if (jobId) jobs.cancel(jobId);
  return !!jobId;
});

async function registerTools() {
  try {
    if (!vice.modules.isAvailable('agent-tools')) return;
    await vice.modules.call('agent-tools', 'registerTools', [TOOLS]);
  } catch (err) {
    vice.log('agent-tools registration skipped:', err && (err.code || err.message));
  }
}
registerTools();
vice.on('modules-change', () => {
  registerTools();
  vice.ui.send('features', features());
});

// ------------------------------------------------------------------------------ exports for other modules
// vice.modules.call('unity', <name>, [args]) - e.g. Build Pipeline. The caller must list "unity" in
// "uses" or "requires" of its vice-module.json. The build helper is never added silently: without it
// `build` asks on an activity card (askConsent, default) or rejects with code NEEDS_HELPER.

function moduleError(message, code) {
  return Object.assign(new Error(message), { code });
}

function callerOf(from) {
  let list = [];
  try {
    list = vice.modules.list() || [];
  } catch {
    list = [];
  }
  const m = list.find((x) => x && x.id === from);
  if (!m || ![...(m.uses || []), ...(m.requires || [])].includes(vice.moduleId)) {
    throw moduleError(`Module "${from}" must list "${vice.moduleId}" in "uses" or "requires" in its vice-module.json to call the Unity module.`, 'NOT_ALLOWED');
  }
  return m;
}

function readTail(file, maxLines) {
  try {
    const st = fs.statSync(file);
    const len = Math.min(st.size, 64 * 1024);
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, st.size - len);
      const lines = buf.toString('utf8', 0, n).split(/\r?\n/);
      if (len < st.size) lines.shift(); // partial first line
      while (lines.length && !lines[lines.length - 1]) lines.pop();
      return lines.slice(-maxLines);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return [];
  }
}

/** Compact job view for other modules. */
function moduleJob(job) {
  const errors = (job.compilerMessages || []).filter((m) => m.severity === 'error');
  const out = {
    jobId: job.id,
    kind: job.kind,
    status: job.status,
    message: job.message || '',
    project: job.projectName,
    projectPath: job.projectPath,
    target: job.target || null,
    version: job.version || '',
    development: !!job.development,
    phase: job.phase || '',
    detail: job.detail || '',
    startedAt: job.startedAt,
    endedAt: job.endedAt || null,
    durationSec: job.durationSec,
    size: job.size || 0,
    sizeText: job.size ? formatBytes(job.size) : '',
    outputDir: job.outputDir || null,
    outputPath: job.outputPath || null,
    logFile: job.logFile,
    errorCount: errors.length,
    errors: formatMessages(errors, 20),
  };
  if (job.tests) out.tests = job.tests;
  return out;
}

const moduleJobs = new Map(); // jobId -> calling module id

async function waitOrReturn(job, wait) {
  if (!wait) return moduleJob(job);
  const limit = 29.5 * 60 * 1000; // vice.modules.call allows up to 30 min
  const done = await Promise.race([jobs.wait(job.id), new Promise((r) => setTimeout(() => r(null), limit).unref?.())]);
  return moduleJob(done || jobs.get(job.id) || job);
}

const moduleApi = {
  projects() {
    const editors = getEditors();
    return rawProjects().map((p) => {
      const sum = D.projectSummary(p, editors);
      const prefs = prefsFor(p.path);
      const editor = sum.exists ? D.findEditor(editors, sum.editorVersion, prefs.editorExe) : null;
      const platforms = editor ? editor.platforms : [];
      const target = prefs.target && platforms.includes(prefs.target) ? prefs.target : platforms.includes('Win64') ? 'Win64' : platforms[0] || 'Win64';
      const player = sum.exists ? D.readPlayerSettings(p.path) : {};
      return {
        title: p.title,
        path: p.path,
        exists: !!sum.exists,
        editorVersion: sum.editorVersion || '',
        editorInstalled: !!editor,
        platforms,
        helperInstalled: sum.exists ? helper.status(p.path).installed : false,
        running: !!jobs.runningFor(p.path),
        defaults: {
          target,
          version: player.bundleVersion || '',
          development: !!prefs.development,
          outputTemplate: prefs.outputTemplate || 'Builds/{target}/{version}',
        },
      };
    });
  },

  /** { project, target?, version?, development?, outputDir?, wait? = true, askConsent? = true, sessionId? } */
  async build(from, args = {}) {
    const caller = callerOf(from);
    const p = resolveProject(String(args.project || ''));
    if (!p) throw moduleError(`Unknown Unity project "${args.project}". Known projects: ${rawProjects().map((x) => x.title).join(', ') || '(none)'}.`, 'UNKNOWN_PROJECT');
    if (args.outputDir != null && args.outputDir !== '' && (typeof args.outputDir !== 'string' || !path.isAbsolute(args.outputDir) || /^\\\\/.test(args.outputDir))) {
      throw moduleError('outputDir must be an absolute local folder.', 'BAD_ARGS');
    }
    if (D.isUnityProject(p.path) && !helper.status(p.path).installed) {
      const ok = args.askConsent === false ? null : await askHelperConsent(p, args.sessionId || null, caller.name || from);
      if (ok === false) throw moduleError(`The user declined adding the Vice build helper to "${p.title}".`, 'HELPER_DECLINED');
      if (ok !== true) {
        throw moduleError(
          `"${p.title}" doesn't have the Vice build helper (Packages/${helper.PACKAGE_NAME}) yet. Approve it on the Unity activity card, or run one build from the Unity tab.`,
          'NEEDS_HELPER'
        );
      }
    }
    const job = startBuild(
      p.path,
      { target: args.target, version: args.version, development: !!args.development, outputDir: args.outputDir || undefined, by: caller.name || from },
      'module',
      args.sessionId || null
    );
    if (job.needsHelper) throw moduleError('The Vice build helper is not installed.', 'NEEDS_HELPER');
    moduleJobs.set(job.id, from);
    return waitOrReturn(job, args.wait !== false);
  },

  /** { project, platform?: 'EditMode' | 'PlayMode', wait? = true } */
  async test(from, args = {}) {
    const caller = callerOf(from);
    const p = resolveProject(String(args.project || ''));
    if (!p) throw moduleError(`Unknown Unity project "${args.project}".`, 'UNKNOWN_PROJECT');
    const job = startTests(p.path, args.platform, 'module', args.sessionId || null, caller.name || from);
    moduleJobs.set(job.id, from);
    return waitOrReturn(job, args.wait !== false);
  },

  /** { jobId, logLines? (<= 200) } -> the job (running or finished) and the last lines of its log. */
  job(from, args = {}) {
    callerOf(from);
    const job = findJob(String(args.jobId || ''));
    if (!job) throw moduleError('Unknown job: ' + args.jobId, 'UNKNOWN_JOB');
    const n = Math.max(0, Math.min(200, Number(args.logLines) || 30));
    return { ...moduleJob(job), logTail: n ? readTail(job.logFile, n) : [] };
  },

  /** { jobId } - only jobs the calling module started. */
  cancel(from, args = {}) {
    callerOf(from);
    const id = String(args.jobId || '');
    if (moduleJobs.get(id) !== from) throw moduleError('Only jobs your module started can be cancelled from here.', 'NOT_ALLOWED');
    return { cancelled: !!jobs.cancel(id) };
  },
};

for (const name of Object.keys(moduleApi)) {
  vice.exports.handle(name, (ctx, args) => {
    const from = ctx && ctx.from;
    if (name === 'projects') callerOf(from);
    return moduleApi[name](from, args && typeof args === 'object' ? args : {});
  });
}

// ------------------------------------------------------------------------------ lifecycle

const { app } = require('electron');
app.on('before-quit', () => jobs.shutdown());

module.exports = { api, TOOLS, moduleApi }; // for tests
