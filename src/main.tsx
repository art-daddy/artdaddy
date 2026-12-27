import React from "react";
import ReactDOM from "react-dom/client";
import { BrowserRouter } from "react-router-dom";

import App from "./App";
import { decideEarlyStart } from "./api/earlyStart";
import { initSentry, Sentry } from "./observability/sentry";
import { installCrashWatch } from "./observability/crashWatch";
import { installGlobalErrorHandlers } from "./observability/globalErrors";
import { beginStartupTiming } from "./observability/startupTiming";
import { loadBundledFonts } from "./preview/fonts";
import "./index.css";

// The first thing the app's own code does: the launch marker says how long the start took from here (startupTiming.ts).
beginStartupTiming();
// Whether the editor opens before the saved sign-in is confirmed (art-daddy/backlog#224). Before anything below can
// send a request: from here on, one that belongs to an account waits until the server has confirmed who is signed in.
decideEarlyStart();

// The caption families are bundled, not installed: any canvas that draws text on
// THIS thread (thumbnails, the non-worker rasterize path) needs them registered
// or it silently renders in Times. The preview worker registers its own copy.
void loadBundledFonts(document.fonts);

// Opt-in error reporting (no-op unless VITE_SENTRY_DSN is set).
initSentry();
// AuthProvider identifies the signed-in tester once the desktop-auth session resolves.
// The failures that kill the process cannot report themselves, so the previous session's
// unclean exit is reported HERE, on the next start. Must follow initSentry.
installCrashWatch({ release: __ARTDADDY_RELEASE__ });
// Last-resort boundaries for errors that escape React's tree (async rejections,
// event-handler throws). Expected, handled control-flow errors are skipped.
installGlobalErrorHandlers();
// A report of a finished export that could not be sent when it ended (no session, offline, the server
// waking) is kept and sent when it can be. Installed before exports are adopted below, so the reports
// those produce are retried too.
void import("./api/exportEvents")
  .then((m) => m.installExportReportDelivery())
  .catch(() => undefined);
// Who the session's own token names is known before the profile loads: an export asked for, or a
// report built, in those first moments is filed under the right account instead of a guess.
void Promise.all([import("./api/exportOwner"), import("./api/desktopAuth")])
  .then(([owner, desktop]) => owner.setSessionUserReader(desktop.getUserId))
  .catch(() => undefined);
// An export the app did not live to finish leaves a hidden partial beside its destination. Remove
// the ones an earlier launch recorded (UJ-022). A no-op outside the desktop app.
void import("./timeline/exportStaging").then((m) => m.sweepStaging()).catch(() => undefined);
// The same for the work folder, where whisper keeps its scratch: what earlier launches left in it
// (a crash, a quit mid-transcription) goes; this launch's stays, for a job still running (4i).
void import("./tools/workFolder").then((m) => m.sweepWork()).catch(() => undefined);
// After a crash or reload of the page, the app process may still hold exports this page did not
// start: follow them, and commit the ones that ended while no page was there (3h part 7).
void Promise.all([import("./timeline/exportQueue"), import("./project/documentRegistry")])
  .then(([exports, registry]) => {
    const unsubscribe = registry.projectDocuments.subscribeOpened((document) =>
      exports.adoptExports({ projectId: String(document.id) }).then(() => undefined),
    );
    import.meta.hot?.dispose(unsubscribe);
    return exports.adoptExports();
  })
  .catch(() => undefined);
// ...and the transcriptions: their words are kept, and one still running is waited for, not run
// again (4i).
void import("./tools/transcribe").then((m) => m.adoptTranscriptions()).catch(() => undefined);
// The honest estimate: the way to read the open project, the one provider the route side reads, and the PC check (desktop app only).
// Held off but still runs (`api/exportFlags.ts`: `estimate_v2` and `pc_check` are in OFF_IN_THIS_BUILD): in the desktop app this starts
// the PC check service at launch (a 1-second heartbeat, input listeners, a battery read). Held, not deleted.
void import("./timeline/estimateStart").catch(() => undefined);

// DEV-ONLY seam for the UI sweep (scripts/uisweep): it drives real pointer input for the
// gesture under test, but needs a stable handle to BUILD each scenario's starting timeline.
// Reaching the store through a dynamic import gets a different module instance once HMR has
// versioned it, which silently tests the wrong store.
if (import.meta.env.DEV) {
  void Promise.all([
    import("./store/editor"),
    import("./store/exportJob"),
    import("./lib/attention"),
  ]).then(([ed, ex, attention]) => {
    (window as unknown as { __artdaddyTest?: unknown }).__artdaddyTest = {
      editor: ed.useEditor,
      exportJob: ex.useExportJob,
      // What each ask for the person's attention came to (lib/attention.ts), for the real-app check of art-daddy/backlog#333.
      attention: attention.attentionRecord,
    };
  });
}

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Sentry.ErrorBoundary
      fallback={
        <div className="for-person flex h-full items-center justify-center p-6">
          Something went wrong. Please restart the app.
        </div>
      }
    >
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </Sentry.ErrorBoundary>
  </React.StrictMode>,
);
