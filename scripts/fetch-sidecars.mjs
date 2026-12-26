#!/usr/bin/env node
// Fetch the REAL per-platform sidecar binaries into src-tauri/binaries/<name>-<triple>
// for a RELEASE build. setup-sidecars.mjs only copies host PATH binaries (dev);
// this downloads self-contained builds so the shipped app needs nothing installed.
// Also the voice filter's model (data, the same on every platform) into src-tauri/resources/speech/.
// Idempotent: skips a binary that already exists (pass --force to refetch).
//
//   node scripts/fetch-sidecars.mjs [--only yt-dlp,ffmpeg,whisper-cli,voice-filter] [--force]
//   TARGET_TRIPLE=aarch64-apple-darwin node scripts/fetch-sidecars.mjs   (cross)
import { execSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  describeDownloadFailure,
  describeGhFailure,
  downloadVerified,
  ffmpegPin,
  httpFailure,
  isPinnedBuild,
  matchesSha256,
  nodeLicenceBeside,
  stagedNodeLicence,
  stalePaths,
  voiceFilterPin,
  voiceFilterUrl,
  ytDlpPin,
} from "./sidecarStaging.mjs";
import { checkWhisper, verifyWhisperUnicodeProof, verifyWhisperVadProof } from "./smoke-whisper.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const binariesDir = join(here, "..", "src-tauri", "binaries");
const whisperResDir = join(here, "..", "src-tauri", "resources", "whisper");
// The voice filter's model (art-daddy/backlog#318): data the engine reads, bundled on every platform. Its name, size,
// SHA-256 and place in the bundle are speechVoiceFilter.ts's, the one authority; its own folder, because the whisper
// folder is pruned of anything the engine's zip did not bring.
const voiceFilter = voiceFilterPin(readFileSync(join(here, "..", "src", "tools", "speechVoiceFilter.ts"), "utf8"));
const stagedVoiceFilter = join(here, "..", "src-tauri", ...voiceFilter.resource.split("/"));
// Same source of truth the app and tauri.conf.json use; a literal here would stage a
// file under a name the externalBin entry cannot find, and only fail at runtime.
const { identity } = JSON.parse(readFileSync(join(here, "..", "src", "brand.json"), "utf8"));
const BROWSER_BIN = `${identity.sidecarPrefix}-browser`;
const packagedName = (name) => (name === BROWSER_BIN ? name : `${identity.sidecarPrefix}-${name}`);

function hostTriple() {
  try {
    const m = execSync("rustc -vV", { encoding: "utf8" }).match(/host:\s*(\S+)/);
    if (m) return m[1];
  } catch {
    /* no rustc -> platform guess */
  }
  const arch = process.arch === "arm64" ? "aarch64" : "x86_64";
  if (process.platform === "win32") return `${arch}-pc-windows-msvc`;
  if (process.platform === "darwin") return `${arch}-apple-darwin`;
  return `${arch}-unknown-linux-gnu`;
}

const argv = process.argv.slice(2);
const force = argv.includes("--force");
const onlyIdx = argv.indexOf("--only");
const only = onlyIdx >= 0 && argv[onlyIdx + 1] ? new Set(argv[onlyIdx + 1].split(",")) : null;

const triple = process.env.TARGET_TRIPLE || hostTriple();
const nativeBuild = triple === hostTriple();
const osName = triple.includes("windows") ? "win" : triple.includes("darwin") ? "mac" : "linux";
const ext = osName === "win" ? ".exe" : "";
mkdirSync(binariesDir, { recursive: true });
const tmp = mkdtempSync(join(tmpdir(), "artdaddy-fetch-"));

const staged = (name) => join(binariesDir, `${packagedName(name)}-${triple}${ext}`);
const stagedId = (name) => join(binariesDir, `${name}-${triple}${ext}`);
const want = (name) => !only || only.has(name);

async function fetchBytes(url) {
  const res = await fetch(url, { redirect: "follow" });
  if (!res.ok) throw httpFailure(res.status, url);
  return Buffer.from(await res.arrayBuffer());
}
// A dropped connection or a 5xx is tried again (a macOS runner lost its ffmpeg download twice in a
// month with a bare "fetch failed"); bytes that do not match the pin are never fetched twice.
async function downloadPinned({ url, sha256 }, dest) {
  console.log(`  GET ${url}`);
  const bytes = await downloadVerified({ url, sha256 }, fetchBytes, {
    onRetry: ({ failed, of, error, waitMs }) =>
      console.warn(`  ${describeDownloadFailure(error)}; attempt ${failed} of ${of} failed, trying again in ${waitMs / 1000}s`),
  });
  writeFileSync(dest, bytes);
  return dest;
}
/** What a staged ffmpeg/ffprobe says it is (empty when it cannot run here). */
function stagedVersion(name) {
  const r = spawnSync(staged(name), ["-hide_banner", "-version"], { encoding: "utf8", timeout: 30_000 });
  return `${r.stdout ?? ""}${r.stderr ?? ""}`;
}
const stagedFfmpegIsPinned = () =>
  ["ffmpeg", "ffprobe"].every((n) => isPinnedBuild(stagedVersion(n), ffmpegPin(triple)));
/** The staged yt-dlp is byte-for-byte the pinned one. Needs no run, so it also holds for a cross build. */
const stagedYtDlpIsPinned = () => existsSync(staged("yt-dlp")) && matchesSha256(readFileSync(staged("yt-dlp")), ytDlpPin(osName).sha256);
/** The staged voice filter is byte-for-byte the pinned model. */
const stagedVoiceFilterIsPinned = () => {
  if (!existsSync(stagedVoiceFilter) || statSync(stagedVoiceFilter).size !== voiceFilter.bytes) return false;
  return matchesSha256(readFileSync(stagedVoiceFilter), voiceFilter.sha256);
};
function extract(archive, outDir) {
  mkdirSync(outDir, { recursive: true });
  execSync(`tar -xf "${archive}" -C "${outDir}"`, { stdio: "inherit" }); // bsdtar handles .zip + .tar.*
}
function stage(name, srcFile) {
  const dst = staged(name);
  copyFileSync(srcFile, dst);
  if (osName !== "win") chmodSync(dst, 0o755);
  console.log(`  staged ${name} -> ${dst} (${(statSync(dst).size / 1e6).toFixed(1)} MB)`);
}
function firstDir(parent) {
  return readdirSync(parent, { withFileTypes: true }).find((e) => e.isDirectory())?.name;
}
function findFile(dir, pred) {
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) {
      const r = findFile(p, pred);
      if (r) return r;
    } else if (pred(e.name)) return p;
  }
  return null;
}

function findFiles(dir, pred) {
  const out = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...findFiles(p, pred));
    else if (pred(e.name)) out.push(p);
  }
  return out;
}

async function fetchYtDlp() {
  const pin = ytDlpPin(osName);
  stage("yt-dlp", await downloadPinned(pin, join(tmp, pin.name)));
}

// The same file on every platform, and no program: the engine reads it when the app passes `-vm <its path>`.
async function fetchVoiceFilter() {
  const download = await downloadPinned(
    { url: voiceFilterUrl(voiceFilter), sha256: voiceFilter.sha256 },
    join(tmp, voiceFilter.file),
  );
  mkdirSync(dirname(stagedVoiceFilter), { recursive: true });
  copyFileSync(download, stagedVoiceFilter);
  console.log(`  staged the voice filter ${voiceFilter.file} -> ${stagedVoiceFilter} (${statSync(stagedVoiceFilter).size} bytes)`);
}

async function fetchFfmpeg() {
  const pin = ffmpegPin(triple);
  if (osName === "mac") {
    // NOT evermeet.cx: it publishes x86_64 ONLY, so an Apple Silicon app got an Intel
    // ffmpeg that needs Rosetta — a missing binary with extra steps. These are static
    // arm64/amd64 builds. The `lipo -archs` gate in the macOS workflow is what caught it.
    for (const archive of pin.archives) {
      const n = archive.name;
      const out = join(tmp, `${n}-out`);
      extract(await downloadPinned(archive, join(tmp, `${n}.zip`)), out);
      stage(n, join(out, n));
    }
    return;
  }
  const out = join(tmp, "ffmpeg-out");
  extract(await downloadPinned(pin.archives[0], join(tmp, `ffmpeg-arc`)), out);
  const top = firstDir(out);
  stage("ffmpeg", join(out, top, "bin", `ffmpeg${ext}`));
  stage("ffprobe", join(out, top, "bin", `ffprobe${ext}`));
}

// The Vulkan build this repo produces (.github/workflows/whisper-windows.yml). Upstream's
// Windows zip is CPU-ONLY, which is what made a 58-minute podcast take 21 minutes; the only
// upstream GPU prebuilts are NVIDIA cuBLAS at 257-640 MB. Pin the tag: "latest" would let a
// rebuild change what users get with no commit here.
//
// These three are TWINS of the workflow — the tag is built there from its two pinned inputs
// and the asset from its Compress-Archive name. They drifted within an hour of being written
// (an SDK bump moved the tag), and the only symptom would have been a silent CPU fallback, so
// src/contract/whisperVulkan.test.ts now derives the expected values from the workflow and
// fails if these disagree. Change one, run that test.
// The repo that publishes the Vulkan build. Overridable so moving the project between GitHub
// accounts does not need a code change — getting it wrong is invisible at runtime, because the
// download just fails and the app falls back to a slower CPU build.
const WHISPER_VULKAN_REPO = process.env.ARTDADDY_WHISPER_VULKAN_REPO ?? "art-daddy/artdaddy";
const WHISPER_VULKAN_TAG = "whisper-vulkan-v1.9.2-sdk1.4.357.0-b4";
const WHISPER_VULKAN_ASSET = "whisper-vulkan-win-x64.zip";
const WHISPER_UPSTREAM_TAG = "v1.9.2";

/** Download a release asset from this (PRIVATE) repo via the gh CLI, which already holds the
 *  developer's credentials — a plain HTTPS GET 404s on a private release.
 *
 *  Returns `{ file }` or `{ reason }` rather than null: the caller falls back to a CPU-only
 *  build whose only symptom is being slow, so the reason is the entire signal that something
 *  needs fixing, and "one of these three things" is not a reason. */
function ghDownload(repo, tag, asset, destDir) {
  try {
    execSync("gh --version", { stdio: "pipe" });
  } catch {
    return { reason: describeGhFailure({ ghInstalled: false }) };
  }
  try {
    mkdirSync(destDir, { recursive: true });
    execSync(
      `gh release download ${tag} --repo ${repo} --pattern ${asset} --dir "${destDir}" --clobber`,
      { stdio: "pipe" },
    );
    const file = join(destDir, asset);
    return existsSync(file)
      ? { file }
      : { reason: `gh exited 0 but ${asset} is not in ${destDir}` };
  } catch (e) {
    // execSync puts the child's output on the error, not the message; stdio:"pipe" is what
    // makes it available at all.
    const stderr = `${e?.stderr ?? ""}\n${e?.stdout ?? ""}\n${e?.message ?? ""}`;
    return { reason: describeGhFailure({ ghInstalled: true, stderr }) };
  }
}

async function fetchWhisper() {
  if (osName !== "win") {
    console.warn(
      "  whisper-cli: no reliable prebuilt for this OS — build whisper.cpp (make) and stage the binary + its libs.",
    );
    return;
  }
  const out = join(tmp, "whisper-out");
  const vulkan = ghDownload(
    WHISPER_VULKAN_REPO,
    WHISPER_VULKAN_TAG,
    WHISPER_VULKAN_ASSET,
    join(tmp, "whisper-gh"),
  );
  if (!vulkan.file)
    throw new Error(`Unicode-safe whisper build ${WHISPER_VULKAN_TAG} is unavailable: ${vulkan.reason}. Refusing an upstream fallback without the Windows path fixes.`);
  extract(vulkan.file, out);
  // The release zip ALSO ships whisper.cpp's DEPRECATION SHIMS (the retired
  // `main.exe`, plus copies under examples/deprecation-warning/): tiny stubs that
  // print "this binary is deprecated" and exit 1. Accepting `main.exe` staged one
  // of those, which leaves transcription silently dead. Match the real binary by
  // exact name and drop anything from a deprecation path; smokeWhisper() then
  // PROVES the staged file behaves like whisper.
  const candidates = findFiles(out, (n) => n === "whisper-cli.exe").filter(
    (p) => !/deprecat/i.test(p),
  );
  if (!candidates.length)
    throw new Error("whisper-cli.exe not found in the release zip (only deprecation shims?)");
  const exe = candidates[0];
  const unicodeProof = findFile(out, (name) => name === "whisper-unicode-proof.json");
  if (!unicodeProof) throw new Error("whisper build has no native Unicode-path proof");
  verifyWhisperUnicodeProof(exe, join(dirname(exe), "whisper.dll"), unicodeProof);
  // From -b4 on the zip also carries the voice-filter proof (art-daddy/backlog#318): a build without it predates the
  // patch, and the app would keep no word it transcribes with the filter on.
  const vadProof = findFile(out, (name) => name === "whisper-vad-proof.json");
  if (!vadProof) throw new Error("whisper build has no voice-filter proof: it predates the voice-filter JSON patch");
  verifyWhisperVadProof(exe, join(dirname(exe), "whisper.dll"), vadProof);
  stage("whisper-cli", exe);
  copyFileSync(unicodeProof, `${staged("whisper-cli")}.unicode.json`);
  copyFileSync(vadProof, `${staged("whisper-cli")}.vad.json`);
  // The Windows whisper.cpp release is a DYNAMIC build: whisper-cli.exe cannot
  // load without its sibling runtime DLLs (ggml*.dll, whisper.dll, …). Ship them
  // as a bundled RESOURCE (resources/whisper/); the runner points whisper-cli's
  // cwd there so Windows' loader resolves them. Without this the installer's
  // transcription is silently dead — the exe alone can't start.
  const dlls = findFiles(dirname(exe), (n) => n.toLowerCase().endsWith(".dll"));
  if (!dlls.length)
    throw new Error(
      "whisper release zip staged no runtime DLLs (expected the dynamic ggml*.dll/whisper.dll set)",
    );
  mkdirSync(whisperResDir, { recursive: true });
  for (const dll of dlls) {
    const dst = join(whisperResDir, basename(dll));
    copyFileSync(dll, dst);
    console.log(`  staged whisper dll -> ${dst} (${(statSync(dst).size / 1e6).toFixed(1)} MB)`);
  }
  // Staged BEFORE the prune below, and named in its keep-list: the pruner deletes anything the
  // zip did not contain, and the VC++ runtime never comes from the zip.
  const vcRuntime = stageVcRuntime();
  // Copying never deletes, so the directory accumulated whatever earlier fetches put there —
  // it still held SDL2.dll from the pre-Vulkan zip. That is a LOAD PATH: ggml scans it for
  // ggml-*.dll, so a backend from a previous build sits there as a candidate to load next to
  // the current set, and gets bundled into every installer besides.
  for (const gone of stalePaths(readdirSync(whisperResDir), [
    ...dlls.map((d) => basename(d)),
    ...vcRuntime,
  ])) {
    rmSync(join(whisperResDir, gone), { force: true });
    console.log(`  pruned stale ${gone} (not part of this build)`);
  }
  console.log(`  staged ${dlls.length} whisper runtime DLL(s) into resources/whisper/`);
  // Say which BACKEND shipped. ggml picks a backend at runtime, so a CPU-only set behaves
  // identically to a GPU one except for taking minutes instead of seconds — the difference
  // has to be visible here, not inferred later from a slow transcript.
  const hasVulkan = dlls.some((d) => /ggml-vulkan\.dll$/i.test(d));
  console.log(
    hasVulkan
      ? "  whisper backend: VULKAN (GPU when the machine has a usable driver, CPU otherwise)"
      : "  whisper backend: CPU ONLY — no ggml-vulkan.dll in this build",
  );
}

/** The MSVC runtime the staged whisper binaries STATICALLY import.
 *
 *  vcomp140 is OpenMP, imported by every ggml-cpu-*.dll rather than by the exe — shipping only
 *  the three whisper-cli names left the CPU backends unloadable on the machines this staging
 *  exists for. src/contract/whisperRuntimeDeps.test.ts reads the real import tables so the
 *  next addition is caught rather than guessed. */
const VC_RUNTIME_DLLS = [
  "msvcp140.dll",
  "vcruntime140.dll",
  "vcruntime140_1.dll",
  "vcomp140.dll",
];

/** Ship the Visual C++ runtime beside whisper, because a clean Windows does not have it.
 *
 *  whisper-cli.exe imports MSVCP140/VCRUNTIME140/VCRUNTIME140_1 at LOAD time. They arrive with
 *  the Visual C++ redistributable, which is on every dev box and every CI runner and on no
 *  fresh install — so this was invisible to everyone who built or tested the app. A machine
 *  without it cannot start the process at all: exit 0xC0000135, EMPTY stderr, no message the
 *  app can report. One user produced 56 of those in a single session and got no transcript,
 *  no captions, and no explanation. ffmpeg/ffprobe/yt-dlp are unaffected — they are static
 *  builds with no MSVC dependency, which is exactly why this looked like "whisper is broken"
 *  rather than "this machine is missing a runtime". */
function stageVcRuntime() {
  if (osName !== "win") return [];
  const wanted = new Set(VC_RUNTIME_DLLS);
  const found = new Map();
  for (const root of vcRedistRoots()) {
    // Newest redist version first, so a box with several VS toolsets ships one coherent set.
    for (const p of findFiles(root, (n) => wanted.has(n.toLowerCase())).sort().reverse()) {
      if (!/[\\/]x64[\\/]/i.test(p)) continue; // never stage the 32-bit copies
      const key = basename(p).toLowerCase();
      if (!found.has(key)) found.set(key, p);
    }
  }
  // Last resort: the live system copies. Same files, minus the redistributable licence folder.
  for (const name of wanted) {
    if (found.has(name)) continue;
    const sys = join(process.env.WINDIR || "C:\\Windows", "System32", name);
    if (existsSync(sys)) found.set(name, sys);
  }
  const missing = VC_RUNTIME_DLLS.filter((n) => !found.has(n));
  if (missing.length) {
    throw new Error(
      `cannot stage the Visual C++ runtime whisper-cli needs (${missing.join(", ")}). ` +
        "Install the VC++ redistributable or Visual Studio on this machine — shipping without " +
        "it leaves transcription dead on every clean Windows install.",
    );
  }
  mkdirSync(whisperResDir, { recursive: true });
  const staged = [];
  for (const [name, src] of found) {
    copyFileSync(src, join(whisperResDir, name));
    staged.push(name);
  }
  console.log(`  staged the VC++ runtime beside whisper: ${staged.join(", ")}`);
  return staged;
}

/** Visual Studio's redistributable folders (any edition/year), newest first. */
function vcRedistRoots() {
  const roots = [];
  for (const pf of [process.env.ProgramFiles, process.env["ProgramFiles(x86)"]]) {
    if (!pf) continue;
    const vs = join(pf, "Microsoft Visual Studio");
    if (!existsSync(vs)) continue;
    for (const year of readdirSync(vs)) {
      for (const edition of readdirSync(join(vs, year)).map((e) => join(vs, year, e))) {
        const redist = join(edition, "VC", "Redist", "MSVC");
        if (existsSync(redist)) roots.push(redist);
      }
    }
  }
  return roots;
}

// Prove the staged whisper-cli is REAL whisper — not merely that a process started. The
// verdict lives in scripts/smoke-whisper.mjs because the macOS build workflow needs the
// SAME check; a second copy here would be the one that stops catching a shim.
// Runs on any host, not just Windows: a mac build is exactly as capable of staging a dud.
function smokeWhisper() {
  if (triple !== hostTriple()) return; // can't run a foreign binary
  // The DLL dir only exists on Windows; spawning with a cwd that isn't there fails
  // outright, which would read as "the binary is bad".
  const cwd = osName === "win" ? whisperResDir : undefined;
  const r = checkWhisper(staged("whisper-cli"), { cwd });
  if (!r.ok) {
    console.error(`\n[fetch-sidecars] the staged whisper-cli is unusable: ${r.reason}`);
    console.error(`  first line of output: ${r.output.trim().split(/\r?\n/)[0] || "(none)"}`);
    console.error("  transcription would be silently dead for every user.");
    process.exit(1);
  }
  console.log("[fetch-sidecars] whisper-cli smoke: real whisper binary, libraries load OK.");
}

// The browser sidecar = the Node runtime that runs the bundled Playwright
// script (there's no downloadable binary — Node IS the sidecar). Stage the CURRENT
// node, but only when building for the HOST triple: a host Node can't run on
// another OS, so a cross-target build must supply that platform's Node itself.
function fetchBrowserSidecar() {
  if (triple !== hostTriple()) {
    console.warn(
      `  SKIP ${BROWSER_BIN}: cross-target ${triple} != host ${hostTriple()} — supply that platform's Node as ${staged(BROWSER_BIN)}`,
    );
    return;
  }
  const dst = staged(BROWSER_BIN);
  copyFileSync(process.execPath, dst);
  if (osName !== "win") chmodSync(dst, 0o755);
  // For scripts/licences.mjs, so a build needs no network for it, whatever Node runs the build.
  const licence = nodeLicenceBeside(process.execPath);
  const kept = stagedNodeLicence(join(here, "..", "src-tauri"), triple);
  rmSync(kept, { force: true });
  if (licence) {
    mkdirSync(dirname(kept), { recursive: true });
    copyFileSync(licence, kept);
  }
  console.log(`  staged ${BROWSER_BIN} (node ${process.version}) -> ${dst}`);
}

// ffmpeg + ffprobe come from one fetch; whisper is win-only prebuilt; the browser
// is the host Node (staged last so the externalBin guard below sees all of them).
const TASKS = [
  ["yt-dlp", fetchYtDlp, ["yt-dlp"]],
  ["ffmpeg", fetchFfmpeg, ["ffmpeg", "ffprobe"]],
  ["whisper-cli", fetchWhisper, ["whisper-cli"]],
  [BROWSER_BIN, fetchBrowserSidecar, [BROWSER_BIN]],
];

async function main() {
  console.log(`[fetch-sidecars] triple=${triple} os=${osName}`);
  for (const [key, fn, produces] of TASKS) {
    if (!produces.some(want)) continue;
    if (!force && produces.every((n) => existsSync(staged(n)))) {
      // A staged ffmpeg from before the pin (or an older pin) is replaced, never kept.
      if (key === "ffmpeg" && nativeBuild && !stagedFfmpegIsPinned()) {
        console.log(`  ${key} is staged but is not the pinned ${ffmpegPin(triple).version}; refetching`);
      } else if (key === "yt-dlp" && !stagedYtDlpIsPinned()) {
        console.log(`  ${key} is staged but is not the pinned ${ytDlpPin(osName).version}; refetching`);
      } else if (key === "whisper-cli" && osName === "win" && !existsSync(`${staged("whisper-cli")}.unicode.json`)) {
        console.log("  whisper-cli lacks Unicode-path proof; refetching the corrected artifact");
      } else if (key === "whisper-cli" && osName === "win" && !existsSync(`${staged("whisper-cli")}.vad.json`)) {
        console.log("  whisper-cli lacks the voice-filter proof (a build before the patch); refetching the pinned build");
      } else {
        console.log(`  skip ${key} (already staged; --force to refetch)`);
        continue;
      }
    }
    try {
      await fn();
    } catch (e) {
      console.warn(`  FAILED ${key}: ${e.message}`);
    }
  }
  if (want("voice-filter")) {
    if (!force && stagedVoiceFilterIsPinned()) console.log("  skip voice-filter (already staged; --force to refetch)");
    else {
      try {
        await fetchVoiceFilter();
      } catch (e) {
        console.warn(`  FAILED voice-filter: ${e.message}`);
      }
    }
  }
  rmSync(tmp, { recursive: true, force: true });

  // Guard (F8): fail loudly if any externalBin the bundler needs is missing for
  // this triple, so `tauri build` can't die deep in bundling with a cryptic error
  // — or, worse, a dev's lingering gitignored binary hide the gap from CI. The
  // authoritative list is tauri.conf.json's externalBin. A partial `--only` run
  // intentionally stages a subset, so it's exempt.
  if (!only) {
    const confPath = join(here, "..", "src-tauri", "tauri.conf.json");
    const required = (JSON.parse(readFileSync(confPath, "utf8")).bundle?.externalBin ?? []).map(
      (b) => b.split("/").pop(),
    );
    const missing = required.filter((n) => !existsSync(stagedId(n)));
    if (missing.length) {
      console.error(
        `\n[fetch-sidecars] MISSING externalBin for ${triple} (tauri build would fail at bundling):`,
      );
      for (const n of missing) console.error(`  ${stagedId(n)}`);
      process.exit(1);
    }
    console.log(
      `[fetch-sidecars] verified all ${required.length} externalBin present for ${triple}.`,
    );
  }

  // The artifact, not the download: a failed fetch is only a warning above and would leave an
  // older yt-dlp staged, which every guard so far accepts.
  if (want("yt-dlp")) {
    const pin = ytDlpPin(osName);
    if (!stagedYtDlpIsPinned()) {
      console.error(`\n[fetch-sidecars] the staged yt-dlp (${staged("yt-dlp")}) is not the pinned ${pin.version} (sha256 ${pin.sha256}).`);
      process.exit(1);
    }
    console.log(`[fetch-sidecars] verified yt-dlp is the pinned ${pin.version}.`);
  }

  // The artifact, not the download, as for yt-dlp: the bundle lists resources/speech/*, and a missing or different
  // model would leave every transcription without its voice filter.
  if (want("voice-filter")) {
    if (!stagedVoiceFilterIsPinned()) {
      console.error(`\n[fetch-sidecars] the staged voice filter (${stagedVoiceFilter}) is not the pinned ${voiceFilter.file} (${voiceFilter.bytes} bytes, sha256 ${voiceFilter.sha256}).`);
      process.exit(1);
    }
    console.log(`[fetch-sidecars] verified the voice filter is the pinned ${voiceFilter.file}.`);
  }

  // The artifact, not the download: a failed fetch is only a warning above and would leave an
  // older ffmpeg staged, which every guard so far accepts. A cross build cannot run its binaries.
  if (want("ffmpeg") || want("ffprobe")) {
    const pin = ffmpegPin(triple);
    if (!nativeBuild) {
      console.log(`[fetch-sidecars] ${triple} cannot run here; its ffmpeg pin is checked on a native build.`);
    } else {
      const off = ["ffmpeg", "ffprobe"].filter((n) => !isPinnedBuild(stagedVersion(n), pin));
      if (off.length) {
        console.error(`\n[fetch-sidecars] staged ${off.join(" and ")} is not the pinned ${pin.version}:`);
        for (const n of off) console.error(`  ${staged(n)}: ${stagedVersion(n).split(/\r?\n/)[0] || "(did not run)"}`);
        process.exit(1);
      }
      console.log(`[fetch-sidecars] verified ffmpeg and ffprobe are the pinned ${pin.version}.`);
    }
  }

  // Guard (RF5): the WINDOWS whisper.cpp sidecar is a DYNAMIC build — it can't load
  // without its sibling runtime DLLs (ggml*.dll, whisper.dll). Verify they're
  // staged (as the bundled resources/whisper) whenever the exe is, so the
  // exe-only externalBin check above can't green-light an installer whose
  // transcription is silently dead. Runs even for a targeted `--only whisper-cli`.
  //
  // The mac binary is built STATIC, so it has no sibling set to check and this would
  // fail a perfectly good build. The invariant is the same on both — "a staged
  // whisper-cli can load what it needs" — but only Windows needs a proxy for it;
  // smokeWhisper() below tests it directly, on every platform.
  if (existsSync(staged("whisper-cli"))) {
    if (osName === "win") {
      const dlls = existsSync(whisperResDir)
        ? readdirSync(whisperResDir).filter((n) => n.toLowerCase().endsWith(".dll"))
        : [];
      if (!dlls.length) {
        console.error(
          `\n[fetch-sidecars] whisper-cli is staged but its runtime DLLs are MISSING from ${whisperResDir}`,
        );
        console.error(
          "  transcription would be silently dead in the installer — re-run with --force whisper-cli (or without --only).",
        );
        process.exit(1);
      }
      console.log(
        `[fetch-sidecars] verified ${dlls.length} whisper runtime DLL(s) in resources/whisper/.`,
      );
      // The ggml set above is not enough: whisper-cli also imports the VC++ runtime, which a
      // clean Windows does not have. Every build and test machine DOES have it, so its absence
      // from the installer is invisible right up until a real user's process refuses to start.
      // ENSURE, not just check: fetchWhisper() is skipped whenever the exe is already staged,
      // so a checkout that predates this would otherwise never gain the runtime it needs.
      stageVcRuntime();
      verifyWhisperUnicodeProof(staged("whisper-cli"), join(whisperResDir, "whisper.dll"), `${staged("whisper-cli")}.unicode.json`);
      verifyWhisperVadProof(staged("whisper-cli"), join(whisperResDir, "whisper.dll"), `${staged("whisper-cli")}.vad.json`);
      const have = new Set(readdirSync(whisperResDir).map((n) => n.toLowerCase()));
      const missing = VC_RUNTIME_DLLS.filter((n) => !have.has(n));
      if (missing.length) {
        console.error(
          `\n[fetch-sidecars] the VC++ runtime whisper-cli imports is MISSING from ${whisperResDir}: ${missing.join(", ")}`,
        );
        console.error(
          "  the installer would start whisper only on machines that already have the redistributable.",
        );
        process.exit(1);
      }
      console.log("[fetch-sidecars] verified the VC++ runtime ships beside whisper.");
    }
    smokeWhisper();
  }

  console.log("[fetch-sidecars] done.");
}

main();
