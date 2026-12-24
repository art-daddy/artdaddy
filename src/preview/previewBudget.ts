// How much memory the preview may hold, and what the things in it weigh.
//
// One budget covers every layer, photo and caption together (art-daddy/backlog#500). Most of what the preview holds is out of its
// sight: a decoder's pictures and the textures live in the browser's GPU process, and nothing there says how much they take.
// So it is counted here, by the size of the pictures, before anything is started.

export interface Size {
  w: number;
  h: number;
}

const GIB = 1024 ** 3;

/** What the preview may hold on a PC with `gib` of memory: a quarter of it, at least 1 GiB (sixteen layers in HD, or four in
 *  4K) and at most 4 GiB. The web view says how much there is, rounded, and many never more than 8. One that does not say
 *  (a Mac's) counts as 8. */
export function previewBudget(
  gib: number = (navigator as { deviceMemory?: number }).deviceMemory ?? 8,
): number {
  return Math.min(4, Math.max(1, gib / 4)) * GIB;
}

/** A decoded picture: a byte for each pixel's brightness and half of one for its colour. */
export const pictureBytes = ({ w, h }: Size): number => Math.ceil(w * h * 1.5);

/** A texture: four bytes for each pixel. */
export const textureBytes = ({ w, h }: Size): number => w * h * 4;

/** Pictures a running decoder keeps in memory: about twelve of its own (those it refers to, those it decodes into) and the
 *  few the preview has taken from it and not given back. */
const DECODER_PICTURES = 17;
export const decoderBytes = (size: Size): number => DECODER_PICTURES * pictureBytes(size);

/** Turns of the draw loop until the memory of a closed decoder counts as given back, about half a second. The browser frees it
 *  in its own time, in another process: closing one and starting the next at once holds both. */
export const CLOSING_TURNS = 30;

/** What all decoders of the preview hold now, by the count of `decoderBytes`: the running ones, and those closed a moment ago. */
export class DecoderLedger {
  private readonly running = new Map<object, number>();
  private closing: Array<{ bytes: number; turns: number }> = [];

  get bytes(): number {
    let sum = 0;
    for (const bytes of this.running.values()) sum += bytes;
    for (const { bytes } of this.closing) sum += bytes;
    return sum;
  }

  started(owner: object, bytes: number): void {
    this.running.set(owner, bytes);
  }

  stopped(owner: object): void {
    const bytes = this.running.get(owner);
    if (bytes === undefined) return;
    this.running.delete(owner);
    this.closing.push({ bytes, turns: CLOSING_TURNS });
  }

  turn(): void {
    this.closing = this.closing.filter((one) => --one.turns > 0);
  }
}

/** Turns between two starts of one decoder, so that those closed while a playhead is dragged fit beside the running ones, which
 *  hold `running` of `room`: every turn when there is plenty, once in half a second when there is none to spare. */
export function turnsBetweenStarts(running: number, room: number): number {
  const closed = Math.max(1, Math.floor((room - running) / Math.max(1, running)));
  return Math.ceil(CLOSING_TURNS / closed);
}
