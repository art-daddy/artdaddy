// The billing screen: what the account has, what it can buy, and how to change it.
//
// It shows what the server says (./store) and decides nothing about money itself: which buttons
// exist follows the server's `can_*` flags, every price and credit amount is the server's (the
// Free column's $0 aside: Free is the plan of an account without one), and a payment is only
// believed once the server's own state has changed. The two quiet hints (./nudges) only compare
// numbers the server published, and say "about". Every button that changes the plan or starts a
// payment once its question is on screen takes only a press made on purpose (./ConfirmButton).
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import type { ReactNode } from "react";
import { useLocation, useNavigate } from "react-router-dom";

import {
  formatCredits,
  formatCreditsLeft,
  getUsage,
  refreshUsage,
  subscribeUsage,
} from "../api/usage";
import { Button, Spinner, cn } from "../components/ui";
import { PLANS_SCREEN } from "../lib/outOfCredits";
import { bestValuePlan, shownPriceCents } from "./bestValue";
import ConfirmButton from "./ConfirmButton";
import DowngradeDialog from "./DowngradeDialog";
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
  replacedSwitchMessage,
  SUPPORT,
} from "./messages";
import { maxNudge, renewalProcessing } from "./nudges";
import { openBillingLink, RULE_PAGES } from "./openLink";
import {
  downgradeQuestion,
  planDirection,
  planShape,
  questionStands,
  type PlanDirection,
  type PlanQuestion,
} from "./planChange";
import { isUnpaid, planFact, scheduledSwitchSentence, UNPAID_NO_CHANGE } from "./planStatus";
import { billingGrant } from "./session";
import { useBilling } from "./store";
import type { BillingState, PlanInfo, PlansView } from "./types";

type BillingHook = typeof useBilling;

/** The pause before the nth look at a payment that was started: quick at first, then easing off. */
export function pollDelayMs(attempt: number): number {
  return Math.min(30_000, Math.round(4_000 * 1.5 ** Math.max(0, attempt)));
}

/** After this long the screen stops looking by itself; "Check now" still works, except that a wait for a top-up known
 *  to be paid ends then. */
export const POLL_GIVE_UP_MS = 15 * 60 * 1000;

export interface Standing {
  tone: "warn" | "info";
  text: string;
  /** The fix is in the billing portal, so the note offers Manage billing beside it. */
  manageBilling?: boolean;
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
        manageBilling: true,
      };
    }
    case "on_hold":
      return {
        tone: "warn",
        text: "Your plan is on hold because a payment failed. Update your payment method in the billing portal to resume it.",
        manageBilling: true,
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

function Row({ label, value, warn = false }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className="flex items-baseline justify-between gap-4 py-1.5">
      <span className="text-xs text-ink-dim">{label}</span>
      <span
        className={cn(
          "truncate text-xs",
          warn
            ? "rounded-full border border-amber-500/40 bg-amber-500/10 px-2 text-amber-300"
            : "text-ink",
        )}
      >
        {value}
      </span>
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
        <span className="text-2xl font-bold">{formatUsd(shownPriceCents(plan, launch))}</span>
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

const DIRECTION_WORDS: Record<PlanDirection, "Upgrade" | "Downgrade" | "Change"> = {
  upgrade: "Upgrade",
  downgrade: "Downgrade",
  change: "Change",
};

const BEST_VALUE_WHY = "Most credits per dollar";

/** The owner's "(i) Best Value" tag, at the top of the column with the most credits per dollar at the price shown
 *  (./bestValue.ts). The (i) says why, to a pointer over the tag and to the keyboard on the (i). */
function BestValueTag() {
  const [open, setOpen] = useState(false);
  return (
    <div className="absolute -top-3 left-3 z-10">
      <span
        className="inline-flex items-center gap-1 rounded-full border border-brand/60 bg-raised px-2 py-0.5 text-[11px] font-semibold leading-4 text-ink"
        onMouseEnter={() => setOpen(true)}
        onMouseLeave={() => setOpen(false)}
      >
        <span
          role="img"
          aria-label={BEST_VALUE_WHY}
          tabIndex={0}
          onFocus={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={(e) => {
            if (e.key === "Escape") setOpen(false);
          }}
          className="inline-flex cursor-help rounded-full text-brand outline-none focus-visible:ring-1 focus-visible:ring-brand"
        >
          <svg
            aria-hidden="true"
            viewBox="0 0 16 16"
            className="h-3.5 w-3.5"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.5"
          >
            <circle cx="8" cy="8" r="6.25" />
            <path d="M8 7.25v4" strokeLinecap="round" />
            <circle cx="8" cy="4.75" r="0.9" fill="currentColor" stroke="none" />
          </svg>
        </span>
        Best Value
      </span>
      {open && (
        <span
          role="tooltip"
          className="absolute left-0 top-full mt-1 w-max max-w-[14rem] rounded-md border border-edge bg-raised px-2 py-1 text-xs font-normal text-ink shadow-lg"
        >
          {BEST_VALUE_WHY}
        </span>
      )}
    </div>
  );
}

/** One column of the plans: the name, the price, what it includes and, at its foot, "Current plan" or one button. The
 *  button shows its word; its name says where it goes ("Upgrade to Pro"). Upgrade is the page's call to act; Downgrade
 *  and Change are quiet. The Best Value plan carries its tag at the top. */
function PlanColumn({
  name,
  price,
  lines,
  offer,
  busy,
  best = false,
}: {
  name: string;
  price: ReactNode;
  lines: PlanInfo["includes"];
  offer: Offer;
  busy: boolean;
  best?: boolean;
}) {
  return (
    <li
      className={cn(
        "relative flex min-w-0 flex-col rounded-lg border bg-surface p-4",
        offer === null ? "border-brand/30" : "border-edge",
      )}
    >
      {best && <BestValueTag />}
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
        <ConfirmButton
          variant="primary"
          disabled={usd === null || busy}
          question="topup"
          onConfirm={() => usd !== null && onBuy(usd)}
        >
          {working ? <Spinner /> : "Add credits"}
        </ConfirmButton>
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

/** What a question about a change of plan says of the switch that is set, or null when there is nothing to say: none is
 *  set, or it goes to the same plan. */
function replacedSwitch(question: PlanQuestion, plans: readonly PlanInfo[]): string | null {
  const to = question.seen.scheduled_plan;
  if (to === question.to_plan) return null;
  return replacedSwitchMessage(typeof to === "string" ? planLabel(to, plans) : to);
}

/** The question before a move up; a move down is asked in ./DowngradeDialog.tsx. */
function PreviewPanel({
  preview,
  plans,
  busy,
  working,
  onConfirm,
  onCancel,
}: {
  preview: PlanQuestion;
  plans: PlanInfo[];
  busy: boolean;
  working: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const panel = useRef<HTMLDivElement>(null);
  // It comes up under the plans, which can be below the window, and is asked again when the account has moved.
  useEffect(() => {
    panel.current?.scrollIntoView?.({ block: "nearest" });
  }, [preview]);
  const from = planLabel(preview.from_plan, plans);
  const to = planLabel(preview.to_plan, plans);
  const amount =
    preview.total_amount !== null && preview.currency
      ? formatMoney(preview.total_amount, preview.currency)
      : null;
  const monthly = `${formatUsd(preview.seen.new_price_cents)}/month`;
  const replaced = replacedSwitch(preview, plans);
  const replaces = replaced === null ? "" : ` ${replaced}`;
  const credits =
    preview.credits_added === null
      ? ""
      : ` You get ${formatCredits(preview.credits_added)} credits right away.`;
  // The new month starts when the upgrade is paid, so on the payment page's own time only today's payment has this day.
  const ifToday = preview.collect === "payment_link" ? " if you pay today" : "";
  const renews =
    preview.renews_at === null
      ? ""
      : ` Your plan renews on ${formatDate(preview.renews_at)}${ifToday}.`;
  const terms = `${credits} ${to} costs ${monthly}.${renews}${replaces}`;
  const difference = "the difference for the rest of this period";
  let text: string;
  let confirm: string;
  if (preview.collect === "payment_link") {
    // The payment is made up when the page is, so until then the amount is an estimate and the page has the last word.
    const pay = amount === null ? difference : `about ${amount}`;
    text = `You'll pay ${pay} now (tax included) to move from ${from} to ${to}. The payment page shows the exact amount.${terms}`;
    confirm = "Continue to payment";
  } else if (preview.collect === "saved_method") {
    text = `We'll charge ${amount ?? difference} (tax included) to your saved payment method now, to move from ${from} to ${to}.${terms}`;
    confirm = "Upgrade now";
  } else {
    text = `There is nothing to pay now. Your plan changes to ${to} right away.${terms}`;
    confirm = "Upgrade now";
  }
  return (
    <div
      ref={panel}
      className="mt-3 scroll-mb-4 scroll-mt-20 rounded-md border border-edge bg-surface p-3"
      role="group"
      aria-label="Confirm plan change"
    >
      <p className="text-xs text-ink">{text}</p>
      <div className="mt-3 flex gap-2">
        <ConfirmButton
          variant="primary"
          disabled={busy}
          question={JSON.stringify(preview)}
          onConfirm={onConfirm}
        >
          {working ? <Spinner /> : confirm}
        </ConfirmButton>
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
  // The move down the person is being asked about: the question of a lower plan, or null for Free, and what the account
  // was like when it was asked. Nothing is sent while it is asked; it belongs to the grant it was asked under.
  const [asking, setAsking] = useState<{ question: PlanQuestion | null; shape: string } | null>(
    null,
  );

  // Opening the page is the moment the balance needs to be current.
  useEffect(() => {
    void refreshUsage();
  }, []);

  // What is shown belongs to the grant it was read under. When the grant ends (a sign-out, a change of server, billing
  // closing) or the page goes, it is dropped, so a later visitor never sees this account's plan, and an answer still
  // in flight is thrown away (the store also empties itself the moment a grant ends).
  useEffect(() => {
    if (!grant) return;
    void store.getState().load();
    return () => {
      store.getState().reset();
      setAsking(null);
    };
  }, [store, grant]);

  // Back from the browser: look again at once. Only while billing is open.
  useEffect(() => {
    if (!grant) return;
    const onFocus = () => void store.getState().refresh({ quiet: true });
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [store, grant]);

  // A payment was started: keep looking, quickly at first, until the account changes. Only while billing is open.
  // A top-up learned to be paid is looked for afresh, and when that looking ends so does its wait: its credits can
  // have been spent before any read showed them.
  const waitingSince = s.waiting?.since ?? null;
  const paid = s.waiting?.paid ?? false;
  useEffect(() => {
    if (!grant || waitingSince === null) return;
    const startedAt = Date.now();
    let attempt = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const schedule = () => {
      if (Date.now() - startedAt > POLL_GIVE_UP_MS) {
        if (store.getState().waiting?.paid) store.getState().stopWaiting();
        return;
      }
      timer = setTimeout(() => {
        void store.getState().refresh({ quiet: true, force: true });
        attempt += 1;
        schedule();
      }, pollDelay(attempt));
    };
    schedule();
    return () => clearTimeout(timer);
  }, [store, grant, waitingSince, paid, pollDelay]);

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
  const fact = sub && planFact(sub);
  const current = plans.plans.find((p) => p.key === sub?.plan) ?? null;
  const ordered = [...plans.plans].sort((a, b) => a.rank - b.rank);

  // The plans side by side, like the website's pricing page: Free first and always there, then the server's plans by
  // rank. An account without a plan is on Free, and buys a plan. A subscriber previews a change up (or one the screen
  // cannot place) before anything changes; a move down, the screen's or the server's word, is asked about in
  // ./DowngradeDialog.tsx. Moving to Free is cancelling the plan at the end of its period, which billing does.
  const plansGrid = (title: string, start: boolean, after?: ReactNode) => {
    const launch = start && state.launch_eligible;
    const best = bestValuePlan(plans.plans, launch);
    const offerOf = (plan: PlanInfo): Offer => {
      if (start) {
        return {
          word: "Upgrade",
          working: working(`plan:${plan.key}`),
          onPress: () => void store.getState().buyPlan(plan.key),
        };
      }
      if (plan.key === sub?.plan) return null;
      const word = DIRECTION_WORDS[planDirection(sub?.plan, plan, plans.plans)];
      const question = downgradeQuestion(state, plans, plan.key);
      if (question !== null) {
        return {
          word,
          working: working(`change:${plan.key}`),
          onPress: () => setAsking({ question, shape: question.shape }),
        };
      }
      return {
        word,
        // The dialog a move down is asked in closes on the yes, so this button shows the change under way.
        working:
          working(`preview:${plan.key}`) || (s.preview === null && working(`change:${plan.key}`)),
        onPress: () => void store.getState().previewChange(plan.key),
      };
    };
    return (
      <section className="mt-6">
        <h2 className="text-sm font-semibold text-ink">{title}</h2>
        <ul className="mt-5 grid grid-cols-4 gap-3">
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
                    onPress: () => setAsking({ question: null, shape: planShape(state) }),
                  }
            }
            busy={busy}
          />
          {ordered.map((plan) => (
            <PlanColumn
              key={plan.key}
              name={plan.label}
              price={<PaidPrice plan={plan} plans={plans} launch={launch} />}
              lines={plan.includes}
              offer={offerOf(plan)}
              busy={busy}
              best={plan.key === best}
            />
          ))}
        </ul>
        {after}
      </section>
    );
  };

  // The question about a move down, while it still stands: the account is as it was when it was asked, and a lower plan
  // is still lower than it, at the same price. When it no longer stands it is dropped, not shown.
  const askingStands =
    asking !== null &&
    (asking.question === null
      ? state.can_change_plan && planShape(state) === asking.shape
      : questionStands(asking.question, state, plans));
  if (asking !== null && !askingStands) setAsking(null);

  // The store's question about a move down: asked again after the account moved, or about a move the screen could not
  // place until the server answered. It is asked in the same dialog, with the reason there.
  const askedByStore =
    asking === null && sub && state.can_change_plan && s.preview?.kind === "downgrade"
      ? s.preview
      : null;
  const why = askedByStore && s.error;
  const error = why ? null : s.error;

  return frame(
    <>
      {/* What a press led to stays in view, however far down the button that led to it is. */}
      {(error || working("check") || s.notice || s.waiting) && (
        <div className="sticky top-0 z-20 mt-2 bg-bg pt-2 [&>:first-child]:mt-0">
          {error && (
            <Banner tone="error">
              {s.unseen ? (
                <span className="flex flex-wrap items-center gap-3">
                  <span>{error}</span>
                  <Button disabled={busy} onClick={() => void store.getState().checkAgain()}>
                    Check again
                  </Button>
                </span>
              ) : (
                error
              )}
            </Banner>
          )}
          {working("check") && (
            <Banner tone="info">
              <span className="flex flex-wrap items-center gap-3">
                <Spinner />
                <span>Checking your plan again…</span>
              </span>
            </Banner>
          )}
          {s.notice && <Banner tone="info">{s.notice}</Banner>}
          {s.waiting && (
            <Banner tone="info">
              <span className="flex flex-wrap items-center gap-3">
                <Spinner />
                <span>
                  {paid ? "Waiting for your credits." : "Waiting for your payment to go through."}{" "}
                  This page updates by itself; it can take a few minutes.
                </span>
                <Button
                  variant="ghost"
                  onClick={() => void store.getState().refresh({ force: true })}
                >
                  Check now
                </Button>
                <Button variant="ghost" onClick={() => store.getState().stopWaiting()}>
                  Stop waiting
                </Button>
              </span>
            </Banner>
          )}
        </div>
      )}
      {standing && (
        <Banner tone={standing.tone}>
          {standing.manageBilling ? (
            <span className="flex flex-wrap items-center gap-3">
              <span>{standing.text}</span>
              <Button
                variant="primary"
                disabled={busy}
                onClick={() => void store.getState().openPortal()}
              >
                {working("portal") ? <Spinner /> : "Manage billing"}
              </Button>
            </span>
          ) : (
            standing.text
          )}
        </Banner>
      )}

      {/* Not called by the screen's own name: the title alone carries that. */}
      <Section title="Your credits">
        <Row label="Available now" value={formatCreditsLeft(usage.remaining)} />
        {state.wallet && (
          <>
            <Row label="Plan credits" value={formatCreditsLeft(state.wallet.plan)} />
            <Row label="Top-up credits" value={formatCreditsLeft(state.wallet.topup)} />
            {state.wallet.operator > 0 && (
              <Row label="Credits from ArtDaddy" value={formatCreditsLeft(state.wallet.operator)} />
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
          {fact && <Row {...fact} />}
          {sub.scheduled_plan && (
            <div className="mt-2">
              <p className="text-xs text-ink">
                {scheduledSwitchSentence(sub, planLabel(sub.scheduled_plan, plans.plans))}
              </p>
              <ConfirmButton
                className="mt-2"
                disabled={busy}
                question={`keep ${sub.plan}, not ${sub.scheduled_plan} on ${sub.scheduled_at}`}
                onConfirm={() => void store.getState().keepPlan()}
              >
                {working("keep") ? <Spinner /> : "Keep my current plan"}
              </ConfirmButton>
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
          s.preview?.kind === "upgrade" && (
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

      {sub &&
        isUnpaid(sub) &&
        !state.can_change_plan &&
        !state.blocked &&
        !state.pending_change && (
          <Section title="Change plan">
            <p className="text-xs text-ink">{UNPAID_NO_CHANGE}</p>
          </Section>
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

      {asking !== null && askingStands && sub && (
        <DowngradeDialog
          from={current}
          fromLabel={planLabel(sub.plan, plans.plans)}
          to={plans.plans.find((p) => p.key === asking.question?.to_plan) ?? null}
          free={{ label: plans.free?.label ?? "Free", includes: plans.free?.includes ?? [] }}
          startsAt={asking.question?.effective_at ?? null}
          replaces={asking.question && replacedSwitch(asking.question, plans.plans)}
          busy={busy}
          onKeep={() => setAsking(null)}
          onDowngrade={() => {
            setAsking(null);
            if (asking.question) void store.getState().downgrade(asking.question);
            else void store.getState().openPortal();
          }}
        />
      )}
      {askedByStore && sub && (
        <DowngradeDialog
          from={current}
          fromLabel={planLabel(sub.plan, plans.plans)}
          to={plans.plans.find((p) => p.key === askedByStore.to_plan) ?? null}
          free={{ label: plans.free?.label ?? "Free", includes: plans.free?.includes ?? [] }}
          startsAt={askedByStore.effective_at}
          replaces={replacedSwitch(askedByStore, plans.plans)}
          busy={busy}
          why={why}
          onKeep={() => store.getState().dismissPreview()}
          onDowngrade={() => {
            store.getState().dismissPreview();
            void store.getState().downgrade(askedByStore);
          }}
        />
      )}
    </>,
  );
}
