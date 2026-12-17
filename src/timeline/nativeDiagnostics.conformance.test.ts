// The owner, 16 Dec 2026: "dont pause exports on low memory, let the pc handle it. remove any stops. ... keep the message when export
// fails on memory." So an export is never stopped, paused or refused because the PC is low on memory or because it reached a memory
// limit of the app's own; it ends for memory only when the system itself refused memory or ended a worker for it.
//
// This walks every limit an export can be stopped at (EXPORT_LIMITS, the report's own list: a new one fails here until it is said
// what it is) against everything the app process can end a render with: every string in its Rust code, outside its tests, read the
// way the page reads a failure (limitThatFired, reasonOfError). It fails when any of them names a memory limit of the app's own, or
// reads as memory without being the system's own refusal. A limit the system enforces for the app has no words of the app's: for
// those it fails when the app process asks the system for a memory limit at all.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { reasonOfError } from "../api/exportReason";
import { EXPORT_LIMITS, type ExportLimit } from "../api/exportVocabulary";
import { limitThatFired } from "./nativeDiagnostics";

type LimitKind = "memory of the app's own" | "the system refused memory" | "not memory";

/** What each limit is. The report keeps them all, since older apps send them. */
const KIND: Record<ExportLimit, LimitKind> = {
  resident: "memory of the app's own",
  commit: "memory of the app's own",
  pc_floor: "memory of the app's own",
  os: "the system refused memory",
  scratch: "not memory",
  clock: "not memory",
  other: "not memory",
};

/** The settings with which a program asks the system to hold processes to a memory limit: a Windows job's, and Unix's own. */
const SYSTEM_MEMORY_LIMITS = [
  "JOB_OBJECT_LIMIT_JOB_MEMORY",
  "JOB_OBJECT_LIMIT_PROCESS_MEMORY",
  "RLIMIT_AS",
  "RLIMIT_DATA",
  "RLIMIT_RSS",
];

const SHELL = path.resolve(__dirname, "..", "..", "src-tauri", "src");

function rustFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return rustFiles(full);
    return entry.name.endsWith(".rs") ? [full] : [];
  });
}

/** A Rust file without its test modules (`#[cfg(test)]` or `#[cfg(all(test, ...))]` over a `mod`, to its closing brace), and
 *  nothing of a file that only holds tests. */
function production(file: string): string[] {
  if (/_tests\b/.test(path.relative(SHELL, file))) return [];
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const next = lines.slice(i + 1).find((line) => line.trim() !== "") ?? "";
    if (
      /^#\[cfg\((?:all\()?test\b/.test(lines[i]) &&
      /^(?:pub(?:\([^)]*\))?\s+)?mod\s+\w+\s*\{/.test(next)
    ) {
      while (i < lines.length && lines[i] !== "}") i++;
      continue;
    }
    kept.push(lines[i]);
  }
  return kept;
}

/** Every string a line of code holds (a line that is a comment holds none). */
function strings(line: string): string[] {
  if (line.trimStart().startsWith("//")) return [];
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((found) => found[1]);
}

describe("no export is stopped for memory by the app", () => {
  const files = rustFiles(SHELL);
  const said = files.flatMap((file) =>
    production(file).flatMap((line) =>
      strings(line).map((text) => ({ file: path.relative(SHELL, file), text })),
    ),
  );

  it("says what every limit an export can be stopped at is", () => {
    expect(Object.keys(KIND).sort()).toEqual([...EXPORT_LIMITS].sort());
  });

  it("finds the app process's own words, so a walk that sees nothing is not a pass", () => {
    expect(files.length).toBeGreaterThan(20);
    expect(said.length).toBeGreaterThan(500);
    expect(said.map((one) => one.text)).toContain("streaming render was cancelled");
    expect(said.map((one) => one.text)).toContain(
      "render execution deadline expired; worker group stopped",
    );
  });

  it("never ends a render with words the page reads as a memory limit of the app's own", () => {
    const stops = said.filter(({ text }) => {
      const limit = limitThatFired(text, {});
      return limit !== undefined && KIND[limit] === "memory of the app's own";
    });
    expect(stops.map(({ file, text }) => `${file}: ${text}`)).toEqual([]);
  });

  it("says memory ran short only in the system's own words, never in a stop of its own", () => {
    const memory = said.filter(
      ({ text }) => reasonOfError(text) === "memory_limit" && limitThatFired(text, {}) !== "os",
    );
    expect(memory.map(({ file, text }) => `${file}: ${text}`)).toEqual([]);
  });

  it("asks the system for no memory limit on its processes", () => {
    const asked = files.flatMap((file) =>
      production(file)
        .filter((line) => !line.trimStart().startsWith("//"))
        .filter((line) =>
          SYSTEM_MEMORY_LIMITS.some((name) => new RegExp(`\\b${name}\\b`).test(line)),
        )
        .map((line) => `${path.relative(SHELL, file)}: ${line.trim()}`),
    );
    expect(asked).toEqual([]);
  });
});
