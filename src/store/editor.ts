// The manual-editing store. Holds the working timeline + view state (selection,
// playhead, zoom) and is the single observable the timeline UI and live preview
// render from. It subscribes to the timeline change bus, so writes from EITHER
// the user (manual ops) or the AI (client tools run in this same webview) flow
// back in and update the UI instantly. Edits and undo/redo route through the
// shared engine, so manual + AI edits share one validated history.
import { useStore, type StateCreator } from "zustand";
import { createStore, type StoreApi } from "zustand/vanilla";

import { onTimelineChange } from "../timeline/bus";
import { previewAudio } from "../preview/audioEngine";
import { clearSourceUrlCache } from "../preview/resolve";
import {
  closeProjectSession,
  doRedo,
  doUndo,
  ensureStarterTimeline,
  loadTimeline,
} from "../timeline/engine";
import { whenProjectIdle } from "../tools/coordinator";
import { canvasFps, frameAtSeconds } from "../timeline/frames";
import { gapAt } from "../timeline/gaps";
import { linkGroupIds as linkGroupIdsOf } from "../timeline/helpers";
import type { Clip, Timeline } from "../timeline/model";
import type { CommandRunner } from "../tools/command";
import { setEditorContextSnapshot } from "../tools/editorContext";
import { projectDirFor } from "../tools/dataRoot";
import { INTERNAL_DIR, ProjectStoreAccess, setAsideCopies, type LibraryClip } from "../tools/store";
import { libraryCatalogPath } from "../tools/libraryCatalog";
import {
  LibraryFollower,
  libraryRowsChanged,
  notifyLibraryChanged,
} from "../tools/libraryAnnounce";
import { useProjectNotice } from "./projectNotice";
import { IndexCoordinator } from "./indexCoordinator";
import { countHandEdits, makeEditorCommands } from "./editorCommands";

export type ProjectStoreFactory = (
  projectDir: string,
) => ProjectStoreAccess | Promise<ProjectStoreAccess>;

// Default: an fs-backed store on the Tauri filesystem. Dynamically imported so
// the browser bundle / unit tests never load the Tauri plugins; tests inject a
// mock via setProjectStoreFactory.
let makeProjectStore: ProjectStoreFactory = async (dir) => {
  const { TauriFs } = await import("../tools/tauri");
  return new ProjectStoreAccess(dir, new TauriFs());
};

/** DI hook (tests / future web adapter): override how the fs-backed store is built. */
export function setProjectStoreFactory(fn: ProjectStoreFactory): void {
  makeProjectStore = fn;
}

/** Build an fs-backed store for a project dir using the active factory. Exposed
 *  so session/transcript reads can construct a store WITHOUT waiting for the
 *  editor to finish loading — otherwise the read races the editor, gets no store,
 *  and falls back to the (now stateless) server, losing chat history on reopen. */
export function createProjectStore(dir: string): ProjectStoreAccess | Promise<ProjectStoreAccess> {
  return makeProjectStore(dir);
}

// add_clips needs a REAL runner to probe media (duration + audio stream). Lazy +
// injectable so tests supply a fake and non-add ops never load the Tauri shell.
let makeRunner: () => CommandRunner | Promise<CommandRunner> = async () => {
  const { TauriCommandRunner } = await import("../tools/tauri");
  return new TauriCommandRunner();
};
/** DI hook (tests): override how the command runner is built. */
export function setRunnerFactory(fn: () => CommandRunner | Promise<CommandRunner>): void {
  makeRunner = fn;
}

// Background preview proxy + transcript indexing is owned by IndexCoordinator (per project).

const MIN_ZOOM = 4; // px per second
const MAX_ZOOM = 400;
const DEFAULT_ZOOM = 40;

/** A copied clip plus where it came from (to paste back onto a matching track). */
export interface ClipboardEntry {
  clip: Clip;
  trackId: string;
  trackKind: string;
}

export interface EditorState {
  projectId: string | null;
  store: ProjectStoreAccess | null;
  timeline: Timeline | null;
  selection: string | null; // primary/anchor selected clip id (single-clip ops)
  selectedIds: string[]; // every selected clip id (multi-select)
  /** The empty space the user clicked, as a POINT — resolved to a span through `gapAt` at every
   *  use, so an edit that shifts the frames cannot leave it pointing at material. Mutually
   *  exclusive with a clip selection: Delete must have exactly one target. */
  selectedGap: { trackId: string; atFrame: number } | null;
  /** Library assets open as tabs beside the live preview, in strip order. `transient` marks
   *  the one single-click slot the next single click reuses, so browsing the library cannot
   *  fill the strip with tabs nobody asked to keep. */
  mediaTabs: { ref: string; transient: boolean }[];
  /** Which preview tab is showing: a library ref, or null for the pinned live preview. */
  activeMediaTab: string | null;
  selectedRange: { startFrame: number; endFrame: number } | null; // ruler in/out selection (half-open frames)
  playhead: number; // seconds
  zoom: number; // pixels per second
  trackScale: { video: number; audio: number }; // per-kind vertical (row-height) zoom
  loading: boolean;
  error: string | null;
  gestureActive: boolean;
  importing: boolean;
  /** True when the in-memory timeline has un-persisted edits (async autosave pending) or the last
   *  autosave failed — surfaced as an "Unsaved" indicator. Cleared once a save completes. */
  dirty: boolean;
  clipboard: ClipboardEntry | null;
  /** Library id -> human file name, for clip labels. A clip stores its media as a
   *  bare library id, which is not readable, so the UI resolves the name from the
   *  catalog (falling back to the ref itself for legacy path-shaped refs). */
  mediaNames: Record<string, string>;
  /** media id -> "generating" | "failed" for library rows that are not ready. Absent = ready. */
  mediaStatus: Record<string, string>;
  /** Library ids whose REFERENCED source file is gone. Referenced media lives outside the
   *  project, so the user can move or delete it at any time and nothing here would know.
   *  One place computes it so the library, the timeline and the stage cannot disagree about
   *  which clips are offline. */
  mediaOffline: string[];
  /** Re-read the catalog (names + status). Called when a background job settles. */
  refreshMedia: () => void;
  _unsub: (() => void) | null;
  _pending: Timeline | null; // a bus update deferred until a gesture ends
  _index: IndexCoordinator | null; // per-project background proxy + transcript indexer

  /** Result: "loaded" (committed this project's store), "superseded" (a newer
   *  load took over -> leave the winner's state), or "failed" (build error). The
   *  caller (Shell) reveals the workspace only on "loaded" (Q2). */
  load: (projectId: string) => Promise<"loaded" | "superseded" | "failed">;
  reload: () => Promise<void>;
  select: (clipId: string | null, opts?: { additive?: boolean }) => void;
  selectAll: () => void;
  /** Replace the selection with `ids` (link groups expanded) in ONE update — a marquee
   *  would otherwise fire a store write per clip it swept over. */
  selectMany: (ids: readonly string[]) => void;
  /** Premiere's A / Shift+A: the selected clip and everything at or after it. */
  selectForward: (scope: "track" | "all") => void;
  /** Select the empty space at `frame` on `trackId`, if there is any there. Clears the clip
   *  selection; a frame that is not in a gap clears the gap selection instead. */
  selectGap: (trackId: string, frame: number) => void;
  /** Close the selected gap: ripple the track from the gap's start to its end. */
  rippleDeleteGap: () => Promise<void>;
  /** Show `ref` in the preview. Without `pin` it takes the transient slot. */
  openMediaTab: (ref: string, opts?: { pin?: boolean }) => void;
  closeMediaTab: (ref: string) => void;
  /** null selects the live preview tab. A ref not in the strip is ignored. */
  setActiveMediaTab: (ref: string | null) => void;
  setSelectedRange: (range: { startFrame: number; endFrame: number } | null) => void;
  setPlayhead: (seconds: number) => void;
  setZoom: (pxPerSec: number) => void;
  setTrackScale: (kind: "video" | "audio", factor: number) => void;
  beginGesture: () => void;
  endGesture: () => void;
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  moveClip: (
    clipId: string,
    opts: {
      toTimelineIn?: number;
      toTrack?: string;
      /** Alt+drag: leave the original and place a COPY at the target. */
      duplicate?: boolean;
      /** Alt: act on this clip alone, leaving its link partner where it is. */
      ignoreLinks?: boolean;
    },
  ) => Promise<void>;
  trimClip: (
    clipId: string,
    edges: { source_in?: number; source_out?: number; timeline_in?: number; timeline_out?: number },
  ) => Promise<void>;
  /** Shift the selection by whole frames, stopping at frame 0 (Alt+arrow). */
  nudgeClips: (ids: string[], delta: number) => Promise<void>;
  /** Drag of a multi-clip selection: one delta, one undo entry, refused rather than overwriting. */
  moveSelectionBy: (ids: string[], delta: number) => Promise<void>;
  /** Enable/disable clips (Shift+E): they keep their place but neither draw nor sound. */
  setClipEnabled: (ids: string[], enabled: boolean) => Promise<void>;
  /** Trim one edge to the playhead (Q / W); refused when the playhead is outside the clip. */
  trimToPlayhead: (clipId: string, edge: "head" | "tail") => Promise<void>;
  /** Trim an edge AND close the gap, so everything after it follows (Shift+drag). */
  rippleTrim: (clipId: string, edge: "head" | "tail", toFrame: number) => Promise<void>;
  /** Move the cut shared by two abutting clips; `leftClipId` is the OUTGOING one (Ctrl+drag). */
  rollEdit: (leftClipId: string, toFrame: number) => Promise<void>;
  /** Move the source window under a fixed footprint (Alt+drag the body). */
  slipClip: (clipId: string, delta: number) => Promise<void>;
  /** Move a clip between its neighbours, which absorb it (Ctrl+Alt+drag the body). */
  slideClip: (clipId: string, delta: number) => Promise<void>;
  /** Real length of the clip's source in project frames; null when unbounded (a still)
   *  or unprobeable. Lets a drag stop at the end of the footage instead of promising a
   *  length the commit will then clamp away. */
  clipSourceFrames: (clipId: string) => Promise<number | null>;
  splitClip: (clipId: string, atFrame: number) => Promise<void>;
  deleteClips: (ids: string[]) => Promise<void>;
  rippleDeleteClip: (clipId: string) => Promise<void>;
  duplicateClip: (clipId: string) => Promise<void>;
  linkClips: (ids: string[]) => Promise<void>;
  unlinkClips: (ids: string[]) => Promise<void>;
  copyClip: (clipId: string) => void;
  pasteClip: (atFrame?: number) => Promise<void>;
  setClipProperties: (clipId: string, properties: Record<string, unknown>) => Promise<void>;
  /** Add or move ONE keyframe on any animatable property — the single door for the Inspector's
   *  stopwatch, the keyframe lane, and the volume rubber band on the clip, so the three can never
   *  disagree about clamping or about what a move does. `at`/`fromT` are CLIP-RELATIVE frames;
   *  `fromT` is the key being dragged, so a move replaces rather than accumulates. */
  setKeyframe: (
    clipId: string,
    path: string,
    at: number,
    value: number,
    opts?: { fromT?: number; ease?: string },
  ) => Promise<void>;
  setTransition: (
    clipId: string,
    transition: { kind: string; duration: number; expr?: string } | null,
  ) => Promise<void>;
  setCanvas: (patch: { width?: number; height?: number; fps?: number }) => Promise<void>;
  addClip: (source: string, trackId: string | undefined, atFrame: number) => Promise<void>;
  /** Place several sources end to end as ONE undoable intent (a multi-file drop). */
  addClips: (sources: string[], trackId: string | undefined, atFrame: number) => Promise<void>;
  /** Generate a poster + (when the codec isn't web-decodable) an H.264 preview proxy. */
  processImport: (relSource: string) => Promise<void>;
  addTrack: (kind: "video" | "audio" | "text") => Promise<void>;
  removeTrack: (trackId: string) => Promise<void>;
  setTrack: (
    trackId: string,
    patch: {
      mute?: boolean;
      hidden?: boolean;
      sync_locked?: boolean;
      locked?: boolean;
      solo?: boolean;
      z?: number;
    },
  ) => Promise<void>;
  /** Patch SEVERAL tracks as ONE undoable action — a restack that touches N tracks must
   *  not cost N presses of Ctrl+Z. */
  setTracks: (
    patches: Array<{
      trackId: string;
      mute?: boolean;
      hidden?: boolean;
      sync_locked?: boolean;
      locked?: boolean;
      solo?: boolean;
      z?: number;
    }>,
  ) => Promise<void>;
  dispose: () => void;
}

/** Every clip-selection producer returns through here. A clip selection and a gap selection are
 *  mutually exclusive — Delete must have exactly one target — and this is the one place that
 *  rule lives. A new selection setter that skips it is a bug; the gap block in `editor.test.ts`
 *  pins the four producers that exist today. */
function clipSel<T extends object>(patch: T): T & { selectedGap: null } {
  return { ...patch, selectedGap: null };
}

/** A new project already HAS tracks, so "has a timeline" is not "has something to show". */
function hasClips(timeline: Timeline | null): boolean {
  return !!timeline?.tracks?.some((t) => (t.clips?.length ?? 0) > 0);
}

/** All clip ids sharing `clipId`'s link group (incl. itself); a lone clip -> [clipId].
 *  Click-selection expands to the whole group so linked A/V clips select together. */
function linkGroupIds(timeline: Timeline | null, clipId: string): string[] {
  return linkGroupIdsOf(timeline, clipId);
}

/** What {@link followMedia} follows a library with: its follower, and the linked rows it shows, by
 *  id, which the check on linked files asks about ({@link watchLinkedFiles}). */
interface MediaFollow {
  follower: LibraryFollower;
  linked: () => LibraryClip[];
}

/** The library as the editor shows it: each clip's human name (so a clip whose media_ref is a bare
 *  id shows "interview.mov"), the clips still generating or failed, and the linked clips whose file
 *  is gone, by the store's offline rule. The offline list rides the names' pass because it needs the
 *  same catalog rows, and two passes are two answers that can disagree.
 *
 *  Read whole when the library changed in a way only a re-read can say, else added to from the rows
 *  the library gained (tools/libraryAnnounce.ts): re-read whole on every film of a folder link, it
 *  read 1 + 2 + ... + N rows over the folder (review-230 of backlog#740). A row is added by its key:
 *  a map is copied only when a row changes what it holds, and a name nothing on screen shows yet is
 *  added to the names in place, since only a ref on screen is ever looked up there; copying every
 *  name for each film was the same 1 + 2 + ... + N again (review-230 r2, R2-1). One read at a time,
 *  so an older read never lands over a newer one, and `live` guards each commit, so a read that a
 *  newer load superseded lands nowhere. A read that fails leaves what is shown and is made again
 *  (tools/libraryAnnounce.ts); labels fall back to the raw ref meanwhile. `after` runs each time the
 *  offline list was brought up to date. */
function followMedia(
  store: ProjectStoreAccess,
  live: () => boolean,
  get: () => EditorState,
  set: (partial: Partial<EditorState>) => void,
  after: () => void = () => {},
): MediaFollow {
  const nameOf = (c: LibraryClip): string =>
    String(c.filename ?? "").trim() ||
    String(c.path ?? "")
      .split(/[\\/]/)
      .pop() ||
    "";
  const statusOf = (c: LibraryClip): string => {
    const st = typeof c.status === "string" ? c.status : "";
    return st === "generating" || st === "failed" ? st : "";
  };
  /** The linked rows shown, by id, and the ids shown offline: what this follower last published. */
  let linked = new Map<string, LibraryClip>();
  let offlineShown = new Set<string>();
  const follower = new LibraryFollower({
    live,
    full: async () => {
      const clips = await store.readClips();
      // Every linked file in one check (backlog#740).
      const gone = await store.offlineIds(clips);
      if (!live()) return;
      const names: Record<string, string> = {};
      const status: Record<string, string> = {};
      const offline = new Set<string>();
      const nextLinked = new Map<string, LibraryClip>();
      for (const c of clips) {
        const id = String(c?.id ?? "");
        if (!id) continue;
        const name = nameOf(c);
        if (name) names[id] = name;
        else delete names[id];
        const st = statusOf(c);
        if (st) status[id] = st;
        else delete status[id];
        if (gone.has(c.id)) offline.add(id);
        else offline.delete(id);
        if (c.external) nextLinked.set(id, c);
        else nextLinked.delete(id);
      }
      linked = nextLinked;
      offlineShown = offline;
      set({ mediaNames: names, mediaStatus: status, mediaOffline: [...offline] });
      after();
    },
    rows: async (rows) => {
      const gone = await store.offlineIds(rows);
      if (!live()) return;
      const s = get();
      // Names of rows nothing on screen shows go into the names shown, in place (see above).
      const inPlace = !namesShown(rows, s);
      let names: Record<string, string> | null = null;
      let status: Record<string, string> | null = null;
      let offline: Set<string> | null = null;
      for (const c of rows) {
        const id = String(c?.id ?? "");
        if (!id) continue;
        const name = nameOf(c);
        const namesNow = names ?? s.mediaNames;
        if (name ? namesNow[id] !== name : id in namesNow) {
          if (!names && !inPlace) names = { ...s.mediaNames };
          const into = names ?? s.mediaNames;
          if (name) into[id] = name;
          else delete into[id];
        }
        const st = statusOf(c);
        if ((status ?? s.mediaStatus)[id] !== (st || undefined)) {
          status ??= { ...s.mediaStatus };
          if (st) status[id] = st;
          else delete status[id];
        }
        const isGone = gone.has(c.id);
        if ((offline ?? offlineShown).has(id) !== isGone) {
          offline ??= new Set(offlineShown);
          if (isGone) offline.add(id);
          else offline.delete(id);
        }
        if (c.external) linked.set(id, c);
        else linked.delete(id);
      }
      const patch: Partial<EditorState> = {};
      if (names) patch.mediaNames = names;
      if (status) patch.mediaStatus = status;
      if (offline) {
        offlineShown = offline;
        patch.mediaOffline = [...offline];
      }
      if (names || status || offline) set(patch);
      if (offline) after();
    },
  });
  return { follower, linked: () => [...linked.values()] };
}

/** How often an open project asks whether its linked files are still where they were, while it is
 *  on screen. A file that went or came back without a change to its row was noticed by the next
 *  whole re-read of the library, and once an import stopped re-reading the library, by nothing
 *  (review-230 r2, R2-4). */
export const LINKED_CHECK_EVERY_MS = 60_000;

/** Ask whether `linked` files are where they were: when the window gets the focus, when it is shown
 *  again, and every {@link LINKED_CHECK_EVERY_MS} while it is shown; one check at a time, a check
 *  asked for meanwhile running once after it. Every file found is handed to `back`, the indexer's
 *  retry, whether or not its badge changed: work that found its file gone may be waiting for it
 *  (review-230 r3, finding 2). Only while the library still links it there, though: a film removed
 *  or relinked while the check ran is not handed back (review-230 r4, finding 4). When a file went
 *  or came back, the library is announced as changed, so every view reads it again and the indexer
 *  sweeps. Returns the stop. */
function watchLinkedFiles(
  store: ProjectStoreAccess,
  linked: () => LibraryClip[],
  shown: () => readonly string[],
  live: () => boolean,
  back: (rows: readonly LibraryClip[]) => void,
): () => void {
  let checking = false;
  let again = false;
  let stopped = false;
  const check = async (): Promise<void> => {
    if (stopped || !live()) return;
    if (checking) {
      again = true;
      return;
    }
    checking = true;
    try {
      do {
        again = false;
        const rows = linked();
        if (rows.length === 0) continue;
        const gone = await store.offlineIds(rows);
        if (stopped || !live()) return;
        const still = new Map(linked().map((c) => [String(c.id), c.path]));
        back(rows.filter((c) => !gone.has(c.id) && still.get(String(c.id)) === c.path));
        // Compared over the rows asked about: one the library gained meanwhile is not news.
        const asked = new Set(rows.map((c) => String(c.id)));
        const was = new Set(shown().filter((id) => asked.has(id)));
        if (gone.size !== was.size || [...gone].some((id) => !was.has(id))) {
          notifyLibraryChanged();
          return;
        }
      } while (again && !stopped);
    } catch {
      /* asked again on the next focus or tick */
    } finally {
      checking = false;
    }
  };
  const hidden = (): boolean => typeof document !== "undefined" && document.hidden === true;
  const onFocus = (): void => void check();
  const onVisible = (): void => {
    if (!hidden()) void check();
  };
  const tick = setInterval(() => {
    if (!hidden()) void check();
  }, LINKED_CHECK_EVERY_MS);
  try {
    window.addEventListener("focus", onFocus);
    document.addEventListener("visibilitychange", onVisible);
  } catch {
    /* non-DOM env (tests) */
  }
  return () => {
    stopped = true;
    clearInterval(tick);
    try {
      window.removeEventListener("focus", onFocus);
      document.removeEventListener("visibilitychange", onVisible);
    } catch {
      /* non-DOM */
    }
  };
}

/** Whether the timeline or a media tab names one of `rows` by any form a ref resolves by (its id, a
 *  file name or alias, its stored path's name or that name's stem; tools/store.ts rowFor): only such
 *  a ref can have been resolved, and remembered as missing, before the row came. */
function namesShown(rows: readonly LibraryClip[], s: EditorState): boolean {
  const base = (p: string): string => p.split(/[\\/]/).pop() ?? p;
  const stem = (b: string): string => b.replace(/\.[^./\\]+$/, "");
  const shown = new Set<string>();
  const show = (ref: unknown): void => {
    if (typeof ref !== "string" || !ref) return;
    shown.add(ref);
    shown.add(base(ref));
    shown.add(stem(base(ref)));
  };
  for (const t of s.timeline?.tracks ?? []) for (const c of t.clips ?? []) show(c.media_ref);
  for (const t of s.mediaTabs) show(t.ref);
  if (shown.size === 0) return false;
  return rows.some((r) => {
    const b = base(String(r.path ?? ""));
    return [r.id, r.filename, ...(r.aliases ?? []), b, stem(b)].some(
      (v) => typeof v === "string" && v !== "" && shown.has(v),
    );
  });
}
const offlineNotice = (n: number): string =>
  `${n} media ${n === 1 ? "file is" : "files are"} offline — the source moved or was deleted. Relink from the library panel.`;

/** What the person is told while the project's damaged library file is kept aside (`copy` is its
 *  name in the project's internals folder): the library opened without what it listed, and no
 *  media file is cleaned up meanwhile (tools/mediaGc.ts). art-daddy/backlog#95. */
export const damagedLibraryNotice = (copy: string): string =>
  `This project's library file was damaged, so media it listed may be missing from the library. The damaged file is kept as ${INTERNAL_DIR}/${copy}, and your media files stay on disk.`;

/** The newest damaged copy of the project's library file kept aside, or null. The catalog is read
 *  first, the way every reader reads it, so a damaged one is set aside by this open and the person
 *  is told now rather than on the next open. */
async function keptAsideLibrary(store: ProjectStoreAccess): Promise<string | null> {
  try {
    const catalog = libraryCatalogPath(store);
    await store.readJson<unknown>(catalog, null);
    return (await setAsideCopies(store, catalog)).pop() ?? null;
  } catch {
    return null; // the folder cannot be listed: the cleanup keeps everything anyway
  }
}

// The store body, extracted so it can be instantiated per project (getEditorStore
// registry below) as well as via the current singleton. zustand binds set/get to
// EACH instance, so an op bound to project A's store can never mutate project B's.
const editorCreator: StateCreator<EditorState> = (set, get) => {
  // Per-instance load counter: each project's store owns its own, so a slower load for
  // THIS store (an A->B->A re-activation of the same id) detects a newer load/dispose
  // superseded it, while NEVER superseding a DIFFERENT project's instance (registry
  // below). A bare projectId check can't tell two activations of one id apart (R6-3).
  let loadSeq = 0;
  /** The current load's library follower and the store it reads (followMedia above). */
  let media: { store: ProjectStoreAccess; follow: MediaFollow } | null = null;
  return {
    projectId: null,
    store: null,
    timeline: null,
    selection: null,
    selectedIds: [],
    selectedGap: null,
    mediaTabs: [],
    activeMediaTab: null,
    selectedRange: null,
    playhead: 0,
    zoom: DEFAULT_ZOOM,
    trackScale: { video: 1, audio: 1 },
    loading: false,
    error: null,
    gestureActive: false,
    importing: false,
    dirty: false,
    clipboard: null,
    mediaNames: {},
    mediaStatus: {},
    mediaOffline: [],
    refreshMedia: () => {
      const store = get().store;
      if (!store) return;
      if (media?.store === store) void media.follow.follower.full();
      else {
        // A store no load follows (yet): read it once, and follow it no further.
        const once = followMedia(store, () => get().store === store, get, set).follower;
        void once.full().finally(() => once.stop());
      }
      // Media that just landed was skipped by every earlier sweep (it had no file), so this is
      // its first chance at a proxy.
      void get()._index?.sweep(get().timeline, get().playhead);
    },
    _unsub: null,
    _pending: null,
    _index: null,

    load: async (projectId) => {
      const seq = ++loadSeq; // this activation's generation (see loadSeq above)
      media = null;
      get()._unsub?.();
      get()._index?.dispose();
      // Clear store + timeline at the START (not only at the commit below): projectId
      // flips to the new project synchronously here while the store/timeline build
      // async, and desktopStore()/consumers key off (projectId === id && store). Leaving
      // the OLD store mounted in that window let a still-mounted FileTree import into the
      // PREVIOUS project (Q1). Nulling them makes
      // desktopStore() return null until the new store commits, so a stray import
      // no-ops / takes the server path instead of hitting the wrong project's store.
      set({
        projectId,
        store: null,
        timeline: null,
        loading: true,
        error: null,
        selection: null,
        selectedIds: [],
        selectedGap: null,
        // Tabs address media through THIS project's store, so they cannot outlive it.
        mediaTabs: [],
        activeMediaTab: null,
        selectedRange: null,
        playhead: 0,
        dirty: false,
        mediaNames: {},
        mediaStatus: {},
        mediaOffline: [],
        _unsub: null,
        _pending: null,
        _index: null,
      });
      try {
        const dir = await projectDirFor(projectId);
        // Open-awaits-close: if THIS project is mid-close, wait for its in-flight commits to drain
        // before reading/seeding, so a reopen never races the old session's still-committing edit
        // (whose starter seed would otherwise clobber it — data loss #1). A supersession during the
        // wait is caught by the final commit check below (which tears down what we built).
        await whenProjectIdle(dir);
        const store = await makeProjectStore(dir);
        // Do NOT swallow a load failure into an empty timeline: ensureStarterTimeline
        // seeds a starter ONLY when no file exists (a fresh project) and otherwise
        // THROWS on a malformed/unreadable existing file ("refusing to overwrite it").
        // Catching that here revealed a null workspace as success and let the agent
        // save over a recoverable file -- let it reach the outer catch -> "failed" (R6-4).
        // canWrite gates the seed write on THIS activation still being current (R7-2).
        const timeline = await ensureStarterTimeline(store, { canWrite: () => loadSeq === seq });
        const index = new IndexCoordinator(
          store,
          () => makeRunner(),
          () => {
            const cur = get().timeline;
            if (cur) set({ timeline: { ...cur } });
          },
          (v) => set({ importing: v }),
        );
        // React to every subsequent write (manual OR AI) to this project's timeline.
        const unsub = onTimelineChange((tl, change) => {
          if (get().projectId !== projectId) return; // stale subscription
          if (change.projectDir && change.projectDir !== dir) return; // another project's write
          // A persistence-only signal (autosave completed/failed): update the Unsaved flag only.
          if (change.source === "saved" || change.source === "save-failed") {
            set({ dirty: change.dirty ?? false });
            return;
          }
          void index.sweep(tl, get().playhead); // agent/manual added or moved media -> preview proxy
          const dirty = change.dirty ?? false;
          // A source-monitor tab covers the stage. An empty project has nothing to composite, so
          // people park on a library clip to see anything at all — and then the first edit lands
          // BEHIND that tab. One user watched his source footage while the agent built a 9:16
          // short, reported "the timeline does not show the final video", and exported a file
          // that was correct all along. The stage must never hide a timeline's first content.
          if (!hasClips(get().timeline) && hasClips(tl)) set({ activeMediaTab: null });
          if (get().gestureActive) {
            set({ _pending: tl, dirty }); // don't clobber an in-progress drag
            return;
          }
          set({ timeline: tl, dirty });
        });
        // Media imported WITHOUT touching the timeline (file menu / FileTree / chat
        // attach / paste) fires "artdaddy:files-changed"; re-sweep so the new library
        // asset gets its proxy right away instead of on the next reload.
        let offlineNoticeShown: string | null = null;
        const follow = followMedia(
          store,
          () => loadSeq === seq,
          get,
          set,
          () => {
            // The open-time notice must stay true after a relink; one that replaced it is not ours.
            const notice = useProjectNotice.getState();
            if (offlineNoticeShown === null || notice.message !== offlineNoticeShown) return;
            const n = get().mediaOffline.length;
            offlineNoticeShown = n > 0 ? offlineNotice(n) : null;
            if (offlineNoticeShown) notice.notify(offlineNoticeShown);
            else notice.clear();
          },
        );
        const { follower } = follow;
        const onFilesChanged = (e: Event) => {
          if (get().projectId !== projectId) return;
          // What the library gained, when that is all that changed: only those rows are read
          // (tools/libraryAnnounce.ts).
          const added = libraryRowsChanged(e, store.projectDir);
          if (added === null) {
            // A relink changes the file a ref names, and the preview memoised its URLs and audio
            // by ref (UJ-014): forget them, then hand it a new timeline object to resolve again.
            clearSourceUrlCache();
            previewAudio()?.forgetUnresolved();
            void index.sweep(get().timeline, get().playhead);
            void follower.full();
          } else {
            if (added.length === 0) return; // another project's library
            index.noteRows(added);
            void follower.add(added);
            // A new row changes what a ref resolves to only for a ref that names it.
            if (!namesShown(added, get())) return;
            clearSourceUrlCache();
            previewAudio()?.forgetUnresolved();
          }
          const cur = get().timeline;
          if (cur && !get().gestureActive) set({ timeline: { ...cur } });
        };
        try {
          window.addEventListener("artdaddy:files-changed", onFilesChanged);
        } catch {
          /* non-DOM env (tests) */
        }
        // A linked file that goes or comes back changes no row, so no announcement says it.
        const unwatch = watchLinkedFiles(
          store,
          follow.linked,
          () => get().mediaOffline,
          () => loadSeq === seq,
          (rows) => index.filesBack(rows),
        );
        const unsubAll = () => {
          unsub();
          follower.stop();
          unwatch();
          try {
            window.removeEventListener("artdaddy:files-changed", onFilesChanged);
          } catch {
            /* non-DOM */
          }
        };
        // A slower load() for a DIFFERENT project must not win the commit race: while
        // we built this project's store/timeline off disk, a newer load() may have
        // taken over (projectId now points elsewhere). Committing here would bind the
        // CURRENT project's id to THIS stale project's store + timeline — every edit
        // and save would then land on the wrong project. Tear down what we built and
        // bail so the winning load owns the state (same currency check as the
        // timeline subscription above, applied to the final commit). We compare the
        // monotonic generation, not just the id, so this ALSO catches an A->B->A
        // re-activation where a bare id check couldn't tell the stale load apart (R6-3).
        if (loadSeq !== seq) {
          unsubAll();
          index.dispose();
          return "superseded";
        }
        set({ store, timeline, loading: false, _unsub: unsubAll, _index: index });
        media = { store, follow };
        if (timeline) void index.sweep(timeline, get().playhead);
        // Say it ONCE, on open. Referenced media can walk away between sessions with nothing
        // to notice: the library panel does show it, but only to someone who thinks to look
        // there, and a user who does not hits a clip that plays as black and reads it as the
        // app losing their work. A damaged library file comes first: it is why media is missing,
        // and it is said on every open while its copy is kept aside.
        void follower.full().then(async () => {
          if (loadSeq !== seq) return;
          const damaged = await keptAsideLibrary(store);
          if (loadSeq !== seq) return;
          const offline = get().mediaOffline.length;
          if (damaged) useProjectNotice.getState().notify(damagedLibraryNotice(damaged));
          else if (offline > 0) {
            offlineNoticeShown = offlineNotice(offline);
            useProjectNotice.getState().notify(offlineNoticeShown);
          }
        });
        return "loaded";
      } catch (e) {
        // A stale load's failure must not write its error onto the project that
        // superseded it either (same generation check as the commit above).
        if (loadSeq !== seq) return "superseded";
        set({ error: String(e), loading: false });
        return "failed";
      }
    },

    reload: async () => {
      const { store } = get();
      if (!store) return;
      const seq = loadSeq; // pin THIS activation; a switch/dispose retires this reload
      try {
        const timeline = await loadTimeline(store);
        if (loadSeq !== seq) return; // a newer load()/dispose() took over -> don't install onto its store (R7-2)
        set({ timeline });
        void get()._index?.sweep(timeline, get().playhead);
      } catch (e) {
        if (loadSeq !== seq) return;
        set({ error: String(e) });
      }
    },

    select: (clipId, opts) =>
      set((s) => {
        if (clipId === null) return clipSel({ selection: null, selectedIds: [] });
        const group = linkGroupIds(s.timeline, clipId); // linked clips select as a unit
        if (opts?.additive) {
          const has = s.selectedIds.includes(clipId);
          const ids = has
            ? s.selectedIds.filter((i) => !group.includes(i))
            : [...s.selectedIds, ...group.filter((i) => !s.selectedIds.includes(i))];
          return clipSel({
            selectedIds: ids,
            selection: has ? (ids[ids.length - 1] ?? null) : clipId,
          });
        }
        return clipSel({ selection: clipId, selectedIds: group });
      }),
    selectAll: () =>
      set((s) => {
        const ids: string[] = [];
        for (const t of s.timeline?.tracks ?? [])
          for (const c of t.clips ?? []) if (c.id) ids.push(String(c.id));
        return clipSel({ selectedIds: ids, selection: ids.length ? ids[ids.length - 1] : null });
      }),
    selectMany: (ids) =>
      set((s) => {
        const out: string[] = [];
        for (const id of ids)
          for (const g of linkGroupIds(s.timeline, id)) if (!out.includes(g)) out.push(g);
        return clipSel({ selectedIds: out, selection: out.length ? out[out.length - 1] : null });
      }),
    selectForward: (scope) =>
      set((s) => {
        const anchor = s.selection;
        if (!anchor) return {};
        let from = -1;
        let onTrack: string | null = null;
        for (const t of s.timeline?.tracks ?? [])
          for (const c of t.clips ?? [])
            if (String(c.id) === anchor) {
              from = Number(c.timeline_in) || 0;
              onTrack = String(t.id);
            }
        if (onTrack === null) return {};
        const out: string[] = [];
        for (const t of s.timeline?.tracks ?? []) {
          if (scope === "track" && String(t.id) !== onTrack) continue;
          for (const c of t.clips ?? [])
            if (c.id && (Number(c.timeline_in) || 0) >= from) out.push(String(c.id));
        }
        return clipSel({ selectedIds: out, selection: out.length ? out[out.length - 1] : anchor });
      }),
    selectGap: (trackId, frame) =>
      set((s) => {
        const g = gapAt(s.timeline, trackId, frame);
        // Off a gap this is just "you clicked empty lane": deselect everything, which is what
        // the plain-click-clears-the-selection rule already required of this path.
        if (!g) return clipSel({ selection: null, selectedIds: [] });
        return { selectedGap: { trackId, atFrame: frame }, selection: null, selectedIds: [] };
      }),
    setPlayhead: (seconds) => {
      set({ playhead: Math.max(0, seconds) });
      // The copy of the clip the person has moved to is built before the ones still waiting (UJ-091); nothing happens when no copy waits.
      get()._index?.focus(get().timeline, seconds);
    },
    openMediaTab: (ref, opts) =>
      set((s) => {
        const pin = opts?.pin ?? false;
        const at = s.mediaTabs.findIndex((t) => t.ref === ref);
        if (at >= 0)
          return {
            activeMediaTab: ref,
            mediaTabs: pin
              ? s.mediaTabs.map((t, i) => (i === at ? { ref, transient: false } : t))
              : s.mediaTabs,
          };
        const slot = pin ? -1 : s.mediaTabs.findIndex((t) => t.transient);
        const tab = { ref, transient: !pin };
        return {
          activeMediaTab: ref,
          mediaTabs:
            slot >= 0 ? s.mediaTabs.map((t, i) => (i === slot ? tab : t)) : [...s.mediaTabs, tab],
        };
      }),
    closeMediaTab: (ref) =>
      set((s) => {
        const at = s.mediaTabs.findIndex((t) => t.ref === ref);
        if (at < 0) return {};
        const mediaTabs = s.mediaTabs.filter((t) => t.ref !== ref);
        if (s.activeMediaTab !== ref) return { mediaTabs };
        // Closing what you are looking at lands on the right neighbour, else the left,
        // else the live preview -- never on nothing.
        const next = mediaTabs[at] ?? mediaTabs[at - 1];
        return { mediaTabs, activeMediaTab: next?.ref ?? null };
      }),
    setActiveMediaTab: (ref) =>
      set((s) => (ref && !s.mediaTabs.some((t) => t.ref === ref) ? {} : { activeMediaTab: ref })),
    setSelectedRange: (range) =>
      set(() => {
        if (!range) return { selectedRange: null };
        const a = Math.max(0, Math.round(Math.min(range.startFrame, range.endFrame)));
        const b = Math.max(a, Math.round(Math.max(range.startFrame, range.endFrame)));
        return { selectedRange: b > a ? { startFrame: a, endFrame: b } : null };
      }),
    setZoom: (pxPerSec) => set({ zoom: Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, pxPerSec)) }),
    setTrackScale: (kind, factor) =>
      set((s) => ({ trackScale: { ...s.trackScale, [kind]: Math.min(3, Math.max(0.5, factor)) } })),

    beginGesture: () => set({ gestureActive: true }),
    endGesture: () => {
      const pending = get()._pending;
      set({ gestureActive: false, _pending: null, ...(pending ? { timeline: pending } : {}) });
    },

    // Undo/redo route through the shared engine; the resulting write emits on the
    // bus, so the subscriber above refreshes `timeline` — no manual reload needed.
    // Counted like every other action a person takes by hand (editorCommands.ts HAND_EDIT_KIND).
    ...countHandEdits(
      {
        undo: async () => {
          const { store } = get();
          if (store) await doUndo(store);
        },
        redo: async () => {
          const { store } = get();
          if (store) await doRedo(store);
        },
      },
      () => get().projectId ?? "",
    ),

    ...makeEditorCommands(get, set, () => makeRunner()),

    dispose: () => {
      loadSeq++; // retire any in-flight load()/reload() so it can't reinstall its store/index after teardown (R7-2)
      media = null;
      const prev = get().store;
      if (prev) void closeProjectSession(prev.projectDir); // end the editing session (bump the session gen + drop undo stacks synchronously; drain in the background) so a reopen starts fresh and no commit races the close (R11 f/u #10)
      get()._unsub?.();
      get()._index?.dispose();
      set({
        projectId: null,
        store: null,
        timeline: null,
        selection: null,
        selectedIds: [],
        selectedGap: null,
        selectedRange: null,
        playhead: 0,
        zoom: DEFAULT_ZOOM,
        loading: false,
        error: null,
        gestureActive: false,
        clipboard: null,
        _unsub: null,
        _pending: null,
        _index: null,
      });
    },
  };
};

// ---- Per-project instance registry (other NLEs's per-document model) ----------
// One editor store instance per open project, resolved by id -- mirrors the
// coordinator's projectSessions and the engine's editorHistory. An op that must
// target a SPECIFIC project (e.g. a chat undo spanning an await during which the
// user switches projects) resolves its instance here by the projectId captured at
// submission, so its set() lands on that project's store and can never corrupt
// whichever project happens to be active on completion.
const editorStores = new Map<string, StoreApi<EditorState>>();

/** Get (or lazily create) the editor store instance bound to `projectId`. */
export function getEditorStore(projectId: string): StoreApi<EditorState> {
  let s = editorStores.get(projectId);
  if (!s) {
    s = createStore<EditorState>(editorCreator);
    editorStores.set(projectId, s);
  }
  return s;
}

/** Drop a project's editor store instance (called when the project is closed). */
export function disposeEditorStore(projectId: string): void {
  const s = editorStores.get(projectId);
  if (!s) return;
  s.getState().dispose(); // ends the editing session (drain) + clears the instance
  editorStores.delete(projectId);
}

// ---- The active-project pointer ("frontmost document") ---------------------
// Holds ONLY the active project id, not a copy of its state. The UI resolves the
// ACTUAL instance from the registry (getEditorStore) and reads it directly, so there
// is no writable state mirror to drift. A tiny id store makes the resolution reactive:
// every consumer -- including always-mounted ones (menu bar, file tree) above the
// routed panes -- re-renders when the active project changes. With no project active
// (the no-project route, unit tests) reads fall back to a standalone empty store, so
// imperative callers keep the previous behavior.
const activeEditorId = createStore<{ id: string | null }>(() => ({ id: null }));
const defaultEditorStore = createStore<EditorState>(editorCreator);
let editorBridgeUnsub: (() => void) | null = null;

function activeEditorStore(): StoreApi<EditorState> {
  const id = activeEditorId.getState().id;
  return id ? getEditorStore(id) : defaultEditorStore;
}

// Bridge the live playhead + selection into the tool runtime so get_timeline can report
// where the user is looking (other NLEs' currentFrame). Re-pointed at the active instance
// on every switch (below), so it tracks the frontmost project without a state mirror.
function pushEditorSnapshot(s: EditorState): void {
  const fps = s.timeline ? canvasFps(s.timeline) : 30;
  setEditorContextSnapshot({
    playheadFrame: s.timeline ? frameAtSeconds(s.playhead, fps) : null,
    selectedClipIds: s.selectedIds,
    selectedRange: s.selectedRange,
    selectedGap: s.selectedGap,
  });
}

/** Point the UI + tool runtime at project `id`'s editor instance (or clear it). */
function setActiveEditor(id: string | null): void {
  // A project notice is about the project it was raised in (a file offline, the project open
  // elsewhere, an import that failed). Once that project is left it is not true of what is shown.
  if (activeEditorId.getState().id !== id) useProjectNotice.getState().clear();
  activeEditorId.setState({ id });
  editorBridgeUnsub?.();
  const store = id ? getEditorStore(id) : null;
  editorBridgeUnsub = store ? store.subscribe(pushEditorSnapshot) : null;
  pushEditorSnapshot((store ?? defaultEditorStore).getState());
}

function useEditorHook<T>(selector: (s: EditorState) => T): T {
  // Re-render when the active project changes (the id store) AND track its instance.
  const id = useStore(activeEditorId, (s) => s.id);
  return useStore(id ? getEditorStore(id) : defaultEditorStore, selector);
}
type EditorSetState = StoreApi<EditorState>["setState"];
/** The active-project editor view: `useEditor(sel)` subscribes reactively;
 *  `useEditor.getState()/.setState()` read/write the ACTUAL active instance (not a mirror), and
 *  `useEditor.subscribe()` hears every change of the instance active when it is called. */
export const useEditor = Object.assign(useEditorHook, {
  getState: (): EditorState => activeEditorStore().getState(),
  setState: ((...args: Parameters<EditorSetState>) =>
    (activeEditorStore().setState as (...a: Parameters<EditorSetState>) => void)(
      ...args,
    )) as EditorSetState,
  subscribe: (listener: (s: EditorState, prev: EditorState) => void): (() => void) =>
    activeEditorStore().subscribe(listener),
});

/** Make `projectId` the active project: point the view at its instance and load its
 *  timeline. Returns the load outcome (Shell reveals the panes on "loaded"). */
export function activateEditorProject(
  projectId: string,
): Promise<"loaded" | "superseded" | "failed"> {
  setActiveEditor(projectId);
  return getEditorStore(projectId).getState().load(projectId);
}

/** Leave `projectId`: clear the active-project pointer and dispose its instance so a
 *  reopen starts fresh (ends the editing session -> no commit races the close). */
export function deactivateEditorProject(projectId: string | null): void {
  setActiveEditor(null);
  if (projectId) disposeEditorStore(projectId);
}

export const _zoomBounds = { MIN_ZOOM, MAX_ZOOM, DEFAULT_ZOOM };
