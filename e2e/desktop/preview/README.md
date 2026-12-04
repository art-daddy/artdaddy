# The preview lane: H.264 originals in a release build (real app)

QA of art-daddy/backlog#294 in the real app, on this PC's WebView2 and graphics chip: an H.264 video of the kind the
preview's check clip proves plays from its original in a RELEASE build, and every other kind keeps its preview copy.

A dev server cannot show that bug: only a production build (`vite build`, what `tauri build` bundles) inlines the small
H.264 check clip as a `data:` URL. So this lane never runs `tauri dev`. It serves a built page (`vite build --mode e2e`)
to the desktop shell under its own QA identity, and judges what the stage draws and what lands in the project.

## What it needs

- A built page per build under test: `buildPage(outDir)` in `app.mjs` (it writes `qa-build.json` beside the page with
  the commit and `dataUrlClips`, the number of check clips inlined as `data:` URLs: 1 for a production build).
- The shell under this lane's identity, staged out of the shared cargo target: `buildShell(dest)` in `app.mjs`. Build
  it while you hold the real-app slot: another run may be using the shared target's exe.
- The clips: `ensureMedia(dir)` in `media.mjs` makes every one from synthetic sources with the shipped ffmpeg (about
  870 MB, 5 minutes on the lab PC). Each carries its frame number as a barcode across its top twelfth.

## Running it

Inside the real-app slot (`python <wiki>/scripts/dispatch.py slot real-app --item <item> -- <command>`):

```
node --experimental-websocket e2e/desktop/preview/run.mjs --label branch --dist <built page> \
  --exe <staged shell>/artdaddy.exe --media <clips> --out <run folder> --scenarios proof,first --smooth
```

Scenarios: `proof` (the build's kind: its H.264 check passes or fails, read from the markers in
`internals/cache/proxies` and the app's own log), `first` (time to the first picture of each `--clips` clip; with
`--smooth` also 10 seeks, a scrub, 20 s of playback and memory, for the MP4s), `kinds` (H.264 the check does not prove,
and `VideoDecoder.isConfigSupported` for each), `window` (what the stage shows before such a file is looked at),
`containers`, `hevc`, `rotation`, `accuracy` (variable frame rate, open-GOP B-frames), `export`, `many` (20 at once),
`old-create` / `old-reopen` (copies made under one build, reopened under another; `--state` names the shared file),
`interrupt` (the app closed while a copy is made), `hdr` (the HDR-tagged kinds shown with nothing of the lane in the
page, then with the probe, then with screenshots, the app's life checked after each step), `kinds16` (all sixteen kinds
on one timeline), `cleanup`.

A scenario that loses the app keeps what it found, and the next one starts the app again. Each launch records how the
process ended.

## The heap corruption of art-daddy/backlog#285

Up to the Tauri 2.13 upgrade, `kinds16` usually ended the app: exit code 0xC0000374 (heap corruption) within about two
minutes of placing the sixteen clips while their preview copies were made. The cause was in Tauri's Windows runtime: its
event-loop runner was freed while other threads still used it (tauri-apps/tauri#15408, fixed in tauri 2.13.0). The lane
reported that exit as an expected failure until then; now it fails the scenario like any other end of the app, and the
report names the card (`heapCorruption`). `kinds16` is that bug's permanent test. It also judges the end: after the stop
the lane waits for the process to exit and fails with "the app stopped cleanly" unless the exit code is 0 (a crash at
shutdown, exit 0xC0000374, 0xC0000005 or 0xC000001D, is named by its code; `shutdown.mjs`, tested by `shutdown.test.mjs`).
A crash here leaves no Windows Error
Reporting record, so a dump needs ProcDump attached by process id at the first chance (Windows handles 0xC0000374 itself).

Pairs: run the base build and the build under test one after the other, round after round, and keep only rounds whose
report says `lab` READY.

## How it judges

- The stage: `stage.mjs` taps the stage canvas (`captureStream`) and reads each committed frame's barcode, on the page's
  clock. A seek's wait runs from the pointer press to the first frame with the right number.
- The picture: a capture of the stage is compared with ffmpeg's decode of the same frame (by its barcode), as RGB.
- The files: copies (`<key>.r4.mp4`), markers (`.webok`, `.webno`) and temporary copies (`.tmp-`).
- The app's own words: `[mediaProxy] proxy check ... needsProxy=` and `[resolve] using original` / `preview via proxy`.
- Reads of a video: the page's worker is attached over CDP, so each byte-range request is counted.

## Safety

The page talks only to the export lane's stand-in server (`../export/backend.mjs`: 503 for everything but the build
check, `/auth/` included). No model and no paid tool is called. The web view is muted (the clips carry a tone).
Projects are named `sweep_qa101-...` and removed at the end. The lane refuses to run while another ArtDaddy holds the
MCP port (19787); when another program holds it, the app's MCP door opens on the lane's side port (19791).
