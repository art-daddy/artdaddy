// What the preview uploads for a see-through picture is the picture's OWN colour (art-daddy/backlog#117).
//
// The renderer multiplies a colour by its alpha once. A bitmap that arrives already multiplied is
// darkened twice. Here the three ways a picture becomes a bitmap run against a stand-in for the web
// view that behaves as the real one does: it multiplies unless it is told not to, and a canvas can
// only store multiplied colour. The pixels a real browser then draws are in e2e/ui/alpha.spec.ts.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { loadImage } from "./loader";
import type { PreviewRenderer } from "./renderer";
import type { TextLayer } from "./scene";
import { AnimatedStill } from "./stillAnimation";
import { rasterizeText } from "./text";

type RGBA = [number, number, number, number];
interface FakeBitmap {
  pixel: RGBA;
  width: number;
  height: number;
  close: () => void;
}

const bitmap = (pixel: RGBA): FakeBitmap => ({ pixel, width: 8, height: 8, close: () => {} });
const multiplied = ([r, g, b, a]: RGBA): RGBA => [
  Math.round((r * a) / 255),
  Math.round((g * a) / 255),
  Math.round((b * a) / 255),
  a,
];
const divided = ([r, g, b, a]: RGBA): RGBA =>
  a
    ? [Math.round((r * 255) / a), Math.round((g * 255) / a), Math.round((b * 255) / a), a]
    : [0, 0, 0, 0];

/** One colour's worth of a 2D canvas: what the last fillRect painted, stored multiplied. */
class FakeCanvas {
  pixel: RGBA = [0, 0, 0, 0];
  getContext() {
    const ctx = {
      globalAlpha: 1,
      fillStyle: "#000000",
      measureText: (s: string) => ({ width: s.length * 10 }),
      save: () => {},
      restore: () => {},
      fillText: () => {},
      fillRect: () => {
        const n = parseInt(ctx.fillStyle.slice(1), 16);
        const a = Math.round(ctx.globalAlpha * 255);
        this.pixel = multiplied([(n >> 16) & 255, (n >> 8) & 255, n & 255, a]);
      },
    };
    return ctx;
  }
  transferToImageBitmap = () => bitmap(this.pixel);
}

/** A picture of one straight colour, in the shape of a PNG: the signature, a private chunk carrying
 *  the colour, and IEND (what splitPngStream walks). */
const file = (colour: RGBA) =>
  new Uint8Array([
    ...[0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a],
    ...[0, 0, 0, 4, 0x66, 0x52, 0x41, 0x6d, ...colour, 0, 0, 0, 0],
    ...[0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82],
  ]);

const HALF_CLEAR: RGBA = [200, 40, 120, 128];

beforeEach(() => {
  vi.stubGlobal("OffscreenCanvas", FakeCanvas);
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(file(HALF_CLEAR))),
  );
  vi.stubGlobal(
    "createImageBitmap",
    async (source: Blob | FakeCanvas, options?: ImageBitmapOptions): Promise<FakeBitmap> => {
      const straight = options?.premultiplyAlpha === "none";
      if (source instanceof FakeCanvas)
        return bitmap(straight ? divided(source.pixel) : source.pixel);
      const own = [...new Uint8Array(await source.arrayBuffer()).subarray(16, 20)] as RGBA;
      return bitmap(straight ? own : multiplied(own));
    },
  );
});
afterEach(() => vi.unstubAllGlobals());

const title = (): TextLayer => ({
  kind: "text",
  text: "",
  z: 0,
  opacity: 1,
  box: { x: 0, y: 0, w: 100, h: 100 },
  fontPx: 20,
  color: "#ffffff",
  align: "center",
  anchorV: "middle",
  font: "sans-serif",
  bold: false,
  italic: false,
  underline: false,
  strike: false,
  weight: null,
  letterSpacingPx: 0,
  outline: null,
  shadow: null,
  bgBox: { color: "#c82878", opacity: 128 / 255, paddingPx: 40 },
  karaoke: null,
});

/** The frame an animated still puts on the GPU. */
async function frameOfAStill(): Promise<FakeBitmap> {
  return new Promise((uploaded) => {
    const renderer = {
      setTexture: (_key: string, frame: FakeBitmap) => uploaded(frame),
      dropTextures: () => {},
    } as unknown as PreviewRenderer;
    const timing = { den: 100, pts: [0], period: 100, passes: 1 };
    const still = new AnimatedStill(
      "gif",
      "asset://pack",
      timing,
      () => renderer,
      () => {
        still.keyFor(30, { k: 0, len: 30, speed: 1 });
      },
    );
  });
}

describe("a see-through picture reaches the renderer in its own colour", () => {
  it.each<[string, () => Promise<unknown>]>([
    ["a still (PNG, WebP, a logo)", async () => (await loadImage("asset://logo.png")).bitmap],
    ["a frame of an animated still", frameOfAStill],
    ["a title's coloured box", async () => rasterizeText(title())],
  ])("%s", async (_what, make) => {
    const { pixel } = (await make()) as FakeBitmap;
    expect(pixel[3]).toBe(HALF_CLEAR[3]);
    // A canvas rounds the multiplied colour to a whole level, so dividing it back is a level off.
    for (let i = 0; i < 3; i++)
      expect(Math.abs(pixel[i] - HALF_CLEAR[i]), `${pixel} for ${HALF_CLEAR}`).toBeLessThan(2);
  });

  // A fourth way to make a bitmap would bring the fault back for whatever it draws, and look right
  // on every opaque picture.
  it("and nothing else in the preview makes a bitmap in its own way", () => {
    const own = readdirSync(__dirname, { recursive: true, encoding: "utf8" })
      .filter((f) => /\.tsx?$/.test(f) && !/\.(test|e2e)\.tsx?$/.test(f) && !/(^|[\\/])__/.test(f))
      .filter((f) => /ImageBitmap\(/.test(readFileSync(join(__dirname, f), "utf8")));
    expect(own).toEqual(["straightBitmap.ts"]);
  });
});
