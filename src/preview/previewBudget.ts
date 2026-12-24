// How much memory the preview may hold, and what the things in it weigh.
//
// One budget covers every layer, photo and caption together (art-daddy/backlog#500). Most of what the preview holds is out of its
// sight: a decoder's pictures and the textures live in the browser's GPU process, and nothing there says how much they take.
// So it is counted here, by size and format, before anything is started. Where neither tells, the larger is taken.

export interface Size {
  w: number;
  h: number;
}

const GIB = 1024 ** 3;

/** What the preview may hold on a PC with `gib` of memory: a quarter of it, at least 1 GiB (fourteen layers in HD, or three in
 *  4K) and at most 4 GiB. The web view says how much there is, rounded, and many never more than 8. One that does not say
 *  (a Mac's) counts as 8. */
export function previewBudget(
  gib: number = (navigator as { deviceMemory?: number }).deviceMemory ?? 8,
): number {
  return Math.min(4, Math.max(1, gib / 4)) * GIB;
}

/** Bytes for a pixel of a picture with eight bits a value and one colour for every four pixels. All H.264 and HEVC that reaches
 *  a decoder is that. */
const PLAIN_PIXEL = 1.5;

/** Bytes for a pixel as a decoder of `codec` holds it. VP9 and AV1 say in their name how much colour there is and how many bits
 *  a value has (vp09.profile.level.bits, av01.profile.level.bits); a value of more than eight bits takes two bytes. One that
 *  does not say counts as more than eight. */
export function pixelBytes(codec: string): number {
  const [family, profile, , bits] = codec.toLowerCase().split(".");
  if (family !== "vp09" && family !== "av01") return PLAIN_PIXEL;
  const kind = Number(profile);
  let values = PLAIN_PIXEL;
  if (kind % 2 === 1) values = 3;
  else if (family === "av01" && kind === 2) values = bits === "12" ? 3 : 2;
  return values * (bits === "08" ? 1 : 2);
}

/** Pictures a running decoder holds for itself: the eight it may refer to and the one it writes. */
const OWN_PICTURES = 9;
/** The most pictures taken from one decoder and not given back yet. videoSource.ts keeps to it. */
export const OPEN_PICTURES = 8;
/** The same for a decoder that keeps pictures back and then hands them over in one burst (art-daddy/backlog#119). */
export const OPEN_IN_BURSTS = 29;

/** Graphics chips store a picture in blocks, so its sides count rounded up. */
const BLOCK = 128;
const inBlocks = (side: number): number => Math.ceil(side / BLOCK) * BLOCK;

/** What a running decoder holds, with the `open` pictures taken from it. */
export const decoderBytes = (
  { w, h }: Size,
  perPixel = PLAIN_PIXEL,
  open = OPEN_PICTURES,
): number => (OWN_PICTURES + open) * inBlocks(w) * inBlocks(h) * perPixel;

/** A texture, or a picture in memory that is about to become one: four bytes for each pixel. */
export const textureBytes = ({ w, h }: Size): number => w * h * 4;

/** The canvas: four samples of four bytes for each pixel while it is drawn, and three finished pictures on their way to the
 *  window. */
export const canvasBytes = ({ w, h }: Size): number => w * h * 28;

export const smaller = ({ w, h }: Size, times: number): Size => ({
  w: Math.max(1, Math.ceil(w / times)),
  h: Math.max(1, Math.ceil(h / times)),
});

/** What a picture counts as when its file does not say how large it is. */
export const UNKNOWN_PICTURE: Size = { w: 8192, h: 8192 };

/** How many times smaller (1, 2, 4 ...) a picture can be held and still have a pixel for each one that is drawn of it. */
export function timesSmaller(full: Size, drawn: Size): number {
  const [w, h] = [Math.max(1, drawn.w), Math.max(1, drawn.h)];
  let times = 1;
  while (full.w / (times * 2) >= w && full.h / (times * 2) >= h) times *= 2;
  return times;
}

/** The largest that the whole picture of these layers is drawn: each shows the part `src` of it, 1 for all, on `dst`. */
export function drawnSize(layers: ReadonlyArray<{ src: Size; dst: Size }>): Size {
  const out = { w: 0, h: 0 };
  for (const { src, dst } of layers) {
    out.w = Math.max(out.w, dst.w / Math.abs(src.w));
    out.h = Math.max(out.h, dst.h / Math.abs(src.h));
  }
  return out;
}

/** Turns of the draw loop until the memory of a closed decoder counts as given back, about half a second. The browser frees it
 *  in its own time, in another process: closing one and starting the next at once holds both. */
export const CLOSING_TURNS = 30;
