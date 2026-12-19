// The billing screen: what the account has, what it can buy, and how to change it.
//
// It shows what the server says (./store) and decides nothing about money itself: which buttons
// exist follows the server's `can_*` flags, every price and credit amount is the server's (the
// Free column's $0 aside: Free is the plan of an account without one), and a payment is only
// believed once the server's own state has changed. The two quiet hints (./nudges) only compare
// numbers the server published, and say "about".
import { useEffect, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import { formatCredits, getUsage, refreshUsage, subscribeUsage } from "../api/usage";
import { Button, Spinner, cn } from "../components/ui";
import { PLANS_SCREEN } from "../lib/outOfCredits";
import { plansOpened } from "../store/composer";
import {
  formatDate,
  formatMoney,
  formatUsd,
  parseTopupDollars,
  planLabel,
  topupCredits,
} from "./format";
import {
  billingMessage,
  freeGrantMessage,
  maxNudgeMessage,
  renewalProcessingMessage,
  SUPPORT,
} from "./messages";
import { maxNudge, renewalProcessing } from "./nudges";
import { openBillingLink, RULE_PAGES } from "./openLink";
import { billingGrant } from "./session";
import { useBilling } from "./store";
import type { BillingState, PlanInfo, PlanPreviewView, PlansView } from "./types";

type BillingHook = typeof useBilling;

/** The pause before the nth look at a payment that was started: quick at first, then easing off. */
export function pollDelayMs(attempt: number): number {
  return Math.min(30_000, Math.round(4_000 * 1.5 ** Math.max(0, attempt)));
}

/** After this long the screen stops looking by itself; "Check now" still works. */
export const POLL_GIVE_UP_MS = 15 * 60 * 1000;

export interface Standing {
  tone: "warn" | "info";
  text: string;
}

/**
 * What to tell the person about the state of their account, if anything needs saying.
 * `nowSeconds` (epoch seconds, like every time the server sends) lets it notice a renewal that has
 * not landed yet; without it, nothing that depends on the time is said.
 */
export function standingNote(state: BillingState, nowSeconds?: number): Standing | null {
  if (state.blocked) return { tone: "warn", text: billingMessage("billing_blocked", 403) };
  if (state.wallet?.frozen) {
    return {
      tone: "warn",
      text: `Your paid credits are on hold while a payment dispute is open. Contact ${SUPPORT} if you have questions.`,
    };
  }
  const sub = state.subscription;
  if (!sub) return null;
  if (sub.status === "active") {
    const late = nowSeconds === undefined ? null : renewalProcessing(sub, nowSeconds);
    if (late === null) return null;
    return { tone: "info", text: renewalProcessingMessage(late, { formatDate }) };
  }
  switch (sub.status) {
    case "past_due": {
      const by = sub.past_due_until === null ? "" : ` before ${formatDate(sub.past_due_until)}`;
      return {
        tone: "warn",
        text: `Your last payment didn't go through. Please update your payment method${by} to keep your plan.`,
      };
    }
    case "on_hold":
      return {
        tone: "warn",
        text: "Your plan is on hold because a payment failed. Update your payment method in the billing portal to resume it.",
      };
    case "paused":
      return {
        tone: "info",
        text: `Your plan is paused. Contact ${SUPPORT} if you didn't expect this.`,
      };
    default:
      return { tone: "info", text: `Plan status: ${sub.status}.` };
  }
}

function Row({ label, value }: { label: string; value: string }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5">
      <span className="text-xs text-ink-dim">{label}</span>
      <span className="truncate text-xs text-ink">{value}</span>
    </div>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-4 rounded-lg border border-edge bg-surface p-4">
      <h2 className="text-sm font-semibold text-ink">{title}</h2>
      <div className="mt-2">{children}</div>
    </section>
  );
}

function Banner({ tone, children }: { tone: "error" | "warn" | "info"; children: ReactNode }) {
  return (
    <p
      role={tone === "error" ? "alert" : "status"}
      className={cn(
        "mt-4 rounded-md border px-3 py-2 text-xs",
        tone === "error" && "border-red-500/40 bg-red-500/10 text-red-300",
        tone === "warn" && "border-amber-500/40 bg-amber-500/10 text-amber-300",
        tone === "info" && "border-edge bg-surface text-ink",
      )}
    >
      {children}
    </p>
  );
}

/** A paid plan's price and credits. While the introductory price applies it is the price shown, and the line under it
 *  says for how long and what the plan costs after. */
function PaidPrice({ plan, plans, launch }: { plan: PlanInfo; plans: PlansView; launch: boolean }) {
  const intro = launch ? plan.launch_price_cents : null;
  const first =
    plans.launch_cycles === 1 ? "your first month" : `your first ${plans.launch_cycles} months`;
  return (
    <>
      <p className="mt-2 text-ink">
        <span className="text-2xl font-bold">{formatUsd(intro ?? plan.price_cents)}</span>
        <span className="text-sm">/month</span>
      </p>
      {intro !== null && (
        <p className="mt-1 text-[13px] leading-snug text-ink">
          for {first}, then {formatUsd(plan.price_cents)}/month
        </p>
      )}
      <p className="mt-3 text-sm font-semibold text-ink">
        {formatCredits(plan.monthly_credits)} credits each month
      </p>
    </>
  );
}

/** What a plan, or Free, includes: the server's lines in its order, shown as plain text. */
function PlanLines({ label, lines }: { label: string; lines: PlanInfo["includes"] }) {
  if (lines.length === 0) return null;
  return (
    <ul
      aria-label={`${label} includes`}
      className="mt-4 space-y-2 border-t border-edge pt-4 text-sm leading-normal text-ink"
    >
      {lines.map((line, i) => (
        <li key={`${i}:${line.id}`} className="flex gap-2">
          <span aria-hidden="true" className="font-bold text-brand">
            ✓
          </span>
          <span className="min-w-0">{line.text}</span>
        </li>
      ))}
    </ul>
  );
}

/** What a column offers: null on the account's own plan, which has nothing to press. */
type Offer = {
  word: "Upgrade" | "Downgrade" | "Change";
  working: boolean;
  onPress: () => void;
} | null;

/** One column of the plans: the name, the price, what it includes and, at its foot, "Current plan" or one button. The
 *  button shows its word; its name says where it goes ("Upgrade to Pro"). Upgrade is the page's call to act; Downgrade
 *  and Change are quiet. */
function PlanColumn({
  name,
  price,
  lines,
  offer,
  busy,
}: {
  name: string;
  price: ReactNode;
  lines: PlanInfo["includes"];
  offer: Offer;
  busy: boolean;
}) {
  return (
    <li
      className={cn(
        "flex min-w-0 flex-col rounded-lg border bg-surface p-4",
        offer === null ? "border-brand/30" : "border-edge",
      )}
    >
      <h3 className="text-base font-semibold text-ink">{name}</h3>
      {price}
      <PlanLines label={name} lines={lines} />
      <div className="mt-auto pt-4">
        {offer === null ? (
          <p className="rounded-md border border-dashed border-neutral-700 py-[5px] text-center text-sm font-medium text-ink">
            Current plan
          </p>
        ) : (
          <Button
            variant={offer.word === "Upgrade" ? "primary" : "quiet"}
            className="w-full whitespace-nowrap"
            disabled={busy}
            onClick={offer.onPress}
            aria-label={`${offer.word} to ${name}`}
          >
            {offer.working ? <Spinner /> : offer.word}
          </Button>
        )}
      </div>
    </li>
  );
}

function TopupBox({
  plans,
  state,
  busy,
  working,
  onBuy,
}: {
  plans: PlansView;
  state: BillingState;
  busy: boolean;
  working: boolean;
  onBuy: (usd: number) => void;
}) {
  const info = plans.topup;
  const [text, setText] = useState(String(info.min_usd));
  const usd = parseTopupDollars(text, info);
  const nudge = maxNudge({ state, plans, usd });
  return (
    <div>
      <div className="flex flex-wrap items-end gap-3">
        <label className="text-xs text-ink-dim">
          Amount (US$)
          <input
            inputMode="numeric"
            value={text}
            onChange={(e) => setText(e.target.value)}
            aria-invalid={usd === null}
            className="mt-1 block w-24 rounded-md border border-edge bg-bg px-2 py-1 text-sm text-ink"
          />
        </label>
        <p className="pb-1.5 text-xs text-ink-dim">
          {usd === null
            ? `Whole dollars, $${info.min_usd} to $${info.max_usd}`
            : `${formatCredits(topupCredits(usd, info))} credits`}
        </p>
        <Button
          variant="primary"
          disabled={usd === null || busy}
          onClick={() => usd !== null && onBuy(usd)}
        >
          {working ? <Spinner /> : "Add credits"}
        </Button>
      </div>
      {nudge && (
        <p className="mt-2 text-xs text-ink">
          {maxNudgeMessage(nudge, {
            currentLabel: planLabel(state.subscription?.plan ?? null, plans.plans),
            credits: formatCredits,
            usd: formatUsd,
          })}
        </p>
      )}
      <p className="mt-2 text-xs text-ink-dim">
        Top-up credits last {info.validity_months} months.
      </p>
    </div>
  );
}

function PreviewPanel({
  preview,
  plans,
  busy,
  working,
  onConfirm,
  onCancel,
}: {
  preview: PlanPreviewView;
  plans: PlanInfo[];
  busy: boolean;
  working: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const from = planLabel(preview.from_plan, plans);
  const to = planLabel(preview.to_plan, plans);
  const amount =
    preview.total_amount !== null && preview.currency
      ? formatMoney(preview.total_amount, preview.currency)
      : null;
  let text: string;
  let confirm: string;
  if (preview.kind === "downgrade") {
    const when =
      preview.effective_at === null
        ? "at your next renewal"
        : `on ${formatDate(preview.effective_at)}`;
    const price =
      preview.new_price_cents === null ? "" : `, at ${formatUsd(preview.new_price_cents)}/month`;
    text = `Your plan will switch to ${to} ${when}${price}. You keep ${from} and its credits until then.`;
    confirm = "Switch plan";
  } else {
    const credits =
      preview.credits_added === null
        ? ""
        : ` You get ${formatCredits(preview.credits_added)} credits right away.`;
    const renews =
      preview.renews_at === null ? "" : ` Your plan renews on ${formatDate(preview.renews_at)}.`;
    const pay = amount ?? "the difference for the rest of this period";
    if (preview.collect === "payment_link") {
      text = `You'll pay ${pay} now (tax included) to move from ${from} to ${to}.${credits}${renews}`;
      confirm = "Continue to payment";
    } else if (preview.collect === "saved_method") {
      text = `We'll charge ${pay} (tax included) to your saved payment method now, to move from ${from} to ${to}.${credits}${renews}`;
      confirm = "Upgrade now";
    } else {
      text = `There is nothing to pay now. Your plan changes to ${to} right away.${credits}${renews}`;
      confirm = "Upgrade now";
    }
  }
  return (
    <div
      className="mt-3 rounded-md border border-edge bg-surface p-3"
      role="group"
      aria-label="Confirm plan change"
    >
      <p className="text-xs text-ink">{text}</p>
      <div className="mt-3 flex gap-2">
        <Button variant="primary" disabled={busy} onClick={onConfirm}>
          {working ? <Spinner /> : confirm}
        </Button>
        <Button variant="ghost" disabled={busy} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

export default function BillingPage({
  store = useBilling,
  pollDelay = pollDelayMs,
  now = Date.now,
}: {
  store?: BillingHook;
  /** The pause before each look at a started payment; a test passes a short one. */
  pollDelay?: (attempt: number) => number;
  /**
   * The clock, in milliseconds since the epoch. It tells a late renewal from one on time; a test
   * passes a fixed one.
   */
  now?: () => number;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const usage = useSyncExternalStore(subscribeUsage, getUsage);
  // Billing work happens only under the billing grant (./session.ts): without one this screen shows nothing, asks
  // nothing and listens for nothing, and the app leaves it (src/App.tsx).
  const grant = useSyncExternalStore(subscribeUsage, billingGrant);
  const s = store();

  // Opening the page is the moment the balance needs to be current.
  useEffect(() => {
    void refreshUsage();
  }, []);
  // The screen this page replaced starts from its unsent draft after Back (src/store/composer.ts). Only a page that shows:
  // without the grant it is blank and the app leaves it.
  useEffect(() => {
    if (grant) plansOpened();
  }, [grant]);

  // What is shown belongs to the grant it was read under. When the grant ends (a sign-out, a change of server, billing
  // closing) or the page goes, it is dropped, so a later visitor never sees this account's plan, and an answer still
  // in flight is thrown away (the store also empties itself the moment a grant ends).
  useEffect(() => {
    if (!grant) return;
    void store.getState().load();
    return () => store.getState().reset();
  }, [store, grant]);

  // Back from the browser: look again at once. Only while billing is open.
  useEffect(() => {
    if (!grant) return;
    const onFocus = () => void store.getState().refresh({ quiet: true });
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [store, grant]);

  // A payment was started: keep looking, quickly at first, until the account changes. Only while billing is open.
  const waitingSince = s.waiting?.since ?? null;
  useEffect(() => {
    if (!grant || waitingSince === null) return;
    const startedAt = Date.now();
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (Date.now() - startedAt > POLL_GIVE_UP_MS) return;
      timer = setTimeout(() => {
        void store.getState().refresh({ quiet: true, force: true });
        attempt += 1;
        schedule();
      }, pollDelay(attempt));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [store, grant, waitingSince, pollDelay]);

  const back = () => (location.key === "default" ? navigate("/") : navigate(-1));

  const frame = (children: ReactNode) => (
    <div className="h-full overflow-auto bg-bg">
      <div className="mx-auto w-full max-w-4xl px-8 py-10">
        <button onClick={back} className="text-xs text-ink-dim hover:text-ink" aria-label="Go back">
          ← Back
        </button>
        <header className="mt-4 flex items-center gap-3">
          <h1 className="text-xl font-semibold text-ink">{PLANS_SCREEN}</h1>
          {usage.billing === "test" && (
            <span className="rounded bg-amber-500/20 px-2 py-0.5 text-[11px] font-medium text-amber-300">
              Test mode
            </span>
          )}
        </header>
        {children}
      </div>
    </div>
  );

  if (!grant) return null;

  const { plans, state } = s;
  const busy = s.busy !== null;
  const working = (key: string) => s.busy === key;

  if (!plans || !state) {
    return frame(
      <>
        {s.error && <Banner tone="error">{s.error}</Banner>}
        {s.loading || !s.error ? (
          <div className="mt-6">
            <Spinner />
          </div>
        ) : (
          <Button className="mt-4" onClick={() => void store.getState().load()}>
            Try again
          </Button>
        )}
      </>,
    );
  }

  // The clock is read once per render, in milliseconds; the server's times are epoch seconds.
  const standing = standingNote(state, now() / 1000);
  const sub = state.subscription;
  const currentRank = plans.plans.find((p) => p.key === sub?.plan)?.rank;
  const ordered = [...plans.plans].sort((a, b) => a.rank - b.rank);

  // The plans side by side, like the website's pricing page: Free first and always there, then the server's plans by
  // rank. An account without a plan is on Free, and buys a plan. A subscriber previews a change to another paid plan
  // before anything changes; moving to Free is cancelling the plan at the end of its period, which billing does.
  const plansGrid = (title: string, start: boolean, after?: ReactNode) => {
    const offerOf = (plan: PlanInfo): Offer => {
      if (start) {
        return {
          word: "Upgrade",
          working: working(`plan:${plan.key}`),
          onPress: () => void store.getState().buyPlan(plan.key),
        };
      }
      if (plan.key === sub?.plan) return null;
      return {
        word:
          currentRank === undefined ? "Change" : plan.rank > currentRank ? "Upgrade" : "Downgrade",
        working: working(`preview:${plan.key}`),
        onPress: () => void store.getState().previewChange(plan.key),
      };
    };
    return (
      <section className="mt-6">
        <h2 className="text-sm font-semibold text-ink">{title}</h2>
        <ul className="mt-3 grid grid-cols-4 gap-3">
          <PlanColumn
            name={plans.free?.label ?? "Free"}
            price={<p className="mt-2 text-2xl font-bold text-ink">{formatUsd(0)}</p>}
            lines={plans.free?.includes ?? []}
            offer={
              start
                ? null
                : {
                    word: "Downgrade",
                    working: working("portal"),
                    onPress: () => void store.getState().openPortal(),
                  }
            }
            busy={busy}
          />
          {ordered.map((plan) => (
            <PlanColumn
              key={plan.key}
              name={plan.label}
              price={
                <PaidPrice plan={plan} plans={plans} launch={start && state.launch_eligible} />
              }
              lines={plan.includes}
              offer={offerOf(plan)}
              busy={busy}
            />
          ))}
        </ul>
        {after}
      </section>
    );
  };

  return frame(
    <>
      {s.error && <Banner tone="error">{s.error}</Banner>}
      {s.notice && <Banner tone="info">{s.notice}</Banner>}
      {standing && <Banner tone={standing.tone}>{standing.text}</Banner>}
      {s.waiting && (
        <Banner tone="info">
          <span className="flex flex-wrap items-center gap-3">
            <Spinner />
            <span>
              Waiting for your payment to go through. This page updates by itself; it can take a few
              minutes.
            </span>
            <Button variant="ghost" onClick={() => void store.getState().refresh({ force: true })}>
              Check now
            </Button>
            <Button variant="ghost" onClick={() => store.getState().stopWaiting()}>
              Stop waiting
            </Button>
          </span>
        </Banner>
      )}

      <Section title="Credits">
        <Row label="Available now" value={formatCredits(usage.remaining)} />
        {state.wallet && (
          <>
            <Row label="Plan credits" value={formatCredits(state.wallet.plan)} />
            <Row label="Top-up credits" value={formatCredits(state.wallet.topup)} />
            {state.wallet.operator > 0 && (
              <Row label="Credits from ArtDaddy" value={formatCredits(state.wallet.operator)} />
            )}
          </>
        )}
        {usage.freeGrant && (
          <p className="mt-2 text-xs text-ink">
            {freeGrantMessage(usage.freeGrant, { canBuy: state.can_start_plan, formatDate })}
          </p>
        )}
      </Section>

      {sub && (
        <Section title="Your plan">
          <Row label="Plan" value={planLabel(sub.plan, plans.plans)} />
          {sub.cancels_at !== null ? (
            <Row label="Ends on" value={formatDate(sub.cancels_at)} />
          ) : (
            sub.renews_at !== null && <Row label="Renews on" value={formatDate(sub.renews_at)} />
          )}
          {sub.scheduled_plan && (
            <div className="mt-2">
              <p className="text-xs text-ink">
                Your plan switches to {planLabel(sub.scheduled_plan, plans.plans)}
                {sub.scheduled_at !== null
                  ? ` on ${formatDate(sub.scheduled_at)}`
                  : " at your next renewal"}
                .
              </p>
              <Button
                className="mt-2"
                disabled={busy}
                onClick={() => void store.getState().keepPlan()}
              >
                {working("keep") ? <Spinner /> : "Keep my current plan"}
              </Button>
            </div>
          )}
        </Section>
      )}

      {state.pending_change && (
        <Section title="Upgrade waiting for payment">
          <p className="text-xs text-ink">
            Your upgrade to {planLabel(state.pending_change.to_plan, plans.plans)} is waiting for
            payment.
            {state.pending_change.expires_at !== null &&
              ` The payment link works until ${formatDate(state.pending_change.expires_at)}.`}
          </p>
          <Button
            className="mt-2"
            variant="primary"
            disabled={busy}
            onClick={() => void store.getState().continueUpgrade()}
          >
            {working("continue") ? <Spinner /> : "Continue to payment"}
          </Button>
        </Section>
      )}

      {state.can_start_plan && plansGrid("Choose a plan", true)}

      {sub &&
        state.can_change_plan &&
        plansGrid(
          "Change plan",
          false,
          s.preview && (
            <PreviewPanel
              preview={s.preview}
              plans={plans.plans}
              busy={busy}
              working={working(`change:${s.preview.to_plan}`)}
              onConfirm={() => void store.getState().confirmChange()}
              onCancel={() => store.getState().dismissPreview()}
            />
          ),
        )}

      {state.can_topup && (
        <Section title="Add credits">
          <TopupBox
            plans={plans}
            state={state}
            busy={busy}
            working={working("topup")}
            onBuy={(usd) => void store.getState().buyTopup(usd)}
          />
        </Section>
      )}

      {(sub || state.wallet) && (
        <Section title="Billing details">
          <p className="text-xs text-ink-dim">
            Update your payment method, see your invoices, or cancel your plan.
          </p>
          <Button
            className="mt-2"
            disabled={busy}
            onClick={() => void store.getState().openPortal()}
          >
            {working("portal") ? <Spinner /> : "Manage billing"}
          </Button>
        </Section>
      )}

      <p className="mt-6 text-xs text-ink-dim">
        Prices are in US dollars and do not include tax; tax is added at checkout where it applies.
        Read our{" "}
        <button className="underline" onClick={() => void openBillingLink(RULE_PAGES.pricing)}>
          pricing
        </button>
        ,{" "}
        <button className="underline" onClick={() => void openBillingLink(RULE_PAGES.refunds)}>
          refund policy
        </button>{" "}
        and{" "}
        <button className="underline" onClick={() => void openBillingLink(RULE_PAGES.terms)}>
          terms
        </button>
        .
      </p>
    </>,
  );
}
