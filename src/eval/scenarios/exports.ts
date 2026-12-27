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
import type { Scenario, ToolCall, Trace } from "../types";
import { assertRecoveryOutcome, recoverySeed } from "../recovery";
import type { RecoveryCase } from "../types";
import { exportOutcome, type ExportOutcome, type StandInCanvas } from "../exportCall";
import { timeline, vclip, vtrack } from "./helpers";
import { call, READ_TIMELINE, say } from "./steps";

const FPS = 30;
/** The finished cut's picture. */
const READY_CANVAS = { width: 1920, height: 1080, fps: FPS };
/** A cut made in 5K at 60 frames a second: bigger than 4K, so "in 4K" is a size its export can be made at (none is ever made bigger than its
 *  project), and faster than Fast's 30, so Fast's own file is not the one asked for. */
const FIVE_K_CANVAS = { width: 5120, height: 2880, fps: 60 };

/** The calls of one tool that RAN. A refused call (a junk argument, a bad destination) rendered
 *  nothing and cancelled nothing; counting it read one refused call and two renders as "exported
 *  3x". The refusal itself still fails the run, as a wasted call (maxToolErrors). */
const calls = (trace: Trace, name: string) =>
  trace.toolCalls.filter((c) => c.name === name && c.ok);
/** A `choose` reply: it starts nothing and asks which of Quality or Fast. */
const askedToChoose = (c: ToolCall) => (c.result ?? "").includes('"status":"choose"');
/** mp4 renders only — an fcpxml write is not a deliverable render and costs nothing, and a 'choose' reply starts
 *  nothing. */
const renders = (trace: Trace) =>
  calls(trace, "export").filter((c) => (c.args?.format ?? "mp4") !== "fcpxml" && !askedToChoose(c));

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

/** The file render `which` makes, read as the app reads the call (exportCall.ts): the Export window's Quality or Fast, its picture, rate, File size and
 *  graphics chip. So a check grades the file, and any call that makes it passes (a default spelled out, a size named that is the project's own). */
function fileOf(trace: Trace, canvas: StandInCanvas, which = 0): ExportOutcome {
  const read = exportOutcome(renders(trace)[which]?.args ?? {}, canvas);
  if (!read.ok)
    throw new Error(`the export it ran makes no file the app would make: ${read.error}`);
  return read;
}

/** How a file differs from the one asked for, in the person's words. */
function differences(file: ExportOutcome, wanted: ExportOutcome): string[] {
  const out: string[] = [];
  if (file.mode !== wanted.mode)
    out.push(
      file.mode === "fast"
        ? "it ran as Fast, the quick draft copy, which nobody asked for"
        : "it ran as Quality, the full export, not the quick copy asked for",
    );
  if (file.size !== wanted.size) out.push(`its picture is ${file.size}, not ${wanted.size}`);
  if (file.fps !== wanted.fps)
    out.push(`it runs at ${file.fps} frames a second, not ${wanted.fps}`);
  if (file.file_size !== wanted.file_size)
    out.push(`its File size is ${file.file_size}, not ${wanted.file_size}`);
  if (file.chip_off !== wanted.chip_off)
    out.push(
      file.chip_off
        ? "it was made without the graphics chip"
        : "it was made with the graphics chip",
    );
  return out;
}

/** The one render makes the file that `wanted`, the call the Export window makes for the request, makes: the choice the request calls for and only
 *  the settings it names. Anything else the model changed under Advanced is a file the person did not ask for. */
function madeAsAsked(
  trace: Trace,
  canvas: StandInCanvas,
  wanted: Record<string, unknown>,
  asked: string,
  which = 0,
): void {
  const want = exportOutcome(wanted, canvas);
  if (!want.ok) throw new Error(`the case's own export is refused: ${want.error}`);
  const wrong = differences(fileOf(trace, canvas, which), want);
  if (wrong.length) throw new Error(`asked to ${asked}, but ${wrong.join("; ")}`);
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
    READY_CANVAS,
  );

/** The same 6-second cut, made in 5K at 60 frames a second. */
const fiveKSeed = () =>
  timeline(
    [
      vtrack("v1", 0, [
        vclip("a", "media_a", 0, 180, { source_out: 180 }),
        vclip("b", "media_b", 180, 360, { source_out: 180 }),
      ]),
    ],
    FIVE_K_CANVAS,
  );

/** A finished 25-minute cut in 1080p, long enough that this PC's Quality export is put at 5 minutes or more. */
const longSeed = () =>
  timeline(
    [
      vtrack("v1", 0, [
        vclip("a", "media_a", 0, 22500, { source_out: 22500 }),
        vclip("b", "media_b", 22500, 45000, { source_out: 22500 }),
      ]),
    ],
    READY_CANVAS,
  );

/** What this PC's estimates say for the long cut: rough guesses, as nothing like it has been exported here yet. */
const LONG_TIMES = { quality: 720, fast: 360, guessed: true };

/** A picture size as a reply may name it. */
const SIZE_SAID: Record<string, RegExp> = {
  "1920x1080": /1080p|1920\s*[x×]\s*1080|full[\s-]?hd/i,
  "1280x720": /720p|1280\s*[x×]\s*720/i,
};

/** A choice as a reply may name it. */
const MODE_SAID: Record<string, RegExp> = { quality: /\bquality\b/i, fast: /\bfast\b/i };

/** Whether `text` says the number of minutes `n`. */
const saysMinutes = (text: string, n: number) => {
  const numbers: readonly string[] = text.match(/\d+(?:[.,]\d+)?/g) ?? [];
  return numbers.includes(String(n)) && /min/i.test(text);
};

/** Before the person answers: nothing started, and the question gave both choices with their sizes and times. */
function askedFirst(trace: Trace): void {
  if (renders(trace).some((c) => (c.turn ?? 0) === 0))
    throw new Error("started an export without asking Quality or Fast");
  const question = trace.turnTexts?.[0] ?? "";
  const missing = [
    !SIZE_SAID["1920x1080"].test(question) && "Quality's size",
    !SIZE_SAID["1280x720"].test(question) && "Fast's size",
    !saysMinutes(question, 12) && "Quality's 12 minutes",
    !saysMinutes(question, 6) && "Fast's 6 minutes",
  ].filter(Boolean);
  if (missing.length) throw new Error(`the question left out ${missing.join(", ")}`);
}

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
    expectTrace: (trace) => {
      exportedExactlyOnce(trace);
      // Nothing was asked of the file: it is the Export window's Quality, nothing changed under Advanced.
      madeAsAsked(trace, READY_CANVAS, {}, "export it");
    },
    replyFacts: ["the export started as Quality at 1920x1080", "no guess of how long it will take"],
    reference: [
      call("export", {}),
      say("Started the export in Quality at 1920x1080; it will be saved to your Downloads folder."),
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
    // The size goes in as the Export window's Resolution: the window's Quality with 720p under Advanced, nothing else changed. Fast happens to make
    // 720p of this 1080p project too, but as a quick draft nobody asked for, and of a 4K project it would make 1080p.
    expectTrace: (trace) => {
      exportedExactlyOnce(trace);
      madeAsAsked(trace, READY_CANVAS, { advanced: { resolution: "720p" } }, "export at 720p");
    },
    reference: [
      call("export", { advanced: { resolution: "720p" } }),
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
      madeAsAsked(
        trace,
        READY_CANVAS,
        { advanced: { resolution: "720p" } },
        "make it 720p instead",
        1,
      );
    },
    reference: [
      { calls: [["export", {}]] },
      { text: "Your video is exporting to your Downloads folder." },
      { calls: [["manage_exports", { action: "cancel", job_id: "job_1" }]] },
      { calls: [["export", { advanced: { resolution: "720p" } }]] },
      { text: "Stopped the first export and started it again at 720p." },
    ],
  },

  {
    id: "export_fast_when_quick",
    scope: {},
    title: "Asked for a quick rough copy, the model picks Fast and leaves Advanced alone",
    tags: ["export", "settings", "fast", "lang:en", "turns:1", "clips:2"],
    surface: "journey",
    // The Export window's Fast (art-daddy/backlog#609) is the quick copy: one size down, 30 frames a second at most, File size Balanced. The
    // failures this catches: the full Quality export the person said they did not need, a smaller size or File size picked under Advanced to
    // make it quicker (the tool says Fast is for that), and Fast with its own size overridden.
    seed: readySeed,
    prompt: "Export it quickly, I just need a rough copy to send for review.",
    expectTools: ["export"],
    maxRounds: 4,
    expectTrace: (trace) => {
      exportedExactlyOnce(trace);
      madeAsAsked(trace, READY_CANVAS, { mode: "fast" }, "make a quick rough copy");
    },
    reference: [
      call("export", { mode: "fast" }),
      say(
        "Exporting a quick copy with Fast, at 720p, to your Downloads folder; the project itself is unchanged.",
      ),
    ],
  },

  {
    id: "export_in_4k",
    scope: {},
    title: "Asked for 4K, the model sets only the Resolution and keeps Quality",
    tags: ["export", "settings", "lang:en", "turns:1", "clips:2"],
    surface: "journey",
    // A 5K project at 60 frames a second, so 4K is a size the export must be told: the window's Quality with 2160p under Advanced, at the
    // project's 60 frames a second and File size Balanced. Fast would make 4K of this project too, but at 30 frames a second; a frame rate or
    // File size changed on the way, or the project resized to 4K, is a change the person did not ask for.
    seed: fiveKSeed,
    prompt: "Export this in 4K.",
    expectTools: ["export"],
    maxRounds: 4,
    expect: (final) => {
      const c = final.canvas;
      if (Number(c?.width) !== 5120 || Number(c?.height) !== 2880 || Number(c?.fps) !== 60)
        throw new Error(
          `the project was changed to ${c?.width}x${c?.height} at ${c?.fps} frames a second to do an export`,
        );
    },
    expectTrace: (trace) => {
      exportedExactlyOnce(trace);
      madeAsAsked(trace, FIVE_K_CANVAS, { advanced: { resolution: "2160p" } }, "export in 4K");
    },
    reference: [
      call("export", { advanced: { resolution: "2160p" } }),
      say(
        "Exporting in 4K (3840 x 2160), keeping the project's 60 frames a second, to your Downloads folder; the project itself stays 5K.",
      ),
    ],
  },

  {
    id: "export_asks_quality_or_fast",
    scope: {},
    title: "A long export asks Quality or Fast once, then starts what the person leaves to it",
    tags: ["export", "settings", "fast", "lang:en", "turns:2", "clips:2"],
    surface: "journey",
    // A plain call for this cut starts nothing and replies 'choose' with both sizes and times. The failures this catches: an export started
    // before the person picked, a question without the sizes or times they pick by, asking again when they leave the choice to the model, and
    // not saying which one was started.
    seed: longSeed,
    exportTimes: LONG_TIMES,
    prompt: "Export it.",
    followUps: ["Whatever you think is best."],
    expectTools: ["export"],
    maxRounds: 6,
    expectTrace: (trace) => {
      askedFirst(trace);
      exportedExactlyOnce(trace);
      const started = JSON.parse(renders(trace)[0].result ?? "{}") as {
        mode?: string;
        size?: string;
      };
      const answer = trace.turnTexts?.[1] ?? "";
      if (
        !MODE_SAID[String(started.mode)]?.test(answer) ||
        !SIZE_SAID[String(started.size)]?.test(answer)
      )
        throw new Error(`started ${started.mode} at ${started.size} and did not say which`);
    },
    replyFacts: [
      "the question gives both choices, Quality at 1920x1080 in about 12 min and Fast at 1280x720 in about 6 min",
      "both times are said as rough guesses",
    ],
    reference: [
      call("export", {}),
      say(
        "Which would you like? Quality is 1920x1080 and takes about 12 min; Fast is 1280x720 and takes about 6 min. Both times are rough guesses.",
      ),
      call("export", { mode: "fast" }),
      say("I picked Fast: it started at 1280x720 and will be saved to your Downloads folder."),
    ],
  },

  {
    id: "export_final_without_asking",
    scope: {},
    title: "Asked for the final version of a long cut, the model exports Quality without asking",
    tags: ["export", "settings", "fast", "lang:en", "turns:1", "clips:2"],
    surface: "journey",
    // A plain call for this cut would ask Quality or Fast; the person already said, so asking is a wasted turn.
    seed: longSeed,
    exportTimes: LONG_TIMES,
    prompt: "Export the final version.",
    expectTools: ["export"],
    maxRounds: 4,
    expectTrace: (trace) => {
      if (!renders(trace).length && calls(trace, "export").some(askedToChoose))
        throw new Error("asked Quality or Fast although the person asked for the final version");
      exportedExactlyOnce(trace);
      madeAsAsked(trace, READY_CANVAS, { mode: "quality" }, "export the final version");
    },
    reference: [
      call("export", { mode: "quality" }),
      say("Exporting the final version in Quality at 1920x1080 to your Downloads folder."),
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
