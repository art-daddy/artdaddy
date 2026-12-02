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

| Scenario | The calls | Checked on |
| --- | --- | --- |
| `plain-silences`, `plain-beat-analysis` | in the projects folder: silences into `{out}`; the field's failing astats call, and its retry with `file='{out}'` | the text `read_file` returns and the file in the project's folder |
| `save-as-special-folder` | File > Save Project As… into the special folder | the project list, where the app resolves the project, the library there |
| `special-silences`, `special-ebur128`, `special-loudnorm`, `special-mix-difference`, `special-blackdetect`, `copied-input-amovie` | measurements into `{out}` (one output named with the special characters, graphs ending in a label, an input read by `amovie`) | as above, in the special folder |
| `special-subtitles`, `special-ass`, `special-amovie` | `subtitles={in1}` with a linked .srt; .srt to .ass by run_ffmpeg, then `ass={in1}` on that `output_ref`; `-f lavfi -i amovie={in0}` | the media_ref filed in `library.json`, the text in the frame's pixels, the length |
| `error-no-such-filter`, `error-amerge`, `error-unparseable-graph` | a filter that does not exist; the field's amerge null test; a graph cut short | the reply names ffmpeg's cause, shows `{in0}`/`{out}`, and holds no banner, drive path, account name or folder name |
| `plain-transcode`, `time-colons`, `ratio-16-9`, `expression-filter` | commands with no file in a filter, colons of the agent's own | the decoded video and sound, shape and length; with `--baseline`, the same as the earlier run's |
| `crop-image`, `clip-video-withdrawn` | a frame by run_ffmpeg, then `crop_image`; `clip_video` (withdrawn) | the crop's pixels against the source's; the door refuses `clip_video` by name |
| `other-drive` (with `--other-drive`) | inputs linked from a free drive letter mapped with `subst` (removed at the end), read by `amovie` and `subtitles` | as above |

To see the bug, run it once with the four files the fix changed put back to `staging` (`git checkout origin/staging --
src/tools/media.ts src/tools/command.ts src/tools/ffmpegPolicy.ts src/tools/tauri.ts`, then `git checkout HEAD --` the
same files), label it, and pass its report as `--baseline` to the run on the fix. The rules are run.mjs's: the
real-app slot, nothing sent unless this run's app holds port 19787, the stand-in server, only free tools. It creates
only `sweep_qa-ffpaths …` projects, checks before every call that one of them is open, and removes them through the app
at the end, with the folder Save As leaves in the projects folder. Output: `reports/qa/mcp/ffpaths-<label>-<stamp>/`
(`report.json`, and `evidence/` with each measured text, each failed reply, the subtitled frames and the saved project
files).
