// The names in a failure's words. An export that fails leaves a text behind, and the text holds the names of the person's files and
// folders, which can be any words at all: "disk is full.mp4", or the app's own opening of a failure ("native render failed: no space
// left on device.mp4"). What reads a reason off the text (exportReason.ts, and the limit that fired in timeline/nativeDiagnostics.ts)
// reads the words of whoever failed, so the names are cut out first and the words around them stay. privateText.ts cuts them, as it
// does for a report's texts; it imports only media/formats.ts, which imports nothing, for the reason exportReason.ts gives.

import { scrubPrivateText } from "./privateText";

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

/** A failure's text without the names of the person's files and folders in it: a label stands for each, with its file's ending, and
 *  a path keeps its root. */
export function withoutNames(text: string): string {
  return scrubPrivateText(withoutFinding(text), { forReading: true });
}
