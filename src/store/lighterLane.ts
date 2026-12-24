// When the lighter copies of the open project (preview/lighterCopy.ts) are made: in the background, one at a time, and
// only while nothing anybody waits for needs this PC.
//
//  - Only with the switch on (preview/lighterSwitch.ts), for the videos on the timeline, the one under the playhead first.
//  - After every copy the preview cannot do without, and never beside an export, a look, a transcription or a loudness
//    measurement that is under way (tools/workGate.ts).
//  - An export that starts and a copy the preview cannot do without STOP the one being made. It is made from the start
//    when they are over: nobody waits for it, and somebody does for them.
//  - A file is settled once while its project is open, so a file that fails is not tried again and again.
//  - It ends once the project's copies fill the space they may take (tools/appCache.ts), so the last do not push out the
//    first, to be made again at every opening.
import {
  announceLighterCopies,
  lighterCopiesOn,
  onLighterCopiesChanged,
} from "../preview/lighterSwitch";
import type { LighterResult } from "../preview/lighterMaker";
import { LIGHTER_BUDGET_BYTES } from "../tools/appCache";
import { backgroundTurn, exportsBusyNow, onExportsBusy } from "../tools/workGate";

export interface LighterLaneDeps {
  /** Make the copy of one video (preview/lighterMaker.ts), until `signal` aborts. */
  make: (source: string, signal: AbortSignal) => Promise<LighterResult>;
  /** Whether a copy the preview cannot do without is being made or waits to be. */
  needed: () => boolean;
}

/** The share of the space the copies of one project may fill: what is left after the oldest are let go. */
const FULL = 0.9;

export class LighterLane {
  private readonly life = new AbortController();
  private readonly unlisten: ReadonlyArray<() => void>;
  private wanted: readonly string[] = [];
  /** The files with nothing left to do for them while the project is open. */
  private readonly settled = new Set<string>();
  /** The files that could not be done yet, until {@link stir}. */
  private readonly later = new Set<string>();
  private job: AbortController | null = null;
  private running = false;
  private bytes = 0;

  constructor(private readonly deps: LighterLaneDeps) {
    this.unlisten = [
      onExportsBusy((busy) => {
        if (busy) this.stop();
      }),
      onLighterCopiesChanged(() => {
        if (lighterCopiesOn()) this.stir();
        else this.stop();
      }),
    ];
  }

  /** The videos on the timeline, the one wanted first at the front. */
  feed(sources: readonly string[]): void {
    this.wanted = sources;
    void this.run();
  }

  /** Something that held a file back may be over: look at all that is left again. */
  stir(): void {
    this.later.clear();
    void this.run();
  }

  /** Stop the one being made. It stays wanted. */
  stop(): void {
    this.job?.abort();
  }

  dispose(): void {
    this.life.abort();
    this.stop();
    for (const off of this.unlisten) off();
  }

  private next(): string | null {
    if (this.life.signal.aborted || !lighterCopiesOn() || this.deps.needed()) return null;
    if (this.bytes >= LIGHTER_BUDGET_BYTES * FULL) return null;
    return this.wanted.find((s) => !this.settled.has(s) && !this.later.has(s)) ?? null;
  }

  private async run(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      while (this.next() !== null) {
        const release = await backgroundTurn("lighter", this.life.signal);
        if (!release) return;
        try {
          // The wait can be long, so which file it is for is asked now; and an export may have started since the turn
          // was given, which had nothing to stop yet.
          const source = exportsBusyNow() ? null : this.next();
          if (source !== null) await this.one(source);
        } finally {
          release();
        }
      }
    } finally {
      this.running = false;
    }
  }

  private async one(source: string): Promise<void> {
    const job = new AbortController();
    this.job = job;
    try {
      const { outcome, bytes } = await this.deps.make(source, job.signal);
      if (job.signal.aborted && outcome !== "made") return; // it stays wanted
      if (outcome === "later") {
        this.later.add(source);
        return;
      }
      this.settled.add(source);
      this.bytes += bytes;
      if (outcome === "made") announceLighterCopies();
    } catch (error) {
      this.settled.add(source);
      console.warn("[lighter] a copy could not be made", error);
    } finally {
      this.job = null;
    }
  }
}
