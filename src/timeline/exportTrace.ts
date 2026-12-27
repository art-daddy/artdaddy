// The story of one export, as a bounded ordered list of states, and the watch that notices when an
// export stops moving. Pure: the clock is passed in, nothing here touches the app, the network or the
// disk, so the rules are testable without an export.
//
// Why it exists: a report used to say THAT an export failed, cancelled or hung, never WHAT happened
// first. With this, one report tells the whole story: which dialogs it met and what was chosen, which
// stage it was in, who cancelled and where, which limit or stall ended it. Every event is a code from
// the closed list in api/exportEvents.ts (the server's list), a time, and at most one code and two
// small numbers. Never a name, a path or media.
import {
  EXPORT_TRACE_MAX_EVENTS,
  type ExportTraceEvent,
  type ExportTraceValue,
  type TraceEvent,
} from "../api/exportVocabulary";
import {
  ActivityRing,
  BUSY_WINDOW_SECONDS,
  parseActivityMarks,
  type BusyPart,
} from "./exportActivity";
import { createProgressReader, createSteppedReader, type RenderProgress } from "./ffmpegProgress";

/** Slots kept back for the end of the story, so a long run cannot crowd out how it ended. Enough for
 *  every kind of ending a story can hold: the stalls (capped below), a guard, a retry, the Stop that answered the
 *  no-progress question, a cancel and the outcome. */
export const ENDING_RESERVE = 8;
/** Stalls recorded in one story, so a run that stalls again and again cannot use the slots kept back
 *  for how it ended; the longest silence is still reported once, at the end. */
export const MAX_STALLS_LOGGED = 3;
/** No-progress questions recorded in one story (each as it was shown and as it went), so a run that stands still, moves
 *  and stands still again cannot fill the story with them. Every question is still put to the person, and a Stop is
 *  always told: it is how the story ends. */
export const MAX_ASKS_LOGGED = 3;
/** Who answered a question, or ended it, as the number a trace event carries (`dialog_choice`'s `m`): the Export
 *  dialog, the chat card, the assistant, or the app itself (the question went by itself, or the app quit). */
export const ANSWERER_CODE = { dialog: 1, card: 2, assistant: 3, app: 4 } as const;
const ENDINGS: ReadonlySet<ExportTraceEvent> = new Set([
  "outcome",
  "cancelled",
  "guard_tripped",
  "stall_detected",
  "retry",
  "chip_failed",
  "verify_failed",
  "interrupted_found",
]);
const FACT_MAX = 2_147_483_647;

const whole = (value: number): number =>
  Number.isFinite(value) ? Math.max(0, Math.min(FACT_MAX, Math.round(value))) : 0;

export class ExportTrace {
  private readonly events: TraceEvent[] = [];
  private readonly origin: number;
  private dropped = 0;

  constructor(private readonly clock: () => number = Date.now) {
    this.origin = clock();
  }

  /** Milliseconds since the request that started the export. */
  elapsedMs(): number {
    return Math.max(0, Math.round(this.clock() - this.origin));
  }

  /** Add a state. The first events fill the list up to a reserve; the last slots are for how it ended
   *  (`outcome`, `cancelled`, a guard or a stall), so a long story never hides its ending. `ending` gives
   *  an event of another kind those slots when it is how this story ends (the Stop that answered the
   *  no-progress question). Returns false when there was no room. */
  record(
    e: ExportTraceEvent,
    v: ExportTraceValue | "" = "",
    n = 0,
    m = 0,
    ending: boolean = ENDINGS.has(e),
  ): boolean {
    const room = ending ? EXPORT_TRACE_MAX_EVENTS : EXPORT_TRACE_MAX_EVENTS - ENDING_RESERVE;
    if (this.events.length >= room) {
      this.dropped++;
      return false;
    }
    this.events.push({ e, t: this.elapsedMs(), v, n: whole(n), m: whole(m) });
    return true;
  }

  /** Whether an event of this kind and value is already the last one: a repeated stage is not news. */
  lastIs(e: ExportTraceEvent, v: ExportTraceValue | ""): boolean {
    const last = this.events[this.events.length - 1];
    return last !== undefined && last.e === e && last.v === v;
  }

  /** Whether an event of this kind is already in the story. */
  has(e: ExportTraceEvent): boolean {
    return this.events.some((event) => event.e === e);
  }

  /** The events so far, in order, as copies. */
  snapshot(): TraceEvent[] {
    return this.events.map((event) => ({ ...event }));
  }

  /** How many events found no room (for tests and for the local log). */
  droppedCount(): number {
    return this.dropped;
  }
}

/** One bit per reason the pre-start check can raise, so one number says which were on the screen. 4 was `memory_shortage`,
 *  retired on 16 Dec 2026: no export is held for memory. */
export const CONFIRM_REASON_BITS: Readonly<Record<string, number>> = {
  outside_promise: 1,
  memory_unknown: 2,
  disk_unknown: 8,
  disk_shortage: 16,
  temporary_limit: 32,
  time_unknown: 64,
  execution_limit: 128,
  slow: 256,
  long: 512,
};

export type ExportStage = "queued" | "preparing" | "rendering" | "checking" | "saving";

/** Where an export was when it ended, as the number a trace event carries (`cancelled`'s `n`). */
export const STAGE_CODES: Readonly<Record<ExportStage, number>> = {
  queued: 0,
  preparing: 1,
  rendering: 2,
  checking: 3,
  saving: 4,
};

const GIB = 1024 ** 3;

/** Everything the queue remembers about one export's story: its trace, the watch on its run, the
 *  stage it is in (so a cancel can say where), and the machine facts seen at the start. One per
 *  export, created when the request arrives. */
export class ExportStory {
  readonly trace: ExportTrace;
  watch: RunWatch | null = null;
  stage: ExportStage = "queued";
  ramTotalGib: number | undefined;
  ramFreeGib: number | undefined;
  /** The longest time the run went without moving, seconds, once the run has ended. */
  longestGapS: number | undefined;
  /** A cancel is told once, however many times the button was pressed. */
  cancelNoted = false;
  /** Set when the app stopped the export for standing still and that stop was accepted before any cancel.
   *  The export then ends as a failure (a time limit), and a cancel pressed afterwards adds nothing: whichever
   *  stop is accepted first is the one the story tells. Nothing in this build sets it: since 2 Dec 2026 the app
   *  asks the person instead of stopping (RunWatch, art-daddy/backlog#286). Its readers stay, so a story with
   *  such a stop is still told the way it always was. */
  stalledOut: { kind: StallKind; seconds: number } | undefined;
  /** The no-progress question a cancel answered (the person's Stop, or any cancel accepted while it was up). An idle one tells
   *  that the run was hung, which teaches the estimate nothing, as the app's own stop for standing still did. */
  stoppedOnQuestion: NoProgressQuestion | undefined;
  /** Whether the run's time was the export working, read when the render ended ({@link RunWatch.timedWork}): only such a run
   *  teaches the estimate this PC's pace. Absent for a run no watch followed to its end. */
  timedWork: boolean | undefined;
  /** Told of every stage entered (the chat card follows the run through it). */
  onEnter: ((stage: ExportStage) => void) | undefined;

  constructor(clock: () => number = Date.now) {
    this.trace = new ExportTrace(clock);
  }

  /** Move to a stage and say so, once: a stage the story already ends with is not repeated. */
  enter(stage: ExportStage): void {
    this.stage = stage;
    if (stage === "queued") return;
    if (!this.trace.lastIs("stage", stage)) this.trace.record("stage", stage);
    try {
      this.onEnter?.(stage);
    } catch {
      /* a listener must never disturb an export */
    }
  }

  /** The memory the PC had when the export was checked, in whole GiB. */
  noteMachine(resources: {
    total_memory_bytes: number | null;
    available_memory_bytes: number | null;
  }): void {
    const gib = (bytes: number | null) =>
      bytes !== null && Number.isFinite(bytes) && bytes >= 0 ? Math.floor(bytes / GIB) : undefined;
    this.ramTotalGib = gib(resources.total_memory_bytes);
    this.ramFreeGib = gib(resources.available_memory_bytes);
  }
}

/** A run that has not moved for this long, and is not working (its processes not busy over that time), is logged as a
 *  stall. Log only: nothing is stopped. A quiet run that is working is not. */
export const STALL_LOG_SECONDS = 60;
/** A render that has moved before and then makes no progress for this long, while its processes are idle (no processor
 *  time to speak of, nothing read, nothing paged and nothing written), is truly hung: the person is asked whether to keep
 *  waiting or stop it (when the switch is on). Until 2 Dec 2026 the app stopped it here by itself; the owner chose to ask
 *  instead (art-daddy/backlog#286), so the names of these limits still say "stop". The lab saw a frozen export sit at zero
 *  CPU for over three minutes and a spinning one go past a hundred seconds of CPU with no result; no heavy frame in the lab
 *  took anywhere near this long. An export that is slow, or starved for memory or disk, is not idle and is given the
 *  ceilings below. Without a reading of the activity (`idle_rule` off) this long is the whole rule, as in 0.27.0. */
export const STALL_STOP_SECONDS = 180;
/** An export that has not made its first progress by this long after its turn began, and is idle, is asked about:
 *  opening hundreds of inputs is slow, but not this slow. */
export const SLOW_START_SECONDS = 300;
/** A standstill: a stretch this long with no movement. One while the export's processes are idle is the export waiting,
 *  under the limits above, so nothing is asked, but its time is not this PC working: the estimate does not learn the run
 *  (art-daddy/backlog#366). Every other one is recorded with what the estimate learns, as the run's longest standstill. A
 *  healthy render moves twice a second, and its start (the inputs opened) keeps its processes busy. */
export const STANDSTILL_SECONDS = 20;
/** A BUSY export (its processors working or its disk reading) is given this long for its first picture, counted again
 *  from every step that starts, and this long between pictures, before it is asked about for making none (the owner's 30
 *  and 15 minutes): the encoder holds its first picture back for dozens of frames and a heavy frame takes seconds, so
 *  a healthy export can be silent far longer than the idle limits above. */
export const BUSY_START_CEILING_SECONDS = 1800;
export const BUSY_RUN_CEILING_SECONDS = 900;
/** An export that has been running this long is asked about once: "Still exporting after 4 hours: Keep going / Stop" (the
 *  owner, 2 Dec 2026). Its running only, as the no-progress rule counts it: never its time in the queue, nor a time the PC
 *  slept. It keeps running whatever the answer: until 2 Dec 2026 the native runner stopped every export 8 hours after it
 *  started (src-tauri/src/jobs.rs), and nothing stops one for running long any more. */
export const LONG_RUN_SECONDS = 4 * 3600;
/** Four-hour questions recorded in one story. It is asked once, but a no-progress question takes its place while that one is
 *  up, and it comes back after. */
export const MAX_LONG_ASKS_LOGGED = 2;
/** Which limit of the no-progress rule a run reached: `frozen` and `slow_start` are the idle limits above (also the names
 *  the 0.27.0 rule gave its two stops), `spinning` a busy export at its ceiling between pictures (a busy one that never
 *  made its first picture is a `slow_start` at the longer ceiling). The seconds tell an idle limit (below the busy
 *  ceilings) from a ceiling. */
export type StallKind = "frozen" | "slow_start" | "spinning";
/** What the app process prints on a job's output besides ffmpeg's own progress (src-tauri/src/jobs.rs): a step of a
 *  multi-step render has begun, and the sources are still being checked (`VERIFY_BEAT`). */
const PROCESS_MARKS = /artdaddy_(verify|step)=(\d+)/g;
/** Ticks come every few seconds; a gap this long between two means the page was not running (the PC slept),
 *  and the time is not the export standing still. */
export const SLEEP_GAP_SECONDS = 30;
/** A longest gap shorter than this is not worth a line in the story. */
const GAP_WORTH_RECORDING_SECONDS = 10;

/** What to do about a stall, given by the queue. Absent, the watch only logs (an adopted export has none). Nothing here
 *  ever stops an export: when the rule fires the person is asked, and only a cancel (theirs, the assistant's on their
 *  word, or the app quitting) ends it. */
export interface StallPolicy {
  /** Whether a stall puts the question to the person (in the queue: `stall_stop` and `idle_rule` both on). Off, a stall is
   *  only logged, and a question that is up goes. Read at every tick, so a switch changed mid-run applies at once. */
  readonly enforce: () => boolean;
  /** Whether the rule reads the PC's activity (`idle_rule`): an export is asked about early only when it is idle, and a
   *  busy one at the ceilings. Off, the 0.27.0 timing runs exactly: the idle limits are the whole rule, whatever the
   *  processor and the disk are doing. Read at every tick. */
  readonly idleRule: () => boolean;
  /** Told when the export has stood still long enough to ask the person: the question is up. See {@link StallKind}. Told
   *  again only after that question has gone (the export moved, or the person said Keep waiting) and the export has then
   *  stood still for the whole interval once more. */
  readonly onStall: (kind: StallKind, seconds: number, percent: number) => void;
  /** Told when the question that was up has gone, however it went: the export moved again, it was answered, the switch
   *  was turned off, or the run ended. */
  readonly onCleared?: () => void;
  /** The four-hour question ({@link LONG_RUN_SECONDS}). Absent, a long run is never asked about. It has no switch of its own
   *  and none of the no-progress rule's: it only asks. */
  readonly longRun?: LongRunPolicy;
}

/** How the four-hour question is asked of one run. The run is one attempt; an export the app started again is the same
 *  export to the person, so the queue carries what its earlier attempts did. */
export interface LongRunPolicy {
  /** How long the earlier attempts of the same export ran, in ms, counted as this watch counts: toward the four hours. */
  readonly ranBeforeMs?: number;
  /** The person said Keep going to an earlier attempt of the same export: it is never asked again. */
  readonly keptGoing?: boolean;
  /** Told when the question is up: the export has run `seconds` in all, and got to `percent`. */
  readonly onAsk: (seconds: number, percent: number) => void;
  /** Told when the question that was up has gone, however it went. */
  readonly onCleared?: () => void;
}

/** Which question a caller answers: the no-progress one, or the four-hour one. */
export type RunQuestion = "no_progress" | "long_run";

/** The question that is up for one run: the limit it reached, how long the run had then made no progress (seconds), when it
 *  came up, and whether it was the idle limit that asked (nothing moved and its processes did nothing, or the 0.27.0 timing),
 *  not a busy ceiling. */
export interface NoProgressQuestion {
  readonly kind: StallKind;
  readonly seconds: number;
  readonly askedAt: number;
  readonly idle: boolean;
}

/** Whether the PC slept while it watched: a gap between two of its ticks, or between the last one and the reading, far longer than
 *  their rhythm ({@link SLEEP_GAP_SECONDS}), as a {@link RunWatch} sees one. It watches the stretch after a render (the file's check and
 *  its saving), which the estimate learns as part of the export's time and no RunWatch sees (art-daddy/backlog#366). */
export class SleepWatch {
  private last: number;
  private seen = false;

  constructor(private readonly clock: () => number = Date.now) {
    this.last = clock();
  }

  /** Call every few seconds. */
  tick(): void {
    const now = this.clock();
    if (now - this.last > SLEEP_GAP_SECONDS * 1000) this.seen = true;
    this.last = now;
  }

  /** Whether the PC slept from the watch's start until now. */
  slept(): boolean {
    this.tick();
    return this.seen;
  }
}

/** One moment on both of the page's clocks: the wall clock (`Date.now`), which a person, the network's time or a wake can set back or
 *  forward, and the monotonic clock (`performance.now`), which only goes forward (art-daddy/backlog#366). */
export interface ClockMark {
  readonly wall: number;
  readonly mono: number;
}

/** Both clocks, now. */
export function markClocks(): ClockMark {
  return { wall: Date.now(), mono: performance.now() };
}

/** How long it was from `from` to `to`, in ms by the monotonic clock: what the estimate learns of a run. Null when the two clocks
 *  disagree about it by more than {@link SLEEP_GAP_SECONDS}, the gap a watch reads as a sleep: the wall clock was set back or forward
 *  in between, or the PC was suspended and the monotonic clock stopped through it, as it does on some systems. A run either crossed is
 *  not learned. A smaller disagreement (a clock set by a few seconds) leaves the monotonic span, which no setting of the clock moves. */
export function agreedSpanMs(from: ClockMark, to: ClockMark): number | null {
  const mono = to.mono - from.mono;
  const wall = to.wall - from.wall;
  if (!Number.isFinite(mono) || !Number.isFinite(wall) || mono < 0) return null;
  return Math.abs(wall - mono) > SLEEP_GAP_SECONDS * 1000 ? null : mono;
}

/** What a {@link RunWatch} keeps of one step of the run (one ffmpeg process of the job): when it last moved (its start, or a block of its
 *  own that differed from its last), its last progress, whether it has made its first picture, and whether it is over. */
interface StepWatch {
  lastMove: number;
  last: { frame: number; outMs: number; bytes: number } | null;
  pictured: boolean;
  over: boolean;
}

/** Watches one running export for movement.
 *
 *  Feed it the progress the process prints (`chunk`) and call `tick` every few seconds. Movement is what ffmpeg really
 *  writes: a change in the frame count, the output time or the output's size (`total_size`), or bytes the app wrote to
 *  the output file for it (the activity mark's last counter). ffmpeg prints a progress block every half second even
 *  when it is stuck, and a stuck one repeats the same numbers, so a block arriving is NOT a sign of life, a block that
 *  differs from the last is. Records the longest gap between movements, and a `stall_detected` event once per gap of
 *  STALL_LOG_SECONDS in which the processes were not busy.
 *
 *  What the processors, the disk and the memory are doing arrives as marks in the same stream and is kept in a ring: it
 *  never counts as progress (a spinning export must reach its ceiling), it only says whether a silent export is idle. The
 *  person is asked about a silent export (No progress for N min: Keep waiting / Stop) when it has been quiet for the idle
 *  limit AND the ring shows it idle for the whole of that time, or when it has been quiet for a ceiling whatever the ring
 *  says. No reading, or one that cannot be trusted, is never idle: only the ceilings can ask. Each time a step starts (a
 *  part of a streamed render, a step of a file-sequence render) a new first picture is awaited. The watch never stops
 *  the export: the question goes by itself when the export moves again, and after Keep waiting it comes back only once
 *  the export has stood still for the whole interval again.
 *
 *  The silence is each step's own. A step is followed from its start (step 0 from the run's: a render in one process prints
 *  no mark) until its last block says it is over, or, where steps run one after another, until the next one starts. One after
 *  another, only one step runs, so its silence is the run's as 0.27.0 read it: a step mark that differs from the last one
 *  starts its step (again, if it ran before), and a block is new against the run's last one, whichever step printed it. Where
 *  they may run side by side (a long export's segments, `sideBySide`), a step is over only when it says so: a step that
 *  stands still is asked about after its own limits however much a sibling moves, a step that starts waits for its own
 *  first picture whatever a sibling has made, and the question is about the step that is silent: it goes when that step
 *  moves or ends, not when a sibling moves. What cannot be told apart by step (the app process's own beats, the bytes it
 *  writes for the job, the processors' activity) is life for the run, and for a step only while it is the only one running.
 *  With no step running (between two steps, or after the last one's end) the silence is the run's.
 *
 *  With a four-hour policy it also asks, once, about an export that has been running for {@link LONG_RUN_SECONDS}
 *  (Still exporting after 4 hours: Keep going / Stop), counting its running as the rule above counts silence: the PC
 *  asleep is not running. Only one question is up at a time; the no-progress one takes the four-hour one's place, which
 *  comes back once it has gone, until the person says Keep going. */
export class RunWatch {
  /** Each step of the run the watch follows, by the step's index (see {@link StepWatch}): steps that run side by side (a long export's segments,
   *  jobs.rs) print their blocks in turns, and a block is new only against its own step's last one. */
  private readonly steps = new Map<number, StepWatch>();
  private lastWritten = -1;
  /** When the run last moved: any step, or the app process's life. */
  private lastMove: number;
  private lastTick: number;
  private longestGapMs = 0;
  private loggedThisGap = false;
  private stallsLogged = 0;
  private percent = 0;
  private moving = false;
  /** A picture (a frame counted) has been made since the last step began: the first picture of this step is no longer
   *  awaited, so the shorter ceiling applies. The run's, read while no step is running; a running step has its own. */
  private pictured = false;
  /** The question that is up, the step it is about (null: the run, no step running when it was asked), and whether the story
   *  told it was shown (so it tells how it went). */
  private question: (NoProgressQuestion & { logged: boolean; about: number | null }) | null = null;
  /** When the person last said Keep waiting: the rule counts its interval from then while the export has not moved
   *  since, so a question comes back only after a whole interval more. */
  private keptWaitingAt = Number.NEGATIVE_INFINITY;
  private asksLogged = 0;
  /** When this run began, moved on by every time the PC slept: the four-hour question counts the running from here. */
  private runStart: number;
  /** The four-hour question that is up, and whether the story told it was shown. At most one question is up at a time:
   *  the no-progress one takes this one's place, and this one comes back once that one has gone. */
  private longQuestion: { seconds: number; askedAt: number; logged: boolean } | null = null;
  /** The four-hour question is over for good: the person said Keep going (to this run, or an earlier attempt of it). */
  private keptGoing: boolean;
  private longAsksLogged = 0;
  /** The no-progress rule fired in this run: it stood still long enough to be asked about, whether or not the question was
   *  put (the switch can be off). See {@link timedWork}. */
  private stood = false;
  /** A stretch of this run went unwatched: a gap between two ticks far longer than their rhythm (the PC asleep, the page not
   *  running). Seen with or without a policy. */
  private unwatched = false;
  /** The run waited: it stood still for {@link STANDSTILL_SECONDS} while its processes were idle, however short of the
   *  no-progress rule's limits. Seen with or without a policy. See {@link timedWork}. */
  private waited = false;
  /** The last value of each kind of the app process's marks. */
  private readonly marks: { verify?: number; step?: number } = {};
  /** The steps of this run whose start was seen. */
  private readonly started = new Set<number>();
  /** The run's last progress block, whichever step printed it. */
  private lastBlock: { frame: number; outMs: number; bytes: number } | null = null;
  private readonly ring = new ActivityRing();
  /** Each step's progress to that step's own reader: steps that run side by side print their blocks in turns. */
  private readonly reader = createSteppedReader((step) =>
    createProgressReader((record) => this.progress(record, step)),
  );

  constructor(
    private readonly trace: ExportTrace,
    /** Length of the finished video in ms, to say how far a stall got. 0 when unknown. */
    private readonly totalMs: number,
    private readonly clock: () => number = Date.now,
    /** Told once, when the run first moves. Without it the watch records the rendering stage itself. */
    private readonly onFirstMovement?: () => void,
    /** What a long stall does: put the question to the person. Without it a stall is only logged. */
    private readonly policy?: StallPolicy,
    /** The job's steps may run side by side (a long export made in segments, exportSegments.ts): a step is over only when its last block
     *  says so, never because another one started. */
    private readonly sideBySide = false,
  ) {
    this.lastMove = clock();
    this.lastTick = this.lastMove;
    this.runStart = this.lastMove;
    this.keptGoing = policy?.longRun?.keptGoing === true;
    this.steps.set(0, { lastMove: this.lastMove, last: null, pictured: false, over: false });
  }

  /** The steps that are running: started and not over. */
  private running(): number[] {
    return [...this.steps].filter(([, step]) => !step.over).map(([index]) => index);
  }

  /** The process's own progress output, as it arrives. */
  chunk(text: string): void {
    // The app process says it is still working when ffmpeg prints nothing: it checks every source before a job
    // starts and at every step, which can take minutes on a big project. A beat that differs from the last is life,
    // as a progress block that differs is, and so is a step that starts; the render itself is not moving yet, so only
    // the clock restarts. Side by side, a mark of a step that started already only says whose output follows: the app
    // process marks every chunk of steps that run side by side, and their turns are not life. One after another, only one
    // step runs, so what follows a mark is the running step's output: a mark that differs from the last one starts its
    // step, again if it ran before, as 0.27.0 read it, and one that repeats the last one says nothing.
    for (const mark of text.matchAll(PROCESS_MARKS)) {
      const kind = mark[1] as "verify" | "step";
      const value = Number(mark[2]);
      if (kind === "step") {
        if (this.sideBySide ? this.started.has(value) : this.marks.step === value) continue;
        this.started.add(value);
        this.marks.step = value;
        this.pictured = false;
        // One after another, a step that starts is the end of the ones before it, and its blocks are new against the run's last
        // one, whichever step printed it (0.27.0's reading); side by side, against its own last.
        if (!this.sideBySide) for (const step of this.steps.values()) step.over = true;
        this.steps.set(value, {
          lastMove: this.clock(),
          last: this.sideBySide ? (this.steps.get(value)?.last ?? null) : this.lastBlock,
          pictured: false,
          over: false,
        });
        this.alive(value);
      } else {
        if (this.marks.verify === value) continue;
        this.marks.verify = value;
        this.alive();
      }
    }
    // What the processors and the disk have done is not life: it is kept for the one question of whether a silent
    // export is idle. What the app wrote to the output file for the export is: ffmpeg made those bytes, even when its
    // own progress lines stand still because the file cannot be written as fast as it is made.
    const seconds = this.clock() / 1000;
    for (const reading of parseActivityMarks(text)) {
      this.ring.push(seconds, reading);
      if (reading.outBytes === undefined) continue;
      if (this.lastWritten >= 0 && reading.outBytes > this.lastWritten) this.alive();
      this.lastWritten = Math.max(this.lastWritten, reading.outBytes);
    }
    this.reader(text);
  }

  /** Life the app process shows: the run's, and the step's it belongs to (`step`: the one that started), or, when it cannot be told whose it
   *  is (a beat, the bytes written), the one running step's while there is only one. */
  private alive(step?: number): void {
    const now = this.clock();
    this.longestGapMs = Math.max(this.longestGapMs, now - this.lastMove);
    this.lastMove = now;
    this.loggedThisGap = false;
    const running = this.running();
    const whose = step ?? (running.length === 1 ? running[0] : null);
    const moved = whose === null ? undefined : this.steps.get(whose);
    if (moved) moved.lastMove = now;
    this.withdraw(whose);
  }

  progress(
    record: Pick<RenderProgress, "frame" | "outMs"> & { bytes?: number; done?: boolean },
    step = 0,
  ): void {
    const now = this.clock();
    // The output time can move with no picture made (an audio stream, an extra output), so only a counted frame ends
    // the wait for a first picture.
    if (record.frame >= 1) this.pictured = true;
    let own = this.steps.get(step);
    if (!own) {
      own = { lastMove: now, last: null, pictured: false, over: false };
      this.steps.set(step, own);
    }
    if (record.frame >= 1) own.pictured = true;
    const last = own.last;
    const bytes =
      record.bytes !== undefined && record.bytes > 0 ? record.bytes : (last?.bytes ?? 0);
    if (
      !last ||
      record.frame !== last.frame ||
      record.outMs !== last.outMs ||
      bytes !== last.bytes
    ) {
      this.longestGapMs = Math.max(this.longestGapMs, now - this.lastMove);
      this.lastMove = now;
      own.lastMove = now;
      own.last = { frame: record.frame, outMs: record.outMs, bytes };
      this.loggedThisGap = false;
      if (this.totalMs > 0)
        this.percent = Math.min(100, Math.max(0, Math.round((record.outMs / this.totalMs) * 100)));
      this.withdraw(step);
      if (!this.moving) {
        this.moving = true;
        if (this.onFirstMovement) this.onFirstMovement();
        else if (!this.trace.lastIs("stage", "rendering")) this.trace.record("stage", "rendering");
      }
    }
    // Its last block: the step is over, and its silence from here is no step's.
    if (record.done === true) own.over = true;
    this.lastBlock = own.last;
  }

  /** Call every few seconds while the export runs. */
  tick(): void {
    this.observe(true);
  }

  /** Whether the export's processes are working now (the last BUSY_WINDOW_SECONDS): true when they used the processor,
   *  read, paged or wrote, false when they were idle for all of it, null when that cannot be told (no reading, a
   *  reading too old, a window not yet covered). The card says "Still working" on true and "No progress" only on false;
   *  the assistant is told `working` on true and `stalled_for_s` only on false. */
  busy(): boolean | null {
    const verdict = this.ring.verdict(this.clock() / 1000, BUSY_WINDOW_SECONDS);
    return verdict === "busy" ? true : verdict === "idle" ? false : null;
  }

  /** What made the export busy over the same window as {@link busy} (the processor, its file reads, its memory, the bytes
   *  written to its output file): the words name it. Empty when it was not busy or that cannot be told. */
  busyParts(): BusyPart[] {
    return this.ring.busyParts(this.clock() / 1000, BUSY_WINDOW_SECONDS) ?? [];
  }

  private observe(mayAsk: boolean): void {
    const now = this.clock();
    // A gap between two ticks far longer than the ticks' own rhythm is the PC asleep or the page frozen, not the export
    // standing still, and the watch did not see what the export did in it ({@link timedWork}). With a policy the watch counts
    // only the time it was watching. What was read before it says nothing about what happened after, so an idle question
    // needs a fresh window.
    const slept = now - this.lastTick;
    if (slept > SLEEP_GAP_SECONDS * 1000) {
      this.unwatched = true;
      if (this.policy) {
        this.lastMove += slept;
        for (const step of this.steps.values()) step.lastMove += slept;
        this.keptWaitingAt += slept;
        this.runStart += slept;
        this.loggedThisGap = false;
        this.ring.clear();
      }
    }
    this.lastTick = now;
    const gap = now - this.lastMove;
    this.longestGapMs = Math.max(this.longestGapMs, gap);
    // A standstill while the processes did nothing is the export waiting ({@link timedWork}): read over the standstill's last
    // stretch, so the processes' work before it does not hide it.
    if (
      !this.waited &&
      gap >= STANDSTILL_SECONDS * 1000 &&
      this.ring.verdict(now / 1000, STANDSTILL_SECONDS) === "idle"
    )
      this.waited = true;
    // The stall signal: quiet for a minute, and not working over that minute. A quiet export whose processes are busy
    // (heavy frames, a starved encoder still paging or writing) has not stalled and is not logged as one; where the
    // activity cannot be read the quiet is logged as it always was.
    if (
      !this.loggedThisGap &&
      gap >= STALL_LOG_SECONDS * 1000 &&
      this.ring.verdict(now / 1000, STALL_LOG_SECONDS) !== "busy"
    ) {
      this.loggedThisGap = true;
      if (this.stallsLogged < MAX_STALLS_LOGGED) {
        this.stallsLogged++;
        this.trace.record("stall_detected", "", Math.round(gap / 1000), this.percent);
      }
    }
    if (mayAsk) {
      this.askIfStalled();
      this.askIfLong();
    }
  }

  /** The rule is read here, in one synchronous block with the question it puts: the activity is read at the moment of
   *  the question, not before. It counts the silence from the last movement, or from the person's Keep waiting when that
   *  came later, so each question needs a whole interval of its own. It never stops anything. With the switch off the rule
   *  is still read, and puts nothing: a run that stood still is not the PC working ({@link timedWork}). */
  private askIfStalled(): void {
    const policy = this.policy;
    if (!policy) return;
    const now = this.clock();
    const fired = this.stallRule(policy, now);
    if (fired) this.stood = true;
    if (!policy.enforce()) return this.withdraw();
    if (this.question || !fired) return;
    const { kind, idle, about, since } = fired;
    // One question at a time: the four-hour one makes way for this one, which says more, and comes back once it has gone.
    this.closeLong("dismiss", ANSWERER_CODE.app);
    // How long the silent step (or the run, with no step running) has made no progress, which is what the person is told: the
    // whole silence, not only the part since Keep waiting.
    const seconds = Math.round((now - since) / 1000);
    const logged =
      this.asksLogged < MAX_ASKS_LOGGED &&
      this.trace.record("dialog_shown", kind, seconds, this.percent);
    if (logged) this.asksLogged++;
    this.question = { kind, seconds, askedAt: now, idle, logged, about };
    try {
      policy.onStall(kind, seconds, this.percent);
    } catch {
      /* a listener must never disturb an export */
    }
  }

  /** The no-progress rule as it reads now: the limit reached and whether it was the idle one, by the step that reached it
   *  (`about`, null for the run when no step is running) and the time it last moved (`since`), or null. Each running step's
   *  silence is its own, counted from its own last movement, or from the person's Keep waiting when that came later, against
   *  its own first-picture state; with none running, the run's. Of the steps that reached a limit, the one silent longest is
   *  the one asked about. With `idleRule` off the idle limits are the whole rule (the 0.27.0 timing); with it on an idle limit
   *  needs the processes idle for the window, and a busy run is asked about at the ceilings. Reads only: it changes nothing. */
  private stallRule(
    policy: StallPolicy,
    now: number,
  ): { kind: StallKind; idle: boolean; about: number | null; since: number } | null {
    const idleKind: StallKind = this.moving ? "frozen" : "slow_start";
    const idleLimit = this.moving ? STALL_STOP_SECONDS : SLOW_START_SECONDS;
    const running = this.running();
    const subjects =
      running.length > 0
        ? running.map((index) => ({ about: index as number | null, ...this.steps.get(index)! }))
        : [{ about: null, lastMove: this.lastMove, pictured: this.pictured }];
    let fired: { kind: StallKind; idle: boolean; about: number | null; since: number } | null =
      null;
    for (const { about, lastMove, pictured } of subjects) {
      const gapMs = now - Math.max(lastMove, this.keptWaitingAt);
      let reached: { kind: StallKind; idle: boolean } | null = null;
      if (!policy.idleRule())
        reached = gapMs >= idleLimit * 1000 ? { kind: idleKind, idle: true } : null;
      else if (gapMs >= idleLimit * 1000 && this.ring.verdict(now / 1000) === "idle")
        reached = { kind: idleKind, idle: true };
      else if (gapMs >= (pictured ? BUSY_RUN_CEILING_SECONDS : BUSY_START_CEILING_SECONDS) * 1000)
        reached = { kind: pictured ? "spinning" : "slow_start", idle: false };
      if (reached && (fired === null || lastMove < fired.since))
        fired = { ...reached, about, since: lastMove };
    }
    return fired;
  }

  /** The four-hour question: once the run has gone on for {@link LONG_RUN_SECONDS} (with its earlier attempts, and as the
   *  no-progress rule counts time: the PC asleep is not running), the person is asked whether to keep going or stop. It is
   *  never asked while the no-progress question is up, and never again once they said Keep going. It stops nothing. */
  private askIfLong(): void {
    const long = this.policy?.longRun;
    if (!long || this.keptGoing || this.longQuestion || this.question) return;
    const now = this.clock();
    const ranMs = this.ranMs() + Math.max(0, long.ranBeforeMs ?? 0);
    if (ranMs < LONG_RUN_SECONDS * 1000) return;
    const seconds = Math.round(ranMs / 1000);
    const logged =
      this.longAsksLogged < MAX_LONG_ASKS_LOGGED &&
      this.trace.record("dialog_shown", "clock", seconds, this.percent);
    if (logged) this.longAsksLogged++;
    this.longQuestion = { seconds, askedAt: now, logged };
    try {
      long.onAsk(seconds, this.percent);
    } catch {
      /* a listener must never disturb an export */
    }
  }

  /** The question that is up, or null: what the card, the Export dialog and the assistant's export list say. */
  asking(): NoProgressQuestion | null {
    const q = this.question;
    return q ? { kind: q.kind, seconds: q.seconds, askedAt: q.askedAt, idle: q.idle } : null;
  }

  /** The four-hour question when it is up, or null: how long the export had run when it was asked (seconds) and when. */
  askingLong(): { seconds: number; askedAt: number } | null {
    const q = this.longQuestion;
    return q ? { seconds: q.seconds, askedAt: q.askedAt } : null;
  }

  /** How long this run has been running, in ms, as the four-hour question counts it: from its start, without the time the
   *  PC slept (a sleep is counted once a tick has come after it). */
  ranMs(): number {
    return Math.max(0, this.clock() - this.runStart);
  }

  /** Whether this run's time, from its start until now, was the export working: what the estimate may learn as this PC's pace
   *  (art-daddy/backlog#366). It was not when the run stood still long enough for the no-progress rule (asked or not), waited
   *  (a standstill while its processes were idle, shorter than the rule), reached the four-hour mark (with its earlier
   *  attempts, as the question counts it, asked or not), or went on while the watch could not see it (the PC asleep, the page
   *  not running). Read when the run has ended. */
  timedWork(): boolean {
    if (this.stood || this.waited || this.unwatched) return false;
    const before = Math.max(0, this.policy?.longRun?.ranBeforeMs ?? 0);
    return this.ranMs() + before < LONG_RUN_SECONDS * 1000;
  }

  /** The person's answer to the question that is up: `continue` is Keep waiting on the no-progress question (the question
   *  goes, and the rule counts a whole interval again from now) or Keep going on the four-hour one (it never comes back
   *  for this run), `cancel` is a cancel accepted while it was up (Stop, or any other door's cancel; the caller ends the
   *  export). `who` is an {@link ANSWERER_CODE}. `which` names the question the answer was given to: an answer to one that
   *  has since made way for the other answers nothing. False when no such question is up: it went by itself (the export
   *  moved) or was answered already, and the answer counts for nothing. */
  answer(choice: "continue" | "cancel", who: number, which?: RunQuestion): boolean {
    if (this.question && which !== "long_run") {
      if (choice === "continue") this.keptWaitingAt = this.clock();
      this.close(choice, who);
      return true;
    }
    if (this.longQuestion && which !== "no_progress") {
      if (choice === "continue") this.keptGoing = true;
      this.closeLong(choice, who);
      return true;
    }
    return false;
  }

  /** The question goes without an answer: the export moved again, the switch was turned off, or the run ended. With `moved`, only a
   *  question that movement answers goes: one about the run (no step was running when it was asked), one about the step that moved, or one
   *  about a step that has since ended; `null` is life the watch cannot give to a step, which answers only a question about the run. Without
   *  it, whatever is up goes. */
  private withdraw(moved?: number | null): void {
    const q = this.question;
    if (!q) return;
    if (
      moved === undefined ||
      q.about === null ||
      q.about === moved ||
      this.steps.get(q.about)?.over !== false
    )
      this.close("dismiss", ANSWERER_CODE.app);
  }

  private close(choice: "continue" | "cancel" | "dismiss", who: number): void {
    const q = this.question;
    if (!q) return;
    this.question = null;
    this.told(q, choice, who);
    try {
      this.policy?.onCleared?.();
    } catch {
      /* a listener must never disturb an export */
    }
  }

  private closeLong(choice: "continue" | "cancel" | "dismiss", who: number): void {
    const q = this.longQuestion;
    if (!q) return;
    this.longQuestion = null;
    this.told(q, choice, who);
    try {
      this.policy?.longRun?.onCleared?.();
    } catch {
      /* a listener must never disturb an export */
    }
  }

  /** How a question went, in the story. A Stop is how the story ends: it is told in the slots kept for endings whatever was
   *  logged before it. The other answers are told for the questions the story showed. */
  private told(
    q: { askedAt: number; logged: boolean },
    choice: "continue" | "cancel" | "dismiss",
    who: number,
  ): void {
    const up = Math.round(Math.max(0, this.clock() - q.askedAt) / 1000);
    if (choice === "cancel") this.trace.record("dialog_choice", "cancel", up, who, true);
    else if (q.logged) this.trace.record("dialog_choice", choice, up, who);
  }

  /** The run ended: the longest gap is final. Records it when it is worth a line. The end of a run is never
   *  a reason to ask: a render that finished on its own just after the limit finished, and a question still up goes
   *  with the run. */
  finish(): number {
    this.observe(false);
    this.withdraw();
    this.closeLong("dismiss", ANSWERER_CODE.app);
    const seconds = Math.round(this.longestGapMs / 1000);
    if (seconds >= GAP_WORTH_RECORDING_SECONDS)
      this.trace.record("heartbeat_gap", "", seconds, this.percent);
    return seconds;
  }

  percentReached(): number {
    return this.percent;
  }
}
