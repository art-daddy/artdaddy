// When a failure is the file's for good (art-daddy/backlog#746), and the mark that keeps the indexer from asking for
// such a file again by itself: per pass, per file as it is now, per release, never thrown.
import fc from "fast-check";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

import { _resetAppCaches } from "./appCache";
import { joinPath, ProjectStoreAccess } from "./store";
import { isMarkedUnusable, isPermanentMediaFailure, markUnusable } from "./unusableMedia";
import { CachingMemFs, MemFs } from "../test/timelineKit";

/** The transcriber's own failure, shape-compatible with transcribe.ts's typed one. */
class TypedFailure extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

// What ffmpeg says of a file it cannot open, as it reached the indexer's reports.
const NEVER = [
  "[mov,mp4,m4a,3gp,3g2,mj2 @ 000001c2f4a0] moov atom not found",
  "C:/proj/library/media_aaaaaaaaaaaa.mov: Invalid data found when processing input",
  "audio extraction failed (code=1): [mov,mp4,m4a,3gp,3g2,mj2 @ 0x7f] moov atom not found\nD:/card/._C0001.MP4: Invalid data found when processing input",
  "loudness could not be measured: [in#0 @ 0x55] Error opening input: Invalid data found when processing input",
  "Error opening input files: INVALID DATA FOUND WHEN PROCESSING INPUT",
];

// Failures that may pass, or that say nothing of the file: each must keep its tries.
const MAY_PASS = [
  "whisper-cli failed (code=1): invalid data",
  "corrupt audio",
  "network error",
  "whisper-cli failed (code=-1073741819)",
  "Output file does not contain any stream",
  "transcription cancelled",
  "the measurement was stopped",
  "moov atom not found (os error 32)",
  "D:/card/a.mov: Invalid data found when processing input: The process cannot access the file because it is being used by another process.",
  "moov atom not found: No space left on device",
  "Invalid data found when processing input; There is not enough space on the disk. (os error 112)",
  "Invalid data found when processing input: Permission denied",
  "Invalid data found when processing input: Access is denied. (os error 5)",
  "moov atom not found: No such file or directory",
  "Invalid data found when processing input: The system cannot find the file specified. (os error 2)",
  "Invalid data found when processing input: Input/output error",
  "moov atom not found: Cannot allocate memory",
  "Invalid data found when processing input: Connection timed out",
  "moov atom not found: aborted by the person",
  "",
];

describe("a failure that is the file's for good", () => {
  it("is one in ffmpeg's own words for a file it cannot open, as a string, an Error or the transcriber's typed failure", () => {
    for (const text of NEVER) {
      expect(isPermanentMediaFailure(text), text).toBe(true);
      expect(isPermanentMediaFailure(new Error(text)), text).toBe(true);
      expect(isPermanentMediaFailure(new TypedFailure("audio_extraction_failed", text)), text).toBe(
        true,
      );
      expect(isPermanentMediaFailure({ message: text }), text).toBe(true); // what a native call rejects with
    }
  });

  it("is never one that may pass, or that does not say", () => {
    for (const text of MAY_PASS) {
      expect(isPermanentMediaFailure(text), text).toBe(false);
      expect(isPermanentMediaFailure(new Error(text)), text).toBe(false);
    }
  });

  it("is never told from a thrown value that is not text, and asking never throws", () => {
    const odd: unknown[] = [
      null,
      undefined,
      42,
      {},
      [],
      { toString: {} },
      Object.create(null),
      {
        toString() {
          throw new Error("moov atom not found");
        },
      },
      Symbol("moov atom not found"),
    ];
    for (const v of odd) expect(() => isPermanentMediaFailure(v)).not.toThrow();
    for (const v of odd) expect(isPermanentMediaFailure(v)).toBe(false);
  });

  it("stays the file's whatever surrounds ffmpeg's words, unless a passing cause is named beside them", () => {
    const noise = fc.stringMatching(/^[0-9x @#:[\]]{0,30}$/);
    fc.assert(
      fc.property(noise, fc.constantFrom(...NEVER), noise, (a, text, b) => {
        expect(isPermanentMediaFailure(`${a}${text}${b}`)).toBe(true);
      }),
    );
    fc.assert(
      fc.property(
        noise,
        fc.constantFrom(...NEVER),
        fc.constantFrom("ENOSPC", "EBUSY", "EACCES", "ENOENT", "EIO", "ETIMEDOUT", "cancelled"),
        (a, text, cause) => {
          expect(isPermanentMediaFailure(`${a}${text} (${cause})`)).toBe(false);
        },
      ),
    );
  });
});

describe("the mark", () => {
  const DIR = "C:/proj";
  const LINKED = "D:/shoot/take.mov";
  const OWNED = "library/media_aaaaaaaaaaaa.mov";

  function project(): { fs: CachingMemFs; store: ProjectStoreAccess } {
    const fs = new CachingMemFs();
    fs.files.set(
      joinPath(DIR, "internals/library.json"),
      JSON.stringify({
        clips: [
          { id: "media_aaaaaaaaaaaa", path: OWNED, filename: "take.mov", kind: "video" },
          {
            id: "media_bbbbbbbbbbbb",
            path: LINKED,
            filename: "take.mov",
            kind: "video",
            external: true,
          },
        ],
      }),
    );
    fs.files.set(joinPath(DIR, OWNED), "x".repeat(4096));
    fs.files.set(joinPath(LINKED), "x".repeat(4096));
    return { fs, store: new ProjectStoreAccess(DIR, fs) };
  }

  beforeEach(() => _resetAppCaches());
  afterEach(() => _resetAppCaches());

  it("is kept for the pass that failed, and read by another project's store", async () => {
    const { fs, store } = project();
    expect(await isMarkedUnusable(store, OWNED, "transcript", "artdaddy@0.32.0")).toBe(false);
    expect(await markUnusable(store, OWNED, "transcript", "artdaddy@0.32.0")).toBe(true);
    expect(await isMarkedUnusable(store, OWNED, "transcript", "artdaddy@0.32.0")).toBe(true);
    // Another pass may still read it: a stream that cannot be decoded for one pass is not the whole file.
    expect(await isMarkedUnusable(store, OWNED, "loudness", "artdaddy@0.32.0")).toBe(false);
    expect(await isMarkedUnusable(store, OWNED, "proxy", "artdaddy@0.32.0")).toBe(false);
    // The app cache is the app's, not the project's: a store opened afresh on the same disk reads the same mark.
    expect(
      await isMarkedUnusable(
        new ProjectStoreAccess(DIR, fs),
        OWNED,
        "transcript",
        "artdaddy@0.32.0",
      ),
    ).toBe(true);
    // Nothing of it is written into the project.
    expect([...fs.files.keys()].filter((k) => k.startsWith(`${DIR}/`)).sort()).toEqual([
      joinPath(DIR, "internals/library.json"),
      joinPath(DIR, OWNED),
    ]);
  });

  it("is not read by another release, so an update tries the file once more", async () => {
    const { store } = project();
    await markUnusable(store, LINKED, "loudness", "artdaddy@0.32.0");
    expect(await isMarkedUnusable(store, LINKED, "loudness", "artdaddy@0.32.0")).toBe(true);
    expect(await isMarkedUnusable(store, LINKED, "loudness", "artdaddy@0.32.1")).toBe(false);
  });

  it("is not read once the file is written again where it lies", async () => {
    const { fs, store } = project();
    await markUnusable(store, LINKED, "transcript", "r");
    await fs.writeTextFile(LINKED, "y".repeat(4096)); // the same size, written later
    expect(await isMarkedUnusable(store, LINKED, "transcript", "r")).toBe(false);
  });

  it("cannot be kept, and is never read, where the file cannot be named: gone, no stat, or no cache", async () => {
    const { store } = project();
    expect(await markUnusable(store, "D:/gone/take.mov", "transcript", "r")).toBe(false);
    expect(await isMarkedUnusable(store, "D:/gone/take.mov", "transcript", "r")).toBe(false);
    // A filesystem with neither a stat nor a cache folder: the file keeps its tries, and nothing throws.
    const bare = new MemFs();
    bare.files.set(joinPath(LINKED), "x");
    const plain = new ProjectStoreAccess(DIR, bare);
    expect(await markUnusable(plain, LINKED, "transcript", "r")).toBe(false);
    expect(await isMarkedUnusable(plain, LINKED, "transcript", "r")).toBe(false);
    // A store that is not one (a test fake with only some of its methods) is no mark either.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const fake = { projectDir: DIR, resolveRef: async (r: string) => r } as any;
    expect(await markUnusable(fake, LINKED, "transcript", "r")).toBe(false);
    expect(await isMarkedUnusable(fake, LINKED, "transcript", "r")).toBe(false);
  });
});
