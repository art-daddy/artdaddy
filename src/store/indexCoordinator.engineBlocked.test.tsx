// art-daddy/backlog#274: Windows' code integrity (Smart App Control or another app control policy) refused the speech
// engine on people's PCs in the two ways the field rows show: the start itself was refused (os error 4551), or the
// engine started and Windows ended it with 0xC0E90002 before it printed a word. Each was taken for a failure of the
// file: four clips cost twelve starts and twelve reports, the person saw "Transcription failed (4)" with advice to
// retry, and the assistant was told calling again may work.
//
// What runs for real: the IndexCoordinator (sweeps, attempts, the engine-down rule, the status bar's list),
// transcribe.ts (planning, the audio extraction call, the engine's launch and how its end is read), jobSupervisor's
// runAsJob and jobResult, the StatusBar and what a look tells the assistant. Stand-ins: the engine's process (FakeJobs
// ends each whisper-cli job the way the field rows say), the disk, ffmpeg's output file.
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const { reportAppError, reportTranscription, sourceDurationSeconds, USAGE } = vi.hoisted(() => ({
  reportAppError: vi.fn(),
  reportTranscription: vi.fn(),
  sourceDurationSeconds: vi.fn(async (..._a: unknown[]) => 0),
  // One object: the status bar reads it through useSyncExternalStore, which re-renders whenever it changes.
  USAGE: { metered: false },
}));
vi.mock("../api/appEvents", async (orig) => ({
  ...(await orig<object>()),
  reportAppError,
  reportTranscription,
}));
vi.mock("@tauri-apps/api/path", () => ({ resolveResource: async () => "C:/res/fonts" }));
vi.mock("../preview/mediaProxy", () => ({ processImportedMedia: vi.fn(async () => false) }));
vi.mock("../preview/resolve", () => ({ clearSourceUrlCache: vi.fn() }));
vi.mock("../tools/loudness", () => ({
  measureLoudness: vi.fn(async () => ({
    integrated_lufs: -23,
    true_peak_dbtp: -23,
    rms_dbfs: -26,
  })),
}));
vi.mock("../timeline/placement", async (orig) => ({
  ...(await orig<object>()),
  sourceHasAudio: vi.fn(async () => true),
  sourceDurationSeconds,
}));
vi.mock("../api/usage", () => ({
  creditsTitle: () => "",
  formatCredits: (n: number) => String(n),
  getUsage: () => USAGE,
  refreshUsage: async () => undefined,
  subscribeUsage: () => () => undefined,
}));

import StatusBar from "../components/StatusBar";
import { FakeJobs } from "../test/fakeJobs";
import { __resetJobSupervisor, __setJobSupervisor, type JobSpec } from "../tools/jobSupervisor";
import { allowEngineStarts } from "../tools/speechEngineStart";
import { WHISPER_MODELS, whisperModelPath } from "../tools/transcribe";
import { failedTranscript } from "../tools/transcriptWait";
import { __resetWorkGate } from "../tools/workGate";
import type { Timeline } from "../timeline/model";
import { IndexCoordinator } from "./indexCoordinator";
import {
  __resetSpeechFailures,
  ENGINE_FAILURE_ID,
  retrySpeechFailures,
  useSpeechFailures,
} from "./speechFailures";

const DIR = "C:/data/projects/p1";
const WORK = "C:/Users/u/AppData/Local/com.artdaddy.app/work/launch-1-1";
const MODEL = whisperModelPath(DIR, "small");

/** How a launch of the engine ends: the two field rows, and an engine that ran and failed on the file. */
interface Ending {
  code: number | null;
  stderr: string;
}
const BLOCKED: Record<string, Ending> = {
  "exit 0xC0E90002 with no output": { code: -1058471934, stderr: "" },
  // jobs.rs ends a job it could not spawn with no exit code and these words; the page reads that as code -1.
  "a refused start, os error 4551": {
    code: null,
    stderr:
      "could not start whisper-cli: An Application Control policy has blocked this file. (os error 4551)",
  },
};
const FILE_FAILED: Ending = {
  code: 3,
  stderr:
    "whisper_init_from_file_with_params_no_state: loading model from 'small'\nerror: failed to read audio data\n",
};
const STARTED_JSON = JSON.stringify({
  result: { language: "en" },
  transcription: [
    {
      offsets: { from: 0, to: 1000 },
      text: " Hello",
      tokens: [{ text: " Hello", offsets: { from: 0, to: 1000 }, p: 0.9 }],
    },
  ],
});

/** A project of `nFiles` clips whose every whisper-cli launch ends as `end(spec)` says. */
function rig(nFiles: number, end: (spec: JobSpec, nth: number) => Ending | "transcript") {
  const files = new Set<string>([MODEL]);
  const texts = new Map<string, string>();
  const kept = new Map<string, unknown>();
  const clips = Array.from({ length: nFiles }, (_, i) => ({
    id: `m${i}`,
    path: `library/clip${i}.mp4`,
    filename: `clip${i}.mp4`,
  }));
  const store = {
    projectDir: DIR,
    listClips: vi.fn(async () => clips),
    readClips: vi.fn(async () => clips),
    resolveRef: vi.fn(async (r: string) => (/^[A-Za-z]:\//.test(r) ? r : `${DIR}/${r}`)),
    offlineMedia: vi.fn(async () => null),
    fileIdentity: async (src: string) => `file:${src}`,
    appCache: async () => ({
      get: async (ns: string, key: string) => kept.get(`${ns}|${key}`) ?? null,
      put: async (ns: string, key: string, value: unknown) => (
        kept.set(`${ns}|${key}`, value),
        true
      ),
    }),
    prepareWork: async (rel: string) => `${WORK}/${rel}`,
    exists: async (p: string) => files.has(p),
    readText: async (p: string) => texts.get(p) ?? "",
    writeText: async (p: string, s: string) => (files.add(p), void texts.set(p, s)),
    canRename: true,
    rename: async (from: string, to: string) => {
      files.delete(from);
      files.add(to);
    },
    remove: async (p: string) => void files.delete(p),
    byteSize: async (p: string) => (p === MODEL ? WHISPER_MODELS.small.bytes : 0),
    probeMedia: async () => ({
      id12: WHISPER_MODELS.small.sha256.slice(0, 12),
      sha256: WHISPER_MODELS.small.sha256,
      size: WHISPER_MODELS.small.bytes,
      head: new Uint8Array(),
    }),
    canStreamDownload: true,
    appendBytes: async () => true,
  };
  const runner = {
    run: vi.fn(async (program: string, args: string[]) => {
      if (program !== "ffmpeg") return { code: 1, stdout: "", stderr: `no ${program} here` };
      files.add(args[args.length - 1]);
      return { code: 0, stdout: "", stderr: "" };
    }),
  };
  const jobs = new FakeJobs();
  let nth = 0;
  jobs.onStart = (spec) => {
    if (spec.program !== "whisper-cli") return;
    const how = end(spec, nth++);
    queueMicrotask(() => {
      if (how !== "transcript") return jobs.exit(spec.id, how.code, how.stderr);
      // The engine ran: it writes each file's words where `-of` says, and prints its timings.
      spec.args.forEach((a, i) => {
        if (a !== "-of") return;
        files.add(`${spec.args[i + 1]}.json`);
        texts.set(`${spec.args[i + 1]}.json`, STARTED_JSON);
      });
      jobs.exit(spec.id, 0, "whisper_print_timings:    total time =  1000.00 ms\n");
    });
  };
  __setJobSupervisor(jobs);
  const launches = (): JobSpec[] => jobs.submitted.filter((j) => j.program === "whisper-cli");
  const coordinator = new IndexCoordinator(
    store as never,
    async () => runner as never,
    vi.fn(),
    vi.fn(),
  );
  return { store, runner, jobs, launches, coordinator };
}

const timeline = (): Timeline =>
  ({ canvas: { width: 1, height: 1, fps: 30 }, tracks: [] }) as never;

/** Wait until nothing more happens for `quietMs`. */
async function quiet(probe: () => number, quietMs = 150, maxMs = 5000): Promise<void> {
  const t0 = Date.now();
  let last = probe();
  let since = Date.now();
  while (Date.now() - t0 < maxMs) {
    await new Promise((r) => setTimeout(r, 10));
    const now = probe();
    if (now !== last) {
      last = now;
      since = Date.now();
    } else if (Date.now() - since >= quietMs) return;
  }
}

async function sweeps(r: ReturnType<typeof rig>, n: number): Promise<void> {
  const probe = (): number => r.jobs.submitted.length * 1000 + reportAppError.mock.calls.length;
  for (let s = 0; s < n; s++) {
    await r.coordinator.sweep(timeline());
    await quiet(probe);
  }
}

const reports = (): string[] => reportAppError.mock.calls.map((call) => String(call[0]));

/** What the person sees at the bottom of the window: the failure's headline, and its tooltip once clicked. */
function statusBar(): { headline: string | null; tip: string | null } {
  render(<StatusBar />);
  const headline = screen.queryByTestId("speech-failure-headline");
  let tip: string | null = null;
  if (headline) {
    fireEvent.click(headline);
    tip = screen.queryByTestId("speech-failure-tip")?.textContent ?? null;
  }
  const seen = { headline: headline?.textContent ?? null, tip };
  cleanup();
  return seen;
}

// The coordinator imports its modules on first use; load them once so the first case's quiet window does not end
// while a module is still being transformed.
beforeAll(async () => {
  await Promise.all([
    import("../preview/mediaProxy"),
    import("../tools/transcribe"),
    import("../tools/loudness"),
    import("../timeline/placement"),
    import("../preview/resolve"),
  ]);
});

beforeEach(() => {
  localStorage.clear();
  allowEngineStarts();
  __resetWorkGate();
  __resetSpeechFailures();
  reportAppError.mockReset();
  reportTranscription.mockReset();
  sourceDurationSeconds.mockReset();
  sourceDurationSeconds.mockResolvedValue(0);
});
afterEach(() => __resetJobSupervisor());

describe("when Windows blocks the speech engine (art-daddy/backlog#274)", () => {
  for (const [name, ending] of Object.entries(BLOCKED)) {
    it(`${name}: four clips start the engine at most 3 times in all, and one notice names the block`, async () => {
      const r = rig(4, () => ending);
      await sweeps(r, 5);

      expect(r.launches().length).toBeGreaterThan(0);
      expect(r.launches().length).toBeLessThanOrEqual(3);
      // Never a failure of the files: no per-file report, no per-file entry, no "try again".
      expect(reports().filter((l) => l.startsWith("index transcript failed"))).toEqual([]);
      expect(reports().filter((l) => l.startsWith("speech_engine_blocked:"))).toHaveLength(1);
      const failures = useSpeechFailures.getState().failures;
      expect(failures.map((f) => [f.id, f.reason, f.blocked])).toEqual([
        [ENGINE_FAILURE_ID, "engine_unavailable", true],
      ]);
      const seen = statusBar();
      expect(seen.headline).toBe("Transcription is off: Windows blocked the speech engine");
      expect(seen.tip).toMatch(/Windows blocked the speech engine on this PC \(Smart App Control/);
      expect(seen.tip).toMatch(/ask whoever manages it to allow ArtDaddy/);
      expect(seen.tip).not.toMatch(/try again|tries it again|Tried \d/i);

      // The assistant asks for the words of a file now: it is told the engine cannot start and not to retry, and
      // nothing is started for it.
      const before = r.launches().length;
      const { runWhisper } = await import("../tools/transcribe");
      const err = await runWhisper(
        { store: r.store, runner: r.runner } as never,
        `${DIR}/library/clip3.mp4`,
      ).catch((e: unknown) => e);
      const told = failedTranscript(err);
      expect(told).toMatchObject({ status: "failed", reason: "engine_unavailable" });
      expect(told.error).toMatch(/Windows blocked the speech engine/);
      expect(told.note).toMatch(/Do not retry/);
      expect(told.note).not.toMatch(/may work/);
      expect(r.launches().length).toBe(before);
      r.coordinator.dispose();
    });
  }

  it("one clip: the engine is started once and the person is told at once, and Retry starts it again", async () => {
    const r = rig(1, () => BLOCKED["exit 0xC0E90002 with no output"]);
    await sweeps(r, 3);
    expect(r.launches()).toHaveLength(1);
    expect(statusBar().headline).toBe("Transcription is off: Windows blocked the speech engine");

    // The person allowed it (or wants to see for themselves): Retry puts the clip back.
    retrySpeechFailures();
    await sweeps(r, 1);
    expect(r.launches()).toHaveLength(2);
    expect(statusBar().headline).toBe("Transcription is off: Windows blocked the speech engine");
    r.coordinator.dispose();
  });

  it("short clips that share one run: one start for all of them, never one more for each alone", async () => {
    const r = rig(0, () => BLOCKED["exit 0xC0E90002 with no output"]);
    const { ensureTranscripts, isSpeechEngineUnavailable } = await import("../tools/transcribe");
    const out = await ensureTranscripts(
      { store: r.store, runner: r.runner, background: true } as never,
      [0, 1, 2, 3].map((i) => `C:/m/short-${i}.mp4`),
      "small",
      "en",
    );
    expect(r.launches()).toHaveLength(1);
    expect(r.launches()[0].args.filter((a) => a === "-f")).toHaveLength(4);
    expect(out.map((o) => !o.ok && isSpeechEngineUnavailable(o.error))).toEqual([
      true,
      true,
      true,
      true,
    ]);
    r.coordinator.dispose();
  });

  it("a refusal that passes: once the engine starts, the notice goes and the clip it kept out is transcribed", async () => {
    const r = rig(3, (_spec, nth) =>
      nth === 0 ? BLOCKED["exit 0xC0E90002 with no output"] : "transcript",
    );
    await sweeps(r, 3);
    expect(useSpeechFailures.getState().failures).toEqual([]);
    const byClip = (label: string): number =>
      r.launches().filter((j) => j.meta.label === label).length;
    expect(byClip("clip0.mp4"), "the refused clip is started again").toBeGreaterThanOrEqual(2);
    expect(byClip("clip1.mp4")).toBeGreaterThanOrEqual(1);
    expect(byClip("clip2.mp4")).toBeGreaterThanOrEqual(1);
    r.coordinator.dispose();
  });

  // The opposite direction: an engine that ran and failed on the file is that file's failure, as it always was.
  it("an engine that ran and failed on each file: every file is tried and reported on its own", async () => {
    const r = rig(4, () => FILE_FAILED);
    await sweeps(r, 5);
    expect(r.launches()).toHaveLength(12); // 4 files x 3 attempts
    expect(reports().filter((l) => l.startsWith("index transcript failed"))).toHaveLength(12);
    expect(reports().filter((l) => l.startsWith("speech_engine"))).toEqual([]);
    const failures = useSpeechFailures.getState().failures;
    expect(failures.map((f) => f.reason)).toEqual(Array(4).fill("engine_failed"));
    expect(failures.some((f) => f.id === ENGINE_FAILURE_ID)).toBe(false);
    r.coordinator.dispose();
  });
});
