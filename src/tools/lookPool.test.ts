import { describe, expect, it } from "vitest";
import fc from "fast-check";

import { startedForLook, type CommandResult, type CommandRunner } from "./command";
import { LOOK_SLOTS, LookPool, type LookRunTimes } from "./lookPool";

/** A runner whose processes end when the test says, and that records what ran and how many ran at once. */
function heldRunner() {
  const live: { name: string; end: (r?: CommandResult) => void; asLook: boolean }[] = [];
  const started: string[] = [];
  let atOnce = 0;
  let most = 0;
  const runner: CommandRunner = {
    run: (_program, args) => {
      const asLook = startedForLook();
      const name = args[0] ?? "";
      started.push(name);
      atOnce += 1;
      most = Math.max(most, atOnce);
      return new Promise<CommandResult>((resolve) => {
        live.push({
          name,
          asLook,
          end: (r = { code: 0, stdout: name, stderr: "" }) => {
            atOnce -= 1;
            resolve(r);
          },
        });
      });
    },
  };
  return {
    runner,
    live,
    started,
    most: () => most,
  };
}

/** Let every promise that can settle settle. */
const settle = async (): Promise<void> => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

describe("the app's one pool of look processes", () => {
  it("never runs more than its slots at once, starts every process in the order asked, and loses none, however they end", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 1, max: 6 }),
        fc.array(fc.nat(1000), { minLength: 1, maxLength: 40 }),
        async (slots, order) => {
          const pool = new LookPool(slots);
          const held = heldRunner();
          const run = pool.runner(held.runner);
          const asked = order.map((_, i) => `p${i}`);
          const results = asked.map((name) => run.run("ffmpeg", [name]));
          await settle();
          // End the running processes in an order the property picks, until all have run.
          for (let step = 0; held.live.length; step += 1) {
            const pick = order[step % order.length] % held.live.length;
            const [one] = held.live.splice(pick, 1);
            one.end();
            await settle();
            expect(pool.state().running).toBeLessThanOrEqual(slots);
          }
          const out = await Promise.all(results);
          expect(out.map((r) => r.stdout)).toEqual(asked);
          expect(held.started).toEqual(asked);
          expect(held.most()).toBe(Math.min(slots, asked.length));
          expect(pool.state()).toEqual({ running: 0, waiting: 0, looks: 0 });
        },
      ),
      { numRuns: 60 },
    );
  });

  it("starts each process as a look's, so the app runs it at full speed", async () => {
    const pool = new LookPool(2);
    const held = heldRunner();
    const done = pool.runner(held.runner).run("ffmpeg", ["frame"]);
    await settle();
    expect(held.live[0].asLook).toBe(true);
    // Outside the pool's start nothing is a look's.
    expect(startedForLook()).toBe(false);
    held.live[0].end();
    await done;
  });

  it("a look stopped while its process waits never starts it, and the slot it never took stays free", async () => {
    const pool = new LookPool(1);
    const held = heldRunner();
    const run = pool.runner(held.runner);
    const first = run.run("ffmpeg", ["first"]);
    const stop = new AbortController();
    const times: LookRunTimes[] = [];
    const waiting = pool
      .runner(held.runner, (t) => times.push(t))
      .run("ffmpeg", ["stopped"], stop.signal);
    const third = run.run("ffmpeg", ["third"]);
    await settle();
    expect(pool.state()).toMatchObject({ running: 1, waiting: 2 });
    stop.abort();
    expect(await waiting).toEqual({ code: -1, stdout: "", stderr: "cancelled" });
    expect(times).toEqual([{ wait_ms: expect.any(Number), run_ms: 0 }]);
    expect(pool.state()).toMatchObject({ running: 1, waiting: 1 });
    held.live.shift()!.end();
    await settle();
    expect(held.started).toEqual(["first", "third"]);
    held.live.shift()!.end();
    await Promise.all([first, third]);
    expect(pool.state()).toMatchObject({ running: 0, waiting: 0 });
  });

  it("a look already stopped starts nothing and waits for nothing", async () => {
    const pool = new LookPool(1);
    const held = heldRunner();
    const stop = new AbortController();
    stop.abort();
    const r = await pool.runner(held.runner).run("ffmpeg", ["x"], stop.signal);
    expect(r.stderr).toBe("cancelled");
    expect(held.started).toEqual([]);
    expect(pool.state().running).toBe(0);
  });

  it("gives the slot back when the process fails or the runner throws", async () => {
    const pool = new LookPool(1);
    const throwing: CommandRunner = {
      run: () => Promise.reject(new Error("spawn failed")),
    };
    await expect(pool.runner(throwing).run("ffmpeg", ["a"])).rejects.toThrow("spawn failed");
    const failing: CommandRunner = {
      run: async () => ({ code: 1, stdout: "", stderr: "Invalid data" }),
    };
    expect((await pool.runner(failing).run("ffmpeg", ["b"])).code).toBe(1);
    expect(pool.state()).toEqual({ running: 0, waiting: 0, looks: 0 });
    // And the pool still runs the next one.
    expect((await pool.runner(failing).run("ffmpeg", ["c"])).stderr).toBe("Invalid data");
  });

  it("tells each process's wait for a slot and its run on the pool's clock", async () => {
    let now = 0;
    const pool = new LookPool(1, () => now);
    const held = heldRunner();
    const times: LookRunTimes[] = [];
    const a = pool.runner(held.runner, (t) => times.push(t)).run("ffmpeg", ["a"]);
    const b = pool.runner(held.runner, (t) => times.push(t)).run("ffmpeg", ["b"]);
    await settle();
    now = 700;
    held.live.shift()!.end();
    await settle();
    now = 1000;
    held.live.shift()!.end();
    await Promise.all([a, b]);
    expect(times).toEqual([
      { wait_ms: 0, run_ms: 700 },
      { wait_ms: 700, run_ms: 300 },
    ]);
  });

  it("is one pool for the whole app: four looks of four lanes run four processes, not sixteen", async () => {
    const pool = new LookPool();
    const held = heldRunner();
    const looks = Array.from({ length: 4 }, (_, l) =>
      Promise.all(
        Array.from({ length: 4 }, (_, f) => pool.runner(held.runner).run("ffmpeg", [`l${l}f${f}`])),
      ),
    );
    await settle();
    expect(held.live).toHaveLength(LOOK_SLOTS);
    while (held.live.length) {
      held.live.shift()!.end();
      await settle();
    }
    await Promise.all(looks);
    expect(held.most()).toBe(LOOK_SLOTS);
  });
});

describe("looks running together", () => {
  it("each look hears the most other looks that ran while it did, never fewer and never one that ended before it began", () => {
    const pool = new LookPool();
    const heard = { a: [] as number[], b: [] as number[], c: [] as number[], d: [] as number[] };
    const a = pool.begin(4, (n) => heard.a.push(n));
    const b = pool.begin(4, (n) => heard.b.push(n));
    const c = pool.begin(4, (n) => heard.c.push(n));
    a.end();
    a.end(); // said twice, counted once
    const d = pool.begin(4, (n) => heard.d.push(n));
    b.end();
    c.end();
    d.end();
    expect(heard.a).toEqual([1, 2]);
    expect(heard.b).toEqual([1, 2]);
    expect(heard.c).toEqual([2]);
    // a had ended: d ran with b and c only.
    expect(heard.d).toEqual([2]);
    expect(pool.state().looks).toBe(0);
  });

  it("a look alone hears nothing (it ran with no other)", () => {
    const pool = new LookPool();
    const heard: number[] = [];
    pool.begin(6, (n) => heard.push(n)).end();
    expect(heard).toEqual([]);
  });

  it("a listener that throws costs the look nothing", () => {
    const pool = new LookPool();
    pool.begin(1, () => {
      throw new Error("telemetry down");
    });
    expect(() => pool.begin(1)).not.toThrow();
  });
});

describe("the decoder threads a look process may use", () => {
  it("share the PC's processors between the processes the running looks want, never above 16 or below 1", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 128 }),
        fc.array(fc.integer({ min: 1, max: 12 }), { minLength: 1, maxLength: 6 }),
        (cores, lanes) => {
          const pool = new LookPool(LOOK_SLOTS, Date.now, () => cores);
          const handles = lanes.map((n) => pool.begin(n));
          const processes = Math.min(
            LOOK_SLOTS,
            lanes.reduce((s, n) => s + Math.min(LOOK_SLOTS, n), 0),
          );
          for (const h of handles) {
            const t = h.threads()!;
            expect(t).toBeGreaterThanOrEqual(1);
            expect(t).toBeLessThanOrEqual(16);
            // The processes that run at once use the whole PC, and never ask for a process's worth more than it has.
            if (t < 16) expect(t * processes).toBeGreaterThanOrEqual(cores);
            expect(t * processes).toBeLessThan(cores + processes);
          }
          for (const h of handles) h.end();
        },
      ),
    );
  });

  it("one look of one frame alone may use the whole PC; four such looks share it", () => {
    const pool = new LookPool(LOOK_SLOTS, Date.now, () => 16);
    const one = pool.begin(1);
    expect(one.threads()).toBe(16);
    const more = [pool.begin(1), pool.begin(1), pool.begin(1)];
    expect(one.threads()).toBe(4);
    for (const h of [one, ...more]) h.end();
  });

  it("says nothing when the PC does not say how many processors it has (ffmpeg chooses, as before)", () => {
    for (const cores of [NaN, 0, -2, Infinity]) {
      const pool = new LookPool(LOOK_SLOTS, Date.now, () => cores);
      expect(pool.begin(4).threads()).toBeNull();
    }
  });
});
