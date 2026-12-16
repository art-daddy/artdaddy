// Kinds of real SVG, and hostile ones, drawn by the app's own drawer (src/media/svgDraw.ts, art-daddy/backlog#338) in
// the engines the app runs in: Chromium (the Windows web view) and WebKit (the macOS one, which CI runs on macOS too).
// The files are the real-app lane's, written by hand (../../desktop/media-library/svgFiles.mjs); each says the size its
// picture must be drawn at and pixels known from its own shapes. A hostile file is refused in words or drawn without
// running or fetching anything: a web server here counts every request, and must be asked for none.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";
import path from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { judgeDrawn, writeHostile, writeKinds } from "../../desktop/media-library/svgFiles.mjs";

interface Spec {
  file: string;
  what: string;
  refused?: RegExp;
  drawn?: object;
  refusedOrWhole?: boolean;
}

let server: Server;
let dir = "";
let kinds: Record<string, Spec> = {};
let hostile: Record<string, Spec> = {};
/** Every request the web server the hostile files link to was asked for. */
const hits: string[] = [];

test.beforeAll(async ({ browser }) => {
  server = createServer((req, res) => {
    hits.push(`${req.method} ${req.url}`);
    res.writeHead(200, { "content-type": "image/png", "access-control-allow-origin": "*" });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const at = server.address();
  const port = typeof at === "object" && at ? at.port : 0;
  dir = mkdtempSync(path.join(os.tmpdir(), "svg-kinds-"));
  // The photo inside one drawing (a JPEG, yellow left, purple right) and the picture a file: link names (magenta),
  // made by the browser: the browser lane's machines have no ffmpeg.
  const page = await browser.newPage();
  const made = await page.evaluate(() => {
    const c = document.createElement("canvas");
    const g = c.getContext("2d")!;
    c.width = 200;
    c.height = 150;
    g.fillStyle = "#ffd000";
    g.fillRect(0, 0, 100, 150);
    g.fillStyle = "#7020a0";
    g.fillRect(100, 0, 100, 150);
    const jpeg = c.toDataURL("image/jpeg", 0.95).split(",")[1];
    c.width = 64;
    c.height = 64;
    g.fillStyle = "#ff00ff";
    g.fillRect(0, 0, 64, 64);
    return { jpeg, png: c.toDataURL("image/png").split(",")[1] };
  });
  await page.close();
  const secret = path.join(dir, "secret.png");
  writeFileSync(secret, Buffer.from(made.png, "base64"));
  kinds = writeKinds(path.join(dir, "kinds"), { jpeg: Buffer.from(made.jpeg, "base64") });
  hostile = writeHostile(path.join(dir, "hostile"), { port, secret, big17: false });
});

test.afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
  rmSync(dir, { recursive: true, force: true });
});

type Drawn = { why: string } | { width: number; height: number; colorType: number; rgba: string };

/** Draw `svg` with the app's drawer in the page and read back every pixel of the PNG it made (and its colour type). */
function draw(page: Page, svg: string): Promise<Drawn> {
  return page.evaluate(async (text) => {
    const m = await import("/src/media/svgDraw.ts");
    const drawn = await m.drawSvg(text);
    if ("why" in drawn) return { why: drawn.why };
    const bmp = await createImageBitmap(new Blob([drawn.png], { type: "image/png" }));
    const c = document.createElement("canvas");
    c.width = bmp.width;
    c.height = bmp.height;
    const g = c.getContext("2d")!;
    g.drawImage(bmp, 0, 0);
    const data = g.getImageData(0, 0, bmp.width, bmp.height).data;
    let bin = "";
    for (let i = 0; i < data.length; i += 0x8000)
      bin += String.fromCharCode(...data.subarray(i, i + 0x8000));
    // A PNG's colour type is byte 25 (in IHDR, after the width, the height and the bit depth): 6 is RGBA.
    return { width: bmp.width, height: bmp.height, colorType: drawn.png[25], rgba: btoa(bin) };
  }, svg) as Promise<Drawn>;
}

/** The drawn picture as the judge of the real-app lane reads one. */
function picOf(d: { width: number; height: number; colorType: number; rgba: string }) {
  const data = Buffer.from(d.rgba, "base64");
  return {
    width: d.width,
    height: d.height,
    pixFmt: d.colorType === 6 ? "rgba" : `colour type ${d.colorType}`,
    data,
    at: (x: number, y: number) => {
      const i = (y * d.width + x) * 4;
      return [data[i], data[i + 1], data[i + 2], data[i + 3]];
    },
  };
}

test.describe("kinds of real SVG, and hostile ones, through the app's drawer", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
  });

  test("each kind is drawn at its size, clear where it is clear and in its own colours where it is drawn", async ({
    page,
  }) => {
    for (const [name, spec] of Object.entries(kinds)) {
      if (!name.endsWith(".svg")) continue;
      const d = await draw(page, readFileSync(spec.file, "utf8"));
      expect.soft("why" in d ? d.why : null, `${name} (${spec.what}) is drawn`).toBeNull();
      if ("why" in d) continue;
      for (const c of judgeDrawn(picOf(d), spec))
        expect.soft(c.ok, `${name} (${spec.what}): ${c.label} (got ${c.detail})`).toBe(true);
    }
  });

  // How long a drawing will take is told from small trial drawings first (art-daddy/backlog#347): an ordinary one comes
  // out exactly as the browser draws it whole, at the same size, byte for byte.
  test("each kind comes out exactly as the browser draws it whole, byte for byte", async ({
    page,
  }) => {
    for (const [name, spec] of Object.entries(kinds)) {
      if (!name.endsWith(".svg")) continue;
      const same = await page.evaluate(
        async (text) => {
          const m = await import("/src/media/svgDraw.ts");
          const p = m.prepareSvg(text);
          if ("why" in p) return `refused: ${p.why}`;
          const drawn = await m.drawSvg(text);
          if ("why" in drawn) return `refused: ${drawn.why}`;
          if (drawn.width !== p.width || drawn.height !== p.height)
            return `drawn at ${drawn.width}x${drawn.height}, not ${p.width}x${p.height}`;
          const whole = await m.rasterizeSvg(p);
          if (drawn.png.length !== whole.length)
            return `${drawn.png.length} bytes, not ${whole.length}`;
          for (let i = 0; i < whole.length; i++)
            if (drawn.png[i] !== whole[i]) return `byte ${i} differs`;
          return "same";
        },
        readFileSync(spec.file, "utf8"),
      );
      expect.soft(same, `${name} (${spec.what})`).toBe("same");
    }
  });

  test("each hostile one is refused in words, or drawn without running or fetching anything", async ({
    page,
  }) => {
    hits.length = 0;
    for (const [name, spec] of Object.entries(hostile)) {
      const d = await draw(page, readFileSync(spec.file, "utf8"));
      if (spec.refused) {
        expect
          .soft(
            "why" in d ? d.why : `drawn ${JSON.stringify(Object.keys(d))}`,
            `${name} (${spec.what})`,
          )
          .toMatch(spec.refused);
        continue;
      }
      expect.soft("why" in d ? d.why : null, `${name} (${spec.what}) is drawn`).toBeNull();
      if (!("why" in d))
        for (const c of judgeDrawn(picOf(d), spec.drawn ?? {}))
          expect.soft(c.ok, `${name} (${spec.what}): ${c.label} (got ${c.detail})`).toBe(true);
    }
    expect(
      await page.evaluate(
        () => typeof (window as unknown as { ranSvgScript?: unknown }).ranSvgScript,
      ),
    ).toBe("undefined");
    // Give anything asked for in the background time to arrive before counting.
    await page.waitForTimeout(500);
    expect(hits, "the web server the files link to was asked for nothing").toEqual([]);
  });
});
