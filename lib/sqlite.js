'use strict';
// (Shared with the Unity Hub module, vice-unity-hub/lib/sqlite.js.) A tiny READ-ONLY SQLite reader: enough to read one rowid table (Unity Hub 3.x keeps its project
// list in %APPDATA%\UnityHub\hub.db). Vice module backends run on Electron's Node 20, which has no
// node:sqlite, and the module has no npm dependencies.
//
// Supports: page sizes 512..65536, reserved bytes, table b-trees (interior + leaf), overflow pages,
// UTF-8 / UTF-16 text, and the write-ahead log (<db>-wal): committed frames that are not
// checkpointed yet are applied the way SQLite's own WAL recovery does (salts + cumulative
// checksums, up to the last commit frame). Nothing is ever written; the files are opened read-only
// (Windows lets us read while Unity Hub has them open).
//
// Not supported (throws): WITHOUT ROWID tables, encrypted databases.

const fs = require('fs');

const HEADER = 'SQLite format 3\u0000';

class SqliteError extends Error {}

function readVarint(buf, pos) {
  let v = 0;
  for (let i = 0; i < 8; i++) {
    const b = buf[pos + i];
    v = v * 128 + (b & 0x7f);
    if (!(b & 0x80)) return [v, i + 1];
  }
  v = v * 256 + buf[pos + 8];
  return [v, 9];
}

/** WAL: returns Map pageNo -> Buffer of the newest committed version, plus the db size in pages. */
function readWal(walBuf, pageSize) {
  const pages = new Map();
  if (!walBuf || walBuf.length < 32) return { pages, dbSize: 0 };
  const magic = walBuf.readUInt32BE(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) return { pages, dbSize: 0 };
  const bigEndian = (magic & 1) === 1;
  const walPageSize = walBuf.readUInt32BE(8) === 1 ? 65536 : walBuf.readUInt32BE(8);
  if (pageSize && walPageSize !== pageSize) return { pages, dbSize: 0 };
  const salt1 = walBuf.readUInt32BE(16);
  const salt2 = walBuf.readUInt32BE(20);
  const word = bigEndian ? (b, o) => b.readUInt32BE(o) : (b, o) => b.readUInt32LE(o);
  // Checksum (SQLite walChecksumBytes): pairs of 32-bit words.
  let s0 = 0;
  let s1 = 0;
  const sum = (b, start, end) => {
    for (let o = start; o < end; o += 8) {
      s0 = (s0 + word(b, o) + s1) >>> 0;
      s1 = (s1 + word(b, o + 4) + s0) >>> 0;
    }
  };
  sum(walBuf, 0, 24);
  if (walBuf.readUInt32BE(24) !== s0 || walBuf.readUInt32BE(28) !== s1) return { pages, dbSize: 0 };

  const frameSize = 24 + walPageSize;
  const pending = new Map();
  let dbSize = 0;
  for (let off = 32; off + frameSize <= walBuf.length; off += frameSize) {
    const pgno = walBuf.readUInt32BE(off);
    const commit = walBuf.readUInt32BE(off + 4);
    if (walBuf.readUInt32BE(off + 8) !== salt1 || walBuf.readUInt32BE(off + 12) !== salt2) break;
    sum(walBuf, off, off + 8);
    sum(walBuf, off + 24, off + 24 + walPageSize);
    if (walBuf.readUInt32BE(off + 16) !== s0 || walBuf.readUInt32BE(off + 20) !== s1) break;
    if (pgno === 0) break;
    pending.set(pgno, walBuf.subarray(off + 24, off + 24 + walPageSize));
    if (commit) {
      for (const [k, v] of pending) pages.set(k, v);
      pending.clear();
      dbSize = commit;
    }
  }
  return { pages, dbSize };
}

class SqliteReader {
  /**
   * @param {Buffer} dbBuf main database file
   * @param {Buffer|null} walBuf contents of <db>-wal (optional)
   */
  constructor(dbBuf, walBuf = null) {
    let pageSize = 0;
    if (dbBuf && dbBuf.length >= 100) {
      if (dbBuf.toString('latin1', 0, 16) !== HEADER) throw new SqliteError('Not an SQLite database');
      pageSize = dbBuf.readUInt16BE(16);
      if (pageSize === 1) pageSize = 65536;
    }
    const wal = readWal(walBuf, pageSize || 0);
    if (!pageSize) {
      // Brand-new database whose first page lives only in the WAL.
      const p1 = wal.pages.get(1);
      if (!p1) throw new SqliteError('Empty database');
      pageSize = p1.readUInt16BE(16) === 1 ? 65536 : p1.readUInt16BE(16);
    }
    this.db = dbBuf || Buffer.alloc(0);
    this.pageSize = pageSize;
    this.walPages = wal.pages;
    const page1 = this.page(1);
    if (page1.toString('latin1', 0, 16) !== HEADER) throw new SqliteError('Not an SQLite database');
    this.reserved = page1[20];
    this.usable = pageSize - this.reserved;
    const enc = page1.readUInt32BE(56);
    this.encoding = enc === 2 ? 'utf16le' : enc === 3 ? 'utf16be' : 'utf8';
    this.pageCount = wal.dbSize || Math.floor(this.db.length / pageSize);
  }

  page(n) {
    const w = this.walPages.get(n);
    if (w) return w;
    const start = (n - 1) * this.pageSize;
    if (n < 1 || start + this.pageSize > this.db.length) throw new SqliteError(`Page ${n} out of range`);
    return this.db.subarray(start, start + this.pageSize);
  }

  /** Every row of a rowid table b-tree as [rowid, values[]]. */
  *scan(rootPage) {
    const stack = [rootPage];
    let guard = 0;
    // Depth-first, left to right (keeps rowid order).
    const walk = function* (self, pgno, depth) {
      if (depth > 64 || ++guard > 1_000_000) throw new SqliteError('Corrupt b-tree');
      const p = self.page(pgno);
      const hdr = pgno === 1 ? 100 : 0;
      const type = p[hdr];
      const cells = p.readUInt16BE(hdr + 3);
      if (type === 0x05) {
        const ptrBase = hdr + 12;
        for (let i = 0; i < cells; i++) {
          const cell = p.readUInt16BE(ptrBase + i * 2);
          yield* walk(self, p.readUInt32BE(cell), depth + 1);
        }
        yield* walk(self, p.readUInt32BE(hdr + 8), depth + 1);
      } else if (type === 0x0d) {
        const ptrBase = hdr + 8;
        for (let i = 0; i < cells; i++) {
          const cell = p.readUInt16BE(ptrBase + i * 2);
          let pos = cell;
          const [size, n1] = readVarint(p, pos);
          pos += n1;
          const [rowid, n2] = readVarint(p, pos);
          pos += n2;
          yield [rowid, self.record(self.payload(p, pos, size))];
        }
      } else if (type === 0x02 || type === 0x0a) {
        throw new SqliteError('Index b-tree (WITHOUT ROWID tables are not supported)');
      } else {
        throw new SqliteError(`Unknown page type ${type} on page ${pgno}`);
      }
    };
    yield* walk(this, stack[0], 0);
  }

  payload(p, pos, size) {
    const U = this.usable;
    const X = U - 35;
    if (size <= X) return p.subarray(pos, pos + size);
    const M = Math.floor(((U - 12) * 32) / 255) - 23;
    const K = M + ((size - M) % (U - 4));
    const local = K <= X ? K : M;
    const parts = [p.subarray(pos, pos + local)];
    let remaining = size - local;
    let next = p.readUInt32BE(pos + local);
    let guard = 0;
    while (remaining > 0 && next) {
      if (++guard > 100000) throw new SqliteError('Overflow chain too long');
      const op = this.page(next);
      const take = Math.min(remaining, U - 4);
      parts.push(op.subarray(4, 4 + take));
      remaining -= take;
      next = op.readUInt32BE(0);
    }
    if (remaining > 0) throw new SqliteError('Truncated overflow chain');
    return Buffer.concat(parts);
  }

  record(buf) {
    const [hdrSize, n] = readVarint(buf, 0);
    let hp = n;
    const types = [];
    while (hp < hdrSize) {
      const [t, k] = readVarint(buf, hp);
      types.push(t);
      hp += k;
    }
    let dp = hdrSize;
    const out = [];
    for (const t of types) {
      switch (t) {
        case 0: out.push(null); break;
        case 1: out.push(buf.readInt8(dp)); dp += 1; break;
        case 2: out.push(buf.readInt16BE(dp)); dp += 2; break;
        case 3: out.push(buf.readIntBE(dp, 3)); dp += 3; break;
        case 4: out.push(buf.readInt32BE(dp)); dp += 4; break;
        case 5: out.push(buf.readIntBE(dp, 6)); dp += 6; break;
        case 6: out.push(Number(buf.readBigInt64BE(dp))); dp += 8; break;
        case 7: out.push(buf.readDoubleBE(dp)); dp += 8; break;
        case 8: out.push(0); break;
        case 9: out.push(1); break;
        default:
          if (t >= 12 && t % 2 === 0) {
            const len = (t - 12) / 2;
            out.push(Buffer.from(buf.subarray(dp, dp + len)));
            dp += len;
          } else if (t >= 13) {
            const len = (t - 13) / 2;
            out.push(this.text(buf.subarray(dp, dp + len)));
            dp += len;
          } else {
            throw new SqliteError(`Bad serial type ${t}`);
          }
      }
    }
    return out;
  }

  text(b) {
    if (this.encoding === 'utf16be') {
      const c = Buffer.from(b);
      c.swap16();
      return c.toString('utf16le');
    }
    return b.toString(this.encoding);
  }

  /** Rows of sqlite_master. */
  schema() {
    return [...this.scan(1)].map(([, v]) => ({ type: v[0], name: v[1], tblName: v[2], rootpage: v[3], sql: v[4] }));
  }

  /**
   * All rows of a table as objects (column names from its CREATE TABLE). An INTEGER PRIMARY KEY
   * column (stored as NULL in the record) gets the rowid.
   */
  table(name) {
    const entry = this.schema().find((s) => s.type === 'table' && String(s.name).toLowerCase() === String(name).toLowerCase());
    if (!entry) return null;
    if (/without\s+rowid/i.test(entry.sql || '')) throw new SqliteError('WITHOUT ROWID tables are not supported');
    const cols = parseColumns(entry.sql || '');
    const rows = [];
    for (const [rowid, values] of this.scan(entry.rootpage)) {
      const o = {};
      cols.forEach((c, i) => {
        let v = i < values.length ? values[i] : null;
        if (v === null && c.rowidAlias) v = rowid;
        o[c.name] = v;
      });
      rows.push(o);
    }
    return rows;
  }
}

/** Column names (and INTEGER PRIMARY KEY) from a simple CREATE TABLE statement. */
function parseColumns(sql) {
  const open = sql.indexOf('(');
  const close = sql.lastIndexOf(')');
  if (open < 0 || close < open) return [];
  const body = sql.slice(open + 1, close);
  const parts = [];
  let depth = 0;
  let cur = '';
  for (const ch of body) {
    if (ch === '(') depth++;
    if (ch === ')') depth--;
    if (ch === ',' && depth === 0) {
      parts.push(cur);
      cur = '';
    } else cur += ch;
  }
  if (cur.trim()) parts.push(cur);
  const cols = [];
  for (const raw of parts) {
    const s = raw.trim();
    if (/^(constraint|primary\s+key|unique|check|foreign\s+key)\b/i.test(s)) continue;
    const m = /^(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|(\S+))\s*(.*)$/s.exec(s);
    if (!m) continue;
    const name = m[1] || m[2] || m[3] || m[4];
    const rest = m[5] || '';
    cols.push({ name, rowidAlias: /^integer\s+primary\s+key/i.test(rest.trim()) });
  }
  return cols;
}

function readFileShared(file) {
  try {
    return fs.readFileSync(file);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

/**
 * Read a table from a database file (+ its -wal). Retries once: the writer may change the WAL
 * between our two reads.
 */
function readTable(file, table) {
  let lastErr;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const db = readFileShared(file);
      if (!db) return null;
      const wal = readFileShared(file + '-wal');
      return new SqliteReader(db, wal).table(table);
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr;
}

module.exports = { SqliteReader, SqliteError, readTable, readVarint, readWal, parseColumns };
