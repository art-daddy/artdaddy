// When the lighter copies of the open project (preview/lighterCopy.ts) are made: in the background, one at a time, and
// only while nothing anybody waits for needs this PC.
//
//  - Only with the switch on (preview/lighterSwitch.ts), for the videos on the timeline, the one under the playhead first.
//  - After everything else that runs a command on this PC, and never beside it: an export, a look, a transcription, a
//    loudness measurement, an import, a copy the preview cannot do without (tools/workGate.ts).
//  - Any of these that starts STOPS the one being made, and waits until it is gone. It is made from the start when they
//    are over: nobody waits for it, and somebody does for them.
//  - None is started while the PC runs on its battery. One that is being made when the plug is pulled is finished: it
//    would cost the battery more to make it from the start later.
//  - A file is settled once while it is what it was, so one that fails is not tried again and again. One that was
//    replaced where it lies is another file.
//  - It ends once the project's copies fill the space they may take (tools/appCache.ts), so the last do not push out the
//    first, to be made again at every opening.
import { type Battery, batteryOf } from "../platform/battery";
import {
  announceLighterCopies,
  lighterCopiesOn,
  onLighterCopiesChanged,
} from "../preview/lighterSwitch";
import type { LighterOutcome, LighterResult } from "../preview/lighterMaker";
import { LIGHTER_BUDGET_BYTES } from "../tools/appCache";
import { backgroundTurn, copyMustWait, onCopiesGiveWay } from "../tools/workGate";

export interface LighterLaneDeps {
  /** Make the copy of one video (preview/lighterMaker.ts), until `signal` aborts. */
  make: (source: string, signal: AbortSignal) => Promise<LighterResult>;
  /** What the file of a video looks like now (preview/lighterCopy.ts `lookedLike`). */
  look: (source: string) => Promise<string | null>;
  /** Whether a copy the preview cannot do without is being made or waits to be. */
  needed: () => boolean;
}

/** The share of the space the copies of one project may fill: what is left after the oldest are let go. */
const FULL = 0.9;

/** The files that are settled are looked at again at most this often. */
const LOOK_AGAIN_MS = 3_000;

export class LighterLane {
  private readonly life = new AbortController();
  private readonly unlisten: ReadonlyArray<() => void>;
  private wanted: readonly string[] = [];
  /** The files with nothing left to do for them, each with what it looked like right before it was asked for. */
  private readonly settled = new Map<
    string,
    { looked: string | null; outcome: LighterOutcome; bytes: number }
  >();
  /** The files that could not be done yet, until {@link stir}. */
  private readonly later = new Set<string>();
  private job: AbortController | null = null;
  private running = false;
  private lookedAt = 0;
  private due = true;
  /** Undefined until it was asked for, null where the PC does not say. */
  private battery: Battery | null | undefined;
  private readonly plugged = (): void => this.stir();

  constructor(private readonly deps: LighterLaneDeps) {
    this.unlisten = [
      onCopiesGiveWay(() => this.stop()),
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
    this.due = true;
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
    this.battery?.removeEventListener("chargingchange", this.plugged);
  }

  private get off(): boolean {
    return this.life.signal.aborted || !lighterCopiesOn();
  }

  private next(): string | null {
    if (this.off || this.battery?.charging === false || this.deps.needed()) return null;
    const bytes = [...this.settled.values()].reduce((n, done) => n + done.bytes, 0);
    if (bytes >= LIGHTER_BUDGET_BYTES * FULL) return null;
    return this.wanted.find((s) => !this.settled.has(s) && !this.later.has(s)) ?? null;
  }

  private async run(): Promise<void> {
    if (this.running || this.off) return;
    this.running = true;
    try {
      if (this.battery === undefined) {
        this.battery = await batteryOf();
        if (!this.life.signal.aborted)
          this.battery?.addEventListener("chargingchange", this.plugged);
      }
      for (;;) {
        await this.lookAgain();
        if (this.next() === null) {
          if (this.due && !this.off) continue; // stirred while it looked
          return;
        }
        const release = await backgroundTurn("lighter", this.life.signal);
        if (!release) return;
        try {
          // The wait can be long, so which file it is for is asked now; and work that goes first may have started since
          // the turn was given, which had nothing to stop yet.
          const source = copyMustWait() ? null : this.next();
          if (source !== null) await this.one(source);
        } finally {
          release();
        }
      }
    } finally {
      this.running = false;
    }
  }

  /** The files that have a copy, or failed, and were written since are not settled any more. */
  private async lookAgain(): Promise<void> {
    if (!this.due && Math.abs(Date.now() - this.lookedAt) < LOOK_AGAIN_MS) return;
    this.due = false;
    for (const source of this.wanted) {
      const done = this.settled.get(source);
      if (!done || done.outcome === "not-needed") continue;
      if ((await this.look(source)) !== done.looked) this.settled.delete(source);
    }
    this.lookedAt = Date.now();
  }

  private look(source: string): Promise<string | null> {
    return this.deps.look(source).catch(() => null);
  }

  private async one(source: string): Promise<void> {
    const job = new AbortController();
    this.job = job;
    let looked: string | null = null;
    try {
      looked = await this.look(source);
      const { outcome, bytes } = await this.deps.make(source, job.signal);
      if (job.signal.aborted && outcome !== "made") return; // it stays wanted
      if (outcome === "later") {
        this.later.add(source);
        return;
      }
      this.settled.set(source, { looked, outcome, bytes });
      if (outcome === "made") announceLighterCopies();
    } catch (error) {
      this.settled.set(source, { looked, outcome: "failed", bytes: 0 });
      console.warn("[lighter] a copy could not be made", error);
    } finally {
      this.job = null;
    }
  }
}
