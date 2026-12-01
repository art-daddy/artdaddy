// Is this staged file REALLY whisper?
//
// Two ways whisper-cli ships broken, and neither is visible from "the process started":
//   1. whisper.cpp's release zip ships DEPRECATION SHIMS beside the real binary — 27 KB
//      stubs that start fine, print "is deprecated", and exit 1. One was staged once;
//      transcription returned NOTHING for every user, indistinguishable from silent
//      footage.
//   2. The binary can't load its runtime libraries (Windows: STATUS_DLL_NOT_FOUND from a
//      missing ggml*.dll; macOS/Linux: a dylib/so that isn't on the machine).
//
// Lives in its own module because BOTH callers need the same verdict: fetch-sidecars.mjs
// after staging, and the macOS build workflow after compiling. Two copies of this check
// would drift, and the copy that drifts is the one that stops catching a shim.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** Windows exit codes for "the loader could not find a DLL", signed and unsigned. */
const DLL_NOT_FOUND = [3221225781, -1073741515];

export function verifyWhisperUnicodeProof(exe, library, proofFile) {
  const proof = JSON.parse(readFileSync(proofFile, "utf8"));
  const hash = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
  const names = ["ascii", "model", "audio", "output", "all"];
  if (proof.version !== 1 || proof.inputsUnchanged !== true ||
      !names.every((name) => proof.results?.some((test) => test.name === name && test.ok === true && test.jsonVerified === true && test.code === 0 && test.transcript)) ||
      proof.executableSha256 !== hash(exe) || proof.librarySha256 !== hash(library))
    throw new Error("whisper Unicode-path proof does not match the staged native artifact");
}

export function patchWhisperModelPaths(sourceDir) {
  const source = join(resolve(sourceDir), "src", "whisper.cpp");
  const text = readFileSync(source, "utf8");
  const old = "std::codecvt_utf8<wchar_t>";
  const fixed = "std::codecvt_utf8_utf16<wchar_t>";
  const count = text.split(old).length - 1;
  if (count === 0 && text.split(fixed).length - 1 === 2) return;
  if (count !== 2) throw new Error("pinned whisper model/VAD path conversions changed; refusing an unverified source patch");
  writeFileSync(source, text.replaceAll(old, fixed));
}

// The voice filter's JSON (art-daddy/backlog#318), as three edits of whisper.cpp v1.9.2:
//   1. Token times are written through whisper_full_get_token_t0/t1. They map a time on the filter's shortened clock
//      back to the file's own clock, and return the raw time when the filter is off. The tool writes the raw times of
//      whisper_full_get_token_data, so with the filter every word landed early by everything cut before it (upstream
//      #4046, still open in 1.9.6). Whether a token HAS a time is still read from the raw values: the mapping turns a
//      missing time (-1) into the first span's start.
//   2. A `speech` block after `result` says what the filter heard: { filter, found, spans: [[from_ms, to_ms], ...] }
//      on the file's own clock. With no voice `result.language` is null; the tool wrote "en" (the language number
//      starts at 0), or in a batch the previous file's language, because detection never ran.
//   3. The filter's span list is cleared at the start of each file. 1.9.2 clears its time table only, so a file with
//      no voice in a batch reported the previous file's spans (fixed upstream in 1.9.6, #4122).
// Without --vad every byte the tool writes stays as it was; scripts/whisperVadProof.mjs proves that, and the rest, on
// the built file in each workflow that builds the engine. Like the path patch above, nothing is written unless every
// anchor is found exactly once, as pinned.
const lines = (...text) => text.join("\n");

export const VAD_JSON_EDITS = Object.freeze([
  {
    file: "examples/cli/cli.cpp",
    what: "the JSON result block",
    anchor: lines(
      '        start_obj("result");',
      '            value_s("language", whisper_lang_str(whisper_full_lang_id(ctx)), true);',
      "        end_obj(false);",
      '        start_arr("transcription");',
    ),
    replacement: lines(
      "        // ArtDaddy patch (art-daddy/backlog#318): with the voice filter on, a file in which it heard no voice has",
      "        // no language, and `speech` says what it heard, in milliseconds on the file's own clock.",
      "        const bool vad_no_speech = params.vad && whisper_full_n_vad_segments(ctx) == 0;",
      '        start_obj("result");',
      "            if (vad_no_speech) {",
      '                start_value("language");',
      '                fout << "null\\n";',
      "            } else {",
      '                value_s("language", whisper_lang_str(whisper_full_lang_id(ctx)), true);',
      "            }",
      "        end_obj(false);",
      "        if (params.vad) {",
      String.raw`            const size_t vad_slash = params.vad_model.find_last_of("/\\");`,
      "            const std::string vad_filter = vad_slash == std::string::npos ? params.vad_model : params.vad_model.substr(vad_slash + 1);",
      "            const int n_vad = whisper_full_n_vad_segments(ctx);",
      '            start_obj("speech");',
      '                value_s("filter", vad_filter.c_str(), false);',
      '                value_b("found", n_vad > 0, false);',
      '                start_arr("spans");',
      "                for (int k = 0; k < n_vad; ++k) {",
      "                    doindent();",
      '                    fout << "[" << 10 * whisper_full_get_vad_segment_t0(ctx, k) << ", " << 10 * whisper_full_get_vad_segment_t1(ctx, k) << (k == n_vad - 1 ? "]\\n" : "],\\n");',
      "                }",
      "                end_arr(true);",
      "            end_obj(false);",
      "        }",
      '        start_arr("transcription");',
    ),
  },
  {
    file: "examples/cli/cli.cpp",
    what: "the token-time writer",
    anchor: lines(
      "                        struct merged_token {",
      "                            std::string        text;",
      "                            whisper_token_data data;",
      "                            int64_t            t1;",
      "                        };",
      "                        std::vector<merged_token> merged;",
      "                        merged.reserve(n);",
      "                        for (int j = 0; j < n; ) {",
      "                            auto tok = whisper_full_get_token_data(ctx, i, j);",
      "                            merged_token m{ whisper_token_to_str(ctx, tok.id), tok, tok.t1 };",
      "                            ++j;",
      "                            while (j < n && utf8_trailing_bytes_needed(m.text) > 0) {",
      "                                auto tok_next = whisper_full_get_token_data(ctx, i, j);",
      "                                m.text += whisper_token_to_str(ctx, tok_next.id);",
      "                                if (tok_next.t1 > -1) {",
      "                                    m.t1 = tok_next.t1;",
      "                                }",
      "                                ++j;",
      "                            }",
      "                            merged.push_back(std::move(m));",
      "                        }",
      "",
      "                        const int nm = (int) merged.size();",
      "                        for (int j = 0; j < nm; ++j) {",
      "                            const auto & mt = merged[j];",
      "                            start_obj(nullptr);",
      '                                value_s("text", mt.text.c_str(), false);',
      "                                if (mt.data.t0 > -1 && mt.t1 > -1) {",
      "                                    // If we have per-token timestamps, write them out",
      "                                    times_o(mt.data.t0, mt.t1, false);",
      "                                }",
    ),
    replacement: lines(
      "                        // ArtDaddy patch (art-daddy/backlog#318): times through whisper_full_get_token_t0/t1, on the",
      "                        // file's own clock when the voice filter cut parts out. Whether a token has a time is still",
      "                        // read from the raw values: the mapping would turn a missing time (-1) into a real one.",
      "                        struct merged_token {",
      "                            std::string        text;",
      "                            whisper_token_data data;",
      "                            int64_t            t1;",
      "                            int64_t            t0_mapped;",
      "                            int64_t            t1_mapped;",
      "                        };",
      "                        std::vector<merged_token> merged;",
      "                        merged.reserve(n);",
      "                        for (int j = 0; j < n; ) {",
      "                            auto tok = whisper_full_get_token_data(ctx, i, j);",
      "                            merged_token m{ whisper_token_to_str(ctx, tok.id), tok, tok.t1,",
      "                                            whisper_full_get_token_t0(ctx, i, j), whisper_full_get_token_t1(ctx, i, j) };",
      "                            ++j;",
      "                            while (j < n && utf8_trailing_bytes_needed(m.text) > 0) {",
      "                                auto tok_next = whisper_full_get_token_data(ctx, i, j);",
      "                                m.text += whisper_token_to_str(ctx, tok_next.id);",
      "                                if (tok_next.t1 > -1) {",
      "                                    m.t1 = tok_next.t1;",
      "                                    m.t1_mapped = whisper_full_get_token_t1(ctx, i, j);",
      "                                }",
      "                                ++j;",
      "                            }",
      "                            merged.push_back(std::move(m));",
      "                        }",
      "",
      "                        const int nm = (int) merged.size();",
      "                        for (int j = 0; j < nm; ++j) {",
      "                            const auto & mt = merged[j];",
      "                            start_obj(nullptr);",
      '                                value_s("text", mt.text.c_str(), false);',
      "                                if (mt.data.t0 > -1 && mt.t1 > -1) {",
      "                                    // If we have per-token timestamps, write them out",
      "                                    times_o(mt.t0_mapped, mt.t1_mapped, false);",
      "                                }",
    ),
  },
  {
    file: "src/whisper.cpp",
    what: "the filter's reset at the start of each file",
    anchor: lines(
      "    // Clear any existing mapping table",
      "    state->vad_mapping_table.clear();",
      "    state->has_vad_segments = false;",
    ),
    replacement: lines(
      "    // Clear any existing mapping table",
      "    state->vad_mapping_table.clear();",
      "    state->has_vad_segments = false;",
      "    // ArtDaddy patch (art-daddy/backlog#318; upstream #4122 in v1.9.6): and the speech spans, or a file in which",
      "    // the filter hears no voice reports the previous file's spans in a batch.",
      "    state->vad_segments.clear();",
    ),
  },
]);

const occurrences = (text, part) => text.split(part).length - 1;

/**
 * Apply {@link VAD_JSON_EDITS} to a whisper.cpp v1.9.2 source tree. Line endings are matched either way (a Windows
 * checkout has CRLF) and kept; every other byte is written back as it was read. Returns true when it patched, false
 * when the tree already carried exactly this patch, and throws, writing nothing, when any anchor is not found exactly
 * once (an upstream change, a different tag, or a tree patched partly or by something else).
 */
export function patchWhisperVadJson(sourceDir) {
  const root = resolve(sourceDir);
  const sources = new Map();
  for (const { file } of VAD_JSON_EDITS) {
    if (sources.has(file)) continue;
    // latin1 maps each byte to one character and back, so bytes this patch does not touch survive whatever they are.
    const raw = readFileSync(join(root, file), "latin1");
    const crlf = raw.includes("\r\n");
    if (crlf && /(^|[^\r])\n/.test(raw))
      throw new Error(`${file} mixes line endings; refusing an unverified voice-filter JSON patch`);
    sources.set(file, { crlf, text: crlf ? raw.replaceAll("\r\n", "\n") : raw });
  }
  const states = VAD_JSON_EDITS.map(({ file, anchor, replacement }) => {
    const { text } = sources.get(file);
    const done = occurrences(text, replacement);
    const left = occurrences(text, anchor);
    if (done === 1 && left === occurrences(replacement, anchor)) return "patched";
    if (done === 0 && left === 1) return "pinned";
    return "changed";
  });
  if (states.every((state) => state === "patched")) return false;
  if (!states.every((state) => state === "pinned")) {
    const off = VAD_JSON_EDITS.flatMap((edit, i) => (states[i] === "pinned" ? [] : [`${edit.file}: ${edit.what} is ${states[i]}`]));
    throw new Error(`pinned whisper.cpp sources are not as expected (${off.join("; ")}); refusing an unverified voice-filter JSON patch`);
  }
  for (const { file, anchor, replacement } of VAD_JSON_EDITS) {
    const source = sources.get(file);
    source.text = source.text.replace(anchor, () => replacement);
  }
  for (const [file, { crlf, text }] of sources)
    writeFileSync(join(root, file), crlf ? text.replaceAll("\n", "\r\n") : text, "latin1");
  return true;
}

export function ensureWhisperUtf8(exe) {
  if (process.platform !== "win32") throw new Error("Windows whisper staging requires the Windows SDK manifest tool");
  const sdk = join(process.env["ProgramFiles(x86)"] ?? "C:/Program Files (x86)", "Windows Kits", "10", "bin");
  const versions = existsSync(sdk)
    ? readdirSync(sdk, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name)
        .sort((left, right) => right.localeCompare(left, undefined, { numeric: true }))
    : [];
  const mt = versions.map((version) => join(sdk, version, "x64", "mt.exe")).find(existsSync);
  if (!mt) throw new Error("Windows SDK mt.exe is required to stage whisper with Unicode path support");
  const manifest = fileURLToPath(new URL("./whisper-utf8.manifest", import.meta.url));
  const bin = resolve(exe);
  const temp = mkdtempSync(join(tmpdir(), "whisper-manifest-"));
  const extracted = join(temp, "embedded.manifest");
  const run = (args) => {
    const result = spawnSync(mt, ["-nologo", ...args], { encoding: "utf8", timeout: 30000 });
    if (result.error || result.status !== 0)
      throw new Error(`whisper manifest staging failed: ${result.error?.message ?? ""} ${result.stdout ?? ""} ${result.stderr ?? ""}`);
  };
  try {
    run([`-inputresource:${bin};#1`, "-manifest", manifest, `-outputresource:${bin};#1`]);
    run([`-inputresource:${bin};#1`, `-out:${extracted}`]);
    const verify = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
      "$xml = [xml](Get-Content -LiteralPath $env:WHISPER_MANIFEST_CHECK -Raw); " +
      "$nodes = $xml.SelectNodes(\"//*[local-name()='activeCodePage' and namespace-uri()='http://schemas.microsoft.com/SMI/2019/WindowsSettings']\"); " +
      "if ($nodes.Count -ne 1 -or $nodes[0].InnerText -ne 'UTF-8') { exit 1 }"],
      { env: { ...process.env, WHISPER_MANIFEST_CHECK: extracted }, encoding: "utf8", timeout: 30000 });
    if (verify.error || verify.status !== 0) throw new Error(`staged whisper did not retain its UTF-8 manifest: ${verify.stderr ?? ""}`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

/**
 * @param {string} exe  path to the staged whisper-cli
 * @param {{ cwd?: string }} [opts]  cwd only matters for the dynamic Windows build,
 *   whose DLLs sit beside it; ignored when the directory does not exist.
 * @returns {{ ok: true, output: string } | { ok: false, reason: string, output: string }}
 */
export function checkWhisper(exe, opts = {}) {
  if (!existsSync(exe)) return { ok: false, reason: `not found: ${exe}`, output: "" };
  // Absolute: Windows will not spawn a relative path with forward slashes.
  const bin = resolve(exe);

  // spawnSync, not execSync: whisper prints its usage to STDERR and exits 0, and execSync
  // returns only stdout on success — which false-rejected a perfectly good binary once.
  // Judge stdout + stderr together, regardless of exit status.
  const cwd = opts.cwd && existsSync(opts.cwd) ? resolve(opts.cwd) : undefined;
  const res = spawnSync(bin, ["--help"], { cwd, timeout: 20000, encoding: "utf8" });
  const output = `${res.stdout ?? ""}${res.stderr ?? ""}`;

  if (res.error) return { ok: false, reason: `could not run it: ${res.error.message}`, output };
  if (DLL_NOT_FOUND.includes(res.status)) {
    return { ok: false, reason: "it could not load its runtime libraries", output };
  }
  if (/is deprecated/i.test(output)) {
    return { ok: false, reason: "this is a whisper.cpp DEPRECATION SHIM, not whisper", output };
  }
  // The positive assertion is the point: a stub that says nothing must FAIL, so absence of
  // an error is not enough — the help text has to look like whisper's.
  if (!(/--model\b/.test(output) || /-m\s+FNAME/.test(output))) {
    return { ok: false, reason: "its --help output is not whisper's", output };
  }
  return { ok: true, output };
}

/** CLI: `node scripts/smoke-whisper.mjs <exe> [cwd]` — exits non-zero on a bad binary. */
if (process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, "/"))) {
  const args = process.argv.slice(2);
  if (args[0] === "--patch-model-paths") {
    if (!args[1]) throw new Error("--patch-model-paths requires the pinned source directory");
    patchWhisperModelPaths(args[1]);
    process.exit(0);
  }
  if (args[0] === "--patch-vad-json") {
    if (!args[1]) throw new Error("--patch-vad-json requires the pinned source directory");
    const patched = patchWhisperVadJson(args[1]);
    console.log(`[smoke-whisper] voice-filter JSON patch ${patched ? "applied" : "already present"} in ${args[1]}`);
    process.exit(0);
  }
  const utf8 = args[0] === "--utf8";
  const [exe, cwd] = utf8 ? args.slice(1) : args;
  if (!exe) {
    console.error("usage: node scripts/smoke-whisper.mjs <whisper-cli> [cwd]");
    process.exit(2);
  }
  if (utf8) ensureWhisperUtf8(exe);
  const r = checkWhisper(exe, { cwd });
  if (!r.ok) {
    console.error(`[smoke-whisper] REJECTED ${exe}: ${r.reason}`);
    console.error(`  first line of output: ${r.output.trim().split(/\r?\n/)[0] || "(none)"}`);
    process.exit(1);
  }
  console.log(`[smoke-whisper] OK — ${exe} is real whisper and its libraries load.`);
}
