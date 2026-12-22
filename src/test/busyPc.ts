// What a test needs to pass on a busy PC (art-daddy/backlog#986). A release lane runs the whole unit suite while the same
// PC renders, builds and tests other work, and there a test that takes 4 s alone has taken 101 s (0.32.0).
import { readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

/**
 * The limit of a test whose own work grows with the PC's load: a scan that reads every source file, a type checker, a
 * property that imports its module again for every run, the scripted eval harness. Alone they take 0.1 to 10 s; in the
 * release lanes of 0.30.0 to 0.32.1 they took up to 101 s, and their 30 s and 60 s limits failed those lanes while
 * nothing was wrong. Ten minutes is about six times the slowest seen, so only a test that has stopped reaches it. None
 * of these tests is about time.
 */
export const HANG_TIMEOUT_MS = 10 * 60_000;

/** Files read at once. */
const AT_ONCE = 32;

/**
 * Reads a scan's files a few at a time, without holding the event loop, and returns a reader that hands their text from
 * memory. A file outside `files` is read when it is asked for, so the reader never changes what a scan sees.
 *
 * Why not readFileSync: a scan that reads every source file that way holds its worker's event loop until it is done,
 * and on a busy PC that has taken over a minute (helperBlocked 70 s, playRejection 101 s). A worker's call to the runner
 * (onTaskUpdate) gives up after 60 s without its reply, and a reply is only read when the loop turns, so the whole run
 * then fails with `[vitest-worker]: Timeout calling "onTaskUpdate"` whatever the test's own limit. src/test/setup.ts
 * turns the loop between tests; this keeps one test from holding it. Every release lane that failed with that error
 * (0.31.0, 0.32.0, 0.32.1) had a test that held the loop for over a minute.
 */
export async function readAhead(files: readonly string[]): Promise<(file: string) => string> {
  const texts = new Map<string, string>();
  for (let at = 0; at < files.length; at += AT_ONCE) {
    const batch = files.slice(at, at + AT_ONCE);
    const read = await Promise.all(batch.map((file) => readFile(file, "utf8")));
    batch.forEach((file, i) => texts.set(file, read[i]));
  }
  return (file) => texts.get(file) ?? readFileSync(file, "utf8");
}

/**
 * Runs `fn` of the TypeScript module `file` on a thread of its own (src/test/tsOffThread.mjs) and resolves with what it
 * returns, while the test's own thread only waits. For work that is one block nothing can split, such as building a
 * program of the whole app with the type checker: on the test's thread a block of over a minute fails the run whatever
 * the test's limit (readAhead says why).
 */
export function offThread<T>(file: string, fn: string, ...args: unknown[]): Promise<T> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(join(process.cwd(), "src", "test", "tsOffThread.mjs"), {
      workerData: { file, fn, args },
    });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) =>
      reject(new Error(`${fn}'s thread ended (${code}) with no answer`)),
    );
  });
}
