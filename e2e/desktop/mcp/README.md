# MCP: the real app's door, the way a person and an outside agent use it

`run.mjs` drives the real app (built from this worktree under its own identity, `com.artdaddy.qa.mcp`, with the window
titled "ArtDaddy QA (test): MCP lane") and an outside agent speaking MCP to it on `127.0.0.1:19787`, and judges what the
person sees in Help > Connect an AI Agent (MCP)…, what Windows says about the port, and what the agent is answered.

```
python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/mcp/run.mjs [filter]
```

| Scenario | What a person does | Checked on |
| --- | --- | --- |
| `door-opens-at-launch` | starts the app | the port belongs to the app's process; the time to the door |
| `panel-says-on` | opens the panel from Help, and from the start screen's link | the words: on, the address, only this machine, nobody yet |
| `agent-connects` | connects an agent (as Claude Code), which lists the tools and calls a free one | the panel's line for that program at each step |
| `cost-text` | (the agent reads what it is told) | the cost section of `initialize`, and each paid tool's own description |
| `switch-off-and-on` | turns the server off, then on | the port let go and taken again; an agent refused, then carrying on |
| `switch-remembered` | turns it off and quits; starts again | the app keeps it off until turned on |
| `agent-across-restart` | restarts the app with an agent connected (hub journey 3) | the old session answered; named again once it says hello |
| `port-taken-by-another-program` | starts the app while another program holds the port | the panel names the holder and what to do; the switch brings it back |
| `port-freed-while-starting` | restarts while the old copy still holds the port | the new copy takes it by itself |

Rules it keeps (the qa skill): it runs nothing if anything else holds port 19787 when it starts, and every MCP request
waits until Windows says the port belongs to this run's app. Only free tools are called (`manage_project` current and
list); the paid tools, the fetchers and a library delete are refused in `client.mjs`. The server is the shared stand-in
(`scripts/qa/standInServer.mjs`, 503 for everything but the build check, never 401 on a sign-in route), and the run
fails if any `/ai/` route was asked for. No project is created, opened or changed: the projects folder is the owner's,
and the logs say only whether a project id was set, never which.

Output: `reports/qa/mcp/run-<stamp>/report.json`. Waits go to the shared timing file (`e2e/lib/timing.mjs`).

The panel's words for the other ways a port can be lost (another copy of ArtDaddy, a port Windows reserved), the
setups' Copy and Install, and an agent talking to a signed-out app are the browser lane's: `e2e/ui/mcp/panel.spec.ts`.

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

| Scenario | The calls | Checked on |
| --- | --- | --- |
| `size-json-text` | `size` as the JSON text of `{width, height}` (with `fps: "null"`, as sent), of 1080x1350 without spaces, of a preset, of `"1280x720"` | the canvas in both files |
| `size-null-text` | `size: "null"` with `fps: 24`; `size: "null"` alone | the canvas kept, 24 fps, the clip rescaled; alone, the words `size: null` gets |
| `number-text` | `size: {width: "1920", height: "1080"}`, `fps: "24"`, keyframes `{t: "30", v: "0.25"}`; a time `"0.25"` | numbers in both files and in the keyframes; the fraction refused |
| `manage-project-fps-text` | `manage_project` create with `fps: "25"` (the bridge answers it, not the registry) | the new project's canvas |
| `not-a-number-text` | `fps` `"24fps"`, `"abc"`, `""`, `"999"`; `size` `{width: "1920px", height: "1080px"}`, `"abc"`, `""` | the canvas kept; each answer recorded |
| `one-side-units` | `size: {width: "1920px", height: "1080"}` | the canvas not half-applied (an expected failure while the bug stands) |
| `object-size` | an object, `"1920x1080"`, a preset object | the canvas |
| `still-refused` | a negative width, a width past 8192 (as a number, in JSON text, as text), JSON text cut short, a list | refused in plain words; nothing moved |
| `manage-project-fps-out-of-range` | `manage_project` create with `fps` `"-24"` and -24 | the frame rate saved (an expected failure while the bug stands) |

`--hold <file>` keeps the app up after the scenarios with two fresh projects (their ids in `<run>/hold.json`) for an
outside agent to work on, until that file exists, then keeps what the agent left in them (recorded, not judged: read the
agent's calls as its runtime recorded them, not its own summary). Its rules are run.mjs's: the real-app slot, nothing
sent unless this run's app holds port 19787, the stand-in server, only free tools. It creates only `sweep_qa-numtext …`
projects, checks before every edit that one of them is open, and removes them through the app at the end. Output:
`reports/qa/mcp/numtext-<label>-<stamp>/report.json`.

## An export that has to ask the person (`exportConfirm.mjs`)

What an outside agent and the person at the window get when an export asked for over MCP must first ask the person
(not enough free memory or space, or a heads-up), art-daddy/backlog#320 and art-daddy/artdaddy#93: the call is answered
at once with a job id and "Waiting for your confirmation in the ArtDaddy window."; the question stays open with no time
limit whatever the outside program does with its call; the taskbar flashes; `manage_exports` follows it under that job
id. The lane builds the app under its own identity (`com.artdaddy.qa.mcpconfirm`, window "ArtDaddy QA (test): MCP
export confirm"), serves the in-app agent's replies from the generation lane's stand-in (`../generation/standIn.mjs`,
nothing reaches a model or a vendor), and makes the check ask by rewriting the PC's free memory on its way to the page
(`../export/journey.mjs` `pcSays`); taking the rewrite away is the person freeing memory. The outside agent is a plain
JSON-RPC client in the file (its own request ids, its own give-up timer, `notifications/cancelled`), calling only
`export` and `manage_exports`.

```
python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/mcp/exportConfirm.mjs [filter] [--label L]
```

| Scenario | What happens | Checked on |
| --- | --- | --- |
| `calibrate` | the person exports once from File > Export Video (setup, so this PC's estimate does not call the edit slow) | the file |
| `no-question` | the agent exports when nothing needs asking | the reply as before (kept normalised in the report, to compare builds), no question, `done`, the file |
| `cancel-during-check` | the agent sends `notifications/cancelled` while the check is still measuring (its answer held over CDP) | the call answered cancelled, no question, nothing encoded or written, nothing listed as running |
| `continue` | the check asks with the window minimized; the agent lists and waits (`wait_seconds`); the person comes back, frees memory, presses Continue | the reply at once (`awaiting_confirmation`, job id, question, the agreed words), Windows' taskbar flash for the app's window (`taskbarFlash.ps1`, a shell hook), the list row, `done` under the same job id, the file, the job ledger |
| `decline-cancel` / `decline-escape` | the person presses Cancel / Escape | `declined` (the agent's wait answers at once), a cancel after it says so, the file already at the destination untouched, nothing encoded |
| `manage-cancel` | the agent cancels it with `manage_exports` while it waits | `cancelled: true`, the question gone, the row `cancelled`, a second cancel says so, nothing written |
| `separate-files` | the agent exports one clip on its own (`clip_ids`, `output_dir`) while the check asks | the answer at once with `exports: [{job_id, saved_to}]`, that job id waiting, then `done` under it, one file of the clip's length in the folder |
| `second-export-while-waiting` | the agent exports again while the first waits (its note says not to) | both answered at once and listed waiting, one question on screen at a time, both delivered under their own job ids |
| `client-gives-up` | the agent cancels its answered call at once and again when its own timer runs out (180 s, `ARTDADDY_QA_CONFIRM_GIVE_UP_S`; `ARTDADDY_QA_CONFIRM_LONG_S` keeps the question open longer, 660 passes the app's 600 s bound on a call) | the question still open, the row still waiting, then Continue delivers the file under the same job id |
| `in-app-stop` | the in-app assistant's export asks (one pre-written reply); the person puts the question in the chat and presses Stop | the turn waits (Stop shown, no reply sent to the model), Stop puts the question away, nothing written |
| `menu-asks` | File > Export Video while the check asks; the person frees memory and presses Continue | the question before anything starts, then Done and the file |
| `try-again` | an MCP export fails (its file held open by another program); the person presses the card's Try again while the check asks | the failure, Try again asking in the window as before, the file delivered |
| `restart-while-waiting` | the person closes the window with its X while the question waits, and starts the app again | the app closes, nothing written, no question at the next start, nothing listed as running or waiting |

To see a check fail without the fix, put the app sources back as they were before it (for #93: `git checkout b5eee9e9
-- src/timeline/exportQueue.ts src/timeline/exportItems.ts src/timeline/ops.ts src/project/jobLedger.ts`; the shell is
the same, the page is served from the worktree), run with `--label red`, and `git checkout HEAD --` them again. The
report says which door the page served (`build.pageHasFix`). When another program holds port 19787 (an eval batch's
host, the owner's app), nothing is sent to it: the rows that need no MCP (`calibrate`, `in-app-stop`, `menu-asks`) still
run, on an app that comes up without its door, and the others are reported "waiting for the port". The lane refuses to
start when one of its own ports (page 5739, debugging 9739 to 9741, stand-in 8739; `ARTDADDY_QA_CONFIRM_*_PORT`) is
taken. Before every removal of its project the lane lets every export end (a minute at most): an export still being
delivered when its project goes never ends its follow-ups, and the app takes it over at every later launch and teaches
its estimate the whole time since the export was asked for, so this edit then reads as slow and the rows that expect no
question get one. A run that finds such a leftover of an earlier run of this lane (under
`%LOCALAPPDATA%\com.artdaddy.qa.mcpconfirm\exports\intents-v1`) moves it into its own folder before the app starts and
reports it (`leftoverExportsSetAside`). Output:
`reports/qa/mcp/confirm-<label>-<stamp>/report.json`; waits go to the shared timing file as `mcp: … [real app]`.
