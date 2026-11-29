# By hand: the paid tools against the real vendors, over MCP (release check, with approval only)

`video_ask`, `video_find_moment` and the `generate_*` tools reach paid vendors. Every automated test answers those vendors
with pre-written replies, so nothing else proves that the real services still answer in the shape the app reads, that a
generation lands in the library and plays, that the credits move, and how long each one takes. This script is that proof,
driven the way an outside agent drives the app: a fixed list of MCP calls, with no model in the loop.

**It costs money: run it only at a release or a QA catch-up, and only with the owner's approval for that run** (which tools
and models, how many calls, the most they may cost, which vendor account). No approval, no run: write "not run".

It is also what `e2e/byhand/video-understanding/paid-looks-real.md` checks through the in-app assistant, extended to every
paid tool. The first run was the QA catch-up of 29 Nov 2026 (art-daddy/backlog#55).

## What runs where

| Part       | File                                             | What it does                                                                                                                                                                                                                                                                                                                                                                                                           |
| ---------- | ------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The app    | `e2e/desktop/video-understanding/paidHost.mjs`   | Builds the shell from this worktree under its own identity (`com.artdaddy.qa.paid`, window "ArtDaddy QA (test): paid tools"), serves the page from `http://localhost:5173`, opens the web view's debugging port 9222, points the app at a loopback QA server, and keeps it running until `STOP_APP` appears in the run folder; then quits it through File > Exit. Writes `app.json` (process id, ports, build)         |
| The agent  | `e2e/desktop/video-understanding/paidDriver.mjs` | Speaks MCP to the app (`initialize`, `tools/list`, `tools/call`): `hello`, `setup`, `free <ids>`, `run <ids>`, `state`, `cleanup`. Sends nothing unless Windows says the MCP port belongs to the app in `app.json`                                                                                                                                                                                                     |
| The calls  | `e2e/desktop/video-understanding/paidPlan.json`  | The media, the clips and each call with what must be true after it                                                                                                                                                                                                                                                                                                                                                     |
| The server | private server tooling (ask the scrum master)    | A loopback server running the real routes with only the vendor credential the approval names, a stand-in for the account database, 503 on every sign-in route, and a guard: approved models only, a call cap, a spending stop, calls at least 30 s apart, and a stop of every vendor request after any refusal on policy or terms grounds. Its data folder is `<run>/server-data`, where the driver reads its call log |

Why the page is on `http://localhost:5173`: a paid look uploads its clip to the media bucket and a finished generation is
collected from it, and the bucket accepts those requests only from the app's own origins and that one dev origin. On any
other port the app silently falls back to sending clips inline, which is not the path users take.

## Before you start

- **Approval** for exactly this run, and the run folder for its evidence (`<run>`).
- **Ports:** 5173 and 9222 free, and an MCP port. When 19787 is taken (the owner's app, an eval host), build with
  `MCP_PORT` in `src/mcp/service.ts` set to a free port such as 19797 for that build only, never committed
  (`src/mcp/bundle.test.ts` pins it), and pass `--mcp-port`. Revert it before any commit.
- **The QA server** running on `http://127.0.0.1:<port>`, its guard state readable at `/__qa/state`.
- **Media**, in `<run>/media/`:
  - `sweep_qa_paid_rgb12.mp4`: a copy of `e2e/ui/captions-and-transcription/fixtures/media/spoken_scenes.mp4`
    (12 s, 30 fps: red 0-4 s, green 4-8 s, blue 8-12 s).
  - `sweep_qa_paid_flash10.mp4`: bars with a full-white second, made with
    `ffmpeg -f lavfi -i "smptehdbars=size=640x360:rate=30:duration=10" -f lavfi -i "color=c=white:size=640x360:rate=30:duration=10" -filter_complex "[0:v][1:v]overlay=enable='between(t,6,6.999)'[v]" -map "[v]" -c:v libx264 -pix_fmt yuv420p -r 30 sweep_qa_paid_flash10.mp4`
    (white 6.0-7.0 s: check with `signalstats`).
  - Synthetic footage and plain prompts only: no person, no real scene.

## Steps (each with what must be true after it)

Run the host inside the real-app slot (the qa skill, rule 8), then the driver from another shell, from the client root:

```
python <wiki>/scripts/dispatch.py slot real-app --item <item> -- node --experimental-websocket e2e/desktop/video-understanding/paidHost.mjs --run <run> --api http://127.0.0.1:<port> --mcp-port <mcp>
node e2e/desktop/video-understanding/paidDriver.mjs --run <run> --api http://127.0.0.1:<port> --plan e2e/desktop/video-understanding/paidPlan.json --mcp-port <mcp> --notes <notes.md> <command>
```

**The money door.** `run` and `free` name paid tools (a free step can spend too, if its injected failure is not taken), so
the driver refuses them, before it reads, sends or writes anything, unless `ARTDADDY_SPEND_KEYS` is exactly `1` for that
run: the owner's approval for the run, recorded, sets it (the eval harness's rule); never set it by hand.
`hello`, `setup`, `state` and `cleanup` name no paid tool and need no opt-in. `node --test
e2e/desktop/video-understanding/paidDriver.test.mjs` shows the door refusing, with no app or server.

1. **`hello`.** True: the app answers `initialize`; `tools/list` holds `video_ask`, `video_find_moment` and the four
   `generate_*` tools.
2. **`setup`.** Creates the project `sweep_qa_paid_tools`, imports both clips and places C1 (the colour clip, whole, at
   frame 60) and C2 (the bars, source 3-10 s, at frame 600). True: `get_timeline` shows both at those frames.
3. **`free F4b F4a F1 F2i F3i`** (no vendor is called; the driver stops if one is). True: each is refused or fails with a
   sentence a person can act on, the placeholder (where one was made) shows `failed` with that sentence, and the credits
   do not move.
4. **`run A1 A2 A3 A4 A5 A6 A7`** (video understanding). True, within the vendor's precision (about half a second for
   `video_ask`, about a second for `video_find_moment`):
   - A1 (`media_ref`): red to green at about 4 s, `timing: source_seconds`.
   - A2 (`clip_id` C1): about frame 180 = 60 + 4 x 30, `timing: project_frames`.
   - A3 (`clip_id` C1, window 6-12 s): blue at about frame 300 = 60 + 8 x 30.
   - A4 (`media_ref`, window 6-12 s): blue at 8 s of the source (or 2 s, said to be from the window's start).
   - A5 (`media_ref` bars): the white moment at about 6-7 s.
   - A6 (`clip_id` C2, trimmed): about frames 690-720 = 600 + (6 - 3) x 30 .. 600 + (7 - 3) x 30.
   - A7 (`clip_id` C1): the blue part at about frames 300-420.
5. **`run B1 B2 B3 B4 B5`** (images), **`run V1 V2`** (video, at most two short clips), **`run D1 D2 D3`** (voice),
   **`run E1 E2 E3`** (music). True for each: the tool answers at once with a placeholder (`status: generating`); the
   placeholder fills (its library row loses `status`) and the file is on disk, decodes with `ffprobe`, and has the asked
   shape (aspect ratio, 4 s and 720p, sound only when asked, a voice of about the script's length, a music clip or song);
   the edit (B5) keeps the scene and changes what was asked; the video from a start frame (V2) begins on that picture;
   a style note (D2) is not read out (check with `inspect_media`'s transcript).
6. **Credits.** True after each paid call: the credits the app shows went down, and by what the QA server recorded for
   that call. A failed call moves them only as the billing rules say.
7. **`free F4c`.** True: `video_find_moment` on an image is refused before anything is sent.

The driver waits at least 35 s after each paid call has finished (for a generation: after its placeholder filled) and
stops at once when the QA server reports a stop or a reply reads like a refusal on policy or terms grounds. Never retry a
refused call.

## Known failures (29 Nov 2026, client `staging` 52e0380a, server `staging` 372a7be3)

Each is marked beside its step until fixed; the scrum master files them.

- A3: a windowed `video_ask` on a `clip_id` returns frames early by the window's start (art-daddy/backlog#39); A4: the
  same question on a `media_ref` returns a window-relative time labelled `source_seconds`.
- A7: `video_find_moment` with the default reasoning setting can spend its whole answer allowance thinking and answers
  "VideoAnalysisTruncated" (no moment).
- F4a: `generate_video` with a duration the model does not offer is accepted, and the placeholder fails with the server's
  raw `400: {"detail": ...}` text.
- F4c: `video_find_moment` on an image answers with a raw ffmpeg error instead of "not a video".
- B1, B5: Nano Banana 2 Lite images are saved with a `.png` name but hold JPEG data.
- The library panel names a generated asset by its file id (`media_gen_….png`), not by the `name` the call gave it.

## Record

Per step: pass or fail, the reply, the library row and `ffprobe` of the file, the credits, and the times (the driver writes
`<run>/results.jsonl` and the shared timing file, under the names in `paidPlan.json`'s `timing` fields). The build (the
host's `app.json`), the approval, and the QA server's guard state at the end.

Times on 29 Nov 2026 (one run on a busy lab PC, indicative only): `video_ask` 7.6-11.2 s, `video_find_moment` 11.3-14.3 s;
images 15-21 s from the call to the filled placeholder (Nano Banana Pro 31.5 s); Veo 3.1 Lite 4 s 39.6 s silent and 54.7 s
with sound and a start frame; voice 10-11 s; music 25-57 s.

## Clean-up

`cleanup` closes the project and removes every `sweep_qa_paid` project through the app. Then create `<run>/STOP_APP` (the
host quits the app and the slot is released), stop the QA server by its process id, and revert the `MCP_PORT` edit if you
made one. The service deletes its copies of uploaded clips and collected results itself.
