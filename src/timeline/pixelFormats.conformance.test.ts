// What pixFmtHasAlpha says about a picture's transparency, held to what ffmpeg itself says about every pixel format it
// knows (the ffprobe the app ships, read into __fixtures__/pixelFormats.ffprobe.json). "No alpha" is the answer that
// costs a person something when it is wrong: the export then takes the opaque fast path (leanZoom.ts), and a see-through
// overlay (a PNG logo, a ProRes 4444 or WebM title) is drawn over black. "Alpha" and "unknown" only keep the careful path.
import fc from "fast-check";
import { beforeAll, describe, expect, it, vi } from "vitest";

import facts from "./__fixtures__/pixelFormats.ffprobe.json";

type Row = [name: string, alpha: boolean, palette: boolean, hwaccel: boolean];
const ROWS = facts.formats as Row[];
const ALPHA = new Map(ROWS.map(([name, alpha]) => [name, alpha]));

// The first load of these modules is the slow one (they are transformed then): done once here, so that a test's own
// fresh load only runs them again, well inside a test's time on a busy machine.
beforeAll(async () => {
  await Promise.all([import("./pixelFormats")]);
}, 120_000);

/** The function, from a fresh load of its file. Its two pattern tables are built when the file loads, and the mutation
 *  run only sees a test read load-time code when the test itself did the loading. */
async function load(): Promise<(pixFmt: unknown) => boolean | null> {
  vi.resetModules();
  return (await import("./pixelFormats")).pixFmtHasAlpha;
}

describe("pixFmtHasAlpha, against every pixel format the shipped ffmpeg knows", () => {
  it("reads ffmpeg's own list, of its real size", () => {
    expect(facts.columns).toEqual(["name", "alpha", "palette", "hwaccel"]);
    expect(ROWS.length).toBeGreaterThan(200);
    expect(ROWS.filter(([, alpha]) => alpha).length).toBeGreaterThan(40);
  });

  it("never calls a format opaque when ffmpeg says it carries alpha, nor the reverse", async () => {
    const hasAlpha = await load();
    const wrong = ROWS.flatMap(([name, alpha]) => {
      const said = hasAlpha(name);
      return said === null || said === alpha
        ? []
        : [`${name}: ffmpeg says ${alpha}, the table ${said}`];
    });
    expect(wrong).toEqual([]);
  });

  // What a camera, a phone, a screen recorder, a still picture or an editor's transparent export arrives in: each gets a
  // sure answer, so an opaque clip can take the fast path and a see-through one never does.
  it.each([
    "yuv420p",
    "yuvj420p",
    "yuv422p",
    "yuvj422p",
    "yuv444p",
    "yuvj444p",
    "yuv420p10le",
    "yuv422p10le",
    "yuv444p10le",
    "yuv420p12le",
    "yuv444p16le",
    "nv12",
    "nv21",
    "p010le",
    "gray",
    "gray16be",
    "rgb24",
    "bgr24",
    "rgb48le",
    "bgr48be",
    "rgb0",
    "bgr0",
    "0rgb",
    "0bgr",
    "gbrp",
    "gbrp10le",
    "gbrp16be",
    "uyvy422",
    "yuyv422",
    "yvyu422",
    "yuva420p",
    "yuva422p10le",
    "yuva444p",
    "yuva444p10le",
    "yuva444p16be",
    "ya8",
    "ya16le",
    "gbrap",
    "gbrap10le",
    "gbrap16be",
    "rgba",
    "bgra",
    "argb",
    "abgr",
    "rgba64le",
    "bgra64be",
    "ayuv64le",
    "ayuv",
  ])("knows %s, and says what ffmpeg says of it", async (name) => {
    const hasAlpha = await load();
    expect(ALPHA.has(name), `${name} is a format the shipped ffmpeg knows`).toBe(true);
    expect(hasAlpha(name)).toBe(ALPHA.get(name));
  });

  // A palette (pal8: GIFs, some PNGs) may or may not hold a transparent entry, and a hardware frame is not a picture
  // format at all: neither is a sure "opaque".
  it("never calls a palette or a hardware format opaque", async () => {
    const hasAlpha = await load();
    const sure = ROWS.filter(([, , palette, hwaccel]) => palette || hwaccel)
      .map(([name]) => name)
      .filter((name) => hasAlpha(name) === false);
    expect(sure).toEqual([]);
    expect(hasAlpha("pal8")).toBeNull();
  });

  // ffmpeg adds formats with each release; one whose name only starts or ends like a known one is not that one.
  it("answers only for a name it knows whole: a known name with anything around it is unknown", async () => {
    const hasAlpha = await load();
    const known = ROWS.map(([name]) => name).filter((name) => hasAlpha(name) !== null);
    expect(known.length).toBeGreaterThan(40);
    fc.assert(
      fc.property(
        fc.constantFrom(...known),
        fc.stringMatching(/^[a-z0-9]{1,4}$/),
        fc.boolean(),
        (name, extra, before) => {
          const written = before ? `${extra}-${name}` : `${name}-${extra}`;
          expect(hasAlpha(written), written).toBeNull();
        },
      ),
    );
  });

  it("takes only a string: a value of another kind names no format", async () => {
    const hasAlpha = await load();
    for (const odd of [
      undefined,
      null,
      420,
      true,
      ["rgba"],
      { toString: () => "rgba" },
      ["yuv420p"],
    ])
      expect(hasAlpha(odd), JSON.stringify(odd)).toBeNull();
  });
});
