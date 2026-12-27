// QA of art-daddy/backlog#271 (art-daddy/artdaddy#62), on real files with the shipped ffmpeg. What crop_image and
// clip_video make, and what a folder given to import_media holds, reaches the library whatever its size; a small
// output is filed exactly as a whole read filed it; and what a tool made but never filed is not left in the project.
// The store is the app's (ProjectStoreAccess) over a disk that hashes by streaming, copies and renames natively, as
// the desktop does (nodeFs), so a whole read meets the real 64 MiB ceiling. The builder's run_ffmpeg join is
// media.bigOutput.smoke.e2e.ts; the real app over MCP is e2e/desktop/media-library/bigOutput.mjs.
//
// ARTDADDY_QA_RECORD=<file> writes what the small-output case filed (reply, catalog row, library bytes) to that file,
// so the same case run on the code before the change can be compared with it.
import { createHash, randomBytes } from "node:crypto";
import { createReadStream, promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ClientToolContext } from "./context";
import { importMediaTool } from "./import";
import { clipVideoTool, cropImageTool, runFfmpegTool } from "./media";
import { sweepArtifactCache } from "./mediaGc";
import { sweepProjectTemps } from "./projectTemps";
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

let root = "";
beforeAll(async () => {
  installE2EDocuments();
  root = path.resolve("reports", "qa", "media-library", `smoke-${process.pid}-${Date.now()}`);
  await fsp.mkdir(root, { recursive: true });
});
afterAll(async () => {
  await resetE2EDocuments();
  await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

async function sha256(file: string): Promise<string> {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk as Buffer);
  return hash.digest("hex");
}

/** Every file under `dir`, with its size, relative to `dir` with forward slashes. */
async function filesUnder(dir: string): Promise<{ rel: string; size: number }[]> {
  const out: { rel: string; size: number }[] = [];
  const walk = async (d: string): Promise<void> => {
    for (const e of await fsp.readdir(d, { withFileTypes: true }).catch(() => [])) {
      const full = path.join(d, e.name);
      if (e.isDirectory()) await walk(full);
      else
        out.push({
          rel: path.relative(dir, full).replace(/\\/g, "/"),
          size: (await fsp.stat(full)).size,
        });
    }
  };
  await walk(dir);
  return out.sort((a, b) => a.rel.localeCompare(b.rel));
}

async function catalogRows(dir: string): Promise<Rec[]> {
  try {
    const cat = JSON.parse(await fsp.readFile(joinPath(dir, INTERNAL_DIR, "library.json"), "utf8"));
    return (cat.clips ?? []) as Rec[];
  } catch {
    return [];
  }
}

/** A project folder of its own with an open document, a store over the native-like disk and a record of every whole
 *  read the tools ask for. `disk` changes what the disk can do. */
async function project(
  name: string,
  disk: (base: FsLike) => FsLike = (b) => b,
  signal?: AbortSignal,
): Promise<{ dir: string; ctx: ClientToolContext; wholeReads: string[] }> {
  const dir = joinPath(root, name);
  await fsp.mkdir(dir, { recursive: true });
  await openE2EDoc(dir);
  const wholeReads: string[] = [];
  const spied: FsLike = {
    ...nodeFs,
    readBytes: (p) => {
      wholeReads.push(p.replace(/\\/g, "/"));
      return nodeFs.readBytes!(p);
    },
  };
  const ctx: ClientToolContext = {
    store: new ProjectStoreAccess(dir, disk(spied)),
    runner: nodeRunner,
    ...(signal ? { signal } : {}),
  };
  return { dir, ctx, wholeReads };
}

/** A video of 9 s that plays (H.264 at a constant 80 Mbit/s, red, green and blue thirds, a tone), about 90 MB: over
 *  the read ceiling the way a long camera file is, not by padding. */
async function bigVideo(file: string): Promise<void> {
  await ff([
    "-y",
    ...["-f", "lavfi", "-i", "color=c=red:s=640x360:r=30:d=3"],
    ...["-f", "lavfi", "-i", "color=c=lime:s=640x360:r=30:d=3"],
    ...["-f", "lavfi", "-i", "color=c=blue:s=640x360:r=30:d=3"],
    ...["-f", "lavfi", "-i", "sine=frequency=440:duration=9"],
    ...["-filter_complex", "[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]", "-map", "[v]", "-map", "3:a"],
    ...["-c:v", "libx264", "-preset", "ultrafast", "-g", "30", "-pix_fmt", "yuv420p"],
    ...["-b:v", "80M", "-minrate", "80M", "-maxrate", "80M", "-bufsize", "40M"],
    ...["-x264-params", "nal-hrd=cbr", "-c:a", "aac", "-shortest", "-movflags", "+faststart"],
    file,
  ]);
}

/** Three short parts that a join puts end to end (red, green, blue; 1 s each, 320x180, a tone), made bit-exact so two
 *  runs of the same join write the same bytes. */
async function smallParts(dir: string): Promise<string[]> {
  const parts: string[] = [];
  for (const [i, colour] of ["red", "lime", "blue"].entries()) {
    const part = joinPath(dir, `part${i + 1}.mp4`);
    await ff([
      "-y",
      ...["-f", "lavfi", "-i", `color=c=${colour}:s=320x180:r=30:d=1`],
      ...["-f", "lavfi", "-i", `sine=frequency=${440 + 110 * i}:duration=1`],
      ...["-c:v", "libx264", "-preset", "ultrafast", "-threads", "1", "-pix_fmt", "yuv420p"],
      ...["-c:a", "aac", "-shortest", "-fflags", "+bitexact", "-flags", "+bitexact"],
      ...["-map_metadata", "-1", part],
    ]);
    parts.push(part);
  }
  return parts;
}

/** The join of `refs` into one file: the concat filter, re-encoded bit-exact. */
function joinArgs(refs: string[], codec: string[]): string[] {
  const streams = refs.map((_, i) => `[${i}:v][${i}:a]`).join("");
  return [
    ...refs.flatMap((_, i) => ["-i", `{in${i}}`]),
    ...["-filter_complex", `${streams}concat=n=${refs.length}:v=1:a=1[v][a]`],
    ...["-map", "[v]", "-map", "[a]", ...codec],
    ...["-fflags", "+bitexact", "-flags", "+bitexact", "-map_metadata", "-1", "{out}"],
  ];
}

describe("media a tool makes, or a folder brings in, reaches the library whatever its size (real ffmpeg)", () => {
  let big = "";
  beforeAll(async () => {
    expect(await have("ffmpeg")).toBe(true);
    const footage = joinPath(root, "footage");
    await fsp.mkdir(footage, { recursive: true });
    big = joinPath(footage, "long take.mp4");
    await bigVideo(big);
  }, 180_000);

  it("import_media of a folder links a video over 64 MiB in place, beside a small one: nothing copied, nothing read whole", async () => {
    const bigSize = (await fsp.stat(big)).size;
    expect(bigSize).toBeGreaterThan(MAX_HEAP_READ_BYTES);
    const { dir, ctx, wholeReads } = await project("folder");
    const [small] = await smallParts(joinPath(root, "footage"));
    const r = (await importMediaTool({ source: { path: joinPath(root, "footage") } }, ctx)) as Rec;

    expect(r.ok, JSON.stringify(r)).toBe(true);
    expect(r.failed, "no file of the folder failed").toBeUndefined();
    const imported = r.imported as Rec[];
    const names = imported.map((e) => e.filename).sort();
    expect(names).toEqual(["long take.mp4", "part1.mp4", "part2.mp4", "part3.mp4"]);

    const rows = await catalogRows(dir);
    const bigRow = rows.find((c) => c.filename === "long take.mp4");
    expect(bigRow).toMatchObject({
      id: `media_${(await sha256(big)).slice(0, 12)}`,
      path: big.replace(/\\/g, "/"),
      external: true,
      kind: "video",
      size_bytes: bigSize,
    });
    expect(rows.find((c) => c.filename === "part1.mp4")).toMatchObject({
      path: small.replace(/\\/g, "/"),
      external: true,
    });
    // Linked where they lie: the project holds no copy of any of them, and nothing was read whole.
    expect(await filesUnder(joinPath(dir, "library"))).toEqual([]);
    expect(wholeReads.filter((p) => /long take\.mp4$/.test(p))).toEqual([]);
  });

  it("crop_image: a crop over 64 MiB is filed in the library by reference, decodes at its size, and leaves nothing behind", async () => {
    const { dir, ctx, wholeReads } = await project("crop");
    // A picture of pure noise, so its PNG cannot shrink below the read ceiling: 7000x4000, about 84 MB.
    const raw = joinPath(root, "footage", "noise.rgb");
    await fsp.writeFile(raw, randomBytes(7000 * 4000 * 3));
    const picture = joinPath(root, "footage", "noise.png");
    await ff([
      ...["-y", "-f", "rawvideo", "-pix_fmt", "rgb24", "-s", "7000x4000", "-i", raw],
      ...["-frames:v", "1", "-compression_level", "1", picture],
    ]);
    await fsp.rm(raw);
    const src = await libRef(ctx, picture, "image");

    const r = (await cropImageTool(
      { media_ref: src, bbox: { x: 40, y: 30, w: 6900, h: 3900 } },
      ctx,
    )) as Rec;
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const ref = String(r.media_ref);
    expect(ref).toMatch(/^media_[0-9a-f]{12}$/);
    expect(r.size).toEqual({ w: 6900, h: 3900 });

    const file = await ctx.store.resolveMediaRef(ref);
    expect(file).toBe(joinPath(dir, "library", `${ref}.png`));
    const size = (await fsp.stat(file!)).size;
    expect(size).toBeGreaterThan(MAX_HEAP_READ_BYTES);
    expect((await sha256(file!)).slice(0, 12)).toBe(ref.slice("media_".length));
    expect((await catalogRows(dir)).find((c) => c.id === ref)).toMatchObject({
      path: `library/${ref}.png`,
      kind: "image",
      size_bytes: size,
    });
    // The delivered picture is the crop: ffprobe reads its size from the file itself.
    const probe = await nodeRunner.run("ffprobe", [
      ...["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height"],
      ...["-of", "csv=p=0", file!],
    ]);
    expect(probe.stdout.trim()).toBe("6900,3900");
    // On the disk once: no copy of it anywhere else in the project, and nothing read whole.
    expect((await filesUnder(dir)).filter((f) => f.size === size)).toEqual([
      { rel: `library/${ref}.png`, size },
    ]);
    expect(wholeReads.filter((p) => /\/library\/|\/crops\//.test(p))).toEqual([]);
  });

  it("clip_video (withdrawn from the agent; its code still runs): a cut over 64 MiB is filed by reference", async () => {
    const { dir, ctx, wholeReads } = await project("cut");
    const src = await libRef(ctx, big, "video");
    const r = (await clipVideoTool(
      { media_ref: src, start_s: 0, end_s: 8, output_name: "long cut.mp4" },
      ctx,
    )) as Rec;
    expect(r.ok, JSON.stringify(r)).toBe(true);
    const ref = String(r.media_ref);
    const file = await ctx.store.resolveMediaRef(ref);
    expect(file).toBe(joinPath(dir, "library", `${ref}.mp4`));
    const size = (await fsp.stat(file!)).size;
    expect(size).toBeGreaterThan(MAX_HEAP_READ_BYTES);
    expect((await sha256(file!)).slice(0, 12)).toBe(ref.slice("media_".length));
    const probe = await nodeRunner.run("ffprobe", [
      ...["-v", "error", "-show_entries", "format=duration", "-of", "csv=p=0", file!],
    ]);
    expect(Number(probe.stdout.trim())).toBeGreaterThan(7.5);
    expect((await filesUnder(dir)).filter((f) => f.size === size)).toEqual([
      { rel: `library/${ref}.mp4`, size },
    ]);
    expect(wholeReads.filter((p) => /\/library\/|\/cuts\//.test(p))).toEqual([]);
  });

  it("a small run_ffmpeg output gets the same reply, catalog row and library bytes as when it was read whole", async () => {
    const outcome = async (name: string, disk?: (b: FsLike) => FsLike) => {
      const { dir, ctx } = await project(name, disk);
      const refs: string[] = [];
      for (const part of await smallParts(dir)) refs.push(await libRef(ctx, part, "video"));
      const reply = (await runFfmpegTool(
        {
          inputs: refs,
          output_name: "joined small.mp4",
          args: joinArgs(refs, [
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-threads",
            "1",
            "-c:a",
            "aac",
          ]),
        },
        ctx,
      )) as Rec;
      expect(reply.ok, JSON.stringify(reply)).toBe(true);
      const ref = String(reply.media_ref);
      const row = { ...(await catalogRows(dir)).find((c) => c.id === ref) };
      delete row.added_at;
      const file = joinPath(dir, "library", `${ref}.mp4`);
      return {
        reply,
        row,
        library: { size: (await fsp.stat(file)).size, sha256: await sha256(file) },
        left: (await filesUnder(joinPath(dir, INTERNAL_DIR, "cache"))).map((f) => f.rel),
      };
    };
    // The native disk copies and hashes the output; the other reads it whole, as every output was before.
    const native = await outcome("small-native");
    const whole = await outcome("small-whole", (b) => {
      const reads = { ...b };
      delete reads.copyFile;
      delete reads.probeMedia;
      return reads;
    });
    if (process.env.ARTDADDY_QA_RECORD)
      await fsp.writeFile(process.env.ARTDADDY_QA_RECORD, JSON.stringify(native, null, 2));

    expect(native.library.size).toBeLessThan(MAX_HEAP_READ_BYTES);
    expect(native.reply).toEqual(whole.reply);
    expect(native.row).toEqual(whole.row);
    expect(native.library).toEqual(whole.library);
    expect(native.reply.media_ref).toBe(`media_${native.library.sha256.slice(0, 12)}`);
    expect(native.left, "the output is in the library once, nothing of it in the cache").toEqual(
      [],
    );
  });

  it("Stop while a finished output is handed to the library: no row, and nothing of it is left once the project closes", async () => {
    const stop = new AbortController();
    // The person presses Stop as the hand-over begins: ffmpeg has finished, and the app starts filing its output (it
    // copies the file for the library; for a while during art-daddy/artdaddy#62 it moved it instead, and before #62 it
    // read it whole).
    const output = /joined stopped\.mov$/;
    const { dir, ctx } = await project(
      "stopped",
      (b) => ({
        ...b,
        probeMedia: async (p, head) => {
          if (output.test(p)) stop.abort();
          return b.probeMedia!(p, head);
        },
        copyFile: async (from, to) => {
          if (output.test(from)) stop.abort();
          return b.copyFile!(from, to);
        },
        readBytes: async (p) => {
          if (output.test(p)) stop.abort();
          return b.readBytes!(p);
        },
      }),
      stop.signal,
    );
    const refs: string[] = [];
    for (const part of await smallParts(dir)) refs.push(await libRef(ctx, part, "video"));
    const rowsBefore = (await catalogRows(dir)).length;
    const outcome = await runFfmpegTool(
      {
        inputs: refs,
        output_name: "joined stopped.mov",
        args: joinArgs(refs, ["-c:v", "rawvideo", "-pix_fmt", "uyvy422", "-c:a", "pcm_s16le"]),
      },
      ctx,
    ).then(
      (r) => r as Rec,
      (e: unknown) => ({ ok: false, threw: String(e) }) as Rec,
    );
    expect(stop.signal.aborted, "Stop arrived during the hand-over").toBe(true);
    expect(outcome.ok, JSON.stringify(outcome)).not.toBe(true);
    expect((await catalogRows(dir)).length, "no row for the stopped output").toBe(rowsBefore);

    // The project closes: the same clean-ups the app runs then, with the clock past their "still being written" wait.
    const later = () => Date.now() + 24 * 60 * 60 * 1000;
    await sweepArtifactCache(ctx.store);
    await sweepProjectTemps(ctx.store, later);
    const left = (await filesUnder(dir)).filter((f) => /joined stopped|\.library$/.test(f.rel));
    expect(
      left,
      "the stopped output (a join of several GB in real use) stays in the project for good",
    ).toEqual([]);
  });
});
