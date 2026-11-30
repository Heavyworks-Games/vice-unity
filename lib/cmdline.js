'use strict';
// Unity command lines for builds, test runs and opening the Editor.

const path = require('path');
const { TARGETS } = require('./discovery');

const EXECUTE_METHOD = 'Vice.Build.ViceBuild.Run';

/** Folder-name-safe version text ("1.2.0", "1.2.0-beta 3" -> "1.2.0-beta_3"). */
function safeSegment(s) {
  const t = String(s || '').trim().replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').replace(/\s+/g, '_').replace(/[. ]+$/, '');
  return t || 'build';
}

/**
 * Output folder from a template relative to the project ({target}, {version}, {date}) or absolute.
 * Default: Builds/{target}/{version}.
 */
function resolveOutputDir(projectPath, { template, target, version, now = new Date() } = {}) {
  const tpl = String(template || 'Builds/{target}/{version}');
  const date = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
  const filled = tpl
    .replace(/\{target\}/g, safeSegment(target))
    .replace(/\{version\}/g, safeSegment(version || '0.0.0'))
    .replace(/\{date\}/g, date);
  return path.resolve(projectPath, filled);
}

/** The JSON report the helper writes next to (not inside) the output folder. */
function reportPathFor(outputDir) {
  return outputDir.replace(/[\\/]+$/, '') + '-vice-report.json';
}

function validateVersion(v) {
  if (v === undefined || v === null || v === '') return '';
  const s = String(v).trim();
  if (s.length > 64 || /[\r\n"]/.test(s)) throw new Error('Invalid version: ' + s);
  return s;
}

/**
 * Arguments for a background build:
 *   -batchmode -quit -projectPath <p> -buildTarget <t> -logFile <f>
 *   -executeMethod Vice.Build.ViceBuild.Run -viceTarget <id> -viceOutput <dir> [-viceVersion v] [-viceDev]
 *   -viceReport <json> [-activeBuildProfile <asset> -viceProfile <asset>] [-nographics]
 * With a build profile the profile decides the platform, so -buildTarget is left out.
 */
function buildArgs(o) {
  if (!o || !o.projectPath) throw new Error('projectPath is required');
  if (!o.profile && !TARGETS[o.target]) throw new Error('Unknown target: ' + o.target);
  if (!o.outputDir) throw new Error('outputDir is required');
  if (!o.logFile) throw new Error('logFile is required');
  const args = ['-batchmode', '-quit', '-projectPath', o.projectPath];
  if (!o.profile) args.push('-buildTarget', TARGETS[o.target].buildTarget);
  args.push('-logFile', o.logFile, '-executeMethod', EXECUTE_METHOD);
  if (o.target) args.push('-viceTarget', o.target);
  args.push('-viceOutput', o.outputDir);
  const version = validateVersion(o.version);
  if (version) args.push('-viceVersion', version);
  if (o.development) args.push('-viceDev');
  args.push('-viceReport', o.reportFile || reportPathFor(o.outputDir));
  if (o.profile) {
    const prof = String(o.profile).replace(/\\/g, '/');
    if (!/^Assets\/.+\.asset$/i.test(prof) || prof.includes('..')) throw new Error('Invalid build profile path: ' + o.profile);
    args.push('-activeBuildProfile', prof, '-viceProfile', prof);
  }
  if (o.nographics) args.push('-nographics');
  return args;
}

/**
 * Arguments for a test run. Note: no -quit (Unity quits by itself after -runTests).
 * Exit codes: 0 all passed, 2 some failed, 3 run error.
 */
function testArgs(o) {
  if (!o || !o.projectPath) throw new Error('projectPath is required');
  const platform = o.platform === 'PlayMode' ? 'PlayMode' : o.platform === 'EditMode' ? 'EditMode' : null;
  if (!platform) throw new Error('testPlatform must be EditMode or PlayMode');
  if (!o.resultsFile || !o.logFile) throw new Error('resultsFile and logFile are required');
  const args = ['-batchmode', '-projectPath', o.projectPath, '-runTests', '-testPlatform', platform, '-testResults', o.resultsFile, '-logFile', o.logFile];
  if (o.filter) args.push('-testFilter', String(o.filter));
  if (o.nographics) args.push('-nographics');
  return args;
}

function openEditorArgs(projectPath) {
  return ['-projectPath', projectPath];
}

/** For display ("Unity.exe -batchmode ..."), quoting like Windows does. */
function displayCommand(exe, args) {
  const q = (s) => (/[\s"]/.test(s) ? '"' + String(s).replace(/"/g, '\\"') + '"' : s);
  return [exe, ...args].map(q).join(' ');
}

module.exports = { EXECUTE_METHOD, buildArgs, testArgs, openEditorArgs, resolveOutputDir, reportPathFor, safeSegment, validateVersion, displayCommand };
