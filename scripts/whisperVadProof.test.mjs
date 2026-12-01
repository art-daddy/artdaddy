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
  checkFilterTime,
  checkFiltered,
  checkNoSpeech,
  checkSpansOnly,
  filterTimeMs,
  LEAD_S,
  MAX_FILTER_SHARE,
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
    expect(() => readPcm16Wav(at(20, (b, o) => b.writeUInt16LE(3, o)))).toThrow(/PCM/);
    expect(() => readPcm16Wav(at(22, (b, o) => b.writeUInt16LE(2, o)))).toThrow(/mono/);
    expect(() => readPcm16Wav(at(24, (b, o) => b.writeUInt32LE(44100, o)))).toThrow(/16000/);
    expect(() => readPcm16Wav(at(34, (b, o) => b.writeUInt16LE(8, o)))).toThrow(/16-bit/);
    expect(() => readPcm16Wav(at(12, (b, o) => b.write("junk", o, "ascii")))).toThrow(/16-bit PCM mono/);
    expect(() => readPcm16Wav(at(0, (b, o) => b.write("RIFX", o, "ascii")))).toThrow(/RIFF/);
    expect(() => readPcm16Wav(at(8, (b, o) => b.write("AVI ", o, "ascii")))).toThrow(/RIFF/);
    expect(() => readPcm16Wav(wav.subarray(0, 11))).toThrow(/RIFF/);
    expect(() => readPcm16Wav(wav.subarray(0, 40))).toThrow(/no data chunk/);
    expect(() => readPcm16Wav(Buffer.from("not a wav file at all"))).toThrow(/RIFF/);
  });

  // jfk.wav itself carries a LIST chunk before its samples; a chunk of odd size is followed by a pad byte.
  it("finds the samples after other chunks, and keeps to the bytes the file has", () => {
    const wav = pcm16Wav(Int16Array.from([1, -2, 3, -4]));
    const list = Buffer.concat([Buffer.from("LIST"), Buffer.from([5, 0, 0, 0]), Buffer.from("INFOx"), Buffer.from([0])]);
    const withList = Buffer.concat([wav.subarray(0, 36), list, wav.subarray(36)]);
    expect(Array.from(readPcm16Wav(withList))).toEqual([1, -2, 3, -4]);
    expect(Array.from(readPcm16Wav(wav.subarray(0, wav.length - 2)))).toEqual([1, -2, 3]);
  });

  it("writes a canonical header: what the sizes and rates say agrees with the samples", () => {
    fc.assert(
      fc.property(fc.nat({ max: 3000 }), (n) => {
        const wav = pcm16Wav(new Int16Array(n));
        expect([wav.toString("ascii", 0, 4), wav.toString("ascii", 8, 16), wav.toString("ascii", 36, 40)]).toEqual(["RIFF", "WAVEfmt ", "data"]);
        expect(wav.readUInt32LE(4)).toBe(wav.length - 8);
        expect(wav.readUInt32LE(16)).toBe(16);
        const [channels, rate, byteRate, blockAlign, bits] = [wav.readUInt16LE(22), wav.readUInt32LE(24), wav.readUInt32LE(28), wav.readUInt16LE(32), wav.readUInt16LE(34)];
        expect(blockAlign).toBe((channels * bits) / 8);
        expect(byteRate).toBe(rate * blockAlign);
        expect(wav.readUInt32LE(40)).toBe(wav.length - 44);
        expect(wav.readUInt32LE(40)).toBe(n * blockAlign);
      }),
      { numRuns: 30 },
    );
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

  it("makes the same audible music every time, with a kick on every half second", () => {
    const music = syntheticMusic(10);
    expect(music.length).toBe(10 * RATE);
    expect(syntheticMusic(10)).toEqual(music);
    const rms = (from, to) => {
      const part = music.subarray(Math.round(from * RATE), Math.round(to * RATE));
      return Math.sqrt(part.reduce((sum, v) => sum + (v / 32768) ** 2, 0) / part.length);
    };
    expect(rms(0, 10)).toBeGreaterThan(0.1);
    for (let beat = 0; beat < 20; beat++) expect(rms(beat / 2, beat / 2 + 0.05)).toBeGreaterThan(1.25 * rms(beat / 2 + 0.4, beat / 2 + 0.5));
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
      (j) => (j.speech.found = "yes"),
      (j) => (j.speech.spans = []),
      (j) => (j.speech.spans = "20320-22270"),
      (j) => (j.speech = [j.speech]),
      (j) => (j.speech.spans[1] = [j.speech.spans[1][1], j.speech.spans[1][0]]),
      (j) => (j.speech.spans[1] = [1000, 2000]),
      (j) => (j.speech.spans[1] = [23270, 24410, 25000]),
      (j) => (j.speech.spans[1] = [23270.5, 24410]),
      (j) => (j.speech.spans[0] = [-10, 22270]),
      (j) => (j.speech.spans[1] = "23270"),
      (j) => (j.speech.filter = "ggml-silero-v5.1.2.bin"),
      (j) => (j.result.language = null),
      (j) => (j.result.language = ""),
      (j) => delete j.result,
      (j) => (j.transcription = []),
      (j) => (j.transcription[0].text = " And so my fellow citizens"),
      (j) => j.transcription.forEach((s) => s.tokens.forEach((t) => delete t.offsets)),
      (j) => {
        const first = j.transcription[0].tokens.find((t) => wordsOf({ transcription: [{ tokens: [t] }] }).length);
        first.offsets = { from: first.offsets.to + 1, to: first.offsets.to };
      },
    ];
    for (const breakIt of broken) {
      const json = copy(patched);
      breakIt(json);
      expect(checkFiltered(json, opts), String(breakIt)).not.toEqual([]);
    }
  });

  it("accepts the edges: a first word exactly at the voice, a word exactly at a stretch's start, an empty stretch, stretches that touch", () => {
    const json = copy(patched);
    const words = json.transcription.flatMap((s) => s.tokens).filter((t) => wordsOf({ transcription: [{ tokens: [t] }] }).length);
    json.speech.spans[0][0] = leadMs;
    words[0].offsets = { from: leadMs, to: words[0].offsets.to };
    const third = json.speech.spans[2];
    const word = words.find((w) => w.offsets.from >= third[0] && w.offsets.from <= third[1]);
    word.offsets = { from: third[0], to: Math.max(word.offsets.to, third[0]) };
    json.speech.spans[1][0] = json.speech.spans[0][1];
    json.speech.spans.push([40000, 40000]);
    expect(checkFiltered(json, opts)).toEqual([]);
    expect(checkFiltered(json, { ...opts, leadMs: leadMs + 1 })).toEqual([expect.stringMatching(/first word/)]);
    const fromZero = copy(patched);
    fromZero.speech.spans[0][0] = 0;
    expect(checkFiltered(fromZero, opts)).toEqual([]);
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
    expect(checkNoSpeech({ ...music, transcription: undefined }, { filter: FILTER })).not.toEqual([]);
    expect(checkNoSpeech({ ...music, result: { language: "si" } }, { filter: FILTER })).not.toEqual([]);
    expect(checkNoSpeech({ ...music, result: undefined }, { filter: FILTER })).not.toEqual([]);
    const { speech: _gone, ...unpatched } = music;
    expect(checkNoSpeech(unpatched, { filter: FILTER })).toEqual([expect.stringMatching(/no speech block/)]);
  });
});

describe("the words a JSON holds", () => {
  it("are the timed tokens without the engine's markers, and nothing for JSON missing its parts", () => {
    const token = (text, from) => ({ text, offsets: { from, to: from + 10 } });
    const json = { transcription: [{ tokens: [token("[_BEG_]", 0), token(" Hi", 10), { text: " untimed" }, token(" ", 20), token("[_TT_150]", 30)] }, {}, { tokens: [{ offsets: { from: 5, to: 6 } }, token(" there", 40)] }] };
    expect(wordsOf(json).map((w) => [w.text, w.from])).toEqual([[" Hi", 10], [" there", 40]]);
    for (const empty of [undefined, null, {}, { transcription: [] }, { transcription: [{ tokens: [] }] }]) expect(wordsOf(empty)).toEqual([]);
  });
});

describe("the control: the unpatched engine must show the bug", () => {
  it("passes when the unpatched engine's first word is early, and fails when the run cannot tell them apart", () => {
    expect(checkControl(fixture("control-speech.json"), { leadMs })).toEqual([]);
    expect(checkControl(fixture("filtered-speech.json"), { leadMs })).toEqual(
      expect.arrayContaining([expect.stringMatching(/speech block/), expect.stringMatching(/cannot tell/)]),
    );
    const first = wordsOf(fixture("control-speech.json"))[0].from;
    expect(checkControl(fixture("control-speech.json"), { leadMs: first })).toEqual([expect.stringMatching(/cannot tell/)]);
    expect(checkControl({ transcription: [] }, { leadMs })).toEqual([expect.stringMatching(/no timed word/)]);
  });
});

describe("check 4: the filter's own time", () => {
  // Lines as whisper.cpp v1.9.2 printed them in CI: the same two files, the Windows runner (4 vCPUs) and the macOS
  // runner (3 vCPUs) with the engine's own 4 filter threads. The time adds up over a run.
  const windows = [
    "whisper_vad_detect_speech_no_reset: vad time = 87.65 ms processing 496000 samples",
    "whisper_vad_segments_from_probs: Final speech segments after filtering: 4",
    "whisper_vad_detect_speech_no_reset: vad time = 137.62 ms processing 160000 samples",
  ].join("\n");
  const mac = [
    "whisper_vad_detect_speech_no_reset: vad time = 169134.52 ms processing 496000 samples",
    "whisper_vad_detect_speech_no_reset: vad time = 224098.94 ms processing 160000 samples",
  ].join("\n");

  it("reads the run's total, the last time printed", () => {
    expect(filterTimeMs(windows)).toBe(137.62);
    expect(filterTimeMs(mac)).toBe(224098.94);
    expect(filterTimeMs("whisper_full: VAD is enabled, processing speech segments only")).toBeNull();
  });

  it("passes the Windows run and fails the macOS one, for the 41 s of audio both were given", () => {
    expect(checkFilterTime(windows, 41)).toEqual([]);
    expect(checkFilterTime(mac, 41)).toEqual([expect.stringMatching(/filter alone took 224\.1 s for 41\.0 s/)]);
    expect(checkFilterTime("no filter here", 41)).toEqual([expect.stringMatching(/says nothing/)]);
  });

  it("allows exactly the share and nothing over it", () => {
    const at = (ms) => `vad time = ${ms} ms processing 16000 samples`;
    expect(checkFilterTime(at(MAX_FILTER_SHARE * 10_000), 10)).toEqual([]);
    expect(checkFilterTime(at(MAX_FILTER_SHARE * 10_000 + 0.01), 10)).not.toEqual([]);
  });
});

describe("check 5: --vad-spans-only", () => {
  const filtered = { speech: fixture("filtered-speech.json"), music: fixture("filtered-music.json") };
  const run = (change = (r) => r) =>
    change({
      speech: { speech: structuredClone(filtered.speech.speech) },
      music: { speech: structuredClone(filtered.music.speech) },
      log: "whisper_vad_init_from_file_with_params: loading VAD model from 'ggml-silero-v6.2.0.bin'\nrun_vad_spans_only: saving output to 'spans-speech.json'",
    });
  const check = (r) => checkSpansOnly(r, { filter: FILTER, filtered });

  it("passes the very speech blocks --vad wrote, with nothing decoded", () => {
    expect(check(run())).toEqual([]);
  });

  it("fails other spans, a decode, the whisper model loaded, or no JSON at all", () => {
    expect(check(run((r) => ((r.speech.speech.spans[2][1] += 10), r)))).toEqual([expect.stringMatching(/speech: the spans differ/)]);
    expect(check(run((r) => ((r.music.speech = { ...r.speech.speech }), r)))).toEqual([expect.stringMatching(/music: the spans differ/)]);
    expect(check(run((r) => ((r.speech.transcription = []), r)))).toEqual([expect.stringMatching(/speech: it decoded/)]);
    expect(check(run((r) => ((r.music.result = { language: null }), r)))).toEqual([expect.stringMatching(/music: it decoded/)]);
    expect(check(run((r) => ((r.log += "\nwhisper_init_from_file_with_params_no_state: loading model from 'ggml-tiny.bin'"), r)))).toEqual([
      expect.stringMatching(/loaded the whisper model/),
    ]);
    expect(check(run((r) => ({ ...r, speech: undefined })))).toEqual(
      expect.arrayContaining([expect.stringMatching(/speech: no speech block/), expect.stringMatching(/heard no voice/)]),
    );
  });

  it("fails a speech block the app would not read, even one equal to what --vad wrote", () => {
    const broken = run((r) => ((r.speech.speech.found = "yes"), r));
    const alike = { speech: { speech: broken.speech.speech }, music: filtered.music };
    expect(checkSpansOnly(broken, { filter: FILTER, filtered: alike })).toEqual(expect.arrayContaining([expect.stringMatching(/found is not true or false/)]));
  });
});
