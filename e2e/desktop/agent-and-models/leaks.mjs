// What the attachment lane (attachRefs.mjs) looks for in what the app sent or saved about an attached file
// (art-daddy/backlog#80): any trace of where the file is on this computer. Pure: strings in, findings out.
//
// A trace is: the file's whole path (either slash, any case); one of its folders, matched as a whole path part; the
// computer's account name as a whole word; or a drive or UNC path at all (in the texts that must hold none: the
// model's message, the chat history's messages and attachments, the saved chat's attachments, the prompt row). The
// file's own name is not a trace: it is what the person called the file, and it is meant to be there.
//
// Folder names that are ordinary words ("files", "Desktop") are left out of the folder match: the app's own words use
// them ("2 files are not in the library yet"), and a path that leaked brings its other folders with it anyway.

const SEPARATORS = /[\\/]+/;

/** Folders whose names are ordinary words: never matched on their own (see the header). */
const ORDINARY = new Set([
  "users",
  "home",
  "files",
  "file",
  "reports",
  "report",
  "desktop",
  "documents",
  "pictures",
  "videos",
  "music",
  "downloads",
  "library",
  "media",
  "video",
  "image",
  "audio",
  "appdata",
  "roaming",
  "local",
  "temp",
  "data",
  "test",
  "tests",
]);

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The folders `file` sits in, outermost first, without the drive ("C:") or an empty part. */
export function foldersOf(file) {
  const parts = String(file).split(SEPARATORS).filter(Boolean);
  parts.pop();
  return parts.filter((p) => !/^[A-Za-z]:$/.test(p) && p !== "?" && p !== ".");
}

/** The folders of `file` that are worth matching on their own: four characters or more, not an ordinary word. */
export function telltaleFolders(file) {
  return foldersOf(file).filter((p) => p.length >= 4 && !ORDINARY.has(p.toLowerCase()));
}

/** A drive path (C:\ or C:/), a UNC or device path (\\server, \\?\), or a home folder on macOS or Linux (a path that
 *  starts in /Users or /home). */
const DISK_PATH =
  /(?:^|[^A-Za-z0-9])[A-Za-z]:[\\/]|\\\\[?.A-Za-z0-9]|(?:^|[\s"'(=:])\/(?:Users|home)\/[^\s/]/;

/** Every trace of the files in `sources` in `text`: [{ what, at }] (`at` is a short excerpt around it). `account` is
 *  the computer's account name. `strict` adds any disk path at all. */
export function tracesIn(text, { sources = [], account = "", strict = false } = {}) {
  const s = String(text ?? "");
  const lower = s.toLowerCase();
  const found = [];
  const excerpt = (i, n) => s.slice(Math.max(0, i - 40), Math.min(s.length, i + n + 40));
  for (const file of sources) {
    for (const form of new Set([file, file.replace(/\\/g, "/"), file.replace(/\//g, "\\")])) {
      const i = lower.indexOf(form.toLowerCase());
      if (i >= 0)
        found.push({ what: `the whole path of ${lastPart(file)}`, at: excerpt(i, form.length) });
    }
    for (const folder of telltaleFolders(file)) {
      const re = new RegExp(`(^|[\\\\/"'\\s(:])${escape(folder)}($|[\\\\/"'\\s):,])`, "i");
      const m = re.exec(s);
      if (m) found.push({ what: `the folder "${folder}"`, at: excerpt(m.index, m[0].length) });
    }
  }
  if (account) {
    const m = new RegExp(`(^|[^A-Za-z0-9_])${escape(account)}($|[^A-Za-z0-9_])`, "i").exec(s);
    if (m) found.push({ what: "the computer's account name", at: excerpt(m.index, m[0].length) });
  }
  if (strict) {
    const m = DISK_PATH.exec(s);
    if (m) found.push({ what: "a disk path", at: excerpt(m.index, m[0].length) });
  }
  // One finding per kind and place is enough to read.
  const seen = new Set();
  return found.filter((f) => {
    const key = `${f.what}|${f.at}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** The last part of a path: the file's own name. */
export function lastPart(file) {
  return String(file).split(SEPARATORS).filter(Boolean).pop() ?? "";
}

/** The line of the attached-files note that names `name`, or null: "  - video (beach day.mp4): media_…". */
export function noteLine(text, name) {
  const lines = String(text ?? "").split(/\r?\n/);
  return lines.find((l) => /^\s*-\s/.test(l) && l.includes(`(${name})`)) ?? null;
}

/** What a note line gives as the file's ref (after "): "), or null. */
export function refOfLine(line) {
  const m = /\):\s(.*)$/.exec(String(line ?? ""));
  return m ? m[1].trim() : null;
}

/** The document tags of `name` in a message ('<document ref="doc_…" name="…">'), with the ref they give, or null. */
export function documentTag(text, name) {
  const m = new RegExp(`<document ref="([^"]+)" name="${escape(name.replace(/"/g, "'"))}">`).exec(
    String(text ?? ""),
  );
  return m ? { tag: m[0], ref: m[1] } : null;
}
