// Pre-written answers of POST /inference/compact, the summary that stands in for a long chat's older turns
// (art-daddy/backlog#229). Built from the server's own code on its work/ctxw-server branch, never from memory:
//   - success: app.py `_compaction_outcome` -> {summary, summary_text, before_tokens, after_tokens, usage, credits?}
//     with `summary` from compaction.py `as_wire` (goal, requests_verbatim, earlier_requests, done, decisions, todo,
//     failed) and `summary_text` from compaction.py `render` (head line, goal, the person's words quoted, sections,
//     the tail line);
//   - errors: the server's envelope {"detail": {"error": <code>, "reason": ..., ...}} (errors.py `_envelope`):
//     402 credit_limit_reached, 409 nothing_to_compact, 413 context_too_long (+ input_tokens, window),
//     502 compaction_failed.
// `requests_verbatim` is what the person TYPED (the app sends `typed` per message), so a test passes the words it
// typed and checks the app shows them back word for word.

export interface CompactSummary {
  goal: string;
  requests_verbatim: string[];
  earlier_requests: string;
  done: string[];
  decisions: string[];
  todo: string[];
  failed: string[];
}

export interface CompactAnswer {
  summary: CompactSummary;
  summary_text: string;
  before_tokens: number;
  after_tokens: number;
  usage: {
    input_tokens?: number;
    output_tokens?: number;
    reasoning_tokens?: number;
    cached_tokens?: number;
    cost_usd?: number;
  };
  /** Booked credits; absent when the charge is not known. */
  credits?: number;
}

const HEAD =
  "[This chat was compacted: the summary below replaces its earlier turns. The person's own messages are quoted word for word.]";
const TAIL = "(The earlier conversation is kept in full by the app.)";

function section(title: string, lines: string[]): string {
  return `${title}\n${(lines.length ? lines : ["(none)"]).map((l) => `- ${l}`).join("\n")}`;
}

/** summary_text exactly as the server renders it (compaction.py `render`). `keptFrom` is how many of the person's
 *  oldest messages were summarized instead of quoted (0: every message quoted word for word). */
export function renderSummary(s: CompactSummary, keptFrom = 0): string {
  const parts = [HEAD];
  if (s.goal) parts.push(`Goal: ${s.goal}`);
  if (s.requests_verbatim.length)
    parts.push(
      "What the person asked, word for word, oldest first:\n\n" +
        s.requests_verbatim
          .map((m, i) => `${keptFrom + i + 1}. The person wrote:\n"""\n${m}\n"""`)
          .join("\n\n"),
    );
  if (keptFrom)
    parts.push(
      `Their first ${keptFrom} message${keptFrom !== 1 ? "s" : ""}, summarized: ` +
        (s.earlier_requests || "(not summarized)"),
    );
  parts.push(section("Decisions and preferences:", s.decisions));
  parts.push(section("Done so far:", s.done));
  parts.push(section("Still to do:", s.todo));
  parts.push(section("Tried and did not work:", s.failed));
  parts.push(TAIL);
  return parts.join("\n\n");
}

/** The mockup's summary (frame 7), with the person's own words supplied by the test. */
export function mockupSummary(typed: string[]): CompactSummary {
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

/** A compaction that worked: `before` and `after` in tokens (the mockup's 231K -> 47K), `credits` booked. */
export function compacted(
  typed: string[],
  o: {
    before?: number;
    after?: number;
    credits?: number | null;
    summary?: CompactSummary;
    keptFrom?: number;
  } = {},
): CompactAnswer {
  const summary = o.summary ?? mockupSummary(typed);
  const answer: CompactAnswer = {
    summary,
    summary_text: renderSummary(summary, o.keptFrom ?? 0),
    before_tokens: o.before ?? 231_000,
    after_tokens: o.after ?? 47_000,
    usage: {
      input_tokens: o.before ?? 231_000,
      output_tokens: 900,
      reasoning_tokens: 0,
      cached_tokens: Math.floor((o.before ?? 231_000) * 0.9),
      cost_usd: 0,
    },
  };
  if (o.credits !== null) answer.credits = o.credits ?? 2;
  return answer;
}

// ── The server's own choice of what is quoted (compaction.py `person_messages`, `plan`) ─────────────────────────────

/** About how many tokens of the person's own messages the server quotes word for word; past it the oldest are
 *  summarized (decision 6). The newest message is always quoted, however long. */
export const VERBATIM_BUDGET_TOKENS = 15_000;

/** The server's estimate of a text's tokens (token_estimate.py `text_tokens`: UTF-8 bytes / 4, rounded up). */
export function textTokens(text: string): number {
  return Math.ceil(Buffer.byteLength(text, "utf8") / 4);
}

/** Every message the person wrote, oldest first, as the server reads them from what the app sent: the `typed` words
 *  when present, else the message's text; a message the app wrote itself (`from_app`) and an undone turn are not the
 *  person's. */
export function personMessages(requests: unknown): string[] {
  const out: string[] = [];
  for (const req of Array.isArray(requests) ? requests : []) {
    if (!req || typeof req !== "object" || (req as { undone?: unknown }).undone) continue;
    const message = (req as { message?: Record<string, unknown> }).message;
    if (!message || message.from_app === true) continue;
    const text = typeof message.typed === "string" ? message.typed : message.text;
    if (typeof text === "string" && text.trim()) out.push(text);
  }
  return out;
}

/** What the server quotes and what it summarizes: the newest messages while they fit the budget (the newest always). */
export function planLikeServer(
  messages: string[],
  budget = VERBATIM_BUDGET_TOKENS,
): { verbatim: string[]; earlier: string[]; keptFrom: number } {
  let keptFrom = messages.length;
  let used = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const cost = textTokens(messages[i]);
    if (keptFrom < messages.length && used + cost > budget) break;
    used += cost;
    keptFrom = i;
  }
  return { verbatim: messages.slice(keptFrom), earlier: messages.slice(0, keptFrom), keptFrom };
}

/** The words the scripted model writes for the summarized oldest messages (its `earlier_requests`). */
export const EARLIER_SUMMARY =
  "EARLIER-REQUESTS-SUMMARY: the person first asked for a vertical promo and its pacing.";

/** The answer the real server would give to THIS request: the person's words taken from what the app sent, quoted or
 *  summarized by the server's own rule, the rest of the summary scripted. Use it as a function outcome:
 *  `cw.desk.next((body) => ({ kind: "ok", answer: compactedFor(body) }))`. */
export function compactedFor(
  body: Record<string, unknown>,
  o: { before?: number; after?: number; credits?: number | null } = {},
): CompactAnswer {
  const plan = planLikeServer(personMessages(body.requests));
  const summary = {
    ...mockupSummary(plan.verbatim),
    earlier_requests: plan.keptFrom ? EARLIER_SUMMARY : "",
  };
  return compacted(plan.verbatim, { ...o, summary, keptFrom: plan.keptFrom });
}

export interface HttpError {
  status: number;
  body: { detail: Record<string, unknown> };
}

/** 502: the vendor failed otherwise; the chat is unchanged. */
export function compactionFailed(errorCode = ""): HttpError {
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

/** 409: the chat has no tool round yet. */
export function nothingToCompact(): HttpError {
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

/** 413: even the summary request did not fit the window (the vendor refused it twice, free). */
export function compactTooLong(inputTokens = 301_000, window = 272_000): HttpError {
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

/** 402: out of credits, as any paid route answers (server `_require_credits`). */
export function compactOutOfCredits(used = 500, limit = 500): HttpError {
  return {
    status: 402,
    body: { detail: { error: "credit_limit_reached", scope: "user", used, limit } },
  };
}
