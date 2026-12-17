// THE rule for a failure the graphics chip can cause (exportQueue.ts `chipFailureOf`), walked over every reason a failure's words can
// give, every way the app process can say the worker that writes the file ended, both engines and every encoder an export can run
// on. Whatever answers for a chip's failure reads this one answer: the chip set aside, Try again on the processor, the app's own
// restart. Review 187 (B2): a final encoder that dies printing nothing used to be no one's failure, because the rule read only words.
// A Cancel never reaches the rule (the queue asks it only of a failure that was not cancelled).
import { describe, expect, it } from "vitest";

import type { ExportReasonCode } from "../api/exportReason";
import { AMF_B_FRAME_WARNING } from "../test/failureTexts";
import { failureOf } from "./exportWords";
import { CHIP_MAKERS, type EncoderKind } from "./exportEncoder";
import { chipFailureOf, type FailedRunEvidence } from "./exportQueue";
import { ENCODER_ENDS, parseNativeDiagnostics } from "./nativeDiagnostics";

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
const ENGINES = ["file-sequence-v1", "partition-pipes-v1"] as const;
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
                    stderr: `frame=30\n${SAID[said]}\n`,
                    engine,
                    ...(ended ? { encoder: { final, chip, ended } } : {}),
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
                  // A render failure: the chip's when a worker said the chip's encoder failed (its name with words of a failure, never
                  // only its name) and the app process does not say the encoder was stopped for something else first; or when the
                  // worker that ran the chip's encoder gave out by itself (it crashed; on the streamed engine, it failed before anything
                  // else was stopped). Never for an end the app process caused or that is not a fault (stopped, killed, early,
                  // completed), nor when the app process says the step the run failed on ran no chip's encoder, whether or not it wrote
                  // the file and whatever another step said (review 187-r3, B2).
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

  it("reads the encoder's words wherever the app process kept them, and in the failure's own words as before", () => {
    const silent = WORDS.render_failed!;
    expect(chipFailureOf(choiceOf("apple"), silent)).toBeNull();
    expect(chipFailureOf(choiceOf("apple"), `${silent}\n${CHIP_WORDS}`)).toBe("apple");
    expect(chipFailureOf(choiceOf("apple"), silent, { stderr: `x\n${CHIP_WORDS}\ny` })).toBe(
      "apple",
    );
    expect(
      chipFailureOf(choiceOf("amd"), silent, {
        stderr: "[h264_amf @ 0000028f] Error submitting video frame to the encoder",
      }),
    ).toBe("amd");
  });

  // Review 187-b, the step-11 merge with art-daddy/backlog#591: what the app process kept of a run is read for the encoder's words,
  // but never against what it says of the encoder's end, and never for the name alone.
  it("does not take the encoder's name for its failure: a warning at its start, a word of a worker stopped for a part", () => {
    const silent = WORDS.render_failed!;
    for (const ended of [undefined, ...ENCODER_ENDS])
      for (const engine of ENGINES) {
        const encoder = ended ? { final: true, chip: false, ended } : undefined;
        expect(
          chipFailureOf(choiceOf("amd"), silent, {
            stderr: `${CHIP_BANNER}\n`.repeat(3),
            engine,
            ...(encoder ? { encoder } : {}),
          }),
          `${ended} / ${engine}`,
        ).toBeNull();
      }
    // A part failed first and the encoder was stopped for it: whatever the encoder said on its way out is not its own failure.
    expect(
      chipFailureOf(choiceOf("apple"), silent, {
        stderr: `${CHIP_WORDS}\n`,
        engine: "partition-pipes-v1",
        encoder: { final: true, chip: true, ended: "stopped" },
      }),
    ).toBeNull();
    // The failure's own account still counts, as it did: the worker whose failure came first named the chip's encoder.
    expect(
      chipFailureOf(
        choiceOf("amd"),
        "native streaming render failed: final encoder failed: worker exited with exit code: 0xbcb1ba08; stderr: " +
          "[h264_amf @ 000001] AMF failed: result=AMF_FAIL",
      ),
    ).toBe("amd");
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
          stderr: CHIP_WORDS,
          engine: "partition-pipes-v1",
          encoder: { final: true, chip: true, ended: "faulted" },
        }),
        code,
      ).toBeNull();
  });

  // Review 187-r3 (B2): the join copies the segments on no chip. It crashed after both segments had ended well, each having warned at
  // its start that it could not read the chip's B-frame capability: the app process says the step the run failed on ran no chip's
  // encoder, and no other step's words make that failure the chip's. A join that never started (its worker's start refused by
  // Windows) says so in the same words (jobs.rs `end_with_own_words`), and its raw error carries the whole output, the segments'
  // words in it, as the failure's cause. Each account is read the way the queue reads it.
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
    for (const [what, stderr] of [
      ["the join crashed", `${segments}${joinCrashed}${crash}`],
      ["the join never started", `${segments}${joinNeverStarted}${refused}`],
    ] as const)
      for (const engine of ENGINES) {
        const encoder = parseNativeDiagnostics(stderr).encoder;
        expect(encoder?.chip, what).toBe(false);
        const error = `ffmpeg render failed (code=-1): ${stderr}`;
        expect(failureOf(error).code, what).toBe("render_failed");
        expect(
          chipFailureOf(choiceOf("amd"), error, { stderr, engine, encoder }),
          `${what} / ${engine}`,
        ).toBeNull();
      }
  });
});
