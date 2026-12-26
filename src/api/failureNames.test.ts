import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { stderrExcerpt } from "../tools/command";
import { ENCODER_FAILURE_LOG, onAMac, TEXTS_WITH_A_NAME } from "../test/failureTexts";
import { withoutFinding, withoutNames } from "./failureNames";

const finding = (file: string): string =>
  `media offline: clip v1c uses '${file}', which is not on disk (moved, deleted, or still in the cloud). Relink it in the library.`;

const EVERYWHERE = [..." -_.,;()[]'&…é"];
/** A file's name put together from words a failure can hold and the signs a file system lets a name have. */
const nameWith = (signs: readonly string[]) =>
  fc
    .array(
      fc.tuple(
        fc.constantFrom(...signs),
        fc.constantFrom(
          ..."disk full no space left memory limit denied such file (os error 112) offline crash 1920x1080 mia's Relink . '".split(
            " ",
          ),
        ),
      ),
      { minLength: 1, maxLength: 8 },
    )
    .map((parts) => `a${parts.flat().join("")}.mp4`);
const anyName = nameWith(EVERYWHERE);
/** The same on a Mac and on Linux, where a name can hold a colon, a bar and a quote too, and so open as the app process's own account
 *  of a failure does. */
const anyNameOfAMac = fc
  .tuple(
    fc.constantFrom("", "native render failed: ", "native streaming render failed: "),
    nameWith([...EVERYWHERE, ":", ": ", "|", " | ", '"']),
  )
  .map(([opening, name]) => opening + name);

describe("the names in a failure's words", () => {
  it.each(TEXTS_WITH_A_NAME)(
    "leaves the same words whatever the name is: %s",
    (_what, _reason, text) => {
      for (const [said, names] of [
        [text, anyName],
        [(name: string) => onAMac(text, name), anyNameOfAMac],
      ] as const) {
        const plain = withoutNames(said("a.mp4"));
        expect(plain).not.toContain("a.mp4");
        expect(plain.trim()).not.toBe("");
        fc.assert(
          fc.property(names, (name) => {
            expect(withoutNames(said(name))).toBe(plain);
          }),
          { numRuns: 200 },
        );
      }
    },
  );

  it("leaves every word that is not a name", () => {
    expect(withoutNames(ENCODER_FAILURE_LOG)).toBe(
      ENCODER_FAILURE_LOG.replace("D:\\Exports\\film.mp4.partial", "D:\\[file].partial"),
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

  const WORKER = "native render failed: worker exited with exit status: 1; stderr: ";

  it("keeps what the system says of a path, which can hold spaces, and only that", () => {
    const missing = "No such file or directory";
    for (const [name, root] of [
      ["C:/My looks/warm, 2.cube", "C:/"],
      ["/Users/mia/My looks/warm: 2.cube", "/"],
    ]) {
      expect(withoutNames(`a.lut: ${name}: ${missing}`)).toBe(
        `[file].lut: ${root}[file].cube: ${missing}`,
      );
      const beside = " | [mp4 @ 0x14f] moov atom not found";
      expect(withoutNames(`${WORKER}a.lut: ${name}: ${missing}${beside}`)).toBe(
        `${WORKER}[file].lut: ${root}[file].cube: ${missing}${beside}`,
      );
    }
    expect(withoutNames('{"from":"/Users/mia/My films/a.mp4","code":28}')).toBe(
      '{"from":"/[file].mp4","code":28}',
    );
  });

  it("leaves nothing of a name that a worker's last words were cut inside", () => {
    expect(
      withoutNames(`${WORKER}[lut3d @ 0x14f] /Users/mia/looks/render failed: no space le...`),
    ).toBe(`${WORKER}[lut3d @ 0x14f] /[path]...`);
    expect(
      withoutNames(
        `${WORKER}...p: no space left on device.cube: No such file or directory | x264 failed`,
      ),
    ).toBe(`${WORKER}...: No such file or directory | x264 failed`);
    expect(withoutNames(`${WORKER}...disk is full, take 2: no space left on dev...`)).toBe(
      `${WORKER}...`,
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
