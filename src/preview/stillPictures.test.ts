// When the photos of a project are read, and how large they are held. All at once and in full is the 13 GiB of a slideshow; too late
// is a black slide.
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyTimeline, type Clip, type Timeline } from "../timeline/model";
import { loadImage } from "./loader";
import { textureBytes, type Size } from "./previewBudget";
import { PreviewMemory } from "./previewMemory";
import type { PreviewRenderer } from "./renderer";
import { comingUp, StillPictures } from "./stillPictures";

vi.mock("./loader", () => ({ loadImage: vi.fn() }));

afterEach(() => vi.mocked(loadImage).mockReset());

const PHOTO: Size = { w: 40, h: 30 };
const PHOTO_BYTES = textureBytes(PHOTO);

/** Photos whose reads end when the test says so, and a preview with a budget for so many of them. */
function photos(budget = Infinity) {
  const reads: Array<{ url: string; done(): void; fail(): void; closed: boolean }> = [];
  vi.mocked(loadImage).mockImplementation(
    (url, admit = () => 1) =>
      new Promise((resolve, reject) => {
        const read = {
          url,
          closed: false,
          done: () => {
            const times = admit(PHOTO);
            if (times === null) return reject(new Error("no room"));
            const close = () => (read.closed = true);
            const bitmap = {
              url,
              width: PHOTO.w / times,
              height: Math.ceil(PHOTO.h / times),
              close,
            };
            resolve({ bitmap: bitmap as unknown as ImageBitmap, dims: PHOTO });
          },
          fail: () => reject(new Error("broken")),
        };
        reads.push(read);
      }),
  );
  /** What the textures hold: the file, and how wide. */
  const held = new Map<string, { url: string; w: number }>();
  const renderer = {
    setTexture: (key: string, { url, width }: { url: string; width: number }) =>
      held.set(key, { url, w: width }),
    dropTextures: (match: (key: string) => boolean) => {
      for (const key of [...held.keys()]) if (match(key)) held.delete(key);
    },
  } as unknown as PreviewRenderer;
  const memory = new PreviewMemory(
    () => renderer,
    budget * PHOTO_BYTES,
    () => {},
  );
  const read = vi.fn();
  const failed = vi.fn();
  const pictures = new StillPictures(memory, { read, failed });
  return {
    pictures,
    memory,
    held,
    reads,
    read,
    failed,
    asked: () => reads.map(({ url }) => url),
    /** The draw loop turns, with these on the canvas in full and those coming up. */
    turn: (drawn: string[], soon: string[] = []) => {
      memory.turn();
      memory.look(new Map(drawn.map((key) => [key, PHOTO])), new Set(soon));
      pictures.look(drawn, new Set(soon));
    },
    settle: async (...which: number[]) => {
      for (const n of which) reads[n].done();
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

describe("the photos of a project", () => {
  it("are read a few at a time: what is on the canvas, what comes next, then the rest in their order", async () => {
    const { pictures, turn, asked, settle, read } = photos();
    for (const name of ["a", "b", "c", "d", "e"]) pictures.add(name, `${name}.jpg`);
    turn(["d"], ["d", "e"]);
    expect(asked()).toEqual(["d.jpg", "e.jpg", "a.jpg"]);
    await settle(0, 1, 2);
    expect(asked().slice(3)).toEqual(["b.jpg", "c.jpg"]);
    await settle(3, 4);
    expect(read.mock.calls.map(([name, , first]) => [name, first])).toEqual([
      ["d", true],
      ["e", true],
      ["a", true],
      ["b", true],
      ["c", true],
    ]);
  });

  it("tell their size even when there is no room to keep them, and are read again when they come up", async () => {
    // A photo takes two of these while it is read, one as a picture and one as a texture, and then one.
    const { pictures, turn, held, asked, settle, read, reads } = photos(2.7);
    for (const name of ["kept", "a"]) pictures.add(name, `${name}.jpg`);
    turn([]);
    await settle(0);
    await settle(1);
    expect(read).toHaveBeenLastCalledWith("a", PHOTO, true, false);
    expect([...held.keys()]).toEqual(["kept"]);
    expect(reads[1].closed).toBe(true);
    turn([]);
    expect(asked()).toEqual(["kept.jpg", "a.jpg"]);
    turn([], ["a"]);
    await settle(2);
    expect([...held.keys()]).toEqual(["a"]);
    expect(read).toHaveBeenLastCalledWith("a", PHOTO, false, false);
    turn(["a"], ["a"]);
    expect(asked()).toEqual(["kept.jpg", "a.jpg", "a.jpg"]);
  });

  it("one that comes up without room for it is not read on every turn, and is when it is on the canvas", async () => {
    const { pictures, memory, turn, held, asked, settle, read } = photos(3.3);
    memory.claim({}, { bytes: 2 * PHOTO_BYTES }, "decoder");
    pictures.add("a", "a.jpg");
    turn([], ["a"]);
    await settle(0);
    for (let n = 0; n < 5; n += 1) turn([], ["a"]);
    expect(asked()).toEqual(["a.jpg"]); // once, for its size
    expect(read).toHaveBeenCalledExactlyOnceWith("a", PHOTO, true, false);
    expect(held.size).toBe(0);
    turn(["a"], ["a"]);
    await settle(1);
    expect(held.has("a")).toBe(true);
  });

  it("one there is too little room for is held smaller, and in full once there is more", async () => {
    const { pictures, memory, turn, held, asked, settle, read } = photos(3.3);
    const decoder = {};
    memory.claim(decoder, { bytes: 2 * PHOTO_BYTES }, "decoder");
    pictures.add("a", "a.jpg");
    turn(["a"]);
    await settle(0);
    for (let n = 0; n < 5; n += 1) turn(["a"]);
    expect(held.get("a")).toEqual({ url: "a.jpg", w: 10 });
    expect(read).toHaveBeenCalledExactlyOnceWith("a", PHOTO, true, false); // its own size, as the page draws it
    expect(asked()).toEqual(["a.jpg"]);
    memory.release(decoder);
    turn(["a"]);
    await settle(1);
    expect(held.get("a")).toEqual({ url: "a.jpg", w: 40 });
    turn(["a"]);
    expect(asked()).toEqual(["a.jpg", "a.jpg"]);
  });

  it("the poster of a video there was no room for waits until the video is on the canvas", async () => {
    const { pictures, memory, turn, held, asked, settle, failed } = photos(3.3);
    const decoder = {};
    memory.claim(decoder, { bytes: 3 * PHOTO_BYTES }, "decoder");
    pictures.add("video", "poster.jpg", true);
    turn([]);
    await settle(0);
    memory.release(decoder);
    for (let n = 0; n < 5; n += 1) turn([]);
    expect(asked()).toEqual(["poster.jpg"]);
    expect(failed).not.toHaveBeenCalled();
    turn(["video"]);
    await settle(1);
    expect(held.has("video")).toBe(true);
  });

  it("a photo replaced while it is read shows the new one, whichever arrives first", async () => {
    for (const order of [
      [0, 1],
      [1, 0],
    ]) {
      const { pictures, turn, held, settle, read, reads } = photos();
      pictures.add("a", "old.jpg");
      turn(["a"]);
      pictures.remove("a");
      pictures.add("a", "new.jpg");
      turn(["a"]);
      for (const n of order) await settle(n);
      expect(held.get("a")?.url).toBe("new.jpg");
      expect(read).toHaveBeenCalledTimes(1);
      expect(reads[1].closed).toBe(true);
    }
  });

  it("one that cannot be read says so once, and does not hold up the others", async () => {
    const { pictures, turn, asked, reads, failed, settle } = photos();
    for (const name of ["a", "b", "c", "d"]) pictures.add(name, `${name}.jpg`);
    turn(["a"]);
    reads[0].fail();
    await settle();
    turn(["a"]);
    expect(failed).toHaveBeenCalledExactlyOnceWith("a", expect.any(Error), false);
    expect(asked()).toEqual(["a.jpg", "b.jpg", "c.jpg", "d.jpg"]);
  });

  it("nothing is decoded, kept or told once the preview is gone, and no room stays taken", async () => {
    const { pictures, memory, turn, held, asked, read, failed, settle } = photos();
    for (const name of ["a", "b", "c", "d"]) pictures.add(name, `${name}.jpg`);
    turn([]);
    pictures.close();
    await settle(0, 1, 2);
    expect(asked()).toHaveLength(3);
    expect(held.size).toBe(0);
    expect(read).not.toHaveBeenCalled();
    expect(failed).not.toHaveBeenCalled();
    expect(memory.bytes).toBe(0);
  });
});

describe("what comes up on the canvas", () => {
  const timeline = (clips: Array<Partial<Clip>>, more = {}): Timeline => ({
    ...emptyTimeline(1920, 1080, 30),
    tracks: [{ id: "t", kind: "video", z: 0, clips, ...more }] as unknown as Timeline["tracks"],
  });
  const at = (time: number, clips: Array<Partial<Clip>>, more = {}): string[] => {
    const { photos: shown, videos } = comingUp(timeline(clips, more), time, 2);
    return [...shown, ...videos];
  };
  const slides: Array<Partial<Clip>> = [0, 1, 2, 3].map((n) => ({
    id: `c${n}`,
    kind: n === 3 ? "video" : "image",
    media_ref: `slide-${n}`,
    timeline_in: n * 90,
    timeline_out: n * 90 + 90,
  }));

  it("is what is on it now and what starts within the time asked for", () => {
    expect(at(0, slides)).toEqual(["slide-0"]);
    expect(at(1, slides)).toEqual(["slide-0", "slide-1"]);
    expect(at(3, slides)).toEqual(["slide-1"]);
    expect(at(7.5, slides)).toEqual(["slide-2", "slide-3"]);
    expect(at(12, slides)).toEqual([]);
  });

  it("counts a transition, which shows its clip before the cut, and leaves out a hidden track", () => {
    const faded = slides.map((slide) => ({
      ...slide,
      transition_in: { kind: "crossfade", duration: 30 },
    })) as Array<Partial<Clip>>;
    expect(at(0.1, faded)).toEqual(["slide-0", "slide-1"]);
    expect(at(1, slides, { hidden: true })).toEqual([]);
  });
});
