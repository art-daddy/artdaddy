// The Word (.docx) reader: the document's text as lines, a paragraph a line, a heading written with
// #s and a table row with its cells between bars, cut into sections at its headings. read_file
// shows a section, a page of lines, or the lines a `find` matches with the section each is in.
// A .docx is a zip of XML; this reads it with fflate (already in the app) and a small XML scanner,
// so no new library is shipped and it reads the same in every webview and in tests.
import { strFromU8, unzipSync } from "fflate";

import { count } from "./limits";
import { splitLines } from "./lines";
import { linesNotice, linesShown, pageLines } from "./pager";
import { findIn, pastEnd } from "./textRead";
import {
  isRefusal,
  type OutlineEntry,
  type ReadRequest,
  type ReaderRefusal,
  type ReaderResult,
} from "./types";

export interface DocxDoc {
  /** One line per paragraph (a line break inside a paragraph starts a new one), a heading written
   *  "## Title" with a # for each level, a table row "cell | cell | cell", a list item "- text". */
  lines: string[];
  /** Every heading as a section, numbered as `section` takes it ("1", "1.2"), with its first and last
   *  line (its subsections included). Text before the first heading is section "0". */
  sections: OutlineEntry[];
  title?: string;
}

const OLE = [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1];
const MAX_OUTLINE = 200;

const ENTITY: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === "#") {
      const code =
        e[1] === "x" || e[1] === "X" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(code) && code >= 0 && code <= 0x10ffff
        ? String.fromCodePoint(code)
        : m;
    }
    return ENTITY[e.toLowerCase()] ?? m;
  });
}

/** An attribute's value, by its local name (`w:val` or `val`). */
function attr(attrs: string, name: string): string | null {
  const m = new RegExp(`(?:^|\\s)(?:[\\w.-]+:)?${name}\\s*=\\s*("([^"]*)"|'([^']*)')`).exec(attrs);
  return m ? decodeXml(m[2] ?? m[3] ?? "") : null;
}

/** Every tag and text run of an XML document, in order. Declarations, comments and CDATA markers are
 *  skipped; a CDATA section's text is kept as text. */
function* scan(
  xml: string,
): Generator<{ tag?: string; attrs?: string; close?: boolean; self?: boolean; text?: string }> {
  const re =
    /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<!(?:[^>])*>|<(\/?)([A-Za-z_][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>|([^<]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(xml))) {
    if (m[1] !== undefined) yield { text: m[1] };
    else if (m[3] !== undefined)
      yield {
        tag: m[3].replace(/^[\w.-]+:/, ""),
        attrs: m[4] ?? "",
        close: m[2] === "/",
        self: m[5] === "/",
      };
    else if (m[6] !== undefined) yield { text: decodeXml(m[6]) };
  }
}

interface Style {
  name: string;
  basedOn: string | null;
  outline: number | null;
}

function readStyles(xml: string | null): Map<string, Style> {
  const styles = new Map<string, Style>();
  if (!xml) return styles;
  let id: string | null = null;
  let cur: Style | null = null;
  let inPPr = false;
  for (const t of scan(xml)) {
    if (!t.tag) continue;
    if (t.tag === "style" && !t.close) {
      id = attr(t.attrs ?? "", "styleId");
      cur = { name: "", basedOn: null, outline: null };
      if (t.self && id) styles.set(id, cur);
    } else if (t.tag === "style" && t.close) {
      if (id && cur) styles.set(id, cur);
      id = null;
      cur = null;
    } else if (cur && t.tag === "name" && !t.close) cur.name = attr(t.attrs ?? "", "val") ?? "";
    else if (cur && t.tag === "basedOn" && !t.close) cur.basedOn = attr(t.attrs ?? "", "val");
    else if (cur && t.tag === "pPr") inPPr = !t.close && !t.self;
    else if (cur && inPPr && t.tag === "outlineLvl" && !t.close) {
      const n = Number(attr(t.attrs ?? "", "val"));
      if (Number.isInteger(n)) cur.outline = n;
    }
  }
  return styles;
}

/** A style's heading level (1 at the top), or 0 for body text. The Title style is no heading: Word
 *  gives it no outline level, so the headings' own numbers stay the document's own. */
function styleLevel(styles: Map<string, Style>, id: string | null): number {
  let at = id;
  for (let hops = 0; at && hops < 12; hops++) {
    const s = styles.get(at);
    const name = styleName(styles, at);
    const heading = /^heading ?([1-9])$/.exec(name);
    if (heading) return Number(heading[1]);
    if (s?.outline !== null && s?.outline !== undefined)
      return s.outline >= 0 && s.outline <= 8 ? s.outline + 1 : 0;
    if (!s) return 0;
    at = s.basedOn;
  }
  return 0;
}

/** A style's name as a word processor shows it, lower case; its id stands in when the file has no such style. */
function styleName(styles: Map<string, Style>, id: string): string {
  const s = styles.get(id);
  return (s?.name || (s ? "" : id)).toLowerCase().replace(/\s+/g, " ");
}

/** What a style says about a table of contents: "title" for the style of its heading (Word's TOC
 *  Heading, a word processor's Contents Heading), "entry" for the style of a line in it (toc 1 to
 *  toc 9, Contents 1 to 9, Table of Figures), or null. A style based on one of these is one too. */
function tocStyleKind(styles: Map<string, Style>, id: string | null): "title" | "entry" | null {
  let at = id;
  for (let hops = 0; at && hops < 12; hops++) {
    const name = styleName(styles, at);
    if (/^(toc|contents) ?heading$/.test(name)) return "title";
    if (/^(toc|contents) ?[1-9]$/.test(name) || name === "table of figures") return "entry";
    const s = styles.get(at);
    if (!s) return null;
    at = s.basedOn;
  }
  return null;
}

interface Para {
  text: string;
  style: string | null;
  outline: number | null;
  list: boolean;
  /** Inside a content control Word made for a table of contents. */
  toc: boolean;
  /** The text of the field instructions the paragraph holds. */
  instr: string;
}

type Block = Para | { row: string };

/** The body's blocks in order: paragraphs and table rows. */
function readBody(xml: string): Block[] {
  const out: Block[] = [];
  let para: Para | null = null;
  // A text box is a paragraph inside a paragraph: the one around it waits here until it closes.
  const outer: Para[] = [];
  let pPr = 0;
  let run = 0;
  let inText = 0; // inside a w:t: the only text that is the document's
  let inInstr = 0; // inside a field's instruction
  const controls: boolean[] = []; // the open content controls: true for a table of contents
  // Inside deleted or moved-away text, a field's instruction, or the copy of a text box Word keeps
  // for older readers (mc:Fallback), which would show its text a second time.
  let skip = 0;
  const cells: string[][] = []; // the open table cells (a nested table opens another)
  const rows: string[][] = []; // the open table rows
  for (const t of scan(xml)) {
    if (t.text !== undefined) {
      if (para && inInstr > 0) para.instr += t.text;
      if (para && run > 0 && inText > 0 && skip === 0 && pPr === 0) para.text += t.text;
      continue;
    }
    const tag = t.tag!;
    const opens = !t.close;
    const closes = t.close || t.self;
    if (
      tag === "del" ||
      tag === "moveFrom" ||
      tag === "instrText" ||
      tag === "delText" ||
      tag === "Fallback"
    ) {
      if (tag === "instrText") {
        if (opens && !t.self) inInstr++;
        else if (t.close) inInstr = Math.max(0, inInstr - 1);
      }
      if (opens && !t.self) skip++;
      else if (t.close) skip = Math.max(0, skip - 1);
      continue;
    }
    switch (tag) {
      case "t":
        if (opens && !t.self) inText++;
        else if (t.close) inText = Math.max(0, inText - 1);
        break;
      case "sdt":
        if (opens && !t.self) controls.push(false);
        else if (t.close) controls.pop();
        break;
      case "docPartGallery":
        if (opens && controls.length && /table of contents/i.test(attr(t.attrs ?? "", "val") ?? ""))
          controls[controls.length - 1] = true;
        break;
      case "p":
        if (skip > 0) break;
        if (opens) {
          if (para) outer.push(para);
          para = {
            text: "",
            style: null,
            outline: null,
            list: false,
            toc: controls.some(Boolean),
            instr: "",
          };
        }
        if (closes && para) {
          const p = para;
          para = outer.pop() ?? null;
          if (cells.length) cells[cells.length - 1].push(p.text.replace(/\n/g, " ").trim());
          else out.push(p);
        }
        break;
      case "pPr":
        if (opens && !t.self) pPr++;
        else if (t.close) pPr = Math.max(0, pPr - 1);
        break;
      case "pStyle":
        if (para && pPr > 0) para.style = attr(t.attrs ?? "", "val");
        break;
      case "outlineLvl":
        if (para && pPr > 0) {
          const n = Number(attr(t.attrs ?? "", "val"));
          if (Number.isInteger(n)) para.outline = n;
        }
        break;
      case "numPr":
        if (para && pPr > 0 && opens) para.list = true;
        break;
      case "r":
        if (opens && !t.self) run++;
        else if (t.close) run = Math.max(0, run - 1);
        break;
      case "tab":
        if (para && run > 0 && skip === 0 && pPr === 0 && opens) para.text += "\t";
        break;
      case "br":
      case "cr":
        if (para && run > 0 && skip === 0 && opens) para.text += "\n";
        break;
      case "noBreakHyphen":
        if (para && run > 0 && skip === 0 && opens) para.text += "-";
        break;
      case "tr":
        if (opens && !t.self) rows.push([]);
        if (t.close) {
          const row = rows.pop() ?? [];
          const line = row.join(" | ");
          if (cells.length) cells[cells.length - 1].push(line);
          else out.push({ row: line });
        }
        break;
      case "tc":
        if (opens && !t.self) cells.push([]);
        if (t.close) {
          const cell = cells.pop() ?? [];
          rows[rows.length - 1]?.push(cell.filter(Boolean).join(" "));
        }
        break;
      default:
        break;
    }
  }
  return out;
}

function hasOle(bytes: Uint8Array): boolean {
  return OLE.every((b, i) => bytes[i] === b);
}

export function parseDocx(bytes: Uint8Array): DocxDoc | ReaderRefusal {
  if (hasOle(bytes))
    return {
      error:
        "this is an old Word .doc file or a password-protected one: save it as a .docx without a password and read that.",
    };
  let files: Record<string, Uint8Array>;
  try {
    files = unzipSync(bytes, {
      filter: (f) =>
        f.name === "word/document.xml" ||
        f.name === "word/styles.xml" ||
        f.name === "docProps/core.xml",
    });
  } catch {
    return { error: "this could not be read as a Word .docx file (it is not a valid .docx)." };
  }
  const docXml = files["word/document.xml"];
  if (!docXml)
    return { error: "this could not be read as a Word .docx file (it has no document part)." };
  const styles = readStyles(files["word/styles.xml"] ? strFromU8(files["word/styles.xml"]) : null);
  const blocks = readBody(strFromU8(docXml));
  // A line of a table of contents, or what makes the paragraph one: its style, the content control
  // Word wraps it in, or the TOC field that builds it.
  const tocLine = (b: Block | undefined): boolean =>
    b !== undefined &&
    !("row" in b) &&
    (b.toc || /^\s*TOC\b/i.test(b.instr) || tocStyleKind(styles, b.style) === "entry");
  // The block after `i` that holds something, as a person reading on would see it.
  const nextBlock = (i: number): Block | undefined => {
    for (let j = i + 1; j < blocks.length; j++) {
      const b = blocks[j];
      if ("row" in b || b.text.trim() !== "" || b.instr.trim() !== "" || b.toc) return b;
    }
    return undefined;
  };
  const lines: string[] = [];
  const headings: { line: number; level: number; title: string }[] = [];
  const push = (line: string): void => {
    const clean = line.replace(/\s+$/, "");
    if (clean === "" && (lines.length === 0 || lines[lines.length - 1] === "")) return;
    lines.push(clean);
  };
  blocks.forEach((b, i) => {
    if ("row" in b) {
      push(b.row);
      return;
    }
    const direct =
      b.outline !== null ? (b.outline >= 0 && b.outline <= 8 ? b.outline + 1 : 0) : null;
    const level = direct ?? styleLevel(styles, b.style);
    // The heading of a table of contents is its title, not a section: the document's own
    // headings keep the numbers they have in the document.
    const tocTitle =
      level > 0 &&
      (tocLine(b) || tocStyleKind(styles, b.style) === "title" || tocLine(nextBlock(i)));
    if (level > 0 && !tocTitle && b.text.trim()) {
      const title = b.text.replace(/\s+/g, " ").trim();
      if (lines.length && lines[lines.length - 1] !== "") lines.push("");
      lines.push(`${"#".repeat(level)} ${title}`);
      headings.push({ line: lines.length, level, title });
      return;
    }
    const parts = splitLines(b.text);
    if (!parts.length) push("");
    parts.forEach((p, k) => push(b.list && k === 0 ? `- ${p}` : p));
  });
  while (lines.length && lines[lines.length - 1] === "") lines.pop();
  const core = files["docProps/core.xml"] ? strFromU8(files["docProps/core.xml"]) : "";
  const title = /<dc:title>([\s\S]*?)<\/dc:title>/.exec(core)?.[1];
  return {
    lines,
    sections: sectionsOf(lines, headings),
    ...(title ? { title: decodeXml(title).trim() } : {}),
  };
}

/** Number the headings by depth ("1", "1.1", "2") and give each its lines, subsections included. */
function sectionsOf(
  lines: readonly string[],
  heads: { line: number; level: number; title: string }[],
): OutlineEntry[] {
  const out: OutlineEntry[] = [];
  const firstHead = heads[0]?.line ?? lines.length + 1;
  if (lines.slice(0, firstHead - 1).some((l) => l.trim()))
    out.push({
      title: "(before the first heading)",
      level: 1,
      section: "0",
      lines: [1, firstHead - 1],
    });
  const stack: number[] = [];
  const counters: number[] = [];
  heads.forEach((h, i) => {
    while (stack.length && stack[stack.length - 1] >= h.level) stack.pop();
    const depth = stack.length;
    counters.length = depth + 1;
    counters[depth] = (counters[depth] ?? 0) + 1;
    stack.push(h.level);
    let end = lines.length;
    for (let j = i + 1; j < heads.length; j++)
      if (heads[j].level <= h.level) {
        end = heads[j].line - 1;
        break;
      }
    while (end > h.line && lines[end - 1] === "") end--;
    out.push({
      title: h.title,
      level: depth + 1,
      section: counters.slice(0, depth + 1).join("."),
      lines: [h.line, end],
    });
  });
  return out;
}

function outlineText(sections: readonly OutlineEntry[]): string {
  const shown = sections
    .slice(0, MAX_OUTLINE)
    .map(
      (s) =>
        `${"  ".repeat(s.level - 1)}${s.section}  ${s.title} (lines ${s.lines?.[0]}-${s.lines?.[1]})`,
    );
  if (sections.length > MAX_OUTLINE)
    shown.push(`... and ${count(sections.length - MAX_OUTLINE)} more sections`);
  return shown.join("\n");
}

/** The section `want` names: its number, or the first heading holding its words. */
function pickSection(
  doc: DocxDoc,
  want: string,
): { section: OutlineEntry; others: string[] } | ReaderRefusal {
  const w = want.trim().replace(/^(section|§)\s*/i, "");
  const byNumber = doc.sections.find((s) => s.section === w);
  if (byNumber) return { section: byNumber, others: [] };
  const words = w.toLowerCase();
  const named = doc.sections.filter((s) => s.title.toLowerCase().includes(words));
  if (named.length)
    return { section: named[0], others: named.slice(1).map((s) => s.section ?? "") };
  const numbers = doc.sections
    .slice(0, 30)
    .map((s) => s.section)
    .join(", ");
  return {
    error: doc.sections.some((s) => s.section !== "0")
      ? `there is no section "${want}". The sections are: ${numbers}${doc.sections.length > 30 ? ", ..." : ""}.`
      : `this document has no headings, so it has no sections: read it with offset/limit or find.`,
  };
}

export function readDocx(bytes: Uint8Array, req: ReadRequest): ReaderResult {
  if (req.pages !== undefined)
    return {
      error:
        "a Word document has no fixed pages: read it by section (see the outline) or offset/limit.",
    };
  const doc = parseDocx(bytes);
  if (isRefusal(doc)) return doc;
  if (!doc.lines.length)
    return { shown: "the document is empty", totals: { lines: 0, sections: 0 }, content: "" };
  const totals = { lines: doc.lines.length, sections: doc.sections.length };
  let range: [number, number] | undefined;
  let label = "";
  let otherNote = "";
  if (req.section !== undefined) {
    const picked = pickSection(doc, req.section);
    if (isRefusal(picked)) return picked;
    range = picked.section.lines as [number, number];
    label = `section ${picked.section.section} "${picked.section.title}"`;
    if (picked.others.length)
      otherNote = `Other sections with those words: ${picked.others.join(", ")}.`;
  }
  const sectionOf = (line: number): string => {
    let at = "";
    for (const s of doc.sections)
      if (s.lines && s.lines[0] <= line && line <= s.lines[1]) at = s.section ?? at;
    return at;
  };
  if (req.find !== undefined) {
    const window = range
      ? {
          ...req,
          offset: Math.max(range[0], req.offset ?? range[0]),
          limit: req.limit ?? range[1] - Math.max(range[0], req.offset ?? range[0]) + 1,
        }
      : req;
    const found = findIn(doc.lines, window, "lines");
    if (isRefusal(found)) return found;
    const content = found.content
      .split("\n")
      .map((l) => {
        const tab = l.indexOf("\t");
        const n = Number(l.slice(0, tab));
        return tab > 0 && Number.isInteger(n)
          ? `${l.slice(0, tab)}\t§${sectionOf(n) || "-"}\t${l.slice(tab + 1)}`
          : l;
      })
      .join("\n");
    const scope = `${count(doc.sections.length)} ${doc.sections.length === 1 ? "section" : "sections"}`;
    return {
      ...found,
      content: found.content ? content : "",
      shown: label
        ? `${found.shown} (${label})`
        : found.shown.replace(/in [\d,]+ lines$/, `in ${scope}`),
      totals,
    };
  }
  const page = pageLines(doc.lines, { offset: req.offset, limit: req.limit, range });
  if (page.first === 0)
    return pastEnd(req.offset ?? 0, range ? range[1] : doc.lines.length, "lines");
  const shown = label ? `${label} (${linesShown(page)})` : linesShown(page);
  const outline = !label && doc.sections.length >= 2 ? outlineText(doc.sections) : undefined;
  return {
    shown,
    totals,
    content: page.text,
    ...(outline ? { outline } : {}),
    notice: [
      otherNote,
      linesNotice(page),
      !label && page.next !== null && doc.sections.length
        ? "Or read one section with section=<number> (see the outline)."
        : "",
    ]
      .filter(Boolean)
      .join("\n"),
    capped: page.capped,
    clipped_lines: page.clipped,
  };
}
