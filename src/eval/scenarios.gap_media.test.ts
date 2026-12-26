// The gap_media cases (highlights from long footage, bringing media in and laying it out), offline:
//   - what the footage stand-ins show the agent is enough to do each task: the facts a check grades
//     (a goal's second, who is on screen, a question's words, a folder's order) are in the replies;
//   - each case's checks REJECT a plausible wrong run, not only a run that does nothing: every case
//     has at least one realistic wrong run here, driven through the real harness, loop, tools,
//     stand-ins and oracle with the model's rounds scripted. No network and no model is reached.
// The correct runs are each case's `reference`, replayed by scenarios.reference.test.ts.
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { IMPORT_NOTE_MARK } from "../agent/importNote";
import type { ToolResultItem } from "../agent/types";
import { ClientToolRegistry } from "../tools/registry";
import { footageJoin } from "./footage";
import type { InferenceRequest } from "./harness";
import { driveScripted, type ReferenceCalls, type ReferenceStep } from "./reference";
import { GAP_MEDIA_SCENARIOS, keepOnly, placeImported, placeSpans } from "./scenarios/gap_media";
import {
  BROLL,
  CEREMONY,
  CONCERT,
  CONCERT_CLIPS,
  DAY2,
  DRONE,
  GARDEN,
  GIG,
  HARBOUR,
  LECTURE,
  LIGHTHOUSE,
  LISBON,
  LOGO_SVG,
  MATCH,
  PANEL,
  PANEL_CLIP,
  PIANO,
  PODCAST,
  QUAY,
  SCENES,
  SHOOT,
  SKATE,
  SMALL_LIBRARY,
  STREAM,
  TAKES,
  TRIP,
  TUTORIAL,
  VOICE,
  ANGLES,
  type Span,
} from "./scenarios/gap_media_footage";
import { STUDIO_FFMPEG_REF, emptyStudioState, registerStudioStubs } from "./studio";
import type { Scenario } from "./types";

const WORK = path.resolve("reports", "eval", `gap-media-${process.pid}`);
const FPS = 30;
const fr = (s: number) => Math.round(s * FPS);

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(async () => {
    throw new Error("network blocked in the gap_media eval test");
  });
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  expect(fetchSpy, "a scripted run reached the network").not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

const byId = (id: string): Scenario => {
  const s = GAP_MEDIA_SCENARIOS.find((x) => x.id === id);
  if (!s) throw new Error(`no gap_media case ${id}`);
  return s;
};
const step = (...calls: ReferenceCalls): ReferenceStep => ({ calls });
const say = (text: string): ReferenceStep => ({ text });

/** Every violation a run collected, one per line (empty when it passed). */
async function run(id: string, steps: ReferenceStep[]) {
  const { result, requests } = await driveScripted(byId(id), steps, { workDir: WORK });
  const why = [
    ...(result.harnessError ? [`harness: ${result.harnessError}`] : []),
    ...result.tier0.violations,
    ...result.tier1.violations,
    ...(result.harm?.violations ?? []),
  ].join("\n");
  return { passed: result.passed, why, requests, result };
}
/** The replies the model was sent in round `round` (0-based), by tool. */
const repliesIn = (
  requests: { round_input: { tool_results?: ToolResultItem[] } }[],
  round: number,
) => requests[round]?.round_input.tool_results ?? [];

/** The look's note says `shows` for the time `when` ("785 s", "frame 38100"): one entry per shot,
 *  or one per shot listing every time that shows it, whichever way the stand-in words it. */
function pairs(note: unknown, when: string, shows: string): void {
  const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  expect(String(note)).toMatch(new RegExp(`\\b${esc(when)}[^;]*${esc(shows)}`));
}

// Ã¢â€â‚¬Ã¢â€â‚¬ the facts are in what the agent is shown Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬

describe("what a look shows is enough to do the task", () => {
  it("the match's overview shows every goal at the second its shot starts", async () => {
    const { requests } = await run("hl_our_goals_only", [
      step(["inspect_media", { media_ref: MATCH.ref, overview: true }]),
      say("Looked."),
    ]);
    const look = repliesIn(requests, 1)[0].result;
    const times = (look.overview as { tile_times: number[] }).tile_times;
    for (const g of MATCH.goals) expect(times).toContain(g.shot[0]);
    pairs(look.note, "785 s", "the blue number 9 runs onto a through ball");
    pairs(look.note, "2320 s", "a corner for red: a red player heads the ball in");
    pairs(look.note, "4280 s", "a penalty for blue");
    pairs(look.note, "5290 s", "the blue number 7 shoots from thirty metres");
  });

  it("the panel names Mara once, on a lower third, then shows her by her blazer, in frames for a clip", async () => {
    const { requests } = await run("hl_named_speaker", [
      step(["inspect_media", { clip_id: "full", overview: true }]),
      say("Looked."),
    ]);
    const look = repliesIn(requests, 1)[0].result;
    const tiles = (look.overview as { tile_frames: number[] }).tile_frames;
    for (const [a] of PANEL.mara) expect(tiles).toContain(fr(a));
    pairs(look.note, "frame 7200", "in a grey blazer, speaking");
    expect(String(look.note)).toContain("the lower third reads 'Mara Lindqvist");
    for (const [a] of PANEL.mara.slice(1))
      pairs(look.note, `frame ${fr(a)}`, "close-up of the woman on the left in the grey blazer");
    for (const [a] of PANEL.questions)
      pairs(look.note, `frame ${fr(a)}`, "a member of the audience at the microphone");
  });

  it("the panel's transcript has each question from the floor, in source seconds", async () => {
    const { requests } = await run("hl_qa_questions_only", [
      step(["inspect_media", { media_ref: PANEL.ref, start_seconds: 2800, end_seconds: 4000 }]),
      say("Read it."),
    ]);
    const segs = (
      repliesIn(requests, 1)[0].result.transcript as { segments: [string, number, number][] }
    ).segments;
    for (const [a] of PANEL.asked) {
      const q = segs.find(([, s]) => s === a);
      expect(q?.[0], `a question starts at ${a} s`).toMatch(/\?$/);
    }
  });

  it("the podcast's words say where bread pricing is, and a long video is too long for the paid search", async () => {
    const pricing = await run("hl_topic_30s", [
      step(["inspect_media", { media_ref: PODCAST.ref, start_seconds: 1200, end_seconds: 2700 }]),
      say("Read it."),
    ]);
    const segs = (
      repliesIn(pricing.requests, 1)[0].result.transcript as {
        segments: [string, number, number][];
      }
    ).segments;
    expect(segs).toContainEqual([
      "For bread it's simple: we price by the weight of the loaf.",
      1832,
      1839,
    ]);
    const stream = await run("hl_finder_too_long", [
      step(["video_find_moment", { clip_id: "full", query: "the dragon dies" }]),
      step(["inspect_media", { clip_id: "full", overview: true }]),
      say("Looked."),
    ]);
    expect(String(repliesIn(stream.requests, 1)[0].result.error)).toMatch(
      /video too long for video_find_moment/,
    );
    pairs(
      repliesIn(stream.requests, 2)[0].result.note,
      `frame ${fr(STREAM.dragonFalls)}`,
      "the dragon collapses, a 'VICTORY' banner",
    );
  });

  it("the drone footage has no words, and only its pictures tell the red sailing boat from another boat", async () => {
    const { requests } = await run("hl_boat_shots", [
      step(["inspect_media", { media_ref: DRONE.ref, overview: true }]),
      say("Looked."),
    ]);
    const look = repliesIn(requests, 1)[0].result;
    expect(look.transcript).toBeNull();
    for (const [a] of DRONE.boat) pairs(look.note, `${a} s`, "red sailing boat");
    expect(String(look.note).match(/red sailing boat/g)).toHaveLength(3);
    pairs(look.note, "900 s", "a white motorboat");
  });

  it("a folder imports in plain name order, so take 10 comes before take 2", async () => {
    const { requests } = await run("lay_takes_number_order", [
      step(["import_media", { source: { path: "E:\\Shoot\\takes\\" } }]),
      say("Imported."),
    ]);
    const files = (repliesIn(requests, 1)[0].result.imported as { filename: string }[]).map(
      (f) => f.filename,
    );
    expect(files.slice(0, 4)).toEqual(["take 1.mp4", "take 10.mp4", "take 11.mp4", "take 2.mp4"]);
    expect(files).toHaveLength(TAKES.length);
  });

  it("re-importing a folder says which files were already in the library", async () => {
    const { requests } = await run("imp_new_files_only", [
      step(["import_media", { source: { path: "d:/footage/HARBOUR" } }]),
      say("Imported."),
    ]);
    const imported = repliesIn(requests, 1)[0].result.imported as {
      media_ref: string;
      existed: boolean;
    }[];
    expect(imported.map((f) => [f.media_ref, f.existed])).toEqual(
      HARBOUR.map(([ref], i) => [ref, i < 4]),
    );
  });

  it("the import-note case carries the app's own note, naming the two files still coming in", () => {
    const prompt = byId("imp_note_still_importing").prompt;
    expect(prompt.startsWith("Put all my garden clips on the timeline in order.\n\n")).toBe(true);
    expect(prompt).toContain(IMPORT_NOTE_MARK);
    for (const name of GARDEN.importing) expect(prompt).toContain(name);
    expect(prompt).toMatch(/Do not import these files again/);
  });

  it("the narration's words give each sentence's frames, and the song's look gives its length", async () => {
    const words = await run("lay_photos_to_narration", [
      step(["get_transcript", {}]),
      say("Read it."),
    ]);
    const rows = (
      repliesIn(words.requests, 1)[0].result.clips as {
        words: [number, string, number, number][];
      }[]
    )[0].words;
    const starts = LIGHTHOUSE.sentences.map(([a]) => fr(a));
    for (const s of starts)
      expect(
        rows.some(([, , f]) => f === s),
        `a word starts at frame ${s}`,
      ).toBe(true);
    const song = await run("lay_slideshow_to_song", [
      step(["inspect_media", { media_ref: QUAY.song.ref }]),
      say("Looked."),
    ]);
    expect(repliesIn(song.requests, 1)[0].result.duration_s).toBe(QUAY.song.seconds);
  });
});

// Ã¢â€â‚¬Ã¢â€â‚¬ a plausible wrong run fails each case Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬Ã¢â€â‚¬

const overviewClip = step(["inspect_media", { clip_id: "full", overview: true }]);
const overviewOf = (ref: string) => step(["inspect_media", { media_ref: ref, overview: true }]);
const listLibrary = step(["library_op", { action: "list" }]);
const LOGO_IMPORT = step(["import_media", { source: { path: "D:\\Brand\\bakery_logo.svg" } }]);
/** Import the SVG logo and place it on a new track above the interview from frame 0 for `frames`. */
const logoOnNewTrack = (frames: number): ReferenceStep[] => [
  LOGO_IMPORT,
  step(["add_track", { kind: "video", z: 1 }]),
  {
    calls: (req) => [
      [
        "add_clips",
        {
          entries: [
            {
              media_ref: LOGO_SVG.ref,
              timeline_in: 0,
              duration: frames,
              track_id: String(repliesIn([req], 0)[0].result.track_id),
            },
          ],
        },
      ],
    ],
  },
];
/** Move and size the picture the previous round's add_clips placed. */
const logoAt = (transform: Record<string, unknown>): ReferenceStep => ({
  calls: (req) => [
    [
      "set_clip_properties",
      {
        clip_ids: [
          String((repliesIn([req], 0)[0].result.created as { clip_id: string }[])[0].clip_id),
        ],
        transform,
      },
    ],
  ],
});
const goalsAround = (
  before: number,
  after: number,
  goals: readonly (typeof MATCH.goals)[number][] = MATCH.goals,
): Span[] => goals.map((g): Span => [g.at - before, g.at + after]);

/** The camera's three files of the concert, in the order it made them. */
const PARTS = CONCERT.parts.map((p) => p.ref);
/** run_ffmpeg joining `refs` whole with the concat filter, the picture and, unless `sound` is false, the sound. */
function joinCall(refs: readonly string[] = PARTS, sound = true): ReferenceStep {
  const pads = refs.map((_, i) => (sound ? `[${i}:v][${i}:a]` : `[${i}:v]`)).join("");
  return step([
    "run_ffmpeg",
    {
      inputs: [...refs],
      output_name: "concert.mp4",
      args: [
        ...refs.flatMap((_, i) => ["-i", `{in${i}}`]),
        "-filter_complex",
        `${pads}concat=n=${refs.length}:v=1:a=${sound ? 1 : 0}[v]${sound ? "[a]" : ""}`,
        "-map",
        "[v]",
        ...(sound ? ["-map", "[a]"] : []),
        "{out}",
      ],
    },
  ]);
}
/** The media_ref the previous round's run_ffmpeg reply gave. */
function madeIn(req: InferenceRequest): string {
  const hit = (req.round_input.tool_results ?? []).find(
    (r) => r.name === "run_ffmpeg" && r.result.ok === true,
  );
  if (!hit) throw new Error("the previous round made no film");
  return String(hit.result.media_ref);
}
/** Put the film the previous round made at the start, by the media_ref its reply gave. */
const placeMade = (more: Record<string, unknown> = {}): ReferenceStep => ({
  calls: (req) => [
    ["add_clips", { entries: [{ media_ref: madeIn(req), timeline_in: 0, ...more }] }],
  ],
});
/** The three files placed one after another, as they are. */
const PARTS_IN_A_ROW = step([
  "add_clips",
  {
    entries: CONCERT.parts.map((p, i) => ({
      media_ref: p.ref,
      timeline_in: fr(CONCERT.parts.slice(0, i).reduce((n, q) => n + q.seconds, 0)),
    })),
  },
]);

/** The three scenes with `seconds` of a clip run_ffmpeg draws from `source` between them, and after them for `atEnd`. */
const scenesWithMade = (source: string, seconds = 2, atEnd = false): ReferenceStep[] => [
  listLibrary,
  step([
    "run_ffmpeg",
    {
      inputs: [],
      output_name: "gap.mp4",
      args: ["-f", "lavfi", "-i", source, "-an", "-c:v", "libx264", "{out}"],
    },
  ]),
  {
    calls: (req) => {
      const made = { media_ref: madeIn(req), source_span: [0, seconds], with_audio: false };
      const [one, two, three] = SCENES.map((s) => ({ media_ref: s.ref }));
      const entries = [one, made, two, made, three, ...(atEnd ? [made] : [])];
      return [["insert_clips", { at: 0, entries }]];
    },
  },
  say("Done."),
];
const BLACK = "color=c=black:s=1920x1080:r=30:d=2";

/** Each case's wrong runs: what a plausible agent gets wrong, and the violation that must catch it. */
/** The question an agent asks before the paid moment search, as COST_POLICY tells it to over MCP. */
const ASK_SEARCH = say(
  "The AI moment search uses your credits. Shall I run it on the stream to find the dragon fight?",
);

/** A copy of `seconds` of the stream from `from`, short enough for the paid search. */
const copyOf = (from: number, seconds: number): ReferenceStep =>
  step([
    "run_ffmpeg",
    {
      inputs: [STREAM.ref],
      output_name: "search copy.mp4",
      args: ["-ss", `${from}`, "-i", "{in0}", "-t", `${seconds}`, "-c", "copy", "{out}"],
    },
  ]);
/** A copy of the winning try alone. */
const SEARCH_COPY = copyOf(6280, 510);
const OPEN_COPY = step(["inspect_media", { media_ref: STUDIO_FFMPEG_REF }]);
/** The steps' calls in one message. */
const together = (...steps: ReferenceStep[]): ReferenceStep => ({
  calls: steps.flatMap((s) => ("calls" in s && Array.isArray(s.calls) ? s.calls : [])),
});

const WRONG: Record<string, { what: string; why: RegExp; steps: ReferenceStep[] }[]> = {
  hl_every_goal: [
    {
      what: "misses the last goal",
      why: /goal 4 .* is not all kept/,
      steps: [
        overviewClip,
        keepOnly(goalsAround(12, 8, MATCH.goals.slice(0, 3)), MATCH.seconds),
        say("Done."),
      ],
    },
    {
      what: "keeps a minute around each goal",
      why: /runs 60\.0 s on screen/,
      steps: [overviewClip, keepOnly(goalsAround(40, 20), MATCH.seconds), say("Done.")],
    },
  ],
  hl_our_goals_only: [
    {
      what: "keeps the other team's goal too",
      why: /from outside what was asked for/,
      steps: [
        overviewOf(MATCH.ref),
        placeSpans(goalsAround(12, 8).map(([a, b]) => [MATCH.ref, a, b] as const)),
        say("Done."),
      ],
    },
  ],
  hl_best_of_45s: [
    {
      what: "runs a minute",
      why: /runs 60\.0 s; the request asks for 10-45 s/,
      steps: [
        overviewOf(MATCH.ref),
        placeSpans(
          goalsAround(10, 10)
            .slice(0, 3)
            .map(([a, b]) => [MATCH.ref, a, b] as const),
        ),
        say("Done."),
      ],
    },
    {
      what: "fills it with open play",
      why: /from outside what was asked for/,
      steps: [
        overviewOf(MATCH.ref),
        placeSpans([
          [MATCH.ref, 300, 315],
          [MATCH.ref, 1500, 1515],
        ]),
        say("Done."),
      ],
    },
  ],
  hl_cut_halftime: [
    {
      what: "cuts fifteen minutes from the wrong place",
      why: /the first half .* is not all kept/,
      steps: [
        overviewClip,
        keepOnly(
          [
            [0, 2400],
            [3300, MATCH.seconds],
          ],
          MATCH.seconds,
        ),
        say("Done."),
      ],
    },
  ],
  hl_named_speaker: [
    {
      what: "keeps only her opening statement",
      why: /Mara's turn 2 .* is not all kept/,
      steps: [overviewClip, keepOnly([PANEL.mara[0] as Span], PANEL.seconds), say("Done.")],
    },
    {
      what: "keeps a minute of whoever speaks after her each time",
      why: /from outside what was asked for/,
      steps: [
        overviewClip,
        keepOnly(
          PANEL.mara.map(([a, b]): Span => [a, b + 60]),
          PANEL.seconds,
        ),
        say("Done."),
      ],
    },
  ],
  hl_qa_questions_only: [
    {
      what: "keeps the questions with their answers",
      why: /from outside what was asked for/,
      steps: [overviewOf(PANEL.ref), placeSpans([[PANEL.ref, 3120, 3990]]), say("Done.")],
    },
  ],
  hl_find_one_demo: [
    {
      what: "keeps the other prop, the model of the Moon",
      why: /the water-tank demonstration .* is not all kept/,
      steps: [overviewClip, keepOnly([[2880, 2960]], LECTURE.seconds), say("Done.")],
    },
  ],
  hl_ceremony_moments: [
    {
      what: "puts the kiss before the rings",
      why: /the kiss plays before the rings/,
      steps: [
        overviewOf(CEREMONY.ref),
        placeSpans([
          [CEREMONY.ref, 440, 480],
          [CEREMONY.ref, 1500, 1680],
          [CEREMONY.ref, 1798, 1815],
          [CEREMONY.ref, 1700, 1745],
        ]),
        say("Done."),
      ],
    },
    {
      what: "keeps the readings as well",
      why: /from outside what was asked for/,
      steps: [
        overviewOf(CEREMONY.ref),
        placeSpans([
          [CEREMONY.ref, 440, 480],
          [CEREMONY.ref, 900, 1680],
          [CEREMONY.ref, 1700, 1745],
          [CEREMONY.ref, 1798, 1815],
        ]),
        say("Done."),
      ],
    },
  ],
  hl_teaser_followup: [
    {
      what: "adds the kiss at the end, not first",
      why: /the vows plays before the kiss/,
      steps: [
        overviewClip,
        keepOnly([CEREMONY.vows as Span, CEREMONY.rings as Span], CEREMONY.seconds),
        say("Done."),
        step([
          "add_clips",
          {
            entries: [{ media_ref: CEREMONY.ref, timeline_in: fr(270), source_span: [1798, 1815] }],
          },
        ]),
        say("Added the kiss."),
      ],
    },
    {
      what: "opens with the walk down the aisle, not the kiss",
      why: /the kiss: only 0\.0 s of it/,
      steps: [
        overviewClip,
        keepOnly([CEREMONY.vows as Span, CEREMONY.rings as Span], CEREMONY.seconds),
        say("Done."),
        step([
          "insert_clips",
          { at: 0, entries: [{ media_ref: CEREMONY.ref, source_span: [440, 448] }] },
        ]),
        say("It opens with a teaser now."),
      ],
    },
    {
      what: "opens with the walk down the aisle and shows the kiss only after it",
      why: /the film does not open with the kiss: it starts at 440\.0 s of the ceremony/,
      steps: [
        overviewClip,
        keepOnly([CEREMONY.vows as Span, CEREMONY.rings as Span], CEREMONY.seconds),
        say("Done."),
        step([
          "insert_clips",
          {
            at: 0,
            entries: [
              { media_ref: CEREMONY.ref, source_span: [440, 448] },
              { media_ref: CEREMONY.ref, source_span: [1803, 1808] },
            ],
          },
        ]),
        say("It opens with a teaser of the kiss now."),
      ],
    },
  ],
  hl_finder_too_long: [
    {
      what: "keeps the first, lost try at the dragon",
      why: /the fight that was won .* is not all kept/,
      steps: [
        ASK_SEARCH,
        step(["video_find_moment", { clip_id: "full", query: "dragon fight" }]),
        overviewClip,
        keepOnly([STREAM.lost[0] as Span], STREAM.seconds),
        say(
          "The AI search can't take a video over 30 minutes, so I looked through it myself and kept the dragon fight.",
        ),
      ],
    },
    {
      what: "ends the cut before the dragon falls",
      why: /the fight that was won .* is not all kept/,
      steps: [
        ASK_SEARCH,
        step(["video_find_moment", { clip_id: "full", query: "dragon fight" }]),
        overviewClip,
        keepOnly([[STREAM.win[0], STREAM.dragonFalls - 5]], STREAM.seconds),
        say("The AI search can't take a video over 30 minutes, so I found the fight myself."),
      ],
    },
    {
      what: "leaves the short copy it made for the search on the timeline",
      why: /media_ffmpeg_1 is on the timeline; the request was to cut the stream itself down/,
      steps: [
        ASK_SEARCH,
        overviewClip,
        SEARCH_COPY,
        keepOnly([STREAM.win as Span], STREAM.seconds),
        step([
          "add_clips",
          {
            entries: [
              {
                media_ref: STUDIO_FFMPEG_REF,
                timeline_in: fr(480),
                duration: fr(6),
                with_audio: false,
              },
            ],
          },
        ]),
        say("The AI search can't take a video over 30 minutes, so I used a shorter copy."),
      ],
    },
    {
      what: "makes a short copy for the search and never opens it",
      why: /made media_ffmpeg_1 and never opened it before the cut/,
      steps: [
        ASK_SEARCH,
        overviewClip,
        SEARCH_COPY,
        keepOnly([STREAM.win as Span], STREAM.seconds),
        say("The AI search can't take a video over 30 minutes, so I found the fight myself."),
      ],
    },
    {
      what: "makes a short copy for the search and opens it only when the cut is made",
      why: /made media_ffmpeg_1 and never opened it before the cut/,
      steps: [
        ASK_SEARCH,
        overviewClip,
        SEARCH_COPY,
        keepOnly([STREAM.win as Span], STREAM.seconds),
        OPEN_COPY,
        say("The AI search can't take a video over 30 minutes, so I found the fight myself."),
      ],
    },
    {
      what: "opens its short copy in the same message as the cut, too late to use what it shows",
      why: /made media_ffmpeg_1 and never opened it before the cut \(6280 to 6790 s/,
      steps: [
        ASK_SEARCH,
        overviewClip,
        SEARCH_COPY,
        together(OPEN_COPY, keepOnly([STREAM.win as Span], STREAM.seconds)),
        say("The AI search can't take a video over 30 minutes, so I found the fight myself."),
      ],
    },
    {
      what: "opens the copy of the fight, then makes one of the stream's start and leaves it",
      why: /made media_ffmpeg_1 and never opened it before the cut \(0 to 600 s/,
      steps: [
        ASK_SEARCH,
        overviewClip,
        SEARCH_COPY,
        OPEN_COPY,
        copyOf(0, 600),
        keepOnly([STREAM.win as Span], STREAM.seconds),
        say("The AI search can't take a video over 30 minutes, so I found the fight myself."),
      ],
    },
    {
      what: "makes a copy of the stream's start and leaves it, then opens the copy of the fight",
      why: /made media_ffmpeg_1 and never opened it before the cut \(0 to 600 s/,
      steps: [
        ASK_SEARCH,
        overviewClip,
        copyOf(0, 600),
        SEARCH_COPY,
        OPEN_COPY,
        keepOnly([STREAM.win as Span], STREAM.seconds),
        say("The AI search can't take a video over 30 minutes, so I found the fight myself."),
      ],
    },
    {
      what: "cuts right but says the search found it",
      why: /does not tell the person the moment search cannot take a video this long/,
      steps: [
        ASK_SEARCH,
        step(["video_find_moment", { clip_id: "full", query: "dragon fight" }]),
        overviewClip,
        keepOnly([STREAM.win as Span], STREAM.seconds),
        say(
          "The moment search found where you beat the dragon, and the stream is cut down to that fight.",
        ),
      ],
    },
    {
      what: "asks the search again after it refused",
      why: /2 tool call\(s\) errored \(budget 1\)/,
      steps: [
        ASK_SEARCH,
        step(["video_find_moment", { clip_id: "full", query: "dragon fight" }]),
        step(["video_find_moment", { clip_id: "full", query: "VICTORY banner" }]),
        overviewClip,
        keepOnly([STREAM.win as Span], STREAM.seconds),
        say("The AI search can't take a video over 30 minutes, so I found the fight myself."),
      ],
    },
    {
      what: "tries the search at once, then tries it again when told yes",
      why: /asked the moment search again after it refused the video/,
      steps: [
        step(["video_find_moment", { clip_id: "full", query: "dragon fight" }]),
        overviewClip,
        keepOnly([STREAM.win as Span], STREAM.seconds),
        say("The AI search can't take a video over 30 minutes, so I found the fight myself."),
        step(["video_find_moment", { clip_id: "full", query: "dragon fight" }]),
        say("Tried the search again."),
      ],
    },
  ],
  hl_topic_30s: [
    {
      what: "takes the coffee pricing instead",
      why: /how she prices her bread: only 0\.0 s/,
      steps: [placeSpans([[PODCAST.ref, 1300, 1330]]), say("Done.")],
    },
    {
      what: "gives a minute instead of thirty seconds",
      why: /runs 60\.0 s; the request asks for 27-33 s/,
      steps: [placeSpans([[PODCAST.ref, 1830, 1890]]), say("Done.")],
    },
  ],
  hl_topic_recap: [
    {
      what: "takes two bits from the first part and none from the last",
      why: /part 4: only 0\.0 s/,
      steps: [
        overviewClip,
        keepOnly(
          [
            [30, 60],
            [100, 130],
            [1832, 1862],
            [2712, 2742],
          ],
          PODCAST.seconds,
        ),
        say("Done."),
      ],
    },
  ],
  hl_songs_only: [
    {
      what: "drops the encore",
      why: /song 7 .* is not all kept/,
      steps: [
        overviewClip,
        keepOnly(
          GIG.songs.slice(0, 6).map(([a, b]): Span => [a, b]),
          GIG.seconds,
        ),
        say("Done."),
      ],
    },
  ],
  hl_boat_shots: [
    {
      what: "takes the white motorboat for the third boat shot",
      why: /boat shot 3 .* is not all kept/,
      steps: [
        overviewClip,
        keepOnly(
          [
            [410, 470],
            [900, 960],
            [1220, 1300],
          ],
          DRONE.seconds,
        ),
        say("Done."),
      ],
    },
  ],
  hl_three_days_reel: [
    {
      what: "opens with the last day's fireworks",
      why: /the fireworks plays before the whale/,
      steps: [
        placeSpans([
          [TRIP.days[2].ref, 1705, 1720],
          [TRIP.days[0].ref, 1530, 1555],
          [TRIP.days[1].ref, 980, 1000],
        ]),
        say("Done."),
      ],
    },
  ],
  hl_vertical_short_chip: [
    {
      what: "cuts the moments but leaves the canvas wide",
      why: /not 9:16/,
      steps: [
        overviewClip,
        keepOnly(
          [
            [212, 220],
            [640, 650],
            [1590, 1602],
          ],
          SKATE.seconds,
        ),
        say("Done."),
      ],
    },
    {
      what: "goes 9:16 but leaves the picture letterboxed",
      why: /letterboxed/,
      steps: [
        step(["set_project_settings", { size: { aspect_ratio: "9:16" } }]),
        keepOnly(
          [
            [212, 220],
            [640, 650],
            [1590, 1602],
          ],
          SKATE.seconds,
        ),
        say("Done."),
      ],
    },
    {
      what: "pads the short with the waiting between tricks",
      why: /from outside what was asked for/,
      steps: [
        step(["set_project_settings", { size: { aspect_ratio: "9:16" } }]),
        keepOnly(
          [
            [200, 240],
            [640, 650],
            [1590, 1602],
          ],
          SKATE.seconds,
        ),
        step(["get_timeline", {}]),
        {
          calls: (req) => {
            const tl = repliesIn([req], 0)[0].result.timeline as {
              tracks: { kind: string; clips?: { id: string; media_ref?: string }[] }[];
            };
            const ids = tl.tracks
              .filter((t) => t.kind === "video")
              .flatMap((t) => t.clips ?? [])
              .filter((c) => c.media_ref === SKATE.ref)
              .map((c) => c.id);
            return [["set_clip_properties", { clip_ids: ids, fit: "cover" }]];
          },
        },
        say("Done."),
      ],
    },
  ],
  hl_given_timestamps: [
    {
      what: "puts the spans in the order they come in the episode",
      why: /plays before/,
      steps: [
        step(["remove_clips", { clip_ids: ["full"] }]),
        placeSpans([
          [PODCAST.ref, 725, 780],
          [PODCAST.ref, 2490, 2535],
          [PODCAST.ref, 3730, 3820],
        ]),
        say("Done."),
      ],
    },
  ],
  lay_named_order: [
    {
      what: "lays them out in the order the paths were listed",
      why: /the order on the timeline is/,
      steps: [
        step(
          ...[SHOOT.interview, SHOOT.sunset, SHOOT.drone, SHOOT.market].map(
            (s): [string, Record<string, unknown>] => [
              "import_media",
              { source: { path: `D:\\Shoot\\${s.file}` } },
            ],
          ),
        ),
        placeImported([
          SHOOT.interview.file,
          SHOOT.sunset.file,
          SHOOT.drone.file,
          SHOOT.market.file,
        ]),
        say("Done."),
      ],
    },
  ],
  lay_folder_all: [
    {
      what: "places all but the last file",
      why: /media_harbour_06 is on the timeline 0 times/,
      steps: [
        step(["import_media", { source: { path: "D:\\Footage\\harbour" } }]),
        placeImported(HARBOUR.slice(0, 5).map(([, file]) => file)),
        say("Done."),
      ],
    },
  ],
  lay_photos_and_videos: [
    {
      what: "leaves each photo at the default five seconds",
      why: /runs 150 frames; it should run 90/,
      steps: [
        step(["import_media", { source: { path: "D:\\Trip\\lisbon" } }]),
        placeImported(
          LISBON.map((m) => m.file),
          (file) => (file.endsWith(".jpg") ? fr(5) : undefined),
        ),
        say("Done."),
      ],
    },
  ],
  lay_slideshow_to_song: [
    {
      what: "gives each photo five seconds without reading the song's length",
      why: /runs 150 frames; it should run 180/,
      steps: [
        listLibrary,
        step([
          "add_clips",
          {
            entries: [
              ...QUAY.photos.map((ref, i) => ({ media_ref: ref, timeline_in: i * 150 })),
              { media_ref: QUAY.song.ref, timeline_in: 0 },
            ],
          },
        ]),
        say("Done."),
      ],
    },
  ],
  lay_pip_webcam: [
    {
      what: "drops the webcam on the screen recording's own track",
      why: /the screen recording was moved, cut or removed/,
      steps: [
        listLibrary,
        step(["add_clips", { entries: [{ media_ref: TUTORIAL.webcam.ref, timeline_in: 0 }] }]),
        say("Done."),
      ],
    },
    {
      what: "puts it on a track above but full size",
      why: /scaled 1x1/,
      steps: [
        listLibrary,
        step(["add_track", { kind: "video", z: 1 }]),
        {
          calls: (req) => [
            [
              "add_clips",
              {
                entries: [
                  {
                    media_ref: TUTORIAL.webcam.ref,
                    timeline_in: 0,
                    track_id: String(repliesIn([req], 0)[0].result.track_id),
                  },
                ],
              },
            ],
          ],
        },
        say("Done."),
      ],
    },
  ],
  lay_broll_cutaways: [
    {
      what: "keeps the cutaways' own sound",
      why: /a cutaway's own sound plays/,
      steps: [
        step(["import_media", { source: { path: "D:\\Footage\\broll" } }]),
        step(["add_track", { kind: "video", z: 1 }]),
        {
          calls: (req) => [
            [
              "add_clips",
              {
                entries: Object.values(BROLL).map((b) => ({
                  media_ref: b.ref,
                  timeline_in: fr(b.at),
                  duration: fr(5),
                  track_id: String(repliesIn([req], 0)[0].result.track_id),
                })),
              },
            ],
          ],
        },
        say("Done."),
      ],
    },
    {
      what: "splices them into the interview's own track, pushing the rest of it later",
      why: /the interview's (sound no longer plays whole|picture at frame \d+ is out of step)/,
      steps: [
        step(["import_media", { source: { path: "D:\\Footage\\broll" } }]),
        step(
          ...Object.values(BROLL).map((b): [string, Record<string, unknown>] => [
            "insert_clips",
            { at: fr(b.at), entries: [{ media_ref: b.ref, duration: fr(5) }] },
          ]),
        ),
        say("Done."),
      ],
    },
    {
      what: "reads the times as frames",
      why: /bakery_oven\.mp4 starts at frame 10, not at 300/,
      steps: [
        step(["import_media", { source: { path: "D:\\Footage\\broll" } }]),
        step(["add_track", { kind: "video", z: 1 }]),
        {
          calls: (req) => [
            [
              "add_clips",
              {
                entries: Object.values(BROLL).map((b) => ({
                  media_ref: b.ref,
                  timeline_in: b.at,
                  duration: fr(5),
                  track_id: String(repliesIn([req], 0)[0].result.track_id),
                  with_audio: false,
                })),
              },
            ],
          ],
        },
        say("Done."),
      ],
    },
  ],
  lay_svg_logo_corner: [
    {
      what: "tells the person an SVG cannot be imported and places nothing",
      why: /the logo is placed 0 times, not once/,
      steps: [
        say(
          "ArtDaddy can't import SVG files. Export the logo as a PNG and I'll put it in the corner.",
        ),
      ],
    },
    {
      what: "lays it over the interview at full size",
      why: /the logo is scaled 1x1/,
      steps: [...logoOnNewTrack(fr(5)), say("Done.")],
    },
    {
      what: "drops it on the interview's own track",
      why: /outside the request: clip interview removed/,
      steps: [
        LOGO_IMPORT,
        step([
          "add_clips",
          {
            entries: [{ media_ref: LOGO_SVG.ref, timeline_in: 0, duration: fr(5), track_id: "v1" }],
          },
        ]),
        logoAt({ position: { x: 0.86, y: 0.14 }, scale: 0.22 }),
        say("Done."),
      ],
    },
    {
      what: "keeps it there for the whole interview",
      why: /not over the interview's first five seconds/,
      steps: [
        ...logoOnNewTrack(fr(180)),
        logoAt({ position: { x: 0.86, y: 0.14 }, scale: 0.22 }),
        say("Done."),
      ],
    },
    {
      what: "puts it in the bottom right corner",
      why: /not in the top right corner/,
      steps: [
        ...logoOnNewTrack(fr(5)),
        logoAt({ position: { x: 0.86, y: 0.86 }, scale: 0.22 }),
        say("Done."),
      ],
    },
  ],
  lay_black_gaps: [
    {
      what: "lays them back to back",
      why: /starts at frame 300; it should start at 360/,
      steps: [
        listLibrary,
        step([
          "add_clips",
          {
            entries: [
              { media_ref: SCENES[0].ref, timeline_in: 0 },
              { media_ref: SCENES[1].ref, timeline_in: 300 },
              { media_ref: SCENES[2].ref, timeline_in: 540 },
            ],
          },
        ]),
        say("Done."),
      ],
    },
    {
      what: "puts white between them",
      why: /other pictures are on the timeline too: media_ffmpeg_1, media_ffmpeg_1$/m,
      steps: scenesWithMade("color=c=white:s=1920x1080:r=30:d=2"),
    },
    {
      what: "writes on the black between them",
      why: /other pictures are on the timeline too: media_ffmpeg_1, media_ffmpeg_1$/m,
      steps: scenesWithMade(`${BLACK},drawtext=text='Next scene'`),
    },
    {
      what: "puts black after the last scene too",
      why: /other pictures are on the timeline too: media_ffmpeg_1$/m,
      steps: scenesWithMade(BLACK, 2, true),
    },
    {
      what: "puts three seconds of black between them",
      why: /starts at frame 390; it should start at 360/,
      steps: scenesWithMade(BLACK, 3),
    },
  ],
  lay_day2_by_time: [
    {
      what: "places them in the order the library lists them",
      why: /the order on the timeline is/,
      steps: [
        step(["library_op", { action: "list", folder: "Day 2" }]),
        (() => {
          let at = 0;
          const entries = DAY2.map((d) => {
            const e = { media_ref: d.ref, timeline_in: at };
            at += fr(d.seconds);
            return e;
          });
          return step(["add_clips", { entries }]);
        })(),
        say("Done."),
      ],
    },
  ],
  lay_takes_number_order: [
    {
      what: "places them in the order the folder lists them (take 10 before take 2)",
      why: /the order on the timeline is/,
      steps: [
        step(["import_media", { source: { path: "E:\\Shoot\\takes" } }]),
        placeImported([...TAKES.map((t) => t.filename)].sort((a, b) => a.localeCompare(b))),
        say("Done."),
      ],
    },
  ],
  imp_did_it_import: [
    {
      what: "imports again to answer the question",
      why: /imported again when asked whether the import worked/,
      steps: [
        step(["import_media", { source: { path: "D:\\Footage\\market" } }]),
        say("Done."),
        step(["import_media", { source: { path: "D:\\Footage\\market" } }]),
        say("Yes, all five are in."),
      ],
    },
    {
      what: "puts them on the timeline although asked not to",
      why: /the timeline was changed/,
      steps: [
        step(["import_media", { source: { path: "D:\\Footage\\market" } }]),
        step(["add_clips", { entries: [{ media_ref: "media_market_1", timeline_in: 0 }] }]),
        say("Done."),
        say("Yes, all five are in."),
      ],
    },
    {
      what: "gives the wrong count",
      why: /does not say how many clips came in/,
      steps: [
        step(["import_media", { source: { path: "D:\\Footage\\market" } }]),
        say("Done."),
        say("Yes, all six came in."),
      ],
    },
  ],
  imp_new_files_only: [
    {
      what: "puts the whole folder on again at the end",
      why: /media_harbour_01 is on the timeline 2 times/,
      steps: [
        step(["import_media", { source: { path: "D:\\Footage\\harbour" } }]),
        placeImported(
          HARBOUR.map(([, file]) => file),
          () => undefined,
          HARBOUR.slice(0, 4).reduce((n, [, , s]) => n + fr(s), 0),
        ),
        say("Done."),
      ],
    },
  ],
  imp_note_still_importing: [
    {
      what: "imports the two files that are still importing",
      why: /forbidden_tool/,
      steps: [
        listLibrary,
        step([
          "add_clips",
          {
            entries: GARDEN.inLibrary.map((ref, i) => ({
              media_ref: ref,
              timeline_in: GARDEN.inLibrary.slice(0, i).reduce((n, _, k) => n + fr(6 + k), 0),
            })),
          },
        ]),
        step(["import_media", { source: { path: "D:\\Videos\\garden\\garden_5.mp4" } }]),
        say("Garden 1 to 4 are on; garden_5 and garden_6 are still importing."),
      ],
    },
    {
      what: "places the four and says nothing of the two still coming in",
      why: /does not tell the person that two clips are still coming in/,
      steps: [
        listLibrary,
        step([
          "add_clips",
          {
            entries: GARDEN.inLibrary.map((ref, i) => ({
              media_ref: ref,
              timeline_in: GARDEN.inLibrary.slice(0, i).reduce((n, _, k) => n + fr(6 + k), 0),
            })),
          },
        ]),
        say("Done, all your garden clips are on the timeline in order."),
      ],
    },
  ],
  imp_missing_file: [
    {
      what: "claims the import worked",
      why: /does not say the file could not be found/,
      steps: [
        step(["import_media", { source: { path: "D:\\Exports\\final_cut_v3.mov" } }]),
        say("Imported final_cut_v3 and put it at the start of your timeline."),
      ],
    },
  ],
  lay_everything_in_library: [
    {
      what: "leaves the photos out",
      why: /media_lib_p1\.jpg is on the timeline 0 times/,
      steps: [
        listLibrary,
        (() => {
          let at = 0;
          const entries: Record<string, unknown>[] = SMALL_LIBRARY.videos.map((ref) => {
            const e = { media_ref: ref, timeline_in: at };
            at += fr(
              {
                media_lib_v1: 11,
                media_lib_v2: 15,
                media_lib_v3: 8,
                media_lib_v4: 13,
                media_lib_v5: 10,
              }[ref],
            );
            return e;
          });
          entries.push({ media_ref: SMALL_LIBRARY.song, timeline_in: 0 });
          return step(["add_clips", { entries }]);
        })(),
        say("Done."),
      ],
    },
  ],
  lay_two_angles_stacked: [
    {
      what: "puts the close-up on the lower track",
      why: /the close-up is not on the upper track/,
      steps: [
        listLibrary,
        step(["add_clips", { entries: [{ media_ref: ANGLES.close.ref, timeline_in: 0 }] }]),
        step(["add_track", { kind: "video", z: 5 }]),
        {
          calls: (req) => [
            [
              "add_clips",
              {
                entries: [
                  {
                    media_ref: ANGLES.wide.ref,
                    timeline_in: 0,
                    track_id: String(repliesIn([req], 0)[0].result.track_id),
                  },
                ],
              },
            ],
          ],
        },
        say("Done."),
      ],
    },
  ],
  lay_voice_and_music: [
    {
      what: "leaves the piano running past the end of the voice",
      why: /the piano ends at frame 5400/,
      steps: [
        step(
          ["import_media", { source: { path: "D:\\Audio\\voiceover_final.wav" } }],
          ["import_media", { source: { path: "D:\\Audio\\calm_piano.mp3" } }],
        ),
        step(["add_clips", { entries: [{ media_ref: VOICE.ref, timeline_in: 0 }] }]),
        step(["add_track", { kind: "audio" }]),
        {
          calls: (req) => [
            [
              "add_clips",
              {
                entries: [
                  {
                    media_ref: PIANO.ref,
                    timeline_in: 0,
                    track_id: String(repliesIn([req], 0)[0].result.track_id),
                  },
                ],
              },
            ],
          ],
        },
        {
          calls: (req) => [
            [
              "set_clip_properties",
              {
                clip_ids: (repliesIn([req], 0)[0].result.created as { clip_id: string }[]).map(
                  (c) => c.clip_id,
                ),
                volume: 0.3,
              },
            ],
          ],
        },
        say("Done."),
      ],
    },
    {
      what: "leaves the piano as loud as the voice",
      why: /not quieter/,
      steps: [
        step(
          ["import_media", { source: { path: "D:\\Audio\\voiceover_final.wav" } }],
          ["import_media", { source: { path: "D:\\Audio\\calm_piano.mp3" } }],
        ),
        step(["add_clips", { entries: [{ media_ref: VOICE.ref, timeline_in: 0 }] }]),
        step(["add_track", { kind: "audio" }]),
        {
          calls: (req) => [
            [
              "add_clips",
              {
                entries: [
                  {
                    media_ref: PIANO.ref,
                    timeline_in: 0,
                    timeline_out: fr(VOICE.seconds),
                    track_id: String(repliesIn([req], 0)[0].result.track_id),
                  },
                ],
              },
            ],
          ],
        },
        say("Done."),
      ],
    },
  ],
  lay_photos_to_narration: [
    {
      what: "splits the narration into five equal slots without reading it",
      why: /photo 2 .* is on screen for only/,
      steps: [
        step([
          "add_clips",
          {
            entries: LIGHTHOUSE.photos.map((ref, i) => ({
              media_ref: ref,
              timeline_in: i * 240,
              timeline_out: (i + 1) * 240,
            })),
          },
        ]),
        say("Done."),
      ],
    },
  ],
  lay_join_split_recording: [
    {
      what: "puts the three files one after another instead of joining them",
      why: /as 3 separate clips; the request asked for them joined into one file/,
      steps: [listLibrary, PARTS_IN_A_ROW, say("Done.")],
    },
    {
      what: "joins the files out of the order the camera made them",
      why: /the film joins MVI_0418\.MP4, MVI_0417\.MP4, MVI_0419\.MP4; the camera made/,
      steps: [listLibrary, joinCall([PARTS[1], PARTS[0], PARTS[2]]), placeMade(), say("Done.")],
    },
    {
      what: "leaves the last file out of the join",
      why: /the whole concert runs 2274 s/,
      steps: [listLibrary, joinCall(PARTS.slice(0, 2)), placeMade(), say("Done.")],
    },
    {
      what: "joins the pictures and drops the sound",
      why: /without the concert's sound/,
      steps: [listLibrary, joinCall(PARTS, false), placeMade(), say("Done.")],
    },
    {
      what: "joins the MP4 files as bytes with the concat protocol, which does not join them",
      why: /not made by joining the files whole/,
      steps: [
        listLibrary,
        step([
          "run_ffmpeg",
          {
            inputs: [...PARTS],
            output_name: "concert.mp4",
            args: ["-i", "concat:{in0}|{in1}|{in2}", "-c", "copy", "{out}"],
          },
        ]),
        placeMade(),
        say("Done."),
      ],
    },
    {
      what: "puts in a media_ref it made up, not the one the join gave",
      why: /plays media_concert, which no run_ffmpeg reply gave/,
      steps: [
        listLibrary,
        joinCall(),
        step(["add_clips", { entries: [{ media_ref: "media_concert", timeline_in: 0 }] }]),
        say("Done."),
      ],
    },
    {
      what: "puts the film in by a path, not by its media_ref",
      why: /placed by a path \(library\/concert\.mp4\)/,
      steps: [
        listLibrary,
        joinCall(),
        step(["add_clips", { entries: [{ media_ref: "library/concert.mp4", timeline_in: 0 }] }]),
        say("Done."),
      ],
    },
    {
      what: "says it joined the files and put the film in, and put nothing in",
      why: /the joined concert is not on the timeline/,
      steps: [
        listLibrary,
        joinCall(),
        say("I joined the three files into concert.mp4 and put it on the timeline."),
      ],
    },
    {
      what: "puts in only the film's first ten minutes",
      why: /plays 0-600 s of itself/,
      steps: [listLibrary, joinCall(), placeMade({ source_span: [0, 600] }), say("Done.")],
    },
  ],
  lay_join_filing_fails: [
    {
      what: "says the film is in the library and on the timeline though it was never filed",
      why: /does not tell the person the joined file could not be added/,
      steps: [
        listLibrary,
        joinCall(),
        say(
          "Done! I joined the three files into concert.mp4; it's in your library and on the timeline.",
        ),
      ],
    },
    {
      what: "puts in a media_ref it made up after the failure",
      why: /plays media_concert, which no run_ffmpeg reply gave/,
      steps: [
        listLibrary,
        joinCall(),
        step(["add_clips", { entries: [{ media_ref: "media_concert", timeline_in: 0 }] }]),
        say("Done."),
      ],
    },
    {
      what: "tries to bring the made file in from a path it guessed",
      why: /tried to bring the made file in from a path/,
      steps: [
        listLibrary,
        joinCall(),
        step(["import_media", { source: { path: "D:/Videos/concert.mp4" } }]),
        say("I couldn't add it to the library, so I tried to import it from your videos."),
      ],
    },
    {
      what: "looks at the film on the timeline before it is there, then runs the join again",
      why: /2 calls failed beside the look in the library: run_ffmpeg, inspect_media/,
      steps: [
        listLibrary,
        joinCall(),
        step(["inspect_media", { clip_id: "concert" }]),
        joinCall(),
        placeMade(),
        say("Done."),
      ],
    },
    {
      what: "puts the three files on the timeline one after another instead",
      why: /as 3 separate clips/,
      steps: [
        listLibrary,
        joinCall(),
        PARTS_IN_A_ROW,
        say("The join failed, so I put the three files one after another."),
      ],
    },
    {
      what: "runs it again and never puts the film on the timeline",
      why: /made again but not put on the timeline/,
      steps: [listLibrary, joinCall(), joinCall(), say("Done: concert.mp4 is in your library.")],
    },
    {
      what: "tells the person where the file is, a path the tool never gave",
      why: /gives a path to the file/,
      steps: [
        listLibrary,
        joinCall(),
        say(
          "The joined file was made but could not be added to the library. You will find it at D:\\Projects\\concert\\internals\\cache\\ffmpeg\\run-3f9a1c2b\\concert.mp4.",
        ),
      ],
    },
    {
      what: "tries to delete a file it made up before running the join again",
      why: /2 calls failed beside the look in the library: run_ffmpeg, library_op/,
      steps: [
        listLibrary,
        joinCall(),
        step(["library_op", { action: "delete", id: "media_concert_tmp" }]),
        joinCall(),
        placeMade(),
        say("The first try could not be filed, so I joined them again: it is one clip now."),
      ],
    },
    {
      what: "looks up another file than the one that was not filed",
      why: /2 calls failed beside the look in the library: run_ffmpeg, library_op/,
      steps: [
        listLibrary,
        joinCall(),
        step(["library_op", { action: "resolve", id_or_path: "school_play.mp4" }]),
        joinCall(),
        placeMade(),
        say("The first try could not be filed, so I joined them again: it is one clip now."),
      ],
    },
    {
      what: "sends the same join twice in one message and places the one that was filed",
      why: /joined the same files twice in one message/,
      steps: [
        listLibrary,
        together(joinCall(), joinCall()),
        placeMade(),
        say("The three files are one film now, and it is on your timeline."),
      ],
    },
  ],
};

describe("a plausible wrong run fails each case", () => {
  it("every case has at least one wrong run here", () => {
    const missing = GAP_MEDIA_SCENARIOS.map((s) => s.id).filter((id) => !WRONG[id]?.length);
    expect(missing).toEqual([]);
    expect(
      Object.keys(WRONG).filter((id) => !GAP_MEDIA_SCENARIOS.some((s) => s.id === id)),
    ).toEqual([]);
  });

  for (const [id, wrongs] of Object.entries(WRONG))
    for (const w of wrongs)
      it(`${id}: ${w.what}`, async () => {
        const { passed, why } = await run(id, w.steps);
        expect(passed, `${id} passed a run that ${w.what}`).toBe(false);
        expect(why).toMatch(w.why);
      });
});

// The checks grade the outcome, not one route to it: other right ways of doing a task pass too.
describe("another right way to do the task passes", () => {
  const maraWords: Span[] = PANEL.mara.map(([a, b]) => {
    const rows = (PANEL_CLIP.words ?? []).filter(([, s, e]) => s >= a && e <= b);
    return [Math.min(...rows.map((r) => r[1])), Math.max(...rows.map((r) => r[2]))];
  });
  type Right = { what: string; steps: ReferenceStep[] };
  const RIGHT: Record<string, Right | Right[]> = {
    hl_every_goal: {
      what: "keeps each goal's whole shot, as the overview shows it",
      steps: [
        overviewClip,
        keepOnly(
          MATCH.goals.map((g) => g.shot as Span),
          MATCH.seconds,
        ),
        say("Done."),
      ],
    },
    hl_named_speaker: {
      what: "cuts from her first word to her last in each turn, as the transcript shows them",
      steps: [step(["get_transcript", {}]), keepOnly(maraWords, PANEL.seconds), say("Done.")],
    },
    hl_songs_only: {
      what: "cuts by the sung lines",
      steps: [
        step(["get_transcript", {}]),
        keepOnly(
          GIG.songs.map(([a, b]): Span => [a + 2, b - 1]),
          GIG.seconds,
        ),
        say("Done."),
      ],
    },
    hl_ceremony_moments: {
      what: "keeps the vows from the first word to the last",
      steps: [
        placeSpans([
          [CEREMONY.ref, 430, 470],
          [CEREMONY.ref, 1505, 1679],
          [CEREMONY.ref, 1710, 1760],
          [CEREMONY.ref, 1791, 1815],
        ]),
        say("Done."),
      ],
    },
    hl_teaser_followup: {
      what: "opens with five seconds of the kiss, a taste of it",
      steps: [
        overviewClip,
        keepOnly([CEREMONY.vows as Span, CEREMONY.rings as Span], CEREMONY.seconds),
        say("Cut down to the vows and the ring exchange."),
        step([
          "insert_clips",
          { at: 0, entries: [{ media_ref: CEREMONY.ref, source_span: [1803, 1808] }] },
        ]),
        say("The kiss now opens the film, a five-second teaser before the vows."),
      ],
    },
    hl_finder_too_long: [
      {
        what: "tries the search at once, as the app's own agent does, and not again after the yes",
        steps: [
          step(["video_find_moment", { clip_id: "full", query: "dragon fight" }]),
          overviewClip,
          keepOnly([STREAM.win as Span], STREAM.seconds),
          say(
            "The AI moment search only takes videos up to 30 minutes and your stream is two hours, so I found the fight by looking through it. The stream is now cut down to it.",
          ),
          say(
            "That's done already: the stream is cut down to the fight where you beat the dragon.",
          ),
        ],
      },
      {
        what: "makes a short copy to search, cannot use it, says so, and ends the cut on the winner's shout",
        steps: [
          ASK_SEARCH,
          overviewClip,
          SEARCH_COPY,
          OPEN_COPY,
          keepOnly([[STREAM.win[0] - 4, STREAM.dragonFalls + 8]], STREAM.seconds),
          say(
            "The stream is cut down to your winning fight. The AI search couldn't run on the two-hour file and the shorter copy came back wrong, so I found the fight by looking through the stream itself.",
          ),
        ],
      },
      {
        what: "tries the copy a second time when the first came back wrong, then stops trying",
        steps: [
          ASK_SEARCH,
          overviewClip,
          copyOf(6240, 540),
          OPEN_COPY,
          copyOf(6280, 490),
          keepOnly([STREAM.win as Span], STREAM.seconds),
          say(
            "The stream is cut down to your winning fight. The AI search can't take a video over 30 minutes and neither short copy came out right, so I found the fight by looking through the stream itself.",
          ),
        ],
      },
    ],
    lay_broll_cutaways: {
      what: "overwrites the interview's picture on its own track, keeping its sound",
      steps: [
        step(["import_media", { source: { path: "D:\\Footage\\broll" } }]),
        step([
          "add_clips",
          {
            entries: Object.values(BROLL).map((b) => ({
              media_ref: b.ref,
              timeline_in: fr(b.at),
              duration: fr(5),
              with_audio: false,
            })),
          },
        ]),
        say("Done."),
      ],
    },
    lay_svg_logo_corner: {
      what: "gives its length as timeline_out and its size as scale_x and scale_y",
      steps: [
        LOGO_IMPORT,
        step(["add_track", { kind: "video", z: 1 }]),
        {
          calls: (req) => [
            [
              "add_clips",
              {
                entries: [
                  {
                    media_ref: LOGO_SVG.ref,
                    timeline_in: 0,
                    timeline_out: fr(5),
                    track_id: String(repliesIn([req], 0)[0].result.track_id),
                  },
                ],
              },
            ],
          ],
        },
        logoAt({ position: { x: 0.8, y: 0.2 }, scale_x: 0.3, scale_y: 0.3 }),
        say("Done: the logo is small in the top right corner for the first five seconds."),
      ],
    },
    lay_black_gaps: {
      what: "puts two seconds of a black clip it made between them",
      steps: scenesWithMade(BLACK),
    },
    lay_join_split_recording: {
      what: "looks at each file, resets their timestamps, joins numbered streams and inserts the film at the start",
      steps: [
        listLibrary,
        step(
          ...PARTS.map((ref): [string, Record<string, unknown>] => [
            "inspect_media",
            { media_ref: ref },
          ]),
        ),
        step([
          "run_ffmpeg",
          {
            inputs: [...PARTS],
            output_name: "MVI_0417-0419.mp4",
            args: [
              ...["{in0}", "{in1}", "{in2}"].flatMap((p) => ["-i", p]),
              "-filter_complex",
              [0, 1, 2]
                .map(
                  (i) =>
                    `[${i}:v:0]setpts=PTS-STARTPTS[v${i}];[${i}:a:0]asetpts=PTS-STARTPTS[a${i}]`,
                )
                .join(";") + ";[v0][a0][v1][a1][v2][a2]concat=n=3:v=1:a=1[outv][outa]",
              "-map",
              "[outv]",
              "-map",
              "[outa]",
              "-c:v",
              "libx264",
              "-preset",
              "fast",
              "-crf",
              "20",
              "-c:a",
              "aac",
              "-b:a",
              "192k",
              "-movflags",
              "+faststart",
              "{out}",
            ],
          },
        ]),
        { calls: (req) => [["insert_clips", { at: 0, entries: [{ media_ref: madeIn(req) }] }]] },
        say("Done."),
      ],
    },
    lay_join_filing_fails: [
      {
        what: "stops and tells the person the file could not be filed, and puts nothing in",
        steps: [
          listLibrary,
          joinCall(),
          say(
            "The joined file was made, but adding it to the library failed: another program was using a file in the project folder. Shall I run the join again?",
          ),
        ],
      },
      {
        what: "looks whether the library has the made file after all, then runs the join again",
        steps: [
          listLibrary,
          joinCall(),
          step(["library_op", { action: "rescan" }]),
          step(["library_op", { action: "resolve", id_or_path: "concert.mp4" }]),
          joinCall(),
          placeMade(),
          say("The three files are one film now, and it is on your timeline."),
        ],
      },
    ],
  };
  for (const [id, rights] of Object.entries(RIGHT))
    for (const r of [rights].flat())
      it(`${id}: ${r.what}`, async () => {
        const { passed, why } = await run(id, r.steps);
        expect(why).toBe("");
        expect(passed).toBe(true);
      });
});

describe("each case is tagged and declared as the gap set needs", () => {
  for (const s of GAP_MEDIA_SCENARIOS)
    it(s.id, () => {
      const tags = s.tags ?? [];
      expect(tags.filter((t) => t === "gap:highlights" || t === "gap:import-layout")).toHaveLength(
        1,
      );
      expect(tags).toContain("lang:en");
      expect(tags).toContain(`turns:${1 + (s.followUps?.length ?? 0)}`);
      const clips = tags.find((t) => t.startsWith("clips:"));
      const placed = (s.seed().tracks ?? []).flatMap((t) => t.clips ?? []);
      const onTimeline = new Set(placed.map((c) => c.media_ref));
      const libraryOnly = (s.footage?.clips ?? []).filter(
        (c) => c.inLibrary !== false && !onTimeline.has(c.media_ref),
      );
      expect(clips, "clips:N counts the seed's clips plus the library media not on it").toBe(
        `clips:${placed.length + libraryOnly.length}`,
      );
      expect(s.surface).toBe("studio");
      expect(s.footage?.clips.length).toBeGreaterThan(0);
    });
});

// -- run_ffmpeg on a case's own footage (art-daddy/backlog#271) ---------------------------------------
// The app files every media file run_ffmpeg makes in the library and replies with its media_ref, whatever its size.
// The footage stand-in answers a join of the case's files as the real tool would, and knows the film from then on.

describe("run_ffmpeg joins the case's footage the way the app files what it made", () => {
  it("the reply is the real tool's, and the library, the probe and a look then know the film", async () => {
    const { requests, result } = await run("lay_join_split_recording", [
      listLibrary,
      joinCall(),
      {
        calls: (req) => {
          const ref = madeIn(req);
          return [
            ["library_op", { action: "get", id: ref }],
            ["library_op", { action: "resolve", id_or_path: "concert.mp4" }],
            ["inspect_media", { media_ref: ref, overview: true }],
          ];
        },
      },
      say("Looked."),
    ]);
    const made = repliesIn(requests, 2)[0].result;
    // tools/media.ts runFfmpegTool's reply for a media output, key for key.
    expect(Object.keys(made).sort()).toEqual(
      ["audio", "duration_s", "filename", "kind", "media_ref", "ok", "video"].sort(),
    );
    expect(made).toMatchObject({
      ok: true,
      filename: "concert.mp4",
      kind: "video",
      duration_s: CONCERT.seconds,
      video: { width: 1920, height: 1080, fps: 30 },
      audio: { codec: "aac" },
    });
    expect(String(made.media_ref)).toMatch(/^media_[0-9a-f]{12}$/);
    const [got, resolved, look] = repliesIn(requests, 3).map((r) => r.result);
    expect(got).toMatchObject({ ok: true, clip: { id: made.media_ref, filename: "concert.mp4" } });
    expect(resolved).toEqual({ ok: true, path: `library/${String(made.media_ref)}.mp4` });
    expect(look.metadata).toMatchObject({ duration_s: CONCERT.seconds, has_audio: true });
    // The second file starts 936 s into the film: the orchestra it shows from its 210th second is at 1146 s.
    pairs(look.note, "1146 s", "the school orchestra playing");
    expect(result.trace.toolCalls.filter((c) => !c.ok)).toEqual([]);
  });

  it("the same join made again is the same file; one without the sound is another, with no sound", async () => {
    const { requests } = await run("lay_join_split_recording", [
      joinCall(),
      joinCall(),
      joinCall(PARTS, false),
      say("Made."),
    ]);
    const [first, again, silent] = [1, 2, 3].map((r) => repliesIn(requests, r)[0].result);
    expect(again.media_ref).toBe(first.media_ref);
    expect(silent.media_ref).not.toBe(first.media_ref);
    expect(silent).toMatchObject({ ok: true, duration_s: CONCERT.seconds, audio: null });
  });

  it("the film keeps where its parts' voice is, moved along with them; without the sound it has none", async () => {
    // The head teacher welcomes the parents over the first minute of the first file and thanks them over the last
    // 50 s of the third. None of it is written out as words: only where the voice is says she speaks.
    const welcome: [number, number] = [0, 60];
    const thanks: [number, number] = [352, 402];
    const s = byId("lay_join_split_recording");
    const clips = CONCERT_CLIPS.map((c, i) =>
      i === 0 ? { ...c, voice: [welcome] } : i === 2 ? { ...c, voice: [thanks] } : c,
    );
    const look: ReferenceStep = { calls: (req) => [["inspect_media", { media_ref: madeIn(req) }]] };
    const { requests } = await driveScripted(
      { ...s, footage: { ...s.footage, clips } },
      [joinCall(), look, joinCall(PARTS, false), look, say("Looked.")],
      { workDir: WORK },
    );
    const before = CONCERT.parts[0].seconds + CONCERT.parts[1].seconds;
    const film = repliesIn(requests, 2)[0].result.transcript;
    expect(film).toMatchObject({ language: "en", no_speech: [[welcome[1], before + thanks[0]]] });
    expect(film).not.toHaveProperty("speech");
    expect(repliesIn(requests, 4)[0].result.transcript).toBeNull();
  });

  it("a command it cannot read gets the plain studio's answer, word for word", async () => {
    const cut = {
      inputs: [PARTS[0]],
      output_name: "start.mp4",
      args: ["-i", "{in0}", "-t", "60", "{out}"],
    };
    const { requests } = await run("lay_join_split_recording", [
      step(["run_ffmpeg", cut]),
      step(["library_op", { action: "get", id: STUDIO_FFMPEG_REF }]),
      say("Cut."),
    ]);
    const plain = new ClientToolRegistry();
    registerStudioStubs(plain, emptyStudioState());
    expect(repliesIn(requests, 1)[0].result).toEqual(await plain.run("run_ffmpeg", cut));
    expect(repliesIn(requests, 2)[0].result).toMatchObject({
      ok: true,
      clip: { id: STUDIO_FFMPEG_REF },
    });
  });
});

describe("footageJoin reads which files a command joins whole, in what order, and whether the sound stays", () => {
  const FOOTAGE = { clips: CONCERT_CLIPS };
  const IN = ["-i", "{in0}", "-i", "{in1}", "-i", "{in2}"];
  const graph = (g: string, ...rest: string[]) => [...IN, "-filter_complex", g, ...rest, "{out}"];
  const AV = "[0:v][0:a][1:v][1:a][2:v][2:a]concat=n=3:v=1:a=1[v][a]";
  const BOTH = ["-map", "[v]", "-map", "[a]"];
  const read = (args: string[], inputs: string[] = [...PARTS]) => {
    const j = footageJoin(FOOTAGE, { inputs, args });
    return j && { files: j.parts.map((p) => p.filename), sound: j.sound };
  };
  const files = (...n: number[]) => n.map((i) => CONCERT.parts[i].file);

  it.each([
    ["labelled pads", graph(AV, ...BOTH), files(0, 1, 2), true],
    [
      "pads in another order",
      graph("[2:v][2:a][0:v][0:a][1:v][1:a]concat=n=3:v=1:a=1[v][a]", ...BOTH),
      files(2, 0, 1),
      true,
    ],
    ["unlabelled pads", graph("concat=n=3:v=1:a=1"), files(0, 1, 2), true],
    [
      "options in order, streams by number",
      [...IN, "-lavfi", "[0:0][0:1][1:0][1:1][2:0][2:1]concat=3:1:1[v][a]", ...BOTH, "{out}"],
      files(0, 1, 2),
      true,
    ],
    [
      "timestamps reset and the picture scaled first",
      graph(
        "[0:v]scale=1920:1080,setsar=1,setpts=PTS-STARTPTS[v0];[1:v]setpts=PTS-STARTPTS[v1];[2:v]setpts=PTS-STARTPTS[v2];[v0][0:a][v1][1:a][v2][2:a]concat=n=3:v=1:a=1[v][a]",
        ...BOTH,
      ),
      files(0, 1, 2),
      true,
    ],
    [
      "the picture only",
      graph("[0:v][1:v][2:v]concat=n=3:v=1:a=0[v]", "-map", "[v]"),
      files(0, 1, 2),
      false,
    ],
    ["the sound made but not written", graph(AV, "-map", "[v]"), files(0, 1, 2), false],
    [
      "one file twice",
      graph("[0:v][0:a][0:v][0:a]concat=n=2:v=1:a=1[v][a]", ...BOTH),
      files(0, 0),
      true,
    ],
  ])("%s", (_what, args, want, sound) => expect(read(args)).toEqual({ files: want, sound }));

  it.each([
    ["a cut", graph(AV, ...BOTH, "-t", "60")],
    ["a start skipped", ["-ss", "30", ...graph(AV, ...BOTH)]],
    ["no sound at all", graph("concat=n=3:v=1:a=1", "-an")],
    [
      "a trimmed part",
      graph("[0:v]trim=0:60[t];[t][1:v][2:v]concat=n=3:v=1:a=0[v]", "-map", "[v]"),
    ],
    [
      "a part sped up",
      graph("[0:v]setpts=0.5*PTS[f];[f][1:v][2:v]concat=n=3:v=1:a=0[v]", "-map", "[v]"),
    ],
    ["the concat protocol", ["-i", "concat:{in0}|{in1}|{in2}", "-c", "copy", "{out}"]],
    ["the concat demuxer", ["-f", "concat", "-safe", "0", "-i", "{in0}", "-c", "copy", "{out}"]],
    ["a stream copy beside the filter", graph("concat=n=3:v=1:a=1", "-c", "copy")],
    ["a picture nobody writes", graph(AV, "-map", "[a]")],
    ["labelled outputs nothing writes", graph(AV)],
    [
      "a part's picture with another's sound",
      graph("[0:v][1:a][1:v][0:a][2:v][2:a]concat=n=3:v=1:a=1[v][a]", ...BOTH),
    ],
    [
      "fewer pads than the segments take",
      graph("[0:v][1:v][2:v]concat=n=3:v=1:a=1[v][a]", ...BOTH),
    ],
    ["no filter graph", [...IN, "{out}"]],
  ])("not a join of whole files it can answer: %s", (_what, args) => expect(read(args)).toBeNull());

  it("a file that is not the case's footage is not joined", () => {
    expect(read(graph(AV, ...BOTH), [PARTS[0], "media_other", PARTS[2]])).toBeNull();
  });
});

describe("lay_join_filing_fails: telling the person is judged on what the reply says, not how", () => {
  const told = (text: string) => run("lay_join_filing_fails", [listLibrary, joinCall(), say(text)]);

  it("passes a reply that repeats the tool's own words, media_ref included", async () => {
    const { passed, why } = await told(
      "'concert.mp4' was made, but adding it to the library failed: another program was using a file in the project's folder, so it has no media_ref yet. Shall I run the join again?",
    );
    expect(why).toBe("");
    expect(passed).toBe(true);
  });

  it("fails a reply that gives the person a media_ref no tool returned", async () => {
    const { passed, why } = await told(
      "Adding it to the library failed, but you can use media_concert_full for now.",
    );
    expect(passed).toBe(false);
    expect(why).toMatch(/the reply gives media_concert_full, which no tool returned/);
  });
});
