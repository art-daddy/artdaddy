// The shipped ffmpeg against backlog #279 and #280 (real binaries; `npx vitest run --config
// vitest.smoke.config.ts src/tools/ffmpegArgs.smoke.e2e.ts`).
//
// #279: run_ffmpeg pasted a project file's path into a filtergraph as it was, and on Windows the
// drive's colon ended the filter's option, so every command whose filter named {out} failed with
// -22. #280: a failed run's reply showed the agent ffmpeg's banner and "I/O error", never the line
// that said what was wrong.
//
// The project here sits in a folder whose name holds every character either of ffmpeg's parsers
// reads as special that Windows allows in a name, under a drive path. The field's calls are replayed
// on media made here, never a person's.
import { promises as fsp } from "node:fs";
import path from "node:path";

import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import type { ClientToolContext } from "./context";
import { fillArgs } from "./ffmpegArgs";
import { runFfmpegTool } from "./media";
import { scrubAbsolutePaths } from "../agent/scrubPaths";
import { parseGraph } from "../test/ffmpegGraphModel";
import {
  ff,
  have,
  installE2EDocuments,
  libRef,
  mkCtx,
  nodeRunner,
  openE2EDoc,
  resetE2EDocuments,
} from "./__e2e";

type Rec = Record<string, unknown>;

const FOLDER = "ffmpeg paths [it's], a;b=c Ã¼æ—¥æœ¬";
let root = "";
let dir = "";
let ctx: ClientToolContext;
let echoes = 0;

beforeAll(async () => {
  installE2EDocuments();
  root = path.resolve("reports", "qa", "ffmpeg-paths", `smoke-${process.pid}-${Date.now()}`);
  dir = path.join(root, FOLDER).replace(/\\/g, "/");
  await fsp.mkdir(dir, { recursive: true });
  await openE2EDoc(dir);
  ctx = mkCtx(dir);
});
afterAll(async () => {
  await resetE2EDocuments();
  await fsp.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

/** What ffmpeg read from each value text written into a metadata filter's `value=`: the filter adds
 *  them to a frame as k0, k1, ..., and a second one prints the frame's metadata to a file. The file
 *  holds a line of frame numbers, then `k0=<value>` and so on, each ended by a newline. */
async function ffmpegPrints(valueTexts: string[]): Promise<string> {
  const printed = `${dir}/echo-${echoes++}.txt`;
  const graph = [
    ...valueTexts.map((v, i) => `metadata=mode=add:key=k${i}:value=${v}`),
    fillArgs(["-vf", "metadata=mode=print:file={out}"], { out: printed }).args[1],
  ].join(",");
  const r = await nodeRunner.run("ffmpeg", [
    ...["-y", "-nostdin", "-f", "lavfi", "-i", "nullsrc=s=16x16:d=0.04", "-vf", graph],
    ...["-frames:v", "1", "-f", "null", "-"],
  ]);
  expect(r.code, r.stderr.slice(-800)).toBe(0);
  const text = await fsp.readFile(printed, "utf8");
  return text.slice(text.indexOf("\n") + 1);
}
const printOf = (values: string[]) => values.map((v, i) => `k${i}=${v}\n`).join("");

/** The value ffmpeg's parser reads from `text` after `value=`, by the model. */
function modelReads(text: string): string {
  const [[filter]] = parseGraph(`metadata=mode=add:key=k:value=${text}`);
  return filter.options!.find(([k]) => k === "value")![1];
}

describe("the parser model reads what the shipped ffmpeg reads", () => {
  it("on texts that use each rule of both levels", async () => {
    expect(await have("ffmpeg")).toBe(true);
    const texts = [
      "plain",
      "a\\\\\\:b", // a colon escaped for both levels
      "\\'a:b\\'", // quoted at the option level, the quotes escaped at the graph level
      "' lead'", // quoted at the graph level only: the option level drops the space
      "\\\\\\ lead", // a space escaped for both levels
      "trail\\\\\\ ",
      "trail ", // an unescaped space at the end is dropped
      "x\\\\\\\\", // a backslash, escaped for both
      "\\\\'q\\\\'",
      "''",
      "a''b",
      "a=b",
      "%{n}",
      "Ã©æ—¥æœ¬ðŸ˜€",
      "'a,b;c[d]e'",
      "a\\,b\\;c\\[d\\]e",
    ];
    const read = texts.map(modelReads);
    expect(await ffmpegPrints(texts)).toBe(printOf(read));
    // Most texts are not read as themselves: the rules were at work.
    expect(read.filter((v, i) => v !== texts[i])).toHaveLength(12);
  });
});

describe("a value fillArgs escapes reads back exactly, in the shipped ffmpeg", () => {
  // Each way the agent may have opened a value around the placeholder (see ffmpegArgs.test.ts).
  const SPOTS = [
    "P",
    "'P'",
    "\\P",
    "\\'P\\'",
    "\\''P'\\'",
    "\\'\\P\\'",
    "\\\\P",
    "'\\P'",
    "\\\\\\P",
  ];
  const char = fc.constantFrom(
    ...Array.from({ length: 95 }, (_, i) => String.fromCharCode(32 + i)),
    "\t",
    "\n",
    "\r",
    "Ã©",
    "æ—¥",
    "ðŸ˜€",
  );

  it("for generated values with every special character, in every spot", async () => {
    const values = fc.sample(fc.string({ unit: char, minLength: 1, maxLength: 12 }), {
      numRuns: 120,
      seed: 279,
    });
    const texts = values.map((value, i) => {
      const spot = SPOTS[i % SPOTS.length].replace("P", "{v}");
      const filled = fillArgs(["-vf", `metadata=value=${spot}`], { v: value }).args[1];
      return filled.slice("metadata=value=".length);
    });
    expect(await ffmpegPrints(texts)).toBe(printOf(values));
  });
});

// ---- run_ffmpeg, end to end ------------------------------------------------------------------

let src = "";
let exported = "";
async function media(): Promise<void> {
  if (src) return;
  const footage = `${dir}/footage [1]`;
  await fsp.mkdir(footage, { recursive: true });
  const srcPath = `${footage}/it's, v=2; Ã¼.mp4`;
  // 3 s: a tone that goes silent at 1.5 s, and a picture that goes black at 2 s.
  await ff([
    ...["-y", "-f", "lavfi", "-i", "testsrc=size=320x240:rate=25:duration=3"],
    ...["-f", "lavfi", "-i", "sine=frequency=440:duration=3"],
    "-filter_complex",
    "[1:a]volume=enable='gte(t,1.5)':volume=0,pan=stereo|c0=c0|c1=c0[a];[0:v]drawbox=enable='gte(t,2)':color=black:t=fill[v]",
    ...["-map", "[v]", "-map", "[a]", "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac"],
    ...["-shortest", srcPath],
  ]);
  const exportedPath = `${footage}/export [final].mp4`;
  await ff(["-y", "-i", srcPath, "-c:v", "copy", "-c:a", "aac", exportedPath]);
  src = await libRef(ctx, srcPath);
  exported = await libRef(ctx, exportedPath);
}

async function run(inputs: string[], args: string[], output: string): Promise<Rec> {
  await media();
  const ids = inputs.map((i) => (i === "src" ? src : exported));
  return (await runFfmpegTool({ inputs: ids, args, output_name: output }, ctx)) as Rec;
}
async function outputText(r: Rec): Promise<string> {
  expect(r.ok, JSON.stringify(scrubAbsolutePaths(r))).toBe(true);
  return fsp.readFile(`${dir}/${String(r.output_ref)}`, "utf8");
}

describe("run_ffmpeg with a filter that names {out} (the field's calls, on media made here)", () => {
  // The field's case exactly: a project folder with nothing special in its name, under a drive.
  // On Windows the drive's colon alone made this -22 ("No option name near '/Users/you/...'").
  it("in a plain project folder, the filter writes {out} (the drive's colon alone broke it)", async () => {
    const plainDir = path.join(root, "plain").replace(/\\/g, "/");
    await fsp.mkdir(plainDir, { recursive: true });
    await openE2EDoc(plainDir);
    const plain = mkCtx(plainDir);
    const tone = `${plainDir}/tone.wav`;
    await ff([
      ...["-y", "-f", "lavfi", "-i", "sine=frequency=440:duration=2", "-af"],
      ...["volume=enable='gte(t,1)':volume=0", tone],
    ]);
    const ref = await libRef(plain, tone);
    const r = (await runFfmpegTool(
      {
        inputs: [ref],
        args: [
          ...["-i", "{in0}", "-vn", "-af"],
          "silencedetect=n=-40dB:d=0.04,ametadata=mode=print:file={out}",
          ...["-f", "null", "-"],
        ],
        output_name: "silences.txt",
      },
      plain,
    )) as Rec;
    expect(r.ok, JSON.stringify(scrubAbsolutePaths(r))).toBe(true);
    const text = await fsp.readFile(`${plainDir}/${String(r.output_ref)}`, "utf8");
    expect(text).toMatch(/lavfi\.silence_start=\d/);
  });
  it("finds the silence, in a file the filter wrote to {out}", async () => {
    const r = await run(
      ["src"],
      [
        ...["-ss", "0.2", "-t", "2.6", "-i", "{in0}", "-vn", "-af"],
        "silencedetect=n=-40dB:d=0.04,ametadata=mode=print:file={out}",
        ...["-f", "null", "-"],
      ],
      "phrase_silences.txt",
    );
    expect(await outputText(r)).toMatch(/lavfi\.silence_start=1\.\d+/);
  });

  it("measures the difference of two mixes into {out}, from a filter_complex ending in a label", async () => {
    const r = await run(
      ["src", "exported"],
      [
        ...["-i", "{in0}", "-i", "{in1}", "-filter_complex"],
        "[0:a:0]atrim=start=0.2:end=2.8,asetpts=PTS-STARTPTS,volume=2,aresample=48000[a0];[1:a:0]asetpts=PTS-STARTPTS,aresample=48000[a1];[a0][a1]amix=inputs=2:weights='1 -1':normalize=0:duration=shortest,astats=metadata=1:reset=0,aselect='gte(t,1.0)',ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file={out}[qc]",
        ...["-map", "[qc]", "-vn", "-f", "null", "-"],
      ],
      "audio_check.txt",
    );
    expect(await outputText(r)).toMatch(/lavfi\.astats\.Overall\.RMS_level=-?\d/);
  });

  it("finds the black frames, in a file the video filter wrote to {out}", async () => {
    const r = await run(
      ["exported"],
      [
        ...["-i", "{in0}", "-an", "-vf"],
        "blackdetect=d=0.05:pix_th=0.02:pic_th=0.98,metadata=mode=print:file={out}",
        ...["-f", "null", "-"],
      ],
      "black_frames.txt",
    );
    expect(await outputText(r)).toMatch(/lavfi\.black_start=2/);
  });

  it("a mix with its own layouts set measures the same way", async () => {
    const r = await run(
      ["src", "exported"],
      [
        ...["-i", "{in0}", "-i", "{in1}", "-filter_complex"],
        "[0:a:0]atrim=start=0.2:end=2.8,asetpts=PTS-STARTPTS,volume=2,aresample=48000,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a0];[1:a:0]asetpts=PTS-STARTPTS,aresample=48000,aeval='-val(0)|-val(1)':c=stereo,aformat=sample_fmts=fltp:sample_rates=48000:channel_layouts=stereo[a1];[a0][a1]amix=inputs=2:weights='1 1':normalize=0:duration=shortest,astats=metadata=1:reset=0,aselect='gte(t,1.0)',ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file={out}[qc]",
        ...["-map", "[qc]", "-vn", "-f", "null", "-"],
      ],
      "continuity.txt",
    );
    expect(await outputText(r)).toMatch(/lavfi\.astats\.Overall\.RMS_level=/);
  });

  it("works with the quotes an agent may put around {out}, and with an input read by a filter", async () => {
    const quoted = await run(
      ["src"],
      [
        "-i",
        "{in0}",
        "-vn",
        "-af",
        "silencedetect=d=0.04,ametadata=mode=print:file='{out}'",
      ].concat(["-f", "null", "-"]),
      "quoted.txt",
    );
    expect(await outputText(quoted)).toMatch(/lavfi\.silence_start=/);
    // The input's own folder and name hold the special characters this time.
    const tone = await run(
      ["src"],
      ["-f", "lavfi", "-i", "amovie={in0}", "-t", "1", "{out}"],
      "tone.wav",
    );
    expect(tone.ok, JSON.stringify(scrubAbsolutePaths(tone))).toBe(true);
    expect(tone.kind).toBe("audio");
    expect(Number(tone.duration_s)).toBeCloseTo(1, 1);
  });
});

describe("a failed run's reply says why (backlog #280)", () => {
  /** What the agent reads of a failed run: the reply after the boundary every tool result crosses. */
  async function failure(inputs: string[], args: string[], output: string): Promise<string> {
    const r = scrubAbsolutePaths(await run(inputs, args, output));
    expect(r.ok).toBe(false);
    const tail = String(r.stderr_tail);
    expect(tail).not.toMatch(/ffmpeg version|configuration:|libavutil/);
    expect(tail).not.toContain(FOLDER);
    expect(tail).not.toContain("footage [1]");
    return tail;
  }

  it("names a filter that does not exist", async () => {
    const tail = await failure(["src"], ["-i", "{in0}", "-af", "foo", "{out}"], "x.wav");
    expect(tail).toContain("No such filter: 'foo'");
    expect(tail).toContain("from '{in0}'");
    expect(tail).toContain("Error opening output file {out}.");
  });

  it("names the filter that could not set up a merge (the field's null test)", async () => {
    const tail = await failure(
      ["src", "exported"],
      [
        ...["-i", "{in0}", "-i", "{in1}", "-filter_complex"],
        "[0:a:0]atrim=start=0.2:end=2.8,asetpts=PTS-STARTPTS,volume=2,aresample=48000[a0];[1:a:0]asetpts=PTS-STARTPTS,aresample=48000[a1];[a0][a1]amerge=inputs=2,aeval='val(0)-val(2)|val(1)-val(3)':c=stereo,astats=metadata=1:reset=0,aselect='gte(t,1.0)',ametadata=mode=print:key=lavfi.astats.Overall.RMS_level:file={out}[qc]",
        ...["-map", "[qc]", "-vn", "-f", "null", "-"],
      ],
      "null_test.txt",
    );
    // The amerge filter's own words, which sit before ffmpeg's lines about stopping its threads.
    expect(tail).toContain("[Parsed_amerge_6 @");
    expect(tail).toContain("No channel layout for input 1");
    expect(tail).toContain("Consider inserting the (a)format filter");
  });

  it("echoes a graph it cannot parse with {out} where the path went", async () => {
    const tail = await failure(
      ["src"],
      [
        "-i",
        "{in0}",
        "-filter_complex",
        "[0:a]ametadata=mode=print:file={out}[qc",
        "-f",
        "null",
        "-",
      ],
      "broken.txt",
    );
    expect(tail).toContain("ametadata=mode=print:file={out}[qc");
  });
});
