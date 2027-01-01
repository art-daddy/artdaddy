import { useStore, type StateCreator } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";

import { compactConversation, inferRoundStreaming, type InferBody } from "../agent/api";
import { ClientTurnRunner, PAID_TOOLS, type LoopDeps } from "../agent/loop";
import {
  compactOnce,
  historyEstimate,
  historyFrameCount,
  sendRound,
  type CompactionOutcome,
  type CompactorDeps,
  type OutgoingRound,
} from "../agent/compactor";
import {
  CONTEXT_TOO_LONG,
  assumedWindow,
  autoCompactionAllowed,
  contextBreakdown,
  historyView,
  isPaidPartial,
  isTooLongPart,
  keepStreamedText,
  lastAppliedTurn,
  refusalCost,
  requestUnits,
  sessionAfterCompaction,
  sessionAfterUndo,
  undoableCompaction,
  windowReadingOf,
  type Calibration,
  type CompactionTrigger,
  type SetAside,
  type WindowReading,
} from "../agent/compaction";
import { CONTINUE_PROMPT, isCappedReply, shownTextOf, turnToContinue } from "../agent/cutReply";
import { noteContextBreakdown, type BreakdownMoment } from "../agent/contextTelemetry";
import { replacedToolReply, toolsForSurface } from "../contract";
import { composeModelText, TIMELINE_CHANGED_NOTE } from "../agent/compose";
import { scrubAbsolutePaths } from "../agent/scrubPaths";
import { importNote, notArrivedNote } from "../agent/importNote";
import { importingFor, mergeImporting } from "../tools/importing";
import { canReadState, readStateBlock, stateBlockForm } from "../agent/stateBlock";
import { sameTimeline, TimelineAwareness, type DocReading } from "../agent/timelineAwareness";
import { collectInferenceAttachments } from "../agent/attachments";
import { historyAttachments } from "../agent/historyFrames";
import { markRefusedFrames, refusedFramesOf, refusedNotice } from "../agent/refusedFrames";
import { runBounded, timedOutResult, toolBoundMs } from "../agent/toolBound";
import { AMBER_PCT, foldRoundWindow } from "../agent/contextWindow";
import { useLiveWait } from "./liveWait";
import type {
  InferenceAttachment,
  RoundInput,
  RoundResultDTO,
  ToolResultItem,
  Usage,
} from "../agent/types";
import { captureError, setCorrelation } from "../observability/sentry";
import { isExpected } from "../lib/errors";
import { describeTurnFailure } from "../agent/failureCopy";
import { AUTO_RETRIES, autoRetryWait, type RoundFailure } from "../agent/autoRetry";
import { noteTurnError, requestIdOf, turnErrorCode } from "../agent/turnError";
import { buildReportContext } from "../observability/reportContext";
import { submitFeedback, type FeedbackKind } from "../api/feedback";
import { onSessionConfirmed, resumedWork, workNow, type Work } from "../api/sessionGate";
import { agentEventContext, setAgentContext, type TurnOutcome } from "../api/agentEvents";
import { askForAttention } from "../lib/attention";
import { TurnTelemetry } from "./turnTelemetry";
import type { SSEMessage } from "../api/sse";
import type { ApprovalMode, Attachment, PendingApproval, SessionState } from "../api/types";
import { useEditor } from "./editor";
import { discardFirstPrompt } from "./firstPrompt";
import { loadTimeline, replaceTimeline } from "../timeline/engine";
import { agentEditsOfCalls, noteChatRedo, noteChatUndo, toolCallIds } from "../timeline/agentUndo";
import { withProjectLock } from "../tools/coordinator";
import type { ProjectStoreAccess } from "../tools/store";
import { openDocumentById } from "../project/openDocuments";
import { mentionKey, mentionsNow, type Mention } from "../timeline/mentions";
import type { Timeline } from "../timeline/model";
import {
  archiveSession,
  deleteArchivedSession,
  listArchivedSessions,
  loadClientSession,
  persistSession,
  persistSessionNow,
  persistSessionSoon,
  readArchivedSession,
  type ChatMarks,
  type ChatSummary,
  type ClientSession,
} from "./transcriptFile";
import { buildFeedbackBundle } from "./feedbackBundle";
import { GENERATION_TOOLS, refusedCall, settledCall } from "../tools/genCalls";
import { projectCanvas } from "../tools/generation";
import { openToolHost, type ToolHost } from "../tools/host";
import { paidReadStatus } from "../tools/paidReadStatus";
import type { MutationOrigin } from "../project/MutationGate";
import {
  type Turn,
  type RestoreRecord,
  mapRequests,
  buildRequests,
  forModel,
  inputReadNow,
  lastKeptTimeline,
  leavesRestoreOpen,
  requestsForHistory,
  restoreOffer,
  transcriptForRound,
  unansweredCalls,
} from "./chatTranscript";
import { isChatId } from "./chatFiles";
import { closeReplaced } from "./replacedTurn";
import { notRunAnswer } from "../lib/stopped";
import {
  approvalNote,
  sealedNote,
  shownNote,
  withCallBack,
  withoutCalls,
  withPrice,
  type ApprovalNote,
} from "./approvalNote";
import { DEFAULT_EFFORT, DEFAULT_MODEL } from "./chatControls";
import { undoFlags, localSession } from "./chatSession";
import { chatDraft, dropChatDraft, editChatDraft, switchChatDraft } from "./composer";
import { projectConfig } from "./projectConfig";
import {
  JOB_WAKE_CARRY_ON,
  JOB_WAKE_LEAD,
  registerJobSink,
  unregisterJobSink,
  type SettledJob,
} from "./jobNotes";
import { noteNotArrived, takeNotArrived } from "./notArrived";
import type { ChatKey } from "./speechWake";
import {
  admitWordsWake,
  noteWakeSent,
  wakeBeginTurn,
  wakeDropChat,
  wakeEndTurn,
  wakeResumeTurn,
} from "./speechWakeHost";

/** Per model, whether the server has said it rebuilds that model's input from the transcript
 *  (client-owned history). Absent = not known yet: the request then also carries what the
 *  chained path needs. For the app's lifetime; a model the server cannot do it for stays on
 *  the chain. */
const historyModeSupport = new Map<string, boolean>();

/** Tests only: forget what the server said. */
export function resetHistoryModeSupport(): void {
  historyModeSupport.clear();
}

/** Shown when a chat could not be written to disk before it was replaced: the chat is left as it was. */
const PUT_AWAY_FAILED = "This chat could not be saved, so it was left as it is.";
/** A reply that waited for one account ended when another one signed in, and no call of it is there to say so. */
const OTHER_ACCOUNT =
  "Another account signed in, so this reply was ended. Nothing more was sent for it.";
const OPEN_CHAT_FAILED = "That chat could not be opened.";
/** Said when a compaction is asked of a server that cannot take one: an older server is sent the chat as it is. */
export const COMPACT_UNAVAILABLE =
  "This chat can't be compacted on this server. Start a new chat to carry on.";

export interface RestoredPrompt {
  text: string;
  attachments: Attachment[];
}

/** A step back or forward that waits for the person's yes: the timeline on screen is not the one this
 *  chat last left, so the step would throw away work made outside it (by hand, or in another chat). */
export interface RewindPrompt {
  action: "restore" | "undo" | "redo" | "undo_restore";
  /** The turn a Restore Checkpoint was asked for. */
  turnId?: string;
}

/** Said once the person has agreed to what a rewind would throw away. */
export interface RewindOpts {
  confirmed?: boolean;
}

interface ChatState {
  projectId: string | null;
  transcriptId: string | null;
  /** The current agent execution's monotonic token (TurnExecution.token), or null when no turn is
   *  running. Surfaced from the closure so the document's origin fence (isChatExecutionCurrent) can
   *  reject a commit from a superseded execution at the mutation gate. */
  execToken: number | null;
  /** Whose the live turn is (src/api/sessionGate.ts): what the screen asks the server about it (what a waiting call may
   *  cost) is asked for them. Undefined with no live turn, and where nothing is held. */
  execWork: Work | undefined;
  turns: Turn[];
  session: SessionState | null;
  /** Provider continuity (Azure previous_response_id) the client owns + passes. */
  providerSnapshot: Record<string, unknown> | null;
  streaming: boolean;
  /** Every gated call in the CURRENT round, surfaced together. `null` and `[]` both mean
   *  nothing is waiting; each entry is allowed or denied on its own. */
  pending: PendingApproval[] | null;
  /** What the waiting card asked, as it asked it, kept with the chat while it waits and through a close
   *  (store/approvalNote.ts). Only the chat that asked keeps it: a note read from disk is never written back.
   *  For display only; nothing runs from it. */
  approvalNote: ApprovalNote | null;
  /** The note a reopen read from disk, shown on its turn only where approvalNote.ts shownNote proves it (the project's
   *  own committed close sealed it, and no other open copy of the project is known). Never saved. */
  waitedNote: ApprovalNote | null;
  /** The card showed a price for one of its calls: the note keeps it. */
  notePrice: (callId: string, credits: number, estimate?: boolean) => void;
  /** Whether another open copy of this project (another window or computer) holds it as this chat is reopened. */
  noteHolders: (heldElsewhere: boolean) => void;
  /** Save the chat for its project's close; true once it is on disk (saveProjectSessionNow). */
  saveForClose: () => Promise<boolean>;
  /** Seal the note of the card a committed close put down, and save it (sealChatProject); true once it is on disk. */
  sealNote: () => Promise<boolean>;
  /** True when an autonomous run paused at the loop cap (Cursor-style) and the
   *  user can resume it with the Continue button. */
  canContinue: boolean;
  /** The turn ended in a failure that sending the same round again can help, and the runner still holds
   *  that round. Offers "Try again". */
  canRetry: boolean;
  /** Admission fence: true while the project is CLOSING (final-save/close-failed). Every mutating chat
   *  action (send/approve/deny/continue/undo/redo/restore) refuses while set, so no NEW turn or
   *  transcript write can race the close's final snapshot. Cleared by resume() on "Keep editing". */
  closing: boolean;
  /** True for the moment a chat is being put away or another opened. A send or a rewind refuses
   *  meanwhile, so nothing lands in a chat that is on its way out. */
  switching: boolean;
  /** A rewind waiting for the person's yes (the project changed outside this chat). */
  rewind: RewindPrompt | null;
  /** This chat's last Restore Checkpoint, until its next message: what Undo restore brings back. */
  restored: RestoreRecord | null;
  /** A compaction running now (by itself, by hand, or before a retry): the chat's "Compacting the conversation…". */
  compacting: { startedAt: number; trigger: CompactionTrigger } | null;
  /** What to tell the person about a compaction they asked for that did not happen; gone with the next message. */
  compactionNote: string | null;
  /** The answer that stopped part-way, and was paid for, that a running attempt of its round keeps out of view, as that
   *  attempt's answer would replace it (agent/compaction.ts shownParts). The turn and its file still hold it, and it is
   *  back in view when the attempt ends without an answer. Null when no attempt is replacing one. */
  setAside: SetAside | null;
  /** Why no compaction can be made in this chat, in the person's words, or null when one can: the chat's model answers
   *  from a server known not to take one (an older server, which is sent the chat as it is). The compaction dialog says
   *  it and offers no Compact. */
  compactBlocked: string | null;
  /** The chat's last real count of the model's input against the size of what that round sent (agent/compaction.ts):
   *  what every estimate of this chat is scaled by. Kept with the chat. */
  contextEstimate: Calibration | null;
  /** What the chat's last round cost, in credits (null when not known): about what a summary of it costs. */
  roundCredits: number | null;
  /** What has been noted once for this chat (agent/contextTelemetry.ts). Kept with the chat. */
  contextMarks: ChatMarks | null;
  /** The strip above the message box: what no turn says, such as a chat that could not be opened. A failure that ended a
   *  turn is said once, in that turn's reply with its way on (art-daddy/backlog#844), and here only when no turn took it. */
  error: string | null;
  model: string;
  effort: string;
  mode: ApprovalMode;
  /** Explicit chat context refs (playhead/range/clip/media) staged by @-mention
   *  or right-click "Add to chat", sent with the next message then cleared. */
  pendingMentions: Mention[];
  addMention: (m: Mention) => void;
  removeMention: (key: string) => void;
  clearMentions: () => void;
  setControls: (p: Partial<{ model: string; effort: string; mode: ApprovalMode }>) => void;
  load: (projectId: string) => Promise<void>;
  /** Retire the active turn + reset to idle WITHOUT loading another project (route
   *  teardown): stops the old hidden turn's paid calls/tools when leaving (R7-3). */
  deactivate: () => void;
  /** Stop transcript producers (retire the in-flight turn) WITHOUT resetting state, so the close
   *  SAVE phase can read the LATEST transcript for the final snapshot with nothing racing it. Also
   *  raises the admission fence (closing=true) so no new turn can start after this point. */
  quiesce: () => void;
  /** Lower the admission fence (return to editing after a cancelled close) so send()/undo/etc. work
   *  again. The in-flight turn stays retired (it was aborted by the close); the transcript is kept. */
  resume: () => void;
  /** Resolve once every already-admitted non-turn op (undo/redo/restore) has completed. The close SAVE
   *  awaits this after raising the fence, so an in-flight op lands IN FULL before the final snapshot. */
  whenQuiescent: () => Promise<void>;
  send: (text: string, attachments?: Attachment[], opts?: { system?: boolean }) => Promise<void>;
  /** Wake the agent for background work that finished while it was idle. */
  resumeForJobs: (jobs: SettledJob[]) => Promise<void>;
  /** "Continue" under a reply cut at its length limit: the app asks the agent, in a message of its own, to carry on
   *  where the reply stopped. A new round the server admits like any message; no call is sent again. Nothing happens
   *  unless the chat's newest turn is such a reply and nothing runs. */
  continueReply: () => Promise<void>;
  approve: (callId?: string) => Promise<void>;
  deny: (reason?: string, callId?: string) => Promise<void>;
  undo: (opts?: RewindOpts) => Promise<void>;
  redo: (opts?: RewindOpts) => Promise<void>;
  /** Resolves the prompt that was rolled back, so the composer can offer it again. Null when there was
   *  nothing to restore, the message was the app's own, or the person has first to agree (see `rewind`). */
  restoreTo: (turnId: string, opts?: RewindOpts) => Promise<RestoredPrompt | null>;
  /** Undo the last Restore Checkpoint: the timeline it replaced and the turns it hid come back. */
  undoRestore: (opts?: RewindOpts) => Promise<boolean>;
  /** The person agreed to the waiting rewind: do it. Resolves the prompt a restore hands back. */
  confirmRewind: () => Promise<RestoredPrompt | null>;
  cancelRewind: () => void;
  /** Put this chat away and start a fresh one in the same project. Nothing is cleared unless the old chat
   *  reached disk first. False when it did not happen. */
  newChat: () => Promise<boolean>;
  /** The project's put-away chats, newest first. */
  listChats: () => Promise<ChatSummary[]>;
  /** Put this chat away and open a put-away one. False when it did not happen. */
  openChat: (id: string) => Promise<boolean>;
  /** Delete a put-away chat for good (never the open one). */
  deleteChat: (id: string) => Promise<boolean>;
  stop: () => Promise<void>;
  continueRun: () => Promise<void>;
  /** Send the round that failed again, exactly as it was, without retyping anything. */
  retry: () => Promise<void>;
  /** Compact the conversation now ("Compact now"; `focus` is what the person asked it to keep). While a turn runs it
   *  compacts before that turn's next step; never while an approval waits for the person. False when it did not happen
   *  or could not be asked for. */
  compactNow: (focus?: string) => Promise<boolean>;
  /** Take back the latest compaction, while the turn it was made in is still the chat's last ("Undo until your next
   *  message"): it removes the boundary and nothing else. */
  undoCompaction: () => Promise<boolean>;
  /** "Compact and retry" on the "Too long for this chat" card: compact the idle chat first (as "Compact now" does), then
   *  send the refused round again, only if the compaction made the chat smaller. A compaction that was refused, found
   *  nothing or failed sends nothing; the card stays, offering only what can still work. */
  compactAndRetry: () => Promise<void>;
  refreshState: () => Promise<void>;
  sendFeedback: (
    kind: FeedbackKind,
    opts?: { note?: string; requestId?: string },
  ) => Promise<boolean>;
}

function withLast(turns: Turn[], fn: (t: Turn) => Turn): Turn[] {
  if (turns.length === 0) return turns;
  const i = turns.length - 1;
  const next = turns.slice();
  next[i] = fn(next[i]);
  return next;
}

/** A saved Restore Checkpoint means something only while the turn it names is still hidden. */
function liveRestore(
  record: RestoreRecord | null | undefined,
  turns: Turn[],
): RestoreRecord | null {
  return record && turns.some((t) => t.id === record.turnId && t.undone) ? record : null;
}

/** The open document's count of outside timeline edits (UJ-028), or null with none open. */
function docReading(projectId: string): DocReading | null {
  const doc = openDocumentById(projectId);
  return doc ? { docSession: doc.sessionId, epoch: doc.externalTimelineEdits() } : null;
}

/** A turn that put the project before the model: it has a reply, or carries the state the app read for it. Never a
 *  message Stop ended before it was sent, which may still hold a compaction's part. */
function showedProject(turn: Turn): boolean {
  return !turn.unsent && (turn.parts.length > 0 || Boolean(turn.stateBlock));
}

/** Is the timeline now different from the one the model last saw: the one the last kept turn that showed it the project
 *  ended on (or began on, if it never recorded an end)? False when there is no such turn. */
async function changedSinceLastTurn(
  prior: Turn[],
  store: ProjectStoreAccess | null,
): Promise<boolean> {
  const seen = lastKeptTimeline(prior.filter(showedProject));
  if (!seen || !store) return false;
  try {
    return !sameTimeline(seen, await loadTimeline(store));
  } catch {
    return false;
  }
}

/** What the model is told when background work lands. It names the ids so the next round can
 *  use them without a lookup, and reports failures plainly so the agent corrects its own earlier
 *  "generating it now" rather than leaving that as the last word. The words of files it was told were
 *  not ready are the one kind that needs less: they cost nothing and nothing about them can go wrong, so
 *  a wake that holds only those says only that they are ready and to carry on. */
export function jobWakePrompt(jobs: readonly SettledJob[]): string {
  // Whatever a wake carries crosses the same path scrub as a tool's reply (agent/scrubPaths.ts): a label, a detail or a reason can name a file on the person's PC.
  return scrubAbsolutePaths(wakeText(jobs));
}

function wakeText(jobs: readonly SettledJob[]): string {
  const lines = jobs.map((j) => {
    // A failed export is told in the app's own plain words and its failure code: the encoder's own words (`error`) can name a path on the person's PC.
    if (j.status === "failed")
      return j.failure
        ? `- ${j.label} FAILED: ${j.failure}${j.failure_code ? ` (failure_code: ${j.failure_code})` : ""}`
        : `- ${j.label} FAILED: ${j.error ?? "unknown error"}`;
    const refs = (j.media_refs ?? []).join(", ");
    const suffix = refs ? ` (${refs})` : j.detail ? ` — ${j.detail}` : "";
    return `- ${j.label} ${j.kind === "words" ? "are" : "is"} ready${suffix}`;
  });
  if (jobs.every((j) => j.kind === "words" && j.status === "done"))
    return [JOB_WAKE_LEAD, ...lines, "", JOB_WAKE_CARRY_ON].join("\n");
  return [
    JOB_WAKE_LEAD,
    ...lines,
    "",
    `${JOB_WAKE_CARRY_ON} If a job failed, say so and offer a`,
    "way forward instead of silently retrying anything that costs money.",
  ].join("\n");
}

const chatCreator: StateCreator<ChatState> = (set, get, store) => {
  // The person may be in another window while the turn waits for them: an approval is up, or Continue is offered. The
  // system is asked to call them (lib/attention.ts), and told the wait is over the moment it is, however it ends (an
  // answer, Stop, the turn's end, another project). Read from the state the approval bar and Continue are drawn from,
  // so no way out of the wait can forget to end it; an approval and the pause after it are one wait.
  let personWait: AbortController | null = null;
  store.subscribe((s) => {
    const waiting = Boolean(s.pending?.length) || s.canContinue;
    if (waiting && !personWait) {
      personWait = new AbortController();
      void askForAttention(personWait.signal);
    } else if (!waiting && personWait) {
      personWait.abort();
      personWait = null;
    }
  });
  // Client-owned agent loop (Cursor pattern): the runner drives one turn locally
  // and persists across approve/deny/continue. Each turn owns an immutable
  // TurnExecution (its abort controller + stop flag + tool host + identity), so a
  // superseded/stopped turn reads ITS OWN cancellation state and can never revive
  // off the NEXT turn's -- the fix for a stale runner making hidden edits.
  interface TurnExecution {
    readonly token: number;
    controller: AbortController;
    readonly host: ToolHost;
    stopped: boolean;
    /** Whose turn it is: its rounds and its tools' requests go out for that sign-in, or not at all. Taken when the turn
     *  begins; a press later on can renew the sign-in, never change the account (takeUp). */
    work: Work | undefined;
    /** Actions of this turn still running (the start, each approval answer, Continue). */
    inflight: number;
    /** What is reported about this turn: its start and end, where its time went, the person's answers. A
     *  second go at a failed turn (Try again) gets a new one. */
    telemetry: TurnTelemetry;
    /** The chat this turn belongs to, as the wake for words knows it; null where there is no open project. */
    readonly wake: ChatKey | null;
    /** The turn's compactions: one the person asked for, to run before the next step, and whether an automatic one
     *  may still be tried (not again in a turn where one could not help). */
    compaction: {
      request: { trigger: "manual" | "retry"; focus?: string } | null;
      autoOff: boolean;
    };
    /** Whether the turn's message has yet to reach the model: Stop keeps one that never did out of what it reads next. */
    unsent: boolean;
    /** Gives back what the message counted as told, for Stop to run when it never reached the model. */
    takeBack: (() => void) | null;
  }
  let currentRunner: ClientTurnRunner | null = null;
  let currentExec: TurnExecution | null = null;
  // Listens, for as long as the current turn lives, for another account being confirmed (newExec, supersede).
  let stopWatchingOwner: (() => void) | null = null;
  // The calls whose entry in the waiting card's note may still be in the chat's saved file. An allowed call runs only
  // once its entry is confirmed off the disk (clearNote, awaited by approve and runTool), so a crash cannot leave a note
  // saying a call did not run when it did. Only the chat that asked fills it: a note read from disk is never saved again.
  let noteOnDisk = new Set<string>();
  // The note the last load read from disk, until the project's registry says whether another open copy holds it.
  let loadedNote: ApprovalNote | null = null;
  // The close under way saved the chat, as it now is, and that save is confirmed (saveForClose): only then may the close,
  // once committed, seal the note it put down (sealNote). A Discard after a save that failed writes nothing more.
  let closeSaved = false;
  // A compaction the person asked for while no turn was running ("Compact now"): Stop and a project switch end it. It
  // starts only while the chat is idle (no turn running, no approval waiting) and nothing starts or resumes a turn while
  // it runs, so two compactions never write at once and no answer is left queued behind it for a Stop to miss.
  let compactOp: { controller: AbortController; done: Promise<void> } | null = null;
  // Undo restores waiting for the project to put the timeline back. The app's own turn after the hidden ones (a finished
  // job's) is held meanwhile: Allow, Deny, Continue and Try again are not taken, the card stays up to be answered once
  // the turns are back, so nothing of that turn runs, or lands, while the timeline is swapped under it.
  let undoRestoreWaits = 0;
  // Auto's retries of a turn's failed round (art-daddy/backlog#899): the turn, how many it has sent in a row since its
  // round last answered (a retry is counted when it goes, so one called off before it went is not), and the one waiting
  // to go, with how to show the failure it holds back if it is called off.
  let autoRetry: {
    exec: TurnExecution;
    count: number;
    waiting: { timer: ReturnType<typeof setTimeout>; since: number; show: () => void } | null;
  } | null = null;
  // Results a retired runner still owed the provider, held until a turn starts with them.
  // Taken BEFORE supersede() drops the runner: taking them after (as send() did) always got
  // nothing, and the chained provider refused the next request (UJ-008).
  let carriedDebt: ToolResultItem[] = [];
  let execSeq = 0;
  // What the model has seen of the timeline, so it can be told when that went stale (UJ-028).
  const awareness = new TimelineAwareness();
  // Monotonic load generation: a slower load() (even for the SAME project id -- an
  // A->B->A re-activation) sees a newer one took over and bails before committing
  // its stale session. A bare projectId check can't tell two same-id loads apart (R6-3).
  let loadSeq = 0;

  /** The labels every event of a turn carries (taken when it begins: a sign-out mid-turn drops them). */
  function turnLabels(projectId: string) {
    return {
      ...agentEventContext(),
      surface: "app",
      project_id: projectId,
      model: get().model,
      transcript_id: get().transcriptId ?? "",
    };
  }

  /** The chat as the wake for words keys it: this project's folder and this transcript. Null unless this chat is
   *  the open project's (a background project's chat is never woken: its sink is detached, see syncJobSink). */
  function wakeChatKey(): ChatKey | null {
    const ed = useEditor.getState();
    const dir = ed.store?.projectDir ?? null;
    const session = get().transcriptId;
    return dir && session && ed.projectId === get().projectId ? { dir, session } : null;
  }

  /** Begin a fresh execution for a NEW turn (a new user message). */
  function newExec(host: ToolHost, telemetry: TurnTelemetry): TurnExecution {
    const exec: TurnExecution = {
      token: ++execSeq,
      controller: new AbortController(),
      host,
      stopped: false,
      work: workNow(),
      inflight: 0,
      telemetry,
      wake: wakeChatKey(),
      compaction: { request: null, autoOff: false },
      unsent: true,
      takeBack: null,
    };
    currentExec = exec;
    stopWatchingOwner?.();
    // A turn that waits for its person (a card, Continue, Try again) ends the moment someone else is the one signed in:
    // the new account is never asked to approve, or to pay for, what the one before wanted.
    stopWatchingOwner = onSessionConfirmed(() => {
      const { pending, canContinue, canRetry } = get();
      const waits = Boolean(pending?.length) || canContinue || canRetry;
      if (exec === currentExec && waits && resumedWork(exec.work) === null) endForOtherAccount();
    });
    set({ execToken: exec.token, execWork: exec.work }); // surface the live execution for the origin fence
    return exec;
  }
  /** Re-arm the CURRENT turn for a resume (approve/deny/continue, or after Stop):
   *  a fresh controller + cleared stop flag, SAME identity. Not while an action of the turn still runs (an answer to a
   *  second card while the first answer's calls run): those calls listen to the controller they started with, and a
   *  fresh one would leave Stop unable to reach them. */
  function rearm(exec: TurnExecution): void {
    if (exec.inflight === 0) {
      exec.controller = new AbortController();
      exec.stopped = false;
    }
    // A turn that ended by Stop or an error was dropped by the wake for words; taken up again, it is live once more.
    wakeResumeTurn(exec.wake, exec.token);
  }
  /** The person pressed something that takes the current turn up again (a card's answer, Continue, Try again): it goes on
   *  for the account it was asked for, under the sign-in of now when that account has signed in again. When another one
   *  has, the turn is not theirs to go on with: it ends here, before anything is counted, run or sent. Returns whether it
   *  goes on. */
  function takeUp(exec: TurnExecution): boolean {
    const work = resumedWork(exec.work);
    if (work === null) {
      endForOtherAccount();
      return false;
    }
    exec.work = work;
    set({ execWork: work });
    return true;
  }
  /** Hard-abort + retire the current turn (project switch, or a new message sent
   *  before approving): its in-flight call + sidecar die and it can run nothing
   *  more. The retired exec stays referenced by its orphaned runner's deps, which
   *  now see `exec !== currentExec` and halt. */
  function supersede(): void {
    // A retry waiting to go dies with its turn (a new message, another project, the window closing).
    cancelAutoRetry();
    autoRetry = null;
    stopWatchingOwner?.();
    stopWatchingOwner = null;
    if (currentExec) {
      // A turn left behind (a new message, another project, the window closing) ends here, if it has not already.
      currentExec.telemetry.end("abandoned");
      // Whatever it was told was not ready is dropped with it: the person took over. A turn that had ended
      // normally already sealed its batch, and that stays.
      wakeEndTurn(currentExec.wake, currentExec.token, "abandoned");
      currentExec.stopped = true;
      currentExec.controller.abort();
    }
    currentExec = null;
    currentRunner = null;
    // A compaction asked for by hand dies with the chat it was for: nothing it was writing lands anywhere.
    compactOp?.controller.abort();
    compactOp = null;
    useLiveWait.getState().clear();
    // No live execution -> its origin is no longer current; and an attempt it was making of a round no longer keeps the
    // paid answer it was replacing out of view (a new message sent while that attempt waited for an approval).
    set({
      execToken: null,
      execWork: undefined,
      canRetry: false,
      compacting: null,
      setAside: null,
    });
  }
  /** Quiesce transcript producers: retire the in-flight turn (its `emit()` halts, so no more
   *  persistSessionSoon fires) AND retire any pending load (so a stale loadClientSession can't
   *  repopulate). Does NOT reset state — the caller (close SAVE, or deactivate) decides that. */
  function quiesceTurn(): void {
    loadSeq++;
    supersede();
    detachJobSink();
  }

  // The project whose completion queue this chat is currently attached to. Keyed by DIRECTORY
  // because that is what a background job knows about itself; the chat is keyed by project id.
  let boundJobDir: string | null = null;

  function detachJobSink(): void {
    if (!boundJobDir) return;
    unregisterJobSink(boundJobDir);
    boundJobDir = null;
  }

  /** Attach (or re-attach) this chat to its project's completion queue. Idempotent, and
   *  registering delivers anything that landed while nothing was listening — which is how a
   *  completion survives a switch, a close and a reopen without its own recovery path. */
  function syncJobSink(): void {
    const ed = useEditor.getState();
    const dir = ed.store?.projectDir ?? null;
    if (!dir || ed.projectId !== get().projectId) return detachJobSink();
    if (boundJobDir && boundJobDir !== dir) detachJobSink();
    boundJobDir = dir;
    registerJobSink(dir, {
      // A rewind or a swap of chats under way holds a finished job's note too: it writes back the turns it read, which
      // would drop a turn the note started meanwhile. trackOp delivers it once the last of them is done.
      isIdle: () => {
        const s = get();
        return (
          !s.streaming && !s.closing && !s.pending?.length && !s.switching && inflightOps === 0
        );
      },
      deliver: (jobs) => {
        // The catalog changed under the editor (a placeholder filled in, or failed), so the
        // timeline can drop its "Generating…" without waiting for a reload.
        useEditor.getState().refreshMedia();
        noteWakeSent(dir, get().transcriptId, jobs);
        void get().resumeForJobs(jobs);
      },
      // The words of files the assistant was told were not ready are asked, at this moment, whether they may
      // start a turn now (speechWakeHost.ts); an export or a generation is never asked.
      admit: (job) => admitWordsWake(dir, get().transcriptId, job),
    });
  }

  // In-flight NON-turn producer ops (undo/redo/restore) that write the transcript/timeline OUTSIDE the
  // turn mechanism. The close SAVE awaits these (whenOpsIdle) so an op admitted just BEFORE the fence
  // completes IN FULL before the final snapshot — never a half-applied write landing after it (finding
  // #2). The op is tracked SYNCHRONOUSLY the instant its entry guard passes (no await in between), so a
  // concurrent quiesce either sees it in flight or blocks it at the guard.
  let inflightOps = 0;
  const opsIdleWaiters: Array<() => void> = [];
  async function trackOp<T>(body: () => Promise<T>): Promise<T> {
    inflightOps++;
    try {
      return await body();
    } finally {
      if (--inflightOps === 0) {
        for (const resolve of opsIdleWaiters.splice(0)) resolve();
        queueMicrotask(syncJobSink); // a job that finished meanwhile waited for this (isIdle)
      }
    }
  }
  function whenOpsIdle(): Promise<void> {
    return inflightOps === 0
      ? Promise.resolve()
      : new Promise((resolve) => opsIdleWaiters.push(resolve));
  }

  /** What the running turn is waiting on, for the status line and for the turn's timing: a tool call is running
   *  from its `tool_call` to its `tool_result`, and a turn that stops to ask the person is waiting on them.
   *  Model rounds are tracked where they are made; a turn's end clears it all (finishTurn). */
  function trackWait(event: string, data: Record<string, unknown> | undefined): void {
    const wait = useLiveWait.getState();
    const telemetry = currentExec?.telemetry;
    if (event === "tool_call") {
      wait.callStarted(String(data?.call_id ?? ""), String(data?.name ?? ""));
      telemetry?.timer.toolStarted(String(data?.call_id ?? ""));
    } else if (event === "tool_result") {
      wait.callEnded(String(data?.call_id ?? ""));
      telemetry?.timer.toolEnded(String(data?.call_id ?? ""));
    } else if (event === "awaiting_approval") {
      wait.approvalAsked();
      const calls = (data as { calls?: PendingApproval[] } | undefined)?.calls ?? [
        data as unknown as PendingApproval,
      ];
      telemetry?.approvalRequested(
        calls.map((call) => ({
          call_id: String(call?.call_id ?? ""),
          name: String(call?.name ?? ""),
        })),
      );
    } else if (event === "turn_paused") {
      wait.pausedForInput();
      if ((data as { can_continue?: unknown } | undefined)?.can_continue)
        telemetry?.pausedForContinue();
    }
  }

  function apply(msg: SSEMessage) {
    const { event, data } = msg;
    trackWait(event, data);
    switch (event) {
      // ── streamed output ────────────────────────────────────────────────────
      // Deltas are LIVE PRESENTATION. They grow a provisional part so the user sees
      // the answer forming; the authoritative whole-part event below replaces it.
      // Deliberately NOT persisted: the transcript writer runs per event, and a disk
      // write per token would be thousands of writes a turn. Nothing is lost — the
      // whole part is persisted the moment it lands.
      case "delta_text":
      case "delta_reasoning": {
        const kind = event === "delta_text" ? "text" : "reasoning";
        const chunk = String(data?.text ?? "");
        if (!chunk) break;
        set((s) => {
          // The first words of a round tried again take the place, on screen only, of the text its earlier attempt showed
          // before it stopped part-way. The turn keeps that text until the attempt's answer arrives (below).
          const aside = s.setAside;
          const writing =
            kind === "text" && aside !== null && !aside.text && aside.turnId === s.turns.at(-1)?.id;
          return {
            ...(writing ? { setAside: { ...aside, text: true } } : {}),
            turns: withLast(s.turns, (t) => {
              const last = t.parts[t.parts.length - 1];
              if (last && last.kind === kind && last.partial) {
                const next = t.parts.slice(0, -1);
                next.push({ ...last, text: String(last.text ?? "") + chunk });
                return { ...t, parts: next };
              }
              return { ...t, parts: [...t.parts, { kind, text: chunk, partial: true }] };
            }),
          };
        });
        break;
      }
      // The attempt that produced the text so far was retried or chain-reset upstream,
      // so it is not the answer. Drop it rather than letting the next attempt append
      // to prose the model already abandoned.
      case "delta_reset":
        set((s) => ({
          turns: withLast(s.turns, (t) => ({ ...t, parts: t.parts.filter((p) => !p.partial) })),
        }));
        break;
      case "reasoning":
      case "reasoning_item":
      case "tool_call":
      case "tool_result":
      case "text": {
        // An answer of the round (its text, or a tool call) is the one thing that takes the place of what an earlier
        // attempt of it showed before it stopped part-way and was charged for, the text and its card: the attempt has
        // completed, so nothing of the turn is kept out of view any more. A reply cut at its length limit is not a whole
        // answer: it takes the place of nothing, and the turn holds both, as each was read and paid for.
        const answer = event === "text" || event === "tool_call";
        const whole = answer && !isCappedReply({ kind: event, finish_reason: data?.finish_reason });
        // A call that starts running is asked about no more (Autopilot, switched on while its card waited, runs it): its
        // card goes, so no Allow or Deny can be given for a call that is already running.
        const started = event === "tool_call" ? String(data?.call_id ?? "") : null;
        set((s) => {
          const left =
            started !== null && s.pending?.some((p) => p.call_id === started)
              ? s.pending.filter((p) => p.call_id !== started)
              : null;
          return {
            ...(answer ? { setAside: null } : {}),
            ...(left ? { pending: left } : {}),
            turns: withLast(s.turns, (t) => ({
              ...t,
              ...(left && !left.length ? { status: "streaming" as const } : {}),
              // Authoritative parts supersede everything streamed for this round: the round
              // result is the record, the deltas were a preview of it. ALL partials go, not
              // just this kind -- a tool-call round streams prose that never becomes a part.
              // `kind` is written AFTER the payload: a tool result reporting its own `kind`
              // (inspect_media, generate_video) otherwise renamed the part and it stopped being
              // a tool_result in the transcript.
              parts: [
                ...t.parts.filter((p) => !p.partial && !(whole && isPaidPartial(p))),
                { ...data, kind: event },
              ],
            })),
          };
        });
        // A crash mid-turn used to leave only the user's message on disk: the transcript
        // was written when the turn STARTED and again when it ENDED, so every reasoning
        // block and tool call in between died with the process. Each event carries a whole
        // part (never a token delta) and the writer coalesces, so this is cheap.
        persistCurrentSession();
        break;
      }
      case "final":
        // The server synthesizes `final` from `last_final_text` — it repeats the
        // assistant message already delivered as a `text` part. Ignoring it keeps
        // the response from rendering twice.
        break;
      case "tool_result_note": {
        // The runner merged an app note into an output it is about to send; the transcript must
        // hold the same bytes, because every later round is rebuilt from it.
        const id = String(data?.call_id ?? "");
        set((s) => ({
          turns: withLast(s.turns, (t) => ({
            ...t,
            parts: t.parts.map((p) =>
              p.kind === "tool_result" && String(p.call_id ?? "") === id
                ? { ...p, model_result: data.model_result }
                : p,
            ),
          })),
        }));
        persistCurrentSession();
        break;
      }
      case "awaiting_approval": {
        const calls = ((data as { calls?: PendingApproval[] })?.calls ?? [
          data as PendingApproval,
        ]) as PendingApproval[];
        // The note is kept only where this chat is saved (the open project's own folder).
        const ed = useEditor.getState();
        const kept = Boolean(ed.store) && ed.projectId === get().projectId;
        set((s) => {
          const turn = s.turns.at(-1);
          return {
            pending: calls,
            turns: withLast(s.turns, (t) => ({ ...t, status: "awaiting" })),
            approvalNote: kept && turn && calls.length ? approvalNote(turn.id, calls) : null,
          };
        });
        noteOnDisk = new Set(get().approvalNote?.calls.map((c) => c.id) ?? []);
        persistCurrentSession();
        break;
      }
      // The provider refused pictures the app re-sends and the server found which (UJ-046). They are marked wherever the
      // conversation holds them, so no later round sends them, and the person is told once, on the running turn. Persisted with
      // the conversation: the mark must hold after a restart, or the same refusal comes back.
      case "frames_refused": {
        let count = 0;
        set((s) => {
          const out = markRefusedFrames(s.turns, refusedFramesOf(data?.frames));
          count = out.marked;
          if (!count) return s;
          const notice = { kind: "notice", code: "frames_refused", text: refusedNotice(count) };
          return { turns: withLast(out.turns, (t) => ({ ...t, parts: [...t.parts, notice] })) };
        });
        if (count) persistCurrentSession();
        break;
      }
      case "turn_paused": {
        const canContinue = Boolean((data as Record<string, unknown>)?.can_continue);
        // Paused at the step cap, nothing runs until the person presses Continue, so the turn is no longer streaming
        // (no "working..." beside "continue to iterate?"). Continue sets it streaming again. Paused at an approval
        // gate, the turn stays "awaiting": it waits for the person's OK.
        set((s) => ({
          session: data as SessionState,
          canContinue,
          ...(canContinue
            ? {
                turns: withLast(s.turns, (t) =>
                  t.status === "streaming" ? { ...t, status: "done" } : t,
                ),
              }
            : {}),
        }));
        if (canContinue) {
          // Where the turn has left the timeline so far, and saved as finished: a reload reads it as it was.
          stampTimelineAfter();
          persistCurrentSession();
        }
        break;
      }
      case "turn_done": {
        const providerSnapshot =
          ((data as Record<string, unknown>)?.provider_snapshot as
            Record<string, unknown> | undefined) ?? get().providerSnapshot;
        finishTurn(
          (s) => ({
            session: data as SessionState,
            pending: null,
            streaming: false,
            canContinue: false,
            providerSnapshot,
            turns: withLast(s.turns, (t) => ({ ...t, status: "done" })),
          }),
          { outcome: "done" },
        );
        // The agent edits timeline.json (server- or client-side); reload the
        // editor so its edits/renders show without a manual refresh.
        void useEditor.getState().reload();
        break;
      }
      case "error": {
        // The turn ended in an error the person is shown. A typed round carries its code and the failed call's id.
        const errorCode = typeof data?.error_code === "string" ? data.error_code : "unknown";
        noteTurnError(
          errorCode,
          typeof data?.request_id === "string" ? data.request_id : undefined,
        );
        // A message too long for the window gets its own card in the turn ("Too long for this chat"), not the banner.
        const tooLong = errorCode === CONTEXT_TOO_LONG;
        if (tooLong)
          noteBreakdown(
            "refusal",
            typeof data?.input_tokens === "number" ? data.input_tokens : undefined,
          );
        const { final_text: shownText, ...error } = data ?? {};
        // Shows the failure. `kept`: the text the round showed was already kept, by Auto, which held the failure back to
        // try the round again and then called that off.
        const show = (kept?: { text: boolean }): void =>
          finishTurn(
            (s) => ({
              // Auto's held-back failure ends a turn no action is running any more.
              ...(kept ? { streaming: false } : {}),
              // Said once, in the turn's reply below (art-daddy/backlog#844): the strip above the message box only when
              // no turn takes it.
              error: tooLong || s.turns.length > 0 ? null : String(data?.error ?? "error"),
              // An error round is worth sending again: the provider may have recovered, and a picture it
              // refused is already marked, so the round no longer carries it.
              canRetry: Boolean(currentRunner?.canRetry),
              turns: withLast(s.turns, (t) => {
                // A round that ended without an answer keeps the text its stream showed, whatever ended it: the person
                // read it, and it was charged. The server's copy of it (`final_text`) is kept when longer: some of the
                // stream never reached the app. The turn's end clears only what is still a preview. A refusal too long for
                // the window that came after the round's model call ran (its reply cut at the reply reserve, the rest over
                // the window) is charged: its card then says the answer stopped part-way.
                const parts = kept ? null : keepStreamedText(t.parts, shownText);
                const ran = data?.ran === true || (tooLong && (kept ? kept.text : parts !== null));
                return {
                  ...t,
                  status: "error",
                  parts: [
                    ...(parts ?? t.parts),
                    { kind: "error", ...error, ...(ran ? { ran: true } : {}) },
                  ],
                };
              }),
            }),
            { outcome: "error", code: errorCode },
          );
        if (!retryByItself({ kind: "error_round", code: errorCode }, errorCode, shownText, show))
          show();
        break;
      }
      default:
        break; // turn_start — no-op
    }
  }

  // ── client-owned loop (behind the flag) ──────────────────────────
  function accumulateUsage(u: Usage, context?: unknown): void {
    set((s) => {
      const b = s.session ?? localSession(s.turns, s.mode);
      return {
        session: {
          ...b,
          input_tokens: (b.input_tokens ?? 0) + (u.input_tokens ?? 0),
          output_tokens: (b.output_tokens ?? 0) + (u.output_tokens ?? 0),
          reasoning_tokens: (b.reasoning_tokens ?? 0) + (u.reasoning_tokens ?? 0),
          context_tokens: u.input_tokens ?? b.context_tokens,
          cost_usd: (b.cost_usd ?? 0) + (u.cost_usd ?? 0),
          ...foldRoundWindow(b, u, context),
        },
      };
    });
  }

  /** The live SessionState the runner attaches to turn_paused / turn_done. */
  function liveSession(): Record<string, unknown> {
    const s = get();
    const b = s.session ?? localSession(s.turns, s.mode);
    return {
      ...b,
      ...undoFlags(s.turns),
      approval_mode: s.mode,
      pending: Boolean(currentRunner?.pending),
      finished: !currentRunner?.pending,
    };
  }

  // ── The context window: compaction, the "too long" refusal and the window's numbers (art-daddy/backlog#229) ──────

  /** The model's window, as the ring reads it: the server's account kept in the chat's session (agent/contextWindow.ts,
   *  folded in after every round), with the chat's model. Null before any round of this chat has reported one. */
  function windowNow(): WindowReading | null {
    const s = get();
    return windowReadingOf(s.session?.context, s.model);
  }

  // The tool list the app sends, for the window breakdown: the same every round, so measured once.
  let toolsChars: number | null = null;

  /** Note where the window's tokens go (agent/contextTelemetry.ts: dark until its privacy wording is approved). */
  function noteBreakdown(at: BreakdownMoment, total?: number): void {
    const s = get();
    const reading = windowNow();
    if (!reading) return;
    try {
      toolsChars ??= JSON.stringify(toolsForSurface("app")).length;
      const view = historyView(s.turns);
      noteContextBreakdown({
        ...contextBreakdown({
          model: reading.model || s.model,
          window: reading.window,
          requests: requestsForHistory(s.turns).filter((r) => !r.undone),
          view,
          frames: historyFrameCount(s.turns),
          toolsChars,
          total: total ?? historyEstimate(s.turns, s.contextEstimate),
        }),
        at,
      });
    } catch {
      /* a count never costs the chat anything */
    }
  }

  /** A round's real count of the model's input (its `context` block), against the size of what it sent: the scale every
   *  later estimate uses, and the chat's first pass of the ring's amber line. The window itself is folded into the
   *  session with the round's usage (agent/contextWindow.ts foldRoundWindow), where the ring and the gate read it. */
  function noteRound(context: unknown, units: number): void {
    const reading = windowReadingOf(context, get().model);
    if (!reading) return; // no count (a refused round, an older server): keep the last one
    const passed =
      reading.input_tokens * 100 >= AMBER_PCT * reading.window && !get().contextMarks?.passed_75;
    set({
      ...(units > 0 && reading.input_tokens > 0
        ? { contextEstimate: { input_tokens: reading.input_tokens, units } }
        : {}),
      ...(passed ? { contextMarks: { passed_75: true as const } } : {}),
    });
    if (passed) noteBreakdown("passed_75", reading.input_tokens);
  }

  /** The compaction flow's hands in this chat (agent/compactor.ts): it writes into this chat only while `isCurrent`,
   *  checked at the moment of writing, after the summary call's last await. */
  function compactorDeps(
    host: ToolHost | null,
    isCurrent: () => boolean,
    project: Record<string, unknown> | null,
    work: Work | undefined,
  ): CompactorDeps {
    return {
      turns: () => get().turns,
      commit: (turnId, part) => {
        if (!isCurrent()) return false;
        const turn = get().turns.find((t) => t.id === turnId);
        if (!turn || turn.undone) return false;
        set((s) => ({
          turns: s.turns.map((t) => (t.id === turnId ? { ...t, parts: [...t.parts, part] } : t)),
          compactionNote: null,
          session: s.session
            ? sessionAfterCompaction(
                s.session,
                part.after_tokens,
                part.method === "summary" ? { credits: part.credits ?? null } : "free",
              )
            : s.session,
        }));
        persistCurrentSession();
        noteBreakdown("compaction", part.after_tokens);
        return true;
      },
      send: (body, signal) => compactConversation(body, signal, work),
      stateBlock: (signal) =>
        host && canReadState(host) ? readStateBlock(host, work, signal) : Promise.resolve(null),
      frames: (turns) => historyAttachments(turns, host?.store() ?? null),
      calibration: () => get().contextEstimate,
      // The loop's list of paid tools; read defensively, a read never known to be free is never cleared.
      isPaid: (tool) => PAID_TOOLS?.has(tool) ?? true,
      identity: () => {
        const s = get();
        return {
          model: s.model,
          effort: s.effort,
          project,
          ...(s.projectId ? { project_id: s.projectId } : {}),
          ...(s.transcriptId ? { transcript_id: s.transcriptId } : {}),
        };
      },
    };
  }

  /** What the person is told about a compaction they asked for that did not happen. */
  function compactionNoteFor(outcome: CompactionOutcome | null): string | null {
    switch (outcome?.kind) {
      case "nothing":
        return "Nothing to compact yet: the chat has no earlier steps to summarize.";
      case "too_large":
        return "This chat is too long to compact. Start a new chat to carry on.";
      case "failed":
        return "The conversation couldn't be compacted, so nothing changed. Try again in a moment.";
      default:
        return null;
    }
  }

  /** Whether the chat's model answers from a server known not to rebuild its input from the chat (an older one, which is
   *  sent the chat as it is): no compaction can change what it is given, and it has no summary to give. */
  function olderServer(): boolean {
    return historyModeSupport.get(String(get().model ?? "")) === false;
  }

  /** What the compaction dialog says, and why it offers no Compact: the chat's server cannot take one. Null when it can. */
  function compactBlockedNow(): string | null {
    return olderServer() ? COMPACT_UNAVAILABLE : null;
  }

  /** A compaction asked for while no turn runs ("Compact now", or "Compact and retry" on the "Too long for this chat"
   *  card), on the idle chat: Stop and a project switch end it, nothing starts or resumes a turn while it runs, and it
   *  writes into the chat only while it is still current. `work` is whose it is: the summary is paid for. Its outcome,
   *  or null when it could not start or was stopped (then nothing was written, and nothing is said). */
  async function compactIdle(
    trigger: "manual" | "retry",
    focus: string | undefined,
    work: Work | undefined,
  ): Promise<CompactionOutcome | null> {
    const s = get();
    if (!s.projectId || s.closing || s.switching || s.compacting || compactOp) return null;
    if (s.pending?.length) return null;
    // A turn that Stop ended can still be finishing a step (a tool that ignored the Stop): not idle either.
    if (!lastAppliedTurn(s.turns) || inflightOps > 0 || currentExec?.inflight) return null;
    const projectId = s.projectId;
    const ed = useEditor.getState();
    const clientOwned = Boolean(ed.store) && ed.projectId === projectId;
    let done!: () => void;
    const op = {
      controller: new AbortController(),
      done: new Promise<void>((resolve) => (done = resolve)),
    };
    compactOp = op;
    const isCurrent = () => compactOp === op && !op.controller.signal.aborted;
    // The chat is busy while it runs: nothing is sent, Stop shows and cancels it.
    set({
      streaming: true,
      compacting: { startedAt: Date.now(), trigger },
      compactionNote: null,
      error: null,
    });
    try {
      let host: ToolHost | null = clientOwned ? openToolHost(projectId) : null;
      if (host) await host.ready.catch(() => (host = null));
      const project = (clientOwned && ed.store ? await projectConfig(ed.store) : undefined) ?? null;
      if (!isCurrent()) return null;
      const outcome = await compactOnce(compactorDeps(host, isCurrent, project, work), {
        trigger,
        ...(focus ? { focus } : {}),
        force: true,
        window: windowNow()?.window ?? null,
        signal: op.controller.signal,
      });
      if (isCurrent()) {
        const note = compactionNoteFor(outcome);
        if (note) set({ compactionNote: note });
        if (outcome.kind === "failed") captureError(outcome.error, { phase: "compaction" });
      }
      return outcome;
    } catch (e) {
      // Stopped, or the chat was put away or the project switched: nothing was written, and nothing is said.
      const aborted =
        op.controller.signal.aborted || (e as { name?: unknown })?.name === "AbortError";
      if (!aborted && isCurrent()) {
        if (!isExpected(e)) captureError(e, { phase: "compaction" });
        set({ error: describeTurnFailure(e).message });
      }
      return null;
    } finally {
      if (compactOp === op) {
        compactOp = null;
        // The chat is idle again, unless a turn is somehow running now: that turn owns the busy flag.
        set({ compacting: null, ...(currentExec?.inflight ? {} : { streaming: false }) });
      }
      done();
    }
  }

  /** A round's tool outputs for calls the history still holds: a summary that took in a call takes its debt with it
   *  (answering a call the model is no longer sent is refused by the provider). */
  function answerableInput(input: RoundInput, turns: Turn[]): RoundInput {
    if (!input.tool_results?.length) return input;
    const view = historyView(turns);
    if (!view.summary) return input;
    const calls = new Set(
      view.turns.flatMap((t) =>
        t.parts.filter((p) => p.kind === "tool_call").map((p) => String(p.call_id ?? "")),
      ),
    );
    const kept = input.tool_results.filter((r) => calls.has(r.call_id));
    return kept.length === input.tool_results.length ? input : { ...input, tool_results: kept };
  }

  /** Loop deps bound to this store + the pre-turn transcript base + the tool host
   *  captured for THIS turn's project (so a later project switch can't retarget it). */
  function buildLoopDeps(base: { requests: unknown[] }, exec: TurnExecution): LoopDeps {
    // This turn is live only while it is the current, non-stopped exec. A superseded
    // (project switch / new message) turn is not `current`; a stopped one has the
    // flag set. Either way it reads ITS OWN exec, never the next turn's.
    const superseded = () => exec !== currentExec;
    const halted = () => exec.stopped || exec !== currentExec;
    let traceLabels = {
      ...agentEventContext(),
      surface: "app",
      project_id: exec.host.projectId,
      model: get().model,
      transcript_id: get().transcriptId ?? "",
    };
    // A model round is the turn's wait from the moment its request starts being built until it
    // returns. Only the live execution writes it: a retired turn's late end must not wipe the next
    // turn's round.
    const inLiveRound = async <T>(body: () => Promise<T>): Promise<T> => {
      if (!superseded()) useLiveWait.getState().roundStarted();
      exec.telemetry.timer.roundStarted();
      try {
        return await body();
      } finally {
        if (!superseded()) useLiveWait.getState().roundEnded();
        exec.telemetry.timer.roundEnded();
      }
    };
    /** The request one round sends, built from the chat as it stands now: the one object the size check measures and
     *  the transport then sends (agent/compactor.ts prepareRound builds it again only after a compaction changed the
     *  chat). Client-owned history (Phase 1, option A): the server is asked to rebuild the model's whole input from the
     *  transcript. Until a server has said it does that for this model, the request stays valid for the chained path
     *  too (round_input, the chain token, this round's frames). The history's own frames ride `history_frames` from the
     *  first round, which a server without the mode ignores, so the first round after a restart already shows them;
     *  once the mode is confirmed, nothing rides `attachments` twice. A server that said it does not (an older one) is
     *  sent the chat as it is, every turn in full, whatever a compaction made of it. */
    const buildRound = async (
      roundInput: RoundInput,
      attachments: InferenceAttachment[] | undefined,
      project: Record<string, unknown> | null,
    ): Promise<OutgoingRound<InferBody>> => {
      const { model, effort, providerSnapshot, projectId, transcriptId, turns } = get();
      const support = historyModeSupport.get(String(model ?? ""));
      const history = support !== false;
      // The frames of what the history still sends in full: a compaction's summary took in the rest.
      const historyFrames = history
        ? await historyAttachments(historyView(turns).turns, exec.host.store())
        : [];
      return {
        history: support === true ? "client" : support === false ? "legacy" : "unknown",
        body: {
          round_input: inputReadNow(
            history ? answerableInput(roundInput, turns) : roundInput,
            turns.at(-1)?.system === true,
          ),
          attachments: support === true ? [] : attachments,
          model,
          effort,
          project_id: projectId ?? undefined,
          transcript_id: transcriptId ?? undefined,
          transcript: history
            ? { requests: requestsForHistory(turns) }
            : transcriptForRound(base, roundInput, turns),
          provider_snapshot: providerSnapshot,
          ...(history ? { history_mode: "client" as const, history_frames: historyFrames } : {}),
          project,
        },
      };
    };
    /** Send one measured request, as it is, and learn from its answer: the request agent/compactor.ts sendRound hands
     *  over, once, and once more after the server refused it for free and a compaction changed the chat. */
    const sendPrepared = async (body: InferBody): Promise<RoundResultDTO> => {
      const { model, projectId, transcriptId } = get();
      traceLabels = { ...traceLabels, model };
      setCorrelation({ project_id: projectId, transcript_id: transcriptId, model_id: model });
      // Same three facts the crash reporter needs, for the same reason: a tool trace that
      // cannot say which model and which transcript produced it answers no question worth
      // asking. Set per round, because the picker can change between them.
      setAgentContext({
        surface: "app",
        model,
        project_id: traceLabels.project_id,
        transcript_id: traceLabels.transcript_id,
      });
      // The request's last moment before it is sent: a turn that Stop ended, or that a newer one replaced, while this
      // round was being built sends nothing, whatever it awaited (a compaction, the project's settings, the pictures).
      if (halted()) {
        const stopped = new Error("the turn was stopped before this round was sent");
        stopped.name = "AbortError";
        throw stopped;
      }
      // Until a round of the turn reaches the model, its message has not: the request says how far it got, and Stop reads
      // it to keep a message that never got there out of what the model is given next.
      let carrying = exec.unsent;
      const reached = (did: boolean) => {
        if (carrying && !exec.controller.signal.aborted) exec.unsent = !did;
      };
      reached(true);
      let streamed = false;
      if (!superseded()) useLiveWait.getState().roundSent();
      // The pictures this request carries: this round's own (until the server has said it rebuilds the model's
      // input from the transcript) and the history's.
      exec.telemetry.timer.roundSent(
        (body.attachments?.length ?? 0) + (body.history_frames?.length ?? 0),
      );
      const dto = await inferRoundStreaming(
        body,
        // Deltas are live presentation only. They go through the SAME supersede
        // guard as every other event, so a stale turn cannot paint into the new one.
        (d) => {
          streamed = true;
          exec.telemetry.timer.roundDelta();
          if (superseded()) return;
          useLiveWait.getState().roundWriting();
          apply({ event: `delta_${d.kind}`, data: { text: d.text } });
        },
        exec.controller.signal,
        {
          // The request waiting rather than the model: reconnecting, or the last request still finishing.
          wait: (wait) => {
            if (!superseded()) useLiveWait.getState().roundNoted(wait);
            exec.telemetry.timer.noteWait(wait);
          },
          sent: (bytes) => {
            if (!superseded()) useLiveWait.getState().requestSent();
            exec.telemetry.timer.bytesSent(bytes);
          },
          head: () => {
            // The server's answer began: from here a slow round is the model's, not a server that is waking.
            if (!superseded()) useLiveWait.getState().roundAnswered();
            exec.telemetry.timer.roundHead();
          },
          timing: (timing) => exec.telemetry.noteServerTiming(timing),
          reached,
          // The server may have that try: no refusal of a later one takes the message back.
          lost: () => {
            carrying = false;
          },
        },
        exec.work,
      );
      // A refusal made before any model call, known to cost nothing, never gave the model the message. A reply that
      // had begun did.
      const cost = refusalCost(dto);
      if (!streamed && dto.kind === "error" && !cost.ran && cost.credits === 0) reached(false);
      // Learn the mode from a real answer only: an error round may come from a path that
      // never got as far as choosing one, and must not demote this model to the chain.
      const modelKey = String(body.model ?? "");
      if (dto.history_mode === "client") historyModeSupport.set(modelKey, true);
      else if (body.history_mode === "client" && dto.kind !== "error")
        historyModeSupport.set(modelKey, false);
      const ranHistory = dto.history_mode === "client";
      if (!superseded()) {
        // The round answered: Auto's count of retries in a row starts again, and its line goes (art-daddy/backlog#899).
        if (dto.kind !== "error" && autoRetry?.exec === exec) {
          autoRetry = null;
          useLiveWait.getState().retryEnded();
        }
        set({
          providerSnapshot: ranHistory
            ? {}
            : (dto.provider_snapshot ?? body.provider_snapshot ?? null),
          // A server that answered without rebuilding the input from the chat cannot take a compaction: the dialog says so.
          compactBlocked: compactBlockedNow(),
        });
        // The round's real count of the model's input, against the size of what it was sent, read as that server
        // read it: the scale every later measure of a request uses.
        const context = (dto as { context?: unknown }).context;
        if (ranHistory && windowReadingOf(context))
          noteRound(context, requestUnits(body, "client"));
        // What a round that ran cost: about what a summary of the chat costs. A refusal before any model call cost
        // nothing and says nothing about that.
        const credits = (dto.usage as { credits?: unknown } | undefined)?.credits;
        if (typeof credits === "number" && Number.isFinite(credits) && credits >= 0 && cost.ran)
          set({ roundCredits: credits });
      }
      return dto;
    };
    return {
      eventContext: () => ({ ...traceLabels }),
      infer: (roundInput: RoundInput, attachments?: InferenceAttachment[]) =>
        inLiveRound(async () => {
          // Every round passes here (a message's first, each step between tool calls, an answered approval, a retry, a
          // Continue), so this is where its request is built, a chat whose request would fill the window is compacted
          // first, and one that still cannot fit is refused without being sent. What is measured is the request built,
          // as the server reads it, and that same request is what is sent. An older server, which is sent the chat as
          // it is, gets no compaction, only the refusal. It is measured against the window the chat's last round
          // reported, or, before any has (an older or reopened chat), the one the app assumes for the model: never sent
          // unmeasured. A compaction is part of building the round's request: the status line shows it in its place.
          // The server's own refusal of the request as too long, made before any model call and for free, is met here
          // too: one compaction and one more send (agent/compactor.ts sendRound).
          // A compaction the person asked for while no turn ran finishes first: two never write at once.
          if (compactOp) await compactOp.done;
          const projectEd = useEditor.getState();
          // The project's settings, read once for the round and for a summary asked for before it (the same as the
          // round's, so the server builds the same instructions and the cache serves them).
          const cfg = projectEd.store ? await projectConfig(projectEd.store) : undefined;
          let trigger: CompactionTrigger = "auto";
          return sendRound(
            compactorDeps(exec.host, () => !halted(), cfg ?? null, exec.work),
            {
              window: () => windowNow() ?? assumedWindow(get().model),
              build: () => buildRound(roundInput, attachments, cfg ?? null),
              takeRequest: () => {
                const asked = exec.compaction.request;
                exec.compaction.request = null;
                return asked;
              },
              autoAllowed: () => !exec.compaction.autoOff && autoCompactionAllowed(get().turns),
              started: (t) => {
                trigger = t;
                if (!superseded()) set({ compacting: { startedAt: Date.now(), trigger: t } });
              },
              ended: (outcome) => {
                if (!superseded()) set({ compacting: null });
                // One that could not help is not tried again by itself in this turn; one asked for says why it did
                // not happen.
                if (outcome?.kind !== "compacted") exec.compaction.autoOff = true;
                const note = trigger === "auto" ? null : compactionNoteFor(outcome);
                if (note && !superseded()) set({ compactionNote: note });
                if (outcome?.kind === "failed")
                  captureError(outcome.error, { phase: "compaction" });
              },
            },
            (prepared) => sendPrepared(prepared.body),
            exec.controller.signal,
          );
        }),
      runTool: async (name, args, trace) => {
        // Core fix: a superseded/stopped turn NEVER runs a tool -> no hidden edits on
        // its old project after a switch. Bound to THIS turn's host + abort signal.
        if (halted()) return { ok: false, error: "turn cancelled" };
        // A call the waiting card asked about runs only once it is off the card's note in the chat's file (clearNote):
        // an answer clears it before it resumes the turn; this catches a call run without one (Autopilot switched on).
        const callId = trace?.callId;
        if (callId && noteOnDisk.has(callId)) {
          const cleared = await clearNote([callId]);
          if (halted()) return { ok: false, error: "turn cancelled" };
          if (!cleared)
            return {
              ok: false,
              error: "not run — the chat could not be saved before this tool call",
            };
        }
        if (!exec.host.has(name))
          return { ok: false, error: replacedToolReply(name) ?? `unknown tool: ${name}` };
        // A whole-timeline read shows the model every outside edit made before it began.
        const wholeRead =
          name === "get_timeline" && args.start_frame == null && args.end_frame == null
            ? docReading(exec.host.projectId)
            : null;
        // Carry THIS execution's origin so a commit that lands after a supersede/restore is rejected
        // at the mutation gate (the mandatory backstop under the halted() guard above). A tool that
        // only looks or waits is time-boxed (toolBound.ts); the call gets its own signal, which ends
        // with the turn's Stop and at the bound.
        const bounded = await runBounded(
          (signal) =>
            exec.host.run(name, args, {
              surface: "app",
              signal,
              work: exec.work,
              model: traceLabels.model,
              transcriptId: traceLabels.transcript_id,
              trace,
              origin: {
                chatSessionId: traceLabels.transcript_id,
                branchId: 0,
                executionId: exec.token,
              },
            }),
          { boundMs: toolBoundMs(name), signal: exec.controller.signal },
        );
        if (bounded.timedOut) return timedOutResult(name, bounded.boundMs);
        const out = bounded.value;
        if (wholeRead && !superseded() && (out as { ok?: unknown } | null)?.ok !== false)
          awareness.sawWholeTimeline(wholeRead);
        return out;
      },
      // The settings of a paid generation are worked out from the project as it is when the person is asked, by the code its
      // tool uses, and the call that runs is that one, even if the project's shape is another by the time they say yes.
      settle: async (name, args) => {
        if (!GENERATION_TOOLS.has(name)) return null;
        const store = exec.host.store();
        return settledCall(name, args, await projectCanvas(store ? { store } : null));
      },
      // A paid generation its tool would refuse is answered with its words, so the person is never asked to allow one.
      refusal: async (name, args) => {
        if (!GENERATION_TOOLS.has(name)) return null;
        const store = exec.host.store();
        return refusedCall(name, args, await projectCanvas(store ? { store } : null));
      },
      // A paid look at media not ready yet has nothing to pay for: it gets the status, and nobody is asked.
      statusAnswer: async (name, args) => {
        const store = exec.host.store();
        return store ? paidReadStatus({ store, surface: "app" }, name, args) : null;
      },
      noteForRound: () =>
        !superseded() && awareness.atToolRound(docReading(exec.host.projectId))
          ? { timeline_note: TIMELINE_CHANGED_NOTE }
          : null,
      collectAttachments: (raw) => collectInferenceAttachments(raw, exec.host.store()),
      emit: (event, data) => {
        if (!superseded()) apply({ event, data });
      },
      mode: () => get().mode,
      stopped: () => halted(),
      onUsage: (u, context) => {
        // A superseded turn's usage must not accumulate onto the NEXT turn's session.
        if (!superseded()) accumulateUsage(u, context);
      },
      session: liveSession,
      onToolError: (name, _args, err) => captureError(err, { tool: name }),
    };
  }

  async function runTurn(exec: TurnExecution, action: () => Promise<void>): Promise<void> {
    set({ streaming: true, error: null, canContinue: false, canRetry: false });
    // A fresh run starts from nothing waiting: a call the last run abandoned (one that ignored Stop)
    // must not be shown as this run's wait. An answer that leaves another card up is not a fresh run: the reply still
    // waits for the person, since the cards were shown (backlog#840: it said "working..." under the card still up).
    if (exec.inflight === 0) {
      const asked = useLiveWait.getState().approvalSince;
      useLiveWait.getState().clear();
      if (asked !== null && get().pending?.length) useLiveWait.getState().approvalAsked(asked);
    }
    exec.inflight += 1;
    try {
      await action();
    } catch (e) {
      // A superseded turn (a project switch / new message retired it) must NOT write
      // its completion onto the CURRENT turn's shared state (streaming flag, last-turn
      // status, error, pending). Stop keeps the turn current + resumable, so only a
      // truly superseded exec bails here.
      if (exec !== currentExec) return;
      // A Stop/supersede-triggered abort is a clean end, not an error.
      const aborted =
        exec.controller.signal.aborted || (e instanceof Error && e.name === "AbortError");
      if (aborted) {
        finishTurn(
          (s) => ({
            streaming: false,
            pending: null,
            canContinue: false,
            turns: withLast(s.turns, (t) =>
              t.status === "streaming" || t.status === "awaiting" ? { ...t, status: "done" } : t,
            ),
          }),
          { outcome: "stopped" },
        );
      } else {
        if (!isExpected(e)) captureError(e, { phase: "turn" });
        const code = turnErrorCode(e);
        noteTurnError(code, requestIdOf(e));
        const failure = describeTurnFailure(e);
        const message = failure.message;
        // Shows the failure. `kept`: the text the round showed was already kept, by Auto, which held the failure back to
        // try the round again and then called that off.
        const show = (kept?: { text: boolean }): void =>
          finishTurn(
            (s) => ({
              streaming: false,
              // Said once, in the turn's reply below with its way on (art-daddy/backlog#844): the strip above the
              // message box only when no turn takes it. A request too long for the window, refused before the model was
              // asked, gets its card in the turn ("Too long for this chat"): the same as the refusal that comes as a
              // round.
              error: code === CONTEXT_TOO_LONG || s.turns.length > 0 ? null : message,
              canRetry: failure.retryable && Boolean(currentRunner?.canRetry),
              turns: withLast(s.turns, (t) => ({
                ...t,
                status: "error",
                // What the round showed before it failed stays, as when a round ends in an error (apply): with the server's
                // copy when the failure carries one (the credit wall part-way).
                parts: [
                  ...((kept ? null : keepStreamedText(t.parts, shownTextOf(e))) ?? t.parts),
                  { kind: "error", error: message, ...(isExpected(e) ? { code: e.code } : {}) },
                ],
              })),
            }),
            { outcome: "error", code },
          );
        if (!retryByItself({ kind: "thrown", error: e }, code, shownTextOf(e), show)) show();
      }
      return;
    } finally {
      exec.inflight -= 1;
    }
    // Only the still-current turn owns the streaming flag (a superseded one must not), and only
    // its LAST running action may clear it: each approval answer is its own action, and only the
    // last answer resumes the batch. The first to finish used to clear the flag while the resumed
    // turn was still running, which hid Stop and let a new message or a job wake in mid-turn. A turn whose round Auto is
    // waiting to try again is still running too (art-daddy/backlog#899).
    if (
      get().streaming &&
      exec === currentExec &&
      exec.inflight === 0 &&
      !(autoRetry?.exec === exec && autoRetry.waiting)
    )
      set({ streaming: false });
  }

  /** The open chat as its file holds it: the turns, the provider chain, the id and the running totals,
   *  and its last Restore Checkpoint while Undo restore is still on offer. */
  function chatSnapshot(): ClientSession {
    const s = get();
    return {
      requests: buildRequests(s.turns),
      providerSnapshot: s.providerSnapshot,
      transcriptId: s.transcriptId ?? undefined,
      session: s.session,
      ...(s.restored ? { restore: s.restored } : {}),
      ...(s.contextEstimate ? { estimate: s.contextEstimate } : {}),
      ...(s.contextMarks ? { marks: s.contextMarks } : {}),
      ...(s.approvalNote ? { approvalNote: s.approvalNote } : {}),
    };
  }

  /** Persist the client-owned session (transcript + provider snapshot) to
   *  `internals/` after a turn completes. Best-effort; skipped if the project
   *  switched underneath us. */
  function persistCurrentSession(): void {
    const { projectId } = get();
    const ed = useEditor.getState();
    if (!projectId || !ed.store || ed.projectId !== projectId) return;
    // Non-blocking, coalesced, serialized (R10): the latest snapshot wins and a
    // burst of turn-completions can't land out of order. Failures are swallowed
    // inside the scheduler, so this never breaks the chat.
    persistSessionSoon(ed.store, chatSnapshot());
  }

  /** Take answered calls off the waiting card's note, in the chat and in its saved file. True once no entry for any of
   *  them can be left on the disk: the write that removed them is confirmed (or none was there). An allowed call runs
   *  only after this (approve, runTool), so the chat never says a call did not run when it may have. */
  async function clearNote(ids: readonly string[]): Promise<boolean> {
    const todo = ids.filter((id) => noteOnDisk.has(id));
    if (!todo.length) return true;
    const note = get().approvalNote;
    if (note) set({ approvalNote: withoutCalls(note, todo) });
    const { projectId } = get();
    const ed = useEditor.getState();
    if (!projectId || !ed.store || ed.projectId !== projectId) return false;
    let saved = false;
    try {
      // The same ordered queue as every other write of the chat, waited on until it has drained.
      saved = (await persistSessionNow(ed.store, chatSnapshot())) === true;
    } catch (e) {
      captureError(e, { phase: "chat.approval_note" });
    }
    if (saved) for (const id of todo) noteOnDisk.delete(id);
    return saved;
  }

  /** Put the open chat away, whole, in a file of its own. The id it was put away under once it is on disk, null when
   *  it is not. The open chat's own file is brought up to date first, so a crash between the two writes leaves the
   *  same, newest chat in both places rather than an older one in the open file. */
  async function putAway(store: ProjectStoreAccess): Promise<string | null> {
    const snap = chatSnapshot();
    // An id that cannot be a file name (an older build's) gets a fresh one: only the file needs it.
    const id = isChatId(snap.transcriptId) ? snap.transcriptId : crypto.randomUUID();
    try {
      if (!(await persistSessionNow(store, snap))) return null;
      return (await archiveSession(store, id, snap, new Date().toISOString())) ? id : null;
    } catch (e) {
      captureError(e, { phase: "chat.put_away" });
      return null;
    }
  }

  /** The timeline a rewind expects to find on screen when nothing outside the chat has touched it. */
  function expectedTimeline(turns: Turn[], action: RewindPrompt["action"]): Timeline | null {
    if (action === "redo") {
      // The first of the trailing undone turns: what is on screen should be the timeline before it.
      let i = -1;
      for (let k = turns.length - 1; k >= 0; k--) {
        if (turns[k].undone) i = k;
        else break;
      }
      return i >= 0 ? (turns[i].checkpoint ?? null) : null;
    }
    if (action === "undo_restore") {
      const turn = turns.find((t) => t.id === restoreOffer(get().restored, turns)?.turnId);
      return turn?.checkpoint ?? null;
    }
    return lastKeptTimeline(turns); // undo and restore: where the last kept turn left it
  }

  /** True when the timeline on screen is not the one this chat expects: something outside it (a hand
   *  edit, another chat, a finished generation) changed it since. A rewind then replaces that work, so
   *  the person is asked first. Compared with the same snapshots the checkpoints are made from; false
   *  when either side is unknown, so a chat with no snapshots never asks. */
  function changedOutsideChat(turns: Turn[], action: RewindPrompt["action"]): boolean {
    const live = useEditor.getState().timeline;
    const expected = live ? expectedTimeline(turns, action) : null;
    return live !== null && expected !== null && !sameTimeline(live, expected);
  }

  /** The timeline as it stands at the turn's terminal moment — the redo target.
   *  `redo` only calls replaceTimeline when this is set, so without it the turn
   *  flips back to not-undone while the timeline stays reverted: the UI claims
   *  the edits are back and they are not. Overwrites, because Continue -> Stop
   *  ends the same turn again with more edits than the first stop captured. */
  function stampTimelineAfter(): void {
    const { projectId } = get();
    const ed = useEditor.getState();
    if (!projectId || !ed.store || ed.projectId !== projectId) return;
    const after = ed.timeline ?? null;
    if (!after) return;
    set((s) => ({ turns: withLast(s.turns, (t) => ({ ...t, timelineAfter: after })) }));
  }

  /** EVERY terminal transition of a turn goes through here, not just `turn_done`.
   *  A turn's timeline edits are already durable via a separate path (applyOp ->
   *  saveTimeline), so a turn that ends without persisting leaves those edits with
   *  no transcript entry and no checkpoint to revert — which is exactly what a
   *  Stop, then a project switch, did: `load()` clears `turns` and refills from
   *  disk, so the unpersisted turn is gone while its 25 clips remain. */
  function finishTurn(
    updater: (s: ChatState) => Partial<ChatState>,
    end?: { outcome: TurnOutcome; code?: string },
  ): void {
    useLiveWait.getState().clear();
    // The turn's own record of how it ended; said once however many paths report it (Stop does, and so does the
    // action it aborts).
    if (end) {
      currentExec?.telemetry.end(end.outcome, end.code);
      // A normal end seals what the assistant was told was not ready; any other drops it (the wake for words).
      if (currentExec) wakeEndTurn(currentExec.wake, currentExec.token, end.outcome);
    }
    // Only a turn that was actually in flight is ending; a stray Stop after one
    // finished must not re-stamp its redo target with the user's later edits.
    const last = get().turns.at(-1);
    const wasInFlight = last?.status === "streaming" || last?.status === "awaiting";
    // The round ended, so a card it was waiting on is no longer waiting (only a close keeps its note).
    set((s) => ({ approvalNote: null, ...updater(s) }));
    // A turn can end with nothing authoritative behind it (Stop mid-stream), which would
    // leave half a sentence on screen claiming to be the answer. An attempt of a round that ends here without an
    // answer also stops keeping out of view the paid answer it was replacing: the turn never lost it.
    set((s) => ({
      setAside: null,
      turns: withLast(s.turns, (t) => ({ ...t, parts: t.parts.filter((p) => !p.partial) })),
    }));
    if (wasInFlight) stampTimelineAfter();
    persistCurrentSession();
    // A background job that landed mid-turn waited for this moment. Deferred a tick because
    // delivering it starts a NEW turn, and doing that inside a set() would re-enter the store.
    queueMicrotask(syncJobSink);
  }

  /** End the turn a new message replaces. A live one (waiting for the person's OK) ends "done", with the calls its runner
   *  never ran answered as not run and its reply's note saying so; and, live or not, each call its runner handed to a
   *  tool that never answered (Stop does not end a tool that ignores it) is answered as one that may have run, never as
   *  not run (store/replacedTurn.ts). Returns the ids it answered as not run. The turn's telemetry and the wake for words
   *  still hear "abandoned" from supersede(). */
  function endReplacedTurn(): Set<string> {
    const last = get().turns.at(-1);
    const live = last?.status === "streaming" || last?.status === "awaiting";
    const started = currentRunner?.startedCalls ?? [];
    if (!live && !started.length) return new Set();
    const unrun = live ? (currentRunner?.unrunCalls ?? []) : [];
    let notRun: string[] = [];
    finishTurn((s) => ({
      pending: null,
      turns: withLast(s.turns, (t) => {
        const out = closeReplaced(t, unrun, started);
        notRun = out.notRun;
        return out.turn;
      }),
    }));
    return new Set(notRun);
  }

  /** A Restore Checkpoint or an undo hides the last turn, so nothing of it may run or land again: Continue, an approval
   *  card, Try again and a tool that ignored Stop all belong to it. Its execution is retired (a late tool commit
   *  carrying it is refused), and a turn still live (waiting for the person's OK) ends "done" with the calls it never
   *  ran answered as not run, so it reads true if Undo restore brings it back. Its unsent results are not carried: the
   *  model's history starts again without the turn. Not through finishTurn: a job wake it would let in could start a
   *  turn mid-rewind that the rewind's own write then drops. */
  function retireForRewind(): void {
    const last = get().turns.at(-1);
    const live = last?.status === "streaming" || last?.status === "awaiting";
    const started = currentRunner?.startedCalls ?? [];
    const unrun = live ? (currentRunner?.unrunCalls ?? []) : [];
    if (live || started.length)
      set((s) => ({
        turns: withLast(s.turns, (t) => closeReplaced(t, unrun, started, "rewind").turn),
      }));
    if (live) stampTimelineAfter();
    set({ canContinue: false, pending: null });
    if (currentExec || currentRunner) supersede();
  }

  /** The turn waits for its person and another account is signed in: it ends, and nothing of it runs any more. Each call
   *  that waited for an OK is answered as not approved, with the reason, the reply's note says so, and Continue and Try
   *  again go. What no note can say (a round with no calls) the chat says in its line for errors. */
  function endForOtherAccount(): void {
    const last = get().turns.at(-1);
    const live = last?.status === "streaming" || last?.status === "awaiting";
    const started = currentRunner?.startedCalls ?? [];
    const unrun = live ? (currentRunner?.unrunCalls ?? []) : [];
    let notRun: string[] = [];
    finishTurn(
      (s) => ({
        streaming: false,
        pending: null,
        canContinue: false,
        canRetry: false,
        providerSnapshot: null,
        turns:
          live || started.length
            ? withLast(s.turns, (t) => {
                const out = closeReplaced(t, unrun, started, "other_account");
                notRun = out.notRun;
                return out.turn;
              })
            : s.turns,
      }),
      { outcome: "stopped" },
    );
    if (!notRun.length) set({ error: OTHER_ACCOUNT });
    supersede();
  }

  /** Whether a failed round of the current turn may go again by itself now: Auto, and the turn the open chat is running
   *  with nothing else to do but that round (no approval waiting, the turn not paused for one), and a round to send.
   *  Read when a retry is held back and again when it would go (art-daddy/backlog#899). */
  function runsByItself(): boolean {
    const s = get();
    return Boolean(
      s.projectId &&
      s.mode === "autopilot" &&
      s.streaming &&
      !s.closing &&
      !s.switching &&
      !s.pending?.length &&
      s.turns.at(-1)?.status === "streaming" &&
      currentRunner?.canRetry,
    );
  }

  /** Auto tries the round that just failed again by itself (art-daddy/backlog#899) when the failure is one it tries
   *  again and retries are left: the failure is held back (no sentence, no Try again), the turn keeps what the round
   *  showed as the failure would and goes on running (Stop ends it), and after the wait the round goes out again as Try
   *  again sends it. `show` shows the failure as it is shown today, on text already kept: it runs when the retry is
   *  called off before it goes (Ask). Returns whether a retry is waiting; false leaves the failure to be shown now. */
  function retryByItself(
    failure: RoundFailure,
    code: string,
    serverText: unknown,
    show: (kept: { text: boolean }) => void,
  ): boolean {
    // The newest failure takes the place of a wait still held (two rounds of a turn can be out at once).
    cancelAutoRetry();
    const exec = currentExec;
    // A turn that is not running by itself (an approval still up beside a batch Auto ran, say) shows its failure now,
    // as it always did: a retry held back there could never go, and the chat would wait for it forever.
    if (!exec || exec.stopped || !runsByItself()) return false;
    const count = autoRetry?.exec === exec ? autoRetry.count : 0;
    const attempt = count + 1;
    const wait = autoRetryWait(failure, attempt, get().mode);
    if (wait === null) return false;
    // The failed attempt's record ends here, as Try again's first does: the retry is a record of its own.
    exec.telemetry.end("error", code);
    const since = Date.now();
    const live = useLiveWait.getState();
    live.clear();
    live.retrying({ attempt, of: AUTO_RETRIES, since });
    // What the round showed before it failed stays, as the failure keeps it; only the failure's sentence is held back.
    const kept = { text: false };
    set((s) => ({
      setAside: null,
      turns: withLast(s.turns, (t) => {
        const parts = keepStreamedText(t.parts, serverText);
        kept.text = parts !== null;
        return { ...t, parts: (parts ?? t.parts).filter((p) => !p.partial) };
      }),
    }));
    persistCurrentSession();
    // The wait's own timer is its name: only the wait still held when its timer fires may send.
    const timer = setTimeout(() => fireAutoRetry(timer), wait);
    autoRetry = { exec, count, waiting: { timer, since, show: () => show(kept) } };
    return true;
  }

  /** Call off Auto's retry that is waiting to go, if there is one. Returns how to show the failure it held back. */
  function cancelAutoRetry(): (() => void) | null {
    const waiting = autoRetry?.waiting ?? null;
    if (!waiting || !autoRetry) return null;
    clearTimeout(waiting.timer);
    autoRetry.waiting = null;
    return waiting.show;
  }

  /** Auto's retry goes now, unless something called it off while it waited. The commit point: what changed during the
   *  wait is read here, right before the round is sent again (sendPrepared's last check before the bytes leave follows),
   *  and the cap is checked and the count raised by one in the same step as the send.
   *  Each way out leaves the person a chat they can act on: what called the retry off ended the turn, or the failure is
   *  shown with its Try again; a turn is never left running with nothing to come. */
  function fireAutoRetry(timer: ReturnType<typeof setTimeout>): void {
    const held = autoRetry;
    // Called off (Stop, Ask, another chat or project, the app closing), and what called it off already ended the turn;
    // or replaced by a newer failure's wait, or cleared when a round answered. Either way, nothing at all.
    if (held?.waiting?.timer !== timer) return;
    const { show, since } = held.waiting;
    held.waiting = null;
    const { exec } = held;
    // Stopped, or put away: the turn is over, and its failure must never land on what the chat shows now.
    if (exec !== currentExec || exec.stopped) return;
    const { projectId } = get();
    // Anything else that keeps the round from going by itself shows the failure as it would have shown at once.
    if (!projectId || !runsByItself() || held.count >= AUTO_RETRIES) return show();
    const attempt = ++held.count; // it goes: only now is it one of the turn's retries, and never a 4th
    void sendRoundAgain(exec, projectId, () =>
      useLiveWait.getState().retrying({ attempt, of: AUTO_RETRIES, since }),
    ).catch((e) => captureError(e, { phase: "turn.auto_retry" }));
  }

  /** Send the round that failed again, exactly as it was, as a new attempt of its turn: Try again, and Auto's retry
   *  (art-daddy/backlog#899). `starting` runs as the attempt starts. */
  async function sendRoundAgain(
    exec: TurnExecution,
    projectId: string,
    starting?: () => void,
  ): Promise<void> {
    // A second go at the same turn is its own record: the first ended in its failure.
    const telemetry = new TurnTelemetry(exec.telemetry.turnId, turnLabels(projectId));
    exec.telemetry = telemetry;
    telemetry.start({
      trigger: "retry",
      mode: get().mode,
      effort: get().effort,
      attachments: 0,
    });
    // The failed attempt is replaced by the new one: its sentence is gone from the turn (the failure itself
    // stays in the report context), so a success does not leave an error above it. An answer that stopped part-way and
    // was paid for is the exception, its text and its card: they stay in the turn, and in its file, until the new
    // attempt's answer takes their place (apply), and an attempt that ends without one leaves them where they were
    // (finishTurn). Meanwhile they are out of view as before (setAside). The text is never part of what the model is
    // sent (store/chatTranscript.ts).
    set((s) => ({
      canRetry: false,
      setAside: s.turns.length ? { turnId: s.turns[s.turns.length - 1].id, text: false } : null,
      turns: withLast(s.turns, (t) => ({
        ...t,
        status: "streaming",
        parts: t.parts.filter((p) => p.kind !== "error" || isPaidPartial(p)),
      })),
    }));
    rearm(exec);
    await runTurn(exec, () => {
      starting?.();
      return currentRunner!.retry();
    });
  }

  return {
    projectId: null,
    transcriptId: null,
    execToken: null,
    execWork: undefined,
    turns: [],
    session: null,
    providerSnapshot: null,
    streaming: false,
    pending: null,
    approvalNote: null,
    waitedNote: null,
    canContinue: false,
    closing: false,
    switching: false,
    rewind: null,
    restored: null,
    compacting: null,
    compactionNote: null,
    setAside: null,
    compactBlocked: null,
    contextEstimate: null,
    roundCredits: null,
    contextMarks: null,
    error: null,
    canRetry: false,
    // The picker's starting values (chatControls.ts): Luna at medium effort costs a fraction of a cent
    // a round; the picker offers gpt-6.1-sol.
    model: DEFAULT_MODEL,
    effort: DEFAULT_EFFORT,
    mode: "default",
    pendingMentions: [],

    addMention: (m) =>
      set((s) =>
        s.pendingMentions.some((x) => mentionKey(x) === mentionKey(m))
          ? s
          : { pendingMentions: [...s.pendingMentions, m] },
      ),
    removeMention: (key) =>
      set((s) => ({ pendingMentions: s.pendingMentions.filter((m) => mentionKey(m) !== key) })),
    clearMentions: () => set({ pendingMentions: [] }),

    setControls: (p) => {
      set(p);
      // What the chat's server can do is known per model: a new model may answer from a server that can compact.
      if (p.model !== undefined) set({ compactBlocked: compactBlockedNow() });
      // Ask tries nothing again by itself: a retry Auto is waiting to send is called off, and the failure it held back is
      // shown as Ask shows it, with Try again (art-daddy/backlog#899).
      if (p.mode !== undefined && p.mode !== "autopilot") cancelAutoRetry()?.();
    },

    notePrice: (callId, credits, estimate) => {
      const { approvalNote: note, pending, closing } = get();
      if (!note || closing || !pending?.some((p) => p.call_id === callId)) return;
      const next = withPrice(note, callId, credits, estimate);
      if (next === note) return;
      set({ approvalNote: next });
      persistCurrentSession();
    },

    noteHolders: (heldElsewhere) => {
      const note = loadedNote;
      loadedNote = null;
      if (note) set({ waitedNote: shownNote(note, { project: get().projectId, heldElsewhere }) });
    },

    saveForClose: async () => {
      closeSaved = false;
      const { projectId } = get();
      const ed = useEditor.getState();
      if (!projectId || !ed.store || ed.projectId !== projectId) return false;
      // The SAME ordered queue as fire-and-forget writes (latest-wins), so a still-pending older snapshot can't clobber
      // this final one; the boolean reports real disk durability.
      const saved = await persistSessionNow(ed.store, chatSnapshot());
      closeSaved = saved && get().closing;
      return saved;
    },

    sealNote: async () => {
      const { approvalNote: note, closing, projectId } = get();
      const ed = useEditor.getState();
      if (!note || !closing || !closeSaved || !projectId || !ed.store || ed.projectId !== projectId)
        return false;
      try {
        const snapshot = { ...chatSnapshot(), approvalNote: sealedNote(note, projectId) };
        return (await persistSessionNow(ed.store, snapshot)) === true;
      } catch (e) {
        captureError(e, { phase: "chat.approval_note" });
        return false;
      }
    },

    deactivate: () => {
      // Retire the active turn + reset to idle WITHOUT opening another project.
      // loadChat's supersede() only fires once a NEW project opens, so leaving to no
      // project (or to one whose open stalls/fails) would otherwise leave the old
      // hidden turn running paid calls + tools against its old host (R7-3).
      quiesceTurn(); // retire the turn (+ pending load) so it can't repopulate after we reset (R8-7).
      awareness.reset();
      noteOnDisk = new Set();
      loadedNote = null;
      closeSaved = false;
      set({
        projectId: null,
        transcriptId: null,
        turns: [],
        session: null,
        pending: null,
        approvalNote: null,
        waitedNote: null,
        canContinue: false,
        streaming: false,
        closing: false,
        switching: false,
        rewind: null,
        restored: null,
        compacting: null,
        compactionNote: null,
        contextEstimate: null,
        contextMarks: null,
        error: null,
        providerSnapshot: null,
        pendingMentions: [],
      });
    },

    quiesce: () => {
      // Retire the in-flight turn AND raise the admission fence, then NORMALIZE the aborted turn exactly
      // as Stop does — mark the streaming/awaiting turn done + reset provider continuity — so there's no
      // stuck spinner AND the next message rebuilds context from the transcript instead of the mid-turn
      // response chain the abort invalidated (findings #2/#4). No new turn can start after this point.
      quiesceTurn();
      closeSaved = false;
      finishTurn((s) => ({
        closing: true,
        streaming: false,
        pending: null,
        // The card is put down with the chat: its note stays, so the reopened chat can say what was waiting once the close
        // is committed (sealNote).
        approvalNote: s.approvalNote,
        canContinue: false,
        providerSnapshot: null,
        turns: withLast(s.turns, (t) =>
          t.status === "streaming" || t.status === "awaiting" ? { ...t, status: "interrupted" } : t,
        ),
      }));
    },

    resume: () => {
      // Keep editing: the close did not happen, so nothing may later say this reply was waiting when it did. The card
      // it put down stays down, and its note goes with it, from the chat and from its file.
      closeSaved = false;
      noteOnDisk = new Set();
      set({ closing: false, approvalNote: null });
      persistCurrentSession();
    },
    whenQuiescent: () => whenOpsIdle(), // close SAVE awaits already-admitted undo/redo/restore (finding #2)

    load: async (projectId) => {
      const seq = ++loadSeq; // this activation's generation (distinguishes A->B->A)
      // Switching projects HARD-ABORTS any in-flight turn from the project we're
      // leaving (Copilot/Cursor-style): its exec is retired, so the stale runner
      // can't keep working and its late events/edits can't land here.
      supersede();
      awareness.reset();
      noteOnDisk = new Set();
      loadedNote = null;
      closeSaved = false;
      set({
        projectId,
        transcriptId: null,
        turns: [],
        session: null,
        pending: null,
        approvalNote: null,
        waitedNote: null,
        canContinue: false,
        streaming: false,
        closing: false,
        switching: false,
        rewind: null,
        restored: null,
        compacting: null,
        compactionNote: null,
        contextEstimate: null,
        contextMarks: null,
        error: null,
        providerSnapshot: null,
        // The chips are kept with the project's box (store/composer.ts): a project opened again has them back.
        pendingMentions: chatDraft(projectId).mentions,
      });
      const sess = await loadClientSession(projectId);
      if (loadSeq !== seq) return; // a newer switch superseded this load (even a same-id A->B->A, R6-3)
      const turns = mapRequests(sess.requests);
      // What a card was waiting for when the chat was last saved is shown only where approvalNote.ts shownNote proves it,
      // once the project's registry says whether another open copy holds it (noteHolders), and is never saved again from
      // here: only the chat that asked keeps it.
      loadedNote = sess.approvalNote ?? null;
      set({
        turns,
        transcriptId: sess.transcriptId ?? crypto.randomUUID(),
        session: localSession(turns, get().mode, sess.session),
        providerSnapshot: sess.providerSnapshot,
        restored: liveRestore(sess.restore, turns),
        contextEstimate: sess.estimate ?? null,
        contextMarks: sess.marks ?? null,
      });
      // Deferred a tick: attaching delivers anything that finished while this project was
      // closed, and that starts a turn — which must not run inside load().
      queueMicrotask(syncJobSink);
    },

    send: async (text, attachments = [], opts) => {
      const { projectId, streaming, closing, switching, pendingMentions } = get();
      // closing = admission fence (finding #2); switching = a chat is being put away or opened
      if (!projectId || streaming || closing || switching || !text.trim()) return;
      // The turn this message replaces (one waiting for the person's OK) ends here, before this one is added: nothing
      // will run for it any more, and the calls it never ran are answered as not run.
      const notRun = endReplacedTurn();
      const { turns } = get();
      const ed = useEditor.getState();
      const clientOwned = Boolean(ed.store) && ed.projectId === projectId;
      // The marks the person picked belong to the message they are writing. A message of the app's own (Continue, a
      // finished job's wake) is not that message: it goes without them and leaves them with the draft.
      const mentions = opts?.system ? [] : pendingMentions;
      const turn: Turn = {
        id: crypto.randomUUID(),
        userText: text,
        attachments,
        ...(mentions.length ? { mentions } : {}),
        ...(opts?.system ? { system: true as const } : {}),
        parts: [],
        status: "streaming",
        checkpoint: clientOwned ? (ed.timeline ?? null) : null,
        undone: false,
      };
      loadedNote = null;
      set((s) => ({
        turns: [...s.turns, turn],
        pending: null,
        // The person moved on: a card that was waiting is not, and a reopened chat's note has been read.
        approvalNote: null,
        waitedNote: null,
        ...(opts?.system ? {} : { pendingMentions: [] }),
        streaming: true,
        error: null,
        compactionNote: null,
        // A message the person sends moves the chat on: what a Restore Checkpoint hid is gone for good, and so is the way
        // back. The app's own turn about a finished job does not: Undo restore still brings the hidden turns back, this
        // turn after them (restoreOffer). "Continue" under a cut reply does, as the person's message: they pressed it
        // (leavesRestoreOpen). A question about going back closes either way: it was asked about the timeline as it stood
        // before this turn, which may change it.
        restored: leavesRestoreOpen(turn) ? s.restored : null,
        rewind: null,
      }));
      // Persist BEFORE any tool can run. `checkpoint` is the timeline as it stands
      // right now, and it is the only way to revert what this turn is about to do —
      // waiting until the turn ends means a Stop or a project switch destroys the
      // record while the edits it made are already on disk.
      persistCurrentSession();
      // Client-owned loop: run the turn locally (rounds of /inference + local
      // tools), reusing `apply` for the UI. Abandon any awaiting/paused prior turn
      // first (a new message sent before approving supersedes it). NOTE: streaming
      // is set TRUE synchronously above so a SECOND send during the host warm-up
      // below is rejected by the guard at the top of send() -- otherwise it would
      // slip through (streaming was previously only set inside runTurn) and orphan
      // THIS turn as an eternal "streaming" spinner (RF8).
      // The calls the replaced turn never ran owe the answer its transcript now holds, so the two say the same.
      carriedDebt = [
        ...carriedDebt,
        ...(currentRunner?.takeUnsentResults() ?? []).map((r) =>
          notRun.has(r.call_id) ? { ...r, result: notRunAnswer() } : r,
        ),
      ];
      supersede();
      const host = openToolHost(projectId);
      // Publish THIS turn's execution BEFORE awaiting the host warm-up, so a project
      // switch or a new message during the wait supersedes IT (retiring exec). If the
      // exec were created AFTER the await, a switch mid-warm-up would go unnoticed and
      // the turn would run against the abandoned project's still-bound host.
      const telemetry = new TurnTelemetry(turn.id, turnLabels(projectId));
      const exec = newExec(host, telemetry);
      // Stop, or a newer message, ends this turn while it is still being made ready: asked after every wait below, so
      // that such a turn sends nothing.
      const halted = () => exec.stopped || exec !== currentExec;
      // The wake for words learns which turn is live now: only its answers can be waited for.
      wakeBeginTurn(exec.wake, exec.token, opts?.system === true);
      // The turn's clock starts here, at the person's Send, so the warm-up below is part of what they waited.
      telemetry.start({
        trigger: opts?.system ? "system" : "user",
        mode: get().mode,
        effort: get().effort,
        attachments: attachments.length,
      });
      try {
        await host.ready;
      } catch (e) {
        // The tool host failed to build (bad fs / context). openToolHost evicts the
        // broken host so a retry rebuilds it (not a permanently-rejected `ready`);
        // here we finish THIS turn as errored instead of leaving it streaming
        // forever (RF8). Only the still-current turn owns the shared UI state.
        if (exec === currentExec) {
          captureError(e, { phase: "host" });
          noteTurnError("host_unavailable");
          const msg = describeTurnFailure(e).message;
          finishTurn(
            (s) => ({
              streaming: false,
              // Said once (art-daddy/backlog#844): in the turn's reply while the turn still runs, and in the strip above
              // the message box only when it does not (a Stop during the warm-up already ended it).
              error: s.turns.at(-1)?.status === "streaming" ? null : msg,
              turns: withLast(s.turns, (t) =>
                t.status === "streaming"
                  ? { ...t, status: "error", parts: [...t.parts, { kind: "error", error: msg }] }
                  : t,
              ),
            }),
            { outcome: "error", code: "host_unavailable" },
          );
        }
        return;
      }
      if (halted()) return;
      // Has something other than the agent changed the timeline since the model last saw it?
      // Decided here, right before the first round, and kept on the turn: every later round
      // rebuilds this message from the transcript and must show the model the same words.
      const startDoc = docReading(projectId);
      const timelineChanged = await awareness.atTurnStart(startDoc, () =>
        changedSinceLastTurn(turns, clientOwned ? ed.store : null),
      );
      if (halted()) return;
      // The model's first round used to be a read of the project (21 of 22 first turns in the field). The app
      // reads it now, with its own code and no model, and sends it with the message: once per look, so for the
      // first message of a conversation (or one whose history no longer holds a look) and for a message after
      // something else changed the timeline, where it replaces the changed-note. The app's own turns (a
      // finished job) go on without one. A failed read changes nothing: the model reads for itself, as before.
      // Files the person is still importing (UJ-088) are read on BOTH sides of the state read: the state block shows the library as of its own moment, and a file that
      // lands or starts around that moment must be in the block or in the note, never in neither.
      const importingBefore = opts?.system ? [] : importingFor(host.store());
      let stateBlock: string | null = null;
      // Where the state read began: it shows every outside edit made until then, and none after.
      let readAt: DocReading | null = null;
      if (
        !opts?.system &&
        canReadState(host) &&
        (timelineChanged || !turns.some((t) => !t.undone && showedProject(t)))
      ) {
        readAt = docReading(projectId);
        stateBlock = await readStateBlock(host, exec.work, exec.controller.signal);
        if (halted()) return;
        // Said with the turn's end, so a read that quietly failed shows in the field, not only a block that was sent.
        exec.telemetry.noteStateRead(stateBlock ? stateBlockForm(stateBlock) : "failed");
      }
      // A mention names a clip, never a frame range (art-daddy/backlog#1044): its frames are where the clip was when it was mentioned, and the person may have
      // moved, trimmed or deleted it before sending. So the mentions are read against the timeline as it is now and kept on the turn, like the state block: every
      // later round and every reload shows the model the same words. A read that fails leaves them as they were mentioned.
      let sentMentions = mentions;
      if (mentions.some((m) => m.kind === "clip" || m.kind === "gap")) {
        const projectStore = host.store();
        const timelineNow = projectStore
          ? await loadTimeline(projectStore).catch(() => null)
          : null;
        if (halted()) return;
        sentMentions = mentionsNow(mentions, timelineNow);
      }
      // The model is told which of them are still coming in, so it never says the library is empty while they do. Read ONCE more here, after the last await before
      // the first round is composed, and kept on the turn like the state block: every later round and every reload rebuilds this message from the turn and must show the same words.
      // The app's own turns (a finished job) are not the person's message and go without one.
      const importingNote = opts?.system
        ? null
        : importNote(mergeImporting(importingBefore, importingFor(host.store())));
      // And which files the person tried to attach or import since their last message did not come through, by name, so the agent never takes one already in the
      // library for "the clip I just attached" (art-daddy/backlog#1043). Taken once, by the person's message, and kept on the turn the same way.
      const missed = opts?.system ? [] : takeNotArrived(projectId);
      const notArrived = notArrivedNote(missed);
      const mentionsMoved = sentMentions !== mentions;
      if (timelineChanged || stateBlock || importingNote || notArrived || mentionsMoved) {
        set((s) => ({
          turns: s.turns.map((t) =>
            t.id === turn.id
              ? {
                  ...t,
                  ...(timelineChanged ? { timelineChanged: true } : {}),
                  ...(stateBlock ? { stateBlock } : {}),
                  ...(importingNote ? { importNote: importingNote } : {}),
                  ...(notArrived ? { notArrivedNote: notArrived } : {}),
                  ...(mentionsMoved ? { mentions: sentMentions } : {}),
                }
              : t,
          ),
        }));
        persistCurrentSession();
      }
      const base = { requests: buildRequests(forModel(turns)) as unknown[] };
      // A previous turn that was stopped mid-batch still owes the provider an output for
      // every call it issued; hand that debt to this turn or the request is refused. The
      // runner only knows about THIS session, so the transcript covers the crash case.
      const owed = carriedDebt;
      carriedDebt = [];
      const seen = new Set(owed.map((o) => o.call_id));
      const carried = [...owed, ...unansweredCalls(turns).filter((o) => !seen.has(o.call_id))];
      // The message goes now: what it tells the model counts as seen, until Stop finds it never got there.
      const unshow = awareness.shown(startDoc, stateBlock ? readAt : null);
      exec.takeBack = () => {
        unshow();
        noteNotArrived(projectId, missed);
      };
      currentRunner = new ClientTurnRunner(buildLoopDeps(base, exec));
      await runTurn(exec, () =>
        currentRunner!.start(
          composeModelText(text, attachments, sentMentions, {
            timelineChanged,
            stateBlock: stateBlock ?? undefined,
            importNote: importingNote ?? undefined,
            notArrivedNote: notArrived ?? undefined,
          }),
          carried,
        ),
      );
    },

    resumeForJobs: async (jobs) => {
      const { projectId, streaming, closing } = get();
      if (!projectId || streaming || closing || !jobs.length) return;
      await get().send(jobWakePrompt(jobs), [], { system: true });
    },

    continueReply: async () => {
      // Not while an Undo restore puts the timeline back, as approve: the press was for the reply the restore left last,
      // and the turns it brings back would come between that reply and the rest of it.
      if (undoRestoreWaits) return;
      // The same way in as a finished job's wake: a message of the app's own, so the chat shows a note, never these
      // words as the person's. It carries what earlier turns still owe, as every message does, and runs no call again.
      if (get().pending?.length || !turnToContinue(get().turns)) return;
      await get().send(CONTINUE_PROMPT, [], { system: true });
    },

    approve: async (callId) => {
      // An answer never waits behind a compaction: one that did could start paid work after a Stop meant to end it. None
      // can run while an approval waits (compactNow refuses); if one did, the approval stays up to be answered after. So
      // too while an Undo restore puts the timeline back (undoRestoreWaits).
      if (compactOp || undoRestoreWaits) return;
      const { projectId, pending, closing } = get();
      if (!projectId || !pending?.length || closing || !currentRunner || !currentExec) return;
      const id = callId ?? pending[0].call_id;
      const asked = pending.find((p) => p.call_id === id);
      if (!asked) return;
      const exec = currentExec;
      const runner = currentRunner;
      if (!takeUp(exec)) return;
      const noteBefore = get().approvalNote;
      // Only THIS call leaves the bar; the rest stay up until they are answered too.
      const rest = pending.filter((p) => p.call_id !== id);
      exec.telemetry.approvalDecided(id, "approved");
      set((s) => ({
        pending: rest,
        turns: rest.length ? s.turns : withLast(s.turns, (t) => ({ ...t, status: "streaming" })),
      }));
      rearm(exec);
      await runTurn(exec, async () => {
        // The call runs only once the chat's file no longer says it is waiting. When that cannot be saved, it does not run
        // and its card comes back, so the person can answer it again.
        if (!(await clearNote([id]))) {
          // Not when the call left the note another way since (it ran under Autopilot): its card does not come back.
          if (exec !== currentExec || exec.stopped || get().closing || !noteOnDisk.has(id)) return;
          set((s) => ({
            pending: [...(s.pending ?? []).filter((p) => p.call_id !== id), asked],
            turns: withLast(s.turns, (t) => ({ ...t, status: "awaiting" })),
            approvalNote: noteBefore
              ? withCallBack(s.approvalNote, noteBefore, id)
              : s.approvalNote,
            error: PUT_AWAY_FAILED,
          }));
          return;
        }
        if (exec.stopped || exec !== currentExec) return;
        await runner.approve(id);
      });
    },

    deny: async (reason = "user denied this tool call", callId) => {
      if (compactOp || undoRestoreWaits) return; // as approve: an answer never waits behind a compaction
      const { projectId, pending, closing } = get();
      if (!projectId || !pending?.length || closing || !currentRunner || !currentExec) return;
      const id = callId ?? pending[0].call_id;
      // Only a call whose card is up takes a Deny: one that is running already (its card went) cannot be refused.
      if (!pending.some((p) => p.call_id === id)) return;
      if (!takeUp(currentExec)) return;
      const rest = pending.filter((p) => p.call_id !== id);
      currentExec.telemetry.approvalDecided(id, "declined");
      // A refused call never runs, so what the note says of it stays true: it leaves with the next write, not before.
      set((s) => ({
        pending: rest,
        turns: rest.length ? s.turns : withLast(s.turns, (t) => ({ ...t, status: "streaming" })),
        approvalNote: s.approvalNote && withoutCalls(s.approvalNote, [id]),
      }));
      persistCurrentSession();
      rearm(currentExec);
      await runTurn(currentExec, () => currentRunner!.deny(reason, id));
    },

    undo: async (opts) => {
      // admission fence: no new op once close begins, and none over a running turn (it would be hidden while it runs)
      if (get().streaming || get().closing || get().switching) return;
      return trackOp(async () => {
        const { projectId, turns } = get();
        if (!projectId) return;
        const ed = useEditor.getState();
        if (!ed.store || ed.projectId !== projectId) return; // no client store -> nothing to undo
        let i = -1;
        for (let k = turns.length - 1; k >= 0; k--)
          if (!turns[k].undone) {
            i = k;
            break;
          }
        if (i < 0) return;
        if (!opts?.confirmed && changedOutsideChat(turns, "undo")) {
          set({ rewind: { action: "undo" } });
          return;
        }
        retireForRewind();
        const next = get().turns.map((t, k) => (k === i ? { ...t, undone: true } : t));
        const cp = next[i].checkpoint;
        if (cp) {
          // The agent's edits this takes back, read before the restore starts the history over.
          const takenBack = agentEditsOfCalls(ed.store.projectDir, toolCallIds([turns[i]]));
          if (!(await replaceTimeline(ed.store, cp))) return; // project closed mid-restore: leave chat state untouched
          noteChatUndo(takenBack);
          await ed.reload();
        }
        // Reset provider continuity so the next turn rebuilds context from the
        // (now shorter) transcript instead of the stale response chain.
        // What the assistant was told was not ready, in the turn that was undone, is not waited for any more.
        wakeDropChat(ed.store.projectDir, get().transcriptId ?? undefined);
        set((s) => ({
          turns: next,
          providerSnapshot: null,
          restored: null, // the turns a Restore Checkpoint hid no longer line up with this chat
          rewind: null,
          session: s.session ? { ...s.session, ...undoFlags(next) } : s.session,
        }));
        awareness.reset(); // the model's history changed with the timeline: compare, don't count
        const store = ed.store;
        await withProjectLock(store.projectDir, () => persistSession(store, chatSnapshot()));
      });
    },

    redo: async (opts) => {
      if (get().closing || get().switching) return; // admission fence
      return trackOp(async () => {
        const { projectId, turns } = get();
        if (!projectId) return;
        const ed = useEditor.getState();
        if (!ed.store || ed.projectId !== projectId) return; // no client store -> nothing to redo
        let i = -1;
        for (let k = turns.length - 1; k >= 0; k--) {
          if (turns[k].undone) i = k;
          else break;
        }
        if (i < 0) return;
        if (!opts?.confirmed && changedOutsideChat(turns, "redo")) {
          set({ rewind: { action: "redo" } });
          return;
        }
        const next = turns.map((t, k) => (k === i ? { ...t, undone: false } : t));
        const ta = next[i].timelineAfter;
        if (ta) {
          if (!(await replaceTimeline(ed.store, ta))) return; // project closed mid-restore: leave chat state untouched
          noteChatRedo(toolCallIds([turns[i]]));
          await ed.reload();
        }
        set((s) => ({
          turns: next,
          restored: null,
          rewind: null,
          session: s.session ? { ...s.session, ...undoFlags(next) } : s.session,
        }));
        awareness.reset();
        const store = ed.store;
        await withProjectLock(store.projectDir, () => persistSession(store, chatSnapshot()));
      });
    },

    // Copilot-style "Restore Checkpoint": roll the timeline back to BEFORE this
    // turn, mark it + every later turn undone (a suffix, matching the linear undo
    // model) so the view drops them, and hand the prompt back to the composer.
    // Resets provider continuity so the next message rebuilds from the shortened
    // transcript instead of a stale response chain.
    //
    // The chat may be an older one, or the project may have been edited since this chat last
    // touched it: a restore replaces the timeline, so it asks first (`rewind`) rather than
    // throwing that work away. What was on screen is kept with the chat until its next message,
    // so Undo restore can bring it back.
    restoreTo: async (turnId, opts) => {
      if (get().streaming || get().closing || get().switching) return null; // admission fence + no restore mid-stream
      return trackOp(async () => {
        const { projectId, turns } = get();
        if (!projectId) return null;
        const ed = useEditor.getState();
        if (!ed.store || ed.projectId !== projectId) return null; // no client store -> nothing to restore
        const i = turns.findIndex((t) => t.id === turnId);
        if (i < 0) return null;
        if (!opts?.confirmed && changedOutsideChat(turns, "restore")) {
          set({ rewind: { action: "restore", turnId } });
          return null;
        }
        retireForRewind();
        const next = get().turns.map((t, k) => (k >= i ? { ...t, undone: true } : t));
        const cp = turns[i].checkpoint;
        const before = cp ? (ed.timeline ?? null) : null; // what the restore replaces
        const hid = turns.filter((t, k) => k >= i && !t.undone).map((t) => t.id);
        // A restore that can still be undone stays undoable under this one: going back twice loses neither step.
        const last = get().restored;
        const prev = last && restoreOffer(last, turns) === last ? last : null;
        if (cp) {
          const takenBack = agentEditsOfCalls(
            ed.store.projectDir,
            toolCallIds(turns.filter((t, k) => k >= i && !t.undone)),
          );
          if (!(await replaceTimeline(ed.store, cp))) return null; // project closed mid-restore: leave chat state untouched
          noteChatUndo(takenBack);
          await ed.reload();
        }
        wakeDropChat(ed.store.projectDir, get().transcriptId ?? undefined); // the undone turns' waiting is over
        set((s) => ({
          turns: next,
          providerSnapshot: null,
          // Offered only when it can be undone whole: a timeline to bring back, if one was replaced.
          restored:
            hid.length && (!cp || before)
              ? { turnId, before, hid, ...(prev ? { prev } : {}) }
              : null,
          rewind: null,
          session: s.session ? { ...s.session, ...undoFlags(next) } : s.session,
        }));
        awareness.reset();
        const store = ed.store;
        await withProjectLock(store.projectDir, () => persistSession(store, chatSnapshot()));
        // A message of the app's own (a finished job's wake, "Continue") is never the person's to send again: its words
        // are the agent's, and a composer must not offer them as theirs.
        if (turns[i].system) return null;
        return { text: turns[i].userText, attachments: turns[i].attachments };
      });
    },

    undoRestore: async (opts) => {
      if (get().streaming || get().closing || get().switching) return false;
      // A call of the last turn that did not stop when asked (Stop ended the turn, the call still runs) may still change
      // the timeline this is about to put back: the way back waits until it has ended, as "Compact now" does.
      if (currentExec?.inflight) return false;
      return trackOp(async () => {
        const { projectId, turns, restored } = get();
        // The last restore, or the first turn an older build's Undo hid at the end (see restoreOffer).
        const offer = restoreOffer(restored, turns);
        if (!projectId || !offer) return false;
        const ed = useEditor.getState();
        if (!ed.store || ed.projectId !== projectId) return false;
        if (!opts?.confirmed && changedOutsideChat(turns, "undo_restore")) {
          set({ rewind: { action: "undo_restore" } });
          return false;
        }
        const hid = new Set(offer.hid);
        if (offer.before) {
          undoRestoreWaits++; // the app's turn after the hidden ones is held until this is written (see approve)
          try {
            if (!(await replaceTimeline(ed.store, offer.before))) return false; // project closed mid-restore
            noteChatRedo(toolCallIds(turns.filter((t) => hid.has(t.id))));
            await ed.reload();
          } finally {
            undoRestoreWaits--;
          }
        }
        // Worked out from the chat as it is now, not from the copy read before the wait: only the hidden turns change,
        // so whatever else came meanwhile (a message sent, a summary undone) stays.
        set((s) => {
          const next = s.turns.map((t) => (hid.has(t.id) ? { ...t, undone: false } : t));
          return {
            turns: next,
            providerSnapshot: null,
            // The restore this one was made on top of is the next to undo; a message sent meanwhile already ended it.
            restored:
              s.restored !== restored
                ? s.restored
                : offer === restored
                  ? (offer.prev ?? null)
                  : null,
            rewind: null,
            session: s.session ? { ...s.session, ...undoFlags(next) } : s.session,
          };
        });
        awareness.reset();
        const store = ed.store;
        await withProjectLock(store.projectDir, () => persistSession(store, chatSnapshot()));
        return true;
      });
    },

    cancelRewind: () => set({ rewind: null }),

    confirmRewind: async () => {
      const prompt = get().rewind;
      if (!prompt) return null;
      set({ rewind: null });
      switch (prompt.action) {
        case "restore":
          return prompt.turnId ? get().restoreTo(prompt.turnId, { confirmed: true }) : null;
        case "undo":
          await get().undo({ confirmed: true });
          return null;
        case "redo":
          await get().redo({ confirmed: true });
          return null;
        case "undo_restore":
          await get().undoRestore({ confirmed: true });
          return null;
        default:
          return null;
      }
    },

    // ── Chats of a project ──────────────────────────────────────────────────
    // One chat is open (internals/transcript.json); the rest are put away, a file each
    // (transcriptFile.ts). The order is what keeps a conversation from being lost: the chat on
    // screen reaches disk BEFORE anything replaces it, and a put-away copy goes only AFTER the open
    // file holds that chat. `switching` holds sends and rewinds off for the moment it takes.
    newChat: async () => {
      const { projectId, streaming, pending, closing, switching, turns } = get();
      if (!projectId || streaming || pending?.length || closing || switching) return false;
      // An undo, redo, restore or delete is mid-way: it captured this chat's turns when it began and
      // would write them back after the swap, into the chat that replaced it.
      if (inflightOps > 0) return false;
      if (turns.length === 0) return false; // an empty chat is already a new one
      const ed = useEditor.getState();
      if (!ed.store || ed.projectId !== projectId) return false;
      const store = ed.store;
      const seq = loadSeq;
      set({ switching: true });
      return trackOp(async () => {
        try {
          if (!(await putAway(store))) {
            set({ error: PUT_AWAY_FAILED }); // nothing was cleared
            return false;
          }
          // The project moved on (a load) or is closing while it was written: the chat stays as it is.
          if (loadSeq !== seq || get().closing) return false;
          // The chat that was put away is not woken for what it was waiting for.
          wakeDropChat(store.projectDir, get().transcriptId ?? undefined);
          supersede();
          carriedDebt = []; // owed to the provider chain of the chat that was put away
          awareness.reset();
          loadedNote = null;
          set({
            transcriptId: crypto.randomUUID(),
            turns: [],
            session: localSession([], get().mode),
            providerSnapshot: null,
            pending: null,
            approvalNote: null,
            waitedNote: null,
            canContinue: false,
            canRetry: false,
            error: null,
            restored: null,
            rewind: null,
            compactionNote: null,
            contextEstimate: null,
            contextMarks: null,
          });
          // If this write fails the open file still holds the put-away chat, so nothing is lost.
          await persistSessionNow(store, chatSnapshot());
          return true;
        } catch (e) {
          captureError(e, { phase: "chat.new" });
          return false;
        } finally {
          set({ switching: false });
          queueMicrotask(syncJobSink); // a job that landed meanwhile can be delivered now
        }
      });
    },

    listChats: async () => {
      const { projectId, transcriptId } = get();
      const ed = useEditor.getState();
      if (!projectId || !ed.store || ed.projectId !== projectId) return [];
      return listArchivedSessions(ed.store, transcriptId);
    },

    openChat: async (id) => {
      const { projectId, streaming, pending, closing, switching, transcriptId } = get();
      if (!projectId || streaming || pending?.length || closing || switching) return false;
      if (inflightOps > 0) return false; // see newChat: an admitted rewind or delete must finish first
      if (!isChatId(id) || id === transcriptId) return false;
      const ed = useEditor.getState();
      if (!ed.store || ed.projectId !== projectId) return false;
      const store = ed.store;
      const seq = loadSeq;
      set({ switching: true });
      return trackOp(async () => {
        try {
          // Read the chat to open FIRST: if it does not read, nothing is touched.
          const target = await readArchivedSession(store, id);
          if (!target) {
            set({ error: OPEN_CHAT_FAILED });
            return false;
          }
          // ...then put the chat on screen away. An empty one is simply dropped.
          const hadTurns = get().turns.length > 0;
          const parkedAs = hadTurns ? await putAway(store) : null;
          if (hadTurns && !parkedAs) {
            set({ error: PUT_AWAY_FAILED });
            return false;
          }
          if (loadSeq !== seq || get().closing) return false;
          const turns = mapRequests(target.requests);
          wakeDropChat(store.projectDir, get().transcriptId ?? undefined);
          supersede();
          carriedDebt = [];
          awareness.reset();
          loadedNote = null;
          // What is typed and not sent stays with the chat it was typed in, and the chat opened has its own back
          // (store/composer.ts). The box of a chat that was dropped goes with the person.
          const pendingMentions = switchChatDraft(projectId, parkedAs, id);
          set({
            transcriptId: id,
            turns,
            session: localSession(turns, get().mode, target.session),
            providerSnapshot: null, // rebuilt from the transcript, like after any restore
            pending: null,
            canContinue: false,
            canRetry: false,
            error: null,
            restored: liveRestore(target.restore, turns),
            rewind: null,
            compactionNote: null,
            contextEstimate: target.estimate ?? null,
            contextMarks: target.marks ?? null,
            // A put-away chat keeps no note of a card (archiveSession drops it): its turn says only that it was cut short.
            approvalNote: null,
            waitedNote: null,
            pendingMentions,
          });
          // The put-away copy goes only once the open file holds the chat: a crash between the two
          // leaves it in both places, never in neither.
          if (await persistSessionNow(store, chatSnapshot()))
            await deleteArchivedSession(store, id);
          return true;
        } catch (e) {
          captureError(e, { phase: "chat.open" });
          return false;
        } finally {
          set({ switching: false });
          queueMicrotask(syncJobSink);
        }
      });
    },

    deleteChat: async (id) => {
      const { projectId, transcriptId, closing, switching } = get();
      if (!projectId || closing || switching || !isChatId(id) || id === transcriptId) return false;
      const ed = useEditor.getState();
      if (!ed.store || ed.projectId !== projectId) return false;
      const store = ed.store;
      return trackOp(async () => {
        try {
          const gone = await deleteArchivedSession(store, id);
          if (gone) dropChatDraft(projectId, id); // what was typed in it goes with it
          return gone;
        } catch (e) {
          captureError(e, { phase: "chat.delete" });
          return false;
        }
      });
    },

    stop: async () => {
      // A retry Auto is waiting to send goes with the turn: nothing more is sent (art-daddy/backlog#899).
      // Its count stays with the turn (only a round that answers starts it again): a Try again after Stop buys no 4th.
      cancelAutoRetry();
      // Stop stops everything: a compaction asked for by hand, and the turn, running or waiting for an answer.
      const op = compactOp;
      op?.controller.abort();
      // A turn shown as running has no runner until its first request is made ready (send): Stop ends it all the same.
      if (!currentExec || (!currentRunner && !get().streaming)) return;
      // Only the compaction was running (the turn before it had ended): the chat is left exactly as it was, with its
      // Continue or Try again still on offer.
      if (op && !get().pending?.length && !currentExec.inflight) return;
      currentExec.stopped = true; // end the auto loop at the next gate (a client tool finishes first)
      currentExec.controller.abort(); // cancel the in-flight /inference or server tool NOW
      // Reflect the stop immediately — don't wait for the aborted fetch to unwind.
      // Reset provider continuity: a mid-turn abort leaves the response chain
      // (Azure previous_response_id) expecting tool outputs, so the NEXT message
      // must rebuild context from the transcript instead of resuming a broken
      // chain (otherwise the model restarts and loses the conversation).
      // A message that never reached the model leaves it nothing but the chat's record: the words are left out of what
      // it reads next (forModel), what the app read for it is dropped, and what it counted as told is told again.
      const status = get().turns.at(-1)?.status;
      const unsent = currentExec.unsent && (status === "streaming" || status === "awaiting");
      if (unsent) {
        currentExec.takeBack?.();
        currentExec.takeBack = null;
      }
      finishTurn(
        (s) => ({
          streaming: false,
          pending: null,
          canContinue: false,
          canRetry: false,
          providerSnapshot: null,
          turns: withLast(s.turns, (t) => {
            if (t.status !== "streaming" && t.status !== "awaiting") return t;
            if (!unsent) return { ...t, status: "done" };
            const {
              stateBlock: _s,
              timelineChanged: _t,
              importNote: _i,
              notArrivedNote: _n,
              ...kept
            } = t;
            return { ...kept, status: "done", unsent: true };
          }),
        }),
        { outcome: "stopped" },
      );
    },

    continueRun: async () => {
      if (undoRestoreWaits) return; // as approve
      const { projectId, streaming, closing, switching } = get();
      if (!projectId || streaming || closing || switching || !currentRunner || !currentExec) return;
      if (!takeUp(currentExec)) return;
      currentExec.telemetry.resumed();
      set((s) => ({
        canContinue: false,
        turns: withLast(s.turns, (t) => ({ ...t, status: "streaming" })),
      }));
      rearm(currentExec);
      await runTurn(currentExec, () => currentRunner!.continueRun());
    },

    retry: async () => {
      if (undoRestoreWaits) return; // as approve
      const { projectId, streaming, closing, switching, canRetry } = get();
      if (!projectId || streaming || closing || switching || !canRetry) return;
      if (!currentRunner || !currentExec) return;
      if (!currentRunner.canRetry) return;
      if (!takeUp(currentExec)) return;
      await sendRoundAgain(currentExec, projectId);
    },

    compactNow: async (focus) => {
      const s = get();
      if (!s.projectId || s.closing || s.switching || s.compacting || compactOp) return false;
      // An approval waits for the person: the chat is not idle, and a compaction must never run over it (an answer
      // given meanwhile could start paid work that a Stop meant to end). The dialog says so (ChatView).
      if (s.pending?.length) return false;
      // A server that is sent the chat as it is (an older one) has nothing a summary could replace: it is never asked
      // for one, and the person is told so plainly.
      if (olderServer()) {
        set({ compactionNote: COMPACT_UNAVAILABLE });
        return false;
      }
      const wanted = focus?.trim() ? focus.trim() : undefined;
      // A turn is running: it compacts before its next step, inside the turn, where Stop already reaches it.
      if (s.streaming) {
        if (!currentExec || currentExec.stopped) return false;
        currentExec.compaction.request = {
          trigger: "manual",
          ...(wanted ? { focus: wanted } : {}),
        };
        return true;
      }
      return (await compactIdle("manual", wanted, workNow()))?.kind === "compacted";
    },

    undoCompaction: async () => {
      const { projectId, streaming, closing, switching, turns } = get();
      if (!projectId || streaming || closing || switching || compactOp) return false;
      const target = undoableCompaction(turns);
      if (!target) return false;
      return trackOp(async () => {
        // Only the boundary goes: the chat, the project and what the summary cost stay as they are.
        let undone = false;
        set((s) => {
          const latest = undoableCompaction(s.turns);
          if (latest?.id !== target.id) return s;
          undone = true;
          return {
            turns: s.turns.map((t) => ({
              ...t,
              parts: t.parts.map((p) =>
                p.kind === "compaction" && p.id === target.id ? { ...p, undone: true } : p,
              ),
            })),
            compactionNote: null,
            session: s.session ? sessionAfterUndo(s.session, target.before_tokens) : s.session,
          };
        });
        if (undone) persistCurrentSession();
        return undone;
      });
    },

    compactAndRetry: async () => {
      const { projectId, streaming, closing, switching, canRetry, compacting, pending } = get();
      if (!projectId || streaming || closing || switching || !canRetry || compacting || compactOp)
        return;
      if (pending?.length || !currentRunner?.canRetry || !currentExec) return;
      // "Compact and retry" on a server known not to take a compaction: never asked, and told plainly (the card offers
      // only a new chat there; this is for any other way in).
      if (olderServer()) {
        set({ compactionNote: COMPACT_UNAVAILABLE });
        return;
      }
      // The compaction first, on the idle chat, as "Compact now" makes it (Stop ends it). The round that was refused goes
      // out again only once the chat is smaller: a compaction that was refused, found nothing or failed leaves the chat
      // as it was, which the round's refusal stands for, so nothing is sent and the card stays, its note beside it. It is
      // paid for too, so whose round it is comes first; `retry` asks again for whoever signed in while it was made.
      if (!takeUp(currentExec)) return;
      const outcome = await compactIdle("retry", undefined, currentExec.work);
      if (outcome?.kind === "compacted") {
        // A fresh go at the round, on the smaller chat: it may compact by itself again if it must.
        const exec = currentExec;
        if (exec) exec.compaction = { request: null, autoOff: false };
        await get().retry();
        return;
      }
      // Refused as too large, or nothing to compact: the same would happen again, so the card offers only a new chat.
      if (outcome?.kind === "too_large" || outcome?.kind === "nothing") {
        set((s) => ({
          turns: withLast(s.turns, (t) => ({
            ...t,
            parts: t.parts.map((p) => (isTooLongPart(p) ? { ...p, compactable: false } : p)),
          })),
        }));
        persistCurrentSession();
      }
    },

    refreshState: async () => {
      const { projectId } = get();
      if (!projectId) return;
      set((s) => ({ session: localSession(s.turns, s.mode, s.session) }));
    },

    // Opt-in diagnostic feedback (thumbs up/down or "report a problem"): bundle
    // the transcript + live timeline + project manifests (no media) and upload
    // it keyed by transcript_id. Best-effort — returns whether it was stored.
    sendFeedback: async (kind, opts = {}) => {
      const { projectId, transcriptId, turns } = get();
      if (!projectId) return false;
      const ed = useEditor.getState();
      const store = ed.store && ed.projectId === projectId ? ed.store : null;
      const work = workNow();
      const bundle = await buildFeedbackBundle(store, buildRequests(turns), ed.timeline ?? null);
      return submitFeedback(
        {
          kind,
          transcript_id: transcriptId ?? undefined,
          project_id: projectId,
          note: opts.note,
          request_id: opts.requestId,
          bundle,
          context: buildReportContext({ model: get().model }),
        },
        work,
      );
    },
  };
};

// ---- Per-project instance registry + active-project view (see editor.ts) ----
// One chat store instance per open project. Each instance owns its own set/get (and
// its own turn runner + loadSeq), so an undo/redo/restore whose awaits span a project
// switch lands on the project it STARTED in -- never the now-active one. That is the
// cross-project chat corruption this refactor closes structurally: the stale op's
// set() reaches its own (now-background) instance, not the foreground project. A
// stable switchboard mirrors the active instance so the UI tracks the frontmost
// project; with none bound (unit tests) it is a standalone store = the old singleton.
const chatStores = new Map<string, StoreApi<ChatState>>();

/** The chips beside a project's box live here, where a turn sends them, and are kept with the box's words and files in
 *  store/composer.ts, so a box made again (and the chat they were added in, opened again) has them back. A project's
 *  instance mirrors each change of its own chips; one that leaves its project (deactivate) or loads another leaves
 *  that project's box as it is. */
function keepChipsWithBox(store: StoreApi<ChatState>): StoreApi<ChatState> {
  store.subscribe((s, prev) => {
    const { projectId, pendingMentions } = s;
    if (pendingMentions === prev.pendingMentions || !projectId || projectId !== prev.projectId)
      return;
    editChatDraft(projectId, (d) => ({ ...d, mentions: pendingMentions }));
  });
  return store;
}

/** Get (or lazily create) the chat store instance bound to `projectId`. */
export function getChatStore(projectId: string): StoreApi<ChatState> {
  let s = chatStores.get(projectId);
  if (!s) {
    s = keepChipsWithBox(createStore<ChatState>(chatCreator));
    chatStores.set(projectId, s);
  }
  return s;
}

/** Drop a project's chat store instance: retire its turn (stops any in-flight
 *  paid calls + tools) and remove it from the registry. */
export function disposeChatStore(projectId: string): void {
  discardFirstPrompt(projectId);
  const s = chatStores.get(projectId);
  if (!s) return;
  s.getState().deactivate();
  chatStores.delete(projectId);
}

/** Is `origin` the CURRENT chat execution for `projectId`? The document's mutation-gate origin fence
 *  uses this: a commit carrying a superseded/retired execution's origin is rejected. Matches BOTH the
 *  transcript id (chatSessionId) and the live execution token; an unknown project (no chat instance)
 *  is not current. Manual editor edits carry no origin, so they are never subject to this check. */
export function isChatExecutionCurrent(projectId: string, origin: MutationOrigin): boolean {
  const s = chatStores.get(projectId)?.getState();
  if (!s) return false;
  return origin.chatSessionId === s.transcriptId && origin.executionId === s.execToken;
}

// ---- The active-project pointer ("frontmost document") — see editor.ts -------
// Holds ONLY the active project id; the UI resolves the ACTUAL chat instance from the
// registry (getChatStore) and reads it directly, so there is no writable state mirror.
// The tiny id store makes the resolution reactive; with no project active (unit tests)
// reads fall back to a standalone empty store.
const activeChatId = createStore<{ id: string | null }>(() => ({ id: null }));
const defaultChatStore = keepChipsWithBox(createStore<ChatState>(chatCreator));

function activeChatStore(): StoreApi<ChatState> {
  const id = activeChatId.getState().id;
  return id ? getChatStore(id) : defaultChatStore;
}

/** Point the UI at project `id`'s chat instance (or clear it). */
function setActiveChat(id: string | null): void {
  activeChatId.setState({ id });
}

interface ChatHook {
  (): ChatState;
  <T>(selector: (s: ChatState) => T): T;
  getState: () => ChatState;
  setState: StoreApi<ChatState>["setState"];
}
function chatHookImpl<T>(selector?: (s: ChatState) => T): T | ChatState {
  const id = useStore(activeChatId, (s) => s.id);
  return useStore(
    id ? getChatStore(id) : defaultChatStore,
    (selector ?? ((s: ChatState) => s)) as (s: ChatState) => T,
  );
}
/** The active-project chat view: `useChat(sel)` subscribes reactively;
 *  `useChat.getState()/.setState()` read/write the ACTUAL active instance (not a mirror). */
export const useChat = Object.assign(chatHookImpl, {
  getState: (): ChatState => activeChatStore().getState(),
  setState: ((...args: Parameters<StoreApi<ChatState>["setState"]>) =>
    (activeChatStore().setState as (...a: Parameters<StoreApi<ChatState>["setState"]>) => void)(
      ...args,
    )) as StoreApi<ChatState>["setState"],
}) as unknown as ChatHook;

/** Make `projectId` the active project: point the view at its instance and load its
 *  client-owned session (transcript + provider snapshot). */
export function activateChatProject(projectId: string): Promise<void> {
  setActiveChat(projectId);
  return getChatStore(projectId).getState().load(projectId);
}

/** Leave `projectId`: clear the active-project pointer and dispose its instance
 *  (retiring any in-flight turn so it can't keep running paid calls + tools). */
export function deactivateChatProject(projectId: string | null): void {
  setActiveChat(null);
  if (projectId) disposeChatStore(projectId);
}

/** Stop project `projectId`'s transcript producers (retire the in-flight turn) WITHOUT resetting its
 *  chat state — the close SAVE phase calls this BEFORE {@link saveProjectSessionNow} so the final
 *  snapshot is written with no turn still able to enqueue a newer/older one (finding #1). No-op if the
 *  project has no live chat instance. */
export function quiesceChatProject(projectId: string): void {
  chatStores.get(projectId)?.getState().quiesce();
}

/** Lower project `projectId`'s admission fence (return to editing after a CANCELLED close) so chat
 *  mutations are admitted again. Called from the document's cancelClose. No-op if there's no instance. */
export function resumeChatProject(projectId: string): void {
  chatStores.get(projectId)?.getState().resume();
}

/** Tell project `projectId`'s chat, as the project opens, whether another open copy of it (another window or computer)
 *  holds it (project/documentRegistry.ts reads the project's lock). While one does, a reopened turn does not say what its
 *  card was waiting for even where its note is sealed (approvalNote.ts shownNote): the lock is never what proves it. */
export function noteChatProjectHolders(projectId: string, heldElsewhere: boolean): void {
  chatStores.get(projectId)?.getState().noteHolders(heldElsewhere);
}

/** Seal the note of the card project `projectId`'s close put down, once that close is committed (project/documentRegistry.ts
 *  dispose, before the project's lock is let go): its turn was retired with the close, so the calls the note lists did not
 *  run and never can, and the reopened turn may say so. Only after the close's own save of the chat was confirmed; true
 *  once the sealed note is on disk, false when there is nothing to seal or it could not be saved (the reopened turn then
 *  says only that it was cut short). */
export function sealChatProject(projectId: string): Promise<boolean> {
  return chatStores.get(projectId)?.getState().sealNote() ?? Promise.resolve(false);
}

/** Resolve once project `projectId`'s already-admitted non-turn ops (undo/redo/restore) have completed.
 *  The document close SAVE awaits this AFTER the fence is raised, so an in-flight op lands IN FULL
 *  before the final transcript snapshot (finding #2). Immediate when there's no instance / nothing in
 *  flight. */
export function whenChatQuiescent(projectId: string): Promise<void> {
  return chatStores.get(projectId)?.getState().whenQuiescent() ?? Promise.resolve();
}

/** Persist project `projectId`'s chat transcript NOW through the ordered, failure-reporting queue and
 *  report success — the document close SAVE phase uses this so a transcript write failure is SURFACED,
 *  not swallowed. Reads the CURRENT chat state (a retry re-persists the latest). Callers MUST
 *  {@link quiesceChatProject} first so no producer can enqueue a snapshot after this one. Returns true
 *  when there is no chat instance. An owned chat without its matching editor store is not saved. */
export async function saveProjectSessionNow(projectId: string): Promise<boolean> {
  const s = chatStores.get(projectId)?.getState();
  const ed = useEditor.getState();
  if (!s) return true;
  if (!ed.store || ed.projectId !== projectId) return false;
  return s.saveForClose();
}
