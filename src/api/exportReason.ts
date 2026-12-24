// Why an export ended the way it did: the closed list of reasons, which of them the report files, and the
// rule that reads one off the text a failure arrives in. Its one import imports nothing, on purpose, for the
// same reason as exportVocabulary.ts: the report (exportEvents.ts) and the places that explain a failure to
// the person (the chat card, the assistant's export list) share ONE rule, and the report is replaced
// wholesale in tests that exercise the queue.
import {
  BLOCKED_OPENING,
  endedByCodeIntegrity,
  OS_ERROR,
  refusedByPolicy,
} from "../lib/appControl";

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

/** How the app process starts its own account of why a native render failed (src-tauri/src/jobs/stream.rs). It prints it
 *  last, after every worker's log, and it names the failure that happened first, with that worker's last lines. */
const NATIVE_CAUSE_MARKERS = [
  "native streaming render failed: ",
  "native render failed: ",
] as const;

/** Where the app process's own account of a failure starts in `text` (the last one, when the text holds several), or -1. */
export function causeAt(text: string): number {
  const all = String(text ?? "");
  return Math.max(...NATIVE_CAUSE_MARKERS.map((marker) => all.lastIndexOf(marker)));
}

/** The part of a failure's text that says why it failed: from the app process's own account on, or the whole text when it
 *  has none. What the workers printed before it includes what the app's own stop did to the others (a closed pipe, a cut
 *  stream), and the first of those in the text is not the first to happen (art-daddy/backlog#591). */
export function causeOf(text: string): string {
  const all = String(text ?? "");
  const at = causeAt(all);
  return at < 0 ? all : all.slice(at);
}

/** How much of a failure's text is read, so a runaway log cannot make the rule slow. */
const READ_CHARS = 32_768;

/** What the page puts in front of the system's words when the finished file cannot be put in its place, and when its folder
 *  cannot be used (timeline/exportQueue.ts). The app process hands over the system's words alone: they are in the PC's own
 *  language, and they do not say which file they are about. */
export const SAVE_FAILED = "the finished file could not be saved: ";
export const FOLDER_UNUSABLE = "the folder for the finished file could not be used: ";

/** Every way a failure about the place the finished file was going opens: those two, the page's for a folder it could not make
 *  (timeline/exportQueue.ts `FOLDER_REFUSAL`), and the app process's as it writes the file (src-tauri/src/jobs/stream/output). */
const ABOUT_THE_SAVE = [
  SAVE_FAILED,
  FOLDER_UNUSABLE,
  "could not make the folder ",
  "native output write failed: ",
  "native output flush failed: ",
] as const;

/** Windows' numbers for what its words say in the PC's own language, where the rule has only English words: a full drive; a file
 *  or a folder that is not there; one that may not be written (refused, write protected, not ready, open in another program,
 *  locked); and a paging file too small for the memory that was asked. */
const FULL_NUMBERS: readonly number[] = [39, 112];
const GONE_NUMBERS: readonly number[] = [2, 3];
const REFUSED_NUMBERS: readonly number[] = [5, 19, 21, 32, 33];
const PAGING_FILE_TOO_SMALL = 1455;

const DISK_FULL = /no space left|enospc|disk.*full|not enough space on the disk/;
const LEASED = /leased by an active export/;
const SOURCE_GONE =
  /no such file|(?:source|dependency).*(?:missing|unavailable)|enoent|\bis offline\b|\bmedia files? (?:are|is) offline\b|still (?:being )?generat(?:ing|ed)|failed to generate|is not in the library/;
const NOT_WRITABLE =
  /permission denied|access is denied|eacces|read.only|destination.*unavailable|destination is already reserved/;

/** The page's own finding, last in the text of a run that failed: a clip's file that is not on the disk now (timeline/render.ts
 *  `offlineInputs`). It looked after the failure, so this alone does not say why the run failed; and the line holds the file's name,
 *  which can be any words at all. */
const FOUND_GONE = /\bmedia offline: .*$/gm;
/** ffmpeg could not open an input, or could not read on in it, for any reason but damaged data. */
const INPUT_LOST = /\berror (?:opening input|during demuxing): (?!invalid data)/;
/** Nothing but the page's own opening of a run that failed. */
const SAID_NOTHING = /^\s*(?:ffmpeg render failed \(code=-?\d+\):?)?\s*$/;

/** One of the app's own programs could not be started, or steps that run at once could not be given what they share, with the words
 *  for it: the app process's (src-tauri/src/jobs.rs, jobs/parallel.rs, jobs/stream.rs) or the page's (tools/tauri.ts). An export
 *  drawn in steps can print several; the last is the one it ended on. */
const REFUSED_START =
  /(?:^|: )(?:could not start [^\s:]+|producer \d+ could not start|could not open the shared memory control of the steps|spawn failed): (.*)$/gm;

/** The system's error number in `words`, or NaN. */
const systemNumber = (words: string): number => Number(OS_ERROR.exec(words)?.[1]);

const firstLine = (words: string): string => words.split("\n", 1)[0];

/** What a failure about the place the finished file was going says of it, from its own line alone, or null when it says none of
 *  this: a full drive, a check of the finished file that failed, or, for any other number the system gave, a folder or a file
 *  that would not take it. */
function reasonOfSave(error: string): ExportReasonCode | null {
  const opening = ABOUT_THE_SAVE.find((words) => error.includes(words));
  if (opening === undefined) return null;
  const words = firstLine(error.slice(error.indexOf(opening)));
  const number = systemNumber(words);
  if (DISK_FULL.test(words) || FULL_NUMBERS.includes(number)) return "storage_full";
  if (!Number.isNaN(number) || LEASED.test(words)) return "storage_unavailable";
  return /artifact|verif|identity/.test(words) ? "verification_failed" : null;
}

/** Whether Windows would not let one of the app's own programs run: the page's account of it (tools/helperBlocked.ts), a start
 *  the app process was refused with an app control policy's number or words, or a program ended by its code integrity. */
function blockedByWindows(said: string, cause: string, refusedStart: string | undefined): boolean {
  const ended = /\bexit code: 0x([0-9a-f]{8})\b/i.exec(cause)?.[1];
  return (
    said.includes(BLOCKED_OPENING) ||
    (refusedStart !== undefined && refusedByPolicy(refusedStart)) ||
    (ended !== undefined && endedByCodeIntegrity(parseInt(ended, 16) | 0))
  );
}

/** The app's own words for the failures it names itself (timeline/render.ts, src-tauri/src/jobs.rs, jobs/workspace.rs and
 *  jobs/stream): too many clips for one command, a picture that could not be made ready, a file that changed under the export,
 *  and more room, or more files, than the app lets exports use. The budget for its own records (its "infrastructure") is not that
 *  one: nothing about the video makes it fit. */
const TOO_MANY_CLIPS =
  /too many clips to render in one pass|exceeds the safe process command-line limit|too many simultaneous source inputs|continuous audio mix exceeds the native command budget|export dependency count exceeds (?:admission|journal) budget/;
const PICTURE_UNREADABLE = /\brender aborted: '/;
const SOURCE_CHANGED =
  /\b(?:export|copy) source changed\b|\bexport dependency changed\b|\bcopied artifact differs from the admitted\b/;
const PAST_A_BUDGET =
  /(?:workspace|scratch|staging|staged text) (?:\w+ )?budget (?:already )?exceeded|exceeds its (?:native handle|temporary|allocation) budget|no temporary capacity for its pending output|native output capacity exceeded/;
/** The app process's account of a finished file it did not keep (src-tauri/src/jobs/stream.rs `FinalOutput::finish`): the most the
 *  app let it grow to, and how far it got. It is printed after every failed run, so only a file that got there says anything. */
const NOT_KEPT = /write boundary refused completion: \{[^{}]*?"limit":(\d+),"observed":(\d+)/;
const grewToItsLimit = (error: string): boolean => {
  const told = NOT_KEPT.exec(error);
  return told !== null && Number(told[2]) >= Number(told[1]);
};
/** The finished file did not pass its check: the app process's words for it, and the page's own (timeline/render.ts
 *  `validateRendered`), whether the check found something wrong or could not be made. */
const CHECK_FAILED =
  /artifact|verification|destination identity|frame.*count|duration.*mismatch|failed validation|could not be validated/;

/** The reason a failure's text points at, read from its cause ({@link causeOf}); what the page itself found wrong is read from the
 *  whole text, because it can stand in front of the app process's account. Only the first 32 KiB of each is read. The order is the
 *  order of confidence: a failure the app names itself, then the place the file was going, then the words and numbers of the system
 *  and of ffmpeg (a full disk is named before a render failed). A number is read from the cause's first line only: a later one can
 *  be about something else. A clip's file found gone after the failure is the reason only where the failure itself was about an
 *  input or a file that is not there, or said nothing. */
export function reasonOfError(text: string): ExportReasonCode {
  const all = String(text ?? "");
  const said = all.slice(0, READ_CHARS);
  const read = causeOf(all).slice(0, READ_CHARS);
  const cause = read.replace(FOUND_GONE, "");
  const foundGone = cause !== read;
  const refusedStart = [...cause.matchAll(REFUSED_START)].pop()?.[1];
  if (blockedByWindows(said, cause, refusedStart)) return "helper_blocked";
  if (TOO_MANY_CLIPS.test(said)) return "too_many_clips";
  if (PICTURE_UNREADABLE.test(said)) return "picture_unreadable";
  if (SOURCE_CHANGED.test(cause)) return "source_changed";

  const error = cause.toLowerCase();
  const aboutTheSave = reasonOfSave(error);
  if (aboutTheSave) return aboutTheSave;

  const line = refusedStart ?? firstLine(error);
  const number = systemNumber(line);
  if (DISK_FULL.test(error) || FULL_NUMBERS.includes(number)) return "storage_full";
  const gone = GONE_NUMBERS.includes(number) && !/no such process/.test(line);
  if (foundGone && (gone || INPUT_LOST.test(error) || SAID_NOTHING.test(error)))
    return "source_unavailable";
  // A start that was refused is about the program, never about a file or a folder of the person's.
  if (refusedStart === undefined) {
    if (SOURCE_GONE.test(error) || (gone && causeAt(all) < 0)) return "source_unavailable";
    const refused = REFUSED_NUMBERS.includes(number) && !/broken pipe/.test(line);
    if (NOT_WRITABLE.test(error) || LEASED.test(error) || refused) return "storage_unavailable";
  }
  if (
    /memory.*(?:budget|limit|exceeded|floor)/.test(error) ||
    MEMORY_REFUSED.test(error) ||
    number === PAGING_FILE_TOO_SMALL
  )
    return "memory_limit";
  if (PAST_A_BUDGET.test(error) || grewToItsLimit(error)) return "size_limit";
  if (/deadline|execution.*expired|timed out|\bstalled\b/.test(error)) return "time_limit";
  if (CHECK_FAILED.test(error)) return "verification_failed";
  if (/interrupted|restart|crash/.test(error)) return "interrupted";
  if (/ffmpeg|encoder|render/.test(error)) return "render_failed";
  return "unknown";
}
