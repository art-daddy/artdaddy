// What the first picture of each video waited for, counted on this PC (art-daddy/backlog#277).
//
// Some people looked at an empty stage for a minute and more after opening a project, on graphics chips
// the lab has none of. That the first picture took 77 seconds was known; where they went was not: the
// smaller copy, the decoder's start, a decoder that gave nothing out, the drawing. So the wait is cut
// into the steps below, each with its own time. firstPictureLog.ts writes them to the app's own log.
//
// Pure: no clock, no timer, no file. What it gives out is words and numbers: no name, path or id.
import { CHIP_MAKERS, type ChipMaker } from "../timeline/exportEncoder";

/** What the page waits for before the preview's worker can begin. */
export const PAGE_WAITS = [
  "look_up", // where the file is
  "checks", // which videos this PC plays rightly, found out once a session
  "offline", // its file, which is not where the project has it
  "copy_turn", // its smaller copy, which nobody makes now: others come first, it is looked at, or it failed
  "copy", // that copy being made
  "start", // the worker, which has its address and has said nothing of it yet
] as const;
/** What the worker waits for after that, in the order it happens. */
export const WORKER_WAITS = [
  "index", // the list of the file's pictures
  "read", // the stored bytes of the first of them
  "decoder", // a decoder that has been handed them and has not begun
  "first_frame", // any picture at all out of it
  "this_frame", // the one under the playhead, now that others are out
  "draw", // the stage: the picture is there
] as const;
export type WorkerWait = (typeof WORKER_WAITS)[number];
export type Wait = (typeof PAGE_WAITS)[number] | WorkerWait;
/** Why the worker has no address for a video. */
export type NoAddress = Extract<Wait, "offline" | "copy_turn">;

/** What the worker says of a video under the playhead: that it has no address for it (the page knows
 *  why), what it waits for, that it is drawn, or that the playhead has left it. */
export type Step = "address" | WorkerWait | "drawn" | "left";

export type Chip = ChipMaker | "qualcomm" | "software" | "other" | "unknown";
export type DecoderKind = "hardware" | "software" | "unknown";
export type SizeWord = "720p" | "1080p" | "1440p" | "4k" | "bigger";

/** What was drawn: its codec family (`avc1`), its size, what decoded it, and how many pictures that
 *  decoder keeps back (heldFrames.ts). */
export interface PictureFacts {
  codec?: string;
  size?: SizeWord;
  decoder?: DecoderKind;
  kept?: number;
}
export interface SourceFacts extends PictureFacts {
  /** It was on the project's first timeline (`open`), or came onto one after that (an import). */
  from?: "open" | "later";
  /** The type of its file (`mov`), the original's also where a copy plays. */
  file?: string;
  /** It plays from its smaller copy. */
  copy?: boolean;
  /** Why the preview could not show it (previewFailure.ts), where that was said while it waited. */
  failure?: string;
}
export interface FirstPicture extends SourceFacts {
  /** From the moment it was wanted: the sum of `waits`. */
  ms: number;
  waits: Partial<Record<Wait, number>>;
  /** What it still waits for; absent once it is drawn. */
  on?: Wait;
}

/** A picture that has not come is told after ten seconds, a minute, ten minutes and an hour: whoever
 *  gives up closes the app, and nothing would be written. */
export const LATE_AFTER_MS = [10_000, 60_000, 600_000, 3_600_000] as const;

/** The clock the page and its worker share: each counts from its own start, and this adds it. */
export const sharedNow = (): number =>
  typeof performance === "undefined" ? Date.now() : performance.timeOrigin + performance.now();

interface Waiting {
  on: Wait;
  since: number | null; // when somebody began to wait for it; null: nobody does
  counted: number; // up to here its time is in `waits`
  waits: Partial<Record<Wait, number>>;
  facts: SourceFacts;
  told: number; // how many of LATE_AFTER_MS are behind it
  drawn: boolean;
}

/** A stopwatch for each video of one open project. What is said of any other is not heard. */
export class FirstPictures {
  private readonly all = new Map<string, Waiting>();

  add(source: string, facts: SourceFacts): void {
    if (this.all.has(source)) return;
    this.all.set(source, {
      on: "look_up",
      since: null,
      counted: 0,
      waits: {},
      facts: { ...facts },
      told: 0,
      drawn: false,
    });
  }

  /** From `at` on, `source` waits for `on`. That counts only while somebody waits to see it. */
  waits(source: string, on: Wait, at: number): void {
    const w = this.all.get(source);
    if (!w) return;
    this.count(w, at);
    w.on = on;
  }

  /** The playhead is on `source`: the wait for it begins, unless it has. */
  wanted(source: string, at: number): void {
    const w = this.all.get(source);
    if (w?.since === null) w.since = w.counted = Math.round(at);
  }

  /** The playhead went elsewhere before it came. The next wait for it starts at zero. */
  left(source: string): void {
    const w = this.all.get(source);
    if (w && !w.drawn) Object.assign(w, { since: null, waits: {}, told: 0 });
  }

  knows(source: string, facts: SourceFacts): void {
    Object.assign(this.all.get(source)?.facts ?? {}, facts);
  }

  /** It is drawn: what it waited for, the first time. */
  drawn(source: string, at: number): FirstPicture | null {
    const w = this.all.get(source);
    if (!w || w.drawn || w.since === null) return null;
    this.count(w, at);
    w.drawn = true;
    return { ms: w.counted - w.since, waits: w.waits, ...w.facts };
  }

  /** Those that by `at` have been waited for beyond the next of LATE_AFTER_MS. */
  late(at: number): FirstPicture[] {
    const out: FirstPicture[] = [];
    for (const w of this.all.values()) {
      if (w.drawn || w.since === null) continue;
      const waited = at - w.since;
      const behind = LATE_AFTER_MS.filter((ms) => waited >= ms).length;
      if (behind <= w.told) continue;
      w.told = behind;
      this.count(w, at);
      out.push({ ms: w.counted - w.since, on: w.on, waits: { ...w.waits }, ...w.facts });
    }
    return out;
  }

  /** When `late` next has something to say, or null. */
  nextLate(): number | null {
    let next = Infinity;
    for (const { drawn, since, told } of this.all.values())
      if (!drawn && since !== null && told < LATE_AFTER_MS.length)
        next = Math.min(next, since + LATE_AFTER_MS[told]);
    return next < Infinity ? next : null;
  }

  /** The videos somebody waits for. */
  waiting(): string[] {
    return [...this.all].filter(([, w]) => !w.drawn && w.since !== null).map(([source]) => source);
  }

  forget(source: string): void {
    this.all.delete(source);
  }

  clear(): void {
    this.all.clear();
  }

  private count(w: Waiting, at: number): void {
    if (w.since === null || w.drawn) return;
    const to = Math.max(w.counted, Math.round(at)); // the two threads' clocks can differ by a hair
    if (to > w.counted) w.waits[w.on] = (w.waits[w.on] ?? 0) + to - w.counted;
    w.counted = to;
  }
}

/** The worker's half: how far the first picture of each video under the playhead has got, each step
 *  said once. After a seek the decoder can have to begin again: that is another `run`, which goes
 *  through the steps from the start, and the picture awaited is still the first. */
export class PictureSteps {
  private readonly at = new Map<string, { place: number; run: number | undefined }>();

  constructor(private readonly say: (source: string, step: Step) => void) {}

  reached(source: string, step: "address" | WorkerWait, run?: number): void {
    const place = step === "address" ? -1 : WORKER_WAITS.indexOf(step);
    const last = this.at.get(source);
    if (last && last.run === run && place <= last.place) return;
    this.at.set(source, { place, run });
    if (place !== last?.place) this.say(source, step);
  }

  /** Only these are under the playhead now. */
  only(visible: ReadonlySet<string>): void {
    for (const source of this.at.keys()) {
      if (visible.has(source)) continue;
      this.at.delete(source);
      this.say(source, "left");
    }
  }

  /** It is read from another address: how far the old one got does not count. */
  again(source: string): void {
    this.at.delete(source);
  }
}

/** The maker of the graphics chip, out of the name WebGL has for what it draws with. Never the model. */
export function chipMaker(name: string): Chip {
  const words = name.toLowerCase();
  if (!words) return "unknown";
  if (/swiftshader|llvmpipe|softpipe|basic render/.test(words)) return "software";
  if (/radeon/.test(words)) return "amd";
  if (/geforce|quadro/.test(words)) return "nvidia";
  if (/adreno|qualcomm/.test(words)) return "qualcomm";
  return CHIP_MAKERS.find((maker) => new RegExp(`\\b${maker}\\b`).test(words)) ?? "other";
}

/** What decoded a picture, by how its pixels are stored. In Chrome the graphics chip's decoder gives
 *  NV12, or a layout it does not tell, and the processor's gives separate planes. Safari says nothing. */
export function decoderKind(format: string | null | undefined, chrome: boolean): DecoderKind {
  if (!chrome || format === undefined) return "unknown";
  return format === null || format === "NV12" ? "hardware" : "software";
}

/** A picture's size, by its longer side. */
export function sizeWord(w: number, h: number): SizeWord {
  const long = Math.max(w, h);
  if (long <= 1280) return "720p";
  if (long <= 1920) return "1080p";
  if (long <= 2560) return "1440p";
  return long <= 4096 ? "4k" : "bigger";
}
