// A real browser to draw SVG in, for the lanes that run in Node (the smoke lane): the headless Chromium the app ships
// for its browser tools (src-tauri/resources, staged by `npm run bundle:browser`), running the app's own drawer
// (media/svgDraw.ts, bundled for the page by esbuild), so a test draws exactly what the web view would. Under CI a lane
// that asks for it and cannot find it fails: a missing browser must never pass as a skipped test.
import { existsSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { build } from "esbuild";

import type { SvgDrawer } from "../media/stillPicture";
import type { PreparedSvg } from "../media/svgDraw";

/** The drawer, and what the page around it did while it drew. */
export interface SvgBrowser {
  /** media/svgDraw.ts drawSvg, in the page. */
  drawer: SvgDrawer;
  /** media/svgDraw.ts rasterizeSvg alone, in the page: the browser's own image sandbox, with nothing taken out first. */
  rasterize(svg: PreparedSvg): Promise<Uint8Array>;
  /** Every request the page made, by URL. */
  requests: string[];
  /** Read a global of the page (what a script that ran would have set). */
  global(name: string): Promise<unknown>;
  close(): Promise<void>;
}

const GLOBAL = "__artdaddySvg";

/** The shipped browser, or null outside CI when it is not staged. */
export async function svgBrowser(): Promise<SvgBrowser | null> {
  const resources = path.resolve(process.cwd(), "src-tauri", "resources");
  const core = path.join(resources, "node_modules", "playwright-core", "index.mjs");
  const browsers = path.join(resources, "ms-playwright");
  if (!existsSync(core) || !existsSync(browsers)) {
    if (process.env.CI)
      throw new Error(
        `the browser the app ships is not staged under ${resources} (run npm run bundle:browser)`,
      );
    return null;
  }
  process.env.PLAYWRIGHT_BROWSERS_PATH ||= browsers;
  const { chromium } = await import(pathToFileURL(core).href);
  const bundle = await build({
    entryPoints: [path.resolve(process.cwd(), "src/media/svgDraw.ts")],
    bundle: true,
    write: false,
    format: "iife",
    globalName: GLOBAL,
    platform: "browser",
    target: "es2020",
  });
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  const requests: string[] = [];
  page.on("request", (r: { url(): string }) => requests.push(r.url()));
  await page.setContent("<!doctype html><title>svg</title>");
  await page.addScriptTag({ content: bundle.outputFiles[0].text });

  type Drawn = { png64: string; width: number; height: number } | { why: string; tooBig: boolean };
  const fromB64 = (b64: string) => new Uint8Array(Buffer.from(b64, "base64"));
  return {
    requests,
    drawer: async (text) => {
      const out: Drawn = await page.evaluate(
        async ({ text, name }: { text: string; name: string }) => {
          const svg = (globalThis as Record<string, unknown>)[name] as {
            drawSvg(
              t: string,
            ): Promise<
              { png: Uint8Array; width: number; height: number } | { why: string; tooBig: boolean }
            >;
          };
          const r = await svg.drawSvg(text);
          if ("why" in r) return r;
          let bin = "";
          for (let i = 0; i < r.png.length; i++) bin += String.fromCharCode(r.png[i]);
          return { png64: btoa(bin), width: r.width, height: r.height };
        },
        { text, name: GLOBAL },
      );
      return "why" in out ? out : { png: fromB64(out.png64), width: out.width, height: out.height };
    },
    rasterize: async (prepared) => {
      const png64: string = await page.evaluate(
        async ({ prepared, name }: { prepared: PreparedSvg; name: string }) => {
          const svg = (globalThis as Record<string, unknown>)[name] as {
            rasterizeSvg(p: PreparedSvg): Promise<Uint8Array>;
          };
          const png = await svg.rasterizeSvg(prepared);
          let bin = "";
          for (let i = 0; i < png.length; i++) bin += String.fromCharCode(png[i]);
          return btoa(bin);
        },
        { prepared, name: GLOBAL },
      );
      return fromB64(png64);
    },
    global: (name) =>
      page.evaluate((n: string) => (globalThis as Record<string, unknown>)[n], name),
    close: () => browser.close(),
  };
}
