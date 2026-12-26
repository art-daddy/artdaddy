// What the server's /billing routes answer, written out from its reply models and checked against
// payloads CAPTURED from the real service (fixtures/server.json, made by the server's own exporter),
// never against samples written by hand.
// Times are epoch SECONDS. Money is in minor units of its currency (cents for USD). The client
// never works out a price or a credit amount: it shows what the server says.

export type BillingMode = "test" | "live";

/** How far a request that creates something at Dodo has got. Only `ready` carries a link. */
export type AttemptState =
  "pending" | "preparing" | "dispatching" | "ready" | "retryable" | "rejected" | "unknown";

export interface PlanInfo {
  key: string;
  label: string;
  rank: number;
  monthly_credits: number;
  price_cents: number;
  /** The introductory price, in US cents; null when there is none. Shown only when the state
   *  says `launch_eligible`, because a returning customer does not get it. */
  launch_price_cents: number | null;
  /** What the plan includes, in the server's words and order; empty from a server that sends none. */
  includes: readonly PlanLine[];
}

/** One line of what a plan includes. `text` is plain text, shown as it is, never as markup. */
export interface PlanLine {
  id: string;
  text: string;
}

/** The free entry the plan lists show before the paid plans. It has no price and nothing to buy. */
export interface FreeTier {
  label: string;
  includes: readonly PlanLine[];
}

export interface TopupInfo {
  label: string;
  min_usd: number;
  max_usd: number;
  credits_per_usd: number;
  validity_months: number;
}

export interface PlansView {
  mode: BillingMode;
  plans: PlanInfo[];
  topup: TopupInfo;
  /** How many payments the introductory price lasts. */
  launch_cycles: number;
  upgrade_collection: string;
  /** Null from a server that sends no free entry. */
  free: FreeTier | null;
  /** The facts about the account this server can hold a change of plan to, by their names in `SeenChange`. Absent from a
   *  server that knows of none: it refuses a request that names one. */
  seen_fields?: string[];
}

export interface SubscriptionView {
  plan: string | null;
  /** Dodo's status: active, past_due, on_hold, paused, ... Unknown values are shown, not assumed. */
  status: string;
  renews_at: number | null;
  cancels_at: number | null;
  /** The plan the switch that is set goes to. Null beside a `scheduled_at`: to a plan the server has no name for. */
  scheduled_plan: string | null;
  scheduled_at: number | null;
  past_due_until: number | null;
}

export interface PendingChangeView {
  to_plan: string | null;
  payment_link: string;
  expires_at: number | null;
}

export interface WalletSummary {
  plan: number;
  topup: number;
  operator: number;
  spendable: number;
  /** Paid credits are on hold while a payment dispute is open. */
  frozen: boolean;
}

export interface BillingState {
  mode: BillingMode;
  subscription: SubscriptionView | null;
  pending_change: PendingChangeView | null;
  wallet: WalletSummary | null;
  /** A lost dispute: nothing new can be bought until support clears it. */
  blocked: boolean;
  can_start_plan: boolean;
  can_topup: boolean;
  can_change_plan: boolean;
  upgrade_collection: string;
  /** The introductory price applies to this account's next plan checkout (false from an older server). */
  launch_eligible: boolean;
}

export interface CheckoutView {
  request_id: string;
  kind: "plan" | "topup" | null;
  state: AttemptState;
  session_id: string | null;
  checkout_url: string | null;
  payment_id: string | null;
  payment_status: string | null;
}

export interface PortalView {
  portal_url: string;
}

export type Collect = "payment_link" | "saved_method" | "none";

export interface PlanPreviewView {
  kind: "upgrade" | "downgrade";
  from_plan: string;
  to_plan: string;
  collect: Collect;
  currency: string | null;
  /** What is paid now, tax included, in `currency`'s minor unit. */
  total_amount: number | null;
  tax_amount: number | null;
  credits_added: number | null;
  renews_at: number | null;
  effective_at: number | null;
  /** A downgrade: the new plan's regular price, in US cents. */
  new_price_cents: number | null;
  /** The plan a switch that is set now goes to (null: none is set), and when the plan the account is on renews. Both
   *  absent from a server that does not say, which is not the same as null. */
  scheduled_plan?: string | null;
  current_renews_at?: number | null;
}

/** What the person was shown of a change of plan when they agreed to it. It goes with the request, and the server makes
 *  the change only while all of it still holds. */
export interface SeenChange {
  from_plan: string;
  to_plan: string;
  kind: "upgrade" | "downgrade";
  /** The new plan's regular monthly price, in US cents. */
  new_price_cents: number;
  /** The switch that is set, which this change takes the place of, and the day the plan renews, which is the day a move
   *  down starts. Both are there only for a server that compares them (`PlansView.seen_fields`); null says "none". */
  scheduled_plan?: string | null;
  current_renews_at?: number | null;
}

/** The switch of plan that was on screen when the person chose to keep the plan they have. It goes with the request, and
 *  the server withdraws that switch or none. */
export interface SeenSwitch {
  /** The plan the account is on. */
  plan: string | null;
  scheduled_plan: string | null;
  scheduled_at: number | null;
}

export interface PlanChangeView {
  kind: "upgrade" | "downgrade";
  request_id: string;
  state: AttemptState;
  from_plan: string | null;
  to_plan: string | null;
  payment_link: string | null;
  expires_at: number | null;
  effective_at: number | null;
}

/** Why an account has no free credits (the reasons the server gives). */
export type FreeGrantReason = "no_device" | "device_claimed" | "grants_paused" | "unavailable";

export interface FreeGrant {
  state: "pending";
  /** Kept as the server wrote it: a reason added later is shown generically, never dropped. */
  reason: string;
  resumes_at: number | null;
}
