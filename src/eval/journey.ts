// Journey surface for the eval harness — deterministic stand-ins for the few
// NON-timeline tools a multi-step workflow needs (import, transcript, export).
//
// WHY STAND-INS: the harness is timeline-only precisely so an eval can never
// spend money or hit the network. A workflow eval asks a different question than
// the single-verb scenarios — can the model PLAN and SEQUENCE a job end to end? —
// and that question is answerable without real bytes. Whether ffmpeg actually
// burns the pixels is already proven by the pixel lane (caption.smoke.e2e.ts);
// duplicating it here would only add spend, minutes, and flakiness.
//
// Every stub mirrors the REAL tool's result shape (notably get_transcript's
// `word_format` rows in PROJECT FRAMES) so the model is never taught a fiction.
import type { ClientToolRegistry } from "../tools/registry";
import { clipNoSpeech } from "../tools/noSpeechReply";
import { extOf, kindOf, unsupportedMediaMessage } from "../media/formats";
import { COMPILED_FLAG_DEFAULTS } from "../api/exportFlags";
import { exportDestination } from "../timeline/render";
import { projectFacts } from "../timeline/exportChoiceView";
import {
  AskedOnce,
  chooseReply,
  isPlainCall,
  plainCallDecision,
  startFor,
  type ChooseReply,
} from "../timeline/exportStart";
import type { Timeline } from "../timeline/model";
import { summarizeEstimateWorkload } from "../timeline/renderPlan";
import { readStandInExport } from "./exportCall";
import type { ExportTimes } from "./types";
import { heardVoice, voiceHeardOf } from "./voice";

/** One queued export, as the real tool reports it. */
export interface JourneyExport {
  job_id: string;
  saved_to: string;
  status: "exporting" | "queued" | "cancelled";
  /** The Export window's choice it runs as, and the size of the file it makes (exportCall.ts), as the app's reply and list say them. */
  mode: "quality" | "fast";
  size?: string;
}

/** What the journey stubs recorded, for a scenario's `expectTrace` grader. */
export interface JourneyState {
  imported: { media_ref: string; kind: string; duration_s: number }[];
  exports: JourneyExport[];
}

/** How long every file the import stand-in brings in runs, as its reply says (and as the
 *  harness's ffprobe stand-in then answers for it, so a file placed whole runs this long). */
export const JOURNEY_IMPORT_SECONDS = 10;

/** A fixed word-level transcript for the narration clip the journey seeds.
 *  Rows are [index, text, start_frame, end_frame] at the canvas fps — the real contract. */
export const JOURNEY_WORDS: [number, string, number, number][] = [
  [0, "Welcome", 30, 42],
  [1, "to", 45, 52],
  [2, "the", 55, 62],
  [3, "show", 70, 88],
  [4, "today", 95, 115],
  [5, "we", 120, 127],
  [6, "are", 130, 140],
  [7, "building", 145, 170],
  [8, "something", 175, 200],
  [9, "new", 205, 220],
];

/** The frame the last spoken word starts on (the "dead air starts here" mark). */
export const JOURNEY_LAST_WORD_FRAME = JOURNEY_WORDS[JOURNEY_WORDS.length - 1][2];

/** How long the narration clip runs where a journey seeds it: placed whole from frame 0 (journeys.ts,
 *  gap_languages.ts). */
export const JOURNEY_NARRATION_FRAMES = 300;

/** The narration's entry in get_transcript's answer at `fps`: its words, and where the voice filter heard no voice in
 *  it (the silence after the last word), as the app's reply gives it (voice.ts). */
function narrationEntry(fps: number): Record<string, unknown> {
  const seconds = JOURNEY_NARRATION_FRAMES / fps;
  const spoken = JOURNEY_WORDS.map(([, text, s, e]) => [text, s / fps, e / fps] as const);
  const voice = voiceHeardOf(heardVoice(spoken, seconds));
  const placed = { timeline_in: 0, timeline_out: JOURNEY_NARRATION_FRAMES, source_in: 0 };
  const fields = clipNoSpeech(voice, [0, seconds], placed, fps, JOURNEY_WORDS.length);
  return { clip_id: "narration", track_id: "v1", words: JOURNEY_WORDS, ...fields };
}

/** The media_ref the narration clip in a journey seed points at. */
export const JOURNEY_NARRATION_REF = "media_narration";

/** The real import's refusal of a file whose type the app does not take (tools/import.ts importMediaTool), word for word,
 *  or "" when it takes it. The file is filed under the name given, else the last part of its path or link, and a path's own
 *  type counts too, as in the app. Only a name with an extension is judged: a nameless import was always taken here. */
function refusedImport(a: Record<string, unknown>, src: Record<string, unknown>): string {
  const leaf = (s: string): string => s.replace(/\\/g, "/").split("/").filter(Boolean).pop() ?? "";
  const path = typeof src.path === "string" ? src.path.trim() : "";
  const url = typeof src.url === "string" ? src.url.trim() : "";
  let filename = typeof a.name === "string" ? a.name.trim() : "";
  if (!filename && path) filename = leaf(path);
  else if (!filename && url) {
    try {
      filename = leaf(new URL(url).pathname);
    } catch {
      filename = leaf(url);
    }
  }
  if (!extOf(filename) || kindOf(filename) || (path && kindOf(path))) return "";
  return unsupportedMediaMessage(filename);
}

/** A plain call where the case gives this PC's estimates, as the app applies its rule (timeline/exportItems.ts
 *  plainCallStart): the 'choose' reply that starts nothing, or the call as it starts, `mode` 'fast' where the Export
 *  window would open on Fast. A call that names a setting ends the project's asked-once mark. */
function plainStart(
  call: Record<string, unknown>,
  project: Timeline,
  times: ExportTimes,
  asked: AskedOnce,
): { reply: ChooseReply } | { call: Record<string, unknown> } {
  const PROJECT = "eval";
  if (!isPlainCall(call)) {
    asked.clear(PROJECT);
    return { call };
  }
  const workload = summarizeEstimateWorkload(project);
  const facts = projectFacts(workload, workload.durationSeconds);
  const estimate = (seconds: number) => ({ seconds, guessed: times.guessed, finalBytes: null });
  const estimates = { quality: estimate(times.quality), fast: estimate(times.fast) };
  const rule = startFor(facts, estimates);
  const now = Date.now();
  const decision = plainCallDecision(rule, asked.recent(PROJECT, now));
  if (decision.kind === "choose") {
    const reply = chooseReply(facts, estimates);
    if (reply) {
      asked.mark(PROJECT, now);
      return { reply };
    }
  }
  asked.clear(PROJECT);
  const choice = decision.kind === "start" ? decision.choice : (rule.start ?? "quality");
  return { call: choice === "fast" ? { ...call, mode: "fast" } : call };
}

/** Register the workflow stand-ins. Timeline tools are registered separately and
 *  are the REAL implementations — only these three are stood in for. `timeline` reads the case's
 *  timeline, whose canvas the export's reply sizes its file from (none to read: the reply leaves the size out).
 *  `times` are the case's `exportTimes`. */
export function registerJourneyStubs(
  registry: ClientToolRegistry,
  state: JourneyState,
  fps = 30,
  timeline?: () => Promise<Timeline>,
  times?: ExportTimes,
): void {
  const asked = new AskedOnce();
  registry.register("import_media", async (args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    const src = (a.source ?? {}) as Record<string, unknown>;
    const refused = refusedImport(a, src);
    if (refused) return { ok: false, error: refused };
    const name =
      typeof a.name === "string" && a.name ? a.name : `asset_${state.imported.length + 1}`;
    const from = String(src.path ?? src.url ?? "bytes");
    const kind = kindOf(from) === "audio" ? "audio" : "video";
    const media_ref = `media_${String(name)
      .replace(/[^a-z0-9]+/gi, "_")
      .toLowerCase()}`;
    state.imported.push({ media_ref, kind, duration_s: JOURNEY_IMPORT_SECONDS });
    return { ok: true, media_ref, kind, filename: name, duration_s: JOURNEY_IMPORT_SECONDS };
  });

  registry.register("get_transcript", async () => ({
    ok: true,
    fps,
    timing: "project_frames",
    word_format: ["index", "text", "start_frame", "end_frame"],
    clips: [narrationEntry(fps)],
    word_count: JOURNEY_WORDS.length,
    truncated: false,
    script_preview: JOURNEY_WORDS.map((w) => w[1]).join(" "),
    script_chars: JOURNEY_WORDS.map((w) => w[1]).join(" ").length,
  }));

  // The REAL export is a QUEUED job: it returns `status:'exporting'` and a `job_id`, and the
  // file does not exist yet. A stub that answered "ok, saved_to: final.mp4" taught the model the
  // opposite — that the deliverable was already on disk — which is precisely the fiction that
  // makes the 4x-export verify loop impossible to reproduce here. The destination rules are not
  // re-implemented either: exportDestination is the real one, over a tiny in-memory store, so a
  // relative output_path is refused with the same message the user's app would give.
  const EXPORT_DIR = "C:/Users/eval/Downloads";
  const destStore = {
    projectDir: "C:/projects/eval-project",
    exportPath: async (filename: string) => `${EXPORT_DIR}/${filename}`,
    isDirectory: async (p: string) => p === EXPORT_DIR,
    // A cancelled export leaves nothing on disk — the queue removes the staged file and releases
    // the reservation — so its name is free again. Counting it de-duped the retry to "name 2.mp4"
    // and the model repeated that filename to the user.
    exists: async (p: string) =>
      state.exports.some((e) => e.status !== "cancelled" && `${EXPORT_DIR}/${e.saved_to}` === p),
  };

  registry.register("export", async (args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    if (a.format === "fcpxml")
      return {
        ok: true,
        xml_path: "timeline.xml",
        report_path: "report.md",
        clips_mapped: 0,
        clips_total: 0,
        unmapped: [],
      };

    // The app's door reads the call first (the Export window's Quality or Fast and its Advanced settings) and refuses what it cannot read.
    const project = timeline ? await timeline().catch(() => null) : null;
    let call = a;
    if (times && project && COMPILED_FLAG_DEFAULTS.quick_route) {
      const plain = plainStart(a, project, times, asked);
      if ("reply" in plain) return { ...plain.reply };
      call = plain.call;
    }
    const door = readStandInExport(call, project?.canvas);
    if (!door.ok) return { ok: false, error: door.error };

    const dest = await exportDestination(
      destStore,
      {
        name: String(a.name ?? ""),
        outputPath: a.output_path,
      },
      // The harness plays the export's door with no Cancel.
      undefined,
    );
    if (!dest.ok) return { ok: false, error: dest.error };

    // One encode at a time, and nothing in the harness ever finishes one — which is exactly the
    // state the model has to reason about instead of exporting again to find out.
    const running = state.exports.filter((e) => e.status !== "cancelled").length;
    const job: JourneyExport = {
      job_id: `job_${state.exports.length + 1}`,
      saved_to: dest.filename,
      status: running > 0 ? "queued" : "exporting",
      mode: door.mode,
      ...(door.size ? { size: door.size } : {}),
    };
    state.exports.push(job);
    return {
      ok: true,
      status: job.status,
      job_id: job.job_id,
      queue_position: running,
      format: "mp4",
      saved_to: job.saved_to,
      mode: job.mode,
      ...(job.size ? { size: job.size } : {}),
      duration_s: 10,
      warnings: [],
      ...(dest.defaulted ? { note: "Saving to your Downloads folder." } : {}),
    };
  });

  // Registered so that CHECKING an export is a real option. Without it the only way for a model
  // to find out what happened to a render is to start another one, and the eval would be
  // grading a choice the model was never offered.
  registry.register("manage_exports", async (args) => {
    const a = (args ?? {}) as Record<string, unknown>;
    const action = String(a.action ?? "list");
    // A row says the choice and the size together, once the size is known, as the app's list does (exportQueue.ts).
    if (action === "list")
      return {
        ok: true,
        jobs: state.exports.map(({ mode, size, ...e }) => ({
          ...e,
          tool: "export",
          ...(size ? { mode, size } : {}),
        })),
      };
    if (action === "cancel") {
      const job = state.exports.find((e) => e.job_id === a.job_id);
      if (!job) return { ok: false, error: `no export job '${String(a.job_id)}'.` };
      if (job.status === "cancelled") return { ok: false, error: "that export already finished." };
      job.status = "cancelled";
      return { ok: true, cancelled: job.job_id };
    }
    return { ok: false, error: `unknown action '${action}'.` };
  });
}
