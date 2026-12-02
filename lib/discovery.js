'use strict';
// Unity Hub / editor / project discovery. Everything here only READS files.

const fs = require('fs');
const path = require('path');
const { readTable } = require('./sqlite');

/** Build targets the module knows: id -> Unity names + the PlaybackEngines folder that must exist. */
const TARGETS = {
  Win64: { label: 'Windows', buildTarget: 'Win64', unityEnum: 'StandaloneWindows64', engine: 'WindowsStandaloneSupport', buildProfileId: 19 },
  Linux64: { label: 'Linux', buildTarget: 'Linux64', unityEnum: 'StandaloneLinux64', engine: 'LinuxStandaloneSupport', buildProfileId: 24 },
  macOS: { label: 'macOS', buildTarget: 'OSXUniversal', unityEnum: 'StandaloneOSX', engine: 'MacStandaloneSupport', buildProfileId: 2 },
  Android: { label: 'Android', buildTarget: 'Android', unityEnum: 'Android', engine: 'AndroidPlayer', buildProfileId: 13 },
};
const TARGET_IDS = Object.keys(TARGETS);

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
}

function readJson(file) {
  const t = readText(file);
  if (t == null) return null;
  try {
    return JSON.parse(t);
  } catch {
    return null;
  }
}

function isDir(p) {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isFile(p) {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Case-insensitive key for Windows paths. */
function pathKey(p) {
  return path.resolve(String(p)).replace(/[\\/]+$/, '').toLowerCase();
}

function defaultEnv(env = process.env) {
  return {
    appData: env.APPDATA || path.join(env.USERPROFILE || '', 'AppData', 'Roaming'),
    localAppData: env.LOCALAPPDATA || path.join(env.USERPROFILE || '', 'AppData', 'Local'),
    programFiles: env.ProgramFiles || 'C:\\Program Files',
  };
}

function hubDir(envPaths) {
  return path.join(envPaths.appData, 'UnityHub');
}

// ---------------------------------------------------------------------------- projects

function hubProjectEntry(e, keyPath) {
  if (!e || typeof e !== 'object') return null;
  const p = typeof e.path === 'string' && e.path ? e.path : keyPath;
  if (typeof p !== 'string' || !p) return null;
  return {
    path: path.resolve(p),
    title: typeof e.title === 'string' && e.title ? e.title : path.basename(p),
    hubVersion: typeof e.version === 'string' ? e.version : '',
    lastModified: Number(e.lastModified) || 0,
    favorite: e.isFavorite === true,
    source: 'hub',
  };
}

/**
 * Projects from Unity Hub's `projects-v1.json`:
 *   { "schema_version": "v1", "data": { "<path>": { title, path, version, lastModified, isFavorite, ... } } }
 * Older / other shapes (data as an array, or a bare map) are accepted too. null when missing.
 */
function readHubProjectsJson(dir) {
  const j = readJson(path.join(dir, 'projects-v1.json'));
  if (!j) return null;
  const data = j.data !== undefined ? j.data : j;
  const entries = Array.isArray(data)
    ? data.map((e) => hubProjectEntry(e, e && e.path))
    : data && typeof data === 'object'
      ? Object.entries(data).map(([k, v]) => hubProjectEntry(v, k))
      : [];
  return entries.filter(Boolean);
}

/**
 * Unity Hub 3.x (~3.14+) keeps the project list in hub.db (SQLite, table `projects(path, data JSON,
 * updated_at)`) and stops updating projects-v1.json. Read-only; null when there is no hub.db or no
 * projects table. Throws when the file can't be read (corrupt / mid-write).
 */
function readHubProjectsDb(dir) {
  const file = path.join(dir, 'hub.db');
  if (!isFile(file)) return null;
  const rows = readTable(file, 'projects');
  if (!rows) return null;
  const out = [];
  for (const r of rows) {
    let data = null;
    try {
      data = JSON.parse(String(r.data || ''));
    } catch {
      data = null;
    }
    const e = hubProjectEntry(data || {}, typeof r.path === 'string' ? r.path : '');
    if (e) out.push(e);
  }
  return out;
}

/** Hub's project list: hub.db first, projects-v1.json for older Hubs (or when hub.db can't be read). */
function readHubProjects(dir) {
  try {
    const db = readHubProjectsDb(dir);
    if (db) return db;
  } catch {
    // fall back to the JSON file
  }
  return readHubProjectsJson(dir) || [];
}

/** true when Unity Hub's project list exists (hub.db or projects-v1.json). */
function hubFound(dir) {
  return isFile(path.join(dir, 'hub.db')) || isFile(path.join(dir, 'projects-v1.json'));
}

/** m_EditorVersion from ProjectSettings/ProjectVersion.txt, or ''. */
function readProjectVersion(projectPath) {
  const t = readText(path.join(projectPath, 'ProjectSettings', 'ProjectVersion.txt'));
  if (!t) return '';
  const m = /^m_EditorVersion:\s*(\S+)/m.exec(t);
  return m ? m[1] : '';
}

function yamlScalar(text, key) {
  const m = new RegExp('^\\s*' + key + ':[ \\t]*(.*)$', 'm').exec(text);
  if (!m) return '';
  let v = m[1].trim();
  if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) v = v.slice(1, -1);
  return v;
}

/** productName / companyName / bundleVersion from ProjectSettings/ProjectSettings.asset. */
function readPlayerSettings(projectPath) {
  const t = readText(path.join(projectPath, 'ProjectSettings', 'ProjectSettings.asset'));
  if (!t) return { productName: '', companyName: '', bundleVersion: '' };
  return {
    productName: yamlScalar(t, 'productName'),
    companyName: yamlScalar(t, 'companyName'),
    bundleVersion: yamlScalar(t, 'bundleVersion'),
  };
}

function isUnityProject(dir) {
  return isDir(path.join(dir, 'Assets')) && isFile(path.join(dir, 'ProjectSettings', 'ProjectVersion.txt'));
}

/**
 * Is the project open in a Unity Editor? Unity keeps `Temp/UnityLockfile` open exclusively while
 * the project is loaded; a leftover file after a crash can be opened. Opening for READ only, so
 * nothing is ever written. Returns 'open' | 'closed'.
 */
function lockState(projectPath, fsImpl = fs) {
  const f = path.join(projectPath, 'Temp', 'UnityLockfile');
  let fd;
  try {
    fd = fsImpl.openSync(f, 'r');
  } catch (err) {
    if (err && err.code === 'ENOENT') return 'closed';
    if (err && (err.code === 'EBUSY' || err.code === 'EPERM' || err.code === 'EACCES')) return 'open';
    return 'closed';
  }
  try {
    fsImpl.closeSync(fd);
  } catch {
    /* ignore */
  }
  return 'closed';
}

/**
 * A Unity 6 Build Profile asset is a MonoBehaviour YAML with the built-in BuildProfile script
 * (fileID 15003 in the "e000..." built-in GUID) and m_BuildTarget + m_PlatformId fields.
 */
function isBuildProfileYaml(head) {
  if (!/m_BuildTarget:\s*\d+/.test(head)) return false;
  if (!/m_PlatformId:\s*[0-9a-f]{32}/i.test(head)) return false;
  return /m_Script:\s*\{fileID:\s*15003,\s*guid:\s*0000000000000000e000000000000000/.test(head) || /Build\.Profile\.BuildProfile/.test(head);
}

/**
 * Unity 6 Build Profile assets under Assets/. Only the first 4 KB of each .asset is read; the
 * walk stops after `maxFiles` .asset files.
 */
function findBuildProfiles(projectPath, { maxFiles = 4000, maxDepth = 8 } = {}) {
  const root = path.join(projectPath, 'Assets');
  const out = [];
  let seen = 0;
  const buf = Buffer.alloc(4096);
  const walk = (dir, depth) => {
    if (depth > maxDepth || seen >= maxFiles) return;
    let ents;
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (seen >= maxFiles) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name.startsWith('.') || e.name.endsWith('~')) continue;
        walk(full, depth + 1);
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.asset')) {
        seen++;
        let n = 0;
        try {
          const fd = fs.openSync(full, 'r');
          try {
            n = fs.readSync(fd, buf, 0, buf.length, 0);
          } finally {
            fs.closeSync(fd);
          }
        } catch {
          continue;
        }
        const head = buf.toString('utf8', 0, n);
        if (!isBuildProfileYaml(head)) continue;
        const bt = /m_BuildTarget:\s*(\d+)/.exec(head);
        const num = bt ? Number(bt[1]) : null;
        const target = TARGET_IDS.find((id) => TARGETS[id].buildProfileId === num) || null;
        const rel = path.relative(projectPath, full).split(path.sep).join('/');
        const nm = /^\s*m_Name:\s*(.*)$/m.exec(head);
        out.push({ path: rel, name: (nm && nm[1].trim()) || path.basename(full, '.asset'), target, buildTarget: num });
      }
    }
  };
  walk(root, 0);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * Async findBuildProfiles: same result, but never blocks the backend (a cold disk walk of a big
 * project can take seconds), so list / details calls keep answering while it runs.
 */
async function findBuildProfilesAsync(projectPath, { maxFiles = 4000, maxDepth = 8 } = {}) {
  const fsp = fs.promises;
  const root = path.join(projectPath, 'Assets');
  const out = [];
  let seen = 0;
  const buf = Buffer.alloc(4096);
  const walk = async (dir, depth) => {
    if (depth > maxDepth || seen >= maxFiles) return;
    let ents;
    try {
      ents = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of ents) {
      if (seen >= maxFiles) return;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name.startsWith('.') || e.name.endsWith('~')) continue;
        await walk(full, depth + 1);
      } else if (e.isFile() && e.name.toLowerCase().endsWith('.asset')) {
        seen++;
        let n = 0;
        let fh;
        try {
          fh = await fsp.open(full, 'r');
          ({ bytesRead: n } = await fh.read(buf, 0, buf.length, 0));
        } catch {
          continue;
        } finally {
          if (fh) await fh.close().catch(() => {});
        }
        const head = buf.toString('utf8', 0, n);
        if (!isBuildProfileYaml(head)) continue;
        const bt = /m_BuildTarget:\s*(\d+)/.exec(head);
        const num = bt ? Number(bt[1]) : null;
        const target = TARGET_IDS.find((id) => TARGETS[id].buildProfileId === num) || null;
        const rel = path.relative(projectPath, full).split(path.sep).join('/');
        const nm = /^\s*m_Name:\s*(.*)$/m.exec(head);
        out.push({ path: rel, name: (nm && nm[1].trim()) || path.basename(full, '.asset'), target, buildTarget: num });
      }
    }
  };
  await walk(root, 0);
  return out.sort((a, b) => a.path.localeCompare(b.path));
}

// ---------------------------------------------------------------------------- editors

function exeFromLocation(loc) {
  if (!loc) return null;
  let p = String(loc);
  if (/unity\.exe$/i.test(p)) return p;
  // a folder: <ver>, <ver>\Editor
  if (isFile(path.join(p, 'Unity.exe'))) return path.join(p, 'Unity.exe');
  if (isFile(path.join(p, 'Editor', 'Unity.exe'))) return path.join(p, 'Editor', 'Unity.exe');
  return path.join(p, 'Editor', 'Unity.exe');
}

/** Version from the folder name (".../Hub/Editor/6000.0.23f1/Editor/Unity.exe") or the Hub entry. */
function versionFromExe(exe) {
  const parts = path.resolve(exe).split(/[\\/]/);
  for (let i = parts.length - 1; i >= 0; i--) {
    if (/^\d{4}\.\d+\.\d+[abfpx]\d+/i.test(parts[i])) return parts[i];
  }
  return '';
}

function scanEditorRoot(root, source) {
  const out = [];
  let ents;
  try {
    ents = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const e of ents) {
    if (!e.isDirectory()) continue;
    const exe = path.join(root, e.name, 'Editor', 'Unity.exe');
    if (isFile(exe)) out.push({ version: e.name, exe, source });
  }
  return out;
}

/**
 * Installed editors: Unity Hub's `editors-v2.json` (manually located editors:
 * { schema_version: "2", data: [{ version, location: ["...\\Unity.exe"] }] }), the Hub install folder
 * from `secondaryInstallPath.json` (a JSON string; "" = default), the default
 * `%ProgramFiles%\Unity\Hub\Editor\<ver>\Editor\Unity.exe`, and extra folders from the settings.
 */
function readEditors(envPaths, { extraRoots = [], extraExes = [] } = {}) {
  const dir = hubDir(envPaths);
  const found = [];
  const ev2 = readJson(path.join(dir, 'editors-v2.json')) || readJson(path.join(dir, 'editors.json'));
  const list = ev2 ? (Array.isArray(ev2.data) ? ev2.data : Array.isArray(ev2) ? ev2 : ev2.data && typeof ev2.data === 'object' ? Object.values(ev2.data) : []) : [];
  for (const e of list) {
    if (!e) continue;
    const locs = Array.isArray(e.location) ? e.location : e.location ? [e.location] : e.path ? [e.path] : [];
    for (const loc of locs) {
      const exe = exeFromLocation(loc);
      if (exe && isFile(exe)) found.push({ version: e.version || versionFromExe(exe), exe, source: 'hub' });
    }
  }
  const secondary = readJson(path.join(dir, 'secondaryInstallPath.json'));
  if (typeof secondary === 'string' && secondary.trim()) found.push(...scanEditorRoot(secondary.trim(), 'hub'));
  found.push(...scanEditorRoot(path.join(envPaths.programFiles, 'Unity', 'Hub', 'Editor'), 'default'));
  for (const r of extraRoots) found.push(...scanEditorRoot(r, 'user'));
  for (const x of extraExes) {
    const exe = exeFromLocation(x);
    if (exe && isFile(exe)) found.push({ version: versionFromExe(exe) || 'custom', exe, source: 'user' });
  }
  const seen = new Set();
  const out = [];
  for (const e of found) {
    const k = pathKey(e.exe);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push({ ...e, platforms: editorPlatforms(e.exe) });
  }
  return out.sort((a, b) => compareVersions(b.version, a.version));
}

/** Build targets whose module folder exists under <Editor>\Data\PlaybackEngines (case-insensitive). */
function editorPlatforms(exe) {
  const pe = path.join(path.dirname(exe), 'Data', 'PlaybackEngines');
  let names;
  try {
    names = fs.readdirSync(pe).map((n) => n.toLowerCase());
  } catch {
    return [];
  }
  return TARGET_IDS.filter((id) => names.includes(TARGETS[id].engine.toLowerCase()));
}

/** Compare Unity versions like 2022.3.10f1 / 6000.0.23f1 (a < b < f < p). */
function compareVersions(a, b) {
  const parse = (v) => {
    const m = /^(\d+)\.(\d+)\.(\d+)([abfpcx]?)(\d*)/i.exec(String(v || ''));
    if (!m) return [0, 0, 0, 0, 0];
    const rank = { a: 0, b: 1, c: 2, x: 2, f: 3, p: 4 }[m[4].toLowerCase()] ?? 3;
    return [Number(m[1]), Number(m[2]), Number(m[3]), rank, Number(m[5] || 0)];
  };
  const pa = parse(a);
  const pb = parse(b);
  for (let i = 0; i < 5; i++) if (pa[i] !== pb[i]) return pa[i] - pb[i];
  return 0;
}

function findEditor(editors, version, overrideExe) {
  if (overrideExe) {
    const e = editors.find((x) => pathKey(x.exe) === pathKey(overrideExe));
    if (e) return e;
  }
  return editors.find((e) => e.version === version) || null;
}

/** Merge Hub projects with user-added folders (deduplicated by path; hidden ones removed). */
function listProjects(envPaths, { extraProjects = [], hidden = [] } = {}) {
  const hub = readHubProjects(hubDir(envPaths));
  const hiddenKeys = new Set(hidden.map(pathKey));
  const seen = new Set();
  const out = [];
  for (const p of [...hub, ...extraProjects.map((x) => ({ path: path.resolve(x), title: path.basename(x), source: 'user', lastModified: 0, favorite: false }))]) {
    const k = pathKey(p.path);
    if (seen.has(k) || hiddenKeys.has(k)) continue;
    seen.add(k);
    out.push(p);
  }
  return out;
}

/** Cheap per-project summary for the list. */
function projectSummary(p, editors) {
  const exists = isDir(p.path);
  const version = exists ? readProjectVersion(p.path) || p.hubVersion || '' : p.hubVersion || '';
  const editor = findEditor(editors, version, p.editorOverride);
  return {
    path: p.path,
    name: p.title,
    source: p.source,
    favorite: !!p.favorite,
    lastModified: p.lastModified || 0,
    exists,
    editorVersion: version,
    editorInstalled: !!editor,
    editorExe: editor ? editor.exe : null,
    open: exists ? lockState(p.path) === 'open' : false,
  };
}

module.exports = {
  TARGETS,
  TARGET_IDS,
  defaultEnv,
  hubDir,
  readHubProjects,
  readHubProjectsDb,
  readHubProjectsJson,
  hubFound,
  readProjectVersion,
  readPlayerSettings,
  isUnityProject,
  lockState,
  findBuildProfiles,
  findBuildProfilesAsync,
  isBuildProfileYaml,
  readEditors,
  editorPlatforms,
  compareVersions,
  findEditor,
  listProjects,
  projectSummary,
  pathKey,
  versionFromExe,
  readJson,
  readText,
  isDir,
  isFile,
};
