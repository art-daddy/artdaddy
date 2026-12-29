# MCP: the real app's door, the way a person and an outside agent use it

`run.mjs` drives the real app (built from this worktree under its own identity, `com.artdaddy.qa.mcp`, with the window
titled "ArtDaddy QA (test): MCP lane") and an outside agent speaking MCP to it on `127.0.0.1:19787`, and judges what the
person sees in Help > Connect an AI Agent (MCP)…, what Windows says about the port, and what the agent is answered.

```
python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/mcp/run.mjs [filter]
```

| Scenario                        | What a person does                                                             | Checked on                                                             |
| ------------------------------- | ------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| `door-opens-at-launch`          | starts the app                                                                 | the port belongs to the app's process; the time to the door            |
| `panel-says-on`                 | opens the panel from Help, and from the start screen's link                    | the words: on, the address, only this machine, nobody yet              |
| `agent-connects`                | connects an agent (as Claude Code), which lists the tools and calls a free one | the panel's line for that program at each step                         |
| `cost-text`                     | (the agent reads what it is told)                                              | the cost section of `initialize`, and each paid tool's own description |
| `switch-off-and-on`             | turns the server off, then on                                                  | the port let go and taken again; an agent refused, then carrying on    |
| `switch-remembered`             | turns it off and quits; starts again                                           | the app keeps it off until turned on                                   |
| `agent-across-restart`          | restarts the app with an agent connected (hub journey 3)                       | the old session answered; named again once it says hello               |
| `port-taken-by-another-program` | starts the app while another program holds the port                            | the panel names the holder and what to do; the switch brings it back   |
| `port-freed-while-starting`     | restarts while the old copy still holds the port                               | the new copy takes it by itself                                        |

Rules it keeps (the qa skill): it runs nothing if anything else holds port 19787 when it starts, and every MCP request
waits until Windows says the port belongs to this run's app. Only free tools are called (`manage_project` current and
list); the paid tools, the fetchers and a library delete are refused in `client.mjs`. The server is the shared stand-in
(`scripts/qa/standInServer.mjs`, 503 for everything but the build check, never 401 on a sign-in route), and the run
fails if any `/ai/` route was asked for. No project is created, opened or changed: the projects folder is the test builds'
(art-daddy/backlog#465), shared by every test build, and the logs say only whether a project id was set, never which.

Output: `reports/qa/mcp/run-<stamp>/report.json`. Waits go to the shared timing file (`e2e/lib/timing.mjs`).

The lanes that start the app through `app.mjs` (`App`) drive its page over the WebView2 debugging port only through a
connection proven to be that app's: `connectOwnPage` (`scripts/uisweep/lib/appOwner.mjs`) reads the port's holder before
the page list is asked for and again before the connection is handed back, and it must be a child of the app's process
(art-daddy/artdaddy#136, round 3). A start whose menu bar never came up keeps no connection, and quitting reconnects the
same way instead of reusing one that was not proven.

The panel's words for the other ways a port can be lost (another copy of ArtDaddy, a port Windows reserved), the
setups' Copy and Install, and an agent talking to a signed-out app are the browser lane's: `e2e/ui/mcp/panel.spec.ts`.

## Every tool, and undo, cancel and the instructions (`../mcpAllTools.desktop.mjs`, `../mcpBehaviour.desktop.mjs`)

Two older WebDriver lanes beside the folder (`npm run e2e:mcp-alltools`, `npm run e2e:mcp-behaviour`), kept to today's
tools (art-daddy/backlog#460: from 15 Sep to 6 Dec they called tools and parameters that no longer exist and failed the
same on every build). They start the app themselves, so they run in the real-app slot, with the page pointed at the shared
stand-in server (`scripts/qa/standInServer.mjs`), and never call a paid tool.

- `mcpAllTools`: the app's `tools/list` must be exactly the catalog's active tools (`src/contract/catalog.json`, read by the
  lane, so a tool added later fails it until the lane drives it); a withdrawn tool must be neither listed nor callable;
  every other tool is called, and the lane judges outcomes: the media `run_ffmpeg` wrote and `read_file` reads back, the
  refusal of `read_file` on `internals/timeline.json` (by design: the timeline is `get_timeline`'s), `get_timeline` holding
  the clips and the title, and the exported file on disk. Skipped, with their reason in the report: the paid tools
  (`generate_image`, `generate_video`, `generate_voiceover`, `generate_music`, `video_ask`, `video_find_moment`), and
  `get_transcript` and `download_video` (a 465 MB model, a real download).
- `mcpBehaviour`: an MCP edit is undoable; `export` answers at once with a job id, `manage_exports` cancels it, and the
  cancelled render leaves no file; a second client gets its own session; and the instructions an outside agent is given.
  The shared system prompt reaches them only when the app holds a signed-in session (`src/mcp/instructions.ts` fetches it
  with that session), so the lane asks the page. Only its answer picks the checks: with a session the shared prompt is
  required; a verified "no session" (the test sign-in has none) prints "skip" with that reason and checks that the
  instructions are the MCP-only sections alone; a question the page did not answer fails. Attached to an app it did not
  start there is no page to ask, so the shared prompt is required.

**What they make, and putting it back** (`mcpLaneHelpers.mjs`; the app is a test build, which keeps its projects in the
test builds' folder, art-daddy/backlog#465, shared by every test build: qa skill rule 6). Each run takes an id of its own
(the time and two random bytes) and puts it in every name it gives:
`sweep_alltools_<run>…`, `sweep_mcpbeh_<run>…`, its media or export folder beside the checkout (`_artdaddy-alltools-<run>`,
`_artdaddy-mcpbeh-<run>`). Before anything runs it reads the project list (`projects.json`) and the projects folder. It
records each project the app's replies say they created (`manage_project` create and duplicate) and
the bundle `pack_project` wrote into Downloads, and at the end removes exactly those through the app (the folder and the
list entry together), never one that was there before the run, whatever it is called. Once the app has quit it checks, in
every mode, that each one is gone from the projects folder and from the project list: something left, a project that
appeared under the run's name with no reply naming it, or a reply naming something from before the run fails the lane
(exit 1) and is named in the output. Attached to an app it did not start (`ARTDADDY_MCP_ATTACH=1`, and always off
Windows), a lane cannot remove its projects, so such a run ends red with the list to remove by hand. It looks for them in
the test builds' folder, so attach it only to a test build (a dev build): the installed app keeps its projects elsewhere.

**Only the app it started.** A lane that starts its app speaks MCP to that app alone (the qa skill, rule 7). It runs
nothing if anything holds port 19787 before it starts the app, and it starts the app itself, as its own child process
(`startOwnApp` in `mcpLaneHelpers.mjs`: `webdriver.mjs` `launchForAttach`, then a WebDriver session attached to the
app's web view, refused when the debugging port is held by a program the app did not start). Every request it sends goes
through the run's one link to that app (`McpLink`, art-daddy/artdaddy#134), which is bound to the child process's
lifetime, not to its pid number. Once the app is up, the link binds to the one program listening on the port only when
that is the child, running the build the lane started (its file followed through every link); nothing is sent before.
Before every request it checks it all again: the child still runs (no exit code, signal or kill, no exit, close or error
event, and `process.kill(pid, 0)` says it runs) and the port's one listener (`netstat -ano`, a few tens of ms) is the
child's pid. While the child runs, the lane holds the handle its spawn returned (libuv closes it only after Node has
recorded the exit code), so Windows gives that pid to no other process: a listener with it is the child. An answer
renews nothing. The moment a check fails (the app exited, another program holds the port, whatever pid it has), that
request and every later one are not sent, the clean-up runs and the lane fails (`binding.stopped` in the report;
`binding.checked` counts the requests sent after the check). It never reconnects to whatever holds the port. Another app
on the port (the installed one) would make and change the run's projects in its own folder, which the clean-up check
never reads. Attached (`ARTDADDY_MCP_ATTACH=1`), the lane did not start the app: the link binds to the one app on the
port, whatever it runs, and reads the holder in full (its pid, program file and start time) before every request, about
two seconds each. Who holds the port is read on Windows only: off Windows a lane sends nothing. What it cannot close:
the port could change hands in the few milliseconds between the checks and the request.

The lanes never write the project list and open no project but their own. Removing the run's open project makes the app pick the
most recently opened one left as the active project, the one a test build opens next; a lane only reads `activeProjectId`
before the run and after the clean-up, prints both, and prints a warning when they differ (not a failure). The list is the
test builds', never the installed app's (art-daddy/backlog#465). Both values, what the run made and what was left are in
`reports/qa/mcp/<lane>-<time>/report.json`. `ARTDADDY_MCP_LANE_RUN` sets the run id instead (4 to 16 lowercase letters or
digits), for a test that must know the names before the run. The rules are tested without the app:
`node --test e2e/desktop/mcpLaneHelpers.test.mjs`.

**No tool call reaches a project that is not the run's** (`LaneRun.door` in `mcpLaneHelpers.mjs`). Every MCP tool runs on
the project the app has open, and attached to a running app that can be the owner's. So every tool call of both lanes
goes through one door: before the run has a project of its own, only `manage_project` list and current and the run's
own creation pass; the run's project is the id the app's reply to that creation named, only when it is this run's (absent
before the run). Every later call, reads included, first asks the app `manage_project` current and is made only when the
answer is that project, and a call that names a project (`manage_project` with `project_id` or `id`, or a `project`
argument) must name one the run made. Otherwise the lane stops there: that call and every later one are not
made, the clean-up runs and the lane fails (exit 1, `guard.stopped` in the report; `guard.checked` counts the calls the
door let through). What it cannot close: the app could change its open project between the answer and the call (the
protocol has no "only if this project is open"); the next call's check sees it. The app being a test build of the lane's
own, that project can only be a test project (art-daddy/backlog#465). `node --test
e2e/desktop/mcpLaneGuard.test.mjs` runs both lanes, attached, against a stand-in app (`mcpLaneFakeApp.mjs`: no app, no
port, a home of the test's own) where the owner's project is open: a creation that fails, a project that is not the
current one, the app going back to the owner's project mid-run, and a run where every call must come right after the
check. It also runs each lane's webdriver path (`mcpLaneFakeDriver.mjs` stands in for starting the driver and the app)
while the installed app, with a projects folder of its own, takes the MCP port: before the lane's first request, right
after the lane checked who holds it, and after the run's first edit, with a pid of its own and with the pid the lane's
app had (freed when it exited); no request may reach the installed app and its folder must not change. A debugging
port held by a program the app did not start is refused before the page is driven. The stand-in answers `netstat`,
the holder query and `process.kill(pid, 0)` from the same state as its port, and hands the lane a child process
object that ends when its app exits.

## Numbers written as text (`numberText.mjs`)

What an outside agent's tool calls do when a number, or the canvas size, arrives as text (art-daddy/backlog#209,
art-daddy/artdaddy#55): a model over MCP sent `set_project_settings` its `size` as the JSON text of the object
(`'{"width": 1920, "height": 1080}'`) and as the text `"null"`. The lane makes those calls, and the numbers-as-text and
refusal cases around them, through the real door to a throwaway project, and judges what the app saved:
`internals/timeline.json` (the canvas, the clip, its keyframes) and `internals/project.json` (the project's copy of the
canvas), both with their types, so a number saved as text fails.

```
python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/mcp/numberText.mjs [filter] [--label L] [--hold <stop file>]
```

| Scenario                          | The calls                                                                                                                             | Checked on                                                                        |
| --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------- |
| `size-json-text`                  | `size` as the JSON text of `{width, height}` (with `fps: "null"`, as sent), of 1080x1350 without spaces, of a preset, of `"1280x720"` | the canvas in both files                                                          |
| `size-null-text`                  | `size: "null"` with `fps: 24`; `size: "null"` alone                                                                                   | the canvas kept, 24 fps, the clip rescaled; alone, the words `size: null` gets    |
| `number-text`                     | `size: {width: "1920", height: "1080"}`, `fps: "24"`, keyframes `{t: "30", v: "0.25"}`; a time `"0.25"`                               | numbers in both files and in the keyframes; the fraction refused                  |
| `manage-project-fps-text`         | `manage_project` create with `fps: "25"` (the bridge answers it, not the registry)                                                    | the new project's canvas                                                          |
| `not-a-number-text`               | `fps` `"24fps"`, `"abc"`, `""`, `"999"`; `size` `{width: "1920px", height: "1080px"}`, `"abc"`, `""`                                  | the canvas kept; each answer recorded                                             |
| `one-side-units`                  | `size: {width: "1920px", height: "1080"}`                                                                                             | the canvas not half-applied (an expected failure while the bug stands)            |
| `object-size`                     | an object, `"1920x1080"`, a preset object                                                                                             | the canvas                                                                        |
| `still-refused`                   | a negative width, a width past 8192 (as a number, in JSON text, as text), JSON text cut short, a list                                 | refused in plain words; nothing moved                                             |
| `manage-project-fps-out-of-range` | `manage_project` create with `fps` `"-24"`, -24 and 500                                                                               | the call refused with what is allowed (1 to 120), and no such project in the list |

`--hold <file>` keeps the app up after the scenarios with two fresh projects (their ids in `<run>/hold.json`) for an
outside agent to work on, until that file exists, then keeps what the agent left in them (recorded, not judged: read the
agent's calls as its runtime recorded them, not its own summary). Its rules are run.mjs's: the real-app slot, nothing
sent unless this run's app holds port 19787, the stand-in server, only free tools. It creates only `sweep_qa-numtext …`
projects, checks before every edit that one of them is open, and removes them through the app at the end. Output:
`reports/qa/mcp/numtext-<label>-<stamp>/report.json`.

## run_ffmpeg and Windows paths (`ffmpegPaths.mjs`)

What an outside agent's `run_ffmpeg` calls do when a filter names a file (art-daddy/backlog#279, #280,
art-daddy/artdaddy#99): on Windows the drive's colon in the path the app put in for `{out}` or `{inN}` ended the
filter's option, so the call failed with -22, and a failed call's reply showed the agent ffmpeg's banner instead of the
line that said why. The lane makes the field's calls, and the other filters that name a file, through the real door,
on media it makes with the shipped ffmpeg, and judges what the app made: the text a measuring filter wrote (read back
with `read_file`, and on disk in the open project's folder), the media it filed in `internals/library.json` (with the
pixels of a burned-in subtitle), the decoded output of commands that must not change, and what a failed call tells the
agent.

```
python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/mcp/ffmpegPaths.mjs [filter] [--label L] [--baseline <report.json>] [--other-drive]
```

The project starts in the app's projects folder (a drive path and nothing else: the field's case), then File > Save
Project As… moves it into a folder named `QA paths [it's], a;b=c ü日本` (Windows' own dialog, answered by
`../export/nativeDialog.ps1`), with inputs linked from a folder named the same way and one tone copied in as bytes.

| Scenario                                                                                                                          | The calls                                                                                                                           | Checked on                                                                                                          |
| --------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `plain-silences`, `plain-beat-analysis`                                                                                           | in the projects folder: silences into `{out}`; the field's failing astats call, and its retry with `file='{out}'`                   | the text `read_file` returns and the file in the project's folder                                                   |
| `save-as-special-folder`                                                                                                          | File > Save Project As… into the special folder                                                                                     | the project list, where the app resolves the project, the library there                                             |
| `special-silences`, `special-ebur128`, `special-loudnorm`, `special-mix-difference`, `special-blackdetect`, `copied-input-amovie` | measurements into `{out}` (one output named with the special characters, graphs ending in a label, an input read by `amovie`)       | as above, in the special folder                                                                                     |
| `special-subtitles`, `special-ass`, `special-amovie`                                                                              | `subtitles={in1}` with a linked .srt; .srt to .ass by run_ffmpeg, then `ass={in1}` on that `output_ref`; `-f lavfi -i amovie={in0}` | the media_ref filed in `library.json`, the text in the frame's pixels, the length                                   |
| `error-no-such-filter`, `error-amerge`, `error-unparseable-graph`                                                                 | a filter that does not exist; the field's amerge null test; a graph cut short                                                       | the reply names ffmpeg's cause, shows `{in0}`/`{out}`, and holds no banner, drive path, account name or folder name |
| `plain-transcode`, `time-colons`, `ratio-16-9`, `expression-filter`                                                               | commands with no file in a filter, colons of the agent's own                                                                        | the decoded video and sound, shape and length; with `--baseline`, the same as the earlier run's                     |
| `crop-image`, `clip-video-withdrawn`                                                                                              | a frame by run_ffmpeg, then `crop_image`; `clip_video` (withdrawn)                                                                  | the crop's pixels against the source's; the door refuses `clip_video` by name                                       |
| `other-drive` (with `--other-drive`)                                                                                              | inputs linked from a free drive letter mapped with `subst` (removed at the end), read by `amovie` and `subtitles`                   | as above                                                                                                            |

To see the bug, run it once with the four files the fix changed put back to `staging` (`git checkout origin/staging --
src/tools/media.ts src/tools/command.ts src/tools/ffmpegPolicy.ts src/tools/tauri.ts`, then `git checkout HEAD --` the
same files), label it, and pass its report as `--baseline` to the run on the fix. The rules are run.mjs's: the
real-app slot, nothing sent unless this run's app holds port 19787, the stand-in server, only free tools. It creates
only `sweep_qa-ffpaths …` projects, checks before every call that one of them is open, and removes them through the app
at the end, with the folder Save As leaves in the projects folder. Output: `reports/qa/mcp/ffpaths-<label>-<stamp>/`
(`report.json`, and `evidence/` with each measured text, each failed reply, the subtitled frames and the saved project
files).

## An export that has to ask the person (`exportConfirm.mjs`)

What an outside agent and the person at the window get when an export asked for over MCP must first ask the person,
art-daddy/backlog#320 and art-daddy/artdaddy#93: the call is answered at once with a job id and "Waiting for your
confirmation in the ArtDaddy window."; the question stays open with no time limit whatever the outside program does
with its call; the taskbar flashes; `manage_exports` follows it under that job id. The lane made the check ask by
rewriting the PC's free memory on its way to the page (`../export/journey.mjs` `pcSays`). Since art-daddy/artdaddy#217
the app never asks about, stops or refuses an export for the PC's free memory, and a space question then needed a
learned temporary-space figure this PC does not have, so the journey of a question had no way in: its rows are retired
(art-daddy/backlog#795; the file's header names each and why), and `short-memory` checks that a PC short of memory is
not asked about. Since art-daddy/backlog#86 the learned size of the file is enough for a space question
(`../export/scenarios/07-prompts.mjs` brings it on), so the retired rows could come back that way. The lane builds the
app under its own identity (`com.artdaddy.qa.mcpconfirm`, window "ArtDaddy QA (test): MCP export confirm") and answers
its API with the generation lane's stand-in (`../generation/standIn.mjs`, nothing reaches a model or a vendor). The
outside agent is a plain JSON-RPC client in the file (its own request ids, its own give-up timer,
`notifications/cancelled`), calling only `export` and `manage_exports`.

```
python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/mcp/exportConfirm.mjs [filter] [--label L]
```

| Scenario              | What happens                                                                                                       | Checked on                                                                                                                                                                      |
| --------------------- | ------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `calibrate`           | the person exports once from File > Export Video (setup, so this PC's estimate does not call the edit slow)        | the file                                                                                                                                                                        |
| `no-question`         | the agent exports when nothing needs asking                                                                        | the reply as before (kept normalised in the report, to compare builds), no question, `done`, the file                                                                           |
| `cancel-during-check` | the agent sends `notifications/cancelled` while the check is still measuring (its answer held over CDP)            | the call answered cancelled, no question, nothing encoded or written, nothing listed as running                                                                                 |
| `short-memory`        | the agent exports while the PC reads 50 MB free (the figure that made the check ask before art-daddy/artdaddy#217) | the rewrite reached the page, the reply as when nothing needs asking (`exporting` or `queued`, a job id, nothing about a question), no question in the window, `done`, the file |

On a build before art-daddy/artdaddy#217, `short-memory` fails: the check asks. The report says which export door the
page served (`build.pageHasFix`). When another program holds port 19787 (an eval batch's host, the owner's app),
nothing is sent to it: the row that needs no MCP (`calibrate`) still runs, on an app that comes up without its door,
and the others are reported "waiting for the port". The lane refuses to
start when one of its own ports (page 5739, debugging 9739 to 9741, stand-in 8739; `ARTDADDY_QA_CONFIRM_*_PORT`) is
taken. Before every removal of its project the lane lets every export end (a minute at most): on a build before the fix
of art-daddy/backlog#365, an export still being delivered when its project goes never ends its follow-ups, and the app
takes it over at every later launch and teaches its estimate the whole time since the export was asked for, so this edit
then reads as slow and the rows that expect no question get one. A run that finds such a leftover of an earlier run of
this lane (under `%LOCALAPPDATA%\com.artdaddy.qa.mcpconfirm\exports\intents-v1`) moves it into its own folder before the
app starts and reports it (`leftoverExportsSetAside`). Output:
`reports/qa/mcp/confirm-<label>-<stamp>/report.json`; waits go to the shared timing file as `mcp: … [real app]`.

## New gaps named in edit replies (`gapNotes.mjs`)

What an outside agent is told when its edit, undo or redo leaves new black on the main video track or new black on
screen (art-daddy/backlog#1109, art-daddy/artdaddy#339). The person's own delete is made by hand (a click on the clip,
then the Delete key). Each scenario judges the reply's gap lines, exactly, and the gaps in the saved
`internals/timeline.json`.

```
python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/mcp/gapNotes.mjs [filter] [--label L]
```

| Scenario | The edits | Checked on |
| --- | --- | --- |
| `probe-second-gap` | a reorder after a hand delete, a new gap behind one that grew, every picture moved to an empty main track | every new gap is named, exactly |
| `probe-left-main` | a clip moved to an overlay track while a neighbour is pulled up in the same call, and the undo of it | the black it leaves is named, on the main track and on screen |
| `probe-lower-track` | a hand-deleted gap closed by moving the next clip to the empty lower track, and the undo of it | the black left before the ending is named |
| `probe-slid` | a ripple delete, or an insert, before two gaps that only slide | no line |
| `card`, `three-clips` | a hand delete, then shortening the last clip and moving only the next one up, with undo and redo | the line names the new gap's frames, seconds and neighbours; no line when nothing is left |
| `remove-clips`, `trim`, `speed`, `add-and-move-right`, `library-delete` | the other ways to open a gap | as above; a longer gap says what it was |
| `undo-redo` | undo and redo of an opening edit, a closing edit and a ripple delete | a line only when the step opens a gap |
| `no-false-main`, `no-false-other-tracks` | ripple deletes, gaps that stayed, slid or got shorter, the space after the last clip, overlay, audio and title tracks | no line |
| `covered` | a gap under a full, partial or hidden overlay, or a title | what is black and what another track shows |
| `fps24`, `many-gaps` | a 24 fps project and a switch to 24 fps; more than five gaps at once | frames and seconds; five lines and a count |

The rules are run.mjs's: the real-app slot, nothing sent unless this run's app holds port 19787, the stand-in server,
only free tools (and one library delete of media the run imported into its own project). It creates only
`sweep_qa339 …` projects, checks before every edit that one of them is open, and removes them through the app at the
end. Output: `reports/qa/mcp/gapnotes-<label>-<stamp>/report.json`.
