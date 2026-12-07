// A watermarked streamed export keeps the last frame of the video before the end card.
//
// Every export a person gets carries the end card, and the watermark unless the account is exempt (exportBranding). On the streamed engine
// the final command lays the watermark over the producers' intermediate, then joins the end card: the watermark is a still read as
// `-loop 1 -framerate <fps> -t <the video's length>`, so it ends exactly where the video does. Found by the QA of art-daddy/artdaddy#140
// (art-daddy/backlog#474) on 8 Dec 2026: the last frame of the video is sometimes missing from the delivered file, the end card starts
// one frame early and its last frame is repeated to keep the length. It comes and goes from run to run on the same command. In the real
// app on the lab PC, before #140 three processor (x264) exports of a 4K project kept the frame and two graphics-chip exports lost it;
// with #140's read on four threads three of four processor exports lost it. Outside the app, the final's own command on a file
// intermediate lost it in 4 of 8 runs reading on one thread and 8 of 8 reading on four; without the watermark (an exempt account's
// file) it kept it 8 of 8 either way, and a watermark that outlasts the video made the result the same every run.
//
// Judged on the delivered file: the frame before the end card must be the video's own last frame (it differs a little from the frame
// before it and a lot from the end card's first frame), in every one of several exports of the same project, and the exports must be
// the same file.
//
// OPT-IN (ARTDADDY_QA_END_CARD_JOIN=1) while the bug stands. It is a race, so an expected-failure mark would flip on its own: on GitHub's
// Linux runner one run of this file kept the frame in all four exports and another lost it (8 Dec 2026), and in the lab it lost it in
// most runs on both builds. Today it fails when run (known bug, found 8 Dec 2026: a watermarked streamed export sometimes loses the last
// frame of the video before the end card); the day the race is fixed it passes every time, and the gate goes.
//   ARTDADDY_QA_END_CARD_JOIN=1 npx vitest run --config vitest.smoke.config.ts src/timeline/endCardJoin.smoke.e2e.ts
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { promises as fsp } from "node:fs";
import os from "node:os";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { useExportJob } from "../store/exportJob";
import { FakeJobs } from "../test/fakeJobs";
import { shippedSidecar, shippedSidecarPath } from "../test/sidecars";
import { __resetJobSupervisor, __setJobSupervisor } from "../tools/jobSupervisor";
import { joinPath } from "../tools/store";
import {
  ff,
  installE2EDocuments,
  libRef,
  mkCtx,
  nodeFs,
  openE2EDoc,
  resetE2EDocuments,
  runNativeRenderSequence,
} from "../tools/__e2e";
import { ensureTimeline } from "./engine";
import { exportTool } from "./exportItems";
import { localDeliveryPort, whenExportEnds, whenExportsSettle } from "./exportQueue";
import { setCanvasTool } from "./ops";
import { addClipsTool } from "./placement";

type Rec = Record<string, unknown>;

// The app finds the brand assets (and the fonts) in its resource folder; so does the test, or the export door delivers an unbranded file.
vi.mock("@tauri-apps/api/path", async () => {
  const p = await import("node:path");
  return { resolveResource: async (r: string) => p.resolve(process.cwd(), "src-tauri", r) };
});

const ROOT = joinPath(os.tmpdir(), `artdaddy-end-card-join-${Date.now()}`);
const FRAMES = 30;
const EXPORTS = 4;
const W = 96;
const H = 54;

beforeAll(async () => {
  installE2EDocuments();
  await fsp.mkdir(ROOT, { recursive: true });
});
afterAll(async () => {
  await whenExportsSettle();
  __resetJobSupervisor();
  useExportJob.setState({ engine: "auto" });
  await resetE2EDocuments();
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

/** Every frame of the file's picture as a small grey thumbnail. */
function thumbnails(file: string): Promise<Buffer[]> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      shippedSidecar("ffmpeg") ?? shippedSidecarPath("ffmpeg"),
      [
        "-v",
        "error",
        "-i",
        file,
        "-map",
        "0:v",
        "-vf",
        `scale=${W}:${H}:flags=area,format=gray`,
        "-f",
        "rawvideo",
        "-",
      ],
      { windowsHide: true },
    );
    const out: Buffer[] = [];
    child.stdout.on("data", (d: Buffer) => out.push(d));
    child.on("error", reject);
    child.on("close", () => {
      const all = Buffer.concat(out);
      const frames: Buffer[] = [];
      for (let o = 0; o + W * H <= all.length; o += W * H) frames.push(all.subarray(o, o + W * H));
      resolve(frames);
    });
  });
}

/** Mean absolute difference of two thumbnails, 0 to 255. */
function differs(a: Buffer, b: Buffer): number {
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return sum / a.length;
}

describe.skipIf(process.env.ARTDADDY_QA_END_CARD_JOIN !== "1")(
  "a watermarked streamed export's join to the end card (opt-in while the known race stands)",
  () => {
    // What each export showed at its join and its bytes, filled by the first case (which fails loudly if the exports themselves do not
    // work) and judged by the second, so a failure of the second can only be the join.
    const joins: { n: number; before: number; join: number; sha256: string }[] = [];

    it(`exports the same watermarked 4K project ${EXPORTS} times through the streamed engine`, async () => {
      useExportJob.setState({ engine: "auto" });
      const dir = joinPath(ROOT, "join");
      await nodeFs.mkdir(dir);
      await openE2EDoc(dir);
      const ctx = mkCtx(dir);
      await ensureTimeline(ctx.store);
      expect(((await setCanvasTool({ width: 3840, height: 2160, fps: 30 }, ctx)) as Rec).ok).toBe(
        true,
      );
      const source = joinPath(ROOT, "pattern-4k.mp4");
      await ff([
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "testsrc2=s=3840x2160:r=30:d=3,noise=alls=6:allf=t",
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "18", "-pix_fmt", "yuv420p", "-g", "30",
      source,
    ]); // prettier-ignore
      const ref = await libRef(ctx, source, "video");
      const placed = (await addClipsTool(
        {
          entries: [0, 1, 2].map((i) => ({
            media_ref: ref,
            timeline_in: (i * FRAMES) / 3,
            source_span: [i, i + FRAMES / 3 / 30],
            with_audio: false,
          })),
        },
        ctx,
      )) as Rec;
      expect(placed.ok, JSON.stringify(placed).slice(0, 300)).toBe(true);

      for (let n = 1; n <= EXPORTS; n++) {
        const jobs = new FakeJobs();
        jobs.delivery = localDeliveryPort(ctx.store);
        jobs.onStart = async (spec) => {
          try {
            const r = await runNativeRenderSequence(spec);
            jobs.exit(spec.id, r.code, r.stderr);
          } catch (error) {
            jobs.exit(spec.id, -1, String(error));
          }
        };
        __setJobSupervisor(jobs);
        const res = (await exportTool(
          { name: `join-${n}` },
          { ...ctx, exportMode: "quality" },
        )) as Rec;
        expect(res.ok, JSON.stringify(res).slice(0, 300)).toBe(true);
        const ended = await whenExportEnds(String(res.job_id));
        expect(ended?.state, JSON.stringify(ended).slice(0, 300)).toBe("done");
        expect(jobs.submitted[0]?.meta.renderTransport, "a streamed export").toBe(
          "partition-pipes-v1",
        );
        const frames = await thumbnails(await ctx.store.exportPath(`join-${n}.mp4`));
        // The video's frames, then the end card's (the branded file is longer than the video by the end card).
        expect(frames.length, "the video and the end card").toBeGreaterThan(FRAMES + 1);
        joins.push({
          n,
          before: differs(frames[FRAMES - 2], frames[FRAMES - 1]),
          join: differs(frames[FRAMES - 1], frames[FRAMES]),
          sha256: createHash("sha256")
            .update(await fsp.readFile(await ctx.store.exportPath(`join-${n}.mp4`)))
            .digest("hex"),
        });
      }
      console.log(`[end card join] ${JSON.stringify(joins)}`);
    }, 900_000);

    it("keeps the video's last frame before the end card in every export, and every export is the same file (known bug, found 8 Dec 2026: a watermarked streamed export sometimes loses the last frame of the video before the end card)", () => {
      expect(joins, "the exports ran").toHaveLength(EXPORTS);
      // The frame before the end card is the video's own: close to the frame before it, far from the end card's first frame.
      for (const j of joins)
        expect(
          { n: j.n, video: j.before < 20, endCardNext: j.join > 20 },
          JSON.stringify(joins),
        ).toEqual({
          n: j.n,
          video: true,
          endCardNext: true,
        });
      expect(new Set(joins.map((j) => j.sha256)).size, JSON.stringify(joins)).toBe(1);
    });
  },
);
