// The one line the assistant is told about the words of what it has just imported (import.ts transcriptionLine), read
// back as the assistant reads it: how many files, and where each stands. A file's standing is worked out here from the
// queue's own definitions (transcriptQueue.ts QueueStatus), not from the code under test.
import fc from "fast-check";
import { describe, expect, it } from "vitest";

import { transcriptionLine } from "./import";
import type { QueueStatus } from "./transcriptQueue";

type Standing = "started" | "queued" | "left for later" | "not available on this PC";

/** Running, or queued with nothing ahead and nothing holding it back, is taken by the engine at once. */
function standingOf(s: QueueStatus): Standing {
  if (s.state === "running" || (s.state === "queued" && !s.held_by && !s.ahead)) return "started";
  if (s.state === "queued") return "queued";
  return s.state === "left_for_later" ? "left for later" : "not available on this PC";
}

const status: fc.Arbitrary<QueueStatus> = fc.oneof(
  fc.constant({ state: "running" as const }),
  fc.record(
    {
      state: fc.constant("queued" as const),
      ahead: fc.integer({ min: 0, max: 9 }),
      held_by: fc.constantFrom("export" as const, "look" as const),
    },
    { requiredKeys: ["state"] },
  ),
  fc.constant({ state: "left_for_later" as const }),
  fc.constant({ state: "unavailable" as const }),
);

describe("the transcription line after an import of several files", () => {
  it("counts every file once, under where it stands, in a fixed order, and names no standing no file has", () => {
    fc.assert(
      fc.property(fc.array(status, { minLength: 2, maxLength: 12 }), (statuses) => {
        const line = transcriptionLine(statuses)!;
        const m = /^Transcription in the background, for (\d+) audio and video files: (.+)\.$/.exec(
          line,
        );
        expect(m, line).not.toBeNull();
        expect(Number(m![1])).toBe(statuses.length);
        const said = m![2].split(", ").map((part) => {
          const [, n, what] = /^(\d+) (.+)$/.exec(part)!;
          return [what, Number(n)] as const;
        });
        const order: Standing[] = [
          "started",
          "queued",
          "left for later",
          "not available on this PC",
        ];
        const expected = order
          .map((what) => [what, statuses.filter((s) => standingOf(s) === what).length] as const)
          .filter(([, n]) => n > 0);
        expect(said).toEqual(expected);
      }),
    );
  });
});

describe("the transcription line after an import of one file", () => {
  it("says, for each place the file can stand, something the others do not", () => {
    const lines = [
      transcriptionLine([{ state: "running" }]),
      transcriptionLine([{ state: "queued", ahead: 2 }]),
      transcriptionLine([{ state: "queued", held_by: "export" }]),
      transcriptionLine([{ state: "queued", held_by: "look" }]),
      transcriptionLine([{ state: "left_for_later" }]),
      transcriptionLine([{ state: "unavailable" }]),
    ];
    expect(lines.every((line) => typeof line === "string" && line.length > 20)).toBe(true);
    expect(new Set(lines).size).toBe(lines.length);
  });

  it("names what holds a queued file back: the export, or a transcription someone asked for", () => {
    expect(transcriptionLine([{ state: "queued", ahead: 3, held_by: "export" }])).toMatch(
      /behind the export/,
    );
    expect(transcriptionLine([{ state: "queued", ahead: 0, held_by: "look" }])).toMatch(
      /behind a transcription that was asked for/,
    );
  });

  it("says how many are ahead of a queued file", () => {
    for (const ahead of [1, 2, 9])
      expect(transcriptionLine([{ state: "queued", ahead }])).toMatch(
        new RegExp(`, ${ahead} ahead of it\\.$`),
      );
  });

  it("tells a file left for later (asked parts are still transcribed) from one this PC cannot transcribe at all", () => {
    const later = transcriptionLine([{ state: "left_for_later" }])!;
    const never = transcriptionLine([{ state: "unavailable" }])!;
    expect(later).toMatch(/not started by itself/);
    expect(later).toMatch(/more than 10 minutes/);
    expect(later).toMatch(/transcribed when asked/);
    expect(never).toMatch(/not available on this PC/);
    expect(never).not.toMatch(/when asked/);
  });
});
