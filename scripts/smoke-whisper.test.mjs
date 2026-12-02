// The voice-filter JSON patch (art-daddy/backlog#318) against whisper.cpp v1.9.2's own files
// (scripts/fixtures/whisper-v1.9.2/NOTICE.md). What the patched engine WRITES is proved on the built file by
// scripts/whisperVadProof.mjs in each workflow that builds it; these check the anchors and the refusal.
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import fc from "fast-check";
import { afterEach, describe, expect, it } from "vitest";

import { patchWhisperVadJson, VAD_JSON_EDITS, verifyWhisperVadProof } from "./smoke-whisper.mjs";

const fixtures = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "whisper-v1.9.2");
// Read as bytes, so a checkout that changed the line endings cannot change what is tested; LF is upstream's own.
const excerpt = (name) => readFileSync(join(fixtures, name), "latin1").replaceAll("\r\n", "\n");
const PINNED = {
  "examples/cli/cli.cpp": excerpt("cli.cpp.upstream"),
  "src/whisper.cpp": excerpt("whisper.cpp.excerpt"),
};

const trees = [];
afterEach(() => {
  for (const dir of trees.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A source tree holding `files` (relative path -> text), written byte for byte. */
function tree(files) {
  const root = mkdtempSync(join(tmpdir(), "whisper-vad-patch-"));
  trees.push(root);
  for (const [file, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text, "latin1");
  }
  return root;
}
const read = (root) =>
  Object.fromEntries(Object.keys(PINNED).map((file) => [file, readFileSync(join(root, file), "latin1")]));
const crlf = (files) => Object.fromEntries(Object.entries(files).map(([f, t]) => [f, t.replaceAll("\n", "\r\n")]));

describe("patchWhisperVadJson on the pinned v1.9.2 sources", () => {
  it("finds every anchor exactly once and changes nothing outside them", () => {
    const root = tree(PINNED);
    expect(patchWhisperVadJson(root)).toBe(true);
    const patched = read(root);
    for (const { file, replacement } of VAD_JSON_EDITS)
      expect(patched[file].split(replacement).length - 1, `${file}: the edit is in once`).toBe(1);
    for (const file of Object.keys(PINNED)) expect(patched[file], `${file} is patched`).not.toBe(PINNED[file]);
    // Undo every edit: what is left must be upstream's bytes exactly, so no byte outside an anchor moved.
    const undone = { ...patched };
    for (const { file, anchor, replacement } of VAD_JSON_EDITS) undone[file] = undone[file].replace(replacement, () => anchor);
    expect(undone).toEqual(PINNED);
  });

  it("leaves a tree that already carries exactly this patch as it is", () => {
    const root = tree(PINNED);
    patchWhisperVadJson(root);
    const once = read(root);
    expect(patchWhisperVadJson(root)).toBe(false);
    expect(read(root)).toEqual(once);
  });

  it("matches a Windows checkout's CRLF sources and keeps their line endings", () => {
    const lf = tree(PINNED);
    patchWhisperVadJson(lf);
    const root = tree(crlf(PINNED));
    expect(patchWhisperVadJson(root)).toBe(true);
    const patched = read(root);
    for (const text of Object.values(patched)) expect(text).not.toMatch(/(^|[^\r])\n/);
    expect(patched).toEqual(crlf(read(lf)));
  });

  // The patch writes bytes back as latin1, which is UTF-8 only while every character it adds is ASCII.
  it("adds only ASCII", () => {
    for (const { anchor, replacement } of VAD_JSON_EDITS) expect(`${anchor}${replacement}`).toMatch(/^[\x09\x0a\x20-\x7e]*$/);
  });
});

describe("patchWhisperVadJson refuses, writing nothing, when the sources are not the pinned ones", () => {
  const refuses = (files) => {
    const root = tree(files);
    expect(() => patchWhisperVadJson(root)).toThrow(/refusing an unverified voice-filter JSON patch/);
    expect(read(root), "a refused patch writes nothing, not even to the file that did match").toEqual(files);
  };

  it("refuses when any one character inside any anchor changed", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: VAD_JSON_EDITS.length - 1 }),
        fc.nat(),
        fc.constantFrom("delete", "x", " ", "\n"),
        (which, where, change) => {
          const { file, anchor } = VAD_JSON_EDITS[which];
          const text = PINNED[file];
          const at = text.indexOf(anchor) + (where % anchor.length);
          if (change !== "delete" && text[at] === change) return;
          const changed = text.slice(0, at) + (change === "delete" ? "" : change) + text.slice(at + 1);
          refuses({ ...PINNED, [file]: changed });
        },
      ),
      { numRuns: 40 },
    );
  });

  it("refuses an anchor that occurs twice", () => {
    for (const { file, anchor } of VAD_JSON_EDITS) refuses({ ...PINNED, [file]: `${PINNED[file]}\n${anchor}\n` });
  });

  it("refuses a missing source file's tree without writing the other", () => {
    const root = tree({ "examples/cli/cli.cpp": PINNED["examples/cli/cli.cpp"] });
    expect(() => patchWhisperVadJson(root)).toThrow();
    expect(readFileSync(join(root, "examples/cli/cli.cpp"), "latin1")).toBe(PINNED["examples/cli/cli.cpp"]);
  });

  it("refuses a tree patched in part", () => {
    for (const { file, anchor, replacement } of VAD_JSON_EDITS)
      refuses({ ...PINNED, [file]: PINNED[file].replace(anchor, () => replacement) });
  });

  it("refuses sources with mixed line endings", () => {
    const cli = PINNED["examples/cli/cli.cpp"];
    const cut = cli.indexOf("\n", cli.length / 2);
    refuses({ ...PINNED, "examples/cli/cli.cpp": cli.slice(0, cut).replaceAll("\n", "\r\n") + cli.slice(cut) });
  });
});

// fetch-sidecars stages a Windows engine only when the voice-filter proof in its zip passed on those very bytes.
describe("verifyWhisperVadProof", () => {
  const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
  const build = (proofOf = (exe, dll) => ({})) => {
    const exe = Buffer.from("the engine's bytes");
    const dll = Buffer.from("the library's bytes");
    const passed = { speechAfterSilence: [], musicHasNoSpeech: [], unfilteredUnchanged: [], controlShowsTheBug: [], filterTime: [], spansOnly: [] };
    const proof = { version: 1, ok: true, checks: passed, executableSha256: sha(exe), librarySha256: sha(dll), ...proofOf(exe, dll) };
    const root = tree({ "whisper-cli.exe": exe.toString("latin1"), "whisper.dll": dll.toString("latin1"), "proof.json": JSON.stringify(proof) });
    return () => verifyWhisperVadProof(join(root, "whisper-cli.exe"), join(root, "whisper.dll"), join(root, "proof.json"));
  };

  it("accepts a proof that passed on these exact bytes", () => {
    expect(build()).not.toThrow();
  });

  it("refuses a proof that failed, one missing a check, or one made on other bytes", () => {
    for (const change of [
      () => ({ ok: false }),
      () => ({ checks: { speechAfterSilence: [], musicHasNoSpeech: ["speech.found is not false"], unfilteredUnchanged: [], controlShowsTheBug: [] } }),
      () => ({ checks: { speechAfterSilence: [], musicHasNoSpeech: [], unfilteredUnchanged: [], controlShowsTheBug: [], filterTime: [] } }),
      () => ({ version: 2 }),
      () => ({ executableSha256: sha(Buffer.from("another engine")) }),
      () => ({ librarySha256: undefined }),
    ])
      expect(build(change)).toThrow(/voice-filter proof does not match/);
  });
});
