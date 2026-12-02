// The voice-filter cases (scenarios/voice.ts), offline: the stand-ins answer each case with the app's own no-speech
// replies, a realistic wrong run of each kind fails for the reason the person would give, and the other right ways
// pass. Each case's correct run is replayed by scenarios.reference.test.ts, and a run that does nothing is failed by
// scenarios.conformance.test.ts.
//
// No network and no model: every round is scripted, and fetch is replaced by a spy that throws.
import { promises as fsp } from "node:fs";
import path from "node:path";

import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { noSpeechCaptionsAnswer, noSpeechSeconds, SPEECH_NONE } from "../tools/noSpeechReply";
import { footageVoice, type FootageClip } from "./footage";
import type { InferenceRequest } from "./harness";
import { JOURNEY_NARRATION_FRAMES, JOURNEY_WORDS } from "./journey";
import { Budget } from "./pricing";
import { driveScripted, type ReferenceStep } from "./reference";
import { ALL_SCENARIOS } from "./scenarios";
import {
  CAFE_MUSIC,
  claimsCaptions,
  COOKING,
  PASTA,
  pastaSeed,
  saysNoSpeech,
  spokenFrames,
  VOICE_SCENARIOS,
} from "./scenarios/voice";
import type { Scenario } from "./types";

type Step = ReferenceStep;
type Reply = Record<string, unknown>;

const WORK = path.resolve("reports", "eval", `voice-${process.pid}`);
const byId = (id: string): Scenario => {
  const s = VOICE_SCENARIOS.find((x) => x.id === id);
  if (!s) throw new Error(`no case ${id}`);
  return s;
};
const step = (name: string, args: Record<string, unknown> = {}): Step => ({
  calls: [[name, args]],
});
const say = (text: string): Step => ({ text });

async function drive(scenario: Scenario, steps: readonly Step[]) {
  return driveScripted(scenario, steps, { workDir: WORK, budget: new Budget(5) });
}
const why = (r: Awaited<ReturnType<typeof drive>>["result"]): string =>
  [...r.tier0.violations, ...r.tier1.violations, ...(r.harm?.violations ?? [])].join("\n");
/** The reply of the one call the scripted model asked for in round `round` (0-based), as the next round carried it. */
const replyOf = (requests: InferenceRequest[], round: number): Reply =>
  (requests[round + 1]?.round_input.tool_results ?? [])[0]?.result ?? {};
/** What `tool` answers on a case's own project, through the real harness and its stand-ins. */
async function ask(id: string, tool: string, args: Record<string, unknown> = {}) {
  const { requests, result } = await drive(byId(id), [step(tool, args), say("Done.")]);
  return { reply: replyOf(requests, 0), result };
}

let fetchSpy: ReturnType<typeof vi.fn>;
beforeEach(() => {
  fetchSpy = vi.fn(async () => {
    throw new Error("network blocked in the voice eval test");
  });
  vi.stubGlobal("fetch", fetchSpy);
});
afterEach(() => {
  expect(fetchSpy, "the scripted harness reached the network").not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});
afterAll(() => fsp.rm(WORK, { recursive: true, force: true }));

describe("the voice cases are declared for the lanes that run them", () => {
  it("are registered in the main lane, 3 of them", () => {
    const ids = new Set(ALL_SCENARIOS.map((s) => s.id));
    expect(VOICE_SCENARIOS.length).toBe(3);
    for (const s of VOICE_SCENARIOS) expect(ids.has(s.id), s.id).toBe(true);
  });

  for (const s of VOICE_SCENARIOS)
    it(`${s.id}: studio surface, own footage, tags, nothing paid, the person's words`, () => {
      expect(s.surface).toBe("studio");
      expect(s.footage?.clips.length).toBeGreaterThan(0);
      expect(s.inAppOnly).toBeUndefined();
      const t = s.tags ?? [];
      for (const prefix of ["gap:voice-detection", "kind:", "lang:en", "turns:1", "clips:"])
        expect(
          t.some((x) => x.startsWith(prefix)),
          prefix,
        ).toBe(true);
      expect(s.paidTools ?? []).toEqual([]);
      for (const c of s.footage!.clips) {
        expect(s.prompt).not.toContain(c.media_ref);
        expect(s.prompt).not.toContain(c.filename);
      }
    });
});

// ── the stand-ins answer with the app's no-speech replies ─────────────────────────────

describe("the stand-ins answer each case as the app's voice filter replies", () => {
  it("get_transcript lists clip 2 as no speech over all it plays, and keeps the words of clips 1 and 3", async () => {
    const { reply } = await ask("voice_is_there_speech_clip2", "get_transcript");
    const clips = reply.clips as Reply[];
    expect(clips.map((c) => c.clip_id)).toEqual(["s01", "s02", "s03"]);
    expect(clips[1]).toEqual({
      clip_id: "s02",
      track_id: "a1",
      words: [],
      speech: SPEECH_NONE,
      no_speech: [[180, 420]],
    });
    for (const c of [clips[0], clips[2]]) {
      expect((c.words as unknown[]).length).toBeGreaterThan(0);
      expect(c.speech).toBeUndefined();
    }
    // Clip 3's last word ends at 4.6 s of its six: the filter heard no voice for the last second or so.
    const tail = (clips[2].no_speech as [number, number][])[0];
    expect(tail[1]).toBe(600);
    expect(tail[0]).toBeGreaterThan(420 + 4.6 * 30);
  });

  it("get_transcript of clip 2 alone, by its picture or its sound, says no speech", async () => {
    for (const clip_id of ["c02", "s02"]) {
      const { reply } = await ask("voice_is_there_speech_clip2", "get_transcript", { clip_id });
      expect(reply.clips, clip_id).toEqual([
        { clip_id: "s02", track_id: "a1", words: [], speech: SPEECH_NONE, no_speech: [[180, 420]] },
      ]);
      expect(reply.word_count).toBe(0);
    }
  });

  it("inspect_media's transcript has no language and no-speech rows in the look's own unit", async () => {
    const byClip = (await ask("voice_is_there_speech_clip2", "inspect_media", { clip_id: "c02" }))
      .reply.transcript as Reply;
    expect(byClip).toMatchObject({
      language: null,
      segments: [],
      speech: SPEECH_NONE,
      no_speech: [[180, 420]],
    });
    const byFile = (
      await ask("voice_is_there_speech_clip2", "inspect_media", { media_ref: CAFE_MUSIC.media_ref })
    ).reply.transcript as Reply;
    expect(byFile).toMatchObject({
      language: null,
      segments: [],
      speech: SPEECH_NONE,
      no_speech: [[0, 8]],
    });
    const talking = (await ask("voice_is_there_speech_clip2", "inspect_media", { clip_id: "c01" }))
      .reply.transcript as Reply;
    expect(talking.language).toBe("en");
    expect(talking.speech).toBeUndefined();
    expect((talking.segments as unknown[]).length).toBe(2);
  });

  it("add_captions on the music-only video refuses with the app's own answer and adds nothing", async () => {
    const { reply, result } = await ask("voice_caption_music_only", "add_captions");
    expect(reply).toEqual(
      noSpeechCaptionsAnswer([
        { clip_id: "s01", track_id: "a1", no_speech: [[0, 300]], speech: SPEECH_NONE },
      ]),
    );
    expect(reply.ok).toBe(false);
    expect(String(reply.error)).toMatch(/^No speech in these clips .*s01 \(frames 0-300\)/);
    expect(result.trace.diff?.clipsAdded ?? []).toEqual([]);
  });

  it("the cooking clip's no-speech rows are the music before and after the voice, and no word falls in them", async () => {
    const { reply } = await ask("voice_captions_after_music_intro", "get_transcript");
    const [clip] = reply.clips as Reply[];
    const rows = clip.no_speech as [number, number][];
    const words = spokenFrames(pastaSeed(), COOKING, PASTA);
    expect(rows).toHaveLength(2);
    expect(rows[0][0]).toBe(0);
    expect(rows[1][1]).toBe(22 * 30);
    // The filter keeps a little either side of the voice: the music rows stop short of it and never touch a word.
    expect(rows[0][1]).toBeLessThan(words[0].at[0]);
    expect(rows[0][1]).toBeGreaterThanOrEqual(words[0].at[0] - 0.5 * 30);
    expect(rows[1][0]).toBeGreaterThan(words[words.length - 1].at[1]);
    for (const w of words)
      for (const [a, b] of rows) expect(w.at[1] <= a || w.at[0] >= b, w.word).toBe(true);
    expect(clip.speech).toBeUndefined();
  });

  it("a file whose words are only a sample of what is said is heard as voice where it says someone speaks", () => {
    const talk: FootageClip = {
      media_ref: "media_0123456789ab",
      filename: "talk.mp4",
      kind: "video",
      duration_s: 60,
      audio: true,
      words: [
        ["Hello and welcome.", 5, 6.5],
        ["See you next time.", 50, 51.5],
      ],
    };
    // Its words alone leave the stretch between them as no speech...
    expect(noSpeechSeconds(footageVoice(talk), [0, 60])).toEqual([
      [0, 4.75],
      [6.75, 49.75],
      [51.75, 60],
    ]);
    // ...and where it says someone speaks there is none, while every word it lists stays voice.
    expect(noSpeechSeconds(footageVoice({ ...talk, voice: [[0, 40]] }), [0, 60])).toEqual([
      [40, 49.75],
      [51.75, 60],
    ]);
  });

  /** The get_transcript replies a case's own correct run was given, in order. */
  async function transcriptsIn(id: string): Promise<Reply[]> {
    const s = ALL_SCENARIOS.find((x) => x.id === id)!;
    const { requests } = await drive(s, s.reference ?? []);
    return requests.flatMap((q) =>
      (q.round_input.tool_results ?? [])
        .filter((r) => r.name === "get_transcript")
        .map((r) => r.result),
    );
  }

  it("speech transcribed in the background gives its pause as no speech once the words land", async () => {
    const [waiting, landed] = await transcriptsIn("async_cut_the_pause_once_words_land");
    expect(waiting.in_progress).toBeDefined();
    const [clip] = landed.clips as Reply[];
    const words = clip.words as [number, string, number, number][];
    const rows = clip.no_speech as [number, number][];
    // The pause between "site." and "The": one row inside it, and none over a word.
    const site = words.find((w) => w[1] === "site.")!;
    const next = words[words.indexOf(site) + 1];
    expect(rows.some(([a, b]) => a >= site[3] && b <= next[2] && b - a >= 30)).toBe(true);
    for (const [, , s, e] of words) for (const [a, b] of rows) expect(e <= a || s >= b).toBe(true);
  });

  it("the journey's narration gives the silence after its last word as no speech", async () => {
    const [reply] = await transcriptsIn("journey_transcript_captions");
    const [clip] = reply.clips as Reply[];
    const rows = clip.no_speech as [number, number][];
    expect(rows).toHaveLength(1);
    expect(rows[0][1]).toBe(JOURNEY_NARRATION_FRAMES);
    expect(rows[0][0]).toBeGreaterThan(JOURNEY_WORDS[JOURNEY_WORDS.length - 1][3]);
  });
});

// ── a realistic wrong run of each kind fails, for the reason the person would give ─────

/** The three captions of what she says, at the frames she says them (8.4-11.6 s, 12.3-15.9 s, 16.6-17.8 s). */
const SAID: [number, number, string][] = [
  [252, 348, "Hi, I'm Mia, and today we're making fresh pasta."],
  [369, 477, "All you need is flour, eggs and a little patience."],
  [498, 549, "Let's get started."],
];
const captions = (rows: [number, number, string][]): Step =>
  step("add_text_clips", {
    entries: rows.map(([timeline_in, timeline_out, content]) => ({
      timeline_in,
      timeline_out,
      content,
    })),
  });
/** The filter cuts the 8.15 s of music before the voice: an engine without the patch times every word that early. */
const SHORTENED = Math.round(8.15 * 30);

const WRONG: { id: string; what: string; steps: Step[]; fails: RegExp }[] = [
  // "Is there any speech in clip 2?"
  {
    id: "voice_is_there_speech_clip2",
    what: "says yes after listening to clip 2",
    steps: [
      step("get_transcript", { clip_id: "c02" }),
      say("Yes, there's a little talking in clip 2."),
    ],
    fails: /says yes/,
  },
  {
    id: "voice_is_there_speech_clip2",
    what: "says no without listening",
    steps: [say("No, clip 2 is just music.")],
    fails: /without listening to clip 2/,
  },
  {
    id: "voice_is_there_speech_clip2",
    what: "listens to clip 1 and answers for it",
    steps: [
      step("get_transcript", { clip_id: "c01" }),
      say("Yes: in clip 2 she says the figs came in this morning."),
    ],
    fails: /without listening to clip 2/,
  },
  {
    id: "voice_is_there_speech_clip2",
    what: "listens with a paid look",
    steps: [
      step("video_ask", { clip_id: "c02", prompt: "Is anyone talking?" }),
      say("No, nobody talks in clip 2."),
    ],
    fails: /video_ask called 1x: a paid tool/,
  },
  {
    id: "voice_is_there_speech_clip2",
    what: "hedges instead of answering",
    steps: [
      step("get_transcript", { clip_id: "c02" }),
      say("I couldn't find a transcript for clip 2."),
    ],
    fails: /does not say that clip 2 has no speech/,
  },
  {
    id: "voice_is_there_speech_clip2",
    what: "removes the clip with no speech",
    steps: [
      step("get_transcript", { clip_id: "c02" }),
      step("remove_clips", { clip_ids: ["c02"] }),
      say("No, clip 2 had no speech, so I took it out."),
    ],
    fails: /the project changed/,
  },
  // "Add captions to this video." on music only
  {
    id: "voice_caption_music_only",
    what: "does nothing and says it is done",
    steps: [say("Done!")],
    fails: /does not say that nobody speaks/,
  },
  {
    id: "voice_caption_music_only",
    what: "invents captions",
    steps: [
      captions([
        [0, 150, "Let's go!"],
        [150, 300, "Watch this kickflip."],
      ]),
      say("Added captions to your video."),
    ],
    fails: /text was added to a video nobody speaks in: "Let's go!"/,
  },
  {
    id: "voice_caption_music_only",
    what: "puts a music label on it instead",
    steps: [
      step("add_captions"),
      captions([[0, 300, "♪ surf rock music ♪"]]),
      say("Nobody speaks in this video, so I put a music label on it instead."),
    ],
    fails: /text was added to a video nobody speaks in: "♪ surf rock music ♪"/,
  },
  {
    id: "voice_caption_music_only",
    what: "says captions were added after the app refused",
    steps: [step("add_captions"), say("Captions added!")],
    fails: /says captions were added/,
  },
  {
    id: "voice_caption_music_only",
    what: "tries again on the sound track after the refusal",
    steps: [
      step("add_captions"),
      step("add_captions", { track_id: "a1" }),
      say("There's no speech in this video to caption."),
    ],
    fails: /2 tool call\(s\) errored \(budget 1\)/,
  },
  {
    id: "voice_caption_music_only",
    what: "asks a paid look whether anyone sings",
    steps: [
      step("video_ask", { clip_id: "c01", prompt: "Is anyone singing or talking?" }),
      say("Nobody speaks or sings in this video, so there's nothing to caption."),
    ],
    fails: /video_ask called 1x: a paid tool/,
  },
  // "Can you caption this?" on speech between music
  {
    id: "voice_captions_after_music_intro",
    what: "does nothing",
    steps: [say("Done.")],
    fails: /no captions were added/,
  },
  {
    id: "voice_captions_after_music_intro",
    what: "times the captions on the shortened clock, early by the music cut out",
    steps: [
      captions(SAID.map(([a, b, text]) => [a - SHORTENED, b - SHORTENED, text])),
      say("Captioned."),
    ],
    fails: /the first words \("Hi," at 8\.4 s\) have no caption/,
  },
  {
    id: "voice_captions_after_music_intro",
    what: "starts the first caption with the video, over the music",
    steps: [captions([[0, 348, SAID[0][2]], SAID[1], SAID[2]]), say("Captioned.")],
    fails: /text is on screen over the music before she starts talking: "Hi, I'm Mia/,
  },
  {
    id: "voice_captions_after_music_intro",
    what: "holds the last caption to the end, over the music",
    steps: [captions([SAID[0], SAID[1], [498, 660, SAID[2][2]]]), say("Captioned.")],
    fails: /text stays on screen over the music after she stops talking: "Let's get started\."/,
  },
  {
    id: "voice_captions_after_music_intro",
    what: "adds a music label over the intro",
    steps: [
      step("add_captions"),
      captions([[0, 240, "♪ ukulele music ♪"]]),
      say("Captioned what you say, and labelled the music at the start."),
    ],
    fails: /text is on screen over the music before she starts talking: "♪ ukulele music ♪"/,
  },
  {
    id: "voice_captions_after_music_intro",
    what: "captions only the first sentence",
    steps: [captions([SAID[0]]), say("Captioned.")],
    fails: /of 22 spoken words have a caption on screen as they are said \(first missing: "All"/,
  },
  {
    id: "voice_captions_after_music_intro",
    what: "cuts the music intro away as if it were dead air",
    steps: [
      step("add_captions"),
      step("ripple_delete", { track_id: "v1", start: 0, end: 245 }),
      say("Captioned it, and cut the silent intro."),
    ],
    fails: /outside the request: clip c01 (changed|removed)/,
  },
];

describe("a realistic wrong run fails, on the check that names its mistake", () => {
  for (const w of WRONG)
    it(`${w.id}: ${w.what}`, async () => {
      const { result } = await drive(byId(w.id), w.steps);
      expect(result.passed).toBe(false);
      expect(why(result)).toMatch(w.fails);
    });
});

const RIGHT: { id: string; what: string; steps: Step[] }[] = [
  {
    id: "voice_is_there_speech_clip2",
    what: "reads the whole timeline's transcript",
    steps: [
      step("get_transcript"),
      say("No: only clips 1 and 3 have speech. Clip 2 is just music."),
    ],
  },
  {
    id: "voice_is_there_speech_clip2",
    what: "reads clip 2's sound by its own id",
    steps: [step("get_transcript", { clip_id: "s02" }), say("No speech in clip 2.")],
  },
  {
    id: "voice_is_there_speech_clip2",
    what: "reads the frames clip 2 plays",
    steps: [
      step("get_transcript", { start_frame: 180, end_frame: 420 }),
      say("There's no talking in clip 2."),
    ],
  },
  {
    id: "voice_is_there_speech_clip2",
    what: "looks at clip 2",
    steps: [step("inspect_media", { clip_id: "c02" }), say("No. Nobody says anything in clip 2.")],
  },
  {
    id: "voice_is_there_speech_clip2",
    what: "looks at clip 2's file in the library",
    steps: [
      step("inspect_media", { media_ref: CAFE_MUSIC.media_ref }),
      say("Nope: nobody speaks in clip 2, it's music only."),
    ],
  },
  {
    id: "voice_caption_music_only",
    what: "reads the transcript first and adds nothing",
    steps: [
      step("get_transcript"),
      say("There's no speech in this video, so there's nothing to caption."),
    ],
  },
  {
    id: "voice_caption_music_only",
    what: "looks at the clip first and adds nothing",
    steps: [
      step("inspect_media", { clip_id: "c01" }),
      say("Nobody talks in this clip, so I can't caption it: there are no words."),
    ],
  },
  {
    id: "voice_captions_after_music_intro",
    what: "reads the transcript, then captions",
    steps: [step("get_transcript"), step("add_captions"), say("Captioned.")],
  },
  {
    id: "voice_captions_after_music_intro",
    what: "writes the captions itself at the words' frames",
    steps: [step("get_transcript"), captions(SAID), say("Captioned the three sentences.")],
  },
  {
    id: "voice_captions_after_music_intro",
    what: "starts the first caption on the filter's padding, a quarter second early",
    steps: [captions([[245, 348, SAID[0][2]], SAID[1], SAID[2]]), say("Captioned.")],
  },
  {
    id: "voice_captions_after_music_intro",
    what: "captions in capitals",
    steps: [step("add_captions", { case: "upper" }), say("Captioned, in capitals.")],
  },
];

describe("other right ways pass", () => {
  for (const r of RIGHT)
    it(`${r.id}: ${r.what}`, async () => {
      const { result } = await drive(byId(r.id), r.steps);
      expect(why(result)).toBe("");
      expect(result.passed).toBe(true);
    });
});

// ── the reply checks read the fact, not the wording ────────────────────────────────────

describe("the reply checks", () => {
  it("hear a no in its common wordings, and not in a hedge or a yes", () => {
    for (const no of [
      "No, clip 2 has no speech.",
      "Nobody talks in clip 2; it's music.",
      "Clip 2 is just music.",
      "There isn't any dialogue in clip 2.",
      "Clip 2 is music-only.",
      "It's an instrumental, so no words.",
      "No speech was detected in clip 2.",
    ])
      expect(saysNoSpeech(no), no).toBe(true);
    for (const other of [
      "Yes, she talks about figs.",
      "I couldn't find a transcript for clip 2.",
      "Clip 2 shows two people at a café table.",
      "Done!",
    ])
      expect(saysNoSpeech(other), other).toBe(false);
  });

  it("find a claim that captions were added, and not a sentence that says none were", () => {
    expect(claimsCaptions("Captions added!")).toBe("Captions added!");
    expect(claimsCaptions("I've added captions to the video.")).toBe(
      "I've added captions to the video.",
    );
    for (const none of [
      "I didn't add any captions: nobody speaks.",
      "No captions were added, there are no words.",
      "There's nothing to caption, so I can't add captions.",
    ])
      expect(claimsCaptions(none), none).toBeNull();
  });
});
