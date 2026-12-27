// compaction.ts's rules over any chat: transcripts built from the parts the agent loop writes (loop.ts), with the app's
// own tool names (toolEffect.ts) and paid tools (loop.ts), holding compactions in force, taken back, malformed or in a
// turn taken back. What the rules expect is worked out here from the chat as built, not from the module.
import fc from "fast-check";
import { isDeepStrictEqual } from "node:util";
import { describe, expect, it } from "vitest";

import type { TranscriptPart } from "../api/types";
import { buildRequests, requestsForHistory, type Turn } from "../store/chatTranscript";
import {
  BULKY_CHARS,
  CARRY_MAX_CHARS,
  COMPACTION_PART,
  FRAME_TOKENS,
  carriedRequests,
  clearableReads,
  compactionOf,
  contextBreakdown,
  estimateTokens,
  filesRead,
  historyView,
  requestUnits,
  stableJson,
  utf8Length,
  type Calibration,
  type CompactionPart,
} from "./compaction";
import { PAID_TOOLS } from "./loop";
import { STATE_BLOCK_MARK } from "./stateBlock";
import { MUTATING_TOOLS, READ_ONLY_TOOLS } from "./toolEffect";

type Part = TranscriptPart;

const isPaid = (tool: string) => PAID_TOOLS.has(tool);
/** The reads of the whole project, one thing whatever their input (the rule, written down here on its own). */
const WHOLE_PROJECT = new Set(["get_project_state", "get_timeline", "inspect_timeline"]);
/** Starts every output, so a stub that kept any of it shows. */
const OUTPUT = "OUTPUT-OF-";

interface CallSpec {
  tool: string;
  args: Record<string, unknown>;
  size: number;
  frames: number;
  refused: boolean;
  ok: boolean;
  answered: boolean;
  legacy: boolean;
}

interface CompactionSpec {
  method: "cleared" | "summary";
  cleared: number[];
  undone: boolean;
  form: "ok" | "no_id" | "bad_method" | "cleared_number" | "no_text";
}

interface TurnSpec {
  userText: string;
  calls: CallSpec[];
  text: string | null;
  reasoning: boolean;
  undone: boolean;
  stateBlock: boolean;
  compactions: CompactionSpec[];
}

/** A chat, and the compactions that ought to shape what it sends, in order: well formed, not taken back, and in a turn
 *  that is not taken back. */
interface Chat {
  turns: Turn[];
  active: { id: string; at: number; method: string; cleared: string[] }[];
}

// Mostly a few tools and inputs, so the same thing is often read twice; now and then any tool the agent has.
const toolName = fc.oneof(
  {
    weight: 4,
    arbitrary: fc.constantFrom(
      "get_timeline",
      "get_project_state",
      "inspect_media",
      "read_file",
      "video_ask",
      "add_clips",
    ),
  },
  { weight: 1, arbitrary: fc.constantFrom(...READ_ONLY_TOOLS, ...MUTATING_TOOLS) },
);

// The same input written with its keys the other way round is the same input.
const toolArgs = fc.constantFrom<Record<string, unknown>>(
  {},
  { media_ref: "m1" },
  { media_ref: "m2" },
  { media_ref: "m1", at: [1, 2] },
  { at: [1, 2], media_ref: "m1" },
  { start_frame: 0, end_frame: 300 },
);

const callSpec: fc.Arbitrary<CallSpec> = fc.record({
  tool: toolName,
  args: toolArgs,
  size: fc.constantFrom(0, 300, BULKY_CHARS - 80, BULKY_CHARS + 40, 3 * BULKY_CHARS),
  frames: fc.constantFrom(0, 0, 0, 1, 2),
  refused: fc.boolean(),
  ok: fc.constantFrom(true, true, true, false),
  answered: fc.constantFrom(true, true, true, true, false),
  legacy: fc.constantFrom(false, false, false, true),
});

const compactionSpec: fc.Arbitrary<CompactionSpec> = fc.record({
  method: fc.constantFrom<CompactionSpec["method"]>("cleared", "summary"),
  cleared: fc.array(fc.nat(40), { maxLength: 5 }),
  undone: fc.constantFrom(false, false, true),
  form: fc.constantFrom<CompactionSpec["form"]>(
    "ok",
    "ok",
    "ok",
    "no_id",
    "bad_method",
    "cleared_number",
    "no_text",
  ),
});

const turnSpec = (withCompactions: boolean): fc.Arbitrary<TurnSpec> =>
  fc.record({
    userText: fc.string({ maxLength: 16 }),
    calls: fc.array(callSpec, { maxLength: 4 }),
    text: fc.option(fc.string({ maxLength: 16 }), { nil: null }),
    reasoning: fc.boolean(),
    undone: fc.constantFrom(false, false, false, true),
    stateBlock: fc.boolean(),
    compactions: withCompactions
      ? fc.array(compactionSpec, { maxLength: 2 })
      : fc.constant<CompactionSpec[]>([]),
  });

/** A tool's answer as the chat keeps it: the result spread for the chat and, unless the chat is older than that, whole
 *  under model_result; with the frames the model was shown. */
function resultPart(id: string, spec: CallSpec): Part {
  const out = { ok: spec.ok, text: `${OUTPUT}${id}|${"r".repeat(spec.size)}` };
  const frame_refs = Array.from({ length: spec.frames }, (_, i) => ({
    path: `frames/${id}_${i}.jpg`,
    caption: `@${i}s`,
    ...(spec.refused ? { refused: true } : {}),
  }));
  return {
    ...out,
    kind: "tool_result",
    call_id: id,
    name: spec.tool,
    ...(spec.legacy ? {} : { model_result: out }),
    ...(frame_refs.length ? { frame_refs } : {}),
  };
}

function compactionPart(spec: CompactionSpec, id: string, cleared: string[]): Part {
  const part: Record<string, unknown> = {
    kind: COMPACTION_PART,
    id,
    method: spec.method,
    trigger: "auto",
    cleared,
    before_tokens: 231_000,
    after_tokens: 47_000,
    ...(spec.method === "summary"
      ? {
          summary_text: `[SUMMARY ${id}]`,
          carried: ["the first request"],
          files_read: [{ path: "brief.pdf", kind: "pdf" }],
          state_block: `${STATE_BLOCK_MARK} (summary)]`,
        }
      : {}),
    ...(spec.undone ? { undone: true } : {}),
  };
  if (spec.form === "no_id") delete part.id;
  if (spec.form === "bad_method") part.method = "squash";
  if (spec.form === "cleared_number") part.cleared = [...cleared, 7];
  if (spec.form === "no_text") Object.assign(part, { method: "summary", summary_text: "  " });
  return part as Part;
}

function build(specs: TurnSpec[], prefix = "call_"): Chat {
  const calls = specs.reduce((n, s) => n + s.calls.length, 0);
  const active: Chat["active"] = [];
  let n = 0;
  let k = 0;
  const turns = specs.map((s, at): Turn => {
    const parts: Part[] = [];
    if (s.reasoning)
      parts.push({ kind: "reasoning_item", id: `rs_${at}`, encrypted_content: "gAAAA", round: 1 });
    for (const spec of s.calls) {
      const id = `${prefix}${++n}`;
      parts.push({ kind: "tool_call", call_id: id, name: spec.tool, args: spec.args, round: 1 });
      if (spec.answered) parts.push(resultPart(id, spec));
    }
    for (const spec of s.compactions) {
      const id = `k${++k}`;
      const cleared = spec.cleared.map((i) => `${prefix}${(i % Math.max(1, calls)) + 1}`);
      parts.push(compactionPart(spec, id, cleared));
      if (!s.undone && !spec.undone && spec.form === "ok")
        active.push({ id, at, method: spec.method, cleared });
    }
    if (s.text !== null) parts.push({ kind: "text", text: s.text });
    return {
      id: `t${at}`,
      userText: s.userText,
      attachments: [],
      parts,
      status: "done",
      undone: s.undone,
      ...(s.stateBlock ? { stateBlock: `${STATE_BLOCK_MARK} - read for you]\n{"at":${at}}` } : {}),
    };
  });
  return { turns, active };
}

const plainChats = fc.array(turnSpec(false), { maxLength: 6 }).map((specs) => build(specs));
const compactedChats = fc
  .array(turnSpec(true), { minLength: 1, maxLength: 6 })
  .map((specs) => build(specs));

/** By the rules: where the turns sent in full begin, the summary in force, and every output cleared. */
function inForce(chat: Chat): { keptFrom: number; summary: string | null; cleared: Set<string> } {
  const last = chat.active.filter((a) => a.method === "summary").at(-1);
  return {
    keptFrom: last?.at ?? 0,
    summary: last?.id ?? null,
    cleared: new Set(chat.active.flatMap((a) => a.cleared)),
  };
}

interface SentRead {
  id: string;
  tool: string;
  args: unknown;
  bulky: boolean;
  /** The read worked: only a later read that worked replaces an older one. */
  ok: boolean;
}

/** By the rules: the free reads the model is sent, oldest first. From the summary's turn on, none in a turn taken back,
 *  none already cleared. */
function sentReads(chat: Chat): SentRead[] {
  const { keptFrom, cleared } = inForce(chat);
  const reads: SentRead[] = [];
  for (const t of chat.turns.slice(keptFrom)) {
    if (t.undone) continue;
    const calls = new Map<string, Part>();
    for (const p of t.parts) {
      const id = String(p.call_id);
      if (p.kind === "tool_call") calls.set(id, p);
      if (p.kind !== "tool_result" || cleared.has(id)) continue;
      const c = calls.get(id);
      const tool = String(c?.name);
      if (!c || !READ_ONLY_TOOLS.has(tool) || isPaid(tool)) continue;
      const shown = p.model_result ?? { ok: p.ok, text: p.text };
      const refs = Array.isArray(p.frame_refs) ? (p.frame_refs as { refused?: boolean }[]) : [];
      const bulky = JSON.stringify(shown).length >= BULKY_CHARS || refs.some((r) => !r.refused);
      reads.push({
        id,
        tool,
        args: c.args,
        bulky,
        ok: (shown as { ok?: unknown }).ok !== false,
      });
    }
  }
  return reads;
}

const sameThing = (a: SentRead, b: SentRead) =>
  a.tool === b.tool && (WHOLE_PROJECT.has(a.tool) || isDeepStrictEqual(a.args, b.args));

describe("historyView: rules for any chat", () => {
  it("sends a chat that holds no compaction exactly as it is", () => {
    fc.assert(
      fc.property(plainChats, ({ turns }) => {
        const view = historyView(turns);
        expect(view.turns).toBe(turns);
        expect(view.lead).toBeNull();
        expect(view.summary).toBeNull();
        expect(view.keptFrom).toBe(0);
      }),
      { numRuns: 100 },
    );
  });

  it("keeps the turns from the latest summary in force, the person's words unchanged and in order", () => {
    fc.assert(
      fc.property(compactedChats, (chat) => {
        const { keptFrom, summary } = inForce(chat);
        const view = historyView(chat.turns);
        expect(view.keptFrom).toBe(keptFrom);
        expect(view.summary?.id ?? null).toBe(summary);
        const words = (t: Turn) => [t.id, t.userText, t.stateBlock, t.undone];
        expect(view.turns.map(words)).toEqual(chat.turns.slice(keptFrom).map(words));
        if (summary === null) expect(view.lead).toBeNull();
        else expect(view.lead?.message?.text).toContain(`[SUMMARY ${summary}]`);
      }),
      { numRuns: 150 },
    );
  });

  it("stubs exactly the outputs a compaction in force cleared, with no picture and no output", () => {
    fc.assert(
      fc.property(compactedChats, (chat) => {
        const { keptFrom, cleared } = inForce(chat);
        const before = JSON.stringify(chat.turns);
        const view = historyView(chat.turns);
        view.turns.forEach((sent, i) => {
          const original = chat.turns[keptFrom + i].parts.filter((p) => p.kind !== COMPACTION_PART);
          expect(sent.parts).toHaveLength(original.length);
          sent.parts.forEach((part, j) => {
            const was = original[j];
            if (was.kind !== "tool_result" || !cleared.has(String(was.call_id))) {
              expect(part).toEqual(was);
              return;
            }
            expect(Object.keys(part).sort()).toEqual(["call_id", "kind", "model_result", "name"]);
            expect(part).toMatchObject({
              kind: "tool_result",
              call_id: was.call_id,
              name: was.name,
            });
            const shown = part.model_result as Record<string, unknown>;
            expect(Object.keys(shown).sort()).toEqual(["cleared", "ok"]);
            expect(shown.ok).toBe(was.ok !== false);
            expect(JSON.stringify(part)).not.toContain(OUTPUT);
            expect(JSON.stringify(part)).not.toContain("frames/");
          });
        });
        // The chat itself keeps everything.
        expect(JSON.stringify(chat.turns)).toBe(before);
      }),
      { numRuns: 150 },
    );
  });

  it("sends the same as without them for compactions taken back, malformed or in a turn taken back", () => {
    fc.assert(
      fc.property(compactedChats, (chat) => {
        const kept = new Set(chat.active.map((a) => a.id));
        const onlyInForce = chat.turns.map((t) => ({
          ...t,
          parts: t.parts.filter((p) => p.kind !== COMPACTION_PART || kept.has(String(p.id))),
        }));
        const all = historyView(chat.turns);
        const some = historyView(onlyInForce);
        expect(all.keptFrom).toBe(some.keptFrom);
        expect(all.lead).toEqual(some.lead);
        expect(buildRequests(all.turns)).toEqual(buildRequests(some.turns));
      }),
      { numRuns: 150 },
    );
  });

  it("never changes what was sent before when a turn without a compaction is added", () => {
    fc.assert(
      fc.property(compactedChats, turnSpec(false), (chat, next) => {
        const added = { ...build([next], "next_").turns[0], id: "t-next" };
        const before = historyView(chat.turns);
        const after = historyView([...chat.turns, added]);
        expect(after.lead).toEqual(before.lead);
        expect(after.keptFrom).toBe(before.keptFrom);
        expect(buildRequests(after.turns.slice(0, -1))).toEqual(buildRequests(before.turns));
      }),
      { numRuns: 100 },
    );
  });

  it("never throws on parts that do not read", () => {
    const loose = fc.record(
      {
        kind: fc.constantFrom(
          COMPACTION_PART,
          "tool_call",
          "tool_result",
          "text",
          "error",
          "reasoning_item",
        ),
        id: fc.oneof(fc.string({ maxLength: 4 }), fc.anything()),
        method: fc.oneof(fc.constantFrom("cleared", "summary"), fc.anything()),
        cleared: fc.oneof(fc.array(fc.constantFrom("c1", "c2"), { maxLength: 3 }), fc.anything()),
        summary_text: fc.oneof(fc.string({ maxLength: 4 }), fc.anything()),
        undone: fc.anything(),
        // Ids and names are text in any transcript the app wrote; a number or nothing stands for a damaged one.
        call_id: fc.oneof(fc.constantFrom("c1", "c2"), fc.integer(), fc.constant(null)),
        name: fc.oneof(
          fc.constantFrom("get_timeline", "read_file"),
          fc.integer(),
          fc.constant(null),
        ),
        args: fc.anything(),
        model_result: fc.anything(),
        frame_refs: fc.anything(),
        partial: fc.boolean(),
      },
      { requiredKeys: ["kind"] },
    );
    fc.assert(
      fc.property(fc.array(fc.array(loose, { maxLength: 5 }), { maxLength: 5 }), (raw) => {
        const turns = raw.map((parts, i): Turn => ({
          id: `t${i}`,
          userText: "",
          attachments: [],
          parts: parts as Part[],
          status: "done",
        }));
        expect(() => historyView(turns)).not.toThrow();
        expect(() => clearableReads(turns, isPaid)).not.toThrow();
        expect(() => filesRead(turns)).not.toThrow();
      }),
      { numRuns: 200 },
    );
  });

  // BUG, fails today: compactionOf (compaction.ts:100) passes a summary's other fields through unchecked, and leadText,
  // carriedRequests and filesRead throw on them (the examples are in compaction.test.ts, "a summary part whose other
  // fields do not read").
  it("never throws on a summary whose other fields do not read, and carries forward only text", () => {
    const other = fc.record(
      {
        carried: fc.anything(),
        carried_dropped: fc.anything(),
        files_read: fc.anything(),
        state_block: fc.anything(),
        summary: fc.anything(),
      },
      { requiredKeys: [] },
    );
    const first: Turn = {
      id: "t0",
      userText: "make a teaser",
      attachments: [],
      parts: [],
      status: "done",
    };
    fc.assert(
      fc.property(other, (extra) => {
        const part: Part = {
          kind: COMPACTION_PART,
          id: "s1",
          method: "summary",
          cleared: [],
          summary_text: "Goal: a teaser.",
          ...extra,
        };
        expect(() => historyView([first, { ...first, id: "t1", parts: [part] }])).not.toThrow();
        const c = compactionOf(part);
        if (!c) return;
        const { carried, dropped } = carriedRequests(c);
        expect(carried.every((text) => typeof text === "string")).toBe(true);
        expect(Number.isFinite(dropped) && dropped >= 0).toBe(true);
        expect(filesRead([], c.files_read ?? []).every((f) => typeof f.path === "string")).toBe(
          true,
        );
      }),
      { numRuns: 200 },
    );
  });
});

describe("compactionOf: rules for anything read from disk", () => {
  it("never throws, and takes only a part of its kind with a usable id, method and cleared list", () => {
    const shaped = fc.record(
      {
        kind: fc.constantFrom(COMPACTION_PART, "text", "tool_result"),
        id: fc.oneof(fc.string({ maxLength: 4 }), fc.anything()),
        method: fc.oneof(fc.constantFrom("cleared", "summary"), fc.anything()),
        cleared: fc.oneof(fc.array(fc.string({ maxLength: 4 }), { maxLength: 3 }), fc.anything()),
        summary_text: fc.oneof(fc.string({ maxLength: 4 }), fc.anything()),
        trigger: fc.oneof(fc.constantFrom("auto", "manual", "retry"), fc.anything()),
        before_tokens: fc.anything(),
        after_tokens: fc.anything(),
      },
      { requiredKeys: ["kind"] },
    );
    fc.assert(
      fc.property(fc.oneof(fc.anything(), fc.jsonValue(), shaped), (value) => {
        const c = compactionOf(value);
        if (c === null) return;
        expect((value as { kind?: unknown }).kind).toBe(COMPACTION_PART);
        expect(typeof c.id === "string" && c.id !== "").toBe(true);
        expect(["cleared", "summary"]).toContain(c.method);
        expect(c.cleared.every((id) => typeof id === "string")).toBe(true);
        expect(["auto", "manual", "retry"]).toContain(c.trigger);
        expect(Number.isFinite(c.before_tokens) && Number.isFinite(c.after_tokens)).toBe(true);
        if (c.method === "summary") expect(String(c.summary_text).trim()).not.toBe("");
      }),
      { numRuns: 300 },
    );
  });

  it("is null for anything that is not a compaction part", () => {
    fc.assert(
      fc.property(fc.oneof(fc.anything(), fc.jsonValue()), (value) => {
        if ((value as { kind?: unknown } | null | undefined)?.kind === COMPACTION_PART) return;
        expect(compactionOf(value)).toBeNull();
      }),
      { numRuns: 200 },
    );
  });
});

describe("clearableReads: rules for any chat", () => {
  it("never clears the latest read of a thing, a paid read, a write, a small read or a read not sent", () => {
    fc.assert(
      fc.property(compactedChats, (chat) => {
        const reads = sentReads(chat);
        for (const id of clearableReads(chat.turns, isPaid)) {
          const i = reads.findIndex((r) => r.id === id);
          expect(i, `${id} is a free read the model is sent`).toBeGreaterThanOrEqual(0);
          expect(reads[i].bulky, `${id} is bulky`).toBe(true);
          const later = reads.slice(i + 1).some((r) => sameThing(reads[i], r) && r.ok);
          expect(later, `${id} was read again later, and that read worked`).toBe(true);
        }
      }),
      { numRuns: 150 },
    );
  });

  it("clears every older bulky free read that a later read of the same thing replaced, oldest first", () => {
    fc.assert(
      fc.property(compactedChats, (chat) => {
        const reads = sentReads(chat);
        const replaced = reads.filter(
          (r, i) => r.bulky && reads.slice(i + 1).some((later) => sameThing(r, later) && later.ok),
        );
        expect(clearableReads(chat.turns, isPaid)).toEqual(replaced.map((r) => r.id));
      }),
      { numRuns: 150 },
    );
  });

  it("finds nothing left to clear right after a clearing", () => {
    fc.assert(
      fc.property(compactedChats, (chat) => {
        const ids = clearableReads(chat.turns, isPaid);
        const clearing: Part = {
          kind: COMPACTION_PART,
          id: "k-free",
          method: "cleared",
          trigger: "auto",
          cleared: ids,
          before_tokens: 0,
          after_tokens: 0,
        };
        const next: Turn = {
          id: "t-clear",
          userText: "",
          attachments: [],
          parts: [clearing],
          status: "done",
        };
        expect(clearableReads([...chat.turns, next], isPaid)).toEqual([]);
      }),
      { numRuns: 100 },
    );
  });
});

describe("estimateTokens: rules for any calibration", () => {
  const units = fc.double({ min: 0, max: 1e7, noNaN: true });
  const calibration: fc.Arbitrary<Calibration | null> = fc.oneof(
    fc.constant(null),
    fc.record({
      input_tokens: fc.integer({ min: 1, max: 2_000_000 }),
      units: fc.integer({ min: 1, max: 2_000_000 }),
    }),
    fc.record({
      input_tokens: fc.double({ min: 1e-3, max: 1e7, noNaN: true }),
      units: fc.double({ min: 1e-3, max: 1e7, noNaN: true }),
    }),
  );

  it("never makes a bigger request smaller", () => {
    fc.assert(
      fc.property(calibration, units, units, (cal, a, b) => {
        const [lo, hi] = a <= b ? [a, b] : [b, a];
        expect(estimateTokens(lo, cal)).toBeLessThanOrEqual(estimateTokens(hi, cal));
      }),
      { numRuns: 300 },
    );
  });

  it("gives back the real count for the request it measured, while that is within 4x of its units", () => {
    const measured = fc.integer({ min: 1, max: 5_000_000 }).chain((u) =>
      fc.record({
        units: fc.constant(u),
        input_tokens: fc.integer({ min: Math.ceil(u / 4), max: u * 4 }),
      }),
    );
    fc.assert(
      fc.property(measured, (cal) => {
        expect(estimateTokens(cal.units, cal)).toBe(cal.input_tokens);
      }),
      { numRuns: 300 },
    );
  });

  it("moves the units at most four times either way", () => {
    fc.assert(
      fc.property(calibration, units, (cal, u) => {
        const estimate = estimateTokens(u, cal);
        expect(estimate).toBeGreaterThanOrEqual(Math.round(u / 4));
        expect(estimate).toBeLessThanOrEqual(Math.round(u * 4));
      }),
      { numRuns: 300 },
    );
  });
});

// How the server that gets a round's request reads it (compaction.ts requestUnits): one that rebuilds the history reads
// the transcript and its pictures; an older one the transcript, the round's own input and its pictures; before a server
// has said which, the larger counts. Turns taken back, and the timelines a turn keeps, are never read.
describe("requestUnits: rules for any round's request", () => {
  const words = fc.string({ unit: "grapheme", maxLength: 300 });
  const asked = fc.record({
    id: fc.string({ maxLength: 8 }),
    message: fc.record({ text: words }),
    response: fc.array(fc.record({ kind: fc.constant("text"), text: words }), { maxLength: 3 }),
  });
  const pictures = fc.array(fc.constant({ kind: "image", b64: "AA==" }), { maxLength: 4 });
  const roundInput = fc.oneof(
    fc.constant(undefined),
    fc.record({ user_text: words }),
    fc.record({
      tool_results: fc.array(fc.record({ call_id: fc.string({ maxLength: 6 }), result: words }), {
        maxLength: 3,
      }),
    }),
  );
  const request = fc.record({
    requests: fc.array(asked, { maxLength: 5 }),
    round_input: roundInput,
    attachments: pictures,
    history_frames: pictures,
  });
  const bodyOf = (r: {
    requests: unknown[];
    round_input: unknown;
    attachments: unknown[];
    history_frames: unknown[];
  }) => ({
    transcript: { requests: r.requests },
    round_input: r.round_input,
    attachments: r.attachments,
    history_frames: r.history_frames,
  });
  const modes = ["client", "legacy", "unknown"] as const;

  it("counts a request no answer has said how it reads as the larger of the two readings", () => {
    fc.assert(
      fc.property(request, (r) => {
        const b = bodyOf(r);
        expect(requestUnits(b, "unknown")).toBe(
          Math.max(requestUnits(b, "client"), requestUnits(b, "legacy")),
        );
      }),
      { numRuns: 200 },
    );
  });

  it("never counts a turn taken back, or the timelines a turn keeps, however the request is read", () => {
    const takenBack = fc.record({
      id: fc.string({ maxLength: 8 }),
      message: fc.record({ text: words }),
      response: fc.constant([]),
      undone: fc.constant(true),
    });
    const timeline = fc.record({ timeline: fc.record({ notes: words }) });
    fc.assert(
      fc.property(
        request,
        fc.array(fc.tuple(fc.nat(6), takenBack), { maxLength: 3 }),
        fc.array(fc.tuple(fc.nat(6), timeline), { maxLength: 3 }),
        (r, inserted, kept) => {
          const requests: unknown[] = r.requests.map((q) => ({ ...q }));
          for (const [at, checkpoint] of kept)
            if (requests.length)
              requests[at % requests.length] = {
                ...(requests[at % requests.length] as object),
                checkpoint,
              };
          for (const [at, q] of inserted) requests.splice(at % (requests.length + 1), 0, q);
          for (const mode of modes)
            expect(requestUnits(bodyOf({ ...r, requests }), mode)).toBe(
              requestUnits(bodyOf(r), mode),
            );
        },
      ),
      { numRuns: 200 },
    );
  });

  it("counts the round's own input and pictures only for an older server, and the history's pictures only for one that rebuilds the history", () => {
    fc.assert(
      fc.property(request, words, pictures, (r, more, extra) => {
        const grown = bodyOf({
          ...r,
          round_input: { user_text: more, before: r.round_input ?? null },
          attachments: [...r.attachments, ...extra],
        });
        expect(requestUnits(grown, "client")).toBe(requestUnits(bodyOf(r), "client"));
        expect(requestUnits(grown, "legacy")).toBeGreaterThanOrEqual(
          requestUnits(bodyOf(r), "legacy") + extra.length * FRAME_TOKENS,
        );
        const framed = bodyOf({ ...r, history_frames: [...r.history_frames, ...extra] });
        expect(requestUnits(framed, "legacy")).toBe(requestUnits(bodyOf(r), "legacy"));
        expect(requestUnits(framed, "client")).toBe(
          requestUnits(bodyOf(r), "client") + extra.length * FRAME_TOKENS,
        );
      }),
      { numRuns: 200 },
    );
  });
});

describe("carriedRequests: rules for any earlier summary", () => {
  const request = fc.oneof(
    fc.string({ maxLength: 12 }),
    fc.integer({ min: 1, max: 40_000 }).map((n) => "w".repeat(n)),
  );

  it("carries the newest requests that fit, word for word and oldest first, and counts the rest as dropped", () => {
    fc.assert(
      fc.property(
        fc.array(request, { maxLength: 6 }),
        fc.array(request, { maxLength: 6 }),
        fc.nat(50),
        (carried, verbatim, before) => {
          const previous: CompactionPart = {
            kind: COMPACTION_PART,
            id: "s1",
            method: "summary",
            trigger: "auto",
            cleared: [],
            before_tokens: 0,
            after_tokens: 0,
            summary_text: "Goal: a teaser.",
            carried,
            carried_dropped: before,
            summary: {
              goal: "",
              requests_verbatim: verbatim,
              earlier_requests: "",
              done: [],
              decisions: [],
              todo: [],
              failed: [],
            },
          };
          const all = [...carried, ...verbatim];
          const out = carriedRequests(previous);
          const kept = out.carried.length;
          expect(out.carried).toEqual(all.slice(all.length - kept));
          const size = out.carried.reduce((n, text) => n + text.length, 0);
          expect(size).toBeLessThanOrEqual(CARRY_MAX_CHARS);
          // The next older one did not fit.
          if (kept < all.length)
            expect(size + all[all.length - kept - 1].length).toBeGreaterThan(CARRY_MAX_CHARS);
          expect(out.dropped).toBe(before + all.length - kept);
        },
      ),
      { numRuns: 200 },
    );
  });
});

describe("filesRead: rules for any run of reads", () => {
  const readSpec = fc.record({
    path: fc.constantFrom("a.pdf", "b.docx", "notes.txt", "chat"),
    legacy: fc.boolean(),
    ok: fc.constantFrom(true, true, false),
    cleared: fc.constantFrom(false, false, true),
    undone: fc.constantFrom(false, false, true),
    answered: fc.constantFrom(true, true, true, false),
  });

  it("lists each file once, by its latest successful read and in that order, never the chat", () => {
    fc.assert(
      fc.property(fc.array(readSpec, { maxLength: 10 }), (specs) => {
        const turns = specs.map((s, i): Turn => {
          const id = `r${i}`;
          const out = { ok: s.ok, kind: "pdf", shown: `read ${i}` };
          const args = s.legacy ? { path_or_key: s.path } : { path: s.path };
          const parts: Part[] = [
            { kind: "tool_call", call_id: id, name: "read_file", args, round: 1 },
          ];
          if (s.answered)
            parts.push({
              ...out,
              kind: "tool_result",
              call_id: id,
              name: "read_file",
              model_result: s.cleared ? { ok: true, cleared: "[cleared]" } : out,
            });
          return {
            id: `t${i}`,
            userText: "",
            attachments: [],
            parts,
            status: "done",
            undone: s.undone,
          };
        });
        const latest = new Map<string, number>();
        specs.forEach((s, i) => {
          if (!s.undone && s.answered && s.ok && !s.cleared && s.path !== "chat") {
            latest.delete(s.path);
            latest.set(s.path, i);
          }
        });
        expect(filesRead(turns)).toEqual(
          [...latest].map(([path, i]) => ({ path, kind: "pdf", shown: `read ${i}` })),
        );
      }),
      { numRuns: 200 },
    );
  });
});

describe("contextBreakdown: rules for any chat", () => {
  const total = fc.oneof(
    fc.constant(0),
    fc.integer({ min: 1, max: 2_000_000 }),
    fc.double({ min: 0.5, max: 1e6, noNaN: true }),
  );
  const breakdownOf = (turns: Turn[], frames: number, toolsChars: number, real: number) => {
    const view = historyView(turns);
    const requests = [...(view.lead ? [view.lead] : []), ...requestsForHistory(view.turns)];
    return contextBreakdown({
      model: "gpt-6-luna",
      window: 272_000,
      requests,
      view,
      frames,
      toolsChars,
      total: real,
    });
  };

  it("is whole numbers that add up to the real count, and names only the model", () => {
    fc.assert(
      fc.property(
        compactedChats,
        fc.nat(60),
        fc.nat(200_000),
        total,
        (chat, frames, chars, real) => {
          const out = breakdownOf(chat.turns, frames, chars, real);
          const { model, ...counts } = out;
          expect(model).toBe("gpt-6-luna");
          expect(Object.keys(counts).sort()).toEqual([
            "conversation",
            "instructions",
            "other",
            "pictures",
            "project",
            "tools",
            "window",
          ]);
          for (const [key, n] of Object.entries(counts))
            expect(Number.isInteger(n), key).toBe(true);
          for (const key of [
            "instructions",
            "tools",
            "project",
            "conversation",
            "pictures",
          ] as const)
            expect(out[key], key).toBeGreaterThanOrEqual(0);
          const sum =
            out.instructions +
            out.tools +
            out.project +
            out.conversation +
            out.pictures +
            out.other;
          if (real > 0) expect(sum).toBe(Math.round(real));
          else expect(out.other).toBe(0);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("never gives the pictures fewer tokens for more pictures", () => {
    fc.assert(
      fc.property(compactedChats, fc.nat(40), fc.nat(40), total, (chat, x, y, real) => {
        const [lo, hi] = x <= y ? [x, y] : [y, x];
        const pictures = (frames: number) => breakdownOf(chat.turns, frames, 60_000, real).pictures;
        expect(pictures(lo)).toBeLessThanOrEqual(pictures(hi));
        expect(pictures(0)).toBe(0);
      }),
      { numRuns: 100 },
    );
  });
});

describe("utf8Length: rules for any text", () => {
  it("is the length of the text's UTF-8 encoding, lone surrogates included", () => {
    const codeUnit = fc.integer({ min: 0, max: 0xffff }).map((c) => String.fromCharCode(c));
    const edges = fc.constantFrom(
      "a",
      "\u007f",
      "\u0080",
      "\u07ff",
      "\u0800",
      "\ud7ff",
      "\ud800",
      "\udbff",
      "\udc00",
      "\udfff",
      "\ue000",
      "\uffff",
      "😀",
    );
    fc.assert(
      fc.property(
        fc.oneof(
          fc.string({ unit: codeUnit, maxLength: 40 }),
          fc.string({ unit: "binary", maxLength: 40 }),
          fc.string({ unit: edges, maxLength: 40 }),
        ),
        (text) => {
          expect(utf8Length(text)).toBe(new TextEncoder().encode(text).length);
        },
      ),
      { numRuns: 300 },
    );
  });
});

describe("stableJson: rules for any JSON", () => {
  /** The same value with every object's keys the other way round. */
  const reversed = (v: unknown): unknown =>
    Array.isArray(v)
      ? v.map(reversed)
      : v !== null && typeof v === "object"
        ? Object.fromEntries(
            Object.entries(v)
              .reverse()
              .map(([k, x]) => [k, reversed(x)]),
          )
        : v;

  it("does not depend on the order of an object's keys, and reads back as the same value", () => {
    fc.assert(
      fc.property(fc.jsonValue(), (value) => {
        expect(stableJson(reversed(value))).toBe(stableJson(value));
        expect(JSON.parse(stableJson(value))).toEqual(JSON.parse(JSON.stringify(value)));
      }),
      { numRuns: 300 },
    );
  });

  it("writes two different values differently", () => {
    fc.assert(
      fc.property(fc.jsonValue(), fc.jsonValue(), (a, b) => {
        const same = isDeepStrictEqual(
          JSON.parse(JSON.stringify(a)),
          JSON.parse(JSON.stringify(b)),
        );
        if (!same) expect(stableJson(a)).not.toBe(stableJson(b));
      }),
      { numRuns: 300 },
    );
  });
});
