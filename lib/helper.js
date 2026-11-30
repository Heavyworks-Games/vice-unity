'use strict';
// The build helper: an embedded Unity package (Packages/com.vice.build) copied from ../helper.
// Unity loads every folder in Packages/ that has a package.json, so manifest.json is not edited.

const fs = require('fs');
const path = require('path');

const PACKAGE_NAME = 'com.vice.build';
const SOURCE_DIR = path.join(__dirname, '..', 'helper', PACKAGE_NAME);
/** Files of the package, relative to the package folder (forward slashes). */
const FILES = ['package.json', 'README.md', 'Editor/Vice.Build.Editor.asmdef', 'Editor/ViceBuild.cs'];

function bundledVersion(sourceDir = SOURCE_DIR) {
  const j = JSON.parse(fs.readFileSync(path.join(sourceDir, 'package.json'), 'utf8'));
  return j.version;
}

/** The generated files: [{ rel, content }]. The C# file's HelperVersion constant is kept in sync with package.json. */
function generateFiles(sourceDir = SOURCE_DIR) {
  const version = bundledVersion(sourceDir);
  return FILES.map((rel) => {
    let content = fs.readFileSync(path.join(sourceDir, ...rel.split('/')), 'utf8').replace(/^﻿/, '');
    if (rel.endsWith('ViceBuild.cs')) {
      content = content.replace(/public const string HelperVersion = "[^"]*";/, `public const string HelperVersion = "${version}";`);
    }
    // Unity is happy with LF; keep the repository's line endings out of the user's project diff.
    content = content.replace(/\r\n/g, '\n');
    return { rel, content };
  });
}

function packageDir(projectPath) {
  return path.join(projectPath, 'Packages', PACKAGE_NAME);
}

/** { installed, version, current, path } */
function status(projectPath, sourceDir = SOURCE_DIR) {
  const dir = packageDir(projectPath);
  let pj = null;
  try {
    pj = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8').replace(/^﻿/, ''));
  } catch {
    pj = null;
  }
  const installed = !!(pj && pj.name === PACKAGE_NAME && fs.existsSync(path.join(dir, 'Editor', 'ViceBuild.cs')));
  const version = installed ? String(pj.version || '') : '';
  return { installed, version, current: installed && version === bundledVersion(sourceDir), path: dir };
}

/** Writes (or updates) Packages/com.vice.build. Returns the list of written files. */
function install(projectPath, sourceDir = SOURCE_DIR) {
  if (!fs.existsSync(path.join(projectPath, 'Packages')) && !fs.existsSync(path.join(projectPath, 'Assets'))) {
    throw new Error('Not a Unity project: ' + projectPath);
  }
  const dir = packageDir(projectPath);
  const existing = status(projectPath, sourceDir);
  if (fs.existsSync(dir) && !existing.installed) {
    // A folder with that name that isn't ours: never overwrite someone else's files.
    let foreign = true;
    try {
      foreign = fs.readdirSync(dir).length > 0;
    } catch {
      foreign = true;
    }
    if (foreign) throw new Error(`Packages/${PACKAGE_NAME} exists but is not the Vice build helper; not touching it.`);
  }
  const written = [];
  for (const f of generateFiles(sourceDir)) {
    const target = path.join(dir, ...f.rel.split('/'));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, f.content, 'utf8');
    written.push(path.join('Packages', PACKAGE_NAME, ...f.rel.split('/')));
  }
  return written;
}

/** Deletes Packages/com.vice.build (including the .meta files Unity generated) - only if it is ours. */
function remove(projectPath) {
  const st = status(projectPath);
  const dir = packageDir(projectPath);
  if (!fs.existsSync(dir)) return false;
  if (!st.installed) throw new Error(`Packages/${PACKAGE_NAME} is not the Vice build helper; not removing it.`);
  fs.rmSync(dir, { recursive: true, force: true });
  return true;
}

module.exports = { PACKAGE_NAME, FILES, SOURCE_DIR, bundledVersion, generateFiles, packageDir, status, install, remove };
