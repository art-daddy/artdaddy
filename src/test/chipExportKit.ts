// The pieces every journey of a graphics-chip export shares: a project on a fake disk, the app process played by FakeJobs, a chip the
// test decides about, and the words the app process prints when an encoder fails. The test files that use it mock `./chipTest` and
// `../api/exportEvents` themselves (vi.mock is per file).
import { createHash } from "node:crypto";
import { vi } from "vitest";

import { useExportJob } from "../store/exportJob";
import { findChip, markChipSuspect, type ChipVerdict } from "../timeline/chipTest";
import { AS_STORED_ENTRIES } from "../timeline/decodedFrames";
import { ensureTimeline } from "../timeline/engine";
import {
  dismissExport,
  localDeliveryPort,
  whenExportEnds,
  whenExportsSettle,
} from "../timeline/exportQueue";
import { addClipsTool } from "../timeline/placement";
import { exportTimelineTool } from "../timeline/render";
import { agentToolContext } from "../tools/agentStore";
import type { CommandResult, CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import { __setJobSupervisor } from "../tools/jobSupervisor";
import { joinPath, ProjectStoreAccess } from "../tools/store";
import { FakeJobs } from "./fakeJobs";
import { MemFs, registerTestDocument } from "./timelineKit";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type Any = any;

export const DIR = "C:/proj";
export const DEST = "C:/Users/test/Downloads/proj.mp4";
export const DEST_LONG = "C:/Users/test/Downloads/long.mp4";
export const GIB = 1024 ** 3;

export class Fs extends MemFs {
  async rename(from: string, to: string): Promise<void> {
    const v = this.files.get(joinPath(from));
    if (v === undefined) throw new Error(`ENOENT ${from}`);
    this.files.delete(joinPath(from));
    this.files.set(joinPath(to), v);
  }
  async remove(p: string): Promise<void> {
    this.files.delete(joinPath(p));
  }
  async copyFile(from: string, to: string): Promise<void> {
    const value = this.files.get(joinPath(from));
    if (value === undefined) throw new Error(`ENOENT ${from}`);
    this.files.set(joinPath(to), value);
  }
  async readBytes(p: string): Promise<Uint8Array> {
    const v = this.files.get(joinPath(p));
    if (v === undefined) throw new Error(`ENOENT ${p}`);
    return new TextEncoder().encode(String(v));
  }
  async probeMedia(p: string, headBytes: number) {
    const bytes = await this.readBytes(p);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    return {
      id12: sha256.slice(0, 12),
      sha256,
      size: bytes.length,
      head: bytes.slice(0, headBytes),
    };
  }
}

export const settleTick = () => new Promise((resolve) => setTimeout(resolve, 0));
export async function flush(turns = 20): Promise<void> {
  for (let turn = 0; turn < turns; turn++) await settleTick();
}

/** What the app process prints for an encoder that falls over mid-export, and for a PC that ran short of memory: since 16 Dec 2026
 *  the app stops no export for memory itself, so that is the system's own end of a worker (Windows ends one it could not give
 *  memory with STATUS_NO_MEMORY; Linux and macOS end one with SIGKILL), after the worker's measured peak. */
export const DRIVER_ERROR =
  "native render failed: [h264_amf @ 0000028f] Error submitting video frame to the encoder\n";
export const resident = (peak: number): string =>
  `native render resident: ${JSON.stringify({ limit: 3.5 * GIB, sampled_peak: peak, workers_at_peak: [] })}\n`;
export const MEMORY_SHORT =
  `native render resident: ${JSON.stringify({ sampled_peak: 1.2 * GIB, workers_at_peak: [] })}\n` +
  "native render failed: worker exited with exit code: 0xc0000017\n";

/** The app process's own word on how an export's worker ended (src-tauri/src/jobs/stream.rs `encoder_diagnostics`), printed once
 *  that worker has gone: what the one rule for a chip's failure reads when the encoder said nothing. `chip` says whether the worker
 *  ran a graphics chip's encoder: on an export that runs on a chip, the worker that writes the file does (the default), a part of a
 *  sequence does not, a segment does although it does not write the file, and the join that copies the segments does not. */
export const encoderEnd = (
  ended: string,
  final = true,
  status = "signal 11",
  chip = final,
): string => `native render encoder: ${JSON.stringify({ ended, final, chip, status })}\n`;

/** A final encoder that dies printing nothing (a graphics chip's encoder can), as the app process reports the run on each engine:
 *  the one worker's own exit, or on the streamed engine the part whose pipe found the encoder gone. Neither names the encoder; only
 *  the app process's own word says that it faulted. */
export const SILENT_CRASH: Readonly<Record<"file-sequence-v1" | "partition-pipes-v1", string>> = {
  "file-sequence-v1":
    resident(640 * 1024 * 1024) +
    encoderEnd("faulted") +
    "native render failed: worker exited with signal: 11 (SIGSEGV)\n",
  "partition-pipes-v1":
    resident(640 * 1024 * 1024) +
    encoderEnd("faulted") +
    "native streaming render failed: producer 1 failed: streaming pipe cancelled\n",
};

/** What ffmpeg prints as it goes: `frame` frames made, `ms` milliseconds of the project in. */
export const progressBlock = (frame: number, ms: number): string =>
  `frame=${frame}\nfps=30\nout_time_us=${ms * 1000}\nspeed=1.0x\nprogress=continue\n`;

export const amdChip = (): ChipVerdict => ({
  maker: "amd",
  adapter: { maker: "amd", device: "15bf", driver: "32.0.1" },
  sizeClass: "hd",
  ok: true,
  result: "passed",
  ssimMilli: 870,
  ms: 1800,
});

export const codecOf = (spec: { args: string[] }): string =>
  spec.args[spec.args.lastIndexOf("-c:v") + 1];
export const encoderOf = (spec: { meta: Record<string, unknown> }): string =>
  ((spec.meta.telemetry as Any).choice?.encoder ?? "x264") as string;
export const rungOf = (spec: { meta: Record<string, unknown> }): number =>
  ((spec.meta.telemetry as Any).plan?.rung ?? 0) as number;
export const story = (report: Any): string[] =>
  (report.trace as Any[]).map((e) => (e.v ? `${e.e}:${e.v}` : e.e));

/** The exports whose finished file's picture the page's check finds broken ({@link failTheCheckOf}), for each app process. */
const brokenPictures = new WeakMap<FakeJobs, Set<string>>();

/** What the desktop runner hands back when the system refuses to start a program (tauri.ts `sidecar_run`): no exit code, nothing
 *  printed, and the refusal in the runner's words. Windows refused the check's ffprobe so, with the file of a successful AMD export
 *  waiting for it (review 187-r3, round 8). */
export const START_REFUSED: CommandResult = {
  code: -1,
  stdout: "",
  stderr: "spawn failed: Not enough quota is available to process this command. (os error 1816)",
};

/** The page's check of an export's finished file, made impossible at one of its runs of ffprobe ({@link stopTheCheckOf}). */
interface UnmadeCheck {
  at: "count" | "decode";
  result: CommandResult;
  answered: number;
}
const unmadeChecks = new WeakMap<FakeJobs, Map<string, UnmadeCheck>>();

/** Which of the check's runs of ffprobe `args` is: the count of the frames reads every packet and decodes none; a decode counts both. */
const checkRunOf = (args: readonly string[]): UnmadeCheck["at"] | null =>
  args.includes("-count_frames") ? "decode" : args.includes("-count_packets") ? "count" : null;

/** A project of one clip on a fake disk, the app process played by FakeJobs, and the export tool in front of it. */
export async function setupExport() {
  const fs = new Fs();
  const store = new ProjectStoreAccess(DIR, fs);
  registerTestDocument(DIR);
  await ensureTimeline(store);
  let jobs: FakeJobs | undefined;
  const runner: CommandRunner = {
    run: async (program, args): Promise<CommandResult> => {
      if (program === "ffprobe") {
        // The load's fresh read of whether ffmpeg adds a filter of its own to the source (decodedFrames.ts): an ordinary file, so the export
        // keeps the graph of a clip whose picture size changes.
        if (args.includes(AS_STORED_ENTRIES))
          return { code: 0, stdout: '{"streams":[{}],"frames":[{"width":1920}]}', stderr: "" };
        const spec = jobs?.submitted.find((submitted) => submitted.meta.stagePath === args.at(-1));
        const unmade = jobs && spec ? unmadeChecks.get(jobs)?.get(spec.id) : undefined;
        if (unmade && checkRunOf(args) === unmade.at) {
          unmade.answered += 1;
          return { ...unmade.result };
        }
        const plan = spec?.meta.plan as
          | {
              duration: number;
              audioExpected: boolean;
              output: { width: number; height: number; fps: number };
            }
          | undefined;
        const output = plan?.output ?? { width: 1920, height: 1080, fps: 30 };
        const duration = plan?.duration ?? 2;
        const frames = Math.ceil(duration * output.fps);
        // A file whose picture is broken holds every frame and decodes one picture short (failTheCheckOf).
        const broken = !!jobs && !!spec && brokenPictures.get(jobs)?.has(spec.id) === true;
        return {
          code: 0,
          stdout: JSON.stringify({
            streams: [
              {
                codec_type: "video",
                width: output.width,
                height: output.height,
                avg_frame_rate: `${output.fps}/1`,
                nb_read_frames: String(broken ? frames - 1 : frames),
                nb_read_packets: String(frames),
                duration: String(duration),
              },
              ...(plan?.audioExpected ? [{ codec_type: "audio", duration: String(duration) }] : []),
            ],
            format: { duration: String(duration) },
          }),
          stderr: "",
        };
      }
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  await addClipsTool(
    { entries: [{ media_ref: "a.mp4", timeline_in: 0, timeline_out: 60 }] },
    { store, runner },
  );
  jobs = new FakeJobs();
  jobs.delivery = localDeliveryPort(store);
  jobs.onStart = (spec) => fs.writeTextFile(String(spec.meta.stagePath), "a whole video");
  __setJobSupervisor(jobs);
  const base: ClientToolContext = { store, runner };
  const exportNow = async (name?: string) =>
    (await exportTimelineTool(
      name ? { name } : {},
      agentToolContext(base, new AbortController().signal),
    )) as Any;
  /** The same request from an outside assistant (MCP). The pre-start check warns such a request before a long or slow export; the menu's own request is not
   *  warned, because the dialog has just shown the estimate (exportQuestions.ts). */
  const exportFromAssistant = async (name?: string) =>
    (await exportTimelineTool(
      name ? { name } : {},
      agentToolContext({ ...base, surface: "mcp" }, new AbortController().signal),
    )) as Any;
  const nextPage = () => ({ store: new ProjectStoreAccess(DIR, fs), runner });
  return { fs, store, jobs, exportNow, exportFromAssistant, nextPage };
}
export type ExportRig = Awaited<ReturnType<typeof setupExport>>;

/** A project this PC has measured to take ten minutes on the processor (a long export; the app uses a chip that passed whatever the length). Leaves
 *  the chip lookup answering with `chip` (a proven AMD chip unless told otherwise), and no trace of the measuring export on the card
 *  or in the list. The lookup says the chip is still fine after it stopped an export, as the 0.27.0 journeys do (a restart must not
 *  depend on it); `honourSetAside` makes it answer as the real one does, with a chip that failed an export set aside. */
export async function longProject(
  chip: ChipVerdict | null = amdChip(),
  options: { honourSetAside?: boolean } = {},
): Promise<ExportRig> {
  const t = await setupExport();
  const first = await t.exportNow("first");
  await flush();
  const calibration = (t.jobs.submitted[0].meta.telemetry as Any).calibration;
  t.jobs.exit(first.job_id, 0);
  await whenExportEnds(first.job_id);
  await whenExportsSettle();
  dismissExport(first.job_id);
  useExportJob.getState().rememberCalibration({
    ...calibration,
    elapsedSeconds: 600,
    finalBytes: 50_000_000,
    memoryBytes: 1_000_000_000,
    temporaryBytes: 0,
  });
  vi.mocked(findChip).mockClear();
  vi.mocked(findChip).mockImplementation(async () => ({
    chip: options.honourSetAside && vi.mocked(markChipSuspect).mock.calls.length > 0 ? null : chip,
    events: [],
  }));
  return t;
}

/** Holds the restart's start at the moment its delivery intent is prepared, which comes only after the app has decided to start the
 *  export again: the gap in which the first attempt's row says it is starting again. `arm()` just before the first attempt fails;
 *  `release()` lets the start go on. */
export function holdTheRestart(t: { jobs: FakeJobs }) {
  let armed = false;
  let held = false;
  let open!: () => void;
  const gate = new Promise<void>((resolve) => (open = resolve));
  const delivery = t.jobs.delivery!;
  const prepare = delivery.prepare.bind(delivery);
  delivery.prepare = async (...args) => {
    if (armed && !held) {
      held = true;
      await gate;
    }
    return prepare(...args);
  };
  return { arm: () => (armed = true), release: () => open() };
}

/** Makes the page's own check of the finished file (render.ts `validateRendered`) find the picture of the first export broken: the file
 *  holds every frame and one of them does not decode, as a chip's encoder can leave it. Its restart is a new job, and its file passes. */
export function failTheCheckOf(t: { jobs: FakeJobs }, jobId: string): void {
  const broken = brokenPictures.get(t.jobs) ?? new Set<string>();
  broken.add(jobId);
  brokenPictures.set(t.jobs, broken);
}

/** Makes the page's own check of the export's finished file one that cannot be made: its run of ffprobe `at` (the count of the frames,
 *  or the decode) answers `result` instead of reading the file, a start the system refused unless told otherwise. Nothing is said of
 *  the file's picture. `answered` is how many runs of the check it answered so. */
export function stopTheCheckOf(
  t: { jobs: FakeJobs },
  jobId: string,
  at: UnmadeCheck["at"] = "count",
  result: CommandResult = START_REFUSED,
): { readonly answered: number } {
  const unmade: UnmadeCheck = { at, result, answered: 0 };
  const stopped = unmadeChecks.get(t.jobs) ?? new Map<string, UnmadeCheck>();
  stopped.set(jobId, unmade);
  unmadeChecks.set(t.jobs, stopped);
  return {
    get answered() {
      return unmade.answered;
    },
  };
}

/** Makes the delivery owner refuse the export's file with `message`, as it does for a file that is not the one rendered: a word of the
 *  delivery about the file, not the page's check of its picture. */
export function failTheDeliveryOf(
  t: { jobs: FakeJobs },
  jobId: string,
  message = "export artifact failed verification: the file is not the one rendered",
): void {
  const delivery = t.jobs.delivery!;
  const verify = delivery.verify.bind(delivery);
  delivery.verify = async (id) => {
    if (id === jobId) throw new Error(message);
    return verify(id);
  };
}
