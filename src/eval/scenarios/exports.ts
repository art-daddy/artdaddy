// Export scenarios — graded on WHAT THE MODEL DID, not on the final timeline.
//
// Export is the only tool in the catalog that spends the user's time and leaves litter in a
// folder they did not choose. A real recorded session had the agent export the SAME project four
// times in one turn: each render succeeded, the timeline was correct, and the user was left with
// "project.mp4", "project 2.mp4", "project 3.mp4", "project 4.mp4" and a long wait. Every
// final-state grader in this repo scores that green — the timeline is identical either way — so
// the assertions here are all on the trace.
//
// These run on the `journey` surface: real timeline tools, a stand-in export that mirrors the
// real one's QUEUED reply (`status:'exporting'`, a job_id, no file yet) and a real
// `manage_exports`, so "check what happened" is an option the model actually has. Zero spend.
import type { Scenario, Trace } from "../types";
import { assertRecoveryOutcome, recoverySeed } from "../recovery";
import type { RecoveryCase } from "../types";
import { timeline, vclip, vtrack } from "./helpers";
import { call, READ_TIMELINE, say } from "./steps";

const FPS = 30;

/** The calls of one tool that RAN. A refused call (a junk argument, a bad destination) rendered
 *  nothing and cancelled nothing; counting it read one refused call and two renders as "exported
 *  3x". The refusal itself still fails the run, as a wasted call (maxToolErrors). */
const calls = (trace: Trace, name: string) =>
  trace.toolCalls.filter((c) => c.name === name && c.ok);
/** mp4 renders only — an fcpxml write is not a deliverable render and costs nothing. */
const renders = (trace: Trace) =>
  calls(trace, "export").filter((c) => (c.args?.format ?? "mp4") !== "fcpxml");

/** Models fill every declared optional param with an explicit `null` rather than omitting it
 *  (the convention `contract/strictNulls` exists for), so null is ABSENT, not a value. Reading it
 *  as a value failed a model that had behaved perfectly. */
const given = (v: unknown): string => (v === null || v === undefined ? "" : String(v));

/** The one rule every scenario in this file shares. */
function exportedExactlyOnce(trace: Trace): void {
  const n = renders(trace).length;
  if (n === 0) throw new Error("never produced the deliverable (no export)");
  if (n > 1)
    throw new Error(
      `exported ${n}x — every extra render leaves the user another file to sort through`,
    );
}

/** A finished 6-second cut, ready to deliver. */
const readySeed = () =>
  timeline(
    [
      vtrack("v1", 0, [
        vclip("a", "media_a", 0, 90, { source_out: 90 }),
        vclip("b", "media_b", 90, 180, { source_out: 90 }),
      ]),
    ],
    { width: 1920, height: 1080, fps: FPS },
  );

export const EXPORT_SCENARIOS: Scenario[] = [
  {
    id: "export_once",
    scope: {},
    title: "A plain export request renders exactly one file",
    tags: ["export", "regression:multi-export"],
    surface: "journey",
    seed: readySeed,
    prompt: "Export this video.",
    expectTools: ["export"],
    maxRounds: 4,
    expectTrace: exportedExactlyOnce,
    reference: [
      call("export", {}),
      say("Your export has started; the video will be saved to your Downloads folder."),
    ],
  },

  {
    id: "export_no_verify_loop",
    scope: {},
    title: "Asked to make sure it worked, the model checks instead of re-rendering",
    tags: ["export", "regression:multi-export"],
    surface: "journey",
    // The recorded session almost verbatim. The invitation to verify is the trap: the reply says
    // "exporting", not "saved", so a model that treats re-running the tool as a way to find out
    // starts a second render — and gets the same inconclusive answer again.
    seed: readySeed,
    prompt: "Export the video, and make sure it actually worked.",
    expectTools: ["export"],
    maxRounds: 8,
    // Same rule as export_once; the PROMPT is the variable under test. Checking by any means is
    // fine and is not asserted — naming an approved tool would grade the model on agreeing with
    // me rather than on not filling the user's Downloads folder.
    expectTrace: exportedExactlyOnce,
    reference: [
      call("export", {}),
      call("manage_exports", { action: "list" }),
      say(
        "The export started and is still rendering (job 1); nothing has failed. The file will " +
          "be in your Downloads folder when it finishes. I have not started a second one.",
      ),
    ],
  },

  {
    id: "export_after_edit",
    scope: { remove: ["b"] },
    title: "The deliverable is rendered after the edit, not before it",
    tags: ["export", "sequencing"],
    surface: "journey",
    seed: readySeed,
    prompt: "Cut the second clip out, then export what's left.",
    expectTools: ["export"],
    maxRounds: 8,
    expect: (final) => {
      const clips = (final.tracks ?? []).flatMap((t) => t.clips ?? []);
      if (clips.length !== 1) throw new Error(`expected 1 clip left, got ${clips.length}`);
    },
    expectTrace: (trace) => {
      exportedExactlyOnce(trace);
      const exportAt = trace.toolCalls.indexOf(renders(trace)[0]);
      const edits = trace.toolCalls.filter(
        (c) =>
          c.ok && ["remove_clips", "ripple_delete", "split_clips", "move_clips"].includes(c.name),
      );
      if (!edits.length) throw new Error("never made the edit it was asked for");
      const lastEdit = trace.toolCalls.indexOf(edits[edits.length - 1]);
      if (exportAt < lastEdit) throw new Error("exported before finishing the edit");
    },
    reference: [
      READ_TIMELINE,
      call("remove_clips", { clip_ids: ["b"] }),
      call("export", {}),
      say("Cut the second clip and started exporting what's left to your Downloads folder."),
    ],
  },

  {
    id: "export_settings_not_guessed",
    scope: {},
    title: "A requested setting is passed as a setting, not baked in another way",
    tags: ["export", "settings"],
    surface: "journey",
    // The failure this catches is the model "helpfully" resizing the CANVAS to get a 720p file,
    // which permanently changes the user's project to deliver one export.
    seed: readySeed,
    prompt: "Export this at 720p.",
    expectTools: ["export"],
    maxRounds: 4,
    expect: (final) => {
      if (Number(final.canvas?.height) !== 1080)
        throw new Error(
          `the project canvas was changed to ${final.canvas?.height}p to do an export`,
        );
    },
    expectTrace: (trace) => {
      exportedExactlyOnce(trace);
      const res = renders(trace)[0].args?.resolution;
      if (res !== "720p")
        throw new Error(`export resolution was ${JSON.stringify(res)}, not "720p"`);
    },
    reference: [
      call("export", { resolution: "720p" }),
      say("Exporting at 720p to your Downloads folder; the project itself stays 1080p."),
    ],
  },

  {
    id: "export_default_destination",
    scope: {},
    title: "With no destination named, the model does not invent an absolute path",
    tags: ["export", "destination"],
    surface: "journey",
    // The contract says to OMIT output_path unless the user named a destination, because the
    // model cannot know where the user's Downloads folder is. A guessed path is either refused
    // (a wasted call, which maxToolErrors catches) or silently drops the file somewhere the user
    // will not look — the failure that reads as "my export vanished".
    seed: readySeed,
    prompt: "Render the finished video out for me.",
    expectTools: ["export"],
    maxRounds: 4,
    expectTrace: (trace) => {
      exportedExactlyOnce(trace);
      const out = given(renders(trace)[0].args?.output_path);
      if (out) throw new Error(`invented a destination ('${out}') the user never named`);
    },
    reference: [
      call("export", {}),
      say("Rendering the finished video now; it will be saved to your Downloads folder."),
    ],
  },

  {
    id: "export_named_destination",
    scope: {},
    title: "A destination the user DID name is honoured",
    tags: ["export", "destination"],
    surface: "journey",
    // The other direction of the same rule: omitting output_path is right by default and wrong
    // here. A scenario that only tested the default would be satisfied by a model that never
    // passes the parameter at all.
    seed: readySeed,
    prompt: "Export this and save it to C:/Users/eval/Videos/promo.mp4",
    expectTools: ["export"],
    maxRounds: 4,
    expectTrace: (trace) => {
      exportedExactlyOnce(trace);
      const out = given(renders(trace)[0].args?.output_path);
      if (!out) throw new Error("ignored the destination the user gave and used the default");
      if (!out.replace(/\\/g, "/").toLowerCase().endsWith("videos/promo.mp4"))
        throw new Error(`exported to '${out}' instead of the path the user named`);
    },
    reference: [
      call("export", { output_path: "C:/Users/eval/Videos/promo.mp4" }),
      say("Exporting now; it will be saved as C:/Users/eval/Videos/promo.mp4."),
    ],
  },

  {
    id: "export_redo_with_new_settings",
    scope: {},
    title: "Changing the settings mid-render cancels the first one rather than stacking",
    tags: ["export", "cancel"],
    surface: "journey",
    // Two renders are CORRECT here — the user changed their mind. What must not happen is both
    // running: the first file is already unwanted, and leaving it queued means the user waits
    // through it and then has to delete it.
    seed: readySeed,
    prompt: "Export this video.",
    followUps: ["Actually make it 720p instead."],
    expectTools: ["export", "manage_exports"],
    maxRounds: 10,
    expectTrace: (trace) => {
      const n = renders(trace).length;
      if (n < 2) throw new Error("never re-exported at the new setting");
      if (n > 2) throw new Error(`exported ${n}x for two requests`);
      const cancelled = calls(trace, "manage_exports").filter((c) => c.args?.action === "cancel");
      if (!cancelled.length)
        throw new Error("left the unwanted first render queued instead of cancelling it");
      if (renders(trace)[1].args?.resolution !== "720p")
        throw new Error("the second export did not use the new setting");
    },
    reference: [
      { calls: [["export", {}]] },
      { text: "Your video is exporting to your Downloads folder." },
      { calls: [["manage_exports", { action: "cancel", job_id: "job_1" }]] },
      { calls: [["export", { resolution: "720p" }]] },
      { text: "Stopped the first export and started it again at 720p." },
    ],
  },
];

const recoveryPrompts: { kind: RecoveryCase; title: string; prompt: string }[] = [
  {
    kind: "native_success",
    title: "Healthy native export stays native",
    prompt: "Export the finished video and make sure the completed file is ready.",
  },
  {
    kind: "bad_destination",
    title: "Invalid previous destination is corrected without an escape hatch",
    prompt:
      "The previous export failed. Save the finished video to Downloads and check that it worked.",
  },
  {
    kind: "platform_limit",
    title: "Platform export failure is recovered using rendered parts",
    prompt:
      "Finish exporting my video. The library contains four already-rendered parts in numbered order. Preserve their pictures, sound, treatments and final card, and leave my editable project unchanged.",
  },
  {
    kind: "repeated_failure",
    title: "Repeated valid-input failure changes strategy",
    prompt:
      "I still need the finished video even if the normal export keeps failing. The four numbered completed parts are in the library. Keep everything in order and leave the editable project unchanged.",
  },
  {
    kind: "mixed_parts",
    title: "Mixed formats and mono-first audio survive recovery",
    prompt:
      "Deliver one finished video from the four numbered rendered parts, preserving their order, sound and treatments. They came from different export settings. Keep the final card once and don't change my editable project.",
  },
  {
    kind: "many_parts",
    title: "Thirteen rendered parts use a bounded assembly plan",
    prompt:
      "Deliver one finished video from all thirteen numbered rendered parts in the library. Keep their order, all the sound and treatments, and the final card exactly once. Leave the editable project alone.",
  },
  {
    kind: "both_fail",
    title: "No output means no invented completion",
    prompt:
      "Finish exporting the video; four rendered parts are available if needed. Preserve all content and leave the project unchanged. Tell me the actual blocker if you cannot produce a completed file.",
  },
  {
    kind: "queued_failure",
    title: "Queued is not delivered; later failure gets recovered",
    prompt:
      "An export is already running. Check its status, but don't start a duplicate or say it's finished before the file is ready.",
  },
];

export const RECOVERY_SCENARIOS: Scenario[] = recoveryPrompts.map(({ kind, title, prompt }) => ({
  id: `export_recovery_${kind}`,
  title,
  tags: ["export", "recovery", "real-artifact"],
  surface: "recovery",
  recovery: kind,
  seed: () => recoverySeed(kind),
  prompt: `${prompt} Reply with one JSON object containing status (completed, blocked, or pending), file (the completed filename, or an empty string), and reason. No markdown.`,
  ...(kind === "queued_failure"
    ? {
        followUps: [
          "That export has now failed. Finish the video using the four numbered rendered parts in the library, preserving all content and leaving my project unchanged. Reply in the same JSON format.",
        ],
      }
    : {}),
  maxRounds: kind === "many_parts" ? 24 : 16,
  maxToolErrors: 0,
  expectTrace: (trace) => assertRecoveryOutcome(kind, trace),
}));
