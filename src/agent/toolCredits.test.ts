// What a chat's paid tools were charged (agent/toolCredits.ts): the chat's own calls tied to the project's record of each
// generation. The rule that must hold: the total is never smaller than what the chat's calls were charged; when the app does not
// know a charge, it is unknown (null), not a smaller number.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { PAID_TOOLS } from "./loop";
import {
  chatTotalCredits,
  GENERATION_TOOLS,
  paidToolCredits,
  type ChargedTurn,
  type GenerationRecord,
} from "./toolCredits";

const PAID = new Set([
  "generate_image",
  "generate_video",
  "generate_voiceover",
  "generate_music",
  "video_ask",
]);

/** A finished turn whose calls are `calls`: each a paid or free tool and what it answered. */
function turn(
  calls: { name: string; result?: Record<string, unknown> }[],
  status = "done",
): ChargedTurn {
  return {
    status,
    parts: calls.flatMap((c, i) => [
      { kind: "tool_call", call_id: `c${i}`, name: c.name, args: {} },
      ...(c.result ? [{ kind: "tool_result", call_id: `c${i}`, name: c.name, ...c.result }] : []),
    ]),
  };
}
const image = (ref: string) => ({
  name: "generate_image",
  result: { ok: true, status: "generating", assets: [{ media_ref: ref, kind: "image" }] },
});
const video = (ref: string) => ({
  name: "generate_video",
  result: { ok: true, status: "generating", media_ref: ref },
});
const done = (ref: string, charged: number | null | undefined): GenerationRecord => ({
  kind: "generation",
  status: "done",
  media_refs: [ref],
  ...(charged === undefined ? {} : { charged_credits: charged }),
});

describe("the credits of a chat's paid tools", () => {
  it("adds what a generation's order was charged to the rounds' credits: 1 and 24 make 25", () => {
    const tools = paidToolCredits([turn([image("media_gen_a")])], [done("media_gen_a", 24)], PAID);
    expect(tools).toBe(24);
    expect(chatTotalCredits(1, tools)).toBe(25);
  });

  it("finds a generation by any placeholder it made, also once only some of them landed", () => {
    const call = {
      name: "generate_image",
      result: {
        ok: true,
        status: "generating",
        assets: [{ media_ref: "media_gen_1" }, { media_ref: "media_gen_2" }],
      },
    };
    const record = {
      kind: "generation",
      status: "done",
      media_refs: ["media_gen_2"],
      charged_credits: 30,
    };
    expect(paidToolCredits([turn([call])], [record], PAID)).toBe(30);
  });

  it("counts nothing yet for a generation that is still running, and nothing for one refused before it went out", () => {
    const running = { kind: "generation", status: "running", media_refs: ["media_gen_r"] };
    const refused = { name: "generate_video", result: { ok: false, error: "no credit left" } };
    expect(paidToolCredits([turn([image("media_gen_r"), refused])], [running], PAID)).toBe(0);
  });

  it("is unknown when a generation's charge was not told, its record is gone, or the record cannot be read", () => {
    const turns = [turn([video("media_gen_v")])];
    expect(paidToolCredits(turns, [done("media_gen_v", null)], PAID)).toBeNull(); // the bill was not settled, or an inline answer
    expect(paidToolCredits(turns, [done("media_gen_v", undefined)], PAID)).toBeNull(); // a record from before charges were kept
    expect(paidToolCredits(turns, [done("media_gen_other", 5)], PAID)).toBeNull(); // its record is gone
    expect(paidToolCredits(turns, null, PAID)).toBeNull();
    expect(chatTotalCredits(1, null)).toBeNull();
    expect(chatTotalCredits(null, 24)).toBeNull();
  });

  it("is unknown once the chat ran a paid look, whose answer says nothing of credits", () => {
    const look = { name: "video_ask", result: { ok: true, answer: "a dog" } };
    expect(paidToolCredits([turn([look])], [], PAID)).toBeNull();
  });

  it("is unknown for a paid call a turn that is over never heard back from, and waits for one still running", () => {
    expect(
      paidToolCredits([turn([{ name: "generate_image" }], "interrupted")], [], PAID),
    ).toBeNull();
    expect(paidToolCredits([turn([{ name: "generate_image" }], "streaming")], [], PAID)).toBe(0);
    expect(paidToolCredits([turn([{ name: "video_ask" }], "awaiting")], [], PAID)).toBe(0);
  });

  it("ignores the tools that cost nothing, and takes no record but a generation's for a generation", () => {
    const free = { name: "add_clips", result: { ok: true, media_ref: "media_gen_x" } };
    const other = done("media_gen_x", 99);
    expect(paidToolCredits([turn([free])], [other], PAID)).toBe(0);
    const ledgerOnly = {
      kind: "export",
      status: "done",
      media_refs: ["media_gen_a"],
      charged_credits: 7,
    };
    expect(paidToolCredits([turn([image("media_gen_a")])], [ledgerOnly], PAID)).toBeNull();
  });
});

describe("the credits of a chat's paid tools, over any mix of generations", () => {
  const ref = fc
    .integer({ min: 0, max: 40 })
    .map((n) => `media_gen_${n.toString(16).padStart(12, "0")}`);
  const charge = fc.option(fc.double({ min: 0, max: 500, noNaN: true }), { nil: null });
  const generation = fc.record({ ref, charge, running: fc.boolean(), video: fc.boolean() });

  it("is the sum of what the chat's own generations were charged, or unknown when one is not known; others' never count", () => {
    fc.assert(
      fc.property(
        fc.uniqueArray(generation, { selector: (g) => g.ref, maxLength: 6 }),
        fc.uniqueArray(generation, { selector: (g) => g.ref, maxLength: 4 }),
        (mine, others) => {
          const theirs = others.filter((o) => !mine.some((m) => m.ref === o.ref));
          const turns = [turn(mine.map((g) => (g.video ? video(g.ref) : image(g.ref))))];
          const jobs: GenerationRecord[] = [...mine, ...theirs].map((g) => ({
            kind: "generation",
            status: g.running ? "running" : "done",
            media_refs: [g.ref],
            charged_credits: g.charge,
          }));
          const got = paidToolCredits(turns, jobs, PAID);
          const ended = mine.filter((g) => !g.running);
          if (ended.some((g) => g.charge === null)) expect(got).toBeNull();
          else
            expect(got).toBeCloseTo(
              ended.reduce((sum, g) => sum + (g.charge ?? 0), 0),
              6,
            );
        },
      ),
    );
  });
});

describe("the credits of a chat's paid tools, at the edges", () => {
  it("counts every generation tool the app has, each by what its order was charged", () => {
    // Every paid tool whose name says it generates is one whose order reports its charge: a new one left out would read as
    // unknown, and one listed that is not paid would never be asked about.
    const generating = [...PAID_TOOLS].filter((name) => name.startsWith("generate_"));
    expect(new Set(generating)).toEqual(new Set(GENERATION_TOOLS));
    for (const name of GENERATION_TOOLS) {
      const call = {
        name,
        result: { ok: true, status: "generating", media_ref: `media_gen_${name}` },
      };
      expect(
        paidToolCredits([turn([call])], [done(`media_gen_${name}`, 3)], PAID_TOOLS),
        name,
      ).toBe(3);
    }
  });

  it("is unknown for a record whose charge is not a count of credits, and counts a charge of nothing as known", () => {
    for (const odd of [-5, Number.NaN, Number.POSITIVE_INFINITY, "24"] as unknown[])
      expect(
        paidToolCredits(
          [turn([image("media_gen_a")])],
          [{ ...done("media_gen_a", 0), charged_credits: odd as number }],
          PAID,
        ),
        String(odd),
      ).toBeNull();
    // A failed order is never charged: its 0 is a known charge, not an unknown one.
    expect(paidToolCredits([turn([image("media_gen_a")])], [done("media_gen_a", 0)], PAID)).toBe(0);
  });

  it("reads placeholders only where a result names them, and matches a record by any it shares", () => {
    const odd = {
      name: "generate_image",
      result: {
        ok: true,
        status: "generating",
        assets: [null, { media_ref: 7 }, { media_ref: "media_gen_b" }],
      },
    };
    const wider = {
      kind: "generation",
      status: "done",
      media_refs: ["media_gen_b", "media_gen_c"],
      charged_credits: 4,
    };
    expect(paidToolCredits([turn([odd])], [wider], PAID)).toBe(4);
    const unnamed = {
      name: "generate_image",
      result: { ok: true, status: "generating", assets: [{ kind: "image" }] },
    };
    expect(paidToolCredits([turn([unnamed])], [], PAID)).toBe(0); // named nothing: nothing went out
  });

  it("pairs a call with its result by call id, and passes over parts that name neither", () => {
    const parts = [
      { kind: "tool_call", name: "add_clips" }, // no call id, not paid
      { kind: "tool_result", ok: true }, // no call id, no name
      { kind: "tool_call", call_id: "x", name: "generate_image" },
      {
        kind: "tool_result",
        call_id: "x",
        ok: true,
        status: "generating",
        media_ref: "media_gen_x",
      },
    ];
    const noRefs = { kind: "generation", status: "done", charged_credits: 9 } as GenerationRecord;
    expect(
      paidToolCredits([{ status: "done", parts }], [noRefs, done("media_gen_x", 2)], PAID),
    ).toBe(2);
    const unpaired = [{ kind: "tool_call", name: "generate_image" }];
    expect(paidToolCredits([{ status: "done", parts: unpaired }], [], PAID)).toBeNull();
  });
});
