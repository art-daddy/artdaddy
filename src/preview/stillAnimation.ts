// An animated still in the preview worker (browser-only: fetch + createImageBitmap; the pure rules
// it follows live in media/stillFrames.ts and are tested there).
//
// Its frames arrive as ONE file of PNGs written back to back (stillFramePack.ts). Each frame is
// decoded when first needed, a few ahead of the playhead, and uploaded as its own texture, so two
// clips of one GIF at different points of its loop each draw their own frame. A frame not decoded
// yet never holds anything up: the frame its clip drew last stands in for it. Room for a frame is
// claimed before it is decoded; which ones stay is decided in previewMemory.ts alone.
import { splitPngStream, stillFrameShown, type StillTiming } from "../media/stillFrames";
import { readImageSize } from "../tools/imageDims";
import { textureBytes, UNKNOWN_PICTURE } from "./previewBudget";
import type { PreviewMemory, Want } from "./previewMemory";

/** Frames decoded ahead of the one on screen, so playback finds them ready. */
const AHEAD = 3;
/** Decodes in flight at once, per still. */
const MAX_DECODES = 3;
/** Times one frame that does not decode is tried. */
const MAX_TRIES = 3;

export class AnimatedStill {
  private frames: Blob[] | null = null;
  /** What one frame takes in memory, and again as a texture. */
  private frameBytes = 0;
  private dead = false;
  private readonly decoding = new Set<number>();
  private readonly failures = new Map<number, number>();
  /** The frame each clip on the canvas needs on this turn. */
  private readonly wanted = new Map<string, number>();
  /** The texture each clip drew last. */
  private readonly lastKeys = new Map<string, string>();

  constructor(
    readonly source: string,
    readonly url: string,
    private readonly timing: StillTiming,
    private readonly memory: PreviewMemory,
    /** Something new can be drawn: a frame decoded, or the frames arrived. */
    private readonly onChange: () => void,
  ) {
    void this.load();
  }

  private async load(): Promise<void> {
    try {
      const resp = await fetch(this.url);
      if (!resp.ok) throw new Error(`frames fetch failed (${resp.status})`);
      const bytes = new Uint8Array(await resp.arrayBuffer());
      const ranges = splitPngStream(bytes);
      // The index and the frames are written by one job, so a count that disagrees means a torn or
      // stale pack: drawn unmoving rather than with frames that show at the wrong times.
      if (!ranges || ranges.length !== this.timing.pts.length)
        throw new Error(
          `frames do not match their index (${ranges?.length ?? 0} of ${this.timing.pts.length})`,
        );
      if (this.dead) return;
      const size = ranges.length ? readImageSize(bytes.subarray(...ranges[0])) : null;
      this.frameBytes = textureBytes(size ? { w: size.width, h: size.height } : UNKNOWN_PICTURE);
      this.frames = ranges.map(([a, b]) => new Blob([bytes.subarray(a, b)], { type: "image/png" }));
      this.onChange();
    } catch (err) {
      console.warn(`[preview] animated still stays unmoving: ${this.source}`, err);
    }
  }

  /** The texture to draw for `clip`, where the still is in it (`still` from the scene), or null while
   *  no frame of its own is there (the original picture is drawn then). */
  keyFor(fps: number, at: { k: number; len: number; speed: number }, clip = ""): string | null {
    if (this.frames) {
      const idx = stillFrameShown(this.timing, fps, at.k, at.len, at.speed);
      this.wanted.set(clip, idx);
      if (this.memory.has(this.keyOf(idx))) this.lastKeys.set(clip, this.keyOf(idx));
    }
    const last = this.lastKeys.get(clip);
    return last !== undefined && this.memory.has(last) ? last : null;
  }

  /** The texture `clip` needs on this turn, whether it is there or not. */
  wantedKey(clip = ""): string | null {
    const idx = this.wanted.get(clip);
    return idx === undefined ? null : this.keyOf(idx);
  }

  /** The textures its clips need next, the nearest first. */
  ahead(): string[] {
    return this.nextFrames().map((idx) => this.keyOf(idx));
  }

  /** Decode what its clips need now and next, as far as there is room. Once a turn, after the account
   *  has heard what is on the canvas. */
  decode(): void {
    for (const idx of new Set(this.wanted.values())) this.start(idx, "canvas");
    for (const idx of this.nextFrames()) if (!this.memory.short) this.start(idx, "soon");
    for (const clip of [...this.lastKeys.keys()])
      if (!this.wanted.has(clip)) this.lastKeys.delete(clip);
    this.wanted.clear();
  }

  close(): void {
    this.dead = true;
    this.frames = null;
    this.memory.drop((key) => key.startsWith(this.keyOf("")));
  }

  private keyOf(idx: number | ""): string {
    return `${this.source}\u0000frame\u0000${idx}`;
  }

  private nextFrames(): number[] {
    const count = this.frames?.length ?? 0;
    const out = new Set<number>();
    for (let i = 1; i <= AHEAD; i++)
      for (const idx of this.wanted.values()) out.add((idx + i) % count);
    return [...out];
  }

  private start(idx: number, want: Want): void {
    const key = this.keyOf(idx);
    if (!this.frames || this.memory.has(key) || this.decoding.has(idx)) return;
    if (this.decoding.size >= MAX_DECODES || (this.failures.get(idx) ?? 0) >= MAX_TRIES) return;
    const owner = {};
    const weight = { bytes: this.frameBytes, key, texture: this.frameBytes };
    if (this.memory.claim(owner, weight, want)) void this.read(this.frames[idx], idx, owner);
  }

  private async read(frame: Blob, idx: number, owner: object): Promise<void> {
    this.decoding.add(idx);
    try {
      const bitmap = await createImageBitmap(frame);
      try {
        if (!this.dead && !this.memory.put(this.keyOf(idx), bitmap, "picture"))
          throw new Error("no room for it");
      } finally {
        bitmap.close(); // the texture holds the pixels now
      }
    } catch (err) {
      this.failures.set(idx, (this.failures.get(idx) ?? 0) + 1);
      console.warn(`[preview] frame ${idx} of ${this.source} did not decode`, err);
    }
    this.decoding.delete(idx);
    this.memory.release(owner);
    if (!this.dead) this.onChange();
  }
}
