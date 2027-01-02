// Clip placement tools (add_clips, insert_clips, add_text_clips): SCHEMA + argument validation +
// the async PREFLIGHT a rule may not do (resolve the path, ffprobe duration / has-audio), then a
// call into timeline/operations.ts. The probes run BEFORE the mutation lease is taken, so a rule
// stays sync and the lease is never held across I/O.
import { lengthArgs, lengthSeconds } from "../media/pictureLength";
import { importingMatch, type ImportingRow } from "../tools/importing";
import { stderrExcerpt, type CommandResult, type CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { isUnsafeAgentRef } from "../tools/store";
import {
  failedPlacementMessage,
  importingRefError,
  offlineRefMessage,
  pendingPlacementRefusal,
  type PendingStatus,
} from "../tools/refState";
import { prepareCanvas } from "./canvasAuto";
import { applyTimelineTransition, ctxApplyOp, loadTimeline } from "./engine";
import { OpError, timelineUnreadable } from "./errors";
import { canvasFps, toFrames } from "./frames";
import { placeableKind, type MediaKind, type MediaSpec } from "./helpers";
import {
  addTextClips,
  insertClips,
  placeClips,
  updateTextClips,
  type InsertSpec,
} from "./operations";

type Result = Record<string, unknown>;
type Args = Record<string, unknown>;
const NOT_READY: Result = { ok: false, error: "client tool runtime not ready" };
const present = (v: unknown): boolean => v !== undefined && v !== null;

/** Message for a probe that RAN but failed (ffprobe exited non-zero) — surfaced
 *  instead of silently assuming a default, so a broken probe can't quietly
 *  misclassify media (the audio-only-.mp4-treated-as-video / oversized-clip bug). */
function probeFail(what: string, source: string, r: CommandResult): string {
  const detail = stderrExcerpt(r.stderr || r.stdout || `exit ${r.code}`, 160);
  return `couldn't probe '${source}' for ${what} (ffprobe: ${detail})`;
}

interface Probe {
  /** Identity of the bytes the answer describes. */
  stamp: string;
  has: boolean;
}

/** Size of `source` right now, or null when the platform cannot say cheaply.
 *
 *  These caches used to be keyed by PATH alone and never invalidated, so an answer outlived the
 *  file it described. Importing links media IN PLACE, so replacing that file is normal use — and
 *  the render's "does this really have audio?" guard then read the stale `true` cached at
 *  placement, emitted `[N:a]` for a source with no audio stream, and ffmpeg refused the whole
 *  graph. Caught by exporting a real project, not by any unit test. Null means don't cache: a
 *  slower probe is always better than a wrong one. */
async function sourceStamp(ctx: ClientToolContext, source: string): Promise<string | null> {
  try {
    const size = await ctx.store.byteSize(source);
    return size === null ? null : String(size);
  } catch {
    return null;
  }
}

const hasAudioCache = new Map<string, Probe>();
/** Test hook: reset the has-audio probe cache. */
export function clearHasAudioCache(): void {
  hasAudioCache.clear();
}

/** True if `source` has an audio stream (cached against the file's current size). A probe FAILURE
 *  (ffprobe exits non-zero) is surfaced as an OpError, not silently assumed; only a runner that
 *  THROWS (ffprobe entirely unavailable) degrades to an optimistic "yes". */
export async function sourceHasAudio(ctx: ClientToolContext, source: string): Promise<boolean> {
  const stamp = await sourceStamp(ctx, source);
  const cached = stamp === null ? undefined : hasAudioCache.get(source);
  if (cached && cached.stamp === stamp) return cached.has;
  let has: boolean;
  try {
    const r = await ctx.runner.run("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "a",
      "-show_entries",
      "stream=index",
      "-of",
      "csv=p=0",
      source,
    ]);
    if (r.code !== 0) throw new OpError(probeFail("audio streams", source, r));
    has = Boolean(r.stdout.trim());
  } catch (e) {
    if (e instanceof OpError) throw e;
    has = true; // ffprobe unavailable (threw) -> assume audio (graceful)
  }
  if (stamp !== null) hasAudioCache.set(source, { stamp, has });
  return has;
}

const hasVideoCache = new Map<string, Probe>();
/** Test hook: reset the has-video probe cache. */
export function clearHasVideoCache(): void {
  hasVideoCache.clear();
}

/** True if `source` has a VIDEO stream (cached against the file's current size). A probe FAILURE
 *  (ffprobe exits non-zero) is surfaced as an OpError; only a runner that THROWS (ffprobe
 *  entirely unavailable) degrades to "yes" so an unprobeable container still behaves like the
 *  video its extension implies. */
export async function sourceHasVideo(ctx: ClientToolContext, source: string): Promise<boolean> {
  const stamp = await sourceStamp(ctx, source);
  const cached = stamp === null ? undefined : hasVideoCache.get(source);
  if (cached && cached.stamp === stamp) return cached.has;
  let has: boolean;
  try {
    const r = await ctx.runner.run("ffprobe", [
      "-v",
      "error",
      "-select_streams",
      "v",
      "-show_entries",
      "stream=index",
      "-of",
      "csv=p=0",
      source,
    ]);
    if (r.code !== 0) throw new OpError(probeFail("video streams", source, r));
    has = Boolean(r.stdout.trim());
  } catch (e) {
    if (e instanceof OpError) throw e;
    has = true; // ffprobe unavailable (threw) -> trust the extension (graceful)
  }
  if (stamp !== null) hasVideoCache.set(source, { stamp, has });
  return has;
}

const durationCache = new Map<string, number>();
/** Test hook: reset the source-duration probe cache. */
export function clearDurationCache(): void {
  durationCache.clear();
}

/** Source media duration in seconds (cached). A probe FAILURE (ffprobe exits
 *  non-zero) is surfaced as an OpError; a runner that THROWS, a file with no duration, or a single
 *  picture (media/pictureLength.ts) yields 0 (callers apply a still default).
 *  `fresh` reads the file as it is now and leaves the cache as it was, and `signal` stops the
 *  read: for the transcription queue, which keys what it measured by the file's size and time
 *  written (art-daddy/backlog#1081). A caller that passes neither gets what it always got. */
export async function sourceDurationSeconds(
  runner: CommandRunner,
  source: string,
  opts?: { fresh?: boolean; signal?: AbortSignal },
): Promise<number> {
  const fresh = opts?.fresh === true;
  const cached = fresh ? undefined : durationCache.get(source);
  if (cached !== undefined) return cached;
  let dur = 0;
  try {
    const args = lengthArgs(source);
    const r = await (opts?.signal
      ? runner.run("ffprobe", args, opts.signal)
      : runner.run("ffprobe", args));
    if (r.code !== 0) throw new OpError(probeFail("duration", source, r));
    dur = lengthSeconds(source, r.stdout);
  } catch (e) {
    if (e instanceof OpError) throw e;
    dur = 0; // ffprobe unavailable (threw) -> 0 (still-default / graceful)
  }
  if (!fresh) durationCache.set(source, dur);
  return dur;
}

/** [startSeconds, endSeconds] -> [source_in_frames, source_out_frames]. */
function sourceSpanFrames(span: unknown, fps: number): [number, number] {
  if (!Array.isArray(span) || span.length !== 2)
    throw new OpError("source_span must be [startSeconds, endSeconds]");
  const s0 = Number(span[0]);
  const s1 = Number(span[1]);
  if (!Number.isFinite(s0) || !Number.isFinite(s1))
    throw new OpError("source_span values must be numbers (seconds)");
  if (s0 < 0 || s1 <= s0)
    throw new OpError(`source_span must have 0 <= start < end (got ${JSON.stringify(span)})`);
  return [Math.round(s0 * fps), Math.round(s1 * fps)];
}

/** [startSeconds, endSeconds] -> [source_in, source_out] frames, CLAMPED to the
 *  source's real duration so a guessed/oversized end can't create a clip that
 *  runs past EOF (a blank/silent tail — the "30-minute clip" bug). Only clamps
 *  when the probe yields a duration (durF > 0); stills/unprobeable spans pass
 *  through. Throws if the span starts at/after the media's end.
 *
 *  Reports the clamp: the caller asked for a length it did not get, and silently handing back
 *  a shorter clip leaves it timing the rest of the edit against a number that was never true. */
async function spanToFrames(
  ctx: ClientToolContext,
  span: unknown,
  fps: number,
  abs: string,
): Promise<{ sIn: number; sOut: number; note?: string }> {
  const [sIn, sOut] = sourceSpanFrames(span, fps);
  const durF = Math.round((await sourceDurationSeconds(ctx.runner, abs)) * fps);
  if (durF > 0) {
    if (sIn >= durF) {
      // source_span is the ONE time argument in this entry measured in seconds — every other
      // one (timeline_in, timeline_out, duration) is frames. A start past the end of the media
      // is usually that mix-up rather than a real request, so offer the conversion when the
      // frames reading would actually land inside the file.
      const raw = sIn / fps;
      const hint =
        raw < durF
          ? ` source_span is in SECONDS, unlike timeline_in/duration which are frames — if you meant ${raw} FRAMES, pass ${(raw / fps).toFixed(2)}.`
          : "";
      throw new OpError(
        `source_span start ${raw.toFixed(2)}s is at/after the media's end (${(durF / fps).toFixed(2)}s).${hint}`,
      );
    }
    if (sOut > durF) {
      return {
        sIn,
        sOut: durF, // clamp an oversized/guessed span to EOF
        note:
          `source_span ended past the media (asked for ${(sOut / fps).toFixed(2)}s, media ends at ` +
          `${(durF / fps).toFixed(2)}s), so this clip is ${durF - sIn} frames, not ${sOut - sIn}.`,
      };
    }
  }
  return { sIn, sOut };
}

/** The caller gave BOTH a source_span (SECONDS) and a timeline length (FRAMES), and the span's
 *  RAW numbers already match that frame length — so they are frames.
 *
 *  Not a guess: at any real fps the seconds reading is fps times longer, so the two readings
 *  cannot agree by accident. Without this the call SUCCEEDS and lands a clip ~fps times too
 *  long with nothing reported — the quiet twin of the "start past EOF" refusal, and the one
 *  nobody would think to look for. */
function framesPassedAsSeconds(rawLen: number, wantLen: number, fps: number): boolean {
  if (fps <= 1 || wantLen <= 0) return false;
  return Math.abs(rawLen - wantLen) <= 1 && Math.abs(rawLen * fps - wantLen) > 1;
}

function refuseFrameUnitMixup(span: unknown, wantLen: number, fps: number): void {
  const [rs, re] = span as [number, number];
  if (!framesPassedAsSeconds(Number(re) - Number(rs), wantLen, fps)) return;
  throw new OpError(
    `source_span ${JSON.stringify(span)} is in SECONDS, but those numbers are exactly the ` +
      `${wantLen}-frame length you also asked for, so they look like FRAMES. Read as seconds ` +
      `they would cut ${Math.round((Number(re) - Number(rs)) * fps)} frames. For that span in ` +
      `seconds pass [${(Number(rs) / fps).toFixed(2)}, ${(Number(re) / fps).toFixed(2)}].`,
  );
}

/** insert_clips: a duration given beside a source_span. The span wins and a disagreeing duration is noted, never
 *  rejected, unless the span's numbers are plainly that duration's frames. */
function spanOverDuration(span: unknown, wantLen: number, fps: number): string | null {
  refuseFrameUnitMixup(span, wantLen, fps);
  const [rs, re] = span as [number, number];
  const spanLen = Math.round((Number(re) - Number(rs)) * fps);
  return Math.abs(spanLen - wantLen) > 1
    ? `used source_span (~${spanLen} frames); ignored the duration you also set (${wantLen} frames) — they disagreed on the length.`
    : null;
}

interface Placement {
  tin: number;
  tout: number;
  sIn: number | null;
  sOut: number | null;
  loop: boolean;
  stretch: boolean;
  note?: string;
}

/** The media's length in frames when a clip `len` frames long would run past its end; null when
 *  it fits, or when there is no end to hold it to (a still or an animation, or a length ffprobe
 *  cannot report).
 *
 *  A length given in FRAMES (timeline_out / duration) is held to the media like a source_span is
 *  (spanToFrames) and a later resize is (sourceWindow.ts). Past its end a clip has nothing to
 *  show: the export drew nothing there while the preview held the last frame, so the two disagreed
 *  about the same timeline (UJ-033). Only for media whose bytes exist: a generating ref has no
 *  length to read yet. */
async function overrunsMedia(
  ctx: ClientToolContext,
  abs: string,
  kind: MediaKind,
  len: number,
  fps: number,
): Promise<number | null> {
  if (kind !== "video" && kind !== "audio") return null;
  let seconds: number;
  try {
    seconds = await sourceDurationSeconds(ctx.runner, abs);
  } catch (e) {
    // Unreadable here: placed as asked, as it was before this check existed. Whatever cannot
    // read it will say so where it matters, rather than this refusing a placement over a length.
    if (e instanceof OpError) return null;
    throw e;
  }
  const mediaF = Math.round(seconds * fps);
  return mediaF > 0 && len > mediaF ? mediaF : null;
}

/** What the caller can do about a length the media cannot fill. */
const fillHint = (kind: MediaKind): string =>
  kind === "audio" ? " To fill the longer span, pass loop or stretch." : "";

/** A library row whose file is still being made (the part of it placement reads). */
interface PendingRow {
  id: string;
  path: string;
  kind: MediaKind;
  status: string;
  error?: string;
  added_at?: number;
  /** The length the generation was asked for, in seconds. */
  duration_s?: number;
}

/** A generating ref and the name the caller used for it, standing in for media that has no bytes. */
interface PendingTarget {
  row: PendingRow;
  ref: string;
}

/** A refusal to place media that is still being made. Carries the typed status an outside caller
 *  is given with it (`pending`, `eta_s`, `retry_after_s`), so the tool can return it. */
class PendingPlacementError extends OpError {
  constructor(
    message: string,
    readonly pendingStatus: Partial<PendingStatus> = {},
  ) {
    super(message);
  }
}

/** The refusal, built with the words the caller is promised ({@link pendingPlacementRefusal}). */
async function pendingRefusal(
  ctx: ClientToolContext,
  target: PendingTarget,
  need: string,
  placeNow: string,
): Promise<PendingPlacementError> {
  const { error, ...status } = await pendingPlacementRefusal(
    ctx,
    target.ref,
    target.row,
    need,
    placeNow,
  );
  return new PendingPlacementError(error, status);
}

const PLACE_NOW_ADD =
  "a timeline_out or duration (in frames), without loop, stretch or source_span";
const PLACE_NOW_INSERT = "a duration (in frames), without loop, stretch or source_span";
const NEEDS_REAL_FILL =
  "loop and stretch work from the media's real length, which is not known until it lands";
const NEEDS_REAL_SPAN =
  "a source_span is cut from the media's real length, which is not known until it lands";
const NEEDS_LENGTH = "its length is not known until it lands";

/** The seconds a generating asset will last, as far as the request knows. A still has no length of
 *  its own, so it is the default 5 s every still gets; a video is the length it was asked for; audio
 *  (a voice-over lasts as long as the speech does) is not known until it lands. */
function knownSeconds(row: PendingRow): number | null {
  if (row.kind === "image") return 5;
  if (row.kind === "video" && Number.isFinite(row.duration_s) && (row.duration_s ?? 0) > 0)
    return row.duration_s ?? null;
  return null;
}

/** Said next to a length that came from the request rather than the file. */
const askedLengthNote = (ref: string, seconds: number, frames: number): string =>
  `'${ref}' is still being generated, so it was placed at the ${seconds} s it was asked for (${frames} frames).`;

/** A source_span on media still being generated whose length the request says ({@link knownSeconds}): there is no file
 *  to measure. A video's span is held to the length asked for and refused past it, never clamped; a still's is not
 *  held to anything, as a finished still's is not. */
function pendingSpanFrames(
  span: unknown,
  fps: number,
  { row, ref }: PendingTarget,
): { sIn: number; sOut: number; note?: string } {
  const [sIn, sOut] = sourceSpanFrames(span, fps);
  const seconds = knownSeconds(row) ?? 0;
  if (row.kind !== "image" && sOut > Math.round(seconds * fps)) {
    throw new OpError(
      `'${ref}' is still being generated and was asked for ${seconds} s, so source_span ${JSON.stringify(span)} ends past it. ` +
        `source_span is in SECONDS: pass a span within 0 to ${seconds}, or give a duration (in frames) instead.`,
    );
  }
  return { sIn, sOut };
}

/** Resolve an add_clips entry's length: ONE of source_span (seconds) or
 *  timeline_out/duration (frames); loop/stretch (audio) fill a longer span.
 *  Fence + report: the model often sets more than one — keep the canonical one
 *  (source_span > length; loop > stretch) and return a `note` rather than reject.
 *
 *  `source`: `true` when the media's bytes exist, so a length in frames can be held to it and the
 *  file can be probed. A {@link PendingTarget} for a ref still being generated: nothing can read its
 *  length yet, so only what a request already knows can stand in for it and the file is NEVER
 *  probed (it is not there; the probe's "No such file or directory" is not something a model can
 *  act on). */
async function resolvePlace(
  ctx: ClientToolContext,
  entry: Args,
  fps: number,
  abs: string,
  kind: MediaKind,
  source: true | PendingTarget,
): Promise<Placement> {
  const mediaKnown = source === true;
  const pending = source === true ? null : source;
  if (!present(entry.timeline_in)) throw new OpError("each entry needs 'timeline_in'");
  const tin = toFrames(entry.timeline_in, fps);
  let loop = Boolean(entry.loop);
  let stretch = Boolean(entry.stretch);
  const notes: string[] = [];
  if (loop && stretch) {
    stretch = false;
    notes.push(
      "set both loop and stretch; kept loop and ignored stretch (both fill a longer span).",
    );
  }
  if ((loop || stretch) && kind !== "audio")
    throw new OpError("loop/stretch apply to audio clips only");

  // The model often fills MORE than one length field, padding the unused ones
  // with zeros / [0,0]. Treat only NON-degenerate values as given, then pick one:
  // a fill (loop/stretch) always uses timeline_out/duration; otherwise a valid
  // source_span wins; else timeline_out/duration.
  const span = entry.source_span;
  const spanValid =
    Array.isArray(span) &&
    span.length === 2 &&
    Number.isFinite(Number(span[0])) &&
    Number.isFinite(Number(span[1])) &&
    Number(span[0]) >= 0 &&
    Number(span[1]) > Number(span[0]);
  const toutValid = present(entry.timeline_out) && toFrames(entry.timeline_out, fps) > tin;
  const durValid = present(entry.duration) && toFrames(entry.duration, fps) > 0;
  const toutOf = () =>
    toutValid ? toFrames(entry.timeline_out, fps) : tin + toFrames(entry.duration, fps);
  const noteOf = (): string | undefined => (notes.length ? notes.join(" ") : undefined);

  if (loop || stretch) {
    if (!toutValid && !durValid)
      throw new OpError("loop/stretch need a timeline_out or duration to fill");
    // Both work from the source's real length, and a generating asset has none yet: a wait, not a probe.
    if (pending) throw await pendingRefusal(ctx, pending, NEEDS_REAL_FILL, PLACE_NOW_ADD);
    const sOut = Math.round((await sourceDurationSeconds(ctx.runner, abs)) * fps);
    if (sOut <= 0)
      throw new OpError(`could not determine source duration for loop/stretch fill: ${abs}`);
    return { tin, tout: toutOf(), sIn: 0, sOut, loop, stretch, note: noteOf() };
  }
  if (spanValid) {
    // Only the finished file can say how long media of unknown length (audio) is.
    if (pending && knownSeconds(pending.row) === null)
      throw await pendingRefusal(ctx, pending, NEEDS_REAL_SPAN, PLACE_NOW_ADD);
    // Class-A cross-check: source_span and timeline_out/duration both set the length.
    // source_span (a real slice of the asset) WINS; if the length the model also set
    // disagrees, coerce to the span and say so (LOUD note) rather than rejecting — a hard
    // reject loops models that can't retract the extra field.
    if (toutValid || durValid) {
      const [rs, re] = span as [number, number];
      const spanLen = Math.round((Number(re) - Number(rs)) * fps);
      const wantLen = toutValid
        ? toFrames(entry.timeline_out, fps) - tin
        : toFrames(entry.duration, fps);
      refuseFrameUnitMixup(span, wantLen, fps);
      if (Math.abs(spanLen - wantLen) > 1) {
        // Naming the DISAGREEMENT is not naming the CONSEQUENCE. "they disagreed on the length"
        // read as a tidy precedence note, so a span 2 frames short of the requested window landed
        // as an unexplained black flash frames later. Say where the clip actually ends and that
        // the remainder is a hole.
        notes.push(
          spanLen < wantLen
            ? `used source_span (~${spanLen} frames), ${wantLen - spanLen} SHORTER than the timeline_out/duration you also set (${wantLen}): this clip ends at frame ${tin + spanLen}, leaving a ${wantLen - spanLen}-frame GAP before ${tin + wantLen}. To fill the whole span, pass duration with loop or stretch instead of source_span.`
            : `used source_span (~${spanLen} frames); ignored the timeline_out/duration you also set (${wantLen} frames) — they disagreed on the length.`,
        );
      }
    }
    const spanned = pending
      ? pendingSpanFrames(span, fps, pending)
      : await spanToFrames(ctx, span, fps, abs);
    if (spanned.note) notes.push(spanned.note);
    const { sIn, sOut } = spanned;
    return {
      tin,
      tout: tin + (sOut - sIn),
      sIn,
      sOut,
      loop: false,
      stretch: false,
      note: noteOf(),
    };
  }
  if (toutValid || durValid) {
    let tout = toutOf();
    const mediaF = mediaKnown ? await overrunsMedia(ctx, abs, kind, tout - tin, fps) : null;
    if (mediaF !== null) {
      notes.push(
        `'${String(entry.media_ref)}' is only ${mediaF} frames long, so this clip ` +
          `ends at frame ${tin + mediaF}, not ${tout}.${fillHint(kind)}`,
      );
      tout = tin + mediaF;
    }
    return {
      tin,
      tout,
      sIn: null,
      sOut: null,
      loop: false,
      stretch: false,
      note: noteOf(),
    };
  }
  if (pending) {
    // No length given and no file to ask: the request's own length, or a wait.
    const seconds = knownSeconds(pending.row);
    if (seconds === null) throw await pendingRefusal(ctx, pending, NEEDS_LENGTH, PLACE_NOW_ADD);
    const frames = Math.round(seconds * fps);
    if (pending.row.kind === "video") notes.push(askedLengthNote(pending.ref, seconds, frames));
    return {
      tin,
      tout: tin + frames,
      sIn: null,
      sOut: null,
      loop: false,
      stretch: false,
      note: noteOf(),
    };
  }
  // No length given -> place the WHOLE source at 1x (omit = whole asset, other NLEs);
  // stills / unprobeable default to 5s.
  let durF = Math.round((await sourceDurationSeconds(ctx.runner, abs)) * fps);
  if (durF <= 0) durF = Math.round(5 * fps);
  return {
    tin,
    tout: tin + durF,
    sIn: null,
    sOut: null,
    loop: false,
    stretch: false,
    note: noteOf(),
  };
}

/** Media that is still being GENERATED: a catalog row and a path, but no file yet.
 *  `resolveMediaRef` returns null for it (it checks existence), so without this the ref falls
 *  through to ffprobe and the contract's promise — place it now, it fills in later — is false.
 *  A generation that FAILED is returned too, with its reason, so the placement can say so. */
async function pendingMediaRow(ctx: ClientToolContext, ref: string): Promise<PendingRow | null> {
  const row = await ctx.store.pendingMedia(ref).catch(() => null);
  if (!row) return null;
  const kind = (row.kind === "audio" || row.kind === "image" ? row.kind : "video") as MediaKind;
  return { ...row, kind };
}

/** A linked file the user moved or deleted (UJ-014): the ref is right and only the user can bring
 *  the file back, where a probe of it could only say "No such file". Asked of a ref that did not
 *  resolve (`abs === raw`). */
async function refuseOffline(ctx: ClientToolContext, raw: string, abs: string): Promise<void> {
  if (abs !== raw) return;
  const row = await ctx.store.offlineMedia(raw).catch(() => null);
  if (row) throw new OpError(offlineRefMessage(row));
}

/** A name the person is still importing (UJ-088): it has no library id and no file yet, so it did not resolve (`abs === raw`), and a probe of it could only say "No such file".
 *  The ref is right and the file is on its way in. `early` is the reading the caller took before it tried to resolve the name. */
function refuseImporting(
  ctx: ClientToolContext,
  raw: string,
  abs: string,
  early: ImportingRow | null,
): void {
  if (abs !== raw) return;
  const said = importingRefError(ctx, raw, "place", early);
  if (said) throw new OpError(said);
}

async function resolveAddEntry(
  ctx: ClientToolContext,
  entry: Args,
  fps: number,
): Promise<MediaSpec & { note?: string }> {
  const raw = String(entry.media_ref ?? "").trim();
  if (!raw) throw new OpError("each entry needs a non-empty 'media_ref'");
  // The agent places media by LIBRARY REF (media id / filename / contained project-relative path)
  // only — never a raw system path. Reject a bare absolute path or a '..' escape outright, so
  // add_clips can't pull an arbitrary local file onto the timeline (which render/preview would then
  // read); a non-absolute UNRESOLVED ref still falls through to ffprobe (unchanged). An EXTERNAL
  // referenced-in-place clip is created by the USER import path, not here.
  if (isUnsafeAgentRef(raw))
    throw new OpError(
      `media_ref must be a library asset (media id / filename), not a system path: ${raw}`,
    );
  const importingEarly = importingMatch(ctx.store, raw);
  const abs = (await ctx.store.resolveMediaRef(raw)) ?? raw;
  // Still generating: trust the catalog row instead of probing bytes that do not exist yet.
  const pending = await pendingMediaRow(ctx, raw);
  if (pending) {
    if (pending.status === "failed") throw new OpError(failedPlacementMessage(raw, pending.error));
    const place = await resolvePlace(ctx, entry, fps, pending.path, pending.kind, {
      row: pending,
      ref: raw,
    });
    return {
      source: pending.id,
      kind: pending.kind,
      tin: place.tin,
      tout: place.tout,
      sIn: place.sIn,
      sOut: place.sOut,
      loop: place.loop,
      stretch: place.stretch,
      // Unknowable until it lands, and video models split both ways (Veo emits audio, image-to-video
      // does not). Optimistic only because resolveClipSources disables an audio clip whose source
      // turns out to have no stream: before that guard this cost a user every render in the project,
      // since ffmpeg fails the WHOLE graph on one `[N:a]` that matches nothing.
      hasAudio: pending.kind === "video",
      withAudio: entry.with_audio === false ? false : undefined,
      trackId: entry.track_id as string | undefined,
      note: place.note,
    };
  }
  await refuseOffline(ctx, raw, abs);
  refuseImporting(ctx, raw, abs, importingEarly);
  let kind = placeableKind(abs);
  // A container ext (.mp4/.mov/...) can be AUDIO-ONLY. Treat a "video" source with
  // no video stream as audio, so it places ONE audio clip (not a video shell + a
  // spuriously split linked-audio clip on a second track).
  if (kind === "video" && !(await sourceHasVideo(ctx, abs))) kind = "audio";
  const place = await resolvePlace(ctx, entry, fps, abs, kind, true);
  const hasAudio = kind === "video" ? await sourceHasAudio(ctx, abs) : false;
  // Store the LIBRARY ID, never a path — so get_timeline shows the model the same
  // handle every other tool takes. Uncatalogued media falls back to the portable
  // project-relative form, and the clip's `kind` is recorded either way.
  return {
    source: await ctx.store.toMediaRef(abs),
    kind,
    tin: place.tin,
    tout: place.tout,
    sIn: place.sIn,
    sOut: place.sOut,
    loop: place.loop,
    stretch: place.stretch,
    hasAudio,
    withAudio: entry.with_audio === false ? false : undefined,
    trackId: entry.track_id as string | undefined,
    note: place.note,
  };
}

/** The refs of an entries[] array, for settling the canvas before anything is placed. */
const refsOf = (entries: unknown[]): string[] =>
  entries.map((e) => String((e as Args | null)?.media_ref ?? ""));

/** The typed status that goes with a refusal to place media that is still being made. */
const pendingFields = (e: OpError): Partial<PendingStatus> =>
  e instanceof PendingPlacementError ? e.pendingStatus : {};

/** What happened to the canvas, told to the agent next to the result (the person is never told: for them it
 *  is either silent or a question asked before this ran). */
const withCanvasNote = (result: Result, note: string | undefined): Result =>
  note ? { ...result, canvas_note: note } : result;

export async function addClipsTool(args: Args, ctx: ClientToolContext | null): Promise<Result> {
  if (!ctx) return NOT_READY;
  const entries = args.entries;
  if (!Array.isArray(entries) || entries.length === 0)
    return { ok: false, error: "entries[] must be non-empty" };
  // First, because everything below counts frames at the canvas's frame rate.
  const prep = await prepareCanvas(ctx, refsOf(entries));
  return withCanvasNote(await placeEntries(ctx, entries as Args[]), prep.note);
}

/** Place `entries` on the canvas as it is: whoever calls this has settled it. */
export async function placeEntries(ctx: ClientToolContext, entries: Args[]): Promise<Result> {
  let specs: Array<MediaSpec & { note?: string }>;
  try {
    specs = await resolveAddSpecs(ctx, entries);
  } catch (e) {
    if (e instanceof OpError) return { ok: false, error: e.message, ...pendingFields(e) };
    throw e;
  }
  // If the project was closed while the async preflight (resolve + ffprobe) ran, the engine refuses the
  // edit (runTimelineCommit), so the clip never lands in a project the user already left. No per-tool
  // guard needed.
  return ctxApplyOp(ctx, "add_clips", (timeline) => placeClips(timeline, specs));
}

/** Whether `sources` would land on `trackId` right now, asked of the placement itself on a copy of the timeline: it says no to a lane of
 *  another kind, a locked one, and media that is missing, still importing or unreadable. Nothing is written or said. Each is one frame long
 *  here, because no lane minds a length. */
export async function wouldLand(
  ctx: ClientToolContext,
  sources: readonly string[],
  trackId: string | undefined,
): Promise<boolean> {
  try {
    const specs = await resolveAddSpecs(
      ctx,
      sources.map((media_ref, i) => ({
        media_ref,
        track_id: trackId,
        timeline_in: i,
        timeline_out: i + 1,
      })),
    );
    const now = await loadTimeline(ctx.store);
    return applyTimelineTransition(now, "add_clips", (timeline) => placeClips(timeline, specs)).ok;
  } catch {
    return false;
  }
}

/** Resolve entries to placeable specs — every probe and path lookup, and NO mutation.
 *
 *  Split out so a multi-file gesture can do all of this BEFORE taking the mutation lease and then
 *  commit the placements as one undoable intent; holding the lease across ffprobe would stall
 *  every other edit in the app. */
export async function resolveAddSpecs(
  ctx: ClientToolContext,
  entries: Args[],
): Promise<Array<MediaSpec & { note?: string }>> {
  const fps = canvasFps(await loadTimeline(ctx.store));
  return Promise.all(entries.map((e) => resolveAddEntry(ctx, e, fps)));
}

async function resolveInsertEntry(
  ctx: ClientToolContext,
  entry: Args,
  fps: number,
): Promise<InsertSpec> {
  const raw = String(entry.media_ref ?? "").trim();
  if (!raw) throw new OpError("each entry needs a non-empty 'media_ref'");
  // Same containment as resolveAddEntry: reject a raw system path (absolute / '..' escape); a
  // non-absolute unresolved ref still falls through to ffprobe.
  if (isUnsafeAgentRef(raw))
    throw new OpError(
      `media_ref must be a library asset (media id / filename), not a system path: ${raw}`,
    );
  const importingEarly = importingMatch(ctx.store, raw);
  const abs = (await ctx.store.resolveMediaRef(raw)) ?? raw;
  // Same as resolveAddEntry: generating media has no bytes to probe, and insert_clips is the
  // other door onto the timeline — a guard on only one of them is the gap, not the fix.
  const pendingIns = await pendingMediaRow(ctx, raw);
  if (pendingIns) {
    if (pendingIns.status === "failed")
      throw new OpError(failedPlacementMessage(raw, pendingIns.error));
    const target: PendingTarget = { row: pendingIns, ref: raw };
    const asksFill = Boolean(entry.loop) || Boolean(entry.stretch);
    if (asksFill && pendingIns.kind !== "audio")
      throw new OpError("loop/stretch apply to audio clips only");
    // Loop and stretch work from the media's real length, which a generating asset does not have: a
    // wait, not a probe of a file that is not there.
    if (asksFill) throw await pendingRefusal(ctx, target, NEEDS_REAL_FILL, PLACE_NOW_INSERT);
    const insSpan = entry.source_span;
    const insSpanValid =
      Array.isArray(insSpan) &&
      insSpan.length === 2 &&
      Number.isFinite(Number(insSpan[0])) &&
      Number.isFinite(Number(insSpan[1])) &&
      Number(insSpan[0]) >= 0 &&
      Number(insSpan[1]) > Number(insSpan[0]);
    // Only the finished file can say how long media of unknown length (audio) is.
    if (insSpanValid && knownSeconds(pendingIns) === null)
      throw await pendingRefusal(ctx, target, NEEDS_REAL_SPAN, PLACE_NOW_INSERT);
    const insDur =
      present(entry.duration) && toFrames(entry.duration, fps) > 0
        ? toFrames(entry.duration, fps)
        : null;
    let dur: number;
    let sIn: number | null = null;
    let sOut: number | null = null;
    let note: string | undefined;
    if (insSpanValid) {
      if (insDur !== null) note = spanOverDuration(insSpan, insDur, fps) ?? undefined;
      ({ sIn, sOut } = pendingSpanFrames(insSpan, fps, target));
      dur = sOut - sIn;
    } else if (insDur !== null) {
      dur = insDur;
    } else {
      // No length given and no file to ask: the request's own length, or a wait.
      const seconds = knownSeconds(pendingIns);
      if (seconds === null) throw await pendingRefusal(ctx, target, NEEDS_LENGTH, PLACE_NOW_INSERT);
      dur = Math.round(seconds * fps);
      if (pendingIns.kind === "video") note = askedLengthNote(raw, seconds, dur);
    }
    return {
      source: pendingIns.id,
      kind: pendingIns.kind,
      dur,
      sIn,
      sOut,
      // Optimistic for the same reason as resolveAddEntry, and safe for the same reason.
      hasAudio: pendingIns.kind === "video",
      withAudio: entry.with_audio === false ? false : undefined,
      loop: false,
      stretch: false,
      note,
    };
  }
  await refuseOffline(ctx, raw, abs);
  refuseImporting(ctx, raw, abs, importingEarly);
  let kind = placeableKind(abs);
  if (kind === "video" && !(await sourceHasVideo(ctx, abs))) kind = "audio";
  const span = entry.source_span;
  const spanValid =
    Array.isArray(span) &&
    span.length === 2 &&
    Number.isFinite(Number(span[0])) &&
    Number.isFinite(Number(span[1])) &&
    Number(span[0]) >= 0 &&
    Number(span[1]) > Number(span[0]);
  const durValid = present(entry.duration) && toFrames(entry.duration, fps) > 0;
  let loop = Boolean(entry.loop);
  let stretch = Boolean(entry.stretch);
  const notes: string[] = [];
  // Fence + report: loop and stretch are two ways to fill a longer span — keep loop.
  if (loop && stretch) {
    stretch = false;
    notes.push(
      "set both loop and stretch; kept loop and ignored stretch (both fill a longer span).",
    );
  }
  if ((loop || stretch) && kind !== "audio")
    throw new OpError("loop/stretch apply to audio clips only");
  let dur: number;
  let sIn: number | null;
  let sOut: number | null;
  if (spanValid) {
    // Class-A cross-check: source_span and duration both set the length. source_span WINS;
    // a disagreeing duration is coerced away with a LOUD note (never rejected).
    if (durValid) {
      const note = spanOverDuration(span, toFrames(entry.duration, fps), fps);
      if (note) notes.push(note);
    }
    // loop/stretch are fill MODES, not a length value — precedence + note (source_span wins).
    if (loop || stretch) {
      notes.push(
        "source_span cuts an exact span, so the loop/stretch you also passed was ignored — use duration + loop/stretch to fill a longer span.",
      );
      loop = false;
      stretch = false;
    }
    const spanned = await spanToFrames(ctx, span, fps, abs);
    if (spanned.note) notes.push(spanned.note);
    sIn = spanned.sIn;
    sOut = spanned.sOut;
    dur = sOut - sIn;
  } else if (durValid) {
    dur = toFrames(entry.duration, fps);
    if (loop || stretch) {
      const nat = Math.round((await sourceDurationSeconds(ctx.runner, abs)) * fps);
      if (nat <= 0)
        throw new OpError(`could not determine source duration for loop/stretch fill: ${abs}`);
      sIn = 0;
      sOut = nat;
    } else {
      sIn = null;
      sOut = null;
      // Held to the media, as add_clips holds it. Everything after the insert moves by the
      // length it really has, so say so.
      const mediaF = await overrunsMedia(ctx, abs, kind, dur, fps);
      if (mediaF !== null) {
        notes.push(
          `'${raw}' is only ${mediaF} frames long, so this clip is ${mediaF} frames, not ${dur}, ` +
            `and what follows it moves by ${mediaF}.${fillHint(kind)}`,
        );
        dur = mediaF;
      }
    }
  } else {
    // Omit both -> splice the WHOLE source at 1x (stills default to 5s).
    dur = Math.round((await sourceDurationSeconds(ctx.runner, abs)) * fps);
    if (dur <= 0) dur = Math.round(5 * fps);
    sIn = null;
    sOut = null;
  }
  if (dur <= 0) throw new OpError(`insert entry duration must be > 0 (got ${dur} frames)`);
  const hasAudio = kind === "video" ? await sourceHasAudio(ctx, abs) : false;
  return {
    source: await ctx.store.toMediaRef(abs),
    kind,
    dur,
    sIn,
    sOut,
    hasAudio,
    withAudio: entry.with_audio === false ? false : undefined,
    loop,
    stretch,
    note: notes.length ? notes.join(" ") : undefined,
  };
}

export async function insertClipsTool(args: Args, ctx: ClientToolContext | null): Promise<Result> {
  if (!ctx) return NOT_READY;
  const entries = args.entries;
  if (!Array.isArray(entries) || entries.length === 0)
    return { ok: false, error: "entries[] must be non-empty" };
  // First, because everything below counts frames at the canvas's frame rate.
  const prep = await prepareCanvas(ctx, refsOf(entries));
  let fps: number;
  try {
    fps = canvasFps(await loadTimeline(ctx.store));
  } catch (e) {
    return withCanvasNote({ ok: false, error: timelineUnreadable(String(e)) }, prep.note);
  }
  let atF: number;
  try {
    atF = toFrames(args.at, fps);
  } catch (e) {
    if (e instanceof OpError) return withCanvasNote({ ok: false, error: e.message }, prep.note);
    throw e;
  }
  if (atF < 0) return withCanvasNote({ ok: false, error: "'at' must be >= 0 frames" }, prep.note);
  let specs: InsertSpec[];
  try {
    specs = await Promise.all(entries.map((e) => resolveInsertEntry(ctx, e as Args, fps)));
  } catch (e) {
    if (e instanceof OpError)
      return withCanvasNote({ ok: false, error: e.message, ...pendingFields(e) }, prep.note);
    throw e;
  }
  return withCanvasNote(
    await ctxApplyOp(ctx, "insert_clips", (timeline) =>
      insertClips(timeline, specs, args.track_id as string | undefined, atF),
    ),
    prep.note,
  );
}
export function addTextClipsTool(args: Args, ctx: ClientToolContext | null): Promise<Result> {
  if (!ctx) return Promise.resolve(NOT_READY);
  const entries = args.entries;
  if (!Array.isArray(entries) || entries.length === 0) {
    return Promise.resolve({ ok: false, error: "entries[] must be non-empty" });
  }
  return ctxApplyOp(ctx, "add_text_clips", (timeline) => addTextClips(timeline, entries as Args[]));
}

const TEXT_PATCH_KEYS = ["content", "style", "transform", "animation", "rotate"] as const;

export function updateTextTool(args: Args, ctx: ClientToolContext | null): Promise<Result> {
  if (!ctx) return Promise.resolve(NOT_READY);
  const ids = Array.isArray(args.clip_ids) ? args.clip_ids.map(String).filter(Boolean) : [];
  const group = String(args.caption_group ?? "").trim();
  if (!ids.length && !group) {
    return Promise.resolve({ ok: false, error: "pass clip_ids[] or caption_group" });
  }
  if (!TEXT_PATCH_KEYS.some((k) => args[k] !== undefined)) {
    return Promise.resolve({
      ok: false,
      error: `pass at least one of ${TEXT_PATCH_KEYS.join(", ")} to change`,
    });
  }
  return ctxApplyOp(ctx, "update_text", (timeline) => {
    // The group is resolved INSIDE the op, against the timeline being written: resolving it
    // outside would restyle whatever the group held when the call started.
    const targets = group
      ? (timeline.tracks ?? [])
          .flatMap((t) => t.clips ?? [])
          .filter((c) => c.caption_group === group)
          .map((c) => String(c.id))
      : ids;
    if (group && !targets.length) throw new OpError(`no clips found for caption_group: ${group}`);
    return updateTextClips(timeline, targets, args);
  });
}
