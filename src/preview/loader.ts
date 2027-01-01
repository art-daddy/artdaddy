// Load an image URL into an ImageBitmap + its dimensions. The main thread turns every file into a
// URL (preview/resolve.ts, which first opens it to the preview); the worker only ever gets URLs.
// Browser-only (fetch + createImageBitmap); excluded from unit coverage.
import { readImageSize } from "../tools/imageDims";
import { smaller, UNKNOWN_PICTURE, type Size } from "./previewBudget";
import type { AssetDims } from "./scene";

export interface LoadedImage {
  /** The picture, as many times smaller as it was admitted. */
  bitmap: ImageBitmap;
  /** The size it has in its file. */
  dims: AssetDims;
}

/** Enough of a file to find its size in: a photo's comes after all that its camera wrote, a small picture of it included. */
const HEAD_BYTES = 1024 ** 2;

/** `admit` is asked before anything is decoded: how many times smaller than `size` the picture is to be, or null when there is no
 *  room for it at all. It is asked again when the picture turns out to be of another size than the head of its file says. */
export async function loadImage(
  url: string,
  admit: (size: Size) => number | null = () => 1,
): Promise<LoadedImage> {
  const admitted = (size: Size): number => {
    const times = admit(size);
    if (times === null) throw new Error(`no room for ${url}`);
    return times;
  };
  const resp = await fetch(url);
  if (!resp.ok) throw new Error(`asset fetch failed (${resp.status}) for ${url}`);
  const blob = await resp.blob();
  const head = readImageSize(new Uint8Array(await blob.slice(0, HEAD_BYTES).arrayBuffer()));
  let times = admitted(head ? { w: head.width, h: head.height } : UNKNOWN_PICTURE);
  const full = await createImageBitmap(blob);
  let bitmap: ImageBitmap | null = null;
  try {
    const dims = { w: full.width, h: full.height };
    // A photo taken upright says its size lying down: the same number of pixels.
    if (!head || head.width * head.height !== dims.w * dims.h) times = admitted(dims);
    const { w, h } = smaller(dims, times);
    bitmap =
      times > 1
        ? await createImageBitmap(full, {
            resizeWidth: w,
            resizeHeight: h,
            resizeQuality: "medium",
          })
        : full;
    return { bitmap, dims };
  } finally {
    if (bitmap !== full) full.close();
  }
}
