// The editor's timeline-mutation commands, split out of the store shell so
// editor.ts owns view state + project lifecycle and this owns the edit surface.
// Every command is a thin, dependency-injected delegation to a tested timeline
// tool (get/set/getRunner are supplied by the store).
import {
  applyTransitionTool,
  duplicateClipsTool,
  linkClipsTool,
  pasteClipsTool,
  removeClipsTool,
  rippleDeleteTool,
  splitClipsTool,
  trimClipsTool,
  unlinkClipsTool,
} from "../timeline/edit";
import { findClip } from "../timeline/helpers";
import { lengthArgs, lengthSeconds } from "../media/pictureLength";
import { prepareCanvas } from "../timeline/canvasAuto";
import { openDocumentByDir } from "../project/openDocuments";
import { confirmCanvasChange } from "./canvasQuestionHost";
import { useCanvasSetting } from "./canvasSetting";
import { canvasFps, frameAtSeconds } from "../timeline/frames";
import { CLIP_GONE, deleteRefusal } from "./deleteRefusal";
import { useProjectNotice } from "./projectNotice";
import { readAnim, writeAnim } from "../timeline/animProps";
import { upsertKeyframe } from "../timeline/keyframe";
import { gapAt } from "../timeline/gaps";
import type { Clip, Timeline } from "../timeline/model";
import {
  addTrackTool,
  removeTracksTool,
  setCanvasTool,
  setTrackTool,
  setTracksTool,
} from "../timeline/ops";
import { placeEntries, resolveAddSpecs, wouldLand } from "../timeline/placement";
import {
  duplicateClipsToPositions,
  moveClips,
  nudgeClips,
  placeClips,
  rippleTrim,
  rollEdit,
  setClipEnabled,
  slideClip,
  slipClip,
  trimToPlayhead,
} from "../timeline/operations";
import { runGesture, loadTimeline } from "../timeline/engine";
import { setClipPropertiesTool } from "../timeline/props";
import { sourceLengths } from "../timeline/sourceLength";
import type { CommandRunner } from "../tools/command";
import type { ClientToolContext } from "../tools/context";
import type { ProjectStoreAccess } from "../tools/store";
import { recordEdit, type EditKind } from "../api/editorEvents";
import type { EditorState } from "./editor";

// Timeline edit tools only ever read ctx.store; this runner guards against an op
// unexpectedly reaching for a binary (none of the PLACEMENT/structure ops do).
const NO_RUNNER: CommandRunner = {
  run: () => Promise.reject(new Error("command runner is not available in the manual editor")),
};
function editCtx(store: ProjectStoreAccess): ClientToolContext {
  return { store, runner: NO_RUNNER };
}

/** How long each of `sources` lasts, in seconds: 0 for one without a length (a still) and one that cannot be read. At most four
 *  are read at once, and none any more once the call is off. */
async function readLengths(ctx: ClientToolContext, sources: readonly string[]): Promise<number[]> {
  const seconds = sources.map(() => 0);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (let i = next++; i < sources.length && !ctx.signal?.aborted; i = next++) {
      try {
        const abs = (await ctx.store.resolveRef(sources[i])) ?? sources[i];
        const r = await ctx.runner.run("ffprobe", lengthArgs(abs));
        if (r.code === 0) seconds[i] = lengthSeconds(abs, r.stdout ?? "");
      } catch {
        /* probe failure -> default */
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, sources.length) }, worker));
  return seconds;
}

/** A length of `seconds` in frames; stills / unprobeable default to 5s. */
function lengthFrames(seconds: number, fps: number): number {
  return seconds > 0 ? Math.max(1, Math.round(seconds * fps)) : Math.round(5 * fps);
}

/** Where a clip goes, in frames of the canvas as it is NOW. `atFrame` was counted by the caller in the frames of
 *  the canvas the person was looking at; if placing the clip changed the frame rate (the first video clip's, see
 *  timeline/canvasAuto.ts) the same moment in time is a different frame number. */
function placedFrame(atFrame: number, seen: Timeline, fpsNow: number): number {
  return Math.max(0, Math.round((atFrame * fpsNow) / canvasFps(seen)));
}

type EditorCommandKey =
  | "moveClip"
  | "trimClip"
  | "nudgeClips"
  | "moveSelectionBy"
  | "setClipEnabled"
  | "trimToPlayhead"
  | "rippleTrim"
  | "rollEdit"
  | "slipClip"
  | "slideClip"
  | "clipSourceFrames"
  | "splitClip"
  | "deleteClips"
  | "rippleDeleteClip"
  | "rippleDeleteGap"
  | "duplicateClip"
  | "linkClips"
  | "unlinkClips"
  | "copyClip"
  | "pasteClip"
  | "setClipProperties"
  | "setKeyframe"
  | "setTransition"
  | "setCanvas"
  | "addClip"
  | "addClips"
  | "processImport"
  | "addTrack"
  | "removeTrack"
  | "setTrack"
  | "setTracks";

/** Every action a person can take on the project by hand: the editor's commands, and Undo and Redo, which live in the store. */
export type HandActionKey = EditorCommandKey | "undo" | "redo";

type ArgsOf<K extends HandActionKey> = EditorState[K] extends (...args: infer A) => unknown
  ? A
  : never;
/** What taking an action counts as: one kind of action, a kind worked out from what it was given, or nothing (it does not
 *  change the project). Only the SHAPE of what was given is read (which property names), never what it holds. */
type CountsAs<K extends HandActionKey> = EditKind | null | ((...args: ArgsOf<K>) => EditKind);

const EFFECT_PROPERTIES = new Set(["color", "effects"]);
const TEXT_PROPERTIES = new Set(["text", "style"]);
/** What a change of a clip's properties is, from the property NAMES alone: its colour or look, its text or the style of it, or
 *  a plain setting. The values (what was typed, which colour) are never read. */
export function propertyEditKind(properties: Record<string, unknown> | null | undefined): EditKind {
  const names = Object.keys(properties ?? {});
  if (names.some((name) => EFFECT_PROPERTIES.has(name))) return "effect";
  if (names.some((name) => TEXT_PROPERTIES.has(name))) return "text";
  return "property";
}

/** THE list of the editor's actions and what each counts as (editorEvents.ts EDIT_KINDS). A test walks the real store and fails
 *  on any action that is neither here nor named as not an edit, so a new action cannot go uncounted without someone deciding
 *  that it should. `null` is a command that changes nothing in the project. */
export const HAND_EDIT_KIND: { [K in HandActionKey]: CountsAs<K> } = {
  moveClip: (_clipId, opts) => (opts?.duplicate ? "add" : "move"),
  trimClip: "trim",
  nudgeClips: "move",
  moveSelectionBy: "move",
  setClipEnabled: "property",
  trimToPlayhead: "trim",
  rippleTrim: "trim",
  rollEdit: "trim",
  slipClip: "trim",
  slideClip: "move",
  clipSourceFrames: null, // a read: how long a source is
  splitClip: "split",
  deleteClips: "delete",
  rippleDeleteClip: "delete",
  rippleDeleteGap: "delete",
  duplicateClip: "add",
  linkClips: "link",
  unlinkClips: "link",
  copyClip: null, // fills the clipboard, changes nothing in the project
  pasteClip: "add",
  setClipProperties: (_clipId, properties) => propertyEditKind(properties),
  setKeyframe: "keyframe",
  setTransition: "transition",
  setCanvas: "canvas",
  addClip: "add",
  addClips: "add",
  processImport: null, // indexing of a file that is already in the library, not an edit
  addTrack: "track",
  removeTrack: "track",
  setTrack: "track",
  setTracks: "track",
  undo: "undo",
  redo: "redo",
};

/** The actions, each counted as what it is when a person takes it. The count is made first and can never fail or slow the
 *  action: it only adds one to an in-memory window (api/editorEvents.ts), and an error in it is swallowed. What the action is
 *  given and what it returns pass through untouched. Counted when TAKEN, not when it lands: the UI calls these only on a real
 *  gesture (a drag that moved, a key pressed), so a refused edit still counts as one the person tried. */
export function countHandEdits<T extends object>(
  actions: T,
  projectId: () => string,
  record: (kind: EditKind, projectId: string) => void = recordEdit,
): T {
  const counted: Record<string, unknown> = { ...(actions as Record<string, unknown>) };
  for (const [key, action] of Object.entries(actions)) {
    const rule = (HAND_EDIT_KIND as Record<string, CountsAs<HandActionKey> | undefined>)[key];
    if (typeof action !== "function" || rule === null || rule === undefined) continue;
    counted[key] = (...args: unknown[]) => {
      try {
        // No project open means no edit was made: the UI can fire a gesture before a project finishes loading.
        const project = projectId();
        if (project)
          record(
            typeof rule === "function"
              ? (rule as (...given: unknown[]) => EditKind)(...args)
              : rule,
            project,
          );
      } catch {
        // Counting is a beacon, not a feature: it must never stop the edit it describes.
      }
      return (action as (...given: unknown[]) => unknown)(...args);
    };
  }
  return counted as T;
}

/** Build the editor's timeline-mutation commands bound to the store's get/set +
 *  the (lazy, injectable) command runner. */
export function makeEditorCommands(
  get: () => EditorState,
  set: (partial: Partial<EditorState>) => void,
  getRunner: () => CommandRunner | Promise<CommandRunner>,
): Pick<EditorState, EditorCommandKey> {
  /** Context for edits that CHANGE A CLIP'S LENGTH. Those bound the clip by its real
   *  media duration, which needs ffprobe — under NO_RUNNER the probe fails, the tool
   *  reads it as "unbounded", and a hand-drag stretches a video past its own footage. */
  const probeCtx = async (store: ProjectStoreAccess): Promise<ClientToolContext> => {
    try {
      return { store, runner: await getRunner() };
    } catch {
      return editCtx(store); // no Tauri (web) -> unbounded, same as an unprobeable file
    }
  };
  /** Say `message` in the project's notice bar, while that project is still the open one. */
  const tell = (store: ProjectStoreAccess, message: string): void => {
    if (get().store === store) useProjectNotice.getState().notify(message);
  };
  /** Settle the project's shape and rate before anything a person places on `trackId` is counted in frames: the first video clip may
   *  change them, and media that does not fit puts a question to the person, or is settled by their setting. What cannot land on that
   *  lane does none of it. All of it is one job of the open project, so closing the project takes the question away.
   *
   *  Gives the length of each source in seconds, read before the shape is settled: after it nothing is left to read, so what is placed
   *  lands on the project the shape was settled for. Null when the project closed meanwhile: nothing is placed on it then. */
  const settleCanvas = async (
    ctx: ClientToolContext,
    sources: readonly string[],
    trackId: string | undefined,
  ): Promise<number[] | null> => {
    const doc = openDocumentByDir(ctx.store.projectDir);
    // Without an open project there is nobody to ask, and one that was closed takes no edit any more: the clip is refused as well.
    if (!doc) return readLengths(ctx, sources);
    const settle = async (closed: AbortSignal): Promise<number[] | null> => {
      const drop = { ...ctx, signal: closed };
      const lengths = readLengths(drop, sources);
      const { told } = await prepareCanvas(
        drop,
        sources,
        (message, difference) => confirmCanvasChange(message, difference, closed),
        useCanvasSetting.getState().setting,
        () => lengths.then(() => wouldLand(drop, sources, trackId)),
      );
      const read = await lengths;
      if (closed.aborted) return null;
      if (told) useProjectNotice.getState().notifyPassing(told);
      return read;
    };
    return doc.jobs.run({ kind: "canvas.settle" }, settle).catch(() => null);
  };
  /** A hand delete that was refused says why in the project's notice bar, while that project is still the open one,
   *  instead of doing nothing on screen (art-daddy/backlog#748). True when it was refused. */
  const refusedDelete = (
    store: ProjectStoreAccess,
    r: Record<string, unknown>,
    label: string,
  ): boolean => {
    if (r.ok !== false) return false;
    tell(store, deleteRefusal(String(r.error ?? ""), label, get().timeline?.tracks ?? []));
    return true;
  };
  /** After a Delete, refused or not, only clips still on the timeline stay selected, and those all stay. A selected
   *  clip that is gone (Undo took it away, or this Delete did) makes the next nudge or drag of the selection refuse it
   *  whole. */
  const keepLiveSelection = (store: ProjectStoreAccess): void => {
    const { store: current, timeline, selection, selectedIds } = get();
    if (current !== store || !timeline) return;
    const live = (id: string | null): id is string =>
      id !== null && findClip(timeline, id) !== null;
    const ids = selectedIds.filter(live);
    const lead = live(selection) ? selection : (ids[ids.length - 1] ?? null);
    if (ids.length !== selectedIds.length || lead !== selection)
      set({ selection: lead, selectedIds: ids });
  };
  const commands: Pick<EditorState, EditorCommandKey> = {
    moveClip: async (clipId, opts) => {
      const { store } = get();
      if (!store) return;
      const move = {
        clip_id: clipId,
        to_timeline_in: opts.toTimelineIn,
        to_track: opts.toTrack,
      };
      // Alt+drag duplicates instead of moving, and can leave the link partner behind.
      await runGesture(store, opts.duplicate ? "duplicate_clips" : "move_clips", (apply) => {
        apply(opts.duplicate ? "duplicate_clips" : "move_clips", (tl) =>
          opts.duplicate
            ? duplicateClipsToPositions(tl, [move], { ignoreLinks: opts.ignoreLinks })
            : moveClips(tl, [move], { ignoreLinks: opts.ignoreLinks }),
        );
      });
    },
    trimClip: async (clipId, edges) => {
      const { store } = get();
      if (!store) return;
      await trimClipsTool({ trims: [{ clip_id: clipId, ...edges }] }, await probeCtx(store));
    },
    nudgeClips: async (ids, delta) => {
      const { store } = get();
      if (!store || !ids.length) return;
      await runGesture(store, "nudge_clips", (apply) => {
        apply("nudge_clips", (tl) => nudgeClips(tl, ids, delta));
      });
    },
    /** Drag of a multi-clip selection: every clip shifts by the same delta, in ONE undo entry,
     *  and the whole thing is refused rather than overwriting a bystander. */
    moveSelectionBy: async (ids, delta) => {
      const { store } = get();
      if (!store || ids.length < 2 || !delta) return;
      await runGesture(store, "move_clips", (apply) => {
        apply("move_clips", (tl) => nudgeClips(tl, ids, delta, { refuseOverwrite: true }));
      });
    },
    setClipEnabled: async (ids, enabled) => {
      const { store } = get();
      if (!store || !ids.length) return;
      await runGesture(store, "set_clip_enabled", (apply) => {
        apply("set_clip_enabled", (tl) => setClipEnabled(tl, ids, enabled));
      });
    },
    trimToPlayhead: async (clipId, edge) => {
      const { store, timeline, playhead } = get();
      if (!store || !timeline) return;
      const fps = Number(timeline.canvas?.fps) || 30;
      const at = frameAtSeconds(playhead, fps);
      // Probed before the lease, like every other length-changing edit.
      const lengths = await sourceLengths(await probeCtx(store), [clipId]);
      await runGesture(store, "trim_to_playhead", (apply) => {
        apply("trim_to_playhead", (tl) => trimToPlayhead(tl, clipId, edge, at, lengths));
      });
    },
    rippleTrim: async (clipId, edge, toFrame) => {
      const { store } = get();
      if (!store) return;
      const lengths = await sourceLengths(await probeCtx(store), [clipId]);
      await runGesture(store, "ripple_trim", (apply) => {
        apply("ripple_trim", (tl) => rippleTrim(tl, clipId, edge, toFrame, lengths));
      });
    },
    rollEdit: async (leftClipId, toFrame) => {
      const { store, timeline } = get();
      if (!store || !timeline) return;
      // Both sides of the cut change, so both need their real source lengths for the clamp.
      const found = findClip(timeline, leftClipId);
      const cut = found ? Number(found[1].timeline_out) || 0 : 0;
      const right = found?.[0].clips?.find((c) => (Number(c.timeline_in) || 0) === cut);
      const ids = right?.id ? [leftClipId, String(right.id)] : [leftClipId];
      const lengths = await sourceLengths(await probeCtx(store), ids);
      await runGesture(store, "roll_edit", (apply) => {
        apply("roll_edit", (tl) => rollEdit(tl, leftClipId, toFrame, lengths));
      });
    },
    slipClip: async (clipId, delta) => {
      const { store } = get();
      if (!store) return;
      const lengths = await sourceLengths(await probeCtx(store), [clipId]);
      await runGesture(store, "slip_clip", (apply) => {
        apply("slip_clip", (tl) => slipClip(tl, clipId, delta, lengths));
      });
    },
    slideClip: async (clipId, delta) => {
      const { store, timeline } = get();
      if (!store || !timeline) return;
      const found = findClip(timeline, clipId);
      const ids = [clipId, ...(found?.[0].clips ?? []).map((c) => String(c.id ?? ""))].filter(
        Boolean,
      );
      const lengths = await sourceLengths(await probeCtx(store), ids);
      await runGesture(store, "slide_clip", (apply) => {
        apply("slide_clip", (tl) => slideClip(tl, clipId, delta, lengths));
      });
    },
    clipSourceFrames: async (clipId) => {
      const { store } = get();
      if (!store) return null;
      const lengths = await sourceLengths(await probeCtx(store), [clipId]);
      return lengths.get(clipId) ?? null;
    },
    splitClip: async (clipId, atFrame) => {
      const { store } = get();
      if (!store) return;
      await splitClipsTool({ splits: [{ clip_id: clipId, at: atFrame }] }, editCtx(store));
    },
    deleteClips: async (ids) => {
      const { store } = get();
      if (!store || ids.length === 0) return;
      const r = await removeClipsTool({ clip_ids: ids }, editCtx(store));
      if (refusedDelete(store, r, "remove_clips")) {
        keepLiveSelection(store);
        return;
      }
      set({ selection: null, selectedIds: [] });
    },
    rippleDeleteClip: async (clipId) => {
      const { store, timeline } = get();
      if (!store || !timeline) return;
      const found = findClip(timeline, clipId);
      if (!found) {
        tell(store, CLIP_GONE);
        keepLiveSelection(store);
        return;
      }
      const [track, clip] = found;
      const r = await rippleDeleteTool(
        { track_id: track.id, start: clip.timeline_in as number, end: clip.timeline_out as number },
        editCtx(store),
      );
      refusedDelete(store, r, "ripple_delete");
      keepLiveSelection(store);
    },
    rippleDeleteGap: async () => {
      const { store, timeline, selectedGap } = get();
      if (!store || !selectedGap) return;
      // Resolve the point NOW, through the same owner the highlight is drawn from. A span cached
      // at click time could have been shifted by any edit since, and cutting it would trim a clip.
      const g = gapAt(timeline, selectedGap.trackId, selectedGap.atFrame);
      if (!g) return;
      const r = await rippleDeleteTool(
        { track_id: g.trackId, start: g.start, end: g.end },
        editCtx(store),
      );
      if (refusedDelete(store, r, "ripple_delete")) return;
      set({ selectedGap: null });
    },
    duplicateClip: async (clipId) => {
      const { store } = get();
      if (!store) return;
      const r = (await duplicateClipsTool({ clip_ids: [clipId] }, editCtx(store))) as {
        new_clip_ids?: string[];
      };
      const nid = r.new_clip_ids?.[0];
      if (nid) set({ selection: nid, selectedIds: [nid] });
    },
    linkClips: async (ids) => {
      const { store } = get();
      if (!store || ids.length < 2) return;
      await linkClipsTool({ clip_ids: ids }, editCtx(store));
    },
    unlinkClips: async (ids) => {
      const { store } = get();
      if (!store || ids.length === 0) return;
      await unlinkClipsTool({ clip_ids: ids }, editCtx(store));
    },
    copyClip: (clipId) => {
      const { timeline } = get();
      if (!timeline) return;
      const found = findClip(timeline, clipId);
      if (!found) return;
      const [track, clip] = found;
      set({
        clipboard: {
          clip: JSON.parse(JSON.stringify(clip)) as Clip,
          trackId: track.id,
          trackKind: String(track.kind),
        },
      });
    },
    pasteClip: async (atFrame) => {
      const { store, timeline, clipboard, playhead } = get();
      if (!store || !timeline || !clipboard) return;
      const fps = Number(timeline.canvas?.fps) || 30;
      const at = atFrame ?? frameAtSeconds(playhead, fps);
      const track =
        timeline.tracks.find((t) => t.id === clipboard.trackId) ??
        timeline.tracks.find((t) => String(t.kind) === clipboard.trackKind);
      if (!track) return;
      const r = (await pasteClipsTool(
        { clips: [clipboard.clip], track_id: track.id, at },
        editCtx(store),
      )) as { new_clip_ids?: string[] };
      const nid = r.new_clip_ids?.[0];
      if (nid) set({ selection: nid, selectedIds: [nid] });
    },
    setClipProperties: async (clipId, properties) => {
      const { store } = get();
      if (!store) return;
      // May carry `duration` / a source edge from the Inspector -> same length rule as a drag.
      await setClipPropertiesTool({ clip_ids: [clipId], properties }, await probeCtx(store));
    },
    setKeyframe: async (clipId, path, at, value, opts = {}) => {
      const { store, timeline } = get();
      if (!store || !timeline) return;
      const found = findClip(timeline, clipId);
      if (!found) return;
      const clip = found[1];
      const cur = readAnim(clip, path);
      const curve = Array.isArray(cur) ? cur : null;
      // A move REPLACES the grabbed key; it is not remove-then-add. `removeKeyframe` refuses to
      // drop the LAST key on a curve (by contract it never returns an empty one), so
      // remove-then-upsert silently turned a single-key drag into two keys (S14).
      const from = opts.fromT;
      const base =
        typeof from === "number" && curve ? curve.filter((k) => Number(k.t) !== from) : cur;
      const next = upsertKeyframe(base, at, value, opts.ease);
      await setClipPropertiesTool(
        { clip_ids: [clipId], properties: writeAnim(clip, path, next) },
        await probeCtx(store),
      );
    },
    setTransition: async (clipId, transition) => {
      const { store } = get();
      if (!store) return;
      await applyTransitionTool({ clip_id: clipId, transition_in: transition }, editCtx(store));
    },
    setCanvas: async (patch) => {
      const { store } = get();
      if (!store) return;
      await setCanvasTool(
        (canvas) =>
          patch.width !== undefined || patch.height !== undefined
            ? {
                ...patch,
                width: patch.width ?? canvas.width,
                height: patch.height ?? canvas.height,
              }
            : patch,
        editCtx(store),
      );
    },
    addClip: async (source, trackId, atFrame) => {
      const { store, timeline } = get();
      if (!store || !timeline) return;
      const runner = await getRunner();
      const lengths = await settleCanvas({ store, runner }, [source], trackId);
      if (!lengths) return;
      const fps = canvasFps(await loadTimeline(store).catch(() => timeline));
      const at = placedFrame(atFrame, timeline, fps);
      // The awaits above (runner warm-up, ref resolve, ffprobe) can span a project switch. The store took
      // the project's session when it was made, so the engine refuses an edit for a project the user has
      // left (runTimelineCommit), and the clip never lands in it.
      await placeEntries({ store, runner }, [
        {
          media_ref: source,
          track_id: trackId,
          timeline_in: at,
          timeline_out: at + lengthFrames(lengths[0], fps),
        },
      ]);
    },
    addClips: async (sources, trackId, atFrame) => {
      const { store, timeline } = get();
      if (!store || !timeline || !sources.length) return;
      const runner = await getRunner();
      const ctx = { store, runner };
      // Every file is read in here, BEFORE taking the lease: `runGesture` holds it for the whole intent, and
      // holding it across N ffprobes would stall every other edit in the app.
      const lengths = await settleCanvas(ctx, sources, trackId);
      if (!lengths) return;
      const fps = canvasFps(await loadTimeline(store).catch(() => timeline));
      let cursor = placedFrame(atFrame, timeline, fps);
      const entries = sources.map((source, i) => {
        const timeline_in = cursor;
        cursor += lengthFrames(lengths[i], fps);
        return { media_ref: source, track_id: trackId, timeline_in, timeline_out: cursor };
      });
      let specs;
      try {
        specs = await resolveAddSpecs(ctx, entries);
      } catch (e) {
        // This swallowed every failed placement, so an OS drop onto a lane imported the file
        // and then did nothing at all — no clip, no error, nothing to report.
        useProjectNotice
          .getState()
          .notify(
            `Couldn't add ${sources.length === 1 ? "that file" : `those ${sources.length} files`} to the timeline: ${e instanceof Error ? e.message : String(e)}`,
          );
        return;
      }
      // ONE entry for one drop, however many files it carried — dropping five used to cost five
      // presses of Ctrl+Z.
      await runGesture(store, "add_clips", (apply) => {
        apply("add_clips", (tl) => placeClips(tl, specs));
      });
    },
    processImport: async (relSource) => {
      // Poster + preview proxy for a just-imported source, via the per-project indexer.
      get()._index?.indexSource(relSource);
    },
    addTrack: async (kind) => {
      const { store } = get();
      if (!store) return;
      await addTrackTool({ kind }, editCtx(store));
    },
    removeTrack: async (trackId) => {
      const { store } = get();
      if (!store) return;
      await removeTracksTool({ track_ids: [trackId] }, editCtx(store));
    },
    setTrack: async (trackId, patch) => {
      const { store } = get();
      if (!store) return;
      await setTrackTool({ track_id: trackId, ...patch }, editCtx(store));
    },
    setTracks: async (patches) => {
      const { store } = get();
      if (!store || patches.length === 0) return;
      await setTracksTool(
        { tracks: patches.map(({ trackId, ...rest }) => ({ track_id: trackId, ...rest })) },
        editCtx(store),
      );
    },
  };
  return countHandEdits(commands, () => get().projectId ?? "");
}
