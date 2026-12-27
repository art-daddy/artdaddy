// The subtitle reader: an SRT or WebVTT file read as cues, one line each (its number, its times and
// its text), paged and searched the way lines are. A search reads the times too, so "00:01:3" finds
// the cues that start or end in those ten seconds.
import { count } from "./limits";
import { splitLines } from "./lines";
import { linesNotice, linesShown, pageLines } from "./pager";
import { findIn, joinNotes, pastEnd, readText, refuseOtherParts } from "./textRead";
import { isRefusal, type ReadRequest, type ReaderResult } from "./types";

export interface Cue {
  /** Its place among the cues read, from 1 (not the number the file gives it). */
  n: number;
  /** When it starts and ends, in ms. */
  start: number;
  end: number;
  /** Its lines as written, tags kept, joined with "\n". */
  text: string;
  /** The line above its times, when there is one: a WebVTT cue id or the SRT number. */
  id?: string;
}

type Format = "srt" | "vtt";

const NO_CUES = "No subtitle cues found; shown as text.";

// The hours are optional (WebVTT leaves them out under an hour), and either format may put a comma
// or a dot before the milliseconds.
const TIME = String.raw`(?:(\d+):)?(\d{1,2}):(\d{1,2})[,.](\d{1,3})`;
// Cue settings may follow the end time ("align:start line:0").
const TIMING = new RegExp(String.raw`^\s*${TIME}\s*-->\s*${TIME}(?:\s.*)?$`);

function toMs(h: string | undefined, m: string, s: string, fraction: string): number {
  const seconds = (Number(h ?? 0) * 60 + Number(m)) * 60 + Number(s);
  // A fraction written short is still a fraction of a second: ",5" is half of one.
  return seconds * 1000 + Number(fraction.padEnd(3, "0"));
}

function timing(line: string): { start: number; end: number } | null {
  const m = TIMING.exec(line);
  if (m === null) return null;
  return { start: toMs(m[1], m[2], m[3], m[4]), end: toMs(m[5], m[6], m[7], m[8]) };
}

/** The runs of lines between blank lines. */
function blocks(lines: readonly string[]): string[][] {
  const out: string[][] = [];
  let block: string[] = [];
  for (const line of lines) {
    if (line.trim() !== "") block.push(line);
    else if (block.length > 0) {
      out.push(block);
      block = [];
    }
  }
  if (block.length > 0) out.push(block);
  return out;
}

/**
 * The cues of an SRT or WebVTT file, read through what real files do: a byte order mark, any line
 * ends, missing or wrong SRT numbers, extra blank lines, a WebVTT header with NOTE, STYLE and
 * REGION blocks, cue ids and settings, hour-less times, either separator before the milliseconds,
 * and cues run together with no blank line between them. A block with no time line is skipped and
 * counted.
 */
export function parseSubtitles(text: string, format: Format): { cues: Cue[]; skipped: number } {
  const cues: Cue[] = [];
  let skipped = 0;
  const all = blocks(splitLines(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text));
  for (let b = 0; b < all.length; b++) {
    let block = all[b];
    let header = false;
    if (format === "vtt") {
      if (/^(?:NOTE|STYLE|REGION)(?:\s|$)/.test(block[0])) continue;
      if (b === 0 && /^WEBVTT(?:\s|$)/.test(block[0])) {
        // The header's own lines are not cues, but a cue written right under it still is one.
        header = true;
        block = block.slice(1);
      }
    }
    const timed = block.flatMap((line, at) => {
      const t = timing(line);
      return t === null ? [] : [{ at, ...t }];
    });
    if (timed.length === 0) {
      if (!header) skipped++;
      continue;
    }
    let id = header || timed[0].at === 0 ? undefined : block[timed[0].at - 1].trim();
    for (let k = 0; k < timed.length; k++) {
      const { at, start, end } = timed[k];
      let stop = k + 1 < timed.length ? timed[k + 1].at : block.length;
      let nextId: string | undefined;
      // Cues run together without a blank line: the next cue's number is not this cue's text.
      if (stop < block.length && stop - 1 > at && /^\d+$/.test(block[stop - 1].trim())) {
        stop -= 1;
        nextId = block[stop].trim();
      }
      const cue: Cue = {
        n: cues.length + 1,
        start,
        end,
        text: block.slice(at + 1, stop).join("\n"),
      };
      if (id) cue.id = id;
      cues.push(cue);
      id = nextId;
    }
  }
  return { cues, skipped };
}

/** A time in ms as the format writes it: 01:02:03,456 (SRT) or 01:02:03.456 (WebVTT). */
export function formatTime(ms: number, format: Format): string {
  const t = Math.max(0, Math.round(ms));
  const pad = (n: number, width: number): string => String(n).padStart(width, "0");
  const h = pad(Math.floor(t / 3_600_000), 2);
  const m = pad(Math.floor(t / 60_000) % 60, 2);
  const s = pad(Math.floor(t / 1000) % 60, 2);
  return `${h}:${m}:${s}${format === "srt" ? "," : "."}${pad(t % 1000, 3)}`;
}

/** A cue on one line: its times, two spaces, then its text with each line break written " / ". */
function cueLine(cue: Cue, format: Format): string {
  const times = `${formatTime(cue.start, format)} --> ${formatTime(cue.end, format)}`;
  return cue.text === "" ? times : `${times}  ${cue.text.split("\n").join(" / ")}`;
}

function leftOut(skipped: number): string {
  const [noun, verb] = skipped === 1 ? ["block", "was"] : ["blocks", "were"];
  return `${count(skipped)} ${noun} without a valid time line ${verb} left out.`;
}

/** An SRT or WebVTT file read by cues: offset and limit count cues, and a find reads each cue's
 *  times and text. A file with no cues in it is read as text. */
export function readSubtitles(text: string, format: Format, req: ReadRequest): ReaderResult {
  const elsewhere = refuseOtherParts(req);
  if (elsewhere) return elsewhere;
  const { cues, skipped } = parseSubtitles(text, format);
  if (cues.length === 0) {
    const asText = readText(text, "text", req);
    if (isRefusal(asText)) return asText;
    return { ...asText, notice: joinNotes(NO_CUES, asText.notice ?? "") };
  }
  const lines = cues.map((cue) => cueLine(cue, format));
  const left = skipped === 0 ? "" : leftOut(skipped);
  if (req.find !== undefined) {
    const found = findIn(lines, req, "cues");
    return isRefusal(found) ? found : { ...found, notice: joinNotes(left, found.notice ?? "") };
  }
  const page = pageLines(lines, { offset: req.offset, limit: req.limit });
  if (page.first === 0) return pastEnd(req.offset ?? 0, cues.length, "cues");
  const whole = page.first === 1 && page.next === null;
  const size = `${count(cues.length)} ${cues.length === 1 ? "cue" : "cues"}`;
  const from = formatTime(cues[page.first - 1].start, format);
  const span = `${from} to ${formatTime(cues[page.last - 1].end, format)}`;
  return {
    shown: whole ? `the whole file (${size}, ${span})` : `${linesShown(page, "cues")} (${span})`,
    totals: { cues: cues.length },
    content: page.text,
    notice: joinNotes(left, linesNotice(page, "cues")),
    capped: page.capped,
    clipped_lines: page.clipped,
  };
}
