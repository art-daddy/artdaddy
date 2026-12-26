// Changing the file a video on screen is decoded from without its picture jumping (art-daddy/backlog#335).
//
// A video can change between its original and its lighter copy (lighterCopy.ts) at any moment: a copy is finished while
// a person is looking at the clip, the setting is moved, a copy turns out to be unreadable. Closing one decoder and
// opening the next, as a reload does, takes the picture away until the next one has read its index and decoded up to
// the playhead. Here the two overlap: the one that plays goes on, the one that waits is given the same moments, and it
// takes over on the tick it has the picture of that very moment. Off screen, where no picture can be missed, it takes
// over as soon as it has read its index.
//
// One file can be on screen in several places, each at another moment of it, and a decoder can wait at one moment only:
// having the picture of one place says nothing of the others. An original that plays then stays, for it shows them all.
// A copy that plays goes as soon as the next one has read its index, for it is not to be shown any more: its file was
// replaced, it cannot be read, or the setting was turned off.

/** What is asked of a decoder here (videoSource.ts `VideoSource`). */
export interface Decoding {
  whenReady(): Promise<void>;
  pump(seconds: number): void;
  /** The picture of `seconds`, or null while it is not decoded yet. */
  nearestFrame(seconds: number): unknown;
  close(): void;
}

export class DecoderSwap<D extends Decoding> {
  private readonly waiting = new Map<string, { decoder: D; stale: boolean; ready: boolean }>();

  /** `takeOver` puts `next` in the place of what plays `source`, and closes what played. */
  constructor(private readonly takeOver: (source: string, next: D) => void) {}

  /** `next` is to take over from what plays `source`, instead of any that waited before it. `stale` says that what plays
   *  is not to be shown any more. */
  wait(source: string, next: D, stale: boolean): void {
    this.drop(source);
    const entry = { decoder: next, stale, ready: false };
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

  /** Whether one waits at all. */
  get busy(): boolean {
    return this.waiting.size > 0;
  }

  /** `source` is on screen in as many places as there are `moments` (seconds of its file). */
  onScreen(source: string, moments: readonly number[]): void {
    const entry = this.waiting.get(source);
    if (!entry?.ready) return;
    const [seconds] = moments;
    if (moments.some((moment) => moment !== seconds)) {
      if (entry.stale) this.change(source, entry.decoder);
      return;
    }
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
