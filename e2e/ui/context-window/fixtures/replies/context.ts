// Pre-written model rounds that say how full the chat's context window is, in the server's own shape
// (art-daddy/backlog#229): every round's result frame carries a `context` block and its `usage` carries the
// `credits` the round was booked. The shapes are the server's (src/akaru/server/inference.py
// `context_block`, app.py `_with_credits`, on the server's work/ctxw-server branch), never invented here:
//
//   "context": { "model": "gpt-6-luna", "window": 272000, "reply_reserve": 32768,
//                "input_tokens": 104213, "cached_tokens": 98000, "continued": 0 }
//   "usage":   { ..., "credits": 1.25 }   (absent ONLY when the charge is not known)
//
// The window and the reserve are the catalog's for the GPT chat models; the percentages the owner set are of
// the WHOLE window (decision 12): amber at 75%, compaction at 80%, red at 90%.
import {
  callTools,
  errorResult,
  say,
  stream,
  textResult,
  toolCallsResult,
  wordsOf,
  type Reply,
  type RoundResult,
  type Step,
} from "../../../agent-and-models/lib/reply";

/** The GPT chat models' window and reply reserve (config/model_catalog.json on the server). */
export const WINDOW = 272_000;
export const RESERVE = 32_768;

/** The token counts that sit exactly on, and one token under, each line the owner drew. */
export const AT = {
  /** 75% of 272,000: the ring turns amber. */
  amber: 204_000,
  belowAmber: 203_999,
  /** 80%: the app compacts before the next call (about 218K). */
  compact: 217_600,
  belowCompact: 217_599,
  /** 90%: the ring turns red. */
  red: 244_800,
  belowRed: 244_799,
} as const;

/** The mockup's resting example: 104K of 272K, 38%. */
export const MOCKUP_INPUT = 104_213;

export interface ContextBlock {
  model?: string;
  window: number;
  reply_reserve: number;
  input_tokens: number;
  cached_tokens?: number;
  continued?: number;
}

/** A round's result as the new server sends it: the app's own type plus the two additions. */
export type ContextRound = Omit<RoundResult, "context" | "usage"> & {
  context?: ContextBlock;
  usage: RoundResult["usage"] & { credits?: number };
  /** On a `context_too_long` error round only (server inference.py). */
  input_tokens?: number;
  window?: number;
};

export function contextBlock(
  input: number,
  opts: Partial<Omit<ContextBlock, "input_tokens">> = {},
): ContextBlock {
  return {
    model: opts.model ?? "gpt-6-luna",
    window: opts.window ?? WINDOW,
    reply_reserve: opts.reply_reserve ?? RESERVE,
    input_tokens: input,
    cached_tokens: opts.cached_tokens ?? Math.floor(input * 0.9),
    continued: opts.continued ?? 0,
  };
}

export interface WindowOpts {
  /** What the round's last call read; undefined = no `context` block (a round refused at the door, an older server). */
  input?: number;
  /** Credits booked; undefined = the charge is not known (the server leaves the field out). */
  credits?: number;
  /** The old usage figure an older server sends (no context block): the app falls back to its estimate. */
  legacyInput?: number;
  model?: string;
  window?: number;
  reserve?: number;
  continued?: number;
}

/** Put the window account and the credits on a round's result, as the server does. */
export function withWindow(result: RoundResult, o: WindowOpts): ContextRound {
  const { context: _old, ...rest } = result as RoundResult & { context?: unknown };
  const out: ContextRound = { ...rest, usage: { ...result.usage } };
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

/** A streamed answer in words that leaves the window at `input` tokens. */
export function sayAt(text: string, o: WindowOpts & { gapMs?: number }): Reply {
  const base = say(text, { gapMs: o.gapMs });
  if (base.kind !== "stream") return base;
  return {
    ...base,
    steps: base.steps.map((s) =>
      "result" in s ? { result: withWindow(s.result, o) as RoundResult } : s,
    ),
    note: `${base.note} at ${o.input ?? "no context"}`,
  };
}

/** A round that asks for tool calls and leaves the window at `input` tokens. */
export function callToolsAt(
  calls: Array<{ name: string; arguments: Record<string, unknown> }>,
  o: WindowOpts,
  prose = "",
): Reply {
  const base = callTools(calls, prose);
  if (base.kind !== "stream") return base;
  return {
    ...base,
    steps: base.steps.map((s) =>
      "result" in s ? { result: withWindow(s.result, o) as RoundResult } : s,
    ),
    note: `${base.note} at ${o.input ?? "no context"}`,
  };
}

/** The percent the ring should show for `input` of the window: whole percent, never rounded up. */
export function pctOf(input: number, window = WINDOW): number {
  return Math.min(100, Math.floor((input * 100) / window));
}

/** Tokens as the meter writes them (104K, 272K, 1M): cut down, never rounded up. */
export function kOf(n: number): string {
  if (n >= 1_000_000) return `${Math.floor(n / 100_000) / 10}M`;
  if (n >= 1_000) return `${Math.floor(n / 1_000)}K`;
  return String(n);
}

/** The vendor said the request was longer than the window: the typed error round (server inference.py,
 *  vendor_outcome.py). The vendor refused it before any work, so the round's credits are 0. */
export const TOO_LONG_SENTENCE =
  "This chat has grown too long for the AI model to read, so it could not answer. Nothing was charged. Start a new chat to go on.";

/** The server's refusal of a round over the window, made by its window guard before any model call (Akaru#50 round 2):
 *  free, so `usage.credits` is 0 and there is no `context` block. In the shape a local server at the integration head
 *  sent (realServer.spec.ts RS1): no finish reason, the client history mode echoed, its own count and the window. */
export function tooLongRound(inputTokens = 291_000, window = WINDOW): Reply {
  const result = {
    ...errorResult(TOO_LONG_SENTENCE, "context_too_long"),
    finish_reason: "",
    usage: { credits: 0 },
    history_mode: "client",
    input_tokens: inputTokens,
    window,
  };
  return stream("refuses: context_too_long", { result: result as unknown as RoundResult });
}

/** The server's words for a round refused after a model call of it ran (vendor_outcome.py TOO_LONG_PART_WAY): the reply
 *  was cut at the reply reserve and its continuation would not fit the window. */
export const TOO_LONG_PART_WAY_SENTENCE =
  "This chat has grown too long for the AI model to finish its answer, so it stopped part-way. Start a new chat to go on.";

/** A reply that stopped part-way (Akaru#50 round 2, azure.py `_after_billed_call`): the stream showed `shown` first; the
 *  call that wrote it ran and was charged `credits`, so the result carries that call's usage and its account of the
 *  window (continued once, the continuation refused before it was sent). */
export function stoppedPartWayReply(
  shown: string[],
  credits: number,
  inputTokens = 290_000,
): Reply {
  const steps: Step[] = [];
  for (const piece of shown) for (const w of wordsOf(piece)) steps.push({ delta: w });
  const result = {
    ...errorResult(TOO_LONG_PART_WAY_SENTENCE, "context_too_long"),
    finish_reason: "",
    usage: { input_tokens: 231_000, output_tokens: RESERVE, cost_usd: 0.31, credits },
    history_mode: "client",
    input_tokens: inputTokens,
    window: WINDOW,
    context: contextBlock(231_000, { continued: 1 }),
  };
  steps.push({ result: result as unknown as RoundResult });
  return { kind: "stream", steps, note: `stopped part-way, ${credits} credits` };
}

/** A reply the server had to continue `parts.length - 1` times (each cut at the 32K reserve), streamed as the
 *  server streams it: the deltas of every part in order, then ONE result whose final_text is the whole answer
 *  and whose context says how often it was continued. */
export function continuedReply(parts: string[], o: WindowOpts = {}): Reply {
  const steps: Step[] = [];
  for (const part of parts) for (const w of part.match(/\S+\s*/g) ?? []) steps.push({ delta: w });
  const whole = parts.join("");
  const result = withWindow(textResult(whole), {
    input: o.input ?? 150_000,
    credits: o.credits ?? 3,
    continued: parts.length - 1,
    ...o,
  });
  steps.push({ result: result as RoundResult });
  return { kind: "stream", steps, note: `continued ${parts.length - 1} time(s)` };
}

/** A reply the server continued three times, its most, and still had to stop (Akaru#50 round 2): it hands back the text
 *  it has, every part joined, with `continued: 3` and nothing else that says so (a chat round's finish_reason is empty;
 *  only a compaction's carries "max_output_tokens"). */
export function cutAfterThreeReply(parts: string[], o: WindowOpts = {}): Reply {
  const reply = continuedReply(parts, { continued: 3, ...o });
  return reply.kind === "stream" ? { ...reply, note: "continued three times, still cut" } : reply;
}

/** A tool-call round with the window account, for a turn that runs several steps. */
export function stepAt(
  calls: Array<{ name: string; arguments: Record<string, unknown> }>,
  input: number,
  credits = 0.5,
): Reply {
  return stream(`step at ${input}`, {
    result: withWindow(toolCallsResult(calls), { input, credits }) as RoundResult,
  });
}

/** Text long enough to fill about `tokens` of a message at 4 characters a token (the app's own rough count,
 *  agent/compaction.ts TEXT_BYTES_PER_TOKEN), for a message that pushes the chat over a line by itself. */
export function wordsWorth(tokens: number, seed = "shot"): string {
  const unit = `${seed} `;
  return unit.repeat(Math.ceil((tokens * 4) / unit.length));
}
