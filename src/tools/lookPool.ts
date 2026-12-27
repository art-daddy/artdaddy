// One pool for every process a look runs to make its frames, for the whole app (art-daddy/backlog#273).
//
// Why. Each look ran its frames four at a time, and the agent runs up to four reads at once, so four looks meant sixteen
// ffmpeg processes, each taking every decoder thread ffmpeg would give it. In the field four timeline looks started together
// on a 480x272 clip took 154 s; the same looks one at a time took 1.4 to 5.4 s a frame. Nothing was slow but the crowd.
//
// The rule: at most `LOOK_SLOTS` look processes run at once in the app (one per logical processor, from 4 to 16), whichever
// looks and tools they belong to, and at most `TIMELINE_LOOK_SLOTS` of them are timeline frames. A look's process waits for
// a slot in the order asked among its kind (a process whose kind is at its limit lets one of the other kind pass), and gives
// it back when it ends, however it ends. A look that is stopped while it waits never starts its process. Every look process
// is started as look work: on Windows the app starts it owned by the job that dies with the app and at full speed whatever
// the window does, as an export's (command.ts `launchForLook`, sidecar_run.rs). The pool changes when a frame is made,
// never what it shows.
//
// Two kinds, because their processes use the PC differently (measured on 15 Dec 2026, 16 logical processors, the lab's test
// set, testsets/looks). A media look's frame is one source, seeked and decoded, mostly on one processor: four media looks at
// once finished sooner as 16 processes of one decoder thread each than as 4 of 4. A timeline frame opens every layer's source
// (on the graphics chip where it decodes) and composites them through filters that use many processors: four timeline looks
// at once took longer as 16 processes than as 4 (median of four batches 145 s against 119 s, same window, a loaded PC).
import { launchForLook, type CommandResult, type CommandRunner } from "./command";
import { slotWaited } from "./lookReport";
import { holdCopiesBack } from "./workGate";

/** What a look process makes: a frame of one source (inspect_media, the overview sheet), or a frame of the timeline. */
export type LookKind = "media" | "timeline";

/** Look processes that may run at once in the whole app on a PC with `cores` logical processors: one per processor, at
 *  least 4 (one look alone makes four frames at once, as before) and at most 16; 4 when the PC does not say. */
export function lookSlots(cores: number): number {
  return Number.isFinite(cores) && cores >= 1 ? Math.min(16, Math.max(4, Math.floor(cores))) : 4;
}

/** Look processes that may run at once in the whole app (see {@link lookSlots}). */
export const LOOK_SLOTS = lookSlots(Number(globalThis.navigator?.hardwareConcurrency));
/** Timeline frames that may run at once among them. */
export const TIMELINE_LOOK_SLOTS = 4;
/** ffmpeg's own ceiling when it picks a decoder's threads itself. */
const AUTO_THREADS_MAX = 16;

/** How long one look process waited for its slot, and how long it then ran. */
export interface LookRunTimes {
  wait_ms: number;
  run_ms: number;
}

/** A look that is running: what its processes may use, and its end. */
export interface LookHandle {
  /** Decoder threads each video input of one of this look's processes may use now: the PC's logical processors shared by
   *  the processes the running looks want, never more than its kind runs at once and never above ffmpeg's own 16. Null
   *  when the PC does not say how many it has (ffmpeg then chooses, as before). */
  threads(): number | null;
  /** The look is over (answered, failed or stopped). Said twice, it counts once. */
  end(): void;
}

interface Waiter {
  kind: LookKind;
  grant: () => void;
}

interface Running {
  lanes: number;
  kind: LookKind;
  others: number;
  onTogether?: (others: number) => void;
}

type Clock = () => number;

/** The pool itself: slots, the queue of processes waiting for one, and the looks running. */
export class LookPool {
  private running = 0;
  private runningTimeline = 0;
  private readonly queue: Waiter[] = [];
  private readonly looks = new Set<Running>();

  constructor(
    readonly slots: number = LOOK_SLOTS,
    private readonly clock: Clock = Date.now,
    private readonly cores: () => number = () => Number(globalThis.navigator?.hardwareConcurrency),
    readonly timelineSlots: number = TIMELINE_LOOK_SLOTS,
  ) {}

  /** Processes running and waiting, and looks running, now. */
  state(): { running: number; waiting: number; looks: number } {
    return { running: this.running, waiting: this.queue.length, looks: this.looks.size };
  }

  /** Processes of `kind` that may run at once. */
  limit(kind: LookKind): number {
    return kind === "timeline" ? Math.min(this.slots, this.timelineSlots) : this.slots;
  }

  private fits(kind: LookKind): boolean {
    return (
      this.running < this.slots &&
      (kind !== "timeline" || this.runningTimeline < this.timelineSlots)
    );
  }

  private take(kind: LookKind): () => void {
    this.running += 1;
    if (kind === "timeline") this.runningTimeline += 1;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.running -= 1;
      if (kind === "timeline") this.runningTimeline -= 1;
      // In the order asked: the first waiter that fits now starts; one whose kind is at its limit lets the others pass.
      for (let at = 0; at < this.queue.length && this.running < this.slots;) {
        if (this.fits(this.queue[at].kind)) this.queue.splice(at, 1)[0].grant();
        else at += 1;
      }
    };
  }

  /** A slot for one process of `kind`, or null when `signal` stops the wait first (the slot is then never taken). The
   *  returned release gives the slot back; called again, it does nothing. */
  acquire(signal?: AbortSignal, kind: LookKind = "media"): Promise<(() => void) | null> {
    if (signal?.aborted) return Promise.resolve(null);
    if (this.fits(kind) && !this.queue.some((w) => w.kind === kind))
      return Promise.resolve(this.take(kind));
    return new Promise((resolve) => {
      const onAbort = (): void => {
        const at = this.queue.indexOf(waiter);
        if (at >= 0) this.queue.splice(at, 1);
        resolve(null);
      };
      const waiter: Waiter = {
        kind,
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          resolve(this.take(kind));
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  /** `runner` with every process it starts made to wait for a slot of this pool (as a process of `kind`) and started as
   *  look work. `onTimes` hears each process's wait and run, whatever its end, and a look's own runner hears the wait too
   *  (lookReport.ts `slotWaited`). */
  runner(
    base: CommandRunner,
    onTimes?: (times: LookRunTimes) => void,
    kind: LookKind = "media",
  ): CommandRunner {
    return {
      run: async (program, args, signal, cwd, onStdout): Promise<CommandResult> => {
        const asked = this.clock();
        const release = await this.acquire(signal, kind);
        const granted = this.clock();
        slotWaited(base, Math.max(0, granted - asked));
        if (!release) {
          onTimes?.({ wait_ms: Math.max(0, granted - asked), run_ms: 0 });
          return { code: -1, stdout: "", stderr: "cancelled" };
        }
        try {
          return await launchForLook(() => base.run(program, args, signal, cwd, onStdout));
        } finally {
          release();
          onTimes?.({
            wait_ms: Math.max(0, granted - asked),
            run_ms: Math.max(0, this.clock() - granted),
          });
        }
      },
    };
  }

  /** A look of `kind` begins: it wants `lanes` processes at once. `onTogether` hears the number of OTHER looks running
   *  whenever it rises (it starts at 0, alone). No lighter copy of a video is made until it ends (workGate.ts). */
  begin(
    lanes: number,
    onTogether?: (others: number) => void,
    kind: LookKind = "media",
  ): LookHandle {
    const look: Running = {
      lanes: Math.max(
        1,
        Math.min(this.limit(kind), Math.floor(Number.isFinite(lanes) ? lanes : 1)),
      ),
      kind,
      others: 0,
      ...(onTogether ? { onTogether } : {}),
    };
    this.looks.add(look);
    const letCopiesGo = holdCopiesBack();
    const others = this.looks.size - 1;
    for (const one of this.looks) {
      if (others <= one.others) continue;
      one.others = others;
      try {
        one.onTogether?.(others);
      } catch {
        /* a listener must never cost a look its frames */
      }
    }
    let ended = false;
    return {
      threads: () => {
        const cores = this.cores();
        if (!Number.isFinite(cores) || cores < 1) return null;
        let wanted = 0;
        for (const one of this.looks) wanted += one.lanes;
        const share = Math.min(this.limit(kind), Math.max(look.lanes, wanted));
        return Math.min(AUTO_THREADS_MAX, Math.max(1, Math.ceil(cores / share)));
      },
      end: () => {
        if (ended) return;
        ended = true;
        this.looks.delete(look);
        letCopiesGo();
      },
    };
  }
}

let shared = new LookPool();

/** The app's one pool. */
export function lookPool(): LookPool {
  return shared;
}

/** `runner` with every process it starts made to wait for a slot of the app's pool (as a process of `kind`) and started
 *  as look work. */
export function lookRunner(
  runner: CommandRunner,
  onTimes?: (times: LookRunTimes) => void,
  kind: LookKind = "media",
): CommandRunner {
  return shared.runner(runner, onTimes, kind);
}

/** A look begins, in the app's pool (see {@link LookPool.begin}). */
export function beginLook(
  lanes: number,
  onTogether?: (others: number) => void,
  kind: LookKind = "media",
): LookHandle {
  return shared.begin(lanes, onTogether, kind);
}

/** Tests only: a fresh pool. */
export function __resetLookPool(pool: LookPool = new LookPool()): void {
  shared = pool;
}
