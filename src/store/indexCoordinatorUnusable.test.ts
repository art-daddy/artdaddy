// A file the background indexer can never read is tried once a pass and marked, not tried three times a pass on every
// project open (art-daddy/backlog#746); and a Mac's hidden companion file an older version took in as a clip is never
// asked for at all. The engine is a mock; the store, the app cache and the indexer are the ones that run.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IndexCoordinator } from "./indexCoordinator";
import { __resetSpeechFailures, useSpeechFailures } from "./speechFailures";
import { __resetSpeechJobs } from "./speechJobs";
import { _resetAppCaches } from "../tools/appCache";
import { joinPath, ProjectStoreAccess } from "../tools/store";
import { __resetWorkGate } from "../tools/workGate";
import { CachingMemFs } from "../test/timelineKit";
import type { Timeline } from "../timeline/model";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const {
  processImportedMedia,
  clearSourceUrlCache,
  ensureTranscript,
  ensureTranscripts,
  runWhisper,
  adoptTranscriptions,
  measureLoudness,
  reportAppError,
  sourceHasAudio,
  sourceDurationSeconds,
} = vi.hoisted(() => ({
  processImportedMedia: vi.fn(async (..._a: unknown[]) => false),
  clearSourceUrlCache: vi.fn(),
  ensureTranscript: vi.fn(async (..._a: unknown[]) => ({
    path: "t.json",
    parsed: {},
    existed: false,
  })),
  ensureTranscripts: vi.fn(async (_ctx: unknown, refs: readonly string[], ..._rest: unknown[]) =>
    refs.map(() => ({ ok: true as const, existed: false })),
  ),
  runWhisper: vi.fn(async (..._a: unknown[]) => ({})),
  adoptTranscriptions: vi.fn(async () => 0),
  measureLoudness: vi.fn(async (..._a: unknown[]): Promise<object> => ({
    integrated_lufs: -23,
    true_peak_dbtp: -23,
    rms_dbfs: -26,
  })),
  reportAppError: vi.fn(),
  sourceHasAudio: vi.fn(async (..._a: unknown[]) => true),
  sourceDurationSeconds: vi.fn(async (..._a: unknown[]) => 0),
}));

/** The transcriber's own failure, shape-compatible with transcribe.ts's typed one. */
class FakeTranscriptionFailure extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}
const isSpeechEngineUnavailable = (_e: unknown): boolean => false;

vi.mock("../preview/mediaProxy", () => ({ processImportedMedia }));
vi.mock("../preview/resolve", () => ({ clearSourceUrlCache }));
vi.mock("../tools/transcribe", () => ({
  ensureTranscript,
  ensureTranscripts,
  // A long file is one run here: how it is heard in parts is indexCoordinatorParts.test.ts's.
  hearNextPart: async (ctx: unknown, ref: string, language?: string) => {
    await ensureTranscript(ctx, ref, undefined, language);
    return null;
  },
  runWhisper,
  isSpeechEngineUnavailable,
  adoptTranscriptions,
}));
vi.mock("../tools/loudness", () => ({ measureLoudness }));
vi.mock("../timeline/placement", () => ({ sourceHasAudio, sourceDurationSeconds }));
vi.mock("../api/appEvents", () => ({ reportAppError }));

const DIR = "C:/proj";
const runner = { run: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })) } as Any;
const makeRunner = async () => runner as Any;
const empty = (): Timeline =>
  ({ canvas: { width: 1, height: 1, fps: 30 }, tracks: [{ id: "v", clips: [] }] }) as Any;

// What ffmpeg says of a recording cut off before its index, as the user's rows had it (3 Dec): every try, the same.
const NO_INDEX =
  "[mov,mp4,m4a,3gp,3g2,mj2 @ 000001c2f4a0] moov atom not found\n" +
  "C:/proj/library/media_aaaaaaaaaaaa.mov: Invalid data found when processing input";
const cannotOpen = (): Error =>
  new FakeTranscriptionFailure(
    "audio_extraction_failed",
    `audio extraction failed (code=1): ${NO_INDEX}`,
  );
const loudnessCannotOpen = { error: `loudness could not be measured: ${NO_INDEX}` };

type Row = { id: string; path: string; filename: string; kind?: string; external?: boolean };

/** A project whose library holds `rows`, each with its file on disk. */
function project(rows: Row[]): CachingMemFs {
  const fs = new CachingMemFs();
  fs.files.set(
    joinPath(DIR, "internals/library.json"),
    JSON.stringify({ clips: rows.map((r) => ({ kind: "video", ...r })) }),
  );
  for (const r of rows)
    fs.files.set(joinPath(r.external ? r.path : `${DIR}/${r.path}`), "x".repeat(4096));
  return fs;
}
const open = (fs: CachingMemFs): IndexCoordinator =>
  new IndexCoordinator(new ProjectStoreAccess(DIR, fs), makeRunner, vi.fn(), vi.fn());
/** The marks the app cache holds. */
const marks = (fs: CachingMemFs): string[] =>
  [...fs.files.keys()].filter((k) => k.startsWith("C:/cache/app/unusable/"));
const failures = () => useSpeechFailures.getState().failures;
const calledFor = (m: { mock: { calls: unknown[][] } }, at: number): string[] =>
  m.mock.calls.map((c) => String(c[at]));

async function settle(pred: () => boolean, ms = 1000): Promise<void> {
  const t0 = Date.now();
  while (!pred() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 5));
}
const pause = (ms = 30) => new Promise((r) => setTimeout(r, ms));

/** Sweep `c` as the editor does on every edit, `times` times, letting the drains run between. */
async function sweeps(c: IndexCoordinator, times: number): Promise<void> {
  for (let i = 0; i < times; i++) {
    await c.sweep(empty());
    await pause(25);
  }
}

const OWNED: Row = {
  id: "media_aaaaaaaaaaaa",
  path: "library/media_aaaaaaaaaaaa.mov",
  filename: "take.mov",
};

beforeEach(() => {
  for (const m of [
    processImportedMedia,
    clearSourceUrlCache,
    ensureTranscript,
    ensureTranscripts,
    runWhisper,
    adoptTranscriptions,
    measureLoudness,
    reportAppError,
    sourceHasAudio,
    sourceDurationSeconds,
  ])
    m.mockReset();
  processImportedMedia.mockResolvedValue(false);
  ensureTranscript.mockResolvedValue({ path: "t.json", parsed: {}, existed: false });
  ensureTranscripts.mockImplementation(async (_ctx, refs) =>
    refs.map(() => ({ ok: true as const, existed: false })),
  );
  runWhisper.mockResolvedValue({});
  adoptTranscriptions.mockResolvedValue(0);
  measureLoudness.mockResolvedValue({ integrated_lufs: -23, true_peak_dbtp: -23, rms_dbfs: -26 });
  sourceHasAudio.mockResolvedValue(true);
  sourceDurationSeconds.mockResolvedValue(0);
  _resetAppCaches();
  __resetSpeechFailures();
  __resetSpeechJobs();
});
afterEach(() => {
  __resetWorkGate();
  __resetSpeechFailures();
  __resetSpeechJobs();
  _resetAppCaches();
});

describe("a file ffmpeg cannot open (art-daddy/backlog#746)", () => {
  it("is tried once a pass and reported once, however often the editor sweeps, and the next open does not try it", async () => {
    ensureTranscript.mockRejectedValue(cannotOpen());
    measureLoudness.mockResolvedValue(loudnessCannotOpen);
    const fs = project([OWNED]);
    const first = open(fs);
    await sweeps(first, 4);
    expect(calledFor(ensureTranscript, 1)).toEqual([OWNED.path]);
    expect(measureLoudness).toHaveBeenCalledTimes(1);
    // Told once a pass, in the words the reports have always used, so the signature still finds it.
    expect(reportAppError.mock.calls.map((c) => String(c[0]).replace(/:.*/s, "")).sort()).toEqual([
      "index loudness failed (attempt 1)",
      "index transcript failed (attempt 1)",
    ]);
    // The person is told the app will not try again by itself.
    expect(failures()).toHaveLength(1);
    expect(failures()[0]).toMatchObject({ label: "take.mov", attempts: 1, willRetry: false });
    await settle(() => marks(fs).length === 2);
    expect(marks(fs)).toHaveLength(2);
    first.dispose();

    // The next open: nothing is asked of the engine or ffmpeg for that file, and nothing is reported.
    const second = open(fs);
    await sweeps(second, 3);
    expect(processImportedMedia.mock.calls.length).toBeGreaterThanOrEqual(2); // it did run
    expect(ensureTranscript).toHaveBeenCalledTimes(1);
    expect(measureLoudness).toHaveBeenCalledTimes(1);
    expect(sourceHasAudio).toHaveBeenCalledTimes(2); // the first open's, one a pass: not probed again
    expect(reportAppError).toHaveBeenCalledTimes(2);
    expect(failures()).toEqual([]);
    second.dispose();
  });

  it("is still run when somebody asks for it, and fails again with why", async () => {
    ensureTranscript.mockRejectedValue(cannotOpen());
    measureLoudness.mockResolvedValue(loudnessCannotOpen);
    const fs = project([OWNED]);
    const first = open(fs);
    await sweeps(first, 1);
    await settle(() => marks(fs).length === 2);
    first.dispose();

    const second = open(fs);
    expect(second.prioritizeTranscript(OWNED.path, "")).toBe(true);
    const look = second.measureSoon(OWNED.path, null, null);
    expect(look?.first).toBe(true);
    expect(await look!.result).toEqual(loudnessCannotOpen);
    await settle(() => ensureTranscript.mock.calls.length === 2);
    expect(ensureTranscript).toHaveBeenCalledTimes(2);
    expect(measureLoudness).toHaveBeenCalledTimes(2);
    second.dispose();
  });

  it("gets another try once the file is changed where it lies", async () => {
    ensureTranscript.mockRejectedValue(cannotOpen());
    measureLoudness.mockResolvedValue(loudnessCannotOpen);
    const LINKED: Row = {
      id: "media_bbbbbbbbbbbb",
      path: "D:/shoot/take.mov",
      filename: "take.mov",
      external: true,
    };
    const fs = project([LINKED]);
    const first = open(fs);
    await sweeps(first, 2);
    await settle(() => marks(fs).length === 2);
    first.dispose();
    expect(ensureTranscript).toHaveBeenCalledTimes(1);

    // Repaired in the app that made it: written again, so it is another file now.
    await fs.writeTextFile("D:/shoot/take.mov", "y".repeat(8192));
    ensureTranscript.mockResolvedValue({ path: "t.json", parsed: {}, existed: false });
    measureLoudness.mockResolvedValue({ integrated_lufs: -20, true_peak_dbtp: -1, rms_dbfs: -22 });
    const second = open(fs);
    await sweeps(second, 2);
    await settle(() => ensureTranscript.mock.calls.length === 2);
    expect(ensureTranscript).toHaveBeenCalledTimes(2);
    expect(measureLoudness).toHaveBeenCalledTimes(2);
    second.dispose();
  });

  it("is not a failure that may pass: one that names a file in use keeps its three tries", async () => {
    // ffmpeg's words for a file it cannot open, beside the system's for a file another program holds.
    ensureTranscript.mockRejectedValue(
      new FakeTranscriptionFailure(
        "audio_extraction_failed",
        "audio extraction failed (code=1): C:/proj/library/media_aaaaaaaaaaaa.mov: Invalid data found when processing input " +
          "(The process cannot access the file because it is being used by another process. (os error 32))",
      ),
    );
    const fs = project([OWNED]);
    const c = open(fs);
    await sweeps(c, 5);
    expect(ensureTranscript).toHaveBeenCalledTimes(3);
    expect(failures()[0]).toMatchObject({ attempts: 3, willRetry: false });
    await pause();
    expect(marks(fs)).toEqual([]);
    c.dispose();
  });
});

describe("a Mac's hidden companion file an older version took in as a clip (art-daddy/backlog#746)", () => {
  it("is never asked for by the indexer, copied in or linked, on this open or the next, while the real clip beside it is", async () => {
    const fs = project([
      { id: "media_cccccccccccc", path: "library/media_cccccccccccc.mov", filename: "._take.mov" },
      {
        id: "media_dddddddddddd",
        path: "D:/card/._C0001.MP4",
        filename: "._C0001.MP4",
        external: true,
      },
      OWNED,
    ]);
    const c = open(fs);
    await sweeps(c, 2);
    c.indexSource("D:/card/._C0001.MP4");
    await settle(
      () => measureLoudness.mock.calls.length > 0 && ensureTranscript.mock.calls.length > 0,
    );
    await pause();
    expect(calledFor(processImportedMedia, 2)).toEqual([OWNED.path]);
    expect(calledFor(ensureTranscript, 1)).toEqual([OWNED.path]);
    expect(measureLoudness).toHaveBeenCalledTimes(1);
    expect(sourceHasAudio).toHaveBeenCalledTimes(2);
    expect(reportAppError).not.toHaveBeenCalled();
    c.dispose();

    // The project opened again: its rows are swept again, and still nothing is asked of a hidden file.
    const again = open(fs);
    await sweeps(again, 2);
    again.indexSource("D:/card/._C0001.MP4");
    await settle(() => processImportedMedia.mock.calls.length > 1);
    await pause();
    expect(
      processImportedMedia.mock.calls.length,
      "the second open swept the library",
    ).toBeGreaterThan(1);
    const asked = [processImportedMedia, ensureTranscript, measureLoudness, sourceHasAudio].flatMap(
      (m) => m.mock.calls.flat().map(String),
    );
    expect(asked.filter((a) => a.includes("._"))).toEqual([]);
    expect(reportAppError).not.toHaveBeenCalled();
    again.dispose();
  });
});
