// The reply of an edit that leaves black on the main video track, or on screen, says so: which frames, how long, and
// what is on both sides (art-daddy/backlog#1109: a move that left a five second hole answered as if all was well).
// Each case runs a real agent tool and reads the reply. The last block keeps the walk whole: every tool that edits the project is
// named here, with a case that makes a gap or with the reason it cannot make one.
import { afterEach, describe, expect, it } from "vitest";

import { toolEffect } from "../contract/effects";
import { toolsForSurface } from "../contract";
import { ClientToolRegistry } from "../tools/registry";
import { resetTestDocuments, seededCtx } from "../test/timelineKit";
import { applyOp } from "./engine";
import { newMainTrackGaps } from "./gaps";
import type { Timeline } from "./model";
import { registerTimelineTools, setCanvasTool } from "./ops";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Any = any;

const clip = (id: string, tin: number, tout: number, over: Any = {}): Any => ({
  id,
  kind: "video",
  media_ref: `${id}.mp4`,
  timeline_in: tin,
  timeline_out: tout,
  ...over,
});
const video = (id: string, z: number, clips: Any[], over: Any = {}): Any => ({
  id,
  kind: "video",
  z,
  clips,
  ...over,
});
const sound = (id: string, clips: Any[]): Any => ({
  id,
  kind: "audio",
  z: 0,
  clips: clips.map((c) => ({ ...c, kind: "audio" })),
});

/** One video track: an opening clip, five seconds of black, then two clips that touch. */
const withGap = (): Any[] => [
  video("v1", 0, [clip("O", 0, 150), clip("G", 300, 450), clip("E", 450, 540)]),
];
const touching = (): Any[] => [
  video("v1", 0, [clip("O", 0, 150), clip("G", 150, 300), clip("E", 300, 450)]),
];
/** A picture and its own sound, linked, with another picture after them. */
const linked = (): Any[] => [
  video("v1", 0, [clip("A", 0, 150, { link_group: "g" }), clip("B", 150, 300)]),
  sound("a1", [clip("S", 0, 150, { media_ref: "A.mp4", link_group: "g" })]),
];
/** A one second gap before a picture with its own linked sound, and another picture after the pair. */
const pairAfterGap = (): Any[] => [
  video("v1", 0, [clip("A", 0, 30), clip("B", 60, 90, { link_group: "g" }), clip("C", 90, 120)]),
  sound("a1", [clip("S", 60, 90, { media_ref: "B.mp4", link_group: "g" })]),
];
const PAIR_GAPS = [
  "longer gap on main track v1: frames 30-90 (60 frames of black, 2 s; it was 30 frames), between clip 'A' and clip 'C'",
  "new gap on main track v1: frames 120-150 (30 frames of black, 1 s), between clip 'C' and clip 'B'",
];

type Call = [tool: string, args: Any];

interface Case {
  title: string;
  tracks: () => Any[];
  /** Calls made before the one under test. */
  first?: Call[];
  call: Call;
  /** The gap lines the reply holds: none when the edit made no black. */
  says: unknown[];
}

const CASES: Case[] = [
  {
    title: "moving only the next clip into a gap says where the gap went",
    tracks: withGap,
    call: ["move_clips", { moves: [{ clip_id: "G", to_timeline_in: 150 }] }],
    says: [
      "new gap on main track v1: frames 300-450 (150 frames of black, 5 s), between clip 'G' and clip 'E'",
    ],
  },
  {
    title: "moving a clip to another track says the gap got longer",
    tracks: () => [...withGap(), video("v2", 1, [])],
    call: ["move_clips", { moves: [{ clip_id: "G", to_track: "v2" }] }],
    says: [
      "longer gap on main track v1: frames 150-450 (300 frames, 10 s; 150 frames of black, the rest showing only the picture on v2; it was 150 frames), between clip 'O' and clip 'E'",
    ],
  },
  {
    title: "moving the sound takes its picture along, and the reply says what that left",
    tracks: linked,
    call: ["move_clips", { moves: [{ clip_id: "S", to_timeline_in: 300 }] }],
    says: [
      "new gap on main track v1: frames 0-150 (150 frames of black, 5 s), between the start of the timeline and clip 'B'",
    ],
  },
  {
    title: "a hole left on a sound track is not black",
    tracks: () => [
      video("v1", 0, [clip("V", 0, 300)]),
      sound("a1", [clip("M", 0, 100), clip("N", 100, 200)]),
    ],
    call: ["move_clips", { moves: [{ clip_id: "M", to_timeline_in: 400 }] }],
    says: [],
  },
  {
    title: "reordering around a gap says the new black, though one side of it is the old one's",
    tracks: withGap,
    call: [
      "move_clips",
      {
        moves: [
          { clip_id: "G", to_timeline_in: 0 },
          { clip_id: "O", to_timeline_in: 150 },
        ],
      },
    ],
    says: [
      "new gap on main track v1: frames 300-450 (150 frames of black, 5 s), between clip 'O' and clip 'E'",
    ],
  },
  {
    title: "moving the next clip past the end names both stretches of black",
    tracks: withGap,
    call: ["move_clips", { moves: [{ clip_id: "G", to_timeline_in: 630 }] }],
    says: [
      "longer gap on main track v1: frames 150-450 (300 frames of black, 10 s; it was 150 frames), between clip 'O' and clip 'E'",
      "new gap on main track v1: frames 540-630 (90 frames of black, 3 s), between clip 'E' and clip 'G'",
    ],
  },
  {
    title: "moving a linked pair past the next clip says the longer gap and the new one",
    tracks: pairAfterGap,
    call: ["move_clips", { moves: [{ clip_id: "S", to_timeline_in: 150 }] }],
    says: PAIR_GAPS,
  },
  {
    title: "moving every picture to an empty lower track says the black there",
    tracks: () => [video("v1", 0, []), video("v2", 1, [clip("P", 0, 30), clip("Q", 30, 60)])],
    call: [
      "move_clips",
      {
        moves: [
          { clip_id: "P", to_track: "v1" },
          { clip_id: "Q", to_track: "v1", to_timeline_in: 60 },
        ],
      },
    ],
    says: [
      "new gap on main track v1: frames 30-60 (30 frames of black, 1 s), between clip 'P' and clip 'Q'",
    ],
  },
  {
    title: "moving some pictures to an empty lower track says only the black where a picture left",
    tracks: () => [
      video("v1", 0, []),
      video("v2", 1, [clip("P", 0, 30), clip("Q", 30, 60), clip("R", 60, 90)]),
    ],
    call: [
      "move_clips",
      {
        moves: [
          { clip_id: "Q", to_track: "v1" },
          { clip_id: "R", to_track: "v1", to_timeline_in: 90 },
        ],
      },
    ],
    // v1 is empty before Q too, but P still shows there.
    says: [
      "new gap on main track v1: frames 60-90 (30 frames of black, 1 s), between clip 'Q' and clip 'R'",
    ],
  },
  {
    title:
      "a new main track's gap is black though the old one had a gap there, under a picture that left",
    tracks: () => [
      video("v1", 0, [clip("A", 0, 30), clip("B", 60, 90)]),
      video("v2", 1, [clip("R", 30, 60)]),
    ],
    call: [
      "move_clips",
      {
        moves: [
          { clip_id: "A", to_track: "v2" },
          { clip_id: "B", to_track: "v2", to_timeline_in: 90 },
          { clip_id: "R", to_timeline_in: 60 },
        ],
      },
    ],
    says: [
      "new gap on main track v2: frames 30-60 (30 frames of black, 1 s), between clip 'A' and clip 'R'",
    ],
  },
  {
    title: "removing the main track says the black on the track that is main now",
    tracks: () => [video("v1", 0, [clip("A", 0, 300)]), video("v2", 1, [clip("R", 100, 200)])],
    call: ["remove_tracks", { track_ids: ["v1"] }],
    says: [
      "new gap on main track v2: frames 0-100 (100 frames of black, 3.33 s), between the start of the timeline and clip 'R'",
    ],
  },
  {
    title: "closing a gap onto an empty lower track still says the black before the ending",
    tracks: () => [
      video("v1", 0, []),
      video("v2", 1, [clip("O", 0, 150), clip("G", 300, 450), clip("E", 450, 540)]),
    ],
    call: ["move_clips", { moves: [{ clip_id: "G", to_track: "v1", to_timeline_in: 150 }] }],
    says: [
      "new black on screen: frames 300-450 (150 frames of black, 5 s), between clip 'G' and clip 'E'",
    ],
  },
  {
    title: "removing a picture buried under its copy says nothing of the black that was there",
    tracks: () => [
      video("v1", 0, [clip("A", 0, 30)]),
      video("v2", 1, [clip("B", 60, 90)]),
      video("v3", 2, [clip("D", 0, 30, { media_ref: "A.mp4" })]),
    ],
    call: ["remove_tracks", { track_ids: ["v1"] }],
    says: [],
  },
  {
    title: "hiding the picture over a gap says the black that shows now",
    tracks: () => [
      video("v1", 0, [clip("O", 0, 150), clip("E", 300, 450)]),
      video("v2", 1, [clip("R", 150, 300)]),
    ],
    call: ["set_track", { track_id: "v2", hidden: true }],
    says: [
      "new black on screen: frames 150-300 (150 frames of black, 5 s), between clip 'O' and clip 'E'",
    ],
  },
  {
    title: "hiding the main track says the black before the picture above it",
    tracks: () => [
      video("v1", 0, [clip("O", 0, 150), clip("E", 300, 450)]),
      video("v2", 1, [clip("R", 150, 300)]),
    ],
    call: ["set_tracks", { tracks: [{ track_id: "v1", hidden: true }] }],
    says: [
      "new black on screen: frames 0-150 (150 frames of black, 5 s), between the start of the timeline and clip 'R'",
    ],
  },
  {
    title: "a title placed past the pictures says the black before it",
    tracks: () => [video("v1", 0, [clip("O", 0, 150)])],
    call: [
      "add_text_clips",
      { entries: [{ content: "The end", timeline_in: 300, timeline_out: 360 }] },
    ],
    says: [
      expect.stringMatching(
        /^new black on screen: frames 150-300 \(150 frames of black, 5 s\), between clip 'O' and clip '[^']+'$/,
      ),
    ],
  },
  {
    title: "a move that fills the gap again says nothing",
    tracks: () => [video("v1", 0, [clip("O", 0, 150), clip("E", 300, 450)])],
    call: ["move_clips", { moves: [{ clip_id: "E", to_timeline_in: 150 }] }],
    says: [],
  },
  {
    title: "a clip that leaves the main track while the next is pulled up: its black is new",
    tracks: () => [
      video("v1", 0, [clip("O", 0, 150), clip("K", 150, 300), clip("E", 450, 600)]),
      video("v2", 1, []),
    ],
    call: [
      "move_clips",
      {
        moves: [
          { clip_id: "K", to_track: "v2", to_timeline_in: 450 },
          { clip_id: "E", to_timeline_in: 300 },
        ],
      },
    ],
    says: [
      "new gap on main track v1: frames 150-300 (150 frames of black, 5 s), between clip 'O' and clip 'E'",
    ],
  },
  {
    title: "the first clip leaves the main track while the next is pulled up",
    tracks: () => [video("v1", 0, [clip("A", 0, 150), clip("C", 300, 450)]), video("v2", 1, [])],
    call: [
      "move_clips",
      {
        moves: [
          { clip_id: "A", to_track: "v2", to_timeline_in: 300 },
          { clip_id: "C", to_timeline_in: 150 },
        ],
      },
    ],
    says: [
      "new gap on main track v1: frames 0-150 (150 frames of black, 5 s), between the start of the timeline and clip 'C'",
    ],
  },
  {
    title: "undo that brings a clip back to the main track names the black beside it",
    tracks: () => [video("v1", 0, [clip("A", 0, 150), clip("C", 300, 450)]), video("v2", 1, [])],
    first: [
      [
        "move_clips",
        {
          moves: [
            { clip_id: "A", to_track: "v2", to_timeline_in: 300 },
            { clip_id: "C", to_timeline_in: 150 },
          ],
        },
      ],
    ],
    call: ["undo", {}],
    says: [
      "new gap on main track v1: frames 150-300 (150 frames of black, 5 s), between clip 'A' and clip 'C'",
    ],
  },
  {
    title: "a ripple delete before two gaps only slides them",
    tracks: () => [video("v1", 0, [clip("O", 0, 100), clip("K", 200, 250), clip("G", 300, 400)])],
    call: ["ripple_delete", { track_id: "v1", ranges: [{ start: 0, end: 100 }] }],
    says: [],
  },
  {
    title: "an insert before two gaps only slides them",
    tracks: () => [video("v1", 0, [clip("O", 0, 100), clip("K", 150, 250), clip("G", 350, 450)])],
    call: ["insert_clips", { at: 0, entries: [{ media_ref: "z.mp4", duration: 150 }] }],
    says: [],
  },
  {
    title: "removing a clip between two others names both",
    tracks: touching,
    call: ["remove_clips", { clip_ids: ["G"] }],
    says: [
      "new gap on main track v1: frames 150-300 (150 frames of black, 5 s), between clip 'O' and clip 'E'",
    ],
  },
  {
    title: "removing the last clip leaves the empty end, not a gap",
    tracks: touching,
    call: ["remove_clips", { clip_ids: ["E"] }],
    says: [],
  },
  {
    title: "a gap under another track's picture is not called black",
    tracks: () => [...touching(), video("v2", 1, [clip("R", 120, 330)])],
    call: ["remove_clips", { clip_ids: ["G"] }],
    says: [
      "new gap on main track v1: frames 150-300 (150 frames, 5 s; showing only the picture on v2), between clip 'O' and clip 'E'",
    ],
  },
  {
    title: "a gap partly under another track's pictures says how much of it is black",
    tracks: () => [
      ...touching(),
      video("v2", 1, [clip("R", 150, 210)]),
      video("v3", 2, [clip("Q", 180, 240, { kind: "image", media_ref: "logo.png" })]),
    ],
    call: ["remove_clips", { clip_ids: ["G"] }],
    says: [
      "new gap on main track v1: frames 150-300 (150 frames, 5 s; 60 frames of black, the rest showing only the picture on v2, v3), between clip 'O' and clip 'E'",
    ],
  },
  {
    title: "a hidden track, a disabled clip and a title leave the gap black",
    tracks: () => [
      ...touching(),
      video("v2", 1, [clip("H", 150, 300)], { hidden: true }),
      video("v3", 2, [clip("D", 150, 300, { disabled: true })]),
      video("v4", 3, [
        { id: "T", kind: "text", content: "Hi", timeline_in: 150, timeline_out: 300 },
      ]),
    ],
    call: ["remove_clips", { clip_ids: ["G"] }],
    says: [
      "new gap on main track v1: frames 150-300 (150 frames of black, 5 s), between clip 'O' and clip 'E'",
    ],
  },
  {
    title: "shortening a clip says the black behind it",
    tracks: withGap,
    call: ["set_clip_properties", { clip_ids: ["G"], duration: 100 }],
    says: [
      "new gap on main track v1: frames 400-450 (50 frames of black, 1.67 s), between clip 'G' and clip 'E'",
    ],
  },
  {
    title: "shortening the sound shortens its picture, and the reply says the black",
    tracks: linked,
    call: ["set_clip_properties", { clip_ids: ["S"], duration: 100 }],
    says: [
      "new gap on main track v1: frames 100-150 (50 frames of black, 1.67 s), between clip 'A' and clip 'B'",
    ],
  },
  {
    title: "placing a clip past the end says the black before it",
    tracks: () => [video("v1", 0, [clip("O", 0, 150)])],
    call: ["add_clips", { entries: [{ media_ref: "z.mp4", timeline_in: 300, timeline_out: 330 }] }],
    says: [
      expect.stringMatching(
        /^new gap on main track v1: frames 150-300 \(150 frames of black, 5 s\), between clip 'O' and clip '[^']+'$/,
      ),
    ],
  },
  {
    title: "placing a clip inside a gap only makes it shorter",
    tracks: withGap,
    call: ["add_clips", { entries: [{ media_ref: "z.mp4", timeline_in: 200, timeline_out: 260 }] }],
    says: [],
  },
  {
    title: "inserting music pushes the pictures after it and says the black that opened",
    tracks: touching,
    call: ["insert_clips", { at: 150, entries: [{ media_ref: "song.mp3", duration: 60 }] }],
    says: [
      "new gap on main track v1: frames 150-210 (60 frames of black, 2 s), between clip 'O' and clip 'G'",
    ],
  },
  {
    title: "a ripple on a sound track that takes a linked picture off an unlocked main track",
    tracks: () => [
      video("v1", 0, [clip("V", 0, 60, { link_group: "g" }), clip("W", 60, 120)], {
        sync_locked: false,
      }),
      sound("a1", [clip("S", 0, 60, { media_ref: "V.mp4", link_group: "g" })]),
    ],
    call: ["ripple_delete", { track_id: "a1", ranges: [{ start: 0, end: 60 }] }],
    says: [
      "new gap on main track v1: frames 0-60 (60 frames of black, 2 s), between the start of the timeline and clip 'W'",
    ],
  },
  {
    title: "a gap that only slid with its clips is not said again",
    tracks: () => [video("v1", 0, [clip("O", 0, 100), clip("P", 100, 200), clip("Q", 300, 400)])],
    call: ["ripple_delete", { track_id: "v1", ranges: [{ start: 0, end: 100 }] }],
    says: [],
  },
  {
    title: "linking a clip to a shorter one of the same footage cuts it short and says the black",
    // v2 is listed first so its clip leads the pair; v1 is still the main track, by its z.
    tracks: () => [
      video("v2", 1, [clip("L", 0, 10, { media_ref: "S.mp4" })]),
      video("v1", 0, [clip("B", 0, 30, { media_ref: "S.mp4" }), clip("C", 30, 60)]),
    ],
    call: ["link_clips", { clip_ids: ["L", "B"] }],
    says: [
      "new gap on main track v1: frames 10-30 (20 frames of black, 0.67 s), between clip 'B' and clip 'C'",
    ],
  },
  {
    title: "splitting a clip next to a gap says nothing",
    tracks: withGap,
    call: ["split_clips", { splits: [{ clip_id: "O", at: 100 }] }],
    says: [],
  },
  {
    title: "undo that opens a gap again says so",
    tracks: () => [video("v1", 0, [clip("O", 0, 150), clip("E", 300, 450)])],
    first: [["move_clips", { moves: [{ clip_id: "E", to_timeline_in: 150 }] }]],
    call: ["undo", {}],
    says: [
      "new gap on main track v1: frames 150-300 (150 frames of black, 5 s), between clip 'O' and clip 'E'",
    ],
  },
  {
    title: "redo of a linked move names both stretches again",
    tracks: pairAfterGap,
    first: [
      ["move_clips", { moves: [{ clip_id: "S", to_timeline_in: 150 }] }],
      ["undo", {}],
    ],
    call: ["redo", {}],
    says: PAIR_GAPS,
  },
  {
    title: "redo of a removal says the gap again",
    tracks: touching,
    first: [
      ["remove_clips", { clip_ids: ["G"] }],
      ["undo", {}],
    ],
    call: ["redo", {}],
    says: [
      "new gap on main track v1: frames 150-300 (150 frames of black, 5 s), between clip 'O' and clip 'E'",
    ],
  },
];

/** Walked by a test of its own: the canvas tool is registered with the project tools, and the library's delete
 *  (library_op), which removes every clip that uses an item, is walked in tools/library.test.ts. */
const WALKED_BY_A_TEST = ["set_project_settings", "library_op"];

const NEVER_MAKES_A_GAP: Record<string, string> = {
  unlink_clips: "only clears the link; no clip moves or changes length",
  set_transition: "a transition never moves a clip",
  set_keyframes: "keyframes only",
  apply_effects: "a clip's look only",
  apply_color: "a clip's look only",
  update_text: "text only",
  add_captions:
    "captions sit under speech that is already in the video, so no black comes before one",
  add_track: "adds an empty track",
};

const gapLines = (notes: unknown): unknown[] =>
  (Array.isArray(notes) ? notes : []).filter((n) =>
    /on main track|black on screen/.test(String(n)),
  );

async function seeded(tracks: Any[]) {
  const s = await seededCtx();
  const seed = await applyOp(s.store, "seed", (t) => {
    t.tracks = tracks;
    delete (t as Any).canvas_auto;
  });
  expect(seed.ok, String(seed.error ?? "")).toBe(true);
  const registry = new ClientToolRegistry();
  registerTimelineTools(registry, () => s.ctx);
  const run = async ([tool, args]: Call): Promise<Any> => {
    const r = (await registry.run(tool, args)) as Any;
    expect(r.ok, `${tool}: ${String(r.error ?? "")}`).toBe(true);
    return r;
  };
  return { ...s, run };
}

describe("an edit says the black it leaves on the main track (art-daddy/backlog#1109)", () => {
  afterEach(resetTestDocuments);

  for (const c of CASES) {
    it(`${c.call[0]}: ${c.title}`, async () => {
      const { run } = await seeded(c.tracks());
      for (const call of c.first ?? []) await run(call);
      expect(gapLines((await run(c.call)).notes)).toEqual(c.says);
    });
  }

  it("set_project_settings: a frame rate change says a sliver its rounding opened", async () => {
    const { ctx } = await seeded([
      video("v1", 0, [clip("A", 0, 33), clip("B", 33, 66), clip("C", 66, 99)]),
    ]);
    const r = (await setCanvasTool({ fps: 24 }, ctx)) as Any;
    expect(gapLines(r.notes)).toEqual([
      "new gap on main track v1: frames 52-53 (1 frame of black, 0.04 s), between clip 'B' and clip 'C'",
    ]);
  });

  it("set_project_settings: a gap that was there is not new at another frame rate", async () => {
    const { ctx } = await seeded([video("v1", 0, [clip("O", 0, 101), clip("G", 202, 303)])]);
    const r = (await setCanvasTool({ fps: 24 }, ctx)) as Any;
    expect(r.ok, String(r.error ?? "")).toBe(true);
    expect(gapLines(r.notes)).toEqual([]);
  });

  it("names five gaps and counts the rest", () => {
    const at = (ids: number[]): Timeline =>
      ({
        units: "frames",
        canvas: { width: 1920, height: 1080, fps: 30 },
        tracks: [
          video(
            "v1",
            0,
            ids.map((i) => clip(`c${i}`, i * 10, i * 10 + 10)),
          ),
        ],
      }) as Timeline;
    const all = Array.from({ length: 15 }, (_, i) => i);
    const lines = newMainTrackGaps(at(all), at(all.filter((i) => i % 2 === 0)));
    expect(lines).toHaveLength(6);
    expect(lines[5]).toBe("and 2 more gaps on main track v1");
  });
});

describe("the walk names every tool that edits the project", () => {
  const editTools = toolsForSurface("app")
    .map((t) => t.name)
    .filter((name) => toolEffect(name) === "project-mutation");
  const walked = new Set([...CASES.map((c) => c.call[0]), ...WALKED_BY_A_TEST]);

  it("each has a case above or says why it cannot make a gap", () => {
    expect(editTools.length).toBeGreaterThan(20);
    expect(editTools.filter((n) => !walked.has(n) && !(n in NEVER_MAKES_A_GAP))).toEqual([]);
  });

  it("names nothing that no longer exists, and nothing twice", () => {
    expect(
      [...walked, ...Object.keys(NEVER_MAKES_A_GAP)].filter((n) => !editTools.includes(n)),
    ).toEqual([]);
    expect(Object.keys(NEVER_MAKES_A_GAP).filter((n) => walked.has(n))).toEqual([]);
  });
});
