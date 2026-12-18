// The record of an approval card kept with its chat (art-daddy/backlog#738). It comes back from disk, so it is trusted
// only in its exact shape, in the build and project that wrote it, while its turn has not moved on, and while the media
// its calls name is still there. The journey across a real close and reopen is in chatApprovalReopen.test.ts.
import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";

import type { PendingApproval } from "../api/types";
import type { Timeline } from "../timeline/model";
import type { Turn, TurnStatus } from "./chatTranscript";
import {
  askedCalls,
  currentBuild,
  isWaitingApproval,
  waitingFate,
  waitingMediaPresent,
  waitingRecord,
  type WaitingApproval,
} from "./waitingApproval";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

// The generated ids are 1 to 4 characters long, so this one is never one of them.
const UNKNOWN = "not-a-call-of-this-round";

const value = fc.oneof(
  fc.string(),
  fc.integer(),
  fc.boolean(),
  fc.constant(null),
  fc.array(fc.string(), { maxLength: 3 }),
);
const callOf = (call_id: string): fc.Arbitrary<PendingApproval> =>
  fc.record({
    call_id: fc.constant(call_id),
    name: fc.constantFrom("video_ask", "video_find_moment", "generate_image", "library_op"),
    arguments: fc.dictionary(fc.constantFrom("media_ref", "question", "prompt", "n"), value),
    rationale: fc.string(),
    reasoning_summary: fc.array(fc.string(), { maxLength: 3 }),
  });

/** A record as a runner leaves one: the round's calls that have not run, the card asking about some of them (in any
 *  order), and the outputs of the round's calls that ran. */
const records: fc.Arbitrary<WaitingApproval> = fc
  .uniqueArray(fc.string({ minLength: 1, maxLength: 4 }), { minLength: 1, maxLength: 6 })
  .chain((ids) =>
    fc.integer({ min: 1, max: ids.length }).chain((n) =>
      fc.record({
        v: fc.constant(1 as const),
        build: fc.string(),
        project: fc.string({ minLength: 1 }),
        turn: fc.string({ minLength: 1 }),
        round: fc.integer({ min: 1, max: 2 ** 31 }),
        calls: fc.tuple(...ids.slice(0, n).map(callOf)),
        asked: fc.shuffledSubarray(ids.slice(0, n), { minLength: 1 }),
        results: fc.tuple(
          ...ids.slice(n).map((call_id) =>
            fc.record({
              call_id: fc.constant(call_id),
              name: fc.string(),
              result: fc.dictionary(fc.constantFrom("ok", "error", "answer"), value),
            }),
          ),
        ),
      }),
    ),
  );

/** Each breaks one thing a record must hold. */
const breaks: Array<[string, (r: Any) => void]> = [
  ["another version", (r) => (r.v = 2)],
  ["no version", (r) => delete r.v],
  ["a build that is not text", (r) => (r.build = 3)],
  ["no project", (r) => (r.project = "")],
  ["no turn", (r) => delete r.turn],
  ["round 0", (r) => (r.round = 0)],
  ["a round that is not whole", (r) => (r.round = 1.5)],
  ["a round past the exact integers", (r) => (r.round = 2 ** 53)],
  ["a round written as text", (r) => (r.round = String(r.round))],
  ["no calls", (r) => (r.calls = [])],
  ["calls that are not a list", (r) => (r.calls = { ...r.calls })],
  ["a call twice", (r) => r.calls.push({ ...r.calls[0] })],
  ["a call with no id", (r) => (r.calls[0].call_id = "")],
  ["a call with no name", (r) => delete r.calls[0].name],
  ["arguments that are a list", (r) => (r.calls[0].arguments = [])],
  ["no arguments", (r) => (r.calls[0].arguments = null)],
  ["no rationale", (r) => delete r.calls[0].rationale],
  ["a reasoning summary that is not text", (r) => (r.calls[0].reasoning_summary = [1])],
  ["nothing asked", (r) => (r.asked = [])],
  ["an asked call that is not waiting", (r) => r.asked.push(UNKNOWN)],
  ["a call asked twice", (r) => r.asked.push(r.asked[0])],
  ["outputs that are not a list", (r) => (r.results = {})],
  [
    "an output for a call that has not run",
    (r) => r.results.push({ call_id: r.calls[0].call_id, name: r.calls[0].name, result: {} }),
  ],
  [
    "an output twice",
    (r) => r.results.push(...[1, 2].map(() => ({ call_id: UNKNOWN, name: "x", result: {} }))),
  ],
  [
    "an output that is not an object",
    (r) => r.results.push({ call_id: UNKNOWN, name: "x", result: "ok" }),
  ],
];

describe("isWaitingApproval", () => {
  it("trusts a record a runner leaves, before and after a trip through the chat's file", () => {
    fc.assert(
      fc.property(records, (rec) => {
        expect(isWaitingApproval(rec)).toBe(true);
        expect(isWaitingApproval(JSON.parse(JSON.stringify(rec)))).toBe(true);
      }),
      { numRuns: 300 },
    );
  });

  it("trusts nothing with one thing wrong", () => {
    fc.assert(
      fc.property(records, fc.constantFrom(...breaks), (rec, [, wreck]) => {
        const bad = structuredClone(rec);
        wreck(bad);
        expect(isWaitingApproval(bad)).toBe(false);
      }),
      { numRuns: 1000 },
    );
  });

  it("never throws on whatever a damaged file holds", () => {
    fc.assert(
      fc.property(fc.anything(), (v) => {
        expect(typeof isWaitingApproval(v)).toBe("boolean");
      }),
      { numRuns: 300 },
    );
  });
});

describe("waitingRecord", () => {
  it("keeps what the runner said when it asked, in the model's order, as a copy of its own", () => {
    fc.assert(
      fc.property(records, (rec) => {
        const said = structuredClone(rec);
        const event = {
          calls: askedCalls(said),
          round: said.round,
          batch: said.calls,
          results: said.results,
        };
        const got = waitingRecord(event, {
          build: rec.build,
          project: rec.project,
          turn: rec.turn,
        });
        const want = { ...rec, asked: askedCalls(rec).map((c) => c.call_id) };
        expect(got).toEqual(want);
        // The runner carries on with its own batch: nothing it does to it later reaches the record.
        said.calls[0].arguments.changed = true;
        said.results.push({ call_id: UNKNOWN, name: "x", result: {} });
        expect(got).toEqual(want);
      }),
      { numRuns: 200 },
    );
  });

  const ask = (call_id: string, args: Record<string, unknown> = {}): PendingApproval => ({
    call_id,
    name: "video_ask",
    arguments: args,
    rationale: "",
    reasoning_summary: [],
  });
  const at = { build: "b", project: "p1", turn: "t1" };
  const event = { calls: [ask("1")], round: 3, batch: [ask("1"), ask("2")], results: [] };
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;

  it.each<[string, Record<string, unknown>]>([
    ["no batch", { batch: undefined }],
    ["no round", { round: undefined }],
    ["no asked calls", { calls: undefined }],
    ["an asked call that is not in the batch", { calls: [ask(UNKNOWN)] }],
    ["no outputs", { results: undefined }],
    ["an argument a file cannot hold", { batch: [ask("1", { n: 1n }), ask("2")] }],
    ["an argument that holds itself", { batch: [ask("1", { cyclic }), ask("2")] }],
  ])("is no record when the event has %s", (_what, over) => {
    expect(waitingRecord({ ...event, ...over }, at)).toBeNull();
  });
});

describe("askedCalls", () => {
  it("lists each asked call once, in the order the model asked for them", () => {
    fc.assert(
      fc.property(records, (rec) => {
        const ids = askedCalls(rec).map((c) => c.call_id);
        expect([...ids].sort()).toEqual([...rec.asked].sort());
        const order = ids.map((id) => rec.calls.findIndex((c) => c.call_id === id));
        expect(order).toEqual([...order].sort((a, b) => a - b));
      }),
      { numRuns: 200 },
    );
  });
});

describe("waitingFate", () => {
  const turn = (id: string, over: Partial<Turn> = {}): Turn => ({
    id,
    userText: "",
    attachments: [],
    parts: [],
    status: "interrupted",
    ...over,
  });

  const situations = fc.record({
    last: fc.boolean(),
    undone: fc.boolean(),
    status: fc.constantFrom<TurnStatus>("interrupted", "done", "error", "awaiting", "streaming"),
    answered: fc.constantFrom(null, "tool_call", "tool_result"),
    sameBuild: fc.boolean(),
    noBuild: fc.boolean(),
    sameProject: fc.boolean(),
    noProject: fc.boolean(),
  });

  it("brings a card back only to its own turn, build and project, and drops one whose turn moved on", () => {
    fc.assert(
      fc.property(records, situations, (rec, s) => {
        const r = { ...rec, build: s.noBuild ? "" : `${rec.build}+` };
        const build = s.noBuild ? "" : s.sameBuild ? r.build : `${r.build}-other`;
        const projectId = s.noProject ? null : s.sameProject ? r.project : `${r.project}-copy`;
        // A call of an earlier round of the same turn ran and was answered; only the card's own calls count.
        const earlier = [
          { kind: "tool_call", call_id: UNKNOWN },
          { kind: "tool_result", call_id: UNKNOWN },
        ];
        const answer = s.answered ? [{ kind: s.answered, call_id: r.calls.at(-1)!.call_id }] : [];
        const own = turn(r.turn, {
          undone: s.undone,
          status: s.status,
          parts: [...earlier, ...answer],
        });
        const turns = s.last
          ? [turn("before", { status: "done" }), own]
          : [own, turn(`${r.turn}+`, { status: "done" })];

        const fate = waitingFate(r, turns, projectId, build);

        const movedOn = !s.last || s.undone || s.status !== "interrupted" || s.answered !== null;
        const itsOwn = !s.noBuild && s.sameBuild && !s.noProject && s.sameProject;
        expect(fate).toBe(movedOn ? "drop" : itsOwn ? "restore" : "lost");
      }),
      { numRuns: 1000 },
    );
  });

  it("drops a record when the chat has no turn at all", () => {
    fc.assert(
      fc.property(records, (rec) => {
        expect(waitingFate(rec, [], rec.project, rec.build)).toBe("drop");
      }),
      { numRuns: 50 },
    );
  });

  it("reads the build as this app's own when none is given", () => {
    const rec: WaitingApproval = {
      v: 1,
      build: currentBuild(),
      project: "p1",
      turn: "t1",
      round: 2,
      calls: [
        { call_id: "c1", name: "video_ask", arguments: {}, rationale: "", reasoning_summary: [] },
      ],
      asked: ["c1"],
      results: [],
    };
    expect(currentBuild()).not.toBe("");
    expect(waitingFate(rec, [turn("t1")], "p1")).toBe("restore");
    expect(waitingFate({ ...rec, build: `${rec.build} older` }, [turn("t1")], "p1")).toBe("lost");
  });
});

describe("waitingMediaPresent", () => {
  const call = (name: string, args: Record<string, unknown>): PendingApproval => ({
    call_id: `c-${name}`,
    name,
    arguments: args,
    rationale: "",
    reasoning_summary: [],
  });
  /** A library holding `present`, found by either door a tool uses. */
  function library(present: string[]) {
    const have = new Set(present);
    const find = async (ref: string) => (have.has(ref) ? `C:/proj/${ref}` : null);
    return { resolveMediaRef: vi.fn(find), resolveRef: vi.fn(find) };
  }
  const timeline = {
    fps: 30,
    tracks: [{ id: "v1", clips: [{ id: "clip1", media_ref: "library/a.mp4" }] }],
  } as unknown as Timeline;
  const readTimeline = () => vi.fn(async () => timeline);

  it.each(["video_ask", "video_find_moment"])(
    "%s: present only while the media it names is in the library",
    async (name) => {
      const store = library(["library/a.mp4"]);
      const read = readTimeline();
      expect(
        await waitingMediaPresent(store, [call(name, { media_ref: "library/a.mp4" })], read),
      ).toBe(true);
      expect(
        await waitingMediaPresent(store, [call(name, { media_ref: "library/b.mp4" })], read),
      ).toBe(false);
      expect(await waitingMediaPresent(store, [call(name, {})], read)).toBe(false);
      // A clip is looked up on the timeline and stands for its own media.
      expect(await waitingMediaPresent(store, [call(name, { clip_id: "clip1" })], read)).toBe(true);
      expect(await waitingMediaPresent(store, [call(name, { clip_id: "gone" })], read)).toBe(false);
      expect(await waitingMediaPresent(library([]), [call(name, { clip_id: "clip1" })], read)).toBe(
        false,
      );
    },
  );

  it("counts a link as missing without looking it up: the tool refuses links", async () => {
    const store = library(["https://youtu.be/x"]);
    for (const link of ["https://youtu.be/x", "http://example.com/a.mp4", "youtube.com/watch?v=1"])
      expect(
        await waitingMediaPresent(store, [call("video_ask", { media_ref: link })], readTimeline()),
      ).toBe(false);
    expect(store.resolveMediaRef).not.toHaveBeenCalled();
  });

  it("generate_image: every reference image must be there, and a list the tool would refuse is missing", async () => {
    const store = library(["library/a.png", "library/b.png"]);
    const read = readTimeline();
    const gen = (refs: unknown) => [
      call("generate_image", { prompt: "x", reference_images: refs }),
    ];
    expect(await waitingMediaPresent(store, gen(undefined), read)).toBe(true);
    expect(await waitingMediaPresent(store, gen(["library/a.png", " library/b.png "]), read)).toBe(
      true,
    );
    expect(await waitingMediaPresent(store, gen(["library/a.png", "library/c.png"]), read)).toBe(
      false,
    );
    expect(await waitingMediaPresent(store, gen("library/a.png"), read)).toBe(false);
    expect(await waitingMediaPresent(store, gen(["library/a.png", ""]), read)).toBe(false);
  });

  it("generate_video: its first and last frames and its reference images must all be there", async () => {
    const store = library(["library/s.png", "library/e.png", "library/r.png"]);
    const read = readTimeline();
    const gen = (args: Record<string, unknown>) => [
      call("generate_video", { prompt: "x", ...args }),
    ];
    expect(await waitingMediaPresent(store, gen({}), read)).toBe(true);
    expect(
      await waitingMediaPresent(
        store,
        gen({
          start_frame: "library/s.png",
          end_frame: "library/e.png",
          reference_images: ["library/r.png"],
        }),
        read,
      ),
    ).toBe(true);
    expect(await waitingMediaPresent(store, gen({ start_frame: "library/x.png" }), read)).toBe(
      false,
    );
    expect(await waitingMediaPresent(store, gen({ end_frame: "library/x.png" }), read)).toBe(false);
    expect(
      await waitingMediaPresent(store, gen({ reference_images: ["library/x.png"] }), read),
    ).toBe(false);
  });

  it("needs nothing of a call that reads no library media", async () => {
    const store = library([]);
    const read = readTimeline();
    const calls = [
      call("library_op", { op: "delete", media_ref: "library/a.mp4" }),
      call("get_page_image", {}),
    ];
    expect(await waitingMediaPresent(store, calls, read)).toBe(true);
    expect(store.resolveMediaRef).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
  });

  it("reads the timeline once, however many clips the card names", async () => {
    const store = library(["library/a.mp4"]);
    const read = readTimeline();
    const calls = [
      call("video_ask", { clip_id: "clip1" }),
      { ...call("video_find_moment", { clip_id: "clip1" }), call_id: "c2" },
    ];
    expect(await waitingMediaPresent(store, calls, read)).toBe(true);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it("counts what cannot be looked at as missing", async () => {
    const broken = library(["library/a.mp4"]);
    broken.resolveMediaRef.mockRejectedValue(new Error("EIO"));
    expect(
      await waitingMediaPresent(
        broken,
        [call("video_ask", { media_ref: "library/a.mp4" })],
        readTimeline(),
      ),
    ).toBe(false);
    const unreadable = vi.fn(async (): Promise<Timeline> => {
      throw new Error("EIO");
    });
    expect(
      await waitingMediaPresent(
        library(["library/a.mp4"]),
        [call("video_ask", { clip_id: "clip1" })],
        unreadable,
      ),
    ).toBe(false);
  });
});
