'use strict';
// Background Unity jobs (builds, test runs): spawn, tail the log, cancel, collect the result.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const childProcess = require('child_process');
const { ProgressTracker, parseCompilerMessages, buildOutcome, testOutcome } = require('./logparse');
const { parseNUnit } = require('./nunit');
const { buildArgs, testArgs, reportPathFor } = require('./cmdline');
const { lockState, pathKey } = require('./discovery');

const MAX_LOG_PARSE = 64 * 1024 * 1024;

/** Kill a process and its children with Windows' own taskkill (no shell). */
function killTree(pid) {
  if (!pid) return false;
  if (process.platform !== 'win32') {
    try {
      process.kill(pid, 'SIGKILL');
      return true;
    } catch {
      return false;
    }
  }
  const exe = path.join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32', 'taskkill.exe');
  const r = childProcess.spawnSync(exe, ['/PID', String(pid), '/T', '/F'], { windowsHide: true, timeout: 15000 });
  return r.status === 0;
}

/** Total size of all files below `dir` (0 when missing). */
function folderSize(dir, limit = 200000) {
  let total = 0;
  let count = 0;
  const stack = [dir];
  while (stack.length && count < limit) {
    const d = stack.pop();
    let ents;
    try {
      ents = fs.readdirSync(d, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of ents) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) stack.push(full);
      else if (e.isFile()) {
        try {
          total += fs.statSync(full).size;
        } catch {
          /* ignore */
        }
        count++;
      }
    }
  }
  return total;
}

function readFreshFile(file, sinceMs) {
  try {
    const st = fs.statSync(file);
    if (st.mtimeMs < sinceMs - 2000) return null;
    return fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch {
    return null;
  }
}

function readLogText(file) {
  try {
    const st = fs.statSync(file);
    if (st.size <= MAX_LOG_PARSE) return fs.readFileSync(file, 'utf8');
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(MAX_LOG_PARSE);
      const n = fs.readSync(fd, buf, 0, buf.length, st.size - buf.length);
      return buf.toString('utf8', 0, n);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

function newId(now) {
  const d = new Date(now);
  const stamp = `${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}-${String(d.getHours()).padStart(2, '0')}${String(d.getMinutes()).padStart(2, '0')}${String(d.getSeconds()).padStart(2, '0')}`;
  return `${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

class JobManager extends EventEmitter {
  /**
   * @param {object} o
   * @param {string} o.dataDir           module data folder (logs/, reports/, tests/ live there)
   * @param {Function} [o.spawn]         child_process.spawn compatible (tests inject a fake Unity)
   * @param {Function} [o.kill]          (pid) => void
   * @param {Function} [o.isLocked]      (projectPath) => boolean
   * @param {Function} [o.now]
   * @param {number} [o.pollMs]
   */
  constructor({ dataDir, spawn = childProcess.spawn, kill = killTree, isLocked = (p) => lockState(p) === 'open', now = Date.now, pollMs = 500 } = {}) {
    super();
    this.dataDir = dataDir;
    this.spawn = spawn;
    this.kill = kill;
    this.isLocked = isLocked;
    this.now = now;
    this.pollMs = pollMs;
    this.jobs = new Map(); // id -> internal job
    for (const sub of ['logs', 'reports', 'tests']) fs.mkdirSync(path.join(dataDir, sub), { recursive: true });
  }

  running() {
    return [...this.jobs.values()].filter((j) => j.status === 'running').map((j) => this.snapshot(j));
  }

  get(id) {
    const j = this.jobs.get(id);
    return j ? this.snapshot(j) : null;
  }

  runningFor(projectPath) {
    const k = pathKey(projectPath);
    return [...this.jobs.values()].find((j) => j.status === 'running' && pathKey(j.projectPath) === k) || null;
  }

  checkCanStart(projectPath) {
    const busy = this.runningFor(projectPath);
    if (busy) {
      const e = new Error(`A ${busy.kind === 'test' ? 'test run' : 'build'} is already running for this project.`);
      e.code = 'BUSY';
      throw e;
    }
    if (this.isLocked(projectPath)) {
      const e = new Error('The project is open in the Unity Editor. Close it first (Unity can only open a project once).');
      e.code = 'PROJECT_OPEN';
      throw e;
    }
  }

  /**
   * Start a build. `o`: { project: { path, name }, editorExe, editorVersion, target, profile, outputDir,
   * version, development, nographics, origin, sessionId }.
   */
  startBuild(o) {
    const projectPath = o.project.path;
    this.checkCanStart(projectPath);
    const id = newId(this.now());
    const logFile = path.join(this.dataDir, 'logs', `${id}.log`);
    const reportFile = reportPathFor(o.outputDir);
    const args = buildArgs({
      projectPath,
      target: o.target,
      profile: o.profile,
      outputDir: o.outputDir,
      version: o.version,
      development: o.development,
      nographics: o.nographics,
      logFile,
      reportFile,
    });
    const job = {
      id,
      kind: 'build',
      projectPath,
      projectName: o.project.name || path.basename(projectPath),
      editorExe: o.editorExe,
      editorVersion: o.editorVersion || '',
      target: o.target || null,
      profile: o.profile || null,
      version: o.version || '',
      development: !!o.development,
      outputDir: o.outputDir,
      logFile,
      reportFile,
      origin: o.origin || 'ui',
      by: o.by || null,
      sessionId: o.sessionId || null,
      args,
    };
    return this._start(job, new ProgressTracker({ kind: 'build', now: this.now }));
  }

  /** Start a test run. `o`: { project, editorExe, editorVersion, platform, nographics, origin }. */
  startTests(o) {
    const projectPath = o.project.path;
    this.checkCanStart(projectPath);
    const id = newId(this.now());
    const logFile = path.join(this.dataDir, 'logs', `${id}.log`);
    const resultsFile = path.join(this.dataDir, 'tests', `${id}.xml`);
    const args = testArgs({ projectPath, platform: o.platform, resultsFile, logFile, nographics: o.nographics, filter: o.filter });
    const job = {
      id,
      kind: 'test',
      projectPath,
      projectName: o.project.name || path.basename(projectPath),
      editorExe: o.editorExe,
      editorVersion: o.editorVersion || '',
      platform: o.platform,
      logFile,
      resultsFile,
      origin: o.origin || 'ui',
      by: o.by || null,
      sessionId: o.sessionId || null,
      args,
    };
    return this._start(job, new ProgressTracker({ kind: 'test', now: this.now }));
  }

  _start(job, tracker) {
    try {
      fs.rmSync(job.logFile, { force: true });
    } catch {
      /* ignore */
    }
    job.status = 'running';
    job.startedAt = this.now();
    job.endedAt = null;
    job.tracker = tracker;
    job.offset = 0;
    job.cancelRequested = false;
    job.waiters = [];
    let child;
    try {
      child = this.spawn(job.editorExe, job.args, { windowsHide: true, stdio: 'ignore', detached: false });
    } catch (err) {
      throw new Error(`Could not start Unity (${job.editorExe}): ${err.message}`);
    }
    job.child = child;
    job.pid = child.pid;
    this.jobs.set(job.id, job);
    child.on('error', (err) => {
      if (job.status !== 'running') return;
      job.tracker.fatal = job.tracker.fatal || `Could not start Unity: ${err.message}`;
      this._finish(job, null);
    });
    child.on('exit', (code) => {
      // Let the last bytes reach the log first.
      setTimeout(() => this._finish(job, code), 150);
    });
    job.timer = setInterval(() => this._poll(job), this.pollMs);
    if (job.timer.unref) job.timer.unref();
    this.emit('started', this.snapshot(job));
    return this.snapshot(job);
  }

  _poll(job) {
    let fd;
    try {
      fd = fs.openSync(job.logFile, 'r');
    } catch {
      return;
    }
    let changed = false;
    try {
      const size = fs.fstatSync(fd).size;
      if (size < job.offset) job.offset = 0; // truncated / recreated
      while (job.offset < size) {
        const len = Math.min(size - job.offset, 1024 * 1024);
        const buf = Buffer.alloc(len);
        const n = fs.readSync(fd, buf, 0, len, job.offset);
        if (n <= 0) break;
        job.offset += n;
        if (job.tracker.push(buf.toString('utf8', 0, n))) changed = true;
      }
    } catch {
      /* ignore */
    } finally {
      fs.closeSync(fd);
    }
    if (changed) this.emit('update', this.snapshot(job));
  }

  cancel(id) {
    const job = this.jobs.get(id);
    if (!job || job.status !== 'running') return false;
    job.cancelRequested = true;
    try {
      this.kill(job.pid);
    } catch {
      /* ignore */
    }
    this.emit('update', this.snapshot(job));
    return true;
  }

  /** Resolves with the final snapshot (immediately when already finished). */
  wait(id) {
    const job = this.jobs.get(id);
    if (!job) return Promise.reject(new Error('Unknown job: ' + id));
    if (job.status !== 'running') return Promise.resolve(this.snapshot(job));
    return new Promise((resolve) => job.waiters.push(resolve));
  }

  _finish(job, exitCode) {
    if (job.status !== 'running') return;
    clearInterval(job.timer);
    this._poll(job);
    job.tracker.end();
    job.exitCode = exitCode;
    job.endedAt = this.now();
    job.durationSec = Math.max(0, Math.round((job.endedAt - job.startedAt) / 100) / 10);
    const logText = readLogText(job.logFile);
    job.compilerMessages = parseCompilerMessages(logText, { projectPath: job.projectPath, max: 500 });
    const cancelled = job.cancelRequested;
    if (job.kind === 'build') {
      const text = readFreshFile(job.reportFile, job.startedAt);
      let report = null;
      if (text) {
        try {
          report = JSON.parse(text);
        } catch {
          report = null;
        }
      }
      if (report) {
        job.reportCopy = path.join(this.dataDir, 'reports', `${job.id}.json`);
        try {
          fs.writeFileSync(job.reportCopy, text);
        } catch {
          job.reportCopy = null;
        }
        job.outputPath = report.outputPath || null;
        job.version = report.version || job.version;
        job.buildTarget = report.buildTarget || null;
        if (!job.target && report.viceTarget) job.target = report.viceTarget;
        job.unitySize = report.summary ? Number(report.summary.totalSize) || 0 : 0;
        job.warnings = report.summary ? Number(report.summary.totalWarnings) || 0 : 0;
        job.reportMessages = Array.isArray(report.messages) ? report.messages.slice(0, 50) : [];
      }
      const o = buildOutcome({ exitCode, tracker: job.tracker, report, cancelled });
      job.status = o.status;
      job.message = o.message;
      job.size = job.status === 'succeeded' ? folderSize(job.outputDir) || job.unitySize || 0 : 0;
    } else {
      let results = null;
      const xml = readFreshFile(job.resultsFile, job.startedAt);
      if (xml) {
        try {
          results = parseNUnit(xml, { projectPath: job.projectPath });
        } catch {
          results = null;
        }
      }
      job.results = results;
      const o = testOutcome({ exitCode, tracker: job.tracker, results, cancelled });
      job.status = o.status;
      job.message = o.message;
    }
    if (job.status !== 'succeeded' && !cancelled && job.compilerMessages.some((m) => m.severity === 'error') && !/compiler/i.test(job.message)) {
      job.message = `${job.message} Scripts have compiler errors.`.trim();
    }
    job.tracker.finish(job.status);
    job.child = null;
    const snap = this.snapshot(job);
    this.emit('finished', snap);
    for (const w of job.waiters.splice(0)) w(snap);
  }

  /** Plain JSON view of a job (what the UI / history / tools get). */
  snapshot(job) {
    const p = job.tracker ? job.tracker.snapshot() : { phases: [] };
    const errors = (job.compilerMessages || []).filter((m) => m.severity === 'error');
    const warnings = (job.compilerMessages || []).filter((m) => m.severity === 'warning');
    return {
      id: job.id,
      kind: job.kind,
      status: job.status,
      message: job.message || '',
      projectPath: job.projectPath,
      projectName: job.projectName,
      editorVersion: job.editorVersion,
      target: job.target || null,
      profile: job.profile || null,
      platform: job.platform || null,
      version: job.version || '',
      development: !!job.development,
      outputDir: job.outputDir || null,
      outputPath: job.outputPath || null,
      logFile: job.logFile,
      reportFile: job.reportCopy || null,
      resultsFile: job.kind === 'test' ? job.resultsFile : null,
      startedAt: job.startedAt,
      endedAt: job.endedAt || null,
      durationSec: job.durationSec != null ? job.durationSec : null,
      size: job.size || 0,
      exitCode: job.exitCode != null ? job.exitCode : null,
      origin: job.origin,
      by: job.by || null,
      sessionId: job.sessionId || null,
      cancelRequested: !!job.cancelRequested,
      phase: p.phase || '',
      detail: p.detail || '',
      phases: p.phases || [],
      imports: p.imports || 0,
      errorCount: errors.length,
      warningCount: warnings.length,
      compilerMessages: (job.compilerMessages || []).slice(0, 200),
      reportMessages: job.reportMessages || [],
      tests: job.results
        ? {
            total: job.results.total,
            passed: job.results.passed,
            failed: job.results.failed,
            skipped: job.results.skipped,
            inconclusive: job.results.inconclusive,
            durationSec: job.results.durationSec,
          }
        : null,
    };
  }

  /** Stop everything (backend quitting). */
  shutdown() {
    for (const j of this.jobs.values()) {
      if (j.status === 'running') this.cancel(j.id);
    }
  }
}

module.exports = { JobManager, killTree, folderSize, newId };
