// A change of plan is exactly the one the person saw, whatever moves meanwhile and whenever it moves, and it is told of,
// or opened to be paid, only when it is so (art-daddy/backlog#1085). The real store, billing calls and parsers against a
// small copy of the service (src/test/planServer.ts), which knows what each change it made really did. What the person saw
// is read from what the store shows, and what they are told is held beside the service's own account, so nothing here
// depends on how the two are kept together.
//
// One service holds a change to the four things that make it (from, to, up or down, the monthly price); a later one also
// to the switch that is set and to the day of the renewal. The rules are walked on both.
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../observability/sentry", () => ({ captureError: vi.fn() }));

import { endBilling, PLANS } from "../test/billingKit";
import {
  CHANGE,
  EVERY_HAPPENING,
  FakePlanServer,
  HAPPENINGS,
  KEEP,
  LOSSES,
  PLAN_KEYS,
  PLAN_LIST,
  PREVIEW,
  quiet,
  REFRESH,
  STATE,
  storeOn,
  UNNAMED,
  type Happening,
  type Knows,
} from "../test/planServer";
import { formatDate } from "./format";
import { __resetIntents } from "./intents";
import { messageForCode, UNSAVED_REQUEST } from "./messages";
import type { SeenChange, SeenSwitch } from "./types";

const STALE = messageForCode("billing_change_stale");
const MOVED = messageForCode("billing_change_moved");
const NOT_SHOWN = messageForCode("billing_change_not_shown");
const UNCHECKED = messageForCode("billing_change_unchecked");
const UNSEEN = messageForCode("billing_change_unseen");
const UNRESOLVED = messageForCode("billing_change_unresolved");
const STILL_UNSURE = messageForCode("billing_change_still_unsure");
const PENDING = messageForCode("billing_change_pending");
const NO_SWITCH = messageForCode("billing_no_scheduled_change");
const PROVIDER = messageForCode("billing_provider_unavailable");
const SERVICES: Knows[] = ["the change", "the account"];
const PAIRS = PLAN_KEYS.flatMap((from) =>
  PLAN_KEYS.filter((to) => to !== from).map((to) => ({ from, to })),
);

afterEach(() => {
  endBilling();
  __resetIntents();
});

/** The plans screen of an account on this plan, loaded. */
async function open(plan: string, knows: Knows = "the account") {
  __resetIntents();
  const server = new FakePlanServer(plan, knows);
  const { store, openLink, advance } = storeOn(server);
  const s = () => store.getState();

  /** What the question on screen says of the change, as the person reads it: its monthly price is the question's own, or
   *  the new plan's in the list beside it, and a move down names the day it starts. */
  const shown = (): SeenChange | null => {
    const { preview, plans } = s();
    if (preview === null) return null;
    const { from_plan, to_plan, kind, new_price_cents, seen } = preview;
    const listed = plans?.plans.find((p) => p.key === to_plan)?.price_cents ?? NaN;
    const change = { from_plan, to_plan, kind, new_price_cents: new_price_cents ?? listed };
    if (seen.scheduled_plan === undefined) return change;
    const day = kind === "downgrade" ? preview.effective_at : preview.current_renews_at;
    return { ...change, scheduled_plan: seen.scheduled_plan, current_renews_at: day };
  };

  /** Every time a question was on screen beside an account or a plan list that says otherwise. */
  const contradictions: unknown[] = [];
  store.subscribe(({ preview, state, plans }) => {
    if (preview === null) return;
    const planOf = (key: string) => plans?.plans.find((p) => p.key === key);
    const [from, to] = [planOf(preview.from_plan), planOf(preview.to_plan)];
    const { scheduled_plan: replaced, current_renews_at: day } = preview.seen;
    const sub = state?.subscription;
    const agrees =
      state?.can_change_plan === true &&
      sub?.plan === preview.from_plan &&
      from !== undefined &&
      to !== undefined &&
      preview.kind === (to.rank > from.rank ? "upgrade" : "downgrade") &&
      (preview.new_price_cents ?? to.price_cents) === to.price_cents &&
      (replaced === undefined || replaced === sub.scheduled_plan) &&
      (day === undefined || day === sub.renews_at);
    if (!agrees) contradictions.push([preview, sub, to?.price_cents]);
  });

  /** The switch that is on screen, as the person sees it. */
  const switchOnScreen = (): SeenSwitch | null => {
    const sub = s().state?.subscription;
    if (!sub || (sub.scheduled_plan === null && sub.scheduled_at === null)) return null;
    return { plan: sub.plan, scheduled_plan: sub.scheduled_plan, scheduled_at: sub.scheduled_at };
  };

  /** The move the last yes was about, and how many changes had been made before it. */
  let agreed = { from: "", to: "", after: 0 };
  /** The change that yes made, if it made one. */
  const madeNow = () => (server.made.length > agreed.after ? server.made.at(-1) : undefined);
  /** Whether what the person is told of their change is so, by the account as the service knows it at that moment. A
   *  change that this very yes made may be told of before the account shows it, in words that say no more than that. */
  const isSo = (notice: string): boolean => {
    const { plan, scheduled, renewsAt } = server.known;
    const labelOf = (key: string | null) => PLANS.plans.find((p) => p.key === key)?.label;
    const label = labelOf(agreed.to);
    const day = formatDate(renewsAt);
    // A switch that became another one as it was made: its true day, or the plan it starts from now, and how to undo it.
    if (notice.includes('"Keep my current plan"')) {
      const really = formatDate(server.account.renewsAt); // the service answers with this, however late its record is
      if (notice.startsWith(`Your switch to ${label} went through, for ${really} and not for `))
        return madeNow()?.to_plan === agreed.to;
      const from = plan === agreed.from ? "" : `You are on ${labelOf(plan)} now. `;
      return (
        scheduled === agreed.to &&
        notice.startsWith(`${from}Your plan will switch to ${label} on ${day}`)
      );
    }
    switch (notice) {
      case `Your plan will switch to ${label} on ${day}. You keep your current plan until then.`:
        return scheduled === agreed.to && plan === agreed.from;
      case `Your switch to ${label} went through. It can take a moment to show in your plan below.`:
      case "Your upgrade is being processed. Your new credits arrive when the payment lands.":
        return madeNow()?.to_plan === agreed.to;
      case "Your account has been updated.":
        return plan === agreed.to;
      default:
        return false;
    }
  };
  /** Everything the person was told of a change, or had opened to be paid, that was not so. */
  const untrue: unknown[] = [];
  /** The plan the payment page that was opened last is for, and how many reads had been answered by then. */
  let openedFor = "";
  let readsBefore = 0;
  store.subscribe((now, before) => {
    if (now.notice === null || now.notice === before.notice) return;
    // The words that end a wait for a payment page are held to the plan that page was for, as the account on screen and a
    // read answered since that page opened both show it. The plan can move on before the words show, as the plan list
    // read beside that account is answered, which no app can know.
    const waitIsOver = before.waiting !== null && now.waiting === null;
    const shownPaid = () =>
      now.state?.subscription?.plan === openedFor &&
      server.answered.slice(readsBefore).includes(openedFor);
    if (waitIsOver ? !shownPaid() : !isSo(now.notice)) untrue.push([now.notice, server.known]);
  });
  openLink.mockImplementation(async (url) => {
    const { waiting, plan } = server.known;
    const theirs = url === waiting?.link || url === madeNow()?.link;
    if (!theirs || plan !== agreed.from) untrue.push([url, server.known]);
    openedFor = agreed.to;
    readsBefore = server.answered.length;
    return true;
  });

  const yes = async () => {
    const asked = s().preview;
    agreed = {
      from: asked?.from_plan ?? "",
      to: asked?.to_plan ?? "",
      after: server.made.length,
    };
    openLink.mockClear();
    await s().confirmChange();
    // Nobody says yes and hears nothing, but for a switch the account will not keep (its plan is set to end, or its
    // payment failed): the plan's own lines speak then.
    const { ending, unpaid } = server.known;
    const told = s().error !== null || s().notice !== null || openLink.mock.calls.length > 0;
    expect(asked === null || ending || unpaid || told).toBe(true);
  };

  /** The account is read again, as when the window is focused, some time after the last read. */
  const look = async () => {
    advance(60_000);
    await s().refresh({ quiet: true });
  };
  await s().load();
  await quiet();
  return { server, s, shown, switchOnScreen, yes, look, openLink, contradictions, untrue };
}

const idsOf = (server: FakePlanServer) => server.asked().map((body) => body.request_id);

describe.each(SERVICES.flatMap((knows) => PAIRS.map((pair) => ({ ...pair, knows }))))(
  "a yes to the question about a move from $from to $to, at a service that compares $knows",
  ({ from, to, knows }) => {
    it("makes that move, or asks again when anything the question rests on moved while it was open", async () => {
      for (const what of EVERY_HAPPENING) {
        const { server, s, shown, yes, contradictions, untrue } = await open(from, knows);
        await s().previewChange(to);
        const asked = shown();
        expect(asked, what).toEqual(server.offer(to));

        const before = server.facts(to);
        HAPPENINGS[what](server);
        const still = server.facts(to) === before;
        await yes();
        expect(server.made, what).toMatchObject(still ? [asked] : []);

        if (!still) {
          expect(s().error, what).not.toBeNull();
          const again = shown();
          expect(again, what).toEqual(server.offer(to));
          await yes();
          expect(server.made, what).toMatchObject(again === null ? [] : [again]);
        }
        expect(contradictions, what).toEqual([]);
        expect(untrue, what).toEqual([]);
      }
    });

    it("makes that move or none when something moves as the yes reaches the service", async () => {
      for (const what of EVERY_HAPPENING) {
        const { server, s, shown, yes, openLink, contradictions, untrue } = await open(from, knows);
        await s().previewChange(to);
        const asked = shown();
        let onOffer = null as SeenChange | null;
        server.before(CHANGE, () => {
          HAPPENINGS[what](server);
          onOffer = server.offer(to);
        });
        await yes();
        const still = JSON.stringify(onOffer) === JSON.stringify(asked);
        expect(server.made, what).toMatchObject(still ? [asked] : []);

        if (!still) {
          expect(s().error, what).not.toBeNull();
          expect(openLink, what).not.toHaveBeenCalled();
          expect(shown(), what).toEqual(onOffer);
          await yes();
          expect(server.made, what).toMatchObject(onOffer === null ? [] : [onOffer]);
        }
        expect(contradictions, what).toEqual([]);
        expect(untrue, what).toEqual([]);
      }
    });
  },
);

describe("whatever happens, and in whatever order", () => {
  const happening = fc.constantFrom(...EVERY_HAPPENING);
  const maybe = <T>(value: fc.Arbitrary<T>) => fc.option(value, { nil: null });
  /** A route, most often the one that makes the change. */
  const route = fc.oneof(
    { weight: 1, arbitrary: fc.constant(CHANGE) },
    { weight: 1, arbitrary: fc.constantFrom(CHANGE, PREVIEW, STATE, PLAN_LIST, REFRESH) },
  );
  const round = fc.record({
    to: fc.constantFrom(...PLAN_KEYS),
    sinceTheLastLook: maybe(happening),
    whileOpen: fc.array(happening, { maxLength: 2 }),
    looks: fc.boolean(),
    onTheWay: maybe(fc.record({ at: route, what: happening })),
    /** After the service compared the account with what the person saw, and before the change is made. */
    asItIsMade: maybe(happening),
    lost: maybe(fc.record({ at: route, what: fc.constantFrom(...LOSSES) })),
    /** How often in a row the person says yes, to what is on screen by then or, when that went away, to what is asked
     *  again. */
    yeses: fc.integer({ min: 1, max: 3 }),
    waits: fc.boolean(),
  });

  it("a yes makes at most the change on screen, and what is told of it, or opened to be paid, is so", async () => {
    const seen = { made: 0, refused: 0, repeated: 0, inDoubt: 0 };
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(...PLAN_KEYS),
        fc.constantFrom(...SERVICES),
        fc.constantFrom("payment_link" as const, "saved_method" as const),
        fc.boolean(),
        fc.array(round, { minLength: 1, maxLength: 5 }),
        async (plan, knows, collect, dated, rounds) => {
          const { server, s, shown, yes, look, contradictions, untrue } = await open(plan, knows);
          Object.assign(server, { collect, dated });
          for (const r of rounds) {
            if (r.sinceTheLastLook !== null) HAPPENINGS[r.sinceTheLastLook](server);
            await s().previewChange(r.to);
            for (const what of r.whileOpen) HAPPENINGS[what](server);
            if (r.looks) await look();
            const { onTheWay, lost } = r;
            if (onTheWay !== null)
              server.before(onTheWay.at, () => HAPPENINGS[onTheWay.what](server));
            if (lost !== null) server.lose(lost.at, lost.what);
            const { asItIsMade } = r;
            if (asItIsMade !== null) server.asItIsMade(() => HAPPENINGS[asItIsMade](server));

            for (let n = 0; n < r.yeses; n += 1) {
              if (n > 0 && shown() === null) await s().previewChange(r.to);
              const [made, sent] = [server.made.length, server.requests.length];
              const asked = shown();
              const unanswered = server.unanswered(r.to);
              await yes();
              if (r.waits) await quiet();

              // What moves as the change is made is past the service's comparison: then the change is still to that plan,
              // that way, and what is told of it is what it became.
              const now = server.made.slice(made);
              const theirs =
                asItIsMade === null ? asked : { to_plan: asked?.to_plan, kind: asked?.kind };
              expect(now).toMatchObject(now.length === 0 ? [] : [theirs]);
              const changes = server.requests.slice(sent).filter((c) => c.call.endsWith(CHANGE));
              expect(changes.length).toBeLessThanOrEqual(asked === null ? 0 : 1);
              if (asked === null) continue;

              // A change that is in doubt is never put under a second id, and nobody is told that nothing was changed
              // while one is, or when this yes did change something.
              const id = changes[0]?.body?.request_id;
              if (unanswered !== null && id !== undefined) expect(id).toBe(unanswered);
              const inDoubt = server.unanswered(r.to) !== null;
              if (inDoubt || now.length > 0)
                expect(s().error ?? "").not.toMatch(/nothing was changed/);

              if (now.length > 0) seen.made += 1;
              else seen.refused += 1;
              if (unanswered !== null && changes[0]?.got === 200) seen.repeated += 1;
              if (inDoubt) seen.inDoubt += 1;
            }
            server.calm();
          }
          expect(contradictions).toEqual([]);
          expect(untrue).toEqual([]);
        },
      ),
      { numRuns: 300 },
    );
    // The walks went every way often enough to mean something.
    expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(10);
  }, 120_000);

  it("keeping the plan withdraws the switch on screen or nothing, and says which", async () => {
    const seen = { withdrawn: 0, notSent: 0, refused: 0, inDoubt: 0 };
    const oftenNot = <T>(value: fc.Arbitrary<T>) => fc.option(value, { nil: null, freq: 2 });
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom("a switch to Starter was set" as const, "a switch to Pro was set" as const),
        fc.oneof(fc.constant([]), fc.array(happening, { maxLength: 3 })),
        oftenNot(fc.record({ at: fc.constantFrom(REFRESH, KEEP, KEEP), what: happening })),
        oftenNot(
          fc.record({ at: fc.constantFrom(REFRESH, KEEP), what: fc.constantFrom(...LOSSES) }),
        ),
        async (set, sinceTheLastLook, onTheWay, lost) => {
          const { server, s, switchOnScreen, look } = await open("max");
          HAPPENINGS[set](server);
          await look();
          const onScreen = switchOnScreen();
          expect(onScreen).not.toBeNull();
          for (const what of sinceTheLastLook) HAPPENINGS[what](server);
          if (onTheWay !== null)
            server.before(onTheWay.at, () => HAPPENINGS[onTheWay.what](server));
          if (lost !== null) server.lose(lost.at, lost.what);
          await s().keepPlan();

          const { withdrawn } = server;
          expect(withdrawn).toEqual(withdrawn.length === 0 ? [] : [onScreen]);
          const answer = server.requests.find((r) => r.call === `DELETE ${KEEP}`)?.got;
          expect(s().notice === "Your plan will stay as it is.").toBe(answer === 200);
          expect(s().error === null).toBe(answer === 200);
          if (withdrawn.length > 0) expect(s().error ?? "").not.toMatch(/nothing was changed/);
          if (answer === undefined) seen.notSent += 1;
          else if (answer === null) seen.inDoubt += 1;
          else seen[answer === 200 ? "withdrawn" : "refused"] += 1;
        },
      ),
      { numRuns: 600 },
    );
    expect(Math.min(...Object.values(seen)), JSON.stringify(seen)).toBeGreaterThan(10);
  });
});

describe("a question left open", () => {
  it("goes away when the account turns out to be on another plan, and a yes to it by then does nothing", async () => {
    const { server, s, shown, yes, look } = await open("starter");
    await s().previewChange("pro");
    expect(shown()).toMatchObject({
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

  it("goes away when the day it names is no longer the day of the renewal", async () => {
    const { server, s, look } = await open("max");
    await s().previewChange("pro");
    expect(s().preview?.effective_at).toBe(server.account.renewsAt);
    HAPPENINGS["the plan renewed"](server);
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
    expect(server.made).toMatchObject([asked]);
  });

  it("is asked again as the move down it has become, and says what it did once that is agreed to", async () => {
    const { server, s, shown, yes } = await open("starter");
    await s().previewChange("pro");
    HAPPENINGS["the plan became Max"](server);
    await yes();
    expect(s().error).toBe(STALE);
    const down = { from_plan: "max", to_plan: "pro", kind: "downgrade", new_price_cents: 2900 };
    expect(shown()).toMatchObject(down);
    expect(server.asked()).toEqual([]);
    await yes();
    expect(server.made).toMatchObject([down]);
    expect(s().error).toBeNull();
    expect(s().notice).toBe(
      `Your plan will switch to Pro on ${formatDate(server.account.renewsAt)}. You keep your current plan until then.`,
    );
  });

  it("is asked again when what would be charged at once is no longer what it says", async () => {
    const { server, s, yes, openLink } = await open("starter");
    server.collect = "saved_method";
    await s().previewChange("pro");
    const said = s().preview?.total_amount ?? NaN;
    HAPPENINGS["a day passed"](server);
    await yes();
    expect(server.made).toEqual([]);
    expect(s().error).toBe(STALE);
    expect(s().preview?.total_amount).toBeGreaterThan(said);
    await yes();
    expect(server.made).toHaveLength(1);
    expect(s().notice).toBe("Your account has been updated.");
    expect(openLink).not.toHaveBeenCalled();
  });

  it("is told that an upgrade landed by the read that shows it, though the plan moves on before the list beside it is read", async () => {
    // The run that failed in art-daddy/artdaddy#336's checks (seed 433260086): the account is read as Max, and moves to
    // Starter before the plan list asked for beside it is answered.
    const { server, s, yes, untrue } = await open("starter", "the change");
    server.dated = false; // the upgrade that waits is never listed with the account
    await s().previewChange("max");
    await yes(); // its payment page is opened
    HAPPENINGS["the plan became Max"](server); // and paid
    server.before(PLAN_LIST, () => HAPPENINGS["the plan became Starter"](server));
    await s().previewChange("starter");
    expect(s().notice).toBe("Your account has been updated.");
    expect(s().state?.subscription?.plan).toBe("max");
    expect(untrue).toEqual([]);

    // The question asked beside it is about a plan the account has left: a yes to it changes nothing.
    await yes();
    await quiet();
    expect(server.made).toHaveLength(1);
    expect(s().state?.subscription?.plan).toBe("starter");
  });
});

describe("the switch that is set, and the day of the renewal", () => {
  it.each<Happening>(["a switch to Starter was set", "the plan renewed"])(
    "are in the question, and hold the change when %s after the last look",
    async (what) => {
      const { server, s, shown, yes } = await open("max");
      const { renewsAt } = server.account;
      await s().previewChange("pro");
      expect(shown()).toMatchObject({ scheduled_plan: null, current_renews_at: renewsAt });
      server.before(CHANGE, () => HAPPENINGS[what](server));
      await yes();
      expect(server.made).toEqual([]);
      expect(s().error).toBe(STALE);

      const { scheduled, renewsAt: day } = server.account;
      expect([scheduled, day]).not.toEqual([null, renewsAt]);
      const now = { to_plan: "pro", scheduled_plan: scheduled, current_renews_at: day };
      expect(shown()).toMatchObject(now);
      await yes();
      expect(server.made).toMatchObject([now]);
    },
  );

  it("are left out when the service would not hold the change to them", async () => {
    const { server, s, yes } = await open("max", "the change");
    await s().previewChange("pro");
    expect(s().preview).toMatchObject({ kind: "downgrade", effective_at: null });
    server.before(CHANGE, () => HAPPENINGS["the plan renewed"](server));
    await yes();
    const change = { from_plan: "max", to_plan: "pro", kind: "downgrade", new_price_cents: 2900 };
    expect(server.asked().map((body) => body.seen)).toEqual([change]);
    // The day is told once the change is made, and it is the account's.
    expect(s().notice).toContain(`switch to Pro on ${formatDate(server.account.renewsAt)}.`);
  });
});

// The service compares the account with what the person saw right before it has the change made, and its payment provider
// takes no condition: a plan that renews in between is changed all the same. What is said of it is then what it became.
describe("a renewal just as the change is made", () => {
  const renews = (server: FakePlanServer) => HAPPENINGS["the plan renewed"](server);
  const KEEPS = `To undo the switch, choose "Keep my current plan" below.`;

  it("has the switch told of by its true day, and that switch can be undone", async () => {
    const { server, s, yes, untrue } = await open("max");
    const shownDay = formatDate(server.account.renewsAt);
    await s().previewChange("pro");
    server.asItIsMade(() => renews(server));
    await yes();
    const day = formatDate(server.account.renewsAt);
    expect(day).not.toBe(shownDay);
    expect(s().notice).toBe(
      `Your plan will switch to Pro on ${day}, not on ${shownDay} as you were shown. You keep your current plan until then. ${KEEPS}`,
    );
    expect(untrue).toEqual([]);
    await s().keepPlan();
    expect(server.withdrawn).toHaveLength(1);
    expect(server.account).toMatchObject({ plan: "max", scheduled: null });
  });

  it("says the true day as well while the account does not show the switch yet", async () => {
    const { server, s, yes, untrue } = await open("max");
    const shownDay = formatDate(server.account.renewsAt);
    await s().previewChange("pro");
    server.before(CHANGE, () => server.lag());
    server.asItIsMade(() => renews(server));
    await yes();
    const day = formatDate(server.account.renewsAt);
    expect(s().state?.subscription?.scheduled_plan).toBeNull();
    expect(s().notice).toContain(
      `Your switch to Pro went through, for ${day} and not for ${shownDay} as you were shown.`,
    );
    expect(untrue).toEqual([]);
  });

  it("says which plan it starts from now when the switch that was set has happened", async () => {
    const { server, s, yes, untrue } = await open("max");
    HAPPENINGS["a switch to Starter was set"](server);
    await s().previewChange("pro");
    server.asItIsMade(() => renews(server));
    await yes();
    const day = formatDate(server.account.renewsAt);
    expect(server.account).toMatchObject({ plan: "starter", scheduled: "pro" });
    expect(s().notice).toContain(`You are on Starter now. Your plan will switch to Pro on ${day},`);
    expect(s().notice).toContain(KEEPS);
    expect(untrue).toEqual([]);
  });

  it("opens no payment page for an upgrade that starts from another plan by then", async () => {
    const { server, s, yes, openLink } = await open("pro");
    HAPPENINGS["a switch to Starter was set"](server);
    await s().previewChange("max");
    server.asItIsMade(() => renews(server));
    const asked = server.clock;
    await yes();
    expect(server.made).toHaveLength(1);
    expect(server.account.plan).toBe("starter");
    expect(openLink).not.toHaveBeenCalled();
    expect(s().error).toBe(PENDING); // it is there with the account, to be paid or left
    expect(s().state?.pending_change?.payment_link).toBe(server.made[0].link);
    expect(server.clock, "nothing can be asked while it waits, so nobody is kept").toBe(asked);
  });

  it("does not put it in the place of a switch that was set in that moment", async () => {
    const { server, s, yes } = await open("max");
    await s().previewChange("pro");
    server.asItIsMade(() => HAPPENINGS["a switch to Starter was set"](server));
    await yes();
    await quiet();
    expect(server.made).toEqual([]);
    expect(s().error).toBe(PROVIDER);
    expect(s().state?.subscription?.scheduled_plan).toBe("starter");
  });
});

describe.each(SERVICES)("keeping the plan, at a service that compares %s", (knows) => {
  /** Max with a switch to Pro on screen, and then whatever happens to it after that look. */
  async function withSwitch(...happens: ((server: FakePlanServer) => void)[]) {
    const all = await open("max", knows);
    HAPPENINGS["a switch to Pro was set"](all.server);
    await all.look();
    const onScreen = all.switchOnScreen();
    for (const happen of happens) happen(all.server);
    return { ...all, onScreen };
  }
  const sentToKeep = (server: FakePlanServer) =>
    server.requests.filter((r) => r.call === `DELETE ${KEEP}`).map((r) => r.body);

  it("withdraws the switch on screen, and names it to the service", async () => {
    const { server, s, onScreen } = await withSwitch();
    await s().keepPlan();
    expect(server.withdrawn).toEqual([onScreen]);
    expect(sentToKeep(server)).toEqual([{ seen: onScreen }]);
    expect(s().notice).toBe("Your plan will stay as it is.");
    expect(s().state?.subscription).toMatchObject({ plan: "max", scheduled_plan: null });
  });

  it("leaves a switch the person never saw, and shows it: the next press is about that one", async () => {
    const { server, s, switchOnScreen } = await withSwitch(
      HAPPENINGS["the plan renewed"], // the switch to Pro has happened
      HAPPENINGS["a switch to Starter was set"],
    );
    await s().keepPlan();
    expect(server.withdrawn).toEqual([]);
    expect(server.account.scheduled).toBe("starter");
    expect(s().error).toBe(STALE);
    const now = switchOnScreen();
    expect(now).toMatchObject({ plan: "pro", scheduled_plan: "starter" });
    await s().keepPlan();
    expect(server.withdrawn).toEqual([now]);
  });

  it("leaves a switch the service has no name for, and does not take it for none", async () => {
    const { server, s, switchOnScreen } = await withSwitch((service) => {
      service.account = { ...service.account, scheduled: UNNAMED };
    });
    await s().keepPlan();
    expect(server.withdrawn).toEqual([]);
    expect(s().error).toBe(STALE);
    expect(switchOnScreen()).toMatchObject({ plan: "max", scheduled_plan: null });
  });

  it("withdraws a switch the service has no name for when that is the one on screen", async () => {
    const { server, s, look, switchOnScreen } = await open("max", knows);
    server.account = { ...server.account, scheduled: UNNAMED };
    await look();
    const onScreen = switchOnScreen();
    expect(onScreen).toMatchObject({ scheduled_plan: null });
    await s().keepPlan();
    expect(sentToKeep(server)).toEqual([{ seen: onScreen }]);
    expect(server.account.scheduled).toBeNull();
  });

  it("sends nothing when no switch is set any more, or when the account cannot be read", async () => {
    const undone = await withSwitch(HAPPENINGS["the switch was undone"]);
    await undone.s().keepPlan();
    expect(undone.s().error).toBe(NO_SWITCH);
    expect(undone.s().state?.subscription?.scheduled_plan).toBeNull();
    const unread = await withSwitch((service) => service.lose(REFRESH, "the request"));
    await unread.s().keepPlan();
    expect(unread.s().error).toBe(UNCHECKED);
    for (const { server } of [undone, unread]) expect(sentToKeep(server)).toEqual([]);
  });
});

it("keeping the plan leaves a switch that took the place of the one on screen as the request came in", async () => {
  const { server, s, look, switchOnScreen } = await open("max");
  HAPPENINGS["a switch to Pro was set"](server);
  await look();
  server.before(KEEP, () => {
    server.fallBehind();
    HAPPENINGS["a switch to Starter was set"](server);
  });
  await s().keepPlan();
  expect(server.withdrawn).toEqual([]);
  expect(s().error).toBe(STALE);
  expect(switchOnScreen()).toMatchObject({ plan: "max", scheduled_plan: "starter" });
});

describe("a change that cannot be compared with what was shown is not made", () => {
  it("is not sent when the last look before it fails, and the question stays to be answered again", async () => {
    for (const path of [STATE, PLAN_LIST, PREVIEW]) {
      const { server, s, shown, yes } = await open("starter");
      await s().previewChange("pro");
      const asked = shown();
      server.lose(path, "the request");
      await yes();
      expect(server.asked(), path).toEqual([]);
      expect(s().error, path).toBe(messageForCode("network"));
      expect(shown(), path).toEqual(asked);
      await yes();
      expect(server.made, path).toMatchObject([asked]);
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
    const { server, s, shown, yes } = await open("starter", "nothing");
    await s().previewChange("pro");
    const asked = shown();
    await yes();
    expect(server.made).toEqual([]);
    expect(server.asked()).toEqual([expect.objectContaining({ plan: "pro", seen: asked })]);
    expect(s().error).toBe(UNCHECKED);
  });
});

describe("a refusal that says the account is not what the screen shows", () => {
  it.each<[string, Happening]>([
    ["billing_same_plan", "the plan became Pro"],
    ["billing_plan_not_active", "a payment failed"],
    ["billing_no_subscription", "the plan ended"],
    ["billing_change_pending", "an upgrade was started"],
  ])("%s closes the question and shows the account as it is", async (code, what) => {
    const { server, s, yes, openLink } = await open("starter");
    await s().previewChange("pro");
    server.before(CHANGE, () => HAPPENINGS[what](server)); // after the app's last look
    await yes();
    await quiet();
    expect(server.made).toEqual([]);
    expect(openLink).not.toHaveBeenCalled();
    expect(s().error).toBe(messageForCode(code));
    expect(s().preview).toBeNull();
    expect(s().state?.subscription?.plan ?? null).toBe(server.account.plan);
    expect(s().state?.pending_change?.payment_link).toBe(server.account.waiting?.link);
    expect(s().state?.can_change_plan).toBe(what === "the plan became Pro");
  });

  it.each(["billing_subscription_mismatch", "billing_plan_unknown", "billing_blocked"])(
    "%s closes the question and has the account read again",
    async (code) => {
      const { server, s, yes } = await open("starter");
      await s().previewChange("pro");
      server.fail(CHANGE, 409, code);
      await yes();
      await quiet();
      expect(s().error).toBe(messageForCode(code));
      expect(s().preview).toBeNull();
      expect(server.requests.at(-1)?.call).toBe(`POST ${REFRESH}`);
    },
  );

  it("an upgrade to that very plan, started elsewhere, is shown and not opened as this one", async () => {
    const { server, s, yes, openLink } = await open("starter");
    await s().previewChange("max");
    server.before(CHANGE, () => HAPPENINGS["an upgrade was started"](server));
    await yes();
    await quiet();
    expect(server.made).toEqual([]);
    expect(openLink).not.toHaveBeenCalled();
    expect(s().error).toBe(PENDING);
    expect(s().preview).toBeNull();
    expect(s().state?.pending_change?.payment_link).toBe(server.account.waiting?.link);
  });
});

describe("while the service's own record of the account is behind", () => {
  it("the question is asked as it is now all the same", async () => {
    const { server, s, shown } = await open("starter");
    server.fallBehind();
    HAPPENINGS["the plan became Max"](server);
    await s().previewChange("pro");
    expect(shown()).toEqual(server.offer("pro"));
    expect(shown()).toMatchObject({ from_plan: "max", kind: "downgrade" });
    expect(s().error).toBeNull();
  });

  it.each([
    ["a while ago, so a refresh brings it at once", 10_000],
    ["only just now, so it takes until the service looks again", 0],
  ])(
    "the question is asked again as it is now when the change was refused, and the service had looked %s",
    async (_, before) => {
      const { server, s, shown, yes } = await open("starter");
      await s().previewChange("pro");
      server.clock += before;
      const asked = server.clock;
      server.before(CHANGE, () => {
        server.fallBehind();
        HAPPENINGS["the plan became Max"](server);
      });
      await yes();
      expect(server.made).toEqual([]);
      expect(s().error).toBe(STALE);
      expect(shown()).toEqual(server.offer("pro"));
      expect(shown()).toMatchObject({ from_plan: "max", kind: "downgrade" });
      expect(server.asked(), "the change is not sent again by itself").toHaveLength(1);
      expect(server.clock > asked, "the person waits only when it takes that").toBe(before === 0);
    },
  );

  it("a switch that was made is told of in words that say no more than that it went through", async () => {
    const { server, s, yes } = await open("max");
    await s().previewChange("pro");
    server.before(CHANGE, () => server.lag());
    await yes();
    expect(server.made).toHaveLength(1);
    expect(s().state?.subscription?.scheduled_plan).toBeNull();
    expect(s().error).toBeNull();
    expect(s().notice).toBe(
      "Your switch to Pro went through. It can take a moment to show in your plan below.",
    );
  });

  it.each(["for now", "for good"])(
    "an upgrade that was made has its page opened, though the account does not list it %s",
    async (missing) => {
      const { server, s, yes, openLink } = await open("starter");
      await s().previewChange("pro");
      if (missing === "for good") server.dated = false;
      else server.before(CHANGE, () => server.lag());
      await yes();
      expect(s().state?.pending_change).toBeNull();
      expect(openLink.mock.calls).toEqual([[server.made[0].link, expect.anything()]]);
      expect(s().error).toBeNull();
    },
  );
});

describe("a change that was made, and that the account does not bear out", () => {
  it.each<[string, Happening]>([
    ["max", "a switch to Starter was set"],
    ["starter", "the plan became Max"],
  ])(
    "from %s: is not told of, and nothing is opened, when %s right after it",
    async (from, what) => {
      const { server, s, shown, yes, openLink } = await open(from);
      await s().previewChange("pro");
      server.before(REFRESH, () => HAPPENINGS[what](server));
      await yes();
      expect(server.made).toHaveLength(1);
      expect(s().notice).toBeNull();
      expect(openLink).not.toHaveBeenCalled();
      expect(s().error).toBe(NOT_SHOWN);
      expect(shown()).toEqual(server.offer("pro"));
    },
  );

  it("is not told of when the account cannot be read, and found under its id by the next yes", async () => {
    const { server, s, yes } = await open("max");
    await s().previewChange("pro");
    server.lose(REFRESH, "the request");
    await yes();
    await quiet();
    expect(server.made).toHaveLength(1);
    expect(s().notice).toBeNull();
    expect(s().error).toBe(UNSEEN);
    expect(s().preview).toBeNull();
    // Nor is it read again by itself: the service could answer with the account from before, and that would be on screen.
    const calls = server.requests.map((r) => r.call);
    const change = `POST ${CHANGE}`;
    expect(calls.slice(calls.lastIndexOf(change))).toEqual([change, `POST ${REFRESH}`]);

    await s().previewChange("pro");
    await yes();
    expect(server.made).toHaveLength(1);
    expect(new Set(idsOf(server)).size).toBe(1);
    expect(s().notice).toContain("Your plan will switch to Pro on");
  });

  it("has no page opened when the account cannot be read, and is there to be paid once it can", async () => {
    const { server, s, yes, openLink } = await open("starter");
    await s().previewChange("pro");
    server.lose(REFRESH, "the request");
    await yes();
    expect(openLink).not.toHaveBeenCalled();
    expect(s()).toMatchObject({ error: UNSEEN, unseen: true });
    server.lose(REFRESH, "the request");
    await s().checkAgain();
    expect(s()).toMatchObject({ error: UNSEEN, unseen: true });
    await s().checkAgain();
    expect(s()).toMatchObject({ error: null, unseen: false });
    expect(s().state?.pending_change?.payment_link).toBe(server.made[0].link);
    expect(server.made).toHaveLength(1);
  });

  it("is looked for again late enough to see what was done elsewhere a moment ago", async () => {
    const { server, s, yes, switchOnScreen } = await open("max");
    await s().previewChange("pro");
    server.lose(REFRESH, "the request");
    await yes();
    expect(s().unseen).toBe(true);
    server.fallBehind(); // the service's record has the switch to Pro
    HAPPENINGS["a switch to Starter was set"](server);
    await s().checkAgain();
    expect(s().unseen).toBe(false);
    expect(switchOnScreen()).toMatchObject({ plan: "max", scheduled_plan: "starter" });
  });
});

describe.each(SERVICES)("a yes whose answer was lost, at a service that compares %s", (knows) => {
  it("closes the question and has the account read again, however the answer was lost", async () => {
    for (const how of LOSSES) {
      const { server, s, yes } = await open("max", knows);
      await s().previewChange("pro");
      server.lose(CHANGE, how);
      await yes();
      await quiet();
      expect(s().preview, how).toBeNull();
      expect(s().notice, how).toBeNull();
      expect(s().error, how).toBe(UNRESOLVED);
      const { scheduled } = server.account;
      expect(scheduled, how).toBe(how === "the request" ? null : "pro");
      expect(s().state?.subscription?.scheduled_plan, how).toBe(scheduled);
    }
  });

  it("is sent again under its id when the service never got it, and made once", async () => {
    const { server, s, shown, yes } = await open("pro", knows);
    await s().previewChange("starter");
    const asked = shown();
    server.lose(CHANGE, "the request");
    await yes();
    await quiet();
    expect(s().preview).toBeNull();
    await s().previewChange("starter");
    await yes();
    expect(server.made).toMatchObject([asked]);
    const [first, second] = idsOf(server);
    expect(first).toEqual(expect.any(String));
    expect(second).toBe(first);
    expect(s().notice).toContain("Your plan will switch to Starter on");
  });

  it("is told of by the next yes when the account does show it, and not made twice", async () => {
    const { server, s, yes } = await open("max", knows);
    await s().previewChange("pro");
    server.lose(CHANGE, "the answer");
    await yes();
    await quiet();
    expect(s().state?.subscription?.scheduled_plan).toBe("pro");
    await s().previewChange("pro");
    await yes();
    expect(server.made).toHaveLength(1);
    expect(new Set(idsOf(server)).size).toBe(1);
    expect(s().notice).toContain("Your plan will switch to Pro on");
  });

  it.each([
    ["the account was read in between", true],
    ["nothing could be read in between", false],
  ])(
    "is not told of once it was undone elsewhere: the same move is asked again, and then made (%s)",
    async (_, read) => {
      const { server, s, shown, yes } = await open("max", knows);
      await s().previewChange("pro");
      const asked = shown();
      server.lose(CHANGE, "the answer");
      if (!read) server.lose(REFRESH, "the request");
      await yes();
      await quiet();
      expect(server.made).toMatchObject([asked]);
      HAPPENINGS["the switch was undone"](server);

      await s().previewChange("pro");
      await yes(); // the service repeats its answer of the first time
      expect(server.made).toHaveLength(1);
      expect(s().notice).toBeNull();
      expect(s().error).toBe(NOT_SHOWN);
      expect(shown()).toEqual(asked);

      await yes();
      expect(server.made).toMatchObject([asked, asked]);
      expect(server.account.scheduled).toBe("pro");
      expect(s().notice).toContain("Your plan will switch to Pro on");
      const [first, second, third] = idsOf(server);
      expect(second).toBe(first);
      expect(third).not.toBe(first);
    },
  );

  it("is not told of when it is undone just as the next yes goes out, however late that is noticed", async () => {
    const { server, s, shown, yes } = await open("max", knows);
    await s().previewChange("pro");
    server.lose(CHANGE, "the answer");
    await yes();
    await quiet();
    await s().previewChange("pro");
    // The service looked at the account a moment ago, and answers from that look for a while.
    server.before(CHANGE, () => {
      server.fallBehind();
      HAPPENINGS["the switch was undone"](server);
    });
    await yes();
    expect(server.made).toHaveLength(1);
    expect(s().notice).toBeNull();
    expect(s().error).toBe(NOT_SHOWN);
    expect(shown()).toEqual(server.offer("pro"));
  });

  it("can be made anew once the service took its payment page back for a later change", async () => {
    const { server, s, shown, yes, openLink } = await open("starter", knows);
    const runsOut = () => HAPPENINGS["the upgrade's payment page ran out"](server);
    await s().previewChange("pro");
    const asked = shown();
    server.lose(CHANGE, "the answer");
    await yes();
    await quiet();
    runsOut();
    await s().previewChange("max");
    await yes();
    expect(server.made).toHaveLength(2);
    runsOut();

    await s().previewChange("pro");
    await yes(); // under the id of the first try, whose page can never be paid any more
    expect(server.made).toHaveLength(2);
    expect(openLink).not.toHaveBeenCalled();
    if (knows === "the change") {
      // This service does not say what became of it, so it stays the same request.
      expect(s().error).toBe(UNRESOLVED);
      await s().previewChange("pro");
      await yes();
      const toPro = server.asked().filter((body) => body.plan === "pro");
      expect(new Set(toPro.map((body) => body.request_id)).size).toBe(1);
      return;
    }
    expect(s().error).toBe(NOT_SHOWN);
    expect(shown()).toEqual(asked);
    await yes();
    expect(server.made).toHaveLength(3);
    expect(openLink.mock.calls).toEqual([[server.made[2].link, expect.anything()]]);
  });

  it("has no payment page opened once that page has run out", async () => {
    const { server, s, shown, yes, openLink } = await open("starter", knows);
    await s().previewChange("pro");
    const asked = shown();
    server.lose(CHANGE, "the answer");
    server.lose(REFRESH, "the request");
    await yes();
    await quiet();
    HAPPENINGS["the upgrade's payment page ran out"](server);

    await s().previewChange("pro");
    await yes(); // the service repeats its answer of the first time, with that page
    expect(server.made).toHaveLength(1);
    expect(openLink).not.toHaveBeenCalled();
    expect(s().error).toBe(NOT_SHOWN);
    expect(shown()).toEqual(asked);

    await yes();
    expect(server.made).toHaveLength(2);
    expect(openLink.mock.calls).toEqual([[server.made[1].link, expect.anything()]]);
  });

  it("is not put to the person again when it may have been paid for at once", async () => {
    const { server, s, yes } = await open("starter", knows);
    server.collect = "saved_method";
    await s().previewChange("pro");
    server.lose(CHANGE, "the answer");
    await yes();
    await quiet();
    HAPPENINGS["the plan became Starter"](server);
    for (let again = 0; again < 2; again += 1) {
      await s().previewChange("pro");
      expect(s().preview).not.toBeNull();
      await yes();
      expect(server.made).toHaveLength(1);
      expect(s().error).toBe(UNRESOLVED);
      expect(s().preview).toBeNull();
    }
    expect(new Set(idsOf(server)).size).toBe(1);
  });

  it("keeps its id while the account shows a switch to that plan that is not its own", async () => {
    const { server, s, yes } = await open("max", knows);
    await s().previewChange("pro");
    server.lose(CHANGE, "the request"); // it may still be on its way
    server.before(REFRESH, () => HAPPENINGS["a switch to Pro was set"](server));
    await yes();
    await quiet();
    expect(server.made).toEqual([]);
    expect(s().state?.subscription?.scheduled_plan).toBe("pro");

    await s().previewChange("pro");
    await yes();
    expect(server.made).toHaveLength(1);
    const [first, second] = idsOf(server);
    expect(second).toBe(first);
  });

  it("does not have its old change told of as the one agreed to now", async () => {
    const { server, s, shown, yes } = await open("pro", knows);
    await s().previewChange("starter");
    server.lose(CHANGE, "the answer");
    server.lose(REFRESH, "the request");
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
    expect(s().error).toBe(NOT_SHOWN);
    expect(shown()).toEqual(asked);
    await yes();
    expect(server.made[1]).toMatchObject({ ...asked });
    expect(server.account.scheduled).toBe("starter");
  });

  it("does not keep the person from a change charged at once when its answer is about another one", async () => {
    const { server, s, shown, yes } = await open("max", knows);
    server.collect = "saved_method";
    await s().previewChange("pro");
    server.lose(CHANGE, "the answer");
    await yes();
    await quiet();
    HAPPENINGS["the plan became Starter"](server);
    await s().previewChange("pro");
    await yes(); // the answer of the switch from Max comes back
    expect(server.made).toHaveLength(1);
    expect(s().error).toBe(NOT_SHOWN);
    const up = { from_plan: "starter", to_plan: "pro", kind: "upgrade" };
    expect(shown()).toMatchObject(up);
    await yes();
    expect(server.made).toMatchObject([{ from_plan: "max" }, up]);
  });

  it("stays in doubt when a look after it fails: nobody is told that nothing was changed", async () => {
    for (const path of [STATE, PLAN_LIST, PREVIEW])
      for (const how of LOSSES) {
        const where = `${path}: ${how}`;
        const { server, s, shown, yes } = await open("max", knows);
        await s().previewChange("pro");
        server.lose(CHANGE, "the answer");
        server.lose(REFRESH, "the request");
        await yes();
        await quiet();
        expect(server.made, where).toHaveLength(1);

        server.lose(path, how);
        await s().previewChange("pro");
        expect(s().error, where).toBe(STILL_UNSURE);
        await s().previewChange("pro");
        const asked = shown();
        server.lose(path, how);
        await yes();
        expect(server.asked(), where).toHaveLength(1);
        expect(s().error, where).toBe(STILL_UNSURE);
        expect(shown(), where).toEqual(asked);
      }
  });

  it("says so when this computer did not keep the request: a try after a restart would be a new one", async () => {
    const { server, s, yes } = await open("max", knows);
    vi.stubGlobal("localStorage", {
      getItem: () => null,
      setItem: () => {
        throw new DOMException("no room", "QuotaExceededError");
      },
      removeItem: () => {},
    });
    await s().previewChange("pro");
    server.lose(CHANGE, "the answer");
    await yes();
    expect(s().error).toBe(`${UNRESOLVED} ${UNSAVED_REQUEST}`);
    await quiet();

    await s().previewChange("pro");
    await yes(); // before a restart it is the same request all the same
    expect(server.made).toHaveLength(1);
    expect(new Set(idsOf(server)).size).toBe(1);
    expect(s().error).toBeNull();

    server.lose(KEEP, "the answer"); // no request is kept for this one, saved or not
    await s().keepPlan();
    expect(s().error).not.toBeNull();
    expect(s().error).not.toContain(UNSAVED_REQUEST);
  });

  it("stays in doubt when the next yes is not sent, or refused, because something moved", async () => {
    for (const at of [PREVIEW, CHANGE]) {
      const { server, s, shown, yes } = await open("max", knows);
      await s().previewChange("pro");
      server.lose(CHANGE, "the request");
      await yes();
      await quiet();
      await s().previewChange("pro");
      server.before(at, () => HAPPENINGS["Pro's price went up"](server));
      await yes();
      expect(server.made, at).toEqual([]);
      expect(s().error, at).toBe(MOVED);
      expect(shown(), at).toEqual(server.offer("pro"));
      await yes();
      expect(server.made, at).toHaveLength(1);
      expect(new Set(idsOf(server)).size, at).toBe(1);
    }
  });
});
