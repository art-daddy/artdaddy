// One `export` call can deliver SEPARATE files into a folder (UJ-023): library files copied as
// they are (`media_refs`), and timeline clips rendered over their own spans (`clip_ids`). A user
// asked for "the 19 separate clips in a dedicated folder"; the only exporter rendered the whole
// timeline, and the agent offered a zip of the project instead.
//
// All or nothing in the turn: every item is checked, named and planned before the folder is made
// or a job is queued, so one bad item never leaves a half-delivered folder. Then each file is its
// own job in the export queue (progress, Cancel), and the call wakes the agent once, after its last
// file settles.
import { exportFlag } from "../api/exportFlags";
import type { ClientToolContext } from "../tools/context";
import { anySignal } from "../tools/command";
import { importingRefError, unresolvedRefError } from "../tools/refState";
import { importingMatch } from "../tools/importing";
import type { LibraryClip } from "../tools/store";
import { loadTimeline } from "./engine";
import { checkForExport } from "./exportReads";
import {
  endExportLane,
  ExportMoveRequest,
  ExportRequestError,
  exportLaneFiles,
  exportVia,
  FOLDER_REFUSAL,
  isDestinationReserved,
  openExportLane,
  sealExportBatch,
  submitExports,
  type ExportSpec,
  type MovedTo,
} from "./exportQueue";
import { refusalReport, type ExportRefusalFacts } from "../api/agentEvents";
import type { ExportStory } from "./exportTrace";
import type { RestartLink } from "./exportAttempts";
import { awaitingReply, type Lane } from "./exportAwaiting";
import { limitThatFired } from "./nativeDiagnostics";
import { totalExpectation, type Expectation, type ExportOptions } from "./exportOptions";
import { CHIP_OFF_ARG, readExportCall, withRoute } from "./exportToolArgs";
import { describeExpectedForAssistant } from "./exportWords";
import type { Rung } from "./exportPlan";
import { canvasFps } from "./frames";
import { readLeanFlags } from "./leanOptions";
import type { Timeline } from "./model";
import { missingClip } from "./operations";
import {
  buildRenderCommand,
  encoderOptions,
  exportFolder,
  exportTimelineTool,
  freeName,
  loadForRender,
  offlineSources,
  prepareRenderSubmission,
  safeName,
  stagingPathFor,
  type RenderPlan,
} from "./render";

type Result = Record<string, unknown>;
type Args = Record<string, unknown>;

/** Files one call may deliver. The real request was 19; this bounds a runaway list. */
export const MAX_EXPORT_ITEMS = 50;

/** How many times one call may be sent to another folder. Each move is a person's own choice in the Save to
 *  box, so this only stops a loop. */
export const MAX_EXPORT_MOVES = 10;

/** Run an export attempt, and run it again at the folder the person chose whenever it ends as a move
 *  ({@link ExportMoveRequest}). The one place that does it, for the Export menu, the chat, an outside assistant
 *  and the card's Try again alike. Every other error goes through untouched, and each new attempt carries the
 *  story of the one that moved, so the report tells all of it. `first` starts the first attempt at a folder
 *  already chosen (the card's Save somewhere else). */
export async function runWithMoves(
  attempt: (moved: MovedTo | undefined) => Promise<Result>,
  first?: MovedTo,
): Promise<Result> {
  let moved = first;
  for (let moves = 0; ; moves++) {
    try {
      return await attempt(moved);
    } catch (error) {
      if (!(error instanceof ExportMoveRequest)) throw error;
      if (moves >= MAX_EXPORT_MOVES)
        throw new ExportRequestError(
          "the export was moved to another folder too many times; choose a folder and export again",
          [],
          "blocked",
          error.workload,
          error.story,
        );
      moved = {
        dir: error.folder,
        ...(error.story ? { story: error.story } : {}),
        ...(error.waived.length ? { waived: error.waived } : {}),
      };
    }
  }
}

/** The `export` tool as it is CALLED (the registry's `export`): by the in-app assistant, the Export menu, or an outside
 *  assistant over MCP. A call over MCP whose request has to wait on the person's yes (not enough free memory or space,
 *  a heads-up) is answered at once: the outside program waits for its reply, and stops waiting long before a person who
 *  is not looking at ArtDaddy's window answers (art-daddy/backlog#320). The answer gives the job ids the export will be
 *  admitted under; the question stays until the person answers it, whatever becomes of the call; the assistant follows
 *  the export with manage_exports (exportAwaiting.ts). A request that asks nothing is answered as it always was, and so
 *  is every call made inside the app, whose person is at the window. The card's Try again and the app's own restart call
 *  {@link exportTool} itself: nobody is waiting on a reply to them. The call names the Export window's settings (`mode`, `advanced`), read here once into the exporter's own
 *  arguments and the window's Quality or Fast slot (exportToolArgs.ts); a call they refuse exports nothing. */
export async function exportToolCall(call: Args, given: ClientToolContext | null): Promise<Result> {
  const read = readExportCall(call, given?.exportRoute, exportFlag("quick_route") === true);
  if (!read.ok) return { ok: false, error: read.error };
  const args = read.args;
  const ctx = withRoute(given, read.route);
  if (!ctx || ctx.surface !== "mcp" || !ctx.signal) return exportTool(args, ctx);
  const lane = openExportLane(ctx.signal);
  const base = ctx.detach?.() ?? ctx;
  const work = exportTool(args, {
    ...ctx,
    signal: lane.signal,
    // The request's commands stop with the request, not with the call: the runner the call came with stops with the call.
    // A command's own signal (a source probe's deadline) still stops it too.
    runner: {
      run: (program, argv, signal, cwd, onStdout) => {
        const either = anySignal([signal, lane.signal]);
        return base.runner.run(program, argv, either.signal, cwd, onStdout).finally(either.off);
      },
    },
  });
  const first = await Promise.race([
    work.then(
      (result) => ({ result }),
      (error: unknown) => ({ error }),
    ),
    lane.waiting.then(() => null),
  ]);
  if (first !== null) {
    endExportLane(lane, null);
    if ("error" in first) throw first.error;
    return first.result;
  }
  const files = exportLaneFiles(lane);
  void work.then(
    (result) => settleLane(lane, result),
    (error: unknown) =>
      settleLane(lane, {
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      }),
  );
  return awaitingReply(
    files,
    files[0]?.question ?? "",
    args.media_refs !== undefined || args.clip_ids !== undefined,
  );
}

/** How a request ended whose caller was answered while it waited on the person. Its files that were not admitted end in
 *  manage_exports as the request did, and each is reported as any refused export is: the call's own trace saw only the
 *  answer that it was waiting, so nothing else reports them. */
function settleLane(lane: Lane, result: Result): void {
  if (result.ok !== false) {
    endExportLane(lane, null);
    return;
  }
  const facts = (result as { export_refusal?: ExportRefusalFacts }).export_refusal;
  const status = facts?.status ?? "blocked";
  const error = String(result.error ?? "");
  const ended = endExportLane(lane, status === "blocked" ? "failed" : status, error);
  if (ended.length === 0) return;
  const elapsed = Math.max(0, Date.now() - lane.openedAt);
  void import("../api/exportEvents")
    .then(({ reportExport }) => {
      for (const file of ended)
        void reportExport(
          refusalReport(facts, { elapsed_ms: elapsed, operation: file.operation, error }),
        ).catch(() => undefined);
    })
    .catch(() => undefined);
}

/** The `export` tool: separate files when the call names any, else the whole timeline. `retrying` is the chat
 *  card's Try again (render.ts retryOf), never a tool argument; so is `placed`, the folder the person chose for it
 *  instead of the one the call named. */
export async function exportTool(
  args: Args,
  ctx: ClientToolContext | null,
  retrying?: {
    from: Rung;
    minRung: Rung;
    processor?: true;
    plain?: true;
    unsegmented?: true;
    frugal?: true;
    restart?: RestartLink;
  },
  placed?: MovedTo,
): Promise<Result> {
  let result: Result;
  let status: "blocked" | "declined" | "cancelled" = "blocked";
  let workload: import("./renderPlan").RenderWorkload | undefined;
  let story: ExportStory | undefined;
  try {
    result = await runWithMoves(
      (moved) =>
        args.media_refs !== undefined || args.clip_ids !== undefined
          ? exportItemsTool(args, ctx)
          : exportTimelineTool(args, ctx, retrying, moved),
      placed,
    );
  } catch (error) {
    if (error instanceof ExportRequestError) {
      status = error.status;
      workload = error.workload;
      story = error.story;
    }
    result =
      error instanceof ExportRequestError && error.result
        ? error.result
        : { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
  if (result.ok === false) {
    if (ctx?.signal?.aborted || (ctx && !ctx.store.sessionLive())) status = "cancelled";
    // Which limit refused it (the temporary-space allowance, say), and how the story ended.
    const limit = status === "blocked" ? limitThatFired(String(result.error ?? ""), {}) : undefined;
    if (story) {
      if (limit && limit !== "other")
        story.trace.record("guard_tripped", limit === "os" ? "os_refusal" : limit);
      story.trace.record("outcome", status);
    }
    const facts: ExportRefusalFacts = {
      status,
      width: workload?.width,
      height: workload?.height,
      visual_layers: workload?.peakVisualLayers,
      ...(story
        ? { trace: story.trace.snapshot(), started_by: ctx?.origin ? "chat" : "elsewhere" }
        : {}),
      ...(limit ? { limit } : {}),
    } as ExportRefusalFacts;
    result = { ...result, ...(status === "declined" ? { declined: true } : {}) };
    Object.defineProperty(result, "export_refusal", { value: facts });
  }
  return result;
}

type Planned =
  | { kind: "media"; ref: string; src: string; filename: string; path: string; stage: string }
  | {
      kind: "clip";
      clipId: string;
      seconds: number;
      filename: string;
      path: string;
      stage: string;
      plan: RenderPlan;
    };

async function exportItemsTool(args: Args, ctx: ClientToolContext | null): Promise<Result> {
  if (!ctx) return { ok: false, error: "client tool runtime not ready" };
  if (!ctx.store.canRename)
    return {
      ok: false,
      error: "export requires atomic destination-volume staging on this platform",
    };
  if (typeof args.output_path === "string" && args.output_path.trim())
    return {
      ok: false,
      error: "output_path names ONE file; separate files go into output_dir, a folder.",
    };
  const refs: string[] = [];
  const clipIds: string[] = [];
  for (const [key, out] of [
    ["media_refs", refs],
    ["clip_ids", clipIds],
  ] as const) {
    const v = args[key];
    if (v === undefined) continue;
    if (!Array.isArray(v) || v.some((x) => typeof x !== "string" || !x.trim()))
      return { ok: false, error: `${key} must be a list of ids.` };
    if (!v.length)
      return { ok: false, error: `${key} is empty; omit it to export the whole timeline.` };
    for (const s of v as string[]) if (!out.includes(s.trim())) out.push(s.trim());
  }
  if (refs.length + clipIds.length > MAX_EXPORT_ITEMS)
    return {
      ok: false,
      error: `one export delivers at most ${MAX_EXPORT_ITEMS} files (asked for ${refs.length + clipIds.length}); split the request.`,
    };
  const folder = await exportFolder(ctx.store, args.output_dir, ctx.signal);
  if (!folder.ok) return folder;
  // Every look at the library and its files below is a check of the export's start, which its Cancel ends with no deadline
  // (exportReads.ts `checkForExport`): a Cancel is never read as a file that is missing or offline.
  const rows = await checkForExport(ctx.signal, () => ctx.store.listClips());

  // Library files: each one the library knows, and on disk now.
  const media: { ref: string; src: string; stem: string; ext: string }[] = [];
  for (const ref of refs) {
    // Still being made, or failed: said the way every tool says it (with when to come back, and
    // who will or will not tell the caller), and with the provider's reason when it failed.
    if (await checkForExport(ctx.signal, () => ctx.store.pendingMedia(ref)))
      return checkForExport(ctx.signal, () =>
        unresolvedRefError(ctx, ref, "", undefined, "deliver"),
      );
    const importingEarly = importingMatch(ctx.store, ref);
    const src = await checkForExport(ctx.signal, () => ctx.store.resolveMediaRef(ref));
    if (!src) {
      // A file the person is still importing is on its way in: the name is right (UJ-088).
      const importing = importingRefError(ctx, ref, "deliver", importingEarly);
      if (importing) return { ok: false, error: importing };
      const known = rows.some((c) => c.id === ref || c.filename === ref);
      return {
        ok: false,
        error: known
          ? `${ref} is offline: its file was moved or deleted. Relink it in the library, then export again.`
          : `${ref} is not in the library. media_refs take library ids (media_...); import a file first.`,
      };
    }
    const id = await checkForExport(ctx.signal, () => ctx.store.toMediaRef(src));
    const display = String(rows.find((c) => c.id === id)?.filename ?? src.split(/[\\/]/).pop());
    media.push({
      ref,
      src,
      stem: safeName(display.replace(/\.[^.]+$/, ""), "media"),
      ext: src.match(/\.[A-Za-z0-9]{1,10}$/)?.[0] ?? "",
    });
  }

  // Timeline clips: one snapshot, checked the way an export of the whole timeline is checked.
  const clips: { clipId: string; from: number; to: number; stem: string }[] = [];
  let loaded: {
    seconds: Timeline;
    branding?: import("./branding").Branding;
    warnings: string[];
    admission: import("./render").RenderAdmission;
    engine: import("./exportOptions").ExportEngine;
    request: import("./exportEncoder").ModeRequest;
  } | null = null;
  let fps = 30;
  if (clipIds.length) {
    const raw = await checkForExport(ctx.signal, () => loadTimeline(ctx.store).catch(() => null));
    // A stale id is the more specific problem, so it is named before any check of the whole.
    if (raw) {
      const ids = new Set((raw.tracks ?? []).flatMap((t) => (t.clips ?? []).map((c) => c.id)));
      const gone = clipIds.find((id) => !ids.has(id));
      if (gone) return { ok: false, error: missingClip(gone).message };
    }
    const offline = await offlineSources(ctx, raw);
    if (offline.length)
      return {
        ok: false,
        error:
          `${offline.length} media file${offline.length > 1 ? "s are" : " is"} offline ` +
          `(${offline.join(", ")}). Relink ${offline.length > 1 ? "them" : "it"} in the library, then export again.`,
      };
    const l = await loadForRender(ctx, "deliverable");
    if (!l.ok) return l.result;
    loaded = l;
    fps = Math.trunc(canvasFps(l.seconds));
    const all = (l.seconds.tracks ?? []).flatMap((t) => t.clips ?? []);
    for (const id of clipIds) {
      const c = all.find((x) => x.id === id);
      if (!c) return { ok: false, error: missingClip(id).message };
      const from = Math.round(Number(c.timeline_in) * fps);
      const to = Math.round(Number(c.timeline_out) * fps);
      clips.push({ clipId: id, from, to, stem: safeName(await clipName(ctx, c, rows), "clip") });
    }
  }

  // Names: numbered in the order asked when the call delivers more than one file.
  const total = media.length + clips.length;
  const width = Math.max(2, String(total).length);
  const numbered = (i: number, stem: string): string =>
    total > 1 ? `${String(i + 1).padStart(width, "0")} ${stem}` : stem;
  const taken = new Set<string>();
  const planned: Planned[] = [];
  const stageOf = (path: string): string => stagingPathFor(path);
  let i = 0;
  for (const m of media) {
    const { filename, path } = await freeName(
      ctx.store,
      folder.dir,
      numbered(i++, m.stem),
      m.ext,
      taken,
      ctx.signal,
    );
    if (isDestinationReserved(path)) return busy(filename);
    planned.push({ kind: "media", ref: m.ref, src: m.src, filename, path, stage: stageOf(path) });
  }
  for (const c of clips) {
    const { filename, path } = await freeName(
      ctx.store,
      folder.dir,
      numbered(i++, c.stem),
      ".mp4",
      taken,
      ctx.signal,
    );
    if (isDestinationReserved(path)) return busy(filename);
    const stage = stageOf(path);
    // The owner's rule for a clip on its own: the watermark, and no end card.
    const branding = loaded!.branding
      ? { ...loaded!.branding, endcard: null, endcardDuration: 0 }
      : undefined;
    const clipOptions: ExportOptions = {
      engine: loaded!.engine,
      resolution: args.resolution as ExportOptions["resolution"],
      quality: args.quality as ExportOptions["quality"],
      fps: typeof args.fps === "number" ? args.fps : undefined,
      ...(args[CHIP_OFF_ARG] === "off" ? { chipOff: true } : {}),
      branding,
      range: { from: c.from, to: c.to },
      // Each picture is decoded once and fitted once here too (art-daddy/backlog#315), under the same switch as the whole timeline's.
      ...(readLeanFlags().stills ? { holdPictures: true } : {}),
    };
    // The same rule as the whole timeline's, decided for this clip's own length and picture. A clip on its own keeps 0.27.0's recipe (Phase 3a) apart from its
    // pictures: it has no Try again that could fall back to it, so the other lean render paths are for the Export dialog's whole-timeline exports only.
    const plan = buildRenderCommand(loaded!.seconds, stage, {
      ...clipOptions,
      ...(await encoderOptions(
        ctx,
        { seconds: loaded!.seconds, request: loaded!.request },
        clipOptions,
      )),
    });
    plan.warnings.push(...loaded!.warnings);
    planned.push({
      kind: "clip",
      clipId: c.clipId,
      seconds: (c.to - c.from) / fps,
      filename,
      path,
      stage,
      plan,
    });
  }

  const batch = `exports_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const delivered: Result[] = [];
  // What each rendered clip is expected to take (a copy renders nothing), in the order they run.
  const expectations: Array<Expectation | undefined> = [];
  try {
    const requests: ExportSpec[] = [];
    for (const p of planned) {
      const request: ExportSpec =
        p.kind === "media"
          ? {
              store: ctx.store,
              dependencies: [p.src],
              destPath: p.path,
              stagePath: p.stage,
              filename: p.filename,
              origin: ctx.origin,
              via: exportVia(ctx),
              submissionSignal: ctx.signal,
              copyOf: p.ref,
              batch,
              run: async () => {
                await ctx.store.copyFile(p.src, p.stage);
                return { warnings: [] };
              },
            }
          : await prepareRenderSubmission(ctx, {
              plan: p.plan,
              admission: loaded!.admission,
              destPath: p.path,
              stagePath: p.stage,
              filename: p.filename,
              quality: String(args.quality ?? ""),
              batch,
            });
      requests.push({
        ...request,
        ...(typeof args.output_dir === "string" && args.output_dir.trim()
          ? { outputDirectory: folder.dir }
          : {}),
      });
    }
    const submitted = await submitExports(requests);
    for (let index = 0; index < planned.length; index++) {
      const p = planned[index];
      const sub = submitted[index];
      if (p.kind === "clip") expectations.push(sub.expected);
      delivered.push({
        job_id: sub.job_id,
        saved_to: p.filename,
        ...(p.kind === "media"
          ? { media_ref: p.ref }
          : { clip_id: p.clipId, duration_s: Math.round(p.seconds * 1000) / 1000 }),
        queue_position: sub.queue_position,
      });
    }
  } catch (error) {
    if (error instanceof ExportRequestError) {
      for (let index = 0; index < error.submitted.length; index++) {
        const item = planned[index];
        const submission = error.submitted[index];
        delivered.push({
          job_id: submission.job_id,
          saved_to: item.filename,
          queue_position: submission.queue_position,
          ...(item.kind === "media"
            ? { media_ref: item.ref }
            : { clip_id: item.clipId, duration_s: Math.round(item.seconds * 1000) / 1000 }),
        });
      }
    }
    const result = {
      ok: false,
      error: refusalMessage(error),
      ...(delivered.length ? { exports: delivered } : {}),
    };
    if (error instanceof ExportRequestError) {
      error.result = result;
      throw error;
    }
    return result;
  } finally {
    sealExportBatch(batch);
  }

  const rendered = planned.filter((p) => p.kind === "clip");
  const note = [
    `Saving ${planned.length} file${planned.length > 1 ? "s" : ""} to ${folder.label}.`,
    rendered.length < planned.length ? "Library files are copied as they are." : "",
    rendered.length && loaded?.branding?.watermark
      ? "Each clip from the timeline carries the ArtDaddy watermark (no end card)."
      : "",
    // The clips run one after another: how long all of them are expected to take, or nothing when any has no estimate. Told only when it is a time worked out from
    // this PC's own earlier exports: a total with a guess in it is a guess, and a guess is not told.
    rendered.length ? describeExpectedForAssistant(totalExpectation(expectations), "all") : "",
  ]
    .filter(Boolean)
    .join(" ");
  return {
    ok: true,
    status: Number(delivered[0]?.queue_position ?? 0) > 0 ? "queued" : "exporting",
    exports: delivered,
    folder: folder.label,
    warnings: [...new Set(rendered.flatMap((p) => p.plan.warnings))],
    note,
  };
}

/** What the assistant is told about a refused request: the reason and, for a folder the computer would not
 *  make, what to do about it. The person looking at the Export card is told the reason alone. */
function refusalMessage(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  if (!message.startsWith(FOLDER_REFUSAL)) return message;
  return `${message.replace(/[.\s]+$/, "")}. Nothing was exported. Don't retry that folder: tell the user, and offer to put the files in their Downloads folder instead (leave output_dir out).`;
}

function busy(filename: string): Result {
  return {
    ok: false,
    error: `an export to ${filename} is already queued or running; wait for it, or check it with manage_exports.`,
  };
}

/** What a clip is called: its media's library name, or the words of a caption. */
async function clipName(
  ctx: ClientToolContext,
  c: Record<string, unknown>,
  rows: LibraryClip[],
): Promise<string> {
  if (c.kind === "text") {
    const words = Array.isArray(c.content)
      ? c.content.map((x) => String((x as { text?: unknown }).text ?? "")).join(" ")
      : String(c.text ?? "");
    return words.trim().split(/\s+/).slice(0, 6).join(" ");
  }
  const ref = String(c.media_ref ?? "");
  const id = await checkForExport(ctx.signal, () => ctx.store.toMediaRef(ref));
  const name = String(rows.find((r) => r.id === id)?.filename ?? ref.split(/[\\/]/).pop() ?? "");
  return name.replace(/\.[^.]+$/, "");
}
