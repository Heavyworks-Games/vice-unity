'use strict';
// Per-project history of builds and test runs (dataDir/history.json) + their logs / reports.

const fs = require('fs');
const path = require('path');
const { pathKey } = require('./discovery');

const PER_PROJECT = 50;
const TOTAL = 400;

class History {
  constructor(dataDir) {
    this.dataDir = dataDir;
    this.file = path.join(dataDir, 'history.json');
    this.jobs = [];
    this.load();
  }

  load() {
    try {
      const j = JSON.parse(fs.readFileSync(this.file, 'utf8').replace(/^﻿/, ''));
      this.jobs = Array.isArray(j.jobs) ? j.jobs : [];
    } catch {
      this.jobs = [];
    }
  }

  save() {
    const tmp = this.file + '.tmp';
    fs.mkdirSync(this.dataDir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, jobs: this.jobs }, null, 1));
    fs.renameSync(tmp, this.file);
  }

  /** Store a finished job snapshot (compact) and prune old entries (and their files). */
  add(job) {
    const entry = { ...job };
    delete entry.phases;
    entry.phases = (job.phases || []).map((p) => ({ name: p.name, startedAt: p.startedAt, endedAt: p.endedAt }));
    entry.compilerMessages = (job.compilerMessages || []).slice(0, 200);
    this.jobs = this.jobs.filter((j) => j.id !== entry.id);
    this.jobs.unshift(entry);
    this.prune();
    this.save();
    return entry;
  }

  prune() {
    const keep = [];
    const counts = new Map();
    const dropped = [];
    for (const j of this.jobs) {
      const k = pathKey(j.projectPath);
      const n = counts.get(k) || 0;
      if (n >= PER_PROJECT || keep.length >= TOTAL) {
        dropped.push(j);
        continue;
      }
      counts.set(k, n + 1);
      keep.push(j);
    }
    this.jobs = keep;
    for (const j of dropped) this.deleteFiles(j);
  }

  deleteFiles(j) {
    for (const f of [j.logFile, j.reportFile, j.resultsFile]) {
      if (!f) continue;
      // Only files inside our data folder (never anything in the user's project).
      const rel = path.relative(this.dataDir, f);
      if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
      try {
        fs.rmSync(f, { force: true });
      } catch {
        /* ignore */
      }
    }
  }

  list(projectPath) {
    if (!projectPath) return this.jobs.slice();
    const k = pathKey(projectPath);
    return this.jobs.filter((j) => pathKey(j.projectPath) === k);
  }

  get(id) {
    return this.jobs.find((j) => j.id === id) || null;
  }

  latest(projectPath, kind) {
    return this.list(projectPath).find((j) => !kind || j.kind === kind) || null;
  }

  clear(projectPath) {
    const k = pathKey(projectPath);
    const gone = this.jobs.filter((j) => pathKey(j.projectPath) === k);
    this.jobs = this.jobs.filter((j) => pathKey(j.projectPath) !== k);
    for (const j of gone) this.deleteFiles(j);
    this.save();
    return gone.length;
  }
}

module.exports = { History, PER_PROJECT, TOTAL };
