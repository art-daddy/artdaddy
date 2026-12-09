// Every read of its media an export waits on before it is handed to the app process (art-daddy/backlog#474, the review of fix 4, round 3): ffprobe
// or ffmpeg asked about a source (its streams, a still's first frame, a GIF's loop count, whether it has sound, what its picture decodes to, the
// lean paths' one-frame probe), a still's own bytes, a HEIF picture decoded, the brand's files found (fetched again when the install lost one)
// and its end card measured. ONE function waits on all of them,
// `readForExport`, and it takes the read's deadline and the export's Cancel as required arguments: a read that is still running when either
// fires is told to stop (the signal its command is given) and is not waited for, and what it gives after that is dropped, so no read can hold an
// export's start for ever or outlive its Cancel. Each caller keeps the answer it always had for a read that did not come (`stopped`: a source
// drawn as before, its sound assumed, an unknown loop count, today's decoder threads, an unbranded export with its warning, a picture refused by
// name). `runnerForExport` is the same function for a helper that takes a runner: every command it runs is read through it. Whose a
// command is, the export's or not, is not this door's to say (round 3 of #160's review): a look (inspect_timeline, inspect_color)
// and a working render read their sources through it too. The context that starts the read says it: an export's own context runs
// its commands through command.ts `exportRunner` (`exportOwned`), and a look's or a working render's never does.
//
// Its sibling `checkForExport` (round 4) waits on every other check of the filesystem an export waits on before it is handed over: whether a file
// or folder is there and what it is, alone or inside a resolution (a source's ref, a LUT's, a linked file's presence, the library's catalog that
// finds them, the project's title for the default name), the destination folder and the free name in it, and the project's job ledger. The
// export's Cancel is required and there is NO deadline: a slow network drive still answers. A Cancel ends the wait at once and the caller gets
// `ExportCancelled`, never a value, so a Cancel is never read as a missing file, a missing folder or a free name. The app's own restart waits on
// its new attempt the same way, and (round 5) so does the export on the project's gate for its snapshot and its request's check, on the read
// of the timeline for its snapshot, and on the library file it copies, resolved again in the queue's admission. Only an export's start uses it:
// a look that shares a resolution with the export (inspect_timeline, inspect_color) answers its own Stop and never sees `ExportCancelled`.
import { anySignal, untilAborted, type CommandResult, type CommandRunner } from "../tools/command";

/** How long a read of an export's preparation may take: one read, or a group of reads that share it (the lean paths' probes, the sources'
 *  pictures, their decoded frames). */
export const READ_DEADLINE_MS = 10_000;

/** How long a read that makes a file the export reads may take: a still the export cannot open directly (a HEIF photo, an SVG) made into its
 *  picture, or a brand file the install lost fetched again (brandRecovery.ts: up to four downloads of 3 s, each checked). Not a question about a
 *  file, so three times a read's. A file not made by then is one that could not be made: the photo is refused by name, and the export goes
 *  unbranded with its warning. */
export const MAKE_DEADLINE_MS = 3 * READ_DEADLINE_MS;

/** What ends a read: its deadline, and the export's Cancel. Both are required: `cancel` is undefined only where nothing can cancel an export's
 *  start (the Export menu's). */
export interface ReadStop {
  readonly deadline: AbortSignal;
  readonly cancel: AbortSignal | undefined;
}

/** A deadline `ms` from now, for one read or a group of reads; `done()` lets go of its timer once they are over. */
export function readDeadline(ms: number = READ_DEADLINE_MS): {
  signal: AbortSignal;
  done: () => void;
} {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  return { signal: controller.signal, done: () => clearTimeout(timer) };
}

/** Reads started inside `readForExport` (and checks inside `checkForExport`) that are still being started: how a test checks that every
 *  command an export's preparation runs went through it (render.probeDeadline.test.ts). */
let starting = 0;

/** Whether the command being started now is started by a read of `readForExport` (or a check of `checkForExport`): for the conformance
 *  test of the export's preparation. It says nothing about whose the command is (command.ts `startedForExport`). */
export function __startedByAnExportRead(): boolean {
  return starting > 0;
}

/** THE way an export's preparation waits on a read of its media. `read` is started with one signal, the deadline or the export's Cancel
 *  whichever fires first, which its command must be given (the runner stops the process with it); the read's value is given back, or `stopped`
 *  when the deadline passes or the export is cancelled before it comes: the read is not waited for, and what it gives after that is dropped.
 *  A read that fails before either fires fails as it always did. */
export async function readForExport<T>(
  stop: ReadStop,
  read: (signal: AbortSignal) => Promise<T>,
  stopped: T,
): Promise<T> {
  const either = anySignal([stop.deadline, stop.cancel]);
  const signal = either.signal ?? stop.deadline;
  try {
    if (signal.aborted) return stopped;
    let work: Promise<T>;
    starting++;
    try {
      work = read(signal);
    } finally {
      starting--;
    }
    const value = await untilAborted(work, signal);
    return signal.aborted ? stopped : (value as T);
  } finally {
    either.off();
  }
}

/** `readForExport` under a deadline of its own, `ms` from now: for a read that shares its deadline with no other. */
export async function readWithin<T>(
  ms: number,
  cancel: AbortSignal | undefined,
  read: (signal: AbortSignal) => Promise<T>,
  stopped: T,
): Promise<T> {
  const deadline = readDeadline(ms);
  try {
    return await readForExport({ deadline: deadline.signal, cancel }, read, stopped);
  } finally {
    deadline.done();
  }
}

/** What a command that was stopped before it finished leaves its caller: a probe that failed, which every caller already answers. */
export const STOPPED_COMMAND: Readonly<CommandResult> = Object.freeze({
  code: null,
  stdout: "",
  stderr: "stopped: its deadline passed or the export was cancelled",
});

/** `runner`, with every command it runs read through `readForExport` under `stop`: for a helper that takes a runner (probePath, sourceHasAudio,
 *  the still readers and decoders). A command's own signal still stops it too. */
export function runnerForExport(runner: CommandRunner, stop: ReadStop): CommandRunner {
  return {
    run: (program, args, signal, cwd, onStdout) =>
      readForExport(
        stop,
        (read) => {
          const both = anySignal([signal, read]);
          return runner.run(program, args, both.signal, cwd, onStdout).finally(both.off);
        },
        { ...STOPPED_COMMAND },
      ),
  };
}

/** What a wait of an export ends with when its Cancel fires first (see {@link checkForExport}): in place of the check's value, so a Cancel is
 *  never read as a missing file, a missing folder or a free name. Its words are the queue's for a request cancelled before it was admitted. */
export class ExportCancelled extends Error {
  constructor() {
    super("export cancelled before submission");
    this.name = "ExportCancelled";
  }
}

/** THE way an export waits, before it is handed over, on a check of the filesystem that is not a read of its media: whether a file or folder
 *  is there and what it is, alone or inside a resolution (a source's ref, a LUT's, a linked file's presence, the library's catalog that finds
 *  them, the project's title for the default name), the destination folder and the free name in it, the project's job ledger; the way the
 *  app's own restart waits on its new attempt; and the export's waits on the project's gate and on its snapshot's read of the timeline.
 *  `cancel` is the export's Cancel, required (undefined only where nothing can cancel the start, the Export menu's), and there is no
 *  deadline: a slow drive still answers. The check is started with the Cancel's signal and not waited for once
 *  it fires: the caller gets {@link ExportCancelled}, never a value, and what the check gives after that is dropped. A check whose Cancel had
 *  already fired is never started. A check that answers or fails first does as it always did. Only an export's start calls it. */
export async function checkForExport<T>(
  cancel: AbortSignal | undefined,
  check: (signal: AbortSignal | undefined) => Promise<T>,
): Promise<T> {
  if (cancel?.aborted) throw new ExportCancelled();
  let work: Promise<T>;
  starting++;
  try {
    work = check(cancel);
  } finally {
    starting--;
  }
  const value = await untilAborted(work, cancel);
  if (cancel?.aborted) throw new ExportCancelled();
  return value as T;
}
