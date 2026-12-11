"""Prove documents/manifest.json true by reading every fixture back with independent readers.

    python e2e/ui/context-window/fixtures/make/verify_documents.py

pypdf for PDFs, zipfile + ElementTree for Word, own SRT/VTT parsers, the csv and json modules for
data files. Also runs generate.mjs once (make/check_generators.mjs) into the scratch folder and checks
what it wrote the same way. One PASS/FAIL line per file; exit 1 on any failure. Imports nothing from
the make_* scripts.
"""
import csv
import hashlib
import io
import json
import logging
import os
import re
import shutil
import subprocess
import sys
import unicodedata
import zipfile
from pathlib import Path

from pypdf import PdfReader
from pypdf.errors import FileNotDecryptedError

sys.dont_write_bytecode = True  # no __pycache__ inside the repository
sys.path.insert(0, str(Path(__file__).resolve().parent))
from verify_ooxml import check_docx  # noqa: E402
from verify_subs import check_srt, check_vtt  # noqa: E402

logging.getLogger("pypdf").setLevel(logging.ERROR)
MAKE = Path(__file__).resolve().parent
DOCS = MAKE.parent / "documents"
REPO = MAKE.parents[4]
SCRATCH = REPO / "reports" / "qa" / "ctxw-fixtures-scratch"
BUDGET = 1_500_000
# Built at run time from whoever runs this, so no real name is written into the (public) repository.
_WHO = {w for w in (os.environ.get("USERNAME"), os.environ.get("USER"), Path.home().name) if w and len(w) >= 4}
PRIVATE = [re.compile(rb"[a-z]:[\\/]+users[\\/]", re.I), re.compile(rb"file:/{3}", re.I),
           *[re.compile(re.escape(w.encode()), re.I) for w in sorted(_WHO)]]
EMAIL = re.compile(rb"[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+\.[A-Za-z]{2,}")


# ---- PDF -------------------------------------------------------------------------------------------
def flat_outline(rd):
    out = []

    def go(items, level):
        for it in items:
            if isinstance(it, list):
                go(it, level + 1)
            else:
                out.append({"title": it.title, "level": level, "page": rd.get_destination_page_number(it) + 1})
    go(rd.outline, 1)
    return out


def needle_pages(texts, needle):
    return [i for i, t in enumerate(texts, start=1) if needle in t]


def check_pdf(e, data):
    name = e["name"]
    if name == "truncated.pdf":
        return check_truncated(e, data)
    p = []
    rd = PdfReader(io.BytesIO(data))
    if name == "encrypted.pdf":
        if not rd.is_encrypted:
            return ["not encrypted"]
        try:
            rd.pages[0].extract_text()
            p.append("pages readable without the password")
        except FileNotDecryptedError:
            pass
        if int(PdfReader(io.BytesIO(data)).decrypt("")) != 0:
            p.append("opens with an empty password")
        if rd.decrypt(e["password"]["user"]).name != "USER_PASSWORD":
            return p + ["the user password does not open it"]
        enc = rd.trailer["/Encrypt"]
        if (enc["/V"], enc["/R"], enc["/CF"]["/StdCF"]["/CFM"]) != (4, 4, "/AESV2"):
            p.append(f"encryption is not AES-128: V{enc['/V']} R{enc['/R']}")
    if len(rd.pages) != e["pages"]:
        return p + [f"{len(rd.pages)} pages != {e['pages']}"]
    if name == "zero-pages.pdf":
        pages = rd.trailer["/Root"]["/Pages"]
        if pages["/Count"] != 0 or list(pages["/Kids"]) != []:
            p.append("page tree is not /Count 0 with no kids")
        return p
    texts = [pg.extract_text() for pg in rd.pages]
    if name == "scanned.pdf":
        for i, (pg, t) in enumerate(zip(rd.pages, texts), start=1):
            if t.strip():
                p.append(f"page {i} has extractable text {t[:40]!r}")
            xo = pg["/Resources"].get("/XObject", {})
            if not any(o.get_object().get("/Filter") == "/DCTDecode" for o in xo.values()):
                p.append(f"page {i} has no JPEG image")
            if "/Font" in pg["/Resources"]:
                p.append(f"page {i} has fonts")
        return p
    got = flat_outline(rd)
    if got != [{k: o[k] for k in ("title", "level", "page")} for o in e["outline"]]:
        p.append(f"outline differs: {got[:3]}...")
    for o in e["outline"]:
        if "heading_text" in o and o["heading_text"] == o["title"]:
            p.append(f"heading_text claim for {o['title']!r} does not hold")
    for nd in e["needles"]:
        if "pypdf_extracted" in nd:
            where = needle_pages(texts, nd["pypdf_extracted"])
            if where != [nd["page"]]:
                p.append(f"pypdf text of {nd['text']!r} found on pages {where}")
            exact = needle_pages(texts, nd["text"])
            if bool(exact) != nd["pypdf_exact"]:
                p.append(f"{nd['text']!r}: verbatim on pages {exact}, manifest says exact={nd['pypdf_exact']}")
            nfkc = [unicodedata.normalize("NFKC", t) for t in texts]
            same = nd["page"] in needle_pages(nfkc, unicodedata.normalize("NFKC", nd["text"]))
            if same != nd["pypdf_same_after_nfkc"]:
                p.append(f"{nd['text']!r}: NFKC match {same} != manifest")
            continue
        where = needle_pages(texts, nd["text"])
        if where != [nd["page"]]:
            p.append(f"{nd['text']!r} on pages {where}, expected [{nd['page']}]")
    for b in e.get("text_blocks", []):
        if b["pypdf_extracted"] not in texts[b["page"] - 1].split("\n"):
            p.append(f"block {b['written']!r}: recorded extraction is not a line of page {b['page']}")
    if "table" in e:
        tp = texts[e["table"]["page"] - 1]
        if not all(h in tp for h in e["table"]["header"]):
            p.append("table header cells not on the table page")
    return p


def check_truncated(e, data):
    p = []
    src = (DOCS / e["truncated_from"]["file"]).read_bytes()
    kept = e["truncated_from"]["kept_bytes"]
    if data != src[:kept] or kept != int(len(src) * 0.55) or len(src) != e["truncated_from"]["original_bytes"]:
        p.append("not the first 55% of brief-3p.pdf")
    if b"startxref" in data or b"%%EOF" in data:
        p.append("still has startxref/%%EOF")
    try:
        PdfReader(io.BytesIO(data))
        p.append("pypdf opened it")
    except Exception as ex:  # noqa: BLE001
        if not e["pypdf_open"].startswith(f"{type(ex).__name__}: {ex}"):
            p.append(f"pypdf error differs: {type(ex).__name__}: {ex}")
    rd = PdfReader(io.BytesIO(src))
    offs = rd.xref[0]
    tf = e["truncated_from"]
    if [offs[pg.indirect_reference.idnum] for pg in rd.pages] != tf["page_object_offsets"] or \
            offs[rd.trailer.raw_get("/Root").idnum] != tf["catalog_offset"] or tf["catalog_offset"] >= kept:
        p.append("catalog/page offsets differ")
    for pg in rd.pages:
        for ref in pg["/Resources"]["/Font"].values():
            f = ref.get_object()
            cid = f["/DescendantFonts"][0]
            ff = cid.get_object()["/FontDescriptor"].raw_get("/FontFile2").idnum
            parts = {"type0": ref.idnum, "to_unicode": f.raw_get("/ToUnicode").idnum, "cid_font": cid.idnum,
                     "font_file": ff}
            claim = tf["fonts"][str(f["/BaseFont"])]
            beyond = sorted(k for k, n in parts.items() if offs[n] >= kept)
            if beyond != claim["objects_beyond_cut"] or (offs[ff] < kept) != claim["font_file_starts_before_cut"]:
                p.append(f"font {f['/BaseFont']} survival differs: {beyond}")
    return p


# ---- text, data, binaries --------------------------------------------------------------------------
def split_lines(text):
    lines = text.replace("\r\n", "\n").split("\n")
    return lines[:-1] if lines and lines[-1] == "" else lines


def ends_of(text):
    crlf = text.count("\r\n")
    lf = text.count("\n") - crlf
    if crlf and not lf:
        return "crlf"
    return "lf" if lf and not crlf else ("none" if not (crlf or lf) else "mixed")


def check_txt(e, data):
    p = []
    enc = e["encoding"]
    if enc == "empty":
        return [] if data == b"" else ["not empty"]
    if enc == "utf-16le-bom":
        if not data.startswith(b"\xff\xfe"):
            p.append("no UTF-16 LE BOM")
        text = data[2:].decode("utf-16-le")
    elif enc == "windows-1252":
        try:
            data.decode("utf-8")
            p.append("decodes as UTF-8 (should not)")
        except UnicodeDecodeError:
            pass
        text = data.decode("cp1252")
        special = [{"offset": i, "byte": f"0x{b:02X}", "char": bytes([b]).decode("cp1252"),
                    "codepoint": f"U+{ord(bytes([b]).decode('cp1252')):04X}"} for i, b in enumerate(data) if b >= 0x80]
        if special != e["non_ascii_bytes"]:
            p.append("non-ASCII bytes differ")
        if split_lines(text) != e["decoded_lines"]:
            p.append("decoded lines differ")
        latin1 = data.decode("latin-1")
        if not any(0x80 <= ord(ch) <= 0x9F for ch in latin1):
            p.append("no C1 trap for ISO-8859-1 readers")
    else:
        text = data.decode(enc)
    lines = split_lines(text)
    if ends_of(text) != e["line_ends"]:
        p.append(f"line ends {ends_of(text)}")
    if len(lines) != e["lines"]:
        p.append(f"{len(lines)} lines != {e['lines']}")
    if "line_lengths" in e and [len(x) for x in lines] != e["line_lengths"]:
        p.append("line lengths differ")
    for nd in e["needles"]:
        hits = [i for i, x in enumerate(lines, start=1) if nd["text"] in x]
        if hits != [nd["line"]] or sum(x.count(nd["text"]) for x in lines) != 1:
            p.append(f"{nd['text']!r} on lines {hits}")
        if "column" in nd and lines[nd["line"] - 1][nd["column"] - 1:].find(nd["text"]) != 0:
            p.append(f"{nd['text']} not at column {nd['column']}")
    if e["name"] == "utf16.txt" and not any(len(ch.encode("utf-16-le")) == 4 for ch in text):
        p.append("no surrogate pair")
    return p


def pointer(obj, ptr):
    for part in ptr.split("/")[1:]:
        obj = obj[int(part)] if isinstance(obj, list) else obj[part]
    return obj


def check_json(e, data):
    p = []
    text = data.decode("utf-8")
    if e.get("valid") is False:
        try:
            json.loads(text)
            p.append("parses (should not)")
        except json.JSONDecodeError as ex:
            if f"{ex.msg} (line {ex.lineno}, column {ex.colno}, char {ex.pos})" != e["python_json_error"]:
                p.append(f"error differs: {ex}")
    else:
        obj = json.loads(text)
    lines = split_lines(text)
    if len(lines) != e["lines"] or ends_of(text) != e["line_ends"]:
        p.append(f"{len(lines)} lines, ends {ends_of(text)}")
    for nd in e["needles"]:
        if "pointer" in nd:
            if pointer(obj, nd["pointer"]) != nd["text"]:
                p.append("pointer does not reach the needle")
            pretty = json.dumps(obj, indent=2, ensure_ascii=False).split("\n")
            hits = [i for i, x in enumerate(pretty, start=1) if nd["text"] in x]
            if hits != [nd["pretty_line"]] or len(pretty) != e["pretty_lines"]:
                p.append(f"pretty line {hits} of {len(pretty)}")
        else:
            hits = [i for i, x in enumerate(lines, start=1) if nd["text"] in x]
            if hits != [nd["line"]]:
                p.append(f"{nd['text']} on lines {hits}")
    if e["name"] == "min.json":
        esc = e["escaped"]
        if esc["raw"] not in text or esc["decoded"] not in pointer(obj, esc["pointer"]) or len(text) != e["chars_on_line_1"]:
            p.append("escape/length facts differ")
    if e["name"] == "pretty.json" and text != json.dumps(obj, indent=2) + "\n":
        p.append("not 2-space pretty")
    return p


def check_csv(e, data):
    p = []
    if not data.startswith(b"\xef\xbb\xbf"):
        p.append("no BOM")
    text = data[3:].decode("utf-8")
    rows = list(csv.reader(io.StringIO(text, newline="")))
    if rows[0] != e["columns"] or len(rows) - 1 != e["rows"]:
        p.append(f"header/rows differ: {len(rows) - 1}")
    if text.count("\n") != e["physical_lines"] or text.count("\r\n") != e["physical_lines"] - 1:
        p.append("line ends differ (expected CRLF records and one bare LF)")
    phys = text.split("\r\n")
    for nd in e["needles"]:
        hits = [i for i, r in enumerate(rows[1:], start=1) if any(nd["text"] in c for c in r)]
        if hits != [nd["row"]]:
            p.append(f"{nd['text']} in rows {hits}")
        lines = text.replace("\r\n", "\n").split("\n")
        lh = [i for i, x in enumerate(lines, start=1) if nd["text"] in x]
        if lh != [nd["line"]]:
            p.append(f"{nd['text']} on physical lines {lh}")
    multi = [i for i, r in enumerate(rows[1:], start=1) if any("\n" in c for c in r)]
    if multi != [120] or "\n" not in rows[120][5]:
        p.append(f"embedded newline rows {multi}")
    if '"Close-up, beans falling"' not in phys[1] or '""good morning""' not in phys[9]:
        p.append("quoted comma / doubled quotes not where described")
    return p


def check_bin(e, data):
    p = []
    if e["kind"] == "zip":
        z = zipfile.ZipFile(io.BytesIO(data))
        if z.namelist() != e["members"] or z.testzip() is not None:
            p.append("zip members differ")
        for nd in e["needles"]:
            if nd["text"].encode() in data or nd["text"] not in z.read(z.namelist()[0]).decode():
                p.append(f"{nd['text']} should be inside the member only")
        return p
    if data.count(0) != e["nul_bytes"] or data[:8].hex(" ") != e["first_bytes_hex"]:
        p.append("NUL count / first bytes differ")
    try:
        data.decode("utf-8")
        p.append("decodes as UTF-8")
    except UnicodeDecodeError:
        pass
    return p


def check_doc(e, data):
    p = []
    if data[:8] != bytes.fromhex("D0CF11E0A1B11AE1") or zipfile.is_zipfile(io.BytesIO(data)):
        p.append("not an OLE/CFB signature")
    for nd in e["needles"]:
        if data.find(nd["text"].encode()) != nd["byte_offset"]:
            p.append("needle offset differs")
    return p


def check_word(e, data):
    if e["name"] == "broken.docx":
        p = [] if not zipfile.is_zipfile(io.BytesIO(data)) else ["is a zip"]
        return p + check_txt({**e, "lines": 1}, data)
    return check_docx(e, data)


CHECKS = {"pdf": check_pdf, "docx": check_word, "doc": check_doc, "srt": check_srt, "vtt": check_vtt,
          "txt": check_txt, "json": check_json, "csv": check_csv, "bin": check_bin, "zip": check_bin}


def common_checks(e, data):
    p = []
    if len(data) != e["bytes"]:
        p.append(f"{len(data)} bytes != {e['bytes']}")
    if hashlib.sha256(data).hexdigest() != e["sha256"]:
        p.append("sha256 differs")
    ns = [n["text"] for n in e["needles"] if n["text"].startswith("NEEDLE-")]
    for a in ns:
        for b in ns:
            if a != b and a in b:
                p.append(f"needle {a} is inside {b}")
    blobs = [data]
    if zipfile.is_zipfile(io.BytesIO(data)):
        z = zipfile.ZipFile(io.BytesIO(data))
        blobs += [z.read(n) for n in z.namelist()]
    for rx in [*PRIVATE, EMAIL]:
        if any(rx.search(b) for b in blobs):
            p.append(f"private-looking bytes match {rx.pattern!r}")
    return p


# ---- generate.mjs ----------------------------------------------------------------------------------
def numbered(path):
    data = Path(path).read_bytes()
    ls = data.decode("utf-8").split("\n")
    return data, ls[:-1], ls[-1] == ""


def gen_text_lines(g):
    p = []
    data, ls, final_nl = numbered(g["path"])
    if not final_nl or len(ls) != g["lines"] or len(data) != g["bytes"]:
        p.append("lines/bytes/final newline differ")
    if any(not x.startswith(f"line {i:05d} ") for i, x in enumerate(ls, start=1)):
        p.append("line numbering differs")
    for nd in g["needles"]:
        if [i for i, x in enumerate(ls, start=1) if nd["text"] in x] != [nd["line"]]:
            p.append(f"{nd['text']} not only on line {nd['line']}")
    return p


def gen_big_log(g):
    p = []
    data, ls, _ = numbered(g["path"])
    if len(ls) != g["lines"] or len(data) != g["bytes"] or g["lines"] != 30000:
        p.append("lines/bytes differ")
    warn = [i for i, x in enumerate(ls, start=1) if "WARN" in x]
    if warn != g["warnLines"] or len(warn) != 500 or [i for i, x in enumerate(ls, 1) if "warn" in x.lower()] != warn:
        p.append(f"{len(warn)} WARN lines")
    err = [i for i, x in enumerate(ls, start=1) if "ERROR" in x]
    if err != g["errorLines"] or len(err) != 7:
        p.append(f"ERROR lines {err}")
    if [i for i, x in enumerate(ls, 1) if g["needle"]["text"] in x] != [g["needle"]["line"]] or \
            g["needle"]["line"] != len(ls) - 2:
        p.append("tail needle not only on the 3rd-last line")
    rx = re.compile(r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z (INFO |WARN |ERROR) ")
    if not all(rx.match(x) for x in ls):
        p.append("a line without a timestamp and level")
    return p


def gen_min_json(g):
    p = []
    data = Path(g["path"]).read_bytes()
    nd = g["needle"]
    if b"\n" in data or len(data) != g["bytes"] or len(data) < 300 * 1024:
        p.append("not one line of at least 300 KiB")
    obj = json.loads(data)
    if pointer(obj, nd["pointer"]) != nd["text"] or data.count(nd["text"].encode()) != 1:
        p.append("pointer/needle differ")
    pretty = json.dumps(obj, indent=2, ensure_ascii=False).split("\n")
    if [i for i, x in enumerate(pretty, 1) if nd["text"] in x] != [nd["prettyLine"]] or len(pretty) != g["prettyLines"]:
        p.append("pretty line differs")
    if not 0.7 < data.find(nd["text"].encode()) / len(data) < 0.9:
        p.append("needle not about 80% of the way in")
    return p


def gen_big_csv(g):
    p = []
    text = Path(g["path"]).read_bytes().decode("utf-8")
    rows = list(csv.reader(io.StringIO(text, newline="")))
    if text.startswith("\ufeff") or len(rows) - 1 != g["rows"] or text.count("\r\n") != g["lines"] or \
            text.count("\n") != g["lines"]:
        p.append("rows/lines/BOM differ")
    nd = g["needle"]
    if [i for i, r in enumerate(rows[1:], 1) if nd["text"] in r[4]] != [nd["row"]] or nd["line"] != nd["row"] + 1 or \
            nd["row"] != 4321:
        p.append("needle row differs")
    return p


def gen_huge(g):
    p = []
    path = Path(g["path"])
    size = path.stat().st_size
    if size != g["bytes"] or size != 101 * 1024 * 1024 or size <= 100 * 1024 * 1024:
        p.append(f"size {size}")
    n = 0
    with path.open("rb") as fh:
        first = fh.read(64)
        fh.seek(0)
        while chunk := fh.read(8 << 20):
            n += chunk.count(b"\n")
        fh.seek(size - 64)
        last = fh.read(64)
    if n != g["lines"] or n * 64 != size or not first.startswith(b"huge line 000000001 ") or \
            not last.startswith(b"huge line %09d " % n) or not last.endswith(b"\n"):
        p.append("line structure differs")
    return p


def gen_big_pdf(g):
    p = []
    size = Path(g["path"]).stat().st_size
    rd = PdfReader(g["path"])
    if size != g["bytes"] or size <= 20 * 1024 * 1024 or len(rd.pages) != 1 or "BIG-PDF" not in rd.pages[0].extract_text():
        p.append("size/pages/text differ")
    return p


def gen_many(g):
    p = []
    root = Path(g["path"])
    names = sorted(os.listdir(root))
    if names != g["entries"] or len(names) != 253:
        p.append(f"{len(names)} entries / order differs")
    if [x for x in names if (root / x).is_dir()] != g["folders"] or len(g["files"]) != 250:
        p.append("folders/files differ")
    if any(not (root / d / "inside.txt").is_file() for d in g["folders"]):
        p.append("a folder lacks inside.txt")
    return p


def gen_unicode(target, out):
    p = []
    want = (out / "unicode" / "Mes notes \u2013 caf\u00e9" / "\u65e5\u672c\u8a9e \u30d5\u30a9\u30eb\u30c0" /
            "\u0939\u093f\u0902\u0926\u0940 \u0928\u094b\u091f\u094d\u0938" / "Script final (v2) \u2013 \u00e9.srt")
    if Path(target).resolve() != want.resolve() or not unicodedata.is_normalized("NFC", target):
        p.append(f"path differs: {target!r}")
    elif Path(target).read_bytes() != (DOCS / "interview.srt").read_bytes():
        p.append("copy differs")
    elif want.name not in os.listdir(want.parent) or want.parent.name not in os.listdir(want.parent.parent):
        p.append("names did not round-trip through the file system")
    return p


def check_generators(manifest):
    out = SCRATCH / "gen"
    shutil.rmtree(out, ignore_errors=True)
    out.mkdir(parents=True)
    run = subprocess.run(["node", str(MAKE / "check_generators.mjs"), str(out)], capture_output=True, timeout=900)
    if run.returncode != 0:
        return [("generate.mjs", [run.stderr.decode("utf-8", "replace")[-500:]])]
    f = json.loads(run.stdout.decode("utf-8"))
    res = [("generate.mjs FIXTURES/manifest()",
            [] if Path(f["FIXTURES"]).resolve() == DOCS.resolve() and f["manifestFiles"] == len(manifest["files"])
            else ["FIXTURES or manifest() differs"])]
    tl = gen_text_lines(f["textLines"])
    if [(n["text"], n["line"]) for n in f["textLines"]["needles"]] != \
            [("NEEDLE-TXT-FIRST", 1), ("NEEDLE-TXT-L2001", 2001), ("NEEDLE-TXT-LAST", 5000)]:
        tl.append("default needles differ")
    res += [("generate.mjs textLines()", tl),
            ("generate.mjs textLines(custom)", gen_text_lines(f["textLinesCustom"])),
            ("generate.mjs bigLog()", gen_big_log(f["bigLog"])),
            ("generate.mjs minifiedJson()", gen_min_json(f["minifiedJson"])),
            ("generate.mjs bigCsv()", gen_big_csv(f["bigCsv"])),
            ("generate.mjs hugeText()", gen_huge(f["hugeText"])),
            ("generate.mjs pdfOver20MB()", gen_big_pdf(f["pdfOver20MB"])),
            ("generate.mjs manyFiles()", gen_many(f["manyFiles"])),
            ("generate.mjs unicodePath()", gen_unicode(f["unicodePath"], out))]
    described = " ".join(manifest["generators"]["functions"])
    missing = [k for k in ("textLines", "bigLog", "minifiedJson", "bigCsv", "hugeText", "pdfOver20MB", "manyFiles",
                           "unicodePath") if k + "(" not in described]
    res.append(("manifest generators section", [f"undescribed: {missing}"] if missing else []))
    shutil.rmtree(out, ignore_errors=True)
    return res


def report(label, problems):
    print(("PASS " if not problems else "FAIL ") + label + ("" if not problems else ": " + "; ".join(problems)))
    return not problems


def main():
    global DOCS
    args = sys.argv[1:]
    if "--docs" in args:  # verify a copy elsewhere (used to prove the checks fail on wrong facts)
        DOCS = Path(args[args.index("--docs") + 1]).resolve()
    manifest = json.loads((DOCS / "manifest.json").read_text(encoding="utf-8"))
    ok = True
    names = [e["name"] for e in manifest["files"]]
    on_disk = sorted(p.name for p in DOCS.iterdir() if p.is_file() and p.name not in ("manifest.json", ".gitattributes"))
    ok &= report("documents folder holds exactly the manifest's files", [] if on_disk == sorted(names) else
                 [f"on disk only: {sorted(set(on_disk) - set(names))}, manifest only: {sorted(set(names) - set(on_disk))}"])
    for e in manifest["files"]:
        data = (DOCS / e["name"]).read_bytes()
        try:
            probs = common_checks(e, data) + CHECKS[e["kind"]](e, data)
        except Exception as ex:  # noqa: BLE001 - a crash is a failure of that file
            probs = [f"verifier error: {type(ex).__name__}: {ex}"]
        ok &= report(e["name"], probs)
    fixtures = sum(e["bytes"] for e in manifest["files"])
    committed = sum(p.stat().st_size for p in DOCS.iterdir() if p.is_file())
    ok &= report(f"size budget ({committed:,} bytes committed in documents/, limit {BUDGET:,})",
                 ([] if committed <= BUDGET else ["over budget"]) +
                 ([] if fixtures == manifest["total_bytes"] else ["total_bytes differs"]))
    ga = (DOCS / ".gitattributes").read_bytes()
    ok &= report(".gitattributes keeps bytes (* -text)", [] if b"\n* -text\n" in ga else ["missing * -text"])
    src = [DOCS / "manifest.json", *sorted(p for p in MAKE.rglob("*") if p.is_file() and "__pycache__" not in p.parts),
           *sorted(MAKE.parent.glob("generate.*"))]
    leaks = [f"{p.name}: {rx.pattern!r}" for p in src for rx in PRIVATE if rx.search(p.read_bytes())]
    ok &= report("no user names or user paths in manifest/make/generate", leaks)
    for label, probs in ([] if "--no-generators" in args else check_generators(manifest)):
        ok &= report(label, probs)
    print("ALL PASS" if ok else "SOME CHECKS FAILED")
    sys.exit(0 if ok else 1)


if __name__ == "__main__":
    main()
