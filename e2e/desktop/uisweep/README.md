# The timeline sweep on the real app, under a QA identity

`run.mjs` starts the real app for the timeline sweep (`scripts/uisweep`: real pointer and keys into the running app over its
debugging port, judged on the saved project: 101 scenarios) and runs the sweep against it. The sweep's own start, `npx tauri
dev`, builds under the default identity, which the qa skill's rule 12 forbids on the owner's PC (art-daddy/backlog#461).

```
python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/uisweep/run.mjs [filter] [--run <folder>]
```

`filter` is the sweep's own (a scenario's name or area contains it: `smoke`, `trim`, ...). Output: `reports/qa/uisweep/run-<stamp>/`
(or `--run`): `report.json` (the build it ran, the sweep's exit code, the projects registry's `activeProjectId` before and
after, the project folders before and after, what was removed), `sweep.log`, `sweep.json` (every scenario's result),
`stand-in.log` (every request the app made to the service), `cargo.log`, `app-1.log`.

What it does, in order:

1. Runs nothing if anything holds port 19787 (the owner's app, another run).
2. Builds the shell from this worktree under the MCP lane's identity (`mcp/app.mjs`: `com.artdaddy.qa.mcp`, its own link
   scheme, the window titled "ArtDaddy QA (test): MCP lane", the web view's storage in the run folder), serves the page from
   Vite against the shared stand-in service (`scripts/qa/standInServer.mjs`: 503 for everything but the build check, never 401
   on a sign-in route) and starts the app.
3. Proves it is that app: the identifier the app reports, its version, its command line, and that the MCP port is its own.
4. Closes its own debugging connection, so the sweep's is the only one on the page, and runs `scripts/uisweep/run.mjs`.
5. Removes the sweep's fixture project (`uisweep_...`) through the app's own removal, quits the app through File > Exit, and
   fails (exit 2) if a project folder was left or lost, a paid route was asked for or the app is still running.

Exit code: the sweep's (0 every scenario as expected, 1 a scenario failed or none ran), 2 a fault of the launcher.

## The sweep's verdict (`scripts/uisweep/lib/verdict.mjs`)

| Scenario                                                     | Counts as                                     | Exit |
| ------------------------------------------------------------ | --------------------------------------------- | ---- |
| passes                                                       | pass                                          | 0    |
| fails by a check                                             | failure                                       | 1    |
| throws (a timed-out or closed connection, a missing element) | failure                                       | 1    |
| name starts `KNOWN BAD` and fails by a check                 | expected failure (a defect that ships today)  | 0    |
| name starts `KNOWN BAD` and passes                           | failure: the defect is fixed, remove the mark | 1    |
| nothing ran                                                  | failure                                       | 1    |

A timed-out call closes the debugging connection. The sweep makes one new connection; a second loss in a row ends the run
(the rest are listed as not run) instead of reporting each remaining scenario as a finding.

## The native question

The app asks "Clip and project differ" in a native message box when a 16:9 clip is placed on the sweep's 9:16 project.
The debugging port cannot see or press a native box, so `addClip` waited for it, the first scenario's evaluate timed out
after 30 s and the connection closed for everything after it. While the sweep runs, the launcher answers that one question
with Keep Current (the plugin's button 1001, through `e2e/desktop/attention/box.ps1`, UI Automation: nothing moves the pointer
or takes the front), as a person does. Every answer, and every other box the app showed (not pressed), is in `report.json`
(`boxesAnswered`, `boxesNotAnswered`).

## Not to do on a shared PC

- It only ever removes `uisweep_*` projects. It used to remove every `sweep_*` folder, which is also the name the qa skill
  gives other runs' throwaway projects.
