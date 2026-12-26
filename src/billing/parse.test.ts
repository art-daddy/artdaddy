// The parsers against payloads CAPTURED from the real billing service (fixtures/server.json), never
// against samples written here. Every field of every captured payload is walked, so a field the
// parser stops reading, or starts trusting without checking, is caught wherever it is.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import fixtures from "./fixtures/server.json";
import {
  BillingParseError,
  parseBillingState,
  parseCheckout,
  parseFreeGrant,
  parsePlanChange,
  parsePlanPreview,
  parsePlans,
  parsePortal,
} from "./parse";

type Sample = Record<string, unknown>;
const samples = fixtures.samples as unknown as Record<string, Sample>;
const group = (prefix: string): [string, Sample][] =>
  Object.entries(samples).filter(([name]) => name.startsWith(prefix));

/** Fields the app deliberately does not read: the parser tolerates them being wrong or absent. */
const UNREAD = new Set(["environment", "provider"]);

const PARSERS: { prefix: string; parse: (value: unknown) => unknown }[] = [
  { prefix: "state_", parse: parseBillingState },
  { prefix: "checkout_", parse: parseCheckout },
  { prefix: "change_", parse: parsePlanChange },
  { prefix: "preview_", parse: parsePlanPreview },
  { prefix: "plans", parse: parsePlans },
  { prefix: "portal", parse: parsePortal },
];

describe("the captured payloads", () => {
  it("cover every parser (an empty group would pass every test below vacuously)", () => {
    for (const { prefix } of PARSERS) expect(group(prefix).length, prefix).toBeGreaterThan(0);
  });

  it("parse without loss: nothing the server said is dropped or invented", () => {
    for (const prefix of ["state_", "change_", "preview_", "plans"]) {
      const parse = PARSERS.find((p) => p.prefix === prefix)!.parse;
      for (const [name, sample] of group(prefix)) {
        expect(parse(sample), name).toEqual(sample);
      }
    }
  });

  it("read every field of the paid-credit summary the server sends, checking each one", () => {
    for (const [name, sample] of group("state_")) {
      if (!sample.wallet) continue;
      const wallet = sample.wallet as Sample;
      for (const key of Object.keys(wallet)) {
        const broken = { ...sample, wallet: { ...wallet, [key]: { not: "valid" } } };
        expect(() => parseBillingState(broken), `${name}.wallet.${key}`).toThrow(BillingParseError);
      }
    }
  });

  it("ignore a field of the paid-credit summary the app does not read, whatever it holds", () => {
    const sample = samples.state_with_topup;
    const wallet = { ...(sample.wallet as Sample), kept_by_the_ledger: { anything: [1, 2] } };
    expect(parseBillingState({ ...sample, wallet })).toEqual(sample);
  });

  it("parse the plan list and the catalogue of checkouts as the server wrote them", () => {
    const plans = parsePlans(samples.plans);
    expect(plans.plans.length).toBeGreaterThan(0);
    for (const [i, plan] of plans.plans.entries()) {
      expect(plan).toMatchObject((samples.plans.plans as Sample[])[i] as Record<string, unknown>);
    }
    for (const [name, sample] of group("checkout_")) {
      expect(parseCheckout(sample), name).toMatchObject({
        request_id: sample.request_id,
        state: sample.state,
        checkout_url: sample.checkout_url,
        payment_status: sample.payment_status,
      });
    }
    expect(parsePortal(samples.portal).portal_url).toBe(samples.portal.portal_url);
  });

  it("refuse any field of any payload that is replaced by something of the wrong shape", () => {
    // `{}` is never valid text, a number, a flag, a list, or a complete nested record, so a parser
    // that actually reads the field must refuse it; only the fields it is documented not to read pass.
    for (const { prefix, parse } of PARSERS) {
      for (const [name, sample] of group(prefix)) {
        for (const key of Object.keys(sample)) {
          const broken = { ...sample, [key]: { not: "valid" } };
          if (UNREAD.has(key)) {
            expect(() => parse(broken), `${name}.${key} is not read`).not.toThrow();
          } else {
            expect(() => parse(broken), `${name}.${key}`).toThrow(BillingParseError);
          }
        }
      }
    }
  });

  it("refuse an unknown attempt state, mode, collection or direction", () => {
    expect(() => parseCheckout({ ...samples.checkout_plan_ready, state: "done" })).toThrow(
      BillingParseError,
    );
    expect(() => parseBillingState({ ...samples.state_new, mode: "staging" })).toThrow(
      BillingParseError,
    );
    expect(() => parsePlanPreview({ ...samples.preview_upgrade, collect: "invoice" })).toThrow(
      BillingParseError,
    );
    expect(() => parsePlanChange({ ...samples.change_upgrade, kind: "sidegrade" })).toThrow(
      BillingParseError,
    );
  });

  it("refuse anything that is not an object", () => {
    for (const bad of [null, undefined, "x", 7, [], true]) {
      for (const { parse } of PARSERS) expect(() => parse(bad)).toThrow(BillingParseError);
    }
  });

  it("refuse a number that is not finite where a number is optional (it would print as money)", () => {
    expect(() =>
      parsePlanPreview({ ...samples.preview_upgrade, total_amount: Number.POSITIVE_INFINITY }),
    ).toThrow(BillingParseError);
    expect(() =>
      parsePlanPreview({ ...samples.preview_upgrade, total_amount: Number.NaN }),
    ).toThrow(BillingParseError);
  });

  it("refuse a number that is not finite where a number must be there (a plan's price or credits)", () => {
    for (const field of ["price_cents", "monthly_credits", "rank"]) {
      for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
        const plans = (samples.plans.plans as Sample[]).map((p, i) =>
          i === 0 ? { ...p, [field]: bad } : p,
        );
        expect(() => parsePlans({ ...samples.plans, plans }), `${field} ${bad}`).toThrow(
          BillingParseError,
        );
      }
    }
  });
});

describe("a server and an app that ship separately", () => {
  it("ignore a field the app does not know", () => {
    const newer = { ...samples.state_subscribed, a_field_from_the_future: { x: 1 } };
    expect(parseBillingState(newer)).toEqual(samples.state_subscribed);
  });

  it("an older server that never says launch_eligible promises no introductory price", () => {
    const { launch_eligible: _dropped, ...older } = samples.state_new;
    expect(parseBillingState(older).launch_eligible).toBe(false);
  });

  it("but a launch_eligible that is the wrong type is refused, not defaulted", () => {
    expect(() => parseBillingState({ ...samples.state_new, launch_eligible: "yes" })).toThrow(
      BillingParseError,
    );
  });

  // art-daddy/backlog#855: what each plan includes, and the free entry. Today's production server
  // sends neither.
  const planSamples = () => samples.plans.plans as Sample[];
  const olderPlans = () => {
    const { free: _free, ...older } = samples.plans;
    return { ...older, plans: planSamples().map(({ includes: _includes, ...plan }) => plan) };
  };

  it("an older server that sends no plan lists and no free entry: plans list nothing, there is no free entry, the rest reads as before", () => {
    const older = olderPlans();
    expect(parsePlans(older)).toEqual({
      ...older,
      plans: older.plans.map((plan) => ({ ...plan, includes: [] })),
      free: null,
    });
  });

  it("but a plan list or a free entry that is there and of the wrong shape is refused, not defaulted", () => {
    const [first, ...rest] = planSamples();
    const last = rest[rest.length - 1];
    const lastLines = last.includes as Sample[];
    const withFirst = (includes: unknown) => ({
      ...samples.plans,
      plans: [{ ...first, includes }, ...rest],
    });
    const withFree = (free: unknown) => ({ ...samples.plans, free });
    const broken: [string, unknown][] = [
      ["a plan's list is null", withFirst(null)],
      ["a plan's list is text", withFirst("Remove watermark")],
      [
        "a plan's list is one line, not a list",
        withFirst({ id: "branding_off", text: "Remove watermark" }),
      ],
      ["a line is text", withFirst(["Remove watermark"])],
      ["a line is null", withFirst([null])],
      ["a line has no text", withFirst([{ id: "branding_off" }])],
      ["a line has no id", withFirst([{ text: "Remove watermark" }])],
      ["a line's id is a number", withFirst([{ id: 4, text: "Remove watermark" }])],
      ["a line's text is a list", withFirst([{ id: "branding_off", text: ["Remove watermark"] }])],
      [
        "the last line of the last plan is broken",
        {
          ...samples.plans,
          plans: [
            first,
            ...rest.slice(0, -1),
            { ...last, includes: [...lastLines.slice(0, -1), { id: "branding_off", text: 4 }] },
          ],
        },
      ],
      ["the free entry is null", withFree(null)],
      ["the free entry is text", withFree("Free")],
      ["the free entry is a list", withFree([])],
      ["the free entry has no label", withFree({ includes: [] })],
      ["the free entry's label is a number", withFree({ label: 0, includes: [] })],
      ["the free entry has no list", withFree({ label: "Free" })],
      ["the free entry's list is not a list", withFree({ label: "Free", includes: {} })],
      ["a free line has no id", withFree({ label: "Free", includes: [{ text: "Transcription" }] })],
    ];
    for (const [what, reply] of broken) {
      expect(() => parsePlans(reply), what).toThrow(BillingParseError);
    }
  });

  it("shows every line as the server wrote it, in its order: none sorted, merged, trimmed or dropped", () => {
    const [first, ...rest] = planSamples();
    const line = fc.record({ id: fc.string(), text: fc.string() });
    fc.assert(
      fc.property(
        fc.array(line, { maxLength: 6 }),
        fc.array(line, { maxLength: 6 }),
        (own, free) => {
          const parsed = parsePlans({
            ...samples.plans,
            plans: [{ ...first, includes: own }, ...rest],
            free: { label: "Free", includes: free },
          });
          expect(parsed.plans[0].includes).toEqual(own);
          expect(parsed.free).toEqual({ label: "Free", includes: free });
        },
      ),
    );
  });

  it("ignores a field of a line or of the free entry that the app does not know", () => {
    const [first, ...rest] = planSamples();
    const parsed = parsePlans({
      ...samples.plans,
      plans: [{ ...first, includes: [{ id: "topups", text: "Top up", icon: "plus" }] }, ...rest],
      free: { label: "Free", includes: [], badge: { x: 1 } },
    });
    expect(parsed.plans[0].includes).toEqual([{ id: "topups", text: "Top up" }]);
    expect(parsed.free).toEqual({ label: "Free", includes: [] });
  });
});

describe("the free-grant reason", () => {
  it("is read from every captured /usage and 402", () => {
    for (const reason of fixtures.free_grant_reasons) {
      const usage = samples[`usage_no_free_credits_${reason}`];
      const refused = samples[`refused_402_no_free_credits_${reason}`];
      expect(parseFreeGrant(usage.free_grant), `usage ${reason}`).toMatchObject({
        state: "pending",
        reason,
      });
      const detail = (refused.body as { detail: { free_grant: unknown } }).detail;
      expect(parseFreeGrant(detail.free_grant), `402 ${reason}`).toMatchObject({
        state: "pending",
        reason,
      });
    }
  });

  it("is absent for an account that holds its grant", () => {
    expect(parseFreeGrant(undefined)).toBeNull();
    expect(parseFreeGrant(samples.usage_free_account.free_grant)).toBeNull();
  });

  it("is dropped, never thrown on, when it is malformed (the reason is a courtesy)", () => {
    for (const bad of [
      null,
      "pending",
      [],
      {},
      { state: "pending" },
      { state: "pending", reason: "" },
      { state: "done", reason: "no_device" },
      { state: "pending", reason: 5 },
    ]) {
      expect(parseFreeGrant(bad)).toBeNull();
    }
  });

  it("keeps a reason the app has never heard of, so it is shown generically, not hidden", () => {
    expect(parseFreeGrant({ state: "pending", reason: "brand_new" })?.reason).toBe("brand_new");
  });

  it("only believes a finite resume time", () => {
    expect(
      parseFreeGrant({ state: "pending", reason: "grants_paused", resumes_at: Number.NaN })
        ?.resumes_at,
    ).toBeNull();
    expect(
      parseFreeGrant({ state: "pending", reason: "grants_paused", resumes_at: 1_900_000_000 })
        ?.resumes_at,
    ).toBe(1_900_000_000);
    for (const notATime of ["1900000000", "soon", true, [1_900_000_000], {}]) {
      expect(
        parseFreeGrant({ state: "pending", reason: "grants_paused", resumes_at: notATime })
          ?.resumes_at,
        JSON.stringify(notATime),
      ).toBeNull();
    }
  });
});

describe("a field that may be empty", () => {
  it("can also be missing: it reads as empty, as a server that leaves it out means", () => {
    for (const { prefix, parse } of PARSERS) {
      for (const [name, sample] of group(prefix)) {
        for (const [key, value] of Object.entries(sample)) {
          if (value !== null) continue;
          const { [key]: _missing, ...without } = sample;
          const read = parse(without) as Record<string, unknown>;
          expect(read[key], `${name}.${key}`).toBeNull();
        }
      }
    }
  });
});

describe("what a change of plan is held to, and what its preview says of the account", () => {
  const facts = ["scheduled_plan", "current_renews_at"];
  const { seen_fields: _held, ...plans } = samples.plans;
  const previews = [samples.preview_upgrade, samples.preview_downgrade].map((sample) => {
    const { scheduled_plan: _switch, current_renews_at: _renewal, ...preview } = sample;
    return preview;
  });

  it("is left out when the server says nothing of it: null would say that no switch is set", () => {
    expect(parsePlans(plans)).not.toHaveProperty("seen_fields");
    for (const preview of previews)
      for (const fact of facts) expect(parsePlanPreview(preview)).not.toHaveProperty(fact);
  });

  it("is read as the server says it, null too", () => {
    for (const seen_fields of [[], facts, [...facts, "of_a_later_server"]])
      expect(parsePlans({ ...plans, seen_fields }).seen_fields).toEqual(seen_fields);
    for (const preview of previews)
      for (const said of [
        { scheduled_plan: "starter", current_renews_at: 1_766_534_400.25 },
        { scheduled_plan: null, current_renews_at: null },
      ])
        expect(parsePlanPreview({ ...preview, ...said })).toMatchObject(said);
  });

  it("is refused in any other shape", () => {
    for (const seen_fields of [null, "scheduled_plan", { scheduled_plan: true }, [facts], [null]])
      expect(() => parsePlans({ ...plans, seen_fields })).toThrow(BillingParseError);
    for (const preview of previews) {
      for (const scheduled_plan of [7, false, {}, ["starter"]])
        expect(() => parsePlanPreview({ ...preview, scheduled_plan })).toThrow(BillingParseError);
      for (const current_renews_at of ["1766534400", true, {}, Number.NaN, Infinity])
        expect(() => parsePlanPreview({ ...preview, current_renews_at })).toThrow(
          BillingParseError,
        );
    }
  });
});

describe("a checkout's kind", () => {
  it("is a plan, a top-up or not said; anything else is refused", () => {
    const sample = samples.checkout_plan_ready;
    expect(parseCheckout({ ...sample, kind: "topup" }).kind).toBe("topup");
    expect(parseCheckout({ ...sample, kind: null }).kind).toBeNull();
    for (const other of ["subscription", "Plan", "", "plan "]) {
      expect(() => parseCheckout({ ...sample, kind: other }), other).toThrow(BillingParseError);
    }
  });
});

describe("a reply the app cannot read", () => {
  it("tells the person to update the app, never what was wrong inside it", () => {
    let caught: unknown;
    try {
      parseBillingState({ mode: "live" });
    } catch (e) {
      caught = e;
    }
    expect(caught).toBeInstanceOf(BillingParseError);
    expect((caught as BillingParseError).userMessage).toBe(
      "The billing service sent a reply this version of the app does not understand. Please update the app and try again.",
    );
  });
});
