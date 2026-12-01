// A built app in a folder of its own, for the export lane's slow PC (art-daddy/backlog#286) and for runs that compare two
// builds side by side (this change against staging): the shell is built once, copied out of the shared build folder,
// and run from the copy, so a later build by anyone cannot change what a run drives.
//
//   node e2e/desktop/export/slowpc/stage.mjs --source <worktree> --out <folder> [--build | --from <staged folder>] [--shim]
//
// --build   compiles <worktree>'s shell first (cargo build into CARGO_TARGET_DIR) under the lane's own identity
//           (app.mjs: ARTDADDY_QA_EXPORT_IDENTIFIER and _LINK_SCHEME can name another), as the lane's run does.
// --from    takes the shell and resources from a folder an earlier step staged from the same worktree, not from the
//           shared build folder (which may hold someone else's build by then).
// --shim    puts ffmpegShim.cs in front of the shipped ffmpeg (see that file): the folder's exports can then be slowed,
//           hung or starved of their disk through <folder>\slowpc\control.txt. Without it the folder is the plain build.
//
// The folder holds the shell (a copy), the sidecars and resources (hard links to <worktree>'s src-tauri\binaries and to
// the build's resources) and build.json: the worktree, its commit, whether it had changes, and the hashes of the shell
// and the shim. The lane's run takes the folder through ARTDADDY_QA_EXPORT_EXE=<folder>\artdaddy.exe, and the page from
// ARTDADDY_QA_EXPORT_PAGE_ROOT=<worktree> (the page must come from the same commit as the shell).
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { IDENTIFIER, tauriConfig } from "../app.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const TRIPLE = "x86_64-pc-windows-msvc";
const SIDECARS = ["ffmpeg", "ffprobe", "whisper-cli", "yt-dlp", "browser"];
const CSC = "C:\\Windows\\Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe";

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : null;
}
const flag = (name) => process.argv.includes(`--${name}`);

export function sha256File(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}

function git(dir, ...args) {
  return spawnSync("git", ["-C", dir, ...args], { encoding: "utf8" }).stdout.trim();
}

/** A hard link, or a copy where a link cannot be made (another volume). A file already there that is the same file is
 *  left; another is moved aside first (a running program's file can be renamed, not removed). */
function place(from, to) {
  mkdirSync(path.dirname(to), { recursive: true });
  if (existsSync(to)) {
    const a = statSync(from, { bigint: true });
    const b = statSync(to, { bigint: true });
    if (a.ino === b.ino && a.dev === b.dev) return;
    const aside = `${to}.old-${Date.now()}`;
    renameSync(to, aside);
    try {
      rmSync(aside, { force: true });
    } catch {
      /* in use: left beside it */
    }
  }
  try {
    linkSync(from, to);
  } catch {
    copyFileSync(from, to);
  }
}

function placeTree(from, to) {
  for (const entry of readdirSync(from, { withFileTypes: true })) {
    const a = path.join(from, entry.name);
    const b = path.join(to, entry.name);
    if (entry.isDirectory()) placeTree(a, b);
    else place(a, b);
  }
}

/** Compile the shim (C# 5, .NET Framework 4: on every Windows PC) into `exe`. Written beside it and renamed over it, so
 *  an `exe` that is a hard link to a real ffmpeg is replaced, never written through. */
export function compileShim(exe) {
  if (!existsSync(CSC)) throw new Error(`no C# compiler at ${CSC}`);
  const fresh = `${exe}.new`;
  rmSync(fresh, { force: true });
  const r = spawnSync(CSC, ["/nologo", "/optimize+", "/target:exe", "/platform:x64", `/out:${fresh}`, path.join(here, "ffmpegShim.cs")], {
    encoding: "utf8",
  });
  if (r.status !== 0) throw new Error(`the shim did not compile:\n${r.stdout}${r.stderr}`);
  renameSync(fresh, exe);
  return exe;
}

async function main() {
  const source = path.resolve(arg("source") ?? path.resolve(here, "..", "..", "..", ".."));
  const out = arg("out");
  if (!out) throw new Error("--out <folder> is required");
  const target = process.env.CARGO_TARGET_DIR || path.join(source, "src-tauri", "target");
  // --from <staged folder>: take the shell and resources an earlier stage step copied (the shared build folder may hold
  // someone else's build by now).
  const from = arg("from");
  const earlier = from ? JSON.parse(readFileSync(path.join(from, "build.json"), "utf8")) : null;
  const built = from ? path.join(from, "artdaddy.exe") : path.join(target, "debug", "artdaddy.exe");
  let buildMs = null;
  if (flag("build") && !from) {
    const t0 = performance.now();
    const env = { ...process.env, TAURI_CONFIG: JSON.stringify(tauriConfig()) };
    for (const key of Object.keys(env)) if (/AZURE|GOOGLE|OPENAI|VERTEX|ANTHROPIC/i.test(key)) delete env[key];
    const r = spawnSync("cargo", ["build", "--manifest-path", path.join(source, "src-tauri", "Cargo.toml")], {
      cwd: source,
      env,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
    });
    mkdirSync(out, { recursive: true });
    writeFileSync(path.join(out, "cargo.log"), `${r.stdout ?? ""}\n${r.stderr ?? ""}`);
    if (r.status !== 0) throw new Error(`cargo build failed (${r.status}); see ${path.join(out, "cargo.log")}`);
    buildMs = Math.round(performance.now() - t0);
  }
  if (!existsSync(built)) throw new Error(`no built shell at ${built}`);
  if (earlier && earlier.source !== source) throw new Error(`${from} was staged from ${earlier.source}, not ${source}`);
  mkdirSync(out, { recursive: true });
  const exe = path.join(out, "artdaddy.exe");
  copyFileSync(built, exe);
  for (const name of SIDECARS) {
    // With the shim, ffmpeg is placed under another name below (and a link to a running ffmpeg cannot be removed).
    if (name === "ffmpeg" && flag("shim")) continue;
    const file = path.join(source, "src-tauri", "binaries", `artdaddy-${name}-${TRIPLE}.exe`);
    if (existsSync(file)) place(file, path.join(out, `artdaddy-${name}.exe`));
  }
  placeTree(from ? path.join(from, "resources") : path.join(target, "debug", "resources"), path.join(out, "resources"));
  let shim = null;
  if (flag("shim")) {
    const real = path.join(source, "src-tauri", "binaries", `artdaddy-ffmpeg-${TRIPLE}.exe`);
    place(real, path.join(out, "artdaddy-ffmpeg-real.exe"));
    compileShim(path.join(out, "artdaddy-ffmpeg.exe"));
    mkdirSync(path.join(out, "slowpc", "logs"), { recursive: true });
    writeFileSync(path.join(out, "slowpc", "config.txt"), "affinity=0x3\nthreads=2\n");
    writeFileSync(path.join(out, "slowpc", "control.txt"), "open\n");
    shim = { sha256: sha256File(path.join(out, "artdaddy-ffmpeg.exe")), source: sha256File(path.join(here, "ffmpegShim.cs")) };
  }
  const status = git(source, "status", "--short").split(/\r?\n/).filter(Boolean);
  const info = {
    source,
    head: earlier ? earlier.head : git(source, "rev-parse", "HEAD"),
    clean: earlier ? earlier.clean : status.length === 0,
    status: earlier ? earlier.status : status,
    identifier: IDENTIFIER,
    builtExe: earlier ? earlier.builtExe : built,
    builtAt: earlier ? earlier.builtAt : statSync(built).mtime.toISOString(),
    buildMs: earlier ? earlier.buildMs : buildMs,
    exeSha256: sha256File(exe),
    shim,
    stagedFrom: from,
    stagedAt: new Date().toISOString(),
  };
  if (earlier && info.exeSha256 !== earlier.exeSha256) throw new Error(`the shell copied from ${from} is not the one its build.json names`);
  writeFileSync(path.join(out, "build.json"), JSON.stringify(info, null, 2));
  console.log(JSON.stringify(info, null, 2));
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((e) => {
    console.error(String(e?.stack ?? e));
    process.exit(1);
  });
}
