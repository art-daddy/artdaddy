// A photo is let in before it is decoded: a decoded one takes twenty times its file, and all of it at once.
import { afterEach, describe, expect, it, vi } from "vitest";
import { framePack } from "../test/previewStage";
import { loadImage } from "./loader";
import { UNKNOWN_PICTURE, type Size } from "./previewBudget";

afterEach(() => vi.unstubAllGlobals());

const PHOTO: Size = { w: 4000, h: 3000 };

/** A file that holds a picture of `size`, and what is decoded of it: every bitmap, and those that are still open. */
function photo(size: Size, file: Uint8Array<ArrayBuffer> = framePack(1, size)) {
  const decoded: Size[] = [];
  const open = new Set<unknown>();
  vi.stubGlobal("fetch", async () => new Response(file));
  vi.stubGlobal(
    "createImageBitmap",
    async (_from: unknown, small?: { resizeWidth: number; resizeHeight: number }) => {
      const now = small ? { w: small.resizeWidth, h: small.resizeHeight } : size;
      const bitmap = { width: now.w, height: now.h, close: () => open.delete(bitmap) };
      decoded.push(now);
      open.add(bitmap);
      return bitmap;
    },
  );
  return { decoded, open };
}

describe("a photo that is loaded", () => {
  it("is not decoded when there is no room for it", async () => {
    const { decoded } = photo(PHOTO);
    const admit = vi.fn(() => null);
    await expect(loadImage("a.png", admit)).rejects.toThrow("no room");
    expect(admit).toHaveBeenCalledExactlyOnceWith(PHOTO);
    expect(decoded).toEqual([]);
  });

  it("is held as much smaller as it was let in, says the size it has in its file, and leaves nothing else open", async () => {
    const { open } = photo(PHOTO);
    const { bitmap, dims } = await loadImage("a.png", () => 2);
    expect([bitmap.width, bitmap.height]).toEqual([2000, 1500]);
    expect(dims).toEqual(PHOTO);
    expect([...open]).toEqual([bitmap]);
  });

  it("taken upright, is asked for once: its file says the size it has lying down", async () => {
    photo({ w: 3000, h: 4000 }, framePack(1, PHOTO));
    const admit = vi.fn(() => 2);
    const { bitmap, dims } = await loadImage("a.png", admit);
    expect(admit).toHaveBeenCalledExactlyOnceWith(PHOTO);
    expect([bitmap.width, bitmap.height, dims]).toEqual([1500, 2000, { w: 3000, h: 4000 }]);
  });

  it("whose file does not say its size is asked for as a large one, then as what it is, and is closed when that is refused", async () => {
    const { decoded, open } = photo(PHOTO, new Uint8Array(100));
    const admit = vi
      .fn<(size: Size) => number | null>()
      .mockReturnValueOnce(1)
      .mockReturnValue(null);
    await expect(loadImage("a.jpg", admit)).rejects.toThrow("no room");
    expect(admit.mock.calls).toEqual([[UNKNOWN_PICTURE], [PHOTO]]);
    expect(decoded).toEqual([PHOTO]);
    expect(open.size).toBe(0);
  });
});
