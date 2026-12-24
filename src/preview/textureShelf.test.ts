// Every texture of the preview goes through one shelf, which takes them off the GPU again. Dropping too little is the memory that
// grew with each photo and each word of a caption; dropping too much is a black layer. The fake renderer here is the GPU: what
// it holds is compared with what the shelf says, after any order of calls.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import type { PreviewRenderer } from "./renderer";
import { TextureShelf, type TextureKind } from "./textureShelf";

const BUDGET = 1600;
/** A picture whose texture weighs `bytes`. */
const picture = (bytes: number): ImageBitmap =>
  ({ width: bytes / 4, height: 1 }) as unknown as ImageBitmap;

function gpu(budget = BUDGET) {
  const textures = new Map<string, number>();
  const dropped: string[] = [];
  let decoders = 0;
  const renderer = {
    setTexture: (key: string, image: ImageBitmap) => textures.set(key, image.width * 4),
    dropTextures: (match: (key: string) => boolean) => {
      for (const key of [...textures.keys()]) if (match(key)) textures.delete(key);
    },
  } as unknown as PreviewRenderer;
  const shelf = new TextureShelf(
    () => renderer,
    budget,
    () => decoders,
    (key) => dropped.push(key),
  );
  return {
    shelf,
    textures,
    dropped,
    decode: (bytes: number) => (decoders = bytes),
    held: () => [...textures.values()].reduce((sum, bytes) => sum + bytes, 0),
  };
}

const none: ReadonlySet<string> = new Set();

describe("the preview's textures", () => {
  it("photos off the canvas go when they fill half of the budget, the one seen longest ago first", () => {
    const { shelf, textures, dropped } = gpu();
    for (const key of ["a", "b", "c", "d", "e"]) {
      shelf.look(new Set([key]), none);
      shelf.put(key, picture(300), "picture");
    }
    shelf.look(new Set(["b"]), none);
    expect([...textures.keys()].sort()).toEqual(["b", "d", "e"]);
    expect(dropped).toEqual(["a", "c"]);
  });

  it("captions go before photos, and what comes up next goes last", () => {
    const { shelf, dropped, decode } = gpu();
    shelf.put("next", picture(200), "picture");
    shelf.put("word", picture(100), "caption");
    shelf.put("photo", picture(200), "picture");
    shelf.look(none, new Set(["next"]));
    decode(1100);
    shelf.look(none, new Set(["next"]));
    expect(dropped).toEqual(["word"]);
    decode(1300);
    shelf.look(none, new Set(["next"]));
    expect(dropped).toEqual(["word", "photo"]);
  });

  it("makes room for a decoder from what is not on the canvas, or drops nothing and says no", () => {
    const { shelf, dropped } = gpu();
    shelf.look(new Set(["seen"]), none);
    shelf.put("seen", picture(600), "picture");
    shelf.put("away", picture(400), "picture");
    expect(shelf.makeRoom(1001)).toBe(false);
    expect(dropped).toEqual([]);
    expect(shelf.makeRoom(1000)).toBe(true);
    expect(dropped).toEqual(["away"]);
  });

  it("has room for a picture that comes up where one that does not lies, but not where another one lies that does", () => {
    const { shelf } = gpu();
    shelf.look(new Set(["seen"]), new Set(["next"]));
    shelf.put("seen", picture(400), "picture");
    shelf.put("next", picture(300), "picture");
    shelf.put("away", picture(400), "picture");
    shelf.put("word", picture(100), "caption");
    expect(shelf.hasRoomFor(200)).toBe(false);
    expect(shelf.hasRoomFor(500, true)).toBe(true); // half of the budget, less the one that comes up already
    expect(shelf.hasRoomFor(504, true)).toBe(false);
  });

  it("after any calls: nothing on the canvas is gone, and what is over the budget is on the canvas", () => {
    const key = fc.constantFrom("a", "b", "c", "d", "e", "f", "g");
    const keys = fc.uniqueArray(key, { maxLength: 4 });
    const step = fc.oneof(
      fc.record({
        put: key,
        bytes: fc.integer({ min: 1, max: 200 }).map((n) => n * 4),
        kind: fc.constantFrom<TextureKind>("caption", "picture"),
      }),
      fc.record({ look: keys, soon: keys }),
      fc.record({ decoders: fc.integer({ min: 0, max: 2000 }) }),
      fc.record({ drop: key }),
      fc.record({ room: fc.integer({ min: 0, max: 2000 }) }),
    );
    fc.assert(
      fc.property(fc.array(step, { maxLength: 60 }), (steps) => {
        const { shelf, textures, dropped, decode, held } = gpu();
        let canvas: ReadonlySet<string> = none;
        let decoders = 0;
        for (const one of steps) {
          const before = new Set(textures.keys());
          const told = dropped.length;
          if ("put" in one) {
            shelf.put(one.put, picture(one.bytes), one.kind);
            expect(textures.get(one.put)).toBe(one.bytes);
          } else if ("look" in one) {
            shelf.look((canvas = new Set(one.look)), new Set(one.soon));
            const off = [...textures.keys()].filter((held) => !canvas.has(held));
            if (held() + decoders > BUDGET) expect(off).toEqual([]);
          } else if ("decoders" in one) decode((decoders = one.decoders));
          else if ("drop" in one) {
            shelf.drop((held) => held === one.drop);
            before.delete(one.drop);
          } else if (shelf.makeRoom(one.room))
            expect(held() + one.room).toBeLessThanOrEqual(BUDGET);
          // Whoever put a texture hears of it, exactly once, when the shelf itself takes it away.
          const gone = [...before].filter((held) => !textures.has(held));
          expect(dropped.slice(told).sort()).toEqual(gone.sort());
          for (const held of gone) expect(canvas.has(held)).toBe(false);
          for (const held of ["a", "b", "c", "d", "e", "f", "g"])
            expect(shelf.has(held)).toBe(textures.has(held));
        }
      }),
    );
  });
});
