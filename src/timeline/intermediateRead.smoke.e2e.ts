// A streamed export's final step reads the producers' lossless intermediate on several threads when the graphics chip encodes, and on one when the
// processor (x264) does (art-daddy/backlog#474).
//
// The streamed engine (partition-pipes-v1) draws each part of the timeline in a producer that writes a lossless FFV1 intermediate, and a final
// command reads it back and encodes the delivered file. That read ran on ONE decoder thread and set the time of a streamed export the chip
// encodes (on a 30-second 4K cut its one thread ran at 100% of a core for nearly the whole export, art-daddy/backlog#220); now such a final reads
// on as many threads as the producers cut slices. A final x264 encodes keeps its one thread: x264 is its slowest stage, and the read on four
// threads made the 4K x264 export about 6% slower in the real app (QA of art-daddy/artdaddy#140). Four slices then capped the chip's read at four
// threads, all four at 100% of a core for most of the export, so the producers cut at least eight. Judged on what the processes did and made,
// never on the command's text, for a real export through the export door (a processor export, which every machine can run):
//   - HOW THE INTERMEDIATE IS CUT: every part the producers wrote is cut into at least eight slices, read from the file's own header (ffv1's
//     grid of columns by rows), and into exactly the count the final reads on when the chip encodes;
//   - WHERE THE READ RUNS: the final command the export hands the app process, run by the shipped ffmpeg, reads on one thread and puts most of
//     the work on it; the same command reading on the producers' slices, as a final the chip encodes reads, spreads it over them (no thread
//     does more than about a sixth of it, which a read on four threads cannot do);
//   - THE SAME FILE: the file of the read on the producers' slices is byte for byte the delivered file, so the frames handed to the encoder do
//     not depend on the read's threads;
//   - MEMORY: the faster read holds at most about two frames more (a decoded frame and its packet) for each slice past the first, never more.
// That a final the chip encodes is BUILT with the slices' threads is pinned by render.test.ts and, where a chip works, by
// intermediateReadShapes.smoke.e2e.ts (each chip shape's read equals its producers' slices, and its file the one-thread read's).
// The picture is a still frame of noise on a 1080p canvas, delivered at 480p: ffv1 decodes every pixel of every 1080p frame of the intermediate,
// while x264 encodes a quarter of the pixels of a picture that does not change, so the read is most of the final's work and the reading can tell
// where it ran. The steps here hand the intermediate over in files (the app hands it over a pipe); what reads it is the same command.
//   npx vitest run --config vitest.smoke.config.ts src/timeline/intermediateRead.smoke.e2e.ts
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import os from "node:os";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { useExportJob } from "../store/exportJob";
import { FakeJobs } from "../test/fakeJobs";
import { busiestShare, threadWatch, type ThreadUse } from "../test/processThreads";
import { shippedSidecar } from "../test/sidecars";
import { ffmpegPolicy } from "../tools/ffmpegPolicy";
import { __resetJobSupervisor, __setJobSupervisor, type JobSpec } from "../tools/jobSupervisor";
import { joinPath } from "../tools/store";
import {
  ff,
  installE2EDocuments,
  libRef,
  mkCtx,
  nodeFs,
  nodeRunner,
  openE2EDoc,
  resetE2EDocuments,
} from "../tools/__e2e";
import { ensureTimeline } from "./engine";
import { localDeliveryPort, whenExportEnds, whenExportsSettle } from "./exportQueue";
import { setCanvasTool } from "./ops";
import { addClipsTool } from "./placement";
import { exportTimelineTool } from "./render";

type Rec = Record<string, unknown>;

const ROOT = joinPath(os.tmpdir(), `artdaddy-intermediate-read-${Date.now()}`);
const W = 1920;
const H = 1080;
const FPS = 30;
const SECONDS = 3;
const FRAME_BYTES = (W * H * 3) / 2;
const CONCAT_INPUT = ["-f", "concat", "-safe", "1", "-i", "segments.ffconcat"];

beforeAll(async () => {
  installE2EDocuments();
  await nodeFs.mkdir(ROOT);
});
afterAll(async () => {
  await whenExportsSettle();
  __resetJobSupervisor();
  useExportJob.setState({ engine: "auto" });
  await resetE2EDocuments();
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

interface Watched {
  code: number | null;
  stderr: string;
  use: ThreadUse;
}

/** Run one ffmpeg command as the app runs it (the app's rules applied where it is spawned), reading its threads until it ends. */
async function watched(args: string[], cwd: string): Promise<Watched> {
  const watch = await threadWatch();
  const child = spawn(shippedSidecar("ffmpeg") ?? "ffmpeg", ffmpegPolicy("ffmpeg", args), {
    cwd,
    windowsHide: true,
  });
  let stderr = "";
  child.stdout.on("data", () => undefined);
  child.stderr.on("data", (chunk) => (stderr += String(chunk)));
  const code = await new Promise<number | null>((resolve) => {
    child.on("error", (error) => {
      stderr += String(error);
      resolve(-1);
    });
    child.on("close", resolve);
    if (child.pid !== undefined) watch.attach(child.pid);
  });
  return { code, stderr, use: await watch.done() };
}

/** Where the final reads the intermediate: the index of the decoder thread count before its concat input. */
function readThreadsAt(args: readonly string[]): number {
  const at = args.findIndex((_, index) =>
    CONCAT_INPUT.every((token, offset) => args[index + offset] === token),
  );
  expect(at, "the final reads the intermediate through segments.ffconcat").toBeGreaterThan(1);
  expect(args[at - 2], "the read names its decoder threads").toBe("-threads:v");
  return at - 1;
}

const sha256 = async (file: string): Promise<string> =>
  createHash("sha256")
    .update(await fsp.readFile(file))
    .digest("hex");

async function frameHashes(file: string): Promise<string[]> {
  const r = await nodeRunner.run("ffmpeg", [
    "-v",
    "error",
    "-i",
    file,
    "-map",
    "0:v",
    "-f",
    "framemd5",
    "-",
  ]);
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  return r.stdout
    .split(/\r?\n/)
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.split(",").at(-1)!.trim());
}

/** The grid of slices ffv1 cut an intermediate into, read from the file's own header: the line ffv1's decoder prints at debug level,
 *  `global: ver:3.4, ... slices:<columns>x<rows> ...`. */
async function sliceGrid(file: string): Promise<{ columns: number; rows: number }> {
  const r = await nodeRunner.run("ffmpeg", [
    "-debug",
    "pict",
    "-loglevel",
    "debug",
    "-i",
    file,
    "-frames:v",
    "1",
    "-f",
    "null",
    "-",
  ]);
  const grid = /global: ver:[\d.]+,.* slices:(\d+)x(\d+)/.exec(r.stderr);
  expect(r.code, r.stderr.slice(-600)).toBe(0);
  expect(grid, `ffv1's header of ${file}: ${r.stderr.slice(0, 1200)}`).not.toBeNull();
  return { columns: Number(grid![1]), rows: Number(grid![2]) };
}

describe("the streamed final's read of its intermediate", () => {
  it("runs on one thread for a processor export, and on the producers' slices (at least eight, as the files are cut) makes the same file over them, holding only a few frames more", async () => {
    const dir = joinPath(ROOT, "still-noise");
    await nodeFs.mkdir(dir);
    await openE2EDoc(dir);
    const ctx = mkCtx(dir);
    const source = joinPath(dir, "noise.mp4");
    await ff([
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `color=c=0x808080:s=${W}x${H}:r=${FPS}:d=${SECONDS},format=yuv420p,noise=alls=30:allf=u`,
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "8",
      "-g",
      "600",
      source,
    ]);
    await ensureTimeline(ctx.store);
    expect(((await setCanvasTool({ width: W, height: H, fps: FPS }, ctx)) as Rec).ok).toBe(true);
    const placed = (await addClipsTool(
      {
        entries: [
          {
            media_ref: await libRef(ctx, source, "video"),
            timeline_in: 0,
            timeline_out: SECONDS * FPS,
            with_audio: false,
          },
        ],
      },
      ctx,
    )) as Rec;
    expect(placed.ok, JSON.stringify(placed).slice(0, 400)).toBe(true);

    // The app process, played by this test: the producers write their parts, then the final reads them, once as the export built it and once
    // on the producers' slices (as a final the chip encodes reads), each into a file of its own and each watched.
    const parallelFile = joinPath(ROOT, "read-on-slices.mp4");
    const runs: {
      built?: Watched;
      parallel?: Watched;
      spec?: JobSpec;
      grids?: { columns: number; rows: number }[];
    } = {};
    const jobs = new FakeJobs();
    jobs.delivery = localDeliveryPort(ctx.store);
    jobs.onStart = async (spec) => {
      try {
        runs.spec = spec;
        const cwd = spec.cwd!;
        const commands = [spec.args, ...(spec.steps ?? [])];
        const final = commands.pop()!;
        for (const producer of commands) {
          const made = await nodeRunner.run("ffmpeg", producer, undefined, cwd);
          if (made.code !== 0) return jobs.exit(spec.id, made.code, made.stderr);
        }
        // Each producer writes its part into the file its command names last.
        runs.grids = [];
        for (const producer of commands)
          runs.grids.push(await sliceGrid(joinPath(cwd, producer[producer.length - 1])));
        const slices = spec.args[spec.args.indexOf("-slices") + 1];
        const parallel = [...final];
        parallel[readThreadsAt(parallel)] = slices;
        parallel[parallel.length - 1] = parallelFile;
        runs.parallel = await watched(parallel, cwd);
        runs.built = await watched(final, cwd);
        jobs.exit(spec.id, runs.built.code, runs.built.stderr);
      } catch (error) {
        jobs.exit(spec.id, -1, String(error));
      }
    };
    __setJobSupervisor(jobs);
    useExportJob.setState({ engine: "partition-pipes-v1" });

    const res = (await exportTimelineTool(
      { name: "still-noise", resolution: "480p" },
      { ...ctx, exportMode: "quality" },
    )) as Rec;
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const ended = await whenExportEnds(String(res.job_id));
    expect(ended?.state, JSON.stringify(ended)).toBe("done");
    expect(runs.spec?.meta.renderTransport, "a streamed export").toBe("partition-pipes-v1");
    const { built, parallel } = runs;
    expect(parallel?.code, parallel?.stderr.slice(-600)).toBe(0);
    expect(built?.code, built?.stderr.slice(-600)).toBe(0);
    // A processor export: its final encodes on x264, and reads its intermediate on one thread, as before #474.
    const final = [runs.spec!.args, ...(runs.spec!.steps ?? [])].at(-1)!;
    expect(final[final.lastIndexOf("-c:v") + 1], "a processor export").toBe("libx264");
    expect(final[readThreadsAt(final)], "the processor export's own read").toBe("1");

    // The same file: every frame, and every byte (the encoder's own thread count did not move, so identical frames make identical bytes).
    const delivered = await ctx.store.exportPath("still-noise.mp4");
    const frames = await frameHashes(delivered);
    expect(frames).toHaveLength(SECONDS * FPS);
    expect(frames).toEqual(await frameHashes(parallelFile));
    expect(await sha256(delivered)).toBe(await sha256(parallelFile));

    // Where the read ran. The export's own read shows the reading can tell: most of that final's work on one thread.
    const label = (use: ThreadUse) =>
      JSON.stringify({
        samples: use.samples,
        threadsMs: use.threadsMs.map(Math.round),
        peakBytes: use.peakBytes,
      });
    const builtShare = busiestShare(built!.use);
    const parallelShare = busiestShare(parallel!.use);
    console.log(
      `[intermediate read] as built (one thread): busiest ${builtShare.toFixed(2)} ${label(built!.use)}; on the slices: busiest ${parallelShare.toFixed(2)} ${label(parallel!.use)}`,
    );
    expect(built!.use.samples, "the built read was read while it ran").toBeGreaterThan(0);
    expect(parallel!.use.samples, "the read on the slices was read while it ran").toBeGreaterThan(
      0,
    );
    expect(builtShare, `the export's own read: ${label(built!.use)}`).toBeGreaterThan(0.6);
    // On the producers' slices the read spreads over them: no thread does more than about a sixth of the work, which four read threads (a
    // quarter each, 0.22 to 0.23 measured on Windows, Linux and macOS) cannot do.
    expect(parallelShare, `the read on the slices: ${label(parallel!.use)}`).toBeLessThan(0.18);

    // How the intermediate is cut, read from each part's own header: at least eight slices, and the count the final reads on when the chip
    // encodes, in every part.
    const sliced = runs.spec!.args[runs.spec!.args.indexOf("-slices") + 1];
    expect(runs.grids?.length, "every part's header was read").toBeGreaterThan(0);
    for (const grid of runs.grids!) {
      expect(grid.columns * grid.rows, JSON.stringify(runs.grids)).toBe(Number(sliced));
      expect(grid.columns * grid.rows, JSON.stringify(runs.grids)).toBeGreaterThanOrEqual(8);
    }

    // Memory: the faster read holds at most about two frames more (a decoded frame and its packet) for each slice past the first, whatever
    // the machine's processor count, and nothing else grows with it.
    expect(Number(sliced), "the producers sliced the intermediate").toBeGreaterThan(1);
    if (built!.use.peakBytes !== null && parallel!.use.peakBytes !== null) {
      expect(parallel!.use.peakBytes - built!.use.peakBytes).toBeLessThanOrEqual(
        (Number(sliced) - 1) * 2 * FRAME_BYTES + 32 * 2 ** 20,
      );
    }
  }, 300_000);
});
