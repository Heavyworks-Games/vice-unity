'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const childProcess = require('child_process');
const C = require('../lib/cmdline');
const helper = require('../lib/helper');

const P = 'D:\\Games\\My Game';

test('build command line', () => {
  const args = C.buildArgs({ projectPath: P, target: 'Win64', outputDir: `${P}\\Builds\\Win64\\1.2.0`, version: '1.2.0', development: true, logFile: 'C:\\data\\logs\\1.log' });
  assert.deepEqual(args, [
    '-batchmode',
    '-quit',
    '-projectPath',
    P,
    '-buildTarget',
    'Win64',
    '-logFile',
    'C:\\data\\logs\\1.log',
    '-executeMethod',
    'Vice.Build.ViceBuild.Run',
    '-viceTarget',
    'Win64',
    '-viceOutput',
    `${P}\\Builds\\Win64\\1.2.0`,
    '-viceVersion',
    '1.2.0',
    '-viceDev',
    '-viceReport',
    `${P}\\Builds\\Win64\\1.2.0-vice-report.json`,
  ]);
  assert.ok(!args.includes('-nographics'));
  const mac = C.buildArgs({ projectPath: P, target: 'macOS', outputDir: 'x', logFile: 'l', nographics: true });
  assert.equal(mac[mac.indexOf('-buildTarget') + 1], 'OSXUniversal');
  assert.ok(mac.includes('-nographics'));
  assert.ok(!mac.includes('-viceVersion'), 'no version = keep the project version');
  assert.equal(C.buildArgs({ projectPath: P, target: 'Linux64', outputDir: 'x', logFile: 'l' })[5], 'Linux64');
  assert.equal(C.buildArgs({ projectPath: P, target: 'Android', outputDir: 'x', logFile: 'l' })[5], 'Android');
});

test('build profile command line (Unity 6): no -buildTarget, -activeBuildProfile + -viceProfile', () => {
  const args = C.buildArgs({ projectPath: P, profile: 'Assets\\Settings\\Build Profiles\\RELEASE.asset', target: 'Win64', outputDir: 'o', logFile: 'l' });
  assert.ok(!args.includes('-buildTarget'));
  assert.equal(args[args.indexOf('-activeBuildProfile') + 1], 'Assets/Settings/Build Profiles/RELEASE.asset');
  assert.equal(args[args.indexOf('-viceProfile') + 1], 'Assets/Settings/Build Profiles/RELEASE.asset');
  assert.throws(() => C.buildArgs({ projectPath: P, profile: '../evil.asset', outputDir: 'o', logFile: 'l' }), /Invalid build profile/);
  assert.throws(() => C.buildArgs({ projectPath: P, target: 'PS5', outputDir: 'o', logFile: 'l' }), /Unknown target/);
  assert.throws(() => C.buildArgs({ projectPath: P, target: 'Win64', outputDir: 'o', logFile: 'l', version: 'a"b' }), /Invalid version/);
});

test('test command line has no -quit', () => {
  const args = C.testArgs({ projectPath: P, platform: 'PlayMode', resultsFile: 'r.xml', logFile: 'l.log' });
  assert.deepEqual(args, ['-batchmode', '-projectPath', P, '-runTests', '-testPlatform', 'PlayMode', '-testResults', 'r.xml', '-logFile', 'l.log']);
  assert.ok(!args.includes('-quit'));
  assert.throws(() => C.testArgs({ projectPath: P, platform: 'All', resultsFile: 'r', logFile: 'l' }), /EditMode or PlayMode/);
});

test('output folder template', () => {
  const d = new Date(2026, 10, 30);
  assert.equal(C.resolveOutputDir(P, { target: 'Win64', version: '1.2.0' }), path.resolve(P, 'Builds', 'Win64', '1.2.0'));
  assert.equal(C.resolveOutputDir(P, { template: 'Out/{date}/{target}-{version}', target: 'Linux64', version: '1.0 beta', now: d }), path.resolve(P, 'Out', '2026-11-30', 'Linux64-1.0_beta'));
  assert.equal(C.resolveOutputDir(P, { template: 'E:\\Builds\\{version}', target: 'Win64', version: 'v/1:2' }), 'E:\\Builds\\v_1_2');
  assert.equal(C.reportPathFor('E:\\B\\1.0\\'), 'E:\\B\\1.0-vice-report.json');
});

test('build helper: generated files, install / status / update / remove in a throwaway project', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'vice-unity-helper-'));
  fs.mkdirSync(path.join(root, 'Assets'));
  fs.mkdirSync(path.join(root, 'Packages'));
  fs.writeFileSync(path.join(root, 'Packages', 'manifest.json'), '{"dependencies":{}}');

  const files = helper.generateFiles();
  assert.deepEqual(
    files.map((f) => f.rel),
    ['package.json', 'README.md', 'Editor/Vice.Build.Editor.asmdef', 'Editor/ViceBuild.cs']
  );
  const pj = JSON.parse(files[0].content);
  assert.equal(pj.name, 'com.vice.build');
  assert.equal(pj.unity, '2021.3');
  const asmdef = JSON.parse(files[2].content);
  assert.deepEqual(asmdef.includePlatforms, ['Editor']);
  assert.equal(asmdef.name, 'Vice.Build.Editor');
  const cs = files[3].content;
  assert.ok(!cs.includes('\r\n'), 'LF line endings');
  assert.match(cs, /namespace Vice\.Build/);
  assert.match(cs, /public static void Run\(\)/);
  assert.match(cs, new RegExp(`HelperVersion = "${pj.version.replace(/\./g, '\\.')}"`));
  for (const a of ['-viceTarget', '-viceOutput', '-viceVersion', '-viceDev', '-viceReport', '-viceProfile']) assert.ok(cs.includes(`"${a}"`), a);
  assert.match(cs, /#if UNITY_6000_0_OR_NEWER[\s\S]*BuildProfile[\s\S]*#else[\s\S]*#endif/);
  assert.match(cs, /PlayerSettings\.bundleVersion = a\.Version/);
  assert.match(cs, /EditorBuildSettings\.scenes/);
  assert.match(cs, /packedAssets/);
  assert.match(cs, /Take\(50\)/);
  // braces / parens balance (ignoring strings and chars)
  const code = cs
    .replace(/^\s*\/\/.*$/gm, '')
    .replace(/'(?:[^'\\]|\\.)'/g, "''")
    .replace(/"(?:[^"\\]|\\.)*"/g, '""');
  for (const [o, c] of [['{', '}'], ['(', ')'], ['[', ']']]) assert.equal(code.split(o).length, code.split(c).length, `${o}${c} balanced`);

  assert.equal(helper.status(root).installed, false);
  const written = helper.install(root);
  assert.equal(written.length, 4);
  const st = helper.status(root);
  assert.equal(st.installed, true);
  assert.equal(st.current, true);
  assert.equal(fs.readFileSync(path.join(root, 'Packages', 'manifest.json'), 'utf8'), '{"dependencies":{}}', 'manifest untouched');

  // an older version is reported as not current, and install() updates it
  const pjFile = path.join(root, 'Packages', 'com.vice.build', 'package.json');
  fs.writeFileSync(pjFile, JSON.stringify({ name: 'com.vice.build', version: '0.0.1' }));
  assert.equal(helper.status(root).current, false);
  helper.install(root);
  assert.equal(helper.status(root).current, true);

  // Unity-generated .meta files are removed with the folder
  fs.writeFileSync(path.join(root, 'Packages', 'com.vice.build', 'package.json.meta'), 'guid: x');
  assert.equal(helper.remove(root), true);
  assert.equal(fs.existsSync(path.join(root, 'Packages', 'com.vice.build')), false);
  assert.equal(helper.remove(root), false);

  // never touch a foreign package with the same folder name
  fs.mkdirSync(path.join(root, 'Packages', 'com.vice.build'));
  fs.writeFileSync(path.join(root, 'Packages', 'com.vice.build', 'package.json'), JSON.stringify({ name: 'com.someone.else' }));
  assert.throws(() => helper.install(root), /not the Vice build helper/);
  assert.throws(() => helper.remove(root), /not the Vice build helper/);
  assert.throws(() => helper.install(path.join(root, 'nope')), /Not a Unity project/);
});

// Optional: compile ViceBuild.cs against a locally installed Unity editor's managed DLLs with the
// .NET SDK (skipped when dotnet or Unity is not available).
test('ViceBuild.cs compiles against Unity (optional: dotnet + Unity editor)', { timeout: 240000 }, (t) => {
  const dotnet = childProcess.spawnSync('dotnet', ['--list-sdks'], { encoding: 'utf8', windowsHide: true });
  if (dotnet.status !== 0 || !dotnet.stdout.trim()) return t.skip('dotnet SDK not found');
  const D = require('../lib/discovery');
  const editor = D.readEditors(D.defaultEnv()).find((e) => fs.existsSync(path.join(path.dirname(e.exe), 'Data', 'Managed', 'UnityEngine', 'UnityEditor.CoreModule.dll')));
  if (!editor) return t.skip('no Unity editor with Data/Managed/UnityEngine found');
  const managed = path.join(path.dirname(editor.exe), 'Data', 'Managed');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vice-unity-cs-'));
  const src = path.join(dir, 'ViceBuild.cs');
  fs.writeFileSync(src, helper.generateFiles().find((f) => f.rel.endsWith('.cs')).content);
  fs.writeFileSync(
    path.join(dir, 'check.csproj'),
    `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>netstandard2.1</TargetFramework>
    <LangVersion>9.0</LangVersion>
    <EnableDefaultCompileItems>false</EnableDefaultCompileItems>
    <DefineConstants>$(ExtraDefines)</DefineConstants>
    <TreatWarningsAsErrors>false</TreatWarningsAsErrors>
  </PropertyGroup>
  <ItemGroup>
    <Compile Include="ViceBuild.cs" />
    <Reference Include="${managed.replace(/\\/g, '/')}/UnityEngine/*.dll" Private="false" />
  </ItemGroup>
</Project>`
  );
  const major = Number(editor.version.split('.')[0]);
  for (const defines of [major >= 6000 ? 'UNITY_EDITOR;UNITY_6000_0_OR_NEWER' : 'UNITY_EDITOR', 'UNITY_EDITOR']) {
    const r = childProcess.spawnSync('dotnet', ['build', 'check.csproj', '-nologo', '-v', 'q', `-p:ExtraDefines=${defines.replace(/;/g, '%3B')}`], { cwd: dir, encoding: 'utf8', windowsHide: true, timeout: 200000 });
    assert.equal(r.status, 0, `dotnet build (${defines}) against Unity ${editor.version} failed:\n${r.stdout}\n${r.stderr}`);
  }
  fs.rmSync(dir, { recursive: true, force: true });
});
