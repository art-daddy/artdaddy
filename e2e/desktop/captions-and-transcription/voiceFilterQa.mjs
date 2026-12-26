// The voice filter lane (./voiceFilter.mjs) on a machine that has neither the speech model nor a recording in a
// language other than English, such as the QA VM: both are fetched (free, pinned downloads), the model the app's way
// (same file, same checksum as src/tools/modelManifest.ts), and removed again after the run.
//
//   node --experimental-websocket e2e/desktop/captions-and-transcription/voiceFilterQa.mjs [late|long]
//
// `late` runs only V13 (speech in another language after 27 s of music, art-daddy/backlog#325) and `long` only V14 (what
// 2 minutes of music before it cost). The other language is
// Japanese: five FLEURS ja_jp test recordings (Google, CC BY 4.0, huggingface.co/datasets/google/fleurs), joined.
// The run's report and logs are copied into QA_RUN_DIR when it is set.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  copyFileSync,
  createReadStream,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
} from "node:fs";
import path from "node:path";

import { testDataRoot } from "../webdriver.mjs";
import { root } from "../export/app.mjs";

const MODEL_URL =
  "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small.bin";
const MODEL_SHA256 = "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b";
const FLEURS =
  "https://huggingface.co/datasets/google/fleurs/resolve/main/data/ja_jp/audio/test.tar.gz";
const CLIPS = [
  "10086073819084529371",
  "10112379500600537933",
  "10174984673310355687",
  "1036356791308610933",
  "10746508960655553792",
];

const model = path.join(testDataRoot(), "models", "ggml-small.bin");
const assets = path.join(root, "reports", "qa", "voice-filter", "assets");
const runs = path.join(root, "reports", "qa", "voice-filter");
const ffmpeg = path.join(
  root,
  "src-tauri",
  "binaries",
  "artdaddy-ffmpeg-x86_64-pc-windows-msvc.exe",
);

function run(exe, args, what, options = {}) {
  const r = spawnSync(exe, args, { stdio: "inherit", ...options });
  if (r.status !== 0) throw new Error(`${what} failed (${r.status ?? r.error?.message})`);
}

function download(url, out) {
  const t0 = Date.now();
  const part = `${out}.part`;
  run("curl.exe", ["-sSfL", "--retry", "3", "-o", part, url], `download of ${url}`);
  renameSync(part, out);
  console.log(
    `downloaded ${path.basename(out)} (${statSync(out).size} bytes) in ${Date.now() - t0} ms`,
  );
}

function sha256(file) {
  return new Promise((resolve, reject) => {
    const hash = createHash("sha256");
    createReadStream(file)
      .on("error", reject)
      .on("data", (d) => hash.update(d))
      .on("end", () => resolve(hash.digest("hex")));
  });
}

async function fetchModel() {
  if (existsSync(model)) return false;
  mkdirSync(path.dirname(model), { recursive: true });
  download(MODEL_URL, model);
  const got = await sha256(model);
  if (got !== MODEL_SHA256) {
    rmSync(model);
    throw new Error(`ggml-small.bin: sha256 ${got}, not ${MODEL_SHA256}`);
  }
  return true;
}

function fetchJapanese() {
  const out = path.join(assets, "ja.wav");
  if (existsSync(out)) return out;
  const unpack = path.join(assets, "fleurs");
  mkdirSync(unpack, { recursive: true });
  const archive = path.join(assets, "ja_jp-test.tar.gz");
  download(FLEURS, archive);
  // The system's tar (bsdtar), whose member names are patterns.
  const tar = path.join(process.env.SystemRoot || "C:\\Windows", "System32", "tar.exe");
  run(tar, ["-xzf", archive, "-C", unpack, ...CLIPS.map((c) => `*${c}.wav`)], "tar");
  rmSync(archive);
  const found = readdirSync(unpack, { recursive: true }).map(String);
  const files = CLIPS.map((c) => {
    const f = found.find((n) => n.endsWith(`${c}.wav`));
    if (!f) throw new Error(`FLEURS clip ${c} is not in the archive`);
    return path.join(unpack, f);
  });
  const graph =
    files
      .map((_, i) => `[${i}:a]aformat=sample_rates=16000:channel_layouts=mono[a${i}]`)
      .join(";") +
    `;${files.map((_, i) => `[a${i}]`).join("")}concat=n=${files.length}:v=0:a=1[out]`;
  const args = ["-y", "-v", "error", ...files.flatMap((f) => ["-i", f])];
  run(ffmpeg, [...args, "-filter_complex", graph, "-map", "[out]", out], "ffmpeg concat");
  return out;
}

const runDirs = () =>
  existsSync(runs) ? readdirSync(runs).filter((n) => n.startsWith("run-")) : [];

let code = 1;
let fetchedModel = false;
const before = new Set(runDirs());
try {
  fetchedModel = await fetchModel();
  const speech = fetchJapanese();
  const env = {
    ...process.env,
    ARTDADDY_QA_OTHER_SPEECH: speech,
    ARTDADDY_QA_OTHER_LANGUAGE: "ja",
  };
  if (process.argv[2] === "late") env.ARTDADDY_QA_VAD_ONLY = "V13";
  if (process.argv[2] === "long") env.ARTDADDY_QA_VAD_ONLY = "V14";
  const harness = path.join(
    root,
    "e2e",
    "desktop",
    "captions-and-transcription",
    "voiceFilter.mjs",
  );
  const r = spawnSync(process.execPath, ["--experimental-websocket", harness], {
    cwd: root,
    env,
    stdio: "inherit",
  });
  code = r.status ?? 1;
} catch (e) {
  console.error(e);
} finally {
  if (process.env.QA_RUN_DIR) {
    for (const name of runDirs().filter((n) => !before.has(n))) {
      const into = path.join(process.env.QA_RUN_DIR, "voice-filter", name);
      mkdirSync(into, { recursive: true });
      for (const f of readdirSync(path.join(runs, name), { withFileTypes: true }))
        if (f.isFile()) copyFileSync(path.join(runs, name, f.name), path.join(into, f.name));
    }
  }
  if (fetchedModel) rmSync(model, { force: true });
  rmSync(assets, { recursive: true, force: true });
}
process.exit(code);
