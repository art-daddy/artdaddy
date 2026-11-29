// What the preview draws for a caption, and where, and when: the box it wraps in, the chunk that is up,
// the hero styling, the karaoke boundary, the entrance and exit fades and motions. Each is the preview's
// half of what the export burns in, so a wrong number here is a caption that moves, changes size or
// flashes between the preview and the exported file. Captions here mostly start later than 0, so a
// rule measured from the wrong start (the timeline's instead of the caption's) cannot pass.
import { describe, expect, it } from "vitest";

import type { Timeline } from "../timeline/model";
import { buildScene, NEUTRAL_FX, textLayerToImageLayer, type TextLayer } from "./scene";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

function tl(
  clips: Any[],
  canvas: Any = { width: 1000, height: 1000, fps: 30 },
  z?: number,
): Timeline {
  return {
    units: "frames",
    canvas,
    tracks: [{ id: "t", kind: "text", ...(z === undefined ? {} : { z }), clips }],
  } as Timeline;
}

/** The one caption layer drawn at `sec`, or undefined when none is. */
function caption(clip: Any, sec: number, canvas?: Any, z?: number): TextLayer | undefined {
  const layers = buildScene(
    tl([{ id: "c", kind: "text", ...clip }], canvas, z),
    sec,
    new Map(),
  ).textLayers;
  expect(layers.length).toBeLessThanOrEqual(1);
  return layers[0];
}

/** A caption on frames 30..90 (1 s to 3 s) of a 30 fps timeline. */
const at1s = (more: Any) => ({ timeline_in: 30, timeline_out: 90, ...more });

describe("the box a caption wraps in", () => {
  it("is as wide as the title-safe area, as tall as the canvas, and centred on the caption's position", () => {
    expect(caption(at1s({ text: "hi" }), 1.5)!.box).toEqual({ x: 50, y: 0, w: 900, h: 1000 });
    expect(
      caption(at1s({ text: "hi", transform: { position: { x: 0.25, y: 0.75 } } }), 1.5)!.box,
    ).toEqual({ x: -200, y: 250, w: 900, h: 1000 });
    // A wide canvas keeps a 5% margin of its WIDTH on each side.
    expect(caption(at1s({ text: "hi" }), 1.5, { width: 1920, height: 1080, fps: 30 })!.box).toEqual(
      { x: 96, y: 0, w: 1728, h: 1080 },
    );
  });

  it("carries the caption's style to the layer", () => {
    const l = caption(
      at1s({
        text: "hi",
        style: {
          underline: true,
          strike: true,
          weight: 700,
          anchor_v: "bottom",
          font: "Oswald",
          align: "right",
          size: 72,
        },
      }),
      1.5,
      undefined,
      4,
    )!;
    expect(l).toMatchObject({
      kind: "text",
      text: "hi",
      z: 4,
      underline: true,
      strike: true,
      weight: 700,
      anchorV: "bottom",
      font: "Oswald",
      align: "right",
      fontPx: 72,
      karaoke: null,
      bgBox: null,
    });
    const plain = caption(at1s({ text: "hi" }), 1.5)!;
    expect(plain).toMatchObject({
      z: 0,
      underline: false,
      strike: false,
      weight: null,
      anchorV: "middle",
      fontPx: 60, // 6% of a 1000 px canvas
      letterSpacingPx: 0,
    });
  });
});

describe("a caption's opacity", () => {
  it("is the clip's own opacity, clamped to 0..1", () => {
    expect(caption(at1s({ text: "hi", opacity: 0.4 }), 1.5)!.opacity).toBeCloseTo(0.4, 9);
    expect(caption(at1s({ text: "hi", opacity: 3 }), 1.5)!.opacity).toBe(1);
    expect(caption(at1s({ text: "hi", opacity: -1 }), 1.5)!.opacity).toBe(0);
  });

  it("samples a keyframed opacity from the caption's own start", () => {
    const clip = at1s({
      text: "hi",
      opacity: [
        { t: 0, v: 0 },
        { t: 30, v: 1 },
      ],
    });
    expect(caption(clip, 1)!.opacity).toBeCloseTo(0, 9);
    expect(caption(clip, 1.5)!.opacity).toBeCloseTo(0.5, 9);
    expect(caption(clip, 2.5)!.opacity).toBeCloseTo(1, 9);
  });

  it("fades in over the entrance and out over the exit, measured from the caption's own start and end", () => {
    const fadeIn = at1s({ text: "hi", animation: { entrance: "fade", entrance_ms: 500 } });
    expect(caption(fadeIn, 1)!.opacity).toBe(0);
    expect(caption(fadeIn, 1.2)!.opacity).toBeCloseTo(0.4, 9);
    expect(caption(fadeIn, 1.6)!.opacity).toBe(1);
    expect(caption(fadeIn, 2.9)!.opacity).toBe(1); // no exit fade asked
    const fadeOut = at1s({ text: "hi", animation: { exit: "fade", exit_ms: 500 } });
    expect(caption(fadeOut, 1)!.opacity).toBe(1); // no entrance fade asked
    expect(caption(fadeOut, 2.4)!.opacity).toBe(1);
    expect(caption(fadeOut, 2.7)!.opacity).toBeCloseTo(0.6, 9);
    expect(caption(fadeOut, 2.9)!.opacity).toBeCloseTo(0.2, 9);
  });

  it("on a caption shorter than its two fades, the lower of the two wins", () => {
    const clip = {
      text: "hi",
      timeline_in: 30,
      timeline_out: 60,
      animation: { entrance: "fade", entrance_ms: 1000, exit: "fade", exit_ms: 1000 },
    };
    expect(caption(clip, 1.2)!.opacity).toBeCloseTo(0.2, 9);
    expect(caption(clip, 1.5)!.opacity).toBeCloseTo(0.5, 9);
    expect(caption(clip, 1.9)!.opacity).toBeCloseTo(0.1, 9);
  });

  it("multiplies the fade with the clip's opacity", () => {
    const clip = at1s({
      text: "hi",
      opacity: 0.5,
      animation: { entrance: "fade", entrance_ms: 500 },
    });
    expect(caption(clip, 1.2)!.opacity).toBeCloseTo(0.2, 9);
  });
});

describe("phrase chunks", () => {
  const chunks = (more: Any = {}) =>
    at1s({
      content: [
        { text: "first", t_in: 0, t_out: 1 },
        { text: "second", t_in: 1, t_out: 2 },
      ],
      animation: { build: "phrase-chunks", timing: "explicit", ...more },
    });

  it("shows the chunk whose window holds the time, timed from the caption's own start", () => {
    expect(caption(chunks(), 1.5)!.text).toBe("first");
    expect(caption(chunks(), 1.97)!.text).toBe("first");
    // A chunk starts on its own first frame, and the one before has ended there.
    expect(caption(chunks(), 2)!.text).toBe("second");
    expect(caption(chunks(), 2.9)!.text).toBe("second");
  });

  it("shows nothing in a gap between chunks", () => {
    const gappy = at1s({
      content: [
        { text: "first", t_in: 0, t_out: 0.5 },
        { text: "second", t_in: 1, t_out: 2 },
      ],
      animation: { build: "phrase-chunks", timing: "explicit" },
    });
    expect(caption(gappy, 1.2)!.text).toBe("first");
    expect(caption(gappy, 1.7)).toBeUndefined();
    expect(caption(gappy, 2.2)!.text).toBe("second");
  });

  it("fades each chunk in and out on its own", () => {
    const faded = chunks({ entrance: "fade", entrance_ms: 500, exit: "fade", exit_ms: 500 });
    expect(caption(faded, 1.2)!.opacity).toBeCloseTo(0.4, 9); // chunk 1 fading in
    expect(caption(faded, 1.5)!.opacity).toBeCloseTo(1, 9);
    expect(caption(faded, 1.8)!.opacity).toBeCloseTo(0.4, 9); // chunk 1 fading out
    expect(caption(faded, 2.2)!.opacity).toBeCloseTo(0.4, 9); // chunk 2 fading in again
    expect(caption(faded, 2.9)!.opacity).toBeCloseTo(0.2, 9); // chunk 2 fading out
  });

  it("starts an entrance motion again for each chunk", () => {
    const popped = chunks({ entrance: "pop", entrance_ms: 1000 });
    expect(caption({ ...popped, style: { size: 100 } }, 1)!.fontPx).toBe(60);
    expect(caption({ ...popped, style: { size: 100 } }, 2)!.fontPx).toBe(60);
    expect(caption({ ...popped, style: { size: 100 } }, 2.5)!.fontPx).toBe(80);
  });
});

describe("the hero chunk", () => {
  const hero = (emphasis: Any, style: Any = { size: 100, color: "#ffffff" }) =>
    at1s({
      content: [{ text: "plain" }, { text: "hero", emphasis: true }],
      animation: { build: "phrase-chunks", timing: "even", emphasis },
      style,
    });

  it("pop scales the hero's type by the emphasis scale, 120% when none is given", () => {
    expect(caption(hero({ kind: "pop", scale: 1.5 }), 2.5)!.fontPx).toBe(150);
    expect(caption(hero({ kind: "pop" }), 2.5)!.fontPx).toBe(120);
    expect(caption(hero({ kind: "pop", scale: 1.5 }), 1.5)!.fontPx).toBe(100); // the plain chunk
  });

  it("colour recolours the hero only when a colour is given", () => {
    expect(caption(hero({ kind: "color", color: "#ff0000" }), 2.5)!.color).toBe("#ff0000");
    expect(caption(hero({ kind: "color" }), 2.5)!.color).toBe("#ffffff");
  });

  it("highlight puts an opaque box behind the hero, padded by 12% of the type size, yellow by default", () => {
    const l = caption(hero({ kind: "highlight", color: "#00ffff" }), 2.5)!;
    expect(l.bgBox).toEqual({ color: "#00ffff", opacity: 1, paddingPx: 12 });
    expect(l.color).toBe("#ffffff");
    expect(caption(hero({ kind: "highlight" }), 2.5)!.bgBox).toEqual({
      color: "#ffd400",
      opacity: 1,
      paddingPx: 12,
    });
    expect(caption(hero({ kind: "highlight" }), 1.5)!.bgBox).toBeNull(); // not the plain chunk
  });

  it("box-invert boxes the hero and draws it in black", () => {
    const l = caption(hero({ kind: "box-invert" }, { size: 50, color: "#ffffff" }), 2.5)!;
    expect(l.bgBox).toEqual({ color: "#ffd400", opacity: 1, paddingPx: 6 });
    expect(l.color).toBe("#000000");
    const plain = caption(hero({ kind: "box-invert" }), 1.5)!;
    expect([plain.bgBox, plain.color]).toEqual([null, "#ffffff"]);
  });

  it("keeps the caption's own box behind a hero that asks for no box", () => {
    const l = caption(
      hero({ kind: "pop" }, { size: 100, color: "#ffffff", box: { color: "#0000ff", padding: 4 } }),
      2.5,
    )!;
    expect(l.bgBox).toEqual({ color: "#0000ff", opacity: 1, paddingPx: 4 });
  });
});

describe("the karaoke sweep", () => {
  const words = (build: string, more: Any = {}) =>
    at1s({
      content: [
        { text: "one", t_in: 0, t_out: 0.5 },
        { text: "two", t_in: 0.5, t_out: 1 },
        { text: "three", t_in: 1, t_out: 2 },
      ],
      animation: { build, timing: "explicit", ...more },
      style: { color: "#ffffff" },
    });

  it("has sung every word whose time has come, from the caption's own start", () => {
    const sung = (sec: number) => caption(words("word-highlight"), sec)!.karaoke!.sungChars;
    expect(sung(1)).toBe("one".length);
    expect(sung(1.4)).toBe("one".length);
    expect(sung(1.5)).toBe("one two".length); // a word is sung from its own first instant
    expect(sung(1.9)).toBe("one two".length);
    expect(sung(2)).toBe("one two three".length);
    expect(sung(2.9)).toBe("one two three".length);
    expect(caption(words("word-highlight"), 1.5)!.text).toBe("one two three");
  });

  it("word-highlight dims the unsung words in the caption's colour; a reveal build hides them", () => {
    const dim = caption(words("word-highlight"), 1.5)!;
    expect(dim.karaoke!.secondaryColor).toBe("#ffffff");
    expect(dim.color).toBe("#ffffff");
    for (const build of ["word-by-word", "append", "typewriter"])
      expect(caption(words(build), 1.5)!.karaoke!.secondaryColor, build).toBe("transparent");
  });

  it("sings in the emphasis colour when the caption has one", () => {
    const l = caption(
      words("word-highlight", { emphasis: { kind: "highlight", color: "#ffd400" } }),
      1.5,
    )!;
    expect(l.color).toBe("#ffd400");
    expect(l.karaoke!.secondaryColor).toBe("#ffffff");
  });
});

describe("entrance motions", () => {
  const moving = (entrance: string, ms = 1000) =>
    at1s({ text: "hi", animation: { entrance, entrance_ms: ms }, style: { size: 100 } });

  it("pop grows the type from 60% to full size over the entrance", () => {
    expect(caption(moving("pop"), 1)!.fontPx).toBe(60);
    expect(caption(moving("pop"), 1.5)!.fontPx).toBe(80);
    expect(caption(moving("pop"), 2)!.fontPx).toBe(100);
    expect(caption(moving("pop"), 2.5)!.fontPx).toBe(100);
  });

  it("slide-left starts a quarter of the box's width to the right and settles in place", () => {
    expect(caption(moving("slide-left"), 1)!.box.x).toBe(50 + 225);
    expect(caption(moving("slide-left"), 1.5)!.box.x).toBe(50 + 113);
    expect(caption(moving("slide-left"), 2)!.box.x).toBe(50);
    expect(caption(moving("slide-left"), 1)!.box.y).toBe(0); // and only sideways
  });

  it("slide-up starts 1.2 lines lower and settles in place", () => {
    expect(caption(moving("slide-up"), 1)!.box.y).toBe(120);
    expect(caption(moving("slide-up"), 1.5)!.box.y).toBe(60);
    expect(caption(moving("slide-up"), 2)!.box.y).toBe(0);
    expect(caption(moving("slide-up"), 1)!.box.x).toBe(50); // and only upwards
  });

  it("an entrance of no length does not move at all", () => {
    expect(caption(moving("pop", 0), 1)!.fontPx).toBe(100);
    expect(caption(moving("slide-up", 0), 1)!.box.y).toBe(0);
  });

  it("runs over the entrance's own length, not a fixed second", () => {
    expect(caption(moving("pop", 500), 1.2)!.fontPx).toBe(76); // 40% through a half-second pop
    expect(caption(moving("pop", 500), 1.5)!.fontPx).toBe(100);
    expect(caption(moving("slide-up", 2000), 2)!.box.y).toBe(60); // halfway through two seconds
  });

  it("a motion is not a fade: the caption is fully opaque while it moves", () => {
    expect(caption(moving("pop"), 1)!.opacity).toBe(1);
  });
});

describe("a caption on a track that has no id", () => {
  it("is drawn with its own look, as on any other track", () => {
    const timeline = {
      units: "frames",
      canvas: { width: 1000, height: 1000, fps: 30 },
      tracks: [
        {
          kind: "text",
          clips: [
            { kind: "text", text: "hi", timeline_in: 30, timeline_out: 90, style: { size: 70 } },
          ],
        },
      ],
    } as Any as Timeline;
    const layers = buildScene(timeline, 1.5, new Map()).textLayers;
    expect(layers.map((l) => [l.text, l.fontPx])).toEqual([["hi", 70]]);
  });
});

describe("a caption drawn as an image layer", () => {
  it("is drawn where the caption is, as opaque as it is, upright, ungraded and unblended", () => {
    const t = caption(
      at1s({ text: "hi", opacity: 0.7, transform: { position: { x: 0.25, y: 0.75 } } }),
      1.5,
      undefined,
      3,
    )!;
    const img = textLayerToImageLayer(t, "text:1");
    expect(img).toMatchObject({
      source: "text:1",
      kind: "image",
      z: 3,
      rotate: 0,
      dst: t.box,
      clipBox: t.box,
      src: { x: 0, y: 0, w: 1, h: 1 },
      eq: [0, 1, 1, 1],
      exposure: 0,
      wb: [1, 1, 1],
      levels: [0, 1, 0, 1],
      hs: [0, 0],
      blend: "normal",
    });
    expect(img.opacity).toBeCloseTo(0.7, 9);
    expect(img.fx).toEqual(NEUTRAL_FX);
    expect(img.curve).toBeUndefined();
    expect(img.transition).toBeUndefined();
    expect(img.solid).toBeUndefined();
  });
});
