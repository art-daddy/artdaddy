// Every texture of the preview, put on the GPU and taken off it in one place.
//
// The renderer keeps a picture until it is told to drop it, and nothing told it: each photo of a slideshow and each word of a
// karaoke caption stayed for as long as the project was open (art-daddy/backlog#500). What is on the canvas is never dropped
// here, and what comes up next is dropped last.
import type { Orientation } from "./orientation";
import { textureBytes } from "./previewBudget";
import type { PreviewRenderer } from "./renderer";

/** A caption is drawn again in a moment. A picture has to be read from the disk, or decoded. */
export type TextureKind = "caption" | "picture";

/** The part of the budget that textures off the canvas may take: enough to go back and forth without reading them again, while
 *  a long project does not fill it. */
const OFF_CANVAS: Record<TextureKind, number> = { caption: 1 / 16, picture: 1 / 2 };

interface Held {
  bytes: number;
  kind: TextureKind;
}

export class TextureShelf {
  /** Least recently on the canvas first. */
  private readonly held = new Map<string, Held>();
  private total = 0;
  private onCanvas: ReadonlySet<string> = new Set();
  private comingUp: ReadonlySet<string> = new Set();

  constructor(
    private readonly renderer: () => PreviewRenderer | null,
    /** What the whole preview may hold. */
    private readonly budget: number,
    /** What its decoders hold of that now. */
    private readonly decoders: () => number,
    /** Hears of a texture dropped to stay inside the budget. */
    private readonly onDropped: (key: string) => void,
  ) {}

  has(key: string): boolean {
    return this.held.has(key);
  }

  /** Upload `image` as the texture `key`. */
  put(
    key: string,
    image: TexImageSource,
    kind: TextureKind,
    ...stored: [orientation?: Orientation]
  ): void {
    const renderer = this.renderer();
    if (!renderer) return;
    renderer.setTexture(key, image, ...stored);
    const { displayWidth, displayHeight, width, height } = image as Partial<
      Pick<VideoFrame, "displayWidth" | "displayHeight"> & Pick<ImageBitmap, "width" | "height">
    >;
    const bytes = textureBytes({ w: displayWidth ?? width ?? 0, h: displayHeight ?? height ?? 0 });
    this.total += bytes - (this.held.get(key)?.bytes ?? 0);
    this.held.delete(key);
    this.held.set(key, { bytes, kind });
    this.trim(this.decoders(), key);
  }

  /** What this turn draws, whether it is here yet or not, and what will be drawn in a moment. */
  look(onCanvas: ReadonlySet<string>, comingUp: ReadonlySet<string>): void {
    this.onCanvas = onCanvas;
    this.comingUp = comingUp;
    for (const key of [...comingUp, ...onCanvas]) {
      const one = this.held.get(key);
      if (!one) continue;
      this.held.delete(key);
      this.held.set(key, one);
    }
    this.trim(this.decoders());
  }

  /** What the textures on the canvas take, without those `apart` says yes to. */
  drawnBytes(apart: (key: string) => boolean = () => false): Record<TextureKind, number> {
    const sum = { caption: 0, picture: 0 };
    for (const key of this.onCanvas) {
      const one = this.held.get(key);
      if (one && !apart(key)) sum[one.kind] += one.bytes;
    }
    return sum;
  }

  /** Make room for decoders that hold `bytes` by dropping what is not on the canvas. False, with nothing dropped, when what is
   *  on it leaves too little for them. */
  makeRoom(bytes: number): boolean {
    const { caption, picture } = this.drawnBytes();
    if (caption + picture + bytes > this.budget) return false;
    this.trim(bytes);
    return true;
  }

  /** Whether a picture that is not on the canvas can be held without dropping one for it that is wanted as much. One that comes
   *  up takes the room of what does not, never that of another one that does. */
  hasRoomFor(bytes: number, comesUp = false): boolean {
    let off = bytes;
    let all = bytes + this.decoders();
    for (const [key, one] of this.held) {
      const drawn = this.onCanvas.has(key);
      const kept = one.kind === "picture" && this.comingUp.has(key);
      if (comesUp && !drawn && !kept) continue;
      all += one.bytes;
      if (!drawn && one.kind === "picture") off += one.bytes;
    }
    return off <= this.budget * OFF_CANVAS.picture && all <= this.budget;
  }

  /** Drop the textures `match` says yes to, for whoever put them there. */
  drop(match: (key: string) => boolean): void {
    this.dropAll([...this.held.keys()].filter(match));
  }

  private offCanvas(): Record<TextureKind, number> {
    const sum = { caption: 0, picture: 0 };
    for (const [key, { bytes, kind }] of this.held) if (!this.onCanvas.has(key)) sum[kind] += bytes;
    return sum;
  }

  /** Drop what is over the budget beside decoders that hold `decoders`, except `fresh`: whoever put it has not heard yet that it
   *  is there. */
  private trim(decoders: number, fresh?: string): void {
    const { budget } = this;
    const off = this.offCanvas();
    let total = this.total + decoders;
    const tooMuch = (kind: TextureKind): boolean =>
      off[kind] > budget * OFF_CANVAS[kind] || (off[kind] > 0 && total > budget);
    if (!tooMuch("caption") && !tooMuch("picture")) return;
    const rank = ([key, { kind }]: [string, Held]): number =>
      (this.comingUp.has(key) ? 2 : 0) + (kind === "picture" ? 1 : 0);
    const gone: string[] = [];
    for (const [key, { bytes, kind }] of [...this.held]
      .filter(([key]) => key !== fresh && !this.onCanvas.has(key))
      .sort((a, b) => rank(a) - rank(b))) {
      if (!tooMuch(kind)) continue;
      gone.push(key);
      off[kind] -= bytes;
      total -= bytes;
    }
    this.dropAll(gone);
    for (const key of gone) this.onDropped(key);
  }

  private dropAll(keys: string[]): void {
    if (!keys.length) return;
    const gone = new Set(keys);
    for (const key of gone) {
      this.total -= this.held.get(key)?.bytes ?? 0;
      this.held.delete(key);
    }
    this.renderer()?.dropTextures((key) => gone.has(key));
  }
}
