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

## A file the agent brings in from a link

`linkImport.spec.ts` (art-daddy/backlog#238, art-daddy/artdaddy#113) has the agent's `import_media` fetch links from a
web server the test starts on this machine (`lib/linkServer.ts`): each link answers with the type its row needs (the
right one, `application/octet-stream`, none, `text/html`, `text/plain`), a redirect, a 404, a body held after its first
KiB, cut off midway or empty, and the server notes how much of each body went out and whether the app hung up first.
A photo, a song, a video and a picture named by the agent without an extension must come in as what they are and open;
a web page must be refused from its headers, unread, whatever the agent calls it; a 40 MB video must come in whole, and
Stop pressed midway must leave nothing. The 40 MB file is the test clip followed by a `free` box, made as it is sent.
Five expected failures: a subtitle link sent as `text/plain` and a redirect to a file sent as
`application/octet-stream`, each named without an extension (the class #113 fixes, two members it does not reach);
Stop does not stop the download (it runs to its end, then is thrown away); a download cut off midway leaves its part in
the project's cache until the project closes; and an empty answer is told it is over the 5 GB limit. Copies are shown
in the library as `media_<id>.<ext>` until art-daddy/backlog#145 is fixed, so its tiles are found by either name.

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
`preview: an HEVC clip to its first true picture`, `run_ffmpeg: ffmpeg's end to the model's next round, a 90 MB join`,
`import: a refused file's message after a drop`, `import_media: four links named without an extension to their library
tiles`, `import_media: four web pages refused, to the model's next turn` and `import_media: a 40 MB link to its library
tile`, each with the browser in its name.
