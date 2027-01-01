import { useEffect, useRef, useState, type ReactNode } from "react";
import { platform } from "../platform";
import { shellSaysTesterBuild } from "../platform/buildProfile";
import { saveOpenProjects } from "../project/saveOpenProjects";
import { authBypassed, useAuth } from "../store/auth";
import { useCloseCoordinator } from "../store/closeCoordinator";
import { downloadUpdate } from "../update/updater";
import { compatibilityAllowsWork, useCompatibility } from "../update/compatibility";
import { useNow } from "./useNow";
import { wakingLine } from "./waking";
import WakingLine from "./WakingLine";
import { useAskForAttention } from "./useAttention";

/** The longest a required update waits for the open projects to be saved before its screen takes the editor's place. */
const SAVE_BEFORE_REQUIRED_MS = 10_000;

export default function CompatibilityGate({ children }: { children: ReactNode }) {
  const status = useCompatibility((state) => state.status);
  const error = useCompatibility((state) => state.error);
  const check = useCompatibility((state) => state.check);
  const auth = useAuth((state) => state.status);
  const requestExit = useCloseCoordinator((state) => state.requestExit);
  const exitError = useCloseCoordinator((state) => state.exitError);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);
  const activated = useRef(false);
  const allowed = platform.name !== "tauri" || status === "allowed";
  if (allowed) activated.current = true;
  const required = status === "required";
  // A required update ends the work in this build. When the editor has been on screen, what was done in it is saved
  // first: until then the editor stays in view, already taking nothing new (the guard below), and only then does the
  // update screen take its place.
  const [savedForRequired, setSavedForRequired] = useState(false);
  const savingFirst = required && activated.current && !savedForRequired;
  const shown = allowed || savingFirst;
  useEffect(() => {
    if (!required) {
      setSavedForRequired(false);
      return;
    }
    let alive = true;
    void saveOpenProjects(SAVE_BEFORE_REQUIRED_MS).then(() => {
      if (alive) setSavedForRequired(true);
    });
    return () => {
      alive = false;
    };
  }, [required]);
  // The build check is a request to the server; while it is out and the app has been up for 3 s, say what is slow (waking.ts). During the launch the
  // clock is the launch's; a check that comes later in a running session (the app was already open once) counts its own wait from its own start.
  const checking = !allowed && status === "checking";
  const waitStarted = useRef<number | undefined>(undefined);
  if (!checking) waitStarted.current = undefined;
  else if (waitStarted.current === undefined && activated.current) waitStarted.current = Date.now();
  const now = useNow(1000, checking);
  const waking = wakingLine({
    now,
    waitingOnServer: checking,
    launchedAtMs: activated.current ? waitStarted.current : undefined,
  });
  // Update required, or the build could not be verified: nothing goes on until the person picks one of the buttons below.
  useAskForAttention(!shown && !checking);
  // The check waits for the session to settle (a signed-in one sends it with its token; a signed-out person sees the
  // sign-in screen, not this one). Under the local/e2e bypass there is no sign-in screen, so a build with no saved
  // sign-in of its own, which every test build now is (art-daddy/backlog#442), checks the build all the same instead of
  // staying on "Verifying ArtDaddy" (art-daddy/backlog#102).
  useEffect(() => {
    if (platform.name === "tauri" && auth !== "checking" && (auth !== "locked" || authBypassed()))
      void check();
  }, [auth, check]);
  useEffect(() => {
    const events = [
      "keydown",
      "keyup",
      "pointerdown",
      "click",
      "dblclick",
      "paste",
      "drop",
      "input",
      "change",
    ];
    const guard = (event: Event) => {
      if (compatibilityAllowsWork()) return;
      const target = event.target;
      // The sign-in screen that stands in for a kept editor (AuthProvider) comes before this check, which waits for it.
      const permitted =
        target instanceof Element &&
        target.closest("[data-compatibility-actions], [data-close-recovery], [data-sign-in-gate]");
      if (!permitted) {
        event.preventDefault();
        event.stopImmediatePropagation();
      } else if (event instanceof KeyboardEvent) {
        event.stopImmediatePropagation();
      }
    };
    for (const event of events) window.addEventListener(event, guard, true);
    return () => {
      for (const event of events) window.removeEventListener(event, guard, true);
    };
  }, []);
  return (
    <>
      {activated.current && (
        <div className="h-full" hidden={!shown} aria-hidden={!shown}>
          {children}
        </div>
      )}
      {!shown && (
        <div
          data-compatibility-actions
          className="flex h-full flex-col items-center justify-center gap-4 bg-panel p-6 text-sm"
          role="alert"
        >
          <h1 className="text-lg font-semibold">
            {required ? "ArtDaddy update required" : "Verifying ArtDaddy"}
          </h1>
          <p className="for-person max-w-md text-center">
            {required
              ? shellSaysTesterBuild()
                ? "This test build can no longer be used. Install the newest test build to continue."
                : "This build can no longer be used. Update ArtDaddy to continue."
              : status === "checking"
                ? "Checking this build with the service."
                : "This build has not been verified. Connect and retry before continuing."}
          </p>
          {(failure || exitError || error) && (
            <p className="max-w-md break-words text-center text-red-400">
              {failure || exitError || error}
            </p>
          )}
          {waking ? <WakingLine line={waking} className="-mt-2" /> : null}
          <div className="flex flex-wrap justify-center gap-3">
            {/* The testers' app is not in the update feed: what the feed offers is the shipped app. */}
            {required && !shellSaysTesterBuild() && (
              <button
                className="rounded border border-accent px-4 py-2 disabled:opacity-50"
                disabled={busy}
                onClick={() => {
                  setBusy(true);
                  setFailure(null);
                  downloadUpdate()
                    .then(() => requestExit("update"))
                    .catch((cause: unknown) => setFailure(String(cause)))
                    .finally(() => setBusy(false));
                }}
              >
                {busy ? "Downloading update..." : "Update"}
              </button>
            )}
            <button
              className="rounded border border-edge px-4 py-2 disabled:opacity-50"
              disabled={busy || status === "checking"}
              onClick={() => void check()}
            >
              Retry Check
            </button>
            <button
              className="rounded border border-edge px-4 py-2"
              disabled={busy}
              onClick={() => requestExit("quit")}
            >
              Quit
            </button>
          </div>
        </div>
      )}
    </>
  );
}
