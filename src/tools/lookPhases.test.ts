import { readFileSync } from "node:fs";
import path from "node:path";

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  PROCESS_PHASES,
  lookProcessPhases,
  stampedLines,
  timedLogLevel,
  timedLookArgs,
  type ProcessPhases,
} from "./lookPhases";

// Real runs of the shipped ffmpeg (N-127021), made the way a look's runner makes them: every look command's shape, on
// small files, relative paths only (manifest.json: each one's args, exit code and the run's wall time).
const LOGS = path.join(__dirname, "__fixtures__", "lookLogs");
const manifest = JSON.parse(readFileSync(path.join(LOGS, "manifest.json"), "utf8")) as Record<
  string,
  { run_ms: number; code: number; args: string[] }
>;
const logOf = (name: string): string => readFileSync(path.join(LOGS, `${name}.stderr.txt`), "utf8");
const phasesOf = (name: string): ProcessPhases => {
  const p = lookProcessPhases(logOf(name), manifest[name].run_ms, manifest[name].args);
  if (!p) throw new Error(`${name}: no phases`);
  return p;
};
const sum = (p: ProcessPhases): number => PROCESS_PHASES.reduce((n, k) => n + p[k], 0);
/** The stamp of the first line matching `pattern`, ms of the day. */
const stampOf = (name: string, pattern: RegExp): number => {
  const line = stampedLines(logOf(name)).find((l) => pattern.test(l.text));
  if (!line) throw new Error(`${name}: no line ${pattern}`);
  return line.at;
};

describe("where a real look run spent its time", () => {
  it("every phase of every kind of look run is a whole number of ms, none negative, and they add up to the run", () => {
    expect(Object.keys(manifest).length).toBeGreaterThanOrEqual(9);
    for (const name of Object.keys(manifest)) {
      const p = phasesOf(name);
      for (const key of PROCESS_PHASES) {
        expect(Number.isInteger(p[key]), `${name} ${key}`).toBe(true);
        expect(p[key], `${name} ${key}`).toBeGreaterThanOrEqual(0);
      }
      expect(sum(p), name).toBe(manifest[name].run_ms);
    }
  });

  it("a media frame: decoding ends when the frame comes out of the decoder, the filters when the picture reaches the encoder", () => {
    const name = "frame_seek_hevc10";
    const p = phasesOf(name);
    const opened = stampOf(name, /^\[info\] Input #0,/);
    const frame = stampOf(name, /Parsed_showinfo_\d+ @[^\]]*\] \[info\] n:\s*0 /);
    const output = stampOf(name, /^\[info\] Output #0,/);
    expect(p.decode_ms).toBe(frame - opened);
    expect(p.composite_ms).toBe(output - frame);
    // -benchmark's processor time, user and system together: "utime=0.359s stime=0.141s" in this log.
    expect(p.cpu_ms).toBe(359 + 141);
  });

  it("a seek in a file with no index reads more of it than the same seek in the file with its index", () => {
    const missing = phasesOf("frame_seek_vp9_nocues");
    const present = phasesOf("frame_seek_vp9_cues");
    expect(missing.read_mb).toBeGreaterThan(present.read_mb ?? Infinity);
  });

  it("a timeline frame of two layers: both inputs are read, decoding and filtering both counted", () => {
    const name = "timeline_frame_2layers";
    const p = phasesOf(name);
    expect(p.decode_ms).toBeGreaterThan(0);
    expect(p.composite_ms).toBeGreaterThan(0);
    expect(p.encode_ms).toBeGreaterThan(0);
    // Both files' bytes.
    expect(p.read_mb).toBeCloseTo((2268399 + 1343577) / 1e6, 1);
    // Opening ends when the second file is open, decoding at the first frame past a layer's cut (its graph's 16th
    // filter, showinfo_15), encoding when the picture's file is written (before the run's summary), closing at the end.
    const lines = stampedLines(logOf(name));
    const written = lines.filter((l) => /\] Statistics: \d+ bytes written/.test(l.text));
    const opened = stampOf(name, /^\[info\] Input #1,/);
    const frame = stampOf(name, /^\[Parsed_showinfo_\d+ @[^\]]*\] \[info\] n:/);
    const output = stampOf(name, /^\[info\] Output #0,/);
    const wrote = written[written.length - 1].at;
    expect(p.decode_ms).toBe(frame - opened);
    expect(p.composite_ms).toBe(output - frame);
    expect(p.encode_ms).toBe(wrote - output);
    expect(p.close_ms).toBe(lines[lines.length - 1].at - wrote);
  });

  it("a pass decodes until its last frame: its frames are made and written as they come", () => {
    const name = "pass_keyframes_vp9_nocues";
    const p = phasesOf(name);
    const lines = stampedLines(logOf(name)).filter((l) => /\[info\] n:\s*\d+ /.test(l.text));
    expect(lines.length).toBeGreaterThan(1);
    const opened = stampOf(name, /^\[info\] Input #0,/);
    expect(p.decode_ms).toBe(lines[lines.length - 1].at - opened);
    // At `info` ffmpeg does not say what it read: absent, never 0.
    expect(p.read_mb).toBeUndefined();
  });

  it("an overview's batch decodes until its last tile; the sheet, whose graph has no mark, counts its filters as decoding", () => {
    const batch = phasesOf("overview_batch_h264");
    expect(batch.decode_ms).toBeGreaterThan(0);
    const sheet = phasesOf("overview_sheet");
    const opened = stampOf("overview_sheet", /^\[info\] Input #0,/);
    const output = stampOf("overview_sheet", /^\[info\] Output #0,/);
    expect(sheet.decode_ms).toBe(output - opened);
    expect(sheet.composite_ms).toBe(0);
  });

  it("a run that could not open its file spent all of it opening", () => {
    const p = phasesOf("open_failed");
    expect(p.open_ms).toBe(manifest.open_failed.run_ms);
    expect(p.decode_ms + p.composite_ms + p.encode_ms + p.close_ms).toBe(0);
    // It never ran, so -benchmark said no processor time: absent, never a made-up number.
    expect(p.cpu_ms).toBeUndefined();
  });

  it("a log with no stamp says nothing: a process stopped before it wrote, or one not timed", () => {
    expect(lookProcessPhases("", 120, [])).toBeNull();
    expect(lookProcessPhases("cancelled", 120, [])).toBeNull();
    const untimed = logOf("frame_seek_h264").replace(/^\d{2}:\d{2}:\d{2}\.\d{3} /gm, "");
    expect(lookProcessPhases(untimed, 120, manifest.frame_seek_h264.args)).toBeNull();
  });
});

// ---- properties over logs built from the marks a run writes ---------------------------------------------------------

const MARKS = {
  first: "[info] Stream mapping:",
  input: (n: number) => `[info] Input #${n}, matroska,webm, from 'a.mkv':`,
  frame: (n: number, filter = 0) =>
    `[Parsed_showinfo_${filter} @ 000001] [info] n:   ${n} pts:     ${n} pts_time:0.0${n} duration: 1 fmt:yuv420p`,
  output: "[info] Output #0, image2, to 'f.jpg':",
  written: "[AVIOContext @ 000002] [verbose] Statistics: 7476 bytes written, 0 seeks, 1 writeouts",
  summary:
    "[out#0/image2 @ 000004] [info] video:7KiB audio:0KiB subtitle:0KiB other streams:0KiB global headers:0KiB muxing overhead: unknown",
  bench: "[info] bench: utime=0.359s stime=0.141s rtime=0.188s",
  noise: "[h264 @ 000003] [verbose] Reinit context to 1920x1088, pix_fmt: yuv420p",
  exit: "[verbose] Exiting with exit code 0",
};
const stamp = (ms: number): string => {
  const d = ((ms % 86_400_000) + 86_400_000) % 86_400_000;
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(d / 3_600_000))}:${p(Math.floor(d / 60_000) % 60)}:${p(Math.floor(d / 1000) % 60)}.${p(d % 1000, 3)}`;
};
/** A run's log: its marks in order, each `gaps[i]` ms after the one before, from `start` ms of a day. */
function logFrom(start: number, gaps: number[], frames: number, noise: number): string {
  const texts = [
    MARKS.first,
    MARKS.input(0),
    ...Array.from({ length: frames }, (_, i) => MARKS.frame(i)),
    MARKS.output,
    MARKS.written,
    MARKS.exit,
  ];
  let at = start;
  const lines: string[] = [];
  texts.forEach((text, i) => {
    at += gaps[i % gaps.length];
    lines.push(`${stamp(at)} ${text}`);
    for (let k = 0; k < noise; k++) lines.push(`${stamp(at)} ${MARKS.noise}`);
  });
  return lines.join("\r\n");
}
const ONE = ["-i", "a.mkv", "-frames:v", "1", "f.jpg"];

describe("the phases of any run", () => {
  it("add up to the run, whatever its marks, gaps, the clock's day and its noise", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 86_399_999 }),
        fc.array(fc.nat(5000), { minLength: 1, maxLength: 9 }),
        fc.integer({ min: 0, max: 5 }),
        fc.integer({ min: 0, max: 3 }),
        fc.nat(120_000),
        fc.boolean(),
        (start, gaps, frames, noise, run, single) => {
          const log = logFrom(start, gaps, frames, noise);
          const p = lookProcessPhases(log, run, single ? ONE : ["-i", "a.mkv", "k_%03d.jpg"]);
          expect(p).not.toBeNull();
          const lines = stampedLines(log);
          const span = lines[lines.length - 1].at - lines[0].at;
          // A run at least as long as its log is the run; a shorter one (a coarse clock) is the log, scaled to it.
          expect(sum(p!)).toBe(run > 0 ? run : span);
          for (const key of PROCESS_PHASES) expect(p![key]).toBeGreaterThanOrEqual(0);
        },
      ),
    );
  });

  it("are the same with lines no mark reads in between, or with the run's log crossing midnight", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 4000 }), { minLength: 6, maxLength: 6 }),
        fc.integer({ min: 1, max: 4 }),
        fc.integer({ min: 0, max: 3 }),
        (gaps, frames, noise) => {
          const run = gaps.reduce((a, b) => a + b, 0) + 500;
          const plain = lookProcessPhases(logFrom(3_600_000, gaps, frames, 0), run, ONE);
          const noisy = lookProcessPhases(logFrom(3_600_000, gaps, frames, noise), run, ONE);
          const midnight = lookProcessPhases(logFrom(86_400_000 - 2000, gaps, frames, 0), run, ONE);
          expect(noisy).toEqual(plain);
          expect(midnight).toEqual(plain);
        },
      ),
    );
  });

  it("put each part between two marks where it belongs: a slower decoder is more decoding, never more of anything else", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 4000 }), { minLength: 6, maxLength: 6 }),
        fc.integer({ min: 1, max: 3000 }),
        (gaps, slower) => {
          const frames = 1;
          const run = gaps.reduce((a, b) => a + b, 0) + slower + 100;
          const base = lookProcessPhases(logFrom(0, gaps, frames, 0), run, ONE)!;
          // gaps[2] is the time from the input being open to the frame coming out of the decoder.
          const slow = [...gaps];
          slow[2] += slower;
          const more = lookProcessPhases(logFrom(0, slow, frames, 0), run, ONE)!;
          expect(more.decode_ms - base.decode_ms).toBe(slower);
          expect(more.composite_ms).toBe(base.composite_ms);
          expect(more.encode_ms).toBe(base.encode_ms);
          expect(more.close_ms).toBe(base.close_ms);
          // The run did not get longer, so the time ffmpeg did not log (its start) is what gave way.
          expect(base.open_ms - more.open_ms).toBe(slower);
        },
      ),
    );
  });

  it("end each phase at its mark: the last input open, the first frame of one picture or the last of many, the encoder's first picture, the files written", () => {
    fc.assert(
      fc.property(
        fc.array(fc.integer({ min: 1, max: 4000 }), { minLength: 1, maxLength: 7 }),
        fc.integer({ min: 1, max: 12 }),
        fc.integer({ min: 0, max: 14 }),
        fc.nat(30),
        fc.boolean(),
        fc.boolean(),
        fc.nat(2000),
        (gaps, inputs, frames, filter, single, verbose, unlogged) => {
          // As ffmpeg writes it: at `verbose` each written file's statistics come before the summary; at `info`
          // (a pass) only the summary says the run is ending.
          const texts = [
            MARKS.first,
            ...Array.from({ length: inputs }, (_, n) => MARKS.input(n)),
            ...Array.from({ length: frames }, (_, n) => MARKS.frame(n, filter)),
            MARKS.output,
            ...(verbose ? [MARKS.written] : []),
            MARKS.summary,
            MARKS.bench,
            ...(verbose ? [MARKS.exit] : []),
          ];
          let clock = 3_600_000;
          const at = texts.map((_, i) => (clock += gaps[i % gaps.length]));
          const log = texts.map((text, i) => `${stamp(at[i])} ${text}`).join("\n");
          const span = at[at.length - 1] - at[0];
          // Many pictures with a `1` among their other values: one thread, not one picture.
          const args = single
            ? ONE
            : [
                "-threads",
                "1",
                "-i",
                "a.mkv",
                "-frames:v",
                String(Math.max(2, frames)),
                "k_%03d.jpg",
              ];
          const p = lookProcessPhases(log, span + unlogged, args)!;
          const opened = at[inputs];
          const output = at[1 + inputs + frames];
          const decoded = frames ? at[inputs + (single ? 1 : frames)] : output;
          const wrote = at[texts.indexOf(verbose ? MARKS.written : MARKS.summary)];
          expect(p.open_ms).toBe(opened - at[0] + unlogged);
          expect(p.decode_ms).toBe(decoded - opened);
          expect(p.composite_ms).toBe(output - decoded);
          expect(p.encode_ms).toBe(wrote - output);
          expect(p.close_ms).toBe(at[at.length - 1] - wrote);
          expect(p.cpu_ms).toBe(359 + 141);
        },
      ),
    );
  });
});

describe("a look's ffmpeg command, timed", () => {
  // Names and numbers: a look's own commands say `-loglevel error`, `-loglevel level+info` or `-v error` (lookDecode.ts).
  const LEVEL_WORDS = [
    "quiet",
    "panic",
    "fatal",
    "error",
    "warning",
    "info",
    "verbose",
    "debug",
    "16",
    "40",
    "48",
  ];
  const arb = fc.record({
    flag: fc.constantFrom("-loglevel", "-v"),
    level: fc.option(
      fc.tuple(
        fc.subarray(["repeat", "level", "time", "datetime"]),
        fc.constantFrom(...LEVEL_WORDS),
      ),
    ),
    progress: fc.boolean(),
    bench: fc.boolean(),
    rest: fc.array(
      fc.constantFrom("-y", "-hide_banner", "-nostats", "-ss", "4.5", "-i", "a.mkv", "out.jpg"),
      { maxLength: 8 },
    ),
  });
  type Built = typeof arb extends fc.Arbitrary<infer T> ? T : never;
  const build = (a: Built): string[] => [
    ...(a.bench ? ["-benchmark"] : []),
    ...(a.level ? [a.flag, [...a.level[0], a.level[1]].join("+")] : []),
    ...(a.progress ? ["-progress", "pipe:1"] : []),
    ...a.rest,
  ];
  const LEVEL_NUM: Record<string, number> = {
    quiet: -8,
    panic: 0,
    fatal: 8,
    error: 16,
    warning: 24,
    info: 32,
    verbose: 40,
    debug: 48,
    "16": 16,
    "40": 40,
    "48": 48,
  };

  it("stamps every line, benchmarks once, never logs less than it asked or below info, and keeps everything else in order", () => {
    fc.assert(
      fc.property(arb, fc.boolean(), (a, readsStdout) => {
        const args = build(a);
        const out = timedLookArgs(args, readsStdout);
        expect(out.filter((x) => x === "-benchmark")).toHaveLength(1);
        const at = out.indexOf("-loglevel");
        expect(out.filter((x) => x === "-loglevel" || x === "-v")).toHaveLength(1);
        const words = out[at + 1].split("+");
        expect(words).toEqual(expect.arrayContaining(["level", "time"]));
        expect(words).not.toContain("datetime");
        const level = LEVEL_NUM[words[words.length - 1]];
        const asked = a.level ? LEVEL_NUM[a.level[1]] : 32;
        expect(level).toBeGreaterThanOrEqual(Math.max(32, asked));
        // A level at info or above is kept as it was (a pass stays at info, where its packet filter is quiet).
        if (asked >= 32) expect(level).toBe(asked);
        const kept = out.filter((_, i) => i !== at && i !== at + 1 && out[i] !== "-benchmark");
        const expected = args.filter(
          (x, i) =>
            x !== "-benchmark" &&
            !(x === a.flag || args[i - 1] === a.flag) &&
            !(!readsStdout && (x === "-progress" || args[i - 1] === "-progress")),
        );
        expect(kept).toEqual(expected);
        // Timing a timed command changes nothing.
        expect(timedLookArgs(out, readsStdout)).toEqual(out);
      }),
    );
  });

  it("keeps a -progress somebody reads", () => {
    expect(timedLookArgs(["-progress", "pipe:1", "-i", "a"], true)).toContain("-progress");
    expect(timedLookArgs(["-progress", "pipe:1", "-i", "a"], false)).not.toContain("-progress");
  });

  it("raises a quiet command to verbose and adds the flags to one with only flags", () => {
    expect(timedLogLevel("warning")).toBe("level+time+verbose");
    expect(timedLogLevel("level+info")).toBe("level+time+info");
    expect(timedLogLevel("+repeat")).toBe("repeat+level+time+info");
    expect(timedLogLevel(undefined)).toBe("level+time+info");
  });
});
