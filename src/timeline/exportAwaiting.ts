// An export an outside assistant asked for over MCP, while it waits on the person's yes.
//
// The check before an export can need the person (not enough free memory or space, or a heads-up that it will take a
// while), and it asks in ArtDaddy's own window. A program over MCP waits for its reply, and outside programs stop waiting
// long before a person who is not looking at that window answers: one stopped after three minutes and cancelled its call,
// the question went with the call, and the export never started (art-daddy/backlog#320). So the call is answered at
// once, with the export's job id, the moment the request starts waiting on the person, and from then on nothing that
// happens to the call reaches the request: the question stays until the person answers it. The assistant follows the
// export with manage_exports like any other, under the same id, because the export is admitted under the id the caller
// was given.
//
// A lane is the request's own signal while it is asked over MCP. It follows the call's signal until the request starts
// waiting on the person (a cancel of the call before then cancels the request, as it always did); after that only a
// cancel of the export itself stops it. The queue finds a request's lane from the signal its files carry
// (ExportSpec.submissionSignal), so nothing else is passed along.
//
// Pure: the state lives in an instance, the ids and the clock are given to it, and nothing of the app is imported. The
// words the assistant is told are here too, so the app and the eval stand-ins say the same thing.

/** The state manage_exports gives an export that waits on the person's yes. */
export const AWAITING_STATE = "awaiting_confirmation";

/** How a request that waited on the person ended without its file being admitted: the person said Cancel (or put the
 *  question away), the export was cancelled, or something refused it. */
export type LaneOutcome = "declined" | "cancelled" | "failed";

/** What is known of one file of a request a caller was answered for. */
export interface LaneFile {
  /** The job id the caller holds: the export is admitted under it. */
  readonly id: string;
  readonly filename: string;
  readonly operation: "render" | "copy";
  readonly state: typeof AWAITING_STATE | LaneOutcome;
  /** The title of the question the person is asked now (or was asked last). */
  readonly question: string;
  /** When the request started waiting on the person (ms since the epoch). */
  readonly since: number;
  /** A cancel was asked and the request has not ended yet. */
  readonly cancelling: boolean;
  /** How many files wait on the one question, when more than one: a cancel of any of them withdraws all. */
  readonly together?: number;
  readonly error?: string;
}

/** A request asked over MCP. */
export interface Lane {
  /** The request's own signal: the request is given it in place of the call's. */
  readonly signal: AbortSignal;
  /** Resolves when the request starts waiting on the person: the moment the caller is answered. Never resolves for a
   *  request that asks the person nothing. */
  readonly waiting: Promise<void>;
  /** When the call came (ms since the epoch). */
  readonly openedAt: number;
}

export interface AwaitingRegistry {
  /** A request is about to be made over MCP: its lane, whose signal follows `call` until the request waits on the person. */
  open(call: AbortSignal | undefined): Lane;
  /** The lane of the request whose files carry `signals`, when every one carries the same lane's signal; undefined for a
   *  request asked any other way. */
  laneOf(signals: ReadonlyArray<AbortSignal | undefined>): Lane | undefined;
  /** The request is about to ask the person `question` about `files`. The first time, each file gets the id it is to be
   *  admitted under, the lane stops following the call and the caller is answered; after that the question and the names
   *  are brought up to date. Nothing happens for a request that was already stopped: its call gets its own answer. */
  ask(
    lane: Lane,
    files: ReadonlyArray<{ readonly filename: string; readonly operation: "render" | "copy" }>,
    question: string,
  ): void;
  /** The id file `index` of the request is to be admitted under: the one its caller was given, or undefined when the
   *  caller was given none. */
  idOf(lane: Lane, index: number): string | undefined;
  /** Every file of the request, in order, as its caller was told of it (none before it was answered). */
  filesOf(lane: Lane): LaneFile[];
  /** File `index` was admitted under its id: from now on the queue's own record answers for it. */
  admitted(lane: Lane, index: number): void;
  /** The request is over. Every file of it that was not admitted ends as `outcome` (as `failed` when it is null: nothing
   *  else can leave one behind), and those are returned. A lane whose caller was never answered is forgotten. */
  end(lane: Lane, outcome: LaneOutcome | null, error?: string): LaneFile[];
  /** Stop the request of the file `id` while it waits on the person (every file of that request stops with it). True
   *  when it was waiting; false for an id that is not waiting. */
  cancel(id: string): boolean;
  /** A file that waits on the person, or whose request ended without admitting it. */
  view(id: string): LaneFile | undefined;
  /** Every such file, oldest first. */
  views(): LaneFile[];
  /** Whether the file `id` (any file, for null) is waiting on the person. */
  isWaiting(id: string | null): boolean;
  /** Forget everything. */
  reset(): void;
}

/** How many files of ended requests are kept for manage_exports, newest last; the queue keeps as many finished exports. */
export const KEEP_ENDED = 50;

interface LaneState extends Lane {
  readonly own: AbortController;
  readonly unfollow: () => void;
  readonly answer: () => void;
  answered: boolean;
  over: boolean;
  question: string;
  since: number;
  cancelling: boolean;
  files: Array<{ id: string; filename: string; operation: "render" | "copy"; admitted: boolean }>;
}

export function createAwaitingRegistry(deps: {
  newId: () => string;
  now: () => number;
  /** Told after every change a reader of the list could see. */
  changed?: () => void;
}): AwaitingRegistry {
  let bySignal = new WeakMap<AbortSignal, LaneState>();
  /** The files of answered lanes that wait, and of ended lanes that did not admit them, by id. */
  const byId = new Map<string, { lane: LaneState; index: number }>();
  const ended: LaneFile[] = [];
  const changed = (): void => {
    try {
      deps.changed?.();
    } catch {
      // a reader's trouble is never the request's
    }
  };
  const internal = (lane: Lane): LaneState | undefined => {
    const found = bySignal.get(lane.signal);
    return found === lane ? found : undefined;
  };
  const fileOf = (lane: LaneState, index: number): LaneFile => ({
    id: lane.files[index].id,
    filename: lane.files[index].filename,
    operation: lane.files[index].operation,
    state: AWAITING_STATE,
    question: lane.question,
    since: lane.since,
    cancelling: lane.cancelling,
    ...(lane.files.length > 1 ? { together: lane.files.length } : {}),
  });

  return {
    open(call) {
      const own = new AbortController();
      const follow = (): void => own.abort(call?.reason);
      if (call?.aborted) own.abort(call.reason);
      else call?.addEventListener("abort", follow, { once: true });
      let answer!: () => void;
      const waiting = new Promise<void>((resolve) => (answer = resolve));
      const lane: LaneState = {
        signal: own.signal,
        waiting,
        openedAt: deps.now(),
        own,
        unfollow: () => call?.removeEventListener("abort", follow),
        answer,
        answered: false,
        over: false,
        question: "",
        since: 0,
        cancelling: false,
        files: [],
      };
      bySignal.set(own.signal, lane);
      return lane;
    },

    laneOf(signals) {
      const first = signals[0];
      if (!first || signals.some((signal) => signal !== first)) return undefined;
      // A lane leaves this map at its end, so one found here is not over.
      return bySignal.get(first);
    },

    ask(handle, files, question) {
      const lane = internal(handle);
      if (!lane || lane.over) return;
      if (!lane.answered) {
        // A request already stopped (the call was cancelled while it was being checked) asks nobody: its call is still
        // there to be told so.
        if (lane.own.signal.aborted) return;
        lane.answered = true;
        lane.unfollow();
        lane.since = deps.now();
      }
      lane.question = question;
      files.forEach((file, index) => {
        const known = lane.files[index];
        if (known) known.filename = file.filename;
        else {
          const id = deps.newId();
          lane.files.push({
            id,
            filename: file.filename,
            operation: file.operation,
            admitted: false,
          });
          byId.set(id, { lane, index });
        }
      });
      lane.answer();
      changed();
    },

    idOf(handle, index) {
      const lane = internal(handle);
      return lane?.answered && !lane.over ? lane.files[index]?.id : undefined;
    },

    filesOf(handle) {
      const lane = internal(handle);
      return lane?.answered ? lane.files.map((_, index) => fileOf(lane, index)) : [];
    },

    admitted(handle, index) {
      const lane = internal(handle);
      const file = lane?.files[index];
      if (!lane || !file || file.admitted) return;
      file.admitted = true;
      byId.delete(file.id);
      changed();
    },

    end(handle, outcome, error) {
      const lane = internal(handle);
      if (!lane || lane.over) return [];
      lane.over = true;
      lane.unfollow();
      bySignal.delete(lane.signal);
      if (!lane.answered) return [];
      const now: LaneFile[] = [];
      lane.files.forEach((file, index) => {
        if (file.admitted) return;
        const done: LaneFile = {
          ...fileOf(lane, index),
          state: outcome ?? "failed",
          cancelling: false,
          ...(error ? { error } : {}),
        };
        now.push(done);
        ended.push(done);
      });
      // Every file kept here belongs to a request that is over: the oldest go, from the list and from the ids.
      while (ended.length > KEEP_ENDED) byId.delete(ended.shift()!.id);
      changed();
      return now;
    },

    cancel(id) {
      const found = byId.get(id);
      if (!found || found.lane.over || found.lane.files[found.index].admitted) return false;
      found.lane.cancelling = true;
      found.lane.own.abort();
      changed();
      return true;
    },

    view(id) {
      const found = byId.get(id);
      if (!found) return undefined;
      if (!found.lane.over) return fileOf(found.lane, found.index);
      return ended.find((file) => file.id === id);
    },

    views() {
      const out: LaneFile[] = [...ended];
      for (const { lane, index } of byId.values())
        if (!lane.over && !lane.files[index].admitted) out.push(fileOf(lane, index));
      return out.sort((a, b) => a.since - b.since);
    },

    isWaiting(id) {
      if (id !== null) {
        const found = byId.get(id);
        return !!found && !found.lane.over && !found.lane.files[found.index].admitted;
      }
      for (const { lane, index } of byId.values())
        if (!lane.over && !lane.files[index].admitted) return true;
      return false;
    },

    reset() {
      for (const { lane } of byId.values()) lane.unfollow();
      bySignal = new WeakMap();
      byId.clear();
      ended.length = 0;
    },
  };
}

// ── what the assistant is told ─────────────────────────────────────────────────────────────────────────────────────

/** What the caller is told when its export waits on the person: the words the owner agreed for it (2 Dec 2026), what to
 *  tell the person, and how to follow it without starting it again. */
export function awaitingNote(question: string, files: number): string {
  const one = files === 1;
  const it = one ? "it" : "them";
  return [
    "Waiting for your confirmation in the ArtDaddy window.",
    `Before ${one ? "this export starts" : "these exports start"}, ArtDaddy asks the user a question in its window ("${question}"): tell them to answer it there.`,
    "Nothing is rendered until they answer, and the question stays open until they do.",
    `Do not call export again for ${it}.`,
    `Follow ${it} with manage_exports: action 'list' with ${one ? "this job_id" : "a job_id"} and wait_seconds (up to 60) shows '${AWAITING_STATE}' until they answer, then the export's progress like any other, or 'declined' if they choose Cancel.`,
    one
      ? "To withdraw it, call manage_exports action 'cancel' with this job_id."
      : "To withdraw them (all together), call manage_exports action 'cancel' with any one of these job_ids.",
  ].join(" ");
}

/** The `export` reply for a request that waits on the person. `separate` is a call that named separate files
 *  (`media_refs`, `clip_ids`), whose reply lists its files as `exports`, as it does when they start at once. */
export function awaitingReply(
  files: ReadonlyArray<Pick<LaneFile, "id" | "filename">>,
  question: string,
  separate: boolean,
): Record<string, unknown> {
  return {
    ok: true,
    status: AWAITING_STATE,
    ...(separate
      ? { exports: files.map((file) => ({ job_id: file.id, saved_to: file.filename })) }
      : { job_id: files[0]?.id ?? "", saved_to: files[0]?.filename ?? "" }),
    question,
    note: awaitingNote(question, files.length),
  };
}

/** What manage_exports answers to a cancel of a file whose request ended without admitting it: how it ended, and that
 *  there is nothing to stop. */
export function endedCancelAnswer(state: LaneOutcome): Record<string, unknown> {
  return {
    ok: true,
    cancelled: false,
    state,
    note:
      state === "declined"
        ? "the user chose Cancel on ArtDaddy's question, so it never started; nothing to cancel"
        : state === "cancelled"
          ? "that export was already cancelled"
          : "that export never started; nothing to cancel",
  };
}

/** What the assistant is told in manage_exports about a file whose request waits on the person, or ended without
 *  admitting it. A failed one carries `failure`, the words the list gives any failed export. */
export function laneRow(
  file: LaneFile,
  now: number,
  failure?: Record<string, unknown>,
): Record<string, unknown> {
  const base = { job_id: file.id, filename: file.filename, state: file.state };
  switch (file.state) {
    case AWAITING_STATE:
      return {
        ...base,
        elapsed_s: Math.max(0, Math.round((now - file.since) / 1000)),
        question: file.question,
        ...(file.cancelling ? { cancelling: true } : {}),
        note: `Waiting for the user's answer to ArtDaddy's question in its window ("${file.question}"). Nothing is rendered until they answer it there;         tell them so, and do not export again.${
          file.together
            ? ` These ${file.together} files wait on that one question: a cancel of any one of them withdraws all ${file.together}.`
            : ""
        }`,
      };
    case "declined":
      return {
        ...base,
        note: "The user chose Cancel on ArtDaddy's question in its window, so nothing was exported. Do not export again unless they ask.",
      };
    case "cancelled":
      return {
        ...base,
        note: "Cancelled before the user answered ArtDaddy's question; nothing was exported.",
      };
    case "failed":
      return { ...base, ...(file.error ? { error: file.error } : {}), ...(failure ?? {}) };
  }
}
