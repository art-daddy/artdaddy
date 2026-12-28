import { readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { EXPORT_REASON_CODES, reasonOfError } from "./exportReason";

// The words an export's failure arrives in (ffmpeg's own text, the app's own refusals) and the reason
// they are filed under. These pairs are what the report has classified since it existed; the module
// that holds the rule moved out of exportEvents.ts so the chat card and the assistant tool can use the
// SAME rule without importing the report (which tests replace wholesale).
const CASES: ReadonlyArray<[string, (typeof EXPORT_REASON_CODES)[number]]> = [
  ["write failed: No space left on device", "storage_full"],
  ["ENOSPC: no space left on device, write", "storage_full"],
  ["the disk is full", "storage_full"],
  ["No such file or directory: C:/media/a.mov", "source_unavailable"],
  ["source clip_3 missing", "source_unavailable"],
  ["media file is offline: beach.mov", "source_unavailable"],
  ["still generating: a voiceover", "source_unavailable"],
  ["failed to generate a_1", "source_unavailable"],
  ["x is not in the library", "source_unavailable"],
  ["Permission denied", "storage_unavailable"],
  ["Access is denied. (os error 5)", "storage_unavailable"],
  ["EACCES: permission denied, open", "storage_unavailable"],
  ["the destination is unavailable", "storage_unavailable"],
  ["render resident memory budget exceeded: sampled=3758313472, limit=3758096384", "memory_limit"],
  ["Error while filtering: Cannot allocate memory", "memory_limit"],
  ["out of memory", "memory_limit"],
  // ffmpeg and its encoders say a refused allocation in several ways; the field's own line (a real replay of an
  // 8K clip inside a memory wall) is the first of them.
  ["x264 [error]: malloc of size 12030144 failed", "memory_limit"],
  ["[libx264 @ 0000020a] Failed to allocate 12030144 bytes", "memory_limit"],
  ["Could not allocate memory for the frame buffer", "memory_limit"],
  ["There is not enough memory to continue", "memory_limit"],
  ["ENOMEM", "memory_limit"],
  ["the render deadline passed", "time_limit"],
  ["export execution expired", "time_limit"],
  ["timed out", "time_limit"],
  // What the app itself says when it stops an export: it stood still, or the PC ran short of memory.
  ["export stopped: it made no progress for 3 min (stalled)", "time_limit"],
  ["export stopped: it had not started making progress after 5 min (stalled)", "time_limit"],
  [
    "render memory floor crossed: the PC has 410 MiB left and keeps 768 MiB for itself",
    "memory_limit",
  ],
  ["artifact verification failed", "verification_failed"],
  ["frame count 598 of 600", "verification_failed"],
  ["duration mismatch", "verification_failed"],
  ["the app was restarted", "interrupted"],
  ["crash", "interrupted"],
  ["ffmpeg render failed (code=-22)", "render_failed"],
  ["the encoder exited", "render_failed"],
  ["something nobody has seen before", "unknown"],
  ["", "unknown"],
];

describe("reasonOfError", () => {
  it.each(CASES)("files %j under %s", (text, code) => {
    expect(reasonOfError(text)).toBe(code);
  });

  it("answers a reason the report knows, for any text at all", () => {
    for (const text of ["", " ", "\u0000", "x".repeat(100_000), "NO SPACE LEFT", "💥"])
      expect(EXPORT_REASON_CODES).toContain(reasonOfError(text));
  });

  it("is not fooled by upper case, and looks only at the start of a very long text", () => {
    expect(reasonOfError("CANNOT ALLOCATE MEMORY")).toBe("memory_limit");
    // Only the first 32 KiB is read: a failure that names its cause at the end of a wall of text is
    // filed by what came first (the cost of bounding the work).
    expect(reasonOfError(`${"a".repeat(40_000)} no space left`)).toBe("unknown");
  });

  it("does not take every mention of a word that sounds like memory for a refused allocation", () => {
    for (const text of [
      "memory leak detected in the test harness",
      "the encoder allocated 12 buffers",
      "Memory mapped file opened",
      "alloc: 3 frames",
    ])
      expect(reasonOfError(text)).not.toBe("memory_limit");
  });

  // The app process refuses a finished file that disagrees with its own list (art-daddy/backlog#545); what it says must stay
  // a check that failed, never a missing source or a full disk.
  it("files the refusal of a damaged finished file under the check, with the app process's own words", () => {
    const rust = readFileSync("src-tauri/src/jobs/finished.rs", "utf8");
    const opening = /const DAMAGED: &str = "([^"]+)"/.exec(rust)?.[1] ?? "";
    const details = [...rust.matchAll(/damaged\((?:format_args!\()?"([^"]+)"/g)].map(
      (said) => said[1],
    );
    expect(opening).not.toBe("");
    expect(details.length).toBeGreaterThan(10);
    for (const detail of details)
      expect(reasonOfError(`${opening} (${detail})`), detail).toBe("verification_failed");
  });

  // The owner, 16 Dec 2026: "keep the message when export fails on memory". The app stops no export for memory any more; what ends one
  // for memory is the system, and the app process says how a worker ended (src-tauri/src/jobs/stream.rs, `worker exited with ...`).
  // Windows ends a process it could not give memory with STATUS_NO_MEMORY (0xC0000017); Linux's out-of-memory killer and macOS's
  // memory kill end it with SIGKILL, which the app gives a worker only when it stops one itself, and then says so.
  it.each([
    [
      "Windows",
      "native render failed: worker exited with exit code: 0xc0000017; stderr: frame=  120 fps= 30 q=23.0",
    ],
    [
      "Linux",
      "native streaming render failed: final encoder failed: worker exited with signal: 9 (SIGKILL); stderr: frame=  120 fps= 30",
    ],
    ["macOS", "native render failed: worker exited with signal: 9 (SIGKILL)"],
  ])(
    "files a worker the system ended for lack of memory on %s under memory_limit",
    (_system, text) => {
      expect(reasonOfError(text)).toBe("memory_limit");
    },
  );

  it("does not take the app's own stop, or any other end of a worker, for the system's memory kill", () => {
    for (const text of [
      "native streaming render failed: worker stopped by the app (signal: 9 (SIGKILL))",
      "native render failed: worker exited with signal: 15 (SIGTERM)",
      "native render failed: worker exited with signal: 11 (SIGSEGV) (core dumped)",
      "native render failed: worker exited with exit status: 9",
      "native render failed: worker exited with exit code: 0xc0000005",
      "native render failed: worker exited with exit code: 0xc0000409",
      "native render failed: worker exited with exit code: 1",
    ])
      expect(reasonOfError(text), text).not.toBe("memory_limit");
  });

  // art-daddy/backlog#591: a native render's text holds what every worker printed, and last the app process's own account of the
  // failure that came first (src-tauri/src/jobs/stream.rs). The reason is read from that account: the workers' lines before it
  // include what the app's stop did to the others, and the strongest word among them is not the reason the export stopped.
  it("files a native render's failure under the app's own account of it, not under the other workers' words", () => {
    const stopped = [
      "[in#0 @ 0000021] Error opening input: No such file or directory",
      "Error opening input file \\\\.\\pipe\\artdaddy-stream-4242-1.",
      "Error opening input files: No such file or directory",
      'native render resident: {"limit":3758096384,"sampled_peak":1288490188,"workers_at_peak":[]}',
      "native streaming render failed: render memory floor crossed: the PC has 410 MiB left and keeps 768 MiB for itself",
    ].join("\n");
    expect(reasonOfError(stopped)).toBe("memory_limit");
    // What the failing worker said travels inside the account, and still decides.
    expect(
      reasonOfError(
        "[h264 @ 0000021] mmco: unref short failure\nnative streaming render failed: producer 1 failed: worker exited with " +
          "exit code: 0xfffffffe; stderr: [in#0 @ 0000021] Error opening input: No such file or directory | Error opening " +
          "input file C:/media/a.mp4. | Error opening input files: No such file or directory",
      ),
    ).toBe("source_unavailable");
  });

  it("reads the account of a long log, which comes after everything the workers printed", () => {
    const text =
      "[h264 @ 0000021] mmco: unref short failure\n".repeat(1_000) +
      "native streaming render failed: final encoder failed: worker exited with exit code: 0xffffffe4; stderr: " +
      "[out#0/mp4 @ 0000021] Error writing trailer: No space left on device | Conversion failed!";
    expect(text.length).toBeGreaterThan(32_768);
    expect(reasonOfError(text)).toBe("storage_full");
  });
});
