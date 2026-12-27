import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IndexCoordinator } from "./indexCoordinator";
import { __resetSpeechJobs, useSpeechJobs } from "./speechJobs";
import { __resetExportFlags, __setExportFlag } from "../api/exportFlags";
import { useProxyJobs } from "./proxyJobs";
import { onMediaDerived } from "../preview/mediaDerived";
import type { Timeline } from "../timeline/model";
import { SPEECH_PACE_KEY } from "../tools/speechPace";
import { BATCH_LOOKAHEAD, BATCH_MAX_FILES } from "../tools/transcribeBatch";
import {
  backgroundLoudness,
  prioritizeTranscript,
  transcriptQueueStatus,
} from "../tools/transcriptQueue";
import { setExportsBusy } from "../tools/workGate";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

// Mocks must be hoisted so the vi.mock factories can reference them.
const FIGURES = { integrated_lufs: -23, true_peak_dbtp: -23, rms_dbfs: -26 };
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
  processImportedMedia: vi.fn(async () => false),
  clearSourceUrlCache: vi.fn(),
  ensureTranscript: vi.fn(async () => ({ path: "t.json", parsed: {}, existed: false })),
  ensureTranscripts: vi.fn(
    async (_ctx: unknown, refs: readonly string[], ..._rest: unknown[]) =>
      refs.map(() => ({ ok: true as const, existed: false })) as Array<
        { ok: true; existed: boolean } | { ok: false; error: unknown }
      >,
  ),
  runWhisper: vi.fn(async (..._a: unknown[]) => ({})),
  adoptTranscriptions: vi.fn(async () => 0),
  measureLoudness: vi.fn(async (..._a: unknown[]): Promise<object> => ({
    integrated_lufs: -23,
    true_peak_dbtp: -23,
    rms_dbfs: -26,
  })),
  reportAppError: vi.fn(),
  sourceHasAudio: vi.fn(async () => true),
  // A length nobody could tell runs alone, as every clip did before clips could share a run.
  sourceDurationSeconds: vi.fn(async (..._a: unknown[]) => 0),
}));

/** A speech engine that cannot start. Shape-compatible with the real typed error. */
class FakeEngineDown extends Error {
  readonly code = "speech_engine_unavailable";
}
const isSpeechEngineUnavailable = (e: unknown): boolean => e instanceof FakeEngineDown;

vi.mock("../preview/mediaProxy", () => ({ processImportedMedia }));
vi.mock("../preview/resolve", () => ({ clearSourceUrlCache }));
vi.mock("../tools/transcribe", () => ({
  ensureTranscript,
  ensureTranscripts,
  // A long file is one run here: how it is heard in parts is indexCoordinatorParts.test.ts's.
  hearNextPart: async (ctx: Any, ref: string, language?: string) => {
    await (ensureTranscript as Any)(ctx, ref, undefined, language);
    return null;
  },
  runWhisper,
  isSpeechEngineUnavailable,
  adoptTranscriptions,
}));
vi.mock("../tools/loudness", () => ({ measureLoudness }));
vi.mock("../timeline/placement", () => ({ sourceHasAudio, sourceDurationSeconds }));
vi.mock("../api/appEvents", () => ({ reportAppError }));

/** The sources handed to the transcript pass, in order. */
const transcribed = (): string[] =>
  ensureTranscript.mock.calls.map((c) => (c as unknown[])[1] as string);
/** The [path, start, end] handed to the loudness pass, in order. */
const measured = (): unknown[][] => measureLoudness.mock.calls.map((c) => c.slice(1, 4));

const runner = { run: vi.fn(async () => ({ code: 0, stdout: "", stderr: "" })) } as Any;
const makeRunner = async () => runner as Any;
const fakeStore = (
  clips: { path: string; status?: string; id?: string }[] = [],
  offline: Set<string> = new Set(),
): Any => {
  const store: Any = {
    projectDir: "C:/p",
    listClips: vi.fn(async () => clips),
    resolveRef: vi.fn(async (r: string) =>
      offline.has(r) ? null : /^[A-Za-z]:\//.test(r) ? r : `C:/p/${r}`,
    ),
    // An offline row is always a linked one: copied media lives in the project (store.ts isOffline).
    offlineMedia: vi.fn(async (r: string) =>
      offline.has(r) ? { id: r, path: r, external: true } : null,
    ),
    // Every file is on disk but the ones a test takes offline.
    exists: vi.fn(async (p: string) => !offline.has(p)),
  };
  // The sweep's strict read: the rows a test gives `listClips`, whenever it gives them.
  store.readClips = vi.fn(() => store.listClips());
  return store;
};

function tl(clips: { media_ref: string; kind?: string }[]): Timeline {
  return {
    canvas: { width: 1, height: 1, fps: 30 },
    tracks: [
      {
        id: "v",
        clips: clips.map((c, i) => ({ id: `c${i}`, ...c, timeline_in: 0, timeline_out: 1 })),
      },
    ],
  } as Any;
}

async function settle(pred: () => boolean, ms = 1000): Promise<void> {
  const t0 = Date.now();
  while (!pred() && Date.now() - t0 < ms) await new Promise((r) => setTimeout(r, 5));
}

beforeEach(() => {
  processImportedMedia.mockReset();
  processImportedMedia.mockResolvedValue(false);
  clearSourceUrlCache.mockReset();
  ensureTranscript.mockReset();
  ensureTranscript.mockResolvedValue({ path: "t.json", parsed: {}, existed: false });
  ensureTranscripts.mockReset();
  ensureTranscripts.mockImplementation(async (_ctx, refs) =>
    refs.map(() => ({ ok: true as const, existed: false })),
  );
  sourceDurationSeconds.mockReset();
  sourceDurationSeconds.mockResolvedValue(0);
  runWhisper.mockReset();
  runWhisper.mockResolvedValue({});
  adoptTranscriptions.mockReset();
  adoptTranscriptions.mockResolvedValue(0);
  measureLoudness.mockReset();
  measureLoudness.mockResolvedValue(FIGURES);
  reportAppError.mockReset();
  sourceHasAudio.mockReset();
  sourceHasAudio.mockResolvedValue(true);
});

describe("IndexCoordinator", () => {
  // UJ-012: a look at a long file does not wait for its transcript. It puts the file before every file nobody asked
  // for in this queue (still one whisper at a time) and tells the model to come back.
  describe("a look's transcript jumps the queue", () => {
    /** A coordinator whose transcriptions wait at a gate, with the first one already running. */
    async function busy(): Promise<{ c: IndexCoordinator; release: () => Promise<void> }> {
      const gates: Array<() => void> = [];
      (ensureTranscript as Any).mockImplementation(async () => {
        await new Promise<void>((r) => gates.push(r));
        return { path: "t.json", parsed: {}, existed: false };
      });
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      for (const s of ["library/a.mp3", "library/b.mp3", "library/c.mp3"]) c.indexSource(s);
      await settle(() => gates.length > 0);
      const release = async (): Promise<void> => {
        const before = ensureTranscript.mock.calls.length;
        gates.shift()?.();
        await settle(() => ensureTranscript.mock.calls.length > before || gates.length > 0, 200);
      };
      return { c, release };
    }

    it("runs the asked-for file right after the one already running", async () => {
      const { c, release } = await busy();
      expect(prioritizeTranscript("C:/p", "C:/media/talk.mp4", "")).toBe(true);
      await release();
      await settle(() => ensureTranscript.mock.calls.length >= 2);
      expect(transcribed().slice(0, 2)).toEqual(["library/a.mp3", "C:/media/talk.mp4"]);
      for (let i = 0; i < 3; i++) await release();
      expect(transcribed()).toEqual([
        "library/a.mp3",
        "C:/media/talk.mp4",
        "library/b.mp3",
        "library/c.mp3",
      ]);
      c.dispose();
    });

    it("transcribes in the language the look asked for", async () => {
      const { c, release } = await busy();
      prioritizeTranscript("C:/p", "C:/media/charla.mp4", "es");
      await release();
      await settle(() => ensureTranscript.mock.calls.length >= 2);
      const call = ensureTranscript.mock.calls[1] as unknown[];
      expect(call[1]).toBe("C:/media/charla.mp4");
      expect(call[3]).toBe("es"); // ensureTranscript(ctx, ref, size, language)
      c.dispose();
    });

    it("moves a queued file forward instead of queueing it twice, and never re-queues the running one", async () => {
      const { c, release } = await busy();
      expect(prioritizeTranscript("C:/p", "library/c.mp3", "")).toBe(true);
      expect(prioritizeTranscript("C:/p", "library/a.mp3", "")).toBe(true); // running now
      for (let i = 0; i < 4; i++) await release();
      expect(transcribed()).toEqual(["library/a.mp3", "library/c.mp3", "library/b.mp3"]);
      c.dispose();
    });

    it("refuses once the project is closed, and a reopened project's queue is the one reached", async () => {
      const old = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      const reopened = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      old.dispose(); // the old session finishes closing AFTER the reopen
      expect(prioritizeTranscript("C:/p", "C:/media/talk.mp4", "")).toBe(true);
      await settle(() => ensureTranscript.mock.calls.length > 0);
      expect(transcribed()).toEqual(["C:/media/talk.mp4"]);
      reopened.dispose();
      expect(prioritizeTranscript("C:/p", "C:/media/other.mp4", "")).toBe(false);
      expect(prioritizeTranscript("C:/elsewhere", "C:/media/talk.mp4", "")).toBe(false);
    });
  });

  // 4h: get_transcript hands the background only the stretches of a file the clips play.
  it("transcribes a window it is handed as that window, apart from the whole file, once", async () => {
    runWhisper.mockReset();
    runWhisper.mockResolvedValue({});
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
    const talk = "C:/media/talk.mp4";
    const window = { start: 59, end: 91 };
    const asks: Array<[string, string, { start: number; end: number } | undefined]> = [
      [talk, "", window],
      [talk, "", { ...window }], // the same window: the same job
      [talk, "", { start: 10, end: 91 }], // the same end, another start
      [talk, "", { start: 59, end: 120 }], // the same start, another end
      ["library/a.mp3", "", window], // a library path, read where it lies
      [talk, "", undefined], // the whole file: a job of its own
      [talk, "es", undefined], // ...and in each language asked for
      [talk, "de", undefined],
    ];
    for (const [source, language, w] of asks)
      expect(prioritizeTranscript("C:/p", source, language, w)).toBe(true);
    await settle(
      () => runWhisper.mock.calls.length >= 4 && ensureTranscript.mock.calls.length >= 3,
    );
    await new Promise((r) => setTimeout(r, 20));
    const ran = (calls: unknown[][]): string[] => calls.map((k) => JSON.stringify(k)).sort();
    expect(ran(runWhisper.mock.calls.map((k) => [k[1], k[3], k[4]]))).toEqual(
      ran([
        [talk, undefined, window],
        [talk, undefined, { start: 10, end: 91 }],
        [talk, undefined, { start: 59, end: 120 }],
        ["C:/p/library/a.mp3", undefined, window],
      ]),
    );
    expect(
      ran(ensureTranscript.mock.calls.map((k) => [(k as unknown[])[1], (k as unknown[])[3]])),
    ).toEqual(
      ran([
        [talk, undefined],
        [talk, "es"],
        [talk, "de"],
      ]),
    );
    c.dispose();
  });

  // The seen-set is permanent, so indexing a file that does not exist yet burns that asset's
  // ONLY chance at a proxy and a transcript — it would never be retried.
  it("skips media that is still generating, then indexes it once it lands", async () => {
    const store = fakeStore([
      { id: "media_gen_a", path: "library/media_gen_a.mp4", status: "generating" },
    ]);
    const c = new IndexCoordinator(store, makeRunner, vi.fn(), vi.fn());

    await c.sweep(tl([{ media_ref: "media_gen_a" }]));
    await settle(() => processImportedMedia.mock.calls.length > 0, 60);
    expect(processImportedMedia).not.toHaveBeenCalled();
    expect(ensureTranscript).not.toHaveBeenCalled();

    // It landed: the row loses its status, and the NEXT sweep must pick it up.
    store.listClips = vi.fn(async () => [{ id: "media_gen_a", path: "library/media_gen_a.mp4" }]);
    await c.sweep(tl([{ media_ref: "media_gen_a" }]));
    await settle(() => processImportedMedia.mock.calls.length > 0);
    expect(processImportedMedia).toHaveBeenCalledTimes(1);
    await settle(() => ensureTranscript.mock.calls.length > 0);
    expect(ensureTranscript).toHaveBeenCalledTimes(1);
  });

  // The poster IS the library tile and the timeline thumbnail. Placing a clip must not be
  // what earns one: an asset imported by the agent, generated, or left over when the queue
  // never drained sat in the library with a blank tile forever, because `seen` is permanent
  // and only the timeline loop enqueued the proxy pass.
  it("gives a library video a poster even though it is on NO track", async () => {
    const store = fakeStore([{ id: "media_x", path: "library/media_x.mp4" }]);
    const c = new IndexCoordinator(store, makeRunner, vi.fn(), vi.fn());

    await c.sweep(tl([])); // empty timeline: nothing placed

    await settle(() => processImportedMedia.mock.calls.length > 0);
    expect(
      processImportedMedia,
      "an unplaced library video must still get its poster pass",
    ).toHaveBeenCalledTimes(1);
  });

  it("does not run the poster pass on audio, which has no frame to extract", async () => {
    const store = fakeStore([{ id: "media_a", path: "library/media_a.wav" }]);
    const c = new IndexCoordinator(store, makeRunner, vi.fn(), vi.fn());

    await c.sweep(tl([]));
    await settle(() => ensureTranscript.mock.calls.length > 0);
    expect(processImportedMedia).not.toHaveBeenCalled();
    // ...but audio is exactly what the transcript pass exists for.
    expect(transcribed()).toEqual(["library/media_a.wav"]);
  });

  it("never indexes media whose generation failed", async () => {
    const store = fakeStore([
      { id: "media_gen_b", path: "library/media_gen_b.mp3", status: "failed" },
    ]);
    const c = new IndexCoordinator(store, makeRunner, vi.fn(), vi.fn());

    await c.sweep(tl([{ media_ref: "media_gen_b", kind: "audio" }]));
    await new Promise((r) => setTimeout(r, 20));
    expect(processImportedMedia).not.toHaveBeenCalled();
    expect(ensureTranscript).not.toHaveBeenCalled();
  });

  it("transcribes every audio/video asset and nothing else", async () => {
    const c = new IndexCoordinator(
      fakeStore([
        { id: "m1", path: "library/clip.mp4" },
        { id: "m2", path: "library/song.mp3" },
        { id: "m3", path: "library/still.png" },
      ]),
      makeRunner,
      vi.fn(),
      vi.fn(),
    );

    await c.sweep(tl([]));
    await settle(() => ensureTranscript.mock.calls.length >= 2);
    await new Promise((r) => setTimeout(r, 20));

    expect(transcribed().sort()).toEqual(["library/clip.mp4", "library/song.mp3"]);
  });

  it("transcribes a just-dropped file before it reaches the timeline", async () => {
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
    c.indexSource("library/dropped.wav");
    await settle(() => ensureTranscript.mock.calls.length > 0);
    expect(transcribed()).toEqual(["library/dropped.wav"]);
  });

  // whisper maps the whole ~465 MiB model per process. Two at once is the memory profile that
  // took macOS down, arriving by a different door.
  it("never runs two transcriptions at once", async () => {
    let live = 0;
    let peak = 0;
    const gates: Array<() => void> = [];
    (ensureTranscript as Any).mockImplementation(async () => {
      live += 1;
      peak = Math.max(peak, live);
      await new Promise<void>((r) => gates.push(r));
      live -= 1;
      return { path: "t.json", parsed: {}, existed: false };
    });
    const c = new IndexCoordinator(
      fakeStore([
        { id: "m1", path: "library/a.mp3" },
        { id: "m2", path: "library/b.mp3" },
        { id: "m3", path: "library/c.mp3" },
      ]),
      makeRunner,
      vi.fn(),
      vi.fn(),
    );

    await c.sweep(tl([]));
    for (let i = 0; i < 3; i++) {
      await settle(() => gates.length > 0);
      gates.shift()?.();
      await new Promise((r) => setTimeout(r, 10));
    }

    expect(peak).toBe(1);
    expect(ensureTranscript).toHaveBeenCalledTimes(3); // serial, but all of them
  });

  // Preview latency beats a background index nobody asked for. Sharing one pool, two queued
  // transcriptions occupied both workers and a poster sat behind minutes of whisper.
  it("starts a poster while transcriptions are still running", async () => {
    let releaseTx!: () => void;
    const txGate = new Promise<void>((r) => (releaseTx = r));
    (ensureTranscript as Any).mockImplementation(async () => {
      await txGate;
      return { path: "t.json", parsed: {}, existed: false };
    });
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());

    c.indexSource("library/one.mp3");
    c.indexSource("library/two.mp3");
    await settle(() => ensureTranscript.mock.calls.length > 0);

    c.indexSource("library/late.mp4");
    await settle(() => processImportedMedia.mock.calls.length > 0);

    expect(processImportedMedia, "the poster must not wait on whisper").toHaveBeenCalledTimes(1);
    releaseTx();
  });

  // A swallowed failure is indistinguishable from footage with no speech, which is how a
  // broken transcriber stayed invisible until a user's first caption request timed out.
  it("reports a transcript failure and retries it on a later sweep, but not forever", async () => {
    (ensureTranscript as Any).mockRejectedValue(new Error("whisper boom"));
    const store = fakeStore([{ id: "m1", path: "library/a.mp3" }]);
    const c = new IndexCoordinator(store, makeRunner, vi.fn(), vi.fn());

    await c.sweep(tl([]));
    await settle(() => reportAppError.mock.calls.length > 0);
    expect(String(reportAppError.mock.calls[0][0])).toContain("whisper boom");

    for (let i = 0; i < 4; i++) {
      await c.sweep(tl([]));
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(ensureTranscript.mock.calls.length).toBe(3); // MAX_ATTEMPTS, then it gives up
  });

  it("indexes a timeline video for both preview and transcript", async () => {
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
    await c.sweep(tl([{ media_ref: "library/a.mp4" }]));
    await settle(() => processImportedMedia.mock.calls.length > 0);
    expect(processImportedMedia).toHaveBeenCalledTimes(1);
    await settle(() => ensureTranscript.mock.calls.length > 0);
    expect(transcribed()).toEqual(["library/a.mp4"]);
  });

  // art-daddy/backlog#273: a look took 7 to 51 s beside an import's preview copy or the speech engine at the same priority,
  // 3 s alone. Nobody waits on the index's work, so every command of its passes is background work, which the app runs
  // below normal priority; the same runner's other commands are not.
  it("runs every command of its passes as background work", async () => {
    const { startedForBackground } = await import("../tools/command");
    const seen: Array<[string, boolean]> = [];
    const recording = {
      run: vi.fn(async (program: string) => {
        seen.push([program, startedForBackground()]);
        return { code: 0, stdout: "", stderr: "" };
      }),
    } as Any;
    (processImportedMedia as Any).mockImplementation(async (_s: Any, r: Any) => {
      await r.run("ffmpeg-copy", ["-i", "a.mp4"]);
      return false;
    });
    (ensureTranscript as Any).mockImplementation(async (ctx: Any) => {
      await ctx.runner.run("whisper-cli", []);
      return { path: "t.json", parsed: {}, existed: false };
    });
    (ensureTranscripts as Any).mockImplementation(async (ctx: Any, refs: readonly string[]) => {
      await ctx.runner.run("whisper-cli", []);
      return refs.map(() => ({ ok: true as const, existed: false }));
    });
    (measureLoudness as Any).mockImplementation(async (ctx: Any) => {
      await ctx.runner.run("ffmpeg-loudness", []);
      return FIGURES;
    });
    const c = new IndexCoordinator(fakeStore(), async () => recording, vi.fn(), vi.fn());
    await c.sweep(tl([{ media_ref: "library/a.mp4" }]));
    await settle(() => new Set(seen.map(([p]) => p)).size >= 3);
    expect(new Set(seen.map(([p]) => p))).toEqual(
      new Set(["ffmpeg-copy", "whisper-cli", "ffmpeg-loudness"]),
    );
    expect(seen.filter(([, background]) => !background)).toEqual([]);
    await recording.run("ffprobe");
    expect(seen.at(-1)).toEqual(["ffprobe", false]);
  });

  // Her footage included silent video. ffmpeg is asked for an audio-only output, says "Output
  // file does not contain any stream" and exits EINVAL -- which read as a broken transcriber.
  it("never transcribes media that has no audio track", async () => {
    sourceHasAudio.mockResolvedValue(false);
    const c = new IndexCoordinator(
      fakeStore([{ id: "m1", path: "library/silent.mp4" }]),
      makeRunner,
      vi.fn(),
      vi.fn(),
    );

    await c.sweep(tl([]));
    await settle(() => sourceHasAudio.mock.calls.length > 0);
    await new Promise((r) => setTimeout(r, 20));

    expect(ensureTranscript).not.toHaveBeenCalled();
    // Nothing to transcribe is not a failure, so it must not be reported or retried.
    expect(reportAppError).not.toHaveBeenCalled();
  });

  it("still transcribes when the audio probe cannot answer", async () => {
    sourceHasAudio.mockRejectedValue(new Error("ffprobe exploded"));
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
    c.indexSource("library/a.mp3");
    await settle(() => ensureTranscript.mock.calls.length > 0);
    expect(transcribed()).toEqual(["library/a.mp3"]);
  });

  // A machine missing the VC++ runtime cannot START whisper. That is the machine's state, not
  // the file's, so per-asset retries just repeat it: one user logged 56 identical failures.
  it("gives up after 3 engine failures and reports once, however many assets are queued", async () => {
    ensureTranscript.mockRejectedValue(new FakeEngineDown("0xC0000135"));
    const clips = Array.from({ length: 12 }, (_, i) => ({
      id: `m${i}`,
      path: `library/a${i}.mp3`,
    }));
    const c = new IndexCoordinator(fakeStore(clips), makeRunner, vi.fn(), vi.fn());

    await c.sweep(tl([]));
    await settle(() => reportAppError.mock.calls.length > 0);
    await new Promise((r) => setTimeout(r, 30));

    expect(ensureTranscript.mock.calls.length).toBe(3);
    expect(reportAppError).toHaveBeenCalledTimes(1);
    expect(String(reportAppError.mock.calls[0][0])).toMatch(/speech engine unavailable/i);

    // ...and it stays given up: a later sweep must not start the same doomed run again.
    await c.sweep(tl([{ media_ref: "library/late.mp3", kind: "audio" }]));
    await new Promise((r) => setTimeout(r, 20));
    expect(ensureTranscript.mock.calls.length).toBe(3);
    // The speech engine says nothing about loudness: every file is still measured.
    await settle(() => measureLoudness.mock.calls.length >= 13);
    expect(measureLoudness).toHaveBeenCalledTimes(13);
  });

  // The opposite direction. Giving up is only right when the ENGINE cannot start; a file that
  // fails on its own (corrupt audio, a bad codec) says nothing about the next one. However many
  // of those pile up, every queued asset must still be attempted.
  it("never gives up on ordinary per-file failures, however many there are", async () => {
    const clips = Array.from({ length: 12 }, (_, i) => ({
      id: `m${i}`,
      path: `library/bad${i}.mp3`,
    }));
    ensureTranscript.mockImplementation((async (_ctx: unknown, src: string) => {
      if (src.includes("bad")) throw new Error("whisper-cli failed (code=1): invalid data");
      return { path: "t.json", parsed: { segments: [] }, existed: false };
    }) as never);
    const c = new IndexCoordinator(fakeStore(clips), makeRunner, vi.fn(), vi.fn());

    await c.sweep(tl([]));
    await settle(() => ensureTranscript.mock.calls.length >= 12);
    c.indexSource("library/good.mp3");
    await settle(() => transcribed().includes("library/good.mp3"));

    expect(transcribed()).toHaveLength(13);
    const disabled = reportAppError.mock.calls.some((c) =>
      /speech engine unavailable/i.test(String(c[0])),
    );
    expect(disabled).toBe(false);
  });

  // Gaps mutation testing found (2026-09-27).
  it("an engine failure that lands after the project closed disables and reports nothing", async () => {
    let fail!: (e: unknown) => void;
    ensureTranscript.mockImplementation((() => new Promise((_res, rej) => (fail = rej))) as never);
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
    for (let i = 0; i < 3; i++) c.indexSource(`library/a${i}.mp3`);
    await settle(() => ensureTranscript.mock.calls.length > 0);
    c.dispose();
    for (let i = 0; i < 3; i++) fail(new FakeEngineDown("0xC0000135"));
    await new Promise((r) => setTimeout(r, 30));
    expect(reportAppError).not.toHaveBeenCalled();
  });

  // A ref the store cannot resolve must still be handed to the transcriber, whose own error
  // names the missing file — probing it for audio first would hide that as "no audio".
  it("still attempts a source whose path cannot be resolved, so its real error surfaces", async () => {
    const store = fakeStore();
    store.resolveRef.mockResolvedValue(null);
    sourceHasAudio.mockResolvedValue(false);
    const c = new IndexCoordinator(store, makeRunner, vi.fn(), vi.fn());
    c.indexSource("library/missing.mp3");
    await settle(() => ensureTranscript.mock.calls.length > 0);
    expect(transcribed()).toEqual(["library/missing.mp3"]);
  });

  // UJ-014: a linked file the user moved or deleted is OFFLINE, not a failure. The user's indexer
  // failed on one twice in 43 minutes and reported each time. The library panel already shows it
  // offline with Relink, so the indexer's part is to stay out of the way: no attempt, no report,
  // and no attempt counted against it.
  describe("an offline linked file (UJ-014)", () => {
    const GONE = "D:/Downloads/gone.mp3";
    const lib = [{ id: "m1", path: GONE }];

    it("is never attempted or reported, however many sweeps pass", async () => {
      const c = new IndexCoordinator(fakeStore(lib, new Set([GONE])), makeRunner, vi.fn(), vi.fn());
      for (let i = 0; i < 4; i++) {
        await c.sweep(tl([{ media_ref: "m1", kind: "audio" }]));
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(ensureTranscript).not.toHaveBeenCalled();
      expect(processImportedMedia).not.toHaveBeenCalled();
      expect(measureLoudness).not.toHaveBeenCalled();
      expect(reportAppError).not.toHaveBeenCalled();
    });

    // The other half: parked is not forgotten. Relink, or the drive coming back, re-sweeps.
    it("is indexed once its file is back, with its full count of tries", async () => {
      const offline = new Set([GONE]);
      ensureTranscript.mockRejectedValue(new Error("whisper boom"));
      const c = new IndexCoordinator(fakeStore(lib, offline), makeRunner, vi.fn(), vi.fn());
      for (let i = 0; i < 3; i++) {
        await c.sweep(tl([]));
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(ensureTranscript).not.toHaveBeenCalled();

      offline.delete(GONE);
      for (let i = 0; i < 4; i++) {
        await c.sweep(tl([]));
        await new Promise((r) => setTimeout(r, 10));
      }
      // Its parked sweeps cost it nothing: it still gets every try a present file gets.
      expect(transcribed()).toEqual([GONE, GONE, GONE]);
    });

    // A file that vanishes BETWEEN the sweep and the run is the same fact, found later.
    it("is parked, not failed, when it goes missing while queued", async () => {
      const offline = new Set<string>();
      let release!: () => void;
      ensureTranscript.mockImplementationOnce((async () => {
        await new Promise<void>((r) => (release = r));
        return { path: "t.json", parsed: {}, existed: false };
      }) as never);
      const clips = [{ id: "m0", path: "D:/first.mp3" }, ...lib];
      const c = new IndexCoordinator(fakeStore(clips, offline), makeRunner, vi.fn(), vi.fn());
      await c.sweep(tl([]));
      await settle(() => ensureTranscript.mock.calls.length > 0);
      offline.add(GONE); // gone while it waited its turn
      release();
      await new Promise((r) => setTimeout(r, 30));

      expect(transcribed()).toEqual(["D:/first.mp3"]);
      expect(reportAppError).not.toHaveBeenCalled();
      offline.delete(GONE);
      await c.sweep(tl([]));
      await settle(() => transcribed().includes(GONE));
      expect(transcribed()).toEqual(["D:/first.mp3", GONE]);
    });

    // A video goes through the proxy pass too, which parks it the same way.
    it("parks a video's proxy pass too, and makes its proxy once the file is back", async () => {
      const VIDEO = "D:/Downloads/gone.mp4";
      const offline = new Set([VIDEO]);
      const c = new IndexCoordinator(
        fakeStore([{ id: "v1", path: VIDEO }], offline),
        makeRunner,
        vi.fn(),
        vi.fn(),
      );
      for (let i = 0; i < 3; i++) {
        await c.sweep(tl([{ media_ref: "v1", kind: "video" }]));
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(processImportedMedia).not.toHaveBeenCalled();
      expect(reportAppError).not.toHaveBeenCalled();

      offline.delete(VIDEO);
      await c.sweep(tl([{ media_ref: "v1", kind: "video" }]));
      await settle(() => processImportedMedia.mock.calls.length > 0);
      expect(processImportedMedia.mock.calls.map((k) => (k as unknown[])[2])).toEqual([VIDEO]);
    });

    // Gone DURING the run: the transcriber fails on it, and that failure is the same fact.
    it("does not report a run that failed because its file went offline mid-run", async () => {
      const offline = new Set<string>();
      let vanished = false;
      ensureTranscript.mockImplementation((async (_ctx: unknown, src: string) => {
        if (src === GONE && !vanished) {
          vanished = true;
          offline.add(GONE);
          throw new Error(`ENOENT: no such file or directory, open '${GONE}'`);
        }
        return { path: "t.json", parsed: {}, existed: false };
      }) as never);
      const c = new IndexCoordinator(fakeStore(lib, offline), makeRunner, vi.fn(), vi.fn());
      await c.sweep(tl([]));
      await settle(() => transcribed().length > 0);
      await new Promise((r) => setTimeout(r, 30));
      expect(reportAppError).not.toHaveBeenCalled();

      offline.delete(GONE);
      await c.sweep(tl([]));
      await settle(() => transcribed().length > 1);
      expect(transcribed()).toEqual([GONE, GONE]);
    });

    // review-230 r2, R2-4: a transcript no sweep queues (one asked for in a language, for a part, or of a film on no
    // track) was let go when its file was offline, so once the file was back nothing made it.
    it.each([
      { asked: "in a language", language: "es", window: undefined },
      { asked: "for a part", language: "", window: { start: 59, end: 91 } },
      { asked: "whole, of a film on no track", language: "", window: undefined },
    ])(
      "makes a transcript asked for $asked once its file is back, at the next sweep",
      async ({ language, window }) => {
        const TALK = "D:/Downloads/charla.mp4";
        const offline = new Set([TALK]);
        const store = fakeStore([], offline);
        const c = new IndexCoordinator(store, makeRunner, vi.fn(), vi.fn());
        const ran = () =>
          [...ensureTranscript.mock.calls, ...runWhisper.mock.calls].map((k) => {
            const call = k as unknown[];
            return [call[1], call[3], call[4]];
          });
        try {
          expect(prioritizeTranscript("C:/p", TALK, language, window)).toBe(true);
          await settle(() => store.offlineMedia.mock.calls.length > 0);
          await c.sweep(tl([])); // still offline: kept, and nothing tried
          await new Promise((r) => setTimeout(r, 30));
          expect(ran()).toEqual([]);
          expect(reportAppError).not.toHaveBeenCalled();

          offline.delete(TALK);
          await c.sweep(tl([]));
          await settle(() => ran().length > 0);
          expect(ran()).toEqual([[TALK, language || undefined, window]]);
        } finally {
          c.dispose();
        }
      },
    );

    // review-230 r3, finding 2: a job can find its file gone, and the drive come back, between two of the editor's
    // checks of the linked files. No badge changed, so no sweep ran, and nothing queued the job again, ever.
    it("queues what waited for a file once a check finds that file, with no sweep", async () => {
      const TALK = "D:/Downloads/charla.mp4";
      const OTHER = "D:/Downloads/otra.mp4";
      const VIDEO = "D:/Downloads/hero.mp4";
      const offline = new Set([TALK, OTHER, VIDEO]);
      const store = fakeStore([{ id: "v1", path: VIDEO }], offline);
      const c = new IndexCoordinator(store, makeRunner, vi.fn(), vi.fn());
      const ran = () =>
        [...ensureTranscript.mock.calls, ...runWhisper.mock.calls]
          .map((k) => {
            const call = k as unknown[];
            return `${String(call[1])}|${String(call[3] ?? "")}`;
          })
          .sort();
      const proxied = () => processImportedMedia.mock.calls.map((k) => (k as unknown[])[2]);
      try {
        await c.sweep(tl([{ media_ref: "v1", kind: "video" }]));
        expect(prioritizeTranscript("C:/p", TALK, "es")).toBe(true);
        expect(prioritizeTranscript("C:/p", OTHER, "es")).toBe(true);
        await settle(() => store.offlineMedia.mock.calls.length >= 4);
        await new Promise((r) => setTimeout(r, 50));
        expect(ran()).toEqual([]);
        expect(proxied()).toEqual([]);

        // All three are back on disk; the check found two of them.
        offline.clear();
        c.filesBack([
          { id: "media_talk", path: TALK, external: true },
          { id: "v1", path: VIDEO, external: true },
        ]);
        await settle(() => ran().length > 1 && proxied().length > 0);
        await new Promise((r) => setTimeout(r, 50));
        // The film's own transcript and copy, and the one asked for in Spanish; not the other file's.
        expect(ran()).toEqual([`${TALK}|es`, `${VIDEO}|`].sort());
        expect(proxied()).toEqual([VIDEO]);
        expect(reportAppError).not.toHaveBeenCalled();
      } finally {
        c.dispose();
      }
    });
  });

  // review-230 r2, R2-3: the library read as having no rows when it could not be read, and the indexer took that
  // for the library: it forgot every film it knew, and the next job on one read the whole library to find its row.
  it("forgets nothing it knew when the library cannot be read", async () => {
    const HERO = "D:/films/hero.mp4";
    const lib = [{ id: "media_1", path: HERO, external: true }];
    let unreadable = false;
    const store = fakeStore(lib);
    // What each read answers while another program holds the file: none rows, or a failure.
    store.listClips.mockImplementation(async () => (unreadable ? [] : lib));
    store.readClips.mockImplementation(async () => {
      if (unreadable) throw new Error("EBUSY: resource busy or locked");
      return lib;
    });
    const c = new IndexCoordinator(store, makeRunner, vi.fn(), vi.fn());
    try {
      await c.sweep(tl([]));
      await settle(() => transcribed().length > 0);
      unreadable = true;
      await c.sweep(tl([]));
      expect(prioritizeTranscript("C:/p", HERO, "es")).toBe(true);
      await settle(() => transcribed().length > 1);
      expect(transcribed()).toEqual([HERO, HERO]);
      // Each job asked about the one row it knew, never the whole library.
      for (const call of store.offlineMedia.mock.calls)
        expect((call as unknown[])[1]).toEqual([expect.objectContaining({ id: "media_1" })]);
    } finally {
      c.dispose();
    }
  });

  // review-230 F2: two sweeps read the library at different times, and the older reading can land last (its read was
  // slow). It must not replace what the newer one learned. Here the film was relinked from a slow share to a copy on a
  // local disk (the share still holds the old file) and a second film was linked: the old file is no longer the film's,
  // and nothing is built or transcribed from it.
  it("a sweep that read the library before a newer one did changes nothing when it lands last", async () => {
    const store = fakeStore();
    let release!: (rows: unknown[]) => void;
    store.listClips
      .mockImplementationOnce(() => new Promise((r) => (release = r)))
      .mockImplementation(async () => [
        { id: "media_1", path: "E:/moved/hero.mp4" },
        { id: "media_2", path: "E:/moved/broll.mp4" },
      ]);
    const c = new IndexCoordinator(store, makeRunner, vi.fn(), vi.fn());
    const timeline = tl([{ media_ref: "media_1" }, { media_ref: "media_2" }]);
    const older = c.sweep(timeline);
    await c.sweep(timeline);
    release([{ id: "media_1", path: "D:/share/hero.mp4" }]);
    await older;
    await settle(() => transcribed().length >= 2 && processImportedMedia.mock.calls.length >= 2);
    await new Promise((r) => setTimeout(r, 30));

    const films = ["E:/moved/broll.mp4", "E:/moved/hero.mp4"];
    expect(processImportedMedia.mock.calls.map((k) => (k as unknown[])[2]).sort()).toEqual(films);
    expect(transcribed().sort()).toEqual(films);
  });

  it("the engine-down report carries the END of the error, where the NTSTATUS is", async () => {
    const long = `${"x".repeat(400)} exit code 0xC0000135`;
    ensureTranscript.mockRejectedValue(new FakeEngineDown(long));
    const clips = Array.from({ length: 3 }, (_, i) => ({ id: `m${i}`, path: `library/a${i}.mp3` }));
    const c = new IndexCoordinator(fakeStore(clips), makeRunner, vi.fn(), vi.fn());
    await c.sweep(tl([]));
    await settle(() => reportAppError.mock.calls.length > 0);
    const msg = String(reportAppError.mock.calls[0][0]);
    expect(msg).toMatch(/0xC0000135$/);
    expect(msg.length).toBeLessThan(260);
  });

  it("clears the URL cache + bumps the preview when a new proxy lands", async () => {
    processImportedMedia.mockResolvedValue(true);
    const onProxy = vi.fn();
    const c = new IndexCoordinator(fakeStore(), makeRunner, onProxy, vi.fn());
    await c.sweep(tl([{ media_ref: "library/a.mp4" }]));
    await settle(() => onProxy.mock.calls.length > 0);
    expect(clearSourceUrlCache).toHaveBeenCalled();
    expect(onProxy).toHaveBeenCalled();
  });

  // A view that looked before a film's picture was there looks again only when told of that film. Its job here may have
  // nothing to announce (another window of the project made the picture) or fail after writing it (art-daddy/backlog#740).
  it.each([
    ["finds everything made already", async () => false],
    [
      "fails part way",
      async () => {
        throw new Error("ffprobe died");
      },
    ],
  ])("a job that %s still tells the views of its own film", async (_how, job) => {
    processImportedMedia.mockImplementation(job);
    const told: unknown[] = [];
    const off = onMediaDerived((news) => told.push([news.source, news.refs]));
    const clips = [{ path: "library/a.mp4", id: "media_a" }];
    const c = new IndexCoordinator(fakeStore(clips), makeRunner, vi.fn(), vi.fn());
    try {
      await c.sweep(tl([]));
      await settle(() => told.length > 0);
      expect(told).toEqual([["library/a.mp4", ["media_a"]]]);
    } finally {
      off();
      c.dispose();
    }
  });

  it("toggles the importing overlay around a proxy transcode", async () => {
    const setImporting = vi.fn();
    (processImportedMedia as Any).mockImplementation(
      async (_s: Any, _r: Any, _src: Any, mark?: () => void) => {
        mark?.();
        return true;
      },
    );
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), setImporting);
    await c.sweep(tl([{ media_ref: "library/a.mp4" }]));
    await settle(() => setImporting.mock.calls.length >= 2);
    expect(setImporting).toHaveBeenNthCalledWith(1, true);
    expect(setImporting).toHaveBeenLastCalledWith(false);
  });

  it("indexes previewable library assets off the timeline and dedups repeat sweeps", async () => {
    const c = new IndexCoordinator(
      fakeStore([{ path: "library/lib.mp4" }]),
      makeRunner,
      vi.fn(),
      vi.fn(),
    );
    await c.sweep(tl([{ media_ref: "library/a.mp4" }]));
    await settle(() => processImportedMedia.mock.calls.length >= 2);
    await c.sweep(tl([{ media_ref: "library/a.mp4" }])); // same media -> no new work
    await new Promise((r) => setTimeout(r, 20));
    expect(processImportedMedia).toHaveBeenCalledTimes(2); // timeline + library video
  });

  it("skips the proxy for audio-only clips and no-ops after dispose", async () => {
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
    await c.sweep(tl([{ media_ref: "library/song.mp3", kind: "audio" }]));
    await settle(() => ensureTranscript.mock.calls.length > 0);
    expect(processImportedMedia).not.toHaveBeenCalled();
    c.dispose();
    c.indexSource("library/b.mp4");
    await new Promise((r) => setTimeout(r, 20));
    expect(processImportedMedia).not.toHaveBeenCalled();
    expect(transcribed()).toEqual(["library/song.mp3"]);
  });

  // 4g (owner decision 2026-10-04): every file with sound is measured whole in the background, so a
  // look at a long file finds its loudness kept; a look at a long uncached span is measured next.
  describe("loudness, measured in the background (4g)", () => {
    /** A coordinator whose measurements wait at a gate, with the first one already running. */
    async function busy(): Promise<{ c: IndexCoordinator; gates: Array<() => void> }> {
      const gates: Array<() => void> = [];
      measureLoudness.mockImplementation(async () => {
        await new Promise<void>((r) => gates.push(r));
        return FIGURES;
      });
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      for (const s of ["library/a.mp3", "library/b.mp3"]) c.indexSource(s);
      await settle(() => gates.length > 0);
      return { c, gates };
    }

    it("measures every audio and video file whole, once, and nothing else", async () => {
      const c = new IndexCoordinator(
        fakeStore([
          { id: "m1", path: "library/clip.mp4" },
          { id: "m2", path: "library/song.mp3" },
          { id: "m3", path: "library/still.png" },
        ]),
        makeRunner,
        vi.fn(),
        vi.fn(),
      );
      await c.sweep(tl([]));
      await settle(() => measureLoudness.mock.calls.length >= 2);
      await c.sweep(tl([{ media_ref: "m1" }]));
      await new Promise((r) => setTimeout(r, 20));
      expect(measured().sort()).toEqual([
        ["C:/p/library/clip.mp4", null, null],
        ["C:/p/library/song.mp3", null, null],
      ]);
      c.dispose();
    });

    it("measures a file the moment it is imported", async () => {
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      c.indexSource("library/dropped.wav");
      await settle(() => measureLoudness.mock.calls.length > 0);
      expect(measured()).toEqual([["C:/p/library/dropped.wav", null, null]]);
      c.dispose();
    });

    it("never measures a file with no sound, and does not call that a failure", async () => {
      sourceHasAudio.mockResolvedValue(false);
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      c.indexSource("library/silent.mp4");
      await settle(() => sourceHasAudio.mock.calls.length >= 2);
      await new Promise((r) => setTimeout(r, 20));
      expect(measureLoudness).not.toHaveBeenCalled();
      expect(reportAppError).not.toHaveBeenCalled();
      c.dispose();
    });

    it("measures one file at a time", async () => {
      const { c, gates } = await busy();
      c.indexSource("library/c.mp3");
      for (let i = 0; i < 3; i++) {
        expect(gates).toHaveLength(1);
        gates.shift()!();
        await settle(() => gates.length > 0, 200);
      }
      expect(measured().map((m) => m[0])).toEqual([
        "C:/p/library/a.mp3",
        "C:/p/library/b.mp3",
        "C:/p/library/c.mp3",
      ]);
      c.dispose();
    });

    it("runs a look's span next, and hands the look the figures once it has run", async () => {
      const { c, gates } = await busy();
      const look = backgroundLoudness("C:/p", "C:/media/talk.mp4", 0, 900)!;
      expect(look.first).toBe(true);
      // Asked again before it ran: the same measurement, which the second look waits on.
      const queued = backgroundLoudness("C:/p", "C:/media/talk.mp4", 0, 900)!;
      expect([queued.first, queued.result === look.result]).toEqual([false, true]);
      gates.shift()!();
      await settle(() => measureLoudness.mock.calls.length >= 2);
      expect(measured()[1]).toEqual(["C:/media/talk.mp4", 0, 900]);
      // ...and again while it runs.
      const running = backgroundLoudness("C:/p", "C:/media/talk.mp4", 0, 900)!;
      expect([running.first, running.result === look.result]).toEqual([false, true]);
      expect(gates).toHaveLength(1); // still one measurement at a time
      gates.shift()!();
      expect(await look.result).toEqual(FIGURES);
      await settle(() => gates.length > 0);
      gates.shift()!();
      expect(measured().map((m) => m[0])).toEqual([
        "C:/p/library/a.mp3",
        "C:/media/talk.mp4",
        "C:/p/library/b.mp3",
      ]);
      c.dispose();
    });

    it("hands a failure to the look waiting on it, reports it, and retries it boundedly", async () => {
      const boom = { error: "loudness could not be measured: boom" };
      measureLoudness.mockResolvedValue(boom);
      const c = new IndexCoordinator(
        fakeStore([{ id: "m1", path: "library/a.mp3" }]),
        makeRunner,
        vi.fn(),
        vi.fn(),
      );
      expect(await backgroundLoudness("C:/p", "C:/media/talk.mp4", null, null)!.result).toEqual(
        boom,
      );
      for (let i = 0; i < 4; i++) {
        await c.sweep(tl([]));
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(measured().filter((m) => m[0] === "C:/p/library/a.mp3")).toHaveLength(3);
      const reports = reportAppError.mock.calls.map((k) => String(k[0]));
      expect(reports.some((m) => /index loudness failed/.test(m) && m.includes("boom"))).toBe(true);
      c.dispose();
    });

    it("settles every waiting look when the project closes, and measures nothing more", async () => {
      const { c, gates } = await busy();
      const look = backgroundLoudness("C:/p", "C:/media/talk.mp4", null, null)!;
      c.dispose();
      expect(await look.result).toEqual({ error: expect.stringMatching(/closed/) });
      expect(backgroundLoudness("C:/p", "C:/media/talk.mp4", null, null)).toBeNull();
      expect(c.measureSoon("C:/media/talk.mp4", null, null)).toBeNull();
      gates.shift()!();
      await new Promise((r) => setTimeout(r, 20));
      expect(measureLoudness).toHaveBeenCalledTimes(1);
      expect(reportAppError).not.toHaveBeenCalled();
    });

    it("measures each span of a file on its own, never one for another", async () => {
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      const spans: Array<[number | null, number | null]> = [
        [0, 900],
        [0, 1800],
        [900, 1800],
        [300, null],
        [null, null],
      ];
      const looks = spans.map(([a, b]) => backgroundLoudness("C:/p", "C:/media/talk.mp4", a, b)!);
      expect(looks.map((l) => l.first)).toEqual([true, true, true, true, true]);
      await Promise.all(looks.map((l) => l.result));
      expect(
        measured()
          .map((m) => [m[1], m[2]])
          .sort(),
      ).toEqual(spans.slice().sort());
      c.dispose();
    });

    // A LINKED file's catalog path is its absolute path, so the sweep's whole-file job and a look
    // at the whole file are the same job.
    it("a look at a whole file the sweep is measuring waits on that run, not a second one", async () => {
      const LINKED = "D:/media/long.mp3";
      const gates: Array<() => void> = [];
      measureLoudness.mockImplementation(async () => {
        await new Promise<void>((r) => gates.push(r));
        return FIGURES;
      });
      const c = new IndexCoordinator(
        fakeStore([{ id: "m1", path: LINKED }]),
        makeRunner,
        vi.fn(),
        vi.fn(),
      );
      await c.sweep(tl([]));
      await settle(() => gates.length > 0);
      const look = backgroundLoudness("C:/p", LINKED, null, null)!;
      expect(look.first).toBe(true);
      gates.shift()!();
      expect(await look.result).toEqual(FIGURES);
      await new Promise((r) => setTimeout(r, 20));
      expect(measured()).toEqual([[LINKED, null, null]]);
      c.dispose();
    });

    it("a look at a whole file the sweep has queued moves it forward, not a copy of it", async () => {
      const gates: Array<() => void> = [];
      measureLoudness.mockImplementation(async () => {
        await new Promise<void>((r) => gates.push(r));
        return FIGURES;
      });
      const lib = ["D:/a.mp3", "D:/b.mp3", "D:/c.mp3"].map((path, i) => ({ id: `m${i}`, path }));
      const c = new IndexCoordinator(fakeStore(lib), makeRunner, vi.fn(), vi.fn());
      await c.sweep(tl([]));
      await settle(() => gates.length > 0); // a runs; b is next, then c
      for (const next of ["D:/b.mp3", "D:/c.mp3"])
        expect(backgroundLoudness("C:/p", next, null, null)!.first).toBe(true);
      for (let i = 0; i < 4; i++) {
        gates.shift()?.();
        await settle(() => gates.length > 0, 100);
      }
      expect(measured().map((m) => m[0])).toEqual(["D:/a.mp3", "D:/c.mp3", "D:/b.mp3"]);
      c.dispose();
    });

    it("tells the look why a file was not measured: offline, or no sound", async () => {
      const offline = new Set(["D:/gone.mp3"]);
      const c = new IndexCoordinator(fakeStore([], offline), makeRunner, vi.fn(), vi.fn());
      expect(await backgroundLoudness("C:/p", "D:/gone.mp3", null, null)!.result).toEqual({
        error: expect.stringMatching(/offline/),
      });
      sourceHasAudio.mockResolvedValue(false);
      expect(await backgroundLoudness("C:/p", "D:/mute.mp4", null, null)!.result).toEqual({
        error: expect.stringMatching(/no sound/),
      });
      expect(measureLoudness).not.toHaveBeenCalled();
      expect(reportAppError).not.toHaveBeenCalled();
      c.dispose();
    });

    it("a measurement that throws reaches the look and is reported", async () => {
      measureLoudness.mockRejectedValue(new Error("kaboom"));
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      expect(await backgroundLoudness("C:/p", "D:/a.mp3", null, null)!.result).toEqual({
        error: expect.stringContaining("kaboom"),
      });
      expect(String(reportAppError.mock.calls[0]?.[0])).toMatch(/index loudness failed.*kaboom/);
      c.dispose();
    });

    // The web build has no runner. A look must hear so, not wait on a queue nothing drains; and a
    // runner that comes back later measures what is asked then.
    it("answers a look when there is no runner, and measures once there is one", async () => {
      let runnerUp = false;
      const c = new IndexCoordinator(
        fakeStore(),
        async () => {
          if (!runnerUp) throw new Error("no runner here");
          return runner;
        },
        vi.fn(),
        vi.fn(),
      );
      expect(await backgroundLoudness("C:/p", "D:/a.mp3", null, null)!.result).toEqual({
        error: expect.stringMatching(/cannot be measured/),
      });
      runnerUp = true;
      expect(await backgroundLoudness("C:/p", "D:/a.mp3", null, null)!.result).toEqual(FIGURES);
      c.dispose();
    });

    // The editor and the agent's tool host name the same project's folder in either slash, with or
    // without a trailing one.
    it("is reached by its project's folder however the folder is written", async () => {
      const c = new IndexCoordinator(
        { ...fakeStore(), projectDir: "C:\\p\\\\" },
        makeRunner,
        vi.fn(),
        vi.fn(),
      );
      expect(await backgroundLoudness("C:/p", "D:/a.mp3", null, null)!.result).toEqual(FIGURES);
      c.dispose();
    });
  });

  it("dispose() aborts the IN-FLIGHT proxy job, not just the queue", async () => {
    let captured: AbortSignal | undefined;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    (processImportedMedia as Any).mockImplementation(
      async (_s: Any, _r: Any, _src: Any, _mark: Any, signal?: AbortSignal) => {
        captured = signal;
        await gate; // stay in-flight (like a running ffmpeg) until released
        return false;
      },
    );
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
    await c.sweep(tl([{ media_ref: "library/a.mp4" }]));
    await settle(() => captured !== undefined);
    expect(captured?.aborted).toBe(false); // running, not yet disposed
    c.dispose();
    expect(captured?.aborted).toBe(true); // dispose kills the in-flight process' signal
    release();
    await new Promise((r) => setTimeout(r, 0)); // let the drain unwind
  });

  // 4i, closing the project (owner decision 2026-10-04): the file in progress finishes, into the app
  // cache; the queue behind it is dropped. Only the proxy, which writes into the project, is stopped.
  describe("closing the project (4i)", () => {
    const stopped = (signals: Array<AbortSignal | undefined>): boolean[] =>
      signals.map((s) => s?.aborted ?? false);

    it("lets the transcription in progress run to its end, and starts nothing queued behind it", async () => {
      const gates: Array<() => void> = [];
      const signals: Array<AbortSignal | undefined> = [];
      (ensureTranscript as Any).mockImplementation(async (ctx: Any) => {
        signals.push(ctx.signal);
        await new Promise<void>((r) => gates.push(r));
        return { path: "t.json", parsed: {}, existed: false };
      });
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      for (const s of ["library/a.mp3", "library/b.mp3"]) c.indexSource(s);
      await settle(() => gates.length > 0);
      c.dispose();
      expect(stopped(signals)).toEqual([false]);
      gates.shift()!();
      await new Promise((r) => setTimeout(r, 20));
      expect(transcribed()).toEqual(["library/a.mp3"]);
      expect(stopped(signals)).toEqual([false]);
      expect(reportAppError).not.toHaveBeenCalled();
    });

    it("lets a window a look handed it run to its end too", async () => {
      runWhisper.mockReset();
      const gates: Array<() => void> = [];
      const signals: Array<AbortSignal | undefined> = [];
      runWhisper.mockImplementation(async (ctx: Any) => {
        signals.push(ctx.signal);
        await new Promise<void>((r) => gates.push(r));
        return {};
      });
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      prioritizeTranscript("C:/p", "C:/media/talk.mp4", "", { start: 59, end: 91 });
      prioritizeTranscript("C:/p", "C:/media/talk.mp4", "", { start: 300, end: 330 });
      await settle(() => gates.length > 0);
      c.dispose();
      gates.shift()!();
      await new Promise((r) => setTimeout(r, 20));
      expect(stopped(signals)).toEqual([false]);
      expect(runWhisper).toHaveBeenCalledTimes(1);
    });

    it("lets the loudness measurement in progress run to its end, and starts nothing queued behind it", async () => {
      const gates: Array<() => void> = [];
      const signals: Array<AbortSignal | undefined> = [];
      (measureLoudness as Any).mockImplementation(async (ctx: Any) => {
        signals.push(ctx.signal);
        await new Promise<void>((r) => gates.push(r));
        return FIGURES;
      });
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      for (const s of ["library/a.mp3", "library/b.mp3"]) c.indexSource(s);
      await settle(() => gates.length > 0);
      c.dispose();
      gates.shift()!();
      await new Promise((r) => setTimeout(r, 20));
      expect(stopped(signals)).toEqual([false]);
      expect(measured().map((m) => m[0])).toEqual(["C:/p/library/a.mp3"]);
    });

    it("says nothing when the transcription in progress fails after the close", async () => {
      let fail!: (e: Error) => void;
      (ensureTranscript as Any).mockImplementation(
        () => new Promise((_r, reject) => (fail = reject)),
      );
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      c.indexSource("library/a.mp3");
      await settle(() => fail !== undefined);
      c.dispose();
      fail(new Error("whisper-cli failed (code=1)"));
      await new Promise((r) => setTimeout(r, 20));
      expect(reportAppError).not.toHaveBeenCalled();
    });
  });

  // 4i: the indexer's work takes turns app-wide (workGate.ts): nothing starts while an export is
  // queued or running, and one transcription at a time across every project.
  describe("taking turns (4i)", () => {
    const counts = (): number[] => [
      ensureTranscript.mock.calls.length,
      measureLoudness.mock.calls.length,
    ];

    it("starts no transcription or measurement while an export runs, and both once it ends", async () => {
      setExportsBusy(true);
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      c.indexSource("library/a.mp3");
      await new Promise((r) => setTimeout(r, 20));
      expect(counts()).toEqual([0, 0]);
      setExportsBusy(false);
      await settle(() => counts().every((n) => n > 0));
      expect(counts()).toEqual([1, 1]);
      // Handed over as background work: its whisper does not queue among the looks'.
      expect((ensureTranscript.mock.calls[0] as Any[])[0].background).toBe(true);
      expect((measureLoudness.mock.calls[0] as Any[])[0].background).toBe(true);
      c.dispose();
    });

    it("drops a job still waiting for its turn when the project closes", async () => {
      setExportsBusy(true);
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      c.indexSource("library/a.mp3");
      prioritizeTranscript("C:/p", "C:/media/talk.mp4", "", { start: 59, end: 91 });
      await new Promise((r) => setTimeout(r, 10));
      c.dispose();
      setExportsBusy(false);
      await new Promise((r) => setTimeout(r, 20));
      expect(counts()).toEqual([0, 0]);
      expect(runWhisper).not.toHaveBeenCalled();
    });

    // After a crash of the page, a transcription the dead page started may still be at work in the
    // app process. It holds the whisper turn only once this page has taken it over, so until then no
    // transcription here may take the turn: it would run beside it.
    it("starts no transcription before the page has taken over what a crashed page left running", async () => {
      let takenOver!: () => void;
      adoptTranscriptions.mockReturnValue(new Promise<number>((r) => (takenOver = () => r(1))));
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      c.indexSource("library/a.mp3");
      prioritizeTranscript("C:/p", "C:/media/talk.mp4", "", { start: 59, end: 91 });
      await new Promise((r) => setTimeout(r, 20));
      expect([transcribed(), runWhisper.mock.calls.length]).toEqual([[], 0]);
      // Loudness is ffmpeg's, not whisper's: it does not wait.
      expect(measureLoudness).toHaveBeenCalled();
      takenOver();
      await settle(() => transcribed().length > 0 && runWhisper.mock.calls.length > 0);
      expect([transcribed(), runWhisper.mock.calls.length]).toEqual([["library/a.mp3"], 1]);
      c.dispose();
    });

    it("runs one transcription at a time across two projects, a closed one's included", async () => {
      const gates: Array<() => void> = [];
      (ensureTranscript as Any).mockImplementation(async () => {
        await new Promise<void>((r) => gates.push(r));
        return { path: "t.json", parsed: {}, existed: false };
      });
      const a = new IndexCoordinator(
        { ...fakeStore(), projectDir: "C:/a" },
        makeRunner,
        vi.fn(),
        vi.fn(),
      );
      const b = new IndexCoordinator(
        { ...fakeStore(), projectDir: "C:/b" },
        makeRunner,
        vi.fn(),
        vi.fn(),
      );
      a.indexSource("library/a.mp3");
      await settle(() => gates.length > 0);
      a.dispose(); // its transcription in progress runs on, and keeps the turn
      b.indexSource("library/b.mp3");
      await new Promise((r) => setTimeout(r, 20));
      expect(transcribed()).toEqual(["library/a.mp3"]);
      gates.shift()!();
      await settle(() => gates.length > 0);
      expect(transcribed()).toEqual(["library/a.mp3", "library/b.mp3"]);
      gates.shift()!();
      b.dispose();
    });

    it("measures one file at a time across two projects", async () => {
      const gates: Array<() => void> = [];
      (measureLoudness as Any).mockImplementation(async () => {
        await new Promise<void>((r) => gates.push(r));
        return FIGURES;
      });
      const a = new IndexCoordinator(
        { ...fakeStore(), projectDir: "C:/a" },
        makeRunner,
        vi.fn(),
        vi.fn(),
      );
      const b = new IndexCoordinator(
        { ...fakeStore(), projectDir: "C:/b" },
        makeRunner,
        vi.fn(),
        vi.fn(),
      );
      a.indexSource("library/a.mp3");
      await settle(() => gates.length > 0);
      // Started once the first is measuring (two projects never load the indexer's modules at the
      // same moment: see `ready`).
      b.indexSource("library/b.mp3");
      await new Promise((r) => setTimeout(r, 20));
      expect(gates).toHaveLength(1);
      gates.shift()!();
      await settle(() => gates.length > 0);
      expect(measured().map((m) => m[0])).toEqual(["C:/p/library/a.mp3", "C:/p/library/b.mp3"]);
      gates.shift()!();
      a.dispose();
      b.dispose();
    });
  });

  // T-34 step 3. Every run of the speech engine costs a start-up that no clip shortens, so short clips that
  // are waiting share one. What is checked is the OUTCOME: which clips each run of the engine was handed.
  describe("clips that share one run of the engine", () => {
    /** This machine's measured pace: 0.5 s of work per second of audio (3 s to begin), so a run may hold 18 s of audio. */
    const CAP_S = 18;
    beforeEach(() => localStorage.setItem(SPEECH_PACE_KEY, JSON.stringify([[100, 53, "gpu", 3]])));
    afterEach(() => {
      localStorage.removeItem(SPEECH_PACE_KEY);
      setExportsBusy(false);
    });

    /** How long each clip is, in seconds (keyed by its library name or path); any other is of unknown length. */
    const lengths = (secondsOf: Record<string, number>): void => {
      sourceDurationSeconds.mockImplementation(
        async (_runner: unknown, abs: unknown) => secondsOf[String(abs).replace("C:/p/", "")] ?? 0,
      );
    };
    const names = (n: number): string[] =>
      Array.from({ length: n }, (_, i) => `library/c${i + 1}.mp3`);
    const allTake = (clips: readonly string[], seconds: number): Record<string, number> =>
      Object.fromEntries(clips.map((n) => [n, seconds]));
    const okFor = (refs: readonly string[]) =>
      refs.map(() => ({ ok: true as const, existed: false }));

    /** Every run of the engine so far, in the order they started, as the clips each was handed. */
    const runs = (): string[][] =>
      [
        ...ensureTranscript.mock.calls.map((call, i) => ({
          at: ensureTranscript.mock.invocationCallOrder[i],
          clips: [(call as Any[])[1] as string],
        })),
        ...ensureTranscripts.mock.calls.map((call, i) => ({
          at: ensureTranscripts.mock.invocationCallOrder[i],
          clips: [...((call as Any[])[1] as string[])],
        })),
        ...runWhisper.mock.calls.map((call, i) => ({
          at: runWhisper.mock.invocationCallOrder[i],
          clips: [(call as Any[])[1] as string],
        })),
      ]
        .sort((a, b) => a.at - b.at)
        .map((r) => r.clips);
    const clipsRun = (): number => runs().flat().length;
    /** Queue with `queue` (which waits for nothing) while the clock the queue reads says `ms`: when each file it
     *  queues joined the queue. */
    const queuedAt = (ms: number, queue: () => void): void => {
      const clock = vi.spyOn(performance, "now").mockReturnValue(ms);
      try {
        queue();
      } finally {
        clock.mockRestore();
      }
    };

    it("hands short clips that are waiting to ONE run, in the order they were queued", async () => {
      const clips = names(6);
      lengths(allTake(clips, 2));
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      for (const n of clips) c.indexSource(n);
      await settle(() => clipsRun() >= 6);
      expect(runs()).toEqual([clips]);
      expect(ensureTranscript).not.toHaveBeenCalled();
      // as background work, for the default model and the default language
      const call = ensureTranscripts.mock.calls[0] as Any[];
      expect([call[0].background, call[2], call[3]]).toEqual([true, undefined, undefined]);
      c.dispose();
    });

    it("fills a run only up to the audio this machine does in a few seconds, and starts the next with the rest", async () => {
      const clips = names(7);
      lengths(allTake(clips, 6)); // three of them are exactly CAP_S
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      for (const n of clips) c.indexSource(n);
      await settle(() => clipsRun() >= 7);
      expect(runs()).toEqual([clips.slice(0, 3), clips.slice(3, 6), clips.slice(6)]);
      c.dispose();
    });

    it("never takes more than the engine's own limit of files into one run", async () => {
      const clips = names(20);
      lengths(allTake(clips, 0.5)); // all twenty fit in the audio, but not in one run
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      for (const n of clips) c.indexSource(n);
      await settle(() => clipsRun() >= 20);
      expect(runs().flat()).toEqual(clips);
      expect(Math.max(...runs().map((r) => r.length))).toBe(BATCH_MAX_FILES);
      c.dispose();
    });

    it("does not measure the whole queue to choose one run", async () => {
      const clips = names(40);
      lengths(allTake(clips, 1));
      let open!: () => void;
      ensureTranscripts.mockImplementation(async (_ctx, refs) => {
        await new Promise<void>((r) => (open = r));
        return okFor(refs);
      });
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      for (const n of clips) c.indexSource(n);
      await settle(() => ensureTranscripts.mock.calls.length > 0);
      expect(sourceDurationSeconds.mock.calls.length).toBeLessThanOrEqual(BATCH_LOOKAHEAD);
      open();
      c.dispose();
    });

    it("runs a clip somebody asked for while it waited FIRST and ALONE, then the rest together", async () => {
      setExportsBusy(true);
      const clips = names(4);
      // the asked-for clip is short enough to share a run, so only being asked for keeps it out of one
      lengths({ ...allTake(clips, 2), "C:/media/talk.mp4": 2 });
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      for (const n of clips) c.indexSource(n);
      await new Promise((r) => setTimeout(r, 20)); // all four are waiting for their turn
      expect(prioritizeTranscript("C:/p", "C:/media/talk.mp4", "")).toBe(true);
      setExportsBusy(false);
      await settle(() => clipsRun() >= 5);
      expect(runs()).toEqual([["C:/media/talk.mp4"], clips]);
      c.dispose();
    });

    it("puts a clip somebody asks for while the lengths are still being read ahead of the run being chosen", async () => {
      const clips = names(3);
      let reading!: () => void;
      const gate = new Promise<void>((r) => (reading = r));
      sourceDurationSeconds.mockImplementation(async () => {
        await gate;
        return 2;
      });
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      for (const n of clips) c.indexSource(n);
      await settle(() => sourceDurationSeconds.mock.calls.length >= 3); // the run is being chosen
      prioritizeTranscript("C:/p", "C:/media/talk.mp4", "");
      reading();
      await settle(() => clipsRun() >= 4);
      expect(runs()).toEqual([["C:/media/talk.mp4"], clips]);
      c.dispose();
    });

    it("runs a clip whose length cannot be told on its own, and the others still share a run", async () => {
      const clips = names(4);
      lengths({ ...allTake(clips, 2), [clips[1]]: 0 });
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      for (const n of clips) c.indexSource(n);
      await settle(() => clipsRun() >= 4);
      expect(runs()).toEqual([[clips[0], clips[2], clips[3]], [clips[1]]]);
      c.dispose();
    });

    it("leaves a clip with no sound out of the run without reporting it, and the rest still share it", async () => {
      const clips = names(4);
      lengths(allTake(clips, 2));
      (sourceHasAudio as Any).mockImplementation(
        async (_ctx: unknown, abs: unknown) => !String(abs).endsWith("c2.mp3"),
      );
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      for (const n of clips) c.indexSource(n);
      await settle(() => clipsRun() >= 3);
      await new Promise((r) => setTimeout(r, 20));
      expect(runs()).toEqual([[clips[0], clips[2], clips[3]]]);
      expect(reportAppError).not.toHaveBeenCalled();
      c.dispose();
    });

    it("reports a clip the run failed on by itself, and tries only that one again", async () => {
      const clips = names(4);
      lengths(allTake(clips, 2));
      ensureTranscripts.mockImplementationOnce(async (_ctx, refs) =>
        refs.map((r) =>
          r === clips[1]
            ? { ok: false as const, error: new Error("whisper boom") }
            : { ok: true as const, existed: false },
        ),
      );
      const rows = clips.map((path, i) => ({ id: `m${i}`, path }));
      const c = new IndexCoordinator(fakeStore(rows), makeRunner, vi.fn(), vi.fn());
      await c.sweep(tl([]));
      await settle(() => reportAppError.mock.calls.length > 0);
      expect(reportAppError).toHaveBeenCalledTimes(1);
      expect(String(reportAppError.mock.calls[0][0])).toMatch(
        /index transcript failed \(attempt 1\).*whisper boom/,
      );
      // the next sweep asks again for that clip and for no other
      await c.sweep(tl([]));
      await settle(() => clipsRun() >= 5);
      expect(runs()).toEqual([clips, [clips[1]]]);
      c.dispose();
    });

    it("gives up on a clip that fails every time after the same few tries a clip alone gets", async () => {
      const clips = names(3);
      lengths(allTake(clips, 2));
      ensureTranscripts.mockImplementation(async (_ctx, refs) =>
        refs.map((r) =>
          r === clips[0]
            ? { ok: false as const, error: new Error("corrupt audio") }
            : { ok: true as const, existed: false },
        ),
      );
      ensureTranscript.mockRejectedValue(new Error("corrupt audio"));
      const rows = clips.map((path, i) => ({ id: `m${i}`, path }));
      const c = new IndexCoordinator(fakeStore(rows), makeRunner, vi.fn(), vi.fn());
      for (let sweep = 0; sweep < 6; sweep++) {
        await c.sweep(tl([]));
        await new Promise((r) => setTimeout(r, 25));
      }
      expect(reportAppError).toHaveBeenCalledTimes(3); // MAX_ATTEMPTS
      expect(runs().filter((r) => r.includes(clips[0]))).toHaveLength(3);
      c.dispose();
    });

    it("counts a failure to START the engine once per run, however many clips were in it", async () => {
      const clips = names(18);
      lengths(allTake(clips, 3)); // six to a run
      ensureTranscripts.mockImplementation(async (_ctx, refs) =>
        refs.map(() => ({ ok: false as const, error: new FakeEngineDown("0xC0000135") })),
      );
      const rows = clips.map((path, i) => ({ id: `m${i}`, path }));
      const c = new IndexCoordinator(fakeStore(rows), makeRunner, vi.fn(), vi.fn());
      await c.sweep(tl([]));
      await settle(() => reportAppError.mock.calls.length > 0);
      await new Promise((r) => setTimeout(r, 30));
      // three runs were tried before the machine was given up on: not one run that gave up on it
      expect(runs().map((r) => r.length)).toEqual([6, 6, 6]);
      expect(reportAppError).toHaveBeenCalledTimes(1);
      expect(String(reportAppError.mock.calls[0][0])).toMatch(/speech engine unavailable/i);
      c.dispose();
    });

    it("treats every clip of the run in progress as running, so asking for one of them queues nothing again", async () => {
      const clips = names(4);
      lengths(allTake(clips, 2));
      let open!: () => void;
      ensureTranscripts.mockImplementation(async (_ctx, refs) => {
        await new Promise<void>((r) => (open = r));
        return okFor(refs);
      });
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      for (const n of clips) c.indexSource(n);
      await settle(() => ensureTranscripts.mock.calls.length > 0);
      expect(prioritizeTranscript("C:/p", clips[2], "")).toBe(true);
      open();
      await new Promise((r) => setTimeout(r, 30));
      expect(runs()).toEqual([clips]);
      c.dispose();
    });

    it("lets the run in progress finish when the project closes, and starts none of the next", async () => {
      const clips = names(6);
      lengths(allTake(clips, 6)); // three to a run
      let open!: () => void;
      ensureTranscripts.mockImplementation(async (_ctx, refs) => {
        await new Promise<void>((r) => (open = r));
        return okFor(refs);
      });
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      for (const n of clips) c.indexSource(n);
      await settle(() => ensureTranscripts.mock.calls.length > 0);
      c.dispose();
      open();
      await new Promise((r) => setTimeout(r, 30));
      expect(runs()).toEqual([clips.slice(0, 3)]);
      expect(reportAppError).not.toHaveBeenCalled();
    });

    // The rule that survives any rewrite of how a run is chosen: whatever is queued, every clip is run
    // exactly once, a run of several fits the engine's limits, and the clips queued together are taken
    // shortest first, a length nobody could tell last, equal ones in the order they were queued
    // (art-daddy/backlog#1081).
    it("property: every queued clip runs exactly once, in a run that fits, the shortest first", async () => {
      await fc.assert(
        fc.asyncProperty(
          fc.array(fc.constantFrom(0, 1, 2, 3, 5, 8, 13, 21, 40), { minLength: 1, maxLength: 12 }),
          async (seconds) => {
            ensureTranscript.mockClear();
            ensureTranscripts.mockClear();
            const clips = seconds.map((_, i) => `library/p${i + 1}.mp3`);
            lengths(Object.fromEntries(clips.map((n, i) => [n, seconds[i]])));
            const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
            queuedAt(0, () => {
              for (const n of clips) c.indexSource(n);
            });
            await settle(() => clipsRun() >= clips.length, 3000);
            c.dispose();
            const got = runs();
            const secondsOf = (n: string): number => seconds[clips.indexOf(n)];
            const longest = (n: string): number => secondsOf(n) || Infinity;
            const shortestFirst = [...clips].sort(
              (a, b) => longest(a) - longest(b) || clips.indexOf(a) - clips.indexOf(b),
            );
            expect(got.flat()).toEqual(shortestFirst);
            for (const run of got) {
              if (run.length === 1) continue;
              expect(run.length).toBeLessThanOrEqual(BATCH_MAX_FILES);
              expect(run.every((n) => secondsOf(n) > 0)).toBe(true);
              expect(run.reduce((t, n) => t + secondsOf(n), 0)).toBeLessThanOrEqual(CAP_S);
            }
          },
        ),
        { numRuns: 25 },
      );
    });

    // art-daddy/backlog#1081. Which file the queue takes next (transcriptOrder.ts): a file somebody waits for, then
    // the files the open timeline uses, then the shortest, and no file is passed once it is due. Chosen again at each
    // pick, and a run that started is never stopped. What is checked is which files each run was handed, and what a
    // tool and the chip are told while they wait.
    describe("the order the queue takes files in (art-daddy/backlog#1081)", () => {
      beforeEach(() => __resetSpeechJobs());
      const [podcast, clip] = ["library/podcast.mp3", "library/clip.mp3"];

      it("runs a short file queued after a long one first", async () => {
        lengths({ [podcast]: 600, [clip]: 5 });
        const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
        c.indexSource(podcast);
        c.indexSource(clip);
        await settle(() => clipsRun() >= 2);
        expect(runs()).toEqual([[clip], [podcast]]);
        c.dispose();
      });

      it("never stops the file that is running: a shorter one queued meanwhile runs after it", async () => {
        lengths({ [podcast]: 600, [clip]: 5 });
        let open!: () => void;
        ensureTranscript.mockImplementationOnce(async () => {
          await new Promise<void>((r) => (open = r));
          return { path: "t.json", parsed: {}, existed: false };
        });
        const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
        c.indexSource(podcast);
        await settle(() => clipsRun() >= 1);
        c.indexSource(clip);
        await new Promise((r) => setTimeout(r, 20));
        expect(runs()).toEqual([[podcast]]);
        open();
        await settle(() => clipsRun() >= 2);
        expect(runs()).toEqual([[podcast], [clip]]);
        c.dispose();
      });

      it("reads at the pick the length of each file as it is then: a file written over while it waited runs alone", async () => {
        setExportsBusy(true);
        const [a, b] = names(2);
        lengths({ [a]: 5, [b]: 5 });
        const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
        c.indexSource(a);
        c.indexSource(b);
        await settle(() => sourceDurationSeconds.mock.calls.length >= 2); // read for the order
        lengths({ [a]: 600, [b]: 5 }); // a long film was exported over the first file while it waited
        setExportsBusy(false);
        await settle(() => clipsRun() >= 2);
        expect([...runs().flat()].sort()).toEqual([a, b]);
        // 605 s of audio never shares one run as the 10 s it was when it was read for the order
        expect(runs().every((run) => run.length === 1)).toBe(true);
        c.dispose();
      });

      it("runs a library file a clip on the open timeline now uses before the library files queued with it", async () => {
        setExportsBusy(true); // the queue waits for its turn while the person places a clip
        const clips = names(3);
        lengths({ ...allTake(clips, 10), [clips[2]]: 300 }); // the placed one is the longest
        const rows = clips.map((path, i) => ({ id: `m${i}`, path }));
        const c = new IndexCoordinator(fakeStore(rows), makeRunner, vi.fn(), vi.fn());
        await c.sweep(tl([]));
        await new Promise((r) => setTimeout(r, 20));
        await c.sweep(tl([{ media_ref: "m2" }]));
        setExportsBusy(false);
        await settle(() => clipsRun() >= 3);
        expect(runs()).toEqual([[clips[2]], [clips[0]], [clips[1]]]);
        c.dispose();
      });

      it("tells a tool where a file stands as the queue is ordered now", async () => {
        setExportsBusy(true);
        lengths({ [podcast]: 600, [clip]: 5 });
        const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
        c.indexSource(podcast);
        c.indexSource(clip);
        const where = (source: string) => transcriptQueueStatus("C:/p", source, "");
        await settle(() => where(clip)?.ahead === 0);
        expect(where(clip)).toEqual({ state: "queued", ahead: 0, held_by: "export" });
        expect(where(podcast)).toEqual({ state: "queued", ahead: 1, held_by: "export" });
        c.dispose();
      });

      it("names on the chip the file that comes first while an export holds the turn, and a file asked for once it is", async () => {
        setExportsBusy(true);
        lengths({ [podcast]: 600, [clip]: 5 });
        const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
        c.indexSource(podcast);
        c.indexSource(clip);
        const labels = (): string[] => useSpeechJobs.getState().jobs.map((j) => j.label);
        // the lengths are read beside the wait: the chip names the short file once its length is known
        await settle(() => labels()[0] === "clip.mp3");
        expect(labels()).toEqual(["clip.mp3"]);
        prioritizeTranscript("C:/p", "C:/media/talk.mp4", "");
        expect(labels()).toEqual(["talk.mp4"]);
        c.dispose();
      });

      it("serves the files asked for in the order they were asked for, and asking again keeps a file's place", async () => {
        const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
        for (const f of ["a", "b", "c"]) prioritizeTranscript("C:/p", `C:/media/${f}.mp4`, "");
        prioritizeTranscript("C:/p", "C:/media/b.mp4", "");
        await settle(() => clipsRun() >= 3);
        expect(runs()).toEqual([["C:/media/a.mp4"], ["C:/media/b.mp4"], ["C:/media/c.mp4"]]);
        c.dispose();
      });

      it("lets a shorter file pass a long one only until the long one is due", async () => {
        const [long, early, late] = ["library/long.mp3", "library/early.mp3", "library/late.mp3"];
        lengths({ [early]: 10, [late]: 10 }); // the long one's length cannot be told: it counts as the longest
        const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
        queuedAt(0, () => c.indexSource(long));
        queuedAt(1_000, () => c.indexSource(early));
        // An hour on: a file no clip on the timeline uses is due within the hour, so the long one is due now.
        queuedAt(3_600_001, () => c.indexSource(late));
        await settle(() => clipsRun() >= 3);
        expect(runs()).toEqual([[early], [long], [late]]);
        c.dispose();
      });
    });
  });
});

// UJ-091: the person is waiting for the copy of ONE clip (the one under the playhead, else the first on the timeline), and the queue used to be plain first-in
// first-out, so a clip dropped last waited behind every earlier import. Only this queue is reordered (speech, loudness and exports are other queues).
describe("the copy of the clip the person is looking at is built first (UJ-091)", () => {
  const PATHS = [
    "library/a.mp4",
    "library/b.mp4",
    "library/c.mp4",
    "library/d.mp4",
    "library/e.mp4",
  ];
  /** A timeline whose clips sit at `starts` (frames, 30 fps, 60 frames long), in the track order given. */
  function spans(starts: Record<string, number>): Timeline {
    return {
      canvas: { width: 1, height: 1, fps: 30 },
      tracks: [
        {
          id: "v",
          clips: Object.entries(starts).map(([ref, at], i) => ({
            id: `c${i}`,
            media_ref: ref,
            timeline_in: at,
            timeline_out: at + 60,
          })),
        },
      ],
    } as Any;
  }
  /** Every copy waits at its own gate; `started` is the order the workers took them in. */
  function gated() {
    const started: string[] = [];
    const open = new Map<string, () => void>();
    (processImportedMedia as Any).mockImplementation(async (_s: Any, _r: Any, src: string) => {
      started.push(src);
      await new Promise<void>((res) => open.set(src, res));
      return false;
    });
    return { started, open, release: (src: string) => open.get(src)?.() };
  }

  it("a sweep puts the clip under the playhead ahead of the copies that were queued first", async () => {
    const g = gated();
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
    // a..e in that order; e is under the playhead (frame 300 = 10 s)
    await c.sweep(
      spans({
        "library/a.mp4": 0,
        "library/b.mp4": 60,
        "library/c.mp4": 120,
        "library/d.mp4": 180,
        "library/e.mp4": 290,
      }),
      10,
    );
    await settle(() => g.started.length >= 2);
    expect(g.started[0]).toBe("library/e.mp4");
    c.dispose();
  });

  it("with the playhead past every clip, the first clip ON THE TIMELINE goes first, not the first in track order", async () => {
    const g = gated();
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
    // track order a, b, c, d, e but c starts first on the timeline
    await c.sweep(
      spans({
        "library/a.mp4": 500,
        "library/b.mp4": 400,
        "library/c.mp4": 10,
        "library/d.mp4": 300,
        "library/e.mp4": 200,
      }),
      1000,
    );
    await settle(() => g.started.length >= 2);
    expect(g.started[0]).toBe("library/c.mp4");
    c.dispose();
  });

  it("moving the playhead to another clip puts that clip's copy next among those still waiting, and never interrupts one that is running", async () => {
    const g = gated();
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
    const timeline = spans({
      "library/a.mp4": 0,
      "library/b.mp4": 100,
      "library/c.mp4": 200,
      "library/d.mp4": 300,
      "library/e.mp4": 400,
    });
    await c.sweep(timeline, 0);
    await settle(() => g.started.length >= 2); // a and b are being built, c d e wait
    expect(g.started).toEqual(["library/a.mp4", "library/b.mp4"]);
    c.focus(timeline, 14); // frame 420: clip e
    c.focus(timeline, 0); // back on a, which is already running: nothing happens
    g.release("library/a.mp4");
    await settle(() => g.started.length >= 3);
    expect(g.started[2]).toBe("library/e.mp4"); // not c, which was queued first
    expect(g.started.filter((s) => s === "library/a.mp4")).toHaveLength(1); // a, running, was not restarted
    c.dispose();
  });

  it("prioritizeProxy says whether the copy was waiting, and leaves everything else in its order", async () => {
    const g = gated();
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
    await c.sweep(tl(PATHS.map((media_ref) => ({ media_ref }))));
    await settle(() => g.started.length >= 2);
    expect(c.prioritizeProxy("library/a.mp4")).toBe(false); // running
    expect(c.prioritizeProxy("library/never-seen.mp4")).toBe(false);
    expect(c.prioritizeProxy("library/d.mp4")).toBe(true);
    g.release("library/a.mp4");
    g.release("library/b.mp4");
    await settle(() => g.started.length >= 4);
    // d jumped; c and e kept their order
    expect(g.started.slice(2)).toEqual(["library/d.mp4", "library/c.mp4"]);
    c.dispose();
  });

  it("nothing to focus on changes nothing: no timeline, no clips, only sound", async () => {
    const g = gated();
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
    const timeline = spans({
      "library/a.mp4": 0,
      "library/b.mp4": 100,
      "library/c.mp4": 200,
      "library/d.mp4": 300,
    });
    await c.sweep(timeline, 0);
    await settle(() => g.started.length >= 2); // a and b run; c and d wait, in that order
    c.focus(null, 0);
    c.focus(spans({}), 0);
    c.focus(
      {
        ...timeline,
        tracks: [
          {
            id: "a",
            clips: [
              {
                id: "s",
                kind: "audio",
                media_ref: "library/d.mp4",
                timeline_in: 0,
                timeline_out: 999,
              },
            ],
          },
        ],
      } as Any,
      5,
    );
    g.release("library/a.mp4");
    g.release("library/b.mp4");
    await settle(() => g.started.length >= 4);
    expect(g.started.slice(2)).toEqual(["library/c.mp4", "library/d.mp4"]);
    c.dispose();
  });

  it("with the server's switch off (proxy_first_needed) the queue is first in, first out, as in 0.27.0", async () => {
    __setExportFlag("proxy_first_needed", false);
    try {
      const g = gated();
      const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
      const timeline = spans({
        "library/a.mp4": 0,
        "library/b.mp4": 100,
        "library/c.mp4": 200,
        "library/d.mp4": 300,
        "library/e.mp4": 400,
      });
      await c.sweep(timeline, 14); // the playhead is on e
      await settle(() => g.started.length >= 2);
      expect(g.started).toEqual(["library/a.mp4", "library/b.mp4"]); // e did not jump
      expect(c.prioritizeProxy("library/e.mp4")).toBe(false);
      c.focus(timeline, 14);
      g.release("library/a.mp4");
      await settle(() => g.started.length >= 3);
      expect(g.started[2]).toBe("library/c.mp4");
      c.dispose();
    } finally {
      __resetExportFlags();
    }
  });

  it("a disposed coordinator starts nothing more and reorders nothing", async () => {
    const g = gated();
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
    const timeline = spans({
      "library/a.mp4": 0,
      "library/b.mp4": 100,
      "library/c.mp4": 200,
      "library/d.mp4": 300,
    });
    await c.sweep(timeline, 0);
    await settle(() => g.started.length >= 2);
    c.dispose();
    expect(c.prioritizeProxy("library/c.mp4")).toBe(false); // the queue was dropped
    c.focus(timeline, 10);
    g.release("library/a.mp4");
    g.release("library/b.mp4");
    await new Promise((r) => setTimeout(r, 30));
    expect(g.started).toEqual(["library/a.mp4", "library/b.mp4"]);
  });
});

// UJ-091: what is being prepared, how far, and for how long, is a row the stage and the library tile read.
describe("the copies being built are listed while they are built (UJ-091)", () => {
  const jobs = () => useProxyJobs.getState().jobs;
  beforeEach(() => useProxyJobs.setState({ jobs: [] }));

  it("a copy that is really being made has a row with the file's name, its ids and its progress, and the row is gone when it is done", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    (processImportedMedia as Any).mockImplementation(
      async (_s: Any, _r: Any, _src: Any, mark?: () => void, _sig?: Any, hooks?: Any) => {
        mark?.();
        hooks?.onCopy?.();
        hooks?.onProgress?.({ outMs: 2500, totalMs: 5000, speed: 2, done: false });
        await gate;
        return true;
      },
    );
    const c = new IndexCoordinator(
      fakeStore([{ path: "library/a.mp4", id: "media_a", filename: "drone_0412.mov" } as Any]),
      makeRunner,
      vi.fn(),
      vi.fn(),
    );
    await c.sweep(tl([{ media_ref: "media_a" }]));
    await settle(() => jobs().length > 0 && jobs()[0].fraction !== null);
    expect(jobs()).toHaveLength(1);
    expect(jobs()[0]).toMatchObject({ name: "drone_0412.mov", refs: ["media_a"], fraction: 0.5 });
    release();
    await settle(() => jobs().length === 0);
    expect(jobs()).toEqual([]);
    c.dispose();
  });

  it("a source that needs no copy never has a row", async () => {
    (processImportedMedia as Any).mockImplementation(async () => true); // never calls onCopy
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
    const seen: number[] = [];
    const off = useProxyJobs.subscribe((s) => seen.push(s.jobs.length));
    await c.sweep(tl([{ media_ref: "library/a.mp4" }]));
    await settle(() => processImportedMedia.mock.calls.length > 0);
    await new Promise((r) => setTimeout(r, 20));
    off();
    expect(seen).toEqual([]);
    c.dispose();
  });

  // A TIFF or HEIC still's stand-in takes a moment and also raises the overlay flag (`mark`), but it is not a copy of a video: a batch of 40 of them must not
  // flash 40 "Preparing preview" cards on the stage and the tiles (found in review).
  it("a still's quick stand-in raises the overlay flag and never has a row", async () => {
    const setImporting = vi.fn();
    (processImportedMedia as Any).mockImplementation(
      async (_s: Any, _r: Any, _src: Any, mark?: () => void) => {
        mark?.(); // what processImage does; it never calls onCopy
        return true;
      },
    );
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), setImporting);
    const seen: number[] = [];
    const off = useProxyJobs.subscribe((s) => seen.push(s.jobs.length));
    await c.sweep(tl([{ media_ref: "library/photo.tiff" }]));
    await settle(() => setImporting.mock.calls.length >= 2);
    off();
    expect(setImporting).toHaveBeenNthCalledWith(1, true);
    expect(seen).toEqual([]);
    c.dispose();
  });

  it("a copy that fails leaves no row behind", async () => {
    (processImportedMedia as Any).mockImplementation(
      async (_s: Any, _r: Any, _src: Any, _mark?: () => void, _sig?: Any, hooks?: Any) => {
        hooks?.onCopy?.();
        throw new Error("ffmpeg died");
      },
    );
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
    await c.sweep(tl([{ media_ref: "library/a.mp4" }]));
    await settle(() => reportAppError.mock.calls.length > 0);
    expect(jobs()).toEqual([]);
    c.dispose();
  });

  it("closing the project takes its rows away at once, not when the stopped job finally returns", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    (processImportedMedia as Any).mockImplementation(
      async (_s: Any, _r: Any, _src: Any, _mark?: () => void, _sig?: Any, hooks?: Any) => {
        hooks?.onCopy?.();
        await gate;
        return false;
      },
    );
    const c = new IndexCoordinator(fakeStore(), makeRunner, vi.fn(), vi.fn());
    await c.sweep(tl([{ media_ref: "library/a.mp4" }]));
    await settle(() => jobs().length > 0);
    expect(jobs()).toHaveLength(1);
    c.dispose();
    expect(jobs()).toEqual([]);
    release();
    await new Promise((r) => setTimeout(r, 0));
    expect(jobs()).toEqual([]);
  });

  it("the poster announced before the copy refreshes the stage then, not at the end", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    (processImportedMedia as Any).mockImplementation(
      async (_s: Any, _r: Any, _src: Any, _mark: Any, _sig: Any, hooks?: Any) => {
        hooks?.onArtifacts?.();
        await gate; // the copy is still being built
        return true;
      },
    );
    const onProxy = vi.fn();
    const c = new IndexCoordinator(fakeStore(), makeRunner, onProxy, vi.fn());
    await c.sweep(tl([{ media_ref: "library/a.mp4" }]));
    await settle(() => onProxy.mock.calls.length > 0);
    expect(onProxy).toHaveBeenCalledTimes(1);
    expect(clearSourceUrlCache).toHaveBeenCalledTimes(1);
    release();
    await settle(() => onProxy.mock.calls.length > 1);
    expect(onProxy).toHaveBeenCalledTimes(2); // and again when the copy lands
    c.dispose();
  });

  // Forgetting every address at each finished picture made the preview ask the disk about all the films of the timeline
  // (art-daddy/backlog#740).
  it("a picture or a copy that lands has only its own film's address forgotten, by its file and its library ids", async () => {
    const named: unknown[][] = [];
    (processImportedMedia as Any).mockImplementation(
      async (_s: Any, _r: Any, src: Any, _mark: Any, _sig: Any, hooks?: Any) => {
        named.push([src, hooks.refs?.()]); // what its announcement carries (mediaProxy.ts)
        hooks.onArtifacts();
        return true;
      },
    );
    const onProxy = vi.fn();
    const clips = [
      { id: "media_a", path: "library/a.mp4" },
      { id: "media_b", path: "library/b.mp4" },
    ];
    const c = new IndexCoordinator(fakeStore(clips), makeRunner, onProxy, vi.fn());
    await c.sweep(tl([{ media_ref: "media_a" }]));
    await settle(() => onProxy.mock.calls.length > 3);
    const films = [
      ["library/a.mp4", ["media_a"]],
      ["library/b.mp4", ["media_b"]],
    ];
    expect(named.sort()).toEqual(films);
    expect([...clearSourceUrlCache.mock.calls].sort()).toEqual(
      films.flatMap((film) => [film, film]),
    );
    c.dispose();
  });
});
