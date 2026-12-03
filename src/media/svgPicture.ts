// The rules of an SVG picture: how big a file may be, how much drawing it may come to, and how large its picture is
// drawn. Pure (no DOM, no store), so the import door, the drawer (media/svgDraw.ts) and the tests read the same rules.
//
// An SVG is a program for a picture, not a picture: it can carry scripts, link files on the computer or the web, and a
// few kilobytes of it can ask for billions of shapes. So it is drawn ONCE, in the web view, as an image, which runs no
// script and fetches nothing (media/svgDraw.ts), into a PNG that every consumer reads instead (media/stillPicture.ts).
// ffmpeg never reads the SVG itself: the macOS ffmpeg has no SVG decoder at all.
import { extOf } from "./formats";

/** True for an SVG file, by its name. */
export function isSvgStill(nameOrPath: string): boolean {
  return extOf(nameOrPath) === "svg";
}

/** The largest SVG file ArtDaddy takes. A logo or an icon is kilobytes; a big map, or a drawing with a photo inside
 *  it, a few megabytes. */
export const SVG_MAX_BYTES = 16 * 1024 * 1024;
/** The picture's long edge is drawn at least this long, so a 24-pixel icon is still sharp on a 1080p canvas... */
export const SVG_MIN_EDGE = 1024;
/** ...and at most this long, so nothing asks for a canvas a GPU cannot hold. */
export const SVG_MAX_EDGE = 4096;
/** The most elements a drawing may come to once every <use> in it is copied out. */
export const SVG_MAX_ELEMENTS = 200_000;
/** A stated size past this many pixels on either edge is no picture's size. */
export const SVG_MAX_STATED_EDGE = 1_000_000;
/** How much the XML entities a file declares may add to it once they are written out. */
export const SVG_MAX_ENTITY_GROWTH = 1024 * 1024;
/** The most XML entities a file may declare. */
const MAX_ENTITIES = 1000;

/** Why an SVG cannot be used, in words for the person who brought it in, and whether it is a matter of size (an import
 *  refused for it is reported as `image_too_large`) rather than a damaged or unusable file. */
export interface SvgProblem {
  why: string;
  tooBig: boolean;
}

const mb = (bytes: number): string => (bytes / (1024 * 1024)).toFixed(1);

/** A file over SVG_MAX_BYTES. */
export function svgTooBig(bytes: number): SvgProblem {
  return {
    why: `it is ${mb(bytes)} MB, and an SVG picture can be at most ${mb(SVG_MAX_BYTES)} MB`,
    tooBig: true,
  };
}

export const SVG_TOO_MANY: SvgProblem = {
  why: `it has more than ${SVG_MAX_ELEMENTS.toLocaleString("en-US")} shapes, too many to draw`,
  tooBig: true,
};
export const SVG_TOO_MUCH_WORK: SvgProblem = {
  why: "its shapes repeat one another so many times that it would take too long to draw",
  tooBig: true,
};
export const SVG_TEXT_GROWS: SvgProblem = {
  why: "it repeats its own text so many times that it would grow too large to draw",
  tooBig: true,
};
export const SVG_READS_OUTSIDE: SvgProblem = {
  why: "it asks to read other files as it is opened, which ArtDaddy does not allow",
  tooBig: false,
};
export const SVG_DAMAGED: SvgProblem = {
  why:
    "it is damaged or is not really an SVG picture. Use a complete copy, or save it again from the app that " +
    "made it",
  tooBig: false,
};
export const SVG_NESTED: SvgProblem = {
  why: "it has another SVG picture or a style sheet written inside it, which ArtDaddy does not draw",
  tooBig: false,
};
/** A file whose name or type says SVG while what is in it is something else (an error page saved under the picture's
 *  name, a photo renamed). */
export const SVG_NOT_ONE: SvgProblem = {
  why: "it is named as an SVG picture, but what is in it is not one",
  tooBig: false,
};
/** A file that starts as an SVG does, with XML's notes (svgByContent), and turns out not to be one. */
export const SVG_OPENS_LIKE_ONE: SvgProblem = {
  why: "it starts like an SVG picture, but what is in it is not one",
  tooBig: false,
};
/** A file that starts as an SVG does, with notes too long to see past in its first bytes, and is larger than an SVG may
 *  be, so whatever it turns out to be, ArtDaddy cannot use it. */
export function svgTooBigToTell(bytes: number): SvgProblem {
  return {
    why:
      `it starts like an SVG picture, and at ${mb(bytes)} MB it is larger than an SVG picture can be ` +
      `(at most ${mb(SVG_MAX_BYTES)} MB)`,
    tooBig: true,
  };
}
export const SVG_UNDRAWABLE: SvgProblem = {
  why: "it could not be drawn as a picture",
  tooBig: false,
};

/** The text of an SVG file, in the encoding it says it is in: a byte-order mark, else its XML declaration, else UTF-8.
 *  Never throws: bytes that do not decode come out as replacement characters, and the parser then refuses them. */
export function svgTextOf(bytes: Uint8Array): string {
  const decode = (label: string, from = 0): string | null => {
    try {
      return new TextDecoder(label).decode(bytes.subarray(from));
    } catch {
      return null; // a label this platform does not know
    }
  };
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) return decode("utf-8", 3) ?? "";
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return decode("utf-16le", 2) ?? "";
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return decode("utf-16be", 2) ?? "";
  let head = "";
  for (let i = 0; i < Math.min(bytes.length, 256); i++) head += String.fromCharCode(bytes[i]);
  const declared = /^\s*<\?xml[^>]*?\bencoding\s*=\s*["']([A-Za-z0-9._:-]+)["']/.exec(head)?.[1];
  return (declared ? decode(declared.toLowerCase()) : null) ?? decode("utf-8") ?? "";
}

/** What a file's first bytes say it is: `svg` when its first element is `<svg>` (any prefix), after what XML lets come
 *  before it (a declaration, comments, processing instructions, a DOCTYPE); `not-svg` when anything else comes first;
 *  `unknown` when the bytes end before the first element's name does, which only bytes that are not the `whole` file
 *  can. This is what decides whether a file is an SVG, never its name or its type, which a caller chooses. */
export function svgSniff(bytes: Uint8Array, whole: boolean): "svg" | "not-svg" | "unknown" {
  const open = whole ? "not-svg" : "unknown";
  const text = svgTextOf(bytes);
  const { root } = prolog(text);
  if (root === ENDS) return open;
  if (root === NOT_MARKUP) return "not-svg";
  NAME.lastIndex = root + 1;
  const name = NAME.exec(text)![0];
  if (root + 1 + name.length >= text.length) return open; // the name may go on past these bytes
  return name.slice(name.indexOf(":") + 1) === "svg" ? "svg" : "not-svg";
}

/** How a door tells, from what is in a file, whether it is an SVG (svgSniff): from its `head` (its first bytes, which
 *  hold all of it when they are `size` long), and when its opening notes run past those, from all of it, which
 *  `readAll` reads. Nothing ArtDaddy takes but an SVG opens with XML's notes, so a file whose notes run past its head
 *  is an SVG or nothing ArtDaddy can use: refused (a problem) when it is larger than an SVG may be, or when all of it
 *  shows it is not one. `bytes` is all of it, when it had to be read. */
export async function svgByContent(
  head: Uint8Array,
  size: number,
  readAll: () => Promise<Uint8Array>,
): Promise<{ sniff: "svg" | "not-svg"; bytes: Uint8Array | null } | SvgProblem> {
  const first = svgSniff(head, head.length >= size);
  if (first !== "unknown") return { sniff: first, bytes: null };
  if (size > SVG_MAX_BYTES) return svgTooBigToTell(size);
  const bytes = await readAll();
  return svgSniff(bytes, true) === "svg" ? { sniff: "svg", bytes } : SVG_OPENS_LIKE_ONE;
}

/** The characters XML counts as white space. */
const XML_SPACE = new Set([0x20, 0x09, 0x0a, 0x0d]);
/** An element's name, as far as telling it from what follows it. */
const NAME = /[^\s/>]*/y;

/** Where `close`, looked for from `from`, ends, or -1. */
function after(text: string, close: string, from: number): number {
  const at = text.indexOf(close, from);
  return at === -1 ? -1 : at + close.length;
}

/** `prolog`'s root when the text ends before its first element... */
const ENDS = -1;
/** ...and when something that is not markup comes first. */
const NOT_MARKUP = -2;

interface Subset {
  /** The declarations between the DOCTYPE's brackets. */
  body: string;
  /** Where the DOCTYPE ends: the rest of the file is the document. */
  end: number;
}

/** What comes before an XML text's first element, read as an XML reader reads it: white space, a declaration,
 *  comments, processing instructions and one DOCTYPE. `root` is where the first element's `<` is (or ENDS or
 *  NOT_MARKUP); `subset` the DOCTYPE's internal subset, when it has one. The import door's sniff and the entity check
 *  read the same DOCTYPE through this, the one the parser reads: not text that only looks like one, inside a comment. */
function prolog(text: string): { root: number; subset: Subset | null } {
  let subset: Subset | null = null;
  let doctype = false;
  let i = 0;
  for (;;) {
    while (XML_SPACE.has(text.charCodeAt(i))) i++;
    if (i >= text.length) return { root: ENDS, subset };
    if (text[i] !== "<") return { root: NOT_MARKUP, subset };
    let end: number;
    if (text.startsWith("<?", i)) end = after(text, "?>", i + 2);
    else if (text.startsWith("<!--", i)) end = after(text, "-->", i + 4);
    else if (!doctype && text.startsWith("<!DOCTYPE", i)) {
      // A second DOCTYPE is no XML's: it is taken as the first element, which is not an SVG.
      doctype = true;
      const d = doctypeAt(text, i);
      end = d ? d.end : -1;
      if (d && d.body !== null) subset = { body: d.body, end: d.end };
    } else return { root: i, subset };
    if (end === -1) return { root: ENDS, subset };
    i = end;
  }
}

/** The DOCTYPE that starts at `at`: where it ends (just past its `>`) and the body of its internal subset (null when it
 *  has none), stepping over quoted literals, and over the comments and processing instructions of its subset, whose
 *  text may hold `]`s and `>`s of their own. Null when the text ends first. */
function doctypeAt(text: string, at: number): { end: number; body: string | null } | null {
  let open = -1; // where the subset's body starts, once its `[` is read
  let body: string | null = null;
  for (let i = at + 9; ;) {
    const c = text[i];
    if (c === undefined) return null;
    const inSubset = open >= 0 && body === null;
    if (c === '"' || c === "'") i = after(text, c, i + 1);
    else if (inSubset && text.startsWith("<!--", i)) i = after(text, "-->", i + 4);
    else if (inSubset && text.startsWith("<?", i)) i = after(text, "?>", i + 2);
    else if (c === ">" && !inSubset) return { end: i + 1, body };
    else {
      if (c === "[" && open < 0) open = i + 1;
      else if (c === "]" && inSubset) body = text.slice(open, i);
      i++;
    }
  }
}

/** True for the first character of an XML name, as far as telling a start tag from the rest goes. */
function nameStart(code: number): boolean {
  return (
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x5f ||
    code === 0x3a ||
    code >= 0x80
  );
}

const ENTITY_REF = /&([A-Za-z_:][\w.:-]*);/g;

/** What a file's declared XML entities would grow it to, and whether it declares any that read from outside it. A
 *  "billion laughs" file declares ten entities that each repeat the one before ten times: a few hundred bytes that
 *  write out to gigabytes before anything is drawn. */
function entityProblem(text: string): SvgProblem | null {
  const { subset } = prolog(text);
  if (!subset) return null;
  const values = new Map<string, string>();
  const decl = /<!ENTITY\s+(%\s+)?([^\s"']+)\s*(?:"([^"]*)"|'([^']*)'|(\w+))/g;
  let count = 0;
  for (let m = decl.exec(subset.body); m; m = decl.exec(subset.body)) {
    // A parameter entity, or one whose value is another file (SYSTEM / PUBLIC): the XML reader would go looking.
    if (m[1] || m[5] !== undefined) return SVG_READS_OUTSIDE;
    if (++count > MAX_ENTITIES) return SVG_TEXT_GROWS;
    if (!values.has(m[2])) values.set(m[2], m[3] ?? m[4] ?? "");
  }
  if (!values.size) return null;
  // The written-out length of each entity, its references to the others written out too. One that reaches itself
  // grows without end.
  const length = new Map<string, number>();
  const open = new Set<string>();
  const measure = (name: string): number => {
    const known = length.get(name);
    if (known !== undefined) return known;
    if (open.has(name)) return Infinity;
    open.add(name);
    const value = values.get(name)!;
    let total = value.length;
    for (const ref of value.matchAll(ENTITY_REF)) {
      if (!values.has(ref[1])) continue;
      total += measure(ref[1]) - ref[0].length;
      if (total > SVG_MAX_ENTITY_GROWTH) break;
    }
    open.delete(name);
    length.set(name, total);
    return total;
  };
  let growth = 0;
  for (const ref of text.slice(subset.end).matchAll(ENTITY_REF)) {
    if (!values.has(ref[1])) continue;
    growth += measure(ref[1]);
    if (!(growth <= SVG_MAX_ENTITY_GROWTH)) return SVG_TEXT_GROWS;
  }
  return null;
}

/** What can be told of an SVG from its text alone, before anything parses it: more elements than may be drawn, or
 *  XML entities that grow it past what may be drawn or read other files. Null when the text is fine to parse. */
export function svgTextProblem(text: string): SvgProblem | null {
  let tags = 0;
  for (let i = text.indexOf("<"); i >= 0; i = text.indexOf("<", i + 1)) {
    if (nameStart(text.charCodeAt(i + 1)) && ++tags > SVG_MAX_ELEMENTS) return SVG_TOO_MANY;
  }
  return entityProblem(text);
}

/** Text as a browser reads a link written in it: CSS escapes decoded (a style sheet, a `style` attribute and every
 *  presentation attribute are CSS; decoding them anywhere else only makes the check stricter) and the tabs and line
 *  breaks a link loses taken out. */
export function asLinkRead(text: string): string {
  return text
    .replace(
      /\\(?:([0-9A-Fa-f]{1,6})[ \t\r\n\f]?|([\s\S]))/g,
      (_m, hex: string | undefined, ch: string | undefined) => {
        if (hex === undefined) return ch ?? "";
        const code = parseInt(hex, 16);
        return code === 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)
          ? "\uFFFD"
          : String.fromCodePoint(code);
      },
    )
    .replace(/[\t\n\r\f]/g, "");
}

/** A `data:` link (not the tail of another scheme's name, as in `metadata:`), and the kind of thing it says it holds. */
const DATA_LINK = /(?<![A-Za-z0-9+.-])data:([^,;]*)/gi;
/** A kind as a link names it, `type/subtype`. A link that names none holds plain text. */
const KIND = /^[a-z0-9!#$%&'*+.^_`|~-]+\/[a-z0-9!#$%&'*+.^_`|~-]+$/;

/** Kinds a browser only ever draws as pixels or reads as a font: any picture but an SVG, any font, plain text and
 *  plain bytes. */
function isInertKind(kind: string): boolean {
  if (kind.startsWith("image/")) return !kind.startsWith("image/svg") && !kind.endsWith("+xml");
  return (
    kind.startsWith("font/") ||
    kind.startsWith("application/font-") ||
    kind.startsWith("application/x-font-") ||
    kind === "application/vnd.ms-fontobject" ||
    kind === "application/octet-stream" ||
    kind === "text/plain"
  );
}

/** Whether `text`, an attribute's value or a style sheet, links a document written into the file itself: a `data:`
 *  link to another SVG, any XML, a style sheet, HTML, or anything else that is not a picture of its own pixels or a
 *  font. Measured in the Chromium the app ships and in WebKit, such a link is loaded and drawn (as an image, a mask, a
 *  filter, a fill, or more style) with none of the checks here seeing into it, however it is written: with CSS escapes,
 *  or with tabs and line breaks the browser drops. Percent escapes in the kind are decoded too, in case an engine does. */
export function linksDocument(text: string): boolean {
  for (const m of asLinkRead(text).matchAll(DATA_LINK)) {
    const kind = m[1]
      .replace(/%([0-9A-Fa-f]{2})/g, (_m, hex: string) => String.fromCharCode(parseInt(hex, 16)))
      .trim()
      .toLowerCase();
    if (KIND.test(kind) && !isInertKind(kind)) return true;
  }
  return false;
}

/** CSS pixels per unit, at 96 per inch; `em` and `ex` at the default 16-pixel font. */
const PX_PER_UNIT: Readonly<Record<string, number>> = {
  "": 1,
  px: 1,
  pt: 96 / 72,
  pc: 16,
  in: 96,
  cm: 96 / 2.54,
  mm: 96 / 25.4,
  q: 96 / 101.6,
  em: 16,
  ex: 8,
};

/** An SVG length (`12`, `12px`, `210mm`, `1.5in`) in CSS pixels, or null for a percentage (relative to nothing a lone
 *  picture has), a unit it does not know, or a size that is not above zero. */
export function svgLengthPx(value: string | null | undefined): number | null {
  if (value == null) return null;
  const m = /^\s*([+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)\s*([A-Za-z%]*)\s*$/.exec(value);
  if (!m) return null;
  const factor = PX_PER_UNIT[m[2].toLowerCase()];
  if (factor === undefined) return null;
  const px = Number(m[1]) * factor;
  return Number.isFinite(px) && px > 0 ? px : null;
}

/** The width and height of a `viewBox` ("minX minY width height"), or null when it is not a usable one. */
export function svgViewBox(value: string | null | undefined): { w: number; h: number } | null {
  if (value == null) return null;
  const parts = value.trim().split(/[\s,]+/);
  if (parts.length !== 4) return null;
  const [x, y, w, h] = parts.map(Number);
  if (![x, y, w, h].every(Number.isFinite) || !(w > 0) || !(h > 0)) return null;
  return { w, h };
}

/** The size an SVG says it is, in CSS pixels: its width and height; one of them and its viewBox's shape; its viewBox
 *  alone; else the 300 x 150 a browser gives a picture that states no size. */
export function svgOwnSize(root: {
  width?: string | null;
  height?: string | null;
  viewBox?: string | null;
}): { w: number; h: number } {
  const w = svgLengthPx(root.width);
  const h = svgLengthPx(root.height);
  if (w !== null && h !== null) return { w, h };
  const box = svgViewBox(root.viewBox);
  if (box) {
    if (w !== null) return { w, h: (w * box.h) / box.w };
    if (h !== null) return { w: (h * box.w) / box.h, h };
    return { w: box.w, h: box.h };
  }
  return { w: w ?? 300, h: h ?? 150 };
}

/** A stated size no picture has, or null. */
export function svgSizeProblem(own: { w: number; h: number }): SvgProblem | null {
  if (own.w <= SVG_MAX_STATED_EDGE && own.h <= SVG_MAX_STATED_EDGE) return null;
  const px = (n: number): string => Math.round(n).toLocaleString("en-US");
  return {
    why: `it is set to draw at ${px(own.w)} x ${px(own.h)} pixels, far larger than any picture`,
    tooBig: true,
  };
}

/** The size the picture is drawn at: the SVG's own size, scaled so its long edge is at least SVG_MIN_EDGE and at most
 *  SVG_MAX_EDGE pixels, its shape kept. A short edge never rounds away to nothing. */
export function svgDrawSize(own: { w: number; h: number }): { width: number; height: number } {
  const long = Math.max(own.w, own.h);
  const scale =
    long < SVG_MIN_EDGE ? SVG_MIN_EDGE / long : long > SVG_MAX_EDGE ? SVG_MAX_EDGE / long : 1;
  const edge = (n: number): number => Math.min(SVG_MAX_EDGE, Math.max(1, Math.round(n * scale)));
  return { width: edge(own.w), height: edge(own.h) };
}

/** How many elements a drawing comes to once every <use> in it is copied out: each element once, and a <use> also
 *  everything the element it points at comes to. Counted only until it passes `limit`, so a file of a few kilobytes
 *  that asks for billions costs no more than that to judge. A <use> that leads back to itself counts nothing, as a
 *  browser draws nothing for it. `kids` gives an element's children, `uses` the element a <use> points at (or null). */
export function drawnElementCount<T>(
  root: T,
  kids: (node: T) => Iterable<T>,
  uses: (node: T) => T | null,
  limit = SVG_MAX_ELEMENTS,
): number {
  const cap = limit + 1;
  const memo = new Map<T, number>();
  const open = new Set<T>();
  const depsOf = (node: T): T[] => {
    const deps = [...kids(node)];
    const target = uses(node);
    if (target !== null) deps.push(target);
    return deps;
  };
  // Depth first without recursion: a chain of a hundred thousand <use>s must not run out of stack.
  const stack: { node: T; deps: T[]; next: number }[] = [
    { node: root, deps: depsOf(root), next: 0 },
  ];
  open.add(root);
  while (stack.length) {
    const top = stack[stack.length - 1];
    if (top.next < top.deps.length) {
      const dep = top.deps[top.next++];
      if (memo.has(dep) || open.has(dep)) continue;
      open.add(dep);
      stack.push({ node: dep, deps: depsOf(dep), next: 0 });
      continue;
    }
    let total = 1;
    for (const dep of top.deps) {
      total += memo.get(dep) ?? 0; // still open: a loop back into the chain, drawn as nothing
      if (total >= cap) {
        total = cap;
        break;
      }
    }
    memo.set(top.node, total);
    open.delete(top.node);
    stack.pop();
  }
  return memo.get(root) ?? 1;
}
