"""style-guide.docx, no-headings.docx, localized-headings.docx, legacy.doc and broken.docx."""
import struct

import content_docx as C
from common import DOCS, nfc
from ooxml import W_NS, XML_HEAD, english_styles, german_styles, package, para, run, t

PRODUCER = ("hand-written OOXML by make/make_docx.py + make/ooxml.py (Python zipfile, fixed timestamps); "
            "never opened or saved by Word")
NUMBERING = (XML_HEAD + f'<w:numbering xmlns:w="{W_NS}">'
             '<w:abstractNum w:abstractNumId="0"><w:nsid w:val="5A1F3C21"/><w:multiLevelType w:val="hybridMultilevel"/>'
             '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="\uf0b7"/>'
             '<w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr><w:rPr><w:rFonts'
             ' w:ascii="Symbol" w:hAnsi="Symbol" w:hint="default"/></w:rPr></w:lvl>'
             '<w:lvl w:ilvl="1"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="o"/>'
             '<w:lvlJc w:val="left"/><w:pPr><w:ind w:left="1440" w:hanging="360"/></w:pPr><w:rPr><w:rFonts'
             ' w:ascii="Courier New" w:hAnsi="Courier New" w:cs="Courier New" w:hint="default"/></w:rPr></w:lvl>'
             '</w:abstractNum>'
             '<w:abstractNum w:abstractNumId="1"><w:nsid w:val="2B7D4E90"/><w:multiLevelType w:val="hybridMultilevel"/>'
             '<w:lvl w:ilvl="0"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="%1."/>'
             '<w:lvlJc w:val="left"/><w:pPr><w:ind w:left="720" w:hanging="360"/></w:pPr></w:lvl>'
             '</w:abstractNum>'
             '<w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>'
             '<w:num w:numId="2"><w:abstractNumId w:val="1"/></w:num></w:numbering>')
FOOTNOTES = (XML_HEAD + f'<w:footnotes xmlns:w="{W_NS}">'
             '<w:footnote w:type="separator" w:id="-1"><w:p><w:pPr><w:spacing w:after="0" w:line="240"'
             ' w:lineRule="auto"/></w:pPr><w:r><w:separator/></w:r></w:p></w:footnote>'
             '<w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:pPr><w:spacing w:after="0" w:line="240"'
             ' w:lineRule="auto"/></w:pPr><w:r><w:continuationSeparator/></w:r></w:p></w:footnote>'
             '<w:footnote w:id="1"><w:p><w:pPr><w:pStyle w:val="FootnoteText"/></w:pPr><w:r><w:rPr><w:rStyle'
             ' w:val="FootnoteReference"/></w:rPr><w:footnoteRef/></w:r>'
             + run(" " + C.FOOTNOTE_TEXT + " NEEDLE-DOCX-FOOTNOTE") + "</w:p></w:footnote></w:footnotes>")
TOC_PAGES = {"1": 1, "1.1": 1, "1.2": 1, "2": 1, "2.1": 1, "2.1.1": 2, "2.1.2": 2, "2.2": 2, "3": 2, "3.1": 2,
             "4": 3, "4.1": 3, "4.2": 3, "5": 3, "6": 3}


def needle_for(number):
    parts = (number.split(".") + ["0", "0"])[:3]
    return "NEEDLE-DOCX-S" + "-".join(parts)


def fld(kind):
    return f'<w:r><w:fldChar w:fldCharType="{kind}"/></w:r>'


def instr(text):
    return f'<w:r>{t(text, "w:instrText")}</w:r>'


def toc_block(sections):
    paras = [para(run("Contents"), "TOCHeading")]
    tabs = '<w:tabs><w:tab w:val="right" w:leader="dot" w:pos="9016"/></w:tabs>'
    for i, (level, title, number, _body) in enumerate(sections):
        anchor = f"_Toc{200000001 + i}"
        lead = (fld("begin") + instr(' TOC \\o "1-3" \\h \\z \\u ') + fld("separate")) if i == 0 else ""
        link = (f'<w:hyperlink w:anchor="{anchor}" w:history="1">' + run(title) + "<w:r><w:tab/></w:r>"
                + fld("begin") + instr(f" PAGEREF {anchor} \\h ") + fld("separate")
                + run(str(TOC_PAGES[number])) + fld("end") + "</w:hyperlink>")
        paras.append(para(lead + link, f"TOC{level}", tabs))
    paras.append(para(fld("end")))
    return ('<w:sdt><w:sdtPr><w:id w:val="1904872311"/><w:docPartObj><w:docPartGallery w:val="Table of Contents"/>'
            '<w:docPartUnique/></w:docPartObj></w:sdtPr><w:sdtContent>' + "".join(paras) + "</w:sdtContent></w:sdt>")


def cell(text, width, span=None, vmerge=None):
    tcpr = f'<w:tcW w:w="{width}" w:type="dxa"/>'
    if span:
        tcpr += f'<w:gridSpan w:val="{span}"/>'
    if vmerge == "restart":
        tcpr += '<w:vMerge w:val="restart"/>'
    elif vmerge == "continue":
        tcpr += "<w:vMerge/>"
    return f"<w:tc><w:tcPr>{tcpr}</w:tcPr>" + (para(run(text)) if text else "<w:p/>") + "</w:tc>"


def table(rows, kind):
    col = 3005
    out = ['<w:tbl><w:tblPr><w:tblStyle w:val="TableGrid"/><w:tblW w:w="0" w:type="auto"/><w:tblLook w:val="04A0"'
           ' w:firstRow="1" w:lastRow="0" w:firstColumn="1" w:lastColumn="0" w:noHBand="0" w:noVBand="1"/>'
           "</w:tblPr><w:tblGrid>" + f'<w:gridCol w:w="{col}"/>' * 3 + "</w:tblGrid>"]
    for r in rows:
        cells = []
        for c in r:
            if kind == "span" and isinstance(c, tuple):
                cells.append(cell(c[0], col * c[1], span=c[1]))
            elif kind == "vmerge" and isinstance(c, tuple):
                cells.append(cell(c[0], col, vmerge=c[1]))
            else:
                cells.append(cell(c, col))
        out.append("<w:tr>" + "".join(cells) + "</w:tr>")
    out.append("</w:tbl>")
    return "".join(out)


def style_guide():
    body = [para(run(C.STYLE_GUIDE_TITLE), "Title"),
            para(run(C.STYLE_GUIDE_PREAMBLE + " NEEDLE-DOCX-PREAMBLE")),
            toc_block(C.STYLE_GUIDE_SECTIONS)]
    needles = [{"text": "NEEDLE-DOCX-PREAMBLE", "section": None,
                "note": "before the first heading (title + preamble + TOC belong to no section)"}]
    outline = []
    for i, (level, title, number, items) in enumerate(C.STYLE_GUIDE_SECTIONS):
        needle = needle_for(number)
        needles.append({"text": needle, "section": number, "section_title": title})
        outline.append({"title": title, "level": level, "section": number})
        if items and items[0] == "@pagebreak-before":
            body.append(para('<w:r><w:br w:type="page"/></w:r>'))
            items = items[1:]
        bm = f'<w:bookmarkStart w:id="{i + 1}" w:name="_Toc{200000001 + i}"/>'
        body.append(para(bm + run(title) + f'<w:bookmarkEnd w:id="{i + 1}"/>', f"Heading{level}"))
        placed = False
        for it in items:
            if it == "@table1":
                body.append(table(C.TABLE1, "span"))
            elif it == "@table2":
                body.append(table(C.TABLE2, "vmerge"))
            elif it == "@bullets":
                for lvl, text in C.BULLETS:
                    body.append(para(run(text), "ListParagraph",
                                     f'<w:numPr><w:ilvl w:val="{lvl}"/><w:numId w:val="1"/></w:numPr>'))
            elif it == "@numbered":
                for text in C.NUMBERED:
                    body.append(para(run(text), "ListParagraph",
                                     '<w:numPr><w:ilvl w:val="0"/><w:numId w:val="2"/></w:numPr>'))
            elif it == "@footnote":
                body.append(para(run(C.FOOTNOTE_LEAD) + '<w:r><w:rPr><w:rStyle w:val="FootnoteReference"/>'
                                 '</w:rPr><w:footnoteReference w:id="1"/></w:r>' + run(" " + needle)))
                placed = True
            elif it == "@tracked":
                body.append(para(
                    run(needle + " " + C.TRACKED_BEFORE)
                    + '<w:del w:id="9001" w:author="QA Fixture" w:date="2026-12-01T10:00:00Z"><w:r>'
                    + t(C.TRACKED_DELETED, "w:delText") + "</w:r></w:del>"
                    + '<w:ins w:id="9002" w:author="QA Fixture" w:date="2026-12-01T10:01:00Z">'
                    + run(C.TRACKED_INSERTED) + "</w:ins>" + run(C.TRACKED_AFTER)))
                placed = True
            elif it == "@hyperlink":
                body.append(para(run(C.HYPERLINK_BEFORE) + '<w:hyperlink r:id="rId10" w:history="1"><w:r><w:rPr>'
                                 '<w:rStyle w:val="Hyperlink"/></w:rPr>' + t(C.HYPERLINK_TEXT) + "</w:r></w:hyperlink>"
                                 + run(C.HYPERLINK_AFTER)))
            else:
                body.append(para(run(it if placed else f"{it} {needle}")))
                placed = True
        assert placed, number
    parts = package(DOCS / "style-guide.docx", C.STYLE_GUIDE_TITLE, "en-GB", "".join(body), english_styles(True),
                    numbering=NUMBERING, footnotes=FOOTNOTES, links=[("rId10", C.HYPERLINK_TARGET)])
    needles += [
        {"text": "NEEDLE-DOCX-TABLE1", "section": "2.1", "table": 1, "row": 3, "col": 1,
         "note": "in the merged cell (gridSpan=2) of table 1"},
        {"text": "NEEDLE-DOCX-TABLE2", "section": "5", "table": 2, "row": 3, "col": 3,
         "note": "in table 2, the row whose first cell continues the vMerge of 'Day 1'"},
        {"text": "NEEDLE-DOCX-FOOTNOTE", "section": "3.1", "where": "word/footnotes.xml, footnote 1",
         "note": "footnote text; its reference mark is in section 3.1"},
        {"text": "NEEDLE-DOCX-INSERTED", "section": "4.2", "where": "w:ins (tracked insertion): current text"},
        {"text": "NEEDLE-DOCX-DELETED", "section": "4.2", "where": "w:del/w:delText (tracked deletion)",
         "current_text": False, "note": "deleted text: should NOT be shown as current text"},
    ]
    s42 = needle_for("4.2")
    return {
        "name": "style-guide.docx", "kind": "docx", "sections": len(C.STYLE_GUIDE_SECTIONS), "top_level_sections": 6,
        "outline": outline, "needles": needles, "zip_parts": parts,
        "heading_styles": {"Heading1": 0, "Heading2": 1, "Heading3": 2,
                           "note": "styleId -> w:outlineLvl in styles.xml (built-in names 'heading 1'..'heading 3')"},
        "not_headings": [
            "the Title paragraph (style Title)",
            "'Contents' (style TOCHeading: basedOn Heading1 but its own w:outlineLvl 9 = body text, as Word writes it)",
            "the 15 cached TOC entry lines (styles TOC1-TOC3 inside the w:sdt 'Table of Contents'; same words as the "
            "headings, plus a tab and a cached page number)"],
        "toc": {"sdt_gallery": "Table of Contents", "field": 'TOC \\o "1-3" \\h \\z \\u', "entries": 15,
                "cached_page_numbers": TOC_PAGES, "note": "cached page numbers are invented, not real pagination"},
        "tables": [
            {"index": 1, "section": "2.1", "rows": 4, "grid_cols": 3,
             "merge": "row 3: first cell spans grid columns 1-2 (w:gridSpan 2), so row 3 has 2 cells",
             "cells": [[c if isinstance(c, str) else c[0] for c in r] for r in C.TABLE1]},
            {"index": 2, "section": "5", "rows": 5, "grid_cols": 3,
             "merge": "column 1: 'Day 1' spans rows 2-3, 'Day 2' rows 4-5 (w:vMerge restart + continue; the "
                      "continue cells are empty)",
             "cells": [[c if isinstance(c, str) else (c[0] or "") for c in r] for r in C.TABLE2]}],
        "lists": [{"section": "3", "kind": "bullet", "items": [x[1] for x in C.BULLETS],
                   "levels": [x[0] for x in C.BULLETS],
                   "note": "bullets come from numbering.xml (lvlText U+F0B7 in the Symbol font, as Word writes it); "
                           "the paragraph text has no bullet character"},
                  {"section": "6", "kind": "decimal", "items": C.NUMBERED,
                   "note": "the numbers 1. 2. 3. come from numbering.xml, not from the text"}],
        "hyperlink": {"section": "6", "text": C.HYPERLINK_TEXT, "target": C.HYPERLINK_TARGET, "rel_id": "rId10"},
        "tracked_changes": {
            "section": "4.2", "author": "QA Fixture", "deleted": C.TRACKED_DELETED.strip(),
            "inserted": C.TRACKED_INSERTED.strip(),
            "current_text": f"{s42} {C.TRACKED_BEFORE}{C.TRACKED_INSERTED}{C.TRACKED_AFTER}",
            "original_text": f"{s42} {C.TRACKED_BEFORE}{C.TRACKED_DELETED}{C.TRACKED_AFTER}",
            "deleted_words_unique": ["midnight", "jazz", "loop"],
            "inserted_words_unique": ["sunrise", "piano"]},
        "footnote": {"id": 1, "text": C.FOOTNOTE_TEXT + " NEEDLE-DOCX-FOOTNOTE", "referenced_in_section": "3.1"},
        "page_break": {"before_section": "4",
                       "how": "an otherwise empty paragraph holding <w:br w:type=\"page\"/>, just before the heading"},
        "expect": "15 sections (6 top level) from Heading1-3; the TOC lines and 'Contents' are not sections; "
                  "section '4.2' holds the tracked change: deleted words not shown as current text",
        "producer": PRODUCER,
    }


def no_headings():
    paras, texts = [], []
    pool = C.PLAIN_SENTENCES
    needles_at = {1: "NEEDLE-NOHEAD-P001", 75: "NEEDLE-NOHEAD-P075", 120: "NEEDLE-NOHEAD-P120",
                  150: "NEEDLE-NOHEAD-P150"}
    for i in range(1, 151):
        words, k = [f"[p{i:03d}]"], (i * 7) % len(pool)
        while len(" ".join(words)) < 780:
            words.append(pool[k % len(pool)])
            k += 1
        if i in needles_at:
            words.append(needles_at[i])
        text = " ".join(words)
        texts.append(text)
        paras.append(para(run(text)))
    package(DOCS / "no-headings.docx", "Ember & Oak: notes without headings", "en-GB", "".join(paras),
            english_styles(False))
    joined = "\n".join(texts)
    ascii_n = sum(1 for ch in joined if ord(ch) < 0x80)
    est = -(-ascii_n // 4) + (len(joined) - ascii_n)
    return {
        "name": "no-headings.docx", "kind": "docx", "paragraphs": 150, "sections": 0, "outline": [],
        "needles": [{"text": v, "paragraph": k} for k, v in needles_at.items()],
        "paragraph_marker": "every paragraph starts with [pNNN] (NNN = its 1-based number)",
        "text_chars": len(joined), "est_tokens": est,
        "styles_defined_but_unused": ["Heading1", "Heading2"],
        "expect": "no outline (Heading styles are defined in styles.xml but no paragraph uses them); about "
                  f"{est:,} estimated tokens of text, so one read is capped by tokens and the rest needs offset",
        "producer": PRODUCER,
    }


def localized():
    style_of = {"h1": "berschrift1", "h2": "berschrift2", "mychapter": "MyChapter", "kapitel2": "Kapitel2"}
    how = {"h1": "localized styleId 'berschrift1' (w:name 'heading 1', w:outlineLvl 0 in the style)",
           "h2": "localized styleId 'berschrift2' (w:name 'heading 2', w:outlineLvl 1 in the style)",
           "mychapter": "custom style 'MyChapter' (w:name 'My Chapter') basedOn berschrift1 with its own outlineLvl 0",
           "direct": "default paragraph style 'Standard' + direct <w:outlineLvl w:val=\"1\"/> in the paragraph's pPr",
           "kapitel2": "custom style 'Kapitel2' (w:name 'Kapitel 2') basedOn berschrift2, no outlineLvl of its own: "
                       "inherits level 2 through basedOn"}
    body = [para(run(nfc(C.DE_TITLE)), "Titel"), para(run(nfc(C.DE_PREAMBLE) + " NEEDLE-DE-PREAMBLE"))]
    outline, needles = [], [{"text": "NEEDLE-DE-PREAMBLE", "section": None, "note": "before the first heading"}]
    for kind, title, number, texts in C.DE_SECTIONS:
        title = nfc(title)
        a, b = (number.split(".") + ["0"])[:2]
        needle = f"NEEDLE-DE-S{a}-{b}"
        level = 1 if "." not in number else 2
        if kind == "direct":
            body.append(para('<w:r><w:rPr><w:b/><w:sz w:val="26"/></w:rPr>' + t(title) + "</w:r>", None,
                             '<w:keepNext/><w:outlineLvl w:val="1"/>'))
        else:
            body.append(para(run(title), style_of[kind]))
        for j, text in enumerate(texts):
            body.append(para(run(nfc(text) + (" " + needle if j == 0 else ""))))
        outline.append({"title": title, "level": level, "section": number, "detected_by": how[kind]})
        needles.append({"text": needle, "section": number, "section_title": title})
    package(DOCS / "localized-headings.docx", nfc(C.DE_TITLE), "de-DE", "".join(body), german_styles())
    return {
        "name": "localized-headings.docx", "kind": "docx", "sections": len(C.DE_SECTIONS), "top_level_sections": 4,
        "outline": outline, "needles": needles,
        "styles": {"Standard": "default paragraph style, w:name 'Normal'", "Titel": "w:name 'Title' (not a heading)",
                   "berschrift1": "w:name 'heading 1', outlineLvl 0", "berschrift2": "w:name 'heading 2', outlineLvl 1",
                   "MyChapter": "basedOn berschrift1, own outlineLvl 0",
                   "Kapitel2": "basedOn berschrift2, no own outlineLvl"},
        "no_styleId_Heading1": True,
        "expect": "8 sections (4 top level): headings found by outline level (style, inherited or direct), not by "
                  "the English styleId 'Heading1'; the Titel paragraph is not a section",
        "producer": PRODUCER + "; style ids as German Word writes them",
    }


def legacy_doc():
    hdr = bytearray(512)
    hdr[0:8] = bytes.fromhex("D0CF11E0A1B11AE1")
    struct.pack_into("<HHHHH", hdr, 24, 0x003E, 0x0003, 0xFFFE, 0x0009, 0x0006)
    struct.pack_into("<I", hdr, 44, 1)        # number of FAT sectors
    struct.pack_into("<I", hdr, 48, 1)        # first directory sector
    struct.pack_into("<I", hdr, 56, 0x1000)   # mini stream cutoff
    struct.pack_into("<I", hdr, 60, 0xFFFFFFFE)
    struct.pack_into("<I", hdr, 68, 0xFFFFFFFE)
    struct.pack_into("<I", hdr, 76, 0)        # DIFAT[0] = sector 0
    for off in range(80, 512, 4):
        struct.pack_into("<I", hdr, off, 0xFFFFFFFF)
    body = bytearray()
    seed = 0x0D0C
    for _ in range(8 * 512):
        seed = (seed * 1103515245 + 12345) & 0x7FFFFFFF
        body.append((seed >> 16) & 0xFF)
    name = "Root Entry".encode("utf-16-le")
    body[512:512 + len(name)] = name
    marker = b"Word.Document.8\x00NEEDLE-DOC-LEGACY winter blend notes"
    body[2048:2048 + len(marker)] = marker
    data = bytes(hdr + body)
    (DOCS / "legacy.doc").write_bytes(data)
    return {"name": "legacy.doc", "kind": "doc", "needles": [
                {"text": "NEEDLE-DOC-LEGACY", "byte_offset": 512 + 2048 + len(b"Word.Document.8\x00"),
                 "note": "plain ASCII inside the filler: a reader that refuses must not show it"}],
            "signature": "D0 CF 11 E0 A1 B1 1A E1 (OLE/CFB)",
            "expect": "refused: old binary Word (.doc) - say to save it as .docx; the needle must not appear",
            "producer": "make_docx.py: a 512-byte CFB header (signature, version 3, 512-byte sectors) + 4 KB of "
                        "LCG filler; NOT a real Word file - only sniffs like one"}


def broken_docx():
    data = ("This is not a Word document. It is plain text that was saved with a .docx name. "
            "NEEDLE-BROKEN-DOCX\r\n").encode("ascii")
    (DOCS / "broken.docx").write_bytes(data)
    return {"name": "broken.docx", "kind": "docx", "needles": [{"text": "NEEDLE-BROKEN-DOCX", "line": 1}],
            "encoding": "ascii", "line_ends": "crlf",
            "expect": "refused: not a valid Word file (not a zip); must not crash",
            "producer": "make_docx.py: ASCII text bytes named .docx"}


def build_all():
    return [style_guide(), no_headings(), localized(), legacy_doc(), broken_docx()]
