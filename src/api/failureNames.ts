// The names in a failure's words. An export that fails leaves a text behind, and the text holds the names of the person's files and
// folders, which can be any words at all: "disk is full.mp4", or the app's own opening of a failure ("native render failed: no space
// left on device.mp4"). What reads a reason off the text (exportReason.ts, and the limit that fired in timeline/nativeDiagnostics.ts)
// reads the words of whoever failed, so the names are cut out first and the words around them stay. No imports, for the reason
// exportReason.ts gives.
//
// Where a name ends: Windows lets none hold a colon, a double quote or a pipe sign, so there it ends at the first of them. A Mac and
// Linux let one hold every sign but the slash, so there only the words around it say. A line is read by itself, so a name with a line
// break in it is not told.

/** The page's own finding, last in the text of a run that failed: a clip whose file is not on the disk now, one line each, with the
 *  file's name in it (timeline/render.ts `offlineInputs`). It stands on a line of its own, or behind the page's opening of a run
 *  that printed nothing. */
const FINDING = /(?:^|\n)media offline: clip .*/g;
const FINDING_ALONE =
  /^((?:Error: )?ffmpeg render failed \(code=-?\d+\)): media offline: clip .*/gm;
/** The same line where a long text was cut in its middle (tools/command.ts `stderrExcerpt`) and the cut took its opening. The app's
 *  refusals say "Relink it in the library, then ...", so this end is the finding's alone. */
const FINDING_CUT_OPEN = /( chars elided\]…\n).*Relink it in the library\.(?=\r?\n|$)/g;

/** `text` without the page's finding. */
export function withoutFinding(text: string): string {
  return text.replace(FINDING, "").replace(FINDING_ALONE, "$1").replace(FINDING_CUT_OPEN, "$1");
}

/** The app's own sentences about one file, or a few, told by the words that stand right behind the name: the name can hold a quote
 *  ("mia's film.mp4"), so its own quotes do not say where it ends (tools/refState.ts, timeline/render.ts, timeline/exportItems.ts). */
const SENTENCE =
  /^((?:Error: )?(?:ffmpeg render failed \(code=-?\d+\): )?(?:render aborted: )?').*(?=' (?:is offline: its file |failed to generate|is still being (?:generated|imported)|could not be (?:decoded|drawn) into a picture|\d+x\d+ is past the video renderer's decode limit))/;
const BARE_SENTENCE =
  /^.*(?= is (?:offline: its file was moved or deleted\. Relink it in the library, then|not in the library\. media_refs take library ids) )/;
const LISTED = /(\bmedia files? (?:is|are) offline \().*(?=\)\. Relink )/;
const ALREADY_THERE = /(\ban export to ).*(?= is already queued or running)/;

/** What the app process puts between its own account of a worker and that worker's last lines, and between those, on one line
 *  (src-tauri/src/jobs/stream.rs `Tail`, which leaves no such sign inside one). */
const LAST_LINES = "; stderr: ";
const BETWEEN_LINES = " | ";
/** What stands where such a line was cut, or this text as it was read (exportReason.ts), and the line that says where a longer text
 *  was cut in its middle (tools/command.ts `stderrExcerpt`, tools/jobSupervisor.ts `jobStderr`). */
const CUT = "...";
const CUT_MARK = /^…\[\d+ (?:chars|bytes) elided\]…$/;

/** Where a path starts: a drive (ffmpeg's filters put a backslash before its colon), a network share or a pipe, or the root of a
 *  Mac's or a Linux PC's disk. */
const ROOT = /(?:^|[\s'"(=,[])(?:[A-Za-z]\\*:(?:\\\\|[\\/])|\\\\|\/(?=[^\s/]))/;
/** Up to the ending of the last file named in a line whose front was cut off: the root of a path cut there is lost, its file's ending
 *  is not. */
const UP_TO_THE_LAST_ENDING = /^.*\.(?=[a-z0-9]*[a-z])[a-z0-9]{2,10}(?=[\s'".,:;)|\]]|$)/i;
const ENDS_LIKE_A_FILE = /\.(?=[a-z0-9]*[a-z])[a-z0-9]{2,10}[.:'")\]]*$/i;
/** ffmpeg's line for a file it could not open: the name is the rest of it. */
const COULD_NOT_OPEN = /\berror opening (?:in|out)put file /i;
/** Anything else in single quotes that is not a path. A word alone stays: ffmpeg quotes its own names too (`Unknown encoder
 *  'h264_amf'`). */
const IN_QUOTES = /(^|[\s(:=[,])'([^']*)'(?=$|[\s.,;:)\]])/g;
const IS_A_NAME = /[./\\\s]/;

/** How much of `behind`, which stands right behind a path's `root`, is still that path. A path in quotes ends at the quote that closes
 *  it. Of any other, what the system or ffmpeg says stands behind a ": ", the last one where a name can hold it too, unless what
 *  follows it is the end of a name itself; one nothing is said of runs to the end. `cutShort`: the end of the words was cut off. */
function pathLength(root: string, behind: string, cutShort: boolean): number {
  const all = behind.length;
  if (root.startsWith('"')) return /^(?:[^"\\]|\\.)*/.exec(behind)?.[0].length ?? all;
  if (root.startsWith("'")) {
    const closing = [...behind.matchAll(/'(?=$|[\s.,;:)\]])/g)].pop()?.index;
    return closing === undefined || cutShort ? all : closing;
  }
  if (/[:\\]/.test(root)) {
    const end = behind.search(/: |["|]/);
    return end < 0 ? all : end;
  }
  const said = behind.lastIndexOf(": ");
  if (said < 0) return all;
  const stillTheName = cutShort
    ? !ENDS_LIKE_A_FILE.test(behind.slice(0, said))
    : ENDS_LIKE_A_FILE.test(behind.slice(said));
  return stillTheName ? all : said;
}

/** One statement of a failure without the paths in it. A path's root stays, which tells a Windows path from another system's. */
function withoutPaths(statement: string, cutShort: boolean): string {
  const unopened = COULD_NOT_OPEN.exec(statement);
  if (unopened && !ROOT.test(statement.slice(0, unopened.index)))
    return statement.slice(0, unopened.index + unopened[0].length);
  let kept = "";
  let rest = statement;
  for (let root = ROOT.exec(rest); root; root = ROOT.exec(rest)) {
    const from = root.index + root[0].length;
    kept += rest.slice(0, from);
    rest = rest.slice(from + pathLength(root[0], rest.slice(from), cutShort));
  }
  return kept + rest;
}

/** One line of a failure without the names in it. `cutOpen`: a cut took its front; `cutShort`: a cut took its end. Of a statement cut
 *  at both ends nothing says whether it is a name, so nothing of it is left. */
function ofLine(line: string, cutOpen: boolean, cutShort: boolean): string {
  const said = line
    .replace(SENTENCE, "$1")
    .replace(BARE_SENTENCE, "")
    .replace(LISTED, "$1")
    .replace(ALREADY_THERE, "$1");
  const at = said.indexOf(LAST_LINES);
  const ofAWorker = at >= 0 && !ROOT.test(said.slice(0, at));
  const account = ofAWorker ? said.slice(0, at + LAST_LINES.length) : "";
  const statements = ofAWorker ? said.slice(account.length).split(BETWEEN_LINES) : [said];
  const left = statements.map((statement, index) => {
    const open = index === 0 && (cutOpen || (ofAWorker && statement.startsWith(CUT)));
    const short = statement.endsWith(CUT) || (cutShort && index === statements.length - 1);
    if (open && short) return CUT;
    return withoutPaths(open ? statement.replace(UP_TO_THE_LAST_ENDING, "") : statement, short);
  });
  return (account + left.join(BETWEEN_LINES)).replace(
    IN_QUOTES,
    (quoted: string, before: string, inside: string) =>
      IS_A_NAME.test(inside) ? `${before}''` : quoted,
  );
}

/** A failure's text without the names of the person's files and folders in it: every word that is left is the app's, ffmpeg's or the
 *  system's own. */
export function withoutNames(text: string): string {
  // Every second part is the break between two lines, which stays as it is.
  const parts = withoutFinding(text).split(/(\r\n|\n|\r)/);
  const isCutMark = (at: number): boolean => CUT_MARK.test(parts[at] ?? "");
  return parts
    .map((part, at) => (at % 2 ? part : ofLine(part, isCutMark(at - 2), isCutMark(at + 2))))
    .join("");
}
