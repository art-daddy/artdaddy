// What the preview's worker says of each first picture (firstPicture.ts), for the app's own log: whether
// each thing it waits for is said once and in order, "drawn" only when it is on the stage, whether the
// wait ends when the playhead leaves, and whether of the PC it says who made its graphics chip and no more.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { WORKER_WAITS, type WorkerWait } from "./firstPicture";
import { PreviewFailureError } from "./previewFailure";
import { startPreviewRuntime, type PreviewScope } from "./previewRuntime";
import type { PreviewInbound, PreviewOutbound } from "./protocol";
import { emptyTimeline, type Timeline } from "../timeline/model";

interface FakeVideo {
  decoderStarts: number;
  waitsFor: WorkerWait;
  picture: { timestamp: number; format?: string | null } | null;
}
const state = vi.hoisted(() => ({
  videos: new Map<string, FakeVideo>(),
  ready: (async () => undefined) as () => Promise<void>,
  /** What the runtime said and what its renderer did, in the order it happened. */
  events: [] as Array<PreviewOutbound | "on the stage">,
  /** The web view has taken the graphics context away, and what the renderer calls when it is back. */
  lost: false,
  back: (() => undefined) as () => void,
}));
vi.mock("./renderer", () => ({
  PreviewRenderer: class {
    constructor(_canvas: unknown, back: () => void) {
      state.back = back;
    }
    get lost() {
      return state.lost;
    }
    render = () => {
      if (!state.lost) state.events.push("on the stage");
    };
    setTexture = () => undefined;
    hasTexture = () => false;
    dropTextures = () => undefined;
    dispose = () => undefined;
  },
}));
vi.mock("./videoSource", () => ({
  VideoSource: class implements FakeVideo {
    dims = { w: 1080, h: 1920 };
    end = 10;
    codecFamily = "avc1";
    keptBack = 2;
    decoderStarts = 1;
    waitsFor: WorkerWait = "index";
    picture: FakeVideo["picture"] = null;
    whenReady = () => state.ready();
    pump = () => undefined;
    nearestFrame = () => this.picture;
    idle = () => undefined;
    close = () => undefined;
    constructor(url: string) {
      state.videos.set(url, this);
    }
  },
}));

/** Clip `a` for ten seconds, then clip `b`. */
const timeline: Timeline = {
  ...emptyTimeline(),
  canvas: { width: 160, height: 96, fps: 30 },
  tracks: [
    {
      id: "v",
      kind: "video",
      z: 0,
      clips: ["a", "b"].map((id, i) => ({
        id: `clip-${id}`,
        kind: "video",
        media_ref: id,
        source_in: 0,
        source_out: 300,
        timeline_in: i * 300,
        timeline_out: (i + 1) * 300,
      })),
    },
  ],
};
/** Several draws, 16 ms each. */
const draws = () => vi.advanceTimersByTimeAsync(80);

let dispose = (): void => undefined;
function runtime() {
  const scope: PreviewScope = {
    onmessage: null,
    postMessage: (message) => state.events.push(message),
  };
  dispose = startPreviewRuntime(scope);
  const send = (message: PreviewInbound) =>
    scope.onmessage?.({ data: message } as MessageEvent<PreviewInbound>);
  send({ type: "init", canvas: {} as OffscreenCanvas });
  const show = (time: number, urls: Record<string, string>) =>
    send({ type: "render", timeline, time, urls });
  /** Of each video, in the order it was said. */
  const said = () =>
    state.events.flatMap((e) =>
      e !== "on the stage" && e.type === "picture" ? [`${e.source} ${e.step}`] : [],
    );
  return { send, show, said };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  state.videos.clear();
  state.events.length = 0;
  state.lost = false;
  state.ready = async () => undefined;
});
afterEach(() => {
  dispose();
  vi.useRealTimers();
});

describe("what the worker says of a first picture", () => {
  it("is each thing it waits for, once, and that it is drawn when it is on the stage", async () => {
    vi.stubGlobal("navigator", { userAgent: "Mozilla/5.0 AppleWebKit/537.36 Chrome/131.0.0.0" });
    const { show, said } = runtime();
    show(0, { a: "url" });
    const video = state.videos.get("url")!;
    for (const step of WORKER_WAITS.filter((step) => step !== "draw")) {
      video.waitsFor = step;
      await draws();
    }
    expect(said()).toEqual(["a index", "a read", "a decoder", "a first_frame", "a this_frame"]);

    video.picture = { timestamp: 0, format: "NV12" };
    await draws();
    video.picture = { timestamp: 33_333, format: "NV12" }; // it plays on: no first picture any more
    await draws();
    expect(said().slice(5)).toEqual(["a draw", "a drawn"]);
    const drawn = state.events.findIndex(
      (e) => e !== "on the stage" && e.type === "picture" && e.step === "drawn",
    );
    expect(state.events[drawn - 1]).toBe("on the stage");
    expect(state.events[drawn]).toEqual({
      type: "picture",
      source: "a",
      step: "drawn",
      at: expect.any(Number),
      facts: { codec: "avc1", size: "1080p", decoder: "hardware", kept: 2 },
    });
  });

  // Every call to a lost graphics context does nothing and says nothing. That one is really lost, drawn on again and
  // read back is e2e/ui/lostContext.spec.ts.
  it("is that it waits to be drawn while the graphics context is lost, and drawn once that is back", async () => {
    const { show, said } = runtime();
    const heard = () => state.events.map((e) => (e === "on the stage" ? e : e.type));
    state.lost = true;
    show(0, { a: "url" });
    state.videos.get("url")!.picture = { timestamp: 0 };
    await draws();
    expect(said()).toEqual(["a draw"]);
    for (const claim of ["firstFrame", "rendered"]) expect(heard()).not.toContain(claim);

    state.lost = false;
    state.back();
    await draws();
    expect(said().slice(1)).toEqual(["a drawn"]);
    for (const claim of ["firstFrame", "rendered"]) expect(heard()).toContain(claim);
  });

  it("begins with the address, and begins again when that changes", async () => {
    const { show, said } = runtime();
    show(0, {});
    await draws();
    expect(said()).toEqual(["a address"]);
    show(0, { a: "the original" });
    state.videos.get("the original")!.waitsFor = "first_frame";
    await draws();
    show(0, { a: "its smaller copy" });
    await draws();
    expect(said().slice(1)).toEqual(["a first_frame", "a index"]);
  });

  // In a long group the playhead can go back before its picture has come: all of it is read and decoded again.
  it("begins again when a seek in the same video makes its decoder begin again", async () => {
    const { send, show, said } = runtime();
    show(0, { a: "url" });
    const video = state.videos.get("url")!;
    for (const step of ["read", "first_frame", "this_frame"] as const) {
      video.waitsFor = step;
      await draws();
    }
    send({ type: "seek", time: 2 });
    for (const step of ["read", "first_frame"] as const) {
      Object.assign(video, { decoderStarts: 2, waitsFor: step });
      await draws();
    }
    expect(said()).toEqual(["a read", "a first_frame", "a this_frame", "a read", "a first_frame"]);
  });

  it("ends when the playhead goes to another clip, and is told of that one from there", async () => {
    const { send, show, said } = runtime();
    show(0, { a: "url a", b: "url b" });
    await draws();
    send({ type: "seek", time: 15 });
    await draws();
    send({ type: "seek", time: 5 });
    await draws();
    expect(said()).toEqual(["a index", "b index", "a left", "a index", "b left"]);
  });

  // Else the page goes on counting a wait nobody has any more.
  it("ends for a video that cannot be shown too, when the playhead leaves it", async () => {
    state.ready = () => Promise.reject(new PreviewFailureError("no_index", "C:/Users/me/a.mp4"));
    const { send, show, said } = runtime();
    show(0, { a: "url a" });
    await draws();
    expect(said()).toEqual(["a index"]);
    send({ type: "seek", time: 15 });
    await draws();
    expect(said().slice(1)).toEqual(["b address", "a left"]);
  });
});

describe("what the worker says of the graphics chip", () => {
  const NAME =
    "ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)";
  it.each([
    ["is its maker, never its model", () => ({ UNMASKED_RENDERER_WEBGL: 37_446 }), "intel"],
    ["is `unknown` where the web view does not tell", () => null, "unknown"],
    [
      "is `unknown` where asking fails, and the preview still draws with it",
      () => {
        throw new Error("lost");
      },
      "unknown",
    ],
  ])("%s", (_what, extension, chip) => {
    vi.stubGlobal(
      "OffscreenCanvas",
      class {
        getContext = () => ({
          getExtension: (name: string) =>
            name === "WEBGL_debug_renderer_info" ? extension() : null,
          getParameter: (which: number) => (which === 37_446 ? NAME : null),
        });
      },
    );
    runtime().send({ type: "probe" });
    expect(state.events).toEqual([{ type: "capabilities", webgl2: true, chip }]);
  });
});
