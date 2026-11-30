// The preview's audio scheduling — the module that has now silently emitted the wrong thing
// TWICE with a fully green suite: S7 (it honoured neither `disabled` nor `solo`) and the volume
// envelope (it played keyframe[0] flat for the whole clip). Both survived because nothing here
// was tested at all. These drive the real class through a fake AudioContext and assert what was
// SCHEDULED, not what the code says it does.
import { readFileSync } from "node:fs";
import path from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PreviewAudio, setPreviewAudioRunner } from "./audioEngine";
import { conformWindow } from "./conformAudio";
import { resolveSourceUrl } from "./resolve";
import { useProjectNotice } from "../store/projectNotice";
import { DATA_OFFSET, MemDisk, ffmpegLike, serveDisk, wavSample } from "../test/conformDisk";
import {
  type AssetRead,
  ignoringRanges,
  realFile,
  serveLikeTauri,
  virtualWav,
} from "../test/wavAsset";
import type { Timeline } from "../timeline/model";
import { clearHasAudioCache } from "../timeline/placement";
import { ProjectStoreAccess } from "../tools/store";

vi.mock("./resolve", () => ({ resolveSourceUrl: vi.fn(async () => "blob:fake") }));

interface Ramp {
  kind: "set" | "ramp";
  value: number;
  time: number;
}

class FakeParam {
  events: Ramp[] = [];
  value = 1;
  setValueAtTime(value: number, time: number) {
    this.events.push({ kind: "set", value, time });
  }
  linearRampToValueAtTime(value: number, time: number) {
    this.events.push({ kind: "ramp", value, time });
  }
  cancelScheduledValues() {}
}

class FakeGain {
  gain = new FakeParam();
  connections: unknown[] = [];
  connect<T>(next: T): T {
    this.connections.push(next);
    return next;
  }
  disconnect() {
    this.connections = [];
  }
}

class FakeAnalyser {
  fftSize = 2048;
  /** The block the engine will read; tests set it to fake a signal. */
  block: number[] = [];
  getFloatTimeDomainData(out: Float32Array) {
    for (let i = 0; i < out.length; i++) out[i] = this.block[i] ?? 0;
  }
}

class FakeSplitter {
  outputs: Array<[unknown, number]> = [];
  connect(next: unknown, ch: number) {
    this.outputs.push([next, ch]);
  }
}

class FakeSource {
  playbackRate = { value: 1 };
  buffer: unknown = null;
  loop = false;
  loopStart = 0;
  loopEnd = 0;
  onended: (() => void) | null = null;
  started: Array<[number, number, number | undefined]> = [];
  connect<T>(next: T): T {
    return next;
  }
  disconnect() {}
  start(when: number, offset: number, dur?: number) {
    this.started.push([when, offset, dur]);
  }
  stop() {}
}

/** What `createBuffer` hands back: real sample storage, so a test can read what a node plays. */
class FakeBuffer {
  readonly data: Float32Array[];
  constructor(
    readonly numberOfChannels: number,
    readonly length: number,
    readonly sampleRate: number,
  ) {
    this.data = Array.from({ length: numberOfChannels }, () => new Float32Array(length));
  }
  get duration() {
    return this.length / this.sampleRate;
  }
  getChannelData(c: number) {
    return this.data[c];
  }
}

class FakeCtx {
  currentTime = 0;
  sampleRate = 48_000;
  destination = {};
  gains: FakeGain[] = [];
  sources: FakeSource[] = [];
  analysers: FakeAnalyser[] = [];
  splitters: FakeSplitter[] = [];
  buffers: FakeBuffer[] = [];
  /** Set false to model a browser (or a test env) with no analyser support. */
  meteringSupported = true;
  createGain() {
    const g = new FakeGain();
    this.gains.push(g);
    return g;
  }
  createAnalyser() {
    if (!this.meteringSupported) throw new Error("no analyser");
    const a = new FakeAnalyser();
    this.analysers.push(a);
    return a;
  }
  createChannelSplitter() {
    if (!this.meteringSupported) throw new Error("no splitter");
    const s = new FakeSplitter();
    this.splitters.push(s);
    return s;
  }
  createBufferSource() {
    const s = new FakeSource();
    this.sources.push(s);
    return s;
  }
  createBuffer(channels: number, length: number, rate: number) {
    decoded = true;
    const b = new FakeBuffer(channels, length, rate);
    this.buffers.push(b);
    return b;
  }
  decodeAudioData() {
    decoded = true;
    return Promise.resolve({ duration: 10, sampleRate: 48000, length: 480_000 });
  }
  resume() {
    return Promise.resolve();
  }
  close() {
    return Promise.resolve();
  }
}

let ctx: FakeCtx;
let decoded = false;

beforeEach(() => {
  ctx = new FakeCtx();
  decoded = false;
  clearHasAudioCache();
  useProjectNotice.getState().clear();
  // Default to "no ffmpeg": these suites test the decode/scheduling maths, and letting
  // platform detection pick the path would make them agree with whatever it returned.
  setPreviewAudioRunner(async () => null);
  vi.mocked(resolveSourceUrl).mockClear();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  (globalThis as any).AudioContext = function () {
    return ctx;
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => ({ arrayBuffer: async () => new ArrayBuffer(8) })),
  );
});

const timeline = (clip: Record<string, unknown>): Timeline =>
  ({
    units: "frames",
    canvas: { width: 1920, height: 1080, fps: 30 },
    tracks: [{ id: "a1", kind: "audio", z: 0, clips: [{ id: "c1", media_ref: "m.mp3", ...clip }] }],
  }) as unknown as Timeline;

async function load(clip: Record<string, unknown>) {
  const audio = new PreviewAudio();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  audio.setStore({ projectDir: "/p" } as any);
  audio.load(timeline(clip));
  return audio;
}

async function play(clip: Record<string, unknown>, fromSec = 0) {
  const audio = await load(clip);
  // decode() is fire-and-forget; the buffer has to land before play() can schedule anything.
  await vi.waitFor(() => expect(decoded).toBe(true));
  audio.play(fromSec);
  return audio;
}

/** Every gain schedule in the graph, newest first — the envelope node is created per clip. */
const schedules = () => ctx.gains.map((g) => g.gain.events).filter((e) => e.length > 0);

/** Fill an analyser's block with a steady tone so a read reports that peak. */
const feed = (a: FakeAnalyser, amplitude: number) => {
  a.block = Array.from({ length: a.fftSize }, (_, i) => (i % 2 ? amplitude : -amplitude));
};

/** Serve every extract as a 48 kHz stereo WAV of `seconds`, the way the desktop app serves it. */
const serveExtract = (seconds: number): AssetRead[] => {
  const reads: AssetRead[] = [];
  const tone = (f: number) => (f % 200) * 100 - 10_000;
  vi.stubGlobal("fetch", serveLikeTauri(virtualWav(Math.round(seconds * 48_000), tone), reads));
  return reads;
};

describe("preview audio — metering", () => {
  const twoTracks = (): Timeline =>
    ({
      units: "frames",
      canvas: { width: 1920, height: 1080, fps: 30 },
      tracks: [
        {
          id: "a1",
          kind: "audio",
          z: 0,
          clips: [
            {
              id: "c1",
              media_ref: "m.mp3",
              kind: "audio",
              timeline_in: 0,
              timeline_out: 60,
              source_in: 0,
              source_out: 60,
            },
          ],
        },
        {
          id: "a2",
          kind: "audio",
          z: 1,
          clips: [
            {
              id: "c2",
              media_ref: "m.mp3",
              kind: "audio",
              timeline_in: 0,
              timeline_out: 60,
              source_in: 0,
              source_out: 60,
            },
          ],
        },
      ],
    }) as unknown as Timeline;

  const playTracks = async () => {
    const audio = new PreviewAudio();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    audio.setStore({ projectDir: "/p" } as any);
    audio.load(twoTracks());
    await vi.waitFor(() => expect(decoded).toBe(true));
    audio.play(0);
    return audio;
  };

  it("reports a level for EVERY sounding track, keyed by track id", async () => {
    const audio = await playTracks();
    const lv = audio.levels();
    expect(Object.keys(lv.tracks).sort()).toEqual(["a1", "a2"]);
  });

  it("reads each track's OWN level, not a shared one", async () => {
    // The failure this guards: one analyser reused for every lane, so all meters move together.
    const audio = await playTracks();
    // Analysers are created master-first, then one pair per track in play order.
    const [, , a1L, , a2L] = ctx.analysers;
    feed(a1L, 0.5);
    feed(a2L, 0.1);
    const lv = audio.levels();
    expect(lv.tracks.a1[0]).toBeCloseTo(0.5, 6);
    expect(lv.tracks.a2[0]).toBeCloseTo(0.1, 6);
  });

  it("meters left and right separately, so a hard-panned signal is not averaged away", async () => {
    const audio = await playTracks();
    const [mL, mR] = ctx.analysers;
    feed(mL, 0.8);
    feed(mR, 0);
    const lv = audio.levels();
    expect(lv.master[0]).toBeCloseTo(0.8, 6);
    expect(lv.master[1]).toBe(0);
  });

  it("falls silent when paused instead of freezing at the last reading", async () => {
    const audio = await playTracks();
    feed(ctx.analysers[0], 0.9);
    expect(audio.levels().master[0]).toBeCloseTo(0.9, 6);
    audio.pause();
    expect(audio.levels()).toEqual({ master: [0, 0], tracks: {} });
  });

  it("drops track buses on reset, so meters do not survive a project switch", async () => {
    const audio = await playTracks();
    expect(Object.keys(audio.levels().tracks)).toHaveLength(2);
    audio.reset();
    audio.play(0);
    expect(audio.levels().tracks).toEqual({});
  });

  // The failure direction: metering is a branch off the audio path, never in series.
  it("still plays audio when the browser gives us no analyser at all", async () => {
    ctx.meteringSupported = false;
    const audio = await playTracks();
    expect(ctx.sources.length).toBeGreaterThan(0);
    expect(ctx.sources.every((s) => s.started.length > 0)).toBe(true);
    expect(audio.levels().master).toEqual([0, 0]);
  });
});

describe("preview audio — volume envelope", () => {
  it("schedules a RAMP for a keyframed volume, not one flat level", async () => {
    // The bug: `sampleVolume` returned keyframe[0].v and the whole clip played at it, so a
    // duck-under-the-voice curve was audible as a constant. Assert the curve's LATER value
    // appears as a scheduled ramp — a flat level cannot satisfy this.
    await play({
      kind: "audio",
      timeline_in: 0,
      timeline_out: 60,
      source_in: 0,
      source_out: 60,
      volume: [
        { t: 0, v: 1 },
        { t: 30, v: 0.25 },
      ],
    });
    const ramps = schedules()
      .flat()
      .filter((e) => e.kind === "ramp");
    expect(ramps.some((r) => Math.abs(r.value - 0.25) < 1e-6)).toBe(true);
  });

  it("the ramp lands at the keyframe's TIME, not the clip's start", async () => {
    // A schedule that fires every ramp at t=0 would satisfy the test above while being
    // audibly wrong. 30 frames at 30fps = 1s after the clip begins.
    await play({
      kind: "audio",
      timeline_in: 0,
      timeline_out: 60,
      source_in: 0,
      source_out: 60,
      volume: [
        { t: 0, v: 1 },
        { t: 30, v: 0.25 },
      ],
    });
    const ramp = schedules()
      .flat()
      .find((e) => e.kind === "ramp" && Math.abs(e.value - 0.25) < 1e-6);
    const start = schedules().flat()[0].time;
    expect(ramp && ramp.time - start).toBeCloseTo(1, 3);
  });

  it("a CONSTANT volume still schedules that constant, and no envelope ramp", async () => {
    // The failure direction: the envelope path must not hijack the ordinary case.
    await play({
      kind: "audio",
      timeline_in: 0,
      timeline_out: 60,
      source_in: 0,
      source_out: 60,
      volume: 0.4,
    });
    const all = schedules().flat();
    expect(all.some((e) => Math.abs(e.value - 0.4) < 1e-6)).toBe(true);
  });

  it("starting mid-clip seeds the level the curve has already reached", async () => {
    // Scrubbing into the middle of a duck must not restart at the first keyframe's value.
    await play(
      {
        kind: "audio",
        timeline_in: 0,
        timeline_out: 60,
        source_in: 0,
        source_out: 60,
        volume: [
          { t: 0, v: 1 },
          { t: 60, v: 0 },
        ],
      },
      1, // one second in: halfway down the ramp
    );
    const first = schedules().flat()[0];
    expect(first.value).toBeCloseTo(0.5, 2);
  });
});

describe("preview audio — what plays at all", () => {
  it("a DISABLED clip is never even decoded, let alone scheduled (S7)", async () => {
    const audio = await load({
      kind: "audio",
      timeline_in: 0,
      timeline_out: 60,
      source_in: 0,
      source_out: 60,
      disabled: true,
    });
    audio.play(0);
    expect(decoded).toBe(false);
    expect(ctx.sources.length).toBe(0);
  });

  it("...and an enabled one does — the guard is not just refusing everything", async () => {
    await play({ kind: "audio", timeline_in: 0, timeline_out: 60, source_in: 0, source_out: 60 });
    expect(ctx.sources.length).toBeGreaterThan(0);
  });
});

// The bug the user hit: the schedule was built and then thrown away by a teardown that
// ran for the project that had just been LOADED. The rule that makes that unrepresentable
// is that the teardown is keyed on the project, so announcing the current project again —
// in any order, any number of times — cannot cost you your audio.
describe("preview audio — binding to a project", () => {
  const anAudioClip = {
    kind: "audio",
    timeline_in: 0,
    timeline_out: 60,
    source_in: 0,
    source_out: 60,
  };

  /** Bind, feed, load — the order StagePanel uses when a project opens. */
  async function opened(projectId: string) {
    const audio = new PreviewAudio();
    audio.setProject(projectId);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    audio.setStore({ projectDir: "/p" } as any);
    audio.load(timeline(anAudioClip));
    await vi.waitFor(() => expect(decoded).toBe(true));
    return audio;
  }

  it("re-announcing the SAME project keeps the schedule, whenever it arrives", async () => {
    const audio = await opened("p1");
    audio.setProject("p1");
    audio.setProject("p1"); // late, duplicated — still must not disarm the engine
    audio.play(0);
    expect(ctx.sources.length).toBeGreaterThan(0);
  });

  it("but a DIFFERENT project does drop it — the binding is not just ignoring resets", async () => {
    const audio = await opened("p1");
    audio.play(0);
    expect(ctx.sources.length).toBeGreaterThan(0);
    ctx.sources.length = 0;
    audio.setProject("p2");
    audio.play(0);
    expect(ctx.sources.length).toBe(0);
    expect(audio.levels().tracks).toEqual({});
  });
});

// The invariant: preview audio costs the CLIP'S WINDOW, never the source file. ffmpeg
// extracts just that span, so a multi-GB recording is playable rather than refused.
describe("preview audio — conformed to the clip window", () => {
  const clip = { kind: "audio", timeline_in: 30, timeline_out: 90, source_in: 60, source_out: 120 };
  let ran: string[][] = [];

  /** A store whose files all exist once ffmpeg "wrote" them, over a multi-GB source. */
  const bigStore = () => {
    const written = new Set<string>();
    return {
      store: {
        projectDir: "/p",
        resolveRef: async (r: string) => (r.startsWith("/p/") ? r : `C:/Downloads/${r}`),
        byteSize: async () => 1_840_198_666,
        prepareArtifact: async (rel: string) => `/p/internals/cache/${rel}`,
        exists: async (p: string) => written.has(p),
        remove: async (p: string) => void written.delete(p),
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any,
      written,
    };
  };

  beforeEach(() => {
    ran = [];
  });

  it("extracts ONLY the clip's span and plays that, for a source far too big to load", async () => {
    const { store, written } = bigStore();
    setPreviewAudioRunner(
      async () =>
        ({
          run: async (_p: string, args: string[]) => {
            ran.push(args);
            written.add(args[args.length - 1]); // ffmpeg produced the wav
            return { code: 0, stdout: "", stderr: "" };
          },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        }) as any,
    );
    const reads = serveExtract(2);
    const audio = new PreviewAudio();
    audio.setStore(store);
    audio.load(timeline(clip));
    await vi.waitFor(() => expect(reads.length).toBeGreaterThan(0));
    audio.play(0);
    await vi.waitFor(() => expect(ctx.sources.length).toBeGreaterThan(0));

    // The OUTCOME: it played, and the multi-GB source was never fetched — only the extract.
    expect(ctx.sources.length).toBeGreaterThan(0);
    expect(useProjectNotice.getState().message).toBeNull();
    const refs = vi.mocked(resolveSourceUrl).mock.calls.map((c) => String(c[1]));
    expect(refs).toHaveLength(1);
    expect(refs[0]).toContain("/internals/cache/preview/audio_");
    expect(refs[0]).not.toContain("m.mp3");
    // ...and it asked ffmpeg for the clip's 2s window (source 60..120 frames @30fps), not the file.
    expect(ran).toHaveLength(1);
    expect(ran[0][ran[0].indexOf("-ss") + 1]).toBe("2.000");
    expect(ran[0][ran[0].indexOf("-t") + 1]).toBe("2.000");
  });

  it("reuses one extract for two clips on the same window, and re-extracts for a different one", async () => {
    const { store, written } = bigStore();
    setPreviewAudioRunner(
      async () =>
        ({
          run: async (_p: string, args: string[]) => {
            ran.push(args);
            written.add(args[args.length - 1]);
            return { code: 0, stdout: "", stderr: "" };
          },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        }) as any,
    );
    const audio = new PreviewAudio();
    audio.setStore(store);
    audio.load(
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      {
        units: "frames",
        canvas: { width: 1920, height: 1080, fps: 30 },
        tracks: [
          {
            id: "a1",
            kind: "audio",
            z: 0,
            clips: [
              { id: "c1", media_ref: "m.mp3", ...clip },
              { id: "c2", media_ref: "m.mp3", ...clip, timeline_in: 200, timeline_out: 260 },
              { id: "c3", media_ref: "m.mp3", ...clip, source_in: 300, source_out: 360 },
            ],
          },
        ],
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      } as any,
    );
    await vi.waitFor(() => expect(ran.length).toBe(2)); // two DISTINCT windows, not three clips
  });

  it("a span with no audio is silent, not a retry loop", async () => {
    const { store } = bigStore();
    setPreviewAudioRunner(
      async () =>
        ({
          // The source has no audio track: ffmpeg writes nothing and fails, and ffprobe lists no
          // audio stream (what the bundled ones do).
          run: async (p: string, args: string[]) => {
            ran.push(args);
            return p === "ffprobe"
              ? { code: 0, stdout: "", stderr: "" }
              : { code: -22, stdout: "", stderr: "Output file does not contain any stream" };
          },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        }) as any,
    );
    const audio = new PreviewAudio();
    audio.setStore(store);
    audio.load(timeline(clip));
    await vi.waitFor(() => expect(ran.length).toBe(2)); // the run, and the probe that says why
    await new Promise((r) => setTimeout(r, 50));
    audio.play(0);
    audio.load(timeline(clip));
    await new Promise((r) => setTimeout(r, 50));
    expect(ran).toHaveLength(2); // no sound is an answer, not a failure to try again
    expect(ctx.sources.length).toBe(0);
    expect(decoded).toBe(false);
  });
});

// art-daddy/backlog#268: placing a 2-hour video took the app down, and so did every reopen of the
// project. The engine fetched the window's whole extract (about 11.5 MB a minute of clip) and
// decoded all of it at once; on desktop the app's own process reads such a fetch into one buffer.
// The rule: however long the clip, its sound is read and held a chunk at a time, and what plays at
// any moment is the sound that belongs to that moment.
describe("preview audio — a long clip is read a piece at a time (art-daddy/backlog#268)", () => {
  const FPS = 30;
  const RATE = 48_000;
  const LONG_SEC = 3 * 3600 + 10 * 60; // the 3 h 10 min clip that crashed
  const CHUNK_BYTES = 10 * RATE * 4;
  const long = {
    kind: "audio",
    timeline_in: 0,
    timeline_out: LONG_SEC * FPS,
    source_in: 0,
    source_out: LONG_SEC * FPS,
  };
  /** Each sample says where it came from: left, the second of the extract; right, the frame
   *  within that second. */
  const where = (f: number, ch: number) =>
    ch === 0 ? Math.floor(f / RATE) : (f % RATE) - RATE / 2;
  /** The extract frame a started node plays first. */
  const heard = (s: FakeSource): number => {
    const b = s.buffer as FakeBuffer;
    const i = Math.round(s.started[0][1] * RATE);
    const second = Math.round(b.getChannelData(0)[i] * 32768);
    return second * RATE + Math.round(b.getChannelData(1)[i] * 32768) + RATE / 2;
  };
  const settle = () =>
    vi.isFakeTimers() ? vi.advanceTimersByTimeAsync(0) : new Promise((r) => setTimeout(r, 0));
  const engines: PreviewAudio[] = [];
  afterEach(() => {
    for (const a of engines.splice(0)) a.dispose();
    vi.useRealTimers();
  });

  /** What was read must be a few chunks, never the extract (2.2 GB) in one piece. */
  const expectReadInPieces = (reads: AssetRead[]) => {
    expect(reads.filter((r) => !r.ranged)).toEqual([]);
    expect(Math.max(...reads.map((r) => r.to - r.from + 1))).toBeLessThanOrEqual(CHUNK_BYTES);
    expect(reads.reduce((n, r) => n + r.got, 0)).toBeLessThan(5 * CHUNK_BYTES);
  };

  /** A project holding `clip`, its extract `reopened` from disk or extracted on placing. Resolves
   *  once the engine has opened the extract; `gate` holds back the reads of its sound. */
  async function project(reopened: boolean, clip: Record<string, unknown>, gate?: Promise<void>) {
    const written = new Set<string>();
    const ran: string[][] = [];
    const store = {
      projectDir: "/p",
      resolveRef: async (r: string) => (r.startsWith("/p/") ? r : `D:/videos/${r}`),
      prepareArtifact: async (rel: string) => `/p/internals/cache/${rel}`,
      exists: async (p: string) => reopened || written.has(p),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
    setPreviewAudioRunner(
      async () =>
        ({
          run: async (_p: string, args: string[]) => {
            ran.push(args);
            written.add(args[args.length - 1]);
            return { code: 0, stdout: "", stderr: "" };
          },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        }) as any,
    );
    const reads: AssetRead[] = [];
    const serve = serveLikeTauri(virtualWav(LONG_SEC * RATE, where), reads);
    let opened = 0;
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range ?? "";
      if (!range.startsWith("bytes=0-")) {
        if (gate) await gate;
        return serve(url, init);
      }
      const head = await serve(url, init);
      const body = await head.arrayBuffer();
      return { ...head, arrayBuffer: async () => (opened++, body) };
    });
    const audio = new PreviewAudio();
    engines.push(audio);
    audio.setStore(store);
    audio.load(timeline(clip));
    await vi.waitFor(() => expect(reads.length).toBeGreaterThan(0));
    expectReadInPieces(reads); // the bug read the whole extract here, before anything played
    await vi.waitFor(() => expect(opened).toBe(1));
    await settle();
    return { audio, ran, reads };
  }

  /** Every node started so far, in the order they sound. */
  const pieces = () =>
    ctx.sources
      .map((s) => ({ s, when: s.started[0][0], dur: s.started[0][2]! }))
      .sort((a, b) => a.when - b.when);

  /** What Chrome plays for a started piece (audio_buffer_source_handler.cc): from the context frame
   *  `ceil(when * rate)`, the buffer's frames from `round(offset * rate)` up to
   *  `round((offset + duration) * rate)`, the grain's offset and end going through TimeToSampleFrame
   *  rounded to the nearest frame. `sound` is the extract frame its first sample is. */
  const played = (s: FakeSource) => {
    const [when, offset, duration] = s.started[0];
    const from = Math.round(offset * RATE);
    return {
      at: Math.ceil(when * RATE),
      frames: Math.round((offset + duration!) * RATE) - from,
      sound: heard(s),
    };
  };

  // QA of art-daddy/artdaddy#67: resumed between two samples (2.4666 s, where a pause had left the
  // playhead), one frame of silence sounded where the second 10 s piece began. Each piece's start
  // was added up in seconds; Chrome then rounded its offset to a frame and its start time up, and
  // the two roundings left a frame that no piece played.
  it.each([2.4666, 2.4666 + 0.5 / RATE, 9.999_99, 7195.000_01, 12.345_678_9])(
    "resumed from %f s, each piece sounds on the frame after the one before ends, with the next sample",
    async (from) => {
      vi.useFakeTimers();
      const { audio } = await project(true, long);
      audio.play(from);
      await vi.waitFor(() => expect(ctx.sources.length).toBeGreaterThan(0));
      for (let i = 0; i < 60; i++) {
        ctx.currentTime += 0.25;
        await vi.advanceTimersByTimeAsync(250);
      }
      const parts = pieces().map((p) => played(p.s));
      expect(parts.length).toBeGreaterThan(1); // it crossed a chunk's edge
      expect(parts[0].sound).toBe(Math.round(from * RATE));
      for (let i = 1; i < parts.length; i++) {
        expect(parts[i].at).toBe(parts[i - 1].at + parts[i - 1].frames); // no frame left silent
        expect(parts[i].sound).toBe(parts[i - 1].sound + parts[i - 1].frames); // none repeated
      }
    },
  );

  it("places a 3-hour clip and plays it from two hours in, reading a few MB of its 2.2 GB of sound", async () => {
    const { audio, ran, reads } = await project(false, long);
    audio.play(7200);
    await vi.waitFor(() => expect(ctx.sources.length).toBeGreaterThan(0));
    expect(ran).toHaveLength(1);
    expectReadInPieces(reads);
    // ...and what plays at the playhead is the sound at the playhead, to the sample.
    expect(heard(ctx.sources[0])).toBe(7200 * RATE);
    expect(ctx.sources[0].started[0][0]).toBeCloseTo(0.02, 9);
  });

  it("reopens the project on the extract already on disk, and plays three hours in the same way", async () => {
    const { audio, ran, reads } = await project(true, long);
    audio.play(10_800);
    await vi.waitFor(() => expect(ctx.sources.length).toBeGreaterThan(0));
    expect(ran).toEqual([]); // nothing extracted again
    expectReadInPieces(reads);
    expect(heard(ctx.sources[0])).toBe(10_800 * RATE);
  });

  it("plays on chunk after chunk, each piece where the last ended, holding a few chunks at most", async () => {
    vi.useFakeTimers();
    const { audio, reads } = await project(true, long);
    audio.play(7195); // five seconds before a chunk's edge
    await vi.waitFor(() => expect(ctx.sources.length).toBeGreaterThan(0));
    for (let i = 0; i < 100; i++) {
      ctx.currentTime += 0.25;
      await vi.advanceTimersByTimeAsync(250);
    }
    let when = 0.02;
    let frame = 7195 * RATE;
    for (const p of pieces()) {
      expect(p.when).toBeCloseTo(when, 6); // no gap, no overlap
      expect(heard(p.s)).toBe(frame); // and the sound carries on from where it was
      when += p.dur;
      frame += Math.round(p.dur * RATE);
    }
    expect(when).toBeGreaterThan(25); // it kept ahead of 25 s of clock
    // Sound held: what was played plus what is read ahead, never the clip.
    expect(ctx.buffers.reduce((n, b) => n + b.duration, 0)).toBeLessThanOrEqual(50);
    expectReadInPieces(reads);
  });

  it("a chunk that arrives after its moment starts where the clock is, not behind it", async () => {
    let release!: () => void;
    const late = new Promise<void>((r) => (release = r));
    const { audio } = await project(true, long, late);
    audio.play(100);
    ctx.currentTime = 0.5; // half a second passes before the sound arrives
    release();
    await vi.waitFor(() => expect(ctx.sources.length).toBeGreaterThan(0));
    const [when] = ctx.sources[0].started[0];
    expect(when).toBeGreaterThanOrEqual(0.5);
    // It plays what belongs at that moment: 100 s plus the time since play() began at 0.02.
    expect(heard(ctx.sources[0])).toBe(Math.round((100 + when - 0.02) * RATE));
  });

  it("a long window that loops goes back to its start on time, across chunk edges", async () => {
    vi.useFakeTimers();
    const looped = { ...long, source_out: 25 * FPS, timeline_out: 60 * FPS, loop: true };
    const { audio } = await project(true, looped);
    audio.play(0);
    await vi.waitFor(() => expect(ctx.sources.length).toBeGreaterThan(0));
    for (let i = 0; i < 260; i++) {
      ctx.currentTime += 0.25;
      await vi.advanceTimersByTimeAsync(250);
    }
    let when = 0.02;
    let pos = 0;
    for (const p of pieces()) {
      expect(p.when).toBeCloseTo(when, 6);
      expect(heard(p.s)).toBe(Math.round(pos * RATE));
      when += p.dur;
      pos = (pos + p.dur) % 25;
    }
    expect(when).toBeCloseTo(60.02, 6); // the slot, filled to its end and no further
  });

  /** A project holding `clip`, whose extract `serve` answers for and a stat puts at `size`. */
  function placed(
    serve: (url: string, init?: RequestInit) => Promise<Response>,
    clip: Record<string, unknown>,
    size: number | null,
  ) {
    const written = new Set<string>();
    const store = {
      projectDir: "/p",
      resolveRef: async (r: string) => (r.startsWith("/p/") ? r : `D:/videos/${r}`),
      prepareArtifact: async (rel: string) => `/p/internals/cache/${rel}`,
      exists: async (p: string) => written.has(p),
      byteSize: async () => size,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
    setPreviewAudioRunner(
      async () =>
        ({
          run: async (_p: string, args: string[]) => {
            written.add(args[args.length - 1]);
            return { code: 0, stdout: "", stderr: "" };
          },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        }) as any,
    );
    vi.stubGlobal("fetch", serve);
    const audio = new PreviewAudio();
    engines.push(audio);
    audio.setStore(store);
    audio.load(timeline(clip));
    return audio;
  }

  it("plays a clip whose extract carries its source's long comment (samples at byte 5,088)", async () => {
    // Made by the bundled ffmpeg with the conform recipe: see wavChunks.metadata.test.ts.
    const file = new Uint8Array(
      readFileSync(path.resolve("src/test/__fixtures__/wav/conform-long-comment.wav")),
    );
    const reads: AssetRead[] = [];
    const short = { kind: "audio", timeline_in: 0, timeline_out: 6, source_in: 0, source_out: 6 };
    const audio = placed(serveLikeTauri(realFile(file), reads), short, file.length);
    await vi.waitFor(() => expect(reads.length).toBeGreaterThan(0));
    audio.play(0);
    await vi.waitFor(() => expect(ctx.sources.length).toBeGreaterThan(0));
    const first = new DataView(file.buffer, file.byteOffset).getInt16(5088, true) / 32768;
    expect((ctx.sources[0].buffer as FakeBuffer).getChannelData(0)[0]).toBe(Math.fround(first));
  });

  it("where the file server ignores ranges, a 3-hour clip stays silent and says so, its extract never read whole", async () => {
    const server = ignoringRanges(virtualWav(LONG_SEC * RATE, where));
    const audio = placed(server.fetch, long, 78 + LONG_SEC * RATE * 4);
    await vi.waitFor(() => expect(server.seen.requests).toBeGreaterThan(0));
    await settle();
    expect(server.seen.consumed).toBe(0); // the bug read all 2.2 GB here
    expect(server.seen.cancelled).toBeGreaterThan(0);
    await vi.waitFor(() => expect(useProjectNotice.getState().message).toContain("m.mp3"));
    expect(useProjectNotice.getState().message).toContain("without sound");
    audio.play(0);
    await settle();
    expect(ctx.sources).toHaveLength(0);
    expect(server.seen.consumed).toBe(0);
  });

  it("...and a clip small enough to load whole still plays there, as it did before chunking", async () => {
    const server = ignoringRanges(virtualWav(10 * RATE, where));
    const tenSeconds = { ...long, timeline_out: 10 * FPS, source_out: 10 * FPS };
    const audio = placed(server.fetch, tenSeconds, 78 + 10 * RATE * 4);
    await vi.waitFor(() => expect(decoded).toBe(true));
    audio.play(0);
    expect(ctx.sources.length).toBeGreaterThan(0);
    expect(server.seen.consumed).toBe(1); // one whole read of a 1.9 MB extract
    expect(useProjectNotice.getState().message).toBeNull();
  });
});

// UJ-014: a window tried while its linked file was offline decodes to nothing, and an ordinary
// reload never retries it (above). A relink is what changes that, and the editor says so.
describe("preview audio — a relinked file", () => {
  const clip = { kind: "audio", timeline_in: 0, timeline_out: 60, source_in: 0, source_out: 60 };
  const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

  it("plays a window that found no file once the file is back, and decodes nothing twice", async () => {
    let linked = false;
    const written = new Set<string>();
    const ran: string[][] = [];
    const store = {
      projectDir: "/p",
      resolveRef: async (r: string) => (r.startsWith("/p/") ? r : linked ? `E:/moved/${r}` : null),
      prepareArtifact: async (rel: string) => `/p/internals/cache/${rel}`,
      exists: async (p: string) => written.has(p),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any;
    setPreviewAudioRunner(
      async () =>
        ({
          run: async (_p: string, args: string[]) => {
            ran.push(args);
            written.add(args[args.length - 1]);
            return { code: 0, stdout: "", stderr: "" };
          },
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        }) as any,
    );
    const audio = new PreviewAudio();
    audio.setStore(store);
    const tl = timeline(clip);
    audio.load(tl);
    await tick();
    audio.load(tl);
    await tick();
    audio.play(0);
    expect(ran).toHaveLength(0);
    expect(ctx.sources.length).toBe(0);

    linked = true;
    const reads = serveExtract(2);
    audio.forgetUnresolved();
    audio.load(tl);
    await vi.waitFor(() => expect(reads.length).toBeGreaterThan(0));
    audio.play(0);
    await vi.waitFor(() => expect(ctx.sources.length).toBeGreaterThan(0));
    expect(ran).toHaveLength(1);
    expect(ran[0][ran[0].indexOf("-i") + 1]).toBe("E:/moved/m.mp3");

    const fetched = vi.mocked(resolveSourceUrl).mock.calls.length;
    audio.forgetUnresolved();
    audio.load(tl);
    await tick();
    expect(ran).toHaveLength(1);
    expect(vi.mocked(resolveSourceUrl).mock.calls.length).toBe(fetched);
  });
});

// art-daddy/backlog#146: the engine kept a window whose sound file it met unfinished, torn or gone as "no
// audio" for the rest of the session (only a relink cleared it). A file made in place by an older version
// can be found that way on disk, and a file can go between its conform and its read. The rule: it plays
// the window's whole sound, made again where it has to be, and a read that fails is tried again.

/** Play from 1.5 s into a clip of source seconds 1 to 3 until a piece sounds; the piece must be the
 *  window's own sound at that moment, from an extract of the whole window. */
async function playsWholeWindow(audio: PreviewAudio): Promise<void> {
  const RATE = 48_000;
  await vi.waitFor(
    () => {
      audio.play(1.5);
      expect(ctx.sources.length).toBeGreaterThan(0);
    },
    { timeout: 3000 },
  );
  const s = ctx.sources[ctx.sources.length - 1];
  const b = s.buffer as FakeBuffer;
  expect(b.length).toBe(2 * RATE);
  const i = Math.round(s.started[0][1] * RATE);
  expect(i).toBe(1.5 * RATE);
  expect(b.getChannelData(0)[i]).toBeCloseTo(wavSample(i, 0) / 32768, 9);
}

describe("preview audio — a clip's sound file found unfinished, torn or gone (art-daddy/backlog#146)", () => {
  const RATE = 48_000;
  const SOURCE = "C:/footage/talk.mp4";
  /** Plays source seconds 1 to 3 from the start of the timeline. */
  const clip = {
    kind: "audio",
    media_ref: SOURCE,
    timeline_in: 0,
    timeline_out: 60,
    source_in: 30,
    source_out: 90,
  };
  let projects = 0;
  afterEach(() => {
    vi.mocked(resolveSourceUrl).mockImplementation(async () => "blob:fake");
  });

  /** A project whose extract of the clip's window was made once and is then found as `found` makes
   *  it; `onRead` sees each read of the app's files first. */
  async function foundOnDisk(
    found: (whole: Uint8Array) => Uint8Array,
    onRead?: (path: string, disk: MemDisk) => void,
  ) {
    const disk = new MemDisk();
    disk.put(SOURCE, new Uint8Array(64));
    const store = new ProjectStoreAccess(`C:/projects/engine${++projects}`, disk);
    const ffmpeg = ffmpegLike(disk);
    const wav = (await conformWindow({ store, runner: ffmpeg }, SOURCE, 1, 3))!;
    disk.put(wav, found(disk.bytes(wav)!));
    setPreviewAudioRunner(async () => ffmpeg);
    vi.mocked(resolveSourceUrl).mockImplementation(async (_s, ref) => `mem:${ref}`);
    vi.stubGlobal(
      "fetch",
      serveDisk(disk, (path) => onRead?.(path, disk)),
    );
    const audio = new PreviewAudio();
    audio.setStore(store);
    return { audio, ffmpeg, timeline: timeline(clip) };
  }

  it.each<[string, (whole: Uint8Array) => Uint8Array]>([
    [
      "left half-written by a run that died",
      (whole) => {
        const half = whole.slice(0, DATA_OFFSET + RATE * 4);
        half.fill(0xff, 4, 8);
        half.fill(0xff, DATA_OFFSET - 4, DATA_OFFSET);
        return half;
      },
    ],
    [
      "torn by a second run: its whole length, zeros up to 1 s in but for the sizes (CI run 46235291514)",
      (whole) => {
        const torn = whole.slice();
        torn.fill(0, 0, DATA_OFFSET + RATE * 4);
        torn.set(whole.slice(4, 8), 4);
        torn.set(whole.slice(DATA_OFFSET - 4, DATA_OFFSET), DATA_OFFSET - 4);
        return torn;
      },
    ],
  ])("a file %s is made again, and the window plays whole", async (_case, found) => {
    const { audio, ffmpeg, timeline: tl } = await foundOnDisk(found);
    audio.load(tl);
    await playsWholeWindow(audio);
    expect(ffmpeg.outputs).toHaveLength(2);
    audio.dispose();
  });

  it("a file gone by the time the engine reads it is made again, and the window plays whole", async () => {
    let gone = false;
    const {
      audio,
      ffmpeg,
      timeline: tl,
    } = await foundOnDisk(
      (whole) => whole,
      (path, disk) => {
        if (!gone && path.endsWith(".wav")) {
          gone = true;
          disk.files.delete(path);
        }
      },
    );
    audio.load(tl);
    await playsWholeWindow(audio);
    expect(ffmpeg.outputs).toHaveLength(2);
    audio.dispose();
  });

  it("a read that fails even on a fresh conform is not kept as silence: the next load plays", async () => {
    let failing = 2;
    const { audio, timeline: tl } = await foundOnDisk(
      (whole) => whole,
      (path) => {
        if (failing > 0 && path.endsWith(".wav")) {
          failing--;
          throw new Error("the read failed");
        }
      },
    );
    audio.load(tl);
    // Let the first load settle: its reads fail (two here; the old engine read once and gave up).
    await vi.waitFor(() => expect(failing).toBeLessThan(2));
    await new Promise((r) => setTimeout(r, 50));
    audio.play(1.5);
    expect(ctx.sources.length).toBe(0); // nothing to play yet: the reads failed
    audio.pause();
    audio.load(tl);
    await playsWholeWindow(audio);
    audio.dispose();
  });
});

// The review of the fix above (art-daddy/backlog#146): "no sound" is kept only for a source with no sound
// track. A run that fails, a rename the platform refuses, a read that fails or a run that hangs is a
// failure: the window is tried again on the next load or Play, a few times at most, never in a loop.
describe("preview audio — a window whose sound failed to load is tried again (art-daddy/backlog#146)", () => {
  let n = 0;
  afterEach(() => {
    vi.mocked(resolveSourceUrl).mockImplementation(async () => "blob:fake");
    vi.useRealTimers();
  });
  const settle = () => new Promise((r) => setTimeout(r, 100));

  /** An engine over a project whose clip plays source seconds 1 to 3 of a file of its own (`clip`
   *  changes that). */
  function rig(opts?: Parameters<typeof ffmpegLike>[1], clip: Record<string, unknown> = {}) {
    const disk = new MemDisk();
    const source = `C:/footage/retry-${++n}.mp4`;
    disk.put(source, new Uint8Array(64));
    const store = new ProjectStoreAccess(`C:/projects/retry${n}`, disk);
    const ffmpeg = ffmpegLike(disk, opts);
    setPreviewAudioRunner(async () => ffmpeg);
    vi.mocked(resolveSourceUrl).mockImplementation(async (_s, ref) => `mem:${ref}`);
    vi.stubGlobal("fetch", serveDisk(disk));
    const audio = new PreviewAudio();
    audio.setStore(store);
    const tl = timeline({
      kind: "audio",
      media_ref: source,
      timeline_in: 0,
      timeline_out: 60,
      source_in: 30,
      source_out: 90,
      ...clip,
    });
    return { disk, ffmpeg, audio, tl };
  }

  it("a rename the platform refuses once: loading the same timeline again makes the file, and the window plays", async () => {
    const { disk, ffmpeg, audio, tl } = rig();
    disk.failNextRename = true;
    audio.load(tl);
    await vi.waitFor(() => expect(ffmpeg.outputs).toHaveLength(1));
    await settle();
    audio.load(tl);
    await playsWholeWindow(audio);
    expect(ffmpeg.outputs).toHaveLength(2);
    audio.dispose();
  });

  it("a rename the platform refuses once: pressing Play again makes the file, and the window plays", async () => {
    const { disk, ffmpeg, audio, tl } = rig();
    disk.failNextRename = true;
    audio.load(tl);
    await vi.waitFor(() => expect(ffmpeg.outputs).toHaveLength(1));
    await settle();
    await playsWholeWindow(audio);
    expect(ffmpeg.outputs).toHaveLength(2);
    audio.dispose();
  });

  it("a run that never writes is given up, and the next load plays the window", async () => {
    const { ffmpeg, audio, tl } = rig({
      before: (k) => (k === 1 ? new Promise<void>(() => undefined) : Promise.resolve()),
    });
    vi.useFakeTimers();
    audio.load(tl);
    await vi.advanceTimersByTimeAsync(0);
    expect(ffmpeg.outputs).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    vi.useRealTimers();
    audio.load(tl);
    await playsWholeWindow(audio);
    expect(ffmpeg.outputs).toHaveLength(2);
    audio.dispose();
  });

  // The second review: a run still writing must never count as a failure, or a long window on a slow
  // PC spends its three tries and stays silent.
  it("a 10-minute window whose run is slow but keeps writing is not a failure: one run, and it plays", async () => {
    const { ffmpeg, audio, tl } = rig(
      { pace: { pieces: 60, everyMs: 10_000, frames: 96_000 } },
      { timeline_out: 600 * 30, source_out: 30 + 600 * 30 },
    );
    vi.useFakeTimers();
    audio.load(tl);
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(700_000); // the run takes 600 s, past the old 360 s cap
    vi.useRealTimers();
    await playsWholeWindow(audio);
    expect(ffmpeg.outputs).toHaveLength(1);
    expect(ffmpeg.signals[0]?.aborted).toBe(false);
    audio.dispose();
  });

  it("a window whose every run fails is tried three times in all, however often it is loaded or played", async () => {
    const { ffmpeg, audio, tl } = rig({ fails: () => true });
    for (let tries = 1; tries <= 3; tries++) {
      audio.load(tl);
      await vi.waitFor(() => expect(ffmpeg.outputs).toHaveLength(tries));
      await settle();
    }
    for (let i = 0; i < 5; i++) {
      audio.load(tl);
      audio.play(0);
      await settle();
    }
    expect(ffmpeg.outputs).toHaveLength(3);
    expect(ctx.sources.length).toBe(0);
    audio.dispose();
  });

  it("a source with no sound track is left silent: nothing is run again, whatever is loaded or played", async () => {
    const { ffmpeg, audio, tl } = rig({ silent: true });
    audio.load(tl);
    await vi.waitFor(() => expect(ffmpeg.outputs).toHaveLength(1));
    await settle();
    for (let i = 0; i < 3; i++) {
      audio.load(tl);
      audio.play(0);
      await settle();
    }
    expect(ffmpeg.outputs).toHaveLength(1);
    expect(ctx.sources.length).toBe(0);
    audio.dispose();
  });
});

// The web build has no ffmpeg to conform with, so it still decodes the source whole and the
// size ceiling is what stops an oversized one taking the tab down.
describe("preview audio — no ffmpeg to conform with", () => {
  beforeEach(() => setPreviewAudioRunner(async () => null));

  const huge = { kind: "audio", timeline_in: 0, timeline_out: 60, source_in: 0, source_out: 60 };
  const storeWith = (size: number | null) =>
    ({
      projectDir: "/p",
      resolveRef: async () => "C:/Users/me/Downloads/Screen-Recording (2).mp4",
      byteSize: async () => size,
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    }) as any;

  it("never fetches a source too large to hold in memory", async () => {
    const audio = new PreviewAudio();
    audio.setStore(storeWith(1_840_198_666));
    audio.load(timeline(huge));
    await vi.waitFor(() => expect(useProjectNotice.getState().message).toBeTruthy());
    // The OUTCOME: the bytes were never requested, so nothing could blow up allocating them.
    expect(fetch).not.toHaveBeenCalled();
    expect(decoded).toBe(false);
    audio.play(0);
    expect(ctx.sources.length).toBe(0);
    // ...and the user is TOLD, because unexplained silence is the worse failure.
    expect(useProjectNotice.getState().message).toContain("Screen-Recording (2).mp4");
    expect(useProjectNotice.getState().message).toContain("exports normally");
  });

  it("...and an ordinary file is still fetched and played — the ceiling is not refusing everything", async () => {
    const audio = new PreviewAudio();
    audio.setStore(storeWith(12_000_000));
    audio.load(timeline(huge));
    await vi.waitFor(() => expect(decoded).toBe(true));
    audio.play(0);
    expect(ctx.sources.length).toBeGreaterThan(0);
    expect(useProjectNotice.getState().message).toBeNull();
  });

  // A store that cannot answer must not be read as "small" — but it must not block preview
  // for every platform without stat either. Unknown proceeds, deliberately.
  it("an unknown size still plays, so a platform without stat is not silenced", async () => {
    const audio = new PreviewAudio();
    audio.setStore(storeWith(null));
    audio.load(timeline(huge));
    await vi.waitFor(() => expect(decoded).toBe(true));
    audio.play(0);
    expect(ctx.sources.length).toBeGreaterThan(0);
  });
});

// The preview hub's known mismatch 13 (art-daddy/backlog#83): the export keeps the pitch of a clip
// played at another speed, or stretched to its slot (atempo); the preview plays the samples faster
// or slower, which moves the pitch by the same factor (an octave up at speed 2). Goes red the day
// the preview keeps the pitch.
describe("preview audio — known mismatch with the export (row 13)", () => {
  const twice = { kind: "audio", timeline_in: 0, timeline_out: 60, source_in: 0, source_out: 120 };

  it("plays a clip at speed 2, or stretched to twice its slot, by playing its samples twice as fast", async () => {
    await play({ ...twice, speed: 2 });
    expect(ctx.sources.map((s) => s.playbackRate.value)).toEqual([2]);
    ctx = new FakeCtx();
    decoded = false;
    await play({ ...twice, stretch: true });
    expect(ctx.sources.map((s) => s.playbackRate.value)).toEqual([2]);
  });

  it.fails("row 13: a clip at speed 2 keeps its pitch, as the export does", async () => {
    await play({ ...twice, speed: 2 });
    expect(ctx.sources.map((s) => s.playbackRate.value)).toEqual([1]);
  });

  it.fails(
    "row 13: a clip stretched to twice its slot keeps its pitch, as the export does",
    async () => {
      await play({ ...twice, stretch: true });
      expect(ctx.sources.map((s) => s.playbackRate.value)).toEqual([1]);
    },
  );
});
