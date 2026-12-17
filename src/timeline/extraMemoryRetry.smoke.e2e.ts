// An export that spent extra memory for speed and ran out of memory (the system ended its worker for memory) is started again once, by
// itself, on today's command, and delivers today's frames (art-daddy/backlog#474, the retry that every later fix of its phase 2 relies on).
//
// When the graphics chip encodes, the streamed engine's final step reads its lossless intermediate on as many threads as the producers cut it
// into slices: faster, and a few frames hungrier (a 4K chip export: +6.4% and +7.1% of its memory on 4 threads, measured for #140; more on
// the 8 slices the producers cut since #148). Today's command, the one every export before #474 ran, reads it on one thread. Judged on what
// the processes did and made, for a real export through the export door,
// with the shipped ffmpeg; FakeJobs plays the app process, and the system as a PC short of memory: it ends a worker over a forced low cap
// (no export this small runs a PC out of memory). The export runs on the chip (this PC's chip is said
// to have passed its test); the app process played here encodes every final on x264 instead, one thread, the same settings each time,
// because no runner has the chip: what this test is about happens before the encoder (the read and its memory, the stop, the restart), and a
// deterministic encoder turns equal frames into equal files:
//   - THE CAP: set between what today's command and the faster read need, as measured here: the read on one thread and the read as built, on
//     the same intermediate, each with ffmpeg's own peak (-benchmark maxrss: the commit charge on Windows, the resident size elsewhere). The cap
//     holds the final command, the one the setting changes most; the restart's producers differ from the first attempt's only in their slices
//     (today's 4 instead of 8, on as many threads) and in drawing the clip the first attempt joined (fix 4), which decode to the same frames.
//   - THE STOP: the first attempt's final peaks over the cap, and the job ends as the app process ends one whose worker the system ended for
//     memory, in its words (since 16 Dec 2026 the app itself stops no export for memory).
//   - THE RESTART: the app starts the same export again by itself, once, on today's command (the read on one thread, the producers' 4
//     slices), which stays under the cap and is delivered.
//   - TODAY'S FRAMES: every frame of the delivered file is the frame today's command makes, and the file is byte for byte today's.
//   - WHAT IS SAID AND KEPT: one export, its second attempt, restarted as a gentler setting in the words of a memory restart; the stop is kept.
// The picture is a moving test pattern on a 2560 x 1440 canvas for one second, delivered at 480p: a frame large enough for the read's extra
// frames to stand clear of any noise in the peak, and few of them. A processor export of the same project spends extra memory too, in its
// producers' 8 slices (its final reads on one thread since #140's round 2), and is started again on the producers' 4 the same way:
// render.test.ts and exportAutoRestart.test.ts pin that; this test plays the chip's export, where the read is the larger part.
// Its one clip fills the canvas and decodes opaque, so the export joins it as its own picture (fix 4, joinSpans.ts) and the restart,
// today's command, draws it over the black picture: the same frames.
//   npx vitest run --config vitest.smoke.config.ts src/timeline/extraMemoryRetry.smoke.e2e.ts
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import os from "node:os";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { useExportJob } from "../store/exportJob";
import { FakeJobs } from "../test/fakeJobs";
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
import { chipVideoArgs } from "./exportEncoder";
import {
  listExportRecords,
  localDeliveryPort,
  restartDecisions,
  restartWords,
  whenExportEnds,
  whenExportTelemetrySettles,
  whenExportsSettle,
} from "./exportQueue";
import { setCanvasTool } from "./ops";
import { addClipsTool } from "./placement";
import { exportTimelineTool } from "./render";

type Rec = Record<string, unknown>;

const ROOT = joinPath(os.tmpdir(), `artdaddy-extra-memory-retry-${Date.now()}`);
const W = 2560;
const H = 1440;
const FPS = 30;
const SECONDS = 1;
const CONCAT_INPUT = ["-f", "concat", "-safe", "1", "-i", "segments.ffconcat"];
/** What the export's final asks of the chip (the export's quality is the default, medium): the codec, its picture format and its rate. */
const CHIP = chipVideoArgs("amd", "medium");

// This PC's graphics chip passed its test at every size, so the app's own rule puts a Fast export on it.
vi.mock("./chipTest", async (importOriginal) => {
  const real = await importOriginal<typeof import("./chipTest")>();
  return {
    ...real,
    findChip: vi.fn(async (sizeClass: import("./exportEncoder").SizeClass) => ({
      chip: {
        maker: "amd" as const,
        adapter: { maker: "amd" as const, device: "smoke", driver: "0" },
        sizeClass,
        ok: true as const,
        result: "passed" as const,
        ssimMilli: 0,
        ms: 0,
      },
      events: [],
    })),
    markChipSuspect: vi.fn(),
  };
});

/** A final the chip would encode, encoded on x264 instead (one thread, fixed settings): the app process played here has no chip. The read and
 *  everything before the encoder are the command's own. */
function onX264(final: readonly string[]): string[] {
  const at = final.lastIndexOf("-c:v");
  expect(final[at + 1], "the final encodes on the chip").toBe(CHIP.codec);
  const rate = final.findIndex(
    (_, index) => index > at && CHIP.rate.every((arg, offset) => final[index + offset] === arg),
  );
  expect(rate, "the chip's rate options follow its codec").toBeGreaterThan(at);
  const out = [...final];
  out.splice(rate, CHIP.rate.length, "-threads:v", "1", "-preset", "ultrafast", "-crf", "18");
  out[at + 1] = "libx264";
  out[out.indexOf("-pix_fmt", at) + 1] = "yuv420p";
  return out;
}

beforeAll(async () => {
  installE2EDocuments();
  await nodeFs.mkdir(ROOT);
});
afterAll(async () => {
  await whenExportsSettle();
  __resetJobSupervisor();
  useExportJob.setState({ engine: "auto", calibrations: [] });
  await resetE2EDocuments();
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

interface Run {
  code: number | null;
  stderr: string;
  /** ffmpeg's own peak (`-benchmark`), in the unit it prints it in: the same for every run on one machine. */
  peak: number;
}

/** Run one ffmpeg command as the app runs it (the app's rules applied where it is spawned), with ffmpeg's own peak memory (its `-benchmark`
 *  line is printed at the info level, so the command's own quieter level is raised to it: neither changes a byte of what is made). */
function measured(args: string[], cwd: string): Promise<Run> {
  const level = args.indexOf("-loglevel");
  const spoken = level < 0 ? args : args.map((arg, index) => (index === level + 1 ? "info" : arg));
  return new Promise((resolve) => {
    const child = spawn(
      shippedSidecar("ffmpeg") ?? "ffmpeg",
      ffmpegPolicy("ffmpeg", ["-benchmark", ...spoken]),
      { cwd, windowsHide: true },
    );
    let stderr = "";
    child.stdout.on("data", () => undefined);
    child.stderr.on("data", (chunk) => (stderr += String(chunk)));
    child.on("error", (error) => resolve({ code: -1, stderr: String(error), peak: Number.NaN }));
    child.on("close", (code) => {
      const bench = /maxrss=(\d+)\s*(?:KiB|kB)/.exec(stderr);
      resolve({ code, stderr, peak: bench ? Number(bench[1]) : Number.NaN });
    });
  });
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

describe("an export that spent extra memory for speed and stopped at the memory cap", () => {
  it("is started again once on today's command, which stays under the cap and delivers today's frames", async () => {
    const dir = joinPath(ROOT, "pattern");
    await nodeFs.mkdir(dir);
    await openE2EDoc(dir);
    const ctx = mkCtx(dir);
    const source = joinPath(dir, "pattern.mp4");
    await ff([
      "-y",
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      `testsrc2=s=${W}x${H}:r=${FPS}:d=${SECONDS}`,
      "-pix_fmt",
      "yuv420p",
      "-c:v",
      "libx264",
      "-preset",
      "ultrafast",
      "-crf",
      "18",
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

    // The app process, played by this test (every final encoded on x264, see the top). The first attempt measures today's command (its final
    // with the read on one thread, into a file of its own) and the final as built, sets the cap between them, and ends a job over it as the app
    // process ends one whose worker the system ended for memory. Every later attempt runs under that cap.
    const reference = joinPath(ROOT, "today.mp4");
    const seen: { spec: JobSpec; final: string[]; run?: Run }[] = [];
    const caps: { cap?: number; today?: Run } = {};
    const jobs = new FakeJobs();
    jobs.delivery = localDeliveryPort(ctx.store);
    jobs.onStart = async (spec) => {
      try {
        const cwd = spec.cwd!;
        const commands = [spec.args, ...(spec.steps ?? [])];
        const final = commands.pop()!;
        const attempt: (typeof seen)[number] = { spec, final };
        seen.push(attempt);
        for (const producer of commands) {
          const made = await nodeRunner.run("ffmpeg", producer, undefined, cwd);
          if (made.code !== 0) return jobs.exit(spec.id, made.code, made.stderr);
        }
        if (caps.cap === undefined) {
          const today = onX264(final);
          today[readThreadsAt(today)] = "1";
          today[today.length - 1] = reference;
          caps.today = await measured(today, cwd);
          expect(caps.today.code, caps.today.stderr.slice(-600)).toBe(0);
        }
        attempt.run = await measured(onX264(final), cwd);
        if (caps.cap === undefined) caps.cap = (caps.today!.peak + attempt.run.peak) / 2;
        if (attempt.run.code === 0 && attempt.run.peak > caps.cap) {
          // What the app process prints when the system ends a worker for memory (stream.rs): Windows ends it with STATUS_NO_MEMORY,
          // Linux's out-of-memory killer and macOS's memory kill with SIGKILL. Its peak in whole bytes.
          const sampled = Math.round(attempt.run.peak * 1024);
          const how =
            process.platform === "win32" ? "exit code: 0xc0000017" : "signal: 9 (SIGKILL)";
          return jobs.exit(
            spec.id,
            -1,
            `native render resident: ${JSON.stringify({ sampled_peak: sampled, workers_at_peak: [] })}\n` +
              `native streaming render failed: worker exited with ${how}\n`,
          );
        }
        jobs.exit(spec.id, attempt.run.code, attempt.run.stderr);
      } catch (error) {
        jobs.exit(spec.id, -1, String(error));
      }
    };
    __setJobSupervisor(jobs);
    useExportJob.setState({ engine: "partition-pipes-v1", calibrations: [] });

    const res = (await exportTimelineTool(
      { name: "pattern", resolution: "480p" },
      { ...ctx, exportMode: "fast" },
    )) as Rec;
    expect(res.ok, JSON.stringify(res)).toBe(true);
    const ended = await whenExportEnds(String(res.job_id));
    await whenExportsSettle();
    await whenExportTelemetrySettles();
    const [first, second] = seen;
    const label = JSON.stringify({
      cap: caps.cap,
      today: caps.today?.peak,
      attempts: seen.map((one) => ({
        read: one.final[readThreadsAt(one.final)],
        peak: one.run?.peak,
        code: one.run?.code,
      })),
    });
    console.log(`[extra memory retry] ${label}`);

    // The environment can show the stop: the faster read needs more than today's command, by more than a peak's noise.
    expect(first.spec.meta.renderTransport, "a streamed export").toBe("partition-pipes-v1");
    for (const one of seen)
      expect(one.final[one.final.lastIndexOf("-c:v") + 1], `${label}: on the chip`).toBe(
        CHIP.codec,
      );
    expect(Number(first.final[readThreadsAt(first.final)]), label).toBeGreaterThan(1);
    expect(first.run!.peak, label).toBeGreaterThan(caps.today!.peak * 1.02);
    // THE STOP, then THE RESTART: two attempts, the second on today's command, under the cap, delivered.
    expect(seen, label).toHaveLength(2);
    expect(first.run!.peak, label).toBeGreaterThan(caps.cap!);
    expect(second.final[readThreadsAt(second.final)], label).toBe("1");
    // The restart's producers are today's too: the 4 slices staging's producers cut, on as many threads, where the first attempt's cut more.
    const encodes = (one: (typeof seen)[number]) =>
      [one.spec.args, ...(one.spec.steps ?? [])]
        .slice(0, -1)
        .filter((command) => command.includes("-slices"))
        .map((command) => ({
          slices: command[command.indexOf("-slices") + 1],
          threads: command[command.indexOf("-threads:v", command.indexOf("-c:v")) + 1],
        }));
    expect(encodes(first).length, label).toBeGreaterThan(0);
    for (const encode of encodes(first)) expect(Number(encode.slices), label).toBeGreaterThan(4);
    expect(encodes(second).length, label).toBe(encodes(first).length);
    for (const encode of encodes(second))
      expect(encode, label).toEqual({ slices: "4", threads: "4" });
    expect(second.run!.code, second.run!.stderr.slice(-600)).toBe(0);
    expect(second.run!.peak, label).toBeLessThanOrEqual(caps.cap!);
    expect(ended?.state, JSON.stringify(ended)).toBe("done");
    expect(restartDecisions().map((decision) => decision.record)).toEqual(["eligible"]);
    // Fix 4 (joinSpans.ts, art-daddy/backlog#474): the one clip fills the canvas and its source decodes opaque, so the export joined it as its
    // own picture; the restart, built frugal, drew it over the black picture as today's command does, and delivers the same frames (below).
    const joined = (one: (typeof seen)[number]): boolean =>
      (one.spec.meta.telemetry as { plan?: { lean?: { joined?: true } } }).plan?.lean?.joined ===
      true;
    expect(seen.map(joined), label).toEqual([true, false]);

    // TODAY'S FRAMES: every frame, and every byte (the encoder's own thread count did not move, so identical frames make identical bytes).
    const delivered = await ctx.store.exportPath("pattern.mp4");
    const frames = await frameHashes(delivered);
    expect(frames).toHaveLength(SECONDS * FPS);
    expect(frames).toEqual(await frameHashes(reference));
    expect(await sha256(delivered)).toBe(await sha256(reference));

    // WHAT IS SAID AND KEPT: one export on its second attempt, a gentler setting in a memory restart's words, and the stop on this PC.
    const [row] = listExportRecords();
    expect(row).toMatchObject({
      state: "done",
      attempt: 2,
      restarted: "gentler_setting",
      restartReason: "extra_memory",
    });
    expect(restartWords(row.restartReason)).toEqual(restartWords("memory_short"));
    expect(useExportJob.getState().calibrations).toContainEqual(
      expect.objectContaining({
        settings: "extra_memory",
        stopped: true,
        memoryBytes: Math.round(first.run!.peak * 1024),
      }),
    );
  }, 300_000);
});
