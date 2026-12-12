// Export speed bench, 12 Dec 2026 (temporary branches bench/mac-export-1212 and bench/gh-export-1212; each deleted after its run). It drives the app's own
// export door (exportTimelineTool, the native render program, the shipped ffmpeg) exactly as the export suite's
// longTimeline.smoke.e2e.ts does, on projects of synthetic media made here, and times each export from the call to its end.
// The same file runs in a checkout of 0.30.1 (a3b4351e) and of 0.31.0 (347cfb81): the harness files it imports are the same
// at both. One project per run (BENCH_ID); BENCH_ID=media makes the media once. Indicative numbers: GitHub's shared runner.
//   BENCH_ID=T3 BENCH_ARM=C-0.31.0 BENCH_TAG=x BENCH_MEDIA=/abs/media BENCH_OUT=/abs/results.jsonl \
//     npx vitest run --config vitest.smoke.config.ts src/timeline/benchReport.smoke.e2e.ts
import { createHash } from "node:crypto";
import { createReadStream, existsSync, promises as fsp } from "node:fs";
import os from "node:os";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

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
import { __resetJobSupervisor, __setJobSupervisor } from "../tools/jobSupervisor";
import { FakeJobs } from "../test/fakeJobs";
import { joinPath } from "../tools/store";
import { ensureTimeline } from "./engine";
import { setCanvasTool } from "./ops";
import { addClipsTool } from "./placement";
import { setTransitionTool } from "./props";
import { exportTimelineTool } from "./render";
import { localDeliveryPort, whenExportEnds, whenExportsSettle } from "./exportQueue";

type Rec = Record<string, unknown>;

const ID = process.env.BENCH_ID ?? "";
const ARM = process.env.BENCH_ARM ?? "unnamed";
const TAG = process.env.BENCH_TAG ?? "";
const MEDIA = process.env.BENCH_MEDIA ?? "";
const OUT = process.env.BENCH_OUT ?? "";
const ROOT = joinPath(os.tmpdir(), `artdaddy-bench-${ID}-${Date.now()}`);

// The synthetic sources: a busy moving test picture (noise on every frame, so decoding and compressing have real work) and
// a music bed of two tones. H.264 throughout (8K too).
// The first run (12 Dec, 07:23Z) made them with heavier noise at -preset veryfast -crf 20: 28 minutes on the runner and a 4.2 GB
// vertical clip, which the harness's library import (it reads a file whole) cannot take above 2 GB. Now: light noise, -preset
// ultrafast -crf 26 (sources in the tens of Mbit/s, like a phone or camera file) and shorter clips.
const SOURCES: Record<string, { w: number; h: number; fps: number; s: number }> = {
  "hd.mp4": { w: 1920, h: 1080, fps: 30, s: 100 },
  "vert.mp4": { w: 1080, h: 1920, fps: 30, s: 130 },
  "uhd30.mp4": { w: 3840, h: 2160, fps: 30, s: 40 },
  "uhd60.mp4": { w: 3840, h: 2160, fps: 60, s: 50 },
  // Run 4 (the long rows): 30 s of 8K, so 5 minutes of 8K can be cut from it without repeating one span.
  "k8.mp4": { w: 8192, h: 4096, fps: 30, s: 30 },
};
// Only the sources a job needs (BENCH_SOURCES, comma list), so a job does not spend minutes making media it never uses.
const WANTED = (process.env.BENCH_SOURCES ?? "").split(",").map((s) => s.trim()).filter(Boolean);
// The longest export this job may wait for, in minutes (the job's own budget inside GitHub's 6-hour limit).
const BUDGET_MIN = Number(process.env.BENCH_TIMEOUT_MIN ?? "180");

async function makeMedia(): Promise<void> {
  await fsp.mkdir(MEDIA, { recursive: true });
  for (const [name, m] of Object.entries(SOURCES)) {
    if (WANTED.length && !WANTED.includes(name)) continue;
    const file = joinPath(MEDIA, name);
    if (existsSync(file)) continue;
    await ff([
      "-y", "-v", "error",
      "-f", "lavfi", "-i", `testsrc2=size=${m.w}x${m.h}:rate=${m.fps}:duration=${m.s}`,
      "-vf", "noise=alls=8:allf=t",
      "-c:v", "libx264", "-preset", "ultrafast", "-crf", "26", "-g", String(m.fps * 2), "-pix_fmt", "yuv420p",
      "-an", file,
    ]);
  }
  const music = joinPath(MEDIA, "music.m4a");
  if (!existsSync(music))
    await ff([
      "-y", "-v", "error",
      "-f", "lavfi", "-i", "sine=frequency=220:sample_rate=48000:duration=3620",
      "-f", "lavfi", "-i", "sine=frequency=331:sample_rate=48000:duration=3620",
      "-filter_complex", "[0:a][1:a]amix=inputs=2,volume=0.5,aformat=channel_layouts=stereo",
      "-c:a", "aac", "-b:a", "160k", music,
    ]);
}

/** A project: its canvas, its cuts [source, timeline frame, source in s, source out s], its music length (s), crossfades. */
interface Plan {
  w: number;
  h: number;
  fps: number;
  frames: number;
  cuts: [string, number, number, number][];
  music: number;
  crossfades: number[]; // the index of each cut that fades in from the one before it
  xfFrames?: number;
  // The Export quality asked of the app's export door: "high" is the dialog's High ("Near-lossless, large file"); absent is its default.
  quality?: "high";
}

/** `n` cuts of `len` seconds placed end to end, their in-points walking through a source of `srcLen` seconds by `step`. */
function evenCuts(src: string, n: number, len: number, fps: number, srcLen: number, step: number): [string, number, number, number][] {
  const cuts: [string, number, number, number][] = [];
  const frames = Math.round(len * fps);
  let at = 1;
  for (let i = 0; i < n; i++) {
    if (at + len + 1 > srcLen) at = 1 + (i % 5);
    cuts.push([src, i * frames, at, Number((at + frames / fps).toFixed(6))]);
    at += step;
  }
  return cuts;
}

const PLANS: Record<string, Plan> = {
  // A 15 s vertical social video: two cuts and music.
  SV15: { w: 1080, h: 1920, fps: 30, frames: 450, cuts: [["vert.mp4", 0, 3, 10], ["vert.mp4", 210, 40, 48]], music: 15, crossfades: [] },
  // A 2-minute HD edit: 15 cuts of 8 s, 4 crossfades of half a second, music.
  T3: { w: 1920, h: 1080, fps: 30, frames: 3600, cuts: evenCuts("hd.mp4", 15, 8, 30, 100, 6.1), music: 120, crossfades: [2, 5, 8, 11], xfFrames: 15 },
  // 30 s of 4K: three cuts.
  E1: { w: 3840, h: 2160, fps: 30, frames: 900, cuts: [["uhd30.mp4", 0, 1, 11], ["uhd30.mp4", 300, 15, 25], ["uhd30.mp4", 600, 28, 38]], music: 0, crossfades: [] },
  // 20 s of 4K at 60 fps: two cuts.
  E4: { w: 3840, h: 2160, fps: 60, frames: 1200, cuts: [["uhd60.mp4", 0, 5, 15], ["uhd60.mp4", 600, 35, 45]], music: 0, crossfades: [] },
  // 10 s of 8K: one cut.
  K8: { w: 8192, h: 4096, fps: 30, frames: 300, cuts: [["k8.mp4", 0, 1, 11]], music: 0, crossfades: [] },
  // A 10-minute vertical edit: 180 cuts of 100 frames and music.
  L10: { w: 1080, h: 1920, fps: 30, frames: 18000, cuts: evenCuts("vert.mp4", 180, 10 / 3, 30, 130, 4.7), music: 600, crossfades: [] },
  // Run 4: the one-hour tier, long 4K at 30 and 60 fps, 8K for 60 s and 5 minutes, and the Export quality at High.
  H60: { w: 1920, h: 1080, fps: 30, frames: 108000, cuts: evenCuts("hd.mp4", 360, 10, 30, 100, 7.3), music: 3600, crossfades: [] },
  K4L10: { w: 3840, h: 2160, fps: 30, frames: 18000, cuts: evenCuts("uhd30.mp4", 60, 10, 30, 40, 7.3), music: 0, crossfades: [] },
  K4L60: { w: 3840, h: 2160, fps: 30, frames: 108000, cuts: evenCuts("uhd30.mp4", 360, 10, 30, 40, 7.3), music: 0, crossfades: [] },
  K6L10: { w: 3840, h: 2160, fps: 60, frames: 36000, cuts: evenCuts("uhd60.mp4", 60, 10, 60, 50, 7.3), music: 0, crossfades: [] },
  K8L: { w: 8192, h: 4096, fps: 30, frames: 1800, cuts: evenCuts("k8.mp4", 6, 10, 30, 30, 3.7), music: 0, crossfades: [] },
  K8L5: { w: 8192, h: 4096, fps: 30, frames: 9000, cuts: evenCuts("k8.mp4", 30, 10, 30, 30, 3.7), music: 0, crossfades: [] },
  E1H: { w: 3840, h: 2160, fps: 30, frames: 900, cuts: [["uhd30.mp4", 0, 1, 11], ["uhd30.mp4", 300, 15, 25], ["uhd30.mp4", 600, 28, 38]], music: 0, crossfades: [], quality: "high" },
  E4H: { w: 3840, h: 2160, fps: 60, frames: 1200, cuts: [["uhd60.mp4", 0, 5, 15], ["uhd60.mp4", 600, 35, 45]], music: 0, crossfades: [], quality: "high" },
  K8H: { w: 8192, h: 4096, fps: 30, frames: 300, cuts: [["k8.mp4", 0, 1, 11]], music: 0, crossfades: [], quality: "high" },
  K4L10H: { w: 3840, h: 2160, fps: 30, frames: 18000, cuts: evenCuts("uhd30.mp4", 60, 10, 30, 40, 7.3), music: 0, crossfades: [], quality: "high" },
};

async function sha256(file: string): Promise<string> {
  const h = createHash("sha256");
  await new Promise<void>((resolve, reject) => {
    const s = createReadStream(file);
    s.on("data", (b) => h.update(b));
    s.on("end", () => resolve());
    s.on("error", reject);
  });
  return h.digest("hex");
}

async function frameCount(file: string): Promise<number> {
  const r = await nodeRunner.run("ffprobe", ["-v", "error", "-count_packets", "-select_streams", "v:0", "-show_entries", "stream=nb_read_packets", "-of", "csv=p=0", file]);
  return Number(r.stdout.trim()) || 0;
}

async function record(row: Rec): Promise<void> {
  if (!OUT) return;
  const head = { at: new Date().toISOString(), arm: ARM, tag: TAG, id: ID, cpus: os.cpus().length, cpu: os.cpus()[0]?.model, memGb: Math.round(os.totalmem() / 1e9), platform: `${process.platform}-${process.arch}` };
  await fsp.appendFile(OUT, JSON.stringify({ ...head, ...row }) + "\n");
}

beforeAll(() => installE2EDocuments());
afterAll(async () => {
  await whenExportsSettle();
  __resetJobSupervisor();
  await resetE2EDocuments();
  await fsp.rm(ROOT, { recursive: true, force: true }).catch(() => undefined);
});

describe("export speed bench", () => {
  it(`${ID} (${ARM})`, async () => {
    expect(MEDIA, "BENCH_MEDIA").not.toBe("");
    if (ID === "media") {
      const t0 = performance.now();
      await makeMedia();
      const sizes: Record<string, number> = {};
      for (const name of [...Object.keys(SOURCES), "music.m4a"]) if (existsSync(joinPath(MEDIA, name))) sizes[name] = (await fsp.stat(joinPath(MEDIA, name))).size;
      await record({ kind: "media", seconds: Math.round(performance.now() - t0) / 1000, sizes });
      return;
    }
    const plan = PLANS[ID];
    expect(plan, `no project ${ID}`).toBeTruthy();
    const dir = joinPath(ROOT, ID.toLowerCase());
    await nodeFs.mkdir(dir);
    await openE2EDoc(dir);
    const ctx = mkCtx(dir);
    const jobs = new FakeJobs();
    jobs.delivery = localDeliveryPort(ctx.store);
    // A job of steps (the streamed engine) runs in the native render program; a one-step job (one pass) is one ffmpeg, as the
    // export suite's chipOnePass.smoke.e2e.ts runs it. The second run (07:59Z) sent a one-pass job to the native program and it refused.
    jobs.onStart = async (spec) => {
      try {
        const result = spec.steps?.length
          ? await runNativeRenderSequence(spec)
          : await nodeRunner.run("ffmpeg", spec.args, undefined, spec.cwd ?? undefined);
        jobs.exit(spec.id, result.code, result.stderr);
      } catch (error) {
        jobs.exit(spec.id, -1, String(error));
      }
    };
    __setJobSupervisor(jobs);
    await ensureTimeline(ctx.store);
    expect(((await setCanvasTool({ width: plan.w, height: plan.h, fps: plan.fps }, ctx)) as Rec).ok).toBe(true);
    const refs: Record<string, string> = {};
    const ref = async (name: string) => (refs[name] ??= await libRef(ctx, joinPath(MEDIA, name)));
    const entries: Rec[] = [];
    for (const [src, at, from, to] of plan.cuts) entries.push({ media_ref: await ref(src), timeline_in: at, source_span: [from, to], with_audio: false });
    const placed = (await addClipsTool({ entries }, ctx)) as Rec;
    expect(placed.ok, JSON.stringify(placed).slice(0, 600)).toBe(true);
    if (plan.music) {
      const m = (await addClipsTool({ entries: [{ media_ref: await ref("music.m4a"), timeline_in: 0, source_span: [0, plan.music] }] }, ctx)) as Rec;
      expect(m.ok, JSON.stringify(m).slice(0, 600)).toBe(true);
    }
    const videos = ((placed.created as Rec[]) ?? []).filter((c) => c.kind === "video");
    for (const i of plan.crossfades) {
      const tr = (await setTransitionTool({ clip_id: videos[i]?.clip_id, transition_in: { kind: "crossfade", duration: plan.xfFrames ?? 15 } }, ctx)) as Rec;
      expect(tr.ok, JSON.stringify(tr).slice(0, 600)).toBe(true);
    }

    const name = `${ID.toLowerCase()}-${ARM.replace(/[^A-Za-z0-9]+/g, "")}`;
    const t0 = performance.now();
    const res = (await exportTimelineTool(plan.quality ? { name, quality: plan.quality } : { name }, ctx)) as Rec;
    expect(res.ok, JSON.stringify(res).slice(0, 600)).toBe(true);
    const ended = await whenExportEnds(String(res.job_id));
    const wallS = Math.round(performance.now() - t0) / 1000;
    const spec = jobs.submitted[0];
    const row: Rec = {
      kind: "export",
      state: ended?.state ?? null,
      wallS,
      videoS: plan.frames / plan.fps,
      transport: (spec?.meta as Rec | undefined)?.renderTransport ?? null,
      steps: spec?.steps?.length ?? null,
      jobs: jobs.submitted.length,
      cuts: plan.cuts.length,
      crossfades: plan.crossfades.length,
      quality: plan.quality ?? "default",
      budgetMin: BUDGET_MIN,
    };
    if (ended?.state === "done") {
      const file = await ctx.store.exportPath(`${name}.mp4`);
      const p = await probe(file);
      // Every frame decoded with the shipped ffmpeg, as the lab judges every delivered file; any error line fails it.
      const td = performance.now();
      const decoded = await nodeRunner.run("ffmpeg", ["-v", "error", "-i", file, "-f", "null", "-"]);
      Object.assign(row, {
        width: p.width,
        height: p.height,
        durationS: p.durationS,
        hasAudio: p.hasAudio,
        frames: await frameCount(file),
        bytes: (await fsp.stat(file)).size,
        sha256: await sha256(file),
        decodeOk: decoded.code === 0 && decoded.stderr.trim() === "",
        decodeErrors: decoded.stderr.trim().slice(0, 300),
        decodeS: Math.round(performance.now() - td) / 1000,
      });
      await fsp.rm(file, { force: true }).catch(() => undefined);
    } else {
      const text = JSON.stringify(ended);
      row.error = text.slice(0, 800);
      // The native program's own words at the end (a time-out says its last progress there).
      row.errorTail = text.slice(-1500);
    }
    await record(row);
    expect(ended?.state, JSON.stringify(ended).slice(0, 600)).toBe("done");
  }, BUDGET_MIN * 60_000 + 30 * 60_000);
});
