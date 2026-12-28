// art-daddy/backlog#1081, the review of #294. A length the transcription queue reads only to put files in order is a
// hint: it never delays a file that is allowed to run (a file somebody asked for goes at once, and a read that does
// not answer within its limit is a length nobody could tell, which runs), it is stopped when the project closes, and
// what decides whether a whole file is left for later and which clips share a run is the length of each file as it is
// when its run is chosen. What is checked is the outcome: which files each run of the engine was handed, their words,
// and what a tool is told about a file.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import { clearDurationCache, clearHasAudioCache } from "../timeline/placement";
import type { CommandResult, CommandRunner } from "../tools/command";
import { __resetSpeechSession } from "../tools/speechAdmission";
import { holdCpuOnly } from "../tools/speechBackend";
import { SPEECH_PACE_KEY } from "../tools/speechPace";
import { __resetPlanLog, recentPlans } from "../tools/speechPlanLog";
import type { ProjectStoreAccess } from "../tools/store";
import { prioritizeTranscript, transcriptQueueStatus } from "../tools/transcriptQueue";
import { __resetWorkGate, setExportsBusy } from "../tools/workGate";
import * as indexer from "./indexCoordinator";

const h = vi.hoisted(() => ({
  words: new Map<string, string[]>(),
  /** Every run of the engine that started, as the files it was handed, in order. */
  runs: [] as string[][],
  adopt: vi.fn(async () => 0),
  /** Called as a run starts, with its files; what it throws is the run's failure. */
  beforeRun: null as ((files: readonly string[]) => void) | null,
  engineDown: "the speech engine could not start",
}));
vi.mock("../api/exportFlags", async (original) => ({
  ...(await original<typeof import("../api/exportFlags")>()),
  refreshExportFlags: async () => undefined,
}));
vi.mock("../api/appEvents", () => ({ reportAppError: vi.fn() }));
vi.mock("../preview/mediaProxy", () => ({ processImportedMedia: async () => false }));
vi.mock("../preview/resolve", () => ({ clearSourceUrlCache: vi.fn() }));
vi.mock("../tools/loudness", () => ({ measureLoudness: async () => ({}) }));
vi.mock("../tools/transcribe", () => ({
  adoptTranscriptions: h.adopt,
  ensureTranscript: async (_ctx: unknown, path: string) => {
    h.beforeRun?.([path]);
    h.runs.push([path]);
    const text = ["local words"];
    h.words.set(path, text);
    return { path: "words.json", parsed: { text }, existed: false };
  },
  ensureTranscripts: async (_ctx: unknown, paths: readonly string[]) => {
    h.beforeRun?.(paths);
    h.runs.push([...paths]);
    for (const path of paths) h.words.set(path, ["local words"]);
    return paths.map(() => ({ ok: true as const, existed: false }));
  },
  // A long file is one run here: how it is heard in parts is indexCoordinatorParts.test.ts's.
  hearNextPart: async (_ctx: unknown, path: string) => {
    h.beforeRun?.([path]);
    h.runs.push([path]);
    h.words.set(path, ["local words"]);
    return null;
  },
  isSpeechEngineUnavailable: (e: unknown) => String(e).includes(h.engineDown),
  runWhisper: vi.fn(),
}));

const project = "C:/r294";
const ok = (output: string): CommandResult => ({ code: 0, stdout: output, stderr: "" });
/** What a drive that went away answers. */
const never = new Promise<CommandResult>(() => undefined);
const turn = () => new Promise<void>((resolve) => setImmediate(resolve));
const status = (path: string) => transcriptQueueStatus(project, path, "");
/** This machine's measured pace: 0.5 s of work per second of audio (3 s to begin), so a run may hold 18 s of audio. */
const pace = (): void =>
  localStorage.setItem(SPEECH_PACE_KEY, JSON.stringify([[100, 53, "gpu", 3]]));
/** The limit of one length read, in ms (null: the real one). */
const limitReads = (ms: number | null): void => indexer.__setLengthReadLimit?.(ms);

interface Probe {
  path: string;
  signal: AbortSignal | undefined;
}
const opened: indexer.IndexCoordinator[] = [];

/** A project whose ffprobe tells a file's length by `length`, whose path lookup is `lookup` (at once, when not given)
 *  and whose store tells a file's size and time written by `stamp` (a store that cannot, when not given). */
function open(setup: {
  length: (path: string) => Promise<CommandResult> | CommandResult;
  lookup?: (path: string) => Promise<string | null>;
  stamp?: (path: string) => Promise<{ size: number; mtimeMs: number | null } | null>;
}): { c: indexer.IndexCoordinator; probes: Probe[]; probed: (path: string) => Probe[] } {
  const probes: Probe[] = [];
  const store = {
    projectDir: project,
    resolveRef: setup.lookup ?? (async (path: string) => path),
    offlineMedia: async () => null,
    exists: async () => true,
    byteSize: async () => null,
    ...(setup.stamp ? { fileStamp: setup.stamp } : {}),
  } as unknown as ProjectStoreAccess;
  const runner: CommandRunner = {
    run: async (_bin, args, signal) => {
      if (!args.includes("format=duration")) return ok("0");
      const path = args.at(-1)!;
      probes.push({ path, signal });
      return setup.length(path);
    },
  };
  const c = new indexer.IndexCoordinator(store, () => runner, vi.fn(), vi.fn());
  opened.push(c);
  return { c, probes, probed: (path) => probes.filter((p) => p.path === path) };
}

/** The queue has its runner and waits for its turn. */
async function waiting(): Promise<void> {
  await vi.waitFor(() => expect(h.adopt).toHaveBeenCalled(), { timeout: 3000 });
  await turn();
}

beforeEach(() => {
  localStorage.clear();
  __resetExportFlags();
  __resetSpeechSession();
  __resetPlanLog();
  __resetWorkGate();
  clearDurationCache();
  clearHasAudioCache();
  h.words.clear();
  h.runs.length = 0;
  h.adopt.mockClear();
  h.beforeRun = null;
});
afterEach(() => {
  for (const c of opened.splice(0)) c.dispose();
  setExportsBusy(false);
  limitReads(null);
});

describe("a length read only for the order never holds a file back", () => {
  it("serves a requested local transcript after export without waiting for an unrelated stalled probe", async () => {
    const slow = "S:/linked/slow.wav";
    const requested = "C:/r294/library/requested.wav";
    let finish!: (result: CommandResult) => void;
    const pending = new Promise<CommandResult>((resolve) => (finish = resolve));
    const { c } = open({ length: (path) => (path === slow ? pending : ok("5")) });
    setExportsBusy(true);
    try {
      c.indexSource(slow);
      await waiting();
      c.indexSource(requested);
      expect(prioritizeTranscript(project, requested, "")).toBe(true);
      setExportsBusy(false);
      await vi.waitFor(
        () =>
          expect({
            words: h.words.get(requested) ?? [],
            queue: status(requested),
          }).toEqual({ words: ["local words"], queue: null }),
        { timeout: 1000 },
      );
    } finally {
      c.dispose();
      finish({ code: 1, stdout: "", stderr: "disk disconnected" });
      await turn();
    }
  });

  it("runs a file somebody asked for while a drive before it does not answer the path lookup, and that file once it does", async () => {
    const asleep = "S:/linked/asleep.wav";
    const asked = "C:/r294/library/asked.wav";
    let wake!: () => void;
    const drive = new Promise<void>((resolve) => (wake = resolve));
    const { c } = open({
      length: () => ok("5"),
      lookup: async (path) => {
        if (path === asleep) await drive;
        return path;
      },
    });
    setExportsBusy(true);
    c.indexSource(asleep);
    await waiting();
    expect(prioritizeTranscript(project, asked, "")).toBe(true);
    setExportsBusy(false);
    await vi.waitFor(() => expect(h.runs).toEqual([[asked]]), { timeout: 3000 });
    // the drive answers after the asked file started
    wake();
    await vi.waitFor(() => expect(h.runs).toEqual([[asked], [asleep]]), { timeout: 3000 });
  });

  it("runs the files queued after one whose length never comes when nobody asked, and that one after them, alone", async () => {
    limitReads(50);
    pace();
    const [asleep, a, b] = [
      "S:/linked/asleep.wav",
      "C:/r294/library/a.wav",
      "C:/r294/library/b.wav",
    ];
    const { c, probed } = open({
      length: (path) => (path === asleep ? never : ok(path === a ? "1" : "2")),
    });
    for (const f of [asleep, a, b]) c.indexSource(f);
    await vi.waitFor(() => expect(h.runs.flat()).toHaveLength(3), { timeout: 3000 });
    expect(h.runs).toEqual([[a, b], [asleep]]);
    // read at each pick it came first at (the drive could have woken), and each read was stopped at its limit, not
    // left running
    expect(probed(asleep).map((p) => p.signal?.aborted)).toEqual([true, true]);
  });

  it("runs the clips that share a run without the one whose length never comes, and that one after them, alone", async () => {
    limitReads(50);
    pace();
    const clips = [1, 2, 3, 4].map((n) => `C:/r294/library/c${n}.wav`);
    const { c, probed } = open({ length: (path) => (path === clips[1] ? never : ok("2")) });
    for (const f of clips) c.indexSource(f);
    await vi.waitFor(() => expect(h.runs.flat()).toHaveLength(4), { timeout: 3000 });
    expect(h.runs).toEqual([[clips[0], clips[2], clips[3]], [clips[1]]]);
    // once to share the first run, once when it came first itself
    expect(probed(clips[1]).map((p) => p.signal?.aborted)).toEqual([true, true]);
  });

  it.each([
    ["while the queue waits for its turn", true],
    ["while its run is being chosen", false],
  ])(
    "stops a length read %s when the project closes, and starts nothing",
    async (_when, exportRuns) => {
      const asleep = "S:/linked/asleep.wav";
      const { c, probed } = open({ length: (path) => (path === asleep ? never : ok("5")) });
      setExportsBusy(exportRuns);
      c.indexSource(asleep);
      await vi.waitFor(() => expect(probed(asleep)).toHaveLength(1), { timeout: 3000 });
      c.dispose();
      setExportsBusy(false);
      await new Promise((r) => setTimeout(r, 50));
      expect({
        stopped: probed(asleep).map((p) => p.signal?.aborted ?? false),
        runs: h.runs,
      }).toEqual({ stopped: [true], runs: [] });
    },
  );
});

describe("what decides is the length of the file as it is when its run is chosen", () => {
  it("indexes a short replacement of a linked recording once the export turn is released", async () => {
    const linked = "D:/linked/replaced.wav";
    let currentDuration = "600";
    const { c } = open({ length: () => ok(currentDuration) });
    __setExportFlag("speech_cpu_cap", true);
    holdCpuOnly(-1073740791, Date.now());
    setExportsBusy(true);
    c.indexSource(linked);
    await waiting();
    currentDuration = "5";
    const readClock = performance.now.bind(performance);
    const clock = vi.spyOn(performance, "now").mockImplementation(() => readClock() + 61_000);
    try {
      setExportsBusy(false);
      await vi.waitFor(() =>
        expect(h.words.has(linked) || status(linked)?.state === "left_for_later").toBe(true),
      );
      expect({
        words: h.words.get(linked) ?? [],
        queue: status(linked),
      }).toEqual({ words: ["local words"], queue: null });
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    { before: "600", after: "5", runs: [["D:/linked/replaced.wav"]], queue: null },
    { before: "5", after: "600", runs: [], queue: { state: "left_for_later" } },
  ])(
    "takes a file written over while it waited ($before s, then $after s) by the length it has when its run is chosen",
    async ({ before, after, runs, queue }) => {
      const linked = "D:/linked/replaced.wav";
      let seconds = before;
      let stamp = { size: 1000, mtimeMs: 1 };
      const { c, probed } = open({ length: () => ok(seconds), stamp: async () => stamp });
      __setExportFlag("speech_cpu_cap", true);
      holdCpuOnly(-1073740791, Date.now());
      setExportsBusy(true);
      c.indexSource(linked);
      await vi.waitFor(() => expect(probed(linked)).toHaveLength(1), { timeout: 3000 }); // read for the order
      await turn();
      seconds = after;
      stamp = { size: 2000, mtimeMs: 2 };
      setExportsBusy(false);
      await vi.waitFor(
        () => expect(h.runs.length > 0 || status(linked)?.state === "left_for_later").toBe(true),
        { timeout: 3000 },
      );
      expect({ runs: h.runs, queue: status(linked) }).toEqual({ runs, queue });
    },
  );

  it("transcribes a short recording restored over a long one with the same size and time written", async () => {
    // 600 s of 8 kHz 8-bit mono and 25 s of 48 kHz 16-bit stereo are both 4,800,044 bytes, and a restore keeps the
    // time written: nothing the store tells of the file changed, only its length.
    const linked = "D:/linked/recording.wav";
    const stamp = { size: 4_800_044, mtimeMs: Date.UTC(2026, 11, 23, 12) };
    let seconds = "600";
    const { c, probed } = open({ length: () => ok(seconds), stamp: async () => stamp });
    __setExportFlag("speech_cpu_cap", true);
    holdCpuOnly(-1073740791, Date.now());
    setExportsBusy(true);
    c.indexSource(linked);
    await vi.waitFor(() => expect(probed(linked)).toHaveLength(1), { timeout: 3000 }); // read for the order: 600 s
    await turn();
    seconds = "25";
    setExportsBusy(false);
    await vi.waitFor(
      () => expect(h.runs.length > 0 || status(linked)?.state === "left_for_later").toBe(true),
      { timeout: 3000 },
    );
    expect({ runs: h.runs, words: h.words.get(linked) ?? [], queue: status(linked) }).toEqual({
      runs: [[linked]],
      words: ["local words"],
      queue: null,
    });
  });

  it("leaves a long file for later by the length read at its pick when the drive wakes after its read for the order timed out", async () => {
    limitReads(100);
    const linked = "D:/linked/recovered.wav";
    let wake!: (result: CommandResult) => void;
    const asleep = new Promise<CommandResult>((resolve) => (wake = resolve));
    let awake = false;
    const { c, probed } = open({ length: () => (awake ? ok("600") : asleep) });
    __setExportFlag("speech_cpu_cap", true);
    holdCpuOnly(-1073740791, Date.now());
    setExportsBusy(true);
    c.indexSource(linked);
    try {
      // read for the order while the export runs, and stopped at its limit: the drive is asleep
      await vi.waitFor(() => expect(probed(linked)[0]?.signal?.aborted).toBe(true), {
        timeout: 3000,
      });
      await turn();
      awake = true;
      setExportsBusy(false);
      await vi.waitFor(
        () => expect(h.runs.length > 0 || status(linked)?.state === "left_for_later").toBe(true),
        { timeout: 3000 },
      );
      expect({
        runs: h.runs,
        queue: status(linked),
        plans: recentPlans()
          .filter((p) => p.file === "recovered.wav")
          .map((p) => p.plan),
      }).toEqual({ runs: [], queue: { state: "left_for_later" }, plans: ["ondemand"] });
    } finally {
      wake(ok("600"));
    }
  });

  it("chooses the clips that share a run in the order the lengths read for it make", async () => {
    pace();
    const [first, a, b, d] = ["h", "a", "b", "d"].map((n) => `C:/r294/library/${n}.wav`);
    const seconds: Record<string, string> = { [first]: "1", [a]: "1", [b]: "16", [d]: "1" };
    const { c, probes } = open({ length: (path) => ok(seconds[path]) });
    setExportsBusy(true);
    for (const f of [first, a, b, d]) c.indexSource(f);
    await vi.waitFor(() => expect(new Set(probes.map((p) => p.path)).size).toBe(4), {
      timeout: 3000,
    }); // read for the order
    await turn();
    // written over while they waited: a is long now, and b short
    seconds[a] = "16";
    seconds[b] = "1";
    setExportsBusy(false);
    await vi.waitFor(() => expect(h.runs.flat()).toHaveLength(4), { timeout: 3000 });
    expect(h.runs).toEqual([[first, b, d], [a]]);
  });
});

describe("a file somebody asked for keeps its place", () => {
  it("when the engine could not start for it and it is asked for again", async () => {
    const [first, second] = ["C:/r294/media/first.wav", "C:/r294/media/second.wav"];
    let refused = false;
    h.beforeRun = (files) => {
      if (refused || !files.includes(first)) return;
      refused = true;
      setExportsBusy(true); // an export starts as the engine fails: the queue waits again
      throw new Error(h.engineDown);
    };
    open({ length: () => ok("5") });
    setExportsBusy(true);
    expect(prioritizeTranscript(project, first, "")).toBe(true);
    expect(prioritizeTranscript(project, second, "")).toBe(true);
    setExportsBusy(false);
    await vi.waitFor(() => expect(refused).toBe(true), { timeout: 3000 });
    await turn();
    expect(prioritizeTranscript(project, first, "")).toBe(true);
    expect(status(first)).toEqual({ state: "queued", ahead: 0, held_by: "export" });
    setExportsBusy(false);
    await vi.waitFor(() => expect(h.runs).toEqual([[first], [second]]), { timeout: 3000 });
  });
});
