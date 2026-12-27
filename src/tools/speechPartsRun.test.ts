// Hearing a long file in parts (speechParts.ts, art-daddy/backlog#222) through the REAL transcription path: runWhisper,
// get_transcript, the background's hearNextPart, the app cache, the jobs of the app process. The engine hears files whose
// words the test wrote out (src/test/spokenRig.ts), so what is checked is which audio it is handed, and that every answer
// says what the file says in the stretch asked for: the words one run over that stretch gives.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as fc from "fast-check";

const { reportAppError, reportTranscription } = vi.hoisted(() => ({
  reportAppError: vi.fn(),
  reportTranscription: vi.fn(),
}));
vi.mock("../api/appEvents", async (orig) => ({
  ...(await orig<object>()),
  reportAppError,
  reportTranscription,
}));
vi.mock("@tauri-apps/api/path", () => ({ resolveResource: async (r: string) => `C:/app/${r}` }));

import {
  __resetExportFlags,
  __setExportFlag,
  exportFlag,
  refreshExportFlags,
} from "../api/exportFlags";
import { __resetSpeechJobs, cancelSpeechJob, useSpeechJobs } from "../store/speechJobs";
import { FakeJobs } from "../test/fakeJobs";
import { DIR, flagValues } from "../test/speechRig";
import { spokenRig, talk, type Sentence, type SpokenFile } from "../test/spokenRig";
import { __resetJobSupervisor, __setJobSupervisor } from "./jobSupervisor";
import { __resetSpeechSession, isSpeechDeferred, noteAudioLength } from "./speechAdmission";
import { isSpeechCancelled } from "./speechFailure";
import { SPEECH_PACE_KEY } from "./speechPace";
import { SPANS_ONLY_FLAG } from "./speechVoiceFilter";
import {
  __resetVoiceFilter,
  getTranscriptTool,
  hearNextPart,
  peekTranscript,
  runWhisper,
  transcribeSpan,
  transcriptRunning,
  type ParsedTranscript,
  type PartsWanted,
} from "./transcribe";
import { __resetWorkGate } from "./workGate";

const SRC = "/media/talk.mp4";
type Rig = ReturnType<typeof spokenRig>;

/** This PC has heard 300 s in 154 s, 4 s of them to start: a part is 300 s, and up to 450 s stay in one piece. */
const pace = (backend: "gpu" | "cpu", wallS = 154, startupS = 4): void =>
  localStorage.setItem(SPEECH_PACE_KEY, JSON.stringify([[300, wallS, backend, startupS]]));

beforeEach(() => {
  localStorage.clear();
  pace("gpu");
  __resetWorkGate();
  __resetVoiceFilter();
  __resetExportFlags();
  __resetSpeechSession();
  __resetSpeechJobs();
  reportAppError.mockClear();
});
afterEach(() => {
  expect(reportAppError.mock.calls.map((c) => String(c[0]))).toEqual([]);
  __resetExportFlags();
  __resetJobSupervisor();
});

/** The words between `from` and `to` (seconds), with their times. */
const said = (t: ParsedTranscript, from = 0, to = Infinity): unknown[] =>
  t.words
    .filter((w) => w.start_seconds >= from && w.end_seconds <= to)
    .map((w) => [w.word, w.start_seconds, w.end_seconds]);
/** What the file says between `from` and `to`. */
const written = (file: SpokenFile, from = 0, to = Infinity): unknown[] =>
  file.sentences
    .flatMap((s) => s.words)
    .map((w) => [w.text, w.from / 1000, w.to / 1000] as const)
    .filter(([, a, b]) => a >= from && b <= to);

/** A look at the whole file, which knows how long the file is. */
const whole = (r: Rig, seconds: number): Promise<ParsedTranscript> =>
  runWhisper(r.ctx(), SRC, "small", undefined, { length: seconds });
const stretch = (r: Rig, start: number, end: number): Promise<ParsedTranscript> =>
  runWhisper(r.ctx(), SRC, "small", undefined, { start, end });

/** The same request heard in one run, as before there were parts: another PC, with the switch off. */
async function inOneRun(
  file: SpokenFile,
  window: { start?: number; end?: number } | null = null,
): Promise<ParsedTranscript> {
  __setExportFlag("speech_in_parts", false);
  try {
    return await runWhisper(spokenRig({ [SRC]: file }).ctx(), SRC, "small", undefined, window);
  } finally {
    __setExportFlag("speech_in_parts", true);
  }
}

async function until(pred: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !pred(); i++) await new Promise((r) => setTimeout(r, 1));
  expect(pred()).toBe(true);
}
const aMoment = (): Promise<void> => new Promise((r) => setTimeout(r, 20));

/** A file of 1000 s that pauses for a second every 10, and its parts. Each starts in the last pause of the one before that
 *  does not run into its end, where a sentence may only have been cut. */
const LONG = talk(1000);
const PARTS = [
  [0, 300, "auto"],
  [289.5, 589.5, "en"],
  [579.5, 1000, "en"],
];

/** What the background wants of a file no clip plays: all of it. */
const ALL: PartsWanted = { first: [], rest: true, letIn: false };

describe("a long file, heard in parts", () => {
  it("says what one run over it says, each part told the language the first one found", async () => {
    const r = spokenRig({ [SRC]: LONG });
    const t = await whole(r, 1000);
    expect(r.decoded()).toEqual(PARTS);
    expect(said(t)).toEqual(written(LONG));
    expect(t).toEqual(await inOneRun(LONG));
    // It is the file's whole transcript now: nothing about the file is heard again.
    expect(await whole(r, 1000)).toEqual(t);
    expect(await peekTranscript(r.ctx(), SRC)).toEqual(t);
    expect(said(await stretch(r, 200, 700), 200, 700)).toEqual(written(LONG, 200, 700));
    expect(r.decoded()).toHaveLength(PARTS.length);
    expect(r.leftovers()).toEqual([]);
  });

  it.each([
    [440, [[0, 440, "auto"]]],
    [450, [[0, 450, "auto"]]],
    [
      460,
      [
        [0, 300, "auto"],
        [289.5, 460, "en"],
      ],
    ],
  ])("is one of %i s: %j", async (seconds, runs) => {
    const file = talk(seconds);
    const r = spokenRig({ [SRC]: file });
    expect(said(await whole(r, seconds))).toEqual(written(file));
    expect(r.decoded()).toEqual(runs);
  });

  it("is in the language of its start, however it goes on, as in one run", async () => {
    const file = talk(1000, { language: (atS) => (atS < 500 ? "hi" : "en") });
    const r = spokenRig({ [SRC]: file });
    const t = await whole(r, 1000);
    expect(r.decoded().map(([, , told]) => told)).toEqual(["auto", "hi", "hi"]);
    expect(t.language).toBe("hi");
    expect(t).toEqual(await inOneRun(file));
  });

  it("whose voice begins minutes in is not decoded before it does, and is in the language of its voice", async () => {
    const speech = talk(1000, { language: () => "hi" });
    const file: SpokenFile = {
      lengthMs: speech.lengthMs,
      sentences: speech.sentences.filter((s) => s.words[0].from >= 280_000),
      guess: "cy",
    };
    const r = spokenRig({ [SRC]: file });
    const t = await whole(r, 1000);
    expect(said(t)).toEqual(written(file));
    expect(t.language).toBe("hi");
    // The first part has 20 s of voice at its end: too little to tell a language by, so the voice is heard again.
    expect(r.decoded()).toEqual([
      [279.75, 300, "auto"],
      [279.5, 579.5, "auto"],
      [569.5, 1000, "hi"],
    ]);
  });

  it("without a pause costs its first part, then is heard in one run", async () => {
    const file = talk(1000, { voiceS: 10 });
    const r = spokenRig({ [SRC]: file });
    expect(await whole(r, 1000)).toEqual(await inOneRun(file));
    expect(r.decoded()).toEqual([
      [0, 300, "auto"],
      [0, 1000, "auto"],
    ]);
  });

  it("that says nothing starts the engine for its filter alone", async () => {
    const file: SpokenFile = { lengthMs: 1_000_000, sentences: [] };
    const r = spokenRig({ [SRC]: file });
    const t = await whole(r, 1000);
    expect(t.voice).toEqual({ found: false, spans: [] });
    expect(t.words).toEqual([]);
    expect(r.decoded()).toEqual([]);
    expect(await peekTranscript(r.ctx(), SRC)).toEqual(t);
  });

  it("with less audio than its length says is whole at the end of its audio, and no engine hears nothing", async () => {
    const file = talk(500);
    const r = spokenRig({ [SRC]: file });
    expect(said(await whole(r, 1500))).toEqual(written(file));
    expect(r.decoded()).toEqual([
      [0, 300, "auto"],
      [289.5, 500, "en"],
    ]);
    expect(r.launches).toHaveLength(4); // the filter and the decode of each
    expect(said((await peekTranscript(r.ctx(), SRC))!)).toEqual(written(file));
  });

  it("that can only be read from its start is heard in one run", async () => {
    const file: SpokenFile = { ...LONG, onlyFromStart: true };
    const r = spokenRig({ [SRC]: file });
    expect(said(await whole(r, 1000))).toEqual(written(file));
    expect(r.decoded()).toEqual([
      [0, 300, "auto"],
      [0, 1000, "auto"],
    ]);
  });

  it("keeps a word said in the last moment, after a stretch that ended in a pause just short of it", async () => {
    const says = (text: string, from: number, to: number): Sentence => ({
      language: "en",
      words: [{ text, from, to }],
    });
    const file: SpokenFile = {
      lengthMs: 300_400,
      sentences: [says("first", 1000, 1550), says("yes", 300_030, 300_365)],
    };
    const r = spokenRig({ [SRC]: file });
    await stretch(r, 0, 300);
    const look =
      (await peekTranscript(r.ctx(), SRC, "small", undefined, { length: 300.4 })) ??
      (await whole(r, 300.4));
    expect(said(look)).toEqual(written(file));
  });
});

describe("a stretch of a file of an hour", () => {
  const HOUR = talk(3600);

  it("inside one that was heard starts no engine where its language is its own: a clip cut at its end", async () => {
    const r = spokenRig({ [SRC]: HOUR });
    await stretch(r, 1800, 1980);
    expect(r.decoded()).toEqual([[1800, 1980, "auto"]]);
    for (const [from, to] of [
      [1800, 1900],
      [1800, 1850],
    ])
      expect(said(await stretch(r, from, to), from, to)).toEqual(written(HOUR, from, to));
    expect(r.decoded()).toHaveLength(1);
    // Cut at its start, its first speech may be in another language: it is heard itself.
    expect(said(await stretch(r, 1820, 1980), 1820, 1980)).toEqual(written(HOUR, 1820, 1980));
    expect(r.decoded().slice(1)).toEqual([[1820, 1980, "auto"]]);
    // A request that names the language is answered from anywhere inside.
    const named = await runWhisper(r.ctx(), SRC, "small", "en", { start: 1850.5, end: 1853.25 });
    expect(said(named, 1850.5, 1853.25)).toEqual(written(HOUR, 1850.5, 1853.25));
    expect(r.decoded()).toHaveLength(2);
  });

  it("that grew is heard only where it grew", async () => {
    const r = spokenRig({ [SRC]: HOUR });
    await stretch(r, 1800, 1980);
    expect(said(await stretch(r, 1800, 2040), 1800, 2040)).toEqual(written(HOUR, 1800, 2040));
    expect(r.decoded().slice(1)).toEqual([[1969.5, 2040, "en"]]);
    expect(said(await stretch(r, 1750, 1900), 1750, 1900)).toEqual(written(HOUR, 1750, 1900));
    expect(r.decoded().slice(2)).toEqual([[1750, 1809.5, "auto"]]);
    // Two stretches of the file with a gap between them: the gap is heard, and before it the start, which is heard
    // for its own language.
    await stretch(r, 2100, 2200);
    expect(said(await stretch(r, 1760, 2190), 1760, 2190)).toEqual(written(HOUR, 1760, 2190));
    expect(r.decoded().slice(4)).toEqual([
      [1760, 1809.5, "auto"],
      [2029.5, 2109.5, "en"],
    ]);
  });

  it("is not heard again for the whole file", async () => {
    const file = talk(650);
    const r = spokenRig({ [SRC]: file });
    await stretch(r, 60, 240);
    expect(await whole(r, 650)).toEqual(await inOneRun(file));
    expect(r.decoded()).toEqual([
      [60, 240, "auto"],
      [0, 69.5, "auto"],
      [229.5, 650, "en"],
    ]);
  });

  it("heard by a version that had no parts still answers that stretch, but is not stitched to new ones", async () => {
    const r = spokenRig({ [SRC]: LONG });
    __setExportFlag("speech_in_parts", false);
    const before = await stretch(r, 0, 300);
    __setExportFlag("speech_in_parts", true);
    expect(await stretch(r, 0, 300)).toEqual(before);
    expect(await whole(r, 1000)).toEqual(await inOneRun(LONG));
    expect(r.decoded().slice(1)).toEqual(PARTS);
  });

  it("in another language than the file's start is not part of the whole", async () => {
    const file = talk(1000, { language: (atS) => (atS < 500 ? "hi" : "en") });
    const r = spokenRig({ [SRC]: file });
    expect(said(await stretch(r, 600, 700))).toEqual(written(file, 600, 700));
    expect(await whole(r, 1000)).toEqual(await inOneRun(file));
    // The engine was set up for the language heard last, English; Hindi needs more, so its first part is heard once more.
    expect(r.decoded().slice(1)).toEqual([
      [0, 300, "auto"],
      [0, 300, "auto"],
      [289.5, 589.5, "hi"],
      [579.5, 1000, "hi"],
    ]);
  });

  it("too short to tell the language by does not decide it for the file", async () => {
    const file: SpokenFile = { ...LONG, guess: "cy" };
    const r = spokenRig({ [SRC]: file });
    expect((await stretch(r, 0, 20)).language).toBe("cy");
    expect(await whole(r, 1000)).toEqual(await inOneRun(file));
    expect(r.decoded().slice(1)).toEqual(PARTS);
    // The look at the 20 s is answered as it was before the file was heard.
    expect((await stretch(r, 0, 20)).language).toBe("cy");
  });

  it("asked for in a language is heard in it, and answers for the file in that language alone", async () => {
    const file = talk(1000, { language: () => "hi" });
    const r = spokenRig({ [SRC]: file });
    const inHindi = (start: number, end: number) =>
      runWhisper(r.ctx(), SRC, "small", "hi", { start, end });
    await runWhisper(r.ctx(), SRC, "small", "en", { start: 100, end: 200 });
    expect(said(await inHindi(100, 200))).toEqual(written(file, 100, 200));
    // Its language was found out and is the one asked for now.
    await stretch(r, 400, 500);
    expect(said(await inHindi(420, 480), 420, 480)).toEqual(written(file, 420, 480));
    expect(r.decoded()).toEqual([
      [100, 200, "en"],
      [100, 200, "hi"],
      [400, 500, "auto"],
    ]);
  });

  it("whose words have left the cache is heard again", async () => {
    const r = spokenRig({ [SRC]: HOUR });
    await stretch(r, 1800, 1980);
    const words = [...r.kept.keys()].filter((k) => k.includes("|w1800000-1980000"));
    expect(words).toHaveLength(1);
    r.kept.delete(words[0]);
    expect(said(await stretch(r, 1850, 1950), 1850, 1950)).toEqual(written(HOUR, 1850, 1950));
    expect(r.decoded().slice(1)).toEqual([[1850, 1950, "auto"]]);
  });
});

describe("get_transcript", () => {
  /** One audio clip that plays the file from `from` to `to` (seconds), at 30 frames a second. */
  const play = (r: Rig, from: number, to: number): void =>
    void r.texts.set(
      `${DIR}/internals/timeline.json`,
      JSON.stringify({
        canvas: { width: 1920, height: 1080, fps: 30 },
        tracks: [
          {
            id: "a1",
            kind: "audio",
            clips: [
              {
                id: "c1",
                media_ref: SRC,
                source_in: from * 30,
                source_out: to * 30,
                timeline_in: 0,
                timeline_out: (to - from) * 30,
              },
            ],
          },
        ],
      }),
    );
  const wordsOf = async (r: Rig): Promise<unknown> => {
    const reply = (await getTranscriptTool({}, r.ctx())) as {
      clips: Array<{ words: Array<[number, string, number, number]> }>;
    };
    return reply.clips.flatMap((c) => c.words.map(([, word, a, b]) => [word, a / 30, b / 30]));
  };
  /** What the clip says, on the timeline's clock. */
  const heardIn = (file: SpokenFile, from: number, to: number): unknown =>
    (written(file, from, to) as Array<[string, number, number]>).map(([word, a, b]) => [
      word,
      a - from,
      b - from,
    ]);

  it("needs no engine after a trim at its end, and hears only what a longer clip adds", async () => {
    const file = talk(3600);
    const r = spokenRig({ [SRC]: file });
    play(r, 1800, 1980);
    expect(await wordsOf(r)).toEqual(heardIn(file, 1800, 1980));
    expect(r.decoded()).toEqual([[1799, 1981, "auto"]]);
    play(r, 1800, 1950);
    expect(await wordsOf(r)).toEqual(heardIn(file, 1800, 1950));
    expect(r.decoded()).toHaveLength(1);
    play(r, 1800, 2010);
    expect(await wordsOf(r)).toEqual(heardIn(file, 1800, 2010));
    // From the last pause of what was heard: the sentence at 1980 s was cut by its end.
    expect(r.decoded().slice(1)).toEqual([[1979.5, 2011, "en"]]);
    // Cut at its start, its first speech may be in another language: it is heard itself.
    play(r, 1820, 1950);
    expect(await wordsOf(r)).toEqual(heardIn(file, 1820, 1950));
    expect(r.decoded().slice(2)).toEqual([[1819, 1951, "auto"]]);
  });

  it("needs no engine for what the background has heard of the file", async () => {
    const file = talk(3600);
    const r = spokenRig({ [SRC]: file });
    noteAudioLength(SRC, 3600);
    play(r, 1800, 1980);
    await hearNextPart(r.ctx({ background: true }), SRC, undefined, {
      first: [{ start: 1799, end: 1981 }],
      rest: true,
      letIn: false,
    });
    expect(await wordsOf(r)).toEqual(heardIn(file, 1800, 1980));
    expect(r.decoded()).toEqual([[1799, 1981, "auto"]]);
  });

  // Its first 500 s are English, the rest Hindi.
  const SWITCHING = talk(3600, { language: (atS) => (atS < 500 ? "en" : "hi") });

  it("hears a clip cut down to what is said in another language, and keeps one cut at its end", async () => {
    const r = spokenRig({ [SRC]: SWITCHING });
    play(r, 400, 630);
    await wordsOf(r);
    // Cut at its end, it still holds the speech its language was decided from.
    play(r, 400, 480);
    expect(await wordsOf(r)).toEqual(heardIn(SWITCHING, 400, 480));
    expect(r.decoded()).toEqual([[399, 631, "auto"]]);
    play(r, 550, 590);
    expect(await wordsOf(r)).toEqual(heardIn(SWITCHING, 550, 590));
    // Heard by itself, and again with what Hindi needs: it was started with English's setting.
    expect(r.decoded().slice(1)).toEqual([
      [549, 591, "auto"],
      [549, 591, "auto"],
    ]);
  });

  it("does not answer a clip from a part that was told the language of what came before it", async () => {
    const r = spokenRig({ [SRC]: SWITCHING });
    await stretch(r, 200, 1000);
    expect(r.decoded().map(([, , told]) => told)).toEqual(["auto", "en", "en"]);
    play(r, 600, 640);
    expect(await wordsOf(r)).toEqual(heardIn(SWITCHING, 600, 640));
  });

  // A span of the filter's record holds the padding around a voice; at an edge of the file it can be mostly the voice.
  it.each([0.2, 0.1])(
    "hears a clip trimmed %s s into a file past a short cue in another language, as one run does",
    async (start) => {
      const file: SpokenFile = {
        lengthMs: 56_000,
        sentences: [
          { language: "en", words: [{ text: "no", from: 0, to: 233 }] },
          ...talk(56, { language: () => "hi" }).sentences.filter((s) => s.words[0].from >= 40_000),
        ],
      };
      const r = spokenRig({ [SRC]: file });
      await stretch(r, 0, 54);
      expect(await stretch(r, start, 54)).toEqual(await inOneRun(file, { start, end: 54 }));
      expect(r.decoded()).toContainEqual([start, 54, "auto"]);
    },
  );

  it("finds out what a clip says from its own speech, not from the speech heard before it", async () => {
    const both = talk(180, { language: (atS) => (atS < 60 ? "en" : "hi") });
    const file = {
      ...both,
      sentences: both.sentences.filter(
        ({ words }) => words[0].from < 60_000 || words[0].from >= 110_000,
      ),
    };
    const r = spokenRig({ [SRC]: file });
    await stretch(r, 0, 100);
    play(r, 90, 160);
    expect(await wordsOf(r)).toEqual(heardIn(file, 90, 160));
  });
});

describe("words cut by a version whose cuts started on another clock", () => {
  it("are not stitched to new ones, and switching parts off switches back", async () => {
    const { sentences } = talk(650);
    /** A file whose audio starts 2 s late: a cut of it made without parts is 2 s short and has no silence before it. */
    const late: SpokenFile = {
      lengthMs: 650_000,
      sentences: sentences.map((s) => ({
        ...s,
        words: s.words.map((w) => ({ ...w, from: w.from + 2000, to: w.to + 2000 })),
      })),
    };
    __setExportFlag("speech_in_parts", false);
    const released = spokenRig({ [SRC]: { lengthMs: 298_000, sentences } });
    await stretch(released, 0, 300);
    __setExportFlag("speech_in_parts", true);
    const r = spokenRig({ [SRC]: late });
    for (const [key, value] of released.kept) r.kept.set(key, value);
    const at = (t: ParsedTranscript): number[] =>
      t.words.filter((w) => w.word === "s28w7").map((w) => w.start_seconds);
    expect(at(await whole(r, 650))).toEqual([289]);
    __setExportFlag("speech_in_parts", false);
    expect(at(await whole(r, 650))).toEqual([289]);
  });
});

describe("a clip's own transcript, beside what parts hear", () => {
  /** Its first 290 s are English, the rest Hindi. The second part of the whole file is CLIP's window, told English. */
  const BOTH = talk(1000, { language: (atS) => (atS < 290 ? "en" : "hi") });
  const CLIP = { start: 289.5, end: 589.5 };
  const peek = (r: Rig): Promise<ParsedTranscript | null> =>
    peekTranscript(r.ctx(), SRC, "small", undefined, CLIP);

  it("is not replaced when the whole file is heard, and is back when parts are switched off", async () => {
    const r = spokenRig({ [SRC]: BOTH });
    __setExportFlag("speech_in_parts", false);
    const own = await stretch(r, CLIP.start, CLIP.end);
    expect(own.language).toBe("hi");
    __setExportFlag("speech_in_parts", true);
    await whole(r, 1000);
    expect(await peek(r)).toEqual(own);
    await refreshExportFlags({
      force: true,
      signedIn: async () => true,
      fetcher: async () => Response.json({ v: 1, flags: { speech_in_parts: false } }),
    });
    __resetExportFlags({ keepStorage: true });
    expect(exportFlag("speech_in_parts")).toBe(false);
    expect(await peek(r)).toEqual(own);
  });

  it("is not replaced by a part when the voice filter stops working under it", async () => {
    const r = spokenRig({ [SRC]: BOTH });
    __setExportFlag("speech_voice_filter", false);
    const own = await stretch(r, CLIP.start, CLIP.end);
    __setExportFlag("speech_voice_filter", true);
    const { runner } = r.ctx();
    let decodes = 0;
    const stops: typeof runner = {
      ...runner,
      run: async (program, args, signal) => {
        const out = await runner.run(program, args, signal);
        if (program !== "ffmpeg" && !args.includes(SPANS_ONLY_FLAG) && ++decodes === 1)
          r.engine.filters = false;
        return out;
      },
    };
    await runWhisper(r.ctx({ runner: stops }), SRC, "small", undefined, { length: 1000 });
    __setExportFlag("speech_voice_filter", false);
    expect(await peek(r)).toEqual(own);
    expect(reportAppError.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringMatching(/^speech_voice_filter_filter_failed/),
    ]);
    reportAppError.mockClear();
  });

  it("is read before the whole file's, also when it was heard while files are heard in parts", async () => {
    const r = spokenRig({ [SRC]: BOTH });
    const own = await stretch(r, CLIP.start, CLIP.end);
    __setExportFlag("speech_in_parts", false);
    expect((await whole(r, 1000)).language).toBe("en");
    __setExportFlag("speech_in_parts", true);
    expect(await peek(r)).toEqual(own);
  });

  it("heard while files are heard in parts is heard again once they are not", async () => {
    const r = spokenRig({ [SRC]: LONG });
    await stretch(r, 60, 240);
    __setExportFlag("speech_in_parts", false);
    expect(
      await peekTranscript(r.ctx(), SRC, "small", undefined, { start: 60, end: 240 }),
    ).toBeNull();
    expect(said(await stretch(r, 60, 240), 60, 240)).toEqual(written(LONG, 60, 240));
    expect(r.decoded()).toHaveLength(2);
  });

  it("is cut from the whole file's extract while there is one, so a file that will not seek still works", async () => {
    const src = "/media/seek.mp4";
    const r = spokenRig({ [src]: talk(120) });
    const { runner } = r.ctx();
    let ready!: () => void;
    let release!: () => void;
    const extracted = new Promise<void>((done) => (ready = done));
    const held = new Promise<void>((done) => (release = done));
    const noSeek: typeof runner = {
      ...runner,
      run: async (program, args, signal) => {
        if (program !== "ffmpeg" && flagValues(args, "-l")[0] === "en") {
          ready();
          await held;
        }
        if (program !== "ffmpeg" || !args.includes("-ss")) return runner.run(program, args, signal);
        const reply =
          flagValues(args, "-i")[0] === src
            ? { code: 1, stdout: "", stderr: "could not seek in source" }
            : await runner.run(program, args, signal);
        release();
        return reply;
      },
    };
    // A run over the whole file in a named language is still using its extract; it cannot answer an auto request.
    const all = runWhisper(r.ctx({ runner: noSeek, background: true }), src, "small", "en");
    try {
      await Promise.race([
        extracted,
        all.then(() => Promise.reject(new Error("never held the whole file's extract"))),
      ]);
      const clip = await runWhisper(r.ctx({ runner: noSeek }), src, "small", undefined, {
        start: 50,
        end: 80,
      });
      expect([clip.words[0]?.word, clip.words[0]?.start_seconds]).toEqual(["s5w0", 50]);
    } finally {
      release();
      await all;
    }
  });

  it.each([
    { parts: false, silent: false },
    { parts: true, silent: false },
    { parts: false, silent: true },
    { parts: true, silent: true },
  ])(
    "is cut from the whole file's extract published while the clip's own path is prepared (parts=$parts, silent seek=$silent)",
    async ({ parts, silent }) => {
      __setExportFlag("speech_in_parts", parts);
      const src = "/media/seek-publish.mp4";
      // A file that will not seek: the seek fails, or (silent) ends well with nothing in it.
      const r = spokenRig({ [src]: { ...talk(120), onlyFromStart: silent } });
      const { runner, store } = r.ctx();
      const gate = () => {
        let open!: () => void;
        const ready = new Promise<void>((done) => (open = done));
        return { open, ready };
      };
      const converting = gate();
      const publish = gate();
      const published = gate();
      const finish = gate();
      let pending = "";
      const rename = store.rename.bind(store);
      store.rename = async (from, to) => {
        await rename(from, to);
        if (from === pending) published.open();
      };
      const noSeek: typeof runner = {
        ...runner,
        run: async (program, args, signal) => {
          if (program === "ffmpeg" && flagValues(args, "-i")[0] === src) {
            if (args.includes("-ss")) {
              if (silent) return runner.run(program, args, signal);
              return { code: 1, stdout: "", stderr: "could not seek in source" };
            }
            pending = args[args.length - 1]!;
            converting.open();
            await publish.ready;
          }
          if (
            program === "whisper-cli" &&
            !args.includes(SPANS_ONLY_FLAG) &&
            flagValues(args, "-l")[0] === "en"
          )
            await finish.ready;
          return runner.run(program, args, signal);
        },
      };
      let wavPaths = 0;
      const clipStore = {
        ...store,
        prepareWork: async (rel: string) => {
          // The second WAV path the clip asks for is its own: the whole file's extract lands before it is answered.
          if (rel.endsWith(".wav") && ++wavPaths === 2) {
            publish.open();
            await published.ready;
          }
          return store.prepareWork(rel);
        },
      };
      const all = runWhisper(r.ctx({ runner: noSeek, background: true }), src, "small", "en");
      try {
        await Promise.race([
          converting.ready,
          all.then(() => Promise.reject(new Error("never extracted the whole file"))),
        ]);
        const window = { start: 50, end: 80 };
        const clip = await transcribeSpan(
          r.ctx({ runner: noSeek, store: clipStore as typeof store }),
          src,
          window,
        );
        finish.open();
        await all;
        const kept = await peekTranscript(r.ctx(), src, "small", undefined, window);
        for (const t of [clip.parsed, kept])
          expect([t?.words[0]?.word, t?.words[0]?.start_seconds]).toEqual(["s5w0", 50]);
      } finally {
        publish.open();
        finish.open();
        await all;
      }
    },
  );

  // Its words are kept by then, and its extract is let go unless someone holds it.
  it.each([1, 2, 3])(
    "is not left without audio when the whole file's run ends while path %i of the clip is prepared",
    async (n) => {
      const src = "/media/seek-done.mp4";
      // A seek into it ends well with nothing in it.
      const r = spokenRig({ [src]: { ...talk(120), onlyFromStart: true } });
      const { runner, store } = r.ctx();
      const gate = () => {
        let open!: () => void;
        const ready = new Promise<void>((done) => (open = done));
        return { open, ready };
      };
      const converting = gate();
      const publish = gate();
      const published = gate();
      const finish = gate();
      let pending = "";
      const rename = store.rename.bind(store);
      store.rename = async (from, to) => {
        await rename(from, to);
        if (from === pending) published.open();
      };
      const whole: typeof runner = {
        ...runner,
        run: async (program, args, signal) => {
          if (program === "ffmpeg" && flagValues(args, "-i")[0] === src) {
            pending = args[args.length - 1]!;
            converting.open();
            await publish.ready;
          }
          if (program === "whisper-cli" && !args.includes(SPANS_ONLY_FLAG)) await finish.ready;
          return runner.run(program, args, signal);
        },
      };
      let wavPaths = 0;
      const clipStore = {
        ...store,
        prepareWork: async (rel: string) => {
          if (rel.endsWith(".wav")) {
            wavPaths++;
            // The extract appears by the second path at the latest, and the run over the file ends at path `n`.
            if (wavPaths === Math.min(n, 2)) {
              publish.open();
              await published.ready;
            }
            if (wavPaths === n) {
              finish.open();
              await all;
            }
          }
          return store.prepareWork(rel);
        },
      };
      const all = runWhisper(r.ctx({ runner: whole, background: true }), src);
      try {
        await Promise.race([
          converting.ready,
          all.then(() => Promise.reject(new Error("never extracted the whole file"))),
        ]);
        const window = { start: 50, end: 80 };
        const clip = await transcribeSpan(r.ctx({ store: clipStore as typeof store }), src, window);
        expect(wavPaths).toBeGreaterThanOrEqual(n);
        const kept = await peekTranscript(r.ctx(), src, "small", undefined, window);
        for (const t of [clip.parsed, kept])
          expect(t?.words.find((w) => w.start_seconds === 60)?.word).toBe("s6w0");
      } finally {
        publish.open();
        finish.open();
        await all;
      }
    },
  );
});

// An mkv with a broken index, say: ffmpeg's seek into it ends well and writes no audio.
describe("a file that can only be read from its start", () => {
  const file: SpokenFile = { ...LONG, onlyFromStart: true };

  it("answers a clip asked while its first part is heard", async () => {
    const r = spokenRig({ [SRC]: file });
    const jobs = new FakeJobs();
    __setJobSupervisor(jobs);
    const finish = r.asJobs(jobs, (l) => !l.filter && l.to === 300);
    noteAudioLength(SRC, 1000);
    const background = hearNextPart(r.ctx({ background: true }), SRC, undefined, ALL);
    await until(() => r.decoded().length === 1);
    const held = jobs.started.at(-1)!;
    try {
      expect(said(await stretch(r, 320, 350), 320, 350)).toEqual(written(file, 320, 350));
    } finally {
      finish(held);
      await background;
    }
  });

  it.each([true, false])(
    "answers a clip asked before the file's own run starts (parts=%s)",
    async (parts) => {
      __setExportFlag("speech_in_parts", parts);
      const r = spokenRig({ [SRC]: file });
      expect(said(await stretch(r, 320, 350), 320, 350)).toEqual(written(file, 320, 350));
      expect(
        said((await peekTranscript(r.ctx(), SRC, "small", undefined, { start: 320, end: 350 }))!),
      ).toEqual(written(file, 320, 350));
    },
  );

  it("is not taken for an engine without the voice filter's patch when asked past the end of its audio", async () => {
    const r = spokenRig({ [SRC]: LONG });
    await expect(stretch(r, 1100, 1130)).rejects.toThrow();
    expect(said(await stretch(r, 100, 130), 100, 130)).toEqual(written(LONG, 100, 130));
    expect(r.launches.filter((l) => l.filter).map((l) => l.from)).toEqual([1000, 100]);
  });
});

describe("a linked file that is replaced while it is heard", () => {
  const older = talk(1000);
  const newer = talk(1000, { language: () => "hi" });
  /** SRC plays `older` until `replace` puts `newer` there. `on` hears of every key the cache is asked for or given. */
  const linked = () => {
    const files: Record<string, SpokenFile> = { [SRC]: older };
    const r = spokenRig(files);
    let revision = 1;
    r.store.fileIdentity = async () => `linked:revision${revision}`;
    const replace = (): void => {
      files[SRC] = newer;
      revision = 2;
    };
    const on = { get: (_key: string): void => {}, put: (_key: string): void => {} };
    const appCache = r.store.appCache;
    r.store.appCache = async () => {
      const cache = await appCache();
      return {
        get: (ns: string, key: string) => (on.get(key), cache.get(ns, key)),
        put: async (ns: string, key: string, value: unknown) => {
          const kept = await cache.put(ns, key, value);
          on.put(key);
          return kept;
        },
      };
    };
    return { r, replace, on };
  };

  it("keeps none of the old file's language for the new one", async () => {
    const { r, replace, on } = linked();
    const stop = new AbortController();
    on.put = (key) => {
      if (key.includes("revision1") && key.includes("|w0-300000")) replace();
      if (key.includes("revision2") && key.includes("|w289500-589500")) stop.abort();
    };
    await expect(
      runWhisper(r.ctx({ signal: stop.signal }), SRC, "small", undefined, { length: 1000 }),
    ).rejects.toThrow("transcription cancelled");
    on.put = () => {};
    const look = await stretch(r, 320, 350);
    expect([look.language, ...said(look, 320, 350)]).toEqual(["hi", ...written(newer, 320, 350)]);
  });

  it("is heard from its start again when replaced between two turns of the background", async () => {
    const { r, replace, on } = linked();
    noteAudioLength(SRC, 1000);
    const turn = () => hearNextPart(r.ctx({ background: true }), SRC, undefined, ALL);
    await turn();
    on.get = (key) => {
      if (key.endsWith("|parts")) replace();
    };
    await turn();
    on.get = () => {};
    // The new file from its start, told nothing: its own language, which a second decode may be for.
    expect(r.decoded().length).toBeGreaterThan(1);
    for (const run of r.decoded().slice(1)) expect(run).toEqual([0, 300, "auto"]);
    while (await turn());
    expect(said(await whole(r, 1000))).toEqual(written(newer));
  });

  it("gives a look that waited for the old file's part the words of the new one", async () => {
    const { r, replace } = linked();
    const { runner } = r.ctx();
    let release!: () => void;
    const gate = new Promise<void>((done) => (release = done));
    let cutting = false;
    const held: typeof runner = {
      ...runner,
      run: async (program, args, signal) => {
        if (program === "ffmpeg" && !cutting) {
          cutting = true;
          await gate;
        }
        return runner.run(program, args, signal);
      },
    };
    const wanted: PartsWanted = { first: [{ start: 100, end: 200 }], rest: false, letIn: false };
    noteAudioLength(SRC, 1000);
    const background = hearNextPart(
      r.ctx({ background: true, runner: held }),
      SRC,
      undefined,
      wanted,
    );
    await until(() => cutting);
    const look = stretch(r, 100, 200);
    await aMoment();
    replace();
    release();
    const t = await look;
    expect([t.language, ...said(t)]).toEqual(["hi", ...written(newer, 100, 200)]);
    await background;
  });
});

describe("a run that does not end", () => {
  /** The engine as jobs; a decode that starts at `from` seconds goes on until the test ends it. */
  const holding = (r: Rig, from: number) => {
    const jobs = new FakeJobs();
    __setJobSupervisor(jobs);
    const finish = r.asJobs(jobs, (l) => !l.filter && l.from === from);
    return { jobs, finish: () => finish(jobs.started.at(-1)!) };
  };

  it("loses only the part that was cancelled, and is shown as the request it is for", async () => {
    const r = spokenRig({ [SRC]: LONG });
    const { jobs } = holding(r, 289.5);
    const run = whole(r, 1000).catch((e: unknown) => e);
    await until(() => r.decoded().length === 2 && useSpeechJobs.getState().jobs.length === 1);
    const [chip] = useSpeechJobs.getState().jobs;
    expect(chip).toMatchObject({
      label: "talk.mp4",
      doneS: 289.5,
      spanS: 1000,
      work: [{ source: SRC, window: null }],
    });
    expect(await transcriptRunning(r.ctx(), SRC)).toBe(true);
    cancelSpeechJob(chip.id);
    expect(isSpeechCancelled(await run)).toBe(true);
    expect(await transcriptRunning(r.ctx(), SRC)).toBe(false);
    expect(jobs.killed).toHaveLength(1);

    r.asJobs(jobs);
    expect(said(await whole(r, 1000))).toEqual(written(LONG));
    expect(r.decoded()).toEqual([PARTS[0], PARTS[1], PARTS[1], PARTS[2]]);
  });

  it("is taken over by the page after a crash, which hears only what is left", async () => {
    // A file of its own: here the dead page's run never ends, and whoever asks for that file again would wait for it.
    const src = "/media/crash.mp4";
    const r = spokenRig({ [src]: LONG });
    const ask = (by: typeof runWhisper) => by(r.ctx(), src, "small", undefined, { length: 1000 });
    const { jobs, finish } = holding(r, 289.5);
    void ask(runWhisper).catch(() => undefined);
    await until(() => r.decoded().length === 2);
    jobs.pageDied();
    vi.resetModules();
    const [page, supervisor] = await Promise.all([
      import("./transcribe"),
      import("./jobSupervisor"),
    ]);
    supervisor.__setJobSupervisor(jobs);
    expect(await page.adoptTranscriptions(r.ctx().store)).toBe(1);
    const again = ask(page.runWhisper);
    finish();
    expect(said(await again)).toEqual(written(LONG));
    expect(r.decoded()).toEqual(PARTS);
  });

  it("is one run for everybody who asks for the file while it goes", async () => {
    const r = spokenRig({ [SRC]: LONG });
    const { finish } = holding(r, 0);
    noteAudioLength(SRC, 1000);
    const background = hearNextPart(r.ctx({ background: true }), SRC, undefined, ALL);
    await until(() => r.decoded().length === 1);
    const looks = [whole(r, 1000), whole(r, 1000)];
    await aMoment();
    finish();
    for (const look of looks) expect(said(await look)).toEqual(written(LONG));
    await background;
    expect(r.decoded()).toEqual(PARTS);
  });
});

describe("the background, one part a turn", () => {
  const rigOf = (file: SpokenFile, seconds = file.lengthMs / 1000) => {
    const r = spokenRig({ [SRC]: file });
    noteAudioLength(SRC, seconds);
    const turn = (wanted: Partial<PartsWanted> = {}) =>
      hearNextPart(r.ctx({ background: true }), SRC, undefined, { ...ALL, ...wanted });
    return { r, turn };
  };
  /** Turns until nothing is left to hear. */
  const toTheEnd = async (turn: () => Promise<unknown>): Promise<void> => {
    for (let turns = 0; (await turn()) !== null;) expect(++turns).toBeLessThan(10);
  };

  it("hears the file from its start, and says what is left", async () => {
    const { r, turn } = rigOf(LONG);
    expect(await turn()).toEqual({ first: false, leftS: 700 });
    expect(r.decoded()).toEqual(PARTS.slice(0, 1));
    expect(await turn()).toEqual({ first: false, leftS: 410.5 });
    expect(r.decoded()).toEqual(PARTS.slice(0, 2));
    expect(await turn()).toBeNull();
    expect(r.decoded()).toEqual(PARTS);
    expect(await peekTranscript(r.ctx(), SRC)).toEqual(await inOneRun(LONG));
    expect(await turn()).toBeNull();
    expect(r.decoded()).toHaveLength(PARTS.length);
  });

  it("hears the stretches that come first before the rest, and the rest around them", async () => {
    const { r, turn } = rigOf(LONG);
    const first = [
      { start: 700, end: 900 },
      { start: 100, end: 160 },
    ];
    expect(await turn({ first })).toEqual({ first: true, leftS: 60 });
    expect(await turn({ first })).toEqual({ first: false, leftS: 740 });
    expect(r.decoded()).toEqual([
      [700, 900, "auto"],
      [100, 160, "auto"],
    ]);
    await toTheEnd(() => turn({ first }));
    expect(await peekTranscript(r.ctx(), SRC)).toEqual(await inOneRun(LONG));
    // The minute at 100 s is too short to start the engine again after; the 200 s at 700 are not.
    expect(r.decoded().slice(2)).toEqual([
      [0, 300, "auto"],
      [289.5, 709.5, "en"],
      [889.5, 1000, "en"],
    ]);
  });

  // Words an earlier version made are on no clock that others share, and words made without the voice filter do not say
  // where it pauses: they answer for their stretch, and join nothing.
  it.each([
    { what: "its first part", at: [0, 300], played: false, off: "speech_in_parts" },
    { what: "what a clip plays of it", at: [700, 800], played: true, off: "speech_in_parts" },
    {
      what: "its first part without the voice filter",
      at: [0, 300],
      played: false,
      off: "speech_voice_filter",
    },
    {
      what: "what a clip plays of it without the voice filter",
      at: [700, 800],
      played: true,
      off: "speech_voice_filter",
    },
  ] as const)(
    "hears all of a file of which an earlier version heard $what",
    async ({ at: [start, end], played, off }) => {
      const { r, turn } = rigOf(LONG);
      __setExportFlag(off, false);
      await stretch(r, start, end);
      __setExportFlag(off, true);
      await toTheEnd(() => turn({ first: played ? [{ start, end }] : [] }));
      expect(await peekTranscript(r.ctx(), SRC)).toEqual(await inOneRun(LONG));
      expect(r.decoded()).toEqual([[start, end, "auto"], ...PARTS]);
    },
  );

  it("hears no part twice when the app closed before the part was put on the list of the file", async () => {
    const { r, turn } = rigOf(LONG);
    await toTheEnd(() => {
      for (const key of [...r.kept.keys()]) if (key.endsWith("|parts")) r.kept.delete(key);
      return turn();
    });
    expect(await peekTranscript(r.ctx(), SRC)).toEqual(await inOneRun(LONG));
    expect(r.decoded()).toEqual(PARTS);
  });

  it("hears a file in one run when the voice filter stops working in the middle of it", async () => {
    const { r, turn } = rigOf(LONG);
    await turn();
    r.engine.filters = false;
    await toTheEnd(turn);
    expect(said((await peekTranscript(r.ctx(), SRC))!)).toEqual(written(LONG));
    expect(r.decoded()).toEqual([PARTS[0], PARTS[1], [0, 1000, "auto"]]);
    expect(reportAppError.mock.calls.map((c) => String(c[0]))).toEqual([
      expect.stringMatching(/^speech_voice_filter_filter_failed/),
    ]);
    reportAppError.mockClear();
  });

  it("hears the stretches alone when the rest is not wanted", async () => {
    const { r, turn } = rigOf(LONG);
    const alone = {
      first: [
        { start: 700, end: 800 },
        { start: 100, end: 160 },
      ],
      rest: false,
    };
    expect(await turn(alone)).toEqual({ first: true, leftS: 60 });
    expect(await turn(alone)).toBeNull();
    expect(await turn(alone)).toBeNull();
    expect(r.decoded()).toEqual([
      [700, 800, "auto"],
      [100, 160, "auto"],
    ]);
    expect(await peekTranscript(r.ctx(), SRC)).toBeNull();
  });

  it("hears a file of one part whole at once, and one whose length is not known", async () => {
    const short = rigOf(talk(400));
    expect(await short.turn({ first: [{ start: 100, end: 160 }] })).toBeNull();
    expect(short.r.decoded()).toEqual([[0, 400, "auto"]]);
    const unknown = rigOf(LONG);
    noteAudioLength(SRC, null);
    expect(await unknown.turn()).toBeNull();
    expect(unknown.r.decoded()).toEqual([[0, 1000, "auto"]]);
  });

  it("hears in one run a file it cannot read a stretch of by itself", async () => {
    const { r, turn } = rigOf({ ...LONG, onlyFromStart: true });
    const first = [{ start: 500, end: 560 }];
    expect(await turn({ first, rest: false })).toBeNull();
    expect(r.decoded()).toEqual([]);
    expect(await turn({ first })).toBeNull();
    expect(r.decoded()).toEqual([[0, 1000, "auto"]]);
    expect(said((await peekTranscript(r.ctx(), SRC))!)).toEqual(written(LONG));
  });

  it("does not begin a file this PC would take too long for, but for a stretch of it, and ends what it began", async () => {
    // A processor that takes 3.7 s for a second of audio: 1000 s are over ten minutes of work.
    pace("cpu", 1130, 20);
    const { r, turn } = rigOf(LONG);
    expect(isSpeechDeferred(await turn().catch((e: unknown) => e))).toBe(true);
    expect(r.launches).toEqual([]);
    const first = [{ start: 100, end: 160 }];
    expect(await turn({ first, rest: false })).toBeNull();
    expect(r.decoded()).toEqual([[100, 160, "auto"]]);
    // A stretch heard is not a file begun.
    expect(isSpeechDeferred(await turn({ first }).catch((e: unknown) => e))).toBe(true);
    expect(await turn({ letIn: true })).toMatchObject({ first: false });
    expect(r.decoded()).toHaveLength(2);
  });

  it("leaves a file alone after a Cancel of its part; a request for it still runs", async () => {
    const { r, turn } = rigOf(LONG);
    const jobs = new FakeJobs();
    __setJobSupervisor(jobs);
    r.asJobs(jobs, (l) => !l.filter);
    const part = turn().catch((e: unknown) => e);
    await until(() => r.decoded().length === 1 && useSpeechJobs.getState().jobs.length === 1);
    cancelSpeechJob(useSpeechJobs.getState().jobs[0].id);
    expect(isSpeechCancelled(await part)).toBe(true);
    r.asJobs(jobs);
    for (const wanted of [{}, { first: [{ start: 700, end: 760 }], rest: false }])
      expect(isSpeechCancelled(await turn(wanted).catch((e: unknown) => e))).toBe(true);
    expect(r.decoded()).toHaveLength(1);
    // What somebody asked for and the background hears for them, a long stretch in parts, is no run of its own.
    const asked = { start: 0, end: 900 };
    const t = await runWhisper(r.ctx({ background: true }), SRC, "small", undefined, asked);
    expect(said(t, 0, 900)).toEqual(written(LONG, 0, 900));
  });
});

describe("where a file cannot be heard in parts", () => {
  const ONE_RUN = [[0, 1000, "auto"]];

  it("with the switch off, everything is as it was: one run a request, and nothing remembered of a stretch", async () => {
    __setExportFlag("speech_in_parts", false);
    const r = spokenRig({ [SRC]: LONG });
    await stretch(r, 60, 240);
    await stretch(r, 100, 200);
    expect(said(await whole(r, 1000))).toEqual(written(LONG));
    noteAudioLength(SRC, 1000);
    expect(await hearNextPart(r.ctx({ background: true }), SRC, undefined, ALL)).toBeNull();
    expect(r.decoded()).toEqual([[60, 240, "auto"], [100, 200, "auto"], ...ONE_RUN]);
    expect([...r.kept.keys()].filter((k) => k.endsWith("|parts"))).toEqual([]);
  });

  it("with the voice filter off nobody knows where it pauses, so it is one run", async () => {
    __setExportFlag("speech_voice_filter", false);
    const r = spokenRig({ [SRC]: LONG });
    expect(said(await whole(r, 1000))).toEqual(written(LONG));
    expect(r.launches.map((l) => [l.from, l.to, l.told])).toEqual(ONE_RUN);
  });

  it("with a cache that keeps nothing it is one run after one part, and the background does not go round in circles", async () => {
    const r = spokenRig({ [SRC]: LONG });
    r.cache.writable = false;
    expect(said(await whole(r, 1000))).toEqual(written(LONG));
    expect(r.decoded()).toEqual([[0, 300, "auto"], ...ONE_RUN]);
    noteAudioLength(SRC, 1000);
    expect(await hearNextPart(r.ctx({ background: true }), SRC, undefined, ALL)).toBeNull();
    expect(r.decoded()).toHaveLength(3);
  });
});

describe("any file, any requests", () => {
  /** A file of about `seconds`, by a seed: sentences of 1 to 14 words, pauses from none to 3 s between them and, now and
   *  then, inside them. */
  function fileOf(seed: number, seconds: number, talkative: boolean): SpokenFile {
    let state = seed >>> 0;
    const below = (n: number): number => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return Math.floor((state / 2 ** 32) * n);
    };
    const language = ["en", "hi", "es"][below(3)];
    const sentences: Sentence[] = [];
    let at = below(4) === 0 ? below(120_000) : below(2000);
    for (let n = 0; at < seconds * 1000; n++) {
      const words = Array.from({ length: 1 + below(14) }, (_, k) => {
        if (k > 0 && below(12) === 0) at += below(1500);
        const from = at;
        at += 150 + below(500);
        return { text: `s${n}w${k}`, from, to: at };
      });
      sentences.push({ language, words });
      at += talkative ? below(300) : below(3000);
    }
    const lengthMs = seconds * 1000;
    return { lengthMs, sentences: sentences.filter((s) => s.words.at(-1)!.to <= lengthMs) };
  }

  /** The words of `list` that are whole between `from` and `to`. A word over an edge comes with the time the edge left it,
   *  as in any run over a window. */
  function between(
    list: readonly unknown[],
    file: SpokenFile,
    from: number,
    to: number,
  ): unknown[] {
    const over = (written(file) as Array<[string, number, number]>)
      .filter(([, a, b]) => (a < from && b > from) || b > to)
      .map(([word]) => word);
    return list.filter((w) => !over.includes((w as [string])[0]));
  }

  it("answers each with the words the file says there, whatever was heard before it", async () => {
    const eighth = (max: number) => fc.integer({ min: 0, max: max * 8 }).map((n) => n / 8);
    await fc.assert(
      fc.asyncProperty(
        fc.record({
          seed: fc.integer(),
          seconds: fc.integer({ min: 200, max: 900 }),
          talkative: fc.boolean(),
          requests: fc.array(fc.record({ at: eighth(800), long: eighth(500), all: fc.boolean() }), {
            minLength: 1,
            maxLength: 4,
          }),
        }),
        async ({ seed, seconds, talkative, requests }) => {
          localStorage.clear();
          pace("gpu");
          const file = fileOf(seed, seconds, talkative);
          const r = spokenRig({ [SRC]: file });
          for (const { at, long, all } of requests) {
            const from = all ? 0 : Math.min(at, seconds - 40);
            const to = all ? seconds : Math.min(seconds, from + 35 + long);
            const t = await (all ? whole(r, seconds) : stretch(r, from, to));
            expect(between(said(t, from, to), file, from, to)).toEqual(
              between(written(file, from, to), file, from, to),
            );
          }
        },
      ),
      { numRuns: 25 },
    );
  }, 60_000);
});
