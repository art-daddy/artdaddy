// The shapes the format readers answer in. Each reader (text, subtitles, PDF, Word, the chat, a
// folder) turns the bytes it is given and the call's request into one of these; the read_file tool
// (readFile.ts) adds which file it was and where it came from around it, so every reader stays pure
// and every reply has the same shape whatever was read.

/** What the model asked for, after the registry dropped the nulls of strict mode and clamped the
 *  numbers to the contract's bounds. Every field is optional. */
export interface ReadRequest {
  /** First line to show, 1-indexed (for subtitles: the first cue). */
  offset?: number;
  /** How many lines (cues) to show; the caps in limits.ts apply on top. */
  limit?: number;
  /** Plain text (case-insensitive), or a regular expression written `/pattern/flags`. */
  find?: string;
  /** PDF only: "3", "1-5", "2,4-6". */
  pages?: string;
  /** Word only: a section number from the outline ("4", "4.2") or words of its heading. */
  section?: string;
}

/** What a reader was able to answer. The tool adds `ok: true`, the kind, the file's name and the
 *  source around it, in that order and before these, so a telemetry record cut at 2,000 characters
 *  still holds what was read and how much (api/agentEvents.ts keeps the first 2,000). */
export interface ReaderAnswer {
  /** In words, what part of the file is shown: "lines 1-2,000 of 5,412", "pages 3-7 of 212",
   *  "section 4 (lines 120-188)", "7 matches", "the whole file (58 lines)", "outline only". */
  shown: string;
  /** How big the whole is, in the units this kind is read in. */
  totals: { lines?: number; pages?: number; cues?: number; sections?: number; entries?: number };
  /** What the model reads: numbered lines, pages, cues or the match list. */
  content: string;
  /** An outline (PDF bookmarks, Word headings) when it helps the model choose what to read next. */
  outline?: string;
  /** How to read more, said when there is more ("" or absent when the whole is shown). */
  notice?: string;
  /** Which cap ended the page before what was asked for: the line cap, the token cap or the page cap. */
  capped?: "lines" | "tokens" | "pages" | null;
  /** How many of the lines shown were longer than MAX_LINE_CHARS and were clipped. */
  clipped_lines?: number;
  /** A find: how many matches are listed, and whether there were more than that. */
  matches?: number;
  more_matches?: boolean;
}

/** Why a reader could not answer, in a sentence the model can act on (what to do instead). */
export interface ReaderRefusal {
  error: string;
}

export type ReaderResult = ReaderAnswer | ReaderRefusal;

export function isRefusal<T extends object>(r: T | ReaderRefusal): r is ReaderRefusal {
  return typeof (r as ReaderRefusal).error === "string";
}

/** One entry of an outline: a PDF bookmark or a Word heading. */
export interface OutlineEntry {
  title: string;
  /** 1 for a top-level entry, 2 below it, and so on. */
  level: number;
  /** PDF: the page it points at, when the bookmark says. */
  page?: number | null;
  /** Word: the section's number as `section` takes it ("4", "4.2"), and its first and last line. */
  section?: string;
  lines?: [number, number];
}
