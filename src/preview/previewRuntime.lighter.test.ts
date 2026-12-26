// The compositor decoding a video from its lighter copy (lighterCopy.ts, art-daddy/backlog#335): the picture is laid out
// exactly as its original's is, a change between the two takes no picture off the screen, and a copy that cannot be read
// is the page's to replace, never something a person is told about.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { emptyTimeline, type Timeline } from "../timeline/model";
import { startPreviewRuntime, type PreviewScope } from "./previewRuntime";
import type { PreviewInbound, PreviewOutbound } from "./protocol";
import type { PictureClock } from "./videoSource";

interface Picture {
  timestamp: number;
  from: string;
}
interface FakeVideo {
  url: string;
  closed: number;
  fail?: (reason: string) => void;
  unreadable?: () => void;
  clock?: PictureClock;
}
const state = vi.hoisted(() => ({
  videos: [] as FakeVideo[],
  renderers: [] as Array<{
    setTexture: ReturnType<typeof vi.fn>;
    render: ReturnType<typeof vi.fn>;
  }>,
  /** The addresses whose index cannot be read. */
  broken: new Set<string>(),
  /** The addresses whose pictures are not decoded yet. */
  slow: new Set<string>(),
  dims: {} as Record<string, { w: number; h: number }>,
}));
vi.mock("./renderer", () => ({
  PreviewRenderer: class {
    render = vi.fn();
    setTexture = vi.fn();
    dropTextures = vi.fn();
    dispose = vi.fn();
    captureJpeg = vi.fn();
    hasTexture = vi.fn(() => false);
    constructor() {
      state.renderers.push(this);
    }
  },
}));
vi.mock("./loader", () => ({ loadImage: vi.fn() }));
vi.mock("./videoSource", () => ({
  VideoSource: class {
    closed = 0;
    end = 3.1;
    codecFamily = "avc1";
    orientation = 1;
    dims: { w: number; h: number };
    constructor(
      readonly url: string,
      readonly fail?: (reason: string) => void,
      readonly unreadable?: () => void,
      readonly clock?: PictureClock,
    ) {
      this.dims = state.dims[url];
      state.videos.push(this);
    }
    async whenReady(): Promise<void> {
      if (state.broken.has(this.url)) throw new Error("no index");
    }
    pump(): void {}
    nearestFrame(seconds: number): Picture | null {
      if (this.closed || state.slow.has(this.url)) return null;
      return { timestamp: Math.round(seconds * 1e6), from: this.url };
    }
    idle(): void {}
    close(): void {
      this.closed++;
    }
  },
}));

const ORIGINAL = "asset://holiday.mp4";
const COPY = "asset://lighter/holiday.mp4";
/** The copy of the file that lies there now, after the video was replaced. */
const NEWER = "asset://lighter/newer.mp4";
const UHD = { w: 3840, h: 2160 };
const CLOCK: PictureClock = { timescale: 24000, start: 2002, end: 26026 };

/** The video on a track for each of `places`, from that frame of it on, each a second shorter than the one below. */
function timeline(places = [0]): Timeline {
  return {
    ...emptyTimeline(),
    canvas: { width: 1080, height: 1920, fps: 30 },
    tracks: places.map((from, i) => ({
      id: `video${i}`,
      kind: "video",
      z: i,
      clips: [
        {
          id: `clip${i}`,
          kind: "video",
          media_ref: "holiday",
          source_in: from,
          source_out: from + 93 - 30 * i,
          timeline_in: 0,
          timeline_out: 93 - 30 * i,
        },
      ],
    })),
  };
}

const disposals: Array<() => void> = [];
/** One tick of the compositor, and what it leads to. */
const tick = async (): Promise<void> => {
  await vi.advanceTimersByTimeAsync(16);
  for (let turn = 0; turn < 8; turn++) await Promise.resolve();
};

function preview(shown = timeline()) {
  const messages: PreviewOutbound[] = [];
  const scope: PreviewScope = { onmessage: null, postMessage: (m) => messages.push(m) };
  const dispose = startPreviewRuntime(scope);
  disposals.push(dispose);
  const send = (message: PreviewInbound): void =>
    scope.onmessage?.({ data: message } as MessageEvent<PreviewInbound>);
  send({ type: "init", canvas: {} as OffscreenCanvas });
  const { setTexture, render } = state.renderers.at(-1)!;
  let at = 0;
  return {
    messages,
    dispose,
    /** The page says where the video is read from now. */
    from: (url: string, time = at) => {
      at = time;
      send({
        type: "render",
        timeline: shown,
        time,
        urls: { holiday: url },
        ...(url === ORIGINAL ? {} : { lighter: { holiday: { ...UHD, clock: CLOCK } } }),
      });
    },
    seek: (time: number) => {
      at = time;
      send({ type: "seek", time });
    },
    /** What the layer on screen was last given a picture of, and by which file's decoder. */
    onScreen: () => setTexture.mock.calls.at(-1)?.[1] as Picture | undefined,
    setTexture,
    layout: () => render.mock.calls.at(-1)?.[0] as unknown,
    said: (type: PreviewOutbound["type"]) => messages.filter((m) => m.type === type),
    open: () => state.videos.filter((v) => !v.closed).map((v) => v.url),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  state.videos.length = 0;
  state.renderers.length = 0;
  state.broken.clear();
  state.slow.clear();
  state.dims = { [ORIGINAL]: UHD, [COPY]: { w: 1280, h: 720 }, [NEWER]: { w: 1280, h: 720 } };
});
afterEach(() => {
  for (const dispose of disposals.splice(0)) dispose();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("a video decoded from its lighter copy", () => {
  it("is laid out as its original is: the smaller picture changes no size on the canvas and none the page is told", async () => {
    const original = preview();
    original.from(ORIGINAL);
    const lighter = preview();
    lighter.from(COPY);
    await tick();
    await tick();
    expect(lighter.onScreen()).toMatchObject({ from: COPY });
    expect(lighter.layout()).toEqual(original.layout());
    expect(lighter.said("dims")).toEqual(original.said("dims"));
    expect(lighter.said("dims")).toEqual([{ type: "dims", source: "holiday", ...UHD }]);
    // The renderer is told the size too: a blur or an edge as wide as the original's is, not three times as wide.
    expect(lighter.setTexture.mock.calls.at(-1)![3]).toEqual(UHD);
    expect(original.setTexture.mock.calls.at(-1)).toHaveLength(3);
  });

  it("counts the copy's pictures by the clock of the original, and an original's by its own", async () => {
    preview().from(COPY);
    preview().from(ORIGINAL);
    await tick();
    expect(state.videos.map(({ url, clock }) => [url, clock])).toEqual([
      [COPY, CLOCK],
      [ORIGINAL, undefined],
    ]);
  });

  it.each([
    ["its copy is finished", ORIGINAL, COPY],
    ["the copies are switched off", COPY, ORIGINAL],
  ])("keeps its picture while it plays when %s", async (_, before, after) => {
    const p = preview();
    p.from(before);
    await tick();
    await tick();
    state.slow.add(after);
    p.from(after, 0.5);
    for (const at of [0.5, 0.6, 0.7]) {
      p.seek(at);
      await tick();
      expect(p.onScreen(), "the one that played stopped at the change").toEqual({
        timestamp: Math.round(at * 1e6),
        from: before,
      });
    }
    expect(p.open()).toEqual([before, after]);
    state.slow.delete(after);
    p.seek(0.8);
    await tick();
    expect(p.onScreen()).toEqual({ timestamp: 0.8e6, from: after });
    expect(p.open()).toEqual([after]);
    expect(p.said("stalled")).toEqual([]);
    expect(p.said("failure")).toEqual([]);
    // The page was told one size throughout, so nothing on the canvas moved.
    expect(new Set(p.said("dims").map((m) => JSON.stringify(m))).size).toBe(1);
  });

  it("keeps the decoder that plays when its file is asked for again before the next had a picture", async () => {
    const p = preview();
    p.from(ORIGINAL);
    await tick();
    await tick();
    state.slow.add(COPY);
    p.from(COPY, 0.5);
    await tick();
    p.from(ORIGINAL, 0.5);
    await tick();
    expect(state.videos.map(({ url, closed }) => [url, closed])).toEqual([
      [ORIGINAL, 0],
      [COPY, 1],
    ]);
    expect(p.onScreen()).toEqual({ timestamp: 0.5e6, from: ORIGINAL });
  });

  it("changes under a playhead that stands still, and is drawn again", async () => {
    const p = preview();
    p.from(ORIGINAL, 1);
    await tick();
    await tick();
    const drawn = p.said("rendered").length;
    p.from(COPY, 1);
    await tick();
    await tick();
    expect(p.onScreen()).toEqual({ timestamp: 1e6, from: COPY });
    expect(p.said("rendered").length).toBeGreaterThan(drawn);
  });

  // One decoder can wait at one moment only.
  it("keeps its original while two layers show two moments of it, and gives a copy up even then", async () => {
    const p = preview(timeline([0, 1]));
    p.from(ORIGINAL, 1);
    await tick();
    await tick();
    p.from(COPY, 1);
    await tick();
    await tick();
    expect(p.open()).toEqual([ORIGINAL, COPY]);
    expect(p.onScreen()).toMatchObject({ from: ORIGINAL });
    p.seek(2.5); // the upper one is over
    await tick();
    expect(p.onScreen()).toEqual({ timestamp: 2.5e6, from: COPY });
    expect(p.open()).toEqual([COPY]);

    p.seek(1);
    await tick();
    for (const next of [NEWER, ORIGINAL]) {
      p.from(next, 1);
      await tick();
      await tick();
      expect(p.open()).toEqual([next]);
      expect(p.onScreen()).toMatchObject({ from: next });
    }
  });

  it("changes behind a playhead that is elsewhere, as soon as the next one can be read", async () => {
    const p = preview();
    p.from(ORIGINAL);
    await tick();
    await tick();
    p.seek(50); // after the clip
    await tick();
    state.slow.add(COPY); // off screen it is asked for no picture
    p.from(COPY, 50);
    await tick();
    await tick();
    expect(p.open()).toEqual([COPY]);
  });

  it("leaves one decoder open however often the copies are switched on and off, and none after it is closed", async () => {
    const p = preview();
    p.from(ORIGINAL);
    await tick();
    for (let i = 0; i < 3; i++) {
      p.from(COPY);
      p.from(ORIGINAL);
    }
    await tick();
    await tick();
    expect(p.open()).toEqual([ORIGINAL]);
    expect(p.onScreen()).toMatchObject({ from: ORIGINAL });
    p.from(COPY);
    p.dispose();
    expect(p.open()).toEqual([]);
    expect(state.videos.every((v) => v.closed === 1)).toBe(true);
  });
});

describe("a lighter copy that cannot be read", () => {
  const failedCopy = { type: "lighterFailed", source: "holiday", url: COPY };

  it("never takes the place of the original that plays, and the page is told which it was", async () => {
    const p = preview();
    p.from(ORIGINAL);
    await tick();
    await tick();
    state.broken.add(COPY);
    p.from(COPY, 0.5);
    await tick();
    await tick();
    expect(p.said("lighterFailed")).toEqual([failedCopy]);
    expect(p.onScreen()).toEqual({ timestamp: 0.5e6, from: ORIGINAL });
    p.from(ORIGINAL, 0.6); // the page's answer
    await tick();
    expect(p.onScreen()).toEqual({ timestamp: 0.6e6, from: ORIGINAL });
    expect(p.open()).toEqual([ORIGINAL]);
    expect([...p.said("stalled"), ...p.said("failure")]).toEqual([]);
  });

  it.each([
    ["its decoder stops", (v: FakeVideo) => v.fail?.("decoder_error")],
    ["its file is gone or cut short", (v: FakeVideo) => v.unreadable?.()],
  ])("while it plays (%s) gives way to its original, and no failure is told", async (_, breaks) => {
    const p = preview();
    p.from(COPY);
    await tick();
    await tick();
    breaks(state.videos[0]);
    breaks(state.videos[0]); // a decoder can say it more than once
    await tick();
    expect(p.said("lighterFailed").length).toBeGreaterThanOrEqual(1);
    expect(p.said("lighterFailed")[0]).toEqual(failedCopy);
    expect(p.onScreen(), "its last picture stays").toMatchObject({ from: COPY });
    p.from(ORIGINAL, 0.5);
    await tick();
    await tick();
    expect(p.onScreen()).toEqual({ timestamp: 0.5e6, from: ORIGINAL });
    expect(p.open()).toEqual([ORIGINAL]);
    expect(p.said("failure")).toEqual([]);
  });

  it("is not shown any more when the original that is to replace it cannot be read: the person is told of that one", async () => {
    const p = preview();
    p.from(COPY);
    await tick();
    await tick();
    state.broken.add(ORIGINAL); // another file lies there now, and it is damaged
    p.from(ORIGINAL, 0.5);
    await tick();
    await tick();
    p.seek(0.6);
    await tick();
    expect(p.onScreen(), "its last picture stays, and no later one comes").toEqual({
      timestamp: 0,
      from: COPY,
    });
    expect(p.open()).toEqual([]);
    expect(p.said("failure")).toEqual([
      { type: "failure", source: "holiday", reason: "other", codec: "avc1" },
    ]);
  });

  it("leaves an original that cannot be read either to be told about as any other is", async () => {
    state.broken.add(COPY).add(ORIGINAL);
    const p = preview();
    p.from(COPY);
    await tick();
    p.from(ORIGINAL);
    await tick();
    await tick();
    expect(p.said("failure")).toEqual([
      { type: "failure", source: "holiday", reason: "other", codec: "avc1" },
    ]);
  });
});
