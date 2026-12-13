// Auth status as a store the app reads. Sign-in is now required to use the app at all, so
// AuthProvider renders a sign-in screen instead of the editor while this is `locked`.
// `offline` is deliberately NOT locked: a device that already holds a session keeps working
// on local projects (timeline / preview / export are entirely local), with AI disabled until
// the server is reachable again. Without that, an unreachable server — or a cold start —
// would lock someone out of work that never needed the network.
import { create } from "zustand";

import { fetchProfile, verifyAccess, type Profile } from "../api/auth";
import { apiBase } from "../api/config";
import { identityEpoch } from "../api/identity";
import { clearUsage, refreshUsage } from "../api/usage";

export type AuthStatus = "checking" | "unlocked" | "locked" | "offline";

/** The server a profile was read from and the sign-in it was read under (src/api/identity.ts). */
export interface ProfileScope {
  readonly server: string;
  readonly epoch: number;
}

interface AuthState {
  /** unlocked = signed in; locked = must sign in; offline = server unreachable. */
  status: AuthStatus;
  /** Identity behind the avatar/profile page. Null until /me answers. */
  profile: Profile | null;
  /** Where and for whom `profile` was read; null with no profile. A /me answer is kept only while both are still the
   *  ones it was asked under, and a purchase is kept for the account only under them (`verifiedAccount`). */
  profileFor: ProfileScope | null;
  /** This device holds a stored session it just cannot verify. Only meaningful with
   *  `offline`: it is what separates "you are signed in, the server is down" from
   *  "we have no idea who you are". */
  hasStoredSession: boolean;
  /** Re-verify the current session against the server. */
  verify: () => Promise<void>;
  /** A live 401 (rotated / revoked token) calls this. */
  markLocked: () => void;
  /** The session still exists, but auth infrastructure is temporarily unavailable. */
  markOffline: () => void;
  setStoredSession: (has: boolean) => void;
}

export const useAuth = create<AuthState>((set) => ({
  status: "checking",
  profile: null,
  profileFor: null,
  hasStoredSession: false,
  verify: async () => {
    // Who /me names is the account of the server this check asks and of the sign-in it starts under: an answer that
    // lands after a sign-out, a sign-in or a change of server is about someone else by then, and is not kept.
    const asked: ProfileScope = { server: apiBase(), epoch: identityEpoch() };
    // ONLY the gate check decides the status. A failure loading the profile or the balance is
    // cosmetic and must never read as "the server is unreachable" and lock the app.
    let ok: boolean;
    try {
      ok = await verifyAccess();
    } catch {
      set({ status: "offline" }); // server unreachable — local editing still works
      return;
    }
    set({ status: ok ? "unlocked" : "locked" });
    // The balance belongs to the identity, so every transition that changes who
    // we are must move it — not just the meter's mount. Signing in mid-session
    // left the readout blank until a reload; a revoked token left the previous
    // account's credits on screen. The profile behind the avatar is the same.
    if (!ok) {
      clearUsage();
      set({ profile: null, profileFor: null });
      return;
    }
    try {
      void refreshUsage();
      const profile = await fetchProfile();
      if (profile && asked.server === apiBase() && asked.epoch === identityEpoch())
        set({ profile, profileFor: asked });
    } catch {
      /* identity is known; the decoration around it can wait for the next verify */
    }
  },
  markLocked: () => {
    set({ status: "locked", profile: null, profileFor: null, hasStoredSession: false });
    clearUsage();
  },
  markOffline: () => set({ status: "offline" }),
  setStoredSession: (has) => set({ hasStoredSession: has }),
}));

/** The account /me named for `server` under sign-in `epoch`, or null when no profile was read for exactly those (not
 *  read yet, or read for another server or an earlier sign-in). What a purchase's request id is kept for
 *  (src/billing/store.ts): asked with the billing grant's own server and sign-in, never another account's. */
export function verifiedAccount(
  server: string,
  epoch: number,
  s: Pick<AuthState, "profile" | "profileFor"> = useAuth.getState(),
): string | null {
  const scope = s.profileFor;
  const account = s.profile?.user_id;
  return account && scope !== null && scope.server === server && scope.epoch === epoch
    ? account
    : null;
}

/** Local/e2e escape hatch. It lives HERE, not in AuthProvider, because it has to mean the same
 *  thing at every door: the UI gate honoured it while the MCP bridge did not, so an agent was
 *  refused by an app that looked signed in. vite.config.ts refuses a production build with it
 *  set, so it cannot reach a release. */
const E2E_AUTH_BYPASS = import.meta.env.VITE_E2E_AUTH_BYPASS === "1";

/** True when the local/e2e bypass is compiled in, so no door should block. */
export function authBypassed(): boolean {
  return E2E_AUTH_BYPASS;
}

/** True when the sign-in screen is showing INSTEAD of the app. AuthProvider renders from this and
 *  the MCP bridge asks it before waiting on a Shell that cannot mount, so the rule has one owner. */
export function isSignedOutGate(
  s: Pick<AuthState, "status" | "hasStoredSession"> = useAuth.getState(),
): boolean {
  if (E2E_AUTH_BYPASS) return false;
  return s.status === "locked" || (s.status === "offline" && !s.hasStoredSession);
}
