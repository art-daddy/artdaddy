// Desktop auth wrapper. It restores a stored session in the background, re-locks only when
// refresh proves the session is absent/invalid, and re-checks when the network returns.
//
// Clerk's own SDK cannot run inside this webview at all (its origin is neither the verified
// web domain nor a browser Clerk trusts — see api/desktopAuth.ts), so sign-in happens in the
// system browser at the real https://artdaddy.app/auth origin and hands a one-time code back
// here via an `artdaddy://` deep link.
//
// A process that opened the editor before its saved session was confirmed (src/api/earlyStart.ts) keeps the editor
// for its whole life: when a sign-in is needed, the sign-in screen takes the editor's place and the editor waits
// underneath, hidden and as it was (KeptUnderSignIn), so nothing done in it is lost.
import { Fragment, useEffect, useRef, useState } from "react";

import {
  ensureFreshAccessToken,
  getUserId as getDesktopUserId,
  getUserEmail as getDesktopUserEmail,
  handleDeepLinkCallback,
  refreshDesktopSession,
  renewAfterRejection,
  storedSessionKnown,
} from "../api/desktopAuth";
import { onAuthFailure, setClerkTokenProvider, setSessionRenewer } from "../api/auth";
import { reportLaunchOnce } from "../api/appEvents";
import { earlyAccount } from "../api/earlyStart";
import { clearSignInHint, writeSignInHint } from "../api/signInHint";
import { handleBillingLink } from "../billing/returnLink";
import { identifyUser } from "../observability/sentry";
import { platform } from "../platform";
import { hostInfo } from "../platform/host";
import { useAuth, isSignedOutGate, authBypassed, holdSignInCheck } from "../store/auth";
import { useSignInNotice } from "../store/signInNotice";
import { askBesideSignIn } from "../update/compatibility";
import SignInScreen from "./SignInScreen";
import { UpdateBanner } from "./UpdateBanner";
import { useNow } from "./useNow";
import { WaitingOnPerson } from "./useAttention";
import { wakingLine } from "./waking";
import WakingLine from "./WakingLine";

/** How long launch waits on the session, its renewal and the server's check of it together, before opening (offline) for one
 *  that is stored. */
const BOOT_PATIENCE_MS = 15_000;
/** The longest a server has been seen to take to wake (UJ-010). Past it, a launch screen still waiting offers the controls again. */
const STUCK_AFTER_MS = 45_000;
/** How long after the keychain did not answer before the restore asks it again. */
const KEYCHAIN_RETRY_MS = 3_000;
/** What the person can do to the editor. None of it reaches a kept editor while the sign-in screen stands in for it. */
const GUARDED_EVENTS = [
  "keydown",
  "keyup",
  "pointerdown",
  "click",
  "dblclick",
  "paste",
  "drop",
  "input",
  "change",
] as const;
/** The sign-in screen of a kept editor, and the two questions that can come up over it: a close that needs an answer
 *  and an export's question. */
const SIGN_IN_PERMITS = "[data-sign-in-gate], [data-close-recovery], [data-export-question]";

/** A view shown before there is a session, with the update bar above it. An update can be the very fix for what stops
 *  someone signing in, so an old build must be offered it here too: the bar used to be part of the signed-in app only. A
 *  view that is only a moment long (the session is still being restored) asks for no bar, so a normal start never flashes
 *  one and never asks twice. */
function BeforeSignIn({ update, children }: { update: boolean; children: React.ReactNode }) {
  return (
    <div className="flex h-full w-full flex-col">
      {update ? <UpdateBanner /> : null}
      <div className="min-h-0 flex-1">{children}</div>
    </div>
  );
}

export default function AuthProvider({ children }: { children: React.ReactNode }) {
  const status = useAuth((s) => s.status);
  const hasStoredSession = useAuth((s) => s.hasStoredSession);
  const [restoreAttempt, setRestoreAttempt] = useState(0);
  const [restoreUnavailable, setRestoreUnavailable] = useState(false);
  // From the moment a restore ends with the keychain still unanswered until the next one starts.
  const [keychainUnanswered, setKeychainUnanswered] = useState(false);
  // Set by an automatic retry, so the screen keeps explaining instead of flashing back to
  // "Restoring" every few seconds.
  const automaticRetry = useRef(false);
  // A restore attempt is out right now (from the start of its effect to its last line). With the keychain answered, that is a renewal
  // waiting on the server; without one (a dead end after two superseded attempts) nothing is coming and the person needs the controls.
  const attemptInFlight = useRef(false);
  // Nothing bounds a renewal that was answered and then never completes (the verify after it, a second renewal after a superseded one):
  // after this long the controls come back whatever the cause.
  const [stuck, setStuck] = useState(false);
  // The editor opened before the sign-in was confirmed: it stays for the whole process, and the sign-in screen takes
  // its place whenever one is needed (`gated`).
  const openedEarly = useAuth((s) => s.early);
  const gated = openedEarly && isSignedOutGate({ status, hasStoredSession });
  // The account the editor was opened for, and the key that builds it afresh for another one. Who is signed in is what
  // the server's check said, so a /me that fails does not leave the editor with the account before.
  const editorAccount = useRef<string | null>(earlyAccount());
  const [editorKey, setEditorKey] = useState(0);
  const signedInAs = useAuth((s) => s.account ?? s.profile?.user_id ?? null);
  const gate = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const restoreDesktopSession = async (): Promise<void> => {
      // The check of the sign-in is out from here: the renewal first, then verify(), which counts itself (useAuth.checksPending).
      const checked = holdSignInCheck();
      try {
        const result = await refreshDesktopSession();
        if (result.status === "superseded") return;
        if (result.hasStoredSession !== null) {
          useAuth.getState().setStoredSession(result.hasStoredSession);
        }
        if (result.status === "refreshed") void useAuth.getState().verify();
        else if (result.status === "missing" || result.status === "invalid")
          useAuth.getState().markLocked();
        else useAuth.getState().markOffline();
      } finally {
        checked();
      }
    };
    // A REVOKED token still 401s a live call, and that must not force a fresh sign-in while the
    // 60-day refresh token is good — so try a silent refresh first and only lock if THAT fails.
    // Ordinary EXPIRY no longer arrives here: the token provider renews before the request.
    const offAuth = onAuthFailure(() => {
      if (platform.name !== "tauri") {
        useAuth.getState().markLocked();
        return;
      }
      void restoreDesktopSession();
    });
    // An offline desktop process has no access token in memory. Refresh first when the network
    // returns; calling verify() directly would send no bearer token and falsely lock the user.
    const onOnline = () => {
      if (useAuth.getState().status === "unlocked") return;
      if (platform.name === "tauri") void restoreDesktopSession();
      else void useAuth.getState().verify();
    };
    window.addEventListener("online", onOnline);
    return () => {
      offAuth();
      window.removeEventListener("online", onOnline);
    };
  }, []);

  useEffect(() => {
    // Renews a spent token BEFORE the request carries it. Handing over whatever was in memory is
    // what made the first prompt after an idle spell fail for everyone, once, every time.
    // Under the local/e2e bypass no door may block, so a renewal that fails sends no token.
    const removeProvider = setClerkTokenProvider(
      authBypassed()
        ? () => ensureFreshAccessToken().catch(() => null)
        : () => ensureFreshAccessToken(),
    );
    const removeRenewer = setSessionRenewer((refused) => renewAfterRejection(refused));
    if (platform.name !== "tauri") {
      void useAuth.getState().verify();
      return () => {
        removeProvider();
        removeRenewer();
      };
    }
    let cancelled = false;
    let offDeepLink: (() => void) | undefined;
    void (async () => {
      const { getCurrent, onOpenUrl } = await import("@tauri-apps/plugin-deep-link");
      // A link can reach this page more than once: with the `deep-link` feature the single-instance plugin
      // forwards it itself and so does the shell's own callback, and the plugin hands the last link again to
      // anything that asks for the current ones. Its code is single-use, so a second try could only fail, and
      // would be counted and said as a failed sign-in right beside the one that worked. The repeat is dropped
      // here, before anything is consumed (the one place every delivery passes through).
      const handled = new Set<string>();
      const onUrls = async (urls: string[]) => {
        for (const url of urls) {
          // The way back from a payment page, while billing is open for this account on this server: a nudge to show
          // the billing screen, never a sign-in (src/billing/returnLink.ts), and not deduplicated, since the same link
          // comes back after every payment. While billing is off it is not claimed and goes on exactly as before
          // billing existed.
          if (handleBillingLink(url)) continue;
          if (handled.has(url)) continue;
          handled.add(url);
          const result = await handleDeepLinkCallback(url);
          if (result.ok) {
            // The build is checked when the app opens. One that is already open stays as it is.
            const opening = useAuth.getState().status !== "unlocked";
            useSignInNotice.getState().clear();
            useAuth.getState().setStoredSession(true);
            void useAuth.getState().verify();
            if (opening) askBesideSignIn();
            identifyUser(getDesktopUserId(), getDesktopUserEmail());
            if (getDesktopUserId()) reportLaunchOnce();
          } else {
            // A failed callback used to be thrown away, which left the screen unchanged and the person with
            // nothing to do. It is counted (api/authEvents.ts) and now also said, in plain words. Not when the
            // app already has a session, where there is no sign-in screen for it to belong to; a callback that
            // cold-started the app arrives while the session is still being restored, and that one is kept.
            if (useAuth.getState().status !== "unlocked")
              useSignInNotice.getState().failed(result.reason);
          }
        }
      };
      // BOTH paths are load-bearing: onOpenUrl catches a callback while the app is running,
      // getCurrent catches the one that COLD-STARTED it, which is the common case on Windows.
      const startUrls = await getCurrent();
      if (!cancelled && startUrls) void onUrls(startUrls);
      if (cancelled) return;
      // Unsubscribing is only possible once the await resolves, so a remount that happens
      // in between must tear this listener down itself or it stays registered forever.
      const off = await onOpenUrl((urls) => void onUrls(urls));
      if (cancelled) off();
      else offDeepLink = off;
    })();
    return () => {
      cancelled = true;
      removeProvider();
      removeRenewer();
      offDeepLink?.();
    };
  }, []);

  useEffect(() => {
    if (platform.name !== "tauri") return;
    let cancelled = false;
    if (!automaticRetry.current) {
      setRestoreUnavailable(false);
      setStuck(false);
    }
    automaticRetry.current = false;
    setKeychainUnanswered(false);
    attemptInFlight.current = true;
    const patience = setTimeout(() => {
      // The server is still waking (up to ~45 s, UJ-010): a stored session opens offline now, and the renewal or the
      // check that carries on brings AI back by itself.
      if (useAuth.getState().status !== "checking" || storedSessionKnown() !== true) return;
      useAuth.getState().setStoredSession(true);
      useAuth.getState().markOffline();
    }, BOOT_PATIENCE_MS);
    // Out from here until verify() counts itself: the status can say offline while the renewal is still on its way.
    const checked = holdSignInCheck();
    void (async () => {
      let result = await refreshDesktopSession();
      if (cancelled) return;
      if (result.status === "superseded") {
        result = await refreshDesktopSession();
        if (cancelled) return;
      }
      if (result.hasStoredSession !== null) {
        useAuth.getState().setStoredSession(result.hasStoredSession);
      }
      if (result.status === "superseded") {
        setRestoreUnavailable(true);
        return;
      }
      if (result.status === "unavailable" && result.hasStoredSession === null) {
        setRestoreUnavailable(true);
        setKeychainUnanswered(true);
        return;
      }
      let checking: Promise<void> | undefined;
      if (result.status === "unavailable") useAuth.getState().markOffline();
      else if (result.status === "missing" || result.status === "invalid")
        useAuth.getState().markLocked();
      else checking = useAuth.getState().verify();
      checked();
      identifyUser(getDesktopUserId(), getDesktopUserEmail()); // so an issue names a real person
      // Fired here rather than at startup: before the session restores there is nobody to
      // attribute the launch to, and an unattributed launch answers none of the questions
      // this marker exists for.
      if (getDesktopUserId()) reportLaunchOnce();
      await checking;
    })().finally(() => {
      checked();
      clearTimeout(patience);
      if (!cancelled) attemptInFlight.current = false;
    });
    return () => {
      cancelled = true;
      clearTimeout(patience);
    };
  }, [restoreAttempt]);

  useEffect(() => {
    if (status !== "checking") return;
    // "Couldn't read your saved session" is written for a keychain that did not answer (macOS asks the person first). When the
    // keychain HAS answered and a session is stored, the renewal is out to a server that is slow to start: that is not an unreadable
    // session, and offering "Sign in again" for it was false. The waking line below says what is true.
    const early = setTimeout(() => {
      if (storedSessionKnown() !== true) setRestoreUnavailable(true);
    }, 10_000);
    const last = setTimeout(() => setStuck(true), STUCK_AFTER_MS);
    return () => {
      clearTimeout(early);
      clearTimeout(last);
    };
  }, [status, restoreAttempt]);

  // Re-reads the clock each second while this screen waits, so the line below appears and counts by itself. A kept
  // editor has no such screen.
  const now = useNow(1000, status === "checking" && !openedEarly);

  // Signed in, by any route: whatever was said about a sign-in that did not finish is no longer true.
  useEffect(() => {
    if (status === "unlocked") useSignInNotice.getState().clear();
  }, [status]);

  // macOS keeps the saved-session read behind a permission dialog that the restore stops waiting
  // for, and the dialog stays open. Its answer must not depend on finding a button: ask again
  // shortly, and at once when the window comes back to the front, which is what answering does.
  // Asking again joins the read that is still open, so it never opens a second dialog.
  useEffect(() => {
    if (!keychainUnanswered || status !== "checking") return;
    const askAgain = () => {
      automaticRetry.current = true;
      setRestoreAttempt((attempt) => attempt + 1);
    };
    const timer = setTimeout(askAgain, KEYCHAIN_RETRY_MS);
    window.addEventListener("focus", askAgain);
    return () => {
      clearTimeout(timer);
      window.removeEventListener("focus", askAgain);
    };
  }, [keychainUnanswered, status]);

  // What the next start goes on (src/api/signInHint.ts): who was signed in here, kept once the server has said yes and
  // forgotten once it says no.
  useEffect(() => {
    if (platform.name !== "tauri" || authBypassed()) return;
    // Without an early start the sign-in screen replaces the editor, so the next one is new whoever signs in.
    if (!openedEarly && isSignedOutGate({ status, hasStoredSession })) editorAccount.current = null;
    if (status === "locked") {
      clearSignInHint();
      return;
    }
    if (status !== "unlocked") return;
    const account = getDesktopUserId();
    if (!account) return;
    writeSignInHint(account);
    // Signed in as someone other than the one the editor was opened for (a sign-in link can do that over an open editor):
    // nothing of theirs stays on screen or in memory. The open project is saved and closed as on any change of route,
    // then opened again for the one now here.
    if (editorAccount.current !== null && editorAccount.current !== account)
      setEditorKey((key) => key + 1);
    editorAccount.current = account;
  }, [status, hasStoredSession, signedInAs, openedEarly]);

  // While the sign-in screen stands in for the kept editor, nothing reaches the editor: no click, key or paste
  // (CompatibilityGate guards the same way).
  useEffect(() => {
    if (!openedEarly) return;
    const guard = (event: Event) => {
      if (!isSignedOutGate()) return;
      const target = event.target;
      const permitted = target instanceof Element && target.closest(SIGN_IN_PERMITS);
      if (!permitted) {
        event.preventDefault();
        event.stopImmediatePropagation();
      } else if (event instanceof KeyboardEvent) {
        event.stopImmediatePropagation();
      }
    };
    for (const name of GUARDED_EVENTS) window.addEventListener(name, guard, true);
    return () => {
      for (const name of GUARDED_EVENTS) window.removeEventListener(name, guard, true);
    };
  }, [openedEarly]);

  // The keys go to the sign-in screen once it is up, not to an editor that cannot be seen.
  useEffect(() => {
    if (gated) gate.current?.focus();
  }, [gated]);

  if (authBypassed()) return <>{children}</>;
  if (openedEarly) {
    // The editor is already open: a session that is slow to read is said in a line over it, with the same two ways on,
    // and the AI waits for it (ChatView) while the editing does not.
    const serverIsSlow = storedSessionKnown() === true;
    const explain =
      status === "checking" &&
      (stuck || (restoreUnavailable && !(attemptInFlight.current && serverIsSlow)));
    return (
      <>
        <Fragment key={editorKey}>{children}</Fragment>
        {explain ? (
          <div
            data-session-notice
            role="status"
            className="fixed bottom-9 left-1/2 z-[60] flex max-w-xl -translate-x-1/2 flex-col gap-2 rounded-md border border-edge bg-neutral-900 px-4 py-3 text-xs text-neutral-200 shadow-xl"
          >
            <div className="for-person">
              ArtDaddy couldn't read your saved session. Editing works; AI starts once it is read.
            </div>
            {hostInfo().os === "macos" ? (
              <div className="for-person">
                If macOS asks to use your saved sign-in, enter your Mac password and click Always
                Allow. ArtDaddy then continues by itself.
              </div>
            ) : null}
            <div className="flex justify-end gap-2">
              <button
                type="button"
                className="rounded-md bg-brand px-3 py-1.5 font-semibold text-black"
                onClick={() => setRestoreAttempt((attempt) => attempt + 1)}
              >
                Retry
              </button>
              <button
                type="button"
                className="rounded-md border border-neutral-700 px-3 py-1.5 text-neutral-200"
                onClick={() => useAuth.getState().markLocked()}
              >
                Sign in again
              </button>
            </div>
          </div>
        ) : null}
        {gated ? (
          <div ref={gate} data-sign-in-gate tabIndex={-1} className="h-full outline-none">
            <BeforeSignIn update>
              <SignInScreen offline={status === "offline"} />
            </BeforeSignIn>
          </div>
        ) : null}
      </>
    );
  }
  if (status === "checking") {
    // The keychain has answered and a session is stored while an attempt is out: what this screen waits on is the server, and it says so
    // (not that the session could not be read). Without an attempt in flight, or after STUCK_AFTER_MS, the person gets the controls.
    const serverIsSlow = storedSessionKnown() === true;
    const explain = stuck || (restoreUnavailable && !(attemptInFlight.current && serverIsSlow));
    const waking = explain ? null : wakingLine({ now, waitingOnServer: serverIsSlow });
    return (
      <BeforeSignIn update={explain}>
        <div className="flex h-full w-full items-center justify-center bg-bg p-6 text-center">
          <div>
            <div className="text-lg font-semibold text-neutral-100">Starting ArtDaddy…</div>
            <div className="for-person mt-2">
              {explain
                ? "ArtDaddy couldn't read your saved session."
                : "Restoring your saved session."}
            </div>
            {waking ? <WakingLine line={waking} /> : null}
            {explain && hostInfo().os === "macos" ? (
              <div className="for-person mt-2">
                If macOS asks to use your saved sign-in, enter your Mac password and click Always
                Allow. ArtDaddy then continues by itself.
              </div>
            ) : null}
            {explain ? (
              <div className="mt-5 flex justify-center gap-3">
                {/* A launch slow enough to reach these is one the person may have left for another window. */}
                <WaitingOnPerson />
                <button
                  type="button"
                  className="rounded-lg bg-brand px-4 py-2 text-sm font-semibold text-black"
                  onClick={() => setRestoreAttempt((attempt) => attempt + 1)}
                >
                  Retry
                </button>
                <button
                  type="button"
                  className="rounded-lg border border-neutral-700 px-4 py-2 text-sm text-neutral-200"
                  onClick={() => useAuth.getState().markLocked()}
                >
                  Sign in again
                </button>
              </div>
            ) : null}
          </div>
        </div>
      </BeforeSignIn>
    );
  }
  if (isSignedOutGate({ status, hasStoredSession }))
    return (
      <BeforeSignIn update>
        <SignInScreen offline={status === "offline"} />
      </BeforeSignIn>
    );
  return <Fragment key={editorKey}>{children}</Fragment>;
}
