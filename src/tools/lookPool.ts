// One pool for every process a look runs to make its frames, for the whole app (art-daddy/backlog#273).
//
// Why. Each look ran its frames four at a time, and the agent runs up to four reads at once, so four looks meant sixteen
// ffmpeg processes, each taking every decoder thread ffmpeg would give it. In the field four timeline looks started together
// on a 480x272 clip took 154 s; the same looks one at a time took 1.4 to 5.4 s a frame. Nothing was slow but the crowd.
//
// The rule: at most `LOOK_SLOTS` look processes run at once in the app, whichever looks and tools they belong to; a look's
// process waits for a slot, in the order asked, and gives it back when it ends, however it ends. A look that is stopped
// while it waits never starts its process. Every look process is started as look work: on Windows the app starts it owned
// by the job that dies with the app and at full speed whatever the window does, as an export's (command.ts
// `launchForLook`, sidecar_run.rs). The pool changes when a frame is made, never what it shows.
import { launchForLook, type CommandResult, type CommandRunner } from "./command";

/** Look processes that may run at once in the whole app. One look alone still makes four frames at once, as before. */
export const LOOK_SLOTS = 4;
/** ffmpeg's own ceiling when it picks a decoder's threads itself. */
const AUTO_THREADS_MAX = 16;

/** How long one look process waited for its slot, and how long it then ran. */
export interface LookRunTimes {
  wait_ms: number;
  run_ms: number;
}

/** A look that is running: what its processes may use, and its end. */
export interface LookHandle {
  /** Decoder threads one of this look's processes may use now, for all its inputs together: the PC's logical processors
   *  shared by the processes the running looks want, never more than the pool runs at once and never above ffmpeg's own
   *  16. Null when the PC does not say how many it has (ffmpeg then chooses, as before). */
  threads(): number | null;
  /** The look is over (answered, failed or stopped). Said twice, it counts once. */
  end(): void;
}

interface Waiter {
  grant: () => void;
}

interface Running {
  lanes: number;
  others: number;
  onTogether?: (others: number) => void;
}

type Clock = () => number;

/** The pool itself: slots, the queue of processes waiting for one, and the looks running. */
export class LookPool {
  private running = 0;
  private readonly queue: Waiter[] = [];
  private readonly looks = new Set<Running>();

  constructor(
    readonly slots: number = LOOK_SLOTS,
    private readonly clock: Clock = Date.now,
    private readonly cores: () => number = () => Number(globalThis.navigator?.hardwareConcurrency),
  ) {}

  /** Processes running and waiting, and looks running, now. */
  state(): { running: number; waiting: number; looks: number } {
    return { running: this.running, waiting: this.queue.length, looks: this.looks.size };
  }

  /** A slot for one process, or null when `signal` stops the wait first (the slot is then never taken). The returned
   *  release gives the slot back; called again, it does nothing. */
  acquire(signal?: AbortSignal): Promise<(() => void) | null> {
    if (signal?.aborted) return Promise.resolve(null);
    if (this.running < this.slots) {
      this.running += 1;
      return Promise.resolve(this.releaser());
    }
    return new Promise((resolve) => {
      const onAbort = (): void => {
        const at = this.queue.indexOf(waiter);
        if (at >= 0) this.queue.splice(at, 1);
        resolve(null);
      };
      const waiter: Waiter = {
        grant: () => {
          signal?.removeEventListener("abort", onAbort);
          this.running += 1;
          resolve(this.releaser());
        },
      };
      signal?.addEventListener("abort", onAbort, { once: true });
      this.queue.push(waiter);
    });
  }

  private releaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.running -= 1;
      while (this.running < this.slots && this.queue.length) this.queue.shift()!.grant();
    };
  }

  /** `runner` with every process it starts made to wait for a slot of this pool and started as look work. `onTimes` hears
   *  each process's wait and run, whatever its end. */
  runner(base: CommandRunner, onTimes?: (times: LookRunTimes) => void): CommandRunner {
    return {
      run: async (program, args, signal, cwd, onStdout): Promise<CommandResult> => {
        const asked = this.clock();
        const release = await this.acquire(signal);
        const granted = this.clock();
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

  /** A look begins: it wants `lanes` processes at once. `onTogether` hears the number of OTHER looks running whenever
   *  it rises (it starts at 0, alone). */
  begin(lanes: number, onTogether?: (others: number) => void): LookHandle {
    const look: Running = {
      lanes: Math.max(1, Math.min(this.slots, Math.floor(Number.isFinite(lanes) ? lanes : 1))),
      others: 0,
      ...(onTogether ? { onTogether } : {}),
    };
    this.looks.add(look);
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
        const share = Math.min(this.slots, Math.max(look.lanes, wanted));
        return Math.min(AUTO_THREADS_MAX, Math.max(1, Math.ceil(cores / share)));
      },
      end: () => {
        if (ended) return;
        ended = true;
        this.looks.delete(look);
      },
    };
  }
}

let shared = new LookPool();

/** The app's one pool. */
export function lookPool(): LookPool {
  return shared;
}

/** `runner` with every process it starts made to wait for a slot of the app's pool and started as look work. */
export function lookRunner(
  runner: CommandRunner,
  onTimes?: (times: LookRunTimes) => void,
): CommandRunner {
  return shared.runner(runner, onTimes);
}

/** A look begins, in the app's pool (see {@link LookPool.begin}). */
export function beginLook(lanes: number, onTogether?: (others: number) => void): LookHandle {
  return shared.begin(lanes, onTogether);
}

/** Tests only: a fresh pool. */
export function __resetLookPool(pool: LookPool = new LookPool()): void {
  shared = pool;
}
