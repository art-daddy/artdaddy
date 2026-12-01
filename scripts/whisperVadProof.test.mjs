// The checks scripts/whisperVadProof.mjs runs on a built engine, against what real engines wrote
// (scripts/fixtures/whisper-v1.9.2/vad, from a local build of v1.9.2 with and without the patch), and the audio it
// makes for them.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import fc from "fast-check";
import { describe, expect, it } from "vitest";

import {
  checkControl,
  checkFiltered,
  checkNoSpeech,
  LEAD_S,
  pcm16Wav,
  RATE,
  readPcm16Wav,
  syntheticMusic,
  withSilenceBefore,
  wordsOf,
} from "./whisperVadProof.mjs";

const fixture = (name) =>
  JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "fixtures", "whisper-v1.9.2", "vad", name), "utf8"));
const FILTER = "ggml-silero-v6.2.0.bin";
const leadMs = LEAD_S * 1000;
const opts = { filter: FILTER, leadMs };
const copy = (json) => structuredClone(json);

describe("the audio the proof makes", () => {
  it("writes WAVs whisper reads back sample for sample", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: -32768, max: 32767 }), { maxLength: 400 }), (values) => {
        const samples = Int16Array.from(values);
        expect(Array.from(readPcm16Wav(pcm16Wav(samples)))).toEqual(values);
      }),
    );
  });

  it("refuses audio that is not 16-bit PCM mono at 16 kHz", () => {
    const wav = pcm16Wav(new Int16Array(16));
    const at = (offset, write) => {
      const bad = Buffer.from(wav);
      write(bad, offset);
      return bad;
    };
    expect(() => readPcm16Wav(at(22, (b, o) => b.writeUInt16LE(2, o)))).toThrow(/mono/);
    expect(() => readPcm16Wav(at(24, (b, o) => b.writeUInt32LE(44100, o)))).toThrow(/16000/);
    expect(() => readPcm16Wav(at(34, (b, o) => b.writeUInt16LE(8, o)))).toThrow(/16-bit/);
    expect(() => readPcm16Wav(Buffer.from("not a wav file at all"))).toThrow(/RIFF/);
  });

  it("puts exactly the asked silence in front and leaves the speech as it was", () => {
    fc.assert(
      fc.property(fc.array(fc.integer({ min: -32768, max: 32767 }), { maxLength: 200 }), fc.integer({ min: 0, max: 3 }), (values, seconds) => {
        const out = withSilenceBefore(Int16Array.from(values), seconds);
        expect(out.length).toBe(seconds * RATE + values.length);
        expect(out.subarray(0, seconds * RATE).every((v) => v === 0)).toBe(true);
        expect(Array.from(out.subarray(seconds * RATE))).toEqual(values);
      }),
    );
  });

  it("makes the same audible music every time", () => {
    const music = syntheticMusic(10);
    expect(music.length).toBe(10 * RATE);
    expect(syntheticMusic(10)).toEqual(music);
    const rms = Math.sqrt(music.reduce((sum, v) => sum + (v / 32768) ** 2, 0) / music.length);
    expect(rms).toBeGreaterThan(0.1);
  });
});

describe("proof 1: speech after 20 s of silence, with the filter", () => {
  const patched = fixture("filtered-speech.json");

  it("passes what the patched engine wrote", () => {
    expect(checkFiltered(patched, opts)).toEqual([]);
    expect(wordsOf(patched)[0]).toMatchObject({ text: " And" });
    expect(wordsOf(patched).some((w) => /^\s*\[_/.test(w.text))).toBe(false);
  });

  it("fails what the unpatched engine wrote, which has no speech block and words on the shortened clock", () => {
    const unpatched = fixture("control-speech.json");
    expect(checkFiltered(unpatched, opts)).toEqual([expect.stringMatching(/no speech block/)]);
    expect(checkFiltered({ ...unpatched, speech: patched.speech }, opts)).toEqual(
      expect.arrayContaining([expect.stringMatching(/first word .* before the voice/), expect.stringMatching(/not inside a stretch/)]),
    );
  });

  it("fails a word that starts or ends anywhere the filter heard no voice", () => {
    const { spans } = patched.speech;
    // Every stretch with no voice, and past each span's end the 10 ms a mapped token may run over.
    const gaps = [[0, spans[0][0] - 1], ...spans.slice(1).map(([from], i) => [spans[i][1] + 11, from - 1])];
    const count = wordsOf(patched).length;
    fc.assert(
      fc.property(fc.nat({ max: count - 1 }), fc.constantFrom("from", "to"), fc.nat({ max: gaps.length - 1 }), fc.double({ min: 0, max: 1, noNaN: true }), (which, end, gap, where) => {
        const json = copy(patched);
        const token = json.transcription.flatMap((s) => s.tokens).filter((t) => wordsOf({ transcription: [{ tokens: [t] }] }).length)[which];
        const [lo, hi] = gaps[gap];
        const at = Math.round(lo + where * (hi - lo));
        // Only the one end moves, and the word stays the right way round, so nothing but that end is wrong.
        if (end === "from" ? at > token.offsets.to : at < token.offsets.from) return;
        token.offsets = { ...token.offsets, [end]: at };
        expect(checkFiltered(json, opts)).toEqual(expect.arrayContaining([expect.stringMatching(/not inside a stretch/)]));
      }),
      { numRuns: 200 },
    );
  });

  it("lets a mapped word end up to 10 ms past its stretch, as the engine keeps tokens at least 1 cs long", () => {
    const json = copy(patched);
    const last = json.transcription.flatMap((s) => s.tokens).filter((t) => wordsOf({ transcription: [{ tokens: [t] }] }).length).at(-1);
    const end = json.speech.spans.at(-1)[1];
    last.offsets = { from: end, to: end + 10 };
    expect(checkFiltered(json, opts)).toEqual([]);
    last.offsets = { from: end + 1, to: end + 10 };
    expect(checkFiltered(json, opts)).toEqual([expect.stringMatching(/not inside a stretch/)]);
  });

  it("fails a speech block the app would not read", () => {
    const broken = [
      (j) => (j.speech.found = false),
      (j) => (j.speech.spans = []),
      (j) => (j.speech.spans[1] = [j.speech.spans[1][1], j.speech.spans[1][0]]),
      (j) => (j.speech.spans[1] = [1000, 2000]),
      (j) => (j.speech.filter = "ggml-silero-v5.1.2.bin"),
      (j) => (j.result.language = null),
    ];
    for (const breakIt of broken) {
      const json = copy(patched);
      breakIt(json);
      expect(checkFiltered(json, opts), String(breakIt)).not.toEqual([]);
    }
  });
});

describe("proof 2: music after the speech in the same run, with the filter", () => {
  it("passes what the patched engine wrote", () => {
    expect(checkNoSpeech(fixture("filtered-music.json"), { filter: FILTER })).toEqual([]);
  });

  it("fails an engine that keeps the previous file's spans and language (1.9.2 without the batch reset)", () => {
    const stale = fixture("no-batch-clear-music.json");
    expect(checkNoSpeech(stale, { filter: FILTER })).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/found is not false/),
        expect.stringMatching(/spans holds/),
        expect.stringMatching(/language is "en"/),
      ]),
    );
  });

  it("fails sentences, a language or a missing speech block", () => {
    const music = fixture("filtered-music.json");
    expect(checkNoSpeech({ ...music, transcription: [{ text: " la la" }] }, { filter: FILTER })).not.toEqual([]);
    expect(checkNoSpeech({ ...music, result: { language: "si" } }, { filter: FILTER })).not.toEqual([]);
    const { speech: _gone, ...unpatched } = music;
    expect(checkNoSpeech(unpatched, { filter: FILTER })).toEqual([expect.stringMatching(/no speech block/)]);
  });
});

describe("the control: the unpatched engine must show the bug", () => {
  it("passes when the unpatched engine's first word is early, and fails when the run cannot tell them apart", () => {
    expect(checkControl(fixture("control-speech.json"), { leadMs })).toEqual([]);
    expect(checkControl(fixture("filtered-speech.json"), { leadMs })).toEqual(
      expect.arrayContaining([expect.stringMatching(/speech block/), expect.stringMatching(/cannot tell/)]),
    );
  });
});
