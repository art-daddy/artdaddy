import { useEffect, useRef, useSyncExternalStore } from "react";

import { getUsage, subscribeUsage, type UsageState } from "../api/usage";
import { notEnoughLeft, showGetMoreCredits, subscribeNotEnough } from "../billing/getMoreCredits";
import { requestBillingScreen } from "../billing/returnLink";
import { billingGrant, type BillingGrant } from "../billing/session";
import { useBilling } from "../billing/store";
import type { BillingState } from "../billing/types";
import { GET_MORE_CREDITS } from "../lib/outOfCredits";
import { cn } from "./ui";

/** "Get more credits", opening the plans screen: the one button the top bar and the chat both show (art-daddy/backlog#846).
 *  Never where paid plans are closed. */
export default function GetMoreCreditsButton({ className }: { className?: string }) {
  const plansOpen = useSyncExternalStore(subscribeUsage, () => getUsage().billing !== undefined);
  if (!plansOpen) return null;
  return (
    <button
      type="button"
      onClick={() => requestBillingScreen("open")}
      className={cn(
        "rounded bg-accent px-2 py-0.5 text-[11px] font-medium text-white transition hover:bg-indigo-500",
        className,
      )}
    >
      {GET_MORE_CREDITS}
    </button>
  );
}

/** What the balance says about a plan, so a plan bought or ended elsewhere (in the browser) has the account read again. */
function walletKind(wallet: UsageState["wallet"]): string {
  if (wallet === undefined) return "none";
  if (wallet.frozen) return "frozen";
  return wallet.plan > 0 ? "plan" : "wallet";
}

/** The top bar's "Get more credits", beside the profile button: always for an account with no active subscription, and for
 *  one with a subscription only once it ran out (../billing/getMoreCredits.ts says when). Whether there is a subscription is
 *  what the account says (/billing/state, through the billing store): read when paid plans open, when the balance says a
 *  plan came or went, and again with the next balance while it could not be read. Until it is known, an account with
 *  credits is offered nothing. */
export function TopBarGetMoreCredits() {
  const usage = useSyncExternalStore(subscribeUsage, getUsage);
  const notEnough = useSyncExternalStore(subscribeNotEnough, notEnoughLeft);
  const state = useBilling((s) => s.state);
  const missing = useBilling((s) => s.state === null && !s.loading && s.plans === null);
  const grant = usage.billing === undefined ? null : billingGrant();
  const kind = walletKind(usage.wallet);
  const retry = missing ? usage : null;
  const asked = useRef<{ grant: BillingGrant; kind: string } | null>(null);
  // The account as last read under this grant, kept while the plans screen empties the store on its way out, so the button
  // does not blink while the account is read again.
  const seen = useRef<{ grant: BillingGrant; state: BillingState } | null>(null);

  useEffect(() => {
    if (grant !== null && state !== null) seen.current = { grant, state };
  }, [grant, state]);

  useEffect(() => {
    if (grant === null) return;
    const last = asked.current;
    if (!missing && last !== null && last.grant === grant && last.kind === kind) return;
    asked.current = { grant, kind };
    void useBilling.getState().readState();
  }, [grant, kind, missing, retry]);

  const known = state ?? (seen.current?.grant === grant ? seen.current.state : null);
  return showGetMoreCredits({ usage, state: known, notEnough }) ? <GetMoreCreditsButton /> : null;
}
