// The chunker decides what a viewer reads. Two invariants carry the feature, and both are
// stated as properties rather than examples: every word survives (a caption track that quietly
// drops speech is worse than none, because nobody re-reads their own video to check), and the
// placed spans never overlap (validateTimeline REFUSES an overlapping track, so a rounding
// collision between two words would reject the entire edit).
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { applyCase, chunkWords, fitSpans, placeCues, type CaptionWord } from "./captionChunk";
import { lineWidthPx } from "./fontMetrics";

const w = (text: string, start: number, end: number, segment?: number): CaptionWord => ({
  text,
  start,
  end,
  segment,
});

/** Timed words from a sentence, one word every 0.5s. */
const timed = (sentence: string): CaptionWord[] =>
  sentence.split(" ").map((t, i) => w(t, i * 0.5, i * 0.5 + 0.4));

/** A line that holds `n` characters. The real one measures the drawn width; any rule will do here. */
const upTo =
  (n: number) =>
  (text: string): boolean =>
    text.length <= n;
const always = (): boolean => true;

const SENTENCE_END = /[.!?…。！？।॥؟۔]["')\]」』]?$/;

const wordArb = fc
  .array(fc.tuple(fc.stringMatching(/^[a-zA-Z.,;!?]{1,12}$/), fc.integer({ min: 0, max: 3 })), {
    minLength: 1,
    maxLength: 60,
  })
  .map((tokens) => {
    // Segments come in order, as a transcript's do.
    let seg = 0;
    return tokens.map(([t, bump], i) => w(t, i, i + 0.9, (seg += bump === 3 ? 1 : 0)));
  });

describe("chunkWords: a caption is as long as fits one line (UJ-030)", () => {
  it("never loses or reorders a word, whatever the line or the caps", () => {
    fc.assert(
      fc.property(
        wordArb,
        fc.integer({ min: 1, max: 60 }),
        fc.option(fc.integer({ min: 1, max: 8 }), { nil: undefined }),
        fc.option(fc.integer({ min: 1, max: 40 }), { nil: undefined }),
        (words, line, maxWords, maxCharacters) => {
          const out = chunkWords(words, { fits: upTo(line), maxWords, maxCharacters });
          expect(out.flatMap((p) => p.words)).toEqual(words);
        },
      ),
    );
  });

  it("every caption fits its line and its caps, unless it is one word too wide for them", () => {
    fc.assert(
      fc.property(
        wordArb,
        fc.integer({ min: 1, max: 60 }),
        fc.option(fc.integer({ min: 1, max: 8 }), { nil: undefined }),
        fc.option(fc.integer({ min: 1, max: 40 }), { nil: undefined }),
        (words, line, maxWords, maxCharacters) => {
          for (const p of chunkWords(words, { fits: upTo(line), maxWords, maxCharacters })) {
            if (p.words.length === 1) continue;
            expect(p.text.length).toBeLessThanOrEqual(line);
            if (maxWords) expect(p.words.length).toBeLessThanOrEqual(maxWords);
            if (maxCharacters) expect(p.text.length).toBeLessThanOrEqual(maxCharacters);
          }
        },
      ),
    );
  });

  it("never runs a caption across a sentence end or from one transcript segment into the next", () => {
    fc.assert(
      fc.property(wordArb, fc.integer({ min: 1, max: 200 }), (words, line) => {
        for (const p of chunkWords(words, { fits: upTo(line) })) {
          p.words.slice(0, -1).forEach((x) => expect(SENTENCE_END.test(x.text)).toBe(false));
          expect(new Set(p.words.map((x) => x.segment)).size).toBe(1);
        }
      }),
    );
  });

  it("keeps a sentence whole when it fits, however long", () => {
    const long = timed("one two three four five six seven eight nine ten eleven twelve");
    expect(chunkWords(long, { fits: always }).map((p) => p.text)).toEqual([
      "one two three four five six seven eight nine ten eleven twelve",
    ]);
  });

  it("breaks at a sentence end even when there is room left", () => {
    // The failure direction: filling to the line starts a new sentence mid-caption, which is
    // what makes auto-captions read as machine-made.
    expect(chunkWords(timed("Hi there. How are you"), { fits: always }).map((p) => p.text)).toEqual(
      ["Hi there.", "How are you"],
    );
  });

  it("cuts a line that does not fit at the clause mark nearest its middle", () => {
    const words = timed("alpha beta, gamma delta, epsilon zeta");
    expect(chunkWords(words, { fits: upTo(25) }).map((p) => p.text)).toEqual([
      "alpha beta, gamma delta,",
      "epsilon zeta",
    ]);
  });

  it("with no clause mark, cuts between the words nearest the middle: no one-word orphan", () => {
    // Filling to the line would leave "seven" alone on a caption of its own.
    const words = timed("one two three four five six seven");
    expect(chunkWords(words, { fits: upTo(30) }).map((p) => p.text)).toEqual([
      "one two three four",
      "five six seven",
    ]);
  });

  it("a cap only makes captions shorter: they still fit the line", () => {
    const words = timed("one two three four five six seven eight nine ten eleven twelve");
    for (const p of chunkWords(words, { fits: upTo(20), maxCharacters: 80 }))
      expect(p.text.length).toBeLessThanOrEqual(20);
    for (const p of chunkWords(words, { fits: always, maxWords: 2 }))
      expect(p.words.length).toBeLessThanOrEqual(2);
  });

  it("carries the phrase's own start and end from its words", () => {
    const [first] = chunkWords(timed("one two three"), { fits: always, maxWords: 2 });
    expect([first.start, first.end]).toEqual([0, 0.9]);
  });

  it("gives a word too wide for the line a caption of its own instead of hanging", () => {
    const out = chunkWords([w("extraordinarily", 0, 1), w("so", 1, 2)], { fits: upTo(4) });
    expect(out.map((p) => p.text)).toEqual(["extraordinarily", "so"]);
  });

  it("returns nothing for no words", () => {
    expect(chunkWords([], { fits: always })).toEqual([]);
  });

  it("ends a caption at a full stop that ends a word, closing quote and all, never at one inside a word", () => {
    // "3.5" and "e.g" hold a full stop that ends no sentence; '"go."' ends one, its quote after the stop.
    expect(
      chunkWords(timed('It costs 3.5 e.g dollars. He said "go." Then left.'), { fits: always }).map(
        (p) => p.text,
      ),
    ).toEqual(["It costs 3.5 e.g dollars.", 'He said "go."', "Then left."]);
  });

  it("cuts at a clause mark that ends a word, closing quote and all, never at one inside a word", () => {
    // "1,000" holds a comma that ends no clause: with no clause mark, the cut is between the words nearest the middle.
    expect(
      chunkWords(timed("We sold 1,000 units in total today"), { fits: upTo(20) }).map(
        (p) => p.text,
      ),
    ).toEqual(["We sold 1,000 units", "in total today"]);
    // '"yes,"' ends a clause, its quote after the comma: the cut is there, not at the middle.
    expect(
      chunkWords(timed('They said "yes," and then they left home'), { fits: upTo(25) }).map(
        (p) => p.text,
      ),
    ).toEqual(['They said "yes,"', "and then they left home"]);
  });

  it("reads a cap of nothing or less as no cap, and a caption exactly as long as the character cap as fitting", () => {
    const words = timed("one two three four");
    for (const cap of [0, -1]) {
      expect(chunkWords(words, { fits: always, maxWords: cap }).map((p) => p.text)).toEqual([
        "one two three four",
      ]);
      expect(chunkWords(words, { fits: always, maxCharacters: cap }).map((p) => p.text)).toEqual([
        "one two three four",
      ]);
    }
    expect(
      chunkWords(timed("one two"), { fits: always, maxCharacters: 7 }).map((p) => p.text),
    ).toEqual(["one two"]);
  });

  // UJ-030: a caption only closed at a sentence end, so a transcript with none (a real Hindi clip:
  // commas only) became ONE caption for the whole 57 s.
  it("cuts a transcript with no sentence marks into lines that fit (Hindi, as drawn)", () => {
    const hindi = timed(
      "एक आदमी को अगर आपको सन्तुष रखना है, तोसको बताये कि खुध से कुम्टीषन करो, खुध से, गरीबो कि लिए अच्छी बाद्दि,",
    );
    // The default caption on a 1920x1080 canvas: Poppins at 65 px in a 1728 px line.
    const fits = (t: string): boolean => lineWidthPx(t, "Poppins", 65) <= 1728;
    const out = chunkWords(hindi, { fits });
    expect(out.length).toBeGreaterThan(1);
    for (const p of out) expect(fits(p.text)).toBe(true);
  });
});

describe("fitSpans", () => {
  const fit = (spans: Array<[number, number]>, maxGapFrames = 0, limit = 10_000) =>
    fitSpans(
      spans.map(([i, o]) => ({ in: i, out: o })),
      { maxGapFrames, limit },
    ).map((s) => [s.in, s.out]);

  it("never emits overlapping or empty spans", () => {
    // This is the one that would reject the whole edit at validateTimeline.
    fc.assert(
      fc.property(
        fc
          .array(fc.tuple(fc.integer({ min: 0, max: 300 }), fc.integer({ min: 1, max: 40 })), {
            maxLength: 30,
          })
          .map((rows) =>
            rows
              .map(([start, len]) => ({ in: start, out: start + len }))
              .sort((a, b) => a.in - b.in),
          ),
        fc.integer({ min: 0, max: 20 }),
        fc.integer({ min: 1, max: 400 }),
        (spans, maxGapFrames, limit) => {
          const out = fitSpans(spans, { maxGapFrames, limit });
          for (const s of out) {
            expect(s.out).toBeGreaterThan(s.in);
            expect(s.out).toBeLessThanOrEqual(limit);
          }
          for (let i = 1; i < out.length; i++)
            expect(out[i].in).toBeGreaterThanOrEqual(out[i - 1].out);
        },
      ),
    );
  });

  it("holds an earlier caption across a short gap rather than blinking off", () => {
    expect(
      fit(
        [
          [0, 30],
          [36, 60],
        ],
        10,
      ),
    ).toEqual([
      [0, 36],
      [36, 70],
    ]);
    // A gap exactly as long as the hold allows is held too, and one a frame longer is not.
    expect(
      fit(
        [
          [0, 30],
          [40, 60],
        ],
        10,
      )[0],
    ).toEqual([0, 40]);
    expect(
      fit(
        [
          [0, 30],
          [41, 60],
        ],
        10,
      )[0],
    ).toEqual([0, 30]);
  });

  it("leaves a long gap alone", () => {
    // The opposite direction: closing every gap would leave a caption on screen through
    // silence it has nothing to do with.
    expect(
      fit(
        [
          [0, 30],
          [200, 230],
        ],
        10,
      )[0],
    ).toEqual([0, 30]);
  });

  it("shortens the earlier caption when two words collide", () => {
    expect(
      fit([
        [0, 40],
        [30, 60],
      ]),
    ).toEqual([
      [0, 30],
      [30, 60],
    ]);
  });

  it("holds the final caption, but never past the limit", () => {
    expect(fit([[0, 30]], 15, 40)).toEqual([[0, 40]]);
  });

  it("shows two captions that start on one frame in one, for as long as either, rather than dropping one", () => {
    const out = fitSpans(
      [
        { in: 10, out: 20 },
        { in: 10, out: 40 },
        { in: 10.4, out: 12 },
      ],
      { maxGapFrames: 0, limit: 10_000 },
    );
    expect(out).toEqual([{ in: 10, out: 40, from: [0, 1, 2] }]);
  });

  it("drops spans that start past the limit", () => {
    expect(
      fit(
        [
          [0, 30],
          [500, 530],
        ],
        0,
        100,
      ),
    ).toEqual([[0, 30]]);
  });

  it("starts a span that rounds onto the end of its clip on the clip's last frame", () => {
    // A word said in the last half frame of a clip is in the clip: rounding put it on the clip's end.
    expect(
      fitSpans(
        [
          { in: 0, out: 30 },
          { in: 99.6, out: 100 },
        ],
        { maxGapFrames: 0, limit: 100 },
      ),
    ).toEqual([
      { in: 0, out: 30, from: [0] },
      { in: 99, out: 100, from: [1] },
    ]);
    // ...and with a caption already on that frame, that caption shows it too.
    expect(
      fitSpans(
        [
          { in: 99, out: 100 },
          { in: 100, out: 100 },
        ],
        { maxGapFrames: 0, limit: 100 },
      ),
    ).toEqual([{ in: 99, out: 100, from: [0, 1] }]);
  });

  it("never loses a span that starts in its clip: each is shown by one placed caption, in order (#326)", () => {
    fc.assert(
      fc.property(
        fc
          .array(
            fc.tuple(
              fc.double({ min: 0, max: 300, noNaN: true }),
              fc.double({ min: 0, max: 40, noNaN: true }),
            ),
            { maxLength: 40 },
          )
          .map((rows) =>
            rows
              .map(([start, len]) => ({ in: start, out: start + len }))
              .sort((a, b) => a.in - b.in),
          ),
        fc.integer({ min: 0, max: 20 }),
        fc.integer({ min: 1, max: 400 }),
        (spans, maxGapFrames, limit) => {
          const out = fitSpans(spans, { maxGapFrames, limit });
          const inClip = spans.flatMap((s, i) => (Math.round(s.in) <= limit ? [i] : []));
          expect(out.flatMap((s) => s.from)).toEqual(inClip);
          // Each caption starts where the first span it shows starts, or on the clip's last frame.
          for (const s of out)
            expect(s.in).toBe(Math.min(Math.round(spans[s.from[0]].in), limit - 1));
        },
      ),
    );
  });

  it("places nothing in a clip with no frame", () => {
    expect(fitSpans([{ in: 0, out: 0 }], { maxGapFrames: 0, limit: 0 })).toEqual([]);
  });
});

describe("placeCues", () => {
  it("keeps every cue's text and words, each word at its own time, when cues share a frame", () => {
    // Two one-word cues a quarter frame apart at 4x on a 30 fps project: one caption shows both.
    const fps = 30;
    const cue = (at: number, text: string) => ({
      in: at,
      out: at + 1,
      text,
      words: [{ text, t_in: 0.01, t_out: 0.03 }],
    });
    const placed = placeCues(
      [cue(13, "and"), cue(13, "welcome"), cue(15, "back")],
      {
        maxGapFrames: 0,
        limit: 100,
      },
      fps,
    );
    expect(placed.map((c) => [c.in, c.out, c.text])).toEqual([
      [13, 14, "and welcome"],
      [15, 16, "back"],
    ]);
    expect(placed[0].words.map((w) => w.text)).toEqual(["and", "welcome"]);
  });

  it("never loses a cue's text or word, and keeps each word's time on the project's clock", () => {
    const fps = 24;
    fc.assert(
      fc.property(
        fc
          .array(
            fc.tuple(
              // Where a cue is asked to start need not be a whole frame: a caption starts on the frame it rounds to.
              fc.double({ min: 0, max: 200, noNaN: true }),
              fc.integer({ min: 0, max: 30 }),
              fc.array(fc.double({ min: 0, max: 2, noNaN: true }), { minLength: 1, maxLength: 3 }),
            ),
            { maxLength: 30 },
          )
          .map((rows) =>
            rows
              .map(([at, len, times], i) => ({
                in: at,
                out: at + len,
                text: `w${i}`,
                words: times.map((t, k) => ({ text: `w${i}.${k}`, t_in: t, t_out: t + 0.1 })),
              }))
              .sort((a, b) => a.in - b.in),
          ),
        fc.integer({ min: 1, max: 250 }),
        (cues, limit) => {
          const placed = placeCues(cues, { maxGapFrames: 0, limit }, fps);
          const inClip = cues.filter((c) => Math.round(c.in) <= limit);
          expect(placed.flatMap((c) => c.text.split(" "))).toEqual(inClip.map((c) => c.text));
          const clock = (c: { in: number; words: readonly { t_in: number; t_out: number }[] }) =>
            c.words.flatMap((w) => [c.in / fps + w.t_in, c.in / fps + w.t_out]);
          expect(placed.flatMap(clock).map((t) => t.toFixed(9))).toEqual(
            inClip.flatMap(clock).map((t) => t.toFixed(9)),
          );
        },
      ),
    );
  });
});

describe("applyCase", () => {
  it("uppercases, lowercases, and leaves anything else alone", () => {
    expect(applyCase("Hi there", "upper")).toBe("HI THERE");
    expect(applyCase("Hi There", "lower")).toBe("hi there");
    expect(applyCase("Hi There", undefined)).toBe("Hi There");
    expect(applyCase("Hi There", "auto")).toBe("Hi There");
  });
});

describe("Chinese and Japanese captions (UJ-004)", () => {
  it("joins the words with no space, and counts no space against max_characters", () => {
    const ja = ["藤村", "の", "り", "を"].map((t, i) => w(t, i * 0.3, i * 0.3 + 0.25));
    expect(chunkWords(ja, { fits: always }).map((p) => p.text)).toEqual(["藤村のりを"]);
    // A 4-character cap: there is no space between them to count, so a cut leaves 4 and 1 or 2 and 3.
    const capped = chunkWords(ja, { fits: always, maxCharacters: 4 }).map((p) => p.text);
    expect(capped.join("")).toBe("藤村のりを");
    for (const t of capped) expect(t.length).toBeLessThanOrEqual(4);
  });

  it("closes a caption at a Japanese or Chinese full stop, as it does at '.'", () => {
    const words = ["した。", "翌年", "の", "大会"].map((t, i) => w(t, i * 0.3, i * 0.3 + 0.25));
    expect(chunkWords(words, { fits: always }).map((p) => p.text)).toEqual([
      "した。",
      "翌年の大会",
    ]);
    const zh = ["好", "吗？", "我们"].map((t, i) => w(t, i * 0.3, i * 0.3 + 0.25));
    expect(chunkWords(zh, { fits: always }).map((p) => p.text)).toEqual(["好吗？", "我们"]);
  });

  it("cuts a long Japanese line where it no longer fits, measured as drawn", () => {
    const ja =
      "藤村|の|り|を|1914|年|大正|3|年|11|月|14|日|から|没年|不明|は|日本|の|セーリング|競技|選手"
        .split("|")
        .map((t, i) => w(t, i * 0.3, i * 0.3 + 0.25));
    // The default caption on a 1080x1920 canvas: 115 px in a 972 px line, about eight characters.
    const fits = (t: string): boolean => lineWidthPx(t, "Poppins", 115) <= 972;
    const out = chunkWords(ja, { fits });
    expect(out.length).toBeGreaterThan(2);
    for (const p of out) if (p.words.length > 1) expect(fits(p.text)).toBe(true);
  });

  it("closes a caption at the sentence ends of Hindi, Arabic and Urdu too", () => {
    const at = (ts: string[]) => ts.map((t, i) => w(t, i * 0.3, i * 0.3 + 0.25));
    const chunk = (ts: string[]) => chunkWords(at(ts), { fits: always }).map((p) => p.text);
    expect(chunk(["नमस्ते", "दोस्तों।", "आज"])).toEqual(["नमस्ते दोस्तों।", "आज"]);
    expect(chunk(["كيف", "حالك؟", "شكرا"])).toEqual(["كيف حالك؟", "شكرا"]);
    expect(chunk(["آپ", "کیسے", "ہیں۔", "شکریہ"])).toEqual(["آپ کیسے ہیں۔", "شکریہ"]);
  });
});
