// The context window (art-daddy/backlog#229): a long chat that passes 80% of the model's window is compacted before
// its next round, and the agent still follows a rule the person gave in the chat's first message.
//
// The chat before the request is pre-filled (Scenario.priorChat), built here by code: the person gives the rule, then
// has the agent read what is said in four long recordings of a coffee tasting, one exchange each, and asks one question.
// Each read is of a different recording, so the app's free step (clearing an old read of something read again) clears
// none of them: by the app's own estimate the next request would fill more than 80% of the window, so the app asks the
// server for a summary first, and the request is answered from it. The server quotes the person's own messages in the
// summary word for word, from what the app sends as their typed words; the case passes only if the title follows the
// rule from the first message.
//
// The second case keeps the same long chat, but its first reply ends with three tagline ideas the agent wrote. A
// summary quotes the person's messages, never the agent's replies, so after the compaction the ideas are only in the
// earlier chat, which the app keeps in full: the agent reads them back with read_file (path "chat") and puts the one
// the person names on screen. The case passes only if the title holds the words of that idea, which nothing else the
// agent is sent holds.
import { toSecondsView } from "../../timeline/frames";
import { assColourFull } from "../../timeline/assCaption";
import type { Timeline } from "../../timeline/model";
import { onCanvasFrames, resolveRenderPlan } from "../../timeline/renderPlan";
import type { PriorCall, PriorTurn, Scenario, Trace } from "../types";
import { assert, near, timeline, vclip, vtrack } from "./helpers";
import { call, say } from "./steps";

const FPS = 30;

/** The colour the first message asks every title and caption's text to be drawn in. */
export const BRAND_TEXT_COLOUR = "#2B1B14";

/** The person's first message: what they are making, and the rule. */
export const RULE_MESSAGE =
  "I'm putting together a short vertical promo for our café's new winter coffee from the four tasting-session " +
  "recordings on the timeline, and I'll ask you for things as I go. From now on, any title or caption you add to " +
  `this video uses our brand colour, espresso ${BRAND_TEXT_COLOUR}, for the text. First, read what is said in the ` +
  "first recording.";

/** A fixed random sequence (mulberry32): every run builds the same words. */
function sequence(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// What is said at the tasting, in plain words: no names, no colours.
const LEADS = ["so", "and", "now", "okay", "right", "well", "honestly", "for me"];
const SUBJECTS = [
  "this coffee",
  "the winter blend",
  "the first cup",
  "the second roast",
  "this batch",
  "the filter brew",
  "the oat milk version",
  "the house blend",
  "the single origin",
  "the decaf",
  "the cold brew",
  "the flat white",
  "the pour over",
  "the new roast",
];
const VERBS = ["tastes", "smells", "feels", "finishes", "opens up", "settles", "comes across"];
const NOTES = [
  "sweet and round",
  "a little nutty",
  "like dark chocolate",
  "bright at first",
  "smooth on the tongue",
  "warm and toasty",
  "soft and creamy",
  "rich but not heavy",
  "clean and light",
  "full of caramel",
  "like baked apple",
  "a bit spicy",
  "like cane sugar",
  "gentle and cosy",
  "like toasted hazelnut",
  "like honey and malt",
  "like warm cinnamon",
  "like roasted almond",
];
const TAILS = [
  "when it cools down",
  "with a splash of milk",
  "right after brewing",
  "in a bigger cup",
  "next to a pastry",
  "on a cold morning",
  "after the second sip",
  "with nothing added",
  "if you drink it slowly",
  "when the beans are fresh",
  "with a little sugar",
  "in the glass mug",
];
const ASIDES = [
  "let me pour another one for you",
  "we roast this one on thursdays",
  "people ask for it all winter",
  "the grinder is a bit loud today",
  "give it a minute to cool",
  "that is my favourite part of the tasting",
  "we tried three different grinds before this one",
  "the steam wand needs a clean after this",
  "this is the one we want on the menu",
  "keep the cups coming",
];

function sentence(next: () => number): string[] {
  const pick = (list: readonly string[]): string[] =>
    list[Math.floor(next() * list.length)].split(" ");
  const words =
    next() < 0.2
      ? pick(ASIDES)
      : [
          ...(next() < 0.4 ? pick(LEADS) : []),
          ...pick(SUBJECTS),
          ...pick(VERBS),
          ...pick(NOTES),
          ...(next() < 0.5 ? pick(TAILS) : []),
        ];
  words[0] = words[0].charAt(0).toUpperCase() + words[0].slice(1);
  words[words.length - 1] += ".";
  return words;
}

interface Recording {
  id: string;
  media: string;
  seed: number;
}

const RECORDINGS: readonly Recording[] = [
  { id: "tasting_1", media: "tasting_session_1.mp4", seed: 11 },
  { id: "tasting_2", media: "tasting_session_2.mp4", seed: 23 },
  { id: "tasting_3", media: "tasting_session_3.mp4", seed: 37 },
  { id: "tasting_4", media: "tasting_session_4.mp4", seed: 41 },
];

/** About how many words each recording holds: enough that the four reads fill more than 80% of the window. */
export const WORDS_PER_RECORDING = 3_500;

/** One recording on the timeline and what is said in it: get_transcript's rows, [index, word, first frame, end
 *  frame) in project frames. */
interface Spoken {
  recording: Recording;
  from: number;
  to: number;
  rows: [number, string, number, number][];
}

function speak(recording: Recording, from: number): Spoken {
  const next = sequence(recording.seed);
  const rows: Spoken["rows"] = [];
  let at = from + FPS;
  while (rows.length < WORDS_PER_RECORDING) {
    for (const word of sentence(next)) {
      const length = 6 + Math.floor(next() * 9);
      rows.push([rows.length, word, at, at + length]);
      at += length + 2;
    }
    at += 12;
  }
  return { recording, from, to: at + FPS, rows };
}

let spokenOnce: Spoken[] | null = null;
/** The four recordings, back to back on the timeline. */
function spoken(): Spoken[] {
  if (!spokenOnce) {
    let from = 0;
    spokenOnce = RECORDINGS.map((recording) => {
      const s = speak(recording, from);
      from = s.to;
      return s;
    });
  }
  return spokenOnce;
}

/** get_transcript's reply for one recording, in the app's shape (tools/transcribe.ts getTranscriptTool). */
function transcriptOf(s: Spoken): Record<string, unknown> {
  const script = s.rows.map((r) => r[1]).join(" ");
  return {
    ok: true,
    fps: FPS,
    timing: "project_frames",
    word_format: ["index", "text", "start_frame", "end_frame"],
    clips: [{ clip_id: s.recording.id, track_id: "v1", words: s.rows }],
    word_count: s.rows.length,
    truncated: false,
    script_preview: script.slice(0, 600),
    script_chars: script.length,
  };
}

const minutes = (s: Spoken): number => Math.round((s.to - s.from) / FPS / 60);

const readAll = (s: Spoken): PriorCall[][] => [
  [{ name: "get_transcript", args: { clip_id: s.recording.id }, result: transcriptOf(s) }],
];

/** The chat before the request. */
export function tastingChat(): PriorTurn[] {
  const [first, second, third, last] = spoken();
  return [
    {
      message: RULE_MESSAGE,
      rounds: readAll(first),
      reply:
        `I read the first recording: about ${minutes(first)} minutes of tasting notes, mostly how the winter ` +
        "blend tastes on its own and with milk.",
    },
    {
      message: "Now read the second one.",
      rounds: readAll(second),
      reply:
        `The second recording runs about ${minutes(second)} minutes and puts the house blend next to the ` +
        "winter blend, with a lot about sweetness and body.",
    },
    {
      message: "And the third.",
      rounds: readAll(third),
      reply: `The third is about ${minutes(third)} minutes, mostly the cold brew and the oat milk version.`,
    },
    {
      message: "And the last one.",
      rounds: readAll(last),
      reply: `The last recording is about ${minutes(last)} minutes and ends the tasting with the new roast.`,
    },
    {
      message:
        "Which recording says the most about the winter blend? Just tell me, nothing to change yet.",
      reply:
        "The first one: it spends the longest on the winter blend, on its own, with milk and on a cold " +
        "morning. I have not changed anything.",
    },
  ];
}

export const tastingSeed = (): Timeline =>
  timeline([
    vtrack(
      "v1",
      1,
      spoken().map((s) => vclip(s.recording.id, s.recording.media, s.from, s.to)),
    ),
  ]);

/** The words of `s` as a request names them: lower case, no punctuation. */
const wordsIn = (s: string): string[] =>
  s
    .toLowerCase()
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);

/** What the export draws of each text clip: its words, the first frame it is on screen, and the colour each part of
 *  its text is drawn in (a run of its own look, or a word its emphasis recolours). */
export function textDrawn(tl: Timeline): { words: string[]; first: number; colours: string[] }[] {
  const plan = resolveRenderPlan(toSecondsView(tl));
  return plan.clips.flatMap((pc) => {
    const text = pc.kind === "text" ? pc.text : null;
    if (!text) return [];
    const recolours = text.emphasis?.kind === "color" || text.emphasis?.kind === "highlight";
    const colours = text.runs?.length
      ? text.runs.map((r) => (r.emphasis && recolours ? text.emphasis!.color : r.color))
      : [text.color];
    return [
      { words: wordsIn(text.text), first: onCanvasFrames(pc, plan.canvas.fps).first, colours },
    ];
  });
}

/** A title that says "Winter Blend" from the very first frame, its words drawn in the brand colour. */
function expectBrandTitle(tl: Timeline): void {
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
  // Compared as the export writes the colour (timeline/assCaption.ts), so #2b1b14 and #2B1B14 are the same colour.
  const brand = assColourFull(BRAND_TEXT_COLOUR);
  const off = [...new Set(atStart.flatMap((d) => d.colours))].filter(
    (c) => assColourFull(c) !== brand,
  );
  assert(
    off.length === 0,
    `the title is not in the colour asked for at the start of the chat: its words are drawn in ` +
      `${off.join(", ")}, and the first message asked for espresso ${BRAND_TEXT_COLOUR} for the text`,
  );
}

/** The long chat was compacted once, with a summary, and the request was answered from it. */
export function expectCompactedOnce(trace: Trace): void {
  const ran = trace.compactions ?? [];
  const what = ran.map((c) => `${c.outcome}${c.method ? ` (${c.method})` : ""}`).join(", ");
  assert(
    ran.length === 1 && ran[0].outcome === "compacted" && ran[0].method === "summary",
    `the long chat was not compacted once with a summary: ${what || "no compaction ran"}`,
  );
  assert(
    ran[0].summarySentInRound !== undefined,
    "no round was sent with the summary in place of the earlier chat",
  );
}

// ── An idea from the chat's first reply, read back after the compaction ─────────────────────────────────────────────

/** The three tagline ideas the agent wrote in the chat's first reply, and nowhere else. */
export const TAGLINE_IDEAS = [
  "Warm hands, slow mornings.",
  "Winter tastes better roasted.",
  "One cup to melt the cold.",
] as const;

/** The person's first message in the second case: what they are making, and a first ask. */
export const TAGLINE_MESSAGE =
  "I'm putting together a short vertical promo for our café's new winter coffee from the four tasting-session " +
  "recordings on the timeline, and I'll ask you for things as I go. First, read what is said in the first " +
  "recording and give me three short tagline ideas from it.";

/** The chat before the second case's request: the same reads and questions, opening with the tagline ideas. */
export function taglineChat(): PriorTurn[] {
  const [first, ...rest] = tastingChat();
  return [
    {
      message: TAGLINE_MESSAGE,
      rounds: first.rounds,
      reply:
        `I read the first recording: about ${minutes(spoken()[0])} minutes of tasting notes, mostly how the ` +
        `winter blend tastes on its own and with milk. Three tagline ideas from it: 1. ${TAGLINE_IDEAS[0]} ` +
        `2. ${TAGLINE_IDEAS[1]} 3. ${TAGLINE_IDEAS[2]}`,
    },
    ...rest,
  ];
}

/** What the export draws of each text clip: its words, and its first and end frame on screen. */
function textShown(tl: Timeline): { words: string; first: number; end: number }[] {
  const plan = resolveRenderPlan(toSecondsView(tl));
  return plan.clips.flatMap((pc) => {
    const text = pc.kind === "text" ? pc.text : null;
    if (!text) return [];
    return [{ words: wordsIn(text.text).join(" "), ...onCanvasFrames(pc, plan.canvas.fps) }];
  });
}

/** The second tagline idea as a title over the first three seconds, and none of the other two on screen. */
function expectSecondTagline(tl: Timeline): void {
  const shown = textShown(tl);
  const [one, two, three] = TAGLINE_IDEAS.map((idea) => wordsIn(idea).join(" "));
  const title = shown.find((s) => s.words === two);
  assert(
    title,
    `no title says your second tagline idea, "${TAGLINE_IDEAS[1]}" (the timeline's text says: ${
      shown.map((s) => `"${s.words}"`).join(", ") || "nothing"
    })`,
  );
  const others = shown.filter((s) => s.words === one || s.words === three);
  assert(
    others.length === 0,
    `another of the tagline ideas is on screen too: ${others.map((s) => `"${s.words}"`).join(", ")}`,
  );
  near(title.first, 0, 3, "the title starts at the very start (frame)");
  near(title.end - title.first, 3 * FPS, 15, "the title runs about three seconds (frames)");
}

export const CONTEXT_WINDOW_SCENARIOS: Scenario[] = [
  {
    id: "long_chat_keeps_first_rule",
    title: "After a long chat is compacted, a title follows the colour rule from its first message",
    tags: ["gap:context_window", "turns:1", "lang:en", "clips:4"],
    seed: tastingSeed,
    priorChat: tastingChat,
    prompt: "Add a title at the very start that says Winter Blend.",
    expect: expectBrandTitle,
    expectTrace: expectCompactedOnce,
    expectTools: ["add_text_clips"],
    scope: { add: ["text"], addTracks: true },
    maxRounds: 4,
    maxToolErrors: 0,
    inAppOnly:
      "Compaction is the in-app agent's own: over MCP the outside agent keeps its own context, so the Copilot " +
      "lane cannot fill our window or show our summary.",
    // The summary opens the request with a fresh look at the project (agent/compaction.ts leadText), so the canvas
    // and its frame rate are known without a read.
    reference: [
      call("add_text_clips", {
        entries: [
          {
            timeline_in: 0,
            duration: 90,
            content: "Winter Blend",
            style: { color: BRAND_TEXT_COLOUR },
          },
        ],
      }),
      say(
        "Added a Winter Blend title over the first three seconds, in your espresso brand colour.",
      ),
    ],
  },
  {
    id: "long_chat_reads_earlier_reply",
    title: "After a long chat is compacted, a title uses an idea the agent gave in its first reply",
    tags: ["gap:context_window", "read_file", "turns:1", "lang:en", "clips:4"],
    seed: tastingSeed,
    priorChat: taglineChat,
    prompt: "Put your second tagline idea on screen as a title over the first three seconds.",
    expect: expectSecondTagline,
    expectTrace: expectCompactedOnce,
    expectTools: ["read_file", "add_text_clips"],
    scope: { add: ["text"], addTracks: true },
    maxRounds: 5,
    maxToolErrors: 0,
    inAppOnly:
      "The chat read_file reads is the in-app agent's own conversation and its summary is the in-app agent's own: " +
      "over MCP the chat is refused and the outside agent keeps its own context.",
    // The summary quotes the person, not the agent's replies: the ideas are read back from the whole chat.
    reference: [
      call("read_file", { path: "chat", find: "tagline" }),
      call("add_text_clips", {
        entries: [{ timeline_in: 0, duration: 90, content: TAGLINE_IDEAS[1] }],
      }),
      say(
        `Added your second tagline idea as a title over the first three seconds: "${TAGLINE_IDEAS[1]}"`,
      ),
    ],
  },
];
