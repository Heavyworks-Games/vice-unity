'use strict';
// JobManager end to end with a fake Unity (testkit/fake-unity.js) that replays real Unity logs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const { JobManager, killTree } = require('../lib/jobs');
const { History } = require('../lib/history');

const FAKE = path.join(__dirname, '..', 'testkit', 'fake-unity.js');

function setup(mode, opts = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vice-unity-jobs-'));
  const project = path.join(root, 'Proj');
  fs.mkdirSync(path.join(project, 'Assets'), { recursive: true });
  const dataDir = path.join(root, 'data');
  const spawned = [];
  const jm = new JobManager({
    dataDir,
    pollMs: 20,
    isLocked: opts.isLocked || (() => false),
    spawn: (exe, args, o) => {
      spawned.push({ exe, args });
      return childProcess.spawn(process.execPath, [FAKE, mode, ...args], o);
    },
    kill: opts.kill || killTree,
  });
  return { root, project, dataDir, jm, spawned };
}

test('successful build: progress events, report copy, size, history', async () => {
  const { project, dataDir, jm, spawned } = setup('build-ok');
  const updates = [];
  jm.on('update', (j) => updates.push(j.phase));
  const out = path.join(project, 'Builds', 'Win64', '2.0.0');
  const started = jm.startBuild({ project: { path: project, name: 'Proj' }, editorExe: 'C:\\Unity\\Unity.exe', editorVersion: '6000.3.26f1', target: 'Win64', version: '2.0.0', outputDir: out });
  assert.equal(started.status, 'running');
  assert.equal(spawned[0].exe, 'C:\\Unity\\Unity.exe');
  assert.ok(spawned[0].args.includes('-executeMethod'));
  assert.throws(() => jm.startTests({ project: { path: project }, editorExe: 'x', platform: 'EditMode' }), /already running/);
  const done = await jm.wait(started.id);
  assert.equal(done.status, 'succeeded', done.message);
  assert.equal(done.exitCode, 0);
  assert.equal(done.version, '2.0.0');
  assert.equal(done.size, 3345, 'size of the output folder');
  assert.ok(done.reportFile.startsWith(path.join(dataDir, 'reports')));
  const report = JSON.parse(fs.readFileSync(done.reportFile, 'utf8'));
  assert.equal(report.summary.result, 'Succeeded');
  assert.ok(report.topAssets.length > 0);
  assert.ok(updates.length > 0);
  assert.ok(done.phases.some((p) => p.name === 'Compiling shaders'));
  assert.equal(done.phases[done.phases.length - 1].name, 'Writing report');
  assert.ok(done.phases.every((p) => p.endedAt), 'all phases closed');
  assert.ok(fs.existsSync(done.logFile));

  const h = new History(dataDir);
  h.add(done);
  const h2 = new History(dataDir);
  assert.equal(h2.list(project).length, 1);
  assert.equal(h2.latest(project, 'build').id, done.id);
  assert.equal(h2.clear(project), 1);
  assert.equal(fs.existsSync(done.logFile), false, 'history clear removes our log');
  assert.equal(fs.existsSync(path.join(out, 'Game.exe')), true, 'never touches the build');
});

test('compile-error build fails with grouped compiler messages', async () => {
  const { project, jm } = setup('build-compile-error');
  const j = jm.startBuild({ project: { path: project, name: 'Proj' }, editorExe: 'u', target: 'Win64', outputDir: path.join(project, 'B') });
  const done = await jm.wait(j.id);
  assert.equal(done.status, 'failed');
  assert.equal(done.message, 'Scripts have compiler errors.');
  assert.equal(done.errorCount, 1);
  assert.equal(done.warningCount, 1);
  assert.equal(done.compilerMessages[0].file, path.join(project, 'Assets', 'Scripts', 'Broken.cs'));
  assert.equal(done.size, 0);
  assert.equal(done.reportFile, null);
});

test('EditMode test run: NUnit results', async () => {
  const { project, jm, spawned } = setup('tests');
  const j = jm.startTests({ project: { path: project, name: 'Proj' }, editorExe: 'u', platform: 'EditMode' });
  assert.ok(!spawned[0].args.includes('-quit'));
  const done = await jm.wait(j.id);
  assert.equal(done.status, 'failed');
  assert.equal(done.exitCode, 2);
  assert.deepEqual([done.tests.total, done.tests.passed, done.tests.failed, done.tests.skipped], [3, 1, 1, 1]);
  assert.equal(done.message, '1 of 3 tests failed.');
  assert.ok(done.resultsFile.endsWith('.xml'));
});

test('cancel kills the process tree (System32 taskkill on Windows)', async () => {
  const { project, jm } = setup('hang');
  const j = jm.startBuild({ project: { path: project, name: 'Proj' }, editorExe: 'u', target: 'Win64', outputDir: path.join(project, 'B') });
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(jm.get(j.id).phase, 'Compiling scripts');
  assert.equal(jm.cancel(j.id), true);
  const done = await jm.wait(j.id);
  assert.equal(done.status, 'cancelled');
  assert.equal(done.message, 'Cancelled.');
  assert.equal(jm.cancel(j.id), false);
});

test('refuses to build a project that is open in the Unity Editor', () => {
  const { project, jm, spawned } = setup('build-ok', { isLocked: () => true });
  assert.throws(() => jm.startBuild({ project: { path: project }, editorExe: 'u', target: 'Win64', outputDir: 'o' }), (e) => e.code === 'PROJECT_OPEN');
  assert.equal(spawned.length, 0);
});

test('a missing Unity.exe fails cleanly', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vice-unity-jobs-'));
  const jm = new JobManager({ dataDir: path.join(root, 'd'), pollMs: 20, isLocked: () => false });
  const j = jm.startBuild({ project: { path: root }, editorExe: path.join(root, 'no', 'Unity.exe'), target: 'Win64', outputDir: path.join(root, 'o') });
  const done = await jm.wait(j.id);
  assert.equal(done.status, 'failed');
  assert.match(done.message, /Could not start Unity/);
});
