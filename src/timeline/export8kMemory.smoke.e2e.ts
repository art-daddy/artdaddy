// art-daddy/backlog#599: an 8K export finishes inside the memory a 16 GB PC gives it. In the 0.31.0 export study every
// 8K export stopped on a 16 GB laptop (an encoder's allocation failed at the committed-memory limit, "producer 1 failed") and on an
// 8 GB PC (at that PC's floor). This case exports one second of an 8192x4096 timeline through the app's export door and the native
// render program, and its processes must peak under what the app held an export to on such a PC until 16 Dec 2026 (no export has had a
// memory limit of the app's own since), as the native program measures them: 3,584 MiB resident and 4,096 MiB committed, the least the
// app planned with and what that laptop had. The export must finish, and the file must be the whole 8K picture of the source. The normal
// setting is the hungrier one (more reference frames than the faster setting a long export gets), so it is the one exported. The streamed
// engine is chosen by hand: the Automatic engine draws this export in one command (export8kMemoryBranded.smoke.e2e.ts), and the streamed
// engine still draws an 8K export that one command does not take (longer than a part, more clips or layers, a frame rate that is not
// whole) and one whose engine is chosen.
// Windows only: the committed-memory peak is a Windows job object's.
// Run: npx vitest run --config vitest.smoke.config.ts src/timeline/export8kMemory.smoke.e2e.ts
import { existsSync, promises as fsp } from "node:fs";
import os from "node:os";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  ff,
  installE2EDocuments,
  libRef,
  mkCtx,
  nodeFs,
  openE2EDoc,
  probe,
  resetE2EDocuments,
  runNativeRenderSequence,
} from "../tools/__e2e";
import { useExportJob } from "../store/exportJob";
import { __resetJobSupervisor, __setJobSupervisor } from "../tools/jobSupervisor";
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

const FF = shippedSidecar("ffmpeg");
const W = 8192;
const H = 4096;
const FPS = 30;
/** What the app held an export to on a 16 GB PC until 16 Dec 2026, at the least: the export's processes must peak under it. */
const SIXTEEN_GB_PC = { residentBytes: 3584 * 1024 ** 2, committedBytes: 4096 * 1024 ** 2 };
const SPAN: [number, number] = [0.5, 1.5];
const ROOT = joinPath(os.tmpdir(), `artdaddy-8k-memory-${Date.now()}`);
/** A small grey picture of one frame, for comparing what was exported with its source. */
const THUMB = { width: 256, height: 128 };

async function thumb(file: string, frame: number, out: string): Promise<Uint8Array> {
  await ff([
    "-y",
    "-v",
    "error",
    "-i",
    file,
    "-vf",
    `select=eq(n\\,${frame}),scale=${THUMB.width}:${THUMB.height}:flags=area,format=gray`,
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

beforeAll(() => installE2EDocuments());
afterAll(async () => {
  await whenExportsSettle();
  __resetJobSupervisor();
  useExportJob.setState({ engine: "auto" });
  await resetE2EDocuments();
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

describe.skipIf(!FF || process.platform !== "win32")(
  "an 8K export within a 16 GB PC's memory, on the streamed engine",
  () => {
    it("finishes, and the file is the whole 8K picture", async () => {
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
          "-an",
          src,
        ]);
      const dir = joinPath(ROOT, "project");
      await nodeFs.mkdir(dir);
      await openE2EDoc(dir);
      const ctx = mkCtx(dir);
      const jobs = new FakeJobs();
      jobs.delivery = localDeliveryPort(ctx.store);
      let native = "";
      let transport: unknown = null;
      jobs.onStart = async (spec) => {
        transport = spec.meta?.renderTransport ?? null;
        try {
          const result = await runNativeRenderSequence(spec);
          native = result.stderr;
          jobs.exit(spec.id, result.code, result.stderr);
        } catch (error) {
          jobs.exit(spec.id, -1, String(error));
        }
      };
      __setJobSupervisor(jobs);
      useExportJob.setState({ engine: "partition-pipes-v1" });
      await ensureTimeline(ctx.store);
      expect(((await setCanvasTool({ width: W, height: H, fps: FPS }, ctx)) as Rec).ok).toBe(true);
      const placed = (await addClipsTool(
        {
          entries: [
            {
              media_ref: await libRef(ctx, src),
              timeline_in: 0,
              source_span: SPAN,
              with_audio: false,
            },
          ],
        },
        ctx,
      )) as Rec;
      expect(placed.ok, JSON.stringify(placed).slice(0, 600)).toBe(true);

      const name = "eight-k";
      const started = (await exportTimelineTool({ name }, ctx)) as Rec;
      expect(started.ok, JSON.stringify(started).slice(0, 600)).toBe(true);
      const ended = await whenExportEnds(String(started.job_id));
      const memory = native
        .split(/\r?\n/)
        .filter((line) =>
          /native render (budget|resident)|memory|failed|malloc|allocate/i.test(line),
        )
        .slice(-20)
        .join("\n");
      // The streamed engine, chosen by hand (the study's exports stopped in it).
      expect(transport).toBe("partition-pipes-v1");
      expect(ended?.state, `${JSON.stringify(ended).slice(-1500)}\n${memory}`).toBe("done");
      console.log(
        `[8K memory] ${memory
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
      expect(made.durationS).toBeGreaterThan(SPAN[1] - SPAN[0] - 0.1);
      expect(made.durationS).toBeLessThan(SPAN[1] - SPAN[0] + 0.1);
      // Frame 15 of the export is source frame 30; the nearest of its neighbours absorbs a one-frame difference in how each is read.
      const exported = await thumb(file, 15, joinPath(ROOT, "exported.gray"));
      const differences: number[] = [];
      for (const frame of [29, 30, 31])
        differences.push(
          meanAbsoluteDifference(
            exported,
            await thumb(src, frame, joinPath(ROOT, `source-${frame}.gray`)),
          ),
        );
      expect(
        Math.min(...differences),
        `mean absolute differences ${differences.join(", ")}`,
      ).toBeLessThan(4);
    }, 400_000);
  },
);
