// What each first picture waited for (firstPicture.ts): whether every millisecond of a wait is given to
// exactly one thing whatever order the news comes in, whether a wait starts only when somebody waits,
// and whether the graphics chip's name comes out as its maker and never as itself.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  chipMaker,
  decoderKind,
  type FirstPicture,
  FirstPictures,
  LATE_AFTER_MS,
  PAGE_WAITS,
  PictureSteps,
  sizeWord,
  WORKER_WAITS,
  type WorkerWait,
} from "./firstPicture";

const WAITS = [...PAGE_WAITS, ...WORKER_WAITS];
const sum = (waits: Partial<Record<string, number>>): number =>
  Object.values(waits).reduce<number>((a, ms) => a + (ms ?? 0), 0);

describe("the wait for a first picture", () => {
  it("is cut into what it was for, each with its own time", () => {
    const pictures = new FirstPictures();
    pictures.add("a", { from: "open" });
    pictures.wanted("a", 1_000);
    pictures.waits("a", "checks", 1_020);
    pictures.waits("a", "look_up", 1_400);
    pictures.waits("a", "copy_turn", 1_430);
    pictures.waits("a", "copy", 3_430);
    pictures.waits("a", "look_up", 63_430);
    pictures.waits("a", "start", 63_450);
    pictures.waits("a", "index", 63_460);
    pictures.waits("a", "first_frame", 63_500);
    pictures.waits("a", "draw", 64_300);
    pictures.knows("a", { file: "mov", copy: true });
    expect(pictures.drawn("a", 64_304)).toEqual({
      ms: 63_304,
      waits: {
        look_up: 70,
        checks: 380,
        copy_turn: 2_000,
        copy: 60_000,
        start: 10,
        index: 40,
        first_frame: 800,
        draw: 4,
      },
      from: "open",
      file: "mov",
      copy: true,
    });
  });

  it("begins when somebody waits for it, and what it waits for is known by then", () => {
    const pictures = new FirstPictures();
    pictures.add("later", {});
    pictures.waits("later", "copy", 100); // a clip further on: its copy is made while others are watched
    pictures.wanted("later", 50_000);
    expect(pictures.drawn("later", 51_000)).toEqual({ ms: 1_000, waits: { copy: 1_000 } });
  });

  it("begins again at zero after the playhead went elsewhere before it came", () => {
    const pictures = new FirstPictures();
    pictures.add("a", {});
    pictures.wanted("a", 0);
    pictures.waits("a", "copy", 0);
    pictures.left("a");
    pictures.waits("a", "start", 8_000);
    pictures.wanted("a", 9_000);
    expect(pictures.drawn("a", 9_500)).toEqual({ ms: 500, waits: { start: 500 } });
  });

  it("adds up to the whole wait, in whole milliseconds, whatever comes in whatever order", () => {
    const event = fc.record({
      what: fc.constantFrom("waits", "wanted", "left", "drawn", "late"),
      source: fc.constantFrom("a", "b", "c", "never added"),
      on: fc.constantFrom(...WAITS),
      // The clocks of the page and of its worker can differ: time may also step back a little.
      after: fc.double({ min: -5, max: 700_000, noNaN: true }),
    });
    fc.assert(
      fc.property(fc.array(event, { maxLength: 60 }), (events) => {
        const pictures = new FirstPictures();
        for (const one of ["a", "b", "c"]) pictures.add(one, {});
        const drawn: string[] = [];
        let at = 1_798_000_000_000.25;
        const times = [at];
        for (const { what, source, on, after } of events) {
          times.push((at += after));
          let told: Array<FirstPicture | null> = [];
          if (what === "waits") pictures.waits(source, on, at);
          else if (what === "wanted") pictures.wanted(source, at);
          else if (what === "left") pictures.left(source);
          else if (what === "late") told = pictures.late(at);
          else if ((told = [pictures.drawn(source, at)])[0]) drawn.push(source);
          for (const picture of told) {
            if (!picture) continue;
            const { ms, waits } = picture;
            expect(sum(waits)).toBe(ms);
            expect(ms).toBeLessThanOrEqual(Math.max(...times) - Math.min(...times) + 1);
            for (const one of [ms, ...Object.values(waits)])
              expect(Number.isInteger(one) && one >= 0, `${one} ms`).toBe(true);
          }
        }
        expect(drawn, "a first picture is told once").toEqual([...new Set(drawn)]);
        expect(drawn).not.toContain("never added");
      }),
    );
  });
  it("is told of while it goes on: after ten seconds, a minute, ten minutes and an hour", () => {
    const pictures = new FirstPictures();
    pictures.add("a", {});
    expect(pictures.nextLate()).toBeNull();
    pictures.wanted("a", 500);
    pictures.waits("a", "copy", 700);
    const told: number[] = [];
    for (let next = pictures.nextLate(); next !== null; next = pictures.nextLate()) {
      expect(pictures.late(next - 1)).toEqual([]);
      const [late, ...more] = pictures.late(next);
      expect(more).toEqual([]);
      expect(late).toEqual({
        ms: next - 500,
        on: "copy",
        waits: { look_up: 200, copy: next - 700 },
      });
      told.push(late.ms);
    }
    expect(told).toEqual([...LATE_AFTER_MS]);
    expect(pictures.drawn("a", 9_000_500)?.ms).toBe(9_000_000);
  });

  it("is told of once when the PC slept through several of those", () => {
    const pictures = new FirstPictures();
    pictures.add("a", {});
    pictures.wanted("a", 0);
    expect(pictures.late(700_000).map((p) => p.ms)).toEqual([700_000]);
    expect(pictures.late(700_001)).toEqual([]);
    expect(pictures.nextLate()).toBe(3_600_000);
  });
});

describe("what the worker says of a picture under way", () => {
  const steps: Array<"address" | WorkerWait> = ["address", ...WORKER_WAITS];

  it("is each step further once, and never one behind", () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom(...steps), { maxLength: 40 }), (seen) => {
        const places: number[] = [];
        const picture = new PictureSteps((_source, step) =>
          places.push((steps as string[]).indexOf(step)),
        );
        for (const step of seen) picture.reached("a", step);
        expect(places).toEqual([...new Set(places)].sort((a, b) => a - b));
        // The furthest one is always said: it is what the picture waits for.
        const furthest = Math.max(...seen.map((step) => steps.indexOf(step)));
        expect(places.at(-1) ?? -Infinity).toBe(furthest);
      }),
    );
  });

  it("ends when the playhead leaves, and begins again when it comes back or the address changes", () => {
    const said: string[] = [];
    const picture = new PictureSteps((source, step) => said.push(`${source} ${step}`));
    picture.reached("a", "first_frame");
    picture.reached("b", "read");
    picture.only(new Set(["b"]));
    picture.only(new Set(["b"]));
    picture.reached("a", "read");
    picture.again("b");
    picture.reached("b", "index");
    expect(said).toEqual(["a first_frame", "b read", "a left", "a read", "b index"]);
  });

  // After a seek the decoder can have to begin again, and then the file is read again first.
  it("is how far the decoder's run has got, whatever the run before it had come to", () => {
    const way = fc.array(fc.tuple(fc.constantFrom(...WORKER_WAITS), fc.boolean()), {
      minLength: 1,
      maxLength: 40,
    });
    fc.assert(
      fc.property(way, (seen) => {
        const said: string[] = [];
        const picture = new PictureSteps((_source, step) => said.push(step));
        let [run, furthest] = [1, 0];
        for (const [step, anew] of seen) {
          if (anew) [run, furthest] = [run + 1, 0];
          furthest = Math.max(furthest, WORKER_WAITS.indexOf(step));
          picture.reached("a", step, run);
          expect(said.at(-1)).toBe(WORKER_WAITS[furthest]);
        }
        expect(
          said.filter((step, i) => step === said[i - 1]),
          "said twice running",
        ).toEqual([]);
      }),
    );
  });
});

describe("what is told of the PC and the file", () => {
  // As WebGL names them: Chrome on Windows (through ANGLE), Safari, and Mesa on Linux.
  it.each([
    [
      "ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)",
      "intel",
    ],
    ["Mesa Intel(R) UHD Graphics 620 (KBL GT2)", "intel"],
    ["ANGLE (AMD, AMD Radeon 780M Graphics (0x000015BF) Direct3D11 vs_5_0 ps_5_0, D3D11)", "amd"],
    ["AMD Radeon RX 6600 (radeonsi, navi23, LLVM 15.0.7, DRM 3.49, 6.1.0-13-amd64)", "amd"],
    [
      "ANGLE (NVIDIA, NVIDIA GeForce RTX 3060 (0x00002503) Direct3D11 vs_5_0 ps_5_0, D3D11)",
      "nvidia",
    ],
    ["NVIDIA GeForce GTX 1050/PCIe/SSE2", "nvidia"],
    ["ANGLE (Qualcomm, Qualcomm(R) Adreno(TM) X1-85 GPU (0x36334330) Direct3D11)", "qualcomm"],
    ["Apple GPU", "apple"],
    ["ANGLE (Microsoft, Microsoft Basic Render Driver (0x0000008C) Direct3D11, D3D11)", "software"],
    ["ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)", "software"],
    ["llvmpipe (LLVM 15.0.7, 256 bits)", "software"],
    ["SVGA3D; build: RELEASE;", "other"],
    ["", "unknown"],
  ])("the maker of %s is %s", (name, maker) => expect(chipMaker(name)).toBe(maker));

  it("whatever a chip is called, the answer is one of these words", () => {
    const words = ["amd", "nvidia", "intel", "apple", "qualcomm", "software", "other", "unknown"];
    fc.assert(
      fc.property(fc.string(), (name) => {
        expect(words).toContain(chipMaker(name));
      }),
    );
  });

  it("a decoder is told by how its pictures are stored, and only where that says something", () => {
    expect(decoderKind("NV12", true)).toBe("hardware");
    expect(decoderKind(null, true)).toBe("hardware");
    expect(decoderKind("I420", true)).toBe("software");
    expect(decoderKind(undefined, true)).toBe("unknown");
    for (const format of ["NV12", "I420", null]) expect(decoderKind(format, false)).toBe("unknown");
  });

  it("a picture's size is one word, the same for a tall one as for a wide one", () => {
    const sizes: Array<[number, number, string]> = [
      [640, 360, "720p"],
      [1280, 720, "720p"],
      [1920, 1080, "1080p"],
      [2560, 1440, "1440p"],
      [3840, 2160, "4k"],
      [4096, 2160, "4k"],
      [7680, 4320, "bigger"],
    ];
    for (const [w, h, word] of sizes)
      expect([sizeWord(w, h), sizeWord(h, w)]).toEqual([word, word]);
  });
});
