// Types for generate.mjs (the read_file QA fixtures). Paths are absolute when the caller's are.

export type FixtureKind =
  "pdf" | "docx" | "doc" | "srt" | "vtt" | "txt" | "json" | "csv" | "bin" | "zip";

export interface Needle {
  text: string;
  page?: number;
  line?: number;
  column?: number;
  cue?: number | null;
  start?: string;
  end?: string;
  section?: string | null;
  section_title?: string;
  row?: number;
  paragraph?: number;
  note?: string;
  [key: string]: unknown;
}

export interface OutlineEntry {
  title: string;
  level: number;
  page?: number;
  section?: string;
  [key: string]: unknown;
}

export interface ManifestFile {
  name: string;
  kind: FixtureKind;
  bytes: number;
  sha256: string;
  encoding?: string;
  line_ends?: string;
  pages?: number | null;
  lines?: number;
  cues?: number;
  sections?: number;
  rows?: number;
  outline?: OutlineEntry[];
  needles: Needle[];
  expect: string;
  producer: string;
  [key: string]: unknown;
}

export interface Manifest {
  about: string;
  conventions: Record<string, string>;
  total_bytes: number;
  files: ManifestFile[];
  generators: Record<string, unknown>;
  [key: string]: unknown;
}

/** The committed documents folder (absolute). */
export declare const FIXTURES: string;
export declare function manifest(): Manifest;

export declare function textLines(
  dir: string,
  name?: string,
  n?: number,
  opts?: { needles?: { text: string; line: number }[] },
): { path: string; lines: number; bytes: number; needles: { text: string; line: number }[] };

export declare function bigLog(
  dir: string,
  lines?: number,
): {
  path: string;
  lines: number;
  bytes: number;
  warnLines: number[];
  errorLines: number[];
  needle: { text: string; line: number };
};

export declare function minifiedJson(
  dir: string,
  kb?: number,
): {
  path: string;
  bytes: number;
  prettyLines: number;
  needle: { text: string; pointer: string; prettyLine: number };
};

export declare function bigCsv(
  dir: string,
  rows?: number,
): {
  path: string;
  rows: number;
  lines: number;
  bytes: number;
  needle: { text: string; row: number; line: number };
};

export declare function hugeText(
  dir: string,
  mb?: number,
): { path: string; bytes: number; lines: number };

export declare function pdfOver20MB(dir: string): {
  path: string;
  bytes: number;
  pages: 1;
  text: "BIG-PDF";
};

export declare function manyFiles(
  dir: string,
  n?: number,
): { path: string; entries: string[]; files: string[]; folders: string[] };

export declare function unicodePath(baseDir: string, sourceFile: string): string;
