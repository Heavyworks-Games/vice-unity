'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseCompilerMessages, groupByFile, formatMessages, ProgressTracker, buildOutcome, testOutcome } = require('../lib/logparse');

const fx = (f) => fs.readFileSync(path.join(__dirname, 'fixtures', f), 'utf8');
const PROJECT = 'C:\\Projects\\unity-test-proj';

function replay(file, kind) {
  let t = 0;
  const tr = new ProgressTracker({ kind, now: () => (t += 10) });
  const text = fx(file);
  // feed in uneven chunks to exercise partial lines
  for (let i = 0; i < text.length; i += 777) tr.push(text.slice(i, i + 777));
  tr.end();
  return tr;
}

test('compiler errors from a real failing build log are parsed and de-duplicated', () => {
  const msgs = parseCompilerMessages(fx('build-compile-errors.log'), { projectPath: PROJECT });
  assert.equal(msgs.length, 2);
  const [e, w] = msgs;
  assert.equal(e.severity, 'error');
  assert.equal(e.code, 'CS0103');
  assert.equal(e.relFile, 'Assets/Scripts/Broken.cs');
  assert.equal(e.file, path.join(PROJECT, 'Assets', 'Scripts', 'Broken.cs'));
  assert.equal(e.line, 2);
  assert.equal(e.col, 34);
  assert.match(e.message, /undefinedThing/);
  assert.equal(w.severity, 'warning');
  assert.equal(w.code, 'CS0219');
  assert.deepEqual(formatMessages([e]), ["Assets/Scripts/Broken.cs:2: CS0103 The name 'undefinedThing' does not exist in the current context"]);
});

test('compiler message variants: absolute paths, package paths, prefixes, warnings filter', () => {
  const text = [
    'Assets/Game/Player.cs(12,5): error CS1002: ; expected',
    'C:\\Work\\Game\\Assets\\Enemy.cs(7,1): error CS0246: The type or namespace name \'Foo\' could not be found (are you missing a using directive or an assembly reference?)',
    'Packages/com.acme.tools/Editor/Tool.cs(3,9): warning CS0618: \'Old\' is obsolete',
    '[ScriptCompilation] Library/PackageCache/com.x@1.0/Runtime/A.cs(1,1): error CS0101: The namespace already contains a definition',
    'Assets/Game/Player.cs(12,5): error CS1002: ; expected',
    'Assets/readme.txt(1,1): error CS0000: not a cs file',
    'Some random line with error CS0103 but no location',
  ].join('\r\n');
  const all = parseCompilerMessages(text, { projectPath: 'D:\\Game' });
  assert.equal(all.length, 4);
  assert.equal(all[1].file, 'C:\\Work\\Game\\Assets\\Enemy.cs');
  assert.equal(all[2].file, path.join('D:\\Game', 'Packages', 'com.acme.tools', 'Editor', 'Tool.cs'));
  assert.equal(all[3].relFile, 'Library/PackageCache/com.x@1.0/Runtime/A.cs');
  const errorsOnly = parseCompilerMessages(text, { projectPath: 'D:\\Game', includeWarnings: false });
  assert.equal(errorsOnly.length, 3);
  const groups = groupByFile(all);
  assert.equal(groups.length, 4);
  assert.ok(groups[0].errors >= 1);
  assert.equal(groups[groups.length - 1].warnings, 1);
});

test('progress phases of a real successful Win64 build', () => {
  const tr = replay('build-success-win64.log', 'build');
  const names = tr.phases.map((p) => p.name);
  assert.deepEqual(names, ['Starting Unity', 'Licensing', 'Compiling scripts', 'Setting version', 'Building player', 'Compiling player scripts', 'Compiling shaders', 'Writing player files', 'Writing report']);
  assert.equal(tr.phases.find((p) => p.name === 'Setting version').detail, '0.3.1');
  assert.ok(tr.imports >= 1);
  assert.equal(tr.helperResult, 'Succeeded');
  assert.equal(tr.buildResult, 'Succeeded');
  assert.equal(tr.target, 'StandaloneWindows64');
  assert.equal(tr.fatal, null);
  // EditorApplication.Exit() (used by the helper) prints no "return code" line
  assert.equal(tr.exitCode, null);
  // every phase but the last has ended, in order
  for (let i = 0; i < tr.phases.length - 1; i++) assert.ok(tr.phases[i].endedAt >= tr.phases[i].startedAt);
  assert.deepEqual(buildOutcome({ exitCode: 0, tracker: tr, report: { summary: { result: 'Succeeded' } }, cancelled: false }).status, 'succeeded');
});

test('real compile-error build: fatal message, exit code, outcome', () => {
  const tr = replay('build-compile-errors.log', 'build');
  assert.equal(tr.fatal, 'Scripts have compiler errors.');
  assert.equal(tr.exitCode, 1);
  assert.ok(tr.errorsSeen >= 1);
  assert.equal(tr.helperResult, null);
  const o = buildOutcome({ exitCode: 1, tracker: tr, report: null, cancelled: false });
  assert.equal(o.status, 'failed');
  assert.equal(o.message, 'Scripts have compiler errors.');
  assert.equal(buildOutcome({ exitCode: null, tracker: tr, report: null, cancelled: true }).status, 'cancelled');
});

test('build failure summaries and batch-mode problems', () => {
  const lines = (arr) => {
    const tr = new ProgressTracker({ kind: 'build' });
    tr.push(arr.join('\n') + '\n');
    return tr;
  };
  let tr = lines(['[ViceBuild] phase: Building player', 'Build Finished, Result: Failure.', 'Error building Player: Currently selected scripting backend (IL2CPP) is not installed.', '[ViceBuild] result: Failed size: 0 errors: 1']);
  assert.equal(tr.buildResult, 'Failed');
  assert.equal(tr.helperResult, 'Failed');
  assert.match(tr.fatal, /IL2CPP/);
  assert.match(buildOutcome({ exitCode: 1, tracker: tr, report: { summary: { result: 'Failed' } } }).message, /IL2CPP/);

  tr = lines(['Build completed with a result of \'Succeeded\' in 45 seconds (45023 ms)']);
  assert.equal(tr.buildResult, 'Succeeded');
  assert.equal(tr.buildSeconds, 45);

  tr = lines(['Aborting batchmode due to failure:', 'executeMethod class \'ViceBuild\' could not be found.', 'Application will terminate with return code 1']);
  assert.match(tr.fatal, /build helper was not found|could not be found/);
  assert.equal(tr.exitCode, 1);

  tr = lines(['It looks like another Unity instance is running with this project open.', 'Multiple Unity instances cannot open the same project.']);
  assert.equal(tr.fatal, 'The project is open in another Unity instance.');

  tr = lines(['[ViceBuild] result: Failed (InvalidOperationException: No enabled scenes in File > Build Settings (Scene List).)']);
  assert.equal(buildOutcome({ exitCode: 1, tracker: tr, report: null }).message, 'InvalidOperationException: No enabled scenes in File > Build Settings (Scene List).');

  tr = lines(['DisplayProgressbar: Compiling Scripts', 'DisplayProgressbar: Importing', 'Start importing Assets/A.png using Guid(1) (TextureImporter)', 'Start importing Assets/B.png using Guid(2) (TextureImporter)']);
  assert.equal(tr.phase, 'Importing assets');
  assert.equal(tr.phases[tr.phases.length - 1].detail, '2 assets');
  assert.equal(tr.imports, 2);
});

test('progress and outcome of a real EditMode test run', () => {
  const tr = replay('tests-editmode.log', 'test');
  const names = tr.phases.map((p) => p.name);
  assert.deepEqual(names, ['Starting Unity', 'Licensing', 'Compiling scripts', 'Running tests', 'Saving results']);
  assert.equal(tr.testsDone, true);
  assert.match(tr.resultsSavedTo, /tests1\.xml$/);
  assert.equal(testOutcome({ exitCode: 2, tracker: tr, results: { total: 3, passed: 1, failed: 1, skipped: 1 } }).message, '1 of 3 tests failed.');
  assert.equal(testOutcome({ exitCode: 0, tracker: tr, results: { total: 3, passed: 3, failed: 0, skipped: 0 } }).status, 'succeeded');
  assert.equal(testOutcome({ exitCode: 3, tracker: tr, results: null }).status, 'failed');
});
