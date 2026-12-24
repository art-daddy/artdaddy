import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { stderrExcerpt } from "../tools/command";
import { ENCODER_FAILURE_LOG, TEXTS_WITH_A_NAME } from "../test/failureTexts";
import { withoutFinding, withoutNames } from "./failureNames";

const finding = (file: string): string =>
  `media offline: clip v1c uses '${file}', which is not on disk (moved, deleted, or still in the cloud). Relink it in the library.`;

/** A file's name put together from words a failure can hold and the signs a file system lets a name have. */
const anyName = fc
  .array(
    fc.tuple(
      fc.constantFrom(..." -_.,;()[]'&…é"),
      fc.constantFrom(
        ..."disk full no space left memory limit denied such file (os error 112) offline crash 1920x1080 mia's Relink . '".split(
          " ",
        ),
      ),
    ),
    { minLength: 1, maxLength: 8 },
  )
  .map((parts) => `a${parts.flat().join("")}.mp4`);

describe("the names in a failure's words", () => {
  it.each(TEXTS_WITH_A_NAME)(
    "leaves the same words whatever the name is: %s",
    (_what, _reason, text) => {
      const plain = withoutNames(text("a.mp4"));
      expect(plain).not.toContain("a.mp4");
      expect(plain.trim()).not.toBe("");
      fc.assert(
        fc.property(anyName, (name) => {
          expect(withoutNames(text(name))).toBe(plain);
        }),
        { numRuns: 200 },
      );
    },
  );

  it("leaves every word that is not a name", () => {
    expect(withoutNames(ENCODER_FAILURE_LOG)).toBe(
      ENCODER_FAILURE_LOG.replace("D:\\Exports\\film.mp4.partial", "D:\\"),
    );
    for (const text of [
      "[fc#0 @ 0000021] Unknown encoder 'h264_amf'",
      "native output write boundary refused completion: " +
        '{"cleaned":true,"limit":17999838842,"observed":41943040,"sink_error":"native output write failed: Zugriff verweigert"}',
      "render resident memory budget exceeded: sampled=2, limit=1",
      "exceeds 1/2 of the frames and/or the sound",
    ])
      expect(withoutNames(text)).toBe(text);
  });

  it("keeps what the system says of a path, which can hold spaces, and only that", () => {
    expect(
      withoutNames(
        "a.lut: C:/My looks/warm: 2.cube: No such file or directory | [mp4 @ 0000021] moov atom not found",
      ),
    ).toBe("a.lut: C:/: No such file or directory | [mp4 @ 0000021] moov atom not found");
    expect(withoutNames('{"from":"/Users/mia/My films/a.mp4","code":28}')).toBe(
      '{"from":"/","code":28}',
    );
  });
});

describe("the page's finding of a clip's file gone", () => {
  const ran =
    "ffmpeg render failed (code=-28): av_interleaved_write_frame(): No space left on device";

  it("is taken out wherever it stands, one line or many, and nothing else is", () => {
    expect(withoutFinding(ran)).toBe(ran);
    expect(withoutFinding(`${ran}\n${finding("a.mp4")}`)).toBe(ran);
    expect(withoutFinding(`${ran}\n${finding("a.mp4")}\n${finding("mia's b.mp4")}`)).toBe(ran);
    expect(withoutFinding(`ffmpeg render failed (code=-5): ${finding("a.mp4")}`)).toBe(
      "ffmpeg render failed (code=-5)",
    );
    // The report reads the failure's text and all that ffmpeg printed as one, each of which ends with it.
    expect(
      withoutFinding(`${ran}\n${finding("a.mp4")}\nframe=  120\n${ran}\n${finding("a.mp4")}`),
    ).toBe(`${ran}\nframe=  120\n${ran}`);
  });

  it("is taken out of a long text that was cut inside it", () => {
    const long = `${ran}\n${"x".repeat(1200)}\n${finding(`${"disk is full ".repeat(60)}.mp4`)}`;
    const cut = stderrExcerpt(long, 1500);
    expect(cut).toContain("disk is full");
    expect(cut).not.toContain("media offline");
    const left = withoutFinding(cut);
    expect(left).not.toContain("disk is full");
    expect(left).toContain("No space left on device");
  });
});
