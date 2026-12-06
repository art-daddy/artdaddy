// The SVG drawer (src/media/svgDraw.ts, art-daddy/backlog#338) in the engines the app runs in: Chromium (the Windows
// web view) and WebKit (the macOS one). An SVG imports as the PNG drawn here, so this is where its picture is made: at
// its own size scaled to a long edge of 1024 to 4096 pixels, transparent where nothing is drawn, with nothing of the SVG
// run and nothing it names fetched. The Node lanes draw in the Chromium the app ships (src/media/svgPicture.smoke.e2e.ts);
// this is the check of the drawing in WebKit.
import { createServer, type Server } from "node:http";

import { expect, test, type Page } from "@playwright/test";

import {
  SVG_DRAW_BUDGET_MS,
  SVG_MAX_SLOWNESS,
  SVG_STEADY_MS,
  SVG_YARDSTICK_EDGE,
  SVG_YARDSTICK_MS,
} from "../../../src/media/svgPicture";
import { DESIGN_EFFECTS } from "../../../src/test/svgSamples";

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

// A few kilobytes of SVG made to keep the web view drawing (art-daddy/backlog#347): most held Chromium, WebKit or both
// for 10 s to minutes with the drawer as it was; the last are the heaviest it still takes. The drawer tells how much
// drawing a file comes to before any of it is drawn, and how long the drawing takes from small trials, so each now ends
// within the time: refused in words, or drawn smaller.
const box = (n: number, body: string) =>
  `<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink" width="${n}" height="${n}" viewBox="0 0 ${n} ${n}">${body}</svg>`;
const nest = (n: number, open: string, close: string, inner: string) => {
  let g = inner;
  for (let i = 0; i < n; i++) g = `${open}${g}${close}`;
  return g;
};
const CRAFTED: [string, () => string][] = [
  [
    "a morphology as wide as the picture",
    () =>
      box(
        4096,
        `<filter id="m"><feMorphology operator="dilate" radius="2000"/></filter><rect x="100" y="100" width="3896" height="3896" filter="url(#m)"/>`,
      ),
  ],
  [
    "noise of 255 octaves",
    () =>
      box(
        4096,
        `<filter id="n" x="0" y="0" width="100%" height="100%"><feTurbulence baseFrequency="0.05" numOctaves="255"/></filter><rect width="4096" height="4096" filter="url(#n)"/>`,
      ),
  ],
  [
    "the picture moved by noise",
    () =>
      box(
        4096,
        `<filter id="d" x="0" y="0" width="100%" height="100%"><feTurbulence baseFrequency="0.01" numOctaves="32" result="t"/><feDisplacementMap in="SourceGraphic" in2="t" scale="500"/></filter><rect width="4096" height="4096" fill="#09f" filter="url(#d)"/>`,
      ),
  ],
  [
    "five thousand shapes blurred over the whole picture",
    () =>
      box(
        4096,
        `<filter id="b" x="-1000%" y="-1000%" width="2100%" height="2100%"><feGaussianBlur stdDeviation="50"/></filter>${'<rect width="400" height="400" filter="url(#b)"/>'.repeat(5000)}`,
      ),
  ],
  [
    "a marker of a hundred shapes at fifty thousand corners",
    () =>
      box(
        4096,
        `<defs><marker id="m" markerWidth="200" markerHeight="200" markerUnits="userSpaceOnUse">${'<circle r="50" fill="red" opacity=".5"/>'.repeat(100)}</marker></defs><polyline points="${Array.from({ length: 50_000 }, (_, i) => `${(i * 7) % 4096},${(i * 13) % 4096}`).join(" ")}" fill="none" stroke="black" marker-mid="url(#m)"/>`,
      ),
  ],
  [
    "an effect that shows one drawn through another, twice over, twenty times",
    () => {
      let defs = `<g id="e20"><rect width="100" height="100" fill="red"/></g>`;
      for (let i = 19; i >= 0; i--)
        defs += `<filter id="f${i}" x="0" y="0" width="4096" height="4096" filterUnits="userSpaceOnUse"><feImage href="#e${i + 1}" result="a"/><feImage href="#e${i + 1}" x="50" result="b"/><feMerge><feMergeNode in="a"/><feMergeNode in="b"/></feMerge></filter><g id="e${i}"><rect width="4096" height="4096" filter="url(#f${i})"/></g>`;
      return box(4096, `<defs>${defs}</defs><use href="#e0"/>`);
    },
  ],
  [
    "a filter of 32 steps, each reading the one before twice",
    () =>
      box(
        512,
        `<filter id="c"><feFlood flood-color="red" result="r0"/>${Array.from({ length: 32 }, (_, i) => `<feMerge result="r${i + 1}"><feMergeNode in="r${i}"/><feMergeNode in="r${i}"/></feMerge>`).join("")}</filter><rect width="512" height="512" filter="url(#c)"/>`,
      ),
  ],
  [
    "see-through groups three thousand deep",
    () =>
      box(
        4096,
        nest(3000, `<g opacity=".999">`, "</g>", `<rect width="4096" height="4096" fill="red"/>`),
      ),
  ],
  [
    "masks two hundred deep",
    () => {
      let defs = `<mask id="k0"><rect width="4096" height="4096" fill="white"/></mask>`;
      for (let i = 1; i < 200; i++)
        defs += `<mask id="k${i}"><rect width="4096" height="4096" fill="white" mask="url(#k${i - 1})"/></mask>`;
      return box(4096, `<defs>${defs}</defs><rect width="4096" height="4096" mask="url(#k199)"/>`);
    },
  ],
  // What WebKit works out at full cost however small the picture is drawn: a heavy step, or a region far past the shape.
  [
    "noise of a hundred thousand octaves",
    () =>
      box(
        4096,
        `<filter id="n" x="0" y="0" width="100%" height="100%"><feTurbulence baseFrequency="0.05" numOctaves="100000"/></filter><rect width="4096" height="4096" filter="url(#n)"/>`,
      ),
  ],
  [
    "a kernel of a thousand by a thousand",
    () =>
      box(
        4096,
        `<filter id="c" x="0" y="0" width="100%" height="100%"><feTurbulence baseFrequency="0.05" result="t"/><feConvolveMatrix in="t" order="1000" kernelMatrix="${"1 ".repeat(1_000_000)}"/></filter><rect width="4096" height="4096" filter="url(#c)"/>`,
      ),
  ],
  [
    "noise over a region sixty-four times the picture",
    () =>
      box(
        1024,
        `<filter id="n" x="-3150%" y="-3150%" width="6400%" height="6400%"><feTurbulence baseFrequency="0.01" numOctaves="64"/></filter><rect width="1024" height="1024" filter="url(#n)"/>`,
      ),
  ],
  [
    "noise over a region sixty-four times a large picture",
    () =>
      box(
        4096,
        `<filter id="n" x="-3150%" y="-3150%" width="6400%" height="6400%"><feTurbulence baseFrequency="0.01" numOctaves="64"/></filter><rect width="4096" height="4096" filter="url(#n)"/>`,
      ),
  ],
  // Long chains of steps: past what may be drawn at once, refused; the most that may, judged by its trials.
  [
    "ninety blurs in a row",
    () =>
      box(
        4096,
        `<filter id="c" x="0" y="0" width="100%" height="100%"><feTurbulence baseFrequency="0.01"/>${'<feGaussianBlur stdDeviation="3"/>'.repeat(90)}</filter><rect width="4096" height="4096" filter="url(#c)"/>`,
      ),
  ],
  [
    "a thousand blurs in a row",
    () =>
      box(
        4096,
        `<filter id="c" x="0" y="0" width="100%" height="100%"><feTurbulence baseFrequency="0.01"/>${'<feGaussianBlur stdDeviation="3"/>'.repeat(1000)}</filter><rect width="4096" height="4096" filter="url(#c)"/>`,
      ),
  ],
  [
    "sixteen blurs in a row, the most one filter may take",
    () =>
      box(
        4096,
        `<filter id="c" x="0" y="0" width="100%" height="100%"><feTurbulence baseFrequency="0.01"/>${'<feGaussianBlur stdDeviation="3"/>'.repeat(16)}</filter><rect width="4096" height="4096" filter="url(#c)"/>`,
      ),
  ],
  [
    "three hundred colour steps in a row",
    () =>
      box(
        4096,
        `<filter id="c" x="0" y="0" width="100%" height="100%"><feTurbulence baseFrequency="0.01"/>${'<feColorMatrix type="saturate" values="0.99"/>'.repeat(300)}</filter><rect width="4096" height="4096" filter="url(#c)"/>`,
      ),
  ],
];

test.describe("an SVG made to keep the web view drawing", () => {
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
  });

  for (const [what, make] of CRAFTED)
    test(`ends within the time, refused in words or drawn smaller: ${what}`, async ({
      page,
      browserName,
    }) => {
      test.setTimeout(120_000);
      const r = await drawWatched(page, make());
      // 12 s on the PC the times were set on; on a host the drawer reads as slower, the more it gives the picture there.
      expect(r.ms, JSON.stringify(r)).toBeLessThan(12_000 + moreThanOnThePc(r, browserName));
      if (r.why !== undefined) expect(r.why).toMatch(REFUSED_SLOW);
      else expect(r.edge).toBeGreaterThanOrEqual(1024);
      expect(r.held, JSON.stringify(r.beats)).toEqual([]);
    });

  // The other side: what design tools write, effects and all, comes out exactly as the browser draws it whole.
  test("effects as design tools write them come out exactly as the browser draws them whole, byte for byte", async ({
    page,
  }) => {
    for (const [what, svg] of DESIGN_EFFECTS)
      expect.soft(await drawnWhole(page, svg), what).toBe("same");
  });

  // art-daddy/artdaddy#131 (QA): Chromium keeps what a filter fed by noise made, for the picture and the way it was drawn,
  // and hands it back when the picture is drawn that way again. The second look drew a trial of half a second again and
  // again, a millisecond each, and took that for its time: sixteen blurs were drawn whole 8 s after the computer was read,
  // where 5 s was given. Sixteen dilations over noise are refused by the first look on any computer, so their second
  // look draws its trials again here. The first look draws its trials as it always did, the first one twice, the second
  // time warm (and so, in Chromium, perhaps kept): only the second look's drawings are judged.
  test("times every trial its second look draws again as a drawing, never as a picture the browser kept", async ({
    page,
    browserName,
  }) => {
    test.skip(
      browserName !== "chromium",
      "WebKit draws every trial of a filtered picture from an image of its own (media/svgDraw.ts drawsKeptWhole)",
    );
    test.setTimeout(120_000);
    const r = await drawTimed(page, KEPT);
    test.info().annotations.push({
      type: "drawings",
      description: JSON.stringify({ sizes: r.sizes, firstLook: r.looked }),
    });
    expect(r.yardsticks, "the second look ran").toBeGreaterThan(0);
    let again = 0;
    for (const [size, ms] of Object.entries(r.sizes)) {
      // A drawing of 20 ms or more, drawn again by the second look: no drawing of it there a tenth as long.
      const second = ms.slice(Math.max(1, r.looked[size] ?? 0));
      if (!second.length || ms[0] < 20) continue;
      again += second.length;
      expect(
        Math.min(...second),
        `${size}: ${ms.length} drawings, ${ms.slice(0, 8).join(", ")} ms ...`,
      ).toBeGreaterThan(ms[0] / 10);
    }
    expect(again, JSON.stringify(r.sizes)).toBeGreaterThan(0);
  });
});

/** Sixteen dilations over noise, 1,024 pixels: a filter Chromium keeps what it made of (it is fed by noise, not by the
 *  shapes drawn), heavy enough that its first trials refuse it on any computer. */
const KEPT = box(
  1024,
  `<filter id="m" x="0" y="0" width="100%" height="100%"><feTurbulence baseFrequency="0.02"/>${'<feMorphology operator="dilate" radius="100"/>'.repeat(16)}</filter><rect width="1024" height="1024" filter="url(#m)"/>`,
);

/** What drawTimed saw: every drawing of the picture the drawer timed, by its size (canvas width x height), in the order
 *  drawn, each in ms from drawImage to the pixel read back; how many of each size the first look drew (those before the
 *  first drawing of the yardstick); and how many drawings were of the yardstick. */
interface Timed {
  sizes: Record<string, number[]>;
  looked: Record<string, number>;
  yardsticks: number;
}

/** Draw `svg` with the app's drawer, timing each drawing it times itself as it does (media/svgDraw.ts timeDrawing): from
 *  drawImage to the one pixel it reads back. A drawing of the yardstick (media/svgPicture.ts SVG_YARDSTICK) is told by its
 *  size, which the picture here does not have. */
function drawTimed(page: Page, svg: string): Promise<Timed> {
  return page.evaluate(
    async ({ text, yard }) => {
      const m = await import("/src/media/svgDraw.ts");
      const proto = CanvasRenderingContext2D.prototype;
      const drawImage = proto.drawImage;
      const getImageData = proto.getImageData;
      const open: { key: string; started: number }[] = [];
      const sizes: Record<string, number[]> = {};
      const looked: Record<string, number> = {};
      let yardsticks = 0;
      proto.drawImage = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
        const img = args[0] as HTMLImageElement;
        if (img.naturalWidth === yard && img.naturalHeight === yard) yardsticks++;
        else
          open.push({
            key: `${this.canvas.width}x${this.canvas.height}`,
            started: performance.now(),
          });
        return (drawImage as (...a: unknown[]) => void).apply(this, args);
      } as typeof drawImage;
      proto.getImageData = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
        const read = (getImageData as (...a: unknown[]) => ImageData).apply(this, args);
        const d = open.pop();
        if (d) {
          (sizes[d.key] ??= []).push(Math.round((performance.now() - d.started) * 100) / 100);
          if (!yardsticks) looked[d.key] = (looked[d.key] ?? 0) + 1;
        }
        return read;
      } as typeof getImageData;
      try {
        await m.drawSvg(text);
        return { sizes, looked, yardsticks };
      } finally {
        proto.drawImage = drawImage;
        proto.getImageData = getImageData;
      }
    },
    { text: svg, yard: SVG_YARDSTICK_EDGE },
  );
}

/** The words a picture refused for its time is given: too long to draw, or this computer drawing too slowly right now. */
const REFUSED_SLOW = /would take too long to draw|drawing too slowly/;

/** What drawWatched saw: how long the drawer took, why it refused or the long edge it drew at; for each of its drawings
 *  after the first, how many beats of the page came between it and the one before; those it made back to back, with no
 *  beat between (`held`, their places); how many drew the yardstick, and how long one took on average (from drawImage to
 *  the pixel read back, as the drawer times it), or null when none did. */
interface Watched {
  ms: number;
  why?: string;
  edge?: number;
  beats: number[];
  held: number[];
  yardsticks: number;
  yardMs: number | null;
}

/** How much longer than on the PC the times were set on the drawer gives a picture here, by its own reading of this host
 *  (media/svgPicture.ts planDrawing): its second look's trials and the drawing get SVG_DRAW_BUDGET_MS times the slowness
 *  it read, up to SVG_MAX_SLOWNESS, where that PC gets SVG_DRAW_BUDGET_MS. */
function moreThanOnThePc(r: Watched, browserName: string): number {
  if (r.yardMs === null) return 0;
  const read = r.yardMs / SVG_YARDSTICK_MS[browserName === "webkit" ? "webkit" : "chromium"];
  return SVG_DRAW_BUDGET_MS * (Math.min(SVG_MAX_SLOWNESS, Math.max(1, read)) - 1);
}

/** Draw `svg` with the app's drawer, timed, while the page beats: a message it posts itself over and over, which waits
 *  its turn as a click or a paint does, so a beat between two drawings says the web view was let go between them. Each
 *  drawing is a drawImage onto a canvas; one of the yardstick (media/svgPicture.ts SVG_YARDSTICK) is told by its size,
 *  which no picture here has. */
function drawWatched(page: Page, svg: string): Promise<Watched> {
  return page.evaluate(
    async ({ text, yard }) => {
      const m = await import("/src/media/svgDraw.ts");
      let beats = 0;
      let beating = true;
      const heart = new MessageChannel();
      heart.port1.onmessage = () => {
        beats++;
        if (beating) heart.port2.postMessage(null);
      };
      heart.port2.postMessage(null);
      const proto = CanvasRenderingContext2D.prototype;
      const drawImage = proto.drawImage;
      const getImageData = proto.getImageData;
      const at: number[] = [];
      let yardsticks = 0;
      let yardStarted: number | null = null;
      let yardSum = 0;
      let yardTimed = 0;
      proto.drawImage = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
        const img = args[0] as HTMLImageElement;
        if (img.naturalWidth === yard && img.naturalHeight === yard) {
          yardsticks++;
          yardStarted = performance.now();
        } else yardStarted = null;
        at.push(beats);
        return (drawImage as (...a: unknown[]) => void).apply(this, args);
      } as typeof drawImage;
      proto.getImageData = function (this: CanvasRenderingContext2D, ...args: unknown[]) {
        const read = (getImageData as (...a: unknown[]) => ImageData).apply(this, args);
        if (yardStarted !== null) {
          yardSum += performance.now() - yardStarted;
          yardTimed++;
          yardStarted = null;
        }
        return read;
      } as typeof getImageData;
      const started = performance.now();
      try {
        const drawn = await m.drawSvg(text);
        const ms = performance.now() - started;
        const between = at.slice(1).map((b, i) => b - at[i]);
        const held = between.flatMap((b, i) => (b < 1 ? [i + 1] : []));
        const yardMs = yardTimed ? yardSum / yardTimed : null;
        return "why" in drawn
          ? { ms, why: drawn.why, beats: between, held, yardsticks, yardMs }
          : {
              ms,
              edge: Math.max(drawn.width, drawn.height),
              beats: between,
              held,
              yardsticks,
              yardMs,
            };
      } finally {
        proto.drawImage = drawImage;
        proto.getImageData = getImageData;
        beating = false;
        heart.port1.close();
      }
    },
    { text: svg, yard: SVG_YARDSTICK_EDGE },
  );
}

/** "same" when the app's drawer draws `svg` at its own size, byte for byte as the browser draws it whole; else what
 *  happened instead. */
function drawnWhole(page: Page, svg: string): Promise<string> {
  return page.evaluate(async (text) => {
    const m = await import("/src/media/svgDraw.ts");
    const p = m.prepareSvg(text);
    if ("why" in p) return `refused: ${p.why}`;
    const drawn = await m.drawSvg(text);
    if ("why" in drawn) return `refused: ${drawn.why}`;
    if (drawn.width !== p.width || drawn.height !== p.height)
      return `drawn at ${drawn.width}x${drawn.height}, not ${p.width}x${p.height}`;
    const whole = await m.rasterizeSvg(p);
    if (drawn.png.length !== whole.length) return `${drawn.png.length} bytes, not ${whole.length}`;
    for (let i = 0; i < whole.length; i++)
      if (drawn.png[i] !== whole[i]) return `byte ${i} differs`;
    return "same";
  }, svg);
}

// The slowest computer ArtDaddy is made for, made on purpose (art-daddy/backlog#423). On 4 and 5 Dec GitHub's macOS 15
// runner refused all five design samples above as "too long to draw", three times running, while the whole test drew
// them in a few seconds: a slow, busy computer whose web view stops now and then for a tenth of a second or more, so a
// trial of a few milliseconds that one stop falls in reads as a drawing a hundred times longer. Chromium makes such a
// computer of any PC through the DevTools protocol: slowed twelve times over, it runs the page in bursts and stops it
// 0.1 to 0.65 s at a time, and the lab PC (a Ryzen 7 PRO 7840U laptop) then draws these samples 8 to 20 times more
// slowly. A host that already draws more slowly than the lab PC is slowed less, by the test's own yardstick, so every
// host plays about the same computer. Only Chromium can be slowed so: WebKit runs the checks above at its own speed.
const SLOWED = 12;
/** On the slowest computer, the most the drawer takes: the 12 s the unslowed run above allows for everything (reading the
 *  file, the first trials, the drawing, the PNG), and what the second look adds on a computer four times slower than the
 *  lab PC: reading how slow it is (at most four times SVG_STEADY_MS of drawing) and its trials and the drawing together
 *  (SVG_DRAW_BUDGET_MS times SVG_MAX_SLOWNESS, 20 s; media/svgPicture.ts planDrawing). */
const SLOWEST_MS = 12_000 + 4 * SVG_STEADY_MS + SVG_DRAW_BUDGET_MS * SVG_MAX_SLOWNESS;

/** How many times more slowly than the lab PC this host draws right now, as the test itself measures it (not the drawer
 *  it checks): a plain drawing of 48 shaded circles, 256 pixels square, takes 1.5 ms there in Playwright's Chromium
 *  (1.46 to 1.60 ms, 6 Dec 2026, with nothing else of ours running; the 3.4 ms of 5 Dec was taken at an hour the PC was
 *  short of memory, which read a host twice as slow as the lab PC as no slower, and slowed it twelve times over). */
function hostSlowness(page: Page): Promise<number> {
  return page.evaluate(async () => {
    const circles = Array.from(
      { length: 48 },
      (_, i) =>
        `<circle cx="${20 + (i % 8) * 31}" cy="${20 + Math.floor(i / 8) * 43}" r="28" fill="url(#g)" fill-opacity=".6" stroke="#123" stroke-width="3"/>`,
    ).join("");
    const svg =
      `<svg xmlns="http://www.w3.org/2000/svg" width="256" height="256"><defs><linearGradient id="g" x2="1" y2="1">` +
      `<stop offset="0" stop-color="#3a8"/><stop offset="1" stop-color="#e74"/></linearGradient></defs>` +
      `<g opacity=".9">${circles}</g></svg>`;
    const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
    try {
      const img = new Image();
      img.src = url;
      await img.decode();
      const started = performance.now();
      let sum = 0;
      let runs = 0;
      do {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 256;
        const g = canvas.getContext("2d")!;
        const t = performance.now();
        g.drawImage(img, 0, 0);
        g.getImageData(0, 0, 1, 1);
        sum += performance.now() - t;
        runs++;
        canvas.width = 0;
      } while (performance.now() - started < 250);
      return sum / runs / 1.5;
    } finally {
      URL.revokeObjectURL(url);
    }
  });
}

test.describe("on a computer as slow and busy as the slowest ArtDaddy is made for (Chromium slowed down)", () => {
  test.skip(
    ({ browserName }) => browserName !== "chromium",
    "only Chromium's CPU can be slowed down",
  );
  test.beforeEach(async ({ page }) => {
    await page.goto("/");
    const host = await hostSlowness(page);
    const rate = Math.max(2, Math.min(SLOWED, Math.round(SLOWED / Math.max(1, host))));
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Emulation.setCPUThrottlingRate", { rate });
    test.info().annotations.push({
      type: "slowed",
      description: `host ${host.toFixed(2)} times the lab PC, CPU slowed ${rate} times`,
    });
  });

  test("effects as design tools write them are drawn all the same, byte for byte", async ({
    page,
  }) => {
    test.setTimeout(300_000);
    for (const [what, svg] of DESIGN_EFFECTS)
      expect.soft(await drawnWhole(page, svg), what).toBe("same");
  });

  for (const [what, make] of CRAFTED)
    test(`ends within the time such a computer is given, refused in words or drawn smaller: ${what}`, async ({
      page,
    }) => {
      test.setTimeout(240_000);
      const r = await drawWatched(page, make());
      expect(r.ms, JSON.stringify(r)).toBeLessThan(SLOWEST_MS);
      if (r.why !== undefined) expect(r.why).toMatch(REFUSED_SLOW);
      else expect(r.edge).toBeGreaterThanOrEqual(1024);
      expect(r.held, JSON.stringify(r.beats)).toEqual([]);
    });

  // art-daddy/artdaddy#131: Chromium drew the second look's trials one after another without letting the page run in
  // between, 31 s on a computer four times slower. A morphology as wide as the picture is refused by the first look on
  // any computer, so its second look runs here.
  test("lets the page run between every two drawings, the second look's included", async ({
    page,
  }) => {
    test.setTimeout(240_000);
    const r = await drawWatched(page, CRAFTED[0][1]());
    test.info().annotations.push({ type: "watched", description: JSON.stringify(r) });
    expect(r.yardsticks).toBeGreaterThan(0);
    expect(r.beats.length).toBeGreaterThan(r.yardsticks);
    expect(r.held, JSON.stringify(r.beats)).toEqual([]);
  });
});
