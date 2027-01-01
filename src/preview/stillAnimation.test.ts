// An animated still (a GIF or an animated WebP) in the preview: its frames arrive as one file of PNGs and are decoded a
// few ahead of the playhead, each into its own texture. The browser parts (fetch, createImageBitmap, the WebGL renderer)
// are faked; what is checked is what the person sees: the picture moves, a frame not decoded yet never blanks the
// clip, what it holds stays bounded without ever dropping the frame on screen, a damaged pack stays still instead of
// showing frames at the wrong times, and a closed still uploads nothing more.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { StillTiming } from "../media/stillFrames";
import { frameIn, framePack } from "../test/previewStage";
import { textureBytes, type Size } from "./previewBudget";
import { PreviewMemory } from "./previewMemory";
import type { PreviewRenderer } from "./renderer";
import { AnimatedStill } from "./stillAnimation";

const FPS = 30;
/** Eight frames, a tenth of a second each, looping: at 30 fps a frame lasts three project frames. */
const TIMING: StillTiming = {
  den: 100,
  pts: [0, 10, 20, 30, 40, 50, 60, 70],
  period: 80,
  passes: Infinity,
};
const CLIP = { len: 240, speed: 1 };
const SIZE: Size = { w: 320, h: 240 };

interface Bitmap {
  frame: number;
  width: number;
  height: number;
  close: () => void;
}

/** The pictures decoded and not closed yet. */
const bitmaps = new Set<Bitmap>();
/** While set, every decode waits here until the test releases it. */
let held: Array<() => void> | null = null;
let decodes = 0;
beforeEach(() => {
  bitmaps.clear();
  held = null;
  decodes = 0;
  vi.stubGlobal("createImageBitmap", async (blob: Blob): Promise<Bitmap> => {
    decodes += 1;
    const { w, h, n } = await frameIn(blob);
    if (held) await new Promise<void>((resolve) => held!.push(resolve));
    const bitmap = { frame: n, width: w, height: h, close: () => void bitmaps.delete(bitmap) };
    bitmaps.add(bitmap);
    return bitmap;
  });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
});
afterEach(() => vi.unstubAllGlobals());

/** Everything the still has started settles (the fetch, decodes, uploads). */
const settle = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};
/** Let the decodes in flight reach the decoder, then let them all finish. */
async function release(): Promise<number> {
  await settle();
  const waiting = held?.splice(0) ?? [];
  held = null;
  for (const go of waiting) go();
  await settle();
  return waiting.length;
}

/** A still of `frames` frames whose file answers with `status`, in a preview with room for `budget` frames. */
async function still({ frames = TIMING.pts.length, status = 200, budget = Infinity } = {}) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(framePack(frames, SIZE), { status })),
  );
  /** The textures on the GPU, by key: which frame each holds. */
  const textures = new Map<string, number>();
  const gpu = { broken: false, most: 0 };
  const renderer = {
    setTexture: (key: string, { frame }: Bitmap) => {
      if (gpu.broken) throw new Error("the graphics driver is gone");
      textures.set(key, frame);
      gpu.most = Math.max(gpu.most, textures.size + bitmaps.size);
    },
    dropTextures: (drop: (key: string) => boolean) => {
      for (const key of [...textures.keys()]) if (drop(key)) textures.delete(key);
    },
  } as unknown as PreviewRenderer;
  const memory = new PreviewMemory(
    () => renderer,
    budget * textureBytes(SIZE),
    () => {},
  );
  const changed = vi.fn();
  const s = new AnimatedStill("gif.gif", "asset://frames.pack", TIMING, memory, changed);
  await settle();
  /** One turn of the draw loop with the clip at its project frame `k`. The frame it draws: null for the original picture, -1 for
   *  a texture that is gone. */
  const drawn = (k: number): number | null => {
    memory.turn();
    const key = s.keyFor(FPS, { k, ...CLIP });
    const onCanvas = [key, s.wantedKey()].filter((one) => one !== null);
    memory.look(new Map(onCanvas.map((one) => [one, SIZE])), new Set(s.ahead()));
    s.decode();
    return key === null ? null : (textures.get(key) ?? -1);
  };
  /** Draw `k` until its own frame is up, as playback does frame after frame. */
  const warm = async (k: number): Promise<number | null> => {
    for (let i = 0; i < 5; i++) {
      drawn(k);
      await settle();
    }
    return drawn(k);
  };
  return { s, memory, textures, gpu, changed, drawn, warm };
}

describe("an animated still in the preview", () => {
  it("moves: two points of its clip draw two different frames of it", async () => {
    const { drawn, warm, changed } = await still();
    expect(changed).toHaveBeenCalled(); // the frames arrived
    expect(drawn(0)).toBeNull(); // nothing on the GPU yet: the original picture stands in
    expect(await warm(0)).toBe(0);
    expect(await warm(6)).toBe(2);
    expect(await warm(24)).toBe(0); // a pass is 24 project frames: the loop comes round
  });

  it("a frame taken off the GPU for want of room is decoded again, with the original picture in its place until then", async () => {
    const { memory, drawn, warm } = await still();
    expect(await warm(0)).toBe(0);
    memory.drop(() => true);
    expect(drawn(0)).toBeNull();
    expect(await warm(0)).toBe(0);
    expect(await warm(6)).toBe(2);
  });

  it("never blanks a frame that is not decoded yet: the frame last drawn stands in", async () => {
    const { drawn, warm } = await still();
    expect(await warm(0)).toBe(0);
    held = [];
    expect(drawn(15)).toBe(0); // far ahead of what was decoded
    await settle();
    expect(drawn(15)).toBe(0); // still decoding
    expect(await release()).toBeGreaterThan(0);
    expect(drawn(15)).toBe(5);
  });

  it("holds no more than there is room for while the clip plays, with what is drawn always on the GPU", async () => {
    const { drawn, gpu } = await still({ budget: 5 });
    const seen = new Set<number | null>();
    for (let k = 0; k < 48; k++) {
      const frame = drawn(k);
      seen.add(frame);
      expect(frame, `at ${k}`).not.toBe(-1); // what is drawn is on the GPU
      await settle();
    }
    expect(seen.size).toBeGreaterThanOrEqual(8); // it moved
    expect(gpu.most).toBeGreaterThan(1);
    expect(gpu.most).toBeLessThanOrEqual(5);
  }, 60_000);

  it("a frame that cannot be uploaded is tried a few times, and leaves neither its picture nor its room behind", async () => {
    const { memory, drawn, warm, gpu } = await still();
    gpu.broken = true;
    for (let n = 0; n < 4; n += 1) expect(await warm(0)).toBeNull();
    expect(decodes).toBeLessThanOrEqual(4 * 3); // the one shown and three ahead of it
    expect(bitmaps.size).toBe(0);
    expect(memory.bytes).toBe(0);
    gpu.broken = false;
    expect(await warm(15)).toBe(5); // the others still show
    expect(drawn(15)).toBe(5);
  });

  it("stays unmoving, rather than show frames at the wrong times, when the pack does not match its index", async () => {
    const { drawn, textures } = await still({ frames: TIMING.pts.length - 1 });
    for (const k of [0, 6, 12]) expect(drawn(k)).toBeNull();
    await settle();
    expect(textures.size).toBe(0);
    expect(console.warn).toHaveBeenCalledWith(
      expect.stringContaining("stays unmoving"),
      expect.any(Error),
    );
  });

  // Even when the answer carries a whole pack: frames that came with an error are not trusted.
  it("stays unmoving when its frames cannot be fetched", async () => {
    const { drawn, textures } = await still({ status: 404 });
    expect(drawn(6)).toBeNull();
    await settle();
    expect(textures.size).toBe(0);
  });

  it("frees its textures when closed, and uploads nothing from a decode that finishes after", async () => {
    const { s, memory, drawn, warm, textures } = await still();
    await warm(0);
    expect(textures.size).toBeGreaterThan(0);
    held = [];
    drawn(12); // starts decodes that will finish after the close
    await settle();
    s.close();
    expect(textures.size).toBe(0);
    expect(await release()).toBeGreaterThan(0);
    expect(textures.size).toBe(0);
    expect(bitmaps.size).toBe(0);
    expect(memory.bytes).toBe(0);
  });
});
