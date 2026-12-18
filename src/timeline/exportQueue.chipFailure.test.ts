// THE rule for a failure the graphics chip can cause (exportQueue.ts `chipFailureOf`), walked over every reason a failure's words can
// give, every way the app process can say the worker of the step the run failed on ended, every engine and every encoder an export
// can run on. Whatever answers for a chip's failure reads this one answer: the chip set aside, Try again on the processor, the app's
// own restart. Review 187 (B2): a final encoder that dies printing nothing used to be no one's failure, because the rule read only
// words. Review 187-r3, round 5: the rule reads the evidence of the step the app process says the run failed on, alone, never what
// another step said (the job's whole output is the report's). A Cancel never reaches the rule (the queue asks it only of a failure
// that was not cancelled).
import { describe, expect, it } from "vitest";

import type { ExportReasonCode } from "../api/exportReason";
import { AMF_B_FRAME_WARNING } from "../test/failureTexts";
import { failureOf } from "./exportWords";
import { CHIP_MAKERS, type EncoderKind } from "./exportEncoder";
import { chipFailureOf, type FailedRunEvidence } from "./exportQueue";
import { ENCODER_ENDS, parseNativeDiagnostics } from "./nativeDiagnostics";
import warned from "./__fixtures__/failedStepEvidence.json";

/** Words that the failure's reason reads as each code it can give, naming no encoder. */
const WORDS: Partial<Record<ExportReasonCode, string>> = {
  source_unavailable: "native render failed: C:/media/a.mp4: No such file or directory",
  storage_unavailable: "native render failed: Permission denied",
  storage_full: "native render failed: No space left on device",
  memory_limit:
    "native render failed: render memory floor crossed: the PC has 410 MiB left and keeps 768 MiB for itself",
  time_limit: "render execution deadline expired; worker group stopped",
  verification_failed: "export artifact failed verification: the file is not the one rendered",
  render_failed:
    "ffmpeg render failed (code=-1): native render failed: worker exited with signal: 11 (SIGSEGV)",
  interrupted: "the export was interrupted",
  unknown: "it stopped",
};
const FAILURES = Object.entries(WORDS) as Array<[ExportReasonCode, string]>;

const ENCODERS: readonly EncoderKind[] = ["x264", "x264_fast", ...CHIP_MAKERS];
const ENGINES = ["file-sequence-v1", "partition-pipes-v1", "segments-v1"] as const;
const CHIP_WORDS = "[h264_videotoolbox @ 0x7fee3df0b640] Error encoding frame: -12902";
/** What AMD's encoder prints at the start of every export the app sends it (art-daddy/backlog#591, captured 13 Dec 2026): its name,
 *  and no failure. */
const CHIP_BANNER =
  "[h264_amf @ 0000028ecfad03c0] VBAQ is not supported by cqp Rate Control Method, automatically disabled";
const SAID = { nothing: "", error: CHIP_WORDS, banner: CHIP_BANNER } as const;
/** The app process's own account of how a worker ended, in its words (stream.rs `encoder_account`: its keys in this order). */
const account = (said: { chip: boolean; ended: string; final: boolean; status: string }) =>
  `native render encoder: ${JSON.stringify(said)}\n`;

const choiceOf = (encoder: EncoderKind) => ({
  encoder,
  reason: "chip_default" as const,
  tests: [],
});

describe("the one rule for a failure the graphics chip can cause", () => {
  it("walks failures whose words give the reason each is listed under", () => {
    for (const [code, words] of FAILURES) expect(failureOf(words).code, words).toBe(code);
  });

  it("holds a failure against a chip only for an export that ran on one, only for a failure a chip can cause, and then always its own chip", () => {
    let blamed = 0;
    for (const encoder of ENCODERS)
      for (const [code, words] of FAILURES)
        for (const engine of ENGINES)
          for (const ended of [undefined, ...ENCODER_ENDS])
            for (const final of [true, false])
              for (const chip of [true, false])
                for (const said of Object.keys(SAID) as Array<keyof typeof SAID>) {
                  const run: FailedRunEvidence = {
                    step: `frame=30\n${SAID[said]}\n${ended ? account({ chip, ended, final, status: "exit 1" }) : ""}`,
                    engine,
                  };
                  const label = `${encoder} / ${code} / ${engine} / ${ended} / final ${final} / chip ${chip} / said ${said}`;
                  const answer = chipFailureOf(choiceOf(encoder), words, run);
                  const onChip = (CHIP_MAKERS as readonly string[]).includes(encoder);
                  const chipsKind =
                    code === "verification_failed" ||
                    code === "time_limit" ||
                    code === "render_failed" ||
                    code === "unknown";
                  if (!onChip || !chipsKind) {
                    // Never the chip's: an export that ran on the processor, memory, a disk, a source, an interrupted app.
                    expect(answer, label).toBeNull();
                    continue;
                  }
                  if (answer !== null) {
                    blamed++;
                    expect(answer, label).toBe(encoder);
                  }
                  if (code === "verification_failed" || code === "time_limit") {
                    expect(answer, label).toBe(encoder);
                    continue;
                  }
                  // A render failure: the chip's when the failed step's worker said the chip's encoder failed (its name with words of
                  // a failure, never only its name) and the app process does not say the encoder was stopped for something else first;
                  // or when the worker that ran the chip's encoder gave out by itself (it crashed; on the streamed engine, it failed
                  // before anything else was stopped). Never for an end the app process caused or that is not a fault (stopped,
                  // killed, early, completed), nor when the app process says the step the run failed on ran no chip's encoder, whether
                  // or not it wrote the file (review 187-r3, B2).
                  const own = ended === undefined || chip;
                  const named = said === "error" && ended !== "stopped";
                  const gaveOut =
                    chip &&
                    (ended === "faulted" ||
                      (ended === "failed" && engine === "partition-pipes-v1"));
                  expect(answer !== null, label).toBe(own && (named || gaveOut));
                }
    expect(blamed).toBeGreaterThan(0);
  });

  it("reads the encoder's words in the evidence of the step the run failed on, and in the failure's own words as before", () => {
    const silent = WORDS.render_failed!;
    // No app process ran the export (the page did): its failure's own words are all there is.
    expect(chipFailureOf(choiceOf("apple"), silent)).toBeNull();
    expect(chipFailureOf(choiceOf("apple"), `${silent}\n${CHIP_WORDS}`)).toBe("apple");
    // The failed step's worker named the encoder failing, where the failure's own words carry only an excerpt.
    expect(chipFailureOf(choiceOf("apple"), silent, { step: `x\n${CHIP_WORDS}\ny` })).toBe("apple");
    expect(
      chipFailureOf(choiceOf("amd"), silent, {
        step: "[h264_amf @ 0000028f] Error submitting video frame to the encoder",
      }),
    ).toBe("amd");
    // An app process that names no step it failed on: only its own account of why the run failed is read, never the rest of what
    // the failure's words carry (a warning at an encoder's start among them).
    expect(chipFailureOf(choiceOf("apple"), silent, { step: null })).toBeNull();
    expect(chipFailureOf(choiceOf("apple"), `${silent}\n${CHIP_WORDS}`, { step: null })).toBe(
      "apple",
    );
    for (const said of [CHIP_BANNER, AMF_B_FRAME_WARNING.trimEnd()]) {
      const before = `ffmpeg render failed (code=-1): ${said}\nnative render failed: worker exited with exit code: 1`;
      const noCause = `ffmpeg render failed (code=-1): ${said}\nConversion failed!`;
      for (const error of [before, noCause]) {
        expect(failureOf(error).code, error).toBe("render_failed");
        expect(chipFailureOf(choiceOf("amd"), error, { step: null }), error).toBeNull();
      }
    }
  });

  // Review 187-b, the step-11 merge with art-daddy/backlog#591: what the app process kept of a run is read for the encoder's words,
  // but never against what it says of the encoder's end, and never for the name alone.
  it("does not take the encoder's name for its failure: a warning at its start, a word of a worker stopped for a part", () => {
    const silent = WORDS.render_failed!;
    for (const ended of [undefined, ...ENCODER_ENDS])
      for (const engine of ENGINES) {
        const end = ended ? account({ chip: false, ended, final: true, status: "exit 1" }) : "";
        expect(
          chipFailureOf(choiceOf("amd"), silent, {
            step: `${CHIP_BANNER}\n`.repeat(3) + end,
            engine,
          }),
          `${ended} / ${engine}`,
        ).toBeNull();
      }
    // A part failed first and the encoder was stopped for it: whatever the encoder said on its way out is not its own failure.
    expect(
      chipFailureOf(choiceOf("apple"), silent, {
        step: `${CHIP_WORDS}\n${account({ chip: true, ended: "stopped", final: true, status: "exit 1" })}`,
        engine: "partition-pipes-v1",
      }),
    ).toBeNull();
    // The failure's own account still counts, as it did: the worker whose failure came first named the chip's encoder, whether
    // the page ran the export, the app process names no failed step, or the failed step's evidence carries that account.
    const streamed =
      "native streaming render failed: final encoder failed: worker exited with exit code: 0xbcb1ba08; stderr: " +
      "[h264_amf @ 000001] AMF failed: result=AMF_FAIL";
    for (const step of [undefined, null, `${streamed}\n`])
      expect(chipFailureOf(choiceOf("amd"), streamed, { step }), String(step)).toBe("amd");
  });

  it("keeps a source, a disk and memory apart from the chip even when its words and a crash of its encoder are there", () => {
    for (const code of [
      "source_unavailable",
      "storage_full",
      "storage_unavailable",
      "memory_limit",
    ] as const)
      expect(
        chipFailureOf(choiceOf("apple"), WORDS[code]!, {
          step: `${CHIP_WORDS}\n${account({ chip: true, ended: "faulted", final: true, status: "signal 11" })}`,
          engine: "partition-pipes-v1",
        }),
        code,
      ).toBeNull();
  });

  // Review 187-r3 (B2): the join copies the segments on no chip. It crashed after both segments had ended well, each having warned at
  // its start that it could not read the chip's B-frame capability: the app process says the step the run failed on ran no chip's
  // encoder, and no other step's words make that failure the chip's. A join that never started (its worker's start refused by
  // Windows) says so in the same words (jobs.rs `end_with_own_words`), and its raw error carries the whole output, the segments'
  // words in it, as the failure's cause. Each is read as the failed step's evidence, as the whole output read as one (which the
  // supervisor's account of the join still vetoes), and with no failed step named.
  it("never holds a failure against the chip when the step it failed on ran no chip's encoder, whatever another step said", () => {
    const segment = account({ chip: true, ended: "completed", final: false, status: "exit 0" });
    const segments = `${AMF_B_FRAME_WARNING}${segment}`.repeat(2);
    const joinCrashed = account({
      chip: false,
      ended: "faulted",
      final: true,
      status: "exit 0xc0000005",
    });
    const crash = "native render failed: worker exited with exit code: 0xc0000005\n";
    const joinNeverStarted = account({
      chip: false,
      ended: "unknown",
      final: true,
      status: "not started",
    });
    const refused =
      "could not start ffmpeg: could not tie the render worker to the export's job: " +
      "Not enough quota is available to process this command. (os error 1816)";
    for (const [what, own] of [
      ["the join crashed", `${joinCrashed}${crash}`],
      ["the join never started", `${joinNeverStarted}${refused}`],
    ] as const) {
      const stderr = `${segments}${own}`;
      expect(parseNativeDiagnostics(own).encoder?.chip, what).toBe(false);
      const error = `ffmpeg render failed (code=-1): ${stderr}`;
      expect(failureOf(error).code, what).toBe("render_failed");
      for (const engine of ENGINES)
        for (const step of [own, stderr, null])
          expect(
            chipFailureOf(choiceOf("amd"), error, { step, engine }),
            `${what} / ${engine} / ${step === null ? "no step named" : step === own ? "its own" : "the whole output"}`,
          ).toBeNull();
    }
  });

  // Review 187-r3, round 5 (its blocker and witness, src/timeline/__fixtures__/failedStepEvidence.json): two segments ran at once on
  // AMD's chip. The first warned at its start that the encoder could not read the chip's B-frame capability and ended well; the second
  // failed in its filters, and the app process says it ran the chip's encoder and failed. The failed step's evidence names no failure
  // of the chip; the whole output, which carries the first segment's warning, is what made it one. The failed step's own words that
  // say the chip's encoder failed still make it the chip's.
  it("reads a failure of the chip from the failed step's evidence alone, never from another step's warning", () => {
    expect(warned.said[0].chunk).toBe(AMF_B_FRAME_WARNING);
    expect(warned.stderr.includes(AMF_B_FRAME_WARNING)).toBe(true);
    expect(warned.failedStep.includes("h264_amf")).toBe(false);
    const error = `ffmpeg render failed (code=-1): ${warned.stderr}`;
    expect(failureOf(error).code).toBe("render_failed");
    const engine = "segments-v1";
    expect(chipFailureOf(choiceOf("amd"), error, { step: warned.failedStep, engine })).toBeNull();
    expect(chipFailureOf(choiceOf("amd"), error, { step: null, engine })).toBeNull();
    // The scope is what decides: the same words, all of them read as the failed step's, blame the chip.
    expect(chipFailureOf(choiceOf("amd"), error, { step: warned.stderr, engine })).toBe("amd");
    // A genuine failure of the chip's encoder in the failed step's own words.
    const filters = warned.said[1].chunk;
    const encoderFailed =
      "[h264_amf @ 0000028f3c1d5a40] SubmitInput() failed with error 6\n" +
      "[h264_amf @ 0000028f3c1d5a40] Error submitting video frame to the encoder\nConversion failed!\n";
    const genuine = warned.failedStep.replace(filters, encoderFailed);
    expect(genuine).not.toBe(warned.failedStep);
    expect(chipFailureOf(choiceOf("amd"), error, { step: genuine, engine })).toBe("amd");
    // A segment's worker that crashed prints nothing, and is still the chip's.
    const crashed = warned.failedStep.replace(
      account({ chip: true, ended: "failed", final: false, status: "exit 1" }),
      account({ chip: true, ended: "faulted", final: false, status: "exit 0xc0000005" }),
    );
    expect(crashed).not.toBe(warned.failedStep);
    expect(chipFailureOf(choiceOf("amd"), error, { step: crashed, engine })).toBe("amd");
  });
});
