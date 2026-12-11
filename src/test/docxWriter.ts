// Builds real .docx files for tests: the OPC zip a word processor writes (content types, package
// relationships, the document part, styles), with headings, body text, lists, tables, deleted
// revisions and fields, so the Word reader is tested against the format and not a guess of it.
import { strToU8, zipSync } from "fflate";

export type DocxRun =
  | string
  | { tab: true }
  | { br: true }
  | { deleted: string }
  | { field: { instr: string; result: string } }
  /** A no-break hyphen, written as Word writes it: an element, not a character. */
  | { nbh: true }
  /** Text written into the XML as it is, for character references such as &#8217;. */
  | { raw: string }
  /** A text box, as Word writes it: the drawing for today's readers (mc:Choice) and a copy of it for
   *  older ones (mc:Fallback), each holding its own paragraph inside this run's paragraph. */
  | { textbox: string };

export type DocxBlock =
  | { heading: number; text: string; style?: string }
  | { p: DocxRun[]; style?: string; outline?: number; list?: boolean }
  | { table: (string | DocxRun[])[][] }
  /** A content control of a building-block gallery, as Word wraps a table of contents it inserts. */
  | { sdt: string; blocks: DocxBlock[] };

const W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main";

const esc = (s: string): string =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function run(r: DocxRun): string {
  if (typeof r === "string")
    return `<w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${esc(r)}</w:t></w:r>`;
  if ("tab" in r) return "<w:r><w:tab/></w:r>";
  if ("br" in r) return "<w:r><w:br/></w:r>";
  if ("nbh" in r) return "<w:r><w:noBreakHyphen/></w:r>";
  if ("raw" in r) return `<w:r><w:t xml:space="preserve">${r.raw}</w:t></w:r>`;
  if ("textbox" in r) {
    const inner = `<w:txbxContent><w:p><w:pPr><w:jc w:val="center"/></w:pPr><w:r><w:t>${esc(r.textbox)}</w:t></w:r></w:p></w:txbxContent>`;
    return (
      `<w:r><mc:AlternateContent xmlns:mc="http://schemas.openxmlformats.org/markup-compatibility/2006">` +
      `<mc:Choice Requires="wps"><w:drawing><wp:anchor><a:graphic><a:graphicData><wps:wsp><wps:txbx>${inner}</wps:txbx></wps:wsp></a:graphicData></a:graphic></wp:anchor></w:drawing></mc:Choice>` +
      `<mc:Fallback><w:pict><v:shape><v:textbox>${inner}</v:textbox></v:shape></w:pict></mc:Fallback>` +
      `</mc:AlternateContent></w:r>`
    );
  }
  if ("deleted" in r)
    return `<w:del w:id="1" w:author="x"><w:r><w:delText>${esc(r.deleted)}</w:delText></w:r></w:del>`;
  return (
    `<w:r><w:fldChar w:fldCharType="begin"/></w:r><w:r><w:instrText xml:space="preserve">${esc(r.field.instr)}</w:instrText></w:r>` +
    `<w:r><w:fldChar w:fldCharType="separate"/></w:r><w:r><w:t>${esc(r.field.result)}</w:t></w:r><w:r><w:fldChar w:fldCharType="end"/></w:r>`
  );
}

function para(
  runs: DocxRun[],
  opts: { style?: string; outline?: number; list?: boolean } = {},
): string {
  const ppr: string[] = [];
  if (opts.style) ppr.push(`<w:pStyle w:val="${opts.style}"/>`);
  if (opts.list) ppr.push('<w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr>');
  if (opts.outline !== undefined) ppr.push(`<w:outlineLvl w:val="${opts.outline}"/>`);
  // A tab stop in the paragraph's properties is not text.
  ppr.push('<w:tabs><w:tab w:val="left" w:pos="720"/></w:tabs>');
  return `<w:p><w:pPr>${ppr.join("")}</w:pPr>\n  ${runs.map(run).join("\n  ")}\n</w:p>`;
}

function block(b: DocxBlock): string {
  if ("heading" in b) return para([b.text], { style: b.style ?? `Heading${b.heading}` });
  if ("p" in b) return para(b.p, b);
  if ("sdt" in b)
    return (
      `<w:sdt><w:sdtPr><w:id w:val="1"/><w:docPartObj><w:docPartGallery w:val="${esc(b.sdt)}"/><w:docPartUnique/></w:docPartObj></w:sdtPr>` +
      `<w:sdtContent>${b.blocks.map(block).join("\n")}</w:sdtContent></w:sdt>`
    );
  const rows = b.table
    .map(
      (cells) =>
        `<w:tr>${cells.map((c) => `<w:tc><w:tcPr/>${para(typeof c === "string" ? [c] : c)}</w:tc>`).join("")}</w:tr>`,
    )
    .join("");
  return `<w:tbl><w:tblPr/>${rows}</w:tbl>`;
}

const STYLES = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="${W}">
  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Heading2"><w:name w:val="heading 2"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="1"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="TOCHeading"><w:name w:val="TOC Heading"/><w:basedOn w:val="Heading1"/><w:pPr><w:outlineLvl w:val="9"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="ContentsHeading"><w:name w:val="Contents Heading"/><w:basedOn w:val="Heading1"/></w:style>
  <w:style w:type="paragraph" w:styleId="TOC1"><w:name w:val="toc 1"/><w:basedOn w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="TOC2"><w:name w:val="toc 2"/><w:basedOn w:val="Normal"/></w:style>
  <w:style w:type="paragraph" w:styleId="Chapter"><w:name w:val="Chapter Title"/><w:basedOn w:val="Normal"/><w:pPr><w:outlineLvl w:val="0"/></w:pPr></w:style>
  <w:style w:type="paragraph" w:styleId="ChapterLead"><w:name w:val="Chapter Lead"/><w:basedOn w:val="Chapter"/></w:style>
</w:styles>`;

export function makeDocx(
  body: DocxBlock[],
  opts: { styles?: boolean; title?: string } = {},
): Uint8Array {
  const doc = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="${W}" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
<w:body>
${body.map(block).join("\n")}
<w:sectPr/>
</w:body>
</w:document>`;
  const files: Record<string, Uint8Array> = {
    "[Content_Types].xml": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`,
    ),
    "_rels/.rels": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`,
    ),
    "word/_rels/document.xml.rels": strToU8(
      `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`,
    ),
    "word/document.xml": strToU8(doc),
  };
  if (opts.styles !== false) files["word/styles.xml"] = strToU8(STYLES);
  if (opts.title)
    files["docProps/core.xml"] = strToU8(
      `<?xml version="1.0"?><cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:title>${esc(opts.title)}</dc:title></cp:coreProperties>`,
    );
  return zipSync(files);
}

/** The first bytes of an old binary Word file (an OLE compound file), then junk. */
export function oleBytes(): Uint8Array {
  return new Uint8Array([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1, 1, 2, 3, 4, 5, 6, 7, 8]);
}
