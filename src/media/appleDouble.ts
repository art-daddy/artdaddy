// The hidden files a Mac writes beside each file it copies to a drive that cannot keep a Mac's own notes about a file
// (an exFAT or FAT memory card, a Windows disk, a network share): AppleDouble, named `._` and the file's name. One
// beside every clip on a card looks like a video by its name (`._C0001.MP4`) and holds a few kilobytes of notes, not
// video, so it is never media: no door takes one in (art-daddy/backlog#746).
import { filesInWords } from "./formats";

/** The last part of a name or path, without a trailing separator. */
function lastPart(nameOrPath: string): string {
  return (
    String(nameOrPath ?? "")
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() ?? ""
  );
}

/** Is this the name a Mac gives the hidden file it keeps beside another (`._clip.MOV`)? Told by the name alone, so a
 *  door can leave one out before reading a byte. `._` by itself names nothing. */
export function isAppleDoubleName(nameOrPath: string): boolean {
  const name = lastPart(nameOrPath);
  return name.length > 2 && name.startsWith("._");
}

/** Is this what such a file holds, whatever it is called? AppleDouble starts with 00 05 16 07 (AppleSingle, its
 *  one-file twin, with 00 05 16 00), then a version: 1 or 2, as 00 01 00 00 or 00 02 00 00. The version is checked
 *  too, so no media file can be taken for one: a video whose first box happened to be 0x00051607 bytes long would
 *  have to be followed by a box type of zero bytes, and no format we take starts that way. */
export function isAppleDoubleHead(head: Uint8Array | null | undefined): boolean {
  if (!head || head.length < 8) return false;
  const magic =
    head[0] === 0x00 &&
    head[1] === 0x05 &&
    head[2] === 0x16 &&
    (head[3] === 0x07 || head[3] === 0x00);
  const version =
    head[4] === 0x00 &&
    (head[5] === 0x01 || head[5] === 0x02) &&
    head[6] === 0x00 &&
    head[7] === 0x00;
  return magic && version;
}

/** Why one such file is not taken, for the person or the agent that brought it: what it is, and what to do when it
 *  really is media (a name starting `._` is the Mac's, so a real clip called that has to be renamed). */
export function appleDoubleText(nameOrPath: string): string {
  const name = lastPart(nameOrPath) || String(nameOrPath ?? "");
  if (isAppleDoubleName(name))
    return (
      `'${name}' is a hidden file a Mac makes beside ${name.slice(2)}, not the media itself. ` +
      `If it really is media, rename it without the '._' at the start.`
    );
  return `'${name}' is not media: it holds what a Mac keeps in the hidden file it makes beside a file (named '._' and the file's name).`;
}

/** What a door that left such files out of a batch tells the person: which, and why, in one line. */
export function appleDoubleLeftOut(names: readonly string[]): string {
  const shown = names.map((n) => lastPart(n) || n);
  if (shown.length === 1)
    return isAppleDoubleName(shown[0])
      ? `Left out ${shown[0]}: it is a hidden file a Mac makes beside ${shown[0].slice(2)}, not media.`
      : `Left out ${shown[0]}: it holds what a Mac keeps in a hidden file beside a file, not media.`;
  return `Left out ${filesInWords(shown)}: they are hidden files a Mac makes beside its files, not media.`;
}
