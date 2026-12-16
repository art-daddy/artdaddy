// Client-side mirror of the caller's credit balance, for the readout + the
// "limit reached" UX. Metering is a server concern; this just reflects what the
// backend reports (via GET /usage) and any 402 it returns. A tiny external
// store (useSyncExternalStore-friendly) so the meter re-renders on change.
//
// The same reply says whether paid plans are open for this account (`billing`), and whether the server wants this
// computer's hash (`device_hash`). Each is off unless the newest reply says exactly so: an older server says neither.
// Both belong to the server that said it and the account it said it for: a reply is read for the server and identity
// it was sent under (src/api/identity.ts), and any change of either ends them at once (src/billing/session.ts).
import { authedFetch } from "./auth";
import { apiBase } from "./config";
import { noteDeviceHashAnswer } from "./device";
import { identityChanged, identityEpoch, onIdentityChange } from "./identity";
import { ArtDaddyError } from "../lib/errors";
import { DISCORD_URL } from "../lib/community";
import { parseFreeGrant } from "../billing/parse";
import { billingGrant, setBillingGrant, type BillingGrant } from "../billing/session";
import type { FreeGrant } from "../billing/types";
import {
  CREDIT_LIMIT,
  CREDITS_PAUSED,
  GET_MORE_CREDITS,
  OUT_OF_CREDITS,
  PLANS_SCREEN,
  markOutOfCredits,
} from "../lib/outOfCredits";

export interface UsageState {
  metered: boolean;
  used: number;
  limit: number;
  remaining: number;
  over: boolean;
  globalPaused?: true;
  /** The part of `used` reserved for generations still running; it comes back if they fail. Absent when nothing is held. */
  held?: number;
  /** `live` or `test` while paid plans are open for this account. Absent otherwise, and then the app shows nothing of
   *  billing at all. */
  billing?: "live" | "test";
  /** Paid credits by kind, for an account that has paid for any. Only while `billing` is set. */
  wallet?: { plan: number; topup: number; spendable: number; frozen: boolean };
  /** Why the account has no free credits, when it has none. Only while `billing` is set. */
  freeGrant?: FreeGrant;
}

type BillingFields = Pick<UsageState, "billing" | "wallet" | "freeGrant">;

const NO_BILLING: BillingFields = { billing: undefined, wallet: undefined, freeGrant: undefined };

/** The billing fields of a /usage reply. Billing is on only for exactly `live` or `test`; anything else is off, and
 *  then the other fields are not read at all. A field that is not what it should be is dropped. */
function billingFields(raw: Record<string, unknown>): BillingFields {
  if (raw.billing !== "live" && raw.billing !== "test") return NO_BILLING;
  const w =
    typeof raw.wallet === "object" && raw.wallet !== null && !Array.isArray(raw.wallet)
      ? (raw.wallet as Record<string, unknown>)
      : null;
  return {
    billing: raw.billing,
    wallet:
      w && [w.plan, w.topup, w.spendable].every(Number.isFinite)
        ? {
            plan: Number(w.plan),
            topup: Number(w.topup),
            spendable: Number(w.spendable),
            frozen: w.frozen === true,
          }
        : undefined,
    freeGrant: parseFreeGrant(raw.free_grant) ?? undefined,
  };
}

function sameBilling(a: UsageState, b: UsageState): boolean {
  return (
    a.billing === b.billing &&
    a.wallet?.plan === b.wallet?.plan &&
    a.wallet?.topup === b.wallet?.topup &&
    a.wallet?.spendable === b.wallet?.spendable &&
    a.wallet?.frozen === b.wallet?.frozen &&
    a.freeGrant?.reason === b.freeGrant?.reason &&
    a.freeGrant?.resumes_at === b.freeGrant?.resumes_at
  );
}

let state: UsageState = { metered: false, used: 0, limit: 0, remaining: 0, over: false };
let balanceRevision = 0;
const listeners = new Set<() => void>();

export function getUsage(): UsageState {
  return state;
}

export function formatCredits(value: number): string {
  return String(Number(value.toPrecision(6)));
}

/** Hover text of the credit readout. `held` is the part of `used` reserved for generations in progress. */
export function creditsTitle(u: Pick<UsageState, "used" | "limit" | "held">): string {
  const base = `${formatCredits(u.used)} / ${formatCredits(u.limit)} credits used`;
  return typeof u.held === "number" && u.held > 0
    ? `${base} (${formatCredits(u.held)} reserved for generations in progress)`
    : base;
}

/** What the server says is held for generations in progress: a positive finite number, else nothing. */
function heldFrom(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

export function subscribeUsage(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}

function set(next: Partial<UsageState>): void {
  const merged = { ...state, ...next };
  if (!merged.metered || !merged.over || merged.globalPaused !== true) delete merged.globalPaused;
  if (!merged.metered || !(typeof merged.held === "number" && merged.held > 0)) delete merged.held;
  // Billing exists only for a metered account whose server said so; without it, nothing of it is kept.
  if (!merged.metered || merged.billing === undefined) {
    delete merged.billing;
    delete merged.wallet;
    delete merged.freeGrant;
  }
  if (merged.wallet === undefined) delete merged.wallet;
  if (merged.freeGrant === undefined) delete merged.freeGrant;
  // The permission ends with what is shown, and before anyone is told: billing work never outlives the screen's word.
  if (merged.billing === undefined) setBillingGrant(null);
  // Keep object identity stable when nothing changed (avoids useSyncExternalStore churn).
  if (
    merged.metered === state.metered &&
    merged.used === state.used &&
    merged.limit === state.limit &&
    merged.remaining === state.remaining &&
    merged.over === state.over &&
    merged.globalPaused === state.globalPaused &&
    merged.held === state.held &&
    sameBilling(merged, state)
  ) {
    return;
  }
  state = merged;
  for (const fn of [...listeners]) fn();
}

/** Billing (and the device answer, ./device.ts) belong to the account on the server that said so: any change of
 *  either ends them at once, before anything else can read them. Listened for from the first read of /usage, the only
 *  thing that can open billing, so nothing is ever open without it. */
let listening = false;
function listenForIdentityChanges(): void {
  if (listening) return;
  listening = true;
  onIdentityChange(() => set({ ...NO_BILLING }));
}

/** The grant a reply carries, for the server and identity it was sent under: the one already held when nothing about
 *  it changed (so work under it carries on), a new one otherwise. */
function grantFor(server: string, epoch: number, mode: UsageState["billing"]): BillingGrant | null {
  if (mode === undefined) return null;
  const held = billingGrant();
  return held && held.server === server && held.epoch === epoch && held.mode === mode
    ? held
    : { server, epoch, mode };
}

/** Fetch the caller's credit balance. No-op visual when unmetered/unreachable. */
export async function refreshUsage(): Promise<void> {
  const revision = ++balanceRevision;
  const server = apiBase();
  const epoch = identityEpoch();
  listenForIdentityChanges();
  let askedForTheHash = false;
  try {
    const res = await authedFetch(`${server}/usage`);
    if (!res.ok) return;
    const j = (await res.json()) as Partial<UsageState> & { pause_scope?: unknown };
    if (revision !== balanceRevision) return;
    const raw = j as unknown as Record<string, unknown>;
    askedForTheHash = noteDeviceHashAnswer(raw.device_hash === "send", server, epoch);
    if (!j.metered) {
      set({ metered: false, over: false, globalPaused: undefined, ...NO_BILLING });
      return;
    }
    const limit = Number(j.limit ?? 0);
    const remaining = Number(j.remaining ?? 0);
    let globalPaused = state.globalPaused;
    if (j.over === false || (j.over === true && j.pause_scope === "user")) globalPaused = undefined;
    else if (j.over === true && j.pause_scope === "global") globalPaused = true;
    // What this reply says about billing counts only for the server and the account it was sent for: one that lands
    // after either changed opens nothing.
    const billing =
      server === apiBase() && epoch === identityEpoch() ? billingFields(raw) : NO_BILLING;
    setBillingGrant(grantFor(server, epoch, billing.billing));
    set({
      metered: true,
      used: Number(j.used ?? 0),
      limit,
      remaining,
      over: globalPaused === true || j.over === true || (limit > 0 && remaining <= 0),
      globalPaused,
      held: heldFrom(j.held),
      ...billing,
    });
  } catch {
    /* offline / unreachable — leave the last known balance */
  } finally {
    // The reply that asked for the hash was sent without it, so what it says about free credits was decided without
    // this computer: read again, this time with it.
    if (askedForTheHash) void refreshUsage();
  }
}

/** Reflect a 402 immediately, before the next refresh lands. */
export function markOverLimit(detail: unknown): void {
  balanceRevision += 1;
  const reservation = unaffordableReservation(detail);
  if (reservation) {
    set({
      metered: true,
      used: reservation.used,
      limit: reservation.limit,
      remaining: reservation.remaining,
      over: false,
      globalPaused: undefined,
    });
    return;
  }
  const d = (detail && typeof detail === "object" ? detail : {}) as {
    used?: number;
    limit?: number;
    remaining?: number;
    scope?: string;
  };
  const globalPaused = isGlobal(detail);
  const used = Number(d.used ?? state.used);
  const limit = Number(d.limit ?? state.limit);
  const headroom = Number.isFinite(d.remaining)
    ? Number(d.remaining)
    : state.metered && state.used === used && state.limit === limit
      ? state.remaining
      : limit - used;
  set({
    metered: true,
    over: true,
    used,
    limit,
    remaining: globalPaused ? Math.max(0, headroom) : 0,
    globalPaused: globalPaused ? true : undefined,
    // A refusal says why an account without free credits has none, shown at once. Kept only where billing is on
    // (`set` drops it otherwise).
    freeGrant: parseFreeGrant((detail as { free_grant?: unknown } | null)?.free_grant) ?? undefined,
  });
  // Reported HERE rather than at the three 402 call sites: ai.ts and both agent round senders
  // all funnel through this, so one of them growing a fourth caller cannot miss it. A hard stop
  // mid-project is indistinguishable from churn in the funnel otherwise -- the ledger knows, the
  // event stream did not.
  void import("./appEvents")
    .then((m) =>
      m.reportCreditsExhausted(
        `${d.scope ?? "user"} limit: ${Number(d.used ?? state.used)}/${Number(d.limit ?? state.limit)}`,
      ),
    )
    .catch(() => undefined);
}

/** Drop the balance when the identity goes away — a signed-out or revoked session
 *  must never keep showing the previous account's credits. Billing and the server's answer about the device hash go
 *  with it: they belong to that account (src/api/identity.ts tells everything that holds one). */
export function clearUsage(): void {
  balanceRevision += 1;
  identityChanged();
  set({
    metered: false,
    used: 0,
    limit: 0,
    remaining: 0,
    over: false,
    globalPaused: undefined,
    ...NO_BILLING,
  });
  // A new identity gets a fresh wall; without this, the next account's first 402 is silent.
  void import("./appEvents").then((m) => m.resetCreditsExhausted()).catch(() => undefined);
}

/** Thrown by the request wrappers on an HTTP 402 (credit limit reached). */
export class CreditLimitError extends ArtDaddyError {
  readonly code: string;
  readonly expected = true;
  detail: unknown;
  /** `context` is what the caller knows that a 402 does not, e.g. that nothing was submitted. */
  constructor(detail: unknown, context?: string) {
    // `message` is what a tool result carries to the MODEL, so it has to say STOP. Without that
    // a model reads "limit reached" as this call failing and tries the next paid tool, which
    // cannot succeed either -- the same mistake the 401 path already paid for. The way out is
    // spelled out (wayOutForTheModel) because over MCP this sentence is all a person is shown.
    const global = isGlobal(detail);
    const reservation = unaffordableReservation(detail);
    super(
      reservation
        ? `${context ? `${context}. ` : ""}${reservationMessage(reservation)} ` +
            "The request was not submitted and you were not charged. Do NOT retry the same request. " +
            "Ask the user to approve a smaller or cheaper request before substituting anything; " +
            "other work that fits the remaining credit is not blocked."
        : markOutOfCredits(
            (context ? `${context}. ` : "") +
              (global
                ? "ArtDaddy's shared AI budget is used up for now"
                : "the credit limit is reached") +
              ", so no paid call can succeed right now. Do NOT retry this or any other paid tool — tell the user " +
              (global
                ? "AI generation is paused for everyone right now"
                : "they are out of credits") +
              wayOutForTheModel(global),
          ),
    );
    this.code = reservation ? "credit_request_unaffordable" : CREDIT_LIMIT;
    this.name = "CreditLimitError";
    this.detail = detail;
  }

  /** What a person sees; `message` is aimed at the model. Free credits are one-time, so it
   *  must never promise they come back on their own. */
  get userMessage(): string {
    const reservation = unaffordableReservation(this.detail);
    if (reservation) return reservationMessage(reservation);
    return isGlobal(this.detail) ? CREDITS_PAUSED : OUT_OF_CREDITS;
  }
}

interface ReservationRefusal {
  used: number;
  limit: number;
  remaining: number;
  requested: number;
}

/** Where the model is told to send the person, read when the refusal is made. Where the server says paid plans are open
 *  for the account: the plans screen, the one way out every surface offers (over MCP this sentence is all a person is
 *  told, so it says where the screen is), and nowhere while AI is paused for everyone, since more credits would not help.
 *  Otherwise the Discord, exactly as it always was. */
function wayOutForTheModel(global: boolean): string {
  if (state.billing === undefined)
    return `, tell them they can join the ArtDaddy Discord (${DISCORD_URL}) and raise a request, and stop.`;
  if (global) return " and that their own credits are not the problem, and stop.";
  return (
    `, tell them they can get more credits on the ${PLANS_SCREEN} screen in ArtDaddy (${GET_MORE_CREDITS} at ` +
    `the bottom right of the window, or ${PLANS_SCREEN} in the account menu at the top right), and stop.`
  );
}

function unaffordableReservation(detail: unknown): ReservationRefusal | null {
  if (!detail || typeof detail !== "object") return null;
  const candidate = detail as Record<string, unknown>;
  if (candidate.scope !== "user") return null;
  const values = [candidate.used, candidate.limit, candidate.remaining, candidate.requested];
  if (!values.every(Number.isFinite)) return null;
  const refusal = candidate as unknown as ReservationRefusal;
  return refusal.used >= 0 &&
    refusal.remaining > 0 &&
    refusal.remaining <= refusal.limit - refusal.used &&
    refusal.requested > refusal.remaining
    ? refusal
    : null;
}

function reservationMessage(refusal: ReservationRefusal): string {
  let requested = formatCredits(refusal.requested);
  let remaining = formatCredits(refusal.remaining);
  if (Number(requested) <= Number(remaining)) {
    requested = String(refusal.requested);
    remaining = String(refusal.remaining);
  }
  return (
    `This request needs up to ${requested} credit${requested === "1" ? "" : "s"}; ` +
    `${remaining} credit${remaining === "1" ? " remains" : "s remain"}.`
  );
}

function isGlobal(detail: unknown): boolean {
  return (
    !!detail && typeof detail === "object" && (detail as { scope?: unknown }).scope === "global"
  );
}
