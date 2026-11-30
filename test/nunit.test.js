'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { parseNUnit, parseXml, parseStack } = require('../lib/nunit');

test('real Unity NUnit result file (EditMode): counts, failures, stack locations', () => {
  const xml = fs.readFileSync(path.join(__dirname, 'fixtures', 'tests-editmode.xml'), 'utf8');
  const r = parseNUnit(xml, { projectPath: 'C:\\Projects\\unity-test-proj' });
  assert.equal(r.total, 3);
  assert.equal(r.passed, 1);
  assert.equal(r.failed, 1);
  assert.equal(r.skipped, 1);
  assert.ok(r.durationSec > 0 && r.durationSec < 1, 'decimal comma duration "0,04" is read as 0.04');
  assert.equal(r.cases.length, 3);
  const f = r.failures[0];
  assert.equal(f.fullName, 'CalcTests.DeliberatelyFails');
  assert.match(f.message, /two plus two[\s\S]*Expected: 5[\s\S]*But was:\s+4/);
  assert.equal(f.stack.length, 1);
  assert.equal(f.stack[0].line, 4);
  assert.match(f.stack[0].file, /Assets\\Tests\\Editor\\CalcTests\.cs$/);
  const skipped = r.cases.find((c) => c.outcome === 'skipped');
  assert.equal(skipped.message, 'not ready');
});

test('PlayMode-style file with entities, relative stack paths and nested suites', () => {
  const xml = `<?xml version="1.0" encoding="utf-8"?>
<!-- comment -->
<test-run id="2" testcasecount="2" result="Failed(Child)" total="2" passed="0" failed="2" inconclusive="0" skipped="0" duration="1.5">
  <test-suite type="Assembly" name="Game.PlayTests.dll">
    <test-suite type="TestFixture" name="PlayerTests">
      <test-case id="1" name="Jumps" fullname="Game.PlayerTests.Jumps" result="Failed" duration="0.75">
        <failure>
          <message><![CDATA[Expected: True
  But was:  False]]></message>
          <stack-trace><![CDATA[at Game.PlayerTests+<Jumps>d__0.MoveNext () [0x00041] in Assets/Tests/PlayerTests.cs:27
at UnityEngine.TestTools.TestEnumerator+<Execute>d__6.MoveNext () [0x0003a] in ./Library/PackageCache/com.unity.test-framework@1.4.5/UnityEngine.TestRunner/NUnitExtensions/Attributes/TestEnumerator.cs:44
at Some.Native.Frame () (at <00000000000000000000000000000000>:0)]]></stack-trace>
        </failure>
        <output><![CDATA[log &amp; output]]></output>
      </test-case>
      <test-case id="2" name="Name &lt;with&gt; &quot;quotes&quot; &amp; amp" fullname="Game.PlayerTests.Odd" result="Failed" label="Error" duration="0.1">
        <failure><message>System.NullReferenceException : Object reference not set to an instance of an object</message></failure>
      </test-case>
    </test-suite>
  </test-suite>
</test-run>`;
  const r = parseNUnit(xml, { projectPath: 'D:\\Game' });
  assert.equal(r.total, 2);
  assert.equal(r.failed, 2);
  assert.equal(r.durationSec, 1.5);
  const [a, b] = r.failures;
  assert.equal(a.stack[0].file, path.join('D:\\Game', 'Assets', 'Tests', 'PlayerTests.cs'));
  assert.equal(a.stack[0].line, 27);
  assert.equal(a.stack[1].line, 44);
  assert.equal(a.stack[2].file, null);
  assert.equal(a.output, 'log &amp; output', 'CDATA is not entity-decoded');
  assert.equal(b.name, 'Name <with> "quotes" & amp');
  assert.equal(b.result, 'Failed:Error');
  assert.match(b.message, /NullReferenceException/);
});

test('XML helpers and errors', () => {
  const doc = parseXml('<a x="1" y=\'2\'><b/><c>t&#65;&#x42;</c></a>');
  assert.equal(doc.children[0].attrs.y, '2');
  assert.equal(doc.children[0].children[1].text, 'tAB');
  assert.throws(() => parseNUnit('<html></html>'), /NUnit/);
  assert.deepEqual(parseStack('  at X () in C:\\a\\B.cs:line 9 ').map((s) => s.line), [9]);
});
