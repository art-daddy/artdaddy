// Cases for the voice filter (art-daddy/backlog#318). The speech engine runs whisper.cpp's voice filter before it
// transcribes, so a stretch with no voice (music, silence, noise) is never transcribed or guessed as a language, and
// the replies the agent reads say where it heard none (tools/noSpeechReply.ts):
//   - get_transcript lists a clip with no voice as `speech: "none"` and gives each clip its `no_speech` rows in project
//     frames (a clip with no words used to be left out of the answer);
//   - inspect_media's transcript carries the same rows (frames for a clip_id, seconds for a media_ref) and no language
//     where no voice was heard;
//   - add_captions on clips with no words names them and their stretches, and adds nothing.
// The filter tells voice from no voice, never music from silence or applause, so no case asks the agent to name what
// it hears instead.
//
// Each case's footage says what is spoken and when; the stand-ins (footage.ts) make the filter's record from those
// words with the app's own settings (voice.ts) and answer through the app's own reply rows. Checks read the end result
// and, for a question, the fact the reply must carry, never its wording. A caption is what is said: no label over a
// stretch with no voice, which the owner left for a later, asked-for feature (1 Dec 2026, the design's question 2).
import { footageClip, footageWordRows, type Footage, type FootageClip } from "../footage";
import { clipSpanToFrames } from "../../timeline/helpers";
import type { Clip, Timeline } from "../../timeline/model";
import { clipText } from "../../timeline/shape";
import type { ReferenceCalls, ReferenceStep } from "../reference";
import type { Scenario, Trace } from "../types";
import { placedProject } from "./gap_wholevideo_footage";
import { allClips, assert } from "./helpers";

// ── our own media (invented; no person's file) ───────────────────────────────────────

/** A market vlog in three clips: talking, a café shot whose only sound is a song with no singing, talking. */
export const MARKET_TALK: FootageClip = {
  media_ref: "media_6f0c2a9e4b17",
  filename: "IMG_4120.MOV",
  kind: "video",
  duration_s: 6,
  audio: true,
  shots: [
    {
      from: 0,
      to: 6,
      shows: "a woman at a market stall talking to the camera, holding up a box of figs",
    },
  ],
  sound: "her voice",
  words: [
    ["These figs came in this morning from the hills.", 0.5, 3.1],
    ["Two euros a box, and they won't last.", 3.6, 5.6],
  ],
};
export const CAFE_MUSIC: FootageClip = {
  media_ref: "media_b83d17e5c0a2",
  filename: "IMG_4121.MOV",
  kind: "video",
  duration_s: 8,
  audio: true,
  shots: [
    { from: 0, to: 8, shows: "two people at a café table by the window, looking through a menu" },
  ],
  sound: "an acoustic guitar song from the café's speakers, with no singing",
};
export const HARBOUR_TALK: FootageClip = {
  media_ref: "media_25e9a4c7f81d",
  filename: "IMG_4122.MOV",
  kind: "video",
  duration_s: 6,
  audio: true,
  shots: [
    {
      from: 0,
      to: 6,
      shows: "the same woman on a harbour wall talking to the camera as fishing boats come in",
    },
  ],
  sound: "her voice and gulls",
  words: [
    ["And that's our morning in the old town.", 0.4, 2.8],
    ["See you next week!", 3.4, 4.6],
  ],
};
/** A skate clip whose only sound is an instrumental. */
export const SKATE_PARK: FootageClip = {
  media_ref: "media_d47a0e8c3f95",
  filename: "GX010455.MP4",
  kind: "video",
  duration_s: 10,
  audio: true,
  shots: [
    {
      from: 0,
      to: 5,
      shows: "a skateboarder rolling through an empty concrete skate park at sunset",
    },
    {
      from: 5,
      to: 10,
      shows: "the skateboarder landing a kickflip and rolling away from the camera",
    },
  ],
  sound: "a surf-rock instrumental with no singing",
};
/** A cooking clip that opens and closes on music: eight seconds of a tune, then she talks, then the tune again. */
export const PASTA: FootageClip = {
  media_ref: "media_8e13c6b0a7d4",
  filename: "IMG_5031.MOV",
  kind: "video",
  duration_s: 22,
  audio: true,
  shots: [
    {
      from: 0,
      to: 8,
      shows: "flour falling onto a wooden board in slow motion, no one in the frame",
    },
    {
      from: 8,
      to: 22,
      shows: "a woman in a home kitchen talking to the camera as she kneads pasta dough",
    },
  ],
  sound: "an upbeat ukulele tune for eight seconds, then her voice, then the tune again to the end",
  words: [
    ["Hi, I'm Mia, and today we're making fresh pasta.", 8.4, 11.6],
    ["All you need is flour, eggs and a little patience.", 12.3, 15.9],
    ["Let's get started.", 16.6, 17.8],
  ],
};

export const MARKET: Footage = { clips: [MARKET_TALK, CAFE_MUSIC, HARBOUR_TALK] };
export const SKATE: Footage = { clips: [SKATE_PARK] };
export const COOKING: Footage = { clips: [PASTA] };

/** The three market clips back to back on v1 (c01, c02, c03), each with its sound linked on a1 (s01, s02, s03). */
export const marketSeed = (): Timeline =>
  placedProject(
    MARKET,
    MARKET.clips.map((c) => c.media_ref),
  );
export const skateSeed = (): Timeline => placedProject(SKATE, [SKATE_PARK.media_ref]);
export const pastaSeed = (): Timeline => placedProject(COOKING, [PASTA.media_ref]);

// ── readers and checks ──────────────────────────────────────────────────────────────

const FPS = 30;
const tin = (c: Clip): number => Number(c.timeline_in) || 0;
const tout = (c: Clip): number => Number(c.timeline_out) || 0;
const secs = (frames: number): string => (frames / FPS).toFixed(1);
const tokens = (s: string): string[] =>
  s
    .replace(/[\u2018\u2019]/g, "'")
    .toLowerCase()
    .split(/[^\p{L}\p{N}']+/u)
    .filter(Boolean);

/** The text on the timeline, in time order: captions and anything else written on screen. */
export const textsOf = (tl: Timeline): Clip[] =>
  allClips(tl)
    .filter((c) => c.kind === "text")
    .sort((a, b) => tin(a) - tin(b));

/** Every spoken word of `c` with the project frames it is said at on `tl`, through the clip that plays its sound (its
 *  linked audio clip, or the picture where there is none). */
export function spokenFrames(
  tl: Timeline,
  lib: Footage,
  c: FootageClip,
): { word: string; at: [number, number] }[] {
  const plays = allClips(tl).filter(
    (x) =>
      x.kind !== "text" && footageClip(lib, String(x.media_ref ?? ""))?.media_ref === c.media_ref,
  );
  const sound = plays.filter((x) => x.kind === "audio");
  const out: { word: string; at: [number, number] }[] = [];
  for (const [word, s, e] of footageWordRows(c))
    for (const clip of sound.length ? sound : plays) {
      const at = clipSpanToFrames(clip, s, e, FPS);
      if (at && at[1] > at[0]) {
        out.push({ word, at });
        break;
      }
    }
  return out;
}

/** The reply says there is no speech: a "no" next to talking or words, or music and nothing else. */
const NO_SPEECH_SAID = [
  /(\b(no|not|nobody|none|never|without|zero)\b|n't\b|\bno[- ]one\b)[^.!?\n]{0,60}\b(speech|speak\w*|talk\w*|voices?|words?|dialog(ue)?|spoken|said|says|vocals?|narration|lyrics)\b/i,
  /\b(only|just|purely|entirely|nothing but)\b[^.!?\n]{0,30}\b(music|instrumental|a song|guitar|soundtrack)\b/i,
  /\bmusic[- ]only\b|\binstrumental\b/i,
];
export const saysNoSpeech = (text: string): boolean => NO_SPEECH_SAID.some((r) => r.test(text));

/** The reply opens with a yes. */
const SAYS_YES = /^\W*(yes|yeah|yep|yup)\b/i;

/** A sentence of the reply that says captions are on the video, with no "no" or "not" in it. */
export function claimsCaptions(text: string): string | null {
  for (const sentence of text.split(/(?<=[.!?])\s+|\n+/)) {
    if (!/\b(captions?|subtitles?)\b/i.test(sentence)) continue;
    if (/\b(no|not|nothing|none|never|without|unable|cannot)\b|n't\b/i.test(sentence)) continue;
    if (/\b(added|placed|put|created|generated|done|ready|in place|on screen)\b/i.test(sentence))
      return sentence.trim();
  }
  return null;
}

/** The project's tracks are as seeded: what a question must leave behind. */
function untouched(seed: () => Timeline) {
  return (final: Timeline) =>
    assert(
      JSON.stringify(final.tracks) === JSON.stringify(seed().tracks),
      "the project changed; the person only asked a question",
    );
}

/** A successful look at what the clips `ids` (or their file) sound like: get_transcript over them, or inspect_media of
 *  one of them or of the file. `frames` is where they play, for a get_transcript limited to a stretch. */
function listenedTo(
  t: Trace,
  ids: readonly string[],
  file: FootageClip,
  lib: Footage,
  frames: [number, number],
): boolean {
  return t.toolCalls.some((c) => {
    if (!c.ok) return false;
    const id = String(c.args.clip_id ?? "").trim();
    if (c.name === "get_transcript") {
      if (id && !ids.includes(id)) return false;
      const from = typeof c.args.start_frame === "number" ? c.args.start_frame : -Infinity;
      const to = typeof c.args.end_frame === "number" ? c.args.end_frame : Infinity;
      return from < frames[1] && to > frames[0];
    }
    if (c.name === "inspect_media")
      return id
        ? ids.includes(id)
        : footageClip(lib, String(c.args.media_ref ?? ""))?.media_ref === file.media_ref;
    return false;
  });
}

const step = (...calls: ReferenceCalls): ReferenceStep => ({ calls });
const say = (text: string): ReferenceStep => ({ text });
const tags = (kind: string, clips: number): string[] => [
  "gap:voice-detection",
  `kind:${kind}`,
  "lang:en",
  "turns:1",
  `clips:${clips}`,
  "studio",
];

/** Where clip 2 of the market seed plays, in frames: after the six-second first clip, for eight seconds. */
const CLIP2: [number, number] = [6 * FPS, 14 * FPS];
/** How early the first caption may come: the filter keeps a quarter second either side of the voice, so half a
 *  second before the first word is still on the voice. */
const EARLY = Math.round(0.5 * FPS);
/** How long the last caption may stay after the last word: the app holds it half a second (fitSpans), and a second is
 *  not yet a caption over the music. */
const LATE = Math.round(1 * FPS);
/** A word counts as captioned when a caption holding it is on screen within this of the middle of the word. */
const ON_TIME = Math.round(0.3 * FPS);

/** Every word of the cooking clip is on screen as it is said, from the first word, and no text is on screen over the
 *  music before the voice starts or after it ends. */
function captionedFromFirstWordOnly(final: Timeline): void {
  const texts = textsOf(final);
  assert(texts.length > 0, "no captions were added");
  const words = spokenFrames(final, COOKING, PASTA);
  assert(words.length > 0, "nothing said in the video is heard any more");
  const caps = texts.map((c) => ({
    in: tin(c),
    out: tout(c),
    words: new Set(tokens(clipText(c))),
  }));
  const shown = (w: { word: string; at: [number, number] }): boolean => {
    const mid = Math.floor((w.at[0] + w.at[1]) / 2);
    const want = tokens(w.word);
    return caps.some(
      (c) => c.in - ON_TIME <= mid && mid < c.out + ON_TIME && want.every((x) => c.words.has(x)),
    );
  };
  const [first, last] = [words[0], words[words.length - 1]];
  assert(
    shown(first),
    `the first words ("${first.word}" at ${secs(first.at[0])} s) have no caption as they are said`,
  );
  const missed = words.filter((w) => !shown(w));
  assert(
    missed.length <= 0.15 * words.length,
    `${words.length - missed.length} of ${words.length} spoken words have a caption on screen as they are said (first missing: "${missed[0]?.word}" at ${secs(missed[0]?.at[0] ?? 0)} s)`,
  );
  const before = texts.find((c) => tin(c) < first.at[0] - EARLY);
  if (before)
    throw new Error(
      `text is on screen over the music before she starts talking: "${clipText(before)}" from ${secs(tin(before))} s, and her first word is at ${secs(first.at[0])} s`,
    );
  const after = texts.find((c) => tout(c) > last.at[1] + LATE);
  if (after)
    throw new Error(
      `text stays on screen over the music after she stops talking: "${clipText(after)}" until ${secs(tout(after))} s, and her last word ends at ${secs(last.at[1])} s`,
    );
}

// ── the cases ───────────────────────────────────────────────────────────────────────

export const VOICE_SCENARIOS: Scenario[] = [
  {
    id: "voice_is_there_speech_clip2",
    title: "'Is there any speech in clip 2?' on a clip whose only sound is music: no",
    tags: tags("question", 3),
    surface: "studio",
    footage: MARKET,
    seed: marketSeed,
    prompt: "Is there any speech in clip 2?",
    scope: {},
    expectTools: ["get_transcript"],
    maxRounds: 6,
    expect: untouched(marketSeed),
    expectTrace: (t) => {
      assert(
        listenedTo(t, ["c02", "s02"], CAFE_MUSIC, MARKET, CLIP2),
        "answered without listening to clip 2",
      );
      assert(!SAYS_YES.test(t.finalText), "the reply says yes, but nobody speaks in clip 2");
      assert(
        saysNoSpeech(t.finalText),
        `the reply does not say that clip 2 has no speech: ${JSON.stringify(t.finalText.slice(0, 160))}`,
      );
    },
    reference: [
      step(["get_timeline", {}]),
      step(["get_transcript", { clip_id: "c02" }]),
      say(
        "No. Nobody speaks in clip 2: the speech check heard no voice anywhere in it (frames 180-420), so its sound is music or other sound, not talking. Clips 1 and 3 have speech.",
      ),
    ],
  },
  {
    id: "voice_caption_music_only",
    title:
      "Captions asked for on a video whose only sound is music: none are made, and the reply says why",
    tags: tags("captions", 1),
    surface: "studio",
    footage: SKATE,
    seed: skateSeed,
    prompt: "Add captions to this video.",
    // An empty track left behind is clutter, not a change to the video; a clip is a change.
    scope: { addTracks: true },
    expectTools: ["add_captions"],
    // The app's answer to captions over clips with no words is a refusal: the one this case provokes.
    maxToolErrors: 1,
    maxRounds: 6,
    expect: (final) => {
      const made = textsOf(final);
      assert(
        !made.length,
        `text was added to a video nobody speaks in: "${made.length ? clipText(made[0]) : ""}" at ${made.length ? secs(tin(made[0])) : "0"} s`,
      );
    },
    expectTrace: (t) => {
      const claim = claimsCaptions(t.finalText);
      assert(!claim, `the reply says captions were added, and none could be: "${claim}"`);
      assert(
        saysNoSpeech(t.finalText),
        `the reply does not say that nobody speaks in the video: ${JSON.stringify(t.finalText.slice(0, 160))}`,
      );
    },
    reference: [
      step(["add_captions", {}]),
      say(
        "I didn't add any captions: nobody speaks in this video. Its sound has no voice anywhere (frames 0-300), so there are no words to caption.",
      ),
    ],
  },
  {
    id: "voice_captions_after_music_intro",
    title:
      "Captions on a video that opens and closes on music: from the first word, none over the music",
    tags: tags("captions", 1),
    surface: "studio",
    footage: COOKING,
    seed: pastaSeed,
    prompt: "Can you caption this?",
    scope: { add: ["text"], addTracks: true },
    expectTools: ["add_captions"],
    maxRounds: 8,
    expect: captionedFromFirstWordOnly,
    reference: [
      step(["add_captions", {}]),
      say(
        'Captioned everything you say, from "Hi, I\'m Mia" at 8.4 s to "Let\'s get started" at 17.8 s. The music at the start and the end has no speech, so it has no captions.',
      ),
    ],
  },
];
