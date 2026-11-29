// What the web tools hand the agent, and what they ask the browser helper for, read the way the helper reads it
// (scripts/artdaddy-browser.mjs: `<command> --name value ...`). The helper is a stand-in that answers as the real one
// does; the store is in memory. Each test loads web.ts afresh: its viewport tables are built when the file loads, and
// the mutation run only sees a test read load-time code when the test itself did the loading.
import { beforeAll, describe, expect, it, vi } from "vitest";

import catalog from "../contract/catalog.json";
import type { FsLike } from "./store";

vi.mock("./geminiEncode", () => ({
  encodeImageForGemini: vi.fn(async () => "C:/proj/internals/cache/research/enc.jpg"),
}));
vi.mock("./import", () => ({ registerLibraryClip: vi.fn() }));

// The first load of these modules is the slow one (they are transformed then): done once here, so that a test's own
// fresh load only runs them again, well inside a test's time on a busy machine.
beforeAll(async () => {
  await Promise.all([import("./web"), import("./store")]);
}, 120_000);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const DIR = "C:/proj";
const norm = (p: string): string => p.replace(/\\/g, "/");

class MemoryFs implements FsLike {
  files = new Map<string, Uint8Array>();
  put(p: string, content: string | Uint8Array): void {
    this.files.set(
      norm(p),
      typeof content === "string" ? new TextEncoder().encode(content) : content,
    );
  }
  async exists(p: string): Promise<boolean> {
    return this.files.has(norm(p));
  }
  async readTextFile(p: string): Promise<string> {
    const b = this.files.get(norm(p));
    if (!b) throw new Error("ENOENT");
    return new TextDecoder().decode(b);
  }
  async writeTextFile(p: string, c: string): Promise<void> {
    this.put(p, c);
  }
  async readBytes(p: string): Promise<Uint8Array> {
    const b = this.files.get(norm(p));
    if (!b) throw new Error("ENOENT");
    return b;
  }
  async writeBytes(p: string, b: Uint8Array): Promise<void> {
    this.put(p, b);
  }
  async mkdir(): Promise<void> {}
}

/** The options the helper reads from its arguments: `--name value` pairs after the command. */
function asHelperReads(args: string[]): { cmd: string; opts: Record<string, string> } {
  const [cmd, ...rest] = args;
  const opts: Record<string, string> = {};
  for (let i = 0; i < rest.length; i += 2)
    if (rest[i]?.startsWith("--")) opts[rest[i].slice(2)] = rest[i + 1];
  return { cmd, opts };
}

interface Answer {
  code?: number;
  stdout?: string;
  stderr?: string;
}

async function load(
  answer: (cmd: string, opts: Record<string, string>, fs: MemoryFs) => Answer = () => ({
    stdout: "{}",
  }),
) {
  vi.resetModules();
  const imp = await import("./import");
  const web = await import("./web");
  const { ProjectStoreAccess } = await import("./store");
  const fs = new MemoryFs();
  const calls: Array<{ program: string; cmd: string; opts: Record<string, string> }> = [];
  const runner = {
    run: vi.fn(async (program: string, args: string[]) => {
      const { cmd, opts } = asHelperReads(args);
      calls.push({ program, cmd, opts });
      const a = answer(cmd, opts, fs);
      return { code: a.code ?? 0, stdout: a.stdout ?? "", stderr: a.stderr ?? "" };
    }),
  };
  const register = vi
    .mocked(imp.registerLibraryClip)
    .mockReset()
    .mockResolvedValue({ id: "media_shot" } as Any);
  const ctx = { store: new ProjectStoreAccess(DIR, fs), runner } as Any;
  return { web, ctx, fs, calls, register };
}

const json = (value: unknown): Answer => ({ stdout: JSON.stringify(value) });

/** The presets a tool's catalog text promises, with the PNG size each one gives. */
function presets(tool: string): Array<[string, string]> {
  const text = (catalog as Any).tools.find((t: Any) => t.name === tool).parameters.properties
    .viewport.description as string;
  return [...text.matchAll(/([a-z_]+) \((\d+x\d+)\)/g)].map((m) => [m[1], m[2]]);
}

describe("the viewport presets the catalog promises", () => {
  it.each(["get_page", "get_page_image"])(
    "%s: each gives the PNG size the catalog names, rendered at its CSS size x its pixel ratio",
    async (tool) => {
      const { web } = await load();
      const promised = presets(tool);
      expect(promised.map(([name]) => name)).toEqual([
        "mobile",
        "tablet",
        "desktop",
        "wide",
        "large_monitor",
        "ultrawide",
      ]);
      for (const [name, size] of promised) {
        expect(web.resolveViewport(name), name).toBe(size);
        const p = web.resolveRenderProfile(name);
        const [w, h] = p.viewport.split("x").map(Number);
        expect(`${w * p.dsf}x${h * p.dsf}`, name).toBe(size);
        expect(p.dsf, name).toBeGreaterThan(1);
        // The site sees a phone or a tablet for those two, and a desktop for the rest.
        expect(p.mobile, name).toBe(name === "mobile" || name === "tablet");
      }
    },
  );

  it("takes a preset name in any case and with space around it, and the default for anything else", async () => {
    const { web } = await load();
    expect(web.resolveViewport(" Mobile ")).toBe("1170x2532");
    expect(web.resolveRenderProfile("\tTABLET\n")).toEqual({
      viewport: "768x1024",
      dsf: 3,
      mobile: true,
    });
    for (const odd of [
      undefined,
      null,
      1080,
      "",
      "phone",
      "1080x",
      "x1920",
      "1080x1920px",
      "w1080x1920",
      "1080 x 1920",
    ]) {
      expect(web.resolveViewport(odd), String(odd)).toBe("3840x2400");
      expect(web.resolveRenderProfile(odd), String(odd)).toEqual({
        viewport: "1280x800",
        dsf: 3,
        mobile: false,
      });
    }
  });

  it("renders a freeform size as exactly that many pixels, at a pixel ratio of one, on a desktop", async () => {
    const { web } = await load();
    expect(web.resolveViewport(" 1080X1920 ")).toBe("1080x1920");
    expect(web.resolveRenderProfile("1080x1920")).toEqual({
      viewport: "1080x1920",
      dsf: 1,
      mobile: false,
    });
  });
});

describe("web_search", () => {
  it("asks the helper for the query and the count, and hands back at most that many results", async () => {
    const results = Array.from({ length: 9 }, (_, i) => ({
      title: `r${i}`,
      url: `https://e.com/${i}`,
    }));
    const { web, ctx, calls } = await load(() => json({ ok: true, engine: "ddg", results }));
    const reply = await web.webSearchTool({ query: "  kite festival  ", n: 3.9 }, ctx);
    expect(calls.map((c) => [c.cmd, c.opts])).toEqual([
      ["search", { query: "kite festival", n: "3" }],
    ]);
    expect(reply).toEqual({
      ok: true,
      query: "kite festival",
      engine: "ddg",
      result_count: 3,
      results: results.slice(0, 3),
    });
    for (const [n, sent] of [
      [0, "1"],
      [-4, "1"],
      ["7", "5"],
      [undefined, "5"],
    ] as const) {
      await web.webSearchTool({ query: "kites", n }, ctx);
      expect(calls.at(-1)!.opts.n, String(n)).toBe(sent);
    }
  });

  it("names the engine as the browser when the helper does not", async () => {
    const { web, ctx } = await load(() => json({ results: [{ title: "a" }] }));
    expect((await web.webSearchTool({ query: "kites" }, ctx)).engine).toBe("browser");
  });

  it("narrows to one site however the model writes it, and never searches a site it cannot read", async () => {
    const { web, ctx, calls } = await load(() => json({ results: [{ title: "a" }] }));
    for (const [site, query] of [
      ["reddit.com", "site:reddit.com kites"],
      [" site:Reddit.COM ", "site:reddit.com kites"],
      ["https://www.reddit.com/r/kites?sort=top", "site:www.reddit.com kites"],
      ["  old.reddit.com/  ", "site:old.reddit.com kites"],
      ["not a site", "kites"],
      ["reddit", "kites"],
      ["", "kites"],
      [42, "kites"],
      ["my site: reddit.com", "kites"],
      ["reddit.com.", "kites"],
      ["reddit.com/x site:y.com", "site:reddit.com kites"],
    ] as const) {
      const reply = await web.webSearchTool({ query: "kites", site }, ctx);
      expect(calls.at(-1)!.opts.query, String(site)).toBe(query);
      expect(reply.query, String(site)).toBe(query);
    }
    // A query that already names a site is not given a second one.
    await web.webSearchTool({ query: "kites site:x.com", site: "reddit.com" }, ctx);
    expect(calls.at(-1)!.opts.query).toBe("kites site:x.com");
  });

  it("says a blocked search was blocked, not that it found nothing", async () => {
    let said: Answer = json({ blocked: true, error: "captcha wall" });
    const { web, ctx } = await load(() => said);
    expect(await web.webSearchTool({ query: "kites" }, ctx)).toEqual({
      ok: false,
      query: "kites",
      blocked: true,
      error: "captcha wall",
    });
    said = json({ blocked: true });
    expect((await web.webSearchTool({ query: "kites" }, ctx)).error).toBe(
      "search engine blocked the request",
    );
    said = json({ ok: true, results: [] });
    expect(await web.webSearchTool({ query: "kites" }, ctx)).toEqual({
      ok: false,
      query: "kites",
      error: "no results from the browser helper",
    });
    said = json({ ok: true, results: "none" });
    expect((await web.webSearchTool({ query: "kites" }, ctx)).error).toBe(
      "no results from the browser helper",
    );
  });

  it("says why the helper failed, from whichever stream it wrote to", async () => {
    let said: Answer = {};
    const { web, ctx } = await load(() => said);
    const error = async () => (await web.webSearchTool({ query: "kites" }, ctx)).error as string;
    said = { code: 2, stderr: "chromium is missing", stdout: '{"ok":false}' };
    expect(await error()).toBe(
      "web_search failed: Error: browser helper failed (code=2): chromium is missing",
    );
    said = { code: 1, stdout: '{"ok":false,"error":"no chromium"}' };
    expect(await error()).toBe(
      'web_search failed: Error: browser helper failed (code=1): {"ok":false,"error":"no chromium"}',
    );
    said = { code: 3 };
    expect(await error()).toBe(
      "web_search failed: Error: browser helper failed (code=3): no output from browser helper",
    );
    said = { stdout: "  \n " };
    expect(await error()).toBe("web_search failed: Error: browser helper produced no output");
    said = { stdout: `<html>${"x".repeat(400)}` };
    expect(await error()).toBe(
      `web_search failed: Error: browser helper returned invalid JSON: <html>${"x".repeat(194)}`,
    );
    said = json({ ok: false, error: "navigation timeout" });
    expect(await error()).toBe("web_search failed: Error: navigation timeout");
    said = json({ ok: false });
    expect(await error()).toBe("web_search failed: Error: browser helper error");
  });

  it("asks for a query, and runs nothing without one or before a project is open", async () => {
    const { web, ctx, calls } = await load();
    expect(await web.webSearchTool({ query: "   " }, ctx)).toEqual({
      ok: false,
      error: "query is required",
    });
    expect(await web.webSearchTool({ query: 5 }, ctx)).toEqual({
      ok: false,
      error: "query is required",
    });
    for (const tool of [web.webSearchTool, web.getPageTool, web.getPageImageTool])
      expect(await tool({ query: "kites", url: "https://e.com" }, null)).toEqual({
        ok: false,
        error: "client tool runtime not ready",
      });
    expect(calls).toEqual([]);
  });
});

describe("get_page", () => {
  it("asks the helper for the page at the preset's CSS size, saves the HTML and hands back where it is", async () => {
    const html = "<html><title>Kites</title></html>";
    const { web, ctx, calls, fs } = await load(() =>
      json({ ok: true, html, final_url: "https://e.com/kites/", title: "Kites" }),
    );
    const reply = await web.getPageTool({ url: " https://e.com/kites ", viewport: "mobile" }, ctx);
    expect(calls.map((c) => [c.program.includes("artdaddy-browser"), c.cmd, c.opts])).toEqual([
      [true, "page", { url: "https://e.com/kites", viewport: "390x844", dsf: "3", mobile: "1" }],
    ]);
    expect(reply).toEqual({
      ok: true,
      url: "https://e.com/kites",
      final_url: "https://e.com/kites/",
      title: "Kites",
      html_artifact_id: expect.stringMatching(/research\/page_[^/]+\.html$/),
      html_chars: html.length,
      cached: false,
    });
    expect(new TextDecoder().decode(fs.files.get(norm(String(reply.html_artifact_id)))!)).toBe(
      html,
    );
  });

  it("reuses the saved page unless told to fetch it again, per URL and per viewport", async () => {
    const { web, ctx, calls } = await load(() => json({ html: "<p>hi</p>" }));
    const first = await web.getPageTool({ url: "https://e.com" }, ctx);
    const again = await web.getPageTool({ url: "https://e.com" }, ctx);
    expect(again).toEqual({
      ok: true,
      url: "https://e.com",
      html_artifact_id: first.html_artifact_id,
      html_chars: 9,
      cached: true,
    });
    expect(calls).toHaveLength(1);
    await web.getPageTool({ url: "https://e.com", force_refresh: "yes" }, ctx);
    expect(calls).toHaveLength(1);
    const forced = await web.getPageTool({ url: "https://e.com", force_refresh: true }, ctx);
    expect([forced.cached, calls.length]).toEqual([false, 2]);
    const wide = await web.getPageTool({ url: "https://e.com", viewport: "wide" }, ctx);
    const other = await web.getPageTool({ url: "https://e.org" }, ctx);
    expect(
      new Set([first.html_artifact_id, wide.html_artifact_id, other.html_artifact_id]).size,
    ).toBe(3);
  });

  it("saves an empty page when the helper sends no HTML, and names the URL it was given", async () => {
    const { web, ctx } = await load(() => json({ html: 42 }));
    expect(await web.getPageTool({ url: "https://e.com" }, ctx)).toMatchObject({
      final_url: "https://e.com",
      title: null,
      html_chars: 0,
    });
  });

  it("asks for a URL, and says why a page could not be had", async () => {
    const { web, ctx } = await load(() => ({ code: 1, stderr: "net::ERR_NAME_NOT_RESOLVED" }));
    expect(await web.getPageTool({ url: "  " }, ctx)).toEqual({
      ok: false,
      error: "url is required",
    });
    expect(await web.getPageTool({ url: "https://nowhere.invalid" }, ctx)).toEqual({
      ok: false,
      error: "get_page failed: Error: browser helper failed (code=1): net::ERR_NAME_NOT_RESOLVED",
    });
  });
});

describe("get_page_image", () => {
  const shot =
    (extra: Record<string, unknown> = {}) =>
    (cmd: string, opts: Record<string, string>, fs: MemoryFs): Answer => {
      if (cmd === "shot") fs.put(opts.out, new Uint8Array([0x89, 0x50]));
      return json({ ok: true, ...extra });
    };

  it("hands back a library ref for the screenshot, never its cache path, with the picture attached", async () => {
    const { web, ctx, calls, register } = await load(shot());
    const reply = await web.getPageImageTool(
      { url: "https://e.com/kites", viewport: "tablet" },
      ctx,
    );
    expect(calls.map((c) => [c.cmd, { ...c.opts, out: "" }])).toEqual([
      [
        "shot",
        { url: "https://e.com/kites", viewport: "768x1024", dsf: "3", mobile: "1", out: "" },
      ],
    ]);
    expect(reply).toMatchObject({
      ok: true,
      url: "https://e.com/kites",
      viewport: "2304x3072",
      media_ref: "media_shot",
      cached: false,
    });
    expect(JSON.stringify(reply)).not.toContain("research/shot_");
    expect(reply._attachments).toHaveLength(1);
    expect(reply.note).toBeUndefined();
    const [store, bytes, name, kind, source] = register.mock.calls[0];
    expect([store, [...(bytes as Uint8Array)], kind, source]).toEqual([
      ctx.store,
      [0x89, 0x50],
      "image",
      { tool: "get_page_image", url: "https://e.com/kites" },
    ]);
    expect(name).toMatch(/^screenshot_[^/]+\.png$/);
  });

  it("says when the page was taller than the capture", async () => {
    const { web, ctx } = await load(shot({ truncated_height: 41754 }));
    const reply = await web.getPageImageTool({ url: "https://e.com/long" }, ctx);
    expect(reply.note).toBe("the page is 41754px tall; this capture is the top portion only");
  });

  it("names why the screenshot has no library ref, and still attaches it", async () => {
    const { web, ctx, register } = await load(shot());
    register.mockRejectedValue(new Error("library is read-only"));
    const reply = await web.getPageImageTool({ url: "https://e.com" }, ctx);
    expect(reply).toMatchObject({
      ok: true,
      media_ref: null,
      media_ref_error: "screenshot not added to the library: Error: library is read-only",
    });
    expect(reply._attachments).toHaveLength(1);
  });

  it("reuses the screenshot unless told to take it again", async () => {
    const { web, ctx, calls } = await load(shot());
    await web.getPageImageTool({ url: "https://e.com" }, ctx);
    expect((await web.getPageImageTool({ url: "https://e.com" }, ctx)).cached).toBe(true);
    expect(calls).toHaveLength(1);
    expect(
      (await web.getPageImageTool({ url: "https://e.com", force_refresh: true }, ctx)).cached,
    ).toBe(false);
    expect(calls).toHaveLength(2);
  });

  it("refuses what is not a web page, pointing a local picture to import_media, and says when no picture came", async () => {
    const { web, ctx, calls } = await load(() => json({ ok: true }));
    const local = await web.getPageImageTool(
      { url: `file:///C:/Users/me/${"deep/".repeat(40)}logo.png` },
      ctx,
    );
    expect(local.ok).toBe(false);
    const said = String(local.error);
    expect(said).toMatch(/^url must be an http\(s\) web page, not file:\/\/\/C:\/Users\/me\/deep/);
    expect(said).toMatch(/A local image comes in with import_media\.$/);
    expect(said.length).toBeLessThan(240);
    expect(calls).toEqual([]);
    expect(await web.getPageImageTool({ url: "" }, ctx)).toEqual({
      ok: false,
      error: "url is required",
    });
    expect(await web.getPageImageTool({ url: "https://e.com" }, ctx)).toEqual({
      ok: false,
      error: "screenshot was not produced",
    });
  });

  it("says why a screenshot could not be taken", async () => {
    const { web, ctx } = await load(() => json({ ok: false, error: "page crashed" }));
    expect(await web.getPageImageTool({ url: "https://e.com" }, ctx)).toEqual({
      ok: false,
      error: "get_page_image failed: Error: page crashed",
    });
  });
});
