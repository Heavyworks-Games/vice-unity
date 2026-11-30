'use strict';
// NUnit 3 result XML (what Unity's -testResults writes) -> summary + failures.

const path = require('path');

const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function decode(s) {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : m;
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Minimal XML parser (elements, attributes, text, CDATA, comments, PIs). Returns the root node. */
function parseXml(xml) {
  const root = { name: '#document', attrs: {}, children: [], text: '' };
  const stack = [root];
  let i = 0;
  const n = xml.length;
  const top = () => stack[stack.length - 1];
  while (i < n) {
    const lt = xml.indexOf('<', i);
    if (lt < 0) {
      top().text += decode(xml.slice(i));
      break;
    }
    if (lt > i) top().text += decode(xml.slice(i, lt));
    if (xml.startsWith('<!--', lt)) {
      const end = xml.indexOf('-->', lt + 4);
      i = end < 0 ? n : end + 3;
    } else if (xml.startsWith('<![CDATA[', lt)) {
      const end = xml.indexOf(']]>', lt + 9);
      top().text += xml.slice(lt + 9, end < 0 ? n : end);
      i = end < 0 ? n : end + 3;
    } else if (xml.startsWith('<?', lt)) {
      const end = xml.indexOf('?>', lt + 2);
      i = end < 0 ? n : end + 2;
    } else if (xml.startsWith('<!', lt)) {
      const end = xml.indexOf('>', lt + 2);
      i = end < 0 ? n : end + 1;
    } else if (xml[lt + 1] === '/') {
      const end = xml.indexOf('>', lt);
      const name = xml.slice(lt + 2, end).trim();
      // pop to the matching element (tolerates sloppy nesting)
      for (let k = stack.length - 1; k > 0; k--) {
        if (stack[k].name === name) {
          stack.length = k;
          break;
        }
      }
      i = end < 0 ? n : end + 1;
    } else {
      // start tag: find the closing '>' outside quotes
      let j = lt + 1;
      let quote = null;
      while (j < n) {
        const c = xml[j];
        if (quote) {
          if (c === quote) quote = null;
        } else if (c === '"' || c === "'") quote = c;
        else if (c === '>') break;
        j++;
      }
      let body = xml.slice(lt + 1, j);
      const selfClose = body.endsWith('/');
      if (selfClose) body = body.slice(0, -1);
      const m = /^([^\s/>]+)/.exec(body);
      const node = { name: m ? m[1] : '', attrs: {}, children: [], text: '' };
      const re = /([^\s=]+)\s*=\s*("([^"]*)"|'([^']*)')/g;
      let a;
      while ((a = re.exec(body))) node.attrs[a[1]] = decode(a[3] !== undefined ? a[3] : a[4]);
      top().children.push(node);
      if (!selfClose) stack.push(node);
      i = j + 1;
    }
  }
  return root;
}

function child(node, name) {
  return node ? node.children.find((c) => c.name === name) || null : null;
}

function walk(node, fn) {
  fn(node);
  for (const c of node.children) walk(c, fn);
}

/**
 * Stack trace locations. Unity / Mono frames look like
 *   at Tests.Foo.Bar () [0x00001] in C:\proj\Assets\Tests\Foo.cs:12
 *   at Tests.Foo.Bar () in Assets/Tests/Foo.cs:line 12
 * Returns [{ text, file, line }] (file absolute when `projectPath` is given and the path is relative).
 */
function parseStack(stack, projectPath) {
  const out = [];
  for (const raw of String(stack || '').split(/\r?\n/)) {
    const text = raw.trim();
    if (!text) continue;
    const m = / in (.+?):(?:line )?(\d+)\s*$/.exec(text);
    let file = null;
    let line = null;
    if (m && /\.cs$/i.test(m[1])) {
      file = m[1];
      if (projectPath && !path.isAbsolute(file)) file = path.join(projectPath, file);
      line = Number(m[2]);
    }
    out.push({ text, file, line });
  }
  return out;
}

/**
 * Parse an NUnit 3 result file. Returns
 * { total, passed, failed, skipped, inconclusive, durationSec, result, cases: [...], failures: [...] }
 */
function parseNUnit(xml, { projectPath } = {}) {
  const doc = parseXml(String(xml || '').replace(/^\uFEFF/, ''));
  const run = child(doc, 'test-run');
  if (!run) throw new Error('Not an NUnit 3 result file (no <test-run>).');
  const cases = [];
  walk(run, (node) => {
    if (node.name !== 'test-case') return;
    const a = node.attrs;
    const result = a.result || 'Unknown';
    const label = a.label || '';
    const failure = child(node, 'failure');
    const reason = child(node, 'reason');
    const output = child(node, 'output');
    const message = ((failure && child(failure, 'message')) || (reason && child(reason, 'message')) || { text: '' }).text.trim();
    const stackText = failure && child(failure, 'stack-trace') ? child(failure, 'stack-trace').text.trim() : '';
    cases.push({
      name: a.name || '',
      fullName: a.fullname || a.name || '',
      className: a.classname || '',
      result: result + (label && result === 'Failed' ? `:${label}` : ''),
      outcome: result === 'Passed' ? 'passed' : result === 'Failed' ? 'failed' : result === 'Skipped' ? 'skipped' : 'inconclusive',
      durationSec: Number(String(a.duration || 0).replace(',', '.')) || 0,
      message,
      stack: stackText ? parseStack(stackText, projectPath) : [],
      output: output ? output.text.trim().slice(0, 4000) : '',
    });
  });
  const count = (o) => cases.filter((c) => c.outcome === o).length;
  const num = (k, fallback) => (run.attrs[k] !== undefined && run.attrs[k] !== '' ? Number(String(run.attrs[k]).replace(',', '.')) : fallback);
  return {
    total: num('total', cases.length),
    passed: num('passed', count('passed')),
    failed: num('failed', count('failed')),
    skipped: num('skipped', count('skipped')),
    inconclusive: num('inconclusive', count('inconclusive')),
    durationSec: num('duration', 0) || 0,
    result: run.attrs.result || '',
    startTime: run.attrs['start-time'] || '',
    cases,
    failures: cases.filter((c) => c.outcome === 'failed'),
  };
}

module.exports = { parseXml, parseNUnit, parseStack, decode };
