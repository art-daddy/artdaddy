"""Text and data fixtures: long-line.txt, JSON, CSV, empty/blank, Windows-1252, UTF-16, binary, zip."""
import csv
import io
import json
import zipfile

from common import DOCS


def long_line():
    words = ["steam", "crema", "grinder", "oat", "milk", "toast", "snow", "window", "counter", "roast"]
    filler = []
    k = 0
    while len(" ".join(filler)) < 10100:
        filler.append(words[k % len(words)] + str(k % 7))
        k += 1
    base = list(("NEEDLE-LINE3-HEAD " + " ".join(filler))[:10000])
    marks = {"NEEDLE-LINE3-CLIP": 1990, "NEEDLE-LINE3-TAIL": 9960}
    for text, col in marks.items():
        base[col - 1:col - 1 + len(text)] = list(text)
    line3 = "".join(base)
    assert len(line3) == 10000
    lines = ["Render notes for the winter blend promo.", "NEEDLE-LONG-L2 the next line is very long.", line3,
             "Short line four.", "NEEDLE-LONG-L5 the end."]
    (DOCS / "long-line.txt").write_bytes(("\n".join(lines) + "\n").encode("ascii"))
    nd = [{"text": "NEEDLE-LONG-L2", "line": 2, "column": 1}, {"text": "NEEDLE-LINE3-HEAD", "line": 3, "column": 1},
          {"text": "NEEDLE-LINE3-CLIP", "line": 3, "column": 1990,
           "note": "columns 1990-2006: straddles the 2,000-character clip"},
          {"text": "NEEDLE-LINE3-TAIL", "line": 3, "column": 9960, "note": "columns 9960-9976, far past the clip"},
          {"text": "NEEDLE-LONG-L5", "line": 5, "column": 1}]
    return {"name": "long-line.txt", "kind": "txt", "lines": 5, "encoding": "ascii", "line_ends": "lf",
            "line_lengths": [len(x) for x in lines], "needles": nd,
            "expect": "line 3 (10,000 chars) is clipped at 2,000 with its length said; a find still reports "
                      "NEEDLE-LINE3-TAIL on line 3",
            "producer": "make/make_text.py"}


def timeline_obj():
    tracks = []
    kinds = [("trk-v1", "video"), ("trk-v2", "video"), ("trk-a1", "audio"), ("trk-t1", "text")]
    for ti, (tid, kind) in enumerate(kinds):
        clips, t = [], 0
        for ci in range(40):
            dur = 15 + (ci * 7 + ti * 3) % 40
            clip = {"id": f"clip-{ti + 1}-{ci + 1:03d}", "media_ref": f"media-{(ci * 3 + ti) % 23:04d}",
                    "timeline_in": t, "timeline_out": t + dur, "source_in": (ci * 11) % 90,
                    "source_out": (ci * 11) % 90 + dur, "speed": 1, "muted": kind == "text",
                    "effects": [{"type": "color", "params": {"temperature": (ci % 9) - 4, "tint": (ci % 5) - 2}},
                                {"type": "fade", "params": {"in": 0, "out": 6 if ci % 4 == 0 else 0}}],
                    "label": f"{kind} shot {ci + 1}"}
            clips.append(clip)
            t += dur
        tracks.append({"id": tid, "kind": kind, "name": f"{kind.title()} {ti + 1}", "locked": False, "clips": clips})
    tracks[2]["clips"][27]["effects"][1]["params"]["note"] = {"deep": {"deeper": ["x", {"needle": "NEEDLE-JSON-DEEP"}]}}
    return {"schema": "artdaddy.fixture.timeline/1",
            "project": {"name": "Ember & Oak \u2013 winter blend promo", "fps": 30, "width": 1920, "height": 1080,
                        "duration_frames": 1350, "ratio": 0.5625},
            "tracks": tracks,
            "markers": [{"frame": f, "label": f"beat {i + 1}"} for i, f in enumerate(range(0, 1350, 90))]}


def pretty_line(obj, needle):
    lines = json.dumps(obj, indent=2, ensure_ascii=False).split("\n")
    hits = [i + 1 for i, s in enumerate(lines) if needle in s]
    assert len(hits) == 1
    return hits[0], len(lines)


def json_files():
    obj = timeline_obj()
    raw = json.dumps(obj, separators=(",", ":"), ensure_ascii=False)
    raw = raw.replace("Ember & Oak \u2013 winter", "Ember & Oak \\u2013 winter")  # one escaped character
    data = raw.encode("utf-8")
    assert json.loads(data) == obj and b"\n" not in data
    (DOCS / "min.json").write_bytes(data)
    line, total = pretty_line(obj, "NEEDLE-JSON-DEEP")
    ent_min = {"name": "min.json", "kind": "json", "lines": 1, "encoding": "utf-8", "line_ends": "none",
               "chars_on_line_1": len(raw),
               "needles": [{"text": "NEEDLE-JSON-DEEP",
                            "pointer": "/tracks/2/clips/27/effects/1/params/note/deep/deeper/1/needle",
                            "pretty_line": line, "note": "line in JSON.stringify(value, null, 2) / json.dumps(indent=2)"}],
               "pretty_lines": total,
               "escaped": {"raw": "\\u2013", "decoded": "\u2013", "pointer": "/project/name"},
               "expect": "one 40 KB line: pretty-printed on read (about %d lines at 2 spaces); the needle is at its "
                         "pretty line" % total,
               "producer": "make/make_text.py (json.dumps, no whitespace, no trailing newline)"}
    pretty_obj = {"project": "Ember & Oak winter blend promo", "fps": 30, "export": {"width": 1920, "height": 1080,
                  "codec": "h264", "audio": {"rate": 48000, "channels": 2}},
                  "notes": ["Keep the snow white.", "NEEDLE-JSON-PRETTY", "Hold each shot long enough to smell it."],
                  "approved": False, "reviewer": None}
    text = json.dumps(pretty_obj, indent=2) + "\n"
    (DOCS / "pretty.json").write_bytes(text.encode("utf-8"))
    pl = [i + 1 for i, s in enumerate(text.split("\n")) if "NEEDLE-JSON-PRETTY" in s][0]
    ent_pretty = {"name": "pretty.json", "kind": "json", "lines": text.count("\n"), "encoding": "utf-8",
                  "line_ends": "lf", "needles": [{"text": "NEEDLE-JSON-PRETTY", "line": pl, "pretty_line": pl}],
                  "expect": "already 2-space indented: the lines read as written",
                  "producer": "make/make_text.py (json.dumps indent=2 + newline)"}
    whole = json.dumps({"project": "Ember & Oak winter blend promo", "needle": "NEEDLE-JSON-INVALID",
                        "tracks": [{"id": "trk-v1", "clips": [{"id": "clip-1-001", "timeline_in": 0,
                                                               "timeline_out": 45, "label": "steam by the window"},
                                                              {"id": "clip-1-002", "timeline_in": 45,
                                                               "timeline_out": 90}]}]}, indent=2)
    cut = whole.index('"timeline_out": 90') + len('"timeline_')
    bad = whole[:cut]
    (DOCS / "invalid.json").write_bytes(bad.encode("utf-8"))
    try:
        json.loads(bad)
        err = "parsed (unexpected)"
    except json.JSONDecodeError as e:
        err = f"{e.msg} (line {e.lineno}, column {e.colno}, char {e.pos})"
    ent_bad = {"name": "invalid.json", "kind": "json", "lines": bad.count("\n") + 1, "encoding": "utf-8",
               "line_ends": "lf", "valid": False, "python_json_error": err,
               "needles": [{"text": "NEEDLE-JSON-INVALID", "line": 3}],
               "expect": "not valid JSON (cut off inside an object key): say so; do not pretty-print it as if whole",
               "producer": "make/make_text.py (a 2-space JSON text cut off mid-key, no trailing newline)"}
    return [ent_min, ent_pretty, ent_bad]


def shots_csv():
    out = io.StringIO()
    w = csv.writer(out, lineterminator="\r\n", quoting=csv.QUOTE_MINIMAL)
    header = ["shot_id", "scene", "start_s", "duration_s", "description", "notes", "status"]
    w.writerow(header)
    descs = ["Steam by the window", "Close-up, beans falling", "Mira pours a rosetta", "Snow on the step",
             "Wide, the whole counter", "Cup on the saucer, slow push", "The sign at dusk"]
    rows, start = [], 0.0
    for r in range(1, 301):
        dur = 1.5 + (r * 13 % 7) * 0.5
        notes = ""
        if r % 9 == 0:
            notes = 'Mira says "good morning" to camera'
        if r == 120:
            notes = "Two notes for this shot:\nkeep the second take NEEDLE-CSV-NEWLINE"
        if r == 250:
            notes = "NEEDLE-CSV-250 the best take of the day"
        row = [f"S{r:03d}", str(1 + (r - 1) // 25), f"{start:.1f}", f"{dur:.1f}", descs[r % len(descs)], notes,
               ["ok", "retake", "cut"][r % 3]]
        rows.append(row)
        w.writerow(row)
        start += dur
    text = out.getvalue()
    data = b"\xef\xbb\xbf" + text.encode("utf-8")
    (DOCS / "shots.csv").write_bytes(data)
    physical = text.count("\n")
    return {"name": "shots.csv", "kind": "csv", "rows": 300, "columns": header, "encoding": "utf-8-bom",
            "line_ends": "crlf (records); the one newline inside a quoted field is a bare LF, as Excel writes",
            "physical_lines": physical,
            "needles": [
                {"text": "NEEDLE-CSV-250", "row": 250, "line": 252,
                 "note": "row = data record (header not counted); line = physical line (header is line 1; row 120 "
                         "spans two lines, so rows after it start one line later)"},
                {"text": "NEEDLE-CSV-NEWLINE", "row": 120, "line": 122, "field": "notes",
                 "note": "second physical line of row 120's quoted notes field (embedded LF)"}],
            "quoted_examples": {"comma": "row 1 description 'Close-up, beans falling' is quoted",
                                "doubled_quotes": 'row 9 notes: Mira says ""good morning"" to camera (raw)',
                                "embedded_newline": "row 120 notes"},
            "expect": "read by rows/lines: the BOM is not shown, quoted commas/quotes/newline stay inside their field; "
                      "row 250 holds NEEDLE-CSV-250",
            "producer": "make/make_text.py (Python csv.writer, QUOTE_MINIMAL, CRLF, UTF-8 BOM like Excel's 'CSV UTF-8')"}


def small_texts():
    (DOCS / "empty.txt").write_bytes(b"")
    (DOCS / "blank-lines.txt").write_bytes(b"\r\n" * 40)
    cp_lines = ["Ember & Oak price list (saved as Windows-1252)",
                "Caf\u00e9 cr\u00e8me \u2013 \u20ac3.50",
                "Na\u00efve latte art class: \u201cfree\u201d on Mondays",
                "Jalape\u00f1o mocha \u2013 \u20ac4.20",
                "Cr\u00e8me br\u00fbl\u00e9e cake \u2013 \u20ac3.90",
                "NEEDLE-CP1252 \u00bc off after 5 pm",
                "\u2018Single\u2019 quotes and an ellipsis\u2026",
                "End of list"]
    data = ("\r\n".join(cp_lines) + "\r\n").encode("cp1252")
    (DOCS / "latin1.txt").write_bytes(data)
    special = []
    for off, b in enumerate(data):
        if b >= 0x80:
            ch = bytes([b]).decode("cp1252")
            special.append({"offset": off, "byte": f"0x{b:02X}", "char": ch, "codepoint": f"U+{ord(ch):04X}"})
    u_lines = [f"Line {i:02d}: winter blend tasting card" for i in range(1, 31)]
    u_lines[4] = "Line 05: \u51ac\u306e\u30d6\u30ec\u30f3\u30c9 (winter blend)"
    u_lines[20] = "Line 21: NEEDLE-UTF16-L21 cr\u00e8me br\u00fbl\u00e9e"
    u_lines[21] = "Line 22: \u2615 and \U0001F3AC (the clapper is outside the BMP)"
    (DOCS / "utf16.txt").write_bytes(("\ufeff" + "\r\n".join(u_lines) + "\r\n").encode("utf-16-le"))
    return [
        {"name": "empty.txt", "kind": "txt", "lines": 0, "encoding": "empty", "line_ends": "none", "needles": [],
         "expect": "empty file (0 bytes): say it is empty", "producer": "make/make_text.py"},
        {"name": "blank-lines.txt", "kind": "txt", "lines": 40, "encoding": "ascii", "line_ends": "crlf",
         "needles": [], "expect": "40 empty lines (not 41: the file ends with its 40th CRLF)",
         "producer": "make/make_text.py (40 x CR LF)"},
        {"name": "latin1.txt", "kind": "txt", "lines": len(cp_lines), "encoding": "windows-1252",
         "line_ends": "crlf", "decoded_lines": cp_lines, "non_ascii_bytes": special,
         "needles": [{"text": "NEEDLE-CP1252", "line": 6}, {"text": "\u20ac3.50", "line": 2},
                     {"text": "\u201cfree\u201d", "line": 3}],
         "trap": "0x80 (\u20ac), 0x93/0x94 (curly quotes), 0x96 (en dash), 0x85 (ellipsis), 0x91/0x92 are C1 "
                 "controls in ISO-8859-1 and invalid in UTF-8: only Windows-1252 gives the right characters",
         "expect": "not UTF-8: decoded as Windows-1252 so \u20ac, \u201c \u201d, \u2013 and \u2026 survive",
         "producer": "make/make_text.py (str.encode('cp1252'), CRLF)"},
        {"name": "utf16.txt", "kind": "txt", "lines": 30, "encoding": "utf-16le-bom", "line_ends": "crlf",
         "needles": [{"text": "NEEDLE-UTF16-L21", "line": 21}, {"text": "cr\u00e8me br\u00fbl\u00e9e", "line": 21},
                     {"text": "\u51ac\u306e\u30d6\u30ec\u30f3\u30c9", "line": 5},
                     {"text": "\U0001F3AC", "line": 22, "note": "a surrogate pair in UTF-16"}],
         "expect": "decoded from UTF-16 LE: 30 lines, needle on line 21",
         "producer": "make/make_text.py (UTF-16 LE with BOM, CRLF)"},
    ]


def binaries():
    x = 0xC0FFEE
    out = bytearray()
    for i in range(4096):
        x ^= (x << 13) & 0xFFFFFFFF
        x ^= x >> 17
        x ^= (x << 5) & 0xFFFFFFFF
        out.append(0 if i % 97 == 0 else x & 0xFF)
    (DOCS / "binary.bin").write_bytes(bytes(out))
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        zi = zipfile.ZipInfo("readme.txt", date_time=(2026, 12, 1, 9, 0, 0))
        zi.compress_type = zipfile.ZIP_DEFLATED
        z.writestr(zi, "Ember & Oak sample archive.\nNEEDLE-ZIP-INSIDE: this text is compressed in the zip.\n" * 3)
    (DOCS / "sample.zip").write_bytes(buf.getvalue())
    return [
        {"name": "binary.bin", "kind": "bin", "encoding": "binary", "nul_bytes": out.count(0),
         "first_bytes_hex": bytes(out[:8]).hex(" "), "needles": [],
         "expect": "refused: a binary file (not text, not a document)",
         "producer": "make/make_text.py (xorshift32 seeded 0xC0FFEE; every 97th byte forced to 0x00)"},
        {"name": "sample.zip", "kind": "zip", "encoding": "binary", "members": ["readme.txt"],
         "needles": [{"text": "NEEDLE-ZIP-INSIDE", "where": "inside readme.txt, deflated",
                      "note": "not visible in the zip's bytes; must not appear in a read"}],
         "expect": "refused: an archive is not a document the tool reads",
         "producer": "make/make_text.py (Python zipfile, deflate, fixed timestamp)"},
    ]


def build_all():
    return [long_line(), *json_files(), shots_csv(), *small_texts(), *binaries()]
