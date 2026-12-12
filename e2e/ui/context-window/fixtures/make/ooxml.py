"""Word fixtures written by hand as OOXML (Python zipfile + XML strings). No Word, no python-docx."""
import zipfile
from xml.sax.saxutils import escape

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
R_NS = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
PKG_REL = "http://schemas.openxmlformats.org/package/2006/relationships"
DOC_REL = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
XML_HEAD = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
ZIP_TIME = (2026, 12, 1, 9, 0, 0)
CT = "application/vnd.openxmlformats-officedocument.wordprocessingml."


# ---- runs and paragraphs ---------------------------------------------------------------------------
def t(text, tag="w:t"):
    sp = ' xml:space="preserve"' if text != text.strip() or "  " in text else ""
    return f"<{tag}{sp}>{escape(text)}</{tag}>"


def run(text, rpr=""):
    return f"<w:r>{rpr}{t(text)}</w:r>"


def para(inner, style=None, extra_ppr=""):
    ppr = (f'<w:pStyle w:val="{style}"/>' if style else "") + extra_ppr
    return f"<w:p>{'<w:pPr>' + ppr + '</w:pPr>' if ppr else ''}{inner}</w:p>"


# ---- package parts ---------------------------------------------------------------------------------
def content_types(numbering, footnotes):
    over = [("/word/document.xml", CT + "document.main+xml"), ("/word/styles.xml", CT + "styles+xml"),
            ("/word/settings.xml", CT + "settings+xml")]
    if numbering:
        over.append(("/word/numbering.xml", CT + "numbering+xml"))
    if footnotes:
        over.append(("/word/footnotes.xml", CT + "footnotes+xml"))
    over += [("/docProps/core.xml", "application/vnd.openxmlformats-package.core-properties+xml"),
             ("/docProps/app.xml", "application/vnd.openxmlformats-officedocument.extended-properties+xml")]
    return (XML_HEAD + '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
            '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
            '<Default Extension="xml" ContentType="application/xml"/>'
            + "".join(f'<Override PartName="{p}" ContentType="{c}"/>' for p, c in over) + "</Types>")


ROOT_RELS = (XML_HEAD + f'<Relationships xmlns="{PKG_REL}">'
             f'<Relationship Id="rId1" Type="{DOC_REL}/officeDocument" Target="word/document.xml"/>'
             f'<Relationship Id="rId2" Type="{PKG_REL}/metadata/core-properties" Target="docProps/core.xml"/>'
             f'<Relationship Id="rId3" Type="{DOC_REL}/extended-properties" Target="docProps/app.xml"/>'
             "</Relationships>")


def doc_rels(numbering, footnotes, links):
    rels = [("rId1", "styles", "styles.xml", None), ("rId2", "settings", "settings.xml", None)]
    if numbering:
        rels.append(("rId3", "numbering", "numbering.xml", None))
    if footnotes:
        rels.append(("rId4", "footnotes", "footnotes.xml", None))
    for rid, target in links:
        rels.append((rid, "hyperlink", target, "External"))
    body = "".join(f'<Relationship Id="{i}" Type="{DOC_REL}/{ty}" Target="{escape(tg)}"'
                   + (f' TargetMode="{m}"' if m else "") + "/>" for i, ty, tg, m in rels)
    return XML_HEAD + f'<Relationships xmlns="{PKG_REL}">{body}</Relationships>'


def core_xml(title, lang):
    return (XML_HEAD + '<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/'
            'core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/"'
            ' xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">'
            f"<dc:title>{escape(title)}</dc:title><dc:creator>QA fixture</dc:creator>"
            f"<cp:lastModifiedBy>QA fixture</cp:lastModifiedBy><cp:revision>1</cp:revision>"
            '<dcterms:created xsi:type="dcterms:W3CDTF">2026-12-01T09:00:00Z</dcterms:created>'
            '<dcterms:modified xsi:type="dcterms:W3CDTF">2026-12-01T09:00:00Z</dcterms:modified>'
            f"<dc:language>{lang}</dc:language></cp:coreProperties>")


APP_XML = (XML_HEAD + '<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties"'
           ' xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes">'
           "<Template>Normal.dotm</Template><TotalTime>0</TotalTime><Pages>1</Pages>"
           "<Application>ArtDaddy QA fixture writer (hand-written OOXML)</Application><DocSecurity>0</DocSecurity>"
           "<ScaleCrop>false</ScaleCrop><Company></Company><LinksUpToDate>false</LinksUpToDate>"
           "<SharedDoc>false</SharedDoc><HyperlinksChanged>false</HyperlinksChanged><AppVersion>16.0000</AppVersion>"
           "</Properties>")


def settings_xml(footnotes):
    fn = '<w:footnotePr><w:footnote w:id="-1"/><w:footnote w:id="0"/></w:footnotePr>' if footnotes else ""
    return (XML_HEAD + f'<w:settings xmlns:w="{W_NS}"><w:zoom w:percent="100"/><w:defaultTabStop w:val="720"/>'
            '<w:characterSpacingControl w:val="doNotCompress"/>' + fn +
            '<w:compat><w:compatSetting w:name="compatibilityMode" w:uri="http://schemas.microsoft.com/office/word"'
            ' w:val="15"/></w:compat></w:settings>')


def document_xml(body_xml):
    sect = ('<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440"'
            ' w:left="1440" w:header="708" w:footer="708" w:gutter="0"/><w:cols w:space="708"/>'
            '<w:docGrid w:linePitch="360"/></w:sectPr>')
    return XML_HEAD + f'<w:document xmlns:w="{W_NS}" xmlns:r="{R_NS}"><w:body>{body_xml}{sect}</w:body></w:document>'


def package(path, title, lang, body_xml, styles, numbering=None, footnotes=None, links=()):
    parts = [("[Content_Types].xml", content_types(numbering is not None, footnotes is not None)),
             ("_rels/.rels", ROOT_RELS),
             ("docProps/core.xml", core_xml(title, lang)),
             ("docProps/app.xml", APP_XML),
             ("word/document.xml", document_xml(body_xml)),
             ("word/styles.xml", styles),
             ("word/settings.xml", settings_xml(footnotes is not None))]
    if numbering is not None:
        parts.append(("word/numbering.xml", numbering))
    if footnotes is not None:
        parts.append(("word/footnotes.xml", footnotes))
    parts.append(("word/_rels/document.xml.rels", doc_rels(numbering is not None, footnotes is not None, links)))
    with zipfile.ZipFile(path, "w") as z:
        for name, text in parts:
            zi = zipfile.ZipInfo(name, date_time=ZIP_TIME)
            zi.compress_type = zipfile.ZIP_DEFLATED
            zi.external_attr = 0o644 << 16
            z.writestr(zi, text.encode("utf-8"))
    return [n for n, _ in parts]


# ---- styles ----------------------------------------------------------------------------------------
def doc_defaults(lang):
    return ('<w:docDefaults><w:rPrDefault><w:rPr><w:rFonts w:ascii="Calibri" w:eastAsia="Calibri" w:hAnsi="Calibri"'
            f' w:cs="Calibri"/><w:sz w:val="22"/><w:szCs w:val="22"/><w:lang w:val="{lang}" w:eastAsia="en-US"'
            ' w:bidi="ar-SA"/></w:rPr></w:rPrDefault><w:pPrDefault><w:pPr><w:spacing w:after="160" w:line="259"'
            ' w:lineRule="auto"/></w:pPr></w:pPrDefault></w:docDefaults>')


def st_para(sid, name, based=None, nxt=None, prio=None, unhide=False, qformat=True, ppr="", rpr="", default=False,
            auto_redefine=False):
    dflt = ' w:default="1"' if default else ""
    return (f'<w:style w:type="paragraph"{dflt} w:styleId="{sid}">'
            f'<w:name w:val="{name}"/>' + (f'<w:basedOn w:val="{based}"/>' if based else "")
            + (f'<w:next w:val="{nxt}"/>' if nxt else "") + ("<w:autoRedefine/>" if auto_redefine else "")
            + (f'<w:uiPriority w:val="{prio}"/>' if prio is not None else "")
            + ("<w:unhideWhenUsed/>" if unhide else "") + ("<w:qFormat/>" if qformat else "")
            + (f"<w:pPr>{ppr}</w:pPr>" if ppr else "") + (f"<w:rPr>{rpr}</w:rPr>" if rpr else "") + "</w:style>")


def st_heading(sid, level, based, nxt):
    sz = {1: 32, 2: 26, 3: 24}[level]
    return st_para(sid, f"heading {level}", based, nxt, 9, unhide=level > 1,
                   ppr=f'<w:keepNext/><w:keepLines/><w:spacing w:before="{360 - 80 * level}" w:after="80"/>'
                       f'<w:outlineLvl w:val="{level - 1}"/>',
                   rpr=f'<w:b/><w:sz w:val="{sz}"/><w:szCs w:val="{sz}"/>')


def st_char_default(sid):
    return (f'<w:style w:type="character" w:default="1" w:styleId="{sid}"><w:name w:val="Default Paragraph Font"/>'
            '<w:uiPriority w:val="1"/><w:semiHidden/><w:unhideWhenUsed/></w:style>')


def st_table_default(sid):
    return (f'<w:style w:type="table" w:default="1" w:styleId="{sid}"><w:name w:val="Normal Table"/>'
            '<w:uiPriority w:val="99"/><w:semiHidden/><w:unhideWhenUsed/><w:tblPr><w:tblInd w:w="0" w:type="dxa"/>'
            '<w:tblCellMar><w:top w:w="0" w:type="dxa"/><w:left w:w="108" w:type="dxa"/><w:bottom w:w="0"'
            ' w:type="dxa"/><w:right w:w="108" w:type="dxa"/></w:tblCellMar></w:tblPr></w:style>')


def st_nolist(sid):
    return (f'<w:style w:type="numbering" w:default="1" w:styleId="{sid}"><w:name w:val="No List"/>'
            '<w:uiPriority w:val="99"/><w:semiHidden/><w:unhideWhenUsed/></w:style>')


BORDERS = "".join(f'<w:{s} w:val="single" w:sz="4" w:space="0" w:color="auto"/>'
                  for s in ("top", "left", "bottom", "right", "insideH", "insideV"))
ST_TABLE_GRID = ('<w:style w:type="table" w:styleId="TableGrid"><w:name w:val="Table Grid"/><w:basedOn'
                 ' w:val="TableNormal"/><w:uiPriority w:val="39"/><w:pPr><w:spacing w:after="0" w:line="240"'
                 f' w:lineRule="auto"/></w:pPr><w:tblPr><w:tblBorders>{BORDERS}</w:tblBorders></w:tblPr></w:style>')


def styles_xml(lang, styles):
    return XML_HEAD + f'<w:styles xmlns:w="{W_NS}">{doc_defaults(lang)}{"".join(styles)}</w:styles>'


def english_styles(full):
    s = [st_para("Normal", "Normal", default=True),
         st_heading("Heading1", 1, "Normal", "Normal"), st_heading("Heading2", 2, "Normal", "Normal")]
    if full:
        s += [st_heading("Heading3", 3, "Normal", "Normal"),
              st_para("Title", "Title", "Normal", "Normal", 10,
                      ppr='<w:spacing w:after="80" w:line="240" w:lineRule="auto"/><w:contextualSpacing/>',
                      rpr='<w:sz w:val="56"/><w:szCs w:val="56"/>'),
              # As Word writes it: based on Heading1, but outline level 9 (body text) - NOT a heading.
              st_para("TOCHeading", "TOC Heading", "Heading1", "Normal", 39, unhide=True,
                      ppr='<w:outlineLvl w:val="9"/>'),
              *[st_para(f"TOC{n}", f"toc {n}", "Normal", "Normal", 39, unhide=True, qformat=False,
                        auto_redefine=True, ppr=f'<w:spacing w:after="100"/><w:ind w:left="{(n - 1) * 220}"/>')
                for n in (1, 2, 3)],
              st_para("ListParagraph", "List Paragraph", "Normal", None, 34,
                      ppr='<w:ind w:left="720"/><w:contextualSpacing/>'),
              st_para("FootnoteText", "footnote text", "Normal", None, 99, unhide=True, qformat=False,
                      ppr='<w:spacing w:after="0" w:line="240" w:lineRule="auto"/>',
                      rpr='<w:sz w:val="20"/><w:szCs w:val="20"/>')]
    s += [st_char_default("DefaultParagraphFont")]
    if full:
        s += ['<w:style w:type="character" w:styleId="FootnoteReference"><w:name w:val="footnote reference"/>'
              '<w:basedOn w:val="DefaultParagraphFont"/><w:uiPriority w:val="99"/><w:semiHidden/><w:unhideWhenUsed/>'
              '<w:rPr><w:vertAlign w:val="superscript"/></w:rPr></w:style>',
              '<w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/>'
              '<w:basedOn w:val="DefaultParagraphFont"/><w:uiPriority w:val="99"/><w:unhideWhenUsed/>'
              '<w:rPr><w:color w:val="0563C1"/><w:u w:val="single"/></w:rPr></w:style>']
    s += [st_table_default("TableNormal")]
    if full:
        s.append(ST_TABLE_GRID)
    s.append(st_nolist("NoList"))
    return styles_xml("en-GB", s)


def german_styles():
    s = [st_para("Standard", "Normal", default=True),
         st_heading("berschrift1", 1, "Standard", "Standard"),
         st_heading("berschrift2", 2, "Standard", "Standard"),
         st_para("Titel", "Title", "Standard", "Standard", 10,
                 ppr='<w:spacing w:after="80" w:line="240" w:lineRule="auto"/><w:contextualSpacing/>',
                 rpr='<w:sz w:val="56"/><w:szCs w:val="56"/>'),
         # Custom chapter style: based on heading 1 and carrying its own outline level 0.
         st_para("MyChapter", "My Chapter", "berschrift1", "Standard", None,
                 ppr='<w:outlineLvl w:val="0"/>', rpr='<w:color w:val="8A3B12"/>'),
         # Custom style based on heading 2 WITHOUT its own outline level: it inherits level 2.
         st_para("Kapitel2", "Kapitel 2", "berschrift2", "Standard", None, rpr="<w:i/>"),
         st_char_default("Absatz-Standardschriftart"),
         st_table_default("NormaleTabelle"),
         st_nolist("KeineListe")]
    return styles_xml("de-DE", s)
