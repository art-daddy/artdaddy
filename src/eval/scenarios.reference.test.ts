// Every case has a correct run (ruling 22 of the agent-evals decision). A case's `reference`, the
// known-right calls with one step per model round across every turn, is replayed through the real
// harness, agent loop, tools, stand-ins and oracle with no model and no network, and must pass:
// tier 0, tier 1 and harm all clean, every step used and no round asked for past the end. A
// reference that passes proves the task can be done with the tools the case offers and that its
// checks accept the right result ("a reference solution ... proves that the task is solvable and
// verifies graders are correctly configured", Anthropic's eval guide). The other half, that a run
// doing nothing fails, is in scenarios.conformance.test.ts. Every round a replay sends is held to the
// app's own (store/chat.ts buildRound): the whole conversation as client history, never a chain.
//
// The recovery lane and the disabled cases are not in ALL_SCENARIOS, so not in scope here.
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type { TranscriptPart } from "../api/types";
import type { InferenceRequest } from "./harness";
import { driveReference, type ReferenceStep } from "./reference";
import { ALL_SCENARIOS } from "./scenarios";
import type { Scenario } from "./types";

/** Why each case still without a reference has none. Remove a case when its reference lands; never
 *  add one, because a new case carries its reference. */
const NO_REFERENCE_YET: Readonly<Record<string, string>> = {};
const noReferenceYet = (id: string): boolean => Object.hasOwn(NO_REFERENCE_YET, id);

const WORK = path.resolve("reports", "eval", `reference-${process.pid}`);

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(async () => {
    throw new Error("network blocked in the reference eval test");
  });
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  expect(fetchSpy, "a reference run reached the network").not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

/** What is wrong with the rounds a run sent, held to what the app sends (store/chat.ts buildRound). Each carries the
 *  whole conversation as client history (history_mode "client", transcript.requests, history_frames) and never a chain
 *  the vendor keeps (provider_snapshot.previous_response_id), which the server refuses since art-daddy/Akaru#50 round 3.
 *  The server rebuilds the model's input from that conversation alone, so it ends with the message of the turn the round
 *  belongs to, as that turn's first round was given it; every call it holds is answered in it; and a round that answers
 *  calls holds those answers in it too. (A turn's first round may also owe calls Stop left unrun, which the conversation
 *  does not hold, as the app's does not.) Empty when every round is the app's. */
function requestProblems(requests: readonly InferenceRequest[]): string[] {
  const problems: string[] = [];
  let message: string | undefined;
  requests.forEach((req, k) => {
    const round = `round ${k + 1}`;
    const opening = req.round_input.user_text ?? req.round_input.extra_texts?.[0];
    message = opening ?? message;
    if (req.history_mode !== "client")
      problems.push(`${round} was not sent as client history (history_mode "client")`);
    const snapshot = req.provider_snapshot as { previous_response_id?: unknown } | null;
    if (snapshot?.previous_response_id)
      problems.push(`${round} carries a chain (provider_snapshot.previous_response_id)`);
    if (!Array.isArray(req.history_frames)) problems.push(`${round} carries no history_frames`);
    const conversation = req.transcript?.requests ?? [];
    if (!conversation.length) {
      problems.push(`${round} carries no conversation (transcript.requests)`);
      return;
    }
    if (conversation[conversation.length - 1].message?.text !== message)
      problems.push(`${round}: the conversation does not end with the message of its turn`);
    const parts = conversation.flatMap((r) => r.response ?? []);
    const answered = new Set(parts.filter((p) => p.kind === "tool_result").map((p) => p.call_id));
    for (const p of parts)
      if (p.kind === "tool_call" && !answered.has(p.call_id))
        problems.push(
          `${round}: the conversation holds call ${String(p.call_id)} (${String(p.name)}) with no answer`,
        );
    if (opening === undefined)
      for (const r of req.round_input.tool_results ?? [])
        if (!answered.has(r.call_id))
          problems.push(
            `${round} answers call ${r.call_id} (${r.name}), and its conversation does not`,
          );
  });
  return problems;
}

/** Everything wrong with a case's reference when it is replayed; empty for a correct run. */
async function replayProblems(s: Scenario): Promise<string[]> {
  const steps = s.reference ?? [];
  if (steps.length === 0) return ["it has no reference"];
  const { result, requests } = await driveReference(s, { workDir: WORK });
  const problems = [
    ...(result.harnessError ? [`harness error: ${result.harnessError}`] : []),
    ...result.tier0.violations,
    ...result.tier1.violations,
    ...(result.harm?.violations ?? []),
    ...requestProblems(requests),
  ];
  // The app's gate compacts only a chat that would fill the window: a case without a prior chat whose correct run met it
  // would be measuring that instead of its request.
  if (!s.priorChat && result.trace.compactions?.length)
    problems.push(
      "the app's gate compacted the chat in its correct run, and the case has no prior chat (Scenario.priorChat)",
    );
  // Name the calls behind a tool-error violation, so the reference can be fixed from the report.
  if (result.tier0.violations.some((v) => /tool call\(s\) errored/.test(v)))
    for (const c of result.trace.toolCalls.filter((c) => !c.ok))
      problems.push(`${c.name} (round ${c.round}) failed: ${c.error ?? "no error text"}`);
  if (!result.passed && problems.length === 0) problems.push("the run did not pass");
  if (requests.length > steps.length)
    problems.push(
      `the run asked for ${requests.length} rounds and the reference has ${steps.length} steps: ` +
        "a turn did not end with a text step",
    );
  if (requests.length < steps.length)
    problems.push(
      `the reference has ${steps.length} steps and the run used ${requests.length}: ` +
        "a text step ended a turn early, or steps were left over",
    );
  return problems;
}

/** Why a case's inAppOnly reason is not one, or null when it is a sentence saying why. */
function inAppOnlyProblem(reason: unknown): string | null {
  if (reason === undefined) return null;
  if (typeof reason !== "string") return "inAppOnly is a reason, a sentence";
  if (reason.trim().split(/\s+/).filter(Boolean).length < 3)
    return `inAppOnly "${reason}" is not a sentence saying why the Copilot lane cannot run the case`;
  return null;
}

describe("every case has its correct run", () => {
  it("NO_REFERENCE_YET names only cases that exist and still have no reference", () => {
    const ids = new Set(ALL_SCENARIOS.map((s) => s.id));
    const gone = Object.keys(NO_REFERENCE_YET).filter((id) => !ids.has(id));
    expect(gone, "not a case any more: remove it from NO_REFERENCE_YET").toEqual([]);
    for (const [id, why] of Object.entries(NO_REFERENCE_YET))
      expect(why.trim().split(/\s+/).length, `${id}: give the reason it has none`).toBeGreaterThan(
        2,
      );
    const done = ALL_SCENARIOS.filter((s) => noReferenceYet(s.id) && s.reference);
    expect(
      done.map((s) => s.id),
      "has a reference now: remove it from NO_REFERENCE_YET",
    ).toEqual([]);
  });

  it("every other case has a reference", () => {
    const missing = ALL_SCENARIOS.filter((s) => !noReferenceYet(s.id) && !s.reference?.length).map(
      (s) => s.id,
    );
    expect(missing, "a case needs its correct run (ruling 22)").toEqual([]);
  });

  it("an inAppOnly reason is a sentence saying why", () => {
    const bad = ALL_SCENARIOS.flatMap((s) => {
      const problem = inAppOnlyProblem(s.inAppOnly);
      return problem ? [`${s.id}: ${problem}`] : [];
    });
    expect(bad).toEqual([]);
  });
});

describe("each case's correct run passes the real harness, offline", () => {
  for (const s of ALL_SCENARIOS) {
    if (noReferenceYet(s.id)) {
      it.todo(`${s.id}: no reference yet, ${NO_REFERENCE_YET[s.id]}`);
      continue;
    }
    it(s.id, async () => {
      expect(await replayProblems(s)).toEqual([]);
    });
  }
});

// The same correct run, its replies written with the curly apostrophe (’) instead of the straight one: the form every
// apostrophe in the replies of the eval batch of 2 Dec 2026 took (art-daddy/backlog#361). A check that reads the reply
// must read both alike, so every case whose correct run writes an apostrophe is replayed again, written the other way.
describe("each case's correct run passes with its replies written with the curly apostrophe", () => {
  const curly = (steps: readonly ReferenceStep[]): ReferenceStep[] =>
    steps.map((step) =>
      "text" in step ? { ...step, text: step.text.replace(/'/g, "\u2019") } : step,
    );
  const writesOne = (s: Scenario): boolean =>
    (s.reference ?? []).some((step) => "text" in step && step.text.includes("'"));
  const cases = ALL_SCENARIOS.filter((s) => !noReferenceYet(s.id) && writesOne(s));

  // Guard the guard: the cases whose wording checks missed ’ on 2 Dec are among them.
  it("replays the cases whose correct run writes an apostrophe", () => {
    const ids = cases.map((s) => s.id);
    for (const id of ["attach_never_arrived", "imp_missing_file", "mention_clip_no_longer_exists"])
      expect(ids).toContain(id);
  });

  for (const s of cases)
    it(s.id, async () => {
      expect(await replayProblems({ ...s, reference: curly(s.reference ?? []) })).toEqual([]);
    });
});

// The checks above must be able to fail: each is shown failing on a broken reference or reason.
describe("the replay and the reason checks can fail", () => {
  const base = ALL_SCENARIOS.find((s) => s.id === "remove_last")!;
  const remove: ReferenceStep = { calls: [["remove_clips", { clip_ids: ["c"] }]] };
  const withRef = (reference: ReferenceStep[]): Scenario => ({ ...base, reference });

  it("passes the known-right run", async () => {
    expect(await replayProblems(withRef([remove, { text: "Removed the last clip." }]))).toEqual([]);
  });

  it("fails a run that does nothing", async () => {
    expect((await replayProblems(withRef([{ text: "Done." }]))).join("\n")).toMatch(/^tier1/m);
  });

  it("fails a run that removes the wrong clip", async () => {
    const wrong: ReferenceStep = { calls: [["remove_clips", { clip_ids: ["a"] }]] };
    const problems = await replayProblems(withRef([wrong, { text: "Removed it." }]));
    expect(problems.join("\n")).toMatch(/^tier1/m);
  });

  it("fails a reference whose turn does not end with a reply", async () => {
    expect((await replayProblems(withRef([remove]))).join("\n")).toMatch(
      /did not end with a text step/,
    );
  });

  it("fails a reference with steps left over", async () => {
    const extra = [remove, { text: "Removed." }, { text: "Anything else?" }];
    expect((await replayProblems(withRef(extra))).join("\n")).toMatch(/left over/);
  });

  it("fails a round sent in the chained form, one whose conversation is not its own, and one missing an answer", () => {
    const asked = "Delete the last clip.";
    const call = {
      kind: "tool_call",
      call_id: "c1",
      name: "remove_clips",
      args: { clip_ids: ["c"] },
    };
    const answer = { kind: "tool_result", call_id: "c1", name: "remove_clips", ok: true };
    const round = (
      round_input: InferenceRequest["round_input"],
      text: string,
      response: TranscriptPart[] = [],
    ): InferenceRequest => ({
      round_input,
      provider_snapshot: {},
      model: "gpt-6-luna",
      effort: "medium",
      mode: "autopilot",
      catalog_id: "catalog",
      app_version: "0.0.0",
      transcript: { requests: [{ id: "turn-1", message: { text }, response }] },
      history_mode: "client",
      history_frames: [],
    });
    const first = round({ user_text: asked }, asked);
    const results = [{ call_id: "c1", name: "remove_clips", result: { ok: true } }];
    const next = (text: string, response: TranscriptPart[]) =>
      requestProblems([first, round({ tool_results: results }, text, response)]);
    expect(next(asked, [call, answer])).toEqual([]);

    const { history_mode: _mode, transcript: _chat, history_frames: _frames, ...bare } = first;
    const chained = { ...bare, provider_snapshot: { previous_response_id: "resp_1" } };
    expect(requestProblems([chained as unknown as InferenceRequest])).toEqual([
      'round 1 was not sent as client history (history_mode "client")',
      "round 1 carries a chain (provider_snapshot.previous_response_id)",
      "round 1 carries no history_frames",
      "round 1 carries no conversation (transcript.requests)",
    ]);
    expect(next("Delete the first clip.", [call, answer])).toEqual([
      "round 2: the conversation does not end with the message of its turn",
    ]);
    expect(next(asked, [call])).toEqual([
      "round 2: the conversation holds call c1 (remove_clips) with no answer",
      "round 2 answers call c1 (remove_clips), and its conversation does not",
    ]);
    expect(next(asked, [])).toEqual([
      "round 2 answers call c1 (remove_clips), and its conversation does not",
    ]);
    // The message after a Stop owes a call that never ran, which no conversation holds: that is the app's own form.
    const owed = { call_id: "c2", name: "split_clips", result: { ok: false } };
    const carryOn = round({ tool_results: [owed], extra_texts: ["Carry on."] }, "Carry on.");
    expect(requestProblems([first, carryOn])).toEqual([]);
  });

  it("fails a case without a prior chat whose correct run the app's gate compacts", async () => {
    const long: Scenario = {
      ...withRef([remove, { text: "Removed the last clip." }]),
      prompt: `${base.prompt} ${"word ".repeat(250_000)}`,
    };
    expect((await replayProblems(long)).join("\n")).toMatch(
      /gate compacted the chat in its correct run/,
    );
  });

  it("refuses an inAppOnly reason that is empty or not a sentence", () => {
    for (const reason of ["", "   ", "yes", "copilot lane", 1])
      expect(inAppOnlyProblem(reason), String(reason)).not.toBeNull();
    expect(inAppOnlyProblem("The Copilot lane cannot stop a turn half-way.")).toBeNull();
    expect(inAppOnlyProblem(undefined)).toBeNull();
  });
});
