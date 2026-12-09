// The finished-file check's own rules, with a scripted ffprobe (art-daddy/backlog#474). What the check catches in real files is
// proved with the bundled ffmpeg in finishedFileCheck.smoke.e2e.ts; here, what it does with what ffprobe says: the count comes
// first and a wrong count is never decoded; the decode reads the sample on every processor, retried once without the threads
// only when ffprobe does not know the option; a picture short, or a sample not read whole, fails the export.
import { describe, expect, it } from "vitest";

import type { CommandResult, CommandRunner } from "../tools/command";
import { ProjectStoreAccess } from "../tools/store";
import { MemFs } from "../test/timelineKit";
import { decodeSample } from "./finishedFileSample";
import { finishRenderJob, RENDER_CONTRACT_VERSION, type ExportJobPlan } from "./render";

const STAGE = "C:/out/export.partial";
const FPS = 30;

const plan = (duration: number): ExportJobPlan => ({
  contractVersion: RENDER_CONTRACT_VERSION,
  duration,
  output: { width: 1920, height: 1080, fps: FPS },
  frame: false,
  audioMustSpanVideo: false,
  audioExpected: false,
  warnings: [],
  sources: [],
});

interface Script {
  /** The packets the count reads. */
  frames: number;
  /** What the decode reports: pictures made and packets read. */
  decode: { pictures: number; packets: number } | { code: number; stderr: string };
  /** The decode fails like an ffprobe that does not know `-threads`. */
  oldProbe?: boolean;
}

async function check(duration: number, script: Script) {
  const calls: string[][] = [];
  const runner: CommandRunner = {
    run: async (program, args): Promise<CommandResult> => {
      if (program !== "ffprobe") return { code: 0, stdout: "", stderr: "" };
      calls.push(args);
      const json = (stream: Record<string, unknown>) => ({
        code: 0,
        stdout: JSON.stringify({
          streams: [{ codec_type: "video", ...stream }],
          format: { duration: String(duration) },
        }),
        stderr: "",
      });
      if (args.includes("-count_frames")) {
        if (script.oldProbe && args.includes("-threads"))
          return {
            code: 1,
            stdout: "",
            stderr:
              "Unrecognized option 'threads'.\nError splitting the argument list: Option not found",
          };
        if ("code" in script.decode)
          return { code: script.decode.code, stdout: "", stderr: script.decode.stderr };
        return json({
          nb_read_frames: String(script.decode.pictures),
          nb_read_packets: String(script.decode.packets),
        });
      }
      if (args.includes("-count_packets"))
        return json({
          width: 1920,
          height: 1080,
          avg_frame_rate: `${FPS}/1`,
          nb_read_packets: String(script.frames),
          duration: String(script.frames / FPS),
        });
      // The second probe: the streams and their lengths.
      return json({ duration: String(duration) });
    },
  };
  const fs = new MemFs();
  await fs.writeTextFile(STAGE, "rendered bytes");
  const result = (await finishRenderJob(
    { store: new ProjectStoreAccess("C:/proj", fs), runner },
    { plan: plan(duration), stagePath: STAGE },
    { code: 0, stdout: "", stderr: "" },
  )) as { ok: boolean; error?: string };
  return { result, calls, decodes: calls.filter((args) => args.includes("-count_frames")) };
}

describe("the finished-file check (render.ts validateRendered)", () => {
  const LONG = 60;
  const sample = decodeSample(LONG, FPS);

  it("passes a file whose count is whole and whose sample decodes, after counting first and decoding only the sample", async () => {
    const { result, calls, decodes } = await check(LONG, {
      frames: LONG * FPS,
      decode: { pictures: 211, packets: 211 },
    });
    expect(result.ok).toBe(true);
    expect(calls[0]).toContain("-count_packets");
    expect(calls[0]).not.toContain("-count_frames");
    expect(decodes).toHaveLength(1);
    expect(decodes[0][decodes[0].indexOf("-read_intervals") + 1]).toBe(sample.intervals);
    expect(
      decodes[0].slice(decodes[0].indexOf("-threads"), decodes[0].indexOf("-threads") + 2),
    ).toEqual(["-threads", "0"]);
  });

  it("decodes a file of ten seconds or less whole, as before", async () => {
    const { result, decodes } = await check(8, {
      frames: 8 * FPS,
      decode: { pictures: 8 * FPS, packets: 8 * FPS },
    });
    expect(result.ok).toBe(true);
    expect(decodes[0]).not.toContain("-read_intervals");
  });

  it("refuses a wrong count without decoding anything", async () => {
    for (const frames of [LONG * FPS - 1, LONG * FPS + 1]) {
      const { result, decodes } = await check(LONG, {
        frames,
        decode: { pictures: 211, packets: 211 },
      });
      expect(result.ok, `${frames}`).toBe(false);
      expect(result.error).toContain(`${frames} frames`);
      expect(decodes).toHaveLength(0);
    }
  });

  it("refuses a sample with a picture short: a packet that would not decode", async () => {
    const { result } = await check(LONG, {
      frames: LONG * FPS,
      decode: { pictures: 210, packets: 211 },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain(
      "ffprobe decoded 210 pictures of the 211 frames it read from the start, the end and 3 spots between",
    );
  });

  it("refuses a decode that did not read the whole sample, even with every picture it read made", async () => {
    const short = sample.leastPackets - 1;
    const { result } = await check(LONG, {
      frames: LONG * FPS,
      decode: { pictures: short, packets: short },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain(`which hold at least ${sample.leastPackets}`);
  });

  it("refuses a decode that failed, and does not retry it", async () => {
    const { result, decodes } = await check(LONG, {
      frames: LONG * FPS,
      decode: { code: 1, stderr: "Invalid data found when processing input" },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain(
      "ffprobe could not decode the start, the end and 3 spots between (code=1)",
    );
    expect(decodes).toHaveLength(1);
  });

  it("retries the decode once without the threads when ffprobe does not know the option, and only then", async () => {
    const { result, decodes } = await check(LONG, {
      frames: LONG * FPS,
      decode: { pictures: 211, packets: 211 },
      oldProbe: true,
    });
    expect(result.ok).toBe(true);
    expect(decodes).toHaveLength(2);
    expect(decodes[0]).toContain("-threads");
    expect(decodes[1]).not.toContain("-threads");
    expect(decodes[1][decodes[1].indexOf("-read_intervals") + 1]).toBe(sample.intervals);
  });
});
