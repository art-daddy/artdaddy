import fc from "fast-check";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { __setExportFlag, type ExportFlagName } from "../api/exportFlags";
import type { GraphicsAdapter } from "../platform/host";
import {
  __resetChipTests,
  findChip,
  type ChipDeps,
  type ChipLookup,
  type ChipTestEvent,
  type ChipVerdict,
} from "./chipTest";
import { amd as amdAdapter, harness } from "../test/chipHarness";
import { CHIP_WAIT_MS, decideExportEncoder, type ChoiceInput } from "./exportChoice";
import {
  CHIP_MAKERS,
  chooseEncoder,
  sizeClassOf,
  type ChipMaker,
  type SizeClass,
} from "./exportEncoder";
import {
  EXPORT_SPEED_REVISION,
  FEW_EXPORTS,
  deliveredPicture,
  finalEncoderPolicy,
  promiseLineOf,
  promiseMultipleOf,
  type ExportCalibration,
  type ExportEncoder,
} from "./exportOptions";
import type { Timeline } from "./model";
import { buildRenderCommand } from "./render";
import type { RenderWorkload } from "./renderPlan";

const workload = (over: Partial<RenderWorkload> = {}): RenderWorkload => ({
  width: 1080,
  height: 1920,
  fps: 30,
  durationSeconds: 600,
  visualClips: 1,
  captionClips: 0,
  audioClips: 1,
  peakVisualLayers: 1,
  peakMediaLayers: 1,
  ...over,
});

const verdict = (maker: ChipMaker = "amd", sizeClass: SizeClass = "hd"): ChipVerdict => {
  const adapter: GraphicsAdapter = { maker, device: "15bf", driver: "32.0.1" };
  return { maker, adapter, sizeClass, ok: true, result: "passed", ssimMilli: 870, ms: 1800 };
};

/** A lookup that answers with `chip` and remembers what it was asked. */
function lookupWith(chip: ChipVerdict | null, events: ChipTestEvent[] = []) {
  const asked: { sizeClass: SizeClass; allowRun: boolean }[] = [];
  const lookup = async (
    sizeClass: SizeClass,
    options: { allowRun: boolean; signal?: AbortSignal },
  ): Promise<ChipLookup> => {
    asked.push({ sizeClass, allowRun: options.allowRun });
    return { chip, events };
  };
  return { lookup, asked };
}

const input = (over: Partial<ChoiceInput> = {}): ChoiceInput => ({
  request: "auto",
  workload: workload(),
  settings: {},
  history: [],
  ...over,
});

const sample = (
  encoder: ExportEncoder,
  elapsedSeconds: number,
  w: RenderWorkload = workload(),
): ExportCalibration => ({
  workload: w,
  output: { width: w.width, height: w.height, fps: w.fps },
  quality: "medium",
  engine: "file-sequence-v1",
  encoder,
  revision: EXPORT_SPEED_REVISION,
  elapsedSeconds,
  finalBytes: 50_000_000,
  memoryBytes: 1_000_000_000,
  temporaryBytes: 0,
});

/** `count` exports of exactly one kind, each of one time: FEW_EXPORTS of them make that time sure (exportOptions.ts `sureOfKind`). */
const samples = (encoder: ExportEncoder, elapsedSeconds: number, count: number = FEW_EXPORTS) =>
  Array.from({ length: count }, () => sample(encoder, elapsedSeconds));

const FLAGS: ExportFlagName[] = [
  "chip_amd",
  "chip_nvidia",
  "chip_intel",
  "chip_default",
  "faster_x264",
];
beforeEach(() => {
  __resetChipTests();
  for (const flag of FLAGS) __setExportFlag(flag, true);
});

const oneClip = {
  canvas: { width: 1080, height: 1920, fps: 30 },
  tracks: [
    {
      id: "v0",
      kind: "video",
      z: 0,
      clips: [
        {
          media_ref: "/v.mp4",
          kind: "video",
          source_in: 0,
          source_out: 4,
          timeline_in: 0,
          timeline_out: 4,
        },
      ],
    },
  ],
} as unknown as Timeline;

describe("the encoder an export gets", () => {
  it("is the graphics chip, with the reason, for a long export on a PC whose chip has proven itself", async () => {
    const { lookup, asked } = lookupWith(verdict("amd"));
    const decision = await decideExportEncoder(input(), lookup);
    expect(decision).toMatchObject({
      mode: "fast",
      chip: "amd",
      reason: "chip_default",
      showRow: true,
      defaultMode: "fast",
    });
    expect(decision.faster).toBeUndefined();
    expect(asked).toEqual([{ sizeClass: "hd", allowRun: true }]);
    expect(decision.facts).toMatchObject({ encoder: "amd", chip: "amd", reason: "chip_default" });
    expect(decision.fullSeconds).toBeGreaterThan(60);
    expect(decision.fastSeconds!).toBeLessThan(decision.fullSeconds!);
  });

  it("is the graphics chip for a short export too: ten seconds, two seconds, and history that says the chip is slower", async () => {
    const { lookup } = lookupWith(verdict("amd"));
    const two = workload({ durationSeconds: 2 });
    const cases: [string, Partial<ChoiceInput>][] = [
      ["ten seconds", { workload: workload({ durationSeconds: 10 }) }],
      ["two seconds", { workload: two }],
      [
        "history that says the chip is slower",
        { workload: two, history: [sample("x264-crf", 20, two), sample("chip-amd", 40, two)] },
      ],
    ];
    for (const [name, over] of cases) {
      const decision = await decideExportEncoder(input(over), lookup);
      expect(decision, name).toMatchObject({
        mode: "fast",
        chip: "amd",
        reason: "chip_default",
        showRow: true,
        defaultMode: "fast",
      });
      expect(decision.facts, name).toMatchObject({
        encoder: "amd",
        chip: "amd",
        reason: "chip_default",
      });
    }
  });

  it("never changes what the person picked: Full is the processor, and no chip is even tested for it", async () => {
    const { lookup, asked } = lookupWith(verdict("amd"));
    const decision = await decideExportEncoder(input({ request: "full" }), lookup);
    expect(decision).toMatchObject({ mode: "quality", reason: "person" });
    expect(decision.chip).toBeUndefined();
    expect(decision.faster).toBeUndefined();
    expect(asked).toEqual([]);
  });

  it("makes an export asked for without the graphics chip (the export tool's advanced.graphics_chip 'off') on the processor, and looks for no chip, whatever was asked", async () => {
    for (const request of ["auto", "fast"] as const) {
      // the premise: this PC's chip passed, and the same export without the ask is made on it
      const control = lookupWith(verdict("amd"));
      expect((await decideExportEncoder(input({ request }), control.lookup)).chip, request).toBe(
        "amd",
      );
      const { lookup, asked } = lookupWith(verdict("amd"));
      const decision = await decideExportEncoder(input({ request, chipOff: true }), lookup);
      expect(decision.mode, request).toBe("quality");
      expect(decision.chip, request).toBeUndefined();
      expect(decision.facts.adapter, request).toBeUndefined();
      expect(asked, request).toEqual([]);
    }
  });

  it("gives Fast to the person who picked it whatever the history says, and the processor when no chip can serve", async () => {
    const withChip = await decideExportEncoder(
      input({ request: "fast" }),
      lookupWith(verdict("nvidia")).lookup,
    );
    expect(withChip).toMatchObject({ mode: "fast", chip: "nvidia", reason: "person" });
    // Their own pick is the chip even where this PC's history says it would not be quicker.
    const slower = await decideExportEncoder(
      input({ request: "fast", history: [sample("x264-crf", 600), sample("chip-nvidia", 900)] }),
      lookupWith(verdict("nvidia")).lookup,
    );
    expect(slower).toMatchObject({ mode: "fast", chip: "nvidia", reason: "person" });
    const without = await decideExportEncoder(input({ request: "fast" }), lookupWith(null).lookup);
    expect(without).toMatchObject({ mode: "quality", reason: "none" });
    expect(without.chip).toBeUndefined();
  });

  it("asks about the picture that is delivered: a resolution below the project's changes the size class", async () => {
    const { lookup, asked } = lookupWith(verdict("amd", "hd"));
    await decideExportEncoder(
      input({
        workload: workload({ width: 3840, height: 2160 }),
        settings: { resolution: "1080p" },
      }),
      lookup,
    );
    expect(asked).toEqual([{ sizeClass: "hd", allowRun: true }]);
    const uhd = lookupWith(verdict("amd", "uhd"));
    await decideExportEncoder(
      input({ workload: workload({ width: 3840, height: 2160 }) }),
      uhd.lookup,
    );
    expect(uhd.asked).toEqual([{ sizeClass: "uhd", allowRun: true }]);
    const uhd60 = lookupWith(verdict("amd", "uhd60"));
    const sixty = await decideExportEncoder(
      input({ workload: workload({ width: 3840, height: 2160, fps: 60 }) }),
      uhd60.lookup,
    );
    expect(uhd60.asked).toEqual([{ sizeClass: "uhd60", allowRun: true }]);
    expect(sixty.chip).toBe("amd"); // 4K at 60 is served now, by the chip that passed that class
    // A rate that the project is delivered at, not the one it was made at, decides: 4K at 60 brought down to 30 is the 30 class.
    const down = lookupWith(verdict("amd", "uhd"));
    await decideExportEncoder(
      input({
        workload: workload({ width: 3840, height: 2160, fps: 60 }),
        settings: { fps: 30 },
      }),
      down.lookup,
    );
    expect(down.asked).toEqual([{ sizeClass: "uhd", allowRun: true }]);
  });

  it("uses no chip, and tests none, for a picture or frame rate no chip is tested at (8K, 4K above 60)", async () => {
    const { lookup, asked } = lookupWith(verdict("amd"));
    for (const shape of [
      { width: 7680, height: 4320 },
      { width: 7680, height: 4320, fps: 60 },
      { width: 3840, height: 2160, fps: 61 },
      { width: 4096, height: 2304 },
      { width: 4000, height: 500 },
      { width: 1920, height: 1080, fps: 120 },
    ]) {
      const decision = await decideExportEncoder(input({ workload: workload(shape) }), lookup);
      expect(decision.chip, JSON.stringify(shape)).toBeUndefined();
      expect(decision.showRow, JSON.stringify(shape)).toBe(false);
    }
    expect(asked).toEqual([]);
    // The same project at a frame rate every class was tested at is served.
    const ok = await decideExportEncoder(
      input({ workload: workload({ width: 1920, height: 1080, fps: 60 }) }),
      lookup,
    );
    expect(ok.chip).toBe("amd");
  });

  it("uses no chip, and tests none, for a picture no chip is tested at (8K)", async () => {
    const { lookup, asked } = lookupWith(verdict("amd"));
    const decision = await decideExportEncoder(
      input({ workload: workload({ width: 7680, height: 4320 }) }),
      lookup,
    );
    expect(decision.chip).toBeUndefined();
    expect(decision.showRow).toBe(false);
    expect(asked).toEqual([]);
  });

  it("uses the chip even where this PC's own history says it would not save a quarter of the time, and still words the estimate from that history", async () => {
    const history = [...samples("x264-crf", 600), ...samples("chip-amd", 560)];
    const { lookup } = lookupWith(verdict("amd"));
    const decision = await decideExportEncoder(input({ history }), lookup);
    expect(decision).toMatchObject({
      showRow: true,
      mode: "fast",
      chip: "amd",
      reason: "chip_default",
    });
    // The estimate is what the dialog words; it decided nothing.
    expect(decision.fastSeconds).toBe(560);
    const quick = await decideExportEncoder(
      input({ history: [...samples("x264-crf", 600), ...samples("chip-amd", 200)] }),
      lookup,
    );
    expect(quick).toMatchObject({
      showRow: true,
      mode: "fast",
      chip: "amd",
      reason: "chip_default",
    });
    expect(quick.fastSeconds).toBe(200);
    expect(quick.fullGuessed).toBe(false);
  });

  it("estimates Fast from what the processor measured while the chip has not run here: a measured ten minutes is never seconds on the chip", async () => {
    const { lookup } = lookupWith(verdict("amd"));
    const decision = await decideExportEncoder(
      input({ history: samples("x264-crf", 600) }),
      lookup,
    );
    expect(decision).toMatchObject({ fullSeconds: 600, fullGuessed: false, showRow: true });
    expect(decision.fastSeconds).toBe(400); // 600 over the cautious 1.5, not a fresh guess for the project's size
    // One export of the kind says the same ten minutes, as a rough guess (art-daddy/backlog#366).
    const once = await decideExportEncoder(input({ history: samples("x264-crf", 600, 1) }), lookup);
    expect(once).toMatchObject({ fullSeconds: 600, fullGuessed: true, showRow: true });
  });

  it("gives a measured export that is over the promise the processor's faster setting, when no chip can be used", async () => {
    const w = workload({ durationSeconds: 100 });
    const line = promiseMultipleOf(promiseLineOf(w));
    const measured = await decideExportEncoder(
      input({ workload: w, history: [sample("x264-crf", 100 * line + 60, w)] }),
      lookupWith(null).lookup,
    );
    expect(measured).toMatchObject({ mode: "quality", faster: true, reason: "promise_line" });
    expect(measured.facts.encoder).toBe("x264_fast");
    // A guess that is not far over the line is not a reason to lower the quality.
    const guessed = await decideExportEncoder(input({ workload: w }), lookupWith(null).lookup);
    expect(guessed.faster).toBeUndefined();
    // Never for a person who picked Full.
    const full = await decideExportEncoder(
      input({ workload: w, request: "full", history: [sample("x264-crf", 100 * line + 60, w)] }),
      lookupWith(null).lookup,
    );
    expect(full.faster).toBeUndefined();
  });

  // Review of art-daddy/artdaddy#190, round 4 (B2): while a switch for restarts is off, a streamed export runs its final x264 on the threads it had
  // before art-daddy/backlog#596, so the choice reads what this PC measured on those, as it did before #596. Ten seconds of 4K: 62 s on two threads
  // is over the minute and over the promise, so the faster setting; the 58 s four threads took would keep the normal one.
  it.each(["auto_restart", "memory_restart"] as const)(
    "reads the threads the export will run while %s is off: the faster setting where the old count is over the line and four threads are not",
    async (flag) => {
      const w = workload({ width: 3840, height: 2160, durationSeconds: 10 });
      expect(10 * promiseMultipleOf(promiseLineOf(w))).toBeLessThan(58);
      const streamed = (encoder: ExportEncoder, elapsedSeconds: number): ExportCalibration => ({
        ...sample(encoder, elapsedSeconds, w),
        engine: "partition-pipes-v1",
      });
      const history = [streamed("x264-crf-threads2", 62), streamed("x264-crf-threads4", 58)];
      const on = await decideExportEncoder(
        input({ workload: w, history }),
        lookupWith(null).lookup,
      );
      expect(on).toMatchObject({ mode: "quality", reason: "none", fullSeconds: 58 });
      expect(on.faster, "four threads run: under the minute").toBeUndefined();
      __setExportFlag(flag, false);
      try {
        const off = await decideExportEncoder(
          input({ workload: w, history }),
          lookupWith(null).lookup,
        );
        expect(off).toMatchObject({
          mode: "quality",
          faster: true,
          reason: "promise_line",
          fullSeconds: 62,
        });
        expect(off.facts.encoder).toBe("x264_fast");
      } finally {
        __setExportFlag(flag, true);
      }
    },
  );

  it("follows the server's switches: a maker off is never used, no default keeps the row but not the selection, no faster setting", async () => {
    __setExportFlag("chip_default", false);
    const noDefault = await decideExportEncoder(input(), lookupWith(verdict("amd")).lookup);
    expect(noDefault).toMatchObject({
      mode: "quality",
      showRow: true,
      defaultMode: "quality",
      reason: "none",
    });
    expect(
      await decideExportEncoder(input({ request: "fast" }), lookupWith(verdict("amd")).lookup),
    ).toMatchObject({ mode: "fast", chip: "amd", reason: "person" });

    __setExportFlag("faster_x264", false);
    const w = workload({ durationSeconds: 100 });
    const line = promiseMultipleOf(promiseLineOf(w));
    const noFaster = await decideExportEncoder(
      input({ workload: w, history: [sample("x264-crf", 100 * line + 60, w)] }),
      lookupWith(null).lookup,
    );
    expect(noFaster.faster).toBeUndefined();
  });

  it("goes on with the processor, and does not wait for ever, when the chip's test is slow: the test finishes for the next export", async () => {
    let answer: (lookup: ChipLookup) => void = () => undefined;
    const slow = new Promise<ChipLookup>((resolve) => (answer = resolve));
    const started = Date.now();
    const decision = await decideExportEncoder(input({ waitMs: 30 }), async () => slow);
    expect(Date.now() - started).toBeLessThan(CHIP_WAIT_MS);
    expect(decision).toMatchObject({ mode: "quality", reason: "none" });
    expect(decision.chip).toBeUndefined();
    answer({ chip: verdict("amd"), events: [] }); // nothing is waiting for it, and nothing breaks
    await slow;
  });

  it("goes on at once when the export is stopped", async () => {
    const stopped = new AbortController();
    stopped.abort();
    const never = new Promise<ChipLookup>(() => undefined);
    const decision = await decideExportEncoder(
      input({ signal: stopped.signal }),
      async () => never,
    );
    expect(decision.mode).toBe("quality");
  });

  it("never lets a failing lookup fail the export", async () => {
    const decision = await decideExportEncoder(input(), async () => {
      throw new Error("the supervisor is gone");
    });
    expect(decision).toMatchObject({ mode: "quality", reason: "none" });
  });

  it("reports the chip's tests once: the real runs made since the last export, else what it remembers", async () => {
    const remembered: ChipTestEvent[] = [
      { maker: "amd", sizeClass: "hd", result: "cached_pass", ms: 0, ssimMilli: 870 },
    ];
    const { lookup } = lookupWith(verdict("amd"), remembered);
    const first = await decideExportEncoder(input(), lookup);
    expect(first.tests).toEqual(remembered);
    expect(first.facts.tests).toEqual(remembered);
  });

  it("journey: the chip is tested as the Export dialog opens; the export that follows uses it without running anything, and reports that test once", async () => {
    const h = harness([amdAdapter]);
    const real = (cls: SizeClass, options: { allowRun: boolean; signal?: AbortSignal }) =>
      findChip(cls, options, h.deps);
    // The dialog opens: it looks, and the Mode row appears once the chip has passed. A look takes nothing for a report.
    const dialog = await decideExportEncoder(input({ preview: true, waitMs: Infinity }), real);
    expect(dialog).toMatchObject({ showRow: true, defaultMode: "fast" });
    const callsAfterDialog = h.calls.length;
    expect(callsAfterDialog).toBeGreaterThan(0);
    // The export starts: the chip is used with no new test, and the test's result is told with this export.
    const started = await decideExportEncoder(input(), real);
    expect(started).toMatchObject({ mode: "fast", chip: "amd", reason: "chip_default" });
    expect(h.calls.length).toBe(callsAfterDialog);
    expect(started.tests).toEqual([
      expect.objectContaining({ maker: "amd", sizeClass: "hd", result: "passed" }),
    ]);
    // The next export has nothing new to tell: the answer is remembered.
    const next = await decideExportEncoder(input(), real);
    expect(next.tests).toEqual([expect.objectContaining({ result: "cached_pass" })]);
  });

  it("journey: a chip that fails its test is never used, and the failure is told with the export that ran on the processor", async () => {
    const h = harness([amdAdapter], { chip: "fail" });
    const real = (cls: SizeClass, options: { allowRun: boolean; signal?: AbortSignal }) =>
      findChip(cls, options, h.deps);
    const started = await decideExportEncoder(input(), real);
    expect(started).toMatchObject({ mode: "quality", reason: "none", showRow: false });
    expect(started.chip).toBeUndefined();
    expect(started.tests).toEqual([
      expect.objectContaining({ maker: "amd", result: "encode_failed" }),
    ]);
    expect(started.facts.encoder).toBe("x264");
  });
});

describe("what the decision does to the command that runs", () => {
  const argsFor = async (over: Partial<ChoiceInput>, chip: ChipVerdict | null) => {
    const decision = await decideExportEncoder(input(over), lookupWith(chip).lookup);
    const plan = buildRenderCommand(oneClip, "/o.mp4", {
      mode: decision.mode,
      chip: decision.chip,
      faster: decision.faster,
      quality: "medium",
    });
    return { decision, args: plan.args, encoder: plan.encoder };
  };

  it("is the chip's encode when the chip was chosen, and today's libx264 otherwise, down to the last argument", async () => {
    const chip = await argsFor({}, verdict("amd"));
    expect(chip.args).toContain("h264_amf");
    expect(chip.args).not.toContain("libx264");
    expect(chip.encoder).toBe("chip-amd");

    const plain = await argsFor({ request: "full" }, verdict("amd"));
    const today = buildRenderCommand(oneClip, "/o.mp4", { quality: "medium" });
    expect(plain.args).toEqual(today.args);
    expect(plain.encoder).toBe(today.encoder);

    const w = workload({ durationSeconds: 100 });
    const line = promiseMultipleOf(promiseLineOf(w));
    const faster = await argsFor(
      { workload: w, history: [sample("x264-crf", 100 * line + 60, w)] },
      null,
    );
    expect(faster.decision.faster).toBe(true);
    expect(faster.args).toContain("veryfast");
    expect(faster.encoder).toBe("x264-fast");
  });

  it("is staging's when this PC's other exports make the time a person reads longer (review of art-daddy/artdaddy#303, F1)", async () => {
    // 20 s of 1080p30, guessed at 30 s: under a minute, so staging keeps x264's own preset. This PC made 30 s of 720p30, whose own guess is
    // 23.3 s, in about two minutes: at its pace the export takes about 154 s, and a rough time stays within three times the guess, 90 s.
    // That is past a minute and past twice the promise line (2 x 20 s x 2), where the faster setting is chosen on a guess, so a choice that
    // read the time shown would change the command (the first assertion proves it). The choice reads the decision estimate, 30 s; the Mode
    // row and the facts say this PC's time.
    const w = workload({ width: 1920, height: 1080, durationSeconds: 20 });
    const hd = workload({ width: 1280, height: 720, durationSeconds: 30 });
    const today = buildRenderCommand(oneClip, "/o.mp4", { quality: "medium" });
    const shown = 90;
    expect(
      chooseEncoder({
        request: "auto",
        chip: null,
        chipDefaultOn: true,
        fasterX264On: true,
        fullSeconds: shown,
        fullMeasured: false,
        fastSeconds: null,
        durationSeconds: w.durationSeconds,
        promiseMultiple: promiseMultipleOf(promiseLineOf(w)),
      }).preset,
    ).toBe("veryfast");
    for (const taken of [[120], [120, 118, 125]]) {
      const said = `${taken.length} earlier exports`;
      const { decision, args } = await argsFor(
        { workload: w, history: taken.map((seconds) => sample("x264-crf", seconds, hd)) },
        null,
      );
      expect(decision, said).toMatchObject({
        mode: "quality",
        reason: "none",
        fullSeconds: shown,
        fullGuessed: true,
      });
      expect(decision.faster, said).toBeUndefined();
      expect(decision.facts, said).toMatchObject({
        encoder: "x264",
        reason: "none",
        fullSeconds: shown,
      });
      expect(args, said).toEqual(today.args);
      expect(args, said).not.toContain("veryfast");
    }
  });

  // The render records the picture it delivered, the canvas made even at a whole rate; the decision reads the project as it is, as
  // staging did, so it never finds these records. Read as the render records it, their 150 s for 30 s of video would turn x264 to
  // veryfast.
  it.each<{
    canvas: { width: number; height: number; fps: number };
    delivered: ExportCalibration["output"];
    engine?: ExportCalibration["engine"];
  }>([
    {
      canvas: { width: 1001, height: 563, fps: 30 },
      delivered: { width: 1002, height: 564, fps: 30 },
    },
    {
      canvas: { width: 1920, height: 1080, fps: 29.97 },
      delivered: { width: 1920, height: 1080, fps: 29 },
    },
    // Over the one-pass size once made even: the render streams it in parts, and records it so.
    {
      canvas: { width: 2561, height: 1439, fps: 30 },
      delivered: { width: 2562, height: 1440, fps: 30 },
      engine: "partition-pipes-v1",
    },
  ])(
    "is staging's on a canvas of $canvas.width x $canvas.height at $canvas.fps fps, while the Mode row says this PC's time for it (review of art-daddy/artdaddy#303, round 2, F1)",
    async ({ canvas, delivered, engine = "file-sequence-v1" }) => {
      const today = buildRenderCommand(oneClip, "/o.mp4", { quality: "medium" });
      const w = workload({ ...canvas, durationSeconds: 30 });
      const encoder =
        engine === "partition-pipes-v1"
          ? finalEncoderPolicy(delivered, "partition-pipes-v1", "quality").encoder
          : "x264-crf";
      const row = { ...sample(encoder, 150, w), output: delivered, engine };
      const { decision, args } = await argsFor({ workload: w, history: [row, row, row] }, null);
      expect(decision).toMatchObject({
        mode: "quality",
        reason: "none",
        fullSeconds: 150,
        fullGuessed: false,
      });
      expect(decision.faster).toBeUndefined();
      expect(decision.facts.encoder).toBe("x264");
      expect(args).toEqual(today.args);
    },
  );

  it("tests the chip at the size of the project as staging did, not at the even size the render composites it at (review of art-daddy/artdaddy#303, round 2, F1)", async () => {
    // 1537 x 1349 is inside the HD class; made even, 1538 x 1350 is over it.
    const { lookup, asked } = lookupWith(null);
    await decideExportEncoder(input({ workload: workload({ width: 1537, height: 1349 }) }), lookup);
    expect(asked.map((ask) => ask.sizeClass)).toEqual(["hd"]);
  });
});

describe("the rules, over every shape of PC, project and request", () => {
  it("never uses a chip nobody proved or the person refused, never lowers a chosen Full, and is today's with every switch off", async () => {
    const sizes = [
      [640, 360],
      [1080, 1920],
      [1920, 1080],
      [3840, 2160],
      [4096, 2160],
      [7680, 4320],
    ] as const;
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("auto", "full", "fast" as const),
        fc.option(fc.constantFrom(...CHIP_MAKERS), { nil: null }),
        fc.boolean(),
        fc.boolean(),
        fc.boolean(),
        fc.integer({ min: 1, max: 7200 }),
        fc.constantFrom(...sizes),
        fc.option(fc.integer({ min: 1, max: 20_000 }), { nil: null }),
        fc.constantFrom(24, 30, 60, 120),
        async (
          request,
          maker,
          chipDefault,
          fasterOn,
          makerOn,
          duration,
          [width, height],
          measured,
          fps,
        ) => {
          for (const flag of FLAGS) __setExportFlag(flag, true);
          __setExportFlag("chip_default", chipDefault);
          __setExportFlag("faster_x264", fasterOn);
          const w = workload({ width, height, fps, durationSeconds: duration });
          const picture = deliveredPicture(w, {});
          const cls = sizeClassOf(picture.width, picture.height, picture.fps);
          // The real lookup refuses a maker whose switch is off; the stub does the same.
          const offered = maker !== null && makerOn && cls !== null ? verdict(maker, cls) : null;
          const { lookup, asked } = lookupWith(offered);
          const history = measured === null ? [] : [sample("x264-crf", measured, w)];
          const decision = await decideExportEncoder(
            input({ request, workload: w, history }),
            lookup,
          );

          if (decision.chip !== undefined) {
            expect(offered).not.toBeNull();
            expect(decision.chip).toBe(offered!.maker);
            expect(request).not.toBe("full");
            expect(decision.mode).toBe("fast");
            expect(decision.faster).toBeUndefined();
          } else expect(decision.mode).toBe("quality");
          if (request === "full") {
            expect(decision.faster).toBeUndefined();
            expect(asked).toEqual([]);
            expect(decision.reason).toBe("person");
          }
          if (decision.faster) {
            expect(request).toBe("auto");
            expect(offered).toBeNull();
            expect(fasterOn).toBe(true);
          }
          if (cls === null) {
            expect(decision.chip).toBeUndefined();
            expect(asked).toEqual([]);
          }
          if (decision.showRow) expect(offered).not.toBeNull();
          // The rule itself: a chip that passed is used by the automatic request while the switch is on, by Fast always, and by nobody else.
          if (request !== "full") expect(decision.showRow).toBe(offered !== null);
          if (offered !== null && request === "auto")
            expect(decision.chip).toBe(chipDefault ? offered.maker : undefined);
          if (offered !== null && request === "fast") expect(decision.chip).toBe(offered.maker);
          if (decision.reason === "chip_default") {
            expect(request).toBe("auto");
            expect(decision.chip).toBeDefined();
            expect(chipDefault).toBe(true);
          }
          if (offered !== null && request === "auto" && chipDefault)
            expect(decision.reason).toBe("chip_default");
          expect(decision.reason).not.toBe("over_minute");
          if (decision.reason === "promise_line") expect(decision.faster).toBe(true);
          expect(decision.facts.encoder).toBe(
            decision.chip ?? (decision.faster ? "x264_fast" : "x264"),
          );
        },
      ),
      { numRuns: 400 },
    );
  });
});

describe("what an export says while it waits for the chip's test (art-daddy/backlog#750)", () => {
  /** This PC's AMD chip, the real lookup over a scripted ffmpeg, with the chip's test held until `open()`. */
  function heldPc() {
    const h = harness([amdAdapter]);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const deps: ChipDeps = {
      ...h.deps,
      probe: async (args, options) => {
        if (options.kind === "chip-test-encode") await gate;
        return h.deps.probe(args, options);
      },
    };
    const real: typeof findChip = (cls, options) => findChip(cls, options, deps);
    const tests = () => h.calls.filter((call) => call.kind === "chip-test-encode").length;
    return { real, open: () => release(), tests };
  }
  const listen = () => {
    const told: boolean[] = [];
    return { told, onWait: (waiting: boolean) => void told.push(waiting) };
  };

  it("an export pressed while the dialog's look tests the chip says it waits, waits for that one test and takes the chip; the next one has nothing to wait for", async () => {
    const pc = heldPc();
    const look = decideExportEncoder(input({ preview: true, waitMs: Infinity }), pc.real);
    const pressed = listen();
    const started = decideExportEncoder(input({ onWait: pressed.onWait }), pc.real);
    await vi.waitFor(() => expect(pressed.told).toEqual([true]));
    pc.open();
    expect(await started).toMatchObject({ mode: "fast", chip: "amd", reason: "chip_default" });
    expect(pressed.told).toEqual([true, false]);
    expect(await look).toMatchObject({ showRow: true, defaultMode: "fast" });
    const later = listen();
    const next = await decideExportEncoder(input({ onWait: later.onWait }), pc.real);
    expect(next).toMatchObject({ mode: "fast", chip: "amd", reason: "chip_default" });
    expect(later.told).toEqual([]);
    expect(pc.tests()).toBe(1);
  });

  it.each(["the wait runs out", "the export is stopped"] as const)(
    "says it has stopped waiting once %s, and nothing after, though the test goes on (4K tests 1080p first)",
    async (end) => {
      const uhd = workload({ width: 3840, height: 2160 });
      const noChip = await decideExportEncoder(input({ workload: uhd }), lookupWith(null).lookup);
      const pc = heldPc();
      const lookups: Promise<ChipLookup>[] = [];
      const watched: typeof findChip = (cls, options) => {
        const asked = pc.real(cls, options);
        lookups.push(asked);
        return asked;
      };
      const stop = new AbortController();
      const pressed = listen();
      const started = decideExportEncoder(
        input({
          workload: uhd,
          onWait: pressed.onWait,
          ...(end === "the wait runs out" ? { waitMs: 30 } : { signal: stop.signal }),
        }),
        watched,
      );
      if (end === "the export is stopped") {
        await vi.waitFor(() => expect(pressed.told).toEqual([true]));
        stop.abort();
      }
      // What it does then is what it does on a PC with no chip: today's processor route.
      const decision = await started;
      expect(decision.mode).toBe("quality");
      expect(decision.chip).toBeUndefined();
      expect(decision.facts.encoder).toBe(noChip.facts.encoder);
      expect(decision.reason).toBe(noChip.reason);
      expect(pressed.told).toEqual([true, false]);
      pc.open();
      await Promise.all(lookups);
      expect(pressed.told).toEqual([true, false]);
    },
  );

  it("says nothing where nothing is waited for: a read that may not test, Full, a picture no chip serves, or an answer already known", async () => {
    expect(sizeClassOf(7680, 4320, 30)).toBeNull();
    const pc = heldPc();
    const quiet = listen();
    await decideExportEncoder(input({ onWait: quiet.onWait, allowRun: false }), pc.real);
    await decideExportEncoder(input({ onWait: quiet.onWait, request: "full" }), pc.real);
    await decideExportEncoder(
      input({ onWait: quiet.onWait, workload: workload({ width: 7680, height: 4320 }) }),
      pc.real,
    );
    expect(quiet.told).toEqual([]);
    const first = listen();
    const waited = decideExportEncoder(input({ onWait: first.onWait }), pc.real);
    await vi.waitFor(() => expect(first.told).toEqual([true]));
    pc.open();
    await waited;
    expect(first.told).toEqual([true, false]);
    const known = listen();
    await decideExportEncoder(input({ onWait: known.onWait }), pc.real);
    expect(known.told).toEqual([]);
    expect(pc.tests()).toBe(1);
  });

  it("takes the chip all the same when what listens throws: the words on screen are not the export", async () => {
    const pc = heldPc();
    pc.open();
    const decision = await decideExportEncoder(
      input({
        onWait: () => {
          throw new Error("the dialog is gone");
        },
      }),
      pc.real,
    );
    expect(decision).toMatchObject({ mode: "fast", chip: "amd", reason: "chip_default" });
    expect(decision.facts.encoder).toBe("amd");
    expect(pc.tests()).toBe(1);
  });

  it("says the wait is over however it ends, a lookup that throws after it began included", async () => {
    const pressed = listen();
    const throwing: typeof findChip = (_cls, options) => {
      options.onWait?.();
      throw new Error("the lookup fell over");
    };
    await expect(decideExportEncoder(input({ onWait: pressed.onWait }), throwing)).rejects.toThrow(
      "the lookup fell over",
    );
    expect(pressed.told).toEqual([true, false]);
  });
});
