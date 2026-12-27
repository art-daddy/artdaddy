// Words and numbers for the billing screen. The app never works out a price or a credit amount of
// its own: these only make what the server said readable.
import type { PlanInfo, TopupInfo } from "./types";

/** US cents as dollars: `$15`, or `$15.50` when there are cents. */
export function formatUsd(cents: number): string {
  const dollars = cents / 100;
  return Number.isInteger(dollars) ? `$${dollars}` : `$${dollars.toFixed(2)}`;
}

/** An amount in a currency's smallest unit (what the server sends for a plan-change preview). */
export function formatMoney(minor: number, currency: string): string {
  try {
    const digits = new Intl.NumberFormat("en-US", { style: "currency", currency }).resolvedOptions()
      .maximumFractionDigits;
    return new Intl.NumberFormat(undefined, { style: "currency", currency }).format(
      minor / 10 ** (digits ?? 2),
    );
  } catch {
    // An unrecognised currency code must not hide the amount.
    return `${(minor / 100).toFixed(2)} ${currency}`;
  }
}

/** Epoch seconds as a calendar date in the person's own locale. */
export function formatDate(seconds: number): string {
  return new Date(seconds * 1000).toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

/** The plan's own name, or a readable form of its key when the plan list does not know it. */
export function planLabel(key: string | null, plans: readonly PlanInfo[]): string {
  if (!key) return "your plan";
  const known = plans.find((p) => p.key === key);
  if (known) return known.label;
  return key.charAt(0).toUpperCase() + key.slice(1);
}

/** What a whole-dollar top-up is worth, as the plan file states the rate (shown, never granted by the app). */
export function topupCredits(usd: number, info: TopupInfo): number {
  return usd * info.credits_per_usd;
}

/** A whole number of dollars inside the allowed range, or null. The server checks again. */
export function parseTopupDollars(text: string, info: TopupInfo): number | null {
  if (!/^\d{1,4}$/.test(text.trim())) return null;
  const usd = Number(text.trim());
  return usd >= info.min_usd && usd <= info.max_usd ? usd : null;
}
