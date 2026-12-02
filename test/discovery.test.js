'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const D = require('../lib/discovery');

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'vice-unity-disc-'));
}
function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}
function fakeEditor(root, version, engines) {
  const dir = path.join(root, version, 'Editor');
  write(path.join(dir, 'Unity.exe'), 'MZ');
  for (const e of engines) fs.mkdirSync(path.join(dir, 'Data', 'PlaybackEngines', e), { recursive: true });
  return path.join(dir, 'Unity.exe');
}
function fakeProject(dir, version, extra = {}) {
  fs.mkdirSync(path.join(dir, 'Assets'), { recursive: true });
  write(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'), `m_EditorVersion: ${version}\nm_EditorVersionWithRevision: ${version} (abc)\n`);
  write(
    path.join(dir, 'ProjectSettings', 'ProjectSettings.asset'),
    `%YAML 1.1\n--- !u!129 &1\nPlayerSettings:\n  companyName: ${extra.company || 'Acme'}\n  productName: ${extra.product || 'My Game'}\n  bundleVersion: ${extra.bundleVersion || '1.2.3'}\n  someOther: 1\n`
  );
}

test('Unity Hub projects-v1.json (real shape), BOM, other shapes and a missing file', () => {
  const root = tmp();
  const hub = path.join(root, 'UnityHub');
  const pA = path.join(root, 'Projects', 'Alpha');
  const pB = path.join(root, 'Projects', 'Beta');
  write(
    path.join(hub, 'projects-v1.json'),
    '\uFEFF' +
      JSON.stringify({
        schema_version: 'v1',
        data: {
          [pA]: { title: 'Alpha', lastModified: 1793175724595, isCustomEditor: false, path: pA, version: '6000.3.26f1', isFavorite: true },
          [pB]: { title: 'Beta', lastModified: null, path: pB, version: '2022.3.10f1' },
        },
      })
  );
  const list = D.readHubProjects(hub);
  assert.deepEqual(
    list.map((p) => [p.title, p.hubVersion, p.favorite]),
    [
      ['Alpha', '6000.3.26f1', true],
      ['Beta', '2022.3.10f1', false],
    ]
  );
  write(path.join(root, 'h2', 'projects-v1.json'), JSON.stringify({ data: [{ path: pA }] }));
  assert.equal(D.readHubProjects(path.join(root, 'h2'))[0].title, 'Alpha');
  write(path.join(root, 'h3', 'projects-v1.json'), '{ not json');
  assert.deepEqual(D.readHubProjects(path.join(root, 'h3')), []);
  assert.deepEqual(D.readHubProjects(path.join(root, 'nope')), []);
});

test('editors: Hub editors-v2.json, secondary install path, default Program Files, user folders, platforms', () => {
  const root = tmp();
  const env = { appData: path.join(root, 'AppData'), localAppData: path.join(root, 'Local'), programFiles: path.join(root, 'PF') };
  const hub = path.join(env.appData, 'UnityHub');
  const defRoot = path.join(env.programFiles, 'Unity', 'Hub', 'Editor');
  const e1 = fakeEditor(defRoot, '6000.3.26f1', ['windowsstandalonesupport', 'LinuxStandaloneSupport']);
  const secRoot = path.join(root, 'D', 'UnityEditors');
  const e2 = fakeEditor(secRoot, '2022.3.10f1', ['WindowsStandaloneSupport', 'AndroidPlayer', 'MacStandaloneSupport']);
  const manualRoot = path.join(root, 'Manual');
  const e3 = fakeEditor(manualRoot, '2021.3.45f1', []);
  const userRoot = path.join(root, 'More');
  fakeEditor(userRoot, '6000.0.23f1', ['WindowsStandaloneSupport']);
  write(path.join(hub, 'secondaryInstallPath.json'), JSON.stringify(secRoot));
  write(path.join(hub, 'editors-v2.json'), JSON.stringify({ schema_version: '2', data: [{ version: '2021.3.45f1', location: [e3], manual: true }, { version: 'ghost', location: ['Z:\\nope\\Unity.exe'] }] }));
  const eds = D.readEditors(env, { extraRoots: [userRoot] });
  assert.deepEqual(
    eds.map((e) => e.version),
    ['6000.3.26f1', '6000.0.23f1', '2022.3.10f1', '2021.3.45f1']
  );
  const byV = Object.fromEntries(eds.map((e) => [e.version, e]));
  assert.deepEqual(byV['6000.3.26f1'].platforms, ['Win64', 'Linux64']);
  assert.deepEqual(byV['2022.3.10f1'].platforms, ['Win64', 'macOS', 'Android']);
  assert.deepEqual(byV['2021.3.45f1'].platforms, []);
  assert.equal(byV['6000.3.26f1'].exe, e1);
  assert.equal(byV['2022.3.10f1'].exe, e2);
  assert.equal(D.findEditor(eds, '2022.3.10f1').exe, e2);
  assert.equal(D.findEditor(eds, '2019.4.0f1'), null);
  assert.equal(D.findEditor(eds, '2019.4.0f1', e1).exe, e1, 'override wins');
  // "" secondary path (the Hub default) and no Hub folder at all
  write(path.join(hub, 'secondaryInstallPath.json'), '""');
  fs.rmSync(path.join(hub, 'editors-v2.json'));
  assert.deepEqual(
    D.readEditors(env).map((e) => e.version),
    ['6000.3.26f1']
  );
});

test('projects: versions, player settings, merged list, hidden and user-added folders, summary', () => {
  const root = tmp();
  const env = { appData: path.join(root, 'AppData'), localAppData: path.join(root, 'Local'), programFiles: path.join(root, 'PF') };
  fakeEditor(path.join(env.programFiles, 'Unity', 'Hub', 'Editor'), '6000.3.26f1', ['WindowsStandaloneSupport']);
  const a = path.join(root, 'Alpha');
  const b = path.join(root, 'Beta');
  const c = path.join(root, 'Gamma');
  fakeProject(a, '6000.3.26f1', { bundleVersion: '0.9.1', product: "Alpha 'Game'" });
  fakeProject(b, '2020.1.0f1');
  fakeProject(c, '6000.3.26f1');
  write(path.join(env.appData, 'UnityHub', 'projects-v1.json'), JSON.stringify({ schema_version: 'v1', data: { [a]: { title: 'Alpha', path: a, version: '6000.3.26f1' }, [b]: { title: 'Beta', path: b, version: '2020.1.0f1' } } }));
  assert.equal(D.readProjectVersion(a), '6000.3.26f1');
  assert.deepEqual(D.readPlayerSettings(a), { productName: "Alpha 'Game'", companyName: 'Acme', bundleVersion: '0.9.1' });
  assert.equal(D.isUnityProject(a), true);
  assert.equal(D.isUnityProject(root), false);
  const list = D.listProjects(env, { extraProjects: [c, a.toUpperCase()], hidden: [b] });
  assert.deepEqual(
    list.map((p) => [p.title, p.source]),
    [
      ['Alpha', 'hub'],
      ['Gamma', 'user'],
    ]
  );
  const eds = D.readEditors(env);
  const sA = D.projectSummary(list[0], eds);
  assert.equal(sA.editorInstalled, true);
  assert.equal(sA.open, false);
  const sB = D.projectSummary({ path: b, title: 'Beta' }, eds);
  assert.equal(sB.editorInstalled, false);
  assert.equal(sB.editorVersion, '2020.1.0f1');
  const sMissing = D.projectSummary({ path: path.join(root, 'Gone'), title: 'Gone', hubVersion: '6000.3.26f1' }, eds);
  assert.equal(sMissing.exists, false);
  assert.equal(sMissing.editorVersion, '6000.3.26f1');
});

test('lock detection: no lockfile, stale lockfile, locked (EBUSY / EPERM) - read-only', () => {
  const root = tmp();
  fakeProject(root, '6000.3.26f1');
  assert.equal(D.lockState(root), 'closed');
  write(path.join(root, 'Temp', 'UnityLockfile'), '');
  assert.equal(D.lockState(root), 'closed', 'a leftover lockfile that can be opened = not open');
  const mk = (code) => ({
    openSync: (f, mode) => {
      assert.equal(mode, 'r', 'only ever opened for reading');
      const e = new Error(code);
      e.code = code;
      throw e;
    },
    closeSync: () => {},
  });
  assert.equal(D.lockState(root, mk('EBUSY')), 'open');
  assert.equal(D.lockState(root, mk('EPERM')), 'open');
  assert.equal(D.lockState(root, mk('ENOENT')), 'closed');
});

test('Unity 6 build profiles are found under Assets/ with their platform', async () => {
  const root = tmp();
  fakeProject(root, '6000.3.26f1');
  const header = (name, bt) =>
    `%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n--- !u!114 &11400000\nMonoBehaviour:\n  m_ObjectHideFlags: 0\n  m_Script: {fileID: 15003, guid: 0000000000000000e000000000000000, type: 0}\n  m_Name: ${name}\n  m_EditorClassIdentifier: \n  m_AssetVersion: 1\n  m_BuildTarget: ${bt}\n  m_Subtarget: 2\n  m_PlatformId: 4e3c793746204150860bf175a9a41a05\n`;
  write(path.join(root, 'Assets', 'Settings', 'Build Profiles', 'RELEASE.asset'), header('RELEASE', 19));
  write(path.join(root, 'Assets', 'Settings', 'Build Profiles', 'Linux Demo.asset'), header('Linux Demo', 24));
  write(path.join(root, 'Assets', 'Data', 'Weapon.asset'), '%YAML 1.1\n--- !u!114 &1\nMonoBehaviour:\n  m_Name: Weapon\n  damage: 5\n');
  write(path.join(root, 'Assets', 'Hidden~', 'X.asset'), header('X', 19));
  const profs = D.findBuildProfiles(root);
  assert.deepEqual(
    profs.map((p) => [p.path, p.name, p.target]),
    [
      ['Assets/Settings/Build Profiles/Linux Demo.asset', 'Linux Demo', 'Linux64'],
      ['Assets/Settings/Build Profiles/RELEASE.asset', 'RELEASE', 'Win64'],
    ]
  );
  assert.deepEqual(await D.findBuildProfilesAsync(root), profs, 'the background scan finds the same profiles');
});

test('version comparison and exe parsing', () => {
  assert.ok(D.compareVersions('6000.0.23f1', '2022.3.10f1') > 0);
  assert.ok(D.compareVersions('2022.3.10f1', '2022.3.10f2') < 0);
  assert.ok(D.compareVersions('2023.1.0b5', '2023.1.0f1') < 0);
  assert.equal(D.compareVersions('6000.3.26f1', '6000.3.26f1'), 0);
  assert.equal(D.versionFromExe('C:\\Program Files\\Unity\\Hub\\Editor\\6000.3.26f1\\Editor\\Unity.exe'), '6000.3.26f1');
});

test('Unity Hub 3.x hub.db wins over the stale projects-v1.json; JSON is the fallback', (t) => {
  let sqlite;
  try {
    sqlite = require('node:sqlite');
  } catch {
    t.skip('node:sqlite not available');
    return;
  }
  const root = tmp();
  const hub = path.join(root, 'UnityHub');
  const pA = path.join(root, 'Projects', 'Alpha');
  const pNew = path.join(root, 'Projects', 'Brand New');
  write(path.join(hub, 'projects-v1.json'), JSON.stringify({ schema_version: 'v1', data: { [pA]: { title: 'Alpha (stale)', path: pA, version: '2022.3.1f1' } } }));
  const db = new sqlite.DatabaseSync(path.join(hub, 'hub.db'));
  db.exec('CREATE TABLE projects (path TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL)');
  const ins = db.prepare('INSERT INTO projects VALUES (?, ?, ?)');
  ins.run(pA, JSON.stringify({ title: 'Alpha', path: pA, version: '6000.3.26f1', isFavorite: true, lastModified: 1796000000000 }), 1);
  ins.run(pNew, JSON.stringify({ title: 'Brand New', path: pNew, version: '6000.6.0f1' }), 2);
  db.close();
  const list = D.readHubProjects(hub);
  assert.deepEqual(
    list.map((p) => [p.title, p.hubVersion, p.favorite, p.source]).sort(),
    [
      ['Alpha', '6000.3.26f1', true, 'hub'],
      ['Brand New', '6000.6.0f1', false, 'hub'],
    ]
  );
  assert.equal(D.hubFound(hub), true);
  // a corrupt hub.db falls back to the JSON list
  fs.writeFileSync(path.join(hub, 'hub.db'), 'SQLite format 3\u0000garbage');
  for (const f of ['hub.db-wal', 'hub.db-shm']) fs.rmSync(path.join(hub, f), { force: true });
  assert.deepEqual(D.readHubProjects(hub).map((p) => p.title), ['Alpha (stale)']);
  assert.equal(D.hubFound(path.join(root, 'none')), false);
});
