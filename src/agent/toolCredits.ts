// What this chat's paid tools were charged, for the context ring's "Credits used by this chat" (art-daddy/backlog#229; the
// review of art-daddy/artdaddy#180, finding 3). A round's own credits come with the round (agent/contextWindow.ts); a paid tool
// is charged apart from it. The chat's own record of its calls says which paid tools it ran and, for a generation, which
// placeholders it made; the project's record of that generation (project/jobLedger.ts) says what its order was charged
// (tools/genJobs.ts). A paid tool whose charge the app is not told, or whose record is gone, makes the total unknown: never a
// smaller number than the chat was charged.

import { isNotRunAnswer, isStartedAnswer } from "../lib/stopped";

/** The paid tools whose order reports what they were charged. */
export const GENERATION_TOOLS: ReadonlySet<string> = new Set([
  "generate_image",
  "generate_video",
  "generate_voiceover",
  "generate_music",
]);

/** What the project's record of a generation says. */
export interface GenerationRecord {
  kind: string;
  status: string;
  /** The placeholders it fills. */
  media_refs?: readonly string[];
  /** What its order was charged; null when the app was not told; absent on a record from before it was kept. */
  charged_credits?: number | null;
}

/** A turn as the chat keeps it: its status and its parts (the calls and their results among them). */
export interface ChargedTurn {
  status?: string;
  parts: ReadonlyArray<{ kind: string; [field: string]: unknown }>;
}

const isCredits = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v) && v >= 0;

/** The placeholders a generation's result names: they are made when its order goes out, one per output. */
function placeholdersOf(result: Record<string, unknown>): string[] {
  const refs: string[] = [];
  if (typeof result.media_ref === "string") refs.push(result.media_ref);
  if (Array.isArray(result.assets))
    for (const asset of result.assets) {
      const ref = (asset as { media_ref?: unknown } | null)?.media_ref;
      if (typeof ref === "string") refs.push(ref);
    }
  return refs;
}

/** What this chat's paid tools (`paid`) were charged in all, or null when the app does not know a charge.
 *
 *  - A generation that went out counts what its record says it was charged; while it runs it counts nothing yet (nothing is
 *    charged before its result is stored). One that was refused before going out names no placeholder and cost nothing.
 *  - Any other paid tool (a paid look at a picture or a video) is unknown: its answer says nothing of credits.
 *  - A call the chat answered itself, never run (a new message replaced its approval card), cost nothing.
 *  - A call the chat answered itself as one that had started and never came back (a new message after a Stop that its
 *    tool did not hear) may have been charged: unknown.
 *  - A call the chat never heard back from, in a turn that is over, may have been charged: unknown.
 *  - `jobs` null: the project's record cannot be read (yet), so a generation's charge is not known. */
export function paidToolCredits(
  turns: readonly ChargedTurn[],
  jobs: readonly GenerationRecord[] | null,
  paid: ReadonlySet<string>,
): number | null {
  let total = 0;
  for (const turn of turns) {
    const results = new Map<string, Record<string, unknown>>();
    for (const part of turn.parts)
      if (part.kind === "tool_result") results.set(String(part.call_id ?? ""), part);
    for (const part of turn.parts) {
      if (part.kind !== "tool_call") continue;
      const name = String(part.name ?? "");
      if (!paid.has(name)) continue;
      const result = results.get(String(part.call_id ?? ""));
      if (!result) {
        if (turn.status === "streaming" || turn.status === "awaiting") continue;
        return null;
      }
      if (isNotRunAnswer(result)) continue;
      if (isStartedAnswer(result)) return null;
      if (!GENERATION_TOOLS.has(name)) return null;
      const refs = placeholdersOf(result);
      if (refs.length === 0) continue;
      if (!jobs) return null;
      const job = jobs.find(
        (j) => j.kind === "generation" && (j.media_refs ?? []).some((ref) => refs.includes(ref)),
      );
      if (!job) return null;
      if (job.status === "running") continue;
      if (!isCredits(job.charged_credits)) return null;
      total += job.charged_credits;
    }
  }
  return total;
}

/** The chat's credits: its rounds' and its paid tools', or null when either is not known. */
export function chatTotalCredits(rounds: number | null, tools: number | null): number | null {
  return rounds === null || tools === null ? null : rounds + tools;
}
