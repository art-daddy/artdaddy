// Which plan the Credits screen marks "Best Value", and what a move to a lower plan gives up. Pure: the screen passes
// the plan list the server sent, and these only compare what is in it, so a price change on the server moves the tag
// by itself.
import type { PlanInfo, PlanLine } from "./types";

/** The monthly price a plan's column shows, in US cents: the introductory price while the launch offer is shown and the
 *  plan has one, else the regular price. */
export function shownPriceCents(plan: PlanInfo, launch: boolean): number {
  return launch && plan.launch_price_cents !== null ? plan.launch_price_cents : plan.price_cents;
}

/** The key of the plan with the most credits per dollar at the price its column shows; on a tie, the higher plan. Only a
 *  plan shown above $0 can have it (Free, shown at $0, never does), so with none there is no Best Value. */
export function bestValuePlan(plans: readonly PlanInfo[], launch: boolean): string | null {
  let best: PlanInfo | null = null;
  for (const plan of plans) {
    const cents = shownPriceCents(plan, launch);
    if (!(cents > 0)) continue;
    if (best === null) {
      best = plan;
      continue;
    }
    // credits / cents against best's, multiplied out: exact for the whole numbers the server sends.
    const mine = plan.monthly_credits * shownPriceCents(best, launch);
    const theirs = best.monthly_credits * cents;
    if (mine > theirs || (mine === theirs && plan.rank > best.rank)) best = plan;
  }
  return best === null ? null : best.key;
}

/** The lines of the current plan the lower plan does not list, matched by the line's id, in the current plan's order. */
export function lostLines(from: readonly PlanLine[], to: readonly PlanLine[]): PlanLine[] {
  const kept = new Set(to.map((line) => line.id));
  return from.filter((line) => !kept.has(line.id));
}
