// The rules of an SVG picture: how big a file may be, how much drawing it may come to, how long its drawing may take,
// and how large its picture is drawn. Pure (no DOM, no store), so the import door, the drawer (media/svgDraw.ts) and the
// tests read the same rules.
//
// An SVG is a program for a picture, not a picture: it can carry scripts, link files on the computer or the web, and a
// few kilobytes of it can ask for billions of shapes, or for minutes of filters and layers. So it is drawn ONCE, in the
// web view, as an image, which runs no script and fetches nothing (media/svgDraw.ts), into a PNG that every consumer
// reads instead (media/stillPicture.ts), once what the drawing comes to and how long it takes are known to be within
// bounds. ffmpeg never reads the SVG itself: the macOS ffmpeg has no SVG decoder at all.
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
/** The most work a drawing's effects may come to, in steps of a filter over the shape it is drawn on: each step once
 *  every time it is worked out (a step read twice is worked out twice: Chromium stalls on 33 steps that each read the
 *  one before twice, 2^32), a convolution once for each cell of its kernel and a noise once for each octave (in WebKit,
 *  15 s for a kernel of 1,000 x 1,000 and 13.7 s for 100,000 octaves, though only a 64-pixel trial was drawn), and each
 *  drawing through a filter as many times over as its region is larger than its shape (filterRegionShare). A drop
 *  shadow is five, and a design tool's card with five shadows on it 37. */
export const SVG_MAX_EFFECT_WORK = 100_000;
/** The most blurs one drawing through a filter may take, each worked out anew wherever it is read. Past 1,024 pixels
 *  Chromium blurs at several times the cost per pixel the trial drawings below it show: 30 blurs in a row took 7.1 s at
 *  4,096 pixels where trials up to 1,024 predicted 3.6 s, and 90 took 28 s; 16 took 3.1 s where they predicted 2.6 s.
 *  A design tool's card with ten shadows on it blurs ten times. */
export const SVG_MAX_BLURS = 16;
/** How deep see-through, filtered, masked and clipped layers may sit inside one another. Each is drawn aside and laid
 *  over what is below; a design tool nests a handful, and Chromium stalls on 3,000. */
export const SVG_MAX_LAYER_DEPTH = 64;
/** How long the drawing of the picture is let take, as two small trial drawings predict it. A picture that would take
 *  longer is drawn smaller, down to SVG_MIN_EDGE, or not at all (planDrawing). */
export const SVG_DRAW_BUDGET_MS = 5000;
/** Trial drawings, each this share of the picture's full size on each edge, smallest first, so the first costs next to
 *  nothing however heavy the picture is, and each is drawn only while what the ones before predict of it stays within
 *  SVG_TRIAL_LIMIT_MS. The last two drawn tell how the drawing grows (drawPlan): the closer they come to the full size,
 *  the less a few milliseconds of a busy computer weigh in what they predict of it (from trials at an eighth and a
 *  quarter, 10 ms more of the second reads as 0.7 s more of the full drawing; at a quarter and a half, as 0.09 s), so a
 *  picture that draws at once is not refused for them. */
export const SVG_TRIALS = [1 / 64, 1 / 32, 1 / 16, 1 / 8, 1 / 4, 1 / 2] as const;
/** The longest a trial drawing is let take, as predicted before it is drawn. */
export const SVG_TRIAL_LIMIT_MS = 2000;
/** How long, at least, a trial is drawn again and again, its time on average kept, before the trials may say a picture
 *  cannot be drawn in time. A busy or slow computer stops the web view now and then, for a tenth of a second or more
 *  (Chromium slowed twelve times over: 0.1 to 0.65 s), and one stop inside one trial of a few milliseconds predicts a
 *  drawing hundreds of times longer than it is: that is how GitHub's macOS 15 runner refused a card with five shadows
 *  (art-daddy/backlog#423). Drawn this long, the stops count as often as they come, which is what a long drawing pays. */
export const SVG_STEADY_MS = 250;
/** The drawing every computer is timed on to tell how much more slowly than the PC these times were set on it draws right
 *  now: plain shapes, see-through and shaded, which WebKit draws anew at every size asked (unlike a filter, which it keeps:
 *  media/svgDraw.ts PreparedSvg). SVG_YARDSTICK_EDGE pixels square. */
export const SVG_YARDSTICK_EDGE = 256;
export const SVG_YARDSTICK =
  `<svg xmlns="http://www.w3.org/2000/svg" width="${SVG_YARDSTICK_EDGE}" height="${SVG_YARDSTICK_EDGE}" ` +
  `viewBox="0 0 256 256"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" ` +
  `stop-color="#3a8"/><stop offset="1" stop-color="#e74"/></linearGradient></defs><g opacity=".9">` +
  Array.from(
    { length: 48 },
    (_, i) =>
      `<circle cx="${20 + (i % 8) * 31}" cy="${20 + Math.floor(i / 8) * 43}" r="28" fill="url(#g)" ` +
      `fill-opacity=".6" stroke="#123" stroke-width="3"/>`,
  ).join("") +
  `</g></svg>`;
/** How long one drawing of SVG_YARDSTICK takes on the PC the times here were set on (a laptop with an AMD Ryzen 7 PRO
 *  7840U), in the slower of the web views it was measured in: WebKit 5 ms, Chromium 3.4 ms (5 Dec 2026). */
export const SVG_YARDSTICK_MS = 5;
/** On a computer that draws more slowly than that PC, the drawing at the smallest size may take as many times
 *  SVG_DRAW_BUDGET_MS as the computer is slower, up to this many: a picture that draws within the time there is drawn in
 *  up to 20 s on a computer four times slower, not refused. What a computer slower still cannot draw within 20 s is
 *  refused in words that say it is the computer (SVG_DRAWS_SLOWLY), and nothing at all, a file made to take long
 *  included, holds the smallest drawing longer than that. */
export const SVG_MAX_SLOWNESS = 4;
/** How long the browser is let take to read the SVG before a stroke of it is drawn. */
export const SVG_DECODE_LIMIT_MS = 10_000;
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
export const SVG_EFFECTS_TOO_LONG: SvgProblem = {
  why: "its effects ask for so much work that it would take too long to draw",
  tooBig: true,
};
export const SVG_TOO_DEEP: SvgProblem = {
  why: "it stacks so many see-through, masked or filtered layers inside one another that it would take too long to draw",
  tooBig: true,
};
export const SVG_TOO_SLOW: SvgProblem = {
  why: "it would take too long to draw, even at the smallest size a picture is drawn at",
  tooBig: true,
};
/** A picture refused because this computer draws too slowly right now (planDrawing), not because the file asks too much:
 *  the PC the times were set on would draw it in time. */
export const SVG_DRAWS_SLOWLY: SvgProblem = {
  why:
    "this computer is drawing too slowly right now to finish it in time. Try again when the computer is " +
    "less busy",
  tooBig: false,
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

/** A drawing as the checks walk it: each node's children, and what else drawing the node draws, with how many times (a
 *  <use> its target once, a marker once at each corner of a line, a filter its last step). */
export interface DrawGraph<T> {
  kids(node: T): Iterable<T>;
  refs(node: T): Iterable<readonly [T, number]>;
}

/** Walk `graph` from `root` depth first without recursion (a chain of a hundred thousand references must not run out
 *  of stack), working out `value` for each node from what it draws once all of that has its own. A node reached again
 *  while it is still being worked out is a reference that leads back into itself: a browser draws nothing for one, so
 *  `value` is not given it. */
function walk<T>(
  root: T,
  graph: DrawGraph<T>,
  value: (node: T, deps: readonly (readonly [number, number])[]) => number,
): number {
  type Dep = readonly [T, number];
  const memo = new Map<T, number>();
  const open = new Set<T>();
  const depsOf = (node: T): Dep[] => {
    const deps: Dep[] = [];
    for (const kid of graph.kids(node)) deps.push([kid, 1]);
    for (const ref of graph.refs(node)) if (ref[1] > 0) deps.push(ref);
    return deps;
  };
  const stack: { node: T; deps: Dep[]; next: number }[] = [
    { node: root, deps: depsOf(root), next: 0 },
  ];
  open.add(root);
  while (stack.length) {
    const top = stack[stack.length - 1];
    if (top.next < top.deps.length) {
      const [dep] = top.deps[top.next++];
      if (memo.has(dep) || open.has(dep)) continue;
      open.add(dep);
      stack.push({ node: dep, deps: depsOf(dep), next: 0 });
      continue;
    }
    const known: (readonly [number, number])[] = [];
    for (const [dep, times] of top.deps) {
      const v = memo.get(dep);
      if (v !== undefined) known.push([v, times]);
    }
    memo.set(top.node, value(top.node, known));
    open.delete(top.node);
    stack.pop();
  }
  return memo.get(root)!;
}

/** How much a drawing comes to once everything in it that draws something else is drawn out: each node its `weight` (1
 *  unless given, so each element counts once), and each reference as many times as it is drawn, everything its target
 *  comes to. Counted only until it passes `limit`, so a file of a few kilobytes that asks for billions costs no more
 *  than that to judge. */
export function drawnWork<T>(
  root: T,
  graph: DrawGraph<T>,
  limit = SVG_MAX_ELEMENTS,
  weight: (node: T) => number = () => 1,
): number {
  const cap = limit + 1;
  return walk(root, graph, (node, deps) => {
    const own = weight(node);
    let total = own >= 0 ? Math.min(cap, own) : cap;
    for (const [v, times] of deps) {
      total += v * times;
      if (!(total < cap)) return cap;
    }
    return total;
  });
}

/** How deep layers sit inside one another as the drawing is drawn, along children and references alike: each node that
 *  `layer` says is drawn aside first (see-through, filtered, masked, clipped) adds one. Counted only until it passes
 *  `limit`. */
export function layerDepth<T>(
  root: T,
  graph: DrawGraph<T>,
  layer: (node: T) => boolean,
  limit = SVG_MAX_LAYER_DEPTH,
): number {
  const cap = limit + 1;
  return walk(root, graph, (node, deps) => {
    let deepest = 0;
    for (const [v] of deps) deepest = Math.max(deepest, v);
    return Math.min(cap, deepest + (layer(node) ? 1 : 0));
  });
}

/** One step of an SVG filter as the checks read it. */
export interface FilterStep {
  /** The name it gives what it makes, if any. */
  result?: string;
  /** What it reads (`in`, `in2`, each feMergeNode's `in`): a step's result by its name, a source by its own name
   *  (SourceGraphic and the like), or "" for what comes before it. A step that makes something of nothing (a flood, a
   *  noise, a picture) reads nothing. */
  reads: readonly string[];
}

/** What a filter step can read without any step making it. */
const FILTER_SOURCES = new Set([
  "SourceGraphic",
  "SourceAlpha",
  "BackgroundImage",
  "BackgroundAlpha",
  "FillPaint",
  "StrokePaint",
]);

/** What each step of a filter reads, as the steps it reads: by a name, the closest step before it that gives that name;
 *  for "", or a name no step before it gives, the step just before it, as the SVG rules say; a source, nothing. Worked
 *  out in one pass, so a filter of many steps costs no more than its length to read. */
export function filterInputs(steps: readonly FilterStep[]): number[][] {
  const named = new Map<string, number>();
  return steps.map((step, at) => {
    const from: number[] = [];
    for (const name of step.reads) {
      if (FILTER_SOURCES.has(name)) continue;
      const i = name ? named.get(name) : undefined;
      if (i !== undefined) from.push(i);
      else if (at > 0) from.push(at - 1);
    }
    if (step.result) named.set(step.result, at);
    return from;
  });
}

/** How heavy a convolution is beside a filter's other steps: once for each cell of its kernel, from its `order` (3 x 3
 *  when it gives none, or none that is a size). Each cell is a multiply at every pixel. */
export function convolutionCells(order: string | null): number {
  const [x, y = x] = (order ?? "")
    .trim()
    .split(/[\s,]+/)
    .map((s) => Math.floor(Number(s)));
  const side = (n: number): number => (n >= 1 ? n : 3);
  return side(x) * side(y);
}

/** How heavy a noise is beside a filter's other steps: once for each octave it is worked out at, from its `numOctaves`
 *  (1 when it gives none, or none that is a count). Chromium stops at 255 of them, WebKit works out every one. */
export function noiseOctaves(numOctaves: string | null): number {
  const n = Math.floor(Number(numOctaves?.trim() || "1"));
  return n >= 1 ? n : 1;
}

/** How many times over a filter is worked out, beside a filter over just the shape it is drawn on: the area of its
 *  region over that of the shape's box (`objectBoundingBox`, the default), or of the picture (`userSpaceOnUse`), at
 *  least 1. WebKit works a filter out over the whole of its region, whatever size the picture is drawn at, up to 4096 x
 *  4096 pixels: a noise over a region 64 times the picture took 9.7 s drawn at 64 pixels (measured), so a small trial
 *  drawing of it would cost what the full drawing does. A shadow's region is a little larger than its shape (120% when
 *  it gives none); a shadow under a thin line may be many times its height. */
export function filterRegionShare(
  region: { units: string | null; width: string | null; height: string | null },
  picture: { w: number; h: number },
): number {
  const inUserSpace = region.units === "userSpaceOnUse";
  const share = (value: string | null, whole: number): number => {
    const v = value?.trim() ?? "";
    const n = Math.abs(Number.parseFloat(v));
    if (!Number.isFinite(n)) return 1.2;
    if (v.endsWith("%")) return n / 100;
    const length = svgLengthPx(v.replace(/^[+-]/, "")) ?? n;
    return inUserSpace ? length / whole : length;
  };
  return Math.max(1, share(region.width, picture.w)) * Math.max(1, share(region.height, picture.h));
}

/** A trial drawing: the share of the full size it was drawn at (each edge), and how long it took. */
export interface DrawTrial {
  scale: number;
  ms: number;
}

/** How long drawing at `scale` takes, as two trials predict it: a fixed cost and one that grows with the cube of the
 *  size, laid through both. The drawing grows with the picture's area, and some of it faster (a morphology, many
 *  see-through shapes over one another: measured in Chromium), so for any cost that grows no faster than a cube it
 *  predicts no less than the truth at any size past the larger trial. Infinity when a trial is no number. */
export function predictDraw(trials: readonly [DrawTrial, DrawTrial], scale: number): number {
  const [a, b] = trials[0].scale <= trials[1].scale ? trials : [trials[1], trials[0]];
  if (![a.ms, b.ms, a.scale, b.scale, scale].every(Number.isFinite)) return Infinity;
  const span = b.scale ** 3 - a.scale ** 3;
  const growth = span > 0 ? Math.max(0, (b.ms - a.ms) / span) : 0;
  const fixed = Math.max(0, a.ms - growth * a.scale ** 3, b.ms - growth * b.scale ** 3);
  return fixed + growth * scale ** 3;
}

/** The share of its full size (each edge) to draw a picture at, from its last two trial drawings (predictDraw): 1 when
 *  it is predicted to draw within `budgetMs`, else the largest share that is, down to `minScale`; null when not even
 *  that is. */
export function drawPlan(
  trials: readonly [DrawTrial, DrawTrial],
  budgetMs: number,
  minScale: number,
): number | null {
  if (predictDraw(trials, 1) <= budgetMs) return 1;
  // predictDraw grows with the size: find the largest share within the budget by halving the gap.
  if (!(predictDraw(trials, minScale) <= budgetMs)) return null;
  let lo = minScale;
  let hi = 1;
  for (let i = 0; i < 40; i++) {
    const mid = (lo + hi) / 2;
    if (predictDraw(trials, mid) <= budgetMs) lo = mid;
    else hi = mid;
  }
  return lo;
}

/** Whether to draw a trial at `scale` after `done` (smallest first): the first always; the second unless the first,
 *  grown as an area does, would take longer than `limitMs`; a later one unless the last two predict it would
 *  (predictDraw). A trial is there to say how long the drawing takes, never to take that long itself. */
export function trialAllowed(done: readonly DrawTrial[], scale: number, limitMs: number): boolean {
  if (!done.length) return true;
  if (done.length === 1) return done[0].ms * (scale / done[0].scale) ** 2 <= limitMs;
  return predictDraw([done[done.length - 2], done[done.length - 1]], scale) <= limitMs;
}

/** What planDrawing draws with (media/svgDraw.ts drawPrepared, or a computer made up in a test). */
export interface TrialDrawer {
  /** Draw the picture at `scale` of its full size and say how long the drawing took, in ms; why not, when it could not
   *  be read to draw. */
  trial(scale: number): Promise<number | SvgProblem>;
  /** Draw SVG_YARDSTICK and say how long the drawing took, in ms. */
  yardstick(): Promise<number>;
  /** The time now, in ms. */
  now(): number;
}

const bySize = (a: DrawTrial, b: DrawTrial): number => a.scale - b.scale;
const lastTwo = (done: readonly DrawTrial[]): [DrawTrial, DrawTrial] => [
  done[done.length - 2],
  done[done.length - 1],
];

/** How long `draw` takes on average, drawn again and again until SVG_STEADY_MS have gone by and no one drawing holds more
 *  than a third of the time they all took (one stop of the computer in a few drawings of a few milliseconds is not the
 *  average yet), or four times SVG_STEADY_MS have gone by: what a long drawing pays, every stop a busy computer makes
 *  counted as often as it comes. */
export async function steadily(
  draw: () => Promise<number | SvgProblem>,
  now: () => number,
): Promise<number | SvgProblem> {
  const started = now();
  let sum = 0;
  let most = 0;
  let runs = 0;
  for (;;) {
    const ms = await draw();
    if (typeof ms !== "number") return ms;
    sum += ms;
    most = Math.max(most, ms);
    runs++;
    const spent = now() - started;
    if (!(spent < SVG_STEADY_MS * 4) || runs >= 1000) break;
    if (spent >= SVG_STEADY_MS && runs >= 3 && most <= sum / 3) break;
  }
  return sum / runs;
}

/** Draw trials up SVG_TRIALS from `from`, smallest first, each only while the ones before it predict it ends within
 *  `limitMs` (trialAllowed). One slow trial may be all fixed cost (a map of many shapes), which a larger one would cost
 *  no more of, so when the only trial drawn says no, one at half its size tells that from a drawing that grows. Stops at
 *  a trial that took longer than any drawing may, and returns it; why not, when the drawer could not draw. */
async function climb(
  measure: (scale: number) => Promise<number | SvgProblem>,
  done: DrawTrial[],
  from: number,
  limitMs: number,
): Promise<SvgProblem | DrawTrial | null> {
  const draw = async (scale: number): Promise<SvgProblem | DrawTrial | null> => {
    const ms = await measure(scale);
    if (typeof ms !== "number") return ms;
    // Drawing larger never takes less: a trial already over the time ends the trials.
    if (ms > SVG_DRAW_BUDGET_MS) return { scale, ms };
    done.push({ scale, ms });
    done.sort(bySize);
    return null;
  };
  for (const scale of SVG_TRIALS.slice(from)) {
    if (!trialAllowed(done, scale, limitMs)) {
      if (done.length !== 1) break;
      const stop = await draw(done[0].scale / 2);
      if (stop) return stop;
      if (!trialAllowed(done, scale, limitMs)) break;
    }
    const stop = await draw(scale);
    if (stop) return stop;
  }
  return null;
}

/** The share of its full size (each edge) to draw a picture at, at least `minScale`, so the drawing ends in time; why not
 *  when it cannot. A drawing cannot be stopped once it has started, so this is told before any of it is drawn, from trial
 *  drawings at small sizes, never after.
 *
 *  First look: the trials drawn once each, as fast as the picture allows, and the largest size they predict draws within
 *  SVG_DRAW_BUDGET_MS (drawPlan). A picture that draws in time is drawn at its own size, exactly as it always was.
 *
 *  Only when the first look would refuse the picture, a second. SVG_YARDSTICK, drawn again and again for SVG_STEADY_MS,
 *  tells how many times more slowly than the PC the times were set on this computer draws right now, stops and all. The
 *  trials the first look rested on are drawn again the same way, their average kept, so a stop of the computer inside
 *  one short trial no longer reads as a drawing a hundred times longer, and the ladder carries on from there, each trial
 *  let take as many times SVG_TRIAL_LIMIT_MS as the computer is slower, up to SVG_MAX_SLOWNESS times, so it can come as
 *  close to the full size as it would on that PC. A size larger than the smallest is still drawn only within
 *  SVG_DRAW_BUDGET_MS; the smallest is given as many times that, up to SVG_MAX_SLOWNESS times: what draws in time on that
 *  PC is drawn on a slower computer too, in the longer time that computer takes, instead of being refused for being
 *  slow. Beyond that it is refused, and the words say whose the time is: SVG_DRAWS_SLOWLY when that PC would have drawn
 *  it within SVG_DRAW_BUDGET_MS, SVG_TOO_SLOW when it would not have either. */
export async function planDrawing(
  drawer: TrialDrawer,
  minScale: number,
): Promise<number | SvgProblem> {
  const first: DrawTrial[] = [];
  const ended = await firstLook(drawer, first);
  if (ended && "why" in ended) return ended;
  const firstOver: DrawTrial | null = ended;
  if (!firstOver && first.length >= 2) {
    const scale = drawPlan(lastTwo(first), SVG_DRAW_BUDGET_MS, minScale);
    if (scale !== null) return scale;
  }

  // The second look. First, how much more slowly than the PC the times were set on this computer draws right now.
  const yard = await steadily(() => drawer.yardstick(), drawer.now);
  const slowness =
    typeof yard === "number" && yard / SVG_YARDSTICK_MS >= 1 ? yard / SVG_YARDSTICK_MS : 1;
  const slower = Math.min(SVG_MAX_SLOWNESS, slowness);
  // Then the two trials the first look ended on, drawn again steadily, and the ladder on from them.
  const looked = firstOver ? [...first, firstOver].sort(bySize) : first;
  const drawnOnce = new Map(looked.map((t) => [t.scale, t.ms]));
  const steady = (scale: number): Promise<number | SvgProblem> => {
    const ms = drawnOnce.get(scale);
    // A trial that took longer than a trial may is not drawn again, over and over: its one time stands.
    if (ms !== undefined && !(ms <= SVG_TRIAL_LIMIT_MS)) return Promise.resolve(ms);
    return steadily(() => drawer.trial(scale), drawer.now);
  };
  const second: DrawTrial[] = [];
  let over: DrawTrial | null = null;
  for (const { scale } of looked.slice(-2)) {
    const ms = await steady(scale);
    if (typeof ms !== "number") return ms;
    if (ms > SVG_DRAW_BUDGET_MS) {
      over = { scale, ms };
      break;
    }
    second.push({ scale, ms });
  }
  if (!over) {
    const next = (SVG_TRIALS as readonly number[]).indexOf(looked[looked.length - 1].scale) + 1;
    const stopped = await climb(steady, second, next, SVG_TRIAL_LIMIT_MS * slower);
    if (stopped && "why" in stopped) return stopped;
    over = stopped;
  }
  // A trial that took longer than any drawing may is part of what is known: it ended the trials.
  const trials = over ? [...second, over].sort(bySize) : second;
  if (trials.length < 2) return SVG_TOO_SLOW;
  const scale = drawPlan(lastTwo(trials), SVG_DRAW_BUDGET_MS, minScale);
  if (scale !== null) return scale;
  const atMin = predictDraw(lastTwo(trials), minScale);
  if (atMin <= SVG_DRAW_BUDGET_MS * slower) return minScale;
  return atMin / slowness <= SVG_DRAW_BUDGET_MS ? SVG_DRAWS_SLOWLY : SVG_TOO_SLOW;
}

/** The first look's trials, into `done`: the first drawn twice, the second time warm (the first drawing of a picture also
 *  reads what is written into it, a photo, and readies the browser's own stores, which a trial that paid for it would read
 *  as a drawing that grows), unless it already took longer than a trial may; then up the ladder (climb). The trial that
 *  took longer than any drawing may, if one did; why not, when the drawer could not draw. */
async function firstLook(
  drawer: TrialDrawer,
  done: DrawTrial[],
): Promise<SvgProblem | DrawTrial | null> {
  const cold = await drawer.trial(SVG_TRIALS[0]);
  if (typeof cold !== "number") return cold;
  if (cold > SVG_DRAW_BUDGET_MS) return { scale: SVG_TRIALS[0], ms: cold };
  let ms = cold;
  if (cold <= SVG_TRIAL_LIMIT_MS) {
    const warm = await drawer.trial(SVG_TRIALS[0]);
    if (typeof warm !== "number") return warm;
    if (warm > SVG_DRAW_BUDGET_MS) return { scale: SVG_TRIALS[0], ms: warm };
    ms = warm;
  }
  done.push({ scale: SVG_TRIALS[0], ms });
  return climb((scale) => drawer.trial(scale), done, 1, SVG_TRIAL_LIMIT_MS);
}
