// The finished-file check's own rules, with a scripted ffprobe (art-daddy/backlog#474). What the check catches in real files is
// proved with the bundled ffmpeg in finishedFileCheck.smoke.e2e.ts; here, what it does with what ffprobe says: the count comes
// first and a wrong count is never decoded; a probe finds the key frames the spots and the end are read from; the opening is
// decoded as the check always decoded (no `+showall`) and the windows a seek reaches with `+showall`; each decode reads on every
// processor, retried once without the threads only when ffprobe does not know the option; a picture short, or a window not read
// whole, fails the export; and a probe that cannot tell where the windows start leaves the whole file decoded.
import { describe, expect, it } from "vitest";

import type { CommandResult, CommandRunner } from "../tools/command";
import { ProjectStoreAccess } from "../tools/store";
import { MemFs } from "../test/timelineKit";
import { decodePlan, sampleSpots } from "./finishedFileSample";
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

type Decode =
  { pictures: number | null; packets: number } | { code: number; stdout?: string; stderr: string };

interface Script {
  /** The packets the count reads. */
  frames: number;
  /** What the count's run answers instead of reading the file: a run that did not end well, or ended printing `stdout`. */
  count?: { code: number; stdout?: string; stderr: string };
  /** The key frames' times the probe finds, or how it fails. */
  landings?: number[] | "fails" | "garbage";
  /** What the opening's decode reports: pictures made (null: ffprobe left them out) and packets read. */
  opening: Decode;
  /** What the decode of the windows a seek reaches reports. */
  seeked?: Decode;
  /** The decodes fail like an ffprobe that does not know `-threads`. */
  oldProbe?: boolean;
}

/** A key frame every 8 seconds, as the chips' encoders make them at 30 frames a second. */
const KEYS = (duration: number): number[] =>
  sampleSpots(duration, FPS).starts.map((start) => Math.floor(start / 240) * 8);

async function check(duration: number, script: Script, fs = new MemFs()) {
  const calls: string[][] = [];
  const runner: CommandRunner = {
    run: async (program, args): Promise<CommandResult> => {
      if (program !== "ffprobe") return { code: 0, stdout: "", stderr: "" };
      calls.push(args);
      const json = (body: Record<string, unknown>) => ({
        code: 0,
        stdout: JSON.stringify(body),
        stderr: "",
      });
      const stream = (fields: Record<string, unknown>) =>
        json({
          streams: [{ codec_type: "video", ...fields }],
          format: { duration: String(duration) },
        });
      if (args.includes("-count_frames")) {
        if (script.oldProbe && args.includes("-threads"))
          return {
            code: 1,
            stdout: "",
            stderr:
              "Unrecognized option 'threads'.\nError splitting the argument list: Option not found",
          };
        const decode = args.includes("+showall") ? script.seeked : script.opening;
        if (!decode) throw new Error(`unexpected decode: ${args.join(" ")}`);
        if ("code" in decode)
          return { code: decode.code, stdout: decode.stdout ?? "", stderr: decode.stderr };
        return stream({
          ...(decode.pictures === null ? {} : { nb_read_frames: String(decode.pictures) }),
          nb_read_packets: String(decode.packets),
        });
      }
      if (args.includes("-count_packets")) {
        if (script.count)
          return {
            code: script.count.code,
            stdout: script.count.stdout ?? "",
            stderr: script.count.stderr,
          };
        return stream({
          width: 1920,
          height: 1080,
          avg_frame_rate: `${FPS}/1`,
          nb_read_packets: String(script.frames),
          duration: String(script.frames / FPS),
        });
      }
      if (args.includes("packet=pts_time")) {
        const landings = script.landings ?? KEYS(duration);
        if (landings === "fails") return { code: 1, stdout: "", stderr: "Invalid data" };
        if (landings === "garbage") return { code: 0, stdout: "{not json", stderr: "" };
        return json({ packets: landings.map((at) => ({ pts_time: at.toFixed(6) })) });
      }
      // The second probe: the streams and their lengths.
      return stream({ duration: String(duration) });
    },
  };
  await fs.writeTextFile(STAGE, "rendered bytes");
  const result = (await finishRenderJob(
    { store: new ProjectStoreAccess("C:/proj", fs), runner },
    { plan: plan(duration), stagePath: STAGE },
    { code: 0, stdout: "", stderr: "" },
  )) as { ok: boolean; error?: string; checkFailed?: boolean; checkNotMade?: boolean };
  const decodes = calls.filter((args) => args.includes("-count_frames"));
  return {
    result,
    calls,
    probes: calls.filter((args) => args.includes("packet=pts_time")),
    decodes,
    opening: decodes.filter((args) => !args.includes("+showall")),
    seeked: decodes.filter((args) => args.includes("+showall")),
  };
}

const intervalsOf = (args: string[]): string | null =>
  args.includes("-read_intervals") ? args[args.indexOf("-read_intervals") + 1] : null;

describe("the finished-file check (render.ts validateRendered)", () => {
  const LONG = 60;
  const sample = decodePlan(LONG, FPS, KEYS(LONG));
  const whole = { pictures: LONG * FPS, packets: LONG * FPS };
  const good = {
    frames: LONG * FPS,
    opening: { pictures: 80, packets: 80 },
    seeked: { pictures: 760, packets: 760 },
  };

  it("passes a file whose count is whole and whose sample decodes: counted first, then probed, then the opening and the windows", async () => {
    expect(sample.seeked).not.toBeNull();
    const { result, calls, opening, seeked } = await check(LONG, good);
    expect(result.ok).toBe(true);
    // The check's four runs, then the probe of the streams' lengths that follows every check.
    expect(calls).toHaveLength(5);
    expect(calls[0]).toContain("-count_packets");
    expect(calls[0]).not.toContain("-count_frames");
    expect(intervalsOf(calls[1])).toBe(sampleSpots(LONG, FPS).probe);
    expect(calls[1]).not.toContain("-count_frames");
    expect(calls[2]).toBe(opening[0]);
    expect(calls[3]).toBe(seeked[0]);
    expect(intervalsOf(opening[0])).toBe(sample.opening.intervals);
    expect(intervalsOf(seeked[0])).toBe(sample.seeked!.intervals);
    for (const args of [opening[0], seeked[0]])
      expect(args.slice(args.indexOf("-threads"), args.indexOf("-threads") + 2)).toEqual([
        "-threads",
        "0",
      ]);
  });

  it("decodes the opening as the check always decoded, and only the windows a seek reaches with +showall", async () => {
    const { opening, seeked } = await check(LONG, good);
    expect(opening).toHaveLength(1);
    expect(opening[0]).not.toContain("-flags2");
    expect(opening[0]).not.toContain("+showall");
    expect(intervalsOf(opening[0])).toMatch(/^%\+/);
    expect(seeked).toHaveLength(1);
    expect(seeked[0].slice(seeked[0].indexOf("-flags2"), seeked[0].indexOf("-flags2") + 2)).toEqual(
      ["-flags2", "+showall"],
    );
  });

  it("decodes a file of ten seconds or less whole, as before, with no probe and no +showall", async () => {
    const { result, probes, decodes } = await check(8, {
      frames: 8 * FPS,
      opening: { pictures: 8 * FPS, packets: 8 * FPS },
    });
    expect(result.ok).toBe(true);
    expect(probes).toHaveLength(0);
    expect(decodes).toHaveLength(1);
    expect(decodes[0]).not.toContain("-read_intervals");
    expect(decodes[0]).not.toContain("+showall");
  });

  it("refuses a short file whose opening shows fewer pictures than it holds: its first key frame decodes only without +showall", async () => {
    const { result } = await check(6, {
      frames: 6 * FPS,
      opening: { pictures: 120, packets: 6 * FPS },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain(
      "ffprobe decoded 120 pictures of the 180 frames it read from the whole file",
    );
  });

  it("decodes the whole file, without +showall, when the probe cannot say where the windows start", async () => {
    for (const landings of ["fails", "garbage", [8, 24, 40]] as const) {
      const { result, decodes } = await check(LONG, {
        frames: LONG * FPS,
        landings: landings as Script["landings"],
        opening: whole,
      });
      expect(result.ok, String(landings)).toBe(true);
      expect(decodes, String(landings)).toHaveLength(1);
      expect(decodes[0]).not.toContain("-read_intervals");
      expect(decodes[0]).not.toContain("+showall");
    }
  });

  it("decodes the whole file when its key frames lie so far apart that the sample would read it nearly all", async () => {
    // One key frame at the start of a 24-second file: every window would start there.
    const { result, decodes } = await check(24, {
      frames: 24 * FPS,
      landings: [0, 0, 0, 0],
      opening: { pictures: 24 * FPS, packets: 24 * FPS },
    });
    expect(result.ok).toBe(true);
    expect(decodes).toHaveLength(1);
    expect(decodes[0]).not.toContain("-read_intervals");
  });

  it("refuses a wrong count without probing or decoding anything", async () => {
    for (const frames of [LONG * FPS - 1, LONG * FPS + 1]) {
      const { result, calls } = await check(LONG, { ...good, frames });
      expect(result.ok, `${frames}`).toBe(false);
      expect(result.error).toContain(`${frames} frames`);
      expect(calls).toHaveLength(1);
    }
  });

  it("refuses an opening with a picture short, and one that made no picture at all, before the windows are decoded", async () => {
    for (const pictures of [79, null]) {
      const { result, seeked } = await check(LONG, {
        ...good,
        opening: { pictures, packets: 80 },
      });
      expect(result.ok).toBe(false);
      expect(result.error).toContain(
        `ffprobe decoded ${pictures ?? 0} pictures of the 80 frames it read from the start`,
      );
      expect(seeked).toHaveLength(0);
    }
  });

  it("refuses windows with a picture short: a packet that would not decode", async () => {
    const { result } = await check(LONG, { ...good, seeked: { pictures: 759, packets: 760 } });
    expect(result.ok).toBe(false);
    expect(result.error).toContain(
      "ffprobe decoded 759 pictures of the 760 frames it read from the spots and the end",
    );
  });

  it("refuses a decode that did not read all its windows, even with every picture it read made", async () => {
    const opening = sample.opening.leastPackets - 1;
    const seeked = sample.seeked!.leastPackets - 1;
    const short = await check(LONG, { ...good, opening: { pictures: opening, packets: opening } });
    expect(short.result.ok).toBe(false);
    expect(short.result.error).toContain(`which hold at least ${sample.opening.leastPackets}`);
    const spots = await check(LONG, { ...good, seeked: { pictures: seeked, packets: seeked } });
    expect(spots.result.ok).toBe(false);
    expect(spots.result.error).toContain(`which hold at least ${sample.seeked!.leastPackets}`);
  });

  it("refuses a decode that failed, and does not retry it", async () => {
    const { result, decodes } = await check(LONG, {
      ...good,
      seeked: { code: 1, stderr: "Invalid data found when processing input" },
    });
    expect(result.ok).toBe(false);
    expect(result.error).toContain("ffprobe could not decode the spots and the end (code=1)");
    expect(decodes).toHaveLength(2);
  });

  it("retries each decode once without the threads when ffprobe does not know the option, and only then", async () => {
    const { result, opening, seeked } = await check(LONG, { ...good, oldProbe: true });
    expect(result.ok).toBe(true);
    for (const [runs, intervals] of [
      [opening, sample.opening.intervals],
      [seeked, sample.seeked!.intervals],
    ] as const) {
      expect(runs).toHaveLength(2);
      expect(runs[0]).toContain("-threads");
      expect(runs[1]).not.toContain("-threads");
      expect(intervalsOf(runs[1])).toBe(intervals);
    }
  });

  // Review 187-r3, round 8: the check says it saw the picture wrong (`checkFailed`, which the rule for a failure of the graphics chip
  // reads, exportQueue.ts `chipFailureOf`) only when ffprobe ran to its end and printed what it found, and what it found is wrong. A
  // run the system refused to start (the desktop runner answers it with an exit of -1 and nothing printed, tauri.ts `sidecar_run`), one
  // that crashed or ended in an error, and one that printed nothing that reads as its list of the file's streams, refuse the file all
  // the same and say nothing of its picture. Walked over each of the check's runs: the count, the opening's decode and the windows'.
  // Such a check was not made (`checkNotMade`, which keeps the film for another try), unless ffprobe read the bytes and could make
  // nothing of them.
  it("says it saw the picture wrong only when ffprobe read it and found it wrong; a check that could not be made refuses the file and says nothing of the picture", async () => {
    const unmade = {
      "the system refused to start it": {
        code: -1,
        stdout: "",
        stderr:
          "spawn failed: Not enough quota is available to process this command. (os error 1816)",
      },
      "it crashed printing nothing": { code: -1073741502, stdout: "", stderr: "" },
      "another program holds the file": {
        code: 1,
        stdout: "",
        stderr: `${STAGE}: Permission denied`,
      },
      "it ended in an error": { code: 1, stdout: "", stderr: "moov atom not found" },
      "it printed nothing": { code: 0, stdout: "", stderr: "" },
      "it printed what is not JSON": { code: 0, stdout: "{not json", stderr: "" },
      "it printed no list of streams": { code: 0, stdout: "{}", stderr: "" },
    };
    // [name, script, saw the picture wrong, was not made]
    const cases: Array<[string, Script, boolean, boolean]> = [["a good file", good, false, false]];
    for (const [how, run] of Object.entries(unmade)) {
      const notMade = how !== "it ended in an error";
      cases.push(
        [`the count: ${how}`, { ...good, count: run }, false, notMade],
        [`the opening's decode: ${how}`, { ...good, opening: run }, false, notMade],
        [`the windows' decode: ${how}`, { ...good, seeked: run }, false, notMade],
      );
    }
    cases.push(
      ["a count a frame short", { ...good, frames: LONG * FPS - 1 }, true, false],
      [
        "a count with no picture in it",
        { ...good, count: { code: 0, stdout: '{"streams":[]}', stderr: "" } },
        true,
        false,
      ],
      [
        "an opening a picture short",
        { ...good, opening: { pictures: 79, packets: 80 } },
        true,
        false,
      ],
      [
        "an opening with no picture made",
        { ...good, opening: { pictures: null, packets: 80 } },
        true,
        false,
      ],
      [
        "windows a picture short",
        { ...good, seeked: { pictures: 759, packets: 760 } },
        true,
        false,
      ],
      ["windows not read whole", { ...good, seeked: { pictures: 10, packets: 10 } }, true, false],
    );
    const answers: Record<string, { ok: boolean; sawThePicture: boolean; notMade: boolean }> = {};
    for (const [name, script] of cases) {
      const { result } = await check(LONG, script);
      answers[name] = {
        ok: result.ok,
        sawThePicture: result.checkFailed === true,
        notMade: result.checkNotMade === true,
      };
    }
    expect(answers).toEqual(
      Object.fromEntries(
        cases.map(([name, , saw, notMade]) => [
          name,
          { ok: name === "a good file", sawThePicture: saw, notMade },
        ]),
      ),
    );
  });

  it("checks a film the filesystem cannot answer about, and does not call it missing", async () => {
    // Another program holds it for a moment: `exists` says no, `existsSure` refuses.
    const fs = new MemFs();
    Object.assign(fs, {
      exists: async () => false,
      existsSure: async () => {
        throw new Error("could not tell whether it is there");
      },
    });
    const { result, decodes } = await check(
      8,
      {
        frames: 8 * FPS,
        opening: { pictures: 8 * FPS, packets: 8 * FPS },
      },
      fs,
    );
    expect(result).toMatchObject({ ok: true });
    expect(decodes).toHaveLength(1);
  });
});
