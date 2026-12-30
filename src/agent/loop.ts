// The client-owned agent loop: one turn = rounds of /inference interleaved with
// tool execution, mirroring the server engine's approve / batch / continue state
// machine (turn/engine.py). Provider calls, prompt composition, and secret
// tools live server-side; this owns the LOOP: gating, parallel-call batching,
// the continue-cap, and emitting the same chat events the SSE path did.
//
// Self-contained + dependency-injected (infer / runTool / emit / mode / session)
// so it unit-tests without a store, a socket, or a real model.
import type {
  InferenceAttachment,
  PendingCall,
  RoundInput,
  RoundResultDTO,
  ToolResultItem,
  Usage,
} from "./types";
import { capToolResult } from "./truncate";
import { scrubAbsolutePaths } from "./scrubPaths";
import { MAX_CONCURRENT_READS, toolEffect } from "./toolEffect";
import { refusedFramesOf } from "./refusedFrames";
import { CONTEXT_TOO_LONG, refusalCost } from "./compaction";
import { CUT_AT_CAP } from "./cutReply";
import {
  createToolTrace,
  flushAgentEvents,
  recordAgentOutput,
  recordToolDenied,
  type AgentEventContext,
  type ToolTrace,
} from "../api/agentEvents";
import type { ApprovalMode } from "../api/types";
import { isAbortFailure, looksLikeAbort, startedAnswer, stoppedAnswer } from "../lib/stopped";

// Re-exported so callers of the loop don't need to reach into the API types.
export type { ApprovalMode };

// APPROVAL POLICY — two modes, and BOTH auto-run ordinary tool calls. An agent
// that needs a click per edit is not usable, and every timeline edit is
// reversible through the shared undo stack. The modes differ only on the calls
// that are HARD TO TAKE BACK or that COST SOMETHING:
//   PAID        — bills the user's account on every call.
//   EXTERNAL    — pulls third-party content onto the user's machine.
//   DESTRUCTIVE — deletes the user's media, cascading across the timeline.
// "default" asks before those; "autopilot" runs them too.
export const PAID_TOOLS = new Set<string>([
  // Generation — real money per call, and NOT undoable.
  "generate_image",
  "generate_video",
  "generate_voiceover",
  "generate_music",
  // Paid vision / analysis reads — cheaper each, but they bill PER CALL and an
  // agent can fire a great many of them inside one turn.
  "video_ask",
  "video_find_moment",
  "image_ask",
  "vision_describe",
  "find_content",
  // Runs a paid analyze pass over every reference clip before it writes a style.
  "extract_style",
]);

/** Pulls third-party content onto the user's machine. */
export const EXTERNAL_FETCH_TOOLS = new Set<string>(["download_video", "get_page_image"]);

/** Costly server-side, but LOCAL compute on the user's own machine — no bill and
 *  no third-party fetch, so asking first would only be friction. Named explicitly
 *  so the conformance guard can tell "deliberately ungated" from "forgotten". */
export const LOCAL_COMPUTE_TOOLS = new Set<string>([
  "export",
  "get_transcript",
  "add_captions",
  "run_ffmpeg",
]);

/** True when THIS call deletes user data. `library_op` is the one tool whose
 *  destructiveness lives in an ARGUMENT rather than the name, so it is
 *  classified per call — a name-only allowlist would wave the delete through. */
export function isDestructive(name: string, args?: Record<string, unknown>): boolean {
  return name === "library_op" && args?.action === "delete";
}

/** The whole "default" gate in one place, so the policy is testable on its own
 *  and there is exactly one definition of "this needs a human". */
export function needsApproval(name: string, args?: Record<string, unknown>): boolean {
  return PAID_TOOLS.has(name) || EXTERNAL_FETCH_TOOLS.has(name) || isDestructive(name, args);
}

// After this many auto-approved steps in one drive, PAUSE and offer Continue.
// Autopilot is trusted to run longer before it checks in. Checked only BETWEEN batches
// (owner, 2026-10-02): a pause inside one left the rest of the batch unanswered, and the
// provider refused the next request for it (UJ-008, one model response issued 30 calls).
export const CONTINUE_CAPS: Record<ApprovalMode, number> = { default: 40, autopilot: 80 };

export interface LoopDeps {
  eventContext: () => AgentEventContext;
  /** Run one model round (POST /inference), optionally with media the model
   *  should SEE this round. MUST persist the refreshed provider snapshot so the
   *  next round chains the conversation. */
  infer: (roundInput: RoundInput, attachments?: InferenceAttachment[]) => Promise<RoundResultDTO>;
  /** Execute one (client) tool and return its result object. */
  runTool: (name: string, args: Record<string, unknown>, trace: ToolTrace) => Promise<unknown>;
  /** A call the person is about to be asked about, with every setting it left open filled in; null when it has none to fill.
   *  Asked once per call, before the question: what the card showed is what an Allow runs, whatever changed in between.
   *  Optional: without it a call runs as the model wrote it. */
  settle?: (name: string, args: Record<string, unknown>) => Promise<Record<string, unknown> | null>;
  /** Why the tool would refuse a call the person is about to be asked about, in its words, or null. Such a call is answered
   *  with them instead of being asked about, so no Allow is given for a call that will not be made. Optional. */
  refusal?: (name: string, args: Record<string, unknown>) => Promise<string | null>;
  /** The whole answer a call the person would be asked about gets without running: a paid read of media not ready yet
   *  answers its status for free (tools/paidReadStatus.ts). Nobody is asked and the tool does not run. Optional. */
  statusAnswer?: (name: string, args: Record<string, unknown>) => Promise<object | null>;
  /** Read a tool result's `_attachments` (media the model should SEE) into
   *  inference attachments for the NEXT round. Optional. */
  collectAttachments?: (rawAttachments: unknown) => Promise<InferenceAttachment[]>;
  /** Emit a chat event (same shape the server streamed over SSE). */
  emit: (event: string, data: Record<string, unknown>) => void;
  /** Current approval mode (read live each step). */
  mode: () => ApprovalMode;
  /** User pressed Stop — force manual approval + halt the auto loop. */
  stopped: () => boolean;
  /** Fold one round's usage into the running session cost/tokens, with the server's account of the window after it
   *  (the round's `context`, outside data; absent from an older server). */
  onUsage: (usage: Usage, context?: unknown) => void;
  /** Build the SessionState payload for turn_paused / turn_done. */
  session: () => Record<string, unknown>;
  /** Report an unexpected tool exception (best-effort telemetry). Optional. */
  onToolError?: (name: string, args: Record<string, unknown>, err: unknown) => void;
  /** Fields the app adds to a round that returns tool outputs, e.g. that the timeline changed
   *  outside the chat (UJ-028). Asked once per such round, right before it is sent. Optional. */
  noteForRound?: () => Record<string, string> | null;
}

function pendingDict(
  c: PendingCall,
  settled?: Record<string, unknown> | null,
): Record<string, unknown> {
  return {
    call_id: c.call_id,
    name: c.name,
    arguments: c.arguments ?? {},
    rationale: c.rationale ?? "",
    reasoning_summary: c.reasoning_summary ?? [],
    ...(settled ? { settled } : {}),
  };
}

function asResult(v: unknown): Record<string, unknown> {
  return v !== null && typeof v === "object" && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : { result: v };
}

/** A number unique to one model round, so the server can tell where a round's calls end
 *  (it shows a round's frames after ALL of that round's outputs). Monotonic for the app's
 *  lifetime; only equality within one turn is ever compared. */
let roundSeq = 0;

/** The images a result showed the model, in order: what the app re-sends in later rounds.
 *  References only (paths), never bytes; video/audio attachments are not history frames. */
function frameRefs(rawAtts: unknown): Array<{ path: string; caption?: string }> {
  if (!Array.isArray(rawAtts)) return [];
  const out: Array<{ path: string; caption?: string }> = [];
  for (const a of rawAtts) {
    if (!a || typeof a !== "object") continue;
    const { path, kind, caption } = a as { path?: unknown; kind?: unknown; caption?: unknown };
    if (typeof path !== "string" || !path) continue;
    if ((kind ?? "image") !== "image") continue;
    out.push(typeof caption === "string" && caption ? { path, caption } : { path });
  }
  return out;
}

/** Drives ONE agent turn client-side. Pauses at an approval gate or the
 *  continue-cap; `approve` / `deny` / `continueRun` resume the same runner. */
export class ClientTurnRunner {
  private batch: PendingCall[] = [];
  private results: ToolResultItem[] = [];
  private pendingAtts: InferenceAttachment[] = [];
  // Approval answers for THIS round, keyed by call_id. Cleared when the batch drains so a
  // later round never inherits a decision the user made about a different call.
  private decisions = new Map<string, { allowed: boolean; reason?: string }>();
  private autoSteps = 0;
  /** The model round that has no answer yet (it threw, or came back as an error): what it was sent and
   *  which tool outputs rode it. Null whenever the last round answered. */
  private lastRound: {
    input: RoundInput;
    atts: InferenceAttachment[];
    sent: ToolResultItem[];
  } | null = null;
  // Per call of the current round: its round marker, and the round's prose (first call only).
  private callRound = new Map<string, number>();
  private rationale = new Map<string, string>();
  // One drive at a time. An answer, a Continue or a retry that comes while the batch runs starts no second drive over it:
  // it is recorded, and the running drive reads it at its next step. Two drives over one batch ran an allowed call twice
  // (two paid calls for one Allow) and asked again for a call that had already run (art-daddy/backlog#738, review 3).
  private driving = false;
  // An answer came while a drive ran.
  private late = false;
  // The calls of this round that were run or answered: none is run, asked for or decided again, by any drive.
  private answered = new Set<string>();
  // The calls of this round the person was asked about, as the card showed them (LoopDeps.settle).
  private settled = new Map<string, Record<string, unknown> | null>();
  // The calls of this round answered without asking or running, by that answer: their tool's refusal
  // (LoopDeps.refusal) or a status (LoopDeps.statusAnswer). Recorded in turn.
  private unasked = new Map<string, Record<string, unknown>>();

  constructor(private readonly d: LoopDeps) {}

  /** The tool call currently awaiting the user, if paused at an approval gate. */
  get pending(): PendingCall | null {
    return this.batch[0] ?? null;
  }

  private shouldAuto(call: PendingCall): boolean {
    if (this.d.stopped()) return false;
    if (this.d.mode() === "autopilot") return true;
    // "default": everything reversible and free runs; money, downloads and
    // deletion ask first.
    return !needsApproval(call.name, call.arguments);
  }

  /** Start a turn from a fresh user message. `carried` are outputs owed from a turn that
   *  ended with calls unanswered (see takeUnsentResults) — they must ride along or the
   *  provider rejects the whole request. The message travels as an extra text because a
   *  round carrying tool results ignores `user_text` (both providers append extras). */
  async start(userText: string, carried: ToolResultItem[] = []): Promise<void> {
    await this.drive(async () => {
      this.pendingAtts = [];
      this.d.emit("turn_start", {});
      const input: RoundInput = carried.length
        ? { tool_results: carried, extra_texts: userText ? [userText] : [] }
        : { user_text: userText };
      await this.runRound(input, []);
    });
  }

  /** The one way a drive starts (a turn, an answer, Continue, a retry). While one runs, another does not start. */
  private async drive(work: () => Promise<void>): Promise<void> {
    if (this.driving) return;
    this.driving = true;
    try {
      await work();
      // An answer that landed after this drive last looked at the batch (it had just stopped at the card) is read here,
      // still inside this drive, so it is never left with nothing to run it.
      while (this.late) {
        this.late = false;
        if (this.batch.length && !this.d.stopped() && !this.undecided().length)
          await this.runBatch();
      }
    } finally {
      this.driving = false;
      this.late = false;
      void flushAgentEvents();
    }
  }

  /** Whether a call of this round may still be answered by the person: one that ran, was answered or needs no asking may not. */
  private answerable(call: PendingCall): boolean {
    return !this.answered.has(call.call_id) && !this.unasked.has(call.call_id);
  }

  /** The gated calls of this round still waiting for an answer: never one that ran, was answered or needs no asking. */
  private undecided(): PendingCall[] {
    return this.batch.filter(
      (c) => !this.shouldAuto(c) && !this.decisions.has(c.call_id) && this.answerable(c),
    );
  }

  /** Outputs owed for tool calls the model emitted that we never answered — Stop, or the
   *  user walking away from an approval gate and typing something else.
   *
   *  OpenAI keeps the conversation server-side and refuses the NEXT request until every
   *  function_call it issued has exactly one output ("No tool output found for function
   *  call ..."), so abandoning a call silently breaks the chat until it is reset. Taking
   *  these clears the debt; they are answered truthfully rather than fabricated, so the
   *  model can see the call did not run. Each call is owed once: one that answered owes its
   *  answer, and one handed to its tool that has not answered (Stop does not end a tool that
   *  ignores it) owes that it may have run, never that it did not. */
  takeUnsentResults(): ToolResultItem[] {
    const owed: ToolResultItem[] = [
      ...this.results,
      ...this.batch
        .filter((c) => !this.results.some((r) => r.call_id === c.call_id))
        .map((c) => ({
          call_id: c.call_id,
          name: c.name,
          result: this.answered.has(c.call_id)
            ? startedAnswer()
            : { ok: false, error: "not run — the turn was stopped before this tool call" },
        })),
    ];
    this.results = [];
    this.batch = [];
    return owed;
  }

  private async handle(rr: RoundResultDTO): Promise<void> {
    this.d.onUsage(rr.usage ?? {}, rr.context);
    // Pictures the provider refused go to the store FIRST, whatever the round became: they are marked in the transcript before
    // the round's own events land, so the next round, even a retry of this one, no longer carries them.
    const refused = refusedFramesOf(rr.refused_frames);
    if (refused.length) this.d.emit("frames_refused", { frames: refused });
    if (rr.kind === "error") {
      // The typed code and the failed call's id travel with the sentence when the round has them, so the store can
      // report the turn by the failure's name. A round without them emits exactly what it always did. A refusal of a
      // request too long for the window (the server's, or the app's own before sending) also carries its two numbers,
      // whether a compaction can help, whether its figure is the app's own measure, and what it cost: the credits it
      // booked, and whether a model call of it ran (then the answer stopped part-way and was charged, and the card must
      // not say it was not sent).
      const extra = rr as {
        input_tokens?: unknown;
        window?: unknown;
        compactable?: unknown;
        by_app?: unknown;
      };
      const tooLong = rr.error_code === CONTEXT_TOO_LONG;
      const cost = tooLong ? refusalCost(rr) : null;
      this.d.emit("error", {
        error: rr.error || "error",
        ...(rr.error_code ? { error_code: rr.error_code } : {}),
        ...(rr.request_id ? { request_id: rr.request_id } : {}),
        ...(Number.isFinite(extra.input_tokens) ? { input_tokens: extra.input_tokens } : {}),
        ...(Number.isFinite(extra.window) ? { window: extra.window } : {}),
        ...(typeof extra.compactable === "boolean" ? { compactable: extra.compactable } : {}),
        ...(tooLong && extra.by_app === true ? { by_app: true } : {}),
        ...(cost && cost.credits !== null ? { credits: cost.credits } : {}),
        ...(cost?.ran ? { ran: true } : {}),
        // What the round showed before it failed, as the server recorded it: the store keeps it with the turn when it
        // is longer than what reached the app. An older server sends "".
        ...(typeof rr.final_text === "string" && rr.final_text.trim()
          ? { final_text: rr.final_text }
          : {}),
      });
      return;
    }
    // The round's encrypted reasoning goes into the transcript BEFORE anything the round
    // produced: the server rebuilds the model's input from the transcript in this order.
    const round = ++roundSeq;
    for (const ri of rr.reasoning_items ?? []) {
      if (ri?.id && ri?.encrypted_content)
        this.d.emit("reasoning_item", {
          id: ri.id,
          encrypted_content: ri.encrypted_content,
          round,
        });
    }
    if (rr.kind === "text") {
      if (rr.final_text) {
        // A reply the server cut at its length limit says so (an older server never does): it is the turn's answer,
        // but not a whole one, so it takes the place of nothing the turn kept (store/chat.ts).
        this.d.emit("text", {
          text: rr.final_text,
          ...(rr.finish_reason === CUT_AT_CAP ? { finish_reason: CUT_AT_CAP } : {}),
        });
        recordAgentOutput(rr.final_text, this.d.eventContext());
      }
      this.d.emit("turn_done", this.d.session());
      return;
    }
    // tool_calls: surface any reasoning, then run the batch (N=1 for single-call
    // vendors; N>1 for parallel calls, surfaced one at a time).
    const reasoning = (rr.pending_calls ?? []).flatMap((c) => c.reasoning_summary ?? []);
    if (reasoning.length) this.d.emit("reasoning", { text: reasoning.join("\n") });
    this.batch = (rr.pending_calls ?? []).slice();
    this.callRound.clear();
    this.rationale.clear();
    this.answered.clear();
    this.settled.clear();
    this.unasked.clear();
    for (const c of this.batch) this.callRound.set(c.call_id, round);
    const first = this.batch[0];
    if (first?.rationale) this.rationale.set(first.call_id, first.rationale);
    this.results = [];
    await this.driveBatch();
  }

  private async driveBatch(): Promise<void> {
    try {
      await this.runBatch();
    } finally {
      void flushAgentEvents();
    }
  }

  private async runBatch(): Promise<void> {
    for (;;) {
      // Stop pressed: end the turn now (don't pause at an approval gate, don't
      // start another round). The in-flight round is aborted separately.
      if (this.d.stopped()) return this.endTurn();
      if (this.batch.length === 0) break;
      const given = this.unasked.get(this.batch[0].call_id);
      if (given !== undefined) {
        this.recordUnasked(this.batch[0], given);
        continue;
      }

      // Ask for EVERY approval this round needs in one go. A round with three paid reads
      // used to interrupt the user three times; now it asks once and each call still
      // carries its own Allow/Deny.
      const undecided = this.undecided();
      if (undecided.length > 0) {
        const unread = undecided.filter((c) => !this.settled.has(c.call_id));
        if (unread.length && (this.d.settle || this.d.refusal || this.d.statusAnswer)) {
          for (const c of unread) await this.readForAsking(c);
          continue; // Stop, or a switch to Autopilot, may have come meanwhile
        }
        this.d.emit("awaiting_approval", {
          calls: undecided.map((c) => pendingDict(c, this.settled.get(c.call_id))),
        });
        this.d.emit("turn_paused", this.d.session());
        return; // paused for approval — approve()/deny() resume
      }

      const next = this.batch[0];
      const decided = this.decisions.get(next.call_id);
      if (decided && !decided.allowed) {
        this.recordDenial(next, decided.reason);
        continue;
      }

      // Consecutive READS overlap; a mutation always runs alone, so two writes can never
      // interleave and no read can observe a half-applied edit.
      const group = toolEffect(next.name) === "read" ? this.leadingReads() : [next];

      this.autoSteps += group.length;
      if (group.length === 1) {
        await this.runCall(group[0]);
      } else {
        await Promise.all(group.map((c) => this.runCall(c)));
      }
      this.batch.splice(0, group.length);
    }
    if (this.d.stopped()) return this.endTurn();
    // Batch drained, every call answered. Check in BEFORE the next round, never inside a
    // batch; Continue sends these results.
    if (this.autoSteps >= CONTINUE_CAPS[this.d.mode()]) {
      this.d.emit("turn_paused", { ...this.d.session(), can_continue: true });
      return; // paused at the cap -- continueRun() resumes
    }
    // Feed all results back for the next round, along with any media a tool exposed for the
    // model to SEE (inspect_media pixels). They are taken off the runner BEFORE the round, so
    // the round that follows (handled inside this call) cannot have its own results wiped on
    // the way back out; and a round the server refuses hands them back, still owed.
    const atts = this.pendingAtts;
    this.pendingAtts = [];
    this.decisions.clear();
    const sent = this.results;
    this.results = [];
    this.addRoundNote(sent);
    await this.runRound({ tool_results: sent }, atts, sent);
  }

  /** Read a call before the person is asked about it: the answer it gets without being asked, else its settled form. */
  private async readForAsking(call: PendingCall): Promise<void> {
    const why = (await this.d.refusal?.(call.name, call.arguments).catch(() => null)) ?? null;
    const given =
      why !== null
        ? { ok: false, error: why }
        : ((await this.d.statusAnswer?.(call.name, call.arguments).catch(() => null)) ?? null);
    if (given) this.unasked.set(call.call_id, asResult(given));
    const settled =
      !given && this.d.settle
        ? await this.d.settle(call.name, call.arguments).catch(() => null)
        : null;
    this.settled.set(call.call_id, settled);
  }

  /** Send one model round and carry on with its answer. The round is remembered while it has no
   *  answer: if it throws, or comes back as an error, it can be sent again exactly as it was
   *  ({@link retry}), and what it carried is still owed to a later message. A round that answers
   *  (a reply or tool calls) is forgotten. */
  private async runRound(
    input: RoundInput,
    atts: InferenceAttachment[],
    sent: ToolResultItem[] = [],
  ): Promise<void> {
    this.lastRound = { input, atts, sent };
    let next: RoundResultDTO;
    try {
      next = await this.d.infer(input, atts);
    } catch (e) {
      this.results = [...sent, ...this.results];
      throw e;
    }
    if (next.kind !== "error") this.lastRound = null;
    await this.handle(next);
  }

  /** Whether the round that failed can be sent again as it was. */
  get canRetry(): boolean {
    return this.lastRound !== null;
  }

  /** Send the round that failed again, exactly as it was: the same input and pictures, nothing
   *  retyped. What the round carried rides it again, so it is no longer owed to a later message. */
  async retry(): Promise<void> {
    await this.drive(async () => {
      const last = this.lastRound;
      if (!last) return;
      this.results = this.results.filter((r) => !last.sent.includes(r));
      await this.runRound(last.input, last.atts, last.sent);
    });
  }

  /** Merge the app's note for this round into its LAST output. A note rides inside a tool output,
   *  never as a user message: a user message after a tool output costs the model its reasoning
   *  (see the server's responses_history). The transcript gets the same bytes the round sends. */
  private addRoundNote(sent: ToolResultItem[]): void {
    const note = this.d.noteForRound?.();
    if (!note || !sent.length) return;
    const last = sent[sent.length - 1];
    const result = { ...last.result, ...note };
    sent[sent.length - 1] = { ...last, result };
    this.d.emit("tool_result_note", { call_id: last.call_id, model_result: result });
  }

  /** The run of reads at the head of the batch, capped so a fan-out of ffmpeg-backed reads
   *  cannot take the machine the render also needs. Stops at the first mutation, which is
   *  what keeps the emitted order meaningful. */
  private leadingReads(): PendingCall[] {
    const out: PendingCall[] = [];
    for (const call of this.batch) {
      if (out.length >= MAX_CONCURRENT_READS) break;
      if (toolEffect(call.name) !== "read" || this.unasked.has(call.call_id)) break;
      const decided = this.decisions.get(call.call_id);
      if (decided && !decided.allowed) break; // a denial is recorded, not run
      out.push(call);
    }
    return out;
  }

  /** Answer a call the user refused, truthfully, without running it. */
  private recordDenial(call: PendingCall, reason?: string): void {
    const result = { ok: false, error: reason || "user denied this tool call" };
    this.answerUnrun(call, result);
    // A refusal never reaches the dispatch boundary, so this is the only place it can be
    // counted -- and "the user said no" is a different signal from "the tool failed".
    recordToolDenied(call.name, call.call_id, result.error, this.d.eventContext());
  }

  /** Answer a call without asking or running it, as running it would: its tool's refusal, or a status. It counts
   *  as a step, so a model that keeps asking the same is checked in with. */
  private recordUnasked(call: PendingCall, result: Record<string, unknown>): void {
    this.autoSteps += 1;
    createToolTrace(call.name, call.arguments, this.d.eventContext(), call.call_id).result(result);
    this.answerUnrun(call, result);
  }

  /** Answer the call at the head of the batch without running it, scrubbed and capped like a run's result. */
  private answerUnrun(call: PendingCall, answer: Record<string, unknown>): void {
    const result = capToolResult(scrubAbsolutePaths(answer));
    this.answered.add(call.call_id);
    this.emitCall(call);
    this.d.emit("tool_result", {
      ...result,
      call_id: call.call_id,
      name: call.name,
      model_result: result,
    });
    this.results.push({ call_id: call.call_id, name: call.name, result });
    this.batch.shift();
  }

  /** The tool_call part: the call, its round, and (first call only) the round's prose. */
  private emitCall(call: PendingCall): void {
    this.d.emit("tool_call", this.callPart(call));
  }

  private callPart(call: PendingCall): Record<string, unknown> {
    const part: Record<string, unknown> = {
      call_id: call.call_id,
      name: call.name,
      args: call.arguments,
    };
    const round = this.callRound.get(call.call_id);
    if (round !== undefined) part.round = round;
    const prose = this.rationale.get(call.call_id);
    if (prose) part.rationale = prose;
    return part;
  }

  /** The tool_call parts of the calls of this round that have not run (paused at an approval gate, they all wait). The
   *  store answers them when a new message replaces the turn, so the transcript shows the model each call and that it
   *  did not run, the way a refused one is shown. Whether a call ran is `answered`, never the batch: a call stays in the
   *  batch until its whole group is back, and one handed to its tool is never among these. */
  get unrunCalls(): Record<string, unknown>[] {
    return this.batch
      .filter((c) => !this.answered.has(c.call_id))
      .map((call) => this.callPart(call));
  }

  /** The tool_call parts of the calls of this round that were handed to their tool and have not answered: Stop does not
   *  end a tool that ignores it. Each may have run, taken effect and been charged, so a new message that replaces the
   *  turn answers it as that (lib/stopped.ts, startedAnswer), never as not run. */
  get startedCalls(): Record<string, unknown>[] {
    return this.batch
      .filter(
        (c) => this.answered.has(c.call_id) && !this.results.some((r) => r.call_id === c.call_id),
      )
      .map((call) => this.callPart(call));
  }

  /** Stop pressed: end the turn cleanly (no more rounds, no approval gate). */
  private endTurn(): void {
    this.d.emit("turn_done", this.d.session());
  }

  private async runCall(call: PendingCall): Promise<void> {
    // From here on the call is answered, whatever comes back: no drive runs it or asks about it again.
    this.answered.add(call.call_id);
    this.emitCall(call);
    const trace = createToolTrace(
      call.name,
      call.arguments,
      this.d.eventContext(),
      call.call_id,
      () => this.d.stopped(),
    );
    let result: Record<string, unknown>;
    try {
      const args = this.settled.get(call.call_id) ?? call.arguments;
      result = asResult(await this.d.runTool(call.name, args, trace));
      trace.result(result);
    } catch (e) {
      if (this.d.stopped() && looksLikeAbort(e)) {
        // The person pressed Stop and this is the call ending with it: an answer, not a fault, so it is
        // neither counted as a tool failure nor reported as an error.
        result = stoppedAnswer();
        trace.result(result);
      } else {
        trace.error(e);
        this.d.onToolError?.(call.name, call.arguments, e);
        result = { ok: false, error: String(e) };
      }
    }
    // Whichever way the tool said it (it answered, the registry answered for it, or it threw), a call
    // that Stop ended is recorded as the one word: the card, the transcript and the next turn's
    // context all say the same thing, and the telemetry already did when it was recorded.
    if (this.d.stopped() && isAbortFailure(result)) result = stoppedAnswer();
    // Drain any media the tool exposed for the model to SEE into the next round
    // (other NLEs attach-transport), and strip it before the model sees the result.
    const rawAtts = result._attachments;
    const frames = frameRefs(rawAtts);
    if (rawAtts !== undefined) {
      delete result._attachments;
      if (this.d.collectAttachments) {
        try {
          this.pendingAtts.push(...(await this.d.collectAttachments(rawAtts)));
        } catch {
          /* unreadable attachment — skip */
        }
      }
    }
    // Scrub absolute filesystem paths (linked local media records the user's ABSOLUTE source path;
    // owned files resolve under the absolute project dir) to their basename BEFORE the model sees the
    // result — the model addresses media by media_ref, never a raw path, and the user's directory
    // structure is private. THEN cap an oversized result before it re-enters the model context (cost/cache).
    result = capToolResult(scrubAbsolutePaths(result));
    // The ENVELOPE goes last. Spread the other way, a result carrying its own `name` or `kind`
    // overwrote the fields that say which call this is: `get_project_state` was recorded under
    // `name: "Odyssey II"`, and every inspect_media/generate_video result (which report
    // `kind: "image"|"video"`) stopped being a tool_result at all. 49 of one session's 164 calls
    // had no recorded result as a direct consequence.
    //
    // The spread is for the chat UI. What the MODEL saw travels whole under `model_result`
    // (the envelope renames a result's own `name`), with references to the frames it was
    // shown: the server rebuilds every later round's input from exactly these.
    const part: Record<string, unknown> = {
      ...result,
      call_id: call.call_id,
      name: call.name,
      model_result: result,
    };
    if (frames.length) part.frame_refs = frames;
    this.d.emit("tool_result", part);
    this.results.push({ call_id: call.call_id, name: call.name, result });
  }

  /** User allowed a pending call. Resumes once every gated call this round has an answer,
   *  so the batch runs in one pass rather than stopping again at the next one. */
  async approve(callId?: string): Promise<void> {
    await this.decide(callId, { allowed: true });
  }

  /** User refused a pending call: it is answered truthfully rather than run. */
  async deny(reason = "user denied this tool call", callId?: string): Promise<void> {
    await this.decide(callId, { allowed: false, reason });
  }

  /** An answer to a call of this round. A call that already ran, or was answered, takes none: an Allow or a Deny that
   *  comes for a call already running (its card was still up when an Autopilot drive started it) changes nothing. While a
   *  drive runs, the answer is only recorded: that drive reads it, and no second drive starts over the same batch. */
  private async decide(
    callId: string | undefined,
    decision: { allowed: boolean; reason?: string },
  ): Promise<void> {
    const id = callId ?? this.batch.find((c) => !this.shouldAuto(c) && this.answerable(c))?.call_id;
    if (!id || !this.batch.some((c) => c.call_id === id && this.answerable(c))) return;
    this.decisions.set(id, decision);
    if (this.driving) {
      this.late = true;
      return;
    }
    if (this.undecided().length) return;
    await this.drive(() => this.runBatch());
  }

  /** Resume an autonomous run paused at the continue-cap. */
  async continueRun(): Promise<void> {
    await this.drive(async () => {
      this.autoSteps = 0;
      await this.runBatch();
    });
  }
}
