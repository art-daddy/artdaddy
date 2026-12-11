// The app's `context_breakdown` event: where the tokens in the model's window go, as numbers (the instructions, the tool
// list, the project, the conversation, the pictures and the rest), with the model's id and the window's size. It is noted
// at a compaction, at a "too long" refusal, and once per chat when the chat first passes the ring's amber line (AMBER_PCT, agent/contextWindow.ts).
//
// DARK: nothing is sent. The privacy policy (src-tauri/PRIVACY.txt) does not say the app records token counts by part
// of the window, and the server does not accept the event yet. Turning it on takes, in this order: the owner's approved
// wording in both privacy documents (src-tauri/PRIVACY.txt and the website's privacy page); the server's intake for the
// event (api-contract.md, section 5); then CONTEXT_BREAKDOWN_ENABLED = true, the payloads sent through
// src/api/appEvents.ts, and a test that pins the approved words (as agentEvents.undoDisclosure.test.ts does). Until then
// the latest payloads wait in memory, for the tests and for that later send.
import type { ContextBreakdown } from "./compaction";

export const CONTEXT_BREAKDOWN_ENABLED = false;

export type BreakdownMoment = "compaction" | "refusal" | "passed_75";

const MOMENTS: readonly BreakdownMoment[] = ["compaction", "refusal", "passed_75"];

export interface BreakdownEvent extends ContextBreakdown {
  at: BreakdownMoment;
}

/** The most a count may be: more than any model's window, so only a number that went wrong reaches it. */
const MAX_COUNT = 10_000_000;
const MAX_MODEL_CHARS = 64;
/** How many payloads wait in memory while the event is dark. */
const KEPT = 20;

const COUNTS = [
  "window",
  "instructions",
  "tools",
  "project",
  "conversation",
  "pictures",
  "other",
] as const;

/** A whole number from 0 to MAX_COUNT. A count that is no number (NaN, infinite, not a number at all) is 0. */
function count(v: unknown): number {
  if (typeof v !== "number" || !Number.isFinite(v)) return 0;
  return Math.max(0, Math.min(Math.round(v), MAX_COUNT));
}

/** A model's id as the catalog writes it: letters, digits, dots, dashes and underscores, at most MAX_MODEL_CHARS. The
 *  folders of a path are dropped (they can name the person), and any other character is left out. */
function modelId(v: unknown): string {
  if (typeof v !== "string") return "";
  const name = v.split(/[\\/]/).pop() ?? "";
  return name.replace(/[^A-Za-z0-9._-]/g, "").slice(0, MAX_MODEL_CHARS);
}

/** What the event would carry: the model's id, the window and its parts, each a whole number in range, and the moment.
 *  Null for a moment it does not know, which is never kept. */
export function breakdownPayload(e: BreakdownEvent): Record<string, string | number> | null {
  if (!MOMENTS.includes(e.at)) return null;
  const payload: Record<string, string | number> = { model: modelId(e.model) };
  for (const key of COUNTS) payload[key] = count(e[key]);
  payload.at = e.at;
  return payload;
}

const noted: Record<string, string | number>[] = [];

/** Note a breakdown. While the event is dark it is kept in memory, the latest KEPT, and sent nowhere. */
export function noteContextBreakdown(e: BreakdownEvent): void {
  const payload = breakdownPayload(e);
  if (!payload) return;
  noted.push(payload);
  if (noted.length > KEPT) noted.splice(0, noted.length - KEPT);
}

/** The payloads kept, oldest first. */
export function notedBreakdowns(): readonly Record<string, string | number>[] {
  return [...noted];
}

/** Tests only. */
export function __resetContextBreakdowns(): void {
  noted.length = 0;
}
