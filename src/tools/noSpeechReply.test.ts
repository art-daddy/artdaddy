// What a reply says where the voice filter heard no voice (art-daddy/backlog#318). get_transcript, inspect_media and
// add_captions answer through noSpeechReply.ts, so its rules are checked as rules over any record, any clip and any
// window, with a few cases that read the way the assistant reads them. Times on the source are seconds; a clip's are
// project frames (the coordinate rule), and the two are checked against each other.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { clipSourceSpanSeconds } from "../timeline/helpers";
import {
  clipNoSpeech,
  lookNoSpeech,
  NO_SPEECH_HOLDS,
  noSpeechCaptionsAnswer,
  noSpeechSeconds,
  SPEECH_NONE,
  transcriptClipEntry,
  type NoSpeechRow,
  type PlacedClip,
  type UncaptionedClip,
} from "./noSpeechReply";
import { NO_SPEECH_MIN_S, type Span, type VoiceHeard } from "./speechVoiceFilter";

const heard = (spans: Array<[number, number]>): VoiceHeard => ({ found: spans.length > 0, spans });

/** Whether a voice span holds the instant `t` (seconds), strictly inside it. */
const voiceAt = (spans: readonly Span[], t: number): boolean =>
  spans.some(([a, b]) => a < t && t < b);

/** The stretch with no voice around the instant `t` inside [lo, hi], found from the spans alone. */
function quietAround(spans: readonly Span[], t: number, lo: number, hi: number): [number, number] {
  let left = lo;
  let right = hi;
  for (const [a, b] of spans) {
    if (b <= t) left = Math.max(left, b);
    if (a >= t) right = Math.min(right, a);
  }
  return [left, right];
}

/** How much of [a, b] the spans cover. */
const overlap = (spans: readonly Span[], a: number, b: number): number =>
  spans.reduce((n, [x, y]) => n + Math.max(0, Math.min(b, y) - Math.max(a, x)), 0);

/** The source second a project frame of `clip` plays. */
function sourceAt(clip: PlacedClip, fps: number, frame: number): number {
  const speed = Number(clip.speed) > 0 ? Number(clip.speed) : 1;
  return ((Number(clip.source_in) || 0) + (frame - (Number(clip.timeline_in) || 0)) * speed) / fps;
}

/** Rows in order, none empty, none overlapping the one before; `apart` also forbids two that touch. (Two stretches a
 *  voice of under a frame apart can touch once rounded to frames; the filter keeps no voice that short.) */
function expectRowsInOrder(rows: readonly NoSpeechRow[], apart: boolean): void {
  rows.forEach(([a, b], i) => {
    expect(b).toBeGreaterThan(a);
    if (i === 0) return;
    if (apart) expect(a).toBeGreaterThan(rows[i - 1][1]);
    else expect(a).toBeGreaterThanOrEqual(rows[i - 1][1]);
  });
}

// Voice spans as the filter reports them on a file of up to two minutes: any number, any length, possibly touching.
const voiceSpans = fc
  .array(
    fc
      .tuple(
        fc.double({ min: 0, max: 120, noNaN: true }),
        fc.double({ min: 0.01, max: 30, noNaN: true }),
      )
      .map(([a, len]): [number, number] => [a, a + len]),
    { maxLength: 8 },
  )
  .map((list) => list.sort((x, y) => x[0] - y[0]));
const windows = fc
  .tuple(
    fc.double({ min: 0, max: 110, noNaN: true }),
    fc.double({ min: 0.05, max: 60, noNaN: true }),
  )
  .map(([start, len]): [number, number] => [start, start + len]);
const placed = fc
  .record({
    timeline_in: fc.integer({ min: 0, max: 3000 }),
    length: fc.integer({ min: 1, max: 2400 }),
    source_in: fc.integer({ min: 0, max: 1800 }),
    speed: fc.constantFrom(0.5, 1, 1.25, 2, 4),
  })
  .map((c): PlacedClip => ({
    timeline_in: c.timeline_in,
    timeline_out: c.timeline_in + c.length,
    source_in: c.source_in,
    speed: c.speed,
  }));
const rates = fc.constantFrom(24, 25, 30, 60);

describe("a transcript made without the voice filter", () => {
  it("says nothing about voice, whatever is asked", () => {
    fc.assert(
      fc.property(windows, placed, rates, fc.nat(5), (w, clip, fps, n) => {
        expect(noSpeechSeconds(undefined, w)).toBeUndefined();
        expect(clipNoSpeech(undefined, w, clip, fps, n)).toEqual({});
        expect(lookNoSpeech(undefined, { start: w[0], end: w[1] }, n)).toEqual({});
        expect(
          lookNoSpeech(undefined, { start: w[0], end: w[1], clip: { placed: clip, fps } }, n),
        ).toEqual({});
        expect(transcriptClipEntry("c1", "a1", [], {})).toBeNull();
      }),
    );
  });
});

describe("the rows for a media_ref, in source seconds", () => {
  it("lie inside the window looked at, in order, apart, each a second or more", () => {
    fc.assert(
      fc.property(voiceSpans, windows, (spans, w) => {
        const rows = noSpeechSeconds(heard(spans), w)!;
        expectRowsInOrder(rows, true);
        for (const [a, b] of rows) {
          expect(a).toBeGreaterThanOrEqual(w[0] - 0.0005);
          expect(b).toBeLessThanOrEqual(w[1] + 0.0005);
          expect(b - a).toBeGreaterThanOrEqual(NO_SPEECH_MIN_S - 0.001);
        }
      }),
    );
  });

  it("never hold voice the filter heard", () => {
    fc.assert(
      fc.property(voiceSpans, windows, (spans, w) => {
        for (const [a, b] of noSpeechSeconds(heard(spans), w)!)
          expect(overlap(spans, a, b)).toBeLessThanOrEqual(0.001);
      }),
    );
  });

  it("leave out no stretch without voice of a second or more", () => {
    fc.assert(
      fc.property(
        voiceSpans,
        windows,
        fc.double({ min: 0, max: 1, noNaN: true }),
        (spans, w, f) => {
          const t = w[0] + f * (w[1] - w[0]);
          const [left, right] = quietAround(spans, t, w[0], w[1]);
          if (voiceAt(spans, t) || right - left < NO_SPEECH_MIN_S + 0.002) return;
          const rows = noSpeechSeconds(heard(spans), w)!;
          expect(rows.some(([a, b]) => a - 0.001 <= t && t <= b + 0.001)).toBe(true);
        },
      ),
    );
  });

  it("are rounded to the millisecond, as the transcript's sentence rows are", () => {
    expect(noSpeechSeconds(heard([[2.123456, 5]]), [0, 9.87654321])).toEqual([
      [0, 2.123],
      [5, 9.877],
    ]);
  });
});

describe("a clip's rows, in project frames", () => {
  it("lie inside what the clip plays, whole frames, in order, apart", () => {
    fc.assert(
      fc.property(voiceSpans, placed, rates, (spans, clip, fps) => {
        const played = clipSourceSpanSeconds(clip, fps);
        const rows = clipNoSpeech(heard(spans), played, clip, fps, 0).no_speech!;
        expectRowsInOrder(rows, false);
        for (const [a, b] of rows) {
          expect(Number.isInteger(a) && Number.isInteger(b)).toBe(true);
          expect(a).toBeGreaterThanOrEqual(Number(clip.timeline_in));
          expect(b).toBeLessThanOrEqual(Number(clip.timeline_out));
        }
      }),
    );
  });

  it("put no voice on the timeline: the source a row plays holds none but at its edge frames", () => {
    fc.assert(
      fc.property(voiceSpans, placed, rates, (spans, clip, fps) => {
        const played = clipSourceSpanSeconds(clip, fps);
        const speed = Number(clip.speed);
        for (const [a, b] of clipNoSpeech(heard(spans), played, clip, fps, 0).no_speech!) {
          // One frame of rounding either side, in source seconds at the clip's speed.
          const edge = speed / fps;
          const from = sourceAt(clip, fps, a) + edge;
          const to = sourceAt(clip, fps, b) - edge;
          if (to > from) expect(overlap(spans, from, to)).toBeLessThanOrEqual(1e-6);
        }
      }),
    );
  });

  it("are the media_ref's seconds put through the clip's trim, speed and position", () => {
    // 80 s of a promo: music, then a voice from 20 s to 60 s, then music. The clip shows the file from its 5th second at
    // twice the speed, from frame 300 of a 30 fps timeline, for 1,050 frames (70 s of the file).
    const voice = heard([[20, 60]]);
    const clip: PlacedClip = { timeline_in: 300, timeline_out: 1350, source_in: 150, speed: 2 };
    expect(noSpeechSeconds(voice, [5, 75])).toEqual([
      [5, 20],
      [60, 75],
    ]);
    // 5 s -> frame 300; 20 s -> 300 + (600 - 150) / 2 = 525; 60 s -> 1125; 75 s -> 1350.
    expect(clipNoSpeech(voice, [5, 75], clip, 30, 3)).toEqual({
      no_speech: [
        [300, 525],
        [1125, 1350],
      ],
    });
  });
});

describe("speech: none, an entry with no voice at all", () => {
  it("is said exactly when the filter heard no voice in what is asked about and no word was written there", () => {
    fc.assert(
      fc.property(voiceSpans, placed, rates, fc.nat(3), (spans, clip, fps, words) => {
        const played = clipSourceSpanSeconds(clip, fps);
        const voiced = spans.some(([a, b]) => a < played[1] && b > played[0]);
        const fields = clipNoSpeech(heard(spans), played, clip, fps, words);
        expect(fields.speech === SPEECH_NONE).toBe(!voiced && words === 0);
        const look = lookNoSpeech(heard(spans), { start: played[0], end: played[1] }, words);
        expect(look.speech === SPEECH_NONE).toBe(!voiced && words === 0);
      }),
    );
  });

  it("is never said of a clip with words, even where the filter's record says no voice", () => {
    const clip: PlacedClip = { timeline_in: 0, timeline_out: 300, source_in: 0, speed: 1 };
    expect(clipNoSpeech(heard([]), [0, 10], clip, 30, 2).speech).toBeUndefined();
  });

  it("is said of a file the filter heard no voice in, even when how long it is was not known", () => {
    expect(lookNoSpeech(heard([]), { start: 0, end: null }, 0)).toEqual({ speech: SPEECH_NONE });
    expect(lookNoSpeech(heard([[1, 2]]), { start: 0, end: null }, 0)).toEqual({});
    // A sentence where the record says no voice: the words win, nothing is said.
    expect(lookNoSpeech(heard([]), { start: 0, end: null }, 2)).toEqual({});
  });

  it("says nothing of a stretch that plays nothing", () => {
    const clip: PlacedClip = { timeline_in: 0, timeline_out: 300, source_in: 0, speed: 1 };
    expect(clipNoSpeech(heard([]), null, clip, 30, 0)).toEqual({});
    expect(clipNoSpeech(heard([]), [4, 4], clip, 30, 0)).toEqual({});
    expect(lookNoSpeech(heard([]), { start: 4, end: 4 }, 0)).toEqual({});
    // A look whose window misses the clip's span entirely.
    expect(
      lookNoSpeech(heard([]), { start: 20, end: 30, clip: { placed: clip, fps: 30 } }, 0),
    ).toEqual({});
  });
});

describe("inspect_media's transcript", () => {
  const voice = heard([[20, 60]]);
  it("gives a media_ref's rows in source seconds over the window looked at", () => {
    expect(lookNoSpeech(voice, { start: 0, end: 80 }, 4)).toEqual({
      no_speech: [
        [0, 20],
        [60, 80],
      ],
    });
    expect(lookNoSpeech(voice, { start: 30, end: 80 }, 2)).toEqual({ no_speech: [[60, 80]] });
    expect(lookNoSpeech(voice, { start: 0, end: 15 }, 0)).toEqual({
      no_speech: [[0, 15]],
      speech: SPEECH_NONE,
    });
    // Nothing before the file's first second is ever reported.
    expect(lookNoSpeech(heard([[3, 8]]), { start: -5, end: 10 }, 1)).toEqual({
      no_speech: [
        [0, 3],
        [8, 10],
      ],
    });
  });

  it("gives a clip_id's rows in project frames, over what the clip plays inside the window", () => {
    // The clip plays 10 s to 30 s of the file from frame 900 at 30 fps; the window asked for is wider than the clip.
    const placed: PlacedClip = { timeline_in: 900, timeline_out: 1500, source_in: 300, speed: 1 };
    expect(lookNoSpeech(voice, { start: 0, end: 80, clip: { placed, fps: 30 } }, 1)).toEqual({
      no_speech: [[900, 1200]],
    });
    // Its first 8 seconds only: all music.
    expect(lookNoSpeech(voice, { start: 10, end: 18, clip: { placed, fps: 30 } }, 0)).toEqual({
      no_speech: [[900, 1140]],
      speech: SPEECH_NONE,
    });
    // The same clip on a 25 fps timeline: its source_in of 300 frames is 12 s there, so it plays 12 s to 36 s.
    expect(lookNoSpeech(voice, { start: 0, end: 80, clip: { placed, fps: 25 } }, 1)).toEqual({
      no_speech: [[900, 1100]],
    });
  });
});

describe("get_transcript's entry for a clip", () => {
  const clip: PlacedClip = { timeline_in: 0, timeline_out: 900, source_in: 0, speed: 1 };
  it("lists a clip with no voice at all, with no words, instead of leaving it out", () => {
    const fields = clipNoSpeech(heard([]), [0, 30], clip, 30, 0);
    // The words the assistant reads, as the catalog names them: speech "none".
    expect(transcriptClipEntry("clip_music", "a2", [], fields)).toEqual({
      clip_id: "clip_music",
      track_id: "a2",
      words: [],
      no_speech: [[0, 900]],
      speech: "none",
    });
  });

  it("lists a clip with words with its rows, and leaves out one with no words where voice was heard", () => {
    const voice = heard([[10, 30]]);
    const words: Array<[number, string, number, number]> = [[0, "hello", 310, 330]];
    expect(
      transcriptClipEntry("c1", "a1", words, clipNoSpeech(voice, [0, 30], clip, 30, 1)),
    ).toEqual({ clip_id: "c1", track_id: "a1", words, no_speech: [[0, 300]] });
    expect(
      transcriptClipEntry("c1", "a1", [], clipNoSpeech(voice, [0, 30], clip, 30, 0)),
    ).toBeNull();
  });
});

describe("add_captions on clips with no speech", () => {
  it("names every clip and its stretches in project frames, adds nothing and says why", () => {
    const answer = noSpeechCaptionsAnswer([
      { clip_id: "clip_bed", track_id: "a2", no_speech: [[0, 984]], speech: SPEECH_NONE },
      {
        clip_id: "clip_sting",
        track_id: "a3",
        no_speech: [
          [1200, 1260],
          [1300, 1500],
        ],
      },
    ])!;
    expect(answer.ok).toBe(false);
    expect(answer.reason).toBe("no_speech");
    expect(answer.timing).toBe("project_frames");
    expect(answer.error).toBe(
      `No speech in these clips (${NO_SPEECH_HOLDS}): clip_bed (frames 0-984); clip_sting (frames 1200-1260, 1300-1500). ` +
        "No captions were added: there are no words to caption.",
    );
    expect(answer.no_speech).toEqual([
      { clip_id: "clip_bed", track_id: "a2", no_speech: [[0, 984]], speech: SPEECH_NONE },
      {
        clip_id: "clip_sting",
        track_id: "a3",
        no_speech: [
          [1200, 1260],
          [1300, 1500],
        ],
      },
    ]);
  });

  it("never calls it music: the filter cannot tell music from sound or silence", () => {
    const answer = noSpeechCaptionsAnswer([{ clip_id: "c", track_id: "a", no_speech: [[0, 30]] }])!;
    expect(NO_SPEECH_HOLDS).toBe("music, sound or silence");
    expect(String(answer.error)).not.toMatch(/\bmusic only\b|\bis music\b/i);
  });

  it("names a short clip the filter heard no voice in, though no stretch of it lasts a second", () => {
    const shorts: UncaptionedClip[] = [
      { clip_id: "c", track_id: "a", no_speech: [], speech: SPEECH_NONE },
      { clip_id: "c", track_id: "a", speech: SPEECH_NONE },
    ];
    for (const short of shorts) {
      const answer = noSpeechCaptionsAnswer([short])!;
      expect(answer.error).toContain("c (all it plays)");
      expect(answer.no_speech).toEqual([
        { clip_id: "c", track_id: "a", no_speech: [], speech: SPEECH_NONE },
      ]);
    }
  });

  it("names the first twelve stretches of a clip in words and keeps them all as data", () => {
    const rows = Array.from({ length: 15 }, (_, i): NoSpeechRow => [i * 100, i * 100 + 50]);
    const answer = noSpeechCaptionsAnswer([{ clip_id: "c", track_id: "a", no_speech: rows }])!;
    expect(answer.error).toContain("1100-1150 and 3 more)");
    expect(answer.error).not.toContain("1200-1250");
    expect((answer.no_speech as Array<{ no_speech: NoSpeechRow[] }>)[0].no_speech).toEqual(rows);
    const twelve = noSpeechCaptionsAnswer([
      { clip_id: "c", track_id: "a", no_speech: rows.slice(0, 12) },
    ])!;
    expect(twelve.error).toContain("1100-1150).");
    expect(twelve.error).not.toContain("more");
  });

  it("leaves out a clip with no record, and gives way to the caller's answer when none is left", () => {
    expect(noSpeechCaptionsAnswer([{ clip_id: "c", track_id: "a" }])).toBeNull();
    expect(noSpeechCaptionsAnswer([])).toBeNull();
    const answer = noSpeechCaptionsAnswer([
      { clip_id: "old", track_id: "a1" },
      { clip_id: "new", track_id: "a2", no_speech: [[0, 90]], speech: SPEECH_NONE },
    ])!;
    expect(answer.error).not.toContain("old");
    expect((answer.no_speech as unknown[]).length).toBe(1);
  });
});
