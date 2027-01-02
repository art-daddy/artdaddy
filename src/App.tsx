import { useEffect, useRef, useSyncExternalStore } from "react";
import { Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom";

import AuthProvider from "./components/AuthProvider";
import KeptUnderSignIn from "./components/KeptUnderSignIn";
import ProfilePage from "./components/ProfilePage";
import SettingsPage from "./components/SettingsPage";
import BillingNavigator from "./billing/BillingNavigator";
import BillingPage from "./billing/BillingPage";
import CanvasQuestionDialog from "./components/CanvasQuestionDialog";
import CloseFailedDialog from "./components/CloseFailedDialog";
import ExportQuestionDialog from "./components/ExportQuestionDialog";
import MenuBar from "./components/MenuBar";
import Shell from "./components/Shell";
import StatusBar from "./components/StatusBar";
import CompatibilityGate from "./components/CompatibilityGate";
import { UpdateBanner } from "./components/UpdateBanner";
import { startOsDropRouter, webOwnsFileDrops } from "./lib/osDrop";
import { initMcp } from "./mcp/service";
import { captureError } from "./observability/sentry";
import { platform } from "./platform";
import { projectDocuments } from "./project/documentRegistry";
import { asProjectId } from "./project/types";
import { useCloseCoordinator } from "./store/closeCoordinator";
import { useEditor } from "./store/editor";
import { hasFreshAccessToken } from "./api/desktopAuth";
import { subscribeUsage } from "./api/usage";
import { billingGrant } from "./billing/session";
import { installUpdate } from "./update/updater";
import { flushAgentEventsForExit } from "./api/agentEvents";
import { flushEditorEventsForExit } from "./api/editorEvents";
import { keepExportFlagsFresh, refreshExportFlags } from "./api/exportFlags";
import { useCompatibility } from "./update/compatibility";

function ShellRoute() {
  const { projectId } = useParams();
  return <Shell projectId={projectId ?? null} />;
}

export default function App() {
  const compatibility = useCompatibility((state) => state.status);
  const workAllowed = platform.name !== "tauri" || compatibility === "allowed";
  const location = useLocation();
  const navigate = useNavigate();
  const editingLocation = useRef(location);
  if (workAllowed) editingLocation.current = location;
  // Billing exists in the app only while the current server says paid plans are open for the signed-in account
  // (src/billing/session.ts). Until then nothing of it is mounted, so the app is exactly what it was; and when it
  // ends (a sign-out, a change of server, billing closing) its screen goes, and the app leaves it for its home screen.
  const billing = useSyncExternalStore(subscribeUsage, () => billingGrant() !== null);
  const billingWasOpen = useRef(false);
  useEffect(() => {
    if (billing) billingWasOpen.current = true;
    else if (billingWasOpen.current && location.pathname === "/billing")
      navigate("/", { replace: true });
  }, [billing, location.pathname, navigate]);
  // On desktop Tauri owns file drops, so they arrive as PATHS and are routed to whatever zone is
  // under the cursor — and the page must NOT claim the drag, or macOS delivers a preview image
  // to the webview instead of the file to Tauri. On web there is no such handler: keep blocking
  // the webview's default "navigate to the dropped file" so a stray drop can't throw the app away.
  useEffect(() => {
    void initMcp();
    if (!workAllowed) return;
    // The speech model is fetched now, not at the first transcript (tools/modelPrefetch.ts), a few
    // seconds in so the window paints and signing in is not competing with a 465 MB download for
    // the first moments. Loaded on demand: the transcription code stays out of the main bundle.
    const prefetch =
      platform.name === "tauri"
        ? setTimeout(
            () => void import("./tools/modelPrefetch").then((m) => m.startSpeechModelPrefetch()),
            3_000,
          )
        : undefined;
    // Which of the exporter's safety behaviours the server has switched off, heard by a PC that already has
    // the app open (and again beside each export). Never blocks anything: a server that does not answer
    // leaves the last good answer.
    const exportFlags =
      platform.name === "tauri" ? setTimeout(() => void refreshExportFlags(), 4_000) : undefined;
    // And again while the window stays open and visible, so a switch the server turned off reaches an
    // app left open on an edit session within about ten minutes, not only at the next export.
    const exportFlagsKept =
      platform.name === "tauri" ? keepExportFlagsFresh(hasFreshAccessToken) : undefined;
    const prevent = (e: DragEvent) => {
      if (e.dataTransfer?.types.includes("Files")) e.preventDefault();
    };
    if (webOwnsFileDrops()) {
      window.addEventListener("dragover", prevent);
      window.addEventListener("drop", prevent);
    }
    let stop: (() => void) | null = null;
    let cancelled = false;
    void startOsDropRouter()
      .then((un) => (cancelled ? un() : (stop = un)))
      .catch(() => undefined);
    // The local MCP server, so Claude Code / Cursor / Codex can drive this project. Loopback
    // only, and a failure to start never blocks the editor.
    return () => {
      cancelled = true;
      clearTimeout(prefetch);
      clearTimeout(exportFlags);
      exportFlagsKept?.();
      stop?.();
      window.removeEventListener("dragover", prevent);
      window.removeEventListener("drop", prevent);
    };
  }, [workAllowed]);

  // Desktop window close (guardrail 5): preventDefault FIRST, then close the open project through the
  // retryable coordinator. On a clean close the window is closed for real (re-entry flag); on a failed
  // save the Retry/Discard/Cancel modal appears and the app STAYS open (Cancel keeps editing).
  useEffect(() => {
    if (platform.name !== "tauri") return;
    let allow = false; // re-entry: once the guard clears, let the OS close go through
    let exportsAnswered = false; // the user chose Quit over a running export: the close it raises skips asking
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void (async () => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      const win = getCurrentWindow();
      // Nothing below may leave the window open: `close()` is a permissioned command, and when
      // `core:window:allow-close` was missing it REJECTED here — after preventDefault had already
      // held the window — so the app could not be quit at all except by killing the process.
      const forceClose = async (): Promise<void> => {
        allow = true;
        try {
          await win.close();
        } catch (e) {
          captureError(e instanceof Error ? e : new Error(String(e)), { scope: "app.exit" });
          await win.destroy().catch(() => {}); // last resort: the save already ran
        }
      };
      // The guard's last step. An update installs here, after the project closed, and the
      // installer ends the process; a failure leaves the app open with the reason on the banner.
      const finishExit = async (): Promise<void> => {
        const coord = useCloseCoordinator.getState();
        const intent = coord.exitIntent;
        coord.setExitIntent("quit");
        await Promise.all([flushAgentEventsForExit(), flushEditorEventsForExit()]);
        if (intent !== "update") return forceClose();
        try {
          await installUpdate();
        } catch (e) {
          captureError(e instanceof Error ? e : new Error(String(e)), { scope: "app.update" });
          useCloseCoordinator.getState().setExitError(String(e));
          // The project closed for the install; leave its route rather than show a closed document.
          window.history.pushState({}, "", "/");
          window.dispatchEvent(new PopStateEvent("popstate"));
        }
      };
      useCloseCoordinator.getState().setExitHandler(() => void finishExit());
      useCloseCoordinator.getState().setExitRequester((intent) => {
        const coord = useCloseCoordinator.getState();
        coord.setExitError(null);
        coord.setExitIntent(intent);
        void win.close();
      });
      const un = await win.onCloseRequested(async (event) => {
        if (allow) return; // the guard already resolved — let the OS close the window
        // An export dies with the app, so a quit while one runs asks first (owner decision
        // 2026-10-05). Before anything else: an export does not belong to the open project, and
        // No must leave everything exactly as it was. An export runs from the moment it was asked for
        // (the Save As, the tool's call) to its end, preparing before it is queued included: the queue
        // says whether one does (exportQueue.ts `exportsInFlight`). On Quit the exports are stopped
        // cleanly (a preparing one never starts, a running one's partial file is removed), then the
        // close is raised again and the guard runs as usual. One whose video is already made is kept:
        // the next start checks and saves it, and the question says so when only such are left.
        // That close does not ask again: an export that would not stop in time would otherwise
        // re-ask on every Quit and the app could never be left. It dies with the app, and the
        // partial file it leaves is cleaned up at the next start. The answer covers that one close.
        const answered = exportsAnswered;
        exportsAnswered = false;
        const exportQueue = await import("./timeline/exportQueue");
        if (!answered && exportQueue.exportsInFlight()) {
          event.preventDefault();
          const kept = await exportQueue.finishedFilms();
          const { confirmDestructive } = await import("./lib/confirm");
          const question = exportQueue.exportsInFlight(kept)
            ? "An export is still running. Quit and stop it?"
            : "An export is still being checked. Quit now? ArtDaddy checks and saves it the next time you open it.";
          if (!(await confirmDestructive(question))) {
            useCloseCoordinator.getState().setExitIntent("quit"); // a later quit is an ordinary one
            return;
          }
          await Promise.race([
            exportQueue.stopExportsForQuit(),
            new Promise((r) => setTimeout(r, 10_000)), // a stuck export must not stop the quit
          ]);
          exportsAnswered = true;
          void win.close();
          return;
        }
        const currentId = useEditor.getState().projectId;
        if (!currentId) {
          event.preventDefault();
          await finishExit();
          return;
        }
        event.preventDefault(); // hold the window open while we save asynchronously
        // Unsaved edits: ask before quitting rather than deciding for the user. Autosave clears
        // `dirty` within a beat of the last edit, so this is the genuine "you have work in flight"
        // case, not a prompt on every quit.
        if (useEditor.getState().dirty) {
          useCloseCoordinator
            .getState()
            .setPending({ failedId: currentId, target: null, exit: true, kind: "unsaved" });
          return;
        }
        let outcome: { ok: boolean };
        try {
          outcome = await projectDocuments.close(asProjectId(currentId));
        } catch (e) {
          captureError(e instanceof Error ? e : new Error(String(e)), { scope: "app.exit" });
          outcome = { ok: false }; // an unexpected throw must offer recovery, never strand the window
        }
        if (outcome.ok) await finishExit();
        else
          useCloseCoordinator
            .getState()
            .setPending({ failedId: currentId, target: null, exit: true });
      });
      if (disposed) un();
      else unlisten = un;
    })();
    return () => {
      disposed = true;
      unlisten?.();
      useCloseCoordinator.getState().setExitHandler(null);
      useCloseCoordinator.getState().setExitRequester(null);
    };
  }, []);

  return (
    <AuthProvider>
      <KeptUnderSignIn>
        <CompatibilityGate>
          <div className="flex h-full flex-col">
            <MenuBar />
            <UpdateBanner />
            <div className="min-h-0 flex-1">
              <Routes location={editingLocation.current}>
                <Route path="/" element={<Shell projectId={null} />} />
                <Route path="/profile" element={<ProfilePage />} />
                <Route path="/settings" element={<SettingsPage />} />
                {billing && <Route path="/billing" element={<BillingPage />} />}
                <Route path="/p/:projectId" element={<ShellRoute />} />
              </Routes>
            </div>
            <StatusBar />
          </div>
          {billing && <BillingNavigator />}
          <CanvasQuestionDialog />
        </CompatibilityGate>
      </KeptUnderSignIn>
      <CloseFailedDialog />
      <ExportQuestionDialog />
    </AuthProvider>
  );
}
