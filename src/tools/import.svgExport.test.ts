// An SVG brought in by import_media, however it was named or typed (art-daddy/backlog#338), is exported from the PNG drawn
// from it: in the whole export's command and in every part of a streamed one, never the SVG itself, which the macOS
// ffmpeg cannot read at all. Whether a file is an SVG is decided once, at the door, from what is in it; every reader
// tells an SVG by the name of the file it reads, so this holds only if the door kept every SVG under a name that says
// so. A file that cannot be one is refused instead, in words. Everything runs through the real import_media, placement,
// export tool, plan and queue on an in-memory project, the app process played by FakeJobs: nothing runs ffmpeg.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { __resetExportFlags, __setHeldOffByBuild } from "../api/exportFlags";
import { setSvgDrawer } from "../media/stillPicture";
import { prepareSvg } from "../media/svgDraw";
import { isSvgStill } from "../media/svgPicture";
import { imageProxyName } from "../preview/proxyPaths";
import { useAuth } from "../store/auth";
import { useExportJob } from "../store/exportJob";
import { settleTick, setupExport, type Any } from "../test/chipExportKit";
import { resetTestDocuments } from "../test/timelineKit";
import type { ExportEngine } from "../timeline/exportOptions";
import {
  __resetExportQueue,
  cancelExport,
  whenExportEnds,
  whenExportsSettle,
  whenExportTelemetrySettles,
} from "../timeline/exportQueue";
import { addClipsTool } from "../timeline/placement";
import { agentToolContext } from "./agentStore";
import { _resetAppCaches } from "./appCache";
import { __resetProjectJobs } from "./genJobs";
import { importMediaTool } from "./import";
import { __resetJobSupervisor, type JobSpec } from "./jobSupervisor";
import { joinPath } from "./store";
import { __resetWorkGate } from "./workGate";

vi.mock("../api/exportEvents", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api/exportEvents")>()),
  reportExport: async () => undefined,
}));
vi.mock("../timeline/chipTest", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../timeline/chipTest")>()),
  findChip: vi.fn(async () => ({ chip: null, events: [] })),
  markChipSuspect: vi.fn(),
}));
vi.mock("../timeline/brandRecovery", () => ({ recoverBrandAsset: async () => null }));

const DIR = "C:/proj";
const SVG = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="100"><rect width="100" height="100" fill="#f00"/></svg>`;
const ENGINES: readonly ExportEngine[] = ["file-sequence-v1", "partition-pipes-v1"];

let jobs: Awaited<ReturnType<typeof setupExport>>["jobs"] | null = null;

beforeEach(() => {
  __resetExportFlags();
  __setHeldOffByBuild(false);
  useAuth.setState({ profile: null });
  useExportJob.setState({ calibrations: [], modeRowOnScreen: null });
  // The drawing needs a browser (src/media/svgPicture.smoke.e2e.ts): here the real checks run on the real text, then a
  // stand-in PNG, since only where the picture is matters to the command.
  setSvgDrawer(async (text) => {
    const p = prepareSvg(text);
    if ("why" in p) return p;
    return { png: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), width: p.width, height: p.height };
  });
});
afterEach(async () => {
  setSvgDrawer(null);
  if (jobs) {
    for (const spec of jobs.submitted) cancelExport(spec.id);
    await Promise.all(jobs.submitted.map((spec) => whenExportEnds(spec.id)));
    jobs = null;
  }
  await whenExportsSettle();
  await whenExportTelemetrySettles();
  await resetTestDocuments();
  __resetExportQueue();
  __resetProjectJobs();
  __resetJobSupervisor();
  _resetAppCaches();
  __resetWorkGate();
  __resetExportFlags();
  __setHeldOffByBuild(null);
  useExportJob.setState({ calibrations: [], modeRowOnScreen: null });
  useExportJob.getState().setEngine("auto");
});

/** The kit's disk, made the desktop's: it describes a linked file without loading it (so the door stages it, as the
 *  desktop does) and keeps the bytes the door writes (the drawn PNG). */
function desktopDisk(fs: Any): void {
  const BIN = "\u0000bin:";
  const read = fs.readBytes.bind(fs);
  fs.appendBytes = async () => undefined;
  fs.writeBytes = async (p: string, b: Uint8Array) => {
    fs.files.set(joinPath(p), BIN + Array.from(b, (c) => String.fromCharCode(c)).join(""));
  };
  fs.readBytes = async (p: string) => {
    const v = fs.files.get(joinPath(p));
    if (typeof v === "string" && v.startsWith(BIN))
      return Uint8Array.from(v.slice(BIN.length), (c) => c.charCodeAt(0));
    return read(p);
  };
}

async function until(done: () => boolean, what: string): Promise<void> {
  for (let tick = 0; tick < 1000 && !done(); tick++) await settleTick();
  if (!done()) throw new Error(`never happened: ${what}`);
}

/** Import with `args` (the `files` on the person's disk first), place what came in after the kit's clip, export under
 *  `engine`, and return the reply, the library row and every part of the command the app process was handed. */
async function exported(
  engine: ExportEngine,
  files: Record<string, string>,
  args: Record<string, unknown>,
): Promise<{ imported: Any; row: Any; parts: string[][] }> {
  const t = await setupExport();
  jobs = t.jobs;
  desktopDisk(t.fs);
  for (const [p, text] of Object.entries(files)) await t.fs.writeTextFile(p, text);
  const base = t.nextPage();
  const imported = (await importMediaTool(
    args,
    agentToolContext(base, new AbortController().signal),
  )) as Any;
  expect(imported.ok, JSON.stringify(imported)).toBe(true);
  const placed = (await addClipsTool(
    { entries: [{ media_ref: imported.media_ref, timeline_in: 60, timeline_out: 90 }] },
    base,
  )) as Any;
  expect(placed.ok, JSON.stringify(placed)).not.toBe(false);
  useExportJob.getState().setEngine(engine);
  const reply = await t.exportNow();
  expect(reply.ok, JSON.stringify(reply)).toBe(true);
  await until(() => t.jobs.submitted.length > 0, "the export handed over");
  const spec: JobSpec = t.jobs.submitted[0];
  const catalog = JSON.parse(await t.fs.readTextFile(joinPath(DIR, "internals/library.json")));
  const row = catalog.clips.find((c: Any) => c.id === imported.media_ref);
  return { imported, row, parts: [spec.args, ...(spec.steps ?? [])] };
}

/** What the person's file was, what the library row points at, and the picture drawn from it. */
function expectThePngOnly(
  parts: string[][],
  row: Any,
  original: string,
  engine: ExportEngine,
): void {
  const source = row.external ? row.path : joinPath(DIR, row.path);
  const picture = joinPath(DIR, "internals/cache/proxies", imageProxyName(source));
  const all = parts.flat();
  expect(
    all.some((a) => a.includes(picture)),
    `${engine}: no part reads ${picture}\n${parts.map((p) => p.join(" ")).join("\n")}`,
  ).toBe(true);
  expect(
    all.filter((a) => a.includes(original) || a.includes(source)),
    `${engine}: a part reads the SVG`,
  ).toEqual([]);
  // Every part that reads the picture at all reads that one: a streamed export's parts each have their own inputs.
  for (const part of parts)
    if (part.some((a) => a.includes("/proxies/")))
      expect(
        part.some((a) => a.includes(picture)),
        engine,
      ).toBe(true);
}

describe("an SVG brought in by import_media however it is named is exported from its PNG, whole or streamed", () => {
  // A file can start with more notes than the door's first look holds (art-daddy/backlog#350).
  const NOTES = `<!--${"n".repeat(70 * 1024)}-->`;
  const CASES: [string, string, Record<string, unknown>, string?][] = [
    [
      "a path that ends in .svg, under a name of the agent's own",
      "D:/Brand/logo.svg",
      { source: { path: "D:/Brand/logo.svg" }, name: "Logo" },
    ],
    [
      "a path whose name does not end in .svg, named as one",
      "D:/Brand/mark",
      { source: { path: "D:/Brand/mark" }, name: "mark.svg" },
    ],
    [
      "a path whose name does not end in .svg, typed as one only",
      "D:/Brand/badge",
      { source: { path: "D:/Brand/badge", mimeType: "image/svg+xml" } },
    ],
    [
      "a path whose file is named only '.svg', which no reader takes for an SVG's name",
      "D:/Brand/.svg",
      { source: { path: "D:/Brand/.svg" } },
    ],
    [
      "a path with no extension, whose notes run past the door's first look",
      "D:/Brand/seal",
      { source: { path: "D:/Brand/seal" } },
      NOTES + SVG,
    ],
    [
      "a path under a picture's name, whose notes run past the door's first look",
      "D:/Brand/stamp.png",
      { source: { path: "D:/Brand/stamp.png" } },
      NOTES + SVG,
    ],
  ];
  for (const [what, original, args, text] of CASES)
    for (const engine of ENGINES)
      it(`${what}: ${engine}`, async () => {
        const { row, parts } = await exported(engine, { [original]: text ?? SVG }, args);
        expect(row.kind).toBe("image");
        // Read by every reader as what it is: a linked SVG keeps a name that says so, anything else was copied in under one.
        expect(isSvgStill(row.external ? row.path : joinPath(DIR, row.path)), row.path).toBe(true);
        expectThePngOnly(parts, row, original, engine);
      });

  for (const engine of ENGINES)
    it(`bytes under a name of the agent's own and a picture's kind: ${engine}`, async () => {
      const { row, parts } = await exported(
        engine,
        {},
        { source: { bytes: btoa(SVG) }, name: "Logo", kind: "image" },
      );
      expect(row.path).toMatch(/^library\/media_[0-9a-f]{12}\.svg$/);
      expectThePngOnly(parts, row, row.path, engine);
    });

  it("a damaged .svg under a name of the agent's own is refused in words, and nothing of it is kept", async () => {
    const t = await setupExport();
    jobs = t.jobs;
    desktopDisk(t.fs);
    await t.fs.writeTextFile(
      "D:/Brand/broken.svg",
      `<svg xmlns="http://www.w3.org/2000/svg"><g></svg>`,
    );
    const ctx = agentToolContext(t.nextPage(), new AbortController().signal);
    const r = (await importMediaTool(
      { source: { path: "D:/Brand/broken.svg" }, name: "Logo" },
      ctx,
    ).catch((e: unknown) => ({ ok: false, error: String((e as Error).message) }))) as Any;
    expect(r).toEqual({
      ok: false,
      error:
        "'Logo' can't be used as a picture: it is damaged or is not really an SVG picture. Use a complete copy, or " +
        "save it again from the app that made it.",
    });
    const catalog = joinPath(DIR, "internals/library.json");
    const rows = (await t.fs.exists(catalog))
      ? JSON.parse(await t.fs.readTextFile(catalog)).clips
      : [];
    expect(rows).toEqual([]);
    expect([...t.fs.files.keys()].filter((k) => k.includes("/proxies/"))).toEqual([]);
  });

  it("a file that starts like an SVG and is no SVG after all, or is too large to be one, is refused in words under any name", async () => {
    const t = await setupExport();
    jobs = t.jobs;
    desktopDisk(t.fs);
    await t.fs.writeTextFile("D:/Brand/page.png", NOTES + "<html><body>404</body></html>");
    await t.fs.writeTextFile(
      "D:/Brand/big.png",
      `<!--${"n".repeat(Math.round(16.8 * 1024 * 1024))}-->${SVG}`,
    );
    const ctx = agentToolContext(t.nextPage(), new AbortController().signal);
    const tryImport = (path: string) =>
      importMediaTool({ source: { path } }, ctx).catch((e: unknown) => ({
        ok: false,
        error: String((e as Error).message),
      }));
    expect(await tryImport("D:/Brand/page.png")).toEqual({
      ok: false,
      error:
        "'page.png' can't be used as a picture: it starts like an SVG picture, but what is in it is not one.",
    });
    expect(await tryImport("D:/Brand/big.png")).toEqual({
      ok: false,
      error:
        "'big.png' can't be used as a picture: it starts like an SVG picture, and at 16.8 MB it is larger than an " +
        "SVG picture can be (at most 16.0 MB).",
    });
    const catalog = joinPath(DIR, "internals/library.json");
    const rows = (await t.fs.exists(catalog))
      ? JSON.parse(await t.fs.readTextFile(catalog)).clips
      : [];
    expect(rows).toEqual([]);
  });
});
