// Everything the preview holds is counted here before it is there. Counting too little is the memory that grew with each photo,
// each word of a caption and each layer; throwing out too much is a black layer. The fake renderer is the GPU: what it holds, in
// the middle of a call too, is compared with the budget and with what the account says, after any order of calls.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { Orientation } from "./orientation";
import { textureBytes, type Size } from "./previewBudget";
import { PreviewMemory, type TextureKind, type Want } from "./previewMemory";
import type { PreviewRenderer } from "./renderer";

/** Room for 400 pixels: 200 of pictures off the canvas, 25 of captions, and 25 for the canvas and the decoders alone. */
const BUDGET = 1600;
const px = (pixels: number): number => pixels * 4;
const picture = (w: number, h = 1): ImageBitmap =>
  ({ width: w, height: h }) as unknown as ImageBitmap;

const none: ReadonlyMap<string, Size> = new Map();
/** These are on the canvas, as large as they come. */
const on = (...keys: string[]): Map<string, Size> =>
  new Map(keys.map((key) => [key, { w: 1000, h: 1000 }]));

function gpu() {
  const textures = new Map<string, Size>();
  const dropped: string[] = [];
  const hooks = { copy: (_key: string, _size: Size): void => {} };
  const renderer = {
    setTexture: (key: string, { width, height }: ImageBitmap) =>
      textures.set(key, { w: width, h: height }),
    shrinkTexture: (key: string, size: Size) => {
      hooks.copy(key, size);
      textures.set(key, size);
      return true;
    },
    dropTextures: (match: (key: string) => boolean) => {
      for (const key of [...textures.keys()]) if (match(key)) textures.delete(key);
    },
  } as unknown as PreviewRenderer;
  const memory = new PreviewMemory(
    () => renderer,
    BUDGET,
    (key) => dropped.push(key),
  );
  return { memory, textures, dropped, hooks };
}

describe("what the preview holds", () => {
  it("photos off the canvas go when they fill half of the budget, the one seen longest ago first", () => {
    const { memory, textures, dropped } = gpu();
    for (const key of ["a", "b", "c", "d"]) {
      memory.look(on(key), new Set());
      memory.put(key, picture(75), "picture");
    }
    memory.look(on("b"), new Set());
    memory.look(on("e"), new Set());
    expect(dropped).toEqual(["a", "c"]);
    expect([...textures.keys()].sort()).toEqual(["b", "d"]);
  });

  it("a caption goes before a photo, what comes up after both, and the nearest of it last", () => {
    const { memory, dropped } = gpu();
    for (const key of ["near", "far", "photo"]) memory.put(key, picture(50), "picture");
    memory.put("word", picture(10), "caption");
    memory.look(none, new Set(["near", "far"]));
    const decoder = {};
    for (const [pixels, gone] of [
      [250, ["word"]],
      [290, ["word", "photo"]],
      [310, ["word", "photo", "far"]],
      [360, ["word", "photo", "far", "near"]],
    ] as const) {
      expect(memory.claim(decoder, { bytes: px(pixels) }, "decoder")).toBe(true);
      expect(dropped).toEqual(gone);
    }
  });

  it("makes room for a decoder from what is not on the canvas, or drops nothing and says no", () => {
    const { memory, dropped } = gpu();
    memory.look(on("seen"), new Set());
    memory.put("seen", picture(150), "picture");
    memory.put("away", picture(100), "picture");
    expect(memory.claim({}, { bytes: px(251) }, "decoder")).toBe(false);
    expect(dropped).toEqual([]);
    expect(memory.claim({}, { bytes: px(250) }, "decoder")).toBe(true);
    expect(dropped).toEqual(["away"]);
  });

  it("then makes what is on the canvas smaller, no further than it is drawn, if the copy fits beside it", () => {
    const { memory, textures } = gpu();
    memory.look(new Map([...on("wall"), ["photo", { w: 3, h: 4 }]]), new Set());
    memory.put("photo", picture(16, 16), "picture");
    memory.put("wall", picture(130), "picture");
    expect(memory.claim({}, { bytes: px(100) }, "decoder")).toBe(false); // 386 are held, the copy takes 16
    expect(textures.get("photo")).toEqual({ w: 16, h: 16 });
    memory.drop((key) => key === "wall");
    expect(memory.claim({}, { bytes: px(300) }, "decoder")).toBe(true);
    expect(textures.get("photo")).toEqual({ w: 4, h: 4 });
    expect(memory.timesOf("photo")).toBe(4);
  });

  it("a picture that comes up takes the room of one that does not, never that of another one that does", () => {
    const { memory, dropped } = gpu();
    memory.look(on("seen"), new Set(["next"]));
    memory.put("seen", picture(50), "picture");
    memory.put("next", picture(75), "picture");
    memory.put("away", picture(100), "picture");
    const more = (pixels: number, want: Want): boolean =>
      memory.claim({}, { bytes: 0, key: "new", texture: px(pixels) }, want);
    expect(more(126, "soon")).toBe(false);
    expect(more(125, "spare")).toBe(false);
    expect(dropped).toEqual([]);
    expect(more(125, "soon")).toBe(true);
    expect(dropped).toEqual(["away"]);
  });

  it("counts a closed decoder until its memory is back", () => {
    const { memory } = gpu();
    const [first, second] = [{}, {}];
    expect(memory.claim(first, { bytes: px(300) }, "decoder")).toBe(true);
    memory.release(first, 3);
    const answers = [0, 1, 2, 3].map((turn) => {
      if (turn) memory.turn();
      return memory.claim(second, { bytes: px(300) }, "decoder");
    });
    expect(answers).toEqual([false, false, false, true]);
  });

  it("what the canvas waits for holds the rest up, but not for ever, and not once nobody asks for it", () => {
    const { memory } = gpu();
    const photo = {};
    memory.claim({}, { bytes: px(390) }, "decoder");
    const ask = (): boolean =>
      memory.claim(photo, { bytes: 0, key: "photo", texture: px(100) }, "canvas");
    let turns = 0;
    for (; turns < 1000; turns += 1) {
      expect(ask()).toBe(false);
      if (!memory.short) break;
      memory.turn();
    }
    expect(turns).toBeGreaterThan(30); // a closed decoder's memory takes that long
    expect(turns).toBeLessThan(200);
    for (let n = 0; n < 3; n += 1) memory.turn();
    ask();
    expect(memory.short).toBe(true);
    for (let n = 0; n < 3; n += 1) memory.turn();
    expect(memory.short).toBe(false);
  });

  it("the words of a caption do not change what the decoders may have", () => {
    const { memory } = gpu();
    const own = new Set(["video"]);
    memory.look(on("video", "photo", "word"), new Set());
    memory.put("photo", picture(60), "picture");
    const { fair } = memory.roomBeside(own);
    const word = {};
    memory.claim(word, { bytes: px(10), key: "word", texture: px(10) }, "canvas");
    expect(memory.roomBeside(own).fair).toBe(fair);
    memory.put("word", picture(10), "caption");
    memory.release(word);
    expect(memory.roomBeside(own).fair).toBe(fair);
  });

  it("after any calls: never over the budget, nothing on the canvas gone or too coarse, and a refusal changes nothing", () => {
    const key = fc.constantFrom("a", "b", "c", "d", "e", "f");
    const side = fc.constantFrom(1, 2, 4, 8, 16);
    const size = fc.record({ w: side, h: side });
    const owner = fc.nat(3);
    const step = fc.oneof(
      fc.record({
        put: key,
        size,
        turned: fc.boolean(),
        kind: fc.constantFrom<TextureKind>("caption", "picture"),
      }),
      fc.record({
        look: fc.uniqueArray(fc.tuple(key, size), { maxLength: 4, selector: ([one]) => one }),
        soon: fc.uniqueArray(key, { maxLength: 3 }),
      }),
      fc.record({
        claim: owner,
        bytes: fc.integer({ min: 0, max: 1200 }),
        fills: fc.option(fc.record({ key, size }), { nil: undefined }),
        want: fc.constantFrom<Want>("canvas", "decoder", "soon", "spare"),
      }),
      fc.record({ release: owner, turns: fc.nat(3) }),
      fc.record({ drop: key }),
      fc.record({ turn: fc.constant(true) }),
    );
    fc.assert(
      fc.property(fc.array(step, { maxLength: 60 }), (steps) => {
        const { memory, textures, dropped, hooks } = gpu();
        const owners = [{}, {}, {}, {}];
        const promised = new Map<number, { bytes: number; key?: string; texture: number }>();
        let closing: Array<{ bytes: number; turns: number }> = [];
        let canvas: ReadonlyMap<string, Size> = none;
        const turned = new Map<string, boolean>();
        const sum = (): number => {
          const each = new Map([...textures].map(([one, held]) => [one, textureBytes(held)]));
          let all = 0;
          for (const { bytes, key: filled, texture } of promised.values()) {
            all += bytes;
            if (filled) each.set(filled, Math.max(each.get(filled) ?? 0, texture));
          }
          for (const { bytes } of closing) all += bytes;
          for (const bytes of each.values()) all += bytes;
          return all;
        };
        hooks.copy = (one, copy) => {
          expect(sum() + textureBytes(copy)).toBeLessThanOrEqual(BUDGET);
          const shown = (held: Size): Size =>
            turned.get(one) ? { w: held.h, h: held.w } : { w: held.w, h: held.h };
          const [had, has, seen] = [shown(textures.get(one)!), shown(copy), canvas.get(one)!];
          expect(has.w).toBeGreaterThanOrEqual(Math.min(had.w, seen.w));
          expect(has.h).toBeGreaterThanOrEqual(Math.min(had.h, seen.h));
        };
        for (const one of steps) {
          const before = new Map(textures);
          const told = dropped.length;
          let changes = true;
          if ("put" in one) {
            const stored: Orientation = { m: [1, 0, 0, 1], swap: one.turned };
            const { w, h } = one.size;
            changes = memory.put(one.put, picture(w, h), one.kind, stored);
            if (changes) {
              turned.set(one.put, one.turned);
              expect(textures.get(one.put)).toEqual(one.size);
            }
          } else if ("look" in one) memory.look((canvas = new Map(one.look)), new Set(one.soon));
          else if ("claim" in one) {
            const texture = one.fills ? textureBytes(one.fills.size) : 0;
            const weight = { bytes: one.bytes, key: one.fills?.key, texture };
            changes = memory.claim(owners[one.claim], weight, one.want);
            if (changes) {
              promised.set(one.claim, weight);
              if (one.want === "soon" || one.want === "spare")
                expect(sum()).toBeLessThanOrEqual((BUDGET * 15) / 16);
            }
          } else if ("release" in one) {
            memory.release(owners[one.release], one.turns);
            const had = promised.get(one.release);
            if (had && one.turns) closing.push({ bytes: had.bytes, turns: one.turns });
            promised.delete(one.release);
          } else if ("drop" in one) {
            memory.drop((held) => held === one.drop);
            before.delete(one.drop);
          } else {
            memory.turn();
            closing = closing.map((c) => ({ ...c, turns: c.turns - 1 })).filter((c) => c.turns > 0);
          }
          expect(sum()).toBeLessThanOrEqual(BUDGET);
          expect(memory.bytes).toBe(sum());
          if (!changes) expect([...textures].sort()).toEqual([...before].sort());
          // Whoever put a texture hears of it, exactly once, when the account itself takes it away.
          const gone = [...before.keys()].filter((held) => !textures.has(held));
          expect(dropped.slice(told).sort()).toEqual(gone.sort());
          for (const held of gone) expect(canvas.has(held)).toBe(false);
          for (const held of ["a", "b", "c", "d", "e", "f"])
            expect(memory.has(held)).toBe(textures.has(held));
        }
      }),
      { numRuns: 500 },
    );
  });
});
