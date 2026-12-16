// Which codecs play from their originals is decided by every runtime check this web view answered (nativeDecode.ts):
// H.264 and HEVC, each of the kind its clip proves.
import { beforeEach, describe, expect, it, vi } from "vitest";

import type { StreamFacts } from "./decodeKinds";
import { hevcRefused } from "./hevcSupport";
import { type DecodeAnswers, decodesHere, unexaminedMayPlay } from "./nativeDecode";

vi.mock("./h264Support", () => ({ highH264DecodesCorrectly: vi.fn() }));
vi.mock("./hevcSupport", () => ({ hevcDecodesCorrectly: vi.fn(), hevcRefused: vi.fn() }));
beforeEach(() => vi.mocked(hevcRefused).mockResolvedValue(true));

const answers = (h264: boolean, hevc: boolean): DecodeAnswers => ({ h264, hevc });
/** A stream of `codec`, of the H.264 check clip's own kind unless `facts` say otherwise. */
const stream = (codec: string, facts: Partial<StreamFacts> = {}): StreamFacts => ({
  codec,
  profile: "High",
  pix_fmt: "yuv420p",
  field_order: "progressive",
  color_range: null,
  ...facts,
});
/** An HEVC of the HEVC check clip's own kind unless `facts` say otherwise. */
const hevc = (facts: Partial<StreamFacts> = {}): StreamFacts =>
  stream("hevc", { profile: "Main", codec_tag: "hvc1", color_range: "tv", ...facts });

describe("the decode answers", () => {
  // A video not looked at yet plays from its original meanwhile only when nothing could make it decode wrongly: it
  // waits while a check failed in a way that could show a wrong picture. An H.264 check that failed always could; an
  // HEVC check that failed because the web view refuses HEVC outright (the lab PC) could not.
  it("withhold an unexamined video while a check fails that could show a wrong picture", async () => {
    expect(await unexaminedMayPlay(answers(true, true))).toBe(true);
    expect(await unexaminedMayPlay(answers(true, false)), "HEVC refused outright").toBe(true);
    expect(await unexaminedMayPlay(answers(false, true))).toBe(false);
    vi.mocked(hevcRefused).mockResolvedValue(false);
    expect(await unexaminedMayPlay(answers(true, false)), "HEVC decoded wrongly").toBe(false);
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

  it("let an HEVC play only where the HEVC check passed, as 8-bit 4:2:0 Main in an hvc1 entry, SDR", () => {
    expect(decodesHere(hevc(), answers(true, true))).toBe(true);
    expect(decodesHere(hevc(), answers(true, false)), "the check failed").toBe(false);
    for (const [why, facts] of [
      ["Main 10", { profile: "Main 10", pix_fmt: "yuv420p10le" }],
      ["an hev1 entry", { codec_tag: "hev1" }],
      ["no entry said", { codec_tag: null }],
      ["full range", { pix_fmt: "yuvj420p", color_range: "pc" }],
      ["HLG", { color_transfer: "arib-std-b67", color_primaries: "bt2020" }],
      ["PQ", { color_transfer: "smpte2084" }],
      ["BT.2020", { color_primaries: "bt2020" }],
    ] as const)
      expect(decodesHere(hevc(facts), answers(true, true)), why).toBe(false);
  });
});
