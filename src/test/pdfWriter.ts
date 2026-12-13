// Real PDF files for the PDF reader's tests, written byte by byte to the PDF 1.7 file structure: a
// header, numbered objects, a cross-reference table holding each object's byte offset, the
// trailer, startxref and %%EOF. pdf.js repairs a broken file where it can rather than refuse it,
// so a fixture with a wrong offset could still read like a good one: every offset here is counted
// from the bytes as they are written.
//
// What a file can hold: a catalog, a page tree, pages of text in the standard Helvetica font
// (WinAnsiEncoding, printable ASCII only), text drawn by Form XObjects, a page with no text at all,
// an outline of bookmarks pointing at pages directly or by named destination, a title in the
// information dictionary, FlateDecode content streams, and a lock that only a password opens.
import { zlibSync } from "fflate";

/** A bookmark and the bookmarks under it. It points at `page` (1-indexed). With a `name` it points
 *  there by a named destination, and with a `name` but no `page` that name is never defined, so
 *  the bookmark leads nowhere. With neither it points at nothing. */
export interface PdfBookmark {
  title: string;
  page?: number;
  name?: string;
  children?: PdfBookmark[];
}

/** Text a Form XObject draws, at (x, y) in page space. pdf.js reads an XObject's text apart from
 *  the page's own, so nothing of its own joins the two with a space or a line break. */
export interface PdfFormText {
  x: number;
  y: number;
  text: string;
}

export interface PdfPage {
  /** Lines of text from the top down. */
  lines: string[];
  forms?: PdfFormText[];
}

export interface PdfSpec {
  /** Each page: its lines of text from the top down, or a PdfPage. A page with no lines and no
   *  forms has no text at all: a grey box fills it, as a scanned picture would. */
  pages: (string[] | PdfPage)[];
  outline?: PdfBookmark[];
  /** Compress every content stream with FlateDecode, as most real PDFs are. */
  compress?: boolean;
  /** The title in the document's information dictionary. */
  title?: string;
  /** Lock the file: its /Encrypt dictionary fails the check a reader makes with the empty
   *  password, so it does not open without a password. */
  locked?: boolean;
}

/** The layout: 12-point Helvetica, a line every 16 points, the first baseline 72 points from the
 *  top and the text 72 from the left. A page is US Letter (612 x 792) unless its text needs more
 *  room, so on a page of up to 40 lines, line `i` (from 0) sits at y = 720 - 16 * i. */
export const FONT_SIZE = 12;
export const LEADING = 16;
export const MARGIN = 72;
/** Wider than any Helvetica glyph at FONT_SIZE (the widest is 1.015 em): a page is sized by it. */
const GLYPH_ROOM = 13;

/** A standard security handler (RC4, 40-bit key) whose owner and user entries match no password. */
const LOCK =
  `/Encrypt << /Filter /Standard /V 1 /R 2 /O <${"41".repeat(32)}> /U <${"42".repeat(32)}> ` +
  `/P -4 >> /ID [<${"0123456789abcdef".repeat(2)}> <${"0123456789abcdef".repeat(2)}>]`;

function latin1(text: string): Uint8Array {
  const bytes = new Uint8Array(text.length);
  for (let i = 0; i < text.length; i++) bytes[i] = text.charCodeAt(i);
  return bytes;
}

function join(parts: readonly Uint8Array[]): Uint8Array {
  const bytes = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
  let at = 0;
  for (const part of parts) {
    bytes.set(part, at);
    at += part.length;
  }
  return bytes;
}

/** `text` as a PDF literal string. Printable ASCII only: the font's WinAnsiEncoding agrees with
 *  ASCII there, so a test cannot come to depend on how a reader maps anything else. */
function pdfString(text: string): string {
  if (!/^[\x20-\x7e]*$/.test(text)) {
    throw new Error(`pdfWriter writes printable ASCII only: ${JSON.stringify(text)}`);
  }
  return `(${text.replace(/[\\()]/g, (c) => `\\${c}`)})`;
}

/** A stream object's body: its dictionary (with the /Length of the bytes as stored), then them. */
function stream(entries: string, data: Uint8Array, compress: boolean): Uint8Array {
  const body = compress ? zlibSync(data) : data;
  const dict = [entries, compress ? "/Filter /FlateDecode" : "", `/Length ${body.length}`]
    .filter((entry) => entry !== "")
    .join(" ");
  return join([latin1(`<< ${dict} >>\nstream\n`), body, latin1("\nendstream")]);
}

/** A PDF file holding `spec`. */
export function makePdf(spec: PdfSpec): Uint8Array {
  const compress = spec.compress === true;
  // Object n is bodies[n - 1], so the length after a push is the new object's number.
  const bodies: Uint8Array[] = [];
  const reserve = (): number => bodies.push(new Uint8Array());
  const define = (n: number, body: string | Uint8Array): void => {
    bodies[n - 1] = typeof body === "string" ? latin1(body) : body;
  };

  const catalog = reserve();
  const tree = reserve();
  const font = reserve();
  define(font, "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>");
  const fonts = `/Font << /F1 ${font} 0 R >>`;

  const pages: PdfPage[] = spec.pages.map((page) => (Array.isArray(page) ? { lines: page } : page));
  const pageObjects = pages.map(() => reserve());
  pages.forEach((page, i) => {
    const forms = page.forms ?? [];
    const right = Math.max(
      0,
      ...page.lines.map((line) => MARGIN + line.length * GLYPH_ROOM),
      ...forms.map((form) => form.x + form.text.length * GLYPH_ROOM),
    );
    const width = Math.max(612, Math.ceil(right + MARGIN));
    const height = Math.max(
      792,
      2 * MARGIN + LEADING * page.lines.length,
      ...forms.map((form) => Math.ceil(form.y + MARGIN)),
    );
    const ops: string[] = [];
    if (page.lines.length > 0) {
      ops.push("BT", `/F1 ${FONT_SIZE} Tf`, `${LEADING} TL`, `${MARGIN} ${height - MARGIN} Td`);
      page.lines.forEach((line, k) => ops.push(`${k === 0 ? "" : "T* "}${pdfString(line)} Tj`));
      ops.push("ET");
    }
    const xobjects = forms.map((form, k) => {
      const n = reserve();
      const draw = `BT /F1 ${FONT_SIZE} Tf ${form.x} ${form.y} Td ${pdfString(form.text)} Tj ET`;
      const head = `/Type /XObject /Subtype /Form /BBox [0 0 ${width} ${height}]`;
      define(n, stream(`${head} /Resources << ${fonts} >>`, latin1(draw), compress));
      ops.push(`/Fm${k} Do`);
      return `/Fm${k} ${n} 0 R`;
    });
    if (page.lines.length === 0 && forms.length === 0) {
      ops.push(
        "0.85 g",
        `${MARGIN} ${MARGIN} ${width - 2 * MARGIN} ${height - 2 * MARGIN} re`,
        "f",
      );
    }
    const contents = reserve();
    define(contents, stream("", latin1(ops.join("\n")), compress));
    const resources =
      xobjects.length === 0 ? fonts : `${fonts} /XObject << ${xobjects.join(" ")} >>`;
    define(
      pageObjects[i],
      `<< /Type /Page /Parent ${tree} 0 R /MediaBox [0 0 ${width} ${height}] ` +
        `/Resources << ${resources} >> /Contents ${contents} 0 R >>`,
    );
  });
  const kids = pageObjects.map((n) => `${n} 0 R`).join(" ");
  define(tree, `<< /Type /Pages /Kids [${kids}] /Count ${pages.length} >>`);

  const pageRef = (page: number): string => {
    if (!Number.isInteger(page) || page < 1 || page > pageObjects.length) {
      throw new Error(`pdfWriter: a bookmark points at page ${page} of ${pageObjects.length}`);
    }
    return `${pageObjects[page - 1]} 0 R`;
  };
  const named = new Map<string, number>();
  const bookmarks = (
    items: readonly PdfBookmark[],
    parent: number,
  ): { first: number; last: number; count: number } => {
    const numbers = items.map(() => reserve());
    let count = 0;
    items.forEach((item, k) => {
      const entries = [`/Title ${pdfString(item.title)}`, `/Parent ${parent} 0 R`];
      if (k > 0) entries.push(`/Prev ${numbers[k - 1]} 0 R`);
      if (k < items.length - 1) entries.push(`/Next ${numbers[k + 1]} 0 R`);
      if (item.children !== undefined && item.children.length > 0) {
        const under = bookmarks(item.children, numbers[k]);
        entries.push(
          `/First ${under.first} 0 R`,
          `/Last ${under.last} 0 R`,
          `/Count ${under.count}`,
        );
        count += under.count;
      }
      if (item.name !== undefined) {
        entries.push(`/Dest ${pdfString(item.name)}`);
        if (item.page !== undefined) named.set(item.name, item.page);
      } else if (item.page !== undefined) {
        entries.push(`/Dest [${pageRef(item.page)} /Fit]`);
      }
      define(numbers[k], `<< ${entries.join(" ")} >>`);
      count += 1;
    });
    return { first: numbers[0], last: numbers[numbers.length - 1], count };
  };

  const root = [`/Type /Catalog`, `/Pages ${tree} 0 R`];
  if (spec.outline !== undefined && spec.outline.length > 0) {
    const outlines = reserve();
    const top = bookmarks(spec.outline, outlines);
    define(
      outlines,
      `<< /Type /Outlines /First ${top.first} 0 R /Last ${top.last} 0 R /Count ${top.count} >>`,
    );
    root.push(`/Outlines ${outlines} 0 R`, "/PageMode /UseOutlines");
  }
  if (named.size > 0) {
    // A name tree's keys are sorted, so a reader can search them by halves.
    const pairs = [...named]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([name, page]) => `${pdfString(name)} [${pageRef(page)} /Fit]`);
    root.push(`/Names << /Dests << /Names [${pairs.join(" ")}] >> >>`);
  }
  define(catalog, `<< ${root.join(" ")} >>`);

  let info: number | null = null;
  if (spec.title !== undefined) {
    info = reserve();
    define(info, `<< /Title ${pdfString(spec.title)} >>`);
  }
  const trailer = [`/Size ${bodies.length + 1}`, `/Root ${catalog} 0 R`];
  if (info !== null) trailer.push(`/Info ${info} 0 R`);
  if (spec.locked === true) trailer.push(LOCK);

  const parts: Uint8Array[] = [];
  let at = 0;
  const put = (bytes: Uint8Array): void => {
    parts.push(bytes);
    at += bytes.length;
  };
  // The second line's four bytes above 127 mark the file as binary, as the specification advises.
  put(latin1("%PDF-1.7\n%\u00e2\u00e3\u00cf\u00d3\n"));
  const offsets = bodies.map((body, i) => {
    const offset = at;
    put(latin1(`${i + 1} 0 obj\n`));
    put(body);
    put(latin1("\nendobj\n"));
    return offset;
  });
  const xref = at;
  // Each entry is exactly 20 bytes: ten digits of offset, five of generation, n or f, CR LF.
  const rows = offsets.map((offset) => `${String(offset).padStart(10, "0")} 00000 n\r\n`);
  put(latin1(`xref\n0 ${bodies.length + 1}\n0000000000 65535 f\r\n${rows.join("")}`));
  put(latin1(`trailer\n<< ${trailer.join(" ")} >>\nstartxref\n${xref}\n%%EOF\n`));
  return join(parts);
}
