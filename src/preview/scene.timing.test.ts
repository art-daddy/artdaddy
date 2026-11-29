// When in its source a video clip is sampled, and how a clip comes in over the one before it: the
// centred transition's lead-in (the incoming clip frozen on its first frame), the hold (the outgoing
// clip frozen on its last frame under the transition), the dissolve, the wipes and the dip through a
// colour. The export does the same on the same frames (render.ts, the shared render plan); a preview
// that samples the wrong source frame, or blends by the wrong amount, shows a cut the file will not.
import { describe, expect, it } from "vitest";

import type { Timeline } from "../timeline/model";
import { buildScene, NEUTRAL_FX, type Layer } from "./scene";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const W = 160;
const H = 90;

function tl(clips: Any[], z = 0): Timeline {
  return {
    units: "frames",
    canvas: { width: W, height: H, fps: 30 },
    tracks: [{ id: "v", kind: "video", z, clips }],
  } as Timeline;
}

/** A on frames 0..60 from source 0; B on 60..120 from source frame 30, coming in over A with a
 *  12-frame `kind` transition centred on the cut: B shows from frame 54, A is held to frame 66. */
function cut(kind: string, a: Any = {}, b: Any = {}, z = 0): Timeline {
  return tl(
    [
      {
        id: "a",
        kind: "video",
        media_ref: "a.mp4",
        source_in: 0,
        source_out: 600,
        timeline_in: 0,
        timeline_out: 60,
        ...a,
      },
      {
        id: "b",
        kind: "video",
        media_ref: "b.mp4",
        source_in: 30,
        source_out: 600,
        timeline_in: 60,
        timeline_out: 120,
        transition_in: { kind, duration: 12 },
        ...b,
      },
    ],
    z,
  );
}

function at(timeline: Timeline, frame: number): Layer[] {
  return buildScene(timeline, frame / 30, new Map()).layers;
}
const layer = (layers: Layer[], source: string) => layers.find((l) => l.source === source);

describe("where in its source a video is sampled", () => {
  it("the incoming clip holds its first frame through the lead-in, then plays on from it", () => {
    const t = cut("crossfade");
    expect(layer(at(t, 53), "b.mp4")).toBeUndefined();
    for (const f of [54, 57, 59, 60])
      expect(layer(at(t, f), "b.mp4")!.sourceTime).toBeCloseTo(1, 12);
    expect(layer(at(t, 63), "b.mp4")!.sourceTime).toBeCloseTo(33 / 30, 12);
  });

  it("the outgoing clip plays to its last frame and holds it under the transition", () => {
    const t = cut("crossfade");
    expect(layer(at(t, 57), "a.mp4")!.sourceTime).toBeCloseTo(57 / 30, 12);
    expect(layer(at(t, 59), "a.mp4")!.sourceTime).toBeCloseTo(59 / 30, 12);
    for (const f of [60, 62, 65])
      expect(layer(at(t, f), "a.mp4")!.sourceTime).toBeCloseTo(59 / 30, 12);
    expect(layer(at(t, 66), "a.mp4")).toBeUndefined();
  });

  it("the held last frame is the last one the clip's speed reaches", () => {
    const t = cut("crossfade", { speed: 2 });
    expect(layer(at(t, 30), "a.mp4")!.sourceTime).toBeCloseTo(60 / 30, 12);
    expect(layer(at(t, 63), "a.mp4")!.sourceTime).toBeCloseTo(118 / 30, 12);
  });

  it("the held last frame of a clip that starts late is its own last frame, not the timeline's", () => {
    // A on frames 30..60 from source frame 90: its last frame is source frame 119.
    const t = cut("crossfade", { source_in: 90, timeline_in: 30 });
    expect(layer(at(t, 59), "a.mp4")!.sourceTime).toBeCloseTo(119 / 30, 12);
    expect(layer(at(t, 63), "a.mp4")!.sourceTime).toBeCloseTo(119 / 30, 12);
  });

  it("a speed of zero, or none, plays at normal speed", () => {
    for (const speed of [0, undefined]) {
      const t = tl([
        {
          kind: "video",
          media_ref: "v.mp4",
          source_in: 15,
          source_out: 600,
          timeline_in: 0,
          timeline_out: 60,
          speed,
        },
      ]);
      expect(at(t, 30)[0].sourceTime, String(speed)).toBeCloseTo(45 / 30, 12);
    }
    const still = tl([
      { kind: "image", media_ref: "s.png", timeline_in: 0, timeline_out: 60, speed: 0 },
    ]);
    expect(at(still, 10)[0].still).toEqual({ k: 10, len: 60, speed: 1 });
  });

  it("a clip with no source in point starts at the beginning of its source", () => {
    const t = tl([{ kind: "video", media_ref: "v.mp4", timeline_in: 30, timeline_out: 90 }]);
    expect(at(t, 30)[0].sourceTime).toBe(0);
    expect(at(t, 45)[0].sourceTime).toBeCloseTo(0.5, 12);
  });
});

describe("a dissolve", () => {
  it("fades the incoming clip in across the window centred on the cut, over the outgoing one at full strength", () => {
    for (const kind of ["crossfade", "custom"]) {
      const t = cut(
        kind,
        {},
        kind === "custom" ? { transition_in: { kind, duration: 12, expr: "P" } } : {},
      );
      const opacity = (f: number) => layer(at(t, f), "b.mp4")!.opacity;
      expect(opacity(54)).toBeCloseTo(0, 12);
      expect(opacity(57)).toBeCloseTo(0.25, 12);
      expect(opacity(60)).toBeCloseTo(0.5, 12);
      expect(opacity(63)).toBeCloseTo(0.75, 12);
      expect(opacity(66)).toBeCloseTo(1, 12);
      expect(opacity(67)).toBe(1);
      expect(layer(at(t, 57), "a.mp4")!.opacity).toBe(1);
      expect(at(t, 57).map((l) => l.source)).toEqual(["a.mp4", "b.mp4"]);
      expect(layer(at(t, 57), "b.mp4")!.transition).toBeUndefined();
    }
  });

  it("an unknown transition kind dissolves too", () => {
    const t = cut("spin");
    expect(layer(at(t, 57), "b.mp4")!.opacity).toBeCloseTo(0.25, 12);
  });

  it("multiplies the clip's own opacity, not replaces it", () => {
    const t = cut("crossfade", {}, { opacity: 0.8 });
    expect(layer(at(t, 63), "b.mp4")!.opacity).toBeCloseTo(0.6, 12);
  });
});

describe("a wipe or a whip", () => {
  it.each(["wipe-l", "wipe-r", "whip"])(
    "%s hands the renderer its kind and progress and keeps the clip opaque",
    (kind) => {
      const t = cut(kind);
      expect(layer(at(t, 57), "b.mp4")).toMatchObject({
        opacity: 1,
        transition: { kind, p: 0.25 },
      });
      expect(layer(at(t, 63), "b.mp4")).toMatchObject({
        opacity: 1,
        transition: { kind, p: 0.75 },
      });
      expect(layer(at(t, 67), "b.mp4")!.transition).toBeUndefined();
      expect(layer(at(t, 57), "a.mp4")!.transition).toBeUndefined();
    },
  );
});

describe("a dip through a colour", () => {
  const solid = (layers: Layer[]) => layers.find((l) => l.solid);

  it("lays a full-canvas colour quad between the two clips, rising over the first half", () => {
    const t = cut("dip-to-black", {}, {}, 7);
    const first = at(t, 57); // progress 0.25
    expect(first.map((l) => l.source)).toEqual(["a.mp4", "", "b.mp4"]);
    expect(solid(first)).toEqual({
      source: "",
      kind: "image",
      fx: NEUTRAL_FX,
      z: 7,
      opacity: 0.5,
      dst: { x: 0, y: 0, w: W, h: H },
      src: { x: 0, y: 0, w: 1, h: 1 },
      rotate: 0,
      clipBox: { x: 0, y: 0, w: W, h: H },
      eq: [0, 1, 1, 1],
      exposure: 0,
      wb: [1, 1, 1],
      levels: [0, 1, 0, 1],
      hs: [0, 0],
      blend: "normal",
      solid: [0, 0, 0],
    });
    expect(layer(first, "b.mp4")!.opacity).toBe(0); // the incoming clip waits for the second half
  });

  it("holds the colour over the second half while the incoming clip rises out of it", () => {
    const t = cut("dip-to-white");
    const second = at(t, 63); // progress 0.75
    expect(solid(second)!.opacity).toBe(1);
    expect(solid(second)!.solid).toEqual([1, 1, 1]);
    expect(layer(second, "b.mp4")!.opacity).toBeCloseTo(0.5, 12);
    expect(solid(at(t, 60))!.opacity).toBeCloseTo(1, 12);
    expect(layer(at(t, 60), "b.mp4")!.opacity).toBeCloseTo(0, 12);
  });

  it("leaves no colour quad once the transition is over", () => {
    expect(solid(at(cut("dip-to-black"), 67))).toBeUndefined();
    expect(layer(at(cut("dip-to-black"), 67), "b.mp4")!.opacity).toBe(1);
  });
});

describe("the blend mode", () => {
  it("is the clip's own, and normal when it names none the export knows", () => {
    const blend = (b: unknown) =>
      at(
        tl([
          {
            media_ref: "a.png",
            timeline_in: 0,
            timeline_out: 30,
            ...(b === undefined ? {} : { blend: b }),
          },
        ]),
        0,
      )[0].blend;
    expect(blend("multiply")).toBe("multiply");
    expect(blend("screen")).toBe("screen");
    expect(blend(undefined)).toBe("normal");
    expect(blend("darken")).toBe("normal");
  });
});
