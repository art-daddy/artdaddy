// Real-GPU proof that what is see-through is darkened ONCE, whoever made it and however it blends
// (art-daddy/backlog#117).
//
// A person's half-transparent PNG (a logo with a shadow, a lower third) looked much darker in the
// preview than in the exported file: the browser had multiplied the colour by its alpha when it made
// the bitmap, and the shader did it again. Every tile of the probe page is held to one formula, the
// export's: a clip blends with what is below it, and that result covers what is below by the clip's
// alpha. So a tile that is darker, or that shows colour hidden under alpha 0, is wrong by name; and so
// is a mode that mixes first and blends then (add at half opacity went to white at once), or one that
// is drawn as another (overlay was drawn as normal).
import { expect, test } from "@playwright/test";

import type { AlphaProbe, AlphaTile } from "../../src/preview/__probeAlpha";

/** What a mode makes of the picture below (d) and the clip (c), both 0..1, where the clip hides it wholly:
 *  ffmpeg's `blend` filter in RGB, and the W3C's compositing. */
const BLENDS: Record<AlphaTile["blend"], (d: number, c: number) => number> = {
  normal: (_d, c) => c,
  add: (d, c) => Math.min(1, d + c),
  multiply: (d, c) => d * c,
  screen: (d, c) => 1 - (1 - d) * (1 - c),
  overlay: (d, c) => (d < 0.5 ? 2 * d * c : 1 - 2 * (1 - d) * (1 - c)),
};

const expected = (base: number[], tile: AlphaTile): number[] =>
  base.map((level, i) => {
    let d = level / 255;
    for (let n = 0; n < tile.times; n++)
      d = d * (1 - tile.alpha) + BLENDS[tile.blend](d, tile.colour[i] / 255) * tile.alpha;
    return Math.round(255 * d);
  });

test.describe("transparency on the GPU", () => {
  let probe: AlphaProbe;
  let pixels: number[];

  test.beforeEach(async ({ page }) => {
    await page.goto("/preview-probe-alpha.html");
    await page.waitForFunction(() => "__probe" in window);
    const read = await page.evaluate(() => {
      const w = window as unknown as { __probe: string; __alpha: AlphaProbe };
      const snap = document.getElementById("probe-snapshot") as HTMLCanvasElement | null;
      const data = snap?.getContext("2d")?.getImageData(0, 0, snap.width, snap.height).data;
      return { status: w.__probe, probe: w.__alpha, pixels: Array.from(data ?? []) };
    });
    expect(read.status, "the transparency probe failed to draw in a real browser").toBe("ok");
    probe = read.probe;
    pixels = read.pixels;
  });

  const at = (x: number, y: number): number[] => {
    const i = (y * 600 + x) * 4;
    return pixels.slice(i, i + 3);
  };

  test("a half-transparent picture, a faded one and a blended one all follow the export's formula", () => {
    const off = probe.tiles
      .map((tile) => ({ name: tile.name, drawn: at(...tile.at), want: expected(probe.base, tile) }))
      .filter(({ drawn, want }) => drawn.some((level, i) => Math.abs(level - want[i]) > 3));
    expect(probe.tiles.length).toBeGreaterThan(25);
    expect(off).toEqual([]);
  });

  // White over anything lightens it. A letter's soft edge drawn too dark is a grey line round it.
  test("white letters have no dark rim", () => {
    const [x0, y0, w, h] = probe.letters;
    let darkest = 255;
    let white = 0;
    for (let y = y0; y < y0 + h; y++)
      for (let x = x0; x < x0 + w; x++) {
        const levels = at(x, y);
        darkest = Math.min(darkest, ...levels.map((level, i) => level - probe.base[i]));
        if (levels.every((level) => level > 250)) white++;
      }
    expect(white, "no letters were drawn").toBeGreaterThan(100);
    expect(darkest, "a pixel of white text is darker than what it covers").toBeGreaterThanOrEqual(
      -2,
    );
  });
});
