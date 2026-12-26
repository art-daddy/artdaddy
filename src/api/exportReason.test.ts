import { readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import {
  ENCODER_FAILURE_LOG,
  FAILURE_TEXT_ROWS,
  H264_SLICES_WARNING,
  lostOnAMac,
  NAMES_LIKE_REASONS,
  NAMES_ONLY_A_MAC_ALLOWS,
  onAMac,
  TEXTS_WITH_A_NAME,
} from "../test/failureTexts";
import { production, rustFiles, SHELL } from "../test/rustSource";
import {
  causeAt,
  EXPORT_REASON_CODES,
  FAILED_STEPS,
  FAILURE_REASONS,
  reasonOfError,
  reportedReason,
  type ExportReasonCode,
} from "./exportReason";

// The words an export's failure arrives in (ffmpeg's own text, the app's own refusals) and the reason
// they are filed under. These pairs are what the report has classified since it existed; the module
// that holds the rule moved out of exportEvents.ts so the chat card and the assistant tool can use the
// SAME rule without importing the report (which tests replace wholesale).
const CASES: ReadonlyArray<[string, ExportReasonCode]> = [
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

  it("answers a reason the app has words for, for any text at all", () => {
    for (const text of ["", " ", "\u0000", "x".repeat(100_000), "NO SPACE LEFT", "💥"])
      expect(FAILURE_REASONS).toContain(reasonOfError(text));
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

  it("reads no reason in a file's name that the part it reads ends in", () => {
    const line =
      "[Parsed_lut3d_3 @ 0x14f] /Users/mia/warm: no space left on device.cube: No such file or directory";
    const before = "a".repeat(32_768 - line.indexOf(" on device") - 1);
    expect(reasonOfError(`${before}\n${line}`)).toBe("unknown");
  });
});

// A worker's lines hold the names of the person's files, and on a Mac a name can be the very words the app process opens its account
// with (second review of art-daddy/backlog#85).
describe("where the app process's own account of a failure starts", () => {
  it.each([
    [
      "the last of them, each on a line of its own",
      "[h264 @ 0x14f] mmco: unref short failure\nnative render failed: exit 1\n",
      "native streaming render failed: exit 2\n",
    ],
    [
      "behind the page's opening of a run that failed",
      "ffmpeg render failed (code=-1): ",
      "native render failed: exit 1",
    ],
    [
      "right behind the cut in the middle of a long text",
      "frame=  120 fps= 30\n…[412 chars elided]…\n",
      "native render failed: exit 1",
    ],
    [
      "before the names of the files a worker did not find",
      "",
      lostOnAMac("native render failed: x.mp4"),
    ],
  ])("is %s", (_where, before, account) => {
    expect(causeAt(before + account)).toBe(before.length);
  });

  it.each([
    "Error opening input file /Users/mia/native render failed: x.mp4.",
    "native render failed: x.mp4 is not in the library. media_refs take library ids (media_...); import a file first.",
    "ffmpeg render failed (code=-1): 'native render failed: x.mp4' is offline: its file was moved or deleted on the user's " +
      "computer. Ask the user to relink it.",
    "the encoder exited",
    "",
  ])("is nowhere in %j", (text) => {
    expect(causeAt(text)).toBe(-1);
  });
});

/** Windows' words for what it refuses, as the app process hands them over: in the PC's own language, with the number that is the
 *  same on every PC. */
const WINDOWS = {
  heldEn:
    "The process cannot access the file because it is being used by another process. (os error 32)",
  heldDe:
    "Der Prozess kann nicht auf die Datei zugreifen, da sie von einem anderen Prozess verwendet wird. (os error 32)",
  refusedDe: "Zugriff verweigert (os error 5)",
  fileGoneEn: "The system cannot find the file specified. (os error 2)",
  fileGoneDe: "Das System kann die angegebene Datei nicht finden. (os error 2)",
  folderGoneDe: "Das System kann den angegebenen Pfad nicht finden. (os error 3)",
  notReadyDe: "Das Gerät ist nicht bereit. (os error 21)",
  fullEn: "There is not enough space on the disk. (os error 112)",
  fullDe: "Es steht nicht genug Speicherplatz auf dem Datenträger zur Verfügung. (os error 112)",
  pagingDe: "Die Auslagerungsdatei ist zu klein, um diesen Vorgang durchzuführen. (os error 1455)",
} as const;

/** What the app process says when the system refuses a step (src-tauri/src/jobs.rs `step_failed`): the step, the system with its error
 *  number, and the system's own words. */
const refusedAt = (step: string, words: string, system = "windows"): string =>
  `${step} [${system} ${/os error (\d+)/.exec(words)![1]}]: ${words}`;
/** The same where no step opens them (`system_error` there), as when a program could not be started. */
const refused = (words: string, system = "windows"): string =>
  `[${system} ${/os error (\d+)/.exec(words)![1]}] ${words}`;
const WRITING = "native output write failed";
const SAVING = "the finished file could not be saved";
const OPENING = "the destination file could not be opened";
const FOLDER = "the folder for the finished file could not be used";
const SOURCE = "a source file could not be read";
const CHECKING = "the finished file could not be checked";
const OWN_FILES = "the export's own files could not be written";

// art-daddy/backlog#85: the finished film could not take the place of the old one, which was open in a player, and the person was
// told "Something went wrong while exporting." Windows' words do not say which file they are about, so the app process says it.
describe("a finished file that could not be put in its place", () => {
  it.each<[string, string, ExportReasonCode]>([
    [
      "the old one is open in another program",
      refusedAt(SAVING, WINDOWS.heldEn),
      "storage_unavailable",
    ],
    ["the same, on a German PC", refusedAt(SAVING, WINDOWS.heldDe), "storage_unavailable"],
    [
      "another program holds the old one with no sharing, so it cannot even be opened",
      refusedAt(OPENING, WINDOWS.heldEn),
      "storage_unavailable",
    ],
    ["the folder refuses it", refusedAt(SAVING, WINDOWS.refusedDe), "storage_unavailable"],
    ["the folder is gone", refusedAt(SAVING, WINDOWS.folderGoneDe), "storage_unavailable"],
    ["the drive is full", refusedAt(SAVING, WINDOWS.fullDe), "storage_full"],
    [
      "another export is reading the old one",
      "file is leased by an active export through another path",
      "storage_unavailable",
    ],
    [
      "it is not the file that was checked",
      "export artifact identity differs at publication",
      "verification_failed",
    ],
    [
      "it changed after its check",
      "staged export changed after verification",
      "verification_failed",
    ],
    ["for a reason nobody has seen before", "unknown export intent", "unknown"],
  ])("%s", (_what, text, code) => {
    expect(reasonOfError(text)).toBe(code);
  });

  it.each([
    ["is gone", refusedAt(FOLDER, WINDOWS.folderGoneDe)],
    [
      "is gone, and could not be made",
      `could not make the folder Z:\\Exports: ${WINDOWS.folderGoneDe}`,
    ],
    ["refuses the export's own file", refusedAt(FOLDER, WINDOWS.refusedDe)],
    ["is taking another export with that name", "export destination is already reserved"],
  ])("a folder that %s", (_what, text) => {
    expect(reasonOfError(text)).toBe("storage_unavailable");
  });

  it.each<[string, string, ExportReasonCode]>([
    [
      "the drive fills up",
      `native streaming render failed: ${refusedAt(WRITING, WINDOWS.fullDe)}`,
      "storage_full",
    ],
    [
      "the drive fills up, told by the end of the file",
      `native streaming render failed: native output write boundary refused completion: ${JSON.stringify(
        {
          limit: 274_877_906_944,
          observed: 41_943_040,
          producer_complete: false,
          sink_error: refusedAt(WRITING, WINDOWS.fullDe),
          cleaned: true,
        },
      )}`,
      "storage_full",
    ],
    [
      "the drive is taken out",
      `native streaming render failed: ${refusedAt(WRITING, WINDOWS.notReadyDe)}`,
      "storage_unavailable",
    ],
  ])("while it is being written, %s", (_what, text, code) => {
    expect(reasonOfError(text)).toBe(code);
  });
});

// The same words of the system are about a different file at every step, so the step decides which file is meant, and the system's number
// why it was refused.
describe("the step that failed, and the system's own number for it", () => {
  it.each<[string, string, ExportReasonCode]>([
    [
      "the library file it copies is gone",
      refusedAt(SOURCE, WINDOWS.fileGoneDe),
      "source_unavailable",
    ],
    [
      "a clip's file is held by another program",
      refusedAt(SOURCE, WINDOWS.heldDe),
      "source_unavailable",
    ],
    [
      "the finished file is gone at its check",
      refusedAt(CHECKING, WINDOWS.fileGoneEn),
      "verification_failed",
    ],
    [
      "the finished file is held at its check",
      refusedAt(CHECKING, WINDOWS.heldEn),
      "verification_failed",
    ],
    ["the app's own files are refused", refusedAt(OWN_FILES, WINDOWS.refusedDe), "unknown"],
    ["the app's own files find no room", refusedAt(OWN_FILES, WINDOWS.fullDe), "storage_full"],
    ["the app's own files find no memory", refusedAt(OWN_FILES, WINDOWS.pagingDe), "memory_limit"],
  ])("%s", (_what, text, code) => {
    expect(reasonOfError(text)).toBe(code);
  });

  it.each<[string, ExportReasonCode, readonly number[]]>([
    ["windows", "storage_full", [39, 112, 1295]],
    ["linux", "storage_full", [28, 122]],
    ["macos", "storage_full", [28, 69]],
    ["windows", "memory_limit", [8, 14, 1455]],
    ["linux", "memory_limit", [12]],
    ["macos", "memory_limit", [12]],
    // What is a full drive or no memory on one system is something else on another: 112 is a host that is down on Linux, 28 a printer
    // out of paper on Windows.
    ["windows", "storage_unavailable", [12, 28, 69, 122]],
    ["linux", "storage_unavailable", [8, 14, 39, 69, 112, 1455]],
    ["macos", "storage_unavailable", [8, 14, 39, 112, 122, 1455]],
  ])("reads the numbers of %s as its own: %s for %j", (system, code, numbers) => {
    for (const number of numbers)
      expect(
        reasonOfError(refusedAt(SAVING, `sagt das System (os error ${number})`, system)),
        String(number),
      ).toBe(code);
  });

  // The app process names the system. The page's own file system gives the number alone, with the path beside it.
  it.each<[string, string, ExportReasonCode]>([
    ["the path is a Windows one", `D:\\Exports: ${WINDOWS.fullDe}`, "storage_full"],
    ["the path is on a Windows share", `\\\\nas\\films: ${WINDOWS.fullDe}`, "storage_full"],
    [
      "the path is a Mac's or a Linux PC's",
      "/media/mia: Plus d'espace disponible (os error 28)",
      "storage_full",
    ],
    [
      "the same path, and a number that is a full drive on Windows alone",
      "/media/mia: Le répertoire n'est pas vide (os error 39)",
      "storage_unavailable",
    ],
    [
      "the same path, and a host that is down",
      "/Volumes/nas: Host is down (os error 112)",
      "storage_unavailable",
    ],
    ["the number is one only Windows has", `Exports: ${WINDOWS.pagingDe}`, "memory_limit"],
  ])("knows whose number it is where %s", (_what, words, code) => {
    expect(reasonOfError(`could not make the folder ${words}`)).toBe(code);
  });

  it("does not guess from a number that nothing says the system of", () => {
    for (const words of [WINDOWS.fullDe, "Le répertoire n'est pas vide (os error 39)"]) {
      expect(reasonOfError(`${WRITING}: ${words}`), words).toBe("storage_unavailable");
      expect(reasonOfError(words), words).toBe("unknown");
    }
  });

  it("reads the number of a temporary file's refusal by the path that is told with it", () => {
    // The Rust crate that makes them hides the system's error behind its own words (`{error} at path {path:?}`).
    const at = (words: string, file: string) =>
      `${OWN_FILES}: ${words} at path ${JSON.stringify(file)}`;
    expect(reasonOfError(at(WINDOWS.fullDe, "C:\\Users\\mia\\.tmpA1b2"))).toBe("storage_full");
    expect(reasonOfError(at("Host is down (os error 112)", "/Volumes/nas/.tmpA1b2"))).toBe(
      "unknown",
    );
  });

  it("knows every step the app process names, as it names it, and has none that nobody says", () => {
    const jobs = production(path.join(SHELL, "jobs.rs")).join("\n");
    const words = new Map(
      [...jobs.matchAll(/^const (\w+): &str = "([^"]*)";$/gm)].map(([, name, said]) => [
        name,
        said,
      ]),
    );
    const named = [
      ...jobs.matchAll(
        /\b(?:step_failed\(|(?:identity_during|finished_identity)\(Some\()([A-Z_]+)\b/g,
      ),
    ].map(([, name]) => words.get(name));
    expect(new Set(named).size).toBe(7);
    for (const step of named) expect(Object.keys(FAILED_STEPS)).toContain(step);
    // The way it puts them together, which `refusedAt` above writes too; its own test reads the finished words.
    expect(jobs).toContain('format!("{step} [{} {number}]: {error}", std::env::consts::OS)');
    const said = [
      jobs,
      ...rustFiles(path.join(SHELL, "jobs", "stream", "output")).flatMap(production),
      readFileSync(path.join(__dirname, "..", "timeline", "exportQueue.ts"), "utf8"),
    ].join("\n");
    const unsaid = Object.keys(FAILED_STEPS).filter((step) => !said.includes(`"${step}`));
    expect(unsaid).toEqual([]);
  });
});

describe("the system's own words, told by their number where they are not in English", () => {
  it.each<[string, ExportReasonCode]>([
    [WINDOWS.fullEn, "storage_full"],
    [refused(WINDOWS.fullDe), "storage_full"],
    [
      refused("Plus d'espace disponible sur le périphérique (os error 28)", "macos"),
      "storage_full",
    ],
    [refused(WINDOWS.pagingDe), "memory_limit"],
    ["export dependency is unavailable at admission", "source_unavailable"],
  ])("files %j under %s", (text, code) => {
    expect(reasonOfError(text)).toBe(code);
  });

  it("does not guess which file is meant where no step says it", () => {
    for (const words of [WINDOWS.heldDe, WINDOWS.refusedDe, WINDOWS.fileGoneDe])
      for (const text of [words, refused(words)]) expect(reasonOfError(text), text).toBe("unknown");
  });

  it("reads a program of the app's that could not start as the program's trouble, never as a file of the person's", () => {
    const notStarted = (words: string): string[] => [
      `ffmpeg render failed (code=-1): could not start ffmpeg: ${words}`,
      `native streaming render failed: producer 2 could not start: ${words}`,
      `native streaming render failed: continuous audio producer failed: could not start ffmpeg: ${words}`,
      `ffmpeg render failed (code=-1): could not open the shared memory control of the steps: ${words}`,
      `ffmpeg render failed (code=-1): spawn failed: ${words}`,
    ];
    const reads = (words: string, code: ExportReasonCode) => {
      for (const text of notStarted(words)) expect(reasonOfError(text), text).toBe(code);
    };
    for (const words of [WINDOWS.fileGoneEn, WINDOWS.fileGoneDe, WINDOWS.refusedDe, WINDOWS.heldEn])
      reads(refused(words), "render_failed");
    // The drive and the memory are the PC's, whichever program asked for them.
    reads(refused(WINDOWS.fullDe), "storage_full");
    reads(refused("Cannot allocate (os error 12)", "linux"), "memory_limit");
    reads(refused(WINDOWS.pagingDe), "memory_limit");
    reads("render execution deadline expired before worker start", "time_limit");
    // A number that nothing says the system of is no full drive.
    reads(WINDOWS.fullDe, "render_failed");
  });

  it("reads a number only where it is about a file: not a closed pipe, a missing process, or a later line", () => {
    for (const text of [
      "native streaming render failed: producer 3 failed: The pipe is being closed. (os error 232)",
      "native streaming render failed: producer 3 failed: Broken pipe (os error 32)",
      ENCODER_FAILURE_LOG,
    ])
      expect(reasonOfError(text), text).toBe("render_failed");
    expect(reasonOfError("No such process (os error 3)")).toBe("unknown");
  });
});

// The page looks for the clips' files after every run that failed, and ends the text with the ones that are not there
// (timeline/render.ts `explainRenderExit`). A file that is gone by then is not always what stopped the run.
describe("a failure after which the page found a clip's file gone", () => {
  const found = (file = "gone.mp4") =>
    `media offline: clip v1c uses '${file}', which is not on disk (moved, deleted, or still in the cloud). ` +
    "Relink it in the library.";

  it.each(FAILURE_TEXT_ROWS)("keeps the reason it names itself: %s", (code, text) => {
    expect(reasonOfError(`${text}\n${found()}`)).toBe(code);
  });

  it.each([
    ["the encoder's error", ENCODER_FAILURE_LOG],
    ["a crash", "native render failed: worker exited with exit code: 0xc0000005"],
    [
      "a file that is damaged",
      "ffmpeg render failed (code=-1094995529): [in#0 @ 0000021] Error opening input: Invalid data found when processing input\n" +
        "Error opening input file C:/media/b.mp4.\nError opening input files: Invalid data found when processing input",
    ],
  ])("does not blame that file for %s", (_what, text) => {
    expect(reasonOfError(`${text}\n${found()}`)).toBe("render_failed");
  });

  it.each([
    ["nothing was said of why it failed", "ffmpeg render failed (code=-5): "],
    [
      "an input could not be opened",
      "ffmpeg render failed (code=-22): [in#3 @ 0000021] Error opening input: Invalid argument\n" +
        "Error opening input file E:/clips/gone.mp4.\nError opening input files: Invalid argument\n",
    ],
    [
      "an input could not be read to its end",
      "native streaming render failed: producer 2 failed: worker exited with exit code: 0xfffffffb; stderr: " +
        "[in#3 @ 0000021] Error during demuxing: I/O error | Conversion failed!\n",
    ],
    [
      "the app process could not read a clip's file",
      `native streaming render failed: producer 2 could not start: ${refusedAt(SOURCE, WINDOWS.fileGoneDe)}\n`,
    ],
  ])("is about that file when %s", (_when, text) => {
    expect(reasonOfError(text + found())).toBe("source_unavailable");
  });

  it("never beats what the failure itself says of the drive or the memory, whatever that file is called", () => {
    const clips = "too many clips to render in one pass.mp4";
    for (const [code, words] of [
      ["storage_full", "av_interleaved_write_frame(): No space left on device"],
      ["memory_limit", "Error while filtering: Cannot allocate memory"],
    ] as const)
      expect(reasonOfError(`ffmpeg render failed (code=1): ${words}\n${found(clips)}`)).toBe(code);
  });
});

// A file or a folder can have any name. What the name says is not what happened to it.
describe("a failure that names a file", () => {
  it.each(TEXTS_WITH_A_NAME)(
    "means the same whatever the file is called: %s",
    (_what, code, text) => {
      const names = ["a.mp4", ...NAMES_LIKE_REASONS];
      for (const said of [
        ...names.map(text),
        ...[...names, ...NAMES_ONLY_A_MAC_ALLOWS].map((name) => onAMac(text, name)),
      ])
        expect(reasonOfError(said), said).toBe(code);
    },
  );
});

// art-daddy/backlog#792: Windows' app control would not let the app's own ffmpeg run, so no export could work, and the person was
// told to try again.
describe("a helper of the app's that Windows would not let run", () => {
  const BLOCKED = {
    en: refused("An Application Control policy has blocked this file. (os error 4551)"),
    de: refused("Eine Anwendungssteuerungsrichtlinie hat diese Datei blockiert. (os error 4551)"),
    hu: refused("Egy alkalmazásvezérlési házirend letiltotta ezt a fájlt. (os error 4551)"),
  };

  it.each([
    [
      "the page started it, and says so itself",
      "ffmpeg render failed (code=-1): Windows blocked ArtDaddy's own video helper on this PC (os error 4551), not the file: " +
        "do not retry, and do not ask for another copy of it.",
    ],
    ...Object.entries(BLOCKED).flatMap(([lang, words]): [string, string][] => [
      [
        `the app process started it for one command (${lang})`,
        `ffmpeg render failed (code=-1): could not start ffmpeg: ${words}`,
      ],
      [
        `the app process started it beside others (${lang})`,
        `native streaming render failed: producer 2 could not start: ${words}`,
      ],
      [
        `the app process started it for the sound (${lang})`,
        `native streaming render failed: continuous audio producer failed: could not start ffmpeg: ${words}`,
      ],
    ]),
    [
      "it was ended by the PC's code integrity before it printed a word",
      "native render failed: worker exited with exit code: 0xc0e90002",
    ],
    [
      "at a later step of an export drawn in steps",
      `ffmpeg render failed (code=-1): frame=  120 fps= 30 q=23.0\n[h264 @ 0000021] mmco: unref short failure\ncould not start ffmpeg: ${BLOCKED.de}`,
    ],
    [
      "and the page then found a clip's file gone too",
      `native streaming render failed: producer 2 could not start: ${BLOCKED.de}\n` +
        "media offline: clip v1c uses 'gone.mp4', which is not on disk (moved, deleted, or still in the cloud). " +
        "Relink it in the library.",
    ],
  ])("%s", (_how, text) => {
    expect(reasonOfError(text)).toBe("helper_blocked");
  });

  it("does not take another refusal, or another end of a program, for one", () => {
    for (const text of [
      `ffmpeg render failed (code=-1): could not start ffmpeg: ${refused(WINDOWS.refusedDe)}`,
      "native render failed: worker exited with exit code: 0xc0000005",
      "native render failed: worker exited with exit code: 0xc0000135",
      "Error opening input file D:/clips/Smart App Control explained.mp4.",
    ])
      expect(reasonOfError(text), text).not.toBe("helper_blocked");
  });
});

// The rest of what the app says of a failure in its own words, each of which read as "Something went wrong while exporting." or as
// a video that could not be finished.
describe("what the app itself found wrong", () => {
  it.each<[ExportReasonCode, string]>([
    [
      "too_many_clips",
      "this timeline has too many clips to render in one pass on this computer (412 inputs). Render a shorter section, or combine " +
        `clips first.\nnative streaming render failed: producer 2 could not start: ${WINDOWS.pagingDe}`,
    ],
    ["too_many_clips", "export dependency count exceeds admission budget"],
    ["too_many_clips", "export dependency count exceeds journal budget"],
    [
      "too_many_clips",
      "ffmpeg render failed (code=-1): render command exceeds the safe process command-line limit",
    ],
    [
      "too_many_clips",
      "too many simultaneous source inputs at project frame 120 for the safe render command/native reader budget",
    ],
    [
      "too_many_clips",
      "continuous audio mix exceeds the native command budget; active-source audio scheduling is required",
    ],
    [
      "picture_unreadable",
      "render aborted: 'x.heic' could not be decoded into a picture. It may be damaged or not fully downloaded; replace it, or " +
        "convert it to JPEG or PNG and import that.",
    ],
    [
      "picture_unreadable",
      "render aborted: 'logo.svg' could not be drawn into a picture. It may have been changed or damaged since it was imported; " +
        "replace it.",
    ],
    [
      "picture_unreadable",
      "render aborted: 'big.png' 20000x20000 is past the video renderer's decode limit (~268 megapixels)",
    ],
    ["source_changed", "copy source changed before execution"],
    ["source_changed", "export source changed; recovery refused"],
    ["source_changed", "export dependency changed during rendering"],
    ["source_changed", "copied artifact differs from the admitted library source"],
    ["size_limit", "export scratch budget exceeded before write"],
    ["size_limit", "native streaming render failed: export scratch budget already exceeded"],
    ["size_limit", "export workspace allocation budget exceeded by retained scratch"],
    [
      "size_limit",
      "ffmpeg render failed (code=-1): could not start ffmpeg: export workspace budget exceeded before write",
    ],
    [
      "size_limit",
      "ffmpeg render failed (code=-1): could not start ffmpeg: streaming partition count exceeds its native handle budget",
    ],
    ["size_limit", "could not start ffmpeg: export workspace already exceeds its temporary budget"],
    ["size_limit", "could not start ffmpeg: pending output exceeds its allocation budget"],
    [
      "size_limit",
      "could not start ffmpeg: export has no temporary capacity for its pending output",
    ],
    [
      "size_limit",
      "native streaming render failed: native output capacity exceeded: offset=0, bytes=1048576, cap=1024",
    ],
    // The finished file grew to the most the app lets one export write: ffmpeg ended for it (macOS and Linux), or was content (`-fs`).
    [
      "size_limit",
      "native render failed: worker exited with signal: 25 (SIGXFSZ)\nnative output write boundary refused completion: " +
        '{"cleaned":true,"limit":17999838842,"observed":17999838842,"producer_complete":false,"sink_error":null}',
    ],
    [
      "size_limit",
      "native render failed: native output write boundary refused completion: " +
        '{"cleaned":true,"limit":17999838842,"observed":17999838842,"producer_complete":true,"sink_error":null}',
    ],
    // The page's own check of the finished file (timeline/render.ts `validateRendered`): what it found, and that it could not look.
    [
      "verification_failed",
      "rendered video failed validation (ffprobe reported 1920x1080, 599 frames, 30 fps, 19.97s; expected 1920x1080, 600 frames " +
        "at 30 fps)",
    ],
    [
      "verification_failed",
      "rendered audio failed validation (ffprobe reported video=20s audio=NaNs audio_streams=0)",
    ],
    [
      "verification_failed",
      `rendered video could not be validated: spawn failed: ${WINDOWS.refusedDe}`,
    ],
  ])("files %s: %j", (code, text) => {
    expect(reasonOfError(text)).toBe(code);
  });

  // The words of a reason in a text that means something else: what the app says of its own records, and what a decoder warns of and
  // decodes on after.
  it.each<[ExportReasonCode, string]>([
    ["unknown", "private export infrastructure namespace changed; restart is required"],
    ["unknown", "native job has a malformed execution deadline"],
    ["unknown", "export intent was cancelled or superseded during verification"],
    ["render_failed", "render execution deadline overflow"],
    ["render_failed", `ffmpeg render failed (code=-1): ${H264_SLICES_WARNING}Conversion failed!`],
    [
      "render_failed",
      `native render failed: worker exited with exit code: 1; stderr: ${H264_SLICES_WARNING}Conversion failed!`,
    ],
  ])("does not take a word for the reason: %s, %j", (code, text) => {
    expect(reasonOfError(text)).toBe(code);
  });

  it("keeps the memory and the clock apart from the room an export may use", () => {
    expect(reasonOfError("render resident memory budget exceeded: sampled=2, limit=1")).toBe(
      "memory_limit",
    );
    expect(reasonOfError("export deadline exceeded after 28800 s")).toBe("time_limit");
    // Every failed run ends with the account of its file, which says nothing when the file did not get to its limit.
    expect(
      reasonOfError(
        "native render failed: worker exited with exit code: 1\nnative output write boundary refused completion: " +
          '{"cleaned":true,"limit":17999838842,"observed":41943040,"producer_complete":false,"sink_error":null}',
      ),
    ).toBe("render_failed");
  });
});

describe("reportedReason", () => {
  it("files every reason under one the server knows: its own when it has one", () => {
    for (const code of EXPORT_REASON_CODES) expect(reportedReason(code)).toBe(code);
    for (const code of FAILURE_REASONS) expect(EXPORT_REASON_CODES).toContain(reportedReason(code));
  });
});
