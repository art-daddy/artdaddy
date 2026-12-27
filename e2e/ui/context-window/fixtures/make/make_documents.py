"""Build every committed fixture in ../documents and write ../documents/manifest.json.

    python e2e/ui/context-window/fixtures/make/make_documents.py

Needs Python 3.11+, pypdf, Pillow (and cryptography for the AES encryption) and Microsoft Edge on
Windows for the printed PDFs. The verifier (verify_documents.py) checks the result independently.
"""
import hashlib
import json
import platform
import re
import shutil
import sys
from pathlib import Path

sys.dont_write_bytecode = True  # no __pycache__ inside the repository
sys.path.insert(0, str(Path(__file__).resolve().parent))

import PIL  # noqa: E402
import pypdf  # noqa: E402

import make_docx  # noqa: E402
import make_pdf  # noqa: E402
import make_subs  # noqa: E402
import make_text  # noqa: E402
from common import DOCS, SCRATCH  # noqa: E402

ORDER = ["interview.pdf", "brief-3p.pdf", "pages-25.pdf", "pages-101.pdf", "scanned.pdf", "zero-pages.pdf",
         "encrypted.pdf", "truncated.pdf", "non-latin.pdf", "style-guide.docx", "no-headings.docx",
         "localized-headings.docx", "legacy.doc", "broken.docx", "interview.srt", "broken.srt", "interview.vtt",
         "utf16.srt", "long-line.txt", "min.json", "pretty.json", "invalid.json", "shots.csv", "empty.txt",
         "blank-lines.txt", "latin1.txt", "utf16.txt", "binary.bin", "sample.zip"]

CONVENTIONS = {
    "line": "1-based; a file's last line terminator does not start another line",
    "column": "1-based character position in the decoded line",
    "page": "1-based PDF page",
    "cue": "1-based ordinal of the cue in file order (equal to the SRT index where one is written)",
    "row": "1-based CSV data record; the header row is not counted",
    "paragraph": "1-based w:p of the document body (no-headings.docx)",
    "section": "Word outline number as read_file's `section` takes it: the n-th top-level heading is 'n', the m-th "
               "heading one level below it is 'n.m', and so on; null = before the first heading",
    "needles": "every needle string occurs exactly once in its file's readable text (no needle contains another)",
}

GENERATORS = {
    "module": "e2e/ui/context-window/fixtures/generate.mjs (Node ESM, no dependencies; types in generate.d.mts)",
    "exports": {
        "FIXTURES": "absolute path of the committed documents folder",
        "manifest()": "this manifest, parsed",
    },
    "functions": {
        "textLines(dir, name = 'lines.txt', n = 5000, {needles})": {
            "writes": "<dir>/<name>: n lines 'line 00001 ...' (LF, UTF-8, final newline)",
            "default_needles": [{"text": "NEEDLE-TXT-FIRST", "line": 1}, {"text": "NEEDLE-TXT-L2001", "line": 2001},
                                {"text": "NEEDLE-TXT-LAST", "line": "n"}],
            "returns": "{path, lines, bytes, needles:[{text,line}]}",
            "for": "paging past the 2,000-line cap"},
        "bigLog(dir, lines = 30000)": {
            "writes": "<dir>/render.log: timestamped INFO/WARN/ERROR render log (LF)",
            "facts": "exactly 500 lines contain 'WARN' (case-insensitive 'warn' appears on no other line); 'ERROR' "
                     "on 7 lines; 'NEEDLE-LOG-TAIL' only on line lines-2 (the 3rd-last line)",
            "returns": "{path, lines, bytes, warnLines:number[500], errorLines:number[], needle:{text,line}}",
            "for": "a find that hits the 100-match cap; reading the tail with offset"},
        "minifiedJson(dir, kb = 300)": {
            "writes": "<dir>/big-min.json: one line of valid JSON, at least kb KiB, no trailing newline",
            "facts": "'NEEDLE-JSON-GEN-DEEP' once, deep inside (pointer returned), about 80% of the way through",
            "returns": "{path, bytes, prettyLines, needle:{text,pointer,prettyLine}}",
            "for": "pretty-printing a big one-line file, then paging it"},
        "bigCsv(dir, rows = 5000)": {
            "writes": "<dir>/big.csv: header + rows (CRLF, UTF-8, no BOM, no embedded newlines)",
            "facts": "'NEEDLE-BIGCSV-<row>' in the notes field of row min(rows, 4321); row r is physical line r+1",
            "returns": "{path, rows, lines, bytes, needle:{text,row,line}}",
            "for": "paging a CSV past 2,000 lines"},
        "hugeText(dir, mb = 101)": {
            "writes": "<dir>/huge.txt: mb MiB of 64-byte ASCII lines (mb * 1,048,576 bytes; 101 MiB > the "
                      "100 MiB text cap)",
            "returns": "{path, bytes, lines}", "for": "the text-size refusal; delete it after"},
        "pdfOver20MB(dir)": {
            "writes": "<dir>/big-21mb.pdf: a valid 1-page PDF (Helvetica, text 'BIG-PDF') padded past 20 MiB by "
                      "an unreferenced stream object",
            "returns": "{path, bytes, pages: 1, text: 'BIG-PDF'}", "for": "the 20 MB whole-PDF refusal"},
        "manyFiles(dir, n = 250)": {
            "writes": "<dir>/many-files/: n tiny text files note-001.<ext> (ext cycles txt, md, csv, srt) and 3 "
                      "folders dir-a, dir-b, dir-c (one inside.txt each)",
            "returns": "{path, entries (sorted, n+3), files, folders}", "for": "the 200-entry folder cap"},
        "unicodePath(baseDir, sourceFile)": {
            "writes": "a copy of sourceFile at <baseDir>/Mes notes \u2013 caf\u00e9/\u65e5\u672c\u8a9e "
                      "\u30d5\u30a9\u30eb\u30c0/\u0939\u093f\u0902\u0926\u0940 \u0928\u094b\u091f\u094d\u0938/"
                      "Script final (v2) \u2013 \u00e9<ext> (NFC)",
            "returns": "the full path (string)", "for": "paths with spaces, an en dash, accents, CJK, Devanagari"},
    },
    "not_generated": "pdfPages(): not needed, pages-101.pdf is committed (Edge print)",
}


def main():
    DOCS.mkdir(parents=True, exist_ok=True)
    SCRATCH.mkdir(parents=True, exist_ok=True)
    for p in DOCS.iterdir():
        if p.is_file():
            p.unlink()
    entries = make_pdf.build_all() + make_docx.build_all() + make_subs.build_all() + make_text.build_all()
    by_name = {e["name"]: e for e in entries}
    assert sorted(by_name) == sorted(ORDER), set(by_name) ^ set(ORDER)
    files = []
    for name in ORDER:
        e = by_name[name]
        data = (DOCS / name).read_bytes()
        head = {"name": name, "kind": e.pop("kind"), "bytes": len(data), "sha256": hashlib.sha256(data).hexdigest()}
        files.append({**head, **{k: v for k, v in e.items() if k != "name"}})
    total = sum(f["bytes"] for f in files)
    manifest = {
        "about": "Document fixtures for the read_file QA (art-daddy/backlog#229). Every word is invented test "
                 "writing about a fictional caf\u00e9 (Ember & Oak) and a fictional barista (Mira Sol). Rebuild with "
                 "make/make_documents.py; check with make/verify_documents.py.",
        "built_with": {"python": platform.python_version(), "pypdf": pypdf.__version__, "Pillow": PIL.__version__,
                       # The browser's name and major version only: a full "159.0.0.0" reads as an IP address to the
                       # wiki's leak check.
                       "edge_creator": re.sub(r"(\d+)(?:\.\d+){3}", r"\1", make_pdf.EDGE_VERSION)},
        "conventions": CONVENTIONS,
        "total_bytes": total,
        "files": files,
        "generators": GENERATORS,
    }
    (DOCS / "manifest.json").write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + "\n", encoding="utf-8",
                                        newline="\n")
    (DOCS / ".gitattributes").write_bytes(
        b"# Fixture bytes are asserted by sha256 (manifest.json): git must not convert line endings or BOMs.\n"
        b"* -text\n")
    shutil.rmtree(SCRATCH / "edge-profile", ignore_errors=True)
    print(f"{len(files)} fixtures, {total:,} bytes")


if __name__ == "__main__":
    main()
