// The SVG drawer (src/media/svgDraw.ts, art-daddy/backlog#338) in the engines the app runs in: Chromium (the Windows
// web view) and WebKit (the macOS one). An SVG imports as the PNG drawn here, so this is where its picture is made: at
// its own size scaled to a long edge of 1024 to 4096 pixels, transparent where nothing is drawn, with nothing of the SVG
// run and nothing it names fetched. The Node lanes draw in the Chromium the app ships (src/media/svgPicture.smoke.e2e.ts);
// this is the check of the drawing in WebKit.
import { createServer, type Server } from "node:http";

import { expect, test, type Page } from "@playwright/test";

let server: Server;
let base = "";
/** Every request this file's own web server was asked for: anything an SVG fetched. */
const hits: string[] = [];

test.beforeAll(async () => {
  server = createServer((req, res) => {
    hits.push(req.url ?? "");
    res.writeHead(200, { "content-type": "image/png", "access-control-allow-origin": "*" });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const at = server.address();
  base = `http://127.0.0.1:${typeof at === "object" && at ? at.port : 0}`;
});
test.afterAll(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const NS = 'xmlns="http://www.w3.org/2000/svg"';
/** 200 x 100: its left half red, its right half nothing at all. */
const HALF = `<svg ${NS} width="200" height="100" viewBox="0 0 200 100"><rect width="100" height="100" fill="#ff0000"/></svg>`;

/** An SVG that tries every way out there is: its own script and handler, a stylesheet, a font, a DTD, pictures and
 *  shapes from a web address and from a file on this computer. What it draws itself is a blue left half. */
const hostile = (foreign: boolean): string =>
  `<?xml version="1.0"?>\n<?xml-stylesheet href="${base}/pi.css" type="text/css"?>\n` +
  `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "${base}/svg11.dtd">\n` +
  `<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink" width="200" height="100" viewBox="0 0 200 100" ` +
  `onload="window.top.__svgRan = 'onload'; fetch('${base}/onload')">` +
  `<style>@import url(${base}/import.css); @font-face { font-family: Far; src: url(${base}/font.woff); } ` +
  `text { font-family: Far; }</style>` +
  `<script>window.top.__svgRan = 'script'; fetch('${base}/script');</script>` +
  `<rect width="100" height="100" fill="#0000ff"/>` +
  `<text x="10" y="90" fill="#0000ff">ok</text>` +
  `<image href="${base}/web.png" x="100" y="0" width="50" height="50"/>` +
  `<image xlink:href="file:///C:/Windows/win.ini" x="150" y="0" width="50" height="50"/>` +
  `<use href="${base}/shapes.svg#a" x="100" y="50"/>` +
  `<filter id="f"><feImage href="${base}/fe.png"/></filter>` +
  `<rect x="150" y="50" width="50" height="50" fill="none" filter="url(#f)"/>` +
  (foreign
    ? `<foreignObject x="100" y="50" width="50" height="50"><div xmlns="http://www.w3.org/1999/xhtml">` +
      `<img src="${base}/fo.png"/><iframe src="${base}/frame"></iframe></div></foreignObject>`
    : "") +
  `</svg>`;

/** Points to read back, as fractions of the picture: the middle of its left half, and the four quarters of its right. */
const POINTS: [number, number][] = [
  [0.25, 0.5],
  [0.62, 0.25],
  [0.87, 0.25],
  [0.62, 0.75],
  [0.87, 0.75],
];

type Drawn =
  { why: string } | { width: number; height: number; png: [number, number]; px: number[][] };

/** Draw `svg` with the app's drawer in the page (`raw`: the browser's image sandbox alone, nothing taken out first),
 *  then read back the PNG it made: its size, and the colour and alpha at each point. */
function draw(page: Page, svg: string, raw = false): Promise<Drawn> {
  return page.evaluate(
    async ({ svg, raw, points }) => {
      const m = await import("/src/media/svgDraw.ts");
      const drawn = raw
        ? {
            png: await m.rasterizeSvg({ markup: svg, width: 400, height: 200 }),
            width: 400,
            height: 200,
          }
        : await m.drawSvg(svg);
      if ("why" in drawn) return { why: drawn.why };
      const bmp = await createImageBitmap(new Blob([drawn.png], { type: "image/png" }));
      const canvas = document.createElement("canvas");
      canvas.width = bmp.width;
      canvas.height = bmp.height;
      const g = canvas.getContext("2d")!;
      g.drawImage(bmp, 0, 0);
      const px = points.map(([fx, fy]) =>
        Array.from(
          g.getImageData(Math.floor(fx * bmp.width), Math.floor(fy * bmp.height), 1, 1).data,
        ),
      );
      return { width: drawn.width, height: drawn.height, png: [bmp.width, bmp.height], px };
    },
    { svg, raw, points: POINTS },
  ) as Promise<Drawn>;
}

/** What a script in the SVG would have set, had it run. */
const ran = (page: Page) =>
  page.evaluate(() => (globalThis as Record<string, unknown>).__svgRan ?? null);

test.describe("an SVG drawn into the PNG every consumer reads", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    hits.length = 0;
  });

  test("is drawn at its own size scaled to a 1024 long edge, transparent where nothing is drawn", async ({
    page,
  }) => {
    const r = await draw(page, HALF);
    expect(r).toMatchObject({ width: 1024, height: 512, png: [1024, 512] });
    if ("why" in r) return;
    expect(r.px[0]).toEqual([255, 0, 0, 255]);
    for (const p of r.px.slice(1)) expect(p[3], JSON.stringify(p)).toBe(0);
  });

  test("runs no script of the SVG and fetches nothing it names, and draws only what it draws itself", async ({
    page,
  }) => {
    const r = await draw(page, hostile(true));
    expect("why" in r ? r.why : "").toBe("");
    if ("why" in r) return;
    expect(r.px[0]).toEqual([0, 0, 255, 255]);
    // Nothing from outside on the right: no picture, no shape, no broken-picture icon.
    for (const p of r.px.slice(1)) expect(p[3], JSON.stringify(p)).toBe(0);
    await page.waitForTimeout(500); // anything it set going would have gone by now
    expect(hits).toEqual([]);
    expect(await ran(page)).toBeNull();
  });

  test("even with nothing taken out first, the browser's image sandbox runs no script and fetches nothing", async ({
    page,
  }) => {
    // A <foreignObject> would taint the canvas and leave nothing to read back, so this one has none.
    const r = await draw(page, hostile(false), true);
    expect("why" in r ? r.why : "").toBe("");
    await page.waitForTimeout(500);
    expect(hits).toEqual([]);
    expect(await ran(page)).toBeNull();
  });

  test("is refused with words when it is damaged or would take too long to draw, by this engine's own parser", async ({
    page,
  }) => {
    expect(await draw(page, `<svg ${NS}><g><rect/></svg>`)).toEqual({
      why:
        "it is damaged or is not really an SVG picture. Use a complete copy, or save it again from the app that " +
        "made it",
    });
    let levels = `<g id="l0"><rect width="1" height="1"/></g>`;
    for (let i = 1; i < 12; i++)
      levels += `<g id="l${i}">${`<use href="#l${i - 1}"/>`.repeat(8)}</g>`;
    expect(
      await draw(
        page,
        `<svg ${NS} width="9" height="9"><defs>${levels}</defs><use href="#l11"/></svg>`,
      ),
    ).toEqual({
      why: "its shapes repeat one another so many times that it would take too long to draw",
    });
  });

  test("is refused with words, never drawn unchecked, when another SVG or a style sheet is hidden inside it", async ({
    page,
  }) => {
    const red = encodeURIComponent(
      `<svg ${NS} width="10" height="10"><rect width="10" height="10" fill="red"/></svg>`,
    );
    const sheet = Buffer.from(`rect { mask-image: url("data:image/svg+xml,${red}") }`).toString(
      "base64",
    );
    // Each was measured drawing the SVG inside, unchecked, in the browser's image sandbox alone.
    for (const inner of [
      `<image href="data:image/s&#10;vg+xml,${red}" width="200" height="100"/>`, // WebKit drops the line break
      `<image href="data: image/svg+xml,${red}" width="200" height="100"/>`, // both drop the space
      `<style>rect { mask-image: url("data:image\\2f svg\\2b xml,${red}") }</style><rect width="200" height="100"/>`, // Chromium reads the escapes
      `<style>@import url("data:text/css;base64,${sheet}");</style><rect width="200" height="100"/>`,
      `<rect width="200" height="100" filter="url(data:application/xml,${red}#f)"/>`,
    ])
      expect(await draw(page, `<svg ${NS} width="200" height="100">${inner}</svg>`), inner).toEqual(
        {
          why: "it has another SVG picture or a style sheet written inside it, which ArtDaddy does not draw",
        },
      );
  });
});
