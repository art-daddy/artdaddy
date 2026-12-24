// Turns what a billing route answered into the types in ./types, or refuses it. A reply that is not
// shaped like a billing reply must never reach a screen that shows money, so a wrong type or a
// missing field throws instead of being patched with a default. Two kinds of drift are tolerated
// because the server and the app ship separately: a field the app does not know is ignored, and a
// field a newer app expects from an older server (`launch_eligible`, a plan's `includes`, the plans'
// `free`) has a stated safe default. What an older server does not know about a change of plan (the
// plans' `seen_fields`, a preview's `scheduled_plan` and `current_renews_at`) stays absent: null would
// say that no switch is set, and nobody said so.
import { ArtDaddyError } from "../lib/errors";
import type {
  AttemptState,
  BillingMode,
  BillingState,
  CheckoutView,
  Collect,
  FreeGrant,
  FreeTier,
  PendingChangeView,
  PlanChangeView,
  PlanInfo,
  PlanLine,
  PlanPreviewView,
  PlansView,
  PortalView,
  SubscriptionView,
  TopupInfo,
  WalletSummary,
} from "./types";

export class BillingParseError extends ArtDaddyError {
  readonly code = "billing_bad_reply";
  constructor(what: string) {
    super(`The billing service sent something unexpected (${what}).`);
    this.name = "BillingParseError";
  }
  get userMessage(): string {
    return "The billing service sent a reply this version of the app does not understand. Please update the app and try again.";
  }
}

type Obj = Record<string, unknown>;

function obj(value: unknown, where: string): Obj {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new BillingParseError(`${where} is not an object`);
  }
  return value as Obj;
}

function str(o: Obj, key: string, where: string): string {
  const v = o[key];
  if (typeof v !== "string") throw new BillingParseError(`${where}.${key} is not text`);
  return v;
}

function num(o: Obj, key: string, where: string): number {
  const v = o[key];
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new BillingParseError(`${where}.${key} is not a number`);
  }
  return v;
}

function bool(o: Obj, key: string, where: string): boolean {
  const v = o[key];
  if (typeof v !== "boolean") throw new BillingParseError(`${where}.${key} is not true or false`);
  return v;
}

function strOrNull(o: Obj, key: string, where: string): string | null {
  const v = o[key];
  if (v === null || v === undefined) return null;
  if (typeof v !== "string") throw new BillingParseError(`${where}.${key} is not text`);
  return v;
}

function numOrNull(o: Obj, key: string, where: string): number | null {
  const v = o[key];
  if (v === null || v === undefined) return null;
  if (typeof v !== "number" || !Number.isFinite(v)) {
    throw new BillingParseError(`${where}.${key} is not a number`);
  }
  return v;
}

function oneOf<T extends string>(o: Obj, key: string, allowed: readonly T[], where: string): T {
  const v = str(o, key, where);
  if (!(allowed as readonly string[]).includes(v)) {
    throw new BillingParseError(`${where}.${key} is not one of ${allowed.join(", ")}`);
  }
  return v as T;
}

const MODES = ["test", "live"] as const satisfies readonly BillingMode[];
const ATTEMPT_STATES = [
  "pending",
  "preparing",
  "dispatching",
  "ready",
  "retryable",
  "rejected",
  "unknown",
] as const satisfies readonly AttemptState[];
const COLLECTS = ["payment_link", "saved_method", "none"] as const satisfies readonly Collect[];
const KINDS = ["upgrade", "downgrade"] as const;

function planLines(value: unknown, where: string): PlanLine[] {
  if (!Array.isArray(value)) throw new BillingParseError(`${where}.includes is not a list`);
  return value.map((item) => {
    const o = obj(item, `${where}.includes`);
    return { id: str(o, "id", `${where}.includes`), text: str(o, "text", `${where}.includes`) };
  });
}

function plan(value: unknown): PlanInfo {
  const o = obj(value, "plan");
  return {
    key: str(o, "key", "plan"),
    label: str(o, "label", "plan"),
    rank: num(o, "rank", "plan"),
    monthly_credits: num(o, "monthly_credits", "plan"),
    price_cents: num(o, "price_cents", "plan"),
    launch_price_cents: numOrNull(o, "launch_price_cents", "plan"),
    // An older server sends no list: the plan then lists nothing, as it did before.
    includes: o.includes === undefined ? [] : planLines(o.includes, "plan"),
  };
}

function freeTier(value: unknown): FreeTier {
  const o = obj(value, "plans.free");
  return { label: str(o, "label", "plans.free"), includes: planLines(o.includes, "plans.free") };
}

function topup(value: unknown): TopupInfo {
  const o = obj(value, "topup");
  return {
    label: str(o, "label", "topup"),
    min_usd: num(o, "min_usd", "topup"),
    max_usd: num(o, "max_usd", "topup"),
    credits_per_usd: num(o, "credits_per_usd", "topup"),
    validity_months: num(o, "validity_months", "topup"),
  };
}

export function parsePlans(value: unknown): PlansView {
  const o = obj(value, "plans");
  const plans = o.plans;
  if (!Array.isArray(plans)) throw new BillingParseError("plans.plans is not a list");
  const facts = o.seen_fields;
  if (facts !== undefined && !(Array.isArray(facts) && facts.every((f) => typeof f === "string"))) {
    throw new BillingParseError("plans.seen_fields is not a list of names");
  }
  return {
    mode: oneOf(o, "mode", MODES, "plans"),
    plans: plans.map(plan),
    topup: topup(o.topup),
    launch_cycles: num(o, "launch_cycles", "plans"),
    upgrade_collection: str(o, "upgrade_collection", "plans"),
    // An older server sends no free entry, and the lists then show none. A null one is malformed.
    free: o.free === undefined ? null : freeTier(o.free),
    ...(facts === undefined ? {} : { seen_fields: facts as string[] }),
  };
}

function subscription(value: unknown): SubscriptionView {
  const o = obj(value, "subscription");
  return {
    plan: strOrNull(o, "plan", "subscription"),
    status: str(o, "status", "subscription"),
    renews_at: numOrNull(o, "renews_at", "subscription"),
    cancels_at: numOrNull(o, "cancels_at", "subscription"),
    scheduled_plan: strOrNull(o, "scheduled_plan", "subscription"),
    scheduled_at: numOrNull(o, "scheduled_at", "subscription"),
    past_due_until: numOrNull(o, "past_due_until", "subscription"),
  };
}

function pendingChange(value: unknown): PendingChangeView {
  const o = obj(value, "pending_change");
  return {
    to_plan: strOrNull(o, "to_plan", "pending_change"),
    payment_link: str(o, "payment_link", "pending_change"),
    expires_at: numOrNull(o, "expires_at", "pending_change"),
  };
}

function wallet(value: unknown): WalletSummary {
  const o = obj(value, "wallet");
  return {
    plan: num(o, "plan", "wallet"),
    topup: num(o, "topup", "wallet"),
    operator: num(o, "operator", "wallet"),
    spendable: num(o, "spendable", "wallet"),
    frozen: bool(o, "frozen", "wallet"),
  };
}

export function parseBillingState(value: unknown): BillingState {
  const o = obj(value, "state");
  return {
    mode: oneOf(o, "mode", MODES, "state"),
    subscription: o.subscription == null ? null : subscription(o.subscription),
    pending_change: o.pending_change == null ? null : pendingChange(o.pending_change),
    wallet: o.wallet == null ? null : wallet(o.wallet),
    blocked: bool(o, "blocked", "state"),
    can_start_plan: bool(o, "can_start_plan", "state"),
    can_topup: bool(o, "can_topup", "state"),
    can_change_plan: bool(o, "can_change_plan", "state"),
    upgrade_collection: str(o, "upgrade_collection", "state"),
    // Safe default for an older server: no introductory price is promised that it did not offer.
    launch_eligible: o.launch_eligible === undefined ? false : bool(o, "launch_eligible", "state"),
  };
}

export function parseCheckout(value: unknown): CheckoutView {
  const o = obj(value, "checkout");
  const kind = strOrNull(o, "kind", "checkout");
  if (kind !== null && kind !== "plan" && kind !== "topup") {
    throw new BillingParseError("checkout.kind is not plan or topup");
  }
  return {
    request_id: str(o, "request_id", "checkout"),
    kind,
    state: oneOf(o, "state", ATTEMPT_STATES, "checkout"),
    session_id: strOrNull(o, "session_id", "checkout"),
    checkout_url: strOrNull(o, "checkout_url", "checkout"),
    payment_id: strOrNull(o, "payment_id", "checkout"),
    payment_status: strOrNull(o, "payment_status", "checkout"),
  };
}

export function parsePortal(value: unknown): PortalView {
  return { portal_url: str(obj(value, "portal"), "portal_url", "portal") };
}

export function parsePlanPreview(value: unknown): PlanPreviewView {
  const o = obj(value, "preview");
  return {
    kind: oneOf(o, "kind", KINDS, "preview"),
    from_plan: str(o, "from_plan", "preview"),
    to_plan: str(o, "to_plan", "preview"),
    collect: oneOf(o, "collect", COLLECTS, "preview"),
    currency: strOrNull(o, "currency", "preview"),
    total_amount: numOrNull(o, "total_amount", "preview"),
    tax_amount: numOrNull(o, "tax_amount", "preview"),
    credits_added: numOrNull(o, "credits_added", "preview"),
    renews_at: numOrNull(o, "renews_at", "preview"),
    effective_at: numOrNull(o, "effective_at", "preview"),
    new_price_cents: numOrNull(o, "new_price_cents", "preview"),
    ...(o.scheduled_plan === undefined
      ? {}
      : { scheduled_plan: strOrNull(o, "scheduled_plan", "preview") }),
    ...(o.current_renews_at === undefined
      ? {}
      : { current_renews_at: numOrNull(o, "current_renews_at", "preview") }),
  };
}

export function parsePlanChange(value: unknown): PlanChangeView {
  const o = obj(value, "change");
  return {
    kind: oneOf(o, "kind", KINDS, "change"),
    request_id: str(o, "request_id", "change"),
    state: oneOf(o, "state", ATTEMPT_STATES, "change"),
    from_plan: strOrNull(o, "from_plan", "change"),
    to_plan: strOrNull(o, "to_plan", "change"),
    payment_link: strOrNull(o, "payment_link", "change"),
    expires_at: numOrNull(o, "expires_at", "change"),
    effective_at: numOrNull(o, "effective_at", "change"),
  };
}

/** The additive `free_grant` of /usage and of a 402: absent for an account that holds its grant. A
 *  malformed one is ignored (the reason is a courtesy), never an error. */
export function parseFreeGrant(value: unknown): FreeGrant | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const o = value as Obj;
  if (o.state !== "pending" || typeof o.reason !== "string" || o.reason === "") return null;
  const resumes = o.resumes_at;
  return {
    state: "pending",
    reason: o.reason,
    resumes_at: typeof resumes === "number" && Number.isFinite(resumes) ? resumes : null,
  };
}
