// The one function an export's preparation waits on its media reads through (exportReads.ts, art-daddy/backlog#474, the review of fix 4, round 3).
// Its rule, whatever order things happen in: a read's value (or its failure) is taken only when it comes before both the read's deadline and the
// export's Cancel; otherwise the wait ends at the first of them, the read's command is told to stop (the signal it was given aborts), and the
// caller gets `stopped`, the answer it always had for a read that did not come.
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";

import type { CommandResult, CommandRunner } from "../tools/command";
import {
  __startedByAnExportRead,
  checkForExport,
  ExportCancelled,
  readForExport,
  readWithin,
  runnerForExport,
  STOPPED_COMMAND,
  type ReadStop,
} from "./exportReads";

afterEach(() => vi.useRealTimers());

const aborted = (): AbortSignal => {
  const controller = new AbortController();
  controller.abort();
  return controller.signal;
};
const open = (): AbortSignal => new AbortController().signal;

describe("readForExport", () => {
  it("takes a read's value or failure only before its deadline and the export's Cancel, and stops it at the first of them, in any order (property)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 40 }),
        fc.integer({ min: 1, max: 40 }),
        fc.option(fc.integer({ min: 1, max: 40 }), { nil: null }),
        fc.boolean(),
        async (answerAt, deadlineAt, cancelAt, fails) => {
          const stopAt = Math.min(deadlineAt, cancelAt ?? Infinity);
          // At the same moment the order of two timers is the order they were set in: no rule a reader of the export could rely on.
          fc.pre(answerAt !== stopAt);
          vi.useFakeTimers();
          try {
            const deadline = new AbortController();
            setTimeout(() => deadline.abort(), deadlineAt);
            const cancel = cancelAt === null ? undefined : new AbortController();
            if (cancel) setTimeout(() => cancel.abort(), cancelAt!);
            let given: AbortSignal | undefined;
            let outcome: unknown = "waiting";
            void readForExport(
              { deadline: deadline.signal, cancel: cancel?.signal },
              (signal) => {
                given = signal;
                return new Promise<string>((resolve, reject) =>
                  setTimeout(
                    () => (fails ? reject(new Error("unreadable")) : resolve("its value")),
                    answerAt,
                  ),
                );
              },
              "stopped",
            ).then(
              (value) => (outcome = value),
              (error: Error) => (outcome = `failed: ${error.message}`),
            );
            await vi.advanceTimersByTimeAsync(Math.min(answerAt, stopAt));
            if (answerAt < stopAt) {
              expect(outcome).toBe(fails ? "failed: unreadable" : "its value");
            } else {
              expect(outcome, "the wait ended at the first stop").toBe("stopped");
              expect(given?.aborted, "the read was told to stop").toBe(true);
            }
            // Nothing the read gives after that is taken.
            await vi.advanceTimersByTimeAsync(50);
            expect(outcome).toBe(
              answerAt < stopAt ? (fails ? "failed: unreadable" : "its value") : "stopped",
            );
          } finally {
            vi.useRealTimers();
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it.each([
    ["its deadline has passed", { deadline: aborted(), cancel: undefined }],
    ["the export was cancelled", { deadline: open(), cancel: aborted() }],
  ] as const)("never starts a read when %s, and gives `stopped`", async (_why, stop: ReadStop) => {
    const read = vi.fn(async () => "its value");
    expect(await readForExport(stop, read, "stopped")).toBe("stopped");
    expect(read).not.toHaveBeenCalled();
  });

  it("gives back a read's own null, which is not a stop", async () => {
    expect(
      await readForExport({ deadline: open(), cancel: open() }, async () => null, "stopped"),
    ).toBeNull();
  });

  it("starts the read inside itself, and is the only way to: what the conformance test of the export's preparation checks", async () => {
    let inside: boolean | undefined;
    expect(__startedByAnExportRead()).toBe(false);
    await readForExport(
      { deadline: open(), cancel: undefined },
      async () => {
        inside = __startedByAnExportRead();
      },
      undefined,
    );
    expect(inside).toBe(true);
    expect(__startedByAnExportRead()).toBe(false);
  });

  it("readWithin: ends at a deadline of its own", async () => {
    vi.useFakeTimers();
    let outcome: unknown = "waiting";
    void readWithin(100, undefined, () => new Promise(() => undefined), "stopped").then(
      (value) => (outcome = value),
    );
    await vi.advanceTimersByTimeAsync(99);
    expect(outcome).toBe("waiting");
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toBe("stopped");
  });
});

describe("runnerForExport", () => {
  /** A runner whose commands never answer by themselves (the worst case: one that drops the signal) and that keeps the signal each was given. */
  function deaf() {
    const given: (AbortSignal | undefined)[] = [];
    const runner: CommandRunner = {
      run: (_program, _args, signal) => {
        given.push(signal);
        return new Promise<CommandResult>(() => undefined);
      },
    };
    return { runner, given };
  }

  it("gives every command one signal, its own stop or the read's, and gives up on it at the read's stop", async () => {
    const { runner, given } = deaf();
    const cancel = new AbortController();
    const bounded = runnerForExport(runner, { deadline: open(), cancel: cancel.signal });
    const own = new AbortController();
    const first = bounded.run("ffprobe", ["a"], own.signal);
    const second = bounded.run("ffprobe", ["b"]);
    // The command's own stop reaches it, and only it.
    own.abort();
    expect(given[0]?.aborted).toBe(true);
    expect(given[1]?.aborted).toBe(false);
    // The export's Cancel reaches every command still running, and ends the wait on it.
    cancel.abort();
    expect(given[1]?.aborted).toBe(true);
    expect(await second).toEqual(STOPPED_COMMAND);
    expect(await first).toEqual(STOPPED_COMMAND);
  });

  it("never starts a command once the read is over", async () => {
    const { runner, given } = deaf();
    const bounded = runnerForExport(runner, { deadline: aborted(), cancel: undefined });
    expect(await bounded.run("ffmpeg", ["-i", "a"])).toEqual(STOPPED_COMMAND);
    expect(given).toHaveLength(0);
  });
});

// Round 4: every other check of the filesystem the export waits on before it is handed over, and the app's own restart, wait through the sibling
// `checkForExport`: the export's Cancel and NO deadline (a slow network drive still answers). A Cancel is never a value: it is ExportCancelled.
describe("checkForExport", () => {
  it("takes a check's value or failure when it comes before the Cancel, however late, and is ExportCancelled once the Cancel fires first (property)", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: 0, max: 600_000 }),
        fc.option(fc.integer({ min: 1, max: 600_000 }), { nil: null }),
        fc.boolean(),
        async (answerAt, cancelAt, fails) => {
          fc.pre(answerAt !== cancelAt);
          vi.useFakeTimers();
          try {
            const cancel = cancelAt === null ? undefined : new AbortController();
            if (cancel) setTimeout(() => cancel.abort(), cancelAt!);
            let given: AbortSignal | undefined;
            let outcome: unknown = "waiting";
            void checkForExport(cancel?.signal, (signal) => {
              given = signal;
              return new Promise<string>((resolve, reject) =>
                setTimeout(
                  () => (fails ? reject(new Error("unreadable")) : resolve("its value")),
                  answerAt,
                ),
              );
            }).then(
              (value) => (outcome = value),
              (error: Error) =>
                (outcome =
                  error instanceof ExportCancelled ? "cancelled" : `failed: ${error.message}`),
            );
            const first = Math.min(answerAt, cancelAt ?? Infinity);
            await vi.advanceTimersByTimeAsync(first);
            const answered = cancelAt === null || answerAt < cancelAt;
            const expected = answered ? (fails ? "failed: unreadable" : "its value") : "cancelled";
            expect(outcome).toBe(expected);
            if (!answered) expect(given?.aborted, "the check was told to stop").toBe(true);
            // Nothing after that changes it.
            await vi.advanceTimersByTimeAsync(600_000);
            expect(outcome).toBe(expected);
          } finally {
            vi.useRealTimers();
          }
        },
      ),
      { numRuns: 300 },
    );
  });

  it("never starts a check once the export was cancelled", async () => {
    const check = vi.fn(async () => true);
    await expect(checkForExport(aborted(), check)).rejects.toBeInstanceOf(ExportCancelled);
    expect(check).not.toHaveBeenCalled();
  });

  it("gives back a check's own false or null, which a Cancel never is", async () => {
    expect(await checkForExport(open(), async () => false)).toBe(false);
    expect(await checkForExport(open(), async () => null)).toBeNull();
  });

  it("starts the check inside itself", async () => {
    let inside: boolean | undefined;
    await checkForExport(undefined, async () => {
      inside = __startedByAnExportRead();
    });
    expect(inside).toBe(true);
  });
});
