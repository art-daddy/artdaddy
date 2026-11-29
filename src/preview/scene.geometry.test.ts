// Where the preview draws a clip and which part of its picture it samples: the transform box, the fit
// (contain letterboxes, cover centre-crops, stretch fills, as the export's scale/crop do), the source
// crop and the flips. Properties over many boxes and pictures, so a rule that holds only for the one
// square example in scene.test.ts cannot pass for the wrong reason.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import type { Clip, Timeline } from "../timeline/model";
import { buildScene, clipRects, fitRects, normBox, type Rect } from "./scene";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const EPS = 1e-9;
const close = (a: number, b: number, eps = 1e-6) =>
  Math.abs(a - b) <= eps * Math.max(1, Math.abs(b));

const arbBox = fc.record({
  x: fc.integer({ min: -500, max: 500 }),
  y: fc.integer({ min: -500, max: 500 }),
  w: fc.integer({ min: 1, max: 4000 }),
  h: fc.integer({ min: 1, max: 4000 }),
});
const arbImg = fc.record({
  w: fc.integer({ min: 1, max: 8000 }),
  h: fc.integer({ min: 1, max: 8000 }),
});

function tl(clips: Any[], canvas: Any = { width: 1000, height: 500, fps: 30 }): Timeline {
  return { units: "frames", canvas, tracks: [{ id: "v", kind: "video", z: 0, clips }] } as Timeline;
}

describe("normBox: a clip's box on the canvas", () => {
  const box = (clip: Any, at = 0) => normBox(clip as Clip, at);

  it("is the whole canvas, upright, when the clip has no transform", () => {
    const full = { cx: 0.5, cy: 0.5, w: 1, h: 1, rotate: 0 };
    expect(box({})).toEqual(full);
    expect(box({ transform: {} })).toEqual(full);
    expect(box({ transform: { position: {} } })).toEqual(full);
    // Only numbers and keyframe lists count as set.
    expect(box({ transform: { scale: "0.5", scale_x: null } })).toEqual(full);
  });

  it("each part of a transform moves only what it names", () => {
    expect(box({ transform: { position: { x: 0.2, y: 0.9 } } })).toEqual({
      cx: 0.2,
      cy: 0.9,
      w: 1,
      h: 1,
      rotate: 0,
    });
    expect(box({ transform: { position: { x: 0.2 } } })).toMatchObject({ cx: 0.2, cy: 0.5 });
    expect(box({ transform: { position: { y: 0.3 } } })).toMatchObject({ cx: 0.5, cy: 0.3 });
    expect(box({ transform: { scale: 0.5 } })).toEqual({
      cx: 0.5,
      cy: 0.5,
      w: 0.5,
      h: 0.5,
      rotate: 0,
    });
    expect(box({ transform: { scale_x: 0.3 } })).toMatchObject({ cx: 0.5, cy: 0.5, w: 0.3, h: 1 });
    expect(box({ transform: { scale_y: 0.3 } })).toMatchObject({ cx: 0.5, cy: 0.5, w: 1, h: 0.3 });
  });

  it("a per-axis scale overrides the uniform one on its own axis only", () => {
    expect(box({ transform: { scale: 0.5, scale_x: 0.8 } })).toMatchObject({ w: 0.8, h: 0.5 });
    expect(box({ transform: { scale: 0.5, scale_y: 0.8 } })).toMatchObject({ w: 0.5, h: 0.8 });
  });

  it("rotates by the clip's degrees, as radians clockwise, sampled at the frame asked", () => {
    expect(box({ rotate: 90 }).rotate).toBeCloseTo(Math.PI / 2, 12);
    expect(box({ rotate: -45, transform: { scale: 0.5 } }).rotate).toBeCloseTo(-Math.PI / 4, 12);
    const spin = {
      rotate: [
        { t: 0, v: 0 },
        { t: 10, v: 180 },
      ],
    };
    expect(box(spin, 5).rotate).toBeCloseTo(Math.PI / 2, 12);
    expect(box(spin, 10).rotate).toBeCloseTo(Math.PI, 12);
  });

  it("samples keyframed position and scale at the frame asked", () => {
    const clip = {
      transform: {
        position: {
          x: [
            { t: 0, v: 0.1 },
            { t: 10, v: 0.9 },
          ],
          y: 0.4,
        },
        scale: [
          { t: 0, v: 1 },
          { t: 10, v: 0.5 },
        ],
      },
    };
    const mid = box(clip, 5);
    expect(mid.cx).toBeCloseTo(0.5, 12);
    expect(mid.cy).toBe(0.4);
    expect(mid.w).toBeCloseTo(0.75, 12);
    expect(mid.h).toBeCloseTo(0.75, 12);
    expect(box(clip, 10).w).toBeCloseTo(0.5, 12);
  });
});

describe("the clip box in canvas pixels", () => {
  const layer = (clip: Any, canvas?: Any) =>
    buildScene(
      tl([{ media_ref: "a.png", timeline_in: 0, timeline_out: 30, ...clip }], canvas),
      0,
      new Map([["a.png", { w: 100, h: 100 }]]),
    ).layers[0];

  it("is the normalised box times the canvas on each axis, centred on the position", () => {
    const l = layer({ transform: { position: { x: 0.3, y: 0.6 }, scale_x: 0.25, scale_y: 0.5 } });
    expect(l.clipBox).toEqual({ x: 175, y: 175, w: 250, h: 250 });
  });

  it("never shrinks below one pixel, however small the scale", () => {
    const l = layer({ transform: { scale: 0 } });
    expect(l.clipBox.w).toBe(1);
    expect(l.clipBox.h).toBe(1);
    expect(l.clipBox.x).toBe(500);
    expect(l.clipBox.y).toBe(250);
  });

  it("follows a canvas of any shape, and truncates a fractional canvas size as the export does", () => {
    const s = buildScene(
      tl([{ media_ref: "a.png", timeline_in: 0, timeline_out: 30 }], {
        width: 640.9,
        height: 360.5,
        fps: 30,
      }),
      0,
      new Map(),
    );
    expect([s.width, s.height]).toEqual([640, 360]);
    expect(s.layers[0].dst).toEqual({ x: 0, y: 0, w: 640, h: 360 });
  });

  it("a canvas with no usable size still gives the renderer a positive, finite scene", () => {
    const s = buildScene(
      tl([{ media_ref: "a.png", timeline_in: 0, timeline_out: 30 }], {
        width: null,
        height: null,
        fps: 30,
      }),
      0,
      new Map(),
    );
    for (const v of [s.width, s.height]) {
      expect(Number.isFinite(v)).toBe(true);
      expect(v).toBeGreaterThan(0);
    }
    const d = s.layers[0].dst;
    for (const v of [d.x, d.y, d.w, d.h]) expect(Number.isFinite(v)).toBe(true);
  });
});

describe("fitRects", () => {
  it("contain: the whole picture, at its own shape, as large as fits, centred in the box", () => {
    fc.assert(
      fc.property(arbBox, arbImg, (box, img) => {
        const { dst, src } = fitRects(box, img, "contain");
        expect(src).toEqual({ x: 0, y: 0, w: 1, h: 1 });
        // Inside the box.
        expect(dst.x).toBeGreaterThanOrEqual(box.x - 1e-6);
        expect(dst.y).toBeGreaterThanOrEqual(box.y - 1e-6);
        expect(dst.x + dst.w).toBeLessThanOrEqual(box.x + box.w + 1e-6);
        expect(dst.y + dst.h).toBeLessThanOrEqual(box.y + box.h + 1e-6);
        // The picture's own shape.
        expect(close(dst.w * img.h, dst.h * img.w)).toBe(true);
        // As large as fits: it touches two opposite sides of the box.
        expect(close(dst.w, box.w) || close(dst.h, box.h)).toBe(true);
        // Centred.
        expect(close(dst.x + dst.w / 2, box.x + box.w / 2)).toBe(true);
        expect(close(dst.y + dst.h / 2, box.y + box.h / 2)).toBe(true);
      }),
    );
  });

  it("cover: fills the box, at the box's shape, from the middle of the picture", () => {
    fc.assert(
      fc.property(arbBox, arbImg, (box, img) => {
        const { dst, src } = fitRects(box, img, "cover");
        expect(dst).toEqual(box);
        for (const v of [src.x, src.y]) expect(v).toBeGreaterThanOrEqual(-EPS);
        expect(src.x + src.w).toBeLessThanOrEqual(1 + 1e-9);
        expect(src.y + src.h).toBeLessThanOrEqual(1 + 1e-9);
        // Centred on the picture's middle.
        expect(close(src.x + src.w / 2, 0.5)).toBe(true);
        expect(close(src.y + src.h / 2, 0.5)).toBe(true);
        // What it samples has the box's shape, and keeps the whole of one side of the picture.
        expect(close(src.w * img.w * box.h, src.h * img.h * box.w)).toBe(true);
        expect(close(src.w, 1) || close(src.h, 1)).toBe(true);
      }),
    );
  });

  it("stretch: the whole picture into the whole box", () => {
    fc.assert(
      fc.property(arbBox, arbImg, (box, img) => {
        const { dst, src } = fitRects(box, img, "stretch");
        expect(dst).toEqual(box);
        expect(src).toEqual({ x: 0, y: 0, w: 1, h: 1 });
      }),
    );
  });

  it("cover crops a tall picture top and bottom, never left and right", () => {
    const { src } = fitRects({ x: 0, y: 0, w: 1000, h: 500 }, { w: 1000, h: 1000 }, "cover");
    expect(src.x).toBeCloseTo(0, 12);
    expect(src.w).toBeCloseTo(1, 12);
    expect(src.y).toBeCloseTo(0.25, 12);
    expect(src.h).toBeCloseTo(0.5, 12);
  });

  it("contain pillarboxes a tall picture in a wide box", () => {
    const { dst } = fitRects({ x: 10, y: 20, w: 1000, h: 500 }, { w: 1000, h: 1000 }, "contain");
    expect(dst).toEqual({ x: 260, y: 20, w: 500, h: 500 });
  });
});

describe("clipRects: crop, fit and flip together", () => {
  const arbCrop = fc.record({
    left: fc.double({ min: 0, max: 0.45, noNaN: true }),
    top: fc.double({ min: 0, max: 0.45, noNaN: true }),
    right: fc.double({ min: 0, max: 0.45, noNaN: true }),
    bottom: fc.double({ min: 0, max: 0.45, noNaN: true }),
  });
  const arbFit = fc.constantFrom("contain" as const, "cover" as const, "stretch" as const);

  /** The sampled window as [from, to] on each axis, whichever way it is flipped. */
  const span = (src: Rect) => ({
    x: [Math.min(src.x, src.x + src.w), Math.max(src.x, src.x + src.w)],
    y: [Math.min(src.y, src.y + src.h), Math.max(src.y, src.y + src.h)],
  });

  it("samples only inside the crop window; contain and stretch sample all of it, cover its middle", () => {
    fc.assert(
      fc.property(arbBox, arbImg, arbCrop, arbFit, (box, img, crop, fit) => {
        const { src } = clipRects(box, img, fit, crop, false, false);
        expect(src.w).toBeGreaterThan(0);
        expect(src.h).toBeGreaterThan(0);
        const [x0, x1] = [crop.left, 1 - crop.right];
        const [y0, y1] = [crop.top, 1 - crop.bottom];
        expect(src.x).toBeGreaterThanOrEqual(x0 - 1e-9);
        expect(src.y).toBeGreaterThanOrEqual(y0 - 1e-9);
        expect(src.x + src.w).toBeLessThanOrEqual(x1 + 1e-9);
        expect(src.y + src.h).toBeLessThanOrEqual(y1 + 1e-9);
        if (fit === "cover") {
          expect(close(src.x + src.w / 2, (x0 + x1) / 2)).toBe(true);
          expect(close(src.y + src.h / 2, (y0 + y1) / 2)).toBe(true);
        } else {
          expect(close(src.x, x0) && close(src.w, x1 - x0)).toBe(true);
          expect(close(src.y, y0) && close(src.h, y1 - y0)).toBe(true);
        }
      }),
    );
  });

  it("contain fits the CROPPED picture's shape, not the whole picture's", () => {
    fc.assert(
      fc.property(arbBox, arbImg, arbCrop, (box, img, crop) => {
        const { dst } = clipRects(box, img, "contain", crop, false, false);
        const cw = img.w * (1 - crop.left - crop.right);
        const ch = img.h * (1 - crop.top - crop.bottom);
        expect(close(dst.w * ch, dst.h * cw)).toBe(true);
      }),
    );
  });

  it("a flip mirrors the same window on its own axis and moves nothing on the screen", () => {
    fc.assert(
      fc.property(
        arbBox,
        arbImg,
        arbCrop,
        arbFit,
        fc.boolean(),
        fc.boolean(),
        (box, img, crop, fit, h, v) => {
          const plain = clipRects(box, img, fit, crop, false, false);
          const flipped = clipRects(box, img, fit, crop, h, v);
          expect(flipped.dst).toEqual(plain.dst);
          const [a, b] = [span(plain.src), span(flipped.src)];
          for (const axis of ["x", "y"] as const)
            for (const i of [0, 1]) expect(close(b[axis][i], a[axis][i], 1e-9)).toBe(true);
          expect(Math.sign(flipped.src.w)).toBe(h ? -1 : 1);
          expect(Math.sign(flipped.src.h)).toBe(v ? -1 : 1);
          // Mirrored: the first column sampled is the last column of the window.
          if (h) expect(close(flipped.src.x, a.x[1], 1e-9)).toBe(true);
          if (v) expect(close(flipped.src.y, a.y[1], 1e-9)).toBe(true);
        },
      ),
    );
  });

  it("crops that meet or cross leave a sliver of the picture, never an empty or inside-out one", () => {
    const { src } = clipRects(
      { x: 0, y: 0, w: 100, h: 100 },
      { w: 100, h: 100 },
      "stretch",
      { left: 0.6, right: 0.6, top: 0.5, bottom: 0.5 },
      false,
      false,
    );
    expect(src.w).toBeCloseTo(0.01, 12);
    expect(src.h).toBeCloseTo(0.01, 12);
    expect(src.x).toBeCloseTo(0.6, 12);
    expect(src.y).toBeCloseTo(0.5, 12);
  });

  it("ignores a crop edge that is not a fraction strictly between 0 and 1", () => {
    const full = { x: 0, y: 0, w: 1, h: 1 };
    for (const edge of [0, 1, 1.5, -0.2, "0.3", null, Number.NaN]) {
      const crop = { left: edge, top: edge, right: edge, bottom: edge } as Any;
      const { src } = clipRects(
        { x: 0, y: 0, w: 100, h: 100 },
        { w: 100, h: 100 },
        "stretch",
        crop,
        false,
        false,
      );
      expect(src, String(edge)).toEqual(full);
    }
  });
});

describe("which frames a clip is drawn on", () => {
  const sources = (sec: number, clips: Any[]) =>
    buildScene(tl(clips), sec, new Map()).layers.map((l) => l.source);

  it("from its first frame up to, not including, its out frame", () => {
    const clips = [
      { media_ref: "a.png", timeline_in: 10, timeline_out: 20 },
      { media_ref: "b.png", timeline_in: 20, timeline_out: 30 },
    ];
    expect(sources(9 / 30, clips)).toEqual([]);
    expect(sources(10 / 30, clips)).toEqual(["a.png"]);
    expect(sources(19 / 30, clips)).toEqual(["a.png"]);
    expect(sources(20 / 30, clips)).toEqual(["b.png"]);
    expect(sources(29 / 30, clips)).toEqual(["b.png"]);
    expect(sources(30 / 30, clips)).toEqual([]);
  });

  it("at the frame NEAREST the time asked, not the one before it", () => {
    const clips = [{ media_ref: "a.png", timeline_in: 1, timeline_out: 2 }];
    expect(sources(0.6 / 30, clips)).toEqual(["a.png"]);
    expect(sources(1.4 / 30, clips)).toEqual(["a.png"]);
    expect(sources(0.4 / 30, clips)).toEqual([]);
    expect(sources(1.6 / 30, clips)).toEqual([]);
  });

  it("never draws a disabled clip, while the clip beside it still draws", () => {
    const clips = [
      { media_ref: "a.png", timeline_in: 0, timeline_out: 30, disabled: true },
      { kind: "video", media_ref: "v.mp4", timeline_in: 0, timeline_out: 30, disabled: true },
      { kind: "text", text: "hidden", timeline_in: 0, timeline_out: 30, disabled: true },
      { media_ref: "b.png", timeline_in: 0, timeline_out: 30 },
    ];
    const s = buildScene(tl(clips), 0.5, new Map());
    expect(s.layers.map((l) => l.source)).toEqual(["b.png"]);
    expect(s.textLayers).toEqual([]);
  });

  it("draws nothing for a legacy clip whose ref is a sound file", () => {
    // An old clip stored no kind; its ref's extension says it is sound, which has no picture.
    const s = buildScene(
      tl([
        { media_ref: "song.mp3", timeline_in: 0, timeline_out: 30 },
        { media_ref: "b.png", timeline_in: 0, timeline_out: 30 },
      ]),
      0.5,
      new Map(),
    );
    expect(s.layers.map((l) => l.source)).toEqual(["b.png"]);
  });
});
