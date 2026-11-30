// A stand-in for Unity.exe used by the JobManager tests: replays a fixture log into -logFile,
// writes the build report (-viceReport) or test results (-testResults) and exits like Unity.
//   node fake-unity.js <mode> <unity args...>
// mode: build-ok | build-compile-error | tests | hang
'use strict';
const fs = require('fs');
const path = require('path');

const [mode, ...args] = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const fixtures = path.join(__dirname, '..', 'test', 'fixtures');
const logFile = arg('-logFile');

function replay(file, done) {
  const lines = fs.readFileSync(path.join(fixtures, file), 'utf8').split(/\r?\n/);
  fs.writeFileSync(logFile, '');
  let i = 0;
  const step = () => {
    const chunk = lines.slice(i, i + 400);
    i += 400;
    fs.appendFileSync(logFile, chunk.join('\n') + '\n');
    if (i < lines.length) setTimeout(step, 5);
    else done();
  };
  step();
}

if (mode === 'build-ok') {
  replay('build-success-win64.log', () => {
    const out = arg('-viceOutput');
    fs.mkdirSync(out, { recursive: true });
    fs.writeFileSync(path.join(out, 'Game.exe'), Buffer.alloc(1000));
    fs.mkdirSync(path.join(out, 'Game_Data'), { recursive: true });
    fs.writeFileSync(path.join(out, 'Game_Data', 'data.unity3d'), Buffer.alloc(2345));
    const report = JSON.parse(fs.readFileSync(path.join(fixtures, 'build-report.json'), 'utf8'));
    report.outputDir = out;
    report.version = arg('-viceVersion') || report.version;
    fs.writeFileSync(arg('-viceReport'), JSON.stringify(report, null, 2));
    process.exit(0);
  });
} else if (mode === 'build-compile-error') {
  replay('build-compile-errors.log', () => process.exit(1));
} else if (mode === 'tests') {
  replay('tests-editmode.log', () => {
    // written (not copied: a copy keeps the fixture's old modification time)
    fs.writeFileSync(arg('-testResults'), fs.readFileSync(path.join(fixtures, 'tests-editmode.xml')));
    process.exit(2);
  });
} else if (mode === 'hang') {
  fs.writeFileSync(logFile, '[Licensing::Module] Trying to connect\nDisplayProgressbar: Compiling Scripts\n');
  setInterval(() => {}, 1000);
} else {
  process.exit(3);
}
