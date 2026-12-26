// Takes the person's file names, folders, user name and web logins out of text a report sends. The words
// that say what failed, the codecs, the file endings and the error codes stay. One fault met on two PCs,
// with two different files, gives the same text, so reports still group. When a name's edge cannot be
// told, words are lost rather than a name kept.

import { AUDIO_EXTS, IMAGE_EXTS, SUBTITLE_EXTS, VIDEO_EXTS } from "../media/formats";

/** Endings a file of the person's can have. A bare name is known by one of these. */
const FILE_ENDINGS = [
  ...VIDEO_EXTS,
  ...IMAGE_EXTS,
  ...AUDIO_EXTS,
  ...SUBTITLE_EXTS,
  // And those of files the app does not import: camera footage, pictures, fonts, projects, documents.
  ..."wmv|flv|mpg|mpeg|m2ts|mts|ts|3gp|3g2|ogv|mxf|vob|dv|braw|r3d|crm|ari|apng|jfif|psd|raw|cr2|cr3|nef|arw|dng|exr|ico|mp2|m4b|wma|amr|ac3|mid|ass|ssa|sub|ttf|otf|ttc|woff|woff2|cube|3dl|lut|lottie|json|xml|txt|md|csv|log|partial|tmp|temp|zip|edl|fcpxml|otio|aaf|prproj|pdf|doc|docx".split(
    "|",
  ),
].join("|");
/** Endings that close a path too, but that on their own name a program's library, not a person's file. */
const PROGRAM_ENDINGS = "exe|dll|so|dylib|bin|dat";

const NAME_CHAR = "[\\p{L}\\p{M}\\p{N}_]";
const endingPattern = (endings: string) =>
  new RegExp(`\\.(?:${endings})(?!${NAME_CHAR})(?!\\.[A-Za-z0-9])`, "giu");
const PATH_ENDING = endingPattern(`${FILE_ENDINGS}|${PROGRAM_ENDINGS}`);
const BARE_ENDING = endingPattern(FILE_ENDINGS);
const LABELLED_ENDING = new RegExp(`\\.(${FILE_ENDINGS}|${PROGRAM_ENDINGS})$`, "i");

/** The marks that can open a quoted name or path besides ' and ", each with the one that closes it. */
const MARKS = "`“„‘«‹<{";
const CLOSER: Record<string, string> = {
  "'": "'",
  '"': '"',
  "`": "`",
  "“": "”",
  "„": "“",
  "‘": "’",
  "«": "»",
  "‹": "›",
  "<": ">",
  "{": "}",
};
/** What may stand before a path that does not begin with a drive. */
const BEFORE_A_PATH = `(?<![^\\s"'${MARKS}=(\\[:;,>|])`;
const POSIX_ROOTS =
  "Users|home|root|var|tmp|private|Volumes|mnt|media|opt|srv|data|etc|Applications|Library|System|usr|run|storage|sdcard|net|Network|cygdrive";

/** Where an absolute path starts: a `file:` URL, a drive (also as ffmpeg escapes it, `C\:`, or
 *  percent-encoded), a UNC share, a home-relative or a POSIX path. */
const PATH_START = new RegExp(
  [
    "file:(?:[\\\\/]+|(?=[A-Za-z](?::|%3A)))(?:[A-Za-z](?:\\\\*:|%3A)(?:[\\\\/]|%5C|%2F)*)?",
    "(?<!\\p{L})[A-Za-z](?:\\\\*:|%3A)(?:[\\\\/]|%5C|%2F)+",
    `${BEFORE_A_PATH}\\\\{2,}(?:\\?\\\\+(?:[A-Za-z]:\\\\+)?)?(?=[\\p{L}\\p{N}_$.-])`,
    `(?<![^\\s"'${MARKS}=(\\[;,>|])\\/\\/(?:\\?\\/(?:[A-Za-z]:\\/)?)?(?=[\\p{L}\\p{N}_-][^\\s/]*\\/)`,
    `${BEFORE_A_PATH}\\/(?!dev\\/)(?=(?:${POSIX_ROOTS})\\/|[^\\s/\\\\'"]+\\/[^\\s/])`,
    `${BEFORE_A_PATH}\\/(?=[^\\s/\\\\'"]+\\.(?:${FILE_ENDINGS})(?!${NAME_CHAR}))`,
    "(?<![\\p{L}\\p{N}])~[\\\\/]",
    "%2F(?=(?:Users|home|Volumes|private|var|tmp|media|mnt|run)%2F)",
    `${BEFORE_A_PATH}\\\\(?=(?:Users|Documents and Settings)\\\\)`,
  ].join("|"),
  "giu",
);

/** What may follow a file ending where a path really ends there. */
const AFTER_A_PATH = /^(?:$|\.(?=\s|$|['"`”“’»›])|:(?=\s|$)|['"`”“’»›)\]};|>]|,(?=\s|$)| ->| \()/;

/** Where a bare name starts at the latest: what our texts and ffmpeg put before one. */
const BEFORE_A_NAME = new RegExp(
  [
    ": ",
    // ffmpeg's "[in#0 @ 0x1] " and "[out#0/mp4] ", not a bracket in someone's name.
    "\\[(?:[^\\]\\n]* @ (?:0x)?[0-9a-f]+|(?:in|out|[vasd](?:ist|ost)|vf|af|fc|dec|enc)#\\d[^\\]\\n]*)\\] ",
    "=",
    " -> ",
    "\\[(?:file|path)\\](?:\\.[a-z0-9]+)?(?:['\":,;]|\\s)",
    "Error opening (?:input|output)(?: file)?:? ",
    "Could not open (?:file )?",
    "(?:Unable|Failed) to open (?:file )?",
    "Impossible to open ",
    "an export to ",
    "\\buses ",
    "output_(?:path|dir) ",
  ].join("|"),
  "giu",
);

/** A mark right after a name's ending says which one opened it. The first such mark is taken, so a
 *  quote inside the name does not cut it short. An apostrophe opens only where a word can begin. */
const OPENED_BY: Record<string, RegExp> = {
  "'": /(?<=^|[\s=(:[,])'/u,
  '"': /"/u,
  "`": /`/u,
  "”": /[“„]/u,
  "“": /„/u,
  "’": /(?<=^|[\s=(:[,])‘/u,
  "»": /«/u,
  "›": /‹/u,
};
/** An ending on its own names no file: "must end in .mp4 (got '.mov')". */
const ENDING_ALONE = /(?:\s|(?<=^|[\s=(:[,])['"`“„‘«‹(=[])$/u;

/** A lead into a name, for a text cut before the name ended. */
const LEAD_TO_NAME =
  /(?:Error opening (?:input|output)(?: file)? |Could not open (?:file )?|(?:Unable|Failed) to open (?:file )?|Impossible to open |an export to |\buses )/giu;

/** What the text goes on with after a quote that closes a value. An apostrophe or a quote inside a
 *  name is followed by the rest of the name instead. */
const GOES_ON =
  "$|[,;:!?]|\\.(?=\\s|$)|\\s*[)\\]}]|\\s+(?:->|\\(os error\\b|(?:is|was|has|can't|cannot|could|does|failed|not|for|with|as|to|in|which)(?!\\p{L}))";
const QUOTED = `'((?:[^'\\n]|'(?!${GOES_ON}))*)'`;
/** Our own texts that quote what the person or the assistant gave: a folder name has no ending. */
const QUOTED_VALUE = new RegExp(
  `(\\b(?:output_path|output_dir|uses|aborted:) |\\(got )${QUOTED}`,
  "gu",
);
const NAMED_VALUE = new RegExp(
  `${QUOTED}(?= (?:in your Downloads folder|could not be (?:drawn|made|decoded|read)))`,
  "gu",
);
/** Our own texts that open with the name they are about, which may have no ending: "'x' is offline". */
const OPENING_VALUE =
  /(?<=^|: |; )'([^\n]+?)'(?= (?:is|has|was|can't|cannot|could|failed)(?!\p{L}))/gu;

function label(value: string): string {
  const name = value.split(/[\\/]|%5C|%2F/i).pop() ?? "";
  const ending = LABELLED_ENDING.exec(name);
  return ending ? `[file].${ending[1].toLowerCase()}` : "[path]";
}

const knownNames = new Set<string>();
let longestFirst: string[] | null = null;
const MAX_KNOWN_NAMES = 5000;

/** The names of the project's own media and of an export's output, so a bare one is found whatever
 *  characters it has. Anything without an ending is left to the rules above. */
export function rememberPrivateNames(names: Iterable<unknown>): void {
  for (const value of names) {
    if (typeof value !== "string") continue;
    const name = (value.split(/[\\/]/).pop() ?? "").trim().normalize("NFC");
    if (name.length < 4 || !/\.[A-Za-z0-9]{1,8}$/.test(name) || knownNames.has(name)) continue;
    knownNames.add(name);
    if (knownNames.size > MAX_KNOWN_NAMES) knownNames.delete(knownNames.values().next().value!);
    longestFirst = null;
  }
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const fold = (s: string) => s.normalize("NFC").toLowerCase();
function encoded(s: string): string {
  try {
    return encodeURIComponent(s);
  } catch {
    return s; // half of a surrogate pair cannot be encoded
  }
}

function replaceKnownNames(line: string): string {
  let out = line;
  let folded = fold(out);
  longestFirst ??= [...knownNames].sort((a, b) => b.length - a.length);
  for (const name of longestFirst) {
    // As written, as macOS stores it, as a URL has it and as an ffmpeg filter escapes it.
    const forms = [
      name,
      name.normalize("NFD"),
      encoded(name),
      name.replace(/['\\:,;[\]]/g, "\\$&"),
    ];
    if (!forms.some((f) => folded.includes(fold(f)))) continue;
    out = out.replace(
      new RegExp(
        `(?<!${NAME_CHAR})(?:${forms.map(escapeRegExp).join("|")})(?!${NAME_CHAR})`,
        "giu",
      ),
      label(name),
    );
    folded = fold(out);
  }
  return out;
}

/** Our server, and the app's own pages and commands: a path there is a route. */
const OUR_HOST = /(?:^|\.)(?:artdaddy\.app|(?:tauri|ipc)\.localhost)(?::\d+)?$/i;

/** A web address's login: all up to the last "@" before its path, as a URL is read, a password with a
 *  raw "?" or "#" included. An "@" in the query or fragment of a server name is not one: a name with a
 *  dot, localhost or [::1], or any name, with or without a port, whose query starts as key=value. */
const LOGIN =
  /(:(?:\\*\/){2})(?!(?:[^\s/?#:@"<>.]*\.[^\s/?#:@"<>]*|localhost|\[[^\]\s]*\])(?::\d+)?[?#]|[^\s/?#:@"<>]+(?::\d+)?[?#][^\s/"<>@=]*=)[^\s/"<>]*@/giu;
const withoutLogins = (text: string) => text.replace(LOGIN, "$1");

/** A cut can leave the end of a login at the start of the line after it, and at the end of the line
 *  before it a server that may be a login's start. */
function scrubCutLogin(line: string, cutOpen: boolean, cutShort: boolean): string {
  const out = cutOpen ? line.replace(/^((?:\\*\/)*)[^\s/"<>]*@/, "$1") : line;
  if (!cutShort) return out;
  return out.replace(/(:(?:\\*\/){2})([^\s/"<>]*)$/, (all, slashes: string, server: string) =>
    OUR_HOST.test(server) ? all : slashes,
  );
}

/** A web address keeps its server. Our own server's route stays; anyone else's path can carry names. */
function scrubUrls(line: string): string {
  return line.replace(
    /\b(?:asset:\/\/|https?:\/\/asset\.localhost\b)[^\s'"<>]*|\b(https?:\/\/([^\s/'"<>()?#]+))([/?#][^\s'"<>()]*)/giu,
    (whole, origin: string | undefined, host: string | undefined, rest: string | undefined) => {
      if (origin === undefined) return "[url]";
      if (OUR_HOST.test(host!)) return `${origin}${rest!.split("?")[0]}`;
      return rest === "/" ? whole : `${origin}/[path]`;
    },
  );
}

/** A request's address for an error's trail, under the same rule. A file on this PC is not named at all,
 *  and no address keeps a file's name or a login. */
export function scrubPrivateUrl(url: string): string {
  if (/^(?:asset:|file:|https?:\/\/asset\.localhost\b)/i.test(url)) return "[url]";
  if (/^https?:/i.test(url)) {
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      return "[url]";
    }
    if (!OUR_HOST.test(parsed.host))
      return `${parsed.origin}/${parsed.pathname === "/" ? "" : "[path]"}`;
  }
  return withoutLogins(url).replace(
    new RegExp(`[^/?#]*\\.(${FILE_ENDINGS})(?=$|[?#])`, "i"),
    (name, ending: string) =>
      ending.toLowerCase() === "json" ? name : `[file].${ending.toLowerCase()}`,
  );
}

/** Where the path that starts at `start` ends, looking no further than `limit`. */
function pathEnd(line: string, start: number, limit: number): number {
  let region = line.slice(start, limit);
  if (/^[^\s'"]*(?:%5C|%2F|%3A)/i.test(region)) {
    const stop = region.search(/[\s'"]/);
    return start + (stop < 0 ? region.length : stop);
  }
  if (/^(?:file:[\\/]*)?[A-Za-z]\\*:|^\\/i.test(region)) {
    const illegal = region.search(/["<|]|(?<!-)>/); // an arrow to the next name stays
    if (illegal >= 0) region = region.slice(0, illegal);
  }
  const endings = [...region.matchAll(PATH_ENDING)].map((m) => ({
    at: m.index,
    end: m.index + m[0].length,
  }));
  for (let i = 0; i < endings.length; i++) {
    const { end } = endings[i];
    if (!AFTER_A_PATH.test(region.slice(end))) continue;
    // A folder can carry an ending too: a separator before the next one says the path goes on.
    if (i + 1 < endings.length && /[\\/]/.test(region.slice(end, endings[i + 1].at))) continue;
    return start + end;
  }
  if (endings.length) return start + endings[endings.length - 1].end;
  const closer = CLOSER[line[start - 1] ?? ""];
  let quote = "";
  if (closer)
    quote = /['"’]/.test(closer)
      ? `|${closer}(?=${GOES_ON})`
      : `|${escapeRegExp(closer)}(?!${NAME_CHAR})`;
  const stops = new RegExp(`:(?=\\s|$)| -> | \\(os error\\b${quote}`, "gu");
  let end = region.length;
  for (const stop of region.matchAll(stops)) {
    if (/\\|\p{L}\/\p{L}/u.test(region.slice(stop.index + stop[0].length))) continue;
    end = stop.index;
    break;
  }
  return start + region.slice(0, end).replace(/[\s.,;:]+$/, "").length;
}

function scrubPathsIn(line: string): string {
  const starts = [...line.matchAll(PATH_START)].map((m) => m.index);
  let out = "";
  let done = 0;
  for (let i = 0; i < starts.length; i++) {
    const start = starts[i];
    if (start < done) continue;
    const end = pathEnd(line, start, starts[i + 1] ?? line.length);
    if (end <= start) continue;
    out += line.slice(done, start) + label(line.slice(start, end));
    done = end;
  }
  return out + line.slice(done);
}

/** A name with no folder before it, which ffmpeg and our own texts both print. */
function scrubBareNames(line: string, cutOpen: boolean): string {
  let out = line;
  let from = 0;
  for (;;) {
    BARE_ENDING.lastIndex = from;
    const found = BARE_ENDING.exec(out);
    if (!found) return out;
    const head = out.slice(0, found.index);
    const end = found.index + found[0].length;
    if (!head || ENDING_ALONE.test(head)) {
      from = end;
      continue;
    }
    let start = 0;
    for (const m of head.matchAll(BEFORE_A_NAME)) start = m.index + m[0].length;
    // After a cut, with none of our words before it, a quote may sit inside the name: keep none of it.
    const opened = cutOpen && !start ? null : OPENED_BY[out[end] ?? ""]?.exec(head.slice(start));
    if (opened) start += opened.index + 1;
    start = head.length - head.slice(start).trimStart().length;
    const stem = head.slice(start);
    if (/\[(?:file|path)\]$/.test(stem) || !/[\p{L}\p{N}]/u.test(stem)) {
      from = end;
      continue;
    }
    const replacement = `[file]${found[0].toLowerCase()}`;
    out = out.slice(0, start) + replacement + out.slice(end);
    from = start + replacement.length;
  }
}

/** The start of a line that follows a cut can be the rest of a path the cut went through. */
function scrubCutStart(line: string, headWasMidPath: boolean): string {
  const first = line.search(PATH_START);
  const colon = line.indexOf(": ");
  const next = first < 0 ? line.length : first;
  const limit = colon < 0 ? next : Math.min(colon, next);
  const chunk = line.slice(0, limit);
  // A digit beside the slash counts when a file's ending shows it is a path, not "#0:0/libx264".
  const separated =
    /\\|\p{L}\/\p{L}|^\/[^\s/]{2,}/u.test(chunk) ||
    (/\p{N}\/\p{L}|\p{L}\/\p{N}/u.test(chunk) && chunk.search(PATH_ENDING) >= 0);
  if (!chunk || (!separated && !headWasMidPath)) return line;
  if (limit === colon) return label(chunk) + line.slice(limit);
  if (!separated && chunk.search(PATH_ENDING) < 0) return line;
  const end = pathEnd(line, 0, next);
  return label(line.slice(0, end)) + line.slice(end);
}

/** The end of a line a cut follows can be the start of a name with nothing yet to show it. */
function scrubCutEnd(line: string): string {
  let at = -1;
  for (const m of line.matchAll(LEAD_TO_NAME)) at = m.index + m[0].length;
  const quote = /(?:^|[\s=(:[])'(?:[^']|'(?=[\p{L}\p{N}]))*$/u.exec(line);
  if (quote) {
    const open = line.indexOf("'", quote.index) + 1;
    if (at < 0 || open < at) at = open;
  }
  if (at < 0) return line;
  const rest = line.slice(at);
  if (!rest || /: |\[(?:file|path)\]|^\[[a-z]*$/.test(rest)) return line;
  return `${line.slice(0, at)}[path]`;
}

/** Where one statement ends and the next begins: a line, the middle cut of an older report, and the
 *  last lines of a worker as the app process joins them (src-tauri/src/jobs/stream.rs). */
const STATEMENT_BREAK = /(\r\n|\r|\n| \.\.\. |; stderr: | \| )/;
/** The line that stands where a long text was cut (tools/command.ts, tools/jobSupervisor.ts). */
const CUT_LINE = /^…\[\d+ (?:chars|bytes) elided\]…$/;

/** The longest text looked at, at each end: a report keeps far less. */
const MAX_LOOKED_AT = 20_000;

/** `text` without the person's file names, folders, user name and web logins. Run it BEFORE the text is
 *  cut to a report's bound; it is also safe on a text that was cut before (by an older version too). */
export function scrubPrivateText(text: string): string {
  if (!text) return "";
  const noLogins = withoutLogins(text); // before the middle is left out, which could split one
  const whole =
    noLogins.length <= 2 * MAX_LOOKED_AT
      ? noLogins
      : `${noLogins.slice(0, MAX_LOOKED_AT)} ... ${noLogins.slice(-MAX_LOOKED_AT)}`;
  const parts = whole.split(STATEMENT_BREAK);
  let midPath = false;
  for (let i = 0; i < parts.length; i += 2) {
    const front = parts[i].startsWith("...") ? "..." : "";
    const back = parts[i].length > front.length && parts[i].endsWith("...") ? "..." : "";
    let line = parts[i].slice(front.length, parts[i].length - back.length);
    if (CUT_LINE.test(line)) continue;
    const cutOpen = !!front || parts[i - 1] === " ... " || CUT_LINE.test(parts[i - 2] ?? "");
    const cutShort = !!back || parts[i + 1] === " ... " || CUT_LINE.test(parts[i + 2] ?? "");
    line = scrubUrls(replaceKnownNames(scrubCutLogin(line, cutOpen, cutShort)));
    if (cutOpen) line = scrubCutStart(line, midPath);
    line = scrubPathsIn(line)
      .replace(QUOTED_VALUE, (all, lead: string, value: string) =>
        /^\.[A-Za-z0-9]{1,8}$/.test(value) ? all : `${lead}'${label(value)}'`,
      )
      .replace(NAMED_VALUE, (_all, value: string) => `'${label(value)}'`)
      .replace(OPENING_VALUE, (_all, value: string) => `'${label(value)}'`);
    line = scrubBareNames(line, cutOpen);
    midPath = false;
    if (cutShort) {
      line = scrubCutEnd(line);
      midPath = /\[(?:path|file)\](?:\.[a-z0-9]+)?$/.test(line);
    }
    parts[i] = front + line + back;
  }
  return parts.join("");
}
