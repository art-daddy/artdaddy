# The preview lane: H.264 originals in a release build (real app)

QA of art-daddy/backlog#294 in the real app, on this PC's WebView2 and graphics chip: an H.264 video of the kind the
preview's check clip proves plays from its original in a RELEASE build, and every other kind keeps its preview copy.
Since art-daddy/artdaddy#104 it also covers the HEVC check (an 8-bit `hvc1` HEVC plays from its original only where the
web view decodes the HEVC check clip right; everywhere else every HEVC keeps its copy), the reader's seek into an open
GOP, and fragmented MP4s.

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

For #104:

- `proof` also imports an 8-bit HEVC and asks the web view about HEVC (`VideoDecoder.isConfigSupported`); a page with
  the HEVC check (its bundle inlines a second clip, with an `hvcC` box) names that answer in every marker
  (`<name>.r4.m2.h264-1.hevc-0.webok`).
- `hevckinds`: every HEVC kind (8-bit `hvc1` and `hev1`, Main 10, PQ, HLG 10-bit in a `.mov`, an 8-bit stream tagged
  HLG), 1080p and 4K, each in a project of its own: its copy, the poster until the copy's picture, the marker, and the
  copy's bytes (`copySha`), so two builds can be compared.
- `first --smooth --given 57,60,117,177,297`: also the frame the stage settles on at each given frame, set by a click on
  the transport at that frame's own time, against ffmpeg's decode of that frame from the file's start
  (`media.mjs` `frameRef`; an `-ss` seek drops an open GOP's leading pictures). `bframes_opengop30.mp4` has three
  leading pictures before every keyframe (57 to 59 before 60, and so on).
- `mixed`: H.264 originals and HEVC copies cut together every 2.5 s, played across every cut; each clip is a span whose
  frame numbers no neighbour or poster shares, so a black or foreign picture at a cut is seen.
- `frag`: fragmented MP4s (`+empty_moov+frag_keyframe`; H.264 1080p and 4K, HEVC, and an H.264 whose first fragment
  starts 3 MiB in), each played from its first frame to its end and scrubbed across its later fragments.
- `fragwindow`: the moment before a fragmented H.264 is looked at, made long by two 4K HEVC copies in the media queue:
  the clip is placed and the transport clicked past its first fragment at once, then nothing more is clicked; what the
  stage shows until the copy plays, and whether the right picture comes back by itself.
- `first --smooth` also records `stays`: where the picture stood still during the 20 s of playback (150 ms or more).
- `export --export-files a,b`: which two clips the export holds.
- `old-create` / `old-reopen --set frag`: a fragmented H.264 approved under one build, reopened under another; `--set
main` (the default) holds an approved H.264, an H.264 and two HEVC with copies, and a VP9.
- `--prefix sweep_<item>` names the projects (default `sweep_qa101`); the lane removes only its own.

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

## Memory with many layers (art-daddy/backlog#500)

`layersMemory.mjs` measures what a timeline of many layers costs the web view, under the same page, shell and slot:

```
node --experimental-websocket e2e/desktop/preview/layersMemory.mjs --label after --dist <built page> \
  --exe <staged shell>/artdaddy.exe --media <clips> --out <run folder>
node e2e/desktop/preview/layersMemory.mjs --read <run>/layers-before.json,<run>/layers-after.json
node e2e/desktop/preview/layersMemory.mjs --pairs <run 1>/layers-before.json,<run 1>/layers-after.json,<run 2>/...
```

- A case is `<layers>[x<files>][@4k]`. By default 1, 3, 4, 6, 9 and 16 layers cut from up to three HD files, two and four
  layers of one file, sixteen of sixteen, and one and four in 4K. Every layer plays its own stretch of its file in its
  own tile of the stage (its clips, `ensureLayers` in `media.mjs`, are made at the first run).
- Each case is built, opened, left alone for 10 s, played for 30 s, sought 20 times, dragged through forwards and
  backwards, and closed. For every one of these: the most memory the app's processes took over an empty project, by kind
  of process (web view page, graphics process, ...), what Windows charges to the graphics chip, the video decoders made,
  how often one was started and the most at once.
- It passes when every layer shows its own picture after opening and after every seek, the preview is still alive, no
  case takes more than `--most` MB (3072) over the empty project, and at most `--left` MB (400) are left after closing.
  Playback is reported and not judged by one run.
- Whether it plays as smoothly as before is judged by pairs: `--cases 1,3,6` with the build before and the build after in
  turn, three times at the least, and `--pairs` with the six reports in that order. The frames due are counted by the
  clock from play to pause, not by how far the playhead came: at half speed only half of them are shown. The build after
  is as smooth when, over the pairs' middle, it shows at most 3% fewer of them and its longest still is at most 100 ms
  longer.
- A build with the fault takes all the memory there is within seconds. At `--stop-at` MB (20000) the sampler ends the
  app, the report says so and the next case starts it again.

## How it judges

- The stage: `stage.mjs` taps the stage canvas (`captureStream`) and reads each committed frame's barcode, on the page's
  clock. A seek's wait runs from the pointer press to the first frame with the right number.
- The picture: a capture of the stage is compared with ffmpeg's decode of the same frame (by its barcode), as RGB.
- The files: copies (`<name>.r4.mp4`), markers (`.webok`, `.webno`) and temporary copies (`.tmp-`).
- The app's own words: `[mediaProxy] proxy check ... needsProxy=` and `[resolve] using original` / `preview via proxy`.
- Reads of a video: the page's worker is attached over CDP, so each byte-range request is counted.

## Safety

The page talks only to the export lane's stand-in server (`../export/backend.mjs`: 503 for everything but the build
check, `/auth/` included). No model and no paid tool is called. The web view is muted (the clips carry a tone).
Projects are named `sweep_<item>-...` (`--prefix`) and removed at the end. The lane refuses to run while another
ArtDaddy holds the
MCP port (19787); when another program holds it, the app's MCP door opens on the lane's side port (19791).
