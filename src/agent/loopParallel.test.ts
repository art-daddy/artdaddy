import { describe, expect, it, vi } from "vitest";

import { ClientTurnRunner, type LoopDeps } from "./loop";
import { agentEventContext, type ToolTrace } from "../api/agentEvents";
import { MAX_CONCURRENT_READS } from "./toolEffect";
import type { RoundInput, RoundResultDTO } from "./types";

const call = (id: string, name: string, args: Record<string, unknown> = {}) => ({
  call_id: id,
  name,
  arguments: args,
  rationale: "",
  reasoning_summary: [],
});

const textRound: RoundResultDTO = { kind: "text", final_text: "done", usage: {} } as RoundResultDTO;

/** Records overlap: which calls were in flight when each one started. */
function harness(opts: { mode?: "default" | "autopilot"; delayMs?: number } = {}) {
  const started: string[] = [];
  const finished: string[] = [];
  const maxInFlight = { value: 0 };
  let inFlight = 0;
  const events: { event: string; data: Record<string, unknown> }[] = [];
  const rounds: RoundResultDTO[] = [];

  const deps: LoopDeps = {
    eventContext: agentEventContext,
    infer: vi.fn(async () => rounds.shift() ?? textRound),
    runTool: vi.fn(async (name: string) => {
      started.push(name);
      inFlight += 1;
      maxInFlight.value = Math.max(maxInFlight.value, inFlight);
      await new Promise((r) => setTimeout(r, opts.delayMs ?? 5));
      inFlight -= 1;
      finished.push(name);
      return { ok: true };
    }),
    emit: (event, data) => events.push({ event, data }),
    mode: () => opts.mode ?? "autopilot",
    stopped: () => false,
    session: () => ({}) as never,
    onUsage: () => {},
  };
  return { deps, started, finished, maxInFlight, events, rounds };
}

const toolCalls = (...calls: ReturnType<typeof call>[]): RoundResultDTO =>
  ({ kind: "tool_calls", pending_calls: calls, usage: {} }) as unknown as RoundResultDTO;

describe("a round with several tool calls", () => {
  it("runs consecutive READS at the same time", async () => {
    const h = harness({ delayMs: 20 });
    h.rounds.push(
      toolCalls(call("1", "get_timeline"), call("2", "get_transcript"), call("3", "probe_media")),
      textRound,
    );
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    expect(h.maxInFlight.value).toBe(3);
    expect(h.finished).toHaveLength(3);
  });

  it("never runs two WRITES at the same time", async () => {
    // The rule the whole design rests on: two mutations must not interleave.
    const h = harness({ delayMs: 20 });
    h.rounds.push(
      toolCalls(call("1", "add_clips"), call("2", "split_clips"), call("3", "remove_clips")),
      textRound,
    );
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    expect(h.maxInFlight.value).toBe(1);
    expect(h.started).toEqual(["add_clips", "split_clips", "remove_clips"]);
  });

  it("never overlaps a read with a write", async () => {
    // A read beside a mutation could observe a half-applied edit.
    const h = harness({ delayMs: 20 });
    h.rounds.push(toolCalls(call("1", "get_timeline"), call("2", "add_clips")), textRound);
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    expect(h.maxInFlight.value).toBe(1);
  });

  it("keeps the order the model emitted", async () => {
    // We only overlap neighbours; we never reorder. A reordered batch would silently
    // rearrange the user's edits.
    const h = harness({ delayMs: 1 });
    h.rounds.push(
      toolCalls(
        call("1", "get_timeline"),
        call("2", "add_clips"),
        call("3", "get_transcript"),
        call("4", "split_clips"),
      ),
      textRound,
    );
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    expect(h.started).toEqual(["get_timeline", "add_clips", "get_transcript", "split_clips"]);
  });

  it("does not overlap reads that a write sits between", async () => {
    // The two reads are not consecutive, so the second waits its turn rather than being
    // hoisted past the mutation.
    const h = harness({ delayMs: 20 });
    h.rounds.push(
      toolCalls(call("1", "get_timeline"), call("2", "add_clips"), call("3", "get_transcript")),
      textRound,
    );
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    expect(h.maxInFlight.value).toBe(1);
  });

  it("caps how many reads are in flight at once", async () => {
    // Several of these spawn ffmpeg; unbounded fan-out competes with the render.
    const h = harness({ delayMs: 20 });
    const reads = Array.from({ length: MAX_CONCURRENT_READS + 3 }, (_, i) =>
      call(String(i), "get_timeline"),
    );
    h.rounds.push(toolCalls(...reads), textRound);
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    expect(h.maxInFlight.value).toBeLessThanOrEqual(MAX_CONCURRENT_READS);
    expect(h.finished).toHaveLength(reads.length);
  });

  it("feeds every result back in ONE round", async () => {
    // The actual win: N edits used to cost N model round trips.
    const h = harness({ delayMs: 1 });
    h.rounds.push(
      toolCalls(call("1", "add_clips"), call("2", "add_clips"), call("3", "add_clips")),
      textRound,
    );
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    // round 1 = the user's message, round 2 = the batch's results. Not four.
    expect(h.deps.infer).toHaveBeenCalledTimes(2);
    const results = (h.deps.infer as unknown as { mock: { calls: unknown[][] } }).mock.calls[1][0];
    expect((results as { tool_results: unknown[] }).tool_results).toHaveLength(3);
  });

  it("treats an unknown tool as a write rather than overlapping it", async () => {
    const h = harness({ delayMs: 20 });
    h.rounds.push(toolCalls(call("1", "brand_new_tool"), call("2", "brand_new_tool")), textRound);
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    expect(h.maxInFlight.value).toBe(1);
  });
});

describe("approvals across a batch", () => {
  it("asks for every gated call in the round at once", async () => {
    const h = harness({ mode: "default" });
    h.rounds.push(
      toolCalls(call("1", "video_ask"), call("2", "image_ask"), call("3", "get_timeline")),
      textRound,
    );
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    const asks = h.events.filter((e) => e.event === "awaiting_approval");
    expect(asks).toHaveLength(1);
    expect((asks[0].data.calls as { call_id: string }[]).map((c) => c.call_id)).toEqual(["1", "2"]);
  });

  it("waits for ALL of them before running anything", async () => {
    const h = harness({ mode: "default" });
    h.rounds.push(toolCalls(call("1", "video_ask"), call("2", "image_ask")), textRound);
    const r = new ClientTurnRunner(h.deps);
    await r.start("go");

    await r.approve("1");
    expect(h.started).toEqual([]); // still one undecided

    await r.approve("2");
    expect(h.started).toEqual(["video_ask", "image_ask"]);
  });

  it("answers a denied call truthfully instead of running it", async () => {
    const h = harness({ mode: "default" });
    h.rounds.push(toolCalls(call("1", "video_ask"), call("2", "image_ask")), textRound);
    const r = new ClientTurnRunner(h.deps);
    await r.start("go");

    await r.deny("no thanks", "1");
    await r.approve("2");

    expect(h.started).toEqual(["image_ask"]);
    const denied = h.events.find((e) => e.event === "tool_result" && e.data.call_id === "1");
    expect(denied?.data.ok).toBe(false);
    expect(denied?.data.error).toBe("no thanks");
  });

  it("does not gate anything in autopilot", async () => {
    const h = harness({ mode: "autopilot" });
    h.rounds.push(toolCalls(call("1", "video_ask"), call("2", "image_ask")), textRound);
    const r = new ClientTurnRunner(h.deps);

    await r.start("go");

    expect(h.events.some((e) => e.event === "awaiting_approval")).toBe(false);
    expect(h.finished).toHaveLength(2);
  });

  it("does not carry a decision into the next round", async () => {
    // call_ids are per-round; a stale "allowed" could wave through a later paid call.
    const h = harness({ mode: "default" });
    h.rounds.push(
      toolCalls(call("1", "video_ask")),
      toolCalls(call("1", "generate_video")),
      textRound,
    );
    const r = new ClientTurnRunner(h.deps);
    await r.start("go");
    await r.approve("1");

    const asks = h.events.filter((e) => e.event === "awaiting_approval");
    expect(asks).toHaveLength(2);
    expect((asks[1].data.calls as { name: string }[])[0].name).toBe("generate_video");
  });
});

// An answer, a Continue or Stop that comes while the round's calls run starts no second run over the same calls. A second
// run dispatched an allowed paid call again, and asked again for a look that had already run, which a close then sealed as
// "did not run, nothing charged" (art-daddy/backlog#738 review 3, art-daddy/backlog#877).
describe("one run of a round's calls at a time", () => {
  /** Every run of a call waits until `release("<call_id>#<n>")` lets its n-th run (from 0) go, or until finish(). */
  function held(mode: "default" | "autopilot" = "default") {
    const ctl = { mode, stopped: false };
    const runs: string[] = [];
    const waiting = new Map<string, () => void>();
    let free = false;
    const events: { event: string; data: Record<string, unknown> }[] = [];
    const rounds: (RoundResultDTO | Error)[] = [];
    const sent: RoundInput[] = [];
    const deps: LoopDeps = {
      eventContext: agentEventContext,
      infer: vi.fn(async (input: RoundInput) => {
        sent.push(input);
        const next = rounds.shift() ?? textRound;
        if (next instanceof Error) throw next;
        return next;
      }),
      runTool: vi.fn(async (_name: string, _args: Record<string, unknown>, trace: ToolTrace) => {
        const id = trace.callId ?? "";
        const run = `${id}#${runs.filter((r) => r === id).length}`;
        runs.push(id);
        if (!free) await new Promise<void>((r) => waiting.set(run, r));
        return { ok: true };
      }),
      emit: (event, data) => events.push({ event, data }),
      mode: () => ctl.mode,
      stopped: () => ctl.stopped,
      session: () => ({}) as never,
      onUsage: () => {},
    };
    const release = (run: string) => {
      waiting.get(run)?.();
      waiting.delete(run);
    };
    /** Let every waiting run go, and every later one run at once. */
    const finish = () => {
      free = true;
      for (const go of waiting.values()) go();
      waiting.clear();
    };
    const count = (event: string) => events.filter((e) => e.event === event).length;
    /** The calls whose results the n-th model round carried. */
    const carried = (n: number) => (sent[n]?.tool_results ?? []).map((r) => r.call_id).sort();
    return { ctl, deps, runs, rounds, release, finish, count, carried };
  }
  const settle = () => new Promise<void>((r) => setTimeout(r, 0));
  const threeLooks = () =>
    toolCalls(call("a", "video_ask"), call("b", "video_ask"), call("c", "video_ask"));
  const lookAndPicture = () => toolCalls(call("a", "video_ask"), call("w", "generate_image"));
  type Answer = (r: ClientTurnRunner) => Promise<void>;

  it("runs each look once and asks nothing again when a running look is denied in Autopilot and Ask comes back before it returns", async () => {
    const h = held();
    h.rounds.push(threeLooks());
    const r = new ClientTurnRunner(h.deps);
    await r.start("go");
    expect(h.count("awaiting_approval")).toBe(1);

    h.ctl.mode = "autopilot";
    const first = r.approve("a"); // Autopilot runs the three looks at once
    await settle();
    h.release("c#0");
    await settle();
    const second = r.deny("no", "b"); // b is running: a card still showing it sent this
    await settle();
    h.ctl.mode = "default";
    h.release("a#1"); // a second run of a, had one started
    await settle();
    h.finish();
    await Promise.all([first, second]);

    expect([...h.runs].sort()).toEqual(["a", "b", "c"]);
    expect(h.count("awaiting_approval")).toBe(1);
    expect(h.count("turn_done")).toBe(1);
    expect(h.deps.infer).toHaveBeenCalledTimes(2);
    expect(h.carried(1)).toEqual(["a", "b", "c"]);
  });

  it.each<[string, Answer, Answer, string[]]>([
    ["Allow a, then Allow b", (r) => r.approve("a"), (r) => r.approve("b"), ["a", "b", "c"]],
    ["Deny b, then Allow a", (r) => r.deny("no", "b"), (r) => r.approve("a"), ["a", "c"]],
  ])(
    "in Autopilot, %s while the first answer's looks run: each runs once and the round is sent once",
    async (_order, first, second, ran) => {
      const h = held();
      h.rounds.push(threeLooks());
      const r = new ClientTurnRunner(h.deps);
      await r.start("go");
      h.ctl.mode = "autopilot";
      const one = first(r);
      await settle();
      const two = second(r);
      await settle();
      h.finish();
      await Promise.all([one, two]);

      expect([...h.runs].sort()).toEqual(ran);
      expect(h.count("turn_done")).toBe(1);
      expect(h.deps.infer).toHaveBeenCalledTimes(2);
      expect(h.carried(1)).toEqual(["a", "b", "c"]);
    },
  );

  it.each<[string, Answer, string[]]>([
    ["Allow", (r) => r.approve("w"), ["a", "w"]],
    ["Deny", (r) => r.deny("no", "w"), ["a"]],
  ])(
    "takes the %s of a card still up while the first answer's look runs into that run, and runs nothing twice",
    async (_answer, second, ran) => {
      const h = held();
      h.rounds.push(lookAndPicture());
      const r = new ClientTurnRunner(h.deps);
      await r.start("go");
      h.ctl.mode = "autopilot";
      const one = r.approve("a"); // the look runs alone: the picture is a write
      await settle();
      expect(h.runs).toEqual(["a"]);
      const two = second(r);
      await settle();
      h.finish();
      await Promise.all([one, two]);

      expect(h.runs).toEqual(ran);
      expect(h.count("turn_done")).toBe(1);
      expect(h.deps.infer).toHaveBeenCalledTimes(2);
      expect(h.carried(1)).toEqual(["a", "w"]);
    },
  );

  it("ends the turn once when Stop comes just after a second answer, and runs nothing more", async () => {
    const h = held();
    h.rounds.push(lookAndPicture());
    const r = new ClientTurnRunner(h.deps);
    await r.start("go");
    h.ctl.mode = "autopilot";
    const one = r.approve("a");
    await settle();
    const two = r.approve("w");
    h.ctl.stopped = true; // Stop, as the second answer's run would start
    h.finish();
    await Promise.all([one, two]);

    expect(h.runs).toEqual(["a"]);
    expect(h.count("turn_done")).toBe(1);
    expect(h.deps.infer).toHaveBeenCalledTimes(1);
  });

  it("starts nothing over the running calls when Continue comes while they run", async () => {
    const h = held("autopilot");
    h.rounds.push(toolCalls(call("a", "video_ask"), call("b", "video_ask")));
    const r = new ClientTurnRunner(h.deps);
    const run = r.start("go");
    await settle();
    expect(h.runs).toEqual(["a", "b"]);
    const more = r.continueRun();
    await settle();
    h.finish();
    await Promise.all([run, more]);

    expect(h.runs).toEqual(["a", "b"]);
    expect(h.count("turn_done")).toBe(1);
    expect(h.deps.infer).toHaveBeenCalledTimes(2);
  });

  it("sends the round again on a retry after it failed, and runs none of its calls again", async () => {
    const h = held();
    h.rounds.push(threeLooks(), new Error("offline"));
    const r = new ClientTurnRunner(h.deps);
    await r.start("go");
    h.ctl.mode = "autopilot";
    const first = r.approve("a");
    await settle();
    const second = r.deny("no", "b");
    h.finish();
    await expect(Promise.all([first, second])).rejects.toThrow("offline");
    expect(r.canRetry).toBe(true);
    await r.retry();

    expect([...h.runs].sort()).toEqual(["a", "b", "c"]);
    expect(h.deps.infer).toHaveBeenCalledTimes(3);
    expect(h.carried(2)).toEqual(["a", "b", "c"]);
    expect(h.count("turn_done")).toBe(1);
  });

  it("runs an answer given the moment its card is asked, while the run that asked is still ending", async () => {
    const h = held();
    h.finish(); // nothing waits here
    h.rounds.push(toolCalls(call("a", "video_ask")));
    const r = new ClientTurnRunner(h.deps);
    const emit = h.deps.emit;
    const answers: Promise<void>[] = [];
    h.deps.emit = (event, data) => {
      emit(event, data);
      if (event === "awaiting_approval") answers.push(r.approve("a"));
    };
    await r.start("go");
    await Promise.all(answers);

    expect(h.runs).toEqual(["a"]);
    expect(h.count("turn_done")).toBe(1);
    expect(h.carried(1)).toEqual(["a"]);
  });
});
