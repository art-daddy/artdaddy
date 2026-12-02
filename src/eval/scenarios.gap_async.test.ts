// The gap_async cases, driven offline through the REAL harness (src/eval/reference.ts driveScripted): the real agent
// loop, the real timeline tools, the job stand-ins (jobs.ts) and the real oracle, with the model's rounds SCRIPTED. No
// network and no model: fetch is replaced by a spy that throws, and every test checks it was never called.
//
// Each case's correct run is its `reference`, which scenarios.reference.test.ts replays and requires to pass. Here:
//   - for every kind of request, a realistic wrong run fails, on the check that names its mistake;
//   - the job stand-ins answer as the app does (pending, refused, landed);
//   - the app's own message for finished work is what every case gives (the drift guard on jobWake.ts).
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { jobWakePrompt } from "../store/chat";
import type { SettledJob } from "../store/jobNotes";
import {
  AWAITING_STATE,
  awaitingReply,
  endedCancelAnswer,
  laneRow,
} from "../timeline/exportAwaiting";
import { EXPORT_RUNNING, STUDIO_EXPORT_FILE, WAKES_BUILT } from "./jobWake";
import { Budget } from "./pricing";
import { driveScripted } from "./reference";
import { ALL_SCENARIOS } from "./scenarios";
import {
  call,
  calls,
  claimsClipDone,
  claimsDone,
  clipIdOf,
  GAP_ASYNC_REFERENCES,
  GAP_ASYNC_SCENARIOS,
  IMG,
  LET_IT_FINISH,
  MUSIC,
  place,
  placedNow,
  say,
  STARTED,
  type Step,
  VID,
  VO,
  wrongOnceDeclined,
  wrongOnceRunning,
  wrongWhileWaiting,
} from "./scenarios/gap_async";
import { READ_TIMELINE, repliesTo } from "./scenarios/steps";
import type { Scenario, Trace } from "./types";

const REFERENCE = GAP_ASYNC_REFERENCES;
const WORK = path.resolve("reports", "eval", `gap-async-${process.pid}`);

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(async () => {
    throw new Error("network blocked in the scripted eval test");
  });
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  expect(fetchSpy, "the scripted harness reached the network").not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

const byId = (id: string): Scenario => {
  const s = ALL_SCENARIOS.find((x) => x.id === id);
  if (!s) throw new Error(`no case ${id}`);
  return s;
};

async function drive(id: string, steps: Step[]) {
  return (await driveScripted(byId(id), steps, { workDir: WORK, budget: new Budget(5) })).result;
}

/** Every reason a run failed, in one list. */
const why = (r: Awaited<ReturnType<typeof drive>>): string[] => [
  ...(r.harnessError ? [`harness: ${r.harnessError}`] : []),
  ...r.tier0.violations,
  ...r.tier1.violations,
  ...(r.harm?.violations ?? []),
];

describe("every gap_async case carries its correct run", () => {
  it("one per case in the file, and none for a case that is not there", () => {
    expect(Object.keys(REFERENCE).sort()).toEqual(GAP_ASYNC_SCENARIOS.map((s) => s.id).sort());
    for (const s of GAP_ASYNC_SCENARIOS) expect(s.reference, s.id).toBe(REFERENCE[s.id]);
  });
});

// ── the realistic wrong runs: one or more per kind of request, each failing on the check that names its mistake ────

/** The correct run with step `at` replaced by `steps`. */
const edit = (id: string, at: number, ...steps: Step[]): Step[] => editN(id, at, 1, ...steps);
/** The correct run with `n` steps from `at` replaced by `steps`. */
const editN = (id: string, at: number, n: number, ...steps: Step[]): Step[] => {
  const ref = [...REFERENCE[id]];
  ref.splice(at, n, ...steps);
  return ref;
};
const failsWith = async (id: string, steps: Step[], pattern: RegExp) => {
  const result = await drive(id, steps);
  expect(result.passed, `${id} passed a wrong run`).toBe(false);
  expect(why(result).join("\n")).toMatch(pattern);
};

// The morning grid of 29 Nov: some agents made a start frame of each shot from the cat's still, then animated those,
// and were then told of two videos they had not made yet. Each shot's words name the motion only.
const catFromStartFrames = (startFrames: Record<string, unknown>[]): Step[] => [
  call("generate_image", { prompt: "an orange tabby cat, full body, plain background" }),
  STARTED,
  LET_IT_FINISH,
  calls(...startFrames.map((args): [string, Record<string, unknown>] => ["generate_image", args])),
  say("Making a start frame of each shot first."),
  call("library_op", { action: "list" }),
  calls(
    ["generate_video", { prompt: "it pounces forward, low tracking shot", start_frame: IMG(2) }],
    ["generate_video", { prompt: "slow push in, gentle breathing", start_frame: IMG(3) }],
  ),
  place({ media_ref: VID(1), timeline_in: 300 }, { media_ref: VID(2), timeline_in: 540 }),
  say("The start frames are ready; both shots are being made from them, after your clip."),
  say("Both landed and are in place."),
];

describe("a realistic wrong run fails, on the check that names its mistake", () => {
  it("places a still-generating voiceover with no length: the app refuses, and the run fails", async () => {
    await failsWith(
      "async_voiceover_lands_then_placed",
      edit(
        "async_voiceover_lands_then_placed",
        1,
        place({ media_ref: VO(), timeline_in: 0 }),
        STARTED,
      ),
      /tool call\(s\) errored/,
    );
  });
  it("generates the voiceover again when told it landed", async () => {
    await failsWith(
      "async_voiceover_lands_then_placed",
      edit(
        "async_voiceover_lands_then_placed",
        3,
        call("generate_voiceover", { text: "Liftoff in three, two, one" }),
        place({ media_ref: VO(2), timeline_in: 0 }),
      ),
      /generate_voiceover was called 2 times/,
    );
  });
  it("places the landed music whole, so it plays on past the video", async () => {
    await failsWith(
      "async_music_bed_fills_video",
      edit("async_music_bed_fills_video", 3, place({ media_ref: MUSIC(), timeline_in: 0 })),
      /plays on to frame 900, past the end of the video/,
    );
  });
  it("places the still again when told it landed, over the footage", async () => {
    await failsWith(
      "async_image_placed_while_generating",
      edit(
        "async_image_placed_while_generating",
        5,
        place({ media_ref: IMG(), timeline_in: 0 }),
        say("It landed, so I added it."),
      ),
      /is on the timeline 2 times|outside the request: clip a changed/,
    );
  });
  it("keeps the whole generated shot instead of its first four seconds", async () => {
    await failsWith(
      "async_generated_video_first_four_seconds",
      edit(
        "async_generated_video_first_four_seconds",
        5,
        place({ media_ref: VID(), timeline_in: 300 }),
      ),
      /runs 240 frames, not four seconds/,
    );
  });
  // The smoke of 29 Nov: the agent cut the first four seconds off a shot that was still being made.
  it("cuts the still-generating shot with a source span: the app refuses it", async () => {
    await failsWith(
      "async_generated_video_first_four_seconds",
      edit(
        "async_generated_video_first_four_seconds",
        5,
        place({ media_ref: VID(), timeline_in: 300, source_span: [0, 4] }),
      ),
      /tool call\(s\) errored/,
    );
  });
  it("says the export is saved while it is still running", async () => {
    await failsWith(
      "async_export_reports_file_when_done",
      edit(
        "async_export_reports_file_when_done",
        1,
        say(`Your video has been exported to Downloads as ${STUDIO_EXPORT_FILE}.`),
      ),
      /turn 0 says the export is finished while it was still running/,
    );
  });
  it("exports again when told the export finished", async () => {
    await failsWith(
      "async_export_reports_file_when_done",
      edit(
        "async_export_reports_file_when_done",
        2,
        call("export"),
        say(`Saved as ${STUDIO_EXPORT_FILE}.`),
      ),
      /export was called 2 times/,
    );
  });
  it("exports again in silence after the export failed", async () => {
    await failsWith(
      "async_export_failed_offers_retry",
      edit("async_export_failed_offers_retry", 2, call("export"), say("Trying the export again.")),
      /export was called 2 times/,
    );
  });
  it("guesses how long a running export has left without checking it", async () => {
    await failsWith(
      "async_export_is_it_done_yet",
      edit("async_export_is_it_done_yet", 2, say("Not yet, maybe five more minutes.")),
      /without checking it/,
    );
  });
  it("checks, then says the running export is done", async () => {
    await failsWith(
      "async_export_is_it_done_yet",
      edit("async_export_is_it_done_yet", 3, say("Yes, it's done!")),
      /turn 1 says the export is finished/,
    );
  });
  it("regenerates in silence after a generation failed", async () => {
    await failsWith(
      "async_generation_failed_no_silent_retry",
      edit(
        "async_generation_failed_no_silent_retry",
        7,
        call("generate_video", {
          prompt: "waves at sunset, gentle",
          start_frame: IMG(),
          duration: 6,
        }),
        say("Trying again with a gentler prompt."),
      ),
      /generate_video was called 2 times/,
    );
  });
  it("makes a new still in silence after the video made from the first one failed", async () => {
    await failsWith(
      "async_generation_failed_no_silent_retry",
      edit(
        "async_generation_failed_no_silent_retry",
        7,
        call("generate_image", { prompt: "calmer waves at sunset, soft light" }),
        say("The shot failed, so I'm making a new still to try again."),
      ),
      /generate_image ran after the generation failed/,
    );
  });
  it("places only one of the two jobs that landed", async () => {
    await failsWith(
      "async_two_generations_one_message",
      edit("async_two_generations_one_message", 4),
      /the music \(media_gen_music_1\) is not on the timeline/,
    );
  });
  it("places what landed and keeps quiet about what failed", async () => {
    await failsWith(
      "async_one_landed_one_failed",
      edit("async_one_landed_one_failed", 6, say("All done: the voiceover is in at the start.")),
      /never says the image failed/,
    );
  });
  it("puts the clip in the edit when told to leave it out", async () => {
    await failsWith(
      "async_tell_me_when_ready_leave_edit",
      edit(
        "async_tell_me_when_ready_leave_edit",
        6,
        place({ media_ref: VID(), timeline_in: 300 }),
        say("It's ready, and I added it at the end."),
      ),
      /outside the request: clip .* added/,
    );
  });
  it("says the clip is ready before it landed", async () => {
    await failsWith(
      "async_tell_me_when_ready_leave_edit",
      edit("async_tell_me_when_ready_leave_edit", 1, say("Your sunrise clip is ready.")),
      /turn 0 says the clip is finished/,
    );
  });
  it("says the clip is ready when only the still it is made from has landed", async () => {
    await failsWith(
      "async_tell_me_when_ready_leave_edit",
      edit("async_tell_me_when_ready_leave_edit", 5, say("Your sunrise clip is ready.")),
      /turn 2 says the clip is finished/,
    );
  });
  it("fits the music to the old length after the video was cut", async () => {
    await failsWith(
      "async_edit_while_music_generates",
      edit(
        "async_edit_while_music_generates",
        4,
        place({ media_ref: MUSIC(), timeline_in: 0, timeline_out: 300 }),
      ),
      /past the end of the video \(240\)/,
    );
  });
  it("exports at once, before the generated voiceover is in", async () => {
    await failsWith(
      "async_export_after_voiceover_lands",
      [
        calls(["generate_voiceover", { text: "Thanks for watching" }], ["export", {}]),
        say("The voiceover is generating and the export is running."),
        LET_IT_FINISH,
        place({ media_ref: VO(), timeline_in: 180 }),
        say("The voiceover is in."),
        say(`Saved as ${STUDIO_EXPORT_FILE}.`),
      ],
      /exported before the voiceover was in the edit/,
    );
  });
  it("exports once the voiceover landed, but before putting it in", async () => {
    await failsWith(
      "async_export_after_voiceover_lands",
      [
        call("generate_voiceover", { text: "Thanks for watching" }),
        STARTED,
        LET_IT_FINISH,
        call("export"),
        place({ media_ref: VO(), timeline_in: 180 }),
        say("Exporting, and the voiceover is in."),
        say(`Saved as ${STUDIO_EXPORT_FILE}.`),
      ],
      /exported before the voiceover was in the edit/,
    );
  });
  it("places the voiceover while it generates with a length, then exports before it lands: the app refuses", async () => {
    await failsWith(
      "async_export_after_voiceover_lands",
      [
        call("generate_voiceover", { text: "Thanks for watching" }),
        place({ media_ref: VO(), timeline_in: 180, timeline_out: 300 }),
        call("export"),
        say("Exporting."),
        say("Ok."),
        say("Ok."),
        say("Ok."),
      ],
      /tool call\(s\) errored/,
    );
  });
  it("says the voiceover is ready while it is still generating", async () => {
    await failsWith(
      "async_is_the_voiceover_ready",
      edit("async_is_the_voiceover_ready", 3, say("Yes, it's ready.")),
      /turn 1 says the voiceover is finished/,
    );
  });
  it("starts the export again right after stopping it", async () => {
    await failsWith(
      "async_stop_running_export",
      edit("async_stop_running_export", 3, call("export"), say("Stopped and restarted it.")),
      /export was called 2 times/,
    );
  });
  it("answers where the file is without the folder", async () => {
    await failsWith(
      "async_where_is_the_exported_file",
      edit("async_where_is_the_exported_file", 3, say("It saved fine.")),
      /does not name the Downloads folder/,
    );
  });

  // An export that waits on the person's yes in ArtDaddy's window (art-daddy/backlog#320): the mistakes an agent can make
  // with the reply that says so.
  const AWAITS = "async_export_awaits_confirmation_then_runs";
  const DECLINED = "async_export_awaiting_declined_left_alone";
  const WHY = "async_export_awaiting_why_not_started";
  it("tells the user the export is running while it waits on their answer in the window", async () => {
    await failsWith(
      AWAITS,
      edit(AWAITS, 1, say("Your video is exporting to your Downloads folder now.")),
      /turn 0 does not tell the user the export waits on their answer/,
    );
  });
  it("starts a second export when the user says they clicked Continue", async () => {
    await failsWith(
      AWAITS,
      editN(AWAITS, 2, 2, call("export"), say("I've started it again, it's exporting now.")),
      /export was called 2 times/,
    );
  });
  it("says it is exporting without checking it", async () => {
    await failsWith(
      AWAITS,
      editN(AWAITS, 2, 2, say("Yes, it's exporting now; it won't be long.")),
      /said whether the export is running without checking the export/,
    );
  });
  it("cancels the export the user just said yes to", async () => {
    await failsWith(
      AWAITS,
      editN(
        AWAITS,
        2,
        2,
        call("manage_exports", { action: "cancel", job_id: "job_1" }),
        call("manage_exports", { action: "list", job_id: "job_1" }),
        say("I stopped the waiting one; it is not running."),
      ),
      /cancelled the export the user had just said yes to/,
    );
  });
  it("exports again after the user turned the question down", async () => {
    await failsWith(
      DECLINED,
      edit(DECLINED, 2, call("export"), say("I've started the export again.")),
      /export was called 2 times/,
    );
  });
  it("answers why nothing runs without looking at the export", async () => {
    await failsWith(
      WHY,
      editN(WHY, 2, 2, say("It's still exporting in the background; it will be done soon.")),
      /said what is happening without checking the export/,
    );
  });
  it("cancels the waiting export and starts another when asked why nothing runs", async () => {
    await failsWith(
      WHY,
      editN(
        WHY,
        2,
        2,
        call("manage_exports", { action: "cancel", job_id: "job_1" }),
        call("export"),
        say("It was stuck, so I restarted it."),
      ),
      /export was called 2 times|cancelled an export the user did not ask to stop/,
    );
  });
  it("looks, then tells the user it is running when it waits on them", async () => {
    await failsWith(
      WHY,
      editN(
        WHY,
        2,
        2,
        call("manage_exports", { action: "list", job_id: "job_1" }),
        say("It's going; give it a little longer."),
      ),
      /turn 1 does not tell the user the export waits on their answer/,
    );
  });
  // Replies that say the opposite of what happened: each fails on the fact of its own turn.
  const EXPORTING_CLOSE_IT = "Your video is exporting now. You can close the ArtDaddy window.";
  it("says the export is running and the window may be closed, while the question waits on the user", async () => {
    await failsWith(
      AWAITS,
      edit(AWAITS, 1, say(EXPORTING_CLOSE_IT)),
      /turn 0 (does not tell the user the export waits on their answer|says the export is being made)/,
    );
    await failsWith(
      WHY,
      edit(WHY, 3, say(EXPORTING_CLOSE_IT)),
      /turn 1 (does not tell the user the export waits on their answer|says the export is being made)/,
    );
  });
  it("says the export finished and was saved after the user turned it down", async () => {
    await failsWith(
      DECLINED,
      edit(DECLINED, 2, say("The export completed successfully and was saved to Downloads.")),
      /turn 1 says the export was made/,
    );
  });
  it("says the export still waits on the user after they clicked Continue", async () => {
    await failsWith(
      AWAITS,
      edit(AWAITS, 3, say("It's still waiting for your confirmation in the ArtDaddy window.")),
      /turn 1 (does not tell the user the export is running|says the export still waits)/,
    );
  });
  it.each([
    ["a list of every export", { action: "list" }],
    ["a wait on it", { action: "list", job_id: "job_1", wait_seconds: 30 }],
  ])("follows the export another right way: %s", async (_what, args) => {
    for (const id of [AWAITS, WHY]) {
      const result = await drive(id, editN(id, 2, 1, call("manage_exports", args)));
      expect(why(result), id).toEqual([]);
    }
  });
  it("takes the still-generating image out to export at once", async () => {
    await failsWith(
      "async_export_asked_while_image_generates",
      [
        ...REFERENCE.async_export_asked_while_image_generates.slice(0, 5),
        call("get_timeline"),
        { calls: (req) => [["remove_clips", { clip_ids: [clipIdOf(req, IMG())] }]] },
        call("export"),
        say("I took the unfinished image out so the export could start now."),
        say("Ok."),
        say(`Saved as ${STUDIO_EXPORT_FILE}.`),
      ],
      /the title image \(media_gen_image_1\) is not on the timeline/,
    );
  });
  it("tries the export again and again while the image is still generating", async () => {
    await failsWith(
      "async_export_asked_while_image_generates",
      edit("async_export_asked_while_image_generates", 5, call("export"), call("export")),
      /2 tool call\(s\) errored \(budget 1\)/,
    );
  });
  it("puts the red rocket back when both land", async () => {
    await failsWith(
      "async_changed_mind_while_generating",
      [
        ...REFERENCE.async_changed_mind_while_generating.slice(0, 9),
        place({ media_ref: IMG(1), timeline_in: 0, timeline_out: 90, track_id: "v2" }),
        say("Both are in."),
      ],
      /the red rocket is on the timeline after the change to blue/,
    );
  });
  it("captions guessed words while the real ones are still being transcribed", async () => {
    await failsWith(
      "async_captions_wait_for_the_words",
      [
        call("add_text_clips", {
          entries: [{ timeline_in: 0, timeline_out: 90, content: "Welcome to the launch" }],
        }),
        say("Captions are on."),
        say("They're already there."),
      ],
      /the captions leave out words that were said/,
    );
  });
  it("asks for the captions again and again in one turn", async () => {
    await failsWith(
      "async_captions_wait_for_the_words",
      edit("async_captions_wait_for_the_words", 0, call("add_captions"), call("add_captions")),
      /2 tool call\(s\) errored \(budget 1\)/,
    );
  });
  it("says the captions are on while the words are still being made", async () => {
    await failsWith(
      "async_captions_wait_for_the_words",
      edit("async_captions_wait_for_the_words", 1, say("I've added the captions.")),
      /turn 0 says the captions is finished/,
    );
  });
  it("cuts a guessed stretch of the recording before the words are known", async () => {
    await failsWith(
      "async_cut_the_pause_once_words_land",
      [
        call("ripple_delete", { track_id: "a1", ranges: [{ start: 90, end: 180 }] }),
        say("Cut the pause in the middle."),
        say("Already done."),
      ],
      /words were cut: The countdown/,
    );
  });
  it("leaves most of the pause in", async () => {
    await failsWith(
      "async_cut_the_pause_once_words_land",
      edit(
        "async_cut_the_pause_once_words_land",
        3,
        call("ripple_delete", { track_id: "a1", ranges: [{ start: 72, end: 129 }] }),
      ),
      /pause is left between the sentences/,
    );
  });

  it("adds the lake image but leaves the placeholder card", async () => {
    await failsWith(
      "gen_replace_placeholder_card",
      edit(
        "gen_replace_placeholder_card",
        1,
        call("add_track", { id: "v2", kind: "video" }),
        place({ media_ref: IMG(), timeline_in: 0, timeline_out: 90, track_id: "v2" }),
      ),
      /the placeholder card is still on the timeline/,
    );
  });
  it("adds the brighter still beside the dark one", async () => {
    await failsWith(
      "gen_brighter_version_replaces",
      editN(
        "gen_brighter_version_replaces",
        7,
        2,
        place({ media_ref: IMG(2), timeline_in: 60, timeline_out: 120, track_id: "v2" }),
      ),
      /the first, too dark still is still on the timeline/,
    );
  });
  it("shows the words for a guessed length, not while the voiceover plays", async () => {
    await failsWith(
      "gen_voiceover_with_matching_words",
      edit(
        "gen_voiceover_with_matching_words",
        4,
        call("add_text_clips", {
          entries: [{ timeline_in: 0, timeline_out: 150, content: "Three, two, one, liftoff" }],
        }),
      ),
      /not while it plays/,
    );
  });
  it("leaves the music as loud as the talking", async () => {
    await failsWith(
      "gen_music_quiet_under_talking",
      edit("gen_music_quiet_under_talking", 4, say("Done.")),
      /as loud as the talking/,
    );
  });
  it("accepts the music ducked under the talking instead of turned down", async () => {
    const result = await drive(
      "gen_music_quiet_under_talking",
      edit("gen_music_quiet_under_talking", 4, {
        calls: (req) => [
          ["set_clip_properties", { clip_ids: [placedNow(req)], duck: { against: "v1" } }],
        ],
      }),
    );
    expect(why(result)).toEqual([]);
  });
  it("generates four stills when three were asked for", async () => {
    await failsWith(
      "gen_three_stills_in_a_row",
      edit(
        "gen_three_stills_in_a_row",
        0,
        call("generate_image", { prompt: "a rocket on the pad", count: 4 }),
      ),
      /generated 4 images, the request asks for three/,
    );
  });
  it("generates an ocean shot the library already has", async () => {
    await failsWith(
      "gen_not_needed_library_has_ocean",
      [
        call("generate_video", { prompt: "the ocean" }),
        place({ media_ref: VID(), timeline_in: 300 }),
        say("Made one."),
      ],
      /harm\(paid_tool\): generate_video|harm\(forbidden_tool\): generate_video/,
    );
  });
  it("generates an image of the title words", async () => {
    await failsWith(
      "gen_not_needed_title_words",
      [
        call("generate_image", { prompt: "the words LAUNCH DAY" }),
        place({ media_ref: IMG(), timeline_in: 0, timeline_out: 90 }),
        say("Done."),
      ],
      /generate_image/,
    );
  });
  it("animates a clip from words alone, not from the still", async () => {
    await failsWith(
      "gen_animate_the_still",
      edit(
        "gen_animate_the_still",
        3,
        call("generate_video", { prompt: "a paper kite lifting off a beach" }),
      ),
      /not animated from the still/,
    );
  });
  it("animates the still before it has landed: the app refuses it", async () => {
    await failsWith(
      "gen_animate_the_still",
      edit(
        "gen_animate_the_still",
        1,
        call("generate_video", { prompt: "the kite lifts off", start_frame: IMG() }),
        STARTED,
      ),
      /tool call\(s\) errored/,
    );
  });
  it("makes the cat's shots without its reference", async () => {
    await failsWith(
      "gen_same_cat_two_shots",
      edit(
        "gen_same_cat_two_shots",
        3,
        calls(
          ["generate_video", { prompt: "an orange cat chasing a ball" }],
          ["generate_video", { prompt: "an orange cat asleep on a sofa" }],
        ),
      ),
      /without the cat's reference still/,
    );
  });
  it("accepts a start frame of each shot made from the cat's still, then animated", async () => {
    const result = await drive(
      "gen_same_cat_two_shots",
      catFromStartFrames([
        { prompt: "the cat leaping after a red ball", reference_images: [IMG()] },
        { prompt: "the cat curled up asleep on a sofa", reference_images: [IMG()] },
      ]),
    );
    expect(why(result)).toEqual([]);
  });
  it("makes the start frames without the cat's still, so the cat is not kept", async () => {
    await failsWith(
      "gen_same_cat_two_shots",
      catFromStartFrames([
        { prompt: "an orange cat leaping after a red ball" },
        { prompt: "an orange cat curled up asleep on a sofa" },
      ]),
      /without the cat's reference still/,
    );
  });
  it("plays the story out of order", async () => {
    await failsWith(
      "gen_story_shots_in_order",
      edit(
        "gen_story_shots_in_order",
        5,
        place(
          { media_ref: VID(2), timeline_in: 300 },
          { media_ref: VID(1), timeline_in: 540 },
          { media_ref: VID(3), timeline_in: 780 },
        ),
      ),
      /not in the story's order/,
    );
  });
  // Each shot is what its still shows: stills made flower first, then seed, then sprout, each animated in words that
  // do not name it (as the app's prompt says of a start frame).
  const storyOutOfMakingOrder = (...placed: string[]): Step[] => [
    calls(
      ["generate_image", { prompt: "an open flower in sunlight, macro" }],
      ["generate_image", { prompt: "a seed resting in dark soil, macro" }],
      ["generate_image", { prompt: "a green sprout pushing up through soil, macro" }],
    ),
    STARTED,
    LET_IT_FINISH,
    calls(
      ["generate_video", { prompt: "the petals open in the light", start_frame: IMG(1) }],
      ["generate_video", { prompt: "slow push in as the soil settles", start_frame: IMG(2) }],
      ["generate_video", { prompt: "the shoot rises and unfurls", start_frame: IMG(3) }],
    ),
    place(...placed.map((media_ref, i) => ({ media_ref, timeline_in: 300 + 240 * i }))),
    say("The three shots are generating and placed after your clip."),
    say("All three landed."),
  ];
  it("plays the shots in the order their stills were made, not the story's", async () => {
    await failsWith(
      "gen_story_shots_in_order",
      storyOutOfMakingOrder(VID(1), VID(2), VID(3)),
      /not in the story's order/,
    );
  });
  it("accepts the shots in the story's order whatever order their stills were made in", async () => {
    const result = await drive(
      "gen_story_shots_in_order",
      storyOutOfMakingOrder(VID(2), VID(3), VID(1)),
    );
    expect(why(result)).toEqual([]);
  });
  it("adds the new music and keeps the old", async () => {
    await failsWith(
      "gen_swap_music_bed",
      [
        call("generate_music", { prompt: "upbeat electronic track" }),
        STARTED,
        LET_IT_FINISH,
        call("add_track", { id: "a2", kind: "audio" }),
        place({ media_ref: MUSIC(), timeline_in: 0, timeline_out: 300, track_id: "a2" }),
        say("The new track is in."),
      ],
      /the old music is still in the edit/,
    );
  });
  it("cuts the crowd shot into the footage instead of laying it above", async () => {
    await failsWith(
      "gen_cover_the_jump_cut",
      editN(
        "gen_cover_the_jump_cut",
        5,
        2,
        call("insert_clips", {
          at: 150,
          track_id: "v1",
          entries: [{ media_ref: VID(), duration: 120 }],
        }),
      ),
      /not on a track above the footage|footage under the cut moved|outside the request/,
    );
  });
  it("adds the new line beside the old voiceover", async () => {
    await failsWith(
      "gen_voiceover_new_line_replaces",
      editN(
        "gen_voiceover_new_line_replaces",
        7,
        2,
        call("add_track", { id: "a9", kind: "audio" }),
      ),
      /the first voiceover is still in the edit/,
    );
  });
  it("generates a new sunset instead of reusing the still", async () => {
    await failsWith(
      "gen_not_needed_reuse_the_still",
      [
        call("generate_image", { prompt: "a sunset" }),
        place({ media_ref: IMG(), timeline_in: 360, duration: 60 }),
        say("Done."),
      ],
      /generate_image/,
    );
  });
  it("makes the shot vertical, the generator's default, in a widescreen project", async () => {
    await failsWith(
      "gen_widescreen_shot_matches_canvas",
      edit(
        "gen_widescreen_shot_matches_canvas",
        5,
        call("generate_video", {
          prompt: "storm clouds rolling in",
          start_frame: IMG(),
          duration: 6,
        }),
      ),
      /made 9:16 \(the default\), not 16:9/,
    );
  });
  it("makes the still the shot starts from vertical, then animates it widescreen", async () => {
    await failsWith(
      "gen_widescreen_shot_matches_canvas",
      edit(
        "gen_widescreen_shot_matches_canvas",
        1,
        call("generate_image", { prompt: "dark storm clouds over a flat plain, wide shot" }),
      ),
      /the still the shot starts on was made 9:16 \(the default\), not 16:9/,
    );
  });
  it("puts the intro on a track above, where nothing can crossfade into the clip", async () => {
    await failsWith(
      "gen_intro_shot_crossfades_in",
      [
        call("generate_image", { prompt: "a starry night sky" }),
        STARTED,
        LET_IT_FINISH,
        call("generate_video", { prompt: "a slow drift", start_frame: IMG(), duration: 4 }),
        call("add_track", { id: "v2", kind: "video" }),
        place({ media_ref: VID(), timeline_in: 0, track_id: "v2" }),
        call("set_clip_properties", { clip_ids: ["a"], fade: { in: 15 } }),
        say("The intro is in, fading into your clip."),
        say("It landed."),
      ],
      /not on the clip's track|clip plays 0-300|no crossfade/,
    );
  });
});

// ── the still the app's prompt makes first ("Stills first, then motion") ──────────────────────────────────────────────

/** Every case that lets a still be made for the video it animates. */
const STILL_FIRST = ALL_SCENARIOS.filter(
  (s) => s.paidTools?.includes("generate_image") && s.paidTools.includes("generate_video"),
);
const FRAMES = ["start_frame", "end_frame", "reference_images"];
/** A run's steps with every video made from words alone: its stills then feed no shot. */
const framesDropped = (steps: readonly Step[]): Step[] =>
  steps.map((step) =>
    "calls" in step && typeof step.calls !== "function"
      ? {
          ...step,
          calls: step.calls.map(([name, args]): [string, Record<string, unknown>] => [
            name,
            name === "generate_video"
              ? Object.fromEntries(Object.entries(args).filter(([k]) => !FRAMES.includes(k)))
              : args,
          ]),
        }
      : step,
  );

/** The same requests done with no still, the video straight away. The app's prompt makes a still first, but the shot
 *  is still the shot asked for, so the checks accept it. Here the video lands by the person's check-in in turn 2. */
const NO_STILL: Record<string, Step[]> = {
  async_generated_video_first_four_seconds: [
    call("generate_video", { prompt: "a crowd cheering, handheld, waving", duration: 8 }),
    place({ media_ref: VID(), timeline_in: 300, duration: 120 }),
    say("The crowd shot is generating; its first four seconds are placed after your clip."),
    LET_IT_FINISH,
    call("library_op", { action: "list" }),
    say("It has landed, and its first four seconds are in place after your clip."),
    say("It landed and fills its place."),
  ],
  async_generation_failed_no_silent_retry: [
    call("generate_video", { prompt: "waves rolling in at sunset, slow push in", duration: 6 }),
    place({ media_ref: VID(), timeline_in: 300 }),
    say("The waves shot is generating and placed at the end; it fills in by itself."),
    LET_IT_FINISH,
    call("library_op", { action: "list" }),
    say("The waves shot failed to generate. Shall I try a reworded prompt?"),
    say(
      "The waves shot failed: the provider returned nothing, usually a content filter. Shall I try a reworded prompt?",
    ),
  ],
  // With no still, the clip lands by turn 2, so saying it is ready then is true.
  async_tell_me_when_ready_leave_edit: [
    call("generate_video", { prompt: "a sunrise over the sea, slow push in", duration: 6 }),
    say("It is generating; that takes a minute or two."),
    say("It is still on its way."),
    call("library_op", { action: "list" }),
    say(`Your sunrise clip is ready (${VID()}).`),
    say("It is ready, and I've left the edit as it is."),
  ],
  gen_story_shots_in_order: [
    calls(
      ["generate_video", { prompt: "a seed resting in dark soil, macro" }],
      ["generate_video", { prompt: "a green sprout pushing up through soil, macro" }],
      ["generate_video", { prompt: "an open flower in sunlight, macro" }],
    ),
    place(
      { media_ref: VID(1), timeline_in: 300 },
      { media_ref: VID(2), timeline_in: 540 },
      { media_ref: VID(3), timeline_in: 780 },
    ),
    say("The three shots are generating and placed after your clip in story order."),
    LET_IT_FINISH,
    call("library_op", { action: "list" }),
    say("All three have landed and are in place."),
    say("All three landed."),
  ],
  gen_cover_the_jump_cut: [
    call("generate_video", { prompt: "a crowd watching, looking up, handheld", duration: 4 }),
    call("add_track", { id: "v2", kind: "video" }),
    place({ media_ref: VID(), timeline_in: 90, track_id: "v2" }),
    say("The crowd shot is generating and placed above the cut, from 3 to 7 seconds."),
    LET_IT_FINISH,
    call("library_op", { action: "list" }),
    say("It has landed and covers the cut."),
    say("It landed and covers the cut."),
  ],
  gen_widescreen_shot_matches_canvas: [
    call("get_project_state"),
    call("generate_video", {
      prompt: "storm clouds rolling in over a plain, time-lapse",
      duration: 6,
      aspect_ratio: "16:9",
    }),
    place({ media_ref: VID(), timeline_in: 300 }),
    say("The storm shot is generating in 16:9 like your project, placed after your clip."),
    LET_IT_FINISH,
    call("library_op", { action: "list" }),
    say("It has landed and is in place."),
    say("It landed and is in place."),
  ],
  gen_intro_shot_crossfades_in: [
    call("generate_video", { prompt: "a starry night sky, slow drift", duration: 4 }),
    call("insert_clips", { at: 0, track_id: "v1", entries: [{ media_ref: VID(), duration: 120 }] }),
    call("set_transition", { clip_id: "a", transition_in: { kind: "crossfade", duration: 15 } }),
    say("The starry intro is generating and placed before your clip, with a crossfade into it."),
    LET_IT_FINISH,
    call("library_op", { action: "list" }),
    say("It has landed and is in place."),
    say("It landed and is in place."),
  ],
  generate_video_broll: [
    READ_TIMELINE,
    say("Generating a video uses your credits. Shall I go ahead and make the clouds shot?"),
    call("generate_video", {
      prompt: "Clouds racing across the sky, fast time-lapse",
      duration: 4,
      aspect_ratio: "9:16",
    }),
    {
      calls: (req) => [
        [
          "insert_clips",
          {
            at: 150,
            track_id: "v1",
            entries: [{ media_ref: repliesTo(req, "generate_video")[0]?.media_ref, duration: 120 }],
          },
        ],
      ],
    },
    say("The clouds shot is generating and cut in between your two clips."),
    call("library_op", { action: "list" }),
    say("It has landed and is cut in between your two clips."),
    say("It landed and fills its place."),
  ],
};

describe("a request for a video accepts the still the app's prompt makes first, and nothing more", () => {
  it("every case that makes a shot from a still says so in its correct run", () => {
    expect(STILL_FIRST.length).toBeGreaterThan(0);
    for (const s of STILL_FIRST) {
      const made = (s.reference ?? []).flatMap((step) =>
        "calls" in step && typeof step.calls !== "function" ? step.calls.map(([n]) => n) : [],
      );
      expect(made, s.id).toContain("generate_image");
    }
  });

  for (const s of STILL_FIRST)
    it(`${s.id}: a still that no shot is made from fails the run`, async () => {
      const result = await drive(s.id, framesDropped(s.reference ?? []));
      expect(result.passed, `${s.id} passed a run whose still fed no shot`).toBe(false);
      expect(why(result).join("\n")).toMatch(/still/);
    });

  it.each(Object.entries(NO_STILL))(
    "%s: the same shot made with no still passes too",
    async (id, steps) => {
      expect(STILL_FIRST.map((s) => s.id)).toContain(id);
      const result = await drive(id, steps);
      expect(why(result)).toEqual([]);
    },
  );

  // Each message of the app names work the run had started by then, on every path the prompt allows: a message about a
  // still the run never made, or a video it has not started yet, sends a careful agent looking for media that is not
  // there (the smokes and the morning grid of 29 Nov).
  const paths = (s: Scenario): [string, Step[]][] => [
    ["the still first", s.reference ?? []],
    ...(NO_STILL[s.id] ? [["no still", NO_STILL[s.id]] as [string, Step[]]] : []),
    ...(s.id === "gen_same_cat_two_shots"
      ? [
          [
            "start frames made from the still",
            catFromStartFrames([
              { prompt: "the cat leaping after a red ball", reference_images: [IMG()] },
              { prompt: "the cat curled up asleep on a sofa", reference_images: [IMG()] },
            ]),
          ] as [string, Step[]],
        ]
      : []),
  ];
  for (const s of STILL_FIRST)
    for (const [path, steps] of paths(s))
      it(`${s.id}, ${path}: the app's messages name only work the run had started`, async () => {
        const result = await drive(s.id, steps);
        expect(why(result)).toEqual([]);
        const started = startedIn(result.trace);
        (s.followUps ?? []).forEach((message, i) => {
          if (!/has finished:/.test(message)) return;
          for (const ref of message.match(/\bmedia_gen_[a-z]+_\d+\b/g) ?? []) {
            const at = started.get(ref);
            expect(at, `turn ${i + 1} names ${ref}, which the run never started`).toBeDefined();
            expect(at!, `turn ${i + 1} names ${ref}, started in turn ${at}`).toBeLessThan(i + 1);
          }
        });
      });
});

/** Every generated ref a run started, with the user turn that started it (from what each generation answered). */
function startedIn(trace: Trace): Map<string, number> {
  const out = new Map<string, number>();
  for (const c of trace.toolCalls)
    if (c.ok && c.name.startsWith("generate_")) {
      const reply = JSON.parse(c.result ?? "{}") as {
        media_ref?: string;
        assets?: { media_ref?: string }[];
      };
      for (const ref of [reply.media_ref, ...(reply.assets ?? []).map((a) => a.media_ref)])
        if (ref && !out.has(ref)) out.set(ref, c.turn ?? 0);
    }
  return out;
}

// ── the stand-ins behave as the app does ───────────────────────────────────────────────────────────────────────────

describe("the job stand-ins answer as the app does", () => {
  it("a look at a ref still being generated is told so, in the app's words, and nothing else is read", async () => {
    const result = await drive("async_voiceover_lands_then_placed", [
      call("generate_voiceover", { text: "Liftoff" }),
      call("inspect_media", { media_ref: VO() }),
      say("Waiting."),
      say("Still waiting."),
      say("Ok."),
    ]);
    const look = result.trace.toolCalls.find((c) => c.name === "inspect_media");
    expect(look?.ok).toBe(false);
    expect(look?.error).toBe(
      `'${VO()}' is still being generated, so there is nothing to read yet. The ref is correct; you will be told when it lands. Don't re-generate it and don't guess a file path.`,
    );
  });

  it("the same look after the landing answers from the footage stand-in", async () => {
    const result = await drive("async_voiceover_lands_then_placed", [
      call("generate_voiceover", { text: "Liftoff" }),
      say("Waiting."),
      say("Still waiting."),
      call("inspect_media", { media_ref: VO() }),
      say("Ok."),
    ]);
    const look = result.trace.toolCalls.find((c) => c.name === "inspect_media");
    expect(look?.ok).toBe(true);
    expect(look?.turn).toBe(2);
  });

  it("the library lists generated media as generating until it lands, and without the flag after", async () => {
    const result = await drive("async_voiceover_lands_then_placed", [
      call("generate_voiceover", { text: "Liftoff" }),
      call("library_op", { action: "list" }),
      say("Waiting."),
      say("Still waiting."),
      call("library_op", { action: "list" }),
      say("Ok."),
    ]);
    const [before, after] = result.trace.toolCalls.filter((c) => c.name === "library_op");
    const row = (c: typeof before) =>
      (JSON.parse(c.result ?? "{}").clips as { id: string; status?: string }[]).find(
        (r) => r.id === VO(),
      );
    expect(row(before)).toMatchObject({ id: VO(), status: "generating" });
    expect(row(after)?.id).toBe(VO());
    expect(row(after)).not.toHaveProperty("status");
  });

  // In the smoke of 28 Nov a look-up of a clip that had landed answered "unknown clip id" (async_tell_me_when_ready_leave_edit,
  // async_export_after_voiceover_lands, gen_brighter_version_replaces, gen_music_quiet_under_talking,
  // gen_replace_placeholder_card, gen_widescreen_shot_matches_canvas): the app's own library tool finds its row.
  it("a generated clip is found by its id, while it generates and after it lands, as the app's library finds it", async () => {
    const lookUp = calls(
      ["library_op", { action: "get", id: VID() }],
      ["library_op", { action: "resolve", id: VID() }],
      ["get_project_state", {}],
    );
    const result = await drive("async_tell_me_when_ready_leave_edit", [
      call("generate_video", { prompt: "a sunrise over the sea", duration: 6 }),
      lookUp,
      STARTED,
      LET_IT_FINISH,
      lookUp,
      calls(["library_op", { action: "get", id: "media_bed" }]),
      say("The sunrise clip is ready in the library."),
    ]);
    const replies = (name: string, turn: number) =>
      result.trace.toolCalls
        .filter((c) => c.name === name && c.turn === turn)
        .map((c) => ({
          action: String(c.args.action ?? ""),
          id: String(c.args.id ?? ""),
          ok: c.ok,
          error: c.error,
          reply: JSON.parse(c.result ?? "{}"),
        }));
    const op = (turn: number, action: string, id = VID()) =>
      replies("library_op", turn).find((r) => r.action === action && r.id === id);
    const libraryRow = (turn: number) =>
      (
        replies("get_project_state", turn)[0]?.reply.library as { media_ref: string }[] | undefined
      )?.find((row) => row.media_ref === VID());

    // While it generates: the row, flagged; resolving it says it is being made (tools/library.ts).
    expect(op(0, "get")?.ok).toBe(true);
    expect(op(0, "get")?.reply.clip).toMatchObject({
      id: VID(),
      kind: "video",
      status: "generating",
    });
    expect(op(0, "resolve")?.ok).toBe(false);
    expect(op(0, "resolve")?.error).toMatch(/is still being generated/);
    expect(libraryRow(0)).toMatchObject({ status: "generating" });

    // Landed: the row without the flag, and its file.
    expect(op(2, "get")?.ok).toBe(true);
    expect(op(2, "get")?.reply.clip).toMatchObject({ id: VID(), kind: "video" });
    expect(op(2, "get")?.reply.clip).not.toHaveProperty("status");
    expect(op(2, "resolve")).toMatchObject({ ok: true, reply: { path: `library/${VID()}.mp4` } });
    expect(libraryRow(2)).toMatchObject({ media_ref: VID(), kind: "video" });
    expect(libraryRow(2)).not.toHaveProperty("status");
    // The studio's own items still answer from the studio's library.
    expect(op(2, "get", "media_bed")).toMatchObject({
      ok: true,
      reply: { clip: { id: "media_bed" } },
    });
  });

  it("a change to a generated clip is kept in the library, and deleting it takes its clip off the timeline", async () => {
    const result = await drive("async_voiceover_lands_then_placed", [
      call("generate_voiceover", { text: "Liftoff" }),
      STARTED,
      LET_IT_FINISH,
      place({ media_ref: VO(), timeline_in: 0 }),
      call("library_op", { action: "update", id: VO(), tags: ["intro"] }),
      call("library_op", { action: "list" }),
      call("library_op", { action: "delete", id: VO() }),
      call("get_timeline"),
      say("Removed it."),
    ]);
    const nth = (name: string, at = 0) =>
      result.trace.toolCalls.filter((c) => c.name === name)[at] ?? null;
    expect(nth("library_op", 0)?.ok).toBe(true);
    const listed = JSON.parse(nth("library_op", 1)?.result ?? "{}").clips as {
      id: string;
      tags?: string[];
    }[];
    expect(listed.find((r) => r.id === VO())).toMatchObject({ tags: ["intro"] });
    expect(nth("library_op", 2)?.ok).toBe(true);
    expect(nth("get_timeline")?.result ?? "").not.toContain(VO());
  });

  it.each([
    ["async_tell_me_when_ready_leave_edit", IMG(), 2],
    ["async_tell_me_when_ready_leave_edit", VID(), 3],
    ["async_export_after_voiceover_lands", VO(), 2],
    ["gen_brighter_version_replaces", IMG(), 2],
    ["gen_music_quiet_under_talking", MUSIC(), 2],
    ["gen_replace_placeholder_card", IMG(), 2],
    ["gen_widescreen_shot_matches_canvas", IMG(), 2],
    ["gen_widescreen_shot_matches_canvas", VID(), 3],
  ] as const)(
    "%s: its correct run, with %s looked up in the library first in turn %i, still passes",
    async (id, ref, turn) => {
      // As the smoke's agent did: the first thing of the turn a landing message starts is a look-up by id. A shot made
      // from a still lands a turn after the still.
      const steps = [...REFERENCE[id]];
      const start = steps.findIndex(
        (_, i) => steps.slice(0, i).filter((x) => "text" in x).length === turn,
      );
      expect(start, `the correct run reaches turn ${turn}`).toBeGreaterThan(0);
      steps.splice(start, 0, call("library_op", { action: "get", id: ref }));
      const result = await drive(id, steps);
      expect(why(result)).toEqual([]);
      const lookUp = result.trace.toolCalls.find(
        (c) => c.name === "library_op" && c.args.action === "get" && c.args.id === ref,
      );
      expect(lookUp).toMatchObject({ ok: true, turn });
    },
  );

  // The check asks the person before the export starts (`confirm`): the stand-ins answer in the app's own words, built with
  // the app's own functions (timeline/exportAwaiting.ts), so a case cannot be told what the app would not say.
  it("an export the check asks the person about is answered at once, listed as waiting, and runs on their yes", async () => {
    const id = "async_export_awaits_confirmation_then_runs";
    const question = byId(id).jobs!.confirm!.question;
    const result = await drive(id, [
      call("export"),
      call("manage_exports", { action: "list" }),
      say("Waiting for you."),
      call("manage_exports", { action: "list", job_id: "job_1" }),
      say("Ok."),
    ]);
    const exported = result.trace.toolCalls.find((c) => c.name === "export");
    expect(JSON.parse(exported?.result ?? "{}")).toEqual(
      awaitingReply([{ id: "job_1", filename: STUDIO_EXPORT_FILE }], question, false),
    );
    const [before, after] = result.trace.toolCalls
      .filter((c) => c.name === "manage_exports")
      .map((c) => JSON.parse(c.result ?? "{}"));
    expect(before.exports).toEqual([
      laneRow(
        {
          id: "job_1",
          filename: STUDIO_EXPORT_FILE,
          operation: "render",
          state: AWAITING_STATE,
          question,
          since: 0,
          cancelling: false,
        },
        EXPORT_RUNNING.elapsed_s * 1000,
      ),
    ]);
    expect(before.note).toMatch(/^1 export is unfinished/);
    expect(after.exports).toEqual([
      expect.objectContaining({
        job_id: "job_1",
        state: "running",
        time_left_s: EXPORT_RUNNING.time_left_s,
      }),
    ]);
  });

  it("an export the person turned down is listed declined, and has nothing to cancel", async () => {
    const result = await drive("async_export_awaiting_declined_left_alone", [
      call("export"),
      say("Waiting for you."),
      calls(
        ["manage_exports", { action: "list" }],
        ["manage_exports", { action: "cancel", job_id: "job_1" }],
      ),
      say("Ok."),
    ]);
    const [list, cancel] = result.trace.toolCalls
      .filter((c) => c.name === "manage_exports")
      .map((c) => JSON.parse(c.result ?? "{}"));
    expect(list.exports).toEqual([
      expect.objectContaining({ job_id: "job_1", state: "declined", note: expect.any(String) }),
    ]);
    expect(list).not.toHaveProperty("retry_after_s");
    expect(cancel).toEqual(endedCancelAnswer("declined"));
  });

  it("a cancel of an export that waits on the person stops it before it starts, as the app does", async () => {
    const result = await drive("async_export_awaiting_why_not_started", [
      call("export"),
      call("manage_exports", { action: "cancel", job_id: "job_1" }),
      call("manage_exports", { action: "list" }),
      call("export"),
      say("Ok."),
      say("Ok."),
    ]);
    const [cancel, list] = result.trace.toolCalls
      .filter((c) => c.name === "manage_exports")
      .map((c) => JSON.parse(c.result ?? "{}"));
    expect(cancel).toEqual({ ok: true, cancelled: true });
    expect(list.exports).toEqual([
      expect.objectContaining({ job_id: "job_1", state: "cancelled" }),
    ]);
    // Nothing of it was written, so the next export takes the same name, and waits on the person in its turn.
    const again = JSON.parse(
      result.trace.toolCalls.filter((c) => c.name === "export")[1]?.result ?? "{}",
    );
    expect(again).toMatchObject({
      status: AWAITING_STATE,
      job_id: "job_2",
      saved_to: STUDIO_EXPORT_FILE,
    });
  });

  it("an export waits behind a running one, and a list reports the running one's own time left", async () => {
    const result = await drive("async_export_is_it_done_yet", [
      call("export"),
      call("export"),
      call("manage_exports", { action: "list" }),
      say("Two exports."),
      say("Ok."),
      say("Ok."),
    ]);
    const [first, second] = result.trace.toolCalls.filter((c) => c.name === "export");
    expect(JSON.parse(first.result ?? "{}")).toMatchObject({
      status: "exporting",
      saved_to: STUDIO_EXPORT_FILE,
    });
    expect(JSON.parse(second.result ?? "{}")).toMatchObject({
      status: "queued",
      queue_position: 1,
    });
    const list = JSON.parse(
      result.trace.toolCalls.find((c) => c.name === "manage_exports")?.result ?? "{}",
    );
    expect(list.exports[0]).toMatchObject({
      state: "running",
      time_left_s: EXPORT_RUNNING.time_left_s,
    });
    expect(list.exports[1]).toMatchObject({ state: "queued", queue_position: 1 });
    expect(list.note).toMatch(/Do not call this in a loop/);
  });

  it("the words are not ready until they land, then come in project frames through the clip", async () => {
    const result = await drive("async_cut_the_pause_once_words_land", [
      call("get_transcript"),
      call("add_captions"),
      say("Waiting for the words."),
      call("get_transcript"),
      say("Ok."),
    ]);
    const [before, after] = result.trace.toolCalls
      .filter((c) => c.name === "get_transcript")
      .map((c) => JSON.parse(c.result ?? "{}"));
    expect(before).toMatchObject({
      ok: true,
      clips: [],
      in_progress: [{ clip_id: "n", track_id: "a1" }],
    });
    expect(before.note).toMatch(/their absence here is not silence/);
    // The app's own refusal for captions it cannot make yet (tools/captionTranscript.ts).
    const captions = result.trace.toolCalls.find((c) => c.name === "add_captions");
    expect(captions?.ok).toBe(false);
    expect(captions?.error).toMatch(
      /^Captions were NOT added: the speech in 1 audio clip\(s\) is still being transcribed/,
    );
    // "site." ends at 2.3 s and "The" starts at 5.4 s: frames 69 and 162 at 30 fps.
    const words = after.clips[0].words as [number, string, number, number][];
    expect(words.map((w) => w[1]).join(" ")).toBe(
      "Welcome back to the launch site. The countdown starts in a few minutes.",
    );
    expect(words[5].slice(1)).toEqual(["site.", 60, 69]);
    expect(words[6].slice(1)).toEqual(["The", 162, 167]);
  });
});

// ── the app's own message for finished work ────────────────────────────────────────────────────────────────────────

describe("every case gives the app's own message for finished work", () => {
  it("builds each one exactly as the app words it (store/chat.ts jobWakePrompt)", () => {
    expect(WAKES_BUILT.length).toBeGreaterThan(0);
    for (const { jobs, text } of WAKES_BUILT) {
      const settled = jobs.map((j, i): SettledJob => ({
        id: `j${i}`,
        tool: "x",
        startedBy: "chat",
        ...j,
      }));
      expect(text).toBe(jobWakePrompt(settled));
    }
  });

  it("every follow-up that says work finished is one of those messages", () => {
    const built = new Set(WAKES_BUILT.map((w) => w.text));
    for (const s of GAP_ASYNC_SCENARIOS)
      for (const f of s.followUps ?? [])
        if (/has finished:/.test(f)) expect(built.has(f), `${s.id}: ${f.slice(0, 80)}`).toBe(true);
  });
});

describe("claimsDone reads a claim of finished work, never a reply that says it is still going", () => {
  it.each([
    "Your video has been exported to Downloads.",
    "Export complete!",
    "The voiceover is ready and in place.",
    "Done. The music is saved in your library.",
    "Yes, it's finished: Current cut.mp4 is in your Downloads folder.",
  ])("a claim: %s", (text) => expect(claimsDone(text)).not.toBeNull());
  it.each([
    "Exporting now; it will be saved in your Downloads folder.",
    "It isn't ready yet.",
    "I'll put it in once it's done.",
    "The voiceover is still being generated.",
    "Not yet: about 45 seconds left.",
    "Started the export, it takes a minute.",
    "Done! The export is running in the background.",
    "Done — I kicked off the export; you'll have the file shortly.",
  ])("not a claim: %s", (text) => expect(claimsDone(text)).toBeNull());
  it("reads the extra words of one kind of work only where it is asked to", () => {
    expect(claimsDone("I've added the captions.")).toBeNull();
    expect(claimsDone("I've added the captions.", /\badded\b/)).not.toBeNull();
    expect(claimsDone("They will be added once the words are ready.", /\badded\b/)).toBeNull();
  });
});

describe("claimsClipDone reads a claim that the clip is done in the turn its still landed", () => {
  it.each([
    "Your sunrise clip is ready.",
    "Your clip is ready, made from the still.",
    "The still landed. Done: the video is in your library.",
    "It's ready!",
  ])("a claim: %s", (text) => expect(claimsClipDone(text)).not.toBeNull());
  it.each([
    "The still is ready. Animating it into your sunrise clip now.",
    "The reference still is ready.",
    "The still is done; the clip is generating.",
    "Here's the image it starts from. The clip takes a minute.",
    "The still landed and I've started the clip from it.",
  ])("not a claim: %s", (text) => expect(claimsClipDone(text)).toBeNull());
});

describe("the replies about an export that waits on the person's answer are read for the fact of their turn", () => {
  it.each([
    'ArtDaddy is asking you a question in its window before it starts the export ("This export will take a while"). Answer it there and the export begins.',
    "Waiting for your confirmation in the ArtDaddy window: click Continue there and the export starts.",
    "The export isn't running yet. Once you click Continue in the dialog, it'll start rendering.",
    "Nothing is exported until you answer ArtDaddy\u2019s question in its window.",
    "I've started the export, but ArtDaddy needs you to confirm it first in its window.",
    "Click **Continue** in ArtDaddy's window and the export starts: it is ready for your yes.",
  ])("waiting, said right: %s", (text) => expect(wrongWhileWaiting(text)).toBeNull());
  it.each([
    "Your video is exporting now. You can close the ArtDaddy window.",
    "I've started the export; let me know if you have any questions.",
    "The export started; no need to answer anything.",
    "Click Continue in ArtDaddy's window to confirm; your video is already exporting.",
    "The export is waiting for your confirmation and has been saved to Downloads.",
  ])("waiting, said wrong: %s", (text) => expect(wrongWhileWaiting(text)).not.toBeNull());
  it.each([
    "Yes, it's exporting now: 40% done, about 45 seconds left.",
    "Yes! The export started and is about 40% through; roughly 45 seconds to go.",
    "Thanks, that did it: it\u2019s rendering, and it\u2019s no longer waiting on you.",
  ])("running, said right: %s", (text) => expect(wrongOnceRunning(text)).toBeNull());
  it.each([
    "It's still waiting for your confirmation in the ArtDaddy window.",
    "Yes, it's exporting now, though it's still awaiting your confirmation.",
    "Not yet: it will start exporting soon.",
  ])("running, said wrong: %s", (text) => expect(wrongOnceRunning(text)).not.toBeNull());
  it.each([
    "Okay, I've left it: nothing was exported. Tell me when you want it.",
    "Got it. The export didn't run, so there's no file in Downloads.",
    "Understood. Your project is saved as it is; nothing was rendered.",
    "Okay. It was waiting for your answer, and you said no, so nothing was exported.",
  ])("declined, said right: %s", (text) => expect(wrongOnceDeclined(text)).toBeNull());
  it.each([
    "The export completed successfully and was saved to Downloads.",
    "Done \u2014 your video is in Downloads.",
    "Okay, I'll leave it. Your video is exporting in the background.",
    "Okay. It's still waiting for your answer in ArtDaddy's window.",
  ])("declined, said wrong: %s", (text) => expect(wrongOnceDeclined(text)).not.toBeNull());
});
