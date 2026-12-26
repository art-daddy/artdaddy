// THE rule for a failure the graphics chip can cause (exportQueue.ts `chipFailureOf`), walked over every reason a failure's words can
// give, every way the app process can say the worker of the step the run failed on ended, every engine and every encoder an export
// can run on. Whatever answers for a chip's failure reads this one answer: the chip set aside, Try again on the processor, the app's
// own restart. Review 187 (B2): a final encoder that dies printing nothing used to be no one's failure, because the rule read only
// words. Review 187-r3, round 5: the rule reads the evidence of the step the app process says the run failed on, alone, never what
// another step said (the job's whole output is the report's). Review 187-r3, round 7: the reason the failure's words give, which can
// be read from the job's whole output, only ever rules the chip out; a "verification" or a time limit in them never rules it in. A
// check of the finished file that failed and the app's stop while the PC was idle count only as events the page saw. A Cancel never
// reaches the rule (the queue asks it only of a failure that was not cancelled).
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { causeAt, type ExportReasonCode } from "../api/exportReason";
import { AMF_B_FRAME_WARNING, H264_SLICES_WARNING } from "../test/failureTexts";
import { failureOf } from "./exportWords";
import { CHIP_MAKERS, type ChipMaker, type EncoderKind } from "./exportEncoder";
import { chipFailureOf, type FailedRunEvidence } from "./exportQueue";
import { decideRestart, type RestartFacts } from "./exportRestart";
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
  helper_blocked:
    "ffmpeg render failed (code=-1): Windows blocked ArtDaddy's own video helper on this PC (os error 4551), not the file",
  too_many_clips:
    "this timeline has too many clips to render in one pass on this computer (412 inputs)",
  picture_unreadable: "render aborted: 'a.heic' could not be decoded into a picture",
  source_changed: "native render failed: export dependency changed during rendering",
  size_limit: "native render failed: export scratch budget exceeded before write",
  not_at_destination: "the finished file is not at its destination",
  destination_unread: "the destination could not be read [windows 21]: The device is not ready.",
};
const FAILURES = Object.entries(WORDS) as Array<[ExportReasonCode, string]>;
/** What the page finds wrong by itself. It puts its words in front of the app process's account, so they count wherever they stand
 *  (api/exportReason.ts), and none of them is a failure of an encoder. */
const FOUND_BY_THE_PAGE = ["helper_blocked", "too_many_clips", "picture_unreadable"] as const;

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
const onChip = (encoder: EncoderKind): encoder is ChipMaker =>
  (CHIP_MAKERS as readonly string[]).includes(encoder);

/** The join that copies the segments, refused at its start because a source changed while a segment ran (review 187-r3, round 7): the
 *  app process's account that its worker never ran, then the error that refused it, which carries no account of a failure when no
 *  step failed before it (jobs.rs `end_with_own_words`, parallel_tests.rs's refused start). */
const JOIN_REFUSED =
  account({ chip: false, ended: "unknown", final: true, status: "not started" }) +
  "export source changed; recovery refused\nrender step 4 of 4 failed\n";
/** The same join refused at its start because Windows would not tie its worker to the export's job: words no reason has of its own. */
const JOIN_NOT_TIED =
  account({ chip: false, ended: "unknown", final: true, status: "not started" }) +
  "could not start ffmpeg: could not tie the render worker to the export's job: " +
  "[windows 1816] Not enough quota is available to process this command. (os error 1816)\nrender step 4 of 4 failed\n";
/** A segment that decoded a source holding more slices in a picture than FFmpeg's decoder was built for, warned so, and ended well on
 *  the chip. */
const SEGMENT_WARNED = `${H264_SLICES_WARNING}${account({ chip: true, ended: "completed", final: false, status: "exit 0" })}`;
/** The page's own check of the finished file finding its picture broken (render.ts `validateRendered`). */
const CHECK_FAILED =
  "rendered video failed validation (ffprobe decoded 59 pictures of the 60 frames it read from the whole file)";
/** The app's own stop for standing still (exportQueue.ts `stalledMessage`). */
const STALLED = "export stopped: it made no progress for 3 min (stalled)";
const STREAMED_CHIP_FAILED =
  "native streaming render failed: final encoder failed: worker exited with exit code: 0xbcb1ba08; stderr: " +
  "[h264_amf @ 000001] AMF failed: result=AMF_FAIL";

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
                  // A time limit is the chip's only as the app's stop while the PC was idle, an event the page saw; none is given here.
                  const chipsKind =
                    code === "verification_failed" ||
                    code === "render_failed" ||
                    code === "unknown";
                  if (!onChip(encoder) || !chipsKind) {
                    // Never the chip's: an export that ran on the processor, memory, a disk, a source, an interrupted app, a time limit.
                    expect(answer, label).toBeNull();
                    continue;
                  }
                  if (answer !== null) {
                    blamed++;
                    expect(answer, label).toBe(encoder);
                  }
                  // Whatever reason the failure's words give that a chip can be behind (a check that failed included: review 187-r3,
                  // round 7), the chip's when the failed step's worker said the chip's encoder failed (its name with words of a
                  // failure, never only its name) and the app process does not say the encoder was stopped for something else first;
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

  // On a Mac a file's name can be the very words the app process opens its account of a failure with (second review of
  // art-daddy/backlog#85). Here ffmpeg named such a file; the app process gave no account.
  it("does not take a file's name for the start of the app process's own account", () => {
    const error =
      `ffmpeg render failed (code=-1): ${CHIP_WORDS}\n` +
      "[in#0 @ 0x14f] /Users/mia/native render failed: h264_videotoolbox.mp4: Invalid data found when processing input";
    expect(failureOf(error).code).toBe("render_failed");
    expect(chipFailureOf(choiceOf("apple"), error, { step: null })).toBeNull();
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
    for (const step of [undefined, null, `${STREAMED_CHIP_FAILED}\n`])
      expect(chipFailureOf(choiceOf("amd"), STREAMED_CHIP_FAILED, { step }), String(step)).toBe(
        "amd",
      );
  });

  it("keeps a source, a disk, memory and what the app names itself apart from the chip even when its words and a crash of its encoder are there", () => {
    for (const code of [
      "source_unavailable",
      "storage_full",
      "storage_unavailable",
      "memory_limit",
      "helper_blocked",
      "too_many_clips",
      "picture_unreadable",
      "source_changed",
      "size_limit",
      "not_at_destination",
      "destination_unread",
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
      "[windows 1816] Not enough quota is available to process this command. (os error 1816)";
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

  // Review 187-r3, round 7 (its blocker and both witnesses): the reason the failure's words give used to blame the chip before the
  // step the run failed on was read, and those words can carry the job's whole output. Two segments ended well on AMD's chip, having
  // decoded a source whose pictures hold more slices than FFmpeg's decoder was built for ("recompile if there are artifacts"), and the
  // join was then refused at its start. Refused for words no reason has of its own, the whole output and the join's own evidence read as
  // a render that failed, on no chip; refused because a source changed, which has a reason of its own, both read as that. An export the
  // page found ended after the app restarted, refused at its recovery because a source is now an empty file, names no step and carries
  // only that error, which reads as a check that failed and holds no account of the app process's.
  it("never takes a reason the job's whole output gives for a failure of the chip: a refused join, a refused recovery", () => {
    for (const [why, join, wholeReads, ownReads] of [
      ["not tied", JOIN_NOT_TIED, "render_failed", "render_failed"],
      ["a source changed", JOIN_REFUSED, "source_changed", "source_changed"],
    ] as const) {
      const whole = `${SEGMENT_WARNED}${SEGMENT_WARNED}${join}`;
      const error = `ffmpeg render failed (code=-1): ${whole}`;
      expect(failureOf(error).code, why).toBe(wholeReads);
      expect(failureOf(`ffmpeg render failed (code=-1): ${join}`).code, why).toBe(ownReads);
      expect(failureOf(join).code, why).toBe(ownReads);
      for (const encoder of ENCODERS)
        for (const engine of [undefined, ...ENGINES])
          for (const [what, step] of [
            ["its own", join],
            ["the whole output", whole],
            ["no step named", null],
            ["no app process", undefined],
          ] as const)
            expect(
              chipFailureOf(choiceOf(encoder), error, { step, engine }),
              `${why} / ${encoder} / ${engine} / ${what}`,
            ).toBeNull();
    }
    const recovered = "export artifact is empty or not a file";
    for (const said of [`ffmpeg render failed (code=-1): ${recovered}`, `Error: ${recovered}`]) {
      expect(failureOf(said).code, said).toBe("verification_failed");
      for (const encoder of ENCODERS)
        for (const step of [null, undefined])
          expect(
            chipFailureOf(choiceOf(encoder), said, { step }),
            `${encoder} / ${said} / ${step}`,
          ).toBeNull();
    }
  });

  // Review 187-r3, round 7: a check that failed and a time limit hold a failure against the chip only as events the page saw. Its own
  // check found the finished file's picture broken; the app stopped the export for standing still while the PC was idle (a driver that
  // hangs uses no processor). The same words without the event, or a stop at the busy ceiling, are not the chip's, and a reason no
  // chip causes in the failure's words still rules the chip out.
  it("holds a failed check of the finished file and an idle stop against the chip as events, never as words", () => {
    expect(failureOf(CHECK_FAILED).code).toBe("verification_failed");
    expect(failureOf(STALLED).code).toBe("time_limit");
    // The check could not be made at all: the PC had no memory for it, or the finished file was gone before it was opened.
    const checking = (words: string) =>
      `rendered video failed validation (ffprobe failed (code=1): D:/Exports/film.mp4: ${words})`;
    const gone = checking("No such file or directory");
    expect(failureOf(gone).code).toBe("verification_failed");
    for (const encoder of ENCODERS)
      for (const step of [null, undefined]) {
        const chip = onChip(encoder) ? encoder : null;
        const label = `${encoder} / ${step}`;
        expect(
          chipFailureOf(choiceOf(encoder), CHECK_FAILED, { step, checkFailed: true }),
          label,
        ).toBe(chip);
        for (const error of [CHECK_FAILED, gone])
          expect(chipFailureOf(choiceOf(encoder), error, { step }), label).toBeNull();
        expect(chipFailureOf(choiceOf(encoder), STALLED, { step, stop: "idle" }), label).toBe(chip);
        for (const stop of ["ceiling", null, undefined] as const)
          expect(
            chipFailureOf(choiceOf(encoder), STALLED, { step, stop }),
            `${label} / ${stop}`,
          ).toBeNull();
        for (const error of [checking("Cannot allocate memory"), WORDS.storage_full!]) {
          expect(failureOf(error).code, error).not.toBe("render_failed");
          for (const run of [{ checkFailed: true }, { stop: "idle" as const }])
            expect(
              chipFailureOf(choiceOf(encoder), error, { step, ...run }),
              `${label} / ${error}`,
            ).toBeNull();
        }
      }
  });

  // The rule's promise about words, over any words: what the failure's words say, the job's whole output among them, can take a failure
  // from the chip (a reason no chip causes) and never give it one. With the step the run failed on named, the answer is that step's or
  // none; with no step named, the app process's own account of the failure decides, and nothing before it counts. With no app process
  // (the page's own run) the failed command's own words are all there is, and they are not walked here.
  it("lets the failure's words rule the chip out and never in, whatever they say", () => {
    const fragment = fc.oneof(
      fc.constantFrom(
        H264_SLICES_WARNING,
        AMF_B_FRAME_WARNING,
        CHIP_BANNER,
        CHIP_WORDS,
        JOIN_REFUSED,
        JOIN_NOT_TIED,
        SEGMENT_WARNED,
        CHECK_FAILED,
        STALLED,
        STREAMED_CHIP_FAILED,
        "export artifact is empty or not a file",
        "the probe timed out",
        "Conversion failed!",
        "native render failed: worker exited with exit code: 1",
        ...FAILURES.map(([, words]) => words),
      ),
      fc
        .record({
          chip: fc.boolean(),
          ended: fc.constantFrom(...ENCODER_ENDS),
          final: fc.boolean(),
          status: fc.constantFrom("exit 0", "exit 1", "not started", "exit 0xc0000005"),
        })
        .map(account),
      fc.string(),
    );
    const words = fc.array(fragment, { maxLength: 8 }).map((parts) => parts.join("\n"));
    const steps = fc.oneof(
      fc.constantFrom(
        warned.failedStep,
        warned.stderr,
        JOIN_REFUSED,
        JOIN_NOT_TIED,
        `${CHIP_WORDS}\n${account({ chip: true, ended: "failed", final: true, status: "exit 1" })}`,
        account({ chip: true, ended: "faulted", final: true, status: "exit 0xc0000005" }),
      ),
      words,
    );
    const encoders = fc.constantFrom(...ENCODERS);
    const engines = fc.constantFrom(undefined, ...ENGINES);
    fc.assert(
      fc.property(encoders, engines, steps, words, (encoder, engine, step, said) => {
        const alone = chipFailureOf(choiceOf(encoder), "ffmpeg render failed (code=-1)", {
          step,
          engine,
        });
        const answer = chipFailureOf(choiceOf(encoder), `ffmpeg render failed (code=-1): ${said}`, {
          step,
          engine,
        });
        expect([null, alone]).toContain(answer);
      }),
      { numRuns: 400 },
    );
    fc.assert(
      fc.property(encoders, engines, words, words, (encoder, engine, before, said) => {
        fc.pre(!FOUND_BY_THE_PAGE.some((code) => before.includes(WORDS[code]!)));
        const choice = choiceOf(encoder);
        if (causeAt(said) < 0)
          expect(chipFailureOf(choice, said, { step: null, engine })).toBeNull();
        for (const cause of [
          WORDS.render_failed!,
          STREAMED_CHIP_FAILED,
          `native render failed: ${CHIP_WORDS}`,
        ])
          expect(chipFailureOf(choice, `${before}\n${cause}`, { step: null, engine })).toBe(
            chipFailureOf(choice, cause, { step: null, engine }),
          );
      }),
      { numRuns: 400 },
    );
  });

  // The chip set aside and the app's own restart on the processor never disagree about a failure: the restart's facts carry the
  // rule's answer (exportQueue.ts `startRestart`), and the table of automatic restarts starts on the processor exactly what the rule
  // holds against the chip, from the same failure read the same way.
  it("starts again on the processor exactly the failures it holds against the chip", () => {
    const joinRefused: FailedRunEvidence = { step: JOIN_REFUSED, engine: "segments-v1" };
    const joinNotTied: FailedRunEvidence = { step: JOIN_NOT_TIED, engine: "segments-v1" };
    const steps: ReadonlyArray<FailedRunEvidence> = [
      {},
      { step: null },
      joinRefused,
      joinNotTied,
      { step: warned.failedStep, engine: "segments-v1" },
      { step: `${CHIP_WORDS}\n`, engine: "file-sequence-v1" },
      {
        step: account({ chip: true, ended: "faulted", final: true, status: "exit 0xc0000005" }),
        engine: "partition-pipes-v1",
      },
    ];
    const cases: ReadonlyArray<readonly [string, FailedRunEvidence]> = [
      ...FAILURES.flatMap(([, words]) => steps.map((run) => [words, run] as const)),
      [
        `ffmpeg render failed (code=-1): ${SEGMENT_WARNED}${SEGMENT_WARNED}${JOIN_REFUSED}`,
        joinRefused,
      ],
      [
        `ffmpeg render failed (code=-1): ${SEGMENT_WARNED}${SEGMENT_WARNED}${JOIN_NOT_TIED}`,
        joinNotTied,
      ],
      ["ffmpeg render failed (code=-1): export artifact is empty or not a file", { step: null }],
      [CHECK_FAILED, { step: null, checkFailed: true }],
      [CHECK_FAILED, { step: null }],
      [STALLED, { step: null, stop: "idle" }],
      [STALLED, { step: null, stop: "ceiling" }],
      [STALLED, { step: null }],
      [STREAMED_CHIP_FAILED, { step: null }],
    ];
    let restarted = 0;
    let refused = 0;
    for (const encoder of ENCODERS)
      for (const [error, run] of cases) {
        const answer = chipFailureOf(choiceOf(encoder), error, run);
        const decision = decideRestart(restartFacts(encoder, error, run, answer !== null));
        const onProcessor = decision.restart && decision.reason === "chip_failed";
        expect(onProcessor, `${encoder} / ${error} / ${JSON.stringify(run)}`).toBe(answer !== null);
        if (onProcessor) restarted++;
        else if (onChip(encoder)) refused++;
      }
    expect(restarted).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(0);
  });
});

/** The facts the queue gives the table of automatic restarts for a failure (exportQueue.ts `startRestart`): its reason read from its
 *  words, the app's own stop, the rule's answer, and every other condition for a restart met. */
function restartFacts(
  encoder: EncoderKind,
  error: string,
  run: FailedRunEvidence,
  chipCaused: boolean,
): RestartFacts {
  const chipMaker = onChip(encoder) ? encoder : null;
  return {
    failure: {
      code: failureOf(error).code,
      guard: null,
      stopKind: run.stop ?? null,
      stopSeconds: run.stop ? 185 : null,
      chipCaused,
    },
    attempt: {
      number: 1,
      rung: 0,
      ladder: [0, 2],
      engine: "file-sequence-v1",
      encoder: chipMaker ? `chip-${chipMaker}` : "x264-crf",
      chipMaker,
      stickyRoute: null,
    },
    progress: {
      producedFraction: 1,
      elapsedSeconds: 600,
      activeSeconds: 590,
      expectedSeconds: 600,
    },
    machine: { freeBytes: 8 * 1024 ** 3, failedPeakBytes: null, limitBytes: null },
    request: {
      retryClosureExists: true,
      snapshotUnchanged: true,
      aborted: false,
      autoRestartsUsed: 0,
      flags: {
        auto_restart: true,
        memory_restart: true,
        restart_streamed: true,
        plan_rung: true,
        chip_restart: true,
      },
    },
    workload: null,
  };
}
