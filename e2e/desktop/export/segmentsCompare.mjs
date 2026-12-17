// Two delivered files of one project, compared the way the promise of long exports in segments is stated (art-daddy/backlog#474, the choice
// of 10 Dec 2026, "all long videos faster, tiny invisible difference"): the frames, their count and their times, the length and the sound are
// the one-piece export's; before the first join every picture is the one-piece export's exactly; from the first join on each picture is the
// chip's encode of the same picture, held to the picture rule of 14 Nov 2026 (VMAF 98 or more on average against the one-piece file, no frame
// under 95). The export lane (scenarios/18-segments.mjs) makes the two files in the real app; this reads them, with the ffmpeg the app ships.
//
//   node e2e/desktop/export/segmentsCompare.mjs <segmented.mp4> <one-piece.mp4> --joins 1170,2340,3510 [--out <report.json>]
//
// Prints one line per check and the numbers; exit 1 when a check fails. Heavy (every frame decoded twice, VMAF over every frame from the first
// join on): run it in a heavy slot on a shared PC.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { ffmpeg, ffprobe } from "./media.mjs";

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : null;
};
const [segmented, onePiece] = args.filter((a, i) => !a.startsWith("--") && !(i > 0 && args[i - 1].startsWith("--")));
if (!segmented || !onePiece) {
  console.error("usage: node e2e/desktop/export/segmentsCompare.mjs <segmented.mp4> <one-piece.mp4> --joins <frames,...> [--out <report.json>]");
  process.exit(2);
}
const joins = String(opt("--joins") ?? "").split(",").filter(Boolean).map(Number);
if (!joins.length || joins.some((j) => !Number.isInteger(j) || j <= 0)) {
  console.error("--joins names the frames each segment after the first starts at (the app's plan of the segmented export)");
  process.exit(2);
}

function run(bin, argv, { cwd } = {}) {
  const r = spawnSync(bin, argv, { encoding: "utf8", maxBuffer: 1024 * 1024 * 1024, windowsHide: true, cwd });
  if (r.status !== 0) throw new Error(`${path.basename(bin)} ${argv.slice(0, 8).join(" ")} exited ${r.status}: ${String(r.stderr).slice(-800)}`);
  return r.stdout;
}

/** Every decoded frame of one stream: its time and length (in the stream's time base) and the MD5 of its decoded data. */
function decodedFrames(file, stream) {
  return run(ffmpeg(), ["-v", "error", "-i", file, "-map", `0:${stream}`, "-f", "framemd5", "-"])
    .split(/\r?\n/)
    .filter((l) => l && !l.startsWith("#"))
    .map((l) => {
      const [, , pts, duration, size, md5] = l.split(",").map((x) => x.trim());
      return { pts: Number(pts), duration: Number(duration), size: Number(size), md5 };
    });
}

function streamInfo(file) {
  const j = JSON.parse(run(ffprobe(), ["-v", "error", "-show_entries", "format=duration:stream=codec_type,duration,time_base,nb_frames,sample_rate", "-of", "json", file]));
  return { duration: Number(j.format?.duration), streams: j.streams };
}

/** VMAF (vmaf_v0.6.1), PSNR (Y) and SSIM of `distorted` against `reference`, frame by frame from frame `from` on. libvmaf writes its log in
 *  the folder of the report (or of the segmented file), removed after it is read. */
function picture(distorted, reference, from) {
  const dir = mkdtempSync(path.join(path.dirname(path.resolve(opt("--out") ?? distorted)), ".p3cmp-"));
  try {
    const graph = `[0:v]trim=start_frame=${from},setpts=PTS-STARTPTS[d];[1:v]trim=start_frame=${from},setpts=PTS-STARTPTS[r];[d][r]libvmaf=model=version=vmaf_v0.6.1:feature=name=psnr|name=float_ssim:n_threads=${Math.max(2, Math.min(8, os.cpus().length - 2))}:log_fmt=json:log_path=vmaf.json`;
    run(ffmpeg(), ["-v", "error", "-i", path.resolve(distorted), "-i", path.resolve(reference), "-lavfi", graph, "-f", "null", "-"], { cwd: dir });
    const log = JSON.parse(readFileSync(path.join(dir, "vmaf.json"), "utf8"));
    const frames = log.frames.map((f) => ({ n: f.frameNum + from, vmaf: f.metrics.vmaf, psnrY: f.metrics.psnr_y, ssim: f.metrics.float_ssim }));
    const stat = (key) => {
      const v = frames.map((f) => f[key]).filter((x) => Number.isFinite(x));
      return { mean: v.reduce((s, x) => s + x, 0) / v.length, min: Math.min(...v), frames: v.length };
    };
    const lowest = [...frames].sort((a, b) => a.vmaf - b.vmaf).slice(0, 5);
    return { from, vmaf: stat("vmaf"), psnrY: stat("psnrY"), ssim: stat("ssim"), lowest };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const checks = [];
const check = (label, ok, detail = "") => {
  checks.push({ label, ok: !!ok, detail: String(detail) });
  console.log(`${ok ? "ok  " : "FAIL"} ${label}${detail !== "" ? ` — ${detail}` : ""}`);
};

const report = { segmented: path.resolve(segmented), onePiece: path.resolve(onePiece), joins, started: new Date().toISOString() };
const sv = decodedFrames(segmented, "v:0");
const ov = decodedFrames(onePiece, "v:0");
report.frames = { segmented: sv.length, onePiece: ov.length };
check("the same number of frames", sv.length === ov.length, `${sv.length} vs ${ov.length}`);
const timesDiffer = sv.filter((f, i) => f.pts !== ov[i]?.pts || f.duration !== ov[i]?.duration).length;
check("every frame at the same time and of the same length", timesDiffer === 0, `${timesDiffer} differ`);
const before = sv.slice(0, joins[0]).filter((f, i) => f.md5 !== ov[i]?.md5).length;
check(`before the first join (frames 0 to ${joins[0] - 1}) every picture is the one-piece export's exactly`, before === 0, `${before} of ${joins[0]} differ`);
const after = sv.slice(joins[0]).filter((f, i) => f.md5 !== ov[joins[0] + i]?.md5).length;
report.differFromFirstJoin = after;
console.log(`     from the first join on, ${after} of ${sv.length - joins[0]} pictures differ (the chip's encode of each segment)`);

const sa = decodedFrames(segmented, "a:0");
const oa = decodedFrames(onePiece, "a:0");
const soundDiffer = sa.filter((f, i) => f.md5 !== oa[i]?.md5).length;
report.sound = { frames: [sa.length, oa.length], differ: soundDiffer };
check("the sound, decoded, is the one-piece export's sample for sample", sa.length === oa.length && soundDiffer === 0, `${sa.length} vs ${oa.length} audio frames; ${soundDiffer} differ`);
const shift = sa.filter((f, i) => Math.abs(f.pts - (oa[i]?.pts ?? Infinity)) > 1).length;
check("every sound frame within one sample of the one-piece export's time", shift === 0, `${shift} further apart`);

const si = streamInfo(segmented);
const oi = streamInfo(onePiece);
report.length = { segmented: si, onePiece: oi };
check("the same length", Math.abs(si.duration - oi.duration) < 1e-3, `${si.duration} vs ${oi.duration} s`);

const fromJoin = picture(segmented, onePiece, joins[0]);
const whole = picture(segmented, onePiece, 0);
report.picture = { fromFirstJoin: fromJoin, wholeFile: whole };
check("from the first join on, VMAF against the one-piece file is 98 or more on average", fromJoin.vmaf.mean >= 98, `mean ${fromJoin.vmaf.mean.toFixed(3)} over ${fromJoin.vmaf.frames} frames`);
check("from the first join on, no frame under VMAF 95", fromJoin.vmaf.min >= 95, `lowest ${fromJoin.vmaf.min.toFixed(3)}: ${JSON.stringify(fromJoin.lowest.map((f) => [f.n, Math.round(f.vmaf * 100) / 100]))}`);
console.log(`     from the first join on: PSNR-Y mean ${fromJoin.psnrY.mean.toFixed(2)} dB, lowest ${fromJoin.psnrY.min.toFixed(2)}; SSIM mean ${fromJoin.ssim.mean.toFixed(5)}, lowest ${fromJoin.ssim.min.toFixed(5)}`);
console.log(`     the whole file: VMAF mean ${whole.vmaf.mean.toFixed(3)}, lowest ${whole.vmaf.min.toFixed(3)}`);
for (const j of joins) {
  const near = fromJoin.lowest.filter((f) => Math.abs(f.n - j) <= 2);
  if (near.length) console.log(`     note: among the five lowest frames, ${near.map((f) => f.n).join(", ")} sit at the join at ${j}`);
}

report.checks = checks;
report.ended = new Date().toISOString();
const out = opt("--out");
if (out) writeFileSync(out, JSON.stringify(report, null, 2));
const failed = checks.filter((c) => !c.ok).length;
console.log(`${checks.length - failed} passed, ${failed} failed${out ? `; report ${out}` : ""}`);
process.exit(failed ? 1 : 0);
