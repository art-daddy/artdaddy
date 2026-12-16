// art-daddy/backlog#599, finding 1 of the QA of art-daddy/artdaddy#186: an 8K export as a person makes it finishes inside the memory a 16 GB
// PC gives it. Every export a person gets carries the end card, and the watermark unless the account is exempt, and a clip
// keeps its sound. Streamed, 2 s of such an export peaked over the least resident limit (3,584 MiB): the QA lane's run of this case was stopped
// 13.4 s into the render ("render resident memory budget exceeded"), and the app does not start a streamed export again by itself. Where the
// streamed engine would draw it with one producer, the Automatic engine now draws a picture above 4096 x 4096 that x264 delivers in one command
// (render.ts `planRenderCommand`, exportOptions.ts `processor-large`), without the producer and the raw frames queued between it and the final.
// This case exports 2 s of an 8192x4096 timeline with its sound through the export door and the native render program, as the app runs it
// (one command, through the native worker), and its processes must peak under what the app held an export to on a 16 GB PC until 16 Dec 2026
// (no export has had a memory limit of the app's own since), as the native program measures them: 3,584 MiB resident and 4,096 MiB
// committed, the least the app planned with. The export must finish in one attempt, and the file must be the whole 8K picture of the source
// with the watermark over it, its sound, and the end card after it. export8kMemory.smoke.e2e.ts keeps the streamed engine's case (chosen by
// hand). Windows only: the committed-memory peak is a Windows job object's.
// Run: npx vitest run --config vitest.smoke.config.ts src/timeline/export8kMemoryBranded.smoke.e2e.ts
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import {
  ff,
  installE2EDocuments,
  libRef,
  mkCtx,
  nodeFs,
  nodeRunner,
  openE2EDoc,
  probe,
  resetE2EDocuments,
  runNativeRenderSequence,
} from "../tools/__e2e";
import { __resetJobSupervisor, __setJobSupervisor, type JobSpec } from "../tools/jobSupervisor";
import { FakeJobs } from "../test/fakeJobs";
import { shippedSidecar } from "../test/sidecars";
import { joinPath } from "../tools/store";
import { ensureTimeline } from "./engine";
import { setCanvasTool } from "./ops";
import { addClipsTool } from "./placement";
import { exportTimelineTool } from "./render";
import { localDeliveryPort, whenExportEnds, whenExportsSettle } from "./exportQueue";
import { parseNativeDiagnostics } from "./nativeDiagnostics";

type Rec = Record<string, unknown>;

// The app finds the brand assets (and the fonts) in its resource folder; so does the test, or the export door delivers an unbranded file.
vi.mock("@tauri-apps/api/path", async () => {
  const p = await import("node:path");
  return { resolveResource: async (r: string) => p.resolve(process.cwd(), "src-tauri", r) };
});

const FF = shippedSidecar("ffmpeg");
const W = 8192;
const H = 4096;
const FPS = 30;
/** What the app held an export to on a 16 GB PC until 16 Dec 2026, at the least: the export's processes must peak under it. */
const SIXTEEN_GB_PC = { residentBytes: 3584 * 1024 ** 2, committedBytes: 4096 * 1024 ** 2 };
/** How long the native program waits for the render to end: one thread of x264 at 8K is slow, and slower on a busy runner (art-daddy/backlog#611). */
const RENDER_WAIT_MS = String(10 * 60_000);
const SPAN: [number, number] = [0.5, 2.5];
const CLIP_SECONDS = SPAN[1] - SPAN[0];
const ROOT = joinPath(os.tmpdir(), `artdaddy-8k-branded-${Date.now()}`);
/** The bundled end card of a landscape canvas (branding.ts `brandRatio`: 2:1 takes 16x9). */
const END_CARD = path.resolve(process.cwd(), "src-tauri", "resources", "brand", "endcard-16x9.mp4");
/** A small grey picture of one region of one frame, for comparing what was exported with its source. */
const THUMB = { width: 256, height: 128 };
/** The middle of the picture, away from the watermark's corner. */
const MIDDLE = "crop=iw/2:ih/2:iw/4:ih/4";
/** Where the watermark sits: the bottom right corner (watermark-16x9.png's mark covers 67% to 96% across and 85% to 99% down). */
const MARK = "crop=iw*0.27:ih*0.12:iw*0.69:ih*0.86";

async function thumb(
  file: string,
  frame: number,
  region: string,
  out: string,
): Promise<Uint8Array> {
  await ff([
    "-y",
    "-v",
    "error",
    "-i",
    file,
    "-vf",
    `select=eq(n\\,${frame}),${region},scale=${THUMB.width}:${THUMB.height}:flags=area,format=gray`,
    "-frames:v",
    "1",
    "-f",
    "rawvideo",
    out,
  ]);
  return new Uint8Array(await fsp.readFile(out));
}

function meanAbsoluteDifference(a: Uint8Array, b: Uint8Array): number {
  expect(a.length).toBe(THUMB.width * THUMB.height);
  expect(b.length).toBe(a.length);
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i]! - b[i]!);
  return sum / a.length;
}

async function seconds(file: string): Promise<number> {
  const r = await nodeRunner.run("ffprobe", [
    "-v",
    "error",
    "-show_entries",
    "format=duration",
    "-of",
    "csv=p=0",
    file,
  ]);
  return Number(r.stdout.trim());
}

/** The mean volume (dB) of the file's sound over a window, the picture not decoded. */
async function meanVolume(file: string, from: number, length: number): Promise<number> {
  const r = await nodeRunner.run("ffmpeg", [
    "-ss",
    String(from),
    "-t",
    String(length),
    "-i",
    file,
    "-vn",
    "-af",
    "volumedetect",
    "-f",
    "null",
    "-",
  ]);
  const m = r.stderr.match(/mean_volume:\s*(-?\d+(?:\.\d+)?) dB/);
  expect(m, r.stderr.slice(-500)).not.toBeNull();
  return Number(m![1]);
}

beforeAll(() => installE2EDocuments());
afterAll(async () => {
  await whenExportsSettle();
  __resetJobSupervisor();
  await resetE2EDocuments();
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

describe.skipIf(!FF || process.platform !== "win32")(
  "an 8K export as a person makes it, within a 16 GB PC's memory",
  () => {
    it("finishes in one attempt with the end card, the watermark and the sound, and the file is the whole 8K picture", async () => {
      await nodeFs.mkdir(ROOT);
      const src = joinPath(ROOT, `source-${W}x${H}.mp4`);
      if (!existsSync(src))
        await ff([
          "-y",
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          `testsrc2=size=${W}x${H}:rate=${FPS}:duration=${SPAN[1] + 0.5}`,
          "-f",
          "lavfi",
          "-i",
          `sine=frequency=440:sample_rate=48000:duration=${SPAN[1] + 0.5}`,
          "-vf",
          "noise=alls=8:allf=t",
          "-c:v",
          "libx264",
          "-preset",
          "ultrafast",
          "-crf",
          "26",
          "-g",
          String(FPS * 2),
          "-pix_fmt",
          "yuv420p",
          "-c:a",
          "aac",
          "-shortest",
          src,
        ]);
      const dir = joinPath(ROOT, "project");
      await nodeFs.mkdir(dir);
      await openE2EDoc(dir);
      const ctx = mkCtx(dir);
      const jobs = new FakeJobs();
      jobs.delivery = localDeliveryPort(ctx.store);
      const started: JobSpec[] = [];
      let native = "";
      jobs.onStart = async (spec) => {
        started.push(structuredClone(spec));
        try {
          const result = await runNativeRenderSequence(spec, {
            ARTDADDY_QA_RENDER_WAIT_MS: RENDER_WAIT_MS,
          });
          native += result.stderr;
          jobs.exit(spec.id, result.code, result.stderr);
        } catch (error) {
          jobs.exit(spec.id, -1, String(error));
        }
      };
      __setJobSupervisor(jobs);
      await ensureTimeline(ctx.store);
      expect(((await setCanvasTool({ width: W, height: H, fps: FPS }, ctx)) as Rec).ok).toBe(true);
      const placed = (await addClipsTool(
        {
          entries: [
            {
              media_ref: await libRef(ctx, src),
              timeline_in: 0,
              source_span: SPAN,
              with_audio: true,
            },
          ],
        },
        ctx,
      )) as Rec;
      expect(placed.ok, JSON.stringify(placed).slice(0, 600)).toBe(true);

      const name = "eight-k-branded";
      const exported = (await exportTimelineTool({ name }, ctx)) as Rec;
      expect(exported.ok, JSON.stringify(exported).slice(0, 600)).toBe(true);
      const ended = await whenExportEnds(String(exported.job_id));
      const memory = native
        .split(/\r?\n/)
        .filter((line) =>
          /native (streaming )?render (budget|resident|failed)|memory|malloc|allocate/i.test(line),
        )
        .slice(-20)
        .join("\n");
      expect(ended?.state, `${JSON.stringify(ended).slice(-1500)}\n${memory}`).toBe("done");
      expect(started.length, "one attempt: the app did not start it again").toBe(1);
      console.log(
        `[8K branded] ${started[0]!.meta?.renderTransport ?? "one command"}; ${memory
          .split("\n")
          .filter((line) => /native render (budget|resident)/.test(line))
          .join(" ")}`,
      );
      // What its processes used at their peaks, as the native program measured them: the highest of its lines.
      const runs = native.split(/\r?\n/).map((line) => parseNativeDiagnostics(line));
      const resident = Math.max(0, ...runs.map((facts) => facts.residentPeakBytes ?? 0));
      const committed = Math.max(0, ...runs.map((facts) => facts.commitPeakBytes ?? 0));
      expect(resident, memory).toBeGreaterThan(0);
      expect(resident, memory).toBeLessThan(SIXTEEN_GB_PC.residentBytes);
      expect(committed, memory).toBeGreaterThan(0);
      expect(committed, memory).toBeLessThan(SIXTEEN_GB_PC.committedBytes);

      const file = await ctx.store.exportPath(`${name}.mp4`);
      const made = await probe(file);
      expect([made.width, made.height]).toEqual([W, H]);
      // The clip, then the end card.
      const card = await seconds(END_CARD);
      expect(card).toBeGreaterThan(1);
      expect(made.vDurationS).toBeGreaterThan(CLIP_SECONDS + card - 0.1);
      expect(made.vDurationS).toBeLessThan(CLIP_SECONDS + card + 0.1);
      // Frame 30 of the export is source frame 45; the nearest of its neighbours absorbs a one-frame difference in how each is read.
      const middle = await thumb(file, 30, MIDDLE, joinPath(ROOT, "exported-middle.gray"));
      const differences: number[] = [];
      for (const frame of [44, 45, 46])
        differences.push(
          meanAbsoluteDifference(
            middle,
            await thumb(src, frame, MIDDLE, joinPath(ROOT, `source-${frame}.gray`)),
          ),
        );
      expect(
        Math.min(...differences),
        `the picture: mean absolute differences ${differences.join(", ")}`,
      ).toBeLessThan(4);
      // The watermark is drawn over the clip's corner, and the end card follows the clip.
      const corner = meanAbsoluteDifference(
        await thumb(file, 30, MARK, joinPath(ROOT, "exported-corner.gray")),
        await thumb(src, 45, MARK, joinPath(ROOT, "source-corner.gray")),
      );
      expect(corner, "the watermark's corner differs from the source's").toBeGreaterThan(8);
      const last = Math.round((CLIP_SECONDS + card) * FPS) - 2;
      const tail = meanAbsoluteDifference(
        await thumb(file, last, MIDDLE, joinPath(ROOT, "exported-tail.gray")),
        middle,
      );
      expect(tail, "the end card is not the clip").toBeGreaterThan(20);
      // The clip's sound.
      expect(made.hasAudio).toBe(true);
      expect(await meanVolume(file, 0.2, CLIP_SECONDS - 0.4)).toBeGreaterThan(-35);
    }, 900_000);
  },
);
