// The app process's own words, read from its Rust sources, for the tests that hold how the page reads them: every string its
// code holds outside its tests, line by line.
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";

/** The app process's sources. */
export const SHELL = path.resolve(__dirname, "..", "..", "src-tauri", "src");

export function rustFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) return rustFiles(full);
    return entry.name.endsWith(".rs") ? [full] : [];
  });
}

/** A Rust file without what only its tests compile (`#[cfg(test)]` or `#[cfg(all(test, ...))]` over a module, a function or a type, to
 *  its closing brace, or over a single line), and nothing of a file that only holds tests. */
export function production(file: string): string[] {
  if (/_tests\b/.test(path.relative(SHELL, file))) return [];
  const lines = readFileSync(file, "utf8").split(/\r?\n/);
  const kept: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const indent = /^(\s*)#\[cfg\((?:all\()?test\b/.exec(lines[i])?.[1];
    if (indent === undefined) {
      kept.push(lines[i]);
      continue;
    }
    // Over the item itself stand this attribute, others of its own and what is said of it.
    while (i < lines.length && /^\s*(?:#\[|\/\/|$)/.test(lines[i])) i++;
    if (lines[i]?.trimEnd().endsWith("{"))
      while (i < lines.length && lines[i].trimEnd() !== `${indent}}`) i++;
  }
  return kept;
}

/** Every string a line of code holds (a line that is a comment holds none). */
export function strings(line: string): string[] {
  if (line.trimStart().startsWith("//")) return [];
  return [...line.matchAll(/"((?:[^"\\]|\\.)*)"/g)].map((found) => found[1]);
}
