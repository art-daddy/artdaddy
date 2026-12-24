// When each photo of a project is read, and which are kept.
//
// All of them used to be read at once when a project opened, and kept: 300 photos of 12 megapixels asked for 13 GiB
// (art-daddy/backlog#500). Each is still read once at the start, because the page draws its box around a photo from the size it
// is told, but a few at a time and those on the canvas first. Only those there is room for are kept; another is read again
// shortly before it comes up.
import { canvasFps } from "../timeline/frames";
import { clipKind } from "../timeline/helpers";
import type { Timeline } from "../timeline/model";
import { visibleTracks } from "../timeline/visibility";
import { loadImage } from "./loader";
import { textureBytes, type Size } from "./previewBudget";
import type { TextureShelf } from "./textureShelf";

/** Photos being read at one time. Each is a whole picture in memory on its way to the GPU, which no budget has counted yet. */
const MAX_READS = 3;

/** The files whose pictures come on the canvas within `seconds` of `time`. */
export function comingUp(
  timeline: Timeline,
  time: number,
  seconds: number,
): { photos: Set<string>; videos: Set<string> } {
  const out = { photos: new Set<string>(), videos: new Set<string>() };
  const fps = canvasFps(timeline);
  const from = time * fps;
  const to = from + seconds * fps;
  for (const track of visibleTracks(timeline)) {
    for (const clip of track.clips ?? []) {
      if (clip.kind === "audio" || clip.kind === "text" || typeof clip.media_ref !== "string")
        continue;
      // A transition shows its clip before the clip's own start, by at most the time it takes.
      const early = Number(clip.transition_in?.duration) || 0;
      if ((clip.timeline_in ?? 0) - early > to || (clip.timeline_out ?? 0) <= from) continue;
      const kind = clipKind(clip);
      if (kind === "image") out.photos.add(clip.media_ref);
      else if (kind === "video") out.videos.add(clip.media_ref);
    }
  }
  return out;
}

export class StillPictures {
  private readonly urls = new Map<string, string>();
  /** Not read yet since they were added, in the order of the timeline. */
  private readonly unread = new Set<string>();
  /** What the texture of each one read so far takes. */
  private readonly weights = new Map<string, number>();
  /** Being read: a photo, and the URL it is read from. */
  private readonly reading = new Map<string, string>();
  private reads = 0;
  private needed: ReadonlySet<string> = new Set();
  private soon: ReadonlySet<string> = new Set();
  private closed = false;

  constructor(
    private readonly shelf: TextureShelf,
    private readonly tell: {
      /** A photo was read: its size, and whether it was for the first time. */
      read(source: string, size: Size, first: boolean): void;
      failed(source: string, error: unknown): void;
    },
  ) {}

  /** A photo of the project and where to read it. It is read when `look` comes to it. */
  add(source: string, url: string): void {
    this.urls.set(source, url);
    this.unread.add(source);
  }

  /** What is still being read of it is dropped when it arrives. */
  remove(source: string): void {
    this.urls.delete(source);
    this.unread.delete(source);
    this.weights.delete(source);
  }

  /** Which photos are drawn now, and which will be in a moment. */
  look(needed: ReadonlySet<string>, soon: ReadonlySet<string>): void {
    this.needed = needed;
    this.soon = soon;
    this.readOn();
  }

  close(): void {
    this.closed = true;
  }

  private next(): string | undefined {
    const waits = (source: string): boolean =>
      this.urls.has(source) && this.reading.get(source) !== this.urls.get(source);
    const gone = (source: string): boolean => this.unread.has(source) || !this.shelf.has(source);
    for (const source of this.needed) if (waits(source) && gone(source)) return source;
    // One that comes up is read again only when it can stay. Otherwise it would be dropped and read on every turn.
    for (const source of this.soon)
      if (waits(source) && gone(source) && this.fits(source)) return source;
    for (const source of this.unread) if (waits(source)) return source;
    return undefined;
  }

  private readOn(): void {
    while (!this.closed && this.reads < MAX_READS) {
      const source = this.next();
      if (source === undefined) return;
      void this.read(source, this.urls.get(source)!);
    }
  }

  private async read(source: string, url: string): Promise<void> {
    const wanted = (): boolean => !this.closed && this.urls.get(source) === url;
    this.reads += 1;
    this.reading.set(source, url);
    try {
      const { bitmap, dims } = await loadImage(url);
      try {
        if (wanted()) this.keep(source, bitmap, dims);
      } finally {
        bitmap.close();
      }
    } catch (error) {
      if (wanted()) {
        this.remove(source);
        this.tell.failed(source, error);
      }
    }
    this.reads -= 1;
    if (this.reading.get(source) === url) this.reading.delete(source);
    this.readOn();
  }

  private keep(source: string, bitmap: ImageBitmap, size: Size): void {
    this.weights.set(source, textureBytes(size));
    if (this.needed.has(source) || this.fits(source)) this.shelf.put(source, bitmap, "picture");
    this.tell.read(source, size, this.unread.delete(source));
  }

  /** Whether there is room for it before it is on the canvas. One never read has to be read to know. */
  private fits(source: string): boolean {
    return this.shelf.hasRoomFor(this.weights.get(source) ?? 0, this.soon.has(source));
  }
}
