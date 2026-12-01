// A photo that turns while it zooms and fades in (art-daddy/backlog#276; its export fix is art-daddy/artdaddy#68): the
// preview draws the turn, the zoom and the fade as the exported file shows them.
//
// The whole frame is a known bug, art-daddy/backlog#300: The preview cuts a turned picture off at its unturned box, while
// the export keeps the whole turned picture (held as an expected failure by the parity case "turning-zoom" in
// src/preview/__parityCases.ts, through e2e/ui/parity.spec.ts). So this holds what both painters draw, the blocks
// inside that box, against the SAME frozen reference the export half holds (src/preview/parity.smoke.e2e.ts): a frame of
// the real export, never drawn by hand. The picture is drawn by preview-probe-parity.html with the preview's own client
// and runtime (real decode, the real WebGL2 compositor).
import { readFileSync } from "node:fs";
import path from "node:path";

import { type Page, expect, test } from "@playwright/test";

import {
  KNOWN_MISMATCH_CASES,
  PARITY_BLOCK,
  PARITY_CANVAS,
  PARITY_DIR,
  referenceName,
} from "../../../src/preview/__parityCases";
import type { ParityShot } from "../../../src/preview/__probeParity";
import { decodePng } from "../../../src/test/png";
import { sampleAnim } from "../../../src/timeline/anim";
import type { Animatable } from "../../../src/timeline/model";

const CASE = KNOWN_MISMATCH_CASES.find((c) => c.name === "turning-zoom")!;
const [W, H] = [PARITY_CANVAS.width / PARITY_BLOCK, PARITY_CANVAS.height / PARITY_BLOCK];

/** Inside the box, block means 0-255: the mean difference, and the share of blocks more than 64 apart in a channel.
 *  Measured on the lab PC (Chromium with a GPU) on 1 Dec: see the receipt of art-daddy/artdaddy#68's QA. What remains is
 *  on the photo's sharp edges and its thin light border, which the two painters place a pixel or so apart (the hub's row
 *  7). A turn the wrong way, a zoom held at its first size or a fade a fifth off moves the mean by 20 or more. */
const TOLERANCE = { mean: 9, far: 0.04 };

test.describe("a photo that turns and zooms while it fades in: the preview draws what the export shows, inside its box", () => {
  test.describe.configure({ timeout: 150_000 });
  test.skip(
    ({ browserName }) => browserName === "webkit" && process.platform === "win32",
    "Playwright's Windows WebKit has no WebGL2 (the parity probe cannot draw)",
  );

  let page: Page;
  test.beforeAll(async ({ browser }, info) => {
    info.setTimeout(180_000);
    page = await browser.newPage();
    await page.goto("/preview-probe-parity.html", { timeout: 60_000 });
    await page.waitForFunction(() => "__parityReady" in window, undefined, { timeout: 60_000 });
  });
  test.afterAll(async () => {
    await page?.close();
  });

  const draw = (frame: number): Promise<ParityShot> =>
    page.evaluate(
      ([name, at]) =>
        (
          window as unknown as { __parityDraw: (n: string, f: number) => Promise<ParityShot> }
        ).__parityDraw(name, at),
      [CASE.name, frame] as const,
    );

  /** The clip's box at `frame`, in blocks, one block in from each edge (an edge block holds both painters' rounding). */
  function boxAt(frame: number): { x0: number; x1: number; y0: number; y1: number } {
    const clip = CASE.timeline((m) => m).tracks[1].clips![0] as unknown as {
      transform: { scale: Animatable };
    };
    const s = sampleAnim(clip.transform.scale, frame, 1);
    const [bw, bh] = [s * W, s * H];
    return {
      x0: Math.ceil((W - bw) / 2) + 1,
      x1: Math.floor((W + bw) / 2) - 1,
      y0: Math.ceil((H - bh) / 2) + 1,
      y1: Math.floor((H + bh) / 2) - 1,
    };
  }

  /** The preview's blocks against the reference of `refFrame`, inside the box the clip has at `boxFrame`. */
  function inside(shot: ParityShot, refFrame: number, boxFrame: number) {
    const ref = decodePng(
      readFileSync(path.resolve(PARITY_DIR, referenceName(CASE.name, refFrame))),
    );
    expect([ref.w, ref.h, shot.w, shot.h]).toEqual([W, H, W, H]);
    const b = boxAt(boxFrame);
    let sum = 0;
    let far = 0;
    let n = 0;
    for (let y = b.y0; y < b.y1; y++)
      for (let x = b.x0; x < b.x1; x++) {
        const i = (y * W + x) * 3;
        const d = [0, 1, 2].map((c) => Math.abs(shot.blocks[i + c] - ref.rgb[i + c]));
        sum += (d[0] + d[1] + d[2]) / 3;
        if (Math.max(...d) > 64) far++;
        n++;
      }
    return { mean: sum / n, far: far / n, blocks: n };
  }

  for (const frame of CASE.frames)
    test(`at frame ${frame} the turn, the zoom and the fade are the export's`, async ({
      browserName,
    }) => {
      const shot = await draw(frame);
      expect(shot.errors, "what the preview reported").toEqual([]);
      expect(shot.renders, "the preview drew").toBeGreaterThan(0);
      const d = inside(shot, frame, frame);
      const told = `mean ${d.mean.toFixed(2)}, ${(d.far * 100).toFixed(1)} % of ${d.blocks} blocks over 64 apart (${browserName})`;
      console.log(`[turning-zoom] preview@${frame} inside the box: ${told}`);
      if (d.mean > TOLERANCE.mean || d.far > TOLERANCE.far)
        await test.info().attach(`turning-zoom@${frame}.preview.png`, {
          body: Buffer.from(shot.png.replace(/^data:image\/png;base64,/, ""), "base64"),
          contentType: "image/png",
        });
      expect(d.mean, told).toBeLessThanOrEqual(TOLERANCE.mean);
      expect(d.far, told).toBeLessThanOrEqual(TOLERANCE.far);
    });

  test("the comparison tells the moments apart: the preview at one frame is not the export at the other", async () => {
    const [first, last] = [CASE.frames[0], CASE.frames[CASE.frames.length - 1]];
    const shot = await draw(first);
    expect(shot.errors, "what the preview reported").toEqual([]);
    const d = inside(shot, last, first);
    console.log(
      `[turning-zoom] preview@${first} against the export@${last}: mean ${d.mean.toFixed(2)}, ${(d.far * 100).toFixed(1)} % far`,
    );
    expect(
      d.mean > TOLERANCE.mean || d.far > TOLERANCE.far,
      `mean ${d.mean.toFixed(2)}, ${(d.far * 100).toFixed(1)} % far`,
    ).toBe(true);
  });
});
