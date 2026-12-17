// Why an export ended the way it did, as the report files it: a closed list of reasons, and the rule that
// reads one off the text a failure arrives in. No imports on purpose, for the same reason as
// exportVocabulary.ts: the report (exportEvents.ts) and the places that explain a failure to the person
// (the chat card, the assistant's export list) share ONE rule, and the report is replaced wholesale in
// tests that exercise the queue.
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
export type ExportReasonCode = (typeof EXPORT_REASON_CODES)[number];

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

/** The reason a failure's text points at, read from its cause ({@link causeOf}). Only the first 32 KiB is read, so a runaway
 *  log cannot make the rule slow; the order is the order of confidence (a full disk is named before a render failed). */
export function reasonOfError(text: string): ExportReasonCode {
  const error = causeOf(String(text ?? ""))
    .slice(0, 32_768)
    .toLowerCase();
  if (/no space left|enospc|disk.*full/.test(error)) return "storage_full";
  if (
    /no such file|source.*(?:missing|unavailable)|enoent|\bis offline\b|\bmedia files? (?:are|is) offline\b|still (?:being )?generat(?:ing|ed)|failed to generate|is not in the library/.test(
      error,
    )
  )
    return "source_unavailable";
  if (/permission denied|access is denied|eacces|read.only|destination.*unavailable/.test(error))
    return "storage_unavailable";
  if (/memory.*(?:budget|limit|exceeded|floor)/.test(error) || MEMORY_REFUSED.test(error))
    return "memory_limit";
  if (/deadline|execution.*expired|timed out|\bstalled\b/.test(error)) return "time_limit";
  if (/artifact|verification|frame.*count|duration.*mismatch/.test(error))
    return "verification_failed";
  if (/interrupted|restart|crash/.test(error)) return "interrupted";
  if (/ffmpeg|encoder|render/.test(error)) return "render_failed";
  return "unknown";
}
