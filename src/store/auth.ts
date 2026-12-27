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
import {
  confirmedAccount,
  resumedWork,
  sessionHeld,
  sessionSettled,
  setSessionChecker,
  type Work,
} from "../api/sessionGate";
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
  /** The account the server's check confirmed (src/api/sessionGate.ts): who is signed in, known before /me answers and
   *  also when it never does. Null until the first yes and once signed out, and on the web, where only /me says who. */
  account: string | null;
  /** Identity behind the avatar/profile page. Null until /me answers. */
  profile: Profile | null;
  /** Where and for whom `profile` was read; null with no profile. A /me answer is kept only while both are still the
   *  ones it was asked under, and a purchase is kept for the account only under them (`verifiedAccount`). */
  profileFor: ProfileScope | null;
  /** The sign-in /me is being read for right now; null when nothing is on its way. */
  profileAsked: ProfileScope | null;
  /** How many checks of the saved sign-in are out: verify() here, and a renewal of the session before one (AuthProvider). Until they
   *  have answered, who is signed in may not be known yet, also when `status` already says offline. */
  checksPending: number;
  /** This device holds a stored session it just cannot verify. Only meaningful with
   *  `offline`: it is what separates "you are signed in, the server is down" from
   *  "we have no idea who you are". */
  hasStoredSession: boolean;
  /** This process opened the editor before the saved session was confirmed (src/api/earlyStart.ts). Set once, before
   *  the first render, and never cleared: AuthProvider keeps the editor mounted for the whole process, and when the
   *  sign-in screen is needed it takes the editor's place while the editor is kept, hidden, underneath. */
  early: boolean;
  /** Re-verify the current session against the server. */
  verify: () => Promise<void>;
  /** A live 401 (rotated / revoked token) calls this. */
  markLocked: () => void;
  /** The session still exists, but auth infrastructure is temporarily unavailable. */
  markOffline: () => void;
  setStoredSession: (has: boolean) => void;
}

/** The checks that are out, each for the server and the sign-in it was asked under. */
const checksOut = new Set<ProfileScope>();

/** A check of the saved sign-in has started; call what comes back once it has answered, whatever it said (again does nothing). */
export function holdSignInCheck(): () => void {
  useAuth.setState((s) => ({ checksPending: s.checksPending + 1 }));
  let out = true;
  return () => {
    if (!out) return;
    out = false;
    useAuth.setState((s) => ({ checksPending: Math.max(0, s.checksPending - 1) }));
  };
}

export const useAuth = create<AuthState>((set) => ({
  status: "checking",
  account: null,
  profile: null,
  profileFor: null,
  profileAsked: null,
  checksPending: 0,
  hasStoredSession: false,
  early: false,
  verify: async () => {
    // Who /me names is the account of the server this check asks and of the sign-in it starts under: an answer that
    // lands after a sign-out, a sign-in or a change of server is about someone else by then, and is not kept.
    const asked: ProfileScope = { server: apiBase(), epoch: identityEpoch() };
    // ONLY the gate check decides the status. A failure loading the profile or the balance is
    // cosmetic and must never read as "the server is unreachable" and lock the app.
    let ok: boolean | null; // null: the server could not be reached
    const answered = holdSignInCheck(); // over once the verdict is written down below, before /me is asked
    checksOut.add(asked);
    try {
      ok = await verifyAccess();
    } catch {
      ok = null;
    } finally {
      checksOut.delete(asked);
    }
    // The same holds for the verdict itself: a check that was out while the person signed out (or in, or the server
    // changed) says nothing about who is here now. A sign-in or a sign-out settles the status itself; a change of
    // server does not, so a first check that was out when the app was pointed elsewhere is asked again of the new
    // server rather than leaving the start unanswered.
    if (asked.server !== apiBase() || asked.epoch !== identityEpoch()) {
      if (asked.server !== apiBase() && useAuth.getState().status === "checking")
        void useAuth.getState().verify();
      answered(); // after the check asked again, so that nothing waiting sees a gap between the two
      return;
    }
    if (ok === null) {
      sessionSettled("unreachable");
      set({ status: "offline" }); // server unreachable — local editing still works
      answered();
      return;
    }
    // Requests held for the confirmation go first, so the profile and the balance read below are not queued behind it.
    sessionSettled(ok ? "verified" : "refused");
    const account = confirmedAccount();
    // Nobody, or another account than the one on the screen: its name and its balance go now, whatever becomes of the
    // reads below.
    const shown = useAuth.getState().profile;
    const left = !ok || (account !== null && shown !== null && shown.user_id !== account);
    set({
      status: ok ? "unlocked" : "locked",
      account: ok ? account : null,
      ...(ok ? { profileAsked: asked } : {}),
      ...(left ? { profile: null, profileFor: null } : {}),
    });
    answered();
    // The balance belongs to the identity, so every transition that changes who
    // we are must move it — not just the meter's mount. Signing in mid-session
    // left the readout blank until a reload; a revoked token left the previous
    // account's credits on screen. The profile behind the avatar is the same.
    if (left) clearUsage(!ok);
    if (!ok) return;
    try {
      void refreshUsage();
      const profile = await fetchProfile();
      if (
        profile &&
        asked.server === apiBase() &&
        asked.epoch === identityEpoch() &&
        (account === null || profile.user_id === account)
      )
        set({ profile, profileFor: asked });
    } catch {
      /* identity is known; the decoration around it can wait for the next verify */
    } finally {
      set((s) => (s.profileAsked === asked ? { profileAsked: null } : s));
    }
  },
  markLocked: () => {
    sessionSettled("refused");
    set({
      status: "locked",
      account: null,
      profile: null,
      profileFor: null,
      hasStoredSession: false,
    });
    clearUsage();
  },
  markOffline: () => {
    sessionSettled("unreachable");
    set({ status: "offline" });
  },
  setStoredSession: (has) => set({ hasStoredSession: has }),
}));

// A request that finds the session unconfirmed has it checked (src/api/sessionGate.ts). While the start is at it, or a
// check of exactly this sign-in is out (after a sign-in, still behind the sign-in screen), the answer is already on its
// way; with nobody signed in there is none to ask for.
setSessionChecker(() => {
  const { status, verify } = useAuth.getState();
  const [server, epoch] = [apiBase(), identityEpoch()];
  const out = [...checksOut].some((c) => c.server === server && c.epoch === epoch);
  if (out || status === "checking") return true;
  if (status === "locked") return false;
  void verify();
  return true;
});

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

/** Who is signed in, as far as it is known: the account the server's check confirmed, else the one /me named. */
export function signedInAccount(
  s: Pick<AuthState, "account" | "profile"> = useAuth.getState(),
): string | null {
  return s.account ?? s.profile?.user_id ?? null;
}

/** How long a check that never settles can hold an export: longer than any check takes (a renewal and a check of it are
 *  each given 90 s), so it only ends one that broke. */
const CHECK_GIVE_UP_MS = 5 * 60_000;

/** An editor that opened before its saved session was confirmed (src/api/earlyStart.ts) does not know whose account it
 *  works for until the check answers. What depends on that (an export's branding, for `work`) waits for a check that is
 *  out until it answers, `signal` aborts or CHECK_GIVE_UP_MS has passed; `onWait` hears when such a wait starts and ends.
 *  With no check out, what is still due (/me on the web) is waited for at most `ms`. Never rejects. With nothing to wait
 *  for, it resolves at once. */
export function whenAccountKnown(
  ms: number,
  signal?: AbortSignal,
  work?: Work,
  onWait?: (waiting: boolean) => void,
): Promise<void> {
  const unknown = (s: AuthState) => {
    if (authBypassed() || isSignedOutGate(s)) return false;
    const who = signedInAccount(s);
    // A check is out and nobody the export could be for is confirmed yet, whatever the status says by now: a start
    // shows Offline after 15 s with its check still out (AuthProvider).
    if (s.checksPending > 0) {
      const owner = resumedWork(work);
      if (who === null || (owner !== null && sessionHeld(owner))) return true;
    }
    return (
      s.early &&
      (s.status === "checking" ||
        (s.status === "unlocked" && who === null && s.profileAsked !== null))
    );
  };
  if (!unknown(useAuth.getState()) || signal?.aborted) return Promise.resolve();
  onWait?.(true);
  return new Promise<void>((resolve) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let giveUp: ReturnType<typeof setTimeout> | undefined;
    let due = false;
    let unsubscribe = () => {};
    const finish = () => {
      clearTimeout(timer);
      clearTimeout(giveUp);
      unsubscribe();
      signal?.removeEventListener("abort", finish);
      onWait?.(false);
      resolve();
    };
    const arm = () => {
      clearTimeout(timer);
      due = false;
      timer = setTimeout(() => {
        due = true;
        if (useAuth.getState().checksPending === 0) finish();
      }, ms);
    };
    arm();
    giveUp = setTimeout(finish, CHECK_GIVE_UP_MS);
    unsubscribe = useAuth.subscribe((s, before) => {
      // A yes has just had /me asked: it gets `ms` of its own, after a check that can have taken longer than that.
      if (s.profileAsked !== null && s.profileAsked !== before.profileAsked) arm();
      if (!unknown(s) || (due && s.checksPending === 0)) finish();
    });
    signal?.addEventListener("abort", finish, { once: true });
  });
}
