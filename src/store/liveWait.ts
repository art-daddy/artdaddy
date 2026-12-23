// What a running turn is waiting on right now, for the status line in the chat.
//
// Transient on purpose: none of it is saved with the conversation, and it describes the live turn
// only. The chat store feeds it at the three places a wait begins and ends (a model round, a tool
// call, an approval), a tool that waits for speech says so itself (trackSpeechWait), and a running
// call says how far it is through its tool context (tools/host.ts); the status line and the call's
// row in the chat read it and work out the words (components/waitStatus.ts).
import { create } from "zustand";

/** Where a model round is: building its request, sent and waiting for the first word, or writing. */
export type RoundPhase = "preparing" | "waiting" | "writing";

/** Why a sent round has not started answering when the model is not what it waits on: the connection is being re-made,
 *  or the server is still finishing the person's last request. (A server that is waking is not a note: the status line
 *  draws that conclusion itself, from the request's age and the server's silence, components/waitStatus.ts.) */
export type RoundNote = "reconnecting" | "busy";

export interface LiveRound {
  phase: RoundPhase;
  startedAt: number;
  note?: RoundNote;
}

/** The live round's request, apart from the round itself: when it went out and whether the server has begun to answer it.
 *  A model that is thinking and a server that has not answered look the same from the round's phase; this tells them apart. */
export interface LiveRequest {
  sentAt: number;
  answered: boolean;
}

/** How far a running tool call says it is, in its own unit: `done` of `total` frames (a look) or files (a folder
 *  import). Only the call itself says it (tools/context.ts `progress`); a tool that says nothing has none. `work` is
 *  a count that only grows while the call works inside one of them (the bytes an import has hashed): one film can
 *  take longer to hash than an outside agent waits, and its count of files does not move meanwhile (backlog#747). */
export interface CallProgress {
  done: number;
  total: number;
  unit: "frames" | "files";
  work?: number;
}

export interface LiveCall {
  id: string;
  name: string;
  startedAt: number;
  progress?: CallProgress;
}

/** A tool call that is waiting for speech to be transcribed, or for the speech model to download. */
export interface SpeechWait {
  id: number;
  tool: string;
}

/** Auto is trying a failed round again by itself (art-daddy/backlog#899): retry `attempt` of `of`, since `since` (the
 *  start of the wait before it). */
export interface LiveRetry {
  attempt: number;
  of: number;
  since: number;
}

interface LiveWaitState {
  round: LiveRound | null;
  /** The live round's request while it is out, else null. */
  request: LiveRequest | null;
  /** Tool calls running now, in the order they began (an array: call ids are not ours to trust as keys). */
  calls: LiveCall[];
  /** Tools waiting on speech right now; a tool in here is waiting on transcription, not working. */
  speechWaits: SpeechWait[];
  /** When the turn began waiting for the person's answer to an approval, else null. */
  approvalSince: number | null;
  /** Auto's retry of a failed round, from the wait before it until the round answers, else null. */
  retry: LiveRetry | null;
  roundStarted: (now?: number) => void;
  roundSent: () => void;
  /** The request's body is going out on the streaming route, the one route that can tell a server that has not answered from a model that is thinking. */
  requestSent: (now?: number) => void;
  /** The server's answer to the live request began (its head arrived). */
  roundAnswered: () => void;
  roundWriting: () => void;
  /** The request itself is waiting (or has stopped waiting: null). Ignored when no round is live. */
  roundNoted: (note: RoundNote | null) => void;
  roundEnded: () => void;
  callStarted: (id: string, name: string, now?: number) => void;
  /** The running call `id` says how far it is. Ignored for a call that is not running: one that ended (a tool that
   *  went on after its answer, or after Stop), one of another turn, or one the chat never showed (an outside agent's). */
  callProgress: (id: string, progress: CallProgress) => void;
  callEnded: (id: string) => void;
  speechWaitStarted: (id: number, tool: string) => void;
  speechWaitEnded: (id: number) => void;
  approvalAsked: (now?: number) => void;
  /** Auto is waiting to try a failed round again, or has sent it and it has not answered yet. */
  retrying: (retry: LiveRetry) => void;
  /** The retried round answered. */
  retryEnded: () => void;
  /** The turn stopped to ask the person (an approval, or the continue cap): nothing is running. */
  pausedForInput: () => void;
  /** The turn is over, or retired. */
  clear: () => void;
}

const empty = (): Pick<
  LiveWaitState,
  "round" | "request" | "calls" | "speechWaits" | "approvalSince" | "retry"
> => ({
  round: null,
  request: null,
  calls: [],
  speechWaits: [],
  approvalSince: null,
  retry: null,
});

export const useLiveWait = create<LiveWaitState>((set) => ({
  ...empty(),
  roundStarted: (now = Date.now()) =>
    set({ round: { phase: "preparing", startedAt: now }, request: null, approvalSince: null }),
  roundSent: () =>
    set((s) => (s.round?.phase === "preparing" ? { round: { ...s.round, phase: "waiting" } } : s)),
  /** The request's body is going out on the streaming route (the only route that can tell a waking server from a thinking model). */
  requestSent: (now = Date.now()) =>
    set((s) => (s.round && !s.request ? { request: { sentAt: now, answered: false } } : s)),
  roundAnswered: () =>
    set((s) =>
      s.request && !s.request.answered ? { request: { ...s.request, answered: true } } : s,
    ),
  roundWriting: () =>
    set((s) =>
      s.round && s.round.phase !== "writing"
        ? { round: { phase: "writing", startedAt: s.round.startedAt } } // words are arriving: nothing is being re-made
        : s,
    ),
  roundNoted: (note) =>
    set((s) => {
      if (!s.round || (s.round.note ?? null) === note) return s;
      const round: LiveRound = { phase: s.round.phase, startedAt: s.round.startedAt };
      if (note) round.note = note;
      return { round };
    }),
  roundEnded: () => set((s) => (s.round ? { round: null, request: null } : s)),
  callStarted: (id, name, now = Date.now()) =>
    set((s) => ({
      calls: [...s.calls.filter((c) => c.id !== id), { id, name, startedAt: now }],
      approvalSince: null,
    })),
  callProgress: (id, progress) =>
    set((s) => {
      const done = Math.floor(progress.done);
      const total = Math.floor(progress.total);
      if (!(Number.isFinite(total) && total > 0 && done >= 0 && done <= total)) return s;
      const call = s.calls.find((c) => c.id === id);
      if (
        !call ||
        (call.progress?.done === done &&
          call.progress.total === total &&
          call.progress.unit === progress.unit)
      )
        return s;
      return {
        calls: s.calls.map((c) =>
          c === call ? { ...c, progress: { done, total, unit: progress.unit } } : c,
        ),
      };
    }),
  callEnded: (id) =>
    set((s) =>
      s.calls.some((c) => c.id === id) ? { calls: s.calls.filter((c) => c.id !== id) } : s,
    ),
  speechWaitStarted: (id, tool) =>
    set((s) => ({ speechWaits: [...s.speechWaits.filter((w) => w.id !== id), { id, tool }] })),
  speechWaitEnded: (id) =>
    set((s) =>
      s.speechWaits.some((w) => w.id === id)
        ? { speechWaits: s.speechWaits.filter((w) => w.id !== id) }
        : s,
    ),
  approvalAsked: (now = Date.now()) => set({ approvalSince: now }),
  retrying: (retry) => set({ retry: { ...retry } }),
  retryEnded: () => set((s) => (s.retry ? { retry: null } : s)),
  pausedForInput: () => set({ round: null, request: null, calls: [], retry: null }),
  clear: () => set(empty()),
}));

let lastSpeechWait = 0;

/** Marks `tool` as waiting on speech for as long as `wait` is pending, so the chat says
 *  "Transcribing the audio" rather than what the tool usually does. Hands `wait` back as it came.
 *  Each wait ends only itself: a wait cleared with its turn cannot end a later one. */
export function trackSpeechWait<T>(tool: string, wait: Promise<T>): Promise<T> {
  const id = ++lastSpeechWait;
  useLiveWait.getState().speechWaitStarted(id, tool);
  const end = (): void => useLiveWait.getState().speechWaitEnded(id);
  wait.then(end, end);
  return wait;
}

/** Tests only: back to nothing running. */
export function resetLiveWait(): void {
  useLiveWait.getState().clear();
}
