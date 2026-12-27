// The encoder an export uses: which maker's graphics chip and what it is told, the processor's faster setting, and the
// one rule that decides between them. Pure: nothing here reads the PC, builds a command or starts anything, so every
// rule is testable without an export. The same table feeds the export's command AND the chip's own test, so the test
// can never prove one set of arguments while the export runs another (exporter document 19.7, I-S4-1).
//
// The graphics chip is the FINAL ENCODER only: the picture is still decoded and composed on the processor.

export const CHIP_MAKERS = ["amd", "nvidia", "intel", "apple"] as const;
export type ChipMaker = (typeof CHIP_MAKERS)[number];

/** Which maker's chip is tried first when a PC has more than one (a laptop with an Intel chip and an NVIDIA card). A Mac
 *  reports only its own Apple chip, so where "apple" sits never decides between two. */
export const CHIP_PREFERENCE: readonly ChipMaker[] = ["nvidia", "amd", "intel", "apple"];

export type Tier = "high" | "medium" | "low";

/** Every way an export can be encoded, and the key its history (time, memory, size) is kept under: a measurement
 *  made with one encoder never speaks for another. */
export const ENCODER_IDS = [
  "x264-crf",
  "x264-crf-threads2",
  "x264-crf-threads4",
  "x264-fast",
  "x264-fast-threads2",
  "chip-amd",
  "chip-nvidia",
  "chip-intel",
  "chip-apple",
] as const;
export type ExportEncoder = (typeof ENCODER_IDS)[number];

export type EncoderKind = "x264" | "x264_fast" | ChipMaker;

/** The thread counts the streamed engine pins its final x264 to (exportOptions.ts `finalEncoderPolicy`); null is a count it does
 *  not pin (the one-pass engine leaves it to ffmpeg). The faster setting runs one or two: four made it no faster where it was
 *  measured (art-daddy/backlog#596), so no id names it on four. */
export type X264Threads = 1 | 2 | 4;

/** The id names x264's pinned thread count, so each count keeps its own measurements: four threads read a run at the count before them only
 *  while they have no time of their own, and the leaner counts never read four's as their own: this PC's pace reads it only carried by the
 *  most the count before took longer (exportOptions.ts `estimateExport`, `FOUR_THREADS_CARRY`; art-daddy/backlog#596, #366). */
export function encoderIdFor(
  input:
    | { kind: "x264"; threads: X264Threads | null }
    | { kind: "x264_fast"; threads: 1 | 2 | null }
    | { kind: ChipMaker; threads: X264Threads | null },
): ExportEncoder {
  switch (input.kind) {
    case "x264":
      return input.threads === 4
        ? "x264-crf-threads4"
        : input.threads === 2
          ? "x264-crf-threads2"
          : "x264-crf";
    case "x264_fast":
      return input.threads === 2 ? "x264-fast-threads2" : "x264-fast";
    default:
      return `chip-${input.kind}`;
  }
}

/** What each tier stands for on each maker's chip. AMD was measured against x264 CRF 18, 23 and 28 on real footage
 *  (VMAF within one point, files 40 to 46% larger; exporter document 19.7). The other makers could not be measured
 *  here: their numbers err towards higher quality, and the chip's own test refuses a chip that is worse than the
 *  processor by more than a small margin. Apple's (VideoToolbox's quality, 0 to 100, higher is better) were measured
 *  the same way on GitHub's Apple silicon macOS runner, on six public test sequences upright at 1080 by 1920: each is
 *  the lowest step of the scale that keeps every sequence within one VMAF point of x264, files 0.8, 1.4 and 1.7 times
 *  x264's on average. The scale moved in steps of two there (68 and 69 made the same file), so each is the top of its
 *  step (art-daddy/backlog#597). */
const AMD_QP: Record<Tier, number> = { high: 18, medium: 24, low: 30 };
const NVENC_CQ: Record<Tier, number> = { high: 17, medium: 21, low: 26 };
const QSV_QUALITY: Record<Tier, number> = { high: 17, medium: 21, low: 26 };
const VT_QUALITY: Record<Tier, number> = { high: 69, medium: 63, low: 54 };

interface ChipSpec {
  readonly codec: string;
  /** The layout the encoder takes from ffmpeg's filter graph; the file is 4:2:0 8-bit whichever it is. */
  readonly pixFmt: "yuv420p" | "nv12";
  readonly rate: (tier: Tier) => string[];
}

const CHIPS: Record<ChipMaker, ChipSpec> = {
  amd: {
    codec: "h264_amf",
    pixFmt: "yuv420p",
    rate: (tier) => {
      const qp = String(AMD_QP[tier]);
      return [
        "-usage",
        "transcoding",
        "-quality",
        "quality",
        "-rc",
        "cqp",
        "-qp_i",
        qp,
        "-qp_p",
        qp,
        "-qp_b",
        qp,
      ];
    },
  },
  nvidia: {
    codec: "h264_nvenc",
    pixFmt: "yuv420p",
    rate: (tier) => [
      "-preset",
      "p5",
      "-tune",
      "hq",
      "-rc",
      "vbr",
      "-cq",
      String(NVENC_CQ[tier]),
      "-b:v",
      "0",
    ],
  },
  intel: {
    codec: "h264_qsv",
    pixFmt: "nv12",
    rate: (tier) => ["-global_quality", String(QSV_QUALITY[tier])],
  },
  // A key frame every 250 frames, as x264 and the other chips (ffmpeg leaves VideoToolbox at one every 12, which made
  // files up to 80% larger at the same setting). No `-allow_sw`: a Mac without the media engine fails the encode, so
  // its chip test refuses it and the processor encodes, rather than Apple's slower software encoder.
  apple: {
    codec: "h264_videotoolbox",
    pixFmt: "nv12",
    rate: (tier) => ["-q:v", String(VT_QUALITY[tier]), "-g", "250"],
  },
};

/** The video arguments of the chip's final encode: its encoder, its pixel layout and its rate control, as fresh lists. */
export function chipVideoArgs(
  maker: ChipMaker,
  tier: Tier,
): { codec: string; pixFmt: string; rate: string[] } {
  const spec = CHIPS[maker];
  return { codec: spec.codec, pixFmt: spec.pixFmt, rate: spec.rate(tier) };
}

/** The size classes, smallest first: a picture is tested and served in the first one that holds it. */
export const SIZE_CLASSES = ["hd", "uhd", "uhd60"] as const;
export type SizeClass = (typeof SIZE_CLASSES)[number];

/** What each size class stands for: the picture and the frame rate the chip's test is run at, and the most a picture may
 *  have to be served by a chip that proved itself there. Every maker's encoder has limits (a longest side, a macroblock
 *  rate, a level) that only a real encode proves; the test runs a 1080 by 1920 picture (class "hd") at 60 frames a second,
 *  a 3840 by 2160 one (class "uhd") at 30 and the same 3840 by 2160 one at 60 (class "uhd60") (`chipTest.ts` reads the rate
 *  from here, and a test pins them equal), so a picture beyond those bounds is served by the processor, not by a chip nobody
 *  asked about it. 1080p at 60 is within what every H.264 hardware encoder does (level 4.2); 4K at 60 fits level 5.2 (32,400
 *  macroblocks a frame times 60 is 1,944,000 a second, and the level allows 2,073,600), and 8K needs level 6, which no
 *  class stands for. What a class proves is not a level but the test: a chip is used at a class only after it encoded that
 *  class's picture, at its rate, on this PC. */
export const SIZE_CLASS_LIMITS: Record<
  SizeClass,
  { readonly longSide: number; readonly pixels: number; readonly fps: number }
> = {
  hd: { longSide: 1920, pixels: 1920 * 1080, fps: 60 },
  uhd: { longSide: 3840, pixels: 3840 * 2160, fps: 30 },
  uhd60: { longSide: 3840, pixels: 3840 * 2160, fps: 60 },
};

/** The class a delivered picture is tested, and used, in: the smallest whose bounds hold it, or null (the processor). */
export function sizeClassOf(width: number, height: number, fps: number): SizeClass | null {
  if (![width, height, fps].every((value) => Number.isFinite(value) && value > 0)) return null;
  const longSide = Math.max(width, height);
  const pixels = width * height;
  for (const cls of SIZE_CLASSES) {
    const limit = SIZE_CLASS_LIMITS[cls];
    if (longSide <= limit.longSide && pixels <= limit.pixels && fps <= limit.fps) return cls;
  }
  return null;
}

/** An export whose estimate is over this is one the processor's faster setting may be chosen for (a minute or less keeps its picture
 *  as it is). The chip has no such test: it is used whenever it passed. */
export const FAST_DEFAULT_SECONDS = 60;
/** The processor's faster setting is chosen only where it saves at least this share of the time. The chip has no such test. */
export const FAST_MIN_SAVING = 0.25;
/** What the chip does to an export's time when this PC has no measurement of it yet (the dialog's expected time only: the chip is
 *  used whenever it passed, whatever this says). Cautious: the lab saw 1.5 on a
 *  source that is hard to decode and 3.7 on an ordinary one. A measured export replaces it after the first run. */
export const CHIP_CAUTIOUS_GAIN = 1.5;
/** What the processor's faster setting does to the time (the lab: 2.1 times quicker, about 2.6 VMAF points less). */
export const FASTER_X264_GAIN = 2.1;

/** `quick` is the person's pick of Quick export (exportRoute.ts decides whether it is on offer): the chip where there is one, else the faster setting. */
export type ModeRequest = "auto" | "full" | "fast" | "quick";
/** Why the encoder is what it is: `person` (they picked it), `chip_default` (the app chose the chip for them: it passed for the size), `promise_line`
 *  (the processor's faster setting), `none` (nothing special). `over_minute` is what releases before the chip was used whenever it passed said when the
 *  estimate was over a minute; it is no longer chosen, and stays here for a job or a report that carries it. */
export type ModeReason = "over_minute" | "person" | "promise_line" | "none" | "chip_default";

export interface ChoiceInput {
  /** What the person chose in the Export dialog; "auto" for everyone else (the app's chat, MCP, no row shown). */
  readonly request: ModeRequest;
  /** A chip that passed its test for this picture size, is switched on and is not under suspicion; else null. */
  readonly chip: ChipMaker | null;
  /** The switch for choosing the chip on the person's behalf (the automatic request). Off: the chip is never chosen for them; their own pick still works. */
  readonly chipDefaultOn: boolean;
  /** The switch for the processor's faster setting. */
  readonly fasterX264On: boolean;
  /** The processor's estimate at the person's quality, and whether it is a measurement made on this PC. */
  readonly fullSeconds: number | null;
  readonly fullMeasured: boolean;
  /** The chip's estimate (measured, or the processor's divided by the cautious gain). It decides nothing: the chip is used whenever it passed. The dialog's words read it. */
  readonly fastSeconds: number | null;
  /** The honest estimate with the processor's faster setting. Absent, the faster setting needs no saving test (0.27.0's rule). Present,
   *  `null` included, it is chosen only where it saves at least `FAST_MIN_SAVING` of `fullSeconds`; `null` is no estimate and shows no saving. */
  readonly fasterSeconds?: number | null;
  readonly durationSeconds: number;
  /** How many times the video's length the product promises to stay within (2 for ordinary HD, 4 for heavy and 4K). */
  readonly promiseMultiple: number;
}

export interface EncoderChoice {
  readonly encoder: EncoderKind;
  /** The processor's `-preset` for the faster setting; absent leaves x264 on its own default. */
  readonly preset?: "veryfast";
  /** Whether the Export dialog's Mode row is on offer: a chip is usable at this size, so the person may choose Full quality or Fast (the row is drawn only where the Graphics chip row is not). */
  readonly showRow: boolean;
  /** What the row starts on: Fast exactly where the app chooses the chip for the person. */
  readonly defaultMode: "quality" | "fast";
  readonly reason: ModeReason;
}

/** The faster setting's own saving test: it changes the picture, so it needs a real gain. */
function fasterSaves(fasterSeconds: number | null, full: number): boolean {
  return (
    fasterSeconds !== null &&
    Number.isFinite(fasterSeconds) &&
    fasterSeconds >= 0 &&
    fasterSeconds <= full * (1 - FAST_MIN_SAVING)
  );
}

/** The one rule. The Export dialog, the app's chat and MCP all read it, so an export gets the same encoder wherever
 *  it was asked for (exporter document 19.7, I-S4-3).
 *
 *  `input.chip` already means a chip that passed its test for this picture size, is switched on, is not set aside and is not Off. Where there is
 *  one it is used whenever nobody asked for the processor: the automatic request gets it (reason `chip_default`) with no estimate, no length and no
 *  saving to pass first, unless the `chip_default` switch is off; `full` is the processor; `fast` and `quick` are the person's own pick of the chip.
 *  With no chip no request gets a chip encoder. */
export function chooseEncoder(input: ChoiceInput): EncoderChoice {
  const full = input.fullSeconds;
  const chip = input.chip;
  const chosenForThem = chip !== null && input.chipDefaultOn;
  const row = {
    showRow: chip !== null,
    defaultMode: chosenForThem ? ("fast" as const) : ("quality" as const),
  };

  if (input.request === "full") return { encoder: "x264", reason: "person", ...row };
  if (input.request === "fast") {
    return chip !== null
      ? { encoder: chip, reason: "person", ...row }
      : { encoder: "x264", reason: "none", ...row };
  }
  if (input.request === "quick") {
    if (chip !== null) return { encoder: chip, reason: "person", ...row };
    return input.fasterX264On
      ? { encoder: "x264_fast", preset: "veryfast", reason: "person", ...row }
      : { encoder: "x264", reason: "person", ...row };
  }
  if (chip !== null && input.chipDefaultOn)
    return { encoder: chip, reason: "chip_default", ...row };

  // No usable chip, and the processor would be slower than the product promises: the faster setting, unless that
  // would take the quality down on a mere guess that is not plainly over the line. And only where the time saved
  // matters: an export that takes a minute or less keeps its quality, however short the video (a two-second video is
  // "over the line" at twelve seconds, and nobody gains from the other eight).
  if (
    chip === null &&
    input.fasterX264On &&
    full !== null &&
    Number.isFinite(full) &&
    full > FAST_DEFAULT_SECONDS &&
    input.durationSeconds > 0 &&
    full > input.durationSeconds * input.promiseMultiple &&
    (input.fullMeasured || full > 2 * input.durationSeconds * input.promiseMultiple) &&
    (input.fasterSeconds === undefined || fasterSaves(input.fasterSeconds, full))
  )
    return { encoder: "x264_fast", preset: "veryfast", reason: "promise_line", ...row };
  return { encoder: "x264", reason: "none", ...row };
}
