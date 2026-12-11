// How full the chat's context window is: the numbers behind the ring under the message box and its popover
// (art-daddy/backlog#229). The server owns them. Each round's result carries a `context` account (the window and the
// room kept for the reply, from the server's model catalog, and `input_tokens`, what the round's LAST model call read),
// and its usage carries the `credits` the round was charged. This module folds both into the chat's running session
// and reads them back for the meter. Where no server has given an account (an older server, or a chat saved before
// one did), the meter shows the app's own estimate and says so ("about").
import type { SessionState } from "../api/types";
import type { Usage } from "./types";

/** The server's account of the window after a round (the round's `context` block). The model that ran the round is not
 *  kept: the chat file holds no model (store/chatControls.ts), and the next round's account follows any change. */
export interface RoundContext {
  /** The model's whole window, in tokens. */
  window: number;
  /** Kept for the reply: the most one reply may write, in tokens. */
  reply_reserve: number;
  /** What the round's last model call read: what the window holds now. */
  input_tokens: number;
  cached_tokens?: number;
  /** How many times the reply was cut at the reserve and carried on. */
  continued?: number;
  /** Set by the app, never by a server: the figure is an estimate it was given (after a compaction), until the next
   *  round's account replaces the whole object. */
  estimated?: true;
}

/** The ring turns amber at 75% of the whole window and red at 90% (the owner, 11 Dec 2026). */
export const AMBER_PCT = 75;
export const RED_PCT = 90;

/** The room kept for the reply when no server has said: the owner's 32K (the catalog's 32,768). */
export const ESTIMATED_REPLY_RESERVE = 32_768;

/** The app's own guess at a model's window, used only when no server has given one, and then shown as "about". For the
 *  GPT chat models it is 272K, the line the owner drew at OpenAI's price step; the rest keep the meter's old guess. */
export function estimatedWindow(model: string): number {
  const m = String(model ?? "").toLowerCase();
  if (m.startsWith("gpt")) return 272_000;
  if (m.startsWith("gemini")) return 1_000_000;
  return 200_000;
}

const isCount = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/** A round's `context` as the app can use it, or null when it is missing or malformed. Outside data: a server of any
 *  version may send it, or a file written by an older app may hold it. */
export function readRoundContext(raw: unknown): RoundContext | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  if (!isCount(c.window) || c.window <= 0 || !isCount(c.input_tokens)) return null;
  const reserve = isCount(c.reply_reserve) ? c.reply_reserve : ESTIMATED_REPLY_RESERVE;
  return {
    window: c.window,
    reply_reserve: Math.min(reserve, c.window),
    input_tokens: c.input_tokens,
    ...(isCount(c.cached_tokens) ? { cached_tokens: c.cached_tokens } : {}),
    ...(isCount(c.continued) ? { continued: c.continued } : {}),
    ...(c.estimated === true ? { estimated: true as const } : {}),
  };
}

/** What one round changes in the chat's running figures: the window's account and the credits.
 *
 *  A round with no account keeps the last one: the server sends none when no model call answered (a round refused at
 *  the door, a Stop before any answer, a call whose bill is unknown). Only an older server reads input and says
 *  nothing; then the last account is stale and the meter falls back to its estimate.
 *
 *  `credits` is null once the chat's total is not known: a round came back without a count (the server leaves it out
 *  only when the charge is not known, and an older server never sends one), or the chat had used a model before any
 *  count came. Unknown stays unknown: a later count cannot make the total whole again. */
export function foldRoundWindow(
  base: Partial<Pick<SessionState, "context" | "credits" | "cost_usd" | "input_tokens">>,
  usage: Usage,
  rawContext: unknown,
): Pick<SessionState, "context" | "credits"> {
  const context = readRoundContext(rawContext);
  const readInput = isCount(usage.input_tokens) && usage.input_tokens > 0;
  return {
    context: context ?? (readInput ? undefined : base.context),
    credits: foldCredits(base, usage.credits),
  };
}

function foldCredits(
  base: Partial<Pick<SessionState, "credits" | "cost_usd" | "input_tokens">>,
  add: unknown,
): number | null {
  if (!isCount(add)) return null;
  if (isCount(base.credits)) return base.credits + add;
  if (base.credits === null) return null;
  // The first count this chat is given is its whole total only if no model round came before it uncounted.
  const before = (n: unknown) => isCount(n) && n > 0;
  return before(base.cost_usd) || before(base.input_tokens) ? null : add;
}

export type ContextLevel = "ok" | "amber" | "red";

/** What the meter shows. */
export interface ContextUse {
  /** Tokens the window holds now. */
  used: number;
  /** The model's whole window. */
  window: number;
  /** Kept for the reply. */
  reserve: number;
  /** Whole percent of the window in use, 0 to 100, never rounded up. */
  pct: number;
  level: ContextLevel;
  /** The app's estimate rather than a server's count: the meter says "about". */
  estimated: boolean;
}

export function levelOf(pct: number): ContextLevel {
  return pct >= RED_PCT ? "red" : pct >= AMBER_PCT ? "amber" : "ok";
}

/** How full the chat's window is: the last round's account whatever model ran it (the next round's account follows a
 *  change of model), else the app's estimate from the last round's input. */
export function contextUse(
  session: Pick<SessionState, "context" | "context_tokens"> | null | undefined,
  model: string,
): ContextUse {
  const ctx = readRoundContext(session?.context);
  if (ctx) return measure(ctx.input_tokens, ctx.window, ctx.reply_reserve, ctx.estimated === true);
  const tokens = session?.context_tokens;
  const used = isCount(tokens) ? tokens : 0;
  const window = estimatedWindow(model);
  return measure(used, window, Math.min(ESTIMATED_REPLY_RESERVE, window), used > 0);
}

function measure(used: number, window: number, reserve: number, estimated: boolean): ContextUse {
  // Multiplied before dividing, so a share that is exactly 75% or 90% is not read as a hair under it.
  const pct = Math.min(100, Math.floor((used * 100) / window));
  return { used, window, reserve, pct, level: levelOf(pct), estimated };
}

/** Tokens as the meter writes them: 104K, 272K, 1M, 1.5M. Cut down, never rounded up, so the reserve of 32,768 reads
 *  as the owner's 32K and a window never reads fuller than it is. */
export function formatTokens(n: number): string {
  if (!Number.isFinite(n) || n <= 0) return "0";
  if (n >= 1_000_000) return `${Math.floor(n / 100_000) / 10}M`;
  if (n >= 1_000) return `${Math.floor(n / 1_000)}K`;
  return String(Math.floor(n));
}

/** The credits this chat has used, or null when they are not known. A chat that has spent nothing reads 0. */
export function chatCredits(
  session: Pick<SessionState, "credits" | "cost_usd"> | null | undefined,
): number | null {
  const credits = session?.credits;
  if (isCount(credits)) return credits;
  if (credits === null) return null;
  const cost = session?.cost_usd;
  return isCount(cost) && cost > 0 ? null : 0;
}

/** Credits as the popover writes them: 38.6, 2.35, 0, and "<0.01" for a sliver. */
export function formatChatCredits(credits: number): string {
  if (!Number.isFinite(credits) || credits <= 0) return "0";
  if (credits < 0.01) return "<0.01";
  return String(Number(credits.toFixed(credits < 10 ? 2 : 1)));
}
