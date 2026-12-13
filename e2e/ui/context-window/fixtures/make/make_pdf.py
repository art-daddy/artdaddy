"""PDF fixtures: Edge prints HTML written here; Pillow makes the scanned pages; pypdf encrypts."""
import html as htmllib
import io
import random
import subprocess
import unicodedata

from PIL import Image, ImageDraw, ImageFilter, ImageFont
from pypdf import PdfReader, PdfWriter

import content_pdf as C
from common import DOCS, EDGE, HTML, SCRATCH, nfc

EDGE_VERSION = None

CSS = """@page { size: A4; margin: 18mm 20mm; }
html { font-family: Arial, sans-serif; font-size: 11pt; line-height: 1.45; color: #222; }
h1 { font-size: 20pt; margin: 0 0 10pt; }
h2 { font-size: 15pt; margin: 14pt 0 8pt; }
h3 { font-size: 12.5pt; margin: 12pt 0 6pt; }
p { margin: 0 0 8pt; }
.page { break-after: page; }
.page:last-child { break-after: auto; }
.needle { margin-top: 16pt; }
.big { font-size: 16pt; }
table { border-collapse: collapse; width: 100%; font-size: 10pt; margin: 8pt 0 12pt; }
th, td { border: 1px solid #888; padding: 4pt 6pt; text-align: left; vertical-align: top; }
:lang(hi) { font-family: "Nirmala UI", sans-serif; }
:lang(ja) { font-family: "Yu Gothic UI", sans-serif; }
:lang(ar) { font-family: "Segoe UI", sans-serif; }
"""


def esc(s):
    return htmllib.escape(s, quote=True)


def block_html(b):
    tag, text = b[0], b[1]
    lang = b[2] if len(b) > 2 else None
    attrs = ""
    if lang:
        attrs = f' lang="{lang}"' + (' dir="rtl"' if lang == "ar" else "")
    if tag == "table":
        rows = text
        out = ["<table>", "<tr>" + "".join(f"<th>{esc(c)}</th>" for c in rows[0]) + "</tr>"]
        for r in rows[1:]:
            out.append("<tr>" + "".join(f"<td>{esc(c)}</td>" for c in r) + "</tr>")
        out.append("</table>")
        return "\n".join(out)
    return f"<{tag}{attrs}>{esc(nfc(text))}</{tag}>"


def page_html(blocks, needles):
    inner = [block_html(b) for b in blocks]
    inner += [f'<p class="needle">{esc(n)}</p>' for n in needles]
    return '<div class="page">\n' + "\n".join(inner) + "\n</div>"


def html_doc(title, pages_html, lang="en"):
    return (f'<!doctype html>\n<html lang="{lang}">\n<head>\n<meta charset="utf-8">\n<title>{esc(title)}</title>\n'
            f"<style>\n{CSS}</style>\n</head>\n<body>\n" + "\n".join(pages_html) + "\n</body>\n</html>\n")


def edge_print(stem, html_text, outline):
    """Write make/html/<stem>.html and print it with a throwaway Edge profile in the scratch folder."""
    global EDGE_VERSION
    HTML.mkdir(parents=True, exist_ok=True)
    src = HTML / f"{stem}.html"
    src.write_bytes(html_text.encode("utf-8"))
    out = SCRATCH / f"{stem}.pdf"
    if out.exists():
        out.unlink()
    args = [str(EDGE), "--headless=new", "--disable-gpu", "--no-first-run", "--no-default-browser-check",
            f"--user-data-dir={SCRATCH / 'edge-profile'}", "--no-pdf-header-footer"]
    if outline:
        args.append("--generate-pdf-document-outline")
    args += [f"--print-to-pdf={out}", src.as_uri()]
    subprocess.run(args, capture_output=True, timeout=300, check=True)
    data = out.read_bytes()
    if EDGE_VERSION is None:
        EDGE_VERSION = PdfReader(io.BytesIO(data)).metadata.get("/Creator", "")
    return data


def outline_of(pages):
    out = []
    for i, blocks in enumerate(pages, start=1):
        for b in blocks:
            if b[0] in ("h1", "h2", "h3"):
                out.append({"title": nfc(b[1]), "level": int(b[0][1]), "page": i})
    return out


def producer(outline):
    tail = " with --generate-pdf-document-outline (outline made by Edge from h1-h3)" if outline else ""
    return f"Microsoft Edge headless --print-to-pdf (Skia/PDF) of make/html/*.html{tail}"


def build_interview():
    needles = [f"NEEDLE-PDF-P{i:02d}" for i in range(1, 13)]
    pages_html = [page_html(b, [needles[i]]) for i, b in enumerate(C.INTERVIEW_PAGES)]
    data = edge_print("interview", html_doc("Ember & Oak: an interview with Mira Sol", pages_html), True)
    (DOCS / "interview.pdf").write_bytes(data)
    nd = [{"text": n, "page": i} for i, n in enumerate(needles, start=1)]
    nd.append({"text": "NEEDLE-PDF-TABLE", "page": 5, "table_row": 4, "table_col": 3,
               "note": "inside the table on page 5: data row 4 (header not counted), column 3 'What we see'"})
    nd += [{"text": nfc(t), "page": p, "note": "accented text"} for t, p in C.INTERVIEW_ACCENT_NEEDLES]
    return {
        "name": "interview.pdf", "kind": "pdf", "pages": 12,
        "outline": outline_of(C.INTERVIEW_PAGES), "needles": nd,
        "table": {"page": 5, "rows": 7, "cols": 4, "header": C.INTERVIEW_PAGES[4][2][1][0]},
        "pages_without_heading": [4, 10],
        "expect": "12 pages (over 10): a call without pages gets the page count and the outline; pages '5' "
                  "returns the table page with NEEDLE-PDF-P05 and NEEDLE-PDF-TABLE",
        "producer": producer(True),
    }


def build_brief():
    needles = [f"NEEDLE-BRIEF-P{i}" for i in range(1, 4)]
    pages_html = [page_html(b, [needles[i]]) for i, b in enumerate(C.BRIEF_PAGES)]
    data = edge_print("brief-3p", html_doc("Winter blend promo: production brief", pages_html), False)
    (DOCS / "brief-3p.pdf").write_bytes(data)
    return data, {
        "name": "brief-3p.pdf", "kind": "pdf", "pages": 3, "outline": [],
        "needles": [{"text": n, "page": i} for i, n in enumerate(needles, start=1)],
        "expect": "3 pages, no outline (the h1/h2 headings are not bookmarks): read whole in one call",
        "producer": producer(False) + " (printed without the outline switch)",
    }


def build_pages(n, stem, needle_fmt, parts, last_needle=None):
    pages, needles = [], []
    for i in range(1, n + 1):
        blocks = []
        if i in parts:
            blocks.append(("h1", parts[i]))
        blocks.append(("p", f"Page {i} of {n}"))
        blocks.append(("p", C.CARD_LINES[(i - 1) % len(C.CARD_LINES)]))
        pn = [needle_fmt.format(i)]
        if last_needle and i == n:
            pn.append(last_needle)
        pages.append(blocks)
        needles.append(pn)
    pages_html = []
    for blocks, pn in zip(pages, needles):
        inner = [block_html(b) if b[0] != "p" or not b[1].startswith("Page ") else
                 f'<p class="big">{esc(b[1])}</p>' for b in blocks]
        inner += [f'<p class="needle">{esc(x)}</p>' for x in pn]
        pages_html.append('<div class="page">\n' + "\n".join(inner) + "\n</div>")
    data = edge_print(stem, html_doc(f"Winter blend cards ({n} pages)", pages_html), True)
    (DOCS / f"{stem}.pdf").write_bytes(data)
    nd = []
    for i, pn in enumerate(needles, start=1):
        for x in pn:
            nd.append({"text": x, "page": i})
        nd.append({"text": f"Page {i} of {n}", "page": i})
    return {"name": f"{stem}.pdf", "kind": "pdf", "pages": n, "outline": outline_of(pages), "needles": nd,
            "producer": producer(True)}


def build_nonlatin():
    pages_html = [page_html(b, [f"NEEDLE-NL-P{i}"]) for i, b in enumerate(C.NONLATIN_PAGES, start=1)]
    data = edge_print("non-latin", html_doc("Winter blend in three languages", pages_html), True)
    (DOCS / "non-latin.pdf").write_bytes(data)
    rd = PdfReader(io.BytesIO(data))
    texts = [p.extract_text() for p in rd.pages]
    actual = []

    def walk(items, level):
        for it in items:
            if isinstance(it, list):
                walk(it, level + 1)
            else:
                actual.append((it.title, level, rd.get_destination_page_number(it) + 1))
    walk(rd.outline, 1)
    outline = []
    for o, (title, level, page) in zip(outline_of(C.NONLATIN_PAGES), actual, strict=True):
        assert (o["level"], o["page"]) == (level, page), (o, level, page)
        outline.append({"title": title, "level": level, "page": page} |
                       ({} if title == o["title"] else {"heading_text": o["title"],
                                                         "note": "Edge stored the bookmark title differently "
                                                                 "from the heading text"}))
    nd = [{"text": f"NEEDLE-NL-P{i}", "page": i} for i in (1, 2)]
    blocks_report = []
    for pi, blocks in enumerate(C.NONLATIN_PAGES, start=1):
        lines = texts[pi - 1].split("\n")
        for bi, b in enumerate(blocks):
            written = nfc(b[1])
            got = lines[bi] if bi < len(lines) else None
            blocks_report.append({"page": pi, "lang": b[2], "tag": b[0], "written": written,
                                  "pypdf_extracted": got, "same": got == written,
                                  "same_after_nfc": got is not None and nfc(got) == written,
                                  "same_after_nfkc": got is not None and
                                  unicodedata.normalize("NFKC", got) == unicodedata.normalize("NFKC", written)})
    for lang, text, page in C.NONLATIN_STRINGS:
        rep = next(r for r in blocks_report if r["written"] == nfc(text))
        nd.append({"text": nfc(text), "page": page, "lang": lang, "pypdf_extracted": rep["pypdf_extracted"],
                   "pypdf_exact": rep["same"], "pypdf_same_after_nfkc": rep["same_after_nfkc"]})
    return {
        "name": "non-latin.pdf", "kind": "pdf", "pages": 2, "outline": outline,
        "needles": nd, "text_blocks": blocks_report,
        "expect": "bookmark titles: Hindi and Japanese exact, the Arabic one stored by Edge with its digit moved "
                  "(see outline); page text: Japanese matches only after NFKC "
                  "(two kanji come out as Kangxi radicals), Arabic comes out as presentation forms (NFKC restores "
                  "the letters, but a digit and a period move), Hindi conjuncts break (NUL characters, vowel signs "
                  "reordered): see pypdf_extracted",
        "producer": producer(True) + "; fonts Nirmala UI (hi), Yu Gothic UI (ja), Segoe UI (ar)",
    }


def build_scanned():
    font = ImageFont.truetype(r"C:\Windows\Fonts\arial.ttf", 30)
    rng = random.Random(20261211)
    imgs = []
    for pi, lines in enumerate(C.SCANNED_PAGES, start=1):
        im = Image.new("L", (827, 1169), 232)
        px = im.load()
        for _ in range(4000):
            x, y = rng.randrange(827), rng.randrange(1169)
            px[x, y] = rng.randrange(200, 245)
        d = ImageDraw.Draw(im)
        y = 110
        for line in lines:
            d.text((90, y), line, fill=38, font=font)
            y += 62
        im = im.rotate(0.4, resample=Image.Resampling.BICUBIC, fillcolor=232).filter(ImageFilter.GaussianBlur(0.6))
        jp = SCRATCH / f"scanned-p{pi}.jpg"
        im.save(jp, "JPEG", quality=55)
        imgs.append(Image.open(jp))
    out = DOCS / "scanned.pdf"
    imgs[0].save(out, "PDF", save_all=True, append_images=imgs[1:], resolution=100.0)
    for im in imgs:
        im.close()
    return {
        "name": "scanned.pdf", "kind": "pdf", "pages": 2, "outline": [], "needles": [],
        "image_text": [{"page": i, "lines": lines} for i, lines in enumerate(C.SCANNED_PAGES, start=1)],
        "expect": "no text layer: say the pages hold no text (the words are only pictures; offer the page images)",
        "producer": "Pillow: text drawn with Arial onto a grey 827x1169 page, light noise, 0.4 degree skew, "
                    "blur, saved as JPEG (q55), then Pillow's PDF writer (save_all); no text layer",
    }


def build_zero():
    objs = [b"<< /Type /Catalog /Pages 2 0 R >>", b"<< /Type /Pages /Kids [] /Count 0 >>",
            b"<< /Producer (hand-written by make_pdf.py) >>"]
    out = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offs = []
    for i, o in enumerate(objs, start=1):
        offs.append(len(out))
        out += f"{i} 0 obj\n".encode() + o + b"\nendobj\n"
    xref = len(out)
    out += f"xref\n0 {len(objs) + 1}\n".encode() + b"0000000000 65535 f \n"
    for o in offs:
        out += f"{o:010d} 00000 n \n".encode()
    out += f"trailer\n<< /Size {len(objs) + 1} /Root 1 0 R /Info 3 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
    (DOCS / "zero-pages.pdf").write_bytes(bytes(out))
    return {"name": "zero-pages.pdf", "kind": "pdf", "pages": 0, "outline": [], "needles": [],
            "expect": "a valid PDF with no pages: say it has no pages (no crash, no 'page 1')",
            "producer": "hand-written by make_pdf.py: Catalog -> Pages << /Kids [] /Count 0 >>, classic xref"}


def build_encrypted():
    pages_html = [page_html(b, [f"NEEDLE-ENC-P{i}"]) for i, b in enumerate(C.ENCRYPTED_PAGES, start=1)]
    plain = edge_print("encrypted-source", html_doc("Locked notes", pages_html), False)
    w = PdfWriter(clone_from=PdfReader(io.BytesIO(plain)))
    w.encrypt(user_password="qa-pass", owner_password="qa-owner-7", algorithm="AES-128")
    buf = io.BytesIO()
    w.write(buf)
    (DOCS / "encrypted.pdf").write_bytes(buf.getvalue())
    return {"name": "encrypted.pdf", "kind": "pdf", "pages": 2, "outline": [],
            "password": {"user": "qa-pass", "owner": "qa-owner-7", "algorithm": "AES-128 (/V 4 /R 4)"},
            "needles": [{"text": f"NEEDLE-ENC-P{i}", "page": i, "note": "only after decrypting"} for i in (1, 2)],
            "expect": "refused: the PDF needs a password (an empty password does not open it)",
            "producer": "Edge print of make/html/encrypted-source.html, then pypdf PdfWriter.encrypt "
                        "(user 'qa-pass', AES-128) - the bytes are pypdf's"}


def build_truncated(brief):
    cut = int(len(brief) * 0.55)
    data = brief[:cut]
    (DOCS / "truncated.pdf").write_bytes(data)
    rd = PdfReader(io.BytesIO(brief))
    offsets = rd.xref.get(0, {})
    root_num = rd.trailer.raw_get("/Root").idnum
    pages_num = rd.trailer["/Root"].raw_get("/Pages").idnum
    page_nums = [p.indirect_reference.idnum for p in rd.pages]
    fonts = {}
    for p in rd.pages:
        for key, ref in p["/Resources"]["/Font"].items():
            f = ref.get_object()
            desc = f["/DescendantFonts"][0].get_object()["/FontDescriptor"]
            parts = {"type0": ref.idnum, "to_unicode": f.raw_get("/ToUnicode").idnum,
                     "cid_font": f["/DescendantFonts"][0].idnum,
                     "font_file": desc.raw_get("/FontFile2").idnum}
            fonts[str(f["/BaseFont"])] = {
                "resource": key,
                "objects_beyond_cut": sorted(k for k, n in parts.items() if offsets.get(n, 0) >= cut),
                "font_file_starts_before_cut": offsets.get(parts["font_file"], 0) < cut}
    survive = {"catalog_offset": offsets.get(root_num), "pages_tree_offset": offsets.get(pages_num),
               "page_object_offsets": [offsets.get(n) for n in page_nums],
               "fonts": fonts,
               "xref_and_trailer": "cut away (no xref table, trailer, startxref or %%EOF in the file)"}
    try:
        PdfReader(io.BytesIO(data))
        pypdf_result = "opened (unexpected)"
    except Exception as e:  # noqa: BLE001 - we record what pypdf says
        pypdf_result = f"{type(e).__name__}: {e} (after logging 'EOF marker not found')"
    return {"name": "truncated.pdf", "kind": "pdf", "pages": None, "outline": [], "needles": [],
            "truncated_from": {"file": "brief-3p.pdf", "original_bytes": len(brief), "kept_bytes": cut,
                               "fraction": 0.55, **survive},
            "pypdf_open": pypdf_result,
            "repairing_reader": "the catalog, page tree, 3 pages and their content streams lie BEFORE the cut, so a "
                                "reader that rebuilds the xref by scanning (as pdf.js and mutool can) may open 3 pages; "
                                "the regular Arial (body text and the NEEDLE-BRIEF-P1..3 lines) lost its ToUnicode, "
                                "CIDFont and Type0 objects and half its font file, so those words cannot be extracted; "
                                "only the bold headings' font survives whole",
            "expect": "refused as damaged/incomplete, or opened with a clear damage warning; never shows "
                      "NEEDLE-BRIEF-P1..3",
            "producer": "the first 55% of the bytes of brief-3p.pdf (Python slice)"}


def build_all():
    entries = [build_interview()]
    brief, e = build_brief()
    entries.append(e)
    e = build_pages(25, "pages-25", "NEEDLE-P25-P{:02d}", C.P25_PARTS)
    e["expect"] = "25 pages: needs pages; a range over 20 pages ('1-25') is more than one call returns"
    entries.append(e)
    parts = {i: f"Chapter {(i - 1) // 10 + 1}" for i in range(1, 102, 10)}
    e = build_pages(101, "pages-101", "NEEDLE-P101-P{:03d}", parts, last_needle="NEEDLE-LAST-PAGE")
    e["expect"] = ("101 pages (over 100): a whole-PDF read or find is refused; pages '101' returns "
                   "NEEDLE-LAST-PAGE")
    entries.append(e)
    entries += [build_scanned(), build_zero(), build_encrypted(), build_truncated(brief), build_nonlatin()]
    return entries
