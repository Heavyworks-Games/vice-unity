'use strict';
// Unity log parsing: compiler messages, live progress phases, build / test outcome.

const path = require('path');

// Assets/Scripts/Player.cs(12,5): error CS0103: The name 'foo' does not exist in the current context
const COMPILER_RE = /^(?:.*?\s)?((?:[A-Za-z]:)?[^():\s][^():]*?\.cs)\((\d+),(\d+)\):\s*(error|warning)\s+(CS\d{4}):\s*(.*?)\s*$/;

/**
 * Compiler errors / warnings from log text. Unity prints each one several times (compile output,
 * then the summary), so they are de-duplicated. Relative paths are made absolute with projectPath.
 * Returns [{ severity, code, file, relFile, line, col, message }] in first-seen order.
 */
function parseCompilerMessages(text, { projectPath, includeWarnings = true, max = 2000 } = {}) {
  const out = [];
  const seen = new Set();
  for (const raw of String(text || '').split(/\r?\n/)) {
    if (raw.length > 4000 || raw.indexOf(': ') < 0 || raw.indexOf('CS') < 0) continue;
    const m = COMPILER_RE.exec(raw);
    if (!m) continue;
    const severity = m[4];
    if (severity === 'warning' && !includeWarnings) continue;
    const relFile = m[1].replace(/\\/g, '/');
    const key = `${relFile.toLowerCase()}|${m[2]}|${m[3]}|${m[5]}|${m[6]}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const file = path.isAbsolute(m[1]) || !projectPath ? path.normalize(m[1]) : path.join(projectPath, m[1]);
    out.push({ severity, code: m[5], file, relFile, line: Number(m[2]), col: Number(m[3]), message: m[6] });
    if (out.length >= max) break;
  }
  return out;
}

/** Group compiler messages by file: [{ file, relFile, errors, warnings, items }] (files with errors first). */
function groupByFile(messages) {
  const map = new Map();
  for (const m of messages) {
    const k = m.file.toLowerCase();
    if (!map.has(k)) map.set(k, { file: m.file, relFile: m.relFile, errors: 0, warnings: 0, items: [] });
    const g = map.get(k);
    g.items.push(m);
    if (m.severity === 'error') g.errors++;
    else g.warnings++;
  }
  const groups = [...map.values()];
  for (const g of groups) g.items.sort((a, b) => a.line - b.line || a.col - b.col);
  return groups.sort((a, b) => b.errors - a.errors || b.warnings - a.warnings || a.relFile.localeCompare(b.relFile));
}

/** "Assets/Foo.cs:12: CS0103 The name 'x' ..." lines for agents / notifications. */
function formatMessages(messages, limit = 20) {
  return messages.slice(0, limit).map((m) => `${m.relFile}:${m.line}: ${m.code} ${m.message}`);
}

// ---------------------------------------------------------------------------- progress

/** DisplayProgressbar titles (printed in batch mode) -> coarse phases. */
const PROGRESS_TITLES = [
  [/compil(e|ing) scripts|script compilation|compiling assemblies/i, 'Compiling scripts'],
  [/incremental player build/i, 'Writing player files'],
  [/shader/i, 'Compiling shaders'],
  [/import/i, 'Importing assets'],
  [/switch(ing)? platform|reimport.*platform/i, 'Switching platform'],
  [/il2cpp|converting managed assemblies|generating native code/i, 'IL2CPP'],
  [/gradle|apk|android/i, 'Android packaging'],
  [/build(ing)? (player|scene)|preparing build|postprocess|writing|packag|creating|asset bundle|build player/i, 'Building player'],
];

const FATAL_PATTERNS = [
  [/It looks like another Unity instance is running with this project open/i, 'The project is open in another Unity instance.'],
  [/^Scripts have compiler errors\.?/i, 'Scripts have compiler errors.'],
  [/No valid Unity Editor license found|License is not active|Unity has not been activated/i, 'No valid Unity license (sign in to Unity Hub).'],
  [/executeMethod class '.+' could not be found|executeMethod method .+ could not be found/i, 'The Vice build helper was not found in the project (install it again).'],
  [/^Couldn't set project path to:/i, 'Unity could not open the project folder.'],
];

/**
 * Feed log lines (`push(chunk)`); keeps phases, counters and the outcome. Pure: time comes from
 * the `now` function (tests pass a fake clock).
 */
class ProgressTracker {
  constructor({ kind = 'build', now = Date.now } = {}) {
    this.kind = kind;
    this.now = now;
    this.rest = '';
    this.phases = [];
    this.imports = 0;
    this.lastLine = '';
    this.detail = '';
    this.helperResult = null; // 'Succeeded' | 'Failed' | 'Cancelled' | 'Unknown'
    this.helperMessage = '';
    this.buildResult = null; // from "Build completed with a result of 'Succeeded'"
    this.buildSeconds = null;
    this.exitCode = null;
    this.fatal = null;
    this.errorsSeen = 0;
    this.testsDone = false;
    this.resultsSavedTo = null;
    this.target = null;
    this.batchExited = false;
    this.lines = 0;
    this._abortNext = false;
    this.setPhase('Starting Unity');
  }

  get phase() {
    return this.phases.length ? this.phases[this.phases.length - 1].name : '';
  }

  setPhase(name, detail) {
    const cur = this.phases[this.phases.length - 1];
    if (cur && cur.name === name) {
      if (detail) cur.detail = detail;
      return false;
    }
    const t = this.now();
    if (cur && !cur.endedAt) cur.endedAt = t;
    this.phases.push({ name, startedAt: t, endedAt: null, detail: detail || '' });
    if (this.phases.length > 40) this.phases.splice(1, this.phases.length - 40);
    return true;
  }

  finish(status) {
    const cur = this.phases[this.phases.length - 1];
    if (cur && !cur.endedAt) cur.endedAt = this.now();
    this.finalStatus = status;
  }

  /** Feed raw text; returns true when something visible changed. */
  push(chunk) {
    const text = this.rest + chunk;
    const parts = text.split(/\r?\n/);
    this.rest = parts.pop();
    let changed = false;
    for (const line of parts) if (this.line(line)) changed = true;
    return changed;
  }

  /** Flush a trailing partial line (at process exit). */
  end() {
    if (this.rest) {
      const l = this.rest;
      this.rest = '';
      return this.line(l);
    }
    return false;
  }

  line(raw) {
    this.lines++;
    const line = raw.length > 2000 ? raw.slice(0, 2000) : raw;
    const t = line.trim();
    if (!t) return false;
    if (this._abortNext) {
      this._abortNext = false;
      if (!this.fatal) this.fatal = t;
    }
    let m;
    if ((m = /^\[ViceBuild\] phase: (.+)$/.exec(t))) {
      const v = /^Setting version (.+)$/i.exec(m[1]);
      return v ? this.setPhase('Setting version', v[1]) : this.setPhase(m[1]);
    }
    if (/^BuildPlayer: start building target/.test(t)) {
      if (this.phases.some((ph) => ph.name === 'Building player' || ph.name === 'Compiling player scripts')) return false;
      return this.setPhase('Building player', 'Preparing');
    }
    if ((m = /^Compiling shader "(.+?)"/.exec(t))) {
      this.shaders = (this.shaders || 0) + 1;
      this.setPhase('Compiling shaders');
      this.phases[this.phases.length - 1].detail = `${this.shaders} · ${m[1]}`;
      return this.shaders % 5 === 1;
    }
    // Bee build steps: "[190/359    0s] CopyFiles Builds/Win64/..."
    if ((m = /^\[\s*(\d+)\/(\d+)\s+\d+s\]\s+(\S+)/.exec(t))) {
      const action = m[3];
      if (/il2cpp/i.test(action)) this.setPhase('IL2CPP');
      else if (this.shaders && (this.phase === 'Compiling shaders' || this.phase === 'Building player' || this.phase === 'Compiling player scripts')) this.setPhase('Writing player files');
      const cur = this.phases[this.phases.length - 1];
      cur.detail = `step ${m[1]}/${m[2]}`;
      return Number(m[1]) % 20 === 0 || m[1] === m[2];
    }
    if (/^\[ScriptCompilation\] Requested script compilation because: Recompiling scripts for player build/.test(t)) {
      return this.setPhase('Compiling player scripts');
    }
    if ((m = /^\[ViceBuild\] result: (\w+)(.*)$/.exec(t))) {
      this.helperResult = m[1];
      this.helperMessage = m[2].trim().replace(/^\((.*)\)$/, '$1');
      return true;
    }
    if ((m = /^\[ViceBuild\] target: (\S+)/.exec(t))) {
      this.target = m[1];
      return false;
    }
    if ((m = /^DisplayProgressbar: (.+)$/.exec(t))) {
      const title = m[1].trim();
      if (/^(Undo|Hold on.*|Reload Script Assemblies)$/i.test(title)) return false;
      this.detail = title;
      for (const [re, phase] of PROGRESS_TITLES) {
        if (re.test(title)) {
          // During the player build, sub-steps are details of "Building player".
          if (this.phase === 'Building player' && phase !== 'Compiling shaders' && phase !== 'IL2CPP' && phase !== 'Android packaging' && phase !== 'Writing player files') {
            this.phases[this.phases.length - 1].detail = title;
            return true;
          }
          this.setPhase(phase, title);
          return true;
        }
      }
      if (this.phases.length) this.phases[this.phases.length - 1].detail = title;
      return true;
    }
    if (/^Start importing /.test(t)) {
      this.imports++;
      if (this.phase === 'Starting Unity' || this.phase === 'Licensing' || this.phase === 'Importing assets' || this.phase === 'Switching platform') {
        if (this.phase !== 'Switching platform') this.setPhase('Importing assets');
        this.phases[this.phases.length - 1].detail = `${this.imports} asset${this.imports === 1 ? '' : 's'}`;
      }
      return this.imports % 25 === 1;
    }
    if (/^\[ScriptCompilation\] Requested script compilation/.test(t)) {
      if (this.phase !== 'Building player') return this.setPhase('Compiling scripts');
      return false;
    }
    if (/^\[Licensing::Module\]/.test(t) && this.phase === 'Starting Unity') return this.setPhase('Licensing');
    if ((m = /Build completed with a result of '(\w+)'(?: in (\d+) seconds)?/.exec(t))) {
      this.buildResult = m[1];
      if (m[2]) this.buildSeconds = Number(m[2]);
      return true;
    }
    if ((m = /^Build Finished, Result: (\w+)/i.exec(t))) {
      const r = m[1].toLowerCase();
      this.buildResult = this.buildResult || (r === 'success' ? 'Succeeded' : r === 'failure' ? 'Failed' : m[1]);
      return true;
    }
    if (this.kind === 'test') {
      if (/^(Running tests for|Executing IPrebuildSetup|Entering Play Mode|Test run started|\[TestRunner\]|Running tests|TestRunner: )/i.test(t) || /RunStarted/i.test(t)) {
        return this.setPhase('Running tests');
      }
      if ((m = /^Saving results to: (.+)$/i.exec(t))) {
        this.resultsSavedTo = m[1].trim();
        this.testsDone = true;
        return this.setPhase('Saving results');
      }
      if (/^Test run completed|Test execution timed out|RunFinished/i.test(t)) {
        this.testsDone = true;
        return true;
      }
    }
    if ((m = /error CS\d{4}:/.exec(t))) {
      this.errorsSeen++;
      return false;
    }
    if (/^Aborting batchmode due to failure:/i.test(t)) {
      this._abortNext = true;
      return true;
    }
    if ((m = /^(?:Error building Player|BuildFailedException|UnityEditor\.Build\.BuildFailedException): ?(.*)$/.exec(t))) {
      if (!this.fatal) this.fatal = m[1] || t;
      return true;
    }
    for (const [re, msg] of FATAL_PATTERNS) {
      if (re.test(t)) {
        if (!this.fatal || /^Aborting/.test(this.fatal)) this.fatal = msg;
        return true;
      }
    }
    if ((m = /Application will terminate with return code (-?\d+)/.exec(t))) {
      this.exitCode = Number(m[1]);
      return false;
    }
    if (/^Exiting batchmode successfully now!/.test(t)) {
      this.batchExited = true;
      return false;
    }
    return false;
  }

  snapshot() {
    return {
      phase: this.phase,
      detail: (this.phases[this.phases.length - 1] || {}).detail || '',
      phases: this.phases.map((p) => ({ ...p })),
      imports: this.imports,
      errorsSeen: this.errorsSeen,
      fatal: this.fatal,
    };
  }
}

/**
 * Decide the outcome of a finished build.
 * Inputs: exit code, tracker, report (JSON written by the helper, or null), cancelled flag.
 */
function buildOutcome({ exitCode, tracker, report, cancelled }) {
  if (cancelled) return { status: 'cancelled', message: 'Cancelled.' };
  const reportResult = report && report.summary ? report.summary.result : null;
  const result = reportResult || tracker.helperResult || tracker.buildResult;
  if (exitCode === 0 && (result === 'Succeeded' || (!result && tracker.batchExited))) return { status: 'succeeded', message: 'Build succeeded.' };
  let message = tracker.fatal || tracker.helperMessage || '';
  if (!message && result && result !== 'Succeeded') message = `Build ${result.toLowerCase()}.`;
  if (!message && tracker.errorsSeen) message = 'Scripts have compiler errors.';
  if (!message) message = exitCode == null ? 'Unity stopped unexpectedly.' : `Unity exited with code ${exitCode}.`;
  return { status: 'failed', message };
}

/** Outcome of a test run (exit 0 = all passed, 2 = failures, 3 = run error). */
function testOutcome({ exitCode, tracker, results, cancelled }) {
  if (cancelled) return { status: 'cancelled', message: 'Cancelled.' };
  if (results) {
    if (results.failed > 0) return { status: 'failed', message: `${results.failed} of ${results.total} test${results.total === 1 ? '' : 's'} failed.` };
    if (exitCode === 0 || exitCode === 2 || exitCode === null) return { status: 'succeeded', message: `${results.passed} passed${results.skipped ? `, ${results.skipped} skipped` : ''}.` };
  }
  return { status: 'failed', message: tracker.fatal || (exitCode === 3 ? 'The test run could not start (see the log).' : `Unity exited with code ${exitCode}.`) };
}

module.exports = { COMPILER_RE, parseCompilerMessages, groupByFile, formatMessages, ProgressTracker, buildOutcome, testOutcome };
