// The billing screen's state and every action it can take.
//
// The rules that matter for money live here, in one place a test can reach:
//  * One action at a time (`busy`): a second click while the first is in flight does nothing, so a
//    nervous double click cannot start two purchases.
//  * A purchase's request id comes from ./intents: the same id is re-sent after a failure (the
//    server then hands back what it already made) and dropped once the request succeeded.
//  * The screen shows what the SERVER says (plans, prices, credits, what can be done). It never
//    adds, converts or predicts a number of its own, except the plain product of a whole-dollar
//    top-up and the rate the server published, which the server re-checks and grants itself.
//  * "Waiting for payment" ends because the server's state CHANGED, never because a link was
//    opened or came back: the return link and a window focus only ask for a fresh read.
import { create } from "zustand";

import { refreshUsage } from "../api/usage";
import { isExpected, toUserMessage } from "../lib/errors";
import { captureError } from "../observability/sentry";
import { billingApi, type BillingApi } from "./api";
import { BillingError } from "./errors";
import { formatDate, planLabel } from "./format";
import { changeIntent, clearIntent, intentId, planIntent, topupIntent } from "./intents";
import { openBillingLink } from "./openLink";
import type {
  BillingState,
  CheckoutView,
  PlanChangeView,
  PlanPreviewView,
  PlansView,
} from "./types";

export interface BillingDeps {
  api: BillingApi;
  openLink: (url: string) => Promise<boolean>;
  now: () => number;
  /** The balance readout elsewhere in the app follows what billing learns. */
  onChanged: () => void;
}

export interface WaitingFor {
  since: number;
  /** What the account looked like when the payment page was opened; a different one means it landed.
   *  Null when the account had not been read yet: the first read then becomes the baseline. */
  signature: string | null;
}

export interface BillingStore {
  plans: PlansView | null;
  state: BillingState | null;
  loading: boolean;
  error: string | null;
  notice: string | null;
  /** The action in flight (`plan:pro`, `topup`, `portal`, ...); null when idle. */
  busy: string | null;
  waiting: WaitingFor | null;
  /** A plan change the person is looking at, not yet confirmed. */
  preview: PlanPreviewView | null;
  load: () => Promise<void>;
  /** Ask the server (which asks Dodo) what the account is. `quiet` keeps a failure off the screen;
   *  `force` skips this side's pause between reads (the server keeps its own). */
  refresh: (options?: { quiet?: boolean; force?: boolean }) => Promise<void>;
  buyPlan: (plan: string) => Promise<void>;
  buyTopup: (usd: number) => Promise<void>;
  previewChange: (plan: string) => Promise<void>;
  dismissPreview: () => void;
  confirmChange: () => Promise<void>;
  keepPlan: () => Promise<void>;
  openPortal: () => Promise<void>;
  continueUpgrade: () => Promise<void>;
  stopWaiting: () => void;
  reset: () => void;
}

/** What changes when money moves: the plan, its status, a scheduled or open change, the credits, a hold or a block. */
export function signatureOf(state: BillingState): string {
  return JSON.stringify([
    state.subscription?.plan ?? null,
    state.subscription?.status ?? null,
    state.subscription?.scheduled_plan ?? null,
    state.pending_change?.to_plan ?? null,
    state.wallet?.plan ?? 0,
    state.wallet?.topup ?? 0,
    state.wallet?.operator ?? 0,
    state.wallet?.frozen ?? false,
    state.blocked,
  ]);
}

const MIN_REFRESH_GAP_MS = 5_000;

/** The server could not say what a request did (no answer, or it says it is unresolved): read, do not guess. */
function outcomeUnsure(e: unknown): boolean {
  return (
    e instanceof BillingError &&
    (e.outcomeUnknown ||
      e.code === "billing_checkout_unresolved" ||
      e.code === "billing_change_unresolved")
  );
}

/** A reply that arrived after the store was reset (the account signed out): dropped without a trace. */
class StaleReply extends Error {}

function report(e: unknown, action: string): void {
  if (!isExpected(e)) captureError(e, { phase: "billing", action });
}

export function createBillingStore(deps: BillingDeps) {
  return create<BillingStore>()((set, get) => {
    let lastRefreshAt = -Infinity;
    let refreshing: Promise<void> | null = null;
    /** Bumped by `reset`: what was asked before it must not reach what is shown after it. */
    let epoch = 0;

    /** An api call whose answer, or failure, is thrown away if the store was reset while it was out. */
    const fresh = async <T>(call: Promise<T>): Promise<T> => {
      const mine = epoch;
      let value: T;
      try {
        value = await call;
      } catch (e) {
        throw mine === epoch ? e : new StaleReply();
      }
      if (mine !== epoch) throw new StaleReply();
      return value;
    };

    const apply = (state: BillingState) => {
      const { waiting, state: previous } = get();
      const signature = signatureOf(state);
      const changed = previous === null || signatureOf(previous) !== signature;
      const landed =
        waiting !== null && waiting.signature !== null && waiting.signature !== signature;
      set({
        state,
        ...(landed
          ? { waiting: null, notice: "Your account has been updated." }
          : waiting !== null && waiting.signature === null
            ? { waiting: { ...waiting, signature } }
            : {}),
      });
      if (changed) deps.onChanged(); // the balance shown elsewhere follows, but only when something moved
    };

    /** One action at a time. Returns without doing anything when another is running. */
    const run = async (key: string, work: () => Promise<void>) => {
      if (get().busy !== null) return;
      const mine = epoch;
      set({ busy: key, error: null, notice: null });
      try {
        await work();
      } catch (e) {
        if (e instanceof StaleReply) return;
        report(e, key.split(":")[0]);
        set({ error: toUserMessage(e) });
        if (outcomeUnsure(e)) {
          // What the request did is not known, so what the person was looking at may be stale:
          // close it and show what the account really is before anything is tried again.
          set({ preview: null });
          void get().refresh({ quiet: true, force: true });
        }
      } finally {
        if (mine === epoch) set({ busy: null });
      }
    };

    const openAndWait = async (url: string): Promise<boolean> => {
      const opened = await deps.openLink(url);
      if (!opened) {
        set({ error: "We couldn't open your browser. Please try again." });
        return false;
      }
      const state = get().state;
      set({ waiting: { since: deps.now(), signature: state ? signatureOf(state) : null } });
      return true;
    };

    /** What to do with the checkout a request answered with: open its payment page, or say why not. */
    const present = async (view: CheckoutView, intent: string): Promise<void> => {
      if (view.state === "rejected") {
        clearIntent(intent); // Dodo refused it outright, so nothing exists and a new request is safe
        throw new BillingError(400, "billing_product_not_supported", "rejected");
      }
      if (view.state !== "ready" || !view.checkout_url) {
        // Still being made, or its outcome is not known: the id stays, so a retry reads this same request.
        throw new BillingError(409, "billing_checkout_unresolved", `checkout is ${view.state}`);
      }
      if (view.payment_status === "succeeded") {
        clearIntent(intent); // paid: the next purchase of this is a new one
        set({ notice: "That payment has already gone through." });
        await get().refresh({ quiet: true, force: true });
        return;
      }
      if (view.payment_status === "processing") {
        // On its way: the id stays (if it fails, the same page lets the person pay again).
        const state = get().state;
        set({
          notice: "Your payment is being processed. This page updates as soon as it lands.",
          waiting: { since: deps.now(), signature: state ? signatureOf(state) : null },
        });
        return;
      }
      if (await openAndWait(view.checkout_url)) clearIntent(intent); // opened: the next purchase is a new intent
    };

    const checkout = async (
      intent: string,
      request: (id: string) => Promise<CheckoutView>,
    ): Promise<void> => {
      const id = intentId(intent, deps.now());
      let view: CheckoutView;
      try {
        view = await fresh(request(id));
      } catch (e) {
        if (!(e instanceof BillingError) || e.code !== "billing_checkout_unresolved") throw e;
        // The server is still making this checkout, or lost the answer. It says to read that
        // request's status and never to start a new request, so the id stays and its status is read.
        view = await fresh(deps.api.checkout(id));
      }
      await present(view, intent);
    };

    const describeChange = (view: PlanChangeView): string => {
      const plans = get().plans?.plans ?? [];
      if (view.kind === "downgrade") {
        const when =
          view.effective_at !== null
            ? ` on ${formatDate(view.effective_at)}`
            : " at your next renewal";
        return `Your plan will switch to ${planLabel(view.to_plan, plans)}${when}. You keep your current plan until then.`;
      }
      return "Your upgrade is being processed. Your new credits arrive when the payment lands.";
    };

    return {
      plans: null,
      state: null,
      loading: false,
      error: null,
      notice: null,
      busy: null,
      waiting: null,
      preview: null,

      load: async () => {
        set({ loading: true, error: null });
        try {
          const [plans, state] = await fresh(Promise.all([deps.api.plans(), deps.api.state()]));
          set({ plans, state, loading: false });
        } catch (e) {
          if (e instanceof StaleReply) return;
          report(e, "load");
          set({ loading: false, error: toUserMessage(e) });
          return;
        }
        // The fast read is on screen; now the one that asks Dodo, which also finds a payment whose
        // notification never arrived.
        void get().refresh({ quiet: true });
      },

      refresh: async (options) => {
        if (refreshing) return refreshing;
        if (!options?.force && deps.now() - lastRefreshAt < MIN_REFRESH_GAP_MS) return;
        lastRefreshAt = deps.now();
        const mine = epoch;
        const reading = (async () => {
          try {
            apply(await fresh(deps.api.refresh()));
          } catch (e) {
            if (e instanceof StaleReply) return;
            report(e, "refresh");
            if (!options?.quiet) set({ error: toUserMessage(e) });
          } finally {
            if (mine === epoch) refreshing = null;
          }
        })();
        refreshing = reading;
        return reading;
      },

      buyPlan: (plan) =>
        run(`plan:${plan}`, () =>
          checkout(planIntent(plan), (id) =>
            deps.api.createCheckout({ request_id: id, kind: "plan", plan }),
          ),
        ),

      buyTopup: (usd) =>
        run("topup", () =>
          checkout(topupIntent(usd), (id) =>
            deps.api.createCheckout({ request_id: id, kind: "topup", topup_usd: usd }),
          ),
        ),

      previewChange: (plan) =>
        run(`preview:${plan}`, async () => {
          set({ preview: await fresh(deps.api.previewChange(plan)) });
        }),

      dismissPreview: () => set({ preview: null }),

      confirmChange: async () => {
        const preview = get().preview;
        if (!preview) return;
        await run(`change:${preview.to_plan}`, async () => {
          const intent = changeIntent(preview.to_plan);
          // A failure keeps the id: the server says to read the billing status and never to use a new one.
          const view = await fresh(
            deps.api.changePlan(intentId(intent, deps.now()), preview.to_plan),
          );
          clearIntent(intent); // done: the next change to this plan is a new decision
          set({ preview: null });
          if (view.payment_link) await openAndWait(view.payment_link);
          else set({ notice: describeChange(view) });
          await get().refresh({ quiet: true, force: true });
        });
      },

      keepPlan: () =>
        run("keep", async () => {
          apply(await fresh(deps.api.cancelScheduledChange()));
          set({ notice: "Your plan will stay as it is." });
        }),

      openPortal: () =>
        run("portal", async () => {
          const { portal_url } = await fresh(deps.api.portal());
          if (!(await deps.openLink(portal_url))) {
            set({ error: "We couldn't open your browser. Please try again." });
          }
        }),

      continueUpgrade: () =>
        run("continue", async () => {
          const link = get().state?.pending_change?.payment_link;
          if (link) await openAndWait(link);
        }),

      stopWaiting: () => set({ waiting: null }),

      reset: () => {
        epoch += 1;
        refreshing = null;
        lastRefreshAt = -Infinity;
        set({
          plans: null,
          state: null,
          loading: false,
          error: null,
          notice: null,
          busy: null,
          waiting: null,
          preview: null,
        });
      },
    };
  });
}

export const useBilling = createBillingStore({
  api: billingApi,
  openLink: openBillingLink,
  now: () => Date.now(),
  onChanged: () => void refreshUsage(),
});
