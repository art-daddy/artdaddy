// The picture rule of 14 Nov 2026 (its second version), as the export's real-ffmpeg tests hold a change that encodes frames again to it: VMAF 98
// or higher on average and no frame below 95, frame by frame against today's file (art-daddy/backlog#474; the owner also looks at three
// side-by-side samples, which no test does). A long export drawn in segments (exportSegments.ts) hands the chip today's frames, and its first
// segment is today's encode of them, frame for frame: its frames before the first join are today's file and only those from the first join on
// can differ. So the rule is held on the frames from the first join on, and the whole file's numbers are stated beside them, never instead of
// them: identical frames pooled with the ones that differ would carry an average they do not have (review of art-daddy/artdaddy#170, S2).
import { promises as fsp } from "node:fs";
import path from "node:path";

import { nodeRunner } from "../tools/__e2e";

export const PICTURE_RULE = { vmafMean: 98, vmafMin: 95 } as const;

export interface FrameScore {
  readonly frame: number;
  readonly vmaf: number;
  readonly psnrY: number;
  readonly ssim: number;
}

export interface Population {
  readonly frames: number;
  readonly vmaf: { readonly mean: number; readonly min: number };
  readonly psnrY: { readonly mean: number; readonly min: number };
  readonly ssim: { readonly mean: number; readonly min: number };
  /** How many of its frames score below the rule's lowest frame. */
  readonly under: number;
  /** Its five lowest frames by VMAF, lowest first. */
  readonly lowest: readonly FrameScore[];
}

export interface ScoresAcrossJoin {
  /** The first frame after the first join, in the file's own frame count. */
  readonly firstJoin: number;
  readonly wholeFile: Population;
  readonly afterFirstJoin: Population;
}

function population(frames: readonly FrameScore[]): Population {
  const of = (pick: (frame: FrameScore) => number) => {
    const values = frames.map(pick);
    return {
      mean: values.reduce((sum, value) => sum + value, 0) / values.length,
      min: Math.min(...values),
    };
  };
  return {
    frames: frames.length,
    vmaf: of((frame) => frame.vmaf),
    psnrY: of((frame) => frame.psnrY),
    ssim: of((frame) => frame.ssim),
    under: frames.filter((frame) => frame.vmaf < PICTURE_RULE.vmafMin).length,
    lowest: [...frames].sort((a, b) => a.vmaf - b.vmaf).slice(0, 5),
  };
}

/** VMAF (with PSNR and SSIM) of `distorted` against `reference`, frame by frame (the files hold the same frames at the same times, which the
 *  caller has checked), for the whole file and for its frames from `firstJoin` on. The per-frame log is written to `dir`/vmaf.json and kept. */
export async function scoresAcrossJoin(
  reference: string,
  distorted: string,
  dir: string,
  firstJoin: number,
): Promise<ScoresAcrossJoin> {
  await fsp.mkdir(dir, { recursive: true });
  const r = await nodeRunner.run(
    "ffmpeg",
    [
      "-v", "error", "-i", distorted, "-i", reference,
      "-lavfi", "[0:v][1:v]libvmaf=log_fmt=json:log_path=vmaf.json:feature=name=psnr|name=float_ssim:n_threads=4",
      "-f", "null", "-",
    ],
    undefined,
    dir,
  ); // prettier-ignore
  if (r.code !== 0) throw new Error(`libvmaf failed: ${r.stderr.slice(-800)}`);
  const report = JSON.parse(await fsp.readFile(path.join(dir, "vmaf.json"), "utf8")) as {
    frames: { frameNum: number; metrics: Record<string, number> }[];
  };
  const frames: FrameScore[] = report.frames.map((frame) => ({
    frame: frame.frameNum,
    vmaf: frame.metrics.vmaf,
    psnrY: frame.metrics.psnr_y,
    ssim: frame.metrics.float_ssim,
  }));
  const after = frames.filter((frame) => frame.frame >= firstJoin);
  if (after.length === 0) throw new Error(`no frame at or after the first join (${firstJoin})`);
  return { firstJoin, wholeFile: population(frames), afterFirstJoin: population(after) };
}
