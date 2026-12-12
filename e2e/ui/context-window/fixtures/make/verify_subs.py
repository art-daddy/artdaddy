"""Subtitle checks for verify_documents.py. Own parsers; shares nothing with the makers."""
import html
import re

TS = r"(\d{1,2}):(\d{2}):(\d{2})[,.](\d{3})"
SRT_TIMING = re.compile(rf"^\s*{TS}\s*-->\s*{TS}")
VTT_TS = r"(?:(\d{2,}):)?(\d{2}):(\d{2})\.(\d{3})"
VTT_TIMING = re.compile(rf"^{VTT_TS}\s+-->\s+{VTT_TS}(.*)$")
TAGS = re.compile(r"<[^>]*>")


def decode_by_bom(data):
    if data.startswith(b"\xff\xfe"):
        return data[2:].decode("utf-16-le"), "utf-16le-bom"
    if data.startswith(b"\xef\xbb\xbf"):
        return data[3:].decode("utf-8"), "utf-8-bom"
    return data.decode("utf-8"), "utf-8"


def line_ends(text):
    crlf = text.count("\r\n")
    lf = text.count("\n") - crlf
    cr = text.count("\r") - crlf
    if crlf and not lf and not cr:
        return "crlf"
    if lf and not crlf and not cr:
        return "lf"
    return "none" if not (crlf or lf or cr) else "mixed"


def to_ms(h, m, s, f):
    return ((int(h or 0) * 60 + int(m)) * 60 + int(s)) * 1000 + int(f)


def fmt_srt(ms):
    h, ms = divmod(ms, 3600000)
    m, ms = divmod(ms, 60000)
    s, ms = divmod(ms, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def parse_srt(text):
    """Lenient: every timestamp line starts a cue; an all-digit line right before it is its index."""
    lines = text.replace("\r\n", "\n").split("\n")
    timing = [k for k, line in enumerate(lines) if SRT_TIMING.match(line)]
    cues = []
    for j, k in enumerate(timing):
        g = SRT_TIMING.match(lines[k]).groups()
        stop = timing[j + 1] if j + 1 < len(timing) else len(lines)
        body = []
        for q in range(k + 1, stop):
            if not lines[q].strip():
                break
            if j + 1 < len(timing) and q == stop - 1 and lines[q].strip().isdigit():
                break
            body.append(lines[q])
        idx = int(lines[k - 1]) if k > 0 and lines[k - 1].strip().isdigit() else None
        raw = "\n".join(body)
        cues.append({"ordinal": j + 1, "index": idx, "line": k + 1, "start": to_ms(*g[:4]), "end": to_ms(*g[4:]),
                     "raw": raw, "text": TAGS.sub("", raw), "dot": "." in lines[k].split("-->")[0]})
    return cues, lines


def check_srt(e, data):
    p = []
    text, enc = decode_by_bom(data)
    if enc != e["encoding"]:
        p.append(f"encoding {enc} != {e['encoding']}")
    if line_ends(text) != e["line_ends"]:
        p.append(f"line ends {line_ends(text)} != {e['line_ends']}")
    cues, lines = parse_srt(text)
    if len(cues) != e["cues"]:
        p.append(f"{len(cues)} cues != {e['cues']}")
        return p
    if "cue_times" in e:
        got = [[fmt_srt(c["start"]), fmt_srt(c["end"])] for c in cues]
        if got != e["cue_times"]:
            p.append("cue_times differ")
    if e["name"] != "broken.srt" and [c["index"] for c in cues] != list(range(1, len(cues) + 1)):
        p.append("indexes are not 1..N")
    for key, pred in (("multi_line_cues", lambda c: "\n" in c["raw"]), ("italic_cues", lambda c: "<i>" in c["raw"])):
        if key in e and [c["ordinal"] for c in cues if pred(c)] != e[key]:
            p.append(f"{key} differ")
    for nd in e["needles"]:
        hits = [c["ordinal"] for c in cues if nd["text"] in c["text"]]
        if nd.get("cue") is None:
            if hits:
                p.append(f"{nd['text']} is inside cue(s) {hits}")
            if "line" in nd and nd["text"] not in lines[nd["line"] - 1]:
                p.append(f"{nd['text']} not on line {nd['line']}")
            continue
        if hits != [nd["cue"]]:
            p.append(f"{nd['text']} in cues {hits}, expected [{nd['cue']}]")
        c = cues[nd["cue"] - 1]
        if (fmt_srt(c["start"]), fmt_srt(c["end"])) != (nd["start"], nd["end"]):
            p.append(f"{nd['text']} times {fmt_srt(c['start'])}-{fmt_srt(c['end'])} != {nd['start']}-{nd['end']}")
        if "index_written" in nd and c["index"] != nd["index_written"]:
            p.append(f"{nd['text']} index {c['index']} != {nd['index_written']}")
    if e["name"] == "broken.srt":
        p += broken_checks(e, cues, lines)
    return p


def broken_checks(e, cues, lines):
    p = []
    c = {x["ordinal"]: x for x in cues}
    claimed = {b["cue"] for b in e["broken"]}
    if claimed != {3, 5, 6, 7, 9, 10, 12, 20}:
        p.append(f"broken cues listed {sorted(claimed)}")
    for b in e["broken"]:
        if c[b["cue"]]["line"] != b["timestamp_line"]:
            p.append(f"cue {b['cue']} timestamp on line {c[b['cue']]['line']}, manifest {b['timestamp_line']}")
    if c[3]["index"] is not None or lines[c[3]["line"] - 2].strip():
        p.append("cue 3 should have no index line, only a blank line before its timestamp")
    idx5 = c[5]["line"] - 2  # 0-based line of the '5'
    if lines[idx5].strip() != "5" or not lines[idx5 - 1].strip():
        p.append("cue 5's index should follow cue 4's text with no blank line")
    if not c[6]["dot"] or any(c[k]["dot"] for k in c if k != 6):
        p.append("only cue 6 should use a dot in its timestamp")
    if c[7]["raw"] != "" or any(not c[k]["raw"] for k in c if k != 7):
        p.append("only cue 7 should be empty")
    i9 = c[9]["line"] - 3  # 0-based line before the index line
    if [lines[i9 - 2], lines[i9 - 1], lines[i9]] != ["", "", ""] or not lines[i9 - 3].strip():
        p.append("cue 9 should follow exactly three blank lines")
    if not (c[10]["start"] < c[9]["start"] and c[10]["start"] < c[1]["start"]):
        p.append("cue 10 should start before cues 1 and 9")
    if not c[12]["start"] < c[11]["end"]:
        p.append("cue 12 should overlap cue 11")
    tail = [x for x in lines[c[20]["line"] + 1:] if x.strip()]
    if len(tail) != 2 or any(SRT_TIMING.match(x) for x in tail):
        p.append(f"expected two junk lines after cue 20, got {tail}")
    order = [k for k in c if k > 1 and c[k]["start"] < c[k - 1]["start"]]
    if order != [10]:
        p.append(f"out-of-order cues {order}, expected [10]")
    return p


def parse_vtt(text):
    lines = text.split("\n")
    blocks, cur = [], []
    for line in lines:
        if line.strip():
            cur.append(line)
        elif cur:
            blocks.append(cur)
            cur = []
    if cur:
        blocks.append(cur)
    out = []
    for b in blocks[1:]:
        if b[0] == "NOTE" or b[0].startswith(("NOTE ", "NOTE\t")):
            out.append(("NOTE", b))
        elif b[0] == "STYLE":
            out.append(("STYLE", b))
        else:
            tline = 0 if "-->" in b[0] else 1
            m = VTT_TIMING.match(b[tline])
            g = m.groups()
            raw = "\n".join(b[tline + 1:])
            out.append(("CUE", {"id": b[0] if tline else None, "start_raw": b[tline].split(" -->")[0],
                                "end_raw": b[tline].split("--> ")[1].split(" ")[0],
                                "hours": g[0] is not None, "start": to_ms(*g[:4]), "end": to_ms(*g[4:8]),
                                "settings": g[8].strip(), "raw": raw,
                                "text": html.unescape(TAGS.sub("", raw))}))
    return blocks[0], out


def check_vtt(e, data):
    p = []
    if data.startswith(b"\xef\xbb\xbf"):
        p.append("unexpected BOM")
    text = data.decode("utf-8")
    if line_ends(text) != e["line_ends"]:
        p.append(f"line ends {line_ends(text)}")
    header, blocks = parse_vtt(text)
    if header != [e["header"]] or not header[0].startswith("WEBVTT"):
        p.append(f"header {header}")
    cues = [b for k, b in blocks if k == "CUE"]
    kinds = [k for k, _ in blocks]
    if len(cues) != e["cues"]:
        return p + [f"{len(cues)} cues != {e['cues']}"]
    if kinds.count("NOTE") != e["blocks"]["NOTE"] or kinds.count("STYLE") != e["blocks"]["STYLE"]:
        p.append("NOTE/STYLE block counts differ")
    if kinds.index("STYLE") > kinds.index("CUE"):
        p.append("STYLE comes after a cue")
    ids = {str(i): c["id"] for i, c in enumerate(cues, start=1) if c["id"]}
    if ids != {str(k): v for k, v in e["cue_ids"].items()}:
        p.append(f"cue ids {ids}")
    sets = {str(i): c["settings"] for i, c in enumerate(cues, start=1) if c["settings"]}
    if sets != {str(k): v for k, v in e["cue_settings"].items()}:
        p.append(f"cue settings {sets}")
    if [c["hours"] for c in cues] != [i > 30 for i in range(1, 61)]:
        p.append("hours pattern differs (expected no hours for 1-30, hours for 31-60)")
    if [[c["start_raw"], c["end_raw"]] for c in cues] != e["cue_times"]:
        p.append("cue_times differ")
    for nd in e["needles"]:
        hits = [i for i, c in enumerate(cues, start=1) if nd["text"] in c["text"]]
        if nd.get("cue") is None:
            notes = [b for k, b in blocks if k == "NOTE" and any(nd["text"] in x for x in b)]
            if hits or not notes:
                p.append(f"{nd['text']} should be only in a NOTE block (cues {hits})")
            continue
        if hits != [nd["cue"]]:
            p.append(f"{nd['text']} in cues {hits}, expected [{nd['cue']}]")
        c = cues[nd["cue"] - 1]
        if (c["start_raw"], c["end_raw"]) != (nd["start"], nd["end"]):
            p.append(f"{nd['text']} times differ")
        if "raw" in nd and nd["raw"] not in c["raw"]:
            p.append(f"{nd['text']}: raw form {nd['raw']!r} not in the cue")
    return p
