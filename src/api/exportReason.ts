// Why an export ended the way it did: the closed list of reasons, which of them the report files, and the
// rule that reads one off the text a failure arrives in. Its imports, and theirs, import nothing but a list
// of file endings, on purpose, for the same reason as exportVocabulary.ts: the report (exportEvents.ts) and
// the places that explain a failure to the person (the chat card, the assistant's export list) share ONE
// rule, and the report is replaced wholesale in tests that exercise the queue.
import {
  BLOCKED_OPENING,
  endedByCodeIntegrity,
  OS_ERROR,
  refusedByPolicy,
} from "../lib/appControl";
import { withoutFinding, withoutNames } from "./failureNames";

/** The reasons the report files. The server refuses a whole report whose reason it does not know, and its own
 *  test reads this list: a reason is added here only once the server knows it. */
export const EXPORT_REASON_CODES = [
  "none",
  "source_unavailable",
  "storage_unavailable",
  "storage_full",
  "memory_limit",
  "time_limit",
  "verification_failed",
  "render_failed",
  "interrupted",
  "cancelled",
  "declined",
  "unknown",
] as const;
export type ReportedReasonCode = (typeof EXPORT_REASON_CODES)[number];

/** Every reason the app gives the person and the assistant: the report's, and the ones only the app knows. */
export const FAILURE_REASONS = [
  ...EXPORT_REASON_CODES,
  "helper_blocked",
  "too_many_clips",
  "picture_unreadable",
  "source_changed",
  "size_limit",
  "not_at_destination",
  "destination_unread",
] as const;
export type ExportReasonCode = (typeof FAILURE_REASONS)[number];

type AppOnlyReason = Exclude<ExportReasonCode, ReportedReasonCode>;

/** What the report files a reason only the app knows as. */
const FILED_AS: Readonly<Record<AppOnlyReason, ReportedReasonCode>> = {
  helper_blocked: "render_failed",
  too_many_clips: "render_failed",
  picture_unreadable: "render_failed",
  source_changed: "render_failed",
  size_limit: "render_failed",
  not_at_destination: "storage_unavailable",
  destination_unread: "storage_unavailable",
};

/** The reason as the report files it: always one the server knows. */
export function reportedReason(code: ExportReasonCode): ReportedReasonCode {
  return code in FILED_AS ? FILED_AS[code as AppOnlyReason] : (code as ReportedReasonCode);
}

/** The ways ffmpeg and its encoders say that a request for memory was refused, and the ways the app process says the system
 *  ended a worker for lack of memory (lower case; read from the failure's text, never from a process's own words about a limit
 *  it enforces). One list, because the report's reason and the limit that fired are read from the same words
 *  (timeline/nativeDiagnostics.ts uses it too). x264's own line, from an 8K export run inside a memory wall, is
 *  `malloc of size N failed`. The system's own ends are told as the app process tells how a worker ended
 *  (src-tauri/src/jobs/stream.rs, `worker exited with ...`): Windows ends a process it could not give memory with
 *  STATUS_NO_MEMORY (0xC0000017), and Linux's out-of-memory killer and macOS's memory kill end one with SIGKILL, which the
 *  app gives a worker only when it stops one itself, and then says so ("worker stopped by the app"). */
export const MEMORY_REFUSED =
  /cannot allocate memory|out of memory|not enough memory|\bmalloc of size \d+ failed|failed to allocate|could not allocate|\benomem\b|\bexit code: 0xc0000017\b|\bworker exited with signal: 9 \(sigkill\)/;

/** How much of a failure's text is read, so a runaway log cannot make the rule slow. */
const READ_CHARS = 32_768;
/** That much of it, with the sign of a cut where it was cut short: a name can stand there (failureNames.ts). */
const read = (text: string): string =>
  text.length <= READ_CHARS ? text : `${text.slice(0, READ_CHARS)}...`;

/** How the app process starts its own account of why a native render failed (src-tauri/src/jobs/stream.rs): on a line of its own, or
 *  behind the page's opening of a run that failed. It prints it last, after every worker's log, and it names the failure that
 *  happened first, with that worker's last lines. */
const OWN_ACCOUNT =
  /^((?:Error: )?(?:ffmpeg render failed \(code=-?\d+\): )?)native (?:streaming )?render failed: /gm;
/** The line that says where a long text was cut in its middle, right before the line that goes on behind the cut. */
const CUT_BEFORE = /…\[\d+ (?:chars|bytes) elided\]…\r?\n$/;

/** Where the app process's own account of a failure starts in `text` (the last one, when the text holds several), or -1. A file can
 *  carry the same words as its name, so an account is one only where they are still there once the line's names are out. */
export function causeAt(text: string): number {
  const all = String(text ?? "");
  for (const found of [...all.matchAll(OWN_ACCOUNT)].reverse()) {
    const cut = CUT_BEFORE.exec(all.slice(Math.max(0, found.index - 64), found.index))?.[0] ?? "";
    const line = read(all.slice(found.index).split(/[\r\n]/, 1)[0]);
    if (withoutNames(cut + line).startsWith(cut + found[0])) return found.index + found[1].length;
  }
  return -1;
}

/** The part of a failure's text that says why it failed: from the app process's own account on, or the whole text when it
 *  has none. What the workers printed before it includes what the app's own stop did to the others (a closed pipe, a cut
 *  stream), and the first of those in the text is not the first to happen (art-daddy/backlog#591). */
export function causeOf(text: string): string {
  const all = String(text ?? "");
  const at = causeAt(all);
  return at < 0 ? all : all.slice(at);
}

/** What the app was doing with a file of the person's when it failed, in the words that open such a failure (lower case), and the
 *  reason each one means. The app process says the step itself (src-tauri/src/jobs.rs `step_failed`), because the system's words are
 *  in the PC's own language and do not say which file they are about; then the page's words for a folder it could not make
 *  (timeline/exportQueue.ts `FOLDER_REFUSAL`), and the app process's as it writes the finished file (src-tauri/src/jobs/stream/output).
 *  The third and the fourth are what it finds at the destination when it cannot say the file was put there: nothing of the export's, or
 *  no answer. Neither is a file that was not saved, and neither is one that was. */
export const FAILED_STEPS: Readonly<Record<string, ExportReasonCode>> = {
  "the folder for the finished file could not be used": "storage_unavailable",
  "the destination file could not be opened": "storage_unavailable",
  "the finished file could not be saved": "storage_unavailable",
  "the finished file is not at its destination": "not_at_destination",
  "the destination could not be read": "destination_unread",
  "a source file could not be read": "source_unavailable",
  "the finished file could not be checked": "verification_failed",
  "the export's own files could not be written": "unknown",
  "could not make the folder ": "storage_unavailable",
  "native output write failed": "storage_unavailable",
  "native output flush failed": "storage_unavailable",
};
const STEP = new RegExp(`(?:^|: |")(${Object.keys(FAILED_STEPS).join("|")})`, "m");

/** The system that refused something, and its error number, as the app process names them wherever it hands on the system's words
 *  (src-tauri/src/jobs.rs `system_error`): `a source file could not be read [windows 32]: ...`. */
const TAG = /\[(windows|linux|macos) (\d+)\]/;

/** The numbers each system gives for a drive with no room left (or no room left for this person or this share), and for memory it
 *  could not give. A number means nothing without its system: 112 is a full drive on Windows and a host that is down on Linux.
 *  `unix` is either of the other two, where nothing says which: the numbers they share. */
type System = "windows" | "linux" | "macos" | "unix";
const NO_ROOM: Readonly<Record<System, readonly number[]>> = {
  windows: [39, 112, 1295],
  linux: [28, 122],
  macos: [28, 69],
  unix: [28],
};
const NO_MEMORY: Readonly<Record<System, readonly number[]>> = {
  windows: [8, 14, 1455],
  linux: [12],
  macos: [12],
  unix: [12],
};
/** The last number of Linux (macOS ends at 106): one past it is Windows'. */
const LAST_OF_THE_OTHERS = 133;
/** What is left of a path once the names are out of it (failureNames.ts): its root, which no other system writes that way, before
 *  the label that stands for its name. */
const WINDOWS_ROOT = /(?:^|[\s'"(=,[])(?:[a-z]\\*:[\\/]|\\\\)/;
const UNIX_ROOT = /(?:^|[\s'"(=,[])\/(?=$|[:"'\s[])/;

const DISK_FULL = /no space left|enospc|\bdisk (?:is )?full\b|not enough space on the disk/;
const LEASED = /leased by an active export/;
const SOURCE_GONE =
  /no such file|(?:source|dependency).*(?:missing|unavailable)|enoent|\bis offline\b|\bmedia files? (?:are|is) offline\b|still (?:being )?generat(?:ing|ed)|failed to generate|is not in the library/;
const NOT_WRITABLE =
  /permission denied|access is denied|eacces|read.only|destination.*unavailable|destination is already reserved/;

/** ffmpeg could not open an input, or could not read on in it, for any reason but damaged data; it was not allowed to open one; and
 *  it could not open the file it writes, because the folder is not there. */
const INPUT_LOST = /\berror (?:opening input|during demuxing): (?!invalid data)/;
const INPUT_REFUSED = /\berror opening input(?: files)?: permission denied/;
const OUTPUT_FOLDER_GONE = /\berror opening output\b[^\n]*: no such file/;
/** Nothing but the page's own opening of a run that failed. */
const SAID_NOTHING = /^\s*(?:ffmpeg render failed \(code=-?\d+\):?)?\s*$/;

/** One of the app's own programs could not be started, or steps that run at once could not be given what they share, with the words
 *  for it: the app process's (src-tauri/src/jobs.rs, jobs/parallel.rs, jobs/stream.rs) or the page's (tools/tauri.ts). An export
 *  drawn in steps can print several; the last is the one it ended on. */
const REFUSED_START =
  /(?:^|: )(?:could not start [^\s:]+|producer \d+ could not start|could not open the shared memory control of the steps|spawn failed): (.*)$/gm;

const firstLine = (words: string): string => words.split("\n", 1)[0];

/** Whose error `number` is where the app process does not name the system (the page's own file system gives the number alone): told by
 *  the number itself, or by the path beside it. Null where nothing says it: then the number means nothing. */
function systemOf(number: number, line: string): System | null {
  if (number > LAST_OF_THE_OTHERS || WINDOWS_ROOT.test(line)) return "windows";
  return UNIX_ROOT.test(line) ? "unix" : null;
}

/** What the system's error number says of the failure `line` tells: no room, no memory, or nothing. */
function toldByNumber(line: string): "storage_full" | "memory_limit" | null {
  const tag = TAG.exec(line);
  const number = Number(tag?.[2] ?? OS_ERROR.exec(line)?.[1]);
  const system = tag ? (tag[1] as System) : systemOf(number, line);
  if (system === null) return null;
  if (NO_ROOM[system].includes(number)) return "storage_full";
  return NO_MEMORY[system].includes(number) ? "memory_limit" : null;
}

/** Whether Windows would not let one of the app's own programs run: the page's account of it (tools/helperBlocked.ts), a start
 *  the app process was refused with an app control policy's number or words, or a program ended by its code integrity. */
function blockedByWindows(said: string, error: string, refusedStart: string | undefined): boolean {
  const ended = /\bexit code: 0x([0-9a-f]{8})\b/.exec(error)?.[1];
  return (
    said.includes(BLOCKED_OPENING) ||
    (refusedStart !== undefined && refusedByPolicy(refusedStart)) ||
    (ended !== undefined && endedByCodeIntegrity(parseInt(ended, 16) | 0))
  );
}

/** The app's own words for the failures it names itself (timeline/render.ts, src-tauri/src/jobs.rs, jobs/workspace.rs and
 *  jobs/stream): too many clips for one command, a picture that could not be made ready (told before any program ran, so it opens
 *  the text), a file that changed under the export, and more room, or more files, than the app lets exports use. The budget for its
 *  own records (its "infrastructure") is not that one: nothing about the video makes it fit. */
const TOO_MANY_CLIPS =
  /this timeline has too many clips to render in one pass|exceeds the safe process command-line limit|too many simultaneous source inputs|continuous audio mix exceeds the native command budget|export dependency count exceeds (?:admission|journal) budget/;
const PICTURE_UNREADABLE = /^\s*(?:ffmpeg render failed \(code=-?\d+\): )?render aborted: '/;
const SOURCE_CHANGED =
  /\b(?:export|copy) source changed\b|\bexport dependency changed\b|\bcopied artifact differs from the admitted\b|\ba source file could not be read: export artifact changed\b/;
const PAST_A_BUDGET =
  /(?:workspace|scratch|staging|staged text) (?:\w+ )?budget (?:already )?exceeded|exceeds its (?:native handle|temporary|allocation) budget|no temporary capacity for its pending output|native output capacity exceeded/;
/** The app process's account of a finished file it did not keep (src-tauri/src/jobs/stream.rs `FinalOutput::finish`): the most the
 *  app let it grow to, and how far it got. It is printed after every failed run, so only a file that got there says anything. */
const NOT_KEPT = /write boundary refused completion: \{[^{}]*?"limit":(\d+),"observed":(\d+)/;
const grewToItsLimit = (error: string): boolean => {
  const told = NOT_KEPT.exec(error);
  return told !== null && Number(told[2]) >= Number(told[1]);
};
/** The page's own check of the finished file failed (timeline/render.ts `validateRendered`), whether it found something wrong or
 *  could not be made: whatever ffprobe says in it is about the finished file, never about a clip or a folder. */
const CHECKING = /\brendered (?:video|audio) (?:failed validation|could not be validated)\b/;
/** The finished file did not pass its check: that one, and the app process's words for its own. A decoder that warns of "artifacts" and
 *  decodes on says nothing of it. */
const CHECK_FAILED =
  /\bartifact\b|\bverification failed\b|\b(?:failed|after) verification\b|destination identity|frame.*count|duration.*mismatch|failed validation|could not be validated/;
/** A time limit that passed, and an app that closed under an export. The app process has a deadline and a restart in what it says of its
 *  own records too, which is neither. */
const OUT_OF_TIME =
  /\bdeadline (?:passed|expired|exceeded)\b|execution.*expired|timed out|\bstalled\b/;
const APP_CLOSED = /\binterrupted\b|\bapp (?:was )?restarted\b|\bcrash/;

/** The reason a failure's text points at: what failed, and the system's own number for why, never a word that stands in a file's name
 *  (the names are cut out first, and the page's finding of a clip's file gone, which it looked for only after the failure). It is
 *  read from the failure's cause ({@link causeOf}); what the page itself found wrong is read from the whole text, because it can stand
 *  in front of the app process's account. Only the first 32 KiB of each is read. The order is the order of confidence: a failure the
 *  app names itself; a drive with no room and memory the system could not give, whatever was being done; the step that failed, where
 *  the text says it; then the words of the system and of ffmpeg. A number is read from the failure's own line only: a later one can be
 *  about something else. The clip found gone is the reason only where ffmpeg lost an input, or said nothing. */
export function reasonOfError(text: string): ExportReasonCode {
  const all = String(text ?? "");
  const told = withoutFinding(all);
  const foundGone = told !== all;
  const said = withoutNames(read(told));
  const error = withoutNames(read(causeOf(told))).toLowerCase();
  const refusedStart = [...error.matchAll(REFUSED_START)].pop()?.[1];
  if (blockedByWindows(said, error, refusedStart)) return "helper_blocked";
  if (TOO_MANY_CLIPS.test(said)) return "too_many_clips";
  if (PICTURE_UNREADABLE.test(said)) return "picture_unreadable";
  if (SOURCE_CHANGED.test(error)) return "source_changed";

  const failure = refusedStart ?? error;
  const step = STEP.exec(failure);
  const number = toldByNumber(firstLine(failure.slice(step?.index ?? 0)));
  if (DISK_FULL.test(error) || number === "storage_full") return "storage_full";
  if (
    /memory.*(?:budget|limit|exceeded|floor)/.test(error) ||
    MEMORY_REFUSED.test(error) ||
    number === "memory_limit"
  )
    return "memory_limit";
  if (step) return FAILED_STEPS[step[1]];

  // A start that was refused is about the program, and a check is about the finished file: neither is about a clip or a folder.
  if (refusedStart === undefined && !CHECKING.test(error)) {
    if (OUTPUT_FOLDER_GONE.test(error)) return "storage_unavailable";
    const inputGone = foundGone && (INPUT_LOST.test(error) || SAID_NOTHING.test(error));
    if (inputGone || SOURCE_GONE.test(error) || INPUT_REFUSED.test(error))
      return "source_unavailable";
    if (NOT_WRITABLE.test(error) || LEASED.test(error)) return "storage_unavailable";
  }
  if (PAST_A_BUDGET.test(error) || grewToItsLimit(error)) return "size_limit";
  if (OUT_OF_TIME.test(error)) return "time_limit";
  if (CHECK_FAILED.test(error)) return "verification_failed";
  if (APP_CLOSED.test(error)) return "interrupted";
  if (/ffmpeg|encoder|render/.test(error)) return "render_failed";
  return "unknown";
}
