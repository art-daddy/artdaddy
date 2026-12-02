// A join of rendered parts far over the 64 MiB read ceiling enters the library by reference
// (art-daddy/backlog#271). Real ffmpeg writes a few hundred MB; run_ffmpeg must return a media_ref
// for it with the bytes never read whole, and this process's memory must stay flat while it does.
// The store is the app's (ProjectStoreAccess over a disk that copies, hashes by streaming and renames
// natively, as the desktop does), so a whole read would meet the real ceiling. Filing copies the
// film, so the project holds it twice until its row is written, and once after.
import { createHash } from "node:crypto";
import { createReadStream, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ClientToolContext } from "./context";
import { probeMediaTool, runFfmpegTool } from "./media";
import {
  INTERNAL_DIR,
  MAX_HEAP_READ_BYTES,
  ProjectStoreAccess,
  joinPath,
  type FsLike,
} from "./store";
import {
  ff,
  have,
  installE2EDocuments,
  libRef,
  nodeFs,
  nodeRunner,
  openE2EDoc,
  resetE2EDocuments,
} from "./__e2e";

type Rec = Record<string, unknown>;

const W = 1280;
const H = 720;
const FPS = 30;
const PART_S = 2;
const PARTS = 3;
/** uyvy422 is 2 bytes a pixel, so the joined film's size is known before it is made. */
const FILM_BYTES = PARTS * PART_S * FPS * W * H * 2;

let root = "";
beforeAll(async () => {
  installE2EDocuments();
  root = await fsp.mkdtemp(path.join(os.tmpdir(), "artdaddy-bigjoin-"));
});
afterAll(async () => {
  await resetE2EDocuments();
  await fsp.rm(root, { recursive: true, force: true });
});

async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

const mb = (n: number): string => `${(n / 1024 / 1024).toFixed(1)} MB`;

/** Bytes of every file under `dir`. */
async function folderBytes(dir: string): Promise<number> {
  let total = 0;
  for (const e of await fsp.readdir(dir, { withFileTypes: true }).catch(() => [])) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) total += await folderBytes(full);
    else
      total += await fsp.stat(full).then(
        (s) => s.size,
        () => 0,
      );
  }
  return total;
}

describe("run_ffmpeg output over the read ceiling (real ffmpeg)", () => {
  it("joins parts into a film of a few hundred MB that lands in the library by reference, never read whole", async () => {
    expect(await have("ffmpeg")).toBe(true);
    expect(FILM_BYTES).toBeGreaterThan(4 * MAX_HEAP_READ_BYTES);
    const dir = joinPath(root, "bigjoin");
    await nodeFs.mkdir(dir);
    await openE2EDoc(dir);
    const wholeReads: string[] = [];
    // The project's size is sampled right after each copy and move: the moments it can peak.
    let peakDisk = 0;
    const sampleDisk = async () => {
      peakDisk = Math.max(peakDisk, await folderBytes(dir));
    };
    const disk: FsLike = {
      ...nodeFs,
      readBytes: (p) => {
        wholeReads.push(p);
        return nodeFs.readBytes!(p);
      },
      copyFile: async (from, to) => {
        await nodeFs.copyFile!(from, to);
        await sampleDisk();
      },
      rename: async (from, to) => {
        await nodeFs.rename!(from, to);
        await sampleDisk();
      },
    };
    const ctx: ClientToolContext = { store: new ProjectStoreAccess(dir, disk), runner: nodeRunner };

    const refs: string[] = [];
    for (let i = 0; i < PARTS; i++) {
      const part = joinPath(dir, `part${i + 1}.mp4`);
      await ff([
        "-y",
        "-f",
        "lavfi",
        "-i",
        `testsrc2=size=${W}x${H}:rate=${FPS}:duration=${PART_S}`,
        "-f",
        "lavfi",
        "-i",
        `sine=frequency=${440 + 110 * i}:duration=${PART_S}`,
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-pix_fmt",
        "yuv420p",
        "-c:a",
        "aac",
        "-shortest",
        part,
      ]);
      refs.push(await libRef(ctx, part, "video"));
    }
    const streams = refs.map((_, i) => `[${i}:v][${i}:a]`).join("");
    const args = [
      ...refs.flatMap((_, i) => ["-i", `{in${i}}`]),
      "-filter_complex",
      `${streams}concat=n=${PARTS}:v=1:a=1[v][a]`,
      "-map",
      "[v]",
      "-map",
      "[a]",
      "-c:v",
      "rawvideo",
      "-pix_fmt",
      "uyvy422",
      "-c:a",
      "pcm_s16le",
      "{out}",
    ];

    const before = process.memoryUsage();
    const diskBefore = await folderBytes(dir);
    peakDisk = diskBefore;
    let peakRss = before.rss;
    let peakExternal = before.external;
    const sample = setInterval(() => {
      const m = process.memoryUsage();
      peakRss = Math.max(peakRss, m.rss);
      peakExternal = Math.max(peakExternal, m.external);
    }, 5);
    let r: Rec;
    try {
      r = await runFfmpegTool({ inputs: refs, args, output_name: "joined.mov" }, ctx);
    } finally {
      clearInterval(sample);
    }
    const after = process.memoryUsage();
    const diskAfter = await folderBytes(dir);

    expect(r.ok, JSON.stringify(r)).toBe(true);
    const ref = String(r.media_ref);
    expect(ref).toMatch(/^media_[0-9a-f]{12}$/);
    expect(r.kind).toBe("video");
    expect((r.video as Rec).width).toBe(W);
    expect(Number(r.duration_s)).toBeCloseTo(PARTS * PART_S, 0);

    // The library holds the whole film under its content address, and its catalog row says so.
    const file = await ctx.store.resolveMediaRef(ref);
    expect(file).toBe(joinPath(dir, "library", `${ref}.mov`));
    const size = (await fsp.stat(file!)).size;
    expect(size).toBeGreaterThanOrEqual(FILM_BYTES);
    expect((await sha256(file!)).slice(0, 12)).toBe(ref.slice("media_".length));
    const catalog = JSON.parse(
      await fsp.readFile(joinPath(dir, INTERNAL_DIR, "library.json"), "utf8"),
    ) as { clips: Rec[] };
    expect(catalog.clips.find((c) => c.id === ref)).toMatchObject({
      path: `library/${ref}.mov`,
      kind: "video",
      size_bytes: size,
    });
    // Once its row is in, the execution's own folder is gone: the film is on the disk once.
    expect(await fsp.readdir(joinPath(dir, INTERNAL_DIR, "cache", "ffmpeg"))).toEqual([]);
    // While it was filed the project held it twice (what ffmpeg wrote, and its copy for the library),
    // never more; now it holds it once.
    const slack = 1024 * 1024;
    expect(peakDisk - diskBefore).toBeLessThanOrEqual(2 * size + slack);
    expect(diskAfter - diskBefore).toBeGreaterThanOrEqual(size);
    expect(diskAfter - diskBefore).toBeLessThan(size + slack);

    // Never read whole: no whole read of the output or of its library copy, and memory growth while
    // it was registered stays far below the size a whole read would hold at once.
    expect(wholeReads.filter((p) => /joined\.mov|\/library\//.test(p))).toEqual([]);
    console.info(
      `joined film ${mb(size)}: rss ${mb(before.rss)} before, ${mb(peakRss)} peak, ${mb(after.rss)} after; ` +
        `external ${mb(before.external)} before, ${mb(peakExternal)} peak, ${mb(after.external)} after; ` +
        `project on disk +${mb(peakDisk - diskBefore)} at the peak, +${mb(diskAfter - diskBefore)} after`,
    );
    expect(peakExternal - before.external).toBeLessThan(size / 2);
    expect(peakRss - before.rss).toBeLessThan(size / 2);

    // The ref is what every other tool takes.
    const probe = (await probeMediaTool({ media_ref: ref }, ctx)) as Rec;
    expect(probe.ok, JSON.stringify(probe)).toBe(true);
    expect(Number(probe.duration_s)).toBeCloseTo(PARTS * PART_S, 0);
  });
});
