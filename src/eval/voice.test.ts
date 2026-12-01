// The voice the speech stand-ins hear (voice.ts): the rules the app's voice filter keeps, held over any words a case
// could say. A stand-in that broke one would tell the agent there is no speech where a word is said, or hide a silence
// the app reports. The no-speech stretches are the app's own arithmetic on that voice (speechVoiceFilter.ts).
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  NO_SPEECH_MIN_S,
  noSpeechStretches,
  VOICE_FILTER_SETTINGS,
  type Span,
} from "../tools/speechVoiceFilter";
import { heardVoice, voiceHeardOf, type SpokenRows } from "./voice";

const PAD = VOICE_FILTER_SETTINGS.padMs / 1000;
const PAUSE = VOICE_FILTER_SETTINGS.minSilenceMs / 1000;
const EPS = 1e-9;

/** Spoken rows inside a file of `duration` seconds, in any order, overlapping or not. */
const rowsIn = (duration: number) =>
  fc.array(
    fc
      .tuple(
        fc.double({ min: 0, max: duration, noNaN: true }),
        fc.double({ min: 0.05, max: 6, noNaN: true }),
      )
      .map(([s, len]): [string, number, number] => ["word", s, Math.min(duration, s + len)]),
    { maxLength: 12 },
  );
const file = fc
  .double({ min: 1, max: 120, noNaN: true })
  .chain((duration) => fc.tuple(fc.constant(duration), rowsIn(duration)));

const covered = (spans: readonly Span[], a: number, b: number): boolean =>
  spans.some(([x, y]) => x <= a + EPS && b <= y + EPS);
const overlaps = (spans: readonly Span[], a: number, b: number): boolean =>
  spans.some(([x, y]) => x < b - EPS && a < y - EPS);
const sortedApart = (spans: readonly Span[]): boolean =>
  spans.every(([a, b], i) => b > a && (i === 0 || a > spans[i - 1][1]));

describe("the voice the stand-ins hear", () => {
  it("covers every spoken row, inside the file", () => {
    fc.assert(
      fc.property(file, ([duration, rows]) => {
        const voice = heardVoice(rows, duration);
        expect(sortedApart(voice)).toBe(true);
        for (const [, s, e] of rows) if (e > s) expect(covered(voice, s, e)).toBe(true);
        for (const [a, b] of voice) {
          expect(a).toBeGreaterThanOrEqual(0);
          expect(b).toBeLessThanOrEqual(duration + EPS);
        }
      }),
    );
  });

  it("reaches the filter's padding either side of a row, unless the file ends first", () => {
    fc.assert(
      fc.property(file, ([duration, rows]) => {
        const voice = heardVoice(rows, duration);
        for (const [, s, e] of rows)
          if (e > s)
            expect(covered(voice, Math.max(0, s - PAD), Math.min(duration, e + PAD))).toBe(true);
      }),
    );
  });

  it("joins two rows a shorter pause than the filter's apart, and leaves a longer one open", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0, max: 10, noNaN: true }),
        fc.double({ min: 0, max: 3, noNaN: true }),
        (start, pause) => {
          const rows: SpokenRows = [
            ["one", start, start + 1],
            ["two", start + 1 + pause, start + 2 + pause],
          ];
          const voice = heardVoice(rows, null);
          if (pause < PAUSE) expect(voice).toHaveLength(1);
          if (pause > PAUSE + 2 * PAD + EPS) expect(voice).toHaveLength(2);
        },
      ),
    );
  });

  // Settings whose shortest pause is longer than the padding on both sides together, which the lab's sweep may choose:
  // only the pause rule can join two rows then.
  const WIDE = { minSilenceMs: 1000, padMs: 100 };
  it("with any settings, joins rows the shortest pause apart into one stretch that holds both", () => {
    fc.assert(
      fc.property(
        fc.double({ min: 0.2, max: 10, noNaN: true }),
        fc.double({ min: 0, max: 0.99, noNaN: true }),
        (start, pause) => {
          const rows: SpokenRows = [
            ["one", start, start + 1],
            ["two", start + 1 + pause, start + 2 + pause],
          ];
          expect(heardVoice(rows, null, WIDE)).toEqual([[start - 0.1, start + 2 + pause + 0.1]]);
        },
      ),
    );
    const apart: SpokenRows = [
      ["one", 1, 2],
      ["two", 3, 4],
    ];
    expect(heardVoice(apart, null, WIDE)).toEqual([
      [0.9, 2.1],
      [2.9, 4.1],
    ]);
  });

  it("is nowhere in a file with no words, and then nothing is found", () => {
    expect(heardVoice([], 30)).toEqual([]);
    expect(voiceHeardOf(heardVoice([], 30))).toEqual({ found: false, spans: [] });
  });

  it("is found exactly where it was heard", () => {
    expect(
      voiceHeardOf([
        [3, 4],
        [1, 2],
        [2, 2.5],
      ]),
    ).toEqual({
      found: true,
      spans: [
        [1, 2.5],
        [3, 4],
      ],
    });
  });

  it("is not cut off by a length that is not known", () => {
    const rows: SpokenRows = [["hello", 1, 2]];
    for (const unknown of [undefined, null, 0, -5, Number.NaN])
      expect(heardVoice(rows, unknown), String(unknown)).toEqual([[1 - PAD, 2 + PAD]]);
    expect(heardVoice(rows, 2)).toEqual([[1 - PAD, 2]]);
  });
});

describe("the no-speech stretches the app makes of that voice", () => {
  it("never hold a word, last a second or longer, and stay inside the stretch asked about", () => {
    fc.assert(
      fc.property(
        file,
        fc.double({ min: 0, max: 1, noNaN: true }),
        fc.double({ min: 0, max: 1, noNaN: true }),
        ([duration, rows], p, q) => {
          const [from, to] = [Math.min(p, q) * duration, Math.max(p, q) * duration];
          const record = noSpeechStretches(heardVoice(rows, duration), [from, to], NO_SPEECH_MIN_S);
          expect(sortedApart(record)).toBe(true);
          for (const [a, b] of record) {
            expect(b - a).toBeGreaterThanOrEqual(NO_SPEECH_MIN_S - EPS);
            expect(a).toBeGreaterThanOrEqual(from - EPS);
            expect(b).toBeLessThanOrEqual(to + EPS);
          }
          for (const [, s, e] of rows) if (e > s) expect(overlaps(record, s, e)).toBe(false);
        },
      ),
    );
  });

  it("cover every stretch between the voice that lasts a second or more", () => {
    fc.assert(
      fc.property(file, ([duration, rows]) => {
        const voice = heardVoice(rows, duration);
        const record = noSpeechStretches(voice, [0, duration], NO_SPEECH_MIN_S);
        const edges = [0, ...voice.flat(), duration];
        for (let i = 0; i + 1 < edges.length; i += 2) {
          const [a, b] = [edges[i], edges[i + 1]];
          if (b - a >= NO_SPEECH_MIN_S) expect(covered(record, a, b)).toBe(true);
        }
      }),
    );
  });
});
