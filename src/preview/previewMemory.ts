// Everything the preview holds in pictures, counted in one place before it is asked for (art-daddy/backlog#500).
//
// Whoever needs a decoder, a picture in memory or a texture claims the room for it here first, and gives it back when it is
// gone. A claim that does not fit is refused: that picture is shown smaller, or later. So what is held never goes over the
// budget, whatever is on the canvas. Room is made here too, and nowhere else: textures that are not on the canvas go, the one
// seen longest ago first, and then those on it are made smaller, as far as nobody can see.
import { displaySize, UPRIGHT, type Orientation } from "./orientation";
import { smaller, textureBytes, timesSmaller, type Size } from "./previewBudget";
import type { PreviewRenderer } from "./renderer";

/** A caption is drawn again in a moment. A picture has to be read from the disk, or decoded. */
export type TextureKind = "caption" | "picture";

/** What something is claimed for: the canvas as it is now, a decoder, what comes on the canvas in a moment, or just in case.
 *  Room is made for the first two at the cost of the others, for the third only from what is not coming up itself, and for
 *  the last not at all. */
export type Want = "canvas" | "decoder" | "soon" | "spare";

export interface Weight {
  /** What it takes beside its texture: a decoder's pictures, a bitmap on its way. */
  bytes: number;
  /** The texture it fills, and what that takes. */
  key?: string;
  texture?: number;
}

/** The part of the budget that textures off the canvas may take: enough to go back and forth without reading them again, while
 *  a long project does not fill it. */
const OFF_CANVAS: Record<TextureKind, number> = { caption: 1 / 16, picture: 1 / 2 };

/** The part of the budget only the canvas and the decoders may use up. The next word of a caption finds room in it, and so does
 *  the smaller copy of a texture while the large one is still there. */
const SPARE = 1 / 16;

/** Turns the others leave room for something that was refused: longer than a closed decoder takes to give its memory back.
 *  What is not there by then never will be. */
const WAIT_TURNS = 120;

interface Held {
  /** As it is stored: turned as in its file, and `times` smaller than its picture. */
  size: Size;
  orientation: Orientation;
  times: number;
  kind: TextureKind;
}

interface Refused {
  bytes: number;
  want: Want;
  since: number;
  turn: number;
}

export class PreviewMemory {
  /** Least recently on the canvas first. */
  private readonly held = new Map<string, Held>();
  private readonly claims = new Map<object, Weight & { want: Want }>();
  private closing: Array<{ bytes: number; turns: number }> = [];
  /** What the canvas or a decoder asked for and did not get on this turn or the last, by its texture or its owner. */
  private readonly refused = new Map<unknown, Refused>();
  private drawn: ReadonlyMap<string, Size> = new Map();
  private comingUp: ReadonlySet<string> = new Set();
  private turnNo = 0;

  constructor(
    private readonly renderer: () => PreviewRenderer | null,
    /** What the whole preview may hold. */
    readonly budget: number,
    /** Hears of a texture that went to make room. */
    private readonly onDropped: (key: string) => void,
  ) {}

  /** Everything held or promised now. */
  get bytes(): number {
    let sum = 0;
    for (const bytes of this.textures().values()) sum += bytes;
    for (const { bytes } of this.claims.values()) sum += bytes;
    for (const { bytes } of this.closing) sum += bytes;
    return sum;
  }

  /** Whether something the canvas needs waits for room: nothing else may take any then. */
  get short(): boolean {
    return [...this.refused.values()].some((one) => this.waitedFor(one));
  }

  has(key: string): boolean {
    return this.held.has(key);
  }

  /** How many times smaller than its picture the texture `key` is. */
  timesOf(key: string): number {
    return this.held.get(key)?.times ?? 1;
  }

  /** How many times smaller a picture of `size` may be under `key`, for what is drawn of it now. */
  least(key: string, size: Size): number {
    const drawn = this.drawn.get(key);
    return drawn ? timesSmaller(size, drawn) : 1;
  }

  /** What the texture `key` takes when it is made as small as what is drawn of it allows. */
  standing(key: string): number {
    const one = this.held.get(key);
    return one ? textureBytes(smaller(one.size, this.tooFine(key, one))) : 0;
  }

  /** The draw loop has turned. */
  turn(): void {
    this.turnNo += 1;
    this.closing = this.closing.filter((one) => --one.turns > 0);
    for (const [what, { turn }] of this.refused)
      if (turn < this.turnNo - 1) this.refused.delete(what);
  }

  /** Promise `owner` room for `weight`, in place of what it had. False, with nothing changed, when it is not there. */
  claim(owner: object, weight: Weight, want: Want): boolean {
    const before = this.claims.get(owner);
    const inUse = this.bytes;
    const what = weight.key ?? owner;
    this.claims.set(owner, { ...weight, want });
    if (this.makeRoom(want, inUse)) {
      this.refused.delete(what);
      return true;
    }
    if (before) this.claims.set(owner, before);
    else this.claims.delete(owner);
    if (want === "canvas" || want === "decoder")
      this.refused.set(what, {
        bytes: weight.bytes + (weight.texture ?? 0),
        want,
        since: this.refused.get(what)?.since ?? this.turnNo,
        turn: this.turnNo,
      });
    return false;
  }

  /** `owner` is done with it. What it held beside its texture is back after `turns`. */
  release(owner: object, turns = 0): void {
    const claim = this.claims.get(owner);
    if (!claim) return;
    this.claims.delete(owner);
    if (turns > 0) this.closing.push({ bytes: claim.bytes, turns });
  }

  /** Upload `image` as the texture `key`. False, with nothing changed, when there is no room for it. */
  put(
    key: string,
    image: TexImageSource,
    kind: TextureKind,
    ...stored: [orientation?: Orientation, times?: number]
  ): boolean {
    const renderer = this.renderer();
    if (!renderer) return false;
    const { displayWidth, displayHeight, width, height } = image as Partial<
      Pick<VideoFrame, "displayWidth" | "displayHeight"> & Pick<ImageBitmap, "width" | "height">
    >;
    const size = { w: displayWidth ?? width ?? 0, h: displayHeight ?? height ?? 0 };
    const texture = textureBytes(size);
    const own = {};
    const promised = this.textures().get(key) ?? 0;
    const want = this.drawn.has(key) ? "canvas" : "spare";
    if (promised < texture && !this.claim(own, { bytes: 0, key, texture }, want)) return false;
    try {
      renderer.setTexture(key, image, ...stored);
    } finally {
      this.claims.delete(own);
    }
    const [orientation = UPRIGHT, times = 1] = stored;
    this.held.delete(key);
    this.held.set(key, { size, orientation, times, kind });
    return true;
  }

  /** What this turn draws, whether it is here yet or not, and how large; and what will be drawn in a moment, the nearest first. */
  look(drawn: ReadonlyMap<string, Size>, comingUp: ReadonlySet<string>): void {
    this.drawn = drawn;
    this.comingUp = comingUp;
    // The nearest of what comes up is renewed last of them, so that it goes last.
    for (const key of [...[...comingUp].reverse(), ...drawn.keys()]) {
      const one = this.held.get(key);
      if (!one) continue;
      this.held.delete(key);
      this.held.set(key, one);
    }
    const over = { caption: 0, picture: 0 };
    for (const [key, { size, kind }] of this.held)
      if (!drawn.has(key)) over[kind] += textureBytes(size);
    for (const kind of ["caption", "picture"] as const)
      over[kind] -= this.budget * OFF_CANVAS[kind];
    const going = this.offCanvas().filter((key) => {
      const { size, kind } = this.held.get(key)!;
      if (over[kind] <= 0) return false;
      over[kind] -= textureBytes(size);
      return true;
    });
    this.throwOut(going);
  }

  /** The project was changed, and what the next turn draws of it is not known yet: `comingUp` has that too, the nearest first. */
  expect(comingUp: ReadonlySet<string>): void {
    this.look(this.drawn, comingUp);
  }

  /** What is left for the decoders of the layers whose textures are `own`, and for those textures, beside everything else that is
   *  on the canvas or on its way there: `most` at all, and `fair` when the next words and frames are to find room as well. */
  roomBeside(own: ReadonlySet<string>): { most: number; fair: number } {
    let stays = 0;
    let passes = 0;
    for (const key of this.drawn.keys()) {
      if (own.has(key)) continue;
      if (this.held.get(key)?.kind === "caption") passes += this.standing(key);
      else stays += this.standing(key);
    }
    for (const { key, bytes, texture = 0, want } of this.claims.values()) {
      if (want !== "canvas") continue;
      if (key === undefined) stays += bytes;
      else passes += bytes + (own.has(key) || this.held.has(key) ? 0 : texture);
    }
    const claimed = this.claimed();
    for (const [what, one] of this.refused)
      if (one.want === "canvas" && this.waitedFor(one) && !claimed.has(what)) passes += one.bytes;
    const most = this.budget - stays - passes;
    return { most, fair: Math.min(most, this.budget * (1 - SPARE) - stays) };
  }

  /** Drop the textures `match` says yes to, for whoever put them there. */
  drop(match: (key: string) => boolean): void {
    const gone = new Set([...this.held.keys()].filter(match));
    if (!gone.size) return;
    for (const key of gone) this.held.delete(key);
    this.renderer()?.dropTextures((key) => gone.has(key));
  }

  /** The preview is closed. */
  clear(): void {
    this.held.clear();
    this.claims.clear();
    this.refused.clear();
    this.closing = [];
  }

  private waitedFor({ since }: Refused): boolean {
    return this.turnNo - since < WAIT_TURNS;
  }

  /** What each texture takes, or will: one that is about to be replaced counts as the larger of the two. */
  private textures(): Map<string, number> {
    const out = new Map<string, number>();
    for (const [key, { size }] of this.held) out.set(key, textureBytes(size));
    for (const { key, texture = 0 } of this.claims.values())
      if (key !== undefined) out.set(key, Math.max(out.get(key) ?? 0, texture));
    return out;
  }

  /** The textures somebody is about to fill. */
  private claimed(): Set<unknown> {
    return new Set([...this.claims.values()].map(({ key }) => key));
  }

  private tooFine(key: string, { size, orientation }: Held): number {
    return this.least(key, displaySize(size, orientation));
  }

  /** The textures that may go, in that order. */
  private offCanvas(): string[] {
    const claimed = this.claimed();
    const rank = (key: string): number =>
      this.held.get(key)!.kind === "caption" ? 0 : this.comingUp.has(key) ? 2 : 1;
    return [...this.held.keys()]
      .filter((key) => !this.drawn.has(key) && !claimed.has(key))
      .sort((a, b) => rank(a) - rank(b));
  }

  /** Bring everything held and promised, the newest claim included, inside the budget. `inUse` is what there was without that
   *  claim. False, with nothing dropped, when it cannot be. */
  private makeRoom(want: Want, inUse: number): boolean {
    const urgent = want === "canvas" || want === "decoder";
    const textures = this.textures();
    let over = this.bytes - this.budget * (urgent ? 1 : 1 - SPARE);
    let off = 0;
    if (!urgent) {
      for (const [key, bytes] of textures)
        if (!this.drawn.has(key) && this.held.get(key)?.kind !== "caption") off += bytes;
      off -= this.budget * OFF_CANVAS.picture;
    }
    if (over <= 0 && off <= 0) return true;
    if (want === "spare") return false;

    const going: string[] = [];
    let now = inUse;
    for (const key of this.offCanvas()) {
      if (over <= 0 && off <= 0) break;
      const caption = this.held.get(key)!.kind === "caption";
      if ((caption && over <= 0) || (want === "soon" && this.comingUp.has(key))) continue;
      const bytes = textures.get(key)!;
      going.push(key);
      over -= bytes;
      now -= bytes;
      if (!caption) off -= bytes;
    }
    const shrinking: Array<{ key: string; times: number }> = [];
    for (const { key, times, copy, gain } of over > 0 && urgent ? this.shrinkable() : []) {
      if (over <= 0) break;
      if (now + copy > this.budget) continue;
      shrinking.push({ key, times });
      over -= gain;
      now -= gain;
    }
    if (over > 0 || off > 0) return false;

    this.throwOut(going);
    for (const { key, times } of shrinking) {
      const one = this.held.get(key)!;
      const size = smaller(one.size, times);
      if (!this.renderer()?.shrinkTexture(key, size, times)) return false;
      this.held.set(key, { ...one, size, times: one.times * times });
    }
    return true;
  }

  /** The textures on the canvas that are finer than what is drawn of them, the one that gives the most first. */
  private shrinkable(): Array<{ key: string; times: number; copy: number; gain: number }> {
    const claimed = this.claimed();
    return [...this.held]
      .filter(([key]) => this.drawn.has(key) && !claimed.has(key))
      .map(([key, one]) => {
        const times = this.tooFine(key, one);
        const copy = textureBytes(smaller(one.size, times));
        return { key, times, copy, gain: textureBytes(one.size) - copy };
      })
      .filter(({ times }) => times > 1)
      .sort((a, b) => b.gain - a.gain);
  }

  private throwOut(keys: string[]): void {
    const gone = new Set(keys);
    this.drop((key) => gone.has(key));
    for (const key of keys) this.onDropped(key);
  }
}
