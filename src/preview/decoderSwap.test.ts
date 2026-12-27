// A video changes the file it is decoded from without its picture going away (decoderSwap.ts): the one that plays goes on
// until the next one has the picture of the same moment, and no decoder is left open behind it.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { type Decoding, DecoderSwap } from "./decoderSwap";

class Decoder implements Decoding {
  closed = 0;
  /** Whether what it was pumped for has been decoded. */
  decoded = false;
  readonly pumped: number[] = [];
  open!: () => void;
  fail!: (error: Error) => void;
  private readonly ready = new Promise<void>((resolve, reject) => {
    this.open = resolve;
    this.fail = reject;
  });
  constructor() {
    this.ready.catch(() => undefined); // nobody listens to the one that plays from the start
  }
  whenReady(): Promise<void> {
    return this.ready;
  }
  pump(seconds: number): void {
    if (this.closed) throw new Error("a closed decoder is asked to decode");
    this.pumped.push(seconds);
  }
  nearestFrame(seconds: number): unknown {
    return this.decoded && this.pumped.includes(seconds) ? { seconds } : null;
  }
  close(): void {
    this.closed++;
  }
}

const settle = async (): Promise<void> => {
  for (let turn = 0; turn < 4; turn++) await Promise.resolve();
};

function rig() {
  const playing = new Map<string, Decoder>([["a", new Decoder()]]);
  const all = [playing.get("a")!];
  const swap = new DecoderSwap<Decoder>((source, next) => {
    playing.get(source)?.close();
    playing.set(source, next);
  });
  return {
    swap,
    all,
    plays: () => playing.get("a")!,
    /** The next one, for what may play on or for what is not to be shown any more. */
    wait: (stale = false) => {
      const next = new Decoder();
      all.push(next);
      swap.wait("a", next, stale);
      return next;
    },
  };
}

describe("a decoder that is to take over", () => {
  it("does so on the tick it has the picture of that very moment, and not before", async () => {
    const { swap, plays, wait } = rig();
    const first = plays();
    const next = wait();
    swap.onScreen("a", [1]);
    expect(next.pumped, "nothing is asked of one that has not read its index").toEqual([]);
    next.open();
    await settle();
    swap.onScreen("a", [1.1]); // asked for the first time: nothing decoded yet
    expect([plays() === first, first.closed]).toEqual([true, 0]);
    next.decoded = true;
    swap.onScreen("a", [1.2]);
    expect([plays() === next, first.closed, next.closed]).toEqual([true, 1, 0]);
    expect(swap.next("a")).toBeUndefined();
  });

  it("of a file on screen at two moments waits until it is not, unless what plays is not to be shown any more", async () => {
    const { swap, plays, wait } = rig();
    const file = plays();
    const copy = wait();
    copy.open();
    copy.decoded = true;
    await settle();
    for (const at of [1, 1.1, 1.2]) swap.onScreen("a", [at, at + 3]);
    expect([plays() === file, file.closed]).toEqual([true, 0]);
    swap.onScreen("a", [1.3, 1.3]); // the same picture twice: a clip and its mirror image
    expect([plays() === copy, file.closed]).toEqual([true, 1]);

    const later = wait(true);
    swap.onScreen("a", [1, 4]);
    expect(plays(), "it has not read its index").toBe(copy);
    later.open();
    await settle();
    swap.onScreen("a", [1, 4]);
    expect([plays() === later, copy.closed]).toEqual([true, 1]);
  });

  it("does so at once where nothing is on screen, once it has read its index", async () => {
    const { swap, plays, wait } = rig();
    const next = wait();
    swap.offScreen("a");
    expect(plays()).not.toBe(next);
    next.open();
    await settle();
    swap.offScreen("a");
    expect(plays()).toBe(next);
  });

  it("never does when it cannot be read, and what plays goes on", async () => {
    const { swap, plays, wait } = rig();
    const first = plays();
    const next = wait();
    next.fail(new Error("no index"));
    await settle();
    swap.onScreen("a", [1]);
    swap.offScreen("a");
    expect([plays() === first, first.closed]).toEqual([true, 0]);
    expect(swap.next("a"), "whoever opened it hears why, and drops it").toBe(next);
    swap.drop("a");
    expect(next.closed).toBe(1);
  });

  it("gives way to a later one, and to nothing at all", async () => {
    const { swap, plays, wait } = rig();
    const first = plays();
    const second = wait();
    const third = wait();
    expect([second.closed, third.closed, swap.next("a") === third]).toEqual([1, 0, true]);
    second.open(); // its index is read after all: too late
    await settle();
    swap.offScreen("a");
    expect(plays()).toBe(first);
    swap.close();
    expect([third.closed, first.closed, swap.next("a")]).toEqual([1, 0, undefined]);
  });

  it("property: whatever comes in whatever order, the picture on screen is never taken away, and every decoder either plays, waits, or was closed once", async () => {
    const op = fc.oneof(
      fc.record({ op: fc.constant("wait" as const), stale: fc.boolean() }),
      fc.constant({ op: "drop" as const }),
      fc.constant({ op: "hidden" as const }),
      fc.record({
        op: fc.constantFrom("open" as const, "fail" as const, "decode" as const),
        of: fc.nat(),
      }),
      fc.record({
        op: fc.constant("tick" as const),
        at: fc.array(fc.nat({ max: 5 }), { minLength: 1, maxLength: 3 }),
      }),
    );
    await fc.assert(
      fc.asyncProperty(fc.array(op, { maxLength: 40 }), async (ops) => {
        const { swap, all, plays, wait } = rig();
        const afterStale = new Set<Decoder>();
        for (const o of ops) {
          const before = plays();
          if (o.op === "wait") {
            const next = wait(o.stale);
            if (o.stale) afterStale.add(next);
          } else if (o.op === "drop") swap.drop("a");
          else if (o.op === "hidden") swap.offScreen("a");
          else if (o.op === "tick") {
            swap.onScreen("a", o.at);
            if (plays() !== before)
              expect(
                afterStale.has(plays()) || o.at.every((at) => plays().nearestFrame(at)),
                "a place without its picture",
              ).toBe(true);
          } else {
            const one = all[o.of % all.length];
            if (o.op === "open") one.open();
            else if (o.op === "fail") one.fail(new Error("unreadable"));
            else one.decoded = true;
          }
          await settle();
          if (o.op !== "tick" && o.op !== "hidden") expect(plays()).toBe(before);
          for (const one of all)
            expect(one.closed).toBe(one === plays() || one === swap.next("a") ? 0 : 1);
        }
        swap.close();
        expect(all.filter((one) => one.closed === 0)).toEqual([plays()]);
      }),
    );
  });
});
