# The timeline sweep on the real app, under a QA identity

`run.mjs` starts the real app for the timeline sweep (`scripts/uisweep`: real pointer and keys into the running app over its
debugging port, judged on the saved project: 101 scenarios) and runs the sweep against it. The sweep's own start is a
developer's `npx tauri dev`; on the lab PC the run needs a QA identity, a stand-in service, ports of its own and a clean-up
that touches only what it made (art-daddy/backlog#461).

```
python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/uisweep/run.mjs [filter] [--run <folder>]
python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/uisweep/run.mjs --clean <an earlier run's folder>
```

`filter` is the sweep's own (a scenario's name or area contains it: `smoke`, `trim`, ...). Output: `reports/qa/uisweep/run-<stamp>/`
(or `--run`):

| File                      | Holds                                                                                                                                                                                                                                                           |
| ------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `report.json`             | the build it ran (worktree, commit, status, identifier, version, command line, every launch), the sweep's exit code, what the clean-up removed and how, `leftBehind`, `lost`, `problems`, `warnings`, and the project list's `activeProjectId` before and after |
| `before.json`             | the project list's ids and the project folders as they were before anything started                                                                                                                                                                             |
| `projects-created.jsonl`  | the run's record of the projects the sweep made: the name before Create, the app's id once it opened it                                                                                                                                                         |
| `sweep.log`, `sweep.json` | the sweep's output and every scenario's result                                                                                                                                                                                                                  |
| `stand-in.log`            | every request the app made to the service (method, path, status)                                                                                                                                                                                                |
| `cargo.log`, `app-N.log`  | the shell's build and each launch of the app                                                                                                                                                                                                                    |

## What it does, in order

1. Runs nothing if anything holds the sweep app's own MCP port (19797, `ARTDADDY_QA_SWEEP_MCP_PORT`), or if the project
   list cannot be read. Whoever holds 19787, the installed app's MCP port, is only recorded.
2. Reads the projects as they stand (`before.json`) and starts an empty record for this run.
3. Starts the stand-in service (`scripts/qa/standInServer.mjs`: 503 for everything but the build check, never 401 on a
   sign-in route) and goes on only when it is provably the one answering (`standIn.mjs`, below).
4. Builds the shell from this worktree under the MCP lane's identity (`mcp/app.mjs`: `com.artdaddy.qa.mcp`, product name
   `artdaddy-qa-mcp`, its own link scheme, the window titled "ArtDaddy QA (test): MCP lane", the web view's storage in the
   run folder). It starts that build only when `webdriver.mjs` `pickTestBuild()` verifies it, followed through every link,
   as a test build compiled under `artdaddy-qa-mcp`. It serves the page from Vite against the stand-in, with the sweep's
   own MCP port (`mcpPort.mjs`), and starts the app once its debugging port is free.
5. Proves it is that app: the debugging port is held by the app's own web view (a child of its process), the identifier the
   app reports, its version, its command line, and that the app holds its own MCP port and not 19787.
6. Closes its own debugging connection, so the sweep's is the only one on the page, and runs `scripts/uisweep/run.mjs`,
   told the app's pid: the sweep connects only while the debugging port is that app's web view's.
7. Removes the projects the sweep recorded, through the app (below), quits the app through File > Exit, stops the page
   server and the stand-in, and checks the result on disk. Every connection it makes for that is checked the same way.

Exit code: the sweep's (0 every scenario as expected, 1 a scenario failed or none ran); 2 for anything else, each named in
`report.json`'s `problems`: nothing run, a recorded project left in the folder or the list, a project that was there
before and is gone, the app died or its page was lost, the stand-in stopped, a paid route asked for, the app still
running. `--clean`: 0 when every recorded id is gone, else 2.

## Only what the run made (art-daddy/artdaddy#136, round 2)

The QA app is a test build: it keeps its projects folder and project list (`projects.json`) in the test builds' data
folder, never the installed app's (art-daddy/backlog#465), and shares them with every other test build on the PC.
Round 1 deleted every `uisweep_*` folder when the sweep started and took any new `uisweep_*` folder as its own when it
ended; both also match other runs' projects and a person's own project named that way, and the deleted folders' list
entries stayed behind.

- **The record.** The sweep writes the name it is about to create to `projects-created.jsonl` before it presses Create, and
  the app's id for it (the route the app opens it at) the moment it has it (`scripts/uisweep/lib/ledger.mjs`). Each line
  carries the launcher's nonce for the run.
- **The removal.** The launcher removes exactly the recorded ids, never one that was in the list or the folder before the
  run began, through the app's own permanent removal (the folder and the list entry). The app never removes the project
  that is open, so the run's own open project is closed first; no other project is opened or closed, and the launcher
  never writes the list.
- **The check.** After the app has quit, every recorded id must be gone from both the folder and the list, read on disk:
  whatever the removal answered, a folder or a list entry left is a problem naming the id, and so is a project that was
  there before the run and is gone. A name the sweep began to create without recording an id is reported with the list's
  ids of exactly that name, and a project there after the run that was not before and is not in the record is reported
  too; neither is removed.
- **A crash.** When the app has died or its page cannot be reached, the launcher starts the QA app once more and removes
  the recorded ids with it (a problem either way: the run is not clean). `--clean <folder>` does the same for an earlier
  run, from that run's record and `before.json`, for a launcher that was itself stopped or a run that left an id.
- **The active project.** The list's `activeProjectId` is read before and after; making and removing a project moves it,
  and the launcher does not put it back (it would have to write the list or open a project). When it differs, the run
  prints a warning and keeps it in `warnings`; it does not fail the run. The list is the test builds', not the installed
  app's.

To prove the check, `ARTDADDY_UISWEEP_FAULT=folder-only` makes every removal delete the project's folder and leave its list
entry, as a removal whose list update failed; the run must then exit 2 naming the id, and `--clean` on it removes the entry.

## The stand-in it talks to (`standIn.mjs`)

A server that answered a sign-in route with 401 would make the app clear the saved sign-in it sent: its own since
art-daddy/backlog#442, the installed app's from a build made before that. Round 1 took any HTTP answer on the port as the
stand-in being up: with another program on the port, the spawned stand-in died there unseen and the app was started
against the other program. Now the stand-in is up only when nothing listened on the port before it, the child itself prints
`QA stand-in service on <url>`, it is then the only process listening on the port (`netstat -ano`, every address), a
request with a fresh nonce shows up in its own request lines, and it still runs when the start returns. Its start error,
its exit or no line within 15 s stops the run before the app starts.

Once it is up, a stop of the stand-in stops the run at once (the confirmation of round 2 found it was noticed only when
the run ended, after the app had run without it and another program could have taken its port): the launcher ends the
sweep and the app, starts nothing again (the run's project, if any, is left for `--clean`, which starts a stand-in of its
own) and exits 2 naming it.

## Its own ports (the confirmation of round 2)

- **MCP.** The page tells the shell which port to open its MCP door on, and the door is on by default. 19787 is the
  installed app's: every agent on the PC that speaks to ArtDaddy goes there, so while the sweep's app held it they reached
  the sweep's app, and the owner's app could not open its own door. The sweep never speaks MCP; its page is served with
  port 19797 instead (`mcpPort.mjs`: a Vite plugin rewrites the one declaration in `src/mcp/service.ts`, and refuses to
  serve the file when that declaration is not there exactly once). The launch proof reads the OS's port table: the app
  holds 19797, and not 19787.
- **The debugging port.** Both CDP helpers took the first page of whatever answered on the port, so another program's web
  view there would have been driven: the sweep's clicks, the removal, File > Exit. The app's debugging port is held by its
  WebView2 browser process, which the app starts. So the launcher starts the app only on a free debugging port, and the
  launcher (`mcp/app.mjs` `App`, for the pid it started) and the sweep (told the app's pid, `ARTDADDY_UISWEEP_APP_PID`)
  connect only while the one process listening on the port is a child of the app's process.
- **Before the first request (round 3).** The confirmation of round 2's fix found the launcher's first connection, and its
  first `Runtime.evaluate`, made before that check, and a failed start's unchecked connection used for Escape, File and
  Exit. Now every connection, both the launcher's and the sweep's, is made by one helper (`connectOwnPage` in
  `scripts/uisweep/lib/appOwner.mjs`): the port's holder is read before the page list is asked for and before each retry,
  the page must be on that same port of this machine, and the holder is read again once the connection is open, before it
  is handed back. Anything else on the port stops the start with nothing sent; while nothing listens yet it waits. The
  launcher keeps a connection only from a start whose menu bar came up and quits only through such a connection (or
  reconnects through the same helper); a failed start's connection is closed and dropped.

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

## The question about the project's shape

The sweep's project is 9:16 and its video 16:9, so the first clip brings the app's question "Clip and project differ". It is
one of the app's own boxes, in the page: the sweep answers it with Keep Current (`placeFromLibrary` in
`scripts/uisweep/lib/setup.mjs`), and the project stays 9:16. A project asks once, so a second question fails the scenario
that met it.

A system box is another matter: the debugging port cannot see or press one, whatever waits for it stands still, the
scenario's evaluate times out after 30 s and the connection closes. No scenario brings one up. The launcher looks for one
while the sweep runs (`e2e/desktop/attention/box.ps1`, UI Automation: nothing moves the pointer or takes the front), presses
nothing, and writes what it saw in `report.json` (`systemBoxes`).

## Tests without the app

```
npx vitest run scripts/uisweep/run.test.mjs scripts/uisweep/lib/verdict.test.mjs
node --test e2e/desktop/uisweep/projects.test.mjs e2e/desktop/uisweep/standIn.test.mjs e2e/desktop/uisweep/mcpPort.test.mjs
```

`run.test.mjs` starts the real sweep against a scratch data folder (the test builds' folder under a scratch home) that
already holds `uisweep_*` projects and no app, and checks that every folder and the list are untouched; and with a stand-in
debugging port held by a process the named app did not start, that the sweep asks it nothing. `projects.test.mjs` holds
the clean-up's rules; `standIn.test.mjs` (Windows) starts the real stand-in with another program on its port, in a race
for it, silent, alone, and stopped after it was up. `mcpPort.test.mjs` serves the sweep's page the way the launcher does
and reads the port the page asks the shell for.
