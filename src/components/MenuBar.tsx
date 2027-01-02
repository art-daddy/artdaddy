// Premiere-style top menu bar (File / Edit / View / Window / Help). Lives above
// the routed workspace, so it uses the URL (not route params) for the active
// project and drives the projects + editor stores. New/Open/About open modals.
import { useEffect, useRef, useState } from "react";
import { useLocation } from "react-router-dom";

import {
  apiBase,
  defaultApiBase,
  isApiBaseOverridden,
  serverIsFixed,
  setApiBase,
} from "../api/config";
import { exportFlag } from "../api/exportFlags";
import { workNow } from "../api/sessionGate";
import { BRAND, PACKAGE_EXT } from "../brand";
import AccountMenu from "./AccountMenu";
import { useContractVersion } from "../contract/useContractVersion";
import { requestExit } from "../lib/appExit";
import { openDiscord } from "../lib/community";
import { desktopStore } from "../lib/desktop";
import { lastExportDir, rememberExportDir, savedToPath } from "../lib/exportDir";
import { copyIntoProject } from "../lib/mediaLink";
import { importFileByReference, leaveOutAppleDouble, MEDIA_EXTS, uploadFiles } from "../lib/upload";
import { platform } from "../platform";
import { useChat } from "../store/chat";
import { useProjectSwitch, useCloseCoordinator } from "../store/closeCoordinator";
import { useEditor } from "../store/editor";
import {
  exportRunning,
  saysCheckingChip,
  saysCheckingSignIn,
  useExportJob,
} from "../store/exportJob";
import { useMcpPanel } from "../store/mcpPanel";
import { usePanes, type PaneId } from "../store/panes";
import { useProjectNotice } from "../store/projectNotice";
import { withImportBatch, withImportJob } from "../store/importJobs";
import { useProjects } from "../store/projects";
import { CHIP_ROW_NOTES } from "../timeline/chipRow";
import { holdExportPreparation } from "../timeline/exportPreparation";
import { CHECKING_SIGN_IN } from "../timeline/exportWords";
import { frameAtSeconds } from "../timeline/frames";
import {
  presetMenuFor,
  presetPayload,
  projectFacts,
  type Choice,
} from "../timeline/exportChoiceView";
import { D2_WORDS } from "../timeline/exportChoiceWords";
import { callOfSettings } from "../timeline/exportToolArgs";
import { fastSpeedRatio } from "../timeline/fastFigure";
import { summarizeEstimateWorkload, type RenderWorkload } from "../timeline/renderPlan";
import ExportDialog, { type ExportSettings } from "./ExportDialog";
import { DiscordIcon } from "./DiscordIcon";
import { TopBarGetMoreCredits } from "./GetMoreCreditsButton";
import RecordDialog from "./RecordDialog";
import { useRecordPanel } from "../store/recordPanel";
import ImportProgress from "./ImportProgress";
import { LicencesDialog } from "./LicencesDialog";
import McpPanel from "./McpPanel";
import { NewProjectDialog, OpenProjectDialog } from "./ProjectDialogs";
import { ShortcutSheet } from "./ShortcutSheet";
import { shortcutLabel as sc } from "../timeline/shortcuts";
import ReportProblemDialog from "./ReportProblemDialog";
import { Button, cn, Overlay } from "./ui";

type Item = "sep" | { label: string; shortcut?: string; onClick: () => void; disabled?: boolean };

/** The `open` value of the top bar's one-click export menu (not a menu of the bar's own list). */
const EXPORT_PRESETS = "export-presets";

export default function MenuBar() {
  const [open, setOpen] = useState<string | null>(null);
  // "mcp" is deliberately NOT one of these: the chat controls and the assistant's empty state
  // open it too, so its visibility belongs to the store rather than to this menu.
  const [dialog, setDialog] = useState<null | "new" | "open" | "about" | "shortcuts">(null);
  const mcpOpen = useMcpPanel((s) => s.open);
  const openMcp = useMcpPanel((s) => s.openPanel);
  const closeMcp = useMcpPanel((s) => s.closePanel);
  const [reportOpen, setReportOpen] = useState(false);
  const [exportOpen, setExportOpen] = useState(false);
  // The open project's size and layers, taken when the export dialog opens, so that it can say roughly
  // how long an export will take and how big the file will be. Taken once here rather than subscribed
  // to: the menu bar must not re-render on every timeline edit for a figure nobody is looking at.
  const [exportWorkload, setExportWorkload] = useState<RenderWorkload | null>(null);
  // Whether the dialog draws the new settings view (the switch `quick_route`), read once as the dialog opens so that it cannot change in the middle of an opening.
  const [exportQuickRoute, setExportQuickRoute] = useState(false);
  // The open project's size and layers now; null where there is none, or it cannot be read (a courtesy figure: a project it cannot read just gets none).
  const workloadNow = (): RenderWorkload | null => {
    try {
      const timeline = useEditor.getState().timeline;
      return timeline ? summarizeEstimateWorkload(timeline) : null;
    } catch {
      return null;
    }
  };
  const openExport = () => {
    setExportWorkload(workloadNow());
    setExportQuickRoute(exportFlag("quick_route"));
    setExportOpen(true);
  };
  // The one-click Quality and Fast (art-daddy/backlog#609): the top bar's arrow menu and the File menu's Fast item, drawn while the switch `quick_route` is on. Their words are read as a menu that
  // carries them opens: each preset's size at once, Fast's speed figure when this PC's two estimates answer (none until then, and none where either is not measured).
  const [presetWords, setPresetWords] = useState<ReturnType<typeof presetMenuFor> | null>(null);
  const presetAsk = useRef(0);
  const readPresets = () => {
    const ask = ++presetAsk.current;
    if (!exportFlag("quick_route")) {
      setPresetWords(null);
      return;
    }
    const workload = workloadNow();
    const facts = projectFacts(workload, workload?.durationSeconds);
    setPresetWords(presetMenuFor(facts, null));
    if (!workload || !facts) return;
    void fastSpeedRatio(workload, useExportJob.getState().calibrations)
      .catch(() => null)
      .then((ratio) => {
        if (presetAsk.current === ask && ratio !== null)
          setPresetWords(presetMenuFor(facts, ratio));
      });
  };
  const [toast, setToast] = useState<string | null>(null);
  const notice = useProjectNotice((s) => s.message);
  const passing = useProjectNotice((s) => s.passing);
  const clearNotice = useProjectNotice((s) => s.clear);
  const barRef = useRef<HTMLDivElement>(null);
  const switchTo = useProjectSwitch();
  const loc = useLocation();
  const projectId = loc.pathname.startsWith("/p/")
    ? decodeURIComponent(loc.pathname.slice(3))
    : null;

  const importInputRef = useRef<HTMLInputElement>(null);
  const onImportPick = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (projectId && files.length) void uploadFiles(projectId, files);
  };

  // Subscribe so menu items enable/disable live.
  const selection = useEditor((s) => s.selection);
  const clipboard = useEditor((s) => s.clipboard);
  const dirty = useEditor((s) => s.dirty);
  const editorStore = useEditor((s) => s.store);
  const recordOpen = useRecordPanel((s) => s.open);
  const openRecorder = useRecordPanel((s) => s.openRecorder);
  const closeRecorder = useRecordPanel((s) => s.closeRecorder);
  const panes = usePanes((s) => s.visible);
  const togglePane = usePanes((s) => s.toggle);
  const showAllPanes = usePanes((s) => s.showAll);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (barRef.current && !barRef.current.contains(e.target as Node)) setOpen(null);
    };
    const onKey = (e: KeyboardEvent) => e.key === "Escape" && setOpen(null);
    window.addEventListener("pointerdown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [open]);

  const ed = () => useEditor.getState();
  const hasProject = Boolean(projectId);
  const hasSel = Boolean(selection);
  // The top bar's arrow beside Export (art-daddy/backlog#609): drawn with a project while the switch for Fast is on.
  const presetsOn = hasProject && exportFlag("quick_route");

  const splitAtPlayhead = () => {
    const s = ed();
    if (!s.selection) return;
    const fps = Number(s.timeline?.canvas?.fps) || 30;
    void s.splitClip(s.selection, frameAtSeconds(s.playhead, fps));
  };
  const resetLayout = () => usePanes.getState().resetLayout();

  // other NLEs' View-menu shortcuts, on the Windows modifiers: the media/inspector/agent panes toggle,
  // the preview and timeline never do.
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!e.ctrlKey && !e.metaKey) return;
      // e.code, not e.key: on macOS Option is a TEXT modifier, so Option+A arrives as "å" and
      // Option+0 as "º" — matching on e.key meant these never fired there at all.
      const code = e.code;
      const id: PaneId | null =
        e.altKey && code === "KeyA"
          ? "chat"
          : code === "Digit0" || code === "Numpad0"
            ? e.altKey
              ? "inspector"
              : "library"
            : null;
      if (!id) return;
      e.preventDefault();
      usePanes.getState().toggle(id);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const reportProblem = async (note: string): Promise<boolean> => {
    const ok = await useChat.getState().sendFeedback("report", { note });
    if (!ok) return false;
    setReportOpen(false);
    setToast("Report sent — thank you");
    window.setTimeout(() => setToast(null), 3000);
    return true;
  };

  // Open the OS Save As dialog for a video export, pre-filled with the folder the user
  // exported into last (or Downloads, the tool's own default) and the same filename stem
  // the tool would have chosen. Returns null when the user cancels.
  const chooseExportPath = async (): Promise<string | null> => {
    const store = ed().store;
    if (!store) return null;
    const { defaultExportStemOf } = await import("../timeline/render");
    const { save } = await import("@tauri-apps/plugin-dialog");
    const { dialogPath, joinPath } = await import("../tools/store");
    const name = `${await defaultExportStemOf(store)}.mp4`;
    const dir = lastExportDir() ?? (await store.downloadDir());
    return await save({
      title: "Export video",
      defaultPath: dir ? dialogPath(joinPath(dir, name)) : name,
      filters: [{ name: "MP4 video", extensions: ["mp4"] }],
    });
  };

  // Renders through the SAME `export` tool the agent calls, via the same project
  // tool host — so the menu and the agent can never drift into two renderers.
  const exportVideo = async (settings: ExportSettings) => {
    if (!projectId) return;
    // Two renders would race for the same output path and interleave their progress. The dialog
    // shows the running one instead of starting a second.
    if (exportRunning()) return;
    // Whose export this is: whoever pressed. The save dialog below can stay open while another account signs in.
    const work = workNow();
    // Ask WHERE before starting the job: cancelling the save dialog must leave nothing behind —
    // no render, and no job stuck in "preparing" with no ffmpeg attached to it.
    let outputPath: string | null = null;
    if (platform.name === "tauri") {
      try {
        outputPath = await chooseExportPath();
      } catch (e) {
        useExportJob
          .getState()
          .finish({ phase: "failed", error: e instanceof Error ? e.message : String(e) });
        return;
      }
      if (!outputPath) return; // user cancelled
      rememberExportDir(outputPath);
    }
    const job = useExportJob.getState();
    // The render is cancellable from the dialog even after it is dismissed, so the controller
    // lives with the job rather than in this component's state. Once queued, the render belongs
    // to the export queue (UJ-022) and only the queue's cancel stops it.
    const controller = new AbortController();
    let jobId: string | null = null;
    // Where the queue says the export really goes, once it is queued (see below).
    let landedAt: string | null = null;
    const cancelQueued = (id: string) =>
      void import("../timeline/exportQueue").then((q) => q.cancelExport(id, "person_dialog"));
    // From the Save As on, until the tool has answered, the export prepares (exportPreparation.ts): a quit asks first, and its Quit
    // stops it here. One that got queued as it stopped is the quit's own to cancel (exportQueue.ts `stopExportsForQuit`), not the dialog's.
    let quitting = false;
    const release = holdExportPreparation(() => {
      quitting = true;
      controller.abort();
    });
    job.begin(() => {
      controller.abort();
      if (jobId) cancelQueued(jobId);
    });
    try {
      const { openToolHost } = await import("../tools/host");
      const res = (await openToolHost(projectId).run(
        "export",
        // The window's choice and its Advanced settings, by the tool's own names (the same call an assistant makes).
        { ...callOfSettings(settings), ...(outputPath ? { output_path: outputPath } : {}) },
        {
          surface: "app",
          signal: controller.signal,
          work,
          model: "",
          transcriptId: "",
          // What the person picked in the Mode row; nothing picked is the app's own choice (exportChoice.ts).
          exportMode: settings.mode ?? undefined,
          // The new dialog's Fast, with the settings the person set (the key is there for Fast only, so a Quality export's options are the 0.28.0 ones).
          ...(settings.route ? { exportRoute: settings.route } : {}),
        },
      )) as {
        ok?: boolean;
        error?: string;
        saved_to?: string;
        job_id?: string;
        warnings?: string[];
        declined?: boolean;
      } | null;
      release();
      if (res?.job_id) {
        jobId = res.job_id;
        // The dialog now follows this export's own feed (its stage, its place in line), not whichever export is rendering.
        useExportJob.getState().attach(res.job_id);
        if (controller.signal.aborted && !quitting) cancelQueued(res.job_id); // cancelled while it was queuing
        // The person may have chosen another folder for it (the Save to box of the question about the room for the
        // file): that is where it goes, and where the next Save As should open, not the folder that had no room.
        landedAt =
          (await import("../timeline/exportQueue"))
            .listExportRecords()
            .find((row) => row.job_id === res.job_id)?.destPath ?? null;
        if (landedAt && outputPath && savedToPath(outputPath, landedAt) !== outputPath)
          rememberExportDir(landedAt);
      }
      if (controller.signal.aborted || res?.declined === true) {
        // Their own choice (Cancel in the dialog, or on a question the export asked): not a failure.
        useExportJob.getState().finish({ phase: "cancelled" });
      } else if (!res?.ok) {
        useExportJob.getState().finish({ phase: "failed", error: res?.error ?? "unknown error" });
      } else {
        // `export` returns as soon as the render is QUEUED, not when it finishes. Treating that
        // answer as the outcome jumped the bar to 100% while ffmpeg was still encoding, and the
        // real progress arriving afterwards was discarded because the store stops applying
        // updates once the phase leaves `rendering`. So follow the job to its actual end.
        const settled = res.job_id
          ? await (await import("../timeline/exportQueue")).whenExportEnds(res.job_id)
          : null;
        const job2 = useExportJob.getState();
        if (settled?.state === "failed") {
          job2.finish({ phase: "failed", error: settled.error ?? "the render failed" });
        } else if (settled?.state === "cancelled") {
          job2.finish({ phase: "cancelled" });
        } else {
          job2.finish({
            phase: "done",
            fraction: 1,
            etaSec: 0,
            // The tool returns a bare filename (it must not leak paths to the model). The menu knows the folder
            // the user picked, so it reports the real destination: that folder, unless the export was moved to
            // another one (or numbered past a file already there), when it is the queue's own record of it.
            savedTo: savedToPath(outputPath, settled?.destPath ?? landedAt) ?? res.saved_to ?? null,
          });
        }
      }
    } catch (e) {
      release();
      useExportJob
        .getState()
        .finish({ phase: "failed", error: e instanceof Error ? e.message : String(e) });
    }
  };

  // A one-click preset: the Save As box, then the export on the preset's own settings for the project as it is at the click; no window. While an export runs it opens the window, as Export Video
  // does then.
  const exportPreset = (choice: Choice) => {
    if (exportRunning()) {
      openExport();
      return;
    }
    const workload = workloadNow();
    void exportVideo(presetPayload(choice, projectFacts(workload, workload?.durationSeconds)));
  };

  const exportBundle = async () => {
    const store = ed().store;
    if (!store) return;
    setToast("Packing project…");
    try {
      const { packProject } = await import("../timeline/pack");
      const { save } = await import("@tauri-apps/plugin-dialog");
      const { zip, report, name } = await packProject(store);
      const safe = name.replace(/[^\w.\- ]+/g, "_").trim() || "project";
      const dest = await save({
        title: "Export project bundle",
        defaultPath: `${safe}.${PACKAGE_EXT}`,
        filters: [{ name: `${BRAND.displayName} project bundle`, extensions: ["zip"] }],
      });
      if (!dest) {
        setToast(null);
        return;
      }
      await store.writeBytes(dest, zip);
      const miss = report.missing.length ? `, ${report.missing.length} missing` : "";
      setToast(`Saved ${dest.split(/[\\/]/).pop()} (${report.clips} clips${miss})`);
    } catch (e) {
      setToast(`Export failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    window.setTimeout(() => setToast(null), 4000);
  };

  /** Pick media with the OS dialog and LINK each file in place. Returns the media ids. */
  const pickAndLink = async (title: string): Promise<string[]> => {
    if (!projectId) return [];
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const picked = await open({
        multiple: true,
        title,
        // The ONE media list (src/media/formats.ts). Hard-coding a second copy here is how the
        // picker came to reject avi/tiff/heic/opus that the rest of the app imports happily.
        filters: [{ name: "Media", extensions: [...MEDIA_EXTS] }],
      });
      if (!picked) return [];
      // A Mac's hidden `._` files picked with the clips are left out, and the person is told once (lib/upload.ts).
      const paths = leaveOutAppleDouble(
        Array.isArray(picked) ? picked : [picked],
        projectId,
        "reference",
      );
      if (!paths.length) return [];
      setToast(`Importing ${paths.length} file(s)…`);
      const ids: string[] = [];
      // The whole pick is known to the agent from this instant (store/importJobs.ts), not one file at a time as the loop reaches each.
      await withImportBatch(desktopStore(projectId)?.projectDir, paths, async (file) => {
        for (const p of paths) {
          try {
            ids.push(
              (await file(p, () => withImportJob(p, () => importFileByReference(projectId, p)))).id,
            );
          } catch {
            /* skip a file we cannot read, keep the rest */
          }
        }
      });
      return ids;
    } catch (e) {
      setToast(`Import failed: ${e instanceof Error ? e.message : String(e)}`);
      window.setTimeout(() => setToast(null), 3000);
      return [];
    }
  };

  const addMediaByReference = async () => {
    const ids = await pickAndLink("Link media (referenced in place — not copied)");
    setToast(`Linked ${ids.length} file(s)`);
    window.setTimeout(() => setToast(null), 3000);
  };

  /** Human "Import Media": on DESKTOP link the picked files in place (parity with established NLEs — a local import
   *  is never copied; use Export Bundle to collect). On web fall back to the byte-copy `<input
   *  type=file>` — a browser File exposes no path to link. Clipboard / web-download / generated media
   *  stay COPIED (they have no stable on-disk source to reference). */
  const importMedia = async () => {
    if (!projectId) return;
    if (platform.name === "tauri") await addMediaByReference();
    else importInputRef.current?.click();
  };

  /** The copy-in variant of Import Media. An OS file picker cannot carry a checkbox, so the
   *  choice is a second menu item: link first (one tested path), then pull the bytes in. */
  const importMediaCopied = async () => {
    if (!projectId) return;
    const store = desktopStore(projectId);
    if (!store) return;
    const linked = await pickAndLink("Import media (copied into the project)");
    if (!linked.length) return;
    let ok = 0;
    for (const id of linked) {
      if ((await copyIntoProject(store, id)).ok) ok += 1;
    }
    setToast(`Copied ${ok}/${linked.length} file(s) into the project`);
    window.setTimeout(() => setToast(null), 3000);
  };

  // Save As: copy the project to a folder the user picks and continue editing THERE, with
  // the original left on disk (Premiere). The project is CLOSED first so its in-memory
  // timeline is flushed — the copy is then plainly whatever is on disk — and reopened after,
  // which is also what re-resolves every id→directory hop onto the new location.
  const saveProjectAs = async () => {
    if (!projectId) return;
    const { save } = await import("@tauri-apps/plugin-dialog");
    const current = useProjects.getState().active;
    const suggested = (current?.name || projectId).replace(/[^\w.\- ]+/g, "_").trim();
    const dest = await save({ title: "Save project as", defaultPath: suggested });
    if (!dest) return;
    setToast("Saving project…");
    await switchTo(null); // flush + close; a failed close raises Retry/Discard/Cancel
    if (useCloseCoordinator.getState().pending) {
      setToast(null);
      return; // close refused — the project is untouched and still open
    }
    try {
      await useProjects.getState().saveAs(projectId, dest);
      await switchTo(projectId);
      setToast(`Saved to ${dest}`);
    } catch (e) {
      // The copy failed: the registry still points at the original, so reopening there
      // gets the user back exactly where they were rather than to a half-written folder.
      await switchTo(projectId);
      setToast(`Save As failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    window.setTimeout(() => setToast(null), 4000);
  };

  const menus: Record<string, Item[]> = {
    File: [
      { label: "New Project…", shortcut: "Ctrl+N", onClick: () => setDialog("new") },
      { label: "Open Project…", shortcut: "Ctrl+O", onClick: () => setDialog("open") },
      {
        label: "Save Project As…",
        onClick: () => void saveProjectAs(),
        disabled: !hasProject || platform.name !== "tauri",
      },
      "sep",
      { label: "Import Media…", onClick: () => void importMedia(), disabled: !hasProject },
      {
        label: "Import Media (copy into project)…",
        onClick: () => void importMediaCopied(),
        disabled: !hasProject || platform.name !== "tauri",
      },
      "sep",
      {
        label: "Export Video (.mp4)…",
        onClick: () => openExport(),
        disabled: !hasProject,
      },
      ...(presetWords
        ? ([
            {
              label: presetWords.fileFast,
              onClick: () => exportPreset("fast"),
              disabled: !hasProject,
            },
          ] as Item[])
        : []),
      {
        label: "Export Project Bundle (.zip)…",
        onClick: () => void exportBundle(),
        disabled: !hasProject,
      },
      "sep",
      { label: "Close Project", onClick: () => void switchTo(null), disabled: !hasProject },
      ...(platform.name === "tauri"
        ? ([
            "sep",
            { label: "Exit", shortcut: "Alt+F4", onClick: () => void requestExit() },
          ] as Item[])
        : []),
    ],
    Edit: [
      {
        label: "Undo",
        shortcut: sc("undo"),
        onClick: () => void ed().undo(),
        disabled: !hasProject,
      },
      {
        label: "Redo",
        shortcut: sc("redo"),
        onClick: () => void ed().redo(),
        disabled: !hasProject,
      },
      "sep",
      {
        label: "Cut",
        shortcut: sc("cut"),
        onClick: () => {
          const s = ed();
          if (s.selection) {
            s.copyClip(s.selection);
            void s.deleteClips([s.selection]);
          }
        },
        disabled: !hasSel,
      },
      {
        label: "Copy",
        shortcut: sc("copy"),
        onClick: () => ed().selection && ed().copyClip(ed().selection!),
        disabled: !hasSel,
      },
      {
        label: "Paste",
        shortcut: sc("paste"),
        onClick: () => void ed().pasteClip(),
        disabled: !clipboard,
      },
      {
        label: "Delete",
        shortcut: sc("delete"),
        onClick: () => ed().selection && void ed().deleteClips([ed().selection!]),
        disabled: !hasSel,
      },
      "sep",
      {
        label: "Duplicate",
        shortcut: sc("duplicate"),
        onClick: () => ed().selection && void ed().duplicateClip(ed().selection!),
        disabled: !hasSel,
      },
      {
        label: "Split at Playhead",
        shortcut: sc("split"),
        onClick: splitAtPlayhead,
        disabled: !hasSel,
      },
      "sep",
      { label: "Keyboard Shortcuts…", onClick: () => setDialog("shortcuts") },
    ],
    View: [
      {
        label: `${panes.library ? "Hide" : "Show"} Library`,
        shortcut: sc("paneLibrary"),
        onClick: () => togglePane("library"),
      },
      {
        label: `${panes.inspector ? "Hide" : "Show"} Inspector`,
        shortcut: sc("paneInspector"),
        onClick: () => togglePane("inspector"),
      },
      {
        label: `${panes.chat ? "Hide" : "Show"} Assistant`,
        shortcut: sc("paneAssistant"),
        onClick: () => togglePane("chat"),
      },
      "sep",
      {
        label: "Zoom In",
        shortcut: sc("zoomIn"),
        onClick: () => ed().setZoom(ed().zoom * 1.3),
        disabled: !hasProject,
      },
      {
        label: "Zoom Out",
        shortcut: sc("zoomOut"),
        onClick: () => ed().setZoom(ed().zoom / 1.3),
        disabled: !hasProject,
      },
    ],
    Window: [
      { label: "Show All Panels", onClick: showAllPanes },
      { label: "Reset Panel Layout", onClick: resetLayout },
    ],
    Help: [
      { label: "Report a Problem…", onClick: () => setReportOpen(true), disabled: !hasProject },
      { label: "Connect an AI Agent (MCP)…", onClick: openMcp },
      { label: "Join the Discord", onClick: () => void openDiscord() },
      { label: `About ${BRAND.displayName}`, onClick: () => setDialog("about") },
    ],
  };

  return (
    <>
      <input
        ref={importInputRef}
        type="file"
        accept="image/*,video/*,audio/*"
        multiple
        className="hidden"
        onChange={onImportPick}
      />
      <div
        ref={barRef}
        className="flex h-7 shrink-0 items-center gap-0.5 border-b border-edge bg-neutral-950 px-2 text-[12px] text-neutral-300 select-none"
      >
        {Object.entries(menus).map(([name, items]) => (
          <div key={name} className="relative">
            <button
              onClick={() => {
                if (open !== name && name === "File") readPresets();
                setOpen((o) => (o === name ? null : name));
              }}
              onPointerEnter={() => {
                if (!open || open === name) return;
                if (name === "File") readPresets();
                setOpen(name);
              }}
              className={cn(
                "rounded px-2 py-0.5 hover:bg-neutral-800",
                open === name && "bg-neutral-800",
              )}
            >
              {name}
            </button>
            {open === name && (
              <div className="absolute left-0 top-full z-50 mt-0.5 min-w-[220px] rounded-md border border-edge bg-neutral-900 py-1 shadow-xl">
                {items.map((it, i) =>
                  it === "sep" ? (
                    <div key={i} className="my-1 h-px bg-edge" />
                  ) : (
                    <button
                      key={i}
                      disabled={it.disabled}
                      onClick={() => {
                        setOpen(null);
                        it.onClick();
                      }}
                      className="flex w-full items-center justify-between gap-6 px-3 py-1 text-left hover:bg-accent/80 hover:text-white disabled:cursor-default disabled:text-neutral-600 disabled:hover:bg-transparent"
                    >
                      <span>{it.label}</span>
                      {it.shortcut && (
                        <span className="text-[11px] text-neutral-500">{it.shortcut}</span>
                      )}
                    </button>
                  ),
                )}
              </div>
            )}
          </div>
        ))}
        {/* Not a menu: it opens the server rather than a dropdown. Sitting in the bar rather
            than only under Help is the point — nobody goes looking in Help for a community. */}
        <button
          onClick={() => void openDiscord()}
          title="Join the ArtDaddy Discord"
          className="flex items-center gap-1.5 rounded px-2 py-0.5 text-neutral-300 hover:bg-neutral-800 hover:text-[#5865F2]"
        >
          <DiscordIcon className="h-3 w-3" />
          Discord
        </button>
        <div className="ml-auto flex min-w-0 items-center gap-1 [&>*]:shrink-0">
          <ExportBadge onClick={() => openExport()} />
          {hasProject && (
            <button
              onClick={openRecorder}
              aria-label="Record video"
              title="Record from your camera"
              className="flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-neutral-300 hover:bg-neutral-800"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-red-500" aria-hidden />
              Record
            </button>
          )}
          {hasProject && (
            <div className="relative flex items-center">
              <button
                onClick={() => openExport()}
                aria-label="Export video"
                title="Export video"
                className={cn(
                  "rounded px-2 py-0.5 text-[11px] text-neutral-300 hover:bg-neutral-800",
                  presetsOn && "rounded-r-none",
                )}
              >
                Export
              </button>
              {presetsOn && (
                <button
                  type="button"
                  onClick={() => {
                    if (open !== EXPORT_PRESETS) readPresets();
                    setOpen((o) => (o === EXPORT_PRESETS ? null : EXPORT_PRESETS));
                  }}
                  aria-haspopup="menu"
                  aria-expanded={open === EXPORT_PRESETS}
                  aria-label={D2_WORDS.presetMenuName}
                  title={D2_WORDS.presetMenuName}
                  className={cn(
                    "rounded rounded-l-none border-l border-edge px-1.5 py-0.5 text-[11px] text-neutral-300 hover:bg-neutral-800",
                    open === EXPORT_PRESETS && "bg-neutral-800",
                  )}
                >
                  <span aria-hidden="true">▾</span>
                </button>
              )}
              {presetsOn && open === EXPORT_PRESETS && presetWords && (
                <div
                  role="menu"
                  aria-label={D2_WORDS.presetMenuName}
                  className="absolute right-0 top-full z-50 mt-0.5 min-w-[210px] rounded-md border border-edge bg-neutral-900 py-1 shadow-xl"
                >
                  {(["quality", "fast"] as const).map((choice) => (
                    <button
                      key={choice}
                      type="button"
                      role="menuitem"
                      onClick={() => {
                        setOpen(null);
                        exportPreset(choice);
                      }}
                      className="flex w-full items-center whitespace-nowrap px-3 py-1 text-left hover:bg-accent/80 hover:text-white"
                    >
                      {presetWords[choice]}
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          {hasProject && dirty && (
            <span
              className="flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-amber-400"
              title="Unsaved changes — saving automatically"
            >
              <span className="h-1.5 w-1.5 rounded-full bg-amber-400" aria-hidden />
              Unsaved
            </span>
          )}
          <TopBarGetMoreCredits />
          <AccountMenu />
        </div>
      </div>

      {dialog === "new" && (
        <NewProjectDialog onClose={() => setDialog(null)} onDone={(id) => void switchTo(id)} />
      )}
      {dialog === "open" && (
        <OpenProjectDialog
          activeId={projectId}
          onClose={() => setDialog(null)}
          onOpen={(id) => void switchTo(id)}
        />
      )}
      {dialog === "about" && <AboutDialog onClose={() => setDialog(null)} />}
      {mcpOpen && (
        <Overlay title="Connect an AI agent" onClose={closeMcp}>
          {/* Taller than the window once a program is listed: the body scrolls, so the title, the switch's row and Close stay reachable. */}
          <div className="max-h-[calc(100vh-11rem)] overflow-y-auto pr-1">
            <McpPanel />
          </div>
          <div className="mt-4 flex justify-end">
            <Button variant="primary" onClick={closeMcp}>
              Close
            </Button>
          </div>
        </Overlay>
      )}
      {dialog === "shortcuts" && (
        <Overlay title="Keyboard shortcuts" onClose={() => setDialog(null)}>
          <ShortcutSheet />
          <div className="mt-4 flex justify-end">
            <Button variant="primary" onClick={() => setDialog(null)}>
              Close
            </Button>
          </div>
        </Overlay>
      )}
      <ReportProblemDialog
        open={reportOpen}
        onCancel={() => setReportOpen(false)}
        onSubmit={reportProblem}
      />
      <ExportDialog
        open={exportOpen}
        onCancel={() => setExportOpen(false)}
        onStart={(s) => void exportVideo(s)}
        workload={exportWorkload}
        quickRoute={exportQuickRoute}
      />
      <RecordDialog
        open={recordOpen}
        projectDir={editorStore?.projectDir ?? null}
        onClose={closeRecorder}
      />
      <ImportProgress />
      {notice && (
        <div
          role="status"
          className="fixed bottom-[4.5rem] left-1/2 z-[60] flex -translate-x-1/2 items-center gap-3 rounded-md border border-amber-700/60 bg-amber-950/90 px-4 py-2 text-xs text-amber-100 shadow-xl"
        >
          {notice}
          <button className="text-amber-300 hover:text-white" onClick={() => clearNotice()}>
            Dismiss
          </button>
        </div>
      )}
      {(passing ?? toast) && (
        <div
          role={passing === null ? undefined : "status"}
          className="fixed bottom-9 left-1/2 z-[60] -translate-x-1/2 rounded-md border border-edge bg-neutral-900 px-4 py-2 text-xs text-neutral-200 shadow-xl"
        >
          {passing ?? toast}
        </div>
      )}
    </>
  );
}

/** A live percentage while a render runs, so a dismissed dialog still leaves the job visible.
 *  Without it, "non-blocking" would mean "invisible". While the export waits for the check of the saved sign-in (art-daddy/backlog#1143)
 *  or for the app's look at the graphics chip (art-daddy/backlog#750), it says so, as the dialog does. */
function ExportBadge({ onClick }: { onClick: () => void }): JSX.Element | null {
  const phase = useExportJob((s) => s.phase);
  const fraction = useExportJob((s) => s.fraction);
  const checkingChip = useExportJob(saysCheckingChip);
  const checkingSignIn = useExportJob(saysCheckingSignIn);
  if (phase !== "preparing" && phase !== "rendering") return null;
  return (
    <button
      onClick={onClick}
      aria-label="export progress"
      title="Exporting — click to show details"
      className="flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-accent hover:bg-neutral-800"
    >
      <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-accent" aria-hidden />
      {checkingSignIn
        ? CHECKING_SIGN_IN
        : checkingChip
          ? CHIP_ROW_NOTES.checking
          : fraction === null
            ? "Exporting…"
            : `Exporting ${Math.round(fraction * 100)}%`}
    </button>
  );
}

function AboutDialog({ onClose }: { onClose: () => void }) {
  const contractVer = useContractVersion();
  const [showServer, setShowServer] = useState(false);
  const [server, setServer] = useState(apiBase());
  const [serverError, setServerError] = useState<string | null>(null);
  const [serverNotice, setServerNotice] = useState<string | null>(null);
  const [showLicences, setShowLicences] = useState(false);

  const saveServer = () => {
    setServerError(null);
    setServerNotice(null);
    try {
      const trimmed = server.trim();
      setApiBase(trimmed === defaultApiBase() ? null : trimmed);
      setServer(apiBase());
      setServerNotice(`Now using ${apiBase()} — sign in again.`);
    } catch (e) {
      setServerError(e instanceof Error ? e.message : "That server address isn't valid.");
    }
  };

  // In place of About, not on top of it, so Escape closes one dialog.
  if (showLicences) return <LicencesDialog onClose={onClose} />;

  return (
    <Overlay title={`About ${BRAND.displayName}`} onClose={onClose}>
      <p className="text-sm text-neutral-300">
        {BRAND.displayName} — {BRAND.tagline}.
      </p>
      <p className="mt-2 text-xs text-neutral-500">Timeline contract v{contractVer || "?"}</p>
      <button
        type="button"
        onClick={() => setShowLicences(true)}
        className="mt-2 text-sm text-ink underline underline-offset-2"
      >
        Open-source licenses
      </button>
      {!serverIsFixed() && (
        <div className="mt-4 border-t border-neutral-800 pt-3">
          <button
            type="button"
            onClick={() => setShowServer((v) => !v)}
            className="flex w-full items-center justify-between text-xs text-neutral-500 hover:text-neutral-300"
          >
            <span>Server</span>
            <span className="truncate pl-2 text-neutral-600">
              {isApiBaseOverridden() ? apiBase() : "default"}
            </span>
          </button>
          {showServer && (
            <div className="mt-2">
              <input
                type="url"
                value={server}
                onChange={(e) => setServer(e.target.value)}
                spellCheck={false}
                placeholder="https://your-server.example.com"
                aria-label="Server address"
                className="w-full rounded-md border border-neutral-700 bg-neutral-950 px-3 py-2 text-sm text-neutral-100 outline-none focus:border-accent"
              />
              <div className="mt-2 flex gap-2">
                <button
                  type="button"
                  onClick={saveServer}
                  className="rounded-md border border-neutral-700 px-3 py-1.5 text-xs text-neutral-200 hover:border-neutral-500"
                >
                  Use this server
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setApiBase(null);
                    setServer(apiBase());
                    setServerNotice(`Back to the default server (${apiBase()}).`);
                  }}
                  className="rounded-md px-3 py-1.5 text-xs text-neutral-500 hover:text-neutral-300"
                >
                  Reset
                </button>
              </div>
              {serverError && <p className="mt-2 text-xs text-red-400">{serverError}</p>}
              {serverNotice && <p className="mt-2 text-xs text-emerald-400">{serverNotice}</p>}
              <p className="mt-2 text-xs text-neutral-600">
                Changing this signs you out — your login belongs to one server.
              </p>
            </div>
          )}
        </div>
      )}
      <div className="mt-4 flex justify-end">
        <Button variant="primary" onClick={onClose}>
          Close
        </Button>
      </div>
    </Overlay>
  );
}
