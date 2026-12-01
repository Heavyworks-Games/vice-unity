# Vice Build Helper (com.vice.build)

Added to this project by the **Unity** module of [Vice Terminal](https://github.com/Heavyworks-Games/vice-unity)
when you started your first build from Vice. It is an *embedded package* (Unity loads every folder in
`Packages/` that has a `package.json`; `manifest.json` is not changed).

- Editor-only. It runs only when Vice starts Unity in batch mode with
  `-executeMethod Vice.Build.ViceBuild.Run`; it never runs in your normal Editor sessions.
- It builds the enabled scenes of *Build Settings* (or the active Unity 6 Build Profile) and writes a
  JSON size report (`<output folder>-vice-report.json`).

Remove it any time from Vice (**Unity → project → Settings → Remove**) or by deleting
`Packages/com.vice.build`. Commit it if your team builds from Vice too, or add
`Packages/com.vice.build/` to `.gitignore`.
