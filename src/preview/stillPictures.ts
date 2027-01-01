// When each photo of a project is read, how large, and which are kept.
//
// All of them used to be read at once when a project opened, and kept: 300 photos of 12 megapixels asked for 13 GiB
// (art-daddy/backlog#500). Each is still read once at the start, because the page draws its box around a photo from the size it
// is told, but a few at a time and those on the canvas first. The picture a video shows until its own is there waits in the same
// line. Room is claimed before a picture is decoded: one there is too little room for is held smaller, no coarser than it is
// drawn if that is possible, and read again when there is more. One that is not on the canvas may not be kept at all; it is read
// again shortly before it comes up.
import { canvasFps } from "../timeline/frames";
import { clipKind } from "../timeline/helpers";
import type { Timeline } from "../timeline/model";
import { visibleTracks } from "../timeline/visibility";
import { loadImage } from "./loader";
import { smaller, textureBytes, type Size } from "./previewBudget";
import type { PreviewMemory, Want } from "./previewMemory";

/** Pictures being read at one time. */
const MAX_READS = 3;

/** The files whose pictures come on the canvas within `seconds` of `time`, the nearest first. */
export function comingUp(
  timeline: Timeline,
  time: number,
  seconds: number,
): { photos: Set<string>; videos: Set<string> } {
  const near: Array<{ source: string; kind: string; start: number }> = [];
  const fps = canvasFps(timeline);
  const from = time * fps;
  const to = from + seconds * fps;
  for (const track of visibleTracks(timeline)) {
    for (const clip of track.clips ?? []) {
      if (clip.kind === "audio" || clip.kind === "text" || typeof clip.media_ref !== "string")
        continue;
      // A transition shows its clip before the clip's own start, by at most the time it takes.
      const start = (clip.timeline_in ?? 0) - (Number(clip.transition_in?.duration) || 0);
      if (start > to || (clip.timeline_out ?? 0) <= from) continue;
      near.push({ source: clip.media_ref, kind: clipKind(clip), start });
    }
  }
  near.sort((a, b) => a.start - b.start);
  const of = (kind: string): Set<string> =>
    new Set(near.filter((one) => one.kind === kind).map(({ source }) => source));
  return { photos: of("image"), videos: of("video") };
}

/** One picture to read. It is also the owner of the room claimed for it, and what tells a read that is still wanted from one whose
 *  file was removed or replaced meanwhile. */
interface Picture {
  readonly key: string;
  readonly url: string;
  /** The picture a video shows until its own is there. */
  readonly poster: boolean;
  /** How large it is in its file, once that is known. */
  size: Size | null;
  /** Not read yet since it was added. */
  unread: boolean;
  reading: boolean;
}

export class StillPictures {
  /** In the order of the timeline, but those there was no room for come last. */
  private readonly pictures = new Map<string, Picture>();
  private reads = 0;
  private needed: readonly string[] = [];
  private soon: ReadonlySet<string> = new Set();
  private closed = false;

  constructor(
    private readonly memory: PreviewMemory,
    private readonly tell: {
      /** A picture was read: how large it is in its file, and whether it was for the first time. */
      read(key: string, size: Size, first: boolean, poster: boolean): void;
      failed(key: string, error: unknown, poster: boolean): void;
    },
  ) {}

  /** A picture of the project and where to read it. It is read when `look` comes to it. */
  add(key: string, url: string, poster = false): void {
    const old = this.pictures.get(key);
    if (old?.url === url && old.poster === poster) return;
    this.pictures.set(key, { key, url, poster, size: null, unread: true, reading: false });
  }

  /** What is still being read of it is dropped when it arrives. */
  remove(key: string): void {
    this.pictures.delete(key);
  }

  /** Forget every picture that is not `used` any more. */
  keepOnly(used: ReadonlySet<string>): void {
    for (const key of [...this.pictures.keys()]) if (!used.has(key)) this.remove(key);
  }

  /** The video under `key` shows its own picture: this one need not be read for it, unless it was. */
  notNeeded(key: string): void {
    if (this.pictures.get(key)?.unread) this.remove(key);
  }

  /** Which pictures are drawn now, the most wanted first, and which will be in a moment. */
  look(needed: readonly string[], soon: ReadonlySet<string>): void {
    this.needed = needed;
    this.soon = soon;
    this.readOn();
  }

  close(): void {
    this.closed = true;
    this.pictures.clear();
  }

  private isCurrent(picture: Picture): boolean {
    return this.pictures.get(picture.key) === picture;
  }

  private isThere({ key, unread }: Picture): boolean {
    return !unread && this.memory.has(key);
  }

  /** Whether a finer one than is held would be seen. */
  private isCoarse({ key, size }: Picture): boolean {
    return size !== null && this.memory.timesOf(key) > this.memory.least(key, size);
  }

  /** What is still to be read, the most wanted first. Of those that are only read ahead, a few on each turn. */
  private *waiting(): Generator<Picture> {
    const open = (keys: Iterable<string>): Picture[] =>
      [...keys].flatMap((key) => this.pictures.get(key) ?? []).filter((one) => !one.reading);
    for (const one of open(this.needed)) if (!this.isThere(one)) yield one;
    if (this.memory.short) return;
    for (const one of open(this.needed)) if (this.isThere(one) && this.isCoarse(one)) yield one;
    for (const one of open(this.soon)) if (!this.isThere(one)) yield one;
    // Nobody waits for the size of a poster: one there was no room for is not tried again before it is needed.
    const ahead = open(this.pictures.keys()).filter(
      (one) => one.unread && !(one.poster && one.size),
    );
    yield* ahead.slice(0, MAX_READS);
  }

  private readOn(): void {
    if (this.closed) return;
    for (const picture of this.waiting()) {
      if (this.reads >= MAX_READS) return;
      if (picture.reading) continue;
      // One whose size is known gets its room before its file is opened, or is not opened at all.
      const times = picture.size && this.reserve(picture, picture.size);
      if (picture.size && times === null) {
        this.pictures.delete(picture.key);
        this.pictures.set(picture.key, picture);
        continue;
      }
      void this.read(picture, times);
    }
  }

  /** Claim the room `picture` takes: decoded, made smaller, and as a texture. How many times smaller it is to be held, 1 for as it
   *  is, or null when there is no room for it now. */
  private reserve(picture: Picture, size: Size): number | null {
    const { key, unread, poster } = picture;
    const claim = (times: number, want: Want): boolean => {
      const texture = textureBytes(smaller(size, times));
      const bytes = textureBytes(size) + (times > 1 ? texture : 0);
      return this.memory.claim(picture, { bytes, key, texture }, want);
    };
    const first = (times: number, below: number, want: Want): number | null => {
      for (let n = times; n < below; n *= 2) if (claim(n, want)) return n;
      return null;
    };
    if (this.needed.includes(key)) {
      if (this.isThere(picture)) return first(1, this.memory.timesOf(key), "soon");
      const least = this.memory.least(key, size);
      return first(1, least, "soon") ?? first(least, least * 8, "canvas");
    }
    const times = this.soon.has(key) ? first(1, 8, "soon") : first(1, 2, "spare");
    if (times !== null) return times;
    // It cannot be kept, but its size is still to be told.
    if (!unread || poster) return null;
    return this.memory.claim(picture, { bytes: textureBytes(size) }, "spare") ? 1 : null;
  }

  private async read(picture: Picture, reserved: number | null): Promise<void> {
    let times = reserved;
    let refused = false;
    const admit = (size: Size): number | null => {
      const known = picture.size && picture.size.w * picture.size.h === size.w * size.h;
      if (!known || times === null) {
        picture.size = size;
        times = this.isCurrent(picture) ? this.reserve(picture, size) : null;
      }
      refused = times === null;
      return times;
    };
    this.reads += 1;
    picture.reading = true;
    try {
      const { bitmap, dims } = await loadImage(picture.url, admit);
      try {
        if (this.isCurrent(picture)) this.keep(picture, bitmap, dims, times ?? 1);
      } finally {
        bitmap.close();
      }
    } catch (error) {
      if (this.isCurrent(picture) && !refused) {
        this.remove(picture.key);
        this.tell.failed(picture.key, error, picture.poster);
      }
    }
    this.memory.release(picture);
    picture.reading = false;
    this.reads -= 1;
    this.readOn();
  }

  private keep(picture: Picture, bitmap: ImageBitmap, size: Size, times: number): void {
    const { key, unread, poster } = picture;
    if (times > 1) this.memory.put(key, bitmap, "picture", undefined, times);
    else this.memory.put(key, bitmap, "picture");
    picture.size = size;
    picture.unread = false;
    this.tell.read(key, size, unread, poster);
  }
}
