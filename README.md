# Unity for Vice

A [Vice Terminal](https://github.com/Heavyworks-Games/vice) module that builds, tests and size-checks
your Unity projects in the background — without opening the Editor.

- **Projects & editors** — your Unity Hub projects (plus any folder you add), each with its Unity
  version, whether that editor is installed, and whether the project is open in the Unity Editor
  right now. **Open in Unity** starts the matching editor.
- **Background builds** — Windows, Linux, macOS and Android (only the platforms whose build support
  is installed for that editor), or a Unity 6 **Build Profile**. Pick the output folder and the
  version (sets `PlayerSettings.bundleVersion`), tick *Development build*, press **Build**, keep
  working. Live phases (compiling scripts, shaders, writing player files, ...), elapsed time and
  **Cancel**.
- **Build report — "why is my build 4 GB?"** — size by asset type, the 50 largest assets with
  their source paths, size per build file, build messages.
- **Compiler errors** — `error CS####` / `warning CS####` from the build log or from Unity's
  `Editor.log`, grouped by file; click one to open the file at that line in a Vice preview tab.
- **Tests** — EditMode / PlayMode runs (`-runTests`), passed / failed / skipped, failures with
  message and clickable stack trace.
- **History** — every build and test run per project: time, target, version, result, duration,
  size.
- **Activity cards** — a small card in the corner of the Vice window while Unity works (phases,
  Cancel, Open report, Open log), and a notification when it's done — also on your phone if you
  want (Vice webhook).
- **SteamPipe Uploader** — after a successful Windows / Linux build: **Upload with SteamPipe
  Uploader** (if installed).
- **Agent Tools** — one optional AI tool, `unity_build`, so Claude Code / Codex / agy can build
  and get the result back.

No npm dependencies. Windows only (like Vice).

## How a build runs

```
Unity.exe -batchmode -quit -projectPath <project> -buildTarget Win64 -logFile <log>
          -executeMethod Vice.Build.ViceBuild.Run
          -viceTarget Win64 -viceOutput <folder> -viceVersion 1.2.0 [-viceDev]
          -viceReport <folder>-vice-report.json
          [-activeBuildProfile Assets/.../Release.asset -viceProfile Assets/.../Release.asset]
          [-nographics]
```

The log is tailed for progress; compile errors and the result are parsed from it. Builds refuse to
start while the project is open in the Unity Editor (Unity can only open a project once) — the
module checks `Temp/UnityLockfile` (read-only).

Test runs use `-batchmode -runTests -testPlatform EditMode|PlayMode -testResults <xml>` (no
`-quit`: Unity exits by itself) and read the NUnit XML.

### The build helper (`Packages/com.vice.build`)

`-executeMethod` needs an editor script inside the project. On the **first** build the module asks
before adding a tiny **embedded package**:

```
Packages/com.vice.build/package.json
Packages/com.vice.build/README.md
Packages/com.vice.build/Editor/Vice.Build.Editor.asmdef   (Editor-only)
Packages/com.vice.build/Editor/ViceBuild.cs
```

Unity loads every folder in `Packages/` that has a `package.json`, so `manifest.json` is not
edited. The helper does nothing in your normal Editor sessions. It builds the enabled scenes of
*Build Settings* (or the given Unity 6 Build Profile), sets the version, and writes a JSON report
next to (not inside) the output folder: `Builds/Win64/1.2.0-vice-report.json` (result, total size,
time, errors / warnings, platform, size per asset type, size per build file, top 50 packed assets
with source path and type, build messages).

It works with Unity 2021.3 and newer; Build Profiles need Unity 6 (guarded with
`#if UNITY_6000_0_OR_NEWER`, `BuildPlayerWithProfileOptions` is used through reflection so every
Unity 6 minor compiles). Remove it any time: **project → Settings → Remove**, or delete the folder.
Commit it if your team builds from Vice too, or add `Packages/com.vice.build/` to `.gitignore`.
Vice updates it automatically when a newer module ships a newer helper.

## Where things are found

| What | Where |
| --- | --- |
| Projects | Unity Hub's `%APPDATA%\UnityHub\projects-v1.json` + folders you add with **+** |
| Editors | Unity Hub's `editors-v2.json` (manually located editors), the Hub install folder from `secondaryInstallPath.json`, `C:\Program Files\Unity\Hub\Editor\<version>\Editor\Unity.exe`, and extra folders from Settings |
| Platforms | `<Editor>\Data\PlaybackEngines\{WindowsStandaloneSupport, LinuxStandaloneSupport, MacStandaloneSupport, AndroidPlayer}` |
| Version | `ProjectSettings/ProjectVersion.txt`, `bundleVersion` / `productName` from `ProjectSettings/ProjectSettings.asset` |
| Build profiles | `Assets/**/*.asset` with the Build Profile signature (first 4 KB read) |
| Editor.log | `%LOCALAPPDATA%\Unity\Editor\Editor.log` |

Everything above is only **read**. The module writes to your project only (a) the build helper,
after you said yes, (b) the build output folder + its `-vice-report.json`, and (c) whatever Unity
itself writes during a build (for example `PlayerSettings.bundleVersion` when you set a version).
History, logs and report copies live in the module's data folder
(`%APPDATA%\Vice Terminal\module-data\unity`).

## SteamPipe Uploader

After a successful Windows or Linux build the result card shows the version and output folder with
copy buttons and **Upload with SteamPipe Uploader** (when that module is installed and enabled):
it opens SteamPipe Uploader and puts the build folder on the clipboard.

> **TODO:** once SteamPipe Uploader offers a `prepareUpload({ folder, version, target })` export,
> call it through `vice.modules.call('steampipe-uploader', 'prepareUpload', ...)` so the uploader
> opens with the build already filled in (see `steampipe()` in `backend.js`).

## AI tool (Agent Tools)

With [Agent Tools](https://github.com/Heavyworks-Games/vice-agent-tools) installed, agents get one
tool:

| Tool | Arguments | Result |
| --- | --- | --- |
| `unity_build` | `{ project, target?, version?, development? }` — `project` is the Unity Hub name or the project folder | `{ result, message, durationSec, size, sizeText, outputDir, outputPath, version, target, errorCount, errors: ["Assets/X.cs:12: CS0103 ..."] (first 20) }` |

- It waits for the build (up to 30 minutes) and shows progress on an activity card anchored to the
  agent's terminal pane. **Stop** on Agent Tools' card cancels the build (`tool:$cancel`).
- **You approve the helper:** if the project doesn't have the build helper yet, the tool asks you
  on a Unity activity card next to the agent's terminal ("Add and build" / "Cancel"). Nothing is
  written to the project until you click "Add and build". If you don't answer within ~90 s the
  agent is told to wait for you and call the tool again; a later "Add and build" still installs it.
- The spec carries a relevance hint for a future Agent Tools feature —
  `"when": { "files": ["ProjectSettings/ProjectVersion.txt"] }` (only offer the tool in sessions
  whose folder is a Unity project). Agent Tools ignores unknown fields today.

## For other modules

Other Vice modules (for example **Build Pipeline**) can build and test through
`vice.modules.call('unity', <export>, [args])`. The caller must list `"unity"` in `uses` (or
`requires`) of its `vice-module.json`; others are refused with code `NOT_ALLOWED`. Jobs started this
way show the module's name in the history ("By" column) and get the usual activity card.

| Export | Arguments | Result |
| --- | --- | --- |
| `projects` | — | `[{ title, path, exists, editorVersion, editorInstalled, platforms, helperInstalled, running, defaults: { target, version, development, outputTemplate } }]` |
| `build` | `{ project, target?, version?, development?, outputDir?, wait? = true, askConsent? = true, sessionId? }` | the job: `{ jobId, status, message, version, target, durationSec, size, outputDir, outputPath, logFile, errorCount, errors, ... }` — finished with `wait` (up to ~29.5 min, then still `running`), right after the start with `wait: false` |
| `test` | `{ project, platform?: "EditMode" \| "PlayMode", wait? = true }` | the job, with `tests: { total, passed, failed, ... }` when finished |
| `job` | `{ jobId, logLines? = 30 (max 200) }` | the job (running or finished) and `logTail` (last log lines) — poll it while a build runs |
| `cancel` | `{ jobId }` | `{ cancelled }` — only jobs the calling module started |

`project` is the Unity Hub name or the project folder; `outputDir` must be an absolute local folder
(e.g. a SteamPipe depot folder). **The build helper is never added silently:** if a project doesn't
have it yet, `build` asks you on a Unity activity card ("<module> wants to build ...") and rejects
with code `HELPER_DECLINED` (you said no) or `NEEDS_HELPER` (no answer within ~90 s, or
`askConsent: false`). Other errors: `UNKNOWN_PROJECT`, `UNKNOWN_JOB`, `BAD_ARGS`, and the usual
messages (editor missing, another job running in the project, ...).

## Settings

Per project (Settings tab): editor override, build helper status (install / remove), hide from the
list. Module-wide: notify when a build or test run finishes, also send it to the phone (Vice
webhook), show activity cards, `-nographics` by default, extra editor folders.

## Development

```
node --test
```

Runs the parsers against real Unity 6 logs and NUnit XML (`test/fixtures`, paths anonymised),
discovery against a fake Unity Hub + editor folders, the command lines, lock detection, the build
helper install / update / remove, the job runner with a fake `Unity.exe`
(`testkit/fake-unity.js`, which replays the fixture logs), and `backend.js` with mocked `vice` /
`electron` modules. If the .NET SDK and a Unity editor are installed, `ViceBuild.cs` is also
compiled against that editor's managed assemblies (skipped otherwise).

Load the folder in Vice with **Modules → Load unpacked** to try it.

## License

MIT © OxygenButBeta
