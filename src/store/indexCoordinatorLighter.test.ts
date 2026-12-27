// How the project's indexer hands the lighter copies of its videos (art-daddy/backlog#335) to their lane: which videos,
// which one first, and that they give way to every copy the preview cannot do without. The real lane, switch and gate;
// only the making is the test's.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IndexCoordinator } from "./indexCoordinator";
import type { LighterResult } from "../preview/lighterMaker";
import { _resetLighterSwitch, setLighterCopies } from "../preview/lighterSwitch";
import { startedForBackground } from "../tools/command";
import { __resetWorkGate } from "../tools/workGate";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const { processImportedMedia, makeLighterCopy } = vi.hoisted(() => ({
  processImportedMedia: vi.fn(async (..._a: unknown[]) => false),
  makeLighterCopy: vi.fn(),
}));

vi.mock("../preview/mediaProxy", () => ({ processImportedMedia }));
vi.mock("../preview/lighterMaker", () => ({ makeLighterCopy }));
vi.mock("../preview/resolve", () => ({ clearSourceUrlCache: vi.fn() }));
vi.mock("../tools/transcribe", () => ({
  ensureTranscript: vi.fn(async () => ({ parsed: {}, existed: false })),
  ensureTranscripts: vi.fn(async (_ctx: unknown, refs: readonly string[]) =>
    refs.map(() => ({ ok: true, existed: false })),
  ),
  runWhisper: vi.fn(async () => ({})),
  hearNextPart: vi.fn(async () => null),
  isSpeechEngineUnavailable: () => false,
  adoptTranscriptions: vi.fn(async () => 0),
}));
vi.mock("../tools/loudness", () => ({ measureLoudness: vi.fn(async () => ({})) }));
vi.mock("../timeline/placement", () => ({
  sourceHasAudio: vi.fn(async () => false),
  sourceDurationSeconds: vi.fn(async () => 0),
}));
vi.mock("../api/appEvents", () => ({ reportAppError: vi.fn() }));

const runner = { run: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })) } as Any;
const LIBRARY = [
  { id: "a", path: "library/a.mp4" },
  { id: "b", path: "library/b.mov" },
  { id: "song", path: "library/song.mp3" },
  { id: "still", path: "library/still.png" },
  { id: "unplaced", path: "library/unplaced.mp4" },
];
/** What a file looks like when it was written after the others. */
const stamps = new Map<string, { size: number; mtimeMs: number }>();
const store: Any = {
  projectDir: "C:/p",
  fileStamp: async (path: string) => stamps.get(path) ?? { size: 1, mtimeMs: 1 },
  listClips: async () => LIBRARY,
  readClips: async () => LIBRARY,
  resolveRef: async (r: string) => `C:/p/${r}`,
  offlineMedia: async () => null,
  exists: async () => true,
};
/** One second each at 30 frames: a, then b, then the song and the still. */
const timeline: Any = {
  canvas: { width: 1920, height: 1080, fps: 30 },
  tracks: [
    {
      id: "v",
      clips: [
        { id: "1", media_ref: "a", kind: "video", timeline_in: 0, timeline_out: 30 },
        { id: "2", media_ref: "b", kind: "video", timeline_in: 30, timeline_out: 60 },
        { id: "3", media_ref: "still", kind: "image", timeline_in: 60, timeline_out: 90 },
        { id: "4", media_ref: "a", kind: "video", timeline_in: 90, timeline_out: 120 },
      ],
    },
    {
      id: "s",
      clips: [
        { id: "5", media_ref: "song", kind: "audio", timeline_in: 0, timeline_out: 90 },
        { id: "6", media_ref: "unplaced", kind: "audio", timeline_in: 90, timeline_out: 120 },
      ],
    },
  ],
};

const made = (): string[] => makeLighterCopy.mock.calls.map((call) => call[2] as string);
const quiet = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 40));
const until = (check: () => void) => vi.waitFor(check, { timeout: 5_000 });
const open: IndexCoordinator[] = [];
const project = (makeRunner: () => Any = () => runner): IndexCoordinator => {
  const c = new IndexCoordinator(store, makeRunner, vi.fn(), vi.fn());
  open.push(c);
  return c;
};

beforeEach(() => {
  localStorage.clear();
  _resetLighterSwitch();
  __resetWorkGate();
  setLighterCopies(true);
  processImportedMedia.mockReset().mockResolvedValue(false);
  makeLighterCopy
    .mockReset()
    .mockResolvedValue({ outcome: "made", bytes: 1 } satisfies LighterResult);
});
afterEach(() => {
  for (const c of open.splice(0)) c.dispose();
  stamps.clear();
  _resetLighterSwitch();
  __resetWorkGate();
  localStorage.clear();
});

describe("the project's lighter copies", () => {
  it("are made for the videos shown on the timeline, the one under the playhead first, as background work", async () => {
    const background: boolean[] = [];
    runner.run.mockImplementation(async () => {
      background.push(startedForBackground());
      return { code: 0, stdout: "", stderr: "" };
    });
    makeLighterCopy.mockImplementation(async (_store: Any, given: Any) => {
      await given.run("ffmpeg", []);
      return { outcome: "made", bytes: 1 };
    });
    await project().sweep(timeline, 1.5);
    await until(() => expect(made()).toHaveLength(2));
    await quiet();
    expect(made()).toEqual(["library/b.mov", "library/a.mp4"]);
    expect(background).toEqual([true, true]);
    expect(makeLighterCopy.mock.calls[0][3].known).toEqual(LIBRARY[1]);
  });

  it("are not made while they are switched off, and are when they are switched on, with no edit in between", async () => {
    setLighterCopies(false);
    await project().sweep(timeline, 0);
    await quiet();
    expect(made()).toEqual([]);
    setLighterCopies(true);
    await until(() => expect(made()).toEqual(["library/a.mp4", "library/b.mov"]));
  });

  it("are made again of a video that was replaced where it lies, at an edit a few seconds later", async () => {
    const c = project();
    await c.sweep(timeline, 0);
    await until(() => expect(made()).toEqual(["library/a.mp4", "library/b.mov"]));
    await quiet();
    stamps.set("C:/p/library/b.mov", { size: 1, mtimeMs: 2 });
    const now = Date.now;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now() + 3_000);
    try {
      await c.sweep(timeline, 0);
      await until(() => expect(made()).toHaveLength(3));
      await quiet();
      expect(made().slice(2)).toEqual(["library/b.mov"]);
    } finally {
      clock.mockRestore();
    }
  });

  it("come after the copies the preview cannot do without, and stop for one that comes later", async () => {
    const gates: Array<() => void> = [];
    processImportedMedia.mockImplementation(async (...args: unknown[]) => {
      (args[5] as { onCopy: () => void }).onCopy(); // this one is really being made
      await new Promise<void>((resolve) => gates.push(resolve));
      return true;
    });
    const over = async (): Promise<void> => {
      while (gates.length > 0) {
        gates.shift()!();
        await quiet();
      }
    };
    makeLighterCopy.mockImplementation(
      (_store: Any, _runner: Any, _source: string, { signal }: { signal: AbortSignal }) =>
        new Promise<LighterResult>((resolve) =>
          signal.addEventListener("abort", () => resolve({ outcome: "stopped", bytes: 0 })),
        ),
    );
    const c = project();
    await c.sweep(timeline, 0);
    await until(() => expect(gates.length).toBeGreaterThan(0));
    await quiet();
    expect(made(), "a needed copy is being made").toEqual([]);
    await over();
    await until(() => expect(made()).toEqual(["library/a.mp4"]));
    const { signal } = makeLighterCopy.mock.calls[0][3];
    expect(signal.aborted).toBe(false);

    c.indexSource("library/dropped.mov");
    await until(() => expect(signal.aborted).toBe(true));
    await quiet();
    expect(made()).toHaveLength(1);
    await over();
    await until(() => expect(made()).toEqual(["library/a.mp4", "library/a.mp4"]));
    c.dispose();
    expect(makeLighterCopy.mock.calls[1][3].signal.aborted, "it stops with its project").toBe(true);
  });

  // A copy that failed is made again at a later edit, alone: no transcription or measurement comes with it that
  // would stop the lighter copy by itself.
  it("stop for a copy that is made again, as soon as it begins", async () => {
    processImportedMedia.mockImplementation(async (...args: unknown[]) => {
      if (args[2] === "library/unplaced.mp4") throw new Error("the drive did not answer");
      return false;
    });
    makeLighterCopy.mockImplementation(
      (_store: Any, _runner: Any, _source: string, { signal }: { signal: AbortSignal }) =>
        new Promise<LighterResult>((resolve) =>
          signal.addEventListener("abort", () => resolve({ outcome: "stopped", bytes: 0 })),
        ),
    );
    const c = project();
    await c.sweep(timeline, 0);
    await until(() => expect(made()).toEqual(["library/a.mp4"]));
    const { signal } = makeLighterCopy.mock.calls[0][3];
    expect(signal.aborted).toBe(false);

    processImportedMedia.mockImplementation(async (...args: unknown[]) => {
      (args[5] as { onCopy: () => void }).onCopy();
      return true;
    });
    await c.sweep(timeline, 0);
    await until(() => expect(signal.aborted).toBe(true));
  });

  it("are not made where no program can run (the web build)", async () => {
    const c = project(() => {
      throw new Error("no runner here");
    });
    await c.sweep(timeline, 0);
    await quiet();
    expect(made()).toEqual([]);
  });
});
