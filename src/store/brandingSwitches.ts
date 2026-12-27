// The person's two branding switches, watermark and end card (art-daddy/backlog#12), kept on this computer for each account that signs in
// here. They are offered only while the server says the account may turn them off, and they apply only then: the server's export policy
// decides whether they count (brandingChoice.ts), so a plan that ends brings the full branding back whatever is saved here, and a plan that
// starts again finds the person's choice where they left it.
import { create } from "zustand";

import type { BrandingSwitches } from "../timeline/brandingChoice";

const KEY = "artdaddy:export-branding";

/** What is saved: for each account, the switches the person turned off. */
export type SavedSwitches = Record<string, Partial<BrandingSwitches>>;

function load(): SavedSwitches {
  try {
    const raw = localStorage.getItem(KEY);
    const saved: unknown = raw ? JSON.parse(raw) : {};
    return typeof saved === "object" && saved !== null && !Array.isArray(saved)
      ? (saved as SavedSwitches)
      : {};
  } catch {
    return {};
  }
}

function save(saved: SavedSwitches): void {
  try {
    localStorage.setItem(KEY, JSON.stringify(saved));
  } catch {
    /* private mode / quota: the choice lasts until the app closes */
  }
}

/** One account's switches: each is on unless the person turned it off. */
export function switchesFor(saved: SavedSwitches, userId: string): BrandingSwitches {
  const mine: unknown = Object.prototype.hasOwnProperty.call(saved, userId)
    ? saved[userId]
    : undefined;
  const off = (name: keyof BrandingSwitches): boolean =>
    typeof mine === "object" && mine !== null && (mine as Record<string, unknown>)[name] === false;
  return { watermark: !off("watermark"), endCard: !off("endCard") };
}

interface BrandingSwitchesState {
  saved: SavedSwitches;
  /** Turns one account's switches on or off. */
  set: (userId: string, change: Partial<BrandingSwitches>) => void;
}

export const useBrandingSwitches = create<BrandingSwitchesState>((set) => ({
  saved: load(),
  set: (userId, change) =>
    set((state) => {
      const saved: SavedSwitches = {
        ...state.saved,
        [userId]: { ...switchesFor(state.saved, userId), ...change },
      };
      save(saved);
      return { saved };
    }),
}));

/** The switches of `userId` as they are now. */
export function brandingSwitchesFor(userId: string): BrandingSwitches {
  return switchesFor(useBrandingSwitches.getState().saved, userId);
}
