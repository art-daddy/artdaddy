// A change of plan is exactly the one the person saw, whatever moves meanwhile and whenever it moves
// (art-daddy/backlog#1085). The real store, billing calls and parsers against a small copy of the service
// (src/test/planServer.ts), which knows what each change it made really did. What the person saw is read from what the
// store shows, never from what it sends, so nothing here depends on how the two are kept together.
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../observability/sentry", () => ({ captureError: vi.fn() }));

import { endBilling } from "../test/billingKit";
import {
  CHANGE,
  EVERY_HAPPENING,
  FakePlanServer,
  HAPPENINGS,
  PLAN_KEYS,
  PLAN_LIST,
  PREVIEW,
  quiet,
  REFRESH,
  STATE,
  storeOn,
} from "../test/planServer";
import { formatDate } from "./format";
import { __resetIntents } from "./intents";
import { messageForCode } from "./messages";
import type { SeenChange } from "./types";

const STALE = messageForCode("billing_change_stale");
const UNCHECKED = messageForCode("billing_change_unchecked");
const PAIRS = PLAN_KEYS.flatMap((from) =>
  PLAN_KEYS.filter((to) => to !== from).map((to) => ({ from, to })),
);

afterEach(() => {
  endBilling();
  __resetIntents();
});

/** The plans screen of an account on this plan, loaded. */
async function open(plan: string) {
  __resetIntents();
  const server = new FakePlanServer(plan);
  const { store, openLink, advance } = storeOn(server);
  const s = () => store.getState();

  /** The change the question on screen is about, as the person reads it: its monthly price is the question's own, or the
   *  new plan's in the list beside it. */
  const shown = (): SeenChange | null => {
    const { preview, plans } = s();
    if (preview === null) return null;
    const { from_plan, to_plan, kind, new_price_cents } = preview;
    const listed = plans?.plans.find((p) => p.key === to_plan)?.price_cents ?? NaN;
    return { from_plan, to_plan, kind, new_price_cents: new_price_cents ?? listed };
  };

  /** Every time a question was on screen beside an account or a plan list that says otherwise. */
  const contradictions: unknown[] = [];
  store.subscribe(({ preview, state, plans }) => {
    if (preview === null) return;
    const planOf = (key: string) => plans?.plans.find((p) => p.key === key);
    const [from, to] = [planOf(preview.from_plan), planOf(preview.to_plan)];
    const agrees =
      state?.can_change_plan === true &&
      state.subscription?.plan === preview.from_plan &&
      from !== undefined &&
      to !== undefined &&
      preview.kind === (to.rank > from.rank ? "upgrade" : "downgrade") &&
      (preview.new_price_cents ?? to.price_cents) === to.price_cents;
    if (!agrees) contradictions.push([preview, state?.subscription, to?.price_cents]);
  });

  /** The account is read again, as when the window is focused, some time after the last read. */
  const look = async () => {
    advance(60_000);
    await s().refresh({ quiet: true });
  };
  await s().load();
  await quiet();
  return { server, s, shown, yes: () => s().confirmChange(), look, openLink, contradictions };
}

describe.each(PAIRS)("a yes to the question about a move from $from to $to", ({ from, to }) => {
  it("makes that move, or asks again when anything the question rests on moved while it was open", async () => {
    for (const what of EVERY_HAPPENING) {
      const { server, s, shown, yes, contradictions } = await open(from);
      await s().previewChange(to);
      const asked = shown();
      expect(asked, what).toEqual(server.offer(to));

      const before = server.facts(to);
      HAPPENINGS[what](server);
      const still = server.facts(to) === before;
      await yes();
      expect(server.made, what).toEqual(still ? [asked] : []);

      if (!still) {
        expect(s().error, what).not.toBeNull();
        const again = shown();
        expect(again, what).toEqual(server.offer(to));
        await yes();
        expect(server.made, what).toEqual(again === null ? [] : [again]);
      }
      expect(contradictions, what).toEqual([]);
    }
  });

  it("makes that move or none when something moves as the yes reaches the service", async () => {
    for (const what of EVERY_HAPPENING) {
      const { server, s, shown, yes, openLink, contradictions } = await open(from);
      await s().previewChange(to);
      const asked = shown();
      let then: SeenChange | null = null;
      server.before(CHANGE, () => {
        HAPPENINGS[what](server);
        then = server.offer(to);
      });
      await yes();
      const still = JSON.stringify(then) === JSON.stringify(asked);
      expect(server.made, what).toEqual(still ? [asked] : []);

      if (!still) {
        // Said, or an upgrade to the same plan that was started elsewhere is there to be paid.
        expect(s().error !== null || openLink.mock.calls.length === 1, what).toBe(true);
        if (then !== null) expect(shown(), what).toEqual(then);
        await yes();
        expect(server.made, what).toEqual(then === null ? [] : [then]);
      }
      expect(contradictions, what).toEqual([]);
    }
  });
});

describe("whatever happens, and in whatever order", () => {
  const happening = fc.constantFrom(...EVERY_HAPPENING);
  const maybe = <T>(value: fc.Arbitrary<T>) => fc.option(value, { nil: null });
  const round = fc.record({
    to: fc.constantFrom(...PLAN_KEYS),
    sinceTheLastLook: maybe(happening),
    whileOpen: fc.array(happening, { maxLength: 2 }),
    looks: fc.boolean(),
    onTheWay: maybe(
      fc.record({ at: fc.constantFrom(CHANGE, PREVIEW, STATE, PLAN_LIST), what: happening }),
    ),
    lost: maybe(
      fc.record({
        at: fc.constantFrom(CHANGE, PREVIEW, STATE, PLAN_LIST, REFRESH),
        what: fc.constantFrom("request" as const, "answer" as const),
      }),
    ),
    waits: fc.boolean(),
  });

  it("a yes makes at most one change, and it is the one that was on screen", async () => {
    let made = 0;
    let refused = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...PLAN_KEYS),
        fc.constantFrom("payment_link" as const, "saved_method" as const),
        fc.array(round, { minLength: 1, maxLength: 5 }),
        async (plan, collect, rounds) => {
          const { server, s, shown, yes, look, contradictions } = await open(plan);
          server.collect = collect;
          for (const r of rounds) {
            if (r.sinceTheLastLook !== null) HAPPENINGS[r.sinceTheLastLook](server);
            await s().previewChange(r.to);
            for (const what of r.whileOpen) HAPPENINGS[what](server);
            if (r.looks) await look();
            const { onTheWay, lost } = r;
            if (onTheWay !== null)
              server.before(onTheWay.at, () => HAPPENINGS[onTheWay.what](server));
            if (lost !== null) server.lose(lost.at, lost.what);

            const already = server.made.length;
            const asked = shown();
            await yes();
            if (r.waits) await quiet();
            server.calm();
            const now = server.made.slice(already);
            expect(now).toEqual(now.length === 0 ? [] : [asked]);
            if (now.length > 0) made += 1;
            else if (asked !== null) refused += 1;
          }
          expect(contradictions).toEqual([]);
        },
      ),
      { numRuns: 200 },
    );
    // The walks went both ways often enough to mean something.
    expect(Math.min(made, refused)).toBeGreaterThan(50);
  });
});

describe("a question left open", () => {
  it("goes away when the account turns out to be on another plan, and a yes to it by then does nothing", async () => {
    const { server, s, shown, yes, look } = await open("starter");
    await s().previewChange("pro");
    expect(shown()).toEqual({
      from_plan: "starter",
      to_plan: "pro",
      kind: "upgrade",
      new_price_cents: 2900,
    });
    HAPPENINGS["the plan became Max"](server);
    await look();
    expect(s().preview).toBeNull();
    await yes();
    expect(server.asked()).toEqual([]);
  });

  it("goes away when the new plan's price turns out to be another", async () => {
    const { server, s, look } = await open("starter");
    await s().previewChange("pro");
    HAPPENINGS["Pro's price went up"](server);
    await look();
    expect(s().preview).toBeNull();
  });

  it("stays while nothing it says or rests on has changed", async () => {
    const { server, s, shown, yes, look } = await open("starter");
    await s().previewChange("pro");
    const asked = shown();
    HAPPENINGS["credits were spent"](server);
    HAPPENINGS["Max's price went up"](server);
    await look();
    expect(shown()).toEqual(asked);
    await yes();
    expect(server.made).toEqual([asked]);
  });

  it("is asked again as the move down it has become, and says what it did once that is agreed to", async () => {
    const { server, s, shown, yes } = await open("starter");
    await s().previewChange("pro");
    HAPPENINGS["the plan became Max"](server);
    await yes();
    expect(s().error).toBe(STALE);
    const down: SeenChange = {
      from_plan: "max",
      to_plan: "pro",
      kind: "downgrade",
      new_price_cents: 2900,
    };
    expect(shown()).toEqual(down);
    expect(server.asked()).toEqual([]);
    await yes();
    expect(server.made).toEqual([down]);
    expect(s().error).toBeNull();
    expect(s().notice).toBe(
      `Your plan will switch to Pro on ${formatDate(server.account.renewsAt)}. You keep your current plan until then.`,
    );
  });
});

describe("a change that cannot be compared with what was shown is not made", () => {
  it("is not sent when the last look before it fails, and the question stays to be answered again", async () => {
    for (const path of [STATE, PLAN_LIST, PREVIEW]) {
      const { server, s, shown, yes } = await open("starter");
      await s().previewChange("pro");
      const asked = shown();
      server.lose(path, "request");
      await yes();
      expect(server.asked(), path).toEqual([]);
      expect(s().error, path).toBe(messageForCode("network"));
      expect(shown(), path).toEqual(asked);
      await yes();
      expect(server.made, path).toEqual([asked]);
    }
  });

  it("tells nobody they may have been charged when it was the look that failed", async () => {
    const { server, s, shown, yes } = await open("starter");
    await s().previewChange("pro");
    const asked = shown();
    server.fail(PREVIEW, 502, "billing_provider_unavailable");
    await yes();
    expect(s().error).toBe(UNCHECKED);
    expect(server.asked()).toEqual([]);
    expect(shown()).toEqual(asked);
  });

  it("is refused by an older service, and not sent again without what was shown", async () => {
    const { server, s, shown, yes } = await open("starter");
    server.older = true;
    await s().previewChange("pro");
    const asked = shown();
    await yes();
    expect(server.made).toEqual([]);
    expect(server.asked()).toEqual([expect.objectContaining({ plan: "pro", seen: asked })]);
    expect(s().error).toBe(UNCHECKED);
  });

  it("asks nothing while the service's record of the account is behind the account itself", async () => {
    const { server, s, shown } = await open("starter");
    server.fallBehind();
    HAPPENINGS["the plan became Max"](server);
    await s().previewChange("pro");
    expect(shown()).toBeNull();
    expect(s().error).toBe(STALE);
    expect(s().state?.subscription?.plan).toBe("max");
    await s().previewChange("pro");
    expect(shown()).toEqual(server.offer("pro"));
  });
});

describe("a yes whose answer was lost", () => {
  const ids = (server: FakePlanServer) => server.asked().map((body) => body.request_id);

  it("is sent again under its id when the service never got it, and made once", async () => {
    const { server, s, shown, yes } = await open("pro");
    await s().previewChange("starter");
    const asked = shown();
    server.lose(CHANGE, "request");
    await yes();
    await quiet();
    expect(s().preview).toBeNull();
    await s().previewChange("starter");
    await yes();
    expect(server.made).toEqual([asked]);
    const [first, second] = ids(server);
    expect(first).toEqual(expect.any(String));
    expect(second).toBe(first);
  });

  it("gives up its id once the account shows the change, so the next one is made and not only announced", async () => {
    const { server, s, shown, yes, look } = await open("pro");
    await s().previewChange("starter");
    const asked = shown();
    server.lose(CHANGE, "answer");
    await yes();
    await quiet();
    expect(s().state?.subscription?.scheduled_plan).toBe("starter");
    HAPPENINGS["the switch was undone"](server);
    await look();

    await s().previewChange("starter");
    await yes();
    expect(server.made).toEqual([asked, asked]);
    expect(new Set(ids(server)).size).toBe(2);
    expect(server.account.scheduled).toBe("starter");
    expect(s().notice).toContain("Your plan will switch to Starter");
  });

  it("does not have its old change announced as the one agreed to now", async () => {
    const { server, s, shown, yes } = await open("pro");
    await s().previewChange("starter");
    server.lose(CHANGE, "answer");
    server.lose(REFRESH, "request");
    await yes();
    await quiet();
    expect(server.made).toHaveLength(1);
    HAPPENINGS["the plan became Max"](server);

    await s().previewChange("starter");
    const asked = shown();
    expect(asked?.from_plan).toBe("max");
    await yes();
    expect(server.made).toHaveLength(1);
    expect(s().notice).toBeNull();
    expect(s().error).toBe(STALE);
    expect(shown()).toEqual(asked);
    await yes();
    expect(server.made[1]).toEqual(asked);
    expect(server.account.scheduled).toBe("starter");
  });
});
