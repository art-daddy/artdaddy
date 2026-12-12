// Pre-written model rounds and compaction answers for the real-app context-window lane (run.mjs), in the server's
// own shapes (art-daddy/backlog#229). They are the JS twins of the browser lane's fixtures, because a plain-Node lane
// cannot import TypeScript: e2e/ui/context-window/fixtures/replies/context.ts, compaction.ts and readFile.ts, and the
// agent lane's e2e/ui/agent-and-models/lib/reply.ts under them. Each export names its twin; change both together, and
// change neither from memory: the shapes are the server's (inference.py `context_block`, app.py `_with_credits` and
// `_compaction_outcome`, compaction.py `as_wire` and `render`, errors.py `_envelope`).
//
// Nothing here sends anything. The stand-in (standIn.mjs) writes a reply on the wire as the server does: `event:
// delta` frames, then one `event: result` frame carrying the round's result, with sse_starlette's CRLF line ends.
//
//   every round's result:  "context": { model, window: 272000, reply_reserve: 32768, input_tokens, cached_tokens,
//                                       continued }
//                          "usage":   { ..., "credits": 1.25 }   (absent ONLY when the charge is not known)

/** The GPT chat models' window and reply reserve (twin of context.ts WINDOW, RESERVE). */
export const WINDOW = 272_000;
export const RESERVE = 32_768;

/** The token counts on, and one token under, each line the owner drew (twin of context.ts AT). */
export const AT = Object.freeze({
  amber: 204_000,
  belowAmber: 203_999,
  compact: 217_600,
  belowCompact: 217_599,
  red: 244_800,
  belowRed: 244_799,
});

/** What a round reports when a scenario does not say: 20,000 tokens of the window, 0.5 credits booked. */
export const QUIET = Object.freeze({ input: 20_000, credits: 0.5 });

/** Twin of reply.ts USAGE. */
const USAGE = { input_tokens: 1200, output_tokens: 40, reasoning_tokens: 0, cost_usd: 0 };

/** The `context` block of a round (twin of context.ts contextBlock). */
export function contextBlock(input, opts = {}) {
  return {
    model: opts.model ?? "gpt-6-luna",
    window: opts.window ?? WINDOW,
    reply_reserve: opts.reply_reserve ?? RESERVE,
    input_tokens: input,
    cached_tokens: opts.cached_tokens ?? Math.floor(input * 0.9),
    continued: opts.continued ?? 0,
  };
}

/** Put the window account and the credits on a round's result, as the server does (twin of context.ts withWindow).
 *  `o.input` undefined: no `context` block (an older server); `o.credits` undefined: the charge is not known. */
export function withWindow(result, o = {}) {
  const out = { ...result, usage: { ...result.usage } };
  if (o.input !== undefined)
    out.context = contextBlock(o.input, {
      model: o.model,
      window: o.window,
      reply_reserve: o.reserve,
      continued: o.continued,
    });
  out.usage.input_tokens = o.legacyInput ?? o.input ?? out.usage.input_tokens;
  if (o.credits !== undefined) out.usage.credits = o.credits;
  else delete out.usage.credits;
  return out;
}

/** The `result` of a round that ends in words (twin of reply.ts textResult, with context.ts withWindow). */
export function textResult(text, o = QUIET) {
  return withWindow(
    {
      kind: "text",
      pending_calls: [],
      final_text: text,
      error: "",
      finish_reason: "stop",
      usage: { ...USAGE },
      provider_snapshot: {},
    },
    o,
  );
}

let callSeq = 0;
/** The `result` of a round that asks the app to run tools (twin of reply.ts toolCallsResult, with withWindow). */
export function toolCallsResult(calls, rationale = "", o = QUIET) {
  return withWindow(
    {
      kind: "tool_calls",
      pending_calls: calls.map((c, i) => ({
        call_id: `call_qa_ctxw_${++callSeq}`,
        name: c.name,
        arguments: c.arguments,
        ...(i === 0 && rationale ? { rationale } : {}),
      })),
      final_text: "",
      error: "",
      finish_reason: "tool_calls",
      usage: { ...USAGE },
      provider_snapshot: {},
    },
    o,
  );
}

/** The `result` of a round the provider failed, as the server reports it (twin of reply.ts errorResult). */
export function errorResult(error, errorCode) {
  return {
    kind: "error",
    pending_calls: [],
    final_text: "",
    error,
    ...(errorCode ? { error_code: errorCode } : {}),
    finish_reason: "error",
    usage: { input_tokens: 0, output_tokens: 0, cost_usd: 0 },
    provider_snapshot: {},
  };
}

/** Words as the model streams them: one delta per word, with its trailing space (twin of reply.ts wordsOf). */
export function wordsOf(text) {
  return text.match(/\S+\s*/g) ?? [];
}

/** Any stream, step by step (twin of reply.ts stream). A step is `{ delta }`, `{ wait: ms }` or `{ result }`. */
export function stream(note, ...steps) {
  return { kind: "stream", steps, note };
}

/** A plain HTTP answer in the server's error shape, `{"detail": ...}` (twin of reply.ts httpAnswer). */
export function httpAnswer(status, detail) {
  return { kind: "http", status, body: { detail }, note: `answers HTTP ${status}` };
}

/** A streamed answer in words that leaves the window at `o.input` (twin of context.ts sayAt). */
export function sayAt(text, o) {
  return stream(
    `says ${JSON.stringify(text.slice(0, 40))} at ${o.input ?? "no context"}`,
    ...wordsOf(text).map((w) => ({ delta: w })),
    { result: textResult(text, o) },
  );
}

/** sayAt with the quiet window account, for a scenario that does not care what the ring reads. */
export function say(text, o = QUIET) {
  return sayAt(text, o);
}

/** A round that streams a little prose, then asks for these tool calls (twin of context.ts callToolsAt). */
export function callToolsAt(calls, o, prose = "") {
  return stream(
    `calls ${calls.map((c) => c.name).join(", ")} at ${o.input ?? "no context"}`,
    ...wordsOf(prose).map((w) => ({ delta: w })),
    { result: toolCallsResult(calls, prose, o) },
  );
}

/** callToolsAt with the quiet window account (the order of busy.desktop.mjs's callTools: calls, then prose). */
export function callTools(calls, prose = "", o = QUIET) {
  return callToolsAt(calls, o, prose);
}

/** A tool-call round with the window account, for a turn that runs several steps (twin of context.ts stepAt). */
export function stepAt(calls, input, credits = 0.5) {
  return stream(`step at ${input}`, { result: toolCallsResult(calls, "", { input, credits }) });
}

/** The vendor said the request was longer than the window (twin of context.ts TOO_LONG_SENTENCE, tooLongRound):
 *  refused before any work, so its credits are 0. */
export const TOO_LONG_SENTENCE =
  "This chat has grown too long for the AI model to read, so it could not answer. Nothing was charged. Start a new chat to go on.";

export function tooLongRound(inputTokens = 291_000, window = WINDOW) {
  // In the shape a local server at the integration head sent (twin of context.ts tooLongRound).
  const result = {
    ...errorResult(TOO_LONG_SENTENCE, "context_too_long"),
    finish_reason: "",
    usage: { credits: 0 },
    history_mode: "client",
    input_tokens: inputTokens,
    window,
  };
  return stream("refuses: context_too_long", { result });
}

/** The percent the ring should show: whole percent, never rounded up (twin of context.ts pctOf). */
export function pctOf(input, window = WINDOW) {
  return Math.min(100, Math.floor((input * 100) / window));
}

/** Tokens as the meter writes them (104K, 272K, 1M): cut down, never rounded up (twin of context.ts kOf). */
export function kOf(n) {
  if (n >= 1_000_000) return `${Math.floor(n / 100_000) / 10}M`;
  if (n >= 1_000) return `${Math.floor(n / 1_000)}K`;
  return String(n);
}

// ---------------------------------------------------------------------------------------------------------------
// read_file (twins of readFile.ts). The argument names follow the builder's request shape (src/tools/read/types.ts:
// offset, limit, find, pages, section) plus the path. PATH_ARG is the one place to change if the contract lands with
// another name: read the `read_file` entry of src/contract/catalog.json on the integration branch first.

/** The argument that names the file, folder, output_ref or the earlier chat (twin of readFile.ts PATH_ARG). */
export const PATH_ARG = "path";

/** Twin of readFile.ts readArgs. `args`: offset, limit, find, pages, section. */
export function readArgs(target, args = {}) {
  return { [PATH_ARG]: target, ...args };
}

/** The model reads `target` (twin of readFile.ts readsFile, with the window account). */
export function readsFile(target, args = {}, prose = "I'll read it.", o = QUIET) {
  return callToolsAt([{ name: "read_file", arguments: readArgs(target, args) }], o, prose);
}

// ---------------------------------------------------------------------------------------------------------------
// POST /inference/compact (twins of compaction.ts). Success: {summary, summary_text, before_tokens, after_tokens,
// usage, credits?}; errors: the envelope {"detail": {"error": <code>, "reason": ..., ...}} with 402
// credit_limit_reached, 409 nothing_to_compact, 413 context_too_long (+ input_tokens, window), 502 compaction_failed.

const HEAD =
  "[This chat was compacted: the summary below replaces its earlier turns. The person's own messages are quoted word for word.]";
const TAIL = "(The earlier conversation is kept in full by the app.)";

function section(title, lines) {
  return `${title}\n${(lines.length ? lines : ["(none)"]).map((l) => `- ${l}`).join("\n")}`;
}

/** summary_text exactly as the server renders it (twin of compaction.ts renderSummary). */
export function renderSummary(s) {
  const parts = [HEAD];
  if (s.goal) parts.push(`Goal: ${s.goal}`);
  if (s.requests_verbatim.length)
    parts.push(
      "What the person asked, word for word, oldest first:\n\n" +
        s.requests_verbatim
          .map((m, i) => `${i + 1}. The person wrote:\n"""\n${m}\n"""`)
          .join("\n\n"),
    );
  parts.push(section("Decisions and preferences:", s.decisions));
  parts.push(section("Done so far:", s.done));
  parts.push(section("Still to do:", s.todo));
  parts.push(section("Tried and did not work:", s.failed));
  parts.push(TAIL);
  return parts.join("\n\n");
}

/** The mockup's summary (frame 7), with the person's own words supplied by the lane (twin of mockupSummary). */
export function mockupSummary(typed) {
  return {
    goal: "A 45-second vertical promo for the café's winter blend, for Reels.",
    requests_verbatim: typed,
    earlier_requests: "",
    done: [
      "Six lines from take 2 on v1, 44 seconds.",
      "B-roll on v2: clip_81c2f07a, clip_81c5b3e1, clip_81d0a96c.",
      'Music "Slow Embers" on a2, dipping under her voice.',
    ],
    decisions: ["Take 2 for all her lines.", "Captions two lines at most."],
    todo: ["Captions, a logo end card, the export for Reels."],
    failed: ["Auto-reframing take 1 cut off her face."],
  };
}

/** A compaction that worked (twin of compaction.ts compacted): `before`/`after` in tokens, `credits` booked
 *  (`credits: null` leaves the field out: the charge is not known). */
export function compacted(typed, o = {}) {
  const summary = o.summary ?? mockupSummary(typed);
  const before = o.before ?? 231_000;
  const answer = {
    summary,
    summary_text: renderSummary(summary),
    before_tokens: before,
    after_tokens: o.after ?? 47_000,
    usage: {
      input_tokens: before,
      output_tokens: 900,
      reasoning_tokens: 0,
      cached_tokens: Math.floor(before * 0.9),
      cost_usd: 0,
    },
  };
  if (o.credits !== null) answer.credits = o.credits ?? 2;
  return answer;
}

/** 502: the vendor failed otherwise; the chat is unchanged (twin of compaction.ts compactionFailed). */
export function compactionFailed(errorCode = "") {
  return {
    status: 502,
    body: {
      detail: {
        error: "compaction_failed",
        reason: "The summary could not be written. The chat is unchanged; try again.",
        error_code: errorCode,
      },
    },
  };
}

/** 409: the chat has no tool round yet (twin of compaction.ts nothingToCompact). */
export function nothingToCompact() {
  return {
    status: 409,
    body: {
      detail: {
        error: "nothing_to_compact",
        reason: "This chat has no tool round to compact yet.",
      },
    },
  };
}

/** 413: even the summary request did not fit the window (twin of compaction.ts compactTooLong). */
export function compactTooLong(inputTokens = 301_000, window = WINDOW) {
  return {
    status: 413,
    body: {
      detail: {
        error: "context_too_long",
        reason: "This chat is too long even to summarize. Start a new chat to go on.",
        input_tokens: inputTokens,
        window,
      },
    },
  };
}

/** 402: out of credits, as any paid route answers (twin of compaction.ts compactOutOfCredits). */
export function compactOutOfCredits(used = 500, limit = 500) {
  return {
    status: 402,
    body: { detail: { error: "credit_limit_reached", scope: "user", used, limit } },
  };
}

// How the stand-in answers one compaction (twins of e2e/ui/context-window/lib/compactDesk.ts CompactOutcome). A
// function of the request's facts (and, in this process only, its body) that returns one of these may be queued too.

/** Answer 200 with `answer` (compacted()), after `delayMs`. */
export const compactOk = (answer, delayMs = 0) => ({ kind: "ok", answer, delayMs });
/** Answer with an HTTP error (compactionFailed(), nothingToCompact(), ...), after `delayMs`. */
export const compactError = (error, delayMs = 0) => ({ kind: "http", error, delayMs });
/** Keep the request waiting until the lane calls `release()` (then `then` answers it), or the app hangs up. */
export const compactHold = (then) => ({ kind: "hold", then });
