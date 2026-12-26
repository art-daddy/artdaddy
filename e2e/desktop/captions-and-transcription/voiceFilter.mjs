// The voice filter in the REAL app (art-daddy/backlog#318, #278; art-daddy/artdaddy#84): music, silence and noise
// with no voice are never transcribed or guessed as a language, and the replies say where there is no speech.
//
//   ARTDADDY_QA_OTHER_SPEECH=<a short non-English speech file> \
//   node --experimental-websocket e2e/desktop/captions-and-transcription/voiceFilter.mjs
//
// A person imports files (the app transcribes them in the background with the real engine and the speech model already
// on this PC), puts some on the timeline, and an outside assistant over MCP asks for the words, looks and captions.
// Judged on what the app KEPT (the transcripts in the app cache, the captions in internals/timeline.json), what it
// ANSWERED over MCP, and what it ASKED THE ENGINE to run: every whisper-cli launch the page submits to the job supervisor
// is recorded (its arguments, and how and when it ended) by a probe on the page's own IPC requests. Every wait is timed.
//
// Scenarios (the QA table of art-daddy/artdaddy#84), in two sessions of the app:
//   Part A, first, on its own (a reload that turns the filter off would change every row after it):
//   V12 one-word answers in room tone, "Yes." said as usual, and "Yes.", "No." and "Okay." said quickly (about 0.16 s
//       of voice each): kept as speech, with the word (the #84 review's finding 5)
//   V3w word-by-word captions (max_words 1) lose no more words with the filter than the same captions without it (the
//       review's finding 1)
//   V8b the switch goes off while a filtered run is in flight: a request after it is not answered from that run (finding 4)
//   V11 the page reloads while a decode runs: the next page keeps the transcript with the filter's record, and the next
//       file is still heard by the filter first (finding 2)
//   Part B, after a restart:
//   V1  music only (an audio file; the same music as 48 kHz stereo AAC, as the builder's real-engine smoke encodes it;
//       a music video): kept as no speech in ONE launch, the filter alone; no failure card; nothing remembered
//       (language, pace) that changes the next file
//   V2  the next speech file after the music: the filter, then ONE greedy decode, its language
//   V3  a music intro and outro around speech (20 s, speech, 20 s), placed later on the timeline: add_captions puts no
//       caption over the music and captions the first spoken word
//   V4  a long music intro (32.8 s) before speech: the language and the words are right
//   V5  over MCP: get_transcript names the no-speech clip; inspect_media gives the no-speech stretch in frames for a
//       clip_id and in seconds for a media_ref; add_captions on a music-only clip answers the no-speech sentence and
//       places nothing
//   V6  a batch with a music file between two speech files: the music skipped, both decoded, each in its own language
//   V7  speech with long pauses: words kept against the decode without the filter (the decode staging runs), counted;
//       captions across the pauses timed against it (a known residual: reported, not failed)
//   V8  the off-switch `speech_voice_filter`, served by the stand-in server: no filter launch, a transcript made with the
//       filter is not reused; on again, it is read again
//   V11b the page reloads while the filter's own launch runs: as V11
//   V10 close and reopen the project, and after a restart: the no-speech result is kept, no engine launch
//   V9  the filter cannot start (its model is not in the install): files are decoded as before, no failure card
//   V13 (art-daddy/backlog#325) speech in another language after 27 s of music: kept in its own language and script,
//       and add_captions captions it (also with that language named, from the kept words). The same file imported
//       together with an English one is reported, not judged: a run of two languages is decoded as before.
//   V14 (art-daddy/backlog#325) 2 minutes of music before that speech: the wait at most 20 % + 5 s over the same speech
//       without the intro, in the same session
//   T1, T2  how long the music and a 60 s speech file take from the start of transcription to the result
//
// What it needs:
// - Windows; this worktree's node_modules and generated Tauri folders, with the engine that has the voice filter patch
//   staged in src-tauri/binaries and src-tauri/resources/whisper, and the filter's model in src-tauri/resources/speech
//   (npm run fetch:sidecars). The report records the hash of every engine file the app ran.
// - The speech model already in the test builds' data folder (webdriver.mjs testDataRoot():
//   %APPDATA%\ArtDaddy-test\models on Windows), where this lane's test build looks for it. Never downloaded here.
// - The shell is built from this worktree under the export lane's own identity (../export/app.mjs: never the installed
//   app's); the page talks to scripts/qa/standInServer.mjs, which answers the build check and the switches, and refuses
//   everything else (sign-in routes included) with 503: no model, no vendor, no account.
// - MCP: only when THIS app holds port 19787 (no other program's tools are ever called); local tools only, a paid tool
//   is refused before anything is sent. Otherwise the MCP rows are reported "not run".
// - V6's other language: ARTDADDY_QA_OTHER_SPEECH names a short speech file in a language other than English (its
//   language code in ARTDADDY_QA_OTHER_LANGUAGE, default "ja"). Without it the batch runs with English twice and "each
//   in its own language" is reported "not run". Everything else is generated here: the music by ffmpeg's aevalsrc (the
//   #278 recipe), the speech by the system's own voice (System.Speech), the room tone by anoisesrc.
// - ARTDADDY_QA_GATE: optional command whose first line of output is kept beside each time (a busy-PC check).
// - ARTDADDY_QA_VAD_ONLY=V9: only V9 and V10 after a restart (a project with the music, then a start without the filter's model).
// - ARTDADDY_QA_VAD_ONLY=A: Part A only. ARTDADDY_QA_VAD_ONLY=V11b: only the reload during the filter's own launch, in a
//   fresh session. ARTDADDY_QA_VAD_ONLY=V13 or V14: only that row, in a fresh session.
// - V13 and V14 also need ARTDADDY_QA_OTHER_SPEECH (without it they are "not run"). voiceFilterQa.mjs fetches it, and
//   the speech model, for a machine that has neither.
// - One real-app run at a time on a shared PC: run it inside the PC's real-app slot or lock. It refuses to start
//   while another ArtDaddy runs.
// - Projects are named `sweep_qa-export vad84 …` and removed through the app at the end.
//
// Not a `*.desktop.mjs` on purpose (as ./run.mjs): it needs the speech model and a free MCP port.
// Output: reports/qa/voice-filter/run-<stamp>/report.json, one timing line per wait (e2e/lib/timing.mjs). Exit code 1
// when a check failed that is not a known bug.
import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";

import { record } from "../../lib/timing.mjs";
import { projectsRoot, testDataRoot } from "../webdriver.mjs";
import {
  App,
  buildShell,
  IDENTIFIER,
  otherAppsRunning,
  root,
  startPage,
  targetDir,
} from "../export/app.mjs";
import {
  importFiles,
  newProject,
  openMenu,
  place,
  removeProjects,
  savedTimeline,
  sleep,
} from "../export/journey.mjs";

const stamp = new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);
const runDir = path.join(root, "reports", "qa", "voice-filter", `run-${stamp}`);
const mediaDir = path.join(runDir, "media");
mkdirSync(mediaDir, { recursive: true });
process.env.ARTDADDY_TIMING_FILE ??= path.join(runDir, "timing.jsonl");

const MODEL = path.join(testDataRoot(), "models", "ggml-small.bin");
const CACHE = path.join(process.env.LOCALAPPDATA ?? "", IDENTIFIER, "cache", "transcripts");
const STAND_IN_PORT = Number(process.env.ARTDADDY_QA_VAD_API_PORT || 8297);
const FLAGS_FILE = path.join(runDir, "flags.json");
const OTHER = process.env.ARTDADDY_QA_OTHER_SPEECH || "";
const OTHER_LANGUAGE = process.env.ARTDADDY_QA_OTHER_LANGUAGE || "ja";
/** The filter's model where the dev build's install keeps it (the resource the app resolves). */
const FILTER_MODEL = path.join(
  targetDir(),
  "debug",
  "resources",
  "speech",
  "ggml-silero-v6.2.0.bin",
);
const FILTER_MODEL_HIDDEN = `${FILTER_MODEL}.qa-hidden`;

const report = {
  lane: "e2e/desktop/captions-and-transcription/voiceFilter.mjs",
  started: new Date().toISOString(),
  build: {},
  engine: {},
  checks: [],
  knownBugs: [],
  notRun: [],
  times: {},
  launches: {},
  replies: {},
};
const check = (name, ok, detail = "", bug = null) => {
  report.checks.push({ name, ok: !!ok, detail, ...(bug ? { bug } : {}) });
  if (!ok && bug) report.knownBugs.push({ bug, name, detail });
  console.log(
    `${ok ? "PASS" : bug ? "KNOWN BUG" : "FAIL"} ${name}${detail ? `: ${detail}` : ""}${!ok && bug ? ` (${bug})` : ""}`,
  );
};
const info = (name, detail) => {
  report.checks.push({ name, info: true, detail });
  console.log(`INFO ${name}: ${typeof detail === "string" ? detail : JSON.stringify(detail)}`);
};
function gateReading() {
  const cmd = process.env.ARTDADDY_QA_GATE;
  if (!cmd) return null;
  const r = spawnSync("powershell", ["-NoProfile", "-Command", cmd], { encoding: "utf8" });
  return (r.stdout || r.stderr || "").trim().split(/\r?\n/)[0] ?? null;
}
const time = (scenario, ms) => {
  const gate = gateReading();
  report.times[scenario] = { ms, gate };
  record(scenario, ms);
  console.log(`TIME ${scenario}: ${ms} ms${gate ? ` [${gate}]` : ""}`);
};
const git = (...a) => spawnSync("git", ["-C", root, ...a], { encoding: "utf8" }).stdout.trim();
const sha256 = (file) => createHash("sha256").update(readFileSync(file)).digest("hex");
const words = (text) =>
  String(text)
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s']/gu, " ")
    .split(/\s+/)
    .filter(Boolean);
/** Of `expected`, how many `got` holds in order (a longest common subsequence). */
function inOrder(expected, got) {
  const dp = Array.from({ length: expected.length + 1 }, () => new Array(got.length + 1).fill(0));
  for (let i = 1; i <= expected.length; i++)
    for (let j = 1; j <= got.length; j++)
      dp[i][j] =
        expected[i - 1] === got[j - 1]
          ? dp[i - 1][j - 1] + 1
          : Math.max(dp[i - 1][j], dp[i][j - 1]);
  return dp[expected.length][got.length];
}

// ── the inputs ───────────────────────────────────────────────────────────────────────────────────────────────────────

const FFMPEG = path.join(
  root,
  "src-tauri",
  "binaries",
  "artdaddy-ffmpeg-x86_64-pc-windows-msvc.exe",
);
const FFPROBE = path.join(
  root,
  "src-tauri",
  "binaries",
  "artdaddy-ffprobe-x86_64-pc-windows-msvc.exe",
);
/** The #278 music (src/tools/speechMusic.smoke.e2e.ts): an arpeggio, a bass line, a kick and hats, no voice. */
const MUSIC =
  "0.18*sin(2*PI*t*440*pow(2,mod(floor(t*4),4)*4/12))" +
  "+0.25*sin(2*PI*t*110*pow(2,mod(floor(t/2),4)*5/12))" +
  "+0.5*sin(2*PI*t*55)*exp(-mod(t,0.5)*18)" +
  "+0.06*(random(0)-0.5)*exp(-mod(t+0.25,0.5)*50)";
/** V14: the length of a stream's "starting soon" intro. */
const LONG_INTRO_S = 120;
const SOUP =
  "Good morning, and welcome back to the channel. Today we are making a simple vegetable soup that takes about " +
  "thirty minutes from start to finish. First, wash two carrots, one onion, and a handful of green beans. Cut the " +
  "carrots into thin rounds and chop the onion into small pieces. Warm a spoon of olive oil in a large pot over " +
  "medium heat. Add the onion and stir it for about four minutes, until it turns soft and golden. Now add the carrots " +
  "and the beans, and cook them for another three minutes. Pour in one litre of water, add a pinch of salt and a " +
  "little black pepper, and bring everything to a gentle boil.";
const SIXTY =
  "This is a recording about the old harbour of a small town by the sea. Every morning the fishing boats leave before " +
  "sunrise, and they come back in the early afternoon with their nets full. The market opens at two o'clock, and by " +
  "three most of the fish has been sold to the restaurants along the front. Visitors like to walk along the stone wall " +
  "and watch the gulls circle over the water. In summer the town holds a festival with music, food and a race between " +
  "rowing boats. The race starts at the lighthouse and ends at the bridge, and the whole town comes out to watch it. " +
  "In winter the harbour is quiet, the cafes close early, and only a few boats go out when the weather allows it. " +
  "People who live here say that the town has two different lives, one for the warm months and one for the cold. " +
  "The old fish market was restored ten years ago and now holds a small museum about the harbour, with photographs, " +
  "models of boats and the tools the fishermen used. Entry is free on Sundays, and the museum shop sells local honey.";
const BURSTS = [
  "Good afternoon and welcome. This is a short recording made to test how speech is found in long files.",
  "The weather today will be dry and bright. A light wind will blow from the west, and the evening will be cool.",
  "Please remember to switch off the lights when you leave the room. The last person out should also lock the door.",
  "Thank you for listening. We will be back next week with more news from around the town.",
];
/** Room tone between the bursts (seconds): the S4 shape, shorter. */
const PAUSES = [2, 12, 25, 8, 3];

function ff(args, what) {
  const r = spawnSync(FFMPEG, ["-y", "-v", "error", ...args], { encoding: "utf8" });
  if (r.status !== 0) throw new Error(`ffmpeg (${what}): ${r.stderr}`);
}
function duration(file) {
  const r = spawnSync(
    FFPROBE,
    ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", file],
    { encoding: "utf8" },
  );
  return Number(r.stdout.trim());
}
/** Where the voice in a spoken file starts and ends (seconds), from ffmpeg's silence detection. */
function voiceBounds(file) {
  const r = spawnSync(
    FFMPEG,
    ["-v", "info", "-i", file, "-af", "silencedetect=noise=-40dB:d=0.05", "-f", "null", "-"],
    { encoding: "utf8" },
  );
  const log = r.stderr ?? "";
  const ends = [...log.matchAll(/silence_end: ([\d.]+)/g)].map((m) => Number(m[1]));
  const starts = [...log.matchAll(/silence_start: (-?[\d.]+)/g)].map((m) => Number(m[1]));
  const total = duration(file);
  const onset = starts.length && starts[0] <= 0.01 && ends.length ? ends[0] : 0;
  const lastStart = starts.length ? starts[starts.length - 1] : total;
  const offset = lastStart > onset ? lastStart : total;
  return { onset, offset, total };
}
function speak(text, out, rate = 0) {
  const wav = `${out}.sapi.wav`;
  const script =
    "Add-Type -AssemblyName System.Speech; " +
    "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; " +
    "try { $s.SelectVoice('Microsoft Zira Desktop') } catch {}; " +
    `$s.Rate = ${Number(rate) || 0}; ` +
    "$s.SetOutputToWaveFile($env:ART_OUT); $s.Speak($env:ART_TEXT); $s.Dispose()";
  const r = spawnSync("powershell", ["-NoProfile", "-NonInteractive", "-Command", script], {
    env: { ...process.env, ART_TEXT: text, ART_OUT: wav },
    windowsHide: true,
    encoding: "utf8",
  });
  if (r.status !== 0 || !existsSync(wav)) throw new Error(`System.Speech: ${r.stderr}`);
  ff(["-i", wav, "-ar", "16000", "-ac", "1", out], "speech to 16 kHz");
  return out;
}
function music(out, seconds) {
  ff(["-f", "lavfi", "-i", `aevalsrc='${MUSIC}':s=16000:d=${seconds}`, "-ac", "1", out], "music");
  return out;
}
function roomTone(out, seconds) {
  ff(
    [
      "-f",
      "lavfi",
      "-i",
      `anoisesrc=color=pink:amplitude=0.004:duration=${seconds}:sample_rate=16000`,
      "-ac",
      "1",
      out,
    ],
    "room tone",
  );
  return out;
}
function concat(out, parts) {
  const inputs = parts.flatMap((p) => ["-i", p]);
  const graph =
    parts
      .map((_, i) => `[${i}:a]aformat=sample_rates=16000:channel_layouts=mono[a${i}]`)
      .join(";") +
    `;${parts.map((_, i) => `[a${i}]`).join("")}concat=n=${parts.length}:v=0:a=1[out]`;
  ff([...inputs, "-filter_complex", graph, "-map", "[out]", out], "concat");
  return out;
}
/** A copy with this run's stamp in its metadata: its own identity, so nothing an earlier run kept answers for it. */
function stamped(src, name, extra = []) {
  const out = path.join(mediaDir, name);
  ff(["-i", src, ...extra, "-metadata", `comment=qa vad84 ${stamp} ${name}`, out], `stamp ${name}`);
  return out;
}

/** Every input of the run, made from the recipes. Times in seconds of each file. */
function makeInputs() {
  const work = path.join(mediaDir, "parts");
  mkdirSync(work, { recursive: true });
  const p = (n) => path.join(work, n);
  const soup = speak(SOUP, p("soup.wav"));
  const soupVoice = voiceBounds(soup);
  const inputs = {};
  inputs.speech60 = { file: stamped(speak(SIXTY, p("sixty.wav")), "speech60.wav"), script: SIXTY };
  inputs.music = {
    file: stamped(music(p("m1.wav"), 32.8), "music.m4a", ["-c:a", "aac", "-b:a", "160k"]),
  };
  ff(
    [
      "-f",
      "lavfi",
      "-i",
      "color=c=0x203040:s=640x360:r=30:d=32.8",
      "-f",
      "lavfi",
      "-i",
      `aevalsrc='${MUSIC}':s=48000:d=32.8`,
      "-shortest",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-c:a",
      "aac",
      "-b:a",
      "160k",
      p("musicvideo.mp4"),
    ],
    "music video",
  );
  inputs.musicVideo = { file: stamped(p("musicvideo.mp4"), "musicvideo.mp4", ["-c", "copy"]) };
  // The S4 shape, shorter: four spoken bursts in room tone.
  const parts = [roomTone(p("rt0.wav"), PAUSES[0])];
  const bursts = [];
  let at = PAUSES[0];
  BURSTS.forEach((text, i) => {
    const b = speak(text, p(`burst${i}.wav`));
    const v = voiceBounds(b);
    bursts.push({ text, onset: at + v.onset, offset: at + v.offset });
    at += v.total;
    parts.push(b, roomTone(p(`rt${i + 1}.wav`), PAUSES[i + 1]));
    at += PAUSES[i + 1];
  });
  inputs.pauses = {
    file: stamped(concat(p("pauses.wav"), parts), "pauses.wav"),
    bursts,
    script: BURSTS.join(" "),
  };
  // X4: 20 s of music, the spoken soup, 20 s of music.
  const soupLen = duration(soup);
  inputs.x4 = {
    file: stamped(
      concat(p("x4.wav"), [music(p("m20a.wav"), 20), soup, music(p("m20b.wav"), 20)]),
      "x4.wav",
    ),
    onset: 20 + soupVoice.onset,
    offset: 20 + soupVoice.offset,
    script: SOUP,
  };
  // X6: the whole 32.8 s of music, then the spoken soup.
  inputs.x6 = {
    file: stamped(concat(p("x6.wav"), [music(p("m328.wav"), 32.8), soup]), "x6.wav"),
    onset: 32.8 + soupVoice.onset,
    offset: 32.8 + soupVoice.offset,
    script: SOUP,
  };
  inputs.soupLen = soupLen;
  // The batch: English, music, another language.
  inputs.batchEn = {
    file: stamped(
      speak("This short clip is spoken in English, just before a song.", p("ben.wav")),
      "batch_en.wav",
    ),
    language: "en",
  };
  inputs.batchMusic = {
    file: stamped(music(p("bm.wav"), 6), "batch_music.m4a", ["-c:a", "aac", "-b:a", "160k"]),
  };
  if (OTHER && existsSync(OTHER)) {
    inputs.batchOther = {
      file: stamped(OTHER, `batch_${OTHER_LANGUAGE}.wav`, ["-ar", "16000", "-ac", "1"]),
      language: OTHER_LANGUAGE,
    };
  } else {
    inputs.batchOther = {
      file: stamped(
        speak("And this one is spoken in English too.", p("bother.wav")),
        "batch_other.wav",
      ),
      language: "en",
    };
    report.notRun.push(
      "V6 'each in its own language': no ARTDADDY_QA_OTHER_SPEECH; the batch ran English twice",
    );
  }
  // V13: the other language after 27 s of music, inside the first 30 s the engine otherwise takes the language from.
  if (inputs.batchOther.language !== "en") {
    const head = p("other20.wav");
    ff(["-i", OTHER, "-t", "20", "-ar", "16000", "-ac", "1", head], "the other speech, 20 s");
    const late = concat(p("late.wav"), [music(p("m27.wav"), 27), head]);
    const language = inputs.batchOther.language;
    inputs.late = { file: stamped(late, `late_${language}.wav`), language, onset: 27 };
    inputs.lateBatch = { file: stamped(late, `late_batched_${language}.wav`), language };
    inputs.lateBatchEn = {
      file: stamped(
        speak("This English clip is imported together with it.", p("lbe.wav")),
        "late_batch_en.wav",
      ),
    };
    // V14: the same speech alone, then after a long intro.
    const long = concat(p("long.wav"), [music(p("mlong.wav"), LONG_INTRO_S), head]);
    inputs.longControl = { file: stamped(head, `nointro_${language}.wav`), language };
    inputs.longIntro = { file: stamped(long, `longintro_${language}.wav`), language };
  }
  inputs.offSpeech = {
    file: stamped(
      speak("This file was imported while the voice filter was switched off.", p("off.wav")),
      "off_speech.wav",
    ),
  };
  inputs.nfMusic = {
    file: stamped(music(p("nfm.wav"), 8), "nofilter_music.m4a", ["-c:a", "aac", "-b:a", "160k"]),
  };
  inputs.nfSpeech = {
    file: stamped(
      speak(
        "The voice filter could not start, so this clip is transcribed as before.",
        p("nfs.wav"),
      ),
      "nofilter_speech.wav",
    ),
  };
  // V12: a one-word answer in room tone, said as usual and said quickly (about 0.16 s of voice: under the 250 ms the filter kept at first).
  const yes = (name, rate, maxVoiceS) => {
    let word = speak("Yes.", p(`${name}.word.wav`), rate);
    let v = voiceBounds(word);
    if (maxVoiceS && v.offset - v.onset > maxVoiceS) {
      const factor = Math.min(4, (v.offset - v.onset) / (maxVoiceS * 0.9));
      const tempo =
        factor > 2 ? `atempo=2.0,atempo=${(factor / 2).toFixed(3)}` : `atempo=${factor.toFixed(3)}`;
      ff(["-i", word, "-af", tempo, p(`${name}.fast.wav`)], "a shorter yes");
      word = p(`${name}.fast.wav`);
      v = voiceBounds(word);
    }
    const file = stamped(
      concat(p(`${name}.wav`), [
        roomTone(p(`${name}.a.wav`), 1),
        word,
        roomTone(p(`${name}.b.wav`), 1.5),
      ]),
      `${name}.wav`,
    );
    return { file, voiceS: Number((v.offset - v.onset).toFixed(3)), onset: 1 + v.onset };
  };
  inputs.yesNormal = yes("yes_normal", 0, 0);
  inputs.yesShort = yes("yes_short", 8, 0.17);
  // The builder's round 2 kept quick one-word answers at 144 ms: "No." and "Okay." said as quickly.
  const quickWord = (name, text, maxVoiceS, aim = 0.9) => {
    let word = speak(text, p(`${name}.word.wav`), 8);
    let v = voiceBounds(word);
    if (v.offset - v.onset > maxVoiceS) {
      const factor = Math.min(4, (v.offset - v.onset) / (maxVoiceS * aim));
      const tempo =
        factor > 2 ? `atempo=2.0,atempo=${(factor / 2).toFixed(3)}` : `atempo=${factor.toFixed(3)}`;
      ff(["-i", word, "-af", tempo, p(`${name}.fast.wav`)], `a shorter ${text}`);
      word = p(`${name}.fast.wav`);
      v = voiceBounds(word);
    }
    const file = stamped(
      concat(p(`${name}.wav`), [
        roomTone(p(`${name}.a.wav`), 1),
        word,
        roomTone(p(`${name}.b.wav`), 1.5),
      ]),
      `${name}.wav`,
    );
    return { file, voiceS: Number((v.offset - v.onset).toFixed(3)), onset: 1 + v.onset };
  };
  inputs.noShort = quickWord("no_short", "No.", 0.17);
  // The builder's quickest kept answer was a 0.154 s "No.": one about that short too.
  inputs.noShort154 = quickWord("no_154", "No.", 0.155, 1.045);
  inputs.okayShort = quickWord("okay_short", "Okay.", 0.18);
  // The #278 music as the builder's real-engine smoke encodes it: 48 kHz stereo AAC at 160 kb/s (the app extracts it).
  ff(
    [
      "-f",
      "lavfi",
      "-i",
      `aevalsrc='${MUSIC}':s=48000:d=32.8`,
      "-ac",
      "2",
      "-c:a",
      "aac",
      "-b:a",
      "160k",
      p("music48.m4a"),
    ],
    "music, 48 kHz stereo AAC",
  );
  inputs.music48 = { file: stamped(p("music48.m4a"), "music48k_stereo.m4a", ["-c", "copy"]) };
  // Part A's own copies of X4 and the pauses file (their own identities: Part B transcribes its own).
  inputs.x4Redo = { ...inputs.x4, file: stamped(p("x4.wav"), "x4_redo.wav") };
  inputs.pausesRedo = { ...inputs.pauses, file: stamped(p("pauses.wav"), "pauses_redo.wav") };
  // V8b, V11, V11b: more spoken files, each its own identity.
  inputs.inflight = { file: stamped(soup, "inflight.wav"), script: SOUP };
  inputs.reloadDecode = { file: stamped(soup, "reload_decode.wav"), script: SOUP };
  inputs.reloadPrepass = {
    file: stamped(concat(p("soup5.wav"), [soup, soup, soup, soup, soup]), "reload_prepass.wav"),
    script: SOUP,
  };
  inputs.afterReload1 = {
    file: stamped(
      speak("This clip comes after the first reload.", p("ar1.wav")),
      "after_reload1.wav",
    ),
  };
  inputs.afterReload2 = {
    file: stamped(
      speak("This clip comes after the second reload.", p("ar2.wav")),
      "after_reload2.wav",
    ),
  };
  for (const v of Object.values(inputs)) {
    if (!v?.file) continue;
    v.seconds = Number(duration(v.file).toFixed(3));
    v.name = path.basename(v.file);
  }
  return inputs;
}

// ── what the app asked the engine to run, and what it kept ───────────────────────────────────────────────────────────

/** Records every whisper-cli job the page submits (its IPC request: Tauri's invoke itself cannot be wrapped, the page's
 *  fetch to ipc.localhost can), and the job's end as the supervisor reports it (jobs_list, also just before the page
 *  forgets the job). Observation only: every request goes on unchanged. */
const PROBE = `(() => {
  if (window.__qaVad) return 'already';
  const q = { launches: [], ends: {}, errors: [] };
  window.__qaVad = q;
  const orig = window.fetch.bind(window);
  const invoke = (cmd, args) => window.__TAURI_INTERNALS__.invoke(cmd, args ?? {});
  const keep = (j) => {
    if (!j || j.state !== 'exited' || q.ends[j.id]) return;
    q.ends[j.id] = { code: j.code, killed: j.killed, started_at: j.started_at, ended_at: j.ended_at,
      stderr: String(j.stderr_head ?? '') + '\\n…\\n' + String(j.stderr_tail ?? ''), seenAt: Date.now() };
  };
  const look = async (id) => {
    try { keep((await invoke('jobs_list')).find((x) => x.id === id)); } catch (e) { q.errors.push(String(e)); }
  };
  window.fetch = async function (input, init) {
    try {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const body = init && typeof init.body === 'string' ? init.body : null;
      if (body && /ipc\\.localhost\\/jobs_submit/.test(url)) {
        const spec = (JSON.parse(body) || {}).spec || {};
        if (String(spec.program).includes('whisper')) {
          const rec = { id: spec.id, at: Date.now(), program: spec.program, args: spec.args || [], steps: spec.steps || null,
            cwd: spec.cwd || null, meta: spec.meta || {} };
          q.launches.push(rec);
          (async () => { for (let i = 0; i < 9000 && !q.ends[rec.id]; i++) { await new Promise((r) => setTimeout(r, 200)); await look(rec.id); } })();
        }
      } else if (body && /ipc\\.localhost\\/jobs_forget/.test(url)) {
        const id = (JSON.parse(body) || {}).id;
        if (id && q.launches.some((l) => l.id === id) && !q.ends[id]) await look(id);
      }
    } catch (e) { q.errors.push(String(e)); }
    return orig(input, init);
  };
  return 'installed';
})()`;

async function launchesNow(d) {
  const q = JSON.parse((await d.eval("JSON.stringify(window.__qaVad ?? null)")) ?? "null");
  if (!q) return [];
  return q.launches.map((l) => ({ ...l, end: q.ends[l.id] ?? null }));
}
/** The filter's own launch before the decode: the filter alone, or, for a run whose language is left to the engine, the
 *  filter and the language it hears in the voice (`-dl`, art-daddy/backlog#325). */
const filterAlone = (l) => l.args.includes("--vad-spans-only") || l.args.includes("-dl");
const argOf = (l, flag) => (l.args.includes(flag) ? l.args[l.args.indexOf(flag) + 1] : null);
const labelsOf = (l) =>
  l.meta?.kind === "transcripts" && Array.isArray(l.meta.items)
    ? l.meta.items.map((i) => String(i.label ?? ""))
    : [String(l.meta?.label ?? "")];
const filesOf = (l) => l.args.flatMap((a, i) => (a === "-f" ? [l.args[i + 1]] : []));
/** The name each imported file has in the library (the app keeps a copy under its own name, `media_….ext`), by the name
 *  it was imported under: a launch names the library's file. */
const libraryNames = new Map();
async function importInto(d, project, files) {
  const lib = await importFiles(d, project, files);
  for (const f of files) {
    const e = lib[path.basename(f)];
    if (e?.path) libraryNames.set(path.basename(f), path.basename(String(e.path)));
  }
  return lib;
}
const forFile = (ls, name) => {
  const own = libraryNames.get(name) ?? name;
  return ls.filter((l) => labelsOf(l).some((x) => x.includes(own)));
};
const engineTotal = (l) => {
  const m = /total time =\s*([\d.]+) ms/.exec(l.end?.stderr ?? "");
  return m ? Number(m[1]) : null;
};
const brief = (l) => ({
  filterAlone: filterAlone(l),
  files: labelsOf(l),
  inputs: filesOf(l).length,
  beam: argOf(l, "-bs"),
  language: argOf(l, "-l"),
  vad: l.args.includes("--vad"),
  code: l.end?.code ?? null,
  engineMs: engineTotal(l),
  wallMs: l.end?.ended_at && l.end?.started_at ? l.end.ended_at - l.end.started_at : null,
  heard:
    /auto-detected language: (\w+) \(p = ([\d.]+)\)/.exec(l.end?.stderr ?? "")?.slice(1, 3) ?? null,
});

function cacheNow() {
  if (!existsSync(CACHE)) return new Map();
  const out = new Map();
  // A transcript is written under a temporary name and renamed: only finished entries count.
  for (const n of readdirSync(CACHE)) {
    if (!n.endsWith(".json") || n === "index.json" || n.includes(".tmp-")) continue;
    try {
      out.set(n, statSync(path.join(CACHE, n)).mtimeMs);
    } catch {
      /* renamed or removed between the listing and the look */
    }
  }
  return out;
}
function readEntry(name) {
  try {
    const e = JSON.parse(readFileSync(path.join(CACHE, name), "utf8"));
    return typeof e?.key === "string"
      ? { name, mtime: statSync(path.join(CACHE, name)).mtimeMs, key: e.key, value: e.value }
      : null;
  } catch {
    return null;
  }
}
/** Wait for `n` transcripts kept (new or rewritten) since `before`. */
async function kept(before, n, ms = 900_000) {
  const end = Date.now() + ms;
  for (;;) {
    const fresh = [...cacheNow()]
      .filter(([k, m]) => !before.has(k) || before.get(k) !== m)
      .map(([k]) => readEntry(k))
      .filter(Boolean);
    if (fresh.length >= n || Date.now() > end) return fresh;
    await sleep(400);
  }
}
const entryFacts = (e) => ({
  // Kept with the voice filter: its own key, whatever the filter's revision (speechVoiceFilter.ts VOICE_FILTER_REVISION).
  vad: /\|vad\d+$/.test(e.key),
  language: e.value?.result?.language ?? null,
  speech: e.value?.speech ?? null,
  sentences: e.value?.transcription?.length ?? null,
  text: (e.value?.transcription ?? [])
    .map((s) => s.text)
    .join("")
    .trim()
    .slice(0, 300),
});
/** Wait until every whisper-cli launch the page made has ended and none has started for a while. */
async function settle(d, quietMs = 8000, ms = 900_000) {
  const end = Date.now() + ms;
  let last = -1;
  let since = Date.now();
  while (Date.now() < end) {
    const ls = await launchesNow(d);
    if (ls.length !== last) {
      last = ls.length;
      since = Date.now();
    }
    if (ls.every((l) => l.end) && Date.now() - since >= quietMs) return;
    await sleep(500);
  }
}

// ── the outside assistant ────────────────────────────────────────────────────────────────────────────────────────────

function mcpPortHolder() {
  const r = spawnSync(
    "powershell",
    [
      "-NoProfile",
      "-Command",
      "(Get-NetTCPConnection -LocalPort 19787 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1).OwningProcess",
    ],
    { encoding: "utf8" },
  );
  const pid = Number(r.stdout.trim());
  return Number.isFinite(pid) && pid > 0 ? pid : null;
}
async function mcpSession() {
  const URL_MCP = "http://127.0.0.1:19787/mcp";
  const PAID = /^(generate_|video_ask$|video_find_moment$|web_search$)/;
  let id = 0;
  let session = null;
  async function rpc(method, params) {
    const headers = {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    };
    if (session) headers["mcp-session-id"] = session;
    const res = await fetch(URL_MCP, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
    });
    session = res.headers.get("mcp-session-id") ?? session;
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }
  await rpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "qa-voice-filter", version: "1" },
  });
  return {
    async call(name, args = {}) {
      if (PAID.test(name)) throw new Error(`refusing a paid tool: ${name}`);
      const t0 = Date.now();
      const out = await rpc("tools/call", { name, arguments: args });
      const text = (out?.result?.content ?? []).find((c) => c.type === "text")?.text ?? "";
      let json;
      try {
        json = JSON.parse(text);
      } catch {
        json = { raw: text, error: out?.error };
      }
      return { json, ms: Date.now() - t0 };
    },
  };
}
/** The MCP session of the app this run started, once it holds the port (null while it does not). Reset at a restart. */
let mcpCached = null;
async function mcp0(d, app) {
  if (mcpPortHolder() !== app.pid) return null;
  mcpCached ??= await mcpSession();
  return mcpCached;
}
const captionClips = (project, group = null) =>
  (savedTimeline(project)?.tracks ?? [])
    .flatMap((t) => t.clips ?? [])
    .filter((c) => c.caption_group && (!group || c.caption_group === group))
    .sort((a, b) => a.timeline_in - b.timeline_in);
const captionText = (c) =>
  Array.isArray(c.content)
    ? c.content.map((x) => x.text).join(" ")
    : String(c.content ?? c.text ?? "");
async function savedCaptions(project, group) {
  for (const end = Date.now() + 20_000; Date.now() < end; await sleep(250)) {
    const found = captionClips(project, group);
    if (found.length) return found;
  }
  return [];
}
/** get_transcript or add_captions until it stops answering "in progress": they wait about a minute at a time. */
async function untilReady(mcp, tool, args, ms = 600_000) {
  const end = Date.now() + ms;
  let total = 0;
  for (;;) {
    const r = await mcp.call(tool, args);
    total += r.ms;
    const j = r.json ?? {};
    const pending =
      j.pending === true ||
      j.status === "in_progress" ||
      (Array.isArray(j.in_progress) && j.in_progress.length > 0) ||
      j.transcript?.status === "in_progress";
    if (!pending || Date.now() > end) return { ...r, totalMs: total };
    await sleep(3000);
  }
}

/** Captions on `track` (word by word with `maxWords` 1, the default chunking with null), against get_transcript's words
 *  for `clip`: every word the transcript gives should be in a caption (art-daddy/artdaddy#84 review, finding 1: words
 *  clamped onto one time were lost). */
async function oneWordCaptions(mcp, project, clip, track, textTrack, maxWords = 1) {
  const tr = await untilReady(mcp, "get_transcript", { clip_id: clip?.id });
  const rows = (tr.json?.clips ?? []).flatMap((c) => c.words ?? []);
  const cap = await untilReady(mcp, "add_captions", {
    track_id: track,
    text_track_id: textTrack,
    ...(maxWords ? { max_words: maxWords } : {}),
  });
  const caps = await savedCaptions(project, cap.json?.caption_group);
  const rowWords = rows.flatMap((r) => words(r[1]));
  const capWords = caps.flatMap((c) => words(captionText(c)));
  const left = new Map();
  for (const w of rowWords) left.set(w, (left.get(w) ?? 0) + 1);
  for (const w of capWords) left.set(w, (left.get(w) ?? 0) - 1);
  const starts = rows.map((r) => r[2]);
  return {
    transcriptWords: rowWords.length,
    captionWords: capWords.length,
    captions: caps.length,
    inOrder: inOrder(rowWords, capWords),
    missing: [...left].filter(([, n]) => n > 0).map(([w, n]) => (n > 1 ? `${w} x${n}` : w)),
    wordsSharingAStartFrame: starts.length - new Set(starts).size,
    firstRows: rows.slice(0, 6),
    firstCaptions: caps.slice(0, 6).map((c) => [captionText(c), c.timeline_in, c.timeline_out]),
    lastCaptions: caps.slice(-6).map((c) => [captionText(c), c.timeline_in, c.timeline_out]),
    shortestCaptionFrames: caps.length
      ? Math.min(...caps.map((c) => Number(c.timeline_out) - Number(c.timeline_in)))
      : null,
    reply: cap.json?.ok === false ? cap.json : undefined,
  };
}

// ── the run ──────────────────────────────────────────────────────────────────────────────────────────────────────────

function engineFiles() {
  const dbg = path.join(targetDir(), "debug");
  const list = [
    path.join(dbg, "artdaddy-whisper-cli.exe"),
    ...["whisper.dll", "ggml.dll", "ggml-base.dll", "ggml-vulkan.dll", "ggml-cpu-x64.dll"].map(
      (n) => path.join(dbg, "resources", "whisper", n),
    ),
    FILTER_MODEL,
  ];
  return Object.fromEntries(
    list.map((f) => [
      path.relative(targetDir(), f),
      existsSync(f) ? { sha256: sha256(f), bytes: statSync(f).size } : null,
    ]),
  );
}

function startStandIn() {
  writeFileSync(FLAGS_FILE, JSON.stringify({ v: 1, flags: { speech_voice_filter: true } }));
  const child = spawn(
    process.execPath,
    [
      path.join(root, "scripts", "qa", "standInServer.mjs"),
      "--port",
      String(STAND_IN_PORT),
      "--log",
      path.join(runDir, "standin.log"),
      "--flags",
      FLAGS_FILE,
    ],
    { stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  return {
    url: `http://127.0.0.1:${STAND_IN_PORT}`,
    ready: new Promise((resolve, reject) => {
      child.stdout.on("data", (b) => /stand-in service on/.test(String(b)) && resolve());
      child.on("exit", (c) => reject(new Error(`the stand-in exited ${c}`)));
    }),
    stop: () =>
      spawnSync("taskkill.exe", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true }),
  };
}
/** Serve the switch from the stand-in and have the app ask now. The app only asks with a session, and this QA app has
 *  none (the stand-in answers sign-in routes with 503), so the app's own refresh is called with "signed in" said for
 *  it: the request, the answer and the parsing are the app's. */
async function serveSwitch(d, on) {
  writeFileSync(FLAGS_FILE, JSON.stringify({ v: 1, flags: { speech_voice_filter: on } }));
  return d.eval(`import('/src/api/exportFlags.ts').then(async (m) => {
    await m.refreshExportFlags({ force: true, signedIn: async () => true });
    return m.exportFlag('speech_voice_filter');
  })`);
}
const remembered = (d) =>
  d.eval("import('/src/tools/speechDecoding.ts').then((m) => m.lastSpeechLanguage())");
const paceCount = (d) =>
  d.eval("import('/src/tools/speechPace.ts').then((m) => m.readPace().length)");
const failureCard = (d) =>
  d.eval("document.querySelector('[data-testid=speech-failure]')?.innerText ?? ''");

async function launchApp(app, label, standIn) {
  let start;
  try {
    start = await app.launch(label);
  } catch (e) {
    // The first page load compiles the app's modules; on a slow PC one CDP call can pass scripts/cdp.mjs's 30 s limit,
    // which closes the driver. The page server keeps what it compiled, so a second start is quick.
    info(`${label}: the start failed; starting once more`, String(e?.message ?? e));
    await app.stop();
    await sleep(5000);
    start = await app.launch(`${label}, second try`);
  }
  const { d, ms } = start;
  time(`captions: voice filter: app start to the menu bar, ${label} (dev build)`, ms);
  await d.eval(PROBE);
  report.build.launches = report.build.launches ?? [];
  report.build.launches.push({
    label,
    pid: app.pid,
    commandLine: spawnSync(
      "powershell",
      [
        "-NoProfile",
        "-Command",
        `(Get-CimInstance Win32_Process -Filter "ProcessId=${app.pid}").CommandLine`,
      ],
      { encoding: "utf8" },
    ).stdout.trim(),
    version: await d.eval(
      "window.__TAURI_INTERNALS__.invoke('plugin:app|version').then(String, (e) => 'unknown: ' + String(e))",
    ),
    engine: engineFiles(),
    switchOn: await d.eval(
      "import('/src/api/exportFlags.ts').then((m) => m.exportFlag('speech_voice_filter'))",
    ),
    standIn: standIn.url,
  });
  // The app keeps the last answer about its switches; a run that killed the app can leave an older one on disk (the
  // stand-in's file says on). Every session starts with the switch as the server says it, before anything is imported.
  const launched = report.build.launches.at(-1);
  if (launched.switchOn !== true) {
    launched.switchOnAfterAsking = await serveSwitch(d, true);
    info(`${label}: the app started with the switch it last stored off; asked the stand-in again`, {
      stored: launched.switchOn,
      now: launched.switchOnAfterAsking,
    });
  }
  return d;
}

/** Import `files` and wait for `n` transcripts kept. Returns the library entries, the kept transcripts and the times. */
async function importAndKeep(d, project, files, n = files.length) {
  const before = cacheNow();
  const launchesBefore = (await launchesNow(d)).length;
  const t0 = Date.now();
  const lib = await importInto(d, project, files);
  const tLib = Date.now();
  const fresh = await kept(before, n);
  await settle(d, 3000);
  const all = await launchesNow(d);
  return { lib, fresh, t0, tLib, launches: all.slice(launchesBefore) };
}

/** One reload row: the page reloads during `when` of `key`'s run; then the transcript kept for it and the next file. */
async function reloadRow(d, project, inputs, row, key, when, next) {
  const r = await reloadDuring(d, project, inputs[key], when);
  report[`reload_${when}`] = r;
  if (!r.reloaded) report.notRun.push(`${row}: ${r.why}`);
  else
    info(`${row}: reloaded the page during the ${when}`, {
      at: r.at,
      hit: r.hitLaunch,
      before: r.pre,
    });
  check(
    `${row}: after a reload during the ${when}, the transcript is kept with the filter's record and its words`,
    r.fresh.length >= 1 &&
      r.fresh[0].vad &&
      r.fresh[0].speech?.found === true &&
      r.fresh[0].sentences > 0,
    JSON.stringify({
      kept: r.fresh.map((x) => ({ ...x, text: x.text.slice(0, 60) })),
      after: r.after,
    }),
  );
  check(
    `${row}: no transcription failure card after the reload`,
    !(await failureCard(d)),
    await failureCard(d),
  );
  const n = await importAndKeep(d, project, [inputs[next].file]);
  report.launches[next] = n.launches.map(brief);
  check(
    `${row}: the next file is still heard by the filter first (the session did not turn the filter off)`,
    n.launches.length >= 1 &&
      filterAlone(n.launches[0]) &&
      n.fresh[0] &&
      entryFacts(n.fresh[0]).vad === true,
    JSON.stringify({ launches: report.launches[next], kept: n.fresh.map(entryFacts) }),
  );
}

/** Import `input` and reload the page (as a crash of the page does: the job supervisor keeps the engine running) while
 *  its decode runs (`decode`) or while the filter's own launch runs (`prepass`). The next page takes the run over.
 *  Returns what was kept for it and what was launched after the reload. */
async function reloadDuring(d, project, input, when) {
  const before = cacheNow();
  const lb = (await launchesNow(d)).length;
  await importInto(d, project, [input.file]);
  let hit = null;
  for (const end = Date.now() + 300_000; Date.now() < end && !hit; await sleep(60)) {
    const since = (await launchesNow(d)).slice(lb);
    // The filter's own launch is a job of its own kind with no file label (it names each file's scratch only): it is the
    // first one after this import, which is the only file being transcribed. A decode names its file.
    hit =
      when === "prepass"
        ? since.find((l) => filterAlone(l))
        : forFile(since, input.name).find((l) => !filterAlone(l));
    if (!hit && cacheNow().size !== before.size) break;
  }
  const pre = (await launchesNow(d)).slice(lb).map((l) => ({
    ...brief(l),
    submittedAt: l.at,
    endedAt: l.end?.ended_at ?? null,
  }));
  if (!hit || cacheNow().size !== before.size)
    return {
      reloaded: false,
      why: hit ? "the transcript was kept before the reload" : `no ${when} launch was seen`,
      pre,
      fresh: (await kept(before, 1)).map(entryFacts),
      after: [],
    };
  const at = Date.now();
  await d.eval("setTimeout(() => location.reload(), 0), 'reloading'").catch(() => {});
  await sleep(2500);
  await d.waitFor("!!document.querySelector('[data-track-id]')", 180_000);
  await d.eval(PROBE);
  // When the launch the reload hit ended, by the supervisor's own clock, if it still lists it.
  const listed = await d
    .eval(
      `window.__TAURI_INTERNALS__.invoke('jobs_list').then((js) => JSON.stringify(js.map((j) => ({ id: j.id, state: j.state, code: j.code, started_at: j.started_at, ended_at: j.ended_at }))))`,
    )
    .then((s) => JSON.parse(s ?? "[]"))
    .catch(() => []);
  const hitJob = listed.find((j) => j.id === hit.id) ?? null;
  const fresh = (await kept(before, 1)).map(entryFacts);
  await settle(d, 5000);
  return {
    reloaded: true,
    at,
    hitLaunch: { ...brief(hit), submittedAt: hit.at, supervisor: hitJob },
    pre,
    fresh,
    // The page after the reload has its own probe: everything it launched is this file's (nothing else is imported).
    after: (await launchesNow(d)).map(brief),
  };
}

/** The share of `text`'s letters in `language`'s own script, or null for a language not listed here. */
const SCRIPTS = { ja: /[\u3040-\u30ff\u3400-\u9fff]/u, hi: /[\u0900-\u097f]/u };
function scriptShare(text, language) {
  const of = SCRIPTS[language];
  const letters = String(text).match(/\p{L}/gu) ?? [];
  return of && letters.length ? letters.filter((c) => of.test(c)).length / letters.length : null;
}

/** V13 (art-daddy/backlog#325): speech in another language that starts after 27 s of music. */
async function lateRows(d, app, project, inputs) {
  if (!inputs.late) {
    report.notRun.push("V13: no non-English ARTDADDY_QA_OTHER_SPEECH");
    return;
  }
  const lang = inputs.late.language;
  const own = (e) => e.language === lang && (scriptShare(e.text, lang) ?? 1) >= 0.7;
  const shown = (e) => ({
    language: e.language,
    share: scriptShare(e.text, lang),
    text: e.text.slice(0, 120),
  });
  const r = await importAndKeep(d, project, [inputs.late.file]);
  const e = r.fresh.map(entryFacts);
  report.launches.late = r.launches.map(brief);
  report.kept = { ...(report.kept ?? {}), late: e };
  if (r.fresh.length)
    time(
      "captions: voice filter: import to transcript kept, speech after 27 s of music (dev build)",
      Math.round(Math.max(...r.fresh.map((f) => f.mtime)) - r.t0),
    );
  check(
    `V13: speech that starts after 27 s of music is kept as ${lang}, in its own script`,
    e.length === 1 && own(e[0]),
    JSON.stringify({ kept: e.map(shown), launches: report.launches.late }),
  );

  const mcp = await mcp0(d, app);
  if (!mcp) {
    report.notRun.push("V13 captions: port 19787 is not held by this app");
    return;
  }
  await mcp.call("add_track", { id: "a_late", kind: "audio" });
  const lib =
    JSON.parse(readFileSync(path.join(project.dir, "internals", "library.json"), "utf8")).clips ??
    [];
  await place(
    d,
    project,
    lib.find((c) => c.filename === inputs.late.name),
    "a_late",
    0,
  );
  const fps = Number(savedTimeline(project)?.canvas?.fps) || 30;
  const captionRun = async (textTrack, extra) => {
    const lb = (await launchesNow(d)).length;
    const cap = await untilReady(mcp, "add_captions", {
      track_id: "a_late",
      text_track_id: textTrack,
      ...extra,
    });
    const caps = await savedCaptions(project, cap.json?.caption_group);
    const text = caps.map(captionText).join(" ");
    return {
      caps,
      ms: cap.totalMs,
      launched: (await launchesNow(d)).slice(lb).map(brief),
      facts: {
        captions: caps.length,
        share: scriptShare(text, lang),
        first: caps.slice(0, 4).map((c) => [captionText(c), c.timeline_in, c.timeline_out]),
        reply: cap.json?.ok === false ? cap.json : undefined,
      },
    };
  };
  const inOwnScript = (c) => c.caps.length > 0 && (c.facts.share ?? 1) >= 0.7;
  const auto = await captionRun("late_captions", {});
  time(
    "captions: voice filter: add_captions over MCP, transcript already kept (dev build)",
    auto.ms,
  );
  check(
    `V13: add_captions captions it in ${lang}, none before the speech`,
    inOwnScript(auto) && auto.caps.every((c) => Number(c.timeline_in) >= 26 * fps),
    JSON.stringify({ ...auto.facts, launched: auto.launched }),
  );
  const named = await captionRun("late_named", { language: lang });
  check(
    `V13: add_captions with ${lang} named answers from the kept words`,
    inOwnScript(named) && named.launched.length === 0,
    JSON.stringify({ ...named.facts, launched: named.launched }),
  );

  const b = await importAndKeep(d, project, [inputs.lateBatch.file, inputs.lateBatchEn.file]);
  info("V13: the same late file imported together with an English one (decoded as before)", {
    kept: b.fresh.map(entryFacts).map(shown),
    launches: b.launches.map(brief),
  });
}

/** V14: a long music intro costs little: the engine need not decode music the filter has already heard as no voice.
 *  Judged against the same speech without the intro, in the same session, so the PC's speed does not matter. */
async function longRows(d, app, project, inputs) {
  if (!inputs.longIntro) {
    report.notRun.push("V14: no non-English ARTDADDY_QA_OTHER_SPEECH");
    return;
  }
  const lang = inputs.longIntro.language;
  const one = async (input, label) => {
    const r = await importAndKeep(d, project, [input.file]);
    const ms = r.fresh.length ? Math.round(Math.max(...r.fresh.map((f) => f.mtime)) - r.t0) : null;
    if (ms !== null)
      time(`captions: voice filter: import to transcript kept, ${label} (dev build)`, ms);
    const e = r.fresh.map(entryFacts);
    report.launches[label] = r.launches.map(brief);
    return {
      ms,
      ok: e.length === 1 && e[0].language === lang && (scriptShare(e[0].text, lang) ?? 1) >= 0.7,
      facts: {
        ms,
        kept: e.map((x) => ({ language: x.language, text: x.text.slice(0, 120) })),
        launches: report.launches[label],
      },
    };
  };
  const control = await one(inputs.longControl, "speech with no intro");
  const long = await one(inputs.longIntro, `speech after ${LONG_INTRO_S} s of music`);
  check(
    `V14: speech after ${LONG_INTRO_S} s of music is kept as ${lang}, in its own script`,
    control.ok && long.ok,
    JSON.stringify({ control: control.facts, long: long.facts }),
  );
  check(
    `V14: ${LONG_INTRO_S} s of music before the speech adds little to the wait (at most 20 % + 5 s)`,
    control.ms !== null && long.ms !== null && long.ms <= 1.2 * control.ms + 5_000,
    JSON.stringify({ noIntroMs: control.ms, longIntroMs: long.ms }),
  );
}

/** Part A, in a session of its own, first: the four rows that failed on 3156e88e (the one-word answers, word-by-word
 *  captions, the switch turned off while a filtered run is in flight, a reload during the decode). A reload that leaves
 *  the session without the filter changes every row after it, so Part B runs after a restart. */
async function redoRows(d, app, project, inputs, fps) {
  // ── V12: one-word answers, said as usual and said quickly ──
  const quick = [
    ["yesNormal", /\byes\b/i],
    ["yesShort", /\byes\b/i],
    ["noShort", /\bno\b/i],
    ["noShort154", /\bno\b/i],
    ["okayShort", /\b(okay|ok)\b/i],
  ];
  for (const [key, said] of quick) {
    const input = inputs[key];
    const r = await importAndKeep(d, project, [input.file]);
    const e = r.fresh.map(entryFacts);
    report.launches[key] = r.launches.map(brief);
    report.kept = { ...(report.kept ?? {}), [key]: e };
    const mcp = await mcp0(d, app);
    const look = mcp
      ? await mcp.call("inspect_media", { media_ref: input.name, wait_seconds: 30 })
      : null;
    const text = look
      ? (look.json?.transcript?.segments ?? []).map((s) => s[0]).join(" ")
      : (e[0]?.text ?? "");
    report.replies[`${key}Look`] = look?.json?.transcript ?? null;
    check(
      `V12: "${input.name}" (${input.voiceS} s of voice) is kept as speech, with its word`,
      e.length >= 1 && e[0].speech?.found === true && said.test(text),
      JSON.stringify({ kept: e, said: text, launches: report.launches[key] }),
    );
  }
  const mcp = await mcp0(d, app);
  if (!mcp) {
    report.notRun.push(
      `V3w, V8b: port 19787 is held by ${mcpPortHolder() ?? "nobody"}, not this app`,
    );
    return;
  }
  // ── V3w: word-by-word captions with the filter (judged against the same without it, below) ──
  const X4_AT = 5 * fps;
  const own = {};
  for (const [key, input, track, at] of [
    ["x4", inputs.x4Redo, "a_x4r", X4_AT],
    ["pauses", inputs.pausesRedo, "a_pausesr", 0],
  ]) {
    const r = await importAndKeep(d, project, [input.file]);
    report.launches[`${key}Redo`] = r.launches.map(brief);
    const made = await mcp.call("add_track", { id: track, kind: "audio" });
    if (made.json?.ok === false)
      throw new Error(`add_track ${track}: ${JSON.stringify(made.json)}`);
    const lib = JSON.parse(
      readFileSync(path.join(project.dir, "internals", "library.json"), "utf8"),
    );
    await place(
      d,
      project,
      (lib.clips ?? []).find((c) => c.filename === input.name),
      track,
      at,
    );
    const clip = (savedTimeline(project)?.tracks ?? []).find((t) => t.id === track)?.clips?.[0];
    own[key] = { clip, track };
  }
  const oneWord = { on: {}, off: {} };
  const full = { on: {}, off: {} };
  for (const key of ["x4", "pauses"]) {
    oneWord.on[key] = await oneWordCaptions(
      mcp,
      project,
      own[key].clip,
      own[key].track,
      `words_${key}`,
    );
    // The default captions too (the review's finding 1 lost words there as well, on the real engine).
    full.on[key] = await oneWordCaptions(
      mcp,
      project,
      own[key].clip,
      own[key].track,
      `captions_${key}`,
      null,
    );
    for (const [what, w] of [
      ["word-by-word captions", oneWord.on[key]],
      ["the default captions", full.on[key]],
    ])
      check(
        `V3w: ${what} on ${key} hold every word get_transcript gives (filter on)`,
        w.transcriptWords > 0 && w.inOrder === w.transcriptWords,
        JSON.stringify({
          words: w.transcriptWords,
          inCaptions: w.inOrder,
          missing: w.missing,
          sharing: w.wordsSharingAStartFrame,
          shortestCaptionFrames: w.shortestCaptionFrames,
          lastCaptions: w.lastCaptions,
        }),
      );
  }
  // ── V8b: the switch goes off while a filtered run is in flight; while it is off, the same captions without the
  // filter (what staging's decode gives) and the quick answers without the filter ──
  {
    const before = cacheNow();
    const lb = (await launchesNow(d)).length;
    await importInto(d, project, [inputs.inflight.file]);
    let decoding = null;
    for (const end = Date.now() + 300_000; Date.now() < end && !decoding; await sleep(100)) {
      decoding = forFile((await launchesNow(d)).slice(lb), inputs.inflight.name).find(
        (l) => !filterAlone(l) && !l.end,
      );
      if (!decoding && cacheNow().size !== before.size) break;
    }
    if (!decoding) {
      report.notRun.push(
        "V8b: the filtered decode had ended before the switch could be turned off",
      );
      await serveSwitch(d, false);
    } else {
      const off = await serveSwitch(d, false);
      const lb2 = (await launchesNow(d)).length;
      const look = await untilReady(mcp, "inspect_media", {
        media_ref: inputs.inflight.name,
        wait_seconds: 60,
      });
      await settle(d, 3000);
      const t = look.json?.transcript ?? {};
      report.replies.inflightAfterOff = t;
      report.launches.inflight = (await launchesNow(d)).slice(lb).map(brief);
      const after = (await launchesNow(d)).slice(lb2);
      const filtered = "no_speech" in t || "speech" in t;
      check(
        "V8b: a request made after the switch went off is not answered from the in-flight filtered run",
        off === false && !filtered && (t.segments ?? []).length > 0,
        JSON.stringify({
          switchOff: off === false,
          fieldsOfTheFilter: filtered,
          segments: (t.segments ?? []).length,
          launchesAfterTheSwitch: after.map(brief),
        }),
      );
      info("V8b: what ran after the switch went off", after.map(brief));
    }
    for (const key of ["x4", "pauses"]) {
      oneWord.off[key] = await oneWordCaptions(
        mcp,
        project,
        own[key].clip,
        own[key].track,
        `words_${key}_off`,
      );
      const on = oneWord.on[key];
      const off = oneWord.off[key];
      report[`oneWord_${key}_filterOn`] = on;
      report[`oneWord_${key}_filterOff`] = off;
      const lostOn = on.transcriptWords - on.inOrder;
      const lostOff = off.transcriptWords - off.inOrder;
      check(
        `V3w: word-by-word captions on ${key} lose no more words with the filter than without it`,
        on.transcriptWords > 0 && lostOn <= lostOff,
        JSON.stringify({
          filterOn: {
            words: on.transcriptWords,
            lost: lostOn,
            missing: on.missing,
            sharing: on.wordsSharingAStartFrame,
          },
          filterOff: {
            words: off.transcriptWords,
            lost: lostOff,
            missing: off.missing,
            sharing: off.wordsSharingAStartFrame,
          },
        }),
      );
      // art-daddy/backlog#326 (word-by-word captions dropped words that share a start time, without the filter too) is
      // fixed on this branch, so its known-bug mark is gone: a word lost here again is a failure.
      check(
        `V3w: word-by-word captions on ${key} hold every word get_transcript gives, without the filter`,
        off.transcriptWords > 0 && lostOff === 0,
        JSON.stringify({
          lost: lostOff,
          missing: off.missing,
          wordsSharingAStartFrame: off.wordsSharingAStartFrame,
        }),
      );
      full.off[key] = await oneWordCaptions(
        mcp,
        project,
        own[key].clip,
        own[key].track,
        `captions_${key}_off`,
        null,
      );
      report[`captions_${key}`] = { filterOn: full.on[key], filterOff: full.off[key] };
      info(`V3w: the default captions on ${key} without the filter (what staging places)`, {
        words: full.off[key].transcriptWords,
        inCaptions: full.off[key].inOrder,
        missing: full.off[key].missing,
        shortestCaptionFrames: full.off[key].shortestCaptionFrames,
        lastCaptions: full.off[key].lastCaptions,
      });
      // V7 early: the filter keeps the words the decode without it keeps, on the same file.
      if (key === "pauses")
        check(
          "V7: the pauses file keeps as many words with the filter as without it",
          on.transcriptWords > 0 && on.transcriptWords >= 0.98 * off.transcriptWords,
          `${on.transcriptWords} with the filter, ${off.transcriptWords} without`,
        );
    }
    for (const [key] of quick.slice(1)) {
      const r = await untilReady(mcp, "inspect_media", {
        media_ref: inputs[key].name,
        wait_seconds: 60,
      });
      report.replies[`${key}FilterOff`] = r.json?.transcript ?? r.json;
      info(
        `V12: "${inputs[key].name}" with the filter OFF`,
        (r.json?.transcript?.segments ?? []).map((s) => s[0]).join(" ") ||
          JSON.stringify(r.json).slice(0, 200),
      );
    }
    const on = await serveSwitch(d, true);
    check("V8b: the switch is back on", on === true, String(on));
  }
  // ── V11: the page reloads during the decode, right after the filter's own launch ──
  await reloadRow(d, project, inputs, "V11", "reloadDecode", "decode", "afterReload1");
}

async function main() {
  const modelVars = Object.keys(process.env).filter((k) => /AZURE|GOOGLE|OPENAI|VERTEX/i.test(k));
  if (modelVars.length)
    throw new Error(`refusing to run with model variables set: ${modelVars.join(", ")}`);
  if (process.platform !== "win32") throw new Error("this lane drives the Windows app");
  const inputs = makeInputs();
  report.inputs = Object.fromEntries(
    Object.entries(inputs)
      .filter(([, v]) => v?.file)
      .map(([k, v]) => [
        k,
        {
          name: v.name,
          seconds: v.seconds,
          sha256: sha256(v.file),
          onset: v.onset,
          offset: v.offset,
          voiceS: v.voiceS,
          bursts: v.bursts,
        },
      ]),
  );
  if (process.env.ARTDADDY_QA_VAD_INPUTS_ONLY === "1") {
    report.notRun.push("everything: ARTDADDY_QA_VAD_INPUTS_ONLY=1 made the inputs only");
    return;
  }
  // Inside the real-app slot no other ArtDaddy should run and port 19787 should be free; one still closing is waited
  // for briefly, and an app that stays is not this run's, so never build or start beside it (its exe may be the shared
  // debug build this run rebuilds).
  for (
    const end = Date.now() + 120_000;
    (otherAppsRunning().length || mcpPortHolder()) && Date.now() < end;
  )
    await sleep(5000);
  const others = otherAppsRunning();
  if (others.length)
    throw new Error(
      `another ArtDaddy is running (${others.map((o) => o.pid).join(", ")}): this run waits for it to close`,
    );
  if (mcpPortHolder())
    throw new Error(
      `port 19787 is held by process ${mcpPortHolder()}, not this run's app: not starting beside it`,
    );
  if (!existsSync(MODEL)) {
    report.notRun.push(
      "everything: the speech model is not in the app's data folder (never downloaded here)",
    );
    return;
  }
  report.model = { file: path.basename(MODEL), bytes: statSync(MODEL).size };
  report.build = {
    worktree: root,
    head: git("rev-parse", "HEAD"),
    clean: git("status", "--short", "--untracked-files=no") === "",
  };

  const shell = buildShell(path.join(runDir, "cargo.log"));
  report.build.exe = shell.exe;
  report.build.builtAt = shell.builtAt;
  report.times["cargo build (not a user wait)"] = { ms: shell.ms };
  report.engine.staged = engineFiles();
  if (!report.engine.staged["debug\\resources\\speech\\ggml-silero-v6.2.0.bin"])
    throw new Error(`the voice filter's model is not in the dev install (${FILTER_MODEL})`);

  const standIn = startStandIn();
  await standIn.ready;
  const page = await startPage(standIn.url);
  const app = new App(runDir);
  let main = null;
  let nofilter = null;
  const tracks = {};
  const clips = {};
  try {
    let d = await launchApp(app, "first start", standIn);
    let mcp = null;
    /** V9, and V10 after a restart: the app started again with the filter's model missing from its install. */
    const v9Rows = async () => {
      await app.stop();
      mcpCached = null;
      renameSync(FILTER_MODEL, FILTER_MODEL_HIDDEN);
      report.v9 = { hidden: FILTER_MODEL, absentAtLaunch: !existsSync(FILTER_MODEL) };
      d = await launchApp(app, "the filter's model missing", standIn);
      check(
        "V9: the switch is on in this session (only the model is missing)",
        (report.build.launches.at(-1).switchOnAfterAsking ??
          report.build.launches.at(-1).switchOn) === true,
        JSON.stringify({
          stored: report.build.launches.at(-1).switchOn,
          now: report.build.launches.at(-1).switchOnAfterAsking,
        }),
      );
      nofilter = await newProject(d, "vad84 nofilter");
      const r1 = await importAndKeep(d, nofilter, [inputs.nfMusic.file]);
      const r2 = await importAndKeep(d, nofilter, [inputs.nfSpeech.file]);
      const all = [...r1.launches, ...r2.launches];
      report.launches.noFilter = all.map(brief);
      check(
        "V9: no launch carries the filter",
        all.length >= 2 && all.every((l) => !filterAlone(l) && !l.args.includes("--vad")),
        JSON.stringify(report.launches.noFilter),
      );
      const e1 = r1.fresh.map(entryFacts);
      const e2 = r2.fresh.map(entryFacts);
      report.kept = { ...(report.kept ?? {}), noFilter: [...e1, ...e2] };
      check(
        "V9: the music is decoded as before (kept without the filter's record)",
        e1.length >= 1 && !e1[0].vad && e1[0].speech === null,
        JSON.stringify(e1),
      );
      check(
        "V9: the speech is decoded as before, with its words",
        e2.length >= 1 && !e2[0].vad && e2[0].sentences > 0 && e2[0].language === "en",
        JSON.stringify(e2),
      );
      await sleep(2000);
      check("V9: no transcription failure card", !(await failureCard(d)), await failureCard(d));
      const told = await d.eval("document.body.innerText.match(/voice filter[^\\n]*/i)?.[0] ?? ''");
      info("V9: what the person is shown about the filter", told || "nothing");
      // V10, after a restart: the main project's no-speech result is still there.
      await openMenu(d, "File", "Close Project");
      await d.waitFor("!location.pathname.startsWith('/p/')", 30_000);
      if (mcpPortHolder() === app.pid) {
        mcp = await mcp0(d, app);
        const lb = (await launchesNow(d)).length;
        await mcp.call("manage_project", { action: "open", id: main.id });
        await d.waitFor(
          "location.pathname.startsWith('/p/') && !!document.querySelector('[data-track-id]')",
          120_000,
        );
        const tr = await untilReady(mcp, "get_transcript", { clip_id: clips.music?.id });
        const m = (tr.json?.clips ?? [])[0];
        check(
          "V10: after an app restart, the music clip is still no speech",
          m?.speech === "none",
          JSON.stringify(tr.json).slice(0, 300),
        );
        await sleep(3000);
        check(
          "V10: after an app restart, nothing was transcribed again",
          (await launchesNow(d)).length === lb,
          JSON.stringify((await launchesNow(d)).slice(lb).map(brief)),
        );
      } else report.notRun.push("V10 after a restart: port 19787 not held by this app");
    };
    if (process.env.ARTDADDY_QA_VAD_ONLY === "V9") {
      main = await newProject(d, "vad84 main");
      await importAndKeep(d, main, [inputs.music.file]);
      mcp = await mcp0(d, app);
      if (!mcp) throw new Error("V9 alone needs this app on port 19787");
      await mcp.call("add_track", { id: "a_music", kind: "audio" });
      const lib = JSON.parse(
        readFileSync(path.join(main.dir, "internals", "library.json"), "utf8"),
      );
      await place(
        d,
        main,
        (lib.clips ?? []).find((c) => c.filename === inputs.music.name),
        "a_music",
        0,
      );
      clips.music =
        (savedTimeline(main)?.tracks ?? []).find((t) => t.id === "a_music")?.clips?.[0] ?? null;
      await v9Rows();
      return;
    }
    if (process.env.ARTDADDY_QA_VAD_ONLY === "V11b") {
      main = await newProject(d, "vad84 main");
      await reloadRow(d, main, inputs, "V11b", "reloadPrepass", "prepass", "afterReload2");
      return;
    }
    if (process.env.ARTDADDY_QA_VAD_ONLY === "V13") {
      main = await newProject(d, "vad84 late");
      await lateRows(d, app, main, inputs);
      return;
    }
    if (process.env.ARTDADDY_QA_VAD_ONLY === "V14") {
      main = await newProject(d, "vad84 long");
      await longRows(d, app, main, inputs);
      return;
    }
    // ── Part A, first: the rows that failed on 3156e88e, in a session of their own ──
    const redo = await newProject(d, "vad84 redo");
    await redoRows(d, app, redo, inputs, Number(savedTimeline(redo)?.canvas?.fps) || 30);
    if (process.env.ARTDADDY_QA_VAD_ONLY === "A") return;
    // ── Part B: every other row, in a fresh session ──
    await app.stop();
    mcpCached = null;
    d = await launchApp(app, "second start", standIn);
    main = await newProject(d, "vad84 main");
    const fps = Number(savedTimeline(main)?.canvas?.fps) || 30;
    report.fps = fps;

    // ── T2: a 60 s speech file, the first transcription of the run ──
    {
      const r = await importAndKeep(d, main, [inputs.speech60.file]);
      const e = r.fresh.map(entryFacts);
      report.launches.speech60 = r.launches.map(brief);
      check(
        "T2: the 60 s speech file was transcribed and kept",
        e.length >= 1,
        JSON.stringify(e.map((x) => ({ ...x, text: x.text.slice(0, 60) }))),
      );
      const first = r.launches[0];
      if (first && r.fresh[0]) {
        time(
          "captions: voice filter: transcription start to result, 60 s speech (dev build)",
          Math.round(Math.max(...r.fresh.map((f) => f.mtime)) - first.at),
        );
        time(
          "captions: voice filter: import to transcript kept, 60 s speech (dev build)",
          Math.round(Math.max(...r.fresh.map((f) => f.mtime)) - r.t0),
        );
      }
      check(
        "T2: the filter alone first, then one decode",
        JSON.stringify(r.launches.map(filterAlone)) === "[true,false]",
        JSON.stringify(report.launches.speech60),
      );
      check(
        "T2: kept with the filter's record, voice found, in English",
        e[0]?.vad && e[0]?.speech?.found === true && e[0]?.language === "en",
        JSON.stringify(e[0]?.speech ?? null),
      );
    }

    // ── V1 + T1: music only ──
    {
      const langBefore = await remembered(d);
      const paceBefore = await paceCount(d);
      const r = await importAndKeep(d, main, [inputs.music.file]);
      const e = r.fresh.map(entryFacts);
      report.launches.music = r.launches.map(brief);
      // Only this file is being transcribed: every launch since its import is its own (the filter's own launch carries
      // no file label).
      const ls = r.launches;
      check(
        "V1: the music cost ONE launch, the filter alone (no decode)",
        ls.length === 1 && filterAlone(ls[0]),
        JSON.stringify(report.launches.music),
      );
      check(
        "V1: the filter's launch heard no voice",
        /Final speech segments after filtering: 0/.test(ls[0]?.end?.stderr ?? "") ||
          /"found"\s*:\s*false/.test(ls[0]?.end?.stderr ?? "") ||
          e[0]?.speech?.found === false,
        (ls[0]?.end?.stderr ?? "").match(/speech segments[^\n]*/)?.[0] ?? "",
      );
      check(
        "V1: kept as no speech: no words, language null, filter record found=false",
        e.length === 1 &&
          e[0].vad &&
          e[0].speech?.found === false &&
          e[0].language === null &&
          e[0].sentences === 0,
        JSON.stringify(e),
      );
      if (r.launches[0] && r.fresh[0]) {
        time(
          "captions: voice filter: transcription start to result, 32.8 s music (dev build)",
          Math.round(r.fresh[0].mtime - r.launches[0].at),
        );
        time(
          "captions: voice filter: import to transcript kept, 32.8 s music (dev build)",
          Math.round(r.fresh[0].mtime - r.t0),
        );
      }
      await sleep(2000);
      check("V1: no transcription failure card", !(await failureCard(d)), await failureCard(d));
      const langAfter = await remembered(d);
      check(
        "V1: the remembered language is unchanged by the music",
        langAfter === langBefore,
        `${langBefore} -> ${langAfter}`,
      );
      const paceAfter = await paceCount(d);
      check(
        "V1: the music added nothing to the speed history",
        paceAfter === paceBefore,
        `${paceBefore} -> ${paceAfter}`,
      );
    }
    // ── V1b: a music VIDEO (the less typical member: the app extracts its sound first) ──
    {
      const r = await importAndKeep(d, main, [inputs.musicVideo.file]);
      const e = r.fresh.map(entryFacts);
      report.launches.musicVideo = r.launches.map(brief);
      check(
        "V1b: a music video is kept as no speech in one launch, the filter alone",
        r.launches.length === 1 &&
          filterAlone(r.launches[0]) &&
          e[0]?.speech?.found === false &&
          e[0]?.language === null,
        JSON.stringify({ launches: report.launches.musicVideo, kept: e }),
      );
      check("V1b: no transcription failure card", !(await failureCard(d)), await failureCard(d));
    }

    // ── V1c: the music as the builder's real-engine smoke encodes it (48 kHz stereo AAC 160k; the app extracts it) ──
    {
      const r = await importAndKeep(d, main, [inputs.music48.file]);
      const e = r.fresh.map(entryFacts);
      report.launches.music48 = r.launches.map(brief);
      check(
        "V1c: the 48 kHz stereo AAC music is kept as no speech in one launch, the filter alone",
        r.launches.length === 1 &&
          filterAlone(r.launches[0]) &&
          e[0]?.speech?.found === false &&
          e[0]?.language === null &&
          e[0]?.sentences === 0,
        JSON.stringify({ launches: report.launches.music48, kept: e }),
      );
      if (r.launches[0] && r.fresh[0])
        time(
          "captions: voice filter: transcription start to result, 32.8 s music, 48 kHz stereo AAC (dev build)",
          Math.round(r.fresh[0].mtime - r.launches[0].at),
        );
      check("V1c: no transcription failure card", !(await failureCard(d)), await failureCard(d));
    }

    // ── V2: the next speech file after the music (speech with long pauses: also V7) ──
    {
      const r = await importAndKeep(d, main, [inputs.pauses.file]);
      const e = r.fresh.map(entryFacts);
      report.launches.pauses = r.launches.map(brief);
      const decodes = r.launches.filter((l) => !filterAlone(l));
      check(
        "V2: the speech after the music: the filter, then ONE decode",
        JSON.stringify(r.launches.map(filterAlone)) === "[true,false]",
        JSON.stringify(report.launches.pauses),
      );
      check(
        "V2: that decode is greedy (beam 1), no beam-5 run",
        decodes.length === 1 && argOf(decodes[0], "-bs") === "1",
        JSON.stringify(decodes.map(brief)),
      );
      check(
        "V2: heard as English, with its voice",
        e[0]?.language === "en" && e[0]?.speech?.found === true,
        JSON.stringify(e.map((x) => ({ language: x.language, spans: x.speech?.spans?.length }))),
      );
      check(
        "V2: English is still this PC's language",
        (await remembered(d)) === "en",
        String(await remembered(d)),
      );
    }

    // ── X4 (V3's file): a plain import ──
    {
      const r = await importAndKeep(d, main, [inputs.x4.file]);
      const e = r.fresh.map(entryFacts);
      report.launches.x4 = r.launches.map(brief);
      check(
        "X4: the filter, then one decode; kept with the filter's record, voice found, English",
        JSON.stringify(r.launches.map(filterAlone)) === "[true,false]" &&
          e[0]?.vad &&
          e[0]?.speech?.found === true &&
          e[0]?.language === "en",
        JSON.stringify({
          launches: report.launches.x4,
          kept: e.map((x) => ({ ...x, text: x.text.slice(0, 80) })),
        }),
      );
      report.x4Spans = e[0]?.speech?.spans ?? null;
    }

    // ── V4 + V6: the long intro, then the batch queued behind it ──
    {
      const before = cacheNow();
      const lb = (await launchesNow(d)).length;
      const t0 = Date.now();
      await importInto(d, main, [inputs.x6.file]);
      await importInto(d, main, [
        inputs.batchEn.file,
        inputs.batchMusic.file,
        inputs.batchOther.file,
      ]);
      await kept(before, 4);
      await settle(d);
      const ls = (await launchesNow(d)).slice(lb);
      report.launches.x6AndBatch = ls.map(brief);
      const facts = [...cacheNow()]
        .filter(([k, m]) => !before.has(k) || before.get(k) !== m)
        .map(([k]) => readEntry(k))
        .filter(Boolean)
        .map((f) => ({ ...entryFacts(f), mtime: f.mtime }));
      report.kept = { ...(report.kept ?? {}), x6AndBatch: facts };
      // Which kept transcript is which: by what it says.
      const soupWords = words(SOUP);
      const score = (f) => inOrder(soupWords, words(f.text)) / soupWords.length;
      const x6 = facts.filter((f) => f.speech?.found).sort((a, b) => score(b) - score(a))[0];
      // The filter's own launches carry no file label (a job of their own kind): X6, imported alone and first, has the one
      // over one file; the batch has the one over three. A decode names its files.
      const prepasses = ls.filter((l) => filterAlone(l));
      const x6Prepass = prepasses.find((l) => filesOf(l).length === 1) ?? null;
      const x6Decodes = forFile(ls, inputs.x6.name).filter((l) => !filterAlone(l));
      check(
        "V4: the long intro: the filter, then one decode",
        !!x6Prepass && x6Decodes.length === 1 && x6Prepass.at < x6Decodes[0].at,
        JSON.stringify({ prepass: x6Prepass && brief(x6Prepass), decodes: x6Decodes.map(brief) }),
      );
      check(
        "V4: the long intro is heard as English, decoded greedily",
        x6?.language === "en" && x6Decodes.every((l) => argOf(l, "-bs") === "1"),
        JSON.stringify({ language: x6?.language, heard: x6Decodes.map((l) => brief(l).heard) }),
      );
      if (x6 && facts.length) info("V4: X6 import to kept (ms)", Math.round(x6.mtime - t0));
      const own = (n) => libraryNames.get(n) ?? n;
      const batchNames = [inputs.batchEn.name, inputs.batchMusic.name, inputs.batchOther.name].map(
        own,
      );
      const batchPrepass = prepasses.find((l) => filesOf(l).length === 3) ?? null;
      const batchDecodes = ls.filter(
        (l) => !filterAlone(l) && labelsOf(l).some((x) => batchNames.some((n) => x.includes(n))),
      );
      const handed = new Set(batchDecodes.flatMap(filesOf));
      const dropped = batchPrepass ? filesOf(batchPrepass).filter((w) => !handed.has(w)) : [];
      info("V6: how the batch ran", {
        prepass: batchPrepass && brief(batchPrepass),
        decodes: batchDecodes.map(brief),
        leftOutOfTheDecode: dropped.length,
      });
      if (!batchPrepass)
        report.notRun.push(
          `V6 batch path: no filter launch over the three files (${JSON.stringify(prepasses.map(brief))})`,
        );
      check(
        "V6: one filter launch over the three files (they shared a run)",
        !!batchPrepass,
        JSON.stringify(prepasses.map(brief)),
      );
      check(
        "V6: one decode, handed only two of the three files (the music left out)",
        batchDecodes.length === 1 && filesOf(batchDecodes[0]).length === 2 && dropped.length === 1,
        JSON.stringify({ decodes: batchDecodes.map(brief), leftOut: dropped.length }),
      );
      const langs = facts.filter((f) => f !== x6).map((f) => f.language);
      check(
        "V6: both speech files are decoded, with their words",
        facts.filter((f) => f !== x6 && f.speech?.found === true && f.sentences > 0).length === 2,
        JSON.stringify(
          facts.map((f) => ({
            language: f.language,
            found: f.speech?.found,
            sentences: f.sentences,
          })),
        ),
      );
      check(
        "V6: the music is kept as no speech (language null)",
        facts.some((f) => f.speech?.found === false && f.language === null),
        JSON.stringify(langs),
      );
      if (inputs.batchOther.language !== "en")
        check(
          `V6: each speech file in its own language (en and ${inputs.batchOther.language})`,
          langs.includes("en") && langs.includes(inputs.batchOther.language),
          JSON.stringify(langs),
        );
      await sleep(2000);
      check("V6: no transcription failure card", !(await failureCard(d)), await failureCard(d));
    }

    // ── the timeline: each file on its own audio track; X4 placed later (a frames/seconds mix-up would show) ──
    const holder = mcpPortHolder();
    if (holder !== app.pid) {
      report.notRun.push(
        `V3, V4 captions, V5, V7, V8, V10: port 19787 is held by ${holder ?? "nobody"}, not this app (${app.pid})`,
      );
      return;
    }
    mcp = await mcp0(d, app);
    const lib =
      JSON.parse(readFileSync(path.join(main.dir, "internals", "library.json"), "utf8")).clips ??
      [];
    const entry = (name) => lib.find((c) => c.filename === name);
    for (const [key, track] of [
      ["music", "a_music"],
      ["x4", "a_x4"],
      ["x6", "a_x6"],
      ["pauses", "a_pauses"],
    ]) {
      const made = await mcp.call("add_track", { id: track, kind: "audio" });
      if (made.json?.ok === false)
        throw new Error(`add_track ${track}: ${JSON.stringify(made.json)}`);
      tracks[key] = track;
    }
    const X4_AT = 5 * fps;
    await place(d, main, entry(inputs.music.name), tracks.music, 0);
    await place(d, main, entry(inputs.x4.name), tracks.x4, X4_AT);
    await place(d, main, entry(inputs.x6.name), tracks.x6, 0);
    await place(d, main, entry(inputs.pauses.name), tracks.pauses, 0);
    for (const key of ["music", "x4", "x6", "pauses"])
      clips[key] =
        (savedTimeline(main)?.tracks ?? []).find((t) => t.id === tracks[key])?.clips?.[0] ?? null;
    report.clips = Object.fromEntries(
      Object.entries(clips).map(([k, c]) => [
        k,
        c && { id: c.id, timeline_in: c.timeline_in, timeline_out: c.timeline_out },
      ]),
    );

    // ── V5: the replies an outside assistant gets ──
    {
      const lb = (await launchesNow(d)).length;
      const tr = await untilReady(mcp, "get_transcript", {});
      time(
        "captions: voice filter: get_transcript over MCP, transcripts already kept (dev build)",
        tr.totalMs,
      );
      report.replies.getTranscript = tr.json;
      const entries = tr.json?.clips ?? [];
      const musicEntry = entries.find((c) => c.clip_id === clips.music?.id);
      check(
        'V5a: get_transcript lists the music clip with speech "none" and no words',
        musicEntry?.speech === "none" &&
          Array.isArray(musicEntry?.words) &&
          musicEntry.words.length === 0,
        JSON.stringify(musicEntry ?? entries.map((c) => c.clip_id)),
      );
      const musicFrames = Math.round(inputs.music.seconds * fps);
      const ns = musicEntry?.no_speech ?? [];
      check(
        "V5a: its no-speech rows are project frames covering what it plays",
        ns.length >= 1 && ns[0][0] <= 1 && Math.abs(ns[ns.length - 1][1] - musicFrames) <= 2,
        `${JSON.stringify(ns)} vs ${musicFrames} frames`,
      );
      const x4Entry = entries.find((c) => c.clip_id === clips.x4?.id);
      const x4ns = x4Entry?.no_speech ?? [];
      check(
        "V5a: X4's entry has its words and no-speech rows at both ends, offset by where it is placed",
        x4Entry?.words?.length > 10 &&
          x4ns.length >= 2 &&
          x4ns[0][0] >= X4_AT - 1 &&
          x4ns[0][0] <= X4_AT + 1 &&
          Math.abs(x4ns[0][1] - (X4_AT + inputs.x4.onset * fps)) <= 0.6 * fps,
        JSON.stringify({
          rows: x4ns,
          expectStart: X4_AT,
          expectVoiceAt: X4_AT + inputs.x4.onset * fps,
        }),
      );
      check(
        "V5a: nothing was transcribed for it",
        (await launchesNow(d)).length === lb,
        JSON.stringify((await launchesNow(d)).slice(lb).map(brief)),
      );

      const lookClip = await mcp.call("inspect_media", { clip_id: clips.x4?.id, wait_seconds: 30 });
      report.replies.inspectX4Clip = lookClip.json;
      time("captions: voice filter: inspect_media over MCP, X4 clip_id (dev build)", lookClip.ms);
      const tc = lookClip.json?.transcript ?? {};
      // An audio look carries its unit in the transcript's own `format` (the reply has no `timing` field for audio).
      const inFrames = (t) => /start_frame/.test(String(t?.format ?? ""));
      check(
        "V5b: inspect_media with a clip_id answers in project frames, no-speech rows offset by the clip's position",
        inFrames(tc) &&
          (tc.no_speech ?? []).length >= 2 &&
          Math.abs(tc.no_speech[0][0] - X4_AT) <= 1 &&
          Math.abs(tc.no_speech[0][1] - (X4_AT + inputs.x4.onset * fps)) <= 0.6 * fps,
        JSON.stringify({
          format: tc.format,
          timing: lookClip.json?.timing ?? "(none)",
          no_speech: tc.no_speech,
          language: tc.language,
        }),
      );
      const x4Ref = entry(inputs.x4.name)?.id;
      const lookRef = await mcp.call("inspect_media", { media_ref: x4Ref, wait_seconds: 30 });
      report.replies.inspectX4Ref = lookRef.json;
      const tr2 = lookRef.json?.transcript ?? {};
      const rows = tr2.no_speech ?? [];
      check(
        "V5c: inspect_media with a media_ref answers the same stretches in SOURCE seconds",
        rows.length >= 2 &&
          rows[0][0] <= 0.05 &&
          Math.abs(rows[0][1] - inputs.x4.onset) <= 0.6 &&
          Math.abs(rows[rows.length - 1][1] - inputs.x4.seconds) <= 0.6,
        JSON.stringify({
          timing: lookRef.json?.timing,
          no_speech: rows,
          expect: [
            [0, inputs.x4.onset],
            [inputs.x4.offset, inputs.x4.seconds],
          ],
        }),
      );
      const musicRef = await mcp.call("inspect_media", {
        media_ref: entry(inputs.music.name)?.id,
        wait_seconds: 30,
      });
      report.replies.inspectMusicRef = musicRef.json;
      const mt = musicRef.json?.transcript ?? {};
      check(
        'V5c: the music by media_ref: language null, speech "none", no-speech over all of it in seconds',
        mt.language === null && mt.speech === "none" && (mt.no_speech ?? []).length >= 1,
        JSON.stringify(mt).slice(0, 400),
      );
      const musicClipLook = await mcp.call("inspect_media", {
        clip_id: clips.music?.id,
        wait_seconds: 30,
      });
      report.replies.inspectMusicClip = musicClipLook.json;
      check(
        'V5b: the music by clip_id: speech "none" in project frames',
        inFrames(musicClipLook.json?.transcript) &&
          musicClipLook.json?.transcript?.speech === "none",
        JSON.stringify(musicClipLook.json?.transcript ?? musicClipLook.json).slice(0, 400),
      );

      const captionsBefore = captionClips(main).length;
      const cap = await untilReady(mcp, "add_captions", { track_id: tracks.music });
      time(
        "captions: voice filter: add_captions over MCP on a music-only clip (dev build)",
        cap.totalMs,
      );
      report.replies.addCaptionsMusic = cap.json;
      check(
        "V5d: add_captions on the music-only clip says there is no speech",
        cap.json?.ok === false &&
          cap.json?.reason === "no_speech" &&
          /^No speech in these clips \(music, sound or silence\): /.test(cap.json?.error ?? ""),
        JSON.stringify(cap.json).slice(0, 500),
      );
      await sleep(1500);
      check(
        "V5d: and places nothing",
        captionClips(main).length === captionsBefore,
        `${captionsBefore} -> ${captionClips(main).length}`,
      );
    }

    // ── V3: captions on X4 ──
    {
      const cap = await untilReady(mcp, "add_captions", {
        track_id: tracks.x4,
        text_track_id: "captions_x4",
      });
      time("captions: voice filter: add_captions over MCP on the X4 clip (dev build)", cap.totalMs);
      report.replies.addCaptionsX4 = { ...cap.json, captions: undefined };
      const caps = await savedCaptions(main, cap.json?.caption_group);
      const secs = caps.map((c) => ({
        start: (c.timeline_in - X4_AT) / fps,
        end: (c.timeline_out - X4_AT) / fps,
        text: captionText(c),
      }));
      report.captionsX4 = secs;
      const firstWord = words(SOUP)[0];
      check("V3: captions were placed on X4", caps.length > 3, `${caps.length} captions`);
      check(
        "V3: no caption over the intro music",
        secs.every((c) => c.start >= inputs.x4.onset - 0.35),
        JSON.stringify(secs.slice(0, 2)) + ` onset ${inputs.x4.onset.toFixed(2)} s`,
      );
      check(
        "V3: no caption over the outro music",
        secs.every((c) => c.end <= inputs.x4.offset + 1.0),
        JSON.stringify(secs.slice(-2)) + ` voice ends ${inputs.x4.offset.toFixed(2)} s`,
      );
      check(
        "V3: the first caption holds the first spoken word and starts with the voice",
        secs.length > 0 &&
          words(secs[0].text)[0] === firstWord &&
          secs[0].start <= inputs.x4.onset + 1.5,
        JSON.stringify(secs[0] ?? null),
      );
      const said = inOrder(words(SOUP), words(secs.map((c) => c.text).join(" ")));
      check(
        "V3: the captions hold at least 85% of the spoken words, in order",
        said >= Math.ceil(0.85 * words(SOUP).length),
        `${said} of ${words(SOUP).length}`,
      );
    }
    // ── V4: captions on X6 (the long intro) ──
    {
      const cap = await untilReady(mcp, "add_captions", {
        track_id: tracks.x6,
        text_track_id: "captions_x6",
      });
      const caps = await savedCaptions(main, cap.json?.caption_group);
      const secs = caps.map((c) => ({
        start: c.timeline_in / fps,
        end: c.timeline_out / fps,
        text: captionText(c),
      }));
      report.captionsX6 = secs;
      const said = inOrder(words(SOUP), words(secs.map((c) => c.text).join(" ")));
      check(
        "V4: the long intro's words read correctly (at least 85% of the script, in order)",
        said >= Math.ceil(0.85 * words(SOUP).length),
        `${said} of ${words(SOUP).length}: "${secs
          .map((c) => c.text)
          .join(" ")
          .slice(0, 160)}"`,
      );
      check(
        "V4: no caption over the long intro",
        secs.length > 0 && secs.every((c) => c.start >= inputs.x6.onset - 0.35),
        JSON.stringify(secs.slice(0, 2)) + ` onset ${inputs.x6.onset.toFixed(2)} s`,
      );
    }

    // ── V7 (filter on): the pauses file's words and captions ──
    const lateness = (caps) =>
      inputs.pauses.bursts.map((b) => {
        const first = words(b.text)[0];
        const c = caps.find((x) => x.start >= b.onset - 2 && words(x.text)[0] === first);
        return c ? Number((c.start - b.onset).toFixed(2)) : null;
      });
    const masked = {};
    {
      const tr = await untilReady(mcp, "get_transcript", { clip_id: clips.pauses?.id });
      masked.words = (tr.json?.clips ?? []).flatMap((c) => c.words ?? []).length;
      const cap = await untilReady(mcp, "add_captions", {
        track_id: tracks.pauses,
        text_track_id: "captions_on",
      });
      const caps = (await savedCaptions(main, cap.json?.caption_group)).map((c) => ({
        start: c.timeline_in / fps,
        end: c.timeline_out / fps,
        text: captionText(c),
      }));
      masked.captions = caps;
      masked.late = lateness(caps);
      masked.lastWordsLate = inputs.pauses.bursts.map((b) => {
        const inBurst = caps.filter((c) => c.start >= b.onset - 2 && c.start <= b.offset + 3);
        const last = inBurst[inBurst.length - 1];
        return last ? Number((last.end - b.offset).toFixed(2)) : null;
      });
    }

    // ── V8: the off-switch ──
    {
      const off = await serveSwitch(d, false);
      check(
        "V8: the stand-in's answer turned the switch off in the app",
        off === false,
        String(off),
      );
      const r = await importAndKeep(d, main, [inputs.offSpeech.file]);
      const e = r.fresh.map(entryFacts);
      report.launches.offSpeech = r.launches.map(brief);
      check(
        "V8: switch off: a new file is decoded with no filter launch",
        r.launches.length >= 1 &&
          r.launches.every((l) => !filterAlone(l) && !l.args.includes("--vad")),
        JSON.stringify(report.launches.offSpeech),
      );
      check(
        "V8: switch off: kept without the filter's record",
        e.length >= 1 && !e[0].vad && e[0].speech === null && e[0].sentences > 0,
        JSON.stringify(e),
      );
      // A file transcribed with the filter is transcribed again, not served from the filter's transcript.
      const lb2 = (await launchesNow(d)).length;
      const tr = await untilReady(mcp, "get_transcript", { clip_id: clips.pauses?.id });
      const again = (await launchesNow(d)).slice(lb2);
      report.launches.pausesOff = again.map(brief);
      const unfilteredWords = (tr.json?.clips ?? []).flatMap((c) => c.words ?? []).length;
      check(
        "V8: switch off: the transcript made with the filter is not reused (the engine runs again, without the filter)",
        again.length >= 1 && again.every((l) => !filterAlone(l)),
        JSON.stringify(report.launches.pausesOff),
      );
      check(
        "V8: switch off: the reply carries no filter rows",
        !(tr.json?.clips ?? []).some((c) => c.no_speech),
        JSON.stringify((tr.json?.clips ?? []).map((c) => Object.keys(c))),
      );
      // V7: words kept by the filter against the decode staging runs, on the same file.
      const ratio = unfilteredWords ? masked.words / unfilteredWords : null;
      report.v7 = { maskedWords: masked.words, unfilteredWords, ratio };
      check(
        "V7: speech with long pauses keeps at least 98% of the words of the decode without the filter",
        ratio !== null && ratio >= 0.98,
        `${masked.words} of ${unfilteredWords} (${ratio?.toFixed(3)})`,
      );
      const cap = await untilReady(mcp, "add_captions", {
        track_id: tracks.pauses,
        text_track_id: "captions_off",
      });
      const capsOff = (await savedCaptions(main, cap.json?.caption_group)).map((c) => ({
        start: c.timeline_in / fps,
        end: c.timeline_out / fps,
        text: captionText(c),
      }));
      const offLate = lateness(capsOff);
      report.v7.captionStartLate = { filterOn: masked.late, filterOff: offLate };
      report.v7.lastCaptionEndAfterVoice = {
        filterOn: masked.lastWordsLate,
        filterOff: inputs.pauses.bursts.map((b) => {
          const inBurst = capsOff.filter((c) => c.start >= b.onset - 2 && c.start <= b.offset + 3);
          const last = inBurst[inBurst.length - 1];
          return last ? Number((last.end - b.offset).toFixed(2)) : null;
        }),
      };
      info(
        "V7: captions after each pause, start minus the voice (s), filter on against off (a known residual: reported, not failed)",
        report.v7.captionStartLate,
      );
      info(
        "V7: each burst's last caption end minus its voice end (s), filter on against off",
        report.v7.lastCaptionEndAfterVoice,
      );
      // Late means after the voice: a caption that starts nearer the voice than without the filter is not later.
      const worse = masked.late
        .map((v, i) =>
          v !== null && offLate[i] !== null ? Math.max(v, 0) - Math.max(offLate[i], 0) : null,
        )
        .filter((v) => v !== null);
      check(
        "V7: the filter makes no caption after a pause later than without it (0.3 s slack)",
        worse.every((v) => v <= 0.3),
        JSON.stringify(worse),
      );
      // On again: the filter's transcript is read again.
      const on = await serveSwitch(d, true);
      check("V8: the stand-in's answer turned the switch back on", on === true, String(on));
      const lb3 = (await launchesNow(d)).length;
      const back = await untilReady(mcp, "get_transcript", { clip_id: clips.pauses?.id });
      const ran = (await launchesNow(d)).slice(lb3);
      check(
        "V8: switch on again: the filter's transcript is read again, no engine launch",
        ran.length === 0 && (back.json?.clips ?? []).some((c) => Array.isArray(c.no_speech)),
        JSON.stringify({
          launches: ran.map(brief),
          keys: (back.json?.clips ?? []).map((c) => Object.keys(c)),
        }),
      );
    }

    // ── V11b: the page reloads during the filter's own launch (review finding 2; V11, the reload during the decode, ran
    // in Part A) ──
    await reloadRow(d, main, inputs, "V11b", "reloadPrepass", "prepass", "afterReload2");

    // ── V10: close and reopen ──
    {
      await openMenu(d, "File", "Close Project");
      await d.waitFor("!location.pathname.startsWith('/p/')", 30_000);
      const lb = (await launchesNow(d)).length;
      const t0 = Date.now();
      const opened = await mcp.call("manage_project", { action: "open", id: main.id });
      check(
        "V10: the project reopened over MCP",
        opened.json?.ok !== false,
        JSON.stringify(opened.json).slice(0, 200),
      );
      await d.waitFor(
        "location.pathname.startsWith('/p/') && !!document.querySelector('[data-track-id]')",
        120_000,
      );
      const tr = await untilReady(mcp, "get_transcript", { clip_id: clips.music?.id });
      time(
        "captions: voice filter: reopen the project to get_transcript over MCP (dev build)",
        Date.now() - t0,
      );
      const m = (tr.json?.clips ?? [])[0];
      check(
        "V10: after reopening, the music clip is still no speech",
        m?.speech === "none" && m?.words?.length === 0,
        JSON.stringify(tr.json).slice(0, 300),
      );
      await sleep(3000);
      check(
        "V10: and nothing was transcribed again",
        (await launchesNow(d)).length === lb,
        JSON.stringify((await launchesNow(d)).slice(lb).map(brief)),
      );
    }

    // ── V13: speech that starts after a long intro, in a project of its own ──
    await lateRows(d, app, await newProject(d, "vad84 late"), inputs);

    // ── V14: what a long intro costs, in a project of its own ──
    await longRows(d, app, await newProject(d, "vad84 long"), inputs);

    // ── V9: the filter cannot start: its model is not in the install ──
    await v9Rows();
  } finally {
    if (existsSync(FILTER_MODEL_HIDDEN)) {
      try {
        renameSync(FILTER_MODEL_HIDDEN, FILTER_MODEL);
      } catch (e) {
        report.cleanupError = `could not put the filter's model back: ${e.message}`;
      }
    }
    report.engine.after = engineFiles();
    if (app.d) {
      try {
        await app.d.key("Escape");
        if (await app.d.eval("location.pathname.startsWith('/p/')")) {
          await openMenu(app.d, "File", "Close Project");
          await app.d.waitFor("!location.pathname.startsWith('/p/')", 20_000).catch(() => {});
        }
        const mine =
          (await app.d
            .eval(
              `import('/src/store/projects.ts').then(async ({ useProjects }) => {
            await useProjects.getState().refresh();
            return useProjects.getState().projects.map((p) => p.id).filter((id) => /^sweep_qa_export_vad84/.test(id));
          }, () => [])`,
            )
            .catch(() => [])) ?? [];
        // And any this lane's earlier runs left on disk (a run that ended badly): through the app as well.
        const onDisk = existsSync(projectsRoot())
          ? readdirSync(projectsRoot()).filter((n) => /^sweep_qa_export_vad84/.test(n))
          : [];
        report.projectsFound = { byTheApp: mine, onDisk };
        report.projectsRemoved = await removeProjects(app.d, [...new Set([...mine, ...onDisk])]);
      } catch (e) {
        report.cleanupError = String(e?.message ?? e);
      }
    }
    await app.stop();
    await page.close();
    standIn.stop();
  }
}

main()
  .catch((e) => {
    report.error = String(e?.stack ?? e);
    console.error(e);
  })
  .finally(() => {
    report.ended = new Date().toISOString();
    writeFileSync(path.join(runDir, "report.json"), JSON.stringify(report, null, 2));
    console.log(`report: ${path.join(runDir, "report.json")}`);
    const failed = report.error || report.checks.some((c) => c.ok === false && !c.bug && !c.info);
    process.exit(failed ? 1 : 0);
  });
