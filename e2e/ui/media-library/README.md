# Media library, import and preview: browser tests

These tests bring media in and look at it the way a person does: the library's + button, File > Import Media (linked
or copied), a file dropped from Explorer onto the library or a track, a damaged file, a file the app does not open,
Cancel, a folder that moved and one Relink for it, Copy into project, the List view, a clip opened in its own tab, a
clip sent to the chat; and the live preview: the first picture, the transport, the ruler, the step keys, Play, Pause,
Space, playing to the end, the sound on the master meter, a cut, the zoom, an HEVC phone video, an empty project and a
machine with no WebGL2. They judge what the person gets: the screen (the stage's pixels, read from a screenshot) and
the saved project (`internals/library.json`, `internals/timeline.json`, the project's own `library/` folder).

`bigOutput.spec.ts` has the agent join clips with `run_ffmpeg` into a film over the 64 MiB read ceiling: the model must
be told its `media_ref`, and the film must be filed by its content and placed by that ref. It also presses Stop while
the finished film is filed (nothing of it may be left), and fails the catalog's write as a full drive does (the film
must be kept whole in its run folder, the model and the person told why with no path, and a second run must file those
same bytes). The QA shell's `remove_file` leaves a folder in place where the app's Rust command removes it whole, so
the spec stands between them and removes a folder as the app does. Its real-app twin, driven over MCP with the other
ways out (ffmpeg failing, a cancel, a close, a catalog another program holds, the app killed) and what stays on disk, is
`e2e/desktop/media-library/bigOutput.mjs`.

```
npm run e2e:ui -- e2e/ui/media-library e2e/ui/preview
```

## An SVG, drawn in the browser

`svgDraw.spec.ts` (art-daddy/backlog#338) runs the app's SVG drawer (`src/media/svgDraw.ts`) in the page, in Chromium and
in WebKit, the engine of the macOS web view: an SVG is drawn at its own size scaled to a 1024-pixel long edge,
transparent where nothing is drawn; a scripted SVG that names a stylesheet, a font, a DTD, pictures and shapes on a web
address and a file on this computer draws only its own shapes, runs nothing and asks this file's own web server for
nothing, with and without what the drawer takes out first; a damaged one and a `<use>` bomb are refused in words, by
the engine's own parser. It needs no rig: the drawer is a module of the page. Every consumer reading the PNG it makes is
checked in the Node lanes (`src/media/svgPicture.smoke.e2e.ts`, in the Chromium the app ships).

A drawing cannot be stopped once the browser has started it, so the drawer tells how much drawing an SVG comes to before
it draws any of it, and how long it will take from small trial drawings (art-daddy/backlog#347). `svgDraw.spec.ts` holds
it to that with SVGs made to keep the web view drawing, most of which held Chromium, WebKit or both for 10 s to minutes
with the drawer as it was (a morphology as wide as the picture, noise of 255 and of 100,000 octaves, a kernel of a
thousand by a thousand, noise over a region 64 times the picture, five thousand blurred shapes, a marker at fifty
thousand corners, an effect shown through itself twice over twenty times, a filter whose steps read each other twice,
ninety and a thousand blurs in a row, see-through groups and masks hundreds deep), and with the heaviest it still takes
(sixteen blurs in a row, three hundred colour steps): each ends within 12 s, refused in words or drawn smaller. The other
side: effects as design tools write them (a card with five and with ten shadows, shadows under thin lines, glows:
`src/test/svgSamples.ts`), and in `svgKinds.spec.ts` every kind, come out exactly as the browser draws them whole, at the
same size, byte for byte.

Its real-app twin is `e2e/desktop/media-library/svg.mjs`, with its files written by hand in `svgFiles.mjs` (nothing is
downloaded). `svgKinds.spec.ts` draws those same files with the drawer in both engines: each kind at its size with
pixels known from its shapes, each hostile one refused in words or drawn without anything run or fetched. The lane covers
every door an SVG comes in by (the + button, File > Import Media, a drag from the shell onto the library,
a track, the chat box and the start screen, `import_media` over MCP), each judged on the PNG drawn from it (its size by
the 1024-to-4096 rule and pixels known from its shapes), its PNG poster and tile, and the stage; kinds of real SVG (a
logo, a black icon on nothing, text, gradients, a viewBox alone, mm, pt and %, a 16-pixel icon, a photo inside, an
Inkscape file, `.svgz`); hostile files against a web server on this PC that counts what it is asked (it must be asked
nothing); the local tools over MCP; other imports; undo and remove; exports through the Export dialog with the
Automatic and the Standard engine, against the same timeline with PNG twins and against the drawn PNG composited by
ffmpeg; the drawn PNG deleted; and an SVG told by its content rather than its name. It moves the PC's mouse for its
drops: run it inside the real-app slot (its header says how).

## The SVG leftovers (QA of art-daddy/artdaddy#118)

`svgLeftovers.spec.ts` draws, with the app's drawer in Chromium and WebKit, files the builder's specs do not have: the
least typical members of each class the change claims (art-daddy/backlog#347, #350). Files made to keep the web view
drawing (blurs written in CSS on five thousand shapes, forty filters of fifteen blurs each, patterns six deep, a cycle of
references, millions of dashes, a megabyte of text, lighting over the whole picture, masks thirty deep) must each end
within 12 s without holding the page still for 8 s, refused in words or drawn at 1,024 or more. One is only measured, not
held to the limits, in a Chromium that draws without a GPU (this lane's, and a PC without a usable one): forty filters of
fifteen blurs each, drawn there at about 1,250 px in 14 to 28 s where the app's web view on a PC with a GPU refuses it in
2 s; its time is written in the test's notes. The limits are tried at their edges (16 blurs written in CSS taken, 17
refused; layers 64 deep taken, 65 refused, CSS `clip-path` words included). Ordinary files must come out byte for byte
as the browser draws them whole (an Illustrator file with its own entities, a DOCTYPE holding processing instructions
with `]>`, a comment holding an example DOCTYPE with an entity bomb, 70 KiB of notes, gradients, text, clips, a mask, a
pattern, a sprite and an embedded PNG), a big map of 20,000 shapes is never refused, and DOCTYPE tricks are refused in
the words for what they are. Its files are written in `../../desktop/media-library/svgLeftoverFiles.mjs`, shared with the
real-app lane. `QA_SVG_DRAWER` points the page at another copy of the drawer (a version's `svgDraw.ts` and
`svgPicture.ts` copied under `reports/`), for the run that shows each check red on it.

The real-app lane `e2e/desktop/media-library/svg.mjs` gains, for the same change: what a file is, from what is in it, at
MCP and the + button (scenario `corners`); pictures with clear parts as a model is shown them, judged on the bytes of
`inspect_color`, `inspect_media` and the generation reference encoder run in the app's page, with nothing sent (`seen`);
an outside agent's Stop during a picture's first transparency probe, then the picture used again (`seen-stop`); the slow
files in the app's own web view (`slow`); the close-time GC (`gc`); and the review's finding (`reimport-*`): a linked
SVG imported red, turned blue where it lies, and imported again by each door. What the second import brings in must show
blue in the picture drawn from it, in what `inspect_media` shows a model and in an exported frame; its tile, a clip's
thumbnail and a generation reference's bytes may keep the red one (art-daddy/backlog#390), and so may the stage until the
project is opened again (found on #118's narrowed head and the same on staging by its code), each marked as that known
issue. What a clip placed before the change shows is recorded, and what the stage shows once the project is opened again.

To run them again on another commit, from the QA worktree with that commit merged in (no agent needed):

    node node_modules/@playwright/test/cli.js test e2e/ui/media-library/svgLeftovers.spec.ts e2e/ui/media-library/svgDraw.spec.ts e2e/ui/media-library/svgKinds.spec.ts
    python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/media-library/svg.mjs door,corners,seen,reimport

The first prints `N passed` when every check holds. The second writes `reports/qa/svg/run-<stamp>/report.json` and ends
with a count of scenarios by status. It passes with exit code 0: each scenario `pass`, or `expected failure` where only
the marked stale pictures are seen; `not run` only for the chat's attach button (it needs a signed-in, reachable server)
or a drag the shell could not make. Without a filter it runs every scenario (about 40 minutes).

## A file of a type ArtDaddy does not take

`unsupported.spec.ts` (art-daddy/backlog#269, art-daddy/artdaddy#64 and #80) brings in what the app refuses: a camera's raw
file, a PDF, a LUT and a text file dropped on the library, a track, the chat and the start screen; a raw file typed into
the + button's and the paperclip's Open dialog, handed to the library's upload, picked with File > Import Media and with
the start screen's Add footage; the agent's `import_media` on an AVCHD file, a raw file, a RED file, a text file and
three folders. Since #80 footage is told to use MP4 or another type ArtDaddy takes, never how to make a copy, and a
document is told what it is, not to use an MP4; two types the app does not know by name (`.mts`, `.wmv`) dropped with a
video still go without a word, as #64 left them. It reads the notice's exact
words, the saved catalog, every file under the project and the shell's reads (a refusal reads no byte), and checks that
files that came in before still do (an MP4 called `footage` led by a `uuid` box, `clip.mp4.backup`, `.mp4`). Two
expected failures:
File > Import Media says only "Linked 0 file(s)" (art-daddy/backlog#143), and a refusal in a drop is replaced by a
later failure in the same drop (one notice at a time). The real-app half (a drag from the shell, a folder included, the
Windows Open dialog's name box, `import_media` over MCP) is `e2e/desktop/media-library/unsupported.mjs`.

## How it works

They run on the agent lane's rig (`../agent-and-models/lib/qa.ts`: a fake ArtDaddy server and a QA shell standing in
for the desktop side; its README says how) with these additions, in `lib/media.ts`:

- **A drop from the OS** is raised the way Tauri raises it: `tauri://drag-enter`, `-over` and `-drop` with the file's
  path and the position in physical pixels, so the app's own router (`src/lib/osDrop.ts`) finds the zone under that
  point. The real OLE drag from Explorer is the desktop lane's (`e2e/desktop/osdrop*.desktop.mjs`) and a by-hand script
  (`e2e/byhand/media-library/drop-and-relink.md`).
- **The asset protocol is served as Tauri serves it** (`serveAssetsLikeTauri`): a byte range gets a 206, at most 1 MB
  at a time, readable from the preview's worker. The shell's own route sends the whole file for every request, so the
  decoder read the wrong bytes and the stage kept showing the poster.
- **The internet is shut for the whole browser context**, not only the page: the speech model's download (the app asks
  for it when a video comes in) got past the shell's page route and fetched up to 100 MB from huggingface.co per test.
- **Moving a folder** behind the app's back (`moveFolder`), after the project is closed and every ffmpeg run has ended,
  as a person tidying their drive does.

The media are made by `fixtures/make.mjs` with the shipped ffmpeg. The main clip, `rgb_3s.mp4`, is red for its first
second, green for its second and blue for its third, with a tone: a picture says which second is on screen, so the
preview is checked against the time the transport reads, with no reference image. Whole-frame preview against export
is the parity lane's (`e2e/ui/parity.spec.ts`).

The preview tests skip WebKit on Windows (no WebGL2, no WebCodecs there), as the config does for the older pixel
specs. Known bugs are marked with `knownBug` (from the agent lane's rig): the test fails today for that reason only,
and turns red the day the bug is fixed.

The sound test fails on any silence on a machine that plays a tone. A clip's sound file
(`internals/cache/preview/audio_*.wav`) must be written by exactly one ffmpeg run, and nothing may read it before it
is whole (art-daddy/backlog#146): the rig notes every file the app reads through the asset protocol (`assetReadsOf`,
with what each read got and a hash of it), `previewSoundRuns` counts the ffmpeg runs that wrote each sound file (under
its own name or a temporary one), and `tornPreviewSound` lists the reads that met a file other than the one there now
(missing, shorter, or other bytes: a read of the whole length with a header another run had just emptied is one).

One known bug comes and goes with timing, so it cannot be an expected failure:

- A click made just as a phone (HEVC) video's preview copy comes in can leave the first picture on the stage. The HEVC
  test clicks once the copy is in use, so a click during the copy is not covered.

## Waits

Recorded with the shared helper (`e2e/lib/timing`): `import: one video linked to its library tile`, `import: a dropped
video to its library tile`, `preview: open a project to its first picture`, `preview: seek to a new picture`,
`preview: an HEVC clip to its first true picture`, `run_ffmpeg: ffmpeg's end to the model's next round, a 90 MB join` and
`import: a refused file's message after a drop`, each with the browser in its name.
