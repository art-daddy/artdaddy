// The planner of hearing a long file in parts (speechParts.ts, art-daddy/backlog#222).
//
// The properties run it against a made-up file whose sentences, voice and pauses are known: `hear` answers a window of it
// as the engine would (a sentence the window cuts comes back damaged), so what is checked is the transcript a request
// ends up with, never the plan it was made by.
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  cleanPauses,
  isLong,
  joinHeard,
  nextPart,
  partLengthMs,
  partName,
  rangesHeard,
  seamEnd,
  seamStart,
  unheardMs,
  type HeardRange,
  type Part,
} from "./speechParts";
import { complementSpans, normalizeSpans, type Span } from "./speechVoiceFilter";
import type { WhisperCppJson } from "./transcribe";

interface Sentence {
  readonly text: string;
  readonly voice: readonly Span[];
  /** When the engine says it was said: its voice, and some of the silence around it. */
  readonly stamp: Span;
  /** Said in another language than the file's. */
  readonly language?: string;
}
interface World {
  readonly length: number;
  readonly language: string;
  readonly sentences: readonly Sentence[];
}
type Kept = HeardRange & { readonly json: WhisperCppJson };

/** The language a run over [from, to) detects: the one with more of the first 30 s of voice in it, else the first. */
function detected(world: World, from: number, to: number): string {
  const voiced = world.sentences
    .flatMap((s) =>
      s.voice.map(([a, b]) => ({
        ms: Math.min(b, to) - Math.max(a, from),
        language: s.language ?? world.language,
      })),
    )
    .filter(({ ms }) => ms > 0);
  const heard = new Map<string, number>();
  let left = 30_000;
  for (const { ms, language } of voiced) {
    heard.set(language, (heard.get(language) ?? 0) + Math.min(ms, left));
    left -= Math.min(ms, left);
  }
  return [...heard].reduce((most, next) => (next[1] > most[1] ? next : most), ["", -1])[0];
}

/** What a run over [from, to) of `world` keeps. */
function hear(world: World, from: number, to: number | null, told: string | null = null): Kept[] {
  const end = to ?? world.length;
  const clamp = (t: number): number => Math.min(Math.max(t, from), end);
  const heardOf = (s: Sentence): Span[] =>
    s.voice.map(([a, b]): Span => [clamp(a), clamp(b)]).filter(([a, b]) => b > a);
  const spans = normalizeSpans(world.sentences.flatMap(heardOf));
  const heard = world.sentences.filter((s) => heardOf(s).length > 0);
  const sentences = heard.map((s): Span => [clamp(s.stamp[0]), clamp(s.stamp[1])]);
  const language = spans.length ? (told ?? detected(world, from, end)) : null;
  const json: WhisperCppJson = {
    result: { language },
    speech: { filter: "silero", found: spans.length > 0, spans: [...spans] },
    transcription: heard.map((s, i) => {
      const text = s.voice.every(([a, b]) => a >= from && b <= end) ? s.text : `damaged ${s.text}`;
      return {
        text: (s.language ?? world.language) === language ? text : `wrong ${text}`,
        offsets: { from: sentences[i][0], to: sentences[i][1] },
      };
    }),
  };
  const late = spans.length ? spans[0][0] - from : 0;
  return rangesHeard({
    from,
    to,
    language,
    told: told !== null,
    decodedFromMs: late >= 30_000 ? late : 0,
    voice: spans,
    sentences,
  }).map((range) => ({ ...range, ...(told !== null ? { told: true } : {}), json }));
}

/** A request over `world`, heard part by part until it is answered. */
function answer(
  world: World,
  asked: { from: number; to: number | null },
  options: {
    kept?: readonly Kept[];
    partMs?: number;
    length?: number | null;
    detect?: boolean;
  } = {},
): { json: WhisperCppJson; parts: Part[]; kept: readonly Kept[] } {
  const { partMs = 60_000, length = world.length, detect = true } = options;
  let kept = options.kept ?? [];
  const tried = new Set<string>();
  const parts: Part[] = [];
  while (parts.length < 100) {
    const { links, hear: part } = nextPart({ ...asked, kept, length, partMs, tried, detect });
    if (links)
      return {
        json: joinHeard(links.map((l) => ({ json: l.range.json, from: l.from, to: l.to }))),
        parts,
        kept,
      };
    parts.push(part);
    tried.add(partName(part));
    const ranges = hear(world, part.from, part.to, part.told);
    kept = [...kept, ...ranges];
    if (part.asAsked) return { json: ranges[0].json, parts, kept };
  }
  throw new Error("the plan never ends");
}

const said = (json: WhisperCppJson): (string | undefined)[] =>
  (json.transcription ?? []).map((s) => s.text);

/** Sentences one after another: `pause` is the silence the filter reports before one (0: none), `inside` a pause in the
 *  middle of one, `early` how much of the silence before it the engine gives it, `late` how far its end is stamped past
 *  its voice. */
const worlds: fc.Arbitrary<World> = fc
  .record({
    sentences: fc.array(
      fc.record({
        pause: fc.oneof(
          { weight: 3, arbitrary: fc.integer({ min: 1, max: 6000 }) },
          { weight: 2, arbitrary: fc.constant(0) },
          { weight: 1, arbitrary: fc.integer({ min: 20_000, max: 50_000 }) },
        ),
        voice: fc.integer({ min: 300, max: 12_000 }),
        inside: fc.oneof(
          { weight: 4, arbitrary: fc.constant(0) },
          { weight: 1, arbitrary: fc.integer({ min: 1, max: 3000 }) },
        ),
        early: fc.constantFrom(0, 0.5, 1),
        late: fc.integer({ min: 0, max: 240 }),
      }),
      { minLength: 1, maxLength: 60 },
    ),
    after: fc.integer({ min: 0, max: 5000 }),
  })
  .map(({ sentences, after }) => {
    let at = 0;
    const made = sentences.map(({ pause, voice, inside, early, late }, i): Sentence => {
      const start = at + pause;
      const spans: Span[] = [[start, start + voice]];
      if (inside) spans.push([start + voice + inside, start + voice + inside + voice]);
      at = spans[spans.length - 1][1];
      return {
        text: `s${i}`,
        voice: spans,
        stamp: [Math.round(start - early * pause), at + late],
      };
    });
    return { length: at + after, language: "en", sentences: made };
  });

const share = fc.double({ min: 0, max: 1, noNaN: true });
/** Windows heard before, as shares of the file. */
const windows = fc.array(fc.tuple(share, share), { maxLength: 4 });
const inside = (world: World, [a, b]: readonly [number, number]): Span => {
  const from = Math.floor(Math.min(a, b) * (world.length - 1));
  return [from, Math.max(from + 1, Math.ceil(Math.max(a, b) * world.length))];
};
const keptFrom = (world: World, before: readonly (readonly [number, number])[]): Kept[] =>
  before.flatMap((w) => hear(world, ...inside(world, w)));

describe("a file heard in parts", () => {
  it("says what the file says, each sentence once and whole, whatever was heard before", () => {
    fc.assert(
      fc.property(worlds, windows, (world, before) => {
        const { json } = answer(world, { from: 0, to: null }, { kept: keptFrom(world, before) });
        expect(said(json)).toEqual(world.sentences.map((s) => s.text));
        expect(json.speech?.spans).toEqual(normalizeSpans(world.sentences.flatMap((s) => s.voice)));
      }),
      { numRuns: 500 },
    );
  });

  it("gives a stretch every sentence that lies in it, once and whole", () => {
    fc.assert(
      fc.property(worlds, windows, fc.tuple(share, share), (world, before, stretch) => {
        const [from, to] = inside(world, stretch);
        const { json } = answer(world, { from, to }, { kept: keptFrom(world, before) });
        const whole = world.sentences.filter((s) =>
          s.voice.every(([a, b]) => a >= from && b <= to),
        );
        const names = new Set(whole.flatMap((s) => [s.text, `damaged ${s.text}`]));
        expect(said(json).filter((t) => names.has(t ?? ""))).toEqual(whole.map((s) => s.text));
      }),
      { numRuns: 500 },
    );
  });

  it("starts no engine for a stretch inside one that was heard", () => {
    fc.assert(
      fc.property(worlds, fc.tuple(share, share), share, share, (world, outer, x, y) => {
        const [from, to] = inside(world, outer);
        const kept = hear(world, from, to);
        const a = from + Math.floor(Math.min(x, y) * (to - from));
        const b = Math.max(a + 1, from + Math.floor(Math.max(x, y) * (to - from)));
        // Naming its language: one that names none must hear a stretch that starts past what decided the language.
        expect(answer(world, { from: a, to: b }, { kept, detect: false }).parts).toEqual([]);
      }),
    );
  });

  it("answers a request that names no language in the one its own speech decides, whatever was heard before", () => {
    const bilingual = fc
      .record({ world: worlds, at: share, first: fc.constantFrom("en", "hi") })
      .map(({ world, at, first }): World => {
        const turn = Math.floor(at * world.sentences.length);
        const then = first === "en" ? "hi" : "en";
        return {
          ...world,
          sentences: world.sentences.map((s, i) => ({ ...s, language: i < turn ? first : then })),
        };
      });
    /** From the start of a sentence to the end of one, so that none is cut. */
    const whole = (world: World, [a, b]: readonly [number, number]): [number, number] => {
      const last = world.sentences.length - 1;
      const [i, j] = [Math.round(a * last), Math.round(b * last)].sort((x, y) => x - y);
      return [world.sentences[i].voice[0][0], world.sentences[j].voice.at(-1)![1]];
    };
    const before = fc.array(fc.tuple(fc.tuple(share, share), fc.constantFrom(null, "en", "hi")), {
      maxLength: 4,
    });
    fc.assert(
      fc.property(bilingual, before, fc.tuple(share, share), (world, heard, stretch) => {
        const kept = heard.flatMap(([w, told]) => hear(world, ...whole(world, w), told));
        const [from, to] = whole(world, stretch);
        const { json } = answer(world, { from, to }, { kept });
        const language = detected(world, from, to);
        const inside = world.sentences.filter((s) =>
          s.voice.every(([a, b]) => a >= from && b <= to),
        );
        const names = new Set(
          inside.flatMap(({ text }) => [
            text,
            `wrong ${text}`,
            `damaged ${text}`,
            `wrong damaged ${text}`,
          ]),
        );
        expect(said(json).filter((t) => names.has(t ?? ""))).toEqual(
          inside.map((s) => (s.language === language ? s.text : `wrong ${s.text}`)),
        );
      }),
      { numRuns: 1000 },
    );
  });

  it("hears at most a quarter of a part a second time", () => {
    fc.assert(
      fc.property(worlds, (world) => {
        const { parts } = answer(world, { from: 0, to: null });
        for (const [i, part] of parts.entries()) {
          const before = parts[i - 1];
          if (!before || before.to === null || part.to === null) continue;
          const again = before.to - part.from;
          // Told no language: the part before held under 30 s of voice, and a guess is made from 30 s of it.
          if (part.told === null) expect(again).toBeLessThanOrEqual(30_500);
          else expect(4 * again).toBeLessThanOrEqual(part.to - part.from + 125);
        }
      }),
    );
  });

  it("keeps a sentence whole that pauses where a part ends, or where a stretch heard before starts", () => {
    const sentence = (text: string, ...voice: Span[]): Sentence => ({
      text,
      voice,
      stamp: [voice[0][0], voice[voice.length - 1][1]],
    });
    const world: World = {
      length: 100_000,
      language: "en",
      sentences: [
        sentence("a", [1000, 20_000]),
        sentence("b", [45_000, 57_500], [60_000, 72_000]),
        sentence("c", [80_000, 95_000]),
      ],
    };
    for (const kept of [[], hear(world, 57_500, 90_000)])
      expect(said(answer(world, { from: 0, to: null }, { kept }).json)).toEqual(["a", "b", "c"]);
  });

  it("does not trust a length that is wrong", () => {
    fc.assert(
      fc.property(worlds, fc.constantFrom(0.3, 0.9, 1.1, 4), (world, wrong) => {
        const { json } = answer(
          world,
          { from: 0, to: null },
          { length: Math.round(world.length * wrong) },
        );
        expect(said(json)).toEqual(world.sentences.map((s) => s.text));
      }),
    );
  });
});

/** A file that speaks from `from` to `to` with a pause of a second (in the filter's record) every ten seconds. */
function talk(from: number, to: number, language = "en", length = to): World {
  const sentences: Sentence[] = [];
  for (let at = from; at + 9000 <= to; at += 10_000)
    sentences.push({
      text: `at ${at / 1000}`,
      voice: [[at, at + 9000]],
      stamp: [at, at + 9000],
    });
  return { length, language, sentences };
}
const minutes = (n: number): number => n * 60_000;

describe("which part is heard next", () => {
  const plan = (
    kept: readonly HeardRange[],
    from: number,
    to: number | null,
    length: number | null = minutes(60),
    tried: readonly string[] = [],
    detect = true,
  ) => nextPart({ kept, from, to, length, partMs: minutes(5), tried: new Set(tried), detect });
  const stretch = (
    from: number,
    to: number | null,
    language: string | null,
    ...pauses: Span[]
  ): HeardRange => ({
    from,
    to,
    language,
    joins: true,
    pauses,
    // Voice wherever it does not pause.
    voice: language === null ? [] : complementSpans(pauses, [from, to ?? from + 3_600_000]),
  });

  it("hears a request as it was asked when it is short or nothing is known of the file", () => {
    const asAsked = { told: null, asAsked: true };
    expect(plan([], 10_000, 40_000).hear).toEqual({ from: 10_000, to: 40_000, ...asAsked });
    expect(plan([], 0, null, minutes(7)).hear).toEqual({ from: 0, to: null, ...asAsked });
    expect(plan([], 0, null, null).hear).toEqual({ from: 0, to: null, ...asAsked });
  });

  it("hears only the new end of a clip that was made longer, in the language of the rest", () => {
    const kept = hear(talk(0, minutes(60), "hi"), 60_000, 151_000);
    // The last pause of what is kept is from 149 s to 150 s; the part starts a quarter of a second before its end.
    expect(plan(kept, 60_000, 181_000).hear).toEqual({
      from: 149_750,
      to: 181_000,
      told: "hi",
      asAsked: false,
    });
  });

  it("stops at a stretch kept further on that is worth it, and goes on after it", () => {
    const world = talk(0, minutes(60));
    const kept = hear(world, 200_000, 320_000);
    const first = plan(kept, 0, null).hear;
    expect(first).toEqual({ from: 0, to: 209_250, told: null, asAsked: false });
    const second = plan([...kept, ...hear(world, 0, 209_250)], 0, null).hear;
    expect(second).toEqual({ from: 309_750, to: 609_750, told: "en", asAsked: false });
  });

  it("does not stop for a few seconds kept further on, but does for the end of the request", () => {
    const kept = hear(talk(0, minutes(60)), 100_000, 140_000);
    expect(plan(kept, 0, minutes(3)).hear).toMatchObject({ from: 0, to: minutes(3) });
    expect(plan(kept, 0, 140_000).hear).toMatchObject({ from: 0, to: 109_250 });
  });

  it("does not let a look at a few seconds decide the language of the file", () => {
    const look = hear(talk(0, minutes(60), "cy"), 0, 5000);
    expect(plan(look, 1000, 4000, minutes(60), [], false).links).toHaveLength(1);
    // One that names no language hears the words for itself: the look heard speech before them.
    expect(plan(look, 1000, 4000).hear).toEqual({
      from: 1000,
      to: 4000,
      told: null,
      asAsked: true,
    });
    expect(plan(look, 0, null).hear).toMatchObject({ from: 0, to: minutes(5), told: null });
    // Nor one further on; one that runs to the end of the file could listen to no more.
    const midway = hear(talk(0, minutes(60), "cy"), minutes(20), minutes(20) + 5000);
    expect(midway.map((r) => r.joins)).toEqual([false]);
    const ending = hear(talk(0, minutes(60), "cy"), minutes(60) - 5000, null);
    expect(ending.map((r) => r.joins)).toEqual([true]);
    // Where a look and a long run both hold a request, the long run answers it.
    const long = hear(talk(0, minutes(60), "hi"), 0, minutes(2));
    for (const kept of [
      [...look, ...long],
      [...long, ...look],
    ])
      expect(plan(kept, 1000, 4000, minutes(60), [], false).links?.[0].range.language).toBe("hi");
  });

  it("takes no language from a stretch that heard any voice outside the request, however little", () => {
    const heard = (...voice: Span[]): HeardRange => ({
      from: 0,
      to: 54_000,
      language: "en",
      joins: true,
      pauses: [],
      voice,
    });
    expect(plan([heard([200, 20_000])], 200, 53_800).links).toHaveLength(1);
    // 200 ms of a span that begins the file may all be voice, and so may one the stretch's end cut.
    expect(plan([heard([0, 440], [1000, 20_000])], 200, 53_800).links).toBeNull();
    expect(plan([heard([1000, 20_000], [53_900, 54_000])], 200, 53_800).links).toBeNull();
  });

  it("adds words told a language only once 30 s of the request's own voice have decided it", () => {
    // 9 s of English from 20 s, then Hindi from 45 s on.
    const world: World = {
      length: minutes(5),
      language: "hi",
      sentences: [
        { text: "a", voice: [[20_000, 29_000]], stamp: [20_000, 29_000], language: "en" },
        ...talk(45_000, minutes(5)).sentences,
      ],
    };
    // A short stretch that heard as much English as Hindi, and a later one told English.
    const kept = [...hear(world, 20_000, 54_000), ...hear(world, 35_000, null, "en")];
    expect(plan(kept, 20_000, 200_000).links).toBeNull();
  });

  it("joins nothing in another language", () => {
    const kept = [
      ...hear(talk(0, minutes(60), "en"), 0, minutes(5)),
      ...hear(talk(0, minutes(60), "hi"), minutes(4), minutes(9)),
    ];
    expect(plan(kept, 0, minutes(9)).links).toBeNull();
    expect(plan(kept, 0, minutes(9)).hear).toMatchObject({ from: 289_750, told: "en" });
  });

  it("listens to the first 30 s of the voice when a part held little of it", () => {
    const world = talk(280_000, minutes(60));
    const kept = hear(world, 0, minutes(5));
    expect(plan(kept, 0, null).hear).toMatchObject({ from: 279_750, told: null });
    const { json, parts } = answer(world, { from: 0, to: null }, { partMs: minutes(5) });
    expect(said(json)).toEqual(world.sentences.map((s) => s.text));
    expect(parts.every((p) => !p.asAsked)).toBe(true);
  });

  it("does not go round in circles over a file that never pauses", () => {
    const world: World = {
      length: minutes(60),
      language: "en",
      sentences: [{ text: "la", voice: [[0, minutes(60)]], stamp: [0, minutes(60)] }],
    };
    const { json, parts } = answer(world, { from: 0, to: null }, { partMs: minutes(5) });
    expect(said(json)).toEqual(["la"]);
    expect(parts.map((p) => p.to)).toEqual([minutes(5), null]);
  });

  it("does not hear a part only to meet a stretch it is led into already", () => {
    // From a real recording: the first part leads into what was looked at before, which goes on with no pause after.
    const kept = [
      stretch(0, 386_250, "en", [378_000, 378_500]),
      stretch(380_000, 460_000, "en", [386_000, 386_400]),
    ];
    expect(plan(kept, 0, null, minutes(10)).hear).toEqual({
      from: 378_250,
      to: null,
      told: "en",
      asAsked: false,
    });
  });

  it("takes over only where both stretches pause, never just because they overlap or touch", () => {
    const apart = [
      stretch(0, 100_000, "en", [50_000, 51_000]),
      stretch(80_000, 200_000, "en", [90_000, 91_000]),
    ];
    expect(plan(apart, 0, 200_000)).toEqual({
      links: null,
      hear: { from: 50_750, to: 90_250, told: "en", asAsked: false },
    });
    const touching = [stretch(0, 100_000, "en"), stretch(100_000, 200_000, "en")];
    expect(plan(touching, 0, 200_000).links).toBeNull();
  });

  it("joins silence to any language, and holds to the first one after it", () => {
    const speech = stretch(0, 60_000, "hi", [57_000, 58_000]);
    const silent = stretch(55_000, 120_000, null, [55_000, 120_000]);
    expect(plan([speech, silent], 0, 120_000).links).toHaveLength(2);
    const kept = [
      stretch(0, 60_000, null, [0, 60_000]),
      stretch(55_000, 120_000, "hi", [57_000, 58_000], [117_000, 118_000]),
      stretch(115_000, 200_000, "en", [117_000, 118_000]),
    ];
    expect(plan(kept, 0, 200_000).hear).toMatchObject({ from: 117_750, told: "hi" });
  });

  it("hears as asked a request that goes only a little past kept silence", () => {
    const silent = [stretch(0, 40_000, null, [0, 40_000])];
    expect(plan(silent, 0, 60_000).hear).toEqual({
      from: 0,
      to: 60_000,
      told: null,
      asAsked: true,
    });
    expect(plan(silent, 0, 80_000).hear).toMatchObject({ from: 39_750, asAsked: false });
  });

  it("does not reach past its part, or past its request, to meet a stretch further on", () => {
    const later = hear(talk(0, minutes(60)), minutes(20), minutes(25));
    expect(plan(later, 0, null).hear).toMatchObject({ from: 0, to: minutes(5) });
    const near = hear(talk(0, minutes(60)), 200_000, 320_000);
    expect(plan(near, 0, 100_000).hear).toMatchObject({ from: 0, to: 100_000 });
  });

  it("hears the last moment of a request, after silence too: the silence before it says nothing about it", () => {
    const kept = hear(talk(0, 40_000, "en", minutes(60)), 0, 45_000);
    expect(plan(kept, 0, 45_400).hear).toEqual({
      from: 44_750,
      to: 45_400,
      told: "en",
      asAsked: false,
    });
    expect(plan(kept, 0, 46_000).links).toBeNull();
    expect(plan(hear(talk(0, minutes(60)), 0, 45_000), 0, 45_400).links).toBeNull();
  });

  it("tells a part no language but one that 30 s of the request's own voice was heard in", () => {
    const early = [stretch(0, 100_000, "en", [60_000, 100_000])];
    expect(plan(early, 70_000, 200_000).hear).toEqual({
      from: 99_750,
      to: 200_000,
      told: null,
      asAsked: false,
    });
    const little = [stretch(0, 60_000, "en", [0, 58_000], [59_000, 60_000])];
    expect(plan(little, 58_000, 120_000).hear).toEqual({
      from: 59_750,
      to: 120_000,
      told: null,
      asAsked: false,
    });
  });

  it("counts what is still to hear once, and only inside what is asked for", () => {
    const at = (from: number, to: number | null): HeardRange => ({
      from,
      to,
      language: "en",
      joins: true,
      pauses: [],
      voice: [],
    });
    const kept = [at(10, 20), at(15, 30), at(90, null), at(200, null), at(0, 5)];
    expect(unheardMs(kept, 3, 100)).toBe(5 + 60);
    expect(unheardMs(kept, 95, 100)).toBe(0);
    expect(unheardMs([], 3, 100)).toBe(97);
  });
});

describe("where a stretch may be joined", () => {
  it("is a pause of the filter that no sentence says something on both sides of", () => {
    const voice: Span[] = [
      [1000, 5000],
      [6000, 9000],
      [9100, 12_000],
      [13_000, 20_000],
    ];
    const sentences: Span[] = [
      [1000, 5000],
      [6000, 9100],
      [9100, 13_200], // stamped 0.2 s into the voice after the pause: says nothing there
      [13_200, 20_000],
    ];
    // Not from 9 s to 9.1 s: too short to hold a seam. Nor at the edges, where a second may be a pause inside a sentence.
    expect(cleanPauses(voice, sentences, 0, 21_000)).toEqual([
      [5000, 6000],
      [12_000, 13_000],
    ]);
    const across: Span[] = [[1000, 9000]];
    expect(cleanPauses(voice, across, 0, 21_000)).not.toContainEqual([5000, 6000]);
  });

  it("is not next to an edge that may have cut a sentence", () => {
    // It starts with the last quarter of a second of one sentence, and ends with the first quarter of another's second half.
    const voice: Span[] = [
      [1000, 1250],
      [2000, 5000],
      [6000, 9000],
      [10_000, 10_250],
    ];
    const sentences: Span[] = [
      [1000, 1250],
      [2000, 5000],
      [6000, 10_250],
    ];
    expect(cleanPauses(voice, sentences, 1000, 10_250)).toEqual([[5000, 6000]]);
  });

  it("runs into an edge only when it is longer than a pause inside a sentence", () => {
    const voice: Span[] = [[13_000, 20_000]];
    expect(cleanPauses(voice, voice, 10_000, 23_000)).toEqual([]);
    expect(cleanPauses(voice, voice, 9999, 23_001)).toEqual([
      [9999, 13_000],
      [20_000, 23_001],
    ]);
  });

  it("says nothing about the silence at the end of the file", () => {
    expect(cleanPauses([[1000, 5000]], [[1000, 5000]], 1000, null)).toEqual([]);
    expect(cleanPauses([], [], 1000, null)).toEqual([]);
    expect(cleanPauses([], [], 1000, 9000)).toEqual([[1000, 9000]]);
    const spoken: Span[] = [
      [1000, 5000],
      [6000, 9000],
      [10_000, 14_000],
    ];
    expect(cleanPauses(spoken, [], 1000, null)).toEqual([
      [5000, 6000],
      [9000, 10_000],
    ]);
  });

  it("puts every seam inside its pause, on a whole number of eighths of a second", () => {
    fc.assert(
      fc.property(fc.nat(10_000_000), fc.integer({ min: 125, max: 100_000 }), (a, long) => {
        for (const seam of [seamStart([a, a + long]), seamEnd([a, a + long])]) {
          expect(seam).toBeGreaterThanOrEqual(a);
          expect(seam).toBeLessThanOrEqual(a + long);
          expect(Math.floor((seam / 1000) * 1000)).toBe(seam);
          expect(Math.ceil((seam / 1000) * 1000)).toBe(seam);
          expect(Number((seam / 1000).toFixed(3)) * 1000).toBe(seam);
        }
      }),
    );
  });
});

describe("the transcripts of the pieces as one", () => {
  it("cuts a sentence stamped over a seam, with its words, and keeps it once", () => {
    const first: WhisperCppJson = {
      result: { language: null },
      speech: { filter: "silero", found: true, spans: [[1000, 5000]] },
      transcription: [
        {
          text: "one",
          offsets: { from: 1000, to: 6500 },
          tokens: [{ text: " one", offsets: { from: 1000, to: 6500 } }],
        },
      ],
    };
    const second: WhisperCppJson = {
      result: { language: "en" },
      speech: { filter: "silero", found: true, spans: [[7000, 9000]] },
      transcription: [
        { text: "two", offsets: { from: 5750, to: 9000 }, tokens: [{ text: " two" }] },
      ],
    };
    const joined = joinHeard([
      { json: first, from: null, to: 6000 },
      { json: second, from: 6000, to: null },
    ]);
    expect(joined.transcription).toEqual([
      {
        text: "one",
        offsets: { from: 1000, to: 6000 },
        tokens: [{ text: " one", offsets: { from: 1000, to: 6000 } }],
      },
      { text: "two", offsets: { from: 6000, to: 9000 }, tokens: [{ text: " two" }] },
    ]);
    expect(first.transcription?.[0].offsets?.to).toBe(6500);
  });

  it("gives a sentence at a seam to one side: where most of its voice is, else where its middle is", () => {
    const sentences: [string, number, number][] = [
      ["early", 8000, 10_800],
      ["hush", 9600, 9900],
      ["hm", 10_100, 10_400],
      ["late", 9800, 12_000],
    ];
    const spans: Span[] = [
      [8000, 9500],
      [10_500, 12_000],
    ];
    const heard: WhisperCppJson = {
      result: { language: "en" },
      speech: { filter: "silero", found: true, spans },
      transcription: sentences.map(([text, from, to]) => ({ text, offsets: { from, to } })),
    };
    const joined = joinHeard([
      { json: heard, from: null, to: 10_000 },
      { json: heard, from: 10_000, to: null },
    ]);
    expect(joined.transcription).toEqual([
      { text: "early", offsets: { from: 8000, to: 10_000 } },
      { text: "hush", offsets: { from: 9600, to: 9900 } },
      { text: "hm", offsets: { from: 10_100, to: 10_400 } },
      { text: "late", offsets: { from: 10_000, to: 12_000 } },
    ]);
    expect(joined.speech).toEqual({ filter: "silero", found: true, spans });
  });

  it("is in the language of the voice in it, not of a voice that another piece says", () => {
    const heard = (language: string, ...spans: Span[]): WhisperCppJson => ({
      result: { language },
      speech: { filter: "silero", found: true, spans },
      transcription: [],
    });
    const joined = joinHeard([
      { json: heard("en", [7000, 8000]), from: null, to: 6000 },
      { json: heard("hi", [6500, 9000]), from: 6000, to: null },
    ]);
    expect(joined.result?.language).toBe("hi");
    // Of the voice inside what was asked for, when there is some.
    const pieces = [
      { json: heard("en", [1000, 2000]), from: null, to: 6000 },
      { json: heard("hi", [7000, 8000]), from: 6000, to: null },
    ];
    expect(joinHeard(pieces).result?.language).toBe("en");
    expect(joinHeard(pieces, { from: 5000, to: null }).result?.language).toBe("hi");
    expect(joinHeard(pieces, { from: 3000, to: 4000 }).result?.language).toBe("en");
  });

  it("has no voice and no language when none of its pieces has", () => {
    const quiet = hear({ length: 9000, language: "en", sentences: [] }, 0, null)[0].json;
    expect(
      joinHeard([
        { json: quiet, from: null, to: 5000 },
        { json: quiet, from: 5000, to: null },
      ]),
    ).toEqual({
      result: { language: null },
      speech: { filter: "silero", found: false, spans: [] },
      transcription: [],
    });
  });
});

describe("how long a part is", () => {
  it("is long enough for a start of the engine to be cheap, and keeps short files whole", () => {
    const paces = fc.record({
      startupS: fc.double({ min: 0.5, max: 60, noNaN: true }),
      rate: fc.double({ min: 0.01, max: 10, noNaN: true }),
    });
    fc.assert(
      fc.property(paces, (pace) => {
        const part = partLengthMs(pace);
        expect(part).toBeGreaterThanOrEqual(minutes(5));
        expect(part).toBeLessThanOrEqual(minutes(15));
        if (part < minutes(15))
          expect(pace.startupS).toBeLessThanOrEqual(((part / 1000) * pace.rate) / 25 + 1e-6);
        // No longer than that asks: a shorter part is what brings the first words sooner.
        if (part > minutes(5))
          expect(pace.startupS).toBeGreaterThan(
            (((part - minutes(5)) / 1000) * pace.rate) / 25 - 1e-6,
          );
        expect(isLong(part, part)).toBe(false);
        expect(isLong(2 * part, part)).toBe(true);
      }),
    );
  });
});
