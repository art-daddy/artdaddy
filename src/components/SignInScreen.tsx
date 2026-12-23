// Full-screen sign-in gate. Unlike the old non-blocking banner this REPLACES the app, so it is
// the only thing a signed-out user can reach.
import { useEffect, useState } from "react";

import { hasSignedInBefore, reportAuthStep } from "../api/authEvents";
import { startDesktopSignIn } from "../api/desktopAuth";
import { BRAND } from "../brand";
import { openDiscord } from "../lib/community";
import { platform } from "../platform";
import { useAuth } from "../store/auth";
import { freshSignInNotice, useSignInNotice } from "../store/signInNotice";
import { DiscordIcon } from "./DiscordIcon";
import { Button } from "./ui";
import { useAskForAttention } from "./useAttention";

/** `offline` = we hold no session AND cannot reach the server, so we cannot tell who this is.
 *  A device that DOES hold a session never gets here — it keeps working on local projects. */
export default function SignInScreen({ offline = false }: { offline?: boolean }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const verify = useAuth((s) => s.verify);
  const notice = useSignInNotice(freshSignInNotice);
  const canSignIn = platform.name === "tauri";

  // This screen being shown is the top of the sign-in funnel, and the one place a person who installed the app
  // and never signed in is visible at all. Told apart: someone who never signed in here, someone who did and has
  // lost the session, and a screen that could not reach the server.
  useEffect(() => {
    reportAuthStep("screen", {
      reason: offline ? "offline" : hasSignedInBefore() ? "returning" : "new",
    });
  }, [offline]);
  // Nothing in the app can be reached until the person signs in, and a session can end while they are in another window.
  useAskForAttention(true);
  const signIn = async () => {
    setBusy(true);
    setError(null);
    // A new try replaces the last one's sentence.
    useSignInNotice.getState().clear();
    const result = await startDesktopSignIn();
    // The browser stays open on success; this screen is replaced when the callback lands.
    if (!result.ok) setError("message" in result ? result.message : "Sign-in failed.");
    setBusy(false);
  };

  const retry = async () => {
    setBusy(true);
    setError(null);
    await verify();
    setBusy(false);
  };

  return (
    <div className="flex h-full w-full items-center justify-center bg-bg p-8">
      <div className="w-[420px] max-w-full">
        <header className="flex items-center gap-3">
          <img src="/icon.png" alt="" width={52} height={52} className="shrink-0 rounded-[13px]" />
          <div>
            <h1 className="text-2xl font-semibold text-ink">{BRAND.displayName}</h1>
            <p className="mt-0.5 text-sm text-ink-dim">{BRAND.tagline}</p>
          </div>
        </header>

        <section className="mt-6 rounded-lg border border-edge bg-surface p-5">
          {offline ? (
            <>
              <h2 className="text-sm font-semibold text-ink">Can&apos;t reach the server</h2>
              <p className="for-person mt-1">
                Sign in needs a connection. Once you have signed in on this device, your projects
                stay available offline.
              </p>
              <Button
                variant="primary"
                className="mt-4 w-full"
                onClick={() => void retry()}
                disabled={busy}
              >
                {busy ? "Retrying…" : "Try again"}
              </Button>
            </>
          ) : canSignIn ? (
            <>
              <h2 className="text-sm font-semibold text-ink">Sign in to continue</h2>
              <p className="for-person mt-1">
                Signing in opens your browser. Create an account there if you don&apos;t have one.
              </p>
              <Button
                variant="primary"
                className="mt-4 w-full"
                onClick={() => void signIn()}
                disabled={busy}
              >
                {busy ? "Opening your browser…" : "Log in or sign up"}
              </Button>
              {busy && (
                <button
                  className="mt-2 w-full text-xs text-ink-dim hover:text-ink"
                  onClick={() => void verify()}
                >
                  Already finished in the browser? Check again
                </button>
              )}
            </>
          ) : (
            <>
              <h2 className="text-sm font-semibold text-ink">Open the desktop app</h2>
              <p className="for-person mt-1">
                Sign-in uses a system-browser handoff that only the desktop app can receive, so it
                cannot be completed here.
              </p>
            </>
          )}
          {error && <p className="for-person mt-3 border-l-2 border-red-400 pl-2">{error}</p>}
          {notice && (
            <p role="status" className="for-person mt-3 border-l-2 border-red-400 pl-2">
              {notice}
            </p>
          )}
        </section>

        {/* Under the card on purpose: someone stuck at a sign-in gate is exactly the person
            with nobody to ask, and this is the one screen where that is most likely. */}
        <button
          onClick={() => void openDiscord()}
          className="mt-4 flex w-full items-center justify-center gap-2 text-xs text-ink-dim hover:text-ink"
        >
          <DiscordIcon className="h-3.5 w-3.5" />
          Join our Discord for support
        </button>
      </div>
    </div>
  );
}
