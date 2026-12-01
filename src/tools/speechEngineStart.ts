// Whether the speech engine could START on this PC at all, read from how a launch of it ended, and how often the app
// still starts it once it could not (art-daddy/backlog#274).
//
// Windows' code integrity (Smart App Control, or another app control policy) refused the engine on people's PCs in
// two ways: the start itself was refused ("An Application Control policy has blocked this file", os error 4551), or
// the engine started and Windows ended it with 0xC0E90002 before it printed a word. Neither was one of the three
// codes the app knew, so each was taken for a failure of the file: three tries per file, a report per try, and no
// word of the block. What decides it now is a rule, not a list of codes.
//
// No imports: the test setup resets the session's count between cases without loading anything else.

/** What a launch of the engine ended as, as far as these rules read it. */
export interface EngineExit {
  code: number | null;
  stdout?: string;
  stderr: string;
}

/** A Windows NTSTATUS error, 0xC0000000 to 0xC0FFFFFF, as the signed number a process reports. */
const NTSTATUS_ERROR_FIRST = 0xc0000000 - 2 ** 32;
const NTSTATUS_ERROR_LAST = 0xc0ffffff - 2 ** 32;

/** Windows' system integrity statuses, 0xC0E90000 to 0xC0E9FFFF (0xC0E90002 is
 *  STATUS_SYSTEM_INTEGRITY_POLICY_VIOLATION): its code integrity would not load the program or a file it loads. */
const SYSTEM_INTEGRITY_FIRST = 0xc0e90000 - 2 ** 32;
const SYSTEM_INTEGRITY_LAST = 0xc0e9ffff - 2 ** 32;

/** The app's own words when it could not create the process at all: the job supervisor's (jobs.rs) and the page's
 *  when it could not hand the job over (runAsJob), "could not start <program>: <the system's reason>". They are all
 *  such a launch says, so they are read only at the very start of its stderr, never inside a line the engine wrote. */
const REFUSED_START = /^could not start [^\s:]+: /;
/** The dynamic loader's own refusal on Linux, as glibc prints it before any of the program's code runs:
 *  "<program>: error while loading shared libraries: <library>: <reason>". Read only as the loader writes it: the
 *  first ": " of the stderr opens it. Every line the engine writes opens with its own name and ": " before any path it
 *  echoes, so a path holding these words is never taken for the loader's (art-daddy/backlog#274, review). */
const LOADER_REFUSAL = /^(?:(?!: )[^\n])*: error while loading shared libraries: /;
/** What a shell or the loader exits with when it could not run a program: 126, not executable; 127, not found or a
 *  library it needs is missing. */
const SHELL_COULD_NOT_RUN: ReadonlySet<number> = new Set([126, 127]);

const isWindowsError = (code: number | null): code is number =>
  code !== null && code >= NTSTATUS_ERROR_FIRST && code <= NTSTATUS_ERROR_LAST;

/** Statuses only Windows' loader ends a process with, before a line of its code runs: a DLL it needs is missing
 *  (0xC0000135), lacks an entry point (0xC0000139) or is built for another machine (0xC000007B). One PC without the
 *  runtime whisper-cli imports made 56 of these in a session, identical and empty. Examples of the rule below (a
 *  Windows error status with nothing printed); turning the GPU off never helps with them (speechBackend.ts). */
export const WINDOWS_LOAD_FAILURES: ReadonlySet<number> = new Set([
  -1073741515, // 0xC0000135 STATUS_DLL_NOT_FOUND
  -1073741511, // 0xC0000139 STATUS_ENTRYPOINT_NOT_FOUND
  -1073741701, // 0xC000007B STATUS_INVALID_IMAGE_FORMAT
]);

/** The speech engine could not START: none of its own code ran, so no file can be the cause and trying the file
 *  again cannot help. Only a launch that failed, and only when the engine itself said nothing:
 *  - the process was never created: the app's own words above (an app control policy refused it, the file is gone);
 *  - the loader could not run it: its own line above;
 *  - it ended before it printed anything at all, with a shell's or the loader's exit (126, 127) or a Windows error
 *    status (a DLL that is missing, 0xC0000135; one a policy refused, 0xC0E90002).
 *  A launch that ended well, or in which the engine printed anything, got as far as its own code: it never counts, and
 *  its failure stays the file's. The engine prints to stderr before it reads any audio. */
export function engineCouldNotStart(run: EngineExit): boolean {
  if (run.code === 0 || (run.stdout ?? "").trim() !== "") return false;
  if (REFUSED_START.test(run.stderr) || LOADER_REFUSAL.test(run.stderr)) return true;
  if (run.stderr.trim() !== "") return false;
  return (run.code !== null && SHELL_COULD_NOT_RUN.has(run.code)) || isWindowsError(run.code);
}

/** The system's error number in a refused start ("... (os error 4551)"): read by number, because the words are in
 *  the PC's own language. */
const OS_ERROR = /\(os error (\d+)\)/;
/** The same refusals in English, for a start whose words carry no number. */
const POLICY_WORDS =
  /application control|smart app control|integrity policy|blocked by group policy/i;

/** The engine could not start because Windows would not let it: its code integrity, Smart App Control or another
 *  app control policy refused the program or a file it loads. A refused start names it by its Win32 error: 4550 to
 *  4599 are the system integrity errors (4551 is "An Application Control policy has blocked this file"), 1260 is a
 *  program blocked by group policy. What the person can do about it is not what they can do about a broken install,
 *  so it is told apart. */
export function engineBlockedByWindows(run: EngineExit): boolean {
  if (!engineCouldNotStart(run)) return false;
  if (run.code !== null && run.code >= SYSTEM_INTEGRITY_FIRST && run.code <= SYSTEM_INTEGRITY_LAST)
    return true;
  // Only the app's own words for a start the system refused say why; the loader's line never names a Windows policy.
  if (!REFUSED_START.test(run.stderr)) return false;
  const os = Number(OS_ERROR.exec(run.stderr)?.[1]);
  return (os >= 4550 && os <= 4599) || os === 1260 || POLICY_WORDS.test(run.stderr);
}

/** How a launch that could not start ended, in a few words that carry no path and no file name: what the app shows
 *  and reports. */
export function howEngineEnded(run: EngineExit): string {
  if (REFUSED_START.test(run.stderr)) {
    const os = OS_ERROR.exec(run.stderr)?.[1];
    return os ? `start refused, os error ${os}` : "start refused";
  }
  if (isWindowsError(run.code)) return `exit 0x${(run.code + 2 ** 32).toString(16).toUpperCase()}`;
  return `exit ${run.code}`;
}

/** How many starts in a row the engine may be refused in one session before the app stops starting it. Each one
 *  costs a launch and the audio read for it, and says what the first one said. */
export const ENGINE_REFUSALS_MAX = 3;
let refusedInARow = 0;
let lastRefusal: EngineExit | null = null;
/** The refusals reported since the session began or the person last asked again: each kind is reported once. */
const reported = new Set<string>();

/** The app_error line for a refused start, in a category of its own: `speech_engine_blocked` when Windows would not
 *  let the engine run, `speech_engine_not_started` for any other start it could not make. Only how it ended goes
 *  in it (an exit status, an os error number). */
export function refusalReport(run: EngineExit): string {
  const kind = engineBlockedByWindows(run) ? "speech_engine_blocked" : "speech_engine_not_started";
  return `${kind}: ${howEngineEnded(run)}`;
}

/** Record how a launch of the engine ended: a start it was refused counts, and a start it made (a launch that ended
 *  well, or one in which the engine printed anything) clears the count. Returns the line to report when it was
 *  refused in a way not reported since the session began or the person last asked again, else null. */
export function noteEngineLaunch(run: EngineExit): string | null {
  if (!engineCouldNotStart(run)) {
    refusedInARow = 0;
    lastRefusal = null;
    return null;
  }
  refusedInARow += 1;
  lastRefusal = { code: run.code, stdout: "", stderr: run.stderr };
  const line = refusalReport(run);
  if (reported.has(line)) return null;
  reported.add(line);
  return line;
}

/** The refusal to answer with instead of starting the engine, once it was refused {@link ENGINE_REFUSALS_MAX} times
 *  in a row this session; null while it may be started. The same for whoever asks (the background, a look,
 *  captions, get_transcript) and on every project: it is the PC's. */
export function engineRefusedNow(): EngineExit | null {
  return refusedInARow >= ENGINE_REFUSALS_MAX ? lastRefusal : null;
}

/** The person asked for transcription again (Retry on the status bar): the engine may be started again, and what it
 *  says is reported again. */
export function allowEngineStarts(): void {
  refusedInARow = 0;
  lastRefusal = null;
  reported.clear();
}
