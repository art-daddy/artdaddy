// Typed HTTP calls for the client-owned loop: one stateless model round on the
// thin proxy. Plain request/response, plus an opt-in SSE variant of the same round.
import { authedFetch, notifyAuthFailure } from "../api/auth";
import { api } from "../api/client";
import { creditWall, creditWallFromBody } from "../api/creditWall";
import { identityEpoch } from "../api/identity";
import { noteServerAnswered } from "../api/serverContact";
import { owned, type Work } from "../api/sessionGate";
import {
  fetchRound,
  fetchWithRetry,
  RateLimitError,
  SessionExpiredError,
  type RoundWait,
} from "../api/http";
import { readSSE } from "../api/sse";
import { hostInfo } from "../platform/host";
import type { InferenceAttachment, RoundInput, RoundResultDTO } from "./types";
import type { CompactRequestBody } from "./compactor";
import { catalogIdentity } from "../contract";
import { ClientUpdateRequiredError } from "../update/updater";
import { RoundHttpError, serverCodeOf } from "./failureCopy";
import { withShownText } from "./cutReply";

async function postJson<T>(
  url: string,
  body: unknown,
  signal?: AbortSignal,
  work?: Work,
): Promise<T> {
  // Who the round is asked for: a refusal for credits heard after that changed is another account's (../api/creditWall.ts).
  const askedUnder = identityEpoch();
  const res = await authedFetch(
    url,
    owned(work, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal,
    }),
    (u, init) => fetchWithRetry(u, init, signal),
  );
  if (!res.ok) {
    if (res.status === 426) throw failedCall(new ClientUpdateRequiredError(), res);
    if (res.status === 401) notifyAuthFailure();
    const text = await res.text().catch(() => "");
    if (res.status === 401) throw failedCall(new SessionExpiredError(), res);
    if (res.status === 402) throw failedCall(creditWallFromBody(text, askedUnder), res);
    // Retries exhausted: a clean, non-Sentry error the turn surfaces to the user.
    if (res.status === 429) throw failedCall(new RateLimitError(), res);
    throw failedCall(
      new RoundHttpError(res.status, serverCodeOf(text), text || res.statusText),
      res,
    );
  }
  return withRequestId((await res.json()) as T, res);
}

/** The id the server stamped on this call (X-Request-ID), carried on the round's result so a failure can be reported by
 *  the call that failed. Added only when the server sent one: an answer without it is passed on exactly as sent. */
function withRequestId<T>(data: T, res: Response): T {
  const id = res.headers?.get?.("x-request-id");
  if (id && data && typeof data === "object") (data as { request_id?: string }).request_id = id;
  return data;
}

/** A failure that THROWS (the call never produced a round) names the call it came from, so the turn's error report can. */
function failedCall<E extends Error>(error: E, res: Response): E {
  const id = res.headers?.get?.("x-request-id");
  if (id) (error as E & { requestId?: string }).requestId = id;
  return error;
}

export interface InferBody {
  round_input: RoundInput;
  model?: string;
  effort?: string;
  attachments?: InferenceAttachment[];
  // Correlation ids for observability (Sentry tags) — not used for any logic.
  project_id?: string;
  transcript_id?: string;
  // Client-owned continuity + the project "rules" (style/workflow) config.
  transcript?: { requests: unknown[] } | null;
  provider_snapshot?: Record<string, unknown> | null;
  /** "client": the transcript is the model's whole history; the server rebuilds the input from
   *  it and keeps no chain. The result echoes it back only when it actually did. */
  history_mode?: "client";
  /** The frames that history re-sends, tagged with their call and index. Their own field, so a
   *  server without the mode ignores them rather than showing them as this round's images. */
  history_frames?: InferenceAttachment[];
  project?: Record<string, unknown> | null;
}

/** Diagnostics the server cannot derive: the webview's user-agent reports an Intel Mac on
 *  Apple Silicon, and it is what labels the prompt log and any server-side error. Applied by
 *  BOTH round senders, so the streaming and non-streaming paths cannot describe the same
 *  machine differently. */
function withClientInfo(body: InferBody): InferBody & Record<string, unknown> {
  const { os, arch } = hostInfo();
  return {
    ...body,
    catalog_id: catalogIdentity(),
    client_os: os,
    client_arch: arch,
    app_version: __ARTDADDY_RELEASE__,
    surface: "app",
    // A statement about the app, never a choice of one round: this app writes `refused: true` on a picture the server names in
    // `refused_frames` and never sends it again, so the server may search for a refused picture (UJ-046). An app that does not
    // say it is not searched for: it would re-send the picture every round and pay for the search again each time.
    marks_refused_frames: true,
  };
}

/** Run ONE model round on the stateless proxy. Returns the round result plus a
 *  refreshed continuity token (the caller stores it for the next round). `work` is whose
 *  round it is (api/sessionGate.ts): by default, whoever is signed in when it is asked for. */
export async function inferRound(
  body: InferBody,
  signal?: AbortSignal,
  work?: Work,
): Promise<RoundResultDTO> {
  // Same deadline as the streaming path: a POST that never answers hangs the turn exactly
  // as a silent stream does, and this is also the fallback an older server lands on.
  const deadline = withDeadline(signal, ROUND_TIMEOUT_MS);
  try {
    return await postJson<RoundResultDTO>(
      api.inferenceUrl(),
      withClientInfo(body),
      deadline.signal,
      work,
    );
  } catch (e) {
    return deadline.rethrow(e);
  } finally {
    deadline.done();
  }
}

/** Ask the server for a summary of a long chat (POST /inference/compact, api-contract.md section 3): a paid call on the
 *  chat's own model, admitted and charged like a round, with the same identity and catalog fields. Returns the server's
 *  answer as it came (agent/compaction.ts parseCompactReply reads it); its typed refusals (402, 409
 *  nothing_to_compact, 413 context_too_long) throw as a round's do. Same deadline as a round. */
export async function compactConversation(
  body: CompactRequestBody,
  signal?: AbortSignal,
  work?: Work,
): Promise<unknown> {
  const deadline = withDeadline(signal, ROUND_TIMEOUT_MS);
  try {
    const { os, arch } = hostInfo();
    return await postJson<unknown>(
      api.compactUrl(),
      {
        ...body,
        catalog_id: catalogIdentity(),
        client_os: os,
        client_arch: arch,
        app_version: __ARTDADDY_RELEASE__,
        surface: "app",
      },
      deadline.signal,
      work,
    );
  } catch (e) {
    return deadline.rethrow(e);
  } finally {
    deadline.done();
  }
}

/** What a streamed round reports as it arrives. `reset` retracts everything emitted
 *  for this round so far — the attempt that produced it was retried or chain-reset,
 *  so its prose is not the answer. */
export type RoundDelta = { kind: "text" | "reasoning" | "reset"; text: string };

/** No round may run forever. Until this existed the ONLY thing that could end a round was
 *  the user pressing Stop: a stream that opened and then went quiet left the promise pending,
 *  so the catch never ran, the turn never settled, and the app showed "thinking" until it was
 *  restarted — with nothing reported, because nothing threw. Generous on purpose; this is the
 *  backstop for a broken connection, not a limit on how long a model may think. */
const ROUND_TIMEOUT_MS = 10 * 60_000;
/** How long the socket may be completely silent. The server sends a keepalive comment every
 *  15s while a round runs, so real silence this long means the connection is gone. */
const STREAM_IDLE_MS = 90_000;

/** The round ran out of time on OUR side. Separate from an abort so the turn can tell the
 *  user their connection died instead of silently behaving as if they had pressed Stop. */
export class RoundTimeoutError extends Error {
  constructor(readonly ms: number) {
    super(
      `the model did not respond within ${Math.round(ms / 60_000)} minutes — ` +
        `the connection was probably lost. Nothing was changed; try again.`,
    );
    this.name = "RoundTimeoutError";
  }
}

/** The caller's signal plus a deadline, and a way to tell which one fired.
 *
 *  Built on a plain timer rather than `AbortSignal.timeout`/`AbortSignal.any`: those hang their
 *  timer off the platform rather than the global clock, so nothing can test what happens when
 *  one fires — and an untestable timeout is how the original hang survived to a user. */
function withDeadline(signal: AbortSignal | undefined, ms: number) {
  const ctrl = new AbortController();
  let expired = false;
  const timer = setTimeout(() => {
    expired = true;
    ctrl.abort();
  }, ms);

  const onAbort = () => ctrl.abort();
  if (signal?.aborted) ctrl.abort();
  else signal?.addEventListener("abort", onAbort);

  return {
    signal: ctrl.signal,
    // A user Stop and a timeout both surface as an AbortError; only the deadline is an error.
    rethrow: (e: unknown): never => {
      if (expired && !signal?.aborted) throw new RoundTimeoutError(ms);
      throw e;
    },
    // Must run on EVERY path: a 10-minute timer left behind per round keeps the event loop
    // busy and, in a long session, accumulates one for every message ever sent.
    done: () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
    },
  };
}

// One server either has the streaming route or it doesn't. Remembered per base URL so
// a server that predates it costs ONE extra request, not one per round.
const noStreamRoute = new Set<string>();

/** What the app can learn about a round's request on its way, for the chat's status line and the turn's timing:
 *  the request waits on something other than the model, how big the body was, and when the server answered. */
export interface RoundObserver {
  wait?: (wait: RoundWait | null) => void;
  /** The request body is this many bytes (known only where it is serialised). */
  sent?: (bytes: number) => void;
  /** The server's answer began (its head arrived). */
  head?: () => void;
  /** The server's `timing` frame for this round: where its own time went. Outside data (a server that has not heard of
   *  the frame never sends it); the observer reads it with `parseServerTiming`. */
  timing?: (timing: unknown) => void;
  /** Whether the request has gone to the model, so far: false before it is sent and after the server refused it without
   *  running it, true from each send. A Stop while it is false leaves the message unsent. */
  reached?: (reached: boolean) => void;
  /** A try got no answer from the server (the connection dropped, or a gateway failed): the server may have the
   *  request, and no later refusal changes that. */
  lost?: () => void;
}

/** Run ONE model round, streamed. Deltas are presentation; the returned DTO is the
 *  record and is byte-identical to what {@link inferRound} would have returned.
 *
 *  Falls back to the non-streaming route only when the endpoint is ABSENT — never once
 *  a round is under way. A mid-stream failure has already burned tokens on the server,
 *  so retrying it as a fresh round would charge the user twice for one turn. */
export async function inferRoundStreaming(
  body: InferBody,
  onDelta: (d: RoundDelta) => void,
  signal?: AbortSignal,
  observer?: RoundObserver,
  work?: Work,
): Promise<RoundResultDTO> {
  const base = api.base;
  if (noStreamRoute.has(base)) return inferRound(body, signal, work);

  const deadline = withDeadline(signal, ROUND_TIMEOUT_MS);
  try {
    return await streamRound(base, body, onDelta, deadline.signal, signal, observer, work);
  } catch (e) {
    return deadline.rethrow(e);
  } finally {
    deadline.done();
  }
}

async function streamRound(
  base: string,
  body: InferBody,
  onDelta: (d: RoundDelta) => void,
  signal: AbortSignal,
  userSignal: AbortSignal | undefined,
  observer: RoundObserver | undefined,
  work: Work | undefined,
): Promise<RoundResultDTO> {
  const askedUnder = identityEpoch();
  const payload = JSON.stringify(withClientInfo(body));
  observer?.sent?.(new TextEncoder().encode(payload).length);
  observer?.reached?.(false); // the sign-in is read first, which can take a while
  const res = await authedFetch(
    api.inferenceStreamUrl(),
    owned(work, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: payload,
      signal,
    }),
    // The server's typed busy answers (account_busy, server_busy) mean nothing ran: wait them out, bounded. A connection
    // that never answered, or a 502/503/504, is tried once more (http.ts fetchRound); nothing after the first byte is.
    (u, init) => fetchRound(u, init, signal, observer?.wait, observer?.reached, observer?.lost),
  );
  observer?.head?.();
  noteServerAnswered();
  if (res.status === 404 || res.status === 405) {
    // An older server. Nothing ran, so re-issuing the round is free and correct -- and it
    // goes through inferRound rather than a second copy of the non-streaming request.
    noStreamRoute.add(base);
    observer?.reached?.(true);
    return inferRound(body, userSignal, work);
  }
  if (!res.ok) {
    if (res.status === 426) throw failedCall(new ClientUpdateRequiredError(), res);
    if (res.status === 401) notifyAuthFailure();
    const text = await res.text().catch(() => "");
    if (res.status === 401) throw failedCall(new SessionExpiredError(), res);
    if (res.status === 402) throw failedCall(creditWallFromBody(text, askedUnder), res);
    if (res.status === 429) throw failedCall(new RateLimitError(), res);
    throw failedCall(
      new RoundHttpError(res.status, serverCodeOf(text), text || res.statusText),
      res,
    );
  }
  if (!res.body) throw new Error("no response body for the inference stream");

  let result: RoundResultDTO | null = null;
  try {
    await readSSE(
      res.body,
      ({ event, data }) => {
        if (event === "delta") onDelta(data as RoundDelta);
        else if (event === "timing") {
          try {
            observer?.timing?.(data);
          } catch {
            /* a stopwatch must never cost a round its answer */
          }
        } else if (event === "result") result = data as RoundResultDTO;
      },
      { idleMs: STREAM_IDLE_MS },
    );
  } catch (e) {
    // The round's whole answer arrived before the connection failed (it dropped, stalled or ran out of time after the
    // last frame): the server has settled the round, so its answer stands, a credit refusal included. Reported as the
    // connection's failure instead, the round was sent again by Auto or Try again and paid for twice
    // (art-daddy/backlog#899). Only the person's own Stop still ends it. A failure before that frame is still a failure.
    if (!result || userSignal?.aborted) throw e;
  }
  if (!result) throw new Error("the inference stream ended without a result");
  const terminal = result as RoundResultDTO;
  // The credit wall can stop a round part-way: what it showed goes with the refusal, for the turn to keep.
  if (terminal.credit_limit)
    throw withShownText(creditWall(terminal.credit_limit, askedUnder), terminal.final_text);
  return withRequestId(terminal, res);
}
