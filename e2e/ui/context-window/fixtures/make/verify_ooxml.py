"""Word checks for verify_documents.py: unzip, parse with ElementTree, rebuild the outline independently."""
import io
import xml.etree.ElementTree as ET
import zipfile

W = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
R = "{http://schemas.openxmlformats.org/officeDocument/2006/relationships}"
PR = "{http://schemas.openxmlformats.org/package/2006/relationships}"
CT = "{http://schemas.openxmlformats.org/package/2006/content-types}"
MAIN_CT = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"
REQUIRED = ["[Content_Types].xml", "_rels/.rels", "word/document.xml", "word/styles.xml",
            "word/_rels/document.xml.rels", "docProps/core.xml", "docProps/app.xml"]


def open_package(data):
    z = zipfile.ZipFile(io.BytesIO(data))
    if z.testzip() is not None:
        raise ValueError("bad CRC in zip")
    parts = {n: z.read(n) for n in z.namelist()}
    xml = {n: ET.fromstring(b) for n, b in parts.items() if n.endswith((".xml", ".rels"))}
    return parts, xml


def package_problems(parts, xml):
    p = [f"missing part {r}" for r in REQUIRED if r not in parts]
    ct = xml["[Content_Types].xml"]
    over = {o.get("PartName"): o.get("ContentType") for o in ct.findall(CT + "Override")}
    dflt = {d.get("Extension"): d.get("ContentType") for d in ct.findall(CT + "Default")}
    for name in parts:
        if "/" + name not in over and name.rsplit(".", 1)[-1] not in dflt:
            p.append(f"no content type for {name}")
    for pn in over:
        if pn[1:] not in parts:
            p.append(f"content type for a missing part {pn}")
    if over.get("/word/document.xml") != MAIN_CT:
        p.append("word/document.xml has the wrong content type")
    for rel_part, base in (("_rels/.rels", ""), ("word/_rels/document.xml.rels", "word/")):
        for r in xml[rel_part].findall(PR + "Relationship"):
            if r.get("TargetMode") != "External" and base + r.get("Target") not in parts:
                p.append(f"{rel_part}: target {r.get('Target')} is missing")
    return p


def styles_info(root):
    info = {}
    for s in root.findall(W + "style"):
        name = s.find(W + "name")
        based = s.find(W + "basedOn")
        ol = s.find(f"{W}pPr/{W}outlineLvl")
        info[s.get(W + "styleId")] = {
            "type": s.get(W + "type"), "name": name.get(W + "val") if name is not None else None,
            "basedOn": based.get(W + "val") if based is not None else None,
            "outlineLvl": int(ol.get(W + "val")) if ol is not None else None, "default": s.get(W + "default") == "1"}
    return info


def style_level(info, sid):
    seen = set()
    while sid and sid not in seen:
        seen.add(sid)
        st = info.get(sid)
        if st is None:
            return None
        if st["outlineLvl"] is not None:
            return st["outlineLvl"]
        sid = st["basedOn"]
    return None


def p_style(p):
    ps = p.find(f"{W}pPr/{W}pStyle")
    return ps.get(W + "val") if ps is not None else None


def heading_level(p, info, default_style):
    direct = p.find(f"{W}pPr/{W}outlineLvl")
    lvl = int(direct.get(W + "val")) if direct is not None else style_level(info, p_style(p) or default_style)
    return lvl + 1 if lvl is not None and 0 <= lvl <= 8 else None


def text_of(p, deleted=False):
    out = []
    for r in p.iter(W + "r"):
        for el in r:
            if el.tag == W + "t" and not deleted:
                out.append(el.text or "")
            elif el.tag == W + "delText" and deleted:
                out.append(el.text or "")
            elif el.tag == W + "tab" and not deleted:
                out.append("\t")
    return "".join(out)


def walk(container):
    """Body paragraphs and tables in document order, looking inside w:sdt content."""
    for el in container:
        if el.tag in (W + "p", W + "tbl"):
            yield el
        elif el.tag == W + "sdt":
            content = el.find(W + "sdtContent")
            if content is not None:
                yield from walk(content)


def outline(doc, styles):
    """[(number, level, title, paragraph)] plus {section: [current text]} and {section: [deleted text]}."""
    info = styles_info(styles)
    default = next((k for k, v in info.items() if v["type"] == "paragraph" and v["default"]), None)
    counters, heads = [], []
    cur = None
    text, deleted, place = {None: []}, {None: []}, {}
    for el in walk(doc.find(W + "body")):
        paras = [el] if el.tag == W + "p" else list(el.iter(W + "p"))
        for p in paras:
            lvl = heading_level(p, info, default) if el.tag == W + "p" else None
            if lvl:
                while len(counters) < lvl:
                    counters.append(0)
                del counters[lvl:]
                counters[lvl - 1] += 1
                cur = ".".join(map(str, counters))
                heads.append((cur, lvl, text_of(p), p))
                text[cur], deleted[cur] = [], []
                continue
            text[cur].append(text_of(p))
            deleted[cur].append(text_of(p, deleted=True))
            place[id(p)] = cur
        if el.tag == W + "tbl":
            place[id(el)] = cur
    return heads, text, deleted, place, info


def count_in(texts, needle):
    return sum(t.count(needle) for ts in texts.values() for t in ts)


def check_docx(e, data):
    try:
        parts, xml = open_package(data)
    except Exception as ex:  # noqa: BLE001
        return [f"does not open as a zip/XML package: {ex}"]
    p = package_problems(parts, xml)
    doc, styles = xml["word/document.xml"], xml["word/styles.xml"]
    heads, text, deleted, place, info = outline(doc, styles)
    got = [{"title": t, "level": lvl, "section": n} for n, lvl, t, _ in heads]
    want = [{k: o[k] for k in ("title", "level", "section")} for o in e["outline"]]
    if got != want:
        p.append(f"outline differs: {got}")
    if len(heads) != e["sections"]:
        p.append(f"{len(heads)} sections != {e['sections']}")
    if "top_level_sections" in e and sum(1 for h in heads if h[1] == 1) != e["top_level_sections"]:
        p.append("top-level section count differs")
    for nd in e["needles"]:
        n = nd["text"]
        if "paragraph" in nd or nd.get("where", "").startswith(("word/footnotes", "w:del")):
            continue
        if count_in(text, n) != 1:
            p.append(f"{n} occurs {count_in(text, n)} times in the current text")
        elif not any(n in t for t in text.get(nd["section"], [])):
            p.append(f"{n} is not in section {nd['section']}")
    name = e["name"]
    if name == "style-guide.docx":
        p += style_guide_checks(e, xml, doc, heads, text, deleted, place, info)
    elif name == "no-headings.docx":
        p += no_headings_checks(e, doc, info)
    elif name == "localized-headings.docx":
        p += localized_checks(e, heads, info)
    return p


def style_guide_checks(e, xml, doc, heads, text, deleted, place, info):
    p = []
    body = doc.find(W + "body")
    tc = e["tracked_changes"]
    if count_in(text, "NEEDLE-DOCX-DELETED") or count_in(deleted, "NEEDLE-DOCX-DELETED") != 1:
        p.append("the deleted needle should be only in w:delText")
    if not any(tc["deleted"] in t for t in deleted["4.2"]):
        p.append("deleted text not in section 4.2's w:del")
    if tc["current_text"] not in text["4.2"]:
        p.append(f"4.2 current text differs: {text['4.2']}")
    joined = " ".join(t for ts in text.values() for t in ts).lower()
    for w in tc["deleted_words_unique"]:
        if w in joined:
            p.append(f"deleted word {w!r} appears in current text")
    for w in tc["inserted_words_unique"]:
        if joined.count(w) != 1:
            p.append(f"inserted word {w!r} appears {joined.count(w)} times")
    ins = [el for el in doc.iter(W + "ins") if "NEEDLE-DOCX-INSERTED" in "".join(t.text or "" for t in el.iter(W + "t"))]
    if len(ins) != 1:
        p.append("NEEDLE-DOCX-INSERTED is not inside one w:ins")
    fn = xml["word/footnotes.xml"]
    f1 = [f for f in fn.findall(W + "footnote") if f.get(W + "id") == "1"]
    if not f1 or e["footnote"]["text"] not in "".join(t.text or "" for t in f1[0].iter(W + "t")).strip():
        p.append("footnote 1 text differs")
    ref = [pp for pp in body.iter(W + "p") if pp.find(f".//{W}footnoteReference") is not None]
    if len(ref) != 1 or place.get(id(ref[0])) != e["footnote"]["referenced_in_section"]:
        p.append("footnote reference is not in section 3.1")
    tables = [el for el in walk(body) if el.tag == W + "tbl"]
    if len(tables) != 2:
        p.append(f"{len(tables)} tables")
    else:
        for tdef, tbl in zip(e["tables"], tables):
            rows = tbl.findall(W + "tr")
            cols = tbl.findall(f"{W}tblGrid/{W}gridCol")
            if len(rows) != tdef["rows"] or len(cols) != tdef["grid_cols"] or place[id(tbl)] != tdef["section"]:
                p.append(f"table {tdef['index']} shape/section differs")
            cells = [["".join(t.text or "" for t in c.iter(W + "t")) for c in r.findall(W + "tc")] for r in rows]
            if cells != tdef["cells"]:
                p.append(f"table {tdef['index']} cells differ: {cells}")
        span = [c for c in tables[0].iter(W + "tc") if c.find(f"{W}tcPr/{W}gridSpan") is not None]
        if len(span) != 1 or "NEEDLE-DOCX-TABLE1" not in "".join(t.text or "" for t in span[0].iter(W + "t")):
            p.append("table 1 merged cell missing")
        vm = [(i, c.find(f"{W}tcPr/{W}vMerge").get(W + "val")) for i, r in enumerate(tables[1].findall(W + "tr"), 1)
              for c in r.findall(W + "tc") if c.find(f"{W}tcPr/{W}vMerge") is not None]
        if vm != [(2, "restart"), (3, None), (4, "restart"), (5, None)]:
            p.append(f"table 2 vMerge pattern {vm}")
    num = xml["word/numbering.xml"]
    absmap = {n.get(W + "numId"): n.find(W + "abstractNumId").get(W + "val") for n in num.findall(W + "num")}
    fmt = {a.get(W + "abstractNumId"): (a.find(f"{W}lvl/{W}numFmt").get(W + "val"),
                                        a.find(f"{W}lvl/{W}lvlText").get(W + "val")) for a in num.findall(W + "abstractNum")}
    for lst, numid, want_fmt in ((e["lists"][0], "1", ("bullet", "\uf0b7")), (e["lists"][1], "2", ("decimal", "%1."))):
        items = [(text_of(pp), place.get(id(pp))) for pp in body.iter(W + "p")
                 if pp.find(f"{W}pPr/{W}numPr/{W}numId") is not None
                 and pp.find(f"{W}pPr/{W}numPr/{W}numId").get(W + "val") == numid]
        if [i[0] for i in items] != lst["items"] or {i[1] for i in items} != {lst["section"]}:
            p.append(f"list numId {numid} items/section differ: {items}")
        if fmt[absmap[numid]] != want_fmt:
            p.append(f"list numId {numid} format {fmt[absmap[numid]]}")
    rels = {r.get("Id"): r for r in xml["word/_rels/document.xml.rels"].findall(PR + "Relationship")}
    links = list(body.iter(W + "hyperlink"))
    ext = [h for h in links if h.get(R + "id")]
    hl = e["hyperlink"]
    if len(ext) != 1:
        p.append(f"{len(ext)} external hyperlinks")
    else:
        r = rels.get(ext[0].get(R + "id"))
        txt = "".join(t.text or "" for t in ext[0].iter(W + "t"))
        if r is None or r.get("Target") != hl["target"] or r.get("TargetMode") != "External" or txt != hl["text"]:
            p.append("hyperlink target/text differ")
    sdt = [s for s in body.iter(W + "sdt")
           if s.find(f"{W}sdtPr/{W}docPartObj/{W}docPartGallery") is not None]
    if len(sdt) != 1 or sdt[0].find(f"{W}sdtPr/{W}docPartObj/{W}docPartGallery").get(W + "val") != "Table of Contents":
        p.append("no Table of Contents sdt")
    else:
        instr = "".join(i.text or "" for i in sdt[0].iter(W + "instrText"))
        tocp = [pp for pp in sdt[0].iter(W + "p") if (p_style(pp) or "").startswith("TOC") and p_style(pp) != "TOCHeading"]
        if 'TOC \\o "1-3"' not in instr or len(tocp) != e["toc"]["entries"]:
            p.append(f"TOC field/entries differ ({len(tocp)} entries)")
        titles = [text_of(pp).split("\t")[0] for pp in tocp]
        if titles != [h[2] for h in heads]:
            p.append("TOC entry words should equal the heading words")
    th = info.get("TOCHeading", {})
    if th.get("basedOn") != "Heading1" or th.get("outlineLvl") != 9:
        p.append("TOCHeading should be basedOn Heading1 with outlineLvl 9")
    seq = list(body.iter(W + "p"))
    brk = [i for i, pp in enumerate(seq) if any(b.get(W + "type") == "page" for b in pp.iter(W + "br"))]
    if len(brk) != 1 or seq[brk[0] + 1] is not next(h[3] for h in heads if h[0] == e["page_break"]["before_section"]):
        p.append("the page break is not right before section 4's heading")
    for sid, lvl in (("Heading1", 0), ("Heading2", 1), ("Heading3", 2)):
        if info.get(sid, {}).get("outlineLvl") != lvl or info[sid]["name"] != f"heading {lvl + 1}":
            p.append(f"style {sid} should have outlineLvl {lvl}")
    return p


def no_headings_checks(e, doc, info):
    p = []
    paras = doc.find(W + "body").findall(W + "p")
    if len(paras) != e["paragraphs"]:
        p.append(f"{len(paras)} paragraphs")
    texts = [text_of(x) for x in paras]
    if any(not t.startswith(f"[p{i:03d}]") for i, t in enumerate(texts, 1)):
        p.append("paragraph markers differ")
    for nd in e["needles"]:
        hits = [i for i, t in enumerate(texts, 1) if nd["text"] in t]
        if hits != [nd["paragraph"]]:
            p.append(f"{nd['text']} in paragraphs {hits}")
    if any(p_style(x) for x in paras):
        p.append("a paragraph has a style")
    for sid in e["styles_defined_but_unused"]:
        if sid not in info:
            p.append(f"style {sid} is not defined")
    joined = "\n".join(texts)
    ascii_n = sum(1 for ch in joined if ord(ch) < 0x80)
    est = -(-ascii_n // 4) + (len(joined) - ascii_n)
    if est != e["est_tokens"] or len(joined) != e["text_chars"] or est <= 25000:
        p.append(f"est tokens {est}, chars {len(joined)}")
    return p


def localized_checks(e, heads, info):
    p = []
    if "Heading1" in info or "Heading2" in info:
        p.append("a styleId Heading1/Heading2 exists")
    for sid, want in (("berschrift1", "heading 1"), ("berschrift2", "heading 2"), ("Standard", "Normal")):
        if info.get(sid, {}).get("name") != want:
            p.append(f"style {sid} name differs")
    if info["MyChapter"]["basedOn"] != "berschrift1" or info["MyChapter"]["outlineLvl"] != 0:
        p.append("MyChapter definition differs")
    if info["Kapitel2"]["basedOn"] != "berschrift2" or info["Kapitel2"]["outlineLvl"] is not None:
        p.append("Kapitel2 definition differs")
    for o, (_n, _lvl, _t, para) in zip(e["outline"], heads):
        style = p_style(para)
        direct = para.find(f"{W}pPr/{W}outlineLvl") is not None
        how = o["detected_by"]
        ok = (direct and style is None) if "direct" in how else (not direct and style is not None and style in how)
        if not ok:
            p.append(f"heading {o['title']!r}: style {style}, direct {direct} does not match {how!r}")
    return p
