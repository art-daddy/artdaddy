// How much one read_file call may return, and the other numbers every reader shares. One place, so
// the text pager, the subtitle, PDF and Word readers and the tool's own description cannot drift
// apart. The numbers follow what widely used coding agents settled on (art-daddy/backlog#229): about
// 25,000 tokens a read, 2,000 lines, 2,000 characters a line, and 20 PDF pages a call.

/** The most lines one call returns. */
export const MAX_LINES = 2000;
/** The most tokens (estimated, see {@link estimateTokens}) one call returns. */
export const MAX_TOKENS = 25_000;
/** A line longer than this is clipped, with a notice saying how long it was. */
export const MAX_LINE_CHARS = 2000;
/** The most matches one `find` lists. */
export const MAX_FIND_MATCHES = 100;
/** The most entries a folder listing names. */
export const MAX_FOLDER_ENTRIES = 200;

/** A PDF read takes at most this many pages in one call. */
export const PDF_MAX_PAGES_PER_CALL = 20;
/** A PDF with more pages than this must be read by `pages`: a call without them gets the page count
 *  and the outline. */
export const PDF_PAGES_REQUIRED_OVER = 10;
/** A read of a whole PDF at once (a `find` with no `pages`) is refused past these. */
export const PDF_WHOLE_MAX_PAGES = 100;
export const PDF_WHOLE_MAX_BYTES = 20 * 1024 * 1024;

/** The largest text file read at all: it is read whole into memory, and its lines are counted on
 *  every read. */
export const MAX_TEXT_BYTES = 32 * 1024 * 1024;

/**
 * Roughly how many tokens `text` costs the model. Deliberately on the high side, so a cap built on it
 * is never passed in fact: four characters a token for ASCII text (English prose runs at about four,
 * code and JSON a little under), and one token for every other character (a CJK character is about
 * one; an accented Latin letter is less, so those are over-counted).
 */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 0x80) ascii++;
    else if (c >= 0xdc00 && c <= 0xdfff)
      continue; // the second half of a surrogate pair: its character was counted with the first
    else other++;
  }
  return Math.ceil(ascii / 4) + other;
}

/** A count with thousands separators, as every notice writes it ("5,412 lines"). */
export function count(n: number): string {
  return Math.round(n).toLocaleString("en-US");
}
