// Which codecs play from their originals is decided by every runtime check this web view answered (nativeDecode.ts).
// There is one check today (H.264); these hold the rules a second one would rely on.
import { describe, expect, it } from "vitest";

import type { StreamFacts } from "./decodeKinds";
import { type DecodeAnswers, decodesHere, noCheckFailed } from "./nativeDecode";

/** Answers of two checks: today's and a second one, as a later check would add it. */
const answers = (h264: boolean, other: boolean) => ({ h264, other }) as unknown as DecodeAnswers;
/** A stream of `codec`, of the H.264 check clip's own kind unless `facts` say otherwise. */
const stream = (codec: string, facts: Partial<StreamFacts> = {}): StreamFacts => ({
  codec,
  profile: "High",
  pix_fmt: "yuv420p",
  field_order: "progressive",
  color_range: null,
  ...facts,
});

describe("the decode answers", () => {
  // A video not looked at yet plays from its original meanwhile only when nothing could make it decode wrongly: it
  // waits while ANY check fails, so a second check's failure is not let through by the first one passing.
  it("withhold an unexamined video while any check fails", () => {
    expect(noCheckFailed(answers(true, true))).toBe(true);
    expect(noCheckFailed(answers(true, false))).toBe(false);
    expect(noCheckFailed(answers(false, true))).toBe(false);
  });

  it("let a codec play only where its own check passed, as the kind its clip proves, and one no check covers everywhere", () => {
    expect(decodesHere(stream("h264"), answers(false, true))).toBe(false);
    expect(decodesHere(stream("h264"), answers(true, false))).toBe(true);
    expect(
      decodesHere(
        stream("h264", { profile: "High 10", pix_fmt: "yuv420p10le" }),
        answers(true, true),
      ),
      "a kind the clip does not prove",
    ).toBe(false);
    expect(decodesHere(stream("vp9", { profile: null }), answers(false, false))).toBe(true);
  });
});
