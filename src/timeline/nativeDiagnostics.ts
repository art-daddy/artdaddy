// What the app process prints at the end of every export run, read back for the report.
//
// The native side ends each run, success or failure, with a few diagnostic lines (src-tauri/src/jobs/
// stream.rs): the resident-memory peak, the temporary-space peak, and on Windows the commit peak. They
// feed the export-time estimate and the plan's memory history, and say how much memory an export really
// used. Since 16 Dec 2026 no export runs under a memory limit of the app's own: the resident line has no
// limit and the commit limit is 0 (none); the parser still reads a limit when a line names one.
//
// The formats are the Rust formats, word for word:
//   native render resident: {"sampled_peak":N,"workers_at_peak":[...]}
//   native render temporary: {"accounted_peak_payload_bytes":N}
//   native render budget: configured_commit=N, reported_peak=N; peak is accounting, not ...
//   native render failed: <why>
import type { ExportLimit } from "../api/exportVocabulary";
import { MEMORY_REFUSED, causeOf } from "../api/exportReason";

export interface NativeRunFacts {
  residentPeakBytes?: number;
  residentLimitBytes?: number;
  commitLimitBytes?: number;
  commitPeakBytes?: number;
  temporaryPeakBytes?: number;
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
 *  failure that happened first, when the text has one). Only the explicit words of a limit count: the resident summary line
 *  and the "output write boundary refused completion" line are printed for EVERY failed run (they are consequences, not
 *  causes), so neither says anything here. */
export function limitThatFired(error: string, facts: NativeRunFacts): ExportLimit | undefined {
  const text = causeOf(error).toLowerCase();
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
  if (/execution deadline|deadline expired/.test(text)) return "clock";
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
