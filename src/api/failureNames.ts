// The names in a failure's words. An export that fails leaves a text behind, and the text holds the names of the person's files and
// folders, which can be any words at all ("disk is full.mp4"). What reads a reason off the text (exportReason.ts, and the limit
// that fired in timeline/nativeDiagnostics.ts) reads the words of whoever failed, so the names are cut out first and the words
// around them stay. No imports, for the reason exportReason.ts gives.

/** The page's own finding, last in the text of a run that failed: a clip whose file is not on the disk now, one line each, with the
 *  file's name in it (timeline/render.ts `offlineInputs`). It stands on a line of its own, or behind the page's opening of a run
 *  that printed nothing. */
const FINDING = /(?:^|\n|: )media offline: clip .*/g;
/** The same line where a long text was cut in its middle (tools/command.ts `stderrExcerpt`) and the cut took its opening. The app's
 *  refusals say "Relink it in the library, then ...", so this end is the finding's alone. */
const FINDING_CUT_OPEN = /( chars elided\]…\n).*Relink it in the library\.(?=\r?\n|$)/g;
/** Any other line that goes on behind such a cut (or the app process's own, tools/jobSupervisor.ts `jobStderr`), up to the end of the
 *  last name in it: the root of a path cut there is lost, its file's ending is not. */
const NAME_CUT_OPEN = /( elided\]…\n).*\.[a-z0-9]{2,5}(?=[\s'".,:;)]|$)/gi;

/** `text` without the page's finding. */
export function withoutFinding(text: string): string {
  return text.replace(FINDING, "").replace(FINDING_CUT_OPEN, "$1");
}

/** Where the app's own sentences name a file, told by the words that stand right behind the name: the name can hold a quote
 *  ("mia's film.mp4"), so its own quotes do not say where it ends (timeline/render.ts, timeline/exportItems.ts, tools/refState.ts). */
const UP_TO_THE_NAMES_END =
  /^.*(?='? (?:is offline: its file|failed to generate|is still being (?:generated|imported)|could not be (?:decoded|drawn) into a picture|\d+x\d+ is past the video renderer's decode limit)| is not in the library\. media_refs take )/gm;
const LISTED = /(\bmedia files? (?:is|are) offline \().*(?=\)\. Relink )/g;
const ALREADY_THERE = /(\ban export to ).*(?= is already queued or running)/g;
/** ffmpeg's line for a file it could not open, which ends with the name and a full stop. */
const COULD_NOT_OPEN = /(\berror opening (?:in|out)put file ).*?\.(?= \| |\r?$)/gim;
/** Anything else in single quotes that is not a path. A word alone stays: ffmpeg quotes its own names too (`Unknown encoder
 *  'h264_amf'`). */
const IN_QUOTES = /(^|[\s(:=[,])'([^'\n]*)'(?=$|[\s.,;:)\]])/gm;
const IS_A_NAME = /[./\\\s]/;

/** Where a path starts: a drive, a network share or a pipe, or the root of a Mac's or a Linux PC's disk. */
const ROOT = /(?:^|[\s'"(=,[])(?:[A-Za-z]:[\\/]|\\\\|\/(?=[^\s/]))/;

/** One statement of a failure without its paths. A path can hold spaces, so nothing in it says where it ends: what the system or
 *  ffmpeg says of it stands behind the last ": ", and a path nothing is said of runs to the end, or to the double quote it stands in.
 *  Its root stays, which tells a Windows path from another system's. */
function withoutPaths(statement: string): string {
  let kept = "";
  let rest = statement;
  for (let root = ROOT.exec(rest); root; root = ROOT.exec(rest)) {
    const from = root.index + root[0].length;
    const quote = rest.indexOf('"', from);
    const end = quote < 0 ? rest.length : quote;
    const said = rest.slice(from, end).lastIndexOf(": ");
    kept += rest.slice(0, from);
    rest = rest.slice(said < 0 ? end : from + said);
  }
  return kept + rest;
}

/** A failure's text without the names of the person's files and folders in it: every word that is left is the app's, ffmpeg's or the
 *  system's own. The app process puts a worker's last lines on one line, with " | " between them. */
export function withoutNames(text: string): string {
  return withoutFinding(text)
    .replace(NAME_CUT_OPEN, "$1")
    .replace(UP_TO_THE_NAMES_END, "")
    .replace(LISTED, "$1")
    .replace(ALREADY_THERE, "$1")
    .replace(COULD_NOT_OPEN, "$1")
    .split(/(\n| \| )/)
    .map(withoutPaths)
    .join("")
    .replace(IN_QUOTES, (quoted: string, before: string, inside: string) =>
      IS_A_NAME.test(inside) ? `${before}''` : quoted,
    );
}
