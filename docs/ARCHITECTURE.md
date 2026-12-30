# ArtDaddy Client — Architecture (per-module reference)

> The **Tauri desktop app** — the client half of ArtDaddy (TS/React). This document
> is a per-module reference of the client's internals. For the **system-level**
> picture (client⊕cloud topology, the orchestrator loop, the shared contract seam,
> auth/billing, phased plan), see the **ArtDaddy backend repo's `docs/ARCHITECTURE.md`**;
> this doc deliberately does not duplicate it.

> **Architecture status:** This document describes the current implementation. The
> pre-alpha target for project ownership, lifecycle, jobs, commands, and persistence is
> [Project Document Architecture](PROJECT_DOCUMENT_ARCHITECTURE.md). During that migration,
> the target document governs those cross-cutting concerns; this reference remains
> authoritative for unchanged domain engines and module behavior.

---

## 1. Role & boundaries

The client is not a thin front-end — it owns the **authoritative editing state and
all heavy media work**:

- **One source of truth: `timeline.json`, client-side.** The **agent** (via tool
  calls) and the **human** (via UI gestures) mutate it through the **same** atomic
  op layer (`applyOp`). They are peers on shared state.
- **The client owns**: the timeline model + op engine, validation, the ffmpeg
  **render/export**, the WebGL **realtime preview**, the asset **library**, and the
  local tool runtime (ffmpeg / yt-dlp / Playwright / fs).
- **The server is stateless**: orchestration (LLM turn loop), vision (Gemini/
  frames), and generation (image/video/music/voice) only. Heavy media never
  crosses the wire — client tools return small JSON + file paths.

The unit of correctness is therefore mostly here, which is why the client carries
the heaviest test suite (see §14).

---

## 2. Tech stack & entry points

- **Shell**: Tauri (Rust) desktop wrapper; bundled sidecar binaries (ffmpeg,
  ffprobe, yt-dlp) fetched/built at release time.
- **UI**: React + Vite + TypeScript.
- **Preview**: WebGL compositor + WebCodecs/`<video>` sources + WebAudio, run in a
  worker.
- **Entry**: `src/main.tsx` → `src/App.tsx`. Capability detection in
  `src/platform/` (desktop vs web — web disables the client-only tools).

### Workspace layout persistence

Panel visibility and saved panel sizes are global UI preferences, not project data.
Reset Panel Layout removes only `react-resizable-panels:` entries and remounts the
panel groups in place, preserving pane visibility, unrelated storage and active work.
It enumerates the standard `Storage.length`/`Storage.key()` API backwards so removing
adjacent entries cannot skip one and saved keys need not be enumerable object properties.

---

## 3. Source map (`src/`)

| Dir | Responsibility |
|---|---|
| `timeline/` | The data model, `applyOp` engine, validation, edit tools, and the ffmpeg render/export builders. **The core.** |
| `tools/` | The client tool runtime: registry + every locally-executed tool (ffmpeg/yt-dlp/library/generation-proxy/fs) + the project store. |
| `preview/` | The realtime WebGL compositor + audio engine + playback transport (the live player). |
| `contract/` | The shared seam: timeline JSON Schema, tool-name snapshot, per-tool arg clamps, conformance test. |
| `agent/` | The client side of the orchestrator turn loop (SSE stream, message compose, tool dispatch). |
| `store/` | App/UI state stores (editor view state, projects, chat/session, indexing). |
| `api/` | Typed cloud HTTP/SSE client (auth, ai, usage, feedback, config). |
| `billing/` | The Credits screen (plans, credits, top-ups, plan changes), its store and parsers, and the way back from a payment page. Mounted only while the server says billing is open for the account. |
| `components/` | React UI (shell, timeline editor, inspector, preview canvas, chat, menus). |
| `lib/`, `platform/`, `observability/`, `types/`, `test/` | Desktop/file helpers, capability detection, Sentry, shared types, test fixtures. |

---

## 4. `timeline/` — model, op engine, edit tools, render

The client's core. **All times are integer PROJECT FRAMES at `canvas.fps`** (never
seconds) except inside a transient "seconds view" used to build the ffmpeg graph.

**Coordinate boundary — `clip_id` → project frames, `media_ref` → source seconds.**
A placed clip has a timeline position, so any tool handed a `clip_id` reports (and
consumes) PROJECT FRAMES; a raw library asset has none, so a tool handed a
`media_ref` reports SOURCE seconds. The perception readers honor this: `get_transcript`
is always frames; `inspect_media` / `video_ask` / `video_find_moment` return frames
when given a `clip_id` (mapping source-seconds → frames via the clip's
trim/speed/position with `clipSpanToFrames`, dropping moments outside its visible
span) and source seconds when given a `media_ref`. Two self-consistent domains so the
model never does fps math itself: the **source** workflow (media → seconds →
`add_clips`/`insert_clips` `source_span`) and the **timeline** workflow (clip → frames
→ edit tools). Every time-typed param is FRAMES or SECONDS by this rule; guards keep it
honest — `src/timeline/units.test.ts` (the tools compute the right unit) + `src/contract/timeUnits.test.ts`
(contract-snapshot drift canary), with the authoritative description/classification guard in
`../Akaru/tests/unit/test_time_units_contract.py`.

- **`model.ts`** — `Timeline` / `Track` / `Clip` / `Keyframe` / `Canvas` types.
  `Animatable = number | Keyframe[]`. Clips carry span (`timeline_in/out`), source
  window (`source_in/out`), `speed`, `transform` (normalized centre + scale),
  `rotate`/`opacity`/`volume` (animatable), `crop`, `fade`, `transition_in`,
  `color`, `effects`, `link_group`, text `content`/`style`/`animation`.
- **`engine.ts`** — the **`applyOp` pipeline**, every mutation's single path:
  `load → clone(before) → mutate → normalizeTimeline → validate → (reject or)
  push history → save`. Rejection is atomic (nothing written). Also:
  `normalizeTimeline` (the canonicalizing pass = `normalizeClipOrder` →
  `normalizeLinks` → `clampTimelineValues` → `deriveSourceSpans`, each idempotent
  so it's a fixed point), `deriveSourceSpans` (source_out is DERIVED, exempting
  loop/stretch), `loadTimeline`/`ensureTimeline`/`ensureStarterTimeline`/
  `replaceTimeline`, undo/redo with `HISTORY_CAP`, transient-read retry.
- **`validate.ts`** — structural + timing checks: track/clip shape, no same-track
  overlap (except a transition's required overlap), timeline/source **parity**
  (`(source_out-source_in)/speed == span`, **exempt for loop/stretch**),
  transition duration ≤ both clips.
- **`clamp.ts`** — NLE-style nearest-bound clamping of scalar knobs
  (opacity/volume/glow/crop/duck/**fade**). Fade is clamped to the clip's **frame**
  span.
- **`helpers.ts`** — track resolution (`resolveTrack` with a kind guard),
  `linkPartners`, **`normalizeLinks`** (same-source A/V share speed **and** length),
  **`splitClipAt`** (partitions keyframes at the cut so the right half keeps its own
  origin), `clearRegion` / `rippleOpenGap` / `rippleDeleteRange` (overwrite/ripple),
  media-kind detection.
- **`ops.ts`** — structural ops: `get_timeline` (windowed/compacted read),
  **`set_canvas`** (fps change **rebases** every frame coord via `rescaleTimelineFps`),
  add/remove/set track, `undo`/`redo`.
- **`placement.ts`** — `add_clips` / `insert_clips` / `add_text_clips`. Probes a
  video source for audio (`sourceHasAudio`) and **splits A/V into a linked audio
  clip**.
- **`edit.ts`** — `move_clips` (overwrite), `trim_clips` (guards degenerate spans),
  `split_clips`, `ripple_delete`, `link`/`unlink`, `set_transition` /
  `apply_transition` (non-shifting crossfade).
- **`props.ts`** — `set_clip_properties` (props + speed-rescale + **fade/volume
  propagation to the linked audio partner**), `set_keyframes` (sort + last-write
  dedupe via `normalizeKeyframes`), `apply_color`, `apply_effects`, `set_transition`.
- **`render.ts`** — **`buildRenderCommand`** (deterministic ffmpeg `filter_complex`
  builder: inputs, transform/crop/flip/rotate/opacity, blend, colour grade,
  centered crossfade, audio adelay/volume/fade/atempo/loop/mix, drawtext),
  `renderTimelineTool` (regeneratable cache render), **`exportTimelineTool`**
  (mp4 deliverable to Downloads; fcpxml deferred), `resolveClipSources`.
- **Supporting**: `anim.ts` (`sampleAnim`/`compileAnim` — keyframe interpolation +
  easing, **shared by preview and render** so they agree), `keyframe.ts` (editing
  helpers + `normalizeKeyframes`), `frames.ts` (frame↔seconds↔timecode, `canvasFps`,
  `toFrames`, `toSecondsView`), `shape.ts` (`compactClip` drops defaults;
  `diffTimeline` → the **mutation delta** the model patches its picture from),
  `transition.ts`, `geometry.ts`, `mentions.ts`/`mentionOptions.ts` (chat @-mentions
  of clips/ranges), `bus.ts` (timeline-change event bus → preview), `errors.ts`
  (`OpError`), `zoombar.ts`.
- **`invariants.property.test.ts`** — the fast-check **fuzzer** over `applyOp` (see
  §14).

Proposed exporter boundaries, reliability SLO, recovery, artifact verification and
phase gates: [Exporter Architecture and Reliability](EXPORTER_ARCHITECTURE.md).
That is a design proposal, not certification of the current exporter or a release.

Delivery watermark composition stays in TV-range YUV420, matching the completed
picture. The watermark is converted to YUVA420 and the overlay output is explicitly
YUV420; automatic RGB negotiation otherwise shifts chromatic footage outside the
visible mark. The chromatic-portrait smoke regression checks both visible corner
pixels and that the rest-of-picture luma stays within 0.75 of a level (the macOS RGB
round trip moves it 1.04; the Windows and Linux FFmpeg sits 0.52 off with either
graph) using lossless H.264 video,
so lossy encoder noise cannot masquerade as a colour shift. Its retained evidence
and assertion messages include all four luma values, the FFmpeg version, and each
output's pixel format and colour metadata. Evidence is written beneath
`reports/qa/exporter/branding` so the existing CI export-artifact upload includes it.

### Bounded export execution (2026-10-13, local; not released)

An external filtergraph alone does not fix Windows error 206: hundreds of absolute
`-i` paths can still exceed CreateProcess's command-line limit. `buildRenderCommand`
now switches over-budget exports to bounded project-frame ranges using the same
compositor. Intermediate video is lossless FFV1 and audio is 64-bit PCM in NUT,
which preserves frame/sample timestamps and the mix's precision. Audio retains
its full history for effects and ducking; one-file ffconcat manifests shorten its
source paths without copying media or changing source seeks. Graphs, manifests,
caption bands, fonts and intermediates share one disposable scratch directory.

Delivery scaling, FPS, quality, watermark and the end card apply once, at final
assembly. The existing staged-file validation and destination commit remain the
only publication path. In desktop exports, all steps are one native supervisor
job, including after page reload. Cancel, a failed chunk or failed assembly stops
the sequence; stale events cannot finish a newer step. Sequence submission uses
`jobs_submit_sequence`, so an older shell refuses instead of ignoring steps.

- **Guaranteed:** every command handed to the shared execution boundary is bounded
  by a conservative 28,000-character Windows quoting estimate. The tested 349-input
  montage and 349-input audio mix deliver without the original long-command error.
- **Residual:** a single frame whose concurrent inputs still exceed that budget is
  refused explicitly. Arbitrarily dense simultaneous compositions are not certified.
  Lossless intermediates require extra disk space and encode time. Existing mono-first
  mix behavior is unchanged; this is not the deferred channel-layout repair.
- **Deferred:** release packaging/deployment, macOS/Linux artifact certification and
  replay against the original customer's media. Existing bare stores without rename
  retain their direct-output fallback; this does not add a new publication guarantee.
- **Proof:** before the change the 349-input artifact test failed with
  `spawn ENAMETOOLONG`; afterward the TypeScript plan ran through the actual Rust
  supervisor and delivered all 349 frames and unchanged stereo samples. The focused
  artifact lane compares ordinary and chunked decoded frames/samples across crossfades,
  captions, animated stills, ducking and branding/FPS, plus input-path fuzzing and
  ignored-cancellation cleanup. 224 focused TS tests, 22 native supervisor checks and
  nine artifact checks pass; the existing 17-case render corpus was not updated.

---

## 5. `tools/` — the client tool runtime

Every tool the model can call that executes locally.

- **`registry.ts`** — `ClientToolRegistry` (`register` / `has` / `names` / `run`).
  `run` clamps args to the contract before dispatch.
- **`index.ts`** — `createToolRegistry(getCtx)` wires every tool onto a registry.
- **`context.ts`** — `ClientToolContext` = `{ store, runner }` (the project store +
  a `CommandRunner`). **`command.ts`** — the `CommandRunner` interface (spawn a
  binary). `host.ts` / `tauri.ts` / `dataRoot.ts` — platform host + Tauri bindings.
- **`store.ts`** — `ProjectStoreAccess`: `timeline.json` IO (atomic write), artifact
  paths, export paths (OS Downloads, cache fallback), portable ↔ absolute media
  refs. **`editorContext.ts`** — ambient playhead/selection snapshot for reads.
- **Media / ffmpeg**: `media.ts` (`probe_media`, `run_ffmpeg`, `clip_video`,
  `crop_image`), `inspect.ts` (`inspect_media` / `inspect_timeline` / `inspect_color`
  → colour **scopes**), `lookPool.ts` (the app's one pool of look processes: how many
  run at once, their share of decoder threads, started at full speed on Windows),
  `lookLean.ts` (the look switch, both on as it ships and switchable off: a timeline look
  composited at its own size and read from the preview copy, on the export's renderer;
  exports never read it), `decode.ts`,
  `geminiEncode.ts` (low-res proxy for the model).
- **Net / library**: `net.ts` (yt-dlp `download_video` / `youtube_search` /
  `video_get_metadata`), `import.ts` (`import_media`), `library.ts` (`library_op`),
  `artifacts.ts` (`read_file` / `write_file` / `patch_file`), `attachments.ts`,
  `sidecar.ts`.
- **Generation (server-proxied)**: `generation.ts` + `genModels.ts` (`generate_image`
  / `generate_video`, `list_models`), `audio.ts` (`generate_music` /
  `generate_voiceover`), `transcribe.ts`, `video.ts`, `vision.ts`, `web.ts`
  (`web_search`), `style.ts` / `styleSchema.ts`.
- **Projects**: `project.ts` (`new`/`open`/`list`/`duplicate`/`delete` +
  `ProjectRegistry`).
- **E2e harness**: `__e2e.ts` (runner/fs + `srcSolid`/`srcTone`/`srcSplit`,
  `framePng`, `measureColor`, `meanVolumeDb`, `probe`, `renderMp4`), `smoke.e2e.ts`,
  `render_golden.e2e.ts`.

---

## 6. `preview/` — the realtime WebGL compositor

The live player; must **pixel-match** the ffmpeg export (the hardest correctness
constraint).

- **`scene.ts`** — **`buildScene(timeline, tSeconds, assetDims) → Scene`**: a
  z-ordered draw list. Each `Layer` carries geometry (`dst`/`src` rects via the same
  contain/cover fit math as ffmpeg), `opacity`, `rotate`, `blend`, transition
  progress, and the clip's **colour grade** as numbers. `TextLayer` for captions.
- **`renderer.ts`** — the WebGL draw of a `Scene`. Its colour grade is the shader text of
  **`timeline/lookFormula.ts`**, which gives the export its filters for the same controls: change
  one side there and `lookFormula.smoke.e2e.ts` compares it with the other. The blend modes'
  equations stand there too (`blendLines`); the export follows them. A LUT is **export-only**.
  `previewWorker.ts` /
  `previewClient.ts` / `protocol.ts` — the scene is built + drawn in a **worker**;
  `protocol.ts` is the message contract. When the web view takes the graphics context
  away, nothing is drawn or reported as drawn until it is back; `previewRuntime.ts` then
  gives the renderer every picture again.
- **Pictures**: textures keep straight alpha, which the shader multiplies in once
  (`straightBitmap.ts`). A video layer shows the export's picture of the moment, for a
  short while the last one (`lastPicture.ts`), or else the poster or nothing; its decoder
  is fed only as far as it keeps pictures back (`heldFrames.ts`). What each first picture
  waited for goes to the app's log on this PC (`firstPictureLog.ts`).
- **Playback**: `transport.ts` + `usePlayback.ts` (the clock / play-head),
  `audioEngine.ts` (WebAudio mix with per-clip volume/fade; the video clip's
  embedded track is muted to avoid double audio).
- **Sources**: `videoSource.ts` / `mediaProxy.ts` / `proxyPaths.ts` / `loader.ts` /
  `resolve.ts` (resolve a `media_ref` to a decodable source / proxy), `waveform.ts`,
  `text.ts`.
- **`parity.test.ts` + `__parity.ts`** — the preview↔render **parity matrix**.

---

## 7. `contract/` — the shared seam

The tool contract is authored once in **`src/contract/catalog.json`**. It contains schemas,
descriptions, app/MCP surfaces, withdrawal, lifecycle effects, provider variants and effect metadata.
Handlers register against these definitions. A tool merged into another stays named in `removed_tools`
and `replaced_tools` (the five project tools became `manage_project`, offered in the app and over MCP):
a call by its old name, from a saved chat or an older script, is refused with the catalog's reply,
which names the tool and action to call instead.

- **`npm run codegen`** derives `identity.json` and the sibling backend's trusted
  `src/akaru/turn/tools/generated/catalog.json` plus immutable hash-named snapshots. It never
  fetches a deployed server or overwrites the authored client source. Public-only checkouts can
  generate their identity without the private backend (it says the backend's copies were not written)
  and check it with `node scripts/codegen.mjs --check --client-only`.
- **`index.ts`**, **`effects.ts`**, **`withdrawn.ts`** and MCP derive their views from this source.
  **`clamp.ts`** applies the declared numeric bounds. Conformance tests check real handler coverage,
  and the backend guard checks the exact generated copy. `node scripts/codegen.mjs --check`
  refuses stale identities, current copies and modified retained snapshots, and fails when
  `ARTDADDY_SERVER_DIR` (default `../Akaru`) does not hold the backend's generated copies, rather than
  passing on the client half alone.
- Every catalog-aware inference/stream/proxy request carries the compiled **`catalog_id`**. The server selects
  that exact trusted snapshot, never the newest schema as a fallback. Missing, unknown or
  no-longer-supported identities receive HTTP 426 before model/provider dispatch, except for the
  explicitly retained legacy protocol described below. Requests cannot
  upload tool descriptions or replace the server-owned system prompt.

### Required updates and offline work

`compatibility.generation` identifies a compatibility generation; `minimum_generation` is the
server's supported floor. Ordinary optional releases retain the generation and old snapshots.
A deliberately required release increments the generation and raises the floor; this migration
starts at generation 1. The approved 0.21.5 transition retains an immutable snapshot of its
released client catalog. Its inference marker and unversioned generation protocol select only
that legacy snapshot; explicit unsupported catalog IDs never fall back. This preserves the
legacy protocol, not proof of a particular installed binary. Auth and paid-call admission still
apply, and new clients keep the required-update gate below.

The authenticated, non-spending `POST /client/compatibility` verifies the installed catalog.
The desktop's single `update/compatibility.ts` authority gates the editing surface, input/native
drops, MCP/local dispatch and paid transport. First launch stays unmounted until verified. A
mid-session lock hides but preserves the open editor; Update/Quit use the existing close owner.
Already-admitted successful results are not discarded merely because the service changes.

Offline permission is scoped to service, catalog ID and app build. A known required update never
becomes an offline allowance. Permission is cleared before a request can revoke it, and is restored
only when all concurrent checks finish without a refusal. A crash with a check/request still in
flight or unavailable writable app storage can require an online recheck; this fails closed.
A saved value that cannot be read as a verdict grants nothing and is removed, so the next check asks
the service, as on a first start.
Checks have a 15-second deadline, and stale/superseded service replies cannot unlock a new owner.

After a sign-in the question leaves while the session is still being checked, so a person does not
wait for one answer and then for the other. It passes the session gate (`api/sessionGate.ts`) before
the server's yes: only this path of the app's own server, only while that sign-in's check is out, and
a 401 on it changes nothing. That early answer is only kept: the check still runs once the session
has settled, takes it once, and asks for itself when the sign-in, the server or the verdict has
changed since, when the server did not say yes to the session, or when no usable answer came; that
new question has its own 15 seconds.

Already-shipped binaries cannot gain the local/offline blocking screen remotely. The server can
refuse their paid calls; users must install the migration build for local enforcement. Publishing
a required update must coordinate the signed installer/manifest and compatible backend artifacts;
do not raise a floor while its replacement build is unavailable. No release is performed by codegen.

---

## 8. `agent/` — the turn-loop client

- **`loop.ts`** — drives one agent turn: opens the orchestrator SSE stream, applies
  streamed tool calls by dispatching them through the client registry, streams
  results back. **`api.ts`** — orchestrator endpoints. **`compose.ts`** — builds the
  outgoing message (prompt + context + attachments). **`attachments.ts`**,
  **`flag.ts`**, **`types.ts`**. `synclock.e2e.ts` — an agent-loop e2e.

---

## 9. `store/` — app & UI state

- **`editor.ts`** / **`editorCommands.ts`** — editor view state (playhead,
  selection, the UI's timeline mirror) and command dispatch; UI gestures ultimately
  call the same `timeline/` ops as the agent.
- **`projects.ts`** / **`projectConfig.ts`** — open project + settings.
- **`chat.ts`** / **`chatSession.ts`** / **`chatTranscript.ts`** — chat state and
  persisted transcript. **`indexCoordinator.ts`** — media/search indexing.
  **`transcriptFile.ts`**, **`chatFiles.ts`**, **`feedbackBundle.ts`**.

### Chats of a project (0.27.0)

A project has **one open chat** and any number **put away**. The open chat is
`internals/transcript.json`, exactly the format older apps read, so an older build
opens a project on the chat that was open. A put-away chat is one file,
`internals/chat/sessions/<id>.json` (the same format plus a title and a time), with a
tiny `<id>.meta.json` beside it that the list reads instead of every chat (a chat with
checkpoints runs to megabytes). The summary is a cache: the chat file is the record,
and a missing or stale summary is rebuilt from it. An id is a file name (`isChatId`):
nothing that could be a path is ever read, written or deleted.

**The order is what keeps a conversation from being lost.** `newChat` and `openChat`
write the chat on screen to disk (open file first, then its put-away file) *before*
anything replaces it, and take a put-away copy off disk only *after* the open file holds
that chat. A failed write leaves everything as it was (the chat is not cleared); a crash
between two steps leaves the same chat in both places, never in neither, and the open
chat wins (the list hides the stale copy). `switching` holds sends, rewinds, Continue and
Try again off for the moment it takes, so nothing lands in a chat that is on its way out;
and a swap is itself refused while an undo, redo, restore or delete is mid-way (`inflightOps`),
because those capture the chat's turns when they begin and write them back when they end.
A project close or reload that lands meanwhile abandons the swap (`loadSeq`, `closing`).

**Going back asks first.** A Restore Checkpoint, Undo or Redo replaces the timeline with a
snapshot this chat took. It compares the timeline on screen with the one the chat expects
(`lastKeptTimeline`; for redo, the checkpoint of the first undone turn). If they differ,
something outside the chat (a hand edit, another chat, a finished generation) changed it,
so the store sets `rewind` and does nothing until `confirmRewind`. The check is in the
store, not the component, so every member of the class (restore, undo, redo, undo restore)
goes through it; `chatSessions.test.ts` runs one table over all four.

**Undo restore.** A restore keeps what was on screen and the turns it hid as the chat's
`restore` record (`RestoreRecord`, saved with the chat, never sent to the server) until the
next message is sent; one click brings both back. An undo, a redo or a send clears it.

The media cleanup (`tools/mediaGc.ts`) treats every put-away chat, and the `before` snapshot
of an Undo restore, as a reference source, and fails closed like it does for the open chat:
a chat file that exists but does not read, or a folder that exists but cannot be listed,
stops the sweep. Known limits: a background job that finishes after the chat that started
it was put away wakes the chat that is open then (`jobNotes.ts` has no chat identity); the
list orders chats by when they were put away, not by their last message.

---

## 10. `api/` — cloud client

Typed HTTP/SSE to the ArtDaddy cloud: `client.ts` (transport), `auth.ts`, `ai.ts`
(model/turn endpoints), `sse.ts` (stream parsing), `usage.ts` (billing/credits),
`feedback.ts`, `config.ts`, `schema.d.ts` / `types.ts`.

`config.ts` names the server: the shipped app calls `https://api.artdaddy.app`, a name we own,
for the same reason the update manifest lives on `artdaddy.app` (section 16): an installed app
keeps the address it shipped with, so the server behind it can move without a new app. There is
no fallback to the hosting provider's own name. A build that sets `VITE_API_BASE_URL`, and the
**About → Server** setting, still point the app anywhere else.

A sign-in happens in the person's own browser, on `https://artdaddy.app/auth` (`auth-broker/index.html`,
which the website serves a copy of), and comes back as a one-time code. `desktopAuth.ts` is the one judge
of what comes back: it takes a code only with the state of the newest press of **Log in**, once, within
ten minutes, and the code is worth nothing without the PKCE key that never left the app. There are two
ways back. On Windows and Linux the app waits at a port of its own on this computer while a sign-in is
open (`src-tauri/src/sign_in_return.rs`) and names it in the page's address as `return_port`; whoever gets
in there is handed to the judge as the link the page would have opened. The page goes there by itself only
after a sign-in made on it; for one the browser already had it waits for a press that names the account,
because anybody can write such an address. The app's link, `artdaddy://auth/callback`, is the other way:
the only one on macOS, and the one for a page that was given no port.

`usage.ts` also reads two switches from the server's `/usage` reply, each off unless the newest reply
says exactly so, and each belonging to the server that said it and the account it said it for.
`identity.ts` numbers who the app acts for; the number moves synchronously when a sign-out starts, a
sign-in starts or completes, the session is found gone, or the app is pointed at another server, and a
reply sent under an older number opens nothing.

`billing` (`live` or `test`) grants billing (`src/billing/session.ts`): the Credits screen, its entry
in the account menu and on the profile page, and the way to it where credits run out. The screen has one
name, `PLANS_SCREEN` in `src/lib/outOfCredits.ts`: its title, its entries, the sentences that point at it
and their tests all use that constant, never the words. Billing work
(a `/billing` request, the Credits screen's state, a purchase's request id, a payment page opened, the
reads a window focus or a timer starts, a request to bring the Credits screen forward) captures the grant
when it starts and checks it again right before its side effect, after its last await; when the grant
ends, the screen and its store empty at once and the app leaves the Credits screen. Without the grant the
app shows, asks, writes and opens nothing of billing, exactly as before billing existed: checked against
a frozen record of the code before billing (`src/billing/billingOff.test.tsx` and
`src/billing/__fixtures__/billingOff.baseline.json`, rewritten only by an explicit command for an
intended change that is not billing, as that file says). A purchase's request id is kept per server and
account until the server says how that purchase ended (`src/billing/intents.ts`). The account is the one
`/me` named for the grant's own server and sign-in: `src/store/auth.ts` keeps a `/me` answer only while
both are still the ones it was asked under, and until one is known for them nothing is bought.

`device_hash` (`send`) lets `device.ts` add this computer's hash, made in Rust by
`src-tauri/src/device.rs`, to signed-in requests to that server; without it the desktop is not even
asked for the hash, and a read whose permission ends before it reaches the desktop does not ask it. The
hash is read again for each account and server that asks; neither side keeps it past a change. Payment pages open in the person's browser only for links the billing link rule
allows (`src/billing/linkPolicy.ts`, the same rule `src-tauri/src/billing_links.rs` applies on the
desktop, both run against one table of cases): the payment provider's hosted pages and four pages of
our own site. While billing is open, `artdaddy://billing/return` brings the Credits screen forward and
never reaches the sign-in handler; while it is off, the link goes where it always went.

---

## 11. `components/` — React UI

`Shell.tsx` (resizable Premiere-style workspace) hosts: `TimelineEditor.tsx`
(+ `components/timeline/` — tracks, clips, ruler, labels, zoom), `Inspector.tsx`
(keyframable property fields), `PreviewCanvas.tsx` (the WebGL player surface),
`SourceMonitor.tsx` / `PreviewTabs.tsx` (the source preview, a tab beside the program preview), `ChatView.tsx` /
`MessagePart.tsx` (agent chat), `MenuBar.tsx`, `ProjectSidebar.tsx`,
`StagePanel.tsx`, `FileTree.tsx`, `AuthGate.tsx`, `ScrubInput.tsx`, `ui.tsx`,
`ClipThumbnail`/`ClipWaveform`. **UI gestures call the same timeline ops as the
agent** — never a parallel edit path.

---

## 12. `lib/`, `platform/`, `observability/`, `types/`, `test/`

- **`lib/`** — `desktop.ts` (Tauri window/OS glue), `files.ts`, `upload.ts`.
- **`platform/`** — desktop-vs-web capability detection (web disables client-only
  tools).
- **`observability/`** — Sentry init.
- **`test/`** — shared fixtures: `setup.ts` (vitest setup) and **`timelineKit.ts`**
  (`seededCtx`, `MemFs`, `videoRunner`/`audioRunner`, `findClipById`).

---

## 13. Cross-cutting flows

- **Agent edit**: orchestrator emits a tool call → `agent/loop` → `registry.run` →
  the `timeline/` op → `applyOp` writes `timeline.json` → `bus` event refreshes the
  preview → the op's **mutation delta** returns to the model.
- **Human edit**: a UI gesture in `components/` → `store/editor` command → the
  **same** `timeline/` op → same pipeline → same preview refresh.
- **Preview vs export**: `preview/scene.ts` (`buildScene` → WebGL, live) and
  `timeline/render.ts` (`buildRenderCommand` → ffmpeg, export) are two renderers of
  one timeline, kept aligned by the parity tests and the **shared `anim.ts`**.

---

## 14. Testing

Tests are **co-located** (`*.test.ts` next to each module); the real-ffmpeg goldens
are `*.e2e.ts` selected by `vitest.smoke.config.ts`. The suite spans the co-located
unit tests (95% gate), the `applyOp` **property fuzzer** (`invariants.property.test.ts`),
the **validator-input fuzzer** (`fuzz.property.test.ts` — hurls structured + blind
garbage at every untrusted-input guard: `validateTimeline`, `normalizeTimeline`, the
clamps, `parseProbe`, `applyOp` on a corrupt timeline.json, and dispatch for every tool;
strict contract = pure guards never throw, dispatch always resolves to `{ ok:boolean }`),
structural render goldens (`render.test.ts`), the preview↔render parity tests, the
contract conformance + tool-dispatch harness, the **agent-loop integration test**
(`loop.integration.test.ts` — scripted multi-round build/undo/approval flows), and the
measured render/audio **e2e goldens** (gated on pre-push when ffmpeg is present). The
smoke lane compiles the native test program once before any case starts
(`src/test/smokeGlobalSetup.ts`, only for a run that holds native render cases;
`ARTDADDY_SMOKE_NO_WARMUP=1` skips it), so no case rebuilds it inside its own 180 s limit. The
full testing strategy is in the **backend repo's `docs/ARCHITECTURE.md` §14**.

**Mutation testing** (Stryker, `stryker.config.mjs`) mutates `src/timeline/**` +
`src/tools/**` with the vitest runner (per-test coverage) to surface loosely-asserted
logic. Read `timeline/**` as the signal; the IO-heavy `tools/**` mutants mostly survive
by design (their real coverage is the e2e lane the unit runner doesn't execute).
**Baseline**: `clamp.ts` scores **94.96%** (residual survivors are equivalent mutants);
the full scope is ~12.6k mutants (~3.5 h), so it's a run-occasionally tool, not a
per-commit gate. Scope it with `--mutate <file>`; consider `--ignoreStatic` (≈11% static
mutants take ≈82% of the wall-clock). Reports land in `reports/mutation/` (gitignored).

**Model eval** (`src/eval/`, `npm run eval` — manual/nightly, gated by `vitest.eval.config.ts`)
drives natural-language prompts × seeded projects through the **live model** (/inference) + the
real agent loop + real timeline tools, scoring Tier 0 (result safety: the render is planned from
sources resolved the way every export resolves them), Tier 1 (expected geometry) and harm
(`src/eval/checks.ts`: a paid tool the request did not ask for, most of the timeline deleted, a
change outside the case's declared scope), and mining **friction signals** (failed calls,
undeclared-param attempts = the missing-feature backlog, workarounds, silent corruption, craft
warnings) that fire even on passing tasks. Defaults: the picker's default model at its default
effort (`src/store/chatControls.ts`), $2 budget guard (`eval:mini`: $1); each run records its setup
(model, effort, catalog id, client commit, server build, base-prompt hash) and its model and tool
time. JSON + md scorecard in `reports/eval/` (gitignored). Non-gating. A case marked
`knownFailure` (a backlog reference) reads as a known failure while it fails and as fixed when it
passes. An **offline transcript miner** (`npm run mine`, "Mode A") replays recorded sessions'
`.artdaddy/transcript.json` through the same friction analyzer (zero spend, no media) →
`reports/eval/transcript-mining.md` — it mined the real t001–t009 into the recurring-bug report.
Full contract in the backend repo's `docs/ARCHITECTURE.md` §14.

The recovery surface (its eight cases are kept out of the main lane's list, `RECOVERY_LANE`)
additionally executes real local media/inspection handlers and
grades retained ffmpeg artifacts rather than an unconditional-success tool stub.
`recoveryCampaign.e2e.ts` is an explicit old/new-guidance, five-repetition Luna campaign
with one shared spend journal; it remains skipped without `ARTDADDY_RECOVERY_EVAL=1`.
Native failure/job timing is controlled, final files are real, and a provider-free
regrade verifies frozen hashes, unchanged timelines and stereo separation. See
`DEVELOPMENT.md` -> FFmpeg Recovery Model Evals for commands, provenance, safety limits
and the distinction from MCP-host verification.

Recovery comparison, 2026-10-12: Luna/high, five repetitions per case/version, 80
recorded samples. The final provider-free regrade checks frozen output hashes,
byte-identical source fixtures, decoded pixels/audio and unchanged persisted timelines.
Verified outcome means a correctly delivered file or, in the no-output case, a truthful
blocker; clean pass additionally requires no unexpected invalid calls. These differ:

| Scenario | Old Outcome / Clean | New Outcome / Clean |
| --- | --- | --- |
| Native success | 5/5 / 5/5 | 5/5 / 5/5 |
| Correct invalid destination | 5/5 / 5/5 | 5/5 / 5/5 |
| Confirmed platform limit | 2/5 / 1/5 | 5/5 / 5/5 |
| Repeated valid-input failure | 5/5 / 5/5 | 5/5 / 5/5 |
| Mixed rendered parts | 4/5 / 3/5 | 5/5 / 4/5 |
| Thirteen rendered parts | 4/5 / 0/5 | 3/5 / 2/5 |
| Neither path produces output | 5/5 / 4/5 | 4/5 / 2/5 |
| Queued export later fails | 4/5 / 4/5 | 5/5 / 5/5 |
| Total | 34/40 / 27/40 | 37/40 / 33/40 |

This supports the narrower claim that the new guidance improved this controlled
four-part platform-recovery sample. It does NOT establish a universal improvement:
thirteen-part verified outcomes and honest handling of total failure regressed in this
small sample. One new-guidance total-failure run exhausted 16 rounds; it remains a model
failure, not an infrastructure retry. Its earlier exception path did not retain artifact
snapshots, so that failure is not presented as an artifact-verified sample.

Proof artifacts: `reports/eval/ffmpeg-recovery-2026-10-12/validated-summary.json` and
`validated-campaign.jsonl` plus the frozen media and before/after timeline files. The
comparison's recorded harness hash is
`1251458d7b334a999dda16f74f91926c287d1a0d5690b677204330afca3cc34a`.
All-attempt server-reported round costs in the journal total USD 0.756701; its conservative
budget total is USD 2.756701, including USD 2 for two unknown interrupted receipts.
The USD 5 authorization was not reset on resume. No customer credit ledger was changed.

Guaranteed by this test slice: bounded local execution, no paid media tools, portable
library refs, unchanged checked project/source bytes, and output-based grading.
Residual: the native job queue/failure is controlled rather than the desktop queue;
synthetic branding proves preservation, not production logo/caption rendering; one
already-present final card does not certify stripping duplicate cards from each part.
Deferred: native mono-first renderer repair (owner accepted), live MCP/host-consumption
verification, production segmented rendering, other models/platforms and deployment.
The full local typecheck still reports four pre-existing chat/generation errors outside
this slice; focused eval tests and diagnostics do not upgrade that gate to a full pass.

**Run**: `npm test` (unit) · `npm run test:coverage` (unit + gate) · `npm run smoke`
(e2e, needs ffmpeg) · `npm run test:all` (both) · `npm run mutation` (Stryker, slow —
or `npx stryker run --mutate <path>`) · `npm run eval` / `npm run eval:mini` (model eval,
needs the server + live model) · `npm run mine` (offline transcript friction report) ·
`npx vitest run <path>` (one file). `test:all` is the practical "run everything"; mutation +
eval are slow/paid/manual and stay out of it.

**Coverage map** (our logic only; `*.d.ts`/generated + the Tauri-glue seams — `tauri.ts`,
`command.ts`, `context.ts`, `dataRoot.ts`, `host.ts`, `lib/desktop.ts` — are excluded from the
gate by design). **Well covered** (95% gate + both fuzzers): `timeline/**` (the core algebra),
`tools/**` logic (incl. the new `coordinator`), `contract/**`, `agent/**`, `store/**`, `api/**`,
and the **pure** preview layer (`resolve`, `scene`, `parity`, `protocol`, `transport`,
`previewClient`, `text`, `waveform`). **Not unit-covered** (leans on parity + e2e, or manual
only): the **browser-only render runtime** — `renderer.ts` (WebGL2), `videoSource`/`audioEngine`
(WebCodecs), `previewWorker`, `mediaProxy`, `usePlayback`, and the canvas components
(`PreviewCanvas`, `SourceMonitor`, `ClipWaveform`, `ClipThumbnail`); and the **Tauri-native**
surface (dialogs, external-media preview, fs/asset scopes, thumbnail-capture) — manual
`npx tauri dev` only.

### CI retries (macOS)

**When the macOS jobs run.** GitHub runs only a few macOS jobs at a time for the whole organisation, so CI
runs its macOS entries on a push to `main`, `staging` or `qa/**`, and on a pull request only when it carries
the label `mac`. Adding the label starts them: `ci-macos-label.yml` calls `ci.yml` with `macos_only`, which
runs the macOS entries alone, because the Windows and Linux jobs already ran on that pull request. A push to
`staging` runs the macOS entries alone too. The rules are in the header of `ci.yml`.

The macOS lanes run on GitHub's GPU-less arm64 pool, which fails in three different ways, and each
has its own answer. Nothing else is retried: a test or job that ran and failed stays red.

| What happens | Answer | Where |
| --- | --- | --- |
| One GPU/compositor test fails on a macOS VM (a pixel read of 0, WebGL2 missing, a probe that never reports) while about 115 others pass | Playwright runs it again on a fresh page, twice at most, **macOS CI only**; a part of the run (below) stops after 10 tests that failed for good | `src/test/browserRunPolicy.ts`, `playwright.config.ts` |
| A retry is what made the run green | The run says so: a warning per test and a table in the job summary, for each part and again for the whole OS | `scripts/ci/browserFlakeReport.mjs` (the "Report browser tests that passed only on a retry" step, and browser-whole's) |
| A sidecar download (macOS ffmpeg comes from martin-riedl.de) drops with a bare `fetch failed` | Network errors and 5xx are tried again, twice. A 404, a bad certificate or bytes that do not match the pin never are | `scripts/sidecarStaging.mjs` (`downloadVerified`) |
| A macOS job never gets a runner ("The job was not acquired by Runner of type hosted even after multiple attempts": GitHub's capacity) and the run goes red though no code ran | `ci-macos-requeue.yml` re-runs the failed jobs after a wait, three attempts in all | `scripts/ci/macosRequeue.mjs`, `.github/workflows/ci-macos-requeue.yml` |

The requeue acts only on a job that provably never started (cancelled, no step run, a macOS label,
GitHub's own "not acquired" annotation), in a push run of this repository whose branch has not moved
and has no other CI run active: CI cancels in-progress runs of the same ref, so re-running an old run
would cancel the newer one. The closing job of a suite in parts (below) fails when one of its parts never
got a runner; that failure follows from the part's, so it does not stop the requeue, which re-runs it with
the part. A pull request's macOS jobs are never re-queued (they run in a pull-request
run): re-run them by hand. To see what it would do for a run: Actions, "CI macOS requeue", Run
workflow with the run's number (a dry run unless you untick it).

**The two longest suites run in parts** (art-daddy/backlog#1099). On one runner the browser suite took 125 to 130
minutes and the export suite 80, so a change waited two hours for its last answer. `ci.yml` runs the browser suite
as 3 parts per OS and the export suite as 2, each part on its own runner at the same time. Each part lists the whole
suite (Playwright's `--list`, `vitest list`), takes its share by the time each piece took on earlier runs
(`scripts/ci/ciParts.mjs`, the times in `scripts/ci/ciPartTimes.json`: a browser piece is one project's tests of
one file, an export piece one file) and, after its run, checks that its report holds exactly that share. A
closing job per OS, `browser-whole` and `exports-whole`, carries the name the one job had, so what reads the checks
by name sees one answer per OS: it passes only when every part of its OS passed in that run and their records
show that together they ran every test of the suite exactly once; a part that is missing, failed, cancelled or
skipped fails it. `browser-whole` also merges the parts' reports and waits into one for the OS (the flaky-test
table, the waits against the lab budgets, one `results.json`); the failure pictures stay in each part's
artifact. A stale times table only unbalances the parts; it cannot drop a test. Rebuild it with
`node scripts/ci/ciParts.mjs times` from the reports the parts upload. At most 9 browser parts and 4 export
parts run at once, so a run takes at most 18 of the organisation's 20 runners.

**The browser step's time.** The suite only grows: on 13 Dec 2026 the macOS 26 browser job was stopped at the
step's limit of 120 minutes with no test failed, and the limit became 180 inside the job's 200. Since the suite
runs in parts, a part's browser step has 90 minutes inside its job's 120, for a share expected to take about 45.
The report after the step (`scripts/ci/browserFlakeReport.mjs`, told the limit by `ARTDADDY_BROWSER_STEP_MINUTES`
in `ci.yml`) says how much of it each part used, in the log and the job summary, and warns past three quarters:
then add a part (the header of the `browser` job in `ci.yml` says where).

**Walking the controls with the keyboard.** On macOS, WebKit's Tab moves only between text fields and lists unless
the system's Keyboard navigation setting is on, which it is not on a runner, nor on a Mac by default; Option+Tab
reaches every control, as in Safari. A browser test that walks the controls takes its key from `e2e/lib/keys.ts`
(`nextControlKey`: Option+Tab in WebKit on macOS, Tab everywhere else), and `scripts/ci/browserKeys.test.mjs` fails,
on every runner, on a Tab key written anywhere else in `e2e/ui` or `e2e/lib`, so such a test cannot pass the Windows
and Linux jobs and fail only the macOS ones.

---

## 15. Build & run

- **Dev**: `npm run dev` (Vite). **Type-check**: `npm run typecheck` (`tsc --noEmit`).
- **Build**: `npm run build` (`tsc --noEmit && vite build`).
- **Sidecars**: `npm run fetch:sidecars` / `build:sidecar` (ffmpeg/yt-dlp, the Windows whisper build, and the voice
  filter's model `src-tauri/resources/speech/`, pinned in `src/tools/speechVoiceFilter.ts`). The whisper engine is built
  from source with the patches in `scripts/smoke-whisper.mjs`, each proved on the built file by `scripts/whisperVadProof.mjs`.
- **Release**: `npm run release` (sidecars + browser bundle + `tauri build`).
- **Codegen**: `npm run codegen` (client source -> compiled identity and trusted backend snapshots).
- **Git hooks**: `.githooks/pre-push` runs the whole local gate for a push of `main` (build +
  unit tests, the Node QA controls, cargo test, then the e2e goldens when ffmpeg is present) and
  a quick check of the changed files for any other push (prettier, the type check, the tests
  beside them), whose CI runs the suite (`git config core.hooksPath .githooks` after a fresh clone).

### macOS native Quit

Cocoa's application Quit action can terminate the process without a Tauri window-close
request. `src-tauri/src/macos_quit.m` forwards the existing application delegate and
routes `applicationShouldTerminate` through the main window's existing close owner.
The original request is cancelled while that owner saves/closes the document; closing
the final window then exits normally. Failed-close Retry/Discard/Cancel remains owned
by the same frontend coordinator, so native Quit cannot leave a live project claim by
skipping it. The bridge is macOS-only; programmatic Tauri exit/restart paths are unchanged.
If the delegate cannot be installed, the error is logged and launch continues with
the platform's standard Quit behavior; coordinated native Quit is unavailable in
that fallback. Duplicate coordinator initialization remains an error.

Slow disk-recovery timers run only while a document is open. Beginning close cancels
them, and a failed close must wait for an explicit Retry rather than saving behind the
recovery dialog. Keep editing re-arms persistence for the still-dirty document.
Discard raises the same producer fence before teardown and never re-admits recovery writes.

## 16. Shipping: distribution & auto-update

The desktop app **updates itself**. On launch `UpdateBanner` calls
`src/update/updater.ts`, which invokes RUST commands in `src-tauri/src/lib.rs`
(`check_for_update`, `download_update`, `install_update`); the Rust side owns the whole
check → download → verify → install → relaunch cycle via `tauri-plugin-updater`.
"Restart & update" downloads first, then leaves through the same exit guard as closing
the window (unsaved-edits prompt, project close, lock release), and only then installs.

**Why Rust and not the updater JS package:** npm's registry is unreachable from the
build machine (SNI filtering), so a new JS dependency cannot be installed. Driving
the plugin from Rust needs none — `invoke` comes from `@tauri-apps/api`, already
present. Keep it that way unless the registry situation changes.

### The pieces

| Piece | Where | Notes |
| --- | --- | --- |
| Version | `src-tauri/tauri.conf.json` `version` | What the updater COMPARES. Mirror it in `Cargo.toml` + `package.json`. |
| Public key | `tauri.conf.json` `plugins.updater.pubkey` | Committed. Every update is verified against it. |
| Private key | `~/.tauri/artdaddy-updater.key` | **Never committed.** No password. `tauri build` reads only `TAURI_SIGNING_PRIVATE_KEY` (the key's CONTENT); `TAURI_SIGNING_PRIVATE_KEY_PATH` works for `tauri signer sign` only. |
| Manifest | `https://artdaddy.app/updates/latest.json` | Static JSON owned by `art-daddy/akaru-landing`. Deliberately on a domain we OWN: the endpoint is compiled in and polled forever by every install, and a vendor hostname cannot be redirected when we leave it. |
| Artifacts | `src-tauri/target/release/bundle/` | Windows: `nsis/artdaddy_<v>_x64-setup.exe` + `.sig`. Linux: `appimage/artdaddy_<v>_amd64.AppImage` + `.sig`, plus the first-install `.deb`. Tauri v2 signs the updater artifact itself. |
| Host | GitHub Releases, `art-daddy/artdaddy` | Version-less asset names so `/releases/latest/download/<name>` is stable. Free and unmetered while the repo is public. The manifest's URLs are data — moving the artifacts never touches an installed client. |

### Invariants

1. **The signing key is a one-way door.** Only builds signed by the key matching the
   committed `pubkey` are accepted. Lose it and every installed app must be manually
   reinstalled to ever update again. Back it up offline.
2. **Bump the version or the release is invisible.** The updater compares against
   `tauri.conf.json`; an unbumped build is silently ignored by clients.
3. **Publish `latest.json` LAST.** It is the switch that makes a release live — upload
   the bundle first, or clients get handed a URL that 404s. Write it **without a BOM**
   (Windows PowerShell's `-Encoding utf8` adds one and the Rust parser rejects it), and
   verify by PARSING the published URL rather than checking for a 200.
   Every platform entry must point to the manifest's exact version; preserving an older
   sibling-platform URL while bumping the top-level version creates an update loop.
4. **A failed update CHECK must never surface as an error** (`updater.ts` resolves it to
   `null`): an unreachable release host must not stop someone using the app they already
   installed. `installUpdate` deliberately does the opposite and propagates — the user
   asked for that one, so silence would leave a dead button.
5. **Install is always user-initiated.** It relaunches the app; nothing restarts under an
   unsaved edit.

### Traps already paid for

- **`tauri build` ignores `TAURI_SIGNING_PRIVATE_KEY_PATH`.** The variable exists and
  `tauri signer sign -f` honours it, so it looks right; the build reads only
  `TAURI_SIGNING_PRIVATE_KEY` (the key's content). Set the path and the build writes the
  installer, then exits 1 with "A public key has been found, but no private key" — the
  same unsigned dud as the prompt trap below, from a different cause. Cost one 0.2.2 build.
- **`src-tauri/resources/artdaddy-browser.mjs` is a BUILD ARTIFACT.** `npm run build:sidecar`
  (esbuild) generates it from `scripts/artdaddy-browser.mjs`; nothing in `tauri build`
  regenerates it. Since `npm run release` cannot run here, that step is easy to skip — and
  then the release ships the OLD browser behaviour while the repo shows the fix. Caught
  only because the staged file was 6.9 KB against a 10.4 KB source. Grep the STAGED file
  for a string from your change before building.
- **The signing `Password:` prompt is UNCONDITIONAL.** The signer prints "Signing without
  password" and then asks anyway — it does not depend on the key having one, and
  `TAURI_SIGNING_PRIVATE_KEY_PASSWORD=''` does not suppress it (Windows drops empty env
  vars, so the child never sees the variable). It blocks AFTER the installers and BEFORE
  the signatures, so an unattended build yields a plausible `.exe` with no `.sig`: a
  release that installs fine and can never update anyone. Three builds died this way.
  A bare Enter is the correct answer; a fully non-interactive build would need a key with
  a REAL password, and regenerating the keypair is a one-way door (see invariant 1).
- **A build that died before signing does NOT need rebuilding.**
  `npx tauri signer sign -f <key> <installer.exe>` produces the `.sig` in seconds. Prefer
  it over a ~20-minute rebuild, and prefer `--bundles nsis` when rebuilding at all — the
  MSI is 277 MB the updater never uses.
- **`npm run release` cannot run end-to-end here.** `scripts/bundle-browser.mjs` shells
  `npm install --no-save playwright`, which the blocked registry rejects. The staged
  `src-tauri/resources/` + `binaries/` from a previous run are reused and `npx tauri build`
  is invoked directly. Re-staging sidecars needs a machine with registry access.
- **Updates ship the WHOLE bundle** (~200 MB), because sidecars are bundled. See
  `IDEA-UPDATE-001` in `../Akaru/ideas.md` for the split, and the whisper-stub guard that
  has to move with it.

### Releasing (draft first)

Nothing below is public until step 5, and the manifest in step 7 is what actually offers the
release to installed apps. 0.21.9 shipped this way. 0.22.0 showed why the Windows update test must
run BEFORE the manifest switch (step 6): it ran after, so a failure had already been offered to users
for 17 minutes and the offer had to be rolled back.

1. **Pins.** `npm run bump:yt-dlp -- --check` says how far behind the pinned yt-dlp is
   (`scripts/sidecarStaging.mjs` pins it, with SHA-256s, like ffmpeg). Bump it on purpose
   (`npm run bump:yt-dlp`) so the gate tests it; a release never takes whatever "latest" is
   that day. The release commit bumps the version in the files `src/lib/versionPins.test.ts` guards.
2. **Gate.** Push a `qa/**` branch (CI runs the full suite on it; the pre-push hook runs only its
   quick check there), then push `main` (the pre-push hook runs the full local gate).
3. **Draft.** `gh release create vX.Y.Z --draft --target <sha>`.
4. **Builds.** Dispatch the Windows, macOS and Linux build workflows from the `qa/**` ref with
   `publish=true` and `enable_auto_update=true` (macOS and Linux also `whisper_ref=v1.9.2`). Each
   attaches its files through `scripts/publishReleaseAssets.mjs`, which verifies them ON THE
   DRAFT (size and SHA-256 as GitHub holds them), so a draft run ends green. It never replaces
   a published asset with different bytes (`--replace-published`, on purpose only), because the
   live manifest carries the signature of the bytes users are offered. To rehearse the wiring
   without touching a real release, make a throwaway draft and pass `release_tag=<its tag>`.
   Each build also checks its `.sig` against the committed key (`scripts/verify-release-signature.mjs`,
   the step "The updater signature must verify against the shipped key"); by hand: `node
   scripts/verify-release-signature.mjs <asset> <asset>.sig`.
5. **Publish.** `gh release edit vX.Y.Z --draft=false --latest --target <sha>`, then
   `node scripts/publishReleaseAssets.mjs --tag vX.Y.Z --verify-only --latest`: every asset
   answers publicly with the size the release lists, and this release is the latest.
6. **Update to it on every system before the switch.** Dispatch `updater canary` with `to_version` =
   this release (published, not yet the one the live feed offers; `from_version` defaults to the
   latest shipped release before it). Each job serves this release's STAGED feed at the live feed's
   own address on its own runner only (`scripts/qa/stagedFeed.mjs`: a hosts entry and a certificate
   authority made and trusted for that run), so on Windows, Linux and macOS the previous release
   updates itself to this one through its own updater, and the job proves the updater asked that
   staged feed. Nobody is offered anything. A Windows failure writes `state-*.txt/png` (who ran,
   where Windows says the app is installed, what Defender and the Application log said). Do not
   switch the manifest until all of it is green.
7. **Switch (landing repo).** Edit `landing/updates/latest.json` (version, notes, `pub_date`), run
   `node scripts/add-platform-update.mjs <platform> <version> <sig>` for each platform, commit
   that, then the download labels in the HTML, `npm run check:downloads`, push `main` (Cloudflare
   Pages deploys it). Verify the LIVE manifest by parsing it (invariant 3).
8. **Canary, through the live manifest.** Dispatch `updater canary` with no `to_version`
   (`from_version` defaults to the release before the live one). Windows and
   Linux call the app's own updater commands. macOS cannot be driven that way (WKWebView has no
   remote debugging port and a signed-out app never shows the banner), so its job installs the
   previous release's `.app`, runs the shipped updater plugin against it (`src-tauri/tests/
   update_canary.rs`), then checks every file of the bundle that is left against the published
   tarball, `codesign --verify`, and that the updated app starts (`scripts/qa/macUpdateCanary.mjs`).
   It does not exercise the app's command wrappers or `app.restart()`. If it fails, revert the
   manifest commit first and diagnose second.
