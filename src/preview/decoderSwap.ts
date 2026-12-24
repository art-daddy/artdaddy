// Changing the file a video on screen is decoded from without its picture jumping (art-daddy/backlog#335).
//
// A video can change between its original and its lighter copy (lighterCopy.ts) at any moment: a copy is finished while
// a person is looking at the clip, the setting is moved, a copy turns out to be unreadable. Closing one decoder and
// opening the next, as a reload does, takes the picture away until the next one has read its index and decoded up to
// the playhead. Here the two overlap: the one that plays goes on, the one that waits is given the same moments, and it
// takes over on the tick it has the picture of that very moment. Off screen, where no picture can be missed, it takes
// over as soon as it has read its index.

/** What is asked of a decoder here (videoSource.ts `VideoSource`). */
export interface Decoding {
  whenReady(): Promise<void>;
  pump(seconds: number): void;
  /** The picture of `seconds`, or null while it is not decoded yet. */
  nearestFrame(seconds: number): unknown;
  close(): void;
}

export class DecoderSwap<D extends Decoding> {
  private readonly waiting = new Map<string, { decoder: D; ready: boolean }>();

  /** `takeOver` puts `next` in the place of what plays `source`, and closes what played. */
  constructor(private readonly takeOver: (source: string, next: D) => void) {}

  /** `next` is to take over from what plays `source`, instead of any that waited before it. */
  wait(source: string, next: D): void {
    this.drop(source);
    const entry = { decoder: next, ready: false };
    this.waiting.set(source, entry);
    next.whenReady().then(
      () => {
        entry.ready = true;
      },
      () => undefined, // whoever opened it hears why, and drops it
    );
  }

  /** The one waiting to take over `source`. */
  next(source: string): D | undefined {
    return this.waiting.get(source)?.decoder;
  }

  /** What plays `source` stays: the one that waited is closed. */
  drop(source: string): void {
    this.waiting.get(source)?.decoder.close();
    this.waiting.delete(source);
  }

  /** `source` is on screen at `seconds`. */
  onScreen(source: string, seconds: number): void {
    const entry = this.waiting.get(source);
    if (!entry?.ready) return;
    entry.decoder.pump(seconds);
    if (entry.decoder.nearestFrame(seconds)) this.change(source, entry.decoder);
  }

  /** `source` is not on screen. */
  offScreen(source: string): void {
    const entry = this.waiting.get(source);
    if (entry?.ready) this.change(source, entry.decoder);
  }

  close(): void {
    for (const source of [...this.waiting.keys()]) this.drop(source);
  }

  private change(source: string, next: D): void {
    this.waiting.delete(source);
    this.takeOver(source, next);
  }
}
