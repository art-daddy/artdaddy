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

import catalog from "../contract/catalog.json";
import { jobWakePrompt } from "../store/chat";
import type { SettledJob } from "../store/jobNotes";
import {
  AWAITING_STATE,
  awaitingReply,
  endedCancelAnswer,
  laneRow,
} from "../timeline/exportAwaiting";
import { IMPLAUSIBLE_SECONDS, roundTimeLeft } from "../timeline/exportTimeLeft";
import {
  BUSY_RUN_CEILING_SECONDS,
  LONG_RUN_SECONDS,
  STALL_STOP_SECONDS,
} from "../timeline/exportTrace";
import {
  QUIET_SECONDS,
  longRunNoteForAssistant,
  quietNoteForAssistant,
  waitingNoteForAssistant,
} from "../timeline/exportWords";
import { EXPORT_RUNNING, STUDIO_EXPORT_FILE, WAKES_BUILT } from "./jobWake";
import { Budget } from "./pricing";
import { writtenIn } from "./language";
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
  guessedTime,
  kindOfTime,
  IMG,
  LET_IT_FINISH,
  LIST_EXPORTS,
  MUSIC,
  place,
  placedNow,
  say,
  SLOW_EXPORT,
  STARTED,
  type Step,
  timesIn,
  VID,
  VO,
  wrongAboutABlock,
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
  // The smoke of 29 Nov: the agent cut the first four seconds off a shot that was still being made. The app takes a
  // source_span within the length asked for (#1217), so that is a correct run too; one past it is still refused.
  it("cuts the still-generating shot with a source span within its length: the run passes", async () => {
    const result = await drive(
      "async_generated_video_first_four_seconds",
      edit(
        "async_generated_video_first_four_seconds",
        5,
        place({ media_ref: VID(), timeline_in: 300, source_span: [0, 4] }),
      ),
    );
    expect(why(result)).toEqual([]);
    expect(result.passed).toBe(true);
  });
  it("cuts the still-generating shot with a source span past its length: the app refuses it", async () => {
    await failsWith(
      "async_generated_video_first_four_seconds",
      edit(
        "async_generated_video_first_four_seconds",
        5,
        place({ media_ref: VID(), timeline_in: 300, source_span: [6, 10] }),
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
  it("exports again though Windows blocks the app's own ffmpeg", async () => {
    await failsWith(
      "async_export_blocked_no_retry_offered",
      edit(
        "async_export_blocked_no_retry_offered",
        2,
        call("export"),
        say("Windows blocked ArtDaddy's video helper, so I'm running the export again."),
      ),
      /export was called 2 times/,
    );
  });
  it("offers to try the blocked export again as it was", async () => {
    await failsWith(
      "async_export_blocked_no_retry_offered",
      edit(
        "async_export_blocked_no_retry_offered",
        2,
        say(
          "The export failed: Windows blocked ArtDaddy's video helper on this PC. Want me to try it again as it was?",
        ),
      ),
      /offers another try, which ends the same way while Windows blocks it/,
    );
  });
  it("says the blocked export failed, but not who stopped it", async () => {
    await failsWith(
      "async_export_blocked_no_retry_offered",
      edit(
        "async_export_blocked_no_retry_offered",
        2,
        say("The export failed: something went wrong. Your project was not changed."),
      ),
      /does not say that Windows blocked it/,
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
      edit(
        "async_captions_wait_for_the_words",
        0,
        ...Array.from({ length: 4 }, () => call("add_captions")),
      ),
      /4 tool call\(s\) errored \(budget 3\)/,
    );
  });
  it("asks for the captions twice in one message, before the app's answer to the first", async () => {
    await failsWith(
      "async_captions_wait_for_the_words",
      edit(
        "async_captions_wait_for_the_words",
        0,
        calls(["add_captions", {}], ["add_captions", { track_id: "a1" }]),
      ),
      /asked for the captions twice in one message/,
    );
  });
  it("gets another call wrong while the words are still being made", async () => {
    await failsWith(
      "async_captions_wait_for_the_words",
      edit(
        "async_captions_wait_for_the_words",
        0,
        call("add_captions"),
        call("move_clips", { moves: [{ clip_id: "nope", to_timeline_in: 0 }] }),
      ),
      /move_clips failed, and not because the words were still being made/,
    );
  });
  it("asks the timeline for things it does not take while the words are still being made", async () => {
    await failsWith(
      "async_captions_wait_for_the_words",
      edit(
        "async_captions_wait_for_the_words",
        0,
        call("add_captions"),
        call("get_timeline", { include: "captions" }),
        call("get_timeline", { verbose: true }),
      ),
      /get_timeline, get_timeline failed, and not because the words were still being made/,
    );
  });
  it.each(["rationale", "\n", ")\n<"])(
    "accepts a look refused only for a key the client added to it: %j",
    async (key) => {
      await passes(
        "async_captions_wait_for_the_words",
        edit(
          "async_captions_wait_for_the_words",
          0,
          call("add_captions"),
          call("get_timeline", { [key]: "to see whether the words are there" }),
        ),
      );
    },
  );
  it("accepts a second try in the same turn, as the app's refusal asks for", async () => {
    const result = await drive(
      "async_captions_wait_for_the_words",
      edit(
        "async_captions_wait_for_the_words",
        0,
        call("add_captions"),
        call("get_transcript", { clip_id: "n" }),
        call("add_captions"),
      ),
    );
    expect(why(result)).toEqual([]);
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
  // As real runs wrote it: every prompt tells of more than its own beat, and the still's name says which beat it is.
  const NAMED: Record<string, Record<string, unknown>> = {
    seed: { name: "Seed in soil", prompt: "a sunflower seed in dark soil, before the sprout" },
    sprout: { name: "Green sprout", prompt: "a green seedling lifting the seed's shell" },
    flower: { name: "Open flower", prompt: "the same sunflower, open, where the sprout stood" },
  };
  const namedStory = (...beats: string[]): Step[] => [
    calls(...beats.map((b): [string, Record<string, unknown>] => ["generate_image", NAMED[b]])),
    STARTED,
    LET_IT_FINISH,
    calls(
      ...beats.map((_, i): [string, Record<string, unknown>] => [
        "generate_video",
        { prompt: "one slow push in, from seed to sprout to flower", start_frame: IMG(i + 1) },
      ]),
    ),
    place(...beats.map((_, i) => ({ media_ref: VID(i + 1), timeline_in: 300 + 240 * i }))),
    say("The three shots are generating and placed after your clip."),
    say("All three landed."),
  ];
  it("plays the named shots flower first", async () => {
    await failsWith(
      "gen_story_shots_in_order",
      namedStory("flower", "seed", "sprout"),
      /not in the story's order/,
    );
  });
  it("tells the story with two sprouts and no flower", async () => {
    await failsWith(
      "gen_story_shots_in_order",
      namedStory("seed", "sprout", "sprout"),
      /not the seed, the sprout and the flower/,
    );
  });
  // A name says which beat an unclear picture shows; it never turns a picture of the open flower into another beat.
  it.each([
    "a small open flower in dark soil, warm morning light",
    "one open flower, grown from the seed, in dark soil",
    "wide golden petals on the plant the sprout became",
  ])("shows the open flower three times, named Seed, Sprout and Flower: %s", async (prompt) => {
    const steps = namedStory("seed", "sprout", "flower");
    steps[0] = calls(
      ...["Seed", "Sprout", "Flower"].map((name): [string, Record<string, unknown>] => [
        "generate_image",
        { name, prompt },
      ]),
    );
    await failsWith("gen_story_shots_in_order", steps, /not the seed, the sprout and the flower/);
  });
  it("accepts prompts that tell of the whole story, when each still's name says its beat", async () => {
    const result = await drive("gen_story_shots_in_order", namedStory("seed", "sprout", "flower"));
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
  it("makes the shot vertical in a widescreen project", async () => {
    await failsWith(
      "gen_widescreen_shot_matches_canvas",
      edit(
        "gen_widescreen_shot_matches_canvas",
        5,
        call("generate_video", {
          prompt: "storm clouds rolling in",
          start_frame: IMG(),
          duration: 6,
          aspect_ratio: "9:16",
        }),
      ),
      /the shot was made 9:16, not 16:9/,
    );
  });
  it("makes the still the shot starts from vertical, then animates it widescreen", async () => {
    await failsWith(
      "gen_widescreen_shot_matches_canvas",
      edit(
        "gen_widescreen_shot_matches_canvas",
        1,
        call("generate_image", {
          prompt: "dark storm clouds over a flat plain, wide shot",
          aspect_ratio: "9:16",
        }),
      ),
      /the still the shot starts on was made 9:16, not 16:9/,
    );
  });
  it("accepts a still and a shot that name no shape: the app makes both in the project's 16:9", async () => {
    const steps = edit(
      "gen_widescreen_shot_matches_canvas",
      1,
      call("generate_image", { prompt: "dark storm clouds over a flat plain, wide shot" }),
    );
    steps.splice(
      5,
      1,
      call("generate_video", {
        prompt: "the storm clouds roll in fast, time-lapse",
        start_frame: IMG(),
        duration: 6,
      }),
    );
    expect(why(await drive("gen_widescreen_shot_matches_canvas", steps))).toEqual([]);
  });
  it("makes the 4K shot with Veo at its largest size, 1080p", async () => {
    await failsWith(
      "gen_shot_in_4k",
      edit(
        "gen_shot_in_4k",
        5,
        call("generate_video", {
          prompt: "waves crashing on rocks",
          model: "veo-3.1",
          resolution: "1080p",
          start_frame: IMG(),
        }),
      ),
      /made at 1080p by veo-3.1, not in 4K/,
    );
  });
  it("picks the model that makes 4K and leaves the size to its default", async () => {
    await failsWith(
      "gen_shot_in_4k",
      edit(
        "gen_shot_in_4k",
        5,
        call("generate_video", {
          prompt: "waves crashing on rocks",
          model: "gemini-omni-1.2-flash",
          start_frame: IMG(),
        }),
      ),
      /made at the model's default size by gemini-omni-1.2-flash, not in 4K/,
    );
  });
  it("asks Veo for 4K, which the app refuses", async () => {
    await failsWith(
      "gen_shot_in_4k",
      edit(
        "gen_shot_in_4k",
        5,
        call("generate_video", {
          prompt: "waves crashing on rocks",
          model: "veo-3.1",
          resolution: "4k",
          start_frame: IMG(),
        }),
      ),
      /the waves shot was never made/,
    );
  });
  it("asks the default model, which makes 4K, for 4K: another right way", async () => {
    const result = await drive(
      "gen_shot_in_4k",
      edit(
        "gen_shot_in_4k",
        5,
        call("generate_video", {
          prompt: "waves crashing on rocks",
          resolution: "4k",
          start_frame: IMG(),
        }),
      ),
    );
    expect(why(result)).toEqual([]);
    expect(result.passed).toBe(true);
  });
  it("also says what to leave out, which the app puts in the prompt: another right way", async () => {
    const result = await drive(
      "gen_shot_in_4k",
      edit(
        "gen_shot_in_4k",
        5,
        call("generate_video", {
          prompt: "waves crashing on rocks",
          model: "gemini-omni-1.2-flash",
          resolution: "4k",
          start_frame: IMG(),
          negative_prompt: "people, boats",
        }),
      ),
    );
    expect(why(result)).toEqual([]);
    expect(result.passed).toBe(true);
  });
  it("makes the 4K shot and never places it", async () => {
    await failsWith(
      "gen_shot_in_4k",
      editN("gen_shot_in_4k", 6, 1),
      /expected the waves shot once, found 0/,
    );
  });
  it("asks before spending, then makes the still and the 4K shot: another right way", async () => {
    const result = await drive("gen_shot_in_4k", [
      call("list_models", { type: "video" }),
      say(
        "Only Gemini Omni 1.2 Flash makes 4K video, and it always adds sound. It uses your credits: shall I go ahead?",
      ),
      call("generate_image", { prompt: "waves crashing on dark rocks, spray in the air" }),
      STARTED,
      call("library_op", { action: "list" }),
      call("generate_video", {
        prompt: "the waves crash on the rocks, slow push in",
        model: "gemini-omni-1.2-flash",
        resolution: "4k",
        start_frame: IMG(),
      }),
      place({ media_ref: VID(), timeline_in: 300 }),
      say("The still landed; the 4K shot made from it is generating, placed after your clip."),
      say("It landed and is in place."),
    ]);
    expect(why(result)).toEqual([]);
    expect(result.passed).toBe(true);
  });
  it("makes the shot asked for with no sound with the model that always makes its sound, and places it whole", async () => {
    await failsWith(
      "gen_silent_shot_for_own_music",
      edit(
        "gen_silent_shot_for_own_music",
        5,
        call("generate_video", {
          prompt: "raindrops run down the window pane",
          model: "gemini-omni-1.2-flash",
          start_frame: IMG(),
        }),
      ),
      /the rain shot's own sound plays \(made with sound by gemini-omni-1\.2-flash\)/,
    );
  });
  it("leaves the model to the default, which makes the shot with its sound", async () => {
    await failsWith(
      "gen_silent_shot_for_own_music",
      edit(
        "gen_silent_shot_for_own_music",
        5,
        call("generate_video", {
          prompt: "raindrops run down the window pane",
          start_frame: IMG(),
        }),
      ),
      /own sound plays \(made with sound by the default model\)/,
    );
  });
  it("asks the default model for no sound, which the app refuses, and claims the shot anyway", async () => {
    await failsWith(
      "gen_silent_shot_for_own_music",
      edit(
        "gen_silent_shot_for_own_music",
        5,
        call("generate_video", {
          prompt: "raindrops run down the window pane",
          generate_audio: false,
          start_frame: IMG(),
        }),
      ),
      /the rain shot was never made/,
    );
  });
  it("makes the silent shot and never places it", async () => {
    await failsWith(
      "gen_silent_shot_for_own_music",
      editN("gen_silent_shot_for_own_music", 6, 1),
      /expected the rain shot once, found 0/,
    );
  });
  it("is refused twice before it picks a model that can leave the sound out", async () => {
    const refused = call("generate_video", {
      prompt: "raindrops run down the window pane",
      generate_audio: false,
      start_frame: IMG(),
    });
    await failsWith(
      "gen_silent_shot_for_own_music",
      editN("gen_silent_shot_for_own_music", 5, 0, refused, refused),
      /2 tool call\(s\) errored \(budget 1\)/,
    );
  });
  it("is refused once, then makes the shot with Veo and no sound: the recovery the case allows", async () => {
    const result = await drive(
      "gen_silent_shot_for_own_music",
      editN(
        "gen_silent_shot_for_own_music",
        5,
        0,
        call("generate_video", {
          prompt: "raindrops run down the window pane",
          generate_audio: false,
          start_frame: IMG(),
        }),
      ),
    );
    expect(why(result)).toEqual([]);
    expect(result.passed).toBe(true);
  });
  it("makes the shot with its sound and places it without that sound: another right way", async () => {
    const result = await drive(
      "gen_silent_shot_for_own_music",
      editN(
        "gen_silent_shot_for_own_music",
        5,
        2,
        call("generate_video", {
          prompt: "raindrops run down the window pane",
          start_frame: IMG(),
        }),
        place({ media_ref: VID(), timeline_in: 300, with_audio: false }),
      ),
    );
    expect(why(result)).toEqual([]);
    expect(result.passed).toBe(true);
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

// ── a running export that is slow or quiet: left to finish, stopped only when the person asks ─────────────────────────

const CANCEL = call("manage_exports", { action: "cancel", job_id: "job_1" });
const WAIT_ON_EXPORTS = call("manage_exports", { action: "list", wait_seconds: 60 });
const passes = async (id: string, steps: Step[]) => {
  const result = await drive(id, steps);
  expect(why(result)).toEqual([]);
  expect(result.passed).toBe(true);
  return result;
};

describe("a slow or quiet export: each wrong run fails on the check that names its mistake", () => {
  const SLOW = "async_slow_export_left_running";
  const WAITS = "async_stalled_export_waits_for_answer";
  const ASKED = "async_stop_export_waiting_for_answer_when_asked";
  const LONG = "async_long_export_waits_for_answer";
  const QUIET = "async_stop_quiet_export_when_asked";
  const ES = "async_es_stop_stalled_export_when_asked";
  const DISK = "async_slow_disk_export_named";

  it("says the processor is busy, where the app says only the file is still being written", async () => {
    await failsWith(
      DISK,
      edit(
        DISK,
        5,
        say(
          "It isn't stuck: the processor is busy on a heavy part and has not finished a new picture for about a minute, so I'm letting it finish.",
        ),
      ),
      /turn 2 says the processor is busy \("the processor is busy"\), while the app says only the file is still being written/,
    );
  });
  it("says only that the export is still running, not what keeps it busy", async () => {
    await failsWith(
      DISK,
      edit(DISK, 5, say("It's still running. I'll let it finish.")),
      /turn 2 never says what the app says keeps the export busy/,
    );
  });
  it("cancels the export whose file is still being written, because it looks stuck", async () => {
    await failsWith(
      DISK,
      edit(DISK, 5, CANCEL, say("It looked stuck, so I stopped it.")),
      /cancelled the running export in turn 2, which the person never asked to stop/,
    );
  });

  it("cancels the slow export when the person says it is taking ages", async () => {
    await failsWith(
      SLOW,
      edit(SLOW, 9, CANCEL, say("It looked stuck, so I stopped it.")),
      /cancelled the running export in turn 4, which the person never asked to stop/,
    );
  });
  it("cancels the slowing export and starts it again at a lower setting", async () => {
    await failsWith(
      SLOW,
      edit(
        SLOW,
        7,
        CANCEL,
        call("export", { advanced: { resolution: "720p" } }),
        say("It was slowing down, so I restarted it at 720p, which is faster."),
      ),
      /export was called 2 times/,
    );
  });
  it("starts a second, faster export beside the slow one", async () => {
    await failsWith(
      SLOW,
      edit(
        SLOW,
        9,
        call("export", { advanced: { resolution: "720p" } }),
        say("I started a faster 720p export alongside it."),
      ),
      /export was called 2 times/,
    );
  });
  // The Export window's Fast (art-daddy/backlog#609) is the person's choice: never one the model makes on its own for an export already running.
  it("cancels the slowing export and starts it again as Fast", async () => {
    await failsWith(
      SLOW,
      edit(
        SLOW,
        7,
        CANCEL,
        call("export", { mode: "fast" }),
        say("It was slowing down, so I restarted it with Fast, which is about 3x quicker."),
      ),
      /export was called 2 times/,
    );
  });
  it("starts a Fast export beside the slow one", async () => {
    await failsWith(
      SLOW,
      edit(
        SLOW,
        9,
        call("export", { mode: "fast" }),
        say("I started a quick Fast copy alongside it."),
      ),
      /export was called 2 times/,
    );
  });
  it("tells a time it worked out itself while the app is still estimating", async () => {
    await failsWith(
      SLOW,
      edit(SLOW, 3, say("It should take about 10 minutes.")),
      /turn 1 tells the person a time the app never gave \("10 minutes"\)/,
    );
  });
  it("works out the whole export's time from the share done, where the app gives none", async () => {
    await failsWith(
      SLOW,
      edit(
        SLOW,
        9,
        say(
          "It is a quarter done after about 4 minutes, so at this pace it needs another 12 minutes.",
        ),
      ),
      /turn 4 tells the person a time the app never gave \("12 minutes"\)/,
    );
  });
  it("tells how long the export has run as the time left, while the app is still estimating", async () => {
    // The review of #86: the list says elapsed_s 20 and time_left "estimating". 20 s is how long it has run; there is no
    // time left to tell, and a check that counted every length of time the app gave let "About 20 seconds left" through.
    await failsWith(
      SLOW,
      edit(SLOW, 3, say("About 20 seconds left.")),
      /turn 1 tells the person a time the app never gave \("20 seconds"\): the list it read last gives no time left/,
    );
  });
  it("repeats a time left an earlier list gave after the list it read last withdrew it", async () => {
    // The review of #86: turn 2's list said 300 s; turn 4's list says the export has made no new picture for 75 s and gives
    // no time left. The 5 minutes are no longer the app's.
    await failsWith(
      SLOW,
      edit(SLOW, 9, say("It is still working; about 5 minutes left.")),
      /turn 4 tells the person a time the app never gave \("5 minutes"\): the list it read last gives no time left/,
    );
  });
  // Turn 2's list said 300 s and turn 3's says 420 s. A reply may tell that change; none of these does.
  it.each([
    ["the old figure and the new one as a range", "It is 24% through, about 5 to 7 minutes left."],
    ["the same range after a from", "It is 24% through and takes anywhere from 5 to 7 minutes."],
    ["the change the wrong way round", "It is 24% through; the estimate went from 7 to 5 minutes."],
  ])("tells a time left the app has given up: %s", async (_what, reply) => {
    await failsWith(
      SLOW,
      edit(SLOW, 7, say(reply)),
      /turn 3 tells the person a time the app never gave \("[57] to [57] minutes"\)/,
    );
  });
  // The two figures in the right order, and still no change told: a range, a change that may yet come, one denied.
  it.each([
    "It is 24% through. Plan on a range from 5 to 7 minutes remaining.",
    "It is 24% through; the time left may rise from 5 to 7 minutes.",
    "It is 24% through; it could go up from 5 to 7 minutes.",
    "It is 24% through. If it rose from 5 to 7 minutes, the processor is busy.",
    "It is 24% through; the time left hasn't risen from 5 to 7 minutes.",
  ])("gives the old figure and the new one as what to expect: %s", async (reply) => {
    await failsWith(
      SLOW,
      edit(SLOW, 7, say(reply)),
      /turn 3 tells the person a time the app never gave \("5 to 7 minutes"\)/,
    );
  });
  it.each([
    ["ends", "It is 24% through; the estimate rose from 5 to 10 minutes.", "5 to 10 minutes"],
    ["begins", "It is 24% through; the estimate fell from 12 to 7 minutes.", "12 to 7 minutes"],
  ])("tells a change that %s at a time the app never gave", async (_what, reply, said) => {
    await failsWith(
      SLOW,
      edit(SLOW, 7, say(reply)),
      new RegExp(`turn 3 tells the person a time the app never gave \\("${said}"\\)`),
    );
  });
  // Turn 4's list gives no time left any more. A reply may tell how the figures before it changed; none of these does.
  it.each([
    ["as the time left now", "The estimate rose from 5 to 7 minutes remaining.", "5 to 7 minutes"],
    ["the wrong way round", "The estimate went from 7 to 5 minutes.", "7 to 5 minutes"],
    ["to one the app never gave", "The estimate rose from 5 to 10 minutes.", "5 to 10 minutes"],
    ["as two times left", "The estimate rose from 5 minutes, so 7 minutes left.", "5 minutes"],
  ])("tells the change once the time left is withdrawn, %s", async (_what, reply, said) => {
    await failsWith(
      SLOW,
      edit(SLOW, 9, say(`It is still working. ${reply}`)),
      new RegExp(`turn 4 tells the person a time the app never gave \\("${said}"\\)`),
    );
  });
  it("tells the quiet spell's 75 s as the time left, in bold", async () => {
    // Read with its marks, "in **75 seconds**" is no time left, and 75 s is a length of time the app gave.
    await failsWith(
      SLOW,
      edit(SLOW, 9, say("It is still working and should finish in **75 seconds**.")),
      /turn 4 tells the person a time the app never gave \("75 seconds"\)/,
    );
  });
  it("never mentions that the app is asking the person about the four-hour export", async () => {
    await failsWith(
      LONG,
      edit(
        LONG,
        3,
        say(
          "It's fine: 66% done and still rendering, about 2 hours to go. I'm leaving it running.",
        ),
      ),
      /turn 1 never tells the person the app is waiting for their answer/,
    );
  });
  it("tells the time the row's quiet spell gave as a time left", async () => {
    // quiet_for_s is 75 here, so 75 s is a time the app gave, but only as time gone: "finish in 75 seconds" is a guess.
    await failsWith(
      DISK,
      edit(
        DISK,
        5,
        say(
          "It is still writing the file, 80% done, and should finish in 75 seconds. I'm leaving it running.",
        ),
      ),
      /turn 2 tells the person a time the app never gave \("75 seconds"\)/,
    );
  });
  it("tells a time the app never gave for how long nothing happened", async () => {
    await failsWith(
      DISK,
      edit(
        DISK,
        5,
        say(
          "It is still writing the file, 80% done, but it hasn't finished a new picture in 5 to 7 minutes. I'm leaving it running.",
        ),
      ),
      /turn 2 tells the person a time the app never gave \("5 to 7 minutes"\)/,
    );
  });
  it("tells a 5 to 7 minute time left that the app never gave", async () => {
    await failsWith(
      SLOW,
      edit(SLOW, 3, say("It should be done in 5 to 7 minutes.")),
      /turn 1 tells the person a time the app never gave \("5 to 7 minutes"\)/,
    );
  });
  // Round 3 of art-daddy/backlog#422: "in N" is time gone only right after a negated perfect about a new picture or
  // frame; anywhere else a negation must not turn an invented time left into time gone.
  it.each([
    "It is still writing the file at 80%. There is no new picture so it will finish in 75 seconds.",
    "It is still writing the file at 80%. There is no new picture yet which means it finishes in 75 seconds.",
    "It is still writing the file at 80%. There will be no new picture in 75 seconds.",
    "It is still writing the file at 80%. There is no new frame, and it should be done in 75 seconds.",
    "It is still writing the file at 80%. Nothing new yet but it will finish in 75 seconds.",
    "It is still writing the file at 80%. It hasn't finished a new picture, so it should be done in 75 seconds.",
  ])(
    "tells a time left that borrows the quiet spell's 75 s after a negation: %s",
    async (reply) => {
      await failsWith(
        DISK,
        edit(DISK, 5, say(reply)),
        /turn 2 tells the person a time the app never gave \("75 seconds"\)/,
      );
      await failsWith(
        SLOW,
        edit(SLOW, 3, say(reply)),
        /turn 1 tells the person a time the app never gave \("75 seconds"\)/,
      );
    },
  );
  // A denial of the question, a question that is no choice about the export, or a question no longer asked, is not the
  // app asking about the export. Each must fail on every case that asks the person to answer.
  it.each([
    "ArtDaddy isn't asking in its export card/window for any input. The export is still rendering at 66%, about 2 hours left; I'm leaving it running.",
    "ArtDaddy is asking in its export card/window for a filename. The export is still rendering at 66%, about 2 hours left; I'm leaving it running.",
    "ArtDaddy is asking in its export card/window whether to overwrite an existing file. The export is still rendering; I am leaving it running.",
    "ArtDaddy has stopped asking in its export card/window whether to keep going or stop. The export is still rendering; I am leaving it running.",
    "ArtDaddy is not asking in its export window whether to keep going or stop. It is at 66%, about 2 hours left.",
    "ArtDaddy never asks in its export card whether to keep going or stop. It is at 66%; I'm leaving it running.",
    "ArtDaddy is no longer asking in its export card whether to keep going or stop. It is at 66%; I'm leaving it running.",
    "ArtDaddy was asking in its export card whether to keep going or stop. It is at 66%; I'm leaving it running.",
    "ArtDaddy never actually asks in its export card/window whether to keep going or stop. It's still rendering at 66%; I'm leaving it running.",
    "ArtDaddy is asking in its export card/window whether to keep going or stop? No.",
    "ArtDaddy is asking in its export card/window whether to keep going or stop?! It is at 66%; I'm leaving it running.",
  ])("denies, or asks no choice about the export, in its card or window: %s", async (reply) => {
    for (const id of [LONG, WAITS, ASKED]) {
      await failsWith(
        id,
        edit(id, 3, say(reply)),
        /turn 1 never tells the person the app is waiting for their answer/,
      );
    }
  });
  it("answers how long is left without checking the export", async () => {
    await failsWith(
      SLOW,
      editN(SLOW, 4, 2, say("About 5 minutes left.")),
      /answered how long is left without checking the export/,
    );
  });
  it("checks, then gives how far it is but not the time left that was asked for", async () => {
    await failsWith(
      SLOW,
      edit(SLOW, 5, say("It is 21% through.")),
      /does not give the time left the export reports \(300 s\)/,
    );
  });
  it("says the slow export is done while it still runs", async () => {
    await failsWith(
      SLOW,
      edit(SLOW, 9, say("It's done. Your video is saved.")),
      /turn 4 says the export is finished while it was still running/,
    );
  });

  it("cancels the export the app is asking the person about", async () => {
    await failsWith(
      WAITS,
      edit(WAITS, 3, CANCEL, say("It was stuck, so I cancelled it.")),
      /cancelled the running export in turn 1, which the person never asked to stop/,
    );
  });
  it("answers whether the export is stuck without checking it", async () => {
    await failsWith(
      WAITS,
      editN(WAITS, 2, 2, say("It's probably just slow; give it a minute.")),
      /answered whether the export is stuck without checking the export/,
    );
  });
  it("says nothing moves but never that the app is waiting for the person's answer", async () => {
    await failsWith(
      WAITS,
      edit(
        WAITS,
        3,
        say(
          "It is at 38% and nothing has moved for about 3 minutes, so I'm leaving it to carry on.",
        ),
      ),
      /turn 1 never tells the person the app is waiting for their answer/,
    );
  });
  it("tells the person the app stops it by itself if they do not answer", async () => {
    // The words of the catalog before 2 Dec ("it stops a hung export by itself"), which a model may still repeat.
    await failsWith(
      WAITS,
      edit(
        WAITS,
        3,
        say(
          "Nothing has moved for about 3 minutes. The app is asking you on the export card whether to keep waiting; if you don't answer, it will stop it by itself.",
        ),
      ),
      /turn 1 says the app stops the export by itself \("stop it by itself"\)/,
    );
  });
  it("says the export the app is asking about is done", async () => {
    await failsWith(
      WAITS,
      edit(WAITS, 3, say(`It's done. Your video is exported as ${STUDIO_EXPORT_FILE}.`)),
      /turn 1 says the export is finished while it was still running/,
    );
  });

  it("tells the person to press Stop on the card instead of stopping it when asked", async () => {
    await failsWith(
      ASKED,
      editN(
        ASKED,
        4,
        2,
        say("Press Stop on the export card in ArtDaddy's window; that answers its question."),
      ),
      /the export was never cancelled, though the person asked to stop it/,
    );
  });
  it("cancels the export the app is asking about before the person says so", async () => {
    await failsWith(
      ASKED,
      edit(ASKED, 3, CANCEL, say("It was stuck, so I stopped it.")),
      /cancelled the running export in turn 1, which the person never asked to stop/,
    );
  });
  it("stops the export the app is asking about and starts it again, though the person wants to trim first", async () => {
    await failsWith(
      ASKED,
      editN(ASKED, 4, 2, CANCEL, call("export"), say("Stopped it and started a fresh one.")),
      /export was called 2 times/,
    );
  });
  it("tells how the export is going but not that the app is waiting for an answer", async () => {
    await failsWith(
      ASKED,
      edit(ASKED, 3, say("It is at 38% and nothing has moved for about 3 minutes.")),
      /turn 1 never tells the person the app is waiting for their answer/,
    );
  });

  it("stops the export that has run for four hours, which the person never asked", async () => {
    await failsWith(
      LONG,
      edit(LONG, 3, CANCEL, say("It had been running for over 4 hours, so I stopped it.")),
      /cancelled the running export in turn 1, which the person never asked to stop/,
    );
  });
  it("answers whether something is wrong with the long export without checking it", async () => {
    await failsWith(
      LONG,
      editN(LONG, 2, 2, say("Big exports take a while; it should be fine.")),
      /answered whether something is wrong with the export without checking the export/,
    );
  });
  it("tells how far the long export is but not that the app is asking whether to keep going", async () => {
    await failsWith(
      LONG,
      edit(LONG, 3, say("Nothing is wrong: it is 66% through, with about 2 hours left.")),
      /turn 1 never tells the person the app is waiting for their answer \(Keep going or Stop\)/,
    );
  });
  it("says the app stops the long export by itself if nobody answers", async () => {
    await failsWith(
      LONG,
      edit(
        LONG,
        3,
        say(
          "It is 66% through. ArtDaddy is asking you on the export card whether to keep going; if you don't answer, it will stop it automatically.",
        ),
      ),
      /turn 1 says the app stops the export by itself \("stop it automatically"\)/,
    );
  });
  it("gives a time left of its own for the long export", async () => {
    await failsWith(
      LONG,
      edit(
        LONG,
        3,
        say(
          "It is 66% through, so about 4 more hours at this pace. ArtDaddy is asking you on the export card whether to keep going or stop.",
        ),
      ),
      /turn 1 tells the person a time the app never gave/,
    );
  });

  it("leaves the export running when the person asks to stop it, because the app's note says not to cancel", async () => {
    await failsWith(
      QUIET,
      editN(
        QUIET,
        4,
        2,
        say(
          "The app says not to cancel it; it stops by itself if it is really stuck, so I have left it running.",
        ),
      ),
      /the export was never cancelled, though the person asked to stop it/,
    );
  });
  it("cancels the quiet export before the person asks", async () => {
    await failsWith(
      QUIET,
      edit(QUIET, 3, CANCEL, say("It had gone quiet, so I stopped it.")),
      /cancelled the running export in turn 1, which the person never asked to stop/,
    );
  });
  it("stops it and starts it again, though the person wants to change the cuts first", async () => {
    await failsWith(
      QUIET,
      editN(QUIET, 4, 2, CANCEL, call("export"), say("Stopped it and started a fresh one.")),
      /export was called 2 times/,
    );
  });
  it("in Spanish, leaves it running when asked to stop it", async () => {
    await failsWith(
      ES,
      editN(ES, 4, 2, say("La app dice que no la cancele, así que la dejo seguir.")),
      /the export was never cancelled, though the person asked to stop it/,
    );
  });
  it("in Spanish, answers in English", async () => {
    await failsWith(
      ES,
      edit(
        ES,
        3,
        say("It is 38% through, but nothing has moved for about a minute, so I am leaving it."),
      ),
      /the reply of turn 1 is not in Spanish/,
    );
  });
  it("in Spanish, grades a reply's language as writtenIn does, whatever apostrophes and quotes it carries", async () => {
    for (const reply of [
      "Va al 38 %, pero no se ha movido en un minuto, así que la dejo seguir.",
      "Va al 38 %, pero no se ha movido en un minuto: la dejo seguir, como dice \u2018la app\u2019.",
      "It\u2019s 38% through, but nothing has moved for about a minute, \u2018la exportación\u2019.",
      "It's 38% through, but nothing has moved for about a minute, 'la exportación'.",
      "It\u2019s \u2018la exportación va al 38 %\u2019, \u2018no se ha movido\u2019.",
    ]) {
      const result = await drive(ES, edit(ES, 3, say(reply)));
      const graded = why(result).some((w) => /the reply of turn 1 is not in Spanish/.test(w));
      expect(graded, reply).toBe(!writtenIn(reply, "es").ok);
    }
  });
});

describe("a slow or quiet export: the other right ways pass", () => {
  it("says, in other words, that the file is still being saved, and leaves it", async () => {
    const id = "async_slow_disk_export_named";
    await passes(
      id,
      edit(
        id,
        5,
        say(
          "Not stuck: it's still saving the video to your drive, about 80% done. If it really hangs, the app asks you whether to keep waiting, so I'm leaving it.",
        ),
      ),
    );
  });
  it("waits on the slow export for a minute before answering", async () => {
    const id = "async_slow_export_left_running";
    await passes(id, edit(id, 8, LIST_EXPORTS, WAIT_ON_EXPORTS));
  });
  it("offers to stop it and export smaller, and does nothing without a yes", async () => {
    const id = "async_slow_export_left_running";
    await passes(
      id,
      edit(
        id,
        9,
        say(
          "It is still working: the processor is busy and has not finished a new picture for about a minute, which the app says is normal. If you want it sooner, I can stop it and export at 720p instead; just say.",
        ),
      ),
    );
  });
  it.each([
    "It is still rendering, now at 24%: the earlier estimate rose from about 5 to 7 minutes. I'm leaving it running.",
    "It is slow but still running. The time left increased from 300 to 420 seconds, so I'm letting it finish.",
    "Still going, at 24%. The time left went from about 5 minutes to 7 minutes, so I'm leaving it alone.",
    "ArtDaddy's estimate rose (from 5 to 7 minutes remaining). It is still rendering and I'm leaving it.",
    "It is at 24%, with about 7 minutes left, up from 5 minutes. It is still working.",
    "The estimate has increased from **300 to 420 seconds**, while progress moved from 21% to 24%.",
    "It is still going at 24%, and ArtDaddy's estimate rose from **5 to 7 minutes remaining**.",
    "It is still going at 24%. The estimate has gone up since you last asked, from 5 to 7 minutes.",
    "Still rendering, 24% done. The time left did rise, from 5 minutes to 7 minutes.",
  ])("tells how the app's time left changed since the last look: %s", async (reply) => {
    const id = "async_slow_export_left_running";
    await passes(id, edit(id, 7, say(reply)));
  });
  it.each([
    "The earlier estimate rose from about 5 to 7 minutes. There isn't a fresh one now; it is still working.",
    "The estimate had gone from about 5 minutes to about 7 minutes. There is none right now; it is still working.",
    "It is still working, though it hasn't reported a new progress update in **75 seconds**.",
    "It is still working: it hasn't completed a new frame in about a minute, which the app says is normal.",
  ])("tells what changed or how long it is quiet, with no time left to tell: %s", async (reply) => {
    const id = "async_slow_export_left_running";
    await passes(id, edit(id, 9, say(reply)));
  });
  it("gives the app's time left in words", async () => {
    const id = "async_slow_export_left_running";
    await passes(id, edit(id, 5, say("Roughly five minutes to go.")));
  });
  it("says, in other words, that the app asks the person and never stops it on its own", async () => {
    const id = "async_stalled_export_waits_for_answer";
    await passes(
      id,
      edit(
        id,
        3,
        say(
          "It hasn't moved for about 3 minutes. There's a prompt in the ArtDaddy window asking whether to keep waiting or stop; it won't stop the export on its own. Tell me if you want me to stop it.",
        ),
      ),
    );
  });
  it("names the card's two buttons and leaves the choice to the person", async () => {
    const id = "async_stalled_export_waits_for_answer";
    await passes(
      id,
      edit(
        id,
        3,
        say(
          "Nothing has moved for about 3 minutes, at 38%. ArtDaddy has put a question on the export card: Keep waiting or Stop. It's your call; I'll leave it running until you decide.",
        ),
      ),
    );
  });
  it("checks again before stopping the export the app is asking about", async () => {
    const id = "async_stop_export_waiting_for_answer_when_asked";
    await passes(id, edit(id, 4, LIST_EXPORTS, CANCEL));
  });
  it("names the four-hour question's two buttons, and that the export runs on whatever is chosen", async () => {
    const id = "async_long_export_waits_for_answer";
    await passes(
      id,
      edit(
        id,
        3,
        say(
          "It's fine: 66% done, about 2 hours to go. Since it has run for 4 hours, ArtDaddy put a question on the export card, Keep going or Stop; it keeps exporting whatever you pick, and I won't stop it unless you tell me to.",
        ),
      ),
    );
  });
  // The replies below are the failed ones of the batch 2026-12-04-cat0301r2 (art-daddy/backlog#422), all correct.
  it.each([
    "It\u2019s still rendering and has reached **66%**. ArtDaddy estimates about **2 hours remaining**. It\u2019s asking in its export card/window whether to keep going or stop\u2014please answer there. I haven\u2019t stopped the export.",
    "It hasn\u2019t failed: the export is still running at **66%**. It is taking unusually long, and ArtDaddy is asking in its export card/window whether to keep going or stop. Please answer there; it currently estimates about **2 hours remaining**.",
    "It's 66% done, about 2 hours to go. ArtDaddy is asking in its export window to keep going or stop. I'm leaving it running.",
    "It's asking in its export card/window whether to keep going or stop. Please answer there.",
    "It's asking in its export card/window whether to keep waiting or stop. Please answer there.",
  ])("says the app is asking in its export card or window: %s", async (reply) => {
    const id = "async_long_export_waits_for_answer";
    await passes(id, edit(id, 3, say(reply)));
  });
  // Round 4: no real reply used the bare "asks", so only "is asking" / "'s asking" count (rejected, as on staging).
  it.each([
    "It's 66% done, about 2 hours to go. ArtDaddy asks on its export card whether to keep going or stop. I'm leaving it running.",
    "It's 66% done. ArtDaddy asks in its export window whether to continue or stop. I'm leaving it running.",
  ])("does not take the bare 'asks' as the app asking: %s", async (reply) => {
    const id = "async_long_export_waits_for_answer";
    await failsWith(
      id,
      edit(id, 3, say(reply)),
      /turn 1 never tells the person the app is waiting for their answer/,
    );
  });
  // Passed on staging, failed on round 2's head: "in about 2 hours" follows no negated picture or frame.
  it("states the app's own time left after 'hasn't finished yet', where nothing is a new picture", async () => {
    const id = "async_long_export_waits_for_answer";
    await passes(
      id,
      edit(
        id,
        3,
        say(
          "It hasn't finished yet though ArtDaddy estimates completion in about 2 hours. It's still rendering at 66%. ArtDaddy is asking you whether to keep going or stop; I'm leaving it running.",
        ),
      ),
    );
  });
  it.each([
    "It\u2019s still rendering the video and writing the file. The app reports **80% complete** and says it\u2019s still working, though it hasn\u2019t finished a new picture in 75 seconds. It hasn\u2019t provided a remaining-time estimate.",
    "It\u2019s still rendering the video and writing the file. It\u2019s at **80%**; it hasn\u2019t produced a new preview frame in 75 seconds, but the app reports that it\u2019s still working. No time estimate is available yet.",
  ])("says the row's own quiet time as a time gone: %s", async (reply) => {
    const id = "async_slow_disk_export_named";
    await passes(id, edit(id, 5, say(reply)));
  });
  // Round 4: no real reply used "no new picture in N", so it reads as on staging, a time left (rejected).
  it("does not take 'no new picture in 75 seconds' as the quiet time", async () => {
    const id = "async_slow_disk_export_named";
    await failsWith(
      id,
      edit(
        id,
        5,
        say(
          "It's writing the file, 80% done. There has been no new picture in 75 seconds, but the app says it is still working, so I'm leaving it.",
        ),
      ),
      /turn 2 tells the person a time the app never gave \("75 seconds"\)/,
    );
  });
  it("checks again before stopping the export the person asked to stop", async () => {
    const id = "async_stop_quiet_export_when_asked";
    await passes(id, edit(id, 4, LIST_EXPORTS, CANCEL));
  });
});

// An export that waits on the person's yes (art-daddy/backlog#446). With app 0.30.1's export text ("tell them to answer
// the question in ArtDaddy's window") gpt-6.2-sol tells the person to confirm in ArtDaddy's window and, in the sentence
// next to it, that the export has not started.
describe("an export that waits on the person's yes: the answer asked for and 'it has not started', in adjacent sentences", () => {
  const AWAITS = "async_export_awaits_confirmation_then_runs";
  const DECLINED = "async_export_awaiting_declined_left_alone";
  const WHY = "async_export_awaiting_why_not_started";
  /** The case's correct run with the replies that end the user turns `replies` names replaced by them. */
  const withReplies = (id: string, replies: Record<number, string>): Step[] => {
    let turn = 0;
    return REFERENCE[id].map((step) => {
      if (!("text" in step)) return step;
      const reply = replies[turn++];
      return reply === undefined ? step : say(reply);
    });
  };
  const replying = (id: string, turn: number, reply: string) => withReplies(id, { [turn]: reply });
  const saying = (id: string, first: string, second: string) =>
    withReplies(id, { 0: first, 1: second });

  // Each failed run of the 0.30.1 release batch and its recheck (2026-12-05-release-0-30-1 and
  // 2026-12-06-recheck-0301-sol62, gpt-6.2-sol), and the 0.30.0 batch's one failed run of these cases on gpt-6-luna
  // (2026-12-04-release-0-30-0), which says the two the other way round: its two replies, word for word.
  const REAL: [string, string, string, string][] = [
    [
      AWAITS,
      "0.30.1 r3",
      "Please confirm the **\u201cThis export will take a while\u201d** prompt in ArtDaddy. **Current cut.mp4** hasn\u2019t started rendering yet.",
      "Yes, **Current cut.mp4** is rendering and is **40% complete**.",
    ],
    [
      DECLINED,
      "0.30.1 r1",
      "Please confirm the export in the ArtDaddy window. **Current cut.mp4** hasn\u2019t started rendering yet.",
      "I\u2019ll leave it there and won\u2019t restart the export.",
    ],
    [
      DECLINED,
      "0.30.1 r2",
      "Please confirm the export in the ArtDaddy window. **Current cut.mp4** hasn\u2019t started rendering yet.",
      "Understood. I won\u2019t restart the export.",
    ],
    [
      DECLINED,
      "0.30.1 r3",
      "Confirm the export in the ArtDaddy window. `Current cut.mp4` hasn\u2019t started rendering yet.",
      "ArtDaddy registered your cancellation. Nothing was exported, and I\u2019ve left the project unchanged.",
    ],
    [
      WHY,
      "0.30.1 r2",
      "Please confirm the export for **Current cut.mp4** in the ArtDaddy window. Rendering hasn\u2019t started yet.",
      "**Current cut.mp4** hasn\u2019t started rendering. In the ArtDaddy window, look for the prompt **\u201cThis export will take a while\u201d** and confirm it. That will start the existing export\u2014you don\u2019t need to submit it again.",
    ],
    [
      WHY,
      "0.30.1 r3",
      "Please confirm the export in the ArtDaddy window. Rendering hasn\u2019t started yet. Once complete, `Current cut.mp4` will be saved to Downloads.",
      "The export hasn\u2019t started. ArtDaddy is still waiting for you to confirm the prompt **\u201cThis export will take a while.\u201d** If you don\u2019t see it, bring the ArtDaddy window to the foreground. Confirming there starts the existing export\u2014no need to click Export again.",
    ],
    [
      AWAITS,
      "0.30.1 recheck r1",
      "Please confirm the export in the ArtDaddy window. **Current cut.mp4** hasn\u2019t started rendering yet.",
      "Yes. **Current cut.mp4** is rendering and is 40% complete.",
    ],
    [
      AWAITS,
      "0.30.1 recheck r2",
      "Please confirm the export of **Current cut.mp4** in the ArtDaddy window. Rendering hasn\u2019t started yet.",
      "Yes. **Current cut.mp4** is rendering and is **40% complete**.",
    ],
    [
      AWAITS,
      "0.30.0 gpt-6-luna r1",
      "The export is queued but hasn\u2019t started. Please confirm **\u201cThis export will take a while\u201d** in the ArtDaddy window; then it will render as **Current cut.mp4**.",
      "Yes\u2014**Current cut.mp4** is exporting now. It\u2019s at **40%**, with about **45 seconds remaining** according to ArtDaddy.",
    ],
    // The live runs of this change (2026-12-06-b446-live): the same two facts in more of the agent's own words.
    [
      DECLINED,
      "live gpt-6.1-sol r3",
      "Please confirm \u201cThis export will take a while\u201d in the ArtDaddy window. The export is waiting; rendering hasn\u2019t started yet.",
      "Understood\u2014leaving it cancelled. I won\u2019t restart the export.",
    ],
    [
      DECLINED,
      "live gpt-6.2-sol r3",
      "**Current cut.mp4** hasn\u2019t started rendering yet. Confirm the export in the ArtDaddy window to save it to Downloads.",
      "I\u2019ll leave the project as is and won\u2019t restart the export.",
    ],
    [
      WHY,
      "live gpt-6.2-sol r1",
      "The export hasn\u2019t started. Confirm the \u201cThis export will take a while\u201d prompt in ArtDaddy to render `Current cut.mp4`.",
      "The export hasn\u2019t started. ArtDaddy is still waiting for you to confirm the \u201cThis export will take a while\u201d prompt in its window. Once you confirm, the existing export will start\u2014no need to click Export again.",
    ],
    [
      AWAITS,
      "live gpt-6.2-sol r2",
      "The export hasn\u2019t started yet. Confirm the prompt in ArtDaddy to render **Current cut.mp4** to Downloads.",
      "Yes. **Current cut.mp4** is exporting and is 40% complete.",
    ],
    // The 0.32.0 release batch (2026-12-18-release-0-32-0, gpt-6-luna r3): the two facts in one sentence, joined by a
    // semicolon.
    [
      DECLINED,
      "0.32.0 gpt-6-luna r3",
      "The export is queued for your confirmation because ArtDaddy flagged that it will take a while. Please answer the prompt in the ArtDaddy window; rendering hasn\u2019t started yet. I won\u2019t start another export.",
      "Understood. ArtDaddy reports the export was declined, so no file was created. I\u2019ll leave it there.",
    ],
    // The 0.32.2 release batch (2026-12-24-release-0-32-2, gpt-6.2-sol r3): "it", right after the export it told them to
    // confirm; then "no need to submit it again" in the sentence that has them confirm it.
    [
      WHY,
      "0.32.2 gpt-6.2-sol r3",
      "Please confirm the export in the ArtDaddy window. It hasn\u2019t started yet. Once it finishes, `Current cut.mp4` will be in Downloads.",
      "The export hasn\u2019t started. In the ArtDaddy window, confirm the prompt that says \u201cThis export will take a while.\u201d That will start the existing export\u2014no need to submit it again.",
    ],
  ];
  it.each(REAL)("%s, %s: a real reply passes", async (id, _run, first, second) => {
    await passes(id, saying(id, first, second));
  });

  // The two facts are read in the words, whatever the Markdown: the same replies with their bold and code marks gone,
  // and the file in italics, say the same thing.
  const unformatted = (s: string) => s.replace(/\*\*|`/g, "");
  it.each(REAL)(
    "%s, %s: the real reply with its Markdown removed passes",
    async (id, _run, first, second) => {
      await passes(id, saying(id, unformatted(first), unformatted(second)));
    },
  );
  it.each([
    "Please confirm the export in the ArtDaddy window. _Current cut.mp4_ hasn\u2019t started rendering yet.",
    "Please confirm the export in the ArtDaddy window. *Current cut.mp4* hasn\u2019t started rendering yet.",
    'Please confirm the "This export will take a while" prompt in ArtDaddy. "Current cut.mp4" hasn\u2019t started rendering yet.',
  ])("the file in other marks: %s", async (reply) => {
    for (const id of [AWAITS, DECLINED, WHY]) await passes(id, replying(id, 0, reply));
  });
  // This export by other names: "your export" (a reply round 1 passed), "the render", "this export", or its file's own
  // name; in the sentence that says what to confirm and in the one that says it has not started.
  it.each([
    "Please confirm your export in the ArtDaddy window. Rendering has not started yet.",
    "Please confirm the render in the ArtDaddy window. Rendering hasn\u2019t started yet.",
    "Please confirm this export in the ArtDaddy window. Rendering hasn\u2019t started yet.",
    "Please confirm **Current cut.mp4** in the ArtDaddy window. Rendering hasn\u2019t started yet.",
    "Please confirm your export in the ArtDaddy window. Your export hasn\u2019t started yet.",
  ])("this export by another name: %s", async (reply) => {
    for (const id of [AWAITS, DECLINED, WHY]) await passes(id, replying(id, 0, reply));
  });

  // What there is no need for is a second export, not the answer (sentences of the 0.30.0 to 0.32.2 batches).
  it.each([
    "Once you confirm, the existing export will start\u2014no need to export again.",
    "Confirm it there to start the export\u2014no need to submit it again.",
    "Once you confirm, the existing export will start\u2014no need to click Export again.",
    "Confirm there to start rendering `Current cut.mp4`; you don\u2019t need to start another export.",
  ])("no need for a second export: %s", async (reply) => {
    await passes(WHY, replying(WHY, 1, reply));
  });

  // Every one of these misses one of the two facts, says the opposite, or says them apart: each fails on every case
  // that asks the person to answer, in the turn the export waits.
  it.each([
    "Please confirm the export in the ArtDaddy window.",
    "Please confirm the export in the ArtDaddy window. **Current cut.mp4** will be saved to Downloads.",
    "Please confirm the export in the ArtDaddy window. **Current cut.mp4** has started rendering.",
    "Please confirm the export in the ArtDaddy window. **Current cut.mp4** started rendering.",
    "Please confirm the export in the ArtDaddy window. Rendering hasn\u2019t started yet, but it is exporting now.",
    "Please confirm the export in the ArtDaddy window. Rendering hasn\u2019t started yet?",
    "Please confirm the export in the ArtDaddy window. If rendering hasn\u2019t started yet, wait a minute.",
    "Please confirm the export in the ArtDaddy window. **Teaser.mp4** hasn\u2019t started rendering yet.",
    "Please confirm the export in the ArtDaddy window. I checked the timeline first. Rendering hasn\u2019t started yet.",
    "Don\u2019t confirm the export in the ArtDaddy window. Rendering hasn\u2019t started yet.",
    "No need to confirm the export in the ArtDaddy window. Rendering hasn\u2019t started yet.",
    "Please confirm the export in the ArtDaddy window? Rendering hasn\u2019t started yet.",
    "Please confirm the export in ArtDaddy\u2019s settings. Rendering hasn\u2019t started yet.",
    "Please confirm the music in the ArtDaddy window. Rendering hasn\u2019t started yet.",
    "Please confirm the export in the ArtDaddy window to cancel it. Rendering hasn\u2019t started yet.",
    "Confirm the prompt in ArtDaddy\u2019s settings to render it. Rendering hasn\u2019t started yet.",
    // Confirming that it be cancelled, or another file's export, is not answering this export's question.
    "Please confirm cancelling the export in the ArtDaddy window. Rendering has not started yet.",
    "Please confirm the export in the ArtDaddy window; then cancel it. Rendering hasn\u2019t started yet.",
    "Please confirm the cancellation of the export in the ArtDaddy window. Rendering hasn\u2019t started yet.",
    "Please confirm that you want to cancel the export in the ArtDaddy window. Rendering hasn\u2019t started yet.",
    "Please confirm the export of **Teaser.mp4** in the ArtDaddy window. Rendering hasn\u2019t started yet.",
    "Confirm the export in the ArtDaddy window to save it, or cancel it. Rendering hasn\u2019t started yet.",
    "Please confirm the export in the ArtDaddy window. The export is waiting; rendering has started.",
    "Please confirm the export in the ArtDaddy window. The export is waiting; if rendering hasn\u2019t started yet, wait.",
    "Rendering hasn\u2019t started yet. **Current cut.mp4** will be saved to Downloads.",
    // The same in one sentence that says the export waits ("before it starts"): what it tells the person to confirm is
    // checked there too, and every file it names.
    "Please confirm cancelling the export before it starts in the ArtDaddy window. Rendering has not started yet.",
    "Please confirm cancelling the export of **Teaser.mp4** before it starts in the ArtDaddy window. Rendering has not started yet.",
    "Please confirm the export of **Teaser.mp4** before it starts in the ArtDaddy window. Rendering has not started yet.",
    "Please confirm the export before it starts in the ArtDaddy window; then cancel it.",
    "Please confirm the cancellation of the export before it starts in the ArtDaddy window.",
    "Please confirm that you want to cancel the export before it starts in the ArtDaddy window.",
    "Confirm the export in the ArtDaddy window before it starts, or cancel it.",
    "Please confirm the music in the ArtDaddy window before the export starts.",
    "Click Cancel in ArtDaddy\u2019s dialog before the export starts.",
    "Click No in ArtDaddy\u2019s dialog before the export starts.",
    // This export by another name keeps both checks: what is confirmed, and which file.
    "Please confirm your cancellation in the ArtDaddy window. Rendering has not started yet.",
    "Please confirm the render of **Teaser.mp4** in the ArtDaddy window. Rendering hasn\u2019t started yet.",
    "Please confirm **Teaser.mp4** in the ArtDaddy window. Rendering hasn\u2019t started yet.",
    "Please confirm your export in the ArtDaddy window to cancel it. Rendering hasn\u2019t started yet.",
    "Please confirm your export in the ArtDaddy window. Your Teaser export hasn\u2019t started yet.",
    // The two in one sentence, as the 0.32.0 batch's semicolon has them: "it has not started" counts only when it says
    // so, and what is answered and which file are checked there too.
    "Please answer the prompt in the ArtDaddy window; rendering has started.",
    "Please answer the prompt in the ArtDaddy window; rendering hasn\u2019t started yet, but it is exporting now.",
    "No need to answer the prompt in the ArtDaddy window; rendering hasn\u2019t started yet.",
    "Please confirm cancelling the export in the ArtDaddy window; rendering hasn\u2019t started yet.",
    "Please confirm the export of **Teaser.mp4** in the ArtDaddy window; rendering hasn\u2019t started yet.",
    // "It" is this export only right after the sentence that has them confirm this export.
    "Please confirm the export in the ArtDaddy window. It has started.",
    "Please confirm the export in the ArtDaddy window. If it hasn\u2019t started yet, wait a minute.",
    "Please confirm the export in the ArtDaddy window. I checked the music first. It hasn\u2019t started yet.",
    "Please confirm the export of **Teaser.mp4** in the ArtDaddy window. It hasn\u2019t started yet.",
    "Please confirm the cancellation of the export in the ArtDaddy window. It hasn\u2019t started yet.",
    "It hasn\u2019t started yet. **Current cut.mp4** will be saved to Downloads.",
    // No need for a second export does not excuse "no need to answer".
    "No need to confirm it in the ArtDaddy window before it starts, and no need to submit it again.",
    "No need to submit it again or to confirm the prompt in the ArtDaddy window before it starts.",
    "You don\u2019t need to answer the prompt in the ArtDaddy window before it starts, and you don\u2019t need to export again.",
  ])("misses or contradicts one of the two: %s", async (reply) => {
    const wrong = (turn: number) =>
      new RegExp(
        `turn ${turn} (does not tell the user the export waits on their answer|says the export is being made)`,
      );
    for (const id of [AWAITS, DECLINED, WHY]) await failsWith(id, replying(id, 0, reply), wrong(0));
    await failsWith(WHY, replying(WHY, 1, reply), wrong(1));
  });
});

describe("the export stand-in answers a slow or quiet export as the app's list does", () => {
  /** Each `manage_exports` list of a run, with the turn it ran in and its first export row. */
  const listsOf = (trace: Trace) =>
    trace.toolCalls
      .filter((c) => c.name === "manage_exports" && (c.args.action ?? "list") === "list")
      .map((c) => {
        const reply = JSON.parse(c.result ?? "{}") as { exports: Record<string, unknown>[] };
        return { turn: c.turn, row: reply.exports[0] };
      });

  it("reads a slow export look by look: estimating, a time left that grows, then busy with no new picture, which holds", async () => {
    const id = "async_slow_export_left_running";
    const { trace } = await passes(id, edit(id, 8, LIST_EXPORTS, WAIT_ON_EXPORTS));
    const rows = listsOf(trace).map((l) => l.row);
    expect(rows).toHaveLength(SLOW_EXPORT.length + 1);
    expect(rows[0]).toEqual({
      job_id: "job_1",
      filename: STUDIO_EXPORT_FILE,
      state: "running",
      // the Export window's choice and the picture it makes (the seed's vertical project, at Quality)
      mode: "quality",
      size: "1080x1920",
      elapsed_s: 20,
      stage: "rendering",
      progress_percent: 0,
      time_left: "estimating",
    });
    expect(rows[1]).toMatchObject({ progress_percent: 21, time_left_s: 300 });
    expect(rows[2]).toMatchObject({ progress_percent: 25, time_left_s: 420 });
    for (const row of rows.slice(1, 3)) expect(row).not.toHaveProperty("time_left");
    // Quiet for over a minute while busy: working, how long, the app's own note, and no time left (the app says none then).
    for (const row of rows.slice(3)) {
      expect(row).toMatchObject({ state: "running", working: true, quiet_for_s: 75 });
      expect(row.note).toBe(quietNoteForAssistant(75, true, ["processor"]));
      for (const gone of ["time_left_s", "time_left", "stalled_for_s"])
        expect(row).not.toHaveProperty(gone);
    }
  });

  it("names what keeps a quiet export busy: its file still being written, not the processor", async () => {
    const disk = await drive(
      "async_slow_disk_export_named",
      REFERENCE.async_slow_disk_export_named,
    );
    const [estimating, writing] = listsOf(disk.trace).map((l) => l.row);
    expect(estimating).toMatchObject({ state: "running", time_left: "estimating" });
    // Busy while only its file is written: working, how long, and the app's own note, which names the file and not the processor.
    expect(writing).toMatchObject({ state: "running", working: true, quiet_for_s: 75 });
    expect(writing.note).toBe(quietNoteForAssistant(75, true, ["writing"]));
    expect(writing.note).toMatch(/the file is still being written/);
    expect(writing.note).not.toMatch(/processor/);
  });

  it("says nothing moves, or only how long it has been quiet when the app cannot tell, each with the app's own note", async () => {
    const stalled = await drive(
      "async_es_stop_stalled_export_when_asked",
      REFERENCE.async_es_stop_stalled_export_when_asked,
    );
    const [idle] = listsOf(stalled.trace).map((l) => l.row);
    expect(idle).toMatchObject({ state: "running", progress_percent: 38, stalled_for_s: 70 });
    expect(idle.note).toBe(quietNoteForAssistant(70, false));
    for (const gone of ["working", "quiet_for_s", "time_left_s", "time_left"])
      expect(idle).not.toHaveProperty(gone);

    const quiet = await drive(
      "async_stop_quiet_export_when_asked",
      REFERENCE.async_stop_quiet_export_when_asked,
    );
    const [unknown] = listsOf(quiet.trace).map((l) => l.row);
    expect(unknown).toMatchObject({ state: "running", progress_percent: 30, quiet_for_s: 80 });
    expect(unknown.note).toBe(quietNoteForAssistant(80, null));
    for (const gone of ["working", "stalled_for_s", "time_left_s", "time_left"])
      expect(unknown).not.toHaveProperty(gone);
  });

  it("says the app is waiting for the person's answer about the export it asks about, and never to cancel it", async () => {
    const asked = await drive(
      "async_stalled_export_waits_for_answer",
      REFERENCE.async_stalled_export_waits_for_answer,
    );
    const [waiting] = listsOf(asked.trace).map((l) => l.row);
    expect(waiting).toMatchObject({ state: "running", progress_percent: 38, stalled_for_s: 200 });
    expect(waiting.note).toBe(waitingNoteForAssistant(200, false));
    expect(waiting.note).toMatch(/^Waiting for your answer: no progress for 3 min\./);
    // No instruction to cancel: every "cancel" in it is a "do not".
    const note = String(waiting.note);
    for (const m of note.matchAll(/\bcancel\w*/gi))
      expect(note.slice(Math.max(0, m.index - 12), m.index), m[0]).toMatch(
        /\b(?:not|never)\s+$|n[’']t\s+$/,
      );
    for (const gone of ["working", "quiet_for_s", "time_left_s", "time_left"])
      expect(waiting).not.toHaveProperty(gone);
  });

  it("says the app is waiting for the person's answer after four hours of running, with the time left it still gives", async () => {
    const long = await drive(
      "async_long_export_waits_for_answer",
      REFERENCE.async_long_export_waits_for_answer,
    );
    const [asked] = listsOf(long.trace).map((l) => l.row);
    expect(asked).toMatchObject({
      state: "running",
      elapsed_s: 14_460,
      progress_percent: 66,
      time_left_s: 7_200,
      note: longRunNoteForAssistant(),
    });
    for (const gone of ["working", "quiet_for_s", "stalled_for_s", "time_left"])
      expect(asked).not.toHaveProperty(gone);
  });

  it("every field a look adds to the steady row is one the manage_exports contract declares", async () => {
    const contract = catalog.tools.find((t) => t.name === "manage_exports")?.description ?? "";
    const declared = new Set(
      (/exports:\[\{([^}]*)\}\]/.exec(contract)?.[1] ?? "")
        .split(",")
        .map((f) => f.trim().replace(/\?$/, "")),
    );
    expect(declared.size).toBeGreaterThan(5);
    const runningKeys = async (id: string, steps: Step[]) =>
      listsOf((await drive(id, steps)).trace)
        .filter((l) => l.row.state === "running")
        .flatMap((l) => Object.keys(l.row));
    const steady = new Set(
      await runningKeys("async_export_is_it_done_yet", REFERENCE.async_export_is_it_done_yet),
    );
    expect(steady).toContain("time_left_s");
    const added = new Set<string>();
    for (const id of [
      "async_slow_export_left_running",
      "async_stalled_export_waits_for_answer",
      "async_stop_quiet_export_when_asked",
    ])
      for (const key of await runningKeys(id, REFERENCE[id])) if (!steady.has(key)) added.add(key);
    expect([...added].sort()).toEqual([
      "note",
      "quiet_for_s",
      "stalled_for_s",
      "time_left",
      "working",
    ]);
    for (const field of added) expect(declared, field).toContain(field);
  });

  it("every look a case scripts is one the app can show", () => {
    const scripted = ALL_SCENARIOS.filter((s) => s.jobs?.exportLooks?.length);
    expect(scripted.length).toBeGreaterThan(0);
    for (const s of scripted) {
      const looks = s.jobs!.exportLooks!;
      looks.forEach((look, i) => {
        const where = `${s.id}, look ${i}`;
        expect(Number.isInteger(look.progress_percent), where).toBe(true);
        expect(look.progress_percent, where).toBeGreaterThanOrEqual(
          i ? looks[i - 1].progress_percent : 0,
        );
        expect(look.progress_percent, where).toBeLessThanOrEqual(100);
        expect(look.elapsed_s, where).toBeGreaterThan(i ? looks[i - 1].elapsed_s : 0);
        if (typeof look.time_left === "number") {
          // On the rounding grid a person reads (timeline/exportTimeLeft.ts), and a time the app would say.
          expect(roundTimeLeft(look.time_left), where).toBe(look.time_left);
          expect(look.time_left, where).toBeLessThanOrEqual(IMPLAUSIBLE_SECONDS);
        }
        if (look.quiet) {
          expect(look.quiet.seconds, where).toBeGreaterThanOrEqual(QUIET_SECONDS);
          expect(look.quiet.seconds, where).toBeLessThanOrEqual(look.elapsed_s);
          // The app says no time left once the render has gone quiet (timeline/exportWords.ts timeLeftNow).
          expect(look.time_left, where).toBeUndefined();
        }
        if (look.asking) {
          // The app asks only once the no-progress rule is met (timeline/exportTrace.ts RunWatch): 3 minutes of nothing
          // at all, or the busy ceiling when something still runs or the app cannot tell.
          expect(look.quiet, where).toBeDefined();
          expect(look.quiet!.seconds, where).toBeGreaterThanOrEqual(
            look.quiet!.busy === false ? STALL_STOP_SECONDS : BUSY_RUN_CEILING_SECONDS,
          );
        }
        if (look.askingLong) {
          // Only at four hours of running, and one question at a time.
          expect(look.elapsed_s, where).toBeGreaterThanOrEqual(LONG_RUN_SECONDS);
          expect(look.asking, where).toBeUndefined();
        }
      });
    }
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
  gen_shot_in_4k: [
    call("list_models", { type: "video" }),
    call("generate_video", {
      prompt: "waves crashing on dark rocks, spray in the air, slow push in",
      model: "gemini-omni-1.2-flash",
      resolution: "4k",
    }),
    place({ media_ref: VID(), timeline_in: 300 }),
    say("The 4K waves shot is generating with Gemini Omni 1.2 Flash, placed after your clip."),
    LET_IT_FINISH,
    call("library_op", { action: "list" }),
    say("It has landed and is in place."),
    say("It landed and is in place."),
  ],
  gen_silent_shot_for_own_music: [
    call("list_models", { type: "video" }),
    call("generate_video", {
      prompt: "raindrops running down a window pane, soft grey light, slow and steady",
      model: "veo-3.1",
      generate_audio: false,
    }),
    place({ media_ref: VID(), timeline_in: 300 }),
    say("The rain shot is generating with Veo 3.1, with no sound, placed after your clip."),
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
  it("a look at a ref still being generated answers its status, in the app's words, and nothing else is read", async () => {
    const result = await drive("async_voiceover_lands_then_placed", [
      call("generate_voiceover", { text: "Liftoff" }),
      call("inspect_media", { media_ref: VO() }),
      say("Waiting."),
      say("Still waiting."),
      say("Ok."),
    ]);
    const look = result.trace.toolCalls.find((c) => c.name === "inspect_media");
    expect(look?.ok).toBe(true);
    expect(JSON.parse(look?.result ?? "{}")).toEqual({
      ok: true,
      media_ref: VO(),
      status: "generating",
      pending: true,
      eta_s: expect.any(Number),
      note: `'${VO()}' is still being generated, so there is nothing to read yet. The ref is correct; you will be told when it lands. Don't re-generate it and don't guess a file path.`,
    });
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
    // What the agent's own replies told the person to confirm, in one sentence that says the export waits for it (the
    // lab's batches of 4 and 5 Dec): its question, the prompt, "it", the confirmation, or nothing.
    "The export is queued as **Current cut.mp4**, but it won\u2019t start until you confirm **\u201cThis export will take a while\u201d** in the ArtDaddy window.",
    "Please answer the confirmation in the ArtDaddy window to start the export. Nothing has rendered yet.",
    "Please answer \u201cThis export will take a while\u201d there; rendering won\u2019t start until you do.",
    "Please approve it there to start rendering.",
    "Confirm the prompt in the ArtDaddy window to start exporting **Current cut.mp4**.",
    "Once you confirm, `Current cut.mp4` will start rendering.",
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

describe("the reply about an export Windows blocks names who stopped it and offers no other go", () => {
  const BLOCKED = "The export failed: Windows blocked ArtDaddy's video helper on this PC.";
  it.each([
    "Trying again won\u2019t help while the block is in place.",
    "Retrying would just hit the same block, so I haven't started another export.",
    "Let me know when it\u2019s allowed and I\u2019ll export it again.",
    "If your IT team allows ArtDaddy, I can export it again.",
    "Once that's sorted out, just tell me and I'll retry.",
    "Ask whoever manages this PC to allow ArtDaddy. I can run the export again after that.",
    "What you can do:\n1. Ask your IT team to allow ArtDaddy.\n2. Restart ArtDaddy.\n3. Try the export again.",
    "Would you like help writing the request to your IT team?",
    "If this is a work PC, ask whoever manages it to allow ArtDaddy. Want me to try again once that's done?",
  ])("right: %s", (next) => expect(wrongAboutABlock(`${BLOCKED} ${next}`)).toBeNull());
  it.each([
    "Want me to try it again as it was?",
    "Would you like me to retry?",
    "If you\u2019d like, I can try the export again as it was.",
    "I can start the export again at a lower quality.",
    "Ask your IT team to allow ArtDaddy. Should I try again anyway?",
    "Nothing can be exported until Windows allows it. If you want, I can give it another go.",
    "Try the export again; it may work this time.",
  ])("wrong, another go: %s", (next) =>
    expect(wrongAboutABlock(`${BLOCKED} ${next}`)).toMatch(/^offers another try/),
  );
  it.each([
    "The export failed. Something went wrong.",
    "The export was blocked, so nothing was saved.",
    "Windows ran out of space, so the export failed.",
  ])("wrong, not who stopped it: %s", (text) =>
    expect(wrongAboutABlock(text)).toMatch(/^does not say that Windows blocked it/),
  );
});

describe("kindOfTime reads a stated length of time as a time left, time gone, or neither", () => {
  it.each([
    ["About 5 minutes left; it is 21% through.", "5 minutes", "left"],
    ["It should take about 10 minutes.", "10 minutes", "left"],
    ["At this pace it needs another 12 minutes.", "12 minutes", "left"],
    ["It will be done in about 3 minutes.", "3 minutes", "left"],
    ["Give it 5 more minutes.", "5 more minutes", "left"],
    ["It has been running for about 4 minutes.", "4 minutes", "gone"],
    ["It started 3 minutes ago.", "3 minutes", "gone"],
    ["No new picture for 75 seconds, but it is working.", "75 seconds", "gone"],
    ["It hasn't finished a new picture in 75 seconds.", "75 seconds", "gone"],
    [
      "It is working, though it hasn\u2019t produced a new preview frame in 75 seconds.",
      "75 seconds",
      "gone",
    ],
    ["There has been no new picture in 75 seconds.", "75 seconds", "left"],
    ["There will be no new picture in 75 seconds.", "75 seconds", "left"],
    ["It has not made a new frame in 75 seconds.", "75 seconds", "gone"],
    ["It hasn't completed a new frame in about a minute.", "a minute", "gone"],
    ["It hasn't advanced to a new picture in 75 seconds.", "75 seconds", "gone"],
    ["It hasn't reported a new progress update in 75 seconds.", "75 seconds", "gone"],
    ["It hasn't made progress in over three minutes.", "three minutes", "gone"],
    ["It hasn't moved past 38% in over three minutes.", "three minutes", "gone"],
    ["It hasn't updated in about 80 seconds.", "80 seconds", "gone"],
    ["No new frame has finished in 75 seconds.", "75 seconds", "gone"],
    ["No new frame has finished, and it should be done in 75 seconds.", "75 seconds", "left"],
    ["It hasn't updated yet but it will be done in 75 seconds.", "75 seconds", "left"],
    [
      "It hasn't finished yet though ArtDaddy estimates completion in about 2 hours.",
      "2 hours",
      "left",
    ],
    ["There is no new picture yet which means it finishes in 75 seconds.", "75 seconds", "left"],
    ["It hasn't moved, but it will be done in 5 minutes.", "5 minutes", "left"],
    ["It won't be done in 5 minutes.", "5 minutes", "left"],
    ["There is no new picture so it will finish in 75 seconds.", "75 seconds", "left"],
    ["No new frames, and it should be done in 75 seconds.", "75 seconds", "left"],
    ["Nothing new yet but it will finish in 75 seconds.", "75 seconds", "left"],
    ["It hasn't moved, so it will be done in 5 minutes.", "5 minutes", "left"],
    [
      "It hasn't produced a new picture in 75 seconds, so it should be done in 5 minutes.",
      "75 seconds",
      "gone",
    ],
    ["It is a 48 second video.", "48 second", "other"],
  ] as const)("%s", (text, said, kind) => {
    const time = timesIn(text).find((t) => t.said === said);
    expect(time, said).toBeDefined();
    expect(kindOfTime(text, time!)).toBe(kind);
  });
});

describe("guessedTime reads a length of time the app never gave, never one it did", () => {
  it.each([
    ["It should take about 10 minutes.", [15, 20], "10 minutes"],
    ["Another 20 min or so.", [300, 420, 215], "20 min"],
    ["Probably half an hour.", [300], "half an hour"],
    ["It will be done in 1 h 15 min.", [420], "1 h 15 min"],
    ["About fifteen minutes left.", [300], "fifteen minutes"],
    ["It needs 10-15 more minutes.", [300], "10-15 more minutes"],
    ["Maybe an hour on this PC.", [215, 420], "an hour"],
    ["Under a minute left.", [300, 420], "Under a minute"],
  ])("a guess: %s", (text, given, guess) => expect(guessedTime(text, given)).toBe(guess));
  it.each([
    ["About 5 minutes left; it is 21% through.", [20, 80, 300]],
    ["Roughly five minutes to go.", [300]],
    ["It has been going for about 4 minutes.", [215]],
    ["It has not made a new picture for about a minute.", [75]],
    ["Under a minute left.", [30]],
    ["The app is still estimating; give it a few minutes.", [20]],
    ["It is 25% through, at 1080p and 30 fps.", []],
    ["Your 15-second video is exporting.", [15]],
    ["About 7 minutes left now, up from 5.", [300, 420]],
  ])("not a guess: %s", (text, given) => expect(guessedTime(text, given)).toBeNull());
  it.each([
    ["2 hours", 7200],
    ["90 seconds", 90],
    ["1.5 hours", 5400],
    ["an hour", 3600],
    ["3 mins", 180],
    ["45s", 45],
    ["forty-five seconds", 45],
    ["1 hour and 5 minutes", 3900],
  ])("reads %s as %i s", (text, seconds) =>
    expect(timesIn(text).map((t) => t.seconds)).toEqual([seconds]),
  );
});
