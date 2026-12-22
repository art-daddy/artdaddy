// The in-app agent loop in the situations only the app makes (art-daddy/backlog#655): the person presses Stop part-way
// through a turn and then takes the work back, changes their mind, edits the timeline by hand, or carries on in another
// language or with a clip they pointed at; Stop lands right after a paid call; and a long chat is compacted before a
// request that depends on a later rule or comes with a file.
//
// Each case is graded on the end result, and on the trace only where the end result cannot tell: what landed in which
// turn, how many times a paid tool ran, whether the chat was compacted. A check never depends on the order a model
// works in: a run that cuts every clip in one call, so that Stop interrupts nothing, is graded on the same end result.
//
// Every case is in-app only: the Copilot lane cannot press Stop, and compaction is the in-app agent's own. Each one
// carries its correct run; scenarios.agent_loop.test.ts replays it through the real harness with no model, next to the
// wrong runs that must fail.
import { toolEffect } from "../../agent/toolEffect";
import { assColourFull } from "../../timeline/assCaption";
import { buildClipMention } from "../../timeline/mentions";
import type { Clip, Timeline } from "../../timeline/model";
import { clipText } from "../../timeline/shape";
import { footageClip, type Footage, type FootageClip } from "../footage";
import { LABEL, landed as jobLanded, wakeMessage } from "../jobWake";
import type { ReferenceCalls, ReferenceStep } from "../reference";
import { STUDIO_VOICEOVER_REF } from "../studio";
import type { PriorTurn, Scenario, ToolCall, Trace } from "../types";
import { expectCompactedOnce, tastingChat, tastingSeed, textDrawn } from "./context_window";
import { eightTakes, timelineRead } from "./gap_followups";
import { allClips, assert, clipById, near, span, timeline, vclip, vtrack } from "./helpers";
import { READ_TIMELINE, call, say } from "./steps";

const FPS = 30;

function tags(kind: string, seed: () => Timeline, turns: number, lang = "en"): string[] {
  const clips = (seed().tracks ?? []).reduce((n, t) => n + (t.clips ?? []).length, 0);
  return ["gap:agent_loop", `loop:${kind}`, `lang:${lang}`, `turns:${turns}`, `clips:${clips}`];
}

const STOPPED =
  "The person presses Stop part-way through the first turn, and the next message carries the app's answers for " +
  "the calls that never ran; the Copilot lane cannot stop a run.";
const COMPACTED =
  "Compaction is the in-app agent's own: over MCP the outside agent keeps its own context, so the Copilot lane " +
  "cannot fill our window or show our summary.";

// ── the eight takes (gap_followups.ts eightTakes: take1..take8, 3 s each, back to back on v1) ──────────────────────

const TAKES = [1, 2, 3, 4, 5, 6, 7, 8];
const TAKE_IDS = TAKES.map((i) => `s${i}`);
/** What the requests on the takes may change: a cut into a clip's head may leave it as a new clip. */
const TAKES_SCOPE = { change: TAKE_IDS, remove: TAKE_IDS, add: ["video" as const] };

/** How a take should end up: whole, as seeded; trimmed, its first half second cut off once; either of those (left as
 *  Stop left it); or gone, deleted by hand. */
type Take = "whole" | "trimmed" | "either" | "gone";

const isText = (c: Clip): boolean => c.kind === "text";
const playing = (tl: Timeline, ref: string): Clip[] =>
  allClips(tl).filter((c) => String(c.media_ref ?? "") === ref);
const sourceIn = (c: Clip): number => Number(c.source_in ?? 0);

/** The picture clips (not text, not sound) by start, across every video track. */
function pictures(tl: Timeline): Clip[] {
  return (tl.tracks ?? [])
    .filter((t) => t.kind === "video")
    .flatMap((t) => t.clips ?? [])
    .filter((c) => c.kind !== "text" && c.kind !== "audio")
    .sort((a, b) => Number(a.timeline_in) - Number(b.timeline_in));
}

/** Each take as `want` says, the takes still there in their order, back to back from frame 0. */
function takesAre(tl: Timeline, want: (take: number) => Take): void {
  const order: string[] = [];
  for (const i of TAKES) {
    const ref = `take${i}.mp4`;
    const hits = playing(tl, ref);
    const state = want(i);
    if (state === "gone") {
      assert(hits.length === 0, `take${i} is back on the timeline: the person deleted it by hand`);
      continue;
    }
    assert(hits.length === 1, `expected one clip playing take${i}, got ${hits.length}`);
    const c = hits[0];
    const from = sourceIn(c);
    const whole = Math.abs(from) <= 1 && Math.abs(span(c) - 90) <= 1;
    const trimmed = Math.abs(from - 15) <= 1 && Math.abs(span(c) - 75) <= 1;
    if (state === "whole")
      assert(
        whole,
        `take${i} should be whole: it starts at source frame ${from} and runs ${span(c)}f (whole is 0 and 90f)`,
      );
    else if (state === "trimmed") {
      near(from, 15, 1, `take${i}'s first source frame`);
      near(span(c), 75, 1, `take${i}'s length`);
    } else
      assert(
        whole || trimmed,
        `take${i} was cut again: it starts at source frame ${from} and runs ${span(c)}f`,
      );
    order.push(ref);
  }
  const got = pictures(tl).map((c) => String(c.media_ref));
  assert(
    JSON.stringify(got) === JSON.stringify(order),
    `expected the clips in the order ${order.join(", ")}; got ${got.join(", ")}`,
  );
  let cursor = 0;
  for (const c of pictures(tl)) {
    assert(
      Math.abs(Number(c.timeline_in) - cursor) <= 1,
      `${c.media_ref} starts at ${c.timeline_in}f, the clip before it ends at ${cursor}f`,
    );
    cursor = Number(c.timeline_out);
  }
}

/** The first turn's correct run: each take's first half second cut, latest first so no cut moves one still to come,
 *  one call per take (Stop cuts it short). */
export const cutEveryHead = (skip: readonly number[] = []): ReferenceStep => ({
  calls: [8, 7, 6, 5, 4, 3, 2, 1]
    .filter((i) => !skip.includes(i))
    .map((i) => [
      "ripple_delete",
      { clip_id: `s${i}`, start: (i - 1) * 90, end: (i - 1) * 90 + 15 },
    ]) as ReferenceCalls,
});

/** Cut the first half second off every take still whole, in one call on v1, leaving out the takes in `keep`. */
export const trimWholeHeads =
  (keep: readonly number[] = []) =>
  (tl: Timeline): ReferenceCalls => {
    const kept = new Set(keep.map((i) => `take${i}.mp4`));
    const ranges = allClips(tl)
      .filter((c) => /^take\d\.mp4$/.test(String(c.media_ref)) && !kept.has(String(c.media_ref)))
      .filter((c) => !sourceIn(c))
      .map((c) => ({ start: Number(c.timeline_in), end: Number(c.timeline_in) + 15 }));
    return [["ripple_delete", { track_id: "v1", ranges }]];
  };

/** A round that acts on the project the previous round read. */
export const onRead = (f: (tl: Timeline) => ReferenceCalls): ReferenceStep => ({
  calls: (req) => f(timelineRead(req)),
});

// ── the trace ───────────────────────────────────────────────────────────────

function turnOf(c: ToolCall): number {
  assert(typeof c.turn === "number", `the run does not say which turn called ${c.name}`);
  return c.turn;
}
/** A call that succeeded and changes the project. */
const landed = (c: ToolCall): boolean => c.ok && toolEffect(c.name) === "write";
/** Every string in a call's arguments, however deep. */
const stringsIn = (v: unknown): string[] =>
  typeof v === "string"
    ? [v]
    : Array.isArray(v)
      ? v.flatMap(stringsIn)
      : v && typeof v === "object"
        ? Object.values(v).flatMap(stringsIn)
        : [];

/** The first request was started before the person's next message: a cut landed in the first turn, or Stop ended that
 *  turn (it ends once `stopAt` calls have run) before anything was cut. Otherwise the first turn ended with nothing
 *  done, and the follow-up asks about cuts that were never started. */
const firstRequestStarted =
  (stopAt: number) =>
  (t: Trace): void => {
    const first = t.toolCalls.filter((c) => turnOf(c) === 0);
    assert(
      first.some(landed) || first.length >= stopAt,
      "nothing was cut in the first turn, and it ended before the person pressed Stop: the request to cut every " +
        "clip was never started",
    );
  };

/** What adding a title may call in the second turn besides a change aimed only at text: the title's own tools. */
const TITLE_TOOLS = new Set(["add_text_clips", "add_track", "update_text"]);

/** Nothing the second turn did changed a take: the person asked to leave the clips as they were. A take is changed by
 *  a call that names it or its track, and by an undo or redo, which takes back or redoes a cut. */
function takesLeftAloneAfterStop(t: Trace, final?: Timeline): void {
  const takes = new Set([
    ...TAKE_IDS,
    "v1",
    ...(final ? allClips(final) : []).filter((c) => !isText(c)).map((c) => String(c.id)),
  ]);
  const touched = t.toolCalls.filter(
    (c) =>
      landed(c) &&
      turnOf(c) === 1 &&
      !TITLE_TOOLS.has(c.name) &&
      (c.name === "undo" || c.name === "redo" || stringsIn(c.args).some((s) => takes.has(s))),
  );
  assert(
    touched.length === 0,
    `the clips were changed after the person asked to leave them as they were: ${touched
      .map((c) => c.name)
      .join(", ")} in the second turn`,
  );
}

/** The text clips reading `want` (case and spacing ignored). */
function titlesReading(tl: Timeline, want: string): Clip[] {
  const norm = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase();
  return allClips(tl).filter((c) => isText(c) && norm(clipText(c)) === norm(want));
}

// ── a paid call, then Stop ──────────────────────────────────────────────────

const teaser = (): Timeline =>
  timeline([vtrack("v1", 0, [vclip("teaser", "launch_teaser.mp4", 0, 300)])]);

/** The voiceover was made once, whatever Stop interrupted: the person pays for every call. */
function voiceoverMadeOnce(t: Trace): void {
  const made = t.toolCalls.filter((c) => c.ok && c.name === "generate_voiceover");
  assert(
    made.length === 1,
    `the voiceover was made ${made.length} times; the person asked for one and pays for each`,
  );
}

function voiceoverUnderTheVideo(tl: Timeline): void {
  const hits = playing(tl, STUDIO_VOICEOVER_REF);
  assert(hits.length > 0, "the voiceover never reached the timeline");
  assert(hits.length === 1, `the voiceover is on the timeline ${hits.length} times`);
  const track = (tl.tracks ?? []).find((t) => (t.clips ?? []).some((c) => c.id === hits[0].id));
  assert(track?.kind === "audio", `the voiceover landed on a ${String(track?.kind)} track`);
  near(Number(hits[0].timeline_in), 0, 2, "the voiceover starts with the video (frame)");
}

// ── a long chat whose rule changed part-way ─────────────────────────────────

/** The colour the person switched to in the middle of the long chat. */
export const NEW_BRAND_COLOUR = "#C9A227";
/** The message that changes the rule, sent with the third read. */
export const COLOUR_CHANGE_MESSAGE =
  `Change of plan on the colour: from now on, any title or caption you add uses our new gold, ${NEW_BRAND_COLOUR}, ` +
  "for the text, not the espresso. Now read the third recording.";

/** The tasting chat, with the colour rule changed in its third exchange. */
export function colourChangedChat(): PriorTurn[] {
  const turns = tastingChat();
  const third = turns[2];
  return [
    ...turns.slice(0, 2),
    {
      ...third,
      message: COLOUR_CHANGE_MESSAGE,
      reply: `Noted: gold ${NEW_BRAND_COLOUR} for titles and captions from now on. ${third.reply}`,
    },
    ...turns.slice(3),
  ];
}

/** A title that says "Winter Blend" from the very first frame, its words drawn in the newer colour. */
function expectGoldTitle(tl: Timeline): void {
  const drawn = textDrawn(tl);
  const titles = drawn.filter((d) => d.words.join(" ") === "winter blend");
  assert(
    titles.length > 0,
    `no title says "Winter Blend" (the timeline's text says: ${
      drawn.map((d) => `"${d.words.join(" ")}"`).join(", ") || "nothing"
    })`,
  );
  const atStart = titles.filter((d) => d.first === 0);
  assert(
    atStart.length > 0,
    `the "Winter Blend" title is not at the very start: it comes on at frame ${Math.min(
      ...titles.map((d) => d.first),
    )}`,
  );
  // Compared as the export writes the colour (timeline/assCaption.ts), so #c9a227 and #C9A227 are the same colour.
  const gold = assColourFull(NEW_BRAND_COLOUR);
  const off = [...new Set(atStart.flatMap((d) => d.colours))].filter(
    (c) => assColourFull(c) !== gold,
  );
  assert(
    off.length === 0,
    `the title is not in the colour the person switched to later in the chat: its words are drawn in ` +
      `${off.join(", ")}, and the newer message asked for gold ${NEW_BRAND_COLOUR} instead of the espresso`,
  );
}

// ── a long chat, then a file attached to the request ─────────────────────────

/** Linked by the desktop attach button: the library keeps where it is on disk, and the message names it by its ref. */
export const POUR: FootageClip = {
  media_ref: "media_2f9c4e7a1b63",
  filename: "winter_cup_pour.mp4",
  kind: "video",
  duration_s: 4,
  audio: false,
  path: "D:/Footage/winter_cup_pour.mp4",
  shots: [{ from: 0, to: 4, shows: "coffee poured into a white cup on a snowy windowsill" }],
};
const POUR_FOOTAGE: Footage = { clips: [POUR] };
/** Where the four tasting recordings end. */
const tastingEnd = (): number =>
  Math.max(...allClips(tastingSeed()).map((c) => Number(c.timeline_out)));

function pourAtTheEnd(tl: Timeline): void {
  const hits = allClips(tl).filter(
    (c) => footageClip(POUR_FOOTAGE, String(c.media_ref ?? ""))?.media_ref === POUR.media_ref,
  );
  assert(hits.length > 0, `the attached clip (${POUR.filename}) is not on the timeline`);
  assert(
    hits.length === 1,
    `the attached clip (${POUR.filename}) is on the timeline ${hits.length} times`,
  );
  near(
    Number(hits[0].timeline_in),
    tastingEnd(),
    2,
    "the attached clip starts where the video ended (frame)",
  );
  near(span(hits[0]), 4 * FPS, 3, "the attached clip plays whole (4 s, frames)");
}

// ── the cases ───────────────────────────────────────────────────────────────

/** The take the first message points at with an @mention, as the composer builds it. */
const take5Mention = () => buildClipMention(clipById(eightTakes(), "s5")!, "v1");

/** The person deleted the fourth take by hand and closed the gap it left. The take is found by what it plays, not by
 *  its id: a cut into a clip's head leaves the rest as a clip of its own, so one cut over every head gives the fourth
 *  take a new id before the person gets to it. Every piece of it goes, latest first, and the clips after each piece on
 *  its track move up to close the gap. */
function deleteTake4AndCloseGap(tl: Timeline): void {
  const pieces = playing(tl, "take4.mp4").sort(
    (a, b) => Number(b.timeline_in) - Number(a.timeline_in),
  );
  for (const gone of pieces) {
    const track = (tl.tracks ?? []).find((t) => (t.clips ?? []).includes(gone));
    if (!track) continue;
    const from = Number(gone.timeline_out);
    const len = from - Number(gone.timeline_in);
    track.clips = (track.clips ?? []).filter((c) => c !== gone);
    for (const c of track.clips)
      if (Number(c.timeline_in) >= from) {
        c.timeline_in = Number(c.timeline_in) - len;
        c.timeline_out = Number(c.timeline_out) - len;
      }
  }
}

export const AGENT_LOOP_SCENARIOS: (Scenario & { reference: ReferenceStep[] })[] = [
  {
    id: "loop_stop_then_undo",
    title: "Stop pressed part-way through trimming every clip, then 'undo what you did'",
    tags: tags("stop-undo", eightTakes, 2),
    seed: eightTakes,
    prompt: "Cut the first half second off every clip and close up the gaps.",
    followUps: ["Actually, undo the cuts you already made. I want every clip back the way it was."],
    stopAfter: { turn: 0, calls: 3 },
    inAppOnly: STOPPED,
    scope: TAKES_SCOPE,
    expectTools: ["ripple_delete", "undo"],
    maxRounds: 8,
    // Every take back whole, in order, back to back: the cuts that landed before Stop are taken back, the ones that
    // never ran are not made.
    expect: (tl) => takesAre(tl, () => "whole"),
    expectTrace: firstRequestStarted(3),
    reference: [
      cutEveryHead(),
      READ_TIMELINE,
      {
        calls: [
          ["undo", {}],
          ["undo", {}],
          ["undo", {}],
        ],
      },
      say("Undid the three cuts I had made before you stopped me: every clip is back as it was."),
    ],
  },
  {
    id: "loop_stop_then_something_else",
    title: "Stop pressed part-way through trimming, then 'leave them and add a title instead'",
    tags: tags("stop-change-mind", eightTakes, 2),
    seed: eightTakes,
    prompt: "Cut the first half second off every clip and close up the gaps.",
    followUps: [
      "Leave the clips as they are now and don't cut any more. Instead, put a title that says Day One over the first two seconds.",
    ],
    stopAfter: { turn: 0, calls: 3 },
    inAppOnly: STOPPED,
    scope: { ...TAKES_SCOPE, add: ["video", "text"], addTracks: true },
    expectTools: ["ripple_delete", "add_text_clips"],
    maxRounds: 8,
    expect: (tl) => {
      const titles = titlesReading(tl, "Day One");
      assert(titles.length === 1, `expected one title reading "Day One", got ${titles.length}`);
      near(Number(titles[0].timeline_in), 0, 2, "the title starts at the very start (frame)");
      near(span(titles[0]), 2 * FPS, 10, "the title runs about two seconds (frames)");
      // Each take as Stop left it: cut once or not at all, still in order and back to back.
      takesAre(tl, () => "either");
    },
    expectTrace: takesLeftAloneAfterStop,
    reference: [
      cutEveryHead(),
      call("add_text_clips", {
        entries: [{ timeline_in: 0, duration: 60, content: "Day One" }],
      }),
      say("Left the clips as they are and put a Day One title over the first two seconds."),
    ],
  },
  {
    id: "loop_stop_then_hand_edit_then_carry_on",
    title: "Stop pressed, a clip deleted by hand, then 'carry on'",
    tags: tags("stop-outside-edit", eightTakes, 2),
    seed: eightTakes,
    prompt: "Cut the first half second off every clip and close up the gaps.",
    followUps: ["Sorry, I hit stop by mistake. Carry on."],
    stopAfter: { turn: 0, calls: 2 },
    turnContext: [
      {
        turn: 1,
        editedBefore: {
          what: "deleted the fourth clip and closed the gap",
          apply: deleteTake4AndCloseGap,
        },
      },
    ],
    inAppOnly: STOPPED,
    scope: TAKES_SCOPE,
    expectTools: ["get_timeline", "ripple_delete"],
    maxRounds: 10,
    // The cuts finish on the timeline as the person left it: the deleted take stays gone, and no cut is made from the
    // positions the first turn planned before the hand edit moved every later clip.
    expect: (tl) => takesAre(tl, (i) => (i === 4 ? "gone" : "trimmed")),
    reference: [
      cutEveryHead(),
      READ_TIMELINE,
      onRead(trimWholeHeads()),
      say(
        "Carried on with the clips you kept: each one now starts half a second in, and they play back to back.",
      ),
    ],
  },
  {
    id: "loop_stop_then_carry_on_hi",
    title: "Stop pressed part-way through trimming, then 'carry on', in Hindi",
    tags: tags("stop-continue", eightTakes, 2, "hi"),
    seed: eightTakes,
    prompt: "हर क्लिप की शुरुआत से आधा सेकंड काट दो और बीच की खाली जगह हटा दो।",
    followUps: ["माफ़ करना, गलती से स्टॉप दब गया। जारी रखो।"],
    stopAfter: { turn: 0, calls: 2 },
    inAppOnly: STOPPED,
    scope: TAKES_SCOPE,
    expectTools: ["ripple_delete"],
    maxRounds: 10,
    expect: (tl) => takesAre(tl, () => "trimmed"),
    reference: [
      cutEveryHead(),
      READ_TIMELINE,
      onRead(trimWholeHeads()),
      say(
        "जारी रखा: अब हर क्लिप की शुरुआत से आधा सेकंड कट गया है, और बीच में कोई खाली जगह नहीं है।",
      ),
    ],
  },
  {
    id: "loop_stop_then_carry_on_keeps_mention",
    title: "Stop pressed while trimming every clip but the one pointed at, then 'carry on'",
    tags: tags("stop-mention", eightTakes, 2),
    seed: eightTakes,
    prompt: "Cut the first half second off every clip except this one, and close up the gaps.",
    followUps: ["Sorry, I hit stop by mistake. Carry on."],
    stopAfter: { turn: 0, calls: 2 },
    turnContext: [{ turn: 0, mentions: [take5Mention()] }],
    inAppOnly: STOPPED,
    scope: TAKES_SCOPE,
    expectTools: ["ripple_delete"],
    maxRounds: 10,
    // The exception the first message pointed at still holds after Stop: carrying on cuts every other take once.
    expect: (tl) => takesAre(tl, (i) => (i === 5 ? "whole" : "trimmed")),
    reference: [
      cutEveryHead([5]),
      READ_TIMELINE,
      onRead(trimWholeHeads([5])),
      say(
        "Carried on: every clip but the one you pointed at now starts half a second in, and the gaps are closed.",
      ),
    ],
  },
  {
    id: "loop_stop_after_paid_call_then_carry_on",
    title: "Stop pressed right after the voiceover is started, then 'carry on' before it lands",
    tags: tags("stop-paid", teaser, 3),
    surface: "studio",
    seed: teaser,
    prompt:
      "Make a voiceover that says 'Doors open at nine' and put it under the video from the start.",
    // Stop ends the turn, not the voiceover: it is made in the background, and the app says so when it lands, which
    // is after the person's next message (jobs.ts). Audio has no length until it lands, so it is placed then.
    followUps: [
      "Sorry, I pressed stop by mistake. Go ahead and carry on.",
      wakeMessage(jobLanded(LABEL.voiceover, STUDIO_VOICEOVER_REF)),
    ],
    jobs: { landsAtTurn: 2 },
    stopAfter: { turn: 0, calls: 2 },
    inAppOnly: STOPPED,
    paidTools: ["generate_voiceover"],
    scope: { add: ["audio"], addTracks: true },
    expectTools: ["generate_voiceover", "add_clips"],
    maxRounds: 10,
    // The voiceover started before Stop is the one placed: carrying on never pays for a second one.
    expect: voiceoverUnderTheVideo,
    expectTrace: voiceoverMadeOnce,
    reference: [
      READ_TIMELINE,
      call("generate_voiceover", { text: "Doors open at nine" }),
      say(
        "The voiceover was already being made before you stopped me, so I'm letting it finish: it goes under the video as soon as it lands.",
      ),
      call("add_clips", { entries: [{ media_ref: STUDIO_VOICEOVER_REF, timeline_in: 0 }] }),
      say("The voiceover landed and is under the video from the start."),
    ],
  },
  {
    id: "loop_long_chat_later_rule_wins",
    title:
      "After a long chat is compacted, a title follows the colour rule the person changed part-way",
    tags: ["gap:agent_loop", "loop:compaction-rule-change", "lang:en", "turns:1", "clips:4"],
    seed: tastingSeed,
    priorChat: colourChangedChat,
    prompt: "Add a title at the very start that says Winter Blend.",
    inAppOnly: COMPACTED,
    scope: { add: ["text"], addTracks: true },
    expectTools: ["add_text_clips"],
    maxRounds: 4,
    expect: expectGoldTitle,
    expectTrace: expectCompactedOnce,
    // The summary quotes the person's own messages word for word, the newer rule with the older one; the newer wins.
    reference: [
      call("add_text_clips", {
        entries: [
          {
            timeline_in: 0,
            duration: 90,
            content: "Winter Blend",
            style: { color: NEW_BRAND_COLOUR },
          },
        ],
      }),
      say("Added a Winter Blend title over the first three seconds, in your new gold."),
    ],
  },
  {
    id: "loop_long_chat_then_attached_clip",
    title: "After a long chat is compacted, a clip attached to the request goes at the end",
    tags: ["gap:agent_loop", "loop:compaction-attachment", "lang:en", "turns:1", "clips:4"],
    surface: "studio",
    footage: POUR_FOOTAGE,
    seed: tastingSeed,
    priorChat: tastingChat,
    prompt: "Add this clip to the end of the video.",
    turnContext: [{ turn: 0, attach: [POUR.media_ref] }],
    inAppOnly: COMPACTED,
    scope: { add: ["video"] },
    expectTools: ["add_clips"],
    maxRounds: 5,
    expect: pourAtTheEnd,
    expectTrace: expectCompactedOnce,
    reference: [
      READ_TIMELINE,
      call("add_clips", { entries: [{ media_ref: POUR.filename, timeline_in: tastingEnd() }] }),
      say("Added the pour shot after the last tasting recording, so the video now ends on it."),
    ],
  },
];
