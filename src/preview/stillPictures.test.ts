// When the photos of a project are read. All at once is the 13 GiB of a slideshow; too late is a black slide.
import { afterEach, describe, expect, it, vi } from "vitest";
import { emptyTimeline, type Clip, type Timeline } from "../timeline/model";
import { loadImage } from "./loader";
import { comingUp, StillPictures } from "./stillPictures";
import type { TextureShelf } from "./textureShelf";

vi.mock("./loader", () => ({ loadImage: vi.fn() }));

afterEach(() => vi.mocked(loadImage).mockReset());

/** Photos whose reads end when the test says so. `room`: for any of them; `roomSoon`: for one that comes up. */
function photos({ room = true, roomSoon = true } = {}) {
  const reads: Array<{ url: string; done(): void; fail(): void; closed: boolean }> = [];
  vi.mocked(loadImage).mockImplementation(
    (url) =>
      new Promise((resolve, reject) => {
        const read = {
          url,
          closed: false,
          done: () =>
            resolve({
              bitmap: { url, close: () => (read.closed = true) } as unknown as ImageBitmap,
              dims: { w: 40, h: 30 },
            }),
          fail: () => reject(new Error("broken")),
        };
        reads.push(read);
      }),
  );
  const held = new Map<string, string>();
  const shelf = {
    has: (key: string) => held.has(key),
    put: (key: string, image: { url: string }) => held.set(key, image.url),
    hasRoomFor: (_bytes: number, comesUp?: boolean) => (comesUp ? roomSoon : room),
  } as unknown as TextureShelf;
  const read = vi.fn();
  const failed = vi.fn();
  return {
    pictures: new StillPictures(shelf, { read, failed }),
    held,
    reads,
    read,
    failed,
    asked: () => reads.map(({ url }) => url),
    settle: async (...which: number[]) => {
      for (const n of which) reads[n].done();
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
  };
}

const none: ReadonlySet<string> = new Set();

describe("the photos of a project", () => {
  it("are read a few at a time: what is on the canvas, what comes next, then the rest in their order", async () => {
    const { pictures, asked, settle, read } = photos();
    for (const name of ["a", "b", "c", "d", "e"]) pictures.add(name, `${name}.jpg`);
    pictures.look(new Set(["d"]), new Set(["d", "e"]));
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
    const { pictures, held, asked, settle, read, reads } = photos({ room: false });
    pictures.add("a", "a.jpg");
    pictures.look(none, none);
    await settle(0);
    expect(read).toHaveBeenLastCalledWith("a", { w: 40, h: 30 }, true);
    expect(held.has("a")).toBe(false);
    expect(reads[0].closed).toBe(true);
    pictures.look(none, new Set(["a"]));
    pictures.look(new Set(["a"]), new Set(["a"]));
    expect(asked()).toEqual(["a.jpg", "a.jpg"]);
    await settle(1);
    expect(held.has("a")).toBe(true);
    expect(read).toHaveBeenLastCalledWith("a", { w: 40, h: 30 }, false);
    pictures.look(new Set(["a"]), new Set(["a"]));
    expect(reads).toHaveLength(2);
  });

  it("one that comes up without room for it is not read on every turn, and is when it is on the canvas", async () => {
    const { pictures, held, asked, settle } = photos({ room: false, roomSoon: false });
    pictures.add("a", "a.jpg");
    for (let turn = 0; turn < 5; turn += 1) {
      pictures.look(none, new Set(["a"]));
      await settle(0);
    }
    expect(asked()).toEqual(["a.jpg"]); // once, for its size
    expect(held.has("a")).toBe(false);
    pictures.look(new Set(["a"]), new Set(["a"]));
    await settle(1);
    expect(held.has("a")).toBe(true);
  });

  it("a photo replaced while it is read shows the new one, whichever arrives first", async () => {
    for (const order of [
      [0, 1],
      [1, 0],
    ]) {
      const { pictures, held, settle, read, reads } = photos();
      pictures.add("a", "old.jpg");
      pictures.look(new Set(["a"]), none);
      pictures.remove("a");
      pictures.add("a", "new.jpg");
      pictures.look(new Set(["a"]), none);
      for (const n of order) await settle(n);
      expect(held.get("a")).toBe("new.jpg");
      expect(read).toHaveBeenCalledTimes(1);
      expect(reads.map(({ closed }) => closed)).toEqual([true, true]);
    }
  });

  it("one that cannot be read says so once, and does not hold up the others", async () => {
    const { pictures, asked, reads, failed, settle } = photos();
    for (const name of ["a", "b", "c", "d"]) pictures.add(name, `${name}.jpg`);
    pictures.look(new Set(["a"]), none);
    reads[0].fail();
    await settle();
    pictures.look(new Set(["a"]), none);
    expect(failed).toHaveBeenCalledExactlyOnceWith("a", expect.any(Error));
    expect(asked()).toEqual(["a.jpg", "b.jpg", "c.jpg", "d.jpg"]);
  });

  it("nothing is read, kept or told once the preview is gone", async () => {
    const { pictures, held, reads, read, settle } = photos();
    for (const name of ["a", "b", "c", "d"]) pictures.add(name, `${name}.jpg`);
    pictures.look(none, none);
    pictures.close();
    await settle(0, 1, 2);
    expect(reads.map(({ closed }) => closed)).toEqual([true, true, true]);
    expect(held.size).toBe(0);
    expect(read).not.toHaveBeenCalled();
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
