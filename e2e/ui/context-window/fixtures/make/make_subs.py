"""Subtitle fixtures: interview.srt, broken.srt, interview.vtt, utf16.srt."""
import re

import content_subs as C
from common import DOCS, ms_to_srt, ms_to_vtt, nfc

TAG = re.compile(r"<[^>]+>")


def plain(text):
    return TAG.sub("", text).replace("\n", " ")


def timings(texts, start=1000):
    out, t = [], start
    for i, text in enumerate(texts, start=1):
        dur = max(1200, min(4800, 900 + 55 * len(plain(text))))
        out.append((t, t + dur))
        t += dur + 120 + (i * 37) % 400
    return out


def interview_srt():
    texts = [nfc(x[1]) for x in C.INTERVIEW_LINES]
    texts[0] += " NEEDLE-CUE-001"
    texts[32] += " NEEDLE-CUE-033"          # second line of a two-line cue
    texts[63] = texts[63].replace("</i>", " NEEDLE-CUE-064</i>")
    texts[86] = "NEEDLE-CUE-087 " + texts[86]
    texts[119] += " NEEDLE-CUE-120"
    times = timings(texts)
    blocks = [f"{i}\r\n{ms_to_srt(a)} --> {ms_to_srt(b)}\r\n" + text.replace("\n", "\r\n") + "\r\n"
              for i, (text, (a, b)) in enumerate(zip(texts, times), start=1)]
    data = "\ufeff" + "\r\n".join(blocks) + "\r\n"
    (DOCS / "interview.srt").write_bytes(data.encode("utf-8"))
    nd = []
    for cue, needle in [(1, "NEEDLE-CUE-001"), (33, "NEEDLE-CUE-033"), (64, "NEEDLE-CUE-064"), (87, "NEEDLE-CUE-087"),
                        (120, "NEEDLE-CUE-120")]:
        a, b = times[cue - 1]
        nd.append({"text": needle, "cue": cue, "start": ms_to_srt(a), "end": ms_to_srt(b), "start_ms": a, "end_ms": b})
    for word, cue in [("caf\u00e9 in December", 16), ("cr\u00e8me br\u00fbl\u00e9e", 45), ("jalape\u00f1o", 67)]:
        a, b = times[cue - 1]
        nd.append({"text": word, "cue": cue, "start": ms_to_srt(a), "end": ms_to_srt(b), "start_ms": a, "end_ms": b,
                   "note": "accented text"})
    nd[1]["note"] = "on the second line of a two-line cue"
    nd[2]["note"] = "inside <i>...</i>"
    return {
        "name": "interview.srt", "kind": "srt", "cues": 120, "encoding": "utf-8-bom", "line_ends": "crlf",
        "first_cue": {"start": ms_to_srt(times[0][0]), "end": ms_to_srt(times[0][1])},
        "last_cue": {"start": ms_to_srt(times[-1][0]), "end": ms_to_srt(times[-1][1])},
        "multi_line_cues": [i for i, x in enumerate(texts, start=1) if "\n" in x],
        "italic_cues": [i for i, x in enumerate(texts, start=1) if "<i>" in x],
        "needles": nd,
        "cue_times": [[ms_to_srt(a), ms_to_srt(b)] for a, b in times],
        "expect": "120 cues read by cue; find NEEDLE-CUE-087 returns cue 87 with its timecode; the BOM is not text",
        "producer": "make/make_subs.py (UTF-8 with BOM, CRLF, indexes 1-120, ends with a blank line)",
    }


def utf16_srt():
    texts = [nfc(x) for x in C.UTF16_LINES]
    texts[6] = "NEEDLE-U16-07 " + texts[6]
    times = timings(texts, start=500)
    blocks = [f"{i}\r\n{ms_to_srt(a)} --> {ms_to_srt(b)}\r\n{text}\r\n"
              for i, (text, (a, b)) in enumerate(zip(texts, times), start=1)]
    data = "\ufeff" + "\r\n".join(blocks)
    (DOCS / "utf16.srt").write_bytes(data.encode("utf-16-le"))
    a, b = times[6]
    return {"name": "utf16.srt", "kind": "srt", "cues": 10, "encoding": "utf-16le-bom", "line_ends": "crlf",
            "needles": [{"text": "NEEDLE-U16-07", "cue": 7, "start": ms_to_srt(a), "end": ms_to_srt(b)},
                        {"text": "cr\u00e8me br\u00fbl\u00e9e", "cue": 7, "start": ms_to_srt(a), "end": ms_to_srt(b),
                         "note": "accented word in the UTF-16 cue"}],
            "cue_times": [[ms_to_srt(a), ms_to_srt(b)] for a, b in times],
            "expect": "decoded from UTF-16 LE (BOM FF FE): 10 cues, cue 7 holds 'cr\u00e8me br\u00fbl\u00e9e'",
            "producer": "make/make_subs.py (UTF-16 LE with BOM, CRLF, as Windows subtitle tools write)"}


def broken_srt():
    L = [nfc(x) for x in C.BROKEN_LINES]
    needles = {2: "NEEDLE-BRK-02", 3: "NEEDLE-BRK-03", 5: "NEEDLE-BRK-05", 6: "NEEDLE-BRK-06", 9: "NEEDLE-BRK-09",
               10: "NEEDLE-BRK-10", 12: "NEEDLE-BRK-12", 20: "NEEDLE-BRK-20"}
    for k, v in needles.items():
        L[k - 1] = f"{v} {L[k - 1]}"
    T = {1: (50000, 52000), 2: (52500, 54500), 3: (55000, 57000), 4: (57500, 59500), 5: (60000, 62000),
         6: (62500, 65000), 7: (65500, 68000), 8: (68500, 71000), 9: (71500, 74000), 10: (40000, 42000),
         11: (74500, 78000), 12: (77000, 80000)}
    t = 80500
    for k in range(13, 21):
        T[k] = (t, t + 2500)
        t += 3000
    lines, cues = [], []

    def ts(k):
        a, b = T[k]
        s = f"{ms_to_srt(a)} --> {ms_to_srt(b)}"
        return s.replace(",", ".", 1) if k == 6 else s

    for k in range(1, 21):
        problems = []
        if k == 3:
            problems.append("missing index number (the timestamp line follows the blank line directly)")
        else:
            lines.append(str(k))
        if k == 5:
            problems.append("no blank line between cue 4's text and this cue's index '5'")
        if k == 6:
            problems.append("start time written with a dot: 00:01:02.500 (strict SRT wants a comma)")
        if k == 7:
            problems.append("no text (the timestamp line is followed by a blank line)")
        if k == 9:
            problems.append("preceded by three blank lines instead of one")
        if k == 10:
            problems.append("out of time order: starts at 00:00:40,000, before cue 1")
        if k == 12:
            problems.append("overlaps cue 11 (starts 00:01:17,000, cue 11 ends 00:01:18,000)")
        if k == 20:
            problems.append("followed by trailing junk lines that are not a cue")
        ts_line = len(lines) + 1
        lines.append(ts(k))
        if L[k - 1]:
            lines.append(L[k - 1])
        a, b = T[k]
        cues.append({"ordinal": k, "index_written": None if k == 3 else k, "timestamp_line": ts_line,
                     "start": ms_to_srt(a), "end": ms_to_srt(b), "text": L[k - 1], "problems": problems})
        if k == 4:
            continue  # the missing blank line
        if k == 8:
            lines += ["", "", ""]
        elif k < 20:
            lines.append("")
    lines += ["", "--- end of export ---", "checksum 7f3a9c NEEDLE-BRK-JUNK"]
    data = "\n".join(lines) + "\n"
    (DOCS / "broken.srt").write_bytes(data.encode("utf-8"))
    nd = [{"text": v, "cue": k, "index_written": None if k == 3 else k, "start": cues[k - 1]["start"],
           "end": cues[k - 1]["end"]} for k, v in needles.items()]
    nd.append({"text": "NEEDLE-BRK-JUNK", "cue": None, "line": len(lines),
               "note": "trailing junk after cue 20 (blank line, then two lines with no timestamp): belongs to no cue"})
    return {
        "name": "broken.srt", "kind": "srt", "cues": 20, "encoding": "utf-8", "line_ends": "lf", "lines": len(lines),
        "cue_numbering": "ordinal = order of the 20 timestamp lines; it equals the written index for every cue "
                         "except ordinal 3, which has no index line",
        "broken": [{"cue": c["ordinal"], "problems": c["problems"], "timestamp_line": c["timestamp_line"]}
                   for c in cues if c["problems"]],
        "cue_list": cues, "needles": nd,
        "reader_disagreements": [
            "a strict parser drops cue 6 (dot in the timestamp); a lenient one reads it",
            "a blank-line block parser merges cue 5 into cue 4 (no blank line between them) unless it starts a new "
            "cue at every timestamp line; the '5' line is cue 5's index, not cue 4's text",
            "cue 3 has no index: a parser that requires one may drop it or shift later numbers",
            "cue 7 has no text: it may be kept as an empty cue or dropped (that shifts later ordinals by one)"],
        "expect": "read leniently: 20 timestamp cues in file order, problems do not crash the reader; the junk "
                  "after cue 20 is not cue text",
        "producer": "make/make_subs.py (UTF-8 without BOM, LF)",
    }


def interview_vtt():
    src = C.INTERVIEW_LINES[:60]
    who = {"H": "Host", "M": "Mira Sol"}
    texts = [nfc(x[1]) for x in src]
    times = timings(texts, start=1000)
    texts[16] += " <c.drink>NEEDLE-VTT-017</c>"
    texts[41] = "NEEDLE-VTT-042 " + texts[41]
    texts[59] += " NEEDLE-VTT-060"
    a35 = times[34][0]
    t1, t2 = ms_to_vtt(a35 + 400, True), ms_to_vtt(a35 + 900, True)
    texts[34] = texts[34].replace("found a slow piano piece.", f"found <{t1}>a slow <{t2}>piano piece.")
    ids = {1: "intro", 12: "the-blend", 27: "the-promo", 44: "dessert", 60: "outro"}
    settings = {1: "align:start position:10%", 12: "line:85% align:center", 44: "align:start position:10%",
                60: "line:0 align:end"}
    out = ["WEBVTT - Winter blend interview (test fixture)", "",
           "NOTE", "This file is a test fixture. The names in it are invented.",
           "NOTE blocks are comments, not cues.", "",
           "STYLE", "::cue {", "  color: #fff8e7;", "}", "::cue(.drink) {", "  color: #ffcc66;", "}", ""]
    raw_texts = []
    for i, ((spk, _), text, (a, b)) in enumerate(zip(src, texts, times), start=1):
        if i == 31:
            out += ["NOTE second half: timestamps with hours from here on. NEEDLE-VTT-NOTE", ""]
        hours = i > 30
        if i in ids:
            out.append(ids[i])
        line = f"{ms_to_vtt(a, hours)} --> {ms_to_vtt(b, hours)}"
        if i in settings:
            line += " " + settings[i]
        out.append(line)
        body = text.replace("&", "&amp;")
        body = f"<v {who[spk]}>{body}" + ("</v>" if i % 2 == 0 else "")
        raw_texts.append(body)
        out += body.split("\n")
        out.append("")
    data = "\n".join(out)
    (DOCS / "interview.vtt").write_bytes(data.encode("utf-8"))

    def cue_fact(i, text, **kw):
        a, b = times[i - 1]
        return {"text": text, "cue": i, "start": ms_to_vtt(a, i > 30), "end": ms_to_vtt(b, i > 30), **kw}

    nd = [cue_fact(17, "NEEDLE-VTT-017", note="inside a <c.drink> class span"),
          cue_fact(42, "NEEDLE-VTT-042"), cue_fact(60, "NEEDLE-VTT-060"),
          cue_fact(1, "Ember & Oak", raw="Ember &amp; Oak", note="written escaped; decoded text is 'Ember & Oak'"),
          cue_fact(35, "found a slow piano piece", raw=texts[34], note="inline timestamp tags inside the text"),
          {"text": "NEEDLE-VTT-NOTE", "cue": None, "note": "inside a NOTE block between cues 30 and 31: not cue text"}]
    return {
        "name": "interview.vtt", "kind": "vtt", "cues": 60, "encoding": "utf-8", "line_ends": "lf",
        "header": out[0], "blocks": {"NOTE": 2, "STYLE": 1},
        "cue_ids": ids, "cue_settings": settings,
        "timestamps": "cues 1-30 written mm:ss.ttt (no hours), cues 31-60 hh:mm:ss.ttt",
        "voice_tags": "every cue opens <v Host> or <v Mira Sol>; even-numbered cues close it with </v>",
        "needles": nd, "cue_times": [[ms_to_vtt(a, i > 30), ms_to_vtt(b, i > 30)]
                                     for i, (a, b) in enumerate(times, start=1)],
        "expect": "60 cues; the header, NOTE and STYLE blocks are not cues; &amp; reads as &; tags (<v>, <c>, <i>, "
                  "inline timestamps) do not hide the words",
        "producer": "make/make_subs.py (UTF-8, LF)",
    }


def build_all():
    return [interview_srt(), broken_srt(), interview_vtt(), utf16_srt()]
