// An SVG is a picture everywhere (art-daddy/backlog#338). It is drawn by the app's own drawer (media/svgDraw.ts) in a
// real browser, the Chromium the app ships (src/test/svgBrowser.ts), and every consumer reads the PNG it made, through
// the shipped ffmpeg. Each is judged by what it PRODUCES: the PNG on disk, the preview's stand-in and poster, the
// exported file's pixels over a layer below, the bytes a generate_image request would carry (stopped before the paid
// call). And what drawing an SVG must never do: run its script, or fetch a file or a web address.
//
//   npx vitest run --config vitest.smoke.config.ts src/media/svgPicture.smoke.e2e.ts
//
// Needs src-tauri/binaries (ffmpeg) and src-tauri/resources (the browser: npm run bundle:browser). Outside CI a missing
// browser skips these; under CI it fails them.
import { existsSync, promises as fsp } from "node:fs";
import { createServer, type Server } from "node:http";
import os from "node:os";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../api/ai", async (orig) => ({
  ...(await orig<typeof import("../api/ai")>()),
  callAiProxy: vi.fn(),
}));
// generate_image hands its paid call to a background job; here the job runs it at once, and the call stops at the
// request the app would send.
vi.mock("../tools/genJobs", async (orig) => ({
  ...(await orig<typeof import("../tools/genJobs")>()),
  submitGeneration: vi.fn(async (spec: { run: (order: unknown) => Promise<unknown> }) => {
    await spec
      .run({ orderId: "0123456789abcdef0123456789abcdef", orderAccepted: () => undefined })
      .catch(() => undefined);
    return { media_refs: [] };
  }),
}));

import { callAiProxy } from "../api/ai";
import { processImportedMedia } from "../preview/mediaProxy";
import { imageProxyRel, posterRel } from "../preview/proxyPaths";
import { resolvePreviewUrl, setAssetAccessGrant, setAssetUrlConverter } from "../preview/resolve";
import { flatPng } from "../test/heifFixtures";
import { decodePng } from "../test/png";
import { differs, dims, fmt, meanColour } from "../test/pictureChecks";
import { svgBrowser, type SvgBrowser } from "../test/svgBrowser";
import {
  installE2EDocuments,
  libRef,
  mkCtx,
  nodeFs,
  nodeRunner,
  openE2EDoc,
  resetE2EDocuments,
} from "../tools/__e2e";
import type { ClientToolContext } from "../tools/context";
import { registerGenerationTools } from "../tools/generation";
import { importMediaTool, registerLibraryClip } from "../tools/import";
import { inspectMediaTool } from "../tools/inspect";
import { writeLibraryCatalog } from "../tools/libraryCatalog";
import { ClientToolRegistry } from "../tools/registry";
import { joinPath } from "../tools/store";
import { ensureTimeline } from "../timeline/engine";
import { whenExportEnds } from "../timeline/exportQueue";
import { addTrackTool, setCanvasTool } from "../timeline/ops";
import { addClipsTool } from "../timeline/placement";
import { exportTimelineTool } from "../timeline/render";
import { setSvgDrawer } from "./stillPicture";
import { SVG_MAX_BYTES } from "./svgPicture";

type Rec = Record<string, unknown>;

const ROOT = joinPath(os.tmpdir(), `artdaddy-svg-${Date.now()}`);
const NS = 'xmlns="http://www.w3.org/2000/svg"';
/** 200 x 100: its left half red, its right half nothing at all. */
const HALF = `<svg ${NS} width="200" height="100" viewBox="0 0 200 100"><rect width="100" height="100" fill="#ff0000"/></svg>`;

let browser: SvgBrowser | null = null;
/** Every request a test's own web server was asked for. */
const hits: string[] = [];
let server: Server;
let base = "";

beforeAll(async () => {
  installE2EDocuments();
  browser = await svgBrowser();
  if (browser) setSvgDrawer(browser.drawer);
  // The preview's URLs, as paths: Node has no asset protocol.
  setAssetUrlConverter((p) => p);
  setAssetAccessGrant(async () => undefined);
  server = createServer((req, res) => {
    hits.push(req.url ?? "");
    res.writeHead(200, { "content-type": "image/png", "access-control-allow-origin": "*" });
    res.end();
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const at = server.address();
  base = `http://127.0.0.1:${typeof at === "object" && at ? at.port : 0}`;
}, 120_000);

afterAll(async () => {
  setSvgDrawer(null);
  await browser?.close();
  await new Promise((resolve) => server.close(resolve));
  await resetE2EDocuments();
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

async function project(name: string): Promise<ClientToolContext> {
  const dir = joinPath(ROOT, name);
  await nodeFs.mkdir(dir);
  const ctx = mkCtx(dir);
  await openE2EDoc(dir);
  await ensureTimeline(ctx.store);
  return ctx;
}

async function svgFile(dir: string, name: string, text: string): Promise<string> {
  const p = joinPath(dir, name);
  await nodeFs.mkdir(dir);
  await fsp.writeFile(p, text);
  return p;
}

/** The picture every consumer reads for `ref`: the PNG drawn from the file its library row names (a copy of the SVG,
 *  named by its bytes). */
async function pictureOf(ctx: ClientToolContext, ref: string): Promise<string> {
  return joinPath(ctx.store.projectDir, imageProxyRel((await ctx.store.resolveRef(ref))!));
}

/** Alpha (0-255) min and max over a region of a picture. */
async function alphaRange(file: string, crop: string): Promise<[number, number]> {
  const r = await nodeRunner.run("ffmpeg", [
    "-v",
    "error",
    "-i",
    file,
    "-frames:v",
    "1",
    "-vf",
    `crop=${crop},alphaextract,signalstats,metadata=print:file=-`,
    "-f",
    "null",
    "-",
  ]);
  const num = (k: string) => Number(new RegExp(`${k}=([\\d.]+)`).exec(r.stdout)?.[1] ?? NaN);
  return [num("YMIN"), num("YMAX")];
}

const LEFT = "iw/2-8:ih-8:4:4";
const RIGHT = "iw/2-8:ih-8:iw/2+4:4";

/** The picture of HALF, wherever it is: 1024 x 512, red and opaque on the left, clear on the right. */
async function isHalf(what: string, png: string, size: [number, number] = [1024, 512]) {
  const problems: string[] = [];
  if (!existsSync(png)) return [`${what}: no picture at ${png}`];
  const [w, h] = await dims(png);
  if (w !== size[0] || h !== size[1]) problems.push(`${what}: ${w}x${h}, want ${size.join("x")}`);
  const [lo] = await alphaRange(png, LEFT);
  const [, hi] = await alphaRange(png, RIGHT);
  if (!(lo >= 240)) problems.push(`${what}: the drawn half has alpha down to ${lo}`);
  if (!(hi <= 15)) problems.push(`${what}: the clear half has alpha up to ${hi}`);
  const red = await meanColour(await flatPng(joinPath(ROOT, "ref-red.png"), 64, 64, "red"));
  const left = await meanColour(png, LEFT);
  if (differs(left, red, 16))
    problems.push(`${what}: the drawn half is ${fmt(left)}, want ${fmt(red)}`);
  return problems;
}

describe("an SVG is drawn once, in the browser, and every consumer reads that picture", () => {
  it("import: the door draws it at its own size scaled to 1024, drawn where it is drawn and clear elsewhere", async (t) => {
    if (!browser) t.skip();
    const ctx = await project("import");
    const src = await svgFile(joinPath(ROOT, "src-import"), "half.svg", HALF);
    const r = (await importMediaTool({ source: { path: src } }, ctx)) as Rec;
    expect(r).toMatchObject({ ok: true, kind: "image" });
    expect(await isHalf("the imported picture", await pictureOf(ctx, String(r.media_ref)))).toEqual(
      [],
    );
  }, 240_000);

  it("preview: the stand-in the preview draws is that picture, and the timeline's poster is cut from it", async (t) => {
    if (!browser) t.skip();
    const ctx = await project("preview");
    const src = await svgFile(joinPath(ROOT, "src-preview"), "half.svg", HALF);
    const ref = await libRef(ctx, src, "image");
    const abs = (await ctx.store.resolveRef(ref))!;
    await processImportedMedia(ctx.store, ctx.runner, abs);
    const stand = joinPath(ctx.store.projectDir, imageProxyRel(abs));
    expect(await resolvePreviewUrl(ctx.store, ref)).toBe(stand);
    expect(await isHalf("the preview's stand-in", stand)).toEqual([]);
    const poster = joinPath(ctx.store.projectDir, posterRel(abs));
    expect(existsSync(poster), "no poster for the timeline").toBe(true);
    // Clear where the SVG is clear, as a PNG's thumbnail is: a black icon must not become a black square.
    expect(await isHalf("the timeline's poster", poster, [720, 360])).toEqual([]);
  }, 240_000);

  it("export: over a blue layer, the picture where it is drawn and the blue below where it is clear", async (t) => {
    if (!browser) t.skip();
    const ctx = await project("export");
    const src = await svgFile(joinPath(ROOT, "src-export"), "half.svg", HALF);
    const ref = await libRef(ctx, src, "image");
    const blue = await flatPng(joinPath(ctx.store.projectDir, "blue.png"), 1024, 512, "blue");
    const blueRef = await libRef(ctx, blue, "image");
    expect(((await setCanvasTool({ width: 1024, height: 512, fps: 30 }, ctx)) as Rec).ok).toBe(
      true,
    );
    const below = (await addClipsTool(
      { entries: [{ media_ref: blueRef, timeline_in: 0, timeline_out: 30 }] },
      ctx,
    )) as Rec;
    expect(below.ok, JSON.stringify(below)).toBe(true);
    expect(((await addTrackTool({ id: "top", kind: "video" }, ctx)) as Rec).ok).toBe(true);
    const placed = (await addClipsTool(
      { entries: [{ media_ref: ref, track_id: "top", timeline_in: 0, timeline_out: 30 }] },
      ctx,
    )) as Rec;
    expect(placed.ok, JSON.stringify(placed)).toBe(true);
    // Every command the export runs, so it can be held to reading the drawn PNG: the ffmpeg on this PC may have an
    // SVG reader of its own (the macOS one has none), so the picture alone could not tell which file it read.
    const commands: string[][] = [];
    const watched: ClientToolContext = {
      ...ctx,
      runner: {
        run: (...call: Parameters<ClientToolContext["runner"]["run"]>) => {
          commands.push([call[0], ...call[1]]);
          return ctx.runner.run(...call);
        },
      },
    };
    const res = (await exportTimelineTool({ name: "svg-export" }, watched)) as Rec;
    const ended = res.ok === true ? await whenExportEnds(String(res.job_id)) : null;
    expect(ended?.state, String(ended?.error ?? res.error)).toBe("done");
    expect(commands.length, "the export ran nothing through the context's runner").toBeGreaterThan(
      0,
    );
    expect(
      commands.filter((c) => c.some((a) => a.includes("half.svg") || /\.svg$/i.test(a))),
    ).toEqual([]);
    const out = await ctx.store.exportPath("svg-export.mp4");
    const red = await meanColour(await flatPng(joinPath(ROOT, "ref-red.png"), 64, 64, "red"));
    const blueC = await meanColour(blue);
    const left = await meanColour(out, LEFT);
    const right = await meanColour(out, RIGHT);
    expect(differs(left, red, 16), `drawn half ${fmt(left)}, want ${fmt(red)}`).toBe(false);
    expect(differs(right, blueC, 16), `clear half ${fmt(right)}, want ${fmt(blueC)}`).toBe(false);
  }, 240_000);

  // A reference reaches the vendor as every picture does (art-daddy/backlog#346): a JPEG of the same size, the picture
  // drawn from the SVG laid on its background, so its clear half is white, not the black a JPEG would make of nothing.
  it("reference: generate_image sends the picture laid on white, as a JPEG like any picture's, never the SVG", async (t) => {
    if (!browser) t.skip();
    const ctx = await project("reference");
    const src = await svgFile(joinPath(ROOT, "src-reference"), "half.svg", HALF);
    const ref = await libRef(ctx, src, "image");
    const sent = vi.mocked(callAiProxy);
    sent
      .mockReset()
      .mockResolvedValue({ result: { ok: false, error: "the test stops here" } } as never);
    const reg = new ClientToolRegistry();
    registerGenerationTools(reg, () => ctx);
    await reg.run("generate_image", { prompt: "this logo on a mug", reference_images: [ref] });
    expect(sent).toHaveBeenCalledTimes(1);
    const media = (sent.mock.calls[0][1] as { media: Record<string, { b64: string; ext: string }> })
      .media;
    expect(media.ref0.ext).toBe(".jpg");
    const bytes = Buffer.from(media.ref0.b64, "base64");
    expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    const at = joinPath(ROOT, "sent-ref0.jpg");
    await fsp.writeFile(at, bytes);
    expect(await dims(at)).toEqual([2048, 1024]);
    // A JPEG's colours are full range: red is a high Cr and a dark Y, white a Y near 255 and no colour.
    const left = await meanColour(at, LEFT);
    const right = await meanColour(at, RIGHT);
    expect(left.v > 200 && left.y < 120, `drawn half ${fmt(left)}, want red`).toBe(true);
    expect(
      right.y > 240 && Math.abs(right.u - 128) < 6 && Math.abs(right.v - 128) < 6,
      fmt(right),
    ).toBe(true);
  }, 240_000);

  // The byte budget the review of #102 measured: a 294-byte SVG of noise drew at 2048 x 2048 into a 12.7 MB PNG, and
  // four such references outgrew the server's 64 MiB request. As a JPEG it is the size any picture's is.
  it("reference: a drawing of noise is sent as a JPEG of a few megabytes, not a PNG four times that", async (t) => {
    if (!browser) t.skip();
    const ctx = await project("noise");
    const noise =
      `<svg ${NS} width="2048" height="2048"><filter id="n"><feTurbulence baseFrequency="0.9" numOctaves="4"/>` +
      `</filter><rect width="2048" height="2048" filter="url(#n)"/></svg>`;
    const src = await svgFile(joinPath(ROOT, "src-noise"), "noise.svg", noise);
    const ref = await libRef(ctx, src, "image");
    const drawnPng = await pictureOf(ctx, ref);
    const sent = vi.mocked(callAiProxy);
    sent
      .mockReset()
      .mockResolvedValue({ result: { ok: false, error: "the test stops here" } } as never);
    const reg = new ClientToolRegistry();
    registerGenerationTools(reg, () => ctx);
    await reg.run("generate_image", { prompt: "this texture", reference_images: [ref] });
    const media = (sent.mock.calls[0][1] as { media: Record<string, { b64: string; ext: string }> })
      .media;
    const bytes = Buffer.from(media.ref0.b64, "base64");
    expect(media.ref0.ext).toBe(".jpg");
    expect([...bytes.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
    const png = (await fsp.stat(drawnPng)).size;
    expect(png).toBeGreaterThan(8 * 1024 * 1024); // the picture drawn is the review's
    expect(bytes.length).toBeLessThan(png / 2.5);
    expect(bytes.length).toBeLessThan(5 * 1024 * 1024);
  }, 240_000);

  it("the agent's own look (inspect_media) measures the picture, not the SVG's text", async (t) => {
    if (!browser) t.skip();
    const ctx = await project("inspect");
    const src = await svgFile(joinPath(ROOT, "src-inspect"), "half.svg", HALF);
    const ref = await libRef(ctx, src, "image");
    const look = (await inspectMediaTool({ media_ref: ref }, ctx)) as Rec;
    expect(look.ok, String(look.error)).toBe(true);
    expect([look.width, look.height]).toEqual([1024, 512]);
  }, 240_000);
});

describe("drawing an SVG runs nothing of it and fetches nothing it names", () => {
  /** An SVG that tries every way out there is: its own script and handlers, a stylesheet, a font, a DTD, pictures and
   *  shapes from a web address and from a file on this computer. What it draws itself is a blue left half. */
  const hostile = (outsideFile: string, foreign: boolean) =>
    `<?xml version="1.0"?>\n<?xml-stylesheet href="${base}/pi.css" type="text/css"?>\n` +
    `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "${base}/svg11.dtd">\n` +
    `<svg ${NS} xmlns:xlink="http://www.w3.org/1999/xlink" width="200" height="100" viewBox="0 0 200 100" ` +
    `onload="window.top.__svgRan = 'onload'; fetch('${base}/onload')">` +
    `<style>@import url(${base}/import.css); @font-face { font-family: Far; src: url(${base}/font.woff); } ` +
    `text { font-family: Far; }</style>` +
    `<script>window.top.__svgRan = 'script'; fetch('${base}/script'); new Image().src = '${base}/beacon';</script>` +
    `<rect width="100" height="100" fill="#0000ff"/>` +
    `<image href="${base}/web.png" x="100" y="0" width="50" height="50"/>` +
    `<image xlink:href="file:///${outsideFile.replace(/^\/+/, "")}" x="150" y="0" width="50" height="50"/>` +
    `<use href="${base}/shapes.svg#a" x="100" y="50"/>` +
    `<filter id="f"><feImage href="${base}/fe.png"/></filter>` +
    `<rect x="150" y="50" width="50" height="50" fill="none" filter="url(#f)"/>` +
    (foreign
      ? `<foreignObject x="100" y="50" width="50" height="50"><div xmlns="http://www.w3.org/1999/xhtml">` +
        `<img src="${base}/fo.png"/><iframe src="${base}/frame"></iframe></div></foreignObject>`
      : "") +
    `<text x="10" y="90" fill="#0000ff">${"&lt;"}ok</text></svg>`;

  it("imported: draws its own blue half, nothing from outside, runs no script, asks the network for nothing", async (t) => {
    if (!browser) t.skip();
    hits.length = 0;
    browser!.requests.length = 0;
    const ctx = await project("hostile");
    const outside = await flatPng(joinPath(ROOT, "src-hostile", "outside.png"), 64, 64, "red");
    const src = await svgFile(joinPath(ROOT, "src-hostile"), "trap.svg", hostile(outside, true));
    const r = (await importMediaTool({ source: { path: src } }, ctx)) as Rec;
    expect(r).toMatchObject({ ok: true, kind: "image" });
    const stand = await pictureOf(ctx, String(r.media_ref));
    const blue = await meanColour(await flatPng(joinPath(ROOT, "ref-blue.png"), 64, 64, "blue"));
    expect(differs(await meanColour(stand, LEFT), blue, 16)).toBe(false);
    // Nothing from outside was drawn on the right: no picture, no shape, no broken-picture icon.
    const [, hi] = await alphaRange(stand, RIGHT);
    expect(hi, "something was drawn where only outside pictures were").toBeLessThanOrEqual(15);
    expect(hits).toEqual([]);
    expect(browser!.requests.filter((u) => /^(https?|file):/i.test(u))).toEqual([]);
    expect(await browser!.global("__svgRan")).toBeUndefined();
  }, 240_000);

  it("even with nothing taken out first, the browser's image sandbox runs no script and fetches nothing", async (t) => {
    if (!browser) t.skip();
    hits.length = 0;
    browser!.requests.length = 0;
    const outside = await flatPng(joinPath(ROOT, "src-raw", "outside.png"), 64, 64, "red");
    // A <foreignObject> would taint the canvas and leave nothing to read back, so this one has none. The rest goes to
    // the browser as written: the stylesheet instruction, the DTD, the script, every link.
    const raw = hostile(outside, false);
    const png = await browser!.rasterize({ markup: raw, width: 400, height: 200 });
    expect(decodePng(png).w).toBe(400);
    await new Promise((resolve) => setTimeout(resolve, 500)); // anything it set going would have gone by now
    expect(hits).toEqual([]);
    expect(browser!.requests.filter((u) => /^(https?|file):/i.test(u))).toEqual([]);
    expect(await browser!.global("__svgRan")).toBeUndefined();
  }, 240_000);
});

describe("an SVG that cannot be drawn is refused with words, and leaves nothing", () => {
  async function refusal(name: string, text: string | Buffer): Promise<string> {
    const ctx = await project(`refused-${name}`);
    const src = joinPath(ROOT, `src-refused-${name}`, `${name}.svg`);
    await nodeFs.mkdir(joinPath(ROOT, `src-refused-${name}`));
    await fsp.writeFile(src, text);
    const r = await importMediaTool({ source: { path: src } }, ctx).catch((e: unknown) => ({
      ok: false,
      error: String((e as Error).message ?? e),
    }));
    expect((r as Rec).ok).toBe(false);
    expect(existsSync(joinPath(ctx.store.projectDir, "internals/library.json"))).toBe(false);
    // No copy and no picture of it anywhere.
    for (const dir of ["library", "internals/cache/proxies"]) {
      const at = joinPath(ctx.store.projectDir, dir);
      expect(existsSync(at) ? await fsp.readdir(at) : [], dir).toEqual([]);
    }
    return String((r as Rec).error);
  }

  it("a damaged file, as the browser itself reads it", async (t) => {
    if (!browser) t.skip();
    expect(await refusal("damaged", `<svg ${NS}><g><rect/></svg>`)).toContain(
      "can't be used as a picture: it is damaged or is not really an SVG picture.",
    );
  }, 240_000);

  it("one that would draw at a giant size, or come to billions of shapes", async (t) => {
    if (!browser) t.skip();
    expect(await refusal("giant", `<svg ${NS} width="9000000" height="10"/>`)).toContain(
      "it is set to draw at 9,000,000 x 10 pixels, far larger than any picture.",
    );
    let levels = `<g id="l0"><rect width="1" height="1"/></g>`;
    for (let i = 1; i < 12; i++)
      levels += `<g id="l${i}">${`<use href="#l${i - 1}"/>`.repeat(8)}</g>`;
    expect(
      await refusal(
        "bomb",
        `<svg ${NS} width="9" height="9"><defs>${levels}</defs><use href="#l11"/></svg>`,
      ),
    ).toContain("it would take too long to draw.");
  }, 240_000);

  it("one over 16 MB, before a byte of it is drawn", async (t) => {
    if (!browser) t.skip();
    const big = Buffer.alloc(SVG_MAX_BYTES + 1, 0x20);
    big.write(`<svg ${NS} width="9" height="9">`);
    expect(await refusal("huge", big)).toContain("an SVG picture can be at most 16.0 MB");
  }, 240_000);

  it("...while what a design tool writes (a DTD and its entities) is drawn", async (t) => {
    if (!browser) t.skip();
    const ctx = await project("illustrator");
    const text =
      `<?xml version="1.0" encoding="utf-8"?>\n` +
      `<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd" [\n` +
      `\t<!ENTITY ns_svg "http://www.w3.org/2000/svg">\n\t<!ENTITY ns_xlink "http://www.w3.org/1999/xlink">\n]>\n` +
      `<svg version="1.1" xmlns="&ns_svg;" xmlns:xlink="&ns_xlink;" width="200px" height="100px" viewBox="0 0 200 100">` +
      `<rect width="100" height="100" fill="#ff0000"/></svg>`;
    const src = await svgFile(joinPath(ROOT, "src-illustrator"), "logo.svg", text);
    const r = (await importMediaTool({ source: { path: src } }, ctx)) as Rec;
    expect(r).toMatchObject({ ok: true, kind: "image" });
    expect(await isHalf("a design tool's SVG", await pictureOf(ctx, String(r.media_ref)))).toEqual(
      [],
    );
  }, 240_000);

  // Only a row an earlier build linked can name an SVG that changes after it came in (one brought in now is a copy).
  it("one the app could not draw is never handed to ffmpeg by the export: it is refused by name", async (t) => {
    if (!browser) t.skip();
    const ctx = await project("undrawn");
    const src = await svgFile(joinPath(ROOT, "src-undrawn"), "half.svg", HALF);
    const ref = "media_0123456789ab";
    await writeLibraryCatalog(ctx.store, {
      version: 1,
      clips: [{ id: ref, path: src, filename: "half.svg", kind: "image", external: true }],
      folders: [],
    });
    // The file changed after it was linked, into something no longer drawable, and it has no picture.
    await fsp.writeFile(src, "<svg");
    expect(existsSync(await pictureOf(ctx, ref))).toBe(false);
    expect(((await setCanvasTool({ width: 320, height: 160, fps: 30 }, ctx)) as Rec).ok).toBe(true);
    const placed = (await addClipsTool(
      { entries: [{ media_ref: ref, timeline_in: 0, timeline_out: 15 }] },
      ctx,
    )) as Rec;
    expect(placed.ok, JSON.stringify(placed)).toBe(true);
    const res = (await exportTimelineTool({ name: "svg-undrawn" }, ctx)) as Rec;
    const ended = res.ok === true ? await whenExportEnds(String(res.job_id)) : null;
    const said = String(ended?.error ?? res.error ?? "");
    expect(ended?.state ?? "refused").not.toBe("done");
    expect(said).toContain("'half.svg' could not be drawn into a picture");
  }, 240_000);
});

// The rest of what the door decides is pinned without a browser in src/tools/import.test.ts; this one draws with it.
describe("registerLibraryClip with the real drawer", () => {
  it("brings the same picture in twice as one row and one copy, with its picture", async (t) => {
    if (!browser) t.skip();
    const ctx = await project("twice");
    const src = await svgFile(joinPath(ROOT, "src-twice"), "half.svg", HALF);
    const bytes = new Uint8Array(await fsp.readFile(src));
    const a = await registerLibraryClip(ctx.store, bytes, "half.svg", "image", undefined, src);
    const b = await registerLibraryClip(ctx.store, bytes, "half.svg", "image", undefined, src);
    expect(b.id).toBe(a.id);
    expect(b.existed).toBe(true);
    expect(await fsp.readdir(joinPath(ctx.store.projectDir, "library"))).toEqual([`${a.id}.svg`]);
    expect(await isHalf("the picture", await pictureOf(ctx, a.id))).toEqual([]);
  }, 240_000);
});

// The review of #118: a linked SVG changed where it lies and brought in again showed its old picture, in the library, on
// the timeline, in the preview and in an export. What came in again is a picture of its own, read by every consumer.
describe("an SVG changed where it lies and brought in again", () => {
  it("is a new picture: its export, its stand-in and its poster show it, and what came in first still shows its own", async (t) => {
    if (!browser) t.skip();
    const ctx = await project("changed");
    const fill = (c: string) =>
      `<svg ${NS} width="200" height="100"><rect width="200" height="100" fill="${c}"/></svg>`;
    const src = await svgFile(joinPath(ROOT, "src-changed"), "logo.svg", fill("#ff0000"));
    const bringIn = async (): Promise<string> => {
      const r = (await importMediaTool({ source: { path: src } }, ctx)) as Rec;
      expect(r.ok, String(r.error)).toBe(true);
      const ref = String(r.media_ref);
      // What the indexer makes of it once it is in: its stand-in and the timeline's poster.
      await processImportedMedia(ctx.store, ctx.runner, (await ctx.store.resolveRef(ref))!);
      return ref;
    };
    const first = await bringIn();
    await fsp.writeFile(src, fill("#0000ff"));
    const again = await bringIn();
    expect(again).not.toBe(first);
    const red = await meanColour(await flatPng(joinPath(ROOT, "ref-red.png"), 64, 64, "red"));
    const blue = await meanColour(await flatPng(joinPath(ROOT, "ref-blue.png"), 64, 64, "blue"));
    for (const [ref, want, name] of [
      [again, blue, "what came in again"],
      [first, red, "what came in first"],
    ] as const) {
      const abs = (await ctx.store.resolveRef(ref))!;
      for (const [what, file] of [
        ["stand-in", String(await resolvePreviewUrl(ctx.store, ref))],
        ["poster", joinPath(ctx.store.projectDir, posterRel(abs))],
      ]) {
        const seen = await meanColour(file);
        expect(differs(seen, want, 16), `${name}: its ${what} is ${fmt(seen)}`).toBe(false);
      }
    }
    expect(((await setCanvasTool({ width: 200, height: 100, fps: 30 }, ctx)) as Rec).ok).toBe(true);
    const placed = (await addClipsTool(
      { entries: [{ media_ref: again, timeline_in: 0, timeline_out: 15 }] },
      ctx,
    )) as Rec;
    expect(placed.ok, JSON.stringify(placed)).toBe(true);
    const res = (await exportTimelineTool({ name: "svg-changed" }, ctx)) as Rec;
    const ended = res.ok === true ? await whenExportEnds(String(res.job_id)) : null;
    expect(ended?.state, String(ended?.error ?? res.error)).toBe("done");
    const exported = await meanColour(await ctx.store.exportPath("svg-changed.mp4"));
    expect(differs(exported, blue, 16), `the export is ${fmt(exported)}`).toBe(false);
  }, 240_000);
});
