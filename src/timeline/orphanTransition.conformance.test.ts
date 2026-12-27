// After any edit, a clip carries a transition_in only when a clip comes before it on the same track, and the
// transition fits both clips (art-daddy/backlog#748). Removing, moving, rippling, splitting or reordering clips used
// to leave the transition behind, and the validator then refused the WHOLE edit ("transition_in needs a preceding
// clip"): deleting the first of two crossfaded clips did nothing at all. Each case runs a real operation through the
// shared edit boundary (applyTimelineTransition) and checks the outcome: the edit lands, the timeline is valid, the
// transition is dropped, shortened to fit or kept as it was, and the reply says what happened to it. The last block
// keeps the walk whole: every operation, every timeline tool and every hand edit is named here, as a case or with the
// reason it cannot leave a transition without a clip before it.
import { afterEach, describe, expect, it } from "vitest";

import { HAND_EDIT_KIND } from "../store/editorCommands";
import type { ClientToolRegistry } from "../tools/registry";
import { findClipById, resetTestDocuments, seededCtx } from "../test/timelineKit";
import { moveClipsTool, removeClipsTool } from "./edit";
import { applyOp, applyTimelineTransition, loadTimeline } from "./engine";
import { findTrack } from "./helpers";
import type { Clip, Timeline } from "./model";
import * as ops from "./operations";
import { addTrackTool, registerTimelineTools, setCanvasTool } from "./ops";
import { validateTimeline } from "./validate";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const vid = (id: string, tin: number, tout: number, sin = 0, over: Any = {}): Any => {
  const speed = over.speed ?? 1;
  return {
    id,
    kind: "video",
    media_ref: `${id}.mp4`,
    timeline_in: tin,
    timeline_out: tout,
    source_in: sin,
    source_out: sin + Math.round((tout - tin) * speed),
    ...over,
  };
};
const track = (id: string, kind: string, clips: Any[], over: Any = {}): Any => ({
  id,
  kind,
  z: 0,
  clips,
  ...over,
});
const tl = (...tracks: Any[]): Timeline =>
  ({ units: "frames", canvas: { width: 1920, height: 1080, fps: 30 }, tracks }) as Timeline;

const NO_LIMIT = new Map<string, number | null>();
const XFADE = { kind: "crossfade", duration: 15 };

/** v1: A then B, B crossfading in from A over 15 frames. v2: an empty video track to move things to. */
const base = (): Timeline =>
  tl(
    track("v1", "video", [
      vid("A", 0, 30, 100),
      vid("B", 30, 60, 0, { transition_in: { ...XFADE } }),
    ]),
    track("v2", "video", [], { z: 1 }),
  );

/** The same v1, locked, with A linked to P on v2: what removes or ripples P takes A with it, as a link does today. A
 *  lock does not keep the transition there: the edit has already taken the clip before it. */
const lockedPair = (): Timeline =>
  tl(
    track(
      "v1",
      "video",
      [
        vid("A", 0, 30, 100, { link_group: "g" }),
        vid("B", 30, 60, 0, { transition_in: { ...XFADE } }),
      ],
      { locked: true },
    ),
    track("v2", "video", [vid("P", 0, 30, 0, { link_group: "g" })], { z: 1 }),
  );

const clipAt = (t: Timeline, trackId: string, tin: number): Clip => {
  const found = (findTrack(t, trackId)?.clips ?? []).find((c) => c.timeline_in === tin);
  if (!found) throw new Error(`no clip at ${tin} on ${trackId}`);
  return found;
};

/** The rule itself, read off the timeline without the validator or the settle pass: on every track, a clip with a
 *  transition_in has a clip before it, and the transition is no longer than either of the two. */
function expectRuleHolds(t: Timeline): void {
  for (const tr of t.tracks) {
    const clips = [...(tr.clips ?? [])].sort(
      (a, b) => Number(a.timeline_in) - Number(b.timeline_in),
    );
    clips.forEach((c, i) => {
      if (!c.transition_in) return;
      const where = `${tr.id}: clip ${String(c.id)}`;
      expect(i, `${where} keeps a transition_in with no clip before it`).toBeGreaterThan(0);
      const prev = clips[i - 1];
      const own = Number(c.timeline_out) - Number(c.timeline_in);
      const prevLen = Number(prev.timeline_out) - Number(prev.timeline_in);
      expect(
        c.transition_in.duration,
        `${where} keeps a transition longer than one of its two clips`,
      ).toBeLessThanOrEqual(Math.min(own, prevLen));
    });
  }
}

const transitionNotes = (receipt: Record<string, unknown>): string[] =>
  (Array.isArray(receipt.notes) ? (receipt.notes as unknown[]) : []).filter(
    (n): n is string => typeof n === "string" && n.includes("transition_in"),
  );

interface Case {
  /** What it walks, by the names the last block reads: `op:` an operation, `tool:` an agent tool, `hand:` a hand edit. */
  covers: string[];
  title: string;
  start?: () => Timeline;
  edit: (t: Timeline) => Record<string, unknown>;
  /** Each named clip's transition duration afterwards, in frames; null when it has none. */
  want: Record<string, number | null>;
  /** What else the result must show (a copy's or a cut piece's transition). */
  also?: (t: Timeline, notes: string[]) => void;
}

const CASES: Case[] = [
  {
    covers: ["op:removeClips", "tool:remove_clips", "hand:deleteClips"],
    title: "deleting the clip before a crossfade drops the crossfade",
    edit: (t) => ops.removeClips(t, ["A"]),
    want: { B: null },
  },
  {
    covers: ["op:rippleDelete", "tool:ripple_delete"],
    title: "ripple-deleting the clip before it (by clip) drops it",
    edit: (t) => ops.rippleDelete(t, { clip_id: "A", start: 0, end: 30 }),
    want: { B: null },
  },
  {
    covers: ["op:rippleDelete", "hand:rippleDeleteClip", "hand:rippleDeleteGap"],
    title:
      "ripple-deleting the frames the clip before it fills (by track, as Shift+Delete does) drops it",
    edit: (t) => ops.rippleDelete(t, { track_id: "v1", start: 0, end: 30 }),
    want: { B: null },
  },
  {
    covers: ["op:rippleDelete"],
    title: "ripple-deleting most of the clip before it shortens it to the piece that is left",
    edit: (t) => ops.rippleDelete(t, { track_id: "v1", start: 10, end: 25 }),
    want: { B: 5 },
  },
  {
    covers: ["op:rippleDelete", "hand:rippleDeleteGap"],
    title: "closing a gap before it keeps it",
    start: () =>
      tl(
        track("v1", "video", [
          vid("A", 0, 30, 100),
          vid("B", 40, 70, 0, { transition_in: { ...XFADE } }),
        ]),
        track("v2", "video", [], { z: 1 }),
      ),
    edit: (t) => ops.rippleDelete(t, { track_id: "v1", start: 30, end: 40 }),
    want: { B: 15 },
  },
  {
    covers: ["op:rippleDelete"],
    // Review R1: each crossfaded clip loses its head to the range and keeps its tail. The tails land on the same frame,
    // over each other, which only their crossfades make valid: a crossfade that still has a clip before it stays.
    title:
      "ripple-deleting a clip two crossfaded clips run past keeps both crossfades on what is left of them",
    start: () =>
      tl(
        track("v1", "video", [
          vid("p", 0, 30),
          vid("a", 30, 120),
          vid("b", 60, 180, 0, { transition_in: { ...XFADE } }),
          vid("c", 90, 210, 0, { transition_in: { ...XFADE } }),
        ]),
      ),
    edit: (t) => ops.rippleDelete(t, { track_id: "v1", start: 30, end: 120 }),
    want: {},
    also: (t, notes) => {
      expect(
        findTrack(t, "v1")?.clips?.map((c) => [
          c.media_ref,
          c.timeline_in,
          c.timeline_out,
          c.source_in,
          c.transition_in ?? null,
        ]),
      ).toEqual([
        ["p.mp4", 0, 30, 0, null],
        ["b.mp4", 30, 90, 60, XFADE],
        ["c.mp4", 30, 120, 30, XFADE],
      ]);
      expect(notes).toEqual([]);
    },
  },
  {
    covers: ["op:moveClips", "tool:move_clips", "hand:moveClip"],
    title: "moving the crossfaded clip onto an empty track drops it",
    edit: (t) => ops.moveClips(t, [{ clip_id: "B", to_track: "v2", to_timeline_in: 0 }]),
    want: { B: null },
  },
  {
    covers: ["op:moveClips"],
    title: "moving it to another track at the same frame drops it",
    edit: (t) => ops.moveClips(t, [{ clip_id: "B", to_track: "v2" }]),
    want: { B: null },
  },
  {
    covers: ["op:moveClips"],
    title: "moving the clip before it to after it drops it",
    edit: (t) => ops.moveClips(t, [{ clip_id: "A", to_timeline_in: 60 }]),
    want: { B: null },
  },
  {
    covers: ["op:moveClips"],
    title: "moving the clip before it to another track drops it",
    edit: (t) => ops.moveClips(t, [{ clip_id: "A", to_track: "v2" }]),
    want: { B: null },
  },
  {
    covers: ["op:nudgeClips", "hand:nudgeClips"],
    title: "nudging the clip before it past it drops it",
    edit: (t) => ops.nudgeClips(t, ["A"], 60),
    want: { B: null },
  },
  {
    covers: ["hand:moveSelectionBy"],
    title: "a selection drag that refuses to overwrite drops it too",
    edit: (t) => ops.nudgeClips(t, ["A"], 60, { refuseOverwrite: true }),
    want: { B: null },
  },
  {
    covers: ["op:duplicateClipsToPositions"],
    title:
      "an Alt+drag copy of the crossfaded clip onto an empty track has none; the original keeps its own",
    edit: (t) =>
      ops.duplicateClipsToPositions(t, [{ clip_id: "B", to_track: "v2", to_timeline_in: 0 }]),
    want: { B: 15 },
    also: (t, notes) => {
      expect(clipAt(t, "v2", 0).transition_in).toBeUndefined();
      expect(notes).toEqual([
        expect.stringMatching(/transition_in removed from clip '.+' on track 'v2'/),
      ]);
    },
  },
  {
    covers: ["op:pasteClips", "hand:pasteClip"],
    title: "pasting the crossfaded clip onto an empty track drops the copy's crossfade",
    edit: (t) => ops.pasteClips(t, [clipAt(base(), "v1", 30)], "v2", 0),
    want: { B: 15 },
    also: (t, notes) => {
      expect(clipAt(t, "v2", 0).transition_in).toBeUndefined();
      expect(notes).toEqual([
        expect.stringMatching(/transition_in removed from clip '.+' on track 'v2'/),
      ]);
    },
  },
  {
    covers: ["op:pasteClips"],
    title:
      "pasting it at the head of its own track drops the pasted copy's crossfade and keeps B's",
    edit: (t) => ops.pasteClips(t, [clipAt(base(), "v1", 30)], "v1", 0),
    want: { B: 15 },
    also: (t, notes) => {
      expect(clipAt(t, "v1", 0).transition_in).toBeUndefined();
      expect(clipAt(t, "v1", 60).id).toBe("B");
      expect(notes).toHaveLength(1);
    },
  },
  {
    covers: ["op:duplicateClips", "hand:duplicateClip"],
    title: "duplicating the crossfaded clip keeps both crossfades: the copy follows B",
    edit: (t) => ops.duplicateClips(t, ["B"]),
    want: { B: 15 },
    also: (t) => expect(clipAt(t, "v1", 60).transition_in).toEqual(XFADE),
  },
  {
    covers: ["op:splitClips", "tool:split_clips", "hand:splitClip"],
    title:
      "splitting the clip before it shortens the crossfade to the piece that is left before it",
    edit: (t) => ops.splitClips(t, [{ clip_id: "A", at: 20 }]),
    want: { B: 10 },
    also: (t) => expect(clipAt(t, "v1", 20).transition_in).toBeUndefined(),
  },
  {
    covers: ["op:splitClips"],
    title:
      "splitting the crossfaded clip copies the crossfade onto the second piece, as it always did, each fitted to the piece before it",
    edit: (t) => ops.splitClips(t, [{ clip_id: "B", at: 35 }]),
    want: { B: 5 },
    also: (t, notes) => {
      const second = clipAt(t, "v1", 35);
      expect(second.transition_in).toEqual({ ...XFADE, duration: 5 });
      expect(notes.filter((n) => n.includes(`clip '${String(second.id)}'`))).toEqual([
        expect.stringMatching(/ shortened from 15 to 5 frames\b/),
      ]);
    },
  },
  {
    covers: ["op:placeClips", "tool:add_clips", "hand:addClip", "hand:addClips"],
    title: "placing a clip over most of the clip before it shortens the crossfade to what is left",
    edit: (t) =>
      ops.placeClips(t, [
        {
          source: "X.mp4",
          kind: "video",
          tin: 0,
          tout: 25,
          sIn: 0,
          sOut: 25,
          hasAudio: false,
          trackId: "v1",
        },
      ]),
    want: { B: 5 },
  },
  {
    covers: ["op:placeClips"],
    title:
      "placing a clip over the whole clip before it keeps the crossfade, now from the new clip",
    edit: (t) =>
      ops.placeClips(t, [
        {
          source: "X.mp4",
          kind: "video",
          tin: 0,
          tout: 30,
          sIn: 0,
          sOut: 30,
          hasAudio: false,
          trackId: "v1",
        },
      ]),
    want: { B: 15 },
  },
  {
    covers: ["op:insertClips", "tool:insert_clips"],
    title: "inserting a short clip at the cut shortens the crossfade to it",
    edit: (t) =>
      ops.insertClips(
        t,
        [
          {
            source: "X.mp4",
            kind: "video",
            dur: 5,
            sIn: 0,
            sOut: 5,
            hasAudio: false,
            loop: false,
            stretch: false,
          },
        ],
        "v1",
        30,
      ),
    want: { B: 5 },
  },
  {
    covers: ["op:insertClips"],
    title: "inserting a long clip at the cut keeps it",
    edit: (t) =>
      ops.insertClips(
        t,
        [
          {
            source: "X.mp4",
            kind: "video",
            dur: 30,
            sIn: 0,
            sOut: 30,
            hasAudio: false,
            loop: false,
            stretch: false,
          },
        ],
        "v1",
        30,
      ),
    want: { B: 15 },
  },
  {
    covers: ["op:trimClips", "hand:trimClip"],
    title: "trimming the tail of the clip before it shortens the crossfade",
    edit: (t) => ops.trimClips(t, [{ clip_id: "A", timeline_out: 10 }], NO_LIMIT),
    want: { B: 10 },
  },
  {
    covers: ["op:trimClips"],
    title: "trimming the head of the crossfaded clip shortens it",
    edit: (t) => ops.trimClips(t, [{ clip_id: "B", timeline_in: 50 }], NO_LIMIT),
    want: { B: 10 },
  },
  {
    covers: ["op:trimToPlayhead", "hand:trimToPlayhead"],
    title: "trimming the clip before it to the playhead shortens it",
    edit: (t) => ops.trimToPlayhead(t, "A", "tail", 10, NO_LIMIT),
    want: { B: 10 },
  },
  {
    covers: ["op:rippleTrim", "hand:rippleTrim"],
    title: "a ripple trim of the clip before it shortens it",
    edit: (t) => ops.rippleTrim(t, "A", "tail", 10, NO_LIMIT),
    want: { B: 10 },
  },
  {
    covers: ["op:rollEdit", "hand:rollEdit"],
    title: "rolling the cut back shortens it to the clip before it",
    edit: (t) => ops.rollEdit(t, "A", 10, NO_LIMIT),
    want: { B: 10 },
  },
  {
    covers: ["op:slideClip", "hand:slideClip"],
    title: "sliding the crossfaded clip back shortens it to the clip before it",
    edit: (t) => ops.slideClip(t, "B", -20, NO_LIMIT),
    want: { B: 10 },
  },
  {
    covers: ["op:slipClip", "hand:slipClip"],
    title: "slipping the crossfaded clip keeps it: nothing changes length",
    edit: (t) => ops.slipClip(t, "B", 5, NO_LIMIT),
    want: { B: 15 },
  },
  {
    covers: ["op:setClipProperties", "tool:set_clip_properties", "hand:setClipProperties"],
    title: "shortening the crossfaded clip's duration shortens the crossfade with it",
    edit: (t) =>
      ops.setClipProperties(
        t,
        ["B"],
        {
          props: {},
          durationRaw: 10,
          window: { sourceIn: null, sourceOut: null, duration: 10 },
          namesEdge: false,
          speedChanged: false,
          explicitLen: true,
        },
        NO_LIMIT,
      ),
    want: { B: 10 },
  },
  {
    covers: ["op:setClipProperties"],
    title: "speeding the crossfaded clip up shortens it and the crossfade",
    edit: (t) =>
      ops.setClipProperties(
        t,
        ["B"],
        {
          props: { speed: 3 },
          durationRaw: null,
          window: {},
          namesEdge: false,
          speedChanged: true,
          explicitLen: false,
        },
        NO_LIMIT,
      ),
    want: { B: 10 },
  },
  {
    covers: ["op:setClipProperties"],
    title: "moving the clip before it by its timeline fields drops it",
    edit: (t) =>
      ops.setClipProperties(
        t,
        ["A"],
        {
          props: { timeline_in: 60, timeline_out: 90 },
          durationRaw: null,
          window: {},
          namesEdge: false,
          speedChanged: false,
          explicitLen: false,
        },
        NO_LIMIT,
      ),
    want: { B: null },
  },
  {
    covers: ["op:linkClips", "tool:link_clips", "hand:linkClips"],
    title:
      "linking the crossfaded clip to a shorter clip of the same footage shortens it with the clip",
    start: () =>
      tl(
        track("v0", "video", [vid("L", 0, 10, 0, { media_ref: "S.mp4" })]),
        track(
          "v1",
          "video",
          [
            vid("A", 0, 30, 100),
            vid("B", 30, 60, 0, { media_ref: "S.mp4", transition_in: { ...XFADE } }),
          ],
          { z: 1 },
        ),
      ),
    edit: (t) => ops.linkClips(t, ["L", "B"]),
    want: { B: 10 },
  },
  {
    covers: ["op:removeClips"],
    title: "deleting a clip linked to the clip before it drops it, on a locked track too",
    start: () => lockedPair(),
    edit: (t) => ops.removeClips(t, ["P"]),
    want: { B: null },
  },
  {
    covers: ["op:rippleDelete"],
    title:
      "a ripple on another track that takes the linked clip before it drops it, on a locked track too",
    start: () => lockedPair(),
    edit: (t) => ops.rippleDelete(t, { track_id: "v2", start: 0, end: 30 }),
    want: { B: null },
  },
];

describe("no edit leaves a transition without a clip before it (art-daddy/backlog#748)", () => {
  for (const c of CASES) {
    it(c.title, () => {
      const start = (c.start ?? base)();
      const r = applyTimelineTransition(start, c.covers[0], (t) => c.edit(t));
      expect(r.ok, r.ok ? "" : r.error).toBe(true);
      if (!r.ok) return;
      expect(validateTimeline(r.next)).toEqual([]);
      expectRuleHolds(r.next);
      const notes = transitionNotes(r.receipt);
      for (const [id, want] of Object.entries(c.want)) {
        const had = findClipById(start, id).transition_in?.duration as number | undefined;
        const now = findClipById(r.next, id).transition_in;
        if (want === null) {
          expect(now, `${id} still has a transition`).toBeUndefined();
          if (had !== undefined)
            expect(notes).toContainEqual(
              expect.stringMatching(new RegExp(`transition_in removed from clip '${id}'`)),
            );
        } else {
          expect(now).toEqual({ ...XFADE, duration: want });
          if (had !== undefined && want < had)
            expect(notes).toContainEqual(
              expect.stringMatching(
                new RegExp(`transition_in on clip '${id}'.* shortened from ${had} to ${want}`),
              ),
            );
          if (had === want) expect(notes.filter((n) => n.includes(`clip '${id}'`))).toEqual([]);
        }
      }
      c.also?.(r.next, notes);
    });
  }

  it("asking for a crossfade the timeline cannot hold is still refused, not quietly dropped", () => {
    const first = applyTimelineTransition(base(), "set_transition", (t) =>
      ops.setTransition(t, { clip_id: "A", transition_in: { kind: "crossfade", duration: 10 } }),
    );
    expect(first.ok).toBe(false);
    expect(first.ok ? "" : first.error).toMatch(/preceding clip/);
    const tooLong = applyTimelineTransition(base(), "set_transition", (t) =>
      ops.setTransition(t, { clip_id: "B", transition_in: { kind: "crossfade", duration: 40 } }),
    );
    expect(tooLong.ok).toBe(false);
    expect(tooLong.ok ? "" : tooLong.error).toMatch(/can't exceed either clip's length/);
  });

  describe("through the agent's tools and the canvas", () => {
    afterEach(resetTestDocuments);

    async function seeded(): Promise<Awaited<ReturnType<typeof seededCtx>>> {
      const s = await seededCtx();
      const seed = await applyOp(s.store, "seed", (t) => {
        t.tracks = base().tracks;
      });
      expect(seed.ok).toBe(true);
      return s;
    }

    it("remove_clips: deleting the clip before a crossfade lands, and the reply says the crossfade went with it", async () => {
      const { ctx, store } = await seeded();
      const r = await removeClipsTool({ clip_ids: ["A"] }, ctx);
      expect(r.ok, String(r.error ?? "")).toBe(true);
      expect(findClipById(await loadTimeline(store), "B").transition_in).toBeUndefined();
      expect(r.notes).toEqual([
        expect.stringMatching(/transition_in removed from clip 'B' on track 'v1'/),
        expect.stringMatching(/^new gap on main track v1: frames 0-30 /),
      ]);
    });

    it("move_clips: moving the crossfaded clip to an empty track lands, and the reply says so", async () => {
      const { ctx, store } = await seeded();
      const r = await moveClipsTool(
        { moves: [{ clip_id: "B", to_track: "v2", to_timeline_in: 0 }] },
        ctx,
      );
      expect(r.ok, String(r.error ?? "")).toBe(true);
      expect(findClipById(await loadTimeline(store), "B").transition_in).toBeUndefined();
      expect(r.notes).toEqual([
        expect.stringMatching(/transition_in removed from clip 'B' on track 'v2'/),
      ]);
    });

    it("set_project_settings: a lower frame rate that leaves a crossfade longer than the clip before it shortens it", async () => {
      const { ctx, store } = await seededCtx();
      await addTrackTool({ id: "v", kind: "video" }, ctx);
      // Accepted at 30 fps: 4 frames against a 3-frame clip is within the validator's tolerance. At 12 fps the
      // clip before it rounds to 1 frame and the crossfade to 2.
      const seed = await applyOp(store, "seed", (t) => {
        findTrack(t, "v")!.clips!.push(
          vid("A", 0, 3),
          vid("B", 3, 33, 0, { transition_in: { kind: "crossfade", duration: 4 } }),
        );
      });
      expect(seed.ok).toBe(true);
      const r = await setCanvasTool({ fps: 12 }, ctx);
      expect(r.ok, String(r.error ?? "")).toBe(true);
      const after = await loadTimeline(store);
      expect(after.canvas.fps).toBe(12);
      expect(findClipById(after, "B").transition_in).toEqual({ kind: "crossfade", duration: 1 });
      expect(r.notes).toEqual([
        expect.stringMatching(
          /transition_in on clip 'B' on track 'v' shortened from 2 to 1 frame\b/,
        ),
      ]);
    });
  });
});

/** What cannot leave a transition without a clip before it, and why. */
const NEVER_ORPHANS: Record<string, string> = {
  "op:missingClip": "builds an error; changes nothing",
  "op:requireClip": "a lookup; changes nothing",
  "op:textLanes": "lays text items out; changes nothing",
  "op:addTextClips": "text clips only, and a transition is read on video and image clips alone",
  "op:updateTextClips": "text clips only",
  "tool:add_text_clips": "text clips only",
  "tool:update_text": "text clips only",
  "op:setClipEnabled": "only marks clips disabled; a disabled clip still counts as the clip before",
  "hand:setClipEnabled": "only marks clips disabled",
  "op:clampMagnification": "a clip's scale only",
  "op:unlinkClips": "only clears link_group; no clip moves or changes length",
  "tool:unlink_clips": "only clears link_group",
  "hand:unlinkClips": "only clears link_group",
  "op:setTrack": "track flags only",
  "op:setTracks": "track flags only",
  "tool:set_track": "track flags only",
  "tool:set_tracks": "track flags only",
  "hand:setTrack": "track flags only",
  "hand:setTracks": "track flags only",
  "tool:get_timeline": "a read",
  "hand:clipSourceFrames": "a read",
  "tool:add_track": "adds an empty track",
  "hand:addTrack": "adds an empty track",
  "tool:remove_tracks": "a transition and the clip before it share a track, so they go together",
  "hand:removeTrack": "a transition and the clip before it share a track, so they go together",
  "tool:undo": "puts back a timeline that was already accepted",
  "tool:redo": "puts back a timeline that was already accepted",
  "hand:undo": "puts back a timeline that was already accepted",
  "hand:redo": "puts back a timeline that was already accepted",
  "tool:set_keyframes": "keyframes only; no clip moves or changes length",
  "hand:setKeyframe": "keyframes only",
  "tool:apply_effects": "a clip's look only",
  "tool:apply_color": "a clip's look only",
  "tool:export": "reads the timeline",
  "tool:manage_exports": "reads the exports",
  "hand:copyClip": "fills the clipboard",
  "hand:processImport": "indexes a file already in the library",
};

/** Walked here, by a test of its own rather than a case: set_transition still refuses a transition the timeline cannot
 *  hold, and the canvas tool (registered with the project tools as set_project_settings) rescales every clip. The
 *  library's delete (library_op), which removes every clip using an item, is walked in tools/library.test.ts. */
const WALKED_BY_A_TEST = [
  "op:setTransition",
  "tool:set_transition",
  "hand:setTransition",
  "tool:set_project_settings",
  "hand:setCanvas",
];
/** Of those, what none of the three lists holds. */
const OUTSIDE_THE_LISTS = new Set(["tool:set_project_settings"]);

const WALKED = new Set([...CASES.flatMap((c) => c.covers), ...WALKED_BY_A_TEST]);

describe("the walk names every edit", () => {
  const opNames = Object.entries(ops)
    .filter(([, v]) => typeof v === "function")
    .map(([k]) => `op:${k}`);
  const toolNames: string[] = [];
  registerTimelineTools(
    { register: (name: string) => toolNames.push(`tool:${name}`) } as unknown as ClientToolRegistry,
    () => null,
  );
  const handNames = Object.keys(HAND_EDIT_KIND).map((k) => `hand:${k}`);

  it("every operation, timeline tool and hand edit is walked above or says why it cannot orphan a transition", () => {
    expect(opNames.length).toBeGreaterThan(20);
    expect(toolNames.length).toBeGreaterThan(20);
    expect(handNames.length).toBeGreaterThan(20);
    const unnamed = [...opNames, ...toolNames, ...handNames].filter(
      (n) => !WALKED.has(n) && !(n in NEVER_ORPHANS),
    );
    expect(unnamed).toEqual([]);
  });

  it("names nothing that no longer exists, and nothing twice", () => {
    const real = new Set([...opNames, ...toolNames, ...handNames, ...OUTSIDE_THE_LISTS]);
    expect([...WALKED, ...Object.keys(NEVER_ORPHANS)].filter((n) => !real.has(n))).toEqual([]);
    expect(Object.keys(NEVER_ORPHANS).filter((n) => WALKED.has(n))).toEqual([]);
  });
});
