# Captions and transcription: browser tests on a speech stand-in

These tests do what a person does with captions and speech (ask the assistant for captions, read a
clip's words, wait for a long transcription, cancel it, retry a failed one, meet the speech model's
first download, meet a speech engine Windows will not let run) and judge what the person gets: the
saved project (`internals/timeline.json`), what the app told the model, what it asked the speech
engine, and the screen. No test reaches a model, a vendor or the internet.

```
npm run e2e:ui -- e2e/ui/captions-and-transcription
```

## How it works

They run on the agent lane's rig (`../agent-and-models/lib`: the fake ArtDaddy server with scripted
model replies, and the QA shell that stands in for the desktop side) plus one stand-in of their own,
`lib/speech.ts`:

- **The job supervisor and the speech engine.** In the app, whisper-cli runs as a job of the app
  process (`src-tauri/src/jobs.rs`). The stand-in answers the page's job commands (`jobs_submit`,
  `jobs_list`, `jobs_kill`...) and raises the job events (`jobs:changed`, `jobs:stdout`) the way the
  Rust side does. Everything before and after the engine is real: the page plans the run, the shipped
  ffmpeg extracts the clip's sound, the page reads the JSON the engine wrote, keeps the words, cuts and
  places the captions.
- **What the engine says.** A whisper-cli job writes, at the path its `-of` names, what the REAL engine
  wrote for this clip (`fixtures/speech/spoken.whisper.json`), cut to the stretch of sound the app
  handed it, with times from that stretch's start, as the engine writes them. So a trim, a window or a
  clip placed later is mapped by the app, not by the test. A run over several files (the background
  takes short clips together when this PC is fast enough: `src/tools/transcribeBatch.ts`) is one launch,
  answered by the purpose its files share, with each file's output at its own `-of`.
- **How a launch ends** is queued per test: `words` (the default), `silence`, `fail` (an exit code and
  stderr) or `hold` (it keeps running until `release()` or a Cancel), or set per purpose
  (`answerFor("index", ...)`). Every launch is recorded (`speech.launches`: arguments, the files and the
  stretch of each, how it ended), so a test checks what the app ASKED the engine (the language, the
  window), not only what it showed.
- **The speech model** is "on disk" as the app checks it: an empty file per manifest entry, the size
  the manifest says (the shell's `stat` answers it) and a checksum marker that matches. `model: false`
  leaves it off, for the download scenarios, whose two download places are answered by `page.route`.

The fixtures are made by `fixtures/make-fixtures.mjs` from the speech lane's recording
(`src/tools/__fixtures__/speech/spoken.ogg`, Windows' own voice): a 12 s clip, red then green then
blue, with three spoken sentences, and the engine's real output for it (the shipped whisper-cli and the
speech model on the lab PC). Run it again only when the recording or the engine changes.

What this lane does not cover: the real engine and model (the speech lane, `npm run smoke:speech`, and
the real-app runs in `e2e/desktop/captions-and-transcription/`: `run.mjs`, and `engineBlocked.mjs`,
which swaps the staged engine for one Windows ends, then allows the real one again and checks music
before speech; `wordByWord.mjs` is the real-app run of word-by-word captions), a finished 465 MiB download (the by-hand script
`e2e/byhand/captions-and-transcription/first-run.md`), and the exported pixels
(`src/tools/captionsWholePath.e2e.ts` and `src/timeline/caption.smoke.e2e.ts` in the export suite).

`engineBlocked.spec.ts` is the browser half of a blocked engine (art-daddy/backlog#274): the stand-in
ends each launch as Windows does (exit 0xC0E90002 with nothing printed, or a start refused with os
error 4551), and the tests count the launches the app asked for (at most 3, and no take handed twice),
read the one notice and what the assistant is told, and press Retry once the engine may run. With no
run of its own, a Mac host runs the four takes together and a Windows or Linux host one by one, so one
case gives the PC a fast chip's record and runs them together on every host.

`wordByWord.spec.ts` is the preview half of word-by-word captions (art-daddy/backlog#467): the
assistant (a scripted reply replaying a real model's call) puts on a caption that reveals a word at a
time, written as one run, as a plain string or one word per item, as a line that wraps and as a
Japanese line with no spaces, and the person steps the playhead
onto each word's middle with the keys. Each word must add ink to the stage where there was none, and
nothing drawn before may go; a typewriter caption on one run must not change. It also retypes the
caption in the Inspector, then undoes and redoes. Its export half is
`src/tools/captionsWordByWord.e2e.ts` (the export suite: the same calls through the real tools, the
app's export tool and the shipped ffmpeg, every frame of the caption measured), and its real-app half
is `e2e/desktop/captions-and-transcription/wordByWord.mjs` (MCP from another program into the real
app: the app's own preview, its export and what `inspect_timeline` shows, in the real-app slot).
`ARTDADDY_QA_FRAMES=<dir>` keeps each lane's pictures there, to compare two builds.

## Which engine

Tests of what the person sees and clicks (the captions on the timeline, one Restore Checkpoint and
Undo restore, the status bar's chip and Cancel, a failed transcription and Retry, the model
download's card, the Inspector, the Delete key) run in Chromium and WebKit. Tests of tool logic that
runs the same in every engine (what the app asks the speech engine, the times it computes, what it
tells the model) call `chromiumCovers()` and run in Chromium only, to spare CI's shared macOS
runners.

## Waits

The waits a person feels are recorded with the shared helper (`e2e/lib/timing`), named
`captions: <what the person waits for> [<browser>]`: the speech model's card after launch, the chip
for a long transcription and Cancel there, in `modelDownload.spec.ts` and `transcription.spec.ts`
(the nightly timing run on the lab PC runs every spec that records one), and the step of the playhead
onto a word-by-word caption to its picture on the stage, in `wordByWord.spec.ts` (no budget yet).
`captions.spec.ts` and
`editing.spec.ts` record none: with the speech stand-in their waits are the app's own bookkeeping, not
the engine's, and the real engine's waits are the real-app run's.
