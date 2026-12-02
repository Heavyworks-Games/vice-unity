'use strict';
// The read-only SQLite reader, checked against databases written by real SQLite (node:sqlite,
// Node >= 22.5; skipped on older Node).

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { SqliteReader, readTable, readVarint, parseColumns } = require('../lib/sqlite');
const os = require('os');
const tmpDir = (prefix = 'vice-unity-sqlite-') => fs.mkdtempSync(path.join(os.tmpdir(), prefix));
let sqlite = null;
try {
  sqlite = require('node:sqlite');
} catch {
  sqlite = null;
}

const skip = !sqlite && 'node:sqlite not available';

function hubLikeRows(n, bigEvery = 7) {
  const rows = [];
  for (let i = 0; i < n; i++) {
    const p = `C:\\Projects\\Game ${i} ünïcödé`;
    const data = { title: `Game ${i}`, path: p, version: '6000.3.26f1', isFavorite: i % 5 === 0, notes: i % bigEvery === 0 ? 'x'.repeat(9000 + i) : '' };
    rows.push({ path: p, data: JSON.stringify(data), updated_at: 1796000000000 + i });
  }
  return rows;
}

test('varints and CREATE TABLE columns', () => {
  assert.deepEqual(readVarint(Buffer.from([0x05]), 0), [5, 1]);
  assert.deepEqual(readVarint(Buffer.from([0x81, 0x00]), 0), [128, 2]);
  assert.deepEqual(readVarint(Buffer.from([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]), 0)[1], 9);
  const cols = parseColumns('CREATE TABLE projects (\n path TEXT PRIMARY KEY,\n data TEXT NOT NULL,\n "updated_at" INTEGER NOT NULL, CHECK (length(path) > 0))');
  assert.deepEqual(cols.map((c) => c.name), ['path', 'data', 'updated_at']);
  assert.equal(parseColumns('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)')[0].rowidAlias, true);
});

test('reads a rollback-journal database with interior pages and overflow chains', { skip }, () => {
  const dir = tmpDir();
  const file = path.join(dir, 'hub.db');
  const db = new sqlite.DatabaseSync(file);
  db.exec('PRAGMA page_size=4096; CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL); CREATE TABLE projects (path TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);');
  db.prepare('INSERT INTO meta VALUES (?, ?)').run('projects_json_migrated', '1');
  const ins = db.prepare('INSERT INTO projects VALUES (?, ?, ?)');
  const rows = hubLikeRows(400);
  db.exec('BEGIN');
  for (const r of rows) ins.run(r.path, r.data, r.updated_at);
  db.exec('COMMIT');
  db.close();
  const got = readTable(file, 'projects');
  assert.equal(got.length, rows.length);
  assert.deepEqual(got, rows);
  assert.deepEqual(readTable(file, 'meta'), [{ key: 'projects_json_migrated', value: '1' }]);
  assert.equal(readTable(file, 'nope'), null);
});

test('applies committed WAL frames that are not checkpointed yet, ignores a torn last frame', { skip }, () => {
  const dir = tmpDir();
  const file = path.join(dir, 'hub.db');
  const db = new sqlite.DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE projects (path TEXT PRIMARY KEY, data TEXT NOT NULL, updated_at INTEGER NOT NULL);');
  const ins = db.prepare('INSERT INTO projects VALUES (?, ?, ?)');
  const rows = hubLikeRows(60, 9);
  for (const r of rows) ins.run(r.path, r.data, r.updated_at);
  db.prepare('UPDATE projects SET updated_at = 1 WHERE path = ?').run(rows[3].path);
  rows[3].updated_at = 1;
  // Snapshot the files while the connection is open (as Unity Hub keeps it open).
  const snap = path.join(dir, 'snap.db');
  fs.copyFileSync(file, snap);
  fs.copyFileSync(file + '-wal', snap + '-wal');
  assert.ok(fs.statSync(snap + '-wal').size > 0, 'wal has frames');
  assert.deepEqual(readTable(snap, 'projects'), rows);

  // One more transaction, then tear its last frame: the reader must fall back to the state before it.
  db.prepare('DELETE FROM projects WHERE path = ?').run(rows[0].path);
  const snap2 = path.join(dir, 'snap2.db');
  fs.copyFileSync(file, snap2);
  const wal = fs.readFileSync(file + '-wal');
  wal[wal.length - 10] ^= 0xff;
  fs.writeFileSync(snap2 + '-wal', wal);
  assert.deepEqual(readTable(snap2, 'projects'), rows);
  // Untorn: the delete is visible.
  fs.copyFileSync(file + '-wal', snap2 + '-wal');
  assert.deepEqual(readTable(snap2, 'projects'), rows.slice(1));
  db.close();
});

test('INTEGER PRIMARY KEY gets the rowid; numbers and NULLs decode', { skip }, () => {
  const dir = tmpDir();
  const file = path.join(dir, 't.db');
  const db = new sqlite.DatabaseSync(file);
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, a INTEGER, b REAL, c TEXT, d BLOB)');
  db.prepare('INSERT INTO t VALUES (?, ?, ?, ?, ?)').run(7, -5, 1.5, null, Buffer.from([1, 2]));
  db.prepare('INSERT INTO t VALUES (?, ?, ?, ?, ?)').run(9, 2 ** 40, -0.25, 'x', null);
  db.prepare('INSERT INTO t VALUES (?, ?, ?, ?, ?)').run(10, 0, 0, '', null);
  db.close();
  const got = readTable(file, 't');
  assert.equal(got[0].id, 7);
  assert.equal(got[0].a, -5);
  assert.equal(got[0].b, 1.5);
  assert.equal(got[0].c, null);
  assert.deepEqual([...got[0].d], [1, 2]);
  assert.equal(got[1].a, 2 ** 40);
  assert.equal(got[2].a, 0);
  assert.equal(got[2].c, '');
});

test('rejects files that are not SQLite', () => {
  assert.throws(() => new SqliteReader(Buffer.from('not a database at all, sorry'.repeat(10))), /Not an SQLite database/);
});
