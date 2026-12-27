// What the chat says a running turn is waiting on, and for how long. Pure: the live record in, words out.
//
// The old line said "working…" whatever was happening, so a person could not tell a model that was
// thinking from a transcription that had stalled from a turn that wanted their OK. This names the wait,
// shows how long it has lasted once that is worth showing, and after half a minute says the one thing
// that matters then: it is still going, and Stop is there. The row of a running tool call says the same
// of that call, beside its own words: how long it has run, and how far it says it is (`rowClock`).
import type { LiveCall, LiveRequest, LiveRetry, LiveRound } from "../store/liveWait";
import { modelDownloadNote } from "../store/modelDownload";
import { runningPhrase } from "./toolSummary";

/** A wait shorter than this needs no clock: it would only flicker. */
export const SHOW_ELAPSED_AFTER_S = 3;
/** From here on the line says it is still going and that Stop is available. */
export const SLOW_AFTER_S = 30;
/** The clock stops here, at 99:59:59: a wait past it is a wrong clock, not a time. */
export const CLOCK_MAX_S = 359_999;

/** What a tool that is waiting for speech says it is doing, whatever it is usually called. */
export const TRANSCRIBING_LABEL = "Transcribing the audio";
export const DOWNLOADING_MODEL_LABEL = "Downloading the speech model (one time)";
/** The same, when the download is a second model file (another one is already on this PC). */
export const DOWNLOADING_ANOTHER_MODEL_LABEL = "Downloading another speech model";

export type WaitKind = "approval" | "tool" | "model";

export interface WaitStatus {
  kind: WaitKind;
  /** What is being waited on, without a closing ellipsis. */
  label: string;
  /** When this wait began (ms). */
  since: number;
  elapsedS: number;
  showElapsed: boolean;
  slow: boolean;
  /** One sentence for a slow wait; null while it is not slow, and always for an approval (the
   *  turn is waiting on the person, not the other way round). A wait that needs explaining from
   *  the first second (the speech model's one-time download, a request waiting for the last
   *  one to finish) says so at once. */
  hint: string | null;
}

export interface WaitInput {
  round: LiveRound | null;
  /** The live round's request: when it went out and whether the server has begun to answer it. */
  request?: LiveRequest | null;
  /** How long the server has been quiet toward this app (api/serverContact.ts), null when it has not answered in this run. */
  serverQuietMs?: number | null;
  calls: readonly LiveCall[];
  approvalSince: number | null;
  /** Auto is trying a failed round again (art-daddy/backlog#899): waiting to, or the retry has not answered yet. */
  retry?: LiveRetry | null;
  now: number;
  /** Names of the tools waiting for speech to be transcribed right now. */
  speechTools?: readonly string[];
  /** The speech model is downloading, which is what any speech wait is then waiting for. */
  downloadingModel?: boolean;
  /** That download is not this PC's first speech model (another model file is already here), so it is not said to
   *  be a one-time thing that happens when the app is first started. Only read while `downloadingModel` is true. */
  downloadingAnother?: boolean;
}

const ROUND_LABEL = {
  preparing: "Getting ready",
  waiting: "Thinking",
  writing: "Writing",
} as const;

/** What a round says while its request, not the model, is what is waiting. A reconnect lasts about a second, so it
 *  explains itself only if it drags on; the busy wait starts at 15 s, so it says why straight away. */
const ROUND_NOTE = {
  reconnecting: {
    label: "Reconnecting",
    hint: "Still trying to reach the server. You can press Stop at any time.",
    explainAtOnce: false,
  },
  busy: {
    label: "Waiting for your last request",
    hint: "Your last request is still finishing, so this one starts when it ends. You can press Stop at any time.",
    explainAtOnce: true,
  },
} as const;

/** A server that is waking takes up to 30 s, the longest of the request waits, so it says why at once. */
const WAKING_NOTE = {
  label: "Waking the server",
  hint: "The server was asleep after a pause, so this first request takes up to 30 seconds. You can press Stop at any time.",
  explainAtOnce: true,
} as const;
/** What a slow model wait says, a retry's too. */
const MODEL_SLOW_HINT = "The AI is taking longer than usual. You can press Stop at any time.";
/** A request the server has not begun to answer after this long, once the server has been quiet toward the app for WAKING_QUIET_MS, is a server waking. */
export const WAKING_AFTER_REQUEST_S = 3;
/** A replica with no traffic is taken down after about five minutes. */
export const WAKING_QUIET_MS = 5 * 60_000;

const finite = (n: number, fallback: number): number => (Number.isFinite(n) ? n : fallback);

/** The wait the person should be shown, or null when the turn is not waiting on anything we know of.
 *  The person's own answer comes first, then a tool that is running (the one running longest), then
 *  Auto's retry of a failed round, then the model. */
export function waitStatus(input: WaitInput): WaitStatus | null {
  const now = finite(input.now, 0);
  const make = (
    kind: WaitKind,
    label: string,
    since: number,
    hint: string | null,
    hintFromStart = false,
  ): WaitStatus => {
    const started = finite(since, now);
    // Two finite times at opposite extremes still subtract to Infinity, so the result is capped.
    const elapsedS = Math.min(CLOCK_MAX_S, Math.max(0, Math.floor((now - started) / 1000)));
    const slow = kind !== "approval" && elapsedS >= SLOW_AFTER_S;
    return {
      kind,
      label,
      since: started,
      elapsedS,
      showElapsed: elapsedS >= SHOW_ELAPSED_AFTER_S,
      slow,
      hint: slow || hintFromStart ? hint : null,
    };
  };

  if (input.approvalSince !== null)
    return make("approval", "Waiting for your OK", input.approvalSince, null);

  if (input.calls.length > 0) {
    let oldest = input.calls[0];
    for (const call of input.calls) if (call.startedAt < oldest.startedAt) oldest = call;
    const more = input.calls.length - 1;
    const onSpeech = input.speechTools?.includes(oldest.name) === true;
    const downloading = onSpeech && input.downloadingModel === true;
    const another = downloading && input.downloadingAnother === true;
    const phrase = downloading
      ? another
        ? DOWNLOADING_ANOTHER_MODEL_LABEL
        : DOWNLOADING_MODEL_LABEL
      : onSpeech
        ? TRANSCRIBING_LABEL
        : runningPhrase(oldest.name);
    return make(
      "tool",
      more > 0 ? `${phrase} (+${more} more)` : phrase,
      oldest.startedAt,
      downloading
        ? `${modelDownloadNote(another)} You can press Stop at any time.`
        : "Still working on this. You can press Stop at any time.",
      downloading,
    );
  }

  // Auto is trying a failed round again: from the wait before the retry until its answer begins to arrive, unless the
  // request says why it waits (reconnecting, the last request still finishing). Its clock runs from the wait's start.
  const retry = input.retry;
  if (retry && !input.round?.note && input.round?.phase !== "writing")
    return make(
      "model",
      `Retrying (${retry.attempt} of ${retry.of})`,
      retry.since,
      MODEL_SLOW_HINT,
    );

  if (input.round) {
    // The request's own note wins; failing that, a request the server has not begun to answer for 3 s, after a long silence from it, is a server waking.
    const request = input.request;
    const waking =
      !input.round.note &&
      input.round.phase === "waiting" &&
      request != null &&
      !request.answered &&
      now - finite(request.sentAt, now) >= WAKING_AFTER_REQUEST_S * 1000 &&
      input.serverQuietMs != null &&
      input.serverQuietMs >= WAKING_QUIET_MS;
    const note = input.round.note ? ROUND_NOTE[input.round.note] : waking ? WAKING_NOTE : null;
    return make(
      "model",
      note?.label ?? ROUND_LABEL[input.round.phase],
      input.round.startedAt,
      note?.hint ?? MODEL_SLOW_HINT,
      note?.explainAtOnce ?? false,
    );
  }

  return null;
}

/** "0:07", "12:03", "1:02:03". Stops counting at 99:59:59: a wait past that is a wrong clock, not a time. */
export function clockText(totalSeconds: number): string {
  const s = Math.min(CLOCK_MAX_S, Math.max(0, Math.floor(finite(totalSeconds, 0))));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${String(m).padStart(2, "0")}:${sec}` : `${m}:${sec}`;
}

/** What the chat's row of a running call shows beside its words. */
export interface RowClock {
  /** How long the row's longest-running call has been running. */
  elapsedS: number;
  /** Whether that is long enough to show (the same few seconds as the status line). */
  showElapsed: boolean;
  /** How far that same call says it is ("2 of 4 frames"), once it is worth showing; null when it has not said. */
  progress: string | null;
}

/** The live facts of a row of tool calls: of its calls (`callIds`) that are running in the live turn (`live`), the one
 *  running longest, its time and its own progress. Null when none of them is running: a row from history, a call that
 *  has ended, or one the live record never saw. Progress is shown only with the time, and only when there is more than
 *  one thing to count. */
export function rowClock(
  callIds: readonly string[],
  live: readonly LiveCall[],
  now: number,
): RowClock | null {
  let oldest: LiveCall | null = null;
  for (const call of live)
    if (callIds.includes(call.id) && (!oldest || call.startedAt < oldest.startedAt)) oldest = call;
  if (!oldest) return null;
  const at = finite(now, 0);
  const elapsedS = Math.min(
    CLOCK_MAX_S,
    Math.max(0, Math.floor((at - finite(oldest.startedAt, at)) / 1000)),
  );
  const showElapsed = elapsedS >= SHOW_ELAPSED_AFTER_S;
  const p = oldest.progress;
  const progress =
    showElapsed && p && p.total > 1 && p.done >= 0 && p.done <= p.total
      ? `${p.done} of ${p.total} ${p.unit}`
      : null;
  return { elapsedS, showElapsed, progress };
}
