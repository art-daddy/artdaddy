// Where the LIGHTER COPIES of large videos lie, and the rule that no command reads one (preview/lighterCopy.ts says what
// they are, and why only the picture on screen may be made from them).
//
// What counts is where an input LIES, never what it is called and never what a text says: a person's own video can have
// any name, and a caption can say anything. A folder counts from the moment its cache is opened (appCache.ts
// `lighterCacheFor`), which happens only while the setting is on: in an app that has it off, nothing is ever refused.
//
// A leaf module: both doors a process is started by ask it (tauri.ts `launchSpec`, jobSupervisor.ts).

const folders = new Set<string>();

/** `root` holds lighter copies from now on. */
export function noteCopyFolder(root: string): void {
  folders.add(`${spelled(root)}/`);
}

/** Tests only (appCache.ts `_resetAppCaches`). */
export function _forgetCopyFolders(): void {
  folders.clear();
}

/** One spelling for one place: `/` between the names, nothing in front that only says how to open it (`\\?\`, `file:`),
 *  `.` and `..` worked out, and lower case, since Windows and most Macs take both cases for one name. A path that starts
 *  at no drive and no root is read from `cwd`, as the process would. */
function spelled(path: string, cwd?: string | null): string {
  const bare = path
    .replace(/\\/g, "/")
    .replace(/^file:/i, "")
    .replace(/^\/\/[?.]\/(UNC\/)?/i, (_, share?: string) => (share ? "//" : ""))
    .replace(/^\/+(?=[a-z]:)/i, "");
  const rooted = /^(?:[a-z]:)?\//i.test(bare);
  const names: string[] = [];
  for (const name of (rooted || !cwd ? bare : `${spelled(cwd)}/${bare}`).split("/")) {
    if (name === "..") names.pop();
    else if (name && name !== ".") names.push(name);
  }
  return `${rooted || cwd ? "/" : ""}${names.join("/")}`.toLowerCase();
}

/** Throws when one of `paths` lies in a folder of lighter copies. ffmpeg's `concat:a|b` is several paths. */
export function refuseCopyPaths(paths: readonly string[], cwd?: string | null): void {
  if (!folders.size) return;
  const each = paths.flatMap((path) =>
    /^concat:/i.test(path) ? path.slice("concat:".length).split("|") : [path],
  );
  if (each.some((path) => [...folders].some((folder) => spelled(path, cwd).startsWith(folder))))
    throw new Error(
      "it reads a lighter copy, which is a picture for the screen only: the original is what a command reads",
    );
}

/** Throws when `args` would have `program` READ a lighter copy. A path in their folder is allowed in one place, the end
 *  of an ffmpeg command, which is where its output is named: that is how a copy is made (preview/lighterMaker.ts). */
export function refuseCopyReads(
  program: string,
  args: readonly string[],
  cwd?: string | null,
): void {
  const last = args.length - 1;
  const writes = program === "ffmpeg" && args[last - 1] !== "-i";
  refuseCopyPaths(writes ? args.slice(0, last) : args, cwd);
}

/** The files a list for ffmpeg names (`ffconcat version 1.0`, then `file '<path>'`), its quotes undone. Any other text,
 *  captions included, names none. */
export function listedFiles(text: string): string[] {
  if (!text.startsWith("ffconcat version")) return [];
  return [...text.matchAll(/^\s*file\s+(.+?)\s*$/gm)].map(([, name]) =>
    name.replace(/'([^']*)'|\\(.)/g, "$1$2"),
  );
}
