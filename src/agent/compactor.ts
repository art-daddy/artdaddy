// The compaction flow, apart from any store. Before every model round: build the round's request, compact a chat whose
// request would fill COMPACT_AT of the model's window (or that the person asked to compact), then refuse, without
// sending it, a request that still cannot fit. What is measured is the request the round then sends, as the server
// reads it. A compaction itself: clear old bulky reads (free), and when that is not enough, ask the server for a summary
// on the chat's own model (POST /inference/compact, charged like a round).
//
// The chat store drives it for the person's chat (store/chat.ts) and the eval harness for its runs, each with its own
// deps; the rules live here once. The commit is the deps' `commit`: it writes the compaction into the transcript only
// if the work that made it is still current, after the last await, so a Stop, a new message or a project switch during
// the summary call leaves the chat exactly as it was.
import { CreditLimitError } from "../api/usage";
import { SessionExpiredError } from "../api/http";
import type { Turn } from "../store/chatTranscript";
import { requestsForCompaction, requestsForHistory } from "../store/chatTranscript";
import { ClientUpdateRequiredError } from "../update/updater";
import {
  COMPACT_AT,
  COMPACTION_PART,
  CONTEXT_TOO_LONG,
  afterSummaryTokens,
  carriedRequests,
  clearableReads,
  estimateTokens,
  filesRead,
  historyUnits,
  historyView,
  lastAppliedTurn,
  parseCompactReply,
  requestUnits,
  tooLongSentence,
  type Calibration,
  type CompactionPart,
  type CompactionRequest,
  type CompactionTrigger,
  type HistoryMode,
  type RoundRequestShape,
  type WindowReading,
} from "./compaction";
import { RoundHttpError } from "./failureCopy";
import { historyFrameRefs, keptFrames } from "./historyFrames";
import type { InferenceAttachment, RoundResultDTO } from "./types";

/** What the summary call carries besides the transcript, as a round does: the chat's model and effort, the project's
 *  rules (the same as the rounds', so the server builds the same instructions and the cache serves them) and its ids. */
export interface CompactIdentity {
  model: string;
  effort?: string;
  project?: Record<string, unknown> | null;
  project_id?: string;
  transcript_id?: string;
}

/** The body of POST /inference/compact (api-contract.md, section 3), less what every paid call adds (agent/api.ts). */
export interface CompactRequestBody extends CompactIdentity {
  requests: CompactionRequest[];
  trigger: CompactionTrigger;
  focus?: string;
  history_frames: InferenceAttachment[];
}

export interface CompactorDeps {
  /** The chat as it stands now. */
  turns: () => Turn[];
  /** Add `part` at the end of turn `turnId` if the work that made it is still current; false when it is not (nothing
   *  is written, and the compaction ends as if it had been stopped). */
  commit: (turnId: string, part: CompactionPart) => boolean;
  /** POST /inference/compact: the server's answer, or a throw. */
  send: (body: CompactRequestBody, signal: AbortSignal) => Promise<unknown>;
  /** A fresh look at the project for the summary's opening message (agent/stateBlock.ts), or null. */
  stateBlock: (signal: AbortSignal) => Promise<string | null>;
  /** The pictures the chat's rounds re-send for these turns (agent/historyFrames.ts). */
  frames: (turns: Turn[]) => Promise<InferenceAttachment[]>;
  /** The chat's last real count against the size of what it measured. */
  calibration: () => Calibration | null;
  /** A paid read is never cleared: reading it again would bill the person again. */
  isPaid: (tool: string) => boolean;
  identity: () => CompactIdentity;
  newId?: () => string;
  now?: () => number;
}

export type CompactionOutcome =
  | { kind: "compacted"; part: CompactionPart }
  /** Nothing before the turn to summarize and nothing to clear (or the server found no tool round to compact). */
  | { kind: "nothing" }
  /** The server's 413: even the summary request does not fit. Only a new chat helps. */
  | { kind: "too_large" }
  /** The summary call failed (the chat is unchanged). */
  | { kind: "failed"; error: unknown };

export interface CompactOptions {
  trigger: CompactionTrigger;
  focus?: string;
  /** Asked for by the person: summarize even when clearing alone would do. */
  force: boolean;
  /** The model's window, when a round has reported it. */
  window: number | null;
  signal: AbortSignal;
}

/** How many pictures the history re-sends for these turns (counted from the transcript, not read). */
export function historyFrameCount(turns: Turn[]): number {
  return keptFrames(historyFrameRefs(historyView(turns).turns)).length;
}

/** The size, in the estimate's units, of the request a server that rebuilds the history is sent for this chat: the
 *  history as requestsForHistory sends it, less the turns taken back (the server never gives those to the model), with
 *  its pictures as the transcript counts them. A compaction's own estimates use it; the size check before a round
 *  measures the request it built (compaction.ts requestUnits), which comes to the same for such a request. */
export function historyUnitsOf(turns: Turn[]): number {
  return historyUnits(
    requestsForHistory(turns).filter((r) => !r.undone),
    historyFrameCount(turns),
  );
}

/** The estimated tokens of the next request for this chat, scaled by the chat's last real count. */
export function historyEstimate(turns: Turn[], calibration: Calibration | null): number {
  return estimateTokens(historyUnitsOf(turns), calibration);
}

/** The turns with `part` added at the end of turn `turnId`. */
export function withPart(turns: Turn[], turnId: string, part: CompactionPart): Turn[] {
  return turns.map((t) => (t.id === turnId ? { ...t, parts: [...t.parts, part] } : t));
}

function abortError(): Error {
  const e = new Error("the compaction was stopped");
  e.name = "AbortError";
  return e;
}

/** A failure that ends the turn whatever it was doing, as it would end a round: no credits, the session gone, an update
 *  needed. Everything else only means this compaction did not happen. */
function endsTheTurn(e: unknown): boolean {
  return (
    e instanceof CreditLimitError ||
    e instanceof SessionExpiredError ||
    e instanceof ClientUpdateRequiredError
  );
}

let idSeq = 0;
function newCompactionId(now: number): string {
  idSeq = (idSeq + 1) % 1_000_000;
  return `${now.toString(36)}${idSeq.toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

/** One compaction of the chat, made in its last applied turn, which stays in full. Old bulky reads are cleared first;
 *  when that alone brings the next request under COMPACT_AT of the window (and the person did not ask for a summary), no
 *  summary is asked for. Throws an AbortError when stopped or superseded: then nothing was written. */
export async function compactOnce(
  deps: CompactorDeps,
  opts: CompactOptions,
): Promise<CompactionOutcome> {
  const turns = deps.turns();
  const keep = lastAppliedTurn(turns);
  if (!keep) return { kind: "nothing" };
  const calibration = deps.calibration();
  const now = deps.now?.() ?? Date.now();
  const id = deps.newId?.() ?? newCompactionId(now);
  // "Before" is the chat's last real count where there is one (what the window was last measured at), else the estimate.
  const before = calibration?.input_tokens ?? historyEstimate(turns, calibration);
  const cleared = clearableReads(turns, deps.isPaid);
  const draft = (method: CompactionPart["method"], extra: Partial<CompactionPart> = {}) =>
    ({
      kind: COMPACTION_PART,
      id,
      method,
      trigger: opts.trigger,
      cleared,
      before_tokens: before,
      after_tokens: before,
      at: new Date(now).toISOString(),
      ...extra,
    }) as CompactionPart;
  const finish = (part: CompactionPart, server: number | null = null): CompactionOutcome => {
    const next = withPart(turns, keep.id, part);
    // After a summary the server's own count stands for what it built; the app adds what only it sends.
    part.after_tokens =
      server === null
        ? historyEstimate(next, calibration)
        : afterSummaryTokens(server, historyUnitsOf(next), part.summary_text ?? "", calibration);
    if (opts.signal.aborted || !deps.commit(keep.id, part)) throw abortError();
    return { kind: "compacted", part };
  };

  const clearing = draft("cleared");
  if (cleared.length && !opts.force && opts.window !== null) {
    const after = historyEstimate(withPart(turns, keep.id, clearing), calibration);
    if (after < COMPACT_AT * opts.window) return finish(clearing);
  }

  const view = historyView(turns);
  const requests = requestsForCompaction(turns, keep.id);
  if (requests.length <= (view.lead ? 1 : 0))
    return cleared.length ? finish(clearing) : { kind: "nothing" };
  const at = view.turns.findIndex((t) => t.id === keep.id);
  const earlier = at < 0 ? [] : view.turns.slice(0, at);

  let raw: unknown;
  let state: string | null;
  try {
    [raw, state] = await Promise.all([
      deps.frames(earlier).then((frames) => {
        // The paid call's last moment: a Stop or a newer message while the pictures were read sends nothing.
        if (opts.signal.aborted) throw abortError();
        return deps.send(
          {
            ...deps.identity(),
            requests,
            trigger: opts.trigger,
            ...(opts.focus ? { focus: opts.focus } : {}),
            history_frames: frames,
          },
          opts.signal,
        );
      }),
      deps.stateBlock(opts.signal).catch(() => null),
    ]);
  } catch (e) {
    if (opts.signal.aborted || (e as { name?: unknown } | null)?.name === "AbortError") throw e;
    if (endsTheTurn(e)) throw e;
    const code = e instanceof RoundHttpError ? e.serverCode : null;
    if (code === "nothing_to_compact")
      return cleared.length ? finish(clearing) : { kind: "nothing" };
    if (code === CONTEXT_TOO_LONG) return { kind: "too_large" };
    return { kind: "failed", error: e };
  }
  if (opts.signal.aborted) throw abortError();
  const reply = parseCompactReply(raw);
  if (!reply) return { kind: "failed", error: new Error("the summary could not be read") };
  const { carried, dropped } = carriedRequests(view.summary);
  // The files are read from the turns as the transcript holds them: a read the clearing stubbed was still read.
  const files = filesRead(turns.slice(view.keptFrom, view.keptFrom + earlier.length), [
    ...(view.summary?.files_read ?? []),
  ]);
  return finish(
    draft("summary", {
      summary: reply.summary,
      summary_text: reply.summary_text,
      ...(carried.length ? { carried } : {}),
      ...(dropped ? { carried_dropped: dropped } : {}),
      ...(files.length ? { files_read: files } : {}),
      ...(state ? { state_block: state } : {}),
      ...(reply.credits !== null ? { credits: reply.credits } : {}),
    }),
    reply.after_tokens,
  );
}

/** A round's request as it goes out: the body, built once from the chat as it stood, and how the server reads it. The
 *  size check measures this object, and the caller sends this same object. */
export interface OutgoingRound<B extends RoundRequestShape = RoundRequestShape> {
  body: B;
  history: HistoryMode;
}

/** What the gate before a round needs from its caller. */
export interface RoundGate<B extends RoundRequestShape = RoundRequestShape> {
  /** The model's window: as the chat's last round reported it, else the one the app assumes for the model before any has
   *  (compaction.ts assumedWindow). Never unknown: no round is sent unmeasured. */
  window: () => WindowReading;
  /** The request this round sends, built from the chat as it stands now: once, and once more after a compaction changed
   *  the chat. One that goes out as an older server's (history "legacy": the chat as it is, every turn in full) is never
   *  compacted there, only refused when it cannot fit. */
  build: () => Promise<OutgoingRound<B>>;
  /** A compaction the person asked for (by hand while the turn ran, or Compact and retry), taken once. */
  takeRequest: () => { trigger: "manual" | "retry"; focus?: string } | null;
  /** May a compaction run by itself now? (Not after the person's Undo; not again in a turn where one could not help.) */
  autoAllowed: () => boolean;
  /** A compaction began, and ended however it ended (null when it was stopped). */
  started?: (trigger: CompactionTrigger) => void;
  ended?: (outcome: CompactionOutcome | null) => void;
}

/** The round's request, measured, to be sent as it is; or its refusal, with nothing sent. */
export type PreparedRound<B extends RoundRequestShape = RoundRequestShape> =
  { send: OutgoingRound<B>; estimate: number } | { refusal: RoundResultDTO };

/** The refusal of a request that cannot fit, as the round's own error frame (api-contract.md, section 2): it ends the
 *  turn with the "Too long for this chat" card, and nothing was sent. `compactable` false: a compaction cannot help. */
export function tooLongRound(
  estimate: number,
  reading: WindowReading,
  compactable: boolean,
): RoundResultDTO {
  const result: RoundResultDTO & { input_tokens: number; window: number; compactable: boolean } = {
    kind: "error",
    pending_calls: [],
    final_text: "",
    error: tooLongSentence(estimate, reading.window, reading.model),
    error_code: CONTEXT_TOO_LONG,
    finish_reason: "",
    usage: {},
    provider_snapshot: {},
    input_tokens: estimate,
    window: reading.window,
    compactable,
  };
  return result;
}

/** Before a model round (every one: a message's first, each step between tool calls, an answered approval, a retry, a
 *  Continue): build the round's request, compact a chat whose request would fill COMPACT_AT of the window (or that the
 *  person asked to compact) and build it again, then refuse a request that still cannot fit. What is measured is the
 *  request built, as the server reads it (compaction.ts requestUnits), and that same request is what the caller sends:
 *  the size check and the send cannot drift apart. */
export async function prepareRound<B extends RoundRequestShape>(
  deps: CompactorDeps,
  gate: RoundGate<B>,
  signal: AbortSignal,
): Promise<PreparedRound<B>> {
  const reading = gate.window();
  const measure = (out: OutgoingRound<B>): number =>
    estimateTokens(requestUnits(out.body, out.history), deps.calibration());
  let round = await gate.build();
  let estimate = measure(round);
  // A summary can be asked for only where the request goes out as the client's history: an older server is sent the
  // chat as it is, whatever a compaction made of it. A request for one stays untaken there.
  const compactable = round.history !== "legacy";
  const request = compactable ? gate.takeRequest() : null;
  let outcome: CompactionOutcome | null = null;
  const due =
    compactable &&
    (request !== null || (gate.autoAllowed() && estimate >= COMPACT_AT * reading.window));
  if (due) {
    const trigger: CompactionTrigger = request?.trigger ?? "auto";
    gate.started?.(trigger);
    try {
      outcome = await compactOnce(deps, {
        trigger,
        ...(request?.focus ? { focus: request.focus } : {}),
        force: request !== null,
        window: reading.window,
        signal,
      });
    } finally {
      gate.ended?.(outcome);
    }
    // The chat the round sends changed: its request is built again, and that one is measured and sent.
    if (outcome?.kind === "compacted") {
      round = await gate.build();
      estimate = measure(round);
    }
  }
  if (estimate <= reading.window) return { send: round, estimate };
  // "Compact and retry" can help only where a summary can be asked for, and when no compaction ran just now or one
  // failed: one that ran, found nothing, or was refused as too large leaves nothing more to compact.
  return {
    refusal: tooLongRound(
      estimate,
      reading,
      compactable && (outcome === null || outcome.kind === "failed"),
    ),
  };
}
