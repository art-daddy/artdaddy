import { readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

import { describe, expect, it } from "vitest";

import { HANG_TIMEOUT_MS, readAhead } from "../test/busyPc";

// HTMLMediaElement.play() returns a promise that REJECTS whenever playback is interrupted (a
// pause, a new source, a hidden tab). `void el.play()` discards the value, not the rejection:
// one user's session logged it 24 times as an unhandled rejection. 99ebcab fixed the two call
// sites that were reported — this walks EVERY call, because fixing one member of a class is
// evidence about that member only.
//
// Typed, not grepped: `audio.play(t)` / `transport.play()` are our own void methods and need no
// handler, and only the checker can tell them from a media element's. The checker runs on a
// thread of its own (src/test/playRejectionScan.mjs says why).

const ROOT = process.cwd();
const SRC = join(ROOT, "src");

function sources(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) sources(p, out);
    else if (/\.tsx?$/.test(name) && !/\.(test|e2e)\.tsx?$/.test(name) && !name.startsWith("__"))
      out.push(p);
  }
  return out;
}

/** Every media element play() call in `candidates` and those whose rejection nothing handles, as `file:line`. */
function scan(candidates: string[]): Promise<{ mediaCalls: string[]; unhandled: string[] }> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(join(SRC, "test", "playRejectionScan.mjs"), {
      workerData: { root: ROOT, candidates },
    });
    worker.once("message", resolve);
    worker.once("error", reject);
    worker.once("exit", (code) =>
      reject(new Error(`the scan's thread ended (${code}) with no answer`)),
    );
  });
}

describe("every media element play() handles its rejection", () => {
  it(
    "has no unhandled HTMLMediaElement.play() anywhere in the app",
    async () => {
      const files = sources(SRC);
      const read = await readAhead(files);
      const candidates = files.filter((f) => /\.play\b/.test(read(f)));
      const { mediaCalls, unhandled } = await scan(candidates);

      // Guard the guard: if type resolution silently failed, NOTHING would match and this would
      // pass on an empty list. The two call sites 99ebcab fixed must be found.
      expect(mediaCalls.some((w) => w.includes("SourceMonitor"))).toBe(true);
      expect(mediaCalls.some((w) => w.includes("StagePanel"))).toBe(true);
      expect(unhandled, "play() rejections must be handled (see ignorePlayRejection)").toEqual([]);
    },
    HANG_TIMEOUT_MS,
  );
});
