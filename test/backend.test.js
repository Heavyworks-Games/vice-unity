'use strict';
// backend.js with mocked `vice` / `electron` modules, a fake Unity Hub + editor + project in a temp
// folder, and testkit/fake-unity.js standing in for Unity.exe.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const Module = require('module');
const childProcess = require('child_process');

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vice-unity-backend-'));
const env = { APPDATA: path.join(root, 'Roaming'), LOCALAPPDATA: path.join(root, 'Local'), ProgramFiles: path.join(root, 'PF') };
Object.assign(process.env, env);

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
const VERSION = '6000.3.26f1';
const editorExe = path.join(env.ProgramFiles, 'Unity', 'Hub', 'Editor', VERSION, 'Editor', 'Unity.exe');
write(editorExe, 'MZ');
fs.mkdirSync(path.join(path.dirname(editorExe), 'Data', 'PlaybackEngines', 'WindowsStandaloneSupport'), { recursive: true });
const project = path.join(root, 'Projects', 'Space Game');
fs.mkdirSync(path.join(project, 'Assets'), { recursive: true });
fs.mkdirSync(path.join(project, 'Packages'), { recursive: true });
write(path.join(project, 'ProjectSettings', 'ProjectVersion.txt'), `m_EditorVersion: ${VERSION}\n`);
write(path.join(project, 'ProjectSettings', 'ProjectSettings.asset'), 'PlayerSettings:\n  productName: Space Game\n  bundleVersion: 0.7.0\n');
write(path.join(env.APPDATA, 'UnityHub', 'projects-v1.json'), JSON.stringify({ schema_version: 'v1', data: { [project]: { title: 'Space Game', path: project, version: VERSION } } }));

// --- fake Unity: any spawn of our fake Unity.exe runs testkit/fake-unity.js instead
let fakeMode = 'build-ok';
const realSpawn = childProcess.spawn;
childProcess.spawn = (exe, args, opts) => {
  if (exe === editorExe) return realSpawn(process.execPath, [path.join(__dirname, '..', 'testkit', 'fake-unity.js'), fakeMode, ...args], opts);
  return realSpawn(exe, args, opts);
};

// --- mocks
const handlers = {};
const sent = [];
const cards = new Map();
const cardLog = [];
const notifications = [];
const exportsMap = {};
const viceListeners = {};
const modulesAvail = { 'agent-tools': true, 'steampipe-uploader': true };
const calls = [];
const opened = [];
const clipboard = { text: '' };
const storage = {};
const vice = {
  moduleId: 'unity',
  moduleDir: path.join(__dirname, '..'),
  dataDir: path.join(root, 'data'),
  ui: { send: (ch, payload) => sent.push([ch, payload]), open: async () => opened.push('self'), isOpen: () => false },
  notify: async (title, body, opts) => notifications.push({ title, body, opts }),
  storage: { get: (k, f) => (k in storage ? JSON.parse(JSON.stringify(storage[k])) : f), set: (k, v) => (storage[k] = JSON.parse(JSON.stringify(v))), delete: (k) => delete storage[k] },
  activity: {
    show: async (card) => {
      cards.set(card.id, card);
      cardLog.push(['show', card]);
      return card.id;
    },
    update: async (id, patch) => {
      if (cards.has(id)) cards.set(id, { ...cards.get(id), ...patch });
      cardLog.push(['update', id, patch]);
    },
    close: async (id) => cards.delete(id),
  },
  workspace: { openPreview: async (p, line) => opened.push(['preview', p, line]) },
  exports: { handle: (name, fn) => (exportsMap[name] = fn), remove: () => {} },
  modules: {
    isAvailable: (id) => !!modulesAvail[id],
    call: async (...a) => {
      calls.push(a);
      return { registered: ['unity_build'], rejected: [] };
    },
    open: async (id) => opened.push(['module', id]),
    list: () => [
      { id: 'build-pipeline', name: 'Build Pipeline', uses: ['unity'], requires: [] },
      { id: 'stranger', name: 'Stranger', uses: [], requires: [] },
    ],
  },
  on: (ev, cb) => ((viceListeners[ev] = viceListeners[ev] || []).push(cb), () => {}),
  log: () => {},
};
const electron = {
  ipcMain: { handle: (ch, fn) => (handlers[ch] = fn) },
  dialog: { showOpenDialog: async () => ({ canceled: true, filePaths: [] }) },
  shell: { openPath: async () => '' },
  clipboard: { writeText: (t) => (clipboard.text = t), readText: () => clipboard.text },
  app: { on: () => {} },
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'vice') return vice;
  if (request === 'electron') return electron;
  return origLoad.call(this, request, parent, isMain);
};

const backend = require('../backend');
const call = (method, ...args) => handlers.api({}, method, ...args);
const waitFor = async (fn, ms = 10000) => {
  const t0 = Date.now();
  while (Date.now() - t0 < ms) {
    const v = fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('timeout');
};

test('registers the build tool with Agent Tools (incl. the "when" relevance hint)', async () => {
  await waitFor(() => calls.length);
  const [id, name, [specs]] = calls[0];
  assert.equal(id, 'agent-tools');
  assert.equal(name, 'registerTools');
  assert.equal(specs.length, 1);
  assert.equal(specs[0].name, 'build');
  assert.deepEqual(specs[0].when, { files: ['ProjectSettings/ProjectVersion.txt'] });
  assert.equal(specs[0].timeoutMs, 30 * 60 * 1000);
  assert.deepEqual(specs[0].inputSchema.required, ['project']);
  assert.equal(typeof exportsMap['tool:build'], 'function');
  assert.equal(typeof exportsMap['tool:$cancel'], 'function');
  assert.equal(backend.TOOLS[0].name, 'build');
});

test('state + details from the fake Hub', async () => {
  const st = await call('state');
  assert.equal(st.hubFound, true);
  assert.deepEqual(st.projects.map((p) => [p.name, p.editorVersion, p.editorInstalled, p.open]), [['Space Game', VERSION, true, false]]);
  assert.deepEqual(st.editors.map((e) => [e.version, e.platforms]), [[VERSION, ['Win64']]]);
  assert.equal(st.features.activity, true);
  assert.equal(st.features.steampipe, true);
  const d = await call('details', project);
  assert.equal(d.player.bundleVersion, '0.7.0');
  assert.equal(d.defaults.target, 'Win64');
  assert.equal(d.defaults.outputDir, path.join(project, 'Builds', 'Win64', '0.7.0'));
  assert.equal(d.helper.installed, false);
  assert.deepEqual(d.allTargets.filter((t) => t.available).map((t) => t.id), ['Win64']);
});

const answerConsent = async (answer) => {
  const card = await waitFor(() => Array.from(cards.values()).find((c) => c.id.startsWith('consent-') && c.question));
  for (const cb of viceListeners['activity-action'] || []) cb({ cardId: card.id, questionId: card.question.id, answer });
  return card;
};

test('the agent tool asks for the build helper on an activity card; "Cancel" refuses without writing', async () => {
  const p = exportsMap['tool:build']({ from: 'agent-tools' }, { project: 'Space Game' }, { sessionId: 'sess-0' });
  const card = await answerConsent('Cancel');
  assert.equal(card.sessionId, 'sess-0', 'consent card sits next to the agent');
  assert.match(card.question.text, /Packages\/com\.vice\.build/);
  await assert.rejects(p, /declined adding the Vice build helper/);
  assert.equal(cards.has(card.id), false, 'consent card closed');
  assert.equal(fs.existsSync(path.join(project, 'Packages', 'com.vice.build')), false, 'nothing written');
  await assert.rejects(exportsMap['tool:build']({ from: 'agent-tools' }, { project: 'Nope' }, {}), /Unknown Unity project "Nope"\. Known projects: Space Game/);
});

test('UI build: helper consent, live job, card, notification, history, report, SteamPipe hand-off', async () => {
  await assert.rejects(call('startBuild', project, { target: 'Linux64' }), /Linux build support module is not installed/);
  const first = await call('startBuild', project, { target: 'Win64', version: '0.8.0' });
  assert.equal(first.needsHelper, true);
  assert.deepEqual(first.files, ['Packages/com.vice.build/package.json', 'Packages/com.vice.build/README.md', 'Packages/com.vice.build/Editor/Vice.Build.Editor.asmdef', 'Packages/com.vice.build/Editor/ViceBuild.cs']);
  assert.equal(fs.existsSync(path.join(project, 'Packages', 'com.vice.build')), false, 'nothing written before consent');
  fakeMode = 'build-ok';
  const job = await call('startBuild', project, { target: 'Win64', version: '0.8.0', installHelper: true, development: true });
  assert.equal(job.status, 'running');
  assert.equal(fs.existsSync(path.join(project, 'Packages', 'com.vice.build', 'Editor', 'ViceBuild.cs')), true);
  assert.equal(job.outputDir, path.join(project, 'Builds', 'Win64', '0.8.0'));
  const card = cards.get(`job-${job.id}`);
  assert.ok(card, 'activity card shown');
  assert.equal(card.title, 'Unity');
  assert.equal(card.sessionId, undefined, 'UI builds sit in the window corner');
  assert.match(card.subtitle, /Space Game · Windows 0\.8\.0 \(dev\)/);
  assert.deepEqual(card.actions.map((a) => a.id), ['cancel', 'log']);
  assert.equal(card.autoCollapseMs, 20000);

  const n = await waitFor(() => notifications.find((x) => x.title.startsWith('Unity build ')));
  assert.equal(n.title, 'Unity build succeeded');
  assert.match(n.body, /Space Game · Windows 0\.8\.0 \(dev\)/);
  assert.deepEqual(n.opts, { webhook: false });
  const finalCard = cards.get(`job-${job.id}`);
  assert.equal(finalCard.status, 'done');
  assert.deepEqual(finalCard.actions.map((a) => a.id), ['report', 'log']);
  assert.equal(finalCard.items[finalCard.items.length - 1].label, 'Build succeeded');

  const hist = await call('history', project);
  assert.equal(hist.length, 1);
  const det = await call('job', job.id);
  assert.equal(det.job.status, 'succeeded');
  assert.ok(det.report.sizeByType.length > 0);
  const d = await call('details', project);
  assert.equal(d.prefs.target, 'Win64');
  assert.equal(d.prefs.development, true);
  assert.equal(d.helper.installed, true);

  const sp = await call('steampipe', job.id);
  assert.deepEqual(sp, { opened: true, folder: job.outputDir, version: '0.8.0' });
  assert.deepEqual(opened.pop(), ['module', 'steampipe-uploader']);
  assert.equal(clipboard.text, job.outputDir);

  // card buttons: "Open report" focuses our tab on the job, "Open log" previews the log
  for (const cb of viceListeners['activity-action']) cb({ cardId: `job-${job.id}`, actionId: 'report' });
  assert.ok(sent.some(([ch, p]) => ch === 'focus-job' && p.id === job.id));
  for (const cb of viceListeners['activity-action']) cb({ cardId: `job-${job.id}`, actionId: 'log' });
  await waitFor(() => opened.some((o) => Array.isArray(o) && o[0] === 'preview'));
});

test('agent tool build: waits for the result, reports errors, anchors the card to the session', async () => {
  fakeMode = 'build-compile-error';
  const res = await exportsMap['tool:build']({ from: 'agent-tools' }, { project: 'space game', version: '0.9.0' }, { callId: 'c1', sessionId: 'sess-1' });
  assert.equal(res.result, 'failed');
  assert.equal(res.errorCount, 1);
  assert.deepEqual(res.errors, ["Assets/Scripts/Broken.cs:2: CS0103 The name 'undefinedThing' does not exist in the current context"]);
  assert.equal(res.target, 'Win64');
  const shown = cardLog.filter(([k, c]) => k === 'show' && c.sessionId === 'sess-1');
  assert.equal(shown.length, 1);
  const hist = await call('history', project);
  assert.equal(hist[0].origin, 'agent');
  assert.equal(notifications[notifications.length - 1].title, 'Unity build failed');
});

test('agent tool cancel ($cancel) stops the build', async () => {
  fakeMode = 'hang';
  const p = exportsMap['tool:build']({ from: 'agent-tools' }, { project: project }, { callId: 'c2' });
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(await exportsMap['tool:$cancel']({ from: 'agent-tools' }, { callId: 'c2' }), true);
  const res = await p;
  assert.equal(res.result, 'cancelled');
});

test('tests from the UI, Editor.log errors, open file validation, settings', async () => {
  fakeMode = 'tests';
  const j = await call('startTests', project, 'EditMode');
  await waitFor(() => notifications.some((n) => n.title === 'Unity tests failed'));
  const det = await call('job', j.id);
  assert.equal(det.results.failures.length, 1);
  write(path.join(env.LOCALAPPDATA, 'Unity', 'Editor', 'Editor.log'), `-projectpath\n${project}\nAssets/X.cs(3,4): error CS1002: ; expected\n`);
  const el = await call('editorLog', project);
  assert.equal(el.messages.length, 1);
  assert.equal(el.messages[0].file, path.join(project, 'Assets', 'X.cs'));
  await assert.rejects(call('openFile', '\\\\server\\share\\a.cs', 1), /Not a local absolute path/);
  await assert.rejects(call('openFile', path.join(project, 'nope.cs'), 1), /File not found/);
  const s = await call('setSettings', { notifyPhone: true, bogus: 1 });
  assert.equal(s.notifyPhone, true);
  assert.equal('bogus' in s, false);
  await call('removeHelper', project);
  assert.equal(fs.existsSync(path.join(project, 'Packages', 'com.vice.build')), false);
});

test('agent tool: approving the helper on the card installs it and builds', async () => {
  fakeMode = 'build-ok';
  const p = exportsMap['tool:build']({ from: 'agent-tools' }, { project: 'Space Game' }, { sessionId: 'sess-2' });
  await answerConsent('Add and build');
  const res = await p;
  assert.equal(res.result, 'succeeded');
  assert.equal(fs.existsSync(path.join(project, 'Packages', 'com.vice.build', 'Editor', 'ViceBuild.cs')), true);
});

test('exports for other modules: projects, build (wait / no wait), job polling, cancel, test runs', async () => {
  const from = { from: 'build-pipeline' };
  assert.throws(() => exportsMap.projects({ from: 'stranger' }), (e) => e.code === 'NOT_ALLOWED' && /must list "unity"/.test(e.message));
  const list = exportsMap.projects(from, {});
  assert.deepEqual(list.map((p) => [p.title, p.helperInstalled, p.defaults.target, p.defaults.version]), [['Space Game', true, 'Win64', '0.7.0']]);

  fakeMode = 'build-ok';
  const out = path.join(root, 'out', 'steam-depot');
  const res = await exportsMap.build(from, { project: 'Space Game', version: '1.0.0', outputDir: out });
  assert.equal(res.status, 'succeeded');
  assert.equal(res.version, '1.0.0');
  assert.equal(res.outputDir, out);
  assert.equal(res.errorCount, 0);
  const hist = await call('history', project);
  assert.equal(hist[0].origin, 'module');
  assert.equal(hist[0].by, 'Build Pipeline');
  await assert.rejects(exportsMap.build(from, { project: 'Space Game', outputDir: 'relative/dir' }), (e) => e.code === 'BAD_ARGS');
  await assert.rejects(exportsMap.build(from, { project: 'Nope' }), (e) => e.code === 'UNKNOWN_PROJECT');
  await assert.rejects(exportsMap.build({ from: 'stranger' }, { project: 'Space Game' }), (e) => e.code === 'NOT_ALLOWED');

  // no wait: poll `job`, cancel (only by the starter)
  fakeMode = 'hang';
  const started = await exportsMap.build(from, { project: 'Space Game', wait: false });
  assert.equal(started.status, 'running');
  await new Promise((r) => setTimeout(r, 300));
  const polled = exportsMap.job(from, { jobId: started.jobId, logLines: 5 });
  assert.equal(polled.status, 'running');
  assert.ok(Array.isArray(polled.logTail));
  assert.throws(() => exportsMap.cancel({ from: 'stranger' }, { jobId: started.jobId }), (e) => e.code === 'NOT_ALLOWED');
  assert.deepEqual(exportsMap.cancel(from, { jobId: started.jobId }), { cancelled: true });
  await waitFor(() => exportsMap.job(from, { jobId: started.jobId }).status === 'cancelled');
  assert.throws(() => exportsMap.job(from, { jobId: 'nope' }), (e) => e.code === 'UNKNOWN_JOB');

  fakeMode = 'tests';
  const t = await exportsMap.test(from, { project: 'Space Game', platform: 'EditMode' });
  assert.equal(t.kind, 'test');
  assert.equal(t.status, 'failed');
  assert.equal(t.tests.failed, 1);
});

test('exports: without the build helper `build` asks on a card; askConsent:false rejects with NEEDS_HELPER', async () => {
  await call('removeHelper', project);
  const from = { from: 'build-pipeline' };
  await assert.rejects(exportsMap.build(from, { project: 'Space Game', askConsent: false }), (e) => e.code === 'NEEDS_HELPER');
  assert.equal(fs.existsSync(path.join(project, 'Packages', 'com.vice.build')), false, 'nothing written');
  const p = exportsMap.build(from, { project: 'Space Game' });
  const card = await answerConsent('Cancel');
  assert.match(card.question.text, /^Build Pipeline wants to build "Space Game"/);
  await assert.rejects(p, (e) => e.code === 'HELPER_DECLINED');
  assert.equal(fs.existsSync(path.join(project, 'Packages', 'com.vice.build')), false);
});

test.after(() => {
  Module._load = origLoad;
  childProcess.spawn = realSpawn;
});
