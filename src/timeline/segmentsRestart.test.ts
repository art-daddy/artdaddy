// The segments' row of the table of automatic restarts (segmentsRestart.ts, art-daddy/backlog#604): which failures say that the
// files of an export drawn in segments did not fit the space set aside for them, read the way the page reads a failure, and the
// app process's own words for the one that names no limit (its final file outgrew the room the segments left it).
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { EXPORT_REASON_CODES } from "../api/exportReason";
import { EXPORT_LIMITS } from "../api/exportVocabulary";
import { decideRestart, type RestartFacts } from "./exportRestart";
import { diskFullReached, limitThatFired, outputCapReached } from "./nativeDiagnostics";
import {
  SEGMENTS_RESTART_REASON,
  SEGMENTS_RESTART_ROW,
  segmentsDidNotFit,
  segmentsFailedAgain,
  segmentsRestartVerdict,
} from "./segmentsRestart";

const GIB = 1024 ** 3;

function facts(
  failure: Partial<RestartFacts["failure"]>,
  attempt: Partial<RestartFacts["attempt"]> = {},
): RestartFacts {
  return {
    failure: { code: "render_failed", guard: null, stopKind: null, stopSeconds: null, ...failure },
    attempt: {
      number: 1,
      rung: 0,
      ladder: [0, 1, 2],
      engine: "file-sequence-v1",
      encoder: "chip-amd",
      chipMaker: "amd",
      stickyRoute: null,
      segmented: true,
      ...attempt,
    },
    progress: {
      producedFraction: 0.6,
      elapsedSeconds: 900,
      activeSeconds: 880,
      expectedSeconds: 1800,
    },
    machine: { freeBytes: 8 * GIB, failedPeakBytes: null, limitBytes: null },
    request: {
      retryClosureExists: true,
      snapshotUnchanged: true,
      aborted: false,
      autoRestartsUsed: 0,
      flags: {
        auto_restart: true,
        memory_restart: true,
        restart_streamed: true,
        plan_rung: true,
        chip_restart: true,
        segments: true,
      },
    },
    workload: null,
  };
}

describe("the segments' claim", () => {
  it("is exactly an export drawn in segments that hit the space set aside for it, or whose joined file reached its room or found the disk full with no limit named", () => {
    let claimed = 0;
    let byDisk = 0;
    for (const code of EXPORT_REASON_CODES)
      for (const guard of [...EXPORT_LIMITS, null])
        for (const outputCap of [undefined, false, true])
          for (const diskFull of [undefined, false, true])
            for (const segmented of [undefined, false, true])
              for (const chipMaker of [null, "amd"] as const) {
                const given = facts(
                  { code, guard, outputCap, diskFull },
                  { segmented, chipMaker, encoder: chipMaker ? "chip-amd" : "x264-crf" },
                );
                const expected =
                  segmented === true &&
                  (guard === "scratch" ||
                    ((outputCap === true || diskFull === true) && guard === null));
                const label = `${code} ${guard} ${outputCap} ${diskFull} ${segmented} ${chipMaker}`;
                expect(segmentsDidNotFit(given), label).toBe(expected);
                expect(segmentsRestartVerdict(given), label).toEqual(
                  expected
                    ? { eligible: true, override: { unsegmented: true } }
                    : { eligible: false, why: "not_memory" },
                );
                // through the whole table: one piece, the same export, whatever the code and the chip
                if (expected) {
                  claimed++;
                  if (outputCap !== true && guard === null) byDisk++;
                  expect(decideRestart(given), label).toMatchObject({
                    restart: true,
                    reason: SEGMENTS_RESTART_REASON,
                    override: { unsegmented: true },
                    restarted: "in_one_piece",
                  });
                }
              }
    expect(claimed).toBeGreaterThan(0);
    // a full disk alone, with no room reached and no limit named, is claimed too (review of #257 round 1, F1)
    expect(byDisk).toBeGreaterThan(0);
  });

  it("has words that say what happened and what to do, and promise nothing about the picture or the speed", () => {
    const promises =
      /pixel|same (picture|image|look|quality)|identical|looks? the same|times (faster|slower|longer)|\d\s?[x×]\s|twice|half the time/i;
    for (const sentence of Object.values(SEGMENTS_RESTART_ROW.words))
      expect(sentence).not.toMatch(promises);
    expect(SEGMENTS_RESTART_ROW.words.gap).toMatch(/Starting again in one piece…$/);
    expect(SEGMENTS_RESTART_ROW.words.assistantNote).toContain("same job_id");
    expect(SEGMENTS_RESTART_ROW.words.failedAgain).toMatch(/shorter part|lower quality/);
  });
});

const SHELL = path.resolve(__dirname, "..", "..", "src-tauri", "src");

function rustFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return rustFiles(full);
    return entry.name.endsWith(".rs") ? [full] : [];
  });
}

/** A Rust file without its test modules, and nothing of a file that only holds tests (as nativeDiagnostics.conformance.test.ts). */
function production(file: string): string[] {
  if (/_tests\b/.test(path.relative(SHELL, file))) return [];
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const next = lines.slice(i + 1).find((line) => line.trim() !== "") ?? "";
    if (
      /^#\[cfg\((?:all\()?test\b/.test(lines[i]) &&
      /^(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{/.test(next)
    ) {
      while (i < lines.length && lines[i] !== "}") i++;
      continue;
    }
    kept.push(lines[i]);
  }
  return kept;
}

/** Every string a line of code holds, with what Rust formats into it filled in with a number. */
function strings(line: string): string[] {
  if (line.trimStart().startsWith("//")) return [];
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((found) =>
    found[1].replace(/\{[^{}]*\}/g, "4096"),
  );
}

/** The account the app process gives when it removes a final file it did not finish (jobs/stream.rs `FinalOutput::finish`). */
const account = (limit: number, observed: number, sinkError: string | null = null) =>
  `native output write boundary refused completion: ${JSON.stringify({
    cleaned: true,
    limit,
    observed,
    producer_complete: true,
    sink_error: sinkError,
  })}`;

describe("the app process's words for a final file that outgrew its room", () => {
  const said = rustFiles(SHELL).flatMap((file) =>
    production(file).flatMap((line) =>
      strings(line).map((text) => ({ file: path.relative(SHELL, file), text })),
    ),
  );

  it("are read as such, and no other words of the app process are", () => {
    expect(said.length).toBeGreaterThan(500); // a walk that sees nothing is not a pass
    const read = said
      .filter(({ text }) => outputCapReached(text))
      .map(({ file, text }) => `${file}: ${text}`);
    expect(read.sort()).toEqual(
      [
        `${path.join("jobs", "stream", "output", "broker.rs")}: native output capacity exceeded: offset=4096, bytes=4096, cap=4096`,
        `${path.join("jobs", "workspace.rs")}: export has no temporary capacity for its pending output`,
      ].sort(),
    );
    // the account of a removed final file is in the app's words, and is read only from its numbers
    expect(said.map(({ text }) => text)).toContain(
      "native output write boundary refused completion: 4096",
    );
  });

  it("are the words the page sees when a failure carries them, its workers' lines and the order of the account's keys aside", () => {
    expect(outputCapReached(account(1000, 1000))).toBe(true);
    expect(outputCapReached(account(1000, 1200))).toBe(true);
    expect(outputCapReached(`render failed\n[w] ${account(1000, 1000)} (cleaned)`)).toBe(true);
    expect(
      outputCapReached(
        'native output write boundary refused completion: {"observed":7,"sink_error":null,"limit":7,"cleaned":true}',
      ),
    ).toBe(true);
    // the write that would have crossed the room was refused, so the file stayed under it: the refusal says so
    expect(
      outputCapReached(
        account(1000, 900, "native output capacity exceeded: offset=900, bytes=200, cap=1000"),
      ),
    ).toBe(true);
  });

  it("are not read into the account of a final file removed for anything else", () => {
    // the account is printed for every final file the app removes, whatever ended the export
    expect(outputCapReached(account(1000, 999))).toBe(false);
    expect(outputCapReached(account(1000, 0, "worker exited"))).toBe(false);
    expect(outputCapReached(account(0, 0))).toBe(false);
    expect(
      outputCapReached(
        'native output write boundary refused completion: {"limit":"1000","observed":1000}',
      ),
    ).toBe(false);
    expect(outputCapReached('{"limit":10,"observed":10}')).toBe(false); // not the account
    for (const nothing of ["", "render failed", null, undefined, 5])
      expect(outputCapReached(nothing as never)).toBe(false);
  });

  it("name no limit of their own, so the report files the failure as it always did and the segments' row reads it", () => {
    for (const text of [
      "native output capacity exceeded: offset=10, bytes=20, cap=30",
      "export has no temporary capacity for its pending output",
      account(1000, 1000),
    ])
      expect(limitThatFired(text, {}), text).toBeUndefined();
  });
});

// review of art-daddy/artdaddy#257 round 1, F1: the join of a 49-minute busy 4K export ran out of the disk below the room the app left it,
// so the account says the file was removed under its room, and only the sink's words say why
const WINDOWS_112 =
  'ffmpeg render failed (code=-1): native output write boundary refused completion: {"cleaned":true,"limit":5418753843,"observed":1485862707,"producer_complete":false,"sink_error":"native output write failed: There is not enough space on the disk. (os error 112)"}\nnative render failed: worker exited with code 1';

describe("a write that found the disk itself full", () => {
  function decided(text: string) {
    return decideRestart(
      facts({
        guard: limitThatFired(text, {}) ?? null,
        outputCap: outputCapReached(text),
        diskFull: diskFullReached(text),
      }),
    );
  }

  it("starts the export again once in one piece, as a full room does", () => {
    expect(outputCapReached(WINDOWS_112)).toBe(false);
    expect(decided(WINDOWS_112)).toMatchObject({
      restart: true,
      reason: SEGMENTS_RESTART_REASON,
      override: { unsegmented: true },
      restarted: "in_one_piece",
    });
  });

  it("is read from Windows' numbers in any language and from the words of ENOSPC and EDQUOT", () => {
    for (const text of [
      WINDOWS_112,
      "native output write failed: Auf dem Datentr�ger ist nicht gen�gend Speicherplatz vorhanden. (os error 112)",
      "native output write failed: Le disque est plein. (os error 39)",
      "native output write failed: The disk is full. (os error 39)",
      "[seg3] av_interleaved_write_frame(): No space left on device",
      "Error writing trailer of seg3.nut: No space left on device",
      "native output write failed: No space left on device (os error 28)",
      "native output write failed: Disk quota exceeded (os error 122)",
      "native output write failed: Disc quota exceeded (os error 69)",
      "write failed: ENOSPC",
      "write failed: EDQUOT",
    ]) {
      expect(diskFullReached(text), text).toBe(true);
      expect(limitThatFired(text, {}), text).toBeUndefined();
      expect(decided(text), text).toMatchObject({ restart: true, reason: SEGMENTS_RESTART_REASON });
    }
  });

  it("is not read into another system's words for the same numbers, or into any other failure", () => {
    for (const text of [
      "native output write failed: Directory not empty (os error 39)",
      "native output write failed: Host is down (os error 112)",
      "native output write failed: Access is denied. (os error 5)",
      "native output write failed: (os error 1120)",
      "native output write failed: (os error 139)",
      "render failed",
      "native output capacity exceeded: offset=10, bytes=20, cap=30",
      "",
    ])
      expect(diskFullReached(text), text).toBe(false);
    for (const nothing of [null, undefined, 5])
      expect(diskFullReached(nothing as never)).toBe(false);
    // an export in one piece that found the disk full is not the segments' to start again
    expect(
      decideRestart(facts({ guard: null, diskFull: true }, { segmented: false })),
    ).toMatchObject({ restart: false });
  });
});

// Review of art-daddy/artdaddy#257 round 1, F4: the card said "did not fit the space set aside for exports, even in one piece" for a memory
// stop of the export this row started again in one piece, and the plain words when it really did not fit again. The row's words are said
// for the failure they are about, read as the restart reads it, from what the failed export's record keeps: its error and the end of its log.
describe("the segments' words for an export started again in one piece that failed again", () => {
  it("are said when in one piece too it did not fit the space set aside for it, read from its error or from the end of its log", () => {
    for (const text of [
      "native render failed: export scratch budget exceeded before write",
      "native render failed: native output capacity exceeded: offset=10, bytes=20, cap=30",
      "native render failed: export has no temporary capacity for its pending output",
      `${account(1000, 1000)}\nnative render failed: worker exited with code 1`,
    ]) {
      expect(segmentsFailedAgain(text, ""), text).toBe(true);
      expect(segmentsFailedAgain("ffmpeg render failed (code=-1)", text), `log: ${text}`).toBe(
        true,
      );
      expect(SEGMENTS_RESTART_ROW.failedAgainOn(text, ""), text).toBe(true);
    }
  });

  it("are not said for a memory stop, a full disk, a file removed under its room or any other failure", () => {
    for (const text of [
      "native render failed: worker exited with signal: 9 (SIGKILL)",
      "native render failed: worker exited with exit code: 0xc0000017",
      "native render failed: render resident memory budget exceeded: sampled=2, limit=1",
      // a limit of its own fired: the room reached is not what stopped it
      `${account(1000, 1000)}\nnative render failed: render resident memory budget exceeded: sampled=2, limit=1`,
      WINDOWS_112,
      "native output write failed: No space left on device (os error 28)",
      `${account(1000, 999)}\nnative render failed: worker exited with code 1`,
      "native render failed: [h264_amf @ 0000028f] Error submitting video frame to the encoder",
      "",
    ]) {
      expect(segmentsFailedAgain(text, ""), text).toBe(false);
      expect(segmentsFailedAgain("ffmpeg render failed (code=-1)", text), `log: ${text}`).toBe(
        false,
      );
      expect(SEGMENTS_RESTART_ROW.failedAgainOn(text, ""), text).toBe(false);
    }
  });
});
