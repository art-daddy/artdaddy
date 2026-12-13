// The two switches a paid plan offers (art-daddy/backlog#12): the corner watermark and the end card. They exist only while paid plans are
// open for this account, as the newest /usage reply says (src/api/usage.ts): with billing off nothing of them is asked or drawn, so the app
// is what it was before billing existed (src/billing/billingOff.test.tsx). Then each is drawn only while the account's export policy says
// the person may turn it off, and both are on until the person turns one off. The choice is kept on this computer for each account
// (store/brandingSwitches.ts). An export asks for the policy again when it starts, so a plan that has ended brings the full branding back
// whatever is ticked here.
import { useEffect, useState, useSyncExternalStore } from "react";

import { fetchExportPolicy, type ExportPolicy } from "../api/auth";
import { getUsage, subscribeUsage } from "../api/usage";
import { useAuth } from "../store/auth";
import { switchesFor, useBrandingSwitches } from "../store/brandingSwitches";
import type { BrandingSwitches as Switches } from "../timeline/brandingChoice";

const NAMES: ReadonlyArray<{ name: keyof Switches; label: string; offered: keyof ExportPolicy }> = [
  { name: "watermark", label: "Watermark", offered: "watermark_optional" },
  { name: "endCard", label: "End card", offered: "end_card_optional" },
];

/** The switches the signed-in account may use, and what each is set to; null while there are none (a free account, no answer yet). It asks
 *  the server as it starts, so only a view drawn while billing is open uses it (useBillingOpen). */
function useOffer(): {
  userId: string;
  offered: typeof NAMES;
  on: Switches;
  set: (change: Partial<Switches>) => void;
} | null {
  const userId = useAuth((s) => s.profile?.user_id ?? "");
  const saved = useBrandingSwitches((s) => s.saved);
  const set = useBrandingSwitches((s) => s.set);
  // The answer is kept with the account it is for: one that comes after the account changed is never drawn.
  const [answer, setAnswer] = useState<{ userId: string; policy: ExportPolicy | null } | null>(
    null,
  );
  useEffect(() => {
    if (!userId) return;
    let live = true;
    const keep = (policy: ExportPolicy | null): void => {
      if (live) setAnswer({ userId, policy });
    };
    fetchExportPolicy(userId).then(keep, () => keep(null));
    return () => {
      live = false;
    };
  }, [userId]);
  const policy = answer?.userId === userId ? answer.policy : null;
  const offered = NAMES.filter((entry) => policy?.[entry.offered] === true);
  if (!userId || offered.length === 0) return null;
  return {
    userId,
    offered,
    on: switchesFor(saved, userId),
    set: (change) => set(userId, change),
  };
}

function Boxes({ offer }: { offer: NonNullable<ReturnType<typeof useOffer>> }): JSX.Element {
  return (
    <>
      {offer.offered.map(({ name, label }) => (
        <label key={name} className="inline-flex items-center gap-2">
          <input
            type="checkbox"
            checked={offer.on[name]}
            onChange={(e) => offer.set({ [name]: e.target.checked })}
            className="accent-accent"
          />
          {label}
        </label>
      ))}
    </>
  );
}

/** Whether paid plans are open for this account now. What the switches hold (the policy's answer) goes when billing closes, so billing
 *  that opens again draws them only from a new answer. */
function useBillingOpen(): boolean {
  return useSyncExternalStore(subscribeUsage, () => getUsage().billing !== undefined);
}

/** The export dialog's row. */
export default function BrandingSwitches(): JSX.Element | null {
  return useBillingOpen() ? <Row /> : null;
}

function Row(): JSX.Element | null {
  const offer = useOffer();
  if (!offer) return null;
  return (
    <div
      role="group"
      aria-label="Branding"
      className="flex items-center gap-3 text-xs text-neutral-400"
    >
      <span className="w-20 shrink-0">Branding</span>
      <div className="flex min-h-9 min-w-0 flex-1 flex-wrap items-center gap-x-4 gap-y-1 text-sm text-neutral-100">
        <Boxes offer={offer} />
      </div>
    </div>
  );
}

/** The account page's section. */
export function BrandingSection(): JSX.Element | null {
  return useBillingOpen() ? <Section /> : null;
}

function Section(): JSX.Element | null {
  const offer = useOffer();
  if (!offer) return null;
  return (
    <section
      aria-label="Export branding"
      className="mt-4 rounded-lg border border-edge bg-surface p-4"
    >
      <h2 className="text-sm font-semibold text-ink">Exports</h2>
      <p className="mt-1 text-xs text-ink-dim">
        What your exported videos carry while your plan is active. The full branding returns when it
        ends.
      </p>
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-ink">
        <Boxes offer={offer} />
      </div>
    </section>
  );
}
