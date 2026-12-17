// What inspect_media's frames are made of, read from what reaches the agent: the shape a source is shown in, the frame
// files it is handed, the sharpness and noise beside each, and what it is told when a frame cannot be had. ffmpeg is a
// stand-in that writes (or fails to write) the files a real run would; the store is in memory.
import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { STOPPED_ERROR } from "../lib/stopped";
import { _resetSeenBackgrounds } from "../media/seenPicture";
import { DARK_ON_CLEAR_PROBE, OPAQUE_PROBE } from "../test/seenProbe";
import { useFontDirOutsideTauri } from "./assScratch";
import type { ClientToolContext } from "./context";
import { laplacianVariance, noiseSigma } from "./frameMeasures";
import { OVERLAY_FONT_FILE } from "./inspectOverlay";
import type { LookDecoder } from "./lookDecode";
import { emulatePass, type PacketFile } from "../test/lookPassEmulator";
import {
  chipSaid,
  displaySize,
  ffmpegFailure,
  mediaFrameDims,
  laneThreads,
  MEDIA_FRAME_EDGE,
  sampleFrames,
  stillWithGrid,
} from "./mediaFrames";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const FONTS = "C:/app/fonts";
const SRC = "C:/proj/media/clip.mp4";

/** A project store in memory: what mediaFrames reads, writes, renames and removes. */
function memoryStore(canRename = true) {
  const files = new Map<string, Uint8Array>();
  files.set(`${FONTS}/${OVERLAY_FONT_FILE}`, new Uint8Array([7, 7, 7]));
  return {
    files,
    canRename,
    projectDir: "C:/proj",
    prepareArtifact: async (rel: string) => `C:/proj/internals/cache/${rel}`,
    prepareWork: async (rel: string) => `C:/proj/internals/work/${rel}`,
    exists: async (p: string) => [...files.keys()].some((k) => k === p || k.startsWith(`${p}/`)),
    fileIdentity: async (p: string) => `file:${p}`,
    byteSize: async (p: string) => files.get(p)?.length ?? null,
    remove: async (p: string) => {
      for (const k of [...files.keys()]) if (k === p || k.startsWith(`${p}/`)) files.delete(k);
    },
    rename: async (from: string, to: string) => {
      const bytes = files.get(from);
      if (!bytes) throw new Error(`ENOENT ${from}`);
      files.delete(from);
      files.set(to, bytes);
    },
    readBytes: async (p: string) => {
      const bytes = files.get(p);
      if (!bytes) throw new Error(`ENOENT ${p}`);
      return bytes;
    },
    writeBytes: async (p: string, bytes: Uint8Array) => void files.set(p, bytes),
    writeText: async (p: string, text: string) => void files.set(p, new TextEncoder().encode(text)),
    readText: async (p: string) => {
      const bytes = files.get(p);
      if (!bytes) throw new Error(`ENOENT ${p}`);
      return new TextDecoder().decode(bytes);
    },
  };
}
type Store = ReturnType<typeof memoryStore>;

/** A decoder that always decodes in software, as on a PC with no proven hardware path. */
const software: LookDecoder = {
  enabled: () => false,
  flags: async () => [],
  demote: () => undefined,
  run: async (_runner, _src, _video, _signal, attempt, onMode) => {
    onMode?.("software");
    return (await attempt([])).value;
  },
};

interface Run {
  args: string[];
  cwd?: string;
  staged: string[];
}
/** An ffmpeg that writes the frame files a run names (the JPEG after -q:v, the grey copy last), unless told not to. A
 *  probe for transparency (media/seenPicture.ts) is answered with `probe`, and kept apart from the runs. */
function ffmpeg(
  store: Store,
  how: (args: string[]) => {
    code?: number;
    stderr?: string;
    jpg?: boolean;
    grey?: Uint8Array | null;
  } = () => ({}),
  probe: Uint8Array = OPAQUE_PROBE,
) {
  const runs: Run[] = [];
  const probes: string[][] = [];
  const runner = {
    run: vi.fn(async (_cmd: string, args: string[], _signal?: AbortSignal, cwd?: string) => {
      if (args.some((a) => a.includes("alphaextract"))) {
        probes.push(args);
        store.files.set(args.at(-1)!, probe);
        return { code: 0, stdout: "", stderr: "" };
      }
      runs.push({
        args,
        cwd,
        staged: cwd ? [...store.files.keys()].filter((k) => k.startsWith(`${cwd}/`)) : [],
      });
      const said = how(args);
      const jpg = args[args.indexOf("-q:v") + 2];
      const grey = args.includes("rawvideo") ? args.at(-1)! : undefined;
      if (said.jpg !== false && jpg) store.files.set(jpg, new Uint8Array([0xff, 0xd8]));
      if (grey && said.grey !== null) store.files.set(grey, said.grey ?? new Uint8Array(0));
      return { code: said.code ?? 0, stdout: "", stderr: said.stderr ?? "" };
    }),
  };
  return { runner, runs, probes };
}

function context(store: Store, runner: Any, signal?: AbortSignal): ClientToolContext {
  return { store, runner, signal, lookDecode: software } as unknown as ClientToolContext;
}

/** A grey picture with detail in it, so its sharpness and noise are numbers worth comparing. */
function greyPicture(w: number, h: number): Uint8Array {
  const px = new Uint8Array(w * h);
  for (let i = 0; i < px.length; i++) px[i] = (i * 37 + ((i / w) | 0) * 11) % 256;
  return px;
}

const DIMS = { w: 32, h: 18 };

describe("displaySize: the shape a source is shown in", () => {
  it("is none for a probe with no usable size", () => {
    for (const video of [
      null,
      {},
      { width: 0, height: 1080 },
      { width: 1920, height: 0 },
      { width: -1920, height: 1080 },
      { width: 1920, height: -1 },
      { width: "wide", height: 1080 },
    ])
      expect(displaySize(video as Any), JSON.stringify(video)).toBeNull();
  });

  it("is the probe's size for square pixels, and for a pixel aspect that is not two whole numbers", () => {
    for (const sar of [
      undefined,
      "1:1",
      "",
      "N/A",
      "4:0",
      "0:1",
      "4:3x",
      "x4:3",
      "4:3:1",
      "4.5:3",
      "-4:3",
    ])
      expect(
        displaySize({ width: 1440, height: 1080, sample_aspect_ratio: sar }),
        String(sar),
      ).toEqual({
        w: 1440,
        h: 1080,
      });
  });

  it("stretches the width by a pixel aspect written either way, with any whitespace around it", () => {
    // HDV: 1440x1080 stored, 1920x1080 shown. DV PAL wide: 720x576 at 64:45 shows 1024 wide.
    for (const sar of ["4:3", "4/3", " 4:3 ", "\t4/3\n"])
      expect(displaySize({ width: 1440, height: 1080, sample_aspect_ratio: sar }), sar).toEqual({
        w: 1920,
        h: 1080,
      });
    expect(displaySize({ width: 720, height: 576, sample_aspect_ratio: "64:45" })).toEqual({
      w: 1024,
      h: 576,
    });
    expect(displaySize({ width: 720, height: 480, sample_aspect_ratio: "10:11" })).toEqual({
      w: 655,
      h: 480,
    });
  });

  it("turns the pixel aspect with a quarter-turned source, and not with a half turn", () => {
    // A phone's HDV-style portrait: the probe already reports the turned size, so its pixels are tall, not wide.
    for (const rotation of [90, -90, 270, "90"])
      expect(
        displaySize({ width: 1080, height: 1440, sample_aspect_ratio: "4:3", rotation }),
        String(rotation),
      ).toEqual({ w: 810, h: 1440 });
    for (const rotation of [0, 180, -180, undefined, "sideways"])
      expect(
        displaySize({ width: 1440, height: 1080, sample_aspect_ratio: "4:3", rotation }),
        String(rotation),
      ).toEqual({ w: 1920, h: 1080 });
  });

  it("is never narrower than one pixel, whatever the pixel aspect", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 8000 }),
        fc.integer({ min: 1, max: 8000 }),
        fc.integer({ min: 1, max: 99 }),
        fc.integer({ min: 1, max: 99 }),
        (w, h, a, b) => {
          const shown = displaySize({ width: w, height: h, sample_aspect_ratio: `${a}:${b}` })!;
          expect(shown.h).toBe(h);
          expect(Number.isInteger(shown.w)).toBe(true);
          expect(shown.w).toBeGreaterThanOrEqual(1);
          // The whole pixel nearest the stretched width, give or take float error; one pixel when it is under one.
          // On an exact half either neighbour is right: 6687 at 49:6 is 54610.5, and 6687 * (49 / 6) lands just under.
          expect(Math.abs(shown.w - Math.max(1, (w * a) / b))).toBeLessThanOrEqual(0.5 + 1e-6);
        },
      ),
      // An exact half that a CI run hit, run first every time.
      { examples: [[6687, 1, 49, 6]] },
    );
  });

  it("frames a shown size within the edge the agent is handed", () => {
    const dims = mediaFrameDims({ w: 1920, h: 1080 });
    expect(Math.max(dims.w, dims.h)).toBeLessThanOrEqual(MEDIA_FRAME_EDGE);
    expect(dims.w / dims.h).toBeCloseTo(1920 / 1080, 1);
  });
});

describe("sampleFrames: the frames inspect_media hands the agent", () => {
  it("hands each frame as a finished file, with the sharpness and noise of exactly its grey copy", async () => {
    const store = memoryStore();
    const grey = greyPicture(DIMS.w, DIMS.h);
    const { runner, runs } = ffmpeg(store, () => ({ grey }));
    const look = { frame: vi.fn() };
    const [shot] = await sampleFrames(
      context(store, runner),
      SRC,
      [1.5],
      DIMS,
      "k",
      null,
      look as Any,
    );
    expect(runs).toHaveLength(1);
    expect(shot.path).toMatch(/^C:\/proj\/internals\/cache\/inspect\/mf_[^/]+\.jpg$/);
    expect(store.files.has(shot.path!)).toBe(true);
    expect(shot.sharpness).toBe(laplacianVariance(grey, DIMS.w, DIMS.h));
    expect(shot.noise).toBe(noiseSigma(grey, DIMS.w, DIMS.h));
    expect(shot.sharpness).toBeGreaterThan(0);
    // Nothing temporary is left beside it, and the run wrote under names the agent is never handed.
    expect([...store.files.keys()].filter((k) => k.includes(".tmp"))).toEqual([]);
    expect(runs[0].args).not.toContain(shot.path);
    expect(look.frame).toHaveBeenCalledWith(
      expect.objectContaining({ mode: "software", ms: expect.any(Number) }),
    );
    // Where the frame's time went: before its process, waiting for a slot in the app's look pool, the process, after it.
    const { phases } = look.frame.mock.calls[0][0];
    expect(Object.keys(phases).sort()).toEqual(["prep_ms", "run_ms", "wait_ms", "write_ms"]);
    for (const v of Object.values(phases) as number[]) expect(v).toBeGreaterThanOrEqual(0);
  });

  it("gives no measures for a grey copy of another size, and still hands the frame", async () => {
    const store = memoryStore();
    const { runner } = ffmpeg(store, () => ({ grey: greyPicture(DIMS.w, DIMS.h - 1) }));
    const [shot] = await sampleFrames(context(store, runner), SRC, [2], DIMS, "k");
    expect(shot.path).toBeDefined();
    expect(shot.error).toBeUndefined();
    expect(shot.sharpness).toBeUndefined();
    expect(shot.noise).toBeUndefined();
  });

  it("reuses a frame made before without running ffmpeg, and makes it again when half of it is gone", async () => {
    const store = memoryStore();
    const { runner, runs } = ffmpeg(store, () => ({ grey: greyPicture(DIMS.w, DIMS.h) }));
    const ctx = context(store, runner);
    const [first] = await sampleFrames(ctx, SRC, [3], DIMS, "k");
    const look = { frame: vi.fn() };
    const [again] = await sampleFrames(ctx, SRC, [3], DIMS, "k", null, look as Any);
    expect(runs).toHaveLength(1);
    expect(again).toEqual(first);
    expect(look.frame).toHaveBeenCalledWith({ mode: "cached", ms: expect.any(Number) });
    // The grey copy alone gone: the frame is made again, and so is the JPEG alone gone.
    store.files.delete(first.path!.replace(/\.jpg$/, ".gray"));
    await sampleFrames(ctx, SRC, [3], DIMS, "k");
    expect(runs).toHaveLength(2);
    store.files.delete(first.path!);
    await sampleFrames(ctx, SRC, [3], DIMS, "k");
    expect(runs).toHaveLength(3);
    // Another time, size or key is another frame.
    await sampleFrames(ctx, SRC, [3.001], DIMS, "k");
    await sampleFrames(ctx, SRC, [3], { w: 16, h: 9 }, "k");
    await sampleFrames(ctx, SRC, [3], DIMS, "other");
    expect(runs).toHaveLength(6);
  });

  it("says a frame was stopped, and runs nothing, once Stop was pressed", async () => {
    const store = memoryStore();
    const { runner, runs } = ffmpeg(store);
    const stop = new AbortController();
    stop.abort();
    const shots = await sampleFrames(context(store, runner, stop.signal), SRC, [1, 2], DIMS, "k");
    expect(shots).toEqual([
      { t: 1, error: STOPPED_ERROR },
      { t: 2, error: STOPPED_ERROR },
    ]);
    expect(runs).toHaveLength(0);
  });

  it("says a frame could not be read, with ffmpeg's last words, when the run leaves either file out", async () => {
    for (const [said, note] of [
      [
        { code: 1, stderr: "first line\nInvalid data found when processing input\n\n" },
        "Invalid data found when processing input",
      ],
      [{ code: 0, jpg: false, stderr: "only the grey one\r\n" }, "only the grey one"],
      [{ code: 0, grey: null, stderr: "" }, ""],
    ] as const) {
      const store = memoryStore();
      const { runner } = ffmpeg(store, () => said as Any);
      const look = { frame: vi.fn() };
      const [shot] = await sampleFrames(
        context(store, runner),
        SRC,
        [1.5],
        DIMS,
        "k",
        null,
        look as Any,
      );
      expect(shot).toEqual({
        t: 1.5,
        error: `the frame at 1.50s could not be read${note ? ` — ${note}` : ""}`,
      });
      expect(look.frame).toHaveBeenCalledWith({ mode: "failed", ms: expect.any(Number) });
      expect(look.frame.mock.calls[0][0].ms).toBeGreaterThanOrEqual(0);
      expect(look.frame.mock.calls[0][0].ms).toBeLessThan(60_000);
      // Nothing half-made is left to be taken for a frame the next time.
      expect([...store.files.keys()].filter((k) => k.includes("/inspect/"))).toEqual([]);
    }
  });

  it("keeps the other frames when one cannot be read, each at its own time and in the order asked", async () => {
    const store = memoryStore();
    const { runner } = ffmpeg(store, (args) => {
      const at = Number(args[args.indexOf("-ss") + 1]);
      return at === 2 ? { code: 1, stderr: "bad frame" } : { grey: greyPicture(DIMS.w, DIMS.h) };
    });
    const times = [4, 2, 0.5, 3, 1, 6];
    const shots = await sampleFrames(context(store, runner), SRC, times, DIMS, "k");
    expect(shots.map((s) => s.t)).toEqual(times);
    expect(shots.map((s) => (s.error ? "error" : "frame"))).toEqual([
      "frame",
      "error",
      "frame",
      "frame",
      "frame",
      "frame",
    ]);
    expect(new Set(shots.filter((s) => s.path).map((s) => s.path)).size).toBe(5);
  });

  it("never seeks before the start of the source", async () => {
    const store = memoryStore();
    const { runner, runs } = ffmpeg(store, () => ({ grey: greyPicture(DIMS.w, DIMS.h) }));
    await sampleFrames(context(store, runner), SRC, [-2], DIMS, "k");
    expect(runs[0].args[runs[0].args.indexOf("-ss") + 1]).toBe("0.000");
  });

  it("keeps the frame a parallel look finished first, and drops its own copy", async () => {
    const store = memoryStore();
    const theirs = new Uint8Array([1, 2, 3]);
    const { runner } = ffmpeg(store, (args) => {
      // Another look at the same frame lands its files while this run is still writing under its own names.
      const jpg = args[args.indexOf("-q:v") + 2];
      const final = jpg.replace(/\.[^./]+\.tmp\.jpg$/, ".jpg");
      store.files.set(final, theirs);
      store.files.set(final.replace(/\.jpg$/, ".gray"), greyPicture(DIMS.w, DIMS.h));
      return { grey: greyPicture(DIMS.w, DIMS.h) };
    });
    const [shot] = await sampleFrames(context(store, runner), SRC, [1], DIMS, "k");
    expect(store.files.get(shot.path!)).toBe(theirs);
    expect([...store.files.keys()].filter((k) => k.includes(".tmp"))).toEqual([]);
  });

  it("writes two looks at the same frame, at the same moment, under names of their own", async () => {
    const store = memoryStore();
    const { runner, runs } = ffmpeg(store, () => ({ grey: greyPicture(DIMS.w, DIMS.h) }));
    await Promise.all([
      sampleFrames(context(store, runner), SRC, [1], DIMS, "k"),
      sampleFrames(context(store, runner), SRC, [1], DIMS, "k"),
    ]);
    const outputs = runs.map((r) => r.args.at(-1));
    expect(runs).toHaveLength(2);
    expect(new Set(outputs).size).toBe(2);
  });

  it("writes in place on a store that cannot rename", async () => {
    const store = memoryStore(false);
    const { runner, runs } = ffmpeg(store, () => ({ grey: greyPicture(DIMS.w, DIMS.h) }));
    const [shot] = await sampleFrames(context(store, runner), SRC, [1], DIMS, "k");
    expect(runs[0].args).toContain(shot.path);
    expect(store.files.has(shot.path!)).toBe(true);
  });

  it("stages the grid and the font it is drawn in beside the run, and clears them after", async () => {
    useFontDirOutsideTauri(FONTS);
    const store = memoryStore();
    const { runner, runs } = ffmpeg(store, () => ({ grey: greyPicture(DIMS.w, DIMS.h) }));
    await sampleFrames(context(store, runner), SRC, [1], DIMS, "k");
    const { cwd, staged } = runs[0];
    expect(cwd).toBeDefined();
    expect(staged).toContain(`${cwd}/grid_${DIMS.w}x${DIMS.h}.ass`);
    expect(staged).toContain(`${cwd}/fonts/${OVERLAY_FONT_FILE}`);
    expect([...store.files.keys()].filter((k) => k.startsWith(`${cwd}/`))).toEqual([]);
  });
});

describe("stillWithGrid: a still the agent is handed with the grid on it", () => {
  beforeEach(() => _resetSeenBackgrounds());

  it("is the finished file, made once and then reused", async () => {
    const store = memoryStore();
    const { runner, runs } = ffmpeg(store);
    const ctx = context(store, runner);
    const first = await stillWithGrid(ctx, "C:/proj/media/still.png", DIMS, "k");
    expect(first).toMatch(/^C:\/proj\/internals\/cache\/inspect\/mi_[^/]+\.jpg$/);
    expect(store.files.has(first!)).toBe(true);
    expect([...store.files.keys()].filter((k) => k.includes(".tmp"))).toEqual([]);
    expect(await stillWithGrid(ctx, "C:/proj/media/still.png", DIMS, "k")).toBe(first);
    expect(runs).toHaveLength(1);
    expect(await stillWithGrid(ctx, "C:/proj/media/other.png", DIMS, "k")).not.toBe(first);
    expect(runs).toHaveLength(2);
  });

  it("is none when ffmpeg cannot make it, and leaves nothing to be reused the next time", async () => {
    for (const said of [{ code: 1 }, { code: 0, jpg: false }]) {
      const store = memoryStore();
      const { runner, runs } = ffmpeg(store, () => said);
      const ctx = context(store, runner);
      expect(await stillWithGrid(ctx, "C:/proj/media/still.png", DIMS, "k")).toBeNull();
      expect([...store.files.keys()].filter((k) => k.includes("/inspect/"))).toEqual([]);
      expect(await stillWithGrid(ctx, "C:/proj/media/still.png", DIMS, "k")).toBeNull();
      expect(runs).toHaveLength(2);
    }
  });

  it("stages its grid and font beside the run", async () => {
    useFontDirOutsideTauri(FONTS);
    const store = memoryStore();
    const { runner, runs } = ffmpeg(store);
    await stillWithGrid(context(store, runner), "C:/proj/media/still.png", DIMS, "k");
    const { cwd, staged } = runs[0];
    expect(staged).toContain(`${cwd}/grid_${DIMS.w}x${DIMS.h}.ass`);
    expect(staged).toContain(`${cwd}/fonts/${OVERLAY_FONT_FILE}`);
  });

  // A JPEG has no transparency (art-daddy/backlog#346): a still with any is laid on its background before the grid,
  // and one with none is drawn on exactly as before. Its pixels are judged in src/media/seenPicture.smoke.e2e.ts.
  it("lays a still with transparency on its background before the grid, and keeps it apart from one without", async () => {
    const plain = memoryStore();
    const before = ffmpeg(plain);
    const kept = await stillWithGrid(
      context(plain, before.runner),
      "C:/proj/media/logo.png",
      DIMS,
      "k",
    );
    const graph = (r: Run) => r.args[r.args.indexOf("-filter_complex") + 1];
    expect(graph(before.runs[0])).toMatch(/^\[0:v\]scale=/);
    _resetSeenBackgrounds();
    const clear = memoryStore();
    const laid = ffmpeg(clear, () => ({}), DARK_ON_CLEAR_PROBE);
    const shown = await stillWithGrid(
      context(clear, laid.runner),
      "C:/proj/media/logo.png",
      DIMS,
      "k",
    );
    expect(laid.probes).toHaveLength(1);
    expect(graph(laid.runs[0])).toContain("drawbox=c=white:t=fill:replace=1");
    expect(graph(laid.runs[0])).toMatch(/,scale=\d+:\d+,setsar=1,.*\[g\]$/);
    expect(shown).not.toBe(kept);
  });
});

// The frame lanes share the PC's processors (art-daddy/backlog#273). Left to ffmpeg, each of the four lanes took up to 16
// decoder threads, and a decoder keeps as many frames in flight as it has threads, so a 4K look also decoded frames past
// the ones it wanted. Decoding is exact at any thread count: the time changes, the pictures do not (the real-ffmpeg bytes
// are compared in src/tools/inspectMedia.smoke.e2e.ts).
describe("laneThreads: the decoder threads of each frame lane", () => {
  it("shares the processors between the lanes that run at once", () => {
    expect(laneThreads(4, 16)).toEqual(["-threads", "4"]);
    expect(laneThreads(4, 6)).toEqual(["-threads", "2"]);
    expect(laneThreads(4, 2)).toEqual(["-threads", "1"]);
    expect(laneThreads(1, 8)).toEqual(["-threads", "8"]);
  });

  it("never asks for more than ffmpeg would pick itself, or for none", () => {
    expect(laneThreads(1, 64)).toEqual(["-threads", "16"]);
    expect(laneThreads(4, 1)).toEqual(["-threads", "1"]);
  });

  it("leaves the choice to ffmpeg when the PC does not say how many processors it has", () => {
    for (const cores of [Number.NaN, 0, -4, Number.POSITIVE_INFINITY])
      expect(laneThreads(4, cores), String(cores)).toEqual([]);
    expect(laneThreads(0, 16)).toEqual([]);
  });

  it("for any machine: between 1 and 16 threads, and all the lanes together about the machine, never far over it", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 1, max: 256 }),
        (lanes, cores) => {
          const [flag, n] = laneThreads(lanes, cores);
          expect(flag).toBe("-threads");
          const each = Number(n);
          expect(each).toBeGreaterThanOrEqual(1);
          expect(each).toBeLessThanOrEqual(16);
          // Rounded up: the lanes may use a few more threads than there are processors, never a lane's worth more.
          expect(each * lanes).toBeLessThan(Math.max(cores, lanes) + lanes);
        },
      ),
    );
  });

  it("is what each frame of a look decodes with, before the source it reads, beside the GPU's flags", async () => {
    vi.stubGlobal("navigator", { hardwareConcurrency: 12 });
    try {
      const store = memoryStore();
      const { runner, runs } = ffmpeg(store);
      const gpu: LookDecoder = {
        ...software,
        run: async (_runner, _src, _video, _signal, attempt, onMode) => {
          onMode?.("gpu");
          return (await attempt(["-hwaccel", "d3d11va"])).value;
        },
      };
      const ctx = { ...context(store, runner), lookDecode: gpu } as ClientToolContext;
      await sampleFrames(ctx, SRC, [1, 3, 5, 7, 9, 11], DIMS, "k");
      expect(runs).toHaveLength(6);
      for (const { args } of runs) {
        const at = args.indexOf("-threads");
        expect(args.slice(at, at + 2)).toEqual(["-threads", "3"]); // 12 processors, 4 lanes
        expect(at).toBeLessThan(args.indexOf("-i"));
        expect(args.indexOf("-hwaccel")).toBeLessThan(args.indexOf("-i"));
      }
      // A look of one frame has the machine to itself.
      const alone = memoryStore();
      const one = ffmpeg(alone);
      await sampleFrames(context(alone, one.runner), SRC, [2], DIMS, "k");
      const solo = one.runs[0].args;
      expect(solo.slice(solo.indexOf("-threads"), solo.indexOf("-threads") + 2)).toEqual([
        "-threads",
        "12",
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

/** An ffmpeg that runs a look's one pass over `file` as ffmpeg would (test/lookPassEmulator.ts: the run's own
 *  bitstream filter, seek, trim and select) and writes the frames that pass makes; a frame's own run (a seek) writes its
 *  two files as the stand-in above does. */
function passFfmpeg(store: Store, file: PacketFile, o: { failPass?: boolean } = {}) {
  const runs: string[][] = [];
  const runner = {
    run: vi.fn(async (_cmd: string, args: string[]) => {
      runs.push(args);
      if (args.includes("image2")) {
        if (o.failPass) return { code: 1, stdout: "", stderr: "[in#0 @ 1] [error] boom" };
        const { rel, stderr } = emulatePass(args, file);
        const pattern = args[args.indexOf("image2") + 1];
        const one = greyPicture(DIMS.w, DIMS.h);
        const all = new Uint8Array(one.length * rel.length);
        rel.forEach((_, i) => {
          store.files.set(
            pattern.replace("%03d", String(i).padStart(3, "0")),
            new Uint8Array([0xff, 0xd8]),
          );
          all.set(
            one.map((v) => (v + i) % 256),
            i * one.length,
          );
        });
        store.files.set(args.at(-1)!, all);
        return { code: 0, stdout: "", stderr };
      }
      store.files.set(args[args.indexOf("-q:v") + 2], new Uint8Array([0xff, 0xd8]));
      store.files.set(args.at(-1)!, greyPicture(DIMS.w, DIMS.h));
      return { code: 0, stdout: "", stderr: "" };
    }),
  };
  return { runner, runs };
}

const isPass = (args: string[]): boolean => args.includes("image2");
const seekOf = (args: string[]): number => Number(args[args.indexOf("-ss") + 1]);

describe("sampleFrames over a file with no seek index: ONE ffmpeg reads it once for every frame", () => {
  // A field look of 9 Dec: 12 frames in 2350-2500 s of an 81-minute file, a keyframe every 5 s.
  const FIELD = Array.from({ length: 12 }, (_, i) => 2350 + (150 * (i + 0.5)) / 12);
  const FILE: PacketFile = { duration: 4870, fps: 10, keyEvery: 5 };

  it("makes twelve frames from one run, each the keyframe nearest its time and reported at its own time", async () => {
    const store = memoryStore();
    const { runner, runs } = passFfmpeg(store, FILE);
    const look = { frame: vi.fn(), plan: vi.fn(), together: vi.fn() };
    const facts = vi.fn();
    const shots = await sampleFrames(
      context(store, runner),
      SRC,
      FIELD,
      DIMS,
      "k",
      null,
      look as Any,
      { span: [2350, 2500], fps: null },
      facts,
    );
    expect(runs).toHaveLength(1);
    expect(isPass(runs[0])).toBe(true);
    // At verbose the filter that drops packets logs each one it drops: 290,000 lines for an 81-minute file.
    expect(runs[0][runs[0].indexOf("-loglevel") + 1]).not.toMatch(/verbose|debug|trace/);
    expect(shots).toHaveLength(12);
    shots.forEach((s, i) => {
      // A keyframe's own time, never the time asked: the reply says where the frame really is.
      expect(s.t % 5).toBeCloseTo(0, 6);
      expect(Math.abs(s.t - FIELD[i])).toBeLessThanOrEqual(2.5 + 1e-6);
      expect(store.files.has(s.path!)).toBe(true);
      if (i) expect(s.t).toBeGreaterThan(shots[i - 1].t);
    });
    // Each frame's measures are its own grey copy's, read out of the pass's one file of them.
    expect(new Set(shots.map((s) => s.sharpness)).size).toBeGreaterThan(1);
    expect(facts).toHaveBeenCalledWith(
      expect.objectContaining({ method: "keyframes", gop_ms: 5000 }),
    );
    expect(look.frame).toHaveBeenCalledTimes(12);
    expect(look.frame.mock.calls[0][0]).toMatchObject({ mode: "software" });
    expect(Object.keys(look.frame.mock.calls[0][0].phases).sort()).toEqual([
      "prep_ms",
      "run_ms",
      "wait_ms",
      "write_ms",
    ]);
    // Nothing of the pass is left but the frames handed on.
    expect([...store.files.keys()].filter((k) => k.includes("_work/"))).toEqual([]);
  });

  it("over a short span decodes every frame once and gives each time its exact frame", async () => {
    const store = memoryStore();
    const file: PacketFile = { duration: 600, fps: 30, keyEvery: 5 };
    const { runner, runs } = passFfmpeg(store, file);
    const times = [100.25, 101.1, 102.4, 103.95];
    const shots = await sampleFrames(
      context(store, runner),
      SRC,
      times,
      DIMS,
      "k",
      null,
      undefined,
      {
        span: [100, 104],
        fps: 30,
      },
    );
    expect(runs).toHaveLength(1);
    expect(runs[0].join(" ")).toContain("select=");
    expect(shots.map((s) => s.t)).toEqual(
      times.map((t) => Math.round((Math.ceil(t * 30 - 1e-9) / 30) * 1000) / 1000),
    );
  });

  it("seeks to a time on its own when no keyframe is near it, and takes the rest from the pass", async () => {
    const store = memoryStore();
    // A keyframe every 45 s: 150 s and 250 s are 15 and 20 s from the nearest.
    const { runner, runs } = passFfmpeg(store, { duration: 700, fps: 5, keyEvery: 45 });
    const times = [50, 150, 250, 350, 450, 550];
    const shots = await sampleFrames(
      context(store, runner),
      SRC,
      times,
      DIMS,
      "k",
      null,
      undefined,
      {
        span: [0, 600],
        fps: null,
      },
    );
    expect(runs.filter(isPass)).toHaveLength(1);
    expect(runs.filter((a) => !isPass(a)).map(seekOf)).toEqual([150, 250]);
    expect(shots.map((s) => s.t)).toEqual([45, 150, 250, 360, 450, 540]);
  });

  it("reuses the frames of the same pass, with no run", async () => {
    const store = memoryStore();
    const { runner, runs } = passFfmpeg(store, FILE);
    const ctx = context(store, runner);
    const first = await sampleFrames(ctx, SRC, FIELD, DIMS, "k", null, undefined, {
      span: [2350, 2500],
      fps: null,
    });
    const look = { frame: vi.fn(), plan: vi.fn(), together: vi.fn() };
    const again = await sampleFrames(ctx, SRC, FIELD, DIMS, "k", null, look as Any, {
      span: [2350, 2500],
      fps: null,
    });
    expect(runs).toHaveLength(1);
    expect(again).toEqual(first);
    expect(look.frame).toHaveBeenCalledWith({ mode: "cached", ms: expect.any(Number) });
  });

  it("makes the same look asked twice at once from two passes, neither losing its frames to the other", async () => {
    const store = memoryStore();
    const { runner, runs } = passFfmpeg(store, FILE);
    // Both passes are under way before either ends, as when the agent asks for the same look twice in one round.
    let release!: () => void;
    const both = new Promise<void>((r) => (release = r));
    let passes = 0;
    const run = runner.run.getMockImplementation()!;
    runner.run.mockImplementation(async (cmd: string, args: string[]) => {
      if (isPass(args)) {
        if (++passes === 2) release();
        await both;
      }
      return run(cmd, args);
    });
    const look = () =>
      sampleFrames(context(store, runner), SRC, FIELD, DIMS, "k", null, undefined, {
        span: [2350, 2500],
        fps: null,
      });
    const [a, b] = await Promise.all([look(), look()]);
    expect(runs.filter(isPass)).toHaveLength(2);
    // Every frame came from a pass: none had to be seeked on its own.
    expect(runs.filter((r) => !isPass(r))).toHaveLength(0);
    for (const shots of [a, b]) {
      expect(shots).toHaveLength(12);
      for (const s of shots) expect(store.files.has(s.path!)).toBe(true);
    }
    expect(b).toEqual(a);
    expect([...store.files.keys()].filter((k) => k.includes("_work/"))).toEqual([]);
  });

  it("falls back to a seek per frame when the pass fails, so a look never loses its frames to it", async () => {
    const store = memoryStore();
    const { runner, runs } = passFfmpeg(store, FILE, { failPass: true });
    const shots = await sampleFrames(
      context(store, runner),
      SRC,
      FIELD,
      DIMS,
      "k",
      null,
      undefined,
      {
        span: [2350, 2500],
        fps: null,
      },
    );
    expect(runs.filter(isPass)).toHaveLength(1);
    expect(runs.filter((a) => !isPass(a)).map(seekOf)).toEqual(
      FIELD.map((t) => Number(t.toFixed(3))),
    );
    expect(shots.map((s) => s.t)).toEqual(FIELD);
  });

  it("runs nothing once Stop was pressed", async () => {
    const store = memoryStore();
    const { runner, runs } = passFfmpeg(store, FILE);
    const stop = new AbortController();
    stop.abort();
    const shots = await sampleFrames(
      context(store, runner, stop.signal),
      SRC,
      FIELD,
      DIMS,
      "k",
      null,
      undefined,
      {
        span: [2350, 2500],
        fps: null,
      },
    );
    expect(runs).toHaveLength(0);
    for (const s of shots) expect(s.error).toBe(STOPPED_ERROR);
  });
});

describe("what ffmpeg itself said about a run", () => {
  // Lines of the shipped ffmpeg at level+verbose, 15 Dec 2026: the OBS recording with -hwaccel d3d11va, then without.
  const CHIP =
    "[h264 @ 000002454f1eaf00] [verbose] Reinit context to 1920x1088, pix_fmt: d3d11\n" +
    "[graph 0 input from stream 0:0 @ 000002454e7c5fc0] [verbose] w:1920 h:1080 pixfmt:nv12 tb:1/1000 fr:60/1 sar:1/1";
  const SOFT =
    "[graph 0 input from stream 0:0 @ 000001bf6c467400] [verbose] w:1920 h:1080 pixfmt:yuv420p tb:1/1000 fr:60/1";

  it("tells a frame the chip decoded from one it was asked to decode and the processor did", () => {
    expect(chipSaid(CHIP, true)).toBe(true);
    expect(chipSaid(SOFT, true)).toBe(false);
    expect(
      chipSaid(
        `[h264 @ 1] [warning] Failed setup for format d3d11: hwaccel initialisation returned error.\n${CHIP}`,
        true,
      ),
    ).toBe(false);
    expect(chipSaid(CHIP, false)).toBe(false);
    expect(chipSaid("", true)).toBeUndefined();
  });

  it("reads a pass's decoder from the format showinfo gives each frame, as a pass logs at info", () => {
    // The shipped ffmpeg at level+info, 15 Dec 2026: the OBS recording at 100 s with -hwaccel d3d11va, then without.
    const line = (fmt: string): string =>
      `[Parsed_showinfo_0 @ 0000016008a06780] [info] n:   0 pts:      0 pts_time:0       duration:     17 duration_time:0.017   fmt:${fmt} cl:left sar:1/1 s:1920x1080 i:P iskey:1 type:I checksum:5559D151\n`;
    expect(chipSaid(line("nv12"), true)).toBe(true);
    expect(chipSaid(line("yuv420p"), true)).toBe(false);
    expect(chipSaid(line("nv12"), false)).toBe(false);
  });

  it("names the error ffmpeg gave, not the last of its verbose lines", () => {
    expect(
      ffmpegFailure(
        "[in#0 @ 1] [verbose] Opening a file\n[in#0 @ 1] [error] Error opening input: Invalid data found when processing input\n[AVIOContext @ 2] [verbose] Statistics: 0 bytes read, 0 seeks\n",
      ),
    ).toBe("Error opening input: Invalid data found when processing input");
    expect(ffmpegFailure("first line\nInvalid data found when processing input\n\n")).toBe(
      "Invalid data found when processing input",
    );
    expect(ffmpegFailure("")).toBeUndefined();
  });
});
