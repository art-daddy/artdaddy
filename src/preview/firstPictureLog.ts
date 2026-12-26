// The page's half of what each first picture waited for (firstPicture.ts), and where it goes: a line in
// the app's own log on this PC once a video is drawn, or has been waited for too long. Nothing here
// sends anything, and no line has a name, a path or an id in it.
//
//   first picture {"ms":1210,"waits":{"look_up":363,"start":12,"index":41,"read":9,"first_frame":781,"draw":4},...}
//   no picture yet {"ms":60000,"on":"copy","waits":{"look_up":20,"copy_turn":310,"copy":59670},...}
import { FirstPictures, type Chip, type FirstPicture, type NoAddress } from "./firstPicture";
import { type PreviewPicture, timelineSources } from "./protocol";
import { buildScene } from "./scene";
import { extOf, VIDEO_EXTS } from "../media/formats";
import { jobFor, useProxyJobs } from "../store/proxyJobs";
import type { Timeline } from "../timeline/model";

/** For one open project: 30 KB at most. */
const MOST_LINES = 100;
/** Where the smaller copies are kept (proxyPaths.ts), as an address has it. */
const COPY = /cache(%2F|%5C|\/|\\)proxies/i;

const videosOf = (timeline: Timeline): Set<string> => new Set(timelineSources(timeline, "video"));

/** The videos the stage draws at `playhead`. None where the timeline cannot be read: the worker meets
 *  the same one and says what is wrong with it. */
const under = (timeline: Timeline, playhead: number): Set<string> => {
  try {
    return new Set(buildScene(timeline, playhead, new Map()).layers.map((layer) => layer.source));
  } catch {
    return new Set();
  }
};

const fileWord = (path: string): string => {
  const ext = extOf(path);
  return (VIDEO_EXTS as readonly string[]).includes(ext) ? ext : "other";
};

export class FirstPictureLog {
  private readonly pictures = new FirstPictures();
  /** Those the worker has an address for: its word counts from then on, not the page's. */
  private readonly addressed = new Set<string>();
  /** Those whose file is there and that have no address: they wait for their smaller copy. */
  private readonly uncopied = new Set<string>();
  /** Those the worker has not come to yet: until then the page guesses which are under the playhead. */
  private readonly unheard = new Set<string>();
  private told = false; // the worker has the timeline they are on
  private opened: ReadonlySet<string> | null = null;
  private chip: Chip = "unknown";
  private lines = 0;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private readonly unsubscribe = useProxyJobs.subscribe(() => this.copying());

  constructor(
    private readonly write: (line: string) => void,
    private readonly now: () => number,
  ) {}

  graphics(chip: Chip): void {
    this.chip = chip;
  }

  /** The page begins to look up where the videos of `timeline` are. */
  lookUp(timeline: Timeline, playhead: number): void {
    const videos = videosOf(timeline);
    this.opened ??= videos;
    this.told = false;
    for (const source of videos) {
      if (this.addressed.has(source)) continue;
      this.pictures.add(source, { from: this.opened.has(source) ? "open" : "later" });
      this.pictures.waits(source, "look_up", this.now());
      this.uncopied.delete(source);
      this.unheard.add(source);
    }
    this.moved(timeline, playhead);
  }

  /** The playhead moved, maybe before the worker has a timeline to say what it is on. */
  moved(timeline: Timeline, playhead: number): void {
    if (this.unheard.size === 0) return;
    const on = under(timeline, playhead);
    for (const source of this.unheard) {
      if (on.has(source)) this.pictures.wanted(source, this.now());
      else this.pictures.left(source);
    }
    this.arm();
  }

  /** The worker has drawn. Where it has the timeline, it named the videos that are waited for. */
  drew(): void {
    if (this.told) this.unheard.clear();
  }

  /** Within that look-up: it waits for the session's checks, or no longer does. */
  checks(source: string, waiting: boolean): void {
    if (!this.addressed.has(source))
      this.pictures.waits(source, waiting ? "checks" : "look_up", this.now());
  }

  /** Within that look-up, or a moment after it: `source` has no address, and why. */
  noAddress(source: string, why: NoAddress): void {
    this.addressed.delete(source);
    this.pictures.waits(source, why, this.now());
    if (why !== "copy_turn") return;
    this.uncopied.add(source);
    this.copying(); // it may be in the making
  }

  /** What the look-up found, as the worker is told it: `files` are the originals' paths, `lighter` the sources that
   *  play from a lighter copy (lighterCopy.ts). In `timeline` a still that was stored as a video is a still. */
  found(
    timeline: Timeline,
    urls: Readonly<Record<string, string>>,
    files: ReadonlyMap<string, string>,
    lighter: Readonly<Record<string, unknown>> = {},
  ): void {
    const videos = videosOf(timeline);
    for (const source of this.unheard)
      if (!videos.has(source)) {
        this.unheard.delete(source);
        this.pictures.forget(source);
      }
    for (const source of videos) {
      const [url, file] = [urls[source], files.get(source)];
      if (file) this.pictures.knows(source, { file: fileWord(file) });
      if (url) {
        this.pictures.knows(source, { copy: lighter[source] !== undefined || COPY.test(url) });
        if (!this.addressed.has(source)) this.pictures.waits(source, "start", this.now());
        this.addressed.add(source);
      } else if (this.addressed.delete(source)) {
        this.pictures.waits(source, "look_up", this.now()); // it had one: `noAddress` will say why no longer
      }
    }
    this.told = true;
  }

  /** The worker's word on a video under the playhead. */
  heard({ source, step, at, facts }: PreviewPicture): void {
    this.unheard.delete(source);
    if (step === "left") this.pictures.left(source);
    else if (step === "drawn") {
      this.pictures.knows(source, facts ?? {});
      const picture = this.pictures.drawn(source, at);
      if (picture) this.line("first picture", picture);
    } else {
      this.pictures.wanted(source, at);
      // What it says of an address that is gone by now comes too late.
      if (step !== "address" && this.addressed.has(source)) this.pictures.waits(source, step, at);
    }
    this.arm();
  }

  /** `source` could not be shown, and why (a word of PREVIEW_FAILURES); none named: the preview as a whole. */
  failed(source: string, failure: string | undefined): void {
    for (const one of source ? [source] : this.pictures.waiting())
      this.pictures.knows(one, { failure });
  }

  /** Another project. */
  reset(): void {
    this.pictures.clear();
    for (const set of [this.addressed, this.uncopied, this.unheard]) set.clear();
    this.opened = null;
    this.lines = 0;
    this.arm();
  }

  dispose(): void {
    this.reset();
    this.unsubscribe();
  }

  /** Which of the copies waited for are being made now. */
  private copying(): void {
    const { jobs } = useProxyJobs.getState();
    for (const source of this.uncopied)
      this.pictures.waits(source, jobFor(jobs, source) ? "copy" : "copy_turn", this.now());
  }

  /** Wake when the next picture has been waited for too long. */
  private arm(): void {
    if (this.timer !== null) clearTimeout(this.timer);
    const due = this.pictures.nextLate();
    this.timer = null;
    if (due === null) return;
    this.timer = setTimeout(
      () => {
        for (const picture of this.pictures.late(Math.max(due, this.now())))
          this.line("no picture yet", picture);
        this.arm();
      },
      Math.max(0, due - this.now()),
    );
  }

  private line(what: string, picture: FirstPicture): void {
    if (this.lines++ < MOST_LINES)
      this.write(`${what} ${JSON.stringify({ ...picture, chip: this.chip })}`);
  }
}
