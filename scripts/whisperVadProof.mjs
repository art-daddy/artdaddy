// The voice filter's proof on a BUILT whisper-cli (art-daddy/backlog#318). The patch step in a workflow says only that
// it ran; this reads what the engine it built writes (test-authoring rule 10). Every workflow that builds the engine
// runs it on the file it built, with whisper.cpp's own jfk.wav:
//   1. jfk.wav with 20 s of silence in front, run with the filter: the first word at 20 s or later, every word inside a
//      stretch the filter heard as voice, and those stretches in the `speech` block.
//   2. 10 s of synthetic music, in the same run after the speech: `speech.found` false, no spans, no sentences and
//      language null (the unpatched engine writes "en", or the previous file's language).
//   3. Without the filter, all three files give byte-identical JSON from this engine and from the same sources built
//      without the patch.
//   4. The filter's own time (whisper's "vad time") is at most a fifth of the audio's length: a tripwire for the filter
//      taking many times real time, as whisper.cpp's own 4 threads did on a 3-core runner.
//   5. --vad-spans-only on the same two files in one run: for each, the very speech block --vad wrote, nothing decoded
//      and the whisper model never loaded.
// And a control: the unpatched engine run with the filter must put the first word before 20 s. If it does not, this
// run cannot tell a patched engine from an unpatched one, and the proof fails rather than pass on nothing.
// The filter runs at the engine's own defaults (--vad -vm): this proves the engine's JSON, not the app's settings.
//
//   node scripts/whisperVadProof.mjs --engine <patched whisper-cli> --reference <unpatched whisper-cli>
//     --model <ggml model> --filter <ggml-silero model> --speech <whisper.cpp/samples/jfk.wav> --out <dir>
//     [--library <the engine's whisper.dll>]
// Writes <dir>/proof.json and exits non-zero when any check fails.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

export const RATE = 16000;
/** The silence put in front of the speech, and so the earliest time its first word may have. */
export const LEAD_S = 20;
export const MUSIC_S = 10;
/** whisper_full_get_token_t1 keeps a mapped token at least one centisecond long, which can end it past its span. */
const SNAP_MS = 10;

/** The samples of a 16-bit PCM mono WAV at 16 kHz (whisper's own input), or an error saying what it is instead. */
export function readPcm16Wav(bytes) {
  if (bytes.length < 12 || bytes.toString("ascii", 0, 4) !== "RIFF" || bytes.toString("ascii", 8, 12) !== "WAVE")
    throw new Error("not a RIFF/WAVE file");
  let format;
  for (let at = 12; at + 8 <= bytes.length; ) {
    const id = bytes.toString("ascii", at, at + 4);
    const size = bytes.readUInt32LE(at + 4);
    if (id === "fmt ")
      format = { tag: bytes.readUInt16LE(at + 8), channels: bytes.readUInt16LE(at + 10), rate: bytes.readUInt32LE(at + 12), bits: bytes.readUInt16LE(at + 22) };
    if (id === "data") {
      if (!format || format.tag !== 1 || format.channels !== 1 || format.rate !== RATE || format.bits !== 16)
        throw new Error(`expected 16-bit PCM mono at ${RATE} Hz, got ${JSON.stringify(format ?? null)}`);
      const end = Math.min(bytes.length, at + 8 + size);
      const samples = new Int16Array(Math.floor((end - at - 8) / 2));
      for (let i = 0; i < samples.length; i++) samples[i] = bytes.readInt16LE(at + 8 + 2 * i);
      return samples;
    }
    at += 8 + size + (size % 2);
  }
  throw new Error("no data chunk");
}

/** A 16-bit PCM mono WAV at 16 kHz holding `samples`. */
export function pcm16Wav(samples) {
  const out = Buffer.alloc(44 + 2 * samples.length);
  out.write("RIFF", 0, "ascii");
  out.writeUInt32LE(36 + 2 * samples.length, 4);
  out.write("WAVEfmt ", 8, "ascii");
  out.writeUInt32LE(16, 16);
  out.writeUInt16LE(1, 20);
  out.writeUInt16LE(1, 22);
  out.writeUInt32LE(RATE, 24);
  out.writeUInt32LE(2 * RATE, 28);
  out.writeUInt16LE(2, 32);
  out.writeUInt16LE(16, 34);
  out.write("data", 36, "ascii");
  out.writeUInt32LE(2 * samples.length, 40);
  for (let i = 0; i < samples.length; i++) out.writeInt16LE(samples[i], 44 + 2 * i);
  return out;
}

export function withSilenceBefore(samples, seconds) {
  const out = new Int16Array(Math.round(seconds * RATE) + samples.length);
  out.set(samples, out.length - samples.length);
  return out;
}

/** The music of src/tools/speechMusic.smoke.e2e.ts (an arpeggio, a bass line, a kick and hats), with no voice in it. Its
 *  noise comes from a fixed seed, so every run hears the same music. */
export function syntheticMusic(seconds) {
  const out = new Int16Array(Math.round(seconds * RATE));
  const mod = (a, b) => a - b * Math.floor(a / b);
  let seed = 0x2545f491;
  const random = () => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return seed / 2 ** 32;
  };
  for (let i = 0; i < out.length; i++) {
    const t = i / RATE;
    const v =
      0.18 * Math.sin(2 * Math.PI * t * 440 * 2 ** ((mod(Math.floor(t * 4), 4) * 4) / 12)) +
      0.25 * Math.sin(2 * Math.PI * t * 110 * 2 ** ((mod(Math.floor(t / 2), 4) * 5) / 12)) +
      0.5 * Math.sin(2 * Math.PI * t * 55) * Math.exp(-mod(t, 0.5) * 18) +
      0.06 * (random() - 0.5) * Math.exp(-mod(t + 0.25, 0.5) * 50);
    out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
  }
  return out;
}

/** The words of an engine's JSON in order, with their times in ms: tokens that carry times, without the engine's own
 *  markers ([_BEG_], [_TT_150] ...) and without empty text. */
export function wordsOf(json) {
  const words = [];
  for (const segment of json?.transcription ?? [])
    for (const token of segment?.tokens ?? []) {
      const text = String(token?.text ?? "");
      if (!token?.offsets || /^\[_.*\]$/.test(text.trim()) || text.trim() === "") continue;
      words.push({ text, from: token.offsets.from, to: token.offsets.to });
    }
  return words;
}

const spoken = (json) =>
  (json?.transcription ?? []).map((segment) => segment?.text ?? "").join(" ").toLowerCase().replace(/[^a-z]/g, "");

/** What is wrong with the `speech` block: its shape as the app reads it (src/tools/speechVoiceFilter.ts). */
function speechProblems(json, filter) {
  const speech = json?.speech;
  if (!speech || typeof speech !== "object" || Array.isArray(speech)) return ["no speech block: an engine without the patch"];
  const problems = [];
  if (speech.filter !== filter) problems.push(`speech.filter is ${JSON.stringify(speech.filter)}, not ${JSON.stringify(filter)}`);
  if (typeof speech.found !== "boolean") problems.push("speech.found is not true or false");
  if (!Array.isArray(speech.spans)) return [...problems, "speech.spans is not a list"];
  let end = -Infinity;
  for (const span of speech.spans) {
    const ok = Array.isArray(span) && span.length === 2 && span.every(Number.isInteger) && 0 <= span[0] && span[0] <= span[1];
    if (!ok) problems.push(`speech.spans holds ${JSON.stringify(span)}, not [from_ms, to_ms]`);
    else if (span[0] < end) problems.push(`speech.spans ${JSON.stringify(span)} overlaps or precedes the span before it`);
    else end = span[1];
  }
  if (speech.found !== speech.spans.length > 0) problems.push(`speech.found is ${speech.found} with ${speech.spans.length} spans`);
  return problems;
}

/** Proof 1: the speech after `leadMs` of silence, run with the filter. */
export function checkFiltered(json, { filter, leadMs, expected = "asknotwhatyourcountry" }) {
  const problems = speechProblems(json, filter);
  if (problems.length) return problems;
  const { found, spans } = json.speech;
  if (!found) return ["the filter heard no voice in the speech"];
  if (typeof json.result?.language !== "string" || !json.result.language) problems.push(`result.language is ${JSON.stringify(json.result?.language)}`);
  if (!spoken(json).includes(expected)) problems.push(`the transcript does not hold "${expected}"`);
  const words = wordsOf(json);
  if (!words.length) return [...problems, "no word carries a time"];
  if (!(words[0].from >= leadMs)) problems.push(`the first word "${words[0].text.trim()}" starts at ${words[0].from} ms, before the voice at ${leadMs} ms`);
  const inside = (t, slack) => spans.some(([from, to]) => from <= t && t <= to + slack);
  for (const word of words) {
    if (!(word.from <= word.to)) problems.push(`"${word.text.trim()}" ends (${word.to} ms) before it starts (${word.from} ms)`);
    if (!inside(word.from, 0) || !inside(word.to, SNAP_MS))
      problems.push(`"${word.text.trim()}" (${word.from}-${word.to} ms) is not inside a stretch the filter heard as voice`);
  }
  return problems;
}

/** Proof 2: music with no voice, run with the filter (after a file with speech in the same run). */
export function checkNoSpeech(json, { filter }) {
  const problems = speechProblems(json, filter);
  if (problems.length) return problems;
  if (json.speech.found !== false) problems.push("speech.found is not false");
  if (json.speech.spans.length) problems.push(`speech.spans holds ${JSON.stringify(json.speech.spans)}: the previous file's?`);
  if (!Array.isArray(json.transcription) || json.transcription.length) problems.push(`${json.transcription?.length} sentences were written`);
  if (json.result?.language !== null) problems.push(`result.language is ${JSON.stringify(json.result?.language)}, not null`);
  return problems;
}

/** The control: the unpatched engine with the filter must show the bug the patch fixes. */
export function checkControl(json, { leadMs }) {
  const problems = [];
  if (json && "speech" in json) problems.push("the reference engine writes a speech block: it is not the unpatched build");
  const first = wordsOf(json)[0];
  if (!first) problems.push("the reference engine wrote no timed word");
  else if (first.from >= leadMs)
    problems.push(`the unpatched engine also puts the first word at ${first.from} ms, so this run cannot tell a patched engine from an unpatched one`);
  return problems;
}

/** The most of the audio's own length the filter may take on a CI runner: not the lab's measure (3% on a quiet PC), a
 *  tripwire. With whisper.cpp's own 4 threads it took 5.5 times the audio's length on the 3-core macOS runner. */
export const MAX_FILTER_SHARE = 0.2;

/** The filter's own time in an engine's log: whisper.cpp prints "vad time = <ms> ms" after each file, adding up over a
 *  run, so the last one is the run's total. Null when the log has none. */
export function filterTimeMs(log) {
  const times = [...String(log).matchAll(/vad time = ([0-9.]+) ms processing \d+ samples/g)].map((m) => Number(m[1]));
  return times.length ? times[times.length - 1] : null;
}

/** The filter's own time over a run against the length of the audio it was given. */
export function checkFilterTime(log, audioSeconds, maxShare = MAX_FILTER_SHARE) {
  const ms = filterTimeMs(log);
  if (ms === null) return ["the engine's log says nothing about the filter's time"];
  if (!(ms <= maxShare * audioSeconds * 1000))
    return [`the filter alone took ${(ms / 1000).toFixed(1)} s for ${audioSeconds.toFixed(1)} s of audio, more than ${Math.round(maxShare * 100)}% of it`];
  return [];
}

const sameSpeech = (a, b) => JSON.stringify(a) === JSON.stringify(b);

/** Check 5, --vad-spans-only on the speech and then the music in one run: for each, exactly the speech block the --vad
 *  run wrote for the same file, nothing decoded (no sentences, no language, and the whisper model never loaded). */
export function checkSpansOnly({ speech, music, log }, { filter, filtered }) {
  const problems = [];
  for (const [name, json, cutter] of [["speech", speech, filtered.speech], ["music", music, filtered.music]]) {
    const shape = speechProblems(json, filter);
    if (shape.length) problems.push(...shape.map((p) => `${name}: ${p}`));
    else if (!sameSpeech(json.speech, cutter?.speech)) problems.push(`${name}: the spans differ from what --vad wrote for it`);
    if (json && ("transcription" in json || "result" in json)) problems.push(`${name}: it decoded the audio`);
  }
  if (speech?.speech?.found !== true) problems.push("speech: the filter heard no voice in the speech");
  if (/loading model from/.test(String(log))) problems.push("it loaded the whisper model");
  return problems;
}

const sha256 = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");

function parseArgs(argv) {
  const opts = {};
  for (let i = 0; i < argv.length; i += 2) {
    if (!argv[i].startsWith("--") || argv[i + 1] === undefined) throw new Error(`unexpected argument ${argv[i]}`);
    opts[argv[i].slice(2)] = resolve(argv[i + 1]);
  }
  for (const need of ["engine", "reference", "model", "filter", "speech", "out"])
    if (!opts[need]) throw new Error(`--${need} is required`);
  return opts;
}

/** One engine run over `files` ([input wav, output base] pairs): the JSON it wrote for each, as bytes, and its log. */
function run(exe, label, args, files, out) {
  const argv = ["-t", "4", "-l", "auto", "-ojf", ...args, ...files.flatMap(([wav]) => ["-f", wav]), ...files.flatMap(([, base]) => ["-of", base])];
  const started = Date.now();
  // The cwd is the engine's own folder: the Windows build loads its DLLs from there.
  const result = spawnSync(exe, argv, { cwd: dirname(exe), encoding: "utf8", timeout: 15 * 60_000 });
  const log = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  writeFileSync(join(out, `${label}.log`), `${exe} ${argv.join(" ")}\n\n${log}`);
  if (result.error || result.status !== 0)
    throw new Error(`${label}: the engine failed (${result.error?.message ?? `exit ${result.status}`}); see ${label}.log\n${(result.stderr ?? "").slice(-2000)}`);
  console.log(`[vad-proof] ${label}: ${((Date.now() - started) / 1000).toFixed(1)} s`);
  return { json: files.map(([, base]) => readFileSync(`${base}.json`)), log };
}

function main(opts) {
  const { engine, reference, model, filter, speech, out, library } = opts;
  for (const path of [engine, reference, model, filter, speech, ...(library ? [library] : [])])
    if (!existsSync(path)) throw new Error(`not found: ${path}`);
  mkdirSync(out, { recursive: true });
  const leadMs = LEAD_S * 1000;
  const padded = join(out, "speech-after-20s.wav");
  const music = join(out, "music-10s.wav");
  const paddedSamples = withSilenceBefore(readPcm16Wav(readFileSync(speech)), LEAD_S);
  writeFileSync(padded, pcm16Wav(paddedSamples));
  writeFileSync(music, pcm16Wav(syntheticMusic(MUSIC_S)));
  const name = basename(filter);
  const vad = ["--vad", "-vm", filter, "-m", model];
  const plain = ["-m", model];

  const filteredRun = run(engine, "filtered", vad, [[padded, join(out, "filtered-speech")], [music, join(out, "filtered-music")]], out);
  const [vadSpeech, vadMusic] = filteredRun.json;
  const spansRun = run(engine, "spans-only", ["--vad-spans-only", "-vm", filter, "-m", model], [[padded, join(out, "spans-speech")], [music, join(out, "spans-music")]], out);
  const [control] = run(reference, "control", vad, [[padded, join(out, "control-speech")]], out).json;
  const inputs = [["jfk", speech], ["speech-after-20s", padded], ["music-10s", music]];
  const before = run(reference, "unfiltered-reference", plain, inputs.map(([n, wav]) => [wav, join(out, `reference-${n}`)]), out).json;
  const after = run(engine, "unfiltered-engine", plain, inputs.map(([n, wav]) => [wav, join(out, `engine-${n}`)]), out).json;

  const filtered = JSON.parse(vadSpeech.toString("utf8"));
  const silent = JSON.parse(vadMusic.toString("utf8"));
  const filteredSeconds = paddedSamples.length / RATE + MUSIC_S;
  const checks = {
    speechAfterSilence: checkFiltered(filtered, { filter: name, leadMs }),
    musicHasNoSpeech: checkNoSpeech(silent, { filter: name }),
    unfilteredUnchanged: inputs.flatMap(([n], i) => {
      if (!before[i].equals(after[i])) return [`${n}: the JSON without the filter differs from the unpatched engine's`];
      return wordsOf(JSON.parse(before[i].toString("utf8"))).length || n === "music-10s" ? [] : [`${n}: no timed words to compare`];
    }),
    controlShowsTheBug: checkControl(JSON.parse(control.toString("utf8")), { leadMs }),
    filterTime: checkFilterTime(filteredRun.log, filteredSeconds),
    spansOnly: [
      ...checkSpansOnly(
        { speech: JSON.parse(spansRun.json[0].toString("utf8")), music: JSON.parse(spansRun.json[1].toString("utf8")), log: spansRun.log },
        { filter: name, filtered: { speech: filtered, music: silent } },
      ),
      ...checkFilterTime(spansRun.log, filteredSeconds),
    ],
  };
  const ok = Object.values(checks).every((problems) => problems.length === 0);
  const words = wordsOf(filtered);
  const proof = {
    version: 1,
    ok,
    checks,
    executableSha256: sha256(engine),
    ...(library ? { librarySha256: sha256(library) } : {}),
    referenceSha256: sha256(reference),
    filter: { file: name, sha256: sha256(filter) },
    model: { file: basename(model), sha256: sha256(model) },
    seen: {
      speechAfterSilence: {
        spans: filtered.speech?.spans,
        language: filtered.result?.language,
        firstWord: words[0] ?? null,
        controlFirstWord: wordsOf(JSON.parse(control.toString("utf8")))[0] ?? null,
      },
      music: { speech: silent.speech, language: silent.result?.language, sentences: silent.transcription?.length },
      filterTime: { ms: filterTimeMs(filteredRun.log), audioSeconds: filteredSeconds },
      spansOnly: {
        speech: JSON.parse(spansRun.json[0].toString("utf8")).speech ?? null,
        music: JSON.parse(spansRun.json[1].toString("utf8")).speech ?? null,
        filterMs: filterTimeMs(spansRun.log),
      },
    },
  };
  writeFileSync(join(out, "proof.json"), `${JSON.stringify(proof, null, 2)}\n`);
  console.log(JSON.stringify(proof, null, 2));
  for (const [check, problems] of Object.entries(checks))
    console.log(`[vad-proof] ${check}: ${problems.length ? `FAILED\n  ${problems.join("\n  ")}` : "ok"}`);
  return ok;
}

if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"))) {
  if (!main(parseArgs(process.argv.slice(2)))) process.exit(1);
}
