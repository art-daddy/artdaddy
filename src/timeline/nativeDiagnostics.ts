// What the app process prints at the end of every export run, read back for the report.
//
// The native side ends each run, success or failure, with a few diagnostic lines (src-tauri/src/jobs/
// stream.rs): the resident-memory peak, the temporary-space peak, and on Windows the commit peak. They
// feed the export-time estimate and the plan's memory history, and say how much memory an export really
// used. Since 16 Dec 2026 no export runs under a memory limit of the app's own: the resident line has no
// limit and the commit limit is 0 (none); the parser still reads a limit when a line names one.
// An export's run also says how each of its workers ended, and whether it ran a graphics chip's
// encoder: the one rule for a failure the graphics chip can cause reads it (exportQueue.ts
// `chipFailureOf`), because a crash prints nothing.
//
// The formats are the Rust formats, word for word:
//   native render resident: {"sampled_peak":N,"workers_at_peak":[...]}
//   native render temporary: {"accounted_peak_payload_bytes":N}
//   native render budget: configured_commit=N, reported_peak=N; peak is accounting, not ...
//   native render encoder: {"chip":true,"ended":"faulted","final":true,"status":"signal 11"}
//   native render failed: <why>
import type { ExportLimit } from "../api/exportVocabulary";
import { MEMORY_REFUSED, causeOf, reasonOfError } from "../api/exportReason";
import { withoutNames } from "../api/failureNames";

/** How an export's worker ended, as the app process that owns it saw it (stream.rs `EncoderEnd`): `faulted` a crash of its own,
 *  `failed` an error before anything else was stopped (or the app process ended it after the run was stopped for its own end),
 *  `stopped` the app process stopped it for something else first (a Cancel, a limit, a part that failed), `killed` a signal the
 *  app process did not send, `early` a clean exit before all of its input, `unknown` its end could not be read, or it never
 *  started (stream.rs `not_started_account`). */
export const ENCODER_ENDS = [
  "completed",
  "faulted",
  "failed",
  "killed",
  "stopped",
  "early",
  "unknown",
] as const;
export type EncoderEnd = (typeof ENCODER_ENDS)[number];

export interface NativeRunFacts {
  residentPeakBytes?: number;
  residentLimitBytes?: number;
  commitLimitBytes?: number;
  commitPeakBytes?: number;
  temporaryPeakBytes?: number;
  /** The app process's own word on the worker of the step the run ended on: whether it wrote the export's file (`final`), whether
   *  it ran a graphics chip's encoder (`chip`: the final encode of an export on a chip, or a segment of one) and how it ended. The
   *  app process prints it once that worker has gone, so a worker's own words never come after it; and a failed export's output
   *  ends with the failed step's own, told again when a step beside it spoke after it, or with one that says the step's worker
   *  never started (jobs.rs `end_with_own_words`). One that cannot be read leaves this out. The rule for a failure of the chip
   *  reads it from the evidence of the failed step alone (jobs.rs `JobView::failed_step_stderr`, exportQueue.ts `chipFailureOf`). */
  encoder?: { readonly final: boolean; readonly chip: boolean; readonly ended: EncoderEnd };
}

const MIB = 1024 * 1024;
/** Memory is reported in steps of this many MiB: a band, not a fingerprint. */
const MIB_STEP = 128;

const whole = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;

function jsonAfter(line: string, marker: string): Record<string, unknown> | null {
  const at = line.indexOf(marker);
  if (at < 0) return null;
  try {
    const parsed: unknown = JSON.parse(line.slice(at + marker.length));
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** The facts in a run's stderr. The last of each line wins (a retried or sequenced run prints several);
 *  a line that is missing or malformed leaves its facts out rather than guessing them. */
export function parseNativeDiagnostics(stderr: string): NativeRunFacts {
  const facts: NativeRunFacts = {};
  for (const line of stderr.split(/\r?\n/)) {
    if (line.includes("native render resident: ")) {
      const parsed = jsonAfter(line, "native render resident: ");
      const peak = whole(parsed?.sampled_peak);
      const limit = whole(parsed?.limit);
      if (peak !== undefined && peak > 0) facts.residentPeakBytes = peak;
      if (limit !== undefined && limit > 0) facts.residentLimitBytes = limit;
    } else if (line.includes("native render temporary: ")) {
      const peak = whole(
        jsonAfter(line, "native render temporary: ")?.accounted_peak_payload_bytes,
      );
      if (peak !== undefined) facts.temporaryPeakBytes = peak;
    } else if (line.includes("native render budget: ")) {
      const found = /configured_commit=(\d+), reported_peak=(\d+)/.exec(line);
      if (found) {
        const limit = whole(Number(found[1]));
        const peak = whole(Number(found[2]));
        if (limit !== undefined && limit > 0) facts.commitLimitBytes = limit;
        if (peak !== undefined && peak > 0) facts.commitPeakBytes = peak;
      }
    } else if (line.includes("native render encoder: ")) {
      // The last one is the app process's own: a line that cannot be read takes back what an earlier one said.
      const parsed = jsonAfter(line, "native render encoder: ");
      const ended = (ENCODER_ENDS as readonly unknown[]).includes(parsed?.ended)
        ? (parsed?.ended as EncoderEnd)
        : null;
      if (ended !== null && typeof parsed?.final === "boolean" && typeof parsed?.chip === "boolean")
        facts.encoder = { final: parsed.final, chip: parsed.chip, ended };
      else delete facts.encoder;
    }
  }
  return facts;
}

/** Bytes as MiB in steps of {@link MIB_STEP}, or undefined when there is nothing to report. */
export function mibBand(bytes: number | undefined): number | undefined {
  if (bytes === undefined || !(bytes > 0)) return undefined;
  const steps = Math.round(bytes / MIB / MIB_STEP);
  return Math.max(MIB_STEP, steps * MIB_STEP);
}

/** Which limit ended an export, read from the failure text's cause (`causeOf`: the app process's own account of the
 *  failure that happened first, when the text has one) without the names of files in it. Only the explicit words of a limit
 *  count: the resident summary line and the "output write boundary refused completion" line are printed for EVERY failed run
 *  (they are consequences, not causes), so neither says anything here. */
export function limitThatFired(error: string, facts: NativeRunFacts): ExportLimit | undefined {
  const text = causeOf(withoutNames(error)).toLowerCase();
  if (!text) return undefined;
  // The app's own stop for keeping the PC usable names itself; nothing else in the text outranks it.
  if (/memory floor crossed/.test(text)) return "pc_floor";
  if (/resident memory (?:budget exceeded|accounting failed)/.test(text)) return "resident";
  if (
    /workspace (?:allocation |entry )?budget exceeded|scratch budget|temporary budget exceeded/.test(
      text,
    )
  )
    return "scratch";
  if (/execution.*expired|deadline expired/.test(text)) return "clock";
  // ffmpeg's own words for a memory request the system refused. When the job stayed under its commit cap
  // that is the machine itself; when it had reached the cap, it is the cap.
  if (MEMORY_REFUSED.test(text)) {
    const { commitLimitBytes: cap, commitPeakBytes: peak } = facts;
    if (!cap) return "os";
    return peak !== undefined && peak < cap * 0.8 ? "os" : "commit";
  }
  return undefined;
}

/** How the app process says an export's final file outgrew the room the app left it, word for word: the write that would have
 *  crossed that room, refused (src-tauri/src/jobs/stream/output/broker.rs); no room left at all when the file was to start
 *  (src-tauri/src/jobs/workspace.rs `reserve_output`); and the account it gives when it removes a final file it did not finish
 *  (src-tauri/src/jobs/stream.rs `FinalOutput::finish`), with the room (`limit`) and the size the file reached (`observed`). */
const OUTPUT_CAPACITY_EXCEEDED = /native output capacity exceeded: offset=\d+, bytes=\d+, cap=\d+/;
const NO_OUTPUT_CAPACITY = "export has no temporary capacity for its pending output";
const OUTPUT_BOUNDARY = "native output write boundary refused completion: ";

/** A whole number a JSON object on one line holds under `name`, read without parsing the line (other words may follow it). */
function fieldOf(json: string, name: string): number | undefined {
  const found = new RegExp(`[{,]\\s*"${name}"\\s*:\\s*(\\d+)\\s*[,}]`).exec(json);
  return found ? whole(Number(found[1])) : undefined;
}

/** Whether an export's final file reached the room the app left it, and the app ended it there: the write that would have crossed it
 *  was refused, the file reached it, or there was no room left for it at all. Read from the whole text of a failure, its workers'
 *  lines included, since the account of a removed final file comes after the app process's own account of the failure. That account
 *  is printed for every final file the app removes, whatever ended the export, so it counts here only when the size the file reached
 *  is the room it had. It is not one of the limits `limitThatFired` reads, so the report files such a failure as it always did. */
export function outputCapReached(text: string): boolean {
  const all = String(text ?? "");
  if (OUTPUT_CAPACITY_EXCEEDED.test(all) || all.includes(NO_OUTPUT_CAPACITY)) return true;
  for (const line of all.split(/\r?\n/)) {
    const at = line.indexOf(OUTPUT_BOUNDARY);
    if (at < 0) continue;
    const account = line.slice(at + OUTPUT_BOUNDARY.length);
    const room = fieldOf(account, "limit");
    const reached = fieldOf(account, "observed");
    if (room !== undefined && room > 0 && reached !== undefined && reached >= room) return true;
  }
  return false;
}

/** How a write says the disk itself is full, under whatever room the app left the export: Windows' errors 112 (ERROR_DISK_FULL) and 39
 *  (ERROR_HANDLE_DISK_FULL) by their numbers, since Windows words them in the PC's own language, and ENOSPC and EDQUOT in the words the
 *  app process (Rust) and ffmpeg print for them. A number alone is Windows' only when its line does not carry another system's words for
 *  it (39 is "Directory not empty" and 112 "Host is down" elsewhere). */
const DISK_FULL_WORDS =
  /No space left on device|Dis[ck] quota exceeded|There is not enough space on the disk|The disk is full|\bE(?:NOSPC|DQUOT)\b/i;
const WINDOWS_DISK_FULL = /\(os error (?:112|39)\)/;
const NOT_DISK_FULL = /Directory not empty|Host is down/i;

/** Whether a failure's text says a write found the disk full: the physical disk, not the room the app left the export
 *  (`outputCapReached`). Every failure the app already calls a full disk (exportReason.ts `reasonOfError`, `storage_full`) is one, and so
 *  are the words above on any line of the text, its workers' lines included. Like the room, it is not one of the limits `limitThatFired`
 *  reads, and the report files such a failure as it always did. */
export function diskFullReached(text: string): boolean {
  const all = String(text ?? "");
  return (
    reasonOfError(all) === "storage_full" ||
    all
      .split(/\r?\n/)
      .some(
        (line) =>
          DISK_FULL_WORDS.test(line) || (WINDOWS_DISK_FULL.test(line) && !NOT_DISK_FULL.test(line)),
      )
  );
}
