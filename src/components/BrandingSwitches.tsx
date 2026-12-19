// The two switches a paid plan offers (art-daddy/backlog#12): the corner watermark and the end card. They are a section of the Settings
// page, which the profile opens, and nowhere else; the export window offers no way to turn either off (art-daddy/backlog#910 and the
// owner's decisions of 19 Dec 2026). They exist only while paid plans are open for this account, as the newest /usage reply says
// (src/api/usage.ts): with billing off nothing of them is asked or drawn, so the app is what it was before billing existed
// (src/billing/billingOff.test.tsx). Then a paid account gets each switch its export policy lets it turn off, both on until the person
// turns one off; a free account sees what its exports carry as switches shown on but locked, with the way to the plans (the owner's pick
// A). The choice is kept on this computer for each account (store/brandingSwitches.ts). An export reads it, and asks for the policy again,
// when it starts, so a plan that has ended brings the full branding back whatever is ticked here.
import { useEffect, useState, useSyncExternalStore } from "react";

import { fetchExportPolicy, type ExportPolicy } from "../api/auth";
import { getUsage, subscribeUsage } from "../api/usage";
import { requestBillingScreen } from "../billing/returnLink";
import { useAuth } from "../store/auth";
import { switchesFor, useBrandingSwitches } from "../store/brandingSwitches";
import type { BrandingSwitches as Switches } from "../timeline/brandingChoice";

const NAMES: ReadonlyArray<{
  name: keyof Switches;
  label: string;
  carried: keyof ExportPolicy;
  offered: keyof ExportPolicy;
}> = [
  { name: "watermark", label: "Watermark", carried: "watermark", offered: "watermark_optional" },
  { name: "endCard", label: "End card", carried: "end_card", offered: "end_card_optional" },
];

type Offer =
  | {
      kind: "paid";
      offered: typeof NAMES;
      on: Switches;
      set: (change: Partial<Switches>) => void;
    }
  /** The server says outright that neither can be turned off: what the account's exports carry, shown on and locked. */
  | { kind: "free"; carried: typeof NAMES };

/** The switches the signed-in account may use and what each is set to, or what a free account's exports carry; null while there is no
 *  answer, or one that names no switch (an older server). It asks the server as it starts, so only a view drawn while billing is open
 *  uses it (useBillingOpen). */
function useOffer(): Offer | null {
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
  if (!userId || !policy) return null;
  const offered = NAMES.filter((entry) => policy[entry.offered] === true);
  if (offered.length > 0)
    return {
      kind: "paid",
      offered,
      on: switchesFor(saved, userId),
      set: (change) => set(userId, change),
    };
  const carried = NAMES.filter((entry) => policy[entry.carried] === true);
  return NAMES.every((entry) => policy[entry.offered] === false) && carried.length > 0
    ? { kind: "free", carried }
    : null;
}

function Boxes({ offer }: { offer: Extract<Offer, { kind: "paid" }> }): JSX.Element {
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

/** A free account's: on whatever was saved while it had a plan, and nothing here changes or saves anything. */
function Locked({ offer }: { offer: Extract<Offer, { kind: "free" }> }): JSX.Element {
  return (
    <>
      {offer.carried.map(({ name, label }) => (
        <label key={name} className="inline-flex items-center gap-2">
          <input type="checkbox" checked disabled className="accent-accent" />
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

/** The Settings page's section. */
export function BrandingSection(): JSX.Element | null {
  return useBillingOpen() ? <Section /> : null;
}

// Its text follows the owner's rule (19 Dec 2026): anything a person reads is normal white text; small grey type only for secondary hints.
function Section(): JSX.Element | null {
  const offer = useOffer();
  if (!offer) return null;
  return (
    <section
      aria-label="Export branding"
      className="mt-4 rounded-lg border border-edge bg-surface p-4"
    >
      <h2 className="text-sm font-semibold text-ink">Exports</h2>
      {offer.kind === "paid" && (
        <p className="mt-1 text-xs text-ink-dim">
          What your exported videos carry while your plan is active. The full branding returns when
          it ends.
        </p>
      )}
      <div className="mt-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-sm text-ink">
        {offer.kind === "paid" ? <Boxes offer={offer} /> : <Locked offer={offer} />}
      </div>
      {offer.kind === "free" && (
        <p className="mt-2 text-sm text-ink">
          {offer.carried.length > 1
            ? "Paid plans can turn these off."
            : "Paid plans can turn this off."}{" "}
          <button
            type="button"
            onClick={() => requestBillingScreen("open")}
            className="font-medium underline underline-offset-2 hover:opacity-80"
          >
            See plans
          </button>
        </p>
      )}
    </section>
  );
}
