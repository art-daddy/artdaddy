// What the server answers to POST /inference/compact, stood in for a scripted run (reference.ts), offline.
//
// The answer has the server's shape and quotes the person's own messages as the server does: word for word, from what
// the app sent as each message's `typed` (a message the app wrote, `from_app`, is never the person's), oldest first,
// the newest kept while they fit about 15,000 tokens (the newest always) and the older ones summarized. What a model
// would write (the goal, what was done, what is left) is fixed text, and the decisions are left empty: nothing here
// can remember a rule for the agent, so a replay in which the rule reaches the next round proves that the app and the
// server carry the person's words, never what a model recalls.
import type { CompactRequestBody } from "../agent/compactor";
import {
  DEFAULT_OVERHEAD_TOKENS,
  TEXT_BYTES_PER_TOKEN,
  historyUnits,
  utf8Length,
  type CompactionSummary,
} from "../agent/compaction";
import { RoundHttpError } from "../agent/failureCopy";

/** About how many tokens of the person's own messages the server keeps word for word. */
export const VERBATIM_BUDGET_TOKENS = 15_000;
/** What a stand-in summary reports it used and cost: a priced call, as the harness's budget requires. */
export const STAND_IN_OUTPUT_TOKENS = 400;
export const STAND_IN_COST_USD = 0.0004;
export const STAND_IN_CREDITS = 1;

/** The server's answer to a compaction. */
export interface CompactAnswer {
  summary: CompactionSummary;
  summary_text: string;
  before_tokens: number;
  after_tokens: number;
  usage: { input_tokens: number; output_tokens: number; cached_tokens: number; cost_usd: number };
  credits: number;
}

type Request = CompactRequestBody["requests"][number];

const isObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

const textTokens = (text: string): number => Math.ceil(utf8Length(text) / TEXT_BYTES_PER_TOKEN);

/** The requests the model sees: well-formed and not taken back. */
function applied(requests: readonly unknown[]): Request[] {
  return requests.filter((r): r is Request => isObject(r) && r.undone !== true);
}

/** Every message the person wrote, oldest first, word for word: the `typed` words when the app sent them, else the
 *  message's text. A message the app wrote itself is not the person's, and an empty one is nothing. */
export function personMessages(requests: readonly unknown[]): string[] {
  const out: string[] = [];
  for (const req of applied(requests)) {
    const message = req.message;
    if (!isObject(message) || message.from_app === true) continue;
    const text = typeof message.typed === "string" ? message.typed : message.text;
    if (typeof text === "string" && text.trim()) out.push(text);
  }
  return out;
}

/** How many requests had a tool round: a chat with none has nothing to compact. */
function toolRounds(requests: readonly Request[]): number {
  return requests.filter((r) =>
    (r.response ?? []).some((p) => p?.kind === "tool_call" || p?.kind === "tool_result"),
  ).length;
}

const HEAD =
  "[This chat was compacted: the summary below replaces its earlier turns. The person's own messages are " +
  "quoted word for word.]";
const TAIL = "(The earlier conversation is kept in full by the app.)";

function section(title: string, lines: readonly string[]): string {
  return `${title}\n${(lines.length ? lines : ["(none)"]).map((line) => `- ${line}`).join("\n")}`;
}

/** The summary as the model is shown it: the person's kept messages quoted word for word, then the sections. */
function render(summary: CompactionSummary, keptFrom: number): string {
  const parts = [HEAD];
  if (summary.goal) parts.push(`Goal: ${summary.goal}`);
  if (summary.requests_verbatim.length) {
    const quoted = summary.requests_verbatim.map(
      (message, i) => `${keptFrom + i + 1}. The person wrote:\n"""\n${message}\n"""`,
    );
    parts.push(`What the person asked, word for word, oldest first:\n\n${quoted.join("\n\n")}`);
  }
  if (keptFrom)
    parts.push(
      `Their first ${keptFrom} message${keptFrom === 1 ? "" : "s"}, summarized: ` +
        (summary.earlier_requests || "(not summarized)"),
    );
  parts.push(
    section("Decisions and preferences:", summary.decisions),
    section("Done so far:", summary.done),
    section("Still to do:", summary.todo),
    section("Tried and did not work:", summary.failed),
    TAIL,
  );
  return parts.join("\n\n");
}

/** The answer to one compaction. Throws the server's 409 (`nothing_to_compact`) for a chat with no tool round. */
export function compactStandIn(body: CompactRequestBody): CompactAnswer {
  const requests = applied(body.requests ?? []);
  const rounds = toolRounds(requests);
  if (!rounds) {
    const detail = {
      error: "nothing_to_compact",
      reason: "This chat has no tool round to compact yet.",
    };
    throw new RoundHttpError(409, "nothing_to_compact", JSON.stringify({ detail }));
  }
  const messages = personMessages(requests);
  let keptFrom = messages.length;
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const cost = textTokens(messages[i]);
    if (keptFrom < messages.length && used + cost > VERBATIM_BUDGET_TOKENS) break;
    used += cost;
    keptFrom = i;
  }
  const summary: CompactionSummary = {
    goal: "Go on with the edit the person is making in this chat.",
    requests_verbatim: messages.slice(keptFrom),
    earlier_requests: keptFrom ? `(a stand-in: ${keptFrom} older message(s) left out)` : "",
    done: [`Answered ${rounds} earlier request(s) with tools.`],
    decisions: [],
    todo: ["Answer the person's next message."],
    failed: [],
  };
  const summaryText = render(summary, keptFrom);
  const before = historyUnits(requests, body.history_frames?.length ?? 0);
  return {
    summary,
    summary_text: summaryText,
    before_tokens: before,
    after_tokens: DEFAULT_OVERHEAD_TOKENS + textTokens(summaryText),
    usage: {
      input_tokens: before,
      output_tokens: STAND_IN_OUTPUT_TOKENS,
      cached_tokens: 0,
      cost_usd: STAND_IN_COST_USD,
    },
    credits: STAND_IN_CREDITS,
  };
}
